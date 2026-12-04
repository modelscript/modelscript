// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Modelica Projection for PSS/E RAW/DYR Base Cases.
 *
 * Supports two Modelica targets:
 *  - `"analog"` (default): translates steady-state `.raw` components into `Modelica.Electrical.Analog` RLC circuits.
 *  - `"openipsl"`: translates `.raw` + `.dyr` + solved AC power flow into executable `OpenIPSL` v3.1.0 phasor
 *    time-domain transient stability models (`Bus`, `PwLine`, `TwoWindingTransformer`, `Load`, `GENROU`, `GENCLS`,
 *    `ESST4B`, `TGOV1`, `PwFault`), along with canonical `signalMap` and 1-based `traceMap` metadata for
 *    cross-engine parity verification.
 */

import { solvePowerFlow, type PowerFlowSolution } from "../solver/ac-powerflow.js";
import type { BusRecord, PsseCase, PsseDyrRecord } from "../types.js";

export interface PsseModelicaOptions {
  /** Model name for the generated Modelica model. */
  modelName?: string;
  /** Projection target library (defaults to `"analog"` for backwards compatibility). */
  target?: "analog" | "openipsl";
  /** System frequency override in Hz (defaults to case basfrq or 60.0). */
  systemFrequency?: number;
  /** Include branch shunt capacitance in the pi-model (defaults to true). */
  includeLineShunt?: boolean;
  /** OpenIPSL projection scope (`"full"` or `"plant"` SMIB equivalent). */
  scope?: "full" | "plant";
  /** Focus generator bus number when `scope === "plant"`. */
  focusBus?: number;
  /** Optional shared transient fault disturbance parameters for `"openipsl"`. */
  disturbance?: PsseOpenIpslDisturbance;
  /** Optional pre-solved AC power flow solution. */
  powerFlow?: PowerFlowSolution;
}

export interface PsseOpenIpslDisturbance {
  faultBus?: number | undefined;
  faultStartSec?: number | undefined;
  faultClearSec?: number | undefined;
  faultSusceptancePu?: number | undefined;
  faultR?: number | undefined;
  faultX?: number | undefined;
}

export interface PsseOpenIpslOptions {
  modelName?: string | undefined;
  scope?: "full" | "plant" | undefined;
  focusBus?: number | undefined;
  disturbance?: PsseOpenIpslDisturbance | undefined;
  powerFlow?: PowerFlowSolution | undefined;
}

export interface ProjectedSignalMap {
  /** Human-readable label shown in plots & parity table (e.g. "Bus 101 |V| (pu)"). */
  label: string;
  /** Variable name emitted by the native PSS/E simulator (e.g. "Vm_Bus101_pu"). */
  nativeSignal: string;
  /** Flattened variable name in the generated OpenIPSL DAE (e.g. "bus_101.v"). */
  modelicaSignal: string;
  unit?: string | undefined;
  /** Optional linear conversion applied to Modelica value: `modelica * scale + offset`. */
  scale?: number | undefined;
  offset?: number | undefined;
  /** Key into `traceMap` linking this signal to its declaration in the generated `.mo`. */
  traceKey?: string | undefined;
}

export interface PsseOpenIpslProjectionResult {
  filename: string;
  modelName: string;
  source: string;
  requiredLibraries: string[];
  signalMap: ProjectedSignalMap[];
  traceMap: Record<string, { startLine: number; endLine: number }>;
  faultBus: number;
  faultStartSec: number;
  faultClearSec: number;
  /** Effective PSS/E case used for the projection (full case or SMIB equivalent when `scope === "plant"`). */
  effectiveCase: PsseCase;
}

/**
 * Translates a PSS/E power flow case into native Modelica source code.
 */
function sanitizeModelicaId(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return fallback;
  return /^[0-9]/.test(cleaned) ? `_${cleaned}` : cleaned;
}

function sanitizeSuffix(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^a-zA-Z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned || fallback;
}

/**
 * Translates a PSS/E power flow case into native Modelica source code.
 */
export function psseToModelica(psseCase: PsseCase, options?: PsseModelicaOptions): string {
  if (options?.target === "openipsl") {
    return projectPsseToOpenIpsl(psseCase, {
      modelName: options.modelName,
      scope: options.scope,
      focusBus: options.focusBus,
      disturbance: options.disturbance,
      powerFlow: options.powerFlow,
    }).source;
  }
  const rawTitle = options?.modelName ?? (psseCase.title1 || "PowerGrid");
  const modelName = rawTitle.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^([0-9])/, "_$1");
  const freq = options?.systemFrequency ?? (psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 60.0);
  const omega = 2 * Math.PI * freq;
  const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0; // MVA
  const includeShunt = options?.includeLineShunt ?? true;

  const declarations: string[] = [];
  const equations: string[] = [];

  declarations.push(`  // Ground Reference`);
  declarations.push(`  Modelica.Electrical.Analog.Basic.Ground ground;`);

  // 1. Buses: represented via AC nodal voltage pins or specialized busbar components
  declarations.push(``);
  declarations.push(`  // --- Substation Busbars ---`);
  for (const bus of psseCase.buses.values()) {
    const baseKv = bus.baseKv > 0 ? bus.baseKv : 138.0;
    const cleanBusName = bus.name ? bus.name.replace(/[^a-zA-Z0-9_]/g, "_") : `BUS_${bus.i}`;
    declarations.push(`  // Bus ${bus.i}: ${bus.name.trim()} (${baseKv.toFixed(2)} kV, Type ${bus.ide})`);
    declarations.push(`  Modelica.Electrical.Analog.Interfaces.Pin bus_${bus.i} "Bus ${bus.i} [${cleanBusName}]";`);
  }

  // 2. Generators: modeled as AC sine voltage sources behind internal impedance zr + j*zx
  declarations.push(``);
  declarations.push(`  // --- Generation Sources ---`);
  let genIdx = 0;
  for (const gen of psseCase.generators) {
    if (gen.stat === 0) continue; // Out of service
    genIdx++;
    const bus = psseCase.buses.get(gen.i);
    const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
    const vNomVolts = (baseKv * 1000 * Math.SQRT2) / Math.sqrt(3); // Line-to-neutral peak amplitude for per-phase positive-sequence equivalent
    const vSetpoint = gen.vs > 0 ? gen.vs * vNomVolts : vNomVolts;
    const phaseRad = ((bus?.va ?? 0) * Math.PI) / 180;
    const mbase = gen.mbase > 0 ? gen.mbase : sbase;
    const zBaseGen = (baseKv * baseKv) / mbase;
    const rGenOhm = Math.max(1e-4, gen.zr * zBaseGen);
    const xGenOhm = Math.max(1e-4, (gen.zx > 0 ? gen.zx : 0.2) * zBaseGen);
    const lGenHenry = xGenOhm / omega;
    const genTag = sanitizeModelicaId(gen.id, String(genIdx));
    const genId = `gen_${gen.i}_${genTag}_${genIdx}`;

    declarations.push(`  // Generator at Bus ${gen.i} (Pg=${gen.pg.toFixed(1)} MW, Qg=${gen.qg.toFixed(1)} MVAr)`);
    declarations.push(
      `  Modelica.Electrical.Analog.Sources.SineVoltage ${genId}(V=${vSetpoint.toFixed(2)}, phase=${phaseRad.toFixed(4)}, f=${freq.toFixed(2)});`,
    );
    declarations.push(`  Modelica.Electrical.Analog.Basic.Resistor ${genId}_R(R=${rGenOhm.toFixed(5)});`);
    declarations.push(`  Modelica.Electrical.Analog.Basic.Inductor ${genId}_L(L=${lGenHenry.toFixed(6)});`);
    equations.push(`  connect(${genId}.p, ${genId}_R.p);`);
    equations.push(`  connect(${genId}_R.n, ${genId}_L.p);`);
    equations.push(`  connect(${genId}_L.n, bus_${gen.i});`);
    equations.push(`  connect(${genId}.n, ground.p);`);
  }

  // 3. Loads: modeled as parallel or series R-L equivalent impedances derived from (Pl, Ql)
  declarations.push(``);
  declarations.push(`  // --- Electrical Loads ---`);
  let loadIdx = 0;
  for (const load of psseCase.loads) {
    if (load.status === 0) continue; // Out of service
    loadIdx++;
    const bus = psseCase.buses.get(load.i);
    const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
    const vBaseVolts = baseKv * 1000;
    const loadId = `load_${load.i}_${sanitizeSuffix(load.id, String(loadIdx))}_${loadIdx}`;

    // Apparent power S = P + jQ in MVA
    const pMva = load.pl;
    const qMva = load.ql;
    const sMvaSq = pMva * pMva + qMva * qMva;

    if (sMvaSq > 1e-4) {
      // Equivalent resistance R = V^2 / P (phase-to-phase)
      const rOhm = pMva > 0.001 ? (baseKv * baseKv) / pMva : 1e6;
      declarations.push(`  // Load at Bus ${load.i} (Pl=${load.pl.toFixed(1)} MW, Ql=${load.ql.toFixed(1)} MVAr)`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.Resistor ${loadId}_R(R=${rOhm.toFixed(3)});`);
      equations.push(`  connect(${loadId}_R.p, bus_${load.i});`);
      equations.push(`  connect(${loadId}_R.n, ground.p);`);

      if (Math.abs(qMva) > 0.001) {
        if (qMva > 0) {
          // Inductive load L = V^2 / (omega * Q)
          const lHenry = (baseKv * baseKv) / (omega * qMva);
          declarations.push(`  Modelica.Electrical.Analog.Basic.Inductor ${loadId}_L(L=${lHenry.toFixed(5)});`);
          equations.push(`  connect(${loadId}_L.p, bus_${load.i});`);
          equations.push(`  connect(${loadId}_L.n, ground.p);`);
        } else {
          // Capacitive load C = |Q| / (omega * V^2)
          const cFarad = (Math.abs(qMva) * 1e6) / (omega * vBaseVolts * vBaseVolts);
          declarations.push(`  Modelica.Electrical.Analog.Basic.Capacitor ${loadId}_C(C=${cFarad.toExponential(5)});`);
          equations.push(`  connect(${loadId}_C.p, bus_${load.i});`);
          equations.push(`  connect(${loadId}_C.n, ground.p);`);
        }
      }
    }
  }

  // 3b. Fixed & Switched Shunts
  if (psseCase.fixedShunts.length > 0 || psseCase.switchedShunts.length > 0) {
    declarations.push(``);
    declarations.push(`  // --- Fixed & Switched Shunt Compensators ---`);
    let shuntIdx = 0;
    for (const sh of psseCase.fixedShunts) {
      if (sh.status === 0 || (Math.abs(sh.gl) < 1e-3 && Math.abs(sh.bl) < 1e-3)) continue;
      shuntIdx++;
      const bus = psseCase.buses.get(sh.i);
      const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
      const vBaseVolts = baseKv * 1000;
      const shId = `shunt_${sh.i}_${sanitizeModelicaId(sh.id, String(shuntIdx))}_${shuntIdx}`;
      if (sh.gl > 1e-3) {
        const rShOhm = (baseKv * baseKv) / sh.gl;
        declarations.push(`  Modelica.Electrical.Analog.Basic.Resistor ${shId}_G(R=${rShOhm.toFixed(4)});`);
        equations.push(`  connect(${shId}_G.p, bus_${sh.i});`);
        equations.push(`  connect(${shId}_G.n, ground.p);`);
      }
      if (sh.bl > 1e-3) {
        const cFarad = (sh.bl * 1e6) / (omega * vBaseVolts * vBaseVolts);
        declarations.push(`  Modelica.Electrical.Analog.Basic.Capacitor ${shId}_C(C=${cFarad.toExponential(5)});`);
        equations.push(`  connect(${shId}_C.p, bus_${sh.i});`);
        equations.push(`  connect(${shId}_C.n, ground.p);`);
      } else if (sh.bl < -1e-3) {
        const lHenry = (baseKv * baseKv) / (omega * Math.abs(sh.bl));
        declarations.push(`  Modelica.Electrical.Analog.Basic.Inductor ${shId}_L(L=${lHenry.toFixed(5)});`);
        equations.push(`  connect(${shId}_L.p, bus_${sh.i});`);
        equations.push(`  connect(${shId}_L.n, ground.p);`);
      }
    }
    for (const sw of psseCase.switchedShunts) {
      if (sw.stat === 0 || Math.abs(sw.binit) < 1e-3) continue;
      shuntIdx++;
      const bus = psseCase.buses.get(sw.i);
      const baseKv = bus && bus.baseKv > 0 ? bus.baseKv : 138.0;
      const vBaseVolts = baseKv * 1000;
      const swId = `swshunt_${sw.i}_${shuntIdx}`;
      if (sw.binit > 0) {
        const cFarad = (sw.binit * 1e6) / (omega * vBaseVolts * vBaseVolts);
        declarations.push(`  Modelica.Electrical.Analog.Basic.Capacitor ${swId}_C(C=${cFarad.toExponential(5)});`);
        equations.push(`  connect(${swId}_C.p, bus_${sw.i});`);
        equations.push(`  connect(${swId}_C.n, ground.p);`);
      } else {
        const lHenry = (baseKv * baseKv) / (omega * Math.abs(sw.binit));
        declarations.push(`  Modelica.Electrical.Analog.Basic.Inductor ${swId}_L(L=${lHenry.toFixed(5)});`);
        equations.push(`  connect(${swId}_L.p, bus_${sw.i});`);
        equations.push(`  connect(${swId}_L.n, ground.p);`);
      }
    }
  }

  // 4. Transmission Lines / Branches: Pi-model with series R + L and shunt C
  declarations.push(``);
  declarations.push(`  // --- Transmission Lines & Branches (Pi-Model) ---`);
  let branchIdx = 0;
  for (const br of psseCase.branches) {
    if (br.st === 0) continue; // Out of service
    branchIdx++;
    const toBusNum = Math.abs(br.j);
    const fromBus = psseCase.buses.get(br.i);
    const toBus = psseCase.buses.get(toBusNum);
    const baseKv = fromBus && fromBus.baseKv > 0 ? fromBus.baseKv : toBus && toBus.baseKv > 0 ? toBus.baseKv : 138.0;
    const zBase = (baseKv * baseKv) / sbase; // Base impedance in Ohms

    const rOhm = Math.max(1e-4, br.r * zBase);
    const xOhm = Math.max(1e-4, br.x * zBase);
    const lHenry = xOhm / omega;
    const lineId = `line_${br.i}_${toBusNum}_${sanitizeModelicaId(br.ckt, String(branchIdx))}_${branchIdx}`;

    declarations.push(
      `  // Branch ${br.i} -> ${toBusNum} Ckt '${br.ckt.trim()}' (R=${rOhm.toFixed(4)} Ohm, L=${(lHenry * 1000).toFixed(3)} mH)`,
    );
    declarations.push(`  Modelica.Electrical.Analog.Basic.Resistor ${lineId}_R(R=${rOhm.toFixed(4)});`);
    declarations.push(`  Modelica.Electrical.Analog.Basic.Inductor ${lineId}_L(L=${lHenry.toFixed(6)});`);

    // Connect series branch: bus_i -> R -> L -> bus_j
    equations.push(`  connect(bus_${br.i}, ${lineId}_R.p);`);
    equations.push(`  connect(${lineId}_R.n, ${lineId}_L.p);`);
    equations.push(`  connect(${lineId}_L.n, bus_${toBusNum});`);

    // Shunt line charging capacitance (B/2 at each end)
    if (includeShunt && br.b > 1e-6) {
      const bSiemens = br.b / zBase;
      const cFaradHalf = bSiemens / (2 * omega);
      if (cFaradHalf > 1e-12) {
        declarations.push(
          `  Modelica.Electrical.Analog.Basic.Capacitor ${lineId}_C1(C=${cFaradHalf.toExponential(5)});`,
        );
        declarations.push(
          `  Modelica.Electrical.Analog.Basic.Capacitor ${lineId}_C2(C=${cFaradHalf.toExponential(5)});`,
        );
        equations.push(`  connect(bus_${br.i}, ${lineId}_C1.p);`);
        equations.push(`  connect(${lineId}_C1.n, ground.p);`);
        equations.push(`  connect(bus_${toBusNum}, ${lineId}_C2.p);`);
        equations.push(`  connect(${lineId}_C2.n, ground.p);`);
      }
    }
  }

  // 5. Two-Winding & Three-Winding Transformers
  declarations.push(``);
  declarations.push(`  // --- Power Transformers ---`);
  let xfmrIdx = 0;
  for (const xfmr of psseCase.transformers) {
    if (xfmr.stat === 0) continue; // Out of service
    xfmrIdx++;
    const fromBus = psseCase.buses.get(xfmr.i);
    const toBus = psseCase.buses.get(xfmr.j);
    const baseKv1 = fromBus && fromBus.baseKv > 0 ? fromBus.baseKv : 138.0;
    const baseKv2 = toBus && toBus.baseKv > 0 ? toBus.baseKv : 138.0;
    const zBase1 = (baseKv1 * baseKv1) / sbase;
    const w1Tap = xfmr.windv1 > 0 ? xfmr.windv1 : 1.0;
    const w2Tap = xfmr.windv2 > 0 ? xfmr.windv2 : 1.0;
    const xfmrId = `xfmr_${xfmr.i}_${xfmr.j}_${sanitizeModelicaId(xfmr.ckt, String(xfmrIdx))}_${xfmrIdx}`;

    if (xfmr.k !== 0 && psseCase.buses.has(xfmr.k)) {
      // Three-winding transformer T-equivalent connected to internal star point
      const tertBus = psseCase.buses.get(xfmr.k);
      const baseKv3 = tertBus && tertBus.baseKv > 0 ? tertBus.baseKv : 13.8;
      const w3Tap = xfmr.windv3 && xfmr.windv3 > 0 ? xfmr.windv3 : 1.0;
      const r12 = xfmr.r12;
      const x12 = xfmr.x12;
      const r23 = xfmr.r23 ?? xfmr.r12;
      const x23 = xfmr.x23 ?? xfmr.x12;
      const r31 = xfmr.r31 ?? xfmr.r12;
      const x31 = xfmr.x31 ?? xfmr.x12;
      const r1Ohm = Math.max(1e-4, 0.5 * (r12 + r31 - r23) * zBase1);
      const x1Ohm = Math.max(1e-4, 0.5 * (x12 + x31 - x23) * zBase1);
      const r2Ohm = Math.max(1e-4, 0.5 * (r12 + r23 - r31) * zBase1);
      const x2Ohm = Math.max(1e-4, 0.5 * (x12 + x23 - x31) * zBase1);
      const r3Ohm = Math.max(1e-4, 0.5 * (r23 + r31 - r12) * zBase1);
      const x3Ohm = Math.max(1e-4, 0.5 * (x23 + x31 - x12) * zBase1);

      const n1 = w1Tap;
      const n2 = baseKv1 / baseKv2 / w2Tap;
      const n3 = baseKv1 / baseKv3 / w3Tap;

      declarations.push(`  // 3-Winding Transformer Star-Point T-Equivalent ${xfmr.i}-${xfmr.j}-${xfmr.k}`);
      declarations.push(`  Modelica.Electrical.Analog.Interfaces.Pin ${xfmrId}_star;`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.Resistor ${xfmrId}_R1(R=${r1Ohm.toFixed(4)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.Inductor ${xfmrId}_L1(L=${(x1Ohm / omega).toFixed(6)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.IdealTransformer ${xfmrId}_T1(n=${n1.toFixed(6)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.Resistor ${xfmrId}_R2(R=${r2Ohm.toFixed(4)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.Inductor ${xfmrId}_L2(L=${(x2Ohm / omega).toFixed(6)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.IdealTransformer ${xfmrId}_T2(n=${n2.toFixed(6)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.Resistor ${xfmrId}_R3(R=${r3Ohm.toFixed(4)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.Inductor ${xfmrId}_L3(L=${(x3Ohm / omega).toFixed(6)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.IdealTransformer ${xfmrId}_T3(n=${n3.toFixed(6)});`);

      equations.push(`  connect(bus_${xfmr.i}, ${xfmrId}_R1.p);`);
      equations.push(`  connect(${xfmrId}_R1.n, ${xfmrId}_L1.p);`);
      equations.push(`  connect(${xfmrId}_L1.n, ${xfmrId}_T1.p1);`);
      equations.push(`  connect(${xfmrId}_T1.n1, ground.p);`);
      equations.push(`  connect(${xfmrId}_T1.p2, ${xfmrId}_star);`);
      equations.push(`  connect(${xfmrId}_T1.n2, ground.p);`);

      equations.push(`  connect(${xfmrId}_star, ${xfmrId}_R2.p);`);
      equations.push(`  connect(${xfmrId}_R2.n, ${xfmrId}_L2.p);`);
      equations.push(`  connect(${xfmrId}_L2.n, ${xfmrId}_T2.p1);`);
      equations.push(`  connect(${xfmrId}_T2.n1, ground.p);`);
      equations.push(`  connect(${xfmrId}_T2.p2, bus_${xfmr.j});`);
      equations.push(`  connect(${xfmrId}_T2.n2, ground.p);`);

      equations.push(`  connect(${xfmrId}_star, ${xfmrId}_R3.p);`);
      equations.push(`  connect(${xfmrId}_R3.n, ${xfmrId}_L3.p);`);
      equations.push(`  connect(${xfmrId}_L3.n, ${xfmrId}_T3.p1);`);
      equations.push(`  connect(${xfmrId}_T3.n1, ground.p);`);
      equations.push(`  connect(${xfmrId}_T3.p2, bus_${xfmr.k});`);
      equations.push(`  connect(${xfmrId}_T3.n2, ground.p);`);
    } else {
      const rOhm = Math.max(1e-4, xfmr.r12 * zBase1);
      const xOhm = Math.max(1e-4, xfmr.x12 * zBase1);
      const lHenry = xOhm / omega;
      const turnsRatio = (baseKv1 / baseKv2) * (w1Tap / w2Tap);

      declarations.push(
        `  // Transformer ${xfmr.i} -> ${xfmr.j} (n=${turnsRatio.toFixed(4)}, Primary R=${rOhm.toFixed(4)} Ohm, X=${xOhm.toFixed(3)} Ohm)`,
      );
      declarations.push(`  Modelica.Electrical.Analog.Basic.Resistor ${xfmrId}_R(R=${rOhm.toFixed(4)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.Inductor ${xfmrId}_L(L=${lHenry.toFixed(6)});`);
      declarations.push(`  Modelica.Electrical.Analog.Basic.IdealTransformer ${xfmrId}_T(n=${turnsRatio.toFixed(6)});`);

      // Primary-side impedance connected cleanly to bus_i before IdealTransformer T -> bus_j
      equations.push(`  connect(bus_${xfmr.i}, ${xfmrId}_R.p);`);
      equations.push(`  connect(${xfmrId}_R.n, ${xfmrId}_L.p);`);
      equations.push(`  connect(${xfmrId}_L.n, ${xfmrId}_T.p1);`);
      equations.push(`  connect(${xfmrId}_T.n1, ground.p);`);
      equations.push(`  connect(${xfmrId}_T.p2, bus_${xfmr.j});`);
      equations.push(`  connect(${xfmrId}_T.n2, ground.p);`);
    }
  }

  // 6. Assemble Modelica model
  return `model ${modelName}
  "Modelica power transmission grid model projected from PSS/E RAW"

${declarations.join("\n")}

equation
${equations.join("\n")}

end ${modelName};
`;
}

function fmtNum(v: number, digits = 6): string {
  if (!Number.isFinite(v)) return "0.0";
  const rounded = Number(v.toFixed(digits));
  return Object.is(rounded, -0) ? "0.0" : String(rounded);
}

function fmtWatts(mw: number): string {
  const w = Number.isFinite(mw) ? mw * 1e6 : 0;
  if (Math.abs(w) < 1e-3) return "0.0";
  return Math.abs(w) >= 1e5 ? w.toExponential(6) : fmtNum(w, 3);
}

function dyrLookup(
  map: Map<string, PsseDyrRecord> | undefined,
  busNum: number,
  genId: string,
): PsseDyrRecord | undefined {
  if (!map) return undefined;
  const cleanId = genId.trim() || "1";
  return map.get(`${busNum}_${cleanId}`) ?? map.get(String(busNum));
}

function selectFaultBus(psseCase: PsseCase, pf: PowerFlowSolution, explicitBus?: number): number {
  if (explicitBus !== undefined && psseCase.buses.has(explicitBus)) {
    return explicitBus;
  }
  let bestLoad = -1;
  let bestBus: number | undefined;
  for (const bRes of pf.buses) {
    if (bRes.type === "PQ" && bRes.plMw > bestLoad) {
      bestLoad = bRes.plMw;
      bestBus = bRes.busNumber;
    }
  }
  if (bestBus !== undefined) return bestBus;
  const busKeys = Array.from(psseCase.buses.keys());
  return busKeys[Math.min(busKeys.length - 1, 1)] ?? busKeys[0] ?? 1;
}

/**
 * Extracts a self-consistent 2-bus Single-Machine-Infinite-Bus (SMIB) `PsseCase`
 * centered on `focusBus` (or the first online generator with `.dyr` dynamics).
 * Both the native PSS/E transient solver and the OpenIPSL projection use this
 * identical equivalent so `scope: "plant"` parity comparisons stay apples-to-apples.
 */
export function extractPlantSmibCase(
  psseCase: PsseCase,
  options?: { focusBus?: number | undefined; powerFlow?: PowerFlowSolution | undefined },
): PsseCase {
  const pf = options?.powerFlow ?? solvePowerFlow(psseCase);
  const sbase = psseCase.header.sbase > 0 ? psseCase.header.sbase : 100.0;
  const freq = psseCase.header.basfrq > 0 ? psseCase.header.basfrq : 50.0;

  const onlineGens = psseCase.generators.filter((g) => g.stat !== 0 && psseCase.buses.has(g.i));
  let focusGen = options?.focusBus !== undefined ? onlineGens.find((g) => g.i === options.focusBus) : undefined;
  if (!focusGen) {
    focusGen = onlineGens.find((g) => Boolean(dyrLookup(psseCase.dyr?.generatorsByBusId, g.i, g.id))) ?? onlineGens[0];
  }
  if (!focusGen) {
    return psseCase;
  }

  const focusBusNum = focusGen.i;
  const focusBusRec = psseCase.buses.get(focusBusNum)!;
  const focusPf = pf.buses.find((b) => b.busNumber === focusBusNum);
  const vmG = focusPf ? focusPf.vm : focusBusRec.vm > 0 ? focusBusRec.vm : 1.0;
  const vaGDeg = focusPf ? focusPf.va : focusBusRec.va;
  const vaGRad = (vaGDeg * Math.PI) / 180.0;

  const sameBusGens = onlineGens.filter((g) => g.i === focusBusNum);
  const genCount = Math.max(1, sameBusGens.length);
  const pgMw = (focusPf ? focusPf.pgMw : focusGen.pg * genCount) / genCount;
  const qgMvar = (focusPf ? focusPf.qgMvar : focusGen.qg * genCount) / genCount;

  const localLoads = psseCase.loads.filter((l) => l.i === focusBusNum && l.status !== 0);
  const plMw = localLoads.reduce((acc, l) => acc + l.pl, 0);
  const qlMvar = localLoads.reduce((acc, l) => acc + l.ql, 0);

  // Equivalent tie-line impedance to bulk system slack bus
  const rLine = 0.002;
  const xLine = 0.08;
  const pNetPu = (pgMw - plMw) / sbase;
  const qNetPu = (qgMvar - qlMvar) / sbase;
  const vrG = vmG * Math.cos(vaGRad);
  const viG = vmG * Math.sin(vaGRad);
  const vSqG = Math.max(1e-6, vrG * vrG + viG * viG);
  const irNet = (pNetPu * vrG + qNetPu * viG) / vSqG;
  const iiNet = (pNetPu * viG - qNetPu * vrG) / vSqG;
  const vrInf = vrG - (rLine * irNet - xLine * iiNet);
  const viInf = viG - (rLine * iiNet + xLine * irNet);
  const vmInf = Math.max(0.85, Math.min(1.15, Math.hypot(vrInf, viInf)));
  const vaInfDeg = (Math.atan2(viInf, vrInf) * 180.0) / Math.PI;

  const maxBusNum = Array.from(psseCase.buses.keys()).reduce((m, k) => Math.max(m, k), 9000);
  const infBusNum = psseCase.buses.has(9999) ? maxBusNum + 1 : 9999;

  const busMap = new Map<number, BusRecord>();
  busMap.set(focusBusNum, {
    ...focusBusRec,
    ide: 2, // PV bus
    vm: vmG,
    va: vaGDeg,
  });
  busMap.set(infBusNum, {
    i: infBusNum,
    name: "GRID_EQ_INF",
    baseKv: focusBusRec.baseKv > 0 ? focusBusRec.baseKv : 400.0,
    ide: 3, // Swing / Slack bus
    area: focusBusRec.area,
    zone: focusBusRec.zone,
    owner: focusBusRec.owner,
    vm: vmInf,
    va: vaInfDeg,
  });

  const cleanId = focusGen.id.trim() || "1";
  const dyrKey = `${focusBusNum}_${cleanId}`;
  const dyrRecords: PsseDyrRecord[] = [];
  const genDyr = dyrLookup(psseCase.dyr?.generatorsByBusId, focusBusNum, cleanId);
  const excDyr = dyrLookup(psseCase.dyr?.excitersByBusId, focusBusNum, cleanId);
  const govDyr = dyrLookup(psseCase.dyr?.governorsByBusId, focusBusNum, cleanId);
  const pssDyr = dyrLookup(psseCase.dyr?.stabilizersByBusId, focusBusNum, cleanId);

  const generatorsByBusId = new Map<string, PsseDyrRecord>();
  const excitersByBusId = new Map<string, PsseDyrRecord>();
  const governorsByBusId = new Map<string, PsseDyrRecord>();
  const stabilizersByBusId = new Map<string, PsseDyrRecord>();

  if (genDyr) {
    dyrRecords.push(genDyr);
    generatorsByBusId.set(dyrKey, genDyr);
  }
  if (excDyr) {
    dyrRecords.push(excDyr);
    excitersByBusId.set(dyrKey, excDyr);
  }
  if (govDyr) {
    dyrRecords.push(govDyr);
    governorsByBusId.set(dyrKey, govDyr);
  }
  if (pssDyr) {
    dyrRecords.push(pssDyr);
    stabilizersByBusId.set(dyrKey, pssDyr);
  }

  // High-inertia classical equivalent at the infinite bus so both native RK4 and OpenIPSL match
  const infDyr: PsseDyrRecord = {
    ibus: infBusNum,
    model: "GENCLS",
    id: "1",
    category: "generator",
    con: [200.0, 0.0],
    namedParams: { H: 200.0, D: 0.0 },
  };
  dyrRecords.push(infDyr);
  generatorsByBusId.set(`${infBusNum}_1`, infDyr);

  const pInfMw = Math.max(-2000, Math.min(2000, -(pgMw - plMw)));
  const qInfMvar = Math.max(-2000, Math.min(2000, -(qgMvar - qlMvar)));

  return {
    header: { ...psseCase.header, sbase, basfrq: freq },
    title1: `${(psseCase.title1 || "Plant").trim()}_SMIB`,
    title2: `Equivalent SMIB plant at Bus ${focusBusNum}`,
    buses: busMap,
    loads: localLoads.map((l) => ({ ...l })),
    fixedShunts: [],
    generators: [
      {
        ...focusGen,
        pg: pgMw,
        qg: qgMvar,
        vs: vmG,
        stat: 1,
      },
      {
        i: infBusNum,
        id: "1",
        pg: pInfMw,
        qg: qInfMvar,
        qt: 9999,
        qb: -9999,
        vs: vmInf,
        ireg: 0,
        mbase: Math.max(1000, sbase * 10),
        zr: 0.0,
        zx: 0.05,
        rt: 0.0,
        xt: 0.0,
        gtap: 1.0,
        stat: 1,
        rmpct: 100.0,
        pt: 9999,
        pb: -9999,
      },
    ],
    branches: [
      {
        i: focusBusNum,
        j: infBusNum,
        ckt: "1",
        r: rLine,
        x: xLine,
        b: 0.0,
        rateA: 2000,
        rateB: 2200,
        rateC: 2400,
        gi: 0,
        bi: 0,
        gj: 0,
        bj: 0,
        st: 1,
        met: 1,
        len: 10,
      },
    ],
    transformers: [],
    areas: [],
    twoTerminalDc: [],
    vscDc: [],
    switchedShunts: [],
    dyr: {
      records: dyrRecords,
      generatorsByBusId,
      excitersByBusId,
      governorsByBusId,
      stabilizersByBusId,
    },
  };
}

/**
 * Translates a PSS/E `.raw` + `.dyr` case into an executable `OpenIPSL` v3.1.0
 * Modelica transient stability model along with signal mappings and line-level
 * traceability metadata for cross-engine verification.
 */
export function projectPsseToOpenIpsl(
  psseCase: PsseCase,
  options: PsseOpenIpslOptions = {},
): PsseOpenIpslProjectionResult {
  const scope = options.scope ?? "full";
  const effectiveCase =
    scope === "plant"
      ? extractPlantSmibCase(psseCase, { focusBus: options.focusBus, powerFlow: options.powerFlow })
      : psseCase;
  const pf = scope === "full" && options.powerFlow ? options.powerFlow : solvePowerFlow(effectiveCase);

  const rawTitle = options.modelName ?? (effectiveCase.title1 || "PowerGrid");
  const modelName = sanitizeModelicaId(rawTitle, "PowerGrid") + (scope === "plant" ? "_SMIB" : "_OpenIPSL");
  const filename = `${modelName}.openipsl.mo`;

  const sbase = effectiveCase.header.sbase > 0 ? effectiveCase.header.sbase : 100.0;
  const fn = effectiveCase.header.basfrq > 0 ? effectiveCase.header.basfrq : 50.0;

  const disturbance = options.disturbance ?? {};
  const onlineGens = effectiveCase.generators.filter((g) => g.stat !== 0 && effectiveCase.buses.has(g.i));
  const defaultPlantBus = scope === "plant" ? onlineGens[0]?.i : undefined;
  const faultBus = selectFaultBus(effectiveCase, pf, disturbance.faultBus ?? defaultPlantBus);
  const faultStartSec = disturbance.faultStartSec ?? 0.25;
  const faultClearSec = disturbance.faultClearSec ?? 0.4;
  const faultB = disturbance.faultSusceptancePu ?? 4.0;
  const faultR = disturbance.faultR ?? 0.0;
  const faultX = disturbance.faultX ?? (faultB > 1e-6 ? 1.0 / faultB : 0.25);

  const pfByBus = new Map<number, (typeof pf.buses)[number]>();
  for (const b of pf.buses) {
    pfByBus.set(b.busNumber, b);
  }

  const declarations: string[] = [];
  const equations: string[] = [];
  const signalMap: ProjectedSignalMap[] = [];
  const rawTrace: Record<string, { startIdx: number; endIdx: number }> = {};

  const pushDecl = (traceKey: string | undefined, lines: string[]) => {
    const startIdx = declarations.length;
    declarations.push(...lines);
    const endIdx = declarations.length - 1;
    if (traceKey && endIdx >= startIdx) {
      rawTrace[traceKey] = { startIdx, endIdx };
    }
  };

  pushDecl("sysdata", [
    `  inner OpenIPSL.Electrical.SystemBase SysData(S_b = ${fmtWatts(sbase)}, fn = ${fmtNum(fn, 2)});`,
  ]);

  // Shared constant blocks for ESST4B limiters (lazy-emitted if any exciter uses them)
  let needsEsst4bConstants = false;

  // 1. Buses
  declarations.push(``, `  // --- Substation Busbars ---`);
  const trackedBuses: number[] = [];
  for (const bus of effectiveCase.buses.values()) {
    const bPf = pfByBus.get(bus.i);
    const vm = bPf ? bPf.vm : bus.vm > 0 ? bus.vm : 1.0;
    const vaRad = ((bPf ? bPf.va : bus.va) * Math.PI) / 180.0;
    const cleanBusName = bus.name.trim() || `BUS_${bus.i}`;
    const traceKey = `bus:${bus.i}`;
    pushDecl(traceKey, [
      `  OpenIPSL.Electrical.Buses.Bus bus_${bus.i}(v_0 = ${fmtNum(vm, 6)}, angle_0 = ${fmtNum(vaRad, 6)}) "Bus ${bus.i} [${cleanBusName}]";`,
    ]);
    if (trackedBuses.length < 10) {
      trackedBuses.push(bus.i);
      signalMap.push({
        label: `Bus ${bus.i} Voltage |V|`,
        nativeSignal: `Vm_Bus${bus.i}_pu`,
        modelicaSignal: `bus_${bus.i}.v`,
        unit: "pu",
        scale: 1,
        offset: 0,
        traceKey,
      });
    }
  }

  // 2. Generators + .dyr dynamic controls
  declarations.push(``, `  // --- Synchronous Generators & Dynamic Controls ---`);
  const genCountAtBus = new Map<number, number>();
  for (const g of onlineGens) {
    genCountAtBus.set(g.i, (genCountAtBus.get(g.i) ?? 0) + 1);
  }

  const dyr = effectiveCase.dyr;
  const hasDyrModels = Boolean(dyr && dyr.records.length > 0);
  let genIdx = 0;

  for (const g of onlineGens) {
    genIdx++;
    const bus = effectiveCase.buses.get(g.i)!;
    const bPf = pfByBus.get(g.i);
    const count = genCountAtBus.get(g.i) ?? 1;
    const pgMw = (bPf ? bPf.pgMw : g.pg) / count;
    const qgMvar = (bPf ? bPf.qgMvar : g.qg) / count;
    const vm = bPf ? bPf.vm : bus.vm > 0 ? bus.vm : 1.0;
    const vaRad = ((bPf ? bPf.va : bus.va) * Math.PI) / 180.0;
    const mbase = g.mbase > 0 ? g.mbase : sbase;

    const cleanId = g.id.trim() || "1";
    const idTag = sanitizeSuffix(cleanId, String(genIdx));
    const genVar = `gen_${g.i}_${idTag}`;
    const nativeLabel = cleanId === "1" && count === 1 ? `Bus${g.i}` : `Bus${g.i}_${cleanId}`;
    const traceKey = `gen:${g.i}:${cleanId}`;

    const dyrGen = dyrLookup(dyr?.generatorsByBusId, g.i, cleanId);
    const dyrExc = dyrLookup(dyr?.excitersByBusId, g.i, cleanId);
    const dyrGov = dyrLookup(dyr?.governorsByBusId, g.i, cleanId);
    const genModelUpper = (dyrGen?.canonicalModel ?? dyrGen?.model ?? "").toUpperCase();
    const useGenrou = genModelUpper === "GENROU" || genModelUpper === "GENROE";
    const useGensal = genModelUpper === "GENSAL" || genModelUpper === "GENSAE";

    if ((useGenrou || useGensal) && dyrGen) {
      const p = dyrGen.namedParams;
      const tpd0 = Math.max(0.05, p["Td0p"] ?? 6.0);
      const tppd0 = Math.max(0.005, p["Td0pp"] ?? 0.035);
      const tpq0 = Math.max(0.05, p["Tq0p"] ?? 0.6);
      const tppq0 = Math.max(0.005, p["Tq0pp"] ?? 0.05);
      const hVal = Math.max(0.5, p["H"] ?? 4.5);
      const dVal = Math.max(0.0, p["D"] ?? 1.0);
      const xd = Math.max(0.1, p["Xd"] ?? (useGensal ? 1.2 : 1.8));
      const xq = Math.max(0.1, p["Xq"] ?? (useGensal ? 0.8 : 1.7));
      const xpd = Math.max(0.02, p["Xdp"] ?? 0.28);
      const xpq = Math.max(0.02, p["Xqp"] ?? 0.45);
      const xppd = Math.max(0.01, p["Xdpp"] ?? 0.2);
      const xl = Math.max(0.0, Math.min(xppd * 0.9, p["Xl"] ?? 0.12));
      const s10 = Math.max(0.0, p["S10"] ?? 0.1);
      const s12 = Math.max(s10, p["S12"] ?? 0.35);
      const ra = Math.max(0.0, g.zr);

      if (useGenrou) {
        pushDecl(traceKey, [
          `  OpenIPSL.Electrical.Machines.PSSE.GENROU ${genVar}(`,
          `    M_b = ${fmtWatts(mbase)}, S_b = SysData.S_b,`,
          `    P_0 = ${fmtWatts(pgMw)}, Q_0 = ${fmtWatts(qgMvar)},`,
          `    v_0 = ${fmtNum(vm, 6)}, angle_0 = ${fmtNum(vaRad, 6)},`,
          `    Tpd0 = ${fmtNum(tpd0, 4)}, Tppd0 = ${fmtNum(tppd0, 4)}, Tpq0 = ${fmtNum(tpq0, 4)}, Tppq0 = ${fmtNum(tppq0, 4)},`,
          `    H = ${fmtNum(hVal, 4)}, D = ${fmtNum(dVal, 4)}, R_a = ${fmtNum(ra, 5)},`,
          `    Xd = ${fmtNum(xd, 4)}, Xq = ${fmtNum(xq, 4)}, Xpd = ${fmtNum(xpd, 4)}, Xpq = ${fmtNum(xpq, 4)},`,
          `    Xppd = ${fmtNum(xppd, 4)}, Xppq = ${fmtNum(xppd, 4)}, Xpp = ${fmtNum(xppd, 4)}, Xl = ${fmtNum(xl, 4)},`,
          `    S10 = ${fmtNum(s10, 4)}, S12 = ${fmtNum(s12, 4)});`,
        ]);
      } else {
        pushDecl(traceKey, [
          `  OpenIPSL.Electrical.Machines.PSSE.GENSAL ${genVar}(`,
          `    M_b = ${fmtWatts(mbase)}, S_b = SysData.S_b,`,
          `    P_0 = ${fmtWatts(pgMw)}, Q_0 = ${fmtWatts(qgMvar)},`,
          `    v_0 = ${fmtNum(vm, 6)}, angle_0 = ${fmtNum(vaRad, 6)},`,
          `    Tpd0 = ${fmtNum(tpd0, 4)}, Tppd0 = ${fmtNum(tppd0, 4)}, Tppq0 = ${fmtNum(tppq0, 4)},`,
          `    H = ${fmtNum(hVal, 4)}, D = ${fmtNum(dVal, 4)}, R_a = ${fmtNum(ra, 5)},`,
          `    Xd = ${fmtNum(xd, 4)}, Xq = ${fmtNum(xq, 4)}, Xpd = ${fmtNum(xpd, 4)},`,
          `    Xppd = ${fmtNum(xppd, 4)}, Xppq = ${fmtNum(xppd, 4)}, Xl = ${fmtNum(xl, 4)},`,
          `    S10 = ${fmtNum(s10, 4)}, S12 = ${fmtNum(s12, 4)});`,
        ]);
      }

      const excModelUpper = (dyrExc?.canonicalModel ?? dyrExc?.model ?? "").toUpperCase();
      const excVar = `exc_${g.i}_${idTag}`;
      const excTraceKey = `exc:${g.i}:${cleanId}`;
      const wireBaseExciter = (voelSource: "_constInf" | "_constZero", seriesBusPin: boolean) => {
        if (seriesBusPin) {
          equations.push(`  connect(${genVar}.p, ${excVar}.Gen_terminal);`);
          equations.push(`  connect(${excVar}.Bus, bus_${g.i}.p);`);
        } else {
          equations.push(`  connect(${genVar}.p, bus_${g.i}.p);`);
        }
        equations.push(`  connect(${genVar}.ETERM, ${excVar}.ECOMP);`);
        equations.push(`  connect(${genVar}.EFD0, ${excVar}.EFD0);`);
        equations.push(`  connect(${excVar}.EFD, ${genVar}.EFD);`);
        equations.push(`  connect(${genVar}.XADIFD, ${excVar}.XADIFD);`);
        equations.push(`  connect(_constZero.y, ${excVar}.VUEL);`);
        equations.push(`  connect(_constZero.y, ${excVar}.VOTHSG);`);
        equations.push(`  connect(${voelSource}.y, ${excVar}.VOEL);`);

        if (hasDyrModels) {
          signalMap.push({
            label: `Gen ${nativeLabel} Field Voltage Efd`,
            nativeSignal: `Efd_${nativeLabel}_pu`,
            modelicaSignal: `${genVar}.EFD`,
            unit: "pu",
            scale: 1,
            offset: 0,
            traceKey: excTraceKey,
          });
        }
      };

      if (dyrExc && excModelUpper === "ESST4B") {
        needsEsst4bConstants = true;
        const ep = dyrExc.namedParams;
        const tr = Math.max(0.001, ep["TR"] ?? 0.02);
        const kpr = ep["KPR"] ?? 10.0;
        const kir = ep["KIR"] ?? 10.0;
        const vrmax = ep["VRMAX"] ?? 4.5;
        const vrmin = ep["VRMIN"] ?? -3.5;
        const ta = Math.max(0.001, ep["TA"] ?? 0.02);
        const kpm = ep["KPM"] ?? 1.0;
        const kim = ep["KIM"] ?? 0.0;
        const vmmax = ep["VMMAX"] ?? 4.5;
        const vmmin = ep["VMMIN"] ?? -3.5;
        const kg = ep["KG"] ?? 0.0;
        const kp = ep["KP"] ?? 5.0;
        const ki = ep["KI"] ?? 0.0;
        const vbmax = ep["VBMAX"] ?? 8.0;
        const kc = ep["KC"] ?? 0.1;
        const xlExc = ep["XL"] ?? 0.0;
        const thetaRad = ((ep["THETAP"] ?? 0.0) * Math.PI) / 180.0;

        pushDecl(excTraceKey, [
          `  OpenIPSL.Electrical.Controls.PSSE.ES.ESST4B ${excVar}(`,
          `    T_R = ${fmtNum(tr, 4)}, K_PR = ${fmtNum(kpr, 4)}, K_IR = ${fmtNum(kir, 4)},`,
          `    V_RMAX = ${fmtNum(vrmax, 4)}, V_RMIN = ${fmtNum(vrmin, 4)}, T_A = ${fmtNum(ta, 4)},`,
          `    K_PM = ${fmtNum(kpm, 4)}, K_IM = ${fmtNum(kim, 4)}, V_MMAX = ${fmtNum(vmmax, 4)}, V_MMIN = ${fmtNum(vmmin, 4)},`,
          `    K_G = ${fmtNum(kg, 4)}, K_P = ${fmtNum(kp, 4)}, K_I = ${fmtNum(ki, 4)},`,
          `    V_BMAX = ${fmtNum(vbmax, 4)}, K_C = ${fmtNum(kc, 4)}, X_L = ${fmtNum(xlExc, 4)}, THETAP = ${fmtNum(thetaRad, 5)});`,
        ]);
        wireBaseExciter("_constInf", true);
      } else if (dyrExc && excModelUpper === "SEXS") {
        needsEsst4bConstants = true;
        const ep = dyrExc.namedParams;
        pushDecl(excTraceKey, [
          `  OpenIPSL.Electrical.Controls.PSSE.ES.SEXS ${excVar}(`,
          `    T_AT_B = ${fmtNum(ep["TATB"] ?? 0.1, 4)}, T_B = ${fmtNum(Math.max(0.01, ep["TB"] ?? 10.0), 4)},`,
          `    K = ${fmtNum(ep["K"] ?? 100.0, 4)}, T_E = ${fmtNum(Math.max(0.005, ep["TE"] ?? 0.1), 4)},`,
          `    E_MIN = ${fmtNum(ep["EMIN"] ?? -5.0, 4)}, E_MAX = ${fmtNum(ep["EMAX"] ?? 5.0, 4)});`,
        ]);
        wireBaseExciter("_constZero", false);
      } else if (dyrExc && excModelUpper === "EXST1") {
        needsEsst4bConstants = true;
        const ep = dyrExc.namedParams;
        pushDecl(excTraceKey, [
          `  OpenIPSL.Electrical.Controls.PSSE.ES.EXST1 ${excVar}(`,
          `    T_R = ${fmtNum(Math.max(0.001, ep["TR"] ?? 0.02), 4)},`,
          `    V_IMAX = ${fmtNum(ep["VIMAX"] ?? 0.2, 4)}, V_IMIN = ${fmtNum(ep["VIMIN"] ?? -0.2, 4)},`,
          `    T_C = ${fmtNum(ep["TC"] ?? 1.0, 4)}, T_B = ${fmtNum(Math.max(0.01, ep["TB"] ?? 1.0), 4)},`,
          `    K_A = ${fmtNum(ep["KA"] ?? 80.0, 4)}, T_A = ${fmtNum(Math.max(0.001, ep["TA"] ?? 0.05), 4)},`,
          `    V_RMAX = ${fmtNum(ep["VRMAX"] ?? 5.0, 4)}, V_RMIN = ${fmtNum(ep["VRMIN"] ?? -5.0, 4)},`,
          `    K_C = ${fmtNum(ep["KC"] ?? 0.2, 4)}, K_F = ${fmtNum(ep["KF"] ?? 0.0, 4)}, T_F = ${fmtNum(Math.max(0.01, ep["TF"] ?? 1.0), 4)});`,
        ]);
        wireBaseExciter("_constZero", false);
      } else if (dyrExc && excModelUpper === "IEEET1") {
        needsEsst4bConstants = true;
        const ep = dyrExc.namedParams;
        pushDecl(excTraceKey, [
          `  OpenIPSL.Electrical.Controls.PSSE.ES.IEEET1 ${excVar}(`,
          `    T_R = ${fmtNum(Math.max(0.001, ep["TR"] ?? 0.02), 4)},`,
          `    K_A = ${fmtNum(ep["KA"] ?? 50.0, 4)}, T_A = ${fmtNum(Math.max(0.001, ep["TA"] ?? 0.05), 4)},`,
          `    V_RMAX = ${fmtNum(ep["VRMAX"] ?? 4.0, 4)}, V_RMIN = ${fmtNum(ep["VRMIN"] ?? -4.0, 4)},`,
          `    K_E = ${fmtNum(ep["KE"] ?? 1.0, 4)}, T_E = ${fmtNum(Math.max(0.01, ep["TE"] ?? 0.5), 4)},`,
          `    K_F = ${fmtNum(ep["KF"] ?? 0.03, 4)}, T_F = ${fmtNum(Math.max(0.01, ep["TF"] ?? 1.0), 4)},`,
          `    E_1 = ${fmtNum(ep["E1"] ?? 2.5, 4)}, S_EE_1 = ${fmtNum(ep["SE1"] ?? 0.1, 4)},`,
          `    E_2 = ${fmtNum(ep["E2"] ?? 3.5, 4)}, S_EE_2 = ${fmtNum(ep["SE2"] ?? 0.5, 4)});`,
        ]);
        wireBaseExciter("_constZero", false);
      } else {
        equations.push(`  connect(${genVar}.p, bus_${g.i}.p);`);
        equations.push(`  connect(${genVar}.EFD0, ${genVar}.EFD);`);
      }

      const govModelUpper = (dyrGov?.canonicalModel ?? dyrGov?.model ?? "").toUpperCase();
      const govVar = `gov_${g.i}_${idTag}`;
      const govTraceKey = `gov:${g.i}:${cleanId}`;
      const wireBaseGovernor = () => {
        equations.push(`  connect(${genVar}.SPEED, ${govVar}.SPEED);`);
        equations.push(`  connect(${genVar}.PMECH0, ${govVar}.PMECH0);`);
        equations.push(`  connect(${govVar}.PMECH, ${genVar}.PMECH);`);
        if (hasDyrModels) {
          signalMap.push({
            label: `Gen ${nativeLabel} Mechanical Power Pm`,
            nativeSignal: `Pm_${nativeLabel}_MW`,
            modelicaSignal: `${genVar}.PMECH`,
            unit: "MW",
            scale: mbase,
            offset: 0,
            traceKey: govTraceKey,
          });
        }
      };

      if (dyrGov && govModelUpper === "TGOV1") {
        const gp = dyrGov.namedParams;
        const rGov = Math.max(0.005, gp["R"] ?? 0.05);
        const t1Gov = Math.max(0.01, gp["T1"] ?? 0.5);
        const vMaxGov = gp["VMAX"] ?? 1.05;
        const vMinGov = gp["VMIN"] ?? 0.0;
        const t2Gov = Math.max(0.0, gp["T2"] ?? 1.0);
        const t3Gov = Math.max(0.01, gp["T3"] ?? 3.0);
        const dtGov = Math.max(0.0, gp["DT"] ?? 0.0);

        pushDecl(govTraceKey, [
          `  OpenIPSL.Electrical.Controls.PSSE.TG.TGOV1 ${govVar}(`,
          `    R = ${fmtNum(rGov, 4)}, T_1 = ${fmtNum(t1Gov, 4)}, V_MAX = ${fmtNum(vMaxGov, 4)},`,
          `    V_MIN = ${fmtNum(vMinGov, 4)}, T_2 = ${fmtNum(t2Gov, 4)}, T_3 = ${fmtNum(t3Gov, 4)}, D_t = ${fmtNum(dtGov, 4)});`,
        ]);
        wireBaseGovernor();
      } else if (dyrGov && govModelUpper === "HYGOV") {
        const gp = dyrGov.namedParams;
        pushDecl(govTraceKey, [
          `  OpenIPSL.Electrical.Controls.PSSE.TG.HYGOV ${govVar}(`,
          `    R = ${fmtNum(Math.max(0.005, gp["R"] ?? 0.05), 4)}, r = ${fmtNum(gp["r"] ?? 0.3, 4)},`,
          `    T_r = ${fmtNum(Math.max(0.01, gp["Tr"] ?? 5.0), 4)}, T_f = ${fmtNum(Math.max(0.005, gp["Tf"] ?? 0.05), 4)},`,
          `    T_g = ${fmtNum(Math.max(0.01, gp["Tg"] ?? 0.5), 4)}, VELM = ${fmtNum(Math.max(0.005, gp["VELM"] ?? 0.2), 4)},`,
          `    G_MAX = ${fmtNum(gp["GMAX"] ?? 1.0, 4)}, G_MIN = ${fmtNum(gp["GMIN"] ?? 0.0, 4)},`,
          `    T_w = ${fmtNum(Math.max(0.05, gp["TW"] ?? 1.2), 4)}, A_t = ${fmtNum(gp["At"] ?? 1.2, 4)},`,
          `    D_turb = ${fmtNum(gp["Dturb"] ?? 0.5, 4)}, q_NL = ${fmtNum(gp["qnl"] ?? 0.08, 4)});`,
        ]);
        wireBaseGovernor();
      } else {
        equations.push(`  connect(${genVar}.PMECH0, ${genVar}.PMECH);`);
      }

      signalMap.push(
        {
          label: `Gen ${nativeLabel} Rotor Angle δ`,
          nativeSignal: `delta_${nativeLabel}_deg`,
          modelicaSignal: `${genVar}.delta`,
          unit: "deg",
          scale: 180.0 / Math.PI,
          offset: 0,
          traceKey,
        },
        {
          label: `Gen ${nativeLabel} Frequency`,
          nativeSignal: `freq_${nativeLabel}_Hz`,
          modelicaSignal: `${genVar}.SPEED`,
          unit: "Hz",
          scale: fn,
          offset: fn,
          traceKey,
        },
      );
    } else {
      const hVal = dyrGen?.namedParams["H"] ?? 4.0;
      const dVal = dyrGen?.namedParams["D"] ?? 1.0;
      const xdPrime = Math.max(0.01, dyrGen?.namedParams["Xdp"] ?? (g.zx > 0 ? g.zx : 0.2));
      const ra = Math.max(0.0, g.zr);

      pushDecl(traceKey, [
        `  OpenIPSL.Electrical.Machines.PSSE.GENCLS ${genVar}(`,
        `    M_b = ${fmtWatts(mbase)},`,
        `    P_0 = ${fmtWatts(pgMw)}, Q_0 = ${fmtWatts(qgMvar)},`,
        `    v_0 = ${fmtNum(vm, 6)}, angle_0 = ${fmtNum(vaRad, 6)},`,
        `    H = ${fmtNum(hVal, 4)}, D = ${fmtNum(dVal, 4)}, X_d = ${fmtNum(xdPrime, 4)}, R_a = ${fmtNum(ra, 5)});`,
      ]);
      equations.push(`  connect(${genVar}.p, bus_${g.i}.p);`);

      signalMap.push(
        {
          label: `Gen ${nativeLabel} Rotor Angle δ`,
          nativeSignal: `delta_${nativeLabel}_deg`,
          modelicaSignal: `${genVar}.delta`,
          unit: "deg",
          scale: 180.0 / Math.PI,
          offset: 0,
          traceKey,
        },
        {
          label: `Gen ${nativeLabel} Frequency`,
          nativeSignal: `freq_${nativeLabel}_Hz`,
          modelicaSignal: `${genVar}.omega`,
          unit: "Hz",
          scale: fn,
          offset: fn,
          traceKey,
        },
      );
    }
  }

  if (needsEsst4bConstants) {
    declarations.push(
      ``,
      `  // --- Exciter Limiter Reference Constants ---`,
      `  Modelica.Blocks.Sources.Constant _constZero(k = 0);`,
      `  Modelica.Blocks.Sources.Constant _constInf(k = Modelica.Constants.inf);`,
    );
  }

  // 3. Loads (constant admittance Z equivalent to match transient network reduction)
  declarations.push(``, `  // --- Electrical Loads ---`);
  let loadIdx = 0;
  for (const load of effectiveCase.loads) {
    if (load.status === 0 || !effectiveCase.buses.has(load.i)) continue;
    if (Math.abs(load.pl) < 1e-4 && Math.abs(load.ql) < 1e-4) continue;
    loadIdx++;
    const bus = effectiveCase.buses.get(load.i)!;
    const bPf = pfByBus.get(load.i);
    const vm = bPf ? bPf.vm : bus.vm > 0 ? bus.vm : 1.0;
    const vSq = Math.max(0.25, vm * vm);
    const gLoadPu = load.pl / sbase / vSq;
    const bLoadPu = -(load.ql / sbase) / vSq;
    const loadId = `load_${load.i}_${sanitizeSuffix(load.id, String(loadIdx))}_${loadIdx}`;
    pushDecl(`load:${load.i}:${load.id.trim() || loadIdx}`, [
      `  OpenIPSL.Electrical.Banks.PSSE.Shunt ${loadId}(`,
      `    G = ${fmtNum(gLoadPu, 6)}, B = ${fmtNum(bLoadPu, 6)}) "Constant-Z Load at Bus ${load.i} (P=${fmtNum(load.pl, 1)} MW, Q=${fmtNum(load.ql, 1)} MVAr)";`,
    ]);
    equations.push(`  connect(${loadId}.p, bus_${load.i}.p);`);
  }

  // 3b. Fixed & Switched Shunts
  const activeFixedShunts = effectiveCase.fixedShunts.filter(
    (sh) => sh.status !== 0 && effectiveCase.buses.has(sh.i) && (Math.abs(sh.gl) >= 1e-6 || Math.abs(sh.bl) >= 1e-6),
  );
  const activeSwitchedShunts = effectiveCase.switchedShunts.filter(
    (sw) => sw.stat !== 0 && effectiveCase.buses.has(sw.i) && Math.abs(sw.binit) >= 1e-6,
  );
  if (activeFixedShunts.length > 0 || activeSwitchedShunts.length > 0) {
    declarations.push(``, `  // --- Fixed & Switched Shunts ---`);
    let shIdx = 0;
    for (const sh of activeFixedShunts) {
      shIdx++;
      const shVar = `shunt_${sh.i}_${sanitizeSuffix(sh.id, String(shIdx))}_${shIdx}`;
      pushDecl(`shunt:${sh.i}:${sh.id.trim() || shIdx}`, [
        `  OpenIPSL.Electrical.Banks.PSSE.Shunt ${shVar}(`,
        `    G = ${fmtNum(sh.gl / sbase, 6)}, B = ${fmtNum(sh.bl / sbase, 6)});`,
      ]);
      equations.push(`  connect(${shVar}.p, bus_${sh.i}.p);`);
    }
    for (const sw of activeSwitchedShunts) {
      shIdx++;
      const swVar = `swshunt_${sw.i}_${shIdx}`;
      pushDecl(`swshunt:${sw.i}:${shIdx}`, [
        `  OpenIPSL.Electrical.Banks.PSSE.Shunt ${swVar}(`,
        `    G = 0.0, B = ${fmtNum(sw.binit / sbase, 6)});`,
      ]);
      equations.push(`  connect(${swVar}.p, bus_${sw.i}.p);`);
    }
  }

  // 4. Transmission Lines (PwLine uses half shunt susceptance B/2)
  declarations.push(``, `  // --- Transmission Lines (Pi-Model) ---`);
  let brIdx = 0;
  for (const br of effectiveCase.branches) {
    if (br.st === 0) continue;
    const toBusNum = Math.abs(br.j);
    if (!effectiveCase.buses.has(br.i) || !effectiveCase.buses.has(toBusNum)) continue;
    brIdx++;
    const cktTag = sanitizeSuffix(br.ckt, String(brIdx));
    const lineVar = `line_${br.i}_${toBusNum}_${cktTag}_${brIdx}`;
    const bHalf = br.b * 0.5;
    pushDecl(`line:${br.i}_${toBusNum}_${br.ckt.trim() || brIdx}`, [
      `  OpenIPSL.Electrical.Branches.PwLine ${lineVar}(`,
      `    R = ${fmtNum(br.r, 6)}, X = ${fmtNum(Math.max(1e-5, br.x), 6)}, G = 0.0, B = ${fmtNum(bHalf, 6)});`,
    ]);
    equations.push(`  connect(bus_${br.i}.p, ${lineVar}.p);`);
    equations.push(`  connect(${lineVar}.n, bus_${toBusNum}.p);`);
  }

  // 5. Power Transformers
  if (effectiveCase.transformers.length > 0) {
    declarations.push(``, `  // --- Power Transformers ---`);
    let xfIdx = 0;
    for (const xf of effectiveCase.transformers) {
      if (xf.stat === 0) continue;
      if (!effectiveCase.buses.has(xf.i) || !effectiveCase.buses.has(xf.j)) continue;
      xfIdx++;
      const b1 = effectiveCase.buses.get(xf.i)!;
      const b2 = effectiveCase.buses.get(xf.j)!;
      const vb1 = (b1.baseKv > 0 ? b1.baseKv : 400.0) * 1e3;
      const vb2 = (b2.baseKv > 0 ? b2.baseKv : 230.0) * 1e3;
      const t1 = xf.windv1 > 0 ? xf.windv1 : 1.0;
      const t2 = xf.windv2 > 0 ? xf.windv2 : 1.0;
      const xfVar = `xfmr_${xf.i}_${xf.j}_${sanitizeSuffix(xf.ckt, String(xfIdx))}_${xfIdx}`;
      pushDecl(`xfmr:${xf.i}_${xf.j}_${xf.ckt.trim() || xfIdx}`, [
        `  OpenIPSL.Electrical.Branches.PSSE.TwoWindingTransformer ${xfVar}(`,
        `    CZ = 1, CW = 1, R = ${fmtNum(xf.r12, 6)}, X = ${fmtNum(Math.max(1e-5, xf.x12), 6)},`,
        `    G = 0.0, B = 0.0, t1 = ${fmtNum(t1, 5)}, t2 = ${fmtNum(t2, 5)},`,
        `    VB1 = ${fmtNum(vb1, 1)}, VB2 = ${fmtNum(vb2, 1)});`,
      ]);
      equations.push(`  connect(bus_${xf.i}.p, ${xfVar}.p);`);
      equations.push(`  connect(${xfVar}.n, bus_${xf.j}.p);`);
    }
  }

  // 6. Disturbance Fault Event
  declarations.push(``, `  // --- Transient Disturbance Event ---`);
  pushDecl("fault:1", [
    `  OpenIPSL.Electrical.Events.PwFault fault_1(`,
    `    R = ${fmtNum(faultR, 6)}, X = ${fmtNum(faultX, 6)},`,
    `    t1 = ${fmtNum(faultStartSec, 4)}, t2 = ${fmtNum(faultClearSec, 4)});`,
  ]);
  equations.push(`  connect(fault_1.p, bus_${faultBus}.p);`);

  const headerLines = [
    `// Auto-generated by ModelScript @modelscript/psse -> OpenIPSL 3.1.0`,
    `model ${modelName}`,
    `  "OpenIPSL v3.1.0 phasor time-domain model projected from PSS/E (${scope})"`,
    ``,
  ];
  const footerLines = [
    ``,
    `equation`,
    ...equations,
    ``,
    `  annotation (uses(Modelica(version="4.1.0"), OpenIPSL(version="3.1.0")));`,
    `end ${modelName};`,
    ``,
  ];

  const declOffset = headerLines.length;
  const traceMap: Record<string, { startLine: number; endLine: number }> = {};
  for (const [k, span] of Object.entries(rawTrace)) {
    traceMap[k] = {
      startLine: declOffset + span.startIdx + 1,
      endLine: declOffset + span.endIdx + 1,
    };
  }

  const source = [...headerLines, ...declarations, ...footerLines].join("\n");

  return {
    filename,
    modelName,
    source,
    requiredLibraries: ["Modelica", "OpenIPSL"],
    signalMap,
    traceMap,
    faultBus,
    faultStartSec,
    faultClearSec,
    effectiveCase,
  };
}
