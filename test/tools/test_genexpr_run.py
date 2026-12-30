"""The stateful gen~ operator change(x) in the offline GenExpr runner: the sign of x - previous x (Gen refpage
gen_dsp_change: 1 rising, -1 falling, 0 unchanged, first value compared against 0), with one state per call site."""
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))

from genexpr_run import GenProgram  # noqa: E402


def test_change_is_the_sign_of_the_step_from_the_previous_sample():
    """0 -> 2 rises, 2 -> 2 holds, 2 -> 1 falls; the state survives between run() calls."""
    g = GenProgram.from_source("out1 = change(in1);")
    assert g.run([[2, 2, 1, -3]])[0] == [1.0, 0.0, -1.0, -1.0]
    assert g.run([[-3, 5]])[0] == [0.0, 1.0]


def test_change_keeps_one_state_per_call_site():
    """Two calls on different signals do not share their previous value."""
    g = GenProgram.from_source("out1 = change(in1); out2 = change(in2);")
    a, b = g.run([[1, 1, 1], [-1, -1, 4]])
    assert a == [1.0, 0.0, 0.0]
    assert b == [-1.0, 0.0, 1.0]
