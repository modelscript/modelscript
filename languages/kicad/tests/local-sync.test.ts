// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import { KiCadLocalProjectManager, computeKiCadDiffCard, generateKiCadActionPluginPy } from "../src/local-sync.js";

const BEFORE_PCB = `(kicad_pcb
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
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 20 15 0)
    (property "Reference" "R1")
    (property "Value" "10k")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (footprint "Capacitor_SMD:C_0603_1608Metric"
    (layer "F.Cu")
    (at 35 15 0)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
  (gr_rect (start 0 0) (end 60 40) (layer "Edge.Cuts") (width 0.1))
  (segment (start 19.2 15) (end 34.2 15) (width 0.25) (layer "F.Cu") (net 1))
  (via (at 30 20) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 2))
)`;

const AFTER_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VCC")
  (net 3 "SIG_OUT")
  (footprint "Resistor_SMD:R_0603_1608Metric"
    (layer "F.Cu")
    (at 25 18 90)
    (property "Reference" "R1")
    (property "Value" "10k")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 3 "SIG_OUT"))
  )
  (footprint "LED_SMD:LED_0603_1608Metric"
    (layer "F.Cu")
    (at 45 20 0)
    (property "Reference" "D1")
    (property "Value" "GREEN")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 3 "SIG_OUT"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
  )
  (gr_rect (start 0 0) (end 60 40) (layer "Edge.Cuts") (width 0.1))
  (segment (start 25 18.8) (end 44.2 20) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 25 17.2) (end 45.8 20) (width 0.25) (layer "F.Cu") (net 1))
  (via (at 32 22) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 1))
  (via (at 36 22) (size 0.6) (drill 0.3) (layers "F.Cu" "B.Cu") (net 3))
)`;

const SAMPLE_SCH = `(kicad_sch
  (version 20231120)
  (generator "eeschema")
  (symbol (lib_id "Device:R") (at 100 50 0) (property "Reference" "R1") (property "Value" "10k"))
)`;

const SAMPLE_PRO = JSON.stringify({
  meta: { filename: "demo.kicad_pro", version: 1 },
  board: {
    design_settings: {
      rules: {
        min_track_width: 0.2,
        min_clearance: 0.2,
        min_via_diameter: 0.6,
        min_through_hole_diameter: 0.3,
        min_copper_edge_clearance: 0.3,
      },
    },
  },
});

const tempDirs: string[] = [];

function makeTempProjectDir(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kicad-local-sync-test-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, name), content, "utf8");
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("@modelscript/kicad — Native KiCad Local Sync & Desktop Plugin Bridge", () => {
  it("computes deterministic KiCadDiffCard across footprints, traces, vias, nets, and DRC delta", () => {
    const card1 = computeKiCadDiffCard(BEFORE_PCB, AFTER_PCB);
    const card2 = computeKiCadDiffCard(BEFORE_PCB, AFTER_PCB);

    assert.strictEqual(card1.beforeHash.length, 64);
    assert.strictEqual(card1.afterHash.length, 64);
    assert.notStrictEqual(card1.beforeHash, card1.afterHash);
    assert.strictEqual(card1.beforeHash, card2.beforeHash);
    assert.strictEqual(card1.afterHash, card2.afterHash);
    assert.strictEqual(card1.drcDelta, undefined);

    assert.deepStrictEqual(card1.summary, {
      addedFootprints: 1,
      removedFootprints: 1,
      movedFootprints: 1,
      addedTraces: 2,
      removedTraces: 1,
      addedVias: 2,
      removedVias: 1,
      addedNets: 1,
      removedNets: 1,
    });

    assert.deepStrictEqual(card1.footprintChanges, [
      { refDes: "C1", kind: "removed", from: { x: 35, y: 15, rotation: 0 } },
      { refDes: "D1", kind: "added", to: { x: 45, y: 20, rotation: 0 } },
      {
        refDes: "R1",
        kind: "moved",
        from: { x: 20, y: 15, rotation: 0 },
        to: { x: 25, y: 18, rotation: 90 },
      },
    ]);

    assert.deepStrictEqual(card1.netChanges, [
      { net: "GND", kind: "removed" },
      { net: "SIG_OUT", kind: "added" },
    ]);

    // DRC delta test: before has a narrow trace (0.05mm < 0.127mm), after widens it to 0.25mm
    const narrowBefore = BEFORE_PCB.replace("(width 0.25)", "(width 0.05)");
    const cleanAfter = BEFORE_PCB;
    const drcCard = computeKiCadDiffCard(narrowBefore, cleanAfter, { includeDrc: true });
    assert.ok(drcCard.drcDelta);
    assert.ok(drcCard.drcDelta.beforeErrors > drcCard.drcDelta.afterErrors);
    assert.strictEqual(drcCard.drcDelta.netDelta, drcCard.drcDelta.afterErrors - drcCard.drcDelta.beforeErrors);
    assert.ok(drcCard.drcDelta.netDelta < 0);
  });

  it("opens a KiCad project, stages diffs without disk writes, applies with backups, and rolls back", () => {
    const projectDir = makeTempProjectDir({
      "demo.kicad_pro": SAMPLE_PRO,
      "demo.kicad_pcb": BEFORE_PCB,
      "demo.kicad_sch": SAMPLE_SCH,
      "notes.txt": "ignored",
    });

    const mgr = new KiCadLocalProjectManager({ projectDir });
    const opened = mgr.openProject();

    assert.strictEqual(opened.projectDir, path.resolve(projectDir));
    assert.strictEqual(opened.pcbFile, path.join(projectDir, "demo.kicad_pcb"));
    assert.strictEqual(opened.schFile, path.join(projectDir, "demo.kicad_sch"));
    assert.strictEqual(opened.files.length, 3);
    assert.strictEqual(opened.pcbSexpr, BEFORE_PCB);
    assert.strictEqual(opened.schSexpr, SAMPLE_SCH);

    // Stage diff must NOT modify disk or create backups
    const staged = mgr.stageDiff(AFTER_PCB);
    assert.strictEqual(staged.proposedSexpr, AFTER_PCB);
    assert.strictEqual(staged.card.summary.addedFootprints, 1);
    assert.strictEqual(fs.readFileSync(opened.pcbFile!, "utf8"), BEFORE_PCB);
    assert.strictEqual(fs.existsSync(path.join(projectDir, ".modelscript-backups")), false);

    // Apply first change
    const applied1 = mgr.applyDiffCard(AFTER_PCB);
    assert.strictEqual(applied1.applied, true);
    assert.ok(fs.existsSync(applied1.backupPath));
    assert.ok(applied1.backupPath.startsWith(path.join(projectDir, ".modelscript-backups")));
    assert.strictEqual(fs.readFileSync(applied1.backupPath, "utf8"), BEFORE_PCB);
    assert.strictEqual(fs.readFileSync(opened.pcbFile!, "utf8"), AFTER_PCB);

    // Apply second change
    const thirdPcb = AFTER_PCB.replace(`(at 45 20 0)`, `(at 50 25 0)`);
    const applied2 = mgr.applyDiffCard(thirdPcb);
    assert.strictEqual(applied2.applied, true);
    assert.strictEqual(applied2.card.summary.movedFootprints, 1);
    assert.strictEqual(fs.readFileSync(opened.pcbFile!, "utf8"), thirdPcb);

    // Roll back second change -> AFTER_PCB
    const rb1 = mgr.rollbackLastChange();
    assert.strictEqual(rb1.restoredFrom, applied2.backupPath);
    assert.strictEqual(rb1.pcbSexpr, AFTER_PCB);
    assert.strictEqual(fs.readFileSync(opened.pcbFile!, "utf8"), AFTER_PCB);

    // Roll back first change -> BEFORE_PCB
    const rb2 = mgr.rollbackLastChange();
    assert.strictEqual(rb2.restoredFrom, applied1.backupPath);
    assert.strictEqual(rb2.pcbSexpr, BEFORE_PCB);
    assert.strictEqual(fs.readFileSync(opened.pcbFile!, "utf8"), BEFORE_PCB);
  });

  it("uses kicad-cli when available via execRunner and falls back cleanly to ModelScript built-in DRC/lints", async () => {
    const projectDir = makeTempProjectDir({
      "demo.kicad_pro": SAMPLE_PRO,
      "demo.kicad_pcb": BEFORE_PCB.replace("(width 0.25)", "(width 0.05)"),
      "demo.kicad_sch": SAMPLE_SCH,
    });

    // 1) Mocked kicad-cli available
    const cliCalls: Array<{ cmd: string; args: string[]; cwd: string }> = [];
    const cliMgr = new KiCadLocalProjectManager({
      projectDir,
      execRunner: async (cmd, args, cwd) => {
        cliCalls.push({ cmd, args, cwd });
        const outIdx = args.indexOf("--output");
        const outPath = outIdx >= 0 ? args[outIdx + 1] : undefined;
        if (args[0] === "pcb" && args[1] === "drc" && outPath) {
          fs.writeFileSync(
            outPath,
            JSON.stringify({
              violations: [
                {
                  type: "track_width",
                  severity: "error",
                  description: "Track width too narrow",
                  items: [{ description: "Segment on F.Cu", pos: { x: 20, y: 15 } }],
                },
                {
                  type: "silk_overlap",
                  severity: "warning",
                  description: "Silkscreen overlaps pad",
                },
              ],
            }),
            "utf8",
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        if (args[0] === "sch" && args[1] === "erc" && outPath) {
          fs.writeFileSync(
            outPath,
            JSON.stringify({
              sheets: [
                {
                  violations: [
                    {
                      type: "lib_symbol_issues",
                      severity: "warning",
                      description: "Symbol missing from library",
                    },
                  ],
                },
              ],
            }),
            "utf8",
          );
          return { exitCode: 0, stdout: "", stderr: "" };
        }
        return { exitCode: 1, stdout: "", stderr: "unexpected command" };
      },
    });
    cliMgr.openProject();

    const cliChecks = await cliMgr.runLocalChecks();
    assert.strictEqual(cliChecks.engine, "kicad-cli");
    assert.strictEqual(cliChecks.drcErrors, 1);
    assert.strictEqual(cliChecks.warnings, 2);
    assert.strictEqual(cliChecks.diagnostics.length, 3);
    assert.strictEqual(cliCalls.length, 2);
    assert.strictEqual(cliCalls[0]?.cmd, "kicad-cli");

    // 2) Fallback when kicad-cli is missing (throws ENOENT)
    const fallbackMgr = new KiCadLocalProjectManager({
      projectDir,
      execRunner: async () => {
        const err = new Error("spawn kicad-cli ENOENT") as NodeJS.ErrnoException;
        err.code = "ENOENT";
        throw err;
      },
    });
    fallbackMgr.openProject();

    const builtinChecks = await fallbackMgr.runLocalChecks();
    assert.strictEqual(builtinChecks.engine, "modelscript-builtin");
    assert.ok(builtinChecks.drcErrors >= 1);
    assert.ok(builtinChecks.diagnostics.some((d) => d.source === "drc"));
    assert.ok(builtinChecks.diagnostics.some((d) => d.source === "erc"));
  });

  it("exports Gerbers, Excellon drill, BOM CSV, CPL CSV, and STEP artifacts locally", () => {
    const projectDir = makeTempProjectDir({
      "demo.kicad_pcb": BEFORE_PCB,
    });

    const mgr = new KiCadLocalProjectManager({ projectDir });
    mgr.openProject();

    const exportedDefault = mgr.exportLocalArtifacts();
    assert.strictEqual(exportedDefault.outDir, path.join(projectDir, "fab-output"));
    assert.ok(exportedDefault.files.length >= 5);

    const names = exportedDefault.files.map((f) => path.basename(f));
    assert.ok(
      names.some((n) => n.endsWith(".gbr")),
      "expected Gerber files",
    );
    assert.ok(names.includes("drill.xln"), "expected Excellon drill file");
    assert.ok(names.includes("demo-bom.csv"), "expected BOM CSV");
    assert.ok(names.includes("demo-cpl.csv"), "expected CPL CSV");
    assert.ok(names.includes("demo.step"), "expected STEP 3D file");

    for (const filePath of exportedDefault.files) {
      assert.ok(fs.existsSync(filePath), `Expected exported file to exist: ${filePath}`);
      assert.ok(fs.statSync(filePath).size > 0, `Expected non-empty file: ${filePath}`);
    }

    const bomContent = fs.readFileSync(path.join(exportedDefault.outDir, "demo-bom.csv"), "utf8");
    assert.ok(bomContent.includes("Reference,Qty,Value,Footprint,DNP"));
    assert.ok(bomContent.includes("R1"));

    const cplContent = fs.readFileSync(path.join(exportedDefault.outDir, "demo-cpl.csv"), "utf8");
    assert.ok(cplContent.includes("Ref,Val,Package,PosX,PosY,Rot,Side"));
    assert.ok(cplContent.includes("C1"));

    const stepContent = fs.readFileSync(path.join(exportedDefault.outDir, "demo.step"), "utf8");
    assert.ok(stepContent.startsWith("ISO-10303-21;"));

    // Also test explicit custom outDir
    const customOut = path.join(projectDir, "custom-fab");
    const exportedCustom = mgr.exportLocalArtifacts(customOut);
    assert.strictEqual(exportedCustom.outDir, path.resolve(customOut));
    assert.ok(fs.existsSync(path.join(customOut, "demo.step")));
  });

  it("generates a self-contained KiCad 8/9/10 pcbnew.ActionPlugin Python bridge script", () => {
    const defaultPy = generateKiCadActionPluginPy();
    assert.ok(defaultPy.includes("class ModelScriptSyncPlugin(pcbnew.ActionPlugin):"));
    assert.ok(defaultPy.includes("pcbnew.GetBoard()"));
    assert.ok(defaultPy.includes("board.GetFileName()"));
    assert.ok(defaultPy.includes("http://127.0.0.1:8787"));
    assert.ok(defaultPy.includes("ModelScript Sync"));
    assert.ok(defaultPy.includes("wx.MessageDialog"));
    assert.ok(defaultPy.includes("wx.YES_NO"));
    assert.ok(defaultPy.includes("choice != wx.ID_YES"));
    assert.ok(defaultPy.includes("ModelScriptSyncPlugin().register()"));

    const customPy = generateKiCadActionPluginPy({
      serverUrl: "http://localhost:9090/",
      pluginName: "Custom Lab Sync",
    });
    assert.ok(customPy.includes('"http://localhost:9090"'));
    assert.ok(customPy.includes('"Custom Lab Sync"'));
  });
});
