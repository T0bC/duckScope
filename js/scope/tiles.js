/*
 tiles.js  --  incremental waveform tiles (offscreen surfaces) and their invalidation

 WHAT   The waveform is kept in vertical TILES (TILE px wide, each an offscreen MGraphics turned into an
        Image). Per frame only the tiles touched by the pixel columns that gen~ wrote since the last frame
        are cleared (a fresh surface is transparent) and redrawn; then all tiles are composited onto the
        main canvas. Everything that changes the picture as a whole (size, Gain, Draw, Ramp, window
        length, buffers, zoom, a jump of the write column) invalidates all tiles. While zoomed the tiles hold the
        zoomed picture (pixel x = visible column range), the dirty logic maps written columns to pixels accordingly.
 WHY    mgraphics strokes were ~97 % of the paint time (11.5 ms avg, limit 8 ms); redrawing only
        ~2-3 tiles per frame brought it to 2-4 ms. This file owns the cache and the dirty logic; the drawing
        itself comes in as a callback (draw_wave.js), and the offscreen constructors come in as functions
        so the entry file decides what MGraphics / Image are (and tests can fake them).
 STATE  create() returns T: T.tiles (Image or null per tile), T.dirtyAll, T.incrFailed, T.usedIncr
        (path of the last frame, for the Console line), T.flags / T.useIncr / T.anyDirty (result of plan()).
 FLOW (per frame, from scope_view.js): plan() -> renderTile(i) for every flagged tile -> endRender() ->
        composite(); on an exception in that block: fail() and fall back to the full redraw path.
 NOTE   Ghost: Ghost On composites every tile at alpha 1 (no dimming, no split at the playhead);
        Ghost Off draws only x < playhead. Alpha is applied through the source color alpha before
        image_surface_draw (the way Max's own CanvasExtension.js does it).
*/

"use strict";

var TILE = 16;               // tile width in px (waveform offscreen surfaces)

// create(): new tile cache
function create() {
    var T = {
        tiles: [],           // per tile: Image of its waveform, or null (nothing to show)
        tilesW: 0, tilesH: 0,// size the tiles were built for
        dirtyAll: true,      // true = redraw every tile next frame
        prevCol: -1,         // write column (meta[0]) at the previous frame (-1 = none)
        lastWin: -1,         // window length (meta[1]) at the previous frame
        incrFailed: false,   // true = offscreen drawing unavailable -> full redraw every frame
        usedIncr: false,     // path used by the last frame (for the Console line)
        flags: null, useIncr: false, anyDirty: false
    };

    // invalidate(): force a redraw of every waveform tile at the next paint.
    T.invalidate = function () {
        T.dirtyAll = true;
    };

    // freeTile(i): release the Image of tile i (if any) and clear the slot.
    T.freeTile = function (i) {
        var im = T.tiles[i];
        if (im && im.freepeer) { try { im.freepeer(); } catch (e) { } }
        T.tiles[i] = null;
    };

    // freeAll(): release every tile Image.
    T.freeAll = function () {
        for (var i = 0; i < T.tiles.length; i++) T.freeTile(i);
    };

    // resetTiles(w, h): drop all tiles and size the tile list for a w x h view.
    T.resetTiles = function (w, h) {
        T.freeAll();
        T.tiles = [];
        for (var i = 0; i < Math.ceil(w / TILE); i++) T.tiles.push(null);
        T.tilesW = w; T.tilesH = h;
    };

    // markDirty(flags, col, wp, w, cols, xr): mark the tiles touched by the buffer columns written since the
    // last frame: from (previous write pixel - 3) to (current write pixel + 1), wrapping at the
    // window end (the loop handles both pieces). A forward jump of more than half the buffer
    // (transport relocation, offset change, wrap backwards) invalidates everything instead.
    // Same write column as last frame = nothing changed (e.g. transport stopped + Freeze).
    // xr (optional, zoom) = {c0, span}: only the part of the written columns inside the visible columns marks tiles.
    T.markDirty = function (flags, col, wp, w, cols, xr) {
        if (T.prevCol < 0 || col === T.prevCol) return;          // first frame is handled by dirtyAll
        var d = (col - T.prevCol + cols) % cols;
        if (d > cols / 2) { T.dirtyAll = true; return; }
        if (xr) {
            if (col >= T.prevCol) T.markColumns(flags, T.prevCol, col, w, xr);
            else { T.markColumns(flags, T.prevCol, cols - 1, w, xr); T.markColumns(flags, 0, col, w, xr); }
            return;
        }
        var p0 = Math.floor(T.prevCol * w / cols) - 3, p1 = wp + 1;
        if (p1 < p0) p1 += w;                                    // wrapped past the window end: second piece starts at pixel 0
        for (var p = p0; p <= p1; p++) {
            var q = ((p % w) + w) % w;
            flags[Math.floor(q / TILE)] = 1;
        }
    };

    // markColumns(flags, a, b, w, xr): flag the tiles covering the buffer columns a..b (inclusive) of a zoomed view
    // xr = {c0, span}, with the same 3 px / 1 px margins as the full view; columns outside the view flag nothing.
    T.markColumns = function (flags, a, b, w, xr) {
        var p0 = Math.floor((a - xr.c0) * w / xr.span) - 3, p1 = Math.floor((b + 1 - xr.c0) * w / xr.span) + 1;
        if (p1 < 0 || p0 > w - 1) return;
        p0 = Math.max(0, p0); p1 = Math.min(w - 1, p1);
        for (var p = p0; p <= p1; p++) flags[Math.floor(p / TILE)] = 1;
    };

    // plan(dataOk, w, h, win, col, wp, cols, xr): decide which tiles to redraw this frame. Sets T.useIncr,
    // T.flags (1 = redraw tile i) and T.anyDirty. Handles size changes, window length changes, no data.
    // xr (optional) = {c0, span}: visible columns while zoomed (a change of the zoom itself is an invalidate()).
    T.plan = function (dataOk, w, h, win, col, wp, cols, xr) {
        T.useIncr = dataOk && !T.incrFailed;
        T.flags = null;
        if (!dataOk) { T.dirtyAll = true; T.prevCol = -1; }
        if (T.useIncr) {
            if (w !== T.tilesW || h !== T.tilesH) { T.resetTiles(w, h); T.dirtyAll = true; }
            if (win !== T.lastWin) { T.lastWin = win; T.dirtyAll = true; }
            T.flags = new Uint8Array(T.tiles.length);
            if (!T.dirtyAll) T.markDirty(T.flags, col, wp, w, cols, xr);
            if (T.dirtyAll) for (var f = 0; f < T.flags.length; f++) T.flags[f] = 1;
        }
        T.anyDirty = !T.useIncr;
        if (T.useIncr) for (var f2 = 0; f2 < T.flags.length; f2++) if (T.flags[f2]) { T.anyDirty = true; break; }
    };

    // renderTile(i, w, h, silent, drawFn, newSurface, newImage): clear tile i (fresh transparent offscreen
    // surface) and redraw the pixel columns of the tile plus 1 px margin each side (so Line / Outline
    // join the neighbours; the margin geometry outside the surface is clipped). drawFn(surface, x0, lo, hi)
    // draws pixels lo..hi-1 shifted by x0 (lo = first valid pixel). Leaves the slot null if the tile has
    // nothing to show. Throws if offscreen drawing is unavailable.
    T.renderTile = function (i, w, h, silent, drawFn, newSurface, newImage) {
        var x0 = i * TILE, x1 = Math.min(w, x0 + TILE);
        var lo = Math.max(0, x0 - 1), hi = Math.min(w, x1 + 1);
        var any = false;
        for (var x = lo; x < hi; x++) if (!silent[x]) { any = true; break; }
        T.freeTile(i);
        if (!any) return;                                        // silent tile: nothing to draw, nothing to composite
        var off = newSurface(x1 - x0, h);                        // new surface = transparent
        off.relative_coords = 0;
        off.autofill = 0;
        drawFn(off, x0, lo, hi);
        T.tiles[i] = newImage(off);                              // snapshot used for compositing
    };

    // endRender(): all flagged tiles are up to date.
    T.endRender = function () {
        T.dirtyAll = false;
        T.usedIncr = true;
    };

    // fail(): offscreen drawing is not available -> release tiles, use the full redraw from now on.
    T.fail = function () {
        T.incrFailed = true;
        T.usedIncr = false;
        T.freeAll();
    };

    // composite(g, w, h, px, ghostOn): copy the tile Images to the main canvas g: columns left of px
    // (current sweep) and, if Ghost is on, also columns from px on (previous sweep), all at alpha 1.
    T.composite = function (g, w, h, px, ghostOn) {
        for (var i = 0; i < T.tiles.length; i++) {
            var im = T.tiles[i];
            if (!im) continue;
            var x0 = i * TILE, x1 = Math.min(w, x0 + TILE);
            // Ghost On = whole tile at alpha 1 (no dimming, no split); Off = only x0..px
            var cut = ghostOn ? x1 : Math.max(x0, Math.min(x1, px));
            if (cut > x0) T.blit(g, im, 0, x0, cut - x0, h, 1);
        }
    };

    // blit(g, im, sx, dx, sw, h, alpha): draw sw columns of a tile image (starting at sx) at x = dx.
    T.blit = function (g, im, sx, dx, sw, h, alpha) {
        g.set_source_rgba(1, 1, 1, alpha);
        g.image_surface_draw(im, sx, 0, sw, h, dx, 0, sw, h);
    };

    return T;
}

if (typeof module !== "undefined") {
    module.exports = { create: create, TILE: TILE };
}
