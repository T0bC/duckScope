"""Wiring of the Big window size poll in the packed device: the qmetro inside p BigView runs only while the window is
open (started by the Big click via receive ---bigopen, stopped by closebang), never from loadbang."""
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))

from amxd import read_amxd  # noqa: E402

AMXD = ROOT / "duckScope.amxd"


def big_view():
    """The patcher inside p BigView."""
    patch = json.loads(read_amxd(AMXD)[2])["patcher"]
    return next(w["box"]["patcher"] for w in patch["boxes"] if w["box"].get("text") == "p BigView")


def sources(patch, box_id):
    """Texts of the boxes with a cord into inlet 0 of this box."""
    texts = {w["box"]["id"]: w["box"].get("text", "") for w in patch["boxes"]}
    return sorted(texts[w["patchline"]["source"][0]] for w in patch["lines"] if w["patchline"]["destination"] == [box_id, 0])


def box_id(patch, text):
    """Id of the only box with this text."""
    ids = [w["box"]["id"] for w in patch["boxes"] if w["box"].get("text") == text]
    assert len(ids) == 1, (text, ids)
    return ids[0]


def test_poll_started_by_big_click_and_stopped_by_message_only():
    """qmetro 250 is fed by receive ---bigopen (start) and the `stop` message, by nothing else."""
    patch = big_view()
    assert sources(patch, box_id(patch, "qmetro 250")) == ["receive ---bigopen", "stop"]


def test_closing_the_window_stops_the_poll():
    """closebang -> stop -> qmetro 250."""
    patch = big_view()
    assert sources(patch, box_id(patch, "stop")) == ["closebang"]
