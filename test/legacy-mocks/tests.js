load("harness.js");
var errs = 0;
function T(name, f) { try { f(); } catch (e) { errs++; print("FAIL " + name + ": " + e + " " + (e.stack || "")); } }

// baseline: grid only (unbound)
function gridBaseline() {
    load(ROOT + "scope_view.js"); mgraphics.size = [420, 169]; resetCounts(); paint();
    return { strokes: C.strokes, lineTos: C.lineTos };
}
// (a) strokes per frame
function runFrames(mode, ghost, forceFull, frames, step) {
    reset(); loadScope(); draw(mode); ghost_(ghost);
    if (forceFull) incrFailed = true;
    var per = [];
    advance(40);
    for (var f = 0; f < frames; f++) {
        advance(step); setMeta(false); resetCounts(); paint();
        per.push({ strokes: C.strokes, lineTos: C.lineTos, tileCreates: C.tileCreates, blits: C.blits });
    }
    return per;
}
function ghost_(g) { ghost(g); }
var base = gridBaseline();
print("grid baseline strokes " + base.strokes + " lineTos " + base.lineTos);
function avg(a, k, from) { var s = 0, n = 0; for (var i = from; i < a.length; i++) { s += a[i][k]; n++; } return s / n; }
var names = ["Line", "Fill", "Outline"];
for (var mode = 0; mode < 3; mode++) for (var g = 1; g >= 0; g--) T("a", function () {
    var inc = runFrames(mode, g, false, 60, 140), full = runFrames(mode, g, true, 60, 140);
    var is = avg(inc, "strokes", 1) - base.strokes, fs = avg(full, "strokes", 1) - base.strokes;
    var il = avg(inc, "lineTos", 1) - base.lineTos, fl = avg(full, "lineTos", 1) - base.lineTos;
    print(names[mode] + " ghost" + g + ": strokes/frame incr " + is.toFixed(1) + " full " + fs.toFixed(1) + " ratio " + (fs / is).toFixed(2) +
        " | line_to incr " + il.toFixed(0) + " full " + fl.toFixed(0) + " ratio " + (fl / il).toFixed(2) +
        " | tiles/frame " + avg(inc, "tileCreates", 1).toFixed(1) + " blits " + avg(inc, "blits", 1).toFixed(1));
});

// (b) incremental == full redraw of the same buffer
function segsOfTiles() { var r = []; for (var i = 0; i < tiles.length; i++) r.push(tiles[i] ? JSON.stringify(tiles[i].src.segs) : "null"); return r; }
for (var mode = 0; mode < 3; mode++) T("b" + mode, function () {
    reset(); loadScope(); draw(mode); ghost(1); grid(0);
    advance(40);
    for (var f = 0; f < 60; f++) { advance(f % 5 === 0 ? 33 : 140); setMeta(false); paint(); }
    var inc = segsOfTiles();
    // direct full redraw (fallback path) segments, absolute x
    var savedTiles = tiles; dirtyAll = true; paint(); var fullT = segsOfTiles();
    var mism = 0; for (var i = 0; i < inc.length; i++) if (inc[i] !== fullT[i]) { mism++; print("  tile " + i + " colNow " + colNow + " wp " + Math.floor(colNow*420/2048)); }
    print("b " + names[mode] + ": tiles " + inc.length + ", incremental vs all-tiles rebuild mismatches " + mism);
    if (mism) throw new Error("mismatch");
    // compare to the legacy direct full draw: every tile segment (x shifted back) must exist in it
    var dirsegs = {};
    mgraphics.segs = []; incrFailed = true; paint(); incrFailed = false;
    mgraphics.segs = mgraphics.segs.map(function (s) { var c = s[0].split(","); c[3] = "1"; return [c.join(",")].concat(s.slice(1)); });
    mgraphics.segs.forEach(function (s) { dirsegs[s.join("|")] = 1; });
    var bad = 0, tot = 0;
    for (i = 0; i < tiles.length; i++) if (tiles[i]) {
        tiles[i].src.segs.forEach(function (s) {
            if (s[1] === s[3] && s[2] === s[4]) return; tot++; var k = [s[0], r4(s[1] + i * TILE), s[2], r4(s[3] + i * TILE), s[4]].join("|");
            if (!dirsegs[k]) bad++;
        });
    }
    // reverse: each direct segment lying inside some tile's own columns must be in that tile
    var missing = 0, chk = 0;
    mgraphics.segs.forEach(function (s) {
        
        for (var j = 0; j < tiles.length; j++) {
            var x0 = j * TILE, x1 = Math.min(420, x0 + TILE);
            var mnx = Math.min(s[1], s[3]), mxx = Math.max(s[1], s[3]);
            if (mnx >= x0 - 0.25 && mxx <= x1 + 0.25 && mxx - mnx >= 0 && mnx < x1 - 1 && mxx > x0 + 1 && (mnx >= x0 && mxx <= x1)) {
                chk++;
                var ok = tiles[j] && tiles[j].src.segs.some(function (t) { return t[0] === s[0] && r4(t[1] + x0) === s[1] && t[2] === s[2] && r4(t[3] + x0) === s[3] && t[4] === s[4]; });
                if (!ok) missing++;
            }
        }
    });
    print("b " + names[mode] + ": tile segs not in legacy draw " + bad + "/" + tot + "; legacy segs (alpha1) inside a tile missing there " + missing + "/" + chk);
    if (bad || missing) throw new Error("legacy mismatch");
});

// (c) wrap, invalidation triggers
T("c", function () {
    reset(); loadScope(); advance(2000);
    for (var f = 0; f < 20; f++) { advance(140); setMeta(false); paint(); }   // wraps
    mgraphics.size = [212, 169]; setMeta(false); paint(); advance(100); setMeta(false); paint();
    mgraphics.size = [420, 169]; paint();
    gain(12); paint(); ramp(3); paint(); draw(1); paint(); draw(2); paint(); draw(0); paint();
    store.m.d[0][1] = 2; advance(10); setMeta(false); store.m.d[0][1] = 2; paint();       // window change
    colNow = 300; setMeta(false); paint();                                                 // jump
    advance(5); setMeta(false); paint();
    // frozen + stopped: no strokes
    setMeta(true); paint(); resetCounts(); paint(); var s1 = C.strokes; 
    print("c: idle frame (same column) strokes " + (s1) + " (grid only baseline " + base.strokes + "), tile creates " + C.tileCreates);
    if (C.tileCreates !== 0 || s1 > base.strokes + 1) throw new Error("idle frame redrew");
    // jump detection
    dirtyAll = false; prevCol = 100; colNow = 1500; setMeta(false); paint(); 
    print("c: all invalidation triggers ran; posts: " + posts.filter(function (p) { return /unavail|fail/i.test(p); }).length);
});
// fallback
T("fallback", function () {
    reset(); loadScope(); failMG = true; advance(100); setMeta(false); paint(); paint(); failMG = false;
    print("fallback: " + posts.filter(function (p) { return /incremental/.test(p); }).join(" / ") + " incrFailed=" + incrFailed);
    if (!incrFailed) throw new Error("no fallback");
    for (var i = 0; i < 100; i++) { advance(10); setMeta(false); paint(); }
    print(posts.filter(function (p) { return /paint avg/.test(p); }).slice(-1)[0]);
});
// (d) all ramps x modes x ghost
var runs = 0;
for (var r = 0; r < 10; r++) for (var m = 0; m < 3; m++) for (var g = 0; g < 2; g++) T("d", function () {
    reset(); loadScope(); ramp(r); draw(m); ghost(g); gain(r); advance(300);
    for (var f = 0; f < 8; f++) { advance(200); setMeta(f === 6); paint(); }
    runs++;
});
print("d: " + runs + " runs");
// paint line
reset(); loadScope(); advance(50); for (var i = 0; i < 100; i++) { advance(40); setMeta(false); paint(); }
print(posts.filter(function (p) { return /paint avg/.test(p); }).join("\n"));
print(errs ? "ERRORS " + errs : "ALL OK");
