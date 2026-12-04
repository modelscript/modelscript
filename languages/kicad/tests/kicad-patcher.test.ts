// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { patchKiCadFootprintTransform } from "../src/index.js";

describe("KiCad PCB 3D Gizmo Footprint Writeback", () => {
  const kicad8Board = `(kicad_pcb (version 20240108)
  (footprint "Package_SO:SOIC-8"
    (layer "F.Cu")
    (at 100 50 90)
    (property "Reference" "U1" (at 0 -3 0))
    (property "Value" "NE555" (at 0 3 0))
    (pad "1" smd rect (at -2.7 -1.9 90) (size 1.5 0.6))
  )
  (module "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (at 120 60)
    (fp_text reference "R1" (at 0 -1.5))
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.9))
  )
)`;

  it("translates a KiCad 8 footprint (at x y angle) in XZ-plane and preserves nested pads/properties", () => {
    const res = patchKiCadFootprintTransform(kicad8Board, "pcb_fp_U1", {
      mode: "translate",
      delta: [4, 0, -2],
      boardScale: 0.5,
    });
    assert.strictEqual(res.applied, true);
    assert.ok(res.updatedSource.includes("(at 108 46 90)"));
    // Nested property and pad (at ...) must remain untouched
    assert.ok(res.updatedSource.includes('(property "Reference" "U1" (at 0 -3 0))'));
    assert.ok(res.updatedSource.includes('(pad "1" smd rect (at -2.7 -1.9 90)'));
  });

  it("rotates a legacy (module ...) footprint around Y and updates (at x y angle)", () => {
    const res = patchKiCadFootprintTransform(kicad8Board, "R1", {
      mode: "rotate",
      delta: [0, -90, 0],
    });
    assert.strictEqual(res.applied, true);
    assert.ok(res.updatedSource.includes("(at 120 60 90)"));
  });

  it("locks scale operations on KiCad footprints", () => {
    const res = patchKiCadFootprintTransform(kicad8Board, "U1", {
      mode: "scale",
      delta: [0.2, 0.2, 0.2],
    });
    assert.strictEqual(res.applied, false);
    assert.strictEqual(res.locked, true);
    assert.strictEqual(res.updatedSource, kicad8Board);
  });
});
