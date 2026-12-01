// SPDX-License-Identifier: AGPL-3.0-or-later

export type {
  DSLDiagramConfig,
  DSLEdgeConfig,
  DSLNodeConfig,
  DiagramDaeLike,
  GraphicsAnimationChannel,
  GraphicsCompartmentConfig,
  GraphicsConfig,
  PolyglotDiagramData,
  PolyglotDiagramEdge,
  PolyglotDiagramNode,
  PolyglotDiagramOptions,
  PolyglotEdgeLabel,
  PolyglotProjectionConfig,
  RawDSLEdge,
  RawDSLNode,
  ScopeResolver,
  SymbolEntry,
  SymbolId,
  SymbolIndex,
  X6AttrValue,
  X6Attrs,
  X6Markup,
  X6PortGroup,
  X6PortItem,
  X6Ports,
} from "./polyglot-builder/types.js";

export { buildPolyglotDiagram } from "./polyglot-builder/diagram-builder.js";
export { buildDiagramFromDSL } from "./polyglot-builder/dsl-builder.js";
export { buildPolyglotPortCompatibilityMeta } from "./polyglot-builder/port-meta.js";
export { extractDeclarationFromText, formatMathExpression } from "./polyglot-builder/resolution.js";
