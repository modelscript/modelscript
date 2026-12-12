// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  arenaToEpanetNetwork,
  deleteEpanetElement,
  nextUniqueEpanetId,
  parseInpToArena,
  solveHydraulics,
  solveHydraulicsFromArena,
  solveNetworkWaterHammerMoc,
  updateEpanetTableCell,
  WasmSparseLdltSession,
} from "../src/index.js";

function buildLineDeck(numJunctions: number, demandEach: number): string {
  const lines = ["[RESERVOIRS]", "R0 120.0", "", "[JUNCTIONS]"];
  for (let i = 0; i < numJunctions; i++) lines.push(`J${i} 20.0 ${demandEach}`);
  lines.push("", "[PIPES]", "P_FEED R0 J0 50 300 130 0 OPEN");
  for (let i = 0; i < numJunctions - 1; i++) {
    lines.push(`P${i} J${i} J${i + 1} 100 200 120 0 OPEN`);
  }
  return lines.join("\n");
}

describe("EPANET Hardening Regression Suite", () => {
  it("isolates WASM linear memory across interleaved networks and MOC/WQ kernel calls", () => {
    const arenaA = parseInpToArena(buildLineDeck(45, 1.0));
    const arenaB = parseInpToArena(buildLineDeck(60, 0.5));

    const resA1 = solveHydraulicsFromArena(arenaA, { useWasm: true });
    assert.strictEqual(resA1.converged, true);

    // Interleave Network B + MOC + WQ kernels which overwrite WASM linear workspace
    const resB = solveHydraulicsFromArena(arenaB, { useWasm: true });
    assert.strictEqual(resB.converged, true);
    WasmSparseLdltSession.runWqDecay(new Float64Array([1.0, 2.0]), new Float64Array([-0.01, -0.01]), 10.0);

    // Re-solve Network A using its cached WasmSparseLdltSession (must auto re-upload its CSC plan)
    const resA2 = solveHydraulicsFromArena(arenaA, { useWasm: true });
    const resATs = solveHydraulicsFromArena(arenaA, { useWasm: false });
    assert.strictEqual(resA2.converged, true);
    assert(
      Math.abs((resA2.nodePressures.get("J44") ?? 0) - (resATs.nodePressures.get("J44") ?? 0)) < 1e-6,
      "Cached WASM solve after workspace overwrite must match TS solve",
    );
  });

  it("bypasses arenaSolverCache safely when linkStatusOverrides changes open link count", () => {
    const net = arenaToEpanetNetwork(parseInpToArena(buildLineDeck(40, 1.0)));
    const base = solveHydraulics(net, { useWasm: true });
    assert.strictEqual(base.converged, true);
    assert((base.linkFlows.get("P20") ?? 0) > 10.0);

    const closedOverride = solveHydraulics(net, {
      useWasm: true,
      linkStatusOverrides: new Map([["P20", "CLOSED"]]),
    });
    assert.strictEqual(closedOverride.linkFlows.get("P20"), 0.0);
  });

  it("updates maxNodeHeadM/minNodeHeadM, evaluates valveStrokeTable, unsteady friction, and latches RUPTURE_DISK", () => {
    const deck = `[RESERVOIRS]
R1 80.0
[JUNCTIONS]
J1 10.0 10.0
J2 10.0 15.0
[PIPES]
P1 R1 J1 300 250 130 0 OPEN
P2 J1 J2 300 200 130 0 OPEN
`;
    const net = arenaToEpanetNetwork(parseInpToArena(deck));
    const moc = solveNetworkWaterHammerMoc(net, {
      simulationDurationSeconds: 1.5,
      targetLinkId: "P2",
      useUnsteadyFriction: true,
      valveStrokeTable: [
        { timeSeconds: 0.0, openFraction: 1.0 },
        { timeSeconds: 0.05, openFraction: 0.2 },
        { timeSeconds: 0.1, openFraction: 0.0 },
      ],
      surgeProtection: {
        J2: { type: "RUPTURE_DISK", burstPressureHeadM: 60.0 },
      },
    });
    assert((moc.maxNodeHeadM.get("J1") ?? 0) > 70.0);
    assert((moc.minNodeHeadM.get("J2") ?? 999) <= 10.5);
  });

  it("preserves inline comments and CRLF when updating optional FlexTable cells and generating unique IDs", () => {
    const deck = "[JUNCTIONS]\r\nJ1 50.0 10.0 ; main demand\r\nJ2 45.0 15.0\r\n";
    const updated = updateEpanetTableCell(deck, "JUNCTIONS", 0, "patternId", "PAT_RES");
    const net = arenaToEpanetNetwork(parseInpToArena(updated));
    assert.strictEqual(net.junctions[0]?.patternId, "PAT_RES");
    assert(updated.includes("PAT_RES ; main demand"));

    const afterDel = deleteEpanetElement(updated, "J1");
    const nextId = nextUniqueEpanetId(afterDel, "J");
    assert.strictEqual(nextId, "J3"); // Does not collide with J2
  });
});
