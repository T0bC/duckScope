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
 Colors (Phase 3 / 3c). Ramp 0 "Signalizer" (default): per pixel the band energies
 E = RMS^2 of the low / mid / high band (gen~ ch 5-7, LR4 split 300 / 3000 Hz, smoothed)
 are mixed additively with three band colors and normalised so the brightest channel is 1
 (level-independent; model after Signalizer, GPL-3, Janus Thorborg,
 github.com/jthorborg/signalizer, re-implemented in colormaps.js). Ramps 1-8: hue = frequency
 position t = (0.5*M + H) / (L + M + H), looked up in the ramp; Mono 9 = grey.
 Colors are always full brightness (Level Shade and Auto Gain were removed in Phase 3c fix
 round 1: too little visible effect / the Gain dial covers it). Pixels are grouped by
 quantized color (Signalizer: 16 levels per channel; ramps: 32 hue steps) so a frame needs one
 stroke per distinct color, not one per pixel. Paint time (peek / compute / draw) is measured
 and posted to the Max Console every 100 frames ("duckScope: paint ... [incr]" or "[full]").
 INCREMENTAL DRAWING (Phase 3c fix round 1): the waveform is kept in vertical TILES (TILE px
 wide, each an offscreen MGraphics turned into an Image). Each frame only the tiles touched by
 the pixel columns that gen~ wrote since the last frame are cleared (fresh surface) and redrawn;
 all tiles are then composited onto the screen (alpha 1; ghost = also right of the playhead, undimmed since fix 2
 of it) between the cheap background / grid layer and the cheap playhead / hover / pin layer.
 Everything that changes the picture as a whole (size, Gain, Draw, Ramp, window length,
 buffers, a jump of the write column) invalidates all tiles. If offscreen drawing is not
 available the old full redraw is used ("duckScope: incremental drawing unavailable").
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
   ramp <0..9>                      color ramp: Signalizer (default), Spectral, RdYlBu, PuOr,
                                    RdBu, Viridis, Heatmap, Magma, Inferno, Mono

 Mouse (v8ui/jsui event handlers): onidle/onidleout = hover readout, onclick = pin /
 unpin reference line, ondrag = readout keeps following while the button is held
 (this also gives a working readout if onidle should not fire in v8ui).

 Buffer layout (see docs/PLAN.md 3.3):
   scope: 2048 frames; channel 1 = column min, 2 = column max, 5/6/7 = low/mid/high band RMS (smoothed),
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
var rampIdx = 0;            // Ramp parameter: 0 Signalizer, 1 Spectral ... 8 Inferno, 9 Mono
var colorCache = {};        // quantized color key -> [r, g, b] 0..1 (cleared when the ramp changes)
var sigTmp = [0, 0, 0];     // reused scratch color for colormaps.signalizer()
var HUE_STEPS = 32;         // hue quantization (t = 0..1 in 32 steps)
var paintMsSum = 0;         // paint-time measurement (Date.now, ms): total and the three phases
var paintPeekSum = 0;       //   peek   = reading the buffers
var paintCompSum = 0;       //   compute = per-pixel min/max/color keys
var paintDrawSum = 0;       //   draw   = issuing mgraphics commands
var paintFrames = 0;
// per-pixel work arrays, reused every frame (re-allocated only when the width changes)
var arrW = 0, yTops = null, yBots = null, silent = null, keys = null, ys = null;
var brk = null;             // per pixel break flag (3c fix 2)

// incremental drawing state (see header)
var TILE = 16;              // tile width in px (waveform offscreen surfaces)
var tiles = [];             // per tile: Image of its waveform, or null (nothing to show)
var tilesW = 0, tilesH = 0; // size the tiles were built for
var dirtyAll = true;        // true = redraw every tile next frame
var prevCol = -1;           // write column (meta[0]) at the previous frame (-1 = none)
var lastWin = -1;           // window length (meta[1]) at the previous frame
var incrFailed = false;     // true = offscreen drawing unavailable -> full redraw every frame
var usedIncr = false;       // path used by the last frame (for the Console line)
var haveLineLast = false;   // Line data (ch 9-11) availability at the last full tile build

var COLS = 2048;            // frames per scope buffer
var bufScope = null;        // Buffer object for scope data
var bufMeta = null;         // Buffer object for meta data
var seenGenWrite = false;   // becomes true once gen~ has written a column > 0
var drawMode = 0;           // 0 = Line, 1 = Fill, 2 = Outline (Draw parameter)
var LINE_W = 1.5;           // Line mode stroke width in px
var showPlayhead = 0;       // 0 = hidden, 1 = visible (Playhead parameter)
var showGhost = 1;          // 1 = dimmed previous sweep right of the playhead (Ghost parameter)
var gainDb = 0;             // display gain in dB (Gain parameter)
var gainLin = 1;            // display gain as a linear factor; every pixel <-> dBFS
                            // conversion (grid, readout, pin) uses this one (true dBFS)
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
        invalidate();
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

// invalidate(): force a redraw of every waveform tile at the next paint.
function invalidate() {
    dirtyAll = true;
}

// draw(mode): 0 = Line, 1 = Fill, 2 = Outline.
function draw(mode) {
    drawMode = Math.max(0, Math.min(2, Math.round(Number(mode) || 0)));
    invalidate();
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
    invalidate();
    mgraphics.redraw();
}

// ghost(on): 1 = columns right of the playhead (older sweep) stay visible, dimmed;
//            0 = only the part already redrawn in this sweep is shown.
function ghost(on) {
    showGhost = on ? 1 : 0;
    mgraphics.redraw();
}

// ramp(i): select the color mode (0 Signalizer, 1 Spectral, 2 RdYlBu, 3 PuOr, 4 RdBu,
// 5 Viridis, 6 Heatmap, 7 Magma, 8 Inferno, 9 Mono).
function ramp(i) {
    rampIdx = Math.max(0, Math.min(9, Math.round(Number(i) || 0)));
    colorCache = {};
    invalidate();
    mgraphics.redraw();
}

// keyRgb(key): color for a quantized key, cached per ramp (cleared in ramp()).
// Signalizer: key = r4 << 8 | g4 << 4 | b4 (16 levels per channel).
// Ramps: key = hue step (0..HUE_STEPS-1), full brightness. Without colormaps.js: grey.
function keyRgb(key) {
    var c = colorCache[key];
    if (c) return c;
    if (!colormaps) c = [0.69, 0.69, 0.69];
    else if (rampIdx === 0) c = [((key >> 8) & 15) / 15, ((key >> 4) & 15) / 15, (key & 15) / 15];
    else c = colormaps.ramp(rampIdx, key / (HUE_STEPS - 1));
    colorCache[key] = c;
    return c;
}

// pixelKey(L, M, H): quantized color key for one non-silent pixel column from the band RMS
// values (brightness is always 1). Signalizer: band mix (colormaps.signalizer), quiet -> grey.
// Ramps: hue step from t = (0.5 M + H) / (L + M + H); constant ramps (Mono) use step 0.
function pixelKey(L, M, H) {
    if (rampIdx === 0) {
        if (!colormaps) return 0;
        if (!colormaps.signalizer(L, M, H, sigTmp)) { sigTmp[0] = sigTmp[1] = sigTmp[2] = 0.69; }   // Mono grey
        return (Math.round(sigTmp[0] * 15) << 8) | (Math.round(sigTmp[1] * 15) << 4) | Math.round(sigTmp[2] * 15);
    }
    var t = (0.5 * M + H) / (L + M + H + 1e-9);
    return (colormaps && colormaps.isConstant(rampIdx)) ? 0 : Math.round(t * (HUE_STEPS - 1));
}

// drawRange(g, xoff, from, to, lo, alpha): Fill / Outline for pixel columns from..to-1 onto
// the drawing context g (mgraphics or a tile MGraphics); x is shifted by -xoff. lo = first
// pixel whose data is valid (Outline needs the previous pixel, so its first segment is at lo+1).
// Silent columns (peak below -80 dBFS) are skipped, outlines break there.
// (drawMode 1) Fill = one vertical min..max line per pixel; (drawMode 2) Outline = colored
// segments along the max path and along the min path (segment ending at pixel x uses x's
// color). Pixels are grouped by color key so each distinct color is one stroke.
// Returns the number of drawn pixels.
function drawRange(g, xoff, from, to, lo, alpha) {
    if (to <= from) return 0;
    var x, k, grp, groups = {}, order = [], cnt = 0;
    g.set_line_width(1);
    // collect pixel lists per color key
    for (x = (drawMode === 1 ? from : Math.max(lo + 1, from)); x < to; x++) {
        if (silent[x]) continue;
        if (drawMode === 2 && (silent[x - 1] || brk[x])) continue;   // outline needs both ends; break flag (3c fix 2) = no segment into x
        k = keys[x];
        grp = groups[k];
        if (!grp) { grp = groups[k] = []; order.push(k); }
        grp.push(x);
        cnt++;
    }
    for (var o = 0; o < order.length; o++) {
        k = order[o];
        grp = groups[k];
        var rgb = keyRgb(k);
        g.set_source_rgba(rgb[0], rgb[1], rgb[2], alpha);
        for (var n = 0; n < grp.length; n++) {
            x = grp[n];
            if (drawMode === 1) {
                var yTop = yTops[x], yBot = yBots[x];
                if (yBot - yTop < 1) { yTop -= 0.5; yBot += 0.5; }   // very quiet: at least 1 px
                g.move_to(x - xoff + 0.5, yTop);
                g.line_to(x - xoff + 0.5, yBot);
            } else {
                g.move_to(x - xoff - 0.5, yTops[x - 1]);
                g.line_to(x - xoff + 0.5, yTops[x]);
                g.move_to(x - xoff - 0.5, yBots[x - 1]);
                g.line_to(x - xoff + 0.5, yBots[x]);
            }
        }
        g.stroke();
    }
    return cnt;
}

// drawLine(g, xoff, from, to, lo, alpha): Line mode for pixel columns from..to-1 onto the
// drawing context g (mgraphics or a tile MGraphics); x is shifted by -xoff. ys holds 4 y
// values per pixel (first, a, b, last = signal order), placed at x, x+1/3, x+2/3, x+1. Each
// pixel also connects from the previous pixel's last point (same x) unless it is the first
// valid pixel lo, so consecutive non-silent pixels form one continuous path; a silent pixel
// breaks it. Segments are collected per color key (one stroke per distinct color, round
// joins/caps). Returns the number of drawn pixels.
function drawLine(g, xoff, from, to, lo, alpha) {
    if (to <= from) return 0;
    var groups = {}, order = [], x, k, grp, j, cnt = 0;
    for (x = from; x < to; x++) {
        if (silent[x]) continue;
        k = keys[x];
        grp = groups[k];
        if (!grp) { grp = groups[k] = []; order.push(k); }
        var b = x * 4;
        var px = x - xoff, py;
        if (x > lo && !silent[x - 1] && !brk[x]) { py = ys[b - 1]; }   // brk = transport jump before this pixel: no connector      // connect from previous pixel's last point
        else { py = ys[b]; }
        for (j = 0; j < 4; j++) {
            var nx = x - xoff + j / 3, ny = ys[b + j];
            grp.push(px, py, nx, ny);
            px = nx; py = ny;
        }
        cnt++;
    }
    g.set_line_width(LINE_W);
    g.set_line_cap("round");
    g.set_line_join("round");
    for (var o = 0; o < order.length; o++) {
        k = order[o];
        grp = groups[k];
        var rgb = keyRgb(k);
        g.set_source_rgba(rgb[0], rgb[1], rgb[2], alpha);
        var ex = NaN, ey = NaN;
        for (var n = 0; n < grp.length; n += 4) {
            if (grp[n] !== ex || grp[n + 1] !== ey) g.move_to(grp[n], grp[n + 1]);   // new sub-path only at gaps
            g.line_to(grp[n + 2], grp[n + 3]);
            ex = grp[n + 2]; ey = grp[n + 3];
        }
        g.stroke();
    }
    g.set_line_cap("butt");
    g.set_line_join("miter");
    return cnt;
}

// drawWave(g, xoff, from, to, lo, alpha): draw pixel columns from..to-1 in the current Draw mode.
function drawWave(g, xoff, from, to, lo, alpha) {
    return drawMode === 0 ? drawLine(g, xoff, from, to, lo, alpha) : drawRange(g, xoff, from, to, lo, alpha);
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

// ensureArrays(w): (re)allocate the per-pixel work arrays when the width changes.
function ensureArrays(w) {
    if (arrW === w) return;
    arrW = w;
    yTops = new Float32Array(w);
    yBots = new Float32Array(w);
    silent = new Uint8Array(w);
    keys = new Int32Array(w);
    brk = new Uint8Array(w);          // 1 = break flag (gen~ ch 12) in a buffer column merged into this pixel
    ys = new Float32Array(w * 4);
}

// Per-frame data shared by computePixels() / drawing (set in paintBody).
var dMins = null, dMaxs = null, dBL = null, dBM = null, dBH = null;   // peeked channels
var dBrk = null;                                                     // break flag channel (gen~ ch 12), Line / Outline only
var dFirsts = null, dLasts = null, dOrds = null;                     // Line mode channels
var dNeedBands = false, dHaveLine = false;                           // which of them are valid
var dAmp = 1, dMid = 0, dH = 0;                                      // y scale for this frame

// computePixels(xa, xb, w): fill yTops / yBots / ys / silent / keys for pixel columns
// xa..xb-1: min/max over the buffer columns each pixel covers (Line mode also needs the
// signal order: ys = 4 y values per pixel: first, a, b, last) and the color key.
function computePixels(xa, xb, w) {
    var mid = dMid, amp = dAmp, h = dH;
    for (var x = xa; x < xb; x++) {
        var c0 = Math.floor(x * COLS / w);
        var c1 = Math.max(c0 + 1, Math.floor((x + 1) * COLS / w));
        var lo = dMins[c0], hi = dMaxs[c0], bl = 0, bm = 0, bh = 0, cLo = c0, cHi = c0;
        for (var c = c0; c < c1 && c < COLS; c++) {
            if (dMins[c] < lo) { lo = dMins[c]; cLo = c; }
            if (dMaxs[c] > hi) { hi = dMaxs[c]; cHi = c; }
            if (dNeedBands) {
                if (dBL[c] > bl) bl = dBL[c];
                if (dBM[c] > bm) bm = dBM[c];
                if (dBH[c] > bh) bh = dBH[c];
            }
        }
        var bf = 0;
        if (dBrk) for (var cb = c0; cb < c1 && cb < COLS; cb++) if (dBrk[cb] > 0.5) { bf = 1; break; }
        brk[x] = bf;
        var isSilent = Math.max(hi, -lo) < SILENCE;   // |min| and |max| both below -80 dBFS
        silent[x] = isSilent ? 1 : 0;
        keys[x] = isSilent ? -1 : pixelKey(bl, bm, bh);
        yTops[x] = Math.max(0, Math.min(h, mid - hi * amp));   // clamp to the view
        yBots[x] = Math.max(0, Math.min(h, mid - lo * amp));
        if (dHaveLine) {
            // time order of min vs max: same buffer column -> its order flag, else column order
            var minFirst = (cLo === cHi) ? dOrds[cLo] > 0.5 : cLo < cHi;
            var cl = Math.min(c1, COLS) - 1;
            var vA = minFirst ? lo : hi, vB = minFirst ? hi : lo;
            ys[x * 4] = Math.max(0, Math.min(h, mid - dFirsts[c0] * amp));
            ys[x * 4 + 1] = Math.max(0, Math.min(h, mid - vA * amp));
            ys[x * 4 + 2] = Math.max(0, Math.min(h, mid - vB * amp));
            ys[x * 4 + 3] = Math.max(0, Math.min(h, mid - dLasts[cl] * amp));
        } else {
            ys[x * 4] = ys[x * 4 + 1] = yTops[x];   // fallback (Fill/Outline / 8-channel buffer): band
            ys[x * 4 + 2] = ys[x * 4 + 3] = yBots[x];
        }
    }
}

// paint(): runs paintBody() and posts the average paint time (and its peek / compute /
// draw breakdown) every 100 frames. Note: mgraphics records drawing commands, so
// "draw" is the JS side of issuing them, not the rasterisation.
function paint() {
    var t0 = Date.now();
    paintBody();
    paintMsSum += Date.now() - t0;
    if (++paintFrames >= 100) {
        post("duckScope: paint avg " + (paintMsSum / paintFrames).toFixed(2) + " ms (peek " +
             (paintPeekSum / paintFrames).toFixed(2) + ", compute " + (paintCompSum / paintFrames).toFixed(2) +
             ", draw " + (paintDrawSum / paintFrames).toFixed(2) + ") over " + paintFrames + " frames" +
             (usedIncr ? " [incr]" : " [full]") + "\n");
        paintMsSum = paintPeekSum = paintCompSum = paintDrawSum = 0;
        paintFrames = 0;
    }
}

// freeTile(i): release the Image of tile i (if any) and clear the slot.
function freeTile(i) {
    var im = tiles[i];
    if (im && im.freepeer) { try { im.freepeer(); } catch (e) { } }
    tiles[i] = null;
}

// resetTiles(w, h): drop all tiles and size the tile list for a w x h view.
function resetTiles(w, h) {
    for (var i = 0; i < tiles.length; i++) freeTile(i);
    tiles = [];
    for (i = 0; i < Math.ceil(w / TILE); i++) tiles.push(null);
    tilesW = w; tilesH = h;
}

// markDirty(flags, col, wp, w): mark the tiles touched by the buffer columns written since the
// last frame: from (previous write pixel - 3) to (current write pixel + 1), wrapping at the
// window end (the loop handles both pieces). A forward jump of more than half the buffer
// (transport relocation, offset change, wrap backwards) invalidates everything instead.
// Same write column as last frame = nothing changed (e.g. transport stopped + Freeze).
function markDirty(flags, col, wp, w) {
    if (prevCol < 0 || col === prevCol) return;              // first frame is handled by dirtyAll
    var d = (col - prevCol + COLS) % COLS;
    if (d > COLS / 2) { dirtyAll = true; return; }
    var p0 = Math.floor(prevCol * w / COLS) - 3, p1 = wp + 1;
    if (p1 < p0) p1 += w;                                    // wrapped past the window end: second piece starts at pixel 0
    for (var p = p0; p <= p1; p++) {
        var q = ((p % w) + w) % w;
        flags[Math.floor(q / TILE)] = 1;
    }
}

// renderTile(i, w, h): clear tile i (fresh transparent offscreen surface) and redraw the
// pixel columns of the tile plus 1 px margin each side (so Line / Outline join the neighbours;
// the margin geometry outside the surface is clipped). Returns the Image (or null if the
// tile has nothing to show). Throws if offscreen drawing is unavailable.
function renderTile(i, w, h) {
    var x0 = i * TILE, x1 = Math.min(w, x0 + TILE);
    var lo = Math.max(0, x0 - 1), hi = Math.min(w, x1 + 1);
    var any = false;
    for (var x = lo; x < hi; x++) if (!silent[x]) { any = true; break; }
    freeTile(i);
    if (!any) return;                                        // silent tile: nothing to draw, nothing to composite
    var off = new MGraphics(x1 - x0, h);                     // new surface = transparent
    off.relative_coords = 0;
    off.autofill = 0;
    drawWave(off, x0, lo, hi, lo, 1);
    tiles[i] = new Image(off);                               // snapshot used for compositing
}

// compositeTiles(w, h, px, ghost): copy the tile Images to the main canvas: columns left of px
// (current sweep) and, if Ghost is on, also columns from px on (previous sweep), all at alpha 1
// (the 35 % ghost dimming was removed in 3c fix round 2, user request). Alpha comes from the source color alpha before image_surface_draw (the
// way Max's own CanvasExtension.js does it).
function compositeTiles(w, h, px, ghostOn) {
    for (var i = 0; i < tiles.length; i++) {
        var im = tiles[i];
        if (!im) continue;
        var x0 = i * TILE, x1 = Math.min(w, x0 + TILE);
        // 3c fix 2: Ghost On = whole tile at alpha 1 (no dimming, no split); Off = only x0..px
        var cut = ghostOn ? x1 : Math.max(x0, Math.min(x1, px));
        if (cut > x0) blitTile(im, 0, x0, cut - x0, h, 1);
    }
}

// blitTile(im, sx, dx, sw, h, alpha): draw sw columns of a tile image (starting at sx) at x = dx.
function blitTile(im, sx, dx, sw, h, alpha) {
    mgraphics.set_source_rgba(1, 1, 1, alpha);
    mgraphics.image_surface_draw(im, sx, 0, sw, h, dx, 0, sw, h);
}

// paintBody(): 1) peek the buffers, 2) decide which tiles are dirty and redraw them offscreen
// (or compute all pixels for the full-redraw fallback), 3) draw background, grid, centre
// line, waveform (tiles composited, or drawn directly with ghost), pinned line, playhead,
// hover readout.
function paintBody() {
    var w = mgraphics.size[0];
    var h = mgraphics.size[1];
    var mid = h * 0.5;
    var amp = (mid - 2) * gainLin;           // pixels for amplitude 1.0 incl. display gain
    var tA = Date.now();

    // 1) peek. toArray() returns peek's array as is (no copy). Min/max + meta every frame
    // (hover, validity); the other channels only when pixels have to be recomputed.
    var bound = !!(bufScope && bufMeta);
    var meta = bound ? toArray(bufMeta.peek(1, 0, 5)) : [];
    var mins = null, maxs = null;
    if (bound) {
        mins = toArray(bufScope.peek(1, 0, COLS));
        maxs = toArray(bufScope.peek(2, 0, COLS));
    }
    var dataOk = bound && mins.length >= COLS && maxs.length >= COLS && meta.length >= 1;
    var col = dataOk ? meta[0] : 0;
    var win = (meta.length > 1 && meta[1] > 0) ? meta[1] : 1;
    var tempo = (meta.length > 4 && meta[4] > 0) ? meta[4] : 120;
    var frozen = meta.length > 3 && meta[3] > 0.5;
    var wp = Math.min(w - 1, Math.floor(col * w / COLS));    // pixel containing the write column
    var px = frozen ? w : Math.min(w, Math.floor((col + 0.5) * w / COLS) + 1);   // fresh | ghost split

    // 2) which tiles to redraw
    var useIncr = dataOk && !incrFailed;
    var flags = null;
    if (!dataOk) { dirtyAll = true; prevCol = -1; }
    if (useIncr) {
        if (w !== tilesW || h !== tilesH) { resetTiles(w, h); dirtyAll = true; }
        if (win !== lastWin) { lastWin = win; dirtyAll = true; }
        flags = new Uint8Array(tiles.length);
        if (!dirtyAll) markDirty(flags, col, wp, w);
        if (dirtyAll) for (var f = 0; f < flags.length; f++) flags[f] = 1;
    }
    var anyDirty = !useIncr;
    if (useIncr) for (var f2 = 0; f2 < flags.length; f2++) if (flags[f2]) { anyDirty = true; break; }

    // remaining channels, only when something has to be (re)computed
    dMins = mins; dMaxs = maxs; dBL = dBM = dBH = dFirsts = dLasts = dOrds = dBrk = null;
    dNeedBands = false; dHaveLine = false;
    if (dataOk && anyDirty) {
        dNeedBands = !(colormaps && colormaps.isConstant(rampIdx));
        if (dNeedBands) {
            dBL = toArray(bufScope.peek(5, 0, COLS));        // low / mid / high band RMS (gen~ ch 5-7)
            dBM = toArray(bufScope.peek(6, 0, COLS));
            dBH = toArray(bufScope.peek(7, 0, COLS));
            if (dBL.length < COLS || dBM.length < COLS || dBH.length < COLS) dNeedBands = false;
        }
        if (drawMode !== 1) {                                // 3c fix 2: break flag (gen~ 0-based ch 11 = 1-based 12)
            dBrk = toArray(bufScope.peek(12, 0, COLS));
            if (dBrk.length < COLS) dBrk = null;
        }
        if (drawMode === 0) {
            dFirsts = toArray(bufScope.peek(9, 0, COLS));    // first / last mono sample, order flag (ch 9-11)
            dLasts = toArray(bufScope.peek(10, 0, COLS));
            dOrds = toArray(bufScope.peek(11, 0, COLS));
            dHaveLine = dFirsts.length >= COLS && dLasts.length >= COLS && dOrds.length >= COLS;   // false if the buffer has only 8 channels
        }
    }
    dAmp = amp; dMid = mid; dH = h;
    var tB = Date.now();

    // compute the pixels the redraw needs (all of them in full mode, per dirty tile + margin otherwise)
    ensureArrays(w);
    var i;
    if (dataOk && anyDirty) {
        if (!useIncr) computePixels(0, w, w);
        else for (i = 0; i < flags.length; i++) if (flags[i]) computePixels(Math.max(0, i * TILE - 1), Math.min(w, (i + 1) * TILE + 1), w);
    }
    var tC = Date.now();

    // 3) draw. background #141414
    mgraphics.set_source_rgba(0.078, 0.078, 0.078, 1);
    mgraphics.rectangle(0, 0, w, h);
    mgraphics.fill();

    // grid (under the waveform): needs window length + tempo from the meta buffer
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

    if (!dataOk) { paintPeekSum += tB - tA; paintCompSum += tC - tB; paintDrawSum += Date.now() - tC; return; }   // not bound yet

    // waveform: tiles (incremental) or direct full redraw (fallback). Pixels left of px are
    // fresh, pixels right of it are the previous sweep ("ghost"); while frozen all is fresh.
    if (useIncr) {
        try {
            for (i = 0; i < flags.length; i++) if (flags[i]) renderTile(i, w, h);
            dirtyAll = false;
            usedIncr = true;
            compositeTiles(w, h, px, showGhost);
        } catch (e) {
            incrFailed = true;
            usedIncr = false;
            post("duckScope: incremental drawing unavailable, full redraw (" + e + ")\n");
            for (i = 0; i < tiles.length; i++) freeTile(i);
            dMins = mins; dMaxs = maxs;
            computeAllFull(w, h);                            // this frame still gets a complete picture
            drawFull(w, px);
        }
    } else {
        usedIncr = false;
        drawFull(w, px);
    }
    prevCol = col;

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
    paintPeekSum += tB - tA; paintCompSum += tC - tB; paintDrawSum += Date.now() - tC;
}

// computeAllFull(w, h): recompute every pixel (used when the incremental path fails mid-frame:
// the extra channels may not have been peeked yet, so peek them here).
function computeAllFull(w, h) {
    dNeedBands = !(colormaps && colormaps.isConstant(rampIdx));
    if (dNeedBands) {
        dBL = toArray(bufScope.peek(5, 0, COLS)); dBM = toArray(bufScope.peek(6, 0, COLS)); dBH = toArray(bufScope.peek(7, 0, COLS));
        if (dBL.length < COLS || dBM.length < COLS || dBH.length < COLS) dNeedBands = false;
    }
    dHaveLine = false;
    dBrk = null;
    if (drawMode !== 1) { dBrk = toArray(bufScope.peek(12, 0, COLS)); if (dBrk.length < COLS) dBrk = null; }
    if (drawMode === 0) {
        dFirsts = toArray(bufScope.peek(9, 0, COLS)); dLasts = toArray(bufScope.peek(10, 0, COLS)); dOrds = toArray(bufScope.peek(11, 0, COLS));
        dHaveLine = dFirsts.length >= COLS && dLasts.length >= COLS && dOrds.length >= COLS;
    }
    computePixels(0, w, w);
}

// drawFull(w, px): full-redraw path, the whole waveform straight onto the main canvas:
// pixels 0..px (current sweep), plus px..w (previous sweep) if Ghost is on; all at alpha 1.
function drawFull(w, px) {
    drawWave(mgraphics, 0, 0, showGhost ? w : px, 0, 1);
    // 3c fix 2 (user request): ghost no longer dimmed -> one call, alpha 1, no split at the playhead
}

// Repaint when the device is resized.
function onresize(w, h) {
    mgraphics.redraw();
}
onresize.local = 1;
