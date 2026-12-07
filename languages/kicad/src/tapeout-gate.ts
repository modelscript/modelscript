// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Unified First-Spin-Right Tapeout Gate & RLVR DFM Reward.
 *
 * Orchestrates multi-domain PCB signoff across 6 parallel verification gates:
 *   1. Fab-calibrated DFM/DFA (`runFabDfmAudit`)
 *   2. CAM round-trip export/import fidelity (`verifyCamRoundTrip`)
 *   3. Design for Supply Chain (`optimizeBomForManufacturing`)
 *   4. Physics / Thermal / Signal Integrity (`extractBoardParasitics`, `extractAdjacentTraceCoupling`)
 *   5. 3D Electro-Mechanical Enclosure Clearance (`generatePcbEnclosure`)
 *   6. Hardware Design Review (`runHardwareDesignReview`)
 *
 * Also exposes a fast synchronous RLVR DFM reward scorer (`scoreBoardForRlvrDfmReward`)
 * for reinforcement learning and automated layout optimization loops.
 */

import {
  DEFAULT_PACKAGE_DIMENSIONS,
  generatePcbEnclosure,
  runFabDfmAudit,
  verifyCamRoundTrip,
  type CamRoundTripReport,
  type FabDfmReport,
  type FabProfileId,
  type PCBLayout,
} from "@modelscript/eda/ecad";
import { kicadBoardToPcbLayout } from "./cad-bridge.js";
import {
  runHardwareDesignReview,
  type HardwareDesignReviewInput,
  type HardwareDesignReviewReport,
} from "./design-review.js";
import { optimizeBomForManufacturing, type DfscOptimizationReport } from "./dfsc-optimizer.js";
import {
  computeIpc2221Ampacity,
  extractAdjacentTraceCoupling,
  extractBoardParasitics,
  isGroundNet,
  stripKiCadNetDecorators,
} from "./parasitics.js";
import { parseKiCadBoard } from "./parser/kicad-parser.js";
import type { KiCadBoard, KiCadFootprint } from "./types.js";

// ── Public Types ──

export interface TapeoutGateInput {
  kicadPcb: string;
  kicadSch?: string | undefined;
  fabProfileId?: FabProfileId | undefined;
  boardQuantity?: number | undefined;
  verifyCamRoundTrip?: boolean | undefined;
  enclosureClearanceMm?: number | undefined;
  enclosureInnerHeightMm?: number | undefined;
  componentHeightsMm?: Record<string, number> | undefined;
  datasheetTexts?: HardwareDesignReviewInput["datasheetTexts"];
  datasheetPdfsBase64?: HardwareDesignReviewInput["datasheetPdfsBase64"];
  firmwareSource?: HardwareDesignReviewInput["firmwareSource"];
  firmwarePinMap?: HardwareDesignReviewInput["firmwarePinMap"];
  supplyRailVoltages?: HardwareDesignReviewInput["supplyRailVoltages"];
  firmwarePins?: HardwareDesignReviewInput["firmwarePinMap"];
  datasheets?: HardwareDesignReviewInput["datasheetTexts"];
  maxAmbientTempC?: number | undefined;
  maxTempRiseC?: number | undefined;
  netCurrentsA?: Record<string, number> | undefined;
}

export type TapeoutGateDomain = "dfm" | "cam" | "dfsc" | "physics_thermal" | "enclosure_3d" | "design_review";

export interface TapeoutBlocker {
  domain: TapeoutGateDomain;
  severity: "critical" | "warning";
  code: string;
  message: string;
  affectedObjects: string[];
}

export interface TapeoutGateReport {
  readyForTapeout: boolean;
  overallScore: number;
  fabProfileId: FabProfileId;
  blockers: TapeoutBlocker[];
  gates: {
    dfm: {
      passed: boolean;
      score: number;
      errorCount: number;
      warningCount: number;
      estimatedTier: string;
      report: FabDfmReport;
    };
    cam: {
      enabled: boolean;
      passed: boolean;
      report?: CamRoundTripReport | undefined;
    };
    dfsc: {
      score: number;
      totalSavingsPrimaryQtyUsd: number;
      unresolvedRiskCount: number;
      report: DfscOptimizationReport;
    };
    physicsThermal: {
      passed: boolean;
      maxPredictedTempRiseC: number;
      overloadedNets: string[];
      couplingViolationCount: number;
    };
    enclosure3d: {
      passed: boolean;
      maxComponentHeightMm: number;
      requiredClearanceMm: number;
      collidingComponents: string[];
      enclosureBoundsMm?: { widthMm: number; depthMm: number; heightMm: number } | undefined;
    };
    designReview: {
      passed: boolean;
      criticalCount: number;
      warningCount: number;
      report: HardwareDesignReviewReport;
    };
  };
}

export interface RlvrDfmReward {
  reward: number;
  fabReadinessScore: number;
  zeroErrorBonus: number;
  costTierPenalty: number;
  parasiticPenalty: number;
  errorCount: number;
  warningCount: number;
  estimatedTier: "standard" | "advanced" | "hdi";
}

// ── Constants & Helpers ──

const DEFAULT_FAB_PROFILE_ID: FabProfileId = "jlcpcb-standard-2l";
const DEFAULT_COPPER_THICKNESS_MM = 0.035;
const DEFAULT_MAX_TEMP_RISE_C = 10;
const DEFAULT_ENCLOSURE_CLEARANCE_MM = 1.0;
const DEFAULT_POWER_NET_CURRENT_A = 0.5;
const DEFAULT_SIGNAL_NET_CURRENT_A = 0.05;
const MAX_CROSSTALK_NEXT = 0.15;
const MIN_TRACE_SPACING_MM = 0.127;

const POWER_NET_REGEX =
  /^(?:\+?\d+(?:V\d*|\.\d+V?)|VCC.*|VDD.*|VIN.*|VOUT.*|VBUS.*|VBAT.*|AVDD.*|DVDD.*|PVDD.*|VREF.*|3V3.*|5V.*|12V.*|24V.*)$/i;

function clamp(val: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, val));
}

function isPowerNetName(netName: string): boolean {
  const stripped = stripKiCadNetDecorators(netName);
  if (!stripped || isGroundNet(stripped)) return false;
  return POWER_NET_REGEX.test(stripped);
}

function resolveNetCurrentA(netName: string, netCurrentsA: Record<string, number> | undefined): number {
  if (netCurrentsA) {
    if (netName in netCurrentsA) {
      const exact = netCurrentsA[netName];
      if (exact !== undefined && Number.isFinite(exact) && exact >= 0) return exact;
    }
    const stripped = stripKiCadNetDecorators(netName);
    if (stripped in netCurrentsA) {
      const sVal = netCurrentsA[stripped];
      if (sVal !== undefined && Number.isFinite(sVal) && sVal >= 0) return sVal;
    }
    const upper = stripped.toUpperCase();
    for (const [key, val] of Object.entries(netCurrentsA)) {
      if (stripKiCadNetDecorators(key).toUpperCase() === upper && Number.isFinite(val) && val >= 0) {
        return val;
      }
    }
  }
  return isPowerNetName(netName) ? DEFAULT_POWER_NET_CURRENT_A : DEFAULT_SIGNAL_NET_CURRENT_A;
}

function estimateComponentHeightMm(
  fp: KiCadFootprint,
  layout: PCBLayout,
  componentHeightsMm?: Record<string, number>,
): number {
  const override = componentHeightsMm?.[fp.refDes];
  if (override !== undefined && Number.isFinite(override) && override >= 0) {
    return override;
  }

  const bomEntry = layout.bom?.[fp.refDes];
  if (bomEntry) {
    const rawHeight = (bomEntry as unknown as Record<string, unknown>)["heightMm"];
    if (typeof rawHeight === "number" && Number.isFinite(rawHeight) && rawHeight >= 0) {
      return rawHeight;
    }
  }

  const lib = fp.libId;
  const val = fp.value;
  const combined = `${lib} ${val}`;

  if (/CP_ELEC|ELECTROLYTIC|C_ELEC|RADIAL_D|CAP_RADIAL/i.test(combined)) return 7.5;
  if (/RJ45/i.test(combined)) return 13.5;
  if (/BARREL|DC_?JACK/i.test(combined)) return 11.0;
  if (/TO-?220/i.test(combined)) return 15.0;
  if (/PINHEADER|PIN_HEADER|HEADER|CONN_|JST|MOLEX/i.test(combined)) return 8.5;
  if (/SMA/i.test(combined)) return 6.35;
  if (/USB-?C|TYPE-?C/i.test(combined)) return 3.2;
  if (/MICRO-?USB/i.test(combined)) return 3.0;
  if (/INDUCTOR|^L_SMD|^L_Choke/i.test(combined) || /^L\d+/i.test(fp.refDes)) return 3.0;
  if (/SW_?PUSH|SWITCH/i.test(combined) || /^SW\d+/i.test(fp.refDes)) return 3.5;
  if (/SOIC|QFN|QFP|LQFP|TQFP|TSSOP|SOP|DFN|BGA/i.test(combined)) return 1.75;
  if (/SOT-?223/i.test(combined)) return 1.8;
  if (/SOT-?23/i.test(combined)) return 1.1;
  if (/LED/i.test(combined) || /^LED\d+/i.test(fp.refDes)) return 1.5;
  if (/0201|0402|0603|0805|1206/i.test(combined)) return 0.6;

  // Fallback check against JEDEC package dimensions table
  const fpUpper = lib.toUpperCase().replace(/_/g, "-");
  const keys = Object.keys(DEFAULT_PACKAGE_DIMENSIONS).sort((a, b) => b.length - a.length);
  for (const key of keys) {
    if (fpUpper.includes(key.toUpperCase())) {
      return DEFAULT_PACKAGE_DIMENSIONS[key]!.height;
    }
  }

  return 1.2;
}

function evaluatePhysicsThermal(
  board: KiCadBoard,
  maxTempRiseC: number,
  netCurrentsA?: Record<string, number>,
): {
  passed: boolean;
  maxPredictedTempRiseC: number;
  overloadedNets: string[];
  couplingViolationCount: number;
  blockers: TapeoutBlocker[];
} {
  const parasitics = extractBoardParasitics(board, { tempRiseC: maxTempRiseC });
  const coupling = extractAdjacentTraceCoupling(board);
  const blockers: TapeoutBlocker[] = [];
  const overloadedNets: string[] = [];
  let maxPredictedTempRiseC = 0;

  // Map each net to its narrowest routed trace width (mm)
  const minWidthByNet = new Map<string, number>();
  for (const tr of parasitics.traces) {
    if (!tr.net) continue;
    const prev = minWidthByNet.get(tr.net);
    if (prev === undefined || tr.widthMm < prev) {
      minWidthByNet.set(tr.net, tr.widthMm);
    }
  }

  for (const [netName, netSummary] of Object.entries(parasitics.nets)) {
    if (!netName || netName === "__UNASSIGNED__" || netSummary.segmentCount === 0) continue;
    const minTraceWidthMm = minWidthByNet.get(netName);
    if (minTraceWidthMm === undefined || minTraceWidthMm <= 0) continue;

    const currentA = resolveNetCurrentA(netName, netCurrentsA);
    const ampacity = computeIpc2221Ampacity(minTraceWidthMm, DEFAULT_COPPER_THICKNESS_MM, false, maxTempRiseC);
    const deltaT = maxTempRiseC * (currentA / Math.max(ampacity, 1e-4)) ** 2;
    if (deltaT > maxPredictedTempRiseC) {
      maxPredictedTempRiseC = deltaT;
    }

    if (deltaT > maxTempRiseC) {
      overloadedNets.push(netName);
      blockers.push({
        domain: "physics_thermal",
        severity: "critical",
        code: "THERMAL_OVERLOAD",
        message: `Net '${netName}' (${currentA.toFixed(2)} A on ${minTraceWidthMm.toFixed(3)} mm trace, ampacity ${ampacity.toFixed(2)} A) has predicted rise ${deltaT.toFixed(1)} °C > ${maxTempRiseC.toFixed(1)} °C.`,
        affectedObjects: [netName],
      });
    }
  }

  let couplingViolationCount = 0;
  for (const entry of coupling) {
    if (entry.nextCoeff > MAX_CROSSTALK_NEXT || entry.spacingMm < MIN_TRACE_SPACING_MM) {
      couplingViolationCount += 1;
      blockers.push({
        domain: "physics_thermal",
        severity: "warning",
        code: entry.spacingMm < MIN_TRACE_SPACING_MM ? "COUPLING_SPACING_VIOLATION" : "CROSSTALK_HIGH",
        message: `Adjacent traces '${entry.netA}' and '${entry.netB}' on ${entry.layer} (spacing ${entry.spacingMm.toFixed(3)} mm, NEXT ${entry.nextCoeff.toFixed(3)}) exceed crosstalk/spacing limits.`,
        affectedObjects: [entry.netA, entry.netB],
      });
    }
  }

  return {
    passed: overloadedNets.length === 0,
    maxPredictedTempRiseC: Number(maxPredictedTempRiseC.toFixed(3)),
    overloadedNets,
    couplingViolationCount,
    blockers,
  };
}

function evaluateEnclosure3d(
  board: KiCadBoard,
  layout: PCBLayout,
  requiredClearanceMm: number,
  enclosureInnerHeightMm?: number,
  componentHeightsMm?: Record<string, number>,
): {
  passed: boolean;
  maxComponentHeightMm: number;
  requiredClearanceMm: number;
  collidingComponents: string[];
  enclosureBoundsMm?: { widthMm: number; depthMm: number; heightMm: number } | undefined;
  blockers: TapeoutBlocker[];
} {
  const blockers: TapeoutBlocker[] = [];
  const collidingComponents: string[] = [];
  let maxComponentHeightMm = 0;

  for (const fp of board.footprints) {
    if (fp.dnp) continue;
    const heightMm = estimateComponentHeightMm(fp, layout, componentHeightsMm);
    if (heightMm > maxComponentHeightMm) {
      maxComponentHeightMm = heightMm;
    }

    if (enclosureInnerHeightMm !== undefined && heightMm + requiredClearanceMm > enclosureInnerHeightMm) {
      collidingComponents.push(fp.refDes);
      blockers.push({
        domain: "enclosure_3d",
        severity: "critical",
        code: "ENCLOSURE_HEIGHT_COLLISION",
        message: `Component '${fp.refDes}' (${fp.value || fp.libId}) height ${heightMm.toFixed(2)} mm + ${requiredClearanceMm.toFixed(2)} mm clearance exceeds enclosure inner height ${enclosureInnerHeightMm.toFixed(2)} mm.`,
        affectedObjects: [fp.refDes],
      });
    }
  }

  let enclosureBoundsMm: { widthMm: number; depthMm: number; heightMm: number } | undefined;
  if (layout.outline && layout.outline.vertices.length >= 3) {
    try {
      const enc = generatePcbEnclosure(layout, {
        topHeadroomMm: requiredClearanceMm,
        includeLid: true,
        includeStandoffs: true,
      });
      enclosureBoundsMm = {
        widthMm: Number(enc.dimensionsMm.outerWidth.toFixed(3)),
        depthMm: Number(enc.dimensionsMm.outerLength.toFixed(3)),
        heightMm: Number(enc.dimensionsMm.outerHeight.toFixed(3)),
      };
    } catch {
      // Enclosure solid generation is optional; height collision check above still protects signoff.
    }
  }

  return {
    passed: collidingComponents.length === 0,
    maxComponentHeightMm: Number(maxComponentHeightMm.toFixed(3)),
    requiredClearanceMm,
    collidingComponents,
    ...(enclosureBoundsMm !== undefined ? { enclosureBoundsMm } : {}),
    blockers,
  };
}

// ── Public Entry Points ──

/**
 * Runs the unified 6-gate First-Spin-Right Tapeout Signoff across DFM, CAM
 * round-trip, DFSC BOM supply chain, IPC-2221 thermal/SI parasitics, 3D
 * mechanical enclosure clearance, and hardware design review.
 */
export async function runFirstSpinTapeoutGate(input: TapeoutGateInput): Promise<TapeoutGateReport> {
  const fabProfileId: FabProfileId = input.fabProfileId ?? DEFAULT_FAB_PROFILE_ID;
  const boardQuantity =
    input.boardQuantity !== undefined && Number.isFinite(input.boardQuantity) && input.boardQuantity >= 1
      ? Math.floor(input.boardQuantity)
      : 5;
  const camEnabled = input.verifyCamRoundTrip !== false;
  const requiredClearanceMm =
    input.enclosureClearanceMm !== undefined &&
    Number.isFinite(input.enclosureClearanceMm) &&
    input.enclosureClearanceMm >= 0
      ? input.enclosureClearanceMm
      : DEFAULT_ENCLOSURE_CLEARANCE_MM;
  const maxTempRiseC =
    input.maxTempRiseC !== undefined && Number.isFinite(input.maxTempRiseC) && input.maxTempRiseC > 0
      ? input.maxTempRiseC
      : DEFAULT_MAX_TEMP_RISE_C;

  const board = parseKiCadBoard(input.kicadPcb);
  const layout = kicadBoardToPcbLayout(board);

  const effectiveDatasheetTexts = input.datasheetTexts ?? input.datasheets;
  const effectiveFirmwarePinMap = input.firmwarePinMap ?? input.firmwarePins;
  const designReviewInput: HardwareDesignReviewInput = {
    kicadPcb: input.kicadPcb,
    ...(input.kicadSch !== undefined ? { kicadSch: input.kicadSch } : {}),
    ...(effectiveDatasheetTexts !== undefined ? { datasheetTexts: effectiveDatasheetTexts } : {}),
    ...(input.datasheetPdfsBase64 !== undefined ? { datasheetPdfsBase64: input.datasheetPdfsBase64 } : {}),
    ...(input.firmwareSource !== undefined ? { firmwareSource: input.firmwareSource } : {}),
    ...(effectiveFirmwarePinMap !== undefined ? { firmwarePinMap: effectiveFirmwarePinMap } : {}),
    ...(input.supplyRailVoltages !== undefined ? { supplyRailVoltages: input.supplyRailVoltages } : {}),
  };

  const [dfmReport, camReport, dfscReport, physicsResult, enclosureResult, designReviewReport] = await Promise.all([
    Promise.resolve().then(() => runFabDfmAudit(layout, { profileId: fabProfileId })),
    camEnabled ? Promise.resolve().then(() => verifyCamRoundTrip(layout)) : Promise.resolve(undefined),
    optimizeBomForManufacturing(board, { boardQuantity }),
    Promise.resolve().then(() => evaluatePhysicsThermal(board, maxTempRiseC, input.netCurrentsA)),
    Promise.resolve().then(() =>
      evaluateEnclosure3d(board, layout, requiredClearanceMm, input.enclosureInnerHeightMm, input.componentHeightsMm),
    ),
    Promise.resolve().then(() => runHardwareDesignReview(designReviewInput)),
  ]);

  const blockers: TapeoutBlocker[] = [];

  // 1. DFM blockers
  for (const f of dfmReport.findings) {
    if (f.severity === "info") continue;
    blockers.push({
      domain: "dfm",
      severity: f.severity === "error" ? "critical" : "warning",
      code: f.code,
      message: f.message,
      affectedObjects: [...f.affectedObjects],
    });
  }

  // 2. CAM round-trip blockers
  if (camReport) {
    for (const d of camReport.discrepancies) {
      blockers.push({
        domain: "cam",
        severity: d.severity === "error" ? "critical" : "warning",
        code: d.code,
        message: d.message,
        affectedObjects: [d.stage],
      });
    }
  }

  // 3. DFSC BOM blockers
  for (const risk of dfscReport.unresolvedRisks) {
    if (risk.severity === "info") continue;
    const isCriticalSupplyRisk =
      risk.code === "obsolete_part" || risk.code === "out_of_stock" || risk.code === "insufficient_stock";
    blockers.push({
      domain: "dfsc",
      severity: isCriticalSupplyRisk ? "critical" : "warning",
      code: risk.code.toUpperCase(),
      message: risk.message,
      affectedObjects: [...risk.refDesList],
    });
  }

  // 4. Physics / Thermal / SI blockers
  blockers.push(...physicsResult.blockers);

  // 5. 3D Enclosure blockers
  blockers.push(...enclosureResult.blockers);

  // 6. Hardware Design Review blockers
  for (const f of designReviewReport.findings) {
    if (f.severity === "info") continue;
    const affected: string[] = [];
    if (f.component) affected.push(f.component);
    if (f.net) affected.push(f.net);
    if (f.pin) affected.push(f.pin);
    blockers.push({
      domain: "design_review",
      severity: f.severity,
      code: f.rule,
      message: f.message,
      affectedObjects: affected,
    });
  }

  // Compute weighted overallScore (0..100) across active gates
  const camScore = camReport
    ? camReport.passed
      ? 100
      : clamp(
          100 -
            camReport.discrepancies.filter((d) => d.severity === "error").length * 30 -
            camReport.discrepancies.filter((d) => d.severity === "warning").length * 10,
          0,
          100,
        )
    : 100;
  const physicsScore = clamp(
    100 - physicsResult.overloadedNets.length * 35 - physicsResult.couplingViolationCount * 10,
    0,
    100,
  );
  const enclosureScore = clamp(100 - enclosureResult.collidingComponents.length * 40, 0, 100);

  const weightedParts: Array<{ score: number; weight: number }> = [
    { score: dfmReport.fabReadinessScore, weight: 0.25 },
    { score: dfscReport.dfscScore, weight: 0.1 },
    { score: physicsScore, weight: 0.2 },
    { score: enclosureScore, weight: 0.15 },
    { score: designReviewReport.score, weight: 0.15 },
  ];
  if (camEnabled) {
    weightedParts.push({ score: camScore, weight: 0.15 });
  }
  const totalWeight = weightedParts.reduce((sum, p) => sum + p.weight, 0);
  const overallScore = Math.round(
    clamp(weightedParts.reduce((sum, p) => sum + p.score * p.weight, 0) / Math.max(totalWeight, 1e-6), 0, 100),
  );

  const readyForTapeout = !blockers.some((b) => b.severity === "critical");

  return {
    readyForTapeout,
    overallScore,
    fabProfileId,
    blockers,
    gates: {
      dfm: {
        passed: dfmReport.passed,
        score: dfmReport.fabReadinessScore,
        errorCount: dfmReport.errorCount,
        warningCount: dfmReport.warningCount,
        estimatedTier: dfmReport.estimatedTier,
        report: dfmReport,
      },
      cam: {
        enabled: camEnabled,
        passed: camReport ? camReport.passed : true,
        ...(camReport !== undefined ? { report: camReport } : {}),
      },
      dfsc: {
        score: dfscReport.dfscScore,
        totalSavingsPrimaryQtyUsd: dfscReport.totalSavingsPrimaryQtyUsd,
        unresolvedRiskCount: dfscReport.unresolvedRisks.length,
        report: dfscReport,
      },
      physicsThermal: {
        passed: physicsResult.passed,
        maxPredictedTempRiseC: physicsResult.maxPredictedTempRiseC,
        overloadedNets: physicsResult.overloadedNets,
        couplingViolationCount: physicsResult.couplingViolationCount,
      },
      enclosure3d: {
        passed: enclosureResult.passed,
        maxComponentHeightMm: enclosureResult.maxComponentHeightMm,
        requiredClearanceMm: enclosureResult.requiredClearanceMm,
        collidingComponents: enclosureResult.collidingComponents,
        ...(enclosureResult.enclosureBoundsMm !== undefined
          ? { enclosureBoundsMm: enclosureResult.enclosureBoundsMm }
          : {}),
      },
      designReview: {
        passed: designReviewReport.passed,
        criticalCount: designReviewReport.summary.critical,
        warningCount: designReviewReport.summary.warning,
        report: designReviewReport,
      },
    },
  };
}

/**
 * Fast synchronous RLVR (Reinforcement Learning with Verifiable Rewards) DFM
 * reward scorer returning a scalar reward in `[0, 1]` from DFM readiness,
 * zero-error bonus, manufacturing cost-tier penalty, and parasitic penalty.
 */
export function scoreBoardForRlvrDfmReward(
  board: KiCadBoard,
  fabProfileId: FabProfileId = DEFAULT_FAB_PROFILE_ID,
): RlvrDfmReward {
  const layout = kicadBoardToPcbLayout(board);
  const dfm = runFabDfmAudit(layout, { profileId: fabProfileId });

  const fabReadinessScore = dfm.fabReadinessScore;
  const errorCount = dfm.errorCount;
  const warningCount = dfm.warningCount;
  const estimatedTier = dfm.estimatedTier;

  const zeroErrorBonus = errorCount === 0 ? 0.25 : 0;
  const costTierPenalty = estimatedTier === "standard" ? 0 : estimatedTier === "advanced" ? 0.05 : 0.1;

  // Compute parasitic penalty from thin high-current power traces and extreme coupling
  const parasitics = extractBoardParasitics(board, { tempRiseC: DEFAULT_MAX_TEMP_RISE_C });
  const coupling = extractAdjacentTraceCoupling(board);

  let thinPowerNets = 0;
  for (const [netName, summary] of Object.entries(parasitics.nets)) {
    if (!netName || netName === "__UNASSIGNED__" || summary.segmentCount === 0) continue;
    if (isPowerNetName(netName) && summary.minMaxCurrentA < DEFAULT_POWER_NET_CURRENT_A) {
      thinPowerNets += 1;
    }
  }

  let extremeCouplingPairs = 0;
  for (const entry of coupling) {
    if (entry.nextCoeff > 0.25 || entry.spacingMm < MIN_TRACE_SPACING_MM) {
      extremeCouplingPairs += 1;
    }
  }

  const thinPowerPenalty = Math.min(0.2, thinPowerNets * 0.08);
  const couplingPenalty = Math.min(0.15, extremeCouplingPairs * 0.03);
  const parasiticPenalty = Number(Math.min(0.3, thinPowerPenalty + couplingPenalty).toFixed(4));

  const rawReward = (fabReadinessScore / 100) * 0.65 + zeroErrorBonus - costTierPenalty - parasiticPenalty;
  const reward = Number(clamp(rawReward, 0, 1).toFixed(4));

  return {
    reward,
    fabReadinessScore,
    zeroErrorBonus,
    costTierPenalty,
    parasiticPenalty,
    errorCount,
    warningCount,
    estimatedTier,
  };
}
