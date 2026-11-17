/*
 signalizer.js  --  Signalizer-style band-energy color mix (Ramp 0, the default); loaded by scope_view.js

 WHAT   signalizer(L, M, H, out): turns the low / mid / high band RMS of one pixel column into
        an RGB color. Model after Signalizer's oscilloscope "Spectral energy" colour mode
        (GPL-3, Janus Thorborg, github.com/jthorborg/signalizer; re-implemented, not copied).
 WHY    Its own file: the color depends on the band BALANCE only (never on the level) and
        has nothing in common with the lookup-table ramps in ramps.js.
 MODEL  E_i = RMS_i^2 per band, rgb = sum(E_i * col_i), then divided by max(r, g, b) so the strongest
        channel is always 1 (Signalizer normalises the same way). Low only -> red, high only -> blue,
        low + high -> magenta, all three equal -> white. Total energy below ~-100 dB -> returns false
        (the caller then uses the Mono grey).
 BAND COLORS  pure RGB primaries, taken from the user's Signalizer preset "beats" (Spectral energy
        mode; stored there as ARGB 0xFFFF0000 / 0xFF00FF00 / 0xFF0000FF). The preset also verified:
        colour smoothing 10 ms (colSmoothMs default in gen/bands_lr4.genexpr) and colour blend 100 %
        (= pure spectral colour, so no static-colour mix here). Pure blue on #141414 has low
        contrast (~2.2:1); accepted, it matches the reference.
 PHASES 3c (signalizer() in colormaps.js), 3d (own file)
*/

var SIG_LOW = [1, 0, 0];     // #ff0000
var SIG_MID = [0, 1, 0];     // #00ff00
var SIG_HIGH = [0, 0, 1];    // #0000ff
var SIG_EPS = 1e-10;         // total energy below this (about -100 dB) -> no color, caller uses Mono

// signalizer(L, M, H, out): L, M, H = band RMS (gen~ ch 5-7, LR4 split at 300 / 3000 Hz, ~10 ms
// power envelope). Writes the color into out[0..2] (0..1, brightest channel = 1; reused array,
// no allocation). Returns false if the signal is silent.
function signalizer(L, M, H, out) {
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
    module.exports = { signalizer: signalizer };
}
