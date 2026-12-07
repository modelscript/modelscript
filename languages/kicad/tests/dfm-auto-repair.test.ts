// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { runClosedLoopDfmRepair } from "../src/formal/dfm-auto-repair.js";
import type { KiCadFormalSpec } from "../src/formal/ecad-theory.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

describe("@modelscript/kicad — Closed-Loop CEGIS + Deterministic DFM Auto-Repair", () => {
  it("repairs narrow trace, undersized via drill/annular ring, and edge-stressed MLCC under jlcpcb-standard-2l", () => {
    const pcb = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (layers
        (0 "F.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "SIG")
      (net 2 "GND")
      (gr_line (start 0 0) (end 40 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 0) (end 40 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (footprint "Capacitor_SMD:C_0805_2012Metric"
        (layer "F.Cu")
        (at 0.5 20 90)
        (property "Reference" "C1")
        (property "Value" "100nF")
        (pad "1" smd roundrect (at -1 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (roundrect_rratio 0.25) (net 1 "SIG"))
        (pad "2" smd roundrect (at 1 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (roundrect_rratio 0.25) (net 2 "GND"))
      )
      (segment (start 15 10) (end 28 10) (width 0.08) (layer "F.Cu") (net 1))
      (via (at 28 10) (size 0.30) (drill 0.15) (layers "F.Cu" "B.Cu") (net 1))
    )`;

    const result = runClosedLoopDfmRepair(pcb, {
      fabProfileId: "jlcpcb-standard-2l",
      renderViolationSnapshots: true,
    });

    assert.strictEqual(result.converged, true);
    assert.strictEqual(result.fabProfileId, "jlcpcb-standard-2l");
    assert.strictEqual(result.finalAudit.errorCount, 0);
    assert(result.initialAudit.errorCount > 0, "Expected initial board to have DFM/DRC errors");
    assert(result.finalAudit.errorCount < result.initialAudit.errorCount);
    assert(result.appliedActions.length >= 3, `Expected >= 3 appliedActions, got ${result.appliedActions.length}`);
    assert(result.iterations.length >= 1);
    assert.strictEqual(result.iterations[result.iterations.length - 1]?.errorCount, 0);

    // Ensure repairedSource parses cleanly with widened trace, enlarged via drill, and C1 moved inward
    const reparsed = parseKiCadBoard(result.repairedSource);
    assert.strictEqual(reparsed.diagnostics.length, 0);

    assert.strictEqual(reparsed.segments.length, 1);
    assert(
      reparsed.segments[0]!.width >= 0.127 - 1e-6,
      `Expected trace width >= 0.127, got ${reparsed.segments[0]!.width}`,
    );

    assert.strictEqual(reparsed.vias.length, 1);
    const via = reparsed.vias[0]!;
    assert(via.drill >= 0.3 - 1e-6, `Expected via drill >= 0.3, got ${via.drill}`);
    assert((via.size - via.drill) / 2 >= 0.1 - 1e-6, `Expected annular ring >= 0.1, got ${(via.size - via.drill) / 2}`);

    const c1 = reparsed.footprints.find((fp) => fp.refDes === "C1");
    assert(c1 !== undefined, "Expected C1 footprint in reparsed board");
    assert(c1.at[0] >= 2.5 - 1e-6, `Expected C1 moved inward to x >= 2.5mm, got ${c1.at[0]}`);
    for (const pad of c1.pads) {
      assert(pad.boardPos[0] >= 2.5 - 1e-6, `Expected C1 pad synced inward, got ${pad.boardPos[0]}`);
    }

    // Remaining warnings (e.g., copper-imbalance on F.Cu-only test board) should produce cropped SVG viewports
    if (result.finalAudit.warningCount > 0) {
      assert(result.remainingViolationViewports.length >= 1);
      for (const snap of result.remainingViolationViewports) {
        assert.strictEqual(snap.viewBox.maxXMm - snap.viewBox.minXMm, 10);
        assert.strictEqual(snap.viewBox.maxYMm - snap.viewBox.minYMm, 10);
        assert(snap.svg.includes("<svg"));
        assert(snap.svg.includes("viewBox="));
      }
    }
  });

  it("relocates a via placed inside an SMD pad and converges with formal CEGIS spec", () => {
    const pcb = `(kicad_pcb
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
      (net 1 "SIG")
      (net 2 "GND")
      (gr_line (start 0 0) (end 40 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 0) (end 40 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (footprint "Resistor_SMD:R_0805_2012Metric"
        (layer "F.Cu")
        (at 10 20)
        (property "Reference" "R1")
        (property "Value" "10k")
        (pad "1" smd rect (at -1 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
        (pad "2" smd rect (at 1 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 2 "GND"))
      )
      (segment (start 15 10) (end 30 10) (width 0.08) (layer "F.Cu") (net 1))
      (via (at 9 20) (size 0.30) (drill 0.15) (layers "F.Cu" "B.Cu") (net 1))
    )`;

    const formalSpec: KiCadFormalSpec = {
      targetZ0Ohm: 50,
      z0TolOhm: 10,
      defaultSignalCurrentA: 0.1,
    };

    const result = runClosedLoopDfmRepair(pcb, {
      fabProfileId: "jlcpcb-standard-2l",
      runFormalCegis: true,
      formalSpec,
      maxIterations: 5,
    });

    assert.strictEqual(result.converged, true);
    assert.strictEqual(result.finalAudit.errorCount, 0);
    assert(result.cegisResult !== undefined, "Expected cegisResult when formalSpec is provided");
    assert.strictEqual(
      result.finalAudit.findings.some((f) => f.rule === "via-in-pad"),
      false,
    );

    const reparsed = parseKiCadBoard(result.repairedSource);
    const via = reparsed.vias[0]!;
    const r1Pad1 = reparsed.footprints.find((f) => f.refDes === "R1")!.pads[0]!;
    const outsidePad =
      Math.abs(via.at[0] - r1Pad1.boardPos[0]) > r1Pad1.size[0] * 0.5 ||
      Math.abs(via.at[1] - r1Pad1.boardPos[1]) > r1Pad1.size[1] * 0.5;
    assert(outsidePad, "Expected via to be moved outside R1 pad 1 bbox");
  });

  it("exits immediately on iteration 0 when board already has zero DFM errors", () => {
    const cleanPcb = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (layers
        (0 "F.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "SIG")
      (gr_line (start 0 0) (end 40 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 0) (end 40 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (segment (start 10 10) (end 30 10) (width 0.25) (layer "F.Cu") (net 1))
      (via (at 30 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
    )`;

    const result = runClosedLoopDfmRepair(cleanPcb, {
      fabProfileId: "jlcpcb-standard-2l",
    });

    assert.strictEqual(result.converged, true);
    assert.strictEqual(result.iterations.length, 1);
    assert.strictEqual(result.iterations[0]?.iteration, 0);
    assert.strictEqual(result.iterations[0]?.errorCount, 0);
    assert.strictEqual(result.appliedActions.length, 0);
    assert.strictEqual(result.remainingViolationViewports.length, 0);
    assert.strictEqual(result.lvsPreserved, true);
    assert.strictEqual(result.rolledBackIterations, 0);
  });

  it("moves edge-stressed MLCC C1 inward and reroutes affected VCC/GND nets while preserving LVS connectivity", () => {
    const pcb = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (layers
        (0 "F.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "VCC")
      (net 2 "GND")
      (gr_line (start 0 0) (end 40 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 0) (end 40 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (footprint "Capacitor_SMD:C_0805_2012Metric"
        (layer "F.Cu")
        (at 0.5 20 90)
        (property "Reference" "C1")
        (property "Value" "100nF")
        (pad "1" smd roundrect (at -1 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (roundrect_rratio 0.25) (net 1 "VCC"))
        (pad "2" smd roundrect (at 1 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (roundrect_rratio 0.25) (net 2 "GND"))
      )
      (footprint "Resistor_SMD:R_0805_2012Metric"
        (layer "F.Cu")
        (at 15 20 90)
        (property "Reference" "R1")
        (property "Value" "10k")
        (pad "1" smd rect (at -1 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
        (pad "2" smd rect (at 1 0) (size 1.2 1.4) (layers "F.Cu" "F.Mask") (net 2 "GND"))
      )
      (segment (start 0.5 19) (end 15 19) (width 0.25) (layer "F.Cu") (net 1))
      (segment (start 0.5 21) (end 15 21) (width 0.25) (layer "F.Cu") (net 2))
    )`;

    const result = runClosedLoopDfmRepair(pcb, {
      fabProfileId: "jlcpcb-standard-2l",
    });

    assert.strictEqual(result.converged, true);
    assert.strictEqual(result.finalAudit.errorCount, 0);
    assert.strictEqual(result.lvsPreserved, true);
    assert.strictEqual(result.rolledBackIterations, 0);
    assert(result.netsRerouted.length > 0, "Expected affected nets to be rerouted");
    assert(result.netsRerouted.includes("VCC"), "Expected VCC in netsRerouted");
    assert(result.netsRerouted.includes("GND"), "Expected GND in netsRerouted");
    assert.strictEqual(
      result.finalAudit.findings.some((f) => f.rule === "unconnected-net"),
      false,
      "Expected zero unconnected-net findings after rerouting",
    );
    assert.strictEqual(
      result.finalAudit.findings.some((f) => f.rule === "depanelization-edge-keepout"),
      false,
      "Expected C1 edge-keepout violation to be resolved",
    );

    const reparsed = parseKiCadBoard(result.repairedSource);
    const c1 = reparsed.footprints.find((fp) => fp.refDes === "C1");
    assert(c1 !== undefined);
    assert(c1.at[0] >= 2.5 - 1e-6, `Expected C1 moved inward >= 2.5mm, got ${c1.at[0]}`);
  });

  it("miters acute < 90 deg acid-trap trace bends while preserving LVS connectivity", () => {
    const pcb = `(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (layers
        (0 "F.Cu" signal)
        (31 "B.Cu" signal)
        (44 "Edge.Cuts" user)
      )
      (net 0 "")
      (net 1 "SIG")
      (gr_line (start 0 0) (end 40 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 0) (end 40 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 40 40) (end 0 40) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (gr_line (start 0 40) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
      (footprint "Connector:Pin_1"
        (layer "F.Cu")
        (at 10 10)
        (property "Reference" "J1")
        (property "Value" "IN")
        (pad "1" smd circle (at 0 0) (size 1.2 1.2) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
      )
      (footprint "Connector:Pin_2"
        (layer "F.Cu")
        (at 15 13)
        (property "Reference" "J2")
        (property "Value" "OUT")
        (pad "1" smd circle (at 0 0) (size 1.2 1.2) (layers "F.Cu" "F.Mask") (net 1 "SIG"))
      )
      (segment (start 10 10) (end 20 10) (width 0.25) (layer "F.Cu") (net 1))
      (segment (start 20 10) (end 15 13) (width 0.25) (layer "F.Cu") (net 1))
    )`;

    const result = runClosedLoopDfmRepair(pcb, {
      fabProfileId: "jlcpcb-standard-2l",
    });

    assert.strictEqual(result.converged, true);
    assert.strictEqual(result.finalAudit.errorCount, 0);
    assert.strictEqual(result.lvsPreserved, true);
    assert.strictEqual(result.rolledBackIterations, 0);
    assert(
      result.initialAudit.findings.some((f) => f.rule === "acid-trap"),
      "Expected initial board to trigger acid-trap finding",
    );
    assert.strictEqual(
      result.finalAudit.findings.some((f) => f.rule === "acid-trap"),
      false,
      "Expected acid-trap finding to be eliminated after mitering",
    );
    assert.strictEqual(
      result.finalAudit.findings.some((f) => f.rule === "unconnected-net"),
      false,
      "Expected zero unconnected-net findings after mitering",
    );

    const reparsed = parseKiCadBoard(result.repairedSource);
    assert.strictEqual(reparsed.diagnostics.length, 0);
    assert.strictEqual(reparsed.segments.length, 3);
  });
});
