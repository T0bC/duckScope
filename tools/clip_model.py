"""clip_model.py -- offline numpy/scipy model of an oversampled clipper (linear-phase halfband cascade + ADAA).

What: signal chain x -> upsample by F (cascade of 2x linear-phase halfband FIR stages) -> static curve with optional
      antiderivative antialiasing (ADAA order 1 / 2) -> downsample (mirror cascade). Contains the halfband design
      (Kaiser window and Remez), exact latency planning (integer base-rate samples), five curves with closed-form first
      and second antiderivatives, the direct and the residual path, stereo link modes, an ITU-R BS.1770-4 style
      true-peak meter, two safety stages (base-rate clamp, look-ahead true-peak limiter) and the metrics
      (alias floor, transparency, droop, true-peak overshoot, multiplies per sample).
Why:  lets the user choose oversampling factors, stopband target, ADAA order and path from numbers before the real-time
      code (gen~) is written. NOT imported by run_tests.py (numpy / scipy only).

Also: the generator for gen/clip_coefs.genexpr (python tools/clip_model.py --emit gen/clip_coefs.genexpr) and a
sample-by-sample streaming reference (stream_clip) that mirrors gen/clipper.genexpr 1:1 (checked by
test/clip_stream_check.py).

References: Parker, Zavalishin, Le Bivic, "Reducing the Aliasing of Nonlinear Waveshaping Using Continuous-Time
Convolution", DAFx-16 (ADAA order 1, eq. 9); Bilbao, Esqueda, Parker, Valimaki, "Antiderivative Antialiasing for
Memoryless Nonlinearities", IEEE Signal Processing Letters 24(7), 2017 (divided differences of the second
antiderivative); ITU-R BS.1770-4 Annex 2 (true-peak measurement by oversampling).
"""
import math
import numpy as np
import scipy.signal as sg
from scipy.special import spence

FP_REF = 20000.0 / 44100.0        # passband edge relative to the base rate; one normalized design for all rates
ADAA_DELAY = {0: 0.0, 1: 0.5, 2: 1.0}   # group delay of the ADAA kernel in oversampled-rate samples
FACTORS = (1, 2, 4, 8, 16)


# ----------------------------------------------------------------------------------------------------------------
# halfband design
# ----------------------------------------------------------------------------------------------------------------
def stage_edge(j):
    """Passband edge of stage j (1 = base <-> 2x) relative to that stage's high sample rate."""
    return FP_REF / 2 ** j


def stop_atten_db(h, fp):
    """Worst stopband attenuation (dB, positive) of halfband h above the mirrored edge 0.5 - fp (rates = stage rate)."""
    w = np.linspace(0.5 - fp, 0.5, 4096) * 2 * np.pi
    _, H = sg.freqz(h, 1, worN=w)
    return -20 * np.log10(np.max(np.abs(H)) + 1e-30)


def pass_ripple_db(h, fp):
    """Peak-to-peak passband ripple (dB) of h on [0, fp] (stage rate)."""
    w = np.linspace(0, fp, 2048) * 2 * np.pi
    _, H = sg.freqz(h, 1, worN=w)
    g = 20 * np.log10(np.abs(H))
    return float(g.max() - g.min())


def halfband_kaiser(N, beta):
    """Kaiser-windowed halfband of odd length N = 4k + 3: 0.5 sinc(n/2) * window, even offsets exactly zero, sum 1."""
    n = np.arange(N) - (N - 1) / 2
    h = 0.5 * np.sinc(n / 2) * np.kaiser(N, beta)
    c = (N - 1) // 2
    h[c] = 0.5
    ev = (n.astype(int) % 2 == 0)
    ev[c] = False
    h[ev] = 0.0
    return h


def halfband_remez(N, fp):
    """Equiripple (Remez) lowpass with edges fp and 0.5 - fp, equal weights, then forced to exact halfband form."""
    h = sg.remez(N, [0, fp, 0.5 - fp, 0.5], [1, 0], fs=1.0, maxiter=300, grid_density=64)
    n = np.arange(N) - (N - 1) // 2
    h = 0.5 * (h + h[::-1])
    h[(n % 2 == 0) & (n != 0)] = 0.0
    h[(N - 1) // 2] = 0.5
    return h


def min_halfband(fp, target_db, method="kaiser"):
    """Shortest halfband (length 4k + 3) of the given method whose stopband attenuation reaches target_db."""
    for N in range(3, 600, 4):
        if method == "kaiser":
            best, hb = -1, None
            for beta in np.arange(3.0, 16.01, 0.25):
                h = halfband_kaiser(N, beta)
                a = stop_atten_db(h, fp)
                if a > best:
                    best, hb = a, h
            if best >= target_db:
                return hb
        else:
            try:
                h = halfband_remez(N, fp)
            except Exception:
                continue
            if stop_atten_db(h, fp) >= target_db:
                return h
    raise RuntimeError("no halfband found")


_DESIGNS = {}


def design(target_db=90, method="kaiser", stages=4):
    """List of halfband impulse responses [stage 1 (longest), 2, ...]; edges follow stage_edge(j). Cached."""
    key = (target_db, method, stages)
    if key not in _DESIGNS:
        _DESIGNS[key] = [min_halfband(stage_edge(j), target_db, method) for j in range(1, stages + 1)]
    return _DESIGNS[key]


# ----------------------------------------------------------------------------------------------------------------
# up / down cascade
# ----------------------------------------------------------------------------------------------------------------
def up2(x, h):
    """Zero-stuff by 2 and filter with 2h (unity passband gain). Causal: delay (len(h)-1)/2 output samples."""
    y = np.zeros(2 * len(x))
    y[::2] = x
    return 2.0 * sg.oaconvolve(y, h)[:2 * len(x)]


def down2(x, h):
    """Filter with h and keep every second sample. Causal: delay (len(h)-1)/2 input samples."""
    return sg.oaconvolve(x, h)[:len(x)][::2]


def nstages(F):
    """Number of 2x stages for factor F (1, 2, 4, 8, 16)."""
    return int(round(math.log2(F)))


def upsample(x, F, hs):
    """Cascade of up2 stages 1..log2(F)."""
    for j in range(nstages(F)):
        x = up2(x, hs[j])
    return x


def downsample(x, F, hs):
    """Mirror cascade (highest stage first) back to the base rate."""
    for j in reversed(range(nstages(F))):
        x = down2(x, hs[j])
    return x


def delay(x, n):
    """Delay by n >= 0 whole samples (zero fill), same length."""
    if n <= 0:
        return x.copy()
    return np.concatenate([np.zeros(n), x[:-n]])


# ----------------------------------------------------------------------------------------------------------------
# latency planning
# ----------------------------------------------------------------------------------------------------------------
def latency(hs, F, order):
    """Delay bookkeeping for factor F and ADAA order. T = filter + ADAA delay in F-rate samples; Lb = base samples
    after rounding up; pad = whole F-rate samples inserted before the down cascade; mis = remaining misalignment in
    base samples (non-zero only when the ADAA half sample cannot be padded away)."""
    m = nstages(F)
    Tf = sum((len(hs[j - 1]) - 1) * F / 2 ** j for j in range(1, m + 1))
    T = Tf + ADAA_DELAY[order]
    Lb = int(math.ceil(T / F - 1e-9))
    pad = Lb * F - T
    pad_int = int(math.floor(pad + 1e-9))
    return dict(T=T, Lb=Lb, pad=pad_int, mis=(pad - pad_int) / F)


def device_latency(hs, max_factor, order):
    """Constant device latency L_c (base samples): the largest factor's delay; smaller factors are padded up to it."""
    return max(latency(hs, F, order)["Lb"] for F in FACTORS if F <= max_factor)


# ----------------------------------------------------------------------------------------------------------------
# curves with antiderivatives
# ----------------------------------------------------------------------------------------------------------------
class Curve:
    """Odd static curve f with closed-form F1 = int f (even) and F2 = int F1 (odd), F1(0) = F2(0) = 0.
    xlin = |x| below which f(x) = x exactly (0 if never)."""

    def __init__(self, name, f, F1, F2, xlin):
        self.name, self.f, self.F1, self.F2, self.xlin = name, f, F1, F2, xlin


def piecewise_curve(name, breaks, polys, xlin):
    """Curve from odd polynomial pieces on x >= 0: piece i covers [breaks[i-1], breaks[i]) (breaks[-1] = inf).
    F1 / F2 are built by exact polynomial integration with continuity constants (works on |x|, parity restored)."""
    P = np.polynomial.Polynomial
    starts = [0.0] + list(breaks)
    I1s, I2s = [], []
    c1 = c2 = 0.0
    for i, p in enumerate(polys):
        s = starts[i]
        a1 = p.integ()
        a1 = a1 - a1(s) + c1
        a2 = a1.integ()
        a2 = a2 - a2(s) + c2
        I1s.append(a1)
        I2s.append(a2)
        if i < len(breaks):
            c1, c2 = a1(breaks[i]), a2(breaks[i])

    def pick(x, polylist):
        ax = np.abs(x)
        idx = np.searchsorted(breaks, ax, side="right")
        out = np.empty_like(ax)
        for i, p in enumerate(polylist):
            m = idx == i
            if m.any():
                out[m] = p(ax[m])
        return out

    def f(x):
        return np.sign(x) * pick(x, polys)

    def F1(x):
        return pick(x, I1s)

    def F2(x):
        return np.sign(x) * pick(x, I2s)

    cv = Curve(name, f, F1, F2, xlin)
    cv.pieces = dict(breaks=list(breaks), f=list(polys), F1=I1s, F2=I2s)   # kept for the GenExpr generator
    return cv


def make_curves(k=0.2):
    """The five curves, threshold 1. k = soft-knee half width (linear below 1 - k, bounded by 1 above 1 + k)."""
    P = np.polynomial.Polynomial
    one = P([1.0])
    hard = piecewise_curve("Hard", [1.0], [P([0, 1.0]), one], 1.0)
    knee = P([0, 1.0]) - (P([-(1 - k), 1.0]) ** 2) / (4 * k)
    soft = piecewise_curve("Soft Knee", [1 - k, 1 + k], [P([0, 1.0]), knee, one], 1 - k)
    cubic = piecewise_curve("Cubic", [1.0], [P([0, 1.5, 0, -0.5]), one], 0.0)
    quintic = piecewise_curve("Quintic", [1.0], [P([0, 15 / 8, 0, -10 / 8, 0, 3 / 8]), one], 0.0)

    def F1t(x):
        a = np.abs(x)
        return a + np.log1p(np.exp(-2 * a)) - math.log(2)

    def F2t(x):
        a = np.abs(x)
        li2 = spence(1 + np.exp(-2 * a))      # Li2(-e^{-2a}) = spence(1 + e^{-2a})
        return np.sign(x) * (a * a / 2 - a * math.log(2) + 0.5 * (li2 + math.pi ** 2 / 12))

    tanh = Curve("Tanh", np.tanh, F1t, F2t, 0.0)
    return [hard, soft, cubic, quintic, tanh]


def curve_by_name(name, k=0.2):
    """Lookup in make_curves."""
    return {c.name: c for c in make_curves(k)}[name]


# ----------------------------------------------------------------------------------------------------------------
# ADAA kernels
# ----------------------------------------------------------------------------------------------------------------
def adaa1(c, x, eps=1e-5):
    """ADAA order 1 (Parker eq. 9): (F1(x0) - F1(x1)) / (x0 - x1); midpoint fallback f((x0+x1)/2) when |dx| < eps.
    eps: cancellation error in float64 ~ 1e-16 |F1| / eps, midpoint error ~ eps^2 f'' / 24; eps = 1e-5 keeps both
    below 1e-10. Delay 0.5 sample, linear part (x0 + x1) / 2."""
    x1 = delay(x, 1)
    d = x - x1
    small = np.abs(d) < eps
    ds = np.where(small, 1.0, d)
    return np.where(small, c.f(0.5 * (x + x1)), (c.F1(x) - c.F1(x1)) / ds)


def adaa2(c, x, eps=1e-3):
    """ADAA order 2: x piecewise linear, triangular kernel (width 2 samples) centred on x1 = x[n-1].
    With d = x0 - x1, e = x1 - x2, D_a = (F2(x0) - F2(x1)) / d, D_b = (F2(x1) - F2(x2)) / e:
        y = (D_a - F1(x1)) / d + (F1(x1) - D_b) / e
    (the two segment integrals int (1-s) f(x1 + s d) ds and int s f(x2 + s e) ds by parts). Fallback per segment when
    |d| or |e| < eps: f(x1 + d/3) / 2 and f(x2 + 2e/3) / 2 (weight centroids). Delay 1 sample, linear part
    (x0 + 4 x1 + x2) / 6. eps = 1e-3 because the cancellation grows like 1e-16 |F2| / eps^2."""
    x1, x2 = delay(x, 1), delay(x, 2)
    d, e = x - x1, x1 - x2
    sd, se = np.abs(d) < eps, np.abs(e) < eps
    dd, ee = np.where(sd, 1.0, d), np.where(se, 1.0, e)
    f1 = c.F1(x1)
    a = np.where(sd, 0.5 * c.f(x1 + d / 3), ((c.F2(x) - c.F2(x1)) / dd - f1) / dd)
    b = np.where(se, 0.5 * c.f(x2 + 2 * e / 3), (f1 - (c.F2(x1) - c.F2(x2)) / ee) / ee)
    return a + b


def adaa(c, x, order, eps=None):
    """Curve applied with ADAA order 0 (plain), 1 or 2."""
    if order == 0:
        return c.f(x)
    if order == 1:
        return adaa1(c, x) if eps is None else adaa1(c, x, eps)
    return adaa2(c, x) if eps is None else adaa2(c, x, eps)


def lin_kernel(x, order):
    """The ADAA kernel applied to the identity (the linear part): x, (x0+x1)/2 or (x0+4x1+x2)/6."""
    if order == 0:
        return x.copy()
    if order == 1:
        return 0.5 * (x + delay(x, 1))
    return (x + 4 * delay(x, 1) + delay(x, 2)) / 6.0


def lin_mask(x, order, xlin):
    """True where every sample the kernel looks at is inside the curve's exactly linear region (residual set to 0)."""
    if xlin <= 0:
        return np.zeros(len(x), bool)
    m = np.abs(x)
    for k in range(1, order + 1):
        m = np.maximum(m, np.abs(delay(x, k)))
    return m <= xlin


# ----------------------------------------------------------------------------------------------------------------
# nonlinear stages (channel modes) on lists of oversampled channels
# ----------------------------------------------------------------------------------------------------------------
def _one(c, u, order):
    """(clipped, linear part, mask) for one channel."""
    return adaa(c, u, order), lin_kernel(u, order), lin_mask(u, order, c.xlin)


def nl_unlinked(c, order):
    """L / R unlinked: each channel through the curve."""
    return lambda U: [_one(c, u, order) for u in U]


def nl_linked(c, order):
    """L / R linked: gain g = f_adaa(m) / lin(m) from m = max(|L|, |R|) applied to both channels (keeps the stereo
    image; one curve evaluation per sample pair). Below threshold g = 1 exactly."""
    def run(U):
        m = np.maximum(np.abs(U[0]), np.abs(U[1]))
        ym, lm = adaa(c, m, order), lin_kernel(m, order)
        g = np.where(lm > 1e-12, ym / np.where(lm > 1e-12, lm, 1.0), 1.0)
        mask = lin_mask(m, order, c.xlin)
        return [(g * lin_kernel(u, order), lin_kernel(u, order), mask) for u in U]
    return run


def nl_ms(c, order):
    """M/S: M = (L+R)/2 and S = (L-R)/2 clipped separately, then L = M + S, R = M - S."""
    def run(U):
        M, S = 0.5 * (U[0] + U[1]), 0.5 * (U[0] - U[1])
        ym, lm, km = _one(c, M, order)
        ys, ls, ks = _one(c, S, order)
        out = []
        for sgn in (1.0, -1.0):
            yc = ym + sgn * ys
            # residual per channel is (ym - lm) +/- (ys - ls); gate each term with its own mask
            lin = lm + sgn * ls
            msk = km & ks
            out.append((yc, lin, msk))
        return out
    return run


def run_chain(chs, F, nl, hs, order, Lc, path="residual"):
    """Full chain for a list of base-rate channels. Output delay is exactly Lc base samples (except the ADAA half
    sample misalignment `mis`). path 'direct': D(f_adaa(Ux)); 'residual': x[n-Lc] + D(f_adaa(Ux) - lin(Ux))."""
    lat = latency(hs, F, order)
    U = [upsample(c, F, hs) for c in chs]
    Z = nl(U)
    out = []
    for ch, (yc, lin, msk) in zip(chs, Z):
        z = yc if path == "direct" else np.where(msk, 0.0, yc - lin)
        d = downsample(delay(z, lat["pad"]), F, hs)
        d = delay(d, Lc - lat["Lb"])
        if path == "residual":
            d = d + delay(ch, Lc)
        out.append(d)
    return out


def run_mono(x, F, c, order, hs, Lc, path="residual"):
    """Mono convenience wrapper of run_chain."""
    return run_chain([x], F, nl_unlinked(c, order), hs, order, Lc, path)[0]


def linear_response(hs, F, order, fs, f):
    """Small-signal complex-magnitude response (linear part: halfband cascade up+down and the ADAA kernel) at f Hz."""
    H = np.ones(len(f), complex)
    for j in range(1, nstages(F) + 1):
        w = 2 * np.pi * f / (fs * 2 ** j)
        _, h = sg.freqz(hs[j - 1], 1, worN=w)
        H *= h * h
    w = 2 * np.pi * f / (fs * F)
    if order == 1:
        H *= 0.5 * (1 + np.exp(-1j * w))
    elif order == 2:
        H *= (1 + 4 * np.exp(-1j * w) + np.exp(-2j * w)) / 6
    return H


# ----------------------------------------------------------------------------------------------------------------
# true-peak meter and safety stages
# ----------------------------------------------------------------------------------------------------------------
def tp_filter(factor):
    """48-tap Kaiser-windowed sinc interpolator, own design in the spirit of BS.1770-4 Annex 2 (the standard's table
    is not reproduced): lowpass at the base Nyquist, unity DC gain per polyphase branch; reads
    within 0.07 dB up to 0.35 fs."""
    n = np.arange(48) - 23.5
    h = np.sinc(n / factor) * np.kaiser(48, 4.0)
    return h * (factor / h.sum())


def tp_factor(fs):
    """4x below 96 kHz, 2x from 96 kHz (BS.1770-4)."""
    return 4 if fs < 96000 else 2


def oversampled(x, fs):
    """x interpolated by the meter filter (length = len(x) * factor)."""
    f = tp_factor(fs)
    y = np.zeros(len(x) * f)
    y[::f] = x
    return sg.oaconvolve(y, tp_filter(f))[:len(y)]


def true_peak(x, fs):
    """Largest absolute value of the oversampled signal (ignores the filter start-up region)."""
    y = oversampled(x, fs)
    return float(np.max(np.abs(y[100:-100])))


def tp_over_db(x, fs, ceiling=1.0):
    """True-peak overshoot over the ceiling in dB (positive = above)."""
    return 20 * math.log10(true_peak(x, fs) / ceiling + 1e-30)


def safety_clamp(x, ceiling=1.0):
    """Safety stage (ii): hard clamp at the ceiling at the base rate."""
    return np.clip(x, -ceiling, ceiling)


def tp_limiter(x, fs, ceiling=1.0, look=16):
    """Safety stage (iii) sketch: look-ahead true-peak limiter. Gain r = min(1, ceiling / true-peak envelope) per base
    sample, minimum over a window of 2*look-1 samples, then smoothed by a moving average of `look` samples (never
    larger than r). Offline: the gain is centred on the signal; a real-time version delays the audio by ~look samples."""
    from scipy.ndimage import minimum_filter1d, uniform_filter1d
    f = tp_factor(fs)
    env = np.max(np.abs(oversampled(x, fs)).reshape(-1, f), axis=1)
    r = np.minimum(1.0, ceiling / np.maximum(env, 1e-12))
    g = uniform_filter1d(minimum_filter1d(r, 2 * look - 1), look)
    return x * g


# ----------------------------------------------------------------------------------------------------------------
# test signals
# ----------------------------------------------------------------------------------------------------------------
def db2a(db):
    """dB to linear amplitude."""
    return 10 ** (db / 20.0)


def nearest_prime(n):
    """Nearest prime to n (used for coherent test-sine bins)."""
    def isp(k):
        return k > 1 and all(k % d for d in range(2, int(k ** 0.5) + 1))
    for d in range(0, n):
        if isp(n + d):
            return n + d
        if isp(n - d):
            return n - d


def coherent_sine(fs, f0, N, warm, amp):
    """(signal of N + warm samples, bin k): sine with exactly k cycles per N samples, k prime near f0 N / fs."""
    k = nearest_prime(int(round(f0 * N / fs)))
    n = np.arange(N + warm)
    return amp * np.sin(2 * np.pi * k * n / N + 0.3), k


def log_sweep(fs, dur, amp, f0=20.0, f1=20000.0):
    """Logarithmic sine sweep f0 -> f1 over dur seconds."""
    t = np.arange(int(dur * fs)) / fs
    L = math.log(f1 / f0)
    return amp * np.sin(2 * np.pi * f0 * dur / L * (np.exp(t / dur * L) - 1))


def hat_on_sine(fs, peak=1.0, dur=0.6, seed=7):
    """High-passed noise bursts with exponential decay (hi-hat) over a 110 Hz sine; normalised to the given peak."""
    rng = np.random.default_rng(seed)
    n = int(dur * fs)
    t = np.arange(n) / fs
    env = np.zeros(n)
    for t0 in (0.02, 0.17, 0.32, 0.47):
        m = t >= t0
        env[m] = np.maximum(env[m], np.exp(-(t[m] - t0) / 0.03))
    sos = sg.butter(4, 6000, "hp", fs=fs, output="sos")
    hat = sg.sosfilt(sos, rng.standard_normal(n)) * env
    hat *= 0.5 / np.max(np.abs(hat))
    y = hat + 0.6 * np.sin(2 * np.pi * 110 * t)
    return peak * y / np.max(np.abs(y))


def click_on_sine(fs, peak=1.0, dur=0.5):
    """Impulse train (1 sample spike + short exponential tail) over an 80 Hz sine, normalised to the given peak."""
    n = int(dur * fs)
    t = np.arange(n) / fs
    y = 0.5 * np.sin(2 * np.pi * 80 * t)
    for t0 in (0.05, 0.2, 0.35):
        i = int(t0 * fs)
        tail = np.exp(-np.arange(40) / 8.0)
        y[i:i + 40] += 0.8 * tail * np.where(np.arange(40) == 0, 1.5, 0.5)
    return peak * y / np.max(np.abs(y))


def multisine(fs, N=16384, amp=0.15):
    """Five-sine signal (100, 1k, 5k, 10k, 15k Hz), fixed phases, total peak below 1: for transparency checks."""
    n = np.arange(N)
    ph = (0.1, 1.3, 2.2, 0.7, 4.0)
    return sum(amp * np.sin(2 * np.pi * f * n / fs + p) for f, p in zip((100, 1000, 5000, 10000, 15000), ph))


# ----------------------------------------------------------------------------------------------------------------
# metrics
# ----------------------------------------------------------------------------------------------------------------
def alias_db(y, k, N, fs=44100.0, fmax=20000.0):
    """Alias energy relative to the fundamental (dB): power in all bins up to fmax Hz (the audible band) that are not
    in-band harmonics m*k <= N/2. y is N coherent samples; k the (prime) fundamental bin."""
    P = np.abs(np.fft.rfft(y)) ** 2
    P = P[:int(fmax / fs * N) + 1]
    harm = np.zeros(len(P), bool)
    harm[0] = True
    m = np.arange(1, N // 2 // k + 1) * k
    harm[m[m < len(P)]] = True
    return 10 * math.log10(P[~harm].sum() / P[k] + 1e-30)


def sine_alias(F, c, order, hs, Lc, fs, f0, drive_db, path="residual", N=1 << 15, warm=4096):
    """Alias floor (dB) for a coherent sine at drive_db over threshold."""
    x, k = coherent_sine(fs, f0, N, warm, db2a(drive_db))
    y = run_mono(x, F, c, order, hs, Lc, path)
    return alias_db(y[warm:warm + N], k, N, fs)


def transparency_db(F, c, order, hs, Lc, fs, path):
    """Max |out - dry delayed by Lc| for a below-threshold multisine, relative to its peak (dB)."""
    x = multisine(fs)
    y = run_mono(x, F, c, order, hs, Lc, path)
    e = np.abs(y - delay(x, Lc))[Lc + 2000:-2000]
    return 20 * math.log10(e.max() / np.abs(x).max() + 1e-30)


def droop_db(hs, F, order, fs, f=20000.0):
    """Gain of the linear part (filters + ADAA kernel) at f Hz in dB (negative = droop)."""
    return float(20 * np.log10(np.abs(linear_response(hs, F, order, fs, np.array([f])))[0]))


def passband_ripple_db(hs, F, order, fs):
    """Peak-to-peak gain variation of the filter cascade only (no ADAA kernel) over 20 Hz .. 20 kHz (dB)."""
    f = np.linspace(20, min(20000, 0.45 * fs), 2000)
    g = 20 * np.log10(np.abs(linear_response(hs, F, 0, fs, f)))
    return float(g.max() - g.min())


def tp_signals(fs):
    """Dict name -> signal for true-peak tests (drive in dB over a threshold of 1 is part of the name)."""
    n = 1 << 14
    return {
        "sine 10k +6": coherent_sine(fs, 10000, n, 0, db2a(6))[0],
        "sine 1k +12": coherent_sine(fs, 1000, n, 0, db2a(12))[0],
        "sweep +6": log_sweep(fs, 0.3, db2a(6)),
        "hat +6": hat_on_sine(fs, db2a(6)),
        "click +6": click_on_sine(fs, db2a(6)),
    }


def evaluate(hs, Lc, fs, F, c, order, path, sigs=None):
    """All per-configuration metrics: alias floor (worst of 1 / 5 / 10 kHz sines at +6 dB), alias at 5 kHz +12 dB,
    transparency (dB), droop at 20 kHz (dB), worst true-peak overshoot over tp_signals (dB), multiplies."""
    sigs = sigs or tp_signals(fs)
    al = [sine_alias(F, c, order, hs, Lc, fs, f0, 6, path) for f0 in (1000, 5000, 10000)]
    tp = {k: tp_over_db(run_mono(v, F, c, order, hs, Lc, path)[512:-512], fs) for k, v in sigs.items()}
    return dict(alias=max(al), alias_by=al, alias12=sine_alias(F, c, order, hs, Lc, fs, 5000, 12, path),
                trans=transparency_db(F, c, order, hs, Lc, fs, path), droop=droop_db(hs, F, order, fs),
                tp=max(tp.values()), tp_by=tp, mults=mults(hs, F, c.name, order))


def ref_error_db(y, ref):
    """RMS of (y - ref) relative to RMS of ref in dB: distance of a chain output from a high-oversampling reference."""
    return 20 * math.log10(np.sqrt(np.mean((y - ref) ** 2)) / np.sqrt(np.mean(ref ** 2)) + 1e-30)


# cost of one curve evaluation per oversampled sample, in multiply-equivalents (rough: compare/min/max = 0,
# divide = 1, exp / log1p / tanh = 10, reciprocals shared inside the ADAA formulas)
CURVE_COST = {
    0: {"Hard": 0, "Soft Knee": 3, "Cubic": 3, "Quintic": 4, "Tanh": 10},
    1: {"Hard": 2, "Soft Knee": 6, "Cubic": 5, "Quintic": 6, "Tanh": 21},
    2: {"Hard": 8, "Soft Knee": 14, "Cubic": 11, "Quintic": 13, "Tanh": 60},
}


def fir_mults(hs, F):
    """Multiplies per base sample per channel of up + down cascade exploiting halfband zeros and symmetry:
    stage j with N = 4k+3 costs (k+1) per input sample (centre tap is a pass-through), at rate 2^(j-1) fs, twice."""
    tot = 0.0
    for j in range(1, nstages(F) + 1):
        k = (len(hs[j - 1]) - 3) // 4
        tot += 2 * (k + 1) * 2 ** (j - 1)
    return tot


def mults(hs, F, cname, order):
    """Total multiply-equivalents per base sample per channel: halfband cascade + F * curve cost."""
    return fir_mults(hs, F) + F * CURVE_COST[order][cname]


# ----------------------------------------------------------------------------------------------------------------
# GenExpr generator + streaming reference of the real-time clipper (gen/clipper.genexpr)
# ----------------------------------------------------------------------------------------------------------------
CL_STAGES = 3          # halfband stages in use (2x, 4x, 8x)
CL_ORDER = 2           # ADAA order of the piecewise curves (Tanh runs without ADAA)
CL_LOOK = 16           # limiter look-ahead = audio delay of the limiter (base samples)
LIM_W = 24             # limiter: window (samples) of the max-hold of the reduction
LIM_K = 8              # limiter: moving-average length (attack ramp)
CL_DATA = dict(clC=40, clSt=16, clTp=48, clPlan=16)   # sizes of the Data objects the emitted include fills


def clip_hs():
    """The three halfband stages (90 dB Remez design) used by the device."""
    return design(90, "remez")[:CL_STAGES]


def stage_tables(hs):
    """Per stage: nh = k + 1 folded taps, k, c[i] = 2 h[2 i] (i < nh; the even-phase kernel, symmetric: tap i pairs with
    tap 2 nh - 1 - i). A halfband of length N = 4 k + 3 has centre tap 0.5 and non-zero taps only at even indices."""
    out = []
    for h in hs:
        N = len(h)
        k = (N - 3) // 4
        assert N == 4 * k + 3
        for i in range(2 * k + 2):
            assert abs(h[2 * i] - h[N - 1 - 2 * i]) < 1e-15
        assert abs(h[2 * k + 1] - 0.5) < 1e-15
        out.append(dict(nh=k + 1, k=k, c=[2.0 * h[2 * i] for i in range(k + 1)]))
    return out


def clip_plan(hs):
    """(Lc, pad, extra): Lc = constant clipper latency (base samples), pad[nst][ord2] = whole oversampled-rate samples
    inserted before the down cascade, extra[nst][ord2] = base samples of extra delay after it (Lc - Lb). Checks that every
    combination aligns exactly (mis == 0) and that Lc is one number for all factors and both ADAA orders."""
    lat = {}
    for nst in range(CL_STAGES + 1):
        for o in (0, CL_ORDER):
            lat[(nst, o)] = latency(hs, 2 ** nst, o)
            assert abs(lat[(nst, o)]["mis"]) < 1e-12
    lc = max(v["Lb"] for v in lat.values())
    pad = [[lat[(n, o)]["pad"] for o in (0, CL_ORDER)] for n in range(CL_STAGES + 1)]
    extra = [[lc - lat[(n, o)]["Lb"] for o in (0, CL_ORDER)] for n in range(CL_STAGES + 1)]
    return lc, pad, extra


def gx_num(v):
    """GenExpr number literal without exponent."""
    return np.format_float_positional(float(v), unique=True, trim="-")


def gx_poly(co, var):
    """Horner form of an ascending coefficient list."""
    co = [float(c) for c in co]
    while len(co) > 1 and co[-1] == 0.0:
        co.pop()
    s = gx_num(co[-1])
    for c in reversed(co[:-1]):
        s = "(%s) * %s %s %s" % (s, var, "-" if c < 0 else "+", gx_num(abs(c)))
    return s


def gx_function(fname, key, odd, tanh_branch):
    """GenExpr function fname(c, x) for curve index c (0 Hard, 1 Soft Knee, 2 Cubic, 3 Quintic, 4 Tanh) evaluating the
    piecewise polynomials `key` of make_curves() on a = |x|; odd = result gets the sign of x (f, F2), else even (F1)."""
    cvs = make_curves()[:4]
    L = ["%s(c, x) {" % fname, "    a = abs(x);", "    s = 1;", "    if (x < 0) {", "        s = -1;", "    }", "    r = 0;"]
    first = True
    if tanh_branch:
        L += ["    if (c > 3.5) {", "        r = tanh(a);"]
        first = False
    for i, cv in enumerate(cvs):
        pc = cv.pieces
        polys = [[float(v) for v in p.coef] for p in pc[key]]
        if i == len(cvs) - 1:
            head = "    } else {" if not first else "    {"
        else:
            head = ("    if (c < %s) {" if first else "    } else if (c < %s) {") % gx_num(i + 0.5)
        first = False
        L.append(head)
        L.append("        r = %s;" % gx_poly(polys[0], "a"))
        for b, p in zip(pc["breaks"], polys[1:]):
            L += ["        if (a >= %s) {" % gx_num(b), "            r = %s;" % gx_poly(p, "a"), "        }"]
    L.append("    }")
    L.append("    return %s;" % ("s * r" if odd else "r"))
    L.append("}")
    return L


def emit_funcs():
    """Text of gen/clip_funcs.genexpr: the curve functions clF / clF1 / clF2 (f, F1 = int f, F2 = int F1 of the
    threshold-1 curves). Functions use only their arguments and locals. GenExpr requires function definitions before
    every statement, so this file is included as the very first code of the codebox."""
    L = [
        "// clip_funcs.genexpr  --  GENERATED by tools/clip_model.py (python tools/clip_model.py --emit gen/clip_coefs.genexpr).",
        "// Do not edit: change the model and regenerate.",
        "//",
        "// WHAT   Curve functions of the clipper (gen/clipper.genexpr): f, its first antiderivative F1 and second antiderivative",
        "//        F2 of Hard, Soft Knee (k = 0.2), Cubic and Quintic at threshold 1 (piecewise polynomials, exact integration);",
        "//        clF also knows Tanh (c = 4).",
        "// WHY    GenExpr allows function definitions only before all statements, so this part is pasted at the very top of the",
        "//        codebox, before every declaration. The functions use only their arguments and local variables.",
        "",
        "// f(c, x): curve c (0 Hard, 1 Soft Knee, 2 Cubic, 3 Quintic, 4 Tanh) at threshold 1",
    ]
    L += gx_function("clF", "f", True, True)
    L += ["", "// F1(c, x): first antiderivative (even), c = 0..3"]
    L += gx_function("clF1", "F1", False, False)
    L += ["", "// F2(c, x): second antiderivative (odd), c = 0..3"]
    L += gx_function("clF2", "F2", True, False)
    return "\n".join(L) + "\n"


def emit_text():
    """Text of gen/clip_coefs.genexpr: latency constants and the one-time Data fill (halfband kernels, stage table, true-peak interpolator,
    latency plan)."""
    hs = clip_hs()
    st = stage_tables(hs)
    lc, pad, extra = clip_plan(hs)
    tp = tp_filter(4)
    xlin = [c.xlin for c in make_curves()]
    L = [
        "// clip_coefs.genexpr  --  GENERATED by tools/clip_model.py (python tools/clip_model.py --emit gen/clip_coefs.genexpr).",
        "// Do not edit: change the model and regenerate.",
        "//",
        "// WHAT   Constants and tables of the oversampled clipper (gen/clipper.genexpr): the three halfband stages of the",
        "//        2x / 4x / 8x cascade (90 dB equiripple design, one normalised design for every samplerate), the",
        "//        piecewise-polynomial curves with their first and second antiderivatives (Hard, Soft Knee k = 0.2, Cubic,",
        "//        Quintic; Tanh = plain tanh), the 48-tap true-peak interpolator and the latency plan.",
        "// WHY    The coefficients come from a design routine (Remez) and the antiderivatives from exact polynomial",
        "//        integration; generating them keeps GenExpr free of hand-typed numbers.",
        "// HOW    Pasted into gen/analysis.genexpr after the declarations. The functions are plain maths; the tables are",
        "//        poked into Data objects once (first sample, History clInit). Data sizes needed: %s." %
        ", ".join("%s(%d)" % kv for kv in CL_DATA.items()),
        "//        Tables: clSt[4 (j - 1) + 0..2] = nh, k, offset into clC for stage j = 1..3 (halfband length 4 k + 3,",
        "//        nh = k + 1 folded taps); clC = c[i] = 2 h[2 i] per stage (even-phase kernel is symmetric: tap i pairs with",
        "//        tap 2 nh - 1 - i); clTp = interpolator taps h[4 i + p] (phase p, i < 12); clPlan[2 nst + (ADAA order 2)] =",
        "//        pad (oversampled-rate samples before the down cascade), clPlan[8 + 2 nst + (ADAA order 2)] = extra base delay.",
        "// REFS   Remez design; Bilbao et al., IEEE SPL 24(7), 2017 (ADAA); ITU-R BS.1770-4 Annex 2 (true-peak oversampling).",
        "",
        "clLc = %d;                 // clipper latency without the limiter (base samples), constant for every factor / curve" % lc,
        "clLook = %d;               // limiter look-ahead = its audio delay" % CL_LOOK,
        "clLat = %d;                // total clipper latency = clLc + clLook" % (lc + CL_LOOK),
        "clXlSoft = %s;             // Soft Knee: |x| below which the curve is exactly linear (1 - k)" % gx_num(xlin[1]),
        "",
    ]
    L += ["// one-time table fill", "if (clInit < 0.5) {"]
    off = 0
    for j, t in enumerate(st):
        L.append("    poke(clSt, %d, %d);" % (t["nh"], 4 * j))
        L.append("    poke(clSt, %d, %d);" % (t["k"], 4 * j + 1))
        L.append("    poke(clSt, %d, %d);" % (off, 4 * j + 2))
        for i, c in enumerate(t["c"]):
            L.append("    poke(clC, %s, %d);" % (gx_num(c), off + i))
        off += t["nh"]
    assert off <= CL_DATA["clC"]
    for i, v in enumerate(tp):
        L.append("    poke(clTp, %s, %d);" % (gx_num(v), i))
    for n in range(CL_STAGES + 1):
        for oi in range(2):
            L.append("    poke(clPlan, %d, %d);" % (pad[n][oi], 2 * n + oi))
            L.append("    poke(clPlan, %d, %d);" % (extra[n][oi], 8 + 2 * n + oi))
    L += ["    clInit = 1;", "}", ""]
    return "\n".join(L)


def parse_emitted(text):
    """(Data tables as lists, functions as Python callables, constants dict) from the emitted GenExpr text. The functions
    are translated line by line (the emitter only produces `if / else if / else`, assignments and `return`)."""
    import re
    data = {k: [0.0] * n for k, n in CL_DATA.items()}
    for m in re.finditer(r"poke\((\w+), ([-0-9.]+), (\d+)\);", text):
        data[m.group(1)][int(m.group(3))] = float(m.group(2))
    consts = {m.group(1): float(m.group(2)) for m in re.finditer(r"^(cl\w+) = ([-0-9.]+);", text, re.M)}
    py, ind = [], 0
    for line in text.splitlines():
        t = line.split("//")[0].strip()
        if not t or t.startswith("poke("):
            continue
        m = re.match(r"^(\w+)\(([\w, ]*)\) \{$", t)
        if m:
            py.append("def %s(%s):" % (m.group(1), m.group(2)))
            ind = 1
            continue
        if ind == 0:
            if t == "if (clInit < 0.5) {":
                break
            continue
        if t.startswith("} else if"):
            ind -= 1
            py.append("    " * ind + "elif " + re.match(r"} else if \((.*)\) \{$", t).group(1) + ":")
            ind += 1
        elif t == "} else {":
            ind -= 1
            py.append("    " * ind + "else:")
            ind += 1
        elif t == "{":
            py.append("    " * ind + "if True:")
            ind += 1
        elif t.startswith("if ("):
            py.append("    " * ind + "if " + re.match(r"if \((.*)\) \{$", t).group(1) + ":")
            ind += 1
        elif t == "}":
            ind -= 1
        else:
            py.append("    " * ind + t.rstrip(";"))
    ns = {"abs": abs, "min": min, "max": max, "tanh": math.tanh}
    exec("\n".join(py), ns)
    return data, {k: ns[k] for k in ("clF", "clF1", "clF2")}, consts


def _ring_push(arr, heads, rid, base, R, x):
    """Doubled-write ring: head = slot of the newest sample; sample lag i is at base + head + R - i. Returns the head."""
    hd = (heads[rid] + 1) % R
    heads[rid] = hd
    arr[base + hd] = x
    arr[base + hd + R] = x
    return hd


def stream_clip(L, R, F=None, curve=None, mode=None, link=None, thr=1.0, limiter=True, tp_gain=1.0, gx=None,
                sched=None, sr=44100.0):
    """Sample-by-sample reference of gen/clipper.genexpr (without the meters). Two ways to drive it:
    fixed settings (F in 1, 2, 4, 8; curve 0..4; mode 0 Mid+Side / 1 Mid / 2 Side; link; thr = threshold amplitude;
    limiter on / off): the fade state starts settled (residual gain 1), so the result is the plain DSP chain;
    or sched(n) -> dict(on, os, curve, mode, link, delta, tp, thr) per sample (os = oversampling index 0..3, thr =
    threshold amplitude): the full state machine (fades, reset, warm-up, idle, threshold smoothing, Delta / TP crossfades).
    Returns dict(L, R = output, yL, yR = before the limiter, g = limiter gain, run = 1 while the clipper runs)."""
    data, fn, consts = gx if gx else parse_emitted(emit_funcs() + emit_text())
    clC, clSt, clTp, clPlan = data["clC"], data["clSt"], data["clTp"], data["clPlan"]
    clF, clF1, clF2 = fn["clF"], fn["clF1"], fn["clF2"]
    lc, look, xl_soft = int(consts["clLc"]), int(consts["clLook"]), consts["clXlSoft"]
    fixed = sched is None
    if fixed:
        cfg0 = ((int(round(math.log2(F))) * 5 + curve) * 3 + mode) * 2 + (1 if link else 0)
        const = dict(on=1, os=int(round(math.log2(F))), curve=curve, mode=mode, link=link, delta=0,
                     tp=1 if limiter else 0, thr=thr)
        sched = lambda n: const
    ring, head = [0.0] * 2304, [0] * 32
    wrk, pd, xd, yd, tq, lim = [0.0] * 32, [0.0] * 16, [0.0] * 256, [0.0] * 256, [0.0] * 128, [0.0] * 144
    qi, qo = [0.0] * 6, [0.0] * 6
    ua1 = ua2 = ub1 = ub2 = 0.0
    cfg, g_res, warm, df, tpf = (cfg0, 1.0, 0, 0.0, (1.0 if limiter else 0.0)) if fixed else (-1, 0.0, 0, 0.0, 0.0)
    thr_s = thr if fixed else 1.0
    dryL, dryR = [0.0] * 128, [0.0] * 128
    n_in = len(L)
    oL, oR, yLs, yRs, gs, runs = (np.zeros(n_in) for _ in range(6))
    clamp = lambda v, lo, hi: min(max(v, lo), hi)
    for n in range(n_in):
        s_ = sched(n)
        d63L = dryL[(n - lc) % 128]
        d63R = dryR[(n - lc) % 128]
        d79L = dryL[(n - lc - look) % 128]
        d79R = dryR[(n - lc - look) % 128]
        dryL[n % 128], dryR[n % 128] = L[n], R[n]
        want = 1 if s_["on"] else 0
        cfg_new = ((int(s_["os"]) * 5 + int(s_["curve"])) * 3 + int(s_["mode"])) * 2 + (1 if s_["link"] else 0)
        thr_t = s_["thr"]
        thr_s = thr_t + math.exp(-1 / (0.010 * sr)) * (thr_s - thr_t)
        if abs(thr_s - thr_t) < 1e-9 * thr_t:
            thr_s = thr_t
        rate, rate10 = 1 / (0.0075 * sr), 1 / (0.010 * sr)
        need = 1 if cfg_new != cfg else 0
        if warm > 0:
            warm -= 1
        tgt = want if (need < 0.5 and warm < 0.5) else 0
        g_res = g_res + clamp(tgt - g_res, -rate, rate)
        df = df + clamp((1 if (s_["delta"] and want) else 0) - df, -rate10, rate10)
        tpf = tpf + clamp((1 if (s_["tp"] and want) else 0) - tpf, -rate10, rate10)
        if need and g_res <= 0 and want:
            wake = cfg < -0.5
            cfg, warm = cfg_new, 128
            ring, pd, xd = [0.0] * 2304, [0.0] * 16, [0.0] * 256
            for i in range(22):
                head[i] = 0
            ua1 = ua2 = ub1 = ub2 = 0.0
            if wake:
                lim = [0.0] * 144
                tq[64:128] = [0.0] * 64
                for i in range(26, 32):
                    head[i] = 0
                thr_s = thr_t
        run = 1 if (want or g_res > 0 or df > 0 or tpf > 0) else 0
        if not run:
            cfg = -1
        runs[n] = run
        yl, yr = d63L, d63R
        o_l, o_r = d79L, d79R
        gl = 1.0
        if run:
            lk, md = cfg % 2, (cfg // 2) % 3
            curve_, nst = (cfg // 6) % 5, cfg // 30
            F_ = 2 ** nst
            ordr = 0 if curve_ == 4 else CL_ORDER
            nch = 2 if md == 0 else 1
            linked = 1 if (lk and md == 0) else 0
            xl = 1.0 if curve_ == 0 else (xl_soft if curve_ == 1 else 0.0)
            padn = int(clPlan[nst * 2 + (1 if ordr > 1 else 0)])
            exn = int(clPlan[8 + nst * 2 + (1 if ordr > 1 else 0)])
            inv_t = 1.0 / thr_s
            in_a = L[n] if md == 0 else ((L[n] + R[n]) * 0.5 if md == 1 else (L[n] - R[n]) * 0.5)
            in_b = R[n] if md == 0 else 0.0
            wrk[0], wrk[16] = in_a, in_b
            pp, nin = 0, 1
            for j in range(1, nst + 1):
                nh, kk, co = int(clSt[(j - 1) * 4]), int(clSt[(j - 1) * 4 + 1]), int(clSt[(j - 1) * 4 + 2])
                for ch in range(nch):
                    rid = (ch * 3 + j - 1) * 3
                    rb = rid * 128
                    for s in range(nin):
                        xv = wrk[(ch * 2 + pp) * 8 + s]
                        hd = _ring_push(ring, head, rid, rb, 64, xv)
                        acc = 0.0
                        for i in range(nh):
                            acc = acc + clC[co + i] * (ring[rb + hd + 64 - i] + ring[rb + hd + 64 - 2 * nh + 1 + i])
                        wrk[(ch * 2 + 1 - pp) * 8 + 2 * s] = acc
                        wrk[(ch * 2 + 1 - pp) * 8 + 2 * s + 1] = ring[rb + hd + 64 - kk]
                pp, nin = 1 - pp, nin * 2
            for i in range(F_):
                ua = wrk[pp * 8 + i]
                ub = wrk[(2 + pp) * 8 + i] if nch > 1 else 0.0
                a0, a1, a2 = ua * inv_t, ua1 * inv_t, ua2 * inv_t
                b0, b1, b2 = ub * inv_t, ub1 * inv_t, ub2 * inv_t
                if linked:
                    nq = 1
                    qi[0], qi[1], qi[2] = max(abs(a0), abs(b0)), max(abs(a1), abs(b1)), max(abs(a2), abs(b2))
                else:
                    nq = nch
                    qi[0], qi[1], qi[2], qi[3], qi[4], qi[5] = a0, a1, a2, b0, b1, b2
                for q in range(nq):
                    s0, s1, s2 = qi[q * 3], qi[q * 3 + 1], qi[q * 3 + 2]
                    yq, lq, mk = 0.0, s0, 0.0
                    if ordr < 1:
                        yq = math.tanh(s0)
                    else:
                        dd, ee = s0 - s1, s1 - s2
                        sd = 1 if abs(dd) < 0.001 else 0
                        se = 1 if abs(ee) < 0.001 else 0
                        dq = 1.0 if sd else dd
                        eq = 1.0 if se else ee
                        f1x = clF1(curve_, s1)
                        fa, fb, fc = clF2(curve_, s0), clF2(curve_, s1), clF2(curve_, s2)
                        ya = 0.5 * clF(curve_, s1 + dd / 3) if sd else ((fa - fb) / dq - f1x) / dq
                        yb = 0.5 * clF(curve_, s2 + 2 * ee / 3) if se else (f1x - (fb - fc) / eq) / eq
                        yq = ya + yb
                        lq = (s0 + 4 * s1 + s2) / 6
                        if xl > 0:
                            mk = 1.0 if max(abs(s0), max(abs(s1), abs(s2))) <= xl else 0.0
                    qo[q * 3], qo[q * 3 + 1], qo[q * 3 + 2] = yq, lq, mk
                if linked:
                    glk = qo[0] / qo[1] if qo[1] > 1e-12 else 1.0
                    lin_a = (a0 + 4 * a1 + a2) / 6 if ordr > 0 else a0
                    lin_b = (b0 + 4 * b1 + b2) / 6 if ordr > 0 else b0
                    ra = 0.0 if qo[2] > 0.5 else glk * lin_a - lin_a
                    rb_ = 0.0 if qo[2] > 0.5 else glk * lin_b - lin_b
                else:
                    ra = 0.0 if qo[2] > 0.5 else qo[0] - qo[1]
                    rb_ = (0.0 if qo[5] > 0.5 else qo[3] - qo[4]) if nch > 1 else 0.0
                wrk[pp * 8 + i] = ra * thr_s
                wrk[(2 + pp) * 8 + i] = rb_ * thr_s
                ua2, ua1, ub2, ub1 = ua1, ua, ub1, ub
            res = [0.0, 0.0]
            for ch in range(nch):
                for i in range(F_):
                    v = wrk[(ch * 2 + pp) * 8 + i]
                    hd = _ring_push(pd, head, 18 + ch, ch * 8, 4, v)
                    wrk[(ch * 2 + pp) * 8 + i] = pd[ch * 8 + hd + 4 - padn]
                pq, nin = pp, F_
                for j in range(nst, 0, -1):
                    nh, kk, co = int(clSt[(j - 1) * 4]), int(clSt[(j - 1) * 4 + 1]), int(clSt[(j - 1) * 4 + 2])
                    re_ = (ch * 3 + j - 1) * 3 + 1
                    ro = re_ + 1
                    for s in range(nin // 2):
                        xe = wrk[(ch * 2 + pq) * 8 + 2 * s]
                        xo = wrk[(ch * 2 + pq) * 8 + 2 * s + 1]
                        he = _ring_push(ring, head, re_, re_ * 128, 64, xe)
                        ho = _ring_push(ring, head, ro, ro * 128, 64, xo)
                        acc = 0.0
                        for i in range(nh):
                            acc = acc + clC[co + i] * (ring[re_ * 128 + he + 64 - i] + ring[re_ * 128 + he + 64 - 2 * nh + 1 + i])
                        acc = 0.5 * acc + 0.5 * ring[ro * 128 + ho + 64 - kk - 1]
                        wrk[(ch * 2 + 1 - pq) * 8 + s] = acc
                    pq, nin = 1 - pq, nin // 2
                dr = wrk[(ch * 2 + pq) * 8]
                hd = _ring_push(xd, head, 20 + ch, ch * 128, 64, dr)
                res[ch] = xd[ch * 128 + hd + 64 - exn]
            res_l = res[0]
            res_r = res[1] if md == 0 else (res[0] if md == 1 else -res[0])
            yl, yr = d63L + g_res * res_l, d63R + g_res * res_r
            env = 0.0
            for ch in range(2):
                yv = yl if ch == 0 else yr
                hd = _ring_push(tq, head, 24 + ch, ch * 32, 16, yv)
                for p in range(4):
                    acc = 0.0
                    for i in range(12):
                        acc = acc + clTp[4 * i + p] * tq[ch * 32 + hd + 16 - i]
                    env = max(env, abs(acc))
            qr = 1 - thr_s / env if env > thr_s else 0.0
            hd = _ring_push(lim, head, 28, 0, 32, qr)
            mx = 0.0
            for i in range(LIM_W):
                mx = max(mx, lim[hd + 32 - i])
            hm = _ring_push(lim, head, 29, 64, 8, mx)
            ms = 0.0
            for i in range(LIM_K):
                ms = ms + lim[64 + hm + 8 - i]
            gl = 1 - ms / LIM_K
            hy = _ring_push(yd, head, 22, 0, 64, yl)
            hz = _ring_push(yd, head, 23, 128, 64, yr)
            ydl, ydr = yd[hy + 64 - look], yd[128 + hz + 64 - look]
            ge = 1 + tpf * (gl - 1)
            ol, orr = ydl * ge, ydr * ge
            o_l = ol + df * ((d79L - ol) - ol) if df > 0 else ol
            o_r = orr + df * ((d79R - orr) - orr) if df > 0 else orr
        else:
            hy = _ring_push(yd, head, 22, 0, 64, yl)
            hz = _ring_push(yd, head, 23, 128, 64, yr)
            _ring_push(tq, head, 24, 0, 16, yl)
            _ring_push(tq, head, 25, 32, 16, yr)
        yLs[n], yRs[n], gs[n] = yl, yr, gl
        oL[n], oR[n] = o_l, o_r
    return dict(L=oL, R=oR, yL=yLs, yR=yRs, g=gs, run=runs)


def tp_limiter_rt(chs, look=CL_LOOK, ceiling=1.0):
    """Offline definition of the real-time limiter in stream_clip: env = max over channels / 4 phases of the 4x true-peak
    interpolation (causal polyphase), q = 1 - ceiling / env above the ceiling, max-hold of q over LIM_W samples, moving
    average over LIM_K samples, gain g = 1 - average; the audio is delayed by `look` samples. Returns (outputs, g)."""
    f = 4
    env = np.zeros(len(chs[0]))
    for x in chs:
        y = np.zeros(len(x) * f)
        y[::f] = x
        ov = sg.oaconvolve(y, tp_filter(f))[:len(y)]
        env = np.maximum(env, np.max(np.abs(ov).reshape(-1, f), axis=1))
    q = np.where(env > ceiling, 1 - ceiling / np.maximum(env, 1e-12), 0.0)
    mx = np.array([q[max(0, n - LIM_W + 1):n + 1].max() for n in range(len(q))])
    ms = np.array([mx[max(0, n - LIM_K + 1):n + 1].sum() for n in range(len(q))]) / LIM_K
    g = 1 - ms
    return [delay(x, look) * g for x in chs], g


# ----------------------------------------------------------------------------------------------------------------
def main():
    """Print the recommended design: taps per stage, latency, and the unique coefficients (centre tap 0.5)."""
    for tdb in (90, 100):
        for method in ("kaiser", "remez"):
            hs = design(tdb, method)
            print("%d dB %-6s taps per stage:" % (tdb, method), [len(h) for h in hs],
                  " stopband:", ["%.1f" % stop_atten_db(h, stage_edge(j + 1)) for j, h in enumerate(hs)])
    hs = design(90, "remez")
    print("\nlatency L_c (base samples; ms at 44.1 / 48 kHz):")
    for tdb in (90, 100):
        hs_ = design(tdb, "remez")
        for mf in (8, 16):
            for o in (0, 1, 2):
                L = device_latency(hs_, mf, o)
                print("  %3d dB maxF %2d ADAA%d: %4d samples  %.2f / %.2f ms" % (tdb, mf, o, L, L / 44.1, L / 48.0))
    print("\nrecommended 90 dB Remez coefficients (odd offsets from centre, one side; centre tap 0.5):")
    for j, h in enumerate(hs, 1):
        c = (len(h) - 1) // 2
        print(" stage %d (%d taps):" % (j, len(h)), ["%.12g" % v for v in h[c + 1::2]])


if __name__ == "__main__":
    import sys
    if len(sys.argv) == 3 and sys.argv[1] == "--emit":
        import os
        with open(sys.argv[2], "w") as fh:
            fh.write(emit_text())
        fpath = os.path.join(os.path.dirname(sys.argv[2]), "clip_funcs.genexpr")
        with open(fpath, "w") as fh:
            fh.write(emit_funcs())
        print("wrote", sys.argv[2], fpath)
    else:
        main()
