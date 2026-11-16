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

 Buffer layout (see docs/PLAN.md 3.3):
   scope: 2048 frames; channel 1 = column min, channel 2 = column max (1-based)
   meta : frame 0 = current column, frame 1 = window beats, frame 2 = playing
*/

autowatch = 1;              // re-load this file automatically when it is saved

mgraphics.init();
mgraphics.relative_coords = 0;   // pixel coordinates, (0,0) top-left
mgraphics.autofill = 0;

var COLS = 2048;            // frames per scope buffer
var bufScope = null;        // Buffer object for scope data
var bufMeta = null;         // Buffer object for meta data
var seenGenWrite = false;   // becomes true once gen~ has written a column > 0
var drawMode = 0;           // 0 = Fill, 1 = Outline (Draw parameter, wired in Phase 2)
var showPlayhead = 0;       // 0 = hidden, 1 = visible (Playhead parameter, wired in Phase 2)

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

// bang(): called by the qmetro; just schedule a repaint.
function bang() {
    mgraphics.redraw();
}

// paint(): draw background, centre line, waveform columns and playhead.
function paint() {
    var w = mgraphics.size[0];
    var h = mgraphics.size[1];
    var mid = h * 0.5;
    var amp = mid - 2;                       // pixels for amplitude 1.0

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
    var meta = toArray(bufMeta.peek(1, 0, 3));
    if (mins.length < COLS || maxs.length < COLS || meta.length < 1) return;

    // waveform: for each pixel column take min/max over the buffer columns it covers
    var yTops = [], yBots = [];
    for (var x = 0; x < w; x++) {
        var c0 = Math.floor(x * COLS / w);
        var c1 = Math.max(c0 + 1, Math.floor((x + 1) * COLS / w));
        var lo = 0, hi = 0;
        for (var c = c0; c < c1 && c < COLS; c++) {
            if (mins[c] < lo) lo = mins[c];
            if (maxs[c] > hi) hi = maxs[c];
        }
        lo = Math.max(-1, Math.min(1, lo));
        hi = Math.max(-1, Math.min(1, hi));
        yTops.push(mid - hi * amp);
        yBots.push(mid - lo * amp);
    }

    mgraphics.set_source_rgba(0.69, 0.69, 0.69, 1);   // #b0b0b0
    mgraphics.set_line_width(1);
    if (drawMode === 0) {
        // Fill: one vertical line per pixel from min to max
        for (x = 0; x < w; x++) {
            var yTop = yTops[x], yBot = yBots[x];
            if (yBot - yTop < 1) { yTop -= 0.5; yBot += 0.5; }   // keep silence visible as a hairline
            mgraphics.move_to(x + 0.5, yTop);
            mgraphics.line_to(x + 0.5, yBot);
        }
    } else {
        // Outline: one polyline along the max values, one along the min values
        mgraphics.move_to(0.5, yTops[0]);
        for (x = 1; x < w; x++) mgraphics.line_to(x + 0.5, yTops[x]);
        mgraphics.move_to(0.5, yBots[0]);
        for (x = 1; x < w; x++) mgraphics.line_to(x + 0.5, yBots[x]);
    }
    mgraphics.stroke();

    // playhead: white 1 px line at the column being written (only if enabled)
    var col = meta[0];
    if (showPlayhead) {
        var px = Math.floor((col + 0.5) * w / COLS) + 0.5;
        mgraphics.set_source_rgba(1, 1, 1, 1);
        mgraphics.move_to(px, 0);
        mgraphics.line_to(px, h);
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
