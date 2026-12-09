// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  hasRenderable3dContent,
  hasRenderableDiagramContent,
  shouldFallbackEmptyVisualToCode,
  type EmptyVisualFallbackParams,
} from "../src/workbench/util/empty-view-fallback.js";

function makeBaseParams(overrides: Partial<EmptyVisualFallbackParams> = {}): EmptyVisualFallbackParams {
  return {
    isSingleDiagramView: true,
    isSplitView: false,
    showCadView: false,
    showResultsView: false,
    showAnalysisView: false,
    supportsDiagram: true,
    supports3d: false,
    isDiagramLoading: false,
    isCadLoading: false,
    cadLoadingSettledForScope: true,
    diagramData: { nodes: [], edges: [], coordinateSystem: null, diagramBackground: null },
    registryDiagramSvgUrl: null,
    cadComponents: [],
    externalCadComponents: [],
    vtkBuffer: null,
    currentScopeKey: "modelica\0file:///actuator.mo",
    autoFallbackDoneScope: null,
    userExplicitViewScope: null,
    ...overrides,
  };
}

describe("empty-view-fallback", () => {
  describe("hasRenderableDiagramContent", () => {
    it("returns false for null or blank Modelica diagrams", () => {
      assert.equal(hasRenderableDiagramContent(null), false);
      assert.equal(hasRenderableDiagramContent(undefined), false);
      assert.equal(
        hasRenderableDiagramContent({
          nodes: [],
          edges: [],
          coordinateSystem: null,
          diagramBackground: null,
        }),
        false,
      );
    });

    it("returns false when only scaffolding nodes or an empty SVG root are present", () => {
      assert.equal(
        hasRenderableDiagramContent({
          nodes: [{ id: "__diagram_background__" } as never, { id: "__diagram_axes__" } as never],
          edges: [],
          diagramBackground: { tagName: "svg", children: [] } as never,
        }),
        false,
      );
    });

    it("returns true for real nodes, edges, drawable background markup, registry SVG URLs, or custom payloads", () => {
      assert.equal(
        hasRenderableDiagramContent({
          nodes: [{ id: "resistor_1" } as never],
          edges: [],
          diagramBackground: null,
        }),
        true,
      );
      assert.equal(
        hasRenderableDiagramContent({
          nodes: [],
          edges: [{ id: "e1" } as never],
          diagramBackground: null,
        }),
        true,
      );
      assert.equal(
        hasRenderableDiagramContent({
          nodes: [],
          edges: [],
          diagramBackground: { tagName: "svg", children: [{ tagName: "rect" }] } as never,
        }),
        true,
      );
      assert.equal(
        hasRenderableDiagramContent(
          { nodes: [], edges: [], diagramBackground: null },
          "https://example.com/diagram.svg",
        ),
        true,
      );
      assert.equal(
        hasRenderableDiagramContent({
          nodes: [],
          edges: [],
          diagramBackground: null,
          svg: "<svg><circle r='5'/></svg>",
        }),
        true,
      );
      assert.equal(
        hasRenderableDiagramContent({
          nodes: [],
          edges: [],
          diagramBackground: null,
          pcbLayout: { pads: [1] },
        }),
        true,
      );
    });
  });

  describe("hasRenderable3dContent", () => {
    it("distinguishes empty from populated 3D payloads", () => {
      assert.equal(hasRenderable3dContent([], [], null), false);
      assert.equal(hasRenderable3dContent(undefined, undefined, undefined), false);
      assert.equal(hasRenderable3dContent([{ id: "part1" }], [], null), true);
      assert.equal(hasRenderable3dContent([], [{ id: "ext1" }], null), true);
      assert.equal(hasRenderable3dContent([], [], new ArrayBuffer(8)), true);
    });
  });

  describe("shouldFallbackEmptyVisualToCode", () => {
    it("falls back to code for an empty settled single-pane diagram or 3D view", () => {
      assert.equal(shouldFallbackEmptyVisualToCode(makeBaseParams()), "diagram");
      assert.equal(
        shouldFallbackEmptyVisualToCode(
          makeBaseParams({
            showCadView: true,
            supports3d: true,
            cadLoadingSettledForScope: true,
          }),
        ),
        "3d",
      );
    });

    it("does not fall back while loading, in split view, or when content exists", () => {
      assert.equal(shouldFallbackEmptyVisualToCode(makeBaseParams({ isDiagramLoading: true })), null);
      assert.equal(shouldFallbackEmptyVisualToCode(makeBaseParams({ diagramData: null, supportsDiagram: true })), null);
      assert.equal(
        shouldFallbackEmptyVisualToCode(makeBaseParams({ diagramData: { nodes: [], edges: [], isLoading: true } })),
        null,
      );
      assert.equal(
        shouldFallbackEmptyVisualToCode(
          makeBaseParams({
            showCadView: true,
            supports3d: true,
            isCadLoading: true,
          }),
        ),
        null,
      );
      assert.equal(
        shouldFallbackEmptyVisualToCode(
          makeBaseParams({
            showCadView: true,
            supports3d: true,
            cadLoadingSettledForScope: false,
          }),
        ),
        null,
      );
      assert.equal(shouldFallbackEmptyVisualToCode(makeBaseParams({ isSplitView: true })), null);
      assert.equal(shouldFallbackEmptyVisualToCode(makeBaseParams({ isSingleDiagramView: false })), null);
      assert.equal(
        shouldFallbackEmptyVisualToCode(
          makeBaseParams({
            diagramData: { nodes: [{ id: "n1" } as never], edges: [] },
          }),
        ),
        null,
      );
    });

    it("does not re-trigger for the same scope or after an explicit user view selection", () => {
      const scope = "modelica\0file:///actuator.mo";
      assert.equal(shouldFallbackEmptyVisualToCode(makeBaseParams({ autoFallbackDoneScope: scope })), null);
      assert.equal(shouldFallbackEmptyVisualToCode(makeBaseParams({ userExplicitViewScope: scope })), null);
      // Triggers again on a different scope
      assert.equal(
        shouldFallbackEmptyVisualToCode(
          makeBaseParams({
            currentScopeKey: "modelica\0file:///other.mo",
            autoFallbackDoneScope: scope,
            userExplicitViewScope: scope,
          }),
        ),
        "diagram",
      );
    });
  });
});
