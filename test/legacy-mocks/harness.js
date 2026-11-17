// Mock harness for scope_view.js under jsc.
var ROOT = "/Users/tmc5/Music/01_Live/dev-m4l/duckScope/";
var posts = [];
function post() { posts.push(Array.prototype.join.call(arguments, "")); }
var autowatch = 0;
function require(n) {
    var m = { exports: {} };
    (new Function("module", "exports", read(ROOT + n)))(m, m.exports);
    return m.exports;
}
var C = { strokes: 0, lineTos: 0, tileCreates: 0, blits: 0, strokesTile: 0 };
var failMG = false;
function r4(v) { return Math.round(v * 1e4) / 1e4; }
function makeCtx(w, h, isTile) {
    var c = { size: [w, h], segs: [], isTile: isTile, col: [0, 0, 0, 1], path: [], cur: null, lw: 1,
        relative_coords: 1, autofill: 1,
        init: function () {}, redraw: function () {},
        set_source_rgba: function (r, g, b, a) { this.col = [r4(r), r4(g), r4(b), r4(a)]; },
        set_line_width: function () {}, set_line_cap: function () {}, set_line_join: function () {},
        move_to: function (x, y) { this.cur = [x, y]; },
        line_to: function (x, y) { C.lineTos++; if (this.cur) this.path.push([this.col.join(","), r4(this.cur[0]), r4(this.cur[1]), r4(x), r4(y)]); this.cur = [x, y]; },
        stroke: function () { C.strokes++; if (isTile) C.strokesTile++; for (var i = 0; i < this.path.length; i++) this.segs.push(this.path[i]); this.path = []; this.cur = null; },
        fill: function () { this.path = []; },
        rectangle: function () {}, select_font_face: function () {}, set_font_size: function () {},
        move_to_: 0, show_text: function () {}, text_measure: function () { return [40, 10]; },
        image_surface_draw: function () { C.blits++; }
    };
    return c;
}
var mgraphics = makeCtx(420, 169, false);
function MGraphics(w, h) { if (failMG) throw new Error("no MGraphics"); C.tileCreates++; return makeCtx(w, h, true); }
function Image(src) { this.src = src; this.size = src.size; this.freepeer = function () {}; }
var store = {};
function Buffer(name) {
    this.name = name;
    this.framecount = function () { return store[name].frames; };
    this.channelcount = function () { return store[name].chans; };
    this.peek = function (ch, start, n) { var d = store[name].d[ch - 1]; return Array.prototype.slice.call(d, start, start + n); };
    this.poke = function (ch, f, v) { store[name].d[ch - 1][f] = v; };
}
function mk(frames, chans) { var d = []; for (var i = 0; i < chans; i++) d.push(new Float64Array(frames)); return { frames: frames, chans: chans, d: d }; }
store.s = mk(2048, 12); store.m = mk(8, 1);
store.m.d = [new Float64Array(8)];
// meta is 8x1 (8 frames, 1 channel): peek(1, 0, 5)
// synthetic signal: kick-like decaying 55 Hz sine + noise burst, amplitude depends on sweep
var sweepAmp = 1;
function sig(col, sub, sweep) {
    var t = (col + sub / 8);
    var a = (0.9 - 0.15 * (sweep % 3)) * Math.exp(-t / 300);
    var v = a * Math.sin(t * 2 * Math.PI / 40);
    if (t > 1200 && t < 1300) v += 0.5 * (Math.sin(t * 1234.5) * Math.cos(t * 777.7));
    if (t > 1500) v = 0;                      // silence tail
    return v;
}
function writeCol(c, sweep) {
    var d = store.s.d, mn = 9, mx = -9, first = 0, last = 0, imn = 0, imx = 0, e = 0, eh = 0;
    for (var k = 0; k < 8; k++) {
        var v = sig(c, k, sweep);
        if (k === 0) first = v; last = v;
        if (v < mn) { mn = v; imn = k; }
        if (v > mx) { mx = v; imx = k; }
        e += v * v;
    }
    var hi = (c > 1200 && c < 1300) ? 0.5 : 0;
    d[0][c] = mn; d[1][c] = mx; d[4][c] = Math.sqrt(e / 8) * (hi ? 0.5 : 1); d[5][c] = hi ? 0.3 : 0.02; d[6][c] = hi;
    d[8][c] = first; d[9][c] = last; d[10][c] = imn < imx ? 1 : 0;
}
var colNow = 0, sweepNo = 0;
function advance(n) {          // gen~ writes n columns, wrapping
    for (var i = 0; i < n; i++) { writeCol(colNow, sweepNo); colNow++; if (colNow >= 2048) { colNow = 0; sweepNo++; } }
}
function setMeta(frozen) { store.m.d[0][0] = colNow; store.m.d[0][1] = 1; store.m.d[0][2] = 1; store.m.d[0][3] = frozen ? 1 : 0; store.m.d[0][4] = 120; }
function loadScope() { load(ROOT + "scope_view.js"); buffers("s", "m"); mgraphics.size = [420, 169]; }
function resetCounts() { C.strokes = C.lineTos = C.tileCreates = C.blits = C.strokesTile = 0; }
function reset() { colNow = 0; sweepNo = 0; for (var i = 0; i < 12; i++) store.s.d[i].fill(0); store.m.d[0].fill(0); posts = []; }
