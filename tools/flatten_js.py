#!/usr/bin/env python3
"""
flatten_js.py -- FLAT FALLBACK for the JS module layout (NOT run automatically)

What: moves js/scope/<name>.js -> scope_<name>.js and js/color/<name>.js -> color_<name>.js into the
      device root and rewrites the loadModule(...) calls in scope_view.js to the new names.
Why:  Phase 3d loads modules from subfolders with require("js/scope/x.js") etc. If v8ui cannot resolve
      subfolder paths (Console: "duckScope: could not load module ..."), only a bare name like
      require("colormaps.js") is known to work (verified Phase 3). Run this once, re-add the device
      (or just reload scope_view.js), test again.
Use:  python3 tools/flatten_js.py [project_root]     (default: the device folder this tool is in)
      The old js/ folders are removed if empty. Not reversible by the tool (use git to undo). Afterwards
      tools/run_tests.py's modes "sub"/"dot" no longer apply to the flat layout; check it with
      `jsc test/mocks.js test/fixtures.js test/regression.js -- <root> bare` (0 diffs expected).
Phases: 3d.
"""

import re
import sys
from pathlib import Path

ROOT = Path(sys.argv[1]).resolve() if len(sys.argv) > 1 else Path(__file__).resolve().parent.parent
PREFIX = {"js/scope": "scope_", "js/color": "color_"}


def main():
    entry = ROOT / "scope_view.js"
    text = entry.read_text()
    moved = []
    for sub, prefix in PREFIX.items():
        folder = ROOT / sub
        if not folder.is_dir():
            continue
        for f in sorted(folder.glob("*.js")):
            f.rename(ROOT / (prefix + f.name))
            moved.append((sub, f.name, prefix + f.name))
        try:
            folder.rmdir()
        except OSError:
            pass
    # loadModule("js/scope", "columns.js") -> loadModule(".", "scope_columns.js"): the first loader
    # pattern becomes require("./scope_columns.js"), the third (bare name) is the verified one.
    for sub, name, flat in moved:
        text = text.replace('loadModule("%s", "%s")' % (sub, name), 'loadModule(".", "%s")' % flat)
    entry.write_text(text)
    try:
        (ROOT / "js").rmdir()
    except OSError:
        pass
    for sub, name, flat in moved:
        print("%s/%s -> %s" % (sub, name, flat))
    left = re.findall(r'loadModule\("js/', text)
    print("done; %d loadModule calls still point into js/ (should be 0)" % len(left))


if __name__ == "__main__":
    main()
