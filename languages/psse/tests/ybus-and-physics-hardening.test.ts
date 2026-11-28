// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import { exportActivSg2000RawString, generateActivSg2000Case } from "../src/benchmarking/activsg2000.js";
import {
  extractPowerFlowNetlist,
  normalizeXfmrImpedance,
  normalizeXfmrMag,
  normalizeXfmrTap,
} from "../src/netlist/powerflow-netlist.js";
import { psseToEmtNetlist } from "../src/projections/psse-to-pscad.js";
import { solvePowerFlow } from "../src/solver/ac-powerflow.js";
import { calculatePtdfMatrix } from "../src/solver/contingency-screener.js";
import { detectElectricalIslands, solveMultiIslandPowerFlow } from "../src/solver/island-solver.js";
import {
  CONTINGENCY_SCREENING_WGSL,
  evaluateBatchedLodfCpu,
  screenContingenciesBatchAsync,
} from "../src/solver/webgpu-contingency-screener.js";
import { BusType, type PsseCase } from "../src/types.js";

function makeBaseTwoBusCase(): PsseCase {
  const buses = new Map([
    [
      1,
      {
        i: 1,
        name: "BUS1",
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
        name: "BUS2",
        baseKv: 138.0,
        ide: BusType.PQ,
        area: 1,
        zone: 1,
        owner: 1,
        vm: 1.0,
        va: 0.0,
      },
    ],
  ]);

  return {
    header: { ic: 0, sbase: 100.0, rev: 33, xfrrat: 0, nxfrat: 0, basfrq: 60.0 },
    title1: "TEST",
    title2: "CASE",
    buses,
    loads: [
      {
        i: 2,
        id: "1",
        status: 1,
        area: 1,
        zone: 1,
        pl: 50.0,
        ql: 10.0,
        ip: 0,
        iq: 0,
        yp: 0,
        yq: 0,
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
        pg: 50.0,
        qg: 10.0,
        qt: 200.0,
        qb: -200.0,
        vs: 1.02,
        ireg: 0,
        mbase: 100.0,
        zr: 0,
        zx: 0.1,
        rt: 0,
        xt: 0,
        gtap: 1,
        stat: 1,
        rmpct: 100,
        pt: 200,
        pb: 0,
      },
    ],
    branches: [],
    transformers: [],
    areas: [],
    twoTerminalDc: [],
    vscDc: [],
    switchedShunts: [],
  };
}

test("1. Negative br.j metered-end convention works across netlist, AC PF, islands, PTDF, and EMT", () => {
  const c = makeBaseTwoBusCase();
  c.buses.get(2)!.baseKv = 230.0;
  c.branches.push({
    i: 1,
    j: -2, // Bus 2 is the metered end
    ckt: "1",
    r: 0.01,
    x: 0.05,
    b: 0.02,
    rateA: 200,
    rateB: 200,
    rateC: 200,
    gi: 0,
    bi: 0,
    gj: 0,
    bj: 0,
    st: 1,
    met: 2,
    len: 10,
  });

  const netlist = extractPowerFlowNetlist(c);
  assert.ok((netlist.ybus.b.get(0)?.get(1) ?? 0) !== 0, "Expected Ybus coupling for negative br.j");

  const islands = detectElectricalIslands(c);
  assert.equal(islands.length, 1, "Buses 1 and -2 must belong to the same island");

  const pf = solvePowerFlow(c);
  assert.equal(pf.converged, true);
  assert.equal(pf.branches.length, 1);
  assert.equal(pf.branches[0]!.fromBus, 1);
  assert.equal(pf.branches[0]!.toBus, 2);

  const multi = solveMultiIslandPowerFlow(c);
  assert.equal(multi.converged, true);
  assert.equal(multi.totalIslands, 1);

  const ptdf = calculatePtdfMatrix(c);
  assert.equal(ptdf.branches[0]!.toBus, 2);
  assert.ok(Math.abs(ptdf.getTransferFactor(1, 2, "1", 1, 2) - 1.0) < 1e-4);

  const emt = psseToEmtNetlist(c);
  assert.equal(emt.branches[0]!.toBus, "2");
});

test("2a. Transformer CW, CZ, CM normalization helpers match PSS/E physics", () => {
  // CZ=1: already pu on system base
  assert.deepEqual(normalizeXfmrImpedance(0.005, 0.08, 1, 100, 50), [0.005, 0.08]);

  // CZ=2: pu on winding MVA base -> scale by sbase / windingSbase
  const [r2, x2] = normalizeXfmrImpedance(0.005, 0.08, 2, 100, 50);
  assert.ok(Math.abs(r2 - 0.01) < 1e-12);
  assert.ok(Math.abs(x2 - 0.16) < 1e-12);

  // CZ=3: r in Watts, x is |Z| pu on winding base
  // 500_000 W on 50 MVA = 0.01 pu on 50 MVA = 0.02 pu on 100 MVA
  // |Z| = 0.10 pu on 50 MVA = 0.20 pu on 100 MVA => X = sqrt(0.20^2 - 0.02^2)
  const [r3, x3] = normalizeXfmrImpedance(500_000, 0.1, 3, 100, 50);
  assert.ok(Math.abs(r3 - 0.02) < 1e-12);
  assert.ok(Math.abs(x3 - Math.sqrt(0.2 * 0.2 - 0.02 * 0.02)) < 1e-12);

  // CW=2: windv in kV -> divide by busBaseKv
  assert.ok(Math.abs(normalizeXfmrTap(235.75, 2, 230.0) - 235.75 / 230.0) < 1e-12);
  assert.equal(normalizeXfmrTap(1.025, 1, 230.0), 1.025);

  // CM=2: mag1 in Watts on sbase, mag2 is |Y| pu on windingSbase
  const [gm, bm] = normalizeXfmrMag(100_000, 0.005, 2, 100, 50);
  assert.ok(Math.abs(gm - 0.001) < 1e-12);
  const expectedYMag = 0.005 * (50 / 100);
  assert.ok(Math.abs(bm + Math.sqrt(expectedYMag * expectedYMag - 0.001 * 0.001)) < 1e-12);
});

test("2b. 2W transformer CW=2 and CZ=2 stamp exact Ybus and solve accurately", () => {
  const c = makeBaseTwoBusCase();
  c.transformers.push({
    i: 1,
    j: 2,
    k: 0,
    ckt: "1",
    cw: 2,
    cz: 2,
    cm: 1,
    mag1: 0,
    mag2: 0,
    nmetr: 1,
    name: "TX_2W",
    stat: 1,
    r12: 0.001,
    x12: 0.05,
    sbase12: 50.0, // scaled x2 to 100 MVA => r=0.002, x=0.10
    windv1: 230.0,
    nomv1: 230.0,
    ang1: 0,
    rata1: 100,
    ratb1: 100,
    ratc1: 100,
    cod1: 0,
    cont1: 0,
    rma1: 1.1,
    rmi1: 0.9,
    vma1: 1.1,
    vmi1: 0.9,
    ntp1: 33,
    tab1: 0,
    cr1: 0,
    cx1: 0,
    cnxa1: 0,
    windv2: 138.0,
    nomv2: 138.0,
  });

  const netlist = extractPowerFlowNetlist(c);
  // With cw=2 and windv1=230, windv2=138 matching bus baseKv, effective tap = 1.0
  // Y12 = -1 / (0.002 + j0.10)
  const denom = 0.002 * 0.002 + 0.1 * 0.1;
  const expectedG12 = -0.002 / denom;
  const expectedB12 = 0.1 / denom;
  assert.ok(Math.abs((netlist.ybus.g.get(0)?.get(1) ?? 0) - expectedG12) < 1e-9);
  assert.ok(Math.abs((netlist.ybus.b.get(0)?.get(1) ?? 0) - expectedB12) < 1e-9);

  const pf = solvePowerFlow(c);
  assert.equal(pf.converged, true);
  const v2 = pf.buses.find((b) => b.busNumber === 2)!.vm;
  assert.ok(v2 > 0.95 && v2 < 1.05, `Expected realistic secondary voltage, got ${v2}`);
});

test("2c. 3W transformer performs exact star-tap Kron stamping and handles STAT=2/3/4 open windings", () => {
  const make3WCase = (stat: number): PsseCase => {
    const c = makeBaseTwoBusCase();
    c.buses.set(3, {
      i: 3,
      name: "BUS3",
      baseKv: 13.8,
      ide: BusType.PQ,
      area: 1,
      zone: 1,
      owner: 1,
      vm: 1.0,
      va: 0.0,
    });
    c.transformers.push({
      i: 1,
      j: 2,
      k: 3,
      ckt: "1",
      cw: 1,
      cz: 2,
      cm: 1,
      mag1: 0.001,
      mag2: -0.002,
      nmetr: 1,
      name: "TX_3W",
      stat,
      r12: 0.002,
      x12: 0.08,
      sbase12: 100.0,
      r23: 0.003,
      x23: 0.12,
      sbase23: 50.0, // -> 0.006, 0.24 on 100 MVA
      r31: 0.0025,
      x31: 0.1,
      sbase31: 100.0,
      windv1: 1.02,
      nomv1: 230.0,
      ang1: 30.0,
      rata1: 100,
      ratb1: 100,
      ratc1: 100,
      cod1: 0,
      cont1: 0,
      rma1: 1.1,
      rmi1: 0.9,
      vma1: 1.1,
      vmi1: 0.9,
      ntp1: 33,
      tab1: 0,
      cr1: 0,
      cx1: 0,
      cnxa1: 0,
      windv2: 1.05,
      nomv2: 138.0,
      ang2: 15.0,
      windv3: 0.95,
      nomv3: 13.8,
      ang3: -10.0,
    });
    return c;
  };

  // Closed 3W transformer: verify exact star-node Kron formula
  const full = make3WCase(1);
  const net = extractPowerFlowNetlist(full);

  const cInv = (r: number, x: number): [number, number] => {
    const d = r * r + x * x;
    return [r / d, -x / d];
  };
  const cMul = (ar: number, ai: number, br: number, bi: number): [number, number] => [
    ar * br - ai * bi,
    ar * bi + ai * br,
  ];
  const cDiv = (ar: number, ai: number, br: number, bi: number): [number, number] => {
    const d = br * br + bi * bi;
    return [(ar * br + ai * bi) / d, (ai * br - ar * bi) / d];
  };

  // r12=0.002,x12=0.08; r23=0.006,x23=0.24; r31=0.0025,x31=0.10
  const r1 = 0.5 * (0.002 + 0.0025 - 0.006);
  const x1 = 0.5 * (0.08 + 0.1 - 0.24);
  const r2 = 0.5 * (0.002 + 0.006 - 0.0025);
  const x2 = 0.5 * (0.08 + 0.24 - 0.1);
  const r3 = 0.5 * (0.006 + 0.0025 - 0.002);
  const x3 = 0.5 * (0.24 + 0.1 - 0.08);
  const y1 = cInv(r1, x1);
  const y2 = cInv(r2, x2);
  const y3 = cInv(r3, x3);
  const ySum: [number, number] = [y1[0] + y2[0] + y3[0] + 0.001, y1[1] + y2[1] + y3[1] - 0.002];

  const a1: [number, number] = [1.02 * Math.cos((30 * Math.PI) / 180), 1.02 * Math.sin((30 * Math.PI) / 180)];
  const a2: [number, number] = [1.05 * Math.cos((15 * Math.PI) / 180), 1.05 * Math.sin((15 * Math.PI) / 180)];

  // Expected Y_12 = - (Y1 * Y2) / (conj(a1) * a2 * Ysum)
  const num12 = cMul(y1[0], y1[1], y2[0], y2[1]);
  const a1StarA2 = cMul(a1[0], -a1[1], a2[0], a2[1]);
  const den12 = cMul(a1StarA2[0], a1StarA2[1], ySum[0], ySum[1]);
  const y12 = cDiv(-num12[0], -num12[1], den12[0], den12[1]);

  assert.ok(Math.abs((net.ybus.g.get(0)?.get(1) ?? 0) - y12[0]) < 1e-9);
  assert.ok(Math.abs((net.ybus.b.get(0)?.get(1) ?? 0) - y12[1]) < 1e-9);

  // STAT=2 -> winding 2 open
  const openW2 = extractPowerFlowNetlist(make3WCase(2));
  assert.equal(openW2.ybus.g.get(1)?.get(0) ?? 0, 0);
  assert.equal(openW2.ybus.b.get(1)?.get(2) ?? 0, 0);
  assert.equal(openW2.ybus.b.get(1)?.get(1) ?? 0, 0);
  assert.notEqual(openW2.ybus.b.get(0)?.get(2) ?? 0, 0);

  // STAT=3 -> winding 3 open
  const openW3 = extractPowerFlowNetlist(make3WCase(3));
  assert.equal(openW3.ybus.b.get(2)?.get(0) ?? 0, 0);
  assert.equal(openW3.ybus.b.get(2)?.get(2) ?? 0, 0);
  assert.notEqual(openW3.ybus.b.get(0)?.get(1) ?? 0, 0);

  // STAT=4 -> winding 1 open
  const openW1 = extractPowerFlowNetlist(make3WCase(4));
  assert.equal(openW1.ybus.b.get(0)?.get(1) ?? 0, 0);
  assert.equal(openW1.ybus.b.get(0)?.get(0) ?? 0, 0);
  assert.notEqual(openW1.ybus.b.get(1)?.get(2) ?? 0, 0);
});

test("3. ACTIVSg2000 sets cw=2 on 500/230 kV transformers and emits END OF FIXED SHUNT DATA", () => {
  const c = generateActivSg2000Case();
  assert.ok(c.transformers.length > 0);
  for (const t of c.transformers) {
    assert.equal(t.cw, 2, "500/230 kV kV-tap transformers must declare cw=2");
  }

  const raw = exportActivSg2000RawString(c);
  const idxLoad = raw.indexOf("0 / END OF LOAD DATA");
  const idxShunt = raw.indexOf("0 / END OF FIXED SHUNT DATA");
  const idxGen = raw.indexOf("0 / END OF GENERATOR DATA");
  assert.ok(idxLoad > 0 && idxShunt > idxLoad && idxGen > idxShunt);
});

test("4. calculatePtdfMatrix includes in-service transformers in B_bus", () => {
  // 3-bus ring: Branch 1-2 (x=0.1), Branch 2-3 (x=0.1), Transformer 1-3 (x=0.2)
  // Transfer 1 -> 3: branch path 1->2->3 has total x=0.2, transformer 1->3 has x=0.2 => 50/50 split!
  const c = makeBaseTwoBusCase();
  c.buses.get(2)!.baseKv = 230.0;
  c.buses.set(3, {
    i: 3,
    name: "BUS3",
    baseKv: 138.0,
    ide: BusType.PQ,
    area: 1,
    zone: 1,
    owner: 1,
    vm: 1.0,
    va: 0.0,
  });
  c.branches.push(
    {
      i: 1,
      j: 2,
      ckt: "1",
      r: 0,
      x: 0.1,
      b: 0,
      rateA: 100,
      rateB: 100,
      rateC: 100,
      gi: 0,
      bi: 0,
      gj: 0,
      bj: 0,
      st: 1,
      met: 1,
      len: 10,
    },
    {
      i: 2,
      j: 3,
      ckt: "1",
      r: 0,
      x: 0.1,
      b: 0,
      rateA: 100,
      rateB: 100,
      rateC: 100,
      gi: 0,
      bi: 0,
      gj: 0,
      bj: 0,
      st: 1,
      met: 1,
      len: 10,
    },
  );
  c.transformers.push({
    i: 1,
    j: 3,
    k: 0,
    ckt: "1",
    cw: 1,
    cz: 2,
    cm: 1,
    mag1: 0,
    mag2: 0,
    nmetr: 1,
    name: "TX13",
    stat: 1,
    r12: 0,
    x12: 0.1,
    sbase12: 50.0, // -> x = 0.20 pu on 100 MVA
    windv1: 1,
    nomv1: 230,
    ang1: 0,
    rata1: 100,
    ratb1: 100,
    ratc1: 100,
    cod1: 0,
    cont1: 0,
    rma1: 1.1,
    rmi1: 0.9,
    vma1: 1.1,
    vmi1: 0.9,
    ntp1: 33,
    tab1: 0,
    cr1: 0,
    cx1: 0,
    cnxa1: 0,
    windv2: 1,
    nomv2: 138,
  });

  const ptdf = calculatePtdfMatrix(c);
  const f12 = ptdf.getTransferFactor(1, 2, "1", 1, 3);
  const f23 = ptdf.getTransferFactor(2, 3, "1", 1, 3);
  assert.ok(Math.abs(f12 - 0.5) < 1e-4, `Expected 0.5 split with xfmr in B_bus, got ${f12}`);
  assert.ok(Math.abs(f23 - 0.5) < 1e-4, `Expected 0.5 split with xfmr in B_bus, got ${f23}`);
});

test("5. WebGPU/CPU batched LODF preserves signs for counter-flow relief", async () => {
  assert.ok(!CONTINGENCY_SCREENING_WGSL.includes("abs(lodfMatrix"));
  assert.ok(!CONTINGENCY_SCREENING_WGSL.includes("abs(lodf_12)"));
  assert.ok(!CONTINGENCY_SCREENING_WGSL.includes("abs(lodf_21)"));

  // Branch 0 has +60 MW, Branch 1 has -80 MW (counter-flow), LODF_{1,0} = +0.5 => postFlow = |-80 + 0.5*60| = 50 MW (50%, NOT 110%)
  const baseFlows = new Float64Array([60.0, -80.0, 20.0]);
  const ratings = new Float64Array([100.0, 100.0, 100.0]);
  const lodfMat = new Float64Array([-1.0, 0.5, 0.5, 0.5, -1.0, 0.5, 0.5, 0.5, -1.0]);
  const pairs = new Int32Array([0, -1]);

  const metrics = evaluateBatchedLodfCpu(baseFlows, ratings, lodfMat, pairs, 100.0);
  // Branch 1 post = 50%, Branch 2 post = |20 + 0.5*60| = 50% => maxLoadingPct = 50%, overloads = 0
  assert.ok(Math.abs(metrics[1]! - 50.0) < 1e-6, `Expected 50% max loading due to counter-flow, got ${metrics[1]}`);
  assert.equal(metrics[2], 0, "Counter-flow should not cause a false overload");

  // Also verify screenContingenciesBatchAsync runs cleanly on a ring case
  const c = makeBaseTwoBusCase();
  c.buses.get(2)!.baseKv = 230.0;
  c.buses.set(3, {
    i: 3,
    name: "BUS3",
    baseKv: 230.0,
    ide: BusType.PQ,
    area: 1,
    zone: 1,
    owner: 1,
    vm: 1.0,
    va: 0.0,
  });
  c.branches.push(
    {
      i: 1,
      j: 2,
      ckt: "1",
      r: 0.01,
      x: 0.05,
      b: 0,
      rateA: 100,
      rateB: 100,
      rateC: 100,
      gi: 0,
      bi: 0,
      gj: 0,
      bj: 0,
      st: 1,
      met: 1,
      len: 10,
    },
    {
      i: 2,
      j: 3,
      ckt: "1",
      r: 0.01,
      x: 0.05,
      b: 0,
      rateA: 100,
      rateB: 100,
      rateC: 100,
      gi: 0,
      bi: 0,
      gj: 0,
      bj: 0,
      st: 1,
      met: 1,
      len: 10,
    },
    {
      i: 1,
      j: 3,
      ckt: "1",
      r: 0.01,
      x: 0.05,
      b: 0,
      rateA: 100,
      rateB: 100,
      rateC: 100,
      gi: 0,
      bi: 0,
      gj: 0,
      bj: 0,
      st: 1,
      met: 1,
      len: 10,
    },
  );
  const rep = await screenContingenciesBatchAsync(
    c,
    [{ id: "C1", name: "Trip 1-2", events: [{ type: "trip_branch", fromBus: 1, toBus: 2, ckt: "1" }] }],
    { preferCpu: true },
  );
  assert.equal(rep.totalEvaluated, 1);
});

test("6. psseToEmtNetlist emits separate parallel R, L, C shunts for loads, fixedShunts, and switchedShunts", () => {
  const c = makeBaseTwoBusCase();
  c.loads = [
    // Pure P load (ql=0): must emit ONLY R branch with L=0, C=0
    {
      i: 2,
      id: "1",
      status: 1,
      area: 1,
      zone: 1,
      pl: 100,
      ql: 0,
      ip: 0,
      iq: 0,
      yp: 0,
      yq: 0,
      owner: 1,
      scale: 1,
      intrct: 0,
    },
    // Capacitive Q load (ql<0): must emit R + C
    {
      i: 2,
      id: "2",
      status: 1,
      area: 1,
      zone: 1,
      pl: 50,
      ql: -20,
      ip: 0,
      iq: 0,
      yp: 0,
      yq: 0,
      owner: 1,
      scale: 1,
      intrct: 0,
    },
    // Inductive Q load (ql>0): must emit R + L
    {
      i: 1,
      id: "3",
      status: 1,
      area: 1,
      zone: 1,
      pl: 40,
      ql: 15,
      ip: 0,
      iq: 0,
      yp: 0,
      yq: 0,
      owner: 1,
      scale: 1,
      intrct: 0,
    },
  ];
  c.fixedShunts = [
    { i: 2, id: "1", status: 1, gl: 10, bl: 25 },
    { i: 1, id: "2", status: 1, gl: 0, bl: -30 },
  ];
  c.switchedShunts = [
    {
      i: 2,
      modsw: 1,
      adjm: 0,
      stat: 1,
      vswhi: 1.05,
      vswlo: 0.95,
      swrem: 0,
      rmpct: 100,
      rmidnt: "",
      binit: 15,
      n1: 1,
      b1: 5,
    },
  ];

  const emt = psseToEmtNetlist(c);
  // Load 1 (R) + Load 2 (R, C) + Load 3 (R, L) + FixedShunt 1 (R, C) + FixedShunt 2 (L) + SwitchedShunt (C) = 9
  assert.equal(emt.loads.length, 9);

  const l1R = emt.loads.find((x) => x.id === "LOAD_2_1_R");
  assert.ok(l1R);
  assert.equal(l1R.toBus, "GND");
  assert.ok(Math.abs(l1R.resistanceOhm - (138 * 138) / 100) < 1e-6);
  assert.equal(l1R.inductanceH, 0);
  assert.equal(l1R.capacitanceF, 0);

  assert.equal(
    emt.loads.find((x) => x.id === "LOAD_2_1_L"),
    undefined,
    "ql=0 must not emit L branch",
  );

  const l2C = emt.loads.find((x) => x.id === "LOAD_2_2_C");
  assert.ok(l2C);
  assert.equal(l2C.resistanceOhm, 0);
  assert.equal(l2C.inductanceH, 0);
  assert.ok(l2C.capacitanceF > 0);

  const l3L = emt.loads.find((x) => x.id === "LOAD_1_3_L");
  assert.ok(l3L);
  assert.equal(l3L.resistanceOhm, 0);
  assert.ok(l3L.inductanceH > 0);
  assert.equal(l3L.capacitanceF, 0);

  const fs1C = emt.loads.find((x) => x.id === "FSHUNT_2_1_C");
  assert.ok(fs1C && fs1C.capacitanceF > 0 && fs1C.resistanceOhm === 0);

  const fs2L = emt.loads.find((x) => x.id === "FSHUNT_1_2_L");
  assert.ok(fs2L && fs2L.inductanceH > 0 && fs2L.resistanceOhm === 0);

  const swC = emt.loads.find((x) => x.id === "SWSHUNT_2_1_C");
  assert.ok(swC && swC.capacitanceF > 0);
});
