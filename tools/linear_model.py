"""linear_model.py -- offline numpy model of the planned linear-phase crossover (pfft~ STFT mask).

What: models Max `pfft~ <sub> N 4` with fftin~ / fftout~ (Hann analysis, Hann synthesis, overlap-add scaled to unity,
      I/O delay N - hop), a real zero-phase raised-cosine (log frequency) bin mask for the low band and
      high = delayed input - low.
Why:  lets the user pick the FFT size from pre-ringing / latency numbers before the device is built.
      NOT imported by run_tests.py (numpy only here).
Phase 9 model, 2026-11-24.
"""
import numpy as np

OVERLAP = 4


def hop_of(n):
    """Hop size in samples for FFT size n (overlap 4)."""
    return n // OVERLAP


def hann(n):
    """Periodic Hann window (sums to a constant at overlap 4)."""
    return 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(n) / n)


def mask_edges(fc, w_oct, n, sr):
    """(f1, f2, widened): transition edges in Hz; widened to 3 bins centred (log-centre) on fc if narrower."""
    f1, f2 = fc / 2 ** (w_oct / 2), fc * 2 ** (w_oct / 2)
    b = sr / n
    widened = False
    if f2 - f1 < 3 * b:
        f1 = (-3 * b + np.sqrt(9 * b * b + 4 * fc * fc)) / 2
        f2 = f1 + 3 * b
        widened = True
    return f1, f2, widened


def make_mask(fc, w_oct, n, sr):
    """Real low-pass mask on the n/2+1 rfft bins: 1 below f1, 0 above f2, raised cosine in log2(f) between."""
    f = np.arange(n // 2 + 1) * sr / n
    f1, f2, _ = mask_edges(fc, w_oct, n, sr)
    m = np.zeros_like(f)
    m[f <= f1] = 1.0
    mid = (f > f1) & (f < f2)
    t = (np.log2(f[mid]) - np.log2(f1)) / (np.log2(f2) - np.log2(f1))
    m[mid] = 0.5 * (1 + np.cos(np.pi * t))
    return m


def stft_filter(x, n, mask, phase=0):
    """Hann/Hann STFT, overlap 4, multiply bins by mask (None = identity), overlap-add / 1.5. Frames start at
    multiples of hop (absolute time), no latency applied. Returns array of len(x)."""
    hop = hop_of(n)
    w = hann(n)
    pad = n
    L = len(x) + 2 * pad
    L += (-L) % hop
    xp = np.zeros(L); xp[pad + phase:pad + phase + len(x)] = x[:len(x) - phase] if phase else x
    y = np.zeros(L)
    for s in range(0, L - n + 1, hop):
        X = np.fft.rfft(xp[s:s + n] * w)
        if mask is not None:
            X = X * mask
        y[s:s + n] += np.fft.irfft(X, n) * w
    y /= 1.5
    y = y[pad:pad + len(x)]
    return y


def split(x, n, fc, sr, w_oct=1 / 3):
    """(low, high, D): bands on the delayed timeline (D = n - hop samples, pfft~ I/O delay). Output length len(x)."""
    d = n - hop_of(n)
    xe = np.concatenate([x, np.zeros(d)])
    low = stft_filter(xe, n, make_mask(fc, w_oct, n, sr))
    dly = np.concatenate([np.zeros(d), x])
    return low, dly - low, d


def process(x, n, fc, sr, w_oct=1 / 3, k_lo=1.0, k_hi=1.0):
    """y = kLo * low + kHi * high (delayed by D); returns (y, low, high, D), all len(x)+D."""
    lo_e, hi, d = split(x, n, fc, sr, w_oct)
    # low computed on x padded by d zeros; place on the delayed timeline: shift lo by d (stft itself is zero latency)
    lo = np.concatenate([np.zeros(d), lo_e[:len(x)]])
    hi = np.concatenate([np.zeros(d), x]) - lo
    return k_lo * lo + k_hi * hi, lo, hi, d


def latency(n):
    """Measure D with a unit impulse through the identity path (mask None): peak index of the delayed output."""
    d = n - hop_of(n)
    x = np.zeros(4 * n); x[n] = 1.0
    ident = stft_filter(x, n, None)
    # identity path through the device = windowed OLA (exactly the input) delayed by the pfft~ I/O delay
    y = np.concatenate([np.zeros(d), ident])
    return int(np.argmax(np.abs(y))) - n
