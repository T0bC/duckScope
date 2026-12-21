/*
 band_mix.js  --  band-energy color mix (Ramp 0 "Band Mix", the default, and Ramp 10 "Band Mix Bright"); loaded by scope_view.js

 WHAT   bandMix(L, M, H, out): turns the low / mid / high band RMS of one pixel column into
        an RGB color. bandMixBright(L, M, H, out): the same model with softer primaries and a boosted
        high band (see BRIGHT below). Both use one parametrised mix().
 CREDIT The model is inspired by the "Spectral energy" colour mode of the Signalizer oscilloscope
        (GPL-3, Janus Thorborg, github.com/jthorborg/signalizer); re-implemented here, not copied.
        Named neutrally so the menu does not
        suggest an official or endorsed Signalizer mode.
 WHY    Its own file: the color depends on the band BALANCE only (never on the level) and
        has nothing in common with the lookup-table ramps in ramps.js.
 MODEL  E_i = RMS_i^2 per band, rgb = sum(E_i * col_i), then divided by max(r, g, b) so the strongest
        channel is always 1 (the Signalizer source normalises the same way). Low only -> red, high only -> blue,
        low + high -> magenta, all three equal -> white. Total energy below ~-100 dB -> returns false
        (the caller then uses the Mono grey).
 BAND COLORS  pure RGB primaries, taken from a Signalizer preset "beats" (Spectral energy
        mode; stored there as ARGB 0xFFFF0000 / 0xFF00FF00 / 0xFF0000FF). The preset also verified:
        colour smoothing 10 ms (colSmoothMs default in gen/analysis.genexpr, used by gen/bands.genexpr) and colour blend 100 %
        (= pure spectral colour, so no static-colour mix here). Pure blue on #141414 has low
        contrast (~2.2:1); accepted, it matches the reference.
 BRIGHT "Band Mix Bright" keeps the model but changes two things, so hats and shakers stay visible on the dark
        background. (1) Primaries with closer brightness (each with max channel 1): low #ff594d, mid #4aff6b,
        high #4d8cff (azure; ~6:1 contrast instead of 2.2:1). (2) The high-band ENERGY is multiplied by 16 (+12 dB)
        before the mix, because music has far less energy above 3 kHz than below. Low and mid are unweighted. The
        silence test uses the unweighted energies, so the boost never lifts noise above the threshold.
*/

"use strict";

var SIG_LOW = [1, 0, 0];     // #ff0000
var SIG_MID = [0, 1, 0];     // #00ff00
var SIG_HIGH = [0, 0, 1];    // #0000ff
var SIG_EPS = 1e-10;         // total energy below this (about -100 dB) -> no color, caller uses Mono

var BRIGHT_LOW = [1, 0.35, 0.3];    // #ff594d
var BRIGHT_MID = [0.29, 1, 0.42];   // #4aff6b
var BRIGHT_HIGH = [0.3, 0.55, 1];   // #4d8cff
var BRIGHT_HIGH_WEIGHT = 16;        // high-band energy factor (+12 dB)

// mix(L, M, H, pl, pm, ph, wH, out): shared model. E_i = RMS_i^2; rgb = sum(E_i * primary_i) with the high energy
// extra-weighted by wH (the weighted part is added on top of the unweighted sum, so wH = 1 changes nothing), divided
// by the largest channel. Silent = the UNWEIGHTED largest channel is below SIG_EPS -> false. Writes out[0..2].
function mix(L, M, H, pl, pm, ph, wH, out) {
    var eL = L * L, eM = M * M, eH = H * H;
    var r = eL * pl[0] + eM * pm[0] + eH * ph[0];
    var g = eL * pl[1] + eM * pm[1] + eH * ph[1];
    var b = eL * pl[2] + eM * pm[2] + eH * ph[2];
    if (!(Math.max(r, g, b) > SIG_EPS)) return false;
    var x = eH * (wH - 1);
    r += x * ph[0]; g += x * ph[1]; b += x * ph[2];
    var m = Math.max(r, g, b);
    out[0] = r / m; out[1] = g / m; out[2] = b / m;
    return true;
}

// bandMix(L, M, H, out): L, M, H = band RMS (gen~ ch 5-7, split at 300 / 3000 Hz, slope = gen~ bandSlope, ~10 ms
// power envelope). Writes the color into out[0..2] (0..1, brightest channel = 1; reused array,
// no allocation). Returns false if the signal is silent.
function bandMix(L, M, H, out) {
    return mix(L, M, H, SIG_LOW, SIG_MID, SIG_HIGH, 1, out);
}

// bandMixBright(L, M, H, out): same contract as bandMix() with the BRIGHT primaries and the x16 high-band energy.
function bandMixBright(L, M, H, out) {
    return mix(L, M, H, BRIGHT_LOW, BRIGHT_MID, BRIGHT_HIGH, BRIGHT_HIGH_WEIGHT, out);
}

// export for require()
if (typeof module !== "undefined") {
    module.exports = { bandMix: bandMix, bandMixBright: bandMixBright };
}
