/*
 shape_model_test.js  --  pure unit test of js/shape/shape_model.js, run by tools/run_tests.py under jsc
 Usage: jsc test/shape_model_test.js -- <deviceRoot>
*/
var root = String(arguments[0]).replace(/\/?$/, "/");
var mod = { exports: {} };
(new Function("module", "exports", read(root + "js/shape/shape_model.js")))(mod, mod.exports);
var M = mod.exports, fails = [], nChecks = 0;
// check(c, msg): record a failure
function check(c, msg) { nChecks++; if (!c) fails.push(msg); }
// near(a, b): equal within 1e-9
function near(a, b) { return Math.abs(a - b) < 1e-9; }

var p = M.presets(1);
check(near(M.evalAt(p, 0), 0) && near(M.evalAt(p, 1), 1) && near(M.evalAt(p, 0.5), 1), "pump endpoints");
check(M.evalAt(p, 0.3) < 0.5, "pump rise is convex (slow start)");
var r = M.render(p, 1024);
check(r.length === 1024 && near(r[0], 0) && near(r[1023], 1), "render length / ends");
check(near(M.evalAt(M.presets(6), 0), 0.4), "soft");
check(M.snapX(0.30) === 0.3125 && M.snapX(0.5, 4) === 0.5, "snap");
var q = M.presets(1);
check(M.addPoint(q, 0.3, 0.5) === 1 && q.length === 4, "addPoint");
check(M.addPoint(q, 0.3, 0.9) === -1, "addPoint duplicate x");
M.movePoint(q, 1, 0.9, 0.2);
check(q[1][0] < 0.5 && near(q[1][1], 0.2), "movePoint clamps between neighbours");
M.movePoint(q, 0, 0.5, 0.7);
check(q[0][0] === 0 && near(q[0][1], 0.7), "first point y only");
M.setCurve(q, 1, 5);
check(q[1][2] === 1, "curve clamp");
check(M.hitPoint(q, q[1][0] * 100, (1 - q[1][1]) * 50, 100, 50, 4) === 1, "hitPoint");
check(M.hitSegment(q, 80, 0, 100, 50, 3) === 2, "hitSegment");
check(!M.deletePoint(q, 0) && !M.deletePoint(q, q.length - 1) && M.deletePoint(q, 1) && q.length === 3, "deletePoint");
var f = M.serialize(M.presets(0)), b = M.parse(f);
check(f.length === 18 && b && JSON.stringify(M.serialize(b)) === JSON.stringify(f), "serialize / parse round trip");
check(M.parse([0, 0, 0, 1, 1]) === null && M.parse([0, 0, 0]) === null && M.parse([0, 0, 0, NaN, 1, 0]) === null && M.parse(null) === null, "parse rejects malformed");
var u = M.parse([1, 1, 0, 0.5, 0.2, 0.3, 0.2, 0, 0]);
check(u && u[0][0] === 0 && u[2][0] === 1 && u.length === 3, "parse sorts and pins the ends");
// symmetric curve, solveCurve, handles
check(near(M.curveFrac(0, 0.3), 0.3) && near(M.curveFrac(1, 0.5), 1 / 130) && near(M.curveFrac(-1, 0.5), 129 / 130), "curve midpoint range");
[-1, -0.5, 0, 0.7, 1].forEach(function (c) {
    check(near(M.curveFrac(c, 0), 0) && near(M.curveFrac(c, 1), 1), "curve endpoints " + c);
    check(near(M.curveFrac(c, 0.3) + M.curveFrac(-c, 0.7), 1), "curve symmetry " + c);
    check(near(M.solveCurve(M.curveFrac(c, 0.5)), c), "solve round trip " + c);
});
check(near(M.solveCurve(0), 1) && near(M.solveCurve(1), -1) && near(M.solveCurve(0.5), 0), "solve clamps");
var hp = [[0, 0, 0], [0.5, 0, 0], [1, 1, -0.48]];
check(M.midHandle(hp, 0) === null && M.midHandle(hp, 2) === null, "flat segment has no handle");
check(near(M.midHandle(hp, 1).x, 0.75) && near(M.midHandle(hp, 1).y, M.evalAt(hp, 0.75)), "handle at curve midpoint");
check(M.hitHandle(hp, 75, (1 - M.midHandle(hp, 1).y) * 50, 100, 50, 4) === 1 && M.hitHandle(hp, 25, 50, 100, 50, 4) === -1, "hitHandle");
check(near(M.presets(0)[1][2], 0.712) && near(M.presets(6)[0][2], -0.147), "preset curves");
// factory presets
var PN = M.presetNames();
check(PN.length === 8 && PN[0] === "Step" && PN[7] === "Gate 1/4", "8 preset names");
for (var pi = 0; pi < 8; pi++) {
    var pp = M.presets(pi), ok = pp.length >= 2 && pp[0][0] === 0 && pp[pp.length - 1][0] === 1;
    for (var q = 0; q < pp.length; q++) {
        ok = ok && pp[q][1] >= 0 && pp[q][1] <= 1 && pp[q][2] >= -1 && pp[q][2] <= 1 && (q === 0 || pp[q][0] > pp[q - 1][0]);
    }
    check(ok && M.parse(M.serialize(pp)) !== null, "preset " + pi + " " + PN[pi] + " valid");
}
var E = M.evalAt;
check(near(E(M.presets(0), 0.2), 0) && near(E(M.presets(0), 0.6), 0.875) && near(E(M.presets(0), 0.9), 1), "step keypoints");
check(E(M.presets(1), 0.25) < 0.1 && near(E(M.presets(1), 0.5), 1), "pump keypoints");
check(near(E(M.presets(2), 0.3), 0) && near(E(M.presets(2), 0.6), 1), "late snap keypoints");
check(near(E(M.presets(3), 0.25), 0.774), "kick tight keypoint");
check(near(E(M.presets(4), 0.01), 0) && E(M.presets(4), 0.1) > 0.8, "dip keypoints");
check(E(M.presets(5), 0.05) > 0.9 && near(E(M.presets(5), 0.25), 1), "click keypoints");
var g4 = M.presets(7);
check(near(M.evalAt(g4, 0.1), 1) && near(M.evalAt(g4, 0.4), 0) && near(M.evalAt(g4, 0.6), 1) && near(M.evalAt(g4, 0.9), 0), "gate 1/4 pattern");
if (fails.length) { print("SHAPE MODEL TEST FAILED: " + fails.join("; ")); quit(1); }
print("SHAPE MODEL TEST OK (" + nChecks + " checks)");
