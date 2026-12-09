// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Siemens PTI `psspy` Automation Compatibility Layer for ModelScript.
 *
 * Provides a programmatic TypeScript API (`PsspySession`) and an in-memory Python
 * automation script runner (`executePythonPsspyScript`) matching the standard
 * `psspy` function signatures and return-code conventions (`ierr = 0` on success):
 *   - `psseinit`, `read`, `case`, `save`, `dyre_new`, `rdseq`, `snap`, `rstr`
 *   - `fnsl` (Full Newton-Raphson), `fdns` (Fast Decoupled BX)
 *   - `cong`, `conl`, `ordr`, `fact`, `tysl` (Dynamic simulation network conditioning)
 *   - `dcsc` / `scmu` (IEC 60909 / ANSI C37 short-circuit fault study)
 *   - `accc` (N-1 AC contingency ranking)
 *   - `chsb`, `strt`, `strt_2`, `change_channel_out_file`, `run`
 *   - `dist_bus_fault`, `dist_clear_fault`, `dist_branch_trip`, `dist_machine_trip`
 *   - `busdat`, `brndat`, `gendat` (Post-solution subsystem data retrieval)
 *   - `bus_chng_3`, `bus_chng_4`, `load_chng_4`, `machine_chng_2`, `branch_chng_2`, `branch_chng_3`
 */

import { parseDyr } from "./parser/dyr-parser.js";
import { parseRaw } from "./parser/raw-parser.js";
import {
  isPsseSavBuffer,
  parsePsseOut,
  parsePsseSav,
  type PsseOutChannelData,
  serializePsseOut,
  serializePsseSav,
} from "./parser/sav-parser.js";
import { parseSeq } from "./parser/seq-parser.js";
import {
  analyzeN1Contingencies,
  calculateShortCircuit,
  type N1ContingencyAnalysisResult,
  type PowerFlowSolution,
  type PsseDynamicEvent,
  type PsseTransientResult,
  type ShortCircuitAnalysisResult,
  simulatePsseTransient,
  solvePowerFlow,
} from "./solver/ac-powerflow.js";
import type { PsseCase } from "./types.js";

const SNAP_MAGIC = "PSSE_SNP_V1\n";

export interface ChsbChannelSpec {
  sid: number;
  all: number;
  status: number[];
  deviceGroup: number;
  quantityCode: number;
  labels: string[];
}

export interface DynamicPrepState {
  generatorsConverted: boolean;
  loadsConverted: boolean;
  loadConversionInitialized: boolean;
  matrixOrdered: boolean;
  matrixFactorized: boolean;
  networkSolved: boolean;
  loadin: [number, number, number, number];
}

function serializeWithMaps(value: unknown): string {
  return JSON.stringify(value, (_key, v) =>
    v instanceof Map ? { __msMap: true, entries: Array.from(v.entries()) } : v,
  );
}

function deserializeWithMaps<T>(jsonText: string): T {
  return JSON.parse(jsonText, (_key, v) => {
    if (v && typeof v === "object" && (v as Record<string, unknown>)["__msMap"] === true) {
      const entries = (v as { entries?: unknown }).entries;
      if (Array.isArray(entries)) {
        return new Map(entries as Array<[unknown, unknown]>);
      }
    }
    return v;
  }) as T;
}

function cloneCaseSnapshot(c: PsseCase): PsseCase {
  return {
    ...c,
    buses: new Map(Array.from(c.buses.entries()).map(([k, v]) => [k, { ...v }])),
    loads: c.loads.map((l) => ({ ...l })),
    fixedShunts: c.fixedShunts.map((s) => ({ ...s })),
    generators: c.generators.map((g) => ({ ...g })),
    branches: c.branches.map((b) => ({ ...b })),
    transformers: c.transformers.map((t) => ({ ...t })),
    switchedShunts: c.switchedShunts.map((s) => ({ ...s })),
  };
}

/**
 * Stateful PSS/E `psspy` automation session.
 */
export class PsspySession {
  public maxBuses = 50000;
  public activeCase: PsseCase | null = null;
  public lastPowerFlow: PowerFlowSolution | null = null;
  public lastShortCircuit: ShortCircuitAnalysisResult | null = null;
  public lastContingency: N1ContingencyAnalysisResult | null = null;
  public lastTransient: PsseTransientResult | null = null;
  public virtualFiles = new Map<string, string | Uint8Array>();
  public messages: string[] = [];
  public channelSpecs: ChsbChannelSpec[] = [];
  public dynamicPrep: DynamicPrepState = {
    generatorsConverted: false,
    loadsConverted: false,
    loadConversionInitialized: false,
    matrixOrdered: false,
    matrixFactorized: false,
    networkSolved: false,
    loadin: [100.0, 0.0, 0.0, 100.0],
  };
  private simInitialCase: PsseCase | null = null;
  private simEvents: PsseDynamicEvent[] = [];

  public getMessages(): string[] {
    return this.messages;
  }

  public getLastPowerFlow(): PowerFlowSolution | null {
    return this.lastPowerFlow;
  }

  public getLastTransient(): PsseTransientResult | null {
    return this.lastTransient;
  }

  public getSelectedChannels(): ChsbChannelSpec[] {
    return this.channelSpecs;
  }

  // Dynamic simulation state staged between strt(), dist_bus_fault(), dist_clear_fault(), and run()
  private currentSimTime = 0.0;
  private activeFaultBus: number | undefined = undefined;
  private faultStartSec: number | undefined = undefined;
  private faultClearSec: number | undefined = undefined;
  private faultReactancePu = 0.02;
  private activeOutFile: string | undefined = undefined;

  constructor(files?: Record<string, string | Uint8Array>) {
    if (files) {
      for (const [k, v] of Object.entries(files)) {
        this.virtualFiles.set(k, v);
      }
    }
  }

  /**
   * Registers an in-memory file (`.raw`, `.dyr`, `.seq`, `.sav`, `.out`) for script access.
   */
  public registerFile(path: string, content: string | Uint8Array): void {
    this.virtualFiles.set(path, content);
  }

  /**
   * Retrieves a generated binary or text file from the virtual workspace.
   */
  public getFile(path: string): string | Uint8Array | undefined {
    return this.virtualFiles.get(path);
  }

  /**
   * Initializes the PSS/E working memory (`psspy.psseinit(buses)`).
   */
  public psseinit(buses = 50000): number {
    this.maxBuses = Math.max(100, buses);
    this.currentSimTime = 0.0;
    this.activeFaultBus = undefined;
    this.faultStartSec = undefined;
    this.faultClearSec = undefined;
    this.simEvents = [];
    this.simInitialCase = null;
    this.lastTransient = null;
    this.channelSpecs = [];
    this.dynamicPrep = {
      generatorsConverted: false,
      loadsConverted: false,
      loadConversionInitialized: false,
      matrixOrdered: false,
      matrixFactorized: false,
      networkSolved: false,
      loadin: [100.0, 0.0, 0.0, 100.0],
    };
    return 0;
  }

  /**
   * Reads a PSS/E `.raw` power flow text file (`psspy.read(numnam, ifile)`).
   * Accepts either a registered virtual file path or inline `.raw` content.
   */
  public read(_numnam: number, rawfile: string): number {
    const stored = this.virtualFiles.get(rawfile);
    const rawText =
      typeof stored === "string" ? stored : stored instanceof Uint8Array ? new TextDecoder().decode(stored) : rawfile;
    this.activeCase = parseRaw(rawText);
    this.lastPowerFlow = null;
    this.lastTransient = null;
    this.simInitialCase = null;
    this.simEvents = [];
    this.dynamicPrep.generatorsConverted = false;
    this.dynamicPrep.loadsConverted = false;
    this.dynamicPrep.matrixOrdered = false;
    this.dynamicPrep.matrixFactorized = false;
    this.dynamicPrep.networkSolved = false;
    return 0;
  }

  /**
   * Loads a binary `.sav` saved case (`psspy.case(sfile)`).
   */
  public case(savfile: string | Uint8Array): number {
    const target = typeof savfile === "string" ? this.virtualFiles.get(savfile) : savfile;
    if (!target) return 1;
    if (target instanceof Uint8Array && isPsseSavBuffer(target)) {
      this.activeCase = parsePsseSav(target);
      this.lastPowerFlow = solvePowerFlow(this.activeCase);
      return 0;
    }
    if (typeof target === "string") {
      this.activeCase = parseRaw(target);
      this.lastPowerFlow = solvePowerFlow(this.activeCase);
      return 0;
    }
    return 2;
  }

  /**
   * Saves the active case to a binary `.sav` buffer (`psspy.save(sfile)`).
   */
  public save(savfile?: string): Uint8Array {
    if (!this.activeCase) {
      throw new Error("No active PSS/E case loaded in PsspySession.");
    }
    const bytes = serializePsseSav(this.activeCase);
    if (savfile) {
      this.virtualFiles.set(savfile, bytes);
    }
    return bytes;
  }

  /**
   * Reads a `.dyr` dynamic model data file and attaches it to the active case (`psspy.dyre_new(options, dyrfile)`).
   */
  public dyre_new(_options: number[] = [1, 1, 1, 1], dyrfile: string): number {
    if (!this.activeCase) return 1;
    const stored = this.virtualFiles.get(dyrfile);
    const dyrText =
      typeof stored === "string" ? stored : stored instanceof Uint8Array ? new TextDecoder().decode(stored) : dyrfile;
    this.activeCase.dyr = parseDyr(dyrText);
    return 0;
  }

  /**
   * Reads a `.seq` sequence data file and attaches it to the active case (`psspy.rdseq(seqfile)`).
   */
  public rdseq(seqfile: string): number {
    if (!this.activeCase) return 1;
    const stored = this.virtualFiles.get(seqfile);
    const seqText =
      typeof stored === "string" ? stored : stored instanceof Uint8Array ? new TextDecoder().decode(stored) : seqfile;
    this.activeCase.seq = parseSeq(seqText);
    return 0;
  }

  /**
   * Solves AC power flow using Full Newton-Raphson (`psspy.fnsl(options)`).
   */
  public fnsl(_options?: number[]): [number, PowerFlowSolution] {
    if (!this.activeCase) {
      throw new Error("No active PSS/E case loaded before fnsl().");
    }
    const sol = solvePowerFlow(this.activeCase, { algorithm: "newton_raphson" });
    this.lastPowerFlow = sol;
    this.syncBusVoltagesFromSolution(sol);
    return [sol.converged ? 0 : 1, sol];
  }

  /**
   * Solves AC power flow using Fast Decoupled BX (`psspy.fdns(options)`).
   */
  public fdns(_options?: number[]): [number, PowerFlowSolution] {
    if (!this.activeCase) {
      throw new Error("No active PSS/E case loaded before fdns().");
    }
    const sol = solvePowerFlow(this.activeCase, { algorithm: "fast_decoupled" });
    this.lastPowerFlow = sol;
    this.syncBusVoltagesFromSolution(sol);
    return [sol.converged ? 0 : 1, sol];
  }

  /**
   * Runs IEC 60909 / ANSI C37 symmetrical and unbalanced short-circuit analysis (`psspy.dcsc` / `psspy.scmu`).
   */
  public dcsc(_options?: number[]): [number, ShortCircuitAnalysisResult] {
    if (!this.activeCase) {
      throw new Error("No active PSS/E case loaded before dcsc().");
    }
    const res = calculateShortCircuit(this.activeCase, { seq: this.activeCase.seq });
    this.lastShortCircuit = res;
    return [0, res];
  }

  public scmu(options?: number[]): [number, ShortCircuitAnalysisResult] {
    return this.dcsc(options);
  }

  /**
   * Runs automated N-1 AC contingency screening (`psspy.accc`).
   */
  public accc(_tolerance = 1e-4): [number, N1ContingencyAnalysisResult] {
    if (!this.activeCase) {
      throw new Error("No active PSS/E case loaded before accc().");
    }
    const res = analyzeN1Contingencies(this.activeCase);
    this.lastContingency = res;
    return [0, res];
  }

  /**
   * Converts generators from power flow to dynamic Norton/Thevenin equivalents (`psspy.cong(optnf)`).
   */
  public cong(optnf = 0): number {
    if (!this.activeCase) return 1;
    this.dynamicPrep.generatorsConverted = true;
    this.messages.push(`CONG: Converted generators for dynamic simulation (optnf=${optnf}).`);
    return 0;
  }

  /**
   * Converts constant-MVA loads to ZIP dynamic representation (`psspy.conl(sid, all, apiopt, status, loadin)`).
   * `apiopt`: 1 = initialize, 2 = convert loads, 3 = post-processing.
   * `loadin`: `[P_const_I_pct, P_const_Z_pct, Q_const_I_pct, Q_const_Z_pct]`.
   */
  public conl(
    sid = -1,
    all = 1,
    apiopt = 1,
    _status: number[] = [0, 0],
    loadin: number[] = [100.0, 0.0, 0.0, 100.0],
  ): number {
    if (!this.activeCase) return 1;
    if (apiopt === 1) {
      this.dynamicPrep.loadConversionInitialized = true;
      this.messages.push("CONL: Initialized dynamic load conversion.");
      return 0;
    }
    if (apiopt === 2) {
      const pI = Number.isFinite(loadin[0]) ? Math.max(0, Math.min(100, loadin[0]!)) : 0;
      const pZ = Number.isFinite(loadin[1]) ? Math.max(0, Math.min(100, loadin[1]!)) : 0;
      const qI = Number.isFinite(loadin[2]) ? Math.max(0, Math.min(100, loadin[2]!)) : 0;
      const qZ = Number.isFinite(loadin[3]) ? Math.max(0, Math.min(100, loadin[3]!)) : 0;
      const pSum = pI + pZ;
      const qSum = qI + qZ;
      const fpi = (pSum > 100 ? (pI / pSum) * 100 : pI) / 100.0;
      const fpz = (pSum > 100 ? (pZ / pSum) * 100 : pZ) / 100.0;
      const fqi = (qSum > 100 ? (qI / qSum) * 100 : qI) / 100.0;
      const fqz = (qSum > 100 ? (qZ / qSum) * 100 : qZ) / 100.0;

      const applyAll = all === 1 || sid <= 0;
      for (const load of this.activeCase.loads) {
        if (load.status !== 1) continue;
        if (!applyAll && load.area !== sid) continue;
        const solvedBus = this.lastPowerFlow?.buses.find((b) => b.busNumber === load.i);
        const v0 = Math.max(0.1, solvedBus?.vm ?? this.activeCase.buses.get(load.i)?.vm ?? 1.0);
        const pl0 = load.pl;
        const ql0 = load.ql;
        load.ip += (pl0 * fpi) / v0;
        load.yp += (pl0 * fpz) / (v0 * v0);
        load.pl = pl0 * Math.max(0.0, 1.0 - fpi - fpz);
        load.iq += (ql0 * fqi) / v0;
        // PSS/E ZIP sign convention: Q_absorbed = -yq * V^2 (B = +yq / sbase)
        load.yq -= (ql0 * fqz) / (v0 * v0);
        load.ql = ql0 * Math.max(0.0, 1.0 - fqi - fqz);
      }
      this.dynamicPrep.loadsConverted = true;
      this.dynamicPrep.loadin = [pI, pZ, qI, qZ];
      this.messages.push(`CONL: Converted loads to ZIP (P: ${pI}% I / ${pZ}% Z, Q: ${qI}% I / ${qZ}% Z).`);
      return 0;
    }
    if (apiopt === 3) {
      this.messages.push("CONL: Completed dynamic load conversion post-processing.");
      return 0;
    }
    return 2;
  }

  /**
   * Orders network buses for optimal sparsity factorization (`psspy.ordr(optn)`).
   */
  public ordr(optn = 0): number {
    if (!this.activeCase) return 1;
    this.dynamicPrep.matrixOrdered = true;
    this.messages.push(`ORDR: Network matrix ordered for sparsity (optn=${optn}).`);
    return 0;
  }

  /**
   * Factorizes the network admittance matrix (`psspy.fact()`).
   */
  public fact(): number {
    if (!this.activeCase) return 1;
    this.dynamicPrep.matrixFactorized = true;
    this.messages.push("FACT: Network admittance matrix factorized.");
    return 0;
  }

  /**
   * Solves the switching network algebraic equations (`psspy.tysl(opt)`).
   */
  public tysl(opt = 0): number {
    if (!this.activeCase) return 1;
    if (!this.lastPowerFlow) {
      const sol = solvePowerFlow(this.activeCase, { algorithm: "newton_raphson" });
      this.lastPowerFlow = sol;
      this.syncBusVoltagesFromSolution(sol);
    }
    this.dynamicPrep.networkSolved = true;
    this.messages.push(`TYSL: Switching network solution complete (opt=${opt}).`);
    return 0;
  }

  /**
   * Selects subsystem output channels for dynamic simulation (`psspy.chsb(sid, all, status)`).
   */
  public chsb(sid = 0, all = 1, status: number[] = [-1, -1, -1, 1, 1, 0]): number {
    if (!this.activeCase) return 1;
    const deviceGroup = Number.isFinite(status[3]) ? status[3]! : 1;
    const quantityCode = Number.isFinite(status[4]) ? status[4]! : 1;
    const applyAll = all === 1 || sid <= 0;
    const labels: string[] = [];

    const busFilter = (busNum: number): boolean => {
      if (applyAll) return true;
      const b = this.activeCase?.buses.get(busNum);
      return b ? b.area === sid : false;
    };

    if (quantityCode >= 1 && quantityCode <= 7) {
      const qtyPrefix: Record<number, { prefix: string; unit: string }> = {
        1: { prefix: "delta", unit: "deg" },
        2: { prefix: "Pe", unit: "pu" },
        3: { prefix: "Qe", unit: "pu" },
        4: { prefix: "Vm", unit: "pu" },
        5: { prefix: "Efd", unit: "pu" },
        6: { prefix: "Pm", unit: "pu" },
        7: { prefix: "omega", unit: "pu" },
      };
      const meta = qtyPrefix[quantityCode] ?? { prefix: "delta", unit: "deg" };
      for (const gen of this.activeCase.generators) {
        if (gen.stat !== 0 && busFilter(gen.i)) {
          labels.push(`${meta.prefix}_Bus${gen.i}_${meta.unit}`);
        }
      }
    } else if (quantityCode === 12 || quantityCode === 13 || quantityCode === 14) {
      const meta =
        quantityCode === 12
          ? { prefix: "f", unit: "Hz" }
          : quantityCode === 13
            ? { prefix: "Vm", unit: "pu" }
            : { prefix: "Va", unit: "deg" };
      for (const bus of this.activeCase.buses.values()) {
        if (bus.ide !== 4 && busFilter(bus.i)) {
          labels.push(`${meta.prefix}_Bus${bus.i}_${meta.unit}`);
        }
      }
    } else if (quantityCode >= 15 && quantityCode <= 17) {
      const prefix = quantityCode === 15 ? "MVA" : quantityCode === 16 ? "P" : "Q";
      for (const br of this.activeCase.branches) {
        if (br.st !== 0 && (busFilter(br.i) || busFilter(Math.abs(br.j)))) {
          labels.push(`${prefix}_${br.i}_${Math.abs(br.j)}_${br.ckt.trim() || "1"}`);
        }
      }
    }

    this.channelSpecs.push({
      sid,
      all,
      status: [...status],
      deviceGroup,
      quantityCode,
      labels,
    });
    this.messages.push(`CHSB: Added ${labels.length} dynamic channel(s) (code=${quantityCode}).`);
    return 0;
  }

  /**
   * Saves a dynamic simulation snapshot (`.snp`) to the virtual workspace (`psspy.snap(options, sfile)`).
   */
  public snap(options: number[] = [-1, -1, -1, -1, -1], sfile = ""): number {
    if (!this.activeCase) return 1;
    const cleanFile = sfile.trim();
    if (!cleanFile) return 2;
    const payload = {
      version: 1,
      options: [...options],
      maxBuses: this.maxBuses,
      activeCase: this.activeCase,
      simInitialCase: this.simInitialCase,
      lastPowerFlow: this.lastPowerFlow,
      lastTransient: this.lastTransient,
      currentSimTime: this.currentSimTime,
      simEvents: this.simEvents,
      activeFaultBus: this.activeFaultBus,
      faultStartSec: this.faultStartSec,
      faultClearSec: this.faultClearSec,
      faultReactancePu: this.faultReactancePu,
      activeOutFile: this.activeOutFile,
      dynamicPrep: this.dynamicPrep,
      channelSpecs: this.channelSpecs,
    };
    const encoded = new TextEncoder().encode(SNAP_MAGIC + serializeWithMaps(payload));
    this.virtualFiles.set(cleanFile, encoded);
    this.messages.push(`SNAP: Saved dynamic snapshot to '${cleanFile}'.`);
    return 0;
  }

  /**
   * Restores a dynamic simulation snapshot (`.snp`) from the virtual workspace (`psspy.rstr(sfile)`).
   */
  public rstr(sfile: string | Uint8Array): number {
    const raw = typeof sfile === "string" ? this.virtualFiles.get(sfile.trim()) : sfile;
    if (!raw) return 1;
    const text = raw instanceof Uint8Array ? new TextDecoder().decode(raw) : raw;
    if (!text.startsWith(SNAP_MAGIC)) return 2;
    try {
      const payload = deserializeWithMaps<{
        version: number;
        maxBuses: number;
        activeCase: PsseCase;
        simInitialCase: PsseCase | null;
        lastPowerFlow: PowerFlowSolution | null;
        lastTransient: PsseTransientResult | null;
        currentSimTime: number;
        simEvents: PsseDynamicEvent[];
        activeFaultBus: number | undefined;
        faultStartSec: number | undefined;
        faultClearSec: number | undefined;
        faultReactancePu: number;
        activeOutFile: string | undefined;
        dynamicPrep: DynamicPrepState;
        channelSpecs: ChsbChannelSpec[];
      }>(text.slice(SNAP_MAGIC.length));
      if (!payload || !payload.activeCase) return 2;
      this.maxBuses = payload.maxBuses ?? this.maxBuses;
      this.activeCase = cloneCaseSnapshot(payload.activeCase);
      this.simInitialCase = payload.simInitialCase ? cloneCaseSnapshot(payload.simInitialCase) : null;
      this.lastPowerFlow = payload.lastPowerFlow ?? null;
      this.lastTransient = payload.lastTransient ?? null;
      this.currentSimTime = payload.currentSimTime ?? 0.0;
      this.simEvents = Array.isArray(payload.simEvents) ? payload.simEvents.map((e) => ({ ...e })) : [];
      this.activeFaultBus = payload.activeFaultBus;
      this.faultStartSec = payload.faultStartSec;
      this.faultClearSec = payload.faultClearSec;
      this.faultReactancePu = payload.faultReactancePu ?? 0.02;
      this.activeOutFile = payload.activeOutFile;
      if (payload.dynamicPrep) {
        this.dynamicPrep = { ...payload.dynamicPrep, loadin: [...payload.dynamicPrep.loadin] };
      }
      this.channelSpecs = Array.isArray(payload.channelSpecs)
        ? payload.channelSpecs.map((c) => ({ ...c, status: [...c.status], labels: [...c.labels] }))
        : [];
      this.messages.push(
        `RSTR: Restored dynamic snapshot${typeof sfile === "string" ? ` from '${sfile.trim()}'` : ""}.`,
      );
      return 0;
    } catch {
      return 2;
    }
  }

  /**
   * Initializes dynamic simulation state and binds an optional `.out` channel file (`psspy.strt(options, outfile)`).
   */
  public strt(_options?: number[], outfile?: string): number {
    if (!this.activeCase) return 1;
    this.currentSimTime = 0.0;
    this.activeFaultBus = undefined;
    this.faultStartSec = undefined;
    this.faultClearSec = undefined;
    this.activeOutFile = outfile;
    this.lastTransient = null;
    this.simEvents = [];
    this.simInitialCase = cloneCaseSnapshot(this.activeCase);
    return 0;
  }

  /**
   * Initializes dynamic simulation state (PSS/E v33+ `psspy.strt_2(options, outfile)`).
   */
  public strt_2(options?: number[], outfile?: string): number {
    return this.strt(options, outfile);
  }

  /**
   * Redirects dynamic channel output to a new `.out` file (`psspy.change_channel_out_file(outfile)`).
   */
  public change_channel_out_file(outfile: string): number {
    if (!this.activeCase) return 1;
    const cleanOut = outfile.trim();
    if (!cleanOut) return 2;
    this.activeOutFile = cleanOut;
    if (this.lastTransient) {
      const outBytes = serializePsseOut(this.lastTransient, this.activeCase.title1 || "PSS/E Dynamic Run");
      this.virtualFiles.set(cleanOut, outBytes);
    }
    this.messages.push(`CHANGE_CHANNEL_OUT_FILE: Switched output file to '${cleanOut}'.`);
    return 0;
  }

  /**
   * Applies a three-phase bus fault at the current simulation timestamp (`psspy.dist_bus_fault(ibus, units, basekv, values)`).
   */
  public dist_bus_fault(ibus: number, _units = 1, _basekv = 0.0, values: [number, number] = [0.0, -2e9]): number {
    if (!this.activeCase) return 1;
    if (!this.activeCase.buses.has(ibus)) return 2;
    if (this.faultStartSec === undefined) {
      this.activeFaultBus = ibus;
      this.faultStartSec = this.currentSimTime;
      this.faultClearSec = undefined;
      const bMag = Math.abs(values[1]);
      this.faultReactancePu = bMag > 1.0 ? Math.max(0.005, 100.0 / bMag) : 0.02;
    }
    this.simEvents.push({
      timeSec: this.currentSimTime,
      type: "bus_fault",
      busNumber: ibus,
    });
    return 0;
  }

  /**
   * Clears an active bus fault at the current simulation timestamp (`psspy.dist_clear_fault(ifault)`).
   */
  public dist_clear_fault(_ifault = 1): number {
    if (!this.activeCase) return 1;
    if (this.faultStartSec !== undefined && this.faultClearSec === undefined) {
      this.faultClearSec = this.currentSimTime;
    }
    this.simEvents.push({
      timeSec: this.currentSimTime,
      type: "clear_fault",
      busNumber: this.activeFaultBus,
    });
    return 0;
  }

  /**
   * Trips an AC branch at the current simulation timestamp (`psspy.dist_branch_trip(ibus, jbus, id)`).
   */
  public dist_branch_trip(ibus: number, jbus: number, id = "1"): number {
    if (!this.activeCase) return 1;
    const cleanCkt = id.trim() || "1";
    const refCase = this.simInitialCase ?? this.activeCase;
    const exists = refCase.branches.some(
      (b) =>
        ((b.i === ibus && Math.abs(b.j) === jbus) || (b.i === jbus && Math.abs(b.j) === ibus)) &&
        (b.ckt.trim() || "1") === cleanCkt,
    );
    if (!exists) return 2;
    for (const b of this.activeCase.branches) {
      if (
        ((b.i === ibus && Math.abs(b.j) === jbus) || (b.i === jbus && Math.abs(b.j) === ibus)) &&
        (b.ckt.trim() || "1") === cleanCkt
      ) {
        b.st = 0;
      }
    }
    this.simEvents.push({
      timeSec: this.currentSimTime,
      type: "trip_branch",
      busNumber: ibus,
      toBusNumber: jbus,
      ckt: cleanCkt,
    });
    this.messages.push(
      `DIST_BRANCH_TRIP: Scheduled branch ${ibus}-${jbus} ckt '${cleanCkt}' trip at t=${this.currentSimTime.toFixed(3)}s.`,
    );
    return 0;
  }

  /**
   * Trips a synchronous machine/generator at the current simulation timestamp (`psspy.dist_machine_trip(ibus, id)`).
   */
  public dist_machine_trip(ibus: number, id = "1"): number {
    if (!this.activeCase) return 1;
    const cleanId = id.trim() || "1";
    const refCase = this.simInitialCase ?? this.activeCase;
    const exists = refCase.generators.some((g) => g.i === ibus && (g.id.trim() || "1") === cleanId);
    if (!exists) return 2;
    for (const g of this.activeCase.generators) {
      if (g.i === ibus && (g.id.trim() || "1") === cleanId) {
        g.stat = 0;
      }
    }
    this.simEvents.push({
      timeSec: this.currentSimTime,
      type: "trip_generator",
      busNumber: ibus,
      ckt: cleanId,
    });
    this.messages.push(
      `DIST_MACHINE_TRIP: Scheduled machine ${ibus} id '${cleanId}' trip at t=${this.currentSimTime.toFixed(3)}s.`,
    );
    return 0;
  }

  /**
   * Advances the dynamic simulation from `currentSimTime` to `tpause` seconds
   * (`psspy.run(option, tpause, nprt, nplt, crtplt)`), preserving prior trajectory steps.
   */
  public run(_option = 0, tpause = 5.0, _nprt = 1, _nplt = 1, _crtplt = 1): number {
    if (!this.activeCase) return 1;
    if (tpause <= this.currentSimTime && this.lastTransient) {
      return 0;
    }
    const prevTime = this.currentSimTime;
    this.currentSimTime = Math.max(this.currentSimTime, tpause);
    if (this.currentSimTime <= 0) return 0;

    const hasFaultEvt = this.faultStartSec !== undefined;
    const faultStart = hasFaultEvt ? this.faultStartSec! : this.currentSimTime + 100.0;
    const hasClear = this.simEvents.some((ev) => ev.type === "clear_fault");
    const faultClear =
      this.faultClearSec !== undefined
        ? this.faultClearSec
        : hasFaultEvt
          ? hasClear
            ? faultStart + 0.12
            : this.currentSimTime + 10.0
          : this.currentSimTime + 101.0;

    const full = simulatePsseTransient(this.simInitialCase ?? this.activeCase, {
      stopTime: this.currentSimTime,
      timeStep: 0.01,
      events: [...this.simEvents],
      faultBus: this.activeFaultBus,
      faultStartSec: faultStart,
      faultClearSec: faultClear,
      faultSusceptancePu: 1.0 / Math.max(0.005, this.faultReactancePu),
    });

    if (prevTime > 0 && this.lastTransient && full.states.length === this.lastTransient.states.length) {
      const lastRecordedT = this.lastTransient.t[this.lastTransient.t.length - 1] ?? prevTime;
      const startIdx = full.t.findIndex((tVal) => tVal > lastRecordedT + 1e-9);
      if (startIdx >= 0) {
        const mergedT = [...this.lastTransient.t, ...full.t.slice(startIdx)];
        const mergedY = this.lastTransient.y.map((row, sIdx) => [...row, ...(full.y[sIdx]?.slice(startIdx) ?? [])]);
        const mergedVars: Record<string, number[]> = {};
        for (const [key, series] of Object.entries(full.variables)) {
          const prevSeries = this.lastTransient.variables[key];
          mergedVars[key] = prevSeries ? [...prevSeries, ...series.slice(startIdx)] : series;
        }
        this.lastTransient = {
          ...full,
          t: mergedT,
          y: mergedY,
          variables: mergedVars,
        };
      } else if (this.lastTransient.t.length < full.t.length) {
        this.lastTransient = full;
      }
    } else {
      this.lastTransient = full;
    }

    if (this.activeOutFile && this.lastTransient) {
      const outBytes = serializePsseOut(this.lastTransient, this.activeCase.title1 || "PSS/E Dynamic Run");
      this.virtualFiles.set(this.activeOutFile, outBytes);
    }
    return 0;
  }

  /**
   * Reads a parsed `.out` channel object from the virtual workspace.
   */
  public readOutChannels(outfile: string): PsseOutChannelData | undefined {
    const raw = this.virtualFiles.get(outfile);
    if (!(raw instanceof Uint8Array)) return undefined;
    return parsePsseOut(raw);
  }

  /**
   * Retrieves solved bus quantities (`psspy.busdat(ibus, string)`).
   */
  public busdat(ibus: number, quantity: "BASE" | "PU" | "KV" | "ANGLED" | "ANGLER"): [number, number] {
    if (!this.activeCase) return [1, 0];
    const bus = this.activeCase.buses.get(ibus);
    if (!bus) return [1, 0];
    const pfBus = this.lastPowerFlow?.buses.find((b) => b.busNumber === ibus);
    const vm = pfBus ? pfBus.vm : bus.vm;
    const vaDeg = pfBus ? pfBus.va : bus.va;

    switch (quantity) {
      case "BASE":
        return [0, bus.baseKv];
      case "PU":
        return [0, vm];
      case "KV":
        return [0, vm * bus.baseKv];
      case "ANGLED":
        return [0, vaDeg];
      case "ANGLER":
        return [0, (vaDeg * Math.PI) / 180.0];
    }
  }

  /**
   * Retrieves solved branch flow quantities (`psspy.brndat(ibus, jbus, ckt, string)`).
   */
  public brndat(ibus: number, jbus: number, ckt: string, quantity: "P" | "Q" | "MVA" | "PCTRTA"): [number, number] {
    if (!this.lastPowerFlow) return [1, 0];
    const cleanCkt = ckt.trim() || "1";
    const br = this.lastPowerFlow.branches.find(
      (b) =>
        ((b.fromBus === ibus && b.toBus === jbus) || (b.fromBus === jbus && b.toBus === ibus)) &&
        b.ckt.trim() === cleanCkt,
    );
    if (!br) return [2, 0];
    switch (quantity) {
      case "P":
        return [0, br.fromBus === ibus ? br.pFromMw : br.pToMw];
      case "Q":
        return [0, br.fromBus === ibus ? br.qFromMvar : br.qToMvar];
      case "MVA":
        return [0, br.mvaFlow];
      case "PCTRTA":
        return [0, br.loadingPercent ?? 0];
    }
  }

  /**
   * Retrieves solved generator output at a bus (`psspy.gendat(ibus, string)`).
   */
  public gendat(ibus: number, quantity: "P" | "Q" | "MVA"): [number, number] {
    if (!this.lastPowerFlow) return [1, 0];
    const pfBus = this.lastPowerFlow.buses.find((b) => b.busNumber === ibus);
    if (!pfBus) return [2, 0];
    switch (quantity) {
      case "P":
        return [0, pfBus.pgMw];
      case "Q":
        return [0, pfBus.qgMvar];
      case "MVA":
        return [0, Math.hypot(pfBus.pgMw, pfBus.qgMvar)];
    }
  }

  /**
   * Returns the number of buses in the active case (`psspy.abuscount(sid, flag)`).
   */
  public abuscount(_sid = -1, flag = 1): [number, number] {
    if (!this.activeCase) return [1, 0];
    const buses = Array.from(this.activeCase.buses.values());
    const filtered = flag === 1 ? buses.filter((b) => b.ide !== 4) : buses;
    return [0, filtered.length];
  }

  /**
   * Subsystem bus integer array retrieval (`psspy.abusint(sid, flag, string)`).
   */
  public abusint(_sid = -1, flag = 1, quantity: "NUMBER" | "TYPE" | "AREA" | "ZONE" | "OWNER"): [number, number[]] {
    if (!this.activeCase) return [1, []];
    const buses = Array.from(this.activeCase.buses.values()).filter((b) => (flag === 1 ? b.ide !== 4 : true));
    return [
      0,
      buses.map((b) => {
        switch (quantity) {
          case "NUMBER":
            return b.i;
          case "TYPE":
            return b.ide;
          case "AREA":
            return b.area;
          case "ZONE":
            return b.zone;
          case "OWNER":
            return b.owner;
        }
      }),
    ];
  }

  /**
   * Subsystem bus real array retrieval (`psspy.abusreal(sid, flag, string)`).
   */
  public abusreal(_sid = -1, flag = 1, quantity: "BASE" | "PU" | "KV" | "ANGLED" | "ANGLER"): [number, number[]] {
    if (!this.activeCase) return [1, []];
    const buses = Array.from(this.activeCase.buses.values()).filter((b) => (flag === 1 ? b.ide !== 4 : true));
    return [
      0,
      buses.map((b) => {
        const solved = this.lastPowerFlow?.buses.find((x) => x.busNumber === b.i);
        const vm = solved?.vm ?? b.vm;
        const va = solved?.va ?? b.va;
        switch (quantity) {
          case "BASE":
            return b.baseKv;
          case "PU":
            return vm;
          case "KV":
            return vm * b.baseKv;
          case "ANGLED":
            return va;
          case "ANGLER":
            return (va * Math.PI) / 180.0;
        }
      }),
    ];
  }

  /**
   * Subsystem branch real array retrieval (`psspy.abrnreal(sid, owner, ties, flag, entry, string)`).
   */
  public abrnreal(
    _sid = -1,
    _owner = 1,
    _ties = 3,
    _flag = 1,
    _entry = 1,
    quantity: "P" | "Q" | "MVA" | "PCTRTA" | "RATEA",
  ): [number, number[]] {
    if (!this.activeCase) return [1, []];
    if (this.lastPowerFlow) {
      return [
        0,
        this.lastPowerFlow.branches.map((br) => {
          switch (quantity) {
            case "P":
              return br.pFromMw;
            case "Q":
              return br.qFromMvar;
            case "MVA":
              return br.mvaFlow;
            case "PCTRTA":
              return br.loadingPercent ?? 0;
            case "RATEA":
              return br.rateMva ?? 0;
          }
        }),
      ];
    }
    return [0, this.activeCase.branches.map((br) => (quantity === "RATEA" ? br.rateA : 0))];
  }

  /**
   * Subsystem machine real array retrieval (`psspy.amachreal(sid, flag, string)`).
   */
  public amachreal(
    _sid = -1,
    flag = 1,
    quantity: "PGEN" | "QGEN" | "PMAX" | "PMIN" | "QMAX" | "QMIN",
  ): [number, number[]] {
    if (!this.activeCase) return [1, []];
    const gens = this.activeCase.generators.filter((g) => (flag === 1 ? g.stat === 1 : true));
    return [
      0,
      gens.map((g) => {
        switch (quantity) {
          case "PGEN":
            return g.pg;
          case "QGEN":
            return g.qg;
          case "PMAX":
            return g.pt;
          case "PMIN":
            return g.pb;
          case "QMAX":
            return g.qt;
          case "QMIN":
            return g.qb;
        }
      }),
    ];
  }

  /**
   * Modifies bus data (`psspy.bus_chng_3(ibus, intgar, realar, name)`).
   */
  public bus_chng_3(ibus: number, intgar: number[] = [], realar: number[] = [], name?: string): number {
    return this.bus_chng_4(ibus, intgar, realar, name);
  }

  /**
   * Modifies bus data (`psspy.bus_chng_4(ibus, intgar, realar, name)`).
   */
  public bus_chng_4(ibus: number, intgar: number[] = [], realar: number[] = [], name?: string): number {
    if (!this.activeCase) return 1;
    const bus = this.activeCase.buses.get(ibus);
    if (!bus) return 2;
    if (Number.isFinite(intgar[0]) && intgar[0]! >= 1 && intgar[0]! <= 4) bus.ide = intgar[0]!;
    if (Number.isFinite(intgar[1]) && intgar[1]! > 0) bus.area = intgar[1]!;
    if (Number.isFinite(intgar[2]) && intgar[2]! > 0) bus.zone = intgar[2]!;
    if (Number.isFinite(intgar[3]) && intgar[3]! > 0) bus.owner = intgar[3]!;
    if (Number.isFinite(realar[0]) && realar[0]! > 0) bus.baseKv = realar[0]!;
    if (Number.isFinite(realar[1]) && realar[1]! > 0) bus.vm = realar[1]!;
    if (Number.isFinite(realar[2])) bus.va = realar[2]!;
    if (Number.isFinite(realar[3]) && realar[3]! > 0) bus.nvhi = realar[3]!;
    if (Number.isFinite(realar[4]) && realar[4]! > 0) bus.nvlo = realar[4]!;
    if (Number.isFinite(realar[5]) && realar[5]! > 0) bus.evhi = realar[5]!;
    if (Number.isFinite(realar[6]) && realar[6]! > 0) bus.evlo = realar[6]!;
    if (typeof name === "string" && name.trim().length > 0) bus.name = name.trim();
    return 0;
  }

  /**
   * Modifies load data (`psspy.load_chng_4(ibus, id, intgar, realar)`).
   */
  public load_chng_4(ibus: number, id = "1", intgar: number[] = [], realar: number[] = []): number {
    if (!this.activeCase) return 1;
    const cleanId = id.trim() || "1";
    const load = this.activeCase.loads.find((l) => l.i === ibus && (l.id.trim() || "1") === cleanId);
    if (!load) return 2;
    if (Number.isFinite(intgar[0])) {
      load.status = intgar[0] === 0 ? 0 : 1;
      if (this.simInitialCase && this.lastTransient && load.status === 0) {
        this.simEvents.push({
          timeSec: this.currentSimTime,
          type: "shed_load",
          busNumber: ibus,
          loadScale: 0.0,
        });
      }
    }
    if (Number.isFinite(intgar[1]) && intgar[1]! > 0) load.area = intgar[1]!;
    if (Number.isFinite(intgar[2]) && intgar[2]! > 0) load.zone = intgar[2]!;
    if (Number.isFinite(intgar[3]) && intgar[3]! > 0) load.owner = intgar[3]!;
    if (Number.isFinite(intgar[4])) load.scale = intgar[4]!;
    if (Number.isFinite(realar[0])) load.pl = realar[0]!;
    if (Number.isFinite(realar[1])) load.ql = realar[1]!;
    if (Number.isFinite(realar[2])) load.ip = realar[2]!;
    if (Number.isFinite(realar[3])) load.iq = realar[3]!;
    if (Number.isFinite(realar[4])) load.yp = realar[4]!;
    if (Number.isFinite(realar[5])) load.yq = realar[5]!;
    return 0;
  }

  /**
   * Modifies machine/generator data (`psspy.machine_chng_2(ibus, id, intgar, realar)`).
   */
  public machine_chng_2(ibus: number, id = "1", intgar: number[] = [], realar: number[] = []): number {
    if (!this.activeCase) return 1;
    const cleanId = id.trim() || "1";
    const gen = this.activeCase.generators.find((g) => g.i === ibus && (g.id.trim() || "1") === cleanId);
    if (!gen) return 2;
    if (Number.isFinite(intgar[0])) {
      gen.stat = intgar[0] === 0 ? 0 : 1;
      if (this.simInitialCase && this.lastTransient && gen.stat === 0) {
        this.simEvents.push({
          timeSec: this.currentSimTime,
          type: "trip_generator",
          busNumber: ibus,
          ckt: cleanId,
        });
      }
    }
    if (Number.isFinite(realar[0])) gen.pg = realar[0]!;
    if (Number.isFinite(realar[1])) gen.qg = realar[1]!;
    if (Number.isFinite(realar[2])) gen.qt = realar[2]!;
    if (Number.isFinite(realar[3])) gen.qb = realar[3]!;
    if (Number.isFinite(realar[4]) && realar[4]! > 0) gen.vs = realar[4]!;
    if (Number.isFinite(realar[5]) && realar[5]! > 0) gen.mbase = realar[5]!;
    if (Number.isFinite(realar[6])) gen.zr = realar[6]!;
    if (Number.isFinite(realar[7])) gen.zx = realar[7]!;
    if (Number.isFinite(realar[12])) gen.pt = realar[12]!;
    if (Number.isFinite(realar[13])) gen.pb = realar[13]!;
    return 0;
  }

  /**
   * Modifies AC branch data (`psspy.branch_chng_2(ibus, jbus, ckt, intgar, realar)`).
   */
  public branch_chng_2(ibus: number, jbus: number, ckt = "1", intgar: number[] = [], realar: number[] = []): number {
    return this.branch_chng_3(ibus, jbus, ckt, intgar, realar);
  }

  /**
   * Modifies AC branch data (`psspy.branch_chng_3(ibus, jbus, ckt, intgar, realar)`).
   */
  public branch_chng_3(ibus: number, jbus: number, ckt = "1", intgar: number[] = [], realar: number[] = []): number {
    if (!this.activeCase) return 1;
    const cleanCkt = ckt.trim() || "1";
    const br = this.activeCase.branches.find(
      (b) => ((b.i === ibus && b.j === jbus) || (b.i === jbus && b.j === ibus)) && (b.ckt.trim() || "1") === cleanCkt,
    );
    if (!br) return 2;
    if (Number.isFinite(intgar[0])) {
      br.st = intgar[0] === 0 ? 0 : 1;
      if (this.simInitialCase && this.lastTransient && br.st === 0) {
        this.simEvents.push({
          timeSec: this.currentSimTime,
          type: "trip_branch",
          busNumber: ibus,
          toBusNumber: jbus,
          ckt: cleanCkt,
        });
      }
    }
    if (Number.isFinite(intgar[1])) br.met = intgar[1]!;
    if (Number.isFinite(realar[0])) br.r = realar[0]!;
    if (Number.isFinite(realar[1])) br.x = realar[1]!;
    if (Number.isFinite(realar[2])) br.b = realar[2]!;
    if (Number.isFinite(realar[3])) br.rateA = realar[3]!;
    if (Number.isFinite(realar[4])) br.rateB = realar[4]!;
    if (Number.isFinite(realar[5])) br.rateC = realar[5]!;
    if (Number.isFinite(realar[10])) br.len = realar[10]!;
    return 0;
  }

  private syncBusVoltagesFromSolution(sol: PowerFlowSolution): void {
    if (!this.activeCase) return;
    for (const bRes of sol.buses) {
      const bus = this.activeCase.buses.get(bRes.busNumber);
      if (bus) {
        bus.vm = bRes.vm;
        bus.va = bRes.va;
      }
    }
  }
}

/**
 * Default singleton `psspy` instance for direct imports.
 */
export const psspy = new PsspySession();

/**
 * Parses and executes a Python `psspy.*` automation script in-memory against a `PsspySession`.
 * Supports standard utility automation calls (`psspy.psseinit`, `psspy.read`, `psspy.case`,
 * `psspy.save`, `psspy.dyre_new`, `psspy.rdseq`, `psspy.fnsl`, `psspy.fdns`, `psspy.dcsc`,
 * `psspy.accc`, `psspy.strt`, `psspy.dist_bus_fault`, `psspy.dist_clear_fault`, `psspy.run`).
 */
/**
 * Generates a Python `psspy` module bridge for Pyodide / CPython-WASM runtimes
 * that delegates every `psspy.*` call directly to an attached JS `PsspySession`.
 */
export function generatePyodidePsspyBridgeCode(globalSessionVar = "__ms_psspy_session"): string {
  return `
import types, sys
_psspy = types.ModuleType("psspy")
def _wrap(name):
    def _fn(*args, **kwargs):
        fn = getattr(${globalSessionVar}, name, None)
        if fn is None:
            return 0
        return fn(*args)
    return _fn
for _api in [
    "psseinit", "read", "case", "save", "dyre_new", "rdseq",
    "fnsl", "fdns", "dcsc", "scmu", "accc",
    "cong", "conl", "ordr", "fact", "tysl",
    "chsb", "snap", "rstr", "strt", "strt_2", "change_channel_out_file",
    "dist_bus_fault", "dist_clear_fault", "dist_branch_trip", "dist_machine_trip", "run",
    "busdat", "brndat", "gendat", "abuscount", "abusint", "abusreal", "abrnreal", "amachreal",
    "bus_chng_3", "bus_chng_4", "load_chng_4", "machine_chng_2", "branch_chng_2", "branch_chng_3",
]:
    setattr(_psspy, _api, _wrap(_api))
sys.modules["psspy"] = _psspy
`.trim();
}

function substitutePythonIdentifiers(expr: string, replacements: ReadonlyMap<string, string>): string {
  if (replacements.size === 0) return expr;
  let out = "";
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (ch === "'" || ch === '"') {
      const q = ch;
      const start = i;
      i++;
      while (i < expr.length) {
        if (expr[i] === "\\" && i + 1 < expr.length) {
          i += 2;
          continue;
        }
        if (expr[i] === q) {
          i++;
          break;
        }
        i++;
      }
      out += expr.slice(start, i);
      continue;
    }
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_") {
      const start = i;
      i++;
      while (i < expr.length && /[a-zA-Z0-9_]/.test(expr[i]!)) i++;
      const ident = expr.slice(start, i);
      const prevCh = start > 0 ? expr[start - 1] : "";
      let j = i;
      while (j < expr.length && (expr[j] === " " || expr[j] === "\t")) j++;
      const isKwArgName = expr[j] === "=" && expr[j + 1] !== "=";
      if (prevCh !== "." && !isKwArgName && replacements.has(ident)) {
        out += replacements.get(ident)!;
      } else {
        out += ident;
      }
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function expandPythonVariablesAndLoops(scriptText: string): string {
  const vars = new Map<string, string>();
  const outLines: string[] = [];
  const rawLines = scriptText.split(/\r?\n/);

  const substVars = (expr: string): string => substitutePythonIdentifiers(expr, vars);

  let idx = 0;
  while (idx < rawLines.length) {
    const line = rawLines[idx]!;
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) {
      idx++;
      continue;
    }

    // Simple `for <var> in <list_or_range>:` loop expansion
    const forMatch = /^for\s+([a-zA-Z_][a-zA-Z0-9_]*)\s+in\s+(.+):$/.exec(trimmed);
    if (forMatch) {
      const loopVar = forMatch[1]!;
      const iterExpr = substVars(forMatch[2]!.trim());
      const baseIndent = line.search(/\S/);
      const bodyLines: string[] = [];
      idx++;
      while (idx < rawLines.length) {
        const nextLine = rawLines[idx]!;
        const nextTrim = nextLine.trim();
        if (!nextTrim) {
          idx++;
          continue;
        }
        const nextIndent = nextLine.search(/\S/);
        if (nextIndent <= baseIndent) break;
        bodyLines.push(nextTrim);
        idx++;
      }

      let items: string[] = [];
      const rangeMatch = /^range\(\s*(-?\d+)\s*(?:,\s*(-?\d+)\s*(?:,\s*(-?\d+)\s*)?)?\)$/.exec(iterExpr);
      if (rangeMatch) {
        const start = rangeMatch[2] !== undefined ? Number(rangeMatch[1]) : 0;
        const stop = rangeMatch[2] !== undefined ? Number(rangeMatch[2]) : Number(rangeMatch[1]);
        const step = rangeMatch[3] !== undefined ? Number(rangeMatch[3]) : 1;
        if (step !== 0) {
          for (let v = start; step > 0 ? v < stop : v > stop; v += step) {
            items.push(String(v));
          }
        }
      } else if (iterExpr.startsWith("[") && iterExpr.endsWith("]")) {
        items = iterExpr
          .slice(1, -1)
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }

      for (const item of items) {
        const loopVars = new Map<string, string>(vars);
        loopVars.set(loopVar, item);
        for (const bodyLine of bodyLines) {
          outLines.push(substitutePythonIdentifiers(bodyLine, loopVars));
        }
      }
      continue;
    }

    // Simple scalar assignment `x = 123` or `fname = 'case.raw'`
    const assignMatch = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(.+)$/.exec(trimmed);
    if (assignMatch && !trimmed.includes("psspy.")) {
      vars.set(assignMatch[1]!, substVars(assignMatch[2]!.trim()));
      idx++;
      continue;
    }

    outLines.push(substVars(trimmed));
    idx++;
  }
  return outLines.join("\n");
}

function extractBalancedPsspyCalls(scriptText: string): Array<{ fnName: string; rawArgs: string }> {
  const calls: Array<{ fnName: string; rawArgs: string }> = [];
  let i = 0;
  while (i < scriptText.length) {
    const ch = scriptText[i]!;
    if (ch === "'" || ch === '"') {
      const q = ch;
      i++;
      while (i < scriptText.length) {
        if (scriptText[i] === "\\" && i + 1 < scriptText.length) {
          i += 2;
          continue;
        }
        if (scriptText[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (scriptText.startsWith("psspy.", i) && (i === 0 || !/[a-zA-Z0-9_]/.test(scriptText[i - 1]!))) {
      let j = i + 6;
      const fnStart = j;
      while (j < scriptText.length && /[a-zA-Z0-9_]/.test(scriptText[j]!)) j++;
      const fnName = scriptText.slice(fnStart, j);
      while (j < scriptText.length && /\s/.test(scriptText[j]!)) j++;
      if (fnName.length > 0 && scriptText[j] === "(") {
        let depth = 1;
        j++;
        const argStart = j;
        while (j < scriptText.length && depth > 0) {
          const ac = scriptText[j]!;
          if (ac === "'" || ac === '"') {
            j++;
            while (j < scriptText.length) {
              if (scriptText[j] === "\\" && j + 1 < scriptText.length) {
                j += 2;
                continue;
              }
              if (scriptText[j] === ac) {
                j++;
                break;
              }
              j++;
            }
            continue;
          }
          if (ac === "(") depth++;
          else if (ac === ")") depth--;
          j++;
        }
        if (depth === 0) {
          calls.push({ fnName, rawArgs: scriptText.slice(argStart, j - 1).trim() });
          i = j;
          continue;
        }
      }
    }
    i++;
  }
  return calls;
}

export function executePythonPsspyScript(
  scriptText: string,
  files?: Record<string, string | Uint8Array>,
): PsspySession {
  const session = new PsspySession(files);
  const expandedScript = expandPythonVariablesAndLoops(scriptText);

  for (const { fnName, rawArgs } of extractBalancedPsspyCalls(expandedScript)) {
    const args = parsePythonCallArgs(rawArgs);

    switch (fnName) {
      case "psseinit":
        session.psseinit(typeof args[0] === "number" ? args[0] : 50000);
        break;
      case "read":
        session.read(
          typeof args[0] === "number" ? args[0] : 0,
          typeof args[1] === "string" ? args[1] : String(args[0] ?? ""),
        );
        break;
      case "case":
        if (typeof args[0] === "string") session.case(args[0]);
        break;
      case "save":
        session.save(typeof args[0] === "string" ? args[0] : undefined);
        break;
      case "dyre_new": {
        const dyrFile = args.find((a): a is string => typeof a === "string");
        if (dyrFile) session.dyre_new([1, 1, 1, 1], dyrFile);
        break;
      }
      case "rdseq": {
        const seqFile = args.find((a): a is string => typeof a === "string");
        if (seqFile) session.rdseq(seqFile);
        break;
      }
      case "fnsl":
        session.fnsl();
        break;
      case "fdns":
        session.fdns();
        break;
      case "dcsc":
      case "scmu":
        session.dcsc();
        break;
      case "accc":
        session.accc();
        break;
      case "cong":
        session.cong(typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 0);
        break;
      case "conl":
        session.conl(
          typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : -1,
          typeof args[1] === "number" && Number.isFinite(args[1]) ? args[1] : 1,
          typeof args[2] === "number" && Number.isFinite(args[2]) ? args[2] : 1,
          Array.isArray(args[3]) ? args[3] : [0, 0],
          Array.isArray(args[4]) ? args[4] : [100.0, 0.0, 0.0, 100.0],
        );
        break;
      case "ordr":
        session.ordr(typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 0);
        break;
      case "fact":
        session.fact();
        break;
      case "tysl":
        session.tysl(typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 0);
        break;
      case "chsb":
        session.chsb(
          typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 0,
          typeof args[1] === "number" && Number.isFinite(args[1]) ? args[1] : 1,
          Array.isArray(args[2]) ? args[2] : [-1, -1, -1, 1, 1, 0],
        );
        break;
      case "snap": {
        const sfile = args.find((a): a is string => typeof a === "string") ?? "";
        const opts = Array.isArray(args[0]) ? args[0] : [-1, -1, -1, -1, -1];
        session.snap(opts, sfile);
        break;
      }
      case "rstr": {
        const sfile = args.find((a): a is string => typeof a === "string");
        if (sfile) session.rstr(sfile);
        break;
      }
      case "strt": {
        const outFile = args.find((a): a is string => typeof a === "string");
        const opts = Array.isArray(args[0]) ? args[0] : [0, 0];
        session.strt(opts, outFile);
        break;
      }
      case "strt_2": {
        const outFile = args.find((a): a is string => typeof a === "string");
        const opts = Array.isArray(args[0]) ? args[0] : [0, 0];
        session.strt_2(opts, outFile);
        break;
      }
      case "change_channel_out_file": {
        const outFile = args.find((a): a is string => typeof a === "string");
        if (outFile) session.change_channel_out_file(outFile);
        break;
      }
      case "dist_bus_fault": {
        const ibus = typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 1;
        const units = typeof args[1] === "number" && Number.isFinite(args[1]) ? args[1] : 1;
        const basekv = typeof args[2] === "number" && Number.isFinite(args[2]) ? args[2] : 0.0;
        const values: [number, number] =
          Array.isArray(args[3]) && args[3].length >= 2 && Number.isFinite(args[3][0]) && Number.isFinite(args[3][1])
            ? [args[3][0]!, args[3][1]!]
            : [0.0, -2e9];
        session.dist_bus_fault(ibus, units, basekv, values);
        break;
      }
      case "dist_clear_fault":
        session.dist_clear_fault(typeof args[0] === "number" && Number.isFinite(args[0]) ? args[0] : 1);
        break;
      case "dist_branch_trip":
        if (typeof args[0] === "number" && typeof args[1] === "number") {
          session.dist_branch_trip(args[0], args[1], typeof args[2] === "string" ? args[2] : "1");
        }
        break;
      case "dist_machine_trip":
        if (typeof args[0] === "number") {
          session.dist_machine_trip(args[0], typeof args[1] === "string" ? args[1] : "1");
        }
        break;
      case "run": {
        // psspy.run(option, tpause, nprt, nplt, crtplt) or psspy.run(tpause=5.0)
        const numArgs = args.filter((a): a is number => typeof a === "number" && Number.isFinite(a));
        const tpause = numArgs.length >= 2 ? numArgs[1]! : (numArgs[0] ?? 5.0);
        session.run(0, tpause);
        break;
      }
      case "bus_chng_3":
        if (typeof args[0] === "number") {
          session.bus_chng_3(
            args[0],
            Array.isArray(args[1]) ? args[1] : [],
            Array.isArray(args[2]) ? args[2] : [],
            typeof args[3] === "string" ? args[3] : undefined,
          );
        }
        break;
      case "bus_chng_4":
        if (typeof args[0] === "number") {
          session.bus_chng_4(
            args[0],
            Array.isArray(args[1]) ? args[1] : [],
            Array.isArray(args[2]) ? args[2] : [],
            typeof args[3] === "string" ? args[3] : undefined,
          );
        }
        break;
      case "load_chng_4":
        if (typeof args[0] === "number") {
          session.load_chng_4(
            args[0],
            typeof args[1] === "string" ? args[1] : "1",
            Array.isArray(args[2]) ? args[2] : [],
            Array.isArray(args[3]) ? args[3] : [],
          );
        }
        break;
      case "machine_chng_2":
        if (typeof args[0] === "number") {
          session.machine_chng_2(
            args[0],
            typeof args[1] === "string" ? args[1] : "1",
            Array.isArray(args[2]) ? args[2] : [],
            Array.isArray(args[3]) ? args[3] : [],
          );
        }
        break;
      case "branch_chng_2":
        if (typeof args[0] === "number" && typeof args[1] === "number") {
          session.branch_chng_2(
            args[0],
            args[1],
            typeof args[2] === "string" ? args[2] : "1",
            Array.isArray(args[3]) ? args[3] : [],
            Array.isArray(args[4]) ? args[4] : [],
          );
        }
        break;
      case "branch_chng_3":
        if (typeof args[0] === "number" && typeof args[1] === "number") {
          session.branch_chng_3(
            args[0],
            args[1],
            typeof args[2] === "string" ? args[2] : "1",
            Array.isArray(args[3]) ? args[3] : [],
            Array.isArray(args[4]) ? args[4] : [],
          );
        }
        break;
    }
  }

  return session;
}

function parsePythonCallArgs(rawArgs: string): Array<number | string | number[] | undefined> {
  if (!rawArgs) return [];
  const results: Array<number | string | number[] | undefined> = [];
  let i = 0;
  while (i < rawArgs.length) {
    while (i < rawArgs.length && /[\s,]/.test(rawArgs[i]!)) i++;
    if (i >= rawArgs.length) break;

    // Skip keyword prefix like `tpause=` or `outfile=`
    const kwMatch = rawArgs.slice(i).match(/^[a-zA-Z_][a-zA-Z0-9_]*\s*=\s*/);
    if (kwMatch) {
      i += kwMatch[0].length;
    }

    const ch = rawArgs[i]!;
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let s = "";
      while (i < rawArgs.length && rawArgs[i] !== quote) {
        s += rawArgs[i];
        i++;
      }
      i++; // closing quote
      results.push(s);
    } else if (ch === "[") {
      i++;
      let listStr = "";
      while (i < rawArgs.length && rawArgs[i] !== "]") {
        listStr += rawArgs[i];
        i++;
      }
      i++; // closing bracket
      if (listStr.trim().length === 0) {
        results.push([]);
      } else {
        const nums = listStr.split(",").map((x) => {
          const t = x.trim();
          if (t === "_i" || t === "_f" || t === "None" || t === "") return Number.NaN;
          return Number(t);
        });
        results.push(nums);
      }
    } else {
      let tok = "";
      while (i < rawArgs.length && rawArgs[i] !== ",") {
        tok += rawArgs[i];
        i++;
      }
      const trimmed = tok.trim();
      if (trimmed === "_i" || trimmed === "_f" || trimmed === "_s" || trimmed === "None") {
        results.push(undefined);
      } else {
        const num = Number(trimmed);
        if (!Number.isNaN(num) && trimmed.length > 0) {
          results.push(num);
        } else if (trimmed.length > 0) {
          results.push(trimmed);
        }
      }
    }
  }
  return results;
}

export interface PyodideRuntimeLike {
  globals: { set: (name: string, value: unknown) => void };
  runPythonAsync: (code: string) => Promise<unknown>;
}

/**
 * Executes a Python `psspy` automation script inside a Pyodide WASM CPython runtime
 * when supplied, or falls back seamlessly to `executePythonPsspyScript`.
 */
export async function executePyodidePsspyAsync(
  scriptText: string,
  files?: Record<string, string | Uint8Array>,
  pyodide?: PyodideRuntimeLike,
): Promise<PsspySession> {
  if (!pyodide) {
    return executePythonPsspyScript(scriptText, files);
  }
  const session = new PsspySession(files);
  pyodide.globals.set("__ms_psspy_session", session);
  await pyodide.runPythonAsync(generatePyodidePsspyBridgeCode("__ms_psspy_session"));
  await pyodide.runPythonAsync(scriptText);
  return session;
}
