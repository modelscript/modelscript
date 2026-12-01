// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { buildKiCadBoardAcSweep, buildKiCadBoardSiPiSpice } from "../src/dae/dae-lower.js";
import { exportToKiCadPcb } from "../src/export.js";
import { checkKiCadDiffPairSkew, lintKiCadSchematic } from "../src/lints/index.js";
import { extractBoardParasitics } from "../src/parasitics.js";
import { parseKiCadBoard, parseKiCadSchematic } from "../src/parser/kicad-parser.js";
import { kicadProjectToDesignRules, parseKiCadProject } from "../src/project.js";
import { extractSchematicNetlist } from "../src/schematic-netlist.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

const PCB_EXAMPLES = [
  "01-resistor-breakout-pcb/breakout.kicad_pcb",
  "02-led-indicator-board/led_board.kicad_pcb",
  "03-555-blinker-pcb/blinker.kicad_pcb",
  "04-buck-converter-power-board/buck.kicad_pcb",
  "05-can-bus-motor-sensor-node/can_node.kicad_pcb",
] as const;

const SCHEMATIC_PROJECT_EXAMPLES = [
  {
    name: "03-555-blinker-pcb",
    sch: "03-555-blinker-pcb/blinker.kicad_sch",
    pro: "03-555-blinker-pcb/blinker.kicad_pro",
  },
  {
    name: "04-buck-converter-power-board",
    sch: "04-buck-converter-power-board/buck.kicad_sch",
    pro: "04-buck-converter-power-board/buck.kicad_pro",
  },
  {
    name: "05-can-bus-motor-sensor-node",
    sch: "05-can-bus-motor-sensor-node/can_node.kicad_sch",
    pro: "05-can-bus-motor-sensor-node/can_node.kicad_pro",
  },
] as const;

describe("@modelscript/kicad — Examples End-to-End & Phase 6 Features", () => {
  for (const relPath of PCB_EXAMPLES) {
    it(`parses, bridges, extracts parasitics, builds SI/PI + AC sweep, and round-trips ${relPath}`, () => {
      const source = fs.readFileSync(path.join(EXAMPLES_DIR, relPath), "utf8");
      const board = parseKiCadBoard(source);
      assert.strictEqual(
        board.diagnostics.length,
        0,
        `Unexpected diagnostics in ${relPath}: ${board.diagnostics.map((d) => d.message).join("; ")}`,
      );
      assert(board.footprints.length > 0, `${relPath} should contain footprints`);
      assert(board.nets.length > 0, `${relPath} should contain nets`);

      const layout = kicadBoardToPcbLayout(board);
      assert.strictEqual(layout.netlist.components.length, board.footprints.length);

      const parasitics = extractBoardParasitics(board);
      assert(Object.keys(parasitics.nets).length > 0, `${relPath} should have extracted net summaries`);

      const spice = buildKiCadBoardSiPiSpice(board);
      assert(spice.spiceNetlist.toLowerCase().includes(".tran"), `${relPath} SI/PI SPICE netlist should contain .TRAN`);
      assert(spice.selectedNets.length > 0, `${relPath} should select at least one net for SI/PI simulation`);

      const acSweep = buildKiCadBoardAcSweep(board);
      assert(acSweep.frequenciesHz.length > 0, `${relPath} AC sweep should produce frequency points`);
      assert(Object.keys(acSweep.series).length > 0, `${relPath} AC sweep should produce response series`);

      const exported = exportToKiCadPcb(layout);
      const roundTripped = parseKiCadBoard(exported);
      assert.strictEqual(
        roundTripped.diagnostics.length,
        0,
        `Round-trip parse failed for ${relPath}: ${roundTripped.diagnostics.map((d) => d.message).join("; ")}`,
      );
      assert.strictEqual(roundTripped.footprints.length, board.footprints.length);
    });
  }

  for (const entry of SCHEMATIC_PROJECT_EXAMPLES) {
    it(`parses schematic and project rules for ${entry.name}`, () => {
      const schSource = fs.readFileSync(path.join(EXAMPLES_DIR, entry.sch), "utf8");
      const sch = parseKiCadSchematic(schSource);
      assert.strictEqual(
        sch.diagnostics.length,
        0,
        `Unexpected diagnostics in ${entry.sch}: ${sch.diagnostics.map((d) => d.message).join("; ")}`,
      );
      assert(sch.symbols.length > 0, `${entry.sch} should contain symbol instances`);

      const { netlist } = extractSchematicNetlist(sch);
      assert(netlist.components.length > 0, `${entry.sch} netlist should contain components`);
      assert(Array.isArray(netlist.nets), `${entry.sch} netlist should expose nets array`);
      assert(
        sch.labels.length > 0 || sch.wires.length > 0,
        `${entry.sch} should contain schematic connectivity elements`,
      );

      const proSource = fs.readFileSync(path.join(EXAMPLES_DIR, entry.pro), "utf8");
      const project = parseKiCadProject(proSource);
      const rules = kicadProjectToDesignRules(project);
      assert(rules.minTraceWidth > 0);
      assert(rules.minClearance > 0);
    });
  }

  it("extracts rotated board-space courtyardBbox from F.CrtYd geometry", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (footprint "Package_SO:SOIC-8"
        (layer "F.Cu")
        (at 100 50 90)
        (fp_rect (start -2 -3) (end 2 3) (stroke (width 0.05) (type default)) (fill none) (layer "F.CrtYd"))
      )
    )`);
    assert.strictEqual(board.footprints.length, 1);
    const bbox = board.footprints[0]!.courtyardBbox;
    assert(bbox !== undefined, "courtyardBbox should be extracted from F.CrtYd fp_rect");
    // Local [-2, 2] x [-3, 3] rotated +90 deg (KiCad CCW or CW) -> half-extents swap to [3, 2] around (100, 50)
    assert(Math.abs(bbox[0] - 97) < 1e-6);
    assert(Math.abs(bbox[1] - 48) < 1e-6);
    assert(Math.abs(bbox[2] - 103) < 1e-6);
    assert(Math.abs(bbox[3] - 52) < 1e-6);
  });

  it("reports K5002 when diff-pair skew exceeds threshold and passes when length-matched", () => {
    const mismatched = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "USB_DP")
      (net 2 "USB_DN")
      (segment (start 0 0) (end 20 0) (width 0.2) (layer "F.Cu") (net 1))
      (segment (start 0 1) (end 15 1) (width 0.2) (layer "F.Cu") (net 2))
    )`);
    const skewDiags = checkKiCadDiffPairSkew(mismatched, 0.5);
    assert.strictEqual(skewDiags.length, 1);
    assert.strictEqual(skewDiags[0]!.code, "K5002");

    const matched = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "USB_DP")
      (net 2 "USB_DN")
      (segment (start 0 0) (end 20 0) (width 0.2) (layer "F.Cu") (net 1))
      (segment (start 0 1) (end 19.75 1) (width 0.2) (layer "F.Cu") (net 2))
    )`);
    assert.strictEqual(checkKiCadDiffPairSkew(matched, 0.5).length, 0);
  });

  it("suppresses matching ERC diagnostics when erc_exclusions is declared", () => {
    const libDef = `(lib_symbols
      (symbol "Logic:BUF"
        (symbol "BUF_1_1"
          (pin power_in line (at -5.08 0 0) (length 2.54)
            (name "VCC" (effects (font (size 1.27 1.27))))
            (number "1" (effects (font (size 1.27 1.27))))
          )
        )
      )
    )`;
    const baseSch = `(kicad_sch
      (version 20231120)
      ${libDef}
      (symbol (lib_id "Logic:BUF") (at 50 50 0) (unit 1)
        (property "Reference" "U1" (at 50 45 0))
        (property "Value" "BUF" (at 50 55 0))
      )
      (wire (pts (xy 44.92 50) (xy 35 50)))
      (label "VDD" (at 35 50 0))
    )`;
    const unexcluded = parseKiCadSchematic(baseSch);
    const diagsBefore = lintKiCadSchematic(unexcluded);
    assert(
      diagsBefore.some((d) => d.code === "K3003"),
      "Expected K3003 for undriven power_in pin before erc_exclusions",
    );

    const excludedSch = parseKiCadSchematic(`(kicad_sch
      (version 20231120)
      ${libDef}
      (symbol (lib_id "Logic:BUF") (at 50 50 0) (unit 1)
        (property "Reference" "U1" (at 50 45 0))
        (property "Value" "BUF" (at 50 55 0))
      )
      (wire (pts (xy 44.92 50) (xy 35 50)))
      (label "VDD" (at 35 50 0))
      (erc_exclusions "K3003")
    )`);
    const diagsAfter = lintKiCadSchematic(excludedSch);
    assert(!diagsAfter.some((d) => d.code === "K3003"), 'Expected K3003 to be suppressed by (erc_exclusions "K3003")');
  });
});
