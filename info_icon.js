/*
 * info_icon.js - v8ui: the small "i" icon in the settings.
 *
 * What: draws the "i" icon (filled disc with the i cut out, a red dot in the top right corner while a
 *       newer release exists) and opens the duckScope page on click, or the releases page while a
 *       newer release exists.
 * Why:  the colours always come from the Live theme (live.colors), so they follow theme changes; the
 *       release state comes from update_check.js as `update <0|1>`.
 * Inlet: `update <0|1>`, `<token> r g b a` from live.colors, bang = request the colours again.
 * Outlet 0: colour token names for live.colors; `open <url>` on click (routed to `;max launchbrowser`).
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

var PAGE_URL = "https://t0bc.github.io/duckScope/";
var RELEASES_URL = "https://github.com/T0bC/duckScope/releases";

// Theme tokens: icon = control foreground, update mark = record red (reads as "notice")
var TOKENS = ["live_control_fg", "live_record"];
var colors = { live_control_fg: [0.7, 0.7, 0.7, 1], live_record: [1, 0.333, 0.349, 1] };
var updateFlag = 0;

// Sets the source colour to a theme token.
function useColor(token) {
    var c = colors[token];
    mgraphics.set_source_rgba(c[0], c[1], c[2], c[3]);
}

// Draws the icon (circle + i + optional update dot).
function paint() {
    var w = mgraphics.size[0], h = mgraphics.size[1];
    // One path: the disc runs clockwise, the dot and the stem run counter-clockwise, so the
    // non-zero winding fill leaves them as holes and the device background shows through.
    var cx = w / 2, r = Math.min(w, h) / 2 - 0.5, ir = 0.8;
    var dotY = h * 0.30, y1 = h * 0.45, y2 = h * 0.80;
    useColor("live_control_fg");
    mgraphics.arc(cx, h / 2, r, 0, 2 * Math.PI);
    mgraphics.close_path();
    mgraphics.move_to(cx + ir, dotY);
    mgraphics.arc_negative(cx, dotY, ir, 0, -2 * Math.PI);
    mgraphics.close_path();
    mgraphics.move_to(cx + ir, y1);
    mgraphics.arc_negative(cx, y1, ir, 0, Math.PI);
    mgraphics.line_to(cx - ir, y2);
    mgraphics.arc_negative(cx, y2, ir, Math.PI, 0);
    mgraphics.close_path();
    mgraphics.fill();
    if (updateFlag) {
        useColor("live_record");
        mgraphics.arc(w - 2.5, 2.5, 2.5, 0, 2 * Math.PI);
        mgraphics.fill();
    }
}

// `update <0|1>` from update_check.js: a newer release exists (1) or not (0).
function update(v) {
    updateFlag = Number(v) ? 1 : 0;
    mgraphics.redraw();
}

// Bang (device ready / theme changed): asks live.colors for the tokens again.
function bang() {
    for (var i = 0; i < TOKENS.length; i++) outlet(0, TOKENS[i]);
}

// Message `<token> r g b a` from live.colors.
function anything() {
    if (arguments.length < 4 || TOKENS.indexOf(messagename) < 0) return;
    colors[messagename] = [Number(arguments[0]), Number(arguments[1]), Number(arguments[2]), Number(arguments[3])];
    mgraphics.redraw();
}

// Click on the icon: open the duckScope page, or the releases page while a newer release exists.
function onclick(x, y, but) {
    if (!but) return;
    outlet(0, "open", updateFlag ? RELEASES_URL : PAGE_URL);
}
onclick.local = 1;

// Redraws after a resize.
function onresize() { mgraphics.redraw(); }
onresize.local = 1;
