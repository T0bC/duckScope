load("mock.js");
store.m = [[2047,1,1,0,120]];
var N = 24000, fs = 48000;
function run(sig) { store.s = genPort(sig, N, fs); }
run(sine(60, 1)); bind(); ramp(0); levelshade(0); draw(0);
paintOnce(); var a0 = colorSet();
run(sine(60, dbl(-30))); paintOnce(); var a30 = colorSet();
print("a) 0dB colors: " + a0.join(" | ")); print("a) -30dB colors: " + a30.join(" | "));
print("a) identical: " + (a0.join() === a30.join()));
levelshade(1); run(sine(60, dbl(-30))); paintOnce(); print("a') levelshade On -30: " + colorSet().join(" | ")); levelshade(0);
// b)
run(sine(60, 0.5)); paintOnce(); print("b) low-only: " + colorSet().join(" | "));
run(sine(8000, 0.5)); paintOnce(); print("b) high-only: " + colorSet().join(" | "));
run(sine(1000, 0.5)); paintOnce(); print("b) mid-only: " + colorSet().join(" | "));
// low+high equal energy: both amplitude 0.3 (RMS equal)
run(function (i) { return 0.3*Math.sin(2*Math.PI*60*i/fs) + 0.3*Math.sin(2*Math.PI*8000*i/fs); }); paintOnce(); print("b) low+high: " + colorSet().join(" | "));
run(function (i) { return 0.2*Math.sin(2*Math.PI*60*i/fs) + 0.2*Math.sin(2*Math.PI*1000*i/fs)+ 0.2*Math.sin(2*Math.PI*8000*i/fs); }); paintOnce(); print("b) all three: " + colorSet().join(" | "));
// c) autogain
run(sine(60, dbl(-30))); ramp(0); autogain(1); gain(0);
for (var k = 0; k < 400; k++) paintOnce();
print("c) autoDb after 400 frames (13 s): " + autoDb.toFixed(2) + " (expect " + (20*Math.log10(0.9/dbl(-30))).toFixed(2) + ")");
var amp = (169/2 - 2) * gainLin; print("c) peak px height fraction of half: " + (dbl(-30)*gainLin).toFixed(3));
// hover on peak: peak y
var mid = 84.5, yPk = mid - dbl(-30)*amp;
onidle(100, yPk); paintOnce();
print("c) tooltip: " + calls.texts.filter(function(t){return /Peak|Cursor|AG/.test(t);}).join(" / "));
print("c) grid labels: " + calls.texts.filter(function(t){return /^-?\d+$/.test(t);}).slice(0,8).join(","));
onidleout();
// attack: loud signal falls fast
run(sine(60, 1)); for (k = 0; k < 6; k++) paintOnce(); print("c) after loud, 6 frames (~200ms): autoDb " + autoDb.toFixed(2));
// silent: hold
run(function(){return 0;}); var before = autoDb; for (k = 0; k < 50; k++) paintOnce(); print("c) silent hold: " + before.toFixed(3) + " -> " + autoDb.toFixed(3));
autogain(0); print("c) autogain off -> autoDb " + autoDb);
// pin check with autogain
run(sine(60, dbl(-30))); autogain(1); for (k = 0; k < 400; k++) paintOnce();
onclick(50, yPk); paintOnce(); print("c) pinned label: " + calls.texts.filter(function(t){return /dB/.test(t) && !/Peak|Cursor/.test(t);}).join(","));
onclick(50,yPk); autogain(0);
// d)
var sigs = [sine(60,0.5), function(i){return (i%12000<2000? (Math.random()*2-1)*0.5:0);}];
var n = 0, errs = 0;
for (var si = 0; si < 2; si++) { run(sigs[si]);
 for (var r = 0; r < 10; r++) for (var d = 0; d < 3; d++) for (var ls = 0; ls < 2; ls++) for (var ag = 0; ag < 2; ag++) {
   try { ramp(r); draw(d); levelshade(ls); autogain(ag); hover = {x: 10, y: 20}; paintOnce(); n++; } catch (e) { errs++; print("ERR r" + r + " d" + d + ": " + e); } } }
print("d) runs " + n + " errors " + errs + "; last strokes " + calls.strokes.length);
