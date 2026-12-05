// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildPcb3dScene } from "@modelscript/eda/ecad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";
import { applyLayerPeelTo3dComponents, buildKiCadVrSignoffOverlays } from "../src/vr-overlays.js";

const SIGNOFF_TEST_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" signal)
    (2 "In2.Cu" power)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.165) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "In1.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 2" (type "core") (thickness 1.13) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "In2.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 3" (type "prepreg") (thickness 0.165) (material "FR4") (epsilon_r 4.2) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (gr_rect (start 10 10) (end 90 70) (layer "Edge.Cuts") (width 0.1))
  (net 0 "")
  (net 1 "GND")
  (net 2 "PCIE_TX_P")
  (net 3 "AGGRESSOR_CLK")

  ;; Obsolete IC from built-in catalog
  (footprint "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm" (layer "F.Cu") (at 25 25)
    (property "Reference" "U1")
    (property "Value" "MC34063")
    (property "MPN" "MC34063ADR-OBS")
    (pad "1" smd rect (at -2.47 -1.9) (size 1.5 0.6) (layers "F.Cu") (net 2 "PCIE_TX_P"))
    (pad "2" smd rect (at -2.47 1.9) (size 1.5 0.6) (layers "F.Cu") (net 1 "GND"))
  )

  ;; Unmatched custom ASIC
  (footprint "Package_DFN_QFN:QFN-16_3x3mm_P0.5mm" (layer "F.Cu") (at 65 45)
    (property "Reference" "U2")
    (property "Value" "CUSTOM_ASIC_XYZ_999")
    (property "MPN" "NONEXISTENT-ASIC-999")
    (pad "1" smd rect (at -1.45 0) (size 0.8 0.3) (layers "F.Cu") (net 3 "AGGRESSOR_CLK"))
    (pad "2" smd rect (at 1.45 0) (size 0.8 0.3) (layers "F.Cu") (net 1 "GND"))
  )

  ;; NRND transceiver (warning severity)
  (footprint "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm" (layer "F.Cu") (at 75 25)
    (property "Reference" "U3")
    (property "Value" "MAX232")
    (property "MPN" "MAX232DR")
    (pad "1" smd rect (at -2.5 0) (size 1.5 0.6) (layers "F.Cu") (net 1 "GND"))
  )

  ;; High-speed PCIE_TX_P route transitioning F.Cu -> In1.Cu via through-hole via (long ~1.4 mm stub)
  (segment (start 22.53 23.1) (end 40 23.1) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 40 23.1) (end 58 23.1) (width 0.25) (layer "In1.Cu") (net 2))
  (via (at 40 23.1) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 2))
  (via (at 40.8 23.1) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 1))

  ;; Intentional DRC copper-clearance violation on F.Cu (0.04 mm gap < 0.127 mm minClearance)
  (segment (start 30 50) (end 55 50) (width 0.2) (layer "F.Cu") (net 2))
  (segment (start 30 50.24) (end 55 50.24) (width 0.2) (layer "F.Cu") (net 3))
)`;

describe("@modelscript/kicad — ECAD 3D/VR Signoff Overlays & Layer-Peel Engine", () => {
  it("aggregates DRC, Via-EM, high-speed constraint, and supply-chain pins aligned with buildPcb3dScene", () => {
    const board = parseKiCadBoard(SIGNOFF_TEST_PCB);
    const layout = kicadBoardToPcbLayout(board);
    const scene = buildPcb3dScene(layout, { detailLevel: "low" });

    const report = buildKiCadVrSignoffOverlays(board, {
      nyquistGHz: 25,
      constraints: {
        netClasses: [
          {
            name: "PCIE_GEN4",
            nets: ["PCIE_TX_P"],
            maxWidthMm: 0.12,
            maxLengthMm: 5,
          },
        ],
      },
    });

    assert.deepEqual(report.boardCenterMm, [50, 40]);
    assert.ok(Math.abs(report.boardThicknessMm - 1.6) < 1e-6);

    assert.ok(report.counts.drc > 0, `Expected DRC pins > 0, got ${report.counts.drc}`);
    assert.ok(report.counts.viaEm > 0, `Expected Via-EM pins > 0, got ${report.counts.viaEm}`);
    assert.ok(report.counts.constraint > 0, `Expected constraint pins > 0, got ${report.counts.constraint}`);
    assert.ok(report.counts.supplyChain >= 3, `Expected >= 3 supply-chain pins, got ${report.counts.supplyChain}`);
    assert.strictEqual(
      report.pins.length,
      report.counts.drc + report.counts.viaEm + report.counts.constraint + report.counts.supplyChain,
    );

    for (const pin of report.pins) {
      assert.strictEqual(pin.position.length, 3);
      assert.ok(
        pin.position.every((v) => Number.isFinite(v)),
        `Non-finite position on pin ${pin.id}`,
      );
      assert.ok(pin.id.length > 0 && pin.label.length > 0 && pin.title.length > 0 && pin.color.startsWith("#"));
    }

    // Verify 1:1 coordinate alignment against buildPcb3dScene scale & centered origin
    const s = scene.stats.scale;
    const viaPin = report.pins.find((p) => p.kind === "via_em" && p.netName === "PCIE_TX_P");
    assert.ok(viaPin !== undefined);
    assert.strictEqual(viaPin.color, "#ec4899");
    assert.ok(Math.abs(viaPin.position[0] - (40 - 50) * s) < 1e-9);
    assert.ok(Math.abs(viaPin.position[2] - (23.1 - 40) * s) < 1e-9);
    assert.ok(viaPin.position[1] > 0);

    const u1Pin = report.pins.find((p) => p.kind === "supply_chain" && p.refDes === "U1");
    assert.ok(u1Pin !== undefined);
    assert.strictEqual(u1Pin.severity, "error");
    assert.strictEqual(u1Pin.color, "#ef4444");
    assert.ok(Math.abs(u1Pin.position[0] - (25 - 50) * s) < 1e-9);
    assert.ok(Math.abs(u1Pin.position[2] - (25 - 40) * s) < 1e-9);

    const u3Pin = report.pins.find((p) => p.kind === "supply_chain" && p.refDes === "U3");
    assert.ok(u3Pin !== undefined);
    assert.strictEqual(u3Pin.severity, "warning");
    assert.strictEqual(u3Pin.color, "#eab308");

    const constraintPin = report.pins.find((p) => p.kind === "constraint");
    assert.ok(constraintPin !== undefined);
    assert.strictEqual(constraintPin.color, "#f97316");

    // Verify source string input & maxPins prioritization (errors before warnings)
    const capped = buildKiCadVrSignoffOverlays(SIGNOFF_TEST_PCB, {
      nyquistGHz: 25,
      maxPins: 3,
    });
    assert.strictEqual(capped.pins.length, 3);
    assert.ok(capped.pins.every((p) => p.severity === "error"));

    // Verify category toggles
    const onlySupply = buildKiCadVrSignoffOverlays(board, {
      includeDrc: false,
      includeViaEm: false,
      includeSupplyChain: true,
    });
    assert.strictEqual(onlySupply.counts.drc, 0);
    assert.strictEqual(onlySupply.counts.viaEm, 0);
    assert.strictEqual(onlySupply.counts.constraint, 0);
    assert.strictEqual(onlySupply.counts.supplyChain, onlySupply.pins.length);
  });

  it("applies non-mutating proportional vertical layer-peel separation across stackup buckets", () => {
    const mockComponents = [
      {
        name: "BottomSilk",
        proceduralMesh: { vertices: new Float32Array([1, -0.8, 2, 3, -0.8, 4]) },
      },
      {
        name: "Copper_Traces_Bottom",
        proceduralMesh: { vertices: new Float32Array([0, -0.8, 0]) },
      },
      {
        name: "PCB_Substrate_FR4",
        proceduralMesh: { vertices: new Float32Array([0, 0, 0, 1, 0.8, 1]) },
      },
      {
        name: "InnerCopper2",
        proceduralMesh: { vertices: [0, 0, 0] },
      },
      {
        name: "InnerCopper1",
        proceduralMesh: { vertices: [0, 0, 0] },
      },
      {
        name: "Copper_Traces_Top",
        proceduralMesh: { vertices: new Float32Array([0, 0.8, 0]) },
      },
      {
        name: "DIP_And_IC_Packages",
        proceduralMesh: { vertices: new Float32Array([0, 0.8, 0]) },
      },
    ];

    // Zero or negative peel returns a shallow copy with unmutated vertices
    const zeroPeel = applyLayerPeelTo3dComponents(mockComponents, 0);
    assert.notStrictEqual(zeroPeel, mockComponents);
    assert.strictEqual(zeroPeel[0], mockComponents[0]);

    const peel2 = applyLayerPeelTo3dComponents(mockComponents, 2);
    const peel4 = applyLayerPeelTo3dComponents(mockComponents, 4);

    // Immutability check: original arrays were never touched
    assert.ok(Math.abs(mockComponents[0]!.proceduralMesh.vertices[1]! - -0.8) < 1e-6);
    assert.ok(Math.abs(mockComponents[5]!.proceduralMesh.vertices[1]! - 0.8) < 1e-6);
    assert.deepEqual(mockComponents[3]!.proceduralMesh.vertices, [0, 0, 0]);
    assert.notStrictEqual(peel2[2]!.proceduralMesh.vertices, mockComponents[2]!.proceduralMesh.vertices);

    const getY = (arr: typeof peel2, name: string): number => {
      const comp = arr.find((c) => c.name === name);
      assert.ok(comp !== undefined);
      return comp.proceduralMesh.vertices[1]!;
    };

    const yBotSilk = getY(peel2, "BottomSilk");
    const yBotCopper = getY(peel2, "Copper_Traces_Bottom");
    const ySubstrate = getY(peel2, "PCB_Substrate_FR4");
    const yInner2 = getY(peel2, "InnerCopper2");
    const yInner1 = getY(peel2, "InnerCopper1");
    const yTopCopper = getY(peel2, "Copper_Traces_Top");
    const yIc = getY(peel2, "DIP_And_IC_Packages");

    // Substrate datum remains unshifted at 0
    assert.strictEqual(ySubstrate, 0);
    assert.strictEqual(peel2[2]!.proceduralMesh.vertices[4], Math.fround(0.8));

    // Strict vertical ordering: IC > Top > Inner1 > Inner2 > Substrate > Bottom > BottomSilk
    assert.ok(yIc > yTopCopper);
    assert.ok(yTopCopper > yInner1);
    assert.ok(yInner1 > yInner2);
    assert.ok(yInner2 > ySubstrate);
    assert.ok(ySubstrate > yBotCopper);
    assert.ok(yBotCopper > yBotSilk);

    // Proportionality check: doubling layerPeelMm doubles Y deltas
    const deltaTop2 = getY(peel2, "Copper_Traces_Top") - 0.8;
    const deltaTop4 = getY(peel4, "Copper_Traces_Top") - 0.8;
    assert.ok(Math.abs(deltaTop4 - 2 * deltaTop2) < 1e-5);

    const deltaBot2 = getY(peel2, "Copper_Traces_Bottom") - -0.8;
    const deltaBot4 = getY(peel4, "Copper_Traces_Bottom") - -0.8;
    assert.ok(Math.abs(deltaBot4 - 2 * deltaBot2) < 1e-5);

    // Also verify compatibility with live buildPcb3dScene output
    const scene = buildPcb3dScene(kicadBoardToPcbLayout(parseKiCadBoard(SIGNOFF_TEST_PCB)), {
      detailLevel: "low",
    });
    const peeledScene = applyLayerPeelTo3dComponents(scene.components, 3.0);
    assert.strictEqual(peeledScene.length, scene.components.length);
    const origTop = scene.components.find((c) => c.name === "Copper_Traces_Top");
    const peeledTop = peeledScene.find((c) => c.name === "Copper_Traces_Top");
    assert.ok(origTop && peeledTop);
    assert.ok(peeledTop.proceduralMesh.vertices[1]! > origTop.proceduralMesh.vertices[1]! + 2.5);
  });
});
