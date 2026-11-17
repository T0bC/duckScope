/*
 fixtures.js  --  synthetic scope buffers for the regression tests

 WHAT   Builds the buffer contents gen~ would write (see docs/PLAN.md 3.3): 2048 columns x 13
        channels (0-based: 0 min, 1 max, 4/5/6 low/mid/high band RMS, 8 first, 9 last,
        10 order flag, 11 break flag, 12 total variation = sum of |sample steps|; 2026-11-17 screen-blend emulation) plus the meta buffer (current column, window beats,
        playing, frozen, tempo). Signals are deterministic (own PRNG, no Math.random).
 WHY    The renderer is tested against fixed inputs so any change in its drawing output shows up.
        The signals contain kick-like sines, noise bursts, silence, hue changes across the width,
        and transport jumps with break flags.
 PHASES 3d (colour/band shapes are chosen so every ramp and Band Mix produce many distinct colors).

 Globals: FX = { reset, setKind, advance, jump, setMeta, ... } (needs TEST from mocks.js).
*/

var FX = (function () {
    var COLS = 2048;
    var S = null, M = null;          // scope buffer arrays, meta array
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
    }

    var fx = {
        COLS: COLS,
        // reset(k): fresh buffers + posts, signal kind k ("kick", "sine", "noise", "silence")
        reset: function (k) {
            kind = k || "kick"; seed = 12345; colNow = 0; sweepNo = 0;
            TEST.store.s = mk(COLS, 13); TEST.store.m = mk(8, 1);
            S = TEST.store.s; M = TEST.store.m.d[0];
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
            if (flag) { S.d[11][c] = 1; S.d[11][(c + COLS - 1) % COLS] = 1; }
        },
        // setMeta(o): publish meta {win, frozen, tempo, playing}; column = current write position
        setMeta: function (o) {
            o = o || {};
            M[0] = colNow; M[1] = o.win === undefined ? 1 : o.win; M[2] = o.playing === undefined ? 1 : o.playing;
            M[3] = o.frozen ? 1 : 0; M[4] = o.tempo === undefined ? 120 : o.tempo;
        },
        col: function () { return colNow; },
        // setSweep(n): sweep number (changes the kick amplitude of later columns)
        setSweep: function (n) { sweepNo = n; },
        // setCol(c): move the write position without flags
        setCol: function (c) { colNow = c; },
        // scrambleFrom(c): overwrite columns c..2047 with another sweep + offset so old / new data differ
        scrambleFrom: function (c) {
            for (var i = c; i < COLS; i++) writeCol(i, 2);
            for (i = c; i < COLS; i++) { S.d[0][i] -= 0.15; S.d[1][i] += 0.15; }
        },
        // setBreak(c): set the break flag (channel 12) of column c
        setBreak: function (c) { S.d[11][c] = 1; }
    };
    return fx;
})();
