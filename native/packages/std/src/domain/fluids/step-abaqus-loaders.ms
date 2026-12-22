// SPDX-License-Identifier: AGPL-3.0-or-later
// SurfacePatchClassifier, StepFaceTessellator, STEP Summary Bridge (reusing cad/step),
// and Abaqus INP Parser -> SoA FluidsTetMeshSoA.
import { stepParseSummary } from "../../cad/step";
import { abs, max, sqrt } from "../../core/math";
import { alloc, scratchAlloc, scratchMark, scratchReset } from "../../mem/arena";
import { String } from "../../text/string";
import {
  FluidsParsedF64,
  FluidsParsedI32,
  FluidsTetMeshSoA,
  PatchKind,
  PatchMode,
  fluidsIsDigit,
  fluidsParseF64Bytes,
  fluidsParseI32Bytes,
  fluidsSpanContainsUpper,
  fluidsSpanEqUpper,
  fluidsSpanStartsWithUpper,
  fluidsTetMeshNew,
  fluidsTrimSpanEnd,
  fluidsTrimSpanStart,
} from "./frac-ran-core";

// ============================================================================
// STEP Summary Bridge (reusing Wave 8C cad/step.ms)
// ============================================================================

export struct StepSummaryInfo {
  ok: bool;
  points: i32;
  faces: i32;
  solids: i32;
  minX: f64;
  maxX: f64;
}

@alloc(ManualScratch)
export function stepTessellatorSummarize(stepText: String): StepSummaryInfo {
  let pts: i32 = 0;
  let faces: i32 = 0;
  let solids: i32 = 0;
  let minX: f64 = 0.0;
  let maxX: f64 = 0.0;
  let rc: i32 = -1;
  let saved: usize = scratchMark();
  unsafe {
    let pPts: i32* = scratchAlloc(4) as i32*;
    let pFaces: i32* = scratchAlloc(4) as i32*;
    let pSolids: i32* = scratchAlloc(4) as i32*;
    let pMinX: f64* = scratchAlloc(8) as f64*;
    let pMaxX: f64* = scratchAlloc(8) as f64*;
    rc = stepParseSummary(stepText, pPts, pFaces, pSolids, pMinX, pMaxX);
    pts = pPts[0];
    faces = pFaces[0];
    solids = pSolids[0];
    minX = pMinX[0];
    maxX = pMaxX[0];
  }
  scratchReset(saved);
  return StepSummaryInfo {
    ok: rc == 0,
    points: pts,
    faces: faces,
    solids: solids,
    minX: minX,
    maxX: maxX,
  };
}

// ============================================================================
// SurfacePatchClassifier & StepFaceTessellator
// ============================================================================

export struct SurfacePatchResult {
  minX: f64;
  minY: f64;
  minZ: f64;
  maxX: f64;
  maxY: f64;
  maxZ: f64;
  dx: f64;
  dy: f64;
  dz: f64;
  triPatchKind: u8*;
  nodePatchMask: i32*;
  patchTriCounts: i32*;
}

export function patchClassifyKernel(
  numNodes: i32,
  nodeX: f64*,
  nodeY: f64*,
  nodeZ: f64*,
  numTris: i32,
  triConn: i32*,
  tolFractionIn: f64,
  mode: PatchMode,
  outTriPatchKind: u8*,
  outNodePatchMask: i32*,
  outPatchTriCounts9: i32*,
  outBox9: f64*
): void {
  unsafe {
    for (let k: i32 = 0; k < 9; k += 1) outPatchTriCounts9[k] = 0;
    for (let i: i32 = 0; i < numNodes; i += 1) outNodePatchMask[i] = 0;
    if (numNodes <= 0 || numTris <= 0) {
      for (let k: i32 = 0; k < 9; k += 1) outBox9[k] = 0.0;
      return;
    }

    let minX: f64 = 1.0e30;
    let minY: f64 = 1.0e30;
    let minZ: f64 = 1.0e30;
    let maxX: f64 = -1.0e30;
    let maxY: f64 = -1.0e30;
    let maxZ: f64 = -1.0e30;
    for (let i: i32 = 0; i < numNodes; i += 1) {
      let x: f64 = nodeX[i];
      let y: f64 = nodeY[i];
      let z: f64 = nodeZ[i];
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (z < minZ) minZ = z;
      if (z > maxZ) maxZ = z;
    }
    let dx: f64 = max(1.0e-6, maxX - minX);
    let dy: f64 = max(1.0e-6, maxY - minY);
    let dz: f64 = max(1.0e-6, maxZ - minZ);
    let tolFrac: f64 = tolFractionIn if tolFractionIn > 0.0 else 0.02;
    let tolX: f64 = dx * tolFrac;
    let tolY: f64 = dy * tolFrac;
    let tolZ: f64 = dz * tolFrac;

    let zMinKind: PatchKind = PatchKind.WallZMin if mode == PatchMode.Cfd else PatchKind.FixedSupport;
    let zMaxKind: PatchKind = PatchKind.WallZMax if mode == PatchMode.Cfd else PatchKind.LoadSurface;

    for (let t: i32 = 0; t < numTris; t += 1) {
      let n0: i32 = triConn[t * 3];
      let n1: i32 = triConn[t * 3 + 1];
      let n2: i32 = triConn[t * 3 + 2];
      let xm: f64 = (nodeX[n0] + nodeX[n1] + nodeX[n2]) / 3.0;
      let ym: f64 = (nodeY[n0] + nodeY[n1] + nodeY[n2]) / 3.0;
      let zm: f64 = (nodeZ[n0] + nodeZ[n1] + nodeZ[n2]) / 3.0;

      let pk: PatchKind = PatchKind.WallBody;
      if (abs(zm - minZ) <= tolZ) pk = zMinKind;
      else if (abs(zm - maxZ) <= tolZ) pk = zMaxKind;
      else if (abs(xm - minX) <= tolX) pk = PatchKind.Inlet;
      else if (abs(xm - maxX) <= tolX) pk = PatchKind.Outlet;
      else if (abs(ym - minY) <= tolY) pk = PatchKind.WallYMin;
      else if (abs(ym - maxY) <= tolY) pk = PatchKind.WallYMax;

      let code: i32 = pk as i32;
      outTriPatchKind[t] = code as u8;
      outPatchTriCounts9[code] = outPatchTriCounts9[code] + 1;
      let bit: i32 = 1 << code;
      outNodePatchMask[n0] = outNodePatchMask[n0] | bit;
      outNodePatchMask[n1] = outNodePatchMask[n1] | bit;
      outNodePatchMask[n2] = outNodePatchMask[n2] | bit;
    }

    outBox9[0] = minX; outBox9[1] = minY; outBox9[2] = minZ;
    outBox9[3] = maxX; outBox9[4] = maxY; outBox9[5] = maxZ;
    outBox9[6] = dx; outBox9[7] = dy; outBox9[8] = dz;
  }
}

@alloc(ManualScratch)
export function surfacePatchClassify(
  numNodes: i32,
  nodeX: f64*,
  nodeY: f64*,
  nodeZ: f64*,
  numTris: i32,
  triConn: i32*,
  tolFraction: f64,
  mode: PatchMode
): SurfacePatchResult {
  let nn: i32 = numNodes if numNodes > 0 else 1;
  let nt: i32 = numTris if numTris > 0 else 1;
  let triPatchKind: u8* = 0 as u8*;
  let nodePatchMask: i32* = 0 as i32*;
  let patchTriCounts: i32* = 0 as i32*;
  let minX: f64 = 0.0; let minY: f64 = 0.0; let minZ: f64 = 0.0;
  let maxX: f64 = 0.0; let maxY: f64 = 0.0; let maxZ: f64 = 0.0;
  let dx: f64 = 0.0; let dy: f64 = 0.0; let dz: f64 = 0.0;
  let saved: usize = scratchMark();
  unsafe {
    triPatchKind = alloc(nt as usize) as u8*;
    nodePatchMask = alloc((nn as usize) * 4) as i32*;
    patchTriCounts = alloc(36) as i32*;
    let outBox: f64* = scratchAlloc(72) as f64*;
    patchClassifyKernel(
      numNodes, nodeX, nodeY, nodeZ, numTris, triConn,
      tolFraction, mode, triPatchKind, nodePatchMask, patchTriCounts, outBox
    );
    minX = outBox[0]; minY = outBox[1]; minZ = outBox[2];
    maxX = outBox[3]; maxY = outBox[4]; maxZ = outBox[5];
    dx = outBox[6]; dy = outBox[7]; dz = outBox[8];
  }
  scratchReset(saved);
  return SurfacePatchResult {
    minX: minX, minY: minY, minZ: minZ,
    maxX: maxX, maxY: maxY, maxZ: maxZ,
    dx: dx, dy: dy, dz: dz,
    triPatchKind: triPatchKind,
    nodePatchMask: nodePatchMask,
    patchTriCounts: patchTriCounts,
  };
}

export function pointToTriangleDistSqKernel(
  px: f64, py: f64, pz: f64,
  ax: f64, ay: f64, az: f64,
  bx: f64, by: f64, bz: f64,
  cx: f64, cy: f64, cz: f64
): f64 {
  let abx: f64 = bx - ax; let aby: f64 = by - ay; let abz: f64 = bz - az;
  let acx: f64 = cx - ax; let acy: f64 = cy - ay; let acz: f64 = cz - az;
  let apx: f64 = px - ax; let apy: f64 = py - ay; let apz: f64 = pz - az;

  let d1: f64 = abx * apx + aby * apy + abz * apz;
  let d2: f64 = acx * apx + acy * apy + acz * apz;
  if (d1 <= 0.0 && d2 <= 0.0) return apx * apx + apy * apy + apz * apz;

  let bpx: f64 = px - bx; let bpy: f64 = py - by; let bpz: f64 = pz - bz;
  let d3: f64 = abx * bpx + aby * bpy + abz * bpz;
  let d4: f64 = acx * bpx + acy * bpy + acz * bpz;
  if (d3 >= 0.0 && d4 <= d3) return bpx * bpx + bpy * bpy + bpz * bpz;

  let vc: f64 = d1 * d4 - d3 * d2;
  if (vc <= 0.0 && d1 >= 0.0 && d3 <= 0.0) {
    let v: f64 = d1 / (d1 - d3);
    let qx: f64 = ax + v * abx - px;
    let qy: f64 = ay + v * aby - py;
    let qz: f64 = az + v * abz - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  let cpx: f64 = px - cx; let cpy: f64 = py - cy; let cpz: f64 = pz - cz;
  let d5: f64 = abx * cpx + aby * cpy + abz * cpz;
  let d6: f64 = acx * cpx + acy * cpy + acz * cpz;
  if (d6 >= 0.0 && d5 <= d6) return cpx * cpx + cpy * cpy + cpz * cpz;

  let vb: f64 = d5 * d2 - d1 * d6;
  if (vb <= 0.0 && d2 >= 0.0 && d6 <= 0.0) {
    let w: f64 = d2 / (d2 - d6);
    let qx: f64 = ax + w * acx - px;
    let qy: f64 = ay + w * acy - py;
    let qz: f64 = az + w * acz - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  let va: f64 = d3 * d6 - d5 * d4;
  if (va <= 0.0 && d4 - d3 >= 0.0 && d5 - d6 >= 0.0) {
    let w: f64 = (d4 - d3) / (d4 - d3 + (d5 - d6));
    let qx: f64 = bx + w * (cx - bx) - px;
    let qy: f64 = by + w * (cy - by) - py;
    let qz: f64 = bz + w * (cz - bz) - pz;
    return qx * qx + qy * qy + qz * qz;
  }

  let denom: f64 = 1.0 / (va + vb + vc);
  let v: f64 = vb * denom;
  let w: f64 = vc * denom;
  let qx: f64 = ax + abx * v + acx * w - px;
  let qy: f64 = ay + aby * v + acy * w - py;
  let qz: f64 = az + abz * v + acz * w - pz;
  return qx * qx + qy * qy + qz * qz;
}

export class StepFaceTessellator {
  maxPoints: i32;
  numPoints: i32;
  pointIds: i32*;
  px: f64*;
  py: f64*;
  pz: f64*;
  maxTris: i32;
  numTris: i32;
  triConn: i32*;
  triPatchIds: i32*;
}

export function stepFaceTessellatorNew(maxPoints: i32, maxTris: i32): StepFaceTessellator {
  let mp: i32 = maxPoints if maxPoints > 8 else 256;
  let mt: i32 = maxTris if maxTris > 8 else 256;
  let st: StepFaceTessellator = 0 as StepFaceTessellator;
  unsafe {
    st = alloc(sizeof(StepFaceTessellator)) as StepFaceTessellator;
    st.maxPoints = mp;
    st.numPoints = 0;
    st.pointIds = alloc((mp as usize) * 4) as i32*;
    st.px = alloc((mp as usize) * 8) as f64*;
    st.py = alloc((mp as usize) * 8) as f64*;
    st.pz = alloc((mp as usize) * 8) as f64*;
    st.maxTris = mt;
    st.numTris = 0;
    st.triConn = alloc(((mt * 3) as usize) * 4) as i32*;
    st.triPatchIds = alloc((mt as usize) * 4) as i32*;
  }
  return st;
}

export function stepAddPoint(st: StepFaceTessellator, stepId: i32, x: f64, y: f64, z: f64): i32 {
  if (st.numPoints >= st.maxPoints) return -1;
  let idx: i32 = st.numPoints;
  unsafe {
    st.pointIds[idx] = stepId;
    st.px[idx] = x;
    st.py[idx] = y;
    st.pz[idx] = z;
  }
  st.numPoints = idx + 1;
  return idx;
}

export function stepFindPointIndex(st: StepFaceTessellator, stepId: i32): i32 {
  unsafe {
    for (let i: i32 = 0; i < st.numPoints; i += 1) {
      if (st.pointIds[i] == stepId) return i;
    }
  }
  return -1;
}

export function stepParsePointsKernel(st: StepFaceTessellator, buf: u8*, len: i32): i32 {
  let added: i32 = 0;
  let kw: u8* = "CARTESIAN_POINT" as u8*;
  let kwLen: i32 = 15;
  let i: i32 = 0;
  unsafe {
    while (i < len) {
      if ((buf[i] as i32) == 35) {
        let idStart: i32 = i + 1;
        let j: i32 = idStart;
        while (j < len && fluidsIsDigit(buf[j] as i32)) j += 1;
        if (j > idStart) {
          let pId: FluidsParsedI32 = fluidsParseI32Bytes(buf, idStart, j);
          let stepId: i32 = pId.val;
          let semi: i32 = j;
          while (semi < len && (buf[semi] as i32) != 59) semi += 1;
          if (pId.ok && fluidsSpanContainsUpper(buf, j, semi, kw, kwLen)) {
            let p1: i32 = j;
            while (p1 < semi && (buf[p1] as i32) != 40) p1 += 1;
            let p2: i32 = p1 + 1;
            while (p2 < semi && (buf[p2] as i32) != 40) p2 += 1;
            let pEnd: i32 = p2 + 1;
            while (pEnd < semi && (buf[pEnd] as i32) != 41) pEnd += 1;
            if (p2 < semi && pEnd < semi) {
              let c1: i32 = p2 + 1;
              while (c1 < pEnd && (buf[c1] as i32) != 44) c1 += 1;
              let c2: i32 = c1 + 1;
              while (c2 < pEnd && (buf[c2] as i32) != 44) c2 += 1;
              if (c1 < pEnd && c2 < pEnd) {
                let px: FluidsParsedF64 = fluidsParseF64Bytes(buf, p2 + 1, c1);
                let py: FluidsParsedF64 = fluidsParseF64Bytes(buf, c1 + 1, c2);
                let pz: FluidsParsedF64 = fluidsParseF64Bytes(buf, c2 + 1, pEnd);
                if (px.ok && py.ok && pz.ok && st.numPoints < st.maxPoints) {
                  let idx: i32 = st.numPoints;
                  st.pointIds[idx] = stepId;
                  st.px[idx] = px.val;
                  st.py[idx] = py.val;
                  st.pz[idx] = pz.val;
                  st.numPoints = idx + 1;
                  added += 1;
                }
              }
            }
          }
          i = semi + 1;
          continue;
        }
      }
      i += 1;
    }
  }
  return added;
}

function cross2DF64(ax: f64, ay: f64, bx: f64, by: f64, cx: f64, cy: f64): f64 {
  return (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
}

export function stepEarClipPlanarKernel(
  st: StepFaceTessellator,
  loopVerts: i32*,
  loopLen: i32,
  patchId: i32,
  uv2n: f64*,
  activeIdx: i32*
): i32 {
  if (loopLen < 3) return 0;
  let nx: f64 = 0.0;
  let ny: f64 = 0.0;
  let nz: f64 = 0.0;
  let added: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < loopLen; i += 1) {
      let i0: i32 = loopVerts[i];
      let i1: i32 = loopVerts[(i + 1) % loopLen];
      let x0: f64 = st.px[i0]; let y0: f64 = st.py[i0]; let z0: f64 = st.pz[i0];
      let x1: f64 = st.px[i1]; let y1: f64 = st.py[i1]; let z1: f64 = st.pz[i1];
      nx += (y0 - y1) * (z0 + z1);
      ny += (z0 - z1) * (x0 + x1);
      nz += (x0 - x1) * (y0 + y1);
    }
    let nLen: f64 = sqrt(nx * nx + ny * ny + nz * nz);
    if (nLen < 1.0e-15) return 0;
    nx /= nLen; ny /= nLen; nz /= nLen;

    let ux: f64 = 1.0; let uy: f64 = 0.0; let uz: f64 = 0.0;
    if (abs(nx) > 0.9) { ux = 0.0; uy = 1.0; uz = 0.0; }
    let d: f64 = ux * nx + uy * ny + uz * nz;
    ux -= d * nx; uy -= d * ny; uz -= d * nz;
    let uLen: f64 = max(1.0e-12, sqrt(ux * ux + uy * uy + uz * uz));
    ux /= uLen; uy /= uLen; uz /= uLen;
    let vx: f64 = ny * uz - nz * uy;
    let vy: f64 = nz * ux - nx * uz;
    let vz: f64 = nx * uy - ny * ux;

    let area2: f64 = 0.0;
    for (let i: i32 = 0; i < loopLen; i += 1) {
      let vi: i32 = loopVerts[i];
      uv2n[i * 2] = st.px[vi] * ux + st.py[vi] * uy + st.pz[vi] * uz;
      uv2n[i * 2 + 1] = st.px[vi] * vx + st.py[vi] * vy + st.pz[vi] * vz;
      activeIdx[i] = i;
    }
    for (let i: i32 = 0; i < loopLen; i += 1) {
      let j: i32 = (i + 1) % loopLen;
      area2 += uv2n[i * 2] * uv2n[j * 2 + 1] - uv2n[j * 2] * uv2n[i * 2 + 1];
    }
    if (area2 < 0.0) {
      for (let i: i32 = 0; i < loopLen / 2; i += 1) {
        let j: i32 = loopLen - 1 - i;
        let tmp: i32 = activeIdx[i];
        activeIdx[i] = activeIdx[j];
        activeIdx[j] = tmp;
      }
    }

    let rem: i32 = loopLen;
    let guard: i32 = loopLen * 4;
    while (rem > 3 && guard > 0) {
      guard -= 1;
      let foundEar: bool = false;
      for (let i: i32 = 0; i < rem; i += 1) {
        let ip: i32 = activeIdx[(i + rem - 1) % rem];
        let ic: i32 = activeIdx[i];
        let inx: i32 = activeIdx[(i + 1) % rem];
        let ax: f64 = uv2n[ip * 2]; let ay: f64 = uv2n[ip * 2 + 1];
        let bx: f64 = uv2n[ic * 2]; let by: f64 = uv2n[ic * 2 + 1];
        let cx: f64 = uv2n[inx * 2]; let cy: f64 = uv2n[inx * 2 + 1];
        if (cross2DF64(ax, ay, bx, by, cx, cy) <= 1.0e-9) continue;

        let inside: bool = false;
        for (let k: i32 = 0; k < rem; k += 1) {
          let ik: i32 = activeIdx[k];
          if (ik == ip || ik == ic || ik == inx) continue;
          let px: f64 = uv2n[ik * 2]; let py: f64 = uv2n[ik * 2 + 1];
          let c1: f64 = cross2DF64(ax, ay, bx, by, px, py);
          let c2: f64 = cross2DF64(bx, by, cx, cy, px, py);
          let c3: f64 = cross2DF64(cx, cy, ax, ay, px, py);
          if (c1 >= -1.0e-9 && c2 >= -1.0e-9 && c3 >= -1.0e-9) {
            inside = true;
            break;
          }
        }
        if (!inside) {
          if (st.numTris < st.maxTris) {
            let tIdx: i32 = st.numTris;
            st.triConn[tIdx * 3] = loopVerts[ip];
            st.triConn[tIdx * 3 + 1] = loopVerts[ic];
            st.triConn[tIdx * 3 + 2] = loopVerts[inx];
            st.triPatchIds[tIdx] = patchId;
            st.numTris = tIdx + 1;
            added += 1;
          }
          for (let m: i32 = i; m < rem - 1; m += 1) activeIdx[m] = activeIdx[m + 1];
          rem -= 1;
          foundEar = true;
          break;
        }
      }
      if (!foundEar) {
        if (st.numTris < st.maxTris) {
          let tIdx: i32 = st.numTris;
          st.triConn[tIdx * 3] = loopVerts[activeIdx[0]];
          st.triConn[tIdx * 3 + 1] = loopVerts[activeIdx[1]];
          st.triConn[tIdx * 3 + 2] = loopVerts[activeIdx[2]];
          st.triPatchIds[tIdx] = patchId;
          st.numTris = tIdx + 1;
          added += 1;
        }
        for (let m: i32 = 1; m < rem - 1; m += 1) activeIdx[m] = activeIdx[m + 1];
        rem -= 1;
      }
    }
    if (rem == 3 && st.numTris < st.maxTris) {
      let tIdx: i32 = st.numTris;
      st.triConn[tIdx * 3] = loopVerts[activeIdx[0]];
      st.triConn[tIdx * 3 + 1] = loopVerts[activeIdx[1]];
      st.triConn[tIdx * 3 + 2] = loopVerts[activeIdx[2]];
      st.triPatchIds[tIdx] = patchId;
      st.numTris = tIdx + 1;
      added += 1;
    }
  }
  return added;
}

@alloc(ManualScratch)
export function stepTessellatePlanarLoop(
  st: StepFaceTessellator,
  loopVerts: i32*,
  loopLen: i32,
  patchId: i32
): i32 {
  if (loopLen < 3) return 0;
  let added: i32 = 0;
  let saved: usize = scratchMark();
  unsafe {
    let uv: f64* = scratchAlloc(((loopLen * 2) as usize) * 8) as f64*;
    let activeIdx: i32* = scratchAlloc((loopLen as usize) * 4) as i32*;
    added = stepEarClipPlanarKernel(st, loopVerts, loopLen, patchId, uv, activeIdx);
  }
  scratchReset(saved);
  return added;
}

export function stepBridgeChainsKernel(
  st: StepFaceTessellator,
  chainA: i32*,
  lenA: i32,
  chainB: i32*,
  lenB: i32,
  patchId: i32
): i32 {
  if (lenA < 2 || lenB < 2) return 0;
  let added: i32 = 0;
  unsafe {
    let a0: i32 = chainA[0]; let a1: i32 = chainA[lenA - 1];
    let b0: i32 = chainB[0]; let b1: i32 = chainB[lenB - 1];
    let dDirect: f64 = sqrt(
      (st.px[a0] - st.px[b0]) * (st.px[a0] - st.px[b0]) +
      (st.py[a0] - st.py[b0]) * (st.py[a0] - st.py[b0]) +
      (st.pz[a0] - st.pz[b0]) * (st.pz[a0] - st.pz[b0])
    ) + sqrt(
      (st.px[a1] - st.px[b1]) * (st.px[a1] - st.px[b1]) +
      (st.py[a1] - st.py[b1]) * (st.py[a1] - st.py[b1]) +
      (st.pz[a1] - st.pz[b1]) * (st.pz[a1] - st.pz[b1])
    );
    let dRev: f64 = sqrt(
      (st.px[a0] - st.px[b1]) * (st.px[a0] - st.px[b1]) +
      (st.py[a0] - st.py[b1]) * (st.py[a0] - st.py[b1]) +
      (st.pz[a0] - st.pz[b1]) * (st.pz[a0] - st.pz[b1])
    ) + sqrt(
      (st.px[a1] - st.px[b0]) * (st.px[a1] - st.px[b0]) +
      (st.py[a1] - st.py[b0]) * (st.py[a1] - st.py[b0]) +
      (st.pz[a1] - st.pz[b0]) * (st.pz[a1] - st.pz[b0])
    );
    let revB: bool = dRev < dDirect;
    let nSeg: i32 = (lenA if lenA < lenB else lenB) - 1;
    for (let i: i32 = 0; i < nSeg; i += 1) {
      let va0: i32 = chainA[i];
      let va1: i32 = chainA[i + 1];
      let vb0: i32 = chainB[lenB - 1 - i] if revB else chainB[i];
      let vb1: i32 = chainB[lenB - 2 - i] if revB else chainB[i + 1];
      if (st.numTris + 2 <= st.maxTris) {
        let t0: i32 = st.numTris;
        st.triConn[t0 * 3] = va0;
        st.triConn[t0 * 3 + 1] = va1;
        st.triConn[t0 * 3 + 2] = vb1;
        st.triPatchIds[t0] = patchId;
        let t1: i32 = t0 + 1;
        st.triConn[t1 * 3] = va0;
        st.triConn[t1 * 3 + 1] = vb1;
        st.triConn[t1 * 3 + 2] = vb0;
        st.triPatchIds[t1] = patchId;
        st.numTris = t1 + 1;
        added += 2;
      }
    }
  }
  return added;
}

// ============================================================================
// Abaqus INP Parser
// ============================================================================

export class InpParsedMesh {
  mesh: FluidsTetMeshSoA;
  nodeIds: i32*;
  elemIds: i32*;
  numBcEntries: i32;
  bcNodeIdx: i32*;
  bcDofStart: i32*;
  bcDofEnd: i32*;
  bcValue: f64*;
  fixedDofMask: u8*;
  numCloadEntries: i32;
  cloadNodeIdx: i32*;
  cloadDof: i32*;
  cloadMag: f64*;
  nodalLoadX: f64*;
  nodalLoadY: f64*;
  nodalLoadZ: f64*;
  youngsModulus: f64;
  poissonsRatio: f64;
  density: f64;
  unsupportedCount: i32;
}

function inpFindNodeIdx(nodeIds: i32*, numNodes: i32, rawId: i32): i32 {
  unsafe {
    if (rawId >= 1 && rawId <= numNodes && nodeIds[rawId - 1] == rawId) return rawId - 1;
    for (let i: i32 = 0; i < numNodes; i += 1) {
      if (nodeIds[i] == rawId) return i;
    }
  }
  return -1;
}

function inpOrientTet(mesh: FluidsTetMeshSoA, elemIdx: i32, n0: i32, n1: i32, n2: i32, n3: i32): void {
  unsafe {
    let x0: f64 = mesh.x[n0]; let y0: f64 = mesh.y[n0]; let z0: f64 = mesh.z[n0];
    let v1x: f64 = mesh.x[n1] - x0; let v1y: f64 = mesh.y[n1] - y0; let v1z: f64 = mesh.z[n1] - z0;
    let v2x: f64 = mesh.x[n2] - x0; let v2y: f64 = mesh.y[n2] - y0; let v2z: f64 = mesh.z[n2] - z0;
    let v3x: f64 = mesh.x[n3] - x0; let v3y: f64 = mesh.y[n3] - y0; let v3z: f64 = mesh.z[n3] - z0;
    let det: f64 = v1x * (v2y * v3z - v2z * v3y) - v1y * (v2x * v3z - v2z * v3x) + v1z * (v2x * v3y - v2y * v3x);
    let b: i32 = elemIdx * 4;
    mesh.conn[b] = n0;
    mesh.conn[b + 1] = n1;
    if (det >= 0.0) {
      mesh.conn[b + 2] = n2;
      mesh.conn[b + 3] = n3;
    } else {
      mesh.conn[b + 2] = n3;
      mesh.conn[b + 3] = n2;
    }
  }
}

export function inpParseKernel(
  buf: u8*,
  len: i32,
  res: InpParsedMesh,
  maxNodes: i32,
  maxElems: i32,
  maxBcs: i32,
  maxCloads: i32,
  tokStarts: i32*,
  tokEnds: i32*,
  hexNodes: i32*
): void {
  let section: i32 = 0;
  let elemIsHex: bool = false;
  let mesh: FluidsTetMeshSoA = res.mesh;

  let kwNode: u8* = "NODE" as u8*;
  let kwElement: u8* = "ELEMENT" as u8*;
  let kwBoundary: u8* = "BOUNDARY" as u8*;
  let kwCload: u8* = "CLOAD" as u8*;
  let kwElastic: u8* = "ELASTIC" as u8*;
  let kwDensity: u8* = "DENSITY" as u8*;
  let kwPlastic: u8* = "PLASTIC" as u8*;
  let kwContact: u8* = "CONTACT" as u8*;
  let kwC3D8: u8* = "C3D8" as u8*;

  let pos: i32 = 0;
  unsafe {
    while (pos < len) {
      let lineEnd: i32 = pos;
      while (lineEnd < len && (buf[lineEnd] as i32) != 10 && (buf[lineEnd] as i32) != 13) lineEnd += 1;
      let s: i32 = fluidsTrimSpanStart(buf, pos, lineEnd);
      let e: i32 = fluidsTrimSpanEnd(buf, s, lineEnd);

      if (e > s && !(e - s >= 2 && (buf[s] as i32) == 42 && (buf[s + 1] as i32) == 42)) {
        if ((buf[s] as i32) == 42) {
          let comma: i32 = s + 1;
          while (comma < e && (buf[comma] as i32) != 44) comma += 1;
          if (fluidsSpanEqUpper(buf, s + 1, comma, kwNode, 4)) section = 1;
          else if (fluidsSpanEqUpper(buf, s + 1, comma, kwElement, 7)) {
            section = 2;
            elemIsHex = fluidsSpanContainsUpper(buf, comma, e, kwC3D8, 4);
          } else if (fluidsSpanEqUpper(buf, s + 1, comma, kwBoundary, 8)) section = 3;
          else if (fluidsSpanEqUpper(buf, s + 1, comma, kwCload, 5)) section = 4;
          else if (fluidsSpanEqUpper(buf, s + 1, comma, kwElastic, 7)) section = 5;
          else if (fluidsSpanEqUpper(buf, s + 1, comma, kwDensity, 7)) section = 6;
          else {
            if (fluidsSpanEqUpper(buf, s + 1, comma, kwPlastic, 7) || fluidsSpanStartsWithUpper(buf, s + 1, comma, kwContact, 7)) {
              res.unsupportedCount = res.unsupportedCount + 1;
            }
            section = 0;
          }
        } else if (section != 0) {
          let nTok: i32 = 0;
          let t0: i32 = s;
          for (let k: i32 = s; k <= e; k += 1) {
            if (k == e || (buf[k] as i32) == 44) {
              if (nTok < 32) {
                tokStarts[nTok] = fluidsTrimSpanStart(buf, t0, k);
                tokEnds[nTok] = fluidsTrimSpanEnd(buf, tokStarts[nTok], k);
                nTok += 1;
              }
              t0 = k + 1;
            }
          }
          if (section == 1 && nTok >= 4 && mesh.numNodes < maxNodes) {
            let pNid: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[0], tokEnds[0]);
            if (pNid.ok) {
              let px: FluidsParsedF64 = fluidsParseF64Bytes(buf, tokStarts[1], tokEnds[1]);
              let py: FluidsParsedF64 = fluidsParseF64Bytes(buf, tokStarts[2], tokEnds[2]);
              let pz: FluidsParsedF64 = fluidsParseF64Bytes(buf, tokStarts[3], tokEnds[3]);
              let idx: i32 = mesh.numNodes;
              res.nodeIds[idx] = pNid.val;
              mesh.x[idx] = px.val;
              mesh.y[idx] = py.val;
              mesh.z[idx] = pz.val;
              mesh.numNodes = idx + 1;
            }
          } else if (section == 2 && nTok >= 5) {
            let pEid: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[0], tokEnds[0]);
            if (pEid.ok) {
              let eid: i32 = pEid.val;
              if (elemIsHex && nTok >= 9) {
                let valid: bool = true;
                for (let k: i32 = 0; k < 8; k += 1) {
                  let pRawN: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[k + 1], tokEnds[k + 1]);
                  let ni: i32 = inpFindNodeIdx(res.nodeIds, mesh.numNodes, pRawN.val) if pRawN.ok else -1;
                  if (ni < 0) {
                    valid = false;
                    break;
                  }
                  hexNodes[k] = ni;
                }
                if (valid && mesh.numElems + 6 <= maxElems) {
                  let v0: i32 = hexNodes[0]; let v1: i32 = hexNodes[1];
                  let v2: i32 = hexNodes[2]; let v3: i32 = hexNodes[3];
                  let v4: i32 = hexNodes[4]; let v5: i32 = hexNodes[5];
                  let v6: i32 = hexNodes[6]; let v7: i32 = hexNodes[7];
                  let eb: i32 = mesh.numElems;
                  for (let sIdx: i32 = 0; sIdx < 6; sIdx += 1) res.elemIds[eb + sIdx] = eid;
                  inpOrientTet(mesh, eb + 0, v0, v1, v2, v6);
                  inpOrientTet(mesh, eb + 1, v0, v2, v3, v6);
                  inpOrientTet(mesh, eb + 2, v0, v3, v7, v6);
                  inpOrientTet(mesh, eb + 3, v0, v7, v4, v6);
                  inpOrientTet(mesh, eb + 4, v0, v4, v5, v6);
                  inpOrientTet(mesh, eb + 5, v0, v5, v1, v6);
                  mesh.numElems = eb + 6;
                }
              } else if (mesh.numElems < maxElems) {
                let pn0: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[1], tokEnds[1]);
                let pn1: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[2], tokEnds[2]);
                let pn2: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[3], tokEnds[3]);
                let pn3: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[4], tokEnds[4]);
                let n0: i32 = inpFindNodeIdx(res.nodeIds, mesh.numNodes, pn0.val) if pn0.ok else -1;
                let n1: i32 = inpFindNodeIdx(res.nodeIds, mesh.numNodes, pn1.val) if pn1.ok else -1;
                let n2: i32 = inpFindNodeIdx(res.nodeIds, mesh.numNodes, pn2.val) if pn2.ok else -1;
                let n3: i32 = inpFindNodeIdx(res.nodeIds, mesh.numNodes, pn3.val) if pn3.ok else -1;
                if (n0 >= 0 && n1 >= 0 && n2 >= 0 && n3 >= 0) {
                  let ei: i32 = mesh.numElems;
                  res.elemIds[ei] = eid;
                  inpOrientTet(mesh, ei, n0, n1, n2, n3);
                  mesh.numElems = ei + 1;
                }
              }
            }
          } else if (section == 3 && nTok >= 2 && res.numBcEntries < maxBcs) {
            let pRawN: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[0], tokEnds[0]);
            let ni: i32 = inpFindNodeIdx(res.nodeIds, mesh.numNodes, pRawN.val) if pRawN.ok else -1;
            let pd1: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[1], tokEnds[1]);
            if (ni >= 0 && pd1.ok) {
              let d1: i32 = pd1.val;
              let d2: i32 = d1;
              if (nTok >= 3) {
                let pd2: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[2], tokEnds[2]);
                if (pd2.ok) d2 = pd2.val;
              }
              let val: f64 = 0.0;
              if (nTok >= 4) {
                let pv: FluidsParsedF64 = fluidsParseF64Bytes(buf, tokStarts[3], tokEnds[3]);
                if (pv.ok) val = pv.val;
              }
              let bi: i32 = res.numBcEntries;
              res.bcNodeIdx[bi] = ni;
              res.bcDofStart[bi] = d1;
              res.bcDofEnd[bi] = d2;
              res.bcValue[bi] = val;
              res.numBcEntries = bi + 1;
              if (val == 0.0) {
                for (let d: i32 = d1; d <= d2; d += 1) {
                  if (d >= 1 && d <= 3) res.fixedDofMask[ni * 3 + (d - 1)] = 1 as u8;
                }
              }
            }
          } else if (section == 4 && nTok >= 3 && res.numCloadEntries < maxCloads) {
            let pRawN: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[0], tokEnds[0]);
            let ni: i32 = inpFindNodeIdx(res.nodeIds, mesh.numNodes, pRawN.val) if pRawN.ok else -1;
            let pdof: FluidsParsedI32 = fluidsParseI32Bytes(buf, tokStarts[1], tokEnds[1]);
            let pmag: FluidsParsedF64 = fluidsParseF64Bytes(buf, tokStarts[2], tokEnds[2]);
            if (ni >= 0 && pdof.ok && pmag.ok) {
              let dof: i32 = pdof.val;
              let mag: f64 = pmag.val;
              let ci: i32 = res.numCloadEntries;
              res.cloadNodeIdx[ci] = ni;
              res.cloadDof[ci] = dof;
              res.cloadMag[ci] = mag;
              res.numCloadEntries = ci + 1;
              if (dof == 1) res.nodalLoadX[ni] = res.nodalLoadX[ni] + mag;
              else if (dof == 2) res.nodalLoadY[ni] = res.nodalLoadY[ni] + mag;
              else if (dof == 3) res.nodalLoadZ[ni] = res.nodalLoadZ[ni] + mag;
            }
          } else if (section == 5 && nTok >= 2) {
            let pe: FluidsParsedF64 = fluidsParseF64Bytes(buf, tokStarts[0], tokEnds[0]);
            if (pe.ok) res.youngsModulus = pe.val;
            let pnu: FluidsParsedF64 = fluidsParseF64Bytes(buf, tokStarts[1], tokEnds[1]);
            if (pnu.ok) res.poissonsRatio = pnu.val;
          } else if (section == 6 && nTok >= 1) {
            let prho: FluidsParsedF64 = fluidsParseF64Bytes(buf, tokStarts[0], tokEnds[0]);
            if (prho.ok) res.density = prho.val;
          }
        }
      }

      pos = lineEnd + 1;
      if (pos < len && (buf[lineEnd] as i32) == 13 && (buf[pos] as i32) == 10) pos += 1;
    }
  }
}

@alloc(ManualScratch)
export function abaqusInpParse(
  buf: u8*,
  len: i32,
  maxNodes: i32,
  maxElems: i32,
  maxBcs: i32,
  maxCloads: i32
): InpParsedMesh {
  let mn: i32 = maxNodes if maxNodes > 4 else 256;
  let me: i32 = maxElems if maxElems > 4 else 512;
  let mb: i32 = maxBcs if maxBcs > 4 else 256;
  let ml: i32 = maxCloads if maxCloads > 4 else 256;

  let res: InpParsedMesh = 0 as InpParsedMesh;
  let saved: usize = scratchMark();
  unsafe {
    res = alloc(sizeof(InpParsedMesh)) as InpParsedMesh;
    let mesh: FluidsTetMeshSoA = fluidsTetMeshNew(mn, me, 4);
    mesh.numNodes = 0;
    mesh.numElems = 0;

    res.mesh = mesh;
    res.nodeIds = alloc((mn as usize) * 4) as i32*;
    res.elemIds = alloc((me as usize) * 4) as i32*;
    res.numBcEntries = 0;
    res.bcNodeIdx = alloc((mb as usize) * 4) as i32*;
    res.bcDofStart = alloc((mb as usize) * 4) as i32*;
    res.bcDofEnd = alloc((mb as usize) * 4) as i32*;
    res.bcValue = alloc((mb as usize) * 8) as f64*;
    res.fixedDofMask = alloc(((mn * 3) as usize)) as u8*;
    res.numCloadEntries = 0;
    res.cloadNodeIdx = alloc((ml as usize) * 4) as i32*;
    res.cloadDof = alloc((ml as usize) * 4) as i32*;
    res.cloadMag = alloc((ml as usize) * 8) as f64*;
    res.nodalLoadX = alloc((mn as usize) * 8) as f64*;
    res.nodalLoadY = alloc((mn as usize) * 8) as f64*;
    res.nodalLoadZ = alloc((mn as usize) * 8) as f64*;
    res.youngsModulus = 70.0e9;
    res.poissonsRatio = 0.33;
    res.density = 2700.0;
    res.unsupportedCount = 0;

    for (let i: i32 = 0; i < mn * 3; i += 1) res.fixedDofMask[i] = 0 as u8;
    for (let i: i32 = 0; i < mn; i += 1) {
      res.nodalLoadX[i] = 0.0;
      res.nodalLoadY[i] = 0.0;
      res.nodalLoadZ[i] = 0.0;
    }

    let tokStarts: i32* = scratchAlloc(128) as i32*;
    let tokEnds: i32* = scratchAlloc(128) as i32*;
    let hexNodes: i32* = scratchAlloc(64) as i32*;
    inpParseKernel(buf, len, res, mn, me, mb, ml, tokStarts, tokEnds, hexNodes);
  }
  scratchReset(saved);
  return res;
}
