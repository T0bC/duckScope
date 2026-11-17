/*
 regression.js  --  golden-snapshot regression run for the duckScope scope renderer

 WHAT   Drives scope_view.js through scripted scenarios using only its PUBLIC interface (the Max
        messages buffers / draw / ghost / gain / ramp / grid / xunits / playhead, the mouse handlers
        onidle / onclick / ondrag / onidleout, paint(), onresize()) and records, per frame, a hash
        of every drawing command (main canvas + offscreen tiles + blits) plus all Console lines.
        Prints one JSON document; tools/run_tests.py compares it with test/golden/regression.json.
        Because only the public interface is used, the same scenarios run before and after
        internal refactors.
 WHY    Phase 3d refactor must be a pure refactor: identical commands = identical picture.
 SCENARIOS
   matrix_<incr|full>_r<ramp>_m<mode>_g<ghost>  all 10 ramps x 3 draw modes x Ghost on/off, incremental
        tiles and forced full redraw; frames: ~25 (fill, incremental steps, wrap, freeze, forward and backward jumps)
   invalidate  Gain / Ramp / Draw / window-length changes, resize 420 -> 212 -> 420, buffers rebind, other height
   overlay     hover + pin at fixed mouse positions, edge clamping, Grid on/off, X Units ms, windows 0.5/2/4,
               tempo, Playhead on, Freeze + playhead
   console     210 frames: the "paint avg ... [incr]/[full]" Console lines
   unbound     paint before buffers() (no data)
   fixtures    sine / noise / silence signal kinds in Line / Fill / Outline
 Usage: jsc mocks.js fixtures.js regression.js -- <deviceRoot> [requireMode]
 PHASES 3d.
*/

var ENTRY = "scope_view.js";
var RESULTS = {};
var LOADER = {};         // distinct "modules loaded via ..." Console lines seen (not part of the golden)
var cur = null;          // current scenario record

// begin(kind): fresh buffers + a freshly loaded entry file, buffers bound, size 420x169
function begin(kind) {
    FX.reset(kind);
    TEST.cache = {}; TEST.reqLog = [];
    TEST.nStrokes = 0; TEST.nBlits = 0; TEST.colors = {};
    mgraphics.size = [420, 169];
    mgraphics.cmds = [];
    cur = { frames: [], meta: {} };
    load(TEST.root + ENTRY);
}

// bind(): send the buffers message (as the patch does at loadbang)
function bind() { buffers("s", "m"); }

// frame(metaOpts): publish meta for the current write column, paint once, record the frame
function frame(meta) {
    meta = meta || cur.meta;
    cur.meta = meta;
    FX.setMeta(meta);
    mgraphics.cmds = [];
    paint();
    var c = mgraphics.cmds;
    cur.frames.push({ n: c.length, h: hashStr(c.join("\n")) });
    cur.last = c;
}

// frames(n, step, meta): n frames, each after the writer advanced `step` columns
function frames(n, step, meta) {
    for (var i = 0; i < n; i++) { FX.advance(step); frame(meta); }
}

// finish(name): store the scenario result with summary counters
function finish(name) {
    // the module-loader info line (added in Phase 3d, absent from the golden) is checked separately
    var posts = TEST.posts.filter(function (p) {
        if (p.indexOf("duckScope: modules loaded via") === 0) { LOADER[p] = 1; return false; }
        return true;
    });
    RESULTS[name] = {
        frames: cur.frames, posts: posts,
        strokes: TEST.nStrokes, blits: TEST.nBlits, colors: Object.keys(TEST.colors).length, surfaces: TEST.surfaces
    };
}

// run(name, fn): execute a scenario; an exception is recorded as the result (shows up as a diff)
function run(name, fn) {
    try { fn(); finish(name); }
    catch (e) { RESULTS[name] = { error: String(e) + " " + (e && e.stack ? String(e.stack).split("\n")[0] : "") }; }
}

// Loader failure check (require mode "none": no module can be found): every message and paint must
// still run without an exception; the Console gets one "could not load module" line per module.
if (TEST.reqMode === "none") {
    var failRes = { error: null };
    try {
        begin("kick"); bind(); FX.advance(100); frame(); frame();
        onidle(5, 5); onclick(5, 5); gain(3); ramp(2); draw(1); grid(0); ghost(0); xunits(1); playhead(1); frame();
        onidleout(); bang(); onresize(420, 169); frame();
        failRes.frames = cur.frames.length; failRes.posts = TEST.posts.slice();
    } catch (e) { failRes.error = String(e); }
    print("@@RESULT@@" + JSON.stringify({ mode: "none", loaderFail: failRes }));
    quit();
}

// matrix: ramps x modes x ghost, incremental or full redraw
function matrix(full) {
    for (var r = 0; r < 10; r++) for (var m = 0; m < 3; m++) for (var g = 0; g < 2; g++) {
        run("matrix_" + (full ? "full" : "incr") + "_r" + r + "_m" + m + "_g" + g, function () {
            begin("kick"); bind();
            TEST.failMG = !!full;                  // MGraphics throws -> fallback to full redraw
            ramp(r); draw(m); ghost(g); grid(g ? 1 : 0);
            FX.advance(300); frame({ win: 1 });
            frames(6, 140);                        // incremental steps
            frames(6, 300);                        // crosses the window wrap (2048)
            frame({ win: 1, frozen: true });       // frozen: same column
            FX.jump(1700, true); FX.advance(1); frame();             // forward jump with break flag
            frames(2, 60);
            FX.jump(400, true); FX.advance(1); frame();              // backward jump
            FX.setBreak(401); frames(2, 33);
            FX.jump(398, false); FX.advance(5); frame();             // small backward jump, no flag
        });
    }
}

matrix(false);
matrix(true);

run("invalidate", function () {
    begin("kick"); bind();
    FX.advance(500); frame({ win: 1 });
    frames(2, 100);
    gain(6); frames(2, 80);
    gain(0); frames(1, 80);
    ramp(3); frames(2, 80);
    ramp(0); frames(1, 80);
    draw(1); frames(2, 80);
    draw(2); frames(2, 80);
    draw(0); frames(1, 80);
    frame({ win: 0.5 }); frames(2, 80, { win: 0.5 });     // window length change
    frames(2, 80, { win: 4 });
    mgraphics.size = [212, 169]; onresize(212, 169); frames(3, 90, { win: 4 });
    mgraphics.size = [420, 169]; onresize(420, 169); frames(3, 90, { win: 4 });
    mgraphics.size = [300, 100]; onresize(300, 100); frames(2, 90, { win: 4 });
    mgraphics.size = [420, 169]; onresize(420, 169); frames(2, 90, { win: 4 });
    bind(); frames(2, 90, { win: 4 });                      // buffers rebound
    gain(24); frames(2, 90);                                // clipped display
    gain(-5); frames(1, 90);                                // negative gain clamps
    draw(7); ramp(42); frames(1, 90);                       // out-of-range values clamp
    FX.advance(2048); frame({ win: 1, frozen: true });
});

run("overlay", function () {
    begin("kick"); bind();
    FX.advance(1400); frame({ win: 1 });
    frames(2, 100);
    onidle(100, 60); frame();
    onclick(100, 40); frame();                              // pin at y 40
    onidle(300, 120); frames(1, 50);
    ondrag(415, 165); frame();                              // tooltip near the corner
    onidle(0, 0); frame();
    onidle(-5, 500); frame();                               // outside the view: clamped
    gain(6); frame();                                       // pin moves with gain
    gain(24); frame();                                      // pin outside the view
    gain(0);
    onclick(200, 84.5); frame();                            // unpin
    onclick(200, 84.5); frame();                            // pin on the centre line -> null (no pin)
    onclick(10, 10); frame();                               // pin
    onidleout(); frame();
    onidle(210, 90); xunits(1); frame();                    // X Units ms
    FX.setMeta({ win: 1, tempo: 90 }); frame({ win: 1, tempo: 90 });
    frame({ win: 0.5, tempo: 90 });
    frame({ win: 4, tempo: 140 });
    xunits(0); frame({ win: 0.5 }); frame({ win: 2 }); frame({ win: 4 }); frame({ win: 8 }); frame({ win: 16 });
    grid(0); frame(); grid(1); frame();
    playhead(1); frame(); frames(2, 50);
    frame({ win: 1, frozen: true });                        // frozen: no playhead
    playhead(0); onidleout(); frame();
    mgraphics.size = [212, 169]; onresize(212, 169); onidle(100, 100); onclick(100, 120); frames(2, 70);
    mgraphics.size = [420, 169]; onresize(420, 169); frames(1, 70);
    ghost(0); draw(2); ramp(8); frames(2, 120);
});

run("console", function () {
    begin("kick"); bind();
    FX.advance(100);
    frames(210, 30);                                        // > 2 paint-time lines
});
run("console_full", function () {
    begin("kick"); bind();
    TEST.failMG = true;
    FX.advance(100);
    frames(110, 30);
});

run("unbound", function () {
    begin("kick");                                          // no buffers() yet
    frame(); frame();
    onidle(50, 50); frame();
    bind(); FX.advance(400); frame(); frames(2, 100);
});

["sine", "noise", "silence"].forEach(function (k) {
    [0, 1, 2].forEach(function (m) {
        run("fixtures_" + k + "_m" + m, function () {
            begin(k); bind(); draw(m);
            FX.advance(700); frame({ win: 1 });
            frames(5, 130);
            frames(8, 330);                                  // wrap
            FX.setSweep(1); frames(3, 200);
        });
    });
});

// output: one JSON document between markers (jsc prints everything to stdout)
print("@@RESULT@@" + JSON.stringify({ mode: TEST.reqMode, loader: Object.keys(LOADER), results: RESULTS }));
