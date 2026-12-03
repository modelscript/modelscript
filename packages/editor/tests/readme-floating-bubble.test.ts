// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  computeTourPopoverPosition,
  DEFAULT_EDITOR_TOUR_STEPS,
  DEFAULT_EMBED_TOUR_STEPS,
  DEFAULT_SANDBOX_TOUR_STEPS,
  detectDefaultTourSteps,
  resolveVisibleTourSteps,
} from "../src/workbench/panels/EditorFeatureTour.js";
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

  it("renders expanded by default with README & Feature Tour buttons, and supports collapsed mode", () => {
    const htmlExpandedDefault = renderToStaticMarkup(
      React.createElement(ReadmeFloatingBubble, {
        projectFiles: {
          "RoboticArmMultiBody.mo": "model RoboticArmMultiBody end RoboticArmMultiBody;",
          "README.md": "# 2-DOF MultiBody Robotic Arm\n\nDetailed description.",
        },
        activeFileName: "RoboticArmMultiBody.mo",
        dialect: "modelica",
        colorMode: "dark",
        onOpenReadme: () => {},
        onStartTour: () => {},
      }),
    );
    assert.ok(htmlExpandedDefault.includes('data-testid="readme-floating-bubble"'));
    assert.ok(htmlExpandedDefault.includes('data-expanded="true"'));
    assert.ok(htmlExpandedDefault.includes("2-DOF MultiBody Robotic Arm"));
    assert.ok(htmlExpandedDefault.includes("font-weight:400"));
    assert.ok(htmlExpandedDefault.includes('data-testid="readme-bubble-body"'));
    assert.ok(htmlExpandedDefault.includes("Detailed description."));
    assert.ok(htmlExpandedDefault.includes('data-testid="readme-bubble-open-tab"'));
    assert.ok(htmlExpandedDefault.includes('data-testid="readme-bubble-tour"'));
    assert.ok(!htmlExpandedDefault.includes('data-testid="readme-bubble-tour-icon"'));

    const htmlCollapsed = renderToStaticMarkup(
      React.createElement(ReadmeFloatingBubble, {
        projectFiles: {
          "RoboticArmMultiBody.mo": "model RoboticArmMultiBody end RoboticArmMultiBody;",
          "README.md": "# 2-DOF MultiBody Robotic Arm\n\nDetailed description.",
        },
        activeFileName: "RoboticArmMultiBody.mo",
        dialect: "modelica",
        colorMode: "light",
        defaultExpanded: false,
        onOpenReadme: () => {},
        onStartTour: () => {},
      }),
    );
    assert.ok(htmlCollapsed.includes('data-expanded="false"'));
    assert.ok(!htmlCollapsed.includes('data-testid="readme-bubble-body"'));
    assert.ok(!htmlCollapsed.includes("Detailed description."));
    assert.ok(htmlCollapsed.includes('data-testid="readme-bubble-tour-icon"'));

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

describe("EditorFeatureTour helpers", () => {
  it("provides non-empty default step catalogs and SSR-safe DOM resolution", () => {
    assert.ok(DEFAULT_SANDBOX_TOUR_STEPS.length >= 4);
    assert.ok(DEFAULT_EDITOR_TOUR_STEPS.length >= 3);
    assert.ok(DEFAULT_EMBED_TOUR_STEPS.length >= 2);

    assert.deepEqual(resolveVisibleTourSteps(DEFAULT_SANDBOX_TOUR_STEPS, undefined), []);
    assert.deepEqual(detectDefaultTourSteps(false, undefined), DEFAULT_EDITOR_TOUR_STEPS);
    assert.deepEqual(detectDefaultTourSteps(true, undefined), DEFAULT_EMBED_TOUR_STEPS);
  });

  it("clamps and flips popover position near viewport edges", () => {
    const viewport = { width: 1000, height: 700 };
    const popoverSize = { width: 320, height: 180 };

    // Near bottom edge -> flips from bottom to top
    const bottomTarget = { top: 610, left: 400, width: 120, height: 40, right: 520, bottom: 650 };
    const flippedUp = computeTourPopoverPosition(bottomTarget, viewport, popoverSize, "bottom");
    assert.equal(flippedUp.placement, "top");
    assert.ok(flippedUp.top <= bottomTarget.top - popoverSize.height);
    assert.ok(flippedUp.top >= 12);

    // Near right edge -> clamps left within viewport
    const rightTarget = { top: 100, left: 900, width: 80, height: 32, right: 980, bottom: 132 };
    const clampedRight = computeTourPopoverPosition(rightTarget, viewport, popoverSize, "bottom");
    assert.equal(clampedRight.placement, "bottom");
    assert.ok(clampedRight.left + popoverSize.width <= viewport.width - 12);
    assert.ok(clampedRight.left >= 12);
  });
});
