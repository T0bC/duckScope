/*
 grid.js  --  dB grid (horizontal) and beat / millisecond grid (vertical)

 WHAT   drawDbGrid: horizontal lines at the linear positions of dB values, gain-aware (both halves),
        majors 0 / -6 / -12 / -18 / -24 / -36 / -48 labelled, minors every 3 dB; spacing rules
        (majors >= 12 px apart, all lines >= 6 px, lines outside the view skipped), 0 dBFS red-tinted.
        drawTimeGrid: Beats = majors every beat (label = beat number), minors every 1/16 (1/32 if >= 12 px),
        fraction labels for windows < 1 beat; ms = "nice" 1/2/5 x 10^n step, majors >= 50 px apart,
        minors = step / 5 if >= 8 px apart.
 WHY    Pure drawing of the background layer, independent of the waveform. Beats / ms are only a
        labelling of the same fixed x axis (window = x range).
 ZOOM   drawTimeGrid takes an optional zoom view {x0, zx} (visible part of the window): the lines and labels follow the
        visible range (finer steps for the visible span). drawDbGrid needs no change: the caller passes the zoomed
        lane geometry (mid / amp / half in screen px).
 API    create(prims) -> { drawDbGrid(g, w, mid, amp[, laneHalf]), drawTimeGrid(g, w, h, win, tempo, xUnitsMs[, zv]),
                           lineXs(w, win, tempo, xUnitsMs) }  (lineXs = x of every time-grid line, for snapping)
        (laneHalf = lane half height; one call per lane, the time grid is drawn once over the full height)
        prims = js/scope/prims.js, g = drawing context (the main mgraphics).
*/

"use strict";

var DB_MAJOR = [0, -6, -12, -18, -24, -36, -48];   // labelled grid lines
var DB_MINOR = [-3, -9, -15, -21, -27, -30, -33, -39, -42, -45];   // unlabelled

// fracLabel(f): label for a line inside a beat window shorter than 1 beat.
function fracLabel(f) {
    return f === 0 ? "1" : (f === 0.25 ? "1/4" : (f === 0.5 ? "1/2" : (f === 0.75 ? "3/4" : "")));
}

// niceStep(minMs): smallest value of the form 1, 2 or 5 x 10^n that is >= minMs.
function niceStep(minMs) {
    var base = Math.pow(10, Math.floor(Math.log(minMs) / Math.LN10));
    var m = [1, 2, 5, 10];
    for (var i = 0; i < 4; i++) if (m[i] * base >= minMs * 0.9999) return m[i] * base;
    return 10 * base;
}

// create(prims): grid drawing functions bound to the shared helpers
function create(prims) {
    var label = prims.label, hline = prims.hline, vline = prims.vline, dbToPx = prims.dbToPx;

    // drawDbGrid(g, w, mid, amp, laneHalf): horizontal grid lines at the linear positions of dB values,
    // both halves. Majors are labelled and >= 12 px apart, all lines >= 6 px apart; lines
    // outside the view are skipped. 0 dBFS gets a faint red tint. laneHalf (optional) = half the
    // height of the lane the grid belongs to (default mid = the whole view); lines farther than that from
    // the centre line mid are outside the lane.
    function drawDbGrid(g, w, mid, amp, laneHalf) {
        if (laneHalf === undefined) laneHalf = mid;
        var drawn = [];                              // distances (px from centre) of accepted lines
        var i, d, ok, k;
        var lastMajor = Infinity;
        // majors first (largest first)
        for (i = 0; i < DB_MAJOR.length; i++) {
            d = dbToPx(DB_MAJOR[i], amp);
            if (d > laneHalf - 0.5) continue;             // outside the view
            if (lastMajor - d < 12) continue;        // label would collide
            lastMajor = d;
            drawn.push(d);
            var red = (DB_MAJOR[i] === 0);
            var txt = String(DB_MAJOR[i]);
            for (var half = -1; half <= 1; half += 2) {
                var y = mid + half * d;
                if (red) hline(g, y, w, 1, 0.25, 0.25, 0.35);
                else hline(g, y, w, 0.18, 0.18, 0.18, 1);   // #2e2e2e
                label(g, txt, 2, half < 0 ? Math.round(y) - 2 : Math.round(y) + 9, 0.44, 0.44, 0.44, 1);  // #707070
            }
        }
        // minors: only where >= 6 px away from every accepted line
        for (i = 0; i < DB_MINOR.length; i++) {
            d = dbToPx(DB_MINOR[i], amp);
            if (d > laneHalf - 0.5) continue;
            ok = true;
            for (k = 0; k < drawn.length; k++) if (Math.abs(drawn[k] - d) < 6) { ok = false; break; }
            if (!ok) continue;
            drawn.push(d);
            hline(g, mid - d, w, 0.12, 0.12, 0.12, 1);  // #1f1f1f
            hline(g, mid + d, w, 0.12, 0.12, 0.12, 1);
        }
    }

    // beatLabel(t): "1.25" style label of a position t beats into the window (beat numbers start at 1)
    function beatLabel(t) { return String(Math.round((t + 1) * 100) / 100); }

    // drawTimeGridZoom(g, w, h, win, tempo, xUnitsMs, zv): the vertical grid of a zoomed view. zv = {x0, zx}: the view
    // starts x0 (0..1) into the window and shows 1 / zx of it. Same look as drawTimeGrid, but for the visible range
    // only: beats get finer minor lines (down to 1/128 beat while >= 12 px apart) and quarter-beat labels when they
    // fit, ms picks the finer 1 / 2 / 5 x 10^n step for the visible span.
    function drawTimeGridZoom(g, w, h, win, tempo, xUnitsMs, zv) {
        var ty = h - 2, k, t, x;
        if (!xUnitsMs) {
            var b0 = zv.x0 * win, b1 = b0 + win / zv.zx, pxBeat = w / (b1 - b0);
            var step = 0.25;
            while (pxBeat * step / 2 >= 12 && step > 1 / 128) step /= 2;
            if (pxBeat * step >= 4) {
                for (k = Math.floor(b0 / step); k * step < b1 + 1e-9; k++) {
                    t = k * step;
                    if (t < 0 || t > win - 1e-6 || Math.abs(t - Math.round(t)) < 1e-6) continue;   // majors drawn below
                    vline(g, (t - b0) * pxBeat, h, 0.12, 0.12, 0.12, 1);
                }
            }
            var stride = Math.max(1, Math.ceil(18 / pxBeat));
            for (k = Math.max(0, Math.ceil(b0 - 1e-9)); k <= b1 + 1e-9 && k < win - 1e-6; k++) {
                x = (k - b0) * pxBeat;
                vline(g, x, h, 0.18, 0.18, 0.18, 1);
                if (k % stride === 0) label(g, String(k + 1), x + 3, ty, 0.44, 0.44, 0.44, 1);
            }
            if (pxBeat * 0.25 >= 36) {                // quarter-beat labels (between the beat numbers)
                for (k = Math.floor(b0 * 4); k / 4 < b1 + 1e-9; k++) {
                    t = k / 4;
                    if (t < 0 || t > win - 1e-6 || k % 4 === 0) continue;
                    label(g, beatLabel(t), (t - b0) * pxBeat + 3, ty, 0.44, 0.44, 0.44, 1);
                }
            }
        } else {
            var totalMs = win * 60000 / tempo, m0 = zv.x0 * totalMs, m1 = m0 + totalMs / zv.zx, pxMs = w / (m1 - m0);
            var mStep = niceStep(50 / pxMs), minor = mStep / 5;
            if (minor * pxMs >= 8) {
                for (k = Math.floor(m0 / minor); k * minor < m1 + 1e-9; k++) {
                    t = k * minor;
                    if (t < 0 || t >= totalMs || Math.abs(t / mStep - Math.round(t / mStep)) < 1e-6) continue;
                    vline(g, (t - m0) * pxMs, h, 0.12, 0.12, 0.12, 1);
                }
            }
            for (k = Math.max(0, Math.ceil(m0 / mStep - 1e-9)); k * mStep < m1 + 1e-9 && k * mStep < totalMs; k++) {
                t = k * mStep;
                x = (t - m0) * pxMs;
                vline(g, x, h, 0.18, 0.18, 0.18, 1);
                label(g, Math.round(t * 10) / 10 + " ms", x + 3, ty, 0.44, 0.44, 0.44, 1);
            }
        }
    }

    // drawTimeGrid(g, w, h, win, tempo, xUnitsMs, zv): vertical grid (see header). win = window length in
    // beats, tempo = BPM (only used for ms). zv (optional) = {x0, zx} zoom view: draws only the visible part.
    function drawTimeGrid(g, w, h, win, tempo, xUnitsMs, zv) {
        if (zv) { drawTimeGridZoom(g, w, h, win, tempo, xUnitsMs, zv); return; }
        var ty = h - 2;                              // label baseline
        var t, x;
        if (!xUnitsMs) {
            var pxBeat = w / win;
            var minorStep = 0.25;
            if (pxBeat * 0.125 >= 12) minorStep = 0.125;
            if (pxBeat * minorStep >= 4) {
                for (t = 0; t < win - 1e-6; t += minorStep) {
                    if (Math.abs(t - Math.round(t)) < 1e-6) continue;   // majors drawn below
                    vline(g, t * pxBeat, h, 0.12, 0.12, 0.12, 1);
                }
            }
            var stride = Math.max(1, Math.ceil(18 / pxBeat));   // label every Nth beat if crowded
            for (t = 0; t < win - 1e-6; t += 1) {
                vline(g, t * pxBeat, h, 0.18, 0.18, 0.18, 1);
                if (Math.round(t) % stride === 0) label(g, String(Math.round(t) + 1), t * pxBeat + 3, ty, 0.44, 0.44, 0.44, 1);
            }
            if (win < 1) {                           // short windows: label quarter-beat lines
                vline(g, 0, h, 0.18, 0.18, 0.18, 1);
                for (t = 0.25; t < win - 1e-6; t += 0.25) label(g, fracLabel(t), t * pxBeat + 3, ty, 0.44, 0.44, 0.44, 1);
                label(g, "1", 3, ty, 0.44, 0.44, 0.44, 1);
            }
        } else {
            var totalMs = win * 60000 / tempo;
            var pxMs = w / totalMs;
            var step = niceStep(50 / pxMs);          // smallest 1/2/5 x 10^n ms with majors >= 50 px
            var minor = step / 5;
            if (minor * pxMs >= 8) {
                for (t = 0; t < totalMs; t += minor) {
                    if (Math.abs(t / step - Math.round(t / step)) < 1e-6) continue;
                    vline(g, t * pxMs, h, 0.12, 0.12, 0.12, 1);
                }
            }
            for (t = 0; t < totalMs; t += step) {
                x = t * pxMs;
                vline(g, x, h, 0.18, 0.18, 0.18, 1);
                label(g, Math.round(t * 10) / 10 + " ms", x + 3, ty, 0.44, 0.44, 0.44, 1);
            }
        }
    }

    // lineXs(w, win, tempo, xUnitsMs): x positions (px, ascending) of every vertical line drawTimeGrid draws for
    // this window (majors and minors; the same spacing rules, drawn or not), plus the window end at w (= the first
    // line of the next sweep). Used to snap a transient to the nearest grid line.
    function lineXs(w, win, tempo, xUnitsMs) {
        var xs = [], t;
        if (!xUnitsMs) {
            var pxBeat = w / win;
            var minorStep = 0.25;
            if (pxBeat * 0.125 >= 12) minorStep = 0.125;
            if (pxBeat * minorStep >= 4) {
                for (t = 0; t < win - 1e-6; t += minorStep) xs.push(t * pxBeat);
            } else {
                for (t = 0; t < win - 1e-6; t += 1) xs.push(t * pxBeat);
            }
        } else {
            var totalMs = win * 60000 / tempo;
            var pxMs = w / totalMs;
            var step = niceStep(50 / pxMs);
            var minor = step / 5;
            var st = (minor * pxMs >= 8) ? minor : step;
            for (t = 0; t < totalMs - 1e-6; t += st) xs.push(t * pxMs);
        }
        xs.push(w);
        return xs;
    }

    return { drawDbGrid: drawDbGrid, drawTimeGrid: drawTimeGrid, lineXs: lineXs };
}

if (typeof module !== "undefined") {
    module.exports = { create: create };
}

