// pdc_scan.js - delay-compensation offset (samples) between the audio duckScope hears and the beat clock
//
// What: Live delays the audio of everything downstream of a latent device (plug-ins, look-ahead
//       effects) but not the beat clock a device reads, so the scope / ducker see audio that is
//       late by the latency upstream. The Live API reports only each device's own
//       `latency_in_samples`, so the offset is computed by walking the devices in signal order
//       with a running arrival time (samples), following how Live aligns its signal paths:
//         - start: normal track 0; group track = longest member path; return track = longest track
//           path in the set; Main = longest track path + longest return chain; inside a rack chain
//           the arrival at the rack input (parallel chains do not count);
//         - each device before this one: arrival = max(arrival, its sidechain source path) + its
//           latency (Live delays the main input to the sidechain source's path, and that delay
//           carries on downstream);
//         - this device: offset = max(arrival, its own sidechain source path).
//       A sidechain source path is 0 for "No Input", "Main", hardware inputs and tap "Pre FX", else
//       the source track's own path (its chain walked with the same rule, from 0). Sidechains are
//       read from Max devices (audio_inputs[1]) and Ableton Compressors (input_routing_*); plug-in
//       sidechains are not visible in the Live API. A rack that reports 0 latency is measured from
//       its chains (longest chain end).
// Why:  lets the scope and the ducker line up with the beat grid without manual Offset tuning.
// Live API use is read-only: no set, no function calls, no observers (so no undo entries). It
//       reads audio_inputs[1] (sidechain pair) only, never audio_inputs[0] / audio_outputs.
// Messages in: bang (live.thisdevice: Live API ready -> scan, always output), poll (periodic scan,
//       output on change), rescan (immediate scan after a sidechain From / Tap change, output on
//       change), auto 0|1 (Auto Offset; may arrive before bang: stored only).
// Outlets: 0 -> gen~ `pdcSmp <samples>` (0 while auto is off), 1 -> view `pdc <samples> <auto>`.
// A Live API failure during a scan keeps the last value; each distinct error is posted once.

"use strict";

// Max js globals: plain assignment (a `var` here shadows the js object property, Max then ignores it)
autowatch = 0;
inlets = 1;
outlets = 2;

var DEBUG = (typeof DEBUG_ON !== "undefined") ? DEBUG_ON : false;  // informational Console output (tests set DEBUG_ON); errors always print
var MAX_DEPTH = 32;       // nesting / group walk guard
var COMP_SC_NEEDS_ON = false;   // true: an Ableton Compressor sidechain counts only with its "S/C On" parameter at 1
var COMP_CLASSES = { "CompressorDevice": 1, "Compressor2": 1 };   // class_name values of the Ableton Compressor

var ready = false;        // true after bang: the Live API may be used
var autoOn = 0;           // Auto Offset parameter
var lastSmp = 0;          // last computed offset (kept when a scan fails)
var outSmp = null;        // last output offset (null = nothing output yet)
var outAuto = null;       // last output auto state
var errSeen = {};         // error messages already posted
var cache = {};           // per-scan caches: track chain sums, group / foldable info, set lists
var setInfo = null;       // per-scan {tracks: [ids], rets: [ids]}
var busy = {};            // track ids whose path is being computed (sidechain cycle guard)

// log(text): one Max Console line, only for problems and DEBUG notes.
function log(text) {
    post("duckScope: " + text + "\n");
}

// idsOf(value): object ids from a LiveAPI list value like ["id", 28, "id", 29].
function idsOf(value) {
    var ids = [];
    if (!value) return ids;
    for (var i = 0; i < value.length - 1; i++) {
        if (value[i] === "id") ids.push(value[i + 1]);
    }
    return ids;
}

// num(api, prop): a numeric LiveAPI property (first list element), 0 if missing / not a number.
function num(api, prop) {
    var v = api.get(prop);
    if (v === null || v === undefined) return 0;
    var n = Number((v.length !== undefined && typeof v !== "string") ? v[0] : v);
    return isNaN(n) ? 0 : n;
}

// str(api, prop): a LiveAPI property as one string ("" if missing).
function str(api, prop) {
    var v = api.get(prop);
    if (v === null || v === undefined) return "";
    return (v.join && typeof v !== "string") ? v.join(" ") : String(v);
}

// readProp(api, prop): a dict property of a Device I/O as a JS value ({display_name, identifier});
// LiveAPI returns it as a JSON string like '{"routing_type": {...}}'. null on error.
function readProp(api, prop) {
    try {
        var v = api.get(prop);
        var s = (v && v.join) ? v.join(" ") : String(v);
        var o = JSON.parse(s);
        return (o && o[prop] !== undefined) ? o[prop] : null;
    } catch (e) {
        return null;
    }
}

// mk(id): LiveAPI object for an id.
function mk(id) {
    return new LiveAPI("id " + id);
}

// validId(id): true for a real Live object id (0 = none / invalid).
function validId(id) {
    return Number(id) > 0;
}

// resolveSource(type, chan): path length of a sidechain source given its routing type / channel
// dicts ({display_name}): 0 for none / No Input / Main / unknown names / tap "Pre FX", else the
// source track's path (group source: also its longest member path; return: by name or "A-" form).
function resolveSource(type, chan) {
    var name = type ? type.display_name : "";
    if (!name || name === "No Input" || name === "Main") return 0;
    if (chan && chan.display_name === "Pre FX") return 0;
    var set = readSet(), i;
    for (i = 0; i < set.tracks.length; i++) {
        if (str(mk(set.tracks[i]), "name") === name) return memberPath(set.tracks[i]);
    }
    for (i = 0; i < set.rets.length; i++) {
        var rn = str(mk(set.rets[i]), "name");
        if (rn === name || String.fromCharCode(65 + i) + "-" + rn === name) return trackSum(set.rets[i]);
    }
    return 0;
}

// readDict(api, prop): a routing dict property ({display_name, ...}) of a device; accepts the JSON
// string keyed by the property name, a differently keyed single-entry object or a bare dict. null on error.
function readDict(api, prop) {
    try {
        var v = api.get(prop);
        var o = JSON.parse((v && v.join) ? v.join(" ") : String(v));
        if (o && o[prop] !== undefined) return o[prop];
        if (o && o.display_name !== undefined) return o;
        var keys = o ? Object.keys(o) : [];
        return keys.length === 1 ? o[keys[0]] : null;
    } catch (e) {
        return null;
    }
}

// compScOn(d): true if a Compressor's sidechain counts: always unless COMP_SC_NEEDS_ON, then only
// with its "S/C On" parameter at 1.
function compScOn(d) {
    if (!COMP_SC_NEEDS_ON) return true;
    var ps = idsOf(d.get("parameters"));
    for (var i = 0; i < ps.length; i++) {
        var p = mk(ps[i]);
        if (str(p, "name") === "S/C On") return num(p, "value") === 1;
    }
    return false;
}

// scSource(d, cls): path length of a device's sidechain source: Max devices through audio_inputs[1]
// (index 0 = main input is never read), Ableton Compressors through input_routing_type / _channel;
// 0 for everything else and on any error.
function scSource(d, cls) {
    try {
        if (cls === "MaxDevice" || /^MxDevice/.test(cls)) {   // Live reports M4L devices as MxDeviceAudioEffect / MxDeviceMidiEffect / MxDeviceInstrument
            var ain = idsOf(d.get("audio_inputs"));
            if (ain.length < 2) return 0;
            var io = mk(ain[1]);
            return resolveSource(readProp(io, "routing_type"), readProp(io, "routing_channel"));
        }
        if (COMP_CLASSES[cls] && compScOn(d)) {
            return resolveSource(readDict(d, "input_routing_type"), readDict(d, "input_routing_channel"));
        }
    } catch (e) {
        if (DEBUG) log("sidechain read failed: " + e);
    }
    return 0;
}

// devEnd(id, arrival): arrival time after one device. A device with a sidechain waits for its
// source path first; a rack that reports 0 latency ends where its longest chain ends.
function devEnd(id, arrival) {
    var d = mk(id);
    var lat = num(d, "latency_in_samples");
    if (lat <= 0 && num(d, "can_have_chains") === 1) {
        var chains = idsOf(d.get("chains")).concat(idsOf(d.get("return_chains")));
        var best = arrival;
        for (var i = 0; i < chains.length; i++) {
            var e = chainEnd(idsOf(mk(chains[i]).get("devices")), null, arrival);
            if (e > best) best = e;
        }
        return best;
    }
    return Math.max(arrival, scSource(d, str(d, "class_name"))) + lat;
}

// chainEnd(ids, stopId, arrival): arrival after the devices in order, stopping before the device
// whose id equals stopId (null = all).
function chainEnd(ids, stopId, arrival) {
    for (var i = 0; i < ids.length; i++) {
        if (stopId !== null && String(ids[i]) === stopId) break;
        arrival = devEnd(ids[i], arrival);
    }
    return arrival;
}

// trackSum(id): path length of a whole track from 0 (cached per scan). A track that is already
// being computed (sidechain cycle) counts as 0.
function trackSum(id) {
    var k = "s" + id;
    if (cache[k] !== undefined) return cache[k];
    if (busy[id]) return 0;
    busy[id] = 1;
    try {
        cache[k] = chainEnd(idsOf(mk(id).get("devices")), null, 0);
    } finally {
        delete busy[id];
    }
    return cache[k];
}

// readSet(): ids of the set's tracks and return tracks (cached per scan).
function readSet() {
    if (!setInfo) {
        var set = new LiveAPI("live_set");
        setInfo = { tracks: idsOf(set.get("tracks")), rets: idsOf(set.get("return_tracks")) };
    }
    return setInfo;
}

// foldable(id): true if the track is a group track (cached per scan).
function foldable(id) {
    var k = "f" + id;
    if (cache[k] === undefined) cache[k] = num(mk(id), "is_foldable") === 1;
    return cache[k];
}

// groupOf(id): id of the group track a track sits in, 0 if none (cached per scan).
function groupOf(id) {
    var k = "g" + id;
    if (cache[k] === undefined) {
        var g = idsOf(mk(id).get("group_track"))[0];
        cache[k] = validId(g) ? g : 0;
    }
    return cache[k];
}

// memberPath(id): path length of one group member: its chain sum, for a nested group also its
// longest member path.
function memberPath(id) {
    return foldable(id) ? groupMax(id) + trackSum(id) : trackSum(id);
}

// groupMax(gid): longest member path of a group track (0 for an empty group).
function groupMax(gid) {
    var tracks = readSet().tracks, best = 0;
    for (var i = 0; i < tracks.length; i++) {
        if (String(groupOf(tracks[i])) !== String(gid)) continue;
        var p = memberPath(tracks[i]);
        if (p > best) best = p;
    }
    return best;
}

// trackPath(id): chain sum of a track + the chain sums of all its enclosing groups.
function trackPath(id) {
    var p = trackSum(id), g = groupOf(id), guard = 0;
    while (g && guard++ < MAX_DEPTH) {
        p += trackSum(g);
        g = groupOf(g);
    }
    return p;
}

// maxTrackPath(): longest track path in the set (group tracks are not separate paths).
function maxTrackPath() {
    var tracks = readSet().tracks, best = 0;
    for (var i = 0; i < tracks.length; i++) {
        if (foldable(tracks[i])) continue;
        var p = trackPath(tracks[i]);
        if (p > best) best = p;
    }
    return best;
}

// maxReturnSum(): longest chain sum over the return tracks.
function maxReturnSum() {
    var rets = readSet().rets, best = 0;
    for (var i = 0; i < rets.length; i++) {
        var s = trackSum(rets[i]);
        if (s > best) best = s;
    }
    return best;
}

// isReturn(track): true if the track is a return track (from its Live path, else from the set's list).
function isReturn(track) {
    var p = String(track.path || "");
    if (p.indexOf("return_tracks") >= 0) return true;
    if (p.indexOf("tracks") >= 0) return false;
    var rets = readSet().rets;
    for (var i = 0; i < rets.length; i++) {
        if (String(rets[i]) === String(track.id)) return true;
    }
    return false;
}

// rowBase(top): the part of the offset that comes from the track's position in the set
// (before adding the devices ahead of this device).
function rowBase(top) {
    var topId = String(top.id);
    if (topId === String(new LiveAPI("live_set master_track").id)) return maxTrackPath() + maxReturnSum();
    if (isReturn(top)) return maxTrackPath();
    if (num(top, "is_foldable") === 1) return groupMax(topId);
    return 0;
}

// computeOffset(): the auto offset in samples for the device's current position; throws on a Live API problem.
function computeOffset() {
    cache = {};
    busy = {};
    setInfo = null;
    var me = new LiveAPI("this_device");
    if (!validId(me.id)) throw new Error("this_device not available");
    var cont = new LiveAPI("this_device canonical_parent");
    if (!validId(cont.id)) throw new Error("device parent not available");
    var levels = [], stop = String(me.id), guard = 0;
    while (guard++ < MAX_DEPTH) {
        levels.push({ ids: idsOf(cont.get("devices")), stop: stop });
        if (!/Chain$/.test(String(cont.type))) break;
        var rackId = idsOf(cont.get("canonical_parent"))[0];
        if (!validId(rackId)) throw new Error("chain without rack");
        stop = String(rackId);
        var outer = idsOf(mk(rackId).get("canonical_parent"))[0];
        if (!validId(outer)) throw new Error("rack without parent");
        cont = mk(outer);
    }
    var arrival = rowBase(cont);
    for (var i = levels.length - 1; i >= 0; i--) arrival = chainEnd(levels[i].ids, levels[i].stop, arrival);
    return Math.round(Math.max(arrival, scSource(me, "MaxDevice")));
}

// emit(n, auto): output the offset to gen~ and the view and remember it.
function emit(n, auto) {
    outlet(0, "pdcSmp", n);
    outlet(1, "pdc", n, auto);
    outSmp = n;
    outAuto = auto;
}

// scan(force): recompute (keeping the last value on error) and output if forced or changed.
function scan(force) {
    var t0 = Date.now();
    try {
        lastSmp = computeOffset();
        if (DEBUG) log("pdc " + lastSmp + " smp (" + (Date.now() - t0) + " ms)");
    } catch (e) {
        var msg = String(e && e.message ? e.message : e);
        if (!errSeen[msg]) {
            errSeen[msg] = 1;
            log("auto offset scan failed: " + msg);
        }
    }
    if (force || lastSmp !== outSmp || autoOn !== outAuto) emit(lastSmp, autoOn);
}

// bang(): Live API ready (live.thisdevice): scan and always output.
function bang() {
    ready = true;
    if (autoOn) scan(true);
    else emit(0, 0);
}

// poll(): periodic rescan, output on change.
function poll() {
    if (ready && autoOn) scan(false);
}

// rescan(): immediate rescan after a sidechain From / Tap change, output on change.
function rescan() {
    if (ready && autoOn) scan(false);
}

// auto(v): Auto Offset on / off; before bang it is only stored. Always outputs once the Live API is ready.
function auto(v) {
    autoOn = v ? 1 : 0;
    if (!ready) return;
    if (autoOn) scan(true);
    else emit(0, 0);
}
