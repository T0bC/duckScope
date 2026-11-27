// ui_dim_test.js - jsc test for ui_dim.js
// What: checks the dim truth table (Duck / Clip / Trigger / Duck Ch / Lo = Hi / device), that nothing is sent before all
//       colours are known, that only changed controls are sent, and that a theme change resends everything.
// Why:  the js only runs inside Max; the rules decide which controls look disabled.
// Run:  jsc test/ui_dim_test.js -- <project root>   (tools/run_tests.py does this). Prints "UI DIM TEST OK".

var DEBUG_ON = false;
var autowatch, inlets, outlets, inlet = 0, messagename = "";
var ROOT = arguments[0] || ".";
var outs = [];
function outlet() { outs.push(Array.prototype.slice.call(arguments)); }
function post() {}
load(ROOT + "/ui_dim.js");

function assert(c, m) { if (!c) throw new Error("FAIL: " + m); }
function setIn(i, v) { inlet = i; msg_int(v); }
function sends() { return outs.filter(function (o) { return o[0] === 1; }); }
function names() { var n = {}; sends().forEach(function (o) { n[o[3]] = true; }); return Object.keys(n); }
function deliver(shade) { TOKENS.forEach(function (t) { inlet = 6; messagename = t; anything(shade, 0, 0, 1); }); }

// before colours: state changes send nothing
setIn(0, 1); setIn(1, 1);
assert(sends().length === 0, "nothing before colours");
inlet = 6; bang();
assert(outs.length === TOKENS.length && outs.every(function (o) { return o[0] === 0; }), "one token request each");
outs = [];
deliver(0.5);
assert(names().length === CONTROLS.length, "all controls sent once colours are known: " + names().length);
var dial = sends().filter(function (o) { return o[3] === "dkXover"; });
assert(dial.length === 4 && dial[0][2] === "sendbox" && dial[0][1] === "script", "dial sends 4 attrs");

// truth table: [duck, clip, trig, duckch, lohi, device] -> expected dim names
function dimmed(a) {
    st.duck = a[0]; st.clip = a[1]; st.trig = a[2]; st.duckch = a[3]; st.lohi = a[4]; st.device = a[5];
    var r = dimRules(st), o = [];
    for (var k in r) if (r[k]) o.push(k);
    return o;
}
function has(l, n) { return l.indexOf(n) >= 0; }
var l = dimmed([0, 0, 0, 0, 0, 1]);
["dkShapeMenu", "dkDepth", "dkDepthLabel", "dkDepthLo", "dkDepthHi", "dkXover", "dkXoSlope", "dkXoSlopeLabel", "dkThresh", "dkThreshLabel",
    "dkDuckCh", "dkDuckChLabel", "clipCurve", "clipCurveLabel", "clipOs", "clipOsLabel", "clipDelta", "clipTp", "clipLink"].forEach(function (n) { assert(has(l, n), "all off: " + n + " dimmed"); });
l = dimmed([1, 0, 1, 0, 0, 1]);
assert(l.length === 7 && has(l, "clipCurve") && has(l, "clipLink") && !has(l, "dkXover") && !has(l, "dkThresh") && !has(l, "dkDuckCh"), "duck on, clip off, audio: " + l);
assert(has(dimmed([1, 0, 0, 0, 0, 1]), "dkThresh") && has(dimmed([1, 0, 2, 0, 0, 1]), "dkThreshLabel"), "threshold dims for Beat / MIDI");
assert(has(dimmed([1, 0, 1, 0, 1, 1]), "dkXover") && !has(dimmed([1, 0, 1, 0, 0, 1]), "dkXover"), "X-Over dims when Lo = Hi");
assert(has(dimmed([1, 0, 1, 0, 0, 0]), "dkShapeMenu") && !has(dimmed([1, 0, 1, 0, 0, 1]), "dkShapeMenu"), "Shape dims when device off");
assert(!has(dimmed([0, 1, 1, 0, 0, 1]), "dkDuckCh") && has(dimmed([0, 0, 1, 0, 0, 1]), "dkDuckChLabel"), "Duck Ch active when Clip on");
l = dimmed([1, 1, 1, 0, 0, 1]); assert(l.length === 0, "everything on: " + l);
assert(has(dimmed([1, 1, 1, 1, 0, 1]), "clipLink") && has(dimmed([1, 1, 1, 2, 0, 1]), "clipLink") && !has(dimmed([1, 1, 1, 0, 0, 1]), "clipLink"), "Link dims unless Mid+Side");
st.duck = 1; st.clip = 1; st.trig = 1; st.duckch = 0; st.lohi = 0; st.device = 1;

// only changes are sent
setIn(0, 1); setIn(1, 1); setIn(2, 1);
outs = [];
setIn(0, 1); assert(sends().length === 0, "same value: no output");
setIn(0, 0);
assert(sends().length > 0 && has(names(), "dkDepth") && !has(names(), "clipCurve"), "duck off sends duck controls only");
outs = [];
setIn(0, 0); assert(sends().length === 0, "unchanged again: no output");
// dim colours used
setIn(0, 1); outs = []; setIn(0, 0);
assert(sends().every(function (o) { return o[4] !== undefined; }), "attrs present");

// theme change resends everything, nothing while colours are incomplete
outs = []; inlet = 6; bang();
outs = [];
setIn(1, 0); assert(sends().length === 0, "no output while colours incomplete");
deliver(0.25);
assert(sends().filter(function (o) { return o[3] === "dkDepthLabel"; })[0][5] === 0.25, "new colours used");
assert(names().length === CONTROLS.length, "all controls resent after theme change");
print("UI DIM TEST OK");
