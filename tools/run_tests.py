#!/usr/bin/env python3
"""
run_tests.py -- one-command regression test for duckScope's v8ui JavaScript

What: runs the scope renderer (scope_view.js + its modules) under macOS `jsc` (JavaScriptCore)
      with the mocks in test/ (mgraphics / MGraphics / Image / Buffer recorders, synthetic
      buffers) through ~130 scripted scenarios and compares the recorded drawing commands
      (hash per frame, Console lines, stroke / color / blit counts) with the golden snapshot
      test/golden/regression.json. The run is repeated for each require() resolution mode
      (dot, bare = the two loader patterns of scope_view.js) and must give identical output.
Why:  refactors must not change the picture unintentionally. Identical command
      streams = identical picture.

Usage (project root):
    python3 tools/run_tests.py            compare with golden, exit 1 on any difference
    python3 tools/run_tests.py --update   rewrite the golden file (ONLY for intended visual changes!)

Also runs test/sc_routing_test.js, test/pdc_scan_test.js, test/shape_model_test.js, test/clip_overlay_test.js, test/ui_dim_test.js, test/band_mix_test.js and test/xover_linear_test.js; the loader-failure check expects one error line per module (15).
"""

import json
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
GOLDEN = ROOT / "test" / "golden" / "regression.json"
JSC_CANDIDATES = [
    "/System/Library/Frameworks/JavaScriptCore.framework/Versions/Current/Helpers/jsc",
    "/System/Library/Frameworks/JavaScriptCore.framework/Helpers/jsc",
    "/usr/local/bin/jsc",
]
MODES = ["dot", "bare"]              # require() resolution modes the loader must work with
MARK = "@@RESULT@@"


def find_jsc():
    """Return the path of the jsc binary or exit with a message."""
    for c in JSC_CANDIDATES:
        if Path(c).exists():
            return c
    sys.exit("jsc (JavaScriptCore shell) not found; looked in: " + ", ".join(JSC_CANDIDATES))


def run_mode(mode, extra=None):
    """Run the regression script under jsc for one require mode; return the parsed results dict."""
    cmd = [find_jsc(), "test/mocks.js", "test/fixtures.js", "test/regression.js", "--", str(ROOT), mode]
    p = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True)
    if p.returncode != 0 or MARK not in p.stdout:
        sys.exit("jsc failed (mode %s):\n%s\n%s" % (mode, p.stdout[-2000:], p.stderr[-2000:]))
    return json.loads(p.stdout.split(MARK, 1)[1])


# Expected module-loader Console line per require mode
EXPECT_LOADER = {"dot": "duckScope: modules loaded via ./sub/name",
                 "bare": "duckScope: modules loaded via bare name"}


def diff(golden, new):
    """Compare two result dicts. Returns a list of human-readable difference lines."""
    out = []
    for name in sorted(set(golden) | set(new)):
        g, n = golden.get(name), new.get(name)
        if g is None or n is None:
            out.append("%s: %s" % (name, "missing in new run" if n is None else "not in golden"))
        elif g != n:
            if "error" in n:
                out.append("%s: ERROR %s" % (name, n["error"]))
                continue
            why = []
            for key in ("posts", "strokes", "blits", "colors", "surfaces", "out", "shapeVals"):
                if g.get(key) != n.get(key):
                    why.append("%s %s -> %s" % (key, g.get(key) if key != "posts" else "...", n.get(key) if key != "posts" else "..."))
            gf, nf = g.get("frames", []), n.get("frames", [])
            if len(gf) != len(nf):
                why.append("frame count %d -> %d" % (len(gf), len(nf)))
            for i, (a, b) in enumerate(zip(gf, nf)):
                if a != b:
                    why.append("first differing frame %d (commands %s -> %s)" % (i, a["n"], b["n"]))
                    break
            out.append("%s: %s" % (name, "; ".join(why) or "differs"))
    return out


def summarize(results):
    """One-line statistics proving the golden data is not trivial."""
    ok = [v for v in results.values() if "error" not in v]
    return "%d scenarios, %d frames, strokes %d, blits %d, max distinct colors %d, errors %d" % (
        len(results), sum(len(v["frames"]) for v in ok), sum(v["strokes"] for v in ok),
        sum(v["blits"] for v in ok), max(v["colors"] for v in ok), len(results) - len(ok))


def main():
    args = sys.argv[1:]
    update = "--update" in args
    run0 = run_mode(MODES[0])
    first = run0["results"]
    print("run (%s): %s" % (MODES[0], summarize(first)))
    if update:
        GOLDEN.parent.mkdir(exist_ok=True)
        GOLDEN.write_text(json.dumps(first, indent=1, sort_keys=True) + "\n")
        print("golden rewritten: %s" % GOLDEN.relative_to(ROOT))
        return 0
    if not GOLDEN.exists():
        sys.exit("no golden file; run with --update on known-good code first")
    golden = json.loads(GOLDEN.read_text())
    bad = 0
    for mode in MODES:
        run = run0 if mode == MODES[0] else run_mode(mode)
        res = run["results"]
        d = diff(golden, res)
        print("mode %-4s: %d scenarios, %d differences; loader line: %s" % (mode, len(res), len(d), run.get("loader") or "(none)"))
        if run.get("loader") and run["loader"] != [EXPECT_LOADER[mode]]:
            print("   LOADER LINE MISMATCH, expected %s" % EXPECT_LOADER[mode])
            bad += 1
        for line in d[:20]:
            print("   " + line)
        bad += len(d)
    # loader failure: nothing resolves -> no exception, one error line per module, no success line
    lf = run_mode("none")["loaderFail"]
    errs = [p for p in lf.get("posts", []) if p.startswith("duckScope: could not load module")]
    ok = lf["error"] is None and lf.get("frames") == 4 and len(errs) == 15 and not any("modules loaded via" in p for p in lf["posts"])
    print("mode none: loader failure handling %s (%d 'could not load module' lines, error=%s)" % ("ok" if ok else "FAILED", len(errs), lf["error"]))
    if not ok:
        bad += 1
    # sidechain routing menus (sc_routing.js) against a mock Live API (4b redesign)
    p = subprocess.run([find_jsc(), "test/sc_routing_test.js", "--", str(ROOT)], cwd=ROOT, capture_output=True, text=True)
    sc_ok = p.returncode == 0 and "SC ROUTING TEST OK" in p.stdout
    print("sc_routing: %s" % (p.stdout.strip() if sc_ok else "FAILED\n" + p.stdout[-1500:] + p.stderr[-1500:]))
    if not sc_ok:
        bad += 1
    # pdc_scan.js delay-compensation offset against a mock Live API
    p = subprocess.run([find_jsc(), "test/pdc_scan_test.js", "--", str(ROOT)], cwd=ROOT, capture_output=True, text=True)
    pd_ok = p.returncode == 0 and "PDC SCAN TEST OK" in p.stdout
    print("pdc_scan: %s" % (p.stdout.strip() if pd_ok else "FAILED\n" + p.stdout[-1500:] + p.stderr[-1500:]))
    if not pd_ok:
        bad += 1
    # xover_linear.js mask + latency switch against tools/linear_model.py values
    p = subprocess.run([find_jsc(), "test/xover_linear_test.js", "--", str(ROOT)], cwd=ROOT, capture_output=True, text=True)
    xl_ok = p.returncode == 0 and "XOVER LINEAR TEST OK" in p.stdout
    print("xover_linear: %s" % (p.stdout.strip() if xl_ok else "FAILED\n" + p.stdout[-1500:] + p.stderr[-1500:]))
    if not xl_ok:
        bad += 1
    # pure unit test of js/shape/shape_model.js
    p = subprocess.run([find_jsc(), "test/shape_model_test.js", "--", str(ROOT)], cwd=ROOT, capture_output=True, text=True)
    sh_ok = p.returncode == 0 and "SHAPE MODEL TEST OK" in p.stdout
    print("shape_model: %s" % (p.stdout.strip() if sh_ok else "FAILED\n" + p.stdout[-1500:] + p.stderr[-1500:]))
    if not sh_ok:
        bad += 1
    # pure unit test of js/scope/clip_overlay.js and the meter CLIP / TP rows
    p = subprocess.run([find_jsc(), "test/clip_overlay_test.js", "--", str(ROOT)], cwd=ROOT, capture_output=True, text=True)
    co_ok = p.returncode == 0 and "CLIP OVERLAY TEST OK" in p.stdout
    print("clip_overlay: %s" % (p.stdout.strip() if co_ok else "FAILED\n" + p.stdout[-1500:] + p.stderr[-1500:]))
    if not co_ok:
        bad += 1
    # pure unit test of ui_dim.js (dim rules, change-only output)
    p = subprocess.run([find_jsc(), "test/ui_dim_test.js", "--", str(ROOT)], cwd=ROOT, capture_output=True, text=True)
    ud_ok = p.returncode == 0 and "UI DIM TEST OK" in p.stdout
    print("ui_dim: %s" % (p.stdout.strip() if ud_ok else "FAILED\n" + p.stdout[-1500:] + p.stderr[-1500:]))
    if not ud_ok:
        bad += 1
    # pure unit test of js/color/band_mix.js (Band Mix / Band Mix Bright) and their pixel_color.js wiring
    p = subprocess.run([find_jsc(), "test/band_mix_test.js", "--", str(ROOT)], cwd=ROOT, capture_output=True, text=True)
    bm_ok = p.returncode == 0 and "BAND MIX TEST OK" in p.stdout
    print("band_mix: %s" % (p.stdout.strip() if bm_ok else "FAILED\n" + p.stdout[-1500:] + p.stderr[-1500:]))
    if not bm_ok:
        bad += 1
    # crossover flatness: LP + HP sum of tools/xover_model.py must stay within 0.01 dB
    sys.path.insert(0, str(ROOT / "tools"))
    import xover_model
    worst = max(xover_model.sum_deviation_db(fc, sr, sl) for fc in (40, 160, 500) for sr in (44100, 48000, 96000) for sl in (0, 1, 2))
    xo_ok = worst < 0.01
    print("xover flatness: %s (max deviation %.6f dB)" % ("ok" if xo_ok else "FAILED", worst))
    if not xo_ok:
        bad += 1
    print("RESULT: %s" % ("OK, 0 diffs vs golden" if not bad else "FAILED, %d diffs" % bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
