#!/usr/bin/env python3
"""
patch.py — query the split patch source in src/patch/ without opening whole files (Phase 4c).

Why: the device patch is ~120 boxes in 11 section files. Agents (and humans) usually need one box,
its wires or one section; reading all files costs many tokens. This tool prints just that.
Read-only: edits go into src/patch/sections/NN_<section>.json (one box / patchline per line) and
src/patch/sections.json, then `python3 tools/amxd.py pack`. The format is described in tools/amxd.py.

Commands (run from the project root):

    python3 tools/patch.py show <id|varname>   section + full box JSON (pretty), e.g. show obj-52 / show scopeView
    python3 tools/patch.py find <text>         boxes whose JSON contains <text> (case-insensitive), one per row
    python3 tools/patch.py wires <id|varname>  incoming / outgoing patchlines with the box at the other end
    python3 tools/patch.py section [name]      no name: sections with box / line counts; name: its boxes + lines
    python3 tools/patch.py next-id             first free "obj-N" (N = highest id + 1)

Box rows read: `obj-N  section  maxclass  [varname]  text / parameter longname`.
"""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
from amxd import ROOT, load_manifest, section_files, line_key, compact   # noqa: E402  (shared source format)


def load():
    """Read every section file. Returns (sections: {name: {"boxes", "lines"}}, boxes: {id: (section, box)}).
    Reads the files as they are (no manifest checks), so it also works on a source that pack rejects."""
    sections, boxes = {}, {}
    for name, path in section_files().items():
        data = json.loads(path.read_text())
        sections[name] = data
        for w in data.get("boxes", []):
            boxes[w["box"]["id"]] = (name, w["box"])
    return sections, boxes


def label(box):
    """Short description of a box: maxclass, varname, and its text or Live parameter longname."""
    vo = box.get("saved_attribute_attributes", {}).get("valueof", {})
    text = box.get("text") or vo.get("parameter_longname") or ""
    var = f"[{box['varname']}]" if box.get("varname") else ""
    text = text.replace("\n", " ")
    return f"{box['maxclass']:<10} {var:<16} {text[:70]}{'...' if len(text) > 70 else ''}"


def row(box_id, boxes):
    """One summary row for a box id (or a marker if the id is unknown)."""
    if box_id not in boxes:
        return f"{box_id:<8} ?  (no such box)"
    sec, box = boxes[box_id]
    return f"{box_id:<8} {sec:<18} {label(box)}"


def resolve(key, boxes):
    """Box id for an id or a varname; exits with a message if neither matches."""
    if key in boxes:
        return key
    hits = [i for i, (_, b) in boxes.items() if b.get("varname") == key]
    if not hits:
        sys.exit(f"no box with id or varname '{key}'")
    return hits[0]


def cmd_show(key):
    """Print section + pretty box JSON. Long codebox code inside subpatchers is shown as is."""
    sections, boxes = load()
    box_id = resolve(key, boxes)
    sec, box = boxes[box_id]
    print(f"# {box_id} in section '{sec}' ({section_files()[sec].relative_to(ROOT)})")
    print(json.dumps({"box": box}, indent=2, ensure_ascii=False))


def cmd_find(text):
    """List boxes whose compact JSON contains `text` (case-insensitive)."""
    _, boxes = load()
    needle = text.lower()
    hits = [i for i, (_, b) in boxes.items() if needle in compact(b).lower()]
    for i in hits:
        print(row(i, boxes))
    print(f"{len(hits)} box(es)")


def cmd_wires(key):
    """Print the patchlines into and out of a box, with the box at the other end."""
    sections, boxes = load()
    box_id = resolve(key, boxes)
    print(row(box_id, boxes))
    ins, outs = [], []
    for data in sections.values():
        for w in data.get("lines", []):
            (s, so), (d, di) = w["patchline"]["source"], w["patchline"]["destination"]
            if d == box_id:
                ins.append(f"  in  {di} <- {f'{s}:{so}':<10} {row(s, boxes)[9:]}")
            if s == box_id:
                outs.append(f"  out {so} -> {f'{d}:{di}':<10} {row(d, boxes)[9:]}")
    print("\n".join(sorted(ins) + sorted(outs)) or "  (no wires)")


def cmd_section(name=None):
    """No name: list sections with counts. With name: its boxes and lines."""
    sections, boxes = load()
    manifest = load_manifest()
    if name is None:
        for sec, data in sections.items():
            print(f"{section_files()[sec].name:<28} {len(data.get('boxes', [])):>3} boxes {len(data.get('lines', [])):>3} lines")
        for sec in manifest:
            if sec not in sections:
                print(f"(sections.json lists '{sec}' but there is no file)")
        return
    if name not in sections:
        sys.exit(f"no section '{name}' (have: {', '.join(sections)})")
    data = sections[name]
    for w in data.get("boxes", []):
        print(row(w["box"]["id"], boxes))
    print(f"-- {len(data.get('lines', []))} lines")
    for w in data.get("lines", []):
        print("  " + line_key(w))


def cmd_next_id():
    """Print the next free top-level box id (highest obj-N + 1)."""
    _, boxes = load()
    nums = [int(i.split("-")[1]) for i in boxes if i.startswith("obj-") and i.split("-")[1].isdigit()]
    print(f"obj-{max(nums, default=0) + 1}")


if __name__ == "__main__":
    COMMANDS = {"show": (cmd_show, 1), "find": (cmd_find, 1), "wires": (cmd_wires, 1),
                "section": (cmd_section, None), "next-id": (cmd_next_id, 0)}
    args = sys.argv[1:]
    if not args or args[0] not in COMMANDS:
        sys.exit(__doc__)
    fn, n = COMMANDS[args[0]]
    if n is not None and len(args) - 1 != n:
        sys.exit(__doc__)
    fn(*args[1:])
