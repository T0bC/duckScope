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
          js/scope/lanes.js        (4a) lane geometry + layer plan of the Stereo modes
          js/scope/duck_overlay.js (6) shape line, applied gain, trigger ticks, gain readout
          js/shape/shape_model.js  (6) pure duck-shape model (points, eval, render, edit helpers, presets)
 INCREMENTAL DRAWING (3c): per frame only the tiles touched by newly written columns are redrawn offscreen,
        then all tiles are composited between the cheap grid layer and the cheap playhead / pin / hover layer.
        If offscreen drawing is unavailable the old full redraw is used (Console: "incremental drawing
        unavailable"). Paint time (peek / compute / draw) is posted every 100 frames:
        "duckScope: paint avg X ms (peek A, compute B, draw C) over 100 frames [incr]" or "[full]".
 MODULE LOADING: loadModule(sub, name) tries require("./<sub>/<name>") (verified in Live 2026-11-17), then
        require("<name>") as fallback. If both fail: Console line
        "duckScope: could not load module <name>" and the scope shows a hint; the flat fallback is documented
        in docs/STATUS.md. On success one line: "duckScope: modules loaded via <pattern>".

 STEREO (Phase 4a): Stereo parameter 0 Mid (default, the picture of all earlier phases) / 1 Side / 2 M+S Overlay /
        3 M/S Stacked. Side = (L - R) / 2 is analysed by gen~ into buffer~ ---side0 (same layout as ---scope0) and
        reduced by a second js/scope/columns.js store. js/scope/lanes.js turns the mode into a lane list (own centre
        line, dB grid and scale per lane) and a layer list (what is drawn where, at which alpha, into the same tiles).
        Overlay = Side at alpha 0.5, then Mid. Stacked = Mid lane on top, Side lane below; time grid, playhead and
        ghost are shared; the hover readout and the pin use the lane under the mouse. Without a bound side buffer
        (or unreadable side data) a non-Mid mode falls back to drawing Mid, with ONE Console line.

 SIDECHAIN (Phase 4b-2): with SC Source = Audio gen~ analyses the sidechain pair into buffer~ ---sc0 (same layout again) and
        `sc 1` tells this file to draw it (only if the buffer is bound and readable; else one Console line and the
        track only). `scview` 0 = Lane above (extra lane on top, same time axis, hover / pin per lane) / 1 = On top (SC drawn
        over the dimmed track layers, one lane); `scramp` = colour ramp of the SC layer (its own colour object colorSC;
        the track keeps `ramp`). lanes.js builds the plan, a third columns.js store PSC holds the SC pixels.

 Messages (from the patch):
   buffers <scopeName> <metaName> [<sideName> [<scName>]]   bind the buffer~ names (sent at loadbang); side / sc are optional
   stereo <0..3>                    Mid (default), Side, M+S Overlay, M/S Stacked
   sc <0|1>                         1 = draw the sidechain audio (SC Source = Audio); 0 = off (default)
   scview <0|1>                     0 = Lane above (default), 1 = On top
   scramp <0..9>                    colour ramp of the SC layer (same list as ramp; default 5 = Viridis)
   bang                             redraw (driven by a qmetro, ~30 fps)
   draw <0|1|2>                     0 = Line (default), 1 = Fill, 2 = Outline
   playhead <0|1>                   0 = hidden (default), 1 = show white playhead line
   gain <dB>                        display gain 0..24 dB (waveform + 0 dBFS lines)
   ghost <0|1>                      1 = also show the previous sweep right of the playhead (default), 0 = hide it
   grid <0|1>                       1 = draw dB + time grid (default), 0 = hide it
   xunits <0|1>                     time axis / readout unit: 0 = beats (default), 1 = ms
   ramp <0..9>                      color mode: Band Mix (default), Spectral, RdYlBu, PuOr,
                                    RdBu, Viridis, Heatmap, Magma, Inferno, Mono

 DUCK SHAPE (Phase 6): the duck gain curve is drawn and edited directly on top of the scope (x 0..1 = the scope
        window, the same x mapping as the columns; top of the track area = gain 1, bottom = gain 0).
   duck <0|1>                       Duck switch: 1 = overlay drawn + mouse edits the shape, no pinning
   srcmode <0|1|2>                  Beat / Audio trigger / MIDI trigger (display only)
   shape x0 y0 c0 x1 y1 c1 ...      set the points (flat triples; malformed input ignored; ignored during a drag).
                                    Both views keep the points; only the device view renders the shape buffer.
   preset <0..7>                    factory preset (Pump, Pump Short, Pump Long, Two-Stage, Soft, Hard Cut, Gate 1/2, Gate 1/4).
                                    Device view only: set points, render, emit shapeedit
   shapemenu <index|rebuild>        Phase 6 fix 3: umenu choice (index into the layout built by the device view) or rebuild.
                                    Device view only (Big ignores it). Outlet 0 answers with `shapemenu clear|append ...|
                                    enableitem i 0|set 0` (the patch routes `shapemenu ...` to the umenu). User library =
                                    ONE global JSON file duckScope-shapes.json (see "PRESET MENU" below).
   shapebuf <name>                  bind the shape buffer (1024 x 1, gen~ reads it); device view renders its points at once
 Outlet 0 (outlets = 1): `shapeedit x0 y0 c0 ...` on mouse-up after an edit (add / move / curve / delete) and after a
        preset. Never emitted on receiving `shape` (the patch routes it through a pattr back as `shape`: no loop).
        During a drag the device view re-renders the buffer live, the Big view redraws locally until mouse-up.
 Buffer channels used by the overlay (1-based peek): 8 = minimum applied duck gain per column (0..1), 3 = trigger flag.

 Mouse (v8ui/jsui event handlers; args x, y, but, cmd, shift, capslock, option, ctrl): onidle/onidleout = hover
 readout, onclick = pin / unpin reference line, ondrag = readout keeps following while the button is held
 (this also gives a working readout if onidle should not fire in v8ui).
 With Duck On (Phase 6 fix 2): onclick on a mid-handle (circle on every non-flat segment) = bend drag (curve midpoint
follows the mouse y), dblclick on it = straighten; label "drag = bend" while over it. Priority point > handle > Option > add.
Also: onclick on a point = drag it; Alt/Option on a segment = curve drag (vertical); else add a point (x snapped
 to 1/16 unless Shift) and drag it; ondrag moves, ondrag with but = 0 = mouse-up -> commit + shapeedit; ondblclick on a
 point deletes it. Readout "gain NN %". No pinning. Duck Off: behaviour as before.

 Buffer layout (see docs/PLAN.md 3.3; the side buffer has the same layout as scope):
   scope: 2048 frames; channel 1 = column min, 2 = column max, 5/6/7 = low/mid/high band RMS (smoothed),
          9 = first sample, 10 = last sample, 11 = order flag (1 = min before max), 12 = break flag  (1-based)
   meta : frame 0 = current column, 1 = window beats, 2 = playing, 3 = frozen, 4 = tempo BPM

 BIG VIEW (Phase 5): the same file also runs in a second v8ui (varname "bigScopeView") inside the patcher
        "p bigview" (its own window). Both copies get every message through send / receive ---view. The big copy
        (detected by its varname) prefixes its Console lines with "duckScope[big]:" and posts one line
        "duckScope[big]: view W x H" per size change. The window-fill resize is done by the patch inside
        p bigview (metro -> window getsize -> script sendbox bigScopeView presentation_rect), not here
        (patcher.wind is not available in v8ui). The device copy is unchanged ("duckScope:" prefix).

 PHASES 6 (duck shape; fix 3: preset menu + user library; fix 2: mid-handles, symmetric curve, TEMP render measure removed), 5 (big view), 4b-2 (sidechain layer), 4a (stereo modes, lanes), 1 (sweep), 2 / 2b (controls, grid, hover), 3 / 3b / 3c (colors, Line, tiles), 3d (modules), 2026-11-17 screen-blend emulation (passes color.needsOverlap() to loadExtra)
 Credit: the band color model (inspired by Signalizer) lives in js/color/band_mix.js.
*/

autowatch = 1;              // re-load this file automatically when it is saved

mgraphics.init();
mgraphics.relative_coords = 0;   // pixel coordinates, (0,0) top-left
mgraphics.autofill = 0;

// ---------------------------------------------------------------- big view (Phase 5)
var me = this;              // the jsthis object (for box / patcher access from callbacks)
var jsSelf = this;          // the js object (this.patcher.filepath for the library path)
var isBig = false;          // true only in the second v8ui inside "p bigview" (varname bigScopeView)
try { isBig = !!(me.box && me.box.varname === "bigScopeView"); } catch (eBig) { isBig = false; }
var tag = isBig ? "duckScope[big]" : "duckScope";   // prefix of every Console line of this instance
var lastBigW = 0, lastBigH = 0;   // last view size posted by onresize (big view only, one Console line per change)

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
    post(tag + ": could not load module " + name + " (" + firstErr + ")\n");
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
var mLanes = loadModule("js/scope", "lanes.js");
var mDuckOverlay = loadModule("js/scope", "duck_overlay.js");
var mShape = loadModule("js/shape", "shape_model.js");
var modulesOk = !!(mRamps && mBandMix && mPixelColor && mColumns && mDrawWave && mTiles && mPrims && mGrid && mHover && mLanes && mDuckOverlay && mShape);
if (loadedVia.length > 0) post(tag + ": modules loaded via " + loadedVia.join(", ") + "\n");

// per-view objects made by the modules (null if a module is missing -> paint shows a hint)
var color = modulesOk ? mPixelColor.create(mRamps, mBandMix) : null;   // Ramp state + color keys
var P = modulesOk ? mColumns.create() : null;                             // per-pixel data of Mid (---scope0)
var PS = modulesOk ? mColumns.create() : null;                            // per-pixel data of Side (---side0), Phase 4a
var PSC = modulesOk ? mColumns.create() : null;                           // per-pixel data of the sidechain (---sc0), Phase 4b-2
var colorSC = modulesOk ? mPixelColor.create(mRamps, mBandMix) : null;    // SC Ramp state (Phase 4b-2); starts as Viridis (5), like the param default
if (colorSC) colorSC.setRamp(5);
var T = modulesOk ? mTiles.create() : null;                               // incremental tile cache
var gridDraw = modulesOk ? mGrid.create(mPrims) : null;
var hoverDraw = modulesOk ? mHover.create(mPrims) : null;
var duckDraw = modulesOk ? mDuckOverlay.create(mPrims, mShape) : null;
var COLS = modulesOk ? mColumns.COLS : 2048;   // frames per scope buffer

outlets = 1;                // outlet 0: shapeedit messages (Phase 6)

// ---------------------------------------------------------------- state
var paintMsSum = 0;         // paint-time measurement (Date.now, ms): total and the three phases
var paintPeekSum = 0;       //   peek   = reading the buffers
var paintCompSum = 0;       //   compute = per-pixel min/max/color keys
var paintDrawSum = 0;       //   draw   = issuing mgraphics commands
var paintFrames = 0;

var bufScope = null;        // Buffer object for scope data
var bufMeta = null;         // Buffer object for meta data
var bufSide = null;         // Buffer object for the Side data (Phase 4a), null = not bound
var stereoMode = 0;         // Stereo parameter: 0 Mid, 1 Side, 2 M+S Overlay, 3 M/S Stacked
var effStereo = 0;          // mode actually drawn by the last paint (= stereoMode unless the side data is missing)
var lastEffStereo = 0;      // effStereo of the previous paint (a change invalidates the tiles)
var bufSc = null;           // Buffer object for the sidechain data (Phase 4b-2), null = not bound
var scOn = 0;               // `sc` message: 1 = SC Source Audio, draw the sidechain
var scView = 0;             // `scview` message: 0 Lane above, 1 On top
var effSc = 0;              // 1 if the last paint really drew the SC layer (scOn and the sc buffer readable)
var lastEffSc = 0;          // effSc of the previous paint (a change invalidates the tiles)
var scWarned = false;       // the "no sc buffer" Console line was posted (at most once per buffers())
var sideWarned = false;     // the "no side buffer" Console line was posted (at most once per buffers())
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
var duckOn = 0;             // `duck` message: 1 = shape overlay + editing (Phase 6)
var srcMode = 0;            // `srcmode` message: 0 Beat, 1 Audio trigger, 2 MIDI trigger (display only)
var duckPts = modulesOk ? mShape.presets(0) : null;   // shape points [x, y, curve]; default = Pump
var bufShape = null;        // Buffer object of the shape buffer (device view only), null = not bound
var SHAPE_N = 1024;         // frames of the shape buffer
var drag = null;            // active shape drag: {mode: "point"|"curve"|"bend", idx, y0, c0, shift} or null
var duckEdited = false;     // the current drag changed something (commit emits only then)

// toArray(v): convert whatever peek() returns (number or array) into an array.
function toArray(v) {
    return modulesOk ? mColumns.toArray(v) : [];
}

// buffers(scopeName, metaName, sideName, scName): create Buffer objects and run a one-off self test. sideName (Phase 4a)
// is optional: without it (old 2-argument message) or if it cannot be bound, only Mid can be drawn. scName (Phase 4b-2)
// is optional too: without it the sidechain cannot be drawn (the 2- and 3-argument forms still work).
function buffers(scopeName, metaName, sideName, scName) {
    try {
        bufScope = new Buffer(scopeName);
        bufMeta = new Buffer(metaName);
        bufSide = null;
        bufSc = null;
        sideWarned = false;
        scWarned = false;
        var sideInfo = "";
        if (sideName !== undefined && sideName !== null && String(sideName) !== "") {
            try {
                bufSide = new Buffer(sideName);
                sideInfo = " / " + sideName + " (channels=" + bufSide.channelcount() + ")";
            } catch (e2) { bufSide = null; sideInfo = ""; }
        }
        if (scName !== undefined && scName !== null && String(scName) !== "") {
            try {
                bufSc = new Buffer(scName);
                sideInfo += " / " + scName + " (channels=" + bufSc.channelcount() + ")";
            } catch (e3) { bufSc = null; }
        }
        post(tag + ": bound buffers " + scopeName + " / " + metaName +
             " (frames=" + bufScope.framecount() + ", channels=" + bufScope.channelcount() + ")" + sideInfo + "\n");
        selfTest();
        invalidate();
    } catch (e) {
        post(tag + ": buffers() failed: " + e + "\n");
        bufScope = null;
        bufMeta = null;
        bufSide = null;
        bufSc = null;
    }
    mgraphics.redraw();
}

// selfTest(): VERIFY that JS can poke/peek the buffer (channel 8, last frame is unused in Phase 1).
function selfTest() {
    bufScope.poke(8, COLS - 1, 0.5);
    var back = toArray(bufScope.peek(8, COLS - 1, 1))[0];
    bufScope.poke(8, COLS - 1, 0);
    post(tag + ": VERIFY JS buffer peek/poke " + (Math.abs(back - 0.5) < 1e-6 ? "OK" : "FAILED (read " + back + ")") + "\n");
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

// stereo(mode): 0 Mid (default), 1 Side, 2 M+S Overlay, 3 M/S Stacked. Full invalidate (different geometry).
function stereo(mode) {
    stereoMode = Math.max(0, Math.min(3, Math.round(Number(mode) || 0)));
    invalidate();
    mgraphics.redraw();
}

// sc(on): 1 = draw the sidechain audio (SC Source = Audio), 0 = off. Full invalidate (lanes / layers change).
function sc(on) {
    scOn = on ? 1 : 0;
    invalidate();
    mgraphics.redraw();
}

// scview(v): SC View parameter: 0 = Lane above (SC lane at the top), 1 = On top (SC over the dimmed track). Full invalidate.
function scview(v) {
    scView = Number(v) >= 0.5 ? 1 : 0;
    invalidate();
    mgraphics.redraw();
}

// scramp(i): colour ramp of the SC layer (0..9, same list as ramp). Full invalidate; the track colours are untouched.
function scramp(i) {
    if (colorSC) colorSC.setRamp(i);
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

// duck(on): Duck switch, 1 = shape overlay drawn and editable.
function duck(on) {
    duckOn = on ? 1 : 0;
    if (!duckOn) drag = null;
    mgraphics.redraw();
}

// srcmode(m): Beat / Audio trigger / MIDI trigger (display only).
function srcmode(m) {
    srcMode = Math.max(0, Math.min(2, Math.round(Number(m) || 0)));
    mgraphics.redraw();
}

// shape(x0, y0, c0, ...): set the points; malformed input is ignored; ignored while this view is dragging.
// Only the device view renders the buffer. Never emits (no loop through the pattr).
function shape() {
    if (!modulesOk || drag) return;
    var p = mShape.parse(Array.prototype.slice.call(arguments));
    if (!p) return;
    duckPts = p;
    renderShape();
    mgraphics.redraw();
}

// preset(i): factory preset i (0..7, see shape_model.js). Device view only: set points, render, emit shapeedit.
function preset(i) {
    if (!modulesOk || isBig) return;
    var n = Math.round(Number(i) || 0), names = mShape.presetNames();
    if (n < 0 || n >= names.length) n = 0;
    setShape(mShape.presets(n));
    post(tag + ": shape preset " + names[n] + " (" + duckPts.length + " points)\n");
}

// setShape(pts): make pts the current shape, render the buffer, emit shapeedit (-> pattr -> `shape` to both views).
function setShape(pts) {
    duckPts = pts;
    renderShape();
    emitShape();
    mgraphics.redraw();
}

// ---- PRESET MENU + USER LIBRARY (Phase 6 fix 3) ----------------------------------------------------------------
// Library file: {"version": 1, "slots": [null | flat point list, x8]}, one GLOBAL file for all sets / instances.
// File API: Max `Dict` (import_json / export_json, documented in C74/help/max/dict_test.js; the JS docs folder has
// no Dict page). Chosen because it parses / writes JSON itself and takes a plain path. Reads first check the file
// with libExists() (Max `File`), because Dict prints "dictwrap: file not found" to the Console even inside try/catch.
var LIB_SLOTS = 8;
var LIB_FILE = "duckScope-shapes.json";
var menuLayout = [];         // one entry per umenu item (same order as appended): {t: label|sep|factory|user|save|clear, n}
var libWarned = false;       // the "library disabled" Console line is posted once

// libPath(): absolute path of the library file. VERIFY: this.patcher.filepath format in Live (POSIX "/Users/x/..."
// or Max style "Macintosh HD:/Users/x/..."): /Users/<name>/ is taken from either, -> /Users/<name>/Music/<file>;
// else the device's own folder; else "" (library disabled).
function libPath() {
    var fp = "";
    try { fp = String(jsSelf.patcher.filepath || ""); } catch (e) { fp = ""; }
    if (!fp) return "";
    var m = /\/Users\/([^\/:]+)\//.exec(fp);
    if (m) return "/Users/" + m[1] + "/Music/" + LIB_FILE;
    var k = fp.lastIndexOf("/");
    if (k < 0) return "";
    return fp.substring(0, k + 1).replace(/^[^\/]*:(?=\/)/, "") + LIB_FILE;
}

// libExists(path): true when the file can be opened for reading (Max `File`); any exception = missing. Used so a
// not-yet-created library never reaches Dict.import_json (which logs "file not found" itself, try/catch or not).
function libExists(path) {
    try {
        var f = new File(path, "read"), ok = !!f.isopen;
        f.close();
        return ok;
    } catch (e) { return false; }
}

// libRead(): the 8 slots (null | flat list) freshly read from the file; [] filled with null on a missing / bad file;
// null when the library is disabled (no path).
function libRead() {
    var path = libPath(), slots = [], i;
    if (!path) {
        if (!libWarned) { libWarned = true; post(tag + ": shape library disabled (no device path)\n"); }
        return null;
    }
    for (i = 0; i < LIB_SLOTS; i++) slots.push(null);
    if (!libExists(path)) return slots;   // no file yet = empty library, silently (no Dict call)
    try {
        var d = new Dict();
        d.import_json(path);
        var o = JSON.parse(d.stringify());
        if (o && o.slots && o.slots.length) {
            for (i = 0; i < LIB_SLOTS && i < o.slots.length; i++) {
                var pts = (o.slots[i] && o.slots[i].length) ? mShape.parse(o.slots[i].slice()) : null;
                slots[i] = pts ? mShape.serialize(pts) : null;
            }
        }
    } catch (e) { /* missing / unreadable file = empty library */ }
    return slots;
}

// libWrite(slots): write the library file; returns true on success (Console line on error).
function libWrite(slots) {
    var path = libPath();
    if (!path) return false;
    try {
        var d = new Dict();
        d.parse(JSON.stringify({ version: 1, slots: slots }));
        d.export_json(path);
        return true;
    } catch (e) { post(tag + ": shape library write failed (" + path + "): " + e + "\n"); return false; }
}

// buildMenu(): device view only: (re)build the umenu through outlet 0 (`shapemenu clear|append|enableitem|set`)
// and remember the layout in menuLayout.
function buildMenu() {
    if (isBig || !modulesOk) return;
    var slots = libRead(), names = mShape.presetNames(), i, L = [];
    L.push({ t: "label", n: 0, s: "Shape..." });
    for (i = 0; i < names.length; i++) L.push({ t: "factory", n: i, s: names[i] });
    if (slots) {
        L.push({ t: "sep" });
        for (i = 0; i < LIB_SLOTS; i++) L.push({ t: "user", n: i, s: "User " + (i + 1), off: !slots[i] });
        L.push({ t: "sep" });
        for (i = 0; i < LIB_SLOTS; i++) L.push({ t: "save", n: i, s: "Save to User " + (i + 1) });
        var any = false;
        for (i = 0; i < LIB_SLOTS; i++) if (slots[i]) {
            if (!any) { L.push({ t: "sep" }); any = true; }
            L.push({ t: "clear", n: i, s: "Clear User " + (i + 1) });
        }
    }
    menuLayout = L;
    outlet(0, "shapemenu", "clear");
    for (i = 0; i < L.length; i++) {
        outlet(0, "shapemenu", "append", L[i].t === "sep" ? "<separator>" : L[i].s);
        if (L[i].off) outlet(0, "shapemenu", "enableitem", i, 0);
    }
    outlet(0, "shapemenu", "set", 0);
}

// shapemenu(arg): `rebuild` = build the menu; a number = umenu index chosen by the user (mapped through menuLayout).
// Device view only. Afterwards the label is shown again (`shapemenu set 0`).
function shapemenu(arg) {
    if (isBig || !modulesOk) return;
    if (arg === "rebuild") { buildMenu(); return; }
    var idx = Math.round(Number(arg)), e = menuLayout[idx];
    if (isNaN(idx) || !e) return;
    if (e.t === "factory") { preset(e.n); outlet(0, "shapemenu", "set", 0); return; }
    if (e.t === "user") { loadUser(e.n); outlet(0, "shapemenu", "set", 0); return; }
    if (e.t === "save") { saveUser(e.n); return; }
    if (e.t === "clear") { clearUser(e.n); return; }
    // label / separator: nothing to do
    outlet(0, "shapemenu", "set", 0);
}

// loadUser(n): re-read the file, load slot n (0-based) as the shape.
function loadUser(n) {
    var slots = libRead();
    var pts = slots && slots[n] ? mShape.parse(slots[n].slice()) : null;
    if (!pts) { post(tag + ": shape User " + (n + 1) + " is empty or unreadable\n"); buildMenu(); return; }
    setShape(pts);
    post(tag + ": shape User " + (n + 1) + " (" + pts.length + " points)\n");
}

// saveUser(n): store the current shape in slot n (read-modify-write of the file), rebuild the menu.
function saveUser(n) {
    var slots = libRead();
    if (slots && duckPts) {
        slots[n] = mShape.serialize(duckPts);
        if (libWrite(slots)) post(tag + ": shape saved to User " + (n + 1) + " (" + libPath() + ")\n");
    }
    buildMenu();
}

// clearUser(n): empty slot n, rebuild the menu.
function clearUser(n) {
    var slots = libRead();
    if (slots) {
        slots[n] = null;
        if (libWrite(slots)) post(tag + ": shape cleared User " + (n + 1) + " (" + libPath() + ")\n");
    }
    buildMenu();
}

// shapebuf(name): bind the shape buffer (1024 x 1); the device view renders its current points into it at once.
function shapebuf(name) {
    if (isBig) return;
    try { bufShape = new Buffer(name); } catch (e) { bufShape = null; post(tag + ": shapebuf " + name + " failed: " + e + "\n"); return; }
    renderShape();
    buildMenu();
    buildMenu();
}

// renderShape(): device view only: write the rendered shape (1024 samples, channel 1) into the shape buffer.
function renderShape() {
    if (isBig || !bufShape || !modulesOk) return;
    try {
        var d = mShape.render(duckPts, SHAPE_N);
        for (var i = 0; i < SHAPE_N; i++) bufShape.poke(1, i, d[i]);
    } catch (e) { post(tag + ": shape buffer write failed: " + e + "\n"); }
}

// emitShape(): send the points out of outlet 0 as `shapeedit x0 y0 c0 ...`.
function emitShape() {
    outlet.apply(null, [0, "shapeedit"].concat(mShape.serialize(duckPts)));
}

// trackArea(h): the shape area {top, h}: union of all lanes whose source is not the sidechain.
function trackArea(h) {
    var geo = mLanes.layout(mLanes.plan(effStereo, effSc, scView).lanes, h, gainLin);
    var top = h, bot = 0;
    for (var i = 0; i < geo.length; i++) {
        if (geo[i].src === mLanes.SRC_SC) continue;
        top = Math.min(top, geo[i].y); bot = Math.max(bot, geo[i].y + geo[i].h);
    }
    if (bot <= top) { top = 0; bot = h; }
    return { top: top, h: bot - top };
}

// duckGainAt(y, a): gain 0..1 for a mouse y in the area a
function duckGainAt(y, a) {
    return Math.max(0, Math.min(1, 1 - (y - a.top) / a.h));
}

// duckDrag(x, y, shift): apply the active drag at the mouse position (live buffer render in the device view).
function duckDrag(x, y, shift) {
    var w = mgraphics.size[0], a = trackArea(mgraphics.size[1]);
    if (drag.mode === "bend") {
        var q0 = duckPts[drag.idx], q1 = duckPts[drag.idx + 1];
        if (Math.abs(q1[1] - q0[1]) >= 0.01) mShape.setCurve(duckPts, drag.idx, mShape.solveCurve((duckGainAt(y, a) - q0[1]) / (q1[1] - q0[1])));
    } else if (drag.mode === "curve") {
        var up = (drag.y0 - y) / Math.max(20, a.h * 0.5);
        var p0 = duckPts[drag.idx], p1 = duckPts[drag.idx + 1];
        mShape.setCurve(duckPts, drag.idx, drag.c0 + (p1[1] >= p0[1] ? -up : up));
    } else {
        var nx = Math.max(0, Math.min(1, x / w));
        mShape.movePoint(duckPts, drag.idx, (shift || drag.shift) ? nx : mShape.snapX(nx), duckGainAt(y, a));
    }
    duckEdited = true;
    renderShape();
}

// duckDown(x, y, shift, option): mouse down with Duck On: start a point drag, a curve drag or add a point.
function duckDown(x, y, shift, option) {
    var w = mgraphics.size[0], a = trackArea(mgraphics.size[1]), ay = y - a.top;
    duckEdited = false;
    var hi = mShape.hitPoint(duckPts, x, ay, w, a.h, 8);
    if (hi >= 0) { drag = { mode: "point", idx: hi, y0: y, c0: 0, shift: !!shift }; return; }
    var bi = mShape.hitHandle(duckPts, x, ay, w, a.h, 7);
    if (bi >= 0) { drag = { mode: "bend", idx: bi, y0: y, c0: duckPts[bi][2], shift: false }; return; }
    if (option) {
        var si = mShape.hitSegment(duckPts, x, ay, w, a.h, 8);
        if (si >= 0) { drag = { mode: "curve", idx: si, y0: y, c0: duckPts[si][2], shift: !!shift }; return; }
    }
    var nx = Math.max(0, Math.min(1, x / w));
    var ni = mShape.addPoint(duckPts, shift ? nx : mShape.snapX(nx), duckGainAt(y, a));
    if (ni < 0) return;
    drag = { mode: "point", idx: ni, y0: y, c0: 0, shift: !!shift };
    duckEdited = true;
    renderShape();
}

// ondblclick(x, y): Duck On: delete the point under the mouse (not the first / last) and emit.
function ondblclick(x, y) {
    if (!duckOn || !modulesOk) return;
    var w = mgraphics.size[0], a = trackArea(mgraphics.size[1]);
    var hi = mShape.hitPoint(duckPts, x, y - a.top, w, a.h, 8);
    var bi = hi >= 0 ? -1 : mShape.hitHandle(duckPts, x, y - a.top, w, a.h, 7);
    drag = null; duckEdited = false;
    if (hi >= 0 && mShape.deletePoint(duckPts, hi)) { renderShape(); emitShape(); }
    else if (bi >= 0) { mShape.setCurve(duckPts, bi, 0); renderShape(); emitShape(); }   // double-click a handle = straighten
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
function ondrag(x, y, but, cmd, shift) {
    hover = { x: x, y: y };
    if (duckOn && modulesOk) {
        if (drag) {
            if (but === 0) { drag = null; if (duckEdited) emitShape(); duckEdited = false; }   // mouse-up: commit
            else duckDrag(x, y, shift);
        }
        mgraphics.redraw();
        return;
    }
    mgraphics.redraw();
}

// onclick(x, y): pin a reference line at the clicked level; clicking again clears it.
function onclick(x, y, but, cmd, shift, capslock, option) {
    hover = { x: x, y: y };
    if (duckOn && modulesOk) { duckDown(x, y, shift, option); mgraphics.redraw(); return; }   // Duck On: edit, no pin
    if (pinDb !== null) {
        pinDb = null;
    } else if (hoverDraw && mLanes) {
        // level of the lane under the mouse (one lane = the whole view, as before 4a); null if exactly on its centre line
        var ln = mLanes.laneAt(mLanes.layout(mLanes.plan(effStereo, effSc, scView).lanes, mgraphics.size[1], gainLin), y);
        pinDb = hoverDraw.pinLevelAt(y - ln.y, ln.h, gainLin);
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
        post(tag + ": paint avg " + (paintMsSum / paintFrames).toFixed(2) + " ms (peek " +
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

// drawFull(w, px, layers): full-redraw path, the whole waveform straight onto the main canvas:
// pixels 0..px (current sweep), plus px..w (previous sweep) if Ghost is on; all at the layer's alpha
// (3c fix 2: ghost is no longer dimmed -> one call, no split at the playhead). One drawWave call per layer
// (Phase 4a: Mid, or Side, or Side then Mid, or one layer per lane).
function drawFull(w, px, layers) {
    for (var i = 0; i < layers.length; i++) {
        mDrawWave.drawWave(mgraphics, storeOf(layers[i]), colorOf(layers[i]), drawMode, 0, 0, showGhost ? w : px, 0, layers[i].alpha);
    }
}

// storeOf(layer): the pixel store (columns.js instance) a layer draws from: Mid = P, Side = PS, sidechain = PSC.
function storeOf(layer) {
    if (layer.src === mLanes.SRC_SC) return PSC;
    return layer.src === mLanes.SRC_SIDE ? PS : P;
}

// colorOf(layer): the colour object (pixel_color.js) of a layer: the SC layer uses the SC Ramp (colorSC), all track
// layers (Mid, Side) the Ramp (color). Phase 4b-2.
function colorOf(layer) {
    return layer.src === mLanes.SRC_SC ? colorSC : color;
}

// drawDuck(w, h, applied, trig): the shape overlay over the track area; applied / trig = peeked channels 8 / 3 or null.
function drawDuck(w, h, applied, trig) {
    var a = trackArea(h), hot = -1, hotH = -1;
    if (drag) { if (drag.mode === "point") hot = drag.idx; else if (drag.mode === "bend") hotH = drag.idx; }
    else if (hover) {
        hot = mShape.hitPoint(duckPts, hover.x, hover.y - a.top, w, a.h, 8);
        if (hot < 0) hotH = mShape.hitHandle(duckPts, hover.x, hover.y - a.top, w, a.h, 7);
    }
    duckDraw.draw(mgraphics, { w: w, top: a.top, h: a.h, pts: duckPts, applied: applied, trig: trig, cols: applied ? COLS : 0, hot: hot, hotH: hotH });
}

var silentAll = null;       // scratch: pixels silent in EVERY layer (only used with more than one layer)

// silentFor(layers, w): the silent flags that decide whether a tile has anything to draw: the store's own
// flags for one layer (the pre-4a case), else a pixel counts as silent only if it is silent in all layers.
function silentFor(layers, w) {
    if (layers.length === 1) return storeOf(layers[0]).silent;
    if (!silentAll || silentAll.length !== w) silentAll = new Uint8Array(w);
    for (var x = 0; x < w; x++) {
        var all = 1;
        for (var i = 0; i < layers.length; i++) if (!storeOf(layers[i]).silent[x]) { all = 0; break; }
        silentAll[x] = all;
    }
    return silentAll;
}

// drawLaneGrid(w, h, geo, win, tempo): background grid: the dB grid of every lane (each with its own
// centre / scale), the shared time grid over the full height, then the centre line of every lane and a
// divider between stacked lanes.
function drawLaneGrid(w, h, geo, win, tempo) {
    var i, g;
    if (gridOn) {
        for (i = 0; i < geo.length; i++) gridDraw.drawDbGrid(mgraphics, w, geo[i].mid, geo[i].amp, geo[i].half);
        gridDraw.drawTimeGrid(mgraphics, w, h, win, tempo, xUnitsMs);
    }
    for (i = 0; i < geo.length; i++) {
        g = geo[i];
        mgraphics.set_source_rgba(0.25, 0.25, 0.25, 1);
        mgraphics.set_line_width(1);
        mgraphics.move_to(0, Math.round(g.mid) + 0.5);
        mgraphics.line_to(w, Math.round(g.mid) + 0.5);
        mgraphics.stroke();
    }
    for (i = 1; i < geo.length; i++) {          // divider between lanes
        mgraphics.set_source_rgba(0.36, 0.36, 0.36, 1);
        mgraphics.set_line_width(1);
        mgraphics.move_to(0, Math.round(geo[i].y) + 0.5);
        mgraphics.line_to(w, Math.round(geo[i].y) + 0.5);
        mgraphics.stroke();
    }
}

// paintBody(): 1) peek the buffers (Mid always, Side only when a Stereo mode needs it), 2) decide which tiles
// to redraw and (re)compute the pixels of every layer, 3) draw background, per-lane grid + centre lines,
// waveform (tiles composited, or drawn directly with ghost), pinned line per lane, playhead, hover readout
// (of the lane under the mouse).
function paintBody() {
    var w = mgraphics.size[0];
    var h = mgraphics.size[1];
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

    // Side data (Phase 4a): only for a non-Mid mode. Missing / unreadable side buffer -> draw Mid, one Console line.
    var sMins = null, sMaxs = null, sideOk = false;
    if (stereoMode !== 0 && bound && bufSide) {
        try {
            sMins = toArray(bufSide.peek(1, 0, COLS));
            sMaxs = toArray(bufSide.peek(2, 0, COLS));
            sideOk = sMins.length >= COLS && sMaxs.length >= COLS;
        } catch (eSide) { sideOk = false; }
    }
    effStereo = (stereoMode !== 0 && sideOk) ? stereoMode : 0;
    if (stereoMode !== 0 && bound && !sideOk && !sideWarned) {
        sideWarned = true;
        post(tag + ": Stereo mode " + stereoMode + " needs the side buffer, which is not bound / readable - drawing Mid only\n");
    }
    if (effStereo !== lastEffStereo) { lastEffStereo = effStereo; invalidate(); }   // new geometry = redraw everything
    // Sidechain data (Phase 4b-2): only while `sc 1`. Missing / unreadable sc buffer -> draw without SC, one Console line.
    var cMins = null, cMaxs = null, scOk = false;
    if (scOn && bound && bufSc) {
        try {
            cMins = toArray(bufSc.peek(1, 0, COLS));
            cMaxs = toArray(bufSc.peek(2, 0, COLS));
            scOk = cMins.length >= COLS && cMaxs.length >= COLS;
        } catch (eSc) { scOk = false; }
    }
    effSc = scOk ? 1 : 0;
    if (scOn && bound && !scOk && !scWarned) {
        scWarned = true;
        post(tag + ": SC Source Audio needs the sc buffer, which is not bound / readable - drawing the track only\n");
    }
    if (effSc !== lastEffSc) { lastEffSc = effSc; invalidate(); }
    var lp = mLanes.plan(effStereo, effSc, scView);
    var layers = lp.layers;
    var geo = mLanes.layout(lp.lanes, h, gainLin);           // lane y / height / centre / scale
    var srcMins = [mins, sMins, cMins], srcMaxs = [maxs, sMaxs, cMaxs], srcBuf = [bufScope, bufSide, bufSc];

    // 2) which tiles to redraw
    T.plan(dataOk, w, h, win, col, wp, COLS);
    var useIncr = T.useIncr, flags = T.flags, anyDirty = T.anyDirty;

    // per layer: min / max + remaining channels (only when something has to be (re)computed) + the lane's y scale
    var i, li, S, gm;
    for (li = 0; li < layers.length; li++) {
        S = storeOf(layers[li]);
        gm = geo[layers[li].lane];
        S.begin(srcMins[layers[li].src], srcMaxs[layers[li].src]);
        if (dataOk && anyDirty) S.loadExtra(srcBuf[layers[li].src], drawMode, colorOf(layers[li]).needsBands(), colorOf(layers[li]).needsOverlap());
        S.setScale(gm.amp, gm.mid, gm.h, gm.y);
        S.ensure(w);
    }
    var tB = Date.now();

    // compute the pixels the redraw needs (all of them in full mode, per dirty tile + margin otherwise)
    if (dataOk && anyDirty) {
        for (li = 0; li < layers.length; li++) {
            S = storeOf(layers[li]);
            if (!useIncr) S.compute(0, w, w, colorOf(layers[li]));
            else for (i = 0; i < flags.length; i++) if (flags[i]) S.compute(Math.max(0, i * mTiles.TILE - 1), Math.min(w, (i + 1) * mTiles.TILE + 1), w, colorOf(layers[li]));
        }
    }
    var tC = Date.now();

    // 3) draw. background #141414
    mgraphics.set_source_rgba(0.078, 0.078, 0.078, 1);
    mgraphics.rectangle(0, 0, w, h);
    mgraphics.fill();

    // grid (under the waveform, per lane; the time grid needs window length + tempo from the meta buffer) + centre lines
    drawLaneGrid(w, h, geo, win, tempo);

    if (!dataOk) { if (duckOn) drawDuck(w, h, null, null); paintPeekSum += tB - tA; paintCompSum += tC - tB; paintDrawSum += Date.now() - tC; return; }   // not bound yet

    // waveform: tiles (incremental) or direct full redraw (fallback). Pixels left of px are
    // fresh, pixels right of it are the previous sweep ("ghost"); while frozen all is fresh.
    if (useIncr) {
        try {
            var silent = silentFor(layers, w);
            for (i = 0; i < flags.length; i++) if (flags[i]) {
                T.renderTile(i, w, h, silent,
                    function (off, x0, lo, hi) {
                        for (var k = 0; k < layers.length; k++) mDrawWave.drawWave(off, storeOf(layers[k]), colorOf(layers[k]), drawMode, x0, lo, hi, lo, layers[k].alpha);
                    },
                    function (tw, th) { return new MGraphics(tw, th); },
                    function (off) { return new Image(off); });
            }
            T.endRender();
            T.composite(mgraphics, w, h, px, showGhost);
        } catch (e) {
            T.fail();
            post(tag + ": incremental drawing unavailable, full redraw (" + e + ")\n");
            for (li = 0; li < layers.length; li++) {   // this frame still gets a complete picture
                S = storeOf(layers[li]);
                S.begin(srcMins[layers[li].src], srcMaxs[layers[li].src]);
                S.loadExtra(srcBuf[layers[li].src], drawMode, colorOf(layers[li]).needsBands(), colorOf(layers[li]).needsOverlap());
                S.compute(0, w, w, colorOf(layers[li]));
            }
            drawFull(w, px, layers);
        }
    } else {
        T.usedIncr = false;
        drawFull(w, px, layers);
    }
    T.prevCol = col;

    if (pinDb !== null) for (i = 0; i < geo.length; i++) hoverDraw.drawPin(mgraphics, w, geo[i].mid, geo[i].amp, pinDb, geo[i].half);

    // duck shape overlay (Phase 6): after the waveform, never cached in tiles
    if (duckOn) {
        var dApplied = null, dTrig = null;
        try {
            dApplied = toArray(bufScope.peek(8, 0, COLS));
            dTrig = toArray(bufScope.peek(3, 0, COLS));
        } catch (eDuck) { dApplied = dTrig = null; }
        drawDuck(w, h, dApplied, dTrig);
    }

    // playhead: white 1 px line at the column being written (only if enabled)
    if (showPlayhead && !frozen) {
        var lx = Math.floor((col + 0.5) * w / COLS) + 0.5;
        mgraphics.set_source_rgba(1, 1, 1, 1);
        mgraphics.move_to(lx, 0);
        mgraphics.line_to(lx, h);
        mgraphics.stroke();
    }

    // hover readout on top of everything: the lane under the mouse decides the level scale and the data
    if (hover && duckOn) {
        // Duck On: gain readout instead of the dB tooltip
        var da = trackArea(h);
        var bend = !drag && mShape.hitPoint(duckPts, hover.x, hover.y - da.top, w, da.h, 8) < 0 &&
                   mShape.hitHandle(duckPts, hover.x, hover.y - da.top, w, da.h, 7) >= 0;
        duckDraw.readout(mgraphics, { w: w, top: da.top, h: da.h, pts: duckPts, bend: bend || !!(drag && drag.mode === "bend") }, hover);
    } else if (hover) {
        var ln = mLanes.laneAt(geo, hover.y);
        hoverDraw.drawHover(mgraphics, w, h, ln.mid, ln.amp, srcMins[ln.src], srcMaxs[ln.src], win, tempo, hover, xUnitsMs, COLS, ln.y);
    }

    // VERIFY (once): gen~ is bound to the buffers and writing to them
    if (!seenGenWrite && col > 0) {
        seenGenWrite = true;
        post(tag + ": VERIFY gen~ writes meta (column " + col + ") OK\n");
    }
    paintPeekSum += tB - tA; paintCompSum += tC - tB; paintDrawSum += Date.now() - tC;
}

// Repaint when the device is resized.
function onresize(w, h) {
    if (isBig && (w !== lastBigW || h !== lastBigH)) {
        lastBigW = w; lastBigH = h;
        post(tag + ": view " + Math.round(w) + " x " + Math.round(h) + "\n");
    }
    mgraphics.redraw();
}
onresize.local = 1;
