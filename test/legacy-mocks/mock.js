// mock harness for scope_view.js under jsc
var D = "/Users/tmc5/Music/01_Live/dev-m4l/duckScope/";
var post = function (s) { print(s.replace(/\n$/, "")); };
var autowatch = 0;
var mockNow = 1000000;
Date.now = function () { return mockNow; };
var calls = { strokes: [], texts: [], cur: null, moves: 0 };
var curColor = null, pathSegs = 0;
var mgraphics = {
  size: [420, 169], init: function(){}, redraw: function(){}, relative_coords: 0, autofill: 0,
  set_source_rgba: function (r, g, b, a) { curColor = [r, g, b, a]; },
  set_line_width: function(){}, set_line_cap: function(){}, set_line_join: function(){},
  select_font_face: function(){}, set_font_size: function(){},
  move_to: function(){ pathSegs++; }, line_to: function(){ pathSegs++; }, rectangle: function(){},
  fill: function(){},
  stroke: function () { calls.strokes.push(curColor.map(function(v){return Math.round(v*255);}).join(",") + "@" + curColor[3]); pathSegs = 0; },
  show_text: function (t) { calls.texts.push(t); },
  text_measure: function (t) { return [t.length * 5, 10]; }
};
var store = {};
function Buffer(name) { this.n = name; }
Buffer.prototype.framecount = function () { return 2048; };
Buffer.prototype.channelcount = function () { return 12; };
Buffer.prototype.peek = function (ch, start, count) { var a = store[this.n][ch - 1]; return a.slice(start, start + count); };
Buffer.prototype.poke = function (ch, start, v) { store[this.n][ch - 1][start] = v; };
var module = { exports: {} };
function require(f) {
  var src = read(D + f);
  var m = { exports: {} };
  (new Function("module", src))(m);
  return m.exports;
}
load(D + "scope_view.js");

// --- port of the gen~ analysis: signal fn(i) -> mono sample; returns scope0 channels
function genPort(sigFn, nSamp, fs) {
  var cols = 2048, per = nSamp / cols;
  var out = []; for (var c = 0; c < 12; c++) out.push(new Array(cols).fill(0));
  function bq(f, hp) { var w = 2*Math.PI*f/fs, cw = Math.cos(w), al = Math.sin(w)/(2*0.70710678), n = 1/(1+al);
    return { a1: -2*cw*n, a2: (1-al)*n, b0: (hp ? (1+cw) : (1-cw))*0.5*n, b1: hp ? -(1+cw)*n : (1-cw)*n, z1: 0, z2: 0 }; }
  function step(f, x) { var y = f.b0*x + f.z1; f.z1 = f.b1*x - f.a1*y + f.z2; f.z2 = f.b0*x - f.a2*y; return y; }
  var l1=bq(300,0), l2=bq(300,0), h1=bq(300,1), h2=bq(300,1), m1=bq(3000,0), m2=bq(3000,0), g1=bq(3000,1), g2=bq(3000,1);
  var pole = Math.exp(-1/(0.010*fs)), pL=0,pM=0,pH=0, rL=0,rM=0,rH=0;
  var last = -1, mn, mx, first, lastS, cnt, tMin, tMax;
  for (var i = 0; i < nSamp; i++) {
    var x = sigFn(i), col = Math.min(2047, Math.floor(i / per));
    var bL = step(l2, step(l1, x)), rest = step(h2, step(h1, x));
    var bM = step(m2, step(m1, rest)), bH = step(g2, step(g1, rest));
    pL = bL*bL + pole*(pL-bL*bL); pM = bM*bM + pole*(pM-bM*bM); pH = bH*bH + pole*(pH-bH*bH);
    if (col !== last) {
      if (last >= 0) { out[0][last]=mn; out[1][last]=mx; out[4][last]=rL; out[5][last]=rM; out[6][last]=rH; out[8][last]=first; out[9][last]=lastS; out[10][last]=(tMin<=tMax)?1:0; }
      mn = mx = first = lastS = x; cnt = 0; tMin = tMax = 0; last = col;
    } else { cnt++; if (x < mn) tMin = cnt; if (x > mx) tMax = cnt; mn = Math.min(mn,x); mx = Math.max(mx,x); lastS = x; }
    rL = Math.sqrt(pL); rM = Math.sqrt(pM); rH = Math.sqrt(pH);
  }
  return out;
}
function setScope(ch) { store.s = ch; store.m = [[2047, 1, 1, 0, 120]]; store.m = [[2047,1,1,0,120]]; }
function sine(f, amp) { return function (i) { return amp * Math.sin(2*Math.PI*f*i/48000); }; }
function dbl(db) { return Math.pow(10, db/20); }
function bind() { buffers("s", "m"); }
function paintOnce() { calls.strokes = []; calls.texts = []; mockNow += 33; paint(); }
function colorSet() { var o = {}; calls.strokes.forEach(function (s) { o[s] = 1; }); return Object.keys(o).sort(); }
function setAll(ch) { store.s = ch; }
