#!/usr/bin/env python3
"""
xover_model.py -- stdlib-only Python port of the Lo / Hi split crossover in gen/ducker.genexpr

What: ports the Linkwitz-Riley crossover (RBJ biquads, TDF2 state update, stage cascade, LR2
      polarity, 20 ms unsplit -> split crossfade) so its response can be computed offline.
Why:  proves the crossover sum is flat (allpass) and feeds the Quarto phase test notebook
      (test/phase/xover_phase.qmd); tools/run_tests.py runs the flatness check.
Phases: Phase 8 phase test, 2026-11-24. Only Duck Ch 0 (Mid+Side), one channel; Mix was removed in Phase 8b.
"""

import cmath
import math
import sys

Q_A = (0.5, 0.7071067811865476, 0.5411961001461969)      # gen 175: dkQa per slope index
Q_B = (0.7071067811865476, 0.7071067811865476, 1.3065629648763766)   # gen 176: dkQb per slope index


def _stage(fc, sr, q):
    """One RBJ stage -> (lp (b0,b1,b2), hp (b0,b1,b2), (a1,a2)); gen lines 177-185 / 187-195."""
    w0 = 6.283185307179586 * fc / sr
    cs, sn = math.cos(w0), math.sin(w0)
    al = sn / (2 * q)
    a0 = 1 + al
    lb0 = (1 - cs) * 0.5 / a0
    lb1 = (1 - cs) / a0
    hb0 = (1 + cs) * 0.5 / a0
    hb1 = -(1 + cs) / a0
    return (lb0, lb1, lb0), (hb0, hb1, hb0), (-2 * cs / a0, (1 - al) / a0)


def coeffs(fc, sr, slope):
    """Per-active-stage list of dicts {lp, hp, a} in cascade order (gen 1 A, 2 B, 3 A, 4 B), plus polarity.

    Active stages: 12 dB = 1, 24 dB = 2, 48 dB = 4 (dkEn2 / dkEn3, gen lines 197-201). fc clamped 40..500 (gen 174).
    Returns (stages, pol); pol = -1 for LR2 (gen dkPol, line ~238).
    """
    fc = min(max(fc, 40.0), 500.0)
    a = _stage(fc, sr, Q_A[slope])
    b = _stage(fc, sr, Q_B[slope])
    order = [a, b, a, b][:(1, 2, 4)[slope]]
    stages = [{"lp": s[0], "hp": s[1], "a": s[2]} for s in order]
    return stages, (-1 if slope == 0 else 1)


def _h(b, a, f, sr):
    """Biquad frequency response H(e^jw) for numerator b, denominator (1, a1, a2)."""
    z = cmath.exp(-1j * 2 * math.pi * f / sr)
    return (b[0] + b[1] * z + b[2] * z * z) / (1 + a[0] * z + a[1] * z * z)


def response(f, fc, sr, slope):
    """Complex (LP, HP incl. polarity, LP+HP sum) response at f Hz."""
    stages, pol = coeffs(fc, sr, slope)
    lp = hp = 1 + 0j
    for s in stages:
        lp *= _h(s["lp"], s["a"], f, sr)
        hp *= _h(s["hp"], s["a"], f, sr)
    hp *= pol
    return lp, hp, lp + hp


def _tdf2(x, b, a, st):
    """One TDF2 step, same order as gen: y = b0 x + z1; z1 = b1 x - a1 y + z2; z2 = b2 x - a2 y."""
    y = b[0] * x + st[0]
    st[0] = b[1] * x - a[0] * y + st[1]
    st[1] = b[2] * x - a[1] * y
    return y


def _bands(x, fc, sr, slope):
    """Per-sample (lo, hi) band samples (hi incl. polarity) for input list x."""
    stages, pol = coeffs(fc, sr, slope)
    slo = [[0.0, 0.0] for _ in stages]
    shi = [[0.0, 0.0] for _ in stages]
    out = []
    for v in x:
        lo = hi = v
        for i, s in enumerate(stages):
            lo = _tdf2(lo, s["lp"], s["a"], slo[i])
            hi = _tdf2(hi, s["hp"], s["a"], shi[i])
        out.append((lo, hi * pol))
    return out


def process(x, fc, sr, slope, k_lo=1.0, k_hi=1.0):
    """Split output sL = lo * kLo + hi * kHi (gen: lL = loL * kLo, hL = hiL * kHi, sL = lL + hL)."""
    return [lo * k_lo + hi * k_hi for lo, hi in _bands(x, fc, sr, slope)]


def process_switch(x, fc, sr, slope, switch_at):
    """Crossfade model: unsplit (= x, kLo = 1) -> split, dkXf ramps 0 -> 1 in 20 ms starting at sample switch_at (gen dkXf)."""
    step = 1 / (0.02 * sr)
    xf = 0.0
    out = []
    for n, (v, (lo, hi)) in enumerate(zip(x, _bands(x, fc, sr, slope))):
        xt = 1.0 if n >= switch_at else 0.0
        xf = min(max(xf + min(max(xt - xf, -step), step), 0.0), 1.0)
        s = lo + hi
        out.append(v if xf == 0 else v + xf * (s - v))
    return out


def sum_deviation_db(fc, sr, slope, n=400):
    """Max |20 log10 |LP+HP|| over n log-spaced frequencies 20 Hz .. min(20 kHz, 0.45 sr)."""
    top = min(20000.0, 0.45 * sr)
    worst = 0.0
    for i in range(n):
        f = 20.0 * (top / 20.0) ** (i / (n - 1))
        worst = max(worst, abs(20 * math.log10(abs(response(f, fc, sr, slope)[2]))))
    return worst


def main():
    """Print the flatness table; return 1 if any value is >= 0.01 dB."""
    bad = 0
    print("sum_deviation_db (max |LP+HP| deviation in dB, 20 Hz .. min(20k, 0.45 sr))")
    print("%6s %7s %8s %8s %8s" % ("fc", "sr", "12 dB", "24 dB", "48 dB"))
    for fc in (40, 160, 500):
        for sr in (44100, 48000, 96000):
            v = [sum_deviation_db(fc, sr, s) for s in (0, 1, 2)]
            bad += sum(1 for d in v if d >= 0.01)
            print("%6d %7d %8.5f %8.5f %8.5f" % (fc, sr, *v))
    print("RESULT: %s" % ("OK" if not bad else "FAILED, %d values >= 0.01 dB" % bad))
    return 1 if bad else 0


if __name__ == "__main__":
    sys.exit(main())
