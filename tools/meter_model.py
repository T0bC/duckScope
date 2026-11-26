#!/usr/bin/env python3
"""
meter_model.py -- reference check of the K-weighting used by gen/meter.genexpr.

Why: the level meter shows short-term LUFS. Its two K-weighting biquads (ITU-R BS.1770: high shelf, then
high-pass) are computed in gen~ from the analog prototype for any samplerate. This script implements the SAME
formulas and asserts them against the published 48 kHz coefficients, then checks that a 997 Hz 0 dBFS sine in
one channel measures about -3.01 LUFS. Run: python3 tools/meter_model.py (stdlib only).
"""
import math

def stage1(fs):
    """High shelf (head model): returns (b, a) with a[0] = 1."""
    f0, g, q = 1681.974450955533, 3.999843853973347, 0.7071752369554196
    k = math.tan(math.pi * f0 / fs)
    vh = 10 ** (g / 20)
    vb = vh ** 0.4996667741545416
    a0 = 1 + k / q + k * k
    b = [(vh + vb * k / q + k * k) / a0, 2 * (k * k - vh) / a0, (vh - vb * k / q + k * k) / a0]
    a = [1.0, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0]
    return b, a

def stage2(fs):
    """RLB high-pass: returns (b, a) with a[0] = 1."""
    f0, q = 38.13547087602444, 0.5003270373238773
    k = math.tan(math.pi * f0 / fs)
    a0 = 1 + k / q + k * k
    return [1.0, -2.0, 1.0], [1.0, 2 * (k * k - 1) / a0, (1 - k / q + k * k) / a0]

def biquad(x, b, a):
    """Transposed direct form II, like the gen~ code."""
    z1 = z2 = 0.0
    out = []
    for v in x:
        y = b[0] * v + z1
        z1 = b[1] * v - a[1] * y + z2
        z2 = b[2] * v - a[2] * y
        out.append(y)
    return out

def main():
    b1, a1 = stage1(48000)
    b2, a2 = stage2(48000)
    ref = [([1.53512485958697, -2.69169618940638, 1.19839281085285], b1),
           ([-1.69065929318241, 0.73248077421585], a1[1:]),
           ([1, -2, 1], b2),
           ([-1.99004745483398, 0.99007225036621], a2[1:])]
    for r, m in ref:
        for x, y in zip(r, m):
            assert abs(x - y) < 1e-6, (r, m)
    print("48 kHz coefficients match BS.1770 (tol 1e-6)")
    for fs in (44100, 48000, 96000):
        b1, a1 = stage1(fs); b2, a2 = stage2(fs)
        n = 3 * fs
        x = [math.sin(2 * math.pi * 997 * i / fs) for i in range(n)]
        z = biquad(biquad(x, b1, a1), b2, a2)
        p = sum(v * v for v in z) / n          # other channel silent
        lufs = -0.691 + 10 * math.log10(p)
        print("fs %d: 997 Hz 0 dBFS, one channel: %.3f LUFS" % (fs, lufs))
        if fs == 48000:
            assert abs(lufs - (-3.01)) < 0.05, lufs
    print("OK")

if __name__ == "__main__":
    main()
