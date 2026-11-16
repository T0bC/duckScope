# ramps.py -- generates the 16-stop color ramps of docs/PLAN.md 3.7 and prints their
# contrast against the scope background #141414. Run: python3 tools/ramps.py
#
# Two kinds of ramps:
#   "banded"     diverging/rainbow ramps (Spectral, RdYlBu, PuOr, RdBu, Viridis, Heatmap):
#                OKLab lightness clamped to LMIN..LMAX so hue (= frequency) does not fake
#                loudness, chroma boosted by VIVID (user wanted brighter, Signalizer-like
#                colors), then gamut-mapped into sRGB by reducing chroma only.
#   "sequential" Magma, Inferno: keep their natural dark->bright lightness (bass darker,
#                highs brighter), only the dark end is cut (t from SEQ_START) so the
#                darkest stop stays visible on the dark background.
# Orientation of every ramp: t=0 bass ... t=1 highs.

LMIN, LMAX = 0.64, 0.86      # lightness band for banded ramps
VIVID = 1.3                  # chroma boost before gamut mapping
SEQ_START = 0.45             # sequential ramps start here (cut the near-black end)
FLOOR = 0.5                  # brightness floor for quiet columns (PLAN 3.7)

SRC = {
    # ColorBrewer 11-class (Cynthia Brewer, colorbrewer2.org), low freq = warm end
    "Spectral": ("banded", "9e0142 d53e4f f46d43 fdae61 fee08b ffffbf e6f598 abdda4 66c2a5 3288bd 5e4fa2"),
    "RdYlBu":   ("banded", "a50026 d73027 f46d43 fdae61 fee090 ffffbf e0f3f8 abd9e9 74add1 4575b4 313695"),
    "PuOr":     ("banded", "b35806 e08214 fdb863 fee0b6 d8daeb b2abd2 8073ac 542788"),   # white + darkest ends dropped
    "RdBu":     ("banded", "b2182b d6604d f4a582 fddbc7 d1e5f0 92c5de 4393c3 2166ac"),   # white + darkest ends dropped
    # matplotlib viridis, bass = purple -> highs = yellow
    "Viridis":  ("banded", "440154 481a6c 472f7d 414487 39568c 31688e 2a788e 23888e 1f988b 22a884 35b779 54c568 7ad151 a5db36 d2e21b fde725"),
    # "Heatmap" = Google Turbo (improved jet), reversed so bass = red, highs = blue; dark ends trimmed
    "Heatmap":  ("banded", "d93806 f36315 fe9b2d f3c63a d1e835 a4fc3b 61fc6c 24eca6 1bcfd4 39a2fc 4675ed 4145ab"),
    # matplotlib magma / inferno (sequential), bass = dark purple/red -> highs = pale yellow
    "Magma":    ("seq", "000004 0c0926 221150 400f74 5f187f 7b2382 982d80 b73779 d3436e eb5760 f8765c fd9969 febb81 fddc9e fcfdbf"),
    "Inferno":  ("seq", "000004 0d0829 280b53 470b6a 65156e 82206c 9f2a63 bb3755 d44842 e8602d f57d15 fb9b06 f9c032 f1e660 fcffa4"),
}

def s2l(c):
    c /= 255
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4

def l2s(c):
    c = max(0, min(1, c))
    return 12.92 * c if c <= 0.0031308 else 1.055 * c ** (1 / 2.4) - 0.055

def to_oklab(h):
    r, g, b = [s2l(int(h[i:i + 2], 16)) for i in (0, 2, 4)]
    l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b
    m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b
    s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b
    l, m, s = [x ** (1 / 3) for x in (l, m, s)]
    return (0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
            1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
            0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s)

def from_oklab(L, a, b):
    l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
    m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
    s = (L - 0.0894841775 * a - 1.2914855480 * b) ** 3
    return (4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
            -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
            -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s)

def ingamut(L, a, b):
    return all(-1e-4 <= x <= 1 + 1e-4 for x in from_oklab(L, a, b))

def hexof(L, a, b):
    """OKLab -> sRGB hex, reducing chroma until the color fits the sRGB gamut."""
    k = 1.0
    while not ingamut(L, a * k, b * k) and k > 0:
        k -= 0.01
    return ''.join('%02x' % round(l2s(x) * 255) for x in from_oklab(L, a * k, b * k))

BG = 0.2126 * s2l(0x14) + 0.7152 * s2l(0x14) + 0.0722 * s2l(0x14)

def contrast(h, scale=1.0):
    r, g, b = [s2l(int(h[i:i + 2], 16) * scale) for i in (0, 2, 4)]
    L = 0.2126 * r + 0.7152 * g + 0.0722 * b
    return (max(L, BG) + 0.05) / (min(L, BG) + 0.05)

def sample(stops, t):
    """Linear OKLab interpolation of a stop list at t in 0..1."""
    x = t * (len(stops) - 1)
    j = min(int(x), len(stops) - 2)
    f = x - j
    return [stops[j][k] * (1 - f) + stops[j + 1][k] * f for k in range(3)]

for name, (kind, s) in SRC.items():
    stops = [to_oklab(h) for h in s.split()]
    out = []
    for i in range(16):
        if kind == "banded":
            L, a, b = sample(stops, i / 15)
            out.append(hexof(min(LMAX, max(LMIN, L)), a * VIVID, b * VIVID))
        else:
            L, a, b = sample(stops, SEQ_START + (1 - SEQ_START) * i / 15)
            out.append(hexof(L, a, b))
    print('%-8s' % name, ' '.join('#' + h for h in out))
    print('         contrast vs #141414: full >= %.1f:1, at brightness floor %.1f >= %.1f:1'
          % (min(contrast(h) for h in out), FLOOR, min(contrast(h, FLOOR) for h in out)))
