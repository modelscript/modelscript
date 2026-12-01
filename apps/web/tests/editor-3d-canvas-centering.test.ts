// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";

describe("ModelScript 3D Canvas Fullscreen & Visible-Area Centering", () => {
  const visualizerPanePath = path.resolve(
    import.meta.dirname,
    "../../../packages/editor/src/workbench/panels/visualizer/Cad3DVisualizerSection.tsx",
  );
  const cadViewerPath = path.resolve(import.meta.dirname, "../../../packages/cad-viewer/src/CadViewer.tsx");
  const cadSceneContentsPath = path.resolve(
    import.meta.dirname,
    "../../../packages/cad-viewer/src/CadSceneContents.tsx",
  );
  const cadOverlayPanelsPath = path.resolve(
    import.meta.dirname,
    "../../../packages/cad-viewer/src/CadOverlayPanels.tsx",
  );
  const timelinePath = path.resolve(import.meta.dirname, "../../../packages/cad-viewer/src/AnimationTimeline.tsx");

  it("renders the 3D CAD Viewer pane fullscreen without outer floating-layout padding and passes fitInsets", () => {
    const src = fs.readFileSync(visualizerPanePath, "utf-8");
    const cadSectionStart = src.indexOf("{/* 3D CAD Viewer pane */}");
    assert.ok(cadSectionStart !== -1, "Must locate 3D CAD Viewer pane section");

    const cadSection = src.slice(cadSectionStart);
    assert.ok(cadSection.includes("inset: 0"), "3D CAD Viewer pane must use inset: 0 for fullscreen");
    assert.ok(cadSection.includes("fitInsets={"), "3D CAD Viewer pane must pass fitInsets to CadViewerPanel");
  });

  it("offsets the 3D camera frustum and fits distance to the visible viewport area via fitInsets", () => {
    const cadSrc = fs.readFileSync(cadViewerPath, "utf-8");
    const sceneSrc = fs.readFileSync(cadSceneContentsPath, "utf-8");

    assert.ok(
      cadSrc.includes("fitInsets?: { top: number; right: number; bottom: number; left: number }"),
      "CadViewerProps must define fitInsets",
    );
    assert.ok(
      sceneSrc.includes("camera.setViewOffset("),
      "SceneContents must call camera.setViewOffset to center in visible area",
    );
    assert.ok(sceneSrc.includes("camera.clearViewOffset()"), "SceneContents must clearViewOffset when insets are zero");
    assert.ok(
      sceneSrc.includes("const offsetX = (right - left) / 2;"),
      "SceneContents must compute horizontal view offset from right/left insets",
    );
    assert.ok(
      sceneSrc.includes("const offsetY = (bottom - top) / 2;"),
      "SceneContents must compute vertical view offset from bottom/top insets",
    );
    assert.ok(
      sceneSrc.includes("fitDist"),
      "SceneContents must compute fitDist accounting for visible viewport dimensions",
    );
  });

  it("positions 3D HUDs, GizmoHelper, EmptyState, and AnimationTimeline within the visible area", () => {
    const cadSrc = fs.readFileSync(cadViewerPath, "utf-8");
    const sceneSrc = fs.readFileSync(cadSceneContentsPath, "utf-8");
    const overlaySrc = fs.readFileSync(cadOverlayPanelsPath, "utf-8");
    const timelineSrc = fs.readFileSync(timelinePath, "utf-8");

    assert.ok(overlaySrc.includes("fitInsets?.top"), "3D HUDs must clear top fitInset");
    assert.ok(sceneSrc.includes("fitInsets?.right ?? 0"), "GizmoHelper margin must clear right fitInset");
    assert.ok(
      cadSrc.includes("<CadEmptyState dark={dark} fitInsets={fitInsets} />"),
      "CadEmptyState must receive fitInsets",
    );
    assert.ok(
      cadSrc.includes("<AnimationTimeline") && cadSrc.includes("fitInsets={fitInsets}"),
      "AnimationTimeline must receive fitInsets",
    );
    assert.ok(
      timelineSrc.includes('fitInsets ? `calc(50% + ${(fitInsets.left - fitInsets.right) / 2}px)` : "50%"'),
      "AnimationTimeline must center horizontally within visible area",
    );
  });
});
