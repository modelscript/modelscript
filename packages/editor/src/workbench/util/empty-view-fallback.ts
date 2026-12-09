// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DiagramData } from "@modelscript/diagram/protocol";

const SCAFFOLD_NODE_IDS = new Set(["__diagram_background__", "__diagram_axes__"]);
const DRAWABLE_SVG_LEAF_TAGS = new Set([
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polygon",
  "polyline",
  "text",
  "image",
  "use",
]);
const CUSTOM_DIAGRAM_FIELDS = [
  "svg",
  "diagramSvg",
  "html",
  "mermaid",
  "customCanvas",
  "circuitSvg",
  "pcbLayout",
] as const;

function hasDrawableBackgroundMarkup(markup: unknown): boolean {
  if (!markup) return false;
  if (typeof markup === "string") return markup.trim().length > 0;
  if (Array.isArray(markup)) return markup.some((item) => hasDrawableBackgroundMarkup(item));
  if (typeof markup === "object") {
    const obj = markup as { tagName?: unknown; children?: unknown };
    if (Array.isArray(obj.children)) {
      return obj.children.some((child) => hasDrawableBackgroundMarkup(child));
    }
    if (typeof obj.tagName === "string") {
      return DRAWABLE_SVG_LEAF_TAGS.has(obj.tagName.toLowerCase());
    }
  }
  return false;
}

function isNonEmptyCustomPayload(value: unknown): boolean {
  if (!value) return false;
  if (typeof value === "string") return value.trim().length > 0;
  if (typeof value === "boolean") return value;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return false;
}

/**
 * Returns true if the diagram payload (or fallback registry SVG URL) contains
 * at least one renderable visual element beyond canvas grid/axes scaffolding.
 */
export function hasRenderableDiagramContent(
  diagramData: (Partial<DiagramData> & Record<string, unknown>) | null | undefined,
  registryDiagramSvgUrl?: string | null,
): boolean {
  if (typeof registryDiagramSvgUrl === "string" && registryDiagramSvgUrl.trim().length > 0) {
    return true;
  }
  if (!diagramData) return false;

  if (
    Array.isArray(diagramData.nodes) &&
    diagramData.nodes.some((node) => Boolean(node?.id) && !SCAFFOLD_NODE_IDS.has(node.id))
  ) {
    return true;
  }
  if (Array.isArray(diagramData.edges) && diagramData.edges.length > 0) {
    return true;
  }
  if (hasDrawableBackgroundMarkup(diagramData.diagramBackground)) {
    return true;
  }
  for (const field of CUSTOM_DIAGRAM_FIELDS) {
    if (isNonEmptyCustomPayload(diagramData[field])) {
      return true;
    }
  }
  return false;
}

/**
 * Returns true if there is any 3D CAD or CAE mesh/VTK payload to display.
 */
export function hasRenderable3dContent(
  cadComponents: readonly unknown[] | null | undefined,
  externalCadComponents: readonly unknown[] | null | undefined,
  vtkBuffer: unknown,
): boolean {
  return Boolean(
    (cadComponents && cadComponents.length > 0) ||
    (externalCadComponents && externalCadComponents.length > 0) ||
    vtkBuffer,
  );
}

export interface EmptyVisualFallbackParams {
  isSingleDiagramView: boolean;
  isSplitView: boolean;
  showCadView: boolean;
  showResultsView: boolean;
  showAnalysisView: boolean;
  supportsDiagram: boolean;
  supports3d: boolean;
  isDiagramLoading: boolean;
  isCadLoading: boolean;
  cadLoadingSettledForScope: boolean;
  diagramData: (Partial<DiagramData> & Record<string, unknown>) | null | undefined;
  registryDiagramSvgUrl?: string | null | undefined;
  cadComponents?: readonly unknown[] | null | undefined;
  externalCadComponents?: readonly unknown[] | null | undefined;
  vtkBuffer?: unknown;
  currentScopeKey: string;
  autoFallbackDoneScope: string | null;
  userExplicitViewScope: string | null;
}

/**
 * Determines whether a settled single-pane Diagram or 3D view has no renderable
 * content and should automatically fall back to Code view for the current scope.
 * Returns `"diagram"`, `"3d"`, or `null`.
 */
export function shouldFallbackEmptyVisualToCode(params: EmptyVisualFallbackParams): "diagram" | "3d" | null {
  if (!params.isSingleDiagramView || params.isSplitView) return null;
  if (params.showResultsView || params.showAnalysisView) return null;
  if (params.autoFallbackDoneScope === params.currentScopeKey) return null;
  if (params.userExplicitViewScope === params.currentScopeKey) return null;

  if (params.showCadView) {
    if (params.isCadLoading) return null;
    if (params.supports3d && !params.cadLoadingSettledForScope) return null;
    return hasRenderable3dContent(params.cadComponents, params.externalCadComponents, params.vtkBuffer) ? null : "3d";
  }

  if (params.isDiagramLoading) return null;
  if (params.supportsDiagram) {
    if (!params.diagramData || params.diagramData.isLoading) return null;
  }
  return hasRenderableDiagramContent(params.diagramData, params.registryDiagramSvgUrl) ? null : "diagram";
}
