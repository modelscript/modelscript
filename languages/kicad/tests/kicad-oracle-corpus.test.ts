// SPDX-License-Identifier: AGPL-3.0-or-later

import { DEFAULT_DESIGN_RULES, generateManufacturingFiles, runDRC, type PCBLayout } from "@modelscript/eda/ecad";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { kicadBoardToPcbLayout } from "../src/cad-bridge.js";
import { exportToKiCadPcb } from "../src/export.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";
import { detectGerbv, detectKiCadCli, runKiCadOracleBatch, validateGerbersWithGerbv } from "./kicad-cli-oracle.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.resolve(__dirname, "fixtures");
const EXAMPLES_DIR = path.resolve(__dirname, "../examples");

function discoverKiCadPcbFiles(rootDir: string): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const found: string[] = [];
  const walk = (dir: string): void => {
    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".kicad_pcb")) {
        found.push(fullPath);
      }
    }
  };
  walk(rootDir);
  return found;
}

const INLINE_CORPUS_BOARDS: readonly { name: string; source: string }[] = [
  {
    name: "inline-4layer-imu-sensor.kicad_pcb",
    source: `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (general (thickness 1.6))
  (layers
    (0 "F.Cu" signal)
    (1 "In1.Cu" power)
    (2 "In2.Cu" power)
    (31 "B.Cu" signal)
    (37 "F.SilkS" user "F.Silkscreen")
    (39 "F.Mask" user)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "prepreg") (thickness 0.21) (material "FR4") (epsilon_r 4.2))
      (layer "In1.Cu" (type "copper") (thickness 0.018))
      (layer "dielectric 2" (type "core") (thickness 1.06) (material "FR4") (epsilon_r 4.4))
      (layer "In2.Cu" (type "copper") (thickness 0.018))
      (layer "dielectric 3" (type "prepreg") (thickness 0.21) (material "FR4") (epsilon_r 4.2))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "VDD")
  (net 2 "GND")
  (net 3 "I2C_SDA")
  (net 4 "I2C_SCL")
  (footprint "Package_DFN_QFN:QFN-16-1EP_3x3mm_P0.5mm"
    (layer "F.Cu")
    (at 20 15 90)
    (property "Reference" "U1")
    (property "Value" "ICM42688")
    (pad "1" smd rect (at -1.4 -0.75) (size 0.7 0.28) (layers "F.Cu" "F.Mask") (net 1 "VDD"))
    (pad "2" smd rect (at -1.4 -0.25) (size 0.7 0.28) (layers "F.Cu" "F.Mask") (net 2 "GND"))
    (pad "3" smd rect (at 1.4 -0.25) (size 0.7 0.28) (layers "F.Cu" "F.Mask") (net 3 "I2C_SDA"))
    (pad "4" smd rect (at 1.4 0.25) (size 0.7 0.28) (layers "F.Cu" "F.Mask") (net 4 "I2C_SCL"))
  )
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (at 30 14)
    (property "Reference" "R1")
    (property "Value" "4.7k")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "VDD"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 3 "I2C_SDA"))
  )
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (at 30 18)
    (property "Reference" "R2")
    (property "Value" "4.7k")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 1 "VDD"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (roundrect_rratio 0.25) (layers "F.Cu" "F.Mask") (net 4 "I2C_SCL"))
  )
  (footprint "Connector_PinHeader:PinHeader_1x04_P2.54mm_Vertical"
    (layer "F.Cu")
    (at 40 12)
    (property "Reference" "J1")
    (property "Value" "I2C_HDR")
    (pad "1" thru_hole rect (at 0 0) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 1 "VDD"))
    (pad "2" thru_hole circle (at 0 2.54) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 2 "GND"))
    (pad "3" thru_hole circle (at 0 5.08) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 3 "I2C_SDA"))
    (pad "4" thru_hole circle (at 0 7.62) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask") (net 4 "I2C_SCL"))
  )
  (gr_rect (start 5 5) (end 46 25) (layer "Edge.Cuts") (width 0.1))
  (segment (start 20.25 16.4) (end 30.8 14) (width 0.2) (layer "F.Cu") (net 3))
  (segment (start 30.8 14) (end 40 17.08) (width 0.2) (layer "F.Cu") (net 3))
  (segment (start 19.75 16.4) (end 30.8 18) (width 0.2) (layer "F.Cu") (net 4))
  (segment (start 30.8 18) (end 40 19.62) (width 0.2) (layer "F.Cu") (net 4))
  (via (at 24 12) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))
  (zone (net 2) (net_name "GND") (layer "In1.Cu")
    (connect_pads (clearance 0.2))
    (polygon (pts (xy 6 6) (xy 45 6) (xy 45 24) (xy 6 24)))
  )
)`,
  },
];

function runBoardDrc(layout: PCBLayout) {
  return runDRC({
    traces: layout.traces.map((t) => ({
      points: [
        { x: t.start[0], y: t.start[1] },
        { x: t.end[0], y: t.end[1] },
      ],
      width: t.width,
      layer: t.layer,
      netId: t.net,
      selected: false,
    })),
    pads: layout.pads.map((p, idx) => ({
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      netId: p.net,
      component: p.component,
      pinName: `${p.component}.${idx + 1}`,
      selected: false,
    })),
    vias: layout.vias.map((v) => ({
      center: { x: v.center[0], y: v.center[1] },
      outerRadius: v.drill / 2 + v.annularRing,
      drillRadius: v.drill / 2,
      netId: v.net,
      selected: false,
    })),
    boardOutline: (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y })),
    rules: DEFAULT_DESIGN_RULES,
    expectedNets: new Map(layout.netlist.nets.map((n) => [n.id, n.pins.map((p) => p.name)])),
  });
}

const fixtureBoardPaths = discoverKiCadPcbFiles(FIXTURES_DIR);
const exampleBoardPaths = discoverKiCadPcbFiles(EXAMPLES_DIR);
const diskCorpusPaths = [...fixtureBoardPaths, ...exampleBoardPaths];

const corpusEntries: { label: string; source: string }[] = [
  ...diskCorpusPaths.map((p) => ({
    label: path.relative(path.resolve(__dirname, ".."), p),
    source: fs.readFileSync(p, "utf8"),
  })),
  ...INLINE_CORPUS_BOARDS.map((b) => ({
    label: b.name,
    source: b.source,
  })),
];

describe("@modelscript/kicad — Multi-Board Oracle Corpus Validation", () => {
  it("discovers realistic .kicad_pcb fixtures and example boards", () => {
    assert(fixtureBoardPaths.length >= 1, "Expected at least 1 .kicad_pcb fixture in tests/fixtures/");
    assert(exampleBoardPaths.length >= 5, "Expected at least 5 .kicad_pcb example boards in examples/");
    assert(corpusEntries.length >= 7, `Expected >= 7 corpus boards, found ${corpusEntries.length}`);
  });

  for (const entry of corpusEntries) {
    it(`parses, bridges, runs DRC, exports & validates Gerbers, and round-trips ${entry.label}`, () => {
      const board = parseKiCadBoard(entry.source);
      assert.strictEqual(
        board.diagnostics.length,
        0,
        `${entry.label} parse diagnostics: ${board.diagnostics.map((d) => d.message).join("; ")}`,
      );
      assert(board.footprints.length > 0, `${entry.label} should contain footprints`);
      assert(board.nets.length > 0, `${entry.label} should contain nets`);

      const layout = kicadBoardToPcbLayout(board);
      assert.strictEqual(layout.netlist.components.length, board.footprints.length);
      assert(layout.pads.length > 0, `${entry.label} should expose pads after bridging`);

      const drc = runBoardDrc(layout);
      assert.strictEqual(typeof drc.totalChecks, "number");
      assert(drc.totalChecks > 0, `${entry.label} DRC should execute >0 checks`);
      assert(Array.isArray(drc.violations));
      assert(drc.passRate >= 0 && drc.passRate <= 1);

      const mfgFiles = generateManufacturingFiles(layout);
      assert(mfgFiles.length > 0, `${entry.label} should generate manufacturing files`);
      const topCopper = mfgFiles.find((f) => f.layer === "TopCopper");
      assert(topCopper, `${entry.label} should emit TopCopper Gerber`);
      assert(topCopper.content.includes("%TF.GenerationSoftware,ModelScript,CAD,0.1*%"));

      const gerbvDet = detectGerbv();
      const cacheRoot = path.resolve(process.cwd(), ".cache");
      fs.mkdirSync(cacheRoot, { recursive: true });
      const gerberDir = fs.mkdtempSync(path.join(cacheRoot, "corpus-gerbers-"));
      try {
        for (const file of mfgFiles) {
          fs.writeFileSync(path.join(gerberDir, file.filename), file.content, "utf8");
        }
        const gerbvResult = validateGerbersWithGerbv(gerberDir);
        if (!gerbvDet.available) {
          assert.strictEqual(gerbvResult.skipped, true);
          assert.strictEqual(gerbvResult.valid, true);
          assert.strictEqual(gerbvResult.checkedFiles, 0);
          assert.deepStrictEqual(gerbvResult.errors, []);
        } else {
          assert.strictEqual(gerbvResult.skipped, false);
          assert.strictEqual(gerbvResult.valid, true, `${entry.label} gerbv errors: ${gerbvResult.errors.join("; ")}`);
          assert(gerbvResult.checkedFiles > 0);
        }
      } finally {
        fs.rmSync(gerberDir, { recursive: true, force: true });
      }

      const exported = exportToKiCadPcb(layout);
      const roundTripped = parseKiCadBoard(exported);
      assert.strictEqual(
        roundTripped.diagnostics.length,
        0,
        `${entry.label} round-trip parse diagnostics: ${roundTripped.diagnostics.map((d) => d.message).join("; ")}`,
      );
      assert.strictEqual(roundTripped.footprints.length, board.footprints.length);
    });
  }

  it("runs runKiCadOracleBatch deterministically across the full on-disk board corpus without requiring local kicad-cli", async () => {
    const kicadDet = detectKiCadCli();
    const gerbvDet = detectGerbv();

    const batch = await runKiCadOracleBatch(diskCorpusPaths, { validateGerbers: true });
    assert.strictEqual(batch.total, diskCorpusPaths.length);
    assert.strictEqual(batch.results.length, diskCorpusPaths.length);

    for (let i = 0; i < diskCorpusPaths.length; i++) {
      const expectedPath = diskCorpusPaths[i]!;
      const entry = batch.results[i]!;
      assert.strictEqual(entry.path, expectedPath);

      if (!kicadDet.available && !gerbvDet.available) {
        assert.strictEqual(entry.skipped, true);
        assert.strictEqual(entry.passed, true);
      } else {
        assert.strictEqual(entry.skipped, false);
        assert.strictEqual(entry.passed, true, `Oracle batch failed for ${expectedPath}: ${entry.summary}`);
      }
    }

    if (!kicadDet.available && !gerbvDet.available) {
      assert.strictEqual(batch.skippedCount, diskCorpusPaths.length);
      assert.strictEqual(batch.passedCount, 0);
    } else {
      assert.strictEqual(batch.skippedCount, 0);
      assert.strictEqual(batch.passedCount, diskCorpusPaths.length);
    }
  });
});
