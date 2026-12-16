// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/reservoir — PROSPER-Compatible Artificial Lift Design & VFPPROD Generation.
 *
 * Implements wellbore Inflow Performance Relationship (IPR) + Beggs-Brill / hydrostatic
 * Vertical Lift Performance (VLP) nodal analysis to determine natural flow feasibility,
 * lift onset year along a reservoir pressure decline trajectory, ESP stage & power sizing,
 * gas-lift GLR/valve optimization, and ECLIPSE `VFPPROD` table generation.
 */

import type { ArtificialLiftDesign, ArtificialLiftInputWell } from "../types.js";

/**
 * Computes Beggs-Brill style two-phase VLP flowing bottomhole pressure (psi)
 * over a vertical lift interval `lengthFt` at surface wellhead pressure `whpPsi`.
 */
function computeVlpBhp(
  well: ArtificialLiftInputWell,
  totalGlrScfStb: number,
  liquidRateBpd: number,
  whpPsi: number,
  lengthFt: number,
): number {
  const wc = Math.max(0.0, Math.min(1.0, well.waterCut));
  const gammaO = 0.85;
  const gammaW = 1.03;
  const gammaL = (1.0 - wc) * gammaO + wc * gammaW;
  const rhoL = 62.4 * gammaL;

  const pAvg = Math.max(whpPsi + 150.0, 0.5 * (whpPsi + Math.max(whpPsi, well.reservoirPressurePsi)));
  const rhoG = (2.7 * 0.7 * pAvg) / (0.88 * 640.0);

  // Free gas volume ratio at in-situ tubing pressure and temperature (T ~ 640 R)
  const effectiveGlr = Math.max(0.0, totalGlrScfStb);
  const glrInSitu = effectiveGlr * (14.7 / Math.max(50.0, pAvg)) * (640.0 / 520.0) * (1.0 / 5.614583);
  const lambdaL = 1.0 / (1.0 + glrInSitu);

  const dFt = Math.max(0.05, well.tubingIdIn / 12.0);
  const areaFt2 = (Math.PI * dFt * dFt) / 4.0;
  const qLiqFt3s = (Math.max(0.0, liquidRateBpd) * 5.614583 * 1.15) / 86400.0;
  const vSL = qLiqFt3s / areaFt2;
  const vM = vSL * (1.0 + glrInSitu);

  // Beggs-Brill vertical upward flow liquid holdup with slippage
  const liquidHoldup = Math.min(1.0, lambdaL + 0.15 * (1.0 - lambdaL) * Math.exp(-0.25 * vM));
  const rhoM = liquidHoldup * rhoL + (1.0 - liquidHoldup) * rhoG;

  const dPHydroPsi = (rhoM / 144.0) * Math.max(0.0, lengthFt);
  const frictionFactor = 0.022;
  const dPFricPsi = (frictionFactor * rhoM * vM * vM * Math.max(0.0, lengthFt)) / (2.0 * 32.174 * dFt * 144.0);

  return whpPsi + dPHydroPsi + dPFricPsi;
}

function computeRequiredIprBhp(well: ArtificialLiftInputWell, reservoirPressurePsi: number): number {
  const pi = Math.max(1e-6, well.productivityIndexBpdPsi);
  return reservoirPressurePsi - well.targetLiquidRateBpd / pi;
}

function canFlowNaturally(well: ArtificialLiftInputWell, reservoirPressurePsi: number): boolean {
  const pWfReq = computeRequiredIprBhp(well, reservoirPressurePsi);
  if (pWfReq <= well.whpPsi || pWfReq <= 0) {
    return false;
  }
  const formationGlr = Math.max(0.0, well.gorScfStb * (1.0 - Math.max(0.0, Math.min(1.0, well.waterCut))));
  const pWfVlp = computeVlpBhp(
    { ...well, reservoirPressurePsi },
    formationGlr,
    well.targetLiquidRateBpd,
    well.whpPsi,
    well.tvdFt,
  );
  return pWfReq >= pWfVlp;
}

function detectLiftOnsetYear(
  well: ArtificialLiftInputWell,
  naturalFlowNow: boolean,
  reservoirPressureTrajectoryPsi?: number[],
): number | null {
  if (reservoirPressureTrajectoryPsi && reservoirPressureTrajectoryPsi.length > 0) {
    for (let yr = 0; yr < reservoirPressureTrajectoryPsi.length; yr++) {
      const pYr = reservoirPressureTrajectoryPsi[yr]!;
      if (!canFlowNaturally(well, pYr)) {
        return yr;
      }
    }
    return null;
  }
  return naturalFlowNow ? null : 0;
}

function sizeEsp(well: ArtificialLiftInputWell): NonNullable<ArtificialLiftDesign["espDesign"]> {
  const wc = Math.max(0.0, Math.min(1.0, well.waterCut));
  const gammaL = (1.0 - wc) * 0.85 + wc * 1.03;
  const gradPsiPerFt = 0.433 * gammaL;

  const pumpDepthFt = well.tvdFt * 0.92;
  const pWfReq = Math.max(50.0, computeRequiredIprBhp(well, well.reservoirPressurePsi));
  const pumpIntakePressurePsi = Math.max(50.0, pWfReq - gradPsiPerFt * Math.max(0.0, well.tvdFt - pumpDepthFt));

  const formationGlr = Math.max(0.0, well.gorScfStb * (1.0 - wc));
  const dischargePressurePsi = computeVlpBhp(well, formationGlr, well.targetLiquidRateBpd, well.whpPsi, pumpDepthFt);

  const deltaPPsi = Math.max(100.0, dischargePressurePsi - pumpIntakePressurePsi);
  const totalDynamicHeadFt = deltaPPsi / Math.max(0.2, gradPsiPerFt);
  const headPerStageFt = 25.0;
  const stages = Math.max(1, Math.ceil(totalDynamicHeadFt / headPerStageFt));

  // Hydraulic power: 1 bpd * 1 psi = 1.2688e-5 kW
  const hydraulicKw = well.targetLiquidRateBpd * deltaPPsi * 1.2688e-5;
  const pumpEfficiency = 0.62;
  const shaftKw = hydraulicKw / pumpEfficiency;

  return {
    totalDynamicHeadFt,
    stages,
    hydraulicKw,
    shaftKw,
    pumpIntakePressurePsi,
  };
}

function optimizeGasLift(well: ArtificialLiftInputWell): NonNullable<ArtificialLiftDesign["gasLiftDesign"]> {
  const wc = Math.max(0.0, Math.min(1.0, well.waterCut));
  const formationGlr = Math.max(0.0, well.gorScfStb * (1.0 - wc));
  const valveDepthFt = Math.min(well.tvdFt * 0.92, Math.max(well.tvdFt * 0.65, well.tvdFt * 0.85));
  const pWfReq = Math.max(100.0, computeRequiredIprBhp(well, well.reservoirPressurePsi));

  const minGlr = Math.max(400.0, Math.ceil(formationGlr / 100.0) * 100.0 + 100.0);
  const maxGlr = Math.max(minGlr + 1200.0, 4000.0);

  let bestGlr = minGlr;
  let minBhp = Number.POSITIVE_INFINITY;
  let targetAchievedGlr: number | null = null;

  for (let glr = minGlr; glr <= maxGlr; glr += 100.0) {
    // Upper section above gas-lift valve has injected GLR; below valve has formation GLR
    const pAtValve = computeVlpBhp(well, glr, well.targetLiquidRateBpd, well.whpPsi, valveDepthFt);
    const pBhp = computeVlpBhp(well, formationGlr, well.targetLiquidRateBpd, pAtValve, well.tvdFt - valveDepthFt);

    if (pBhp < minBhp) {
      minBhp = pBhp;
      bestGlr = glr;
    }
    if (targetAchievedGlr === null && pBhp <= pWfReq) {
      targetAchievedGlr = glr;
    }
  }

  const optimalGlrScfStb = targetAchievedGlr !== null ? Math.min(targetAchievedGlr, bestGlr) : bestGlr;
  const pAtValveOpt = computeVlpBhp(well, optimalGlrScfStb, well.targetLiquidRateBpd, well.whpPsi, valveDepthFt);
  const flowingBhpPsi = computeVlpBhp(
    well,
    formationGlr,
    well.targetLiquidRateBpd,
    pAtValveOpt,
    well.tvdFt - valveDepthFt,
  );

  const injectionGasMscfd = Math.max(
    10.0,
    (well.targetLiquidRateBpd * Math.max(0.0, optimalGlrScfStb - formationGlr)) / 1000.0,
  );

  return {
    optimalGlrScfStb,
    injectionGasMscfd,
    valveDepthFt,
    flowingBhpPsi,
  };
}

function generateVfpprodSnippet(
  well: ArtificialLiftInputWell,
  method: ArtificialLiftDesign["recommendedMethod"],
  espDeltaPPsi: number,
  glrVal: number,
): string {
  const qBase = Math.max(100.0, well.targetLiquidRateBpd);
  const rates = [0.25 * qBase, 0.5 * qBase, qBase, 1.5 * qBase, 2.0 * qBase].map((r) => Math.round(r));
  const thps = [Math.max(50.0, Math.round(well.whpPsi * 0.7)), Math.round(well.whpPsi), Math.round(well.whpPsi * 1.3)];
  const wcts = [0.0, Math.min(0.95, Number(well.waterCut.toFixed(2))), 0.8].filter(
    (v, idx, arr) => arr.indexOf(v) === idx,
  );
  if (wcts.length < 2) wcts.push(0.5);
  wcts.sort((a, b) => a - b);

  const gors = [Math.max(100, Math.round(well.gorScfStb * 0.5)), Math.max(200, Math.round(well.gorScfStb))];
  const alqAxis =
    method === "esp" ? [0.0, Math.round(espDeltaPPsi)] : method === "gas-lift" ? [0.0, Math.round(glrVal)] : [0.0];
  const alqKeyword = method === "esp" ? "'PUMP'" : method === "gas-lift" ? "'GLR'" : "' '";

  const lines: string[] = [
    `-- VFPPROD Lift Curve for ${well.wellName} (${method})`,
    "VFPPROD",
    `  1 ${well.tvdFt.toFixed(1)} 'LIQ' 'WCT' 'GOR' 'THP' ${alqKeyword} 'FIELD' 'BHP' /`,
    `  ${rates.join(" ")} /`,
    `  ${thps.join(" ")} /`,
    `  ${wcts.map((w) => w.toFixed(2)).join(" ")} /`,
    `  ${gors.join(" ")} /`,
    `  ${alqAxis.join(" ")} /`,
  ];

  for (let iThp = 0; iThp < thps.length; iThp++) {
    for (let iWct = 0; iWct < wcts.length; iWct++) {
      for (let iGor = 0; iGor < gors.length; iGor++) {
        for (let iAlq = 0; iAlq < alqAxis.length; iAlq++) {
          const thp = thps[iThp]!;
          const wct = wcts[iWct]!;
          const gor = gors[iGor]!;
          const alq = alqAxis[iAlq]!;

          const bhps = rates.map((rate) => {
            const wSample: ArtificialLiftInputWell = { ...well, waterCut: wct, gorScfStb: gor };
            const totalGlr = method === "gas-lift" && alq > 0 ? alq : Math.max(0.0, gor * (1.0 - wct));
            const rawBhp = computeVlpBhp(wSample, totalGlr, rate, thp, well.tvdFt);
            const assistedBhp = method === "esp" ? Math.max(50.0, rawBhp - alq) : rawBhp;
            return assistedBhp.toFixed(1);
          });

          lines.push(`  ${iThp + 1} ${iWct + 1} ${iGor + 1} ${iAlq + 1}  ${bhps.join(" ")} /`);
        }
      }
    }
  }

  return lines.join("\n");
}

/**
 * Performs PROSPER-compatible wellbore IPR + Beggs-Brill VLP nodal analysis across
 * a list of producer wells, identifies natural flow viability and lift-onset year,
 * sizes ESP or Gas-Lift equipment when artificial lift is required, and emits
 * ECLIPSE `VFPPROD` tables.
 */
export function designArtificialLift(
  wells: ArtificialLiftInputWell[],
  reservoirPressureTrajectoryPsi?: number[],
): ArtificialLiftDesign[] {
  return wells.map((well) => {
    const naturalFlowPossible = canFlowNaturally(well, well.reservoirPressurePsi);
    const liftOnsetYear = detectLiftOnsetYear(well, naturalFlowPossible, reservoirPressureTrajectoryPsi);

    if (naturalFlowPossible) {
      return {
        wellName: well.wellName,
        naturalFlowPossible,
        liftOnsetYear,
        recommendedMethod: "natural-flow",
        vfpprodSnippet: generateVfpprodSnippet(well, "natural-flow", 0.0, well.gorScfStb),
      };
    }

    // High-GOR or gas-capable wells favor Gas-Lift; lower-GOR high-liquid wells favor ESP.
    const preferGasLift = well.gorScfStb >= 600.0 || (well.gorScfStb >= 500.0 && well.waterCut < 0.65);

    if (preferGasLift) {
      const gasLiftDesign = optimizeGasLift(well);
      return {
        wellName: well.wellName,
        naturalFlowPossible,
        liftOnsetYear,
        recommendedMethod: "gas-lift",
        gasLiftDesign,
        vfpprodSnippet: generateVfpprodSnippet(well, "gas-lift", 0.0, gasLiftDesign.optimalGlrScfStb),
      };
    }

    const espDesign = sizeEsp(well);
    const wc = Math.max(0.0, Math.min(1.0, well.waterCut));
    const gradPsiPerFt = 0.433 * ((1.0 - wc) * 0.85 + wc * 1.03);
    const espDeltaPPsi = espDesign.totalDynamicHeadFt * gradPsiPerFt;

    return {
      wellName: well.wellName,
      naturalFlowPossible,
      liftOnsetYear,
      recommendedMethod: "esp",
      espDesign,
      vfpprodSnippet: generateVfpprodSnippet(well, "esp", espDeltaPPsi, well.gorScfStb),
    };
  });
}
