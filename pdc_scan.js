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
//
// One scanner per set: every duckScope instance runs this script, but only one (the active
//       instance) touches the Live API. It computes the offset of every registered instance that has
//       Auto on, in one scan that shares the set-wide values, and publishes the results; the others
//       only read the result. Shared state lives in the Max js Global "duckScope_pdc_1" (the name is
//       versioned so a different layout never mixes with this one):
//         reg     JSON {<device id>: {auto, tok}}  registered instances and their Auto state
//         res     JSON {<device id>: samples}      last results
//         rev     result revision (counts up with every change of res)
//         req     1 = some instance asked for a scan (read by the active instance's heartbeat)
//         active  token of the active instance ("" = none), beat = its last heartbeat (ms)
//         counter last instance token number
//       Roles: a 1 s Task in every instance refreshes the active instance's heartbeat; another
//       instance takes over when no instance is active, or when the heartbeat it saw unchanged on
//       the previous tick is older than 3 s. notifydeleted() unregisters an instance and, if it was
//       the active one, hands the role on at once. Results are announced to all instances by the
//       named message "duckScope_pdcmsg_1" (`update`, `scanreq`, `takeover`; a patch `receive` of
//       that name feeds this script; it must differ from the Global's name, which Max binds too). The active instance updates its own output directly (a named
//       message back into the running script is not delivered), and the heartbeat also picks up a
//       new `rev` / `req` / free role, so a lost named message costs at most one tick.
// Live API use is read-only: get and observe only (no set, no function calls). It reads
//       audio_inputs[1] (sidechain pair) only, never audio_inputs[0] / audio_outputs.
// Cost: a full scan visits hundreds of Live objects on the main thread, so it runs only when
//       something it read has changed. The active instance keeps one LiveAPI object per id (classic
//       js frees them late; goto() does not re-point an object) and the values it read; after each
//       scan only the entries the scan used are kept, so deleted tracks / devices are released.
//       Observers (LiveAPI with callback) on every property the formula reads invalidate the value
//       and schedule a scan 250 ms later (debounced); observers exist only in the active instance
//       and only while some instance has Auto on. A failed scan clears the caches and retries after
//       1, 5, 15, then every 60 s.
// Messages in: bang (live.thisdevice: Live API ready -> register, scan, always output), auto 0|1
//       (Auto Offset; may arrive before bang: stored only), rescan (sidechain From / Tap changed:
//       request a scan), update (new results published: output own value if changed), scanreq
//       (another instance asks the active one to scan), takeover (the active instance went away).
// Outlets: 0 -> gen~ `pdcSmp <samples>` (0 while auto is off), 1 -> view `pdc <samples> <auto>`.
// A Live API failure keeps the last value; each distinct error is posted once.

"use strict";

// Max js globals: plain assignment (a `var` here shadows the js object property, Max then ignores it)
autowatch = 0;
inlets = 1;
outlets = 2;

var DEBUG = (typeof DEBUG_ON !== "undefined") ? DEBUG_ON : false;  // informational Console output (tests set DEBUG_ON); errors always print
var MAX_DEPTH = 32;       // nesting / group walk guard
var COMP_SC_NEEDS_ON = false;   // true: an Ableton Compressor sidechain counts only with its "S/C On" parameter at 1
var COMP_CLASSES = { "CompressorDevice": 1, "Compressor2": 1 };   // class_name values of the Ableton Compressor
var NAME = "duckScope_pdc_1";   // Global name (versioned shared-state layout)
var MSG = "duckScope_pdcmsg_1"; // named message / patch receive (a name of its own: the Global binds NAME)
var TICK_MS = 1000;       // heartbeat period
var STALE_MS = 3000;      // heartbeat age after which another instance may take over
var DEBOUNCE_MS = 250;    // delay between a Live change and the scan it causes
var RETRY_MS = [1000, 5000, 15000, 60000];   // delays after consecutive failed scans (the last repeats)
var CHILD_PROPS = { "devices": 1, "chains": 1, "return_chains": 1 };   // list properties whose children are dropped with them

var owner = this;         // js object (Task owner)
var G = new Global(NAME); // shared state (see header)
var token = "";           // this instance's unique token
var myId = "";            // LOM id of this device ("" until registered)
var ready = false;        // true after bang: the Live API may be used
var autoOn = 0;           // Auto Offset parameter
var isActive = false;     // true while this instance does the Live API work
var lastSmp = 0;          // last known offset (kept when no result is available)
var outSmp = null;        // last output offset (null = nothing output yet)
var outAuto = null;       // last output auto state
var errSeen = {};         // error messages already posted
var seenTok = "", seenBeat = 0;   // heartbeat observed on the previous tick (takeover rule)
var seenRev = -1;         // result revision this instance has read
var hbTask = null;        // heartbeat Task
var scanTask = null;      // debounce / retry Task
var pending = false;      // scanTask is scheduled
var pendingDue = 0;       // time the scheduled scan is due (ms)
var retryIdx = 0;         // consecutive failed scans
var cache = {};           // per-scan caches: track chain sums, group / foldable info
var setInfo = null;       // per-scan {tracks: [ids], rets: [ids]}
var busy = {};            // track ids whose path is being computed (sidechain cycle guard)
var apis = {};            // id -> LiveAPI object, kept across scans ("set" = live_set, "master" = Main track)
var vals = {};            // id -> {property: value read with get}, kept across scans
var used = {};            // ids used by the running scan
var usedP = {};           // id -> {property: 1} read by the running scan
var want = {};            // "id|property" -> {id, prop} to observe, collected by the running scan
var observers = {};       // "id|property" -> LiveAPI observer
var updating = false;     // true while observers are created / stopped (their first callback is ignored)

// log(text): one Max Console line, only for problems and DEBUG notes.
function log(text) {
    post("duckScope: " + text + "\n");
}

// now(): current time in ms.
function now() {
    return Date.now();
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

// mk(id): the LiveAPI object for an id ("set" = live_set, "master" = Main track), created on first
// use and reused by later scans; marks the id as used by the running scan.
function mk(id) {
    var k = String(id);
    used[k] = 1;
    if (apis[k]) return apis[k];
    var path = k === "set" ? "live_set" : (k === "master" ? "live_set master_track" : "id " + k);
    return (apis[k] = new LiveAPI(path));
}

// getv(id, prop, watch): a property value (list) of an object, read once and kept until an observer
// invalidates it or a scan stops using it; watch = the formula depends on it, so it gets an observer.
function getv(id, prop, watch) {
    var k = String(id);
    used[k] = 1;
    if (!usedP[k]) usedP[k] = {};
    usedP[k][prop] = 1;
    if (watch) want[k + "|" + prop] = { id: k, prop: prop };
    if (!vals[k]) vals[k] = {};
    if (!(prop in vals[k])) vals[k][prop] = mk(k).get(prop);
    return vals[k][prop];
}

// watch(id, prop): observe a property the formula depends on without reading it.
function watch(id, prop) {
    var k = String(id);
    want[k + "|" + prop] = { id: k, prop: prop };
}

// num(id, prop, watch): a numeric property (first list element), 0 if missing / not a number.
function num(id, prop, watch) {
    var v = getv(id, prop, watch);
    if (v === null || v === undefined) return 0;
    var n = Number((v.length !== undefined && typeof v !== "string") ? v[0] : v);
    return isNaN(n) ? 0 : n;
}

// str(id, prop, watch): a property as one string ("" if missing).
function str(id, prop, watch) {
    var v = getv(id, prop, watch);
    if (v === null || v === undefined) return "";
    return (v.join && typeof v !== "string") ? v.join(" ") : String(v);
}

// readProp(id, prop): a dict property of a Device I/O as a JS value ({display_name, identifier});
// LiveAPI returns it as a JSON string like '{"routing_type": {...}}'. null on error.
function readProp(id, prop) {
    try {
        var v = getv(id, prop, true);
        var s = (v && v.join) ? v.join(" ") : String(v);
        var o = JSON.parse(s);
        return (o && o[prop] !== undefined) ? o[prop] : null;
    } catch (e) {
        return null;
    }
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
        if (str(set.tracks[i], "name", true) === name) return memberPath(set.tracks[i]);
    }
    for (i = 0; i < set.rets.length; i++) {
        var rn = str(set.rets[i], "name", true);
        if (rn === name || String.fromCharCode(65 + i) + "-" + rn === name) return trackSum(set.rets[i]);
    }
    return 0;
}

// readDict(id, prop): a routing dict property ({display_name, ...}) of a device; accepts the JSON
// string keyed by the property name, a differently keyed single-entry object or a bare dict. null on error.
function readDict(id, prop) {
    try {
        var v = getv(id, prop, true);
        var o = JSON.parse((v && v.join) ? v.join(" ") : String(v));
        if (o && o[prop] !== undefined) return o[prop];
        if (o && o.display_name !== undefined) return o;
        var keys = o ? Object.keys(o) : [];
        return keys.length === 1 ? o[keys[0]] : null;
    } catch (e) {
        return null;
    }
}

// compScOn(id): true if a Compressor's sidechain counts: always unless COMP_SC_NEEDS_ON, then only
// with its "S/C On" parameter at 1.
function compScOn(id) {
    if (!COMP_SC_NEEDS_ON) return true;
    var ps = idsOf(getv(id, "parameters", false));
    for (var i = 0; i < ps.length; i++) {
        if (str(ps[i], "name", false) === "S/C On") return num(ps[i], "value", true) === 1;
    }
    return false;
}

// scSource(id, cls): path length of a device's sidechain source: Max devices through audio_inputs[1]
// (index 0 = main input is never read), Ableton Compressors through input_routing_type / _channel;
// 0 for everything else and on any error.
function scSource(id, cls) {
    try {
        if (cls === "MaxDevice" || /^MxDevice/.test(cls)) {   // Live reports M4L devices as MxDeviceAudioEffect / MxDeviceMidiEffect / MxDeviceInstrument
            var ain = idsOf(getv(id, "audio_inputs", false));
            if (ain.length < 2) return 0;
            return resolveSource(readProp(ain[1], "routing_type"), readProp(ain[1], "routing_channel"));
        }
        if (COMP_CLASSES[cls] && compScOn(id)) {
            return resolveSource(readDict(id, "input_routing_type"), readDict(id, "input_routing_channel"));
        }
    } catch (e) {
        if (DEBUG) log("sidechain read failed: " + e);
    }
    return 0;
}

// devEnd(id, arrival): arrival time after one device. A device with a sidechain waits for its
// source path first; a rack that reports 0 latency ends where its longest chain ends.
function devEnd(id, arrival) {
    var lat = num(id, "latency_in_samples", true);
    if (lat <= 0 && num(id, "can_have_chains", false) === 1) {
        var chains = idsOf(getv(id, "chains", true)).concat(idsOf(getv(id, "return_chains", true)));
        var best = arrival;
        for (var i = 0; i < chains.length; i++) {
            var e = chainEnd(idsOf(getv(chains[i], "devices", true)), null, arrival);
            if (e > best) best = e;
        }
        return best;
    }
    return Math.max(arrival, scSource(id, str(id, "class_name", false))) + lat;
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
        cache[k] = chainEnd(idsOf(getv(id, "devices", true)), null, 0);
    } finally {
        delete busy[id];
    }
    return cache[k];
}

// readSet(): ids of the set's tracks and return tracks (cached per scan).
function readSet() {
    if (!setInfo) {
        setInfo = { tracks: idsOf(getv("set", "tracks", true)), rets: idsOf(getv("set", "return_tracks", true)) };
    }
    return setInfo;
}

// foldable(id): true if the track is a group track (cached per scan).
function foldable(id) {
    var k = "f" + id;
    if (cache[k] === undefined) cache[k] = num(id, "is_foldable", false) === 1;
    return cache[k];
}

// groupOf(id): id of the group track a track sits in, 0 if none (cached per scan). group_track
// cannot be observed; grouping / ungrouping changes the track's output routing, so that is watched.
function groupOf(id) {
    var k = "g" + id;
    if (cache[k] === undefined) {
        var g = idsOf(getv(id, "group_track", false))[0];
        watch(id, "output_routing_type");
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

// maxTrackPath(): longest track path in the set (group tracks are not separate paths); cached per scan.
function maxTrackPath() {
    if (cache.mtp !== undefined) return cache.mtp;
    var tracks = readSet().tracks, best = 0;
    for (var i = 0; i < tracks.length; i++) {
        if (foldable(tracks[i])) continue;
        var p = trackPath(tracks[i]);
        if (p > best) best = p;
    }
    return (cache.mtp = best);
}

// maxReturnSum(): longest chain sum over the return tracks; cached per scan.
function maxReturnSum() {
    if (cache.mrs !== undefined) return cache.mrs;
    var rets = readSet().rets, best = 0;
    for (var i = 0; i < rets.length; i++) {
        var s = trackSum(rets[i]);
        if (s > best) best = s;
    }
    return (cache.mrs = best);
}

// isReturn(id): true if the track is a return track (from its Live path, else from the set's list).
function isReturn(id) {
    var p = String(mk(id).path || "");
    if (p.indexOf("return_tracks") >= 0) return true;
    if (p.indexOf("tracks") >= 0) return false;
    var rets = readSet().rets;
    for (var i = 0; i < rets.length; i++) {
        if (String(rets[i]) === String(id)) return true;
    }
    return false;
}

// rowBase(topId): the part of the offset that comes from the track's position in the set
// (before adding the devices ahead of this device).
function rowBase(topId) {
    topId = String(topId);
    if (topId === String(mk("master").id)) return maxTrackPath() + maxReturnSum();
    if (isReturn(topId)) return maxTrackPath();
    if (num(topId, "is_foldable", false) === 1) return groupMax(topId);
    return 0;
}

// beginScan(): reset the per-scan state (derived caches and the used / observed sets).
function beginScan() {
    cache = {};
    busy = {};
    setInfo = null;
    used = {};
    usedP = {};
    want = {};
}

// offsetFor(devId): the auto offset in samples for the device with this id at its current position
// (levels: its chain, then each enclosing rack chain up to the track); null if the object is gone
// (invalid id); throws on a Live API problem.
function offsetFor(devId) {
    devId = String(devId);
    var me = mk(devId);
    if (!validId(me.id)) return null;
    var contId = idsOf(getv(devId, "canonical_parent", false))[0];
    if (!validId(contId)) throw new Error("device parent not available");
    var contType = String(mk(contId).type);
    var levels = [], stop = devId, guard = 0;
    while (guard++ < MAX_DEPTH) {
        levels.push({ ids: idsOf(getv(contId, "devices", true)), stop: stop });
        if (!/Chain$/.test(contType)) break;
        var rackId = idsOf(getv(contId, "canonical_parent", false))[0];
        if (!validId(rackId)) throw new Error("chain without rack");
        stop = String(rackId);
        var outer = idsOf(getv(rackId, "canonical_parent", false))[0];
        if (!validId(outer)) throw new Error("rack without parent");
        contId = outer;
        contType = String(mk(contId).type);
    }
    var arrival = rowBase(contId);
    for (var i = levels.length - 1; i >= 0; i--) arrival = chainEnd(levels[i].ids, levels[i].stop, arrival);
    return Math.round(Math.max(arrival, scSource(devId, "MaxDevice")));
}

// readJson(name): a Global JSON object ({} if missing / broken).
function readJson(name) {
    try {
        var o = JSON.parse(String(G[name] || "{}"));
        return (o && typeof o === "object") ? o : {};
    } catch (e) {
        return {};
    }
}

// writeJson(name, obj): store an object in the Global as JSON.
function writeJson(name, obj) {
    G[name] = JSON.stringify(obj);
}

// pruneCache(): keep only the objects and values the last scan used (releases deleted tracks / devices).
function pruneCache() {
    var k, p;
    for (k in apis) if (!used[k]) delete apis[k];
    for (k in vals) {
        if (!used[k] || !usedP[k]) { delete vals[k]; continue; }
        for (p in vals[k]) if (!usedP[k][p]) delete vals[k][p];
    }
}

// makeCb(id, prop): observer callback for one property; it ignores the callback arguments.
function makeCb(id, prop) {
    return function () { onObs(id, prop); };
}

// onObs(id, prop): a watched property changed: forget its value (children too for list properties)
// and schedule a scan.
function onObs(id, prop) {
    if (updating || !isActive) return;
    var v = vals[id];
    if (v && CHILD_PROPS[prop]) {
        var kids = idsOf(v[prop]);
        for (var i = 0; i < kids.length; i++) delete vals[kids[i]];
    }
    if (v) delete v[prop];
    if (v && prop === "output_routing_type") delete v.group_track;   // grouping changed
    schedule(DEBOUNCE_MS);
}

// syncObservers(): make the observers match the properties the last scan read: create the new
// ones, stop the ones no longer read.
function syncObservers() {
    var k;
    updating = true;
    try {
        for (k in observers) {
            if (!want[k]) { stopObserver(observers[k]); delete observers[k]; }
        }
        for (k in want) {
            if (observers[k]) continue;
            var w = want[k];
            var o = new LiveAPI(makeCb(w.id, w.prop), w.id === "set" ? "live_set" : "id " + w.id);
            o.property = w.prop;
            observers[k] = o;
        }
    } finally {
        updating = false;
    }
}

// stopObserver(o): stop one observer.
function stopObserver(o) {
    try { o.property = ""; } catch (e) { /* object already gone */ }
}

// clearAll(): forget every kept object and value and stop all observers.
function clearAll() {
    var k;
    updating = true;
    try {
        for (k in observers) stopObserver(observers[k]);
    } finally {
        updating = false;
    }
    observers = {};
    apis = {};
    vals = {};
}

// scanOnce(): one scan of every registered instance with Auto on; returns {device id: samples}.
// Instances whose device is gone are unregistered. Throws on a Live API problem.
function scanOnce() {
    beginScan();
    var reg = readJson("reg"), out = {}, gone = [], any = false, id;
    for (id in reg) {
        if (!reg[id].auto) continue;
        var v = offsetFor(id);
        if (v === null) { gone.push(id); continue; }
        out[id] = v;
        any = true;
    }
    if (gone.length) {
        reg = readJson("reg");
        for (var i = 0; i < gone.length; i++) delete reg[gone[i]];
        writeJson("reg", reg);
    }
    if (!any) { clearAll(); return out; }
    pruneCache();
    syncObservers();
    return out;
}

// publish(out): store the results and tell every instance if they changed.
function publish(out) {
    var s = JSON.stringify(out);
    if (s === String(G.res)) return;
    G.res = s;
    G.rev = (Number(G.rev) || 0) + 1;
    update("self");
    messnamed(MSG, "update");
}


// postOnce(e): post a scan error once per distinct message.
function postOnce(e) {
    var msg = String(e && e.message ? e.message : e);
    if (!errSeen[msg]) {
        errSeen[msg] = 1;
        log("auto offset scan failed: " + msg);
    }
}

// runScan(): scan and publish (active instance only). A failure drops the kept objects and retries
// once at once, then clears everything and retries later with growing delays.
function runScan() {
    if (!isActive || !ready) return;
    if (pending) { scanTask.cancel(); pending = false; }
    var t0 = now(), out;
    try {
        try {
            out = scanOnce();
        } catch (e) {
            apis = {};
            vals = {};
            out = scanOnce();
        }
    } catch (e2) {
        postOnce(e2);
        clearAll();
        schedule(RETRY_MS[Math.min(retryIdx, RETRY_MS.length - 1)]);
        retryIdx++;
        return;
    }
    retryIdx = 0;
    if (DEBUG) log("scan " + JSON.stringify(out) + " (" + (now() - t0) + " ms)");
    publish(out);
}

// schedule(ms): run a scan after ms (an earlier due time replaces a later one).
function schedule(ms) {
    var due = now() + ms;
    if (pending && due >= pendingDue) return;
    scanTask.cancel();
    pending = true;
    pendingDue = due;
    scanTask.schedule(ms);
}

// onScanTask(): the scheduled scan is due.
function onScanTask() {
    pending = false;
    runScan();
}

// claim(): become the active instance and scan.
function claim() {
    G.active = token;
    G.beat = now();
    isActive = true;
    retryIdx = 0;
    runScan();
}

// loseRole(): stop being the active instance: no observers, no caches, no pending scan.
function loseRole() {
    isActive = false;
    scanTask.cancel();
    pending = false;
    clearAll();
}

// tick(): heartbeat (1 s, Global access only): the active instance refreshes its beat; the others
// take over when nobody is active, or when the beat they saw unchanged on the previous tick is stale.
function tick() {
    if (!ready) return;
    var t = now();
    if (Number(G.rev) !== seenRev) update("tick");
    if (isActive) {
        if (G.active !== token) loseRole();
        else {
            G.beat = t;
            if (Number(G.req)) { G.req = 0; schedule(DEBOUNCE_MS); }
        }
        return;
    }
    var a = String(G.active || ""), b = Number(G.beat) || 0;
    if (!a || (a === seenTok && b === seenBeat && t - b > STALE_MS)) claim();
    seenTok = a;
    seenBeat = b;
}

// register(): enter this instance (with its Auto state) in the shared registry; false if the
// device id is not available yet.
function register() {
    if (!myId) {
        try {
            var me = new LiveAPI("this_device");
            if (validId(me.id)) myId = String(me.id);
        } catch (e) {
            myId = "";
        }
        if (!myId) {
            postOnce("this_device not available");
            return false;
        }
    }
    var reg = readJson("reg");
    reg[myId] = { auto: autoOn, tok: token };
    writeJson("reg", reg);
    return true;
}

// requestScan(immediate): make the active instance scan (claims the role if nobody has it).
function requestScan(immediate) {
    if (!ready) return;
    if (isActive) {
        if (immediate) runScan();
        else schedule(DEBOUNCE_MS);
    } else if (!G.active) {
        claim();
    } else {
        G.req = 1;
        messnamed(MSG, "scanreq");
    }
}

// ownResult(): this instance's published result, else the last known value.
function ownResult() {
    var r = readJson("res");
    if (myId && r[myId] !== undefined) lastSmp = r[myId];
    return lastSmp;
}

// emit(n, auto): output the offset to gen~ and the view and remember it.
function emit(n, auto) {
    outlet(0, "pdcSmp", n);
    outlet(1, "pdc", n, auto);
    outSmp = n;
    outAuto = auto;
}

// bang(): Live API ready (live.thisdevice): register, output, request a scan.
function bang() {
    ready = true;
    register();
    if (autoOn) emit(ownResult(), 1);
    else emit(0, 0);
    requestScan(true);
}

// auto(v): Auto Offset on / off; before bang it is only stored. Always outputs once the Live API is ready.
function auto(v) {
    autoOn = v ? 1 : 0;
    if (!ready) return;
    register();
    if (autoOn) emit(ownResult(), 1);
    else emit(0, 0);
    requestScan(autoOn === 1);
}

// rescan(): sidechain From / Tap changed: request a scan.
function rescan() {
    requestScan(false);
}

// scanreq(): another instance asks for a scan; only the active instance acts.
function scanreq() {
    if (!isActive) return;
    G.req = 0;
    schedule(DEBOUNCE_MS);
}

// takeover(): the active instance went away; claim the role if still free.
function takeover() {
    if (ready && !isActive && !G.active) claim();
}

// update(src): new results published (named message, own publish or heartbeat): output this
// instance's value if it changed.
function update(src) {
    if (!ready || !autoOn || !myId) return;
    seenRev = Number(G.rev);
    var r = readJson("res");
    if (r[myId] === undefined) return;
    lastSmp = r[myId];
    if (lastSmp !== outSmp || autoOn !== outAuto) emit(lastSmp, autoOn);
}

// notifydeleted(): the js object is being deleted: unregister, stop tasks and observers, hand the
// active role on.
function notifydeleted() {
    hbTask.cancel();
    scanTask.cancel();
    pending = false;
    var reg = readJson("reg"), res = readJson("res");
    if (myId && reg[myId] && reg[myId].tok === token) {
        delete reg[myId];
        delete res[myId];
        writeJson("reg", reg);
        writeJson("res", res);
    }
    if (isActive) {
        isActive = false;
        clearAll();
        G.active = "";
        G.beat = 0;
        messnamed(MSG, "takeover");
    } else {
        G.req = 1;
        messnamed(MSG, "scanreq");
    }
}

// init(): unique token, heartbeat and scan Tasks.
function init() {
    G.counter = (Number(G.counter) || 0) + 1;
    token = "i" + G.counter;
    scanTask = new Task(onScanTask, owner);
    hbTask = new Task(tick, owner);
    hbTask.interval = TICK_MS;
    hbTask.repeat();
}

init();
