/*
 band_mix.js  --  band-energy color mix (Ramp 0 "Band Mix", the default); loaded by scope_view.js

 WHAT   bandMix(L, M, H, out): turns the low / mid / high band RMS of one pixel column into
        an RGB color.
 CREDIT The model is inspired by the "Spectral energy" colour mode of the Signalizer oscilloscope
        (GPL-3, Janus Thorborg, github.com/jthorborg/signalizer); re-implemented here, not copied.
        Named neutrally (was signalizer.js / menu "Signalizer" until 2026-11-17) so the menu does not
        suggest an official or endorsed Signalizer mode.
 WHY    Its own file: the color depends on the band BALANCE only (never on the level) and
        has nothing in common with the lookup-table ramps in ramps.js.
 MODEL  E_i = RMS_i^2 per band, rgb = sum(E_i * col_i), then divided by max(r, g, b) so the strongest
        channel is always 1 (the Signalizer source normalises the same way). Low only -> red, high only -> blue,
        low + high -> magenta, all three equal -> white. Total energy below ~-100 dB -> returns false
        (the caller then uses the Mono grey).
 BAND COLORS  pure RGB primaries, taken from the user's Signalizer preset "beats" (Spectral energy
        mode; stored there as ARGB 0xFFFF0000 / 0xFF00FF00 / 0xFF0000FF). The preset also verified:
        colour smoothing 10 ms (colSmoothMs default in gen/analysis.genexpr, used by gen/bands.genexpr) and colour blend 100 %
        (= pure spectral colour, so no static-colour mix here). Pure blue on #141414 has low
        contrast (~2.2:1); accepted, it matches the reference.
 PHASES 3c (signalizer() in colormaps.js), 3d (own file; renamed signalizer.js -> band_mix.js)
*/

var SIG_LOW = [1, 0, 0];     // #ff0000
var SIG_MID = [0, 1, 0];     // #00ff00
var SIG_HIGH = [0, 0, 1];    // #0000ff
var SIG_EPS = 1e-10;         // total energy below this (about -100 dB) -> no color, caller uses Mono

// bandMix(L, M, H, out): L, M, H = band RMS (gen~ ch 5-7, split at 300 / 3000 Hz, slope = gen~ bandSlope, ~10 ms
// power envelope). Writes the color into out[0..2] (0..1, brightest channel = 1; reused array,
// no allocation). Returns false if the signal is silent.
function bandMix(L, M, H, out) {
    var eL = L * L, eM = M * M, eH = H * H;
    var r = eL * SIG_LOW[0] + eM * SIG_MID[0] + eH * SIG_HIGH[0];
    var g = eL * SIG_LOW[1] + eM * SIG_MID[1] + eH * SIG_HIGH[1];
    var b = eL * SIG_LOW[2] + eM * SIG_MID[2] + eH * SIG_HIGH[2];
    var m = Math.max(r, g, b);
    if (!(m > SIG_EPS)) return false;
    out[0] = r / m; out[1] = g / m; out[2] = b / m;
    return true;
}

// export for require()
if (typeof module !== "undefined") {
    module.exports = { bandMix: bandMix };
}
