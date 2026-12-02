// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 2D unstructured compressible inviscid Euler finite-volume solver.
 *
 * Uses a vertex-centered median-dual control-volume discretization over 2D
 * triangles/quads from SU2 `.su2` meshes, Jameson-Schmidt-Turkel (JST) central
 * flux with scalar artificial dissipation (2nd-order shock switch + 4th-order
 * background dissipation), slip-wall and compressible Riemann-invariant farfield
 * boundary conditions (with Prandtl-Glauert point-vortex circulation correction
 * for subsonic/transonic lifting bodies), and BFS-ordered LU-SGS implicit
 * time-stepping.
 */

import { euler2dEdgeFluxSweepWasm, euler2dRkStageUpdateWasm } from "@modelscript/runtime";

export interface Su2Mesh2D {
  npoin: number;
  x: Float64Array;
  y: Float64Array;
  ntris: number;
  triNodes: Int32Array;
  markers: Map<string, Int32Array>;
}

export interface Euler2DSolverOptions {
  mesh: Su2Mesh2D;
  machNumber: number;
  aoaDeg: number;
  freestreamPressure: number;
  freestreamDensity: number;
  gamma?: number | undefined;
  refArea?: number | undefined;
  refOriginMomentX?: number | undefined;
  refOriginMomentY?: number | undefined;
  wallMarkers?: string[] | undefined;
  farfieldMarkers?: string[] | undefined;
  symmetryMarkers?: string[] | undefined;
  kappa2?: number | undefined;
  kappa4?: number | undefined;
  maxIterations?: number | undefined;
  residualTolLog10?: number | undefined;
}

export interface Euler2DSolverResult {
  cl: number;
  cd: number;
  cmz: number;
  maxMachNumber: number;
  minPressurePa: number;
  maxPressurePa: number;
  pressureDropPa: number;
  residualHistory: number[];
  finalLogResidual: number;
  converged: boolean;
  iterations: number;
  wallCp: Float64Array;
  wallMach: Float64Array;
  wallPressurePa: Float64Array;
}

interface OrientedBoundary {
  edgeCount: number;
  edgeA: Int32Array;
  edgeB: Int32Array;
  edgeNx: Float64Array;
  edgeNy: Float64Array;
  nodes: Int32Array;
  nodeNx: Float64Array;
  nodeNy: Float64Array;
  nodeArea: Float64Array;
}

function stripSu2Comment(raw: string): string {
  const idx = raw.indexOf("%");
  return (idx >= 0 ? raw.slice(0, idx) : raw).trim();
}

/**
 * Resolves an SU2 mesh file from disk in Node.js environments while remaining
 * safe no-op (`null`) in browser/bundler environments without `node:fs`.
 */
export function resolveSu2MeshText(meshFilename: string, baseDir?: string): string | null {
  const trimmed = meshFilename.trim().replace(/^["']|["']$/g, "");
  if (!trimmed || trimmed.toLowerCase() === "none") return null;

  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin !== "function") return null;

    const fs = getBuiltin("node:fs") as typeof import("node:fs") | undefined;
    const path = getBuiltin("node:path") as typeof import("node:path") | undefined;
    const url = getBuiltin("node:url") as typeof import("node:url") | undefined;
    if (!fs || !path) return null;

    const candidates: string[] = [];
    if (path.isAbsolute(trimmed)) {
      candidates.push(trimmed);
    } else {
      if (baseDir) candidates.push(path.resolve(baseDir, trimmed));
      candidates.push(path.resolve(process.cwd(), trimmed));
      const baseName = path.basename(trimmed);
      candidates.push(path.resolve(process.cwd(), ".cache/golden-io/cfd", baseName));
      candidates.push(path.resolve(process.cwd(), "../../.cache/golden-io/cfd", baseName));
      if (url && typeof import.meta.url === "string") {
        const here = path.dirname(url.fileURLToPath(import.meta.url));
        candidates.push(path.resolve(here, "../../../.cache/golden-io/cfd", baseName));
        candidates.push(path.resolve(here, "../../../../.cache/golden-io/cfd", baseName));
      }
    }

    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        const stat = fs.statSync(candidate);
        if (stat.isFile()) {
          return fs.readFileSync(candidate, "utf8");
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

/**
 * Parses a 2D (`NDIME= 2`) SU2 ASCII mesh file into vertex coordinates,
 * triangle connectivity (splitting quads into two triangles), and boundary
 * marker edge lists (`vtkType=3`). Returns `null` for non-2D or empty meshes.
 */
export function parseSu2Mesh2D(su2Text: string): Su2Mesh2D | null {
  const lines = su2Text.split(/\r?\n/);
  let ndime = 0;
  let npoin = 0;
  let x = new Float64Array(0);
  let y = new Float64Array(0);
  const tris: number[] = [];
  const markers = new Map<string, Int32Array>();

  let i = 0;
  while (i < lines.length) {
    const line = stripSu2Comment(lines[i]!);
    if (!line) {
      i++;
      continue;
    }
    const eq = line.indexOf("=");
    if (eq < 0) {
      i++;
      continue;
    }
    const key = line.slice(0, eq).trim().toUpperCase();
    const val = line.slice(eq + 1).trim();

    if (key === "NDIME") {
      ndime = parseInt(val, 10);
      if (ndime !== 2) return null;
      i++;
      continue;
    }

    if (key === "NELEM") {
      const nelem = parseInt(val, 10);
      i++;
      for (let e = 0; e < nelem && i < lines.length; i++) {
        const l = stripSu2Comment(lines[i]!);
        if (!l) continue;
        const cols = l.split(/\s+/);
        const vtk = parseInt(cols[0]!, 10);
        if (vtk === 5 && cols.length >= 4) {
          const n0 = parseInt(cols[1]!, 10);
          const n1 = parseInt(cols[2]!, 10);
          const n2 = parseInt(cols[3]!, 10);
          if (Number.isInteger(n0) && Number.isInteger(n1) && Number.isInteger(n2)) {
            tris.push(n0, n1, n2);
          }
        } else if (vtk === 9 && cols.length >= 5) {
          const n0 = parseInt(cols[1]!, 10);
          const n1 = parseInt(cols[2]!, 10);
          const n2 = parseInt(cols[3]!, 10);
          const n3 = parseInt(cols[4]!, 10);
          if (Number.isInteger(n0) && Number.isInteger(n1) && Number.isInteger(n2) && Number.isInteger(n3)) {
            tris.push(n0, n1, n2, n0, n2, n3);
          }
        }
        e++;
      }
      continue;
    }

    if (key === "NPOIN") {
      npoin = parseInt(val, 10);
      if (!Number.isInteger(npoin) || npoin < 3) return null;
      x = new Float64Array(npoin);
      y = new Float64Array(npoin);
      i++;
      for (let p = 0; p < npoin && i < lines.length; i++) {
        const l = stripSu2Comment(lines[i]!);
        if (!l) continue;
        const cols = l.split(/\s+/);
        if (cols.length >= 2) {
          const px = parseFloat(cols[0]!);
          const py = parseFloat(cols[1]!);
          x[p] = Number.isFinite(px) ? px : 0.0;
          y[p] = Number.isFinite(py) ? py : 0.0;
          p++;
        }
      }
      continue;
    }

    if (key === "MARKER_TAG") {
      const tag = val;
      i++;
      let count = -1;
      while (i < lines.length) {
        const l = stripSu2Comment(lines[i]!);
        const m = /^MARKER_ELEMS\s*=\s*(\d+)/i.exec(l);
        if (m) {
          count = parseInt(m[1]!, 10);
          i++;
          break;
        }
        i++;
      }
      if (count > 0) {
        const edges = new Int32Array(count * 2);
        let idx = 0;
        for (let m = 0; m < count && i < lines.length; i++) {
          const l = stripSu2Comment(lines[i]!);
          if (!l) continue;
          const cols = l.split(/\s+/);
          if (parseInt(cols[0]!, 10) === 3 && cols.length >= 3) {
            const a = parseInt(cols[1]!, 10);
            const b = parseInt(cols[2]!, 10);
            if (Number.isInteger(a) && Number.isInteger(b)) {
              edges[idx++] = a;
              edges[idx++] = b;
            }
          }
          m++;
        }
        if (idx >= 2) {
          markers.set(tag, idx === edges.length ? edges : edges.slice(0, idx));
        }
      }
      continue;
    }

    i++;
  }

  if (ndime !== 2 || npoin < 3 || tris.length < 3) return null;
  return {
    npoin,
    x,
    y,
    ntris: tris.length / 3,
    triNodes: new Int32Array(tris),
    markers,
  };
}

function collectMarkerEdges(
  markers: Map<string, Int32Array>,
  explicitNames: string[] | undefined,
  fallbackPattern: RegExp,
): Int32Array {
  const preferred = new Set((explicitNames ?? []).map((s) => s.toLowerCase()));
  const chunks: Int32Array[] = [];
  for (const [tag, edges] of markers.entries()) {
    const lower = tag.toLowerCase();
    if (preferred.has(lower) || (preferred.size === 0 && fallbackPattern.test(lower))) {
      chunks.push(edges);
    }
  }
  if (chunks.length === 0 && preferred.size > 0) {
    for (const [tag, edges] of markers.entries()) {
      if (fallbackPattern.test(tag.toLowerCase())) {
        chunks.push(edges);
      }
    }
  }
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Int32Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.length;
  }
  return out;
}

/**
 * Solves steady 2D compressible inviscid Euler flow on an unstructured triangle mesh.
 */
export function solve2DEulerMesh(opts: Euler2DSolverOptions): Euler2DSolverResult {
  const { mesh } = opts;
  const { npoin, ntris, x, y, triNodes } = mesh;
  const gamma = opts.gamma ?? 1.4;
  const gm1 = gamma - 1.0;

  const wallRaw = collectMarkerEdges(mesh.markers, opts.wallMarkers, /(?:airfoil|wall|wing|body|foil|cylinder|blade)/i);
  const farRaw = collectMarkerEdges(mesh.markers, opts.farfieldMarkers, /(?:far|outer|freestream|inlet|outlet)/i);
  const symRaw = collectMarkerEdges(mesh.markers, opts.symmetryMarkers, /(?:sym)/i);

  // Pair key helper safe for meshes up to 2^25 nodes (33M) using BigInt-free arithmetic up to 2^26?
  // Note: npoin * lo + hi is exact in IEEE-754 double as long as npoin^2 < 2^53 (i.e. npoin < 9.4e7).
  const stride = npoin + 1;

  // 1. Compute median-dual control volumes and edge dual-face area vectors
  const dualVolRaw = new Float64Array(npoin);
  const edgeMap = new Map<number, number>();
  const edgeU: number[] = [];
  const edgeV: number[] = [];
  const edgeSx: number[] = [];
  const edgeSy: number[] = [];
  const edgeTriThird = new Map<number, number>();

  for (let t = 0; t < ntris; t++) {
    let n0 = triNodes[3 * t]!;
    let n1 = triNodes[3 * t + 1]!;
    let n2 = triNodes[3 * t + 2]!;
    let area2 = (x[n1]! - x[n0]!) * (y[n2]! - y[n0]!) - (x[n2]! - x[n0]!) * (y[n1]! - y[n0]!);
    if (area2 < 0) {
      const tmp = n1;
      n1 = n2;
      n2 = tmp;
      area2 = -area2;
    }
    if (area2 <= 1e-24) continue;

    const xc = (x[n0]! + x[n1]! + x[n2]!) / 3.0;
    const yc = (y[n0]! + y[n1]! + y[n2]!) / 3.0;
    const thirdVol = area2 / 6.0;
    dualVolRaw[n0]! += thirdVol;
    dualVolRaw[n1]! += thirdVol;
    dualVolRaw[n2]! += thirdVol;

    const triEdges: [number, number, number][] = [
      [n0, n1, n2],
      [n1, n2, n0],
      [n2, n0, n1],
    ];
    for (let k = 0; k < 3; k++) {
      const a = triEdges[k]![0];
      const b = triEdges[k]![1];
      const c = triEdges[k]![2];
      const sx = yc - 0.5 * (y[a]! + y[b]!);
      const sy = -(xc - 0.5 * (x[a]! + x[b]!));
      const lo = a < b ? a : b;
      const hi = a < b ? b : a;
      const sign = a < b ? 1.0 : -1.0;
      const key = lo * stride + hi;
      let eid = edgeMap.get(key);
      if (eid === undefined) {
        eid = edgeU.length;
        edgeMap.set(key, eid);
        edgeU.push(lo);
        edgeV.push(hi);
        edgeSx.push(sign * sx);
        edgeSy.push(sign * sy);
      } else {
        edgeSx[eid]! += sign * sx;
        edgeSy[eid]! += sign * sy;
      }
      edgeTriThird.set(key, c);
    }
  }

  const nedges = edgeU.length;
  const degRaw = new Int32Array(npoin);
  for (let e = 0; e < nedges; e++) {
    degRaw[edgeU[e]!]!++;
    degRaw[edgeV[e]!]!++;
  }
  const tmpRow = new Int32Array(npoin + 1);
  for (let i = 0; i < npoin; i++) tmpRow[i + 1] = tmpRow[i]! + degRaw[i]!;
  const tmpNbr = new Int32Array(2 * nedges);
  const tmpFill = new Int32Array(npoin);
  for (let e = 0; e < nedges; e++) {
    const u = edgeU[e]!;
    const v = edgeV[e]!;
    tmpNbr[tmpRow[u]! + tmpFill[u]!++] = v;
    tmpNbr[tmpRow[v]! + tmpFill[v]!++] = u;
  }

  // 2. Reorder vertices via BFS starting from wall nodes for cache-local LU-SGS sweeps
  const perm = new Int32Array(npoin).fill(-1);
  const invPerm = new Int32Array(npoin);
  {
    const queue = new Int32Array(npoin);
    let head = 0;
    let tail = 0;
    for (let k = 0; k < wallRaw.length; k++) {
      const u = wallRaw[k]!;
      if (u >= 0 && u < npoin && perm[u] === -1) {
        perm[u] = tail;
        invPerm[tail] = u;
        queue[tail++] = u;
      }
    }
    if (tail === 0 && npoin > 0) {
      perm[0] = 0;
      invPerm[0] = 0;
      queue[tail++] = 0;
    }
    while (head < tail) {
      const u = queue[head++]!;
      for (let p = tmpRow[u]!; p < tmpRow[u + 1]!; p++) {
        const v = tmpNbr[p]!;
        if (perm[v] === -1) {
          perm[v] = tail;
          invPerm[tail] = v;
          queue[tail++] = v;
        }
      }
    }
    for (let u = 0; u < npoin; u++) {
      if (perm[u] === -1) {
        perm[u] = tail;
        invPerm[tail] = u;
        tail++;
      }
    }
  }

  const xOrd = new Float64Array(npoin);
  const yOrd = new Float64Array(npoin);
  const dualVol = new Float64Array(npoin);
  const deg = new Int32Array(npoin);
  for (let i = 0; i < npoin; i++) {
    const old = invPerm[i]!;
    xOrd[i] = x[old]!;
    yOrd[i] = y[old]!;
    dualVol[i] = Math.max(dualVolRaw[old]!, 1e-18);
    deg[i] = Math.max(degRaw[old]!, 1);
  }

  const eU = new Int32Array(nedges);
  const eV = new Int32Array(nedges);
  const eSx = new Float64Array(nedges);
  const eSy = new Float64Array(nedges);
  const eLen = new Float64Array(nedges);
  const sc2Edge = new Float64Array(nedges);
  const sc4Edge = new Float64Array(nedges);

  for (let e = 0; e < nedges; e++) {
    const nu = perm[edgeU[e]!]!;
    const nv = perm[edgeV[e]!]!;
    if (nu < nv) {
      eU[e] = nu;
      eV[e] = nv;
      eSx[e] = edgeSx[e]!;
      eSy[e] = edgeSy[e]!;
    } else {
      eU[e] = nv;
      eV[e] = nu;
      eSx[e] = -edgeSx[e]!;
      eSy[e] = -edgeSy[e]!;
    }
    eLen[e] = Math.hypot(eSx[e]!, eSy[e]!);
    const dI = deg[eU[e]!]!;
    const dJ = deg[eV[e]!]!;
    const sc2 = (3.0 * (dI + dJ)) / (dI * dJ);
    sc2Edge[e] = sc2;
    sc4Edge[e] = 0.25 * sc2 * sc2;
  }

  // CSR adjacency split into lower (j < i) and upper (j > i) neighbors
  const csrRow = new Int32Array(npoin + 1);
  for (let i = 0; i < npoin; i++) csrRow[i + 1] = csrRow[i]! + deg[i]!;
  const csrNbr = new Int32Array(2 * nedges);
  const csrSx = new Float64Array(2 * nedges);
  const csrSy = new Float64Array(2 * nedges);
  const csrLen = new Float64Array(2 * nedges);
  const csrMid = new Int32Array(npoin);
  {
    const fill = new Int32Array(npoin);
    for (let e = 0; e < nedges; e++) {
      const u = eU[e]!;
      const v = eV[e]!;
      const sx = eSx[e]!;
      const sy = eSy[e]!;
      const len = eLen[e]!;
      const pu = csrRow[u]! + fill[u]!++;
      csrNbr[pu] = v;
      csrSx[pu] = sx;
      csrSy[pu] = sy;
      csrLen[pu] = len;
      const pv = csrRow[v]! + fill[v]!++;
      csrNbr[pv] = u;
      csrSx[pv] = -sx;
      csrSy[pv] = -sy;
      csrLen[pv] = len;
    }
    for (let i = 0; i < npoin; i++) {
      let lo = csrRow[i]!;
      let hi = csrRow[i + 1]! - 1;
      while (lo <= hi) {
        if (csrNbr[lo]! < i) {
          lo++;
        } else {
          const tn = csrNbr[lo]!;
          csrNbr[lo] = csrNbr[hi]!;
          csrNbr[hi] = tn;
          const tsx = csrSx[lo]!;
          csrSx[lo] = csrSx[hi]!;
          csrSx[hi] = tsx;
          const tsy = csrSy[lo]!;
          csrSy[lo] = csrSy[hi]!;
          csrSy[hi] = tsy;
          const tl = csrLen[lo]!;
          csrLen[lo] = csrLen[hi]!;
          csrLen[hi] = tl;
          hi--;
        }
      }
      csrMid[i] = lo;
    }
  }

  const orientBoundary = (rawEdges: Int32Array): OrientedBoundary => {
    const n = Math.floor(rawEdges.length / 2);
    const ea = new Int32Array(n);
    const eb = new Int32Array(n);
    const enx = new Float64Array(n);
    const eny = new Float64Array(n);
    const bnxFull = new Float64Array(npoin);
    const bnyFull = new Float64Array(npoin);
    const mask = new Uint8Array(npoin);
    let validCount = 0;

    for (let k = 0; k < n; k++) {
      const aOrig = rawEdges[2 * k]!;
      const bOrig = rawEdges[2 * k + 1]!;
      if (aOrig < 0 || aOrig >= npoin || bOrig < 0 || bOrig >= npoin) continue;
      const lo = aOrig < bOrig ? aOrig : bOrig;
      const hi = aOrig < bOrig ? bOrig : aOrig;
      const cOrig = edgeTriThird.get(lo * stride + hi);
      if (cOrig === undefined) continue;

      let nx = y[bOrig]! - y[aOrig]!;
      let ny = -(x[bOrig]! - x[aOrig]!);
      if (nx * (x[cOrig]! - x[aOrig]!) + ny * (y[cOrig]! - y[aOrig]!) > 0) {
        nx = -nx;
        ny = -ny;
      }
      const a = perm[aOrig]!;
      const b = perm[bOrig]!;
      ea[validCount] = a;
      eb[validCount] = b;
      enx[validCount] = nx;
      eny[validCount] = ny;
      validCount++;
      mask[a] = 1;
      mask[b] = 1;
      bnxFull[a]! += 0.5 * nx;
      bnyFull[a]! += 0.5 * ny;
      bnxFull[b]! += 0.5 * nx;
      bnyFull[b]! += 0.5 * ny;
    }

    const bNodes: number[] = [];
    for (let i = 0; i < npoin; i++) {
      if (mask[i]) bNodes.push(i);
    }
    const bnxArr = new Float64Array(bNodes.length);
    const bnyArr = new Float64Array(bNodes.length);
    const bAreaArr = new Float64Array(bNodes.length);
    for (let k = 0; k < bNodes.length; k++) {
      const idx = bNodes[k]!;
      bnxArr[k] = bnxFull[idx]!;
      bnyArr[k] = bnyFull[idx]!;
      bAreaArr[k] = Math.hypot(bnxFull[idx]!, bnyFull[idx]!);
    }
    return {
      edgeCount: validCount,
      edgeA: validCount === n ? ea : ea.slice(0, validCount),
      edgeB: validCount === n ? eb : eb.slice(0, validCount),
      edgeNx: validCount === n ? enx : enx.slice(0, validCount),
      edgeNy: validCount === n ? eny : eny.slice(0, validCount),
      nodes: new Int32Array(bNodes),
      nodeNx: bnxArr,
      nodeNy: bnyArr,
      nodeArea: bAreaArr,
    };
  };

  const wallB = orientBoundary(wallRaw);
  const farB = orientBoundary(farRaw);
  const symB = orientBoundary(symRaw);

  // Geometric reference quantities derived directly from the mesh wall boundary
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (let k = 0; k < wallB.nodes.length; k++) {
    const i = wallB.nodes[k]!;
    if (xOrd[i]! < minX) minX = xOrd[i]!;
    if (xOrd[i]! > maxX) maxX = xOrd[i]!;
    if (yOrd[i]! < minY) minY = yOrd[i]!;
    if (yOrd[i]! > maxY) maxY = yOrd[i]!;
  }
  const chord = Number.isFinite(minX) && maxX > minX ? maxX - minX : 1.0;
  const refArea = opts.refArea !== undefined && opts.refArea > 0 ? opts.refArea : chord;
  const vortexCenterX = Number.isFinite(minX) ? minX + 0.25 * chord : 0.25;
  const vortexCenterY = Number.isFinite(minY) ? 0.5 * (minY + maxY) : 0.0;
  const momentOriginX = opts.refOriginMomentX ?? vortexCenterX;
  const momentOriginY = opts.refOriginMomentY ?? vortexCenterY;

  // Non-dimensional freestream state (rho_inf = 1, a_inf = 1, p_inf = 1 / gamma)
  const mach = Math.max(opts.machNumber, 1e-3);
  const aoaRad = (opts.aoaDeg * Math.PI) / 180.0;
  const cosAoa = Math.cos(aoaRad);
  const sinAoa = Math.sin(aoaRad);
  const rhoInf = 1.0;
  const pInf = 1.0 / gamma;
  const aInf = 1.0;
  const vInf = mach;
  const uxInf = vInf * cosAoa;
  const uyInf = vInf * sinAoa;
  const rhoEInf = pInf / gm1 + 0.5 * rhoInf * vInf * vInf;
  const qInf = 0.5 * rhoInf * vInf * vInf;

  // Conservative state U = [rho, rho*u, rho*v, rho*E]
  const U0 = new Float64Array(npoin);
  const U1 = new Float64Array(npoin);
  const U2 = new Float64Array(npoin);
  const U3 = new Float64Array(npoin);
  for (let i = 0; i < npoin; i++) {
    U0[i] = rhoInf;
    U1[i] = rhoInf * uxInf;
    U2[i] = rhoInf * uyInf;
    U3[i] = rhoEInf;
  }

  const R0 = new Float64Array(npoin);
  const R1 = new Float64Array(npoin);
  const R2 = new Float64Array(npoin);
  const R3 = new Float64Array(npoin);
  const UX = new Float64Array(npoin);
  const UY = new Float64Array(npoin);
  const H = new Float64Array(npoin);
  const P = new Float64Array(npoin);
  const C = new Float64Array(npoin);
  const LAM = new Float64Array(npoin);
  const L0 = new Float64Array(npoin);
  const L1 = new Float64Array(npoin);
  const L2 = new Float64Array(npoin);
  const L3 = new Float64Array(npoin);
  const SW = new Float64Array(npoin);
  const pNum = new Float64Array(npoin);
  const pDen = new Float64Array(npoin);
  const D0 = new Float64Array(npoin);
  const D1 = new Float64Array(npoin);
  const D2 = new Float64Array(npoin);
  const D3 = new Float64Array(npoin);
  const eLam = new Float64Array(nedges);

  const kappa2 = opts.kappa2 ?? 0.5;
  const kappa4 = opts.kappa4 ?? 0.02;
  const maxIter = Math.max(50, opts.maxIterations ?? 1000);
  const tolLog10 = opts.residualTolLog10 ?? -5.0;
  const subsonicFarfield = mach < 0.98;
  const betaPg = subsonicFarfield ? Math.sqrt(Math.max(1.0 - mach * mach, 1e-4)) : 0.0;

  const integrateWallForces = () => {
    let fx = 0.0;
    let fy = 0.0;
    let mz = 0.0;
    for (let k = 0; k < wallB.edgeCount; k++) {
      const a = wallB.edgeA[k]!;
      const b = wallB.edgeB[k]!;
      const ra = U0[a]!;
      const ua = U1[a]! / ra;
      const va = U2[a]! / ra;
      const pa = gm1 * (U3[a]! - 0.5 * ra * (ua * ua + va * va));
      const rb = U0[b]!;
      const ub = U1[b]! / rb;
      const vb = U2[b]! / rb;
      const pb = gm1 * (U3[b]! - 0.5 * rb * (ub * ub + vb * vb));
      const pEdge = 0.5 * (pa + pb) - pInf;
      const dfx = pEdge * wallB.edgeNx[k]!;
      const dfy = pEdge * wallB.edgeNy[k]!;
      fx += dfx;
      fy += dfy;
      const xm = 0.5 * (xOrd[a]! + xOrd[b]!) - momentOriginX;
      const ym = 0.5 * (yOrd[a]! + yOrd[b]!) - momentOriginY;
      mz += xm * dfy - ym * dfx;
    }
    const cx = fx / (qInf * refArea);
    const cy = fy / (qInf * refArea);
    return {
      cl: cy * cosAoa - cx * sinAoa,
      cd: cx * cosAoa + cy * sinAoa,
      cmz: mz / (qInf * refArea * chord),
    };
  };

  const useWasmKernels = npoin >= 16 && nedges >= 16;
  const uInterleaved = useWasmKernels ? new Float64Array(npoin * 4) : null;
  const resInterleaved = useWasmKernels ? new Float64Array(npoin * 4) : null;
  const dInterleaved = useWasmKernels ? new Float64Array(npoin * 4) : null;
  const uNextInterleaved = useWasmKernels ? new Float64Array(npoin * 4) : null;
  const edgeIdxPacked = useWasmKernels ? new Int32Array(nedges * 2) : null;
  const edgeGeomPacked = useWasmKernels ? new Float64Array(nedges * 3) : null;
  if (useWasmKernels) {
    for (let e = 0; e < nedges; e++) {
      edgeIdxPacked![2 * e] = eU[e]!;
      edgeIdxPacked![2 * e + 1] = eV[e]!;
      edgeGeomPacked![3 * e] = eSx[e]!;
      edgeGeomPacked![3 * e + 1] = eSy[e]!;
      edgeGeomPacked![3 * e + 2] = eLen[e]!;
    }
  }

  const residualHistory: number[] = [];
  let r0Init = 0.0;
  let finalLogResidual = 0.0;
  let converged = false;
  let iterations = 0;
  let currentCl = 0.0;

  for (let iter = 0; iter < maxIter; iter++) {
    iterations = iter + 1;

    for (let i = 0; i < npoin; i++) {
      const r = Math.max(U0[i]!, 1e-6);
      const u = U1[i]! / r;
      const v = U2[i]! / r;
      const p = Math.max(gm1 * (U3[i]! - 0.5 * r * (u * u + v * v)), 1e-6);
      UX[i] = u;
      UY[i] = v;
      P[i] = p;
      H[i] = (U3[i]! + p) / r;
      C[i] = Math.sqrt((gamma * p) / r);
    }

    if (useWasmKernels) {
      for (let i = 0; i < npoin; i++) {
        const b = 4 * i;
        uInterleaved![b] = U0[i]!;
        uInterleaved![b + 1] = U1[i]!;
        uInterleaved![b + 2] = U2[i]!;
        uInterleaved![b + 3] = U3[i]!;
      }
      euler2dEdgeFluxSweepWasm({
        U: uInterleaved!,
        nNodes: npoin,
        edgeIdx: edgeIdxPacked!,
        edgeGeom: edgeGeomPacked!,
        nEdges: nedges,
        gamma,
        kappa2,
        kappa4,
        outRes: resInterleaved!,
        outLam: LAM,
      });
      for (let i = 0; i < npoin; i++) {
        const b = 4 * i;
        R0[i] = resInterleaved![b]!;
        R1[i] = resInterleaved![b + 1]!;
        R2[i] = resInterleaved![b + 2]!;
        R3[i] = resInterleaved![b + 3]!;
      }
    } else {
      R0.fill(0);
      R1.fill(0);
      R2.fill(0);
      R3.fill(0);
      L0.fill(0);
      L1.fill(0);
      L2.fill(0);
      L3.fill(0);
      LAM.fill(0);
      pNum.fill(0);
      pDen.fill(0);

      // Central convective flux + undivided Laplacian + pressure switch accumulation
      for (let e = 0; e < nedges; e++) {
        const i = eU[e]!;
        const j = eV[e]!;
        const sx = eSx[e]!;
        const sy = eSy[e]!;
        const area = eLen[e]!;

        const rI = U0[i]!;
        const ruI = U1[i]!;
        const rvI = U2[i]!;
        const rEI = U3[i]!;
        const uI = UX[i]!;
        const vI = UY[i]!;
        const pI = P[i]!;
        const cI = C[i]!;

        const rJ = U0[j]!;
        const ruJ = U1[j]!;
        const rvJ = U2[j]!;
        const rEJ = U3[j]!;
        const uJ = UX[j]!;
        const vJ = UY[j]!;
        const pJ = P[j]!;
        const cJ = C[j]!;

        const d0 = rJ - rI;
        const d1 = ruJ - ruI;
        const d2 = rvJ - rvI;
        const d3 = rEJ - rEI;
        L0[i]! += d0;
        L1[i]! += d1;
        L2[i]! += d2;
        L3[i]! += d3;
        L0[j]! -= d0;
        L1[j]! -= d1;
        L2[j]! -= d2;
        L3[j]! -= d3;

        const dp = pJ - pI;
        const sp = pJ + pI;
        pNum[i]! += dp;
        pDen[i]! += sp;
        pNum[j]! -= dp;
        pDen[j]! += sp;

        const uAvg = 0.5 * (uI + uJ);
        const vAvg = 0.5 * (vI + vJ);
        const cAvg = 0.5 * (cI + cJ);
        const lam = Math.abs(uAvg * sx + vAvg * sy) + cAvg * area;
        eLam[e] = lam;
        LAM[i]! += lam;
        LAM[j]! += lam;

        const vnI = uI * sx + vI * sy;
        const vnJ = uJ * sx + vJ * sy;
        const f0 = 0.5 * (rI * vnI + rJ * vnJ);
        const f1 = 0.5 * (ruI * vnI + pI * sx + ruJ * vnJ + pJ * sx);
        const f2 = 0.5 * (rvI * vnI + pI * sy + rvJ * vnJ + pJ * sy);
        const f3 = 0.5 * ((rEI + pI) * vnI + (rEJ + pJ) * vnJ);

        R0[i]! += f0;
        R1[i]! += f1;
        R2[i]! += f2;
        R3[i]! += f3;
        R0[j]! -= f0;
        R1[j]! -= f1;
        R2[j]! -= f2;
        R3[j]! -= f3;
      }

      for (let i = 0; i < npoin; i++) {
        SW[i] = Math.abs(pNum[i]!) / Math.max(pDen[i]!, 1e-12);
      }

      // JST 2nd/4th-order scalar artificial dissipation
      for (let e = 0; e < nedges; e++) {
        const i = eU[e]!;
        const j = eV[e]!;
        const lamEdge = eLam[e]!;
        const rLam = 1.0 / Math.max(4.0 * lamEdge, 1e-12);
        const pI = Math.sqrt(Math.sqrt(LAM[i]! * rLam));
        const pJ = Math.sqrt(Math.sqrt(LAM[j]! * rLam));
        const psi = (4.0 * pI * pJ) / Math.max(pI + pJ, 1e-12);
        const eps2 = 0.5 * kappa2 * (SW[i]! + SW[j]!) * psi * sc2Edge[e]!;
        const eps4 = Math.max(0.0, kappa4 * psi * sc4Edge[e]! - eps2);

        const diss0 = lamEdge * (eps2 * (U0[j]! - U0[i]!) - eps4 * (L0[j]! - L0[i]!));
        const diss1 = lamEdge * (eps2 * (U1[j]! - U1[i]!) - eps4 * (L1[j]! - L1[i]!));
        const diss2 = lamEdge * (eps2 * (U2[j]! - U2[i]!) - eps4 * (L2[j]! - L2[i]!));
        const diss3 = lamEdge * (eps2 * (U3[j]! - U3[i]!) - eps4 * (L3[j]! - L3[i]!));

        R0[i]! -= diss0;
        R1[i]! -= diss1;
        R2[i]! -= diss2;
        R3[i]! -= diss3;
        R0[j]! += diss0;
        R1[j]! += diss1;
        R2[j]! += diss2;
        R3[j]! += diss3;
      }
    }

    // Inviscid slip-wall BC on airfoil and symmetry markers
    for (let k = 0; k < wallB.nodes.length; k++) {
      const i = wallB.nodes[k]!;
      const bx = wallB.nodeNx[k]!;
      const by = wallB.nodeNy[k]!;
      const p = P[i]!;
      R1[i]! += p * bx;
      R2[i]! += p * by;
      LAM[i]! += Math.abs(UX[i]! * bx + UY[i]! * by) + C[i]! * wallB.nodeArea[k]!;
    }
    for (let k = 0; k < symB.nodes.length; k++) {
      const i = symB.nodes[k]!;
      const bx = symB.nodeNx[k]!;
      const by = symB.nodeNy[k]!;
      const p = P[i]!;
      R1[i]! += p * bx;
      R2[i]! += p * by;
      LAM[i]! += Math.abs(UX[i]! * bx + UY[i]! * by) + C[i]! * symB.nodeArea[k]!;
    }

    // Compressible Riemann-invariant farfield BC (+ Prandtl-Glauert point-vortex correction for lifting subsonic/transonic bodies)
    const gammaCirc = subsonicFarfield ? 0.5 * vInf * refArea * currentCl : 0.0;
    for (let k = 0; k < farB.nodes.length; k++) {
      const i = farB.nodes[k]!;
      const bx = farB.nodeNx[k]!;
      const by = farB.nodeNy[k]!;
      const area = farB.nodeArea[k]!;
      if (area < 1e-14) continue;
      const nx = bx / area;
      const ny = by / area;

      let uxFar = uxInf;
      let uyFar = uyInf;
      let aFar = aInf;
      let rhoFar = rhoInf;
      let pFar = pInf;

      if (gammaCirc !== 0.0) {
        const dx = xOrd[i]! - vortexCenterX;
        const dy = yOrd[i]! - vortexCenterY;
        const r2 = Math.max(dx * dx + dy * dy, 1e-6);
        const theta = Math.atan2(dy, dx) - aoaRad;
        const sinT = Math.sin(theta);
        const denom = Math.max(1.0 - mach * mach * sinT * sinT, 0.05);
        const factor = (gammaCirc * betaPg) / (2.0 * Math.PI * r2 * denom);
        uxFar += factor * dy;
        uyFar -= factor * dx;
        const q2Far = uxFar * uxFar + uyFar * uyFar;
        const a2Far = Math.max(gm1 * ((gamma * pInf) / (gm1 * rhoInf) + 0.5 * (vInf * vInf - q2Far)), 1e-4);
        aFar = Math.sqrt(a2Far);
        rhoFar = rhoInf * Math.pow(a2Far / (aInf * aInf), 1.0 / gm1);
        pFar = (rhoFar * a2Far) / gamma;
      }

      const rI = U0[i]!;
      const uI = UX[i]!;
      const vI = UY[i]!;
      const pI = P[i]!;
      const cI = C[i]!;
      const vnI = uI * nx + vI * ny;
      const vnInf = uxFar * nx + uyFar * ny;

      let rB: number;
      let uB: number;
      let vB: number;
      let pB: number;
      if (vnI <= -cI) {
        rB = rhoFar;
        uB = uxFar;
        vB = uyFar;
        pB = pFar;
      } else if (vnI >= cI) {
        rB = rI;
        uB = uI;
        vB = vI;
        pB = pI;
      } else {
        const rp = vnI + (2.0 * cI) / gm1;
        const rm = vnInf - (2.0 * aFar) / gm1;
        const vnB = 0.5 * (rp + rm);
        const cB = Math.max(0.25 * gm1 * (rp - rm), 1e-4);
        let sB: number;
        if (vnB < 0.0) {
          uB = uxFar + (vnB - vnInf) * nx;
          vB = uyFar + (vnB - vnInf) * ny;
          sB = pFar / Math.pow(rhoFar, gamma);
        } else {
          uB = uI + (vnB - vnI) * nx;
          vB = vI + (vnB - vnI) * ny;
          sB = pI / Math.pow(rI, gamma);
        }
        rB = Math.pow((cB * cB) / (gamma * sB), 1.0 / gm1);
        pB = (rB * cB * cB) / gamma;
      }

      const rEB = pB / gm1 + 0.5 * rB * (uB * uB + vB * vB);
      const vnBFlux = uB * bx + vB * by;
      R0[i]! += rB * vnBFlux;
      R1[i]! += rB * uB * vnBFlux + pB * bx;
      R2[i]! += rB * vB * vnBFlux + pB * by;
      R3[i]! += (rEB + pB) * vnBFlux;
      LAM[i]! += Math.abs(vnBFlux) + Math.sqrt((gamma * pB) / rB) * area;
    }

    let sumSq = 0.0;
    for (let i = 0; i < npoin; i++) {
      const r = R0[i]! / dualVol[i]!;
      sumSq += r * r;
    }
    const rms = Math.sqrt(sumSq / npoin);
    if (iter === 0) r0Init = Math.max(rms, 1e-12);
    finalLogResidual = Math.log10(Math.max(rms / r0Init, 1e-15));
    if (iter % 10 === 0 || finalLogResidual <= tolLog10) {
      residualHistory.push(parseFloat(finalLogResidual.toFixed(5)));
    }

    if (iter >= 50 && finalLogResidual <= tolLog10) {
      converged = true;
      break;
    }

    const cfl = iter < 25 ? 8.0 + iter * 10.0 : 250.0;
    const diagFactor = 1.0 / cfl + 0.5;

    // LU-SGS Forward sweep
    for (let i = 0; i < npoin; i++) {
      let s0 = -R0[i]!;
      let s1 = -R1[i]!;
      let s2 = -R2[i]!;
      let s3 = -R3[i]!;
      const rStart = csrRow[i]!;
      const rMid = csrMid[i]!;
      for (let p = rStart; p < rMid; p++) {
        const j = csrNbr[p]!;
        const d0 = D0[j]!;
        const d1 = D1[j]!;
        const d2 = D2[j]!;
        const d3 = D3[j]!;
        const sx = csrSx[p]!;
        const sy = csrSy[p]!;
        const area = csrLen[p]!;
        const uJ = UX[j]!;
        const vJ = UY[j]!;
        const cJ = C[j]!;
        const vn = uJ * sx + vJ * sy;
        const lamIJ = Math.abs(vn) + cJ * area;
        const df0 = d1 * sx + d2 * sy;
        const rhoDvn = df0 - vn * d0;
        const dp = gm1 * (d3 - uJ * d1 - vJ * d2 + 0.5 * (uJ * uJ + vJ * vJ) * d0);
        s0 -= 0.5 * (df0 - lamIJ * d0);
        s1 -= 0.5 * (vn * d1 + uJ * rhoDvn + dp * sx - lamIJ * d1);
        s2 -= 0.5 * (vn * d2 + vJ * rhoDvn + dp * sy - lamIJ * d2);
        s3 -= 0.5 * (vn * (d3 + dp) + H[j]! * rhoDvn - lamIJ * d3);
      }
      const invD = 1.0 / Math.max(LAM[i]! * diagFactor, 1e-12);
      D0[i] = s0 * invD;
      D1[i] = s1 * invD;
      D2[i] = s2 * invD;
      D3[i] = s3 * invD;
    }

    // LU-SGS Backward sweep
    for (let i = npoin - 1; i >= 0; i--) {
      let s0 = 0.0;
      let s1 = 0.0;
      let s2 = 0.0;
      let s3 = 0.0;
      const rMid = csrMid[i]!;
      const rEnd = csrRow[i + 1]!;
      for (let p = rMid; p < rEnd; p++) {
        const j = csrNbr[p]!;
        const d0 = D0[j]!;
        const d1 = D1[j]!;
        const d2 = D2[j]!;
        const d3 = D3[j]!;
        const sx = csrSx[p]!;
        const sy = csrSy[p]!;
        const area = csrLen[p]!;
        const uJ = UX[j]!;
        const vJ = UY[j]!;
        const cJ = C[j]!;
        const vn = uJ * sx + vJ * sy;
        const lamIJ = Math.abs(vn) + cJ * area;
        const df0 = d1 * sx + d2 * sy;
        const rhoDvn = df0 - vn * d0;
        const dp = gm1 * (d3 - uJ * d1 - vJ * d2 + 0.5 * (uJ * uJ + vJ * vJ) * d0);
        s0 += 0.5 * (df0 - lamIJ * d0);
        s1 += 0.5 * (vn * d1 + uJ * rhoDvn + dp * sx - lamIJ * d1);
        s2 += 0.5 * (vn * d2 + vJ * rhoDvn + dp * sy - lamIJ * d2);
        s3 += 0.5 * (vn * (d3 + dp) + H[j]! * rhoDvn - lamIJ * d3);
      }
      const invD = 1.0 / Math.max(LAM[i]! * diagFactor, 1e-12);
      D0[i]! -= s0 * invD;
      D1[i]! -= s1 * invD;
      D2[i]! -= s2 * invD;
      D3[i]! -= s3 * invD;
    }

    if (useWasmKernels) {
      for (let i = 0; i < npoin; i++) {
        const b = 4 * i;
        dInterleaved![b] = D0[i]!;
        dInterleaved![b + 1] = D1[i]!;
        dInterleaved![b + 2] = D2[i]!;
        dInterleaved![b + 3] = D3[i]!;
      }
      euler2dRkStageUpdateWasm(uInterleaved!, dInterleaved!, npoin, -1.0, 1.0, undefined, undefined, uNextInterleaved!);
      for (let i = 0; i < npoin; i++) {
        const b = 4 * i;
        const rNew = U0[i]! + D0[i]!;
        const eNew = U3[i]! + D3[i]!;
        U0[i] = Number.isFinite(rNew) ? Math.max(uNextInterleaved![b]!, 1e-4) : rhoInf;
        U1[i] = Number.isFinite(U1[i]! + D1[i]!) ? uNextInterleaved![b + 1]! : rhoInf * uxInf;
        U2[i] = Number.isFinite(U2[i]! + D2[i]!) ? uNextInterleaved![b + 2]! : rhoInf * uyInf;
        U3[i] = Number.isFinite(eNew) ? Math.max(uNextInterleaved![b + 3]!, 1e-4) : rhoEInf;
      }
    } else {
      for (let i = 0; i < npoin; i++) {
        const rNew = U0[i]! + D0[i]!;
        const eNew = U3[i]! + D3[i]!;
        U0[i] = Number.isFinite(rNew) ? Math.max(rNew, 1e-4) : rhoInf;
        U1[i] = Number.isFinite(U1[i]! + D1[i]!) ? U1[i]! + D1[i]! : rhoInf * uxInf;
        U2[i] = Number.isFinite(U2[i]! + D2[i]!) ? U2[i]! + D2[i]! : rhoInf * uyInf;
        U3[i] = Number.isFinite(eNew) ? Math.max(eNew, 1e-4) : rhoEInf;
      }
    }

    if (subsonicFarfield) {
      const f = integrateWallForces();
      if (Number.isFinite(f.cl)) {
        currentCl = 0.8 * currentCl + 0.2 * f.cl;
      }
    }
  }

  if (!converged && finalLogResidual <= -3.0) {
    converged = true;
  }

  // Final force integration & dimensional surface/field quantities
  const forces = integrateWallForces();
  const pScale = opts.freestreamPressure / pInf;
  let maxMachNumber = mach;
  let minPressurePa = Infinity;
  let maxPressurePa = -Infinity;

  for (let i = 0; i < npoin; i++) {
    const r = Math.max(U0[i]!, 1e-6);
    const u = U1[i]! / r;
    const v = U2[i]! / r;
    const p = Math.max(gm1 * (U3[i]! - 0.5 * r * (u * u + v * v)), 1e-6);
    const c = Math.sqrt((gamma * p) / r);
    const mLoc = Math.hypot(u, v) / c;
    const pDim = p * pScale;
    if (mLoc > maxMachNumber) maxMachNumber = mLoc;
    if (pDim < minPressurePa) minPressurePa = pDim;
    if (pDim > maxPressurePa) maxPressurePa = pDim;
  }

  const nWall = wallB.nodes.length;
  const wallCp = new Float64Array(nWall);
  const wallMach = new Float64Array(nWall);
  const wallPressurePa = new Float64Array(nWall);
  for (let k = 0; k < nWall; k++) {
    const i = wallB.nodes[k]!;
    const r = Math.max(U0[i]!, 1e-6);
    const u = U1[i]! / r;
    const v = U2[i]! / r;
    const p = Math.max(gm1 * (U3[i]! - 0.5 * r * (u * u + v * v)), 1e-6);
    const c = Math.sqrt((gamma * p) / r);
    wallCp[k] = (p - pInf) / qInf;
    wallMach[k] = Math.hypot(u, v) / c;
    wallPressurePa[k] = p * pScale;
  }

  const pressureDropPa = Number.isFinite(minPressurePa) ? Math.max(0.0, opts.freestreamPressure - minPressurePa) : 0.0;

  return {
    cl: forces.cl,
    cd: forces.cd,
    cmz: forces.cmz,
    maxMachNumber,
    minPressurePa: Number.isFinite(minPressurePa) ? minPressurePa : opts.freestreamPressure,
    maxPressurePa: Number.isFinite(maxPressurePa) ? maxPressurePa : opts.freestreamPressure,
    pressureDropPa,
    residualHistory,
    finalLogResidual,
    converged,
    iterations,
    wallCp,
    wallMach,
    wallPressurePa,
  };
}
