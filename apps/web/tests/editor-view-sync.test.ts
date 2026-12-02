// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

describe("ModelScript View Switching Synchronization & Anti-Flicker Architecture", () => {
  it("verifies ModelScriptEditorNavbar uses a fully controlled SegmentedControl with onChange", () => {
    const navbarPath = path.resolve(
      import.meta.dirname,
      "../src/pages/modelscript-editor/components/ModelScriptEditorNavbar.tsx",
    );
    const content = fs.readFileSync(navbarPath, "utf-8");

    assert.ok(
      content.includes("onChange={(idx) =>") || content.includes("onChange={"),
      "ModelScriptEditorNavbar must pass onChange to SegmentedControl for controlled synchronization",
    );
    assert.ok(
      content.includes("viewTabs.findIndex"),
      "ModelScriptEditorNavbar must calculate selectedIndex deterministically from activeTabId",
    );
    assert.ok(content.includes('onViewChange?.("3d")'), "Must support 3d view change");
    assert.ok(content.includes('onViewChange?.("inspector")'), "Must support inspector view change");
    assert.ok(content.includes('onViewChange?.("code")'), "Must support code view change");
    assert.ok(content.includes('id: "icon"'), "Must include Icon tab");
  });

  it("verifies ModelScriptEditorPage wraps handleActiveViewChange in useCallback and handles split view", () => {
    const pagePath = path.resolve(import.meta.dirname, "../src/pages/ModelScriptEditorPage.tsx");
    const content = fs.readFileSync(pagePath, "utf-8");

    assert.ok(
      content.includes("const handleActiveViewChange = useCallback("),
      "handleActiveViewChange must be memoized with useCallback to maintain reference stability",
    );
    assert.ok(
      content.includes('"split"') && content.includes('"inspector"') && content.includes('"3d"'),
      "handleActiveViewChange signature must include split, inspector, and 3d views",
    );
    assert.ok(
      content.includes("prev === nextView ? prev : (nextView as any)") ||
        content.includes("prev === nextView ? prev : nextView"),
      "handleActiveViewChange must guard against duplicate currentView state updates",
    );
  });

  it("verifies ModelScriptEditor eliminates cyclic view mutation effects and tracks lastNotifiedViewRef", () => {
    const modelscriptPath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/ModelScriptEditor.tsx",
    );
    const content = fs.readFileSync(modelscriptPath, "utf-8");

    assert.ok(
      content.includes("applyViewMode"),
      "ModelScriptEditor must have an atomic applyViewMode helper to switch views cleanly",
    );
    assert.ok(
      content.includes("lastNotifiedViewRef"),
      "ModelScriptEditor must track lastNotifiedViewRef to prevent infinite notification loops",
    );
    assert.ok(
      /onActiveViewChange\?:\s*\n?\s*\|?\s*\(\(view:\s*"diagram"\s*\|\s*"simulation"\s*\|\s*"3d"\s*\|\s*"inspector"(?:\s*\|\s*"studio")?\s*\|\s*"code"\s*\|\s*"split"\)/.test(
        content,
      ),
      "onActiveViewChange must support split and studio views in its callback signature",
    );
    assert.ok(
      !content.includes(
        "setShowAnalysisView(false);\n      setShowCadView(false);\n      if (props.hideCenterFloatingToolbar && view === View.CODE)",
      ),
      "ModelScriptEditor must NOT mutate state inside the active view listener effect",
    );
  });

  it("verifies ModelScriptEditorNavbar omits SplitToggleButton and ModelScriptEditorPage coordinates split layout", () => {
    const navbarPath = path.resolve(
      import.meta.dirname,
      "../src/pages/modelscript-editor/components/ModelScriptEditorNavbar.tsx",
    );
    const navbarContent = fs.readFileSync(navbarPath, "utf-8");

    assert.ok(
      !navbarContent.includes("<SplitToggleButton"),
      "ModelScriptEditorNavbar must not render SplitToggleButton",
    );

    const pagePath = path.resolve(import.meta.dirname, "../src/pages/ModelScriptEditorPage.tsx");
    const pageContent = fs.readFileSync(pagePath, "utf-8");

    assert.ok(
      pageContent.includes("onToggleSplit={handleToggleSplit}") && pageContent.includes("canSplit={canSplit}"),
      "ModelScriptEditorPage must pass canSplit and onToggleSplit to ModelScriptEditor",
    );
    assert.ok(
      pageContent.includes('isSplit={isSplit && canSplit && currentView !== "code"}') ||
        pageContent.includes('isSplit={isSplit && currentView !== "code"}'),
      "ModelScriptEditorPage must pass isSplit to ModelScriptEditor when not on Code view and canSplit is true",
    );
    assert.ok(
      pageContent.includes('splitOrientation={splitOrientation === "vertical" ? "rows" : "columns"}'),
      "ModelScriptEditorPage must pass splitOrientation to ModelScriptEditor",
    );

    const modelscriptPath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/ModelScriptEditor.tsx",
    );
    const modelscriptContent = fs.readFileSync(modelscriptPath, "utf-8");

    const visualizerPos = modelscriptContent.indexOf("<EditorVisualizerPane");
    const codeEditorPos = modelscriptContent.indexOf("(1 - splitRatio) * 100");
    assert.ok(
      visualizerPos !== -1 && codeEditorPos !== -1 && visualizerPos < codeEditorPos,
      "ModelScriptEditor must place Visualizer Pane on the left and Code Editor on the right",
    );
    assert.ok(
      modelscriptContent.includes("(1 - splitRatio) * 100"),
      "ModelScriptEditor must size the right-hand Code Editor to the remaining split width",
    );

    const visualizerPath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/panels/EditorVisualizerPane.tsx",
    );
    const visualizerContent = fs.readFileSync(visualizerPath, "utf-8");
    assert.ok(
      visualizerContent.includes("`${splitRatio * 100}%`"),
      "EditorVisualizerPane must size itself to the left-hand splitRatio width",
    );
  });

  it("verifies responsive navbar toolbar layout with container query breakpoints and dynamic split reorientation", () => {
    const stylesPath = path.resolve(import.meta.dirname, "../src/pages/modelscript-editor/styles.ts");
    const stylesContent = fs.readFileSync(stylesPath, "utf-8");

    assert.ok(
      stylesContent.includes("container-type: inline-size;"),
      "ModelScriptEditorNavbar must declare container-type for fine-grained responsive collapse",
    );
    assert.ok(
      stylesContent.includes(".nav-hide-xl") && stylesContent.includes(".nav-hide-lg"),
      "ModelScript styles must define responsive collapse utility classes",
    );
    assert.ok(
      stylesContent.includes(".segmentedControl-text"),
      "ModelScript styles must collapse segmented control button text at narrower widths",
    );

    const modelscriptPath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/ModelScriptEditor.tsx",
    );
    const modelscriptContent = fs.readFileSync(modelscriptPath, "utf-8");

    assert.ok(
      modelscriptContent.includes("View.SPLIT_ROWS") && modelscriptContent.includes("View.SPLIT_COLUMNS"),
      "ModelScriptEditor must support both horizontal (columns) and vertical (rows) split views",
    );
    assert.ok(
      modelscriptContent.includes("windowHeight"),
      "ModelScriptEditor must track windowHeight to dynamically detect sufficient vertical space for row splitting",
    );
  });

  it("exposes top-level AI Studio tab, Zonotope overlay toggle, and AI Copilot toggle in ModelScriptEditorNavbar & ModelScriptEditorPage", () => {
    const navbarPath = path.resolve(
      import.meta.dirname,
      "../src/pages/modelscript-editor/components/ModelScriptEditorNavbar.tsx",
    );
    const navbarContent = fs.readFileSync(navbarPath, "utf-8");
    const pagePath = path.resolve(import.meta.dirname, "../src/pages/ModelScriptEditorPage.tsx");
    const pageContent = fs.readFileSync(pagePath, "utf-8");

    assert.ok(navbarContent.includes('id: "studio"') && navbarContent.includes('label: "AI Studio"'));
    assert.ok(navbarContent.includes('data-testid="modelscript-zonotope-overlay-toggle"'));
    assert.ok(navbarContent.includes('data-testid="modelscript-ai-copilot-toggle"'));
    assert.ok(pageContent.includes("trainingStudioParams.isTrainingStudio"));
    assert.ok(pageContent.includes("showHypergraphOverlay={showHypergraphOverlay}"));
    assert.ok(
      pageContent.includes("isAiOpen={isAiOpen}") || pageContent.includes("isAiOpen={hasModelScriptAi && isAiOpen}"),
    );
    assert.ok(pageContent.includes("trainingStudioContext={trainingStudioParams}"));
  });
});
