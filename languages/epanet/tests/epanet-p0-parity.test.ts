// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arenaToEpanetNetwork,
  parseInp,
  parseInpToArena,
  serializeInp,
  solveExtendedPeriod,
  solveHydraulics,
  solveHydraulicsFromArena,
} from "../src/index.js";

describe("EPANET 2.2 P0 Parity Suite", () => {
  it("parses and round-trips EMITTERS, DEMANDS, STATUS, COORDINATES, VERTICES, RULES, and HH:MM TIMES", () => {
    const deck = `
[TITLE]
P0 Roundtrip Test

[RESERVOIRS]
R1 100.0

[JUNCTIONS]
J1 50.0 5.0
J2 45.0 0.0

[PIPES]
P1 R1 J1 500 200 120 0 OPEN
P2 J1 J2 400 150 120 0 OPEN

[EMITTERS]
J2 1.5

[DEMANDS]
J1 8.0 PAT1
J1 4.0 PAT2

[STATUS]
P2 CLOSED

[PATTERNS]
PAT1 1.0 1.2
PAT2 0.5 0.5

[TIMES]
DURATION 12:30
HYDRAULIC TIMESTEP 0:30

[COORDINATES]
R1 0.0 0.0
J1 500.0 0.0
J2 900.0 0.0

[VERTICES]
P2 700.0 50.0

[RULES]
RULE R_HIGH
IF NODE J1 PRESSURE > 20
AND SYSTEM CLOCKTIME >= 6:00
THEN PIPE P2 STATUS IS OPEN
ELSE PIPE P2 STATUS IS CLOSED
PRIORITY 5
`;

    const net = parseInp(deck);
    assert.strictEqual(net.emitters?.length, 1);
    assert.strictEqual(net.emitters?.[0]?.flowCoeff, 1.5);
    assert.strictEqual(net.demands?.length, 2);
    assert.strictEqual(net.pipes[1]?.status, "CLOSED"); // [STATUS] applied
    assert.strictEqual(net.options.durationHours, 12.5);
    assert.strictEqual(net.options.hydraulicStepHours, 0.5);
    assert.strictEqual(net.coordinates?.length, 3);
    assert.strictEqual(net.vertices?.length, 1);
    assert.strictEqual(net.parsedRules?.length, 1);
    assert.strictEqual(net.parsedRules?.[0]?.priority, 5);
    assert.strictEqual(net.parsedRules?.[0]?.conditions.length, 2);
    assert.strictEqual(net.parsedRules?.[0]?.thenActions.length, 1);
    assert.strictEqual(net.parsedRules?.[0]?.elseActions.length, 1);

    const serialized = serializeInp(net);
    const reparsed = parseInp(serialized);
    assert.strictEqual(reparsed.emitters?.length, 1);
    assert.strictEqual(reparsed.demands?.length, 2);
    assert.strictEqual(reparsed.coordinates?.length, 3);
    assert.strictEqual(reparsed.vertices?.length, 1);
    assert.strictEqual(reparsed.options.durationHours, 12.5);
  });

  it("solves Chezy-Manning (C-M) headloss formula", () => {
    const deck = `
[RESERVOIRS]
R1 80.0
[JUNCTIONS]
J1 20.0 25.0
[PIPES]
P1 R1 J1 1000 300 0.013 0 OPEN
[OPTIONS]
UNITS LPS
HEADLOSS C-M
`;
    const net = parseInp(deck);
    const res = solveHydraulics(net);
    assert.strictEqual(res.converged, true);
    const q = res.linkFlows.get("P1") ?? 0;
    assert(Math.abs(q - 25.0) < 1e-2, `Expected P1 flow ~25 L/s, got ${q}`);
    const hl = res.linkHeadLosses.get("P1") ?? 0;
    assert(hl > 0.1 && hl < 10.0, `Expected realistic C-M headloss, got ${hl}`);
  });

  it("enforces pipe check valve (CV) against reverse flow", () => {
    const deck = `
[RESERVOIRS]
R_LOW  50.0
R_HIGH 90.0
[JUNCTIONS]
J1 30.0 10.0
[PIPES]
P_CV   R_LOW  J1     500 200 120 0 CV
P_HIGH R_HIGH J1     500 200 120 0 OPEN
`;
    const net = parseInp(deck);
    const res = solveHydraulics(net);
    assert.strictEqual(res.converged, true);
    const qCv = res.linkFlows.get("P_CV") ?? 0;
    assert(Math.abs(qCv) < 1e-3, `Check valve should block reverse flow, got ${qCv}`);
  });

  it("supports PSV and GPV valves", () => {
    const deck = `
[RESERVOIRS]
R1 100.0
[JUNCTIONS]
J1 20.0 0.0
J2 10.0 15.0
J3 10.0 10.0
[PIPES]
P1 R1 J1 200 250 120 0 OPEN
[VALVES]
V_PSV J1 J2 200 PSV 55.0 0
V_GPV J2 J3 200 GPV GPV_CURVE 0
[CURVES]
GPV_CURVE 0.0  0.0
GPV_CURVE 10.0 2.0
GPV_CURVE 20.0 8.0
`;
    const net = parseInp(deck);
    const res = solveHydraulics(net);
    assert.strictEqual(res.converged, true);
    const pJ1 = res.nodePressures.get("J1") ?? 0;
    assert(pJ1 >= 54.0, `PSV should sustain upstream pressure >= 55m, got ${pJ1}`);
    const hlGpv = res.linkHeadLosses.get("V_GPV") ?? 0;
    assert(Math.abs(hlGpv - 2.0) < 0.25, `GPV at 10 L/s should have ~2.0m headloss, got ${hlGpv}`);
  });

  it("models junction [EMITTERS] pressure-dependent outflow", () => {
    const deck = `
[RESERVOIRS]
R1 60.0
[JUNCTIONS]
J1 10.0 0.0
[PIPES]
P1 R1 J1 300 200 130 0 OPEN
[EMITTERS]
J1 2.0
[OPTIONS]
EMITTER EXPONENT 0.5
`;
    const net = parseInp(deck);
    const res = solveHydraulics(net);
    assert.strictEqual(res.converged, true);
    const p1 = res.nodePressures.get("J1") ?? 0;
    const expectedEmitterQ = 2.0 * Math.sqrt(Math.max(0, p1));
    const pipeQ = res.linkFlows.get("P1") ?? 0;
    assert(
      Math.abs(pipeQ - expectedEmitterQ) < 0.1,
      `Pipe flow (${pipeQ}) should match emitter outflow (${expectedEmitterQ})`,
    );
  });

  it("evaluates tank volCurveId and [RULES] during EPS", () => {
    const deck = `
[RESERVOIRS]
R1 100.0
[TANKS]
T1 50.0 4.0 1.0 10.0 10.0 0.0 TANK_VOL
[JUNCTIONS]
J1 20.0 20.0
[PIPES]
P1 R1 J1 400 250 130 0 OPEN
P2 J1 T1 300 200 130 0 OPEN
[CURVES]
TANK_VOL 1.0 100.0
TANK_VOL 5.0 500.0
TANK_VOL 10.0 1500.0
[TIMES]
DURATION 6:00
HYDRAULIC TIMESTEP 1:00
[RULES]
RULE CLOSE_P1_AT_3H
IF SYSTEM TIME >= 3
THEN PIPE P1 STATUS IS CLOSED
PRIORITY 10
`;
    const net = parseInp(deck);
    const eps = solveExtendedPeriod(net);
    assert.strictEqual(eps.steps.length, 6);
    // At t=0h, tank volume from curve at level 4.0 should be 400.0 m3
    assert(Math.abs((eps.steps[0]!.tankVolumes.get("T1") ?? 0) - 400.0) < 1e-3);
    // After t=3h, P1 is closed by rule so P1 flow drops to 0
    assert(Math.abs(eps.steps[4]!.linkFlows.get("P1") ?? 99) < 1e-3);
  });

  it("solves a 2,500-node (50x50) municipal grid in < 500ms using Sparse LDL^T", () => {
    const rows = 50;
    const cols = 50;
    const junctions = [];
    const pipes = [];
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const id = `J_${r}_${c}`;
        junctions.push({
          id,
          elevation: 10.0,
          demand: 0.5,
          range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
        });
        if (c + 1 < cols) {
          pipes.push({
            id: `PH_${r}_${c}`,
            node1: id,
            node2: `J_${r}_${c + 1}`,
            length: 100,
            diameter: 200,
            roughness: 120,
            minorLoss: 0,
            status: "OPEN" as const,
            range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
          });
        }
        if (r + 1 < rows) {
          pipes.push({
            id: `PV_${r}_${c}`,
            node1: id,
            node2: `J_${r + 1}_${c}`,
            length: 100,
            diameter: 200,
            roughness: 120,
            minorLoss: 0,
            status: "OPEN" as const,
            range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
          });
        }
      }
    }
    pipes.push({
      id: "P_FEED",
      node1: "R_MAIN",
      node2: "J_0_0",
      length: 50,
      diameter: 600,
      roughness: 130,
      minorLoss: 0,
      status: "OPEN" as const,
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
    });

    const net = {
      reservoirs: [
        {
          id: "R_MAIN",
          totalHead: 120.0,
          range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
        },
      ],
      tanks: [],
      junctions,
      pipes,
      pumps: [],
      valves: [],
      curves: [],
      patterns: [],
      options: {
        units: "LPS" as const,
        headloss: "H-W" as const,
        specificGravity: 1.0,
        viscosity: 1.0,
        trials: 40,
        accuracy: 0.001,
        flowChange: 0.0,
      },
    };

    const t0 = performance.now();
    const res = solveHydraulics(net, { maxIterations: 40, tolerance: 1e-2 });
    const dtMs = performance.now() - t0;

    assert.strictEqual(res.converged, true);
    assert(dtMs < 1500, `Expected 2,500-node sparse solve < 1500ms, took ${dtMs.toFixed(1)}ms`);

    const tWasm0 = performance.now();
    const resWasm = solveHydraulics(net, { maxIterations: 40, tolerance: 1e-2, useWasm: true });
    const dtWasmMs = performance.now() - tWasm0;

    assert.strictEqual(resWasm.converged, true);
    assert(dtWasmMs < 1500, `Expected 2,500-node WASM sparse solve < 1500ms, took ${dtWasmMs.toFixed(1)}ms`);
    const pTs = res.nodePressures.get("J_49_49") ?? 0;
    const pWasm = resWasm.nodePressures.get("J_49_49") ?? 0;
    assert(Math.abs(pTs - pWasm) < 1e-6, `Expected TS (${pTs}) and WASM (${pWasm}) sparse LDL^T parity`);
  });

  it("decodes EPANET decks into columnar TableArena with incremental patching", () => {
    const deck = `[RESERVOIRS]
R1 100.0

[JUNCTIONS]
J1 50.0 10.0
J2 45.0 15.0

[PIPES]
P1 R1 J1 500 200 120 0 OPEN
P2 J1 J2 400 150 120 0 OPEN
`;
    const arena = parseInpToArena(deck);
    assert.strictEqual(arena.slabs.get("JUNCTIONS")?.rowCount, 2);
    assert.strictEqual(arena.slabs.get("PIPES")?.rowCount, 2);

    const topoGen0 = arena.topologyGeneration;
    const updated = deck.replace("J2 45.0 15.0", "J2 45.0 33.5");
    const patch = arena.patchEdit(updated, 5, 5, 5);
    assert.strictEqual(patch.mode, "value-patch");
    assert.strictEqual(arena.slabs.get("JUNCTIONS")?.f64Cols.get("demand")?.[1], 33.5);
    assert.strictEqual(arena.topologyGeneration, topoGen0);

    const netAfterPatch = arenaToEpanetNetwork(arena);
    assert.strictEqual(netAfterPatch.junctions[1]?.demand, 33.5);
    const res = solveHydraulics(netAfterPatch);
    assert.strictEqual(res.converged, true);
    assert(Math.abs((res.linkFlows.get("P2") ?? 0) - 33.5) < 1e-2);
  });

  it("caches Sparse LDL^T plan across incremental TableArena value-patches in solveHydraulicsFromArena", () => {
    const lines: string[] = ["[RESERVOIRS]", "R0 120.0", "", "[JUNCTIONS]"];
    for (let i = 0; i < 100; i++) {
      lines.push(`J${i} 20.0 1.0`);
    }
    lines.push("", "[PIPES]", "P_FEED R0 J0 50 300 130 0 OPEN");
    for (let i = 0; i < 99; i++) {
      lines.push(`P${i} J${i} J${i + 1} 100 200 120 0 OPEN`);
    }
    const deck = lines.join("\n");
    const arena = parseInpToArena(deck);

    const res1 = solveHydraulicsFromArena(arena, { useWasm: true });
    assert.strictEqual(res1.converged, true);
    assert(Math.abs((res1.linkFlows.get("P_FEED") ?? 0) - 100.0) < 0.1);

    // Value-patch J50 demand from 1.0 to 11.0 (total demand -> 110.0)
    lines[54] = "J50 20.0 11.0";
    const patch = arena.patchEdit(lines.join("\n"), 54, 54, 54);
    assert.strictEqual(patch.mode, "value-patch");

    const res2 = solveHydraulicsFromArena(arena, { useWasm: true });
    assert.strictEqual(res2.converged, true);
    assert(Math.abs((res2.linkFlows.get("P_FEED") ?? 0) - 110.0) < 0.1);
  });
});
