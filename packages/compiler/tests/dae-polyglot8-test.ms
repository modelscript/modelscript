// SPDX-License-Identifier: AGPL-3.0-or-later
import { stdAlloc, stdSliceEq } from "../std/alloc/arena";
import { fabs } from "../std/math/elementary";
import { cstAddChild, cstNewArena, cstNewNode } from "../dsl/linear-cst";
import { kvCount, kvExtractFromCst, kvLookup, kvMapNew, kvValLen, kvValPtr } from "../dsl/kv-extractor";
import { DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, daeSolve } from "../std/dae/dae-model";
import {
  DAE_CAUS_LOCAL,
  DAE_VFLAG_NONE,
  DB_OP_ADD,
  DB_OP_MUL,
  daeBuilderNew,
  daeBuilderToModel,
  dbAddVar,
  dbExprBin,
  dbExprReal,
  dbExprVar,
} from "../std/dae/dae-builder";
import { smAddTransition, smEmitWhenEqs, smNew, smStep } from "../std/dae/state-machine";
import { dbEgraphSimplifyExpr } from "../std/dae/egraph";
import { adjointAccumStep, smoothIf } from "../std/dae/adjoint";
import { zonoAffineMap, zonoBoxBounds, zonoNew, Zonotope } from "../std/verify/zonotope";
import { certVerifyEnclosure, certNew, oiAdd, oiMul, ProofCert } from "../std/verify/cert";
import { ontoAddClass, ontoAddSubClass, ontoCheckBundle, ontoDynamicNew } from "../std/knowledge/ontology";
import { catAddDependency, catAddPort, catBlastRadius, catNew, catPortsCompatible } from "../std/knowledge/catalog";
import { featherstonePlanarAba } from "../std/domain/robotics/featherstone";
import { molHeat1D } from "../std/dae/pde-mol";
import { testFinish, testNew, testRun } from "../std/test/assert";

export function test_kv_sm_egraph_adjoint(): i32 {
  // 1. Generic KV Extractor over CstArena ("Evaluate = true, Icon(1)")
  let src: ptr<u8> = "Evaluate = true, Icon(1)" as ptr<u8>;
  let arena: usize = cstNewArena(src as usize, 24, 32);
  let root: i32 = cstNewNode(arena, 1, 0, 24);
  let assignN: i32 = cstNewNode(arena, 2, 0, 15);
  let kN: i32 = cstNewNode(arena, 3, 0, 8);
  let vN: i32 = cstNewNode(arena, 3, 11, 15);
  cstAddChild(arena, assignN, kN);
  cstAddChild(arena, assignN, vN);
  cstAddChild(arena, root, assignN);
  let callN: i32 = cstNewNode(arena, 4, 17, 24);
  let cName: i32 = cstNewNode(arena, 3, 17, 21);
  cstAddChild(arena, callN, cName);
  cstAddChild(arena, root, callN);

  let kv: usize = kvMapNew(arena, 8);
  let nExt: i32 = kvExtractFromCst(kv, root, -1, 4); // assignKind=-1 uses structural '=' fallback
  if (nExt != 2 || kvCount(kv) != 2) return 1;
  let idx: i32 = kvLookup(kv, "Evaluate" as usize, 8);
  if (idx < 0 || !stdSliceEq(kvValPtr(kv, idx), kvValLen(kv, idx), "true" as usize, 4)) return 2;

  // 2. StateMachine
  let bp: usize = daeBuilderNew("SMTest" as usize, 6);
  let sm: usize = smNew(bp, "mode" as usize, 4, 0);
  smAddTransition(sm, 0, 1, dbExprReal(bp, 1.0), 1, 1, 1);
  let conds: ptr<i32> = stdAlloc(4) as ptr<i32>;
  conds[0] = 1;
  if (smStep(sm, conds) != 1) return 3;
  if (smEmitWhenEqs(sm, bp) != 1) return 4;

  // 3. E-Graph algebraic simplifier: a*x + a*y -> a*(x + y)
  let va: i32 = dbAddVar(bp, "a" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 2.0);
  let vx: i32 = dbAddVar(bp, "x" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 3.0);
  let vy: i32 = dbAddVar(bp, "y" as usize, 1, DAE_TYPE_REAL, DAE_VAR_CONTINUOUS, DAE_CAUS_LOCAL, DAE_VFLAG_NONE, 4.0);
  let sumE: i32 = dbExprBin(
    bp,
    DB_OP_ADD,
    dbExprBin(bp, DB_OP_MUL, dbExprVar(bp, va), dbExprVar(bp, vx)),
    dbExprBin(bp, DB_OP_MUL, dbExprVar(bp, va), dbExprVar(bp, vy))
  );
  let simpE: i32 = dbEgraphSimplifyExpr(bp, sumE);
  if (simpE < 0) return 5;

  // 4. Smooth event relaxation + adjoint accumulation
  let sw: f64 = smoothIf(1.0, 10.0, 0.0, 20.0);
  if (sw < 9.99) return 6;
  let jMat: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let dgDx: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let lam: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let lamOut: ptr<f64> = stdAlloc(8) as ptr<f64>;
  jMat[0] = -1.0; dgDx[0] = 2.0; lam[0] = 1.0;
  adjointAccumStep(1, 0.1, jMat, dgDx, lam, lamOut);
  if (fabs(lamOut[0] - 1.1) > 1e-9) return 7;
  return 0;
}

export function test_zono_cert_cat_aba_mol(): i32 {
  // 5. Zonotope affine map & box bounds
  let zp: usize = zonoNew(1, 1);
  let z: Zonotope = (zp as Zonotope);
  z.cPtr[0] = 2.0; z.gPtr[0] = 0.5;
  let zp2: usize = zonoNew(1, 1);
  let aMat: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let bVec: ptr<f64> = stdAlloc(8) as ptr<f64>;
  aMat[0] = 2.0; bVec[0] = 1.0;
  zonoAffineMap(zp, aMat, bVec, zp2);
  let lo: ptr<f64> = stdAlloc(8) as ptr<f64>;
  let hi: ptr<f64> = stdAlloc(8) as ptr<f64>;
  zonoBoxBounds(zp2, lo, hi);
  if (fabs(lo[0] - 4.0) > 1e-9 || fabs(hi[0] - 6.0) > 1e-9) return 1;

  // 6. Outward-rounded interval & ProofCert
  let oi: ptr<f64> = stdAlloc(16) as ptr<f64>;
  oiAdd(oi, 1.0, 2.0, 3.0, 4.0);
  oiMul(oi, oi[0], oi[1], 2.0, 2.0);
  let cp: usize = certNew(4);
  if (!certVerifyEnclosure(cp, 1, oi[0], oi[1], 10.0)) return 2;
  if ((cp as ProofCert).allPassed != 1) return 3;

  // 7. Ontology Catalog & Blast Radius
  let op: usize = ontoDynamicNew();
  let sPin: i32 = ontoAddClass(op, "Pin" as usize, 3);
  let sElecPin: i32 = ontoAddClass(op, "ElecPin" as usize, 7);
  ontoAddSubClass(op, sElecPin, sPin);
  ontoCheckBundle(op);
  let cat: usize = catNew(op);
  catAddPort(cat, 0, 0, sElecPin);
  catAddPort(cat, 1, 0, sPin);
  if (!catPortsCompatible(cat, 0, 1)) return 4;
  catAddDependency(cat, 0, 1);
  catAddDependency(cat, 1, 2);
  let impacted: ptr<i32> = stdAlloc(8 * 4) as ptr<i32>;
  if (catBlastRadius(cat, 0, 8, impacted) != 2) return 5;

  // 8a. O(N) Featherstone ABA
  let lArr: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let mArr: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let iArr: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let qArr: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let dqArr: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let tauArr: ptr<f64> = stdAlloc(16) as ptr<f64>;
  let ddqOut: ptr<f64> = stdAlloc(16) as ptr<f64>;
  lArr[0] = 1.0; lArr[1] = 1.0; mArr[0] = 1.0; mArr[1] = 1.0;
  iArr[0] = 0.1; iArr[1] = 0.1; tauArr[0] = 1.0; tauArr[1] = 0.5;
  featherstonePlanarAba(2, lArr, mArr, iArr, qArr, dqArr, tauArr, 9.81, ddqOut);
  if (ddqOut[0] == 0.0) return 6;

  // 8b. 1D Heat Equation Method-of-Lines -> DaeBuilder -> DAEModel -> daeSolve
  let dbMol: usize = daeBuilderNew("Heat1D" as usize, 6);
  let fCell: i32 = molHeat1D(dbMol, "T" as usize, 1, 3, 0.1, 0.5, 100.0, 0.0, 20.0);
  if (fCell < 0) return 7;
  let mPtr: usize = daeBuilderToModel(dbMol);
  let outS: ptr<f64> = stdAlloc(21 * 8 * 8) as ptr<f64>;
  if (daeSolve(mPtr, 0.5, 20, outS) != 3) return 8;
  return 0;
}

export function main(): i32 {
  let t: usize = testNew("dae-polyglot8" as usize, 13);
  testRun(t, test_kv_sm_egraph_adjoint(), "kv_sm_egraph_adjoint" as usize, 20);
  testRun(t, test_zono_cert_cat_aba_mol(), "zono_cert_cat_aba_mol" as usize, 21);
  return testFinish(t);
}
