// SPDX-License-Identifier: AGPL-3.0-or-later

import { ProofManifestGenerator } from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import { repairKiCadBoard } from "../src/formal/cegis-repair.js";
import { type KiCadFormalSpec, verifyKiCadBoardFormal } from "../src/formal/ecad-theory.js";
import { lintKiCadBoard } from "../src/lints/index.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

describe("@modelscript/kicad — CEGIS Board Repair Loop", () => {
  it("repairs impedance, ampacity, diff-pair skew, crosstalk spacing, DRC, and unpoured GND zone into a certified .kicad_pcb", () => {
    const source = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
          (layer "In1.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 2" (type "core") (thickness 1.0) (material "FR4") (epsilon_r 4.3))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "GND")
      (net 2 "HIGH_Z_SIG")
      (net 3 "PWR_5V")
      (net 4 "USB_DP")
      (net 5 "USB_DN")
      (net 6 "CLK_AGGRESSOR")
      (net 7 "DATA_VICTIM")
      (gr_line (start 0 0) (end 60 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 60 0) (end 60 50) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 60 50) (end 0 50) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 50) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (segment (start 10 8) (end 40 8) (width 0.12) (layer "F.Cu") (net 2))
      (segment (start 10 14) (end 35 14) (width 0.12) (layer "F.Cu") (net 3))
      (segment (start 10 22) (end 30 22) (width 0.36) (layer "F.Cu") (net 4))
      (segment (start 10 22.46) (end 34 22.46) (width 0.36) (layer "F.Cu") (net 5))
      (segment (start 10 34) (end 30 34) (width 0.36) (layer "F.Cu") (net 6))
      (segment (start 10 34.46) (end 30 34.46) (width 0.36) (layer "F.Cu") (net 7))
      (zone (net 1) (net_name "GND") (layer "B.Cu")
        (connect_pads (clearance 0.25))
        (polygon (pts (xy 2 2) (xy 58 2) (xy 58 48) (xy 2 48)))
      )
    )`;

    const board = parseKiCadBoard(source);
    const snapshot = JSON.stringify(board);

    const initialLints = lintKiCadBoard(board);
    assert(
      initialLints.some((d) => d.code === "K5003"),
      "Expected initial board to have an unpoured GND zone (K5003)",
    );

    const spec: KiCadFormalSpec = {
      targetZ0Ohm: 50,
      z0TolOhm: 6,
      maxSkewMm: 0.5,
      maxCrosstalkNext: 0.05,
      netCurrentsA: {
        PWR_5V: 0.9,
      },
      defaultSignalCurrentA: 0.1,
    };

    const result = repairKiCadBoard(board, spec);

    // Input board must never be mutated
    assert.strictEqual(JSON.stringify(board), snapshot);

    assert.strictEqual(result.initialReport.sat, false);
    const initialKinds = new Set(result.initialReport.repairs.map((r) => r.kind));
    assert(initialKinds.has("trace_width"), "Expected initial trace_width violation");
    assert(initialKinds.has("ampacity_width"), "Expected initial ampacity_width violation");
    assert(initialKinds.has("diff_pair_length"), "Expected initial diff_pair_length violation");
    assert(initialKinds.has("trace_spacing"), "Expected initial trace_spacing violation");
    assert.strictEqual(result.converged, true);
    assert.strictEqual(result.finalReport.sat, true);
    assert(result.appliedRepairs.length > 0);
    assert(result.iterations.length >= 2);

    const lastIter = result.iterations[result.iterations.length - 1];
    assert(lastIter !== undefined);
    assert.strictEqual(lastIter.sat, true);
    assert.strictEqual(lastIter.drcErrors, 0);
    assert.strictEqual(lastIter.unpouredZones, 0);

    // Proof manifest reflects passed checks and verifies cleanly
    assert.strictEqual(result.proofManifest.isCertifiedCompliant, true);
    assert.strictEqual(
      result.proofManifest.items.every((item) => item.verificationStatus === "CERTIFIED_SAFE"),
      true,
    );
    assert.strictEqual(ProofManifestGenerator.verifyManifest(result.proofManifest).isValid, true);

    // Round-trip re-parsed .kicad_pcb has 0 parser diagnostics, 0 lints (no K5003), and passes formal verification
    const reparsed = parseKiCadBoard(result.repairedSource);
    assert.strictEqual(reparsed.diagnostics.length, 0);

    const reparsedLints = lintKiCadBoard(reparsed);
    assert.strictEqual(
      reparsedLints.some((d) => d.code === "K5003"),
      false,
      "Repaired board must not have K5003 unpoured zone diagnostics",
    );
    assert.strictEqual(reparsedLints.length, 0);

    const reVerified = verifyKiCadBoardFormal(reparsed, spec);
    assert.strictEqual(reVerified.sat, true);
  });

  it("handles 0-length segments safely in diff_pair_length repair and respects minTraceWidthMm DRC clamping", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "SIG_P")
      (net 2 "SIG_N")
      (gr_line (start 0 0) (end 50 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 50 0) (end 50 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 50 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (segment (start 10 10) (end 20 10) (width 0.32) (layer "F.Cu") (net 1))
      (segment (start 20 10) (end 20 10) (width 0.32) (layer "F.Cu") (net 1))
      (segment (start 10 14) (end 23 14) (width 0.32) (layer "F.Cu") (net 2))
    )`);

    const spec: KiCadFormalSpec = {
      targetZ0Ohm: 50,
      z0TolOhm: 10,
      maxSkewMm: 0.2,
    };

    const result = repairKiCadBoard(board, spec, {
      minTraceWidthMm: 0.35,
    });

    assert.strictEqual(result.converged, true);
    assert.strictEqual(result.finalReport.sat, true);
    for (const seg of result.repairedBoard.segments) {
      assert(Number.isFinite(seg.end[0]) && Number.isFinite(seg.end[1]));
      assert(seg.width >= 0.35 - 1e-6);
    }
  });
});
