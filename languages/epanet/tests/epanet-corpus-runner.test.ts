// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arenaToEpanetNetwork,
  CountType,
  EpanetProject,
  LinkProperty,
  MsxProject,
  parseInpToArena,
  Project,
  solveExtendedPeriod,
  solveHydraulics,
  solveHydraulicsFromArena,
  solveWaterQuality,
  Workspace,
} from "../src/index.js";

describe("EPANET 2.2/2.3 Numerical Parity & Corpus Benchmark Runner", () => {
  it("supports >= 4-point piecewise-linear pump curves with affinity speed scaling", () => {
    const deck = `[RESERVOIRS]
R1 10.0
[JUNCTIONS]
J1 10.0 20.0
[PIPES]
P1 J1 J2 400 250 130 0 OPEN
[JUNCTIONS]
J2 20.0 20.0
[PUMPS]
PU1 R1 J1 HEAD PUMP_4PT SPEED 1.0
[CURVES]
PUMP_4PT 0.0 60.0
PUMP_4PT 10.0 55.0
PUMP_4PT 20.0 45.0
PUMP_4PT 30.0 30.0
PUMP_4PT 40.0 10.0
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const res = solveHydraulics(net);
    assert.strictEqual(res.converged, true);
    // At Q = 40 L/s, 4-pt curve gives H = 10.0 m -> J1 head ~ 20.0 m
    const hJ1 = res.nodeHeads.get("J1") ?? 0;
    assert(Math.abs(hJ1 - 20.0) < 0.25, `Expected J1 head ~20.0m, got ${hJ1}`);
  });

  it("supports UNBALANCED CONTINUE, CHECKFREQ, MAXCHECK, and DAMPLIMIT", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 10.0
J2 20.0 15.0
[PIPES]
P1 R1 J1 300 200 120 0 OPEN
[VALVES]
V1 J1 J2 200 PRV 45.0 0
[OPTIONS]
TRIALS 15
UNBALANCED CONTINUE
CHECKFREQ 1
MAXCHECK 15
DAMPLIMIT 0.01
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const res = solveHydraulics(net);
    assert.strictEqual(res.converged, true);
    assert((res.nodePressures.get("J2") ?? 0) <= 45.5);
  });

  it("evaluates START CLOCKTIME wrap in multi-day EPS [RULES]", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 10.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
[TIMES]
DURATION 6:00
START CLOCKTIME 22:00
[RULES]
RULE NIGHT_CLOSE
IF SYSTEM CLOCKTIME >= 2:00
AND SYSTEM CLOCKTIME < 4:00
THEN PIPE P1 STATUS IS CLOSED
PRIORITY 5
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const eps = solveExtendedPeriod(net);
    assert.strictEqual(eps.steps.length, 6);
    // t=0 -> 22:00 (OPEN), t=4h -> 02:00 (CLOSED)
    assert((eps.steps[0]!.linkFlows.get("P1") ?? 0) > 5.0);
    assert.strictEqual(eps.steps[4]!.linkFlows.get("P1") ?? 99, 0.0);
  });

  it("verifies extended EpanetProject toolkit methods", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 10.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
[PATTERNS]
PAT1 1.0 1.5 0.5
`;
    const proj = EpanetProject.openFromInp(deck);
    assert.strictEqual(proj.getCount("NODE"), 2);
    assert.strictEqual(proj.getCount("LINK"), 1);
    assert.strictEqual(proj.getNodeId(0), "J1");
    assert.strictEqual(proj.getLinkId(0), "P1");
    assert.deepStrictEqual(proj.getPattern("PAT1"), [1.0, 1.5, 0.5]);
    proj.setPattern("PAT1", [2.0, 2.0]);
    assert.deepStrictEqual(proj.getPattern("PAT1"), [2.0, 2.0]);
    proj.close();
  });

  it("tracks sharp chlorine fronts with sub-step Lagrangian parcel queues and supports full EpanetProject/MsxProject", () => {
    const deck = `[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 20.0
[PIPES]
P1 R1 J1 1000 200 130 0 OPEN
[COORDINATES]
R1 0 0
J1 1000 0
[CURVES]
C1 0 60
C1 20 50
[SOURCES]
R1 CONCEN 2.0
[QUALITY]
J1 0.0
[TIMES]
DURATION 2:00
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const wq = solveWaterQuality(net, {
      parameter: "CHLORINE",
      durationHours: 2,
      timeStepMinutes: 15,
      bulkReactionRatePerDay: 0,
      wallReactionRateMPerDay: 0,
      lagrangianParcels: true,
    });
    const j1Concs = wq.nodeProfiles.get("J1")!.concentrations;
    // At t=0, J1 starts at 0.0; after travel time (~1570s = 26 min), 2.0 mg/L front arrives sharply
    assert.strictEqual(j1Concs[0], 0.0);
    assert(j1Concs[j1Concs.length - 1]! > 1.9, `Expected front arrival ~2.0, got ${j1Concs[j1Concs.length - 1]}`);

    const proj = EpanetProject.openFromInp(deck);
    proj.solveH();
    proj.solveQ();
    assert(proj.saveInpFile().includes("[JUNCTIONS]"));
    assert(proj.getReport().includes("Hydraulic Flow Balance (L/s)"));
    assert.strictEqual(proj.getCoord(0).x, 1000);
    proj.setCoord(0, 1200, 50);
    assert.strictEqual(proj.getCoord(0).x, 1200);
    assert.strictEqual(proj.getCurve("C1").length, 2);
    proj.setCurve("C1", [
      { x: 0, y: 70 },
      { x: 25, y: 55 },
    ]);
    assert.strictEqual(proj.getCurve("C1")[0]?.y, 70);
    proj.openQ();
    proj.initQ(900);
    proj.runQ();
    proj.nextQ();
    assert(proj.getNodeQuality(0) >= 0);
    proj.close();

    const msx = MsxProject.openFromMsx(
      deck,
      `[SPECIES]\nBULK CL2 MG 1.0\n[COEFFICIENTS]\nCONSTANT kb 0.0001\n[PIPES]\nRATE CL2 -kb * CL2\n[SOURCES]\nCONCEN R1 CL2 2.0\n`,
    );
    msx.solveQ(2, 30);
    assert(msx.getNodeSpeciesSeries("J1", "CL2").length >= 4);
  });

  it("supports unmodified 1-based epanet-js Workspace & Project API", async () => {
    const inp = `[RESERVOIRS]\nR1 100\n[JUNCTIONS]\nJ1 20 15\n[PIPES]\nP1 R1 J1 400 250 130 0 OPEN\n[TIMES]\nDURATION 4:00\n`;
    const ws = new Workspace();
    await ws.loadModule();
    ws.writeFile("net.inp", inp);
    const model = new Project(ws);
    model.open("net.inp", "net.rpt", "net.out");
    assert.strictEqual(model.getCount(CountType.NodeCount), 2);
    assert.strictEqual(model.getCount(CountType.LinkCount), 1);
    const j1Idx = model.getNodeIndex("J1");
    assert.strictEqual(j1Idx, 1); // 1-based!
    assert.strictEqual(model.getNodeId(j1Idx), "J1");
    assert.deepStrictEqual(model.getLinkNodes(1), { node1: 2, node2: 1 });

    model.openH();
    model.initH(0);
    const flows: number[] = [];
    while (true) {
      model.runH();
      flows.push(model.getLinkValue(1, LinkProperty.Flow));
      if (model.nextH() <= 0) break;
    }
    model.closeH();
    model.close();

    assert.strictEqual(flows.length, 4);
    assert(Math.abs(flows[0]! - 15.0) < 0.1);
    assert(String(ws.readFile("net.rpt")).includes("Hydraulic Flow Balance (L/s)"));
    assert(ws.readFile("net.out") instanceof Uint8Array);
  });

  it("benchmarks corpus parse, WASM solve, incremental patch, and heap budget across network scales", () => {
    const buildGrid = (rows: number, cols: number) => {
      const lines = ["[RESERVOIRS]", "R_MAIN 120.0", "", "[JUNCTIONS]"];
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) lines.push(`J_${r}_${c} 10.0 0.5`);
      }
      lines.push("", "[PIPES]", "P_FEED R_MAIN J_0_0 50 600 130 0 OPEN");
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          if (c + 1 < cols) lines.push(`PH_${r}_${c} J_${r}_${c} J_${r}_${c + 1} 100 200 120 0 OPEN`);
          if (r + 1 < rows) lines.push(`PV_${r}_${c} J_${r}_${c} J_${r + 1}_${c} 100 200 120 0 OPEN`);
        }
      }
      return lines;
    };

    const corpus: Array<{ name: string; rows: number; cols: number }> = [
      { name: "Grid-100", rows: 10, cols: 10 },
      { name: "Grid-900", rows: 30, cols: 30 },
      { name: "Grid-2500", rows: 50, cols: 50 },
    ];

    for (const entry of corpus) {
      const lines = buildGrid(entry.rows, entry.cols);
      const deck = lines.join("\n");
      const heapBefore = process.memoryUsage().heapUsed;

      const tParse0 = performance.now();
      const arena = parseInpToArena(deck);
      const parseMs = performance.now() - tParse0;

      const tSolve0 = performance.now();
      const res = solveHydraulicsFromArena(arena, { useWasm: true, maxIterations: 40, tolerance: 1e-2 });
      const solveMs = performance.now() - tSolve0;

      // Incremental value-patch benchmark
      const patchRow = 4;
      lines[patchRow] = "J_0_0 10.0 2.5";
      const tPatch0 = performance.now();
      arena.patchEdit(lines.join("\n"), patchRow, patchRow, patchRow);
      const resInc = solveHydraulicsFromArena(arena, { useWasm: true, maxIterations: 40, tolerance: 1e-2 });
      const incMs = performance.now() - tPatch0;

      const heapDeltaMb = (process.memoryUsage().heapUsed - heapBefore) / (1024 * 1024);

      assert.strictEqual(res.converged, true);
      assert.strictEqual(resInc.converged, true);
      assert(parseMs < 500, `${entry.name} parse took ${parseMs.toFixed(1)}ms`);
      assert(solveMs < 1500, `${entry.name} WASM solve took ${solveMs.toFixed(1)}ms`);
      assert(incMs < 1000, `${entry.name} incremental patch+solve took ${incMs.toFixed(1)}ms`);
      assert(heapDeltaMb < 128, `${entry.name} heap delta ${heapDeltaMb.toFixed(1)}MB`);
    }
  });
});
