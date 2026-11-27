#!/usr/bin/env python3
"""demo_data.py -- precompute duckScope scope column data for the browser demo.

WHAT  Renders several input signals (a drum loop sample plus synthesized
      signals), models the device's column accumulator and 3-band RMS analysis
      on them and writes one JavaScript data file per signal to site/data/.
WHY   The demo page runs the device's real drawing code on this data without any
      audio analysis in the browser; it only opens via file:// so the data is
      shipped as plain script files (no fetch).

MODEL  Tempo 123 BPM, 48 kHz, loop = 4 bars = 16 beats = LOOP samples (rounded).
       Base resolution: 32 half-beats x 2048 columns = 65536 columns, column of
       sample n = floor(n * 65536 / LOOP). Coarser windows of k half-beats are
       aggregations of k consecutive base columns (see aggregate()).
       Streams: mid = (L+R)/2, side = (L-R)/2. Band RMS = sqrt of a 10 ms
       one-pole power envelope after a 12 dB/oct split at 300 / 3000 Hz, value
       taken at the column's last sample.

COLUMN CHANNELS (logical, 13)  0 min, 1 max, 2-3 pre-clip min / max (0 = Clip
       off), 4-6 band RMS low / mid / high, 7 min duck gain (1 = Duck off),
       8 first sample, 9 last sample, 10 order flag (1 = min before max),
       11 break flag (0), 12 total variation (sum |x[n]-x[n-1]|, step into
       the column included).

FILE FORMAT  site/data/<id>.js sets window.DUCKSCOPE_DATA["<id>"] = {bpm, sr,
       loopBeats, baseWindowBeats, cols, chans, mid, side, scale, chanIds,
       consts}. mid / side = base64 of little-endian Int16, channel-major:
       value of stored channel j (chanIds[j]) at column c is at Int16 index
       j * cols + c. Decode: float = int16 * scale[chanIds[j]]. Channels not in
       chanIds are constant: consts[ch] (keys are strings). side is null when
       the signal has no side content.

PERC (anonymised)  The loop is tiled to 4 bars, cut into 64 sixteenth-note
       slices, re-ordered (slices shuffled within each beat, then the four bars
       supplying each beat position permuted), given a seeded +-1.5 dB gain per
       slice and a seeded left/right swap on some slices; every slice boundary
       gets a 2 ms raised-cosine crossfade. The shown waveform therefore keeps
       the feel of a perc loop but does not match the source sample.

KICK   With --kick the "kick" signal is that one-shot on every beat (48 kHz,
       each hit choked 5 ms before the next beat), peak 0.9; otherwise a
       synthesized kick is used.

USAGE  conda run -n m4l-dev python tools/demo_data.py [--check] [--perc <loop.wav>]
                                                      [--kick <one-shot.wav>]
       --check runs the aggregation self-check only and writes nothing.
       --perc  a local 123 BPM drum loop for the "perc" signal (skipped without it).
       --kick  a local kick one-shot for the "kick" signal (synthesized without it).
"""
import base64
import os
import sys

import numpy as np
from scipy.signal import lfilter, resample_poly
import soundfile as sf

BPM = 123.0
SR = 48000
LOOP_BEATS = 16
LOOP = int(round(LOOP_BEATS * 60.0 / BPM * SR))   # samples in the loop
BASE_COLS = 65536
CHANS = 13
STORED = [0, 1, 4, 5, 6, 8, 9, 10, 12]
CONSTS = {2: 0, 3: 0, 7: 1, 11: 0}
SMOOTH_MS = 10.0
OUT_DIR = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "site", "data")
MAX_BYTES = 4 * 1024 * 1024


def col_index(k=1):
    """Column index of every loop sample for a window of k half-beats (no wrap)."""
    n = np.arange(LOOP, dtype=np.int64)
    return (n * BASE_COLS // LOOP) // k


def onepole_lp(x, fc):
    """TPT one-pole low-pass (bilinear, prewarped) as a filter over x."""
    g = np.tan(np.pi * fc / SR)
    G = g / (1 + g)
    return lfilter([G, G], [1, -(1 - 2 * G)], x)


def band_rms(x):
    """Low / mid / high RMS envelopes (12 dB/oct split, 10 ms power smoothing).

    The loop is processed three times and the last pass kept, so the filter
    state at the loop start is that of the loop end (steady state)."""
    xs = np.tile(x, 3)

    # high-pass part of the 300 Hz split: two HP sections in series
    hp1 = xs - onepole_lp(xs, 300.0)
    hp2 = hp1 - onepole_lp(hp1, 300.0)
    lo = onepole_lp(onepole_lp(xs, 300.0), 300.0)
    mid_in = hp2
    md1 = onepole_lp(mid_in, 3000.0)
    md = onepole_lp(md1, 3000.0)
    hh1 = mid_in - onepole_lp(mid_in, 3000.0)
    hi = hh1 - onepole_lp(hh1, 3000.0)
    pole = np.exp(-1.0 / (SMOOTH_MS * 0.001 * SR))
    out = []
    for b in (lo, md, hi):
        p = lfilter([1 - pole], [1, -pole], b * b)
        out.append(np.sqrt(np.maximum(p, 0))[-LOOP:])
    return np.array(out)


def columns(x, k=1, env=None):
    """Direct column data (6 stored-channel families) of x at window k half-beats.

    Returns array (CHANS, BASE_COLS // k) following the channel layout."""
    ncol = BASE_COLS // k
    idx = col_index(k)
    starts = np.searchsorted(idx, np.arange(ncol))
    ends = np.append(starts[1:], LOOP)
    if env is None:
        env = band_rms(x)
    out = np.zeros((CHANS, ncol))
    out[0] = np.minimum.reduceat(x, starts)
    out[1] = np.maximum.reduceat(x, starts)
    out[7] = 1.0
    for i in range(3):
        out[4 + i] = env[i][ends - 1]
    out[8] = x[starts]
    out[9] = x[ends - 1]
    tv = np.abs(x - np.roll(x, 1))
    out[12] = np.add.reduceat(tv, starts)
    for c in range(ncol):
        seg = x[starts[c]:ends[c]]
        out[10, c] = 1.0 if np.argmin(seg) <= np.argmax(seg) else 0.0
    return out


def aggregate(cols, k, band="power"):
    """Aggregate k consecutive columns: min of mins, max of maxes, power-mean
    band RMS, first of first, last of last, summed TV, order flag from which
    extreme came first. band="last" takes the last
    sub-column's band RMS instead (what a direct coarse window stores). cols: (CHANS, n) -> (CHANS, n // k)."""
    n = cols.shape[1] // k
    r = cols[:, :n * k].reshape(CHANS, n, k)
    out = np.zeros((CHANS, n))
    out[0] = r[0].min(axis=1)
    out[1] = r[1].max(axis=1)
    out[7] = 1.0
    for i in (4, 5, 6):
        out[i] = np.sqrt((r[i] ** 2).mean(axis=1)) if band == "power" else r[i][:, -1]
    out[8] = r[8][:, 0]
    out[9] = r[9][:, -1]
    out[12] = r[12].sum(axis=1)
    jmin = np.argmax(r[0] == out[0][:, None], axis=1)   # first sub-column holding the min
    jmax = np.argmax(r[1] == out[1][:, None], axis=1)
    same = jmin == jmax
    flag = r[10][np.arange(n), jmin]
    out[10] = np.where(same, flag, (jmin < jmax).astype(float))
    return out


def self_check(sig):
    """Compare aggregated base columns with direct columns at coarser windows.

    Pass = min/max/first/last/TV/order exact and band RMS exact with the
    last-column rule; the power-mean band deviation is reported only."""
    ok = True
    env = band_rms(sig)
    base = columns(sig, 1, env)
    for k in (2, 4, 8, 16, 32):
        d = columns(sig, k, env)
        a = aggregate(base, k)
        exact = max(np.abs(a[c] - d[c]).max() for c in (0, 1, 8, 9, 12))
        order = np.abs(a[10] - d[10]).max()
        worst = 0.0
        for c in (4, 5, 6):
            m = (d[c] > 1e-3) & (a[c] > 1e-3)
            if m.any():
                worst = max(worst, np.abs(20 * np.log10(a[c][m] / d[c][m])).max())
        al = aggregate(base, k, "last")
        lastdb = max(np.abs(al[c] - d[c]).max() for c in (4, 5, 6))
        good = exact < 1e-9 and order == 0 and lastdb < 1e-9
        ok = ok and good
        print("    k=%2d exact err %.1e order diff %d band(last) err %.1e "
              "band(power-mean) max dev %.2f dB %s" % (
                  k, exact, order, lastdb, worst, "ok" if good else "FAIL"))
    return ok


def fold(buf):
    """Fold a longer render back onto the loop (tails wrap around)."""
    out = buf[:LOOP].copy()
    extra = buf[LOOP:]
    out[:len(extra)] += extra
    return out


def pink(rng, n):
    """Pink-ish noise (Kellet filter on seeded white noise)."""
    w = rng.standard_normal(n)
    b = [0.049922035, -0.095993537, 0.050612699, -0.004408786]
    a = [1, -2.494956002, 2.017265875, -0.522189400]
    p = lfilter(b, a, w)
    return p / np.abs(p).max()


def sig_sweep():
    """Log sine sweep 30 Hz -> 16 kHz over the loop, -6 dBFS, detuned right."""
    t = np.arange(LOOP) / SR
    T = LOOP / SR
    r = 16000.0 / 30.0

    def sw(det):
        ph = 2 * np.pi * 30.0 * det * T / np.log(r) * (r ** (t / T) - 1)
        return 0.5 * np.sin(ph)
    return np.stack([sw(1.0), sw(1.006)], axis=1)


def sig_noise():
    """Pink-ish noise bursts on every 8th note with exponential decays."""
    rng = np.random.default_rng(1234)
    step = LOOP / 32.0
    buf = np.zeros((LOOP + 20000, 2))
    for i in range(32):
        s = int(round(i * step))
        n = 16000
        env = np.exp(-np.arange(n) / (0.045 * SR)) * (0.8 if i % 2 == 0 else 0.5)
        shared = pink(rng, n)
        buf[s:s + n, 0] += env * (0.85 * shared + 0.15 * pink(rng, n))
        buf[s:s + n, 1] += env * (0.85 * shared + 0.15 * pink(rng, n))
    return np.stack([fold(buf[:, 0]), fold(buf[:, 1])], axis=1)


def sig_kick_sample(path):
    """Kick one-shot on every beat, choked 5 ms before the next hit, peak 0.9."""
    x = load_stereo(path)
    beat = LOOP / LOOP_BEATS
    nmax = int(beat) - int(0.005 * SR)
    fade = int(0.005 * SR)
    x = x[:nmax + fade].copy()
    n = len(x)
    cut = min(n, int(round(beat)) - fade)
    x[cut:] = 0
    f0 = max(0, cut - fade)
    x[f0:cut] *= np.linspace(1, 0, cut - f0)[:, None]
    x = 0.9 * x / np.abs(x).max()
    buf = np.zeros((LOOP + n, 2))
    for b in range(LOOP_BEATS):
        s = int(round(b * LOOP / LOOP_BEATS))
        buf[s:s + n] += x
    return np.stack([fold(buf[:, 0]), fold(buf[:, 1])], axis=1)


def sig_kick():
    """4-on-the-floor kick: from --kick when given, else pitch-swept sine 150 -> 45 Hz."""
    path = arg_path("--kick")
    if path and os.path.isfile(path):
        return sig_kick_sample(path)
    n = int(0.45 * SR)
    t = np.arange(n) / SR
    f = 45 + 105 * np.exp(-t / 0.03)
    ph = 2 * np.pi * np.cumsum(f) / SR
    k = np.sin(ph) * np.exp(-t / 0.12)
    k[:int(0.004 * SR)] += 0.4 * np.hanning(2 * int(0.004 * SR))[:int(0.004 * SR)]
    k = 0.9 * k / np.abs(k).max()
    buf = np.zeros(LOOP + n)
    for b in range(LOOP_BEATS):
        s = int(round(b * LOOP / LOOP_BEATS))
        buf[s:s + n] += k
    m = fold(buf)
    return np.stack([m, m], axis=1)


def sig_bass():
    """Sub-bass line (45-60 Hz sines) on the offbeat 8th notes."""
    notes = [50.0, 50.0, 55.0, 45.0, 50.0, 60.0, 55.0, 45.0]
    n = int(0.40 * SR)
    t = np.arange(n) / SR
    env = np.minimum(t / 0.01, 1) * np.exp(-t / 0.35)
    buf = np.zeros(LOOP + n)
    for i in range(LOOP_BEATS):
        s = int(round((i + 0.5) * LOOP / LOOP_BEATS))
        buf[s:s + n] += 0.8 * np.sin(2 * np.pi * notes[i % 8] * t) * env
    m = fold(buf)
    return np.stack([m, m], axis=1)


def arg_path(flag):
    """Value following a command line flag (a local sample, not in the repo), or None."""
    if flag in sys.argv:
        i = sys.argv.index(flag)
        if i + 1 < len(sys.argv):
            return sys.argv[i + 1]
    return None


def load_stereo(path):
    """Read a wav file as stereo float at SR (mono -> both channels, extra channels dropped)."""
    x, sr = sf.read(path, always_2d=True)
    if x.shape[1] == 1:
        x = np.repeat(x, 2, axis=1)
    x = x[:, :2]
    if sr != SR:
        x = resample_poly(x, SR, sr, axis=0)
    return x


def anonymise(x):
    """Re-order the loop's 16th slices, jitter gains, swap channels, crossfade 2 ms.

    Slice slot j of the output takes its audio from source slice perm[j]
    (shuffled within each beat; the bar supplying each beat position is
    permuted). Windows overlap by 2 ms and sum to one, so boundaries are
    click-free; source reads wrap around the loop."""
    rng = np.random.default_rng(20261)
    nsl = 64
    bnd = [int(round(i * LOOP / nsl)) for i in range(nsl + 1)]
    perm = np.zeros(nsl, dtype=int)
    for beat in range(4):
        bars = rng.permutation(4)
        for bar in range(4):
            src_beat = bar * 16 + beat * 4
            dst = bars[bar] * 16 + beat * 4
            perm[dst:dst + 4] = src_beat + rng.permutation(4)
    gains = 10 ** (rng.uniform(-1.5, 1.5, nsl) / 20)
    swap = rng.random(nsl) < 0.3
    h = int(round(0.001 * SR))
    ramp = 0.5 - 0.5 * np.cos(np.pi * (np.arange(2 * h) + 0.5) / (2 * h))
    out = np.zeros_like(x)
    for j in range(nsl):
        d0, d1 = bnd[j], bnd[j + 1]
        n = d1 - d0 + 2 * h
        src = (bnd[perm[j]] - h + np.arange(n)) % LOOP
        seg = x[src] * gains[j]
        if swap[j]:
            seg = seg[:, ::-1]
        w = np.ones(n)
        w[:2 * h] = ramp
        w[-2 * h:] = ramp[::-1]
        dst = (d0 - h + np.arange(n)) % LOOP
        np.add.at(out, dst, seg * w[:, None])
    return out


def sig_perc():
    """Perc loop (123 BPM) tiled / trimmed to the loop; None when no --perc file is given."""
    path = arg_path("--perc")
    if not path or not os.path.isfile(path):
        return None
    x = load_stereo(path)
    reps = int(np.ceil(LOOP / len(x)))
    return anonymise(np.tile(x, (reps, 1))[:LOOP])


def encode(cols):
    """Quantize stored channels to Int16 (channel-major); returns (b64, scale)."""
    scale = {}
    parts = []
    for ch in STORED:
        m = float(np.abs(cols[ch]).max())
        s = m / 32767.0 if m > 0 else 1.0
        scale[ch] = s
        parts.append(np.round(cols[ch] / s).astype("<i2"))
    return base64.b64encode(np.concatenate(parts).tobytes()).decode("ascii"), scale


def write_signal(sid, stereo):
    """Write site/data/<id>.js for a stereo signal; returns file size."""
    mid = (stereo[:, 0] + stereo[:, 1]) * 0.5
    side = (stereo[:, 0] - stereo[:, 1]) * 0.5
    mb, scale = encode(columns(mid))
    sb = None
    if np.abs(side).max() > 1e-4:
        sb, sscale = encode(columns(side))
        scale = {c: max(scale[c], sscale[c]) for c in scale}
        mb, _ = encode_with(columns(mid), scale)
        sb, _ = encode_with(columns(side), scale)
    sc = ",".join('"%d":%.9g' % (c, scale[c]) for c in STORED)
    cs = ",".join('"%d":%d' % (c, v) for c, v in CONSTS.items())
    body = ('window.DUCKSCOPE_DATA = window.DUCKSCOPE_DATA || {}; window.DUCKSCOPE_DATA["%s"] = '
            '{bpm:%d, sr:%d, loopBeats:%d, baseWindowBeats:0.5, cols:%d, chans:%d, '
            'chanIds:%s, consts:{%s}, mid:"%s", side:%s, scale:{%s}};\n'
            % (sid, BPM, SR, LOOP_BEATS, BASE_COLS, CHANS, str(STORED), cs, mb,
               '"%s"' % sb if sb else "null", sc))
    path = os.path.join(OUT_DIR, sid + ".js")
    with open(path, "w") as f:
        f.write(body)
    return len(body)


def encode_with(cols, scale):
    """Quantize with a given shared scale table."""
    parts = [np.round(cols[ch] / scale[ch]).astype("<i2") for ch in STORED]
    return base64.b64encode(np.concatenate(parts).tobytes()).decode("ascii"), scale


def main():
    """Build all signals, self-check the first mid stream of each, write files."""
    check_only = "--check" in sys.argv
    sigs = [("perc", sig_perc), ("sweep", sig_sweep), ("noise", sig_noise),
            ("kick", sig_kick), ("bass", sig_bass)]
    os.makedirs(OUT_DIR, exist_ok=True)
    allok = True
    for sid, fn in sigs:
        st = fn()
        if st is None:
            print("WARNING: %s source missing, skipped" % sid)
            continue
        print("%s: peak %.3f" % (sid, np.abs(st).max()))
        allok = self_check((st[:, 0] + st[:, 1]) * 0.5) and allok
        if not check_only:
            print("    wrote %s.js, %.2f MB" % (sid, write_signal(sid, st) / 1048576.0))
    print("self-check:", "PASS" if allok else "FAIL")
    return 0 if allok else 1


if __name__ == "__main__":
    sys.exit(main())
