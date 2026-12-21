// sc_routing.js - sidechain source menus through the Live API
//
// What: fills the strip's "From" menu (track / input) and the Set panel's "Tap" menu (Pre FX /
//       Post FX / Post Mixer ...) from this device's Live Device I/O objects, and sets the routing
//       when the user picks an entry. SC Source decides which Device I/O the menus show:
//       Off / Audio -> the audio SIDECHAIN input, MIDI -> the MIDI input.
// Why:  Max's live.routing object can point at only one port per device and, when switched from
//       audio_inputs to midi_inputs, reported "types <none>". The Live API
//       reads both Device I/O objects at the same time, so no port switching.
// Safety: audio_inputs[0] is the device's MAIN input and audio_outputs[0] its main output - this
//       file never reads or writes them. Only audio_inputs[1] (sidechain pair 3/4 of
//       `plugin~ 1 2 3 4`) and midi_inputs[0] are used.
// Messages in: bang (from live.thisdevice: Live API ready -> init), source 0|1|2 (SC Source),
//       type <menu index>, channel <menu index>.
// Outlets: 0 -> From live.menu, 1 -> Tap live.menu (`_parameter_range <name> ...` then `set <index>`).
//       Trailing "-" items (empty list / own track hidden) are placeholders: picking one is ignored.
// Own track hidden - the From menu never lists the track this device sits
//       on (Live delays an own-track sidechain by one buffer, and it feeds back with the ducker).
//       Excluded by track id; kept (with a log line) if another track has the same name. A saved
//       set that already routes from the own track is left unchanged (menu: no selection, log line).
//       Renames: the own track's menu entry follows via the Device I/O observers (available_routing_types).
// From lists only tracks, return tracks, Main and No Input (hardware inputs hidden).
// Live API objects: the observers are stopped (`property = ""`) before init() re-creates them and when
//       the js object is deleted; the track / return track / master objects used for the name list
//       are cached per track id (ids are stable for an object's lifetime), so repeated refreshes
//       create no new LiveAPI objects. Names are still read fresh on every refresh.
// Setting a dict property: the exact LiveAPI set syntax for dict values is not in the local docs,
//       so setRouting() tries three forms and reads the value back; the first that works is kept
//       and reported once in the Max Console ("duckScope: routing set via ...").

"use strict";

// Max js globals: plain assignment (a `var` here shadows the js object property, Max then ignores it)
autowatch = 0;
inlets = 1;
outlets = 2;
var self = this;   // the js object: Max's outlet() needs it as `this` (strict mode: plain calls have none)

var AUDIO_SC_INDEX = 1;   // audio_inputs[1] = sidechain pair (index 0 = main input, never touched)
var MIDI_INDEX = 0;       // midi_inputs[0]
var SET_FORMS = ["object", "json", "key-value"];

var mode = 0;             // SC Source: 0 Off, 1 Audio, 2 MIDI
var ready = false;        // true after init() found the Device I/O objects
var io = { audio: null, midi: null };
var observers = [];       // LiveAPI observers (kept referenced so they stay alive)
var quiet = false;        // true while observers are created / stopped: their callbacks must not refresh
var thisDev = null;       // LiveAPI "this_device" (created once)
var setApi = null;        // LiveAPI "live_set" (created once)
var masterApi = null;     // LiveAPI "live_set master_track" (created once)
var trackApis = {};       // track id -> LiveAPI for tracks / return tracks, pruned after each pass
var shown = [[], []];     // per outlet: list of {display_name, identifier} currently in the menu
var DEBUG = (typeof DEBUG_ON !== "undefined") ? DEBUG_ON : false;  // informational Console output (tests set DEBUG_ON); errors always print
var shownKey = ["", ""];  // per outlet: items signature, to skip re-filling an unchanged menu
var shownSel = [-1, -1];  // per outlet: index last sent with `set` (re-sent after an ignored "-" pick)
var ownHidden = false;    // true if sourceNames() hid the own track from the From menu
var ownNames = {};        // display names of the hidden own track
var ownLogged = "";       // last own-track log note ("dup" / "cur"), avoids repeating it
var setForm = -1;         // index into SET_FORMS that worked, -1 = unknown yet

// log(text): one Max Console line, only for problems and the one-time set-form note.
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

// readProp(api, prop): a dict property of a Device I/O as a JS value (list or {display_name,
// identifier}); LiveAPI returns it as a JSON string like '{"routing_type": {...}}'. null on error.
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

// currentIO(): the Device I/O the menus show for the current SC Source (MIDI -> MIDI input, else audio SC).
function currentIO() {
    return mode === 2 ? io.midi : io.audio;
}

// fillMenu(out, list, current): rebuild one live.menu (only if its items changed) and select `current`.
// Protocol (live.menu, verified): ONE `_parameter_range <item> ...` message replaces all items
// (each name is one atom, names with spaces stay one symbol), then `set <index>`. Empty list -> item "-" + set 0.
// Current entry not in the list (own track hidden) -> extra trailing "-" item, selected; real names keep 0..n-1.
function fillMenu(out, list, current) {
    list = list || [];
    var names = [];
    for (var i = 0; i < list.length; i++) names.push(list[i].display_name || "-");
    var idx = -1;
    if (current) {
        for (var j = 0; j < list.length; j++) {
            if (list[j].identifier === current.identifier) idx = j;
        }
    }
    var items = names.slice();
    var sel = idx;
    if (names.length === 0) { items = ["-"]; sel = 0; }
    else if (idx < 0 && current && out === 0) { items.push("-"); sel = names.length; }
    var key = items.join("\u0001");
    if (key !== shownKey[out] || names.length === 0) {
        outlet.apply(self, [out, "_parameter_range"].concat(items));
        shownKey[out] = key;
    }
    shown[out] = list;
    if (sel >= 0) { outlet(out, "set", sel); shownSel[out] = sel; }
}

// trackApi(id, seen): the cached LiveAPI object of a track id (created on first use); marks the id in `seen`.
function trackApi(id, seen) {
    var key = String(id);
    seen[key] = 1;
    if (!trackApis[key]) trackApis[key] = new LiveAPI("id " + id);
    return trackApis[key];
}

// nameOf(api): the "name" property of a LiveAPI object as one string.
function nameOf(api) {
    var v = api.get("name");
    return (v && v.join) ? v.join(" ") : String(v);
}

// ownId(): id (string) of the track this device sits on, via this_device canonical_parent; null on error.
function ownId() {
    try {
        if (!thisDev) thisDev = new LiveAPI("this_device");
        var p = idsOf(thisDev.get("canonical_parent"));
        return p.length ? String(p[0]) : null;
    } catch (e) {
        return null;
    }
}

// sourceNames(): set of allowed From entries = names of the set's tracks, return tracks (also
// with Live's "A-" letter prefix), the main track, plus "Main" and "No Input". The device's OWN
// track is left out, decided by track id: its names are dropped unless
// another track has the same name (then kept, one log line). Sets ownHidden / ownNames for
// refresh(). LiveAPI objects are reused across calls; those of deleted tracks are released after a
// successful pass. null if the Live API fails (then nothing is filtered).
function sourceNames() {
    var names = { "Main": 1, "No Input": 1 };
    var own = ownId();
    var ownList = [];          // names (incl. "A-" form) of the own track
    ownHidden = false;
    ownNames = {};
    try {
        if (!setApi) setApi = new LiveAPI("live_set");
        var set = setApi;
        var seen = {};
        // add(id, list): other tracks' names go to `names`, the own track's names to ownList
        var add = function (id, list) {
            for (var i = 0; i < list.length; i++) {
                if (own !== null && String(id) === own) ownList.push(list[i]);
                else names[list[i]] = 1;
            }
        };
        var tracks = idsOf(set.get("tracks"));
        for (var i = 0; i < tracks.length; i++) add(tracks[i], [nameOf(trackApi(tracks[i], seen))]);
        var rets = idsOf(set.get("return_tracks"));
        for (var r = 0; r < rets.length; r++) {
            var n = nameOf(trackApi(rets[r], seen));
            add(rets[r], [n, String.fromCharCode(65 + r) + "-" + n]);
        }
        if (!masterApi) masterApi = new LiveAPI("live_set master_track");
        add(masterApi.id, [nameOf(masterApi)]);
        for (var key in trackApis) {
            if (!seen[key]) delete trackApis[key];
        }
    } catch (e) {
        return null;
    }
    for (var k = 0; k < ownList.length; k++) {
        if (names[ownList[k]]) {
            if (DEBUG && ownLogged !== "dup") log("own track name is not unique - could not be hidden from the From menu");
            ownLogged = "dup";
        } else {
            ownNames[ownList[k]] = 1;
            ownHidden = true;
        }
    }
    return names;
}

// tracksOnly(list): drop hardware entries (Ext. In, All Ins, Computer Keyboard, audio / MIDI
// interfaces) from a routing type list, keep tracks, return tracks, Main, No Input (hardware inputs hidden).
function tracksOnly(list) {
    var names = sourceNames();
    if (!list || !names) return list;
    var out = [];
    for (var i = 0; i < list.length; i++) {
        if (names[list[i].display_name]) out.push(list[i]);
    }
    return out;
}

// checkOwnCurrent(curType): if the current routing is the hidden own track (old saved set), log it
// once; the routing itself is left unchanged.
function checkOwnCurrent(curType) {
    var isOwn = ownHidden && curType && ownNames[curType.display_name];
    if (isOwn && ownLogged !== "cur") log("own track selected as sidechain - choose another track");
    if (isOwn) ownLogged = "cur";
    else if (ownLogged === "cur") ownLogged = "";
}

// refresh(): show the current Device I/O's types (From) and channels (Tap) with their selection.
function refresh() {
    if (!ready) return;
    var cur = currentIO();
    if (!cur) {
        fillMenu(0, [], null);
        fillMenu(1, [], null);
        return;
    }
    var curType = readProp(cur, "routing_type");
    fillMenu(0, tracksOnly(readProp(cur, "available_routing_types")), curType);
    checkOwnCurrent(curType);
    fillMenu(1, readProp(cur, "available_routing_channels"), readProp(cur, "routing_channel"));
}

// onLiveChange(): observer callback (track added / renamed / routing changed) -> refresh the menus.
// Ignored while observers are being created / stopped (setting `property` fires the callback once).
function onLiveChange() {
    if (quiet) return;
    refresh();
}

// stopObservers(): stop every observer (`property = ""`) and drop the references.
function stopObservers() {
    quiet = true;
    for (var i = 0; i < observers.length; i++) {
        try {
            observers[i].property = "";
        } catch (e) {
            // object already invalid - nothing to stop
        }
    }
    observers = [];
    quiet = false;
}

// ioApi(old, id): the Device I/O object for `id`, reusing `old` when it already points at that id.
function ioApi(old, id) {
    return (old && String(old.id) === String(id)) ? old : new LiveAPI("id " + id);
}

// observe(id): watch the four routing properties of one Device I/O.
function observe(id) {
    var props = ["available_routing_types", "routing_type", "available_routing_channels", "routing_channel"];
    for (var i = 0; i < props.length; i++) {
        var o = new LiveAPI(onLiveChange, "id " + id);
        o.property = props[i];
        observers.push(o);
    }
}

// init(): find the sidechain audio input and the MIDI input of this device, start observing them.
function init() {
    ready = false;
    stopObservers();
    shownKey = ["", ""];
    shownSel = [-1, -1];
    try {
        if (!thisDev) thisDev = new LiveAPI("this_device");
        var dev = thisDev;
        var ain = idsOf(dev.get("audio_inputs"));
        var mid = idsOf(dev.get("midi_inputs"));
        io.audio = ain.length > AUDIO_SC_INDEX ? ioApi(io.audio, ain[AUDIO_SC_INDEX]) : null;
        io.midi = mid.length > MIDI_INDEX ? ioApi(io.midi, mid[MIDI_INDEX]) : null;
        if (!io.audio) log("no audio sidechain input (audio_inputs count " + ain.length + ")");
        if (!io.midi) log("no MIDI input (midi_inputs count " + mid.length + ")");
        quiet = true;
        if (io.audio) observe(ain[AUDIO_SC_INDEX]);
        if (io.midi) observe(mid[MIDI_INDEX]);
        quiet = false;
        ready = true;
        refresh();
    } catch (e) {
        quiet = false;
        log("sidechain routing init failed: " + e);
    }
}

// notifydeleted(): Max calls this when the js object is deleted -> stop the observers, release the cached objects.
function notifydeleted() {
    ready = false;
    stopObservers();
    trackApis = {};
    thisDev = setApi = masterApi = null;
    io.audio = io.midi = null;
}

// trySet(api, prop, id, form): one attempt to set a dict property in one syntax form.
function trySet(api, prop, id, form) {
    if (SET_FORMS[form] === "object") api.set(prop, { identifier: id });
    else if (SET_FORMS[form] === "json") api.set(prop, JSON.stringify({ identifier: id }));
    else api.set(prop, "identifier", id);
}

// setRouting(api, prop, id): set routing_type / routing_channel to the entry with this identifier,
// verified by reading it back. Tries the known-good form first, then the others.
function setRouting(api, prop, id) {
    var order = [];
    if (setForm >= 0) order.push(setForm);
    for (var f = 0; f < SET_FORMS.length; f++) if (f !== setForm) order.push(f);
    for (var i = 0; i < order.length; i++) {
        try {
            trySet(api, prop, id, order[i]);
        } catch (e) {
            // wrong form for this LiveAPI version - try the next one
        }
        var now = readProp(api, prop);
        if (now && now.identifier === id) {
            if (setForm !== order[i]) {
                setForm = order[i];
                if (DEBUG) log("routing set via " + SET_FORMS[setForm] + " form");
            }
            return true;
        }
    }
    log("could not set " + prop + " (identifier " + id + ")");
    return false;
}

// pick(out, prop, idx): user chose menu entry idx in umenu `out` -> set that property, refresh.
function pick(out, prop, idx) {
    if (!ready) return;
    var cur = currentIO();
    var item = shown[out][idx];
    if (idx >= shown[out].length) {   // trailing "-" placeholder picked: no routing change, show the real state
        if (shownSel[out] >= 0) outlet(out, "set", shownSel[out]);
        return;
    }
    if (!cur || !item) return;
    setRouting(cur, prop, item.identifier);
    refresh();
}

// bang(): live.thisdevice fired, the Live API is ready.
function bang() {
    init();
}

// source(v): SC Source changed (0 Off, 1 Audio, 2 MIDI) -> show that Device I/O's lists.
function source(v) {
    mode = v | 0;
    shownKey = ["", ""];
    shownSel = [-1, -1];
    refresh();
}

// type(idx): From menu pick.
function type(idx) {
    pick(0, "routing_type", idx | 0);
}

// channel(idx): Tap menu pick.
function channel(idx) {
    pick(1, "routing_channel", idx | 0);
}
