/*
 ui.js  --  replica of the duckScope device UI around the real scope view, plus transport, Info box and tour

 WHAT   Builds the device from device/info.js (every presentation box of the patch: position, menu items,
        range, default, unit, Info title + text) at its true pixel size: strip, Set row groups
        (Scope / Duck / Clip), separators, dimming rules, drop-down menus, bars and dials with Live-like
        mouse handling. Controls that the scope view reacts to send the same messages the patch sends
        (gain, draw, ramp, duck, clip, ...); the others keep their state only. Also builds the transport
        bar (Play / Stop, tempo, signal), the Info box and the four tour cards with a "Try this" button.
 WHY    Shows what the device looks like and does in Live without Live. Needs shim.js, device/scope_view.js,
        device/info.js and demo.js loaded first; DUCKUI.init() builds everything and starts the demo.
 PICTURE  Duck, Trigger, Depth, Threshold, Scope shows, Duck Ch, Clip, Clip Thresh, Delta and Offset (trim in ms) change the
        processed column data in demo.js (an approximation, see there). Auto Offset (default On) sends the view `pdc 0 <auto>`:
        the demo has no upstream devices, so the corner text reads "PDC 0 smp (0.0 ms)" while Auto is On. A Cmd-click align in
        the scope answers `offsetset <ms>`, which lands on the Offset bar.
 VISUAL ONLY  Tap, Slope, OS, Curve, Link, TP Safe, Lo, Hi, X-Over (Depth alone sets the ducking). Big shows the scope
        enlarged in an overlay (a scaled copy of the picture, not a second view).
*/

"use strict";

(function (root) {
    var doc = root.document;
    var PATCH = root.DUCKUI_PATCH || [];
    var DD = null;                                    // DUCKDEMO, set in init()
    var WIN = [0.5, 1, 2, 4, 8, 16];                  // Window menu index -> beats
    var HEAD_COL = { ovLabel: "#1fb0d8", duckHdrLabel: "#00d38d", clipHdrLabel: "#ff5559", stripScLabel: "#8fd0ff" };
    var SIGNALS = [["perc", "Perc loop"], ["sweep", "Sweep"], ["noise", "Noise"], ["kick", "Kick"], ["bass", "Bass"]];
    var TRACKS = [["kick", "1 Kick"], ["bass", "2 Bass"], ["perc", "3 Perc"], ["sweep", "4 Sweep"], ["noise", "5 Noise"]];
    var TAP_ITEMS = ["Post FX", "Pre FX", "Post Mixer"];
    var EFFECT_MSG = { Gain: "gain", Draw: "draw", Ghost: "ghost", Playhead: "playhead", Grid: "grid", XUnits: "xunits", Ramp: "ramp",
        Stereo: "stereo", Meter: "meter", SCView: "scview", SCRamp: "scramp", Duck: "duck", Clip: "clip", clipDelta: "clipdelta",
        dkDuckCh: "duckch", SCSource: "srcmode", clipThresh: "clipthr", Offset: "offset" };
    // PARAM: controls that change the processed picture -> DUCKDEMO.setParam name.
    var PARAM = { Duck: "duck", SCSource: "trig", dkDepth: "depth", dkThresh: "thresh", dkScopeSrc: "src", dkDuckCh: "duckCh",
        Clip: "clip", clipThresh: "clipThresh", clipDelta: "delta", Offset: "offset" };

    var V = {};              // control id -> current value (menu index, 0/1, or float)
    var C = {};              // control id -> its patch description
    var E = {};              // control id -> { el, update() }
    var UI = { open: false, big: false, playing: true, signal: "perc", scId: "kick", lastSc: null, shapeItems: [], shapeSel: 0, popup: null };

    // el(tag, cls, parent): create an element with a class and append it to parent.
    function el(tag, cls, parent) {
        var e = doc.createElement(tag);
        if (cls) e.className = cls;
        if (parent) parent.appendChild(e);
        return e;
    }

    // clamp(v, a, b): v limited to [a, b].
    function clamp(v, a, b) { return Math.max(a, Math.min(b, v)); }

    // send(name, v): call a message handler of the scope view if it exists (same as the patch's `send ---view`).
    function send(name, v) {
        if (typeof root[name] === "function") root[name](v);
    }

    // place(e, c): position an element at the control's presentation rectangle.
    function place(e, c) {
        e.style.left = c.rect[0] + "px"; e.style.top = c.rect[1] + "px";
        e.style.width = c.rect[2] + "px"; e.style.height = c.rect[3] + "px";
    }

    // fmt(c, v): display text of a float value by the box's unit style (1 float, 3 Hz, 4 dB, 5 percent, 9 ms).
    function fmt(c, v) {
        if (c.unit === 4) return v.toFixed(1) + " dB";
        if (c.unit === 5) return Math.round(v) + " %";
        if (c.unit === 3) return Math.round(v) + " Hz";
        if (c.unit === 1) return v.toFixed(3);
        if (c.unit === 9) return v.toFixed(1) + " ms";
        return v.toFixed(2);
    }

    // stepOf(c): value grid of a float control (rounding after a drag); 0.1 for dB and ms boxes.
    function stepOf(c) { return (c.unit === 4 || c.unit === 9) ? 0.1 : c.unit === 1 ? 0.001 : 1; }

    // toFrac(c, v) / fromFrac(c, f): value <-> 0..1 position with the control's exponent.
    function toFrac(c, v) { return Math.pow(clamp((v - c.min) / (c.max - c.min), 0, 1), 1 / (c.exp || 1)); }
    function fromFrac(c, f) { return c.min + (c.max - c.min) * Math.pow(clamp(f, 0, 1), c.exp || 1); }

    // itemsOf(c): menu items of a control (From and Tap are set up by the page, the rest come from the patch).
    function itemsOf(c) {
        if (c.id === "scType") return ["-"].concat(availTracks().map(function (t) { return t[1]; }));
        if (c.id === "scChannel") return TAP_ITEMS;
        return c.enum || [];
    }

    // availTracks(): fake tracks for From; the track the device sits on (the chosen signal) is left out.
    function availTracks() { return TRACKS.filter(function (t) { return t[0] !== UI.signal; }); }

    // scTrack(): signal id the sidechain listens to, or null.
    function scTrack() {
        var a = availTracks();
        for (var i = 0; i < a.length; i++) if (a[i][0] === UI.scId) return UI.scId;
        return null;
    }

    // updateSc(): tell the demo which signal the sidechain lane shows (only with Trigger = Audio and a track chosen)
    // and which track triggers the shape (Audio and MIDI).
    function updateSc() {
        var t = scTrack(), want = (V.SCSource === 1 && t) ? t : "none";
        DD.setTrigTrack(V.SCSource >= 1 ? t : null);
        if (want === UI.lastSc) return;
        UI.lastSc = want;
        DD.setSidechain(want);
    }

    // dimmed(id): true when the control currently has no effect (same rules as the device's dimming script).
    function dimmed(id) {
        var duck = V.Duck === 1, clip = V.Clip === 1;
        switch (id) {
        case "dkShapeMenu": case "dkDepth": case "dkDepthLabel": case "dkDepthLo": case "dkDepthHi": case "dkXoSlope": case "dkXoSlopeLabel":
            return !duck;
        case "dkXover": return !duck || V.dkDepthLo === V.dkDepthHi;
        case "dkThresh": case "dkThreshLabel": return !duck || V.SCSource !== 1;
        case "dkDuckCh": case "dkDuckChLabel": return !duck && !clip;
        case "clipCurve": case "clipCurveLabel": case "clipOs": case "clipOsLabel": case "clipDelta": case "clipTp": return !clip;
        case "clipLink": return !clip || V.dkDuckCh !== 0;
        }
        return false;
    }

    // refreshDim(): apply the dimming classes to all controls.
    function refreshDim() {
        Object.keys(E).forEach(function (id) {
            var d = dimmed(id);
            if (E[id].el.classList) E[id].el.classList.toggle("dim", d);
        });
    }

    // refreshOpen(): show / hide the Set groups, widen or narrow the device.
    function refreshOpen() {
        var w = UI.open ? 900 : 548;
        doc.getElementById("dev").style.width = w + "px";
        doc.getElementById("devwrap").style.width = w + "px";
        Object.keys(E).forEach(function (id) {
            var c = C[id];
            if (c.rect[0] >= 546) E[id].el.style.display = UI.open ? "" : "none";
        });
        if (E.ovToggle) E.ovToggle.update();
    }

    // setValue(id, v): set a control, redraw it, send its message, update dimming and the dependent controls.
    function setValue(id, v) {
        var c = C[id];
        if (!c) return;
        if (c.cls === "live.menu" || c.cls === "live.text") v = Math.round(v);
        else v = clamp(v, c.min, c.max);
        V[id] = v;
        if (E[id]) E[id].update();
        effect(id, v);
        refreshDim();
    }

    // effect(id, v): what a changed control does (messages to the scope view, demo calls).
    function effect(id, v) {
        if (id === "Window") DD.setWindow(WIN[v]);
        else if (id === "Freeze") DD.setFreeze(v);
        else if (id === "scType") {
            var a = availTracks();
            UI.scId = v > 0 && a[v - 1] ? a[v - 1][0] : null;
            updateSc();
        } else if (id === "autoOffset") { if (typeof root.pdc === "function") root.pdc(0, v); }   // no upstream devices: PDC is 0
        else if (EFFECT_MSG[id]) send(EFFECT_MSG[id], v);
        if (PARAM[id]) DD.setParam(PARAM[id], v);
        if (id === "SCSource") updateSc();
    }

    // showInfo(title, text): fill the Info box; no arguments shows the hint.
    function showInfo(title, text) {
        var box = doc.getElementById("info");
        box.innerHTML = "";
        if (!title) { el("span", "hint", box).textContent = "Hover over a control to see what it does."; return; }
        el("b", null, box).textContent = title;
        el("span", null, box).textContent = text;
    }

    // bindInfo(e, title, text): hover (mouse) and tap (touch) show the Info text of an element.
    function bindInfo(e, title, text) {
        e.addEventListener("mouseenter", function () { showInfo(title, text); });
        e.addEventListener("mouseleave", function () { showInfo(); });
        e.addEventListener("pointerdown", function (ev) { if (ev.pointerType === "touch") showInfo(title, text); });
    }

    // closePopup(): remove the open drop-down list.
    function closePopup() {
        if (UI.popup) { UI.popup.parentNode.removeChild(UI.popup); UI.popup = null; }
    }

    // openPopup(anchor, items, current, pick): drop-down list under anchor. items = strings, "<separator>", or
    // {s: text, off: true} for a disabled entry; pick(index) is called for an enabled entry.
    function openPopup(anchor, items, current, pick) {
        closePopup();
        var p = el("div", "popup", doc.body), r = anchor.getBoundingClientRect();
        items.forEach(function (it, i) {
            var o = typeof it === "string" ? { s: it } : it, row = el("div", o.s === "<separator>" ? "sep" : "", p);
            if (o.s !== "<separator>") row.textContent = o.s;
            if (i === current) row.classList.add("on");
            if (o.off) row.classList.add("off");
            if (o.s === "<separator>" || o.off) return;
            row.addEventListener("pointerdown", function (ev) { ev.stopPropagation(); });
            row.addEventListener("click", function (ev) { ev.stopPropagation(); closePopup(); pick(i); });
        });
        p.style.minWidth = Math.max(r.width, 60) + "px";
        var h = p.offsetHeight || 0, top = r.bottom + 1;
        if (top + h > (root.innerHeight || 600) && r.top - h > 0) top = r.top - h - 1;
        p.style.left = r.left + "px"; p.style.top = top + "px";
        UI.popup = p;
    }

    // makeMenu(c, parent, cls): a drop-down button for a live.menu (or the transport / shape menu); returns the element.
    function makeMenu(c, parent) {
        var b = el("button", "menu el", parent);
        b.type = "button";
        place(b, c);
        b.addEventListener("click", function (ev) {
            ev.stopPropagation();
            if (UI.popup && UI.popup.anchor === b) { closePopup(); return; }
            openPopup(b, itemsOf(c), V[c.id], function (i) { setValue(c.id, i); });
            if (UI.popup) UI.popup.anchor = b;
        });
        E[c.id] = { el: b, update: function () { b.textContent = itemsOf(c)[V[c.id]] || "-"; } };
        return b;
    }

    // makeToggle(c, parent): a live.text button (parameter toggle, or the page-local Set / Big buttons).
    function makeToggle(c, parent) {
        var b = el("button", "tx el" + (c.id === "Clip" ? " clipbtn" : ""), parent);
        b.type = "button";
        place(b, c);
        var local = !c.enum;
        function on() { return local ? (c.id === "ovToggle" ? UI.open : UI.big) : V[c.id] === 1; }
        E[c.id] = { el: b, update: function () {
            b.setAttribute("aria-pressed", on() ? "true" : "false");
            b.textContent = on() && c.texton ? c.texton : c.text;
        } };
        b.addEventListener("click", function () {
            if (c.id === "ovToggle") { UI.open = !UI.open; refreshOpen(); }
            else if (c.id === "bigToggle") setBig(!UI.big);
            else setValue(c.id, V[c.id] === 1 ? 0 : 1);
        });
        return b;
    }

    // startDrag(ev, onMove): vertical drag with pointer capture; onMove(dyUp, shift) gets the movement since the last event
    // (up = positive). Double-click is handled by the caller.
    function startDrag(ev, onMove) {
        ev.preventDefault();
        var y = ev.clientY, target = ev.currentTarget;
        if (target.setPointerCapture && ev.pointerId !== undefined) { try { target.setPointerCapture(ev.pointerId); } catch (e) { /* ignore */ } }
        function move(e) { onMove(y - e.clientY, e.shiftKey); y = e.clientY; }
        function up() {
            target.removeEventListener("pointermove", move);
            target.removeEventListener("pointerup", up);
            target.removeEventListener("pointercancel", up);
        }
        target.addEventListener("pointermove", move);
        target.addEventListener("pointerup", up);
        target.addEventListener("pointercancel", up);
    }

    // bindFloat(e, c): drag changes the value (Shift = fine), double-click resets to the default.
    function bindFloat(e, c) {
        e.addEventListener("pointerdown", function (ev) {
            var f = toFrac(c, V[c.id]);
            startDrag(ev, function (dy, shift) {
                // a millisecond box (unit 9) spans -50 .. +1600 ms: drag 16x finer so single 0.1 ms steps can be reached
                f = clamp(f + dy * (shift ? 0.0005 : 0.005) / (c.unit === 9 ? 16 : 1), 0, 1);
                var s = stepOf(c);
                setValue(c.id, Math.round(fromFrac(c, f) / s) * s);
            });
        });
        e.addEventListener("dblclick", function () { setValue(c.id, c.init); });
    }

    // makeBar(c, parent): a live.numbox shown as a horizontal-fill bar.
    function makeBar(c, parent) {
        var b = el("div", "nbar el" + (c.id === "clipThresh" ? " clip" : ""), parent);
        place(b, c);
        b.tabIndex = 0;
        b.setAttribute("role", "slider");
        var fill = el("i", null, b), txt = el("b", null, b), bipolar = c.min === -c.max;
        E[c.id] = { el: b, update: function () {
            var f = toFrac(c, V[c.id]) * 100;
            if (bipolar) { fill.style.left = Math.min(f, 50) + "%"; fill.style.width = Math.abs(f - 50) + "%"; }
            else fill.style.width = f + "%";
            txt.textContent = fmt(c, V[c.id]);
        } };
        bindFloat(b, c);
        return b;
    }

    // makeDial(c, parent): a live.dial drawn as SVG (name above, value below).
    function makeDial(c, parent) {
        var d = el("div", "dial el", parent);
        place(d, c);
        d.tabIndex = 0;
        d.setAttribute("role", "slider");
        var w = c.rect[2], a0 = 135, a1 = 405, cx = w / 2, cy = 22, r = 12;
        function pt(a) { return [cx + r * Math.cos(a * Math.PI / 180), cy + r * Math.sin(a * Math.PI / 180)]; }
        function arc(from, to) {
            var p0 = pt(from), p1 = pt(to);
            return "M" + p0[0] + "," + p0[1] + " A" + r + "," + r + " 0 " + (to - from > 180 ? 1 : 0) + " 1 " + p1[0] + "," + p1[1];
        }
        var names = { dkDepthLo: "Lo", dkDepthHi: "Hi", dkXover: "X-Over" };
        E[c.id] = { el: d, update: function () {
            var ang = a0 + (a1 - a0) * toFrac(c, V[c.id]), n = pt(ang);
            d.innerHTML = "<svg width=\"" + w + "\" height=\"48\" aria-hidden=\"true\">" +
                "<text x=\"" + cx + "\" y=\"7\" fill=\"#a8a8a8\" font-size=\"9\" text-anchor=\"middle\" font-family=\"inherit\">" + (names[c.id] || c.short) + "</text>" +
                "<path d=\"" + arc(a0, a1) + "\" stroke=\"#4f4f4f\" stroke-width=\"3\" fill=\"none\"/>" +
                "<path d=\"" + arc(a0, Math.max(a0 + 0.1, ang)) + "\" stroke=\"#4dc0d3\" stroke-width=\"3\" fill=\"none\"/>" +
                "<line x1=\"" + cx + "\" y1=\"" + cy + "\" x2=\"" + n[0] + "\" y2=\"" + n[1] + "\" stroke=\"#d0d0d0\" stroke-width=\"1.5\"/>" +
                "<text x=\"" + cx + "\" y=\"46\" fill=\"#c9c9c9\" font-size=\"9\" text-anchor=\"middle\" font-family=\"inherit\">" + fmt(c, V[c.id]) + "</text></svg>";
        } };
        bindFloat(d, c);
        return d;
    }

    // makeLabel(c, parent): a comment box (heading or label).
    function makeLabel(c, parent) {
        var e = el("div", "el " + (c.fontsize >= 11 ? "head" : "lab"), parent);
        place(e, c);
        e.textContent = c.text;
        if (HEAD_COL[c.id]) e.style.color = HEAD_COL[c.id];
        E[c.id] = { el: e, update: function () { } };
        return e;
    }

    // makeShapeMenu(c, parent): the Duck Shape menu; its items follow what the scope view builds (Custom + factory shapes),
    // followed by the four user slots, disabled (the browser has no shape library file).
    function makeShapeMenu(c, parent) {
        var b = el("button", "menu el", parent);
        b.type = "button";
        place(b, c);
        function list() {
            var L = UI.shapeItems.slice();
            L.push("<separator>");
            for (var i = 1; i <= 4; i++) L.push({ s: "User " + i, off: true });
            return L;
        }
        b.addEventListener("click", function (ev) {
            ev.stopPropagation();
            if (UI.popup && UI.popup.anchor === b) { closePopup(); return; }
            openPopup(b, list(), UI.shapeSel, function (i) { send("shapemenu", i); });
            if (UI.popup) UI.popup.anchor = b;
        });
        E[c.id] = { el: b, update: function () { b.textContent = UI.shapeItems[UI.shapeSel] || "Custom"; } };
        return b;
    }

    // onOutlet(args): follow the scope view's outlet messages; `shapemenu clear / append / set` fill the Shape menu, `clipthrset` (threshold tab) sets Clip Thresh and answers `clipthr` like the patch, `offsetset <ms>` (Cmd-click align) sets the Offset trim.
    function onOutlet(a) {
        if (a[1] === "offsetset") { setValue("Offset", Number(a[2])); return; }
        if (a[1] === "clipthrset") { effect("clipThresh", Number(a[2])); V.clipThresh = Number(a[2]); return; }
        if (a[1] !== "shapemenu") return;
        if (a[2] === "clear") UI.shapeItems = [];
        else if (a[2] === "append") UI.shapeItems.push(String(a[3]));
        else if (a[2] === "set") UI.shapeSel = Number(a[3]) || 0;
        if (E.dkShapeMenu) E.dkShapeMenu.update();
    }

    // buildDevice(): create every control of the patch inside #dev.
    function buildDevice() {
        var dev = doc.getElementById("dev");
        PATCH.forEach(function (c) {
            C[c.id] = c;
            if (c.init !== null && c.init !== undefined) V[c.id] = c.init;
            if (c.cls === "live.menu" && c.id === "scChannel") V[c.id] = 0;
            if (c.id === "scType") V[c.id] = 1;
            var e = null;
            if (c.cls === "live.line") { e = el("div", "sep", dev); e.style.left = (c.rect[0] + 2) + "px"; E[c.id] = { el: e, update: function () { } }; }
            else if (c.cls === "comment") e = makeLabel(c, dev);
            else if (c.id === "dkShapeMenu") e = makeShapeMenu(c, dev);
            else if (c.cls === "live.menu") e = makeMenu(c, dev);
            else if (c.cls === "live.text") e = makeToggle(c, dev);
            else if (c.cls === "live.numbox") e = makeBar(c, dev);
            else if (c.cls === "live.dial") e = makeDial(c, dev);
            if (e && c.info) bindInfo(e, c.title, c.info);
        });
        // static "i" icon of the settings (top right, like the device): opens the project page
        var ic = el("a", "info-icon el", dev);
        ic.href = "https://github.com/T0bC/duckScope";
        ic.target = "_blank";
        ic.rel = "noopener";
        ic.innerHTML = '<svg viewBox="0 0 12 12" aria-hidden="true"><path d="M6 .5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11zM6 2.8a.8.8 0 1 0 0 1.6a.8.8 0 1 0 0-1.6zM6 5.4a.8.8 0 0 1 .8.8v3.2a.8.8 0 0 1-1.6 0V6.2a.8.8 0 0 1 .8-.8z"/></svg>';
        ic.style.left = "884px"; ic.style.top = "3px";
        C.infoIcon = { id: "infoIcon", rect: [884, 3, 12, 12], cls: "icon" };
        E.infoIcon = { el: ic, update: function () { } };
        bindInfo(ic, "About duckScope", "Opens the duckScope page (tutorial and demo) in your browser. When a newer release is available the icon shows a dot and a click opens the releases page instead.");
        V.clipThresh = -6;                            // the Clip Thresh parameter has no control of its own (the scope's tab sets it)
        var sc = root.DUCKUI_SCOPE;
        if (sc) bindInfo(doc.getElementById("scope"), sc.title, sc.info);
    }

    // updateAll(): redraw every control from its value.
    function updateAll() {
        Object.keys(E).forEach(function (id) { E[id].update(); });
        refreshDim();
        refreshOpen();
    }

    // setBig(on): show / hide the enlarged copy of the scope picture.
    function setBig(on) {
        UI.big = on;
        var ov = doc.getElementById("bigov"), cv = doc.getElementById("bigcanvas"), src = doc.getElementById("scope");
        ov.hidden = !on;
        if (E.bigToggle) E.bigToggle.update();
        if (!on) return;
        var dpr = root.SHIM.dpr || 1;
        cv.width = 840 * dpr; cv.height = 338 * dpr;
        cv.style.width = "840px";
        var ctx = cv.getContext("2d");
        (function loop() {
            if (!UI.big) return;
            ctx.drawImage(src, 0, 0, cv.width, cv.height);
            root.requestAnimationFrame(loop);
        }());
    }

    // setSet(on): open / close the Set groups.
    function setSet(on) { UI.open = on; refreshOpen(); }

    // setSignal(id): choose the signal the device sits on; the From list drops that track.
    function setSignal(id) {
        UI.signal = id;
        var a = availTracks();
        if (!scTrack()) UI.scId = a.length ? a[0][0] : null;
        V.scType = UI.scId ? 1 + a.map(function (t) { return t[0]; }).indexOf(UI.scId) : 0;
        DD.setSignal(id);
        if (E.scType) E.scType.update();
        if (UI.sigBtn) UI.sigBtn.textContent = SIGNALS.filter(function (s) { return s[0] === id; })[0][1];
        UI.lastSc = null;
        updateSc();
    }

    // buildTransport(): Play / Stop, tempo display, Signal menu and the source note.
    function buildTransport() {
        var t = doc.getElementById("transport");
        var play = el("button", "tp play", t), stop = el("button", "tp stop", t);
        play.type = stop.type = "button";
        play.setAttribute("aria-label", "Play"); stop.setAttribute("aria-label", "Stop");
        play.innerHTML = "<svg viewBox=\"0 0 12 12\"><path d=\"M2 1 L11 6 L2 11 Z\"/></svg>";
        stop.innerHTML = "<svg viewBox=\"0 0 12 12\"><rect x=\"2\" y=\"2\" width=\"8\" height=\"8\"/></svg>";
        function sync() {
            play.setAttribute("aria-pressed", UI.playing ? "true" : "false");
            stop.setAttribute("aria-pressed", UI.playing ? "false" : "true");
        }
        play.addEventListener("click", function () { UI.playing = true; DD.setPlaying(true); sync(); });
        stop.addEventListener("click", function () { UI.playing = false; DD.setPlaying(false); sync(); });
        sync();
        UI.bpm = el("div", "lcd", t);
        UI.bpm.textContent = "123 BPM";
        el("span", "tlabel", t).textContent = "Signal";
        var sb = el("button", "tmenu", t);
        sb.type = "button";
        UI.sigBtn = sb;
        sb.textContent = "Perc loop";
        sb.addEventListener("click", function (ev) {
            ev.stopPropagation();
            if (UI.popup && UI.popup.anchor === sb) { closePopup(); return; }
            openPopup(sb, SIGNALS.map(function (s) { return s[1]; }), SIGNALS.map(function (s) { return s[0]; }).indexOf(UI.signal),
                function (i) { setSignal(SIGNALS[i][0]); });
            if (UI.popup) UI.popup.anchor = sb;
        });
        el("span", "note", t).textContent = "The device sits on this signal. For the sidechain, use the device's own Trigger and From menus.";
    }

    // pulse(ids): outline the controls (and the Signal menu for "signal") for about 1.5 seconds.
    function pulse(ids) {
        ids.forEach(function (id) {
            var e = id === "signal" ? UI.sigBtn : (E[id] && E[id].el);
            if (!e || !e.classList) return;
            e.classList.remove("pulse");
            void e.offsetWidth;
            e.classList.add("pulse");
            root.setTimeout(function () { e.classList.remove("pulse"); }, 1600);
        });
    }

    // TOUR: the four cards. `set` = control values, `signal` = signal id, `open` = open the Set groups, `shape` = shape preset name.
    var TOUR = [
        { title: "Scope", text: "The scope draws your sound as a waveform that sweeps across the screen in time with the beat. Colours show which frequencies are playing, so a kick and a hi-hat look different at a glance. Window sets how much time one sweep covers.",
          signal: "sweep", open: true, set: { Draw: 1, Ramp: 5, Window: 3 }, mark: ["signal", "Draw", "Ramp", "Window"] },
        { title: "Sidechain", text: "A sidechain is another track's sound that the device listens to. Choose the track in From and set Trigger to Audio, and the scope draws that track too, as a lane above the waveform, so you can see where it hits.",
          signal: "bass", open: true, set: { SCSource: 1, SCView: 0 }, scTrack: "kick", mark: ["signal", "SCSource", "scType", "SCView"] },
        { title: "Duck", text: "Ducking turns the sound down for a moment, for example under a kick, so the two do not fight. Switch Duck on and draw the dip on the scope: click to add a point, drag to move it. With Trigger on Beat the dip repeats every Window; Audio starts it when the sidechain gets loud, MIDI when a note arrives.",
          signal: "bass", set: { Duck: 1, SCSource: 0 }, shape: "Pump", mark: ["signal", "Duck", "SCSource", "dkShapeMenu"] },
        { title: "Clip", text: "A clipper flattens the peaks above a threshold, so the sound can be made louder without going over the limit. With Clip on, the scope shows the threshold and the part that would be cut off. Curve changes how soft the cut is.",
          signal: "perc", open: true, set: { Clip: 1 }, mark: ["signal", "Clip", "clipCurve"] }
    ];

    // runTour(t): apply a tour preset and pulse the controls it changed.
    function runTour(t) {
        Object.keys(C).forEach(function (id) {               // start from the device defaults (Auto Offset On, Offset 0, ...) so nothing carries over
            var c = C[id];
            if (id === "ovToggle" || id === "bigToggle" || id === "scType" || c.init === null || c.init === undefined) return;
            if (c.cls === "live.menu" || c.cls === "live.text" || c.cls === "live.numbox" || c.cls === "live.dial") setValue(id, c.init);
        });
        if (t.signal) setSignal(t.signal);
        if (t.open) setSet(true);
        if (t.scTrack) {
            UI.scId = t.scTrack;
            var a = availTracks().map(function (x) { return x[0]; });
            V.scType = 1 + a.indexOf(t.scTrack);
            UI.lastSc = null;
            if (E.scType) E.scType.update();
        }
        Object.keys(t.set).forEach(function (id) { setValue(id, t.set[id]); });
        if (t.shape) {
            var i = UI.shapeItems.indexOf(t.shape);
            if (i >= 0) send("shapemenu", i);
        }
        updateSc();
        pulse(t.mark);
    }

    // applyTour(i): apply tour preset i without the pulse outlines (recording hook).
    function applyTour(i) {
        var t = TOUR[i], c = {};
        Object.keys(t).forEach(function (k) { c[k] = t[k]; });
        c.mark = [];
        runTour(c);
    }

    // buildTour(): the cards below the device.
    function buildTour() {
        var host = doc.getElementById("tour");
        TOUR.forEach(function (t) {
            var card = el("article", "card", host);
            el("h2", null, card).textContent = t.title;
            el("p", null, card).textContent = t.text;
            var b = el("button", "try", card);
            b.type = "button";
            b.textContent = "Try this";
            b.addEventListener("click", function () { runTour(t); });
        });
    }

    // init(): build the page, start the demo and send the initial state of every control to the scope view.
    function init() {
        DD = root.DUCKDEMO;
        root.SHIM.onOutlet = onOutlet;
        buildTransport();
        buildDevice();
        showInfo();
        doc.addEventListener("pointerdown", function (ev) {
            if (UI.popup && !UI.popup.contains(ev.target) && ev.target !== UI.popup.anchor) closePopup();
        });
        doc.addEventListener("keydown", function (ev) {
            if (ev.key === "Escape") { closePopup(); if (UI.big) setBig(false); }
        });
        doc.getElementById("bigov").addEventListener("click", function () { setBig(false); });
        DD.init();
        DD.state.onSignal = function (s) { if (UI.bpm) UI.bpm.textContent = Math.round(s.bpm) + " BPM"; };
        buildTour();
        updateAll();
        Object.keys(EFFECT_MSG).concat(["Window", "Freeze", "dkDepth", "dkThresh", "dkScopeSrc", "autoOffset"]).forEach(function (id) { if (V[id] !== undefined) effect(id, V[id]); });
        setSignal("perc");
    }

    root.DUCKUI = { init: init, state: UI, values: V, setValue: setValue, setSet: setSet, setOpen: setSet, applyTour: applyTour, runTour: runTour, tour: TOUR, setSignal: setSignal };
}(typeof window !== "undefined" ? window : this));
