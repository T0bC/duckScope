/*
 duck_overlay.js  --  draws the duck shape, the applied gain and the trigger ticks on top of the scope

 WHAT   draw(g, o): over the track area (top y, height h, width w):
          - the shape as ONE line (#ffe040, 2 px; gain 1 = top of the area, gain 0 = bottom) + square handles
            (slightly larger for the hot = hovered / dragged point)
          - the applied gain (scope buffer channel 8, 1-based) as a line in the same yellow at 40 % alpha, one
            value per pixel = minimum of the columns in that pixel; skipped when the whole channel is 0 (old device)
          - trigger ticks (channel 3 flag) = short vertical marks at the top of the area
          - Phase 6 fix 2: a round mid-handle (r 3, yellow outline, filled when hotH = its segment index) at the
            curve midpoint of every non-flat segment (bend by dragging it)
        readout(g, o, hover): small "gain NN %" label of the shape at the mouse x ("drag = bend" when o.bend).
        o = { w, top, h, pts, applied, trig, cols, hot, hotH, bend }  (applied / trig = arrays of cols values or null)
 WHY    Phase 6: the shape is edited on top of the scope. Drawn every frame AFTER the waveform (never cached in
        tiles); one path per line keeps the paint cost small (< 1 ms for 420 px).
 PHASES 6 (fix 2: mid-handles)
*/

// create(prims, model): overlay drawing bound to the shared helpers and the shape model
function create(prims, model) {
    // shapeY(o, gain): y pixel of a gain value
    function shapeY(o, gain) { return o.top + (1 - gain) * o.h; }

    // draw(g, o): shape line, applied gain, trigger ticks, handles
    function draw(g, o) {
        var w = o.w, pts = o.pts, i, k, x;
        // applied gain (behind the shape line)
        if (o.applied && o.cols > 0) {
            var any = false;
            for (i = 0; i < o.cols; i++) if (o.applied[i] > 0) { any = true; break; }
            if (any) {
                g.set_source_rgba(1, 0.878, 0.25, 0.4);
                g.set_line_width(2);
                for (x = 0; x < w; x++) {
                    var c0 = Math.floor(x * o.cols / w), c1 = Math.max(c0 + 1, Math.floor((x + 1) * o.cols / w)), mn = 1;
                    for (k = c0; k < c1 && k < o.cols; k++) if (o.applied[k] < mn) mn = o.applied[k];
                    if (x === 0) g.move_to(x + 0.5, shapeY(o, mn)); else g.line_to(x + 0.5, shapeY(o, mn));
                }
                g.stroke();
            }
        }
        // trigger ticks
        if (o.trig && o.cols > 0) {
            g.set_source_rgba(1, 1, 1, 0.8);
            g.set_line_width(1);
            var ticks = 0;
            for (x = 0; x < w; x++) {
                var d0 = Math.floor(x * o.cols / w), d1 = Math.max(d0 + 1, Math.floor((x + 1) * o.cols / w));
                for (k = d0; k < d1 && k < o.cols; k++) if (o.trig[k] > 0.5) {
                    g.move_to(x + 0.5, o.top); g.line_to(x + 0.5, o.top + 8); ticks++;
                    break;
                }
            }
            if (ticks) g.stroke();
        }
        // shape line: each segment sampled every ~3 px (curves), one path
        g.set_source_rgba(1, 0.878, 0.25, 1);
        g.set_line_width(2);
        g.move_to(pts[0][0] * w, shapeY(o, pts[0][1]));
        for (i = 0; i < pts.length - 1; i++) {
            var xa = pts[i][0] * w, xb = pts[i + 1][0] * w, n = Math.max(1, Math.ceil((xb - xa) / 3));
            for (k = 1; k <= n; k++) {
                var xx = xa + (xb - xa) * k / n;
                g.line_to(xx, shapeY(o, model.evalAt(pts, xx / w)));
            }
        }
        g.stroke();
        // handles
        g.set_source_rgba(1, 0.878, 0.25, 1);
        for (i = 0; i < pts.length; i++) {
            var r = i === o.hot ? 4 : 3, hx = pts[i][0] * w, hy = shapeY(o, pts[i][1]);
            g.rectangle(hx - r, hy - r, 2 * r, 2 * r);
            g.fill();
        }
        // mid-handles (circles): outline, filled when hot
        g.set_line_width(1.5);
        for (i = 0; i < pts.length - 1; i++) {
            var mh = model.midHandle(pts, i);
            if (!mh) continue;
            g.move_to(mh.x * w + 3, shapeY(o, mh.y));
            g.arc(mh.x * w, shapeY(o, mh.y), 3, 0, 6.283185307179586);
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
