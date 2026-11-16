/*
 scope_view.js  --  duckScope beat-synced oscilloscope renderer (v8ui)

 Reads the columns that the gen~ analysis writes into buffer~ ---scope0 and
 draws them grey on dark, either filled (one vertical min..max line per pixel)
 or as outlines (one polyline along the max values, one along the min values).
 An optional white playhead marks the column currently being written (off by
 default, because it makes the idle display look busy).

 Messages (from the patch):
   buffers <scopeName> <metaName>   bind the two buffer~ names (sent at loadbang)
   bang                             redraw (driven by a qmetro, ~30 fps)
   draw <0|1>                       0 = Fill (default), 1 = Outline
   playhead <0|1>                   0 = hidden (default), 1 = show white playhead line
   gain <dB>                        display gain 0..24 dB (waveform + 0 dBFS lines)
   ghost <0|1>                      1 = show previous sweep dimmed (default), 0 = hide it

 Buffer layout (see docs/PLAN.md 3.3):
   scope: 2048 frames; channel 1 = column min, channel 2 = column max (1-based)
   meta : frame 0 = current column, 1 = window beats, 2 = playing, 3 = frozen
*/

autowatch = 1;              // re-load this file automatically when it is saved

mgraphics.init();
mgraphics.relative_coords = 0;   // pixel coordinates, (0,0) top-left
mgraphics.autofill = 0;

var COLS = 2048;            // frames per scope buffer
var bufScope = null;        // Buffer object for scope data
var bufMeta = null;         // Buffer object for meta data
var seenGenWrite = false;   // becomes true once gen~ has written a column > 0
var drawMode = 0;           // 0 = Fill, 1 = Outline (Draw parameter)
var showPlayhead = 0;       // 0 = hidden, 1 = visible (Playhead parameter)
var showGhost = 1;          // 1 = dimmed previous sweep right of the playhead (Ghost parameter)
var gainDb = 0;             // display gain in dB (Gain parameter)
var gainLin = 1;            // same as a linear factor
var SILENCE = 0.0001;       // -80 dBFS: columns quieter than this are not drawn,
                            // so an idle/stopped device shows no moving hairline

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

// draw(mode): 0 = Fill, 1 = Outline.
function draw(mode) {
    drawMode = mode ? 1 : 0;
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

// drawRange(x0, x1, yTops, yBots, silent, alpha): draw pixel columns x0..x1-1 in grey.
// Silent columns (peak below -80 dBFS) are skipped, outlines break there.
// Fill = one vertical min..max line per pixel; Outline = polyline along the max
// path plus one along the min path (starting one pixel early so pieces join).
function drawRange(x0, x1, yTops, yBots, silent, alpha) {
    if (x1 <= x0) return;
    var x;
    mgraphics.set_source_rgba(0.69, 0.69, 0.69, alpha);   // #b0b0b0
    mgraphics.set_line_width(1);
    if (drawMode === 0) {
        for (x = x0; x < x1; x++) {
            if (silent[x]) continue;                              // nothing to draw
            var yTop = yTops[x], yBot = yBots[x];
            if (yBot - yTop < 1) { yTop -= 0.5; yBot += 0.5; }   // very quiet: at least 1 px
            mgraphics.move_to(x + 0.5, yTop);
            mgraphics.line_to(x + 0.5, yBot);
        }
    } else {
        var xs = Math.max(0, x0 - 1);
        var paths = [yTops, yBots];
        for (var p = 0; p < 2; p++) {
            var ys = paths[p], pen = false;               // pen = inside a non-silent run
            for (x = xs; x < x1; x++) {
                if (silent[x]) { pen = false; continue; }
                if (pen) mgraphics.line_to(x + 0.5, ys[x]);
                else { mgraphics.move_to(x + 0.5, ys[x]); pen = true; }
            }
        }
    }
    mgraphics.stroke();
}

// drawFullScaleLines(w, mid, amp0): dashed red lines at +/-0 dBFS (shifted by the
// display gain), only when they lie inside the view.
function drawFullScaleLines(w, h, mid, amp0) {
    var off = amp0 * gainLin;
    if (off > mid) return;                           // beyond the view: not visible
    mgraphics.set_source_rgba(1, 0.25, 0.25, 0.5);   // #ff4040 at 50 %
    mgraphics.set_line_width(1);
    var ys = [Math.round(mid - off) + 0.5, Math.round(mid + off) + 0.5];
    for (var i = 0; i < 2; i++) {
        for (var x = 0; x < w; x += 8) {             // 4 px dash, 4 px gap
            mgraphics.move_to(x, ys[i]);
            mgraphics.line_to(Math.min(x + 4, w), ys[i]);
        }
    }
    mgraphics.stroke();
}

// bang(): called by the qmetro; just schedule a repaint.
function bang() {
    mgraphics.redraw();
}

// paint(): draw background, centre line, waveform (with ghost), 0 dBFS lines, playhead.
function paint() {
    var w = mgraphics.size[0];
    var h = mgraphics.size[1];
    var mid = h * 0.5;
    var amp0 = mid - 2;                      // pixels for amplitude 1.0 at 0 dB gain
    var amp = amp0 * gainLin;                // pixels for amplitude 1.0 incl. display gain

    // background #141414
    mgraphics.set_source_rgba(0.078, 0.078, 0.078, 1);
    mgraphics.rectangle(0, 0, w, h);
    mgraphics.fill();

    // centre line
    mgraphics.set_source_rgba(0.25, 0.25, 0.25, 1);
    mgraphics.set_line_width(1);
    mgraphics.move_to(0, Math.round(mid) + 0.5);
    mgraphics.line_to(w, Math.round(mid) + 0.5);
    mgraphics.stroke();

    if (!bufScope || !bufMeta) return;       // not bound yet

    var mins = toArray(bufScope.peek(1, 0, COLS));
    var maxs = toArray(bufScope.peek(2, 0, COLS));
    var meta = toArray(bufMeta.peek(1, 0, 4));
    if (mins.length < COLS || maxs.length < COLS || meta.length < 1) return;

    // waveform: for each pixel column take min/max over the buffer columns it covers
    var yTops = [], yBots = [], silent = [];
    for (var x = 0; x < w; x++) {
        var c0 = Math.floor(x * COLS / w);
        var c1 = Math.max(c0 + 1, Math.floor((x + 1) * COLS / w));
        var lo = 0, hi = 0;
        for (var c = c0; c < c1 && c < COLS; c++) {
            if (mins[c] < lo) lo = mins[c];
            if (maxs[c] > hi) hi = maxs[c];
        }
        silent.push(hi < SILENCE && -lo < SILENCE);
        yTops.push(Math.max(0, Math.min(h, mid - hi * amp)));   // clamp to the view
        yBots.push(Math.max(0, Math.min(h, mid - lo * amp)));
    }

    // split at the playhead: pixels left of it are fresh, pixels right of it are
    // the previous sweep ("ghost"). While frozen the whole picture is one piece.
    var col = meta[0];
    var frozen = meta.length > 3 && meta[3] > 0.5;
    var px = frozen ? w : Math.min(w, Math.floor((col + 0.5) * w / COLS) + 1);
    drawRange(0, px, yTops, yBots, silent, 1);
    if (showGhost) drawRange(px, w, yTops, yBots, silent, 0.35);

    drawFullScaleLines(w, h, mid, amp0);

    // playhead: white 1 px line at the column being written (only if enabled)
    if (showPlayhead && !frozen) {
        var lx = Math.floor((col + 0.5) * w / COLS) + 0.5;
        mgraphics.set_source_rgba(1, 1, 1, 1);
        mgraphics.move_to(lx, 0);
        mgraphics.line_to(lx, h);
        mgraphics.stroke();
    }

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
