/*
 draw_wave.js  --  waveform stroke builders: Line / Fill / Outline

 WHAT   Turns the per-pixel data of js/scope/columns.js into mgraphics strokes on a drawing context
        (the main mgraphics or an offscreen tile surface). Pixels are grouped by color key so one
        stroke is issued per distinct color (~30-40 strokes per frame instead of ~420).
          Line    (drawMode 0, default) ONE continuous polyline following the real signal order: per
                  pixel first sample -> (min, max in time order) -> last sample at x, x+1/3, x+2/3, x+1,
                  plus a connector from the previous pixel's last point; width 1.5 px, round caps / joins.
                  Silent pixels and break-flag pixels (transport jumps) interrupt the path.
          Fill    (1) solid body: one vertical min..max line per pixel at FILL_BODY_ALPHA (grid shows
                  through), plus the Outline edge on top at full alpha (distinct from Line)
          Outline (2) colored segments along the max path and along the min path
 WHY    Pure drawing code: no state, everything comes in as arguments, so tiles.js (offscreen) and the
        full-redraw fallback call the same functions and produce identical geometry.
 API    drawWave(g, P, color, mode, xoff, from, to, lo, alpha) -> number of drawn pixels
          g = drawing context, P = pixel store (columns.js), color = pixel_color.js object,
          mode = drawMode, x is shifted by -xoff, pixels from..to-1, lo = first pixel whose data is valid
          (Outline / Line need the previous pixel, so their first connector is at lo+1), alpha = 0..1.
          Optional last argument halo (truthy): the stroked edge (Line path, Fill / Outline edge) first gets
          a dark HALO_W px underlay in HALO_RGBA, one stroke over all color groups, then the colored strokes.
*/

"use strict";

var LINE_W = 1.5;            // Line mode stroke width in px
var HALO_W = 3;              // halo underlay stroke width in px (sidechain trace drawn on top of the tracks)
var HALO_RGBA = [0, 0, 0, 0.85];   // halo underlay color
var FILL_BODY_ALPHA = 0.4;   // Fill mode body alpha (x the alpha argument); the edge is drawn at full alpha

// drawRange(g, P, color, mode, xoff, from, to, lo, alpha): Fill (mode 1) / Outline (mode 2) for pixel
// columns from..to-1 onto g; x is shifted by -xoff. Silent columns (peak below -80 dBFS) are skipped,
// outlines break there. Fill = one vertical min..max line per pixel; Outline = colored segments along
// the max path and along the min path (the segment ending at pixel x uses x's color). Pixels are grouped
// by color key so each distinct color is one stroke. halo (truthy, edge modes only) strokes all edge
// segments first in one HALO_W px dark stroke. Returns the number of drawn pixels.
function drawRange(g, P, color, mode, xoff, from, to, lo, alpha, halo) {
    if (to <= from) return 0;
    var silent = P.silent, brk = P.brk, keys = P.keys, yTops = P.yTops, yBots = P.yBots;
    var x, k, grp, groups = {}, order = [], cnt = 0;
    g.set_line_width(1);
    // collect pixel lists per color key
    for (x = (mode === 1 ? from : Math.max(lo + 1, from)); x < to; x++) {
        if (silent[x]) continue;
        if (mode === 2 && (silent[x - 1] || brk[x])) continue;   // outline needs both ends; break flag = no segment into x
        k = keys[x];
        grp = groups[k];
        if (!grp) { grp = groups[k] = []; order.push(k); }
        grp.push(x);
        cnt++;
    }
    if (halo && mode === 2) {
        g.set_line_width(HALO_W);
        g.set_source_rgba(HALO_RGBA[0], HALO_RGBA[1], HALO_RGBA[2], HALO_RGBA[3]);
        for (var o2 = 0; o2 < order.length; o2++) {
            var gh = groups[order[o2]];
            for (var n2 = 0; n2 < gh.length; n2++) {
                x = gh[n2];
                g.move_to(x - xoff - 0.5, yTops[x - 1]);
                g.line_to(x - xoff + 0.5, yTops[x]);
                g.move_to(x - xoff - 0.5, yBots[x - 1]);
                g.line_to(x - xoff + 0.5, yBots[x]);
            }
        }
        g.stroke();
        g.set_line_width(1);
    }
    for (var o = 0; o < order.length; o++) {
        k = order[o];
        grp = groups[k];
        var rgb = color.rgb(k);
        g.set_source_rgba(rgb[0], rgb[1], rgb[2], alpha);
        for (var n = 0; n < grp.length; n++) {
            x = grp[n];
            if (mode === 1) {
                var yTop = yTops[x], yBot = yBots[x];
                if (yBot - yTop < 1) { yTop -= 0.5; yBot += 0.5; }   // very quiet: at least 1 px
                g.move_to(x - xoff + 0.5, yTop);
                g.line_to(x - xoff + 0.5, yBot);
            } else {
                g.move_to(x - xoff - 0.5, yTops[x - 1]);
                g.line_to(x - xoff + 0.5, yTops[x]);
                g.move_to(x - xoff - 0.5, yBots[x - 1]);
                g.line_to(x - xoff + 0.5, yBots[x]);
            }
        }
        g.stroke();
    }
    return cnt;
}

// drawLine(g, P, color, xoff, from, to, lo, alpha): Line mode for pixel columns from..to-1 onto g;
// x is shifted by -xoff. P.ys holds 4 y values per pixel (first, a, b, last = signal order), placed at
// x, x+1/3, x+2/3, x+1. Each pixel also connects from the previous pixel's last point (same x) unless
// it is the first valid pixel lo, so consecutive non-silent pixels form one continuous path; a silent
// pixel (or a break-flag pixel) breaks it. Segments are collected per color key (one stroke per
// distinct color, round joins/caps); halo (truthy) first strokes every segment once in HALO_W px dark.
// Returns the number of drawn pixels.
function drawLine(g, P, color, xoff, from, to, lo, alpha, halo) {
    if (to <= from) return 0;
    var silent = P.silent, brk = P.brk, keys = P.keys, ys = P.ys;
    var groups = {}, order = [], x, k, grp, j, cnt = 0;
    for (x = from; x < to; x++) {
        if (silent[x]) continue;
        k = keys[x];
        grp = groups[k];
        if (!grp) { grp = groups[k] = []; order.push(k); }
        var b = x * 4;
        var px = x - xoff, py;
        if (x > lo && !silent[x - 1] && !brk[x]) { py = ys[b - 1]; }   // brk = transport jump before this pixel: no connector      // connect from previous pixel's last point
        else { py = ys[b]; }
        for (j = 0; j < 4; j++) {
            var nx = x - xoff + j / 3, ny = ys[b + j];
            grp.push(px, py, nx, ny);
            px = nx; py = ny;
        }
        cnt++;
    }
    g.set_line_width(LINE_W);
    g.set_line_cap("round");
    g.set_line_join("round");
    if (halo) {
        g.set_line_width(HALO_W);
        g.set_source_rgba(HALO_RGBA[0], HALO_RGBA[1], HALO_RGBA[2], HALO_RGBA[3]);
        for (var o2 = 0; o2 < order.length; o2++) {
            var gh = groups[order[o2]], hx = NaN, hy = NaN;
            for (var n2 = 0; n2 < gh.length; n2 += 4) {
                if (gh[n2] !== hx || gh[n2 + 1] !== hy) g.move_to(gh[n2], gh[n2 + 1]);
                g.line_to(gh[n2 + 2], gh[n2 + 3]);
                hx = gh[n2 + 2]; hy = gh[n2 + 3];
            }
        }
        g.stroke();
        g.set_line_width(LINE_W);
    }
    for (var o = 0; o < order.length; o++) {
        k = order[o];
        grp = groups[k];
        var rgb = color.rgb(k);
        g.set_source_rgba(rgb[0], rgb[1], rgb[2], alpha);
        var ex = NaN, ey = NaN;
        for (var n = 0; n < grp.length; n += 4) {
            if (grp[n] !== ex || grp[n + 1] !== ey) g.move_to(grp[n], grp[n + 1]);   // new sub-path only at gaps
            g.line_to(grp[n + 2], grp[n + 3]);
            ex = grp[n + 2]; ey = grp[n + 3];
        }
        g.stroke();
    }
    g.set_line_cap("butt");
    g.set_line_join("miter");
    return cnt;
}

// drawWave(g, P, color, mode, xoff, from, to, lo, alpha): draw pixel columns from..to-1 in the given
// Draw mode (0 Line, 1 Fill, 2 Outline). Fill = dimmed min..max body, then the Outline edge on top;
// returns the body's pixel count. halo (truthy) adds the dark underlay to the stroked edge (not the Fill body).
function drawWave(g, P, color, mode, xoff, from, to, lo, alpha, halo) {
    if (mode === 0) return drawLine(g, P, color, xoff, from, to, lo, alpha, halo);
    if (mode === 1) {
        var cnt = drawRange(g, P, color, 1, xoff, from, to, lo, alpha * FILL_BODY_ALPHA);
        drawRange(g, P, color, 2, xoff, from, to, lo, alpha, halo);
        return cnt;
    }
    return drawRange(g, P, color, mode, xoff, from, to, lo, alpha, halo);
}

if (typeof module !== "undefined") {
    module.exports = { drawWave: drawWave };
}
