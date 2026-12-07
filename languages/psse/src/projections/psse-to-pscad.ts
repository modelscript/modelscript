// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * PSCAD / EMT Netlist Projection for PSS/E RAW Base Cases.
 *
 * Translates transmission grid components (buses, generators, branches,
 * loads, and transformers) into an EMT-compatible Netlist structure ready
 * for time-domain electromagnetic transient simulations (e.g. PSCAD EMTDC / Dommel solver).
 */

import { reduceNetworkEquivalent, type WardEquivalentResult } from "../netlist/ward-equivalencer.js";
import type { PowerFlowSolution } from "../solver/ac-powerflow.js";
import type { PsseCase, PsseDyrCase } from "../types.js";

export interface PsseEmtBus {
  id: string;
  name: string;
  baseKv: number;
  phaseCount: number;
  connectedBranchIds: string[];
}

export interface PsseEmtBranch {
  id: string;
  kind: "rlc" | "transmission_line" | "transformer" | "switch" | "source";
  fromBus: string;
  toBus: string;
  resistanceOhm: number;
  inductanceH: number;
  capacitanceF: number;
  status?: "open" | "closed";
  metadata?: Record<string, unknown>;
}

export interface PsseEmtTransformer {
  id: string;
  fromBus: string;
  toBus: string;
  mvaRating: number;
  primaryKv: number;
  secondaryKv: number;
  leakageReactancePu: number;
  resistancePu?: number;
  noLoadLossesPu?: number;
  tapRatio?: number;
  phaseShiftDeg?: number;
  windingConnection: "Yg-Yg" | "Yg-D" | "D-Yg" | "D-D";
}

export interface PsseEmtSource {
  id: string;
  name: string;
  bus: string;
  vPeakKv: number;
  frequencyHz: number;
  phaseRad: number;
  mvaRating: number;
  rSourceOhm?: number;
  lSourceH?: number;
}

export interface PsseEmtTransmissionLine {
  id: string;
  fromBus: string;
  toBus: string;
  lengthKm: number;
  rPerKm: number;
  lPerKm: number;
  cPerKm: number;
  modelType: "pi" | "bergeron" | "fdpm";
  /** Computed traveling-wave delay tau = sqrt(L * C) in seconds (for Bergeron selection). */
  travelTimeSec?: number;
  /** Computed surge impedance Zc = sqrt(L / C) in Ohms (for Bergeron lines). */
  surgeImpedanceOhm?: number;
}

export interface PsseEmtDynamicModel {
  id: string;
  busId: string;
  machineId: string;
  psseModelName: string;
  emtTargetKind: "sync_generator" | "exciter_csmf" | "governor_csmf" | "ibr_controller" | "custom_companion";
  params: Record<string, number>;
}

export interface PsseEmtNetlist {
  buses: Map<string, PsseEmtBus>;
  branches: PsseEmtBranch[];
  transformers: PsseEmtTransformer[];
  transmissionLines: PsseEmtTransmissionLine[];
  sources: PsseEmtSource[];
  loads: PsseEmtBranch[];
  dynamicModels?: PsseEmtDynamicModel[];
  sbaseMva: number;
  frequencyHz: number;
}

export interface PsseToEmtOptions {
  /** Optional parsed `.dyr` dynamic data for machine/exciter/governor/IBR projection. */
  dyrCase?: PsseDyrCase | undefined;
  /** Optional solved AC power-flow solution for exact Thévenin source & constant-Z load initialization. */
  powerFlow?: PowerFlowSolution | undefined;
  /** Target EMT time step in seconds for Bergeron travel-time selection (default: 50e-6 s). */
  dtEmtSec?: number | undefined;
  /** Automatically promote lines with travel time tau >= dtEmtSec to Bergeron model (default: true). */
  autoSelectBergeron?: boolean | undefined;
}

/**
 * Converts a PSS/E RAW power flow case (and optional `.dyr` dynamics) into an EMT Netlist representation.
 */
export function psseToEmtNetlist(psseCase: PsseCase, options?: PsseToEmtOptions): PsseEmtNetlist {
  const freq = psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60.0;
  const omega = 2 * Math.PI * freq;
  const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const dtEmtSec = options?.dtEmtSec ?? 50e-6;
  const autoBergeron = options?.autoSelectBergeron ?? true;

  const buses = new Map<string, PsseEmtBus>();
  const branches: PsseEmtBranch[] = [];
  const transformers: PsseEmtTransformer[] = [];
  const transmissionLines: PsseEmtTransmissionLine[] = [];
  const sources: PsseEmtSource[] = [];
  const loads: PsseEmtBranch[] = [];
  const dynamicModels: PsseEmtDynamicModel[] = [];

  // 1. Buses
  for (const bus of psseCase.buses.values()) {
    const busId = String(bus.i);
    const baseKv = bus.baseKv > 0 ? bus.baseKv : 138.0;
    buses.set(busId, {
      id: busId,
      name: bus.name.trim() || `Bus ${bus.i}`,
      baseKv,
      phaseCount: 3,
      connectedBranchIds: [],
    });
  }

  const pfBusByNum = new Map<number, PowerFlowSolution["buses"][number]>();
  if (options?.powerFlow) {
    for (const b of options.powerFlow.buses) {
      pfBusByNum.set(b.busNumber, b);
    }
  }

  // Sum active generator MBASE per bus so multi-unit buses split solved P/Q injection proportionally
  const busGenMbaseSum = new Map<number, number>();
  for (const gen of psseCase.generators) {
    if (gen.stat === 0) continue;
    const mb = gen.mbase > 0 ? gen.mbase : sbase;
    busGenMbaseSum.set(gen.i, (busGenMbaseSum.get(gen.i) ?? 0) + mb);
  }

  // 2. Generators -> EMT Sources
  let genIdx = 0;
  for (const gen of psseCase.generators) {
    if (gen.stat === 0) continue;
    genIdx++;
    const busId = String(gen.i);
    const bus = psseCase.buses.get(gen.i);
    const pfBus = pfBusByNum.get(gen.i);
    const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
    const vNomKv = (baseKv * Math.SQRT2) / Math.sqrt(3); // Peak phase-to-ground kV
    const mbase = gen.mbase > 0 ? gen.mbase : sbase;

    // Subtransient or internal impedance
    const zBase = (baseKv * baseKv) / mbase;
    const rOhm = gen.zr > 0 ? gen.zr * zBase : 0.05 * zBase;
    const xOhm = gen.zx > 0 ? gen.zx * zBase : 0.15 * zBase;
    const lHenry = xOhm / omega;

    let vPeakKv = gen.vs > 0 ? gen.vs * vNomKv : vNomKv;
    let phaseRad = ((bus?.va ?? 0) * Math.PI) / 180;

    if (pfBus && pfBus.vm > 1e-4) {
      // Back-calculate exact Thévenin internal EMF: E = V_bus + I_gen * Z_src
      const share = mbase / Math.max(1e-6, busGenMbaseSum.get(gen.i) ?? mbase);
      const pgPu = (pfBus.pgMw * share) / sbase;
      const qgPu = (pfBus.qgMvar * share) / sbase;
      const vaRad = (pfBus.va * Math.PI) / 180;
      const vRe = pfBus.vm * Math.cos(vaRad);
      const vIm = pfBus.vm * Math.sin(vaRad);
      const vMagSq = vRe * vRe + vIm * vIm;
      // I = conj(S / V) = (P*vRe + Q*vIm)/|V|^2 + j*(P*vIm - Q*vRe)/|V|^2
      const iRe = (pgPu * vRe + qgPu * vIm) / vMagSq;
      const iIm = (pgPu * vIm - qgPu * vRe) / vMagSq;
      const zBaseSys = (baseKv * baseKv) / sbase;
      const rSrcPu = rOhm / zBaseSys;
      const xSrcPu = xOhm / zBaseSys;
      const eRe = vRe + (iRe * rSrcPu - iIm * xSrcPu);
      const eIm = vIm + (iRe * xSrcPu + iIm * rSrcPu);
      vPeakKv = Math.hypot(eRe, eIm) * vNomKv;
      phaseRad = Math.atan2(eIm, eRe);
    }

    sources.push({
      id: `SRC_${gen.i}_${gen.id.trim() || genIdx}`,
      name: `Generator ${gen.i} [${gen.id.trim()}]`,
      bus: busId,
      vPeakKv,
      frequencyHz: freq,
      phaseRad,
      mvaRating: mbase,
      rSourceOhm: rOhm,
      lSourceH: lHenry,
    });
  }

  // 3. Branches -> Transmission Lines & Pi-Model Branches (or 2-winding Transformer if baseKv differs)
  let branchIdx = 0;
  for (const br of psseCase.branches) {
    if (br.st === 0) continue;
    branchIdx++;
    const toBusNum = Math.abs(br.j);
    const fromBusId = String(br.i);
    const toBusId = String(toBusNum);
    const fromBus = psseCase.buses.get(br.i);
    const toBus = psseCase.buses.get(toBusNum);
    const baseKv = fromBus && fromBus.baseKv > 0 ? fromBus.baseKv : 138.0;
    const toBaseKv = toBus && toBus.baseKv > 0 ? toBus.baseKv : baseKv;
    const branchId = `BR_${br.i}_${toBusNum}_${br.ckt.trim() || branchIdx}`;

    // In PSS/E per-unit, a branch connecting two different baseKv levels acts as an ideal nominal-ratio transformer
    if (Math.abs(baseKv - toBaseKv) / Math.max(baseKv, toBaseKv) > 1e-3) {
      transformers.push({
        id: branchId,
        fromBus: fromBusId,
        toBus: toBusId,
        mvaRating: sbase,
        primaryKv: baseKv,
        secondaryKv: toBaseKv,
        leakageReactancePu: Math.max(1e-4, br.x),
        resistancePu: Math.max(0, br.r),
        noLoadLossesPu: 0,
        tapRatio: 1.0,
        phaseShiftDeg: 0.0,
        windingConnection: "Yg-Yg",
      });
      buses.get(fromBusId)?.connectedBranchIds.push(branchId);
      buses.get(toBusId)?.connectedBranchIds.push(branchId);
      continue;
    }

    const zBase = (baseKv * baseKv) / sbase;

    const rOhm = Math.max(1e-4, br.r * zBase);
    const xOhm = Math.max(1e-4, br.x * zBase);
    const lHenry = xOhm / omega;
    const bSiemens = br.b / zBase;
    const cFarad = bSiemens / omega;

    const lengthKm = br.len > 0 ? br.len : 10.0;
    const travelTimeSec = cFarad > 1e-12 && lHenry > 1e-12 ? Math.sqrt(lHenry * cFarad) : 0.0;
    const surgeImpedanceOhm = cFarad > 1e-12 && lHenry > 1e-12 ? Math.sqrt(lHenry / cFarad) : undefined;
    const modelType: "pi" | "bergeron" = autoBergeron && travelTimeSec >= dtEmtSec ? "bergeron" : "pi";

    transmissionLines.push({
      id: branchId,
      fromBus: fromBusId,
      toBus: toBusId,
      lengthKm,
      rPerKm: rOhm / lengthKm,
      lPerKm: lHenry / lengthKm,
      cPerKm: cFarad / lengthKm,
      modelType,
      ...(travelTimeSec > 0 ? { travelTimeSec } : {}),
      ...(surgeImpedanceOhm !== undefined ? { surgeImpedanceOhm } : {}),
    });

    branches.push({
      id: branchId,
      kind: "transmission_line",
      fromBus: fromBusId,
      toBus: toBusId,
      resistanceOhm: rOhm,
      inductanceH: lHenry,
      capacitanceF: cFarad,
      status: "closed",
      metadata: { modelType, travelTimeSec, surgeImpedanceOhm },
    });

    buses.get(fromBusId)?.connectedBranchIds.push(branchId);
    buses.get(toBusId)?.connectedBranchIds.push(branchId);
  }

  // 4. Two-Winding & Three-Winding Transformers
  let xfmrIdx = 0;
  for (const xfmr of psseCase.transformers) {
    if (xfmr.stat === 0) continue;
    xfmrIdx++;
    const fromBusId = String(xfmr.i);
    const toBusId = String(xfmr.j);
    const fromBus = psseCase.buses.get(xfmr.i);
    const toBus = psseCase.buses.get(xfmr.j);
    const baseKv1 = fromBus && fromBus.baseKv > 0 ? fromBus.baseKv : 138.0;
    const baseKv2 = toBus && toBus.baseKv > 0 ? toBus.baseKv : 13.8;
    const xfmrId = `XFMR_${xfmr.i}_${xfmr.j}_${xfmr.ckt.trim() || xfmrIdx}`;
    const tapRatio =
      xfmr.windv1 && xfmr.windv1 > 0 ? xfmr.windv1 / (xfmr.windv2 && xfmr.windv2 > 0 ? xfmr.windv2 : 1.0) : 1.0;
    const phaseShiftDeg = xfmr.ang1 ?? 0.0;
    const windingConnection: "Yg-Yg" | "Yg-D" | "D-Yg" | "D-D" =
      Math.abs(Math.abs(phaseShiftDeg) - 30.0) < 2.0 ? (phaseShiftDeg > 0 ? "D-Yg" : "Yg-D") : "Yg-Yg";

    transformers.push({
      id: xfmrId,
      fromBus: fromBusId,
      toBus: toBusId,
      mvaRating: xfmr.sbase12 > 0 ? xfmr.sbase12 : sbase,
      primaryKv: baseKv1,
      secondaryKv: baseKv2,
      leakageReactancePu: xfmr.x12,
      resistancePu: Math.max(0, xfmr.r12 ?? 0),
      noLoadLossesPu: xfmr.mag1,
      tapRatio,
      phaseShiftDeg,
      windingConnection,
    });

    buses.get(fromBusId)?.connectedBranchIds.push(xfmrId);
    buses.get(toBusId)?.connectedBranchIds.push(xfmrId);

    if (xfmr.k !== 0 && psseCase.buses.has(xfmr.k)) {
      const tertBusId = String(xfmr.k);
      const tertBus = psseCase.buses.get(xfmr.k);
      const baseKv3 = tertBus && tertBus.baseKv > 0 ? tertBus.baseKv : 13.8;
      const starBusId = `STAR_${xfmr.i}_${xfmr.j}_${xfmr.k}_${xfmr.ckt.trim() || xfmrIdx}`;
      if (!buses.has(starBusId)) {
        buses.set(starBusId, {
          id: starBusId,
          name: starBusId,
          baseKv: baseKv1,
          phaseCount: 3,
          connectedBranchIds: [],
        });
      }

      // Remove direct i->j entry pushed above and replace with 3-winding delta-to-star legs Z1, Z2, Z3
      transformers.pop();
      buses.get(fromBusId)?.connectedBranchIds.pop();
      buses.get(toBusId)?.connectedBranchIds.pop();

      const scaleX = (xVal: number, sb: number | undefined): number => {
        if (xfmr.cz === 2 && sb && sb > 0) return xVal * (sbase / sb);
        return xVal;
      };
      const x12Pu = scaleX(xfmr.x12, xfmr.sbase12);
      const x23Pu = scaleX(xfmr.x23 ?? xfmr.x12, xfmr.sbase23 ?? xfmr.sbase12);
      const x31Pu = scaleX(xfmr.x31 ?? xfmr.x12, xfmr.sbase31 ?? xfmr.sbase12);
      const x1Star = Math.max(1e-4, 0.5 * (x12Pu + x31Pu - x23Pu));
      const x2Star = Math.max(1e-4, 0.5 * (x12Pu + x23Pu - x31Pu));
      const x3Star = Math.max(1e-4, 0.5 * (x23Pu + x31Pu - x12Pu));

      const w1Id = `${xfmrId}_W1`;
      const w2Id = `${xfmrId}_W2`;
      const w3Id = `${xfmrId}_W3`;
      transformers.push(
        {
          id: w1Id,
          fromBus: fromBusId,
          toBus: starBusId,
          mvaRating: xfmr.sbase12 > 0 ? xfmr.sbase12 : sbase,
          primaryKv: baseKv1,
          secondaryKv: baseKv1,
          leakageReactancePu: x1Star,
          noLoadLossesPu: xfmr.mag1,
          tapRatio: xfmr.windv1 > 0 ? xfmr.windv1 : 1.0,
          phaseShiftDeg,
          windingConnection,
        },
        {
          id: w2Id,
          fromBus: starBusId,
          toBus: toBusId,
          mvaRating: xfmr.sbase23 && xfmr.sbase23 > 0 ? xfmr.sbase23 : sbase,
          primaryKv: baseKv1,
          secondaryKv: baseKv2,
          leakageReactancePu: x2Star,
          noLoadLossesPu: 0,
          tapRatio: xfmr.windv2 && xfmr.windv2 > 0 ? 1.0 / xfmr.windv2 : 1.0,
          phaseShiftDeg: 0.0,
          windingConnection: "Yg-Yg",
        },
        {
          id: w3Id,
          fromBus: starBusId,
          toBus: tertBusId,
          mvaRating: xfmr.sbase31 && xfmr.sbase31 > 0 ? xfmr.sbase31 : sbase,
          primaryKv: baseKv1,
          secondaryKv: baseKv3,
          leakageReactancePu: x3Star,
          noLoadLossesPu: 0,
          tapRatio: xfmr.windv3 && xfmr.windv3 > 0 ? 1.0 / xfmr.windv3 : 1.0,
          phaseShiftDeg: -30.0,
          windingConnection: "Yg-D",
        },
      );
      buses.get(fromBusId)?.connectedBranchIds.push(w1Id);
      buses.get(starBusId)?.connectedBranchIds.push(w1Id, w2Id, w3Id);
      buses.get(toBusId)?.connectedBranchIds.push(w2Id);
      buses.get(tertBusId)?.connectedBranchIds.push(w3Id);
    }
  }

  // 5. Loads & Shunts -> Separate Parallel R, L, and C Shunt Branches to Ground
  let loadIdx = 0;
  for (const load of psseCase.loads) {
    if (load.status === 0) continue;
    loadIdx++;
    const busId = String(load.i);
    const bus = psseCase.buses.get(load.i);
    const pfBus = pfBusByNum.get(load.i);
    const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
    const vEffKv = pfBus && pfBus.vm > 1e-4 ? pfBus.vm * baseKv : baseKv;
    const loadTag = `LOAD_${load.i}_${load.id.trim() || loadIdx}`;

    if (load.pl > 0.001) {
      loads.push({
        id: `${loadTag}_R`,
        kind: "rlc",
        fromBus: busId,
        toBus: "GND",
        resistanceOhm: (vEffKv * vEffKv) / load.pl,
        inductanceH: 0,
        capacitanceF: 0,
        status: "closed",
      });
    }
    if (load.ql > 0.001) {
      const xOhm = (vEffKv * vEffKv) / load.ql;
      loads.push({
        id: `${loadTag}_L`,
        kind: "rlc",
        fromBus: busId,
        toBus: "GND",
        resistanceOhm: 0,
        inductanceH: xOhm / omega,
        capacitanceF: 0,
        status: "closed",
      });
    } else if (load.ql < -0.001) {
      const xcOhm = (vEffKv * vEffKv) / Math.abs(load.ql);
      loads.push({
        id: `${loadTag}_C`,
        kind: "rlc",
        fromBus: busId,
        toBus: "GND",
        resistanceOhm: 0,
        inductanceH: 0,
        capacitanceF: 1.0 / (omega * xcOhm),
        status: "closed",
      });
    }
  }

  let fixedShuntIdx = 0;
  for (const shunt of psseCase.fixedShunts) {
    if (shunt.status === 0) continue;
    fixedShuntIdx++;
    const busId = String(shunt.i);
    const bus = psseCase.buses.get(shunt.i);
    const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
    const shuntTag = `FSHUNT_${shunt.i}_${shunt.id.trim() || fixedShuntIdx}`;

    if (shunt.gl > 0.001) {
      loads.push({
        id: `${shuntTag}_R`,
        kind: "rlc",
        fromBus: busId,
        toBus: "GND",
        resistanceOhm: (baseKv * baseKv) / shunt.gl,
        inductanceH: 0,
        capacitanceF: 0,
        status: "closed",
      });
    }
    if (shunt.bl > 0.001) {
      const xcOhm = (baseKv * baseKv) / shunt.bl;
      loads.push({
        id: `${shuntTag}_C`,
        kind: "rlc",
        fromBus: busId,
        toBus: "GND",
        resistanceOhm: 0,
        inductanceH: 0,
        capacitanceF: 1.0 / (omega * xcOhm),
        status: "closed",
      });
    } else if (shunt.bl < -0.001) {
      const xOhm = (baseKv * baseKv) / Math.abs(shunt.bl);
      loads.push({
        id: `${shuntTag}_L`,
        kind: "rlc",
        fromBus: busId,
        toBus: "GND",
        resistanceOhm: 0,
        inductanceH: xOhm / omega,
        capacitanceF: 0,
        status: "closed",
      });
    }
  }

  let switchedShuntIdx = 0;
  for (const sw of psseCase.switchedShunts) {
    if (sw.stat === 0) continue;
    switchedShuntIdx++;
    const busId = String(sw.i);
    const bus = psseCase.buses.get(sw.i);
    const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
    const bMvar = Math.abs(sw.binit) > 1e-6 ? sw.binit : sw.n1 * sw.b1;
    const swTag = `SWSHUNT_${sw.i}_${switchedShuntIdx}`;

    if (bMvar > 0.001) {
      const xcOhm = (baseKv * baseKv) / bMvar;
      loads.push({
        id: `${swTag}_C`,
        kind: "rlc",
        fromBus: busId,
        toBus: "GND",
        resistanceOhm: 0,
        inductanceH: 0,
        capacitanceF: 1.0 / (omega * xcOhm),
        status: "closed",
      });
    } else if (bMvar < -0.001) {
      const xOhm = (baseKv * baseKv) / Math.abs(bMvar);
      loads.push({
        id: `${swTag}_L`,
        kind: "rlc",
        fromBus: busId,
        toBus: "GND",
        resistanceOhm: 0,
        inductanceH: xOhm / omega,
        capacitanceF: 0,
        status: "closed",
      });
    }
  }

  // 6. Optional `.dyr` Dynamic Models -> EMT Synchronous Machines / CSMF Controls / IBR Controllers
  if (options?.dyrCase) {
    let dynIdx = 0;
    for (const rec of options.dyrCase.records) {
      if (!psseCase.buses.has(rec.ibus)) continue;
      dynIdx++;
      const name = rec.model.toUpperCase();
      let emtTargetKind: PsseEmtDynamicModel["emtTargetKind"] = "custom_companion";
      const params: Record<string, number> = {};

      if (name === "GENROU" || name === "GENSAL" || name === "GENCLS") {
        emtTargetKind = "sync_generator";
        const np = rec.namedParams;
        if (name === "GENCLS") {
          params["H"] = np["H"] ?? rec.con[0] ?? 4.0;
          params["D"] = np["D"] ?? rec.con[1] ?? 2.0;
        } else if (name === "GENSAL") {
          params["Td0p"] = np["Td0p"] ?? np["Tdp0"] ?? rec.con[0] ?? 6.0;
          params["Td0pp"] = np["Td0pp"] ?? np["Tdpp0"] ?? rec.con[1] ?? 0.05;
          params["H"] = np["H"] ?? rec.con[3] ?? 4.0;
          params["D"] = np["D"] ?? rec.con[4] ?? 2.0;
          params["Xd"] = np["Xd"] ?? rec.con[5] ?? 1.8;
          params["Xq"] = np["Xq"] ?? rec.con[6] ?? 1.2;
          params["Xdp"] = np["Xdp"] ?? rec.con[7] ?? 0.3;
          params["Xdpp"] = np["Xdpp"] ?? rec.con[8] ?? 0.2;
        } else {
          params["Td0p"] = np["Td0p"] ?? np["Tdp0"] ?? rec.con[0] ?? 6.0;
          params["Td0pp"] = np["Td0pp"] ?? np["Tdpp0"] ?? rec.con[1] ?? 0.05;
          params["H"] = np["H"] ?? rec.con[4] ?? 4.0;
          params["D"] = np["D"] ?? rec.con[5] ?? 2.0;
          params["Xd"] = np["Xd"] ?? rec.con[6] ?? 1.8;
          params["Xq"] = np["Xq"] ?? rec.con[7] ?? 1.7;
          params["Xdp"] = np["Xdp"] ?? rec.con[8] ?? 0.3;
          params["Xdpp"] = np["Xdpp"] ?? rec.con[10] ?? 0.2;
        }
      } else if (name.startsWith("EX") || name === "SEXS" || name === "IEEEX1" || name === "ESST4B") {
        emtTargetKind = "exciter_csmf";
        const np = rec.namedParams;
        params["Ka"] = np["Ka"] ?? np["K"] ?? np["KA"] ?? (name === "SEXS" ? rec.con[2] : rec.con[1]) ?? 50.0;
        params["Ta"] = np["Ta"] ?? np["Te"] ?? np["TA"] ?? (name === "SEXS" ? rec.con[3] : rec.con[2]) ?? 0.05;
        const rawVmax =
          np["Vrmax"] ?? np["Emax"] ?? np["Vamax"] ?? np["VRMAX"] ?? (name === "SEXS" ? rec.con[5] : rec.con[4]) ?? 5.0;
        const rawVmin =
          np["Vrmin"] ??
          np["Emin"] ??
          np["Vamin"] ??
          np["VRMIN"] ??
          (name === "SEXS" ? rec.con[4] : rec.con[5]) ??
          -5.0;
        params["Vrmax"] = Math.max(rawVmin, rawVmax);
        params["Vrmin"] = Math.min(rawVmin, rawVmax);
      } else if (name.startsWith("TGOV") || name === "HYGOV" || name === "IEESGO" || name === "GGOV1") {
        emtTargetKind = "governor_csmf";
        const np = rec.namedParams;
        params["R"] = np["R"] ?? rec.con[0] ?? 0.05;
        params["T1"] = np["T1"] ?? rec.con[1] ?? 0.5;
        params["Vmax"] = np["Vmax"] ?? rec.con[2] ?? 1.05;
        params["Vmin"] = np["Vmin"] ?? rec.con[3] ?? 0.0;
      } else if (name.startsWith("REG") || name.startsWith("REE") || name.startsWith("REP")) {
        emtTargetKind = "ibr_controller";
        for (let i = 0; i < Math.min(rec.con.length, 8); i++) {
          params[`CON_${i + 1}`] = rec.con[i]!;
        }
      } else {
        for (let i = 0; i < Math.min(rec.con.length, 6); i++) {
          params[`CON_${i + 1}`] = rec.con[i]!;
        }
      }

      dynamicModels.push({
        id: `DYN_${rec.ibus}_${rec.id.trim() || "1"}_${name}_${dynIdx}`,
        busId: String(rec.ibus),
        machineId: rec.id.trim() || "1",
        psseModelName: name,
        emtTargetKind,
        params,
      });
    }
  }

  return {
    buses,
    branches,
    transformers,
    transmissionLines,
    sources,
    loads,
    ...(dynamicModels.length > 0 ? { dynamicModels } : {}),
    sbaseMva: sbase,
    frequencyHz: freq,
  };
}

export interface EmtBufferZoneExtractionResult {
  /** Buses inside the k-hop EMT study zone. */
  emtBusNumbers: number[];
  /** Boundary buses interfacing the EMT zone to the external TS grid. */
  boundaryBusNumbers: number[];
  /** Converted EMT netlist for the k-hop study zone. */
  emtNetlist: PsseEmtNetlist;
  /** Ward-reduced external TS case retaining the boundary buses. */
  externalWardEquivalent: WardEquivalentResult;
}

/**
 * Extracts a k-hop EMT buffer zone around `focusBuses` from a bulk PSS/E case
 * (analogous to E-TRAN buffer-zone extraction):
 * - Performs BFS up to `hops` branches/transformers from `focusBuses`.
 * - Identifies boundary buses connecting the EMT zone to the external grid.
 * - Converts the k-hop subgraph to an EMT netlist (`psseToEmtNetlist`).
 * - Computes a Ward equivalent (`reduceNetworkEquivalent`) of the external grid.
 */
export function extractEmtBufferZone(
  psseCase: PsseCase,
  focusBuses: number[],
  hops = 2,
  options?: PsseToEmtOptions,
): EmtBufferZoneExtractionResult {
  // Build adjacency list from active branches & transformers
  const adj = new Map<number, Set<number>>();
  const link = (a: number, b: number) => {
    if (!adj.has(a)) adj.set(a, new Set());
    if (!adj.has(b)) adj.set(b, new Set());
    adj.get(a)!.add(b);
    adj.get(b)!.add(a);
  };
  for (const br of psseCase.branches) {
    if (br.st !== 0) link(br.i, Math.abs(br.j));
  }
  for (const tf of psseCase.transformers) {
    if (tf.stat !== 0) {
      link(tf.i, tf.j);
      if (tf.k !== 0) link(tf.i, tf.k);
    }
  }

  const visited = new Set<number>();
  let frontier = new Set<number>(focusBuses.filter((b) => psseCase.buses.has(b)));
  for (const b of frontier) visited.add(b);

  for (let depth = 0; depth < Math.max(0, hops); depth++) {
    const next = new Set<number>();
    for (const u of frontier) {
      for (const v of adj.get(u) ?? []) {
        if (!visited.has(v) && psseCase.buses.has(v)) {
          visited.add(v);
          next.add(v);
        }
      }
    }
    frontier = next;
    if (frontier.size === 0) break;
  }

  // Boundary buses are EMT-zone buses that have at least one neighbor outside the EMT zone
  const boundaryBusNumbers: number[] = [];
  for (const u of visited) {
    const neighbors = adj.get(u);
    if (neighbors) {
      for (const v of neighbors) {
        if (!visited.has(v)) {
          boundaryBusNumbers.push(u);
          break;
        }
      }
    }
  }

  const emtBusNumbers = Array.from(visited).sort((a, b) => a - b);
  boundaryBusNumbers.sort((a, b) => a - b);

  // Build sub-case containing only EMT-zone buses and internal equipment
  const subBuses = new Map<number, typeof psseCase.buses extends Map<number, infer V> ? V : never>();
  for (const b of emtBusNumbers) {
    const rec = psseCase.buses.get(b);
    if (rec) subBuses.set(b, { ...rec });
  }
  const emtSubCase: PsseCase = {
    ...psseCase,
    buses: subBuses,
    loads: psseCase.loads.filter((l) => visited.has(l.i)),
    fixedShunts: psseCase.fixedShunts.filter((s) => visited.has(s.i)),
    generators: psseCase.generators.filter((g) => visited.has(g.i)),
    branches: psseCase.branches.filter((br) => visited.has(br.i) && visited.has(Math.abs(br.j))),
    transformers: psseCase.transformers.filter(
      (tf) => visited.has(tf.i) && visited.has(tf.j) && (!tf.k || visited.has(tf.k)),
    ),
    switchedShunts: psseCase.switchedShunts.filter((s) => visited.has(s.i)),
  };

  const emtNetlist = psseToEmtNetlist(emtSubCase, options);
  const retainedForWard = boundaryBusNumbers.length > 0 ? boundaryBusNumbers : emtBusNumbers;
  const externalWardEquivalent = reduceNetworkEquivalent(psseCase, retainedForWard);

  return {
    emtBusNumbers,
    boundaryBusNumbers,
    emtNetlist,
    externalWardEquivalent,
  };
}

// ============================================================================
// PSCAD `.pscx` Schematic Auto-Layout & XML Generator (E-TRAN Tier 3)
// ============================================================================

export interface PscxLayoutPoint {
  x: number;
  y: number;
}

export interface PscxLayoutBus {
  id: string;
  name: string;
  x: number;
  y: number;
  layer: number;
  phaseCount: number;
  baseKv: number;
}

export interface PscxLayoutComponent {
  id: string;
  definitionName: string;
  instanceName: string;
  x: number;
  y: number;
  width: number;
  height: number;
  parameters: Record<string, string | number>;
}

export interface PscxLayoutWire {
  id: string;
  vertices: PscxLayoutPoint[];
}

export interface PscxAutoLayoutResult {
  buses: PscxLayoutBus[];
  components: PscxLayoutComponent[];
  wires: PscxLayoutWire[];
  bounds: { minX: number; minY: number; maxX: number; maxY: number; width: number; height: number };
  layerCount: number;
}

export interface PsseToPscxSchematicOptions extends PsseToEmtOptions {
  /** PSCAD project name (default: `"PSSE_AutoLayout"`). */
  projectName?: string | undefined;
  /** PSCAD XML version attribute (default: `"5.0"`). */
  pscadVersion?: string | undefined;
  /** Simulation duration in seconds (default: `0.5`). */
  durationSec?: number | undefined;
  /** Horizontal spacing between topological bus layers in px (snapped to 18 px grid; default: `360`). */
  layerSpacingX?: number | undefined;
  /** Vertical spacing between buses in the same layer in px (snapped to 18 px grid; default: `216`). */
  busSpacingY?: number | undefined;
  /** Origin X coordinate in px (default: `180`). */
  originX?: number | undefined;
  /** Origin Y coordinate in px (default: `180`). */
  originY?: number | undefined;
}

function snap18(v: number): number {
  return Math.round(v / 18) * 18;
}

function escapePscxAttr(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function routeOrthogonal(p1: PscxLayoutPoint, p2: PscxLayoutPoint): PscxLayoutPoint[] {
  const x1 = snap18(p1.x);
  const y1 = snap18(p1.y);
  const x2 = snap18(p2.x);
  const y2 = snap18(p2.y);
  if (x1 === x2 || y1 === y2) {
    return [
      { x: x1, y: y1 },
      { x: x2, y: y2 },
    ];
  }
  const xMid = snap18(0.5 * (x1 + x2));
  return [
    { x: x1, y: y1 },
    { x: xMid, y: y1 },
    { x: xMid, y: y2 },
    { x: x2, y: y2 },
  ];
}

/**
 * Converts a PSS/E `.raw` (+ optional `.dyr`) case into a visually laid-out PSCAD v4/v5
 * `.pscx` XML schematic with layered BFS bus placement, barycenter crossing reduction,
 * parallel-circuit offset, 18-pixel grid snapping, and orthogonal Manhattan wire routing.
 */
export function psseToPscxSchematic(
  psseCase: PsseCase,
  options: PsseToPscxSchematicOptions = {},
): { pscxXml: string; layout: PscxAutoLayoutResult; netlist: PsseEmtNetlist } {
  const netlist = psseToEmtNetlist(psseCase, options);
  const projectName = options.projectName ?? "PSSE_AutoLayout";
  const pscadVersion = options.pscadVersion ?? "5.0";
  const dtUs = Math.round((options.dtEmtSec ?? 50e-6) * 1e6);
  const durationSec = options.durationSec ?? 0.5;
  const layerSpacingX = snap18(Math.max(180, options.layerSpacingX ?? 360));
  const busSpacingY = snap18(Math.max(108, options.busSpacingY ?? 216));
  const originX = snap18(options.originX ?? 180);
  const originY = snap18(options.originY ?? 180);

  // 1. Build undirected bus adjacency for layered BFS placement
  const busIds = Array.from(netlist.buses.keys());
  const adj = new Map<string, Set<string>>();
  for (const id of busIds) adj.set(id, new Set());
  const addEdge = (u: string, v: string) => {
    if (adj.has(u) && adj.has(v) && u !== v) {
      adj.get(u)!.add(v);
      adj.get(v)!.add(u);
    }
  };
  for (const br of netlist.branches) addEdge(br.fromBus, br.toBus);
  for (const tl of netlist.transmissionLines) addEdge(tl.fromBus, tl.toBus);
  for (const tf of netlist.transformers) addEdge(tf.fromBus, tf.toBus);

  // Seed BFS with slack/source buses so generation sits cleanly on the left (layer 0)
  const layerOf = new Map<string, number>();
  const seeds: string[] = [];
  for (const src of netlist.sources) {
    if (netlist.buses.has(src.bus) && !seeds.includes(src.bus)) seeds.push(src.bus);
  }
  if (seeds.length === 0 && busIds.length > 0) seeds.push(busIds[0]!);

  const queue: string[] = [];
  for (const s of seeds) {
    layerOf.set(s, 0);
    queue.push(s);
  }
  let qHead = 0;
  while (qHead < queue.length) {
    const u = queue[qHead++]!;
    const lu = layerOf.get(u)!;
    for (const v of adj.get(u) ?? []) {
      if (!layerOf.has(v)) {
        layerOf.set(v, lu + 1);
        queue.push(v);
      }
    }
  }
  // Place any disconnected islands in a trailing layer
  let maxLayer = 0;
  for (const l of layerOf.values()) maxLayer = Math.max(maxLayer, l);
  for (const id of busIds) {
    if (!layerOf.has(id)) {
      layerOf.set(id, maxLayer + 1);
    }
  }
  for (const l of layerOf.values()) maxLayer = Math.max(maxLayer, l);

  const layers: string[][] = Array.from({ length: maxLayer + 1 }, () => []);
  for (const id of busIds) {
    layers[layerOf.get(id)!]!.push(id);
  }

  // 2. Barycenter ordering per layer to minimize edge crossings
  const yOrderOf = new Map<string, number>();
  for (let l = 0; l < layers.length; l++) {
    const row = layers[l]!;
    if (l === 0) {
      row.sort();
    } else {
      row.sort((a, b) => {
        const bary = (id: string) => {
          let sum = 0;
          let cnt = 0;
          for (const nb of adj.get(id) ?? []) {
            if ((layerOf.get(nb) ?? 0) < l && yOrderOf.has(nb)) {
              sum += yOrderOf.get(nb)!;
              cnt++;
            }
          }
          return cnt > 0 ? sum / cnt : 0;
        };
        return bary(a) - bary(b) || a.localeCompare(b);
      });
    }
    for (let idx = 0; idx < row.length; idx++) {
      yOrderOf.set(row[idx]!, idx);
    }
  }

  // 3. Assign snapped 18-px canvas coordinates to each bus
  const layoutBuses: PscxLayoutBus[] = [];
  const busPos = new Map<string, PscxLayoutPoint>();
  for (let l = 0; l < layers.length; l++) {
    const row = layers[l]!;
    for (let idx = 0; idx < row.length; idx++) {
      const id = row[idx]!;
      const bus = netlist.buses.get(id)!;
      const x = snap18(originX + l * layerSpacingX);
      const y = snap18(originY + idx * busSpacingY);
      busPos.set(id, { x, y });
      layoutBuses.push({
        id: bus.id,
        name: bus.name,
        x,
        y,
        layer: l,
        phaseCount: bus.phaseCount,
        baseKv: bus.baseKv,
      });
    }
  }

  const components: PscxLayoutComponent[] = [];
  const wires: PscxLayoutWire[] = [];
  let compSeq = 1;
  let wireSeq = 1;
  const nextCompId = (prefix: string) => `${prefix}_${compSeq++}`;
  const nextWireId = () => `W_${wireSeq++}`;

  // Track parallel edge offsets between the same pair of buses
  const pairCounts = new Map<string, number>();
  const nextEdgeOffset = (u: string, v: string): number => {
    const key = u < v ? `${u}|${v}` : `${v}|${u}`;
    const idx = pairCounts.get(key) ?? 0;
    pairCounts.set(key, idx + 1);
    if (idx === 0) return 0;
    const mag = Math.ceil(idx / 2) * 54;
    return idx % 2 === 1 ? -mag : mag;
  };

  // 4. Place series transmission lines using `master:tline` with lowercase `model` and per-km R, L, C
  for (const tl of netlist.transmissionLines) {
    const pFrom = busPos.get(tl.fromBus);
    const pTo = busPos.get(tl.toBus);
    if (!pFrom || !pTo) continue;
    const yOff = nextEdgeOffset(tl.fromBus, tl.toBus);
    const xMid = snap18(0.5 * (pFrom.x + pTo.x));
    const yMid = snap18(0.5 * (pFrom.y + pTo.y) + yOff);
    components.push({
      id: nextCompId("TL"),
      definitionName: "master:tline",
      instanceName: tl.id,
      x: xMid,
      y: yMid,
      width: 72,
      height: 36,
      parameters: {
        model: tl.modelType.toLowerCase(),
        Length: Number(tl.lengthKm.toFixed(4)),
        R: Number(tl.rPerKm.toFixed(6)),
        L: Number(tl.lPerKm.toFixed(8)),
        C: Number(tl.cPerKm.toFixed(11)),
      },
    });
    wires.push({ id: nextWireId(), vertices: routeOrthogonal(pFrom, { x: xMid - 36, y: yMid }) });
    wires.push({ id: nextWireId(), vertices: routeOrthogonal({ x: xMid + 36, y: yMid }, pTo) });
  }

  // 5. Place series transformers (`master:xfmr-3p2w` N1 at x-54, N2 at x+36, Connection parameter)
  for (const tf of netlist.transformers) {
    const pFrom = busPos.get(tf.fromBus);
    const pTo = busPos.get(tf.toBus);
    if (!pFrom || !pTo) continue;
    const yOff = nextEdgeOffset(tf.fromBus, tf.toBus);
    const xMid = snap18(0.5 * (pFrom.x + pTo.x));
    const yMid = snap18(0.5 * (pFrom.y + pTo.y) + yOff);
    components.push({
      id: nextCompId("XFMR"),
      definitionName: "master:xfmr-3p2w",
      instanceName: tf.id,
      x: xMid,
      y: yMid,
      width: 90,
      height: 54,
      parameters: {
        Tmva: Number(tf.mvaRating.toFixed(3)),
        f: netlist.frequencyHz,
        V1: Number(tf.primaryKv.toFixed(3)),
        V2: Number(tf.secondaryKv.toFixed(3)),
        Xl: Number(tf.leakageReactancePu.toFixed(6)),
        Connection: tf.windingConnection,
      },
    });
    wires.push({ id: nextWireId(), vertices: routeOrthogonal(pFrom, { x: xMid - 54, y: yMid }) });
    wires.push({ id: nextWireId(), vertices: routeOrthogonal({ x: xMid + 36, y: yMid }, pTo) });
  }

  // 6. Place sources / generators to the left of their buses (`V` = L-L RMS kV, `f`, `Ph`, `R`, `L`)
  const srcCountPerBus = new Map<string, number>();
  for (const src of netlist.sources) {
    const pBus = busPos.get(src.bus);
    if (!pBus) continue;
    const idx = srcCountPerBus.get(src.bus) ?? 0;
    srcCountPerBus.set(src.bus, idx + 1);
    const xSrc = snap18(pBus.x - 108);
    const ySrc = snap18(pBus.y - idx * 72);
    const vRmsLLKv = (src.vPeakKv * Math.sqrt(3.0)) / Math.SQRT2;
    components.push({
      id: nextCompId("SRC"),
      definitionName: "master:source_3",
      instanceName: src.name,
      x: xSrc,
      y: ySrc,
      width: 54,
      height: 54,
      parameters: {
        V: Number(vRmsLLKv.toFixed(4)),
        f: src.frequencyHz,
        Ph: Number(((src.phaseRad * 180.0) / Math.PI).toFixed(4)),
        R: Number((src.rSourceOhm ?? 1.0).toFixed(6)),
        L: Number((src.lSourceH ?? 0.05).toFixed(6)),
        MVA: Number(src.mvaRating.toFixed(3)),
      },
    });
    wires.push({ id: nextWireId(), vertices: routeOrthogonal({ x: xSrc + 36, y: ySrc }, pBus) });
  }

  // 7. Place 1-port `master:fixed_load` (port N at (0,-18), { PO, QO, VBO, FR }) & 2-port shunt C/L/RLC to ground
  const loadCountPerBus = new Map<string, number>();
  let psseLoadIdx = 0;
  for (const ld of psseCase.loads) {
    if (ld.status === 0) continue;
    psseLoadIdx++;
    const busId = String(ld.i);
    const pBus = busPos.get(busId);
    if (!pBus) continue;
    const bus = psseCase.buses.get(ld.i);
    const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
    const idx = loadCountPerBus.get(busId) ?? 0;
    loadCountPerBus.set(busId, idx + 1);
    const xLd = snap18(pBus.x + idx * 72);
    const yLd = snap18(pBus.y + 72);
    const instName = `LOAD_${ld.i}_${ld.id.trim() || psseLoadIdx}`;
    components.push({
      id: nextCompId("LOAD"),
      definitionName: "master:fixed_load",
      instanceName: instName,
      x: xLd,
      y: yLd,
      width: 54,
      height: 54,
      parameters: {
        PO: Number(ld.pl.toFixed(4)),
        QO: Number(ld.ql.toFixed(4)),
        VBO: Number(baseKv.toFixed(3)),
        FR: Number(netlist.frequencyHz.toFixed(2)),
      },
    });
    wires.push({ id: nextWireId(), vertices: routeOrthogonal(pBus, { x: xLd, y: yLd - 18 }) });
  }

  for (const sh of netlist.loads) {
    if (sh.id.startsWith("LOAD_")) continue;
    const pBus = busPos.get(sh.fromBus);
    if (!pBus) continue;
    const idx = loadCountPerBus.get(sh.fromBus) ?? 0;
    loadCountPerBus.set(sh.fromBus, idx + 1);
    const xSh = snap18(pBus.x + idx * 90);
    const ySh = snap18(pBus.y + 72);
    const isPureC = sh.capacitanceF > 0 && sh.resistanceOhm === 0 && sh.inductanceH === 0;
    const isPureL = sh.inductanceH > 0 && sh.resistanceOhm === 0 && sh.capacitanceF === 0;
    const defn = isPureC ? "master:capacitor" : isPureL ? "master:inductor" : "master:rlc";
    const parameters: Record<string, string | number> = isPureC
      ? { C: Number(sh.capacitanceF.toFixed(11)) }
      : isPureL
        ? { L: Number(sh.inductanceH.toFixed(8)) }
        : {
            R: Number(sh.resistanceOhm.toFixed(4)),
            L: Number(sh.inductanceH.toFixed(8)),
            C: Number(sh.capacitanceF.toFixed(11)),
          };
    components.push({
      id: nextCompId("SHUNT"),
      definitionName: defn,
      instanceName: sh.id,
      x: xSh,
      y: ySh,
      width: 36,
      height: 36,
      parameters,
    });
    const xGnd = snap18(xSh + 18);
    const yGnd = snap18(ySh + 54);
    components.push({
      id: nextCompId("GND"),
      definitionName: "master:ground",
      instanceName: `GND_${sh.id}`,
      x: xGnd,
      y: yGnd,
      width: 36,
      height: 36,
      parameters: {},
    });
    wires.push({ id: nextWireId(), vertices: routeOrthogonal(pBus, { x: xSh - 18, y: ySh }) });
    wires.push({ id: nextWireId(), vertices: routeOrthogonal({ x: xSh + 18, y: ySh }, { x: xGnd, y: yGnd - 18 }) });
  }

  // 8. Compute schematic bounding box
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const expand = (x: number, y: number) => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };
  for (const b of layoutBuses) expand(b.x, b.y);
  for (const c of components) expand(c.x, c.y);
  for (const w of wires) for (const pt of w.vertices) expand(pt.x, pt.y);
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 0;
    maxY = 0;
  }

  // 9. Serialize to PSCAD v4/v5-compatible `.pscx` XML
  const xmlLines: string[] = [
    `<?xml version="1.0" encoding="utf-8"?>`,
    `<project name="${escapePscxAttr(projectName)}" version="${escapePscxAttr(pscadVersion)}" type="case">`,
    `  <paramlist name="Settings">`,
    `    <param name="time_step" value="${dtUs}" />`,
    `    <param name="time_duration" value="${durationSec}" />`,
    `    <param name="StartType" value="0" />`,
    `    <param name="Frequency" value="${netlist.frequencyHz}" />`,
    `  </paramlist>`,
    `  <definitions>`,
    `  <Definition classid="Station" name="Main" id="Main">`,
    `    <schematic classid="UserCanvas">`,
  ];
  for (const b of layoutBuses) {
    xmlLines.push(
      `      <Bus id="${escapePscxAttr(b.id)}" name="${escapePscxAttr(b.name)}" x="${b.x}" y="${b.y}" phases="${b.phaseCount}" vbase="${b.baseKv}" />`,
    );
  }
  for (const c of components) {
    const params = Object.entries(c.parameters);
    if (params.length === 0) {
      xmlLines.push(
        `      <User classid="UserCmp" id="${escapePscxAttr(c.id)}" defn="${escapePscxAttr(c.definitionName)}" x="${c.x}" y="${c.y}" name="${escapePscxAttr(c.instanceName)}" w="${c.width}" h="${c.height}" />`,
      );
    } else {
      xmlLines.push(
        `      <User classid="UserCmp" id="${escapePscxAttr(c.id)}" defn="${escapePscxAttr(c.definitionName)}" x="${c.x}" y="${c.y}" name="${escapePscxAttr(c.instanceName)}" w="${c.width}" h="${c.height}">`,
      );
      xmlLines.push(`        <paramlist>`);
      for (const [k, v] of params) {
        xmlLines.push(`          <param name="${escapePscxAttr(k)}" value="${escapePscxAttr(String(v))}" />`);
      }
      xmlLines.push(`        </paramlist>`);
      xmlLines.push(`      </User>`);
    }
  }
  for (const w of wires) {
    const pts = w.vertices.map((pt) => `<vertex x="${pt.x}" y="${pt.y}" />`).join("");
    xmlLines.push(`      <Wire classid="WireOrthogonal" id="${escapePscxAttr(w.id)}" x="0" y="0">${pts}</Wire>`);
  }
  xmlLines.push(`    </schematic>`);
  xmlLines.push(`  </Definition>`);
  xmlLines.push(`  </definitions>`);
  xmlLines.push(`</project>`);

  return {
    pscxXml: xmlLines.join("\n"),
    layout: {
      buses: layoutBuses,
      components,
      wires,
      bounds: { minX, minY, maxX, maxY, width: maxX - minX, height: maxY - minY },
      layerCount: layers.length,
    },
    netlist,
  };
}
