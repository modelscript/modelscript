// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pscad — Automated PSCAD/EMTDC `.psout` & COMTRADE Numerical Parity Suite
 *
 * Provides rigorous waveform-level numerical verification of ModelScript's Dommel
 * companion-circuit EMT solver (`EmtSolver`) and CSMF control evaluator (`CsmfControlEvaluator`)
 * against:
 * 1. Closed-form analytical EMTDC solutions (RLC step, SLG/3PH faults, Bergeron traveling waves,
 *    Yg-D tap transformers, 6-pulse LCC thyristor rectifiers, CSMF control loops).
 * 2. Lossless `.psout` (`REAL64`) and IEEE C37.111 COMTRADE (`FLOAT32` / `.cff`) round-trip encoding,
 *    including real PSCAD V5 `Cigre.psout` fixture decoding parity.
 * 3. External PSCAD V5 reference plug-in directory (`externalRefDir` / `PSCAD_PARITY_REF_DIR`)
 *    pairing `.pscx` projects with `.psout`, `.cfg`+`.dat`, or `.cff` reference traces.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { readComtrade, readComtradeCff } from "../comtrade/comtrade-reader.js";
import { emtResultToComtrade, writeComtradeBinary, writeComtradeCff } from "../comtrade/comtrade-writer.js";
import { extractEmtNetlist } from "../netlist/emt-netlist.js";
import { parsePscx } from "../parser/pscx-parser.js";
import { readPscadPsout } from "../psout/psout-reader.js";
import { writePscadPsout } from "../psout/psout-writer.js";
import { CsmfControlEvaluator } from "../solver/csmf-evaluator.js";
import { EmtSolver, type EmtNetlistInput, type EmtSolverResult } from "../solver/emt-solver.js";
import type { EmtControlBlock } from "../types.js";

export type ParityNormalizationMode = "peak-to-peak" | "rms" | "peak";

export type ParityCaseCategory =
  "analytical" | "psout_roundtrip" | "comtrade_roundtrip" | "psout_fixture" | "external_ref";

export interface ParityChannelSpec {
  channelName: string;
  unit?: string | undefined;
  /** Maximum allowed NRMSE in percent (default: 1.0%). */
  nrmseMaxPct?: number | undefined;
  /** Maximum allowed Theil Inequality Coefficient in [0, 1] (default: 0.01). */
  ticMax?: number | undefined;
  /** Optional maximum allowed absolute samplewise error. */
  maxAbsErrorMax?: number | undefined;
  /** Optional maximum allowed peak relative error in percent. */
  peakRelErrorMaxPct?: number | undefined;
  /** Denominator mode used to normalize RMSE (default: "peak-to-peak"). */
  normalizationMode?: ParityNormalizationMode | undefined;
  /** Optional inclusive sample index start for window evaluation. */
  startIndex?: number | undefined;
  /** Optional exclusive sample index end for window evaluation. */
  endIndex?: number | undefined;
}

export interface ParityMetricResult {
  channelName: string;
  unit?: string | undefined;
  sampleCount: number;
  rmse: number;
  nrmsePct: number;
  maxAbsError: number;
  theilTic: number;
  peakRelErrorPct: number;
  simPeak: number;
  refPeak: number;
  passed: boolean;
  failureReason?: string | undefined;
}

export interface ParityCaseExecutionOutput {
  simulated: Map<string, Float64Array | number[]>;
  reference: Map<string, Float64Array | number[]>;
  notes?: string | undefined;
}

export interface ParityCase {
  id: string;
  title: string;
  category: ParityCaseCategory;
  description?: string | undefined;
  channels: ParityChannelSpec[];
  run: (ctx: { timeStepSec: number }) => ParityCaseExecutionOutput;
}

export interface ParityCaseResult {
  caseId: string;
  title: string;
  category: ParityCaseCategory;
  passed: boolean;
  channels: ParityMetricResult[];
  durationMs: number;
  notes?: string | undefined;
  error?: string | undefined;
}

export interface ParitySuiteReport {
  totalCases: number;
  passedCases: number;
  failedCases: number;
  allPassed: boolean;
  totalChannels: number;
  passedChannels: number;
  maxNrmsePct: number;
  maxTheilTic: number;
  totalDurationMs: number;
  externalRefCasesLoaded: number;
  cases: ParityCaseResult[];
}

export interface PscadParitySuiteOptions {
  /** Custom cases to run instead of the default canonical suite. */
  cases?: ParityCase[] | undefined;
  /** Directory containing paired `.pscx` and `.psout` / `.cfg`+`.dat` / `.cff` reference files. */
  externalRefDir?: string | undefined;
  /** Override nominal companion time step in seconds (default: 25e-6). */
  timeStepSec?: number | undefined;
  /** Explicit path to `Cigre.psout` fixture (auto-detected if omitted). */
  cigrePsoutPath?: string | undefined;
}

/**
 * Computes rigorous waveform parity metrics (`rmse`, `nrmsePct`, `maxAbsError`, `theilTic`, `peakRelErrorPct`)
 * between a simulated waveform and a reference waveform over `[startIndex, endIndex)`.
 */
export function computeWaveformParityMetrics(
  simulated: Float64Array | number[],
  reference: Float64Array | number[],
  spec: ParityChannelSpec,
): ParityMetricResult {
  const totalLen = Math.min(simulated.length, reference.length);
  const start = Math.max(0, Math.min(totalLen, spec.startIndex ?? 0));
  const end = Math.max(start, Math.min(totalLen, spec.endIndex ?? totalLen));
  const n = end - start;

  if (n <= 0) {
    return {
      channelName: spec.channelName,
      unit: spec.unit,
      sampleCount: 0,
      rmse: Number.POSITIVE_INFINITY,
      nrmsePct: 100.0,
      maxAbsError: Number.POSITIVE_INFINITY,
      theilTic: 1.0,
      peakRelErrorPct: 100.0,
      simPeak: 0.0,
      refPeak: 0.0,
      passed: false,
      failureReason: `No overlapping samples for channel '${spec.channelName}' (sim=${simulated.length}, ref=${reference.length}).`,
    };
  }

  let sumSqErr = 0.0;
  let sumSimSq = 0.0;
  let sumRefSq = 0.0;
  let maxAbsError = 0.0;
  let simPeak = 0.0;
  let refPeak = 0.0;
  let refMin = Number.POSITIVE_INFINITY;
  let refMax = Number.NEGATIVE_INFINITY;

  for (let i = start; i < end; i++) {
    const s = simulated[i]!;
    const r = reference[i]!;
    if (!Number.isFinite(s) || !Number.isFinite(r)) {
      return {
        channelName: spec.channelName,
        unit: spec.unit,
        sampleCount: n,
        rmse: Number.POSITIVE_INFINITY,
        nrmsePct: Number.POSITIVE_INFINITY,
        maxAbsError: Number.POSITIVE_INFINITY,
        theilTic: 1.0,
        peakRelErrorPct: Number.POSITIVE_INFINITY,
        simPeak: Number.NaN,
        refPeak: Number.NaN,
        passed: false,
        failureReason: `Non-finite sample detected at index ${i} (sim=${s}, ref=${r}).`,
      };
    }
    const err = Math.abs(s - r);
    if (err > maxAbsError) maxAbsError = err;
    sumSqErr += err * err;
    sumSimSq += s * s;
    sumRefSq += r * r;
    const absS = Math.abs(s);
    const absR = Math.abs(r);
    if (absS > simPeak) simPeak = absS;
    if (absR > refPeak) refPeak = absR;
    if (r < refMin) refMin = r;
    if (r > refMax) refMax = r;
  }

  const rmse = Math.sqrt(sumSqErr / n);
  const simRms = Math.sqrt(sumSimSq / n);
  const refRms = Math.sqrt(sumRefSq / n);
  const refPtp = refMax - refMin;

  let normDenom: number;
  if (spec.normalizationMode === "rms") {
    normDenom = refRms > 1e-12 ? refRms : 1.0;
  } else if (spec.normalizationMode === "peak") {
    normDenom = refPeak > 1e-12 ? refPeak : 1.0;
  } else {
    normDenom = refPtp > 1e-12 ? refPtp : refPeak > 1e-12 ? refPeak : 1.0;
  }

  const nrmsePct = (rmse / normDenom) * 100.0;
  const ticDenom = simRms + refRms;
  const theilTic = ticDenom > 1e-12 ? rmse / ticDenom : maxAbsError <= 1e-12 ? 0.0 : 1.0;
  const peakRelErrorPct =
    refPeak > 1e-12 ? (Math.abs(simPeak - refPeak) / refPeak) * 100.0 : simPeak <= 1e-9 ? 0.0 : 100.0;

  const nrmseLimit = spec.nrmseMaxPct ?? 1.0;
  const ticLimit = spec.ticMax ?? 0.01;
  const failures: string[] = [];

  if (nrmsePct > nrmseLimit) {
    failures.push(`nrmsePct=${nrmsePct.toFixed(6)}% > ${nrmseLimit}%`);
  }
  if (theilTic > ticLimit) {
    failures.push(`theilTic=${theilTic.toFixed(6)} > ${ticLimit}`);
  }
  if (spec.maxAbsErrorMax !== undefined && maxAbsError > spec.maxAbsErrorMax) {
    failures.push(`maxAbsError=${maxAbsError.toExponential(3)} > ${spec.maxAbsErrorMax.toExponential(3)}`);
  }
  if (spec.peakRelErrorMaxPct !== undefined && peakRelErrorPct > spec.peakRelErrorMaxPct) {
    failures.push(`peakRelErrorPct=${peakRelErrorPct.toFixed(4)}% > ${spec.peakRelErrorMaxPct}%`);
  }

  return {
    channelName: spec.channelName,
    unit: spec.unit,
    sampleCount: n,
    rmse,
    nrmsePct,
    maxAbsError,
    theilTic,
    peakRelErrorPct,
    simPeak,
    refPeak,
    passed: failures.length === 0,
    failureReason: failures.length > 0 ? failures.join("; ") : undefined,
  };
}

function resolveDefaultCigrePsoutPath(): string | undefined {
  const candidates = [
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../tests/fixtures/Cigre.psout"),
    path.resolve(process.cwd(), "languages/pscad/tests/fixtures/Cigre.psout"),
    path.resolve(process.cwd(), "tests/fixtures/Cigre.psout"),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

/**
 * Case 1: RLC Step & Energization (underdamped zeta=0.2 and overdamped zeta=2.5).
 */
function createRlcStepParityCase(): ParityCase {
  return {
    id: "rlc-step-energization",
    title: "RLC Step & Energization (Underdamped & Overdamped Analytical Parity)",
    category: "analytical",
    description: "Compares EmtSolver DC step response of series RLC networks against closed-form v_C(t) and i(t).",
    channels: [
      { channelName: "V_Cap_Underdamped", unit: "V", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
      { channelName: "I_RL_Underdamped", unit: "A", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
      { channelName: "V_Cap_Overdamped", unit: "V", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
      { channelName: "I_RL_Overdamped", unit: "A", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
    ],
    run: ({ timeStepSec }) => {
      const dt = Math.min(timeStepSec, 25e-6);
      const durationSec = 0.03;
      const vStep = 1000.0; // 1.0 kV DC
      const lHenry = 0.01;
      const cFarad = 100e-6;

      const runRlc = (rOhm: number) => {
        const netlist: EmtNetlistInput = {
          nominalFrequencyHz: 60.0,
          buses: [
            { id: "Src", baseKv: 1.0 },
            { id: "CapBus", baseKv: 1.0 },
          ],
          sources: [
            {
              id: "DC_Src",
              bus: "Src",
              vPeakKv: 1.0,
              frequencyHz: 0,
              dc: true,
              rSourceOhm: 1e-6,
              rSourceSpecified: true,
            } as never,
          ],
          branches: [
            { id: "RL_Series", fromBus: "Src", toBus: "CapBus", rOhm, lHenry, cFarad: 0 },
            { id: "C_Shunt", fromBus: "CapBus", toBus: "GND", rOhm: 0, lHenry: 0, cFarad },
          ],
        };
        return new EmtSolver(netlist, { timeStepSec: dt, durationSec, enableCda: true }).solve();
      };

      // 1a. Underdamped: R = 4 Ohm -> alpha = 200, omega0 = 1000, zeta = 0.2
      const rUnder = 4.0;
      const resUnder = runRlc(rUnder);
      const tUnder = resUnder.time;
      const nUnder = tUnder.length;
      const vRefUnder = new Float64Array(nUnder);
      const iRefUnder = new Float64Array(nUnder);
      const alphaU = rUnder / (2.0 * lHenry);
      const omega0Sq = 1.0 / (lHenry * cFarad);
      const omegaD = Math.sqrt(omega0Sq - alphaU * alphaU);
      for (let k = 0; k < nUnder; k++) {
        const t = tUnder[k]!;
        const exp = Math.exp(-alphaU * t);
        vRefUnder[k] = vStep * (1.0 - exp * (Math.cos(omegaD * t) + (alphaU / omegaD) * Math.sin(omegaD * t)));
        iRefUnder[k] = (vStep / (omegaD * lHenry)) * exp * Math.sin(omegaD * t);
      }

      // 1b. Overdamped: R = 50 Ohm -> alpha = 2500, omega0 = 1000, zeta = 2.5
      const rOver = 50.0;
      const resOver = runRlc(rOver);
      const tOver = resOver.time;
      const nOver = tOver.length;
      const vRefOver = new Float64Array(nOver);
      const iRefOver = new Float64Array(nOver);
      const alphaO = rOver / (2.0 * lHenry);
      const gamma = Math.sqrt(alphaO * alphaO - omega0Sq);
      const s1 = -alphaO + gamma;
      const s2 = -alphaO - gamma;
      for (let k = 0; k < nOver; k++) {
        const t = tOver[k]!;
        const e1 = Math.exp(s1 * t);
        const e2 = Math.exp(s2 * t);
        vRefOver[k] = vStep * (1.0 + (s2 * e1 - s1 * e2) / (s1 - s2));
        iRefOver[k] = (vStep / (lHenry * (s1 - s2))) * (e1 - e2);
      }

      return {
        simulated: new Map([
          ["V_Cap_Underdamped", resUnder.vA.get("CapBus")!],
          ["I_RL_Underdamped", resUnder.iA.get("RL_Series")!],
          ["V_Cap_Overdamped", resOver.vA.get("CapBus")!],
          ["I_RL_Overdamped", resOver.iA.get("RL_Series")!],
        ]),
        reference: new Map([
          ["V_Cap_Underdamped", vRefUnder],
          ["I_RL_Underdamped", iRefUnder],
          ["V_Cap_Overdamped", vRefOver],
          ["I_RL_Overdamped", iRefOver],
        ]),
        notes: `Underdamped zeta=0.2 (R=${rUnder} Ohm) & Overdamped zeta=2.5 (R=${rOver} Ohm) at dt=${(dt * 1e6).toFixed(1)} us`,
      };
    },
  };
}

/**
 * Case 2: 3-Phase SLG & 3PH Bolted Fault (steady-state magnitude/phase + L/R DC offset decay).
 */
function createFaultParityCase(): ParityCase {
  return {
    id: "slg-and-3ph-bolted-fault",
    title: "3-Phase SLG & 3PH Bolted Fault (AC Steady-State + L/R DC Offset Decay)",
    category: "analytical",
    description:
      "Verifies EmtSolver SLG and 3PH bolted fault currents against exact closed-form sinusoidal + exponential L/R DC offset solutions.",
    channels: [
      { channelName: "I_SLG_PhaseA", unit: "A", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.5 },
      { channelName: "I_SLG_HealthyPhaseB", unit: "A", nrmseMaxPct: 1.0, ticMax: 0.01, maxAbsErrorMax: 5.0 },
      { channelName: "I_3PH_PhaseA", unit: "A", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.5 },
      { channelName: "I_3PH_PhaseB", unit: "A", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.5 },
      { channelName: "I_3PH_PhaseC", unit: "A", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.5 },
    ],
    run: ({ timeStepSec }) => {
      const dt = Math.min(timeStepSec, 25e-6);
      const fHz = 60.0;
      const omega = 2 * Math.PI * fHz;
      const durationSec = 0.06;
      const vBaseKv = 230.0;
      const ePeak = (vBaseKv * 1e3 * Math.SQRT2) / Math.sqrt(3.0);
      const rSrc = 1e-4;
      const rLine = 1.0;
      const lLine = 0.04;
      const rFault = 0.05;
      const rLoad = 1e6;
      const tFault = 1.0 / fHz; // Voltage zero crossing on Phase A -> maximum DC offset

      const mkFaultNet = (faultType: "SLG" | "3PH"): EmtNetlistInput => ({
        nominalFrequencyHz: fHz,
        buses: [
          { id: "SrcBus", baseKv: vBaseKv },
          { id: "FltBus", baseKv: vBaseKv },
        ],
        sources: [
          {
            id: "GridSrc",
            bus: "SrcBus",
            voltageKv: vBaseKv,
            frequencyHz: fHz,
            phaseDeg: 0,
            rSourceOhm: rSrc,
            rSourceSpecified: true,
            lSourceH: 0,
          } as never,
        ],
        branches: [
          { id: "Line", fromBus: "SrcBus", toBus: "FltBus", rOhm: rLine, lHenry: lLine, cFarad: 0 },
          { id: "HighZLoad", fromBus: "FltBus", toBus: "GND", rOhm: rLoad, lHenry: 0, cFarad: 0 },
        ],
        faults: [
          {
            id: "Fault1",
            bus: "FltBus",
            faultType,
            startSec: tFault,
            endSec: durationSec + 0.05,
            rFaultOhm: rFault,
          },
        ],
      });

      const resSlg = new EmtSolver(mkFaultNet("SLG"), {
        timeStepSec: dt,
        durationSec,
        initializeFromLoadFlow: true,
        enableCda: true,
      }).solve();

      const res3Ph = new EmtSolver(mkFaultNet("3PH"), {
        timeStepSec: dt,
        durationSec,
        initializeFromLoadFlow: true,
        enableCda: true,
      }).solve();

      const rPre = rSrc + rLine + rLoad;
      const zPre = Math.hypot(rPre, omega * lLine);
      const thetaPre = Math.atan2(omega * lLine, rPre);

      const rTotFault = rSrc + rLine + (rFault * rLoad) / (rFault + rLoad);
      const zFault = Math.hypot(rTotFault, omega * lLine);
      const thetaFault = Math.atan2(omega * lLine, rTotFault);
      const tauDc = lLine / rTotFault;

      const buildPhaseFaultRef = (timeArr: Float64Array, phaseOffsetRad: number, isFaulted: boolean): Float64Array => {
        const out = new Float64Array(timeArr.length);
        const iPreAtTf = (ePeak / zPre) * Math.sin(omega * tFault + phaseOffsetRad - thetaPre);
        const iSsAtTf = (ePeak / zFault) * Math.sin(omega * tFault + phaseOffsetRad - thetaFault);
        const dcInit = iPreAtTf - iSsAtTf;
        for (let k = 0; k < timeArr.length; k++) {
          const t = timeArr[k]!;
          if (!isFaulted || t < tFault) {
            out[k] = (ePeak / zPre) * Math.sin(omega * t + phaseOffsetRad - thetaPre);
          } else {
            const iSs = (ePeak / zFault) * Math.sin(omega * t + phaseOffsetRad - thetaFault);
            out[k] = iSs + dcInit * Math.exp(-(t - tFault) / tauDc);
          }
        }
        return out;
      };

      return {
        simulated: new Map([
          ["I_SLG_PhaseA", resSlg.iA.get("Line")!],
          ["I_SLG_HealthyPhaseB", resSlg.iB.get("Line")!],
          ["I_3PH_PhaseA", res3Ph.iA.get("Line")!],
          ["I_3PH_PhaseB", res3Ph.iB.get("Line")!],
          ["I_3PH_PhaseC", res3Ph.iC.get("Line")!],
        ]),
        reference: new Map([
          ["I_SLG_PhaseA", buildPhaseFaultRef(resSlg.time, 0, true)],
          ["I_SLG_HealthyPhaseB", buildPhaseFaultRef(resSlg.time, -(2 * Math.PI) / 3, false)],
          ["I_3PH_PhaseA", buildPhaseFaultRef(res3Ph.time, 0, true)],
          ["I_3PH_PhaseB", buildPhaseFaultRef(res3Ph.time, -(2 * Math.PI) / 3, true)],
          ["I_3PH_PhaseC", buildPhaseFaultRef(res3Ph.time, +(2 * Math.PI) / 3, true)],
        ]),
        notes: `L/R DC offset tau=${(tauDc * 1e3).toFixed(2)} ms, Z_fault=${zFault.toFixed(2)} Ohm`,
      };
    },
  };
}

/**
 * Case 3: Bergeron Traveling-Wave Line Energization (open-end reflection & 2*Vs voltage doubling at tau).
 */
function createBergeronTravelingWaveParityCase(): ParityCase {
  return {
    id: "bergeron-traveling-wave-energization",
    title: "Bergeron Traveling-Wave Line Energization (Open-End Reflection & Voltage Doubling)",
    category: "analytical",
    description:
      "Compares EmtSolver Bergeron line energization against exact lattice bounce diagram with reflection doubling 2*Vs at tau=l*sqrt(L*C).",
    channels: [
      { channelName: "V_Recv_OpenEnd", unit: "V", nrmseMaxPct: 1.5, ticMax: 0.015, peakRelErrorMaxPct: 1.0 },
      { channelName: "I_Send_Bergeron", unit: "A", nrmseMaxPct: 2.0, ticMax: 0.02, peakRelErrorMaxPct: 1.0 },
    ],
    run: ({ timeStepSec }) => {
      // Choose tau = 600 us so standard steps (50 us, 25 us, 20 us, 10 us) divide tau cleanly
      const dt = Math.min(timeStepSec, 25e-6);
      const durationSec = 0.004;
      const lengthKm = 150.0;
      const lPerKm = 1.0e-3;
      const cPerKm = 16.0e-9; // sqrt(L'*C') = 4 us/km -> tau = 600 us, Zc = 250 Ohm
      const rPerKm = 1e-4;
      const vStep = 100e3; // 100 kV DC step
      const rSrc = 1e-4;

      const netlist: EmtNetlistInput = {
        nominalFrequencyHz: 60.0,
        buses: [
          { id: "SendBus", baseKv: 100.0 },
          { id: "RecvBus", baseKv: 100.0 },
        ],
        sources: [
          {
            id: "StepSrc",
            bus: "SendBus",
            vPeakKv: 100.0,
            frequencyHz: 0,
            dc: true,
            rSourceOhm: rSrc,
            rSourceSpecified: true,
          } as never,
        ],
        branches: [],
        transmissionLines: [
          {
            id: "BergLine",
            fromBus: "SendBus",
            toBus: "RecvBus",
            lengthKm,
            rPerKm,
            lPerKm,
            cPerKm,
            modelType: "bergeron",
          },
        ],
      };

      const res = new EmtSolver(netlist, {
        timeStepSec: dt,
        durationSec,
        enableCda: true,
      }).solve();

      const lTotal = lPerKm * lengthKm;
      const cTotal = cPerKm * lengthKm;
      const rTotal = rPerKm * lengthKm;
      const tau = Math.sqrt(lTotal * cTotal);
      const zChar = Math.sqrt(lTotal / cTotal);
      const rQuarter = 0.25 * rTotal;
      const zBerg = zChar + rQuarter;
      const hLoss = (zChar - rQuarter) / zBerg;

      // Lattice bounce coefficients (sending end: source R_s, receiving end: open circuit Gamma_R = +1)
      const gammaS = (rSrc - zBerg) / (rSrc + zBerg);
      const gammaR = 1.0;
      const vLaunch = vStep * (zBerg / (zBerg + rSrc));

      const tArr = res.time;
      const vRecvRef = new Float64Array(tArr.length);
      const iSendRef = new Float64Array(tArr.length);

      for (let k = 0; k < tArr.length; k++) {
        const t = tArr[k]!;
        let vR = 0.0;
        // Forward wave arrives at Recv at t = (2m + 1) * tau and reflects with +Gamma_R
        for (let m = 0; ; m++) {
          const tArriv = (2 * m + 1) * tau;
          if (t + 1e-12 < tArriv) break;
          vR += (1.0 + gammaR) * vLaunch * Math.pow(gammaS * gammaR, m) * Math.pow(hLoss, 2 * m + 1);
        }
        vRecvRef[k] = vR;

        // Sending end current: initial launch V_launch / Z_berg, then reflected arrivals at t = 2m * tau
        let iS = vLaunch / zBerg;
        for (let m = 1; ; m++) {
          const tArriv = 2 * m * tau;
          if (t + 1e-12 < tArriv) break;
          const vBack = vLaunch * Math.pow(gammaR, m) * Math.pow(gammaS, m - 1) * Math.pow(hLoss, 2 * m);
          // Current step on arrival at sending end: -(1 - Gamma_S) * V_back / Z_berg
          iS -= ((1.0 - gammaS) * vBack) / zBerg;
        }
        iSendRef[k] = iS;
      }

      return {
        simulated: new Map([
          ["V_Recv_OpenEnd", res.vA.get("RecvBus")!],
          ["I_Send_Bergeron", res.iA.get("BergLine")!],
        ]),
        reference: new Map([
          ["V_Recv_OpenEnd", vRecvRef],
          ["I_Send_Bergeron", iSendRef],
        ]),
        notes: `tau=${(tau * 1e6).toFixed(1)} us, Zc=${zChar.toFixed(1)} Ohm, open-end doubling V_peak=${(2 * vStep * 1e-3).toFixed(1)} kV`,
      };
    },
  };
}

/**
 * Case 4: Y-Delta / Tap-Ratio Transformer (off-nominal tapPu scaling & -30 deg Yd1 phase shift).
 */
function createYgDeltaTransformerParityCase(): ParityCase {
  return {
    id: "y-delta-tap-transformer",
    title: "Yg-D / Off-Nominal Tap Transformer (Turns Ratio & -30° Vector Group Parity)",
    category: "analytical",
    description:
      "Verifies EmtSolver Yg-D (Yd1) transformer off-nominal tapPu=1.05 scaling, -30° phase shift, and series leakage phasor drop.",
    channels: [
      { channelName: "V_HV_A", unit: "V", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
      { channelName: "V_LV_A", unit: "V", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
      { channelName: "V_LV_B", unit: "V", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
      { channelName: "V_LV_C", unit: "V", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
    ],
    run: ({ timeStepSec }) => {
      const dt = Math.min(timeStepSec, 50e-6);
      const fHz = 60.0;
      const omega = 2 * Math.PI * fHz;
      const primKv = 230.0;
      const secKv = 13.8;
      const tapPu = 1.05;
      const ratedMva = 100.0;
      const leakagePu = 0.08;
      const rSrc = 0.5;
      const rLoad = 20.0;

      const netlist: EmtNetlistInput = {
        nominalFrequencyHz: fHz,
        buses: [
          { id: "HV", baseKv: primKv },
          { id: "LV", baseKv: secKv },
        ],
        sources: [
          {
            id: "SRC_HV",
            bus: "HV",
            voltageKv: primKv,
            frequencyHz: fHz,
            rSourceOhm: rSrc,
            lSourceH: 0,
          },
        ],
        transformers: [
          {
            id: "XF_YD1",
            fromBus: "HV",
            toBus: "LV",
            mvaRating: ratedMva,
            primaryKv: primKv,
            secondaryKv: secKv,
            leakageReactancePu: leakagePu,
            windingConnection: "Yg-D",
            tapPu,
          },
        ],
        branches: [{ id: "LOAD_LV", fromBus: "LV", toBus: "GND", rOhm: rLoad, lHenry: 0, cFarad: 0 }],
      };

      const res = new EmtSolver(netlist, {
        timeStepSec: dt,
        durationSec: 0.05,
        initializeFromLoadFlow: true,
      }).solve();

      // Exact phasor solution referred to primary (matching emt-topology.ts & stamp3PhaseBranch Yd1 incidence)
      const baseZ = (primKv * primKv) / ratedMva;
      const rXf = 0.01 * baseZ;
      const xXf = Math.max(leakagePu * baseZ, 0.02);
      const aEff = (secKv / primKv) * tapPu;
      const rLoadRef = rLoad / (aEff * aEff);
      const zTotRe = rSrc + rXf + rLoadRef;
      const zTotIm = xXf;
      const zTotMag2 = zTotRe * zTotRe + zTotIm * zTotIm;

      // E_src = ePeak * angle(0) (since e(t) = ePeak * sin(wt))
      const ePeak = (primKv * 1e3 * Math.SQRT2) / Math.sqrt(3.0);
      // I_prim = E_src / Z_tot
      const iRe = (ePeak * zTotRe) / zTotMag2;
      const iIm = (-ePeak * zTotIm) / zTotMag2;
      // V_HV = E_src - rSrc * I_prim
      const vHvRe = ePeak - rSrc * iRe;
      const vHvIm = -rSrc * iIm;
      const vHvMag = Math.hypot(vHvRe, vHvIm);
      const vHvAng = Math.atan2(vHvIm, vHvRe);

      // V_LV_referred = I_prim * rLoadRef, then scaled by aEff and shifted -30 deg (-pi/6)
      const vLvMag = Math.hypot(iRe, iIm) * rLoadRef * aEff;
      const vLvAng = Math.atan2(iIm, iRe) - Math.PI / 6.0;

      const n = res.time.length;
      const refHvA = new Float64Array(n);
      const refLvA = new Float64Array(n);
      const refLvB = new Float64Array(n);
      const refLvC = new Float64Array(n);
      for (let k = 0; k < n; k++) {
        const wt = omega * res.time[k]!;
        refHvA[k] = vHvMag * Math.sin(wt + vHvAng);
        refLvA[k] = vLvMag * Math.sin(wt + vLvAng);
        refLvB[k] = vLvMag * Math.sin(wt + vLvAng - (2 * Math.PI) / 3);
        refLvC[k] = vLvMag * Math.sin(wt + vLvAng + (2 * Math.PI) / 3);
      }

      return {
        simulated: new Map([
          ["V_HV_A", res.vA.get("HV")!],
          ["V_LV_A", res.vA.get("LV")!],
          ["V_LV_B", res.vB.get("LV")!],
          ["V_LV_C", res.vC.get("LV")!],
        ]),
        reference: new Map([
          ["V_HV_A", refHvA],
          ["V_LV_A", refLvA],
          ["V_LV_B", refLvB],
          ["V_LV_C", refLvC],
        ]),
        notes: `Yd1 tapPu=${tapPu} (a_eff=${aEff.toFixed(5)}), V_LV_peak=${(vLvMag * 1e-3).toFixed(3)} kV, angle=${((vLvAng * 180) / Math.PI).toFixed(2)} deg`,
      };
    },
  };
}

/**
 * Case 5: 6-Pulse Thyristor Rectifier (Vdc = (3*sqrt(2)/pi)*V_LL*cos(alpha) - (3*Xc/pi)*Idc).
 */
function createSixPulseRectifierParityCase(): ParityCase {
  return {
    id: "six-pulse-lcc-rectifier",
    title: "6-Pulse Thyristor Rectifier (Steady-State Vdc & Commutation Drop Parity)",
    category: "analytical",
    description:
      "Compares EmtSolver 6-pulse LCC steady-state DC voltage Vdc against closed-form (3*sqrt(2)/pi)*V_LL*cos(alpha) with commutation overlap drop.",
    channels: [
      {
        channelName: "LCC1_Vdc",
        unit: "kV",
        nrmseMaxPct: 1.0,
        ticMax: 0.01,
        peakRelErrorMaxPct: 1.0,
        normalizationMode: "peak",
        startIndex: 200,
      },
      {
        channelName: "LCC1_Idc",
        unit: "A",
        nrmseMaxPct: 1.0,
        ticMax: 0.01,
        peakRelErrorMaxPct: 1.0,
        normalizationMode: "peak",
        startIndex: 200,
      },
    ],
    run: ({ timeStepSec }) => {
      const dt = Math.min(timeStepSec, 50e-6);
      const durationSec = 0.04;
      const ratedKvLL = 230.0;
      const ratedMva = 250.0;
      const alphaDeg = 20.0;
      const dcLoadOhm = 300.0;

      const netlist: EmtNetlistInput = {
        nominalFrequencyHz: 60.0,
        buses: [{ id: "AC_LCC", baseKv: ratedKvLL }],
        sources: [
          {
            id: "AC_Grid",
            bus: "AC_LCC",
            voltageKv: ratedKvLL,
            frequencyHz: 60.0,
            rSourceOhm: 0.01,
            lSourceH: 0.0,
          },
        ],
        branches: [],
        converterBridges: [
          {
            id: "LCC1",
            acBus: "AC_LCC",
            kind: "lcc_6pulse",
            ratedKvLL,
            ratedMva,
            vDcNominalKv: 290.0,
            firingAngleDeg: alphaDeg,
            dcLoadOhm,
          },
        ],
      };

      const res = new EmtSolver(netlist, { timeStepSec: dt, durationSec }).solve();
      const vDcSim = res.controlSignals?.get("LCC1_Vdc") ?? new Float64Array(res.time.length);
      const iDcSim = res.controlSignals?.get("LCC1_Idc") ?? new Float64Array(res.time.length);

      const alphaRad = (alphaDeg * Math.PI) / 180.0;
      const vAcVolts = ratedKvLL * 1e3;
      const zBase = (ratedKvLL * ratedKvLL) / ratedMva;
      const xCommOhm = 0.08 * zBase;
      const vNoLoadVolts = ((3.0 * Math.SQRT2) / Math.PI) * vAcVolts * Math.cos(alphaRad);
      const vDcSsVolts = vNoLoadVolts / (1.0 + (3.0 * xCommOhm) / (Math.PI * dcLoadOhm));
      const vDcSsKv = vDcSsVolts * 1e-3;
      const iDcSsAmp = vDcSsVolts / dcLoadOhm;

      const n = res.time.length;
      const vDcRef = new Float64Array(n);
      const iDcRef = new Float64Array(n);
      vDcRef.fill(vDcSsKv);
      iDcRef.fill(iDcSsAmp);

      return {
        simulated: new Map([
          ["LCC1_Vdc", vDcSim],
          ["LCC1_Idc", iDcSim],
        ]),
        reference: new Map([
          ["LCC1_Vdc", vDcRef],
          ["LCC1_Idc", iDcRef],
        ]),
        notes: `alpha=${alphaDeg} deg, Vdc_noload=${(vNoLoadVolts * 1e-3).toFixed(2)} kV, Vdc_ss=${vDcSsKv.toFixed(2)} kV, Idc_ss=${iDcSsAmp.toFixed(1)} A`,
      };
    },
  };
}

/**
 * Case 6: CSMF Closed-Loop Step Response (PI, Lag, Lead-Lag, Rate-Limiter).
 */
function createCsmfControlParityCase(): ParityCase {
  return {
    id: "csmf-closed-loop-step",
    title: "CSMF Control Loop Step Response (PI, Lag, Lead-Lag & Rate-Limiter Parity)",
    category: "analytical",
    description:
      "Compares CsmfControlEvaluator closed-loop PI+Lag, open-loop Lag, Lead-Lag, and Rate-Limiter trajectories against exact analytical Laplace step responses.",
    channels: [
      { channelName: "CSMF_ClosedLoop_PI_Lag", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
      { channelName: "CSMF_OpenLoop_Lag", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
      { channelName: "CSMF_LeadLag", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
      { channelName: "CSMF_RateLimiter", nrmseMaxPct: 1.0, ticMax: 0.01, peakRelErrorMaxPct: 1.0 },
    ],
    run: ({ timeStepSec }) => {
      const dt = Math.min(timeStepSec, 50e-6);
      const durationSec = 0.25;
      const nSteps = Math.max(10, Math.floor(durationSec / dt));
      const tStep = 0.01;

      const blocks: EmtControlBlock[] = [
        { id: "StepIn", kind: "tbreakn", inputs: [], params: { INIT: 0.0, TO1: tStep } },
        // Closed-loop PI + Lag: Kp=1.0, Ki=25.0, G=1.0, T=0.05 -> s^2 + 40s + 500 = (s+20)^2 + 10^2
        { id: "Err", kind: "sum", inputs: ["StepIn", "PlantClosed"], params: { s1: 1, s2: -1 } },
        { id: "PiCtrl", kind: "pi", inputs: ["Err"], params: { Kp: 1.0, Ki: 25.0 } },
        { id: "PlantClosed", kind: "lag", inputs: ["PiCtrl"], params: { G: 1.0, T: 0.05 } },
        // Open-loop Lag: G=2.0, T=0.02
        { id: "OpenLag", kind: "lag", inputs: ["StepIn"], params: { G: 2.0, T: 0.02 } },
        // Lead-Lag: G=1.0, T1=0.05, T2=0.01 -> 1 + 4 * exp(-(t - tStep) / 0.01)
        { id: "LeadLag", kind: "leadlag", inputs: ["StepIn"], params: { G: 1.0, T1: 0.05, T2: 0.01 } },
        // Rate-limiter: IR=20.0, DR=20.0 -> min(1.0, 20*(t - tStep))
        { id: "RateLim", kind: "ratelimit", inputs: ["StepIn"], params: { IR: 20.0, DR: 20.0 } },
      ];

      const ev = new CsmfControlEvaluator(blocks);
      const simClosed = new Float64Array(nSteps);
      const simLag = new Float64Array(nSteps);
      const simLeadLag = new Float64Array(nSteps);
      const simRate = new Float64Array(nSteps);

      const refClosed = new Float64Array(nSteps);
      const refLag = new Float64Array(nSteps);
      const refLeadLag = new Float64Array(nSteps);
      const refRate = new Float64Array(nSteps);

      for (let k = 0; k < nSteps; k++) {
        const vals = ev.step(dt);
        const t = (k + 1) * dt;
        simClosed[k] = vals.get("PlantClosed") ?? 0.0;
        simLag[k] = vals.get("OpenLag") ?? 0.0;
        simLeadLag[k] = vals.get("LeadLag") ?? 0.0;
        simRate[k] = vals.get("RateLim") ?? 0.0;

        if (t < tStep) {
          refClosed[k] = 0.0;
          refLag[k] = 0.0;
          refLeadLag[k] = 0.0;
          refRate[k] = 0.0;
        } else {
          const tauElapsed = t - tStep;
          refClosed[k] = 1.0 - Math.exp(-20.0 * tauElapsed) * Math.cos(10.0 * tauElapsed);
          refLag[k] = 2.0 * (1.0 - Math.exp(-tauElapsed / 0.02));
          refLeadLag[k] = 1.0 + (0.05 / 0.01 - 1.0) * Math.exp(-tauElapsed / 0.01);
          refRate[k] = Math.min(1.0, 20.0 * tauElapsed);
        }
      }

      return {
        simulated: new Map([
          ["CSMF_ClosedLoop_PI_Lag", simClosed],
          ["CSMF_OpenLoop_Lag", simLag],
          ["CSMF_LeadLag", simLeadLag],
          ["CSMF_RateLimiter", simRate],
        ]),
        reference: new Map([
          ["CSMF_ClosedLoop_PI_Lag", refClosed],
          ["CSMF_OpenLoop_Lag", refLag],
          ["CSMF_LeadLag", refLeadLag],
          ["CSMF_RateLimiter", refRate],
        ]),
        notes: `dt=${(dt * 1e6).toFixed(1)} us, step at t=${tStep} s across PI+Lag, Lag, Lead-Lag, Rate-Limiter`,
      };
    },
  };
}

/**
 * Case 7a: `.psout` Binary Round-Trip Parity (`EmtSolver` -> `writePscadPsout` -> `readPscadPsout`).
 */
function createPsoutRoundTripParityCase(): ParityCase {
  return {
    id: "psout-roundtrip",
    title: "PSCAD `.psout` Binary Round-Trip Parity (REAL64)",
    category: "psout_roundtrip",
    description:
      "Verifies < 1e-6 error across time, bus voltages, branch currents, and control signals after writePscadPsout -> readPscadPsout.",
    channels: [
      { channelName: "Time", unit: "s", nrmseMaxPct: 1e-6, ticMax: 1e-6, maxAbsErrorMax: 1e-6 },
      { channelName: "V_Send", unit: "V", nrmseMaxPct: 1e-6, ticMax: 1e-6, maxAbsErrorMax: 1e-6 },
      { channelName: "V_Recv", unit: "V", nrmseMaxPct: 1e-6, ticMax: 1e-6, maxAbsErrorMax: 1e-6 },
      { channelName: "I_Feeder", unit: "A", nrmseMaxPct: 1e-6, ticMax: 1e-6, maxAbsErrorMax: 1e-6 },
      { channelName: "Ctrl_Ramp", nrmseMaxPct: 1e-6, ticMax: 1e-6, maxAbsErrorMax: 1e-6 },
    ],
    run: ({ timeStepSec }) => {
      const dt = Math.min(timeStepSec, 50e-6);
      const netlist: EmtNetlistInput = {
        nominalFrequencyHz: 60.0,
        buses: [
          { id: "Send", baseKv: 13.8 },
          { id: "Recv", baseKv: 13.8 },
        ],
        sources: [{ id: "S1", bus: "Send", voltageKv: 13.8, frequencyHz: 60.0, rSourceOhm: 0.2, lSourceH: 0.002 }],
        branches: [
          { id: "Feeder", fromBus: "Send", toBus: "Recv", rOhm: 0.4, lHenry: 0.005, cFarad: 0 },
          { id: "Load", fromBus: "Recv", toBus: "GND", rOhm: 25.0, lHenry: 0.01, cFarad: 0 },
        ],
        controlBlocks: [{ id: "Ctrl_Ramp", kind: "upramp", inputs: [], params: { X1: 0, Y1: 0, Slope: 50.0 } }],
      };

      const orig = new EmtSolver(netlist, { timeStepSec: dt, durationSec: 0.04 }).solve();
      const psoutBytes = writePscadPsout(orig, { projectName: "RoundTripParity", pageSize: 1024, valueType: "real64" });
      const decoded = readPscadPsout(psoutBytes).toSimulationResult(0);

      return {
        simulated: new Map([
          ["Time", decoded.time],
          ["V_Send", decoded.busVoltages.get("Send") ?? new Float64Array(0)],
          ["V_Recv", decoded.busVoltages.get("Recv") ?? new Float64Array(0)],
          ["I_Feeder", decoded.branchCurrents?.get("Feeder") ?? new Float64Array(0)],
          ["Ctrl_Ramp", decoded.controlSignals?.get("Ctrl_Ramp") ?? new Float64Array(0)],
        ]),
        reference: new Map([
          ["Time", orig.time],
          ["V_Send", orig.busVoltages.get("Send")!],
          ["V_Recv", orig.busVoltages.get("Recv")!],
          ["I_Feeder", orig.branchCurrents.get("Feeder")!],
          ["Ctrl_Ramp", orig.controlSignals!.get("Ctrl_Ramp")!],
        ]),
        notes: `Encoded ${psoutBytes.byteLength} bytes (${Math.ceil(psoutBytes.byteLength / 1024)} pages)`,
      };
    },
  };
}

/**
 * Case 7b: IEEE C37.111 COMTRADE Round-Trip Parity (`emtResultToComtrade` -> `writeComtradeBinary("FLOAT32")` / `.cff` -> `readComtrade`).
 */
function createComtradeRoundTripParityCase(): ParityCase {
  return {
    id: "comtrade-roundtrip",
    title: "IEEE C37.111 COMTRADE Round-Trip Parity (`FLOAT32` & `.cff`)",
    category: "comtrade_roundtrip",
    description:
      "Verifies < 1e-6 round-trip error via emtResultToComtrade -> writeComtradeBinary(FLOAT32) -> readComtrade and < 0.01% ASCII .cff quantization.",
    channels: [
      { channelName: "V_Send_FLOAT32", unit: "V", nrmseMaxPct: 1e-4, ticMax: 1e-6, maxAbsErrorMax: 1e-6 },
      { channelName: "I_Line_FLOAT32", unit: "A", nrmseMaxPct: 1e-4, ticMax: 1e-6, maxAbsErrorMax: 1e-6 },
      { channelName: "V_Send_CFF_ASCII", unit: "V", nrmseMaxPct: 0.01, ticMax: 1e-4 },
      { channelName: "I_Line_CFF_ASCII", unit: "A", nrmseMaxPct: 0.01, ticMax: 1e-4 },
    ],
    run: ({ timeStepSec }) => {
      const dt = Math.min(timeStepSec, 50e-6);
      // Use 0.01 kV L-L (~8.16 V L-G peak) so IEEE-754 FLOAT32 round-trip has < 1e-6 absolute error as well as < 1e-6 relative error
      const netlist: EmtNetlistInput = {
        nominalFrequencyHz: 60.0,
        buses: [
          { id: "Send", baseKv: 0.01 },
          { id: "Recv", baseKv: 0.01 },
        ],
        sources: [{ id: "S1", bus: "Send", voltageKv: 0.01, frequencyHz: 60.0, rSourceOhm: 0.05, lSourceH: 0.001 }],
        branches: [
          { id: "Line", fromBus: "Send", toBus: "Recv", rOhm: 0.5, lHenry: 0.002, cFarad: 0 },
          { id: "Load", fromBus: "Recv", toBus: "GND", rOhm: 10.0, lHenry: 0, cFarad: 0 },
        ],
      };

      const orig = new EmtSolver(netlist, { timeStepSec: dt, durationSec: 0.04 }).solve();
      const record = emtResultToComtrade(orig, "ParityStation", "PAR01", 60.0);

      const binFlt32 = writeComtradeBinary(record, "FLOAT32");
      const parsedFlt32 = readComtrade(binFlt32.cfg, binFlt32.dat);

      const cffText = writeComtradeCff(record);
      const parsedCff = readComtradeCff(cffText);

      return {
        simulated: new Map([
          ["V_Send_FLOAT32", parsedFlt32.analogData.get("V_Send") ?? new Float64Array(0)],
          ["I_Line_FLOAT32", parsedFlt32.analogData.get("I_Line") ?? new Float64Array(0)],
          ["V_Send_CFF_ASCII", parsedCff.analogData.get("V_Send") ?? new Float64Array(0)],
          ["I_Line_CFF_ASCII", parsedCff.analogData.get("I_Line") ?? new Float64Array(0)],
        ]),
        reference: new Map([
          ["V_Send_FLOAT32", orig.busVoltages.get("Send")!],
          ["I_Line_FLOAT32", orig.branchCurrents.get("Line")!],
          ["V_Send_CFF_ASCII", orig.busVoltages.get("Send")!],
          ["I_Line_CFF_ASCII", orig.branchCurrents.get("Line")!],
        ]),
        notes: `FLOAT32=${binFlt32.dat.byteLength} B, CFF=${cffText.length} chars`,
      };
    },
  };
}

/**
 * Case 7c: Real PSCAD V5 `Cigre.psout` Fixture Decoding & Lossless Re-Serialization Parity.
 */
function createCigreFixtureParityCase(cigrePath: string): ParityCase {
  const bytes = fs.readFileSync(cigrePath);
  const doc = readPscadPsout(bytes);
  const sim = doc.toSimulationResult(0);
  const reEncoded = writePscadPsout(sim, { projectName: "CigreParityRoundTrip", pageSize: 1024, valueType: "real64" });
  const reDecoded = readPscadPsout(reEncoded).toSimulationResult(0);

  const channels: ParityChannelSpec[] = [
    { channelName: "Time", unit: "s", nrmseMaxPct: 1e-6, ticMax: 1e-6, maxAbsErrorMax: 1e-6 },
  ];
  const simulated = new Map<string, Float64Array>([["Time", reDecoded.time]]);
  const reference = new Map<string, Float64Array>([["Time", sim.time]]);

  for (const [k, arr] of sim.busVoltages) {
    const ch = `V_${k}`;
    channels.push({ channelName: ch, unit: "kV", nrmseMaxPct: 1e-6, ticMax: 1e-6, maxAbsErrorMax: 1e-6 });
    reference.set(ch, arr);
    simulated.set(ch, reDecoded.busVoltages.get(k) ?? new Float64Array(0));
  }
  for (const [k, arr] of sim.branchCurrents ?? []) {
    const ch = `I_${k}`;
    channels.push({ channelName: ch, unit: "kA", nrmseMaxPct: 1e-6, ticMax: 1e-6, maxAbsErrorMax: 1e-6 });
    reference.set(ch, arr);
    simulated.set(ch, reDecoded.branchCurrents?.get(k) ?? new Float64Array(0));
  }
  for (const [k, arr] of sim.controlSignals ?? []) {
    channels.push({ channelName: k, nrmseMaxPct: 1e-6, ticMax: 1e-6, maxAbsErrorMax: 1e-6 });
    reference.set(k, arr);
    simulated.set(k, reDecoded.controlSignals?.get(k) ?? new Float64Array(0));
  }

  return {
    id: "cigre-psout-fixture",
    title: "Real PSCAD V5 `Cigre.psout` Fixture Decoding & Re-Encoding Parity",
    category: "psout_fixture",
    description:
      "Decodes tests/fixtures/Cigre.psout via readPscadPsout and verifies lossless REAL64 round-trip parity across all channels.",
    channels,
    run: () => ({
      simulated,
      reference,
      notes: `Decoded ${doc.header.pageCount} pages, ${sim.time.length} samples, ${channels.length - 1} data traces from ${path.basename(cigrePath)}`,
    }),
  };
}

/**
 * Builds the canonical ModelScript PSCAD/EMTDC numerical parity benchmark battery.
 */
export function createDefaultParityCases(options?: {
  timeStepSec?: number | undefined;
  cigrePsoutPath?: string | undefined;
}): ParityCase[] {
  const cases: ParityCase[] = [
    createRlcStepParityCase(),
    createFaultParityCase(),
    createBergeronTravelingWaveParityCase(),
    createYgDeltaTransformerParityCase(),
    createSixPulseRectifierParityCase(),
    createCsmfControlParityCase(),
    createPsoutRoundTripParityCase(),
    createComtradeRoundTripParityCase(),
  ];

  const cigrePath = options?.cigrePsoutPath ?? resolveDefaultCigrePsoutPath();
  if (cigrePath && fs.existsSync(cigrePath)) {
    cases.push(createCigreFixtureParityCase(cigrePath));
  }

  return cases;
}

function buildSimulatedChannelLookup(
  sim: EmtSolverResult,
  pgbAliases?: Array<{ name: string; sourceSignal?: string | undefined; scale?: number | undefined }>,
): Map<string, Float64Array> {
  const out = new Map<string, Float64Array>();
  const register = (key: string, arr: Float64Array) => {
    if (!out.has(key)) out.set(key, arr);
  };

  for (const [bus, arr] of sim.busVoltages) {
    register(`V_${bus}`, arr);
    register(`V_${bus}_A`, arr);
    register(bus, arr);
    const ph = sim.busPhaseVoltages.get(bus);
    if (ph) {
      register(`V_${bus}_B`, ph.b);
      register(`V_${bus}_C`, ph.c);
      register(`${bus}_A`, ph.a);
      register(`${bus}_B`, ph.b);
      register(`${bus}_C`, ph.c);
    }
  }
  for (const [br, arr] of sim.branchCurrents) {
    register(`I_${br}`, arr);
    register(`I_${br}_A`, arr);
    register(br, arr);
    const ph = sim.branchPhaseCurrents.get(br);
    if (ph) {
      register(`I_${br}_B`, ph.b);
      register(`I_${br}_C`, ph.c);
      register(`${br}_A`, ph.a);
      register(`${br}_B`, ph.b);
      register(`${br}_C`, ph.c);
    }
  }
  for (const [sig, arr] of sim.controlSignals ?? []) {
    register(sig, arr);
  }
  for (const pgb of pgbAliases ?? []) {
    if (!pgb.name || out.has(pgb.name) || !pgb.sourceSignal) continue;
    const raw =
      out.get(pgb.sourceSignal) ??
      sim.controlSignals?.get(pgb.sourceSignal) ??
      sim.busVoltages.get(pgb.sourceSignal) ??
      sim.branchCurrents.get(pgb.sourceSignal);
    if (!raw) continue;
    const scale = pgb.scale !== undefined && Number.isFinite(pgb.scale) ? pgb.scale : 1.0;
    if (scale === 1.0) {
      register(pgb.name, raw);
    } else {
      const scaled = new Float64Array(raw.length);
      for (let i = 0; i < raw.length; i++) scaled[i] = raw[i]! * scale;
      register(pgb.name, scaled);
    }
  }
  return out;
}

function findMatchedSimulatedChannel(lookup: Map<string, Float64Array>, refName: string): Float64Array | undefined {
  const exact = lookup.get(refName);
  if (exact) return exact;
  const lower = refName.toLowerCase();
  for (const [k, v] of lookup) {
    if (k.toLowerCase() === lower) return v;
  }
  const stripped = refName.replace(/^[VI]_/i, "").toLowerCase();
  for (const [k, v] of lookup) {
    if (k.replace(/^[VI]_/i, "").toLowerCase() === stripped) return v;
  }
  return undefined;
}

function resampleToTargetGrid(refTime: Float64Array, refValues: Float64Array, targetTime: Float64Array): Float64Array {
  if (
    refTime.length === targetTime.length &&
    refTime.length > 0 &&
    Math.abs(refTime[0]! - targetTime[0]!) < 1e-12 &&
    Math.abs(refTime[refTime.length - 1]! - targetTime[targetTime.length - 1]!) < 1e-9
  ) {
    return refValues;
  }
  const out = new Float64Array(targetTime.length);
  if (refTime.length === 0 || refValues.length === 0) return out;
  let j = 0;
  for (let i = 0; i < targetTime.length; i++) {
    const t = targetTime[i]!;
    while (j + 1 < refTime.length && refTime[j + 1]! < t) j++;
    if (t <= refTime[0]!) {
      out[i] = refValues[0]!;
    } else if (j + 1 >= refTime.length) {
      out[i] = refValues[refValues.length - 1]!;
    } else {
      const t0 = refTime[j]!;
      const t1 = refTime[j + 1]!;
      const frac = t1 > t0 ? (t - t0) / (t1 - t0) : 0.0;
      out[i] = refValues[j]! + frac * (refValues[j + 1]! - refValues[j]!);
    }
  }
  return out;
}

function collectFilesRecursive(dirPath: string): string[] {
  const results: string[] = [];
  if (!fs.existsSync(dirPath)) return results;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFilesRecursive(full));
    } else if (entry.isFile()) {
      results.push(full);
    }
  }
  return results;
}

function loadReferenceSimulationData(
  pscxPath: string,
  allFiles: string[],
): Array<{
  format: string;
  refPath: string;
  refTime: Float64Array;
  traces: Map<string, { values: Float64Array; unit?: string | undefined }>;
}> {
  const dir = path.dirname(pscxPath);
  const stem = path.basename(pscxPath, path.extname(pscxPath)).toLowerCase();
  const siblings = allFiles.filter((f) => path.dirname(f) === dir);
  const findByExt = (ext: string) =>
    siblings.find(
      (f) => path.basename(f, path.extname(f)).toLowerCase() === stem && path.extname(f).toLowerCase() === ext,
    );

  const loaded: Array<{
    format: string;
    refPath: string;
    refTime: Float64Array;
    traces: Map<string, { values: Float64Array; unit?: string | undefined }>;
  }> = [];

  const psoutFile = findByExt(".psout");
  if (psoutFile) {
    const doc = readPscadPsout(fs.readFileSync(psoutFile));
    const sim = doc.toSimulationResult(0);
    const traces = new Map<string, { values: Float64Array; unit?: string | undefined }>();
    for (const [k, v] of sim.busVoltages) traces.set(`V_${k}`, { values: v, unit: "V" });
    for (const [k, v] of sim.branchCurrents ?? []) traces.set(`I_${k}`, { values: v, unit: "A" });
    for (const [k, v] of sim.controlSignals ?? []) traces.set(k, { values: v });
    loaded.push({ format: "psout", refPath: psoutFile, refTime: sim.time, traces });
  }

  const cffFile = findByExt(".cff");
  if (cffFile) {
    const rec = readComtradeCff(fs.readFileSync(cffFile, "utf8"));
    const traces = new Map<string, { values: Float64Array; unit?: string | undefined }>();
    for (const ch of rec.config.analogChannels) {
      const arr = rec.analogData.get(ch.name);
      if (arr) traces.set(ch.name, { values: arr, unit: ch.unit });
    }
    loaded.push({ format: "cff", refPath: cffFile, refTime: rec.timeSec, traces });
  }

  const cfgFile = findByExt(".cfg");
  const datFile = findByExt(".dat");
  if (cfgFile && datFile) {
    const cfgText = fs.readFileSync(cfgFile, "utf8");
    const isBinary = !/^\s*ASCII\s*$/im.test(cfgText);
    const datPayload = isBinary ? fs.readFileSync(datFile) : fs.readFileSync(datFile, "utf8");
    const rec = readComtrade(cfgText, datPayload);
    const traces = new Map<string, { values: Float64Array; unit?: string | undefined }>();
    for (const ch of rec.config.analogChannels) {
      const arr = rec.analogData.get(ch.name);
      if (arr) traces.set(ch.name, { values: arr, unit: ch.unit });
    }
    loaded.push({ format: "comtrade", refPath: cfgFile, refTime: rec.timeSec, traces });
  }

  return loaded;
}

/**
 * Scans `externalRefDir` for `.pscx` projects paired with `.psout`, `.cff`, or `.cfg`+`.dat`
 * reference waveforms and constructs `ParityCase` entries automatically.
 */
export function loadExternalReferenceParityCases(
  externalRefDir: string,
  options?: { timeStepSec?: number | undefined },
): ParityCase[] {
  if (!externalRefDir || !fs.existsSync(externalRefDir)) return [];
  const allFiles = collectFilesRecursive(externalRefDir);
  const pscxFiles = allFiles.filter((f) => path.extname(f).toLowerCase() === ".pscx").sort();
  const cases: ParityCase[] = [];

  for (const pscxFile of pscxFiles) {
    const refs = loadReferenceSimulationData(pscxFile, allFiles);
    if (refs.length === 0) continue;

    const project = parsePscx(fs.readFileSync(pscxFile, "utf8"));
    const netlist = extractEmtNetlist(project);
    const stem = path.basename(pscxFile, path.extname(pscxFile));

    for (const ref of refs) {
      const dtRef =
        ref.refTime.length > 1 && ref.refTime[1]! - ref.refTime[0]! > 1e-9
          ? ref.refTime[1]! - ref.refTime[0]!
          : (options?.timeStepSec ?? (project.settings.timeStepUs > 0 ? project.settings.timeStepUs * 1e-6 : 50e-6));
      const durationSec =
        ref.refTime.length > 0
          ? Math.max(dtRef * 2, ref.refTime[ref.refTime.length - 1]! + dtRef)
          : project.settings.durationSec || 0.05;

      const channelSpecs: ParityChannelSpec[] = [];
      for (const [chName, info] of ref.traces) {
        channelSpecs.push({
          channelName: chName,
          unit: info.unit,
          nrmseMaxPct: 2.0,
          ticMax: 0.02,
        });
      }

      cases.push({
        id: `ext-${stem}-${ref.format}`,
        title: `External Reference: ${stem} (${ref.format.toUpperCase()})`,
        category: "external_ref",
        description: `Pairs ${path.basename(pscxFile)} with ${path.basename(ref.refPath)}`,
        channels: channelSpecs,
        run: () => {
          const simResult = new EmtSolver(netlist, {
            timeStepSec: dtRef,
            durationSec,
            nominalFrequencyHz: project.settings.frequencyHz || netlist.nominalFrequencyHz || 60.0,
          }).solve();
          const lookup = buildSimulatedChannelLookup(simResult, netlist.pgbChannels);
          const simulated = new Map<string, Float64Array>();
          const reference = new Map<string, Float64Array>();
          let matchedCount = 0;

          for (const [chName, info] of ref.traces) {
            const simArr = findMatchedSimulatedChannel(lookup, chName);
            if (simArr) {
              matchedCount++;
              simulated.set(chName, simArr);
              reference.set(chName, resampleToTargetGrid(ref.refTime, info.values, simResult.time));
            } else {
              simulated.set(chName, new Float64Array(0));
              reference.set(chName, info.values);
            }
          }

          return {
            simulated,
            reference,
            notes: `Matched ${matchedCount}/${ref.traces.size} channels from ${path.basename(ref.refPath)} (dt=${(dtRef * 1e6).toFixed(1)} us)`,
          };
        },
      });
    }
  }

  return cases;
}

/**
 * Executes the PSCAD/EMTDC `.psout` & COMTRADE numerical parity suite and returns a full report.
 */
export function runPscadParitySuite(options?: PscadParitySuiteOptions): ParitySuiteReport {
  const suiteStart = performance.now();
  const timeStepSec = options?.timeStepSec ?? 25e-6;

  const baseCases = options?.cases
    ? [...options.cases]
    : createDefaultParityCases({ timeStepSec, cigrePsoutPath: options?.cigrePsoutPath });

  const resolvedExtDir = options?.externalRefDir ?? process.env["PSCAD_PARITY_REF_DIR"];
  const externalCases = resolvedExtDir ? loadExternalReferenceParityCases(resolvedExtDir, { timeStepSec }) : [];
  const allCases = [...baseCases, ...externalCases];

  const caseResults: ParityCaseResult[] = [];
  let passedCases = 0;
  let totalChannels = 0;
  let passedChannels = 0;
  let maxNrmsePct = 0.0;
  let maxTheilTic = 0.0;

  for (const parityCase of allCases) {
    const t0 = performance.now();
    try {
      const execOut = parityCase.run({ timeStepSec });
      const channelMetrics: ParityMetricResult[] = [];

      if (parityCase.channels.length === 0) {
        caseResults.push({
          caseId: parityCase.id,
          title: parityCase.title,
          category: parityCase.category,
          passed: false,
          channels: [],
          durationMs: performance.now() - t0,
          notes: execOut.notes,
          error: "ParityCase declared 0 channels to evaluate.",
        });
        continue;
      }

      for (const chSpec of parityCase.channels) {
        const simArr = execOut.simulated.get(chSpec.channelName) ?? [];
        const refArr = execOut.reference.get(chSpec.channelName) ?? [];
        const metric = computeWaveformParityMetrics(simArr, refArr, chSpec);
        channelMetrics.push(metric);
        totalChannels++;
        if (metric.passed) passedChannels++;
        if (Number.isFinite(metric.nrmsePct) && metric.nrmsePct > maxNrmsePct) maxNrmsePct = metric.nrmsePct;
        if (Number.isFinite(metric.theilTic) && metric.theilTic > maxTheilTic) maxTheilTic = metric.theilTic;
      }

      const casePassed = channelMetrics.length > 0 && channelMetrics.every((m) => m.passed);
      if (casePassed) passedCases++;

      caseResults.push({
        caseId: parityCase.id,
        title: parityCase.title,
        category: parityCase.category,
        passed: casePassed,
        channels: channelMetrics,
        durationMs: performance.now() - t0,
        notes: execOut.notes,
      });
    } catch (err) {
      caseResults.push({
        caseId: parityCase.id,
        title: parityCase.title,
        category: parityCase.category,
        passed: false,
        channels: [],
        durationMs: performance.now() - t0,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return {
    totalCases: caseResults.length,
    passedCases,
    failedCases: caseResults.length - passedCases,
    allPassed: caseResults.length > 0 && passedCases === caseResults.length,
    totalChannels,
    passedChannels,
    maxNrmsePct,
    maxTheilTic,
    totalDurationMs: performance.now() - suiteStart,
    externalRefCasesLoaded: externalCases.length,
    cases: caseResults,
  };
}
