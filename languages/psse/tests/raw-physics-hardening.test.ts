// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyImpedanceCorrectionFactor,
  BusType,
  extractPowerFlowNetlist,
  interpolateImpedanceCorrection,
  lintPsse,
  parseRaw,
  solvePowerFlow,
  writeRaw,
  type PsseCase,
} from "../src/index.js";

function makeTwoBusXfmrCase(opts?: {
  windv1?: number;
  windv2?: number;
  ang1?: number;
  cod1?: number;
  tab1?: number;
}): PsseCase {
  return {
    header: { ic: 0, sbase: 100.0, rev: 33, xfrrat: 0, nxfrat: 0, basfrq: 60.0 },
    title1: "XFMR IMPEDANCE CORRECTION TEST",
    title2: "LINE 2",
    buses: new Map([
      [
        1,
        {
          i: 1,
          name: "SLACK",
          baseKv: 230.0,
          ide: BusType.Swing,
          area: 1,
          zone: 1,
          owner: 1,
          vm: 1.02,
          va: 0.0,
        },
      ],
      [
        2,
        {
          i: 2,
          name: "LOAD",
          baseKv: 138.0,
          ide: BusType.PQ,
          area: 1,
          zone: 1,
          owner: 1,
          vm: 1.0,
          va: 0.0,
        },
      ],
    ]),
    loads: [
      {
        i: 2,
        id: "1",
        status: 1,
        area: 1,
        zone: 1,
        pl: 80.0,
        ql: 30.0,
        ip: 0.0,
        iq: 0.0,
        yp: 0.0,
        yq: 0.0,
        owner: 1,
        scale: 1,
        intrct: 0,
      },
    ],
    fixedShunts: [],
    generators: [
      {
        i: 1,
        id: "1",
        pg: 80.0,
        qg: 30.0,
        qt: 500.0,
        qb: -500.0,
        vs: 1.02,
        ireg: 0,
        mbase: 100.0,
        zr: 0.0,
        zx: 0.2,
        rt: 0.0,
        xt: 0.0,
        gtap: 1.0,
        stat: 1,
        rmpct: 100.0,
        pt: 500.0,
        pb: 0.0,
      },
    ],
    branches: [],
    transformers: [
      {
        i: 1,
        j: 2,
        k: 0,
        ckt: "1",
        cw: 1,
        cz: 1,
        cm: 1,
        mag1: 0.0,
        mag2: 0.0,
        nmetr: 1,
        name: "T1",
        stat: 1,
        r12: 0.005,
        x12: 0.1,
        sbase12: 100.0,
        windv1: opts?.windv1 ?? 1.05,
        nomv1: 230.0,
        ang1: opts?.ang1 ?? 0.0,
        rata1: 200.0,
        ratb1: 200.0,
        ratc1: 200.0,
        cod1: opts?.cod1 ?? 0,
        cont1: 0,
        rma1: 1.15,
        rmi1: 0.85,
        vma1: 1.1,
        vmi1: 0.9,
        ntp1: 33,
        tab1: opts?.tab1 ?? 1,
        cr1: 0.0,
        cx1: 0.0,
        cnxa1: 0.0,
        windv2: opts?.windv2 ?? 1.0,
        nomv2: 138.0,
      },
    ],
    areas: [],
    twoTerminalDc: [],
    vscDc: [],
    switchedShunts: [],
  };
}

describe("PSS/E RAW Physics Hardening (Section 9, Section 11, ZIP Loads)", () => {
  it("parses and round-trips v33 multi-line Section 9 impedance correction tables and v35 complex tables while preserving legacy Section 9->16 heuristic", () => {
    const rawV33 = `0, 100.0, 33, 0, 1, 60.0 / V33 IMPEDANCE CORRECTION TEST
TITLE 1
TITLE 2
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.00, 0.0
2, 'LOAD ', 138.0, 1, 1, 1, 1, 1.00, 0.0
0 / END OF BUS DATA
2, '1 ', 1, 1, 1, 50.0, 10.0, 0, 0, 0, 0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 50.0, 0.0, 200.0, -200.0, 1.0, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 200.0, 0.0
0 / END OF GENERATOR DATA
0 / END OF BRANCH DATA
1, 2, 0, '1 ', 1, 1, 1, 0.0, 0.0, 1, 'T1', 1
0.005, 0.10, 100.0
1.05, 230.0, 0.0, 200.0, 200.0, 200.0, 0, 0, 1.15, 0.85, 1.1, 0.9, 33, 1, 0.0, 0.0, 0.0
1.0, 138.0
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / BEGIN IMPEDANCE CORRECTION DATA
1, 0.85, 1.40, 0.90, 1.25, 0.95, 1.10, 1.00, 1.00, 1.05, 1.15, 1.10, 1.30
   1.15, 1.50, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0
2, -30.0, 1.30, 0.0, 1.00, 30.0, 1.30
0 / END OF IMPEDANCE CORRECTION DATA
0 / BEGIN SWITCHED SHUNT DATA
0 / END OF SWITCHED SHUNT DATA
Q
`;
    const parsedV33 = parseRaw(rawV33);
    assert.equal(parsedV33.impedanceCorrections?.length, 2);
    const t1 = parsedV33.impedanceCorrections![0]!;
    assert.equal(t1.i, 1);
    assert.equal(t1.points.length, 7, "Should merge 2-line continuation and trim trailing 0,0 padding");
    assert.deepEqual(t1.points[0], { t: 0.85, f: 1.4 });
    assert.deepEqual(t1.points[6], { t: 1.15, f: 1.5 });

    const t2 = parsedV33.impedanceCorrections![1]!;
    assert.equal(t2.i, 2);
    assert.equal(t2.points.length, 3);
    assert.deepEqual(t2.points[1], { t: 0.0, f: 1.0 });

    // Round-trip through writeRaw (v33)
    const writtenV33 = writeRaw(parsedV33);
    const reparsedV33 = parseRaw(writtenV33);
    assert.equal(reparsedV33.impedanceCorrections?.length, 2);
    assert.equal(reparsedV33.impedanceCorrections![0]!.points.length, 7);
    assert.ok(Math.abs(reparsedV33.impedanceCorrections![0]!.points[6]!.f - 1.5) < 1e-4);
    assert.equal(reparsedV33.impedanceCorrections![1]!.points.length, 3);

    // v35 complex impedance correction format (I, T1, Re(F1), Im(F1), ...) + multi-row table
    const rawV35 = `0, 100.0, 35, 0, 1, 60.0 / V35 COMPLEX IMPEDANCE CORRECTION
TITLE 1
TITLE 2
1, 'SLACK', 230.0, 3, 1, 1, 1, 1.00, 0.0, 1.1, 0.9, 1.1, 0.9
2, 'LOAD ', 138.0, 1, 1, 1, 1, 1.00, 0.0, 1.1, 0.9, 1.1, 0.9
0 / END OF BUS DATA
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
0 / END OF GENERATOR DATA
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / BEGIN IMPEDANCE CORRECTION DATA
@! I, T1, Re(F1), Im(F1), T2, Re(F2), Im(F2)
1, 0.90, 1.20, 0.05, 1.00, 1.00, 0.00
1, 1.10, 1.25, -0.04
0 / END OF IMPEDANCE CORRECTION DATA
Q
`;
    const parsedV35 = parseRaw(rawV35);
    assert.equal(parsedV35.impedanceCorrections?.length, 1);
    assert.equal(parsedV35.impedanceCorrections![0]!.points.length, 3);
    assert.deepEqual(parsedV35.impedanceCorrections![0]!.points[0], { t: 0.9, f: 1.2, fImag: 0.05 });
    assert.deepEqual(parsedV35.impedanceCorrections![0]!.points[2], { t: 1.1, f: 1.25, fImag: -0.04 });

    const writtenV35 = writeRaw(parsedV35, { rev: 35 });
    const reparsedV35 = parseRaw(writtenV35);
    assert.equal(reparsedV35.impedanceCorrections?.length, 1);
    assert.equal(reparsedV35.impedanceCorrections![0]!.points.length, 3);
    assert.ok(Math.abs((reparsedV35.impedanceCorrections![0]!.points[2]!.fImag ?? 0) + 0.04) < 1e-4);

    // Legacy compact v32 fixture jumping directly from END OF VSC DC DATA to Switched Shunt
    const legacyCompact = `0, 100.0, 32, 0, 1, 60.0
LEGACY
COMPACT
1, 'B1', 230.0, 3, 1, 1, 1, 1.0, 0.0
0 / END OF BUS DATA
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
0 / END OF GENERATOR DATA
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
1, 1, 0, 1, 1.05, 0.95, 0, 100.0, '', 25.0, 2, 12.5
0 / END OF SWITCHED SHUNT DATA
Q
`;
    const parsedCompact = parseRaw(legacyCompact);
    assert.equal(parsedCompact.impedanceCorrections, undefined);
    assert.equal(parsedCompact.switchedShunts.length, 1);
    assert.equal(parsedCompact.switchedShunts[0]!.binit, 25.0);
  });

  it("applies piecewise-linear ImpedanceCorrectionRecord scaling to Ybus and AC power flow for 2W tap, phase-shifter, and 3W star legs", () => {
    // 1. Direct interpolation & complex factor check
    const tbl = {
      i: 1,
      points: [
        { t: 1.1, f: 1.6, fImag: 0.1 },
        { t: 0.9, f: 1.2, fImag: 0.0 },
        { t: 1.0, f: 1.0, fImag: 0.0 },
      ],
    };
    const mid = interpolateImpedanceCorrection(tbl, 1.05);
    assert.ok(Math.abs(mid.re - 1.3) < 1e-12);
    assert.ok(Math.abs(mid.im - 0.05) < 1e-12);
    assert.ok(Math.abs(interpolateImpedanceCorrection(tbl, 0.8).re - 1.2) < 1e-12, "Clamp low");
    assert.ok(Math.abs(interpolateImpedanceCorrection(tbl, 1.25).re - 1.6) < 1e-12, "Clamp high");

    const [rScaled, xScaled] = applyImpedanceCorrectionFactor(0.01, 0.1, { re: 1.5, im: 0.0 });
    assert.ok(Math.abs(rScaled - 0.015) < 1e-12);
    assert.ok(Math.abs(xScaled - 0.15) < 1e-12);

    // 2. 2W transformer tap ratio (windv1/windv2 = 1.05 => interpolated factor = 1.5x)
    const cNoTab = makeTwoBusXfmrCase({ windv1: 1.05, windv2: 1.0, tab1: 0 });
    const cWithTab = makeTwoBusXfmrCase({ windv1: 1.05, windv2: 1.0, tab1: 1 });
    cWithTab.impedanceCorrections = [
      {
        i: 1,
        points: [
          { t: 1.0, f: 1.0 },
          { t: 1.1, f: 2.0 },
        ],
      },
    ];

    const netBase = extractPowerFlowNetlist(cNoTab);
    const netCorr = extractPowerFlowNetlist(cWithTab);

    // At tap=1.05, f=1.5 => Z = 1.5 * Z_base => Y12 = Y12_base / 1.5
    const b12Base = netBase.ybus.b.get(0)!.get(1)!;
    const b12Corr = netCorr.ybus.b.get(0)!.get(1)!;
    assert.ok(Math.abs(b12Corr - b12Base / 1.5) < 1e-9, `Expected Y12 scaled by 1/1.5: ${b12Corr} vs ${b12Base / 1.5}`);

    const solBase = solvePowerFlow(cNoTab, { tolerance: 1e-10, adjustTaps: false });
    const solCorr = solvePowerFlow(cWithTab, { tolerance: 1e-10, adjustTaps: false });
    assert.equal(solBase.converged, true);
    assert.equal(solCorr.converged, true);

    // Higher series impedance produces larger voltage drop and larger angle spread
    const v2Base = solBase.buses.find((b) => b.busNumber === 2)!.vm;
    const v2Corr = solCorr.buses.find((b) => b.busNumber === 2)!.vm;
    assert.ok(v2Corr < v2Base - 0.01, `Expected lower V2 under 1.5x impedance: ${v2Corr} vs ${v2Base}`);

    // Verify nodal power injection matches transformer branch flow (consistency between Ybus & computeTransformerBranchFlows)
    const xfFlow = solCorr.branches[0]!;
    const slackBus = solCorr.buses.find((b) => b.busNumber === 1)!;
    const loadBus = solCorr.buses.find((b) => b.busNumber === 2)!;
    assert.ok(Math.abs(xfFlow.pFromMw - slackBus.pgMw) < 1e-6);
    assert.ok(Math.abs(xfFlow.qFromMvar - slackBus.qgMvar) < 1e-6);
    assert.ok(Math.abs(xfFlow.pToMw + loadBus.plMw) < 1e-6);
    assert.ok(Math.abs(xfFlow.qToMvar + loadBus.qlMvar) < 1e-6);

    // 3. Phase-shifter (cod1 = 3, ang1 = 15 deg => table lookup at 15.0 deg -> factor 2.0)
    const cPs = makeTwoBusXfmrCase({ windv1: 1.0, windv2: 1.0, ang1: 15.0, cod1: 3, tab1: 2 });
    cPs.impedanceCorrections = [
      {
        i: 2,
        points: [
          { t: -30.0, f: 3.0 },
          { t: 0.0, f: 1.0 },
          { t: 30.0, f: 3.0 },
        ],
      },
    ];
    const netPs = extractPowerFlowNetlist(cPs);
    const y12MagBase = Math.hypot(
      extractPowerFlowNetlist(makeTwoBusXfmrCase({ windv1: 1.0, windv2: 1.0, ang1: 15.0, cod1: 3, tab1: 0 }))
        .ybus.g.get(0)!
        .get(1)!,
      extractPowerFlowNetlist(makeTwoBusXfmrCase({ windv1: 1.0, windv2: 1.0, ang1: 15.0, cod1: 3, tab1: 0 }))
        .ybus.b.get(0)!
        .get(1)!,
    );
    const y12MagPs = Math.hypot(netPs.ybus.g.get(0)!.get(1)!, netPs.ybus.b.get(0)!.get(1)!);
    assert.ok(Math.abs(y12MagPs - y12MagBase / 2.0) < 1e-9, "Phase shifter at 15 deg should scale |Y12| by 1/2.0");

    // 4. 3-winding transformer with tab1, tab2, tab3 scaling star legs
    const c3w = makeTwoBusXfmrCase();
    c3w.buses.set(3, {
      i: 3,
      name: "TERT",
      baseKv: 13.8,
      ide: BusType.PQ,
      area: 1,
      zone: 1,
      owner: 1,
      vm: 1.0,
      va: 0.0,
    });
    c3w.loads.push({
      i: 3,
      id: "1",
      status: 1,
      area: 1,
      zone: 1,
      pl: 20.0,
      ql: 5.0,
      ip: 0,
      iq: 0,
      yp: 0,
      yq: 0,
      owner: 1,
      scale: 1,
      intrct: 0,
    });
    c3w.transformers = [
      {
        ...c3w.transformers[0]!,
        k: 3,
        r12: 0.002,
        x12: 0.08,
        r23: 0.002,
        x23: 0.08,
        sbase23: 100.0,
        r31: 0.002,
        x31: 0.08,
        sbase31: 100.0,
        windv1: 1.05,
        ang1: 0.0,
        tab1: 1,
        windv2: 1.0,
        ang2: 0.0,
        tab2: 0,
        windv3: 0.95,
        ang3: 0.0,
        tab3: 3,
      },
    ];
    c3w.impedanceCorrections = [
      {
        i: 1,
        points: [
          { t: 1.0, f: 1.0 },
          { t: 1.05, f: 1.5 },
        ],
      },
      {
        i: 3,
        points: [
          { t: 0.95, f: 2.0 },
          { t: 1.0, f: 1.0 },
        ],
      },
    ];
    const sol3w = solvePowerFlow(c3w, { tolerance: 1e-10, adjustTaps: false });
    assert.equal(sol3w.converged, true);
    assert.equal(sol3w.branches.length, 3);
    // Conservation of power across 3W star legs: sum(pFromMw) === total loss (no mag loss)
    const sumWindingP = sol3w.branches.reduce((acc, b) => acc + b.pFromMw, 0);
    const slack3w = sol3w.buses.find((b) => b.busNumber === 1)!;
    const load2 = sol3w.buses.find((b) => b.busNumber === 2)!;
    const load3 = sol3w.buses.find((b) => b.busNumber === 3)!;
    assert.ok(Math.abs(sumWindingP - (slack3w.pgMw - load2.plMw - load3.plMw)) < 1e-5);
  });

  it("parses, round-trips, and validates Section 11 Multi-Section Line records", () => {
    const rawMulti = `0, 100.0, 33, 0, 1, 60.0 / MULTI-SECTION LINE TEST
TITLE 1
TITLE 2
1, 'FROM ', 230.0, 3, 1, 1, 1, 1.0, 0.0
2, 'DUM1 ', 230.0, 1, 1, 1, 1, 1.0, 0.0
3, 'DUM2 ', 230.0, 1, 1, 1, 1, 1.0, 0.0
4, 'TO   ', 230.0, 1, 1, 1, 1, 1.0, 0.0
0 / END OF BUS DATA
4, '1 ', 1, 1, 1, 40.0, 10.0, 0, 0, 0, 0, 1, 1, 0
0 / END OF LOAD DATA
0 / END OF FIXED SHUNT DATA
1, '1 ', 40.0, 0.0, 100.0, -100.0, 1.0, 0, 100.0, 0.0, 0.2, 0.0, 0.0, 1.0, 1, 100.0, 100.0, 0.0
0 / END OF GENERATOR DATA
1, 2, '1 ', 0.005, 0.02, 0.01, 200.0, 200.0, 200.0, 0, 0, 0, 0, 1, 1, 1.0
2, 3, '1 ', 0.005, 0.02, 0.01, 200.0, 200.0, 200.0, 0, 0, 0, 0, 1, 1, 1.0
3, 4, '1 ', 0.005, 0.02, 0.01, 200.0, 200.0, 200.0, 0, 0, 0, 0, 1, 1, 1.0
0 / END OF BRANCH DATA
0 / END OF TRANSFORMER DATA
0 / END OF AREA DATA
0 / END OF TWO-TERMINAL DC DATA
0 / END OF VSC DC DATA
0 / BEGIN MULTI-SECTION LINE DATA
1, 4, '&1', 2, 2, 3, 0, 0, 0
0 / END OF MULTI-SECTION LINE DATA
Q
`;
    const parsed = parseRaw(rawMulti);
    assert.equal(parsed.multiSectionLines?.length, 1);
    const ms = parsed.multiSectionLines![0]!;
    assert.equal(ms.i, 1);
    assert.equal(ms.j, 4);
    assert.equal(ms.id, "&1");
    assert.equal(ms.met, 2);
    assert.deepEqual(ms.dummies, [2, 3]);

    // Round-trip via writeRaw (v33 and v35)
    const reparsed33 = parseRaw(writeRaw(parsed, { rev: 33 }));
    assert.equal(reparsed33.multiSectionLines?.length, 1);
    assert.deepEqual(reparsed33.multiSectionLines![0]!.dummies, [2, 3]);
    assert.equal(reparsed33.multiSectionLines![0]!.met, 2);
    assert.equal(reparsed33.multiSectionLines![0]!.id, "&1");

    const reparsed35 = parseRaw(writeRaw(parsed, { rev: 35 }));
    assert.equal(reparsed35.multiSectionLines?.length, 1);
    assert.deepEqual(reparsed35.multiSectionLines![0]!.dummies, [2, 3]);

    // Validation & AC PF clean
    const diags = lintPsse(parsed, { tier: "fast" }).filter((d) => d.severity === "error");
    assert.equal(diags.length, 0, `Unexpected fast lint errors: ${JSON.stringify(diags)}`);
    const sol = solvePowerFlow(parsed);
    assert.equal(sol.converged, true);
  });

  it("achieves quadratic NR convergence with mixed ZIP loads (both dense and sparse paths) and handles PQBRAK low-voltage rolloff", () => {
    // 1. Mixed ZIP load on 2-bus (dense NR) and 15-bus radial/mesh (sparse NR, nVars >= 24)
    const makeSparseZipCase = (): PsseCase => {
      const buses = new Map<number, PsseCase["buses"] extends Map<number, infer V> ? V : never>();
      const loads: PsseCase["loads"] = [];
      const branches: PsseCase["branches"] = [];
      for (let b = 1; b <= 15; b++) {
        buses.set(b, {
          i: b,
          name: `BUS${b}`,
          baseKv: 138.0,
          ide: b === 1 ? BusType.Swing : BusType.PQ,
          area: 1,
          zone: 1,
          owner: 1,
          vm: 1.0,
          va: 0.0,
        });
        if (b > 1) {
          loads.push({
            i: b,
            id: "1",
            status: 1,
            area: 1,
            zone: 1,
            pl: 10.0,
            ql: 4.0,
            ip: 8.0,
            iq: 3.0,
            yp: 12.0,
            yq: 5.0, // capacitive YQ > 0 => Q_load = ql + iq*V - yq*V^2
            owner: 1,
            scale: 1,
            intrct: 0,
          });
          branches.push({
            i: b - 1,
            j: b,
            ckt: "1",
            r: 0.005,
            x: 0.025,
            b: 0.01,
            rateA: 400.0,
            rateB: 400.0,
            rateC: 400.0,
            gi: 0,
            bi: 0,
            gj: 0,
            bj: 0,
            st: 1,
            met: 1,
            len: 5.0,
          });
        }
      }
      // Tie loop to stiffen mesh
      branches.push({
        i: 1,
        j: 15,
        ckt: "1",
        r: 0.01,
        x: 0.05,
        b: 0.02,
        rateA: 400.0,
        rateB: 400.0,
        rateC: 400.0,
        gi: 0,
        bi: 0,
        gj: 0,
        bj: 0,
        st: 1,
        met: 1,
        len: 10.0,
      });
      return {
        header: { ic: 0, sbase: 100.0, rev: 33, xfrrat: 0, nxfrat: 0, basfrq: 60.0 },
        title1: "SPARSE ZIP QUADRATIC CONVERGENCE",
        title2: "",
        buses,
        loads,
        fixedShunts: [],
        generators: [
          {
            i: 1,
            id: "1",
            pg: 350.0,
            qg: 50.0,
            qt: 500.0,
            qb: -500.0,
            vs: 1.0,
            ireg: 0,
            mbase: 100.0,
            zr: 0,
            zx: 0.2,
            rt: 0,
            xt: 0,
            gtap: 1,
            stat: 1,
            rmpct: 100,
            pt: 500,
            pb: 0,
          },
        ],
        branches,
        transformers: [],
        areas: [],
        twoTerminalDc: [],
        vscDc: [],
        switchedShunts: [],
      };
    };

    const sparseCase = makeSparseZipCase();
    const residuals: number[] = [];
    const sparseSol = solvePowerFlow(sparseCase, {
      tolerance: 1e-12,
      maxIterations: 15,
      onIteration: (info) => residuals.push(info.maxMismatchPu),
    });

    assert.equal(sparseSol.converged, true);
    assert.ok(residuals.length >= 3 && residuals.length <= 6, `Expected fast quadratic NR, got residuals=${residuals}`);
    // Verify quadratic residual decay: r_{k+1} <= C * r_k^2 (or strictly faster than linear 0.1x per step)
    for (let k = 0; k < residuals.length - 1; k++) {
      const rCur = residuals[k]!;
      const rNext = residuals[k + 1]!;
      if (rCur < 0.2 && rNext > 1e-12) {
        assert.ok(rNext < 2.0 * rCur * rCur + 1e-13, `Expected quadratic drop at iter ${k}: ${rCur} -> ${rNext}`);
      }
    }

    // Verify exact ZIP load formula on every PQ bus
    for (const b of sparseSol.buses) {
      if (b.type !== "PQ") continue;
      const v = b.vm;
      const expectedP = 10.0 + 8.0 * v + 12.0 * v * v;
      const expectedQ = 4.0 + 3.0 * v - 5.0 * v * v;
      assert.ok(Math.abs(b.plMw - expectedP) < 1e-8);
      assert.ok(Math.abs(b.qlMvar - expectedQ) < 1e-8);
    }

    // Verify Fast Decoupled PF also converges to identical operating point
    const fdpfSol = solvePowerFlow(sparseCase, { algorithm: "fast_decoupled", tolerance: 1e-8, maxIterations: 30 });
    assert.equal(fdpfSol.converged, true);
    for (let k = 0; k < sparseSol.buses.length; k++) {
      assert.ok(Math.abs(fdpfSol.buses[k]!.vm - sparseSol.buses[k]!.vm) < 1e-6);
    }

    // 2. Low-voltage PQBRAK rolloff with custom pqbrak=0.7 vs default 0.5
    const sagCase = makeTwoBusXfmrCase({ windv1: 1.0, windv2: 1.0, tab1: 0 });
    sagCase.transformers[0]!.r12 = 0.05;
    sagCase.transformers[0]!.x12 = 0.35;
    sagCase.loads[0]!.pl = 110.0;
    sagCase.loads[0]!.ql = 60.0;
    sagCase.loads[0]!.ip = 25.0;
    sagCase.loads[0]!.iq = 15.0;
    sagCase.loads[0]!.yp = 10.0;
    sagCase.loads[0]!.yq = -5.0;

    const sagResiduals: number[] = [];
    const sagSol70 = solvePowerFlow(sagCase, {
      tolerance: 1e-10,
      maxIterations: 25,
      pqbrak: 0.7,
      adjustTaps: false,
      onIteration: (info) => sagResiduals.push(info.maxMismatchPu),
    });
    assert.equal(sagSol70.converged, true, `PQBRAK=0.7 deep-sag ZIP case must converge`);
    const vSag = sagSol70.buses.find((b) => b.busNumber === 2)!.vm;
    assert.ok(vSag < 0.7 * 0.96, `Expected bus voltage in PQBRAK rolloff zone (< 0.672 pu), got ${vSag}`);
    // Verify quadratic constant-Z rolloff formula P_load = g_eq * V^2
    const gEqP = (110.0 + 25.0 * 0.7 + 10.0 * 0.7 * 0.7) / (0.7 * 0.7);
    const gEqQ = (60.0 + 15.0 * 0.7 - -5.0 * 0.7 * 0.7) / (0.7 * 0.7);
    const loadBus70 = sagSol70.buses.find((b) => b.busNumber === 2)!;
    assert.ok(Math.abs(loadBus70.plMw - gEqP * vSag * vSag) < 1e-5);
    assert.ok(Math.abs(loadBus70.qlMvar - gEqQ * vSag * vSag) < 1e-5);
  });
});
