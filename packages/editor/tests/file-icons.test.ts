// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "node:test";
import {
  configureFileIcons,
  getAvailableFileIcons,
  getFileIconPath,
  resetFileIcons,
} from "../src/workbench/util/file-icons.js";
import { resolveLanguageBadge, resolveLanguageIconKey } from "../src/workbench/util/language-icons.js";

describe("file-icons resolution", () => {
  const originalEnvDir = process.env.MODELSCRIPT_FILE_ICONS_DIR;

  afterEach(() => {
    if (originalEnvDir === undefined) {
      delete process.env.MODELSCRIPT_FILE_ICONS_DIR;
    } else {
      process.env.MODELSCRIPT_FILE_ICONS_DIR = originalEnvDir;
    }
    resetFileIcons();
  });

  it("resolves icons from an explicit icons map via configureFileIcons", () => {
    const map = configureFileIcons({
      icons: {
        Modelica: "modelica.svg",
        spice: "spice.png",
        default: "custom-default.svg",
      },
    });

    assert.equal(map.get("modelica"), "modelica.svg");
    assert.equal(getAvailableFileIcons().get("spice"), "spice.png");
    assert.equal(getFileIconPath("Circuit.mo"), "/file-icons/modelica.svg");
    assert.equal(getFileIconPath("Filter.sp"), "/file-icons/spice.png");
    assert.equal(getFileIconPath("custom.txt", "modelica"), "/file-icons/modelica.svg");
    assert.equal(getFileIconPath("README.unknown"), "/file-icons/custom-default.svg");
  });

  it("rejects unsafe icon filenames and falls back to default.svg", () => {
    configureFileIcons({
      icons: {
        modelica: "../escape.svg",
        default: "../../evil.svg",
      },
    });

    assert.equal(getFileIconPath("Circuit.mo"), "/file-icons/default.svg");
    assert.equal(getFileIconPath("unknown.xyz"), "/file-icons/default.svg");
  });

  it("loads icons from a configured directory and prefers .svg over .png", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-file-icons-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "modelica.png"), "");
      fs.writeFileSync(path.join(tmpDir, "modelica.svg"), "<svg/>");
      fs.writeFileSync(path.join(tmpDir, "sysml2.png"), "");
      fs.writeFileSync(path.join(tmpDir, "default.svg"), "<svg/>");

      configureFileIcons({ iconsDir: tmpDir });

      assert.equal(getFileIconPath("Model.mo"), "/file-icons/modelica.svg");
      assert.equal(getFileIconPath("System.sysml"), "/file-icons/sysml2.png");
      assert.equal(getFileIconPath("Other.foo"), "/file-icons/default.svg");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("reads MODELSCRIPT_FILE_ICONS_DIR on resetFileIcons and degrades cleanly when missing", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-file-icons-env-"));
    try {
      fs.writeFileSync(path.join(tmpDir, "ampl.svg"), "<svg/>");
      fs.writeFileSync(path.join(tmpDir, "default.png"), "");

      process.env.MODELSCRIPT_FILE_ICONS_DIR = tmpDir;
      resetFileIcons();

      assert.equal(getFileIconPath("Problem.mod"), "/file-icons/ampl.svg");
      assert.equal(getFileIconPath("Circuit.mo"), "/file-icons/default.png");

      process.env.MODELSCRIPT_FILE_ICONS_DIR = path.join(tmpDir, "does-not-exist");
      resetFileIcons();

      assert.equal(getAvailableFileIcons().size, 1);
      assert.equal(getFileIconPath("Circuit.mo"), "/file-icons/default.svg");
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("maps polyglot languages and URIs to dedicated or domain-cluster language icon keys", () => {
    assert.equal(resolveLanguageIconKey("modelica"), "modelica");
    assert.equal(resolveLanguageIconKey(undefined, "file:///workspace/RCLowPassCircuit.mo"), "modelica");
    assert.equal(resolveLanguageIconKey(undefined, undefined, "Modelica.Electrical.Analog.Basic.Resistor"), "modelica");
    assert.equal(resolveLanguageIconKey("pscad"), "power");
    assert.equal(resolveLanguageIconKey("psse"), "power");
    assert.equal(resolveLanguageIconKey("epanet"), "fluid");
    assert.equal(resolveLanguageIconKey("simulink"), "control");
    assert.equal(resolveLanguageIconKey("sbml"), "bio");
    assert.equal(resolveLanguageIconKey("urdf"), "robotics");
    assert.equal(resolveLanguageIconKey("sysml2"), "sysml2");
    assert.equal(resolveLanguageIconKey("spice"), "spice");
    assert.equal(resolveLanguageIconKey("step"), "step");
    assert.equal(resolveLanguageIconKey("unknown-lang"), "default");
  });

  it("resolves uppercase extension labels and primary colors for languages", () => {
    const mo = resolveLanguageBadge("modelica");
    assert.equal(mo.ext, "MO");
    assert.equal(mo.light, "#E11D48");

    const msx = resolveLanguageBadge(undefined, "file:///workspace/System.msx");
    assert.equal(msx.ext, "MSX");
    assert.equal(msx.light, "#0891B2");

    const sysml = resolveLanguageBadge("sysml2");
    assert.equal(sysml.ext, "SYSML");
    assert.equal(sysml.light, "#6366F1");

    const pscad = resolveLanguageBadge("pscad");
    assert.equal(pscad.ext, "PSCX");
    assert.equal(pscad.light, "#dc2626");

    const psse = resolveLanguageBadge(undefined, "Grid.raw");
    assert.equal(psse.ext, "RAW");
    assert.equal(psse.light, "#b45309");

    const spice = resolveLanguageBadge("spice");
    assert.equal(spice.ext, "SP");
    assert.equal(spice.light, "#ea580c");

    const step = resolveLanguageBadge("step");
    assert.equal(step.ext, "STEP");
    assert.equal(step.light, "#0284C7");
  });
});
