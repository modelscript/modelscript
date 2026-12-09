// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pscad — Switching Interpolation, CDA Half-Step & Companion/Line History Updates
 *
 * Implements:
 * - Circuit breaker / diode switching toggle detection & current-zero crossing interpolation
 * - True `dt/2` Critical Damping Adjustment (CDA) Backward Euler half-step
 * - Sub-step switching rollback double-interpolation at `t_sw = tPrev + alpha * dt`
 * - Dommel companion branch currents & trapezoidal / CDA / interpolated history updates
 * - Bergeron, ULM, and N-conductor ULM distributed line ring buffer updates
 * - Per-phase switch current recording
 */

import { computeLineHistoryCurrents } from "./emt-line-history.js";
import {
  assembleDynamicInjections,
  computeCompanionDrop,
  evalBusSourceEmf,
  solveFromLU3Phase,
  solveWithCachedLu,
  type EmtNetworkStampContext,
} from "./emt-network-stamp.js";
import type { CompanionBranch, EmtSolveLoopState, MmcRuntimeState, SwitchState } from "./emt-solver-types.js";
import { stepNConductorUlm, stepUlmLine } from "./universal-line-model.js";

export interface EmtSwitchingContext {
  readonly nBuses: number;
  readonly timeStepSec: number;
  readonly enableCda: boolean;
  readonly enableSwitchingInterpolation: boolean;
  readonly time: Float64Array;
  readonly vaStep: Float64Array;
  readonly vbStep: Float64Array;
  readonly vcStep: Float64Array;
  readonly switchStates: readonly SwitchState[];
  readonly csmfBreakerOverrides: ReadonlyMap<string, boolean>;
  readonly branchPhaseCurrents: ReadonlyMap<string, { a: Float64Array; b: Float64Array; c: Float64Array }>;
  readonly stampCtx: EmtNetworkStampContext;
}

export interface SwitchToggleMetrics {
  cdaCounter: number;
  switchingEvents: number;
  interpolatedZeroCrossings: number;
}

/**
 * Detects switch / diode state toggles at step `k` and computes sub-step zero-crossing
 * interpolation factors `alpha` into `switchedBusInterpolation`.
 */
export function evaluateSwitchToggles(
  ctx: EmtSwitchingContext,
  t: number,
  k: number,
  switchedBusInterpolation: Map<number, number>,
  cdaCounterIn: number,
): SwitchToggleMetrics {
  switchedBusInterpolation.clear();
  let cdaCounter = cdaCounterIn;
  let switchingEvents = 0;
  let interpolatedZeroCrossings = 0;
  const {
    switchStates,
    time,
    timeStepSec,
    enableCda,
    enableSwitchingInterpolation,
    csmfBreakerOverrides,
    vaStep,
    vbStep,
    vcStep,
  } = ctx;

  for (const swState of switchStates) {
    const initClosed = Boolean(swState.sw.initialClosed);
    const poleTimes = swState.sw.poleActionTimesSec;
    const phaseCurBufs = [swState.ia, swState.ib, swState.ic];
    const evaluateZeroCrossOpening = (p: number): { canOpen: boolean; alpha: number } => {
      if (!swState.sw.waitForCurrentZero || k === 0) {
        return { canOpen: true, alpha: 0.5 };
      }
      const iCurr = phaseCurBufs[p]![k - 1] ?? 0;
      const iPrev = k >= 2 ? (phaseCurBufs[p]![k - 2] ?? iCurr) : iCurr;
      if (Math.abs(iCurr) <= 1e-6 || iPrev * iCurr <= 0) {
        const denom = Math.abs(iPrev) + Math.abs(iCurr);
        const rawA = denom > 1e-12 ? Math.abs(iPrev) / denom : 0.5;
        return { canOpen: true, alpha: Math.max(0.01, Math.min(0.99, rawA)) };
      }
      return { canOpen: false, alpha: 0.5 };
    };

    if (swState.sw.diode) {
      const vStepArr = [vaStep, vbStep, vcStep];
      for (let p = 0; p < 3; p++) {
        const vFrom = swState.fromIdx >= 0 ? (vStepArr[p]![swState.fromIdx] ?? 0) : 0;
        const vTo = swState.toIdx >= 0 ? (vStepArr[p]![swState.toIdx] ?? 0) : 0;
        const vDiff = vFrom - vTo;
        const iPrev = k > 0 ? (phaseCurBufs[p]![k - 1] ?? 0) : 0;
        const nextClosed = swState.phaseClosed[p] ? iPrev > 1e-6 || vDiff > 0.7 : vDiff > 0.7;
        if (nextClosed !== swState.phaseClosed[p]) {
          swState.phaseClosed[p] = nextClosed;
          switchingEvents++;
          if (enableCda) cdaCounter = 2;
        }
      }
      swState.currentClosed = swState.phaseClosed[0] || swState.phaseClosed[1] || swState.phaseClosed[2];
    } else if (poleTimes) {
      for (let p = 0; p < 3; p++) {
        const actionT = poleTimes[p]!;
        const desiredClosed = t >= actionT ? !initClosed : initClosed;
        let nextClosed = desiredClosed;
        let zeroCrossAlpha: number | undefined;
        if (swState.phaseClosed[p] && !desiredClosed) {
          const zc = evaluateZeroCrossOpening(p);
          if (!zc.canOpen) {
            nextClosed = true;
          } else if (swState.sw.waitForCurrentZero) {
            zeroCrossAlpha = zc.alpha;
          }
        }
        if (nextClosed !== swState.phaseClosed[p]) {
          swState.phaseClosed[p] = nextClosed;
          switchingEvents++;
          if (enableCda) {
            cdaCounter = 2; // Trigger 2 steps of CDA damping
          }
          if (enableSwitchingInterpolation) {
            const tPrev = k > 0 ? time[k - 1]! : t - timeStepSec;
            const rawAlpha = zeroCrossAlpha ?? (actionT - tPrev) / timeStepSec;
            const alpha = rawAlpha > 0.01 && rawAlpha < 0.99 ? rawAlpha : 0.5;
            interpolatedZeroCrossings++;
            if (swState.fromIdx >= 0) switchedBusInterpolation.set(swState.fromIdx, alpha);
            if (swState.toIdx >= 0) switchedBusInterpolation.set(swState.toIdx, alpha);
          }
        }
      }
      swState.currentClosed = swState.phaseClosed[0] || swState.phaseClosed[1] || swState.phaseClosed[2];
    } else {
      const overrideClosed = csmfBreakerOverrides.get(swState.sw.id);
      const actionT = swState.sw.actionTimeSec;
      const desiredClosed = overrideClosed !== undefined ? overrideClosed : t >= actionT ? !initClosed : initClosed;
      let anyToggled = false;
      let toggledZeroAlpha: number | undefined;
      for (let p = 0; p < 3; p++) {
        let nextClosed = desiredClosed;
        if (swState.phaseClosed[p] && !desiredClosed) {
          const zc = evaluateZeroCrossOpening(p);
          if (!zc.canOpen) {
            nextClosed = true;
          } else if (swState.sw.waitForCurrentZero) {
            toggledZeroAlpha = zc.alpha;
          }
        }
        if (nextClosed !== swState.phaseClosed[p]) {
          swState.phaseClosed[p] = nextClosed;
          anyToggled = true;
        }
      }
      if (anyToggled) {
        switchingEvents++;
        if (enableCda) {
          cdaCounter = 2;
        }
        if (enableSwitchingInterpolation) {
          const tPrev = k > 0 ? time[k - 1]! : t - timeStepSec;
          const rawAlpha = toggledZeroAlpha ?? (actionT - tPrev) / timeStepSec;
          const alpha = rawAlpha > 0.01 && rawAlpha < 0.99 ? rawAlpha : 0.5;
          interpolatedZeroCrossings++;
          if (swState.fromIdx >= 0) switchedBusInterpolation.set(swState.fromIdx, alpha);
          if (swState.toIdx >= 0) switchedBusInterpolation.set(swState.toIdx, alpha);
        }
      }
      swState.currentClosed = swState.phaseClosed[0] || swState.phaseClosed[1] || swState.phaseClosed[2];
    }
  }

  return { cdaCounter, switchingEvents, interpolatedZeroCrossings };
}

/**
 * Computes Backward-Euler (`dt/2`) companion history currents for a branch from a known terminal state
 * `(curA, curB, curC)`, branch drop `(dvA, dvB, dvC)`, and capacitor voltage `(br.vCapA/B/C)`.
 */
function setCompanionBeHistory(
  br: CompanionBranch,
  curA: number,
  curB: number,
  curC: number,
  dvA: number,
  dvB: number,
  dvC: number,
  dt: number,
): void {
  if (br.isSeriesRlc) {
    const rL1 = (2.0 * br.lHenry) / dt;
    const g1 = br.gEq1 ?? br.gEq;
    const vcA = br.vCapA ?? 0.0;
    const vcB = br.vCapB ?? 0.0;
    const vcC = br.vCapC ?? 0.0;
    if (br.hasZeroSeqSeries) {
      const rL0 = (2.0 * (br.l0Henry ?? br.lHenry)) / dt;
      const g0 = br.gEq0 ?? g1;
      const i0 = (curA + curB + curC) / 3.0;
      const vc0 = (vcA + vcB + vcC) / 3.0;
      const h0 = g0 * (rL0 * i0 - vc0);
      br.iHistA = g1 * (rL1 * (curA - i0) - (vcA - vc0)) + h0;
      br.iHistB = g1 * (rL1 * (curB - i0) - (vcB - vc0)) + h0;
      br.iHistC = g1 * (rL1 * (curC - i0) - (vcC - vc0)) + h0;
    } else {
      br.iHistA = g1 * (rL1 * curA - vcA);
      br.iHistB = g1 * (rL1 * curB - vcB);
      br.iHistC = g1 * (rL1 * curC - vcC);
    }
    return;
  }
  if (br.vCoeffHist < 0) {
    br.iHistA = -br.gEq * (dvA - br.rOhm * curA);
    br.iHistB = -br.gEq * (dvB - br.rOhm * curB);
    br.iHistC = -br.gEq * (dvC - br.rOhm * curC);
    return;
  }
  if (br.gMut !== 0 && (br.l0Henry !== undefined || br.r0Ohm !== undefined)) {
    const L0 = br.l0Henry ?? br.lHenry;
    const R0 = br.r0Ohm ?? br.rOhm;
    const alphaBe0 = L0 > 0.0 ? L0 / Math.max(1e-12, L0 + 0.5 * R0 * dt) : 0.0;
    const i0 = (curA + curB + curC) / 3.0;
    const h0 = alphaBe0 * i0;
    br.iHistA = br.alphaBe * (curA - i0) + h0;
    br.iHistB = br.alphaBe * (curB - i0) + h0;
    br.iHistC = br.alphaBe * (curC - i0) + h0;
    return;
  }
  br.iHistA = br.alphaBe * curA;
  br.iHistB = br.alphaBe * curB;
  br.iHistC = br.alphaBe * curC;
}

/**
 * Advances a companion branch state and writes its next-step history current (Trapezoidal, Backward-Euler,
 * BE sub-step 2 -> Trapezoidal, or linear switching interpolation).
 */
export function advanceCompanionBranchHistory(
  br: CompanionBranch,
  dvA: number,
  dvB: number,
  dvC: number,
  curA: number,
  curB: number,
  curC: number,
  dt: number,
  mode: "trap" | "be" | "be2trap" | "interp",
  interpAlpha: number = 1.0,
): void {
  if (br.isSeriesRlc) {
    const r1 = br.rOhm;
    const l1 = br.lHenry;
    const c1 = br.cFarad;
    const rL1 = (2.0 * l1) / dt;
    const rC1 = dt / (2.0 * Math.max(1e-18, c1));
    const g1 = br.gEq1 ?? br.gEq;
    const vcOldA = br.vCapA ?? 0.0;
    const vcOldB = br.vCapB ?? 0.0;
    const vcOldC = br.vCapC ?? 0.0;
    const ipOldA = br.iPrevA ?? 0.0;
    const ipOldB = br.iPrevB ?? 0.0;
    const ipOldC = br.iPrevC ?? 0.0;

    // BE half-step uses vCap_new = vCap_old + (dt/2C) * i_new = vCap_old + rC * cur;
    // Trapezoidal uses vCap_new = vCap_old + (dt/2C) * (i_new + i_old) = vCap_old + rC * (cur + ipOld).
    const useBeCap = mode === "be" || mode === "be2trap";

    if (br.hasZeroSeqSeries) {
      const r0 = br.r0Ohm ?? r1;
      const l0 = br.l0Henry ?? l1;
      const c0 = br.c0Farad ?? c1;
      const rL0 = (2.0 * l0) / dt;
      const rC0 = dt / (2.0 * Math.max(1e-18, c0));
      const g0 = br.gEq0 ?? g1;

      const dv0 = (dvA + dvB + dvC) / 3.0;
      const cur0 = (curA + curB + curC) / 3.0;
      const vcOld0 = (vcOldA + vcOldB + vcOldC) / 3.0;
      const ipOld0 = (ipOldA + ipOldB + ipOldC) / 3.0;
      const vcNew0 = useBeCap ? vcOld0 + rC0 * cur0 : vcOld0 + rC0 * (cur0 + ipOld0);

      const vcNewA =
        vcNew0 + (vcOldA - vcOld0 + (useBeCap ? rC1 * (curA - cur0) : rC1 * (curA - cur0 + (ipOldA - ipOld0))));
      const vcNewB =
        vcNew0 + (vcOldB - vcOld0 + (useBeCap ? rC1 * (curB - cur0) : rC1 * (curB - cur0 + (ipOldB - ipOld0))));
      const vcNewC =
        vcNew0 + (vcOldC - vcOld0 + (useBeCap ? rC1 * (curC - cur0) : rC1 * (curC - cur0 + (ipOldC - ipOld0))));
      br.vCapA = vcNewA;
      br.vCapB = vcNewB;
      br.vCapC = vcNewC;
      br.iPrevA = curA;
      br.iPrevB = curB;
      br.iPrevC = curC;

      if (mode === "be") {
        setCompanionBeHistory(br, curA, curB, curC, dvA, dvB, dvC, dt);
        return;
      }
      const hist0 = l0 > 0 ? g0 * (dv0 + (rL0 - r0 - rC0) * cur0 - 2.0 * vcNew0) : -g0 * (vcNew0 + rC0 * cur0);
      const calcTrap1 = (dvP: number, curP: number, vcP: number) =>
        l1 > 0
          ? g1 * (dvP - dv0 + (rL1 - r1 - rC1) * (curP - cur0) - 2.0 * (vcP - vcNew0))
          : -g1 * (vcP - vcNew0 + rC1 * (curP - cur0));
      const tA = calcTrap1(dvA, curA, vcNewA) + hist0;
      const tB = calcTrap1(dvB, curB, vcNewB) + hist0;
      const tC = calcTrap1(dvC, curC, vcNewC) + hist0;
      if (mode === "interp") {
        const beH0 = g0 * (rL0 * cur0 - vcNew0);
        const beA = g1 * (rL1 * (curA - cur0) - (vcNewA - vcNew0)) + beH0;
        const beB = g1 * (rL1 * (curB - cur0) - (vcNewB - vcNew0)) + beH0;
        const beC = g1 * (rL1 * (curC - cur0) - (vcNewC - vcNew0)) + beH0;
        br.iHistA = (1.0 - interpAlpha) * beA + interpAlpha * tA;
        br.iHistB = (1.0 - interpAlpha) * beB + interpAlpha * tB;
        br.iHistC = (1.0 - interpAlpha) * beC + interpAlpha * tC;
      } else {
        br.iHistA = tA;
        br.iHistB = tB;
        br.iHistC = tC;
      }
      return;
    }

    const vcNewA = useBeCap ? vcOldA + rC1 * curA : vcOldA + rC1 * (curA + ipOldA);
    const vcNewB = useBeCap ? vcOldB + rC1 * curB : vcOldB + rC1 * (curB + ipOldB);
    const vcNewC = useBeCap ? vcOldC + rC1 * curC : vcOldC + rC1 * (curC + ipOldC);
    br.vCapA = vcNewA;
    br.vCapB = vcNewB;
    br.vCapC = vcNewC;
    br.iPrevA = curA;
    br.iPrevB = curB;
    br.iPrevC = curC;

    if (mode === "be") {
      br.iHistA = g1 * (rL1 * curA - vcNewA);
      br.iHistB = g1 * (rL1 * curB - vcNewB);
      br.iHistC = g1 * (rL1 * curC - vcNewC);
      return;
    }

    const calcTrap = (dvP: number, curP: number, vcP: number) =>
      l1 > 0 ? g1 * (dvP + (rL1 - r1 - rC1) * curP - 2.0 * vcP) : -g1 * (vcP + rC1 * curP);
    const tA = calcTrap(dvA, curA, vcNewA);
    const tB = calcTrap(dvB, curB, vcNewB);
    const tC = calcTrap(dvC, curC, vcNewC);
    if (mode === "interp") {
      const beA = g1 * (rL1 * curA - vcNewA);
      const beB = g1 * (rL1 * curB - vcNewB);
      const beC = g1 * (rL1 * curC - vcNewC);
      br.iHistA = (1.0 - interpAlpha) * beA + interpAlpha * tA;
      br.iHistB = (1.0 - interpAlpha) * beB + interpAlpha * tB;
      br.iHistC = (1.0 - interpAlpha) * beC + interpAlpha * tC;
    } else {
      br.iHistA = tA;
      br.iHistB = tB;
      br.iHistC = tC;
    }
    return;
  }

  if (mode === "be") {
    setCompanionBeHistory(br, curA, curB, curC, dvA, dvB, dvC, dt);
    return;
  }

  const iHistTrapA =
    br.alphaHist * curA + br.alphaMutHist * (curB + curC) + br.vCoeffHist * (br.gEq * dvA + br.gMut * (dvB + dvC));
  const iHistTrapB =
    br.alphaHist * curB + br.alphaMutHist * (curA + curC) + br.vCoeffHist * (br.gEq * dvB + br.gMut * (dvA + dvC));
  const iHistTrapC =
    br.alphaHist * curC + br.alphaMutHist * (curA + curB) + br.vCoeffHist * (br.gEq * dvC + br.gMut * (dvA + dvB));

  if (mode === "interp") {
    const iHistBeA = br.vCoeffHist < 0 ? -br.gEq * (dvA - br.rOhm * curA) : br.alphaBe * curA;
    const iHistBeB = br.vCoeffHist < 0 ? -br.gEq * (dvB - br.rOhm * curB) : br.alphaBe * curB;
    const iHistBeC = br.vCoeffHist < 0 ? -br.gEq * (dvC - br.rOhm * curC) : br.alphaBe * curC;
    br.iHistA = (1.0 - interpAlpha) * iHistBeA + interpAlpha * iHistTrapA;
    br.iHistB = (1.0 - interpAlpha) * iHistBeB + interpAlpha * iHistTrapB;
    br.iHistC = (1.0 - interpAlpha) * iHistBeC + interpAlpha * iHistTrapC;
  } else {
    br.iHistA = iHistTrapA;
    br.iHistB = iHistTrapB;
    br.iHistC = iHistTrapC;
  }
}

/**
 * Executes Marti–Lin Critical Damping Adjustment (CDA) Sub-step 1 (`t_prev -> t_prev + 0.5*dt`)
 * using Backward Euler with `dt/2`, and prepares Backward-Euler `dt/2` history currents so the
 * main nodal solve executes Sub-step 2 (`t_prev + 0.5*dt -> t_k`). Because two consecutive `dt/2`
 * Backward-Euler sub-steps match the main grid step `dt`, step `k+1` resumes normal Trapezoidal
 * stepping directly without doubling `L` or `C`.
 */
export function executeCdaHalfStep(
  ctx: EmtSwitchingContext,
  t: number,
  k: number,
  anyFaultActive: boolean,
  mmcRuntimeStates: readonly MmcRuntimeState[],
  loopState?: EmtSolveLoopState,
): void {
  const { stampCtx, timeStepSec, vaStep, vbStep, vcStep } = ctx;
  const { mat, companionBranches, busSources } = stampCtx;
  const tHalf = t - 0.5 * timeStepSec;
  const vaPrev = loopState ? loopState.vaPrevStep : vaStep;
  const vbPrev = loopState ? loopState.vbPrevStep : vbStep;
  const vcPrev = loopState ? loopState.vcPrevStep : vcStep;

  // Sub-step 1 setup: convert companion branches from t_{k-1} state to Backward-Euler (dt/2) history
  for (const br of companionBranches) {
    const [dvPrevA, dvPrevB, dvPrevC] = computeCompanionDrop(br, mat.v3Step, vaPrev, vbPrev, vcPrev, false);
    const curPrevA = k > 0 ? br.ia[k - 1]! : 0.0;
    const curPrevB = k > 0 ? br.ib[k - 1]! : 0.0;
    const curPrevC = k > 0 ? br.ic[k - 1]! : 0.0;
    setCompanionBeHistory(br, curPrevA, curPrevB, curPrevC, dvPrevA, dvPrevB, dvPrevC, timeStepSec);
  }
  for (const [bIdx, srcs] of busSources.entries()) {
    for (const s of srcs) {
      const lSrc = s.lSrc ?? 0;
      if (lSrc > 0 && k > 0 && s.lastStep !== k) {
        const rSrc = s.rSrc ?? 0;
        const curA = s.gSrc * ((s.prevEA ?? 0) - (vaPrev[bIdx] ?? 0)) + (s.iHistA ?? 0);
        const curB = s.gSrc * ((s.prevEB ?? 0) - (vbPrev[bIdx] ?? 0)) + (s.iHistB ?? 0);
        const curC = s.gSrc * ((s.prevEC ?? 0) - (vcPrev[bIdx] ?? 0)) + (s.iHistC ?? 0);
        const alphaBeSrc = lSrc / Math.max(1e-12, lSrc + 0.5 * rSrc * timeStepSec);
        s.iHistA = alphaBeSrc * curA;
        s.iHistB = alphaBeSrc * curB;
        s.iHistC = alphaBeSrc * curC;
        s.lastStep = k;
      }
    }
  }

  // Solve Sub-step 1 at tHalf = t_{k-1} + 0.5*dt
  assembleDynamicInjections(stampCtx, tHalf, k, false, anyFaultActive, mmcRuntimeStates);
  solveFromLU3Phase(mat, mat.LU3, mat.piv3, mat.J3, mat.v3Step);

  // Advance Sub-step 1 states and emit Backward-Euler (dt/2) history for Sub-step 2 (tHalf -> t)
  for (const br of companionBranches) {
    const [dvA, dvB, dvC] = computeCompanionDrop(br, mat.v3Step, vaStep, vbStep, vcStep, true);
    const curA = br.gEq * dvA + br.gMut * (dvB + dvC) + br.iHistA;
    const curB = br.gEq * dvB + br.gMut * (dvA + dvC) + br.iHistB;
    const curC = br.gEq * dvC + br.gMut * (dvA + dvB) + br.iHistC;
    advanceCompanionBranchHistory(br, dvA, dvB, dvC, curA, curB, curC, timeStepSec, "be");
  }
  for (const [bIdx, srcs] of busSources.entries()) {
    for (const s of srcs) {
      const lSrc = s.lSrc ?? 0;
      if (lSrc > 0) {
        const rSrc = s.rSrc ?? 0;
        const [eaHalf, ebHalf, ecHalf] = evalBusSourceEmf(s, tHalf);
        const curA = s.gSrc * (eaHalf - (mat.v3Step[3 * bIdx + 0] ?? 0)) + (s.iHistA ?? 0);
        const curB = s.gSrc * (ebHalf - (mat.v3Step[3 * bIdx + 1] ?? 0)) + (s.iHistB ?? 0);
        const curC = s.gSrc * (ecHalf - (mat.v3Step[3 * bIdx + 2] ?? 0)) + (s.iHistC ?? 0);
        const alphaBeSrc = lSrc / Math.max(1e-12, lSrc + 0.5 * rSrc * timeStepSec);
        s.iHistA = alphaBeSrc * curA;
        s.iHistB = alphaBeSrc * curB;
        s.iHistC = alphaBeSrc * curC;
        s.lastStep = k;
      }
    }
  }
}

/**
 * Executes switching rollback double-interpolation when topology toggled sub-step at `t_sw = tPrev + alpha * dt`.
 * Returns `true` if a pre-switch solution was computed into `loopState.vPreStep3`.
 * Operates cleanly from `loopState.preStepBranchHist` and is mutually exclusive with CDA on the same switching event.
 */
export function executeSwitchingRollbackInterpolation(
  ctx: EmtSwitchingContext,
  t: number,
  k: number,
  prevTopoKey: string,
  topoKey: string,
  anyFaultActive: boolean,
  mmcRuntimeStates: readonly MmcRuntimeState[],
  switchedBusInterpolation: ReadonlyMap<number, number>,
  loopState: EmtSolveLoopState,
): boolean {
  const { nBuses, timeStepSec, enableSwitchingInterpolation, stampCtx, vaStep, vbStep, vcStep } = ctx;
  const { mat, companionBranches } = stampCtx;
  if (
    k <= 0 ||
    switchedBusInterpolation.size === 0 ||
    !enableSwitchingInterpolation ||
    prevTopoKey === "" ||
    prevTopoKey === topoKey
  ) {
    return false;
  }

  const prevEntry = mat.luCache.get(prevTopoKey);
  if (!prevEntry) return false;

  const { vaPrevStep, vbPrevStep, vcPrevStep, vPreStep3, preStepBranchHist } = loopState;
  const hasSnap = preStepBranchHist.length >= companionBranches.length * 9;
  if (hasSnap) {
    for (let bi = 0; bi < companionBranches.length; bi++) {
      const br = companionBranches[bi]!;
      const off = bi * 9;
      br.iHistA = preStepBranchHist[off + 0]!;
      br.iHistB = preStepBranchHist[off + 1]!;
      br.iHistC = preStepBranchHist[off + 2]!;
      if (br.isSeriesRlc) {
        br.vCapA = preStepBranchHist[off + 3]!;
        br.vCapB = preStepBranchHist[off + 4]!;
        br.vCapC = preStepBranchHist[off + 5]!;
        br.iPrevA = preStepBranchHist[off + 6]!;
        br.iPrevB = preStepBranchHist[off + 7]!;
        br.iPrevC = preStepBranchHist[off + 8]!;
      }
    }
  }

  assembleDynamicInjections(stampCtx, t, k, false, anyFaultActive, mmcRuntimeStates);
  solveWithCachedLu(prevEntry, mat.J3, vPreStep3, mat.nPhaseNodes);

  // Average sub-step switching fraction alpha across active switching events on step k
  let alphaSum = 0.0;
  let alphaCnt = 0;
  for (const a of switchedBusInterpolation.values()) {
    alphaSum += a;
    alphaCnt++;
  }
  const alphaSw = alphaCnt > 0 ? alphaSum / alphaCnt : 0.5;
  const tSw = t - (1.0 - alphaSw) * timeStepSec;

  // Interpolate network node voltages at t_sw = (1 - alpha)*t_{k-1} + alpha*t_k
  for (let i = 0; i < nBuses; i++) {
    mat.v3Step[3 * i + 0] = (1.0 - alphaSw) * vaPrevStep[i]! + alphaSw * vPreStep3[3 * i + 0]!;
    mat.v3Step[3 * i + 1] = (1.0 - alphaSw) * vbPrevStep[i]! + alphaSw * vPreStep3[3 * i + 1]!;
    mat.v3Step[3 * i + 2] = (1.0 - alphaSw) * vcPrevStep[i]! + alphaSw * vPreStep3[3 * i + 2]!;
  }

  // Roll companion branch histories cleanly from pre-step state to the switching instant t_sw
  for (let bi = 0; bi < companionBranches.length; bi++) {
    const br = companionBranches[bi]!;
    const preA = hasSnap ? preStepBranchHist[bi * 9 + 0]! : br.iHistA;
    const preB = hasSnap ? preStepBranchHist[bi * 9 + 1]! : br.iHistB;
    const preC = hasSnap ? preStepBranchHist[bi * 9 + 2]! : br.iHistC;
    const [dvA, dvB, dvC] = computeCompanionDrop(br, mat.v3Step, vaStep, vbStep, vcStep, true);
    const curA = br.gEq * dvA + br.gMut * (dvB + dvC) + preA;
    const curB = br.gEq * dvB + br.gMut * (dvA + dvC) + preB;
    const curC = br.gEq * dvC + br.gMut * (dvA + dvB) + preC;
    if (br.isSeriesRlc) {
      const vcOldA = hasSnap ? preStepBranchHist[bi * 9 + 3]! : (br.vCapA ?? 0);
      const vcOldB = hasSnap ? preStepBranchHist[bi * 9 + 4]! : (br.vCapB ?? 0);
      const vcOldC = hasSnap ? preStepBranchHist[bi * 9 + 5]! : (br.vCapC ?? 0);
      advanceCompanionBranchHistory(br, dvA, dvB, dvC, curA, curB, curC, timeStepSec, "trap");
      br.vCapA = (1.0 - alphaSw) * vcOldA + alphaSw * (br.vCapA ?? vcOldA);
      br.vCapB = (1.0 - alphaSw) * vcOldB + alphaSw * (br.vCapB ?? vcOldB);
      br.vCapC = (1.0 - alphaSw) * vcOldC + alphaSw * (br.vCapC ?? vcOldC);
      br.iHistA = (1.0 - alphaSw) * preA + alphaSw * br.iHistA;
      br.iHistB = (1.0 - alphaSw) * preB + alphaSw * br.iHistB;
      br.iHistC = (1.0 - alphaSw) * preC + alphaSw * br.iHistC;
    } else {
      const iHistSwA =
        br.alphaHist * curA + br.alphaMutHist * (curB + curC) + br.vCoeffHist * (br.gEq * dvA + br.gMut * (dvB + dvC));
      const iHistSwB =
        br.alphaHist * curB + br.alphaMutHist * (curA + curC) + br.vCoeffHist * (br.gEq * dvB + br.gMut * (dvA + dvC));
      const iHistSwC =
        br.alphaHist * curC + br.alphaMutHist * (curA + curB) + br.vCoeffHist * (br.gEq * dvC + br.gMut * (dvA + dvB));
      br.iHistA = (1.0 - alphaSw) * preA + alphaSw * iHistSwA;
      br.iHistB = (1.0 - alphaSw) * preB + alphaSw * iHistSwB;
      br.iHistC = (1.0 - alphaSw) * preC + alphaSw * iHistSwC;
    }
  }

  // Half-step resynchronization injection at t_sw -> t_k
  assembleDynamicInjections(stampCtx, tSw, k, false, anyFaultActive, mmcRuntimeStates);
  return true;
}

/**
 * Updates Dommel companion branch currents & histories, plus Bergeron, ULM, and N-conductor ULM
 * distributed transmission line ring buffers and terminal currents.
 */
export function updateCompanionBranchesAndLines(
  ctx: EmtSwitchingContext,
  k: number,
  isCdaActive: boolean,
  switchedBusInterpolation: ReadonlyMap<number, number>,
  executedCdaHalfStepThisStep: boolean = false,
): void {
  const { timeStepSec, enableSwitchingInterpolation, vaStep, vbStep, vcStep, branchPhaseCurrents, stampCtx } = ctx;
  const { mat, companionBranches, bergeronLines, ulmLines, nUlmLines } = stampCtx;

  for (const br of companionBranches) {
    const [dvA, dvB, dvC] = computeCompanionDrop(br, mat.v3Step, vaStep, vbStep, vcStep, false);

    const curA = br.gEq * dvA + br.gMut * (dvB + dvC) + br.iHistA;
    const curB = br.gEq * dvB + br.gMut * (dvA + dvC) + br.iHistB;
    const curC = br.gEq * dvC + br.gMut * (dvA + dvB) + br.iHistC;
    br.ia[k] = curA;
    br.ib[k] = curB;
    br.ic[k] = curC;

    if (executedCdaHalfStepThisStep) {
      // Sub-step 2 (BE dt/2 from tHalf -> t_k) has just landed on t_k: advance vCap with BE and emit
      // standard Trapezoidal history so step k+1 resumes trapezoidal integration without doubling L or C.
      advanceCompanionBranchHistory(br, dvA, dvB, dvC, curA, curB, curC, timeStepSec, "be2trap");
    } else {
      const interpAlpha = switchedBusInterpolation.get(br.fromIdx) ?? switchedBusInterpolation.get(br.toIdx);
      if (interpAlpha !== undefined && enableSwitchingInterpolation) {
        advanceCompanionBranchHistory(br, dvA, dvB, dvC, curA, curB, curC, timeStepSec, "interp", interpAlpha);
      } else if (isCdaActive) {
        advanceCompanionBranchHistory(br, dvA, dvB, dvC, curA, curB, curC, timeStepSec, "be");
      } else {
        advanceCompanionBranchHistory(br, dvA, dvB, dvC, curA, curB, curC, timeStepSec, "trap");
      }
    }
  }

  // Update Bergeron / FDPM distributed line ring buffers and terminal currents
  for (const bl of bergeronLines) {
    const { ptr, bufLen, gBerg } = bl;
    const { iHistKmA, iHistKmB, iHistKmC, iHistMkA, iHistMkB, iHistMkC } = computeLineHistoryCurrents(bl, true);

    const vkA = bl.fromIdx >= 0 ? vaStep[bl.fromIdx]! : 0.0;
    const vkB = bl.fromIdx >= 0 ? vbStep[bl.fromIdx]! : 0.0;
    const vkC = bl.fromIdx >= 0 ? vcStep[bl.fromIdx]! : 0.0;

    const vmA = bl.toIdx >= 0 ? vaStep[bl.toIdx]! : 0.0;
    const vmB = bl.toIdx >= 0 ? vbStep[bl.toIdx]! : 0.0;
    const vmC = bl.toIdx >= 0 ? vcStep[bl.toIdx]! : 0.0;

    let ikmA: number;
    let ikmB: number;
    let ikmC: number;
    let imkA: number;
    let imkB: number;
    let imkC: number;

    if (bl.hasModal) {
      const ONE_OVER_3 = 1.0 / 3.0;
      const ONE_OVER_SQRT3 = 1.0 / Math.sqrt(3.0);

      ikmA = bl.gSelf * vkA + bl.gMutual * (vkB + vkC) + iHistKmA;
      ikmB = bl.gSelf * vkB + bl.gMutual * (vkA + vkC) + iHistKmB;
      ikmC = bl.gSelf * vkC + bl.gMutual * (vkA + vkB) + iHistKmC;

      imkA = bl.gSelf * vmA + bl.gMutual * (vmB + vmC) + iHistMkA;
      imkB = bl.gSelf * vmB + bl.gMutual * (vmA + vmC) + iHistMkB;
      imkC = bl.gSelf * vmC + bl.gMutual * (vmA + vmB) + iHistMkC;

      bl.vkBufA[ptr] = ONE_OVER_3 * (vkA + vkB + vkC);
      bl.vkBufB[ptr] = ONE_OVER_3 * (2.0 * vkA - vkB - vkC);
      bl.vkBufC[ptr] = ONE_OVER_SQRT3 * (vkB - vkC);

      bl.vmBufA[ptr] = ONE_OVER_3 * (vmA + vmB + vmC);
      bl.vmBufB[ptr] = ONE_OVER_3 * (2.0 * vmA - vmB - vmC);
      bl.vmBufC[ptr] = ONE_OVER_SQRT3 * (vmB - vmC);

      bl.ikmBufA[ptr] = ONE_OVER_3 * (ikmA + ikmB + ikmC);
      bl.ikmBufB[ptr] = ONE_OVER_3 * (2.0 * ikmA - ikmB - ikmC);
      bl.ikmBufC[ptr] = ONE_OVER_SQRT3 * (ikmB - ikmC);

      bl.imkBufA[ptr] = ONE_OVER_3 * (imkA + imkB + imkC);
      bl.imkBufB[ptr] = ONE_OVER_3 * (2.0 * imkA - imkB - imkC);
      bl.imkBufC[ptr] = ONE_OVER_SQRT3 * (imkB - imkC);
    } else {
      ikmA = gBerg * vkA + iHistKmA;
      ikmB = gBerg * vkB + iHistKmB;
      ikmC = gBerg * vkC + iHistKmC;

      imkA = gBerg * vmA + iHistMkA;
      imkB = gBerg * vmB + iHistMkB;
      imkC = gBerg * vmC + iHistMkC;

      bl.vkBufA[ptr] = vkA;
      bl.vkBufB[ptr] = vkB;
      bl.vkBufC[ptr] = vkC;
      bl.vmBufA[ptr] = vmA;
      bl.vmBufB[ptr] = vmB;
      bl.vmBufC[ptr] = vmC;

      bl.ikmBufA[ptr] = ikmA;
      bl.ikmBufB[ptr] = ikmB;
      bl.ikmBufC[ptr] = ikmC;
      bl.imkBufA[ptr] = imkA;
      bl.imkBufB[ptr] = imkB;
      bl.imkBufC[ptr] = imkC;
    }

    bl.ia[k] = ikmA;
    bl.ib[k] = ikmB;
    bl.ic[k] = ikmC;
    bl.ptr = (ptr + 1) % bufLen;
  }

  // Update Universal Line Model (ULM) distributed line ring buffers and terminal currents
  for (const ulm of ulmLines) {
    const vkA = ulm.fromIdx >= 0 ? vaStep[ulm.fromIdx]! : 0.0;
    const vkB = ulm.fromIdx >= 0 ? vbStep[ulm.fromIdx]! : 0.0;
    const vkC = ulm.fromIdx >= 0 ? vcStep[ulm.fromIdx]! : 0.0;
    const vmA = ulm.toIdx >= 0 ? vaStep[ulm.toIdx]! : 0.0;
    const vmB = ulm.toIdx >= 0 ? vbStep[ulm.toIdx]! : 0.0;
    const vmC = ulm.toIdx >= 0 ? vcStep[ulm.toIdx]! : 0.0;

    const curA = ulm.gEq[0]! * vkA + ulm.gEq[1]! * vkB + ulm.gEq[2]! * vkC + ulm.iHistK[0]!;
    const curB = ulm.gEq[3]! * vkA + ulm.gEq[4]! * vkB + ulm.gEq[5]! * vkC + ulm.iHistK[1]!;
    const curC = ulm.gEq[6]! * vkA + ulm.gEq[7]! * vkB + ulm.gEq[8]! * vkC + ulm.iHistK[2]!;

    const curBufs = branchPhaseCurrents.get(ulm.id);
    if (curBufs) {
      curBufs.a[k] = curA;
      curBufs.b[k] = curB;
      curBufs.c[k] = curC;
    }

    stepUlmLine(ulm, vkA, vkB, vkC, vmA, vmB, vmC, true);
  }

  for (const nu of nUlmLines) {
    nu.vK.fill(0);
    nu.vM.fill(0);
    if (nu.fromIdx >= 0) {
      nu.vK[0] = vaStep[nu.fromIdx]!;
      if (nu.model.nCond > 1) nu.vK[1] = vbStep[nu.fromIdx]!;
      if (nu.model.nCond > 2) nu.vK[2] = vcStep[nu.fromIdx]!;
    }
    if (nu.toIdx >= 0) {
      nu.vM[0] = vaStep[nu.toIdx]!;
      if (nu.model.nCond > 1) nu.vM[1] = vbStep[nu.toIdx]!;
      if (nu.model.nCond > 2) nu.vM[2] = vcStep[nu.toIdx]!;
    }
    const nCond = nu.model.nCond;
    let curA = nu.model.iHistK[0] ?? 0;
    let curB = nCond > 1 ? (nu.model.iHistK[1] ?? 0) : 0;
    let curC = nCond > 2 ? (nu.model.iHistK[2] ?? 0) : 0;
    for (let c = 0; c < nCond; c++) {
      curA += (nu.model.gEq[0 * nCond + c] ?? 0) * nu.vK[c]!;
      if (nCond > 1) curB += (nu.model.gEq[1 * nCond + c] ?? 0) * nu.vK[c]!;
      if (nCond > 2) curC += (nu.model.gEq[2 * nCond + c] ?? 0) * nu.vK[c]!;
    }
    const curBufs = branchPhaseCurrents.get(nu.id);
    if (curBufs) {
      curBufs.a[k] = curA;
      curBufs.b[k] = curB;
      curBufs.c[k] = curC;
    }
    stepNConductorUlm(nu.model, nu.vK, nu.vM, true);
  }
}

/**
 * Records per-phase currents through all switch / breaker elements at step `k`.
 */
export function updateSwitchCurrents(
  switchStates: readonly SwitchState[],
  vaStep: Float64Array,
  vbStep: Float64Array,
  vcStep: Float64Array,
  k: number,
): void {
  for (const swState of switchStates) {
    const { fromIdx, toIdx, ia, ib, ic } = swState;
    const currentArrays = [ia, ib, ic];
    for (let p = 0; p < 3; p++) {
      const isClosed = swState.phaseClosed[p];
      const rSw = isClosed
        ? Math.max(swState.sw.rClosedOhm || 1e-3, 1e-4)
        : Math.min(Math.max(swState.sw.rOpenOhm || 1e6, 1e3), 1e8);
      const gSw = 1.0 / rSw;
      const vFrom = fromIdx >= 0 ? (p === 0 ? vaStep[fromIdx]! : p === 1 ? vbStep[fromIdx]! : vcStep[fromIdx]!) : 0;
      const vTo = toIdx >= 0 ? (p === 0 ? vaStep[toIdx]! : p === 1 ? vbStep[toIdx]! : vcStep[toIdx]!) : 0;
      currentArrays[p]![k] = gSw * (vFrom - vTo);
    }
  }
}
