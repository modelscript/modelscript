// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import {
  buildKiCadBoardAcSweep,
  buildKiCadBoardSiPiSpice,
  computeKiCadThermalIrOverlay,
} from "../src/dae/pcb-si-sim.js";
import { deterministicUuid, exportToKiCadPcb } from "../src/export.js";
import { resolveKiCadHover } from "../src/lsp.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

const POWER_SIGNAL_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "+5V")
  (net 2 "GND")
  (net 3 "DOT_CLOCK")
  (net 4 "DATA0")
  (footprint "Capacitor_SMD:C_0603"
    (layer "F.Cu")
    (at 20 10)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 1 "+5V"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 2 "GND"))
  )
  (segment (start 0 0) (end 80 0) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 0 5) (end 50 5) (width 0.25) (layer "F.Cu") (net 4))
  (segment (start 0 10) (end 60 10) (width 0.8) (layer "F.Cu") (net 1))
  (segment (start 0 15) (end 60 15) (width 1.0) (layer "B.Cu") (net 2))
)`;

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

describe("@modelscript/kicad — Phase 5A (SI/PI Realism, LSP Zone Hover & KiCad 8 Export)", () => {
  it("models decoupling ESR/ESL resonance dip and inductive rise in AC sweep and SPICE netlist", () => {
    const board = parseKiCadBoard(POWER_SIGNAL_PCB);

    // 100 nF + 1 nH has series resonance at ~15.9 MHz; sweep 1 MHz..1 GHz with ESR=0.05 Ohm, ESL=1 nH
    const ac = buildKiCadBoardAcSweep(board, {
      targetNets: ["+5V"],
      startFreqHz: 1e6,
      stopFreqHz: 1e9,
      points: 81,
      decapEsrOhm: 0.05,
      decapEslH: 1e-9,
    });
    const zPdn = ac.series["Z_PDN(N_5V)"];
    assert(zPdn && zPdn.length === 81);

    const minZ = Math.min(...zPdn);
    const minIdx = zPdn.indexOf(minZ);
    // Series resonance dip occurs strictly inside the sweep (not at the endpoints)
    assert(minIdx > 0 && minIdx < zPdn.length - 1, `Expected interior resonance dip, got idx=${minIdx}`);
    assert(zPdn[0]! > minZ, "Impedance at 1 MHz should exceed resonant minimum");
    assert(zPdn[zPdn.length - 1]! > minZ, "ESL should cause impedance at 1 GHz to rise above resonant minimum");

    // Verify SPICE netlist emits series R_esr_, L_esl_, and C_decap_ connected via _esr and _esl nodes
    const spice = buildKiCadBoardSiPiSpice(board, {
      targetNets: ["+5V"],
      decapEsrOhm: 0.05,
      decapEslH: 1e-9,
    });
    assert(spice.spiceNetlist.includes("R_esr_N_5V N_5V_rail N_5V_esr 5.0000e-2"));
    assert(spice.spiceNetlist.includes("L_esl_N_5V N_5V_esr N_5V_esl 1.0000e-9"));
    assert(spice.spiceNetlist.includes("C_decap_N_5V N_5V_esl 0 1.0000e-7"));
  });

  it("omits synthetic 50 Ohm reference fallback when allowSyntheticFallback is false", () => {
    const gndOnlyBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (segment (start 0 0) (end 20 0) (width 0.5) (layer "F.Cu") (net 1))
    )`);

    const withFallback = buildKiCadBoardSiPiSpice(gndOnlyBoard);
    assert(withFallback.spiceNetlist.includes("V_drv_REF"));
    assert.deepStrictEqual(withFallback.probeNodes, ["ref_near", "ref_far"]);

    const withoutFallback = buildKiCadBoardSiPiSpice(gndOnlyBoard, { allowSyntheticFallback: false });
    assert(!withoutFallback.spiceNetlist.includes("V_drv_REF"));
    assert.strictEqual(withoutFallback.selectedNets.length, 0);
    assert.strictEqual(withoutFallback.probeNodes.length, 0);
  });

  it("supports signalCurrentA and netCurrentsA overrides in computeKiCadThermalIrOverlay", () => {
    const board = parseKiCadBoard(POWER_SIGNAL_PCB);

    const baseline = computeKiCadThermalIrOverlay(board, { loadCurrentA: 1.0 });
    const withSignalCurrent = computeKiCadThermalIrOverlay(board, {
      loadCurrentA: 1.0,
      signalCurrentA: 0.02,
    });

    // Signal nets scale linearly in IR drop (0.02 / 1.0 = 0.02), while power/GND remain at loadCurrentA=1.0
    const clkRatio = withSignalCurrent["DOT_CLOCK"]!.irDropMv / baseline["DOT_CLOCK"]!.irDropMv;
    assert(Math.abs(clkRatio - 0.02) < 1e-9, `Expected 0.02 ratio, got ${clkRatio}`);
    assert(Math.abs(withSignalCurrent["+5V"]!.irDropMv - baseline["+5V"]!.irDropMv) < 1e-9);
    assert(Math.abs(withSignalCurrent["GND"]!.irDropMv - baseline["GND"]!.irDropMv) < 1e-9);

    // Explicit per-net netCurrentsA overrides take precedence over both signalCurrentA and loadCurrentA
    const withPerNet = computeKiCadThermalIrOverlay(board, {
      loadCurrentA: 1.0,
      signalCurrentA: 0.02,
      netCurrentsA: {
        DOT_CLOCK: 0.5,
        "+5V": 2.0,
      },
    });
    assert(Math.abs(withPerNet["DOT_CLOCK"]!.irDropMv / baseline["DOT_CLOCK"]!.irDropMv - 0.5) < 1e-9);
    assert(Math.abs(withPerNet["+5V"]!.irDropMv / baseline["+5V"]!.irDropMv - 2.0) < 1e-9);
    assert(Math.abs(withPerNet["DATA0"]!.irDropMv / baseline["DATA0"]!.irDropMv - 0.02) < 1e-9);
  });

  it("resolves LSP hover on copper (zone ...) spans with net, layer, clearance, and filled polygon count", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "GND")
      (zone (net 1) (net_name "GND") (layer "B.Cu")
        (connect_pads (clearance 0.35))
        (polygon (pts (xy 0 0) (xy 40 0) (xy 40 30) (xy 0 30)))
        (filled_polygon (layer "B.Cu") (pts (xy 1 1) (xy 39 1) (xy 39 29) (xy 1 29)))
        (filled_polygon (layer "B.Cu") (pts (xy 2 2) (xy 10 2) (xy 10 10) (xy 2 10)))
      )
    )`);

    assert.strictEqual(board.zones.length, 1);
    const zoneSpan = board.zones[0]!.span;
    assert(zoneSpan, "Expected parsed zone to carry SourceSpan");

    const hover = resolveKiCadHover(board, zoneSpan.startOffset + 2);
    assert(hover !== null);
    assert(hover.markdown.includes("GND"));
    assert(hover.markdown.includes("B.Cu"));
    assert(hover.markdown.includes("0.35"));
    assert(hover.markdown.includes("2"));
  });

  it("exports KiCad 8 header metadata, deterministic UUIDs, and round-trips graphicLines/graphicPolys/graphicTexts", () => {
    const u1 = deterministicUuid("fp:0:R1");
    const u2 = deterministicUuid("fp:0:R1");
    const u3 = deterministicUuid("fp:1:R2");
    assert.match(u1, UUID_V4_RE);
    assert.strictEqual(u1, u2);
    assert.notStrictEqual(u1, u3);

    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (generator "pcbnew")
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "core") (thickness 0.8) (material "FR4"))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "SIG")
      (footprint "Resistor_SMD:R_0603" (layer "F.Cu") (at 10 10)
        (property "Reference" "R1") (property "Value" "1k")
        (pad "1" smd rect (at -0.8 0) (size 0.9 0.9) (layers "F.Cu") (net 1 "SIG"))
      )
      (gr_rect (start 0 0) (end 50 40) (layer "Edge.Cuts") (width 0.1))
      (segment (start 9.2 10) (end 20 10) (width 0.25) (layer "F.Cu") (net 1))
      (arc (start 20 10) (mid 25 12) (end 30 10) (width 0.25) (layer "F.Cu") (net 1))
      (via (at 30 10) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
      (zone (net 1) (net_name "SIG") (layer "B.Cu")
        (connect_pads (clearance 0.25))
        (polygon (pts (xy 2 2) (xy 48 2) (xy 48 38) (xy 2 38)))
      )
    )`);

    const layout = kicadBoardToPcbLayout(board);
    layout.graphicLines = [{ start: [5, 5], end: [15, 5], width: 0.2, layer: "TopSilkscreen" }];
    layout.graphicPolys = [
      {
        vertices: [
          [12, 12],
          [18, 12],
          [18, 16],
          [12, 16],
        ],
        layer: "TopSolderMask",
        filled: true,
      },
      {
        vertices: [
          [22, 12],
          [28, 12],
          [25, 18],
        ],
        layer: "BottomSilkscreen",
        filled: false,
      },
    ];
    layout.graphicTexts = [
      {
        text: "REV A",
        at: [25, 32],
        rotation: 90,
        charHeightMm: 1.5,
        strokeWidthMm: 0.2,
        layer: "TopSilkscreen",
      },
    ];

    const exported = exportToKiCadPcb(layout);

    // Header metadata right after (generator ...)
    assert(exported.includes('  (generator "modelscript")\n  (general (thickness 0.87))\n  (paper "A4")'));

    // Deterministic UUIDs emitted on footprint, pad, segment, arc, via, and zone
    const uuidMatches =
      exported.match(/\(uuid "[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}"\)/g) ?? [];
    assert.strictEqual(
      uuidMatches.length,
      6,
      `Expected 6 UUIDs (fp, pad, seg, arc, via, zone), got ${uuidMatches.length}`,
    );

    // Canonical layers mapped back to KiCad names in gr_line / gr_poly / gr_text
    assert(exported.includes('(gr_line (start 5 5) (end 15 5) (stroke (width 0.2) (type solid)) (layer "F.SilkS"))'));
    assert(
      exported.includes(
        '(gr_poly (pts (xy 12 12) (xy 18 12) (xy 18 16) (xy 12 16)) (stroke (width 0.15) (type solid)) (fill yes) (layer "F.Mask"))',
      ),
    );
    assert(
      exported.includes(
        '(gr_poly (pts (xy 22 12) (xy 28 12) (xy 25 18)) (stroke (width 0.15) (type solid)) (fill none) (layer "B.SilkS"))',
      ),
    );
    assert(
      exported.includes(
        '(gr_text "REV A" (at 25 32 90) (layer "F.SilkS") (effects (font (size 1.5 1.5) (thickness 0.2))))',
      ),
    );

    // Round-trip back through parser and cad-bridge
    const reparsed = parseKiCadBoard(exported);
    assert.strictEqual(reparsed.diagnostics.length, 0);
    assert.strictEqual(reparsed.graphicLines?.length, 1);
    assert.deepStrictEqual(reparsed.graphicLines?.[0], {
      start: [5, 5],
      end: [15, 5],
      width: 0.2,
      layer: "F.SilkS",
    });
    assert.strictEqual(reparsed.graphicPolys?.length, 2);
    assert.strictEqual(reparsed.graphicPolys?.[0]?.filled, true);
    assert.strictEqual(reparsed.graphicPolys?.[0]?.layer, "F.Mask");
    assert.strictEqual(reparsed.graphicPolys?.[1]?.filled, false);
    assert.strictEqual(reparsed.graphicPolys?.[1]?.layer, "B.SilkS");
    assert.strictEqual(reparsed.graphicTexts?.length, 3);
    const revA = reparsed.graphicTexts?.find((t) => t.text === "REV A");
    assert(revA, "Expected REV A graphicText after round-trip");
    assert.strictEqual(revA.rotation, 90);
    assert.strictEqual(revA.layer, "F.SilkS");
  });
});
