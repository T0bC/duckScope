// clip_overlay_test.js - jsc test for js/scope/clip_overlay.js and the CLIP / TP rows of js/scope/meter.js
// What: threshold y mapping at Gain 0 / +12 dB, chip rectangle + hit test (+- 1 px), y -> dB inverse (clamp, rounding,
//       centre = -30), cut-off extraction from the pre-clip channels, nothing drawn without pre-clip data, meter rows.
// Why:  the overlay only runs inside Max; its geometry must match the dB grid (same amp) and the tab drag must be exact.
// Run:  jsc test/clip_overlay_test.js -- <project root>   (tools/run_tests.py does this). Prints "CLIP OVERLAY TEST OK".

var ROOT = arguments[0] || ".";
function assert(c, m) { if (!c) throw new Error("FAIL: " + m); }
function near(a, b, m) { assert(Math.abs(a - b) < 1e-6, m + ": " + a + " vs " + b); }
var module = { exports: {} };
(new Function("module", "exports", read(ROOT + "/js/scope/clip_overlay.js")))(module, module.exports);
var CO = module.exports.create();
var module2 = { exports: {} };
(new Function("module", "exports", read(ROOT + "/js/scope/meter.js")))(module2, module2.exports);

// recording context
function ctx() {
    var c = { cmds: [], text_measure: function (s) { return [String(s).length * 5, 10]; } };
    ["set_source_rgba", "set_line_width", "move_to", "line_to", "stroke", "fill", "rectangle", "select_font_face", "set_font_size", "show_text"].forEach(function (n) {
        c[n] = function () { c.cmds.push([n].concat(Array.prototype.slice.call(arguments))); };
    });
    return c;
}

// lane: h = 169, one lane: mid 84.5, amp = (84.5 - 2) * gain
function lane(gainDb) { var g = Math.pow(10, gainDb / 20); return { y: 0, h: 169, mid: 84.5, amp: 82.5 * g }; }

// threshold line y mapping
near(CO.thrPx(lane(0), -6), 82.5 * Math.pow(10, -6 / 20), "px at Gain 0");
near(CO.thrPx(lane(12), -6), 82.5 * Math.pow(10, 6 / 20), "px at Gain +12");
near(CO.thrPx(lane(0), 0), 82.5, "0 dB = the 0 dBFS line");

// chip geometry + hit test
var L0 = lane(0), r = CO.chipRect(L0, -6), yl = 84.5 - CO.thrPx(L0, -6);
near(r.y, yl - 6, "chip centred on the upper line"); assert(r.x === 0 && r.w === 30 && r.h === 12, "chip size");
assert(CO.hitChip(r, 15, yl), "hit centre"); assert(CO.hitChip(r, 31, yl), "hit +1 px right"); assert(!CO.hitChip(r, 32.5, yl), "miss right");
assert(CO.hitChip(r, 10, r.y - 1), "hit top edge +1"); assert(!CO.hitChip(r, 10, r.y - 2), "miss above");
var rg = CO.chipRect(lane(12), 0);   // line far outside the lane: chip clamped inside
assert(rg.y >= 0 && rg.y + rg.h <= 169, "chip clamped inside the lane");

// y -> dB
near(CO.yToDb(L0, yl), -6, "round trip -6");
near(CO.yToDb(lane(12), 84.5 - CO.thrPx(lane(12), -20)), -20, "round trip -20 at Gain +12");
near(CO.yToDb(L0, 0), 0, "above the 0 dB line clamps to 0");
near(CO.yToDb(L0, 84.5), -30, "centre = -30"); near(CO.yToDb(L0, 120), -30, "past the centre = -30");
near(CO.yToDb(L0, 84.5 - 82.5 * 0.0001), -30, "below -30 clamps");
var q = CO.yToDb(L0, 50); assert(Math.abs(q * 10 - Math.round(q * 10)) < 1e-9, "rounded to 0.1: " + q);
assert(CO.fmt(-8.44) === "-8.4" && CO.fmt(0) === "0.0" && CO.fmt(-0.01) === "0.0", "chip text");

// cut-off: w 4, cols 8 (2 columns per pixel)
var mins = [-0.5, -0.5, -0.2, -0.2, -0.5, -0.5, -0.5, -0.5], maxs = [0.5, 0.5, 0.2, 0.2, 0.5, 0.5, 0.5, 0.5];
var pMins = mins.slice(), pMaxs = maxs.slice();
pMaxs[2] = 0.8; pMins[5] = -0.9;                     // pixel 1 upper cut, pixel 2 lower cut
var g = ctx();
CO.cutOff(g, { w: 4, lane: L0, cols: 8, mins: mins, maxs: maxs, pMins: pMins, pMaxs: pMaxs });
var lines = g.cmds.filter(function (c) { return c[0] === "line_to"; });
assert(lines.length === 2 && g.cmds.filter(function (c) { return c[0] === "stroke"; }).length === 1, "two bars, one stroke");
var mv = g.cmds.filter(function (c) { return c[0] === "move_to"; });
near(mv[0][1], 1.5, "bar x of pixel 1"); near(mv[0][2], 84.5 - 0.8 * 82.5, "upper bar starts at the pre-clip max"); near(lines[0][2], 84.5 - 0.2 * 82.5, "... ends at the output max");
near(mv[1][1], 2.5, "bar x of pixel 2"); near(mv[1][2], 84.5 + 0.5 * 82.5, "lower bar starts at the output min"); near(lines[1][2], 84.5 + 0.9 * 82.5, "... ends at the pre-clip min");
g = ctx();
var zeros = [0, 0, 0, 0, 0, 0, 0, 0];
CO.cutOff(g, { w: 4, lane: L0, cols: 8, mins: mins, maxs: maxs, pMins: zeros, pMaxs: zeros });
assert(g.cmds.length === 0, "no pre-clip data (Delta / off): nothing drawn");
g = ctx();
CO.cutOff(g, { w: 4, lane: L0, cols: 8, mins: mins, maxs: maxs, pMins: mins, pMaxs: maxs });
assert(g.cmds.filter(function (c) { return c[0] === "stroke"; }).length === 0, "pre-clip equal to output: nothing stroked");

// threshold drawing: two dashed lines + chip; one line outside the lane is skipped
g = ctx(); CO.threshold(g, { w: 420, lane: L0, thrDb: -6, hot: false });
assert(g.cmds.filter(function (c) { return c[0] === "stroke"; }).length === 1 && g.cmds.some(function (c) { return c[0] === "show_text" && c[1] === "-6.0"; }), "threshold lines + chip text");
g = ctx(); CO.threshold(g, { w: 420, lane: lane(12), thrDb: 0, hot: true });
assert(g.cmds.filter(function (c) { return c[0] === "stroke"; }).length === 0, "both lines outside the view: no stroke");

// meter rows
var M = module2.exports.create(), G = ctx();
var meta = [0, 1, 1, 0, 120, -6.2, -14.8, -12.4, 3.26, -0.45];
M.update(meta, 1000000);
var rect3 = M.rect(G, 420, 169, 1, false), rect5 = M.rect(G, 420, 169, 1, true);
near(rect5.h, rect3.h * 5 / 3, "two more rows when Clip is on");
near(rect5.y + rect5.h, rect3.y + rect3.h, "last row stays in place");
G = ctx(); M.draw(G, 420, 169, 1, true);
var txt = G.cmds.filter(function (c) { return c[0] === "show_text"; }).map(function (c) { return c[1]; });
assert(txt.indexOf("CLIP") >= 0 && txt.indexOf("-3.3") >= 0 && txt.indexOf("TP") >= 0 && txt.indexOf("-0.5") >= 0, "CLIP / TP text: " + txt.join(","));
var M2 = module2.exports.create(); M2.update([0, 1, 1, 0, 120, -6, -14, -12, 0, -130], 1000000);
G = ctx(); M2.draw(G, 420, 169, 1, true);
txt = G.cmds.filter(function (c) { return c[0] === "show_text"; }).map(function (c) { return c[1]; });
assert(txt.indexOf("0.0") >= 0 && txt.indexOf("-inf") >= 0, "no reduction = 0.0, floor = -inf: " + txt.join(","));
G = ctx(); M2.draw(G, 420, 169, 1, false);
assert(G.cmds.filter(function (c) { return c[0] === "show_text"; }).length === 54, "Clip off: three rows only (9 draws per string)");
M2.update([0, 1, 1, 0, 120, -6, -14, -12], 2000000);   // meta without frames 8 / 9
assert(M2.rect(ctx(), 420, 169, 1, true).h === rect3.h, "short meta: no clip rows");

print("CLIP OVERLAY TEST OK");
