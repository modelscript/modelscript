// SPDX-License-Identifier: AGPL-3.0-or-later

import { choice, language } from "@modelscript/dsl";
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { generatePackageJson, normalizeLanguages } from "../src/index.js";

describe("Home Page Manifest Contributions", () => {
  it("includes Home commands, startup event, configuration, viewsWelcome, and walkthroughs", () => {
    const sampleLang = language({
      name: "sampleMo",
      rules: {
        Root: () => choice("a", "b"),
      },
      lsp: {
        fileExtension: ".smo",
      },
    });
    const normalized = normalizeLanguages([sampleLang]);
    const pkg = generatePackageJson(normalized) as Record<string, any>;

    assert.ok(!pkg.activationEvents.includes("*"), "Expected '*' to be excluded from activationEvents");
    assert.ok(
      !pkg.activationEvents.includes("onStartupFinished"),
      "Expected 'onStartupFinished' to be excluded from activationEvents",
    );

    const commandIds = new Set((pkg.contributes.commands ?? []).map((c: any) => c.command));
    for (const cmd of [
      "modelscript.openHome",
      "modelscript.openExamplePlayground",
      "modelscript.saveExampleLocalCopy",
    ]) {
      assert.ok(commandIds.has(cmd), `Expected command ${cmd}`);
    }

    const allConfigProps: Record<string, any> = Object.assign(
      {},
      ...(Array.isArray(pkg.contributes.configuration)
        ? pkg.contributes.configuration.map((c: any) => c.properties || {})
        : [pkg.contributes.configuration?.properties || {}]),
    );
    assert.strictEqual(allConfigProps["modelscript.home.showOnStartup"]?.default, "never");
    assert.deepStrictEqual(allConfigProps["modelscript.home.showOnStartup"]?.enum, [
      "emptyWorkspace",
      "firstTime",
      "never",
    ]);

    const viewsWelcome = pkg.contributes.viewsWelcome ?? [];
    assert.ok(
      viewsWelcome.some(
        (vw: any) =>
          vw.view === "modelscript.libraryTree" && String(vw.contents).includes("command:modelscript.openHome"),
      ),
      "Expected viewsWelcome link to command:modelscript.openHome",
    );

    const walkthroughs = pkg.contributes.walkthroughs ?? [];
    assert.ok(
      walkthroughs.some((w: any) => w.id === "modelscript.gettingStarted"),
      "Expected modelscript.gettingStarted walkthrough",
    );

    const activitybarIcons = pkg.contributes.viewsContainers?.activitybar ?? [];
    assert.strictEqual(
      activitybarIcons[0]?.icon,
      "assets/modelscript/activitybar-icon.svg",
      "Expected monochrome activitybar icon path",
    );

    const sidebarViews: Array<{ id: string; when?: string }> = pkg.contributes.views?.["modelscript-sidebar"] ?? [];
    const libraryView = sidebarViews.find((v) => v.id === "modelscript.libraryTree");
    assert.ok(libraryView && !libraryView.when, "Expected Libraries view to remain ungated for launch");

    const experimentsView = sidebarViews.find((v) => v.id === "modelscript.experimentsView");
    assert.ok(
      experimentsView?.when?.includes("modelscript.feature.experiments"),
      "Expected Experiments & Studies view to be gated behind experiments feature flag",
    );

    const verificationGatesView = sidebarViews.find((v) => v.id === "modelscript.verificationGatesView");
    assert.ok(
      verificationGatesView?.when?.includes("modelscript.feature.formalVerification"),
      "Expected Verification Gates view to be gated behind formalVerification feature flag",
    );

    const trainingStudioView = sidebarViews.find((v) => v.id === "modelscript.trainingStudio");
    assert.ok(
      trainingStudioView?.when?.includes("modelscript.feature.trainingStudio"),
      "Expected Dynamic-m Training Studio view to be gated behind trainingStudio feature flag",
    );

    assert.strictEqual(allConfigProps["modelscript.features.experiments"]?.type, "boolean");
    assert.strictEqual(allConfigProps["modelscript.features.trainingStudio"]?.type, "boolean");
  });
});
