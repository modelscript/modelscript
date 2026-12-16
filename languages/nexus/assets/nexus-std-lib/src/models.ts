// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom AssemblyScript surface gathering & nodal physics runtime for `@modelscript/nexus-std-lib`.
 *
 * Implements public-literature formulations for Halliburton Landmark Nexus surface network hydraulics:
 *   - ARCH_NEXUS_BEGGS_BRILL_DP (10): Beggs & Brill (1973) multiphase inclined pipe pressure drop
 *   - ARCH_NEXUS_CHOKE_GILBERT (11): Gilbert (1954) critical & subcritical wellhead choke correlation
 *   - ARCH_NEXUS_NODAL_RESIDUAL (12): Nonlinear Darcy-Forchheimer gathering nodal mass balance & Jacobian
 *
 * Uses the zero-GC 2048-byte aligned slot ABI:
 *   - `0x000..0x07F` (128 B):  `META[32]`   (`i32`)
 *   - `0x080..0x57F` (1280 B): `CON[160]`   (`f64`) — Nexus component parameters
 *   - `0x580..0x67F` (256 B):  `STATE[32]`  (`f64`) — internal state
 *   - `0x680..0x77F` (256 B):  `DSTATE[32]` (`f64`) — state increments / sensitivities
 *   - `0x780..0x7FF` (128 B):  `IO[16]`     (`f64`) — I/O bus (`IO[0..7]` inputs, `IO[8..11]` outputs)
 */

const OFF_CON: usize = 0x080;
const OFF_STATE: usize = 0x580;
const OFF_DSTATE: usize = 0x680;
const OFF_IO: usize = 0x780;

const ARCH_NEXUS_BEGGS_BRILL_DP: i32 = 10;
const ARCH_NEXUS_CHOKE_GILBERT: i32 = 11;
const ARCH_NEXUS_NODAL_RESIDUAL: i32 = 12;

const PI: f64 = 3.141592653589793;
const G_FT_S2: f64 = 32.174;

@inline
function clamp(x: f64, lo: f64, hi: f64): f64 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

@inline
function getCon(slotPtr: usize, conCount: i32, idx: i32, fallback: f64): f64 {
  if (idx >= conCount) return fallback;
  const v = load<f64>(slotPtr + OFF_CON + (<usize>idx << 3));
  return isNaN(v) ? fallback : v;
}

@inline
function setState(slotPtr: usize, idx: i32, v: f64): void {
  store<f64>(slotPtr + OFF_STATE + (<usize>idx << 3), v);
}

@inline
function setDState(slotPtr: usize, idx: i32, v: f64): void {
  store<f64>(slotPtr + OFF_DSTATE + (<usize>idx << 3), v);
}

@inline
function getIo(slotPtr: usize, idx: i32): f64 {
  return load<f64>(slotPtr + OFF_IO + (<usize>idx << 3));
}

@inline
function setIo(slotPtr: usize, idx: i32, v: f64): void {
  store<f64>(slotPtr + OFF_IO + (<usize>idx << 3), v);
}

@inline
function evalPipeFlow(dP: f64, rBase: f64, alphaTurb: f64): f64 {
  const absDp = Math.abs(dP);
  const r = Math.max(1e-9, rBase);
  const disc = r * r + 4.0 * alphaTurb * r * absDp;
  const sqrtDisc = Math.sqrt(Math.max(1e-24, disc));
  const absQ = absDp > 0.0 ? (2.0 * absDp) / Math.max(1e-12, r + sqrtDisc) : 0.0;
  return dP >= 0.0 ? absQ : -absQ;
}

@inline
function evalPipeDeriv(dP: f64, rBase: f64, alphaTurb: f64): f64 {
  const absDp = Math.abs(dP);
  const r = Math.max(1e-9, rBase);
  const disc = r * r + 4.0 * alphaTurb * r * absDp;
  const sqrtDisc = Math.sqrt(Math.max(1e-24, disc));
  return 1.0 / Math.max(1e-12, sqrtDisc);
}

/**
 * Returns first safe 64-byte-aligned linear-memory offset above AssemblyScript's static data.
 */
export function nxGetArenaBase(): usize {
  return (__heap_base + 63) & ~(<usize>63);
}

/**
 * Initializes model state vector for the specified Nexus archetype.
 * Returns the number of active internal states.
 */
export function nxModelInit(archetypeId: i32, slotPtr: usize, conCount: i32): i32 {
  setState(slotPtr, 0, 0.0);
  setDState(slotPtr, 0, 0.0);
  if (archetypeId == ARCH_NEXUS_NODAL_RESIDUAL) {
    const rOut = getCon(slotPtr, conCount, 2, 0.01);
    setState(slotPtr, 0, rOut);
    return 1;
  }
  if (archetypeId == ARCH_NEXUS_BEGGS_BRILL_DP || archetypeId == ARCH_NEXUS_CHOKE_GILBERT) {
    return 0;
  }
  return -1;
}

/**
 * Evaluates a cleanroom Nexus surface gathering / nodal physics kernel.
 * Returns 0 on success, -1 if `archetypeId` is unknown.
 */
export function nxModelEval(archetypeId: i32, slotPtr: usize, conCount: i32): i32 {
  if (archetypeId == ARCH_NEXUS_BEGGS_BRILL_DP) {
    // CON[0]=diameter(ft), CON[1]=length(ft), CON[2]=inclinationDeg, CON[3]=roughness(ft),
    // CON[4]=rhoLiquid(lb/ft3), CON[5]=rhoGas(lb/ft3), CON[6]=muMix(cP)
    const diam = Math.max(0.05, getCon(slotPtr, conCount, 0, 0.5));
    const length = Math.max(1.0, getCon(slotPtr, conCount, 1, 1500.0));
    const incDeg = clamp(getCon(slotPtr, conCount, 2, 0.0), -90.0, 90.0);
    const rough = Math.max(1e-6, getCon(slotPtr, conCount, 3, 0.00015));
    const rhoL = Math.max(10.0, getCon(slotPtr, conCount, 4, 50.0));
    const rhoG = Math.max(0.05, getCon(slotPtr, conCount, 5, 5.0));
    const muMix = Math.max(0.01, getCon(slotPtr, conCount, 6, 1.2));

    // IO[0]=pIn(psia), IO[1]=qLiquid(stb/d), IO[2]=qGas(Mscf/d), IO[3]=waterCut(0..1)
    const pIn = Math.max(14.7, getIo(slotPtr, 0));
    const qLiqStbd = Math.max(0.0, getIo(slotPtr, 1));
    const qGasMscfd = Math.max(0.0, getIo(slotPtr, 2));
    const wc = clamp(getIo(slotPtr, 3), 0.0, 1.0);

    const rhoLeff = rhoL * (1.0 - wc) + 62.4 * wc;
    const area = 0.25 * PI * diam * diam;
    const qLiqFt3s = (qLiqStbd * 5.614583) / 86400.0;
    const qGasFt3s = (qGasMscfd * 1000.0 * (14.7 / pIn) * (560.0 / 520.0)) / 86400.0;

    const vSL = qLiqFt3s / area;
    const vSG = qGasFt3s / area;
    const vM = Math.max(1e-6, vSL + vSG);
    const lambdaL = clamp(vSL / vM, 0.0, 1.0);
    const nFr = (vM * vM) / (G_FT_S2 * diam);

    // Beggs & Brill horizontal liquid holdup correlation
    let hl0: f64 = 1.0;
    if (lambdaL > 1e-6 && lambdaL < 0.9999) {
      const l2 = 0.0009252 * Math.pow(lambdaL, -2.4684);
      const l3 = 0.1 * Math.pow(lambdaL, -1.4516);
      let a: f64 = 0.98;
      let b: f64 = 0.4846;
      let c: f64 = 0.0868;
      if (lambdaL >= 0.4 && nFr > l2 && nFr <= l3) {
        // Transition / intermittent
        a = 0.845;
        b = 0.5351;
        c = 0.0173;
      } else if (nFr > l3) {
        // Distributed flow
        a = 1.065;
        b = 0.5824;
        c = 0.0609;
      }
      hl0 = clamp((a * Math.pow(lambdaL, b)) / Math.pow(Math.max(1e-4, nFr), c), lambdaL, 1.0);
    } else if (lambdaL <= 1e-6) {
      hl0 = 0.0;
    }

    const thetaRad = (incDeg * PI) / 180.0;
    const sinTheta = Math.sin(thetaRad);
    const sin18 = Math.sin(1.8 * thetaRad);
    const psi = 1.0 + 0.3 * (sin18 - (1.0 / 3.0) * sin18 * sin18 * sin18);
    const holdup = clamp(hl0 * psi, 0.0, 1.0);

    const rhoS = rhoLeff * holdup + rhoG * (1.0 - holdup);
    const rhoN = rhoLeff * lambdaL + rhoG * (1.0 - lambdaL);

    // Haaland smooth-to-rough Darcy-Weisbach friction factor + Beggs-Brill two-phase multiplier
    const muLbFtS = muMix * 6.7197e-4;
    const nRe = Math.max(100.0, (rhoN * vM * diam) / Math.max(1e-9, muLbFtS));
    const relRough = rough / diam;
    const invSqrtF = -1.8 * Math.log10(Math.pow(relRough / 3.7, 1.11) + 6.9 / nRe);
    const fNoSlip = 1.0 / Math.max(1e-4, invSqrtF * invSqrtF);

    let sExp: f64 = 0.0;
    if (lambdaL > 1e-4 && holdup > 1e-4) {
      const y = lambdaL / (holdup * holdup);
      const lnY = Math.log(Math.max(1e-4, y));
      if (y > 1.0 && y < 1.2) {
        sExp = Math.log(Math.max(1.0, 2.2 * y - 1.2));
      } else {
        const denomS = -0.0523 + 3.182 * lnY - 0.8725 * lnY * lnY + 0.01853 * lnY * lnY * lnY * lnY;
        sExp = Math.abs(denomS) > 1e-6 ? clamp(lnY / denomS, -2.0, 4.0) : 0.0;
      }
    }
    const fTp = fNoSlip * Math.exp(sExp);

    const dpDlElev = (rhoS * sinTheta) / 144.0;
    const dpDlFric = (fTp * rhoN * vM * vM) / (2.0 * G_FT_S2 * diam * 144.0);
    const dpElev = dpDlElev * length;
    const dpFric = dpDlFric * length;
    const dpTotal = dpElev + dpFric;
    const pOut = Math.max(14.7, pIn - dpTotal);

    setIo(slotPtr, 8, dpTotal);
    setIo(slotPtr, 9, pOut);
    setIo(slotPtr, 10, holdup);
    setIo(slotPtr, 11, dpFric);
    return 0;
  }

  if (archetypeId == ARCH_NEXUS_CHOKE_GILBERT) {
    // CON[0]=chokeDiam64(1/64 in), CON[1]=glr(scf/stb), CON[2]=coeffA(10.0),
    // CON[3]=expB(0.546), CON[4]=expC(1.89), CON[5]=critRatio(0.55)
    const diam64 = Math.max(1.0, getCon(slotPtr, conCount, 0, 32.0));
    const glrDefault = Math.max(1.0, getCon(slotPtr, conCount, 1, 600.0));
    const coeffA = Math.max(0.1, getCon(slotPtr, conCount, 2, 10.0));
    const expB = getCon(slotPtr, conCount, 3, 0.546);
    const expC = getCon(slotPtr, conCount, 4, 1.89);
    const critRatio = clamp(getCon(slotPtr, conCount, 5, 0.55), 0.2, 0.9);

    // IO[0]=pUp(psia), IO[1]=pDown(psia), IO[2]=glrOverride(scf/stb)
    const pUp = Math.max(14.7, getIo(slotPtr, 0));
    const pDown = Math.max(0.0, getIo(slotPtr, 1));
    const glrIn = getIo(slotPtr, 2);
    const effGlr = glrIn > 0.0 ? glrIn : glrDefault;

    // Gilbert correlation: P_up = A * Q * GLR^B / S^C => Q_crit = P_up * S^C / (A * GLR^B)
    const qCrit = (pUp * Math.pow(diam64, expC)) / (coeffA * Math.pow(effGlr, expB));
    const pRatio = clamp(pDown / pUp, 0.0, 2.0);
    const isCritical: f64 = pRatio <= critRatio ? 1.0 : 0.0;

    let subcritFactor: f64 = 1.0;
    if (pRatio >= 1.0) {
      subcritFactor = 0.0;
    } else if (pRatio > critRatio) {
      const u = (pRatio - critRatio) / Math.max(1e-6, 1.0 - critRatio);
      subcritFactor = Math.sqrt(Math.max(0.0, 1.0 - u * u));
    }

    const qActual = pUp > pDown ? qCrit * subcritFactor : 0.0;
    const dQdPup = pUp > pDown ? (qCrit / pUp) * subcritFactor : 0.0;

    setIo(slotPtr, 8, qActual);
    setIo(slotPtr, 9, qCrit);
    setIo(slotPtr, 10, isCritical);
    setIo(slotPtr, 11, dQdPup);
    return 0;
  }

  if (archetypeId == ARCH_NEXUS_NODAL_RESIDUAL) {
    // CON[0]=r1, CON[1]=r2, CON[2]=rOut, CON[3]=alphaTurb
    const r1 = Math.max(1e-6, getCon(slotPtr, conCount, 0, 0.02));
    const r2 = Math.max(1e-6, getCon(slotPtr, conCount, 1, 0.02));
    const rOut = Math.max(1e-6, getCon(slotPtr, conCount, 2, 0.01));
    const alphaTurb = Math.max(0.0, getCon(slotPtr, conCount, 3, 0.0015));

    // IO[0]=pNode, IO[1]=pIn1, IO[2]=pIn2, IO[3]=pOut, IO[4]=qExt
    const pNode = getIo(slotPtr, 0);
    const pIn1 = getIo(slotPtr, 1);
    const pIn2 = getIo(slotPtr, 2);
    const pOut = getIo(slotPtr, 3);
    const qExt = getIo(slotPtr, 4);

    const dp1 = pIn1 - pNode;
    const dp2 = pIn2 - pNode;
    const dp3 = pNode - pOut;

    const q1 = evalPipeFlow(dp1, r1, alphaTurb);
    const q2 = evalPipeFlow(dp2, r2, alphaTurb);
    const q3 = evalPipeFlow(dp3, rOut, alphaTurb);

    const dq1Dp = -evalPipeDeriv(dp1, r1, alphaTurb);
    const dq2Dp = -evalPipeDeriv(dp2, r2, alphaTurb);
    const dq3Dp = evalPipeDeriv(dp3, rOut, alphaTurb);

    const residual = q1 + q2 + qExt - q3;
    const dFdP = dq1Dp + dq2Dp - dq3Dp;
    const deltaP = Math.abs(dFdP) > 1e-12 ? -residual / dFdP : 0.0;

    setIo(slotPtr, 8, residual);
    setIo(slotPtr, 9, dFdP);
    setIo(slotPtr, 10, deltaP);
    setIo(slotPtr, 11, q3);
    return 0;
  }

  return -1;
}
