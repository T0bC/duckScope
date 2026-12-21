// pdc_scan_test.js - jsc test for pdc_scan.js
// What: runs pdc_scan.js against a mock Live API (tracks, groups, returns, Main, racks with chains,
//       sidechain Device I/O, observers), a mock Global / Task / messnamed and several instances
//       side by side. Checks the offset formula (expected values follow measurements made in Live),
//       the single-scanner design (only the active instance reads the Live API, takeover, shared
//       results), the cache pruning, the observer diff, the debounced rescan, the retry schedule and
//       the read-only / sidechain index safety rules.
// Why:  the Live API cannot run outside Live; this guards the formula and the shared-state logic.
// Run:  jsc test/pdc_scan_test.js -- <project root>   (tools/run_tests.py does this)
// Prints "PDC SCAN TEST OK" on success, throws on the first failure.

var ROOT = arguments[0] || ".";

// ---- mock Live model ----
var O, nextId, S, ME, getCalls, setGets, failAll, noPath, IOMAIN, IOSC, newCalls = 0, OBS = [];

// reset(): empty model; the set has no tracks until built. Also clears the shared Global, tasks, listeners.
function reset() {
    O = {}; nextId = 10; S = { tracks: [], rets: [], master: 0 }; ME = 0;
    getCalls = 0; setGets = 0; failAll = false; noPath = false; OBS = [];
    vals = {}; apis = {}; observers = {};   // the file loaded below as one global instance (formula tests)
    GS = {}; LISTENERS = []; T = 1000000;
    IOMAIN = add({ type: "IO", kind: "main" });
    IOSC = add({ type: "IO", kind: "sc", routing_type: { display_name: "No Input", identifier: 1 }, routing_channel: { display_name: "", identifier: 0 } });
    S.master = add({ type: "Track", name: "Main", devices: [], is_foldable: 0, group: 0 });
}
// add(o): register an object, return its id.
function add(o) { O[nextId] = o; return nextId++; }
// dev(lat): a plain device with a reported latency.
function dev(lat) { return add({ type: "Device", name: "dev", latency_in_samples: lat, can_have_chains: 0 }); }
// me(): the duckScope device itself.
function me() { ME = dev(0); O[ME].cls = "MaxDevice"; O[ME].inputs = [IOMAIN, IOSC]; return ME; }
// maxDev(lat, type, chan): another Max device (e.g. a second duckScope) with its own sidechain input routing.
function maxDev(lat, type, chan) {
    var main = add({ type: "IO", kind: "main" });
    var sc = add({ type: "IO", kind: "sc", routing_type: { display_name: type, identifier: 5 }, routing_channel: { display_name: chan || "Post FX", identifier: 6 } });
    var id = dev(lat);
    O[id].cls = "MxDeviceAudioEffect"; O[id].inputs = [main, sc];   // class_name Live reports for an M4L audio effect
    return id;
}
// comp(lat, type, chan, scOn, bare): an Ableton Compressor with sidechain routing (bare = answer without the property key).
function comp(lat, type, chan, scOn, bare) {
    var id = dev(lat);
    O[id].cls = "CompressorDevice"; O[id].bare = bare;
    O[id].input_routing_type = { display_name: type, identifier: 5 };
    O[id].input_routing_channel = { display_name: chan || "Post FX", identifier: 6 };
    O[id].params = [add({ type: "Param", name: "Threshold", value: 1 }), add({ type: "Param", name: "S/C On", value: scOn ? 1 : 0 })];
    return id;
}
// rack(lat, chains): a rack with the given reported latency; chains = arrays of device ids.
function rack(lat, chains, rets) {
    var ids = [], rids = [], i;
    for (i = 0; i < chains.length; i++) ids.push(add({ type: "Chain", name: "c", devices: chains[i] }));
    for (i = 0; rets && i < rets.length; i++) rids.push(add({ type: "Chain", name: "r", devices: rets[i] }));
    var id = add({ type: "Device", name: "rack", latency_in_samples: lat, can_have_chains: 1, chains: ids, return_chains: rids });
    return id;
}
// track(name, devs, group): a track in the set (group = id of its group track, 0 none).
function track(name, devs, group, foldable) {
    var id = add({ type: "Track", name: name, devices: devs, is_foldable: foldable ? 1 : 0, group: group || 0, kind: "track" });
    S.tracks.push(id);
    return id;
}
// ret(name, devs): a return track.
function ret(name, devs) {
    var id = add({ type: "Track", name: name, devices: devs, is_foldable: 0, group: 0, kind: "return" });
    S.rets.push(id);
    return id;
}
// finish(): link parents (device -> track / chain, chain -> rack, rack -> container).
function finish() {
    var id, o, i;
    for (id in O) {
        o = O[id];
        if (o.devices) for (i = 0; i < o.devices.length; i++) O[o.devices[i]].parent = Number(id);
        if (o.chains) for (i = 0; i < o.chains.length; i++) O[o.chains[i]].parent = Number(id);
        if (o.return_chains) for (i = 0; i < o.return_chains.length; i++) O[o.return_chains[i]].parent = Number(id);
    }
    O[S.master].kind = "master";
}
// pathOf(id): Live path string of a track.
function pathOf(id) {
    if (id === S.master) return "live_set master_track";
    var i = S.tracks.indexOf(id);
    if (i >= 0) return "live_set tracks " + i;
    i = S.rets.indexOf(id);
    return i >= 0 ? "live_set return_tracks " + i : "";
}
// ids(list): LiveAPI-style id list.
function ids(list) { var o = []; for (var i = 0; i < list.length; i++) o.push("id", list[i]); return o; }

// LiveAPI mock: read-only, counts get calls, refuses audio_inputs[0] / audio_outputs; LiveAPI(callback, path)
// is an observer (its first callback fires when `property` is set); a deleted object reports id 0.
function LiveAPI(a, b) {
    var cb = typeof a === "function" ? a : null;
    var p = String(cb ? b : a), rid;
    newCalls++;
    if (p === "this_device") rid = ME;
    else if (p === "live_set") rid = 1;
    else if (p === "live_set master_track") rid = S.master;
    else rid = parseInt(p.replace("id ", ""), 10);
    this.realId = rid; this.pathStr = p; this.cb = cb; this.prop = "";
    Object.defineProperty(this, "id", { get: function () { return (rid === 1 || O[rid]) ? rid : 0; } });
    Object.defineProperty(this, "type", { get: function () { return rid === 1 ? "Song" : (O[rid] ? O[rid].type : ""); } });
    Object.defineProperty(this, "path", { get: function () { return (O[rid] && O[rid].kind && !noPath) ? pathOf(rid) : ""; } });
    if (cb) OBS.push(this);
}
Object.defineProperty(LiveAPI.prototype, "property", {
    get: function () { return this.prop; },
    set: function (v) {
        if (!this.cb) throw new Error("property set on a plain object");
        if (NOT_OBSERVABLE[String(v)]) { OBS_ERRORS.push(String(v)); return; }   // Live: "property cannot be listened to"
        this.prop = String(v);
        if (this.prop) this.cb([this.prop, 0]);   // Live calls back once at once with the current value
    }
});
LiveAPI.prototype.get = function (prop) {
    getCalls++;
    if (this.owner) this.owner.gets++;
    if (failAll) throw new Error("Live API failed");
    if (this.realId === 1) {
        setGets++;
        if (prop === "tracks") return ids(S.tracks);
        if (prop === "return_tracks") return ids(S.rets);
        throw new Error("unexpected live_set prop " + prop);
    }
    var o = O[this.realId];
    if (!o) throw new Error("dead object " + this.realId);
    if (o.type === "IO") {
        if (o.kind === "main") throw new Error("MAIN INPUT READ");
        var d = {}; d[prop] = o[prop];
        return [JSON.stringify(d)];
    }
    switch (prop) {
    case "devices": case "chains": case "return_chains": return ids(o[prop] || []);
    case "canonical_parent": return ["id", o.parent];
    case "group_track": return ["id", o.group || 0];
    case "audio_inputs": return ids(o.inputs || []);
    case "input_routing_type": case "input_routing_channel": {
        var r = {}; r[o.bare ? "x" : prop] = o[prop];
        return [JSON.stringify(o.bare ? o[prop] : r)];
    }
    case "parameters": return ids(o.params || []);
    case "value": return [o.value];
    case "name": return [o.name];
    case "class_name": return [o.cls || "PluginDevice"];
    case "is_foldable": case "latency_in_samples": case "can_have_chains": return [o[prop] || 0];
    }
    throw new Error("unexpected prop " + prop);
};
LiveAPI.prototype.set = function () { throw new Error("WRITE to Live API"); };
LiveAPI.prototype.call = function () { throw new Error("CALL on Live API"); };

// fire(id, prop): Live reports a change of a property to every active observer of it.
function fire(id, prop) {
    for (var i = 0; i < OBS.length; i++) {
        if (OBS[i].realId === id && OBS[i].prop === prop) OBS[i].cb([prop, 0]);
    }
}
// obsKeys(): sorted "id|property" of all active observers.
function obsKeys() {
    var k = [];
    for (var i = 0; i < OBS.length; i++) if (OBS[i].prop) k.push(OBS[i].realId + "|" + OBS[i].prop);
    return k.sort();
}
// hasObs(id, prop): true if an active observer watches the property.
function hasObs(id, prop) { return obsKeys().indexOf(id + "|" + prop) >= 0; }

// ---- mock Max globals ----
var GS = {}, LISTENERS = [], T = 1000000, TASKS = [], msgs = [], MSG_LOST = false, OBS_ERRORS = [];
// properties Live refuses to observe (seen in Live: group_track); the others here are static values
var NOT_OBSERVABLE = { group_track: 1, canonical_parent: 1, class_name: 1, can_have_chains: 1, is_foldable: 1, audio_inputs: 1 };
Date.now = function () { return T; };
function Global(name) { if (!GS[name]) GS[name] = {}; return GS[name]; }
function Task(fn, obj) { this.fn = fn; this.pending = false; this.ms = null; this.scheduled = 0; this.interval = 0; this.repeating = false; TASKS.push(this); }
Task.prototype.schedule = function (ms) { this.pending = true; this.ms = ms; this.scheduled++; };
Task.prototype.cancel = function () { this.pending = false; this.ms = null; };
Task.prototype.repeat = function () { this.repeating = true; };
Task.prototype.run = function () { this.pending = false; this.fn(); };
// messnamed(name, msg): deliver to every live instance synchronously.
function messnamed(name, msg) {
    msgs.push(name + " " + msg);
    if (name !== "duckScope_pdcmsg_1" || MSG_LOST) return;   // MSG_LOST: named messages never arrive
    var l = LISTENERS.slice();
    for (var i = 0; i < l.length; i++) if (l[i][msg]) l[i][msg]();
}
var posts = [], out0 = [], out1 = [];
function post(s) { posts.push(String(s)); }
function outlet(n) {
    var a = Array.prototype.slice.call(arguments, 1).join(" ");
    (n === 0 ? out0 : out1).push(a);
}
var DEBUG_ON = false;
var autowatch, inlets, outlets;
var SRC = read(ROOT + "/pdc_scan.js");
load(ROOT + "/pdc_scan.js");   // one instance in the global scope: the formula tests call its functions

var cases = 0;
// check(cond, msg): throw with msg if cond is false.
function check(cond, msg) { cases++; if (!cond) throw new Error("FAIL: " + msg + "\n out0=" + JSON.stringify(out0) + "\n out1=" + JSON.stringify(out1) + "\n posts=" + JSON.stringify(posts)); }
// eq(got, want, msg): equality check.
function eq(got, want, msg) { check(got === want, msg + " (got " + got + ", want " + want + ")"); }

// computeOffset(): offset of the duckScope device ME from a cold scan of the mock set.
function computeOffset() {
    vals = {}; apis = {};
    beginScan();
    return offsetFor(String(ME));
}

// 1. normal track
reset(); var a = dev(335), m = me(), b = dev(50); track("T", [a, m, b]); finish();
eq(computeOffset(), 335, "normal track: device before counts, device after ignored");
eq(setGets, 0, "normal track without sidechain does not read the set");
reset(); m = me(); a = dev(335); track("T", [m, a]); finish();
eq(computeOffset(), 0, "duckScope first -> 0");
reset(); a = dev(335); m = me(); track("T", [a, m]); finish(); noPath = true;
eq(computeOffset(), 335, "normal track without Live path info");

// 2. racks reporting 0 -> longest chain; reported value wins
reset(); m = me(); track("T", [rack(0, [[dev(335)], [dev(4367), dev(0)]]), m]); finish();
eq(computeOffset(), 4367, "rack reporting 0 -> longest chain");
reset(); m = me(); track("T", [rack(5120, [[dev(335)], [dev(4367)]]), m]); finish();
eq(computeOffset(), 5120, "rack reported latency wins");
reset(); m = me(); track("T", [rack(0, [[dev(100)]], [[dev(900)]]), m]); finish();
eq(computeOffset(), 900, "return chains count");

// 3. nested racks
reset(); m = me();
track("T", [rack(0, [[rack(0, [[dev(100), dev(200)], [dev(50)]]), dev(10)]]), m]); finish();
eq(computeOffset(), 310, "nested rack recursion");

// 4. inside a rack chain
reset(); var d1 = dev(100), da = dev(335); m = me(); var db = dev(50), dc = dev(4000);
track("T", [d1, rack(0, [[da, m, db], [dc]])]); finish();
eq(computeOffset(), 435, "inside chain: track devices before rack + chain devices before, parallel chain ignored");
reset(); m = me();
track("T", [dev(100), rack(0, [[dev(7), rack(0, [[dev(20), m, dev(1)], [dev(9000)]]), dev(3)], [dev(8000)]])]); finish();
eq(computeOffset(), 127, "nested rack chains: levels add, parallel chains ignored");
reset(); m = me(); var g = track("G", [], 0, true);
track("M", [dev(900)], g); O[g].devices = [dev(40), rack(0, [[m]])]; finish();
eq(computeOffset(), 900 + 40, "inside a chain on a group track");

// 5. group track
reset(); track("Other", [dev(9999)]);
var G = track("G", [], 0, true), NG;
track("M1", [dev(335)], G); track("M2", [dev(4367)], G);
NG = track("NG", [dev(10)], G, true); var t3 = dev(500); track("M3", [t3], NG);
m = me(); O[G].devices = [dev(40), m, dev(77)]; finish();
eq(computeOffset(), 4367 + 40, "group: longest member path + group devices before");
O[t3].latency_in_samples = 5000;
eq(computeOffset(), 5010 + 40, "group: nested group member path = its members + own chain");

// 6. return track
function bigSet() {
    track("A", [dev(335)]);
    var gg = track("GG", [dev(3)], 0, true);
    track("B", [dev(4367)], gg);
    track("C", [dev(1)]);
}
reset(); bigSet(); ret("R", [dev(7)]); var rr = S.rets[0]; m = me(); O[rr].devices.push(m, dev(55)); finish();
eq(computeOffset(), 4370 + 7, "return: longest track path (group chain added) + return devices before");

// 7. Main
reset(); bigSet(); ret("R1", [dev(335)]); ret("R2", [dev(0)]); m = me();
O[S.master].devices = [dev(12), m, dev(1000)]; finish();
eq(computeOffset(), 4370 + 335 + 12, "Main: max track path 4370 (not sum) + max return chain + Main devices before");
reset(); track("A", [dev(100)]); m = me(); O[S.master].devices = [m]; finish();
eq(computeOffset(), 100, "Main with no returns");

// 8. audio sidechain
// setSC(type, channel): set the sidechain Device I/O routing.
function setSC(type, ch) {
    O[IOSC].routing_type = { display_name: type, identifier: 5 };
    O[IOSC].routing_channel = { display_name: ch || "Post FX", identifier: 6 };
}
reset(); m = me(); track("Mine", [rack(5120, [[]]), m]);
var kick = track("Kick", [dev(335), rack(0, [[dev(4367)]])]); finish();
setSC("Kick", "Post FX");
eq(computeOffset(), 5120, "SC: own row larger -> max, not sum");
O[O[kick].devices[0]].latency_in_samples = 6000;
eq(computeOffset(), 6000 + 4367, "SC: source path larger");
O[O[kick].devices[0]].latency_in_samples = 0; O[O[kick].devices[1]].latency_in_samples = 8000;
eq(computeOffset(), 8000, "SC: source path (reported rack) larger than own");
setSC("Kick", "Pre FX");
eq(computeOffset(), 5120, "SC Pre FX tap -> own value");
setSC("No Input", "");
eq(computeOffset(), 5120, "SC No Input -> own value");
setSC("Ext. In", "1");
eq(computeOffset(), 5120, "SC hardware input -> own value");
setSC("Main", "Post Mixer");
eq(computeOffset(), 5120, "SC Main -> own value");
setSC("Kick", "Post Mixer"); O[kick].devices = [dev(9000)];
eq(computeOffset(), 9000, "SC Post Mixer tap counts the track chain");
ret("Verb", [dev(7000)]); finish();
setSC("A-Verb", "Post FX");
eq(computeOffset(), 7000, "SC return source A-Verb");
setSC("Verb", "Post FX");
eq(computeOffset(), 7000, "SC return source by plain name");
var grp = track("Grp", [dev(10)], 0, true); track("GM", [dev(12000)], grp); finish();
setSC("Grp", "Post FX");
eq(computeOffset(), 12010, "SC group source: member path + group chain");
setSC("Nope", "Post FX");
eq(computeOffset(), 5120, "SC unknown source name -> own value");
// SC row with an empty own path
reset(); m = me(); track("Mine", [m]); var k2 = track("Kick", [dev(335)]); finish(); setSC("Kick", "Post FX");
eq(computeOffset(), 335, "SC on a track with nothing before it");

// 10. sidechain alignment of the devices before duckScope
// Example: Bass [Reverb 3, duckScope#1 (From Kick, 335), duckScope#2]; Kick has a duckScope (335)
reset(); var kk = track("Kick", [maxDev(335, "No Input")]);
var d1b = maxDev(335, "Kick", "Post FX"); m = me();
track("Bass", [dev(3), d1b, m]); finish();
eq(computeOffset(), 670, "device before with sidechain: max(3,335)+335 carries downstream");
O[O[d1b].inputs[1]].routing_channel.display_name = "Pre FX";
eq(computeOffset(), 338, "Pre FX tap: no sidechain wait, 3+335");
O[O[d1b].inputs[1]].routing_channel.display_name = "Post FX";
O[O[d1b].inputs[1]].routing_type.display_name = "No Input";
eq(computeOffset(), 338, "No Input: 3+335");
O[O[d1b].inputs[1]].routing_type.display_name = "Kick";
setSC("Kick", "Post FX");
eq(computeOffset(), 670, "own sidechain below arrival -> arrival");
// (b) Compressor before duckScope
reset(); track("Src", [dev(4367)]); m = me(); var cp = comp(20, "Src", "Post FX");
track("Mine", [dev(100), cp, m]); finish();
eq(computeOffset(), 4367 + 20, "Compressor sidechain: max(upstream, source) + latency");
O[cp].input_routing_type.display_name = "No Input";
eq(computeOffset(), 120, "Compressor No Input");
O[cp].input_routing_type.display_name = "Src"; O[cp].input_routing_channel.display_name = "Pre FX";
eq(computeOffset(), 120, "Compressor Pre FX");
O[cp].input_routing_channel.display_name = "Post FX"; O[cp].bare = true;
eq(computeOffset(), 4387, "Compressor routing answered without the property key");
O[cp].cls = "SomethingElse";
eq(computeOffset(), 120, "other device class: no sidechain");
O[cp].cls = "CompressorDevice"; O[cp].bare = false;
COMP_SC_NEEDS_ON = true;
eq(computeOffset(), 120, "S/C On required but off -> no sidechain");
O[O[cp].params[1]].value = 1;
eq(computeOffset(), 4387, "S/C On required and on");
COMP_SC_NEEDS_ON = false;
// (c) sidechained device inside a rack chain before duckScope
reset(); track("Src", [dev(4367)]); m = me();
track("Mine", [dev(100), rack(0, [[maxDev(335, "Src", "Post FX"), m], [dev(9000)]])]); finish();
eq(computeOffset(), 4367 + 335, "sidechained device in a chain compares with the absolute arrival");
// (d) Main: a track whose path contains a sidechained device
reset(); track("K", [dev(4000)]); track("Q", [dev(10), maxDev(335, "K", "Post FX")]); m = me(); O[S.master].devices = [m]; finish();
eq(computeOffset(), 4335, "Main: track path with a sidechained device");
// (e) sidechain cycle terminates
reset(); var ca = track("A", [maxDev(5, "B", "Post FX")]); var cb = track("B", [maxDev(7, "A", "Post FX")]);
m = me(); O[S.master].devices = [m]; finish();
eq(computeOffset(), 12, "sidechain cycle terminates");
// duckScope sidechained from a track whose device sidechains from the own track
reset(); m = me(); track("Mine", [dev(50), m]); track("Y", [maxDev(5, "Mine", "Post FX")]); finish(); setSC("Y", "Post FX");
check(computeOffset() >= 50, "sidechain loop through the own track terminates");


// ---- several instances sharing one Global ----
// makeInst(): a new pdc_scan.js instance in its own scope (own state, own Live API objects, own outlets).
function makeInst() {
    var inst = { out0: [], out1: [], posts: [], owner: { gets: 0, made: 0 } }, before = TASKS.length;
    function LAPI(a, b) { var o = new LiveAPI(a, b); o.owner = inst.owner; inst.owner.made++; return o; }
    function OUT(n) { var a = Array.prototype.slice.call(arguments, 1).join(" "); (n === 0 ? inst.out0 : inst.out1).push(a); }
    var fn = new Function("post", "outlet", "LiveAPI", "Global", "Task", "messnamed", "DEBUG_ON", "autowatch", "inlets", "outlets",
        SRC + "\n;return { bang: bang, auto: auto, rescan: rescan, update: update, scanreq: scanreq, takeover: takeover, tick: tick," +
        " notifydeleted: notifydeleted, peek: function (n) { return eval(n); }, poke: function (n, v) { eval(n + ' = ' + JSON.stringify(v)); } };");
    inst.api = fn(function (s) { inst.posts.push(String(s)); }, OUT, LAPI, Global, Task, messnamed, false, 0, 1, 2);
    inst.scanTask = TASKS[before];
    inst.hbTask = TASKS[before + 1];
    LISTENERS.push(inst.api);
    return inst;
}
// boot(inst, id, autoV): the instance's device id is `id`; optional Auto before bang, then bang.
function boot(inst, id, autoV) { ME = id; if (autoV !== undefined) inst.api.auto(autoV); inst.api.bang(); }
// drop(inst): the instance's js object is deleted.
function drop(inst) { LISTENERS.splice(LISTENERS.indexOf(inst.api), 1); inst.api.notifydeleted(); }
// last(a): last element.
function last(a) { return a[a.length - 1]; }
// GL(): the shared Global of the mock.
function GL() { return GS["duckScope_pdc_1"]; }
// results(): published results.
function results() { return JSON.parse(GL().res || "{}"); }
// regs(): registry.
function regs() { return JSON.parse(GL().reg || "{}"); }
// activeObsOf(inst): number of active observers created by one instance.
function activeObsOf(inst) { var n = 0; for (var i = 0; i < OBS.length; i++) if (OBS[i].owner === inst.owner && OBS[i].prop) n++; return n; }
// size(o): number of keys.
function size(o) { var n = 0; for (var k in o) n++; return n; }

// 11. three instances, one scanner
reset();
var mA = me(), tA = track("A", [dev(100), mA]); var devA = O[tA].devices[0];
var mB = me(), tB = track("B", [dev(300), mB]);
var mC = me(), tC = track("C", [dev(50), mC]);
finish();
var i1 = makeInst(), i2 = makeInst(), i3 = makeInst();
check(i1.api.peek("token") !== i2.api.peek("token") && i2.api.peek("token") !== i3.api.peek("token"), "instances get unique tokens");
check(i1.hbTask.repeating && i1.hbTask.interval === 1000, "heartbeat task repeats every 1000 ms");
i1.api.auto(1); i1.api.rescan(); i1.api.update();
eq(getCalls, 0, "auto / rescan before bang: no Live API access");
check(i1.out0.length === 0 && i1.out1.length === 0, "before bang: no output");
boot(i1, mA);
eq(GL().active, i1.api.peek("token"), "first instance becomes active");
eq(last(i1.out0), "pdcSmp 100", "active instance outputs its result");
eq(last(i1.out1), "pdc 100 1", "view outlet: offset and auto");
check(i1.scanTask.pending === false, "initial observer callbacks do not schedule a scan");
boot(i2, mB, 1);
check(!i2.api.peek("isActive") && i1.api.peek("isActive"), "second instance stays passive");
check(i1.scanTask.pending && i1.scanTask.ms === 250, "scan request from a passive instance reaches the active one (debounced)");
i1.scanTask.run();
eq(last(i2.out0), "pdcSmp 300", "result reaches the second instance");
boot(i3, mC);
eq(last(i3.out0), "pdcSmp 0", "auto 0 instance outputs 0");
eq(last(i3.out1), "pdc 0 0", "auto 0: view outlet");
i1.scanTask.run();
check(results()[mC] === undefined && results()[mA] === 100 && results()[mB] === 300, "no result for an auto 0 instance");
i3.api.auto(1);
eq(last(i3.out0), "pdcSmp 0", "auto 1: last value kept until the result arrives");
eq(last(i3.out1), "pdc 0 1", "auto 1: view outlet");
i1.scanTask.run();
eq(last(i3.out0), "pdcSmp 50", "auto 1: result arrives");
eq(i2.owner.gets + i3.owner.gets, 0, "only the active instance reads Live API values");
eq(i2.owner.made + i3.owner.made, 2, "passive instances create only their this_device object");
check(OBS.length > 0, "observers exist");
check(OBS.every(function (o) { return o.owner === i1.owner; }), "observers only in the active instance");

// warm cache: nothing changed -> no get, no new objects, no new message
var g0 = getCalls, n0 = newCalls, m0 = msgs.length;
i1.api.scanreq(); i1.scanTask.run();
eq(getCalls, g0, "warm scan: no Live API reads");
eq(newCalls, n0, "warm scan: no new LiveAPI objects");
eq(msgs.length, m0, "unchanged results: no update message");
i2.api.rescan();
check(i1.scanTask.pending && i1.scanTask.ms === 250, "rescan from a passive instance reaches the active one");
i1.scanTask.run();
i1.api.rescan();
check(i1.scanTask.pending, "rescan on the active instance schedules a scan");
i1.scanTask.run();

// observers: what is watched, what is not
check(hasObs(devA, "latency_in_samples"), "observes device latency");
check(hasObs(tA, "devices"), "observes track devices");
check(hasObs(IOSC, "routing_type") && hasObs(IOSC, "routing_channel"), "observes the sidechain Device I/O routing");
check(!hasObs(IOMAIN, "routing_type") && !hasObs(IOMAIN, "routing_channel"), "never observes the main input I/O");
check(obsKeys().every(function (k) { return k.indexOf("audio") < 0; }), "no observer on audio inputs / outputs");

// a change: callback invalidates the value, one debounced scan updates the offset
O[devA].latency_in_samples = 400;
g0 = getCalls; n0 = newCalls; var s0 = i1.scanTask.scheduled;
fire(devA, "latency_in_samples"); fire(devA, "latency_in_samples");
check(i1.scanTask.pending && i1.scanTask.ms === 250, "observer callback schedules a scan after 250 ms");
eq(i1.scanTask.scheduled, s0 + 1, "second callback while scheduled does not schedule again");
var o2 = i2.out0.length;
i1.scanTask.run();
eq(last(i1.out0), "pdcSmp 400", "changed latency reaches the offset");
eq(i2.out0.length, o2, "unchanged instances output nothing");
eq(getCalls - g0, 1, "only the changed value is read again");
eq(newCalls - n0, 0, "no new objects for a changed value");
check(!i1.scanTask.pending, "no follow-up scan");

// device added: new object + new observer; removed: pruned + observer stopped
var ob0 = activeObsOf(i1), nd = dev(5000);
O[tA].devices.splice(1, 0, nd); O[nd].parent = tA;
fire(tA, "devices"); i1.scanTask.run();
eq(last(i1.out0), "pdcSmp 5400", "added device counts");
eq(activeObsOf(i1) - ob0, 1, "observer diff: one new observer for the new device");
check(hasObs(nd, "latency_in_samples"), "new device latency observed");
check(i1.api.peek("apis")[String(nd)] !== undefined, "new device object kept");
O[tA].devices.splice(1, 1); delete O[nd];
fire(tA, "devices"); i1.scanTask.run();
eq(last(i1.out0), "pdcSmp 400", "removed device no longer counts");
check(i1.api.peek("apis")[String(nd)] === undefined && i1.api.peek("vals")[String(nd)] === undefined, "cache pruning: deleted device released");
check(!hasObs(nd, "latency_in_samples"), "observer diff: removed device observer stopped");
eq(activeObsOf(i1), ob0, "observer count back to before");
var kept = size(i1.api.peek("apis"));
check(kept < 30, "cache holds only used entries (" + kept + ")");

// instance whose device vanished without notifydeleted is unregistered by the scan
O[tB].devices.pop(); delete O[mB]; fire(tB, "devices"); i1.scanTask.run();
check(regs()[mB] === undefined && results()[mB] === undefined && results()[mA] === 400, "stale registry entry removed, others still computed");

// 12. active instance deleted -> another takes over at once; results of the others stay
check(regs()[mA] !== undefined && regs()[mC] !== undefined, "registry holds the live instances");
drop(i1);
eq(activeObsOf(i1), 0, "deleted active instance stops all its observers");
check(regs()[mA] === undefined && results()[mA] === undefined, "deleted instance unregistered, result removed");
eq(GL().active, i2.api.peek("token"), "next instance takes over at once");
check(i2.api.peek("isActive") && !i3.api.peek("isActive"), "exactly one active instance");
check(i2.owner.gets > 0 && i3.owner.gets === 0, "new active scans, the other stays passive");
eq(last(i3.out0), "pdcSmp 50", "results kept after takeover");
i3.api.rescan();
check(i2.scanTask.pending, "rescan reaches the new active instance");
i2.scanTask.run();

// heartbeat: stale beat -> takeover after it was seen unchanged over a full tick
for (var q = 0; q < 6; q++) { T += 1000; i2.api.tick(); i3.api.tick(); }
check(i2.api.peek("isActive") && !i3.api.peek("isActive"), "a beating active instance is not replaced");
eq(Number(GL().beat), T, "active instance refreshes the heartbeat");
i3.api.poke("seenTok", ""); T += 10000; i3.api.tick();
check(!i3.api.peek("isActive"), "stale beat seen for the first time: wait one more tick");
T += 1000; i3.api.tick();
check(i3.api.peek("isActive") && GL().active === i3.api.peek("token"), "stale beat unchanged over a full tick: take over");
i2.api.tick();
check(!i2.api.peek("isActive") && i2.api.peek("apis") && size(i2.api.peek("apis")) === 0 && size(i2.api.peek("observers")) === 0, "old active instance drops the role, caches and observers");
GL().active = ""; i2.api.tick();
check(i2.api.peek("isActive"), "free role is claimed on the next tick");
i3.api.tick();
check(!i3.api.peek("isActive") && activeObsOf(i3) === 0, "only one active after a double claim");

// 13. shared set-wide values: a track instance and a Main instance in one scan
reset();
track("A", [dev(335)]); var gg = track("GG", [dev(3)], 0, true); track("B", [dev(4367)], gg); track("C", [dev(1)]);
ret("R1", [dev(335)]); ret("R2", [dev(0)]);
var mT = me(); track("T", [dev(7), mT]);
var mM = me(); O[S.master].devices = [dev(12), mM]; finish();
var j1 = makeInst(), j2 = makeInst();
boot(j1, mT, 1); boot(j2, mM, 1); j1.scanTask.run();
eq(last(j1.out0), "pdcSmp 7", "track instance in a big set");
eq(last(j2.out0), "pdcSmp " + (4370 + 335 + 12), "Main instance in the same scan");
setGets = 0;
j1.api.poke("vals", {}); j1.api.poke("apis", {}); j1.api.scanreq(); j1.scanTask.run();
eq(setGets, 2, "set-wide values are read once per scan for all instances");

// 14. failed scans: caches cleared, retry with growing delays, one error line
reset(); var mF = me(), tF = track("F", [dev(335), mF]); finish();
var f1 = makeInst(); boot(f1, mF, 1);
eq(last(f1.out0), "pdcSmp 335", "single instance computes its own offset");
failAll = true;
fire(O[tF].devices[0], "latency_in_samples"); f1.scanTask.run();
eq(f1.scanTask.ms, 1000, "retry 1: 1 s");
eq(obsKeys().length, 0, "failure: observers stopped");
eq(size(f1.api.peek("apis")), 0, "failure: caches cleared");
f1.scanTask.run(); eq(f1.scanTask.ms, 5000, "retry 2: 5 s");
f1.scanTask.run(); eq(f1.scanTask.ms, 15000, "retry 3: 15 s");
f1.scanTask.run(); eq(f1.scanTask.ms, 60000, "retry 4: 60 s");
f1.scanTask.run(); eq(f1.scanTask.ms, 60000, "retry 5: stays 60 s");
eq(f1.posts.length, 1, "one error line for the same failure");
check(f1.posts[0].indexOf("duckScope: ") === 0, "error prefix");
eq(f1.out0.length, 2, "failing scan: no output change");
failAll = false; O[O[tF].devices[0]].latency_in_samples = 336;
f1.scanTask.run();
eq(last(f1.out0), "pdcSmp 336", "recovered: new value output");
check(obsKeys().length > 0, "recovered: observers back");
failAll = true; fire(O[tF].devices[0], "latency_in_samples"); f1.scanTask.run();
eq(f1.scanTask.ms, 1000, "success resets the retry delay");
failAll = false;
check(f1.posts.join("").indexOf("pdc ") < 0 && f1.posts.length === 1, "no info posts without DEBUG");

// 15. message / output logic of one instance
reset(); var mG = me(), aG = dev(335); track("T", [aG, mG]); finish();
var h = makeInst();
h.api.auto(0); h.api.bang();
check(h.out0.join("|") === "pdcSmp 0" && h.out1.join("|") === "pdc 0 0", "bang with auto 0 outputs zero");
eq(getCalls, 0, "auto 0 alone: no Live API reads");
eq(obsKeys().length, 0, "auto 0 alone: no observers");
h.api.auto(1);
check(h.out0.join("|") === "pdcSmp 0|pdcSmp 0|pdcSmp 335" && h.out1[2] === "pdc 335 1", "auto 1: forced output, then the result: " + h.out0);
h.api.update(); h.api.update();
eq(h.out0.length, 3, "update without change: no output");
h.api.auto(1);
eq(h.out0.length, 4, "auto 1 again: forced output once, unchanged result adds none");
O[aG].latency_in_samples = 400; fire(aG, "latency_in_samples"); h.scanTask.run();
eq(last(h.out0), "pdcSmp 400", "change -> output");
var oL = h.out0.length;
h.api.auto(0);
check(h.out0[oL] === "pdcSmp 0" && h.out1[oL] === "pdc 0 0", "auto 0 -> zero outputs");
h.scanTask.run();
eq(obsKeys().length, 0, "auto 0: observers stopped");
eq(size(h.api.peek("apis")), 0, "auto 0: caches cleared");
h.api.auto(1);
eq(h.out0[oL + 1], "pdcSmp 400", "auto 1: last value kept until recomputed");
eq(h.out0.length, oL + 2, "auto 1: recomputed same value -> no further output");
// device missing
reset(); me(); finish(); var hz = makeInst(); ME = 99999; hz.api.bang();
check(hz.out0.join("|") === "pdcSmp 0", "this_device missing: bang still outputs");
check(hz.posts.length === 1 && /this_device/.test(hz.posts[0]), "this_device missing: one error line");

// 15b. named messages lost: own result, results of others, scan requests and takeover still arrive
reset(); MSG_LOST = true;
var mL1 = me(), tL1 = track("L1", [dev(100), mL1]); var dL1 = O[tL1].devices[0];
var mL2 = me(); track("L2", [dev(300), mL2]);
finish();
var l1 = makeInst(), l2 = makeInst();
boot(l1, mL1, 1);
eq(last(l1.out0), "pdcSmp 100", "lost messages: active instance gets its own result directly");
boot(l2, mL2, 1);
check(!l1.scanTask.pending, "lost messages: scan request not yet seen");
l1.api.tick();
check(l1.scanTask.pending, "lost messages: heartbeat picks up the scan request");
l1.scanTask.run();
check(last(l2.out0) !== "pdcSmp 300", "lost messages: passive instance not yet updated");
l2.api.tick();
eq(last(l2.out0), "pdcSmp 300", "lost messages: heartbeat delivers the result");
O[dL1].latency_in_samples = 700; fire(dL1, "latency_in_samples"); l1.scanTask.run();
eq(last(l1.out0), "pdcSmp 700", "lost messages: change reaches the active instance at once");
drop(l1);
l2.api.tick();
check(l2.api.peek("isActive"), "lost messages: heartbeat takes over a freed role");
MSG_LOST = false;

// 15c. grouping: group_track cannot be observed; the output routing observer catches (un)grouping
reset(); OBS_ERRORS = [];
var gG = track("G", [], 0, true); track("M1", [dev(335)], gG); var gT2 = track("T2", [dev(4000)]);
var mG = me(); O[gG].devices = [mG]; finish();
var gi = makeInst(); boot(gi, mG, 1);
eq(last(gi.out0), "pdcSmp 335", "group: longest member path");
eq(OBS_ERRORS.length, 0, "no observer on a property Live cannot observe (" + OBS_ERRORS.join(",") + ")");
check(hasObs(gT2, "output_routing_type"), "track output routing observed");
O[gT2].group = gG; fire(gT2, "output_routing_type"); gi.scanTask.run();
eq(last(gi.out0), "pdcSmp 4000", "track moved into the group -> offset follows");
O[gT2].group = 0; fire(gT2, "output_routing_type"); gi.scanTask.run();
eq(last(gi.out0), "pdcSmp 335", "track moved out of the group -> offset follows");
drop(gi);

// 16. read-only: the mock throws on set / call / main input read, so every scan above proved it; check the guards
var threw = 0;
try { new LiveAPI("live_set").set("x", 1); } catch (e) { threw++; }
try { new LiveAPI("live_set").call("x"); } catch (e) { threw++; }
eq(threw, 2, "mock refuses set / call");
check(!/\.set\(|\.call\(/.test(SRC.replace(/\/\/.*$/gm, "")), "pdc_scan.js has no set / call");
check(!/audio_outputs/.test(SRC.replace(/\/\/.*$/gm, "")), "pdc_scan.js never reads audio_outputs");

print("PDC SCAN TEST OK (" + cases + " checks)");
