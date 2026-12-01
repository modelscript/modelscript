// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  EMT_SOURCE_TYPE_AC_VOLTAGE,
  EMT_SOURCE_TYPE_DC_VOLTAGE,
} from "./emt_constants";
import { EmtSolverState } from "./emt_state";

/**
 * Assembles the full nodal conductance matrix $[G]$ across all registered components
 * and computes its initial LU factorization.
 */
export function emtBuildAndFactorize(s: EmtSolverState): bool {
  let n = s.nNodes;
  let matSize = n * n;
  for (let i: u32 = 0; i < matSize; i++) {
    store<f64>(s.gDensePtr + (((i as usize)) << 3), 0.0);
  }

  // 1. Stamp RLC branch conductances (including zero-sequence mutual coupling)
  for (let b: u32 = 0; b < s.nBranches; b++) {
    let off4 = (b as usize) << 2;
    let off8 = (b as usize) << 3;
    let fromNode = load<i32>(s.branchFromPtr + off4);
    let toNode = load<i32>(s.branchToPtr + off4);
    let gTotal = load<f64>(s.branchGTotalPtr + off8);
    s.stampConductance(fromNode, toNode, gTotal);

    let hasZ = load<u32>(s.branchHasZeroSeqPtr + off4);
    let phaseIdx = load<u32>(s.branchPhaseIdxPtr + off4);
    if (hasZ != 0 && phaseIdx == 0 && b + 2 < s.nBranches) {
      let gm = load<f64>(s.branchGMutualPtr + off8);
      if (gm != 0.0) {
        for (let p: u32 = 0; p < 3; p++) {
          let fp = load<i32>(s.branchFromPtr + (((b + p) as usize) << 2));
          let tp = load<i32>(s.branchToPtr + (((b + p) as usize) << 2));
          for (let q: u32 = p + 1; q < 3; q++) {
            let fq = load<i32>(s.branchFromPtr + (((b + q) as usize) << 2));
            let tq = load<i32>(s.branchToPtr + (((b + q) as usize) << 2));
            s.addGChecked(fp, fq, gm);
            s.addGChecked(fq, fp, gm);
            s.addGChecked(tp, tq, gm);
            s.addGChecked(tq, tp, gm);
            s.addGChecked(fp, tq, -gm);
            s.addGChecked(tq, fp, -gm);
            s.addGChecked(tp, fq, -gm);
            s.addGChecked(fq, tp, -gm);
          }
        }
      }
    }
  }

  // 1b. Stamp Bergeron line surge admittances
  for (let l: u32 = 0; l < s.nLines; l++) {
    let fromNode = load<i32>(s.lineFromPtr + (((l as usize)) << 2));
    let toNode = load<i32>(s.lineToPtr + (((l as usize)) << 2));
    let gc = load<f64>(s.lineGcPtr + (((l as usize)) << 3));
    s.stampShunt(fromNode, gc);
    s.stampShunt(toNode, gc);
  }

  // 1b2. Stamp Frequency-Dependent (FD) line surge + pole admittances (skip internal modal modes)
  for (let fd: u32 = 0; fd < s.nFdLines; fd++) {
    if (load<u32>(s.fdIsModalInternalPtr + (((fd as usize)) << 2)) != 0) continue;
    let fromNode = load<i32>(s.fdFromPtr + (((fd as usize)) << 2));
    let toNode = load<i32>(s.fdToPtr + (((fd as usize)) << 2));
    let gEq = load<f64>(s.fdGEqPtr + (((fd as usize)) << 3));
    s.stampShunt(fromNode, gEq);
    s.stampShunt(toNode, gEq);
  }

  // 1b3. Stamp 3-Phase Coupled Modal FD-Line phase admittance matrices
  for (let mfd: u32 = 0; mfd < s.nModalFdLines; mfd++) {
    let off4 = (mfd as usize) << 2;
    let off8 = (mfd as usize) << 3;
    let gSelf = load<f64>(s.mfdGSelfPtr + off8);
    let gMut = load<f64>(s.mfdGMutualPtr + off8);
    let fa = load<i32>(s.mfdFromAPtr + off4);
    let fb = load<i32>(s.mfdFromBPtr + off4);
    let fc = load<i32>(s.mfdFromCPtr + off4);
    let ta = load<i32>(s.mfdToAPtr + off4);
    let tb = load<i32>(s.mfdToBPtr + off4);
    let tc = load<i32>(s.mfdToCPtr + off4);

    s.stampShunt(fa, gSelf);
    s.stampShunt(fb, gSelf);
    s.stampShunt(fc, gSelf);
    s.addGChecked(fa, fb, gMut);
    s.addGChecked(fb, fa, gMut);
    s.addGChecked(fa, fc, gMut);
    s.addGChecked(fc, fa, gMut);
    s.addGChecked(fb, fc, gMut);
    s.addGChecked(fc, fb, gMut);

    s.stampShunt(ta, gSelf);
    s.stampShunt(tb, gSelf);
    s.stampShunt(tc, gSelf);
    s.addGChecked(ta, tb, gMut);
    s.addGChecked(tb, ta, gMut);
    s.addGChecked(ta, tc, gMut);
    s.addGChecked(tc, ta, gMut);
    s.addGChecked(tb, tc, gMut);
    s.addGChecked(tc, tb, gMut);
  }

  // 1c. Stamp 4-terminal coupled transformer windings
  for (let w: u32 = 0; w < s.nWindings; w++) {
    let pPos = load<i32>(s.xfmrPPosPtr + (((w as usize)) << 2));
    let pNeg = load<i32>(s.xfmrPNegPtr + (((w as usize)) << 2));
    let sPos = load<i32>(s.xfmrSPosPtr + (((w as usize)) << 2));
    let sNeg = load<i32>(s.xfmrSNegPtr + (((w as usize)) << 2));
    let g = load<f64>(s.xfmrGLeakagePtr + (((w as usize)) << 3));
    let a = load<f64>(s.xfmrTurnsRatioPtr + (((w as usize)) << 3));
    s.stampTransformer(pPos, pNeg, sPos, sNeg, g, a);
  }

  // 1d. Stamp circuit breakers
  for (let brk: u32 = 0; brk < s.nBreakers; brk++) {
    let fromNode = load<i32>(s.brkFromPtr + (((brk as usize)) << 2));
    let toNode = load<i32>(s.brkToPtr + (((brk as usize)) << 2));
    let gCur = load<f64>(s.brkGCurrentPtr + (((brk as usize)) << 3));
    s.stampConductance(fromNode, toNode, gCur);
  }

  // 1e. Stamp saturable cores
  for (let sc: u32 = 0; sc < s.nSatCores; sc++) {
    let node = load<i32>(s.satNodePtr + (((sc as usize)) << 2));
    let gCur = load<f64>(s.satGCurrentPtr + (((sc as usize)) << 3));
    s.stampShunt(node, gCur);
  }

  // 1f. Stamp MOV surge arresters
  for (let arr: u32 = 0; arr < s.nArresters; arr++) {
    let fromNode = load<i32>(s.arrFromPtr + (((arr as usize)) << 2));
    let toNode = load<i32>(s.arrToPtr + (((arr as usize)) << 2));
    let gCur = load<f64>(s.arrGCurrentPtr + (((arr as usize)) << 3));
    s.stampConductance(fromNode, toNode, gCur);
  }

  // 1g. Stamp synchronous machine subtransient Norton admittances
  for (let m: u32 = 0; m < s.nMachines; m++) {
    let nodeA = load<i32>(s.macNodeAPtr + (((m as usize)) << 2));
    let nodeB = load<i32>(s.macNodeBPtr + (((m as usize)) << 2));
    let nodeC = load<i32>(s.macNodeCPtr + (((m as usize)) << 2));
    let gSub = load<f64>(s.macGSubPtr + (((m as usize)) << 3));
    s.stampShunt(nodeA, gSub);
    s.stampShunt(nodeB, gSub);
    s.stampShunt(nodeC, gSub);
  }

  // 1g2. Stamp induction machine transient Norton admittances
  for (let im: u32 = 0; im < s.nIndMachines; im++) {
    let nodeA = load<i32>(s.indNodeAPtr + (((im as usize)) << 2));
    let nodeB = load<i32>(s.indNodeBPtr + (((im as usize)) << 2));
    let nodeC = load<i32>(s.indNodeCPtr + (((im as usize)) << 2));
    let gEq = load<f64>(s.indGEqPtr + (((im as usize)) << 3));
    s.stampShunt(nodeA, gEq);
    s.stampShunt(nodeB, gEq);
    s.stampShunt(nodeC, gEq);
  }

  // 1h. Stamp power electronics converter bridge filter Norton admittances
  for (let c: u32 = 0; c < s.nConverters; c++) {
    let nodeA = load<i32>(s.convNodeAPtr + (((c as usize)) << 2));
    let nodeB = load<i32>(s.convNodeBPtr + (((c as usize)) << 2));
    let nodeC = load<i32>(s.convNodeCPtr + (((c as usize)) << 2));
    let gFilter = load<f64>(s.convGFilterPtr + (((c as usize)) << 3));
    s.stampShunt(nodeA, gFilter);
    s.stampShunt(nodeB, gFilter);
    s.stampShunt(nodeC, gFilter);
  }

  // 2. Stamp voltage source Norton conductances
  for (let src: u32 = 0; src < s.nSources; src++) {
    let type = load<u32>(s.sourceTypePtr + (((src as usize)) << 2));
    if (type == EMT_SOURCE_TYPE_AC_VOLTAGE || type == EMT_SOURCE_TYPE_DC_VOLTAGE) {
      let node = load<i32>(s.sourceNodePtr + (((src as usize)) << 2));
      let gSource = load<f64>(s.sourceGPtr + (((src as usize)) << 3));
      s.stampShunt(node, gSource);
    }
  }

  // 2c. Stamp external Norton equivalent port conductances
  for (let ep: u32 = 0; ep < s.nExtPorts; ep++) {
    let node = load<i32>(s.extPortNodePtr + (((ep as usize)) << 2));
    let gEq = load<f64>(s.extPortGEqPtr + (((ep as usize)) << 3));
    s.stampShunt(node, gEq);
  }

  // 2b. Stamp hybrid EMT-TS boundary driving-point Norton conductances
  for (let bnd: u32 = 0; bnd < s.nBoundaries; bnd++) {
    let nodeA = load<i32>(s.bndNodeAPtr + (((bnd as usize)) << 2));
    let nodeB = load<i32>(s.bndNodeBPtr + (((bnd as usize)) << 2));
    let nodeC = load<i32>(s.bndNodeCPtr + (((bnd as usize)) << 2));
    let gThev = load<f64>(s.bndGThevPtr + (((bnd as usize)) << 3));
    s.stampShunt(nodeA, gThev);
    s.stampShunt(nodeB, gThev);
    s.stampShunt(nodeC, gThev);
  }

  // 3. Numerical ground regularizer to prevent singular matrix on floating nodes
  for (let i: u32 = 0; i < n; i++) {
    s.addG(i, i, 1e-7);
  }

  s.factorizationCount = 0;
  return s.factorizeCurrentG();
}

/** Applies Critical Damping Adjustment (CDA / backward-Euler half-step) to suppress trapezoidal numerical chatter after switching events. */
export function emtApplyCdaDamping(s: EmtSolverState): void {
  if (!s.enableCda) return;
  let dt = s.dt;
  for (let b: u32 = 0; b < s.nBranches; b++) {
    let off4 = (b as usize) << 2;
    let off8 = (b as usize) << 3;
    let isSeries = load<u32>(s.branchIsSeriesPtr + off4) != 0;
    if (isSeries) {
      let l = load<f64>(s.branchLPtr + off8);
      let gL = load<f64>(s.branchGLPtr + off8);
      let iPrev = load<f64>(s.branchIPrevPtr + off8);
      let vCap = load<f64>(s.branchVCapPtr + off8);
      let rL1 = (2.0 * l) / dt;
      store<f64>(s.branchIHistLPtr + off8, gL * (rL1 * iPrev - vCap));
      if (load<u32>(s.branchHasZeroSeqPtr + off4) != 0) {
        let l0 = load<f64>(s.branchL0Ptr + off8);
        let gTotal0 = load<f64>(s.branchGTotal0Ptr + off8);
        let iPrev0 = load<f64>(s.branchIPrev0Ptr + off8);
        let vCap0 = load<f64>(s.branchVCap0Ptr + off8);
        let rL0 = (2.0 * l0) / dt;
        store<f64>(s.branchIHistL0Ptr + off8, gTotal0 * (rL0 * iPrev0 - vCap0));
      }
      store<f64>(s.branchIHistCPtr + off8, 0.0);
      store<f64>(s.branchIHistC0Ptr + off8, 0.0);
    } else {
      let gL = load<f64>(s.branchGLPtr + off8);
      let gC = load<f64>(s.branchGCPtr + off8);
      let cur = load<f64>(s.branchCurrentPtr + off8);
      if (gL > 0.0) store<f64>(s.branchIHistLPtr + off8, cur);
      if (gC > 0.0) {
        let na = load<i32>(s.branchFromPtr + off4);
        let nb = load<i32>(s.branchToPtr + off4);
        let va = na >= 0 ? load<f64>(s.vVecPtr + (((na as usize)) << 3)) : 0.0;
        let vb = nb >= 0 ? load<f64>(s.vVecPtr + (((nb as usize)) << 3)) : 0.0;
        store<f64>(s.branchIHistCPtr + off8, -gC * (va - vb));
      }
    }
  }
  for (let w: u32 = 0; w < s.nWindings; w++) {
    let curP = load<f64>(s.xfmrCurrentPPtr + (((w as usize)) << 3));
    store<f64>(s.xfmrIHistPtr + (((w as usize)) << 3), curP);
  }
}
