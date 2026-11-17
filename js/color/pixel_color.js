/*
 pixel_color.js  --  per-pixel color keys and the active color mode; loaded by scope_view.js

 WHAT   Holds the selected Ramp (0 Signalizer, 1..8 ramps, 9 Mono) and turns the band RMS of a
        pixel column into a small integer KEY (quantized color), and a key back into RGB.
        Pixels with the same key are drawn with one stroke (js/scope/draw_wave.js groups by key).
 WHY    Quantizing to a key is what keeps a frame at ~30-40 strokes instead of ~420 (Phase 3c).
        The ramp state lives here so the entry file only forwards the `ramp` message.
 KEYS   Signalizer: key = r4 << 8 | g4 << 4 | b4 (16 levels per channel).
        Ramps: key = hue step 0..HUE_STEPS-1 (t = (0.5 M + H) / (L + M + H)); Mono: key 0.
        Silent pixels are marked -1 by the caller (js/scope/columns.js), never passed here.
 API    create(ramps, signalizer) -> { setRamp(i), index(), needsBands(), key(L, M, H), rgb(key) }
        ramps / signalizer = the loaded modules (null allowed: then everything is grey, as before
        when colormaps.js could not be loaded).
 PHASES 3 (keyRgb / pixelKey in scope_view.js), 3d (own module)
*/

var HUE_STEPS = 32;          // hue quantization (t = 0..1 in 32 steps)

// create(ramps, signalizer): new color state (one per scope view)
function create(ramps, signalizer) {
    var rampIdx = 0;         // Ramp parameter: 0 Signalizer, 1 Spectral ... 8 Inferno, 9 Mono
    var colorCache = {};     // quantized color key -> [r, g, b] 0..1 (cleared when the ramp changes)
    var sigTmp = [0, 0, 0];  // reused scratch color for signalizer()

    return {
        // setRamp(i): select the color mode (clamped 0..9) and drop the cache
        setRamp: function (i) {
            rampIdx = Math.max(0, Math.min(9, Math.round(Number(i) || 0)));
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
            else if (rampIdx === 0) c = [((key >> 8) & 15) / 15, ((key >> 4) & 15) / 15, (key & 15) / 15];
            else c = ramps.ramp(rampIdx, key / (HUE_STEPS - 1));
            colorCache[key] = c;
            return c;
        },

        // key(L, M, H): quantized color key for one non-silent pixel column from the band RMS values
        // (brightness is always 1). Signalizer: band mix, quiet -> grey. Ramps: hue step from
        // t = (0.5 M + H) / (L + M + H); constant ramps (Mono) use step 0.
        key: function (L, M, H) {
            if (rampIdx === 0) {
                if (!signalizer) return 0;
                if (!signalizer.signalizer(L, M, H, sigTmp)) { sigTmp[0] = sigTmp[1] = sigTmp[2] = 0.69; }   // Mono grey
                return (Math.round(sigTmp[0] * 15) << 8) | (Math.round(sigTmp[1] * 15) << 4) | Math.round(sigTmp[2] * 15);
            }
            var t = (0.5 * M + H) / (L + M + H + 1e-9);
            return (ramps && ramps.isConstant(rampIdx)) ? 0 : Math.round(t * (HUE_STEPS - 1));
        }
    };
}

if (typeof module !== "undefined") {
    module.exports = { create: create, HUE_STEPS: HUE_STEPS };
}
