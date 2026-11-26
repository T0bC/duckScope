/*
 * xover_linear.js - classic `js` object: Linear crossover support.
 *
 * What: (1) computes the low-pass bin mask of the Linear X-Over mode (same formula as tools/linear_model.py:
 *       1 below f1 = fc / 2^(w/2), 0 above f2 = fc * 2^(w/2), raised cosine in log2(f) between, widened to
 *       3 bins log-centred on fc if narrower; w = 2/3 octave fixed, N = 4096) and writes it into buffer~ ---xmask
 *       (2048 bins), read by index~ inside pfft~ duck_split~;
 *       (2) while X-Over Slope = Linear (item 3) sets the reported device latency to 335 + 4032 = 4367 samples
 *       (else 335) and un-mutes the pfft~ (muted otherwise, no FFT CPU).
 * Why:  the FFT split needs the mask in a buffer and Live must know the extra latency; Live follows runtime
 *       latency changes. 4032 = dkLinD in gen/analysis.genexpr = pfft~ delay measured in the device (N - signal vector size 64).
 * Inlet messages:  buf <name> (resolved buffer name, also forwarded as `set <name>` to the pfft~),
 *       xover <Hz> (X-Over dial, clamped 40..500 like gen), sr <Hz>, slope <i> (alias xoSlope, 0..3; 3 = Linear).
 * Outlet 0: messages to the pfft~ left inlet (`set <name>`, `mute 0|1`).
 * Console prefix "duckScope:". The pure math (maskValues, latencyFor) is testable without Max (test/xover_linear_test.js).
 */

"use strict";
// Max js globals: plain assignment (a `var` here shadows the js object property, Max then ignores it)
autowatch = 1;
inlets = 1;
outlets = 1;
var self = this;   // the js object (strict mode: a plain function call has no `this`)

var DEBUG = (typeof DEBUG_ON !== "undefined") ? DEBUG_ON : false;  // informational Console output (tests set DEBUG_ON); errors always print
var N = 4096;                 // pfft~ FFT size (MUST match the pfft~ box)
var BINS = N / 2;             // mask bins 0..2047 (buffer~ ---xmask length)
var W_OCT = 2 / 3;            // fixed transition width in octaves
var LAT_BASE = 335;           // dkLA + clLat (256 + 79)
var LAT_LIN = 335 + 4032;     // dkLA + clLat + dkLinD

var bufName = "";
var fc = -1;                  // X-Over in Hz (clamped), -1 = unknown
var rate = 0;                 // sample rate, 0 = unknown
var slopeIdx = -1;            // -1 = unknown
var lastKey = "";             // "fc|sr|buf" of the last mask write
var lastLin = -1;             // last applied Linear state (-1 = none yet)

/* Reported latency in samples for a Slope menu index: 3 (Linear) -> 4367, else 335. */
function latencyFor(idx) {
    return (idx > 2.5) ? LAT_LIN : LAT_BASE;
}

/* Mask edges {f1, f2} in Hz (fc Hz, sample rate sr): w = 2/3 oct around fc, widened to 3 bins log-centred on fc. */
function maskEdges(fcHz, srate) {
    var f1 = fcHz / Math.pow(2, W_OCT / 2);
    var f2 = fcHz * Math.pow(2, W_OCT / 2);
    var b = srate / N;
    if (f2 - f1 < 3 * b) {
        f1 = (-3 * b + Math.sqrt(9 * b * b + 4 * fcHz * fcHz)) / 2;
        f2 = f1 + 3 * b;
    }
    return { f1: f1, f2: f2 };
}

/* The BINS low-pass mask values (array of numbers) for X-Over fcHz at sample rate srate. */
function maskValues(fcHz, srate) {
    var e = maskEdges(fcHz, srate);
    var l1 = Math.log(e.f1) / Math.LN2, l2 = Math.log(e.f2) / Math.LN2;
    var out = [];
    for (var i = 0; i < BINS; i++) {
        var f = i * srate / N, m;
        if (f <= e.f1) m = 1;
        else if (f >= e.f2) m = 0;
        else m = 0.5 * (1 + Math.cos(Math.PI * (Math.log(f) / Math.LN2 - l1) / (l2 - l1)));
        out.push(m);
    }
    return out;
}

/* buf <name>: remember the resolved buffer name, forward `set <name>` to the pfft~ (index~ inside), redo the mask. */
function buf(name) {
    bufName = String(name);
    outlet(0, "set", bufName);   // VERIFY: reaches `in 1` -> index~ set inside the pfft~ subpatcher
    lastKey = "";
    update();
}

/* xover <Hz>: X-Over dial value, clamped like gen (dkFc = clamp(xover, 40, 500)). */
function xover(hz) {
    fc = Math.max(40, Math.min(500, Number(hz)));
    update();
}

/* sr <Hz>: sample rate from dspstate~ (the message name `sr` is this function, the value lives in `rate`). */
function sr(hz) {
    rate = Number(hz);
    update();
}

/* slope <i>: X-Over Slope menu index; applies latency + pfft~ mute on change (and on the first value). */
function slope(i) {
    slopeIdx = Number(i);
    var lin = slopeIdx > 2.5 ? 1 : 0;
    if (lin !== lastLin) {
        lastLin = lin;
        var lat = latencyFor(slopeIdx);
        applyLatency(lat);
        if (DEBUG) post("duckScope: latency " + lat + " (Linear " + (lin ? "on" : "off") + ")\n");
        outlet(0, "mute", lin ? 0 : 1);
    }
}

/* Alias: the message from the existing `prepend xoSlope` box. */
function xoSlope(i) { slope(i); }

/* Set the patcher latency attribute (guarded: not available in the jsc test). */
function applyLatency(n) {
    if (typeof self.patcher !== "undefined" && self.patcher) self.patcher.setattr("latency", n);
}

/* Recompute and write the mask when buffer, sample rate and X-Over are all known and fc / sr / buffer changed. */
function update() {
    if (!bufName || rate <= 0 || fc < 0) return;
    var key = fc + "|" + rate + "|" + bufName;
    if (key === lastKey) return;
    lastKey = key;
    var b = new Buffer(bufName);
    b.poke(1, 0, maskValues(fc, rate));   // VERIFY: Buffer.poke(channel, frame, array) writes the whole array
}
