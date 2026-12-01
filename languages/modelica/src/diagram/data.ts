// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Server-side diagram data builder for the VS Code webview.
// Mirrors editor's renderDiagram() + x6.ts but produces serializable JSON
// that the webview can feed to an X6 Graph.

export type {
  ComponentPropertyData,
  CoordinateSystem,
  DiagramData,
  DiagramEdge,
  DiagramNode,
  DiagramPort,
  X6Markup,
} from "@modelscript/diagram/protocol";

export { resolveModelicaBitmapUri } from "./data/bitmap-uri.js";
export {
  evalMacroCondition,
  evaluateMacroExpression,
  extractCstModifierValue,
  extractCstNestedModifierValue,
  parseIfThenElse,
} from "./data/cst-macros.js";
export { buildDiagramData } from "./data/diagram-builder.js";
export { MSL_DOMAIN_COLORS, extractModelicaPortSignature, inferModelicaDomainColor } from "./data/ports-and-domains.js";
export { buildComponentProperties } from "./data/properties.js";
export { stripAnnotationsAndComments, stripCommentsAndStrings, stripQuotes } from "./data/shared.js";
export {
  MODELICA_PACKAGE_FALLBACK_INSTANCE,
  clearIconCache,
  getClassIconSvg,
  renderDiagramSvg,
  renderIconX6,
} from "./data/x6-renderer.js";
export { hasGraphicElements, x6MarkupToSvg } from "./data/x6-styling.js";
