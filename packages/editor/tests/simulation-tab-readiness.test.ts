// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EDITOR_SRC = path.resolve(__dirname, "../src");
const REPO_ROOT = path.resolve(__dirname, "../../..");

describe("Simulation Tab Production Readiness Contracts", () => {
  it("consolidates SimulationToolbar controls into View and Tools menus with mutually exclusive Multi-Track / Dual-Y", () => {
    const toolbarSrc = fs.readFileSync(
      path.join(EDITOR_SRC, "workbench/simulation-results/components/SimulationToolbar.tsx"),
      "utf-8",
    );

    assert.ok(toolbarSrc.includes("ActionMenu"), "SimulationToolbar must use ActionMenu for grouped controls");
    assert.ok(toolbarSrc.includes("Overlay (Single Y)"), "View menu must include Overlay (Single Y)");
    assert.ok(toolbarSrc.includes("Dual-Y Axis"), "View menu must include Dual-Y Axis");
    assert.ok(toolbarSrc.includes("Multi-Track (Stacked)"), "View menu must include Multi-Track (Stacked)");
    assert.ok(toolbarSrc.includes("Normalize (0–100%)"), "View menu must include Normalize (0–100%)");
    assert.ok(toolbarSrc.includes("Logarithmic Y-Axis"), "View menu must include Logarithmic Y-Axis");
    assert.ok(toolbarSrc.includes("High-Res Canvas Engine"), "View menu must include High-Res Canvas Engine");

    assert.ok(toolbarSrc.includes("Measurement Cursors"), "Tools menu must include Measurement Cursors");
    assert.ok(toolbarSrc.includes("Statistics Table"), "Tools menu must include Statistics Table");
    assert.ok(toolbarSrc.includes("Playback Scrubber"), "Tools menu must include Playback Scrubber");
    assert.ok(
      toolbarSrc.includes('data-testid="toggle-pscad-instruments-btn"'),
      "Tools menu must preserve toggle-pscad-instruments-btn test id",
    );
    assert.ok(
      toolbarSrc.includes('data-testid="toggle-ieee2800-btn"'),
      "Tools menu must preserve toggle-ieee2800-btn test id",
    );

    assert.ok(
      toolbarSrc.includes("selectOverlayLayout") &&
        toolbarSrc.includes("onToggleMultiTrack?.(false)") &&
        toolbarSrc.includes("if (isDualY) onToggleDualY?.(false)"),
      "Plot layout selector must keep Multi-Track and Dual-Y mutually exclusive",
    );
  });

  it("sizes SimulationResults cleanly for bounded embeds, enables vertical scrolling, and scopes baselines per model", () => {
    const simSrc = fs.readFileSync(path.join(EDITOR_SRC, "workbench/SimulationResults.tsx"), "utf-8");

    assert.ok(
      simSrc.includes('height: "100%"') && simSrc.includes("minHeight: 0") && simSrc.includes('overflow: "hidden"'),
      "SimulationResults root must fill bounded containers with minHeight: 0 and overflow: hidden",
    );
    assert.ok(
      simSrc.includes('overflowY: "auto"') && simSrc.includes('showStacked ? "0 0 auto" : "1 1 0%"'),
      "SimulationResults must provide scrollable results container and flex-resizing single plot",
    );
    assert.ok(
      !simSrc.includes("58vh") && !simSrc.includes("68vh"),
      "SimulationResults must not hardcode viewport-relative 58vh/68vh heights that clip inside embeds",
    );
    assert.ok(
      simSrc.includes("const [showPlayback, setShowPlayback] = useState(false)"),
      "Playback scrubber must be opt-in so it does not consume vertical budget by default",
    );
    assert.ok(
      simSrc.includes("BASELINE_SCOPE_PREFIX") && !simSrc.includes("BASELINE_GLOBAL_KEY"),
      "Baseline comparison must be scoped per model/job rather than falling back to a global key",
    );
  });

  it("gates IndexedCanvasPlot wheel zoom on Ctrl/Cmd so vertical scrolling bubbles naturally", () => {
    const canvasSrc = fs.readFileSync(path.join(EDITOR_SRC, "internal/IndexedCanvasPlot.tsx"), "utf-8");

    assert.ok(
      canvasSrc.includes('canvas.addEventListener("wheel", handleWheel, { passive: false })'),
      "IndexedCanvasPlot must attach a native non-passive wheel listener",
    );
    assert.ok(
      canvasSrc.includes("if (!e.ctrlKey && !e.metaKey) return;"),
      "IndexedCanvasPlot must only zoom when Ctrl or Cmd is held",
    );
  });

  it("stacks active sweep inputs in SimulationParameters and protects parameter label width", () => {
    const paramsSrc = fs.readFileSync(path.join(EDITOR_SRC, "workbench/SimulationParameters.tsx"), "utf-8");

    assert.ok(
      paramsSrc.includes("repeat(3, minmax(0, 1fr))") && paramsSrc.includes('overflowX: "hidden"'),
      "SimulationParameters must render stacked grids without horizontal overflow",
    );
    assert.ok(
      paramsSrc.includes("minWidth: 48") && paramsSrc.includes("maxWidth: unit ? 164 : 120"),
      "SimulationParameters must protect parameter labels and bound unit input width",
    );
  });

  it("uses responsive clamp() stage heights in HomePolyglotSandbox.vue and DocsWorkbenchBlock.vue", () => {
    const sandboxSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/docs/docs/.vitepress/theme/components/HomePolyglotSandbox.vue"),
      "utf-8",
    );
    const docsBlockSrc = fs.readFileSync(
      path.join(REPO_ROOT, "apps/docs/docs/.vitepress/theme/components/DocsWorkbenchBlock.vue"),
      "utf-8",
    );

    assert.ok(
      sandboxSrc.includes("clamp(560px, 70vh, 720px)"),
      "HomePolyglotSandbox.vue must use responsive clamp() height",
    );
    assert.ok(
      docsBlockSrc.includes("clamp(560px, 70vh, 720px)"),
      "DocsWorkbenchBlock.vue must use responsive clamp() height",
    );
  });

  it("makes Plot Variables, Simulation Parameters, and Simulation Settings collapsible and vertically resizable", () => {
    const sidebarSrc = fs.readFileSync(path.join(EDITOR_SRC, "workbench/panels/EditorLeftSidebar.tsx"), "utf-8");

    assert.ok(
      sidebarSrc.includes("aria-expanded={isVariablesExpanded}") && sidebarSrc.includes("Plot Variables"),
      "Plot Variables header must be collapsible with aria-expanded",
    );
    assert.ok(
      sidebarSrc.includes("aria-expanded={isParametersExpanded}") && sidebarSrc.includes("Simulation Parameters"),
      "Simulation Parameters header must be collapsible with aria-expanded",
    );
    assert.ok(
      sidebarSrc.includes("aria-expanded={isSettingsExpanded}") && sidebarSrc.includes("Simulation Settings"),
      "Simulation Settings header must be collapsible with aria-expanded",
    );
    assert.ok(
      sidebarSrc.includes('orientation="horizontal"') &&
        sidebarSrc.includes("Resize Plot Variables and Simulation Parameters") &&
        sidebarSrc.includes("Resize Simulation Settings"),
      "EditorLeftSidebar must render horizontal EditorResizeHandle separators for vertical resizing",
    );
  });

  it("keeps Plot Variables closed in Code view and resets simulation state on dialect or document switch", () => {
    const visualizerSrc = fs.readFileSync(path.join(EDITOR_SRC, "workbench/panels/EditorVisualizerPane.tsx"), "utf-8");
    const editorSrc = fs.readFileSync(path.join(EDITOR_SRC, "workbench/ModelScriptEditor.tsx"), "utf-8");
    const engineSrc = fs.readFileSync(path.join(EDITOR_SRC, "workbench/hooks/useEditorEngine.ts"), "utf-8");

    assert.ok(
      visualizerSrc.includes(
        "view !== EditorView.CODE && !activeLangInfo.supportsDiagram && !nextResults && !nextCad && !showAnalysisView",
      ),
      "EditorVisualizerPane must not auto-enable results/CAD/analysis views when active view is EditorView.CODE",
    );
    assert.ok(
      editorSrc.includes("showResultsView={view !== View.CODE && showResultsView}"),
      "ModelScriptEditor must gate EditorLeftSidebar showResultsView on view !== View.CODE",
    );
    assert.ok(
      engineSrc.includes("prevSimContextKeyRef") &&
        engineSrc.includes("setSimulationVariables([])") &&
        engineSrc.includes("setSelectedSimulationVariables([])") &&
        engineSrc.includes("setLocalSimulationData(null)"),
      "useEditorEngine must clear simulation variables and results when dialect or documentUri changes",
    );
  });
});
