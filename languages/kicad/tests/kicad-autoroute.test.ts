// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEFAULT_DESIGN_RULES, runDRC } from "@modelscript/eda/ecad";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { autorouteKiCadBoard } from "../src/layout/autoroute-board.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

const SAMPLE_UNROUTED_KICAD_PCB = `(kicad_pcb
  (version 20240108)
  (generator "modelscript-test")
  (general (thickness 1.6))
  (paper "A4")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.3))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 3 "SIG_A")
  (net 7 "SIG_B")
  (net 12 "GND")
  (footprint "Resistor_SMD:R_0805"
    (layer "F.Cu")
    (at 6 10)
    (property "Reference" "R1" (at 6 10) (layer "F.SilkS"))
    (property "Value" "10k" (at 6 10) (layer "F.SilkS"))
    (pad "1" smd roundrect (at 0 0) (size 1.0 1.2) (layers "F.Cu" "F.Mask") (net 3 "SIG_A"))
    (pad "2" smd roundrect (at 0 4) (size 1.0 1.2) (layers "F.Cu" "F.Mask") (net 12 "GND"))
  )
  (footprint "Resistor_SMD:R_0805"
    (layer "F.Cu")
    (at 24 10)
    (property "Reference" "R2" (at 24 10) (layer "F.SilkS"))
    (property "Value" "10k" (at 24 10) (layer "F.SilkS"))
    (pad "1" smd roundrect (at 0 0) (size 1.0 1.2) (layers "F.Cu" "F.Mask") (net 3 "SIG_A"))
    (pad "2" smd roundrect (at 0 4) (size 1.0 1.2) (layers "F.Cu" "F.Mask") (net 12 "GND"))
  )
  (footprint "Connector:Pin_1"
    (layer "F.Cu")
    (at 15 4)
    (property "Reference" "J1" (at 15 4) (layer "F.SilkS"))
    (property "Value" "IN" (at 15 4) (layer "F.SilkS"))
    (pad "1" smd circle (at 0 0) (size 1.2 1.2) (layers "F.Cu" "F.Mask") (net 7 "SIG_B"))
  )
  (footprint "Connector:Pin_2"
    (layer "F.Cu")
    (at 15 17)
    (property "Reference" "J2" (at 15 17) (layer "F.SilkS"))
    (property "Value" "OUT" (at 15 17) (layer "F.SilkS"))
    (pad "1" smd circle (at 0 0) (size 1.2 1.2) (layers "F.Cu" "F.Mask") (net 7 "SIG_B"))
  )
  (zone (net 0) (net_name "") (layer "F.Cu")
    (keepout (tracks not_allowed) (vias allowed) (pads not_allowed) (copperpour not_allowed) (footprints not_allowed))
    (polygon (pts (xy 13 7) (xy 17 7) (xy 17 15) (xy 13 15)))
  )
  (gr_line (start 0 0) (end 30 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
  (gr_line (start 30 0) (end 30 22) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
  (gr_line (start 30 22) (end 0 22) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
  (gr_line (start 0 22) (end 0 0) (stroke (width 0.1) (type solid)) (layer "Edge.Cuts"))
)`;

describe("@modelscript/kicad — Multi-Layer PathFinder Board Autorouter", () => {
  it("autoroutes a .kicad_pcb S-expression, emits valid (segment)/(via), re-parses cleanly, and preserves net IDs/names", () => {
    const res = autorouteKiCadBoard(SAMPLE_UNROUTED_KICAD_PCB, {
      gridStepMm: 0.25,
      trackWidthMm: 0.25,
      viaDiameterMm: 0.6,
      viaDrillMm: 0.3,
      clearanceMm: 0.2,
    });

    assert.equal(res.report.converged, true);
    assert.deepEqual(res.report.routedNets.sort(), ["GND", "SIG_A", "SIG_B"]);
    assert.equal(res.report.unroutedConnections, 0);
    assert.ok(res.kicadSexpr.includes("(segment "), "Expected (segment ...) S-expressions in output");
    assert.ok(res.kicadSexpr.includes("(via "), "Expected (via ...) S-expressions in output");

    // Re-parse the emitted kicadSexpr cleanly with zero parse errors
    const reparsed = parseKiCadBoard(res.kicadSexpr);
    assert.equal(
      reparsed.diagnostics.length,
      0,
      `Expected zero parse diagnostics, got: ${JSON.stringify(reparsed.diagnostics)}`,
    );
    assert.ok(reparsed.segments.length >= 3);
    assert.ok(reparsed.vias.length >= 2);

    // Verify original non-sequential net IDs & names are preserved
    const netMap = new Map(reparsed.nets.map((n) => [n.id, n.name]));
    assert.equal(netMap.get(3), "SIG_A");
    assert.equal(netMap.get(7), "SIG_B");
    assert.equal(netMap.get(12), "GND");

    assert.ok(reparsed.segments.some((s) => s.netId === 3 && s.netName === "SIG_A"));
    assert.ok(reparsed.segments.some((s) => s.netId === 7 && s.netName === "SIG_B"));
    assert.ok(reparsed.segments.some((s) => s.netId === 12 && s.netName === "GND"));
    assert.ok(reparsed.vias.every((v) => v.netId > 0 && v.netName.length > 0));

    // Verify DRC on the re-parsed board reports 0 clearance errors
    const pcbLayout = kicadBoardToPcbLayout(reparsed);
    const expectedNets = new Map(pcbLayout.netlist.nets.map((n) => [n.id, n.pins.map((p) => p.name)]));
    const drc = runDRC({
      traces: pcbLayout.traces.map((t) => ({
        points: [
          { x: t.start[0], y: t.start[1] },
          { x: t.end[0], y: t.end[1] },
        ],
        width: t.width,
        layer: t.layer,
        netId: t.net,
        selected: false,
      })),
      pads: pcbLayout.pads.map((p, idx) => ({
        center: { x: p.center[0], y: p.center[1] },
        width: p.width,
        height: p.height,
        shape: p.shape,
        layer: p.layer,
        ...(p.layers ? { layers: p.layers } : {}),
        netId: p.net,
        component: p.component,
        pinName: String(idx + 1),
        selected: false,
      })),
      vias: pcbLayout.vias.map((v) => ({
        center: { x: v.center[0], y: v.center[1] },
        outerRadius: v.drill * 0.5 + v.annularRing,
        drillRadius: v.drill * 0.5,
        netId: v.net,
        selected: false,
      })),
      boardOutline: (pcbLayout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
      rules: { ...DEFAULT_DESIGN_RULES, minClearance: 0.2, minTraceWidth: 0.2 },
      expectedNets,
    });
    const drcErrors = drc.violations.filter((v) => v.severity === "error");
    assert.equal(drcErrors.length, 0, `Unexpected DRC errors: ${JSON.stringify(drcErrors)}`);
  });

  it("supports skipRoutedNets and parsed KiCadBoard input without mutating existing segments", () => {
    const withPreRouted = SAMPLE_UNROUTED_KICAD_PCB.replace(
      "  (gr_line (start 0 0)",
      '  (segment (start 6 14) (end 24 14) (width 0.3) (layer "B.Cu") (net 12))\n  (gr_line (start 0 0)',
    );
    const board = parseKiCadBoard(withPreRouted);
    const res = autorouteKiCadBoard(board, {
      skipRoutedNets: true,
      gridStepMm: 0.25,
      trackWidthMm: 0.25,
      clearanceMm: 0.2,
    });

    assert.equal(res.report.converged, true);
    assert.deepEqual(res.report.routedNets.sort(), ["SIG_A", "SIG_B"]);
    // Pre-routed GND segment preserved exactly
    assert.ok(
      res.pcb.segments.some(
        (s) => s.netName === "GND" && s.start[0] === 6 && s.start[1] === 14 && s.end[0] === 24 && s.end[1] === 14,
      ),
    );
    // Re-parses cleanly
    const reparsed = parseKiCadBoard(res.kicadSexpr);
    assert.equal(reparsed.diagnostics.length, 0);
  });
});
