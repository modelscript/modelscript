// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end verification tests for CAD (`@modelscript/std/cad/index`) and Diagram (`@modelscript/std/diagram/index`).
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { abs, sqrt } from "@modelscript/std/core/math";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  BvhTree,
  GcsKind,
  GcsSystem,
  MateKind,
  SdfOp,
  SdfTape,
  TriMesh,
  assemblyMatesSolve,
  bvhAddBox,
  bvhBuild,
  bvhMinClearance,
  bvhNew,
  bvhQueryAabb,
  bvhRayHit,
  gcsAddConstraint,
  gcsAddPoint,
  gcsGetX,
  gcsGetY,
  gcsNew,
  gcsSolve,
  meshExportObj,
  meshExportStlBinary,
  sdfEval,
  sdfExtractMesh,
  sdfGrad,
  sdfPushBool,
  sdfPushBox,
  sdfPushCone,
  sdfPushCylinder,
  sdfPushSphere,
  sdfPushTorus,
  sdfPushTransform,
  sdfTapeNew,
  stepExportBoxSolid,
  stepExportMesh,
  stepParseSummary,
} from "@modelscript/std/cad/index";
import {
  DiagEdgeKind,
  DiagNodeKind,
  DiagramScene,
  diagAddEdge,
  diagAddNode,
  diagInvertHexColor,
  diagLayoutForce,
  diagLayoutSugiyama,
  diagNew,
  diagPushWaypoint,
  diagRenderSvg,
  diagRouteOrthogonal,
} from "@modelscript/std/diagram/index";

function cdContainsStr(hay: String, needle: String): bool {
  let nLen: isize = needle.len;
  let hLen: isize = hay.len;
  if (nLen <= 0) return true;
  if (hLen < nLen) return false;
  let lim: isize = hLen - nLen;
  unsafe {
    for (let i: isize = 0; i <= lim; i += 1) {
      let ok: bool = true;
      for (let j: isize = 0; j < nLen; j += 1) {
        if (hay.data[i + j] != needle.data[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
  }
  return false;
}

function cdStrEq(a: String, b: String): bool {
  if (a.len != b.len) return false;
  unsafe {
    for (let i: isize = 0; i < a.len; i += 1) {
      if (a.data[i] != b.data[i]) return false;
    }
  }
  return true;
}

export function test_bvh_build_query_ray_clearance(): i32 {
  arenaInit(32);

  // Small initial capacity (2) to exercise automatic growth
  let bvh: BvhTree = bvhNew(2);
  if ((bvh as usize) == 0) return 1;

  bvhAddBox(bvh, 10, 0.0, 0.0, 0.0, 1.0, 1.0, 1.0);
  bvhAddBox(bvh, 20, 5.0, 0.0, 0.0, 6.0, 1.0, 1.0);
  bvhAddBox(bvh, 30, 10.0, 0.0, 0.0, 12.0, 2.0, 2.0);
  bvhAddBox(bvh, 40, 20.0, 5.0, -1.0, 22.0, 7.0, 1.0);
  bvhAddBox(bvh, 50, -4.0, 0.0, 0.0, -2.0, 1.0, 1.0);

  let root: i32 = bvhBuild(bvh);
  if (root < 0) return 2;

  // Query overlapping boxes 10 and 20 only
  let outIds: i32* = 0 as i32*;
  let outT: f64* = 0 as f64*;
  let pairA: i32* = 0 as i32*;
  let pairB: i32* = 0 as i32*;
  let ifCount: i32* = 0 as i32*;
  unsafe {
    outIds = alloc(32usize) as i32*;
    outT = alloc(8usize) as f64*;
    pairA = alloc(4usize) as i32*;
    pairB = alloc(4usize) as i32*;
    ifCount = alloc(4usize) as i32*;
  }

  let hits: i32 = bvhQueryAabb(bvh, -0.5, -0.5, -0.5, 5.5, 1.5, 1.5, outIds, 8);
  if (hits != 2) return 3;
  let seen10: bool = false;
  let seen20: bool = false;
  unsafe {
    for (let i: i32 = 0; i < hits; i += 1) {
      if (outIds[i] == 10) seen10 = true;
      if (outIds[i] == 20) seen20 = true;
    }
  }
  if (!seen10 || !seen20) return 4;

  // Count-only query with null output buffer
  let countOnly: i32 = bvhQueryAabb(bvh, 9.0, -1.0, -1.0, 25.0, 10.0, 5.0, 0 as i32*, 0);
  if (countOnly != 2) return 5;

  // Empty query
  let missHits: i32 = bvhQueryAabb(bvh, 100.0, 100.0, 100.0, 110.0, 110.0, 110.0, outIds, 8);
  if (missHits != 0) return 6;

  // Raycast along +X from x=-5.0 hits box 50 ([-4,-2]) first, from x=-1.0 hits box 10 ([0,1]) at t=1.0
  let hitId: i32 = bvhRayHit(bvh, -5.0, 0.5, 0.5, 1.0, 0.0, 0.0, outT);
  if (hitId != 50) return 7;
  let hitId2: i32 = bvhRayHit(bvh, -1.0, 0.5, 0.5, 1.0, 0.0, 0.0, outT);
  if (hitId2 != 10) return 8;
  unsafe {
    if (abs(outT[0] - 1.0) > 1.0e-9) return 9;
  }
  // Raycast miss
  let missId: i32 = bvhRayHit(bvh, 0.0, 50.0, 0.0, 1.0, 0.0, 0.0, outT);
  if (missId != -1) return 10;

  // Minimum clearance among separated boxes: box 50 (-2) and box 10 (0) => 2.0
  let clr: f64 = bvhMinClearance(bvh, pairA, pairB, ifCount);
  if (abs(clr - 2.0) > 1.0e-9) return 11;
  unsafe {
    if (ifCount[0] != 0) return 12;
  }

  // Add overlapping box 60 overlapping box 10 => negative clearance and 1 interference
  bvhAddBox(bvh, 60, 0.5, 0.25, 0.25, 1.5, 0.75, 0.75);
  bvhBuild(bvh);
  let clr2: f64 = bvhMinClearance(bvh, pairA, pairB, ifCount);
  if (clr2 >= 0.0) return 13;
  unsafe {
    if (ifCount[0] != 1) return 14;
  }

  return 0;
}

export function test_csg_sdf_mesh_export(): i32 {
  arenaInit(64);

  let tape: SdfTape = sdfTapeNew(4);
  if ((tape as usize) == 0) return 1;

  // Primitives (also forces tape growth past cap=4)
  let sph: i32 = sdfPushSphere(tape, 1.0);
  let box: i32 = sdfPushBox(tape, 0.8, 0.8, 0.8);
  let cyl: i32 = sdfPushCylinder(tape, 0.5, 2.0);
  let cone: i32 = sdfPushCone(tape, 0.8, 2.0);
  let torus: i32 = sdfPushTorus(tape, 1.0, 0.25);

  if (abs(sdfEval(tape, sph, 1.0, 0.0, 0.0)) > 1.0e-9) return 2;
  if (abs(sdfEval(tape, sph, 0.0, 0.0, 0.0) + 1.0) > 1.0e-9) return 3;
  if (abs(sdfEval(tape, box, 0.8, 0.0, 0.0)) > 1.0e-9) return 4;
  if (abs(sdfEval(tape, cyl, 0.5, 0.0, 0.0)) > 1.0e-9) return 5;
  if (sdfEval(tape, cone, 0.0, 0.0, 0.0) >= 0.0) return 6;
  if (abs(sdfEval(tape, torus, 1.25, 0.0, 0.0)) > 1.0e-9) return 7;

  // Booleans & Transforms
  let shifted: i32 = sdfPushTransform(tape, SdfOp.Translate, sph, 2.0, 0.0, 0.0);
  let scaled: i32 = sdfPushTransform(tape, SdfOp.Scale, sph, 2.0, 2.0, 2.0);
  let uni: i32 = sdfPushBool(tape, SdfOp.Union, sph, shifted, 0.0);
  let sub: i32 = sdfPushBool(tape, SdfOp.Subtract, box, cyl, 0.0);
  let inter: i32 = sdfPushBool(tape, SdfOp.Intersect, box, sph, 0.0);
  let smu: i32 = sdfPushBool(tape, SdfOp.SmoothUnion, sph, shifted, 0.3);

  if (abs(sdfEval(tape, shifted, 2.0, 0.0, 0.0) + 1.0) > 1.0e-9) return 8;
  if (abs(sdfEval(tape, scaled, 2.0, 0.0, 0.0)) > 1.0e-9) return 9;
  if (sdfEval(tape, uni, 0.0, 0.0, 0.0) >= 0.0 || sdfEval(tape, uni, 2.0, 0.0, 0.0) >= 0.0) return 10;
  // Center of box minus cylinder is carved out (positive distance)
  if (sdfEval(tape, sub, 0.0, 0.0, 0.0) <= 0.0) return 11;
  // Corner of box (0.8, 0.8, 0.8) has r=1.385 > 1.0 so outside intersection with unit sphere
  if (sdfEval(tape, inter, 0.8, 0.8, 0.8) <= 0.0) return 12;
  // Smooth union at midpoint (1.0, 0, 0) is strictly less than hard union (0.0)
  if (sdfEval(tape, smu, 1.0, 0.0, 0.0) >= sdfEval(tape, uni, 1.0, 0.0, 0.0)) return 13;

  // Gradient of unit sphere at (1, 0, 0) is (1, 0, 0)
  let gx: f64* = 0 as f64*;
  let gy: f64* = 0 as f64*;
  let gz: f64* = 0 as f64*;
  unsafe {
    gx = alloc(8usize) as f64*;
    gy = alloc(8usize) as f64*;
    gz = alloc(8usize) as f64*;
  }
  sdfGrad(tape, sph, 1.0, 0.0, 0.0, gx, gy, gz);
  unsafe {
    if (abs(gx[0] - 1.0) > 1.0e-3 || abs(gy[0]) > 1.0e-3 || abs(gz[0]) > 1.0e-3) return 14;
  }

  // Extract mesh via Surface Nets
  let mesh: TriMesh = sdfExtractMesh(tape, sph, -1.5, 1.5, 10);
  if ((mesh as usize) == 0) return 15;
  if (mesh.vertCount < 20 || mesh.triCount < 20) return 16;

  // Verify vertices lie close to unit sphere radius
  unsafe {
    for (let i: i32 = 0; i < mesh.vertCount; i += 1) {
      let r: f64 = sqrt(mesh.vx[i] * mesh.vx[i] + mesh.vy[i] * mesh.vy[i] + mesh.vz[i] * mesh.vz[i]);
      if (abs(r - 1.0) > 0.25) return 17;
    }
  }

  // Export OBJ
  let objBuf: ByteBuffer = new ByteBuffer(4096);
  if (meshExportObj(mesh, objBuf) != 0) return 18;
  let objView: String = objBuf.toView();
  let hdrObj: String = "# ModelScript CAD TriMesh OBJ";
  let vTok: String = "\nv ";
  let fTok: String = "\nf ";
  if (!cdContainsStr(objView, hdrObj)) return 19;
  if (!cdContainsStr(objView, vTok)) return 20;
  if (!cdContainsStr(objView, fTok)) return 21;

  // Export Binary STL (80-byte header + 4-byte count + 50 * triCount bytes)
  let stlBuf: ByteBuffer = new ByteBuffer(4096);
  if (meshExportStlBinary(mesh, stlBuf) != 0) return 22;
  let expectedStlLen: isize = (84 + mesh.triCount * 50) as isize;
  if (stlBuf.len != expectedStlLen) return 23;
  unsafe {
    let leCount: i32 = (
      (stlBuf.data[80] as i32) |
      ((stlBuf.data[81] as i32) << 8) |
      ((stlBuf.data[82] as i32) << 16) |
      ((stlBuf.data[83] as i32) << 24)
    );
    if (leCount != mesh.triCount) return 24;
  }

  return 0;
}

export function test_gcs_2d_constraints(): i32 {
  arenaInit(32);

  let resBox: f64* = 0 as f64*;
  unsafe { resBox = alloc(8usize) as f64*; }

  // 1. Right triangle: p0=(0,0) fixed, p1 horizontal from p0 dist=3, p2 vertical from p1 dist=4 => (3,4)
  let g: GcsSystem = gcsNew(2, 2);
  let p0: i32 = gcsAddPoint(g, 0.0, 0.0, 1);
  let p1: i32 = gcsAddPoint(g, 2.5, 0.6, 0);
  let p2: i32 = gcsAddPoint(g, 3.4, 3.2, 0);
  let p3: i32 = gcsAddPoint(g, 1.0, 1.0, 0);

  gcsAddConstraint(g, GcsKind.Horizontal, p0, p1, -1, -1, 0.0);
  gcsAddConstraint(g, GcsKind.Distance, p0, p1, -1, -1, 3.0);
  gcsAddConstraint(g, GcsKind.Vertical, p1, p2, -1, -1, 0.0);
  gcsAddConstraint(g, GcsKind.Distance, p1, p2, -1, -1, 4.0);
  gcsAddConstraint(g, GcsKind.Coincident, p2, p3, -1, -1, 0.0);

  let ok1: i32 = gcsSolve(g, 60, 1.0e-8, resBox);
  if (ok1 != 1) return 1;
  if (abs(gcsGetX(g, p1) - 3.0) > 1.0e-6 || abs(gcsGetY(g, p1)) > 1.0e-6) return 2;
  if (abs(gcsGetX(g, p2) - 3.0) > 1.0e-6 || abs(gcsGetY(g, p2) - 4.0) > 1.0e-6) return 3;
  if (abs(gcsGetX(g, p3) - 3.0) > 1.0e-6 || abs(gcsGetY(g, p3) - 4.0) > 1.0e-6) return 4;

  // 2. Parallel + Perpendicular + Tangent constraints
  let g2: GcsSystem = gcsNew(8, 8);
  let a0: i32 = gcsAddPoint(g2, 0.0, 0.0, 1);
  let a1: i32 = gcsAddPoint(g2, 4.0, 0.0, 1);
  let b0: i32 = gcsAddPoint(g2, 0.0, 2.0, 1);
  let b1: i32 = gcsAddPoint(g2, 4.0, 2.7, 0);
  gcsAddConstraint(g2, GcsKind.Parallel, a0, a1, b0, b1, 0.0);
  gcsAddConstraint(g2, GcsKind.Distance, b0, b1, -1, -1, 4.0);
  let c0: i32 = gcsAddPoint(g2, 1.0, 1.5, 0);
  gcsAddConstraint(g2, GcsKind.Tangent, c0, a0, a1, -1, 1.0);
  gcsAddConstraint(g2, GcsKind.Fixed, a0, -1, -1, -1, 0.0);

  let ok2: i32 = gcsSolve(g2, 80, 1.0e-7, resBox);
  if (ok2 != 1) return 5;
  if (abs(gcsGetY(g2, b1) - 2.0) > 1.0e-5) return 6;
  if (abs(abs(gcsGetY(g2, c0)) - 1.0) > 1.0e-5) return 7;

  // 3. Perpendicular constraint: (a0->a1) along +X, (d0->d1) must become vertical
  let g3: GcsSystem = gcsNew(8, 8);
  let e0: i32 = gcsAddPoint(g3, 0.0, 0.0, 1);
  let e1: i32 = gcsAddPoint(g3, 2.0, 0.0, 1);
  let d0: i32 = gcsAddPoint(g3, 0.0, 0.0, 1);
  let d1: i32 = gcsAddPoint(g3, 0.8, 2.0, 0);
  gcsAddConstraint(g3, GcsKind.Perpendicular, e0, e1, d0, d1, 0.0);
  gcsAddConstraint(g3, GcsKind.Distance, d0, d1, -1, -1, 3.0);
  let ok3: i32 = gcsSolve(g3, 60, 1.0e-7, resBox);
  if (ok3 != 1) return 8;
  if (abs(gcsGetX(g3, d1)) > 1.0e-5 || abs(abs(gcsGetY(g3, d1)) - 3.0) > 1.0e-5) return 9;

  return 0;
}

export function test_step_export_parse_and_mates(): i32 {
  arenaInit(64);

  let outPts: i32* = 0 as i32*;
  let outFaces: i32* = 0 as i32*;
  let outSolids: i32* = 0 as i32*;
  let outMinX: f64* = 0 as f64*;
  let outMaxX: f64* = 0 as f64*;
  unsafe {
    outPts = alloc(4usize) as i32*;
    outFaces = alloc(4usize) as i32*;
    outSolids = alloc(4usize) as i32*;
    outMinX = alloc(8usize) as f64*;
    outMaxX = alloc(8usize) as f64*;
  }

  // 1. Box solid STEP export & summary parse round-trip
  let boxStep: ByteBuffer = new ByteBuffer(4096);
  let boxName: String = "Chassis'Box";
  if (stepExportBoxSolid(boxName, 10.0, 4.0, 2.0, 5.0, 0.0, 0.0, boxStep) != 0) return 1;
  let boxView: String = boxStep.toView();
  if (stepParseSummary(boxView, outPts, outFaces, outSolids, outMinX, outMaxX) != 0) return 2;
  unsafe {
    if (outPts[0] != 8) return 3;
    if (outFaces[0] != 6) return 4;
    if (outSolids[0] != 1) return 5;
    if (abs(outMinX[0] - 0.0) > 1.0e-5) return 6;
    if (abs(outMaxX[0] - 10.0) > 1.0e-5) return 7;
  }

  // 2. Mesh STEP export & summary parse round-trip
  let tape: SdfTape = sdfTapeNew(8);
  let sph: i32 = sdfPushSphere(tape, 1.0);
  let mesh: TriMesh = sdfExtractMesh(tape, sph, -1.5, 1.5, 6);
  let meshStep: ByteBuffer = new ByteBuffer(8192);
  let meshName: String = "SpherePart";
  if (stepExportMesh(mesh, meshName, meshStep) != 0) return 8;
  if (stepParseSummary(meshStep.toView(), outPts, outFaces, outSolids, outMinX, outMaxX) != 0) return 9;
  unsafe {
    if (outPts[0] != mesh.vertCount) return 10;
    if (outFaces[0] != mesh.triCount) return 11;
    if (outSolids[0] != 1) return 12;
  }

  // 3. Reject non-STEP payload
  let badText: String = "not a step file";
  if (stepParseSummary(badText, outPts, outFaces, outSolids, outMinX, outMaxX) != -1) return 13;

  // 4. 3D Assembly mate solver: part 0 fixed at origin, part 1 coincident offset (3, -2, 1), part 2 concentric & distance 5
  let tx: f64* = 0 as f64*;
  let ty: f64* = 0 as f64*;
  let tz: f64* = 0 as f64*;
  let mKind: i32* = 0 as i32*;
  let partA: i32* = 0 as i32*;
  let partB: i32* = 0 as i32*;
  let offX: f64* = 0 as f64*;
  let offY: f64* = 0 as f64*;
  let offZ: f64* = 0 as f64*;
  unsafe {
    tx = alloc(24usize) as f64*;
    ty = alloc(24usize) as f64*;
    tz = alloc(24usize) as f64*;
    mKind = alloc(12usize) as i32*;
    partA = alloc(12usize) as i32*;
    partB = alloc(12usize) as i32*;
    offX = alloc(24usize) as f64*;
    offY = alloc(24usize) as f64*;
    offZ = alloc(24usize) as f64*;

    tx[0] = 0.0; ty[0] = 0.0; tz[0] = 0.0;
    tx[1] = 1.0; ty[1] = 1.0; tz[1] = 5.0;
    tx[2] = 0.5; ty[2] = -0.5; tz[2] = 2.0;

    // Mate 0: part 1 coincident with part 0 + (3, -2, 1)
    mKind[0] = MateKind.Coincident as i32;
    partA[0] = 0; partB[0] = 1;
    offX[0] = 3.0; offY[0] = -2.0; offZ[0] = 1.0;

    // Mate 1: part 2 concentric with part 1 (dx=0, dy=0)
    mKind[1] = MateKind.Concentric as i32;
    partA[1] = 1; partB[1] = 2;
    offX[1] = 0.0; offY[1] = 0.0; offZ[1] = 0.0;

    // Mate 2: part 2 distance 4.0 from part 1 (along +Z from initial guess)
    mKind[2] = MateKind.Distance as i32;
    partA[2] = 1; partB[2] = 2;
    offX[2] = 0.0; offY[2] = 0.0; offZ[2] = 4.0;
  }

  let mOk: i32 = assemblyMatesSolve(3, tx, ty, tz, 3, mKind, partA, partB, offX, offY, offZ);
  if (mOk != 1) return 14;
  unsafe {
    if (abs(tx[1] - 3.0) > 1.0e-5 || abs(ty[1] + 2.0) > 1.0e-5 || abs(tz[1] - 1.0) > 1.0e-5) return 15;
    if (abs(tx[2] - 3.0) > 1.0e-5 || abs(ty[2] + 2.0) > 1.0e-5) return 16;
    if (abs(abs(tz[2] - tz[1]) - 4.0) > 1.0e-5) return 17;
  }

  return 0;
}

export function test_diagram_ir_layout_routing_svg(): i32 {
  arenaInit(64);

  // 1. Color inversion
  let cBuf: ByteBuffer = new ByteBuffer(32);
  let blkHex: String = "#000000";
  let whtHex: String = "#ffffff";
  if (diagInvertHexColor(blkHex, cBuf) != 7) return 1;
  if (!cdStrEq(cBuf.toView(), whtHex)) return 2;

  cBuf.clear();
  if (diagInvertHexColor(whtHex, cBuf) != 7) return 3;
  if (!cdStrEq(cBuf.toView(), blkHex)) return 4;

  cBuf.clear();
  let shortRed: String = "#f00";
  let fullRed: String = "#ff0000";
  if (diagInvertHexColor(shortRed, cBuf) != 7) return 5;
  if (!cdStrEq(cBuf.toView(), fullRed)) return 6;

  cBuf.clear();
  let badHex: String = "xyz";
  if (diagInvertHexColor(badHex, cBuf) != -1) return 7;

  // 2. Build hierarchical diagram scene with XML-escaped label & all node/edge kinds
  let sc: DiagramScene = diagNew(8, 8, 1);
  if ((sc as usize) == 0) return 8;

  let emptyS: String = "";
  let pkgLbl: String = "System <A & B>";
  let b1Lbl: String = "Sensor";
  let b1Sub: String = "out: Real";
  let b2Lbl: String = "Controller";
  let b2Sub: String = "gain: Real";
  let p1Lbl: String = "inPort";
  let stLbl: String = "Active";
  let actLbl: String = "Compute";
  let reqLbl: String = "Latency";
  let accent: String = "#102030";
  let flowLbl: String = "sig";

  let pkg: i32 = diagAddNode(sc, -1, DiagNodeKind.Container, 0.0, 0.0, pkgLbl, emptyS, emptyS);
  let n1: i32 = diagAddNode(sc, pkg, DiagNodeKind.Block, 0.0, 0.0, b1Lbl, b1Sub, accent);
  let n2: i32 = diagAddNode(sc, pkg, DiagNodeKind.Block, 0.0, 0.0, b2Lbl, b2Sub, emptyS);
  let p1: i32 = diagAddNode(sc, pkg, DiagNodeKind.Port, 0.0, 0.0, p1Lbl, emptyS, emptyS);
  let st: i32 = diagAddNode(sc, -1, DiagNodeKind.State, 0.0, 0.0, stLbl, emptyS, emptyS);
  let act: i32 = diagAddNode(sc, -1, DiagNodeKind.Action, 0.0, 0.0, actLbl, emptyS, emptyS);
  let req: i32 = diagAddNode(sc, -1, DiagNodeKind.Requirement, 0.0, 0.0, reqLbl, emptyS, emptyS);

  diagAddEdge(sc, n1, n2, DiagEdgeKind.Flow, flowLbl);
  diagAddEdge(sc, n2, p1, DiagEdgeKind.TypedBy, emptyS);
  diagAddEdge(sc, p1, n1, DiagEdgeKind.Assoc, emptyS); // creates a cycle for Sugiyama cycle-breaking
  diagAddEdge(sc, st, act, DiagEdgeKind.Specializes, emptyS);
  diagAddEdge(sc, act, req, DiagEdgeKind.Satisfy, emptyS);
  diagAddEdge(sc, n2, n2, DiagEdgeKind.Assoc, emptyS); // self-loop

  // 3. Sugiyama layered layout
  let layers: i32 = diagLayoutSugiyama(sc, 48.0, 64.0);
  if (layers < 2) return 9;
  unsafe {
    // Container bounds must enclose child n1
    if (sc.x[pkg] > sc.x[n1] || sc.y[pkg] > sc.y[n1]) return 10;
    if (sc.x[pkg] + sc.w[pkg] < sc.x[n1] + sc.w[n1]) return 11;
    if (sc.y[pkg] + sc.h[pkg] < sc.y[n1] + sc.h[n1]) return 12;
  }

  // 4. Orthogonal routing
  let routed: i32 = diagRouteOrthogonal(sc, 14.0);
  if (routed != sc.edgeCount) return 13;
  if (sc.ptsCount < sc.edgeCount * 2) return 14;
  unsafe {
    for (let e: i32 = 0; e < sc.edgeCount; e += 1) {
      let off: i32 = sc.routeOff[e];
      let len: i32 = sc.routeLen[e];
      if (len < 2) return 15;
      for (let k: i32 = 1; k < len; k += 1) {
        let dx: f64 = abs(sc.ptsX[off + k] - sc.ptsX[off + k - 1]);
        let dy: f64 = abs(sc.ptsY[off + k] - sc.ptsY[off + k - 1]);
        if (dx > 1.0e-6 && dy > 1.0e-6) return 16; // must be orthogonal
      }
    }
  }

  // Verify manual waypoint push
  let wpIdx: i32 = diagPushWaypoint(sc, 12.0, 34.0);
  if (wpIdx < 0) return 17;

  // 5. Render dark-theme SVG
  let svgDark: ByteBuffer = new ByteBuffer(8192);
  let rcDark: i32 = diagRenderSvg(sc, svgDark);
  if (rcDark != sc.nodeCount) return 18;
  let darkStr: String = svgDark.toView();
  let tSvgOpen: String = "<svg ";
  let tSvgClose: String = "</svg>";
  let tDefs: String = "<defs>";
  let tPoly: String = "<polyline ";
  let tEsc: String = "System &lt;A &amp; B&gt;";
  let tDarkBg: String = "fill=\"#0b1120\"";
  let invBgBuf: ByteBuffer = new ByteBuffer(32);
  let darkBgHex: String = "#0b1120";
  let fillPrefix: String = "fill=\"";
  let quoteSuffix: String = "\"";
  invBgBuf.writeView(fillPrefix);
  diagInvertHexColor(darkBgHex, invBgBuf);
  invBgBuf.writeView(quoteSuffix);
  let tLightBg: String = invBgBuf.toView();
  if (!cdContainsStr(darkStr, tSvgOpen)) return 19;
  if (!cdContainsStr(darkStr, tSvgClose)) return 20;
  if (!cdContainsStr(darkStr, tDefs)) return 21;
  if (!cdContainsStr(darkStr, tPoly)) return 22;
  if (!cdContainsStr(darkStr, tEsc)) return 23;
  if (!cdContainsStr(darkStr, tDarkBg)) return 24;

  // 6. Force layout + light-theme SVG
  let forceIters: i32 = diagLayoutForce(sc, 25);
  if (forceIters != 25) return 25;
  diagRouteOrthogonal(sc, 14.0);
  sc.darkTheme = 0;
  let svgLight: ByteBuffer = new ByteBuffer(8192);
  let rcLight: i32 = diagRenderSvg(sc, svgLight);
  if (rcLight != sc.nodeCount) return 26;
  let lightStr: String = svgLight.toView();
  if (!cdContainsStr(lightStr, tSvgOpen) || !cdContainsStr(lightStr, tSvgClose)) return 27;
  if (cdContainsStr(lightStr, tDarkBg)) return 28; // background must be inverted in light mode
  if (!cdContainsStr(lightStr, tLightBg)) return 29;

  return 0;
}
