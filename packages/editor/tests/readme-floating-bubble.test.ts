// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  extractReadmeH1Title,
  findProjectReadme,
  isReadmeFileName,
  ReadmeFloatingBubble,
} from "../src/workbench/panels/ReadmeFloatingBubble.js";

describe("ReadmeFloatingBubble helpers", () => {
  it("identifies readme.md filenames case-insensitively", () => {
    assert.equal(isReadmeFileName("README.md"), true);
    assert.equal(isReadmeFileName("readme.md"), true);
    assert.equal(isReadmeFileName("docs/ReadMe.md"), true);
    assert.equal(isReadmeFileName("/README.md"), true);
    assert.equal(isReadmeFileName("ReconstructionReport.md"), false);
    assert.equal(isReadmeFileName("model.mo"), false);
    assert.equal(isReadmeFileName(undefined), false);
    assert.equal(isReadmeFileName(""), false);
  });

  it("finds project README.md preferring root over nested and ignoring empty files", () => {
    assert.equal(findProjectReadme(undefined), null);
    assert.equal(findProjectReadme({ "model.mo": "model M end M;" }), null);
    assert.equal(findProjectReadme({ "README.md": "   \n  " }), null);

    const nestedOnly = findProjectReadme({
      "model.mo": "model M end M;",
      "docs/readme.md": "# Nested Title\nBody",
    });
    assert.deepEqual(nestedOnly, { fileName: "docs/readme.md", content: "# Nested Title\nBody" });

    const rootPreferred = findProjectReadme({
      "docs/README.md": "# Nested",
      "readme.md": "# Root Title",
    });
    assert.deepEqual(rootPreferred, { fileName: "readme.md", content: "# Root Title" });
  });

  it("extracts the first H1 heading while skipping fenced code blocks and stripping inline markdown", () => {
    const mdWithFence = [
      "```bash",
      "# Not a heading",
      "```",
      "",
      "~~~python",
      "# Also not a heading",
      "~~~",
      "",
      "## Subheading before H1",
      "# **Robotic** [Arm](https://modelscript.org) `v4.1` #",
      "Body text here.",
    ].join("\n");
    assert.equal(extractReadmeH1Title(mdWithFence), "Robotic Arm v4.1");

    const setextMd = ["Electric Powertrain Model", "=========================", "", "Details."].join("\n");
    assert.equal(extractReadmeH1Title(setextMd), "Electric Powertrain Model");

    const noH1Md = ["## Only an H2", "Some description."].join("\n");
    assert.equal(extractReadmeH1Title(noH1Md), "Only an H2");

    assert.equal(extractReadmeH1Title("", "Fallback"), "Fallback");
  });

  it("renders collapsed H1 title in normal font and hides when README is active", () => {
    const html = renderToStaticMarkup(
      React.createElement(ReadmeFloatingBubble, {
        projectFiles: {
          "RoboticArmMultiBody.mo": "model RoboticArmMultiBody end RoboticArmMultiBody;",
          "README.md": "# 2-DOF MultiBody Robotic Arm\n\nDetailed description.",
        },
        activeFileName: "RoboticArmMultiBody.mo",
        dialect: "modelica",
        colorMode: "dark",
        onOpenReadme: () => {},
      }),
    );
    assert.ok(html.includes('data-testid="readme-floating-bubble"'));
    assert.ok(html.includes("2-DOF MultiBody Robotic Arm"));
    assert.ok(html.includes("font-weight:400"));
    assert.ok(!html.includes("Detailed description."));

    const hiddenWhenActive = renderToStaticMarkup(
      React.createElement(ReadmeFloatingBubble, {
        projectFiles: {
          "RoboticArmMultiBody.mo": "model RoboticArmMultiBody end RoboticArmMultiBody;",
          "README.md": "# 2-DOF MultiBody Robotic Arm\n\nDetailed description.",
        },
        activeFileName: "README.md",
        dialect: "modelica",
        colorMode: "dark",
        onOpenReadme: () => {},
      }),
    );
    assert.equal(hiddenWhenActive, "");
  });
});
