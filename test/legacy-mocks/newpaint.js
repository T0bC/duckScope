// ensureArrays(w): (re)allocate the per-pixel work arrays when the width changes.
function ensureArrays(w) {
    if (arrW === w) return;
    arrW = w;
    yTops = new Float32Array(w);
    yBots = new Float32Array(w);
    silent = new Uint8Array(w);
    keys = new Int32Array(w);
    ys = new Float32Array(w * 4);
}

// Per-frame data shared by computePixels() / drawing (set in paintBody).
var dMins = null, dMaxs = null, dBL = null, dBM = null, dBH = null;   // peeked channels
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

// markDirty(flags, wp, w): mark the tiles touched by the pixel columns written since the
// last frame: from (previous write pixel - 3) to (current write pixel + 1), wrapping at the
// window end (the loop handles both pieces). A forward jump of more than half the width
// (transport relocation, offset change, wrap backwards) invalidates everything instead.
function markDirty(flags, wp, w) {
    if (prevWp < 0 || wp === prevWp) return;                 // first frame is handled by dirtyAll; same column = nothing new
    var d = (wp - prevWp + w) % w;
    if (d > w / 2) { dirtyAll = true; return; }
    for (var p = prevWp - 3; p <= wp + 1; p++) {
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
// (current sweep) at alpha 1, columns from px on (previous sweep) at alpha 0.35, or not at all
// if Ghost is off. Alpha comes from the source color alpha before image_surface_draw (the
// way Max's own CanvasExtension.js does it).
function compositeTiles(w, h, px, ghostOn) {
    for (var i = 0; i < tiles.length; i++) {
        var im = tiles[i];
        if (!im) continue;
        var x0 = i * TILE, x1 = Math.min(w, x0 + TILE);
        var cut = Math.max(x0, Math.min(x1, px));            // fresh part x0..cut, ghost part cut..x1
        if (cut > x0) blitTile(im, 0, x0, cut - x0, h, 1);
        if (ghostOn && x1 > cut) blitTile(im, cut - x0, cut, x1 - cut, h, 0.35);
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
    if (!dataOk) { dirtyAll = true; prevWp = -1; }
    if (useIncr) {
        if (w !== tilesW || h !== tilesH) { resetTiles(w, h); dirtyAll = true; }
        if (win !== lastWin) { lastWin = win; dirtyAll = true; }
        flags = new Uint8Array(tiles.length);
        if (!dirtyAll) markDirty(flags, wp, w);
        if (dirtyAll) for (var f = 0; f < flags.length; f++) flags[f] = 1;
    }
    var anyDirty = !useIncr;
    if (useIncr) for (var f2 = 0; f2 < flags.length; f2++) if (flags[f2]) { anyDirty = true; break; }

    // remaining channels, only when something has to be (re)computed
    dMins = mins; dMaxs = maxs; dBL = dBM = dBH = dFirsts = dLasts = dOrds = null;
    dNeedBands = false; dHaveLine = false;
    if (dataOk && anyDirty) {
        dNeedBands = !(colormaps && colormaps.isConstant(rampIdx));
        if (dNeedBands) {
            dBL = toArray(bufScope.peek(5, 0, COLS));        // low / mid / high band RMS (gen~ ch 5-7)
            dBM = toArray(bufScope.peek(6, 0, COLS));
            dBH = toArray(bufScope.peek(7, 0, COLS));
            if (dBL.length < COLS || dBM.length < COLS || dBH.length < COLS) dNeedBands = false;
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
    prevWp = wp;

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
    if (drawMode === 0) {
        dFirsts = toArray(bufScope.peek(9, 0, COLS)); dLasts = toArray(bufScope.peek(10, 0, COLS)); dOrds = toArray(bufScope.peek(11, 0, COLS));
        dHaveLine = dFirsts.length >= COLS && dLasts.length >= COLS && dOrds.length >= COLS;
    }
    computePixels(0, w, w);
}

// drawFull(w, px): full-redraw path, the whole waveform straight onto the main canvas:
// fresh part 0..px at alpha 1, ghost part px..w at alpha 0.35 (if Ghost is on).
function drawFull(w, px) {
    drawWave(mgraphics, 0, 0, px, 0, 1);
    if (showGhost) drawWave(mgraphics, 0, px, w, 0, 0.35);
}

