/*
 pixel_color.js  --  per-pixel color keys and the active color mode; loaded by scope_view.js

 WHAT   Holds the selected Ramp (0 Band Mix, 1..8 ramps, 9 Mono, 10 Band Mix Bright) and turns the band RMS of a
        pixel column into a small integer KEY (quantized color), and a key back into RGB.
        Pixels with the same key are drawn with one stroke (js/scope/draw_wave.js groups by key).
 WHY    Quantizing to a key is what keeps a frame at ~30-40 strokes instead of ~420.
        The ramp state lives here so the entry file only forwards the `ramp` message.
 KEYS   Band Mix and Band Mix Bright: key = r4 << 8 | g4 << 4 | b4 (16 levels per channel).
        Ramps: key = hue step 0..HUE_STEPS-1 (t = (0.5 M + H) / (L + M + H)); Mono: key 0.
        Silent pixels are marked -1 by the caller (js/scope/columns.js), never passed here.
 API    create(ramps, bandMix) -> { setRamp(i), index(), needsBands(), needsOverlap(), key(L, M, H, N), rgb(key) }
        ramps / bandMix = the loaded modules (null allowed: then everything is grey
        when ramps.js could not be loaded).
 SCREEN screen-blend emulation (Band Mix only; Band Mix Bright skips it, its softened primaries would turn white): the reference plugin draws one line per sample with
        GL blend ONE, ONE_MINUS_SRC_COLOR, so a colour channel c hit by N overlapping segments becomes
        1 - (1 - c)^N (dense noise gets lighter / whiter, a smooth bass sine N ~ 1 stays pure). key() takes the
        overlap N (columns.js: total variation / range of the pixel) and applies it before quantising.
 INSTANCES: scope_view.js makes TWO instances: `color` (Ramp, track layers) and `colorSC` (SC Ramp, the sidechain layer); a layer picks its
*/

"use strict";

var HUE_STEPS = 32;          // hue quantization (t = 0..1 in 32 steps)
var SCREEN_STRENGTH = 0.5;   // screen-blend emulation: exponent = 1 + (N - 1) * SCREEN_STRENGTH (N = overlap per pixel;
                             // 0.5 -> N 10 gives exponent 5.5, N 30 gives 15.5 (capped); 1.0 = true screen blending of N
                             // opaque copies. 0.1 left a snare core pink where the reference
                             // turns white); tune by eye against the reference)
var BRIGHT_INDEX = 10;       // Ramp enum index of "Band Mix Bright" (appended after Mono; same key layout as Band Mix)
var SCREEN_MAX_EXP = 12;     // cap of that exponent so very dense noise gets near-white but zero channels stay 0

// create(ramps, bandMix): new color state (one per scope view)
function create(ramps, bandMix) {
    var rampIdx = 0;         // Ramp parameter: 0 Band Mix, 1 Spectral ... 8 Inferno, 9 Mono, 10 Band Mix Bright
    var colorCache = {};     // quantized color key -> [r, g, b] 0..1 (cleared when the ramp changes)
    var sigTmp = [0, 0, 0];  // reused scratch color for bandMix() / bandMixBright()

    // isMix(): the selected mode is a band mix (Band Mix 0 or Band Mix Bright 10)
    function isMix() { return rampIdx === 0 || rampIdx === BRIGHT_INDEX; }

    return {
        // setRamp(i): select the color mode (clamped 0..10) and drop the cache
        setRamp: function (i) {
            rampIdx = Math.max(0, Math.min(BRIGHT_INDEX, Math.round(Number(i) || 0)));
            colorCache = {};
        },

        // index(): current ramp number
        index: function () { return rampIdx; },

        // needsBands(): false for constant ramps (Mono) = the band channels need not be read
        needsBands: function () { return !(ramps && ramps.isConstant(rampIdx)); },

        // rgb(key): color for a quantized key, cached per ramp. Without ramps.js: grey.
        rgb: function (key) {
            var c = colorCache[key];
            if (c) return c;
            if (!ramps) c = [0.69, 0.69, 0.69];
            else if (isMix()) c = [((key >> 8) & 15) / 15, ((key >> 4) & 15) / 15, (key & 15) / 15];
            else c = ramps.ramp(rampIdx, key / (HUE_STEPS - 1));
            colorCache[key] = c;
            return c;
        },

        // needsOverlap(): true if key() uses the overlap N (Band Mix only), so columns.js peeks the TV channel
        needsOverlap: function () { return rampIdx === 0; },

        // key(L, M, H, N): quantized color key for one non-silent pixel column from the band RMS values
        // (brightness is always 1). Band Mix / Band Mix Bright: band mix, quiet -> grey; Band Mix then gets screen-blend lightening for the
        // optional overlap N (c = 1 - (1 - c)^exp, exp = min(SCREEN_MAX_EXP, 1 + (N - 1) * SCREEN_STRENGTH); N missing / <= 1 = off). Ramps: hue step from
        // t = (0.5 M + H) / (L + M + H); constant ramps (Mono) use step 0.
        key: function (L, M, H, N) {
            if (isMix()) {
                if (!bandMix) return 0;
                var mixFn = rampIdx === BRIGHT_INDEX ? bandMix.bandMixBright : bandMix.bandMix;
                if (!mixFn(L, M, H, sigTmp)) { sigTmp[0] = sigTmp[1] = sigTmp[2] = 0.69; }   // Mono grey
                if (N > 1 && rampIdx === 0) {   // Band Mix only: Bright's softened primaries would wash out to white
                    var ex = Math.min(SCREEN_MAX_EXP, 1 + (N - 1) * SCREEN_STRENGTH);
                    for (var k = 0; k < 3; k++) sigTmp[k] = 1 - Math.pow(1 - sigTmp[k], ex);
                }
                return (Math.round(sigTmp[0] * 15) << 8) | (Math.round(sigTmp[1] * 15) << 4) | Math.round(sigTmp[2] * 15);
            }
            var t = (0.5 * M + H) / (L + M + H + 1e-9);
            return (ramps && ramps.isConstant(rampIdx)) ? 0 : Math.round(t * (HUE_STEPS - 1));
        }
    };
}

if (typeof module !== "undefined") {
    module.exports = { create: create, HUE_STEPS: HUE_STEPS, SCREEN_STRENGTH: SCREEN_STRENGTH, SCREEN_MAX_EXP: SCREEN_MAX_EXP };
}
