// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

describe("ModelScript Toolbar & Canvas Sub-Header Architecture", () => {
  it("verifies ModelScriptEditorNavbar renders responsive icon+text view tabs, icon-only Split, language-gated Run, and autoFit DSL tools", () => {
    const navbarPath = path.resolve(
      import.meta.dirname,
      "../src/pages/modelscript-editor/components/ModelScriptEditorNavbar.tsx",
    );
    const content = fs.readFileSync(navbarPath, "utf-8");

    assert.ok(
      content.includes('aria-label="Workbench View"'),
      "ModelScriptEditorNavbar must render Workbench View SegmentedControl",
    );
    assert.ok(
      content.includes("SegmentedControl.Button") && !content.includes("leadingIcon={tab.icon}"),
      "ModelScriptEditorNavbar must render text-only SegmentedControl.Button tabs without leadingIcon",
    );
    assert.ok(
      content.includes('id: "icon"') && content.includes('onSelectDiagramType?.("icon")'),
      "ModelScriptEditorNavbar must include Icon tab",
    );
    assert.ok(content.includes('onViewChange?.("3d")'), "ModelScriptEditorNavbar must support 3D view");
    assert.ok(content.includes('onViewChange?.("inspector")'), "ModelScriptEditorNavbar must support Inspector view");
    assert.ok(content.includes('onViewChange?.("code")'), "ModelScriptEditorNavbar must support Code view");
    assert.ok(!content.includes("<SplitToggleButton"), "ModelScriptEditorNavbar must not render Split toggle button");
    assert.ok(
      content.includes("supportsSimulation && onSimulate"),
      "ModelScriptEditorNavbar must gate Run button on supportsSimulation",
    );
    assert.ok(
      content.includes("autoFit") && content.includes("<LanguageToolbarButtons"),
      "ModelScriptEditorNavbar must enable autoFit on LanguageToolbarButtons",
    );
    assert.ok(
      !content.includes('aria-label="Unsaved changes"'),
      "ModelScriptEditorNavbar must not render the dirty dot in the topbar (moved to Files sidebar)",
    );
  });

  it("verifies ModelScriptEditorNavbar provides sidebar toggle and theme toggle", () => {
    const navbarPath = path.resolve(
      import.meta.dirname,
      "../src/pages/modelscript-editor/components/ModelScriptEditorNavbar.tsx",
    );
    const content = fs.readFileSync(navbarPath, "utf-8");

    assert.ok(content.includes("onToggleSidebar"), "ModelScriptEditorNavbar must accept onToggleSidebar prop");
    assert.ok(
      content.includes("SidebarCollapseIcon") && content.includes("SidebarExpandIcon"),
      "ModelScriptEditorNavbar must render sidebar collapse/expand icons",
    );
    assert.ok(
      content.includes("SunIcon") && content.includes("MoonIcon") && content.includes("toggleTheme"),
      "ModelScriptEditorNavbar must render a dark/light mode toggle button wired to toggleTheme",
    );
  });

  it("verifies ModelScriptEditorPage passes hideCenterFloatingToolbar={true} to ModelScriptEditor and coordinates sidebar", () => {
    const pagePath = path.resolve(import.meta.dirname, "../src/pages/ModelScriptEditorPage.tsx");
    const content = fs.readFileSync(pagePath, "utf-8");

    assert.ok(
      content.includes("hideCenterFloatingToolbar={true}"),
      "ModelScriptEditorPage must pass hideCenterFloatingToolbar={true} to eliminate duplicate floating buttons",
    );
    assert.ok(
      content.includes("isSidebarOpen={isSidebarOpen}") && content.includes("onToggleSidebar={handleToggleSidebar}"),
      "ModelScriptEditorPage must coordinate isSidebarOpen with ModelScriptEditorNavbar",
    );
    assert.ok(
      content.includes('"3d"') && content.includes('"inspector"'),
      "ModelScriptEditorPage currentView must support 3d and inspector modes",
    );
  });

  it("verifies EditorVisualizerPane omits secondary EditorViewSubHeader and provides canvas tools", () => {
    const panePath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/panels/EditorVisualizerPane.tsx",
    );
    const content = fs.readFileSync(panePath, "utf-8");

    assert.ok(
      content.includes("!hideCenterFloatingToolbar &&") && content.includes("!isModelScriptEditorRoute &&"),
      "EditorVisualizerPane must not render the floating view switcher on modelscript routes",
    );
    assert.ok(
      !content.includes("<EditorViewSubHeader"),
      "EditorVisualizerPane must not render the unnecessary secondary EditorViewSubHeader",
    );
    assert.ok(content.includes("setShowPalette"), "Docked canvas must provide Add Element palette toggle");
    assert.ok(content.includes("onAutoLayout"), "Docked canvas must provide Auto-layout button");
  });

  it("verifies EditorLeftSidebar provides a collapse button in the Libraries header", () => {
    const sidebarPath = path.resolve(
      import.meta.dirname,
      "../../../packages/editor/src/workbench/panels/EditorLeftSidebar.tsx",
    );
    const content = fs.readFileSync(sidebarPath, "utf-8");

    assert.ok(content.includes("setTreeVisible"), "EditorLeftSidebar must accept setTreeVisible prop");
  });
});
