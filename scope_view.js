/*
 scope_view.js  --  duckScope v8ui entry file: messages, state, paint orchestration

 WHAT   The beat-synced oscilloscope view. gen~ writes beat-locked columns into buffer~ ---scope0
        (docs/PLAN.md 3.3); this file reads them and draws on dark #141414 in one of three modes
        (Draw parameter): Line (default, one continuous colored polyline), Fill (vertical min..max line
        per pixel) or Outline (max path + min path). Colors: Ramp 0 "Band Mix" (default, per-pixel band
        energy mix, level-independent) or ramps 1-8 (hue = frequency) / Mono 9. Gain-aware dB grid +
        beat / ms grid, mouse readout (hover crosshair, peak tick, tooltip) and a pinnable reference line.
 WHY    Phase 3d split the former ~890-line file by concern. THIS file keeps only what must be a v8ui
        global: the message handlers called from the patch, the state they set, and the paint() order.
        The logic is in modules (loaded with require, see loadModule below):
          js/color/ramps.js        ramp tables + interpolation (hue = frequency)
          js/color/band_mix.js     band-energy color mix (inspired by Signalizer, GPL-3, Janus Thorborg,
                                   github.com/jthorborg/signalizer, re-implemented)
          js/color/pixel_color.js  Ramp state, color keys (quantized colors)
          js/scope/columns.js      buffer channels -> per-pixel min / max / order / color key / break flag
          js/scope/draw_wave.js    Line / Fill / Outline stroke builders (one stroke per color)
          js/scope/tiles.js        incremental tile cache (offscreen MGraphics / Image) + dirty logic
          js/scope/prims.js        label / hline / vline / dB <-> pixel helpers
          js/scope/grid.js         dB + beat / ms grid
          js/scope/hover.js        hover readout, peak tick, pinned line
 INCREMENTAL DRAWING (3c): per frame only the tiles touched by newly written columns are redrawn offscreen,
        then all tiles are composited between the cheap grid layer and the cheap playhead / pin / hover layer.
        If offscreen drawing is unavailable the old full redraw is used (Console: "incremental drawing
        unavailable"). Paint time (peek / compute / draw) is posted every 100 frames:
        "duckScope: paint avg X ms (peek A, compute B, draw C) over 100 frames [incr]" or "[full]".
 MODULE LOADING: loadModule(sub, name) tries require("./<sub>/<name>") (verified in Live 2026-11-17), then
        require("<name>") as fallback. If both fail: Console line
        "duckScope: could not load module <name>" and the scope shows a hint; the flat fallback is documented
        in docs/STATUS.md. On success one line: "duckScope: modules loaded via <pattern>".

 Messages (from the patch):
   buffers <scopeName> <metaName>   bind the two buffer~ names (sent at loadbang)
   bang                             redraw (driven by a qmetro, ~30 fps)
   draw <0|1|2>                     0 = Line (default), 1 = Fill, 2 = Outline
   playhead <0|1>                   0 = hidden (default), 1 = show white playhead line
   gain <dB>                        display gain 0..24 dB (waveform + 0 dBFS lines)
   ghost <0|1>                      1 = also show the previous sweep right of the playhead (default), 0 = hide it
   grid <0|1>                       1 = draw dB + time grid (default), 0 = hide it
   xunits <0|1>                     time axis / readout unit: 0 = beats (default), 1 = ms
   ramp <0..9>                      color mode: Band Mix (default), Spectral, RdYlBu, PuOr,
                                    RdBu, Viridis, Heatmap, Magma, Inferno, Mono

 Mouse (v8ui/jsui event handlers): onidle/onidleout = hover readout, onclick = pin /
 unpin reference line, ondrag = readout keeps following while the button is held
 (this also gives a working readout if onidle should not fire in v8ui).

 Buffer layout (see docs/PLAN.md 3.3):
   scope: 2048 frames; channel 1 = column min, 2 = column max, 5/6/7 = low/mid/high band RMS (smoothed),
          9 = first sample, 10 = last sample, 11 = order flag (1 = min before max), 12 = break flag  (1-based)
   meta : frame 0 = current column, 1 = window beats, 2 = playing, 3 = frozen, 4 = tempo BPM

 PHASES 1 (sweep), 2 / 2b (controls, grid, hover), 3 / 3b / 3c (colors, Line, tiles), 3d (modules), 2026-11-17 screen-blend emulation (passes color.needsOverlap() to loadExtra)
 Credit: the band color model (inspired by Signalizer) lives in js/color/band_mix.js.
*/

autowatch = 1;              // re-load this file automatically when it is saved

mgraphics.init();
mgraphics.relative_coords = 0;   // pixel coordinates, (0,0) top-left
mgraphics.autofill = 0;

// ---------------------------------------------------------------- module loading
var loadedVia = [];         // loader patterns that worked (for the one info line)

// loadModule(sub, name): require() a module from the subfolder sub (e.g. "js/scope", "x.js"). Tries two
// path patterns in order; returns the module, or null (after one Console line) if all of them fail.
// "./sub/name" is verified in Live (2026-11-17). "sub/name" (no ./) was dropped: it does not resolve and
// v8ui posts its own "could not find file" line for every failed require, which try/catch cannot hide.
function loadModule(sub, name) {
    var patterns = [
        ["./sub/name", function () { return require("./" + sub + "/" + name); }],
        ["bare name", function () { return require(name); }]
    ];
    var firstErr = null;
    for (var i = 0; i < patterns.length; i++) {
        try {
            var m = patterns[i][1]();
            if (m) {
                if (loadedVia.indexOf(patterns[i][0]) < 0) loadedVia.push(patterns[i][0]);
                return m;
            }
        } catch (e) {
            if (firstErr === null) firstErr = e;
        }
    }
    post("duckScope: could not load module " + name + " (" + firstErr + ")\n");
    return null;
}

var mRamps = loadModule("js/color", "ramps.js");
var mBandMix = loadModule("js/color", "band_mix.js");
var mPixelColor = loadModule("js/color", "pixel_color.js");
var mColumns = loadModule("js/scope", "columns.js");
var mDrawWave = loadModule("js/scope", "draw_wave.js");
var mTiles = loadModule("js/scope", "tiles.js");
var mPrims = loadModule("js/scope", "prims.js");
var mGrid = loadModule("js/scope", "grid.js");
var mHover = loadModule("js/scope", "hover.js");
var modulesOk = !!(mRamps && mBandMix && mPixelColor && mColumns && mDrawWave && mTiles && mPrims && mGrid && mHover);
if (loadedVia.length > 0) post("duckScope: modules loaded via " + loadedVia.join(", ") + "\n");

// per-view objects made by the modules (null if a module is missing -> paint shows a hint)
var color = modulesOk ? mPixelColor.create(mRamps, mBandMix) : null;   // Ramp state + color keys
var P = modulesOk ? mColumns.create() : null;                             // per-pixel data
var T = modulesOk ? mTiles.create() : null;                               // incremental tile cache
var gridDraw = modulesOk ? mGrid.create(mPrims) : null;
var hoverDraw = modulesOk ? mHover.create(mPrims) : null;
var COLS = modulesOk ? mColumns.COLS : 2048;   // frames per scope buffer

// ---------------------------------------------------------------- state
var paintMsSum = 0;         // paint-time measurement (Date.now, ms): total and the three phases
var paintPeekSum = 0;       //   peek   = reading the buffers
var paintCompSum = 0;       //   compute = per-pixel min/max/color keys
var paintDrawSum = 0;       //   draw   = issuing mgraphics commands
var paintFrames = 0;

var bufScope = null;        // Buffer object for scope data
var bufMeta = null;         // Buffer object for meta data
var seenGenWrite = false;   // becomes true once gen~ has written a column > 0
var drawMode = 0;           // 0 = Line, 1 = Fill, 2 = Outline (Draw parameter)
var showPlayhead = 0;       // 0 = hidden, 1 = visible (Playhead parameter)
var showGhost = 1;          // 1 = previous sweep also shown right of the playhead (Ghost parameter)
var gainDb = 0;             // display gain in dB (Gain parameter)
var gainLin = 1;            // display gain as a linear factor; every pixel <-> dBFS
                            // conversion (grid, readout, pin) uses this one (true dBFS)
var gridOn = 1;             // Grid parameter: 1 = draw dB / time grid
var xUnitsMs = 0;           // X Units parameter: 0 = beats, 1 = milliseconds
var hover = null;           // {x, y} while the mouse is over the view, else null
var pinDb = null;           // pinned reference level in dBFS (real signal), null = none

// toArray(v): convert whatever peek() returns (number or array) into an array.
function toArray(v) {
    return modulesOk ? mColumns.toArray(v) : [];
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
    if (T) T.invalidate();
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

// ghost(on): 1 = columns right of the playhead (older sweep) stay visible (undimmed since 3c fix 2);
//            0 = only the part already redrawn in this sweep is shown.
function ghost(on) {
    showGhost = on ? 1 : 0;
    mgraphics.redraw();
}

// ramp(i): select the color mode (0 Band Mix, 1 Spectral, 2 RdYlBu, 3 PuOr, 4 RdBu,
// 5 Viridis, 6 Heatmap, 7 Magma, 8 Inferno, 9 Mono).
function ramp(i) {
    if (color) color.setRamp(i);
    invalidate();
    mgraphics.redraw();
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
    } else if (hoverDraw) {
        pinDb = hoverDraw.pinLevelAt(y, mgraphics.size[1], gainLin);   // null if exactly on the centre line
    }
    mgraphics.redraw();
}

// bang(): called by the qmetro; just schedule a repaint.
function bang() {
    mgraphics.redraw();
}

// paint(): runs paintBody() and posts the average paint time (and its peek / compute /
// draw breakdown) every 100 frames. Note: mgraphics records drawing commands, so
// "draw" is the JS side of issuing them, not the rasterisation.
function paint() {
    if (!modulesOk) { paintBroken(); return; }
    var t0 = Date.now();
    paintBody();
    paintMsSum += Date.now() - t0;
    if (++paintFrames >= 100) {
        post("duckScope: paint avg " + (paintMsSum / paintFrames).toFixed(2) + " ms (peek " +
             (paintPeekSum / paintFrames).toFixed(2) + ", compute " + (paintCompSum / paintFrames).toFixed(2) +
             ", draw " + (paintDrawSum / paintFrames).toFixed(2) + ") over " + paintFrames + " frames" +
             (T.usedIncr ? " [incr]" : " [full]") + "\n");
        paintMsSum = paintPeekSum = paintCompSum = paintDrawSum = 0;
        paintFrames = 0;
    }
}

// paintBroken(): a module could not be loaded -> background + a hint (details are in the Console).
function paintBroken() {
    var w = mgraphics.size[0], h = mgraphics.size[1];
    mgraphics.set_source_rgba(0.078, 0.078, 0.078, 1);
    mgraphics.rectangle(0, 0, w, h);
    mgraphics.fill();
    mgraphics.select_font_face("Arial");
    mgraphics.set_font_size(10);
    mgraphics.set_source_rgba(1, 0.4, 0.4, 1);
    mgraphics.move_to(8, 16);
    mgraphics.show_text("duckScope: module load failed - see Max Console");
}

// drawFull(w, px): full-redraw path, the whole waveform straight onto the main canvas:
// pixels 0..px (current sweep), plus px..w (previous sweep) if Ghost is on; all at alpha 1
// (3c fix 2: ghost is no longer dimmed -> one call, no split at the playhead).
function drawFull(w, px) {
    mDrawWave.drawWave(mgraphics, P, color, drawMode, 0, 0, showGhost ? w : px, 0, 1);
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
    T.plan(dataOk, w, h, win, col, wp, COLS);
    var useIncr = T.useIncr, flags = T.flags, anyDirty = T.anyDirty;

    // remaining channels, only when something has to be (re)computed
    P.begin(mins, maxs);
    if (dataOk && anyDirty) P.loadExtra(bufScope, drawMode, color.needsBands(), color.needsOverlap());
    P.setScale(amp, mid, h);
    var tB = Date.now();

    // compute the pixels the redraw needs (all of them in full mode, per dirty tile + margin otherwise)
    P.ensure(w);
    var i;
    if (dataOk && anyDirty) {
        if (!useIncr) P.compute(0, w, w, color);
        else for (i = 0; i < flags.length; i++) if (flags[i]) P.compute(Math.max(0, i * mTiles.TILE - 1), Math.min(w, (i + 1) * mTiles.TILE + 1), w, color);
    }
    var tC = Date.now();

    // 3) draw. background #141414
    mgraphics.set_source_rgba(0.078, 0.078, 0.078, 1);
    mgraphics.rectangle(0, 0, w, h);
    mgraphics.fill();

    // grid (under the waveform): needs window length + tempo from the meta buffer
    if (gridOn) {
        gridDraw.drawDbGrid(mgraphics, w, mid, amp);
        gridDraw.drawTimeGrid(mgraphics, w, h, win, tempo, xUnitsMs);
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
            var silent = P.silent;
            for (i = 0; i < flags.length; i++) if (flags[i]) {
                T.renderTile(i, w, h, silent,
                    function (off, x0, lo, hi) { mDrawWave.drawWave(off, P, color, drawMode, x0, lo, hi, lo, 1); },
                    function (tw, th) { return new MGraphics(tw, th); },
                    function (off) { return new Image(off); });
            }
            T.endRender();
            T.composite(mgraphics, w, h, px, showGhost);
        } catch (e) {
            T.fail();
            post("duckScope: incremental drawing unavailable, full redraw (" + e + ")\n");
            P.begin(mins, maxs);
            P.loadExtra(bufScope, drawMode, color.needsBands(), color.needsOverlap());   // this frame still gets a complete picture
            P.compute(0, w, w, color);
            drawFull(w, px);
        }
    } else {
        T.usedIncr = false;
        drawFull(w, px);
    }
    T.prevCol = col;

    if (pinDb !== null) hoverDraw.drawPin(mgraphics, w, mid, amp, pinDb);

    // playhead: white 1 px line at the column being written (only if enabled)
    if (showPlayhead && !frozen) {
        var lx = Math.floor((col + 0.5) * w / COLS) + 0.5;
        mgraphics.set_source_rgba(1, 1, 1, 1);
        mgraphics.move_to(lx, 0);
        mgraphics.line_to(lx, h);
        mgraphics.stroke();
    }

    // hover readout on top of everything
    if (hover) hoverDraw.drawHover(mgraphics, w, h, mid, amp, mins, maxs, win, tempo, hover, xUnitsMs, COLS);

    // VERIFY (once): gen~ is bound to the buffers and writing to them
    if (!seenGenWrite && col > 0) {
        seenGenWrite = true;
        post("duckScope: VERIFY gen~ writes meta (column " + col + ") OK\n");
    }
    paintPeekSum += tB - tA; paintCompSum += tC - tB; paintDrawSum += Date.now() - tC;
}

// Repaint when the device is resized.
function onresize(w, h) {
    mgraphics.redraw();
}
onresize.local = 1;
