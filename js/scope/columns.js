/*
 columns.js  --  buffer columns -> per-pixel data (min / max / signal order / color key)

 WHAT   Reads the channels gen~ writes into the scope buffer (see docs/PLAN.md 3.3) and reduces the
        2048 buffer columns to one entry per screen pixel: y of the column min / max, the 4 y values of
        Line mode (first, a, b, last in signal order), a silent flag, the color key and the break flag.
 WHY    This is the only place that knows the buffer channel layout and how columns merge into
        pixels; draw_wave.js only reads the finished per-pixel arrays, so Phase 4 (Mid / Side /
        sidechain lanes) adds more sources here without touching the stroke builders.
 DATA   create() returns one pixel store P (typed arrays are reused every frame, re-allocated only when
        the width changes):
          P.yTops / P.yBots   y of column max / min (clamped to the view)
          P.ys                4 y values per pixel (Line mode); fallback = band top / bottom
          P.silent            1 = pixel below -80 dBFS (not drawn, breaks lines)
          P.keys              color key (-1 for silent), see js/color/pixel_color.js
          P.brk               1 = a buffer column merged into this pixel carries the break flag (transport jump)
        Per frame: P.begin(mins, maxs) -> P.setScale(amp, mid, h) -> P.loadExtra(...) -> P.compute(...).
 CHANNELS (1-based, as Buffer.peek wants them) 1 min, 2 max, 5 / 6 / 7 low / mid / high band RMS, 9 first
        sample, 10 last sample, 11 order flag (1 = min before max), 12 break flag.
 PHASES 3b (Line channels), 3c (band RMS, typed arrays, only needed channels peeked), 3c fix 2 (break
        flag), 3d (moved out of scope_view.js)
*/

var COLS = 2048;             // frames per scope buffer
var SILENCE = 0.0001;        // -80 dBFS: columns quieter than this are not drawn,
                             // so an idle/stopped device shows no moving hairline

// toArray(v): convert whatever peek() returns (number or array) into an array.
function toArray(v) {
    if (v === undefined || v === null) return [];
    return (typeof v === "number") ? [v] : v;
}

// create(): new pixel store (see header)
function create() {
    var P = {
        w: 0, yTops: null, yBots: null, silent: null, keys: null, ys: null, brk: null,
        // per-frame channel data (set by begin / loadExtra)
        mins: null, maxs: null, bl: null, bm: null, bh: null, brkCh: null,
        firsts: null, lasts: null, ords: null,
        needBands: false, haveLine: false,
        amp: 1, mid: 0, h: 0                                   // y scale for this frame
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
        P.bl = P.bm = P.bh = P.firsts = P.lasts = P.ords = P.brkCh = null;
        P.needBands = false; P.haveLine = false;
    };

    // setScale(amp, mid, h): y scale of this frame (amp = pixels for amplitude 1.0 incl. display gain)
    P.setScale = function (amp, mid, h) {
        P.amp = amp; P.mid = mid; P.h = h;
    };

    // loadExtra(buf, drawMode, wantBands): peek the channels pixel computation needs for this mode:
    // band RMS (unless the ramp is constant), the break flag (Line / Outline / Fill edge), first / last / order
    // (Line only; haveLine stays false if the buffer has only 8 channels).
    P.loadExtra = function (buf, drawMode, wantBands) {
        P.needBands = wantBands;
        if (P.needBands) {
            P.bl = toArray(buf.peek(5, 0, COLS));        // low / mid / high band RMS (gen~ ch 5-7)
            P.bm = toArray(buf.peek(6, 0, COLS));
            P.bh = toArray(buf.peek(7, 0, COLS));
            if (P.bl.length < COLS || P.bm.length < COLS || P.bh.length < COLS) P.needBands = false;
        }
        // 3c fix 2: break flag (gen~ 0-based ch 11 = 1-based 12); all modes since Fill got an edge (3d follow-up)
        P.brkCh = toArray(buf.peek(12, 0, COLS));
        if (P.brkCh.length < COLS) P.brkCh = null;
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
        var mid = P.mid, amp = P.amp, h = P.h;
        var dMins = P.mins, dMaxs = P.maxs, dBL = P.bl, dBM = P.bm, dBH = P.bh, dBrk = P.brkCh;
        var yTops = P.yTops, yBots = P.yBots, ys = P.ys, brk = P.brk, silent = P.silent, keys = P.keys;
        var dNeedBands = P.needBands, dHaveLine = P.haveLine;
        for (var x = xa; x < xb; x++) {
            var c0 = Math.floor(x * COLS / w);
            var c1 = Math.max(c0 + 1, Math.floor((x + 1) * COLS / w));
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
            var bf = 0;
            if (dBrk) for (var cb = c0; cb < c1 && cb < COLS; cb++) if (dBrk[cb] > 0.5) { bf = 1; break; }
            brk[x] = bf;
            var isSilent = Math.max(hi, -lo) < SILENCE;   // |min| and |max| both below -80 dBFS
            silent[x] = isSilent ? 1 : 0;
            keys[x] = isSilent ? -1 : color.key(bl, bm, bh);
            yTops[x] = Math.max(0, Math.min(h, mid - hi * amp));   // clamp to the view
            yBots[x] = Math.max(0, Math.min(h, mid - lo * amp));
            if (dHaveLine) {
                // time order of min vs max: same buffer column -> its order flag, else column order
                var minFirst = (cLo === cHi) ? P.ords[cLo] > 0.5 : cLo < cHi;
                var cl = Math.min(c1, COLS) - 1;
                var vA = minFirst ? lo : hi, vB = minFirst ? hi : lo;
                ys[x * 4] = Math.max(0, Math.min(h, mid - P.firsts[c0] * amp));
                ys[x * 4 + 1] = Math.max(0, Math.min(h, mid - vA * amp));
                ys[x * 4 + 2] = Math.max(0, Math.min(h, mid - vB * amp));
                ys[x * 4 + 3] = Math.max(0, Math.min(h, mid - P.lasts[cl] * amp));
            } else {
                ys[x * 4] = ys[x * 4 + 1] = yTops[x];   // fallback (Fill/Outline / 8-channel buffer): band
                ys[x * 4 + 2] = ys[x * 4 + 3] = yBots[x];
            }
        }
    };

    return P;
}

if (typeof module !== "undefined") {
    module.exports = { create: create, toArray: toArray, COLS: COLS, SILENCE: SILENCE };
}
