/*
 fixtures.js  --  synthetic scope buffers for the regression tests

 WHAT   Builds the buffer contents gen~ would write: 2048 columns x 13
        channels (0-based: 0 min, 1 max, 4/5/6 low/mid/high band RMS, 8 first, 9 last,
        10 order flag, 11 break flag, 12 total variation = sum of |sample steps|; 2026-11-17 screen-blend emulation) plus the meta buffer (current column, window beats,
        playing, frozen, tempo). Signals are deterministic (own PRNG, no Math.random).
 WHY    The renderer is tested against fixed inputs so any change in its drawing output shows up.
        The signals contain kick-like sines, noise bursts, silence, hue changes across the width,
        and transport jumps with break flags.
 a second buffer TEST.store.side (Side signal, same layout) is written alongside Mid.
 a third buffer TEST.store.sc (sidechain audio, same layout): kick-like decaying sine bursts on every
 beat quarter (every 512 columns), silent in between; deterministic, no rnd() -> existing fixture data unchanged.
 PHASES 4b-2 (sc buffer), 4a (side buffer), 3d (colour/band shapes are chosen so every ramp and Band Mix produce many distinct colors).

 Globals: FX = { reset, setKind, advance, jump, setMeta, ... } (needs TEST from mocks.js).
*/

var FX = (function () {
    var COLS = 2048;
    var S = null, M = null;          // scope buffer arrays, meta array
    var SD = null;                   // side buffer arrays: same 13-channel layout as S
    var SC = null;                   // sidechain buffer arrays: same 13-channel layout as S
    var clipThr = 0, clipDelta = false;   // clipper emulation of writeCol: threshold (linear, 0 = off) and Delta
    var colNow = 0, sweepNo = 0, kind = "kick", seed = 12345;

    // rnd(): deterministic uniform 0..1 (LCG)
    function rnd() { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; }

    // mk(frames, chans): zeroed buffer record
    function mk(frames, chans) {
        var d = [];
        for (var i = 0; i < chans; i++) d.push(new Float64Array(frames));
        return { frames: frames, chans: chans, d: d };
    }

    // sig(c, sub, sweep): mono sample for sub-sample `sub` (0..7) of column c in sweep number `sweep`
    function sig(c, sub, sweep) {
        var t = c + sub / 8, v;
        if (kind === "silence") return 0;
        if (kind === "sine") return 0.5 * Math.sin(t * 2 * Math.PI / 37) * (1 - 0.2 * (sweep % 3));
        if (kind === "noise") return (rnd() * 2 - 1) * (0.1 + 0.8 * Math.abs(Math.sin(t / 300))) ;
        // "kick": decaying sine, noise burst around 1200..1300, silent tail after 1500, amplitude varies per sweep
        var a = (0.9 - 0.15 * (sweep % 3)) * Math.exp(-t / 300);
        v = a * Math.sin(t * 2 * Math.PI / 40);
        if (t > 1200 && t < 1300) v += 0.5 * (Math.sin(t * 1234.5) * Math.cos(t * 777.7));
        if (t > 1500) v = 0;
        return v;
    }

    // sideSig(c, sub, sweep): Side sample. Deterministic, uses NO rnd() (so the Mid fixtures and their golden
    // frames are untouched) and differs visibly from Mid: other frequency, ~0.4 x level, a burst around 600..700
    // and a different silent tail (silent from 1700); the "silence" kind stays silent.
    function sideSig(c, sub, sweep) {
        var t = c + sub / 8;
        if (kind === "silence") return 0;
        var v = 0.4 * (0.8 - 0.1 * (sweep % 3)) * Math.sin(t * 2 * Math.PI / 23 + 1) * (0.5 + 0.5 * Math.cos(t / 400));
        if (t > 600 && t < 700) v += 0.25 * (Math.sin(t * 321.7) * Math.cos(t * 55.5));
        if (t > 1700) v = 0;
        return v;
    }

    // scSig(c, sub, sweep): sidechain sample: a kick every 512 columns = a decaying sine burst (50 / 18
    // columns per cycle), level changes a little per sweep, silent from 330 columns after each kick. NO rnd().
    function scSig(c, sub, sweep) {
        if (kind === "silence") return 0;
        var t = (c % 512) + sub / 8;
        if (t > 330) return 0;
        return (0.95 - 0.1 * (sweep % 3)) * Math.exp(-t / 90) * Math.sin(t * 2 * Math.PI / 18 + 0.4 * Math.sin(t / 12));
    }

    // writeSc(c, sweep): write column c of the sc buffer exactly like writeCol does for Mid (same channels); bands:
    // low-heavy (a kick) and a high click right at the kick onset
    function writeSc(c, sweep) {
        var mn = 9, mx = -9, first = 0, last = 0, imn = 0, imx = 0, tv = 0, prev = 0;
        for (var k = 0; k < 8; k++) {
            var v = scSig(c, k, sweep);
            if (k === 0) first = v;
            if (k > 0) tv += Math.abs(v - prev);
            prev = v; last = v;
            if (v < mn) { mn = v; imn = k; }
            if (v > mx) { mx = v; imx = k; }
        }
        var lvl = Math.max(Math.abs(mn), Math.abs(mx));
        var on = lvl > 1e-6 ? 1 : 0, t = c % 512;
        SC.d[0][c] = mn; SC.d[1][c] = mx;
        SC.d[4][c] = on * lvl * 0.9;
        SC.d[5][c] = on * lvl * (0.3 + 0.2 * Math.sin(c * 0.05));
        SC.d[6][c] = on * lvl * (t < 20 ? 0.8 : 0.1);
        SC.d[8][c] = first; SC.d[9][c] = last; SC.d[10][c] = imn < imx ? 1 : 0;
        SC.d[11][c] = 0;
        SC.d[12][c] = on ? Math.max(mx - mn, tv) : 0;
    }

    // writeSide(c, sweep): write column c of the side buffer exactly like writeCol does for Mid (same channels)
    function writeSide(c, sweep) {
        var mn = 9, mx = -9, first = 0, last = 0, imn = 0, imx = 0, tv = 0, prev = 0;
        for (var k = 0; k < 8; k++) {
            var v = sideSig(c, k, sweep);
            if (k === 0) first = v;
            if (k > 0) tv += Math.abs(v - prev);
            prev = v; last = v;
            if (v < mn) { mn = v; imn = k; }
            if (v > mx) { mx = v; imx = k; }
        }
        var lvl = Math.max(Math.abs(mn), Math.abs(mx));
        var on = lvl > 1e-6 ? 1 : 0;
        SD.d[0][c] = mn; SD.d[1][c] = mx;
        SD.d[4][c] = on * lvl * (0.5 + 0.5 * Math.sin(c * 0.017 + 3));    // other band mix than Mid: other hues
        SD.d[5][c] = on * lvl * (0.5 + 0.5 * Math.sin(c * 0.025));
        SD.d[6][c] = on * lvl * (0.5 + 0.5 * Math.sin(c * 0.041 + 1)) * (c > 600 && c < 700 ? 1 : 0.3);
        SD.d[8][c] = first; SD.d[9][c] = last; SD.d[10][c] = imn < imx ? 1 : 0;
        SD.d[11][c] = 0;
        var span = mx - mn;
        SD.d[12][c] = on ? Math.max(span, tv) * ((c > 600 && c < 700) ? 12 : 1) : 0;
    }

    // writeCol(c, sweep): write column c like gen~ would (min, max, bands, first, last, order flag)
    function writeCol(c, sweep) {
        var mn = 9, mx = -9, first = 0, last = 0, imn = 0, imx = 0, tv = 0, prev = 0;
        for (var k = 0; k < 8; k++) {
            var v = sig(c, k, sweep);
            if (k === 0) first = v;
            if (k > 0) tv += Math.abs(v - prev);
            prev = v;
            last = v;
            if (v < mn) { mn = v; imn = k; }
            if (v > mx) { mx = v; imx = k; }
        }
        var lvl = Math.max(Math.abs(mn), Math.abs(mx));
        var on = lvl > 1e-6 ? 1 : 0;
        // band RMS: slowly varying mixes so hue changes across the width (silence -> 0)
        S.d[0][c] = mn; S.d[1][c] = mx;
        S.d[4][c] = on * lvl * (0.55 + 0.45 * Math.sin(c * 0.013));
        S.d[5][c] = on * lvl * (0.5 + 0.5 * Math.sin(c * 0.021 + 1));
        S.d[6][c] = on * lvl * (0.5 + 0.5 * Math.sin(c * 0.034 + 2)) * (c > 1200 && c < 1300 ? 1 : 0.3);
        S.d[8][c] = first; S.d[9][c] = last; S.d[10][c] = imn < imx ? 1 : 0;
        S.d[11][c] = 0;
        // total variation: 8 coarse samples under-count real density, so scale it: noise (kind "noise" / kick burst) is
        // ~dense (x 12 = ~ 12 sweeps over the range), smooth sines stay ~ 1 sweep (TV = span)
        var span = mx - mn;
        var dense = (kind === "noise" || (kind === "kick" && c > 1200 && c < 1300)) ? 12 : 1;
        S.d[12][c] = on ? Math.max(span, tv) * dense : 0;
        // ch 8 (0-based 7) = applied duck gain:
        // a pump-like dip after every trigger (0 at the trigger, back to 1 after 300 columns). Not read by old scenarios.
        S.d[7][c] = Math.min(1, Math.pow((c % 512) / 300, 0.5));
        if (clipThr > 0) {   // clipper: ch 2 / 3 = pre-clip min / max (1.5 x the signal, 0 with Delta), ch 0 / 1 = clipped output
            S.d[2][c] = clipDelta ? 0 : mn * 1.5; S.d[3][c] = clipDelta ? 0 : mx * 1.5;
            S.d[0][c] = Math.max(-clipThr, Math.min(clipThr, mn * 1.5)); S.d[1][c] = Math.max(-clipThr, Math.min(clipThr, mx * 1.5));
        }
        writeSide(c, sweep);
        writeSc(c, sweep);
    }

    var fx = {
        COLS: COLS,
        // reset(k): fresh buffers + posts, signal kind k ("kick", "sine", "noise", "silence")
        reset: function (k) {
            clipThr = 0; clipDelta = false;
            kind = k || "kick"; seed = 12345; colNow = 0; sweepNo = 0;
            TEST.store.shape = mk(1024, 1); TEST.store.s = mk(COLS, 13); TEST.store.m = mk(5, 1); TEST.store.side = mk(COLS, 13); TEST.store.sc = mk(COLS, 13);
            S = TEST.store.s; M = TEST.store.m.d[0]; SD = TEST.store.side; SC = TEST.store.sc;
            TEST.posts = []; TEST.surfaces = 0; TEST.failMG = false;
        },
        // advance(n): gen~ writes n columns from the write position (wraps at 2048)
        advance: function (n) {
            for (var i = 0; i < n; i++) {
                writeCol(colNow, sweepNo);
                colNow++;
                if (colNow >= COLS) { colNow = 0; sweepNo++; }
            }
        },
        // jump(c, flag): transport jump: write position moves to c; flag = set break flag 1 on c and c-1
        jump: function (c, flag) {
            colNow = c;
            if (flag) {
                S.d[11][c] = 1; S.d[11][(c + COLS - 1) % COLS] = 1;
                SD.d[11][c] = 1; SD.d[11][(c + COLS - 1) % COLS] = 1;     // gen~ flags Side with the same column clock
                SC.d[11][c] = 1; SC.d[11][(c + COLS - 1) % COLS] = 1;     // ... and the sidechain
            }
        },
        // setMeta(o): publish meta {win, frozen, tempo, playing, meter:[pk, rms, lufs], clip:[gr, tp], sr}; column = current write position
        setMeta: function (o) {
            o = o || {};
            M[0] = colNow; M[1] = o.win === undefined ? 1 : o.win; M[2] = o.playing === undefined ? 1 : o.playing;
            M[3] = o.frozen ? 1 : 0; M[4] = o.tempo === undefined ? 120 : o.tempo;
            if (o.meter) {   // o.meter = [peak, rms, lufs] dB -> meta frames 5..7 (buffer grows to 16 frames)
                if (M.length < 16) { var nm = new Float64Array(16); nm.set(M); TEST.store.m.d[0] = nm; TEST.store.m.frames = 16; M = nm; }
                for (var i = 0; i < 3; i++) M[5 + i] = o.meter[i];
            }
            if (o.sr) {   // o.sr = sample rate in Hz -> meta frame 10
                if (M.length < 16) { var nm3 = new Float64Array(16); nm3.set(M); TEST.store.m.d[0] = nm3; TEST.store.m.frames = 16; M = nm3; }
                M[10] = o.sr;
            }
            if (o.clip) {   // o.clip = [gain reduction dB, true peak dBTP] -> meta frames 8, 9
                if (M.length < 16) { var nm2 = new Float64Array(16); nm2.set(M); TEST.store.m.d[0] = nm2; TEST.store.m.frames = 16; M = nm2; }
                M[8] = o.clip[0]; M[9] = o.clip[1];
            }
        },
        // setClip(thr, delta): columns written from now on carry pre-clip data (thr = linear threshold, 0 = off)
        setClip: function (thr, delta) { clipThr = thr; clipDelta = !!delta; },
        col: function () { return colNow; },
        // setSweep(n): sweep number (changes the kick amplitude of later columns)
        setSweep: function (n) { sweepNo = n; },
        // setCol(c): move the write position without flags
        setCol: function (c) { colNow = c; },
        // scrambleFrom(c): overwrite columns c..2047 with another sweep + offset so old / new data differ
        scrambleFrom: function (c) {
            for (var i = c; i < COLS; i++) writeCol(i, 2);
            for (i = c; i < COLS; i++) { S.d[0][i] -= 0.15; S.d[1][i] += 0.15; SD.d[0][i] -= 0.1; SD.d[1][i] += 0.1; SC.d[0][i] -= 0.05; SC.d[1][i] += 0.05; }
        },
        // setBreak(c): set the break flag (channel 12) of column c
        setBreak: function (c) { S.d[11][c] = 1; SD.d[11][c] = 1; SC.d[11][c] = 1; }
    };
    return fx;
})();
