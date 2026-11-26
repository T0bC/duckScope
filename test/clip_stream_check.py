"""clip_stream_check.py -- checks the clipper's index / delay logic offline (conda env m4l-dev, not part of run_tests.py).

What: runs tools/clip_model.stream_clip (the sample-by-sample mirror of gen/clipper.genexpr, built from the EMITTED
      gen/clip_coefs.genexpr tables and curve functions) against the vectorised model run_chain for every oversampling
      factor, curve and channel mode, and the streaming limiter against its offline definition tp_limiter_rt.
Why:  gen~ cannot run offline; this is how the ring buffers, polyphase stages, padding and ADAA states are verified.
Run:  conda run -n m4l-dev python test/clip_stream_check.py
"""
import os
import re
import sys

import numpy as np

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, "..", "tools"))
import clip_model as m  # noqa: E402

ROOT = os.path.join(HERE, "..")
text = open(os.path.join(ROOT, "gen", "clip_funcs.genexpr")).read() + open(os.path.join(ROOT, "gen", "clip_coefs.genexpr")).read()
assert text == m.emit_funcs() + m.emit_text(), "gen/clip_*.genexpr is stale: rerun python tools/clip_model.py --emit gen/clip_coefs.genexpr"
gx = m.parse_emitted(text)
# Data sizes declared in analysis.genexpr must cover the tables
decl = {k: int(v) for k, v in re.findall(r"^Data (\w+)\((\d+)\)", open(os.path.join(ROOT, "gen", "analysis.genexpr")).read(), re.M)}
for k, n in m.CL_DATA.items():
    assert decl.get(k, 0) >= n, "Data %s too small in analysis.genexpr" % k

hs = m.clip_hs()
lc = int(gx[2]["clLc"])
assert lc == 63 and int(gx[2]["clLat"]) == 79, (lc, gx[2]["clLat"])
curves = m.make_curves()
rng = np.random.default_rng(3)
n = 700
t = np.arange(n)
L = 1.6 * np.sin(2 * np.pi * 0.0113 * t) + 0.3 * rng.standard_normal(n)
R = 1.2 * np.sin(2 * np.pi * 0.0071 * t + 1) + 0.3 * rng.standard_normal(n) + 0.8 * (np.abs(t - 300) < 3)
thr = 0.5
worst = 0.0
for F in (1, 2, 4, 8):
    for ci, c in enumerate(curves):
        order = 0 if ci == 4 else 2
        for mode, link in ((0, 1), (0, 0), (1, 0), (2, 0)):
            out = m.stream_clip(L, R, F, ci, mode, link, thr=thr, limiter=False, gx=gx)
            nl = m.nl_linked(c, order) if (mode == 0 and link) else m.nl_unlinked(c, order)
            if mode == 0:
                ref = m.run_chain([L / thr, R / thr], F, nl, hs, order, lc)
                ref = [thr * ref[0], thr * ref[1]]
            else:
                src = 0.5 * (L + R) if mode == 1 else 0.5 * (L - R)
                r = m.run_chain([src / thr], F, nl, hs, order, lc)[0] * thr
                res = r - m.delay(src, lc)
                ref = [m.delay(L, lc) + res, m.delay(R, lc) + (res if mode == 1 else -res)]
            e = max(np.max(np.abs(out["yL"] - ref[0])), np.max(np.abs(out["yR"] - ref[1])))
            worst = max(worst, e)
            # ADAA order 2 divides differences of F2 by d^2 (d >= 1e-3): a 1e-15 input rounding difference (different
            # FIR summation order) becomes ~1e-11 at the output, so ADAA curves are compared to 1e-9, plain ones to 1e-12.
            tol = 1e-12 if (ci == 4 or F == 1) else 1e-9
            assert e < tol, "F=%d curve=%s mode=%d link=%d err=%g" % (F, c.name, mode, link, e)
print("stream vs run_chain: worst abs error %.3g over 4 factors x 5 curves x 4 channel modes" % worst)

# limiter: streaming vs offline definition (ceiling = threshold), Off == plain delay
for F in (1, 4):
    out = m.stream_clip(L * 1.5, R * 1.5, F, 0, 0, 1, thr=0.5, limiter=True, gx=gx)
    lim, g = m.tp_limiter_rt([out["yL"], out["yR"]], ceiling=0.5)
    e = max(np.max(np.abs(out["L"] - lim[0])), np.max(np.abs(out["R"] - lim[1])), np.max(np.abs(out["g"] - g)))
    assert e < 1e-12, "limiter F=%d err=%g" % (F, e)
    off = m.stream_clip(L, R, F, 0, 0, 1, thr=0.5, limiter=False, gx=gx)
    assert np.max(np.abs(off["L"] - m.delay(off["yL"], m.CL_LOOK))) == 0.0, "limiter off must be a plain delay"
print("limiter: streaming == offline definition; Off == plain 16-sample delay")

# TP Safe: true peak of the output never above the threshold (every channel mode), signals 6 dB over the threshold
worst = -99.0
for name, x in m.tp_signals(44100).items():
    x = x[:6000] * thr
    for mode, link in ((0, 1), (0, 0), (1, 0), (2, 0)):
        for F, ci in ((1, 0), (4, 3), (8, 4)):
            o = m.stream_clip(x, 0.7 * x, F, ci, mode, link, thr=thr, limiter=True, gx=gx)
            for ch in ("L", "R"):
                worst = max(worst, m.tp_over_db(o[ch][300:], 44100, ceiling=thr))
assert worst <= 0.01, "true-peak overshoot over the threshold %.4f dB" % worst
print("TP Safe: worst true-peak overshoot over the threshold %.4f dB" % worst)

# transitions: Clip Off -> On -> Off and Oversampling 4x -> 8x while On, on a signal below and above the threshold
sr = 44100.0
nn = 12000
tt = np.arange(nn)
for amp in (0.3, 1.2):
    x = amp * np.sin(2 * np.pi * 440 * tt / sr)
    y = 0.8 * amp * np.sin(2 * np.pi * 330 * tt / sr + 1)
    def sched(k):
        return dict(on=1 if 2000 <= k < 8000 else 0, os=2 if k < 5000 else 3, curve=0, mode=0, link=1,
                    delta=0, tp=1, thr=thr)
    o = m.stream_clip(x, y, sched=sched, sr=sr, gx=gx)
    d79 = (m.delay(x, 79), m.delay(y, 79))
    idle = o["run"] < 0.5
    assert idle[:2000].all() and idle[-1000:].all(), "clipper must be idle outside the fades"
    for k, ch in enumerate("LR"):
        assert np.array_equal(o[ch][idle], d79[k][idle]), "Off must be the dry signal delayed by clLat, bit-exact"
        step = np.abs(np.diff(o[ch]))
        lim_step = np.abs(np.diff(d79[k])).max() + 0.02
        assert step.max() <= lim_step, "amp %g ch %s: step %.4f > dry max step + margin %.4f at sample %d" % (
            amp, ch, step.max(), lim_step, int(step.argmax()))
print("transitions Off -> On -> Off and 4x -> 8x: dry bit-exact while Off, no jump beyond the dry signal's own step")
