/*
 duck_overlay.js  --  draws the duck shape, the applied gain on top of the scope

 WHAT   draw(g, o): over the track area (top y, height h, width w):
          - the shape as ONE thin line (#ffe040, 1 px; gain 1 = top of the area = upper 0 dB line, gain 0 = bottom = lower one)
            + hollow round point handles (r 3.5, 1 px ring; filled for the hot = hovered / dragged point)
          - the applied gain (scope buffer channel 8, 1-based) as a 1 px line in the same yellow at 35 % alpha, one
            value per pixel = minimum of the columns in that pixel; skipped when the whole channel is 0 (old device)
          - a bend handle (1 px ring, r 2.5, filled when hotH = its segment index) at the
            curve midpoint of every non-flat segment (bend by dragging it)
        readout(g, o, hover): small "gain NN %" label of the shape at the mouse x ("drag = bend" when o.bend).
        o = { w, vh (view height, handles stay inside), top, h, pts, applied, cols, hot, hotH, bend }  (applied = array of cols values or null)
 WHY    the shape is edited on top of the scope. Drawn every frame AFTER the waveform (never cached in
        tiles); one path per line keeps the paint cost small (< 1 ms for 420 px).
*/

"use strict";

// create(prims, model): overlay drawing bound to the shared helpers and the shape model
function create(prims, model) {
    // shapeY(o, gain): y pixel of a gain value
    function shapeY(o, gain) { return o.top + (1 - gain) * o.h; }

    // draw(g, o): shape line, applied gain, handles
    function draw(g, o) {
        var w = o.w, pts = o.pts, i, k, x;
        // applied gain (behind the shape line)
        if (o.applied && o.cols > 0) {
            var any = false;
            for (i = 0; i < o.cols; i++) if (o.applied[i] > 0) { any = true; break; }
            if (any) {
                g.set_source_rgba(1, 0.878, 0.25, 0.35);
                g.set_line_width(1);
                for (x = 0; x < w; x++) {
                    var c0 = Math.floor(x * o.cols / w), c1 = Math.max(c0 + 1, Math.floor((x + 1) * o.cols / w)), mn = 1;
                    for (k = c0; k < c1 && k < o.cols; k++) if (o.applied[k] < mn) mn = o.applied[k];
                    if (x === 0) g.move_to(x + 0.5, shapeY(o, mn)); else g.line_to(x + 0.5, shapeY(o, mn));
                }
                g.stroke();
            }
        }
        // shape line: each segment sampled every ~3 px (curves), one path
        g.set_source_rgba(1, 0.878, 0.25, 1);
        g.set_line_width(1);
        g.move_to(pts[0][0] * w, shapeY(o, pts[0][1]));
        for (i = 0; i < pts.length - 1; i++) {
            var xa = pts[i][0] * w, xb = pts[i + 1][0] * w, n = Math.max(1, Math.ceil((xb - xa) / 3));
            for (k = 1; k <= n; k++) {
                var xx = xa + (xb - xa) * k / n;
                g.line_to(xx, shapeY(o, model.evalAt(pts, xx / w)));
            }
        }
        g.stroke();
        // point handles: hollow circles (dark inside), filled yellow while hot
        g.set_line_width(1);
        for (i = 0; i < pts.length; i++) {
            var r = 3.5, hx = pts[i][0] * w, hy = shapeY(o, pts[i][1]);
            hx = Math.max(r, Math.min(w - r, hx)); hy = Math.max(r, Math.min(o.vh - r, hy));   // keep the circle inside the view
            g.move_to(hx + r, hy);
            g.arc(hx, hy, r, 0, 6.283185307179586);
            if (i === o.hot) g.set_source_rgba(1, 0.878, 0.25, 1); else g.set_source_rgba(0.078, 0.078, 0.078, 1);
            g.fill();
            g.move_to(hx + r, hy);
            g.arc(hx, hy, r, 0, 6.283185307179586);
            g.set_source_rgba(1, 0.878, 0.25, 1);
            g.stroke();
        }
        // bend handles (small rings): outline, filled when hot
        g.set_source_rgba(1, 0.878, 0.25, 0.75);
        for (i = 0; i < pts.length - 1; i++) {
            var mh = model.midHandle(pts, i);
            if (!mh) continue;
            var cx = Math.max(2.5, Math.min(w - 2.5, mh.x * w)), cy = Math.max(2.5, Math.min(o.vh - 2.5, shapeY(o, mh.y)));
            g.move_to(cx + 2.5, cy);
            g.arc(cx, cy, 2.5, 0, 6.283185307179586);
            if (i === o.hotH) g.fill(); else g.stroke();
        }
    }

    // readout(g, o, hover): "gain NN %" at the mouse x, kept inside the area
    function readout(g, o, hover) {
        var hx = Math.max(0, Math.min(o.w, hover.x));
        var txt = o.bend ? "drag = bend" : "gain " + Math.round(model.evalAt(o.pts, hx / o.w) * 100) + " %";
        var bx = hx + 10, by = Math.max(o.top + 12, Math.min(o.top + o.h - 4, hover.y - 6));
        if (bx + 62 > o.w) bx = hx - 72;
        g.set_source_rgba(0, 0, 0, 0.8);
        g.rectangle(Math.max(0, bx) - 2, by - 10, o.bend ? 66 : 54, 13);
        g.fill();
        prims.label(g, txt, Math.max(0, bx), by, 0.88, 0.88, 0.88, 1);
    }

    return { draw: draw, readout: readout };
}

if (typeof module !== "undefined") {
    module.exports = { create: create };
}
