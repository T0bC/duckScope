/*
 columns.js  --  buffer columns -> per-pixel data (min / max / signal order / color key)

 WHAT   Reads the channels gen~ writes into the scope buffer and reduces the
        2048 buffer columns to one entry per screen pixel: y of the column min / max, the 4 y values of
        Line mode (first, a, b, last in signal order), a silent flag, the color key and the break flag.
        findOnset: the attack column near a click (Cmd-click align).
 WHY    This is the only place that knows the buffer channel layout and how columns merge into
        pixels; draw_wave.js only reads the finished per-pixel arrays, so Stereo modes (Mid / Side /
        sidechain lanes) add more sources here without touching the stroke builders.
        one store per SIGNAL. scope_view.js calls create() twice (Mid = ---scope0, Side = ---side0,
        which has the identical 13-channel layout), so Side runs through the very same code path. A store can
        be placed in a vertical lane of the view: setScale(amp, mid, h, top) (top = lane y, default 0).
 DATA   create() returns one pixel store P (typed arrays are reused every frame, re-allocated only when
        the width changes):
          P.yTops / P.yBots   y of column max / min (clamped to the view)
          P.ys                4 y values per pixel (Line mode); fallback = band top / bottom
          P.silent            1 = pixel below -80 dBFS (not drawn, breaks lines)
          P.keys              color key (-1 for silent), see js/color/pixel_color.js
          P.brk               1 = a buffer column merged into this pixel carries the break flag (transport jump)
        Per frame: P.begin(mins, maxs) -> P.setScale(amp, mid, h, top) -> P.setXRange(c0, span) -> P.loadExtra(...) -> P.compute(...).
        setXRange: the visible columns (zoom): pixel x covers the columns c0 + x * span / w ...; default 0, COLS = the whole buffer.
 CHANNELS (1-based, as Buffer.peek wants them) 1 min, 2 max, 5 / 6 / 7 low / mid / high band RMS, 9 first
        sample, 10 last sample, 11 order flag (1 = min before max), 12 break flag.
 CHANNEL 13 (optional, 1-based) = total variation of the column (sum of |sample step|). Per pixel:
        N = (sum of the merged columns' TV) / (merged max - min), clamped >= 1 = how often the waveform
        sweeps over the pixel = overlap for the screen-blend emulation (Band Mix only, js/color/pixel_color.js).
        A buffer with only 12 channels (or another ramp) -> no TV, N = 1 (feature off).
*/

"use strict";

var COLS = 2048;             // frames per scope buffer
var SILENCE = 0.0001;        // -80 dBFS: columns quieter than this are not drawn,
                             // so an idle/stopped device shows no moving hairline

// toArray(v): convert whatever peek() returns (number or array) into an array.
function toArray(v) {
    if (v === undefined || v === null) return [];
    return (typeof v === "number") ? [v] : v;
}

// findOnset(mins, maxs, c0, c1, colMs): attack column near a click. Level per column v = max(|min|, |max|), then a
// peak-hold envelope (release ~5 ms, colMs = duration of one column in ms) started one search width before c0 so it
// is settled. peak = highest envelope column in c0..c1-1 (clamped to the buffer); pre = the lowest envelope value
// before it (at column cmin). The onset is the first column after cmin whose envelope reaches pre + 20 % of
// (peak - pre): robust against a sustained bass under the kick and against a first lobe smaller than a later one.
// Returns -1 when there is nothing to align: silence (peak below SILENCE) or no clear attack (peak below 1.4 x pre, i.e. a jump of less than ~3 dB).
function findOnset(mins, maxs, c0, c1, colMs) {
    var n = Math.min(mins.length, maxs.length);
    c0 = Math.max(0, Math.floor(c0)); c1 = Math.min(n, Math.ceil(c1));
    if (c1 <= c0) return -1;
    var s = Math.max(0, c0 - (c1 - c0));
    var rel = Math.exp(-Math.max(colMs, 0) / 5);
    var env = new Float64Array(c1 - s), c, e = 0;
    for (c = s; c < c1; c++) {
        e = Math.max(Math.max(Math.abs(mins[c]), Math.abs(maxs[c])), e * rel);
        env[c - s] = e;
    }
    var peak = c0;
    for (c = c0; c < c1; c++) if (env[c - s] > env[peak - s]) peak = c;
    var ePk = env[peak - s];
    if (ePk < SILENCE) return -1;
    var cmin = s, pre = env[0];
    for (c = s + 1; c <= peak; c++) if (env[c - s] < pre) { pre = env[c - s]; cmin = c; }
    if (ePk < 1.4 * pre) return -1;
    var lim = pre + 0.2 * (ePk - pre);
    for (c = cmin + 1; c <= peak; c++) if (env[c - s] >= lim) return c;
    return peak;
}

// create(): new pixel store (see header)
function create() {
    var P = {
        w: 0, yTops: null, yBots: null, silent: null, keys: null, ys: null, brk: null,
        // per-frame channel data (set by begin / loadExtra)
        mins: null, maxs: null, bl: null, bm: null, bh: null, brkCh: null,
        firsts: null, lasts: null, ords: null, tvs: null,
        needBands: false, haveLine: false,
        amp: 1, mid: 0, h: 0, top: 0,                          // y scale for this frame (lane: top .. top + h)
        c0: 0, span: COLS                                      // visible columns for this frame (zoom): first column + count
    };

    // ensure(w): (re)allocate the per-pixel work arrays when the width changes.
    P.ensure = function (w) {
        if (P.w === w) return;
        P.w = w;
        P.yTops = new Float32Array(w);
        P.yBots = new Float32Array(w);
        P.silent = new Uint8Array(w);
        P.keys = new Int32Array(w);
        P.brk = new Uint8Array(w);          // 1 = break flag (gen~ ch 12) in a buffer column merged into this pixel
        P.ys = new Float32Array(w * 4);
    };

    // begin(mins, maxs): start a frame with the already peeked min / max channels; clears the rest.
    P.begin = function (mins, maxs) {
        P.mins = mins; P.maxs = maxs;
        P.bl = P.bm = P.bh = P.firsts = P.lasts = P.ords = P.brkCh = P.tvs = null;
        P.needBands = false; P.haveLine = false;
    };

    // setScale(amp, mid, h, top): y scale of this frame (amp = pixels for amplitude 1.0 incl. display gain,
    // mid = y of the centre line, h = height of the lane the data is clamped to, top = y of the lane's
    // upper edge; default 0 = the whole view, as before).
    P.setScale = function (amp, mid, h, top) {
        P.amp = amp; P.mid = mid; P.h = h; P.top = top || 0;
    };

    // setXRange(c0, span): the buffer columns the view shows: pixel x covers the columns c0 + x * span / w up to
    // c0 + (x + 1) * span / w (default 0, COLS = all columns; a smaller span = zoomed in).
    P.setXRange = function (c0, span) {
        P.c0 = c0; P.span = span;
    };

    // loadExtra(buf, drawMode, wantBands): peek the channels pixel computation needs for this mode:
    // band RMS (unless the ramp is constant), the break flag (Line / Outline / Fill edge), first / last / order
    // (Line only; haveLine stays false if the buffer has only 8 channels). wantTv (optional): also peek the
    // total variation channel (gen~ 0-based ch 12 = 1-based 13); P.tvs stays null (N = 1) if the buffer has no such channel.
    P.loadExtra = function (buf, drawMode, wantBands, wantTv) {
        P.needBands = wantBands;
        if (P.needBands) {
            P.bl = toArray(buf.peek(5, 0, COLS));        // low / mid / high band RMS (gen~ ch 5-7)
            P.bm = toArray(buf.peek(6, 0, COLS));
            P.bh = toArray(buf.peek(7, 0, COLS));
            if (P.bl.length < COLS || P.bm.length < COLS || P.bh.length < COLS) P.needBands = false;
        }
        // break flag (gen~ 0-based ch 11 = 1-based 12);
        P.brkCh = toArray(buf.peek(12, 0, COLS));
        if (P.brkCh.length < COLS) P.brkCh = null;
        if (wantTv) {
            try {
                if (buf.channelcount() >= 13) {
                    P.tvs = toArray(buf.peek(13, 0, COLS));
                    if (P.tvs.length < COLS) P.tvs = null;
                }
            } catch (e) { P.tvs = null; }
        }
        P.haveLine = false;
        if (drawMode === 0) {
            P.firsts = toArray(buf.peek(9, 0, COLS));    // first / last mono sample, order flag (ch 9-11)
            P.lasts = toArray(buf.peek(10, 0, COLS));
            P.ords = toArray(buf.peek(11, 0, COLS));
            P.haveLine = P.firsts.length >= COLS && P.lasts.length >= COLS && P.ords.length >= COLS;   // false if the buffer has only 8 channels
        }
    };

    // compute(xa, xb, w, color): fill yTops / yBots / ys / silent / keys / brk for pixel columns
    // xa..xb-1: min/max over the buffer columns each pixel covers (Line mode also needs the
    // signal order: ys = 4 y values per pixel: first, a, b, last) and the color key (color = js/color/pixel_color.js).
    P.compute = function (xa, xb, w, color) {
        var mid = P.mid, amp = P.amp, h = P.h, top = P.top, bot = top + h;   // clamp range of the lane: top .. bot
        var dMins = P.mins, dMaxs = P.maxs, dBL = P.bl, dBM = P.bm, dBH = P.bh, dBrk = P.brkCh, dTv = P.tvs;
        var yTops = P.yTops, yBots = P.yBots, ys = P.ys, brk = P.brk, silent = P.silent, keys = P.keys;
        var dNeedBands = P.needBands, dHaveLine = P.haveLine, cOff = P.c0, cSpan = P.span;
        for (var x = xa; x < xb; x++) {
            var c0 = Math.min(COLS - 1, Math.floor(cOff + x * cSpan / w));
            var c1 = Math.max(c0 + 1, Math.floor(cOff + (x + 1) * cSpan / w));
            var lo = dMins[c0], hi = dMaxs[c0], bl = 0, bm = 0, bh = 0, cLo = c0, cHi = c0;
            for (var c = c0; c < c1 && c < COLS; c++) {
                if (dMins[c] < lo) { lo = dMins[c]; cLo = c; }
                if (dMaxs[c] > hi) { hi = dMaxs[c]; cHi = c; }
                if (dNeedBands) {
                    if (dBL[c] > bl) bl = dBL[c];
                    if (dBM[c] > bm) bm = dBM[c];
                    if (dBH[c] > bh) bh = dBH[c];
                }
            }
            // overlap N = total variation of the merged columns / their range (>= 1); 1 without a TV channel
            var tvSum = 0, nOv = 1;
            if (dTv) {
                for (var ct = c0; ct < c1 && ct < COLS; ct++) tvSum += dTv[ct];
                nOv = Math.max(1, tvSum / Math.max(hi - lo, 1e-6));
            }
            var bf = 0;
            if (dBrk) for (var cb = c0; cb < c1 && cb < COLS; cb++) if (dBrk[cb] > 0.5) { bf = 1; break; }
            brk[x] = bf;
            var isSilent = Math.max(hi, -lo) < SILENCE;   // |min| and |max| both below -80 dBFS
            silent[x] = isSilent ? 1 : 0;
            keys[x] = isSilent ? -1 : color.key(bl, bm, bh, nOv);
            yTops[x] = Math.max(top, Math.min(bot, mid - hi * amp));   // clamp to the view
            yBots[x] = Math.max(top, Math.min(bot, mid - lo * amp));
            if (dHaveLine) {
                // time order of min vs max: same buffer column -> its order flag, else column order
                var minFirst = (cLo === cHi) ? P.ords[cLo] > 0.5 : cLo < cHi;
                var cl = Math.min(c1, COLS) - 1;
                var vA = minFirst ? lo : hi, vB = minFirst ? hi : lo;
                ys[x * 4] = Math.max(top, Math.min(bot, mid - P.firsts[c0] * amp));
                ys[x * 4 + 1] = Math.max(top, Math.min(bot, mid - vA * amp));
                ys[x * 4 + 2] = Math.max(top, Math.min(bot, mid - vB * amp));
                ys[x * 4 + 3] = Math.max(top, Math.min(bot, mid - P.lasts[cl] * amp));
            } else {
                ys[x * 4] = ys[x * 4 + 1] = yTops[x];   // fallback (Fill/Outline / 8-channel buffer): band
                ys[x * 4 + 2] = ys[x * 4 + 3] = yBots[x];
            }
        }
    };

    return P;
}

if (typeof module !== "undefined") {
    module.exports = { create: create, toArray: toArray, findOnset: findOnset, COLS: COLS, SILENCE: SILENCE };
}
