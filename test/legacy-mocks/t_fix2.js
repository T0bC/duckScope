// Phase 3c fix round 2 checks (ghost alpha 1, break flag, backward jump). Run: jsc t_fix2.js
load("harness.js");
var errs = 0;
function T(n, f) { try { f(); } catch (e) { errs++; print("FAIL " + n + ": " + e); } }
function segsOfTiles() { var r = []; for (var i = 0; i < tiles.length; i++) r.push(tiles[i] ? JSON.stringify(tiles[i].src.segs) : "null"); return r; }
// (1) ghost alpha: record alpha of every blit and every direct-draw stroke
T("1", function () {
    var alphas = {};
    var origBlit = mgraphics.image_surface_draw;
    mgraphics.image_surface_draw = function (im, sx, sy, sw, sh, dx, dy, dw, dh) { var k = "blit a=" + this.col[3]; alphas[k] = (alphas[k] || 0) + 1; alphas.minX = Math.min(alphas.minX === undefined ? 1e9 : alphas.minX, dx); alphas.maxX = Math.max(alphas.maxX || 0, dx + dw); };
    for (var g = 1; g >= 0; g--) {
        alphas = {}; reset(); loadScope(); draw(0); ghost(g); grid(0); advance(2048); colNow = 800; paint(); advance(1); setMeta(false); paint();
        print("1) incr ghost" + g + ": " + JSON.stringify(alphas) + " playhead px ~" + Math.floor(colNow * 420 / 2048));
    }
    // full redraw path: segment alphas on main canvas
    for (g = 1; g >= 0; g--) {
        reset(); loadScope(); incrFailed = true; draw(0); ghost(g); grid(0); advance(2048); colNow = 800; setMeta(false); mgraphics.segs = []; paint();
        var al = {}, maxx = 0; mgraphics.segs.forEach(function (s) { var a = s[0].split(",")[3]; al[a] = 1; if (s[1] !== 0) maxx = Math.max(maxx, s[3]); });
        print("1) full ghost" + g + ": alphas " + Object.keys(al).join(",") + " max x " + maxx.toFixed(1));
    }
});
// (2) break flag
function lineSegs(mode) { reset(); loadScope(); draw(mode); ghost(1); grid(0); advance(2048); store.m.d[0][0] = 2047; return null; }
T("2", function () {
    var N = 1000, px = Math.floor(N * 420 / 2048);   // 205
    [0, 2].forEach(function (mode) {
        var res = {};
        [0, 1].forEach(function (flag) {
            reset(); loadScope(); draw(mode); ghost(1); grid(0);
            advance(2048);
            // unrelated data right of N: other sweep / amplitude
            for (var c = N; c < 2048; c++) writeCol(c, 2);
            for (c = N; c < 2048; c++) for (var k = 0; k < 2; k++) store.s.d[k][c] += (k ? 0.3 : -0.3) * 0.5;
            store.s.d[11][N] = flag;
            setMeta(false); mgraphics.size = [420, 169]; paint();
            var segs = []; tiles.forEach(function (t, i) { if (t) t.src.segs.forEach(function (s) { segs.push([s[0], r4(s[1] + i * TILE), s[2], r4(s[3] + i * TILE), s[4]].join("|")); }); });
            res[flag] = segs;
        });
        var onlyNoFlag = res[0].filter(function (s) { return res[1].indexOf(s) < 0; });
        var onlyFlag = res[1].filter(function (s) { return res[0].indexOf(s) < 0; });
        print("2) mode " + mode + " px(N)=" + px + ": segs without flag " + res[0].length + ", with flag " + res[1].length + "; only-without-flag: " + JSON.stringify(onlyNoFlag) + "; only-with-flag: " + onlyFlag.length);
        if (onlyNoFlag.length !== (mode === 0 ? 1 : 2) || onlyFlag.some(function (q) { var p = q.split("|"); return p[1] !== p[3] || p[2] !== p[4]; }) || onlyFlag.length > 1) throw new Error("expected exactly the connector(s) removed");
        // mode 0: removed seg is vertical at x = px (connector between pixel px-1 and px)
        onlyNoFlag.forEach(function (s) { var p = s.split("|"); if (mode === 0 && (+p[1] !== px || +p[3] !== px)) throw new Error("not the connector at px"); if (mode === 2 && Math.abs(+p[3] - (px + 0.5)) > 1e-6) throw new Error("outline seg not at px"); });
    });
});
// (3) incremental == full incl. backward jump (small and large) and flag columns
T("3", function () {
    [0, 1, 2].forEach(function (mode) {
        reset(); loadScope(); draw(mode); ghost(1); grid(0); advance(40);
        var jumps = [-1, 140, 140, 1200, -1, 140, 140, 300, 140];   // -1 = ordinary 140; positive 1200/300 = backward jump to colNow = value
        for (var f = 0; f < 30; f++) {
            if (f === 8) { colNow = 400; store.s.d[11][400] = 1; }          // backward jump, flagged
            if (f === 15) { colNow = 1700; store.s.d[11][1700] = 1; store.s.d[11][ 1500 ] = 1; }     // forward jump
            if (f === 22) { colNow = 1650; store.s.d[11][1650] = 1; }       // small backward jump
            advance(f % 4 === 0 ? 33 : 140); setMeta(false); paint();
        }
        var inc = segsOfTiles(); dirtyAll = true; paint(); var full = segsOfTiles();
        var mism = 0; for (var i = 0; i < inc.length; i++) if (inc[i] !== full[i]) mism++;
        print("3) mode " + mode + ": incremental vs rebuild mismatches " + mism);
        if (mism) throw new Error("mismatch");
    });
});
// (4) all ramps x modes x ghost
T("4", function () {
    var n = 0;
    for (var r = 0; r < 10; r++) for (var m = 0; m < 3; m++) for (var g = 0; g < 2; g++) {
        reset(); loadScope(); ramp(r); draw(m); ghost(g); advance(300); store.s.d[11][500] = 1;
        for (var f = 0; f < 8; f++) { advance(200); setMeta(f === 6); paint(); } n++;
    }
    print("4) runs " + n);
});
print(errs ? "ERRORS " + errs : "FIX2 ALL OK");
