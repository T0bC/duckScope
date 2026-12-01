/*
 hover.js  --  mouse readout: crosshair, peak tick, tooltip, pinned reference line

 WHAT   drawHover: dashed crosshair at the mouse, a short yellow tick at the peak under the cursor
        (+/- 2 px, sample peak of the buffer columns of the REAL signal, no display gain), and a tooltip
        box with Peak / Cursor level / Time (beats or ms), kept inside the view.
        drawPin: the pinned reference line (both halves) with its dB value; hidden if outside the view
        at the current gain. pinLevelAt: dBFS of a click position (what gets pinned).
 WHY    The view state (mouse position, pinned level) lives in scope_view.js (message handlers);
        this file only draws it and converts units.
 ZOOM   drawHover takes an optional zoom view {x0, zx} (visible part of the window, canvas-relative): peak columns and
        the time readout come from the unmapped mouse x; the caller passes the zoomed lane mid / amp.
        drawHover returns the tooltip rectangle {x, y, w, h} (the corner zoom label avoids it).
 API    create(prims) -> { drawHover(g, w, h, mid, amp, mins, maxs, win, tempo, hover, xUnitsMs, cols[, laneTop[, zv]]),
                           drawPin(g, w, mid, amp, pinDb[, laneHalf, avoidRect]), pinLevelAt(y, h, gainLin) }
        hover = {x, y}, mins / maxs = buffer channels 1 / 2 (cols = frames per buffer, 2048).
*/

"use strict";

// create(prims): hover drawing functions bound to the shared helpers
function create(prims) {
    var label = prims.label, hline = prims.hline, dbToPx = prims.dbToPx, pxToDb = prims.pxToDb, fmtDb = prims.fmtDb;

    // drawHover(...): crosshair, peak tick, tooltip (Peak / Cursor / Time). mid / amp / mins / maxs belong
    // to the lane under the mouse; laneTop (optional, default 0) = y of that lane's upper edge:
    // the peak tick is only drawn inside the lane. The crosshair spans the whole view. zv (optional) = {x0, zx}
    // zoom view: column / time at a screen x come from x0 + x / (w * zx) of the window. Returns the tooltip rect.
    function drawHover(g, w, h, mid, amp, mins, maxs, win, tempo, hover, xUnitsMs, cols, laneTop, zv) {
        laneTop = laneTop || 0;
        var hx = Math.max(0, Math.min(w - 1, hover.x));
        var hy = Math.max(0, Math.min(h, hover.y));

        // dashed crosshair
        g.set_source_rgba(1, 1, 1, 0.3);
        g.set_line_width(1);
        var i;
        for (i = 0; i < h; i += 6) { g.move_to(Math.floor(hx) + 0.5, i); g.line_to(Math.floor(hx) + 0.5, Math.min(h, i + 3)); }
        for (i = 0; i < w; i += 6) { g.move_to(i, Math.round(hy) + 0.5); g.line_to(Math.min(w, i + 3), Math.round(hy) + 0.5); }
        g.stroke();

        // peak under x +/- 2 px (sample peak of the buffer columns, real signal, no display gain)
        var c0, c1;
        if (zv) {
            c0 = Math.max(0, Math.floor((zv.x0 + (hx - 2) / (w * zv.zx)) * cols));
            c1 = Math.min(cols, Math.ceil((zv.x0 + (hx + 3) / (w * zv.zx)) * cols));
        } else {
            c0 = Math.max(0, Math.floor((hx - 2) * cols / w));
            c1 = Math.min(cols, Math.ceil((hx + 3) * cols / w));
        }
        var pk = 0;
        for (var c = c0; c < c1; c++) pk = Math.max(pk, Math.abs(mins[c]), Math.abs(maxs[c]));
        var pkDb = pk > 1e-6 ? 20 * Math.log(pk) / Math.LN10 : null;
        if (pkDb !== null) {                         // short tick at the peak's y (top half)
            var py = mid - pk * amp;
            if (py >= laneTop) {
                g.set_source_rgba(1, 0.82, 0.1, 1);   // #ffd21a
                g.move_to(hx - 5, Math.round(py) + 0.5);
                g.line_to(hx + 6, Math.round(py) + 0.5);
                g.stroke();
            }
        }

        // time at the cursor
        var beats = zv ? (zv.x0 + hx / (w * zv.zx)) * win : hx / w * win;
        var timeStr = xUnitsMs ? (beats * 60000 / tempo).toFixed(1) + " ms" : "beat " + (1 + beats).toFixed(2);
        var lines = ["Peak   " + fmtDb(pkDb), "Cursor " + fmtDb(pxToDb(hy - mid, amp)), "Time   " + timeStr];

        // tooltip box, kept inside the view
        // Ableton Sans like the patch labels; Max falls back to its default face if the font is missing. VERIFY in Live that it renders.
        g.select_font_face("Ableton Sans Medium Regular");
        g.set_font_size(10);
        var bw = 0;
        for (i = 0; i < 3; i++) bw = Math.max(bw, g.text_measure(lines[i])[0]);
        bw += 8;
        var bh = 3 * 12 + 4;
        var bx = hx + 10, by = hy + 10;
        if (bx + bw > w) bx = hx - 10 - bw;
        if (by + bh > h) by = hy - 10 - bh;
        bx = Math.max(0, bx); by = Math.max(0, by);
        g.set_source_rgba(0, 0, 0, 0.8);
        g.rectangle(bx, by, bw, bh);
        g.fill();
        g.set_source_rgba(0.88, 0.88, 0.88, 1);   // #e0e0e0
        for (i = 0; i < 3; i++) {
            g.move_to(bx + 4, by + 12 + i * 12 - 1);
            g.show_text(lines[i]);
        }
        return { x: bx, y: by, w: bw, h: bh };
    }

    // drawPin(g, w, mid, amp, pinDb, laneHalf): the pinned reference line (both halves) with its dB value.
    // laneHalf (optional) = half height of the lane (default mid = the whole view). avoid (optional) = rect
    // {x, y, w, h} (the level meter): a label that would touch it is drawn left of it instead.
    function drawPin(g, w, mid, amp, pinDb, laneHalf, avoid) {
        if (laneHalf === undefined) laneHalf = mid;
        var d = dbToPx(pinDb, amp);
        if (d > laneHalf - 0.5) return;                  // outside the lane at the current gain
        var txt = fmtDb(pinDb);
        for (var half = -1; half <= 1; half += 2) {
            var y = mid + half * d;
            hline(g, y, w, 0.4, 0.8, 1, 0.8);
            var ly = half < 0 ? Math.round(y) - 2 : Math.round(y) + 9, lx = w - 44;
            if (avoid) {
                var tw = g.text_measure(txt)[0];
                if (lx < avoid.x + avoid.w && lx + tw > avoid.x && ly - 9 < avoid.y + avoid.h && ly + 2 > avoid.y) lx = avoid.x - 4 - tw;
            }
            label(g, txt, lx, ly, 0.4, 0.8, 1, 1);
        }
    }

    // pinLevelAt(y, h, gainLin): dBFS of the real signal at mouse y in a view of height h with
    // display gain gainLin; null if exactly on the centre line. For a lane pass y relative to the lane
    // top and the lane height.
    function pinLevelAt(y, h, gainLin) {
        var amp = (h * 0.5 - 2) * gainLin;
        return pxToDb(y - h * 0.5, amp);
    }

    return { drawHover: drawHover, drawPin: drawPin, pinLevelAt: pinLevelAt };
}

if (typeof module !== "undefined") {
    module.exports = { create: create };
}
