/*
 * xover_linear.js - classic `js` object: Linear crossover support.
 *
 * What: (1) computes the low-pass bin mask of the Linear X-Over mode (same formula as tools/linear_model.py:
 *       1 below f1 = fc / 2^(w/2), 0 above f2 = fc * 2^(w/2), raised cosine in log2(f) between, widened to
 *       3 bins log-centred on fc if narrower; w = 2/3 octave fixed, N = 4096) and writes it into buffer~ ---xmask
 *       (2048 bins), read by index~ inside pfft~ duck_split~;
 *       (2) while X-Over Slope = Linear (item 3) sets the reported device latency to 335 + 4096 - vecSize samples
 *       (else 335) and un-mutes the pfft~ (muted otherwise, no FFT CPU).
 * Why:  the FFT split needs the mask in a buffer and Live must know the extra latency; Live follows runtime
 *       latency changes. 4096 - vecSize = dkLinD in gen/analysis.genexpr = pfft~ delay measured in the device (N - signal
 *       vector size; the vector follows the Live buffer below 64 samples). The latency attribute is only written after
 *       `ready`: Live refuses it earlier ("Cannot set latency, device not ready").
 * Inlet messages:  buf <name> (resolved buffer name, also forwarded as `set <name>` to the pfft~),
 *       xover <Hz> (X-Over dial, clamped 40..500 like gen), sr <Hz>, slope <i> (alias xoSlope, 0..3; 3 = Linear),
 *       vecSize <n> (signal vector size from dspstate~, integer 1..4095, default 64), ready (from live.thisdevice).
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

var bufName = "";
var fc = -1;                  // X-Over in Hz (clamped), -1 = unknown
var rate = 0;                 // sample rate, 0 = unknown
var slopeIdx = -1;            // -1 = unknown
var lastKey = "";             // "fc|sr|buf" of the last mask write
var lastLin = -1;             // last applied Linear state (-1 = none yet)
var vec = 64;                 // signal vector size in samples
var isReady = false;          // true once live.thisdevice reported the device ready
var lastLat = -1;             // latency last written to the patcher (-1 = nothing written)

/* Reported latency in samples for a Slope menu index: 3 (Linear) -> 335 + N - vec (4367 at vector 64), else 335. */
function latencyFor(idx) {
    return (idx > 2.5) ? LAT_BASE + N - vec : LAT_BASE;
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

/* slope <i>: X-Over Slope menu index; mutes / un-mutes the pfft~ on a change of the Linear state (and on the first
 * value), then updates the latency. */
function slope(i) {
    slopeIdx = Number(i);
    var lin = slopeIdx > 2.5 ? 1 : 0;
    if (lin !== lastLin) {
        lastLin = lin;
        outlet(0, "mute", lin ? 0 : 1);
    }
    applyLatency();
}

/* Alias: the message from the existing `prepend xoSlope` box. */
function xoSlope(i) { slope(i); }

/* vecSize <n>: signal vector size from dspstate~; anything but an integer 1..N-1 is ignored. */
function vecSize(n) {
    var v = Number(n);
    if (!(v >= 1 && v < N && Math.floor(v) === v)) return;
    vec = v;
    applyLatency();
}

/* ready (live.thisdevice): the latency attribute may be written from now on. */
function ready() {
    isReady = true;
    applyLatency();
}

/* Write the patcher latency attribute when the device is ready, the slope is known and the value differs from the
 * one written last (the patcher object is not available in the jsc test unless the test provides it). */
function applyLatency() {
    if (!isReady || slopeIdx < 0) return;
    var lat = latencyFor(slopeIdx);
    if (lat === lastLat) return;
    lastLat = lat;
    if (DEBUG) post("duckScope: latency " + lat + " (Linear " + (lastLin === 1 ? "on" : "off") + ")\n");
    if (typeof self.patcher !== "undefined" && self.patcher) self.patcher.setattr("latency", lat);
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
