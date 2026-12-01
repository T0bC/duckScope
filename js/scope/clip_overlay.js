/*
 clip_overlay.js  --  clipper drawing on the scope: cut-off part, threshold lines, threshold tab

 WHAT   cutOff(g, o)     per pixel the part of the pre-clip min / max that lies beyond the output min / max,
                         bright red, drawn over the waveform. Skipped when the pre-clip data is all 0
                         (Clip Delta on / no data).
        threshold(g, o)  dashed orange lines at +/- threshold and the value chip ("-8.4", 30 x 12 px) on the
                         upper line, inside the left label strip; brighter while hot (hovered / dragged).
        chipRect / hitChip / yToDb  geometry of the chip, its hit test (rect +- 1 px) and the inverse mapping
                         of a mouse y to a threshold in dB (-30..0, 0.1 steps; at or above the centre line = -30).
        o = { w, lane, ... }  lane = {y, h, mid, amp} of the main lane (amp = pixels for amplitude 1.0 incl.
        display gain, so the lines sit where the matching dB grid line would be).
        cutOff also needs o.cols, o.mins / o.maxs (output) and o.pMins / o.pMaxs (pre-clip); optional o.c0 / o.span =
        the visible columns while zoomed (default 0, cols). A zoomed view passes the zoomed lane (y / h / mid / amp in
        screen px), so the lines, the tab and the cut-off follow the zoom.
        threshold also needs o.thrDb, o.hot.
 WHY    the user sees what the clipper removes and moves the threshold right on the scope. Drawn every frame
        after the waveform (never cached in tiles); one path per kind keeps the paint cost small.
*/

"use strict";

var CHIP_W = 30;
var CHIP_H = 12;
var FONT = "Ableton Sans Medium Regular";

// create(): overlay drawing functions
function create() {
    // thrPx(lane, thrDb): distance in pixels of the threshold line from the centre line
    function thrPx(lane, thrDb) { return Math.pow(10, thrDb / 20) * lane.amp; }

    // chipRect(lane, thrDb): rectangle {x, y, w, h} of the chip, centred on the upper line, kept inside the lane
    function chipRect(lane, thrDb) {
        var yl = lane.mid - thrPx(lane, thrDb);
        var y = Math.max(lane.y, Math.min(lane.y + lane.h - CHIP_H, yl - CHIP_H / 2));
        return { x: 0, y: y, w: CHIP_W, h: CHIP_H };
    }

    // hitChip(r, x, y): true when the point is inside the chip rectangle grown by 1 px
    function hitChip(r, x, y) {
        return x >= r.x - 1 && x <= r.x + r.w + 1 && y >= r.y - 1 && y <= r.y + r.h + 1;
    }

    // yToDb(lane, y): threshold in dB for a mouse y (upper line position), -30..0 rounded to 0.1;
    // at or above the centre line = -30
    function yToDb(lane, y) {
        var dy = lane.mid - y;
        if (!(dy > 0)) return -30;
        var db = 20 * Math.log(dy / lane.amp) / Math.LN10;
        return Math.round(Math.max(-30, Math.min(0, db)) * 10) / 10;
    }

    // fmt(db): chip text, one decimal, "0.0" at zero
    function fmt(db) {
        var t = db.toFixed(1);
        return t === "-0.0" ? "0.0" : t;
    }

    // cutOff(g, o): red vertical bars where the pre-clip peak exceeds the output (see header)
    function cutOff(g, o) {
        var cols = o.cols, w = o.w, lane = o.lane, pMn = o.pMins, pMx = o.pMaxs, i, any = false;
        if (!pMn || !pMx || !(cols > 0)) return;
        for (i = 0; i < cols; i++) if (pMn[i] !== 0 || pMx[i] !== 0) { any = true; break; }
        if (!any) return;
        var top = lane.y, bot = lane.y + lane.h, mid = lane.mid, amp = lane.amp, mn = o.mins, mx = o.maxs;
        var cOff = o.c0 || 0, cSpan = o.span || cols;
        g.set_source_rgba(1, 0.157, 0.157, 0.95);
        g.set_line_width(1);
        var drew = false;
        for (var x = 0; x < w; x++) {
            var c0 = Math.min(cols - 1, Math.floor(cOff + x * cSpan / w)), c1 = Math.max(c0 + 1, Math.floor(cOff + (x + 1) * cSpan / w));
            var pmin = 0, pmax = 0, omin = 0, omax = 0, k;
            if (c1 > cols) c1 = cols;
            for (k = c0; k < c1; k++) {
                if (k === c0) { pmin = pMn[k]; pmax = pMx[k]; omin = mn[k]; omax = mx[k]; continue; }
                if (pMn[k] < pmin) pmin = pMn[k];
                if (pMx[k] > pmax) pmax = pMx[k];
                if (mn[k] < omin) omin = mn[k];
                if (mx[k] > omax) omax = mx[k];
            }
            if (pmax > omax + 1e-4) {
                g.move_to(x + 0.5, Math.max(top, Math.min(bot, mid - pmax * amp)));
                g.line_to(x + 0.5, Math.max(top, Math.min(bot, mid - omax * amp)));
                drew = true;
            }
            if (pmin < omin - 1e-4) {
                g.move_to(x + 0.5, Math.max(top, Math.min(bot, mid - omin * amp)));
                g.line_to(x + 0.5, Math.max(top, Math.min(bot, mid - pmin * amp)));
                drew = true;
            }
        }
        if (drew) g.stroke();
    }

    // dashed(g, y, w): one dashed horizontal line (4 px on, 3 px off) at the pixel row of y
    function dashed(g, y, w) {
        var yy = Math.round(y) + 0.5;
        for (var x = 0; x < w; x += 7) {
            g.move_to(x, yy);
            g.line_to(Math.min(w, x + 4), yy);
        }
    }

    // threshold(g, o): dashed lines at +/- threshold (inside the lane only) and the chip on the upper line
    function threshold(g, o) {
        var lane = o.lane, d = thrPx(lane, o.thrDb), w = o.w;
        var yu = lane.mid - d, yl = lane.mid + d, any = false;
        g.set_source_rgba(1, 0.604, 0.235, 1);
        g.set_line_width(1);
        if (yu >= lane.y && yu <= lane.y + lane.h) { dashed(g, yu, w); any = true; }
        if (yl >= lane.y && yl <= lane.y + lane.h) { dashed(g, yl, w); any = true; }
        if (any) g.stroke();
        var r = chipRect(lane, o.thrDb);
        if (o.hot) g.set_source_rgba(1, 0.753, 0.478, 1); else g.set_source_rgba(1, 0.604, 0.235, 1);
        g.rectangle(r.x, r.y, r.w, r.h);
        g.fill();
        g.select_font_face(FONT);
        g.set_font_size(9);
        g.set_source_rgba(0.114, 0.027, 0.012, 1);
        g.move_to(r.x + 4, r.y + 9);
        g.show_text(fmt(o.thrDb));
    }

    return { cutOff: cutOff, threshold: threshold, chipRect: chipRect, hitChip: hitChip, yToDb: yToDb, thrPx: thrPx, fmt: fmt };
}

if (typeof module !== "undefined") {
    module.exports = { create: create, CHIP_W: CHIP_W, CHIP_H: CHIP_H };
}
