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
        Zoom: optional o.zoomed (true while zoomed) with o.vx0 / o.zx (first visible x of the window, 0..1, and the horizontal zoom factor; default 0 / 1)
        map a shape x to the screen: (x - vx0) * zx * w; top / h are then the zoomed shape area in screen px. Zoomed,
        handles outside the view are skipped instead of clamped to its edge. o.c0 / o.span = visible columns of `applied`.
 WHY    the shape is edited on top of the scope. Drawn every frame AFTER the waveform (never cached in
        tiles); one path per line keeps the paint cost small (< 1 ms for 420 px).
*/

"use strict";

// create(prims, model): overlay drawing bound to the shared helpers and the shape model
function create(prims, model) {
    // shapeY(o, gain): y pixel of a gain value
    function shapeY(o, gain) { return o.top + (1 - gain) * o.h; }

    // shapeX(o, x): screen x pixel of a shape x (0..1 of the window)
    function shapeX(o, x) { return ((x - (o.vx0 || 0)) * (o.zx || 1)) * o.w; }

    // windowX(o, sx): shape x (0..1 of the window) at a screen x pixel (inverse of shapeX)
    function windowX(o, sx) { return (o.vx0 || 0) + sx / (o.w * (o.zx || 1)); }

    // draw(g, o): shape line, applied gain, handles
    function draw(g, o) {
        var w = o.w, pts = o.pts, i, k, x, zoomed = !!o.zoomed;
        // applied gain (behind the shape line)
        if (o.applied && o.cols > 0) {
            var any = false;
            for (i = 0; i < o.cols; i++) if (o.applied[i] > 0) { any = true; break; }
            if (any) {
                g.set_source_rgba(1, 0.878, 0.25, 0.35);
                g.set_line_width(1);
                var cOff = o.c0 || 0, cSpan = o.span || o.cols;
                for (x = 0; x < w; x++) {
                    var c0 = Math.min(o.cols - 1, Math.floor(cOff + x * cSpan / w)), c1 = Math.max(c0 + 1, Math.floor(cOff + (x + 1) * cSpan / w)), mn = 1;
                    for (k = c0; k < c1 && k < o.cols; k++) if (o.applied[k] < mn) mn = o.applied[k];
                    if (x === 0) g.move_to(x + 0.5, shapeY(o, mn)); else g.line_to(x + 0.5, shapeY(o, mn));
                }
                g.stroke();
            }
        }
        // shape line: each segment sampled every ~3 px (curves), one path
        g.set_source_rgba(1, 0.878, 0.25, 1);
        g.set_line_width(1);
        g.move_to(shapeX(o, pts[0][0]), shapeY(o, pts[0][1]));
        for (i = 0; i < pts.length - 1; i++) {
            var xa = shapeX(o, pts[i][0]), xb = shapeX(o, pts[i + 1][0]), n = Math.max(1, Math.ceil((xb - xa) / 3));
            for (k = 1; k <= n; k++) {
                var xx = xa + (xb - xa) * k / n;
                g.line_to(xx, shapeY(o, model.evalAt(pts, zoomed ? windowX(o, xx) : xx / w)));
            }
        }
        g.stroke();
        // point handles: hollow circles (dark inside), filled yellow while hot
        g.set_line_width(1);
        for (i = 0; i < pts.length; i++) {
            var r = 3.5, hx = shapeX(o, pts[i][0]), hy = shapeY(o, pts[i][1]);
            if (zoomed && (hx < -r || hx > w + r || hy < -r || hy > o.vh + r)) continue;   // zoomed: off-view points are not drawn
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
            var mx = shapeX(o, mh.x), my = shapeY(o, mh.y);
            if (zoomed && (mx < -2.5 || mx > w + 2.5 || my < -2.5 || my > o.vh + 2.5)) continue;
            var cx = Math.max(2.5, Math.min(w - 2.5, mx)), cy = Math.max(2.5, Math.min(o.vh - 2.5, my));
            g.move_to(cx + 2.5, cy);
            g.arc(cx, cy, 2.5, 0, 6.283185307179586);
            if (i === o.hotH) g.fill(); else g.stroke();
        }
    }

    // readout(g, o, hover): "gain NN %" at the mouse x, kept inside the area; returns its rectangle {x, y, w, h}
    function readout(g, o, hover) {
        var hx = Math.max(0, Math.min(o.w, hover.x));
        var txt = o.bend ? "drag = bend" : "gain " + Math.round(model.evalAt(o.pts, windowX(o, hx)) * 100) + " %";
        var bx = hx + 10, by = Math.max(o.top + 12, Math.min(o.top + o.h - 4, hover.y - 6));
        if (bx + 62 > o.w) bx = hx - 72;
        g.set_source_rgba(0, 0, 0, 0.8);
        g.rectangle(Math.max(0, bx) - 2, by - 10, o.bend ? 66 : 54, 13);
        g.fill();
        prims.label(g, txt, Math.max(0, bx), by, 0.88, 0.88, 0.88, 1);
        return { x: Math.max(0, bx) - 2, y: by - 10, w: o.bend ? 66 : 54, h: 13 };
    }

    return { draw: draw, readout: readout };
}

if (typeof module !== "undefined") {
    module.exports = { create: create };
}
