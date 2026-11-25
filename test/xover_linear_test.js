// xover_linear_test.js - jsc test for xover_linear.js
// What: checks the Linear-crossover mask (maskValues) against values computed once with tools/linear_model.py
//       (make_mask(fc, 2/3, 4096, sr)[:2048]) for fc 40 / 160 / 500 at 44.1 / 48 kHz (bins around the transition + far bins,
//       tolerance 1e-9), the latency choice for slope 0..3, and the message flow (buf / sr / xover -> Buffer write, slope -> mute).
// Why:  the js only runs inside Max; the mask formula must equal the offline model and the latency switch must be right.
// Run:  jsc test/xover_linear_test.js -- <project root>   (tools/run_tests.py does this). Prints "XOVER LINEAR TEST OK".

var DEBUG_ON = true;
var autowatch, inlets, outlets;   // Max js object properties (strict mode needs them to exist)
var ROOT = arguments[0] || ".";
var outs = [], written = null, latSet = [], logs = [];
function outlet() { outs.push(Array.prototype.slice.call(arguments)); }
function post(s) { logs.push(s); }
function Buffer(name) { this.poke = function (ch, f, v) { written = { name: name, ch: ch, f: f, v: v }; }; }
this.patcher = { setattr: function (k, v) { latSet.push([k, v]); } };
load(ROOT + "/xover_linear.js");

function assert(c, m) { if (!c) throw new Error("FAIL: " + m); }
var EXPECT = {"44100_40": [[0, "1.0"], [1, "1.0"], [2, "1.0"], [3, "0.8767945071395999"], [4, "0.3547045092745318"], [6, "0.0"], [7, "0.0"], [8, "0.0"], [12, "0.0"], [100, "0.0"], [500, "0.0"], [2047, "0.0"]], "44100_160": [[0, "1.0"], [1, "1.0"], [10, "1.0"], [11, "1.0"], [12, "0.9965732296432486"], [15, "0.4683220831723368"], [19, "0.0"], [20, "0.0"], [21, "0.0"], [25, "0.0"], [100, "0.0"], [500, "0.0"], [2047, "0.0"]], "44100_500": [[0, "1.0"], [1, "1.0"], [35, "1.0"], [36, "1.0"], [37, "0.9998324716494985"], [48, "0.38862421205848696"], [59, "0.0"], [60, "0.0"], [61, "0.0"], [65, "0.0"], [100, "0.0"], [500, "0.0"], [2047, "0.0"]], "48000_40": [[0, "1.0"], [1, "1.0"], [2, "1.0"], [3, "0.7288857199128551"], [4, "0.22420863051052958"], [6, "0.0"], [7, "0.0"], [8, "0.0"], [12, "0.0"], [100, "0.0"], [500, "0.0"], [2047, "0.0"]], "48000_160": [[0, "1.0"], [1, "1.0"], [9, "1.0"], [10, "1.0"], [11, "0.9974159713925845"], [14, "0.41518011329110843"], [18, "0.0"], [19, "0.0"], [20, "0.0"], [24, "0.0"], [100, "0.0"], [500, "0.0"], [2047, "0.0"]], "48000_500": [[0, "1.0"], [1, "1.0"], [32, "1.0"], [33, "1.0"], [34, "0.9998159055040481"], [44, "0.3961601420403123"], [54, "0.0"], [55, "0.0"], [56, "0.0"], [60, "0.0"], [100, "0.0"], [500, "0.0"], [2047, "0.0"]]};

var n = 0;
for (var key in EXPECT) {
    var p = key.split("_"), sr0 = Number(p[0]), fc0 = Number(p[1]);
    var m = maskValues(fc0, sr0);
    assert(m.length === 2048, "mask length");
    for (var i = 0; i < EXPECT[key].length; i++) {
        var bin = EXPECT[key][i][0], exp = Number(EXPECT[key][i][1]);
        assert(Math.abs(m[bin] - exp) < 1e-9, key + " bin " + bin + ": " + m[bin] + " vs " + exp);
        n++;
    }
}
for (var s = 0; s < 4; s++) assert(latencyFor(s) === (s === 3 ? 3328 : 256), "latency for slope " + s);
// message flow
buf("u123-xmask"); sr(48000); assert(written === null, "no write before xover");
xover(160);
assert(written && written.name === "u123-xmask" && written.ch === 1 && written.v.length === 2048, "mask written");
assert(outs[0][1] === "set" && outs[0][2] === "u123-xmask", "set forwarded");
written = null; xover(160); assert(written === null, "no recompute for unchanged fc / sr");
xover(1000); assert(Math.abs(written.v[0] - 1) < 1e-12, "clamped fc rewrites");
slope(1); assert(latSet[0][1] === 256 && outs[outs.length - 1][2] === 1, "slope 1: latency 256, mute 1");
slope(2); assert(latSet.length === 1, "no change, no setattr");
xoSlope(3); assert(latSet[1][1] === 3328 && outs[outs.length - 1][1] === "mute" && outs[outs.length - 1][2] === 0, "Linear: 3328, mute 0");
assert(logs[logs.length - 1] === "duckScope: latency 3328 (Linear on)\n", "console line");
slope(0); assert(latSet[2][1] === 256, "back to 256");
print("XOVER LINEAR TEST OK (" + n + " mask samples)");
