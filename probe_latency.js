/*
 * probe_latency.js - TEMP Phase 9 latency probe, 2026-11-24, remove after the test.
 *
 * What: flips the patcher attribute "latency" (reported device latency, samples) 256 <-> 4352 from js.
 * Why:  test whether Live picks up a RUNTIME change of the reported latency (audio delay unchanged).
 * Note: single button "Lat flip" (obj-429) -> js. A live.text with parameter_enable 0 is a MOMENTARY
 *       button in the device (outputs 1 on every click, never toggles), so the js flips itself on any
 *       input. The thispatcher (TP) path was removed. Console prefix "duckScope probe:".
 */
autowatch = 1;
inlets = 1;
outlets = 0;

/* Read the latency attribute with the first call that works; returns a string. */
function readLatency() {
    var v;
    try { v = this.patcher.getattr("latency"); return "getattr=" + v; } catch (e1) {}
    try { v = this.patcher.box.getattr("latency"); return "box.getattr=" + v; } catch (e2) {}
    return "unreadable";
}

/* Flip the reported latency: current == 4352 -> 256, else 4352; logs before / target / after. */
function flip() {
    var cur = this.patcher.getattr("latency");
    var target = (cur == 4352) ? 256 : 4352;
    this.patcher.setattr("latency", target);
    post("duckScope probe: flip " + cur + " -> " + target + ", after = " + this.patcher.getattr("latency") + "\n");
}

/* Button click (momentary, outputs 1), float or bang: all flip. */
function msg_int(v) { flip(); }
function msg_float(v) { flip(); }
function bang() { flip(); }

/* Print the current latency. */
function report() {
    post("duckScope probe: report latency " + readLatency() + "\n");
}
