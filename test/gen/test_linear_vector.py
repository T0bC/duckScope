"""Linear split timing in the REAL gen~ code (gen/analysis.genexpr, run by tools/genexpr_run.py): the pfft~ delay is
4096 - signal vector size (Param vecSize), so the dry path, the reported latency, the low band and the duck gain must
all follow it. The pfft~ itself is simulated: its low band = the zero-phase low-passed input delayed by 4096 - v."""
import sys
from pathlib import Path

import numpy as np
import pytest

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "tools"))

from genexpr_run import GenProgram  # noqa: E402
from linear_model import make_mask  # noqa: E402

SR = 48000
N = 4096
LAT = 335                    # ducker look-ahead 256 + clipper 79
AMP = 0.5
CODE = "gen/analysis.genexpr"     # the gen~ entry file of the device (includes expanded by the runner)


def delayed(x, d):
    """x delayed by d samples (zeros before)."""
    return np.concatenate([np.zeros(d), x])[:len(x)]


def run(g, x, v, low=None, shape=None, **params):
    """Left output of program g (from fresh state) for mono input x on both channels at signal vector size v;
    low = pfft~ low band before its delay."""
    g.init_state()
    for name, value in dict(params, vecSize=v).items():
        if name != "vecSize" or name in g.P:
            g.set_param(name, value)
    g.set_buffer("duckShape", [0.0] * 1024 if shape is None else list(shape))
    in67 = delayed(x if low is None else low, max(N - v, 0))
    silent = np.zeros(len(x))
    ins = [x, x, silent, silent, silent, in67, in67]
    return np.array(g.run([list(c) for c in ins])[1])   # out2 = left audio (out1 = column index)


def sine(freq, n):
    """A sine of amplitude AMP."""
    return AMP * np.sin(2 * np.pi * freq * np.arange(n) / SR)


def db(y):
    """Peak of y relative to AMP, in dB."""
    return 20 * np.log10(np.max(np.abs(y)) / AMP + 1e-30)


@pytest.mark.parametrize("v", [64, 32, 16])
def test_ducked_low_band_leaves_nothing_in_the_high_band(v):
    """Lo fully ducked, Hi untouched, everything in the low band: the output is silent (no leak into high)."""
    g = GenProgram.from_file(CODE, root=ROOT, samplerate=SR)
    x = sine(60, 9600)
    y = run(g, x, v, duckOn=1, depthLo=1, depthHi=0, xoSlope=3)
    assert db(y[7000:]) < -100, f"v={v}: 60 Hz remains at {db(y[7000:]):.1f} dB"


@pytest.mark.parametrize("v", [64, 32])
def test_ducking_lo_keeps_exactly_the_high_tone(v):
    """60 Hz + 5 kHz through a masked low band: only the delayed 5 kHz tone is left."""
    g = GenProgram.from_file(CODE, root=ROOT, samplerate=SR)
    low_tone, high_tone = sine(60, 9600), sine(5000, 9600)
    x = low_tone + high_tone
    mask = make_mask(160, 2 / 3, len(x), SR)
    low = np.fft.irfft(np.fft.rfft(x) * mask, len(x))
    y = run(g, x, v, low=low, duckOn=1, depthLo=1, depthHi=0, xoSlope=3)
    err = y - delayed(high_tone, LAT + N - v)
    assert db(err[7000:]) < -100, f"v={v}: error {db(err[7000:]):.1f} dB"


@pytest.mark.parametrize("v", [64, 32, 16, 1])
def test_duck_off_delays_the_input_by_the_reported_latency(v):
    """Linear with Duck off: bit-exact input delayed by 335 + 4096 - v."""
    g = GenProgram.from_file(CODE, root=ROOT, samplerate=SR)
    x = np.random.default_rng(1).uniform(-0.5, 0.5, 6000)
    y = run(g, x, v, duckOn=0, depthLo=1, depthHi=0, xoSlope=3)
    assert np.array_equal(y, delayed(x, LAT + N - v))


@pytest.mark.parametrize("v", [0, -5, 4096, 100000])
def test_impossible_vector_size_falls_back_to_64(v):
    """Out-of-range values behave like vecSize 64."""
    g = GenProgram.from_file(CODE, root=ROOT, samplerate=SR)
    x = np.random.default_rng(2).uniform(-0.5, 0.5, 6000)
    y = run(g, x, v, low=np.zeros(len(x)), duckOn=0, xoSlope=3)
    assert np.array_equal(y, delayed(x, LAT + N - 64))


def test_duck_gain_stays_on_the_same_audio_sample():
    """A shape step (duck from the middle of the window on) hits the same input sample for v = 64 and v = 32."""
    g = GenProgram.from_file(CODE, root=ROOT, samplerate=SR)
    step = 6000                                  # window 1/2 beat at 120 BPM = 12000 samples, step at its middle
    shape = np.where(np.arange(1024) < 512, 1.0, 0.0)
    x = np.ones(11000)
    hit = {}
    for v in (64, 32):
        y = run(g, x, v, shape=shape, duckOn=1, depthLo=1, depthHi=1, xoSlope=3, windowIdx=0, tempo=120, playing=0)
        lat = LAT + N - v
        ducked = np.nonzero((np.arange(len(x)) >= lat) & (y < 0.5))[0]
        hit[v] = int(ducked[0]) - lat             # input position of the first half-ducked sample
    assert hit[32] == hit[64]
    assert step - 256 < hit[64] < step            # inside the look-ahead ramp before the step


def test_non_linear_slopes_do_not_depend_on_the_vector_size():
    """24 dB split: identical output for v = 64 and v = 32, audio delayed by 335."""
    g = GenProgram.from_file(CODE, root=ROOT, samplerate=SR)
    x = np.random.default_rng(3).uniform(-0.5, 0.5, 4000)
    kw = dict(duckOn=1, depthLo=1, depthHi=0, xoSlope=1)
    a, b = run(g, x, 64, **kw), run(g, x, 32, **kw)
    assert np.array_equal(a, b)
    assert np.all(a[:LAT] == 0) and a[LAT:LAT + 50].any()
