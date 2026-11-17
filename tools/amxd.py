#!/usr/bin/env python3
"""
amxd.py — convert a Max for Live device (.amxd) to editable JSON and back.

Why: an .amxd file is a small binary header followed by the Max patch as JSON.
Editing the JSON as a normal text file lets us diff, review and script patch
changes. This tool is the only thing that should ever write duckScope.amxd.

File layout of an (unfrozen) .amxd, all integers little-endian uint32:

    b"ampf"  u32=4  b"aaaa"           magic + device type ("aaaa" = audio effect)
    b"meta"  u32=4  u32=<meta value>  meta block (value preserved as read)
    b"ptch"  u32=N  <N bytes>         patch: UTF-8 JSON + one trailing b"\\x00"

Frozen devices store "mx@c" (compressed container) after "ptch" instead of JSON.
Those are NOT supported — freeze only release copies, never the dev device.

Commands (run from the project root):

    python3 tools/amxd.py unpack              duckScope.amxd -> src/duckScope.json + src/header.json
    python3 tools/amxd.py pack                src/duckScope.json -> duckScope.amxd (runs lint first)
    python3 tools/amxd.py lint [file.json]    check patch JSON, exit 1 on any error
    python3 tools/amxd.py roundtrip FILE.amxd unpack + pack in memory, must be byte-identical

gen~ code includes (pack time only; Max never sees the part files):
    A gen~ codebox whose code starts with the line
        // @include gen/analysis.genexpr
    gets the content of that file (path relative to the project / device folder)
    appended below that line on every pack. The .genexpr file is the single source
    of truth; edit it, not the codebox text inside the JSON.
    Inside a .genexpr, a line consisting of
        // @include gen/bands.genexpr
    is replaced by that file's content (textually, in place, recursively; an include
    cycle is an error). genexpr has no includes of its own, so declarations (Param /
    Buffer / History) must stay in the main file; part files contain code only.
    (Phase 3d: before, only the single top-line include existed.)

    Phase 4a: per-instance includes. The same part can be pasted twice for two signal paths
    (main and side) without hand-duplicating the code:
        // @include gen/bands.genexpr as side
    expands the part as instance "side"; a bare include inherits the instance of the file it is in
    (the top-level file = instance "main"). Inside a part file:
      * the token  @@  marks a per-instance name suffix: it expands to "" for main and to the
        instance suffix (side = "S") otherwise, e.g. `lo_a_z1@@` -> lo_a_z1 / lo_a_z1S, `mono@@`
        -> mono / monoS. Names without the token are SHARED between the instances.
      * instance word renames (side: scope0 -> side0) apply to whole words, so the column writer
        can poke another buffer without a second copy of the code.
      * `// @if main` ... `// @endif` (also `// @if side`): the enclosed lines are kept only for that
        instance (e.g. the shared meta writes). The marker lines themselves never reach the output.
      * `// @instance begin` ... `// @instance end` marks a block of declarations (History ...) in
        the main file; the line `// @instance-decls side` expands that block once more as the
        side instance (declarations must stay in one block at the top of the codebox).
    The main instance expands to exactly the pre-4a text (tokens -> "", markers dropped).
    Phase 4b-2: a third instance "sc" (suffix "C", scope0 -> sc0) pastes the same parts for the sidechain audio
    (`// @include gen/bands.genexpr as sc`, `// @instance-decls sc`). Pack fails if two declarations of one
    codebox end up with the same name (check_instance_names), so a suffix collision cannot slip through.
"""

import json
import re
import struct
import sys
from pathlib import Path

# ---------------------------------------------------------------- paths
ROOT = Path(__file__).resolve().parent.parent       # project root (duckScope/)
DEFAULT_AMXD = ROOT / "duckScope.amxd"
SRC_JSON = ROOT / "src" / "duckScope.json"
SRC_HEADER = ROOT / "src" / "header.json"

# Strings that must never appear in the device (tracking / phone-home code).
# Checked case-insensitively on every lint.
TRACKING_PATTERN = re.compile(r"udpsend|maxurl|launchbrowser|gestalt|telemetry", re.I)

INCLUDE_PATTERN = re.compile(r"^// @include (\S+\.genexpr)[^\n]*\n?")           # first line of a codebox
# a whole line inside a .genexpr; optional "as <instance>" (Phase 4a)
NESTED_INCLUDE = re.compile(r"^([ \t]*)// @include (\S+\.genexpr)(?:[ \t]+as[ \t]+(\w+))?[ \t]*$")
IF_LINE = re.compile(r"^[ \t]*// @if (\w+)[ \t]*$")                  # Phase 4a: keep lines only for that instance
ENDIF_LINE = re.compile(r"^[ \t]*// @endif[ \t]*$")
INST_BEGIN = re.compile(r"^[ \t]*// @instance begin[ \t]*$")        # Phase 4a: declaration block to clone
INST_END = re.compile(r"^[ \t]*// @instance end[ \t]*$")
INST_DECLS = re.compile(r"^[ \t]*// @instance-decls (\w+)[ \t]*$")   # Phase 4a: emit the block as that instance

# Phase 4a instances: token "@@" -> suffix; whole-word renames. "main" must expand to the pre-4a text.
INSTANCES = {
    "main": {"suffix": "", "words": {}},
    "side": {"suffix": "S", "words": {"scope0": "side0"}},
    # Phase 4b-2: sidechain audio instance (suffix "C" is unused by any main / side name; checked at pack time by
    # check_instance_names below). Writes buffer sc0 like main writes scope0.
    "sc": {"suffix": "C", "words": {"scope0": "sc0"}},
}
SUFFIX_TOKEN = "@@"


# ================================================================ binary I/O
def read_amxd(path):
    """Parse an .amxd file. Returns (device_type: bytes, meta_value: int, json_text: str)."""
    data = Path(path).read_bytes()
    if data[0:4] != b"ampf" or data[12:16] != b"meta" or data[24:28] != b"ptch":
        sys.exit(f"{path}: not an unfrozen .amxd (unexpected header)")
    device_type = data[8:12]                                  # b"aaaa" for audio effects
    meta_value = struct.unpack("<I", data[20:24])[0]
    length = struct.unpack("<I", data[28:32])[0]
    payload = data[32:32 + length]
    if payload[:4] == b"mx@c":
        sys.exit(f"{path}: frozen device (mx@c) — not supported")
    if len(payload) != length or not payload.endswith(b"\x00"):
        sys.exit(f"{path}: patch length mismatch or missing null terminator")
    return device_type, meta_value, payload[:-1].decode("utf-8")


def build_amxd(device_type, meta_value, json_text):
    """Assemble .amxd bytes from header values and JSON text."""
    payload = json_text.encode("utf-8") + b"\x00"
    return (b"ampf" + struct.pack("<I", 4) + device_type
            + b"meta" + struct.pack("<II", 4, meta_value)
            + b"ptch" + struct.pack("<I", len(payload)) + payload)


# ================================================================ gen~ includes
def iter_boxes(patcher, prefix=""):
    """Yield (path_prefix, box) for every box, recursing into embedded subpatchers."""
    for wrapper in patcher.get("boxes", []):
        box = wrapper["box"]
        yield prefix, box
        if isinstance(box.get("patcher"), dict):
            yield from iter_boxes(box["patcher"], prefix + box["id"] + "::")


def rename_for(line, instance):
    """Apply the per-instance renames of INSTANCES[instance] to one line: the token @@ -> suffix and
    whole-word replacements (Phase 4a)."""
    if instance not in INSTANCES:
        sys.exit(f"unknown include instance '{instance}' (known: {', '.join(INSTANCES)})")
    inst = INSTANCES[instance]
    line = line.replace(SUFFIX_TOKEN, inst["suffix"])
    for old, new in inst["words"].items():
        line = re.sub(r"\b" + re.escape(old) + r"\b", new, line)
    return line


def expand_genexpr(rel, stack=(), instance="main"):
    """Return the text of project file `rel` as instance `instance` ("main" = unchanged text) with every
    '// @include X.genexpr [as inst]' line replaced (recursively, in place) by the expanded text of X.
    `stack` = files being expanded (cycle check). See the module doc for @@, @if, @instance."""
    src = ROOT / rel
    if not src.exists():
        sys.exit(f"include not found: {src}")
    if rel in stack:
        sys.exit("include cycle: " + " -> ".join(stack + (rel,)))
    lines = src.read_text().split("\n")
    # pre-scan: the "@instance begin/end" declaration block (raw lines, renamed per use)
    region, in_region = [], False
    for line in lines:
        if INST_BEGIN.match(line):
            in_region = True
        elif INST_END.match(line):
            in_region = False
        elif in_region:
            region.append(line)
    out, active = [], [True]            # active = stack of @if conditions
    for line in lines:
        m = IF_LINE.match(line)
        if m:
            active.append(active[-1] and m.group(1) == instance)
            continue
        if ENDIF_LINE.match(line):
            if len(active) == 1:
                sys.exit(f"{rel}: @endif without @if")
            active.pop()
            continue
        if not active[-1] or INST_BEGIN.match(line) or INST_END.match(line):
            continue
        m = INST_DECLS.match(line)
        if m:
            out.extend(rename_for(r, m.group(1)) for r in region)
            continue
        m = NESTED_INCLUDE.match(line)
        if m:
            sub = expand_genexpr(m.group(2), stack + (rel,), m.group(3) or instance)
            sub = sub[:-1] if sub.endswith("\n") else sub   # the include line is replaced by the part's lines
            indent = m.group(1)
            out.append("\n".join((indent + l if (indent and l) else l) for l in sub.split("\n")))
        else:
            out.append(rename_for(line, instance))
    if len(active) != 1:
        sys.exit(f"{rel}: @if without @endif")
    return "\n".join(out)


DECL_PATTERN = re.compile(r"^\s*(?:History|Param|Buffer|Data|Delay)\s+(\w+)")


def check_instance_names(code):
    """Phase 4b-2: exit if a gen~ declaration (History / Param / Buffer ...) name occurs twice in the expanded
    codebox text, e.g. because an instance suffix collides with a main name."""
    seen = set()
    for line in code.split("\n"):
        for decl in re.split(r";\s*", line):
            m = DECL_PATTERN.match(decl)
            if m:
                if m.group(1) in seen:
                    sys.exit(f"gen~ declaration '{m.group(1)}' occurs twice after include expansion (instance suffix collision?)")
                seen.add(m.group(1))


def apply_includes(patch):
    """Replace codebox bodies that start with '// @include X.genexpr' with file X. Returns True if changed."""
    changed = False
    for _, box in iter_boxes(patch["patcher"]):
        code = box.get("code")
        if box.get("maxclass") != "codebox" or not isinstance(code, str):
            continue
        m = INCLUDE_PATTERN.match(code)
        if not m:
            continue
        new_code = m.group(0).rstrip("\n") + "\n" + expand_genexpr(m.group(1))
        check_instance_names(new_code)
        if new_code != code:
            box["code"] = new_code
            changed = True
    return changed


# ================================================================ lint
def lint_patcher(patcher, errors, prefix="", longnames=None):
    """Check one patcher level (and its subpatchers). Appends messages to errors."""
    boxes = {b["box"]["id"]: b["box"] for b in patcher.get("boxes", [])}

    # 1. patchlines must connect existing boxes on valid inlet/outlet indices
    for line in patcher.get("lines", []):
        pl = line["patchline"]
        (src_id, outlet), (dst_id, inlet) = pl["source"], pl["destination"]
        src, dst = boxes.get(src_id), boxes.get(dst_id)
        if src is None or dst is None:
            errors.append(f"{prefix}line {src_id}->{dst_id}: box missing")
            continue
        if outlet >= src.get("numoutlets", 0):
            errors.append(f"{prefix}line {src_id}:{outlet}: outlet index out of range")
        if inlet >= dst.get("numinlets", 0):
            errors.append(f"{prefix}line ->{dst_id}:{inlet}: inlet index out of range")

    # 2. scripting names unique per patcher level
    seen = {}
    for box in boxes.values():
        name = box.get("varname")
        if name:
            if name in seen:
                errors.append(f"{prefix}duplicate varname '{name}' ({seen[name]}, {box['id']})")
            seen[name] = box["id"]

    # 3. Live parameters: unique long names
    for box in boxes.values():
        if box.get("parameter_enable") == 1:
            vo = box.get("saved_attribute_attributes", {}).get("valueof", {})
            ln = vo.get("parameter_longname")
            if not ln:
                errors.append(f"{prefix}{box['id']}: parameter without parameter_longname")
            elif longnames is not None:
                if ln in longnames:
                    errors.append(f"{prefix}{box['id']}: duplicate parameter longname '{ln}'")
                longnames.add(ln)

    # recurse into embedded subpatchers (not gen~ internals: they have no Live params)
    for box in boxes.values():
        if isinstance(box.get("patcher"), dict):
            lint_patcher(box["patcher"], errors, prefix + box["id"] + "::", longnames)


def lint(patch, raw_text):
    """Lint whole patch. Returns list of error strings (empty = ok)."""
    errors = []
    top = patch["patcher"]
    lint_patcher(top, errors, longnames=set())

    # every parameter box must be listed in the top-level "parameters" table
    params = top.get("parameters", {})
    for prefix, box in iter_boxes(top):
        if box.get("parameter_enable") == 1 and (prefix + box["id"]) not in params:
            errors.append(f"{prefix}{box['id']}: missing entry in patcher 'parameters'")

    for m in TRACKING_PATTERN.finditer(raw_text):
        errors.append(f"tracking code found: '{m.group(0)}' at char {m.start()}")
    return errors


# ================================================================ commands
def cmd_unpack(amxd=DEFAULT_AMXD):
    device_type, meta, text = read_amxd(amxd)
    SRC_JSON.parent.mkdir(exist_ok=True)
    SRC_JSON.write_text(text)          # verbatim: Max output is already pretty-printed
    SRC_HEADER.write_text(json.dumps({"device_type": device_type.decode(), "meta": meta}, indent=2) + "\n")
    print(f"unpacked {amxd} -> {SRC_JSON.relative_to(ROOT)}")


def pack_text(text):
    """Apply includes + lint. Returns final JSON text or exits on lint errors."""
    patch = json.loads(text)
    if apply_includes(patch):
        # Re-serialize only when something changed, so untouched files round-trip byte-identical.
        text = json.dumps(patch, indent=4, ensure_ascii=False) + "\n"
    errors = lint(patch, text)
    if errors:
        print("LINT FAILED:\n  " + "\n  ".join(errors))
        sys.exit(1)
    return text


def cmd_pack():
    header = json.loads(SRC_HEADER.read_text())
    text = pack_text(SRC_JSON.read_text())
    DEFAULT_AMXD.write_bytes(build_amxd(header["device_type"].encode(), header["meta"], text))
    print(f"packed {SRC_JSON.relative_to(ROOT)} -> {DEFAULT_AMXD.name} (lint ok)")


def cmd_lint(path=SRC_JSON):
    text = Path(path).read_text()
    errors = lint(json.loads(text), text)
    if errors:
        print("LINT FAILED:\n  " + "\n  ".join(errors))
        sys.exit(1)
    print(f"lint ok: {path}")


def cmd_roundtrip(path):
    """Unpack + rebuild in memory; bytes must match. Lint is NOT applied (original may contain tracking)."""
    original = Path(path).read_bytes()
    device_type, meta, text = read_amxd(path)
    rebuilt = build_amxd(device_type, meta, text)
    if rebuilt != original:
        sys.exit(f"roundtrip FAILED: {path}")
    print(f"roundtrip ok: {path} ({len(original)} bytes)")


if __name__ == "__main__":
    args = sys.argv[1:]
    if not args or args[0] not in ("unpack", "pack", "lint", "roundtrip"):
        sys.exit(__doc__)
    cmd, rest = args[0], args[1:]
    {"unpack": cmd_unpack, "pack": cmd_pack, "lint": cmd_lint, "roundtrip": cmd_roundtrip}[cmd](*rest)
