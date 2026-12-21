// band_mix_test.js - jsc unit test for js/color/band_mix.js and the Band Mix / Band Mix Bright modes of js/color/pixel_color.js
// What: Band Mix (Ramp 0) keeps its pure RGB primaries; Band Mix Bright (Ramp 10) uses the closer-brightness primaries and a
//       +12 dB (x16 energy) high band; silence returns false; pixel_color wires index 10 like index 0 (bands + overlap read,
//       16-level key; no screen blend, so the softened colours never wash out to white) and clamps to 0..10.
// Why:  index 10 must never fall into the Mono / constant-ramp path; Band Mix must stay unchanged.
// Run:  jsc test/band_mix_test.js -- <project root>   (tools/run_tests.py does this). Prints "BAND MIX TEST OK".

var ROOT = String(arguments[0] || ".").replace(/\/?$/, "/");
var fails = [], nChecks = 0;
// check(c, msg): count a check, remember the message when it fails
function check(c, msg) { nChecks++; if (!c) fails.push(msg); }
// near(a, b, tol): |a - b| <= tol
function near(a, b, tol) { return Math.abs(a - b) <= tol; }
// loadModule(path): evaluate a CommonJS-style module file and return its exports
function loadModule(path) {
    var m = { exports: {} };
    (new Function("module", "exports", read(path)))(m, m.exports);
    return m.exports;
}
// isRgb(o, r, g, b): the 3-array o equals (r, g, b) within 1e-9
function isRgb(o, r, g, b) { return near(o[0], r, 1e-9) && near(o[1], g, 1e-9) && near(o[2], b, 1e-9); }

var bm = loadModule(ROOT + "js/color/band_mix.js");
var ramps = loadModule(ROOT + "js/color/ramps.js");
var pc = loadModule(ROOT + "js/color/pixel_color.js");
check(typeof bm.bandMix === "function" && typeof bm.bandMixBright === "function", "bandMix and bandMixBright exported");

// --- Band Mix: pure RGB primaries, unweighted
var o = [0, 0, 0];
check(bm.bandMix(1, 0, 0, o) === true && isRgb(o, 1, 0, 0), "Band Mix: low only = red");
check(bm.bandMix(0, 1, 0, o) && isRgb(o, 0, 1, 0), "Band Mix: mid only = green");
check(bm.bandMix(0, 0, 1, o) && isRgb(o, 0, 0, 1), "Band Mix: high only = blue");
check(bm.bandMix(1, 0, 1, o) && isRgb(o, 1, 0, 1), "Band Mix: low + high = magenta");
check(bm.bandMix(0.5, 0.5, 0.5, o) && isRgb(o, 1, 1, 1), "Band Mix: equal = white");
check(bm.bandMix(0, 0, 0, o) === false, "Band Mix: silence = false");
check(bm.bandMix(1e-6, 0, 0, o) === false, "Band Mix: below -100 dB energy = false");

// --- Band Mix Bright: azure / softened primaries, high energy x16
var PL = [1, 0.35, 0.3], PM = [0.29, 1, 0.42], PH = [0.3, 0.55, 1];
// ref(L, M, H, w): normalised sum of E_i * primary_i with the high energy weighted by w
function ref(L, M, H, w) {
    var e = [L * L, M * M, H * H * w];
    var c = [0, 1, 2].map(function (k) { return e[0] * PL[k] + e[1] * PM[k] + e[2] * PH[k]; });
    var m = Math.max(c[0], c[1], c[2]);
    return [c[0] / m, c[1] / m, c[2] / m];
}
check(bm.bandMixBright(1, 0, 0, o) === true && isRgb(o, PL[0], PL[1], PL[2]), "Bright: low only = #FF594D");
check(bm.bandMixBright(0, 1, 0, o) && isRgb(o, PM[0], PM[1], PM[2]), "Bright: mid only = #4AFF6B");
check(bm.bandMixBright(0, 0, 1, o) && isRgb(o, PH[0], PH[1], PH[2]), "Bright: high only = #4D8CFF");
var r = ref(0.5, 0.2, 0.1, 16);
check(bm.bandMixBright(0.5, 0.2, 0.1, o) && isRgb(o, r[0], r[1], r[2]), "Bright: high band energy x16 before the mix");
// +12 dB: equal band energy with H amplitude 1/4 of L gives the same pull as equal energies
bm.bandMixBright(1, 0, 0.25, o);
var eq = [PL[0] + PH[0], PL[1] + PH[1], PL[2] + PH[2]], em = Math.max(eq[0], eq[1], eq[2]);
eq = [eq[0] / em, eq[1] / em, eq[2] / em];
check(near(o[0], eq[0], 1e-9) && near(o[1], eq[1], 1e-9) && near(o[2], eq[2], 1e-9), "Bright: H amplitude 1/4 acts like equal energy");
// level independent, max channel 1
bm.bandMixBright(0.3, 0.2, 0.1, o); var a = o.slice();
bm.bandMixBright(0.03, 0.02, 0.01, o);
check(isRgb(o, a[0], a[1], a[2]), "Bright: level independent");
check(near(Math.max(a[0], a[1], a[2]), 1, 1e-12), "Bright: max channel 1");
// silence uses the UNWEIGHTED energy: tiny high-only signal that the x16 weight would lift above the threshold stays silent
check(bm.bandMixBright(0, 0, 4e-6, o) === false, "Bright: silence judged unweighted (H 4e-6 -> E 1.6e-11 x16 = 2.6e-10 stays silent)");
check(bm.bandMixBright(0, 0, 0, o) === false, "Bright: silence = false");
check(bm.bandMixBright(0, 0, 1e-3, o) === true, "Bright: audible high band = colour");

// --- ramps.js: Mono stays the only constant ramp; names list has the new last item
check(ramps.NAMES[0] === "Band Mix" && ramps.NAMES[9] === "Mono" && ramps.NAMES[10] === "Band Mix Bright" && ramps.NAMES.length === 11, "NAMES appended");
check(ramps.isConstant(9) === true && ramps.isConstant(10) === false && ramps.isConstant(0) === false, "only Mono is constant");

// --- pixel_color wiring
var c = pc.create(ramps, bm);
c.setRamp(10);
check(c.index() === 10, "setRamp(10) accepted");
c.setRamp(42); check(c.index() === 10, "setRamp clamps high to 10");
c.setRamp(-3); check(c.index() === 0, "setRamp clamps low to 0");
c.setRamp(10);
check(c.needsBands() === true && c.needsOverlap() === false, "index 10 reads bands, no overlap (no screen-blend whitening)");
c.setRamp(0); check(c.needsBands() === true && c.needsOverlap() === true, "index 0 unchanged");
c.setRamp(9); check(c.needsBands() === false && c.needsOverlap() === false, "Mono unchanged");
c.setRamp(1); check(c.needsBands() === true && c.needsOverlap() === false, "ramp 1 unchanged");

// key() / rgb(): 16-level quantisation, same layout as Band Mix
// q(x): 4-bit level of a 0..1 channel
function q(x) { return Math.round(x * 15); }
// keyOf(v): packed r4 g4 b4 key of the colour triple v
function keyOf(v) { return (q(v[0]) << 8) | (q(v[1]) << 4) | q(v[2]); }
c.setRamp(0);
bm.bandMix(0.5, 0.2, 0.1, o);
check(c.key(0.5, 0.2, 0.1, 1) === keyOf(o), "Band Mix key unchanged");
bm.bandMix(0, 0, 0, o);
check(c.key(0, 0, 0, 1) === keyOf([0.69, 0.69, 0.69]), "Band Mix silence key = Mono grey");
c.setRamp(10);
bm.bandMixBright(0.5, 0.2, 0.1, o);
var k10 = c.key(0.5, 0.2, 0.1, 1);
check(k10 === keyOf(o), "Bright key = quantised Bright colour");
check(k10 !== (c.setRamp(0), c.key(0.5, 0.2, 0.1, 1)), "Bright key differs from Band Mix key");
c.setRamp(10);
check(c.key(0, 0, 0, 1) === keyOf([0.69, 0.69, 0.69]), "Bright silence key = Mono grey");
var rgb = c.rgb(k10);
check(near(rgb[0], q(o[0]) / 15, 1e-12) && near(rgb[1], q(o[1]) / 15, 1e-12) && near(rgb[2], q(o[2]) / 15, 1e-12), "rgb(key) decodes the 16-level key");
// no screen blend for Bright: its softened primaries would wash out to white; N = 10 keeps the pure colour
bm.bandMixBright(1, 0, 0, o);
check(c.key(1, 0, 0, 10) === keyOf(o), "Bright: no screen-blend whitening (N = 10 keeps the colour)");
// Band Mix still whitens: N = 10 lightens (exponent 5.5)
c.setRamp(0); bm.bandMix(1, 0.5, 0, o);
var ex = Math.min(pc.SCREEN_MAX_EXP, 1 + (10 - 1) * pc.SCREEN_STRENGTH);
var blended = o.map(function (x) { return 1 - Math.pow(1 - x, ex); });
check(c.key(1, 0.5, 0, 10) === keyOf(blended), "Band Mix: screen-blend emulation unchanged");
c.setRamp(10);
// switching ramps drops the colour cache
c.setRamp(0); var red = c.rgb(keyOf([1, 0, 0])); c.setRamp(1);
check(red[0] === 1 && c.rgb(keyOf([1, 0, 0])) !== red, "colour cache dropped on ramp switch");

if (fails.length) { print("BAND MIX TEST FAILED:\n  " + fails.join("\n  ")); quit(1); }
print("BAND MIX TEST OK (" + nChecks + " checks)");
