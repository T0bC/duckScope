/*
 regression.js  --  golden-snapshot regression run for the duckScope scope renderer

 WHAT   Drives scope_view.js through scripted scenarios using only its PUBLIC interface (the Max
        messages buffers / draw / ghost / gain / ramp / grid / xunits / playhead, the mouse handlers
        onidle / onclick / ondrag / onidleout, paint(), onresize()) and records, per frame, a hash
        of every drawing command (main canvas + offscreen tiles + blits) plus all Console lines.
        Prints one JSON document; tools/run_tests.py compares it with test/golden/regression.json.
        Because only the public interface is used, the same scenarios run before and after
        internal refactors.
 WHY    The module split must be a pure refactor: identical commands = identical picture.
 SCENARIOS
   matrix_<incr|full>_r<ramp>_m<mode>_g<ghost>  all 10 ramps x 3 draw modes x Ghost on/off, incremental
        tiles and forced full redraw; frames: ~25 (fill, incremental steps, wrap, freeze, forward and backward jumps)
   invalidate  Gain / Ramp / Draw / window-length changes, resize 420 -> 212 -> 420, buffers rebind, other height
   overlay     hover + pin at fixed mouse positions, edge clamping, Grid on/off, X Units ms, windows 0.5/2/4,
               tempo, Playhead on, Freeze + playhead
   console     210 frames: the "paint avg ... [incr]/[full]" Console lines
   unbound     paint before buffers() (no data)
   fixtures    sine / noise / silence signal kinds in Line / Fill / Outline
 Stereo (stereo_*): Stereo 1 Side / 2 M+S Overlay / 3 M/S Stacked via the `stereo` message and the 3-argument
   buffers message: matrix (3 modes x 2 ramps x 3 draw modes x incr / full), resize, hover + pin in both Stacked lanes and in
   the single-lane modes, switching incl. back to Mid and out-of-range values, missing side buffer (fallback to Mid, one
   Console line), paint Console lines, signal kinds, Ghost off, freeze, jumps.
 Sidechain (sc_*): sidechain layer via `sc` / `scview` / `scramp` and the 4-argument buffers message: sc off (= no SC layer),
   SC View Lane above / On top x Stereo Mid / Side / Overlay / Stacked x incr / full x ramps / draw modes, SC Ramp change,
   missing sc buffer, hover + pin in the SC lane, resize, switching, Console lines, signal kinds.
 Usage: jsc mocks.js fixtures.js regression.js -- <deviceRoot> [requireMode]
*/

var ENTRY = "scope_view.js";
var RESULTS = {};
var LOADER = {};         // distinct "modules loaded via ..." Console lines seen (not part of the golden)
var cur = null;          // current scenario record
var patcher = { filepath: "/Users/tester/Music/Test Project/duckScope.amxd" };   // global `this.patcher` of the loaded entry file; library -> /Users/tester/Music/duckScope-shapes.json
var LIBP = "/Users/tester/Music/duckScope-shapes.json";

// begin(kind): fresh buffers + a freshly loaded entry file, buffers bound, size 420x169
function begin(kind) {
    FX.reset(kind);
    TEST.cache = {}; TEST.reqLog = [];
    TEST.nStrokes = 0; TEST.nBlits = 0; TEST.colors = {}; TEST.out = [];
    mgraphics.size = [420, 169];
    mgraphics.cmds = [];
    cur = { frames: [], meta: {} };
    DEBUG_ON = true;   // goldens include the informational Console lines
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
    // the module-loader info line (not part of the golden) is checked separately
    var posts = TEST.posts.filter(function (p) {
        if (p.indexOf(": modules loaded via") > 0) { if (p.indexOf("[big]") < 0) LOADER[p] = 1; return false; }
        return true;
    });
    RESULTS[name] = {
        frames: cur.frames, posts: posts,
        strokes: TEST.nStrokes, blits: TEST.nBlits, colors: Object.keys(TEST.colors).length, surfaces: TEST.surfaces
    };
    // outlet messages + shape buffer values (only when something was recorded: old scenarios stay identical)
    if (TEST.out.length) RESULTS[name].out = TEST.out.slice();
    if (cur.shapeVals) RESULTS[name].shapeVals = cur.shapeVals;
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

// Band Mix Bright (Ramp 10): all draw modes, incremental and full redraw, then back to Band Mix and to Mono
for (var bm10 = 0; bm10 < 6; bm10++) (function (m, full) {
    run("bright_" + (full ? "full" : "incr") + "_m" + m, function () {
        begin("kick"); bind();
        TEST.failMG = !!full;
        ramp(10); draw(m); ghost(1); grid(1);
        FX.advance(300); frame({ win: 1 });
        frames(6, 140); frames(6, 300);
        ramp(0); frames(2, 80); ramp(10); frames(2, 80); ramp(9); frames(1, 80);
    });
})(bm10 % 3, bm10 >= 3);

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

// ---------------------------------------------------------------- Stereo modes
// bind3(): the buffers message with the side buffer as third argument (as the patch sends it)
function bind3() { buffers("s", "m", "side"); }

// mkSide(): a fresh side buffer record (zeroed; filled by the next FX.advance) for the "buffer comes back" step
function mkSide() { var d = []; for (var i = 0; i < 13; i++) d.push(new Float64Array(2048)); return { frames: 2048, chans: 13, d: d }; }

// stereo matrix: Stereo 1 Side / 2 M+S Overlay / 3 M/S Stacked x ramps (Band Mix, Viridis) x 3 draw modes,
// incremental tiles and forced full redraw (same frame script as the Mid matrix)
function stereoMatrix(full) {
    for (var st = 1; st <= 3; st++) [0, 5].forEach(function (r) { for (var m = 0; m < 3; m++) {
        run("stereo_" + (full ? "full" : "incr") + "_s" + st + "_r" + r + "_m" + m, function () {
            begin("kick"); bind3();
            TEST.failMG = !!full;
            stereo(st); ramp(r); draw(m);
            FX.advance(300); frame({ win: 1 });
            frames(5, 140);
            frames(5, 300);                        // crosses the window wrap
            frame({ win: 1, frozen: true });
            FX.jump(1700, true); FX.advance(1); frame();
            frames(2, 60);
            FX.jump(400, true); FX.advance(1); frame();
            FX.setBreak(401); frames(2, 33);
        });
    } });
}
stereoMatrix(false);
stereoMatrix(true);

// resize in every stereo mode (lane heights change with the view height)
run("stereo_resize", function () {
    begin("kick"); bind3();
    FX.advance(500); frame({ win: 1 });
    [1, 2, 3].forEach(function (st) {
        stereo(st); frames(2, 100);
        mgraphics.size = [212, 169]; onresize(212, 169); frames(2, 90);
        mgraphics.size = [420, 169]; onresize(420, 169); frames(2, 90);
        mgraphics.size = [300, 100]; onresize(300, 100); frames(2, 90);
        mgraphics.size = [420, 169]; onresize(420, 169); frames(1, 90);
    });
});

// hover + pin in the lanes: Stacked top lane, bottom lane, the divider, pins from both lanes, gain, ms units, edges
run("stereo_hover_stacked", function () {
    begin("kick"); bind3(); stereo(3);
    FX.advance(1400); frame({ win: 1 });
    frames(2, 100);
    onidle(100, 20); frame();                               // top lane (Mid)
    onidle(100, 60); frame();
    onidle(300, 120); frame();                              // bottom lane (Side)
    onidle(300, 150); frame();
    onidle(150, 84); frame(); onidle(150, 85); frame();     // around the divider
    onclick(100, 30); frame();                              // pin from the top lane
    onidle(250, 130); frame();
    onclick(250, 130); frame();                             // unpin
    onclick(250, 140); frame();                             // pin from the bottom lane
    onidle(40, 10); frame();
    gain(6); frame(); gain(12); frame(); gain(24); frame(); gain(0);   // pin follows each lane's scale / leaves the lane
    onclick(10, 10); frame();                               // unpin
    onclick(10, 127); frame();                              // pin exactly on the bottom lane centre area
    ondrag(415, 165); frame();
    onidle(-5, 500); frame();
    xunits(1); onidle(210, 40); frame(); onidle(210, 130); frame(); xunits(0);
    mgraphics.size = [212, 169]; onresize(212, 169); onidle(100, 40); onclick(100, 130); frames(2, 70);
    mgraphics.size = [420, 169]; onresize(420, 169); frames(1, 70);
    onidleout(); frame();
});

// hover + pin in Side and Overlay (one lane): readout of Side / Mid
run("stereo_hover_single_lane", function () {
    begin("kick"); bind3();
    FX.advance(1400); frame({ win: 1 });
    [1, 2].forEach(function (st) {
        stereo(st); frames(1, 50);
        onidle(120, 40); frame(); onidle(300, 120); frame();
        onclick(120, 40); frame(); gain(6); frame(); gain(0); onclick(0, 0); frame();
        onidleout(); frame();
    });
});

// switching between all modes, back to Mid (must equal the Mid picture again), with other invalidations in between
run("stereo_switch", function () {
    begin("kick");
    stereo(2);                                              // before the buffers exist
    bind3();
    FX.advance(600); frame({ win: 1 });
    frames(2, 120);
    stereo(0); frames(2, 120);
    stereo(1); frames(2, 120);
    stereo(2); frames(2, 120);
    stereo(3); frames(2, 120);
    ramp(5); frames(1, 100); draw(1); frames(1, 100); draw(2); frames(1, 100); draw(0);
    gain(6); frames(2, 100); gain(0);
    frame({ win: 0.5 }); frames(2, 100, { win: 0.5 }); frames(2, 100, { win: 4 });
    stereo(0); frames(2, 120);
    stereo(3); frames(1, 120); stereo(3); frames(1, 120);   // same mode again
    stereo(7); frames(1, 100);                              // out of range: clamps to 3
    stereo(-2); frames(1, 100);                             // clamps to 0
    stereo(1.4); frames(1, 100);                            // rounds to 1
    ghost(0); stereo(2); frames(2, 100); ghost(1);
    playhead(1); stereo(3); frames(2, 100);
    FX.advance(2048); frame({ win: 1, frozen: true });
    stereo(0); frame({ win: 1, frozen: true });
});

// missing / unreadable side buffer while Stereo != Mid: no exception, Mid is drawn, ONE Console line
run("stereo_missing_side", function () {
    begin("kick"); bind();                                  // old 2-argument message: no side buffer at all
    FX.advance(500); frame({ win: 1 });
    stereo(3); frames(3, 100);                              // falls back to Mid, one line
    stereo(2); frames(2, 100); stereo(1); frames(2, 100);   // still no second line
    onidle(100, 100); onclick(100, 120); frame();
    buffers("s", "m", "nosuchside"); frames(2, 100);        // a side name that does not exist
    stereo(0); frames(2, 100);
    bind3(); stereo(3); frames(3, 100);                     // now the side buffer exists: Stacked
    TEST.store.side = undefined; frames(2, 100);            // buffer vanishes later
    TEST.store.side = mkSide();
    bind3(); frames(2, 100);                                // and comes back after a rebind
});

// Console lines (paint average, Stacked draws more strokes)
run("stereo_console", function () {
    begin("kick"); bind3(); stereo(3);
    FX.advance(100);
    frames(210, 30);
});
run("stereo_console_full", function () {
    begin("kick"); bind3(); stereo(2);
    TEST.failMG = true;
    FX.advance(100);
    frames(110, 30);
});

// signal kinds in Overlay / Stacked, Ghost off, freeze, jumps
["sine", "noise", "silence"].forEach(function (k) {
    [2, 3].forEach(function (st) {
        run("stereo_fixtures_" + k + "_s" + st, function () {
            begin(k); bind3(); stereo(st); ramp(k === "noise" ? 0 : 3);
            FX.advance(700); frame({ win: 1 });
            frames(5, 130);
            frames(6, 330);
            FX.setSweep(1); frames(3, 200);
            ghost(0); frames(2, 150); ghost(1);
            FX.jump(100, true); FX.advance(1); frame(); frames(2, 60);
        });
    });
});


// ---------------------------------------------------------------- sidechain layer
// bind4(): the buffers message with the side and sc buffers (as the patch sends it)
function bind4() { buffers("s", "m", "side", "sc"); }

// mkSc(): a fresh sc buffer record for the "buffer comes back" step
function mkSc() { return mkSide(); }

// sc off with the sc buffer bound: must look exactly like the Mid picture (hash-equal frames are checked by eye in the golden:
// same script as sc_view_* but without `sc 1`)
run("sc_off_bound", function () {
    begin("kick"); bind4();
    FX.advance(500); frame({ win: 1 });
    frames(4, 140); frames(2, 300);
    scview(1); frames(2, 100); scramp(3); frames(2, 100);   // view / ramp changes without sc on draw nothing extra
    stereo(3); frames(2, 100);
});

// matrix: SC View (0 Lane above, 1 On top) x Stereo (0..3) x SC Ramp / track Ramp pairs x 3 draw modes, incr and full
function scMatrix(full) {
    for (var v = 0; v <= 1; v++) for (var st = 0; st <= 3; st++) [[0, 5], [3, 0]].forEach(function (rr, ri) { for (var m = 0; m < 3; m++) {
        run("sc_" + (full ? "full" : "incr") + "_v" + v + "_s" + st + "_r" + ri + "_m" + m, function () {
            begin("kick"); bind4();
            TEST.failMG = !!full;
            stereo(st); ramp(rr[0]); scramp(rr[1] === 0 ? 7 : 5); draw(m); scview(v); sc(1);
            FX.advance(300); frame({ win: 1 });
            frames(4, 140);
            frames(4, 300);                        // crosses the window wrap
            frame({ win: 1, frozen: true });
            FX.jump(1700, true); FX.advance(1); frame();
            frames(2, 60);
            FX.jump(400, true); FX.advance(1); frame();
            FX.setBreak(401); frames(2, 33);
        });
    } });
}
scMatrix(false);
scMatrix(true);

// SC Ramp changes (full invalidate, track colours untouched) and track Ramp changes while the SC is drawn
run("sc_ramp_change", function () {
    begin("kick"); bind4(); sc(1);
    FX.advance(900); frame({ win: 1 });
    for (var r = 0; r < 10; r++) { scramp(r); frames(1, 60); }
    scramp(42); frames(1, 60);                              // clamps to 10 (Band Mix Bright)
    scramp(-3); frames(1, 60);                              // clamps to 0
    scview(1); ramp(5); scramp(2); frames(2, 80);
    ramp(0); frames(1, 80); scramp(5); frames(1, 80);
});

// SC Ramp 10 (Band Mix Bright) on the sidechain layer, with the track on Band Mix / Bright
run("sc_ramp_bright", function () {
    begin("kick"); bind4(); sc(1);
    FX.advance(900); frame({ win: 1 });
    scramp(10); frames(2, 80); ramp(10); frames(2, 80); scview(1); frames(2, 80); ramp(0); frames(1, 80);
});

// hover + pin in the SC lane (Lane above, Stacked = 3 lanes), On top readout of the track, edges, ms units
run("sc_hover", function () {
    begin("kick"); bind4(); sc(1);
    FX.advance(1400); frame({ win: 1 });
    frames(2, 100);
    onidle(100, 30); frame(); onidle(300, 80); frame();      // SC lane / track lane
    onclick(100, 30); frame(); onidle(200, 120); frame(); onclick(200, 120); frame();
    gain(6); frame(); gain(0); onclick(10, 10); frame();
    stereo(3);                                               // SC, Mid, Side lanes of 56 px
    onidle(100, 20); frame(); onidle(100, 75); frame(); onidle(100, 140); frame();
    onclick(100, 140); frame(); onclick(100, 20); frame();
    xunits(1); onidle(210, 28); frame(); xunits(0);
    scview(1); onidle(100, 30); frame(); onidle(100, 130); frame(); onclick(100, 30); frame();
    stereo(2); onidle(250, 60); frame();
    onidle(-5, 500); frame(); onidleout(); frame();
});

// resize with the SC layer (lane heights follow the view height)
run("sc_resize", function () {
    begin("kick"); bind4(); sc(1);
    FX.advance(500); frame({ win: 1 });
    [0, 1].forEach(function (v) { [0, 3].forEach(function (st) {
        scview(v); stereo(st); frames(2, 100);
        mgraphics.size = [212, 169]; onresize(212, 169); frames(2, 90);
        mgraphics.size = [420, 169]; onresize(420, 169); frames(2, 90);
        mgraphics.size = [300, 100]; onresize(300, 100); frames(2, 90);
        mgraphics.size = [420, 169]; onresize(420, 169); frames(1, 90);
    }); });
});

// switching sc on / off, views and stereo modes in all orders, with other invalidations in between
run("sc_switch", function () {
    begin("kick");
    sc(1); scview(1);                                        // before the buffers exist
    bind4();
    FX.advance(600); frame({ win: 1 });
    frames(2, 120);
    sc(0); frames(2, 120);
    sc(1); frames(2, 120);
    scview(0); frames(2, 120); scview(1); frames(2, 120); scview(1); frames(1, 120);
    scview(7); frames(1, 100); scview(-1); frames(1, 100);   // >= 0.5 -> On top, else Lane above
    stereo(2); frames(2, 100); stereo(3); frames(2, 100); stereo(1); frames(2, 100); stereo(0); frames(2, 100);
    draw(1); frames(1, 100); draw(2); frames(1, 100); draw(0);
    gain(6); frames(2, 100); gain(0);
    frame({ win: 0.5 }); frames(2, 100, { win: 0.5 }); frames(2, 100, { win: 4 });
    ghost(0); frames(2, 100); ghost(1); playhead(1); frames(2, 100);
    FX.advance(2048); frame({ win: 1, frozen: true });
    sc(0); frame({ win: 1, frozen: true });
});

// missing / unreadable sc buffer while sc = 1: no exception, track drawn, ONE Console line; works with the 2- / 3-argument forms
run("sc_missing_buffer", function () {
    begin("kick"); bind();                                   // old 2-argument message: no side, no sc
    FX.advance(500); frame({ win: 1 });
    sc(1); frames(3, 100);                                   // one line
    scview(1); frames(2, 100); stereo(3); frames(2, 100);    // stereo without side: still Mid; no second sc line
    bind3(); frames(2, 100);                                 // 3-argument form: side yes, sc no
    buffers("s", "m", "side", "nosuchsc"); frames(2, 100);   // an sc name that does not exist
    bind4(); frames(3, 100);                                 // now everything is there
    TEST.store.sc = undefined; frames(2, 100);               // buffer vanishes later
    TEST.store.sc = mkSc();
    bind4(); frames(2, 100);                                 // and comes back after a rebind
    sc(0); frames(2, 100);
});

// Console lines (paint average with the SC layer)
run("sc_console", function () {
    begin("kick"); bind4(); sc(1); stereo(3);
    FX.advance(100);
    frames(210, 30);
});
run("sc_console_full", function () {
    begin("kick"); bind4(); sc(1); scview(1); stereo(2);
    TEST.failMG = true;
    FX.advance(100);
    frames(110, 30);
});

// signal kinds with the SC layer, Ghost off, freeze, jumps
["sine", "noise", "silence"].forEach(function (k) {
    [0, 1].forEach(function (v) {
        run("sc_fixtures_" + k + "_v" + v, function () {
            begin(k); bind4(); stereo(3); scview(v); sc(1); ramp(k === "noise" ? 0 : 3);
            FX.advance(700); frame({ win: 1 });
            frames(5, 130);
            frames(6, 330);
            FX.setSweep(1); frames(3, 200);
            ghost(0); frames(2, 150); ghost(1);
            FX.jump(100, true); FX.advance(1); frame(); frames(2, 60);
        });
    });
});

// ---- duck shape overlay + editing -------------------------------------------------
// bindShape(): shapebuf message; sv(): record a few shape-buffer samples (device view) for the golden
function bindShape() { shapebuf("shape"); TEST.out.length = 0; }   // menu build output is tested in duck_menu_* only
function sv() {
    var d = TEST.store.shape.d[0], o = [];
    [0, 1, 100, 300, 512, 614, 800, 1023].forEach(function (i) { o.push(Math.round(d[i] * 1e4) / 1e4); });
    (cur.shapeVals = cur.shapeVals || []).push(o);
}
// mouse helpers: down / drag / up (but = 0) / double click, with Shift / Cmd flags
function mdown(x, y, sh, cmd) { onclick(x, y, 1, cmd ? 1 : 0, sh ? 1 : 0, 0, 0, 0); }
function mdrag(x, y, sh) { ondrag(x, y, 1, 0, sh ? 1 : 0, 0, 0, 0); }
function mup(x, y) { ondrag(x, y, 0, 0, 0, 0, 0, 0); }
function duckBegin(stereoMode, scMode, scv) {
    begin("kick"); bind4(); bindShape();
    if (stereoMode) stereo(stereoMode);
    if (scMode) { sc(1); scview(scv); }
    FX.advance(900); frame({ win: 1 });
}

// overlay on / off in all layouts: Mid, M/S Stacked, SC lane above, SC on top
[["mid", 0, 0, 0], ["stacked", 3, 0, 0], ["sc_above", 0, 1, 0], ["sc_ontop", 0, 1, 1], ["stacked_sc_above", 3, 1, 0]].forEach(function (c) {
    run("duck_overlay_" + c[0], function () {
        duckBegin(c[1], c[2], c[3]);
        frames(2, 100);                       // Duck Off: as before
        duck(1); frames(3, 150);              // on: overlay with applied gain
        onidle(100, 60); frame();             // hover readout "gain NN %"
        srcmode(1); frame(); srcmode(2); frame();
        duck(0); frames(2, 100);              // off again
    });
});

// level meter: modes 0 / 1 / 2, Duck on, silence / clipping values, pin label next to the meter, Big View scale
run("meter_modes", function () {
    duckBegin(0, 0, 0);
    var M = { win: 1, meter: [-6.2, -14.8, -12.4] };
    frame(M);                                 // default mode 1, Duck off: PK / RMS / LUFS
    meter(2); frame(); meter(0); frame(); meter(1);
    duck(1); frame();                         // meter unchanged with Duck on
    frame({ win: 1, meter: [0.4, -119, -200] });   // clipping peak (red), -inf values
    duck(0);
    frame({ win: 1, meter: [-6.2, -14.8, -12.4] });
});
run("meter_pin", function () {
    duckBegin(0, 0, 0);
    frame({ win: 1, meter: [-6.2, -14.8, -12.4] });
    onclick(300, 150); frame();              // pin close to the meter -> labels move left of it
    onclick(300, 150); frame();
});
run("meter_big", function () {
    begin("kick"); mgraphics.size = [840, 338]; bind4(); bindShape();
    FX.advance(900); frame({ win: 1, meter: [-6.2, -14.8, -12.4] });
});

// gestureShape(): fixed start shape for the gesture scenarios (one bent rise to 1 at 0.6, then flat), so their
// pixel coordinates stay valid whatever the factory default is
function gestureShape() { shape(0, 0, -0.48, 0.6, 1, 0, 1, 1, 0); }

// gestures: add (snapped) / add with Shift (free) / move / delete (dblclick); emitted on mouse-up only
run("duck_gestures", function () {
    duckBegin(0, 0, 0); gestureShape(); duck(1);
    mdown(210, 50); mdrag(230, 60); frame(); mdrag(250, 40); mup(250, 40); frame();      // add + drag, snapped x
    mdown(100, 20, true); mdrag(104, 22, true); mup(104, 22); frame();                    // Shift: free x
    mdown(300, 100); frame();                                                             // empty space: adds a point
    mup(300, 100);
    onclick(5, 150, 1, 0, 0, 0, 0, 0); mup(5, 150);                                       // first point: y only
    mdown(0, 0); mdrag(200, 30); mup(200, 30);                                            // dragging the first point keeps x = 0
    ondblclick(250, 40); frame();                                                         // delete
    ondblclick(0, 0); frame();                                                            // first point cannot be deleted
    onidleout(); frame();
});
// mid-handles. Pump (preset 1): segment (0,0)->(0.5,1), curve 0.654, has its handle at x = 0.25 (105 px of 420); area height 169
function gy(g) { return 169 * (1 - g); }
run("duck_handles", function () {
    duckBegin(0, 0, 0); duck(1); preset(1);
    var hy = gy(0.03998988);                                                   // Pump handle: curve 0.654 -> f(0.5) = 1 / (1 + 129^0.654)
    onidle(105, hy); frame();                                                  // hover on the handle: label "drag = bend"
    mdown(105, hy); mdrag(105, gy(0.9)); frame(); sv(); mdrag(105, gy(0.3)); mup(105, gy(0.3)); frame(); sv();   // bend drag, midpoint follows y
    TEST.out.push("--- bent");
    ondblclick(105, gy(0.3)); frame(); sv();                                   // straighten: curve 0, emitted
    TEST.out.push("--- straightened");
    onidle(294, gy(1)); frame(); mdown(294, gy(1)); mup(294, gy(1)); frame();  // flat segment (0.6..1, y 1): no handle, click adds a point
    TEST.out.push("--- flat");
});
run("duck_handle_priority", function () {
    duckBegin(0, 0, 0); duck(1);
    shape(0, 0, 0, 0.5, 0.5, 0, 0.52, 0.52, 0, 1, 1, 0);   // handle of segment 1 at (0.51, 0.51): 4 px from point 1
    mdown(212, gy(0.51)); mdrag(212, gy(0.2)); mup(212, gy(0.2)); frame();    // point wins: point 1 moves (curves stay 0)
    TEST.out.push("--- point");
    mdown(105, gy(0.1)); mdrag(105, gy(0.2)); mup(105, gy(0.2)); frame();     // on handle of segment 0 (now (0.25, 0.1)): bends
    TEST.out.push("--- handle");
});
run("duck_pin_disabled", function () {
    duckBegin(0, 0, 0); gestureShape();
    onclick(50, 40); frame();                // Duck Off: pins
    onclick(50, 40); frame();                // unpins
    duck(1); mdown(60, 80); mup(60, 80); frame();   // On: no pin, adds point
    duck(0); frame();
});
run("duck_snap", function () {
    duckBegin(0, 0, 0); gestureShape(); duck(1);
    mdown(100, 30); mup(100, 30);            // 100 / 420 = 0.238 -> 0.25
    mdown(160, 30, true); mup(160, 30);      // Shift: 0.381
    frame();
});

// presets / shape messages: device vs Big instance
run("duck_presets_device", function () {
    duckBegin(0, 0, 0); duck(1); sv();
    for (var i = 0; i < 8; i++) { preset(i); sv(); frame(); }
    shape(0, 1, 0, 0.5, 0.2, 0.3, 1, 0.5, 0);  sv(); frame();       // external shape: render, no emit
    shape(0, 1, 0); sv();                                           // malformed: fewer than 2 points
    shape(0, 1, 0, NaN, 1, 0); shape(0, 1, 0, 1, 1); sv();
    shape(1, 0, 0, 0, 1, 0); sv(); frame();                         // unsorted: sorted
    TEST.out.push("--- end");
});
run("duck_presets_big", function () {
    box = { varname: "bigScopeView" };
    begin("kick"); bind4(); bindShape();
    box = undefined;
    FX.advance(900); frame({ win: 1 });
    duck(1); preset(3); sv(); shape(0, 1, 0, 0.5, 0.2, 0, 1, 1, 0); frame(); sv();   // no render, no emit
    mdown(150, 60); mdrag(160, 70); mup(160, 70); frame(); sv();                      // own edit: emits, buffer untouched
});
run("duck_shapebuf_default", function () {
    duckBegin(0, 0, 0); sv();                // default Step rendered on bind
    shape(0, 0, 0, 1, 1, 0); sv();
});
run("duck_missing_data", function () {
    begin("kick"); bind(); duck(1); frames(2, 100); onidle(50, 50); frame();   // no side / sc / shape buffer; shapebuf not bound
    preset(1); TEST.out.push("--- end");
});

// preset menu + user library (mocked Dict / file system in TEST.fs; menu messages in TEST.out)
// menuBegin(): fresh device instance with an empty fake file system; the bind-time menu output is kept (not cleared)
function menuBegin(fs) {
    TEST.fs = fs || {}; TEST.failWrite = false;
    begin("kick"); bind4(); shapebuf("shape");
}
function marker(t) { TEST.out.push("--- " + t); }
run("duck_menu_build", function () {
    menuBegin();                                        // empty library: 8 factory + 4 disabled user + 4 save items
    marker("rebuild"); shapemenu("rebuild");
});
run("duck_menu_factory", function () {
    menuBegin(); TEST.out.length = 0;
    for (var i = 1; i <= 8; i++) { shapemenu(i); sv(); }   // item 0 = label, 1..8 = factory presets
    shapemenu(0); shapemenu(99); shapemenu("x"); marker("label / unknown ignored");
    preset(3); preset(99); marker("old preset msg");
});
run("duck_menu_user", function () {
    menuBegin(); TEST.out.length = 0;
    preset(3);                                          // Kick Tight as the shape to save
    shapemenu(15 + 2); marker("saved to User 3 (item 17)");   // layout: 0 label, 1-8 factory, 9 sep, 10-13 user, 14 sep, 15-18 save
    marker("file: " + TEST.fs[LIBP]);
    preset(6); TEST.out.push("--- Soft loaded, now load User 3");
    shapemenu(10 + 2); sv(); marker("loaded User 3");
    shapemenu(10 + 3); marker("empty User 4 ignored");
    shapemenu(20); marker("clear User 3 (first clear item, 20)");
    marker("file: " + TEST.fs[LIBP]);
    TEST.failWrite = true; shapemenu(15); marker("save failure");
});
run("duck_menu_label", function () {
    menuBegin(); FX.advance(900); frame({ win: 1 }); marker("fresh device (Step)");
    shapemenu(2); marker("choose Pump");
    duck(1); frame(); mdown(300, 100); mdrag(310, 80); frame(); mup(310, 80); marker("edit gesture");
    shape(0, 0, 0.673, 0.25, 0.774, -0.603, 0.5, 1, 0, 1, 1, 0); marker("external Kick Tight");
    shapemenu(15); marker("save to User 1");
    preset(1); marker("preset Pump");
});
run("duck_menu_foreign_save", function () {
    // another instance saved into User 2 meanwhile: loading re-reads the file
    menuBegin();
    TEST.fs[LIBP] = JSON.stringify({ version: 1, slots: [null, [0, 1, 0, 0.5, 0.2, 0.3, 1, 0, 0], null, null, null, null, null, null] });
    TEST.out.length = 0;
    shapemenu(11); sv(); marker("loaded User 2 saved by another instance");
    TEST.fs[LIBP] = "not json"; shapemenu("rebuild"); marker("corrupt file = empty library");
});
run("duck_menu_big", function () {
    box = { varname: "bigScopeView" };
    begin("kick"); bind4(); bindShape();
    box = undefined; TEST.out.length = 0;
    shapemenu("rebuild"); shapemenu(1); shapemenu(20); shapebuf("shape");
    TEST.out.push("--- end (no output expected)");
});
run("duck_menu_disabled", function () {
    var keep = patcher; patcher = undefined;
    try { begin("kick"); bind4(); shapebuf("shape"); shapemenu("rebuild"); shapemenu(1); sv(); }
    finally { patcher = keep; }
});
run("duck_menu_path_forms", function () {
    var keep = patcher.filepath, outp = [];
    ["Macintosh HD:/Users/anna/Music/Live/Set/dev.amxd", "/Users/bob/Library/Application Support/x/duckScope.amxd", "/Volumes/Data/Devices/duckScope.amxd", "duckScope.amxd"].forEach(function (f) {
        patcher.filepath = f; TEST.fs = {};
        begin("kick"); bind4(); shapebuf("shape"); TEST.out.length = 0; shapemenu(15);
        outp.push(f + " => " + Object.keys(TEST.fs).join(","));
    });
    patcher.filepath = keep;
    TEST.out.length = 0; outp.forEach(function (l) { TEST.out.push(l); });
});

// ---- clipper overlay: cut-off part, threshold lines + tab, meter rows, tab drag ----------------------
// clipBegin(thrDb, gainDb, delta, stereoMode): fresh scenario with pre-clip data in the buffers
function clipBegin(thrDb, gainDb, delta, stereoMode) {
    begin("kick"); bind4(); bindShape();
    if (stereoMode) stereo(stereoMode);
    FX.setClip(Math.pow(10, thrDb / 20), delta);
    gain(gainDb); clip(1); clipthr(thrDb); if (delta) clipdelta(1);
    FX.advance(900); frame({ win: 1, meter: [-0.5, -14.8, -12.4], clip: [3.2, -0.4] });
}
[[-6, 0], [-20, 0], [-6, 12], [-20, 12]].forEach(function (c) {
    run("clip_overlay_t" + (-c[0]) + "_g" + c[1], function () {
        clipBegin(c[0], c[1], false, 0);
        frames(2, 150, { win: 1, meter: [-0.5, -14.8, -12.4], clip: [3.2, -0.4] });
        onidle(10, 60); frame();                 // hover on the tab
        duck(1); frame();                        // layer order with the shape
        clip(0); frame();                        // Clip Off: no overlay, meter without the two rows
    });
});
run("clip_overlay_delta", function () {
    clipBegin(-6, 0, true, 0);
    frames(2, 150, { win: 1, meter: [-0.5, -14.8, -12.4], clip: [0, -120] });
});
run("clip_overlay_stacked", function () {
    clipBegin(-6, 0, false, 3);
    frames(2, 150);
});
// tab drag: the chip hit comes first (Duck off and on), preview only, one clipthrset on the release, echo ignored while dragging
run("clip_tab_drag", function () {
    clipBegin(-6, 0, false, 0);
    var yl = 84.5 - 82.5 * Math.pow(10, -6 / 20);
    mdown(10, yl, 0, 0); frame();
    mdrag(10, 60); frame();
    clipthr(-3); frame();                         // echo while dragging: ignored
    mdrag(10, 120); frame();                      // past the centre
    mup(10, 120); frame();
    clipthr(-30); frame();                        // echo after the release
    clipthr(-6); duck(1); mdown(10, yl); mdrag(10, 40); mup(10, 40); frame();   // Duck on: the tab still wins (one clipthrset, no shape edit)
    TEST.out.push("--- Duck on, press away from the tab edits the shape");
    mdown(200, 80); mup(200, 80); frame();
});

// Cmd-click align: the attack near the click is moved onto the nearest grid line by changing the Offset trim (ms, 0.1 ms steps).
// 420 px, Window 1 beat, 120 BPM, 48 kHz: grid lines every 52.5 px = 256 columns; one column = 1/2048 beat = 11.72 samples;
// x px = 4.876 columns; 1 column = 0.244 ms at 48 kHz. expectOut(msg): the last outlet message must be "0 " + msg (an exception shows up as a diff)
function expectOut(msg) {
    var last = TEST.out.length ? TEST.out[TEST.out.length - 1] : "(none)";
    if (last !== "0 " + msg) throw new Error("outlet: expected '" + msg + "', got '" + last + "'");
}
// burst(c, n, peak): synthetic transient: a rising ramp (0.3 .. 1 x peak) from column c over n columns, then a decay
function burst(c, n, peak) {
    for (var i = 0; i < 400; i++) {
        var a = i < n ? peak * (0.3 + 0.7 * i / n) : peak * Math.exp(-(i - n) / 60);
        if (c + i < 2048) { TEST.store.s.d[0][c + i] = -a; TEST.store.s.d[1][c + i] = a; }
    }
}
// clearCols(): silence the whole scope buffer
function clearCols() {
    for (var i = 0; i < 2048; i++) { TEST.store.s.d[0][i] = 0; TEST.store.s.d[1][i] = 0; }
}
// alignBegin(meta): kick-free device (silence kind) with the given meta (Window 1 beat, 120 BPM, 48 kHz by default)
function alignBegin(meta) {
    begin("silence"); bind(); FX.advance(300);
    frame(meta || { win: 1, tempo: 120, sr: 48000 });
}
run("align_click", function () {
    alignBegin();
    burst(266, 10, 0.8);                                 // onset column 266 = 10 columns after the line at column 256
    mdown(60, 80, false, true); frame();                 // 10 columns = 117.19 samples = 2.44 ms -> 2.4
    expectOut("offsetset 2.4");
    offset(100); mdown(60, 80, false, true); expectOut("offsetset 102.4");      // adds to the current trim
    offset(0); clearCols(); burst(256, 10, 0.8); TEST.out.push("--- attack on the line: no message");
    mdown(60, 80, false, true);
    if (TEST.out[TEST.out.length - 1] !== "--- attack on the line: no message") throw new Error("message for an attack on the line");
    clearCols(); burst(266, 10, 0.8);
    offset(1599); mdown(60, 80, false, true); expectOut("offsetset 1600");      // clamped to the range maximum
    offset(0); clearCols(); burst(250, 6, 0.8);          // onset 6 columns before the line at 256 = -70.3 samples = -1.46 ms
    mdown(40, 80, false, true); expectOut("offsetset -1.5");
    offset(-49); mdown(40, 80, false, true); expectOut("offsetset -50");        // clamped to the range minimum
    offset(0); duck(1); mdown(40, 80, false, true); expectOut("offsetset -1.5"); // Duck on: aligns, no shape edit
    mup(40, 80); frame();
});
run("align_click_none", function () {
    begin("silence"); bind(); FX.advance(300); frame({ win: 1, tempo: 120 });   // sample rate unknown (meta frame 10 = 0)
    burst(266, 10, 0.8);
    mdown(60, 80, false, true);
    if (TEST.out.length) throw new Error("message without a sample rate");
    frame({ win: 1, tempo: 120, sr: 48000 });
    clearCols(); mdown(60, 80, false, true);
    if (TEST.out.length) throw new Error("message on silence");
    burst(800, 10, 0.8); mdown(60, 80, false, true);     // attack far outside +/- 24 px
    if (TEST.out.length) throw new Error("message for an attack out of range");
    frame();
});
run("align_click_ms", function () {                       // X Units ms: lines every 20 ms = 78.1 columns, nearest to 266 is 245.8
    alignBegin(); xunits(1); frame();
    burst(266, 10, 0.8); mdown(60, 80, false, true); expectOut("offsetset 4.9");   // 237 samples = 4.94 ms
});
run("align_click_window2", function () {                  // Window 2 beats, 90 BPM, 44.1 kHz: lines every 128 columns
    alignBegin({ win: 2, tempo: 90, sr: 44100 });
    burst(520, 8, 0.6); mdown(110, 80, false, true); expectOut("offsetset 5.2");   // 8 columns = 230 samples = 5.2 ms at 44.1 kHz
});

// lobe(c, n, amp, base): one synthetic kick lobe: a rising ramp (0.3 .. 1 x amp) over n columns, then a decay, ON TOP of
// the level already in the columns (base = 1: add to it, so a bass underneath stays)
function lobe(c, n, amp, len) {
    for (var i = 0; i < len; i++) {
        var a = i < n ? amp * (0.3 + 0.7 * i / n) : amp * Math.exp(-(i - n) / 25);
        if (c + i < 2048) { TEST.store.s.d[0][c + i] -= a; TEST.store.s.d[1][c + i] += a; }
    }
}
// bass(level): steady bass under everything (every column spans +/- level)
function bass(level) {
    for (var i = 0; i < 2048; i++) { TEST.store.s.d[0][i] = -level; TEST.store.s.d[1][i] = level; }
}
// kick on a steady bass at ~50 % of the kick level: the envelope onset is the kick, not the far edge of the bass
run("align_click_bass", function () {
    alignBegin(); bass(0.28); lobe(266, 10, 0.6, 300);
    mdown(60, 80, false, true); expectOut("offsetset 2.4");
});
// the kick's 2nd lobe is the largest: the onset is still the first lobe (no half-cycle error)
run("align_click_lobe2", function () {
    alignBegin(); clearCols(); lobe(266, 6, 0.5, 20); lobe(293, 4, 1.0, 120);
    mdown(60, 80, false, true);
    var v = Number(TEST.out[TEST.out.length - 1].split(" ")[2]);      // onset column 266 = 2.44 ms, tolerance 1 column (0.24 ms)
    if (!(v >= 2.4 && v <= 2.7)) throw new Error("onset off by more than a column: offset " + v);
});
// no clear attack (steady level only): nothing happens
run("align_click_steady", function () {
    alignBegin(); bass(0.5);
    mdown(60, 80, false, true);
    if (TEST.out.length) throw new Error("message without an attack");
});

// device off (power button): active 0 veils the frame, active 1 restores it
run("device_inactive", function () {
    begin("kick"); bind();
    FX.advance(300); frame({ win: 1 });
    active(0); frame();
    frames(2, 60);
    active(1); frame();
});

// ---- rectangle zoom (Option + drag) --------------------------------------------------------------
// Option flag = 8 in the mouse arguments (x, y, but, cmd, shift, caps, option, ctrl). zdown / zdrag / zup / zdbl: the zoom
// gestures; zrect(x0, y0, x1, y1) = down, one drag step, up. texts() = text of every show_text of the last frame.
function zdown(x, y) { onclick(x, y, 1, 0, 0, 0, 8, 0); }
function zdrag(x, y) { ondrag(x, y, 1, 0, 0, 0, 0, 0); }
function zup(x, y) { ondrag(x, y, 0, 0, 0, 0, 0, 0); }
function zrect(x0, y0, x1, y1) { zdown(x0, y0); zdrag((x0 + x1) / 2, (y0 + y1) / 2); zdrag(x1, y1); zup(x1, y1); }
function zclick(x, y) { zdown(x, y); zup(x, y); }
function zdbl(x, y) { ondblclick(x, y, 1, 0, 0, 0, 8, 0); }
function texts() {
    var o = [];
    cur.last.forEach(function (c) { if (c.indexOf("show_text ") === 0) o.push(c.substr(10)); });
    return o;
}
// hasText(re): true when a text of the last frame matches re
function hasText(re) { return texts().some(function (t) { return re.test(t); }); }
function expectTrue(c, msg) { if (!c) throw new Error(msg); }
// blits(): the image blit lines of the last frame (tile content hashes: equal = same picture)
function blits() { return cur.last.filter(function (c) { return c.indexOf("image_surface_draw") === 0; }).join("\n"); }
function zbegin(meta) { begin("kick"); bind4(); bindShape(); FX.advance(900); frame(meta || { win: 1 }); }

// zoom in once / nested / back / reset / degenerate / limits: label text, view factors, no label at the full view
[0, 1, 2].forEach(function (m) {
    run("zoom_levels_m" + m, function () {
        zbegin(); draw(m);
        frame(); expectTrue(!hasText(/Opt\/Alt/), "label at the full view");
        zrect(100, 20, 200, 100); frame();                         // 4.2x / 2.1x
        expectTrue(hasText(/^4\.2x \/ 2\.1x - Opt\/Alt-click = back$/), "label level 1: " + texts().join("|"));
        frames(3, 90);
        zrect(50, 10, 250, 50); frame();                           // nested: 4.2 * 2.1 = 8.8, 2.1 * 4.2 = 8.9
        expectTrue(hasText(/^8\.8x \/ 8\.9x/), "label level 2: " + texts().join("|"));
        zclick(100, 80); frame();                                  // one level back
        expectTrue(hasText(/^4\.2x \/ 2\.1x/), "label after back: " + texts().join("|"));
        zrect(100, 20, 200, 22); frame();                          // thin in one axis: ignored
        expectTrue(hasText(/^4\.2x \/ 2\.1x/), "thin rectangle changed the view");
        zrect(100, 20, 103, 23); frame();                          // click-sized = one level back
        expectTrue(!hasText(/Opt\/Alt/), "back from level 1 left a label");
        zclick(100, 80); frame();                                  // back at the full view: nothing
        zrect(10, 10, 410, 160); zrect(10, 10, 410, 160); zdbl(50, 50); frame();   // two levels, then reset
        expectTrue(!hasText(/Opt\/Alt/), "reset left a label");
        zrect(100, 20, 110, 30); frame();                          // 10 px wide: clamps to 16x horizontally
        expectTrue(hasText(/^16\.0x \/ 16\.9x/), "limit 16x: " + texts().join("|"));
        zrect(100, 20, 110, 24); frame();                          // 4 px tall, twice: vertical limit 64x
        zrect(100, 20, 110, 24); frame();
        expectTrue(hasText(/^16\.0x \/ 64\.0x/), "limit 64x: " + texts().join("|"));
        zdbl(50, 50); frame();
    });
});

// the zoom survives Window / view-mode / resize changes (relative view); stacked + SC lanes zoom as one picture
run("zoom_relative", function () {
    zbegin(); stereo(3); sc(1);
    zrect(100, 20, 200, 100); frame();
    var v0 = JSON.stringify(zoomV.view());
    frame({ win: 2 }); frames(2, 80, { win: 4 }); frame({ win: 1 });
    stereo(0); frame(); stereo(2); frame(); scview(1); frame(); draw(1); frame(); gain(6); frame(); gain(0);
    mgraphics.size = [840, 338]; onresize(840, 338); frame();
    expectTrue(JSON.stringify(zoomV.view()) === v0, "view changed");
    expectTrue(hasText(/^4\.2x \/ 2\.1x/), "label after resize: " + texts().join("|"));
    onidle(400, 100); frame(); onclick(400, 100); frame();     // hover + pin at the new size
    zdbl(1, 1); frame();
    mgraphics.size = [420, 169]; onresize(420, 169); frame();
});

// hover readout under zoom = the unzoomed readout at the same data position (Time and Cursor; Peak looks at other columns)
run("zoom_hover", function () {
    zbegin(); xunits(0);
    onidle(200, 50); frame();
    var t0 = texts().filter(function (t) { return /^(Cursor|Time)/.test(t); }).join("|");
    zrect(105, 0, 210, 84.5); frame();                             // zx 4, zy 2
    onidle((200 - 105) * 4, 50 * 2); frame();
    var t1 = texts().filter(function (t) { return /^(Cursor|Time)/.test(t); }).join("|");
    expectTrue(t0 === t1 && t0.length > 0, "readout differs: " + t0 + " vs " + t1);
    xunits(1); onidle(200, 50); zdbl(1, 1); frame(); onidle(200, 50); frame();
    var m0 = texts().filter(function (t) { return /^Time/.test(t); }).join("|");
    zrect(105, 0, 210, 84.5); onidle(380, 100); frame();
    var m1 = texts().filter(function (t) { return /^Time/.test(t); }).join("|");
    expectTrue(m0 === m1 && m0.indexOf("ms") > 0, "ms readout differs: " + m0 + " vs " + m1);
    onidleout(); frame();
});

// corner label vs hover box: the label hides while the tooltip would overlap it
run("zoom_label_hover", function () {
    zbegin();
    zrect(100, 20, 200, 100); onidle(100, 100); frame();
    expectTrue(hasText(/Opt\/Alt-click/), "label missing with a far hover box");
    onidle(300, 0); frame();
    expectTrue(!hasText(/Opt\/Alt-click/) && hasText(/^Cursor/), "label overlaps the hover box");
    onidleout(); meter(1); frame({ win: 1, meter: [-6.2, -14.8, -12.4] });
    expectTrue(hasText(/Opt\/Alt-click/) && hasText(/^PK/), "label or meter missing");
});

// grid under zoom: labels follow the visible range (ms: finer step, beats: quarter-beat labels), dB lines + labels follow the vertical zoom
run("zoom_grid", function () {
    zbegin(); xunits(1); frame();
    expectTrue(hasText(/^100 ms$/) && hasText(/^400 ms$/), "unzoomed ms labels: " + texts().join("|"));
    zrect(105, 0, 157.5, 169); frame();                            // 8x: ms 125 .. 187.5
    expectTrue(hasText(/^130 ms$/) && hasText(/^180 ms$/) && !hasText(/^100 ms$/), "zoomed ms labels: " + texts().join("|"));
    zdbl(1, 1); xunits(0); frame({ win: 4 });
    zrect(105, 0, 210, 169); frame({ win: 4 });                    // 4x of a 4 beat window = one beat: 2 .. 3
    expectTrue(hasText(/^2$/) && hasText(/^2\.25$/) && hasText(/^2\.5$/) && !hasText(/^4$/), "zoomed beat labels: " + texts().join("|"));
    zdbl(1, 1); frame({ win: 1 });
    var db0 = texts().filter(function (t) { return /^-\d+$/.test(t); });
    zrect(0, 70, 420, 100); frame();                               // vertical zoom around the centre line: the quiet dB lines get room
    var db1 = texts().filter(function (t) { return /^-\d+$/.test(t); });
    expectTrue(db0.indexOf("-18") < 0 && db1.indexOf("-18") >= 0 && db1.indexOf("-36") >= 0, "zoomed dB labels: " + db0.join(",") + " vs " + db1.join(","));
});

// Cmd-click align under zoom gives the same offsetset as unzoomed for the same transient
run("zoom_align", function () {
    alignBegin(); burst(266, 10, 0.8);
    mdown(60, 80, false, true); expectOut("offsetset 2.4");
    offset(0); zrect(30, 0, 120, 169); frame();                    // zx 4.67, zy 1
    mdown(zoomV.mapX(266 * 420 / 2048, 420), 80, false, true); expectOut("offsetset 2.4");
    offset(0); zrect(60, 20, 120, 100); frame();                   // nested, vertical zoom too
    mdown(zoomV.mapX(266 * 420 / 2048, 420), 40, false, true); expectOut("offsetset 2.4");
    offset(0); zdbl(1, 1); xunits(1); frame();                     // ms grid: nearest line of the full view
    mdown(60, 80, false, true); var a = TEST.out[TEST.out.length - 1];
    zrect(30, 0, 120, 169); frame();
    offset(0); mdown(zoomV.mapX(266 * 420 / 2048, 420), 80, false, true);
    expectTrue(TEST.out[TEST.out.length - 1] === a, "ms align differs: " + a + " vs " + TEST.out[TEST.out.length - 1]);
});

// shape editing under zoom: point drag (snap 1/16 of the Window, Shift free), add, delete, bend, same result as unzoomed
run("zoom_duck", function () {
    function edits() { return TEST.out.filter(function (o) { return o.indexOf("0 shapeedit") === 0; }); }
    function lastEdit() { var e = edits(); return e.length ? e[e.length - 1] : "(none)"; }
    duckBegin(0, 0, 0); gestureShape(); duck(1);
    var area = trackArea(169);
    mdown(252, area.top); mdrag(272, 60); mup(272, 60); frame();       // unzoomed: point (0.6, 1) -> (0.625 snapped, gain 0.6485)
    var ref = lastEdit();
    expectTrue(ref.indexOf("shapeedit 0 0 -0.48 0.625 0.6485") > 0, "reference drag: " + ref);
    gestureShape(); frame();
    zrect(105, 0, 315, 169); frame();                                   // zx 2
    var sx = zoomV.mapX(252, 420), a1 = trackArea(169);
    mdown(sx, a1.top); mdrag(sx + 40, 60); mup(sx + 40, 60); frame();
    expectTrue(lastEdit() === ref, "zoomed point drag: " + lastEdit() + " vs " + ref);
    gestureShape(); zdbl(1, 1);
    zrect(105, 0, 315, 84.5); frame();                                  // zx 2, zy 2: area top / height scale with y
    var a2 = trackArea(169), sx2 = zoomV.mapX(252, 420);
    mdown(sx2, a2.top); mdrag(sx2 + 40, a2.top + 58 * 2); mup(sx2 + 40, a2.top + 58 * 2); frame();
    expectTrue(lastEdit() === ref, "zoomed point drag (2x vertical): " + lastEdit() + " vs " + ref);
    mdown(zoomV.mapX(100, 420), a2.top + 40, true); mup(zoomV.mapX(100, 420) + 1, a2.top + 40); frame();   // Shift: free x, adds a point
    var e0 = edits(), pts0 = e0[e0.length - 1].split(" ").length;
    ondblclick(zoomV.mapX(100, 420) + 1, a2.top + 40); frame();                                              // delete it under the zoom
    var e1 = edits();
    expectTrue(e1.length === e0.length + 1 && e1[e1.length - 1].split(" ").length === pts0 - 3, "delete under zoom: " + e1.slice(-2).join(" || "));
    preset(1); zdbl(1, 1); zrect(0, 0, 210, 169); frame();                // Pump: bend handle of segment 0 at window x 0.25
    var a3 = trackArea(169), hx = zoomV.mapX(105, 420), hy = a3.top + (1 - 0.03998988) * a3.h;
    onidle(hx, hy); frame();
    expectTrue(hasText(/^drag = bend$/), "bend label under zoom: " + texts().join("|"));
    mdown(hx, hy); mdrag(hx, a3.top + 0.3 * a3.h); mup(hx, a3.top + 0.3 * a3.h); frame();
    ondblclick(hx, a3.top + 0.7 * a3.h); frame();                         // straighten
    onidleout(); zdbl(1, 1); frame();
});

// pin + clip tab under zoom: same dB value at the same data position; the tab drag sends the same threshold
run("zoom_pin_clip", function () {
    clipBegin(-6, 0, false, 0);
    duck(0);
    onclick(200, 50); frame();                                            // pin, unzoomed
    var p0 = texts().filter(function (t) { return / dB$/.test(t); }).join("|");
    onclick(200, 50); frame();                                            // unpin
    zrect(105, 0, 210, 84.5); frame();
    onclick((200 - 105) * 4, 100); frame();
    var p1 = texts().filter(function (t) { return / dB$/.test(t); }).join("|");
    expectTrue(p0.length > 0 && p0 === p1, "pin differs: " + p0 + " vs " + p1);
    onclick((200 - 105) * 4, 100); frame();
    zdbl(1, 1); frame();
    var l0 = clipLaneGeo(169), y0 = l0.mid - clipDraw.thrPx(l0, -6);
    mdown(10, y0); mdrag(10, y0 - 13); mup(10, y0 - 13); frame();
    var ref = TEST.out[TEST.out.length - 1];
    clipthr(-6);
    zrect(0, 0, 420, 84.5); frame();                                      // vertical 2x: the -6 dB line is at y 86.5
    var l1 = clipLaneGeo(169), y1 = l1.mid - clipDraw.thrPx(l1, -6);
    mdown(10, y1); mdrag(10, y1 - 26); mup(10, y1 - 26); frame();
    expectTrue(ref.indexOf("clipthrset") >= 0 && TEST.out[TEST.out.length - 1] === ref, "tab drag under zoom: " + TEST.out[TEST.out.length - 1] + " vs " + ref);
    onidle(10, y1 - 26); frame();
});

// incremental tiles while zoomed: after every frame the composited tiles equal a full redraw (writer moving inside / outside the view, wrapping)
[0, 1, 2].forEach(function (m) {
    run("zoom_tiles_m" + m, function () {
        zbegin(); draw(m);
        [[100, 0, 210, 169], [300, 40, 400, 120]].forEach(function (r) {
            zdbl(1, 1); zrect(r[0], r[1], r[2], r[3]);
            for (var i = 0; i < 22; i++) {
                FX.advance(130); frame();
                var b1 = blits(); invalidate(); frame();
                expectTrue(b1 === blits(), "tiles stale at step " + i + " view " + r.join(","));
            }
        });
        playhead(1); frames(3, 200); ghost(0); frames(3, 200);          // playhead + Ghost Off while zoomed
        frame({ win: 1, frozen: true });
    });
});
run("zoom_tiles_full", function () {
    zbegin(); TEST.failMG = true; frames(2, 100);                         // forced full redraw while zoomed
    zrect(100, 20, 200, 100); frames(4, 300); zdbl(1, 1); frames(2, 100);
});
run("zoom_overlays", function () {
    clipBegin(-6, 0, false, 0); duck(1); gestureShape(); playhead(1);
    zrect(100, 20, 200, 100); frames(3, 120, { win: 1, meter: [-0.5, -14.8, -12.4], clip: [3.2, -0.4] });
    onidle(150, 60); frame(); onidleout();
    zrect(120, 30, 160, 60); frame();
    clip(0); duck(0); frame(); zdbl(1, 1); frame();
});

// no zoom effect after a reset: the picture after Option-double-click equals a never-zoomed one (same data, all tiles redrawn)
run("zoom_none_identical", function () {
    zbegin(); stereo(3); sc(1); duck(1); playhead(1);
    invalidate(); frame();
    var h0 = hashStr(cur.last.join("\n"));
    zrect(100, 20, 200, 100); frame(); zrect(120, 30, 160, 60); frame(); zclick(10, 10); frame(); zdbl(1, 1);
    onidleout(); invalidate(); frame();
    expectTrue(hashStr(cur.last.join("\n")) === h0, "picture after the reset differs from the never-zoomed one");
});

// Auto Offset corner text (top left): `pdc <smp> <auto>` + the trim echo. Auto off / no pdc message = no text.
run("pdc_text", function () {
    alignBegin();
    expectTrue(!hasText(/^PDC/), "text without a pdc message");
    pdc(4370, 1); offset(2.5); frame();
    expectTrue(hasText(/^PDC 4370 smp \(91\.0 ms\)  trim \+2\.5 ms$/), "pdc + trim text: " + texts().join("|"));
    offset(-1.5); frame();
    expectTrue(hasText(/^PDC 4370 smp \(91\.0 ms\)  trim -1\.5 ms$/), "negative trim text: " + texts().join("|"));
    offset(0); frame();
    expectTrue(hasText(/^PDC 4370 smp \(91\.0 ms\)$/), "text without a trim: " + texts().join("|"));
    pdc(0, 1); frame();
    expectTrue(hasText(/^PDC 0 smp \(0\.0 ms\)$/), "zero pdc text: " + texts().join("|"));
    pdc(4370, 0); offset(2.5); frame();
    expectTrue(!hasText(/^PDC/), "text with Auto off");
    pdc(4370, 1); frame({ win: 1, tempo: 120, sr: 44100 });
    expectTrue(hasText(/^PDC 4370 smp \(99\.1 ms\)  trim \+2\.5 ms$/), "ms follows the sample rate: " + texts().join("|"));
    onidle(100, 100); frame();                 // hover box elsewhere: text stays
    expectTrue(hasText(/^PDC/), "text hidden by a far hover box");
    onidleout(); mgraphics.size = [212, 169]; onresize(212, 169); frame(); mgraphics.size = [420, 169]; onresize(420, 169); frame();   // other size
});
// the text avoids the Clip threshold tab (x 0, can reach the top) and the zoom label stays top right
run("pdc_text_clip_zoom", function () {
    clipBegin(0, 0, false, 0);
    pdc(4370, 1); frame();
    expectTrue(!hasText(/^PDC/), "text under the threshold tab at 0 dB");
    clipthr(-30); frame();
    expectTrue(hasText(/^PDC/), "text missing with the tab low");
    clip(0); zrect(100, 20, 200, 100); frame();
    expectTrue(hasText(/^PDC/) && hasText(/Opt\/Alt-click/), "text or zoom label missing while zoomed");
});
// Cmd-click align with a trim: the new trim = trim + distance in ms (the automatic part is not touched)
run("align_trim_pdc", function () {
    alignBegin(); burst(266, 10, 0.8); pdc(4370, 1);
    offset(2.5); mdown(60, 80, false, true); expectOut("offsetset 4.9");     // 2.5 + 2.44 = 4.94
    offset(-3); mdown(60, 80, false, true); expectOut("offsetset -0.6");     // -3 + 2.44 = -0.56
    offset(-50); mdown(60, 80, false, true); expectOut("offsetset -47.6");   // -50 + 2.44
    offset(1599); mdown(60, 80, false, true); expectOut("offsetset 1600");   // clamped to the range maximum
});

// output: one JSON document between markers (jsc prints everything to stdout)
print("@@RESULT@@" + JSON.stringify({ mode: TEST.reqMode, loader: Object.keys(LOADER), results: RESULTS }));
