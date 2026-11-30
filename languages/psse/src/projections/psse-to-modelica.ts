// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Modelica Projection for PSS/E RAW Base Cases.
 *
 * Translates transmission grid components (buses, generators, loads, lines,
 * and transformers) from a PsseCase into standard Modelica models using
 * Modelica.Electrical.Analog components and physical parameters.
 */

import type { PsseCase } from "../types.js";

export interface PsseModelicaOptions {
  /** Model name for the generated Modelica model. */
  modelName?: string;
  /** System frequency override in Hz (defaults to case basfrq or 60.0). */
  systemFrequency?: number;
  /** Include branch shunt capacitance in the pi-model (defaults to true). */
  includeLineShunt?: boolean;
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

/**
 * Translates a PSS/E power flow case into native Modelica source code.
 */
export function psseToModelica(psseCase: PsseCase, options?: PsseModelicaOptions): string {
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
    const loadId = `load_${load.i}_${sanitizeModelicaId(load.id, String(loadIdx))}_${loadIdx}`;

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
