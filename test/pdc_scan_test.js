// pdc_scan_test.js - jsc test for pdc_scan.js
// What: runs pdc_scan.js against a mock Live API (tracks, groups, returns, Main, racks with chains,
//       sidechain Device I/O) and checks the computed delay-compensation offsets (the expected
//       values follow measurements made in Live) and the message / outlet logic.
// Why:  the Live API cannot run outside Live; this guards the formula, the read-only / sidechain
//       index safety rules and the output-on-change behaviour.
// Run:  jsc test/pdc_scan_test.js -- <project root>   (tools/run_tests.py does this)
// Prints "PDC SCAN TEST OK" on success, throws on the first failure.

var ROOT = arguments[0] || ".";

// ---- mock Live model ----
var O, nextId, S, ME, getCalls, setGets, failAll, noPath, IOMAIN, IOSC;

// reset(): empty model; the set has no tracks until built.
function reset() {
    O = {}; nextId = 10; S = { tracks: [], rets: [], master: 0 }; ME = 0;
    getCalls = 0; setGets = 0; failAll = false; noPath = false;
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

// LiveAPI mock: read-only, counts get calls, refuses audio_inputs[0] / audio_outputs.
function LiveAPI(path) {
    this.pathStr = String(path);
    var p = this.pathStr;
    if (p === "this_device") this.id = ME;
    else if (p === "this_device canonical_parent") this.id = O[ME].parent;
    else if (p === "live_set") this.id = 1;
    else if (p === "live_set master_track") this.id = S.master;
    else this.id = parseInt(p.replace("id ", ""), 10);
    if (this.id !== 1 && !O[this.id]) throw new Error("no object " + p);
    var o = O[this.id];
    this.type = this.id === 1 ? "Song" : o.type;
    this.path = (o && o.kind && !noPath) ? pathOf(this.id) : "";
}
LiveAPI.prototype.get = function (prop) {
    getCalls++;
    if (failAll) throw new Error("Live API failed");
    if (this.id === 1) {
        setGets++;
        if (prop === "tracks") return ids(S.tracks);
        if (prop === "return_tracks") return ids(S.rets);
        throw new Error("unexpected live_set prop " + prop);
    }
    var o = O[this.id];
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

// ---- Max globals ----
var posts = [], out0 = [], out1 = [];
function post(s) { posts.push(String(s)); }
function outlet(n) {
    var a = Array.prototype.slice.call(arguments, 1).join(" ");
    (n === 0 ? out0 : out1).push(a);
}
var DEBUG_ON = false;
var autowatch, inlets, outlets;
load(ROOT + "/pdc_scan.js");

var cases = 0;
// check(cond, msg): throw with msg if cond is false.
function check(cond, msg) { cases++; if (!cond) throw new Error("FAIL: " + msg + "\n out0=" + JSON.stringify(out0) + "\n out1=" + JSON.stringify(out1) + "\n posts=" + JSON.stringify(posts)); }
// eq(got, want, msg): numeric equality check.
function eq(got, want, msg) { check(got === want, msg + " (got " + got + ", want " + want + ")"); }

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
// Live finding: Bass [Reverb 3, duckScope#1 (From Kick, 335), duckScope#2]; Kick has a duckScope (335)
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

// 9. message / output logic
reset(); a = dev(335); m = me(); track("T", [a, m]); finish();
posts.length = 0; out0.length = 0; out1.length = 0;
auto(1);
eq(getCalls, 0, "auto before bang: no Live API access");
check(out0.length === 0 && out1.length === 0, "auto before bang: no output");
poll(); rescan();
check(out0.length === 0 && getCalls === 0, "poll / rescan before bang ignored");
bang();
check(out0.join("|") === "pdcSmp 335" && out1.join("|") === "pdc 335 1", "bang outputs both outlets: " + out0 + " / " + out1);
poll(); rescan();
eq(out0.length, 1, "poll unchanged -> no output");
O[a].latency_in_samples = 400;
poll();
check(out0.join("|") === "pdcSmp 335|pdcSmp 400" && out1[1] === "pdc 400 1", "poll change -> output");
O[a].latency_in_samples = 500;
rescan();
check(out0[2] === "pdcSmp 500", "rescan change -> output");
auto(1);
eq(out0.length, 4, "auto 1 again -> output always");
auto(0);
check(out0[4] === "pdcSmp 0" && out1[4] === "pdc 0 0", "auto 0 -> zero outputs");
var n0 = getCalls; poll(); rescan();
check(out0.length === 5 && getCalls === n0, "poll / rescan ignored while auto 0");
bang();
check(out0[5] === "pdcSmp 0" && out1[5] === "pdc 0 0", "bang with auto 0 outputs zero");
auto(1);
check(out0[6] === "pdcSmp 500", "auto 1 -> scan + output");
// failures keep the last value, one error line per distinct message
posts.length = 0; failAll = true;
poll(); poll(); poll();
eq(out0.length, 7, "failing scan -> no output change");
eq(posts.length, 1, "failing scan -> one error line");
check(posts[0].indexOf("duckScope: ") === 0, "error prefix");
auto(1);
check(out0[7] === "pdcSmp 500", "forced output after failure keeps last value");
eq(posts.length, 1, "same error not posted again");
failAll = false; poll();
eq(out0.length, 8, "recovered unchanged -> no output");
check(posts.join("").indexOf("pdc ") < 0, "no info posts without DEBUG");
// device not available
reset(); m = me(); track("T", [m]); finish(); ME = 99999; var before = out0.length;
poll();
check(out0.length === before, "this_device missing -> keep value");

print("PDC SCAN TEST OK (" + cases + " checks)");
