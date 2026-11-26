/*
 shape_model.js  --  pure model of the duck shape (a gain curve over the scope window)

 WHAT   The shape is a list of points [x, y, curve]: x = position in the window 0..1, y = gain 0..1,
        curve = -1..1 (0 = straight) bend of the segment that STARTS at this point. The segment from p0 to p1
        is y = y0 + (y1 - y0) * f(t), t = (x - x0) / (x1 - x0). Symmetric bend with k = 129^|curve| - 1:
        curve >= 0: f = t / (1 + k (1 - t)) (slow start, steep end); curve < 0: f = 1 - (1 - t) / (1 + k t) (fast
        first, then flattens). Midpoint f(0.5) = 1/130 (curve 1) .. 129/130 (curve -1), curve 0 = straight. The first point always has x = 0,
        the last x = 1; the list stays sorted by x.
        Functions: evalAt, render (n samples for the shape buffer), presets, snapX, hitPoint, hitSegment,
        addPoint, movePoint, setCurve, deletePoint, serialize, parse (flat triples <-> points),
        curveFrac (bend curve value at t), solveCurve (curve for a target midpoint fraction), midHandle, hitHandle.
 WHY    The duck shape is drawn on top of the scope and gen~ reads the rendered buffer (1024 frames). The
        editing logic is kept free of Max globals so it runs under the jsc regression tests.
        Editing functions change the array they are given (and return a result); the caller owns the array.
 PRESETS (menu order) 0 Step (silent to 0.444, snaps to 0.875 at 1/2, steps to 1 at 3/4); 1 Pump (slow then steep rise to 1 at 1/2);
         2 Late Snap (silent to 0.405, snaps to 1 at 1/2); 3 Kick Tight (to 0.774 at 1/4, full at 1/2);
         4 Dip (short gap, fast recovery, full at 1/2); 5 Click (instant dip, full by 1/4); 6 Soft (starts at 0.4, full at 1/2);
         7 Gate 1/4 (1 0 1 0 in quarters, steps 0.01 wide)
*/

"use strict";

var MIN_DX = 0.002;      // minimum x distance between two points

// clamp(v, lo, hi): limit v to lo..hi
function clamp(v, lo, hi) { return v < lo ? lo : (v > hi ? hi : v); }

// segEval(p0, p1, x): gain of the segment p0 -> p1 at x (x between p0[0] and p1[0])
function segEval(p0, p1, x) {
    var dx = p1[0] - p0[0];
    var t = dx > 0 ? clamp((x - p0[0]) / dx, 0, 1) : 1;
    return p0[1] + (p1[1] - p0[1]) * curveFrac(p0[2], t);
}

var BEND_K = 129;        // bend strength base: segment steepness k = BEND_K^|curve| - 1 (curve 1 -> k = 128)

// curveFrac(c, t): bend function 0..1 -> 0..1 of curve c (see header): c >= 0 t / (1 + k (1 - t)), c < 0 1 - (1 - t) / (1 + k t)
function curveFrac(c, t) {
    var k = Math.pow(BEND_K, Math.abs(c)) - 1;
    return c >= 0 ? t / (1 + k * (1 - t)) : 1 - (1 - t) / (1 + k * t);
}

// solveCurve(f): curve value whose midpoint fraction curveFrac(c, 0.5) equals f (f clamped to the reachable
// 1/130..129/130; result -1..1)
function solveCurve(f) {
    f = clamp(f, 1 / (BEND_K + 1), BEND_K / (BEND_K + 1));
    if (f === 0.5) return 0;
    if (f > 0.5) return -solveCurve(1 - f);
    return clamp(Math.log(1 / f - 1) / Math.log(BEND_K), 0, 1);
}

// midHandle(points, i): {x, y} (model units) of the bend handle of segment i, or null when the segment is flat
// (|dy| < 0.01) or i is out of range
function midHandle(points, i) {
    if (i < 0 || i >= points.length - 1) return null;
    var p0 = points[i], p1 = points[i + 1];
    if (Math.abs(p1[1] - p0[1]) < 0.01) return null;
    return { x: (p0[0] + p1[0]) / 2, y: segEval(p0, p1, (p0[0] + p1[0]) / 2) };
}

// hitHandle(points, px, py, w, h, radiusPx): index of the segment whose mid-handle is nearest to the pixel within
// radiusPx, else -1 (w, h = shape area in pixels)
function hitHandle(points, px, py, w, h, radiusPx) {
    var best = -1, bd = radiusPx * radiusPx;
    for (var i = 0; i < points.length - 1; i++) {
        var m = midHandle(points, i);
        if (!m) continue;
        var dx = m.x * w - px, dy = (1 - m.y) * h - py, d = dx * dx + dy * dy;
        if (d <= bd) { bd = d; best = i; }
    }
    return best;
}

// evalAt(points, x): gain of the shape at x (0..1)
function evalAt(points, x) {
    x = clamp(x, 0, 1);
    for (var i = 0; i < points.length - 1; i++) {
        if (x <= points[i + 1][0]) return segEval(points[i], points[i + 1], x);
    }
    return points[points.length - 1][1];
}

// render(points, n): n samples, sample i at x = i / (n - 1) (single pass over the segments)
function render(points, n) {
    var out = new Array(n), seg = 0;
    for (var i = 0; i < n; i++) {
        var x = n > 1 ? i / (n - 1) : 0;
        while (seg < points.length - 2 && x > points[seg + 1][0]) seg++;
        out[i] = segEval(points[seg], points[seg + 1], x);
    }
    return out;
}

// PRESET_NAMES: factory preset names in menu order
var PRESET_NAMES = ["Step", "Pump", "Late Snap", "Kick Tight", "Dip", "Click", "Soft", "Gate 1/4"];

// presetNames(): copy of the factory preset names (index = preset number)
function presetNames() { return PRESET_NAMES.slice(); }

// presets(i): a fresh point list of factory preset i (0..7, see header; anything else = Step)
function presets(i) {
    if (i === 1) return [[0, 0, 0.654], [0.5, 1, 0], [1, 1, 0]];
    if (i === 2) return [[0, 0, 0], [0.405, 0, 0.503], [0.5, 1, 0], [1, 1, 0]];
    if (i === 3) return [[0, 0, 0.673], [0.25, 0.774, -0.603], [0.5, 1, 0], [1, 1, 0]];
    if (i === 4) return [[0, 0, 0], [0.028, 0, -0.735], [0.5, 1, 0], [1, 1, 0]];
    if (i === 5) return [[0, 0, -1], [0.25, 1, 0], [1, 1, 0]];
    if (i === 6) return [[0, 0.4, -0.147], [0.5, 1, 0], [1, 1, 0]];
    if (i === 7) return [[0, 1, 0], [0.25, 1, 0], [0.26, 0, 0], [0.5, 0, 0], [0.51, 1, 0], [0.75, 1, 0], [0.76, 0, 0], [1, 0, 0]];
    return [[0, 0, 0], [0.444, 0, 0.712], [0.5, 0.875, 0], [0.71, 0.875, 0.493], [0.75, 1, 0], [1, 1, 0]];
}

// snapX(x, divisions): x rounded to the nearest 1 / divisions (default 16)
function snapX(x, divisions) {
    var d = divisions || 16;
    return Math.round(x * d) / d;
}

// hitPoint(points, px, py, w, h, radiusPx): index of the point nearest to the pixel (px, py) within radiusPx, else -1.
// w, h = size of the shape area in pixels (y = 0 at the top = gain 1).
function hitPoint(points, px, py, w, h, radiusPx) {
    var best = -1, bd = radiusPx * radiusPx;
    for (var i = 0; i < points.length; i++) {
        var dx = points[i][0] * w - px, dy = (1 - points[i][1]) * h - py, d = dx * dx + dy * dy;
        if (d <= bd) { bd = d; best = i; }
    }
    return best;
}

// hitSegment(points, px, py, w, h, tolPx): index i of the segment i -> i+1 whose line passes within tolPx
// (vertical distance) of the pixel, else -1
function hitSegment(points, px, py, w, h, tolPx) {
    var x = clamp(px / w, 0, 1);
    for (var i = 0; i < points.length - 1; i++) {
        if (x >= points[i][0] && x <= points[i + 1][0]) {
            var ly = (1 - segEval(points[i], points[i + 1], x)) * h;
            return Math.abs(ly - py) <= tolPx ? i : -1;
        }
    }
    return -1;
}

// addPoint(points, x, y): insert a point (curve 0) keeping the order; returns its index, or -1 if x is within
// MIN_DX of an existing point (or outside 0..1)
function addPoint(points, x, y) {
    x = clamp(x, 0, 1); y = clamp(y, 0, 1);
    for (var i = 0; i < points.length; i++) if (Math.abs(points[i][0] - x) < MIN_DX) return -1;
    var at = 0;
    while (at < points.length && points[at][0] < x) at++;
    points.splice(at, 0, [x, y, 0]);
    return at;
}

// movePoint(points, i, x, y): first / last point: y only; others: x clamped between the neighbours. Returns the index.
function movePoint(points, i, x, y) {
    points[i][1] = clamp(y, 0, 1);
    if (i > 0 && i < points.length - 1) {
        points[i][0] = clamp(x, points[i - 1][0] + MIN_DX, points[i + 1][0] - MIN_DX);
    }
    return i;
}

// setCurve(points, i, c): bend of the segment starting at point i (not the last point), clamped to -1..1
function setCurve(points, i, c) {
    if (i >= 0 && i < points.length - 1) points[i][2] = clamp(c, -1, 1);
}

// deletePoint(points, i): remove a point unless it is the first / last; returns true if removed
function deletePoint(points, i) {
    if (i <= 0 || i >= points.length - 1) return false;
    points.splice(i, 1);
    return true;
}

// serialize(points): flat list x0, y0, c0, x1, ... (rounded to 4 decimals)
function serialize(points) {
    var out = [];
    for (var i = 0; i < points.length; i++) {
        for (var k = 0; k < 3; k++) out.push(Math.round(points[i][k] * 10000) / 10000);
    }
    return out;
}

// parse(flat): points from a flat triple list, or null if malformed (not a multiple of 3, fewer than 2 points,
// NaN / non-numbers). Values are clamped, the list sorted by x, near-duplicate x dropped, first x = 0, last x = 1.
function parse(flat) {
    if (!flat || typeof flat.length !== "number" || flat.length < 6 || flat.length % 3 !== 0) return null;
    var pts = [], i;
    for (i = 0; i < flat.length; i += 3) {
        var x = Number(flat[i]), y = Number(flat[i + 1]), c = Number(flat[i + 2]);
        if (typeof flat[i] === "string" || typeof flat[i + 1] === "string" || typeof flat[i + 2] === "string") return null;
        if (!isFinite(x) || !isFinite(y) || !isFinite(c)) return null;
        pts.push([clamp(x, 0, 1), clamp(y, 0, 1), clamp(c, -1, 1)]);
    }
    pts.sort(function (a, b) { return a[0] - b[0]; });
    var out = [pts[0]];
    for (i = 1; i < pts.length; i++) if (pts[i][0] - out[out.length - 1][0] >= MIN_DX) out.push(pts[i]);
    if (out.length < 2) return null;
    out[0][0] = 0;
    out[out.length - 1][0] = 1;
    return out;
}

if (typeof module !== "undefined") {
    module.exports = {
        evalAt: evalAt, render: render, presets: presets, presetNames: presetNames, snapX: snapX, hitPoint: hitPoint, hitSegment: hitSegment,
        addPoint: addPoint, movePoint: movePoint, setCurve: setCurve, deletePoint: deletePoint,
        serialize: serialize, parse: parse, curveFrac: curveFrac, solveCurve: solveCurve, midHandle: midHandle, hitHandle: hitHandle, MIN_DX: MIN_DX
    };
}
