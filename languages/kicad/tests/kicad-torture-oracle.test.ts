// SPDX-License-Identifier: AGPL-3.0-or-later

import { generateManufacturingFiles } from "@modelscript/eda/ecad";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { exportToKiCadPcb } from "../src/export.js";
import { checkKiCadDiffPairSkew, lintKiCadBoard } from "../src/lints/index.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";
import {
  evaluateKiCadDruCondition,
  parseKiCadDru,
  resolveKiCadDruConstraintsForContext,
  resolveKiCadDruPairwiseClearance,
} from "../src/project.js";
import { detectGerbv, detectKiCadCli, runKiCadOracleBatch, validateGerbersWithGerbv } from "./kicad-cli-oracle.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "fixtures");
const TORTURE_PCB_PATH = path.join(FIXTURES_DIR, "torture-test.kicad_pcb");
const TORTURE_DRU_PATH = path.join(FIXTURES_DIR, "torture-test.kicad_dru");

describe("@modelscript/kicad — Torture-Test Board & Containerized Oracle Harness", () => {
  it("parses torture-test.kicad_pcb cleanly with 4 copper layers, cutout, oval drill, keepout, courtyards, zones, and diff-pair", () => {
    const src = fs.readFileSync(TORTURE_PCB_PATH, "utf8");
    const board = parseKiCadBoard(src);

    assert.strictEqual(
      board.diagnostics.length,
      0,
      `Expected 0 parse diagnostics, got: ${board.diagnostics.map((d) => d.message).join("; ")}`,
    );
    const lintDiags = lintKiCadBoard(board);
    assert.strictEqual(
      lintDiags.length,
      0,
      `Expected 0 board lint diagnostics, got: ${lintDiags.map((d) => `${d.code}: ${d.message}`).join("; ")}`,
    );
    assert.strictEqual(checkKiCadDiffPairSkew(board, 0.5).length, 0);

    // 4 copper stackup layers + dielectric layers
    const copperLayers = board.stackup.filter((s) => s.type === "copper").map((s) => s.name);
    assert.deepStrictEqual(copperLayers, ["F.Cu", "In1.Cu", "In2.Cu", "B.Cu"]);
    assert(board.stackup.some((s) => s.type === "core" || s.type === "prepreg"));

    // Closed Edge.Cuts outline + interior rectangular cutout
    assert.strictEqual(board.outline.length, 4);
    assert(board.outlineHoles && board.outlineHoles.length === 1);
    assert.strictEqual(board.outlineHoles[0]!.length, 4);

    // Oval/slotted drill pads on J1
    const j1 = board.footprints.find((f) => f.refDes === "J1");
    assert(j1, "Expected USB-C footprint J1");
    const slottedPads = j1.pads.filter(
      (p) => p.shape === "oval" && p.drillSize && p.drillSize[0] === 1.2 && p.drillSize[1] === 2.4,
    );
    assert.strictEqual(slottedPads.length, 2, "Expected 2 oval slotted pads (drill oval 1.2 2.4)");

    // Courtyard bounding boxes on footprints
    for (const ref of ["J1", "U1", "R1", "C1"]) {
      const fp = board.footprints.find((f) => f.refDes === ref);
      assert(fp && fp.courtyardBbox !== undefined, `Expected courtyardBbox on ${ref}`);
    }

    // Keepout zone
    assert(board.keepoutZones && board.keepoutZones.length >= 1, "Expected keepout zone");
    const ko = board.keepoutZones[0]!;
    assert.strictEqual(ko.noTracks, true);
    assert.strictEqual(ko.noVias, true);
    assert.strictEqual(ko.noPads, true);
    assert.strictEqual(ko.noCopperPour, true);
    assert.strictEqual(ko.noFootprints, true);

    // Filled polygons on B.Cu (GND) and In1.Cu (+3V3)
    const gndZone = board.zones.find((z) => z.layer === "B.Cu" && z.netName === "GND");
    const pwrZone = board.zones.find((z) => z.layer === "In1.Cu" && z.netName === "+3V3");
    assert(gndZone?.filledPolygons && gndZone.filledPolygons.length >= 1, "Expected B.Cu GND filled_polygon");
    assert(pwrZone?.filledPolygons && pwrZone.filledPolygons.length >= 1, "Expected In1.Cu +3V3 filled_polygon");

    // Diff-pair segments
    assert(
      board.segments.some((s) => s.netName === "USB_DP"),
      "Expected USB_DP segments",
    );
    assert(
      board.segments.some((s) => s.netName === "USB_DN"),
      "Expected USB_DN segments",
    );

    // F.SilkS graphics
    assert(
      board.graphicLines?.some((g) => g.layer === "F.SilkS"),
      "Expected F.SilkS graphic lines",
    );
    assert(
      board.graphicTexts?.some((g) => g.layer === "F.SilkS"),
      "Expected F.SilkS graphic texts",
    );
  });

  it("parses and evaluates torture-test.kicad_dru with priority 10 override, pairwise A/B, and Pin_Count rules", () => {
    const druSrc = fs.readFileSync(TORTURE_DRU_PATH, "utf8");
    const dru = parseKiCadDru(druSrc);
    assert.strictEqual(dru.diagnostics.length, 0);
    assert.strictEqual(dru.version, 1);
    assert(dru.rules.some((r) => r.priority === 10));

    // Direct condition checks
    assert.strictEqual(evaluateKiCadDruCondition("A.Pin_Count >= 4", { pinCount: 8 }), true);
    assert.strictEqual(evaluateKiCadDruCondition("A.Pin_Count >= 4", { pinCount: 2 }), false);
    assert.strictEqual(
      evaluateKiCadDruCondition("A.NetClass == 'HV' && B.NetClass == 'LV'", { netClass: "HV" }, { netClass: "LV" }),
      true,
    );

    // Priority 10 override on A.Pin_Count >= 4 beats base priority 1 clearance (0.12mm < 0.15mm)
    const icConstraints = resolveKiCadDruConstraintsForContext(dru, { pinCount: 8 });
    assert.strictEqual(icConstraints.clearance, 0.12);
    assert.strictEqual(icConstraints.trackWidth, 0.12);
    assert.strictEqual(icConstraints.holeClearance, 0.25);
    assert.strictEqual(icConstraints.edgeClearance, 0.3);

    // Base rule applies for 2-pin passives
    const passiveConstraints = resolveKiCadDruConstraintsForContext(dru, { pinCount: 2 });
    assert.strictEqual(passiveConstraints.clearance, 0.15);
    assert.strictEqual(passiveConstraints.holeClearance, 0.25);

    // Pairwise HV <-> LV clearance rule (symmetric)
    const hvLv = resolveKiCadDruPairwiseClearance(dru, { netClass: "HV" }, { netClass: "LV" }, 0.15);
    assert.strictEqual(hvLv.clearanceMm, 0.8);
    assert.strictEqual(hvLv.ruleName, "HV to LV Creepage Clearance");
  });

  it("bridges torture-test.kicad_pcb -> generateManufacturingFiles (Gerber X2 + Excellon G85) and round-trips exportToKiCadPcb", () => {
    const src = fs.readFileSync(TORTURE_PCB_PATH, "utf8");
    const board = parseKiCadBoard(src);
    const layout = kicadBoardToPcbLayout(board);

    const files = generateManufacturingFiles(layout);
    const topCopper = files.find((f) => f.layer === "TopCopper");
    assert(topCopper, "Expected TopCopper Gerber output");
    assert(
      topCopper.content.includes("%TF.GenerationSoftware,ModelScript,CAD,0.1*%"),
      "Expected Gerber X2 software header",
    );
    assert(topCopper.content.includes("%TF.FileFunction,Copper,L1,Top*%"), "Expected Gerber X2 FileFunction");
    assert(topCopper.content.includes("%TF.Part,Single*%"), "Expected Gerber X2 Part header");
    assert(topCopper.content.includes("%TA.AperFunction,"), "Expected Gerber X2 aperture attributes");

    const drill = files.find((f) => f.layer === "Drill");
    assert(drill, "Expected Excellon Drill file");
    assert(drill.content.includes("G85"), `Expected Excellon G85 slotted drill command in:\n${drill.content}`);

    const exported = exportToKiCadPcb(layout);
    const roundTripped = parseKiCadBoard(exported);
    assert.strictEqual(
      roundTripped.diagnostics.length,
      0,
      `Round-trip parse failed: ${roundTripped.diagnostics.map((d) => d.message).join("; ")}`,
    );
    assert.strictEqual(roundTripped.footprints.length, board.footprints.length);
  });

  it("runs detectGerbv, validateGerbersWithGerbv, and runKiCadOracleBatch deterministically without requiring local binaries", async () => {
    const gerbvDet = detectGerbv();
    assert.strictEqual(typeof gerbvDet.available, "boolean");

    const kicadDet = detectKiCadCli();
    assert.strictEqual(typeof kicadDet.available, "boolean");

    const board = parseKiCadBoard(fs.readFileSync(TORTURE_PCB_PATH, "utf8"));
    const layout = kicadBoardToPcbLayout(board);
    const mfgFiles = generateManufacturingFiles(layout);

    const cacheRoot = path.resolve(process.cwd(), ".cache");
    fs.mkdirSync(cacheRoot, { recursive: true });
    const gerberDir = fs.mkdtempSync(path.join(cacheRoot, "torture-gerbers-"));
    try {
      for (const f of mfgFiles) {
        fs.writeFileSync(path.join(gerberDir, f.filename), f.content, "utf8");
      }
      const gerbvCheck = validateGerbersWithGerbv(gerberDir);
      if (!gerbvDet.available) {
        assert.strictEqual(gerbvCheck.skipped, true);
        assert.strictEqual(gerbvCheck.valid, true);
        assert.strictEqual(gerbvCheck.checkedFiles, 0);
        assert.deepStrictEqual(gerbvCheck.errors, []);
      } else {
        assert.strictEqual(gerbvCheck.skipped, false);
        assert.strictEqual(gerbvCheck.valid, true, `gerbv errors: ${gerbvCheck.errors.join("; ")}`);
        assert(gerbvCheck.checkedFiles > 0);
      }
    } finally {
      fs.rmSync(gerberDir, { recursive: true, force: true });
    }

    const batch = await runKiCadOracleBatch([TORTURE_PCB_PATH], { validateGerbers: true });
    assert.strictEqual(batch.total, 1);
    assert.strictEqual(batch.results.length, 1);
    assert.strictEqual(batch.results[0]!.path, TORTURE_PCB_PATH);

    if (!kicadDet.available && !gerbvDet.available) {
      assert.strictEqual(batch.skippedCount, 1);
      assert.strictEqual(batch.passedCount, 0);
      assert.strictEqual(batch.results[0]!.skipped, true);
      assert.strictEqual(batch.results[0]!.passed, true);
    } else {
      assert.strictEqual(batch.results[0]!.passed, true, `Oracle batch failed: ${batch.results[0]!.summary}`);
    }
  });
});
