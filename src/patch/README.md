# src/patch — the device patch, split by concern

`duckScope.amxd` is a Max patch (JSON) with a small binary header. This folder is that patch, split into
files you can read, diff and grep. `python3 tools/amxd.py pack` merges it back into the device;
`python3 tools/amxd.py unpack` splits the device into it again (only needed after saving in the Max editor).

## Max basics in 30 seconds

- A patch is a list of **boxes** (objects like `metro 50`, UI controls, comments) and **patchlines**
  (wires from an outlet of one box to an inlet of another).
- Every box has an **id** like `obj-91`. Max assigns it when the box is created. It has **no meaning**:
  it is just how patchlines name their ends. `obj-22:0 -> obj-23:0` = outlet 0 of `obj-22` into inlet 0 of
  `obj-23`.
- Boxes that are scripted or are UI controls also have a **varname** (`scopeView`, `Window`, `ovToggle`).
  That is the readable name; use it where you can.
- To find out what an id is, don't search the files by hand:

```sh
python3 tools/patch.py show obj-91       # section + full box JSON (also: show scopeView)
python3 tools/patch.py wires obj-91      # what goes in and out, with the box at the other end
python3 tools/patch.py find "prepend"    # boxes containing a text
python3 tools/patch.py section           # all sections with box / line counts
python3 tools/patch.py section buffers   # the boxes and lines of one section
python3 tools/patch.py next-id           # free id for a new box
```

## Files

| File | What it is | Edit it? |
|---|---|---|
| `sections/NN_<name>.json` | the boxes and patchlines of one concern, **one per line** (a box = one grep hit). A patchline sits in the section of its **source** box. Each section starts with a Max comment box that says what it does. | **yes** — this is where patch changes happen |
| `sections.json` | manifest: which box id belongs to which section. Section order = file number `NN`. | yes, when you add / move / delete a box |
| `order.json` | **generated** by `unpack`: the box order (= z-order, which box is drawn on top) and the patchline order of the device, so `pack` rebuilds it byte for byte. | **no** — new boxes / lines need no entry, deleted ones are ignored |
| `patcher.json` | patcher-level settings (window size, latency, fonts, ...). `"@sections"` / `"@parameters.json"` mark where boxes, lines and the parameter table are put back. | rarely |
| `parameters.json` | Live parameter table (box id -> parameter names) and `parameterbanks` (Push / control surface pages). | when you add a Live parameter |

The `"_about"` key at the top of `sections.json` and `order.json` is a note for readers; the tools ignore it.

## Sections

| Section | Concern |
|---|---|
| `audio_io` | `plugin~` / `plugout~`: main input -> gen~ -> ducked output (gen~ out2 / out3 into `plugout~`, Phase 6; equals the input while Duck is Off); sidechain enters here |
| `transport_sync` | `plugphasor~` + `plugsync~`: Live's beat clock and tempo into the analysis |
| `analysis_gen` | the `gen~` analysis box; its code lives in `gen/*.genexpr` (the box only holds `// @include gen/analysis.genexpr`) |
| `buffers` | `buffer~` objects (scope columns, meta, Phase 9 `---xmask`) + the load-time messages that bind their names |
| `scope_view` | the `v8ui` scope (`scope_view.js`), its redraw timer, and `send ---view` / `receive ---view` (every message for the scope goes through that pair, so the Big window gets it too) |
| `view_controls` | scope options (Window, Gain, Draw, Ramp, Stereo, ...) -> `prepend` -> gen~ / v8ui |
| `settings_toggle` | the Set button: opens / closes the settings area and widens the device (`setwidth 874 / 548` -> live.thisdevice obj-320; live.thisdevice ready / preset load -> Set closes). Scope never shrinks (Phase 6c) |
| `settings_pages` | show / hide / park messages of the Scope sidechain-display and Duck settings groups (Phase 6c: no pages any more; the `Settings Page` live.tab parameter stays, permanently hidden) |
| `sidechain_routing` | From / Tap menus, filled by `sc_routing.js` via the Live API |
| `sidechain_source` | sidechain source (Beat / Audio / MIDI, a live.menu "Trigger" on the heading row since Phase 8), Duck switch, `live.thisdevice`, `midiin` |
| `sidechain_display` | SC View and SC Ramp (how the sidechain is drawn) |
| `big_view` | the Big button -> `pcontrol` -> `p bigview` subpatcher (its own window with a second scope v8ui, fed by `receive ---view`; window set up by `thispatcher`) |
| `ducker` | Phase 6 (+ Phase 8: Lo / Hi / X-Over dials obj-402/405/408, Depth label obj-410, Slope menu obj-424/425/426, X-Over dimming chain obj-411..423 (pak / expr == / sel -> theme-token queries -> live.colors -> route -> prepend attr -> dkXover)): drawable ducker wiring: Duck button / SC Source tab / Depth bar (live.numbox) -> gen~ + views, the Shape preset menu, `midiin -> midiparse -> counter` MIDI trigger, hidden `pattr duckShapePts` (Blob, stores the shape points), the Duck settings group (header `duckHdrLabel`, Threshold, Scope Src labelled "Scope shows"). The DSP is `gen/ducker.genexpr`; gen~ out2 / out3 feed `plugout~`. |
| `linear_split` | Phase 9 Linear crossover (X-Over Slope item 3): `pfft~ duck_split~ 4096 4` (low band, FFT mask from `buffer~ ---xmask`, file `duck_split~.maxpat`) -> gen~ in6 / in7; `js xover_linear.js` (mask from X-Over + sample rate via `dspstate~`, reported latency 256 / 3328, pfft~ mute) fed by `buf ---xmask` at loadbang and the X-Over / Slope `prepend` boxes. Includes the TEMP Phase 9 probe (gen~ out4..6 -> `peakamp~` -> Console `duckScope-linprobe`; remove after the Live test). |

## Subpatchers

`p bigview` (section `big_view`) is a box that contains a whole patcher (boxes + lines inside the box's `"patcher"` key). Its inner
ids (`obj-1` ...) are local to it and are not listed in `sections.json`; only the `p` box itself is. Patchlines inside it live inside it.
Inspect it with `python3 tools/patch.py show bigview`-style lookups by id (`show obj-342`).

## Adding a box

1. Copy a similar box line (or one from `templates/`) into the right section file. Never write Max JSON
   from memory.
2. Give it the id from `python3 tools/patch.py next-id` and add that id to `sections.json` under the same section.
3. Add its patchlines to the section of their source box.
4. `python3 tools/amxd.py pack` — it refuses ids missing from `sections.json`, lines in the wrong section and
   duplicates, and runs lint. Then `python3 tools/run_tests.py`.
