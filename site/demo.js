/*
 demo.js  --  drives duckScope's real scope drawing code in the browser from precomputed column data

 WHAT   Decodes the per-signal column data (site/data/<id>.js, loaded lazily with a script tag),
        plays the 16-beat loop on a beat clock, and every frame writes the newly completed columns
        of the current window into the emulated buffers (---scope0 main, ---side0 side, ---sc0
        sidechain, ---meta) the way the device's analysis does, then lets scope_view.js paint them.
        Dev controls send the same messages the device patch sends (sc, scview, stereo, draw, ramp).
 WHY    Shows the device's own drawing code, colours and tiles unchanged without any audio analysis
        in the browser. Needs shim.js, device/modules.js and device/scope_view.js loaded first.
 MODEL  Column of a window of W beats = floor(beat / W * 2048). Base data has 65536 columns per
        16-beat loop (a half-beat window); a window of k half-beats aggregates k base columns:
        min of mins, max of maxes, first of first, last of last, summed total variation, order flag
        of whichever extreme comes first, band levels of the last base column.
 METER  Meta channels 5..9 are estimates from the base columns: 5 = peak of the last 2 s, 6 = RMS of
        the last 0.3 s, 7 = LUFS-S approximated by the RMS of the last 3 s minus 0.7 dB (no K
        weighting), 8 = 0 (no clipper), 9 = same as the peak; -120 while stopped or silent.
*/

"use strict";

(function (root) {
    var COLS = 2048;            // columns per window (buffer length)
    var BASE = 65536;           // base columns per loop
    var NCH = 13;               // channels per column buffer
    var VIEW_W = 420, VIEW_H = 169;   // the device view size in CSS pixels
    var FRAME_MS = 1000 / 30;   // paint rate of the device (a 30 fps metro)
    var WINDOWS = [0.5, 1, 2, 4, 8, 16];   // Window choices in beats (1/2 beat .. 4 bars)

    var decoded = {};           // id -> { bpm, loopBeats, cols, mid: [Float32Array x 13], side: [...] | null }
    var D = {
        sigId: "perc", scId: "none", win: 4, playing: true,
        sig: null, sc: null,
        t0: 0, lastA: 0, backfill: true,
        meterAt: 0, meter: [-120, -120, -120],
        lastPaint: 0, paintMs: [], paintMax: 0, frames: 0, fpsT: 0, fps: 0,
        drag: false, started: false
    };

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

    // writeColumn(buf, col, S, b, k): write window column col from k base columns starting at b (S null = silence).
    function writeColumn(buf, col, S, b, k) {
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
        d[0][col] = mn; d[1][col] = mx; d[2][col] = mn2; d[3][col] = mx2;
        d[4][col] = S[4][e]; d[5][col] = S[5][e]; d[6][col] = S[6][e];
        d[7][col] = S[7][b];
        d[8][col] = S[8][b]; d[9][col] = S[9][e];
        d[10][col] = (jmin === jmax) ? S[10][b + jmin] : (jmin < jmax ? 1 : 0);
        d[11][col] = 0;
        d[12][col] = tv;
    }

    // writeAll(A, k): write absolute window column A to the main, side and sidechain buffers.
    function writeAll(A, k) {
        var col = mod(A, COLS), b = mod(A * k, BASE), st = root.SHIM.store;
        var on = D.playing && D.sig;
        writeColumn(st["---scope0"], col, on ? D.sig.mid : null, b, k);
        writeColumn(st["---side0"], col, on ? D.sig.side : null, b, k);
        writeColumn(st["---sc0"], col, (on && D.sc) ? D.sc.mid : null, b, k);
    }

    // dbOf(x): linear amplitude to dB, floor -120.
    function dbOf(x) { return x > 1e-6 ? Math.max(-120, 20 * Math.log10(x)) : -120; }

    // meterNow(idx): estimate [peak, rms, lufs] in dB from the base columns before base index idx (see header).
    function meterNow(idx) {
        var S = D.sig && D.sig.mid;
        if (!S || !D.playing) return [-120, -120, -120];
        var perSec = BASE / (D.sig.loopBeats * 60 / D.sig.bpm);
        var pk = 0, sq = 0, n = 0, j, v0, v1, ix;
        var n2 = Math.round(2 * perSec), n03 = Math.round(0.3 * perSec), n3 = Math.round(3 * perSec);
        for (j = 0; j < n2; j += 4) {
            ix = mod(idx - j, BASE);
            pk = Math.max(pk, Math.abs(S[0][ix]), Math.abs(S[1][ix]));
        }
        for (j = 0; j < n03; j++) {
            ix = mod(idx - j, BASE); v0 = S[0][ix]; v1 = S[1][ix];
            sq += (v0 * v0 + v1 * v1) * 0.5; n++;
        }
        var rms = Math.sqrt(sq / Math.max(1, n));
        sq = 0; n = 0;
        for (j = 0; j < n3; j += 8) {
            ix = mod(idx - j, BASE); v0 = S[0][ix]; v1 = S[1][ix];
            sq += (v0 * v0 + v1 * v1) * 0.5; n++;
        }
        var lufs = Math.sqrt(sq / Math.max(1, n));
        return [dbOf(pk), dbOf(rms), lufs > 1e-6 ? Math.max(-120, 20 * Math.log10(lufs) - 0.7) : -120];
    }

    // step(now): advance the beat clock, write the completed columns and the meta buffer.
    function step(now) {
        var bpm = D.sig ? D.sig.bpm : 123, W = D.win, k = W * 2;
        var p = (now - D.t0) / 1000 * bpm / 60;
        var A = Math.floor(p / W * COLS);
        if (D.backfill || A - D.lastA > COLS + 1) { D.lastA = A - COLS - 1; D.backfill = false; }
        for (var a = D.lastA + 1; a < A; a++) writeAll(a, k);
        D.lastA = A - 1;
        if (now - D.meterAt > 100) {
            D.meterAt = now;
            D.meter = meterNow(mod(Math.floor(p * BASE / (D.sig ? D.sig.loopBeats : 16)), BASE));
        }
        var m = root.SHIM.store["---meta"].d[0];
        m[0] = mod(A, COLS); m[1] = W; m[2] = D.playing ? 1 : 0; m[3] = 0; m[4] = bpm;
        m[5] = D.meter[0]; m[6] = D.meter[1]; m[7] = D.meter[2]; m[8] = 0; m[9] = D.meter[0];
    }

    // frame(ts): requestAnimationFrame callback; step the data, then paint at the device's frame rate.
    function frame(ts) {
        root.requestAnimationFrame(frame);
        var now = root.performance.now();
        step(now);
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
        el.textContent = "paint " + (sum / D.paintMs.length).toFixed(2) + " ms avg, " + D.paintMax.toFixed(2) + " ms max, " +
            D.fps.toFixed(0) + " fps, " + mode;
    }

    // setSignal(id): choose the scope signal (loads its data on first use).
    function setSignal(id) {
        D.sigId = id;
        loadSignal(id, function (s) { if (D.sigId === id) { D.sig = s; D.backfill = true; D.meterAt = 0; } });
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

    // fillSelect(id, items, def, onChange): populate a select element (items = [value, label]) and bind it.
    function fillSelect(id, items, def, onChange) {
        var el = document.getElementById(id);
        if (!el) return;
        items.forEach(function (it) {
            var o = document.createElement("option");
            o.value = String(it[0]); o.textContent = it[1];
            el.appendChild(o);
        });
        el.value = String(def);
        el.onchange = function () { onChange(el.value); };
    }

    // mouseXY(e): mouse position inside the scope canvas in view pixels.
    function mouseXY(e, canvas) {
        var r = canvas.getBoundingClientRect();
        return [e.clientX - r.left, e.clientY - r.top];
    }

    // bindMouse(canvas): hover readout, click-to-pin and drag, mapped to the device's mouse handlers.
    function bindMouse(canvas) {
        canvas.addEventListener("mousemove", function (e) {
            var m = mouseXY(e, canvas);
            if (D.drag) root.ondrag(m[0], m[1], 1, 0, e.shiftKey ? 1 : 0); else root.onidle(m[0], m[1]);
        });
        canvas.addEventListener("mouseleave", function () { if (!D.drag) root.onidleout(); });
        canvas.addEventListener("mousedown", function (e) {
            var m = mouseXY(e, canvas);
            D.drag = true;
            root.onclick(m[0], m[1], 1, 0, e.shiftKey ? 1 : 0, 0, e.altKey ? 1 : 0);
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
        D.t0 = root.performance.now();

        fillSelect("sel-signal", [["perc", "Perc loop"], ["kick", "Kick"], ["bass", "Bass"], ["sweep", "Sweep"], ["noise", "Noise"]], D.sigId, setSignal);
        fillSelect("sel-sc", [["none", "None"], ["kick", "Kick"], ["bass", "Bass"], ["perc", "Perc loop"], ["sweep", "Sweep"], ["noise", "Noise"]], D.scId, setSidechain);
        fillSelect("sel-window", [[0.5, "1/2 beat"], [1, "1 beat"], [2, "2 beats"], [4, "1 bar"], [8, "2 bars"], [16, "4 bars"]], D.win, function (v) { setWindow(Number(v)); });
        fillSelect("sel-stereo", [[0, "Mid"], [1, "Side"], [2, "M+S Overlay"], [3, "M/S Stacked"]], 0, function (v) { sendMessage("stereo", Number(v)); });
        fillSelect("sel-draw", [[0, "Line"], [1, "Fill"], [2, "Outline"]], 0, function (v) { sendMessage("draw", Number(v)); });
        fillSelect("sel-ramp", [[0, "Band Mix"], [1, "Spectral"], [2, "RdYlBu"], [3, "PuOr"], [4, "RdBu"], [5, "Viridis"], [6, "Heatmap"], [7, "Magma"], [8, "Inferno"], [9, "Mono"]], 0, function (v) { sendMessage("ramp", Number(v)); });
        fillSelect("sel-scview", [[0, "Lane above"], [1, "On top"]], 0, function (v) { sendMessage("scview", Number(v)); });
        var play = document.getElementById("btn-play");
        if (play) {
            play.textContent = "Stop";
            play.onclick = function () { D.playing = !D.playing; play.textContent = D.playing ? "Stop" : "Play"; };
        }
        bindMouse(canvas);
        setSignal(D.sigId);
        root.requestAnimationFrame(frame);
    }

    root.DUCKDEMO = { init: init, step: step, frame: frame, state: D, setSignal: setSignal, setSidechain: setSidechain, setWindow: setWindow };
}(typeof window !== "undefined" ? window : this));
