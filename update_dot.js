/*
 * update_dot.js - v8ui: the small red update dot on the strip button.
 *
 * What: draws nothing until `update 1` arrives, then a filled, antialiased disc in the record colour
 *       that fills the box. Ignores clicks (the box has `ignoreclick 1`).
 * Why:  the colour comes from the Live theme (live.colors) so it follows theme changes; the release
 *       state comes from update_check.js as `update <0|1>`.
 * Inlet: `update <0|1>`, `live_record r g b a` from live.colors, bang = request the colour again.
 * Outlet 0: colour token name for live.colors.
 * Console: silent.
 */

"use strict";
// Max js globals: plain assignment (a `var` here shadows the js object property, Max then ignores it)
autowatch = 1;
inlets = 1;
outlets = 1;

mgraphics.init();
mgraphics.relative_coords = 0;   // pixel coordinates, (0,0) top-left
mgraphics.autofill = 0;

var TOKEN = "live_record";
var color = [1, 0.333, 0.349, 1];
var updateFlag = 0;

// Draws the disc while a newer release exists, nothing otherwise.
function paint() {
    if (!updateFlag) return;
    var w = mgraphics.size[0], h = mgraphics.size[1];
    mgraphics.set_source_rgba(color[0], color[1], color[2], color[3]);
    mgraphics.arc(w / 2, h / 2, Math.min(w, h) / 2, 0, 2 * Math.PI);
    mgraphics.fill();
}

// `update <0|1>` from update_check.js: a newer release exists (1) or not (0).
function update(v) {
    updateFlag = Number(v) ? 1 : 0;
    mgraphics.redraw();
}

// Bang (device ready / theme changed): asks live.colors for the token again.
function bang() {
    outlet(0, TOKEN);
}

// Message `live_record r g b a` from live.colors.
function anything() {
    if (arguments.length < 4 || messagename !== TOKEN) return;
    color = [Number(arguments[0]), Number(arguments[1]), Number(arguments[2]), Number(arguments[3])];
    mgraphics.redraw();
}

// Redraws after a resize.
function onresize() { mgraphics.redraw(); }
onresize.local = 1;
