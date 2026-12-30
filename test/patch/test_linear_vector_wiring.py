"""Wiring of the Linear split latency in the packed device: the signal vector size from dspstate~ reaches both gen~ and
xover_linear.js, live.thisdevice tells the js when the latency may be written, and the FFT size / static latency agree
across the patch, the gen~ code and the js."""
import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))

from amxd import read_amxd  # noqa: E402

AMXD = ROOT / "duckScope.amxd"


def one(patch, text):
    """Id of the only top-level box with this text."""
    ids = [w["box"]["id"] for w in patch["boxes"] if w["box"].get("text", "").startswith(text)]
    assert len(ids) == 1, (text, ids)
    return ids[0]


def box(patch, box_id):
    """The box with this id."""
    return next(w["box"] for w in patch["boxes"] if w["box"]["id"] == box_id)


def destinations(patch, box_id, outlet):
    """Where the cords of one outlet go: {(box id, inlet)}."""
    return {tuple(w["patchline"]["destination"]) for w in patch["lines"] if w["patchline"]["source"] == [box_id, outlet]}


def test_vector_size_reaches_gen_and_js():
    """dspstate~ outlet 2 (signal vector size) -> prepend vecSize -> gen~ inlet 0 and js xover_linear.js."""
    patch = json.loads(read_amxd(AMXD)[2])["patcher"]
    prep = one(patch, "prepend vecSize")
    assert destinations(patch, one(patch, "dspstate~"), 2) == {(prep, 0)}
    assert destinations(patch, prep, 0) == {(one(patch, "gen~"), 0), (one(patch, "js xover_linear.js"), 0)}


def test_device_ready_reaches_the_js():
    """live.thisdevice outlet 0 -> message `ready` -> js xover_linear.js."""
    patch = json.loads(read_amxd(AMXD)[2])["patcher"]
    ready = one(patch, "ready")
    assert box(patch, ready)["maxclass"] == "message"
    assert (ready, 0) in destinations(patch, one(patch, "live.thisdevice"), 0)
    assert destinations(patch, ready, 0) == {(one(patch, "js xover_linear.js"), 0)}


def test_fft_size_and_static_latency_agree():
    """pfft~ 4096 = N in xover_linear.js = the 4096 in dkLinD; the saved patcher latency is 335."""
    patch = json.loads(read_amxd(AMXD)[2])["patcher"]
    size = int(box(patch, one(patch, "pfft~ duck_split~"))["text"].split()[2])
    js = (ROOT / "xover_linear.js").read_text()
    gen = (ROOT / "gen" / "analysis.genexpr").read_text()
    assert int(re.search(r"^var N = (\d+);", js, re.M).group(1)) == size
    assert int(re.search(r"^dkLinD = (\d+) - dkVec;", gen, re.M).group(1)) == size
    assert patch["latency"] == 335
