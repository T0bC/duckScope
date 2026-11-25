/*
 prims.js  --  small drawing / unit helpers shared by grid.js and hover.js

 WHAT   label / hline / vline (text and 1 px lines on a drawing context), and the dB <-> pixel
        conversions (dbToPx, pxToDb, fmtDb) used by the dB grid, the hover readout and the pinned line.
 WHY    Grid and hover both need them; a module that both can use without requiring each other
        (scope_view.js passes this module to them).
 UNITS  amp = pixels for amplitude 1.0 INCLUDING the display gain, so dbToPx / pxToDb always speak
        true dBFS of the real signal (the Gain dial is divided out again).
*/

"use strict";

// label(g, str, x, y, r, gr, b, a): draw a small 9 px text with its baseline at y.
function label(g, str, x, y, r, gr, b, a) {
    // Ableton Sans like the patch labels; Max falls back to its default face if the font is missing. VERIFY in Live that it renders.
    g.select_font_face("Ableton Sans Medium Regular");
    g.set_font_size(9);
    g.set_source_rgba(r, gr, b, a);
    g.move_to(x, y);
    g.show_text(str);
}

// hline(g, y, w, r, gr, b, a): 1 px horizontal line across the view, snapped to pixels.
function hline(g, y, w, r, gr, b, a) {
    var yy = Math.round(y) + 0.5;
    g.set_source_rgba(r, gr, b, a);
    g.set_line_width(1);
    g.move_to(0, yy);
    g.line_to(w, yy);
    g.stroke();
}

// vline(g, x, h, r, gr, b, a): 1 px vertical line over the full height.
function vline(g, x, h, r, gr, b, a) {
    var xx = Math.round(x) + 0.5;
    g.set_source_rgba(r, gr, b, a);
    g.set_line_width(1);
    g.move_to(xx, 0);
    g.line_to(xx, h);
    g.stroke();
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

if (typeof module !== "undefined") {
    module.exports = { label: label, hline: hline, vline: vline, dbToPx: dbToPx, pxToDb: pxToDb, fmtDb: fmtDb };
}
