# duckScope

A Max for Live audio effect for Ableton Live 12: a **beat-synced, frequency-coloured oscilloscope**, with a **drawable beat / sidechain / MIDI ducker** on top of it.

> **Status: work in progress.** Scope, sidechain input, full-band ducker (with lookahead), the Lo / Hi split (12 / 24 / 48 dB and Linear) and the clipper work. Expect changes before the first release.

## What it does

**Scope** (working)
- The sweep restarts every *window* (½ beat … 4 bars) in sync with Live's transport. Every kick of a four-on-the-floor beat lands at the same x position, so phase and transient shape are easy to compare.
- The waveform is coloured by frequency content. *Band Mix* (the default) blends low / mid / high band energy; there are also perceptual ramps (Spectral, Viridis, Magma, …) and Mono.
- Draw modes: Line, Fill, Outline. Also a dB grid, a beat / ms grid, a hover readout with a pinnable level line, Ghost (previous sweep), Freeze and Offset.
- Stereo views: Mid, Side, M+S Overlay, M/S Stacked.
- **Level meter** in the lower right corner of the scope: Peak (held 2 s, red above 0 dBFS), RMS (300 ms) and short-term LUFS (3 s, ITU-R BS.1770 K-weighting), measured on the signal the scope shows (*Scope shows*: before or after ducking). *Meter* menu (Set, group Scope): No Meter, Meter (default), Meter + Shade (soft dark background behind the numbers).
- Follows Live's colour themes. The scope canvas itself stays dark on purpose (the frequency colours need a dark background); switching the device off dims the whole device, scope included.
- **...** (last button of the strip) opens the settings in three groups to the right, Scope, Duck and Clip: the device grows wider and the scope keeps its full size. Click again to close them. The **i** icon (top right of the settings) opens the duckScope page in your browser. A device always opens with the settings closed. Controls that currently have no effect (for example Depth, Lo, Hi and Slope while Duck is off, or the Clip options while Clip is off) are greyed out but stay editable.
- **Big View**: the *Big* button (top of the strip, between Clip and ...) opens a large, resizable, floating window with a second copy of the scope. It follows every setting of the device (Window, Gain, Ramp, Stereo, Sidechain ...) and keeps its own hover readout and pinned level line. Close it with the window's close button.

**Sidechain** (working)
- One source, chosen in the strip right of the scope: **Beat / Audio / MIDI**. For Audio and MIDI, pick the track in the menu below (tracks, return tracks and Main only; hardware inputs and the device's own track are hidden). Tap (Pre FX / Post FX / Post Mixer, where on that track the signal is taken) sits below it, then the Shape menu.
- Audio sidechain is drawn in the scope, on top of the track (default) or in its own lane above it (SC View), with its own colour ramp (SC Ramp), so you can see how kick and bass interact. On top of the track it gets a thin dark outline, so it stays readable over a busy waveform.
- MIDI sidechain is not drawn; its notes trigger the ducker.

**Ducker** (working, full band or Lo / Hi split)
- **Duck** (on / off, in the strip) switches the ducker. While it is on, the yellow line on the scope is the duck shape: top (on the red 0 dB line) = full level, bottom = silence. Its length is one Window.
- Edit the shape on the scope: click to add a point, drag to move it, drag the small middle handle of a segment to bend it (from gentle to a near-vertical snap), double-click a point to delete it or a middle handle to straighten the segment. Points snap to 1/16 of the Window; hold Shift for free placement.
- Trigger menu (next to "Sidechain" in the strip): **Beat** plays the shape in sync with the scope (what you see is what you hear); **Audio** restarts it on every sidechain hit above Threshold (onset detector, one trigger per kick even for long 808s); **MIDI** restarts it on every note-on.
- **Depth** bar (strip) is the master amount; **Lo** and **Hi** dials set how far the lows and the highs below / above **X-Over** (40 to 500 Hz, default 160 Hz) are ducked. While Lo and Hi are equal nothing is split (no filter, no phase shift) and X-Over is greyed out; when they differ, a Linkwitz-Riley crossover splits the sound, with a 20 ms crossfade so moving a dial never clicks. **Slope** (Set, group Duck): 12, 24 or 48 dB per octave, default 24.
- Threshold, Scope shows (scope shows the track before or after ducking) and Ducks (Mid+Side / Mid / Side: which part of the stereo sound is ducked) are in the settings (...), group Duck.
- **Lookahead:** duckScope delays its audio by 335 samples (about 7 ms at 48 kHz: 256 for the ducker lookahead, 79 for the clipper's oversampling filters and true-peak limiter) and reports this as device latency, so Live compensates it. The duck is fully down when the kick arrives, with no transient leaking through. The latency is always there, also with Duck and Clip off.
- **Shape** menu: factory shapes (Step (default), Pump, Late Snap, Kick Tight, Dip, Click, Soft, Gate 1/4), plus 4 user slots shared by all your Live sets (Save to User N / Clear User N; stored in `~/Music/duckScope-shapes.json`). The menu shows the name of the current shape ("Custom" after an edit). The current shape is saved with the Live set.
- **Help:** turn on Live's Info View and hover a control for a short description.
- **Live integration:** Gain, Offset, Depth, Threshold, Lo, Hi, X-Over and Clip Thresh can be modulated in clip envelopes (bipolar). On Push the audio controls come in three banks, *Duck*, *Options* and *Clip* (the scope is not shown on Push). The device prints nothing to the Max Console in normal use.
- **Linear** (fourth Slope option): FFT-based split with no phase shift around X-Over (fixed 2/3-octave transition); Lo and Hi add back up to exactly the input. It adds about 91 ms of latency (4367 samples at 48 kHz) only while selected; switching re-aligns the tracks in Live (one click).

**Clipper** (working, after the ducker)
- **Clip** (on / off, in the strip) cuts short peaks (hats, clicks, kick transients) above **Threshold** (−30 to 0 dB, default −6; set it with the value tab on the scope, or by automation, modulation and Push). Off = the audio passes unchanged, with the same latency.
- On the scope: dashed orange lines at ± Threshold, the cut-off part of the waveform in red, and a small value tab on the upper line at the left edge. Drag the tab up or down to set Threshold right on the scope; the new value applies when you release the mouse (one undo step). It works with Duck on or off and in the Big View.
- **Curve:** Hard (flat top, cleanest for short transients), Soft Knee, Cubic, Quintic, Tanh (round the edge, bend a little below the threshold).
- **OS** (oversampling): Off, 2x, 4x (default), 8x. Higher = less aliasing, more CPU. Switching never changes the latency.
- **Delta** plays only what the clipper removes. **Link** (only with Ducks = Mid+Side): one gain for left and right, keeps the stereo image; otherwise greyed out. With Ducks = Mid or Side only that part of the stereo sound is clipped.
- **TP Safe** (default on): a true-peak limiter after the clipper, so the output never goes above Threshold in dBTP (true peak = the level between the samples).
- While Clip is on the level meter adds two rows: CLIP (how many dB are cut, held) and TP (output true peak in dBTP).

**Update check**
- Once per Live session the device asks GitHub for the number of the newest duckScope release (a plain request; nothing about you or your set is sent). When a newer release exists, a dot appears on the **...** button and on the **i** icon; the icon then opens the releases page. Offline, or no answer: nothing happens.

## Requirements

- Ableton Live 12 Suite (or Standard with Max for Live). Developed with Live 12.4 and bundled Max 9.1.
- macOS is the tested platform. Windows is untested.

## Install

1. Download `duckScope.amxd` from a release, or clone the repository and use the folder as is.
2. Drag it onto an audio track in Live.

All device files sit next to `duckScope.amxd` (`scope_view.js`, `sc_routing.js`, `js/`). Keep the folder together. Release builds may ship as a frozen device instead.

## Building from source

The `.amxd` is generated. Never edit it by hand: edit the sources and pack.

```sh
python3 tools/amxd.py unpack       # duckScope.amxd -> src/patch/ (only after saving the device in Max)
# edit src/patch/sections/*.json, scope_view.js, js/**/*.js, gen/*.genexpr
python3 tools/amxd.py pack         # sources -> duckScope.amxd (runs lint)
python3 tools/run_tests.py         # regression test, must report 0 diffs
python3 tools/amxd.py check        # split + merge + pack of the device must be byte-identical
```

- The patch source is split by concern (start with `src/patch/README.md`): `src/patch/sections/NN_<name>.json` hold the boxes and patchlines (one per line), `sections.json` says which box belongs to which section, `order.json` keeps the original box and line order. A new box goes into a section file and into `sections.json`. Details: header of `tools/amxd.py`.
- `python3 tools/patch.py show <id|varname>`, `find <text>`, `wires <id>`, `section [name]`, `next-id` query the patch source without opening whole files.
- `pack` pastes `gen/*.genexpr` into the gen~ codebox (`// @include`, including per-instance copies with `as side` / `as sc`).
- `run_tests.py` needs macOS `jsc` (JavaScriptCore). It replays the scope's drawing commands against `test/golden/regression.json` and runs the sidechain menu test (`test/sc_routing_test.js`, mock Live API). Use `--update` only for intended visual changes.
- Diagnostic Console output: set `DEBUG` to `true` near the top of `scope_view.js`, `sc_routing.js` or `xover_linear.js`.
- Optional, readable diffs of `.amxd` / `.maxpat` files: `.gitattributes` is in the repo; add the `textconv` drivers from Ableton's [maxdiff](https://github.com/Ableton/maxdevtools/tree/main/maxdiff) README to your `.git/config`.
- After changing the patch or gen~ code, delete and re-add the device in Live. After editing a file in `js/`, re-save `scope_view.js` or re-add the device.
- **Demo page** (`site/index.html`, opens from the file system, no server needed): it runs the device's own scope drawing code in the browser on precomputed data, with an HTML copy of the device controls. `python3 tools/build_site.py` copies the device's drawing code and Info texts into `site/device/` (rerun after changing `scope_view.js`, `js/` or the patch). `conda run -n m4l-dev python tools/demo_data.py` regenerates the signal data in `site/data/` (`--perc <loop.wav>` adds an optional 123 BPM drum loop of your own).

## Project layout

| Path | Contents |
|---|---|
| `duckScope.amxd` | the device (built by `tools/amxd.py pack`) |
| `src/patch/` | editable patch source, split into sections (`sections/`, `sections.json`, `order.json`, `patcher.json`, `parameters.json`) |
| `scope_view.js`, `js/scope/`, `js/color/` | v8ui scope renderer (entry + modules) |
| `sc_routing.js` | sidechain From / Tap menus via the Live API (device's sidechain audio input and MIDI input) |
| `js/shape/` | duck shape model (points, curves, factory shapes, snap) |
| `gen/` | gen~ analysis (beat clock, band split, column writer), ducker (trigger, shape playback, gain), oversampled clipper + true-peak limiter (curve functions and filter coefficients generated by `tools/clip_model.py --emit`) and level meter |
| `tools/` | `amxd.py` (unpack / pack / lint / roundtrip / check), `patch.py` (patch query), `run_tests.py`, `build_site.py` + `demo_data.py` (demo page), `ramps.py`, `meter_model.py` (K-weighting check), `clip_model.py` (clipper filters, curves, alias checks) |
| `site/` | browser demo page: `index.html`, `shim.js` (Max drawing API on an HTML canvas), `demo.js` (beat clock, ducker / clipper approximation), `ui.js` + `style.css` (device controls), generated `device/` and `data/` |
| `test/` | mocks, fixtures, regression scenarios, golden file |
| `templates/` | default Max box JSON used when adding objects (incl. `p`, `pcontrol`, `send`, `receive`, `inlet`, `thispatcher`) |

## Contributing

Issues and pull requests are welcome. Please:
- Run `python3 tools/run_tests.py` and `python3 tools/amxd.py lint`, and include the result in the PR.
- Follow Ableton's [Max for Live production guidelines and patch code standard](https://github.com/Ableton/maxdevtools).
- Give every file a header comment (what / why) and every function a comment; comments explain why, not the history of a change (that is what git is for). Label each patch section with a Max comment box.
- Copy box JSON from `templates/` or existing boxes instead of writing Max JSON by hand.
- Add no tracking or telemetry; the only network use is the update check (lint rejects everything else), and no code from other people's devices.
- Keep existing parameters compatible (see below).

## Versioning and compatibility

Versions are `YYYY.N`: the year of the release, then a counter that restarts each year. For example, `2026.1` and `2026.2` are the first and second releases of 2026, and `2027.1` is the first of the next year. So you can see at a glance how recent a version is. Each release is a Git tag (`2026.1`) with a GitHub release and release notes.

Live sets store device parameter values. To keep your sets loading the same way after an update:
- existing parameter names are never renamed or removed, and enum items are never reordered (new items go at the end)
- new parameters default to the previous behaviour
- if a release ever has to break this, its release notes start with **BREAKING** and say what to check in existing sets

## Credits

- The *Band Mix* colour model is inspired by the "spectral energy" mode of the [Signalizer](https://github.com/jthorborg/signalizer) oscilloscope (GPL-3, Janus Thorborg). It is a re-implementation, no code was copied.
- Colour ramps are based on [ColorBrewer](https://colorbrewer2.org) (Cynthia Brewer), matplotlib's viridis / magma / inferno, and Google's Turbo.

## License

GPL-3.0, see [LICENSE](LICENSE).
