/*
 zoom.js  --  zoom view of the scope: view stack, screen <-> full-view mapping, lane geometry mapping

 WHAT   A zoom view is a rectangle of the full picture in canvas-relative coordinates {x0, x1, y0, y1} (0..1 of the
        canvas width / height). create() returns a stack of such views (nested zooms): push() adds the rectangle the
        user dragged (given in screen pixels of the CURRENT view), pop() goes one level back, reset() back to the full
        picture. The same object converts between the two spaces:
          screen px  <->  full-view px      mapX / unmapX (w), mapY / unmapY (h)
          columns                           cols(n) = first visible buffer column + visible span, for n columns
          lanes                             mapGeo(geo, h) = lane geometry (y, h, mid, half, amp) in screen px
        zx() / zy() are the zoom factors (1 = full view). label() is the corner text.
 WHY    The picture is zoomed in DATA space, not by scaling a bitmap: the drawing code asks this object where a
        column / level lands on screen, so text and line widths stay unscaled. The view is stored relative to the
        canvas, so resizing the Big View or changing the Window keeps the zoom.
 LIMITS Horizontal zoom at most MAX_ZX (16x = 128 of 2048 columns visible), vertical at most MAX_ZY (64x). A rectangle
        smaller than that is enlarged around its centre; every view stays inside the canvas. At most MAX_DEPTH levels
        (the oldest one is dropped).
 STATE  View-only: nothing is saved, every scope_view.js instance (device scope, Big View) creates its own.
*/

"use strict";

var MAX_ZX = 16;             // horizontal zoom limit (min visible span = 1 / 16 of the columns)
var MAX_ZY = 64;             // vertical zoom limit
var MAX_DEPTH = 12;          // nested zoom levels kept

// clamp01(v): v limited to 0..1
function clamp01(v) { return v < 0 ? 0 : (v > 1 ? 1 : v); }

// fit(a, b, minSpan): the interval [a, b] (inside 0..1) widened to at least minSpan around its centre and shifted
// back inside 0..1; returns [lo, hi]
function fit(a, b, minSpan) {
    if (b - a < minSpan) {
        var c = (a + b) / 2;
        a = c - minSpan / 2; b = c + minSpan / 2;
    }
    if (a < 0) { b -= a; a = 0; }
    if (b > 1) { a -= (b - 1); b = 1; }
    return [Math.max(0, a), Math.min(1, b)];
}

// create(): new zoom state (empty stack = full view)
function create() {
    var FULL = { x0: 0, x1: 1, y0: 0, y1: 1 };
    var Z = { stack: [] };

    // view(): the current view {x0, x1, y0, y1} (the full view when the stack is empty)
    Z.view = function () { return Z.stack.length ? Z.stack[Z.stack.length - 1] : FULL; };

    // active(): true while zoomed in
    Z.active = function () { return Z.stack.length > 0; };

    // depth(): number of nested levels
    Z.depth = function () { return Z.stack.length; };

    // zx() / zy(): horizontal / vertical zoom factor of the current view (1 = full)
    Z.zx = function () { var v = Z.view(); return 1 / (v.x1 - v.x0); };
    Z.zy = function () { var v = Z.view(); return 1 / (v.y1 - v.y0); };

    // mapX(x, w): full-view x px -> screen x px (w = canvas width)
    Z.mapX = function (x, w) { var v = Z.view(); return (x - v.x0 * w) / (v.x1 - v.x0); };

    // unmapX(sx, w): screen x px -> full-view x px
    Z.unmapX = function (sx, w) { var v = Z.view(); return v.x0 * w + sx * (v.x1 - v.x0); };

    // mapY(y, h) / unmapY(sy, h): the same for y (h = canvas height)
    Z.mapY = function (y, h) { var v = Z.view(); return (y - v.y0 * h) / (v.y1 - v.y0); };
    Z.unmapY = function (sy, h) { var v = Z.view(); return v.y0 * h + sy * (v.y1 - v.y0); };

    // cols(n): visible buffer columns {c0, span} for a buffer of n columns (screen x px -> column c0 + x * span / w)
    Z.cols = function (n) { var v = Z.view(); return { c0: v.x0 * n, span: (v.x1 - v.x0) * n }; };

    // push(rx0, ry0, rx1, ry1, w, h): zoom into the screen-pixel rectangle (any corner order, clamped to the
    // canvas w x h) of the current view. Returns true when the stack changed.
    Z.push = function (rx0, ry0, rx1, ry1, w, h) {
        if (!(w > 0) || !(h > 0)) return false;
        var cur = Z.view();
        var fx0 = clamp01(Math.min(rx0, rx1) / w), fx1 = clamp01(Math.max(rx0, rx1) / w);
        var fy0 = clamp01(Math.min(ry0, ry1) / h), fy1 = clamp01(Math.max(ry0, ry1) / h);
        if (!(fx1 > fx0) || !(fy1 > fy0)) return false;
        var sx = cur.x1 - cur.x0, sy = cur.y1 - cur.y0;
        var X = fit(cur.x0 + fx0 * sx, cur.x0 + fx1 * sx, 1 / MAX_ZX);
        var Y = fit(cur.y0 + fy0 * sy, cur.y0 + fy1 * sy, 1 / MAX_ZY);
        if (Math.abs(X[0] - cur.x0) < 1e-9 && Math.abs(X[1] - cur.x1) < 1e-9 &&
            Math.abs(Y[0] - cur.y0) < 1e-9 && Math.abs(Y[1] - cur.y1) < 1e-9) return false;
        Z.stack.push({ x0: X[0], x1: X[1], y0: Y[0], y1: Y[1] });
        if (Z.stack.length > MAX_DEPTH) Z.stack.shift();
        return true;
    };

    // pop(): one level back; returns true when there was one
    Z.pop = function () { return Z.stack.pop() !== undefined; };

    // reset(): back to the full view; returns true when it was zoomed
    Z.reset = function () {
        var was = Z.stack.length > 0;
        Z.stack = [];
        return was;
    };

    // mapGeo(geo, h): lane geometry (lanes.js layout) in screen px. The full view returns geo itself. Lanes keep their
    // order; amp scales with the vertical zoom, so the dB grid, the waveform and the thresholds follow.
    Z.mapGeo = function (geo, h) {
        if (!Z.stack.length) return geo;
        var zy = Z.zy(), out = [];
        for (var i = 0; i < geo.length; i++) {
            var g = geo[i];
            out.push({ src: g.src, y: Z.mapY(g.y, h), h: g.h * zy, mid: Z.mapY(g.mid, h), half: g.half * zy, amp: g.amp * zy });
        }
        return out;
    };

    // label(): corner text "4.0x / 2.0x - Opt/Alt-click = back" (horizontal / vertical factor), "" at the full view
    Z.label = function () {
        if (!Z.stack.length) return "";
        return Z.zx().toFixed(1) + "x / " + Z.zy().toFixed(1) + "x - Opt/Alt-click = back";
    };

    return Z;
}

if (typeof module !== "undefined") {
    module.exports = { create: create, MAX_ZX: MAX_ZX, MAX_ZY: MAX_ZY, MAX_DEPTH: MAX_DEPTH };
}
