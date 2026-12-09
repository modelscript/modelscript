// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/psse — Step-Wise `PhasorNetworkParticipant` Implementation (`PssePhasorParticipant`)
 *
 * Exposes PSS/E positive-sequence and 3-sequence (pos/neg/zero) electro-mechanical
 * transient stability simulation as an incremental, lock-stepped `PhasorNetworkParticipant`
 * with state rollback (`getState`/`setState`), dynamic multi-port Kron-reduced Thévenin
 * boundary equivalents (`Y_eq`), and coordinated t=0 steady-state power-flow initialization.
 */

import type {
  ComplexPhasor,
  FmiLsRmsCompanionInstance,
  MultiPortBoundaryEquivalent,
  PhasorBoundaryBusVoltage,
  PhasorBoundaryInjection,
  PhasorInitResult,
  PhasorMacroStepResult,
  PhasorNetworkParticipant,
  PhasorTrajectoryResult,
} from "@modelscript/exchange";
import {
  computeAmdOrdering,
  sparseLuAnalyze,
  sparseLuSolve,
  SparseTripletBuilder,
  type SparseSymbolicAnalysis,
} from "@modelscript/runtime";
import { extractPowerFlowNetlist, type PowerFlowNetlist } from "../netlist/powerflow-netlist.js";
import { computeMultiPortThevenin, scanExternalNetworkAdmittance } from "../netlist/ward-equivalencer.js";
import { resolveDyrModelSchema } from "../schema/index.js";
import type { PsseCase, PsseDyrCase, PsseSeqCase } from "../types.js";
import { solvePowerFlow } from "./ac-powerflow.js";

interface DynamicGenState {
  busIdx: number;
  busNumber: number;
  id: string;
  mbase: number;
  ratingScale: number;
  hSec: number;
  damping: number;
  useSubtransient: boolean;
  isSalient: boolean;
  isExpSat: boolean;
  kis: number;
  raMach: number;
  xdMach: number;
  xqMach: number;
  xdpMach: number;
  xqpMach: number;
  xdppMach: number;
  xqppMach: number;
  xlMach: number;
  td0ppSec: number;
  tq0pSec: number;
  tq0ppSec: number;
  k1d: number;
  k3d: number;
  k4d: number;
  k1q: number;
  k3q: number;
  k4q: number;
  satQScale: number;
  s10: number;
  s12: number;
  ygMachRe: number;
  ygMachIm: number;
  ygSysRe: number;
  ygSysIm: number;
  xdPrimePu: number; // on system MVA base
  ePrimeMag: number; // Epq for 6th/5th-order or E' for 3rd/2nd-order
  epdPu: number;
  psikdPu: number;
  psikqPu: number;
  deltaRad: number;
  omegaPu: number;
  pmPu: number;
  // Optional closed-loop Exciter (SEXS/EXST1/IEEEX1/ESST4B)
  hasExciter: boolean;
  vRefPu: number;
  ka: number;
  taSec: number;
  td0pSec: number;
  efd0: number;
  efdPu: number;
  efdMin: number;
  efdMax: number;
  // Optional closed-loop Governor (TGOV1/HYGOV/IEESGO/GGOV1)
  hasGovernor: boolean;
  pRefPu: number;
  droopR: number;
  tGovSec: number;
  pMinPu: number;
  pMaxPu: number;
}

function evalPhasorQuadraticSe(u: number, s10: number, s12: number): number {
  if (s10 <= 0.0 || s12 <= 0.0 || u <= 0.0) return 0.0;
  const a = Math.sqrt((s10 * 1.0) / (s12 * 1.2));
  if (!Number.isFinite(a) || Math.abs(a - 1.0) < 1e-9) return 0.0;
  const A = 1.2 - (1.0 - 1.2) / (a - 1.0);
  if (u <= A) return 0.0;
  const B = (s12 * 1.2 * Math.pow(a - 1.0, 2)) / Math.pow(1.0 - 1.2, 2);
  return (B * Math.pow(u - A, 2)) / u;
}

function evalPhasorExponentialSe(u: number, s10: number, s12: number): number {
  if (s10 <= 0.0 || s12 <= 0.0 || u <= 0.0) return 0.0;
  const x = Math.log(s12 / s10) / Math.log(1.2);
  if (!Number.isFinite(x)) return 0.0;
  return s10 * Math.pow(u, x);
}

interface DynamicIbrState {
  busIdx: number;
  busNumber: number;
  id: string;
  pRefPu: number;
  qRefPu: number;
  vRefPu: number;
  kQv: number; // LVRT reactive current support gain
  iMaxPu: number;
  ipPu: number;
  iqPu: number;
}

export interface PssePhasorSnapshot {
  tSec: number;
  topologyVersion: number;
  faultWasActive: boolean;
  genDeltas: Float64Array;
  genOmegas: Float64Array;
  genEPrimes: Float64Array;
  genEdPrimes?: Float64Array | undefined;
  genPsikds?: Float64Array | undefined;
  genPsikqs?: Float64Array | undefined;
  genEfds: Float64Array;
  genPms: Float64Array;
  ibrIps: Float64Array;
  ibrIqs: Float64Array;
  companionSnaps?: unknown[] | undefined;
  vPosRe: Float64Array;
  vPosIm: Float64Array;
  vNegRe: Float64Array;
  vNegIm: Float64Array;
  vZeroRe: Float64Array;
  vZeroIm: Float64Array;
  trajLen: number;
}

export class PssePhasorParticipant implements PhasorNetworkParticipant {
  public readonly id: string;
  public readonly language = "psse";

  private readonly psseCase: PsseCase;
  private readonly dyrCase?: PsseDyrCase | undefined;
  private readonly seqCase?: PsseSeqCase | undefined;
  private readonly nortonCompanions: FmiLsRmsCompanionInstance[];
  private readonly tearBusSet: ReadonlySet<number>;

  private netlist!: PowerFlowNetlist;
  private sbaseMva = 100.0;
  private f0 = 60.0;
  private omega0 = 2.0 * Math.PI * 60.0;
  private currentDtSec = 0.005;
  private sequences: 1 | 3 = 1;
  private boundaryBusNumbers: number[] = [];
  private convergedPowerFlow = false;

  private fault?:
    | {
        busNumber: number;
        busIdx: number;
        startSec: number;
        clearSec: number;
        susceptancePu: number;
        faultType: "3ph" | "slg" | "ll" | "llg";
      }
    | undefined;

  private gens: DynamicGenState[] = [];
  private ibrs: DynamicIbrState[] = [];
  private loadShuntG!: Float64Array;
  private loadShuntB!: Float64Array;
  private vPosRe!: Float64Array;
  private vPosIm!: Float64Array;
  private vNegRe!: Float64Array;
  private vNegIm!: Float64Array;
  private vZeroRe!: Float64Array;
  private vZeroIm!: Float64Array;

  private tSec = 0.0;
  private topologyVersion = 0;
  private faultWasActive = false;

  private trajT: number[] = [];
  private trajY: number[][] = [];
  private stateNames: string[] = [];

  constructor(
    psseCase: PsseCase,
    options?: {
      id?: string;
      dyrCase?: PsseDyrCase | undefined;
      seqCase?: PsseSeqCase | undefined;
      nortonCompanions?: FmiLsRmsCompanionInstance[] | undefined;
      tearBuses?: number[] | undefined;
    },
  ) {
    this.psseCase = psseCase;
    this.dyrCase = options?.dyrCase;
    this.seqCase = options?.seqCase;
    this.nortonCompanions = options?.nortonCompanions ?? [];
    this.tearBusSet = new Set(options?.tearBuses ?? []);
    this.id = options?.id ?? "PSS_E_BulkGrid";
  }

  public initialize(options: {
    durationSec: number;
    dtMacroSec: number;
    boundaryBusIds: string[];
    sequences?: 1 | 3 | undefined;
    fault?:
      | {
          busId: string;
          startSec: number;
          clearSec: number;
          susceptancePu?: number | undefined;
          faultType?: "3ph" | "slg" | "ll" | "llg" | undefined;
        }
      | undefined;
  }): PhasorInitResult {
    this.f0 = this.psseCase.header.basfrq > 0 ? this.psseCase.header.basfrq : 60.0;
    this.omega0 = 2.0 * Math.PI * this.f0;
    this.sbaseMva = this.psseCase.header.sbase > 0 ? this.psseCase.header.sbase : 100.0;
    this.currentDtSec = options.dtMacroSec > 0 ? options.dtMacroSec : 0.005;
    this.sequences = options.sequences ?? 1;
    this.boundaryBusNumbers = options.boundaryBusIds.map((id) => parseInt(id, 10)).filter((n) => Number.isFinite(n));

    this.sparseLuCache.clear();
    const pf = solvePowerFlow(this.psseCase);
    this.convergedPowerFlow = pf.converged;
    this.netlist = extractPowerFlowNetlist(this.psseCase);
    const N = this.netlist.nBuses;

    this.vPosRe = new Float64Array(N);
    this.vPosIm = new Float64Array(N);
    this.vNegRe = new Float64Array(N);
    this.vNegIm = new Float64Array(N);
    this.vZeroRe = new Float64Array(N);
    this.vZeroIm = new Float64Array(N);
    this.loadShuntG = new Float64Array(N);
    this.loadShuntB = new Float64Array(N);

    const pfBusMap = new Map<number, (typeof pf.buses)[number]>();
    for (const b of pf.buses) pfBusMap.set(b.busNumber, b);

    for (let i = 0; i < N; i++) {
      const bNum = this.netlist.busNumbers[i]!;
      const pfB = pfBusMap.get(bNum);
      const vm = pfB ? pfB.vm : (this.netlist.vMagPu[i] ?? 1.0);
      const vaRad = pfB ? (pfB.va * Math.PI) / 180.0 : (this.netlist.vAngRad[i] ?? 0.0);
      this.vPosRe[i] = vm * Math.cos(vaRad);
      this.vPosIm[i] = vm * Math.sin(vaRad);

      // Convert steady-state loads to constant-impedance shunts Y_L = (P - j Q) / |V|^2 (skip EMT torn buses)
      if (pfB && vm > 0.1 && !this.tearBusSet.has(bNum)) {
        const v2 = vm * vm;
        const plPu = pfB.plMw / this.sbaseMva;
        const qlPu = pfB.qlMvar / this.sbaseMva;
        this.loadShuntG[i] = plPu / v2;
        this.loadShuntB[i] = -qlPu / v2;
      }
    }

    // Build generator & IBR dynamic states from power flow + optional DYR parameters
    this.gens = [];
    this.ibrs = [];
    this.stateNames = [];
    const dyrGenMap = new Map<
      string,
      {
        model: string;
        arch: string | undefined;
        h: number;
        d: number;
        xdPrime: number;
        td0p: number;
        np: Record<string, number>;
      }
    >();
    const dyrExcMap = new Map<string, { ka: number; ta: number; efdMin: number; efdMax: number }>();
    const dyrGovMap = new Map<string, { r: number; t1: number; pMin: number; pMax: number }>();
    const dyrIbrKeys = new Set<string>();

    if (this.dyrCase) {
      for (const rec of this.dyrCase.records) {
        const schema = resolveDyrModelSchema(rec.model);
        const model = (schema?.model ?? rec.canonicalModel ?? rec.model).toUpperCase();
        const np = rec.namedParams;
        const key = `${rec.ibus}:${(rec.id ?? "1").trim() || "1"}`;
        if (schema?.category === "generator" || model === "GENCLS" || model === "GENROU" || model === "GENSAL") {
          if (
            schema?.subCategory?.startsWith("ibr") ||
            model.startsWith("REGC") ||
            model.startsWith("WT4G") ||
            model.startsWith("DER")
          ) {
            dyrIbrKeys.add(key);
          } else if (model === "GENCLS") {
            const hVal = np["H"] ?? rec.con[0];
            dyrGenMap.set(key, {
              model,
              arch: schema?.daeArchetype,
              h: hVal !== undefined && hVal > 0 ? hVal : 4.0,
              d: np["D"] ?? rec.con[1] ?? 2.0,
              xdPrime: 0.25,
              td0p: 6.0,
              np,
            });
          } else {
            const hVal = np["H"] ?? rec.con[4];
            const xdpVal = np["Xdp"] ?? rec.con[8];
            const td0pVal = np["Td0p"] ?? rec.con[0];
            dyrGenMap.set(key, {
              model,
              arch: schema?.daeArchetype,
              h: hVal !== undefined && hVal > 0 ? hVal : 4.0,
              d: np["D"] ?? rec.con[5] ?? 2.0,
              xdPrime: xdpVal !== undefined && xdpVal > 0 ? xdpVal : 0.25,
              td0p: td0pVal !== undefined && td0pVal > 0.1 ? td0pVal : 6.0,
              np,
            });
          }
        } else if (
          schema?.category === "exciter" ||
          model.startsWith("EX") ||
          model === "SEXS" ||
          model === "IEEEX1" ||
          model === "ESST4B"
        ) {
          if (schema?.subCategory?.startsWith("ibr") || model.startsWith("REEC")) {
            dyrIbrKeys.add(key);
          } else {
            const kaVal = np["KA"] ?? np["KPR"] ?? np["K"] ?? rec.con[2] ?? rec.con[1];
            const taVal = np["TA"] ?? np["TE"] ?? np["TB"] ?? rec.con[3] ?? rec.con[2];
            const eMinRaw = np["VRMIN"] ?? np["EMIN"] ?? rec.con[4];
            const eMaxRaw = np["VRMAX"] ?? np["EMAX"] ?? rec.con[5];
            dyrExcMap.set(key, {
              ka: Math.max(5.0, kaVal ?? 50.0),
              ta: Math.max(0.01, taVal ?? 0.05),
              efdMin: eMinRaw !== undefined && eMinRaw < 0 ? eMinRaw : -3.0,
              efdMax: eMaxRaw !== undefined && eMaxRaw > 0 ? eMaxRaw : 5.0,
            });
          }
        } else if (
          schema?.category === "governor" ||
          model.startsWith("TGOV") ||
          model === "HYGOV" ||
          model === "IEESGO" ||
          model === "GGOV1"
        ) {
          if (schema?.subCategory?.startsWith("ibr") || model.startsWith("REPC")) {
            dyrIbrKeys.add(key);
          } else {
            const rVal = np["R"] ?? np["Rp"] ?? np["Rperm"] ?? np["Droop"] ?? rec.con[0];
            const t1Val = np["T1"] ?? np["Tg"] ?? np["Ta"] ?? rec.con[1];
            const pMaxRaw = np["VMAX"] ?? np["GMAX"] ?? np["Pmax"] ?? np["PMAX"] ?? rec.con[2];
            const pMinRaw = np["VMIN"] ?? np["GMIN"] ?? np["Pmin"] ?? np["PMIN"] ?? rec.con[3];
            dyrGovMap.set(key, {
              r: Math.max(0.01, rVal ?? 0.05),
              t1: Math.max(0.05, t1Val ?? 0.5),
              pMax: pMaxRaw !== undefined && pMaxRaw > 0 ? pMaxRaw : 1.2,
              pMin: pMinRaw ?? 0.0,
            });
          }
        } else if (model.startsWith("REGC") || model.startsWith("REEC") || model.startsWith("REPC")) {
          dyrIbrKeys.add(key);
        }
      }
    }

    for (const gen of this.psseCase.generators) {
      if (gen.stat === 0 || this.tearBusSet.has(gen.i)) continue;
      const bIdx = this.netlist.busIndices.get(gen.i);
      if (bIdx === undefined) continue;
      const pfB = pfBusMap.get(gen.i);
      const vr = this.vPosRe[bIdx]!;
      const vi = this.vPosIm[bIdx]!;
      const vm = Math.hypot(vr, vi);
      const v2 = Math.max(0.01, vr * vr + vi * vi);

      const mbase = gen.mbase > 0 ? gen.mbase : this.sbaseMva;
      const genIdTrim = (gen.id ?? "1").trim() || "1";
      const dyrKey = `${gen.i}:${genIdTrim}`;

      // Generator steady-state P, Q from solved PF (split across multiple gens on same bus)
      const gensOnBus = this.psseCase.generators.filter((g) => g.stat !== 0 && g.i === gen.i).length || 1;
      const pgPu = (pfB ? pfB.pgMw / gensOnBus : gen.pg) / this.sbaseMva;
      const qgPu = (pfB ? pfB.qgMvar / gensOnBus : gen.qg) / this.sbaseMva;

      if (dyrIbrKeys.has(dyrKey)) {
        const ip0 = pgPu / Math.max(0.1, vm);
        const iq0 = -qgPu / Math.max(0.1, vm);
        this.ibrs.push({
          busIdx: bIdx,
          busNumber: gen.i,
          id: genIdTrim,
          pRefPu: pgPu,
          qRefPu: qgPu,
          vRefPu: vm,
          kQv: 2.0,
          iMaxPu: (1.2 * mbase) / this.sbaseMva,
          ipPu: ip0,
          iqPu: iq0,
        });
        continue;
      }

      const dyrP = dyrGenMap.get(dyrKey);
      const excP = dyrExcMap.get(dyrKey);
      const govP = dyrGovMap.get(dyrKey);
      const ratingScale = mbase / this.sbaseMva;
      const mbaseRatio = 1.0 / Math.max(1e-6, ratingScale);
      const rawXdp = dyrP?.xdPrime ?? (gen.zx > 0 ? gen.zx : 0.2);
      const xdPrimeOnSys = rawXdp * mbaseRatio;
      const hSec = (dyrP?.h ?? 4.0) * ratingScale;
      const damping = (dyrP?.d ?? 2.0) * ratingScale;

      // I_g = (P - j Q) / V* on system base and machine base
      const igRe = (pgPu * vr + qgPu * vi) / v2;
      const igIm = (pgPu * vi - qgPu * vr) / v2;

      const modelUpper = dyrP?.model ?? "";
      const arch = dyrP?.arch;
      const isSalient =
        arch === "sync_subtrans_salient_5o" ||
        modelUpper === "GENSAL" ||
        modelUpper === "GENSAE" ||
        modelUpper === "GENSDO";
      const isGentpj = arch === "sync_gentpj_6o" || modelUpper === "GENTPJ";
      const isExpSat = modelUpper === "GENROE" || modelUpper === "GENSAE";
      const isSubArch =
        arch === "sync_subtrans_round_6o" ||
        isGentpj ||
        isSalient ||
        modelUpper === "GENROU" ||
        modelUpper === "GENROE";

      const np = dyrP?.np ?? {};
      const rawXppCand = np["Xdpp"];
      const validSubtransient =
        isSubArch &&
        rawXppCand !== undefined &&
        rawXppCand > 0.02 &&
        rawXppCand < rawXdp - 1e-4 &&
        (!isSalient ? (np["Xqp"] ?? rawXdp) > rawXppCand + 1e-4 : true);

      let useSubtransient = false;
      const kis = isGentpj ? Math.max(0.0, np["Kis"] ?? 0.05) : 0.0;
      const raMach = Math.max(0.0, np["Ra"] ?? gen.zr);
      const xdMach = Math.max(rawXdp * 1.1, np["Xd"] ?? rawXdp * 2.4);
      const xqMach = np["Xq"] ?? xdMach * 0.94;
      const xdpMach = rawXdp;
      const xqpMach = isSalient ? xqMach : Math.max((rawXppCand ?? rawXdp * 0.7) + 1e-3, np["Xqp"] ?? rawXdp * 1.5);
      const xdppMach = validSubtransient ? rawXppCand! : rawXdp;
      const xlMach = validSubtransient ? Math.min(xdppMach - 1e-3, Math.max(0.0, np["Xl"] ?? xdppMach * 0.6)) : 0.0;
      const rawXqpp = np["Xqpp"] ?? xdppMach;
      const xqppMach = validSubtransient
        ? isSalient
          ? Math.max(xlMach + 1e-3, rawXqpp)
          : Math.min(xqpMach - 1e-4, Math.max(xlMach + 1e-3, rawXqpp))
        : xdppMach;
      const td0ppSec = Math.max(0.005, np["Td0pp"] ?? 0.035);
      const tq0pSec = Math.max(0.02, np["Tq0p"] ?? 0.6);
      const tq0ppSec = Math.max(0.005, np["Tq0pp"] ?? 0.055);
      const s10 = Math.max(0.0, np["S10"] ?? 0.0);
      const s12 = Math.max(s10, np["S12"] ?? 0.0);

      let k1d = 0.0;
      let k3d = 1.0;
      let k4d = 0.0;
      let k1q = 0.0;
      let k3q = 1.0;
      let k4q = 0.0;
      let satQScale = 1.0;
      let ygMachRe = 0.0;
      let ygMachIm = -1.0 / Math.max(0.02, xdPrimeOnSys);
      let ygSysRe = 0.0;
      let ygSysIm = -1.0 / Math.max(0.02, xdPrimeOnSys);

      // Classical fallback E' = V + j * Xd' * I_g
      const epRe = vr - xdPrimeOnSys * igIm;
      const epIm = vi + xdPrimeOnSys * igRe;
      let ePrimeMag = Math.hypot(epRe, epIm);
      let epdPu = 0.0;
      let psikdPu = ePrimeMag;
      let psikqPu = 0.0;
      let deltaRad = Math.atan2(epIm, epRe);
      let pmPu = pgPu;
      let efd0 = ePrimeMag;

      if (validSubtransient) {
        useSubtransient = true;
        const irM0 = igRe * mbaseRatio;
        const iiM0 = igIm * mbaseRatio;
        const psippR = vr + raMach * irM0 - xdppMach * iiM0;
        const psippI = vi + raMach * iiM0 + xdppMach * irM0;
        const absPsipp0 = Math.hypot(psippR, psippI);
        const iMag0 = Math.hypot(irM0, iiM0);
        const satArg0 = kis > 0.0 ? absPsipp0 + kis * iMag0 : absPsipp0;
        const dsat0 = isExpSat ? evalPhasorExponentialSe(satArg0, s10, s12) : evalPhasorQuadraticSe(satArg0, s10, s12);
        satQScale = (xqMach - xlMach) / Math.max(1e-6, xdMach - xlMach);

        if (isSalient && !isExpSat) {
          deltaRad = Math.atan2(psippI + (xqMach - xqppMach) * irM0, psippR - (xqMach - xqppMach) * iiM0);
        } else {
          const aRot = absPsipp0 * (1.0 + dsat0 * satQScale);
          const bRot = iMag0 * (xqppMach - xqMach);
          const angPsipp0 = Math.atan2(psippI, psippR);
          const angIt = Math.atan2(iiM0, irM0);
          const angDiff = angPsipp0 - angIt;
          deltaRad = Math.atan((bRot * Math.cos(angDiff)) / (bRot * Math.sin(angDiff) - aRot)) + angPsipp0;
        }

        const cosD = Math.cos(deltaRad);
        const sinD = Math.sin(deltaRad);
        const psippd0 = psippR * cosD + psippI * sinD;
        const psippq0Pos = psippR * sinD - psippI * cosD;
        const id0Q = irM0 * sinD - iiM0 * cosD;
        const iq0Q = irM0 * cosD + iiM0 * sinD;

        const dGap = Math.max(1e-6, xdpMach - xlMach);
        k3d = (xdppMach - xlMach) / dGap;
        k4d = (xdpMach - xdppMach) / dGap;
        k1d = ((xdpMach - xdppMach) * (xdMach - xdpMach)) / (dGap * dGap);

        psikdPu = psippd0 - k3d * (xdpMach - xlMach) * id0Q;
        ePrimeMag = psikdPu + (xdpMach - xlMach) * id0Q;

        if (!isSalient) {
          const qGap = Math.max(1e-6, xqpMach - xlMach);
          k3q = (xqppMach - xlMach) / qGap;
          k4q = (xqpMach - xqppMach) / qGap;
          k1q = ((xqpMach - xqppMach) * (xqMach - xqpMach)) / (qGap * qGap);
          psikqPu = psippq0Pos + k3q * (xqpMach - xlMach) * iq0Q;
          epdPu = psikqPu - (xqpMach - xlMach) * iq0Q;
          efd0 = (1.0 + dsat0) * psippd0 + (xdMach - xdppMach) * id0Q;
        } else {
          k3q = 0.0;
          k4q = 1.0;
          k1q = 0.0;
          epdPu = 0.0;
          psikqPu = psippq0Pos;
          if (isExpSat) {
            efd0 = ePrimeMag + (xdMach - xdpMach) * id0Q + dsat0 * psippd0;
          } else {
            const seEpq0 = evalPhasorQuadraticSe(ePrimeMag + kis * iMag0, s10, s12);
            efd0 = ePrimeMag * (1.0 + seEpq0) + (xdMach - xdpMach) * id0Q;
          }
        }

        const psid0 = psippd0 - xdppMach * id0Q;
        const psiq0 = -psippq0Pos - xqppMach * iq0Q;
        pmPu = (psid0 * iq0Q - psiq0 * id0Q) * ratingScale;

        const zSq = Math.max(1e-12, raMach * raMach + xdppMach * xdppMach);
        ygMachRe = raMach / zSq;
        ygMachIm = -xdppMach / zSq;
        ygSysRe = ratingScale * ygMachRe;
        ygSysIm = ratingScale * ygMachIm;
      }

      this.gens.push({
        busIdx: bIdx,
        busNumber: gen.i,
        id: genIdTrim,
        mbase,
        ratingScale,
        hSec: Math.max(0.5, hSec),
        damping,
        useSubtransient,
        isSalient,
        isExpSat,
        kis,
        raMach,
        xdMach,
        xqMach,
        xdpMach,
        xqpMach,
        xdppMach,
        xqppMach,
        xlMach,
        td0ppSec,
        tq0pSec,
        tq0ppSec,
        k1d,
        k3d,
        k4d,
        k1q,
        k3q,
        k4q,
        satQScale,
        s10,
        s12,
        ygMachRe,
        ygMachIm,
        ygSysRe,
        ygSysIm,
        xdPrimePu: Math.max(0.02, xdPrimeOnSys),
        ePrimeMag,
        epdPu,
        psikdPu,
        psikqPu,
        deltaRad,
        omegaPu: 1.0,
        pmPu,
        hasExciter: Boolean(excP),
        vRefPu: vm,
        ka: excP?.ka ?? 50.0,
        taSec: excP?.ta ?? 0.05,
        td0pSec: dyrP?.td0p ?? 6.0,
        efd0,
        efdPu: efd0,
        efdMin: excP?.efdMin ?? -3.0,
        efdMax: excP?.efdMax ?? 5.0,
        hasGovernor: Boolean(govP),
        pRefPu: pmPu,
        droopR: govP?.r ?? 0.05,
        tGovSec: govP?.t1 ?? 0.5,
        pMinPu: govP ? govP.pMin * ratingScale : 0.0,
        pMaxPu: govP ? govP.pMax * ratingScale : Math.max(pmPu * 1.2, ratingScale),
      });
      this.stateNames.push(`gen_${gen.i}_${genIdTrim}_delta_deg`, `gen_${gen.i}_${genIdTrim}_omega_pu`);
    }

    if (options.fault) {
      const fBusNum = parseInt(options.fault.busId, 10);
      const fBusIdx = this.netlist.busIndices.get(fBusNum);
      if (fBusIdx !== undefined) {
        this.fault = {
          busNumber: fBusNum,
          busIdx: fBusIdx,
          startSec: options.fault.startSec,
          clearSec: options.fault.clearSec,
          susceptancePu: options.fault.susceptancePu ?? -20.0,
          faultType: options.fault.faultType ?? "3ph",
        };
      }
    } else {
      this.fault = undefined;
    }

    this.tSec = 0.0;
    this.topologyVersion = 0;
    this.faultWasActive = false;
    this.trajT = [0.0];
    this.trajY = [this.recordStateRow()];

    return {
      boundaryVoltages: this.collectBoundaryVoltages(),
      boundaryEquivalent: this.computeBoundaryEquivalent(options.boundaryBusIds),
      frequencyHz: this.f0,
      baseMva: this.sbaseMva,
      convergedPowerFlow: this.convergedPowerFlow,
    };
  }

  private isFaultActive(tSec: number): boolean {
    if (!this.fault) return false;
    return tSec >= this.fault.startSec - 1e-12 && tSec < this.fault.clearSec - 1e-12;
  }

  private getActiveFaultShunts(tSec: number): Map<number, { g: number; b: number }> | undefined {
    if (!this.fault || !this.isFaultActive(tSec)) return undefined;
    const m = new Map<number, { g: number; b: number }>();
    // Positive-sequence equivalent shunt depends on fault type
    const bFault = this.fault.susceptancePu;
    const scalePos =
      this.fault.faultType === "3ph"
        ? 1.0
        : this.fault.faultType === "llg"
          ? 0.75
          : this.fault.faultType === "ll"
            ? 0.5
            : 0.35; // slg
    m.set(this.fault.busNumber, { g: 0.0, b: bFault * scalePos });
    return m;
  }

  private sparseLuCache = new Map<string, SparseSymbolicAnalysis>();

  private solveSequenceNetwork(
    seqScale: number,
    extraShuntB: Map<number, number> | undefined,
    rhsRe: Float64Array,
    rhsIm: Float64Array,
    outRe: Float64Array,
    outIm: Float64Array,
    extraShuntG?: Map<number, number> | undefined,
  ): void {
    const N = this.netlist.nBuses;
    const dim = 2 * N;

    // Cache key encodes seqScale and any active fault / companion extra shunts
    let cacheKey = `seq:${seqScale}`;
    if (extraShuntB && extraShuntB.size > 0) {
      for (const [k, v] of extraShuntB) cacheKey += `|b${k}=${v}`;
    }
    if (extraShuntG && extraShuntG.size > 0) {
      for (const [k, v] of extraShuntG) cacheKey += `|g${k}=${v}`;
    }

    let factors = this.sparseLuCache.get(cacheKey) ?? null;
    if (!factors) {
      const builder = new SparseTripletBuilder(dim, dim);
      const diagG = new Float64Array(N);
      const diagB = new Float64Array(N);

      const stamp2x2 = (i: number, j: number, g: number, b: number) => {
        if (i === j) {
          diagG[i] = diagG[i]! + g;
          diagB[i] = diagB[i]! + b;
        }
        if (g !== 0) {
          builder.add(2 * i, 2 * j, g);
          builder.add(2 * i + 1, 2 * j + 1, g);
        }
        if (b !== 0) {
          builder.add(2 * i, 2 * j + 1, -b);
          builder.add(2 * i + 1, 2 * j, b);
        }
      };

      for (let i = 0; i < N; i++) {
        const gRow = this.netlist.ybus.g.get(i);
        const bRow = this.netlist.ybus.b.get(i);
        if (gRow) {
          for (const [j, gVal] of gRow) stamp2x2(i, j, gVal * seqScale, 0);
        }
        if (bRow) {
          for (const [j, bVal] of bRow) stamp2x2(i, j, 0, bVal * seqScale);
        }

        // Load constant-impedance shunt + extra fault/companion shunts
        const gL = this.loadShuntG[i]! * seqScale + (extraShuntG?.get(i) ?? 0.0);
        const bL = this.loadShuntB[i]! * seqScale + (extraShuntB?.get(i) ?? 0.0);
        if (gL !== 0 || bL !== 0) stamp2x2(i, i, gL, bL);
      }

      // Generator Norton admittance (subtransient 1/(Ra + j X''d) or classical -j/X'd)
      for (const gen of this.gens) {
        if (gen.useSubtransient) {
          stamp2x2(gen.busIdx, gen.busIdx, gen.ygSysRe * seqScale, gen.ygSysIm * seqScale);
        } else {
          const bGen = (-1.0 / gen.xdPrimePu) * seqScale;
          stamp2x2(gen.busIdx, gen.busIdx, 0, bGen);
        }
      }

      // Tiny diagonal guard for isolated buses
      for (let i = 0; i < N; i++) {
        if (Math.abs(diagG[i]!) < 1e-12 && Math.abs(diagB[i]!) < 1e-12) {
          builder.add(2 * i, 2 * i, 1e-6);
          builder.add(2 * i + 1, 2 * i + 1, 1e-6);
        }
      }

      const ccs = builder.toCCS();
      const perm = computeAmdOrdering(ccs);
      factors = sparseLuAnalyze(ccs, { colPerm: perm, allowPerturbation: true });
      if (factors) this.sparseLuCache.set(cacheKey, factors);
    }

    if (!factors) return;
    const rhs = new Float64Array(dim);
    for (let i = 0; i < N; i++) {
      rhs[2 * i] = rhsRe[i]!;
      rhs[2 * i + 1] = rhsIm[i]!;
    }
    const sol = sparseLuSolve(factors, rhs);
    for (let i = 0; i < N; i++) {
      outRe[i] = sol[2 * i]!;
      outIm[i] = sol[2 * i + 1]!;
    }
  }

  private solveAllNetworks(
    tSec: number,
    injections: PhasorBoundaryInjection[],
    deltas: Float64Array,
    epqs?: Float64Array,
    epds?: Float64Array,
    psikds?: Float64Array,
    psikqs?: Float64Array,
  ): void {
    const N = this.netlist.nBuses;
    const rhsPosRe = new Float64Array(N);
    const rhsPosIm = new Float64Array(N);
    const rhsNegRe = new Float64Array(N);
    const rhsNegIm = new Float64Array(N);
    const rhsZeroRe = new Float64Array(N);
    const rhsZeroIm = new Float64Array(N);

    // Generator Norton current injections
    for (let g = 0; g < this.gens.length; g++) {
      const gen = this.gens[g]!;
      const d = deltas[g]!;
      const cosD = Math.cos(d);
      const sinD = Math.sin(d);
      if (gen.useSubtransient) {
        const epq = epqs ? epqs[g]! : gen.ePrimeMag;
        const epd = epds ? epds[g]! : gen.epdPu;
        const psikd = psikds ? psikds[g]! : gen.psikdPu;
        const psikq = psikqs ? psikqs[g]! : gen.psikqPu;
        const psippd = gen.k3d * epq + gen.k4d * psikd;
        const psippqPos = gen.isSalient ? psikq : gen.k3q * epd + gen.k4q * psikq;
        const er = psippd * cosD + psippqPos * sinD;
        const ei = psippd * sinD - psippqPos * cosD;
        rhsPosRe[gen.busIdx] = rhsPosRe[gen.busIdx]! + (gen.ygSysRe * er - gen.ygSysIm * ei);
        rhsPosIm[gen.busIdx] = rhsPosIm[gen.busIdx]! + (gen.ygSysRe * ei + gen.ygSysIm * er);
      } else {
        const epRe = gen.ePrimeMag * cosD;
        const epIm = gen.ePrimeMag * sinD;
        const invX = 1.0 / gen.xdPrimePu;
        rhsPosRe[gen.busIdx] = rhsPosRe[gen.busIdx]! + epIm * invX;
        rhsPosIm[gen.busIdx] = rhsPosIm[gen.busIdx]! - epRe * invX;
      }
    }

    // IBR (REGC_A/REEC_A/REPC_A) current injections rotated to network frame
    for (const ibr of this.ibrs) {
      const vr = this.vPosRe[ibr.busIdx]!;
      const vi = this.vPosIm[ibr.busIdx]!;
      const theta = Math.atan2(vi, vr);
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      // I = (Ip + j Iq) * e^(j theta)
      rhsPosRe[ibr.busIdx] = rhsPosRe[ibr.busIdx]! + (ibr.ipPu * cosT - ibr.iqPu * sinT);
      rhsPosIm[ibr.busIdx] = rhsPosIm[ibr.busIdx]! + (ibr.ipPu * sinT + ibr.iqPu * cosT);
    }

    // Simultaneous `fmi-ls-rms` Norton companions
    const extraPosB = new Map<number, number>();
    const extraPosG = new Map<number, number>();
    for (const comp of this.nortonCompanions) {
      const bIdx = this.netlist.busIndices.get(comp.busNumber);
      if (bIdx === undefined) continue;
      const st = comp.stampNorton(tSec, this.currentDtSec);
      rhsPosRe[bIdx] = rhsPosRe[bIdx]! + st.irHist;
      rhsPosIm[bIdx] = rhsPosIm[bIdx]! + st.iiHist;
      if (st.gEq !== 0) extraPosG.set(bIdx, (extraPosG.get(bIdx) ?? 0) + st.gEq);
      if (st.bEq !== 0) extraPosB.set(bIdx, (extraPosB.get(bIdx) ?? 0) + st.bEq);
    }

    // External boundary current injections from EMT plants
    for (const inj of injections) {
      const bNum = parseInt(inj.busId, 10);
      const bIdx = this.netlist.busIndices.get(bNum);
      if (bIdx === undefined) continue;
      rhsPosRe[bIdx] = rhsPosRe[bIdx]! + inj.currentPu.pos.re;
      rhsPosIm[bIdx] = rhsPosIm[bIdx]! + inj.currentPu.pos.im;
      if (this.sequences === 3) {
        if (inj.currentPu.neg) {
          rhsNegRe[bIdx] = rhsNegRe[bIdx]! + inj.currentPu.neg.re;
          rhsNegIm[bIdx] = rhsNegIm[bIdx]! + inj.currentPu.neg.im;
        }
        if (inj.currentPu.zero) {
          rhsZeroRe[bIdx] = rhsZeroRe[bIdx]! + inj.currentPu.zero.re;
          rhsZeroIm[bIdx] = rhsZeroIm[bIdx]! + inj.currentPu.zero.im;
        }
      }
    }

    const faultActive = this.isFaultActive(tSec);
    if (faultActive && this.fault) {
      const scalePos =
        this.fault.faultType === "3ph"
          ? 1.0
          : this.fault.faultType === "llg"
            ? 0.75
            : this.fault.faultType === "ll"
              ? 0.5
              : 0.35;
      extraPosB.set(this.fault.busIdx, (extraPosB.get(this.fault.busIdx) ?? 0) + this.fault.susceptancePu * scalePos);
    }

    // Pass extraPosG directly into solveSequenceNetwork so cacheKey encodes companion conductance shifts
    this.solveSequenceNetwork(
      1.0,
      extraPosB,
      rhsPosRe,
      rhsPosIm,
      this.vPosRe,
      this.vPosIm,
      extraPosG.size > 0 ? extraPosG : undefined,
    );

    if (this.sequences === 3) {
      // If unbalanced fault is active at fault.busIdx, inject negative/zero sequence fault currents
      if (faultActive && this.fault && this.fault.faultType !== "3ph") {
        const fi = this.fault.busIdx;
        const v1Re = this.vPosRe[fi]!;
        const v1Im = this.vPosIm[fi]!;
        const yF = Math.abs(this.fault.susceptancePu);
        // Inductive fault current I_f1 ≈ -j * yF * V_1 = (yF * V1_im) - j (yF * V1_re)
        const ifRe = 0.35 * yF * v1Im;
        const ifIm = -0.35 * yF * v1Re;
        if (this.fault.faultType === "slg") {
          // I_2 = I_0 = I_1 (injected into neg & zero sequence networks)
          rhsNegRe[fi] = rhsNegRe[fi]! - ifRe;
          rhsNegIm[fi] = rhsNegIm[fi]! - ifIm;
          rhsZeroRe[fi] = rhsZeroRe[fi]! - ifRe;
          rhsZeroIm[fi] = rhsZeroIm[fi]! - ifIm;
        } else if (this.fault.faultType === "ll") {
          // I_2 = -I_1, I_0 = 0
          rhsNegRe[fi] = rhsNegRe[fi]! + ifRe;
          rhsNegIm[fi] = rhsNegIm[fi]! + ifIm;
        } else if (this.fault.faultType === "llg") {
          rhsNegRe[fi] = rhsNegRe[fi]! - 0.5 * ifRe;
          rhsNegIm[fi] = rhsNegIm[fi]! - 0.5 * ifIm;
          rhsZeroRe[fi] = rhsZeroRe[fi]! - 0.5 * ifRe;
          rhsZeroIm[fi] = rhsZeroIm[fi]! - 0.5 * ifIm;
        }
      }
      if (this.seqCase) {
        this.solveExactSeqNetwork("neg", rhsNegRe, rhsNegIm, this.vNegRe, this.vNegIm);
        this.solveExactSeqNetwork("zero", rhsZeroRe, rhsZeroIm, this.vZeroRe, this.vZeroIm);
      } else {
        this.solveSequenceNetwork(1.0, undefined, rhsNegRe, rhsNegIm, this.vNegRe, this.vNegIm);
        this.solveSequenceNetwork(1.0 / 3.0, undefined, rhsZeroRe, rhsZeroIm, this.vZeroRe, this.vZeroIm);
      }
    } else {
      this.vNegRe.fill(0);
      this.vNegIm.fill(0);
      this.vZeroRe.fill(0);
      this.vZeroIm.fill(0);
    }
  }

  /**
   * Builds and solves the exact negative- or zero-sequence nodal network from `this.seqCase`
   * (honoring `.seq` branch R0/X0/B0, transformer connection codes `cc`, generator Z2/Z0/Zg, and shunts).
   */
  private solveExactSeqNetwork(
    kind: "neg" | "zero",
    rhsRe: Float64Array,
    rhsIm: Float64Array,
    outRe: Float64Array,
    outIm: Float64Array,
  ): void {
    const seq = this.seqCase!;
    const N = this.netlist.nBuses;
    const dim = 2 * N;
    const cacheKey = `exactSeq:${kind}`;

    let factors = this.sparseLuCache.get(cacheKey) ?? null;
    if (!factors) {
      const builder = new SparseTripletBuilder(dim, dim);
      const diagG = new Float64Array(N);
      const diagB = new Float64Array(N);

      const addY = (i: number, j: number, g: number, b: number) => {
        if (i === j) {
          diagG[i] = diagG[i]! + g;
          diagB[i] = diagB[i]! + b;
        }
        if (g !== 0) {
          builder.add(2 * i, 2 * j, g);
          builder.add(2 * i + 1, 2 * j + 1, g);
        }
        if (b !== 0) {
          builder.add(2 * i, 2 * j + 1, -b);
          builder.add(2 * i + 1, 2 * j, b);
        }
      };

      const stampSeries = (i: number, j: number, r: number, x: number, bShunt = 0.0) => {
        const denom = r * r + x * x;
        if (denom <= 1e-12) return;
        const g = r / denom;
        const b = -x / denom;
        addY(i, i, g, b + 0.5 * bShunt);
        addY(j, j, g, b + 0.5 * bShunt);
        addY(i, j, -g, -b);
        addY(j, i, -g, -b);
      };

      if (kind === "neg") {
        // Negative-sequence network uses positive-sequence branches/transformers + exact SeqGenerator Z2
        for (let i = 0; i < N; i++) {
          const gRow = this.netlist.ybus.g.get(i);
          const bRow = this.netlist.ybus.b.get(i);
          if (gRow) {
            for (const [j, gVal] of gRow) addY(i, j, gVal, 0);
          }
          if (bRow) {
            for (const [j, bVal] of bRow) addY(i, j, 0, bVal);
          }
        }
        const seqGenMap = new Map<string, (typeof seq.generators)[number]>();
        for (const sg of seq.generators) seqGenMap.set(`${sg.i}:${sg.id.trim()}`, sg);
        for (const gen of this.gens) {
          const sg = seqGenMap.get(`${gen.busNumber}:${gen.id}`);
          const zScale = this.sbaseMva / Math.max(1e-3, gen.mbase);
          const r2 = sg && sg.zrneg >= 0 ? sg.zrneg * zScale : 0.0;
          const x2 = sg && sg.zxneg > 0 ? sg.zxneg * zScale : gen.xdPrimePu;
          const denom = r2 * r2 + x2 * x2;
          if (denom > 1e-12) addY(gen.busIdx, gen.busIdx, r2 / denom, -x2 / denom);
        }
      } else {
        // Zero-sequence network from `.seq` branches, transformers, generators, and shunts
        const seqBrMap = new Map<string, (typeof seq.branches)[number]>();
        for (const sb of seq.branches) {
          seqBrMap.set(`${sb.i}:${sb.j}:${sb.ckt.trim()}`, sb);
          seqBrMap.set(`${sb.j}:${sb.i}:${sb.ckt.trim()}`, sb);
        }
        for (const br of this.psseCase.branches) {
          if (br.st === 0) continue;
          const i = this.netlist.busIndices.get(br.i);
          const j = this.netlist.busIndices.get(br.j);
          if (i === undefined || j === undefined) continue;
          const sb = seqBrMap.get(`${br.i}:${br.j}:${br.ckt.trim()}`);
          const r0 = sb ? sb.r0 : br.r * 3.0;
          const x0 = sb ? sb.x0 : br.x * 3.0;
          const b0 = sb ? sb.b0 : br.b * 0.6;
          stampSeries(i, j, r0, x0, b0);
          if (sb) {
            if (sb.gi0 !== 0 || sb.bi0 !== 0) addY(i, i, sb.gi0, sb.bi0);
            if (sb.gj0 !== 0 || sb.bj0 !== 0) addY(j, j, sb.gj0, sb.bj0);
          }
        }

        const seqTfMap = new Map<string, (typeof seq.transformers)[number]>();
        for (const st of seq.transformers) {
          seqTfMap.set(`${st.i}:${st.j}:${st.ckt.trim()}`, st);
        }
        for (const tf of this.psseCase.transformers) {
          if (tf.stat === 0) continue;
          const i = this.netlist.busIndices.get(tf.i);
          const j = this.netlist.busIndices.get(tf.j);
          if (i === undefined || j === undefined) continue;
          const st = seqTfMap.get(`${tf.i}:${tf.j}:${tf.ckt.trim()}`);
          const cc = st?.cc ?? 1;
          const r0 = st ? st.r01 + 3.0 * st.rg1 : tf.r12;
          const x0 = st ? st.x01 + 3.0 * st.xg1 : tf.x12;
          const denom = r0 * r0 + x0 * x0;
          if (cc === 1) {
            // Yg-Yg: series pass-through
            stampSeries(i, j, r0, x0, 0);
          } else if (cc === 2 && denom > 1e-12) {
            // Yg-D: shunt to ground on primary bus i, open on delta side j
            addY(i, i, r0 / denom, -x0 / denom);
          } else if (cc === 3 && denom > 1e-12) {
            // D-Yg: shunt to ground on secondary bus j, open on delta side i
            addY(j, j, r0 / denom, -x0 / denom);
          }
          // cc === 4 (D-D) or 5 (Y-Y ungrounded): open in zero sequence
        }

        const seqGenMap = new Map<string, (typeof seq.generators)[number]>();
        for (const sg of seq.generators) seqGenMap.set(`${sg.i}:${sg.id.trim()}`, sg);
        for (const gen of this.gens) {
          const sg = seqGenMap.get(`${gen.busNumber}:${gen.id}`);
          const zScale = this.sbaseMva / Math.max(1e-3, gen.mbase);
          const r0 = sg ? (sg.zr0 + 3.0 * sg.zrg) * zScale : 0.0;
          const x0 = sg && sg.zx0 > 0 ? (sg.zx0 + 3.0 * sg.zxg) * zScale : gen.xdPrimePu * 0.5;
          const denom = r0 * r0 + x0 * x0;
          if (denom > 1e-12) addY(gen.busIdx, gen.busIdx, r0 / denom, -x0 / denom);
        }

        for (const sh of seq.shunts) {
          const i = this.netlist.busIndices.get(sh.i);
          if (i !== undefined) addY(i, i, sh.g0, sh.b0);
        }
      }

      for (let i = 0; i < N; i++) {
        if (Math.abs(diagG[i]!) < 1e-12 && Math.abs(diagB[i]!) < 1e-12) {
          builder.add(2 * i, 2 * i, 1e-6);
          builder.add(2 * i + 1, 2 * i + 1, 1e-6);
        }
      }

      const ccs = builder.toCCS();
      const perm = computeAmdOrdering(ccs);
      factors = sparseLuAnalyze(ccs, { colPerm: perm, allowPerturbation: true });
      if (factors) this.sparseLuCache.set(cacheKey, factors);
    }

    if (!factors) return;
    const rhs = new Float64Array(dim);
    for (let i = 0; i < N; i++) {
      rhs[2 * i] = rhsRe[i]!;
      rhs[2 * i + 1] = rhsIm[i]!;
    }
    const sol = sparseLuSolve(factors, rhs);
    for (let i = 0; i < N; i++) {
      outRe[i] = sol[2 * i]!;
      outIm[i] = sol[2 * i + 1]!;
    }
  }

  private computeGenDerivatives(
    deltas: Float64Array,
    omegas: Float64Array,
    epqs: Float64Array,
    epds: Float64Array,
    psikds: Float64Array,
    psikqs: Float64Array,
    dDelta: Float64Array,
    dOmega: Float64Array,
    dEpq: Float64Array,
    dEpd: Float64Array,
    dPsikd: Float64Array,
    dPsikq: Float64Array,
  ): void {
    for (let g = 0; g < this.gens.length; g++) {
      const gen = this.gens[g]!;
      const vr = this.vPosRe[gen.busIdx]!;
      const vi = this.vPosIm[gen.busIdx]!;
      const d = deltas[g]!;
      dDelta[g] = this.omega0 * (omegas[g]! - 1.0);

      if (gen.useSubtransient) {
        const cosD = Math.cos(d);
        const sinD = Math.sin(d);
        const epq = epqs[g]!;
        const epd = epds[g]!;
        const psikd = psikds[g]!;
        const psikq = psikqs[g]!;
        const psippd = gen.k3d * epq + gen.k4d * psikd;
        const psippqPos = gen.isSalient ? psikq : gen.k3q * epd + gen.k4q * psikq;
        const er = psippd * cosD + psippqPos * sinD;
        const ei = psippd * sinD - psippqPos * cosD;
        const dvr = er - vr;
        const dvi = ei - vi;
        const irM = gen.ygMachRe * dvr - gen.ygMachIm * dvi;
        const iiM = gen.ygMachRe * dvi + gen.ygMachIm * dvr;
        const idM = irM * sinD - iiM * cosD;
        const iqM = irM * cosD + iiM * sinD;

        const psid = psippd - gen.xdppMach * idM;
        const psiq = -psippqPos - gen.xqppMach * iqM;
        const pePu = (psid * iqM - psiq * idM) * gen.ratingScale;
        dOmega[g] = (gen.pmPu - pePu - gen.damping * (omegas[g]! - 1.0)) / (2.0 * gen.hSec);

        const psipp = Math.hypot(psippd, psippqPos);
        const iMag = Math.hypot(idM, iqM);
        let xadIfd: number;
        let xaqIlq: number;
        if (gen.isSalient) {
          if (gen.isExpSat) {
            const se = evalPhasorExponentialSe(psipp, gen.s10, gen.s12);
            xadIfd =
              gen.k1d * (epq - psikd - (gen.xdpMach - gen.xlMach) * idM) +
              epq +
              (gen.xdMach - gen.xdpMach) * idM +
              se * psippd;
            xaqIlq = se * psippqPos * gen.satQScale;
          } else {
            const seEpq = evalPhasorQuadraticSe(epq + (gen.kis > 0 ? gen.kis * iMag : 0.0), gen.s10, gen.s12);
            xadIfd =
              gen.k1d * (epq - psikd - (gen.xdpMach - gen.xlMach) * idM) +
              epq * (1.0 + seEpq) +
              (gen.xdMach - gen.xdpMach) * idM;
            xaqIlq = 0.0;
          }
          dEpd[g] = 0.0;
          dPsikq[g] = (-psikq + (gen.xqMach - gen.xqppMach) * iqM - (gen.isExpSat ? xaqIlq : 0.0)) / gen.tq0ppSec;
        } else {
          const satArg = gen.kis > 0 ? psipp + gen.kis * iMag : psipp;
          const se = gen.isExpSat
            ? evalPhasorExponentialSe(satArg, gen.s10, gen.s12)
            : evalPhasorQuadraticSe(satArg, gen.s10, gen.s12);
          xadIfd =
            gen.k1d * (epq - psikd - (gen.xdpMach - gen.xlMach) * idM) +
            epq +
            (gen.xdMach - gen.xdpMach) * idM +
            se * psippd;
          xaqIlq =
            gen.k1q * (epd - psikq + (gen.xqpMach - gen.xlMach) * iqM) +
            epd -
            (gen.xqMach - gen.xqpMach) * iqM +
            se * psippqPos * gen.satQScale;
          dEpd[g] = -xaqIlq / gen.tq0pSec;
          dPsikq[g] = (epd - psikq + (gen.xqpMach - gen.xlMach) * iqM) / gen.tq0ppSec;
        }
        dEpq[g] = (gen.efdPu - xadIfd) / gen.td0pSec;
        dPsikd[g] = (epq - psikd - (gen.xdpMach - gen.xlMach) * idM) / gen.td0ppSec;
      } else {
        const vm = Math.hypot(vr, vi);
        const va = Math.atan2(vi, vr);
        const pePu = (epqs[g]! * vm * Math.sin(d - va)) / gen.xdPrimePu;
        dOmega[g] = (gen.pmPu - pePu - gen.damping * (omegas[g]! - 1.0)) / (2.0 * gen.hSec);
        dEpq[g] = 0.0;
        dEpd[g] = 0.0;
        dPsikd[g] = 0.0;
        dPsikq[g] = 0.0;
      }
    }
  }

  public stepMacro(tSec: number, dtSec: number, injections: PhasorBoundaryInjection[]): PhasorMacroStepResult {
    if (dtSec > 0) this.currentDtSec = dtSec;
    const nG = this.gens.length;
    let tMinSub = dtSec;
    for (let g = 0; g < nG; g++) {
      const gen = this.gens[g]!;
      if (gen.useSubtransient) {
        tMinSub = Math.min(tMinSub, gen.td0ppSec, gen.tq0ppSec);
      }
    }
    const subSteps = dtSec > 0.6 * tMinSub ? Math.min(8, Math.ceil(dtSec / (0.6 * tMinSub))) : 1;
    const hSub = dtSec / subSteps;

    // 6 states per generator flattened into fixedFloat64Arrays: [delta, omega, epq, epd, psikd, psikq]
    const cur = [
      new Float64Array(nG),
      new Float64Array(nG),
      new Float64Array(nG),
      new Float64Array(nG),
      new Float64Array(nG),
      new Float64Array(nG),
    ];
    for (let g = 0; g < nG; g++) {
      const gen = this.gens[g]!;
      cur[0]![g] = gen.deltaRad;
      cur[1]![g] = gen.omegaPu;
      cur[2]![g] = gen.ePrimeMag;
      cur[3]![g] = gen.epdPu;
      cur[4]![g] = gen.psikdPu;
      cur[5]![g] = gen.psikqPu;
    }
    const ks = [0, 1, 2, 3].map(() => [0, 1, 2, 3, 4, 5].map(() => new Float64Array(nG)));
    const tmp = [0, 1, 2, 3, 4, 5].map(() => new Float64Array(nG));

    for (let sub = 0; sub < subSteps; sub++) {
      const tCur = tSec + sub * hSub;

      this.solveAllNetworks(tCur, injections, cur[0]!, cur[2]!, cur[3]!, cur[4]!, cur[5]!);
      this.computeGenDerivatives(
        cur[0]!,
        cur[1]!,
        cur[2]!,
        cur[3]!,
        cur[4]!,
        cur[5]!,
        ks[0]![0]!,
        ks[0]![1]!,
        ks[0]![2]!,
        ks[0]![3]!,
        ks[0]![4]!,
        ks[0]![5]!,
      );

      for (let st = 0; st < 6; st++) {
        for (let g = 0; g < nG; g++) tmp[st]![g] = cur[st]![g]! + 0.5 * hSub * ks[0]![st]![g]!;
      }
      this.solveAllNetworks(tCur + 0.5 * hSub, injections, tmp[0]!, tmp[2]!, tmp[3]!, tmp[4]!, tmp[5]!);
      this.computeGenDerivatives(
        tmp[0]!,
        tmp[1]!,
        tmp[2]!,
        tmp[3]!,
        tmp[4]!,
        tmp[5]!,
        ks[1]![0]!,
        ks[1]![1]!,
        ks[1]![2]!,
        ks[1]![3]!,
        ks[1]![4]!,
        ks[1]![5]!,
      );

      for (let st = 0; st < 6; st++) {
        for (let g = 0; g < nG; g++) tmp[st]![g] = cur[st]![g]! + 0.5 * hSub * ks[1]![st]![g]!;
      }
      this.solveAllNetworks(tCur + 0.5 * hSub, injections, tmp[0]!, tmp[2]!, tmp[3]!, tmp[4]!, tmp[5]!);
      this.computeGenDerivatives(
        tmp[0]!,
        tmp[1]!,
        tmp[2]!,
        tmp[3]!,
        tmp[4]!,
        tmp[5]!,
        ks[2]![0]!,
        ks[2]![1]!,
        ks[2]![2]!,
        ks[2]![3]!,
        ks[2]![4]!,
        ks[2]![5]!,
      );

      for (let st = 0; st < 6; st++) {
        for (let g = 0; g < nG; g++) tmp[st]![g] = cur[st]![g]! + hSub * ks[2]![st]![g]!;
      }
      this.solveAllNetworks(tCur + hSub, injections, tmp[0]!, tmp[2]!, tmp[3]!, tmp[4]!, tmp[5]!);
      this.computeGenDerivatives(
        tmp[0]!,
        tmp[1]!,
        tmp[2]!,
        tmp[3]!,
        tmp[4]!,
        tmp[5]!,
        ks[3]![0]!,
        ks[3]![1]!,
        ks[3]![2]!,
        ks[3]![3]!,
        ks[3]![4]!,
        ks[3]![5]!,
      );

      for (let st = 0; st < 6; st++) {
        for (let g = 0; g < nG; g++) {
          cur[st]![g] =
            cur[st]![g]! +
            (hSub / 6.0) * (ks[0]![st]![g]! + 2.0 * ks[1]![st]![g]! + 2.0 * ks[2]![st]![g]! + ks[3]![st]![g]!);
        }
      }
    }

    for (let g = 0; g < nG; g++) {
      const gen = this.gens[g]!;
      gen.deltaRad = cur[0]![g]!;
      gen.omegaPu = cur[1]![g]!;
      if (gen.useSubtransient) {
        gen.ePrimeMag = cur[2]![g]!;
        gen.epdPu = cur[3]![g]!;
        gen.psikdPu = cur[4]![g]!;
        gen.psikqPu = cur[5]![g]!;
      }
    }

    const tNext = tSec + dtSec;
    // Final algebraic solve at tNext with updated rotor angles and subtransient fluxes
    this.solveAllNetworks(tNext, injections, cur[0]!, cur[2]!, cur[3]!, cur[4]!, cur[5]!);

    // Advance closed-loop DYR exciters, governors, IBRs, and `fmi-ls-rms` companions
    for (const gen of this.gens) {
      const vm = Math.hypot(this.vPosRe[gen.busIdx]!, this.vPosIm[gen.busIdx]!);
      if (gen.hasExciter) {
        const vErr = gen.vRefPu - vm;
        const efdTarget = Math.max(gen.efdMin, Math.min(gen.efdMax, gen.efd0 + gen.ka * vErr));
        const alphaExc = Math.min(1.0, dtSec / Math.max(1e-3, gen.taSec));
        gen.efdPu = Math.max(gen.efdMin, Math.min(gen.efdMax, gen.efdPu + alphaExc * (efdTarget - gen.efdPu)));
        if (!gen.useSubtransient) {
          const alphaField = Math.min(1.0, dtSec / Math.max(0.05, gen.td0pSec));
          gen.ePrimeMag = Math.max(0.2, Math.min(2.5, gen.ePrimeMag + alphaField * (gen.efdPu - gen.ePrimeMag)));
        }
      }
      if (gen.hasGovernor) {
        const dOmega = gen.omegaPu - 1.0;
        const pmTarget = Math.max(gen.pMinPu, Math.min(gen.pMaxPu, gen.pRefPu - dOmega / gen.droopR));
        const alphaGov = Math.min(1.0, dtSec / Math.max(0.01, gen.tGovSec));
        gen.pmPu = Math.max(gen.pMinPu, Math.min(gen.pMaxPu, gen.pmPu + alphaGov * (pmTarget - gen.pmPu)));
      }
    }

    for (const ibr of this.ibrs) {
      const vm = Math.max(0.05, Math.hypot(this.vPosRe[ibr.busIdx]!, this.vPosIm[ibr.busIdx]!));
      const vDip = Math.max(0.0, ibr.vRefPu - 0.1 - vm);
      const iqCmd = -ibr.qRefPu / vm + ibr.kQv * vDip;
      const iqClamped = Math.max(-ibr.iMaxPu, Math.min(ibr.iMaxPu, iqCmd));
      const ipMax = Math.sqrt(Math.max(0.0, ibr.iMaxPu * ibr.iMaxPu - iqClamped * iqClamped));
      const ipCmd = Math.max(-ipMax, Math.min(ipMax, ibr.pRefPu / vm));
      const alphaIbr = Math.min(1.0, dtSec / 0.02);
      ibr.ipPu += alphaIbr * (ipCmd - ibr.ipPu);
      ibr.iqPu += alphaIbr * (iqClamped - ibr.iqPu);
    }

    for (const comp of this.nortonCompanions) {
      const bIdx = this.netlist.busIndices.get(comp.busNumber);
      if (bIdx === undefined) continue;
      comp.doStep(tNext, dtSec, this.vPosRe[bIdx]!, this.vPosIm[bIdx]!);
    }

    this.tSec = tNext;

    const faultNow = this.isFaultActive(tNext);
    const topologyChanged = faultNow !== this.faultWasActive;
    if (topologyChanged) {
      this.faultWasActive = faultNow;
      this.topologyVersion++;
    }

    this.trajT.push(tNext);
    this.trajY.push(this.recordStateRow());

    return {
      timeSec: tNext,
      boundaryVoltages: this.collectBoundaryVoltages(),
      boundaryEquivalent: topologyChanged
        ? this.computeBoundaryEquivalent(this.boundaryBusNumbers.map(String))
        : undefined,
      topologyChanged,
    };
  }

  public computeBoundaryEquivalent(boundaryBusIds: string[]): MultiPortBoundaryEquivalent {
    const busNums = boundaryBusIds.map((id) => parseInt(id, 10)).filter((n) => Number.isFinite(n));
    return computeMultiPortThevenin(this.psseCase, busNums, {
      topologyVersion: this.topologyVersion,
      extraBusShuntsPu: this.getActiveFaultShunts(this.tSec),
      includeGenSubtransient: true,
    });
  }

  public scanBoundaryAdmittance(
    busId: string,
    freqGridHz: number[],
  ): Array<{ freqHz: number; ySiemens: ComplexPhasor }> {
    const busNum = parseInt(busId, 10);
    if (!Number.isFinite(busNum)) return [];
    return scanExternalNetworkAdmittance(this.psseCase, busNum, freqGridHz, {
      extraBusShuntsPu: this.getActiveFaultShunts(this.tSec),
      includeGenSubtransient: true,
    });
  }

  public getState(): PssePhasorSnapshot {
    const nG = this.gens.length;
    const nI = this.ibrs.length;
    const genDeltas = new Float64Array(nG);
    const genOmegas = new Float64Array(nG);
    const genEPrimes = new Float64Array(nG);
    const genEdPrimes = new Float64Array(nG);
    const genPsikds = new Float64Array(nG);
    const genPsikqs = new Float64Array(nG);
    const genEfds = new Float64Array(nG);
    const genPms = new Float64Array(nG);
    for (let g = 0; g < nG; g++) {
      genDeltas[g] = this.gens[g]!.deltaRad;
      genOmegas[g] = this.gens[g]!.omegaPu;
      genEPrimes[g] = this.gens[g]!.ePrimeMag;
      genEdPrimes[g] = this.gens[g]!.epdPu;
      genPsikds[g] = this.gens[g]!.psikdPu;
      genPsikqs[g] = this.gens[g]!.psikqPu;
      genEfds[g] = this.gens[g]!.efdPu;
      genPms[g] = this.gens[g]!.pmPu;
    }
    const ibrIps = new Float64Array(nI);
    const ibrIqs = new Float64Array(nI);
    for (let i = 0; i < nI; i++) {
      ibrIps[i] = this.ibrs[i]!.ipPu;
      ibrIqs[i] = this.ibrs[i]!.iqPu;
    }
    const companionSnaps = this.nortonCompanions.map((c) => {
      const stateful = c as unknown as { captureState?: () => unknown };
      return stateful.captureState ? stateful.captureState() : undefined;
    });
    return {
      tSec: this.tSec,
      topologyVersion: this.topologyVersion,
      faultWasActive: this.faultWasActive,
      genDeltas,
      genOmegas,
      genEPrimes,
      genEdPrimes,
      genPsikds,
      genPsikqs,
      genEfds,
      genPms,
      ibrIps,
      ibrIqs,
      companionSnaps,
      vPosRe: new Float64Array(this.vPosRe),
      vPosIm: new Float64Array(this.vPosIm),
      vNegRe: new Float64Array(this.vNegRe),
      vNegIm: new Float64Array(this.vNegIm),
      vZeroRe: new Float64Array(this.vZeroRe),
      vZeroIm: new Float64Array(this.vZeroIm),
      trajLen: this.trajT.length,
    };
  }

  public setState(snapshot: unknown): void {
    const snap = snapshot as PssePhasorSnapshot & { companionSnaps?: unknown[] };
    this.tSec = snap.tSec;
    this.topologyVersion = snap.topologyVersion;
    this.faultWasActive = snap.faultWasActive;
    for (let g = 0; g < this.gens.length; g++) {
      this.gens[g]!.deltaRad = snap.genDeltas[g]!;
      this.gens[g]!.omegaPu = snap.genOmegas[g]!;
      if (snap.genEPrimes) this.gens[g]!.ePrimeMag = snap.genEPrimes[g]!;
      if (snap.genEdPrimes) this.gens[g]!.epdPu = snap.genEdPrimes[g]!;
      if (snap.genPsikds) this.gens[g]!.psikdPu = snap.genPsikds[g]!;
      if (snap.genPsikqs) this.gens[g]!.psikqPu = snap.genPsikqs[g]!;
      if (snap.genEfds) this.gens[g]!.efdPu = snap.genEfds[g]!;
      if (snap.genPms) this.gens[g]!.pmPu = snap.genPms[g]!;
    }
    for (let i = 0; i < this.ibrs.length && snap.ibrIps; i++) {
      this.ibrs[i]!.ipPu = snap.ibrIps[i]!;
      this.ibrs[i]!.iqPu = snap.ibrIqs[i]!;
    }
    if (snap.companionSnaps) {
      for (let i = 0; i < this.nortonCompanions.length && i < snap.companionSnaps.length; i++) {
        const stateful = this.nortonCompanions[i] as unknown as { restoreState?: (s: unknown) => void };
        if (stateful.restoreState && snap.companionSnaps[i] !== undefined) {
          stateful.restoreState(snap.companionSnaps[i]);
        }
      }
    }
    this.vPosRe.set(snap.vPosRe);
    this.vPosIm.set(snap.vPosIm);
    this.vNegRe.set(snap.vNegRe);
    this.vNegIm.set(snap.vNegIm);
    this.vZeroRe.set(snap.vZeroRe);
    this.vZeroIm.set(snap.vZeroIm);
    this.trajT.length = snap.trajLen;
    this.trajY.length = snap.trajLen;
  }

  public finalize(): PhasorTrajectoryResult {
    let maxSpreadDeg = 0.0;
    for (const row of this.trajY) {
      let minDeg = Infinity;
      let maxDeg = -Infinity;
      for (let g = 0; g < this.gens.length; g++) {
        const deg = row[2 * g]!;
        if (deg < minDeg) minDeg = deg;
        if (deg > maxDeg) maxDeg = deg;
      }
      if (this.gens.length > 1) {
        maxSpreadDeg = Math.max(maxSpreadDeg, maxDeg - minDeg);
      }
    }
    return {
      t: this.trajT,
      states: this.stateNames,
      y: this.trajY,
      summary: {
        convergedPowerFlow: this.convergedPowerFlow,
        stable: maxSpreadDeg < 180.0,
        maxRotorAngleSpreadDeg: Number(maxSpreadDeg.toFixed(2)),
      },
    };
  }

  private recordStateRow(): number[] {
    const row: number[] = [];
    for (const gen of this.gens) {
      row.push((gen.deltaRad * 180.0) / Math.PI, gen.omegaPu);
    }
    return row;
  }

  private computeCoiFrequencyHz(): number {
    if (this.gens.length === 0) return this.f0;
    let sumH = 0.0;
    let sumHOmega = 0.0;
    for (const gen of this.gens) {
      sumH += gen.hSec;
      sumHOmega += gen.hSec * gen.omegaPu;
    }
    return sumH > 1e-9 ? this.f0 * (sumHOmega / sumH) : this.f0;
  }

  private collectBoundaryVoltages(): Map<string, PhasorBoundaryBusVoltage> {
    const out = new Map<string, PhasorBoundaryBusVoltage>();
    const coiFreqHz = this.computeCoiFrequencyHz();
    for (const bNum of this.boundaryBusNumbers) {
      const idx = this.netlist.busIndices.get(bNum);
      if (idx === undefined) continue;
      const v1: ComplexPhasor = { re: this.vPosRe[idx]!, im: this.vPosIm[idx]! };
      const v2: ComplexPhasor = { re: this.vNegRe[idx]!, im: this.vNegIm[idx]! };
      const v0: ComplexPhasor = { re: this.vZeroRe[idx]!, im: this.vZeroIm[idx]! };
      const bus = this.psseCase.buses.get(bNum);
      out.set(String(bNum), {
        busId: String(bNum),
        vmPu: Math.hypot(v1.re, v1.im),
        vaRad: Math.atan2(v1.im, v1.re),
        voltagePu: this.sequences === 3 ? { pos: v1, neg: v2, zero: v0 } : { pos: v1 },
        baseKvLL: bus && bus.baseKv > 0 ? bus.baseKv : 230.0,
        freqHz: coiFreqHz,
      });
    }
    return out;
  }
}
