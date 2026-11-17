/*
 lanes.js  --  lane geometry + layer plan for the Stereo modes and the sidechain (SC) layer

 WHAT   Two small pure functions:
          plan(stereo, sc, scView) which signals are drawn and where: a LANE list (one vertical band of the view
                                 each, with its own centre line / dB grid / scale) and a LAYER list (what is
                                 drawn into which lane, in painting order, with its alpha).
          layout(lanes, h, gain) turns the lane list into pixel geometry: y offset, height, centre line y and
                                 the pixels-per-amplitude scale (amp) of every lane for a view of height h.
        plus laneAt(geo, y), the lane under a mouse y (hover readout, pin).
        Stereo modes (Phase 4a):  0 Mid            1 lane, Mid
                                  1 Side           1 lane, Side in place of Mid
                                  2 M+S Overlay    1 lane, Side first at SIDE_OVERLAY_ALPHA, then Mid at 1
                                  3 M/S Stacked    2 lanes (Mid top half, Side bottom half), one layer each
 SIDECHAIN (Phase 4b-2): plan(stereo, sc, scView) with sc = 1 adds the sidechain audio (source SRC_SC) to the Stereo plan:
          scView 0 "Lane above"  one extra lane at the TOP (index 0) holding the SC layer; the track lanes follow below
                                 (Stereo Stacked = 3 lanes: SC, Mid, Side); same time axis, every lane its own scale
          scView 1 "On top"      no extra lane: the SC layer is drawn LAST (over everything) in the first lane, alpha 1,
                                 while every track layer is dimmed by TRACK_DIM_ALPHA (Overlay: Side 0.25, Mid 0.5, then SC;
                                 Stacked: SC goes over the top (Mid) lane, the Side lane stays as it is, undimmed)
        The SC layer is drawn with the SC Ramp colours (scope_view.js picks the colour object by layer.src).
        sc = 0 returns exactly the 4a plan.
 WHY    scope_view.js must not know how many lanes a mode has. Phase 4b (sidechains) adds lanes / layers by
        adding entries to plan(); the paint loop, the tile drawing, the grid and the hover readout already
        iterate over these lists. The single-lane geometry is exactly the pre-4a one (mid = h / 2,
        amp = (h / 2 - 2) * gain), so the Mid picture is unchanged.
 DATA   source ids: SRC_MID = 0 (buffer ---scope0), SRC_SIDE = 1 (buffer ---side0), SRC_SC = 2 (buffer ---sc0).
        lane  = { src }                      (src = the source whose min / max the hover readout uses)
        layer = { src, lane, alpha }         (lane = index into the lane list)
        geo   = [{ src, y, h, mid, half, amp }]   y = top, h = height, mid = centre line y, half = h / 2,
                                                  amp = pixels for amplitude 1.0 incl. display gain
 PHASES 4a (new), 4b-2 (SRC_SC, sc / scView arguments of plan)
*/

var SRC_MID = 0;                   // source id: main (Mid) signal, buffer ---scope0
var SRC_SIDE = 1;                  // source id: Side signal, buffer ---side0
var SRC_SC = 2;                    // source id: sidechain audio, buffer ---sc0 (Phase 4b-2)
var SIDE_OVERLAY_ALPHA = 0.5;      // M+S Overlay: alpha of the Side layer drawn behind Mid
var TRACK_DIM_ALPHA = 0.5;         // SC View "On top": factor applied to the alpha of every track layer behind the SC layer

// stereoPlan(stereo): lane list + layer list of the track signal for the Stereo mode 0..3 (anything else = 0 Mid).
function stereoPlan(stereo) {
    if (stereo === 1) {
        return { lanes: [{ src: SRC_SIDE }], layers: [{ src: SRC_SIDE, lane: 0, alpha: 1 }] };
    }
    if (stereo === 2) {
        return {
            lanes: [{ src: SRC_MID }],
            layers: [{ src: SRC_SIDE, lane: 0, alpha: SIDE_OVERLAY_ALPHA }, { src: SRC_MID, lane: 0, alpha: 1 }]
        };
    }
    if (stereo === 3) {
        return {
            lanes: [{ src: SRC_MID }, { src: SRC_SIDE }],
            layers: [{ src: SRC_MID, lane: 0, alpha: 1 }, { src: SRC_SIDE, lane: 1, alpha: 1 }]
        };
    }
    return { lanes: [{ src: SRC_MID }], layers: [{ src: SRC_MID, lane: 0, alpha: 1 }] };
}

// plan(stereo, sc, scView): lane list + layer list for Stereo mode 0..3, with the sidechain audio when sc is truthy
// (scView 0 = Lane above: SC lane at the top; 1 = On top: SC layer over the track layers, which are dimmed).
// Without sc the result is the Stereo plan unchanged (Phase 4a).
function plan(stereo, sc, scView) {
    var base = stereoPlan(stereo), i;
    if (!sc) return base;
    if (scView === 1) {
        var layers = [];
        for (i = 0; i < base.layers.length; i++) {
            var l = base.layers[i];
            layers.push({ src: l.src, lane: l.lane, alpha: l.alpha * TRACK_DIM_ALPHA });
        }
        // Stacked: only the layer sharing the SC's lane (the first lane) is dimmed, the other lane is untouched
        if (stereo === 3) layers[1].alpha = base.layers[1].alpha;
        layers.push({ src: SRC_SC, lane: 0, alpha: 1 });
        return { lanes: base.lanes, layers: layers };
    }
    var lanes2 = [{ src: SRC_SC }], layers2 = [{ src: SRC_SC, lane: 0, alpha: 1 }];
    for (i = 0; i < base.lanes.length; i++) lanes2.push(base.lanes[i]);
    for (i = 0; i < base.layers.length; i++) layers2.push({ src: base.layers[i].src, lane: base.layers[i].lane + 1, alpha: base.layers[i].alpha });
    return { lanes: lanes2, layers: layers2 };
}

// layout(lanes, h, gainLin): pixel geometry of the lanes (equal heights, stacked top to bottom) in a view of
// height h with display gain gainLin. One lane: y 0, h, mid = h * 0.5, amp = (h * 0.5 - 2) * gainLin.
function layout(lanes, h, gainLin) {
    var n = lanes.length, lh = h / n, geo = [];
    for (var i = 0; i < n; i++) {
        var y = i * lh, half = lh * 0.5;
        geo.push({ src: lanes[i].src, y: y, h: lh, mid: y + half, half: half, amp: (half - 2) * gainLin });
    }
    return geo;
}

// laneAt(geo, y): the lane containing mouse y (the first / last lane for y outside the view).
function laneAt(geo, y) {
    for (var i = 0; i < geo.length - 1; i++) if (y < geo[i].y + geo[i].h) return geo[i];
    return geo[geo.length - 1];
}

if (typeof module !== "undefined") {
    module.exports = {
        plan: plan, layout: layout, laneAt: laneAt,
        SRC_MID: SRC_MID, SRC_SIDE: SRC_SIDE, SRC_SC: SRC_SC, TRACK_DIM_ALPHA: TRACK_DIM_ALPHA, SIDE_OVERLAY_ALPHA: SIDE_OVERLAY_ALPHA
    };
}
