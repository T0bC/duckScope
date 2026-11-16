/*
 scope_view.js  --  duckScope beat-synced oscilloscope renderer (v8ui)

 Reads the columns that the gen~ analysis writes into buffer~ ---scope0 and
 draws them on dark in one of three modes (Draw parameter):
   Line    (default, Phase 3b) ONE continuous thin antialiased polyline that follows the real
           signal order: per pixel column first sample -> (min, max in time order) -> last
           sample, so a kick's sine reads as one sine; dense material becomes a vertical
           zigzag. Silent columns break the line.
   Fill    one vertical min..max line per pixel
   Outline one polyline along the max values, one along the min values.
 Phase 3: every pixel column is colored. Hue = frequency position t of the column
 (t = (0.5*M + H) / (L + M + H), L/M/H = low/mid/high band peaks from gen~ ch 5-7),
 looked up in the selected ramp (colormaps.js, required below). Brightness = level:
 b = clamp((dBFS(peak * gain) + 48) / 48, 0.5, 1), color = ramp(t) * b.
 Pixels are grouped by quantized color (32 hue steps x 6 brightness steps) so a frame
 needs one stroke per distinct color, not one per pixel. Paint time is measured and
 posted to the Max Console every 100 frames ("duckScope: paint ...").
 An optional white playhead marks the column currently being written (off by
 default, because it makes the idle display look busy).
 Phase 2b adds: a gain-aware dB grid (y) and a beat / millisecond grid (x),
 and a mouse readout (hover crosshair + tooltip with peak / cursor level / time,
 click = pin a horizontal reference line at the cursor level).

 Messages (from the patch):
   buffers <scopeName> <metaName>   bind the two buffer~ names (sent at loadbang)
   bang                             redraw (driven by a qmetro, ~30 fps)
   draw <0|1|2>                     0 = Line (default), 1 = Fill, 2 = Outline
   playhead <0|1>                   0 = hidden (default), 1 = show white playhead line
   gain <dB>                        display gain 0..24 dB (waveform + 0 dBFS lines)
   ghost <0|1>                      1 = show previous sweep dimmed (default), 0 = hide it
   grid <0|1>                       1 = draw dB + time grid (default), 0 = hide it
   xunits <0|1>                     time axis / readout unit: 0 = beats (default), 1 = ms
   ramp <0..8>                      color ramp: Spectral, RdYlBu, PuOr, RdBu, Viridis, Heatmap,
                                    Magma, Inferno, Mono

 Mouse (v8ui/jsui event handlers): onidle/onidleout = hover readout, onclick = pin /
 unpin reference line, ondrag = readout keeps following while the button is held
 (this also gives a working readout if onidle should not fire in v8ui).

 Buffer layout (see docs/PLAN.md 3.3):
   scope: 2048 frames; channel 1 = column min, 2 = column max, 5/6/7 = low/mid/high band peak,
          9 = first sample, 10 = last sample, 11 = order flag (1 = min before max)  (1-based)
   meta : frame 0 = current column, 1 = window beats, 2 = playing, 3 = frozen, 4 = tempo BPM
*/

autowatch = 1;              // re-load this file automatically when it is saved

mgraphics.init();
mgraphics.relative_coords = 0;   // pixel coordinates, (0,0) top-left
mgraphics.autofill = 0;

// Color ramps live in colormaps.js. v8 supports CommonJS require(); if the file cannot be
// loaded (not found / require unsupported) we post the error and fall back to plain grey.
var colormaps = null;
try {
    colormaps = require("colormaps.js");
} catch (e) {
    post("duckScope: could not load colormaps.js (" + e + ") -> grey fallback\n");
}
var rampIdx = 0;            // Ramp parameter: 0 Spectral ... 8 Mono
var colorCache = {};        // quantized color key -> [r, g, b] 0..1 (cleared when the ramp changes)
var HUE_STEPS = 32;         // hue quantization (t = 0..1 in 32 steps)
var BRI_STEPS = 6;          // brightness quantization (b = 0.5..1 in 6 steps)
var paintMsSum = 0;         // paint-time measurement (Date.now, ms)
var paintFrames = 0;

var COLS = 2048;            // frames per scope buffer
var bufScope = null;        // Buffer object for scope data
var bufMeta = null;         // Buffer object for meta data
var seenGenWrite = false;   // becomes true once gen~ has written a column > 0
var drawMode = 0;           // 0 = Line, 1 = Fill, 2 = Outline (Draw parameter)
var LINE_W = 1.5;           // Line mode stroke width in px
var showPlayhead = 0;       // 0 = hidden, 1 = visible (Playhead parameter)
var showGhost = 1;          // 1 = dimmed previous sweep right of the playhead (Ghost parameter)
var gainDb = 0;             // display gain in dB (Gain parameter)
var gainLin = 1;            // same as a linear factor
var SILENCE = 0.0001;       // -80 dBFS: columns quieter than this are not drawn,
                            // so an idle/stopped device shows no moving hairline
var gridOn = 1;             // Grid parameter: 1 = draw dB / time grid
var xUnitsMs = 0;           // X Units parameter: 0 = beats, 1 = milliseconds
var hover = null;           // {x, y} while the mouse is over the view, else null
var pinDb = null;           // pinned reference level in dBFS (real signal), null = none
var DB_MAJOR = [0, -6, -12, -18, -24, -36, -48];   // labelled grid lines
var DB_MINOR = [-3, -9, -15, -21, -27, -30, -33, -39, -42, -45];   // unlabelled

// Convert whatever peek() returns (number or array) into an array.
function toArray(v) {
    if (v === undefined || v === null) return [];
    return (typeof v === "number") ? [v] : v;
}

// buffers(scopeName, metaName): create Buffer objects and run a one-off self test.
function buffers(scopeName, metaName) {
    try {
        bufScope = new Buffer(scopeName);
        bufMeta = new Buffer(metaName);
        post("duckScope: bound buffers " + scopeName + " / " + metaName +
             " (frames=" + bufScope.framecount() + ", channels=" + bufScope.channelcount() + ")\n");
        selfTest();
    } catch (e) {
        post("duckScope: buffers() failed: " + e + "\n");
        bufScope = null;
        bufMeta = null;
    }
    mgraphics.redraw();
}

// selfTest(): VERIFY that JS can poke/peek the buffer (channel 8, last frame is unused in Phase 1).
function selfTest() {
    bufScope.poke(8, COLS - 1, 0.5);
    var back = toArray(bufScope.peek(8, COLS - 1, 1))[0];
    bufScope.poke(8, COLS - 1, 0);
    post("duckScope: VERIFY JS buffer peek/poke " + (Math.abs(back - 0.5) < 1e-6 ? "OK" : "FAILED (read " + back + ")") + "\n");
}

// draw(mode): 0 = Line, 1 = Fill, 2 = Outline.
function draw(mode) {
    drawMode = Math.max(0, Math.min(2, Math.round(Number(mode) || 0)));
    mgraphics.redraw();
}

// playhead(on): 0 = hide, 1 = show the white playhead line.
function playhead(on) {
    showPlayhead = on ? 1 : 0;
    mgraphics.redraw();
}

// gain(db): display gain in dB (0..24); scales the waveform and the 0 dBFS lines.
function gain(db) {
    gainDb = Math.max(0, Number(db) || 0);
    gainLin = Math.pow(10, gainDb / 20);
    mgraphics.redraw();
}

// ghost(on): 1 = columns right of the playhead (older sweep) stay visible, dimmed;
//            0 = only the part already redrawn in this sweep is shown.
function ghost(on) {
    showGhost = on ? 1 : 0;
    mgraphics.redraw();
}

// ramp(i): select the color ramp (0 Spectral, 1 RdYlBu, 2 PuOr, 3 RdBu, 4 Viridis,
// 5 Heatmap, 6 Magma, 7 Inferno, 8 Mono).
function ramp(i) {
    rampIdx = Math.max(0, Math.min(8, Math.round(Number(i) || 0)));
    colorCache = {};
    mgraphics.redraw();
}

// keyRgb(key): color for a quantized key (key = hueStep * 8 + briStep) = ramp(t) * brightness.
// Cached per ramp. Without colormaps.js: grey.
function keyRgb(key) {
    var c = colorCache[key];
    if (c) return c;
    var t = (key >> 3) / (HUE_STEPS - 1);
    var b = 0.5 + 0.5 * (key & 7) / (BRI_STEPS - 1);
    var base = colormaps ? colormaps.ramp(rampIdx, t) : [0.69, 0.69, 0.69];
    c = [base[0] * b, base[1] * b, base[2] * b];
    colorCache[key] = c;
    return c;
}

// pixelKey(lo, hi, L, M, H): quantized color key for one pixel column, or -1 if silent
// handled by caller. t from the band peaks, brightness from the (gain-scaled) peak level.
function pixelKey(peak, L, M, H) {
    var t = (0.5 * M + H) / (L + M + H + 1e-9);
    var db = 20 * Math.log(Math.max(peak * gainLin, 1e-9)) / Math.LN10;
    var b = Math.max(0.5, Math.min(1, (db + 48) / 48));
    var ti = (colormaps && colormaps.isConstant(rampIdx)) ? 0 : Math.round(t * (HUE_STEPS - 1));
    return ti * 8 + Math.round((b - 0.5) / 0.5 * (BRI_STEPS - 1));
}

// drawRange(x0, x1, yTops, yBots, silent, keys, alpha): draw pixel columns x0..x1-1 in color.
// Silent columns (peak below -80 dBFS) are skipped, outlines break there.
// (drawMode 1) Fill = one vertical min..max line per pixel; (drawMode 2) Outline = colored segments along the max
// path and along the min path (segment ending at pixel x uses x's color). Pixels are
// grouped by color key so each distinct color is one stroke.
function drawRange(x0, x1, yTops, yBots, silent, keys, alpha) {
    if (x1 <= x0) return;
    var x, k, g, groups = {}, order = [];
    mgraphics.set_line_width(1);
    // collect pixel lists per color key
    for (x = (drawMode === 1 ? x0 : Math.max(1, x0)); x < x1; x++) {
        if (silent[x]) continue;
        if (drawMode === 2 && silent[x - 1]) continue;   // outline needs both ends
        k = keys[x];
        g = groups[k];
        if (!g) { g = groups[k] = []; order.push(k); }
        g.push(x);
    }
    for (var o = 0; o < order.length; o++) {
        k = order[o];
        g = groups[k];
        var rgb = keyRgb(k);
        mgraphics.set_source_rgba(rgb[0], rgb[1], rgb[2], alpha);
        for (var n = 0; n < g.length; n++) {
            x = g[n];
            if (drawMode === 1) {
                var yTop = yTops[x], yBot = yBots[x];
                if (yBot - yTop < 1) { yTop -= 0.5; yBot += 0.5; }   // very quiet: at least 1 px
                mgraphics.move_to(x + 0.5, yTop);
                mgraphics.line_to(x + 0.5, yBot);
            } else {
                mgraphics.move_to(x - 0.5, yTops[x - 1]);
                mgraphics.line_to(x + 0.5, yTops[x]);
                mgraphics.move_to(x - 0.5, yBots[x - 1]);
                mgraphics.line_to(x + 0.5, yBots[x]);
            }
        }
        mgraphics.stroke();
    }
}

// drawLine(x0, x1, ys, silent, keys, alpha): Line mode for pixel columns x0..x1-1.
// ys holds 4 y values per pixel (first, a, b, last = signal order), placed at x, x+1/3,
// x+2/3, x+1. Each pixel also connects from the previous pixel's last point (same x), so
// consecutive non-silent pixels form one continuous path; a silent pixel breaks it.
// Segments are collected per color key (one stroke per distinct color, round joins/caps).
function drawLine(x0, x1, ys, silent, keys, alpha) {
    if (x1 <= x0) return;
    var groups = {}, order = [], x, k, g, j;
    for (x = x0; x < x1; x++) {
        if (silent[x]) continue;
        k = keys[x];
        g = groups[k];
        if (!g) { g = groups[k] = []; order.push(k); }
        var b = x * 4;
        var px = x, py;
        if (x > 0 && !silent[x - 1]) { py = ys[b - 1]; }       // connect from previous pixel's last point
        else { py = ys[b]; }
        for (j = 0; j < 4; j++) {
            var nx = x + j / 3, ny = ys[b + j];
            g.push(px, py, nx, ny);
            px = nx; py = ny;
        }
    }
    mgraphics.set_line_width(LINE_W);
    mgraphics.set_line_cap("round");
    mgraphics.set_line_join("round");
    for (var o = 0; o < order.length; o++) {
        k = order[o];
        g = groups[k];
        var rgb = keyRgb(k);
        mgraphics.set_source_rgba(rgb[0], rgb[1], rgb[2], alpha);
        var ex = NaN, ey = NaN;
        for (var n = 0; n < g.length; n += 4) {
            if (g[n] !== ex || g[n + 1] !== ey) mgraphics.move_to(g[n], g[n + 1]);   // new sub-path only at gaps
            mgraphics.line_to(g[n + 2], g[n + 3]);
            ex = g[n + 2]; ey = g[n + 3];
        }
        mgraphics.stroke();
    }
    mgraphics.set_line_cap("butt");
    mgraphics.set_line_join("miter");
}

// grid(on): 1 = draw the dB / time grid, 0 = hide it.
function grid(on) {
    gridOn = on ? 1 : 0;
    mgraphics.redraw();
}

// xunits(u): 0 = beats, 1 = milliseconds (time grid labels and hover time).
function xunits(u) {
    xUnitsMs = u ? 1 : 0;
    mgraphics.redraw();
}

// label(str, x, y, rgba): draw a small 9 px text with its baseline at y.
function label(str, x, y, r, g, b, a) {
    mgraphics.select_font_face("Arial");
    mgraphics.set_font_size(9);
    mgraphics.set_source_rgba(r, g, b, a);
    mgraphics.move_to(x, y);
    mgraphics.show_text(str);
}

// hline(y, w, r, g, b, a): 1 px horizontal line across the view, snapped to pixels.
function hline(y, w, r, g, b, a) {
    var yy = Math.round(y) + 0.5;
    mgraphics.set_source_rgba(r, g, b, a);
    mgraphics.set_line_width(1);
    mgraphics.move_to(0, yy);
    mgraphics.line_to(w, yy);
    mgraphics.stroke();
}

// dbToPx(db, amp): distance from the centre line (pixels) of a dBFS level, incl. display gain.
function dbToPx(db, amp) {
    return Math.pow(10, db / 20) * amp;
}

// pxToDb(dy, amp): dBFS of the real signal at a distance dy (pixels) from the centre line.
// Display gain is already inside amp, so it is divided out. Returns null for dy = 0 (-inf).
function pxToDb(dy, amp) {
    var a = Math.abs(dy) / amp;
    return a > 1e-6 ? 20 * Math.log(a) / Math.LN10 : null;
}

// fmtDb(db): "-12.3 dB", or "-inf" for silence.
function fmtDb(db) {
    return (db === null || db < -120) ? "-inf" : db.toFixed(1) + " dB";
}

// drawDbGrid(w, mid, amp): horizontal grid lines at the linear positions of dB values,
// both halves. Majors are labelled and >= 12 px apart, all lines >= 6 px apart; lines
// outside the view are skipped. 0 dBFS gets a faint red tint.
function drawDbGrid(w, mid, amp) {
    var drawn = [];                              // distances (px from centre) of accepted lines
    var i, d, ok, k;
    var lastMajor = Infinity;
    // majors first (largest first)
    for (i = 0; i < DB_MAJOR.length; i++) {
        d = dbToPx(DB_MAJOR[i], amp);
        if (d > mid - 0.5) continue;             // outside the view
        if (lastMajor - d < 12) continue;        // label would collide
        lastMajor = d;
        drawn.push(d);
        var red = (DB_MAJOR[i] === 0);
        var txt = String(DB_MAJOR[i]);
        for (var half = -1; half <= 1; half += 2) {
            var y = mid + half * d;
            if (red) hline(y, w, 1, 0.25, 0.25, 0.35);
            else hline(y, w, 0.18, 0.18, 0.18, 1);   // #2e2e2e
            label(txt, 2, half < 0 ? Math.round(y) - 2 : Math.round(y) + 9, 0.44, 0.44, 0.44, 1);  // #707070
        }
    }
    // minors: only where >= 6 px away from every accepted line
    for (i = 0; i < DB_MINOR.length; i++) {
        d = dbToPx(DB_MINOR[i], amp);
        if (d > mid - 0.5) continue;
        ok = true;
        for (k = 0; k < drawn.length; k++) if (Math.abs(drawn[k] - d) < 6) { ok = false; break; }
        if (!ok) continue;
        drawn.push(d);
        hline(mid - d, w, 0.12, 0.12, 0.12, 1);  // #1f1f1f
        hline(mid + d, w, 0.12, 0.12, 0.12, 1);
    }
}

// vline(x, h, r, g, b, a): 1 px vertical line over the full height.
function vline(x, h, r, g, b, a) {
    var xx = Math.round(x) + 0.5;
    mgraphics.set_source_rgba(r, g, b, a);
    mgraphics.set_line_width(1);
    mgraphics.move_to(xx, 0);
    mgraphics.line_to(xx, h);
    mgraphics.stroke();
}

// fracLabel(beatFrac): label for a line inside a beat window shorter than 1 beat.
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

// drawTimeGrid(w, h, win, tempo): vertical grid. Beats: majors every beat (label = beat
// number in the window), minors every 1/16 note (+ 1/32 if >= 12 px apart). ms: "nice"
// 1/2/5 x 10^n step with majors >= 50 px apart, minors = step/5 if >= 8 px apart.
function drawTimeGrid(w, h, win, tempo) {
    var ty = h - 2;                              // label baseline
    var t, x;
    if (!xUnitsMs) {
        var pxBeat = w / win;
        var minorStep = 0.25;
        if (pxBeat * 0.125 >= 12) minorStep = 0.125;
        if (pxBeat * minorStep >= 4) {
            for (t = 0; t < win - 1e-6; t += minorStep) {
                if (Math.abs(t - Math.round(t)) < 1e-6) continue;   // majors drawn below
                vline(t * pxBeat, h, 0.12, 0.12, 0.12, 1);
            }
        }
        var stride = Math.max(1, Math.ceil(18 / pxBeat));   // label every Nth beat if crowded
        for (t = 0; t < win - 1e-6; t += 1) {
            vline(t * pxBeat, h, 0.18, 0.18, 0.18, 1);
            if (Math.round(t) % stride === 0) label(String(Math.round(t) + 1), t * pxBeat + 3, ty, 0.44, 0.44, 0.44, 1);
        }
        if (win < 1) {                           // short windows: label quarter-beat lines
            vline(0, h, 0.18, 0.18, 0.18, 1);
            for (t = 0.25; t < win - 1e-6; t += 0.25) label(fracLabel(t), t * pxBeat + 3, ty, 0.44, 0.44, 0.44, 1);
            label("1", 3, ty, 0.44, 0.44, 0.44, 1);
        }
    } else {
        var totalMs = win * 60000 / tempo;
        var pxMs = w / totalMs;
        var step = niceStep(50 / pxMs);          // smallest 1/2/5 x 10^n ms with majors >= 50 px
        var minor = step / 5;
        if (minor * pxMs >= 8) {
            for (t = 0; t < totalMs; t += minor) {
                if (Math.abs(t / step - Math.round(t / step)) < 1e-6) continue;
                vline(t * pxMs, h, 0.12, 0.12, 0.12, 1);
            }
        }
        for (t = 0; t < totalMs; t += step) {
            x = t * pxMs;
            vline(x, h, 0.18, 0.18, 0.18, 1);
            label(Math.round(t * 10) / 10 + " ms", x + 3, ty, 0.44, 0.44, 0.44, 1);
        }
    }
}

// drawHover(...): crosshair, peak tick, tooltip (Peak / Cursor / Time) and pinned line.
function drawHover(w, h, mid, amp, mins, maxs, win, tempo) {
    var hx = Math.max(0, Math.min(w - 1, hover.x));
    var hy = Math.max(0, Math.min(h, hover.y));

    // dashed crosshair
    mgraphics.set_source_rgba(1, 1, 1, 0.3);
    mgraphics.set_line_width(1);
    var i;
    for (i = 0; i < h; i += 6) { mgraphics.move_to(Math.floor(hx) + 0.5, i); mgraphics.line_to(Math.floor(hx) + 0.5, Math.min(h, i + 3)); }
    for (i = 0; i < w; i += 6) { mgraphics.move_to(i, Math.round(hy) + 0.5); mgraphics.line_to(Math.min(w, i + 3), Math.round(hy) + 0.5); }
    mgraphics.stroke();

    // peak under x +/- 2 px (sample peak of the buffer columns, real signal, no display gain)
    var c0 = Math.max(0, Math.floor((hx - 2) * COLS / w));
    var c1 = Math.min(COLS, Math.ceil((hx + 3) * COLS / w));
    var pk = 0;
    for (var c = c0; c < c1; c++) pk = Math.max(pk, Math.abs(mins[c]), Math.abs(maxs[c]));
    var pkDb = pk > 1e-6 ? 20 * Math.log(pk) / Math.LN10 : null;
    if (pkDb !== null) {                         // short tick at the peak's y (top half)
        var py = mid - pk * amp;
        if (py >= 0) {
            mgraphics.set_source_rgba(1, 0.82, 0.1, 1);   // #ffd21a
            mgraphics.move_to(hx - 5, Math.round(py) + 0.5);
            mgraphics.line_to(hx + 6, Math.round(py) + 0.5);
            mgraphics.stroke();
        }
    }

    // time at the cursor
    var beats = hx / w * win;
    var timeStr = xUnitsMs ? (beats * 60000 / tempo).toFixed(1) + " ms" : "beat " + (1 + beats).toFixed(2);
    var lines = ["Peak   " + fmtDb(pkDb), "Cursor " + fmtDb(pxToDb(hy - mid, amp)), "Time   " + timeStr];

    // tooltip box, kept inside the view
    mgraphics.select_font_face("Arial");
    mgraphics.set_font_size(10);
    var bw = 0;
    for (i = 0; i < 3; i++) bw = Math.max(bw, mgraphics.text_measure(lines[i])[0]);
    bw += 8;
    var bh = 3 * 12 + 4;
    var bx = hx + 10, by = hy + 10;
    if (bx + bw > w) bx = hx - 10 - bw;
    if (by + bh > h) by = hy - 10 - bh;
    bx = Math.max(0, bx); by = Math.max(0, by);
    mgraphics.set_source_rgba(0, 0, 0, 0.8);
    mgraphics.rectangle(bx, by, bw, bh);
    mgraphics.fill();
    mgraphics.set_source_rgba(0.88, 0.88, 0.88, 1);   // #e0e0e0
    for (i = 0; i < 3; i++) {
        mgraphics.move_to(bx + 4, by + 12 + i * 12 - 1);
        mgraphics.show_text(lines[i]);
    }
}

// drawPin(w, mid, amp): the pinned reference line (both halves) with its dB value.
function drawPin(w, mid, amp) {
    var d = dbToPx(pinDb, amp);
    if (d > mid - 0.5) return;                   // outside the view at the current gain
    var txt = fmtDb(pinDb);
    for (var half = -1; half <= 1; half += 2) {
        var y = mid + half * d;
        hline(y, w, 0.4, 0.8, 1, 0.8);
        label(txt, w - 44, half < 0 ? Math.round(y) - 2 : Math.round(y) + 9, 0.4, 0.8, 1, 1);
    }
}

// onidle(x, y): mouse moves over the view without a button -> hover readout.
function onidle(x, y) {
    hover = { x: x, y: y };
    mgraphics.redraw();
}

// onidleout(): mouse left the view -> hide the readout.
function onidleout() {
    hover = null;
    mgraphics.redraw();
}

// ondrag(x, y): mouse moves with a button held -> readout follows (fallback path).
function ondrag(x, y) {
    hover = { x: x, y: y };
    mgraphics.redraw();
}

// onclick(x, y): pin a reference line at the clicked level; clicking again clears it.
function onclick(x, y) {
    hover = { x: x, y: y };
    if (pinDb !== null) {
        pinDb = null;
    } else {
        var h = mgraphics.size[1];
        var amp = (h * 0.5 - 2) * gainLin;
        pinDb = pxToDb(y - h * 0.5, amp);        // null if exactly on the centre line
    }
    mgraphics.redraw();
}

// bang(): called by the qmetro; just schedule a repaint.
function bang() {
    mgraphics.redraw();
}

// paint(): times paintBody() (average ms posted every 100 frames), see paintBody.
// Note: mgraphics records drawing commands, so this measures the JS side of a frame.
function paint() {
    var t0 = Date.now();
    paintBody();
    paintMsSum += Date.now() - t0;
    if (++paintFrames >= 100) {
        post("duckScope: paint avg " + (paintMsSum / paintFrames).toFixed(2) + " ms over " + paintFrames + " frames\n");
        paintMsSum = 0;
        paintFrames = 0;
    }
}

// paintBody(): background, grid, centre line, colored waveform (with ghost), pinned line, playhead, hover readout.
function paintBody() {
    var w = mgraphics.size[0];
    var h = mgraphics.size[1];
    var mid = h * 0.5;
    var amp0 = mid - 2;                      // pixels for amplitude 1.0 at 0 dB gain
    var amp = amp0 * gainLin;                // pixels for amplitude 1.0 incl. display gain

    // background #141414
    mgraphics.set_source_rgba(0.078, 0.078, 0.078, 1);
    mgraphics.rectangle(0, 0, w, h);
    mgraphics.fill();

    // grid (under the waveform): needs window length + tempo from the meta buffer
    var metaG = bufMeta ? toArray(bufMeta.peek(1, 0, 5)) : [];
    var win = (metaG.length > 1 && metaG[1] > 0) ? metaG[1] : 1;
    var tempo = (metaG.length > 4 && metaG[4] > 0) ? metaG[4] : 120;
    if (gridOn) {
        drawDbGrid(w, mid, amp);
        drawTimeGrid(w, h, win, tempo);
    }

    // centre line
    mgraphics.set_source_rgba(0.25, 0.25, 0.25, 1);
    mgraphics.set_line_width(1);
    mgraphics.move_to(0, Math.round(mid) + 0.5);
    mgraphics.line_to(w, Math.round(mid) + 0.5);
    mgraphics.stroke();

    if (!bufScope || !bufMeta) return;       // not bound yet

    var mins = toArray(bufScope.peek(1, 0, COLS));
    var maxs = toArray(bufScope.peek(2, 0, COLS));
    var bandL = toArray(bufScope.peek(5, 0, COLS));   // low / mid / high band peaks (gen~ ch 5-7)
    var bandM = toArray(bufScope.peek(6, 0, COLS));
    var bandH = toArray(bufScope.peek(7, 0, COLS));
    var firsts = toArray(bufScope.peek(9, 0, COLS));  // first / last mono sample, order flag (Phase 3b, ch 9-11)
    var lasts = toArray(bufScope.peek(10, 0, COLS));
    var ords = toArray(bufScope.peek(11, 0, COLS));
    var meta = toArray(bufMeta.peek(1, 0, 5));
    if (mins.length < COLS || maxs.length < COLS || meta.length < 1) return;
    var haveLine = firsts.length >= COLS && lasts.length >= COLS && ords.length >= COLS;   // false if the buffer has only 8 channels

    // waveform: for each pixel column take min/max over the buffer columns it covers
    // Line mode additionally needs the signal order: ys = 4 y values per pixel (first, a, b, last)
    var yTops = [], yBots = [], silent = [], keys = [], ys = [];
    for (var x = 0; x < w; x++) {
        var c0 = Math.floor(x * COLS / w);
        var c1 = Math.max(c0 + 1, Math.floor((x + 1) * COLS / w));
        var lo = mins[c0], hi = maxs[c0], bl = 0, bm = 0, bh = 0, cLo = c0, cHi = c0;
        for (var c = c0; c < c1 && c < COLS; c++) {
            if (mins[c] < lo) { lo = mins[c]; cLo = c; }
            if (maxs[c] > hi) { hi = maxs[c]; cHi = c; }
            if (bandL[c] > bl) bl = bandL[c];
            if (bandM[c] > bm) bm = bandM[c];
            if (bandH[c] > bh) bh = bandH[c];
        }
        var isSilent = Math.max(hi, -lo) < SILENCE;   // |min| and |max| both below -80 dBFS
        silent.push(isSilent);
        keys.push(isSilent ? -1 : pixelKey(Math.max(hi, -lo), bl, bm, bh));
        yTops.push(Math.max(0, Math.min(h, mid - hi * amp)));   // clamp to the view
        yBots.push(Math.max(0, Math.min(h, mid - lo * amp)));
        if (drawMode === 0 && haveLine) {
            // time order of min vs max: same buffer column -> its order flag, else column order
            var minFirst = (cLo === cHi) ? ords[cLo] > 0.5 : cLo < cHi;
            var cl = Math.min(c1, COLS) - 1;
            var vA = minFirst ? lo : hi, vB = minFirst ? hi : lo;
            ys.push(Math.max(0, Math.min(h, mid - firsts[c0] * amp)),
                    Math.max(0, Math.min(h, mid - vA * amp)),
                    Math.max(0, Math.min(h, mid - vB * amp)),
                    Math.max(0, Math.min(h, mid - lasts[cl] * amp)));
        } else {
            ys.push(yTops[x], yTops[x], yBots[x], yBots[x]);   // fallback / unused
        }
    }

    // split at the playhead: pixels left of it are fresh, pixels right of it are
    // the previous sweep ("ghost"). While frozen the whole picture is one piece.
    var col = meta[0];
    var frozen = meta.length > 3 && meta[3] > 0.5;
    var px = frozen ? w : Math.min(w, Math.floor((col + 0.5) * w / COLS) + 1);
    if (drawMode === 0) {
        drawLine(0, px, ys, silent, keys, 1);
        if (showGhost) drawLine(px, w, ys, silent, keys, 0.35);
    } else {
        drawRange(0, px, yTops, yBots, silent, keys, 1);
        if (showGhost) drawRange(px, w, yTops, yBots, silent, keys, 0.35);
    }

    if (pinDb !== null) drawPin(w, mid, amp);

    // playhead: white 1 px line at the column being written (only if enabled)
    if (showPlayhead && !frozen) {
        var lx = Math.floor((col + 0.5) * w / COLS) + 0.5;
        mgraphics.set_source_rgba(1, 1, 1, 1);
        mgraphics.move_to(lx, 0);
        mgraphics.line_to(lx, h);
        mgraphics.stroke();
    }

    // hover readout on top of everything
    if (hover) drawHover(w, h, mid, amp, mins, maxs, win, tempo);

    // VERIFY (once): gen~ is bound to the buffers and writing to them
    if (!seenGenWrite && col > 0) {
        seenGenWrite = true;
        post("duckScope: VERIFY gen~ writes meta (column " + col + ") OK\n");
    }
}

// Repaint when the device is resized.
function onresize(w, h) {
    mgraphics.redraw();
}
onresize.local = 1;
