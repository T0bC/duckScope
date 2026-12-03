/*
 * update_check.js - classic js: asks GitHub once per Live session whether a newer duckScope release exists.
 *
 * What: the first device that is ready sends ONE plain GET to the GitHub releases API (no identifiers,
 *       no cookies, nothing about the user or the set) and reads `tag_name` (YYYY.N). Every other device in
 *       the same Max process reuses the result through the shared js `Global` "duckScope_update".
 *       Devices loaded while the request runs wait for the result (polled every 2 s, at most 60 s).
 * Why:  the release number lives only here (VERSION). Offline, 404 (no public release), bad JSON or
 *       any other error = no mark, and nothing is printed. Device loading is never blocked (async request).
 * Inlet: `check` (device ready) starts / joins the check, `poll` (qmetro, every 2 s) looks for the result.
 * Outlet 0: `update <0|1>` (1 = a newer release exists) for the icon and the strip dot.
 * Outlet 1: 1 = start the poll qmetro, 0 = stop it.
 */

"use strict";
// Max js globals: plain assignment (a `var` here shadows the js object property, Max then ignores it)
autowatch = 1;
inlets = 1;
outlets = 2;

var DEBUG = (typeof DEBUG_ON !== "undefined") ? DEBUG_ON : false;  // informational Console output; errors never print

var VERSION = "2026.2";   // this release (YYYY.N); bump with every release
var API_URL = "https://api.github.com/repos/T0bC/duckScope/releases/latest";
var POLL_MAX = 30;        // polls (2 s apart) before giving up
var STALE_MS = 90000;     // a request that never finished (device removed) is retried after this long

var req = null;           // keeps the running request alive
var polls = 0;

// Returns the shared state object (same in every device of this Max process).
function shared() { return new Global("duckScope_update"); }

// Parses "2026.1" / "v2026.1" into [year, n]; null when it is not a YYYY.N tag.
function parseVersion(tag) {
    var m = /^v?(\d{4})\.(\d+)/.exec(String(tag || ""));
    return m ? [parseInt(m[1], 10), parseInt(m[2], 10)] : null;
}

// Returns true when version tag `a` is newer than `b` (year first, then N).
function isNewer(a, b) {
    var x = parseVersion(a), y = parseVersion(b);
    if (!x || !y) return false;
    return x[0] !== y[0] ? x[0] > y[0] : x[1] > y[1];
}

// Stores the result (latest tag, "" = unknown) for all devices.
function finish(tag) {
    var g = shared();
    g.latest = tag;
    g.status = "done";
}

// Request callback: reads tag_name from the response body; any problem = unknown.
function onReady() {
    if (!req || req.readyState !== 4) return;
    var tag = "";
    try {
        var j = JSON.parse(req.responseText);
        if (j && typeof j.tag_name === "string") tag = j.tag_name;
    } catch (e) {
        if (DEBUG) post("duckScope: update check: no usable answer\n");
    }
    finish(tag);
}

// Sends the single GET (asynchronous); errors = unknown.
function fetchLatest() {
    try {
        req = new XMLHttpRequest();
        req.open("GET", API_URL);
        req.setRequestHeader("Accept", "application/vnd.github+json");
        req.onreadystatechange = onReady;
        req.send();
    } catch (e) {
        finish("");
    }
}

// Device ready: starts the one request for this session, or joins the running / finished one.
function check() {
    var g = shared();
    polls = 0;
    if (g.status === "pending" && Date.now() - g.started > STALE_MS) g.status = undefined;
    if (!g.status) {
        g.status = "pending";
        g.started = Date.now();
        fetchLatest();
    }
    outlet(1, 1);
}

// qmetro tick: when the shared result is in, announce it and stop the qmetro; give up after POLL_MAX ticks.
function poll() {
    var g = shared();
    polls++;
    if (g.status === "done") {
        outlet(1, 0);
        outlet(0, "update", isNewer(g.latest, VERSION) ? 1 : 0);
    } else if (polls >= POLL_MAX) {
        outlet(1, 0);
    }
}
