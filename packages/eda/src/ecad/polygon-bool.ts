// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Exact 2D Polygon Geometry, Offsetting, Hatching & Boolean Operations.
 *
 * Provides grid-free computational geometry primitives for ECAD copper pours,
 * clearance cutouts, chamfering, rotated hatching, and exact scanline-slab
 * subtraction yielding valid non-self-intersecting, hole-free simple polygons.
 */

export type Poly2D = Array<[number, number]>;

const EPS = 1e-9;
const MITER_LIMIT = 4.0;

function cleanPolygonVertices(poly: readonly [number, number][], eps = 1e-9): Poly2D {
  const out: Poly2D = [];
  for (const pt of poly) {
    const x = pt[0];
    const y = pt[1];
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const prev = out[out.length - 1];
    if (!prev || Math.hypot(x - prev[0], y - prev[1]) > eps) {
      out.push([x, y]);
    }
  }
  if (out.length >= 2) {
    const first = out[0]!;
    const last = out[out.length - 1]!;
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) <= eps) {
      out.pop();
    }
  }
  return out;
}

/**
 * Signed shoelace area of a 2D polygon.
 * Positive for counter-clockwise (CCW) orientation in standard Cartesian coordinates,
 * negative for clockwise (CW) orientation.
 */
export function signedPolygonArea2D(poly: readonly [number, number][]): number {
  const n = poly.length;
  if (n < 3) return 0;
  let area2 = 0;
  for (let i = 0; i < n; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % n]!;
    area2 += a[0] * b[1] - b[0] * a[1];
  }
  return area2 * 0.5;
}

/**
 * Absolute (non-negative) area of a 2D simple polygon via the shoelace formula.
 */
export function polygonArea2D(poly: readonly [number, number][]): number {
  return Math.abs(signedPolygonArea2D(poly));
}

/**
 * Returns a cleaned copy of `poly` guaranteed to have counter-clockwise (CCW)
 * orientation (`signedPolygonArea2D >= 0`).
 */
export function ensureCcw(poly: readonly [number, number][]): Poly2D {
  const cleaned = cleanPolygonVertices(poly);
  if (cleaned.length < 3) return cleaned;
  if (signedPolygonArea2D(cleaned) < 0) {
    cleaned.reverse();
  }
  return cleaned;
}

/**
 * Ray-casting point-in-polygon test (even-odd rule).
 */
export function pointInPolygon2D(pt: readonly [number, number], poly: readonly [number, number][]): boolean {
  const n = poly.length;
  if (n < 3) return false;
  const x = pt[0];
  const y = pt[1];
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const vi = poly[i]!;
    const vj = poly[j]!;
    const xi = vi[0];
    const yi = vi[1];
    const xj = vj[0];
    const yj = vj[1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

/**
 * Offsets a 2D simple polygon outward (`deltaMm > 0`) or inward (`deltaMm < 0`)
 * using mitered joints with miter-limit beveling, or circular arc fillets on convex
 * corners when `arcSegments > 1`.
 */
export function offsetPolygon2D(poly: readonly [number, number][], deltaMm: number, arcSegments?: number): Poly2D {
  const cleaned = cleanPolygonVertices(poly);
  const n = cleaned.length;
  if (n < 3) return [];
  if (Math.abs(deltaMm) <= EPS) return cleaned;

  const sArea = signedPolygonArea2D(cleaned);
  if (Math.abs(sArea) <= 1e-12) return [];
  // For CCW (sArea > 0), outward normal of edge (dx, dy) is (dy, -dx).
  // For CW (sArea < 0), outward normal of edge (dx, dy) is (-dy, dx).
  const orientSign = sArea >= 0 ? 1 : -1;

  // Build unit edge tangents and outward normals
  const edges: Array<{ ux: number; uy: number; nx: number; ny: number }> = [];
  for (let i = 0; i < n; i++) {
    const a = cleaned[i]!;
    const b = cleaned[(i + 1) % n]!;
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const len = Math.hypot(dx, dy);
    if (len <= EPS) continue;
    const ux = dx / len;
    const uy = dy / len;
    edges.push({
      ux,
      uy,
      nx: orientSign * uy,
      ny: -orientSign * ux,
    });
  }
  if (edges.length < 3) return [];

  // Re-collect vertices corresponding to non-degenerate edges
  const verts: Poly2D = [];
  for (let i = 0; i < n; i++) {
    const a = cleaned[i]!;
    const b = cleaned[(i + 1) % n]!;
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) > EPS) {
      verts.push(a);
    }
  }

  const m = verts.length;
  const result: Poly2D = [];
  const arcSegs = arcSegments !== undefined && arcSegments > 1 ? Math.round(arcSegments) : 0;

  for (let i = 0; i < m; i++) {
    const v = verts[i]!;
    const ePrev = edges[(i - 1 + m) % m]!;
    const eNext = edges[i]!;

    const dotN = ePrev.nx * eNext.nx + ePrev.ny * eNext.ny;
    const crossT = ePrev.ux * eNext.uy - ePrev.uy * eNext.ux;
    // Convex outer turn when moving along offset direction:
    const isConvexOuter = orientSign * crossT * deltaMm > EPS;

    if (arcSegs > 1 && isConvexOuter && dotN < 1 - 1e-6) {
      const a0 = Math.atan2(ePrev.ny, ePrev.nx);
      const a1 = Math.atan2(eNext.ny, eNext.nx);
      let dAng = a1 - a0;
      const expectedSign = deltaMm > 0 ? orientSign : -orientSign;
      if (expectedSign > 0) {
        while (dAng < 0) dAng += Math.PI * 2;
        while (dAng > Math.PI * 2) dAng -= Math.PI * 2;
      } else {
        while (dAng > 0) dAng -= Math.PI * 2;
        while (dAng < -Math.PI * 2) dAng += Math.PI * 2;
      }
      const absDelta = Math.abs(deltaMm);
      const rSign = deltaMm >= 0 ? 1 : -1;
      for (let s = 0; s <= arcSegs; s++) {
        const a = a0 + (dAng * s) / arcSegs;
        result.push([v[0] + rSign * absDelta * Math.cos(a), v[1] + rSign * absDelta * Math.sin(a)]);
      }
      continue;
    }

    const denom = 1 + dotN;
    if (denom <= 1e-6) {
      // Near-180-degree reversal: bevel using edge normals
      result.push([v[0] + deltaMm * ePrev.nx, v[1] + deltaMm * ePrev.ny]);
      result.push([v[0] + deltaMm * eNext.nx, v[1] + deltaMm * eNext.ny]);
      continue;
    }

    const bx = ePrev.nx + eNext.nx;
    const by = ePrev.ny + eNext.ny;
    const bLen = Math.hypot(bx, by);
    const miterFactor = bLen / denom;

    if (isConvexOuter && miterFactor > MITER_LIMIT) {
      // Bevel-clipped miter at MITER_LIMIT * |deltaMm|
      const p1x = v[0] + deltaMm * ePrev.nx;
      const p1y = v[1] + deltaMm * ePrev.ny;
      const p2x = v[0] + deltaMm * eNext.nx;
      const p2y = v[1] + deltaMm * eNext.ny;
      if (bLen > EPS) {
        const bux = bx / bLen;
        const buy = by / bLen;
        const clampDist = MITER_LIMIT * Math.abs(deltaMm);
        const rawDist = Math.abs(deltaMm) * miterFactor;
        const t = clampDist / rawDist;
        const mx = v[0] + deltaMm * (bx / denom);
        const my = v[1] + deltaMm * (by / denom);
        const clipX = v[0] + (mx - v[0]) * t;
        const clipY = v[1] + (my - v[1]) * t;
        // Project edge-normal points onto bevel line perpendicular to bisector
        const proj1 = (clipX - p1x) * bux + (clipY - p1y) * buy;
        const proj2 = (clipX - p2x) * bux + (clipY - p2y) * buy;
        const d1 = ePrev.ux * bux + ePrev.uy * buy;
        const d2 = eNext.ux * bux + eNext.uy * buy;
        if (Math.abs(d1) > 1e-6 && Math.abs(d2) > 1e-6) {
          const s1 = proj1 / d1;
          const s2 = proj2 / d2;
          result.push([p1x + s1 * ePrev.ux, p1y + s1 * ePrev.uy]);
          result.push([p2x + s2 * eNext.ux, p2y + s2 * eNext.uy]);
          continue;
        }
      }
      result.push([p1x, p1y], [p2x, p2y]);
    } else {
      const mx = v[0] + deltaMm * (bx / denom);
      const my = v[1] + deltaMm * (by / denom);
      result.push([mx, my]);
    }
  }

  const finalPoly = cleanPolygonVertices(result);
  if (finalPoly.length < 3) return [];
  // If inward offset collapsed/inverted the polygon, return empty
  const newArea = signedPolygonArea2D(finalPoly);
  if (newArea * sArea <= 1e-12) return [];
  return finalPoly;
}

/**
 * Generates a closed CCW regular polygon approximating a circle of radius `r` at `(cx, cy)`.
 */
export function circlePolygon2D(cx: number, cy: number, r: number, segments = 32): Poly2D {
  if (!(r > 0) || !Number.isFinite(r)) return [];
  const segs = Math.max(3, Math.round(segments));
  const out: Poly2D = [];
  for (let i = 0; i < segs; i++) {
    const a = (Math.PI * 2 * i) / segs;
    out.push([cx + r * Math.cos(a), cy + r * Math.sin(a)]);
  }
  return out;
}

/**
 * Generates a CCW rounded rectangle polygon centered at `(cx, cy)` with dimensions `w x h`,
 * corner radius `cornerRadius`, and optional counter-clockwise rotation `rotDeg`.
 */
export function roundedRectPolygon2D(
  cx: number,
  cy: number,
  w: number,
  h: number,
  cornerRadius: number,
  rotDeg = 0,
): Poly2D {
  if (!(w > 0) || !(h > 0)) return [];
  const hw = w * 0.5;
  const hh = h * 0.5;
  const r = Math.max(0, Math.min(cornerRadius, hw, hh));
  const rad = (rotDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const transform = (lx: number, ly: number): [number, number] => [cx + lx * cos - ly * sin, cy + lx * sin + ly * cos];

  if (r <= 1e-7) {
    return [transform(-hw, -hh), transform(hw, -hh), transform(hw, hh), transform(-hw, hh)];
  }

  const cornerSegs = 6;
  const corners: Array<{ ccx: number; ccy: number; a0: number; a1: number }> = [
    { ccx: hw - r, ccy: -hh + r, a0: -Math.PI * 0.5, a1: 0 },
    { ccx: hw - r, ccy: hh - r, a0: 0, a1: Math.PI * 0.5 },
    { ccx: -hw + r, ccy: hh - r, a0: Math.PI * 0.5, a1: Math.PI },
    { ccx: -hw + r, ccy: -hh + r, a0: Math.PI, a1: Math.PI * 1.5 },
  ];

  const localPts: Poly2D = [];
  for (const c of corners) {
    for (let s = 0; s <= cornerSegs; s++) {
      const a = c.a0 + ((c.a1 - c.a0) * s) / cornerSegs;
      const lx = c.ccx + r * Math.cos(a);
      const ly = c.ccy + r * Math.sin(a);
      const prev = localPts[localPts.length - 1];
      if (!prev || Math.hypot(lx - prev[0], ly - prev[1]) > 1e-7) {
        localPts.push([lx, ly]);
      }
    }
  }

  const cleaned = cleanPolygonVertices(localPts, 1e-7);
  return cleaned.map(([lx, ly]) => transform(lx, ly));
}

/**
 * Generates a CCW stadium / capsule polygon swept from `start` to `end` with radius `radius`.
 */
export function capsulePolygon2D(
  start: readonly [number, number],
  end: readonly [number, number],
  radius: number,
  segments = 16,
): Poly2D {
  if (!(radius > 0) || !Number.isFinite(radius)) return [];
  const dx = end[0] - start[0];
  const dy = end[1] - start[1];
  const len = Math.hypot(dx, dy);
  const segs = Math.max(4, Math.round(segments));
  if (len <= 1e-7) {
    return circlePolygon2D(start[0], start[1], radius, segs * 2);
  }

  const ux = dx / len;
  const uy = dy / len;
  const vx = -uy;
  const vy = ux;
  const out: Poly2D = [];

  for (let i = 0; i <= segs; i++) {
    const a = -Math.PI * 0.5 + (Math.PI * i) / segs;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    out.push([end[0] + radius * (ca * ux + sa * vx), end[1] + radius * (ca * uy + sa * vy)]);
  }
  for (let i = 0; i <= segs; i++) {
    const a = Math.PI * 0.5 + (Math.PI * i) / segs;
    const ca = Math.cos(a);
    const sa = Math.sin(a);
    out.push([start[0] + radius * (ca * ux + sa * vx), start[1] + radius * (ca * uy + sa * vy)]);
  }

  return cleanPolygonVertices(out, 1e-7);
}

/**
 * Chamfers sharp vertices of `poly` by `chamferMm`, replacing each non-collinear vertex
 * with a bevel edge cut back along both incident edges.
 */
export function chamferPolygon2D(poly: readonly [number, number][], chamferMm: number): Poly2D {
  const cleaned = cleanPolygonVertices(poly);
  const n = cleaned.length;
  if (n < 3) return [];
  if (!(chamferMm > EPS)) return cleaned;

  const out: Poly2D = [];
  for (let i = 0; i < n; i++) {
    const prev = cleaned[(i - 1 + n) % n]!;
    const curr = cleaned[i]!;
    const next = cleaned[(i + 1) % n]!;

    const dx1 = curr[0] - prev[0];
    const dy1 = curr[1] - prev[1];
    const l1 = Math.hypot(dx1, dy1);

    const dx2 = next[0] - curr[0];
    const dy2 = next[1] - curr[1];
    const l2 = Math.hypot(dx2, dy2);

    if (l1 <= EPS || l2 <= EPS) continue;

    const u1x = dx1 / l1;
    const u1y = dy1 / l1;
    const u2x = dx2 / l2;
    const u2y = dy2 / l2;

    // Skip nearly collinear vertices
    if (Math.abs(u1x * u2y - u1y * u2x) <= 1e-6 && u1x * u2x + u1y * u2y > 0) {
      out.push([curr[0], curr[1]]);
      continue;
    }

    const d1 = Math.min(chamferMm, l1 * 0.45);
    const d2 = Math.min(chamferMm, l2 * 0.45);
    out.push([curr[0] - u1x * d1, curr[1] - u1y * d1]);
    out.push([curr[0] + u2x * d2, curr[1] + u2y * d2]);
  }

  return cleanPolygonVertices(out);
}

/**
 * Clips `subject` polygon against a convex `clip` polygon using Sutherland-Hodgman.
 */
export function clipPolygonConvex(subject: readonly [number, number][], clip: readonly [number, number][]): Poly2D {
  const subj = cleanPolygonVertices(subject);
  const clipCcw = ensureCcw(clip);
  if (subj.length < 3 || clipCcw.length < 3) return [];

  let output: Poly2D = subj;

  for (let i = 0; i < clipCcw.length; i++) {
    const a = clipCcw[i]!;
    const b = clipCcw[(i + 1) % clipCcw.length]!;
    const ex = b[0] - a[0];
    const ey = b[1] - a[1];
    const input = output;
    output = [];
    if (input.length === 0) break;

    const isInside = (p: readonly [number, number]): boolean => ex * (p[1] - a[1]) - ey * (p[0] - a[0]) >= -1e-9;

    const intersectEdge = (p1: readonly [number, number], p2: readonly [number, number]): [number, number] => {
      const dx = p2[0] - p1[0];
      const dy = p2[1] - p1[1];
      const denom = ex * dy - ey * dx;
      if (Math.abs(denom) <= 1e-12) return [p2[0], p2[1]];
      const t = (ex * (a[1] - p1[1]) - ey * (a[0] - p1[0])) / denom;
      const tClamped = Math.max(0, Math.min(1, t));
      return [p1[0] + tClamped * dx, p1[1] + tClamped * dy];
    };

    let s = input[input.length - 1]!;
    for (const e of input) {
      const eIn = isInside(e);
      const sIn = isInside(s);
      if (eIn) {
        if (!sIn) {
          output.push(intersectEdge(s, e));
        }
        output.push([e[0], e[1]]);
      } else if (sIn) {
        output.push(intersectEdge(s, e));
      }
      s = e;
    }
  }

  const finalPoly = cleanPolygonVertices(output);
  if (finalPoly.length < 3 || polygonArea2D(finalPoly) <= 1e-10) return [];
  return finalPoly;
}

// ── Exact Scanline-Slab Polygon Subtraction & Rotated Strip Hatching ─────────

interface SlabTrapezoid {
  xL: number;
  xR: number;
  yBotL: number;
  yBotR: number;
  yTopL: number;
  yTopR: number;
}

interface PolyEdge {
  ax: number;
  ay: number;
  bx: number;
  by: number;
  minX: number;
  maxX: number;
}

function extractEdges(poly: readonly [number, number][]): PolyEdge[] {
  const edges: PolyEdge[] = [];
  const n = poly.length;
  for (let i = 0; i < n; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % n]!;
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) <= EPS) continue;
    edges.push({
      ax: a[0],
      ay: a[1],
      bx: b[0],
      by: b[1],
      minX: Math.min(a[0], b[0]),
      maxX: Math.max(a[0], b[0]),
    });
  }
  return edges;
}

function evalEdgeY(e: PolyEdge, x: number): number {
  const dx = e.bx - e.ax;
  if (Math.abs(dx) <= 1e-12) return (e.ay + e.by) * 0.5;
  const t = (x - e.ax) / dx;
  return e.ay + t * (e.by - e.ay);
}

function getPolygonYIntervalsInSlab(
  edges: readonly PolyEdge[],
  xL: number,
  xM: number,
  xR: number,
): Array<{ yBotL: number; yBotR: number; yTopL: number; yTopR: number; yBotM: number; yTopM: number }> {
  const crossing: Array<{ e: PolyEdge; yM: number }> = [];
  for (const e of edges) {
    if (e.minX < xM && e.maxX > xM && Math.abs(e.bx - e.ax) > 1e-11) {
      crossing.push({ e, yM: evalEdgeY(e, xM) });
    }
  }
  crossing.sort((a, b) => a.yM - b.yM);

  const intervals: Array<{ yBotL: number; yBotR: number; yTopL: number; yTopR: number; yBotM: number; yTopM: number }> =
    [];
  for (let i = 0; i + 1 < crossing.length; i += 2) {
    const bot = crossing[i]!;
    const top = crossing[i + 1]!;
    if (top.yM - bot.yM <= 1e-10) continue;
    intervals.push({
      yBotL: evalEdgeY(bot.e, xL),
      yBotR: evalEdgeY(bot.e, xR),
      yTopL: evalEdgeY(top.e, xL),
      yTopR: evalEdgeY(top.e, xR),
      yBotM: bot.yM,
      yTopM: top.yM,
    });
  }
  return intervals;
}

function sortAndUniqueCoords(vals: number[], tol = 1e-8): number[] {
  if (vals.length === 0) return [];
  vals.sort((a, b) => a - b);
  const out: number[] = [vals[0]!];
  for (let i = 1; i < vals.length; i++) {
    if (vals[i]! - out[out.length - 1]! > tol) {
      out.push(vals[i]!);
    }
  }
  return out;
}

/**
 * Merges horizontally adjacent trapezoids into simple x-monotone polygons whenever
 * there is a 1-to-1 vertical-edge continuation across a slab boundary.
 */
function mergeSlabTrapezoidsToPolygons(slabLists: SlabTrapezoid[][]): Poly2D[] {
  interface ChainNode {
    trap: SlabTrapezoid;
    nextIdx: number;
    hasPrev: boolean;
  }

  const nodes: ChainNode[] = [];
  const slabRanges: Array<{ start: number; end: number }> = [];

  for (const list of slabLists) {
    const start = nodes.length;
    for (const trap of list) {
      nodes.push({ trap, nextIdx: -1, hasPrev: false });
    }
    slabRanges.push({ start, end: nodes.length });
  }

  const approxEq = (a: number, b: number): boolean => Math.abs(a - b) <= 1e-6;

  // Link 1-to-1 contiguous trapezoids across adjacent slab boundaries
  for (let s = 0; s + 1 < slabRanges.length; s++) {
    const curRange = slabRanges[s]!;
    const nxtRange = slabRanges[s + 1]!;
    if (curRange.start === curRange.end || nxtRange.start === nxtRange.end) continue;

    for (let i = curRange.start; i < curRange.end; i++) {
      const a = nodes[i]!.trap;
      if (a.yTopR - a.yBotR <= 1e-7) continue;

      let matchIdx = -1;
      let matchCount = 0;
      for (let j = nxtRange.start; j < nxtRange.end; j++) {
        const b = nodes[j]!.trap;
        if (!approxEq(a.xR, b.xL)) continue;
        // Check if b overlaps vertically at the shared boundary
        const ovBot = Math.max(a.yBotR, b.yBotL);
        const ovTop = Math.min(a.yTopR, b.yTopL);
        if (ovTop - ovBot > 1e-7) {
          matchCount++;
          if (approxEq(a.yBotR, b.yBotL) && approxEq(a.yTopR, b.yTopL)) {
            matchIdx = j;
          }
        }
      }

      if (matchCount === 1 && matchIdx >= 0) {
        // Also ensure no other trapezoid in `curRange` touches `nodes[matchIdx]`
        const targetB = nodes[matchIdx]!.trap;
        let revCount = 0;
        for (let i2 = curRange.start; i2 < curRange.end; i2++) {
          const a2 = nodes[i2]!.trap;
          const ovBot = Math.max(a2.yBotR, targetB.yBotL);
          const ovTop = Math.min(a2.yTopR, targetB.yTopL);
          if (ovTop - ovBot > 1e-7) revCount++;
        }
        if (revCount === 1 && !nodes[matchIdx]!.hasPrev) {
          nodes[i]!.nextIdx = matchIdx;
          nodes[matchIdx]!.hasPrev = true;
        }
      }
    }
  }

  const polys: Poly2D[] = [];
  for (let i = 0; i < nodes.length; i++) {
    if (nodes[i]!.hasPrev) continue;

    const chain: SlabTrapezoid[] = [];
    let cur = i;
    while (cur !== -1) {
      chain.push(nodes[cur]!.trap);
      cur = nodes[cur]!.nextIdx;
    }

    const pts: Poly2D = [];
    // Bottom chain left -> right
    const first = chain[0]!;
    pts.push([first.xL, first.yBotL]);
    for (const t of chain) {
      pts.push([t.xR, t.yBotR]);
    }
    // Top chain right -> left
    for (let k = chain.length - 1; k >= 0; k--) {
      const t = chain[k]!;
      pts.push([t.xR, t.yTopR]);
    }
    pts.push([first.xL, first.yTopL]);

    const cleaned = ensureCcw(pts);
    if (cleaned.length >= 3 && polygonArea2D(cleaned) > 1e-9) {
      polys.push(cleaned);
    }
  }

  return polys;
}

/**
 * Exact grid-free subtraction of polygon and circular holes from an outer simple polygon
 * using vertical scanline-slab decomposition with 1-to-1 x-monotone merging.
 * Every emitted polygon is guaranteed simple, non-self-intersecting, and hole-free.
 */
export function subtractRectsAndCirclesExact(
  outer: readonly [number, number][],
  holes: Array<{ kind: "poly"; vertices: Poly2D } | { kind: "circle"; cx: number; cy: number; r: number }>,
): Poly2D[] {
  const outerCcw = ensureCcw(outer);
  if (outerCcw.length < 3 || polygonArea2D(outerCcw) <= 1e-10) return [];

  const holePolys: Poly2D[] = [];
  for (const h of holes) {
    const poly = h.kind === "circle" ? circlePolygon2D(h.cx, h.cy, h.r, 32) : ensureCcw(h.vertices);
    if (poly.length >= 3 && polygonArea2D(poly) > 1e-10) {
      holePolys.push(poly);
    }
  }

  if (holePolys.length === 0) {
    return [outerCcw];
  }

  const outerEdges = extractEdges(outerCcw);
  const allPolyEdges: PolyEdge[] = [...outerEdges];
  const holeEdgeLists: PolyEdge[][] = [];

  for (const hp of holePolys) {
    const edges = extractEdges(hp);
    holeEdgeLists.push(edges);
    for (const e of edges) allPolyEdges.push(e);
  }

  // Collect all vertex X coordinates and all interior edge-edge intersection X coordinates
  const xs: number[] = [];
  for (const pt of outerCcw) xs.push(pt[0]);
  for (const hp of holePolys) {
    for (const pt of hp) xs.push(pt[0]);
  }

  for (let i = 0; i < allPolyEdges.length; i++) {
    const a = allPolyEdges[i]!;
    for (let j = i + 1; j < allPolyEdges.length; j++) {
      const b = allPolyEdges[j]!;
      if (a.maxX < b.minX - EPS || b.maxX < a.minX - EPS) continue;
      const dax = a.bx - a.ax;
      const day = a.by - a.ay;
      const dbx = b.bx - b.ax;
      const dby = b.by - b.ay;
      const denom = dax * dby - day * dbx;
      if (Math.abs(denom) <= 1e-12) continue;
      const dx = b.ax - a.ax;
      const dy = b.ay - a.ay;
      const t = (dx * dby - dy * dbx) / denom;
      const u = (dx * day - dy * dax) / denom;
      if (t > 1e-7 && t < 1 - 1e-7 && u > 1e-7 && u < 1 - 1e-7) {
        xs.push(a.ax + t * dax);
      }
    }
  }

  const uniqueXs = sortAndUniqueCoords(xs, 1e-8);
  if (uniqueXs.length < 2) return [];

  const slabLists: SlabTrapezoid[][] = [];

  for (let k = 0; k + 1 < uniqueXs.length; k++) {
    const xL = uniqueXs[k]!;
    const xR = uniqueXs[k + 1]!;
    if (xR - xL <= 1e-9) continue;
    const xM = (xL + xR) * 0.5;

    let surviving = getPolygonYIntervalsInSlab(outerEdges, xL, xM, xR);
    if (surviving.length === 0) {
      slabLists.push([]);
      continue;
    }

    for (const hEdges of holeEdgeLists) {
      const hInts = getPolygonYIntervalsInSlab(hEdges, xL, xM, xR);
      if (hInts.length === 0) continue;

      for (const h of hInts) {
        const nextSurviving: typeof surviving = [];
        for (const s of surviving) {
          // No overlap at slab midpoint
          if (h.yTopM <= s.yBotM + 1e-10 || h.yBotM >= s.yTopM - 1e-10) {
            nextSurviving.push(s);
            continue;
          }
          // Lower surviving portion below hole
          if (h.yBotM > s.yBotM + 1e-10) {
            nextSurviving.push({
              yBotL: s.yBotL,
              yBotR: s.yBotR,
              yTopL: h.yBotL,
              yTopR: h.yBotR,
              yBotM: s.yBotM,
              yTopM: h.yBotM,
            });
          }
          // Upper surviving portion above hole
          if (h.yTopM < s.yTopM - 1e-10) {
            nextSurviving.push({
              yBotL: h.yTopL,
              yBotR: h.yTopR,
              yTopL: s.yTopL,
              yTopR: s.yTopR,
              yBotM: h.yTopM,
              yTopM: s.yTopM,
            });
          }
        }
        surviving = nextSurviving;
        if (surviving.length === 0) break;
      }
      if (surviving.length === 0) break;
    }

    const traps: SlabTrapezoid[] = surviving.map((s) => ({
      xL,
      xR,
      yBotL: s.yBotL,
      yBotR: s.yBotR,
      yTopL: s.yTopL,
      yTopR: s.yTopR,
    }));
    slabLists.push(traps);
  }

  return mergeSlabTrapezoidsToPolygons(slabLists);
}

/**
 * Generates hatched strip polygons by intersecting parallel rotated strips
 * (spacing `pitchMm`, strip width `widthMm`, orientation `angleDeg`) cleanly
 * against the `outer` polygon contours without grid aliasing.
 */
export function generateHatchedPolygons(
  outer: readonly [number, number][],
  pitchMm: number,
  widthMm: number,
  angleDeg = 0,
): Poly2D[] {
  const outerCcw = ensureCcw(outer);
  if (outerCcw.length < 3 || polygonArea2D(outerCcw) <= 1e-10) return [];
  if (!(pitchMm > 0) || !(widthMm > 0)) return [];
  if (widthMm >= pitchMm - 1e-9) {
    return [outerCcw];
  }

  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  // Rotate outer by -angleDeg into (u, v) frame where strips are parallel to u (axis-aligned in v).
  // Swap (v, u) when feeding slab decomposition so slabs partition along v cleanly.
  const swappedRotPoly: Poly2D = outerCcw.map(([x, y]) => {
    const u = x * cos + y * sin;
    const v = -x * sin + y * cos;
    return [v, u];
  });

  let minV = Infinity;
  let maxV = -Infinity;
  for (const [v] of swappedRotPoly) {
    if (v < minV) minV = v;
    if (v > maxV) maxV = v;
  }
  if (!Number.isFinite(minV) || maxV - minV <= 1e-9) return [];

  const rotEdges = extractEdges(swappedRotPoly);
  const halfW = widthMm * 0.5;
  const kMin = Math.floor((minV - halfW) / pitchMm) - 1;
  const kMax = Math.ceil((maxV + halfW) / pitchMm) + 1;

  const out: Poly2D[] = [];

  for (let k = kMin; k <= kMax; k++) {
    const centerV = k * pitchMm;
    const s0 = Math.max(minV, centerV - halfW);
    const s1 = Math.min(maxV, centerV + halfW);
    if (s1 - s0 <= 1e-8) continue;

    // Collect v breakpoints inside [s0, s1]
    const vs: number[] = [s0, s1];
    for (const [v] of swappedRotPoly) {
      if (v > s0 + 1e-8 && v < s1 - 1e-8) {
        vs.push(v);
      }
    }
    const uniqueVs = sortAndUniqueCoords(vs, 1e-8);
    if (uniqueVs.length < 2) continue;

    const stripSlabs: SlabTrapezoid[][] = [];
    for (let i = 0; i + 1 < uniqueVs.length; i++) {
      const vL = uniqueVs[i]!;
      const vR = uniqueVs[i + 1]!;
      if (vR - vL <= 1e-9) continue;
      const vM = (vL + vR) * 0.5;
      const uInts = getPolygonYIntervalsInSlab(rotEdges, vL, vM, vR);
      stripSlabs.push(
        uInts.map((uInt) => ({
          xL: vL,
          xR: vR,
          yBotL: uInt.yBotL,
          yBotR: uInt.yBotR,
          yTopL: uInt.yTopL,
          yTopR: uInt.yTopR,
        })),
      );
    }

    const swappedPolys = mergeSlabTrapezoidsToPolygons(stripSlabs);
    for (const sp of swappedPolys) {
      // Transform (v, u) back to world (x, y) via +angleDeg
      const worldPoly = ensureCcw(sp.map(([v, u]): [number, number] => [u * cos - v * sin, u * sin + v * cos]));
      if (worldPoly.length >= 3 && polygonArea2D(worldPoly) > 1e-9) {
        out.push(worldPoly);
      }
    }
  }

  return out;
}
