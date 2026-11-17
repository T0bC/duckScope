/*
 mocks.js  --  host mocks so duckScope's v8ui JavaScript runs under macOS `jsc` (no Max / Live)

 WHAT   Fake versions of everything the v8ui entry file (scope_view.js) expects from Max:
        mgraphics (main canvas), MGraphics + Image (offscreen tiles), Buffer, post, Date.now,
        autowatch and a require() that loads modules from disk relative to the device folder.
        Every drawing command is RECORDED (not rasterised): regression.js hashes the command
        stream per frame and compares it with test/golden/*.json.
 WHY    Phase 3d refactor must not change behaviour. If the recorded command streams (strokes,
        points, colors, alpha, image blits, text) are identical before and after, the picture is
        identical. Max itself can't run these files, so this is the only automated safety net.
 PHASES 3d: created from the throwaway mocks of the Phase 3c agents (test/legacy-mocks, deleted).

 Loaded first by `tools/run_tests.py`: jsc test/mocks.js test/fixtures.js test/regression.js -- <deviceRoot> [mode]
 Globals defined here: TEST (config + recorder), mgraphics, MGraphics, Image, Buffer, post,
 require, autowatch, Date.now.
*/

// TEST: shared test state. root = device folder (with trailing /), reqMode = how require()
// resolves names (see require below), failMG = make `new MGraphics` throw (tests the
// "incremental drawing unavailable" fallback), posts = Console lines, store = fake buffers.
var TEST = {
    root: (typeof arguments !== "undefined" && arguments[0]) ? String(arguments[0]).replace(/\/?$/, "/") : "./",
    reqMode: (typeof arguments !== "undefined" && arguments[1]) ? String(arguments[1]) : "sub",
    failMG: false,
    posts: [],
    nStrokes: 0,      // strokes issued on any surface (non-triviality check)
    nBlits: 0,        // image blits
    colors: {},       // distinct stroke colors seen on any surface
    store: {},
    cache: {},
    surfaces: 0,
    reqLog: []
};

var autowatch = 0;
// Phase 6 fix 3: fake file layer for the shape library. TEST.fs = {path: json text}; no disk access.
TEST.fs = {};
TEST.failWrite = false;
function Dict() { this.txt = "{}"; }
Dict.prototype.import_json = function (path) { if (!(path in TEST.fs)) throw new Error("no such file"); this.txt = TEST.fs[path]; };
Dict.prototype.export_json = function (path) { if (TEST.failWrite) throw new Error("write denied"); TEST.fs[path] = this.txt; };
Dict.prototype.parse = function (t) { this.txt = t; };
Dict.prototype.stringify = function () { return this.txt; };
// File mock (read-only use by libExists): isopen is true only when the path exists in the TEST.fs fake file system.
function File(path, mode) { this.isopen = (path in TEST.fs); }
File.prototype.close = function () { this.isopen = false; };

var outlets = 0;
// outlet(n, ...): Max outlet; recorded as "n:arg arg ..." in TEST.out (Phase 6: shapeedit messages)
TEST.out = [];
function outlet() { TEST.out.push(Array.prototype.join.call(arguments, " ")); }
Date.now = function () { return 1000000; };   // constant: paint timings are all 0.00, runs are deterministic

// post(...): Max Console line; recorded (trailing newline removed).
function post() {
    TEST.posts.push(Array.prototype.join.call(arguments, "").replace(/\n$/, ""));
}

// r6(v): round numbers to 6 decimals so recorded commands are stable text
function r6(v) {
    return typeof v === "number" ? Math.round(v * 1e6) / 1e6 : v;
}

// hashStr(s): FNV-1a 32 bit, hex
function hashStr(s) {
    var h = 0x811c9dc5;
    for (var i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = (h * 0x01000193) >>> 0; }
    return ("00000000" + h.toString(16)).slice(-8);
}

// makeCtx(w, h): a recording drawing context. cmds = every drawing call as text
// ("name arg arg ..."), in order. Used for the main canvas and for every offscreen MGraphics.
function makeCtx(w, h) {
    var ctx = { size: [w, h], cmds: [], lastColor: "", relative_coords: 1, autofill: 1,
        init: function () {}, redraw: function () {},
        text_measure: function (s) { return [String(s).length * 5, 10]; } };
    ["set_source_rgba", "set_line_width", "set_line_cap", "set_line_join", "move_to", "line_to", "stroke", "fill",
     "rectangle", "arc", "select_font_face", "set_font_size", "show_text"].forEach(function (name) {
        ctx[name] = function () {
            var a = [name];
            for (var i = 0; i < arguments.length; i++) a.push(r6(arguments[i]));
            ctx.cmds.push(a.join(" "));
            if (name === "set_source_rgba") ctx.lastColor = a.slice(1).join(",");
            if (name === "stroke") { TEST.nStrokes++; TEST.colors[ctx.lastColor] = 1; }
        };
    });
    // blit of an offscreen Image: record the arguments and a hash of the image's own commands
    ctx.image_surface_draw = function (im) {
        TEST.nBlits++;
        var a = ["image_surface_draw", "src=" + im.src.size.join("x") + ":" + im.src.cmds.length + ":" + hashStr(im.src.cmds.join("\n"))];
        for (var i = 1; i < arguments.length; i++) a.push(r6(arguments[i]));
        ctx.cmds.push(a.join(" "));
    };
    return ctx;
}

var mgraphics = makeCtx(420, 169);

// MGraphics(w, h): offscreen surface; throws when TEST.failMG (fallback test). Creation is
// recorded on the main canvas so the order of tile creation is part of the golden stream.
function MGraphics(w, h) {
    if (TEST.failMG) throw new Error("no MGraphics");
    TEST.surfaces++;
    mgraphics.cmds.push("new MGraphics " + w + " " + h);
    return makeCtx(w, h);
}

// Image(src): snapshot of an offscreen surface (the mock just keeps a reference; the content
// is hashed at blit time, which equals "what the snapshot would show" because tiles are never
// drawn on after their Image is created).
function Image(src) {
    this.src = src;
    this.size = src.size;
    this.freepeer = function () {};
}

// Buffer(name): fake buffer~ over TEST.store[name] = { frames, chans, d: [Float64Array per channel] }
function Buffer(name) {
    this.name = name;
    this.framecount = function () { return TEST.store[name].frames; };
    this.channelcount = function () { return TEST.store[name].chans; };
    this.peek = function (ch, start, n) { return Array.prototype.slice.call(TEST.store[name].d[ch - 1], start, start + n); };
    this.poke = function (ch, f, v) { TEST.store[name].d[ch - 1][f] = v; };
}

// fileExists(path): true if jsc can read the file
function fileExists(path) {
    try { read(path); return true; } catch (e) { return false; }
}

// resolve(n): map a require() argument to a file path under the device folder, or null.
// Modes imitate the loader patterns of scope_view.js (dot, bare; "sub" kept but no longer a loader pattern):
//   sub  : "js/scope/x.js"  (path relative to the device folder, no ./)  + root-level bare names
//   dot  : "./js/scope/x.js" (leading ./) + root-level bare names
//   bare : "x.js" only, found at the root or in js/* subfolders (Max search path incl. subfolders)
//   none : nothing resolves (loader failure test)
function resolve(n) {
    var root = TEST.root, mode = TEST.reqMode;
    if (mode === "none") return null;
    var isRootBare = n.indexOf("/") < 0;
    if (mode === "sub") {
        if (n.indexOf("./") === 0) return null;
        return fileExists(root + n) ? root + n : null;
    }
    if (mode === "dot") {
        if (isRootBare) return fileExists(root + n) ? root + n : null;
        if (n.indexOf("./") !== 0) return null;
        return fileExists(root + n.substr(2)) ? root + n.substr(2) : null;
    }
    if (mode === "bare") {
        if (!isRootBare) return null;
        var dirs = ["", "js/scope/", "js/color/", "js/shape/"];
        for (var i = 0; i < dirs.length; i++) if (fileExists(root + dirs[i] + n)) return root + dirs[i] + n;
        return null;
    }
    return null;
}

// require(n): CommonJS-style loader (module + exports), cached per file like Max's require.
function require(n) {
    var p = resolve(n);
    if (!p) throw new Error("Cannot find module '" + n + "'");
    if (TEST.cache[p]) return TEST.cache[p].exports;
    var m = { exports: {} };
    TEST.cache[p] = m;
    TEST.reqLog.push(n);
    (new Function("module", "exports", read(p)))(m, m.exports);
    return m.exports;
}
