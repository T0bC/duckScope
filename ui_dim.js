/*
 * ui_dim.js - classic `js` object: greys out controls that currently have no effect.
 *
 * What: keeps the few state values that decide whether a control matters (Duck, Clip, Trigger source,
 *       Duck Ch, Lo = Hi, device on / off) and gives every affected control the theme's "zombie"
 *       colours (or the normal ones). The controls stay fully editable (no `active 0`).
 * Why:  one place holds the dim rules; colours always come from the Live theme via live.colors,
 *       so the look follows theme changes.
 * Inlets (numbers): 0 Duck, 1 Clip, 2 Trigger (1 = Audio), 3 Duck Ch (0 = Mid+Side), 4 Lo = Hi (1 = equal),
 *       5 device on (1) / off (0), 6 live.colors output (`<token> r g b a`) and bang = (re)request colours.
 * Outlet 0: colour token names for live.colors (one message per token).
 * Outlet 1: `script sendbox <varname> <attr> r g b a` for thispatcher. Only changed controls are sent,
 *       everything again after a theme change. Nothing is sent before all colours are known.
 * Console prefix "duckScope:". The rules (dimRules, plan) are testable without Max (test/ui_dim_test.js).
 */

"use strict";
// Max js globals: plain assignment (a `var` here shadows the js object property, Max then ignores it)
autowatch = 1;
inlets = 7;
outlets = 2;
var self = this;   // the js object (strict mode: a plain function call has no `this`)

var DEBUG = (typeof DEBUG_ON !== "undefined") ? DEBUG_ON : false;  // informational Console output (tests set DEBUG_ON); errors always print

var TOKENS = ["live_value_arc", "live_value_arc_zombie", "live_dial_fg", "live_dial_fg_zombie",
    "live_dial_needle", "live_dial_needle_zombie", "live_control_fg", "live_control_zombie", "live_control_bg",
    "live_value_bar", "live_control_selection", "live_control_fg_off", "live_control_fg_off_zombie", "live_control_fg_on", "live_control_fg_on_zombie"];

// Colour attributes per box kind: [attribute, normal token, dim token]
var KINDS = {
    dial: [["activedialcolor", "live_value_arc", "live_value_arc_zombie"], ["activefgdialcolor", "live_dial_fg", "live_dial_fg_zombie"],
        ["activeneedlecolor", "live_dial_needle", "live_dial_needle_zombie"], ["textcolor", "live_control_fg", "live_control_zombie"]],
    // bar fill only: the value text keeps its normal colour so it stays readable (like Live's own devices when off)
    numbox: [["activeslidercolor", "live_value_bar", "live_value_arc_zombie"]],
    menu: [["textcolor", "live_control_fg", "live_control_zombie"], ["tricolor", "live_control_fg", "live_control_zombie"]],
    text: [["activebgoncolor", "live_control_selection", "live_control_zombie"], ["activetextcolor", "live_control_fg_off", "live_control_fg_off_zombie"], ["activetextoncolor", "live_control_fg_on", "live_control_fg_on_zombie"]],
    umenu: [["textcolor", "live_control_fg", "live_control_zombie"], ["arrowcolor", "live_control_fg", "live_control_zombie"],
        ["bgfillcolor", "live_control_bg", "live_control_bg"]],
    label: [["textcolor", "live_control_fg", "live_control_zombie"]]
};

// State (defaults = the parameters' initial values; device is on until told otherwise)
var st = { duck: 0, clip: 0, trig: 0, duckch: 0, lohi: 0, device: 1 };

// Controls and their dim rule: [varname, kind, function(state) -> true when dimmed]
var CONTROLS = [
    ["dkShapeMenu", "umenu", function (s) { return !s.duck || !s.device; }],
    ["dkDepth", "numbox", function (s) { return !s.duck; }],
    ["dkDepthLabel", "label", function (s) { return !s.duck; }],
    ["dkDepthLo", "dial", function (s) { return !s.duck; }],
    ["dkDepthHi", "dial", function (s) { return !s.duck; }],
    ["dkXover", "dial", function (s) { return !s.duck || s.lohi === 1; }],
    ["dkXoSlope", "menu", function (s) { return !s.duck; }],
    ["dkXoSlopeLabel", "label", function (s) { return !s.duck; }],
    ["dkThresh", "numbox", function (s) { return !s.duck || s.trig !== 1; }],
    ["dkThreshLabel", "label", function (s) { return !s.duck || s.trig !== 1; }],
    ["dkDuckCh", "menu", function (s) { return !s.duck && !s.clip; }],
    ["dkDuckChLabel", "label", function (s) { return !s.duck && !s.clip; }],
    ["clipCurve", "menu", function (s) { return !s.clip; }],
    ["clipCurveLabel", "label", function (s) { return !s.clip; }],
    ["clipOs", "menu", function (s) { return !s.clip; }],
    ["clipOsLabel", "label", function (s) { return !s.clip; }],
    ["clipDelta", "text", function (s) { return !s.clip; }],
    ["clipTp", "text", function (s) { return !s.clip; }],
    ["clipLink", "text", function (s) { return !s.clip || s.duckch !== 0; }]
];

var colors = {};      // token -> [r, g, b, a] (current theme)
var got = {};         // tokens received since the last request
var ready = false;    // all colours of the current theme known
var sent = {};        // varname -> "0" / "1" last dim state sent (cleared on theme change)

// Returns the dim state of every control as {varname: boolean} for a state object.
function dimRules(s) {
    var r = {};
    for (var i = 0; i < CONTROLS.length; i++) r[CONTROLS[i][0]] = !!CONTROLS[i][2](s);
    return r;
}

// Asks live.colors for all tokens (also called on theme change; the old colours stay until replaced).
function requestColors() {
    ready = false;
    got = {};
    sent = {};
    for (var i = 0; i < TOKENS.length; i++) outlet(0, TOKENS[i]);
}

// Sends the colour attributes of every control whose dim state changed since the last send.
function refresh() {
    if (!ready) return;
    var d = dimRules(st);
    for (var i = 0; i < CONTROLS.length; i++) {
        var name = CONTROLS[i][0], dim = d[name] ? "1" : "0";
        if (sent[name] === dim) continue;
        sent[name] = dim;
        var attrs = KINDS[CONTROLS[i][1]];
        for (var j = 0; j < attrs.length; j++) {
            var c = colors[d[name] ? attrs[j][2] : attrs[j][1]];
            outlet(1, "script", "sendbox", name, attrs[j][0], c[0], c[1], c[2], c[3]);
        }
    }
    if (DEBUG) post("duckScope: ui_dim refreshed\n");
}

// Stores a state value from inlet 0..5 and refreshes.
function setState(v) {
    var keys = ["duck", "clip", "trig", "duckch", "lohi", "device"];
    if (inlet < keys.length) { st[keys[inlet]] = Number(v); refresh(); }
}

// Integer on inlets 0..5 = state value.
function msg_int(v) { setState(v); }

// Float on inlets 0..5 (live.* outputs may arrive as floats).
function msg_float(v) { setState(v); }

// Bang on inlet 6 (device loaded / theme changed) = request the colours again.
function bang() { if (inlet === 6) requestColors(); }

// Message `<token> r g b a` from live.colors on inlet 6.
function anything() {
    if (inlet !== 6 || arguments.length < 4 || TOKENS.indexOf(messagename) < 0) return;
    colors[messagename] = [Number(arguments[0]), Number(arguments[1]), Number(arguments[2]), Number(arguments[3])];
    got[messagename] = true;
    if (!ready && Object.keys(got).length >= TOKENS.length) { ready = true; refresh(); }
}
