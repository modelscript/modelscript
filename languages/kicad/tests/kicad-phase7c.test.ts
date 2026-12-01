// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import * as fs from "node:fs";
import * as path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { inspectKiCad3DModel, kicadBoardToPcbLayout, resolveKiCad3DModelPath } from "../src/cad-bridge.js";
import { buildKiCadBoardSiPiSpice } from "../src/dae/pcb-si-sim.js";
import { extractAdjacentTraceCoupling } from "../src/parasitics.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

describe("@modelscript/kicad — Phase 7C (Adjacent-Trace Crosstalk, SPICE Coupling & 3D Model Resolution)", () => {
  const testDir = path.dirname(fileURLToPath(import.meta.url));
  const tmpModelsDir = path.join(testDir, "__tmp_phase7c_3dmodels__");

  after(() => {
    fs.rmSync(tmpModelsDir, { recursive: true, force: true });
  });

  it("extracts adjacent trace coupling with spacing decay, orthogonal rejection, and ground filtering", () => {
    // Standard 4-layer stackup (h = 0.2 mm) with close pair, wide-spaced pair, orthogonal trace, and GND trace
    const closeBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "SIG_A")
      (net 2 "SIG_B")
      (net 3 "GND")
      (segment (start 0 0) (end 40 0) (width 0.2) (layer "F.Cu") (net 1))
      (segment (start 0 0.35) (end 40 0.35) (width 0.2) (layer "F.Cu") (net 2))
      (segment (start 0 -0.35) (end 40 -0.35) (width 0.2) (layer "F.Cu") (net 3))
    )`);

    const wideBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "SIG_A")
      (net 2 "SIG_B")
      (segment (start 0 0) (end 40 0) (width 0.2) (layer "F.Cu") (net 1))
      (segment (start 0 1.2) (end 40 1.2) (width 0.2) (layer "F.Cu") (net 2))
    )`);

    const orthoBoard = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "SIG_A")
      (net 2 "SIG_B")
      (segment (start 0 0) (end 40 0) (width 0.2) (layer "F.Cu") (net 1))
      (segment (start 20 -20) (end 20 20) (width 0.2) (layer "F.Cu") (net 2))
    )`);

    const closeEntries = extractAdjacentTraceCoupling(closeBoard);
    assert.strictEqual(closeEntries.length, 1, "GND net should be excluded from trace coupling");
    const close = closeEntries[0]!;
    assert.strictEqual(close.netA, "SIG_A");
    assert.strictEqual(close.netB, "SIG_B");
    assert.strictEqual(close.layer, "F.Cu");
    assert(Math.abs(close.parallelLengthMm - 40) < 1e-6);
    assert(Math.abs(close.spacingMm - 0.15) < 1e-6);
    assert(close.couplingCoeff > 0 && close.couplingCoeff < 0.95);
    assert(close.mutualInductanceNH > 0);
    assert(close.mutualCapacitancePF > 0);
    assert(close.nextCoeff > 0);
    assert(close.fextCoeffPerNs > 0);

    const wideEntries = extractAdjacentTraceCoupling(wideBoard);
    assert.strictEqual(wideEntries.length, 1);
    const wide = wideEntries[0]!;
    assert(Math.abs(wide.spacingMm - 1.0) < 1e-6);
    assert(close.mutualInductanceNH > wide.mutualInductanceNH);
    assert(close.mutualCapacitancePF > wide.mutualCapacitancePF);
    assert(close.nextCoeff > wide.nextCoeff);

    const orthoEntries = extractAdjacentTraceCoupling(orthoBoard);
    assert.strictEqual(orthoEntries.length, 0);
  });

  it("aggregates multiple parallel segments per (netA, netB, layer) and respects substrate/maxSpacingMm", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (net 0 "")
      (net 1 "CLK")
      (net 2 "DATA")
      (segment (start 0 0) (end 10 0) (width 0.2) (layer "F.Cu") (net 1))
      (segment (start 0 0.4) (end 10 0.4) (width 0.2) (layer "F.Cu") (net 2))
      (segment (start 20 0) (end 35 0) (width 0.2) (layer "F.Cu") (net 1))
      (segment (start 20 0.4) (end 35 0.4) (width 0.2) (layer "F.Cu") (net 2))
    )`);

    const entries = extractAdjacentTraceCoupling(board, {
      substrate: { dielectricHeightMm: 0.2, er: 4.3 },
    });
    assert.strictEqual(entries.length, 1);
    assert(Math.abs(entries[0]!.parallelLengthMm - 25) < 1e-6);
    assert(Math.abs(entries[0]!.spacingMm - 0.2) < 1e-6);

    const filtered = extractAdjacentTraceCoupling(board, { maxSpacingMm: 0.15 });
    assert.strictEqual(filtered.length, 0);
  });

  it("emits K_xtalk_ and C_xtalk_ SPICE cards when includeCrosstalk is true", () => {
    const board = parseKiCadBoard(`(kicad_pcb
      (version 20240108)
      (setup
        (stackup
          (layer "F.Cu" (type "copper") (thickness 0.035))
          (layer "dielectric 1" (type "prepreg") (thickness 0.2) (material "FR4") (epsilon_r 4.3))
          (layer "B.Cu" (type "copper") (thickness 0.035))
        )
      )
      (net 0 "")
      (net 1 "CLK")
      (net 2 "DATA0")
      (segment (start 0 0) (end 50 0) (width 0.25) (layer "F.Cu") (net 1))
      (segment (start 0 0.45) (end 50 0.45) (width 0.25) (layer "F.Cu") (net 2))
    )`);

    const withoutXtalk = buildKiCadBoardSiPiSpice(board);
    assert(!withoutXtalk.spiceNetlist.includes("K_xtalk_"));
    assert(!withoutXtalk.spiceNetlist.includes("C_xtalk_"));

    const withXtalk = buildKiCadBoardSiPiSpice(board, {
      includeCrosstalk: true,
      piSections: 3,
    });

    assert(withXtalk.spiceNetlist.includes("K_xtalk_CLK_DATA0_1 L_tr_CLK_1 L_tr_DATA0_1 "));
    assert(withXtalk.spiceNetlist.includes("K_xtalk_CLK_DATA0_2 L_tr_CLK_2 L_tr_DATA0_2 "));
    assert(withXtalk.spiceNetlist.includes("K_xtalk_CLK_DATA0_3 L_tr_CLK_3 L_tr_DATA0_3 "));
    assert(withXtalk.spiceNetlist.includes("C_xtalk_CLK_DATA0_1 CLK_p1 DATA0_p1 "));
    assert(withXtalk.spiceNetlist.includes("C_xtalk_CLK_DATA0_2 CLK_p2 DATA0_p2 "));
    assert(withXtalk.spiceNetlist.includes("C_xtalk_CLK_DATA0_3 CLK_far DATA0_far "));

    const kMatch = /K_xtalk_CLK_DATA0_1\s+L_tr_CLK_1\s+L_tr_DATA0_1\s+([0-9eE.+-]+)/.exec(withXtalk.spiceNetlist);
    assert(kMatch, "Expected K_xtalk_ card with numeric coupling factor");
    const kVal = Number(kMatch[1]);
    assert(Number.isFinite(kVal) && kVal > 0 && kVal <= 0.95, `Invalid K coupling factor ${kVal}`);
  });

  it("resolves KiCad 3D model path variables and inspects STEP/WRL bounding boxes on disk", () => {
    fs.mkdirSync(tmpModelsDir, { recursive: true });
    const stepFile = path.join(tmpModelsDir, "R_0603.step");
    const wrlFile = path.join(tmpModelsDir, "C_0603.wrl");

    fs.writeFileSync(
      stepFile,
      [
        "ISO-10303-21;",
        "DATA;",
        "#10 = CARTESIAN_POINT('', (-0.8, -0.45, 0.0));",
        "#11 = CARTESIAN_POINT('', (0.8, 0.45, 0.55));",
        "ENDSEC;",
        "END-ISO-10303-21;",
      ].join("\n"),
      "utf8",
    );

    fs.writeFileSync(
      wrlFile,
      [
        "#VRML V2.0 utf8",
        "Shape {",
        "  geometry IndexedFaceSet {",
        "    coord Coordinate {",
        "      point [",
        "        -1.0 -0.5 0.0,",
        "        1.0 0.5 0.75",
        "      ]",
        "    }",
        "  }",
        "}",
      ].join("\n"),
      "utf8",
    );

    const prevEnv = process.env["KICAD7_3DMODEL_DIR"];
    process.env["KICAD7_3DMODEL_DIR"] = tmpModelsDir;
    try {
      const expandedFromVars = resolveKiCad3DModelPath("${KICAD8_3DMODEL_DIR}/R_0603.step", {
        KICAD8_3DMODEL_DIR: `${tmpModelsDir}/`,
      });
      assert.strictEqual(expandedFromVars, stepFile);

      const expandedFromEnv = resolveKiCad3DModelPath("${KICAD7_3DMODEL_DIR}/C_0603.wrl");
      assert.strictEqual(expandedFromEnv, wrlFile);

      const stepRes = inspectKiCad3DModel("${KICAD8_3DMODEL_DIR}/R_0603.step", {
        KICAD8_3DMODEL_DIR: tmpModelsDir,
      });
      assert.strictEqual(stepRes.exists, true);
      assert.strictEqual(stepRes.format, "step");
      assert.strictEqual(stepRes.resolvedPath, stepFile);
      assert.deepStrictEqual(stepRes.bboxMm, [-0.8, -0.45, 0, 0.8, 0.45, 0.55]);

      const wrlRes = inspectKiCad3DModel("${KIPRJMOD}/C_0603.wrl", {
        KIPRJMOD: tmpModelsDir,
      });
      assert.strictEqual(wrlRes.exists, true);
      assert.strictEqual(wrlRes.format, "wrl");
      assert.strictEqual(wrlRes.resolvedPath, wrlFile);
      assert.deepStrictEqual(wrlRes.bboxMm, [-1.0, -0.5, 0, 1.0, 0.5, 0.75]);

      const missingRes = inspectKiCad3DModel("${KICAD6_3DMODEL_DIR}/missing.stp", {
        KICAD6_3DMODEL_DIR: tmpModelsDir,
      });
      assert.strictEqual(missingRes.exists, false);
      assert.strictEqual(missingRes.format, "step");
      assert.strictEqual(missingRes.bboxMm, undefined);

      const boardWithModel = parseKiCadBoard(`(kicad_pcb
        (version 20240108)
        (footprint "Resistor_SMD:R_0603"
          (layer "F.Cu")
          (at 10 10)
          (property "Reference" "R1")
          (property "Value" "10k")
          (model "\${KICAD8_3DMODEL_DIR}/R_0603.step")
        )
      )`);

      const defaultLayout = kicadBoardToPcbLayout(boardWithModel);
      assert.strictEqual(defaultLayout.bom?.["R1"]?.models3d?.[0]?.path, "${KICAD8_3DMODEL_DIR}/R_0603.step");

      const resolvedLayout = kicadBoardToPcbLayout(boardWithModel, {
        modelVars: { KICAD8_3DMODEL_DIR: tmpModelsDir },
      });
      assert.strictEqual(resolvedLayout.bom?.["R1"]?.models3d?.[0]?.path, stepFile);
    } finally {
      if (prevEnv === undefined) delete process.env["KICAD7_3DMODEL_DIR"];
      else process.env["KICAD7_3DMODEL_DIR"] = prevEnv;
    }
  });
});
