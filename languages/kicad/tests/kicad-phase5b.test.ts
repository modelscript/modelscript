// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEFAULT_DESIGN_RULES, runDRC } from "@modelscript/cad/ecad";
import assert from "node:assert";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

describe("@modelscript/kicad — Phase 5B DRC, Keepouts, Courtyards & Multi-Layer Pads", () => {
  it("enforces perNetRules trace width and clearance overrides in runDRC", () => {
    const baseInput = {
      traces: [
        {
          points: [
            { x: 0, y: 0 },
            { x: 10, y: 0 },
          ],
          width: 0.3,
          layer: "TopCopper",
          netId: "HV",
          selected: false,
        },
        {
          points: [
            { x: 0, y: 0.55 },
            { x: 10, y: 0.55 },
          ],
          width: 0.2,
          layer: "TopCopper",
          netId: "SIG",
          selected: false,
        },
      ],
      pads: [
        {
          center: { x: 20, y: 0 },
          width: 1.0,
          height: 1.0,
          shape: "rect" as const,
          layer: "TopCopper",
          netId: "HV",
          component: "R1",
          pinName: "R1.1",
          selected: false,
        },
        {
          center: { x: 21.3, y: 0 },
          width: 1.0,
          height: 1.0,
          shape: "rect" as const,
          layer: "TopCopper",
          netId: "SIG",
          component: "R2",
          pinName: "R2.1",
          selected: false,
        },
      ],
      vias: [],
      boardOutline: [],
      rules: DEFAULT_DESIGN_RULES,
      expectedNets: new Map<string, string[]>(),
    };

    // Baseline without perNetRules passes (0.3mm >= 0.127mm, 0.30mm clearance >= 0.127mm)
    const baseline = runDRC(baseInput);
    assert.strictEqual(baseline.violations.length, 0);

    // With perNetRules for HV, width (0.3 < 0.5) and clearances (0.30 < 0.4) violate
    const perNetRules = new Map([["HV", { minTraceWidth: 0.5, minClearance: 0.4 }]]);
    const res = runDRC({ ...baseInput, perNetRules });
    const widthViolations = res.violations.filter((v) => v.rule === "min-trace-width");
    const clrViolations = res.violations.filter((v) => v.rule === "copper-clearance");
    assert.strictEqual(widthViolations.length, 1);
    assert.deepStrictEqual(widthViolations[0]!.affectedObjects, ["HV"]);
    assert.strictEqual(clrViolations.length, 2);
  });

  it("detects keepoutZones violations on traces and vias on matching layers", () => {
    const res = runDRC({
      traces: [
        {
          points: [
            { x: 5, y: 15 },
            { x: 25, y: 15 },
          ],
          width: 0.25,
          layer: "TopCopper",
          netId: "N1",
          selected: false,
        },
        {
          points: [
            { x: 5, y: 15 },
            { x: 25, y: 15 },
          ],
          width: 0.25,
          layer: "BottomCopper",
          netId: "N2",
          selected: false,
        },
      ],
      pads: [],
      vias: [
        {
          center: { x: 15, y: 15 },
          outerRadius: 0.4,
          drillRadius: 0.2,
          netId: "N_VIA",
          selected: false,
        },
      ],
      boardOutline: [],
      rules: DEFAULT_DESIGN_RULES,
      expectedNets: new Map<string, string[]>(),
      keepoutZones: [
        {
          layer: "TopCopper",
          vertices: [
            { x: 10, y: 10 },
            { x: 20, y: 10 },
            { x: 20, y: 20 },
            { x: 10, y: 20 },
          ],
        },
      ],
    });

    const keepoutViolations = res.violations.filter((v) => v.rule === "keepout-violation");
    assert.strictEqual(keepoutViolations.length, 2);
    assert(keepoutViolations.every((v) => v.severity === "error"));
    const affectedNets = keepoutViolations.flatMap((v) => v.affectedObjects);
    assert(affectedNets.includes("N1"));
    assert(affectedNets.includes("N_VIA"));
    assert(!affectedNets.includes("N2"));
  });

  it("detects courtyard overlaps on the same layer and ignores opposite layers", () => {
    const res = runDRC({
      traces: [],
      pads: [],
      vias: [],
      boardOutline: [],
      rules: DEFAULT_DESIGN_RULES,
      expectedNets: new Map<string, string[]>(),
      courtyards: [
        { component: "U1", layer: "TopCopper", minX: 0, minY: 0, maxX: 4, maxY: 4 },
        { component: "U2", layer: "TopCopper", minX: 3, minY: 3, maxX: 7, maxY: 7 },
        { component: "U3", layer: "BottomCopper", minX: 0, minY: 0, maxX: 4, maxY: 4 },
      ],
    });

    const overlaps = res.violations.filter((v) => v.rule === "courtyard-overlap");
    assert.strictEqual(overlaps.length, 1);
    assert.strictEqual(overlaps[0]!.severity, "warning");
    assert.deepStrictEqual(overlaps[0]!.affectedObjects, ["U1", "U2"]);
  });

  it("detects board-edge-clearance violations against outlineHoles", () => {
    const res = runDRC({
      traces: [
        {
          points: [
            { x: 18, y: 22 },
            { x: 21, y: 22 },
          ],
          width: 0.25,
          layer: "TopCopper",
          netId: "CUT_TRACE",
          selected: false,
        },
        {
          points: [
            { x: 5, y: 5 },
            { x: 10, y: 5 },
          ],
          width: 0.25,
          layer: "TopCopper",
          netId: "SAFE_TRACE",
          selected: false,
        },
      ],
      pads: [],
      vias: [
        {
          center: { x: 19.9, y: 22.5 },
          outerRadius: 0.4,
          drillRadius: 0.2,
          netId: "CUT_VIA",
          selected: false,
        },
      ],
      boardOutline: [
        { x: 0, y: 0 },
        { x: 50, y: 0 },
        { x: 50, y: 50 },
        { x: 0, y: 50 },
      ],
      outlineHoles: [
        [
          { x: 20, y: 20 },
          { x: 25, y: 20 },
          { x: 25, y: 25 },
          { x: 20, y: 25 },
        ],
      ],
      rules: DEFAULT_DESIGN_RULES,
      expectedNets: new Map<string, string[]>(),
    });

    const edgeViolations = res.violations.filter((v) => v.rule === "board-edge-clearance");
    assert.strictEqual(edgeViolations.length, 2);
    assert(edgeViolations.every((v) => v.severity === "error"));
    const affected = edgeViolations.flatMap((v) => v.affectedObjects);
    assert(affected.includes("CUT_TRACE"));
    assert(affected.includes("CUT_VIA"));
    assert(!affected.includes("SAFE_TRACE"));
  });

  it("preserves canonical padDef.layers (TopCopper, BottomCopper, *.Cu) in kicadBoardToPcbLayout", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "SIG")
      (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 10 10)
        (property "Reference" "R1") (property "Value" "10k")
        (pad "1" smd rect (at -0.8 0) (size 0.8 0.9) (layers "F.Cu" "F.Paste" "F.Mask") (net 1 "SIG"))
        (pad "2" smd rect (at 0.8 0) (size 0.8 0.9) (layers "B.Cu" "B.Mask") (net 1 "SIG"))
      )
      (footprint "Connector_PinHeader_2.54mm:PinHeader_1x01" (layer "F.Cu") (at 20 20)
        (property "Reference" "J1") (property "Value" "Conn")
        (pad "1" thru_hole circle (at 0 0) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 1 "SIG"))
      )
    )`);

    const layout = kicadBoardToPcbLayout(board);
    assert.strictEqual(layout.pads.length, 3);
    assert.deepStrictEqual(layout.pads[0]!.layers, ["TopCopper", "TopPaste", "TopSolderMask"]);
    assert.deepStrictEqual(layout.pads[1]!.layers, ["BottomCopper", "BottomSolderMask"]);
    assert.deepStrictEqual(layout.pads[2]!.layers, ["*.Cu", "*.Mask"]);
  });
});
