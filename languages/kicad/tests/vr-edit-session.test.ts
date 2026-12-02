// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";
import {
  boardMmToVr3d,
  buildRatsnest3dMeshComponent,
  PcbVrEditSession,
  vr3dToBoardMm,
} from "../src/vr-edit-session.js";

const VR_EDIT_TEST_BOARD = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup (stackup
    (layer "F.Cu" (type "copper") (thickness 0.035))
    (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.2))
    (layer "B.Cu" (type "copper") (thickness 0.035))
  ))
  (net 0 "")
  (net 1 "SIG_A")
  (net 2 "GND")
  (gr_rect (start 0 0) (end 40 30) (layer "Edge.Cuts") (width 0.1))
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 10 15)
    (property "Reference" "R1" (at 0 0 0) (layer "F.SilkS"))
    (property "Value" "10k" (at 0 1 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "SIG_A"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 24 15)
    (property "Reference" "R2" (at 0 0 0) (layer "F.SilkS"))
    (property "Value" "4.7k" (at 0 1 0) (layer "F.SilkS"))
    (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "SIG_A"))
    (pad "2" smd rect (at 0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 2 "GND"))
  )
)`;

describe("PcbVrEditSession & 3D/VR Interactive Footprint Editing", () => {
  it("converts board mm coordinates <-> Three.js Y-up VR coordinates accurately", () => {
    const session = PcbVrEditSession.fromKiCadSource(VR_EDIT_TEST_BOARD);
    const frame = session.getFrame();
    assert.strictEqual(frame.widthMm, 40);
    assert.strictEqual(frame.heightMm, 30);
    assert.deepStrictEqual(frame.centerMm, [20, 15]);
    assert.ok(Math.abs(frame.thicknessMm - 1.6) < 1e-6);

    const ptWorld = boardMmToVr3d(10, 22.5, 0.8, frame);
    const ptBack = vr3dToBoardMm(ptWorld, frame);
    assert.ok(Math.abs(ptBack.x - 10) < 1e-9);
    assert.ok(Math.abs(ptBack.y - 22.5) < 1e-9);
  });

  it("picks footprints in 3D space and performs grab/drag/snap/commit with live 3D ratsnest updates", () => {
    const session = PcbVrEditSession.fromKiCadSource(VR_EDIT_TEST_BOARD, {
      gridMm: 0.5,
      snapToGrid: true,
    });
    const frame = session.getFrame();
    const initialSnap = session.getSnapshot();
    assert.strictEqual(initialSnap.footprints.length, 2);
    assert.ok(initialSnap.ratsnestSegments.length >= 2);
    const initialRatsLen = initialSnap.totalRatsnestLengthMm;

    // Pick R2 from its 3D XZ coordinate
    const r2World = boardMmToVr3d(24.1, 14.9, 0.8, frame);
    const picked = session.pickComponentAt3d(r2World[0], r2World[2]);
    assert.strictEqual(picked, "R2");

    // Begin grab at r2World and drag -6 mm in X (closer to R1)
    session.beginGrab("R2", r2World);
    const dragTargetWorld = boardMmToVr3d(18.1, 14.9, 0.8, frame);
    const midSnap = session.updateGrab(dragTargetWorld);
    assert.strictEqual(midSnap.isGrabbing, true);

    const movedR2Mid = midSnap.footprints.find((f) => f.refdes === "R2");
    assert.ok(movedR2Mid);
    assert.ok(Math.abs(movedR2Mid.xMm - 18) < 1e-6);
    assert.ok(midSnap.totalRatsnestLengthMm < initialRatsLen);

    // Commit grab -> collapses drag into a single undoable transaction
    const committed = session.commitGrab();
    assert.strictEqual(committed.isGrabbing, false);
    assert.strictEqual(committed.canUndo, true);

    // Undo restores original R2 position & ratsnest length in one step
    const undone = session.undo();
    const r2Restored = undone.footprints.find((f) => f.refdes === "R2");
    assert.ok(r2Restored);
    assert.strictEqual(r2Restored.xMm, 24);
    assert.strictEqual(undone.canUndo, false);
    assert.strictEqual(undone.canRedo, true);

    // Redo re-applies
    const redone = session.redo();
    const r2Redone = redone.footprints.find((f) => f.refdes === "R2");
    assert.ok(r2Redone);
    assert.strictEqual(r2Redone.xMm, 18);
  });

  it("cancels an active grab without polluting the undo stack", () => {
    const session = PcbVrEditSession.fromKiCadSource(VR_EDIT_TEST_BOARD);
    const frame = session.getFrame();
    const startW = boardMmToVr3d(10, 15, 0.8, frame);
    const moveW = boardMmToVr3d(20, 20, 0.8, frame);

    session.beginGrab("R1", startW);
    session.updateGrab(moveW);
    const cancelled = session.cancelGrab();
    const r1 = cancelled.footprints.find((f) => f.refdes === "R1");
    assert.ok(r1);
    assert.strictEqual(r1.xMm, 10);
    assert.strictEqual(r1.yMm, 15);
    assert.strictEqual(cancelled.canUndo, false);
    assert.strictEqual(cancelled.isGrabbing, false);
  });

  it("rotates selected footprint, builds valid 3D overlay meshes, and serializes back to .kicad_pcb", () => {
    const session = PcbVrEditSession.fromKiCadSource(VR_EDIT_TEST_BOARD, {
      gridMm: 1,
      snapToGrid: true,
    });
    session.selectComponent("R1");
    session.moveSelectedToBoardMm(12, 16);
    const rotated = session.rotateSelected(90);
    const r1 = rotated.footprints.find((f) => f.refdes === "R1");
    assert.ok(r1);
    assert.strictEqual(r1.xMm, 12);
    assert.strictEqual(r1.yMm, 16);
    assert.strictEqual(r1.rotationDeg, 90);

    const overlays = session.buildOverlayMeshComponents();
    const ratsMesh = overlays.find((m) => m.name === "PCB_VR_Live_Ratsnest");
    const ringMesh = overlays.find((m) => m.name === "PCB_VR_Selected_Footprint");
    assert.ok(ratsMesh);
    assert.ok(ringMesh);
    assert.ok(ratsMesh.proceduralMesh.vertices.length >= 18);
    assert.ok(ratsMesh.proceduralMesh.indices.length >= 12);
    assert.ok(ringMesh.proceduralMesh.vertices.length > 0);
    for (let i = 0; i < ratsMesh.proceduralMesh.vertices.length; i++) {
      assert.ok(Number.isFinite(ratsMesh.proceduralMesh.vertices[i]));
    }

    assert.strictEqual(buildRatsnest3dMeshComponent([]), null);

    // Export updated .kicad_pcb and verify parser round-trip
    const exported = session.exportKiCadSource();
    const reparsed = parseKiCadBoard(exported);
    const reparsedR1 = reparsed.footprints.find((fp) => fp.refDes === "R1");
    assert.ok(reparsedR1);
    assert.strictEqual(reparsedR1.at[0], 12);
    assert.strictEqual(reparsedR1.at[1], 16);
    assert.strictEqual(reparsedR1.rotation, 90);
  });
});
