"""tools/amxd.py must not lose work and must not report ok when the device is wrong. Every test runs the commands in a
throwaway copy of the project; the real project files are never written. Names, boxes and files are taken from the
project's own project.json and device, so the tests hold for any device."""
import json
import os
import re
import sys
import shutil
import stat
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))

from amxd import build_amxd, collect_params, iter_boxes, read_amxd  # noqa: E402

CFG = json.loads((ROOT / "project.json").read_text())
DEVICE = CFG["name"] + ".amxd"
ENGINE = "probe_engine~.maxpat"                      # a genpatcher added to every copy
STATE = ".amxd_state.json"
SOURCE = "src/patch/patcher.json"
RELEASED = "src/patch/released_params.json"
MARK = "edited in the Max editor"


def boxes_of(root):
    """Every box of the device file in `root`, subpatchers included."""
    return [b for _, b in iter_boxes(json.loads(read_amxd(root / DEVICE)[2])["patcher"])]


def included_code(boxes):
    """The first gen~ codebox text that starts with an include line."""
    return next(b["code"] for b in boxes if b["maxclass"] == "codebox" and b["code"].startswith("// @include "))


GEN = included_code(boxes_of(ROOT)).split()[2]       # the gen file behind that codebox


def needed_by_boxes():
    """Script, view and subpatcher files the device's boxes name."""
    names = []
    for b in boxes_of(ROOT):
        words = b.get("text", "").split()
        if len(words) > 1 and words[0] in ("js", "v8"):
            names.append(words[1])
        if len(words) > 1 and words[0] in ("pfft~", "poly~"):
            names.append(words[1] + ".maxpat")
        if b["maxclass"] in ("v8ui", "jsui"):
            names.append(b.get("filename") or b["textfile"]["filename"])
    return sorted(set(names))


def copy_project(src, dst):
    """Copy only what the tool reads from project `src` to `dst`."""
    dst.mkdir(parents=True)
    for name in ("src", "gen", "js"):
        shutil.copytree(src / name, dst / name)
    (dst / "tools").mkdir()
    for pattern in ("tools/*.py", "*.js", "*.svg", "*.png", "*.maxpat", "*.amxd", "project.json"):
        for f in src.glob(pattern):
            shutil.copy2(f, dst / f.relative_to(src))


def add_genpatcher(root):
    """Add a patcher file with an up-to-date gen~ codebox and list it in project.json "genpatchers"."""
    box = {"id": "obj-7", "maxclass": "codebox", "numinlets": 1, "numoutlets": 1, "code": included_code(boxes_of(root))}
    (root / ENGINE).write_text(json.dumps({"patcher": {"boxes": [{"box": box}], "lines": []}}))
    cfg = json.loads((root / "project.json").read_text())
    cfg["genpatchers"] = cfg.get("genpatchers", []) + [ENGINE]
    (root / "project.json").write_text(json.dumps(cfg))


def run(root, *args):
    """Run one amxd.py command in the copy; returns the finished process with stdout + stderr in .out."""
    p = subprocess.run([sys.executable, str(root / "tools" / "amxd.py"), *args], cwd=root, capture_output=True, text=True)
    p.out = p.stdout + p.stderr
    return p


def ok(root, *args):
    """Run a command that has to succeed; returns its output."""
    p = run(root, *args)
    assert p.returncode == 0, p.out
    return p.out


def refused(root, *args):
    """Run a command that has to fail; returns its output."""
    p = run(root, *args)
    assert p.returncode != 0, p.out
    assert "Traceback" not in p.out, p.out
    return p.out


@pytest.fixture(scope="module")
def synced(tmp_path_factory):
    """One copy in sync (checked once, so it has a record), used as the template of the other copies."""
    base = tmp_path_factory.mktemp("synced") / "p"
    copy_project(ROOT, base)
    (base / STATE).unlink(missing_ok=True)
    add_genpatcher(base)
    version = str(json.loads((base / "project.json").read_text())["version"])
    if not version.endswith(".0") and not (base / RELEASED).exists():
        ok(base, "lock-params")                         # a released version needs the table before pack
    ok(base, "check")
    return base


@pytest.fixture
def proj(synced, tmp_path):
    """A fresh writable copy of the synced project."""
    dst = tmp_path / "p"
    copy_project(synced, dst)
    if (synced / STATE).exists():
        shutil.copy2(synced / STATE, dst / STATE)
    return dst


def device(root, name=DEVICE):
    """Patch dict of the packed device in the copy."""
    return json.loads(read_amxd(root / name)[2])


def rewrite_device(root, change, name=DEVICE):
    """Apply `change(patch)` to a device file and write it as another program would (other JSON formatting)."""
    kind, meta, text = read_amxd(root / DEVICE)
    patch = json.loads(text)
    change(patch)
    (root / name).write_bytes(build_amxd(kind, meta, json.dumps(patch, indent="\t") + "\n"))


def first_box(patch, maxclass):
    """First box of that class (searching subpatchers)."""
    return next(b for _, b in iter_boxes(patch["patcher"]) if b["maxclass"] == maxclass)


def comment_edit(patch):
    """The device-side edit used in the tests: another comment text."""
    first_box(patch, "comment")["text"] = MARK


def code_edit(text):
    """A change of the gen~ code of the first codebox."""
    def change(patch):
        first_box(patch, "codebox")["code"] += "\n// " + text
    return change


def has_comment(patch):
    """True if the device-side comment edit is in the patch."""
    return any(b.get("text") == MARK for _, b in iter_boxes(patch["patcher"]))


def source_bytes(root):
    """{path: bytes} of every source file, the generated order.json included."""
    return {str(p.relative_to(root)): p.read_bytes() for p in sorted((root / "src").rglob("*.json"))}


def edit_source(root):
    """A source-side edit: a wider patcher window."""
    data = json.loads((root / SOURCE).read_text())
    data["rect"][2] += 37
    (root / SOURCE).write_text(json.dumps(data, indent=1))


def width(root):
    """Patcher window width in the packed device."""
    return json.loads(read_amxd(root / DEVICE)[2])["patcher"]["rect"][2]


WIDTH = json.loads(read_amxd(ROOT / DEVICE)[2])["patcher"]["rect"][2]


# ---------------------------------------------------------------- check
def test_check_fails_for_a_source_change_that_was_not_packed(proj):
    edit_source(proj)
    out = refused(proj, "check")
    assert "run: python3 tools/amxd.py pack" in out and "unpack" not in out
    ok(proj, "pack")
    ok(proj, "check")
    assert width(proj) == WIDTH + 37


def test_check_names_unpack_for_a_device_saved_in_max(proj):
    rewrite_device(proj, comment_edit)
    assert "run: python3 tools/amxd.py unpack" in refused(proj, "check")


def test_check_reports_a_conflict_when_both_changed(proj):
    rewrite_device(proj, comment_edit)
    edit_source(proj)
    assert "CONFLICT" in refused(proj, "check")


def test_check_of_a_fresh_clone_records_the_sync_state(proj):
    (proj / STATE).unlink()
    ok(proj, "check")
    state = json.loads((proj / STATE).read_text())
    assert sorted(state) == ["amxd", "genpatchers", "source"] and ENGINE in state["genpatchers"]
    edit_source(proj)
    ok(proj, "pack")
    assert width(proj) == WIDTH + 37


def test_check_of_another_file_is_only_a_roundtrip(proj):
    shutil.copy2(proj / DEVICE, proj / "other.amxd")
    (proj / STATE).unlink()
    ok(proj, "check", "other.amxd")
    assert not (proj / STATE).exists() and device(proj, "other.amxd") == device(proj)


# ---------------------------------------------------------------- pack guard
def test_pack_refuses_to_overwrite_a_changed_device(proj):
    rewrite_device(proj, comment_edit)
    before = (proj / DEVICE).read_bytes()
    out = refused(proj, "pack")
    assert "unpack" in out and "--force" in out and "both" not in out
    assert (proj / DEVICE).read_bytes() == before and has_comment(device(proj))
    ok(proj, "pack", "--force")
    assert not has_comment(device(proj))


def test_pack_says_when_both_sides_changed(proj):
    rewrite_device(proj, comment_edit)
    edit_source(proj)
    assert "both" in refused(proj, "pack")
    assert has_comment(device(proj))


def test_unpack_then_pack_keeps_the_max_edit_without_force(proj):
    rewrite_device(proj, comment_edit)
    ok(proj, "unpack")
    ok(proj, "pack")
    ok(proj, "check")
    assert has_comment(device(proj))


@pytest.mark.parametrize("record", [None, "{not json", "[1, 2]"])
def test_pack_without_a_usable_record_cannot_tell_and_refuses(proj, record):
    (proj / STATE).unlink()
    if record:
        (proj / STATE).write_text(record)
    rewrite_device(proj, comment_edit)
    out = refused(proj, "pack")
    assert "cannot tell" in out and "check" in out and "--force" in out
    assert has_comment(device(proj))


def test_pack_without_record_is_fine_when_nothing_would_change_or_no_device(proj):
    (proj / STATE).unlink()
    ok(proj, "pack")
    before = device(proj)
    (proj / STATE).unlink()
    (proj / DEVICE).unlink()
    ok(proj, "pack")
    assert device(proj) == before


def test_pack_refuses_to_replace_gen_code_edited_in_a_genpatcher(proj):
    patch = json.loads((proj / ENGINE).read_text())
    code_edit("tuned in Max")(patch)
    (proj / ENGINE).write_text(json.dumps(patch))
    before = (proj / ENGINE).read_bytes()
    out = refused(proj, "pack")
    assert ENGINE in out and "gen/" in out and "--force" in out
    assert (proj / ENGINE).read_bytes() == before
    ok(proj, "pack", "--force")
    assert "tuned in Max" not in first_box(json.loads((proj / ENGINE).read_text()), "codebox")["code"]


def test_pack_regenerates_a_genpatcher_after_a_gen_change(proj):
    with open(proj / GEN, "a") as f:
        f.write("\n// changed in gen\n")
    ok(proj, "pack")
    assert "changed in gen" in first_box(json.loads((proj / ENGINE).read_text()), "codebox")["code"]
    assert device(proj)["patcher"]


# ---------------------------------------------------------------- unpack guard
def test_unpack_refuses_to_overwrite_edited_source(proj):
    edit_source(proj)
    before = source_bytes(proj)
    out = refused(proj, "unpack")
    assert "--force" in out and source_bytes(proj) == before
    ok(proj, "unpack", "--force")
    assert json.loads((proj / SOURCE).read_text())["rect"][2] == WIDTH and width(proj) == WIDTH


def test_unpack_treats_broken_source_as_changed(proj):
    (proj / SOURCE).write_text("{ broken")
    assert "--force" in refused(proj, "unpack")
    assert (proj / SOURCE).read_text() == "{ broken"
    ok(proj, "unpack", "--force")
    assert width(proj) == WIDTH and (proj / SOURCE).read_text() != "{ broken"


def test_unpack_without_record_or_source(proj):
    (proj / STATE).unlink()
    ok(proj, "unpack")                                    # the source builds exactly the device
    edit_source(proj)
    (proj / STATE).unlink()
    assert "--force" in refused(proj, "unpack")
    shutil.rmtree(proj / "src")                           # first import
    assert "unassigned" in ok(proj, "unpack")
    assert device(proj)["patcher"] and (proj / "src" / "patch" / "sections.json").exists()


def test_unpack_of_another_file_protects_source_and_keeps_the_device_record(proj):
    rewrite_device(proj, comment_edit, "other.amxd")
    old = json.loads((proj / STATE).read_text())
    ok(proj, "unpack", "other.amxd")
    new = json.loads((proj / STATE).read_text())
    assert new["amxd"] == old["amxd"] and new["genpatchers"] == old["genpatchers"] and new["source"] != old["source"]
    ok(proj, "pack")
    assert has_comment(device(proj))
    edit_source(proj)
    assert "--force" in refused(proj, "unpack", "other.amxd")
    assert json.loads((proj / SOURCE).read_text())["rect"][2] == WIDTH + 37 and has_comment(device(proj, "other.amxd"))


# ---------------------------------------------------------------- dropped gen~ code
def test_unpack_stores_gen_code_that_it_drops(proj):
    side = proj / "dropped_gen"
    rewrite_device(proj, code_edit("first idea"))
    first = first_box(device(proj), "codebox")["code"]
    refused(proj, "check")
    assert not side.exists()                              # check writes no side files
    out = ok(proj, "unpack")
    (stored,) = side.iterdir()
    assert stored.read_text() == first and f"dropped_gen/{stored.name}" in out
    ok(proj, "unpack", "--force")                         # same code again: no second copy
    assert list(side.iterdir()) == [stored]
    rewrite_device(proj, code_edit("second idea"))
    second = first_box(device(proj), "codebox")["code"]
    out = ok(proj, "unpack")
    (other,) = [p for p in side.iterdir() if p != stored]
    assert other.read_text() == second and stored.read_text() == first and f"dropped_gen/{other.name}" in out


# ---------------------------------------------------------------- pack / lint checks
def untouched(root):
    """Bytes of the device and of the generated patcher files."""
    return {n: (root / n).read_bytes() for n in (DEVICE, ENGINE)}


def test_pack_runs_the_gen_check(proj):
    with open(proj / GEN, "a") as f:
        f.write("\nout1 = no_such_variable;\n")
    before = untouched(proj)
    for command in ("pack", "lint"):
        out = refused(proj, command)
        assert GEN in out and "no_such_variable" in out
    assert untouched(proj) == before and device(proj)["patcher"]


@pytest.mark.parametrize("name", needed_by_boxes())
def test_pack_and_lint_name_a_missing_file(proj, name):
    (proj / name).unlink()
    cfg = json.loads((proj / "project.json").read_text())
    if name in cfg.get("genpatchers", []):
        cfg["genpatchers"].remove(name)
        (proj / "project.json").write_text(json.dumps(cfg))
    before = (proj / DEVICE).read_bytes()
    for command in ("pack", "lint"):
        out = refused(proj, command)
        assert name in out and "obj-" in out
    assert (proj / DEVICE).read_bytes() == before and has_comment(device(proj)) is False


def test_a_failing_lint_leaves_a_stale_genpatcher_untouched(proj):
    with open(proj / GEN, "a") as f:
        f.write("\n// makes the genpatcher stale\n")
    (proj / needed_by_boxes()[0]).unlink()
    before = untouched(proj)
    refused(proj, "pack")
    assert untouched(proj) == before and device(proj)["patcher"]


def test_lint_and_pack_report_a_broken_patchline_in_a_genpatcher(proj):
    patch = json.loads((proj / ENGINE).read_text())
    patch["patcher"]["lines"].append({"patchline": {"source": ["obj-999", 0], "destination": ["obj-7", 0]}})
    (proj / ENGINE).write_text(json.dumps(patch))
    before = untouched(proj)
    for command in ("lint", "pack"):
        out = refused(proj, command)
        assert ENGINE in out and "obj-999" in out
    assert untouched(proj) == before and device(proj)["patcher"]


# ---------------------------------------------------------------- writing and arguments
def test_writes_keep_permissions_and_links_and_leave_no_temp_files(proj):
    edit_source(proj)
    real = proj / "real.bin"
    (proj / DEVICE).rename(real)
    (proj / DEVICE).symlink_to(real.name)
    os.chmod(real, 0o640)
    os.chmod(proj / SOURCE, 0o604)
    def listing():
        """Every file of the copy, without caches and the order.json that unpack generates."""
        return sorted(p for p in proj.rglob("*") if "__pycache__" not in p.parts and p.name != "order.json")

    files = listing()
    ok(proj, "pack")
    ok(proj, "unpack")
    assert (proj / DEVICE).is_symlink() and width(proj) == WIDTH + 37
    assert stat.S_IMODE(real.stat().st_mode) == 0o640
    assert stat.S_IMODE((proj / SOURCE).stat().st_mode) == 0o604
    assert listing() == files


@pytest.mark.parametrize("args", [("pack", "--forse"), ("pack", "other.amxd"), ("check", "--force"),
                                  ("lint", "--force"), ("unpack", "a.amxd", "b.amxd"), ("lock-params", "x"),
                                  ("roundtrip",)])
def test_wrong_arguments_are_an_error(proj, args):
    before = (proj / DEVICE).read_bytes()
    out = refused(proj, *args)
    assert "usage" in out.lower()
    assert (proj / DEVICE).read_bytes() == before and has_comment(device(proj)) is False


def test_lock_params_writes_the_released_table(proj):
    ok(proj, "lock-params")
    frozen = json.loads((proj / RELEASED).read_text())["params"]
    table = device(proj)["patcher"]["parameters"]         # Max's own list of the device's Live parameters
    names = {entry[0] for box_id, entry in table.items() if box_id.split("::")[-1].startswith("obj-")}
    assert names and set(frozen) == names


PATTR = "probe_pattr"                                    # id, varname and longname of an added pattr box


def pattr_box(mode):
    """A pattr box as Max saves it: "parameter" (stored-only Live parameter), "off" (parameter mode switched off
    again, attributes left over) or "plain" (never a parameter)."""
    box = {"id": "obj-9001", "maxclass": "newobj", "numinlets": 1, "numoutlets": 3, "outlettype": ["", "", ""],
           "patching_rect": [3000.0, 900.0, 120.0, 23.0], "text": "pattr " + PATTR, "varname": PATTR}
    if mode != "plain":
        box["saved_attribute_attributes"] = {"valueof": {"parameter_invisible": 1, "parameter_longname": PATTR,
                                                        "parameter_shortname": PATTR, "parameter_type": 3}}
        box["saved_object_attributes"] = {"parameter_enable": int(mode == "parameter"), "parameter_mappable": 0}
    return box


def put_pattr(root, box, listed=True):
    """Make `box` (None = none) the only added pattr of the copy's source, in the first section. A box in parameter
    mode also gets its entry in the patcher "parameters" table (as Max writes it) unless `listed` is False."""
    manifest = json.loads((root / "src/patch/sections.json").read_text())
    section = next(name for name in manifest if not name.startswith("_"))
    path = next((root / "src/patch/sections").glob(f"[0-9][0-9]_{section}.json"))
    data = json.loads(path.read_text())
    data["boxes"] = [w for w in data["boxes"] if w["box"]["id"] != "obj-9001"]
    manifest[section] = [i for i in manifest[section] if i != "obj-9001"]
    if box:
        data["boxes"].append({"box": box})
        manifest[section].append(box["id"])
    path.write_text(json.dumps(data))
    (root / "src/patch/sections.json").write_text(json.dumps(manifest))
    table_path = root / "src/patch/parameters.json"
    table = json.loads(table_path.read_text())
    table.pop("obj-9001", None)
    if box and listed and box.get("saved_object_attributes", {}).get("parameter_enable") == 1:
        name = box["saved_attribute_attributes"]["valueof"]["parameter_longname"]
        table["obj-9001"] = [name, name, 0]
    table_path.write_text(json.dumps(table))


def one_box_patch(box):
    """The smallest patch that holds `box`."""
    return {"patcher": {"boxes": [{"box": box}], "lines": []}}


def locked_names(root):
    """Names in the released table after running lock-params."""
    ok(root, "lock-params")
    return set(json.loads((root / RELEASED).read_text())["params"])


@pytest.mark.parametrize("change", ["renamed", "removed", "switched off"])
def test_a_locked_pattr_parameter_must_stay(proj, change):
    assert collect_params(one_box_patch(pattr_box("parameter"))) == {PATTR: None}
    put_pattr(proj, pattr_box("parameter"))
    assert PATTR in locked_names(proj)
    ok(proj, "lint")
    box = pattr_box("off" if change == "switched off" else "parameter")
    if change == "renamed":
        box["saved_attribute_attributes"]["valueof"]["parameter_longname"] = PATTR + "_new"
    put_pattr(proj, None if change == "removed" else box)
    assert f"released parameter '{PATTR}' is gone" in refused(proj, "lint")


@pytest.mark.parametrize("mode", ["plain", "off"])
def test_a_pattr_that_is_no_parameter_is_not_locked(proj, mode):
    assert collect_params(one_box_patch(pattr_box(mode))) == {}
    without = locked_names(proj)
    put_pattr(proj, pattr_box(mode))
    assert locked_names(proj) == without
    put_pattr(proj, None)
    ok(proj, "lint")


def test_a_pattr_parameter_added_after_the_release_passes_lint(proj):
    assert collect_params(one_box_patch(pattr_box("parameter"))) == {PATTR: None}
    locked_names(proj)
    put_pattr(proj, pattr_box("parameter"))
    ok(proj, "lint")


def test_a_pattr_parameter_with_a_taken_longname_fails_lint(proj):
    taken = sorted(collect_params(device(proj)))[0]
    box = pattr_box("parameter")
    box["saved_attribute_attributes"]["valueof"]["parameter_longname"] = taken
    put_pattr(proj, box)
    assert f"duplicate parameter longname '{taken}'" in refused(proj, "lint")


def test_a_pattr_parameter_missing_from_the_parameters_table_fails_lint(proj):
    assert collect_params(one_box_patch(pattr_box("parameter"))) == {PATTR: None}
    put_pattr(proj, pattr_box("parameter"), listed=False)
    assert "obj-9001: missing entry in patcher 'parameters'" in refused(proj, "lint")


@pytest.mark.parametrize("mode", ["plain", "off"])
def test_a_pattr_that_is_no_parameter_needs_no_table_entry_and_no_unique_name(proj, mode):
    box = pattr_box(mode)
    if mode == "off":
        box["saved_attribute_attributes"]["valueof"]["parameter_longname"] = sorted(collect_params(device(proj)))[0]
    put_pattr(proj, box, listed=False)
    ok(proj, "lint")


def set_version(root, version):
    """Give the copy this release number, in project.json and update_check.js."""
    for name, pattern in (("project.json", r'("version": ")[^"]*'), ("update_check.js", r'(VERSION = ")[^"]*')):
        path = root / name
        text, count = re.subn(pattern, r"\g<1>" + version, path.read_text(), count=1)
        assert count == 1, name
        path.write_text(text)


def test_released_version_needs_the_released_table(proj):
    set_version(proj, "2026.1")
    (proj / RELEASED).unlink(missing_ok=True)
    edit_source(proj)                                     # something pack would write
    before = read_amxd(proj / DEVICE)
    for command in ("lint", "pack"):
        assert "python3 tools/amxd.py lock-params" in refused(proj, command)
    assert read_amxd(proj / DEVICE) == before
    ok(proj, "lock-params")
    assert "lint ok" in ok(proj, "lint")


def test_unreleased_version_needs_no_released_table(proj):
    set_version(proj, "2027.0")
    (proj / RELEASED).unlink(missing_ok=True)
    edit_source(proj)
    ok(proj, "pack")
    assert width(proj) == WIDTH + 37 and not (proj / RELEASED).exists()


def test_pack_of_a_synced_project_gives_the_same_device(proj):
    before = read_amxd(proj / DEVICE)
    ok(proj, "pack")
    assert read_amxd(proj / DEVICE) == before and (proj / DEVICE).read_bytes() == (ROOT / DEVICE).read_bytes()
