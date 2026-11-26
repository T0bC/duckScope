"""clip_model.py -- offline numpy/scipy model of an oversampled clipper (linear-phase halfband cascade + ADAA).

What: signal chain x -> upsample by F (cascade of 2x linear-phase halfband FIR stages) -> static curve with optional
      antiderivative antialiasing (ADAA order 1 / 2) -> downsample (mirror cascade). Contains the halfband design
      (Kaiser window and Remez), exact latency planning (integer base-rate samples), five curves with closed-form first
      and second antiderivatives, the direct and the residual path, stereo link modes, an ITU-R BS.1770-4 style
      true-peak meter, two safety stages (base-rate clamp, look-ahead true-peak limiter) and the metrics
      (alias floor, transparency, droop, true-peak overshoot, multiplies per sample).
Why:  lets the user choose oversampling factors, stopband target, ADAA order and path from numbers before the real-time
      code (gen~) is written. NOT imported by run_tests.py (numpy / scipy only).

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

    return Curve(name, f, F1, F2, xlin)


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
    main()
