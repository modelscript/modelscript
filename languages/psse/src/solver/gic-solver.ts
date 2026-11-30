// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — Geomagnetically Induced Currents (GIC) & GMD Solver (NERC TPL-007)
 *
 * Implements:
 * 1. Earth surface geoelectric field vector E = (Ex, Ey) in V/km mapping across line routes.
 * 2. Quasi-DC earth conductance network modeling substation grounding mat resistances
 *    and transformer winding resistances (Wye-Wye, Delta-Wye, and Auto-transformers).
 * 3. Transformer effective GIC (I_eff) and half-cycle core saturation Mvar reactive losses.
 * 4. NERC TPL-007-4 Requirement R6 thermal assessment screening (75 A/phase threshold & hotspot rise).
 */

import type { BranchRecord, PsseCase, PsseDiagnostic, PsseSeqCase } from "../types.js";

export type GicTransformerConfig = "yg_yg" | "yg_d" | "d_yg" | "d_d" | "auto";

export interface GicTransformerDcSpec {
  config?: GicTransformerConfig | undefined;
  rHvOhm?: number | undefined;
  rLvOhm?: number | undefined;
  rNeutralOhm?: number | undefined;
}

export interface SubstationGeodetic {
  substationId: number;
  name: string;
  latitudeDeg: number;
  longitudeDeg: number;
  groundResistanceOhm: number; // Substation grounding grid resistance Rg (default: 0.25 Ohm)
  buses: number[];
}

export interface GicSolverOptions {
  /** Eastward geoelectric field component Ey in V/km (default: 1.0). */
  eEastVPerKm?: number | undefined;
  /** Northward geoelectric field component Ex in V/km (default: 0.0). */
  eNorthVPerKm?: number | undefined;
  /** Substation geodetic coordinates and grounding parameters. */
  substations?: SubstationGeodetic[] | undefined;
  /** Optional `.seq` data supplying transformer winding connection codes (`cc`) and grounding impedances. */
  seqCase?: PsseSeqCase | undefined;
  /** Optional per-transformer DC winding configuration (`"${i}:${j}:${ckt}"` or `"${i}:${j}"`). */
  transformerConfigs?: Record<string, GicTransformerDcSpec> | Map<string, GicTransformerDcSpec> | undefined;
  /** Transformer GIC reactive power loss coefficient K_gic in Mvar/Amp (default: 1.18). */
  kGicMvarPerAmp?: number | undefined;
  /** NERC TPL-007 benchmark 75 A/phase screening threshold (default: 75.0 A). */
  tpl007ThresholdAmp?: number | undefined;
}

export interface TransformerGicResult {
  transformerName: string;
  fromBus: number;
  toBus: number;
  ckt: string;
  neutralCurrentAmp: number;
  effectiveGicPerPhaseAmp: number;
  qLossMvar: number;
  hotspotTemperatureDegC: number;
  exceedsTpl007Threshold: boolean;
}

export interface SubstationGicResult {
  substationId: number;
  name: string;
  dcVoltageVolts: number;
  groundCurrentAmp: number;
}

export interface GicAnalysisResult {
  eNorthVPerKm: number;
  eEastVPerKm: number;
  totalSystemGicLossMvar: number;
  maxTransformerEffectiveGicAmp: number;
  maxSubstationGroundCurrentAmp: number;
  transformers: TransformerGicResult[];
  substations: SubstationGicResult[];
  tpl007ViolationsCount: number;
  diagnostics: PsseDiagnostic[];
  summary: {
    compliant: boolean;
    criticalTransformersCount: number;
    recommendedMitigation: string[];
  };
}

/**
 * Calculates geodetic distance in kilometers between two points (lat1, lon1) and (lat2, lon2).
 */
export function calculateGeodeticVector(
  lat1: number,
  lon1: number,
  lat2: number,
  lon2: number,
): { dxKm: number; dyKm: number; totalKm: number } {
  const kmPerLat = 111.139;
  const avgLatRad = ((lat1 + lat2) * 0.5 * Math.PI) / 180.0;
  const kmPerLon = 111.139 * Math.cos(avgLatRad);

  const dxKm = (lat2 - lat1) * kmPerLat; // North-South
  const dyKm = (lon2 - lon1) * kmPerLon; // East-West
  const totalKm = Math.hypot(dxKm, dyKm);

  return { dxKm, dyKm, totalKm };
}

/**
 * Solves quasi-DC earth network to calculate GIC currents and transformer saturation losses.
 */
export function calculateGic(psCase: PsseCase, options: GicSolverOptions = {}): GicAnalysisResult {
  const Ex = options.eNorthVPerKm ?? 0.0;
  const Ey = options.eEastVPerKm ?? 1.0;
  const kGic = options.kGicMvarPerAmp ?? 1.18;
  const threshold = options.tpl007ThresholdAmp ?? 75.0;

  const diagnostics: PsseDiagnostic[] = [];

  // 1. Build substations from options, psCase.substations (lati/long/sgr), or fallback with GIC001 warning
  let substations = options.substations;
  if (!substations || substations.length === 0) {
    const subMap = new Map<number, SubstationGeodetic>();
    const coveredBuses = new Set<number>();

    if (psCase.substations && psCase.substations.length > 0) {
      for (const rec of psCase.substations) {
        const subBuses = new Set<number>();
        for (const nd of rec.nodes) {
          if (nd.ibus > 0) subBuses.add(nd.ibus);
        }
        for (const tm of rec.terminals) {
          if (tm.i > 0 && (tm.eqType === "BUS" || psCase.buses.has(tm.i))) {
            subBuses.add(tm.i);
          }
        }
        const busesArr = Array.from(subBuses);
        for (const b of busesArr) coveredBuses.add(b);
        subMap.set(rec.is, {
          substationId: rec.is,
          name: rec.name.trim() || `SUB_${rec.is}`,
          latitudeDeg: Number.isFinite(rec.lati) ? rec.lati : 40.0,
          longitudeDeg: Number.isFinite(rec.long) ? rec.long : -80.0,
          groundResistanceOhm: rec.sgr > 0 ? rec.sgr : 0.25,
          buses: busesArr,
        });
      }
      if (!psCase.substations.some((s) => s.lati !== 0 || s.long !== 0)) {
        diagnostics.push({
          severity: "warning",
          code: "GIC001",
          message:
            "psCase.substations entries have zero geodetic coordinates (lati=0, long=0); verify substation coordinates before GMD compliance sign-off.",
          line: 0,
          startOffset: 0,
          endOffset: 0,
        });
      }
    }

    let nextSubId = 1;
    for (const sid of subMap.keys()) {
      if (sid >= nextSubId) nextSubId = sid + 1;
    }

    const uncoveredBuses: number[] = [];
    for (const [bNum, bRec] of psCase.buses.entries()) {
      if (coveredBuses.has(bNum)) continue;
      uncoveredBuses.push(bNum);
      const lat = 40.0 + (bNum % 5) * 0.35;
      const lon = -80.0 + ((bNum * 3) % 7) * 0.45;
      const sid = nextSubId++;
      subMap.set(sid, {
        substationId: sid,
        name: `SUB_${bRec.name.trim() || bNum}`,
        latitudeDeg: lat,
        longitudeDeg: lon,
        groundResistanceOhm: 0.25,
        buses: [bNum],
      });
    }
    if (uncoveredBuses.length > 0) {
      diagnostics.push({
        severity: "warning",
        code: "GIC001",
        message: `Missing substation geodetic coordinates for ${uncoveredBuses.length} bus(es) (${uncoveredBuses.slice(0, 5).join(", ")}${uncoveredBuses.length > 5 ? ", ..." : ""}); using fallback synthetic coordinates instead of real substation lati/long.`,
        line: 0,
        startOffset: 0,
        endOffset: 0,
      });
    }
    substations = Array.from(subMap.values());
  }

  // Bus -> Substation ID mapping
  const busToSubId = new Map<number, number>();
  const subById = new Map<number, SubstationGeodetic>();
  substations.forEach((s) => {
    subById.set(s.substationId, s);
    s.buses.forEach((b) => busToSubId.set(b, s.substationId));
  });

  const busNumbers = Array.from(psCase.buses.keys()).sort((a, b) => a - b);
  const nSubs = substations.length;
  const nBuses = busNumbers.length;
  const nNodes = nSubs + nBuses;
  const subIndexMap = new Map<number, number>();
  substations.forEach((s, idx) => subIndexMap.set(s.substationId, idx));
  const busNodeMap = new Map<number, number>();
  busNumbers.forEach((bNum, idx) => busNodeMap.set(bNum, nSubs + idx));

  // 2. Coupled Substation Ground + Bus DC Nodal Conductance Matrix G_dc (nNodes x nNodes)
  const Gdc = new Float64Array(nNodes * nNodes);
  const Iinj = new Float64Array(nNodes);

  const stampConductance = (a: number, b: number, g: number) => {
    if (g === 0) return;
    Gdc[a * nNodes + a] = Gdc[a * nNodes + a]! + g;
    Gdc[b * nNodes + b] = Gdc[b * nNodes + b]! + g;
    Gdc[a * nNodes + b] = Gdc[a * nNodes + b]! - g;
    Gdc[b * nNodes + a] = Gdc[b * nNodes + a]! - g;
  };

  // Substation grounding conductances to remote earth (0 V reference)
  for (let i = 0; i < nSubs; i++) {
    const s = substations[i]!;
    const gGround = 1.0 / Math.max(s.groundResistanceOhm, 0.01);
    Gdc[i * nNodes + i] = Gdc[i * nNodes + i]! + gGround;
  }

  // 3. Transmission line induced DC voltages and conductances between bus nodes
  interface LineDcModel {
    branch: BranchRecord;
    busFromNode: number;
    busToNode: number;
    vInducedVolts: number;
    rDcLineOhm: number;
  }

  const lineDcModels: LineDcModel[] = [];

  for (const br of psCase.branches) {
    if (br.st === 0) continue;
    const toBus = Math.abs(br.j);
    const busFromNode = busNodeMap.get(br.i);
    const busToNode = busNodeMap.get(toBus);
    if (busFromNode === undefined || busToNode === undefined || busFromNode === busToNode) continue;

    const subFromId = busToSubId.get(br.i);
    const subToId = busToSubId.get(toBus);
    const subFrom = subFromId !== undefined ? subById.get(subFromId) : undefined;
    const subTo = subToId !== undefined ? subById.get(subToId) : undefined;

    let vInduced = 0.0;
    if (subFrom && subTo && subFromId !== subToId) {
      const { dxKm, dyKm } = calculateGeodeticVector(
        subFrom.latitudeDeg,
        subFrom.longitudeDeg,
        subTo.latitudeDeg,
        subTo.longitudeDeg,
      );
      // Induced line DC voltage: V_dc = E_x * dx + E_y * dy (Volts)
      vInduced = Ex * dxKm + Ey * dyKm;
    }

    // DC line resistance: R_dc = 1/3 * R_ac (3 phases in parallel for common-mode DC)
    const vNom = psCase.buses.get(br.i)?.baseKv ?? 230.0;
    const sbase = psCase.header.sbase > 0 ? psCase.header.sbase : 100.0;
    const zBase = (vNom * vNom) / sbase;
    const rAcOhm = Math.max(br.r * zBase, 0.05);
    const rDcLine = rAcOhm / 3.0;

    lineDcModels.push({
      branch: br,
      busFromNode,
      busToNode,
      vInducedVolts: vInduced,
      rDcLineOhm: rDcLine,
    });

    const gLine = 1.0 / rDcLine;
    stampConductance(busFromNode, busToNode, gLine);

    // Norton equivalent current source injection: I = V_dc / R_dc
    const iNorton = vInduced / rDcLine;
    Iinj[busFromNode] = Iinj[busFromNode]! - iNorton;
    Iinj[busToNode] = Iinj[busToNode]! + iNorton;
  }

  // 3b. Stamp transformer HV/LV/neutral DC winding resistances by configuration (Yg-Yg, Yg-D, D-Yg, D-D, Auto)
  const seqTfMap = new Map<string, NonNullable<PsseSeqCase["transformers"]>[number]>();
  if (options.seqCase?.transformers) {
    for (const st of options.seqCase.transformers) {
      const ckt = st.ckt.trim() || "1";
      seqTfMap.set(`${st.i}:${st.j}:${ckt}`, st);
      seqTfMap.set(`${st.i}:${st.j}`, st);
    }
  }
  const getTfSpec = (i: number, j: number, ckt: string): GicTransformerDcSpec | undefined => {
    const cfgs = options.transformerConfigs;
    if (!cfgs) return undefined;
    if (cfgs instanceof Map) {
      return cfgs.get(`${i}:${j}:${ckt}`) ?? cfgs.get(`${i}:${j}`);
    }
    return cfgs[`${i}:${j}:${ckt}`] ?? cfgs[`${i}:${j}`];
  };

  interface StampedXfmrDc {
    tr: (typeof psCase.transformers)[number];
    cfg: GicTransformerConfig;
    bFromNode: number;
    bToNode: number;
    sFromIdx: number | undefined;
    sToIdx: number | undefined;
    rHv3: number;
    rLv3: number;
    turnsRatio: number;
  }
  const stampedXfmrs: StampedXfmrDc[] = [];

  for (const tr of psCase.transformers) {
    if (tr.stat === 0) continue;
    const bFromNode = busNodeMap.get(tr.i);
    const bToNode = busNodeMap.get(tr.j);
    if (bFromNode === undefined || bToNode === undefined) continue;

    const cleanCkt = tr.ckt.trim() || "1";
    const subFromId = busToSubId.get(tr.i);
    const subToId = busToSubId.get(tr.j);
    const sFromIdx = subFromId !== undefined ? subIndexMap.get(subFromId) : undefined;
    const sToIdx = subToId !== undefined ? subIndexMap.get(subToId) : undefined;

    const seqTr = seqTfMap.get(`${tr.i}:${tr.j}:${cleanCkt}`) ?? seqTfMap.get(`${tr.i}:${tr.j}`);
    const spec = getTfSpec(tr.i, tr.j, cleanCkt);

    let cfg: GicTransformerConfig = spec?.config ?? "yg_yg";
    if (!spec?.config && seqTr) {
      if (seqTr.cc === 1) cfg = "yg_yg";
      else if (seqTr.cc === 2) cfg = "yg_d";
      else if (seqTr.cc === 3) cfg = "d_yg";
      else cfg = "d_d";
    } else if (!spec?.config && !seqTr && Math.abs(tr.ang1 || 0) >= 15.0) {
      // Phase shift >= 15 deg without explicit config typically indicates Yg-Delta step-up bank
      cfg = "yg_d";
    }

    const rHvPhase = Math.max(0.01, spec?.rHvOhm ?? 0.15);
    const rLvPhase = Math.max(0.01, spec?.rLvOhm ?? 0.15);
    const rNeutral = Math.max(0.0, spec?.rNeutralOhm ?? 0.0);
    // 3 phases in parallel plus common neutral resistance: R_path = R_phase / 3 + R_neutral
    const rHv3 = rHvPhase / 3.0 + rNeutral;
    const rLv3 = rLvPhase / 3.0 + (cfg === "yg_yg" ? 0.0 : rNeutral);

    if (cfg === "auto") {
      // Autotransformer: series winding between HV & LV buses; common winding to ground at substation
      stampConductance(bFromNode, bToNode, 1.0 / rHv3);
      const groundNode = sFromIdx ?? sToIdx;
      if (groundNode !== undefined) {
        stampConductance(bToNode, groundNode, 1.0 / rLv3);
      }
    } else {
      if ((cfg === "yg_yg" || cfg === "yg_d") && sFromIdx !== undefined) {
        stampConductance(bFromNode, sFromIdx, 1.0 / rHv3);
      }
      if ((cfg === "yg_yg" || cfg === "d_yg") && sToIdx !== undefined) {
        stampConductance(bToNode, sToIdx, 1.0 / rLv3);
      }
    }

    const kv1 = psCase.buses.get(tr.i)?.baseKv ?? 230.0;
    const kv2 = psCase.buses.get(tr.j)?.baseKv ?? 230.0;
    const turnsRatio = kv2 > 0 ? Math.max(0.1, kv1 / kv2) : 1.0;

    stampedXfmrs.push({ tr, cfg, bFromNode, bToNode, sFromIdx, sToIdx, rHv3, rLv3, turnsRatio });
  }

  // Tiny DC bleed conductance for ungrounded DC bus islands (pure Delta / isolated buses)
  for (let i = nSubs; i < nNodes; i++) {
    if (Math.abs(Gdc[i * nNodes + i]!) < 1e-12) {
      Gdc[i * nNodes + i] = 1e-6;
    }
  }

  // 4. Solve coupled G_dc * V_node = I_inj
  const vNodesVolts = solveDenseLinear(Gdc, Iinj, nNodes);

  // 5. Evaluate substation neutral ground currents
  const subResults: SubstationGicResult[] = [];
  let maxGroundCurrent = 0.0;

  for (let i = 0; i < nSubs; i++) {
    const s = substations[i]!;
    const vSub = vNodesVolts ? vNodesVolts[i]! : 0.0;
    const ig = vSub / Math.max(s.groundResistanceOhm, 0.01);
    const absIg = Math.abs(ig);
    if (absIg > maxGroundCurrent) maxGroundCurrent = absIg;

    subResults.push({
      substationId: s.substationId,
      name: s.name,
      dcVoltageVolts: Number(vSub.toFixed(2)),
      groundCurrentAmp: Number(ig.toFixed(2)),
    });
  }

  // 6. Evaluate exact transformer neutral and effective GIC from solved winding currents
  const xfrResults: TransformerGicResult[] = [];
  let totalLossMvar = 0.0;
  let maxEffectiveGic = 0.0;
  let violations = 0;

  for (const st of stampedXfmrs) {
    const vHv = vNodesVolts ? vNodesVolts[st.bFromNode]! : 0.0;
    const vLv = vNodesVolts ? vNodesVolts[st.bToNode]! : 0.0;
    const vSubFrom = st.sFromIdx !== undefined && vNodesVolts ? vNodesVolts[st.sFromIdx]! : 0.0;
    const vSubTo = st.sToIdx !== undefined && vNodesVolts ? vNodesVolts[st.sToIdx]! : 0.0;

    let iNeutral = 0.0;
    let iEffPerPhase = 0.0;
    if (st.cfg === "auto") {
      const iSeries = (vHv - vLv) / st.rHv3;
      const vGnd = st.sFromIdx !== undefined ? vSubFrom : vSubTo;
      const iCommon = st.sFromIdx !== undefined || st.sToIdx !== undefined ? (vLv - vGnd) / st.rLv3 : 0.0;
      iNeutral = Math.abs(iCommon);
      iEffPerPhase = Math.abs(iSeries + iCommon / st.turnsRatio) / 3.0;
    } else {
      const iHvNeutral =
        (st.cfg === "yg_yg" || st.cfg === "yg_d") && st.sFromIdx !== undefined ? (vHv - vSubFrom) / st.rHv3 : 0.0;
      const iLvNeutral =
        (st.cfg === "yg_yg" || st.cfg === "d_yg") && st.sToIdx !== undefined ? (vLv - vSubTo) / st.rLv3 : 0.0;
      iNeutral = Math.max(Math.abs(iHvNeutral), Math.abs(iLvNeutral));
      iEffPerPhase = (Math.abs(iHvNeutral) + Math.abs(iLvNeutral) / st.turnsRatio) / 3.0;
    }

    if (iEffPerPhase > maxEffectiveGic) maxEffectiveGic = iEffPerPhase;

    // Core saturation reactive loss: Q_loss = K_gic * V_pu * I_eff (Mvar)
    const vPu = psCase.buses.get(st.tr.i)?.vm ?? 1.0;
    const qLoss = kGic * vPu * iEffPerPhase;
    totalLossMvar += qLoss;

    // NERC TPL-007 Hotspot thermal rise: Delta T = 0.45 * (I_eff)^1.4
    const deltaT = 0.45 * Math.pow(iEffPerPhase, 1.4);
    const hotspotTemp = 80.0 + deltaT;

    const exceedsTpl007 = iEffPerPhase >= threshold || hotspotTemp > 200.0;
    if (exceedsTpl007) violations++;

    xfrResults.push({
      transformerName: st.tr.name.trim() || `XFR_${st.tr.i}_${st.tr.j}`,
      fromBus: st.tr.i,
      toBus: st.tr.j,
      ckt: st.tr.ckt,
      neutralCurrentAmp: Number(iNeutral.toFixed(2)),
      effectiveGicPerPhaseAmp: Number(iEffPerPhase.toFixed(2)),
      qLossMvar: Number(qLoss.toFixed(2)),
      hotspotTemperatureDegC: Number(hotspotTemp.toFixed(1)),
      exceedsTpl007Threshold: exceedsTpl007,
    });
  }

  // If no transformers existed in RAW, derive from lines entering substations
  if (xfrResults.length === 0) {
    for (const sub of subResults) {
      if (Math.abs(sub.groundCurrentAmp) > 1.0) {
        const iEff = Math.abs(sub.groundCurrentAmp) / 3.0;
        const qLoss = kGic * 1.0 * iEff;
        totalLossMvar += qLoss;
        const deltaT = 0.45 * Math.pow(iEff, 1.4);
        const hotspotTemp = 80.0 + deltaT;
        const exceedsTpl007 = iEff >= threshold;
        if (exceedsTpl007) violations++;
        if (iEff > maxEffectiveGic) maxEffectiveGic = iEff;

        xfrResults.push({
          transformerName: `T_${sub.name}`,
          fromBus: sub.substationId,
          toBus: sub.substationId,
          ckt: "1",
          neutralCurrentAmp: Math.abs(sub.groundCurrentAmp),
          effectiveGicPerPhaseAmp: Number(iEff.toFixed(2)),
          qLossMvar: Number(qLoss.toFixed(2)),
          hotspotTemperatureDegC: Number(hotspotTemp.toFixed(1)),
          exceedsTpl007Threshold: exceedsTpl007,
        });
      }
    }
  }

  const compliant = violations === 0;
  const mitigation: string[] = [];
  if (!compliant) {
    mitigation.push("Install neutral GIC blocking capacitors or resistors on critical high-GIC transformers.");
    mitigation.push("Commit additional dynamic reactive reserve (STATCOM / SVC) to absorb GIC Mvar losses.");
    mitigation.push("Implement operational redispatch / line de-energization during extreme GMD storms.");
  }

  return {
    eNorthVPerKm: Ex,
    eEastVPerKm: Ey,
    totalSystemGicLossMvar: Number(totalLossMvar.toFixed(2)),
    maxTransformerEffectiveGicAmp: Number(maxEffectiveGic.toFixed(2)),
    maxSubstationGroundCurrentAmp: Number(maxGroundCurrent.toFixed(2)),
    transformers: xfrResults,
    substations: subResults,
    tpl007ViolationsCount: violations,
    diagnostics,
    summary: {
      compliant,
      criticalTransformersCount: violations,
      recommendedMitigation: mitigation,
    },
  };
}

/**
 * Solves dense linear system via Gaussian elimination with partial pivoting.
 */
function solveDenseLinear(A: Float64Array, b: Float64Array, n: number): Float64Array | null {
  const M = new Float64Array(A);
  const x = new Float64Array(b);

  for (let k = 0; k < n; k++) {
    let maxVal = Math.abs(M[k * n + k]!);
    let maxRow = k;
    for (let r = k + 1; r < n; r++) {
      const val = Math.abs(M[r * n + k]!);
      if (val > maxVal) {
        maxVal = val;
        maxRow = r;
      }
    }

    if (maxVal < 1e-12) {
      M[k * n + k] = 1e-4; // Small ground conductance regularization
    }

    if (maxRow !== k) {
      for (let c = 0; c < n; c++) {
        const tmp = M[k * n + c]!;
        M[k * n + c] = M[maxRow * n + c]!;
        M[maxRow * n + c] = tmp;
      }
      const tmpB = x[k]!;
      x[k] = x[maxRow]!;
      x[maxRow] = tmpB;
    }

    const diag = M[k * n + k]!;
    for (let r = k + 1; r < n; r++) {
      const factor = M[r * n + k]! / diag;
      M[r * n + k] = factor;
      for (let c = k + 1; c < n; c++) {
        M[r * n + c] = M[r * n + c]! - factor * M[k * n + c]!;
      }
      x[r] = x[r]! - factor * x[k]!;
    }
  }

  for (let i = n - 1; i >= 0; i--) {
    let sum = x[i]!;
    for (let j = i + 1; j < n; j++) {
      sum -= M[i * n + j]! * x[j]!;
    }
    const diag = M[i * n + i]!;
    x[i] = Math.abs(diag) > 1e-12 ? sum / diag : 0.0;
  }

  return x;
}
