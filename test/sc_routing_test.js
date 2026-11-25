// sc_routing_test.js - jsc test for sc_routing.js
// What: runs sc_routing.js against a mock LiveAPI whose Device I/O data is the Live API probe
//       result of 2026-11-17 (2 audio inputs, 1 audio output, 1 MIDI input) and checks the menus
//       and the routing writes.
// Why:  the routing code cannot run outside Live; this guards the safety rules (main input /
//       output never touched), the menu protocol and the set-form fallback.
// Run:  jsc test/sc_routing_test.js -- <project root>   (tools/run_tests.py does this)
// Prints "SC ROUTING TEST OK" on success, throws on the first failure.

var ROOT = arguments[0] || ".";

// ---- mock Live data (from the probe) ----
var AUDIO_TYPES = [["Ext. In", 1], ["Aviate", 19], ["Kick", 34], ["Bass", 35], ["4-Audio", 40],
                   ["A-Ambience Medium", 16], ["Main", 17], ["No Input", 18]];
var AUDIO_CHANNELS = [["Pre FX", 50], ["Post FX", 51], ["Post Mixer", 52]];
var MIDI_TYPES = [["All Ins", 21], ["Computer Keyboard", 22], ["M4", 23], ["Kick", 24], ["Bass", 25], ["No Input", 26]];
var MIDI_CHANNELS = [["All Channels", 60], ["Ch. 1", 61]];

// mkList(pairs): [[name, id], ...] -> [{display_name, identifier}, ...]
function mkList(pairs) {
    var out = [];
    for (var i = 0; i < pairs.length; i++) out.push({ display_name: pairs[i][0], identifier: pairs[i][1] });
    return out;
}

// Device I/O objects by id; NONE = the "no type chosen" state seen in the probe.
var IO = {
    27: { kind: "audio_out", types: mkList([["Ext. Out", 30], ["No Output", 33]]), type: { display_name: "No Output", identifier: 33 }, chans: mkList([["", 29]]), chan: { display_name: "", identifier: 29 } },
    28: { kind: "audio_main", types: mkList(AUDIO_TYPES), type: { display_name: "No Input", identifier: 18 }, chans: mkList([["", 0]]), chan: { display_name: "", identifier: 0 } },
    29: { kind: "audio_sc", types: mkList(AUDIO_TYPES), type: { display_name: "No Input", identifier: 18 }, chans: mkList([["", 0]]), chan: { display_name: "", identifier: 0 } },
    30: { kind: "midi", types: mkList(MIDI_TYPES), type: { display_name: "No Input", identifier: 26 }, chans: mkList([["", 20]]), chan: { display_name: "", identifier: 20 } }
};
var writes = [];          // [id, prop, identifier] of every accepted set
var rejected = 0;         // set calls in a form the mock does not accept
var ACCEPT_FORM = "json"; // the mock Live accepts only JSON-string dicts (exercises the fallback)
var observerCount = 0;
var OWN_ID = 103;         // this_device canonical_parent = track "Bass" (in the set)

// LiveAPI mock: new LiveAPI(path) or new LiveAPI(callback, path); get / set / property.
function LiveAPI(a, b) {
    var path = typeof a === "function" ? b : a;
    if (typeof a === "function") observerCount++;
    this.path = path;
    this.id = path === "this_device" ? 26 : path === "this_device canonical_parent" ? OWN_ID : parseInt(String(path).replace("id ", ""), 10);
}
var TRACK_NAMES = { 101: "Aviate", 102: "Kick", 103: "Bass", 104: "4-Audio", 201: "Ambience Medium" };
LiveAPI.prototype.get = function (prop) {
    if (this.path === "live_set") {
        if (prop === "tracks") return ["id", 101, "id", 102, "id", 103, "id", 104];
        if (prop === "return_tracks") return ["id", 201];
        throw new Error("unexpected live_set prop " + prop);
    }
    if (this.path === "live_set master_track") return ["Main"];
    if (TRACK_NAMES[this.id]) return [TRACK_NAMES[this.id]];
    if (this.path === "this_device") {
        if (prop === "audio_inputs") return ["id", 28, "id", 29];
        if (prop === "audio_outputs") return ["id", 27];
        if (prop === "midi_inputs") return ["id", 30];
        throw new Error("unexpected device prop " + prop);
    }
    var o = IO[this.id];
    if (o.kind === "audio_main" || o.kind === "audio_out") throw new Error("MAIN I/O READ: " + this.id);
    var v = { available_routing_types: o.types, routing_type: o.type,
              available_routing_channels: o.chans, routing_channel: o.chan }[prop];
    var d = {}; d[prop] = v;
    return [JSON.stringify(d)];
};
LiveAPI.prototype.set = function (prop, a, b) {
    var o = IO[this.id];
    if (!o || o.kind === "audio_main" || o.kind === "audio_out") throw new Error("MAIN I/O WRITE: " + this.id);
    var ident = null;
    if (ACCEPT_FORM === "json" && typeof a === "string" && b === undefined) ident = JSON.parse(a).identifier;
    if (ident === null) { rejected++; throw new Error("bad form"); }
    if (prop === "routing_type") {
        for (var i = 0; i < o.types.length; i++) if (o.types[i].identifier === ident) o.type = o.types[i];
        // choosing a track gives it real channels (as Live does)
        o.chans = mkList(o.kind === "midi" ? MIDI_CHANNELS : AUDIO_CHANNELS);
        o.chan = o.chans[1] || o.chans[0];
    } else if (prop === "routing_channel") {
        for (var k = 0; k < o.chans.length; k++) if (o.chans[k].identifier === ident) o.chan = o.chans[k];
    }
    writes.push([this.id, prop, ident]);
};

// ---- Max globals ----
var posts = [];
var outs = [[], []];
function post(s) { posts.push(String(s)); }
// outlet(n, ...): _parameter_range is recorded as "R:<item>|<item>" (items stay separate atoms), others joined by space.
function outlet(n) {
    var a = Array.prototype.slice.call(arguments, 1);
    outs[n].push(a[0] === "_parameter_range" ? "R:" + a.slice(1).join("|") : a.join(" "));
}

var DEBUG_ON = true;
var autowatch, inlets, outlets;   // Max js object properties (strict mode needs them to exist)
load(ROOT + "/sc_routing.js");

// check(cond, msg): throw with msg if cond is false.
function check(cond, msg) { if (!cond) throw new Error("FAIL: " + msg + "\n outs0=" + JSON.stringify(outs[0]) + "\n outs1=" + JSON.stringify(outs[1]) + "\n posts=" + JSON.stringify(posts)); }
// lastMenu(n): the items and selection of live.menu n after the last _parameter_range.
function lastMenu(n) {
    var o = outs[n], items = [], sel = null;
    for (var i = 0; i < o.length; i++) {
        if (o[i].indexOf("R:") === 0) items = o[i].slice(2).split("|");
        if (o[i].indexOf("set ") === 0) sel = parseInt(o[i].slice(4), 10);
    }
    return { items: items, sel: sel };
}

// 1. messages before the Live API is ready do nothing
source(1); type(2);
check(outs[0].length === 0 && writes.length === 0, "nothing before bang");

// 2. live.thisdevice -> audio SC list in From, selection No Input
bang();
var m = lastMenu(0);
check(m.items.join("|") === "Aviate|Kick|4-Audio|A-Ambience Medium|Main|No Input", "audio types in From (Ext. In + own track Bass hidden)");
check(m.sel === 5, "No Input selected");
check(observerCount === 8, "8 observers (4 props x 2 Device I/O), got " + observerCount);

// 3. pick Kick -> written to the SIDECHAIN input (id 29) only; Tap gets Pre FX / Post FX / Post Mixer
type(1);
check(writes.length === 1 && writes[0][0] === 29 && writes[0][1] === "routing_type" && writes[0][2] === 34, "Kick -> id 29");
check(lastMenu(0).sel === 1, "Kick selected");
check(lastMenu(1).items.join("|") === "Pre FX|Post FX|Post Mixer" && lastMenu(1).sel === 1, "Tap list + Post FX");
check(posts.join("").indexOf("routing set via json form") >= 0, "set form reported once");

// 4. Tap -> Pre FX
channel(0);
check(writes[1][0] === 29 && writes[1][1] === "routing_channel" && writes[1][2] === 50, "Pre FX -> id 29");

// 5. MIDI -> MIDI list (the live.routing bug: it showed <none>)
source(2);
m = lastMenu(0);
check(m.items.join("|") === "Kick|No Input" && m.sel === 1, "MIDI types in From (hardware + own track hidden)");
type(0);
check(writes[2][0] === 30 && writes[2][2] === 24, "MIDI Kick -> id 30");
var rejBefore = rejected;
type(1);
check(writes[3][0] === 30 && writes[3][2] === 26, "MIDI No Input -> id 30");
check(rejected === rejBefore, "known form used first (no rejected attempts)");

// 6. back to Audio keeps the audio choice
source(1);
check(lastMenu(0).sel === 1 && lastMenu(0).items[0] === "Aviate", "Audio again shows Kick");

// 7. Off shows the audio SC list too; out-of-range pick ignored
source(0);
var n = writes.length;
type(99);
check(writes.length === n, "out-of-range pick ignored");

// 8. never touched main input / output
for (var w = 0; w < writes.length; w++) check(writes[w][0] === 29 || writes[w][0] === 30, "write only to 29 / 30");
check(posts.join("").indexOf("could not") < 0 && posts.join("").indexOf("failed") < 0, "no error posts");

// 9. own track current (old saved set): routing unchanged, no selection, one log line
source(1);
IO[29].type = { display_name: "Bass", identifier: 35 };
posts.length = 0; var nw = writes.length;
bang(); bang();
check(writes.length === nw && IO[29].type.identifier === 35, "own-track routing not changed");
check(lastMenu(0).sel === lastMenu(0).items.length - 1 && lastMenu(0).items[lastMenu(0).sel] === "-", "trailing - selected when own track is current");
var nr = outs[0].length; nw = writes.length;
type(lastMenu(0).items.length - 1);
check(writes.length === nw && outs[0].length === nr + 1 && outs[0][nr].indexOf("set ") === 0, "pick of trailing - ignored, set re-sent");
var ownLines = posts.join("").split("own track selected as sidechain - choose another track").length - 1;
check(ownLines === 1, "own-track-current logged once, got " + ownLines);
IO[29].type = { display_name: "No Input", identifier: 18 };

// 9b. empty list -> "-" item + set 0; pick of it ignored
var saveTypes = IO[29].types; IO[29].types = mkList([]); onLiveChange();
check(lastMenu(0).items.join("|") === "-" && lastMenu(0).sel === 0, "empty list -> - and set 0");
nw = writes.length; type(0);
check(writes.length === nw, "pick of empty-list - ignored");
IO[29].types = saveTypes; onLiveChange();

// 10. duplicate name: another track also called Bass -> entry kept, one log line, ids decide
TRACK_NAMES[104] = "Bass";
posts.length = 0; bang(); bang();
check(lastMenu(0).items.indexOf("Bass") >= 0, "duplicate-name own track kept");
check(posts.join("").split("could not be hidden").length - 1 === 1, "duplicate name logged once");
TRACK_NAMES[104] = "4-Audio";

// 11. renamed own track: hidden by id under the new name
TRACK_NAMES[103] = "Bass 2"; AUDIO_TYPES[3][0] = "Bass 2";
IO[29].types = mkList(AUDIO_TYPES); onLiveChange();
check(lastMenu(0).items.indexOf("Bass 2") < 0, "renamed own track still hidden");

print("SC ROUTING TEST OK (" + writes.length + " writes, " + outs[0].length + " From msgs, " + outs[1].length + " Tap msgs)");
