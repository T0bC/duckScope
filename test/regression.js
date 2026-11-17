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
 Phase 4a (stereo_*): Stereo 1 Side / 2 M+S Overlay / 3 M/S Stacked via the `stereo` message and the 3-argument
   buffers message: matrix (3 modes x 2 ramps x 3 draw modes x incr / full), resize, hover + pin in both Stacked lanes and in
   the single-lane modes, switching incl. back to Mid and out-of-range values, missing side buffer (fallback to Mid, one
   Console line), paint Console lines, signal kinds, Ghost off, freeze, jumps.
 Phase 4b-2 (sc_*): sidechain layer via `sc` / `scview` / `scramp` and the 4-argument buffers message: sc off (= today),
   SC View Lane above / On top x Stereo Mid / Side / Overlay / Stacked x incr / full x ramps / draw modes, SC Ramp change,
   missing sc buffer, hover + pin in the SC lane, resize, switching, Console lines, signal kinds.
 Usage: jsc mocks.js fixtures.js regression.js -- <deviceRoot> [requireMode]
 PHASES 4b-2 (sidechain scenarios), 4a (stereo scenarios), 3d.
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

// ---------------------------------------------------------------- Phase 4a: Stereo modes (Mid scenarios above are unchanged)
// bind3(): the buffers message with the side buffer as third argument (as the patch sends it since 4a)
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


// ---------------------------------------------------------------- Phase 4b-2: sidechain layer (all scenarios above unchanged)
// bind4(): the buffers message with the side and sc buffers (as the patch sends it since 4b-2)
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
    scramp(42); frames(1, 60);                              // clamps to 9
    scramp(-3); frames(1, 60);                              // clamps to 0
    scview(1); ramp(5); scramp(2); frames(2, 80);
    ramp(0); frames(1, 80); scramp(5); frames(1, 80);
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

// output: one JSON document between markers (jsc prints everything to stdout)
print("@@RESULT@@" + JSON.stringify({ mode: TEST.reqMode, loader: Object.keys(LOADER), results: RESULTS }));
