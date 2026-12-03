/*
 demo.js  --  drives duckScope's real scope drawing code in the browser from precomputed column data

 WHAT   Decodes the per-signal column data (site/data/<id>.js, loaded lazily with a script tag),
        plays the 16-beat loop on a beat clock, and every frame writes the newly completed columns
        of the current window into the emulated buffers (---scope0 main, ---side0 side, ---sc0
        sidechain, ---meta) the way the device's analysis does, then lets scope_view.js paint them.
        ui.js (the device replica) drives it through the DUCKDEMO functions and sends the patch's messages.
 WHY    Shows the device's own drawing code, colours and tiles unchanged without any audio analysis
        in the browser. Needs shim.js, device/modules.js and device/scope_view.js loaded first.
 MODEL  Column of a window of W beats = floor(beat / W * 2048). Base data has 65536 columns per
        16-beat loop (a half-beat window); a window of k half-beats aggregates k base columns:
        min of mins, max of maxes, first of first, last of last, summed total variation, order flag
        of whichever extreme comes first, band levels of the last base column.
 PROCESSING  Every written column is processed like the device's post signal (an approximation):
        Duck gain g = 1 - Depth * (1 - shape) with the shape read from ---duckShape. Beat: phase inside the Window. Audio / MIDI:
        time since the last onset of the From track (shape runs one Window, then holds its end value); onset = the track's column
        peak (instant attack, 20 ms release) rises above Threshold after being below it, 50 ms hold-off; MIDI = same at a fixed -30 dB.
        One gain per column (the minimum over its base columns, also written to ch 7); no smoothing or look-ahead; Lo, Hi, X-Over
        and Slope are not modelled (Depth alone). Scope shows Post multiplies min / max / first / last / total variation / band
        levels by g (Duck Ch Mid = mid stream only, Side = side only); Pre leaves them untouched. Clip (Hard curve for every Curve
        choice) writes the pre-clip min / max to ch 2 / 3 and clamps the stream to the threshold; Delta keeps only the removed
        part (ch 2 / 3 = 0). Total variation and band levels are scaled by the clipped / pre-clip peak ratio. Offset (the
        trim in ms) delays the column clock: pos = beat - (pdc + trim * sample rate / 1000) * tempo / (60 * sample rate) with
        pdc = 0 (the demo has no upstream devices, Auto Offset only changes the corner text), so column a shows the data of
        beat position a + offset in beats; the demo assumes 48 kHz.
 METER  Meta channels 5..9 are estimates from the processed base columns: 5 = peak of the last 2 s, 6 = RMS of the last 0.3 s,
        7 = LUFS-S approximated by the RMS of the last 3 s minus 0.7 dB (no K weighting), 8 = held (2 s) clip gain reduction in dB
        (0 while Clip is off), 9 = same as the peak; -120 while stopped or silent. Channel 10 = the assumed sample rate.
*/

"use strict";

(function (root) {
    var COLS = 2048;            // columns per window (buffer length)
    var BASE = 65536;           // base columns per loop
    var NCH = 13;               // channels per column buffer
    var VIEW_W = 420, VIEW_H = 169;   // the device view size in CSS pixels
    var FRAME_MS = 1000 / 30;   // paint rate of the device (a 30 fps metro)
    var SAMPLE_RATE = 48000;    // sample rate assumed for converting the Offset trim (ms) to samples and beats
    var PDC_SMP = 0;            // automatic offset of the upstream devices in samples: none in the demo
    var WINDOWS = [0.5, 1, 2, 4, 8, 16];   // Window choices in beats (1/2 beat .. 4 bars)

    var decoded = {};           // id -> { bpm, loopBeats, cols, mid: [Float32Array x 13], side: [...] | null }
    var D = {
        sigId: "perc", scId: "none", win: 4, playing: true,
        sig: null, sc: null,
        t0: 0, lastA: 0, backfill: true,
        meterAt: 0, meter: [-120, -120, -120, 0], heldGr: 0, heldGrAt: 0,
        p: { duck: 0, trig: 0, depth: 1, thresh: -24, src: 1, duckCh: 0, clip: 0, clipThresh: -6, delta: 0, offset: 0 },
        thrLin: Math.pow(10, -6 / 20), offCols: 0, perBeat: 4096, shape: null, shapeSum: 0, since: null, sinceDirty: true, onsets: 0,
        trk: null, trkId: null, rerender: false, stopA: 0, q: { mn: 0, mx: 0, f: 0, l: 0, tv: 0, b0: 0, b1: 0, b2: 0 }, procMs: [],
        lastPaint: 0, paintMs: [], paintMax: 0, frames: 0, fpsT: 0, fps: 0,
        drag: false, started: false, freeze: false, onSignal: null
    };

    // REC: recording mode (URL hash contains "record"); the clock is virtual and advances only through recordStep().
    var REC = /record/.test((typeof window !== "undefined" && window.location) ? window.location.hash : "");
    var vnow = 1000;            // the virtual clock in ms (recording mode only)

    // clock(): the demo time in ms; real time normally, the virtual clock while recording.
    function clock() { return REC ? vnow : root.performance.now(); }

    // mod(a, n): positive modulo.
    function mod(a, n) { return ((a % n) + n) % n; }

    // b64ToInt16(b64): decode base64 to little-endian Int16 values.
    function b64ToInt16(b64) {
        var bin = root.atob(b64), n = bin.length, u = new Uint8Array(n);
        for (var i = 0; i < n; i++) u[i] = bin.charCodeAt(i);
        return new Int16Array(u.buffer);
    }

    // decodeStream(def, b64): the 13 channels of one stream as Float32Arrays (constants filled in); null if b64 is empty.
    function decodeStream(def, b64) {
        if (!b64) return null;
        var raw = b64ToInt16(b64), out = [];
        for (var ch = 0; ch < NCH; ch++) {
            var a = new Float32Array(def.cols), j = def.chanIds.indexOf(ch);
            if (j >= 0) {
                var s = def.scale[ch], off = j * def.cols;
                for (var c = 0; c < def.cols; c++) a[c] = raw[off + c] * s;
            } else {
                a.fill(def.consts[String(ch)] || 0);
            }
            out.push(a);
        }
        return out;
    }

    // decode(def): decode one data file definition (mid and optional side).
    function decode(def) {
        return { bpm: def.bpm, loopBeats: def.loopBeats, cols: def.cols, mid: decodeStream(def, def.mid), side: decodeStream(def, def.side) };
    }

    // loadSignal(id, cb): call cb(decoded signal) once data/<id>.js is available (script tag, loaded once).
    function loadSignal(id, cb) {
        if (decoded[id]) { cb(decoded[id]); return; }
        var store = root.DUCKSCOPE_DATA = root.DUCKSCOPE_DATA || {};
        function ready() {
            decoded[id] = decode(store[id]);
            delete store[id];
            cb(decoded[id]);
        }
        if (store[id]) { ready(); return; }
        setStatus("loading " + id + " ...");
        var s = document.createElement("script");
        s.src = "data/" + id + ".js";
        s.onload = function () { setStatus(""); if (store[id]) ready(); };
        s.onerror = function () { setStatus("could not load data/" + id + ".js"); };
        document.head.appendChild(s);
    }

    // setStatus(text): one-line status next to the controls.
    function setStatus(t) {
        var el = document.getElementById("status");
        if (el) el.textContent = t;
    }

    // makeBuffer(frames, chans): zeroed buffer record for the Buffer emulation.
    function makeBuffer(frames, chans) {
        var d = [];
        for (var i = 0; i < chans; i++) d.push(new Float64Array(frames));
        return { frames: frames, chans: chans, d: d };
    }

    // shapeVal(b): duck shape value (0..1, 1 = no reduction) at base column b: Beat = phase inside the Window, Audio / MIDI =
    // time since the last onset (the shape runs one Window, then stays at its end value; no onset at all = end value).
    function shapeVal(b) {
        var P = D.p, sh = D.shape, win = D.win * D.perBeat, ph;
        if (!sh) return 1;
        if (P.trig === 0) ph = mod(b, win) / win;
        else if (D.since) ph = D.since[mod(b, BASE)] / win;
        else ph = 2;
        return sh[ph >= 1 ? 1023 : Math.floor(ph * 1024)];
    }

    // gainAt(b): applied duck gain at base column b = 1 - Depth * (1 - shape); 1 while Duck is off.
    function gainAt(b) {
        if (!D.p.duck) return 1;
        return 1 - D.p.depth * (1 - Math.max(0, Math.min(1, shapeVal(b))));
    }

    // colGain(b, k): minimum applied gain over the k base columns of one window column.
    function colGain(b, k) {
        if (!D.p.duck) return 1;
        var g = 1, v;
        for (var i = 0; i < k; i++) { v = gainAt(b + i); if (v < g) g = v; }
        return g;
    }

    // buildOnsets(): onset table of the trigger track. Audio = the track's column peak (instant attack, 20 ms release)
    // rises above Threshold after having been below it; MIDI = the same with a fixed -30 dB (fake notes = the track's
    // hits); hold-off 50 ms. D.since[n] = base columns since the last onset (large when none); null without a track.
    function buildOnsets() {
        D.sinceDirty = false;
        var S = D.trk && D.trk.mid;
        D.since = null;
        if (!S || D.p.trig === 0) return;
        var thr = Math.pow(10, (D.p.trig === 2 ? -30 : D.p.thresh) / 20);
        var perSec = BASE / (D.trk.loopBeats * 60 / D.trk.bpm), hold = Math.round(0.05 * perSec), rel = Math.exp(-1 / (0.02 * perSec));
        var since = new Int32Array(BASE), on = [], e = 0, below = true, last = -1e9, n, a, pass;
        for (pass = 0; pass < 2; pass++) {
            for (n = 0; n < BASE; n++) {
                a = Math.max(Math.abs(S[0][n]), Math.abs(S[1][n]));
                e = Math.max(a, e * rel);
                if (e < thr) below = true;
                else if (below) {
                    below = false;
                    if (n - last >= hold) { last = n; if (pass === 1) on.push(n); }
                }
            }
            if (pass === 0) last -= BASE;
        }
        var lastOn = on.length ? on[on.length - 1] - BASE : -1e9, j = 0;
        for (n = 0; n < BASE; n++) {
            while (j < on.length && on[j] <= n) { lastOn = on[j]; j++; }
            since[n] = on.length ? n - lastOn : 1e9;
        }
        D.since = on.length ? since : null;
        D.onsets = on.length;
    }

    // processColumn(d, col, mode, g, b, k): apply Duck gain, Clip and Delta to the aggregated column held in the temp
    // record Q (min, max, first, last, tv, bands) and write the result; mode 0 = mid (scope0), 1 = side.
    function processColumn(d, col, mode, g) {
        var P = D.p, Q = D.q, post = P.src === 1, chOk = mode === 0 ? P.duckCh !== 2 : P.duckCh !== 1;
        var mn = Q.mn, mx = Q.mx, f = Q.f, l = Q.l, tv = Q.tv, b0 = Q.b0, b1 = Q.b1, b2 = Q.b2, pre0 = 0, pre1 = 0;
        if (P.duck && post && chOk) {
            mn *= g; mx *= g; f *= g; l *= g; tv *= g; b0 *= g; b1 *= g; b2 *= g;
        }
        d[2][col] = 0; d[3][col] = 0;
        if (P.clip && chOk) {
            var T = D.thrLin;
            pre0 = mn; pre1 = mx;
            if (mode === 0 && !P.delta) { d[2][col] = pre0; d[3][col] = pre1; }
            if (post) {
                var pk = Math.max(Math.abs(mn), Math.abs(mx)), r;
                if (P.delta) {
                    mn = Math.min(0, pre0 + T); mx = Math.max(0, pre1 - T);
                    f = f > T ? f - T : (f < -T ? f + T : 0); l = l > T ? l - T : (l < -T ? l + T : 0);
                } else {
                    mn = Math.max(-T, Math.min(T, mn)); mx = Math.max(-T, Math.min(T, mx));
                    f = Math.max(-T, Math.min(T, f)); l = Math.max(-T, Math.min(T, l));
                }
                r = pk > 1e-9 ? Math.max(Math.abs(mn), Math.abs(mx)) / pk : 1;
                tv *= r; b0 *= r; b1 *= r; b2 *= r;
            }
        }
        d[0][col] = mn; d[1][col] = mx; d[4][col] = b0; d[5][col] = b1; d[6][col] = b2;
        d[8][col] = f; d[9][col] = l; d[12][col] = tv;
    }

    // writeColumn(buf, col, S, b, k, mode, g): write window column col from k base columns starting at b (S null =
    // silence); mode 0 = mid, 1 = side (processed with gain g), 2 = sidechain stream (copied).
    function writeColumn(buf, col, S, b, k, mode, g) {
        var d = buf.d, i;
        if (!S) {
            for (i = 0; i < NCH; i++) d[i][col] = 0;
            d[7][col] = 1;
            return;
        }
        var e = b + k - 1, mn = Infinity, mx = -Infinity, mn2 = Infinity, mx2 = -Infinity, tv = 0, jmin = 0, jmax = 0;
        var s0 = S[0], s1 = S[1], s2 = S[2], s3 = S[3], s12 = S[12];
        for (i = 0; i < k; i++) {
            if (s0[b + i] < mn) mn = s0[b + i];
            if (s1[b + i] > mx) mx = s1[b + i];
            if (s2[b + i] < mn2) mn2 = s2[b + i];
            if (s3[b + i] > mx2) mx2 = s3[b + i];
            tv += s12[b + i];
        }
        for (i = 0; i < k; i++) if (s0[b + i] === mn) { jmin = i; break; }
        for (i = 0; i < k; i++) if (s1[b + i] === mx) { jmax = i; break; }
        d[10][col] = (jmin === jmax) ? S[10][b + jmin] : (jmin < jmax ? 1 : 0);
        d[11][col] = 0;
        d[7][col] = (mode === 0 && D.p.duck) ? g : 1;
        if (mode === 2) {
            d[0][col] = mn; d[1][col] = mx; d[2][col] = mn2; d[3][col] = mx2;
            d[4][col] = S[4][e]; d[5][col] = S[5][e]; d[6][col] = S[6][e];
            d[8][col] = S[8][b]; d[9][col] = S[9][e]; d[12][col] = tv;
            return;
        }
        var Q = D.q;
        Q.mn = mn; Q.mx = mx; Q.f = S[8][b]; Q.l = S[9][e]; Q.tv = tv; Q.b0 = S[4][e]; Q.b1 = S[5][e]; Q.b2 = S[6][e];
        processColumn(d, col, mode, g);
    }

    // writeAll(A, k, force): write absolute window column A to the main, side and sidechain buffers; the data comes from
    // the column's own time (A plus the Offset shift). force = render although stopped (Freeze re-render).
    function writeAll(A, k, force) {
        var col = mod(A, COLS), b = mod((A + D.offCols) * k, BASE), st = root.SHIM.store;
        var on = (D.playing || force) && D.sig;
        var g = on ? colGain(b, k) : 1;
        writeColumn(st["---scope0"], col, on ? D.sig.mid : null, b, k, 0, g);
        writeColumn(st["---side0"], col, on ? D.sig.side : null, b, k, 1, g);
        writeColumn(st["---sc0"], col, (on && D.sc) ? D.sc.mid : null, b, k, 2, 1);
    }

    // dbOf(x): linear amplitude to dB, floor -120.
    function dbOf(x) { return x > 1e-6 ? Math.max(-120, 20 * Math.log10(x)) : -120; }

    // meterNow(idx): estimate [peak, rms, lufs, clip reduction] in dB from the base columns before base index idx, with the
    // same Duck gain and Clip as the scope's post signal (see header).
    function meterNow(idx) {
        var S = D.sig && D.sig.mid;
        if (!S || !D.playing) return [-120, -120, -120, 0];
        var P = D.p, post = P.src === 1, perSec = BASE / (D.sig.loopBeats * 60 / D.sig.bpm);
        var useG = post && P.duck && P.duckCh !== 2, useC = post && P.clip && P.duckCh !== 2, T = D.thrLin;
        var pk = 0, sq = 0, n = 0, j, v0, v1, ix, g, pre, post0, gr = 0;
        var n2 = Math.round(2 * perSec), n03 = Math.round(0.3 * perSec), n3 = Math.round(3 * perSec);
        function amp(ix) {            // [a, b] of the column after Duck and Clip
            g = useG ? gainAt(ix) : 1;
            v0 = S[0][ix] * g; v1 = S[1][ix] * g;
            pre = Math.max(Math.abs(v0), Math.abs(v1));
            if (useC) { v0 = Math.max(-T, Math.min(T, v0)); v1 = Math.max(-T, Math.min(T, v1)); }
        }
        for (j = 0; j < n2; j += 4) {
            ix = mod(idx - j, BASE); amp(ix);
            post0 = Math.max(Math.abs(v0), Math.abs(v1));
            pk = Math.max(pk, post0);
            if (useC && pre > T) gr = Math.max(gr, pre / post0);
        }
        for (j = 0; j < n03; j += 2) { amp(mod(idx - j, BASE)); sq += (v0 * v0 + v1 * v1) * 0.5; n++; }
        var rms = Math.sqrt(sq / Math.max(1, n));
        sq = 0; n = 0;
        for (j = 0; j < n3; j += 8) { amp(mod(idx - j, BASE)); sq += (v0 * v0 + v1 * v1) * 0.5; n++; }
        var lufs = Math.sqrt(sq / Math.max(1, n));
        return [dbOf(pk), dbOf(rms), lufs > 1e-6 ? Math.max(-120, 20 * Math.log10(lufs) - 0.7) : -120, gr > 1 ? 20 * Math.log10(gr) : 0];
    }

    // setParam(name, v): a device parameter that shapes the picture (duck, trig, depth, thresh, src, duckCh, clip, clipThresh,
    // delta, offset); new columns use it at once and the visible window is rewritten once.
    function setParam(name, v) {
        var P = D.p;
        if (name === "clipThresh") { P.clipThresh = v; D.thrLin = Math.pow(10, v / 20); }
        else if (name === "depth") P.depth = v / 100;
        else if (name === "thresh") { P.thresh = v; D.sinceDirty = true; }
        else if (name === "trig") { P.trig = v; D.sinceDirty = true; }
        else P[name] = v;
        D.backfill = true; D.meterAt = 0;
        if (!D.playing && D.freeze) D.rerender = true;
    }

    // setTrigTrack(id): the From track whose hits trigger the shape (Audio / MIDI); null = none.
    function setTrigTrack(id) {
        if (id === D.trkId) return;
        D.trkId = id;
        if (!id) { D.trk = null; D.sinceDirty = true; D.backfill = true; return; }
        loadSignal(id, function (s) { if (D.trkId === id) { D.trk = s; D.sinceDirty = true; D.backfill = true; } });
    }

    // setPlaying(on): Play / Stop of the transport; Play restarts the loop from beat 0.
    function setPlaying(on) {
        if (on && !D.playing) { D.t0 = clock(); D.backfill = true; }
        if (!on && D.playing) D.stopA = D.lastA + 1;
        D.playing = !!on;
    }

    // setFreeze(on): Freeze switch; while stopped the last picture stays instead of being cleared.
    function setFreeze(on) { D.freeze = !!on; }

    // shapeChanged(): true when the duck shape buffer differs from the last look (a cheap sum of its 1024 values).
    function shapeChanged() {
        var sh = D.shape, sum = 0;
        if (!sh) { var buf = root.SHIM.store["---duckShape"]; if (buf) D.shape = sh = buf.d[0]; else return false; }
        for (var i = 0; i < 1024; i++) sum += sh[i] * (1 + (i & 7));
        if (sum === D.shapeSum) return false;
        D.shapeSum = sum;
        return true;
    }

    // step(now): advance the beat clock, write the completed columns and the meta buffer.
    function step(now) {
        var bpm = D.sig ? D.sig.bpm : 123, W = D.win, k = W * 2;
        D.perBeat = D.sig ? BASE / D.sig.loopBeats : 4096;
        var offSmp = PDC_SMP + D.p.offset * SAMPLE_RATE / 1000;   // effective offset in samples (device: pdc + trim)
        var offBeats = offSmp * bpm / (60 * SAMPLE_RATE);         // in beats (pos = beat - offBeats)
        D.offCols = Math.round(offBeats / W * COLS);
        if (shapeChanged() && D.p.duck) { D.backfill = true; D.meterAt = 0; if (!D.playing && D.freeze) D.rerender = true; }
        if (D.sinceDirty) buildOnsets();
        var p = (now - D.t0) / 1000 * bpm / 60;
        var A = Math.floor((p - offBeats) / W * COLS);
        if (D.backfill || A - D.lastA > COLS + 1) { D.lastA = A - COLS - 1; D.backfill = false; }
        var hold = !D.playing && D.freeze;               // Freeze: keep the picture while stopped
        if (!hold) for (var a = D.lastA + 1; a < A; a++) writeAll(a, k, false);
        else if (D.rerender) for (var r = D.stopA - COLS; r < D.stopA; r++) writeAll(r, k, true);
        D.rerender = false;
        D.lastA = A - 1;
        if (now - D.meterAt > 100) {
            D.meterAt = now;
            D.meter = meterNow(mod(Math.floor(p * BASE / (D.sig ? D.sig.loopBeats : 16)), BASE));
            if (D.meter[3] >= D.heldGr || now - D.heldGrAt > 2000) { D.heldGr = D.meter[3]; D.heldGrAt = now; }
        }
        var m = root.SHIM.store["---meta"].d[0];
        if (!hold) m[0] = mod(A, COLS); m[1] = W; m[2] = D.playing ? 1 : 0; m[3] = 0; m[4] = bpm;
        m[5] = D.meter[0]; m[6] = D.meter[1]; m[7] = D.meter[2];
        m[8] = D.p.clip ? D.heldGr : 0; m[9] = D.meter[0]; m[10] = SAMPLE_RATE;
    }

    // frame(ts): requestAnimationFrame callback; step the data, then paint at the device's frame rate.
    function frame(ts) {
        root.requestAnimationFrame(frame);
        var now = root.performance.now();
        step(now);
        D.procMs.push(root.performance.now() - now);
        if (D.procMs.length > 60) D.procMs.shift();
        if (now - D.lastPaint < FRAME_MS) return;
        D.lastPaint = now;
        root.bang();                                   // the device's metro tick: asks for a redraw
        if (root.SHIM.takeDirty()) {
            root.SHIM.main.clear();
            var t = root.performance.now();
            root.paint();
            var dt = root.performance.now() - t;
            D.paintMs.push(dt);
            if (D.paintMs.length > 60) D.paintMs.shift();
            D.paintMax = Math.max(D.paintMax * 0.98, dt);
            D.frames++;
        }
        if (now - D.fpsT > 500) {
            D.fps = D.frames * 1000 / (now - D.fpsT);
            D.frames = 0; D.fpsT = now;
            showDebug();
        }
    }

    // showDebug(): one debug line with the paint time (average of the last 60 paints, slow-decay max) and the rate.
    function showDebug() {
        var el = document.getElementById("debug");
        if (!el || !D.paintMs.length) return;
        var sum = 0;
        for (var i = 0; i < D.paintMs.length; i++) sum += D.paintMs[i];
        var mode = (root.T && typeof root.T.usedIncr === "boolean") ? (root.T.usedIncr ? "incremental" : "full redraw") : "?";
        var ps = 0;
        for (i = 0; i < D.procMs.length; i++) ps += D.procMs[i];
        el.textContent = "paint " + (sum / D.paintMs.length).toFixed(2) + " ms avg, " + D.paintMax.toFixed(2) + " ms max, process " +
            (ps / Math.max(1, D.procMs.length)).toFixed(2) + " ms avg, " +
            D.fps.toFixed(0) + " fps, " + mode;
    }

    // setSignal(id): choose the scope signal (loads its data on first use).
    function setSignal(id) {
        D.sigId = id;
        loadSignal(id, function (s) { if (D.sigId === id) { D.sig = s; D.backfill = true; D.meterAt = 0; if (D.onSignal) D.onSignal(s); } });
    }

    // setSidechain(id): choose the sidechain signal ("none" = off) and send `sc` like the patch does.
    function setSidechain(id) {
        D.scId = id;
        if (id === "none") { D.sc = null; root.sc(0); D.backfill = true; return; }
        loadSignal(id, function (s) { if (D.scId === id) { D.sc = s; root.sc(1); D.backfill = true; } });
    }

    // setWindow(beats): choose the Window length (the scope reads it from the meta buffer).
    function setWindow(beats) { D.win = beats; D.backfill = true; }

    // sendMessage(name, value): send a message to the scope script like the patch does.
    function sendMessage(name, v) {
        if (typeof root[name] === "function") root[name](v);
    }

    // mouseXY(e): mouse position inside the scope canvas in view pixels.
    function mouseXY(e, canvas) {
        var r = canvas.getBoundingClientRect();
        return [e.clientX - r.left, e.clientY - r.top];
    }

    // bindMouse(canvas): hover readout, click-to-pin, drag and Cmd / Ctrl-click (align to the grid), mapped to the device's mouse handlers.
    function bindMouse(canvas) {
        canvas.addEventListener("mousemove", function (e) {
            var m = mouseXY(e, canvas);
            if (D.drag) root.ondrag(m[0], m[1], 1, 0, e.shiftKey ? 1 : 0); else root.onidle(m[0], m[1]);
        });
        canvas.addEventListener("mouseleave", function () { if (!D.drag) root.onidleout(); });
        canvas.addEventListener("mousedown", function (e) {
            var m = mouseXY(e, canvas);
            D.drag = true;
            root.onclick(m[0], m[1], 1, (e.metaKey || e.ctrlKey) ? 1 : 0, e.shiftKey ? 1 : 0, 0, e.altKey ? 1 : 0);
        });
        root.addEventListener("mouseup", function (e) {
            if (!D.drag) return;
            D.drag = false;
            var m = mouseXY(e, canvas);
            root.ondrag(m[0], m[1], 0, 0, 0);
        });
    }

    // init(): bind the canvas, create the buffers, send the startup messages, wire the controls, start the loop.
    function init() {
        if (D.started) return;
        D.started = true;
        var canvas = document.getElementById("scope");
        var SHIM = root.SHIM;
        SHIM.attach(canvas, VIEW_W, VIEW_H);
        SHIM.guardHandlers();
        SHIM.store["---scope0"] = makeBuffer(COLS, NCH);
        SHIM.store["---side0"] = makeBuffer(COLS, NCH);
        SHIM.store["---sc0"] = makeBuffer(COLS, NCH);
        SHIM.store["---meta"] = makeBuffer(16, 1);
        for (var i = 0; i < 3; i++) { var d = SHIM.store[["---scope0", "---side0", "---sc0"][i]].d; for (var c = 0; c < COLS; c++) d[7][c] = 1; }
        root.buffers("---scope0", "---meta", "---side0", "---sc0");
        root.onresize(VIEW_W, VIEW_H);
        D.t0 = clock();

        SHIM.store["---duckShape"] = makeBuffer(1024, 2);
        for (var q = 0; q < 1024; q++) SHIM.store["---duckShape"].d[0][q] = 1;
        root.shapebuf("---duckShape");
        if (/debug/.test(root.location ? root.location.hash : "")) {
            var dbg = document.getElementById("debug");
            if (dbg) dbg.hidden = false;
        }
        bindMouse(canvas);
        setSignal(D.sigId);
        if (!REC) root.requestAnimationFrame(frame);
    }

    // recordStep(ms): recording mode: advance the clock by exactly ms, write the columns, process and paint synchronously.
    function recordStep(ms) {
        vnow += ms;
        step(vnow);
        root.bang();
        if (root.SHIM.takeDirty()) {
            root.SHIM.main.clear();
            root.paint();
        }
    }

    root.DUCKDEMO = { init: init, step: step, frame: frame, state: D, setSignal: setSignal, setSidechain: setSidechain, setParam: setParam, setTrigTrack: setTrigTrack, setWindow: setWindow,
        setPlaying: setPlaying, recordStep: recordStep, recording: REC, setFreeze: setFreeze, sendMessage: sendMessage };
}(typeof window !== "undefined" ? window : this));
