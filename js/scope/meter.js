/*
 meter.js  --  level readout (PK / RMS / LUFS) drawn straight on the scope, bottom-right corner

 WHAT   update(meta, now): latches the meter values from the meta frames (5 held peak dBFS, 6 RMS dB,
          7 LUFS short-term) at most every 200 ms; between latches the last values stay.
          A meta array shorter than 8 values means "no data" (nothing is drawn).
        With clip = true (Clip On) two more rows follow when the meta array has 10 values: CLIP (held gain
          reduction, meta 8: "-x.x" dB, "0.0" without reduction) and TP (held output true peak, meta 9, dBTP),
          orange; the block moves up so the last row keeps its place.
        rect(g, w, h, mode, clip): bounding rectangle {x, y, w, h} of the text block, or null when no
          meter is drawn (mode 0 or no data). Cheap: depends only on size, rows and font metrics.
        draw(g, w, h, mode, clip): optional feathered shade (mode 2), then the rows top to bottom:
          PK, RMS, LUFS. Every string has a 1 px dark outline; labels right of
          a fixed column are value-aligned to the right edge. Values: one decimal, "+" above 0, "-inf" at
          or below -119 dB. The peak turns red while the held peak is above 0 dBFS.
        Sizes scale with s = clamp(min(w / 420, h / 169), 1, 3) (device 1, Big View larger).
 WHY    numbers on the waveform without a box keep the scope readable; the last row sits 18 px above the
        bottom edge so the time grid labels stay free.
*/

"use strict";

var LATCH_MS = 200;       // numbers refresh at 5 Hz
var SILENT_DB = -119;     // at or below = silence
var FONT = "Ableton Sans Medium Regular";

// create(): meter drawing with its own latched values
function create() {
    var val = null;        // latched {pk, rms, lufs} or null
    var lastT = 0;

    // scaleOf(w, h): view scale factor 1..3
    function scaleOf(w, h) { return Math.max(1, Math.min(3, Math.min(w / 420, h / 169))); }

    // fmt(v): value text
    function fmt(v) {
        if (!(v > SILENT_DB)) return "-inf";
        var t = v.toFixed(1);
        return v > 0 ? "+" + t : t;
    }

    // update(meta, now): latch the values from the meta array (see header); now = Date.now()
    function update(meta, now) {
        if (!meta || meta.length < 8) { val = null; return; }
        if (val && now - lastT < LATCH_MS && now >= lastT) return;
        lastT = now;
        val = { pk: meta[5], rms: meta[6], lufs: meta[7], red: meta.length >= 10 ? meta[8] : null, tp: meta.length >= 10 ? meta[9] : null };
    }

    // fmtRed(v): gain reduction text: "-x.x", "0.0" without reduction
    function fmtRed(v) { return v > 0.05 ? "-" + v.toFixed(1) : "0.0"; }

    // rows(clip): the row list top to bottom [{label, text, c}] or null without data; clip adds CLIP and TP
    function rows(clip) {
        if (!val) return null;
        var list = [];
        list.push({ label: "PK", text: fmt(val.pk), c: val.pk > 0 ? [1, 0.353, 0.31] : [0.949, 0.949, 0.949] });
        list.push({ label: "RMS", text: fmt(val.rms), c: [0.435, 0.89, 0.627] });
        list.push({ label: "LUFS", text: fmt(val.lufs), c: [0.765, 0.651, 1] });
        if (clip && val.red !== null) {
            list.push({ label: "CLIP", text: fmtRed(val.red), c: [1, 0.753, 0.478] });
            list.push({ label: "TP", text: fmt(val.tp), c: val.tp > 0 ? [1, 0.353, 0.31] : [1, 0.753, 0.478] });
        }
        return list;
    }

    // layout(g, w, h, mode, clip): geometry {s, rowH, fs, labX, right, cy0, n, rect} or null
    function layout(g, w, h, mode, clip) {
        if (!mode) return null;
        var list = rows(clip);
        if (!list) return null;
        var s = scaleOf(w, h), fs = 9.5 * s, rowH = 12 * s, gap = 6 * s;
        g.select_font_face(FONT);
        g.set_font_size(fs);
        var labW = g.text_measure("LUFS")[0], valW = Math.max(g.text_measure("-118.8")[0], g.text_measure("-inf")[0]);   // widest value above the -inf floor
        if (list.length > 3) labW = Math.max(labW, g.text_measure("CLIP")[0]);   // CLIP row (Clip On)
        var right = w - 4 * s, n = list.length;
        var x = right - valW - gap - labW;
        var cyLast = h - 18 * s, cy0 = cyLast - (n - 1) * rowH;
        return { s: s, rowH: rowH, fs: fs, labX: x, right: right, cy0: cy0, list: list,
                 rect: { x: x, y: cy0 - rowH / 2, w: right - x, h: n * rowH } };
    }

    // rect(g, w, h, mode, clip): bounding rectangle of the text block or null
    function rect(g, w, h, mode, clip) {
        var L = layout(g, w, h, mode, clip);
        return L ? L.rect : null;
    }

    // outlined(g, str, x, y, c, a, right): 1 px dark outline (8 offsets), then the coloured text;
    // right = true aligns the text's right edge at x
    function outlined(g, str, x, y, c, a, right) {
        var tx = right ? x - g.text_measure(str)[0] : x, ox, oy;
        g.set_source_rgba(0, 0, 0, 0.85);
        for (ox = -1; ox <= 1; ox++) for (oy = -1; oy <= 1; oy++) {
            if (!ox && !oy) continue;
            g.move_to(tx + ox, y + oy);
            g.show_text(str);
        }
        g.set_source_rgba(c[0], c[1], c[2], a);
        g.move_to(tx, y);
        g.show_text(str);
    }

    // shade(g, r): feathered dark shade: 5 stacked rounded rectangles growing 2 px per layer (up to 8 px)
    function shade(g, r, s) {
        for (var k = 0; k < 5; k++) {
            var e = (k + 1) * 1.6 * s;   // 1.6 .. 8 px
            g.set_source_rgba(0, 0, 0, 0.15);
            if (typeof g.rectangle_rounded === "function") g.rectangle_rounded(r.x - e, r.y - e, r.w + 2 * e, r.h + 2 * e, 4 * s + e, 4 * s + e);
            else g.rectangle(r.x - e, r.y - e, r.w + 2 * e, r.h + 2 * e);
            g.fill();
        }
    }

    // draw(g, w, h, mode, clip): shade (mode 2) + the rows
    function draw(g, w, h, mode, clip) {
        var L = layout(g, w, h, mode, clip);
        if (!L) return;
        if (mode === 2) shade(g, L.rect, L.s);
        g.select_font_face(FONT);
        g.set_font_size(L.fs);
        for (var i = 0; i < L.list.length; i++) {
            var row = L.list[i], y = L.cy0 + i * L.rowH + L.fs * 0.35;
            outlined(g, row.label, L.labX, y, row.c, 0.6, false);
            outlined(g, row.text, L.right, y, row.c, 1, true);
        }
    }

    return { update: update, rect: rect, draw: draw };
}

if (typeof module !== "undefined") {
    module.exports = { create: create };
}
