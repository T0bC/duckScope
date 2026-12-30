# duckScope

[![Latest release](https://img.shields.io/github/v/release/T0bC/duckScope?label=release)](https://github.com/T0bC/duckScope/releases/latest)
[![License: GPL-3.0](https://img.shields.io/github/license/T0bC/duckScope)](LICENSE)
[![Ableton Live 12](https://img.shields.io/badge/Ableton%20Live-12-black)](#requirements)
[![Max for Live](https://img.shields.io/badge/Max%20for%20Live-device-blueviolet)](#requirements)
[![Platform: macOS tested](https://img.shields.io/badge/platform-macOS%20tested-lightgrey)](#requirements)
[![Demo](https://img.shields.io/badge/demo-in%20your%20browser-c76a00)](https://t0bc.github.io/duckScope/)

A Max for Live audio effect for Ableton Live 12: a **beat-synced, frequency-coloured oscilloscope** with a **drawable beat / sidechain / MIDI ducker** and an **oversampled clipper** on top of it.

<p align="center">
  <a href="https://t0bc.github.io/duckScope/"><img src="site/media/duckscope-hero.gif" width="548" alt="duckScope: a bass line ducked by the kick on the sidechain, the duck shape drawn on the scope"></a>
</p>

**[Try the demo in your browser](https://t0bc.github.io/duckScope/)**: the real scope drawing code on precomputed data, no Live needed. **[Download the latest release](https://github.com/T0bC/duckScope/releases/latest)**.

## Background

duckScope is not a new kind of tool. Each of its parts already exists as an established plugin, and I used these side by side before duckScope:
- **Beat-synced, frequency-coloured scope:** [Signalizer](https://github.com/jthorborg/signalizer) and much more.
- **Drawn ducking / volume shapes:** [LFO Tool](https://xferrecords.com/products/lfo-tool) (Xfer Records), [Duck](https://deviousmachines.com/) (Devious Machines), [Duck Buddy](https://slynk.net/product/duck-buddy-2/) (Slynk, Max for Live).
- **Clipping:** [Free Clip](https://www.vennaudio.com/free-clip/) (Venn Audio).

What duckScope adds is the combination in one Max for Live device:
- **One beat clock** for scope and ducker: the duck shape is drawn on the waveform it ducks, and the sidechain sits in the same view.
- **Free and open source** (GPL-3.0).

**DISCLAIMER**: This device was build with the help of Claude Code.

## Overview

<p align="center">
  <img src="site/media/duckscope-tour.gif" width="900" alt="duckScope with the settings open: frequency-coloured sweep, sidechain lane, ducking and clipping">
</p>

### Scope

- **Beat-synced sweep:** restarts every `Window` (½ beat … 4 bars) with Live's transport, so every kick of a four-on-the-floor beat lands at the same x position. Phase and transient shape are easy to compare.
- **Colour = frequency content** (`Ramp`):
    + `Band Mix` (default) blends low / mid / high band energy.
    + `Band Mix Bright`: the same blend with softer red / green / azure colors and the high band boosted by 12 dB, so hats and shakers stay visible on the dark background.
    + Perceptual ramps (`Spectral`, `Viridis`, `Magma`, …) and `Mono`.
- **Views:**
    + `Draw`: `Line`, `Fill`, `Outline`.
    + `Stereo`: `Mid`, `Side`, `M+S Overlay`, `M/S Stacked`.
    + `Gain`: vertical zoom of the waveform (picture only, not the sound).
    + `Grid` (dB and time lines), `Beats` (beat / ms grid), `Ghost` (previous sweep), `Freeze`, `Playhead`.
    + `Auto` (on by default): reads the latency of the devices before duckScope (and of the sidechain source) from Live, so the scope and the `Beat` trigger line up with the beat wherever duckScope sits. It follows changes in the set (devices added, removed or moved, latencies, routing) within about a quarter of a second; with several duckScope instances only one of them reads the set for all. The scope shows it top left (`PDC 335 smp (7.0 ms)`).
    + `Offset` (ms): trim on top of `Auto`. Use it when Delay Compensation is off in Live's Options menu (then switch `Auto` off). Cmd-click (Ctrl-click on Windows) a transient to snap it to the grid.
    + Hover readout with a pinnable level line.
    + Zoom: Option+drag (Alt+drag on Windows) a rectangle; Option/Alt-click steps back, Option/Alt-double-click resets.
- **Level meter** (lower right of the scope), measured on what the scope shows:
    + Peak (held 2 s, red above 0 dBFS), RMS (300 ms), short-term LUFS (3 s, ITU-R BS.1770).
    + `Meter` menu: `No Meter`, `Meter` (default), `Meter + Shade` (dark background behind the numbers).
- **Menu buttons:** `Duck`, `Clip`, `Big`, `...`
    + `...` opens the settings in three groups to the right: Scope, Duck, Clip. The device grows wider, the scope keeps its size.
    + `i` (top right of the settings) opens the duckScope page in your browser.
    + `Big` opens a large, resizable, floating window with a second copy of the scope.

### Sidechain

- **Trigger menu:** `Beat` / `Audio` / `MIDI`.
- `From` picks the track for Audio and MIDI.
- `Tap`: where on that track the signal is taken (`Pre FX` / `Post FX` / `Post Mixer`).
- **Audio** sidechain is drawn in the scope:
    + On top of the track or in its own lane above it (`SC View`).
    + Own colour ramp (`SC Ramp`), so you can see how kick and bass interact.
- **MIDI** sidechain is not drawn; its notes trigger the ducker.

### Ducker

- The yellow line on the scope is the duck shape: top (red 0 dB line) = full level, bottom = silence, length = one `Window`.
- **Edit the shape on the scope:**
    + Click to add a point, drag to move it, double-click to delete it.
    + Drag the middle handle of a segment to bend it (gentle to near-vertical snap), double-click it to straighten the segment.
    + Smoothing is automatic, to avoid clicks.
    + Points snap to 1/16 of the `Window`; hold Shift for free placement.
- **Trigger:**
    + `Beat` plays the shape in sync with the scope (what you see is what you hear).
    + `Audio` restarts it on every sidechain hit above `Threshold` (one trigger per kick, even for long 808s).
    + `MIDI` restarts it on every note-on.
- **Amount:**
    + `Depth`: master amount.
    + `Lo` / `Hi`: how far the lows / highs below / above `X-Over` (40 to 500 Hz, default 160 Hz) are ducked.
    + `Lo` = `Hi`: nothing is split (no filter, no phase shift), `X-Over` is greyed out. `Lo` ≠ `Hi`: Linkwitz-Riley crossover.
- **Settings group Duck:**
    + `Threshold` (Audio trigger), `Scope shows` (before / after ducking), `Ducks` (`Mid+Side` / `Mid` / `Side`: which part of the stereo sound is ducked).
    + `Slope`: `12`, `24` (default) or `48` dB per octave.
    + `Linear` (fourth `Slope` option): FFT split without phase shift (2/3-octave transition); `Lo` and `Hi` add back up to exactly the input. Adds about 91 ms of latency (4367 samples at 48 kHz; slightly more at a Live buffer below 64 samples, 4399 at 32) only while selected; switching re-aligns the tracks in Live (one click).
- **Shape menu:**
    + Factory shapes: `Step` (default), `Pump`, `Late Snap`, `Kick Tight`, `Dip`, `Click`, `Soft`, `Gate 1/4`.
    + 4 user slots shared by all your Live sets (`Save to` / `Clear User N`; stored in `~/Music/duckScope-shapes.json`).
    + Shows the current shape's name (`Custom` after an edit). The shape is saved with the Live set.
- **Lookahead:** the audio is delayed by 335 samples (about 7 ms at 48 kHz: 256 ducker lookahead + 79 clipper oversampling and true-peak limiter), reported to Live as latency and compensated. Always on, also with `Duck` and `Clip` off.
- **Latent devices before duckScope** (plug-ins, another duckScope, a track before Main): Live delays the audio but not the beat clock a device reads. `Auto` adds that delay back: track, group, return, Main and rack chains.

### Clipper

- `Clip` (always after the ducker) cuts audio above `Threshold` (−30 to 0 dB, default −6). Off = the audio passes unchanged, with the same latency.
- **On the scope:**
    + Dashed orange lines at ± `Threshold`, the cut-off part of the waveform in red.
    + Drag the value tab (upper line, left edge) to set `Threshold`.
- **Settings group Clip:**
    + `Curve`: `Hard` (flat top, cleanest for short transients), `Soft Knee`, `Cubic`, `Quintic`, `Tanh`.
    + `OS` (oversampling): `Off`, `2x`, `4x` (default), `8x`. Higher = less aliasing, more CPU; the latency stays the same.
    + `Delta` plays only what the clipper removes.
    + `Link` (only with `Ducks` = `Mid+Side`): one gain for left and right, keeps the stereo image. With `Ducks` = `Mid` or `Side` only that part is clipped.
    + `TP Safe` (default on): true-peak limiter after the clipper, so the output never goes above `Threshold` in dBTP.
- **Meter:** while `Clip` is on it adds CLIP (dB cut, held) and TP (output true peak in dBTP).

### Live integration

- `Gain`, `Depth`, `Threshold`, `Lo`, `Hi`, `X-Over` and `Clip Thresh` can be modulated in clip envelopes (bipolar).
- Push: three banks, *Duck*, *Options* and *Clip* (the scope is not shown on Push).

## Update check

- Once per Live session the device asks GitHub for the newest duckScope release number (plain request; nothing about you or your set is sent).
- Newer release: a dot appears on the `...` button and on the `i` icon; the icon then opens the releases page.
- Offline or no answer: nothing happens.

## Requirements

- Ableton Live 12 Suite (or Standard with Max for Live). Developed with Live 12.4 and bundled Max 9.1.
- macOS is the tested platform. Windows is untested.

## Install

### Frozen release

Release builds are frozen: everything is inside the `.amxd`.

1. Download `duckScope.amxd` from a release and put it into your user library.
2. Drag it onto an audio track in Live.

### From source

1. Clone the repository and use the folder as is.
    + Keep the folder together: the device loads its JavaScript files (`*.js`, `js/`) from next to `duckScope.amxd`.
2. Drag `duckScope.amxd` onto an audio track in Live.

## Building from source

The `.amxd` is generated. Never edit it by hand: edit the sources and pack.

### Build

Run from the repository root:

```sh
python3 tools/amxd.py unpack       # duckScope.amxd -> src/patch/ (only after saving the device in Max)
# edit src/patch/sections/*.json, *.js, js/**/*.js, gen/*.genexpr
python3 tools/amxd.py pack         # sources -> duckScope.amxd (runs lint)
python3 tools/run_tests.py         # regression test, must report 0 diffs
python3 tools/amxd.py check        # split + merge + pack of the device must be byte-identical
```

### Patch source

Start with `src/patch/README.md`.

- **Files:**
    + `src/patch/sections/NN_<name>.json`: boxes and patchlines, one per line.
    + `sections.json`: which box belongs to which section. `order.json`: original box and line order.
    + Details: header of `tools/amxd.py`.
- **Query it** without opening whole files: `python3 tools/patch.py show <id|varname>`, `find <text>`, `wires <id>`, `section [name]`, `next-id`.
- **gen~ code:** `pack` pastes `gen/*.genexpr` into the gen~ codebox (`// @include`, including per-instance copies with `as side` / `as sc`).

### Test

- **Needs:** macOS `jsc` (JavaScriptCore).
- **Checks:**
    + `run_tests.py` replays the scope's drawing commands against `test/golden/regression.json`.
    + It runs the sidechain menu test (mock Live API) and the unit tests for the shape model, clip overlay, `ui_dim` and linear crossover.
- **Update:** `--update` rewrites the golden file, only for intended visual changes.

### Try it in Live

- **After changes:**
    + Patch or gen~ code: delete and re-add the device.
    + A file in `js/`: re-save `scope_view.js` or re-add the device.
- **Console output:** set `DEBUG` to `true` near the top of `scope_view.js`, `sc_routing.js`, `pdc_scan.js`, `ui_dim.js`, `xover_linear.js` or `update_check.js`.

### Optional extras

#### Readable diffs

- Applies to `.amxd` / `.maxpat`. `.gitattributes` is in the repo.
- Add the `textconv` drivers from Ableton's [maxdiff](https://github.com/Ableton/maxdevtools/tree/main/maxdiff) README to your `.git/config`.

#### Demo page

`site/index.html` opens from the file system, no server needed. It runs the device's own scope drawing code in the browser on precomputed data, with an HTML copy of the device controls.

- **Setup (once):**
    + `conda env create -f environment.yml`
    + `conda run -n m4l-dev python -m playwright install chromium` (only needed for `record_demo.py`)
- **Rebuild:** `python3 tools/build_site.py` copies the drawing code and Info texts into `site/device/` (rerun after changing `scope_view.js`, `js/` or the patch).
- **Data:** `conda run -n m4l-dev python tools/demo_data.py` regenerates `site/data/` (`--perc <loop.wav>` / `--kick <kick.wav>`: optional samples of your own).
- **Animations:** `conda run -n m4l-dev python tools/record_demo.py` re-records the README animations in `site/media/` from the demo page (headless Chromium via Playwright).

## Project layout

| Path | Contents |
|---|---|
| `duckScope.amxd` | the device (built by `tools/amxd.py pack`) |
| `src/patch/` | editable patch source, split into sections (`sections/`, `sections.json`, `order.json`, `patcher.json`, `parameters.json`) |
| `scope_view.js`, `js/scope/`, `js/color/` | v8ui scope renderer: entry + modules (columns, tiles, grid, hover, lanes, overlays, meter, rectangle zoom, colour) |
| `js/shape/` | duck shape model (points, curves, factory shapes, snap) |
| `sc_routing.js` | sidechain From / Tap menus via the Live API |
| `pdc_scan.js` | Auto offset: latency of the devices before duckScope, read from the Live API when the set changes (observers, one instance scans for all, no polling) |
| `ui_dim.js` | greys out controls that currently have no effect |
| `xover_linear.js`, `duck_split~.maxpat` | Linear split (FFT mask, latency) |
| `info_icon.js`, `update_dot.js`, `update_check.js` | i icon, update dot, once-per-session release check |
| `gen/` | gen~ code: analysis (beat clock with auto offset + Offset trim, band split, columns), ducker, oversampled clipper + true-peak limiter, level meter |
| `tools/` | `amxd.py` (unpack / pack / lint / check), `patch.py` (patch query), `run_tests.py`, `build_site.py` + `demo_data.py` + `record_demo.py` (demo page, README animations), `ramps.py`, `meter_model.py`, `clip_model.py` (clipper filters and curves, `--emit` writes the gen~ coefficients), `xover_model.py` + `linear_model.py` (offline crossover models), `flatten_js.py` (flat-module fallback) |
| `site/` | browser demo page: `index.html`, `shim.js` (Max drawing API on an HTML canvas), `demo.js` (beat clock, ducker / clipper approximation), `ui.js` + `style.css` (device controls), generated `device/` and `data/`, README animations in `media/` |
| `test/` | mocks, fixtures, regression scenarios, golden file, unit tests, offline checks (`clip_stream_check.py`, `phase/` notebook) |
| `templates/` | default Max box JSON used when adding objects |
| `environment.yml` | conda env `m4l-dev` for the Python tools |

## Contributing

Issues and pull requests are welcome. Please:
- Run `python3 tools/run_tests.py` and `python3 tools/amxd.py lint`, and include the result in the PR.
- Follow Ableton's [Max for Live production guidelines and patch code standard](https://github.com/Ableton/maxdevtools).
- Comments:
    + Every file gets a header comment (what / why), every function a comment.
    + Comments explain why, not the history of a change (that is what git is for).
    + Every patch section starts with a Max comment box.
- Copy box JSON from `templates/` or existing boxes instead of writing Max JSON by hand.
- No tracking or telemetry. The only network use is the update check (lint rejects everything else).
- No code from other people's devices.
- Keep existing parameters compatible (see below).

## Versioning and compatibility

- **Versions** are `YYYY.N`: the year of the release, then a counter that restarts each year (`2026.1`, `2026.2`, then `2027.1`), so you can see at a glance how recent a version is. Each release is a Git tag with a GitHub release and release notes.
- **Your Live sets keep loading the same way after an update:**
    + Parameter names are never renamed or removed; enum items are never reordered (new items go at the end).
    + New parameters default to the previous behaviour.
    + If a release ever has to break this, its release notes start with **BREAKING** and say what to check in existing sets.

## Credits

- The *Band Mix* colour model is inspired by the "spectral energy" mode of the [Signalizer](https://github.com/jthorborg/signalizer) oscilloscope (GPL-3, Janus Thorborg).
- Colour ramps are based on [ColorBrewer](https://colorbrewer2.org) (Cynthia Brewer), matplotlib's viridis / magma / inferno, and Google's Turbo.

## License

GPL-3.0, see [LICENSE](LICENSE).
