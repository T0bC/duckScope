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

    python3 tools/amxd.py unpack [FILE.amxd]  duckScope.amxd -> src/patch/ (split source) + src/header.json
    python3 tools/amxd.py pack                src/patch/ -> duckScope.amxd (runs lint first)
    python3 tools/amxd.py lint [file.json]    check the patch (default: merged src/patch/), exit 1 on any error
    python3 tools/amxd.py roundtrip FILE.amxd binary unpack + rebuild in memory, must be byte-identical
    python3 tools/amxd.py check [FILE.amxd]   source roundtrip: split + merge + pack in memory, must give
                                              the same .amxd bytes (touches no files)

Patch source split. The patch JSON is not kept as one file; it lives in src/patch/:

    patcher.json        patcher-level keys in their original order; "boxes" / "lines" / "parameters"
                        hold the placeholders "@sections" / "@sections" / "@parameters.json"
    parameters.json     the patcher-level "parameters" table (obj id -> names, parameterbanks, ...)
    sections.json       MANIFEST: {"<section>": ["obj-N", ...], ...}; section order = file number NN.
                        The key "_about" (also in order.json) is an explanation for readers; tools ignore it.
                        Every box must be listed under exactly the section whose file holds it.
    sections/NN_<section>.json
                        {"boxes": [...], "lines": [...]}, ONE box / patchline per line (compact JSON),
                        so a box is one grep hit. A patchline lives in the section of its SOURCE box.
    README.md           human / onboarding explanation of these files (hand-written, never generated)
    order.json          box id order (= z-order) and patchline order of the last unpack, so pack
                        rebuilds the exact same JSON. Ids / lines missing from it (new ones) are
                        appended at the end in manifest + file order; stale entries are ignored.

    Adding a box: put its {"box": ...} line into a section file AND its id into sections.json under
    that section (pack fails otherwise). `python3 tools/patch.py next-id` gives a free id.
    unpack puts boxes that are not in the manifest (e.g. added in the Max editor) into the section
    "unassigned"; pack refuses to build until they are moved to a real section.
    unpack also collapses every gen~ codebox that starts with "// @include X.genexpr" back to that
    one line (pack re-expands it), so the generated gen~ code never sits in the source.
    Formatting: pack writes json.dumps(indent=4). A device saved by the Max editor (Max's own
    formatting) therefore changes whitespace on the first unpack -> pack; the content stays equal.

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

    per-instance includes. The same part can be pasted twice for two signal paths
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
    The main instance expands to exactly the unsuffixed original text (tokens -> "", markers dropped).
    a third instance "sc" (suffix "C", scope0 -> sc0) pastes the same parts for the sidechain audio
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
SRC_HEADER = ROOT / "src" / "header.json"
SRC_PATCH = ROOT / "src" / "patch"                  # split source (see module doc)
SECTIONS_DIR = SRC_PATCH / "sections"
UNASSIGNED = "unassigned"                           # section for boxes missing from the manifest
ABOUT_KEY = "_about"                                # one-sentence explanation at the top of sections / order.json
ABOUT_SECTIONS = ("Which patch section each Max box belongs to (obj-N = box id from Max, no meaning of its own; "
                  "look one up with: python3 tools/patch.py show obj-N). Add a new box's id here. See README.md.")
ABOUT_ORDER = ("GENERATED by tools/amxd.py unpack - do not edit. Box z-order and patchline order of the device, "
               "so pack rebuilds it byte for byte. New boxes / lines need no entry. See README.md.")
BOXES_PH, LINES_PH, PARAMS_PH = "@sections", "@sections", "@parameters.json"   # placeholders in patcher.json

# Strings that must never appear in the device (tracking / phone-home code).
# Checked case-insensitively on every lint.
TRACKING_PATTERN = re.compile(r"udpsend|maxurl|launchbrowser|gestalt|telemetry", re.I)
# The only network uses: opening the project pages (the one message box `; max launchbrowser $1`; the URLs live
# in info_icon.js) and the release check (the GitHub API URL, only in update_check.js).
OPEN_MESSAGE = "; max launchbrowser $1"
PAGE_URLS = ("https://t0bc.github.io/duckScope/", "https://github.com/T0bC/duckScope/releases")
API_URL = "https://api.github.com/repos/T0bC/duckScope/releases/latest"
UPDATE_FILE = "update_check.js"
URL_PATTERN = re.compile(r"https?://[^\s\"'`)<>]+", re.I)

INCLUDE_PATTERN = re.compile(r"^// @include (\S+\.genexpr)[^\n]*\n?")           # first line of a codebox
# a whole line inside a .genexpr; optional "as <instance>"
NESTED_INCLUDE = re.compile(r"^([ \t]*)// @include (\S+\.genexpr)(?:[ \t]+as[ \t]+(\w+))?[ \t]*$")
IF_LINE = re.compile(r"^[ \t]*// @if (\w+)[ \t]*$")                  # keep lines only for that instance
ENDIF_LINE = re.compile(r"^[ \t]*// @endif[ \t]*$")
INST_BEGIN = re.compile(r"^[ \t]*// @instance begin[ \t]*$")        # declaration block to clone
INST_END = re.compile(r"^[ \t]*// @instance end[ \t]*$")
INST_DECLS = re.compile(r"^[ \t]*// @instance-decls (\w+)[ \t]*$")   # emit the block as that instance

# Instances: token "@@" -> suffix; whole-word renames. "main" must expand to the unsuffixed original text.
INSTANCES = {
    "main": {"suffix": "", "words": {}},
    "side": {"suffix": "S", "words": {"scope0": "side0"}},
    # sidechain audio instance (suffix "C" is unused by any main / side name; checked at pack time by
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
    whole-word replacements."""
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
    """exit if a gen~ declaration (History / Param / Buffer ...) name occurs twice in the expanded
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


# ================================================================ gen~ block-scope check
SCOPE_KEYWORDS = {"if", "else", "for", "while", "return", "break", "continue"}
SCOPE_DECL = re.compile(r"^\s*(?:History|Param|Buffer|Data|Delay)\s+(\w+)")
SCOPE_ASSIGN = re.compile(r"^\s*([A-Za-z_]\w*)\s*(\+=|-=|\*=|/=|=(?!=))")
SCOPE_IDENT = re.compile(r"(?<![\w.])([A-Za-z_]\w*)(?![\w])")


def scope_segments(code):
    """Split GenExpr text (comments removed, line numbers kept) into (text, terminator, line) at top-level ; { }."""
    code = re.sub(r"/\*.*?\*/", lambda m: re.sub(r"[^\n]", " ", m.group(0)), code, flags=re.S)
    code = re.sub(r"//[^\n]*", "", code)
    segs, buf, depth, line, start = [], [], 0, 1, 1
    for ch in code:
        if ch == "\n":
            line += 1
        if ch == "(":
            depth += 1
        elif ch == ")":
            depth -= 1
        if depth == 0 and ch in ";{}":
            segs.append(("".join(buf), ch, start))
            buf, start = [], line
            continue
        if not buf and ch.isspace():
            start = line
            continue
        buf.append(ch)
    if "".join(buf).strip():
        segs.append(("".join(buf), "", start))
    return segs


def check_block_scope(code, label):
    """GenExpr rule: a variable first assigned inside an if / else / for block (or a function) is local to that block;
    reading it outside gives "variable X is not defined" and the whole gen~ fails to compile. Static check on the expanded
    codebox text: returns error strings for every read outside the defining block. A later plain assignment outside the
    defining block counts as a new definition there. Declared names (History / Param / ...) are global."""
    errors, declared, defined, stack, nblk = [], set(), {}, [0], 0

    def read(text, line):
        for m in SCOPE_IDENT.finditer(text):
            t = m.group(1)
            rest = text[m.end():].lstrip()
            if t in SCOPE_KEYWORDS or t in declared or rest.startswith("(") or t not in defined:
                continue
            if defined[t][0] not in stack:
                errors.append(f"{label}: line {line}: '{t}' is read outside the block of its first assignment (line {defined[t][1]})")
                defined[t] = (stack[-1], line)       # report once

    def write(var, op, line):
        if op == "=" and (var not in defined or defined[var][0] not in stack):
            defined[var] = (stack[-1], line)

    def stmt(text, line):
        d = SCOPE_DECL.match(text)
        if d:
            for part in re.split(r",", text.split(None, 1)[1]):
                m = re.match(r"\s*(\w+)", part)
                if m:
                    declared.add(m.group(1))
            return
        m = SCOPE_ASSIGN.match(text)
        if m:
            read(text[m.end():] if m.group(2) == "=" else text, line)
            write(m.group(1), m.group(2), line)
        else:
            read(text, line)

    for text, term, line in scope_segments(code):
        t = text.strip()
        if term == ";":
            if t:
                stmt(t, line)
        elif term == "{":
            nblk += 1
            fm = re.match(r"^(?!(?:if|else|for|while)\b)\w+\s*\((.*)\)$", t, re.S)
            fr = re.match(r"^for\s*\((.*)\)$", t, re.S)
            outer = stack[-1]
            stack.append(nblk)
            if fm:
                for prm in fm.group(1).split(","):
                    if prm.strip():
                        defined[prm.strip()] = (nblk, line)
            elif fr:
                init, cond, step = (fr.group(1).split(";") + ["", "", ""])[:3]
                stmt(init.strip(), line)
                read(cond, line)
                stmt(step.strip(), line)
            else:
                read(t, line)
        elif term == "}":
            if t:
                stmt(t, line)
            if len(stack) > 1:
                stack.pop()
    return errors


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

    for prefix, box in iter_boxes(top):
        if box.get("maxclass") == "codebox" and isinstance(box.get("code"), str):
            errors += check_block_scope(box["code"], prefix + box["id"])

    # launchbrowser is allowed only in the one message box that opens a URL given by info_icon.js
    allowed = raw_text.replace(OPEN_MESSAGE, "")
    for m in TRACKING_PATTERN.finditer(allowed):
        errors.append(f"tracking code found: '{m.group(0)}' at char {m.start()}")
    errors += lint_network_files()
    return errors


def lint_network_files():
    """Scan the device's js files: every URL must be one of the allowed ones (the API URL only in
    update_check.js), and network words (XMLHttpRequest, udpsend, ...) only appear where allowed."""
    errors = []
    files = [f for f in list(ROOT.glob("*.js")) + list((ROOT / "js").rglob("*.js"))]
    for f in sorted(files):
        text = f.read_text(encoding="utf-8")
        for m in URL_PATTERN.finditer(text):
            url = m.group(0).rstrip(".,;")
            ok = url in PAGE_URLS or (url == API_URL and f.name == UPDATE_FILE)
            if not ok:
                errors.append(f"tracking code found: URL '{url}' in {f.relative_to(ROOT)}")
        words = r"udpsend|maxurl|gestalt|telemetry|launchbrowser" + ("" if f.name == UPDATE_FILE else r"|XMLHttpRequest")
        for m in re.finditer(words, text, re.I):
            if m.group(0).lower() == "launchbrowser" and f.name == "info_icon.js":
                continue
            errors.append(f"tracking code found: '{m.group(0)}' in {f.relative_to(ROOT)}")
    return errors



# ================================================================ codebox collapse
def collapse_includes(patch):
    """Inverse of apply_includes, used by unpack: cut every codebox that starts with
    '// @include X.genexpr' back to that one line (pack re-expands it). Returns the box paths whose
    stored code differs from what the current gen/*.genexpr files expand to (the .amxd was packed
    from other gen sources; the gen files win, so the caller only warns)."""
    stale = []
    for prefix, box in iter_boxes(patch["patcher"]):
        code = box.get("code")
        if box.get("maxclass") != "codebox" or not isinstance(code, str):
            continue
        m = INCLUDE_PATTERN.match(code)
        if not m:
            continue
        head = m.group(0).rstrip("\n")
        if code != head + "\n" + expand_genexpr(m.group(1)):
            stale.append(prefix + box["id"])
        box["code"] = head
    return stale


# ================================================================ split source
def compact(obj):
    """One-line JSON of a box / patchline / table entry (UTF-8 kept, key order kept)."""
    return json.dumps(obj, ensure_ascii=False)


def line_key(wrapper):
    """Text key of a patchline wrapper, e.g. 'obj-22:0 -> obj-23:0' (order.json, patch.py)."""
    pl = wrapper["patchline"]
    return f"{pl['source'][0]}:{pl['source'][1]} -> {pl['destination'][0]}:{pl['destination'][1]}"


def write_items_file(path, groups):
    """Write {"key": [items], ...} with one compact item per line: valid JSON, one grep hit per item."""
    parts = []
    for key, items in groups.items():
        if not isinstance(items, list):                 # e.g. the "_about" sentence
            parts.append(f"  {compact(key)}: {compact(items)}")
            continue
        body = ",\n".join("    " + compact(item) for item in items)
        parts.append(f"  {compact(key)}: [\n{body}\n  ]" if items else f"  {compact(key)}: []")
    path.write_text("{\n" + ",\n".join(parts) + "\n}\n")


def write_keys_file(path, obj):
    """Write a dict with one compact top-level key per line."""
    body = ",\n".join(f"  {compact(k)}: {compact(v)}" for k, v in obj.items())
    path.write_text("{\n" + body + "\n}\n")


def section_files(base=SRC_PATCH):
    """Map section name -> path of every sections/NN_<name>.json under `base` (NN = any 2 digits)."""
    out = {}
    for p in sorted((base / "sections").glob("[0-9][0-9]_*.json")):
        name = p.stem[3:]
        if name in out:
            sys.exit(f"two files for section '{name}': {out[name].name}, {p.name}")
        out[name] = p
    return out


def load_manifest(base=SRC_PATCH):
    """Read sections.json ({section: [box ids]}, the "_about" sentence dropped); empty dict if there is none yet."""
    path = base / "sections.json"
    manifest = json.loads(path.read_text()) if path.exists() else {}
    manifest.pop(ABOUT_KEY, None)
    return manifest


def split_patch(patch, manifest, base):
    """Write the patch dict as split source into directory `base` (patcher / parameters / order /
    sections.json + sections/NN_<name>.json). Collapses gen~ includes first. Manifest ids that no
    longer exist are dropped, boxes missing from the manifest go to section 'unassigned'.
    Returns a list of warning strings."""
    if list(patch) != ["patcher"]:
        sys.exit(f"unexpected top-level keys {list(patch)} (only 'patcher' is supported)")
    warnings = [f"{p}: gen~ code in the .amxd differs from gen/*.genexpr (the gen files win on pack)"
                for p in collapse_includes(patch)]
    top = patch["patcher"]
    boxes = [w for w in top.get("boxes", [])]
    ids = [w["box"]["id"] for w in boxes]

    # section of every box: manifest first, the rest -> UNASSIGNED
    new_manifest, where = {}, {}
    for name, listed in manifest.items():
        if name == UNASSIGNED:
            continue
        keep = [i for i in listed if i in ids and i not in where]
        for i in listed:
            if i not in ids:
                warnings.append(f"sections.json: {i} ({name}) no longer in the patch -> removed")
        new_manifest[name] = keep
        where.update({i: name for i in keep})
    missing = [i for i in ids if i not in where]
    if missing:
        new_manifest[UNASSIGNED] = missing
        where.update({i: UNASSIGNED for i in missing})
        warnings.append(f"not in sections.json -> section '{UNASSIGNED}' (move them, pack refuses): "
                        + ", ".join(missing))

    groups = {name: {"boxes": [], "lines": []} for name in new_manifest}
    for w in boxes:
        groups[where[w["box"]["id"]]]["boxes"].append(w)
    for w in top.get("lines", []):
        src = w["patchline"]["source"][0]
        if src not in where:
            sys.exit(f"patchline {line_key(w)}: source box missing")
        groups[where[src]]["lines"].append(w)

    # files
    sec_dir = base / "sections"
    sec_dir.mkdir(parents=True, exist_ok=True)
    wanted = set()
    for n, (name, g) in enumerate(groups.items(), 1):
        path = sec_dir / f"{n:02d}_{name}.json"
        wanted.add(path.name)
        write_items_file(path, g)
    for old in sec_dir.glob("[0-9][0-9]_*.json"):
        if old.name not in wanted:
            old.unlink()
    placeholders = {"boxes": BOXES_PH, "lines": LINES_PH, "parameters": PARAMS_PH}
    write_keys_file(base / "patcher.json", {k: placeholders.get(k, v) for k, v in top.items()})
    if "parameters" in top:
        write_keys_file(base / "parameters.json", top["parameters"])
    write_keys_file(base / "sections.json", {ABOUT_KEY: ABOUT_SECTIONS, **new_manifest})
    write_items_file(base / "order.json", {ABOUT_KEY: ABOUT_ORDER, "boxes": ids, "lines": [line_key(w) for w in top.get("lines", [])]})
    return warnings


def ordered(items, key, order):
    """Sort `items` by the position of key(item) in `order`; items not in `order` keep their relative
    order and go to the end (new boxes / lines since the last unpack)."""
    pos = {k: i for i, k in enumerate(order)}
    return sorted(items, key=lambda it: pos.get(key(it), len(pos)))   # sorted() is stable


def merge_patch(base=SRC_PATCH):
    """Rebuild the patch dict from the split source in `base`. Exits with all consistency errors
    (manifest vs section files, lines outside their source box's section, duplicates)."""
    errors = []
    manifest = load_manifest(base)
    if not manifest:
        sys.exit(f"{base / 'sections.json'} missing or empty (run: python3 tools/amxd.py unpack)")
    files = section_files(base)
    if manifest.get(UNASSIGNED):
        errors.append(f"section '{UNASSIGNED}' is not empty: move {', '.join(manifest[UNASSIGNED])} "
                      "to a real section (sections.json + section file)")
    for name in files:
        if name not in manifest:
            errors.append(f"sections/{files[name].name}: section '{name}' is not in sections.json")
    listed = {}
    for name, ids in manifest.items():
        for i in ids:
            if i in listed:
                errors.append(f"sections.json: {i} listed twice ({listed[i]}, {name})")
            listed[i] = name

    boxes, lines, seen = [], [], {}
    for name in manifest:
        if name not in files:
            errors.append(f"sections.json: section '{name}' has no file sections/NN_{name}.json")
            continue
        data = json.loads(files[name].read_text())
        in_file = set()
        for w in data.get("boxes", []):
            i = w["box"]["id"]
            if i in seen:
                errors.append(f"box {i} defined twice ({seen[i]}, {name})")
            seen[i] = name
            in_file.add(i)
            if listed.get(i) != name:
                errors.append(f"box {i} is in sections/{files[name].name} but sections.json lists it under "
                              f"{repr(listed[i]) if i in listed else 'no section'} -> add / move it there")
            boxes.append(w)
        for w in data.get("lines", []):
            if w["patchline"]["source"][0] not in in_file:
                errors.append(f"patchline {line_key(w)} is in sections/{files[name].name}, but a line "
                              "belongs to the section of its source box")
            lines.append(w)
    for i, name in listed.items():
        if i not in seen and name != UNASSIGNED:
            errors.append(f"sections.json: {i} ({name}) is in no section file -> remove it from sections.json")
    keys = [line_key(w) for w in lines]
    for k in sorted({k for k in keys if keys.count(k) > 1}):
        errors.append(f"patchline {k} defined twice")
    if errors:
        print(f"SOURCE ERRORS ({base}):\n  " + "\n  ".join(errors))
        sys.exit(1)

    order = json.loads((base / "order.json").read_text()) if (base / "order.json").exists() else {}
    boxes = ordered(boxes, lambda w: w["box"]["id"], order.get("boxes", []))
    lines = ordered(lines, line_key, order.get("lines", []))
    top = json.loads((base / "patcher.json").read_text())
    for k, v in list(top.items()):
        if k == "boxes" and v == BOXES_PH:
            top[k] = boxes
        elif k == "lines" and v == LINES_PH:
            top[k] = lines
        elif k == "parameters" and v == PARAMS_PH:
            top[k] = json.loads((base / "parameters.json").read_text())
    return {"patcher": top}


def build_text(patch):
    """Expand gen~ includes and serialize the patch the way every pack writes it."""
    apply_includes(patch)
    return json.dumps(patch, indent=4, ensure_ascii=False) + "\n"


def fail_on_lint(patch, text):
    """Print lint errors and exit 1, if any."""
    errors = lint(patch, text)
    if errors:
        print("LINT FAILED:\n  " + "\n  ".join(errors))
        sys.exit(1)


# ================================================================ commands
def cmd_unpack(amxd=DEFAULT_AMXD):
    """duckScope.amxd -> src/patch/ + src/header.json, then check that pack would give the same bytes."""
    device_type, meta, text = read_amxd(amxd)
    SRC_PATCH.mkdir(parents=True, exist_ok=True)
    for w in split_patch(json.loads(text), load_manifest(), SRC_PATCH):
        print("WARNING: " + w)
    SRC_HEADER.write_text(json.dumps({"device_type": device_type.decode(), "meta": meta}, indent=2) + "\n")
    print(f"unpacked {amxd} -> {SRC_PATCH.relative_to(ROOT)}/")
    if not load_manifest().get(UNASSIGNED):
        same = build_text(merge_patch()) == text
        print("source check: pack rebuilds the same .amxd" if same else
              "note: pack will reformat the patch JSON (device saved by the Max editor?) - content is equal")


def cmd_pack():
    """src/patch/ -> duckScope.amxd (includes expanded, lint must pass)."""
    header = json.loads(SRC_HEADER.read_text())
    patch = merge_patch()
    text = build_text(patch)
    fail_on_lint(patch, text)
    DEFAULT_AMXD.write_bytes(build_amxd(header["device_type"].encode(), header["meta"], text))
    print(f"packed {SRC_PATCH.relative_to(ROOT)}/ -> {DEFAULT_AMXD.name} (lint ok)")


def cmd_lint(path=None):
    """Lint a patch JSON file, or (default) the merged + expanded src/patch/ source."""
    if path:
        text = Path(path).read_text()
        patch = json.loads(text)
    else:
        patch = merge_patch()
        text = build_text(patch)
    fail_on_lint(patch, text)
    print(f"lint ok: {path or SRC_PATCH.relative_to(ROOT)}")


def cmd_roundtrip(path):
    """Unpack + rebuild in memory; bytes must match. Lint is NOT applied (original may contain tracking)."""
    original = Path(path).read_bytes()
    device_type, meta, text = read_amxd(path)
    rebuilt = build_amxd(device_type, meta, text)
    if rebuilt != original:
        sys.exit(f"roundtrip FAILED: {path}")
    print(f"roundtrip ok: {path} ({len(original)} bytes)")


def cmd_check(path=DEFAULT_AMXD):
    """Source roundtrip in a temp dir: split (with the current manifest) + merge + pack must
    rebuild the .amxd byte for byte. Touches no project files."""
    import tempfile
    original = Path(path).read_bytes()
    device_type, meta, text = read_amxd(path)
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        for w in split_patch(json.loads(text), load_manifest(), base):
            print("WARNING: " + w)
        rebuilt = build_amxd(device_type, meta, build_text(merge_patch(base)))
    if rebuilt != original:
        sys.exit(f"source check FAILED: split + merge + pack of {path} gives other bytes")
    print(f"source check ok: {path} ({len(original)} bytes, split + merge + pack identical)")


if __name__ == "__main__":
    COMMANDS = {"unpack": cmd_unpack, "pack": cmd_pack, "lint": cmd_lint,
                "roundtrip": cmd_roundtrip, "check": cmd_check}
    args = sys.argv[1:]
    if not args or args[0] not in COMMANDS:
        sys.exit(__doc__)
    COMMANDS[args[0]](*args[1:])
