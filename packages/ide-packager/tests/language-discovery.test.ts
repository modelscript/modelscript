// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_LANGUAGE_MATURITY,
  discoverWorkspaceLanguages,
  generatePackageJson,
  loadWorkspaceLanguageMaturity,
  mapPackageTierToMaturity,
} from "../src/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const languagesDir = path.resolve(__dirname, "../../../languages");

describe("Workspace Language Discovery & Extension Generator", () => {
  it("should discover all workspace languages from the languages/ directory", async () => {
    const result = await discoverWorkspaceLanguages(languagesDir);
    assert.ok(result.languages.length >= 6, `Expected at least 6 languages, found ${result.languages.length}`);

    const ids = result.languages.map((l) => l.id);
    assert.ok(ids.includes("modelica"), "Should discover modelica");
    assert.ok(ids.includes("sysml2"), "Should discover sysml2");
    assert.ok(ids.includes("step"), "Should discover step");
    assert.ok(ids.includes("owl2"), "Should discover owl2");
    assert.ok(ids.includes("csv"), "Should discover csv");
    assert.ok(ids.includes("scad"), "Should discover scad");
    assert.ok(ids.includes("usd"), "Should discover usd");

    // Verify modelica extensions
    const modelica = result.languages.find((l) => l.id === "modelica")!;
    assert.ok(modelica.fileExtensions.includes(".mo"));

    // Verify sysml2 extensions
    const sysml2 = result.languages.find((l) => l.id === "sysml2")!;
    assert.ok(sysml2.fileExtensions.includes(".sysml") || sysml2.fileExtensions.includes(".sysml2"));

    // Verify WASM assets (if pre-compiled parser binary exists)
    const hasModelicaWasm = [
      path.join(languagesDir, "modelica", "dist", "parser.wasm"),
      path.join(languagesDir, "modelica", "parser.wasm"),
      path.join(languagesDir, "modelica", ".cache", "parser.wasm"),
      path.join(languagesDir, "modelica", "build", "parser.wasm"),
    ].some((p) => fs.existsSync(p));

    if (hasModelicaWasm) {
      assert.ok(result.wasmAssets.length > 0, "Should discover WASM assets");
      const wasmDests = result.wasmAssets.map((a) => a.dest);
      assert.ok(wasmDests.includes("server/dist/modelica.wasm"), "Should include modelica.wasm asset");

      // Verify manifest
      const manifestModelica = result.manifest.find((m) => m.id === "modelica");
      assert.ok(manifestModelica);
      assert.strictEqual(manifestModelica.wasm, "modelica.wasm");
    }

    // Verify generated VS Code extension manifest
    const pkg = generatePackageJson(result.languages, {
      name: "modelscript-ide",
      displayName: "ModelScript",
      version: "0.1.0",
      publisher: "modelscript",
    }) as any;

    // 1. Never hijack built-in VS Code extensions (.json, .xml, .yaml, .yml, .txt, .ts, .js, .py)
    const reservedExts = [".json", ".xml", ".yaml", ".yml", ".txt", ".ts", ".js", ".py"];
    for (const lang of pkg.contributes.languages) {
      for (const ext of reservedExts) {
        assert.ok(!lang.extensions.includes(ext), `Language '${lang.id}' must not claim built-in extension '${ext}'`);
      }
    }

    const gcodeEditor = pkg.contributes.customEditors.find((ce: any) => ce.viewType === "modelscript.gcodeViewer");
    assert.ok(gcodeEditor, "Should contribute modelscript.gcodeViewer");
    assert.strictEqual(gcodeEditor.priority, "option", "gcodeViewer should not override *.nc by default");

    // 2. Submenu for overflow editor title actions exists
    assert.ok(
      pkg.contributes.submenus?.some((s: any) => s.id === "modelscript.editorTitle.moreActions"),
      "Should contribute modelscript.editorTitle.moreActions submenu",
    );

    // 3. Diagram editors only contributed for supported languages + custom editors for lps/sima/gtsuite
    const customEditorTypes = new Set(pkg.contributes.customEditors.map((ce: any) => ce.viewType));
    assert.ok(customEditorTypes.has("modelica.diagramEditor"));
    assert.ok(customEditorTypes.has("sysml2.diagramEditor"));
    assert.ok(customEditorTypes.has("modelscript.lpsEditor"));
    assert.ok(customEditorTypes.has("modelscript.ifcEditor"));
    assert.ok(customEditorTypes.has("modelscript.simaEditor"));
    assert.ok(customEditorTypes.has("modelscript.gtsuiteEditor"));
    assert.ok(customEditorTypes.has("touchstone.diagramEditor"));
    assert.ok(!customEditorTypes.has("smv.diagramEditor"));

    // 4. Categorized configuration with per-language maturity labels and toggles
    const configSections = pkg.contributes.configuration as any[];
    assert.ok(Array.isArray(configSections) && configSections.length >= 7);
    const langSection = configSections.find((s: any) => s.title?.includes("Languages")) ?? configSections[0];
    const langProps = langSection.properties;
    assert.ok(langProps["modelscript.languages.maturityTier"]);
    assert.strictEqual(langProps["modelscript.languages.maturityTier"].default, "experimental");
    assert.ok(langProps["modelscript.languages.modelica.enabled"]);
    assert.ok(
      langProps["modelscript.languages.modelica.enabled"].markdownDescription.includes("🟡 Beta"),
      "Modelica (alpha package tier) should be labeled 🟡 Beta",
    );
    assert.ok(
      langProps["modelscript.languages.fea.enabled"].markdownDescription.includes("🧪 Experimental"),
      "FEA (pre-alpha package tier) should be labeled 🧪 Experimental",
    );
    assert.ok(
      langProps["modelscript.languages.touchstone.enabled"].markdownDescription.includes("🟡 Beta"),
      "Touchstone (alpha package tier) should be labeled 🟡 Beta",
    );

    const cloudSection = configSections.find((s: any) => s.title?.includes("Cloud"));
    assert.ok(cloudSection, "Should include Cloud, Registry & AI configuration section");
    assert.ok(
      !String(cloudSection.properties["modelscript.apiUrl"].default).includes("localhost"),
      "modelscript.apiUrl default must not point to localhost",
    );
    assert.ok(
      !String(cloudSection.properties["modelscript.collab.signalingUrl"].default).includes("localhost"),
      "modelscript.collab.signalingUrl default must not point to localhost",
    );

    assert.ok(
      Array.isArray(pkg.contributes.languageModelTools) &&
        pkg.contributes.languageModelTools.length > 0 &&
        pkg.contributes.languageModelTools.length <= 128,
      `languageModelTools (${pkg.contributes.languageModelTools?.length}) must stay within Copilot Chat's 128-tool cap`,
    );
  });

  it("should derive DEFAULT_LANGUAGE_MATURITY dynamically from languages/*/package.json#modelscript.tier", () => {
    assert.strictEqual(mapPackageTierToMaturity("beta"), "stable");
    assert.strictEqual(mapPackageTierToMaturity("alpha"), "beta");
    assert.strictEqual(mapPackageTierToMaturity("pre-alpha"), "experimental");
    assert.strictEqual(mapPackageTierToMaturity(undefined), "experimental");

    const loaded = loadWorkspaceLanguageMaturity(languagesDir);
    assert.ok(
      Object.keys(loaded).length >= 160,
      `Expected >=160 workspace languages, got ${Object.keys(loaded).length}`,
    );
    assert.strictEqual(DEFAULT_LANGUAGE_MATURITY["modelica"], "beta");
    assert.strictEqual(DEFAULT_LANGUAGE_MATURITY["fea"], "experimental");
    assert.strictEqual(DEFAULT_LANGUAGE_MATURITY["las"], "experimental");
    assert.strictEqual(DEFAULT_LANGUAGE_MATURITY["sysml"], DEFAULT_LANGUAGE_MATURITY["sysml2"]);
  });

  it("should handle empty or nonexistent directory gracefully", async () => {
    const result = await discoverWorkspaceLanguages("/nonexistent/languages/path");
    assert.strictEqual(result.languages.length, 0);
    assert.strictEqual(result.wasmAssets.length, 0);
    assert.strictEqual(result.manifest.length, 0);
  });
});
