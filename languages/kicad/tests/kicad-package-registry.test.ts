// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseModelScriptYaml } from "@modelscript/runtime";
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  hydrateSchematicLibSymbols,
  loadKiCadFootprintFromFile,
  loadKiCadSymbolLibraryFromFile,
  parseKiCadLibTable,
  resolveKiCadLibUri,
} from "../src/lib-table.js";
import {
  discoverInstalledKiCadPackages,
  generateLibTablesFromPackages,
  indexKiCadPackages,
  scaffoldKiCadLibraryPackage,
  searchKiCadPackageCatalog,
} from "../src/package-registry.js";
import { parseKiCadSchematic } from "../src/parser/kicad-parser.js";

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const SCRATCH_ROOT = path.join(TEST_DIR, ".scratch-pkg-registry");

const SAMPLE_SYM_LIB = `(kicad_symbol_lib (version 20231120) (generator "kicad_symbol_editor")
  (symbol "PrecisionResistor"
    (property "Reference" "R" (at 0 2.54 0) (effects (font (size 1.27 1.27))))
    (property "Value" "10k_0.1%" (at 0 -2.54 0) (effects (font (size 1.27 1.27))))
    (property "Description" "High-precision thin-film SMD resistor" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (symbol "PrecisionResistor_1_1"
      (pin passive line (at -5.08 0 0) (length 2.54) (name "1" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
      (pin passive line (at 5.08 0 180) (length 2.54) (name "2" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
    )
  )
  (symbol "BuckController"
    (property "Reference" "U" (at 0 5.08 0) (effects (font (size 1.27 1.27))))
    (property "Value" "LM5164" (at 0 -5.08 0) (effects (font (size 1.27 1.27))))
    (property "ki_description" "100V synchronous buck DC-DC converter" (at 0 0 0) (effects (font (size 1.27 1.27)) hide))
    (symbol "BuckController_1_1"
      (pin power_in line (at -7.62 2.54 0) (length 2.54) (name "VIN" (effects (font (size 1.27 1.27)))) (number "1" (effects (font (size 1.27 1.27)))))
      (pin power_out line (at 7.62 2.54 180) (length 2.54) (name "SW" (effects (font (size 1.27 1.27)))) (number "2" (effects (font (size 1.27 1.27)))))
      (pin power_in line (at 0 -5.08 90) (length 2.54) (name "GND" (effects (font (size 1.27 1.27)))) (number "3" (effects (font (size 1.27 1.27)))))
    )
  )
)`;

const SAMPLE_SMD_MOD = `(footprint "R_0603_Precision"
  (version 20240108)
  (generator "pcbnew")
  (layer "F.Cu")
  (descr "Resistor SMD 0603 thin film precision package")
  (property "Reference" "REF**")
  (property "Value" "R_0603_Precision")
  (pad "1" smd roundrect (at -0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Paste" "F.Mask"))
  (pad "2" smd roundrect (at 0.825 0) (size 0.8 0.95) (layers "F.Cu" "F.Paste" "F.Mask"))
  (model "\${KIPRJMOD}/models3d/R_0603.step" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))
)`;

const SAMPLE_THT_MOD = `(footprint "PowerHeader_1x03"
  (version 20240108)
  (generator "pcbnew")
  (layer "F.Cu")
  (descr "Through-hole 3-pin power header 2.54mm pitch")
  (property "Reference" "J**")
  (property "Value" "PowerHeader_1x03")
  (pad "1" thru_hole rect (at 0 0) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask"))
  (pad "2" thru_hole circle (at 2.54 0) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask"))
  (pad "3" thru_hole circle (at 5.08 0) (size 1.7 1.7) (drill 1.0) (layers "*.Cu" "*.Mask"))
  (pad "" np_thru_hole circle (at 7.62 0) (size 1.2 1.2) (drill 1.2) (layers "*.Cu" "*.Mask"))
  (model "\${KIPRJMOD}/models3d/Header_1x03.wrl" (offset (xyz 0 0 0)) (scale (xyz 1 1 1)) (rotate (xyz 0 0 0)))
)`;

describe("KiCad Package Registry Integration", () => {
  it("scaffolds, discovers, indexes, searches, and round-trips lib-tables", () => {
    const workspaceDir = path.join(SCRATCH_ROOT, `ws-${Date.now()}`);
    fs.rmSync(workspaceDir, { recursive: true, force: true });

    try {
      // 1. Scaffold a scoped @acme/power-parts package inside .modelscript/packages/@acme/power-parts
      const scopedPkgDir = path.join(workspaceDir, ".modelscript", "packages", "@acme", "power-parts");
      const scaffolded = scaffoldKiCadLibraryPackage({
        targetDir: scopedPkgDir,
        name: "@acme/power-parts",
        version: "1.2.0",
        description: "Acme power electronics KiCad library",
        license: "MIT",
        symbols: [{ filename: "AcmePower.kicad_sym", content: SAMPLE_SYM_LIB }],
        footprints: [
          { libraryName: "AcmePassives", filename: "R_0603_Precision.kicad_mod", content: SAMPLE_SMD_MOD },
          { libraryName: "AcmeConnectors.pretty", filename: "PowerHeader_1x03", content: SAMPLE_THT_MOD },
        ],
        models3d: [
          { relPath: "R_0603.step", content: "ISO-10303-21;\nHEADER;\nENDSEC;\nDATA;\nENDSEC;\nEND-ISO-10303-21;\n" },
          { relPath: "models3d/Header_1x03.wrl", content: "#VRML V2.0 utf8\nShape {}\n" },
        ],
      });

      assert(fs.existsSync(scaffolded.manifestPath));
      assert(fs.existsSync(scaffolded.symLibTablePath));
      assert(fs.existsSync(scaffolded.fpLibTablePath));
      assert.strictEqual(scaffolded.filesWritten.length, 8);

      const parsedManifest = parseModelScriptYaml(
        fs.readFileSync(scaffolded.manifestPath, "utf8"),
        scaffolded.manifestPath,
      ) as unknown as Record<string, unknown>;
      assert.strictEqual(parsedManifest["name"], "@acme/power-parts");
      assert.strictEqual(parsedManifest["version"], "1.2.0");
      assert.strictEqual(parsedManifest["language"], "kicad");
      assert.deepStrictEqual(parsedManifest["domains"], ["electronics"]);

      // Verify scaffolded sym-lib-table & fp-lib-table round-trip via parseKiCadLibTable
      const scaffoldedSymTable = parseKiCadLibTable(fs.readFileSync(scaffolded.symLibTablePath, "utf8"));
      assert.strictEqual(scaffoldedSymTable.kind, "sym_lib_table");
      assert.strictEqual(scaffoldedSymTable.version, 7);
      assert.strictEqual(scaffoldedSymTable.diagnostics.length, 0);
      assert.strictEqual(scaffoldedSymTable.entries.length, 1);
      assert.strictEqual(scaffoldedSymTable.entries[0]?.name, "AcmePower");
      const resolvedSymUri = resolveKiCadLibUri(scaffoldedSymTable.entries[0]!.uri, {
        KIPRJMOD: scaffolded.packageDir,
      });
      assert.strictEqual(loadKiCadSymbolLibraryFromFile(resolvedSymUri).length, 2);

      const scaffoldedFpTable = parseKiCadLibTable(fs.readFileSync(scaffolded.fpLibTablePath, "utf8"));
      assert.strictEqual(scaffoldedFpTable.kind, "fp_lib_table");
      assert.strictEqual(scaffoldedFpTable.entries.length, 2);

      // 2. Add a fallback package without modelscript.yaml containing loose .kicad_mod & .stp
      const fallbackPkgDir = path.join(workspaceDir, ".modelscript", "packages", "legacy-kicad-lib");
      fs.mkdirSync(fallbackPkgDir, { recursive: true });
      fs.writeFileSync(path.join(fallbackPkgDir, "LoosePad.kicad_mod"), SAMPLE_SMD_MOD, "utf8");
      fs.writeFileSync(path.join(fallbackPkgDir, "Enclosure.stp"), "ISO-10303-21;\n", "utf8");

      // 3. Add a non-KiCad Modelica package (should be ignored)
      const modelicaPkgDir = path.join(workspaceDir, ".modelscript", "packages", "thermal-modelica");
      fs.mkdirSync(modelicaPkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(modelicaPkgDir, "modelscript.yaml"),
        'name: "thermal-modelica"\nversion: "0.1.0"\nlanguage: "modelica"\n',
        "utf8",
      );

      // 4. Add a workspace-local package via extraRoots & additionalPackagesDirs
      const extraLocalDir = path.join(workspaceDir, "vendor-kicad", "sensor-pack");
      scaffoldKiCadLibraryPackage({
        targetDir: extraLocalDir,
        name: "sensor-pack",
        version: "0.3.0",
        description: "Workspace local sensor footprints",
        footprints: [{ libraryName: "Sensors", filename: "TempSensor.kicad_mod", content: SAMPLE_SMD_MOD }],
      });

      const extraPkgStoreDir = path.join(workspaceDir, "alt-pkg-store");
      const extraStoredPkgDir = path.join(extraPkgStoreDir, "rf-shield");
      scaffoldKiCadLibraryPackage({
        targetDir: extraStoredPkgDir,
        name: "rf-shield",
        version: "0.5.0",
        models3d: [{ relPath: "Shield_10x10.step", content: "ISO-10303-21;\n" }],
      });

      // 5. Discover all installed packages
      const discovered = discoverInstalledKiCadPackages(workspaceDir, {
        extraRoots: [path.join(workspaceDir, "vendor-kicad")],
        additionalPackagesDirs: [extraPkgStoreDir],
        includeSystemKiCad: true,
      });

      const pkgNames = discovered.map((p) => p.name);
      assert(pkgNames.includes("@acme/power-parts"));
      assert(pkgNames.includes("legacy-kicad-lib"));
      assert(pkgNames.includes("sensor-pack"));
      assert(pkgNames.includes("rf-shield"));
      assert(!pkgNames.includes("thermal-modelica"));

      const acmePkg = discovered.find((p) => p.name === "@acme/power-parts")!;
      assert.strictEqual(acmePkg.source, "modelscript-package");
      assert.strictEqual(acmePkg.symbolLibs.length, 1);
      assert.strictEqual(acmePkg.footprintDirs.length, 2);
      assert.strictEqual(acmePkg.models3d.length, 2);

      const legacyPkg = discovered.find((p) => p.name === "legacy-kicad-lib")!;
      assert.strictEqual(legacyPkg.version, "0.0.0");
      assert.strictEqual(legacyPkg.footprintDirs.length, 1);
      assert.strictEqual(legacyPkg.models3d.length, 1);
      assert.strictEqual(legacyPkg.models3d[0]?.format, "step");

      const sensorPkg = discovered.find((p) => p.name === "sensor-pack")!;
      assert.strictEqual(sensorPkg.source, "workspace-local");

      // 6. Index all discovered packages (filter to test packages in case host has system KiCad)
      const testPackages = discovered.filter((p) => p.source !== "kicad-system");
      const catalog = indexKiCadPackages(testPackages);

      assert.strictEqual(catalog.symbols.length, 2);
      const buckSym = catalog.symbols.find((s) => s.name === "BuckController")!;
      assert.strictEqual(buckSym.libraryName, "AcmePower");
      assert.strictEqual(buckSym.libId, "AcmePower:BuckController");
      assert.strictEqual(buckSym.packageName, "@acme/power-parts");
      assert.strictEqual(buckSym.pinCount, 3);
      assert.strictEqual(buckSym.reference, "U");
      assert.strictEqual(buckSym.value, "LM5164");
      assert.strictEqual(buckSym.description, "100V synchronous buck DC-DC converter");

      const resSym = catalog.symbols.find((s) => s.name === "PrecisionResistor")!;
      assert.strictEqual(resSym.pinCount, 2);
      assert.strictEqual(resSym.description, "High-precision thin-film SMD resistor");

      const headerFp = catalog.footprints.find((f) => f.name === "PowerHeader_1x03")!;
      assert.strictEqual(headerFp.libraryName, "AcmeConnectors");
      assert.strictEqual(headerFp.footprintId, "AcmeConnectors:PowerHeader_1x03");
      assert.strictEqual(headerFp.padCount, 4);
      assert.strictEqual(headerFp.smdCount, 0);
      assert.strictEqual(headerFp.throughHoleCount, 4);
      assert.strictEqual(headerFp.description, "Through-hole 3-pin power header 2.54mm pitch");
      assert.deepStrictEqual(headerFp.models3d, ["${KIPRJMOD}/models3d/Header_1x03.wrl"]);

      const smdFp = catalog.footprints.find(
        (f) => f.packageName === "@acme/power-parts" && f.name === "R_0603_Precision",
      )!;
      assert.strictEqual(smdFp.padCount, 2);
      assert.strictEqual(smdFp.smdCount, 2);
      assert.strictEqual(smdFp.throughHoleCount, 0);

      // 7. Search catalog
      const allBuck = searchKiCadPackageCatalog(catalog, "buck lm5164");
      assert.strictEqual(allBuck.symbols.length, 1);
      assert.strictEqual(allBuck.footprints.length, 0);
      assert.strictEqual(allBuck.models3d.length, 0);

      const symOnly = searchKiCadPackageCatalog(catalog, "precision", "symbol");
      assert.strictEqual(symOnly.symbols.length, 1);
      assert.strictEqual(symOnly.footprints.length, 0);

      const fpOnly = searchKiCadPackageCatalog(catalog, "0603", "footprint");
      assert.strictEqual(fpOnly.symbols.length, 0);
      assert(fpOnly.footprints.length >= 1);

      const wrlOnly = searchKiCadPackageCatalog(catalog, "header wrl", "model3d");
      assert.strictEqual(wrlOnly.symbols.length, 0);
      assert.strictEqual(wrlOnly.footprints.length, 0);
      assert.strictEqual(wrlOnly.models3d.length, 1);
      assert.strictEqual(wrlOnly.models3d[0]?.format, "wrl");

      // 8. Generate lib-tables from discovered packages & verify parseKiCadLibTable + hydration round-trip
      const { symLibTable, fpLibTable } = generateLibTablesFromPackages([acmePkg, sensorPkg]);
      const parsedSymTable = parseKiCadLibTable(symLibTable);
      assert.strictEqual(parsedSymTable.kind, "sym_lib_table");
      assert.strictEqual(parsedSymTable.diagnostics.length, 0);
      assert.strictEqual(parsedSymTable.entries.length, 1);
      assert.strictEqual(parsedSymTable.entries[0]?.name, "AcmePower");

      const parsedFpTable = parseKiCadLibTable(fpLibTable);
      assert.strictEqual(parsedFpTable.kind, "fp_lib_table");
      assert.strictEqual(parsedFpTable.diagnostics.length, 0);
      assert.strictEqual(parsedFpTable.entries.length, 3);

      // Verify schematic hydration works seamlessly against generated sym-lib-table
      const rawSch = parseKiCadSchematic(`(kicad_sch
        (version 20231120)
        (generator "eeschema")
        (symbol (lib_id "AcmePower:BuckController") (at 100 100 0) (unit 1)
          (property "Reference" "U1") (property "Value" "LM5164")
        )
      )`);
      const hydrated = hydrateSchematicLibSymbols(rawSch, parsedSymTable);
      assert(hydrated.libSymbols["AcmePower:BuckController"]);
      assert.strictEqual(hydrated.symbols[0]?.pins.length, 3);

      // Verify footprint file path from generated fp-lib-table loads cleanly
      const acmeConnEntry = parsedFpTable.entries.find((e) => e.name === "AcmeConnectors")!;
      const loadedMod = loadKiCadFootprintFromFile(path.join(acmeConnEntry.uri, "PowerHeader_1x03.kicad_mod"));
      assert(loadedMod);
      assert.strictEqual(loadedMod.pads.length, 4);
    } finally {
      fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true });
    }
  });

  it("rejects path traversal in scaffoldKiCadLibraryPackage", () => {
    const pkgDir = path.join(SCRATCH_ROOT, `traversal-${Date.now()}`);
    try {
      assert.throws(() => {
        scaffoldKiCadLibraryPackage({
          targetDir: pkgDir,
          name: "bad-pkg",
          models3d: [{ relPath: "../../outside.step", content: "bad" }],
        });
      }, /escapes target directory/);
    } finally {
      fs.rmSync(SCRATCH_ROOT, { recursive: true, force: true });
    }
  });
});
