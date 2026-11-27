"""Record the README animations (GIF + animated WebP) from site/index.html.

GitHub renders no JavaScript, so the demo page is captured as looping images instead. The page is opened with
the #record hash: its clock then advances only through DUCKDEMO.recordStep(ms), so every frame is exact and none
is dropped. Each frame is an element screenshot of the device (title bar included), assembled with Pillow.

Usage: conda run -n m4l-dev python tools/record_demo.py [--fps 25] [--scale 2] [--out site/media] [--only hero|tour]
Needs: pip install playwright pillow; python -m playwright install chromium (see environment.yml).
"""
import argparse
import io
import pathlib

from PIL import Image
from playwright.sync_api import sync_playwright

ROOT = pathlib.Path(__file__).resolve().parent.parent

# Scenario hero: closed device, sidechain-triggered Pump duck on Bass, eight beats.
HERO = {"signal": "bass", "scTrack": "kick", "shape": "Pump", "set": {"Draw": 0, "Ramp": 0, "Window": 1, "SCSource": 1,
        "SCView": 1, "Duck": 1}, "mark": []}


def apply_hero(page):
    """Apply the hero settings and close the settings groups."""
    page.evaluate("t => { DUCKUI.runTour(t); DUCKUI.setOpen(false); }", HERO)


def wait_data(page):
    """Wait until the signal, sidechain and trigger data the current settings need are loaded."""
    page.wait_for_function(
        "() => { const s = DUCKDEMO.state; return s.sig && (s.scId === 'none' || s.sc) && (!s.trkId || s.trk); }")


def grab(page, el, step_ms, n):
    """Step the demo clock n times by step_ms; return the device screenshots as PIL images (when el is given)."""
    frames = []
    for _ in range(n):
        page.evaluate("ms => DUCKDEMO.recordStep(ms)", step_ms)
        if el is not None:
            frames.append(Image.open(io.BytesIO(el.screenshot())).convert("RGB"))
    return frames


def save(frames, out, name, fps):
    """Write frames as <name>.gif (shared adaptive palette, optimised) and <name>.webp (lossy, q 80)."""
    dur = round(1000 / fps)
    # One palette from a sample of all frames keeps the colours stable from frame to frame.
    sample = frames[:: max(1, len(frames) // 12)]
    w, h = sample[0].size
    sheet = Image.new("RGB", (w, h * len(sample)))
    for i, f in enumerate(sample):
        sheet.paste(f, (0, i * h))
    pal = sheet.quantize(colors=255, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE)
    q = [f.quantize(palette=pal, dither=Image.Dither.NONE) for f in frames]
    gif = out / (name + ".gif")
    q[0].save(gif, save_all=True, append_images=q[1:], duration=dur, loop=0, optimize=True, disposal=1)
    webp = out / (name + ".webp")
    frames[0].save(webp, save_all=True, append_images=frames[1:], duration=dur, loop=0, quality=80, method=4)
    return gif, webp


def record(page, name, segments, out, fps, bars_per_seg, still):
    """Record one scenario. segments: list of callables applying the settings of each segment (in order)."""
    el = page.locator("#devwrap")
    frames = []
    for seg in segments:
        seg(page)
        wait_data(page)
        s = page.evaluate("() => DUCKDEMO.state.sig.bpm")
        dur = bars_per_seg * 4 * 60000 / s
        n = round(dur * fps / 1000)
        step_ms = dur / n                                  # a whole number of frames per bar(s): the loop is seamless
        loop_beats = page.evaluate("() => DUCKDEMO.state.sig.loopBeats")
        grab(page, None, step_ms, round(loop_beats * 60000 / s * fps / 1000))   # warm-up: one full loop
        frames += grab(page, el, step_ms, n)
    frames[len(frames) // 2].save(out / (name + ".png"))
    return frames, still


def main():
    """Parse the options, run the scenarios and print file sizes."""
    ap = argparse.ArgumentParser()
    ap.add_argument("--fps", type=int, default=25)
    ap.add_argument("--scale", type=float, default=2)
    ap.add_argument("--out", default="site/media")
    ap.add_argument("--only", choices=["hero", "tour"])
    a = ap.parse_args()
    out = pathlib.Path(a.out)
    if not out.is_absolute():
        out = ROOT / out
    out.mkdir(parents=True, exist_ok=True)
    url = (ROOT / "site" / "index.html").as_uri() + "#record"
    with sync_playwright() as pw:
        br = pw.chromium.launch()
        for name in ["hero", "tour"]:
            if a.only and a.only != name:
                continue
            ctx = br.new_context(viewport={"width": 1300, "height": 900}, device_scale_factor=a.scale)
            page = ctx.new_page()
            page.goto(url)
            page.wait_for_function("() => window.DUCKDEMO && DUCKDEMO.recording && DUCKDEMO.state.sig")
            # no pulse outlines, no hover Info, no debug line in the frames
            page.add_style_tag(content=".pulse{animation:none!important;outline:none!important}#debug{display:none!important}")
            if name == "hero":
                segs = [apply_hero]
                bars = 2   # 8 beats = 8 sweeps of the 1-beat window
            else:
                segs = [(lambda i: lambda p: (p.evaluate("i => DUCKUI.applyTour(i)", i)))(i) for i in range(4)]
                bars = 1
            frames, _ = record(page, "duckscope-" + name, segs, out, a.fps, bars, None)
            gif, webp = save(frames, out, "duckscope-" + name, a.fps)
            print(name, len(frames), "frames", a.fps, "fps scale", a.scale,
                  "gif %.2f MB" % (gif.stat().st_size / 1e6), "webp %.2f MB" % (webp.stat().st_size / 1e6))
            ctx.close()
        br.close()


if __name__ == "__main__":
    main()
