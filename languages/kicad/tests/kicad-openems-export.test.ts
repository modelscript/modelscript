// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { exportBoardToGmshGeo, exportBoardToOpenEmsDeck } from "../src/em/openems-export.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

const FOUR_LAYER_BOARD_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" power)
    (2 "In2.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.165) (material "Rogers4350B") (epsilon_r 3.66) (loss_tangent 0.0037))
      (layer "In1.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 2" (type "core") (thickness 1.13) (material "FR4") (epsilon_r 4.45) (loss_tangent 0.02))
      (layer "In2.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 3" (type "prepreg") (thickness 0.165) (material "Rogers4350B") (epsilon_r 3.66) (loss_tangent 0.0037))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "RF_IN")
  (net 3 "CLK_AUX")
  (gr_rect (start 0 0) (end 40 30) (stroke (width 0.1)) (layer "Edge.Cuts"))
  (footprint "Resistor_SMD:R_0402"
    (layer "F.Cu")
    (at 5 15)
    (property "Reference" "R1")
    (property "Value" "50")
    (pad "1" smd rect (at -0.5 0) (size 0.5 0.5) (layers "F.Cu") (net 2 "RF_IN"))
    (pad "2" smd rect (at 0.5 0) (size 0.5 0.5) (layers "F.Cu") (net 1 "GND"))
  )
  (segment (start 5 15) (end 20 15) (width 0.32) (layer "F.Cu") (net 2))
  (segment (start 20 15) (end 35 20) (width 0.32) (layer "In2.Cu") (net 2))
  (via (at 20 15) (size 0.55) (drill 0.25) (layers "F.Cu" "B.Cu") (net 2))
  (via (at 21 15) (size 0.55) (drill 0.25) (layers "F.Cu" "B.Cu") (net 1))
  (segment (start 8 6) (end 28 6) (width 0.2) (layer "F.Cu") (net 3))
  (via (at 28 6) (size 0.5) (drill 0.25) (layers "F.Cu" "B.Cu") (net 3))
  (zone (net 1) (net_name "GND") (layer "In1.Cu")
    (connect_pads (clearance 0.25))
    (polygon (pts (xy 0 0) (xy 40 0) (xy 40 30) (xy 0 30)))
  )
)`;

describe("OpenEMS / Gmsh 3D Full-Wave EM Mesh Deck Exporter", () => {
  it("exports valid Python, Octave, and Gmsh decks for a 4-layer KiCad board", () => {
    const deck = exportBoardToOpenEmsDeck(FOUR_LAYER_BOARD_PCB);

    assert.strictEqual(deck.targetNet, "RF_IN");
    assert.strictEqual(deck.dielectricLayerCount, 3);
    assert.strictEqual(deck.viaCount, 3);
    assert.strictEqual(deck.portCount, 2);
    assert.ok(deck.conductorBoxCount >= 6, `Expected >= 6 copper boxes, got ${deck.conductorBoxCount}`);
    assert.ok(deck.meshCellEstimate > 1000, `Expected > 1000 cells, got ${deck.meshCellEstimate}`);

    // Python CSXCAD / openEMS checks
    assert.ok(deck.pythonScript.includes("ContinuousStructure"));
    assert.ok(deck.pythonScript.includes("openEMS("));
    assert.ok(deck.pythonScript.includes("FDTD.SetGaussExcite("));
    assert.ok(
      deck.pythonScript.includes("FDTD.SetBoundaryCond(['PML_8', 'PML_8', 'PML_8', 'PML_8', 'PML_8', 'PML_8'])"),
    );
    assert.ok(deck.pythonScript.includes("AddMaterial("));
    assert.ok(deck.pythonScript.includes("Epsilon="));
    assert.ok(deck.pythonScript.includes("Kappa="));
    assert.ok(deck.pythonScript.includes("AddBox("));
    assert.ok(deck.pythonScript.includes("AddCylinder("));
    assert.ok(deck.pythonScript.includes("AddTransform('Rotate_Z'"));
    assert.ok(deck.pythonScript.includes("AddLumpedPort(1, port_impedance"));
    assert.ok(deck.pythonScript.includes("AddLumpedPort(2, port_impedance"));
    assert.ok(deck.pythonScript.includes("DetectEdges("));
    assert.ok(deck.pythonScript.includes(".s2p"));

    // Octave openEMS checks
    assert.ok(deck.octaveScript.includes("InitFDTD("));
    assert.ok(deck.octaveScript.includes("AddMetal(CSX, 'copper')"));
    assert.ok(deck.octaveScript.includes("AddMaterial(CSX,"));
    assert.ok(deck.octaveScript.includes("AddLumpedPort(CSX,"));
    assert.ok(deck.octaveScript.includes("RunOpenEMS("));
    assert.ok(deck.octaveScript.includes("calcPort("));

    // Gmsh OpenCASCADE checks
    assert.ok(deck.gmshGeo.includes('SetFactory("OpenCASCADE");'));
    assert.ok(deck.gmshGeo.includes("Box("));
    assert.ok(deck.gmshGeo.includes("Cylinder("));
    assert.ok(deck.gmshGeo.includes("BooleanDifference{"));
    for (const group of ["Copper", "Dielectric", "Vias", "Port1", "Port2", "Airbox"]) {
      assert.ok(deck.gmshGeo.includes(`Physical Volume("${group}")`), `Missing Physical Volume("${group}") in gmshGeo`);
    }
    assert.ok(deck.gmshGeo.includes('Physical Surface("Port1")'));
    assert.ok(deck.gmshGeo.includes('Physical Surface("Port2")'));
    assert.ok(deck.gmshGeo.includes('Physical Surface("Airbox")'));
  });

  it("propagates stackup Er and loss_tangent into dielectric Kappa and Gmsh comments", () => {
    const fMaxGHz = 20;
    const deck = exportBoardToOpenEmsDeck(FOUR_LAYER_BOARD_PCB, { fMaxGHz });

    // Rogers 4350B (Er=3.66, tanD=0.0037) and FR4 core (Er=4.45, tanD=0.02)
    assert.ok(deck.pythonScript.includes("epsilon=3.66"));
    assert.ok(deck.pythonScript.includes("epsilon=4.45"));
    assert.ok(deck.octaveScript.includes("'Epsilon', 3.66"));
    assert.ok(deck.octaveScript.includes("'Epsilon', 4.45"));

    // Kappa at evalFreq = 0.5 * fMax = 10 GHz for FR4 core (4.45, 0.02):
    // 2 * pi * 10e9 * 8.854187817e-12 * 4.45 * 0.02 ~= 0.049514 S/m
    const expectedFr4Kappa = 2 * Math.PI * (0.5 * fMaxGHz * 1e9) * 8.854187817e-12 * 4.45 * 0.02;
    assert.ok(
      deck.pythonScript.includes(`kappa=${expectedFr4Kappa.toFixed(6)}`),
      `Expected FR4 kappa=${expectedFr4Kappa.toFixed(6)} in pythonScript`,
    );
    assert.ok(deck.gmshGeo.includes("Er=3.66, tanD=0.0037"));
    assert.ok(deck.gmshGeo.includes("Er=4.45, tanD=0.02"));
  });

  it("filters copper solids by targetNet while preserving GND return planes and places ports at endpoints", () => {
    const fullDeck = exportBoardToOpenEmsDeck(FOUR_LAYER_BOARD_PCB);
    const filteredDeck = exportBoardToOpenEmsDeck(FOUR_LAYER_BOARD_PCB, {
      targetNet: "CLK_AUX",
      portImpedanceOhm: 75,
    });

    assert.strictEqual(filteredDeck.targetNet, "CLK_AUX");
    assert.strictEqual(filteredDeck.portCount, 2);
    // Excluded RF_IN segments/pads and RF_IN via (retains CLK_AUX via + GND return via)
    assert.strictEqual(filteredDeck.viaCount, 2);
    assert.ok(filteredDeck.viaCount < fullDeck.viaCount);
    assert.ok(filteredDeck.conductorBoxCount < fullDeck.conductorBoxCount);

    // Reference GND zone on In1.Cu is retained -> antipad cutout is still present in Gmsh
    assert.ok(filteredDeck.gmshGeo.includes("cu_plane_"));
    assert.ok(filteredDeck.pythonScript.includes("port_impedance = 75"));

    // CLK_AUX runs from (8, 6) to (28, 6) on F.Cu; reference plane In1.Cu is below F.Cu
    assert.ok(filteredDeck.pythonScript.includes("start=[7.9, 5.9,"));
    assert.ok(filteredDeck.pythonScript.includes("start=[27.9, 5.9,"));
  });

  it("applies MUR vs PML_8 boundary conditions and scales meshCellEstimate with fMaxGHz", () => {
    const pmlDeck = exportBoardToOpenEmsDeck(FOUR_LAYER_BOARD_PCB, {
      fMaxGHz: 20,
      boundaryCondition: "PML_8",
    });
    const murDeck = exportBoardToOpenEmsDeck(FOUR_LAYER_BOARD_PCB, {
      fMaxGHz: 40,
      boundaryCondition: "MUR",
      airboxMarginMm: 8.0,
    });

    assert.ok(pmlDeck.pythonScript.includes("'PML_8'"));
    assert.ok(pmlDeck.octaveScript.includes("'PML_8'"));
    assert.ok(murDeck.pythonScript.includes("'MUR'"));
    assert.ok(murDeck.octaveScript.includes("'MUR'"));
    assert.ok(!murDeck.pythonScript.includes("PML_8"));

    assert.ok(
      murDeck.meshCellEstimate > pmlDeck.meshCellEstimate,
      `Expected 40 GHz / 8 mm airbox cells (${murDeck.meshCellEstimate}) > 20 GHz / 5 mm (${pmlDeck.meshCellEstimate})`,
    );
  });

  it("supports exportBoardToGmshGeo with KiCadBoard AST and fallback 1.6 mm 2-layer stackup", () => {
    const simplePcb = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (layers
        (0 "F.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "SIG_A")
      (segment (start 2 4) (end 18 4) (width 0.3) (layer "F.Cu") (net 1))
    )`;

    const board = parseKiCadBoard(simplePcb);
    const geoFromAst = exportBoardToGmshGeo(board);
    const geoFromSrc = exportBoardToGmshGeo(simplePcb);

    assert.strictEqual(geoFromAst, geoFromSrc);
    assert.ok(geoFromAst.includes('SetFactory("OpenCASCADE");'));
    assert.ok(geoFromAst.includes("Er=4.4, tanD=0.02"));
    assert.ok(geoFromAst.includes('Physical Volume("Copper")'));
    assert.ok(geoFromAst.includes('Physical Volume("Dielectric")'));
    assert.ok(geoFromAst.includes('Physical Volume("Port1")'));
    assert.ok(geoFromAst.includes('Physical Volume("Port2")'));
    assert.ok(geoFromAst.includes('Physical Volume("Airbox")'));
  });
});
