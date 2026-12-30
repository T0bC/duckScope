// xover_linear_test.js - jsc test for xover_linear.js
// What: checks the Linear-crossover mask (maskValues) against values computed once with tools/linear_model.py
//       (make_mask(fc, 2/3, 4096, sr)[:2048]) for fc 40 / 160 / 500 at 44.1 / 48 kHz (bins around the transition + far bins,
//       tolerance 1e-9) and the message flow (buf / sr / xover -> Buffer write; slope / vecSize / ready -> mute + latency).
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
// message flow: mask
buf("u123-xmask"); sr(48000); assert(written === null, "no write before xover");
xover(160);
assert(written && written.name === "u123-xmask" && written.ch === 1 && written.v.length === 2048, "mask written");
assert(outs[0][1] === "set" && outs[0][2] === "u123-xmask", "set forwarded");
written = null; xover(160); assert(written === null, "no recompute for unchanged fc / sr");
xover(1000); assert(Math.abs(written.v[0] - 1) < 1e-12, "clamped fc rewrites");

// latency + mute: a fresh js object per case (loading the script again resets its state)
function fresh() { load(ROOT + "/xover_linear.js"); outs = []; latSet = []; logs = []; }
function writes() { return latSet.map(function (e) { assert(e[0] === "latency", "attribute name"); return e[1]; }).join(","); }
function mutes() { return outs.filter(function (o) { return o[1] === "mute"; }).map(function (o) { return o[2]; }).join(","); }

// default vector 64; nothing is written before ready, mute is sent at once
fresh(); slope(3);
assert(writes() === "", "no write before ready: " + writes());
assert(mutes() === "0", "mute 0 before ready: " + mutes());
ready();
assert(writes() === "4367", "default vector 64: " + writes());
assert(logs[logs.length - 1] === "duckScope: latency 4367 (Linear on)\n", "console line");

// vector 32 -> 4399, 64 -> 4367
fresh(); ready(); vecSize(32); xoSlope(3);
assert(writes() === "4399", "vector 32: " + writes());
vecSize(64);
assert(writes() === "4399,4367", "vector change after ready rewrites while Linear: " + writes());

// slopes 0..2 are 335 for any vector
[0, 1, 2].forEach(function (s) {
    [16, 32, 64, 2048].forEach(function (v) {
        fresh(); vecSize(v); slope(s); ready();
        assert(writes() === "335", "slope " + s + " vector " + v + ": " + writes());
        assert(mutes() === "1", "slope " + s + " muted");
    });
});

// saved Linear set, vecSize before slope / between slope and ready: exactly one write, at ready
fresh(); vecSize(32); slope(3); ready();
assert(writes() === "4399" && mutes() === "0", "vecSize, slope, ready: " + writes());
fresh(); slope(3); vecSize(32); assert(writes() === "", "vecSize before ready writes nothing"); ready();
assert(writes() === "4399", "slope, vecSize, ready: " + writes());
// ... and the vector arriving after ready corrects the value
fresh(); slope(3); ready(); vecSize(32);
assert(writes() === "4367,4399", "late vecSize corrects: " + writes());
// ready before the slope is known writes nothing (the patcher already reports 335)
fresh(); ready(); vecSize(32); assert(writes() === "", "no slope yet: " + writes()); slope(3);
assert(writes() === "4399", "slope after ready: " + writes());

// not Linear: a vector change writes nothing; back from Linear writes 335
fresh(); ready(); slope(1); vecSize(32); vecSize(16);
assert(writes() === "335", "non-Linear ignores the vector: " + writes());
slope(3); slope(2);
assert(writes() === "335,4415,335", "Linear and back: " + writes());
assert(mutes() === "1,0,1", "mute only on a change of the Linear state: " + mutes());

// repeats never write or mute again
fresh(); slope(3); ready(); ready(); vecSize(64); vecSize(64); slope(3); ready();
assert(writes() === "4367" && mutes() === "0", "no repeats: " + writes() + " / " + mutes());

// invalid vector sizes are ignored
fresh(); ready(); slope(3); vecSize(32);
[0, -64, 4096, 100000, 31.5, "abc"].forEach(function (bad) { vecSize(bad); });
slope(3); ready();
assert(writes() === "4367,4399", "invalid values ignored: " + writes());
vecSize(4095); vecSize(1);
assert(writes() === "4367,4399,336,4430", "range limits accepted: " + writes());
print("XOVER LINEAR TEST OK (" + n + " mask samples)");
