"""Value names of the parameter-enabled live.text buttons in the packed device. Live (and the Ableton MCP set_device_parameter,
which matches value names) reads a live.text toggle's two states from its `automation` / `automationon` attributes. When both
carry the same word, the two values cannot be told apart, so they must be the parameter_enum items, in order. The button text
(`text` / `texton`) stays the control's name, so the face of the device does not change."""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))

from amxd import iter_boxes, read_amxd  # noqa: E402

PATCH = json.loads(read_amxd(ROOT / "duckScope.amxd")[2])["patcher"]

# text / texton of every toggle as released (the face of the device must not change).
RELEASED_FACE = {
    "Ghost": ("Ghost", "Ghost"), "Playhead": ("Playhead", "Playhead"), "Freeze": ("Freeze", "Freeze"),
    "Grid": ("Grid", "Grid"), "XUnits": ("Beats", "ms"), "Duck": ("Duck", "Duck"), "autoOffset": ("Auto", "Auto"),
    "Clip": ("Clip", "Clip"), "clipDelta": ("Delta", "Delta"), "clipLink": ("Link", "Link"), "clipTp": ("TP Safe", "TP Safe"),
}


def toggles():
    """Every parameter-enabled live.text, keyed by varname."""
    return {b["varname"]: b for _, b in iter_boxes(PATCH)
            if b.get("maxclass") == "live.text" and b.get("parameter_enable") == 1}


def enum_of(box):
    """The parameter_enum items of a box."""
    return box["saved_attribute_attributes"]["valueof"]["parameter_enum"]


def test_known_toggles_exist():
    """The released toggles exist (guards the generic tests below against an empty selection)."""
    assert set(RELEASED_FACE) <= set(toggles())


def test_toggle_value_names_are_the_enum_items():
    """automation / automationon = the parameter_enum items in order: two distinct value names."""
    for name, b in toggles().items():
        enum = enum_of(b)
        assert len(enum) == 2 and enum[0] != enum[1], name
        assert [b["automation"], b["automationon"]] == enum, name


def test_toggle_button_text_unchanged():
    """The face keeps its released text / texton."""
    boxes = toggles()
    for name, face in RELEASED_FACE.items():
        assert (boxes[name]["text"], boxes[name]["texton"]) == face, name
