// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  OFF_CON,
  clamp,
  evalQuadraticSat,
  getCon,
  getIo,
  getState,
  setDState,
  setIo,
  setSlotMeta,
  setState,
} from "./blocks";

/**
 * State layout:
 *   0: delta (rotor angle rad)
 *   1: dOmega (rotor speed deviation rad/s)
 *   2: eqp (E'q transient EMF pu)
 *   3: psikd (subtransient d-axis flux linkage pu)
 *   4: edp (E'd transient EMF pu; 0 for GENSAL/GENSAE/GENSDO)
 *   5: psikq / slip (subtransient q-axis flux linkage or induction slip)
 *   24: cached Efd0 steady-state offset for flat-start field-current balance
 *   25: cached Pe0 steady-state electrical power
 *   26: cached V0 steady-state terminal voltage magnitude
 *   27: cached XaqIlq0 steady-state q-axis offset when X''q != X''d (GENDCO)
 */

@inline
function readXdppSafe(conPtr: usize, conCount: i32, rawIdx: i32, xdp: f64): f64 {
  const raw = getCon(conPtr, conCount, rawIdx, Math.min(0.2, xdp * 0.7));
  return clamp(raw > 1e-4 ? raw : xdp * 0.7, 0.02, Math.max(0.025, xdp - 1e-3));
}

@inline
function readXlSafe(conPtr: usize, conCount: i32, rawIdx: i32, xdpp: f64): f64 {
  const raw = getCon(conPtr, conCount, rawIdx, xdpp * 0.6);
  return clamp(raw, 0.0, xdpp - 1e-3);
}

/**
 * Initializes generator & rotating machine archetypes (`0..7`) in exact flat-start equilibrium.
 */
export function initGenerator(archetypeId: i32, slotPtr: usize, conCount: i32): i32 {
  const conPtr = slotPtr + OFF_CON;
  const eterm = Math.max(0.1, getIo(slotPtr, 0));
  const efd0 = getIo(slotPtr, 2);
  const pmech0 = getIo(slotPtr, 3);
  const vr = getIo(slotPtr, 4);
  const vi = getIo(slotPtr, 5);
  const theta0 = Math.atan2(vi, vr);
  const vSq = Math.max(1e-4, vr * vr + vi * vi);

  const isSalient: bool = archetypeId == 3;
  const td0p = Math.max(0.05, getCon(conPtr, conCount, 0, 6.0));
  const td0pp = Math.max(0.01, getCon(conPtr, conCount, 1, 0.035));
  const tq0p = isSalient ? 1.0 : Math.max(0.02, getCon(conPtr, conCount, 2, 1.0));
  const tq0pp = Math.max(0.01, getCon(conPtr, conCount, isSalient ? 2 : 3, 0.05));
  const xdp = Math.max(0.05, getCon(conPtr, conCount, archetypeId == 0 ? 1 : isSalient ? 7 : 8, 0.3));

  if (archetypeId >= 2 && archetypeId <= 4) {
    // Full 6th/5th-order Park d/q subtransient equilibrium initialization
    const xd = Math.max(xdp + 0.05, getCon(conPtr, conCount, isSalient ? 5 : 6, 1.8));
    const xq = Math.max(xdp * 0.8, getCon(conPtr, conCount, isSalient ? 6 : 7, isSalient ? 0.8 : 1.7));
    const xqp = isSalient ? xq : Math.max(xdp + 0.02, getCon(conPtr, conCount, 9, 0.55));
    const xdpp = readXdppSafe(conPtr, conCount, isSalient ? 8 : 10, xdp);
    const xl = readXlSafe(conPtr, conCount, isSalient ? 9 : 11, xdpp);
    const s10 = Math.max(0.0, getCon(conPtr, conCount, isSalient ? 10 : 12, 0.0));
    const s12 = Math.max(s10, getCon(conPtr, conCount, isSalient ? 11 : 13, 0.0));
    const kis = archetypeId == 4 ? Math.max(0.0, getCon(conPtr, conCount, 14, 0.05)) : 0.0;
    const rawXqpp = isSalient
      ? getCon(conPtr, conCount, 12, xdpp)
      : getCon(conPtr, conCount, 15, xdpp);
    const xqpp = isSalient
      ? Math.max(xl + 1e-3, rawXqpp > 1e-4 ? rawXqpp : xdpp)
      : clamp(rawXqpp > 1e-4 ? rawXqpp : xdpp, xl + 1e-3, xqp - 1e-4);
    const ra = Math.max(0.0, getCon(conPtr, conCount, isSalient ? 13 : 16, 0.0));

    // Steady-state reactive power seeded cleanly if not supplied externally
    const q0m = 0.0;
    // Iterate once with p0m = pmech0 - Ra*I^2 so Pe(t=0) == pmech0 identically
    let irM0 = (pmech0 * vr + q0m * vi) / vSq;
    let iiM0 = (pmech0 * vi - q0m * vr) / vSq;
    const iSq0 = irM0 * irM0 + iiM0 * iiM0;
    const p0m = pmech0 - ra * iSq0;
    irM0 = (p0m * vr + q0m * vi) / vSq;
    iiM0 = (p0m * vi - q0m * vr) / vSq;

    const psippR = vr + ra * irM0 - xdpp * iiM0;
    const psippI = vi + ra * iiM0 + xdpp * irM0;
    const absPsipp0 = Math.hypot(psippR, psippI);
    const iMag0 = Math.hypot(irM0, iiM0);
    const satArg0 = kis > 0.0 ? absPsipp0 + kis * iMag0 : absPsipp0;
    const dsat0 = evalQuadraticSat(satArg0, 1.0, s10, 1.2, s12);
    const satQScale = (xq - xl) / Math.max(1e-6, xd - xl);

    let delta0: f64;
    if (isSalient) {
      delta0 = Math.atan2(psippI + (xq - xqpp) * irM0, psippR - (xq - xqpp) * iiM0);
    } else {
      const aRot = Math.max(1e-6, absPsipp0 * (1.0 + dsat0 * satQScale));
      const bRot = iMag0 * (xqpp - xq);
      const angPsipp0 = Math.atan2(psippI, psippR);
      const angIt = Math.atan2(iiM0, irM0);
      const angDiff = angPsipp0 - angIt;
      delta0 = Math.atan((bRot * Math.cos(angDiff)) / (bRot * Math.sin(angDiff) - aRot)) + angPsipp0;
    }

    const cosD = Math.cos(delta0);
    const sinD = Math.sin(delta0);
    const psippd0 = psippR * cosD + psippI * sinD;
    const psippq0Pos = psippR * sinD - psippI * cosD;
    const id0Q = irM0 * sinD - iiM0 * cosD;
    const iq0Q = irM0 * cosD + iiM0 * sinD;

    const dGap = Math.max(1e-6, xdp - xl);
    const k3d = (xdpp - xl) / dGap;
    const k4d = (xdp - xdpp) / dGap;
    const k1d = ((xdp - xdpp) * (xd - xdp)) / (dGap * dGap);

    const psikd0 = psippd0 - k3d * (xdp - xl) * id0Q;
    const epq0 = psikd0 + (xdp - xl) * id0Q;

    let epd0: f64 = 0.0;
    let psikq0: f64 = psippq0Pos;
    let xaqIlq0: f64 = 0.0;
    let xadIfd0: f64;

    if (!isSalient) {
      const qGap = Math.max(1e-6, xqp - xl);
      const k3q = (xqpp - xl) / qGap;
      const k1q = ((xqp - xqpp) * (xq - xqp)) / (qGap * qGap);
      psikq0 = psippq0Pos + k3q * (xqp - xl) * iq0Q;
      epd0 = psikq0 - (xqp - xl) * iq0Q;
      xadIfd0 =
        k1d * (epq0 - psikd0 - (xdp - xl) * id0Q) +
        epq0 +
        (xd - xdp) * id0Q +
        dsat0 * psippd0;
      xaqIlq0 =
        k1q * (epd0 - psikq0 + (xqp - xl) * iq0Q) +
        epd0 -
        (xq - xqp) * iq0Q +
        dsat0 * psippq0Pos * satQScale;
    } else {
      const seEpq0 = evalQuadraticSat(epq0 + (kis > 0.0 ? kis * iMag0 : 0.0), 1.0, s10, 1.2, s12);
      xadIfd0 =
        k1d * (epq0 - psikd0 - (xdp - xl) * id0Q) +
        epq0 * (1.0 + seEpq0) +
        (xd - xdp) * id0Q;
    }

    const psid0 = psippd0 - xdpp * id0Q;
    const psiq0 = -psippq0Pos - xqpp * iq0Q;
    const pe0 = psid0 * iq0Q - psiq0 * id0Q;
    const er0 = psippd0 * cosD + psippq0Pos * sinD;
    const ei0 = psippd0 * sinD - psippq0Pos * cosD;
    const zSq = Math.max(1e-12, ra * ra + xdpp * xdpp);
    const ygR = ra / zSq;
    const ygI = -xdpp / zSq;

    setState(slotPtr, 0, delta0);
    setState(slotPtr, 1, 0.0);
    setState(slotPtr, 2, epq0);
    setState(slotPtr, 3, psikd0);
    setState(slotPtr, 4, epd0);
    setState(slotPtr, 5, psikq0);
    setState(slotPtr, 24, xadIfd0 - efd0);
    setState(slotPtr, 25, pe0 - pmech0);
    setState(slotPtr, 26, eterm);
    setState(slotPtr, 27, xaqIlq0);

    setSlotMeta(slotPtr, 6, Math.min(td0pp, tq0pp));
    setIo(slotPtr, 7, pe0);
    setIo(slotPtr, 8, xadIfd0);
    // Norton current injection into network: I_N = (Y_g) * E'' = (ygR + j ygI)*(er + j ei)
    setIo(slotPtr, 9, ygR * er0 - ygI * ei0);
    setIo(slotPtr, 10, ygR * ei0 + ygI * er0);
    return 6;
  }

  // Classical (0), transient 3rd-order (1), or induction machine (5..7)
  const eqp0 = Math.max(0.2, efd0 > 0.1 ? efd0 : eterm);
  const sinArg = clamp((pmech0 * xdp) / Math.max(1e-4, eqp0 * eterm), -0.95, 0.95);
  const delta0 = theta0 + Math.asin(sinArg);

  setState(slotPtr, 0, delta0);
  setState(slotPtr, 1, 0.0);
  setState(slotPtr, 2, eqp0);
  setState(slotPtr, 3, eqp0);
  setState(slotPtr, 4, 0.0);
  setState(slotPtr, 5, archetypeId >= 5 && archetypeId <= 7 ? 0.015 : 0.0);
  setState(slotPtr, 24, efd0);
  setState(slotPtr, 25, pmech0);
  setState(slotPtr, 26, eterm);
  setState(slotPtr, 27, 0.0);

  const nStates: i32 = archetypeId == 0 ? 2 : archetypeId == 1 ? 3 : 6;
  const tMin = Math.min(td0p, tq0p);
  setSlotMeta(slotPtr, nStates, tMin);
  setIo(slotPtr, 7, pmech0);
  setIo(slotPtr, 8, efd0);
  const er0 = eqp0 * Math.cos(delta0);
  const ei0 = eqp0 * Math.sin(delta0);
  setIo(slotPtr, 9, ei0 / xdp);
  setIo(slotPtr, 10, -er0 / xdp);
  return nStates;
}

/**
 * Evaluates derivatives for generator & induction machine archetypes (`0..7`).
 * Archetypes `2..4` evaluate full 6th/5th-order OpenIPSL/PSS/E subtransient equations.
 */
export function evalGeneratorDerivs(archetypeId: i32, slotPtr: usize, conCount: i32): void {
  const conPtr = slotPtr + OFF_CON;
  const eterm = Math.max(0.05, getIo(slotPtr, 0));
  const speedDev = getIo(slotPtr, 1);
  const efdIn = getIo(slotPtr, 2);
  const pmechIn = getIo(slotPtr, 3);
  const vr = getIo(slotPtr, 4);
  const vi = getIo(slotPtr, 5);
  const theta = Math.atan2(vi, vr);

  const isSalient: bool = archetypeId == 3;
  const td0p = Math.max(0.05, getCon(conPtr, conCount, 0, 6.0));
  const td0pp = Math.max(0.01, getCon(conPtr, conCount, 1, 0.035));
  const tq0p = isSalient ? 1.0 : Math.max(0.02, getCon(conPtr, conCount, 2, 1.0));
  const tq0pp = Math.max(0.01, getCon(conPtr, conCount, isSalient ? 2 : 3, 0.05));
  const H = Math.max(0.2, getCon(conPtr, conCount, archetypeId == 0 ? 0 : isSalient ? 3 : 4, 4.0));
  const D = Math.max(0.0, getCon(conPtr, conCount, archetypeId == 0 ? 1 : isSalient ? 4 : 5, 1.0));
  const xdp = Math.max(0.05, getCon(conPtr, conCount, archetypeId == 0 ? 1 : isSalient ? 7 : 8, 0.3));
  const xd = Math.max(xdp + 0.05, getCon(conPtr, conCount, isSalient ? 5 : 6, 1.8));
  const xq = Math.max(xdp * 0.8, getCon(conPtr, conCount, isSalient ? 6 : 7, isSalient ? 0.8 : 1.7));

  const delta = getState(slotPtr, 0);
  const dOmega = getState(slotPtr, 1);
  const eqp = getState(slotPtr, 2);
  const psikd = getState(slotPtr, 3);
  const edp = getState(slotPtr, 4);
  const psikqOrSlip = getState(slotPtr, 5);

  const omegaBase: f64 = 2.0 * Math.PI * 60.0;
  const sinD = Math.sin(delta);
  const cosD = Math.cos(delta);

  if (archetypeId >= 2 && archetypeId <= 4) {
    const xqp = isSalient ? xq : Math.max(xdp + 0.02, getCon(conPtr, conCount, 9, 0.55));
    const xdpp = readXdppSafe(conPtr, conCount, isSalient ? 8 : 10, xdp);
    const xl = readXlSafe(conPtr, conCount, isSalient ? 9 : 11, xdpp);
    const s10 = Math.max(0.0, getCon(conPtr, conCount, isSalient ? 10 : 12, 0.0));
    const s12 = Math.max(s10, getCon(conPtr, conCount, isSalient ? 11 : 13, 0.0));
    const kis = archetypeId == 4 ? Math.max(0.0, getCon(conPtr, conCount, 14, 0.05)) : 0.0;
    const rawXqpp = isSalient
      ? getCon(conPtr, conCount, 12, xdpp)
      : getCon(conPtr, conCount, 15, xdpp);
    const xqpp = isSalient
      ? Math.max(xl + 1e-3, rawXqpp > 1e-4 ? rawXqpp : xdpp)
      : clamp(rawXqpp > 1e-4 ? rawXqpp : xdpp, xl + 1e-3, xqp - 1e-4);
    const ra = Math.max(0.0, getCon(conPtr, conCount, isSalient ? 13 : 16, 0.0));

    const dGap = Math.max(1e-6, xdp - xl);
    const k3d = (xdpp - xl) / dGap;
    const k4d = (xdp - xdpp) / dGap;
    const k1d = ((xdp - xdpp) * (xd - xdp)) / (dGap * dGap);

    const psippd = k3d * eqp + k4d * psikd;
    let psippqPos: f64;
    let k1q: f64 = 0.0;
    if (isSalient) {
      psippqPos = psikqOrSlip;
    } else {
      const qGap = Math.max(1e-6, xqp - xl);
      const k3q = (xqpp - xl) / qGap;
      const k4q = (xqp - xqpp) / qGap;
      k1q = ((xqp - xqpp) * (xq - xqp)) / (qGap * qGap);
      psippqPos = k3q * edp + k4q * psikqOrSlip;
    }

    const er = psippd * cosD + psippqPos * sinD;
    const ei = psippd * sinD - psippqPos * cosD;
    const zSq = Math.max(1e-12, ra * ra + xdpp * xdpp);
    const ygR = ra / zSq;
    const ygI = -xdpp / zSq;
    const dvr = er - vr;
    const dvi = ei - vi;
    const irM = ygR * dvr - ygI * dvi;
    const iiM = ygR * dvi + ygI * dvr;
    const idM = irM * sinD - iiM * cosD;
    const iqM = irM * cosD + iiM * sinD;

    const psid = psippd - xdpp * idM;
    const psiq = -psippqPos - xqpp * iqM;
    const pe = psid * iqM - psiq * idM;

    const efdOff = getState(slotPtr, 24);
    const peOff = getState(slotPtr, 25);
    const xaqOff = getState(slotPtr, 27);
    const iMag = Math.hypot(idM, iqM);
    const satQScale = (xq - xl) / Math.max(1e-6, xd - xl);

    let xadIfd: f64;
    if (isSalient) {
      const seEpq = evalQuadraticSat(eqp + (kis > 0.0 ? kis * iMag : 0.0), 1.0, s10, 1.2, s12);
      xadIfd =
        k1d * (eqp - psikd - (xdp - xl) * idM) +
        eqp * (1.0 + seEpq) +
        (xd - xdp) * idM;
      setDState(slotPtr, 4, 0.0);
      setDState(slotPtr, 5, (-psikqOrSlip + (xq - xqpp) * iqM) / tq0pp);
    } else {
      const satArg = kis > 0.0 ? Math.hypot(psippd, psippqPos) + kis * iMag : Math.hypot(psippd, psippqPos);
      const se = evalQuadraticSat(satArg, 1.0, s10, 1.2, s12);
      xadIfd =
        k1d * (eqp - psikd - (xdp - xl) * idM) +
        eqp +
        (xd - xdp) * idM +
        se * psippd;
      const xaqIlq =
        k1q * (edp - psikqOrSlip + (xqp - xl) * iqM) +
        edp -
        (xq - xqp) * iqM +
        se * psippqPos * satQScale;
      setDState(slotPtr, 4, (xaqOff - xaqIlq) / tq0p);
      setDState(slotPtr, 5, (edp - psikqOrSlip + (xqp - xl) * iqM) / tq0pp);
    }

    setDState(slotPtr, 0, dOmega);
    setDState(slotPtr, 1, (omegaBase / (2.0 * H)) * (pmechIn + peOff - pe - D * speedDev));
    setDState(slotPtr, 2, (efdIn + efdOff - xadIfd) / td0p);
    setDState(slotPtr, 3, (eqp - psikd - (xdp - xl) * idM) / td0pp);

    setIo(slotPtr, 7, pe);
    setIo(slotPtr, 8, xadIfd);
    setIo(slotPtr, 9, ygR * er - ygI * ei);
    setIo(slotPtr, 10, ygR * ei + ygI * er);
    return;
  }

  // Classical (0), Transient 3rd-order (1), or Induction Machine (5..7)
  const pe = (eqp * eterm * Math.sin(delta - theta)) / xdp;
  setDState(slotPtr, 0, dOmega);
  setDState(slotPtr, 1, (omegaBase / (2.0 * H)) * (pmechIn - pe - D * speedDev));

  const er = eqp * cosD + edp * sinD;
  const ei = eqp * sinD - edp * cosD;

  if (archetypeId == 0) {
    setDState(slotPtr, 2, 0.0);
    setDState(slotPtr, 3, 0.0);
    setDState(slotPtr, 4, 0.0);
    setDState(slotPtr, 5, 0.0);
    setIo(slotPtr, 7, pe);
    setIo(slotPtr, 8, eqp);
    setIo(slotPtr, 9, ei / xdp);
    setIo(slotPtr, 10, -er / xdp);
    return;
  }

  if (archetypeId >= 5 && archetypeId <= 7) {
    const pe0 = getState(slotPtr, 25);
    const v0 = Math.max(0.1, getState(slotPtr, 26));
    const vNorm = eterm / v0;
    const slipEq: f64 = 0.015;
    const slip = clamp(psikqOrSlip, -0.5, 0.95);
    const teInd = pe0 * (slip / slipEq) * (vNorm * vNorm);
    const dSlip = (pmechIn - teInd) / (2.0 * H);
    setDState(slotPtr, 2, (getState(slotPtr, 24) - eqp) / td0p);
    setDState(slotPtr, 3, 0.0);
    setDState(slotPtr, 4, 0.0);
    setDState(slotPtr, 5, dSlip);
    setIo(slotPtr, 7, teInd);
    setIo(slotPtr, 8, eqp);
    const iMag = teInd / Math.max(0.1, eterm);
    setIo(slotPtr, 9, (iMag * vr) / eterm);
    setIo(slotPtr, 10, (iMag * vi) / eterm);
    return;
  }

  // Transient 3rd-order (archetypeId == 1)
  const s10 = Math.max(0.0, getCon(conPtr, conCount, 12, 0.0));
  const s12 = Math.max(s10, getCon(conPtr, conCount, 13, 0.0));
  const efd0 = getState(slotPtr, 24);
  const satCur = evalQuadraticSat(eqp, 1.0, s10, 1.2, s12);
  const sat0 = evalQuadraticSat(efd0, 1.0, s10, 1.2, s12);
  const ifd = eqp + (satCur - sat0) * (xd - xdp);
  setDState(slotPtr, 2, (efdIn - ifd) / td0p);
  setDState(slotPtr, 3, 0.0);
  setDState(slotPtr, 4, 0.0);
  setDState(slotPtr, 5, 0.0);
  setIo(slotPtr, 7, pe);
  setIo(slotPtr, 8, ifd);
  setIo(slotPtr, 9, ei / xdp);
  setIo(slotPtr, 10, -er / xdp);
}
