#!/usr/bin/env python3
"""
amxd.py — convert a Max for Live device (.amxd) to editable JSON and back.

Why: an .amxd file is a small binary header followed by the Max patch as JSON.
Editing the JSON as a normal text file lets us diff, review and script patch
changes. This tool is the only thing that should ever write <name>.amxd (<name> = "name" in project.json).

Project settings come from project.json (project root): name, device_type, version, urls, network_files,
instances, runtime_menus. Nothing device-specific is hardcoded in this file.

File layout of an (unfrozen) .amxd, all integers little-endian uint32:

    b"ampf"  u32=4  b"aaaa"           magic + device type ("aaaa" = audio effect)
    b"meta"  u32=4  u32=<meta value>  meta block (value preserved as read)
    b"ptch"  u32=N  <N bytes>         patch: UTF-8 JSON + one trailing b"\\x00"

Frozen devices store a "mx@c" container after "ptch" instead of JSON: the patch and the files it needs, plus a
directory (layout above read_frozen). They are only read, by check-frozen; freeze only release copies, never the
dev device.

Commands (run from the project root):

    python3 tools/amxd.py unpack [FILE.amxd] [--force]
                                              <name>.amxd -> src/patch/ (split source) + src/header.json
    python3 tools/amxd.py pack [--force]      src/patch/ -> <name>.amxd (all checks run before anything is written)
    python3 tools/amxd.py lint [file.json]    check the patch (default: merged src/patch/), exit 1 on any error
    python3 tools/amxd.py roundtrip FILE.amxd binary unpack + rebuild in memory, must be byte-identical
    python3 tools/amxd.py check [FILE.amxd]   <name>.amxd must hold what pack would write now, and split + merge +
                                              pack in memory must give the same .amxd bytes (writes only the sync
                                              record); warns if src/header.json disagrees with project.json
                                              device_type. With another FILE.amxd: the roundtrip only.
    python3 tools/amxd.py check-frozen FILE.amxd
                                              read-only check of a frozen release copy: every needed file embedded
                                              and equal to its source, main patch as the source (boxes, texts,
                                              parameters, patchlines), menus of project.json "runtime_menus" present
                                              (items left in them are only noted: refilled when the device loads)
    python3 tools/amxd.py lock-params         write src/patch/released_params.json (every Live parameter
                                              longname + enum items, stored-only pattr ones included); run it when a version is released.
                                              Afterwards lint fails if a frozen longname disappears or a
                                              frozen enum's items are reordered / removed (appending is ok).
                                              Versions are YYYY.N, YYYY.0 = not yet released: for any
                                              other version lint (and pack) fail without released_params.json.

Not losing work. Every successful pack / unpack / check (of <name>.amxd) records hashes of the .amxd, of the patch
source (patcher / parameters / sections.json, sections/*.json, src/header.json) and of the gen~ code in each
genpatcher file in .amxd_state.json (git-ignored). With that record:
  * pack refuses to overwrite an .amxd that changed since (e.g. saved in the Max editor), and to replace gen~ code
    that was edited in a genpatcher file;
  * unpack refuses to overwrite patch source that changed since;
  * without a record both refuse whenever they would change something.
--force overrides. unpack stores gen~ code that differs from gen/ in dropped_gen/*.genexpr before dropping it.
All files are written to a temporary file first and then moved into place.

Checks of pack and of lint without a file argument, besides the rules below: every gen file that a gen~ codebox
includes passes tools/genexpr_run.py, and every js / v8ui / jsui / pfft~ / poly~ / svg / png file named in the
patch or in a genpatcher exists in the project root.

Other lint rules: patchlines connect existing boxes, unique varnames / parameter longnames, every parameter in
the "parameters" table, gen~ block scope, no tracking code (URLs and network words only in the files that
project.json "network_files" allows; URLs must be the ones in project.json "urls"), and the VERSION string in
update_check.js (if that file exists) must equal project.json "version".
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

Patcher files listed in project.json "genpatchers" get their gen~ includes expanded in place by pack; check fails
if one is stale.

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
      * instance word renames (project.json "words") apply to whole words, so the column writer
        can poke another buffer without a second copy of the code.
      * `// @if main` ... `// @endif` (also `// @if side`): the enclosed lines are kept only for that
        instance (e.g. the shared meta writes). The marker lines themselves never reach the output.
      * `// @instance begin` ... `// @instance end` marks a block of declarations (History ...) in
        the main file; the line `// @instance-decls side` expands that block once more as the
        side instance (declarations must stay in one block at the top of the codebox).
    The main instance expands to exactly the unsuffixed original text (tokens -> "", markers dropped).
    Instances other than "main" are declared in project.json "instances", e.g.
        "instances": {"side": {"suffix": "S", "words": {"buf0": "sideBuf0"}}}
    (default {} = only "main"). Pack fails if two declarations of one codebox end up with the same name
    (check_instance_names), so a suffix collision cannot slip through.
"""

import contextlib
import hashlib
import io
import json
import os
import re
import stat
import struct
import sys
import tempfile
from pathlib import Path

# ---------------------------------------------------------------- paths
ROOT = Path(__file__).resolve().parent.parent       # project root (holds project.json)
PROJECT_FILE = ROOT / "project.json"


def load_project():
    """Read project.json (pure JSON) and return it as a dict; exits with a message if missing or invalid."""
    if not PROJECT_FILE.exists():
        sys.exit(f"{PROJECT_FILE} not found (every project has one)")
    try:
        cfg = json.loads(PROJECT_FILE.read_text())
    except json.JSONDecodeError as e:
        sys.exit(f"{PROJECT_FILE}: invalid JSON ({e})")
    for key in ("name", "device_type", "version", "urls"):
        if key not in cfg:
            sys.exit(f"{PROJECT_FILE}: missing key '{key}'")
    return cfg


PROJECT = load_project()
DEVICE_TYPES = {"audio_effect": "aaaa", "midi_effect": "mmmm", "instrument": "iiii"}   # project.json -> header code
if PROJECT["device_type"] not in DEVICE_TYPES:
    sys.exit(f"{PROJECT_FILE}: device_type must be one of {', '.join(DEVICE_TYPES)}")
DEVICE_CODE = DEVICE_TYPES[PROJECT["device_type"]]
DEFAULT_AMXD = ROOT / f"{PROJECT['name']}.amxd"
SRC_HEADER = ROOT / "src" / "header.json"
SRC_PATCH = ROOT / "src" / "patch"                  # split source (see module doc)
RELEASED_FILE = SRC_PATCH / "released_params.json"  # frozen parameter table written by `lock-params`
STATE_FILE = ROOT / ".amxd_state.json"              # hashes of the last sync of device and source (git-ignored)
DROPPED_DIR = ROOT / "dropped_gen"                  # gen~ code that unpack did not keep in the source (git-ignored)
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
# in the project.json "network_files.launchbrowser" files) and the release check (the API URL, only in the
# project.json "network_files.http" files).
OPEN_MESSAGE = "; max launchbrowser $1"
PAGE_URLS = tuple(u for u in (PROJECT["urls"].get("page"), PROJECT["urls"].get("releases")) if u)
API_URL = PROJECT["urls"].get("api")
LAUNCH_FILES = tuple(PROJECT.get("network_files", {}).get("launchbrowser", []))
HTTP_FILES = tuple(PROJECT.get("network_files", {}).get("http", []))
UPDATE_FILE = "update_check.js"                     # its VERSION string must equal project.json "version"
VERSION_PATTERN = re.compile(r"""\bVERSION\s*=\s*["']([^"']*)["']""")
URL_PATTERN = re.compile(r"https?://[^\s\"'`)<>]+", re.I)

INCLUDE_PATTERN = re.compile(r"^// @include (\S+\.genexpr)[^\n]*\n?")           # first line of a codebox
# a whole line inside a .genexpr; optional "as <instance>"
NESTED_INCLUDE = re.compile(r"^([ \t]*)// @include (\S+\.genexpr)(?:[ \t]+as[ \t]+(\w+))?[ \t]*$")
IF_LINE = re.compile(r"^[ \t]*// @if (\w+)[ \t]*$")                  # keep lines only for that instance
ENDIF_LINE = re.compile(r"^[ \t]*// @endif[ \t]*$")
INST_BEGIN = re.compile(r"^[ \t]*// @instance begin[ \t]*$")        # declaration block to clone
INST_END = re.compile(r"^[ \t]*// @instance end[ \t]*$")
INST_DECLS = re.compile(r"^[ \t]*// @instance-decls (\w+)[ \t]*$")   # emit the block as that instance

# Instances: token "@@" -> suffix; whole-word renames. "main" must expand to the unsuffixed original text;
# further instances come from project.json "instances" ({} = none).
INSTANCES = {"main": {"suffix": "", "words": {}}}
INSTANCES.update({k: {"suffix": v.get("suffix", ""), "words": v.get("words", {})}
                  for k, v in PROJECT.get("instances", {}).items() if k != "main"})
SUFFIX_TOKEN = "@@"


# ================================================================ file writing
def write_file(path, data):
    """Replace a file in one step (temporary file in the same folder, then os.replace). A symlink's target is
    replaced, the permission bits of an existing file are kept, and no temporary file stays behind on failure."""
    target = Path(os.path.realpath(path))
    if isinstance(data, str):
        data = data.encode("utf-8")
    if target.exists():
        mode = stat.S_IMODE(target.stat().st_mode)
    else:
        umask = os.umask(0)
        os.umask(umask)
        mode = 0o666 & ~umask
    handle, tmp = tempfile.mkstemp(dir=target.parent, prefix="." + target.name + ".", suffix=".tmp")
    try:
        with os.fdopen(handle, "wb") as f:
            f.write(data)
        os.chmod(tmp, mode)
        os.replace(tmp, target)
    finally:
        if os.path.exists(tmp):
            os.unlink(tmp)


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
        sys.exit(f"{path}: frozen device (mx@c), check it with: python3 tools/amxd.py check-frozen {path}")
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


# ================================================================ gen~ code in other patcher files
# project.json "genpatchers": .maxpat files (pfft~ subpatchers) whose gen~ codebox starts with "// @include X.genexpr".
# Max loads these files from disk, so pack writes the expanded code into them; check fails if one is stale.
def load_genpatcher(rel):
    """(patch, True if its gen~ code differs from the expanded sources)."""
    patch = json.loads((ROOT / rel).read_text())
    return patch, apply_includes(patch)


def stale_genpatchers():
    """The listed patcher files whose gen~ code is out of date."""
    return [rel for rel in PROJECT.get("genpatchers", []) if load_genpatcher(rel)[1]]


def plan_genpatchers():
    """(lint errors, [(rel, patch, stale)]) of the listed patcher files, includes expanded in memory only."""
    errors, plan = [], []
    for rel in PROJECT.get("genpatchers", []):
        if not (ROOT / rel).exists():
            errors.append(f"project.json genpatchers: file '{rel}' not found")
            continue
        patch, stale = load_genpatcher(rel)
        lint_patcher(patch["patcher"], errors, rel + "::")
        for prefix, box in iter_boxes(patch["patcher"]):
            if box.get("maxclass") == "codebox":
                errors += check_block_scope(box["code"], rel + "::" + prefix + box["id"])
        plan.append((rel, patch, stale))
    return errors, plan


def write_genpatchers(plan):
    """Write the stale patcher files of a plan_genpatchers() result."""
    for rel, patch, stale in plan:
        if stale:
            write_file(ROOT / rel, json.dumps(patch, indent=4, ensure_ascii=False) + "\n")
            print(f"expanded gen~ code -> {rel}")


def expand_genpatchers():
    """Regenerate stale gen~ code in the listed patcher files; exit 1 on a lint error in one."""
    errors, plan = plan_genpatchers()
    exit_on_errors(errors)
    write_genpatchers(plan)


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
        for match in SCOPE_IDENT.finditer(text):
            token = match.group(1)
            rest = text[match.end():].lstrip()
            if token in SCOPE_KEYWORDS or token in declared or rest.startswith("(") or token not in defined:
                continue
            if defined[token][0] not in stack:
                errors.append(f"{label}: line {line}: '{token}' is read outside the block of its first assignment (line {defined[token][1]})")
                defined[token] = (stack[-1], line)       # report once

    def write(var, op, line):
        if op == "=" and (var not in defined or defined[var][0] not in stack):
            defined[var] = (stack[-1], line)

    def stmt(text, line):
        d = SCOPE_DECL.match(text)
        if d:
            for part in re.split(r",", text.split(None, 1)[1]):
                match = re.match(r"\s*(\w+)", part)
                if match:
                    declared.add(match.group(1))
            return
        match = SCOPE_ASSIGN.match(text)
        if match:
            read(text[match.end():] if match.group(2) == "=" else text, line)
            write(match.group(1), match.group(2), line)
        else:
            read(text, line)

    for text, term, line in scope_segments(code):
        token = text.strip()
        if term == ";":
            if token:
                stmt(token, line)
        elif term == "{":
            nblk += 1
            funcMatch = re.match(r"^(?!(?:if|else|for|while)\b)\w+\s*\((.*)\)$", token, re.S)
            forMatch = re.match(r"^for\s*\((.*)\)$", token, re.S)
            outer = stack[-1]
            stack.append(nblk)
            if funcMatch:
                for prm in funcMatch.group(1).split(","):
                    if prm.strip():
                        defined[prm.strip()] = (nblk, line)
            elif forMatch:
                init, cond, step = (forMatch.group(1).split(";") + ["", "", ""])[:3]
                stmt(init.strip(), line)
                read(cond, line)
                stmt(step.strip(), line)
            else:
                read(token, line)
        elif term == "}":
            if token:
                stmt(token, line)
            if len(stack) > 1:
                stack.pop()
    return errors


# ================================================================ lint
def is_parameter(box):
    """True if the box is a Live parameter: parameter_enable 1 on the box or, for stored-only ones (pattr), in
    saved_object_attributes."""
    return box.get("parameter_enable", box.get("saved_object_attributes", {}).get("parameter_enable")) == 1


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
        if is_parameter(box):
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
        if is_parameter(box) and (prefix + box["id"]) not in params:
            errors.append(f"{prefix}{box['id']}: missing entry in patcher 'parameters'")

    for prefix, box in iter_boxes(top):
        if box.get("maxclass") == "codebox" and isinstance(box.get("code"), str):
            errors += check_block_scope(box["code"], prefix + box["id"])

    # launchbrowser is allowed only in the one message box that opens a URL given by a network_files.launchbrowser file
    allowed = raw_text.replace(OPEN_MESSAGE, "")
    for m in TRACKING_PATTERN.finditer(allowed):
        errors.append(f"tracking code found: '{m.group(0)}' at char {m.start()}")
    errors += lint_network_files()
    errors += lint_version()
    errors += lint_released(collect_params(patch))
    return errors


def patch_sources(patch, plan):
    """[(label, patch)] of the device patch and the genpatcher files of a plan_genpatchers() result."""
    return [("", patch)] + [(rel + "::", p) for rel, p, _ in plan]


def lint_gen(sources):
    """Run the GenExpr check (tools/genexpr_run.py) on every gen file that a codebox includes."""
    from genexpr_run import GenError, GenProgram       # here: genexpr_run loads this file itself
    files = []
    for _, patch in sources:
        for _, box in iter_boxes(patch["patcher"]):
            m = INCLUDE_PATTERN.match(box.get("code") or "") if box.get("maxclass") == "codebox" else None
            if m and m.group(1) not in files:
                files.append(m.group(1))
    errors = []
    for rel in files:
        try:
            GenProgram.from_file(rel, root=ROOT)
        except GenError as e:
            errors.append(f"{rel}: {e}")
    return errors


def asset_names(value):
    """Every string ending in .svg / .png inside a box attribute value."""
    if isinstance(value, str):
        if value.lower().endswith((".svg", ".png")):
            yield value
    elif isinstance(value, dict):
        for v in value.values():
            yield from asset_names(v)
    elif isinstance(value, list):
        for v in value:
            yield from asset_names(v)


def box_files(box):
    """Names of the project files a box needs: its script, subpatcher file and pictures."""
    words = box.get("text", "").split() if box.get("maxclass") == "newobj" else []
    args = [w for w in words[1:] if not w.startswith("@")]
    if args and words[0] in ("js", "v8"):
        yield args[0] if args[0].endswith(".js") else args[0] + ".js"
    if args and words[0] in ("pfft~", "poly~"):
        yield args[0] if args[0].endswith(".maxpat") else args[0] + ".maxpat"
    if box.get("maxclass") in ("v8ui", "jsui"):
        for name in (box.get("filename"), box.get("textfile", {}).get("filename")):
            if name and name != "none":
                yield name
    for key, value in box.items():
        if key not in ("text", "code", "patcher"):
            yield from asset_names(value)


def lint_files(sources):
    """Every file named by a box of the patch or of a genpatcher must exist in the project root."""
    errors = []
    for label, patch in sources:
        for prefix, box in iter_boxes(patch["patcher"]):
            for name in dict.fromkeys(box_files(box)):
                if not (ROOT / name).exists():
                    errors.append(f"{label}{prefix}{box['id']}: file '{name}' not found")
    return errors


def lint_version():
    """update_check.js (if present) must carry the release number of project.json."""
    path = ROOT / UPDATE_FILE
    if not path.exists():
        return []
    m = VERSION_PATTERN.search(path.read_text(encoding="utf-8"))
    if not m:
        return [f"{UPDATE_FILE}: no VERSION string found"]
    if m.group(1) != str(PROJECT["version"]):
        return [f"{UPDATE_FILE}: VERSION '{m.group(1)}' != project.json version '{PROJECT['version']}'"]
    return []


def collect_params(patch):
    """{parameter_longname: enum items list or None} of every Live parameter in the patch (see is_parameter)."""
    out = {}
    for _, box in iter_boxes(patch["patcher"]):
        if is_parameter(box):
            vo = box.get("saved_attribute_attributes", {}).get("valueof", {})
            if vo.get("parameter_longname"):
                out[vo["parameter_longname"]] = vo.get("parameter_enum")
    return out


def lint_released(current):
    """Compare the current parameters with released_params.json (written by `lock-params`): a frozen longname must
    still exist and a frozen enum's items must keep their order (items may only be appended). The file is required
    unless the version ends in ".0" (not yet released)."""
    if not RELEASED_FILE.exists():
        if str(PROJECT["version"]).endswith(".0"):
            return []
        return [f"{RELEASED_FILE.name} is missing although version {PROJECT['version']} is a release: "
                f"run python3 tools/amxd.py lock-params"]
    frozen = json.loads(RELEASED_FILE.read_text()).get("params", {})
    errors = []
    for name, items in frozen.items():
        if name not in current:
            errors.append(f"released parameter '{name}' is gone (renaming / removing breaks saved sets; "
                          f"edit {RELEASED_FILE.name} only for an intended BREAKING release)")
        elif items is not None:
            now = current[name]
            if now is None or list(now[:len(items)]) != list(items):
                errors.append(f"released parameter '{name}': enum items {items} were reordered / removed "
                              f"(now {now}); only appending is allowed")
    return errors


def check_device_type():
    """Warn if src/header.json names another device type than project.json."""
    if SRC_HEADER.exists():
        code = json.loads(SRC_HEADER.read_text()).get("device_type")
        if code != DEVICE_CODE:
            print(f"WARNING: src/header.json device_type '{code}' != project.json device_type "
                  f"'{PROJECT['device_type']}' ('{DEVICE_CODE}')")


def lint_network_files():
    """Scan the device's js files: every URL must be one of the allowed ones (the API URL only in the
    project.json network_files.http files), and network words (XMLHttpRequest, udpsend, ...) only appear where
    allowed (launchbrowser in network_files.launchbrowser files, XMLHttpRequest in network_files.http files)."""
    errors = []
    files = [f for f in list(ROOT.glob("*.js")) + list((ROOT / "js").rglob("*.js"))]
    for f in sorted(files):
        text = f.read_text(encoding="utf-8")
        for m in URL_PATTERN.finditer(text):
            url = m.group(0).rstrip(".,;")
            ok = url in PAGE_URLS or (url == API_URL and f.name in HTTP_FILES)
            if not ok:
                errors.append(f"tracking code found: URL '{url}' in {f.relative_to(ROOT)}")
        words = r"udpsend|maxurl|gestalt|telemetry|launchbrowser" + ("" if f.name in HTTP_FILES else r"|XMLHttpRequest")
        for m in re.finditer(words, text, re.I):
            if m.group(0).lower() == "launchbrowser" and f.name in LAUNCH_FILES:
                continue
            errors.append(f"tracking code found: '{m.group(0)}' in {f.relative_to(ROOT)}")
    return errors



# ================================================================ codebox collapse
def collapse_includes(patch):
    """Inverse of apply_includes, used by unpack: cut every codebox that starts with
    '// @include X.genexpr' back to that one line (pack re-expands it). Returns (box path, stored code) of the
    boxes whose code differs from what the current gen/*.genexpr files expand to (edited in Max, or packed
    from other gen sources; the gen files win)."""
    stale = []
    for prefix, box in iter_boxes(patch["patcher"]):
        code = box.get("code")
        if box.get("maxclass") != "codebox" or not isinstance(code, str):
            continue
        m = INCLUDE_PATTERN.match(code)
        if not m:
            continue
        head = m.group(0).rstrip("\r\n")
        if code.replace("\r\n", "\n") != head + "\n" + expand_genexpr(m.group(1)):
            stale.append((prefix + box["id"], code))
        box["code"] = head
    return stale


def save_dropped_code(box_path, code):
    """Store gen~ code under DROPPED_DIR without overwriting a different earlier file; returns the file."""
    stem = re.sub(r"[^\w.-]", "_", box_path.replace("::", "__"))
    data = code.encode("utf-8")
    path, n = DROPPED_DIR / f"{stem}.genexpr", 1
    while path.exists() and path.read_bytes() != data:
        n += 1
        path = DROPPED_DIR / f"{stem}_{n}.genexpr"
    DROPPED_DIR.mkdir(exist_ok=True)
    write_file(path, data)
    return path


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
    write_file(path, "{\n" + ",\n".join(parts) + "\n}\n")


def write_keys_file(path, obj):
    """Write a dict with one compact top-level key per line."""
    body = ",\n".join(f"  {compact(k)}: {compact(v)}" for k, v in obj.items())
    write_file(path, "{\n" + body + "\n}\n")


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


def split_patch(patch, manifest, base, save_dropped=False):
    """Write the patch dict as split source into directory `base` (patcher / parameters / order /
    sections.json + sections/NN_<name>.json). Collapses gen~ includes first. Manifest ids that no
    longer exist are dropped, boxes missing from the manifest go to section 'unassigned'.
    save_dropped: gen~ code that the collapse loses is stored in a side file first.
    Returns a list of warning strings."""
    if list(patch) != ["patcher"]:
        sys.exit(f"unexpected top-level keys {list(patch)} (only 'patcher' is supported)")
    warnings = []
    for box_path, code in collapse_includes(patch):
        warning = f"{box_path}: gen~ code in the .amxd differs from gen/*.genexpr (the gen files win on pack)"
        if save_dropped:
            warning += f"; the code of the .amxd is in {save_dropped_code(box_path, code).relative_to(ROOT)}"
        warnings.append(warning)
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
        sys.exit(f"no patch source yet: {base / 'sections.json'} is missing or empty.\n"
                 "Add boxes (src/patch/README.md explains the files) or import an existing device with:\n"
                 "    python3 tools/amxd.py unpack FILE.amxd")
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


def exit_on_errors(errors):
    """Print lint errors and exit 1, if any."""
    if errors:
        print("LINT FAILED:\n  " + "\n  ".join(errors))
        sys.exit(1)


# ================================================================ sync record
def digest(data):
    """sha256 hex digest of bytes."""
    return hashlib.sha256(data).hexdigest()


def source_hash():
    """One hash over the names and bytes of the patch source files and src/header.json."""
    files = [SRC_PATCH / n for n in ("patcher.json", "parameters.json", "sections.json")]
    files += sorted((SRC_PATCH / "sections").glob("*.json")) + [SRC_HEADER]
    parts = [(str(f.relative_to(ROOT)), digest(f.read_bytes())) for f in files if f.exists()]
    return digest(json.dumps(parts).encode("utf-8"))


def gen_code_hash(patch):
    """Hash of the gen~ codebox texts of a patch (line ending style ignored)."""
    codes = [box.get("code", "").replace("\r\n", "\n")
             for _, box in iter_boxes(patch["patcher"]) if box.get("maxclass") == "codebox"]
    return digest(json.dumps(codes).encode("utf-8"))


def genpatcher_hashes(plan):
    """{rel: gen code hash} of the patcher files in a plan that are up to date (or about to be written)."""
    return {rel: gen_code_hash(patch) for rel, patch, _ in plan}


def read_state():
    """The sync record; an empty record if there is none or it cannot be read."""
    try:
        state = json.loads(STATE_FILE.read_text())
        return {**state, "genpatchers": dict(state.get("genpatchers", {}))}
    except (OSError, ValueError, TypeError):
        return {"genpatchers": {}}


def write_state(amxd, genpatchers):
    """Record the .amxd hash (None = unknown), the current source hash and the genpatcher hashes."""
    state = {"amxd": amxd, "source": source_hash(), "genpatchers": genpatchers}
    write_file(STATE_FILE, json.dumps({k: v for k, v in state.items() if v is not None}, indent=2) + "\n")


def amxd_text(path):
    """Patch text of a device file, None if it cannot be read."""
    try:
        return read_amxd(path)[2]
    except (SystemExit, ValueError):
        return None


def source_text():
    """What pack would write from the current source, None if the source is broken."""
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            return build_text(merge_patch())
    except (Exception, SystemExit):
        return None


def guard_device(state, text):
    """Exit if pack would overwrite an .amxd that was changed since the last sync."""
    if not DEFAULT_AMXD.exists() or digest(DEFAULT_AMXD.read_bytes()) == state.get("amxd") or amxd_text(DEFAULT_AMXD) == text:
        return
    if "amxd" not in state:
        sys.exit(f"pack REFUSED: cannot tell whether {DEFAULT_AMXD.name} was changed (no record of a pack / unpack).\n"
                 "If it is in sync run: python3 tools/amxd.py check (records the state). If it was saved in the Max "
                 "editor run: python3 tools/amxd.py unpack. To overwrite it: python3 tools/amxd.py pack --force")
    both = ("\nThe patch source changed too: both changed, unpack would refuse as well - compare before you choose."
            if source_hash() != state.get("source") else "")
    sys.exit(f"pack REFUSED: {DEFAULT_AMXD.name} changed since the last pack / unpack (saved in Max?). "
             "Run: python3 tools/amxd.py unpack, or pack --force to overwrite it." + both)


def guard_genpatchers(state, plan):
    """Exit if pack would replace gen~ code that was edited in a patcher file."""
    edited = [rel for rel, _, stale in plan
              if stale and gen_code_hash(json.loads((ROOT / rel).read_text())) != state["genpatchers"].get(rel)]
    if edited:
        sys.exit(f"pack REFUSED: the gen~ code in {', '.join(edited)} was changed since the last pack / unpack (or there "
                 "is no record of it) and would be lost. Copy any edits made in Max into gen/ first, "
                 "or use: python3 tools/amxd.py pack --force")


def sync_problem(state):
    """Message for a device that does not hold what pack would write: which command is next."""
    head = f"source check FAILED: {DEFAULT_AMXD.name} differs from what pack would write. "
    pack, unpack = "run: python3 tools/amxd.py pack", "run: python3 tools/amxd.py unpack"
    if "amxd" not in state:
        return head + f"{pack} (if the device was saved in the Max editor, {unpack} instead)"
    if digest(DEFAULT_AMXD.read_bytes()) == state["amxd"]:
        return head + pack
    if source_hash() == state.get("source"):
        return head + f"The device was saved in the Max editor: {unpack}"
    return head + ("CONFLICT: the device and the patch source both changed since the last pack / unpack. Keep one side: "
                   "pack --force (source wins) or unpack --force (device wins).")


# ================================================================ commands
def cmd_unpack(amxd=DEFAULT_AMXD, force=False):
    """<name>.amxd -> src/patch/ + src/header.json, then check that pack would give the same bytes."""
    if not Path(amxd).exists():
        sys.exit(f"{amxd} not found")
    device_type, meta, text = read_amxd(amxd)
    state = read_state()
    if (not force and (SRC_PATCH / "sections.json").exists() and source_hash() != state.get("source")
            and source_text() != text):
        sys.exit("unpack REFUSED: the patch source changed since the last pack / unpack (or there is no record of it) "
                 "and would be overwritten. Keep it with: python3 tools/amxd.py pack, "
                 "or use: python3 tools/amxd.py unpack --force")
    SRC_PATCH.mkdir(parents=True, exist_ok=True)
    for w in split_patch(json.loads(text), load_manifest(), SRC_PATCH, save_dropped=True):
        print("WARNING: " + w)
    SRC_HEADER.parent.mkdir(parents=True, exist_ok=True)
    write_file(SRC_HEADER, json.dumps({"device_type": device_type.decode(), "meta": meta}, indent=2) + "\n")
    check_device_type()
    print(f"unpacked {amxd} -> {SRC_PATCH.relative_to(ROOT)}/")
    if not load_manifest().get(UNASSIGNED):
        same = build_text(merge_patch()) == text
        print("source check: pack rebuilds the same .amxd" if same else
              "note: pack will reformat the patch JSON (device saved by the Max editor?) - content is equal")
    if Path(amxd).resolve() == DEFAULT_AMXD.resolve():
        current = [(rel, patch, stale) for rel, patch, stale in plan_genpatchers()[1] if not stale]
        write_state(digest(Path(amxd).read_bytes()), {**state["genpatchers"], **genpatcher_hashes(current)})
    else:                                      # the default device is not in sync with this source
        write_state(state.get("amxd"), state["genpatchers"])


def cmd_pack(force=False):
    """src/patch/ -> <name>.amxd (includes expanded). Every check runs before the first write."""
    if not SRC_HEADER.exists():
        sys.exit(f"{SRC_HEADER} missing (e.g. {{\"device_type\": \"{DEVICE_CODE}\", \"meta\": 0}})")
    header = json.loads(SRC_HEADER.read_text())
    check_device_type()
    patch = merge_patch()
    text = build_text(patch)
    errors, plan = plan_genpatchers()
    sources = patch_sources(patch, plan)
    exit_on_errors(errors + lint(patch, text) + lint_gen(sources) + lint_files(sources))
    data = build_amxd(header["device_type"].encode(), header["meta"], text)
    if not force:
        state = read_state()
        guard_device(state, text)
        guard_genpatchers(state, plan)
    write_genpatchers(plan)
    write_file(DEFAULT_AMXD, data)
    write_state(digest(data), genpatcher_hashes(plan))
    print(f"packed {SRC_PATCH.relative_to(ROOT)}/ -> {DEFAULT_AMXD.name} (lint ok)")


def cmd_lint(path=None):
    """Lint a patch JSON file, or (default) the merged + expanded src/patch/ source with its gen and file checks."""
    if path:
        text = Path(path).read_text()
        patch = json.loads(text)
        errors = lint(patch, text)
    else:
        patch = merge_patch()
        text = build_text(patch)
        plan_errors, plan = plan_genpatchers()
        sources = patch_sources(patch, plan)
        errors = plan_errors + lint(patch, text) + lint_gen(sources) + lint_files(sources)
    exit_on_errors(errors)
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
    """For <name>.amxd: it holds what pack would write now. For any .amxd: split (with the current manifest) +
    merge + pack in a temp dir rebuilds it byte for byte. Writes nothing but the sync record."""
    if not Path(path).exists():
        sys.exit(f"{path} not found (run: python3 tools/amxd.py pack)")
    check_device_type()
    default = Path(path).resolve() == DEFAULT_AMXD.resolve()
    original = Path(path).read_bytes()
    device_type, meta, text = read_amxd(path)
    if default:
        stale = stale_genpatchers()
        if stale:
            sys.exit(f"source check FAILED: gen~ code out of date in {', '.join(stale)} (run: python3 tools/amxd.py pack)")
        if build_text(merge_patch()) != text:
            sys.exit(sync_problem(read_state()))
    with tempfile.TemporaryDirectory() as tmp:
        base = Path(tmp)
        for w in split_patch(json.loads(text), load_manifest(), base):
            print("WARNING: " + w)
        rebuilt = build_amxd(device_type, meta, build_text(merge_patch(base)))
    if rebuilt != original:
        sys.exit(f"source check FAILED: split + merge + pack of {path} gives other bytes")
    if default:
        write_state(digest(original), genpatcher_hashes(plan_genpatchers()[1]))
    print(f"source check ok: {path} ({len(original)} bytes, split + merge + pack identical)")


def cmd_lock_params():
    """Write src/patch/released_params.json: every Live parameter longname (+ its enum items) of the current
    patch. From then on lint fails if one disappears or an enum is reordered / shortened."""
    patch = merge_patch()
    apply_includes(patch)
    params = collect_params(patch)
    if not params:
        sys.exit("lock-params: the patch has no Live parameters")
    body = {ABOUT_KEY: "Parameters of the last released version (written by: python3 tools/amxd.py lock-params). "
                       "Lint fails if a longname disappears or an enum's items are reordered / removed; "
                       "appending is allowed. Re-run lock-params for every release; edit by hand only for a BREAKING release.",
            "version": PROJECT["version"],
            "params": {k: params[k] for k in sorted(params)}}
    write_file(RELEASED_FILE, json.dumps(body, indent=1, ensure_ascii=False) + "\n")
    print(f"froze {len(params)} parameter(s) of version {PROJECT['version']} -> {RELEASED_FILE.relative_to(ROOT)}")


# ================================================================ frozen release copies
# A frozen device holds a "mx@c" container after "ptch": all integers big-endian, offsets relative to its start.
#     b"mx@c"  u32=16 (header size)  u32=0  u32=<directory offset>  <file bytes ...>
#     b"dlst"  u32=size  { b"dire" u32=size { tag(4) u32=size <value> } ... }        every size includes its 8 bytes
# Fields read: "fnam" (NUL-padded name), "sz32" (size), "of32" (offset). The entry "<name>.amxd" is the main patch
# (JSON + NUL); every other file is stored flat under its base name.
MODULE_CALL = re.compile(r"""\bloadModule\(\s*["'][^"'\n]*["']\s*,\s*["']([\w./-]+)["']|\brequire\(\s*["']([\w./-]+)["']\s*\)""")
NAMED_KEYS = ("annotation", "hint", "annotation_name", "filename")     # box keys that Max saves unchanged


class FrozenError(ValueError):
    """The file cannot be read as a frozen device."""


def records(data, start, end):
    """(tag, value) of every record in data[start:end]; a record is tag, size (incl. these 8 bytes), value."""
    while start < end:
        size = struct.unpack(">I", data[start + 4:start + 8])[0] if start + 8 <= end else 0
        if size < 8 or start + size > end:
            raise FrozenError(f"broken frozen file: bad record size at offset {start}")
        yield data[start:start + 4], data[start + 8:start + size]
        start += size


def read_frozen(path):
    """{embedded file name: bytes} of a frozen .amxd, in directory order. Raises FrozenError / OSError."""
    data = Path(path).read_bytes()
    if len(data) < 32 or data[0:4] != b"ampf" or data[12:16] != b"meta" or data[24:28] != b"ptch":
        raise FrozenError("not a frozen device (no .amxd header)")
    length = struct.unpack("<I", data[28:32])[0]
    payload = data[32:32 + length]
    if len(payload) != length:
        raise FrozenError("broken frozen file: truncated")
    if payload[:4] != b"mx@c":
        raise FrozenError("not a frozen device (freeze it in the Max editor, then save)")
    start = struct.unpack(">I", payload[12:16])[0] if length >= 16 else length
    if start + 8 > length or payload[start:start + 4] != b"dlst":
        raise FrozenError("broken frozen file: no file directory")
    files = {}
    size = struct.unpack(">I", payload[start + 4:start + 8])[0]
    if size < 8 or start + size > length:
        raise FrozenError("broken frozen file: the file directory is cut off")
    for _, body in records(payload, start + 8, start + size):
        fields = dict(records(body, 0, len(body)))
        if any(len(fields.get(tag, b"")) != 4 for tag in (b"sz32", b"of32")) or b"fnam" not in fields:
            raise FrozenError("broken frozen file: incomplete directory entry")
        name = fields[b"fnam"].rstrip(b"\x00").decode("utf-8", "replace")
        size, offset = (struct.unpack(">I", fields[tag])[0] for tag in (b"sz32", b"of32"))
        if offset + size > length:
            raise FrozenError(f"broken frozen file: '{name}' lies outside the file")
        files[name] = payload[offset:offset + size]
    return files


def source_files():
    """{base name: path} of the files that freezing can take from the project (root first, then js/)."""
    out = {}
    for path in sorted((ROOT / "js").rglob("*")) + sorted(ROOT.iterdir()):
        if path.is_file():
            out[path.name] = path
    return out


def needed_files(patches, sources):
    """Names a freeze must embed: files named by boxes, and the modules the scripts load (transitively)."""
    todo = [Path(n).name for patch in patches for _, box in iter_boxes(patch["patcher"]) for n in box_files(box)]
    needed = {}
    while todo:
        name = todo.pop(0)
        if name in needed:
            continue
        needed[name] = True
        if name.endswith(".js") and name in sources:
            for found in MODULE_CALL.findall(sources[name].read_text(encoding="utf-8")):
                module = Path(found[0] or found[1]).name
                todo.append(module if module.endswith(".js") else module + ".js")
    return list(needed)


def same_file(name, frozen, path):
    """True if an embedded file holds its source: a .maxpat parsed (Max reformats it), anything else by bytes."""
    if not name.endswith(".maxpat"):
        return frozen == path.read_bytes()
    try:
        return json.loads(frozen.rstrip(b"\x00")) == json.loads(path.read_bytes())
    except ValueError:
        return False


def box_index(patch):
    """{path + box id: box} of a patch, subpatchers included."""
    return {prefix + box["id"]: box for prefix, box in iter_boxes(patch["patcher"])}


def line_sets(patch):
    """{path: set of patchlines "obj:outlet -> obj:inlet"} of every patcher level."""
    levels = [("", patch["patcher"])] + [(prefix + box["id"] + "::", box["patcher"])
                                         for prefix, box in iter_boxes(patch["patcher"])
                                         if isinstance(box.get("patcher"), dict)]
    out = {}
    for prefix, patcher in levels:
        ends = [(w["patchline"]["source"], w["patchline"]["destination"]) for w in patcher.get("lines", [])]
        out[prefix] = {f"{s[0]}:{s[1]} -> {d[0]}:{d[1]}" for s, d in ends}
    return out


def saved_values(box, menus):
    """{what: value} of the parts of a box that saving in Max keeps (rects, colours, inlet counts etc. it changes)."""
    values = {key: box.get(key) or "" for key in NAMED_KEYS}
    values["text"] = "".join(box.get("text", "").split())              # Max turns "; max" into ";max"
    values["code"] = box.get("code", "").replace("\r\n", "\n")
    values["autowatch"] = box.get("textfile", {}).get("autowatch", 0)
    param = box.get("saved_attribute_attributes", {}).get("valueof", {})
    values["parameter longname"] = param.get("parameter_longname")
    values["parameter enum"] = None if param.get("parameter_longname") in menus else param.get("parameter_enum")
    return values


def compare_patches(frozen, source, menus):
    """Differences that show the frozen main patch is not the one of the current source."""
    problems = []
    old, new = box_index(frozen), box_index(source)
    problems += [f"main patch: box {key} is missing" for key in new if key not in old]
    problems += [f"main patch: extra box {key}" for key in old if key not in new]
    for key in (k for k in new if k in old):
        was, now = saved_values(old[key], menus), saved_values(new[key], menus)
        problems += [f"main patch: box {key}: {what} differs from the source" for what in now if was[what] != now[what]]
    old, new = line_sets(frozen), line_sets(source)
    for prefix in sorted(set(old) | set(new)):
        was, now = old.get(prefix, set()), new.get(prefix, set())
        problems += [f"main patch: patchline {prefix}{line} is missing" for line in sorted(now - was)]
        problems += [f"main patch: extra patchline {prefix}{line}" for line in sorted(was - now)]
    return problems


def check_menus(patch, menus):
    """(problems, notes) of the menus filled at run time: each must exist; items left over from the freezing set are
    harmless (the device refills them when it loads) and only noted."""
    found = {}
    for _, box in iter_boxes(patch["patcher"]):
        param = box.get("saved_attribute_attributes", {}).get("valueof", {})
        found[param.get("parameter_longname")] = param.get("parameter_enum")
    problems, notes = [], []
    for name in menus:
        if name not in found:
            problems.append(f"runtime menu '{name}' is not in the frozen patch")
        elif found[name] != ["-", "-"]:
            items = json.dumps(found[name], ensure_ascii=False)
            notes.append(f"note: runtime menu '{name}' holds {items} (refilled when the device loads)")
    return problems, notes


def frozen_problems(files):
    """(problems, notes): every reason why the embedded files are not a release of the current source, and what is
    only worth telling."""
    source = merge_patch()
    apply_includes(source)
    genpatches = [json.loads((ROOT / rel).read_text()) for rel in PROJECT.get("genpatchers", [])]
    sources, menus = source_files(), PROJECT.get("runtime_menus", [])
    main = next((name for name in files if name.endswith(".amxd")), None)
    notes = []
    problems = [] if main else [f"main patch {DEFAULT_AMXD.name} is not embedded"]
    for name, data in files.items():
        if name == main:
            continue
        if name not in sources:
            problems.append(f"embedded file '{name}' has no source file in the project root or js/")
        elif not same_file(name, data, sources[name]):
            problems.append(f"embedded file '{name}' differs from {sources[name].relative_to(ROOT)}")
    problems += [f"file '{name}' is not embedded" for name in needed_files([source] + genpatches, sources)
                 if name not in files]
    if main:
        try:
            patch = json.loads(files[main].rstrip(b"\x00"))
            menu_problems, notes = check_menus(patch, menus)
            problems += menu_problems + compare_patches(patch, source, menus)
        except (ValueError, KeyError, TypeError, AttributeError, IndexError) as e:
            problems.append(f"main patch {main} cannot be read ({type(e).__name__}: {e})")
    return problems, notes


def cmd_check_frozen(path):
    """Compare a frozen release copy with the current source (read-only); exit 1 and list every problem (notes are not problems)."""
    try:
        files = read_frozen(path)
    except (FrozenError, OSError) as e:
        sys.exit(f"{path}: {e}")
    problems, notes = frozen_problems(files)
    for note in notes:
        print(note)
    if problems:
        print("\n".join(problems))
        sys.exit(f"check-frozen FAILED: {path}, {len(problems)} problem(s)")
    print(f"check-frozen ok: {path} ({len(files)} embedded files match the source)")


def parse_args(command, args, low, high, takes_force):
    """(positional arguments, keyword arguments) of one command; exits on an unknown option or a wrong count."""
    options = [a for a in args if a.startswith("-")]
    values = [a for a in args if not a.startswith("-")]
    bad = [o for o in options if not (takes_force and o == "--force")]
    if bad or not low <= len(values) <= high:
        problem = f"unknown option {bad[0]}" if bad else "wrong number of arguments"
        sys.exit(f"amxd.py {command}: {problem}\nusage: see python3 tools/amxd.py --help")
    return values, {"force": True} if options else {}


if __name__ == "__main__":
    # command: (function, fewest and most positional arguments, takes --force)
    COMMANDS = {"unpack": (cmd_unpack, 0, 1, True), "pack": (cmd_pack, 0, 0, True), "lint": (cmd_lint, 0, 1, False),
                "roundtrip": (cmd_roundtrip, 1, 1, False), "check": (cmd_check, 0, 1, False),
                "lock-params": (cmd_lock_params, 0, 0, False), "check-frozen": (cmd_check_frozen, 1, 1, False)}
    args = sys.argv[1:]
    if not args or args[0] in ("-h", "--help") or args[0] not in COMMANDS:
        print(__doc__)
        sys.exit(0 if args and args[0] in ("-h", "--help") else 1)
    function, *shape = COMMANDS[args[0]]
    values, options = parse_args(args[0], args[1:], *shape)
    function(*values, **options)
