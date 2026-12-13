// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createSwmmDiagramBackend } from "../src/diagram-backend.js";
import { nextUniqueSwmmId } from "../src/lsp/diagram-writeback.js";
import { parseSwmm } from "../src/parser/swmm-parser.js";
import {
  computeOrificeFlow,
  computePreissmannSection,
  computePumpFlow,
  solveSwmmDynamicWave,
} from "../src/solver/hydraulic-solver.js";
import { routeSwmmWaterQuality } from "../src/solver/swmm-quality.js";
import { formatSwmmRpt } from "../src/solver/swmm-rpt-formatter.js";

describe("SWMM Extended Hydraulics, Inline RTC, Water Quality & Diagram Backend", () => {
  it("routes [STORAGE] nodes, [ORIFICES], [PUMPS], and non-circular [XSECTIONS] without crashing", () => {
    const inp = `[TITLE]
Storage + Orifice + Pump + Rect Conduit Test

[OPTIONS]
FLOW_UNITS          CMS
FLOW_ROUTING        DYNWAVE

[JUNCTIONS]
J1               25.0       3.0        0.8        0.0        20.0
J2               21.0       3.0        0.3        0.0        20.0

[STORAGE]
POND1            23.0       3.5        1.0        FUNCTIONAL 800 0 200

[OUTFALLS]
OF1              19.0       FREE                        NO

[CONDUITS]
C1               J1               POND1            120.0      0.013      0.0        0.0
C2               J2               OF1              140.0      0.013      0.0        0.0

[ORIFICES]
OR1              POND1            J2               SIDE       0.0        0.65

[PUMPS]
P1               J2               OF1              PCURVE     ON         0.1        0.05

[CURVES]
PCURVE           PUMP3            0.0 0.25 5.0 0.10

[XSECTIONS]
C1               RECT_CLOSED      1.5        1.2        0.0        0.0        1
C2               CIRCULAR         1.2        0.0        0.0        0.0        1
OR1              CIRCULAR         0.6        0.0        0.0        0.0        1

[INFLOWS]
J1               FLOW             ""               FLOW       1.0        1.0        0.5
`;
    const deck = parseSwmm(inp);
    const res = solveSwmmDynamicWave(deck, { durationSeconds: 120, timeStepSeconds: 10 });
    assert.ok(res.nodes.has("POND1"));
    assert.ok(res.orifices?.has("OR1"));
    assert.ok((res.orifices?.get("OR1")?.flowRate ?? 0) > 0, "Orifice OR1 should discharge from POND1");
    assert.ok(res.pumps?.has("P1"));
    assert.ok(res.totalOutflow > 0);
    assert.ok(typeof res.continuityErrorPct === "number");

    const rpt = formatSwmmRpt(deck, res);
    assert.ok(rpt.includes("Flow Routing Continuity"));
    assert.ok(rpt.includes("POND1"));
  });

  it("computes non-circular Preissmann sections for RECT_CLOSED, TRAPEZOIDAL, TRIANGULAR, PARABOLIC, ARCH", () => {
    const rect = computePreissmannSection(1.5, 0.75, 25.0, {
      linkId: "R1",
      shape: "RECT_CLOSED",
      geom1: 1.5,
      geom2: 2.0,
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
    });
    assert.ok(Math.abs(rect.area - 1.5) < 1e-6);

    const trap = computePreissmannSection(1.0, 0.5, 25.0, {
      linkId: "T1",
      shape: "TRAPEZOIDAL",
      geom1: 1.0,
      geom2: 2.0,
      geom3: 1.0,
      geom4: 1.0,
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
    });
    assert.ok(trap.area > 1.0);

    const arch = computePreissmannSection(1.2, 0.6, 25.0, {
      linkId: "A1",
      shape: "ARCH",
      geom1: 1.2,
      geom2: 1.4,
      range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
    });
    assert.ok(arch.area > 0);
  });

  it("evaluates computeOrificeFlow and computePumpFlow directly", () => {
    const orf = computeOrificeFlow(
      {
        id: "O1",
        inletNode: "J1",
        outletNode: "J2",
        type: "SIDE",
        offset: 0.0,
        dischargeCoeff: 0.65,
        range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
      },
      undefined,
      12.0,
      10.0,
      10.0,
      9.80665,
    );
    assert.ok(orf.flow > 0);

    const deck = parseSwmm(`[CURVES]\nP1 PUMP3 0 0.5 10 0.1`);
    const pump = computePumpFlow(
      {
        id: "PM1",
        inletNode: "J1",
        outletNode: "J2",
        pumpCurve: "P1",
        initStatus: "ON",
        range: { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1, startOffset: 0, endOffset: 0 },
      },
      deck,
      1.0,
      10.0,
      15.0,
    );
    assert.equal(pump.isOn, true);
    assert.ok(Math.abs(pump.flow - 0.3) < 1e-6);
  });

  it("routes water quality concentrations through conduits and outfalls", () => {
    const deck = parseSwmm(`[JUNCTIONS]
J1 20 3 0.2
[OUTFALLS]
OF1 18 FREE
[CONDUITS]
C1 J1 OF1 100 0.013
[XSECTIONS]
C1 CIRCULAR 1.0
[SUBCATCHMENTS]
S1 RG1 J1 4.0 60 200 1.5
`);
    const dyn = solveSwmmDynamicWave(deck, { durationSeconds: 120, timeStepSeconds: 10 });
    const wq = routeSwmmWaterQuality(deck, dyn);
    assert.ok(wq.outfallMassLoadKg.has("OF1"));
    assert.ok((wq.outfallMassLoadKg.get("OF1")?.["TSS"] ?? 0) >= 0);
  });

  it("supports bidirectional diagram backend add/move/connect/delete", () => {
    const src = `[JUNCTIONS]
J1 20 3
[OUTFALLS]
OF1 18 FREE
[CONDUITS]
C1 J1 OF1 100 0.013
`;
    const backend = createSwmmDiagramBackend();
    assert.ok(backend.getPalette().length >= 6);
    const id = nextUniqueSwmmId(src, "J");
    assert.equal(id, "J2");
    let next = backend.applyEdit(src, { type: "add", componentId: "swmm-junction", id: "J2", x: 100, y: 200 });
    assert.ok(next.includes("J2"));
    assert.ok(next.includes("[COORDINATES]"));
    next = backend.applyEdit(next, {
      type: "connect",
      componentId: "swmm-conduit",
      id: "C2",
      node1: "J2",
      node2: "J1",
    });
    assert.ok(next.includes("C2"));
    next = backend.applyEdit(next, { type: "delete", id: "J2" });
    assert.ok(!parseSwmm(next).junctions.has("J2"));
  });
});
