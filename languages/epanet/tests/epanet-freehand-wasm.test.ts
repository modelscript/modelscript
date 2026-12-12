// SPDX-License-Identifier: AGPL-3.0-or-later

import { renderEpanetPlanSvg, type EpanetModelLike } from "@modelscript/diagram/epanet-diagram-builder";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  addFreehandEpanetPipe,
  arenaToEpanetNetwork,
  createEpanetDiagramBackend,
  EpanetProject,
  parseInpToArena,
  simplifyPolylineRdp,
  solveHydraulicsFromArena,
} from "../src/index.js";

describe("EPANET Full WASM GGM Loop & Freehand Polyline Pipes", () => {
  it("runs full outer-loop GGM inside WASM linear memory with exact TS parity", () => {
    const lines = ["[RESERVOIRS]", "R0 120.0", "", "[JUNCTIONS]"];
    for (let r = 0; r < 20; r++) {
      for (let c = 0; c < 25; c++) lines.push(`J_${r}_${c} 15.0 0.8`);
    }
    lines.push("", "[PIPES]", "P_FEED R0 J_0_0 50 400 130 0 OPEN");
    for (let r = 0; r < 20; r++) {
      for (let c = 0; c < 25; c++) {
        if (c + 1 < 25) lines.push(`PH_${r}_${c} J_${r}_${c} J_${r}_${c + 1} 100 200 120 0 OPEN`);
        if (r + 1 < 20) lines.push(`PV_${r}_${c} J_${r}_${c} J_${r + 1}_${c} 100 200 120 0 OPEN`);
      }
    }
    const arena = parseInpToArena(lines.join("\n"));
    const resWasm = solveHydraulicsFromArena(arena, { useWasm: true, maxIterations: 40, tolerance: 1e-3 });
    const resTs = solveHydraulicsFromArena(arena, { useWasm: false, maxIterations: 40, tolerance: 1e-3 });

    assert.strictEqual(resWasm.converged, true);
    assert(
      Math.abs((resWasm.nodePressures.get("J_19_24") ?? 0) - (resTs.nodePressures.get("J_19_24") ?? 0)) < 1e-5,
      "Full WASM GGM loop must match TS GGM solver",
    );
  });

  it("supports extended EpanetProject metadata and time/option getters", () => {
    const proj = EpanetProject.openFromInp(
      "[RESERVOIRS]\nR1 100\n[JUNCTIONS]\nJ1 20 10\n[PIPES]\nP1 R1 J1 300 200 130",
    );
    assert.strictEqual(proj.getVersion(), 20200);
    proj.setTimeParam("DURATION", 43200);
    assert.strictEqual(proj.getTimeParam("DURATION"), 43200);
    assert.strictEqual(proj.getQualInfo().chemName, "Chlorine");
    assert.strictEqual(proj.getOption("TRIALS"), 40);
    proj.close();
  });

  it("simplifies freehand strokes via RDP, writes [VERTICES], and renders <polyline> SVG", () => {
    const rawStroke = [
      { x: 0, y: 0 },
      { x: 100, y: 1 },
      { x: 200, y: 0 },
      { x: 300, y: 120 },
      { x: 400, y: 0 },
    ];
    const simplified = simplifyPolylineRdp(rawStroke, 10.0);
    assert(simplified.length < rawStroke.length);

    const base = `[RESERVOIRS]\nR1 100\n[JUNCTIONS]\nJ1 20 10\n[PIPES]\nP1 R1 J1 400 250 130 0 OPEN\n[COORDINATES]\nR1 0 0\nJ1 400 0\n`;
    const withFreehand = addFreehandEpanetPipe(base, [
      { x: 405, y: 2 }, // snaps to J1
      { x: 550, y: 140 },
      { x: 700, y: 150 },
      { x: 850, y: 20 }, // creates J2
    ]);

    const backend = createEpanetDiagramBackend();
    const withVertices = backend.applyEdit(withFreehand, {
      type: "setVertices",
      linkId: "P1",
      vertices: [
        { x: 150, y: 80 },
        { x: 250, y: -40 },
      ],
    });

    const net = arenaToEpanetNetwork(parseInpToArena(withVertices));
    assert(net.pipes.length === 2);
    assert((net.vertices?.length ?? 0) >= 3);

    const svg = renderEpanetPlanSvg(net as unknown as EpanetModelLike, { theme: "dark" });
    assert(svg.includes("<polyline points="), "Expected <polyline> SVG for pipes with [VERTICES]");
  });
});
