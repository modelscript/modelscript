// SPDX-License-Identifier: AGPL-3.0-or-later

import type { InteractiveBinding } from "./interactive.js";
import type { DiagramPortDirection, DiagramPortSignature, DiagramPortVariable } from "./port-compatibility.js";
import { computeStemLines, type PortSide } from "./port-router.js";
import type { CoordinateSystem } from "./protocol.js";
import { computeSolderDots, solderDotToDiagramNode } from "./solder-dots.js";

const POLYGLOT_PRIMITIVE_SIGNAL_TYPES = new Map<string, string>([
  ["real", "Real"],
  ["float", "Real"],
  ["double", "Real"],
  ["integer", "Integer"],
  ["int", "Integer"],
  ["natural", "Integer"],
  ["positive", "Integer"],
  ["boolean", "Boolean"],
  ["bool", "Boolean"],
  ["string", "String"],
  ["bit", "Bit"],
  ["std_logic", "Bit"],
  ["std_ulogic", "Bit"],
  ["logic", "Bit"],
  ["wire", "Bit"],
  ["reg", "Bit"],
  ["std_logic_vector", "BitVector"],
  ["std_ulogic_vector", "BitVector"],
  ["bit_vector", "BitVector"],
  ["unsigned", "BitVector"],
  ["signed", "BitVector"],
]);

function normalizePolyglotDir(raw: string | undefined, flip: boolean): DiagramPortDirection {
  const d = (raw ?? "").trim().toLowerCase();
  let dir: DiagramPortDirection = "inout";
  if (d === "in" || d === "input") dir = "in";
  else if (d === "out" || d === "output") dir = "out";
  if (flip && dir !== "inout") return dir === "in" ? "out" : "in";
  return dir;
}

function parsePolyglotTypeAndDims(rawType: string): { baseType: string; dims?: string[] | undefined } {
  const trimmed = rawType.trim();
  // VHDL range: std_logic_vector(7 downto 0) or (0 to 7)
  const vhdlRange = trimmed.match(/^([A-Za-z_][\w.:]*)\s*\(\s*(\d+)\s+(?:downto|to)\s+(\d+)\s*\)$/i);
  if (vhdlRange?.[1] && vhdlRange[2] && vhdlRange[3]) {
    const width = Math.abs(Number(vhdlRange[2]) - Number(vhdlRange[3])) + 1;
    return { baseType: vhdlRange[1], dims: [String(width)] };
  }
  // Verilog range: logic[15:0] or wire [7:0]
  const verilogRange = trimmed.match(/^([A-Za-z_][\w.:]*)\s*\[\s*(\d+)\s*:\s*(\d+)\s*\]$/);
  if (verilogRange?.[1] && verilogRange[2] && verilogRange[3]) {
    const width = Math.abs(Number(verilogRange[2]) - Number(verilogRange[3])) + 1;
    return { baseType: verilogRange[1], dims: [String(width)] };
  }
  // Standard array dims: Real[3] or Integer[2, 3]
  const arrMatch = trimmed.match(/^([A-Za-z_][\w.:]*)\s*\[\s*([^\]]+)\s*\]$/);
  if (arrMatch?.[1] && arrMatch[2]) {
    const dims = arrMatch[2]
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    return { baseType: arrMatch[1], ...(dims.length > 0 ? { dims } : {}) };
  }
  return { baseType: trimmed };
}

export function buildPolyglotPortCompatibilityMeta<TId extends string | number = string | number>(
  portSym: {
    id: TId;
    name?: string | undefined;
    ruleName: string;
    metadata?: Record<string, unknown> | undefined;
    attributes?: Record<string, unknown> | undefined;
  },
  index: {
    symbols: Map<
      TId,
      {
        id: TId;
        name?: string | undefined;
        ruleName: string;
        metadata?: Record<string, unknown> | undefined;
        attributes?: Record<string, unknown> | undefined;
      }
    >;
    childrenOf: Map<TId | null, TId[]>;
    byName?: Map<string, TId[]> | undefined;
  },
  isConjugated: boolean,
  directionStr?: string,
): { connectorType?: string | undefined; portSignature?: DiagramPortSignature | undefined } {
  const meta = portSym.metadata ?? {};
  const attrs = portSym.attributes ?? {};
  const rawFromMeta =
    (typeof meta["typeSpecifier"] === "string" && meta["typeSpecifier"]) ||
    (typeof meta["type_specifier"] === "string" && meta["type_specifier"]) ||
    (typeof meta["type"] === "string" && meta["type"]) ||
    (typeof attrs["typeSpecifier"] === "string" && attrs["typeSpecifier"]) ||
    (typeof attrs["type"] === "string" && attrs["type"]) ||
    undefined;

  let rawType = rawFromMeta;
  if (!rawType) {
    const kids = index.childrenOf.get(portSym.id) ?? [];
    for (const kidId of kids) {
      const kid = index.symbols.get(kidId);
      if (
        kid?.name &&
        (kid.ruleName === "ConjugatedPortTyping" ||
          kid.ruleName === "OwnedFeatureTyping" ||
          kid.ruleName === "FeatureTyping" ||
          kid.ruleName === "type_specifier")
      ) {
        rawType = kid.name;
        break;
      }
    }
  }

  const connectorType = rawType ? rawType.trim().replace(/^~\s*/, "") : undefined;
  if (!connectorType) {
    return {};
  }

  const { baseType, dims } = parsePolyglotTypeAndDims(connectorType);
  const leafLower = (baseType.split(/[.:/]+/).pop() ?? baseType).toLowerCase();
  const rawPrimType = POLYGLOT_PRIMITIVE_SIGNAL_TYPES.get(leafLower);
  const primType = dims && rawPrimType === "Bit" ? "BitVector" : rawPrimType;
  if (primType) {
    const dir = normalizePolyglotDir(directionStr, isConjugated);
    return {
      connectorType,
      portSignature: {
        ...(dims ? { dims } : {}),
        variables: [
          {
            name: "value",
            type: primType,
            flowKind: "signal",
            direction: dir,
            ...(dims ? { dims } : {}),
          },
        ],
      },
    };
  }

  // Try resolving a structured port definition (e.g. SysML v2 `port def`, Atopile `interface`)
  const leafName = baseType.split(/[.:/]+/).pop() ?? baseType;
  const candidateIds = index.byName?.get(leafName) ?? [];
  for (const candId of candidateIds) {
    const defSym = index.symbols.get(candId);
    if (!defSym || defSym.id === portSym.id) continue;
    const defRule = defSym.ruleName.toLowerCase();
    if (!defRule.includes("port") && !defRule.includes("interface") && !defRule.includes("connector")) continue;
    const memberIds = index.childrenOf.get(defSym.id) ?? [];
    const variables: DiagramPortVariable[] = [];
    for (const mid of memberIds) {
      const mSym = index.symbols.get(mid);
      if (!mSym?.name) continue;
      const mMeta = mSym.metadata ?? {};
      const mAttrs = mSym.attributes ?? {};
      const mDirRaw = String(
        mMeta["direction"] ?? mMeta["causality"] ?? mAttrs["direction"] ?? mAttrs["causality"] ?? "",
      );
      const mTypeRaw =
        (typeof mMeta["typeSpecifier"] === "string" && mMeta["typeSpecifier"]) ||
        (typeof mMeta["type"] === "string" && mMeta["type"]) ||
        (typeof mAttrs["type"] === "string" && mAttrs["type"]) ||
        "Real";
      const parsedMember = parsePolyglotTypeAndDims(mTypeRaw);
      const mLeaf = (parsedMember.baseType.split(/[.:/]+/).pop() ?? parsedMember.baseType).toLowerCase();
      const mPrim = POLYGLOT_PRIMITIVE_SIGNAL_TYPES.get(mLeaf) ?? parsedMember.baseType;
      const mFlowRaw = String(mMeta["flowPrefix"] ?? mAttrs["flowPrefix"] ?? "").toLowerCase();
      const flowKind =
        mFlowRaw === "flow" ? "flow" : mFlowRaw === "stream" ? "stream" : mDirRaw ? "signal" : "potential";
      variables.push({
        name: mSym.name,
        type: mPrim,
        flowKind,
        direction: normalizePolyglotDir(mDirRaw, isConjugated),
        ...(parsedMember.dims ? { dims: parsedMember.dims } : {}),
      });
    }
    if (variables.length > 0) {
      return {
        connectorType,
        portSignature: {
          ...(dims ? { dims } : {}),
          variables,
        },
      };
    }
  }

  return { connectorType };
}

/** X6 SVG Markup element — defines the DOM structure of a node/port. */
export interface X6Markup {
  tagName: string;
  selector?: string | undefined;
  groupSelector?: string | undefined;
  attrs?: Record<string, string | number> | undefined;
  style?: Record<string, string | number> | undefined;
  className?: string | undefined;
  textContent?: string | undefined;
  children?: X6Markup[] | undefined;
}

export type X6AttrValue = string | number | boolean | Record<string, unknown> | undefined;

/**
 * X6 attribute styles keyed by selector.
 * Values may contain template placeholders like "{{name}}" that are resolved
 * at render time from symbol entry properties.
 */
export type X6Attrs = Record<string, Record<string, X6AttrValue>>;

/** X6 port group definition — appearance template for a group of ports. */
export interface X6PortGroup {
  position?: string | { name: string; args?: Record<string, unknown> | undefined } | undefined;
  markup?: X6Markup | X6Markup[] | undefined;
  attrs?: X6Attrs | undefined;
  zIndex?: number | "auto" | undefined;
  label?:
    | {
        markup?: X6Markup | X6Markup[] | undefined;
        position?: { name: string; args?: Record<string, unknown> | undefined } | undefined;
      }
    | undefined;
}

/** X6 port item — a single port instance. */
export interface X6PortItem {
  id?: string | undefined;
  group?: string | undefined;
  direction?: string | undefined;
  isConjugated?: boolean | undefined;
  connectorType?: string | undefined;
  portSignature?: DiagramPortSignature | undefined;
  args?: { x?: number | undefined; y?: number | undefined; [key: string]: unknown } | undefined;
  markup?: X6Markup | X6Markup[] | undefined;
  attrs?: X6Attrs | undefined;
  zIndex?: number | "auto" | undefined;
  label?:
    | {
        position?: { name: string; args?: Record<string, unknown> | undefined } | undefined;
        attrs?: X6Attrs | undefined;
      }
    | undefined;
  [key: string]: unknown;
}

/** X6 port configuration — groups define templates, items define instances. */
export interface X6Ports {
  groups?: Record<string, X6PortGroup> | undefined;
  items?: X6PortItem[] | undefined;
}

export interface GraphicsAnimationChannel {
  attribute?: string | undefined;
  signal?: string | undefined;
  transform?: string | undefined;
}

export interface GraphicsCompartmentConfig {
  header: string;
  query?: string | undefined;
}

export interface PolyglotEdgeLabel {
  attrs?: X6Attrs | undefined;
  position?: number | { distance?: number | undefined; offset?: number | undefined } | undefined;
  [key: string]: unknown;
}

/** Full GraphicsConfig — node, edge, and port configuration for X6 rendering. */
export interface GraphicsConfig {
  /** The graphic role this node plays in diagram rendering. */
  role: "node" | "edge" | "group" | "port-owner" | "compartment" | "port";
  fillPattern?: string | undefined;
  icon?: string | undefined;
  animation?: { channels?: GraphicsAnimationChannel[] | undefined } | undefined;
  compartments?: GraphicsCompartmentConfig[] | undefined;

  /** Node/Group visual configuration (X6 addNode format). */
  node?:
    | {
        /** X6 shape name (default: "rect"). */
        shape?: string | undefined;
        /** SVG markup elements defining the DOM structure. */
        markup?: X6Markup[] | undefined;
        /** Attribute styles keyed by selector (body, label, icon, etc). */
        attrs?: X6Attrs | undefined;
        /** Default node size. */
        size?: { width: number; height: number } | undefined;
        /** Port group templates and optional static items. */
        ports?: X6Ports | undefined;
        /**
         * Query name to call for dynamic port items at render time.
         * The renderer calls `db.query(portQuery, symbolId)` to get port entries.
         */
        portQuery?: string | undefined;
        icon?: string | undefined;
        animation?: { channels?: GraphicsAnimationChannel[] | undefined } | undefined;
        compartments?: GraphicsCompartmentConfig[] | undefined;
      }
    | undefined;

  /** Edge visual configuration (X6 addEdge format). */
  edge?:
    | {
        /** X6 edge shape name (default: "edge"). */
        shape?: string | undefined;
        /** Field path pointing to the source node symbol. */
        source?: SelfAccessor | string | undefined;
        /** Field path pointing to the target node symbol. */
        target?: SelfAccessor | string | undefined;
        /** Field path to resolve source port name. */
        sourcePort?: SelfAccessor | string | undefined;
        /** Field path to resolve target port name. */
        targetPort?: SelfAccessor | string | undefined;
        /** Edge attrs (line styles, markers). */
        attrs?: X6Attrs | undefined;
        /** Edge labels (stereotype text, etc). */
        labels?: PolyglotEdgeLabel[] | undefined;
        /** Router config (e.g. "manhattan", "orth"). */
        router?: string | { name: string; args?: Record<string, unknown> | undefined } | undefined;
        /** Connector config (e.g. "rounded", "smooth"). */
        connector?: string | { name: string; args?: Record<string, unknown> | undefined } | undefined;
        animation?: { channels?: GraphicsAnimationChannel[] | undefined } | undefined;
      }
    | undefined;
}

//
// Language-agnostic diagram builder for polyglot languages.
// Reads SymbolIndex + GraphicsConfig and produces X6‑compatible JSON
// that the webview can feed directly to Graph.fromJSON().

type SelfAccessor = unknown;

// Minimal types for symbol index entries
export type SymbolId = string;
export interface SymbolEntry {
  id: SymbolId;
  ruleName: string;
  name?: string | undefined;
  parentId: SymbolId | null;
  metadata: Record<string, unknown>;
  attributes?: Record<string, unknown> | undefined;
  resourceId?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  language?: string | undefined;
}
export interface SymbolIndex {
  symbols: Map<SymbolId, SymbolEntry>;
  childrenOf: Map<SymbolId, SymbolId[]>;
}
export interface ScopeResolver {
  resolve(entry: SymbolEntry): SymbolEntry[];
  isDeclaration(entry: SymbolEntry): boolean;
}

// ── Public Types ──

export interface PolyglotDiagramNode {
  id: string;
  x: number;
  y: number;
  width: number;
  height: number;
  angle: number;
  opacity: number;
  zIndex: number;
  /** X6 markup — can be an array (selector-based) or a single SVG tree. */
  markup: X6Markup[] | X6Markup;
  /** X6 attrs keyed by selector. */
  attrs?: X6Attrs | undefined;
  /** Ports configuration. */
  ports?: (X6Ports & { items?: X6PortItem[] | undefined }) | undefined;
  /** Shape name for X6 (e.g. "rect"). */
  shape?: string | undefined;
  /** Parent node ID for X6 group embedding. */
  parent?: string | undefined;
  /** Child node IDs for X6 group embedding (bidirectional with parent). */
  children?: string[] | undefined;
  /** Properties for the side panel. */
  properties?:
    | {
        name?: string | undefined;
        className: string;
        description: string;
        parameters: { name: string; value: string }[];
        /** Source byte range for reveal-on-click. */
        sourceRange?: { startOffset: number; endOffset: number } | undefined;
        /** Grammar rule name, used for cross-diagram navigation. */
        ruleName?: string | undefined;
        /** Embedded bitmap or SVG icon */
        icon?: string | undefined;
      }
    | undefined;
  /** Compartments for BDD blocks / structural definitions. */
  compartments?: { header: string; entries: string[] }[] | undefined;
  /** Whether this node should be auto-laid-out by Dagre. */
  autoLayout: boolean;
  /** Reactive simulation telemetry animation channels */
  animations?: { property: string; variableName: string; transform?: string | undefined }[] | undefined;
  /** Interactive bidirectional bindings (momentary, toggle, slider, numeric) */
  interactive?: InteractiveBinding[] | undefined;
  /** Arbitrary domain and visualization data (multiplicity, sections, etc.) */
  data?: Record<string, unknown> | undefined;
}

export interface PolyglotDiagramEdge {
  id: string;
  shape: string;
  zIndex: number;
  source: string | { cell: string; port?: string | undefined };
  target: string | { cell: string; port?: string | undefined };
  vertices?: { x: number; y: number }[] | undefined;
  router?: string | { name: string; args?: Record<string, unknown> | undefined } | undefined;
  connector?: string | { name: string; args?: Record<string, unknown> | undefined } | undefined;
  attrs: X6Attrs;
  labels?: PolyglotEdgeLabel[] | undefined;
  /** Reactive simulation telemetry animation channels */
  animations?: { property: string; variableName: string; transform?: string | undefined }[] | undefined;
}

export interface PolyglotDiagramData {
  nodes: PolyglotDiagramNode[];
  edges: PolyglotDiagramEdge[];
  coordinateSystem?: CoordinateSystem | null | undefined;
  diagramBackground?: unknown;
  /** Optional: the type of diagram, used by the renderer to select layout algorithms */
  diagramType?: string | undefined;
  /** Layout strategy (dagre, sequence, manual, grid, etc.) */
  layout?: string | undefined;
  /** Available views / projections discovered dynamically or configured statically */
  availableViews?: { id: string; label: string; description?: string | undefined }[] | undefined;
}

export interface PolyglotProjectionConfig {
  label?: string | undefined;
  description?: string | undefined;
  includeRules?: string[] | undefined;
  excludeRules?: string[] | undefined;
  groupRules?: string[] | undefined;
  standaloneRules?: string[] | undefined;
  stateBubbleRules?: string[] | undefined;
  controlNodeRules?: string[] | undefined;
  synthesizePseudoStates?: boolean | undefined;
  defaultLayout?: string | undefined;
  filter?: ((sym: SymbolEntry, index?: SymbolIndex) => boolean) | undefined;
  [key: string]: unknown;
}

/**
 * Lightweight structural interface for linear-memory DAE or solver variable causality lookup.
 */
export interface DiagramDaeLike {
  getVarIndex?(name: string): number;
  getVarCausality?(varIndex: number): number; // 0 = Local, 1 = Input, 2 = Output
  getVarType?(varIndex: number): number;
}

export interface PolyglotDiagramOptions {
  customProjections?: Record<string, PolyglotProjectionConfig> | undefined;
  structuralKinds?: Set<string> | string[] | undefined;
  standaloneKinds?: Set<string> | string[] | undefined;
  usageKinds?: Set<string> | string[] | undefined;
  definitionKinds?: Set<string> | string[] | undefined;
  portKinds?: Set<string> | string[] | undefined;
  reactiveDynamics?: boolean | undefined;
  typingRules?: Set<string> | string[] | undefined;
  subclassificationRules?: Set<string> | string[] | undefined;
  subsettingRules?: Set<string> | string[] | undefined;
  redefinitionRules?: Set<string> | string[] | undefined;
  inModelDiscovery?:
    | {
        rule?: string | undefined;
        nameField?: string | undefined;
        exposeField?: string | undefined;
      }
    | undefined;
  solderDots?: boolean | undefined;
  stemLines?: boolean | undefined;
  dae?: DiagramDaeLike | undefined;
}

/**
 * Enriches a diagram node with procedural 3D gradients, bitmap/raster icons,
 * and reactive DynamicSelect animation channels.
 */
function enrichNodePresentation(node: PolyglotDiagramNode, config: GraphicsConfig, sym: SymbolEntry): void {
  const nodeConfig = config.node;
  if (!nodeConfig) return;

  // 1. Procedural 3D Gradients
  const body = node.attrs?.["body"];
  if (body) {
    const pattern = body["fillPattern"] || config.fillPattern || nodeConfig.attrs?.["body"]?.["fillPattern"];
    if (pattern === "cylinder-horizontal" || pattern === "HorizontalCylinder") {
      body["fill"] = "url(#grad-cylinder-horizontal)";
    } else if (pattern === "cylinder-vertical" || pattern === "VerticalCylinder") {
      body["fill"] = "url(#grad-cylinder-vertical)";
    } else if (pattern === "sphere" || pattern === "Sphere") {
      body["fill"] = "url(#grad-sphere)";
    }
  }

  // 2. Icon / Bitmap Raster Asset Embedding
  const rawAttrsIcon = nodeConfig.attrs?.["icon"] as string | Record<string, X6AttrValue> | undefined;
  const iconFromAttrs =
    typeof rawAttrsIcon === "string" && rawAttrsIcon.trim().length > 0
      ? rawAttrsIcon.trim()
      : typeof rawAttrsIcon === "object" && rawAttrsIcon !== null
        ? typeof rawAttrsIcon["href"] === "string" && rawAttrsIcon["href"].trim().length > 0
          ? rawAttrsIcon["href"].trim()
          : typeof rawAttrsIcon["xlink:href"] === "string" && rawAttrsIcon["xlink:href"].trim().length > 0
            ? rawAttrsIcon["xlink:href"].trim()
            : undefined
        : undefined;

  const rawMetadataImage = sym.metadata?.["imageSource"];
  const imageSource =
    typeof rawMetadataImage === "string" && rawMetadataImage.trim().length > 0 ? rawMetadataImage.trim() : undefined;

  const rawMetadataIcon = sym.metadata?.["icon"];
  const metadataIcon =
    typeof rawMetadataIcon === "string" && rawMetadataIcon.trim().length > 0 ? rawMetadataIcon.trim() : undefined;

  const rawConfigIcon = config.icon;
  const configIcon =
    typeof rawConfigIcon === "string" && rawConfigIcon.trim().length > 0 ? rawConfigIcon.trim() : undefined;

  const rawNodeConfigIcon = nodeConfig.icon;
  const nodeConfigIcon =
    typeof rawNodeConfigIcon === "string" && rawNodeConfigIcon.trim().length > 0 ? rawNodeConfigIcon.trim() : undefined;

  const iconSrc = iconFromAttrs || imageSource || metadataIcon || configIcon || nodeConfigIcon;

  if (iconSrc) {
    if (!Array.isArray(node.markup)) {
      node.markup = node.markup ? [node.markup] : [];
    }
    if (!node.markup.some((m: X6Markup) => m.selector === "icon" || m.tagName === "image")) {
      node.markup.push({ tagName: "image", selector: "icon" });
    }
    if (!node.attrs) node.attrs = {};
    const existingIconAttrs = typeof rawAttrsIcon === "object" && rawAttrsIcon !== null ? rawAttrsIcon : {};
    node.attrs["icon"] = {
      refWidth: "24",
      refHeight: "24",
      refX: 8,
      refY: 8,
      preserveAspectRatio: "xMidYMid meet",
      ...existingIconAttrs,
      "xlink:href": iconSrc,
      href: iconSrc,
    };
    if (node.properties) {
      node.properties.icon = iconSrc;
    }
    if (node.data) {
      node.data["icon"] = iconSrc;
    }
  } else {
    // Clean up any empty or unconfigured icon markup/attrs to avoid browser image placeholder artifacts
    if (Array.isArray(node.markup)) {
      node.markup = node.markup.filter((m: X6Markup) => m.selector !== "icon" && m.tagName !== "image");
    }
    if (node.attrs && node.attrs["icon"]) {
      delete node.attrs["icon"];
    }
    if (node.properties && "icon" in node.properties) {
      delete node.properties.icon;
    }
    if (node.data && "icon" in node.data) {
      delete node.data["icon"];
    }
  }

  // 3. Reactive Dynamics & DynamicSelect Animation Channels
  const animBindings: { property: string; variableName: string; transform?: string | undefined }[] = [];
  const animCfg = nodeConfig.animation || config.animation;
  if (animCfg?.channels && Array.isArray(animCfg.channels)) {
    for (const ch of animCfg.channels) {
      if (ch.attribute && ch.signal) {
        animBindings.push({
          property: ch.attribute,
          variableName: ch.signal,
          transform: typeof ch.transform === "string" ? ch.transform : undefined,
        });
      }
    }
  }

  const dynBindings = sym.metadata?.["dynamicBindings"];
  if (Array.isArray(dynBindings)) {
    for (const b of dynBindings as { property?: string; variableName?: string; dynamicExpr?: string }[]) {
      if (b.property && b.variableName) {
        animBindings.push({
          property: b.property,
          variableName: b.variableName,
          transform: typeof b.dynamicExpr === "string" ? b.dynamicExpr : undefined,
        });
      }
    }
  }

  const metaAnims = sym.metadata?.["animations"];
  if (Array.isArray(metaAnims)) {
    for (const a of metaAnims as { property: string; variableName: string; transform?: string | undefined }[]) {
      animBindings.push(a);
    }
  }

  for (const [key, val] of Object.entries(sym.metadata || {})) {
    if (typeof val === "string" && val.includes("DynamicSelect")) {
      const dsMatch = val.match(/DynamicSelect\s*\(\s*([^,]+)\s*,\s*([^)]+)\s*\)/);
      if (dsMatch) {
        animBindings.push({
          property: key,
          variableName: dsMatch[2]!.trim(),
          transform: dsMatch[2]!.trim(),
        });
      }
    }
  }

  if (animBindings.length > 0) {
    node.animations = animBindings;
  }

  const metaInteractive = sym.metadata?.["interactive"];
  if (Array.isArray(metaInteractive)) {
    node.interactive = metaInteractive as InteractiveBinding[];
  }
}

// ── Builder ──

/**
 * Formats mathematical expressions with clean typographic symbols
 * for equations in constraints, calculations, and parametric blocks.
 */
export function formatMathExpression(expr: string): string {
  return expr
    .replace(/\bder\s*\(\s*([a-zA-Z0-9_]+)\s*\)/g, "d/dt($1)")
    .replace(/\s*==\s*/g, " = ")
    .replace(/\s*>=\s*/g, " ≥ ")
    .replace(/\s*<=\s*/g, " ≤ ")
    .replace(/\s*!=\s*/g, " ≠ ")
    .replace(/(\b[a-zA-Z0-9_]+|\))\s*\*\s*([a-zA-Z0-9_]+|\()/g, "$1 · $2")
    .replace(/\^2\b/g, "²")
    .replace(/\^3\b/g, "³")
    .replace(/\b(tau|omega|theta|alpha|beta|gamma|delta|lambda|pi|rho|sigma|phi)\b/gi, (match) => {
      const g: Record<string, string> = {
        tau: "τ",
        omega: "ω",
        theta: "θ",
        alpha: "α",
        beta: "β",
        gamma: "γ",
        delta: "δ",
        lambda: "λ",
        pi: "π",
        rho: "ρ",
        sigma: "σ",
        phi: "φ",
      };
      return g[match.toLowerCase()] ?? match;
    });
}

/**
 * Builds an X6-compatible diagram from a SymbolIndex and a GraphicsConfig lookup.
 *
 * @param index        The unified symbol index (from UnifiedWorkspace.getIndex()).
 * @param gfxConfig    Maps symbol kind → GraphicsConfig (from generated graphics_config.ts).
 * @param resourceId   Optional resource URI to limit scope to symbols from one document.
 * @param resolver     Optional ScopeResolver for resolving edge source/target via the scope graph.
 * @param diagramType  Optional projection/diagram type name (default: "All").
 * @param customProjectionsOrOptions Optional map of custom DSL projection configs or PolyglotDiagramOptions.
 */
export function buildPolyglotDiagram(
  index: SymbolIndex,
  gfxConfig: Record<string, GraphicsConfig>,
  resourceId?: string,
  resolver?: ScopeResolver,
  diagramType = "All",
  customProjectionsOrOptions?: Record<string, PolyglotProjectionConfig> | PolyglotDiagramOptions,
): PolyglotDiagramData {
  const opts: PolyglotDiagramOptions =
    customProjectionsOrOptions && "customProjections" in customProjectionsOrOptions
      ? (customProjectionsOrOptions as PolyglotDiagramOptions)
      : { customProjections: customProjectionsOrOptions as Record<string, PolyglotProjectionConfig> | undefined };

  const projectionsMap: Record<string, PolyglotProjectionConfig> = { ...opts.customProjections };

  // In-Model Projection Discovery: scan for view def / view models
  if (opts.inModelDiscovery) {
    const viewRule = opts.inModelDiscovery.rule ?? "ViewDefinition";
    for (const sym of index.symbols.values()) {
      if (sym.ruleName === viewRule && sym.name) {
        if (!projectionsMap[sym.name]) {
          const childIds = index.childrenOf.get(sym.id) ?? [];
          const exposedNames = new Set<string>();
          for (const cid of childIds) {
            const csym = index.symbols.get(cid);
            if (csym && csym.name) exposedNames.add(csym.name);
          }
          projectionsMap[sym.name] = {
            label: sym.name,
            description: `In-model view: ${sym.name}`,
            filter: (s: SymbolEntry) =>
              exposedNames.size === 0 ||
              (s.name !== undefined && exposedNames.has(s.name)) ||
              s.id === sym.id ||
              s.parentId === sym.id,
          };
        }
      }
    }
  }

  const DEFAULT_SYSML_PROJECTIONS: Record<string, PolyglotProjectionConfig> = {
    BDD: {
      label: "Block Definition Diagram",
      excludeRules: [
        "ConnectionUsage",
        "FlowUsage",
        "BindingConnectorAsUsage",
        "StateDefinition",
        "StateUsage",
        "ExhibitStateUsage",
        "TransitionUsage",
      ],
      filter: (sym: SymbolEntry, idx?: SymbolIndex) => {
        if (sym.ruleName?.startsWith("State") || sym.ruleName?.startsWith("Transition")) {
          return false;
        }
        if (sym.ruleName === "PartUsage" || sym.ruleName === "PortUsage") {
          if (sym.parentId === null || sym.parentId === undefined) return true;
          const parent = idx?.symbols?.get(sym.parentId);
          return !parent || parent.ruleName === "Package" || parent.ruleName === "LibraryPackage";
        }
        return true;
      },
    },
    IBD: {
      label: "Internal Block Diagram",
      excludeRules: [
        "Package",
        "LibraryPackage",
        "AttributeDefinition",
        "PortDefinition",
        "ItemDefinition",
        "RequirementDefinition",
        "ConstraintDefinition",
        "CalculationDefinition",
        "InterfaceDefinition",
        "AllocationDefinition",
        "FlowDefinition",
        "EnumerationDefinition",
        "ViewDefinition",
        "ViewpointDefinition",
        "StateDefinition",
        "StateUsage",
        "ExhibitStateUsage",
        "TransitionUsage",
      ],
      groupRules: ["PartDefinition"],
      filter: (sym: SymbolEntry) => !sym.ruleName?.startsWith("State") && !sym.ruleName?.startsWith("Transition"),
    },
    StateMachine: {
      label: "State Machine Diagram",
      includeRules: ["StateDefinition", "StateUsage", "ExhibitStateUsage", "TransitionUsage", "ActionUsage", "Package"],
      groupRules: ["StateDefinition", "StateUsage", "ExhibitStateUsage"],
      standaloneRules: ["StateDefinition", "StateUsage", "ExhibitStateUsage"],
      stateBubbleRules: ["StateDefinition", "StateUsage", "ExhibitStateUsage"],
      synthesizePseudoStates: true,
    },
    Activity: {
      label: "Activity Diagram",
      includeRules: [
        "ActionDefinition",
        "ActionUsage",
        "PerformActionUsage",
        "ForkNode",
        "JoinNode",
        "DecisionNode",
        "MergeNode",
        "AcceptActionNode",
        "SendActionNode",
        "AssignActionNode",
        "IfActionUsage",
        "WhileLoopActionUsage",
        "ForLoopActionUsage",
        "FlowUsage",
        "SuccessionAsUsage",
        "SuccessionFlowUsage",
        "Package",
      ],
      groupRules: ["ActorUsage", "SubjectUsage", "PartUsage", "PartDefinition"],
      controlNodeRules: ["ForkNode", "JoinNode", "DecisionNode", "MergeNode"],
    },
    UseCase: {
      label: "Use Case Diagram",
      includeRules: [
        "UseCaseDefinition",
        "UseCaseUsage",
        "IncludeUseCaseUsage",
        "ActorUsage",
        "ActorDefinition",
        "SubjectUsage",
        "Package",
      ],
    },
    Requirement: {
      label: "Requirement Diagram",
      includeRules: [
        "RequirementDefinition",
        "RequirementUsage",
        "SatisfyRequirementUsage",
        "RequirementVerificationUsage",
        "VerifyRequirementUsage",
        "VerificationCaseDefinition",
        "VerificationCaseUsage",
        "PartDefinition",
        "PartUsage",
        "ConcernDefinition",
        "ConcernUsage",
        "ConstraintDefinition",
        "ConstraintUsage",
        "Package",
      ],
    },
    Parametric: {
      label: "Parametric Diagram",
      includeRules: [
        "ConstraintDefinition",
        "ConstraintUsage",
        "CalculationDefinition",
        "CalculationUsage",
        "AttributeUsage",
        "BindingConnectorAsUsage",
        "Package",
      ],
    },
    Package: {
      label: "Package Diagram",
      filter: (sym: SymbolEntry) =>
        sym.ruleName === "Package" ||
        sym.ruleName === "LibraryPackage" ||
        (typeof sym.ruleName === "string" && sym.ruleName.endsWith("Definition")),
    },
    Sequence: {
      label: "Sequence Diagram",
      includeRules: [
        "PartDefinition",
        "PartUsage",
        "ActionDefinition",
        "ActionUsage",
        "FlowUsage",
        "SuccessionFlowUsage",
        "SuccessionAsUsage",
        "SendActionNode",
        "AcceptActionNode",
        "Package",
      ],
      defaultLayout: "sequence",
    },
  };

  const nodes: PolyglotDiagramNode[] = [];
  const edges: PolyglotDiagramEdge[] = [];
  const normalizedDiagramType =
    Object.keys(projectionsMap).find((k) => k.toLowerCase() === diagramType.toLowerCase()) ??
    Object.keys(DEFAULT_SYSML_PROJECTIONS).find((k) => k.toLowerCase() === diagramType.toLowerCase()) ??
    diagramType;
  const activeProjection = projectionsMap[normalizedDiagramType] ?? DEFAULT_SYSML_PROJECTIONS[normalizedDiagramType];

  // In IBD view, check if there are composite PartDefinitions containing PartUsage children
  const hasCompositePartDefs =
    normalizedDiagramType.toUpperCase() === "IBD" &&
    Array.from(index.symbols.values()).some((s) => {
      if (s.ruleName !== "PartDefinition") return false;
      const childIds = index.childrenOf.get(s.id) ?? [];
      return childIds.some((cid) => index.symbols.get(cid)?.ruleName === "PartUsage");
    });

  // Collect all symbols, optionally filtered to one document
  const allSymbols: SymbolEntry[] = [];
  for (const sym of index.symbols.values()) {
    if (resourceId && sym.resourceId && sym.resourceId !== resourceId) continue;

    // In IBD view with composite parts, exclude leaf PartDefinitions that have no PartUsages
    if (hasCompositePartDefs && sym.ruleName === "PartDefinition") {
      const childIds = index.childrenOf.get(sym.id) ?? [];
      const hasPartUsages = childIds.some((cid) => index.symbols.get(cid)?.ruleName === "PartUsage");
      if (!hasPartUsages) continue;
    }

    // DSL-Declared Projection Filtering
    if (activeProjection) {
      if (activeProjection.includeRules && !activeProjection.includeRules.includes(sym.ruleName)) continue;
      if (activeProjection.excludeRules && activeProjection.excludeRules.includes(sym.ruleName)) continue;
      if (typeof activeProjection.filter === "function" && !activeProjection.filter(sym, index)) continue;
    }

    allSymbols.push(sym);
  }

  // Map from symbolId → generated node id (for edge resolution)
  const symbolIdToNodeId = new Map<SymbolId, string>();

  const typingRules = opts.typingRules ? new Set(opts.typingRules) : new Set(["OwnedFeatureTyping", "FeatureTyping"]);
  const USAGE_KINDS = opts.usageKinds
    ? new Set(opts.usageKinds)
    : new Set([
        "PartUsage",
        "ItemUsage",
        "PortUsage",
        "ActionUsage",
        "StateUsage",
        "ConstraintUsage",
        "RequirementUsage",
        "CalculationUsage",
        "AttributeUsage",
        "ConnectionUsage",
        "OccurrenceUsage",
        "ReferenceUsage",
      ]);
  const DEFINITION_KINDS = opts.definitionKinds
    ? new Set(opts.definitionKinds)
    : new Set([
        "PartDefinition",
        "ItemDefinition",
        "PortDefinition",
        "ActionDefinition",
        "StateDefinition",
        "ConstraintDefinition",
        "RequirementDefinition",
        "CalculationDefinition",
        "AttributeDefinition",
        "ConnectionDefinition",
        "OccurrenceDefinition",
        "InterfaceDefinition",
        "AllocationDefinition",
        "FlowDefinition",
        "UseCaseDefinition",
        "AnalysisCaseDefinition",
        "VerificationCaseDefinition",
        "ViewDefinition",
        "ViewpointDefinition",
      ]);

  // ── Structural parent kinds whose children get absorbed as compartment text ──
  const STRUCTURAL_KINDS = opts.structuralKinds
    ? new Set(opts.structuralKinds)
    : new Set([
        "PartUsage",
        "PartDefinition",
        "ActionDefinition",
        "ActionUsage",
        "ItemDefinition",
        "ItemUsage",
        "RequirementDefinition",
        "RequirementUsage",
        "ConstraintDefinition",
        "ConstraintUsage",
        "CalculationDefinition",
        "CalculationUsage",
        "VerificationCaseDefinition",
        "VerificationCaseUsage",
        "StateDefinition",
        "StateUsage",
        "UseCaseDefinition",
        "UseCaseUsage",
        "CaseDefinition",
        "CaseUsage",
        "AnalysisCaseDefinition",
        "AnalysisCaseUsage",
        "ConcernDefinition",
        "ConcernUsage",
        "PortDefinition",
        "PortUsage",
        "ActorDefinition",
        "ActorUsage",
        "InterfaceDefinition",
        "FlowDefinition",
        "AllocationDefinition",
        "OccurrenceDefinition",
        "OccurrenceUsage",
        "ViewDefinition",
        "ViewUsage",
        "ViewpointDefinition",
        "ViewpointUsage",
        "RenderingDefinition",
        "RenderingUsage",
        "EnumerationDefinition",
      ]);

  // Pre-pass: collect ALL children of structural parents as compartment entries.
  // Every child of a structural parent is fully absorbed as text — no child gets
  // its own standalone diagram node. This produces clean BDD-style blocks.
  const compartmentsByParent = new Map<SymbolId, SymbolEntry[]>();
  const fullyAbsorbed = new Set<SymbolId>(); // symbols that should NOT get own nodes

  // Track which symbol kinds are container groups (e.g. Package, LibraryPackage)
  const groupKinds = new Set<string>();
  for (const [kind, cfg] of Object.entries(gfxConfig)) {
    if (cfg.role === "group") groupKinds.add(kind);
  }

  // Projection-driven group rules
  if (activeProjection?.groupRules) {
    for (const r of activeProjection.groupRules) groupKinds.add(r);
  }

  // Kinds that should NOT be absorbed into compartment text — they get their own
  // diagram nodes (PartUsage/PartDefinition) or become X6 ports (PortUsage).
  const STANDALONE_CHILD_KINDS = opts.standaloneKinds
    ? new Set(opts.standaloneKinds)
    : new Set(["PartUsage", "PartDefinition", "PortUsage", "PortDefinition", "ActorUsage", "StakeholderUsage"]);

  // Projection-driven standalone child rules
  if (activeProjection?.standaloneRules) {
    for (const r of activeProjection.standaloneRules) STANDALONE_CHILD_KINDS.add(r);
  }

  // Projection-driven state bubble and control node rules
  const STATE_BUBBLE_KINDS = new Set<string>(activeProjection?.stateBubbleRules ?? []);
  const CONTROL_NODE_KINDS = new Set<string>(activeProjection?.controlNodeRules ?? []);

  // Generalized port kinds: DSL portRules, config role: "port", or fallback
  const PORT_KINDS = opts.portKinds ? new Set(opts.portKinds) : new Set(["PortUsage", "PortDefinition"]);
  for (const [kind, cfg] of Object.entries(gfxConfig)) {
    if (cfg?.role === "port") {
      PORT_KINDS.add(kind);
    }
  }
  for (const pk of PORT_KINDS) {
    STANDALONE_CHILD_KINDS.add(pk);
  }

  for (const sym of allSymbols) {
    if (sym.parentId === null) continue;
    const parentSym = index.symbols.get(sym.parentId);
    if (!parentSym) continue;

    // Only absorb children if the parent is a structural block
    if (!STRUCTURAL_KINDS.has(parentSym.ruleName)) continue;

    // Parts and Ports are NOT absorbed — they get own nodes/ports
    if (STANDALONE_CHILD_KINDS.has(sym.ruleName)) continue;

    const list = compartmentsByParent.get(sym.parentId) ?? [];
    list.push(sym);
    compartmentsByParent.set(sym.parentId, list);

    // Remaining children are fully absorbed as compartment text
    fullyAbsorbed.add(sym.id);
  }

  // First pass: create nodes for all symbols with graphics configs
  const actualNodeIds = new Set<string>(); // Keep track of rendered nodes to guard edge endpoints

  for (const sym of allSymbols) {
    const config = gfxConfig[sym.ruleName];
    if (!config) continue;
    // Use unique symbol ID as the node ID to prevent collisions.
    const nodeId = `n_${sym.id}`;
    symbolIdToNodeId.set(sym.id, nodeId);

    if (
      config.role === "edge" ||
      config.role === "port-owner" ||
      config.role === "compartment" ||
      config.role === "port" ||
      (PORT_KINDS.has(sym.ruleName) && sym.parentId !== null)
    ) {
      continue;
    }

    // Skip symbols that were fully absorbed into a parent's compartments
    if (fullyAbsorbed.has(sym.id)) {
      continue;
    }

    const nodeConfig = config.node;
    if (!nodeConfig) continue;

    const size = nodeConfig.size ?? { width: 220, height: 50 };

    // Stratify compartment entries by type for BDD presentation
    const compartmentEntries = compartmentsByParent.get(sym.id) ?? [];

    // Helper: filter out parser-generated placeholder names
    const isRealName = (n: string | undefined): n is string => !!n && !n.startsWith("<") && n !== "anonymous";

    // Build typed sections: [ { header, entries[] } ]
    interface Section {
      header: string;
      entries: string[];
    }
    const sections: Section[] = [];

    const customCompartments = nodeConfig.compartments || config.compartments;
    if (Array.isArray(customCompartments) && customCompartments.length > 0) {
      for (const comp of customCompartments) {
        const query = comp.query;
        const matched = compartmentEntries.filter((e) => {
          if (!query || query === "*") return true;
          return e.ruleName === query || e.ruleName?.toLowerCase().includes(query.toLowerCase());
        });
        const validEntries = matched
          .map((e) => {
            if (!isRealName(e.name)) return null;
            const typeName = resolveTypeName(e.id, index, resolver, typingRules);
            return typeName ? `${e.name} : ${typeName}` : e.name;
          })
          .filter((v): v is string => v !== null);

        if (validEntries.length > 0) {
          sections.push({
            header: comp.header,
            entries: validEntries,
          });
        }
      }
    } else {
      const attrEntries = compartmentEntries.filter(
        (e) => e.ruleName === "AttributeUsage" || e.ruleName === "AttributeDefinition",
      );
      if (attrEntries.length > 0) {
        sections.push({
          header: "attributes",
          entries: attrEntries
            .map((e) => {
              if (!isRealName(e.name)) return null;
              // Try to resolve the attribute's type via OwnedFeatureTyping (or custom typing rules) children
              const typeName = resolveTypeName(e.id, index, resolver, typingRules);
              return typeName ? `${e.name} : ${typeName}` : e.name;
            })
            .filter((v): v is string => v !== null),
        });
      }

      // Ports and parts are no longer absorbed — they become X6 ports and
      // standalone nodes respectively. Only show connections in compartments.
      const connEntries = compartmentEntries.filter(
        (e) => e.ruleName === "ConnectionUsage" || e.ruleName === "ConnectionDefinition",
      );
      if (connEntries.length > 0) {
        sections.push({
          header: "connections",
          entries: connEntries.map((e) => (isRealName(e.name) ? e.name : "connect ...")),
        });
      }

      const actionEntries = compartmentEntries.filter(
        (e) => e.ruleName === "ActionUsage" || e.ruleName === "ActionDefinition" || e.ruleName === "PerformActionUsage",
      );
      const filteredActionNames = actionEntries.map((e) => e.name).filter(isRealName);
      if (filteredActionNames.length > 0) {
        sections.push({
          header: "actions",
          entries: filteredActionNames,
        });
      }

      const actorEntries = compartmentEntries.filter(
        (e) => e.ruleName === "ActorUsage" || e.ruleName === "StakeholderUsage",
      );
      const filteredActorNames = actorEntries.map((e) => e.name).filter(isRealName);
      if (filteredActorNames.length > 0) {
        sections.push({
          header: "actors",
          entries: filteredActorNames.map((name) => `actor ${name}`),
        });
      }

      const subjectEntries = compartmentEntries.filter((e) => e.ruleName === "SubjectUsage");
      const filteredSubjectNames = subjectEntries.map((e) => e.name).filter(isRealName);
      if (filteredSubjectNames.length > 0) {
        sections.push({
          header: "subjects",
          entries: filteredSubjectNames.map((name) => `subject ${name}`),
        });
      }

      // Requirement entries
      const reqEntries = compartmentEntries.filter(
        (e) => e.ruleName === "RequirementUsage" || e.ruleName === "ObjectiveRequirementUsage",
      );
      const filteredReqNames = reqEntries.map((e) => e.name).filter(isRealName);
      if (filteredReqNames.length > 0) {
        sections.push({ header: "requirements", entries: filteredReqNames });
      }

      // Constraint entries
      const constraintEntries = compartmentEntries.filter(
        (e) =>
          e.ruleName === "ConstraintUsage" ||
          e.ruleName === "AssertConstraintUsage" ||
          e.ruleName === "RequirementConstraintUsage",
      );
      const filteredConstraintNames = constraintEntries.map((e) => e.name).filter(isRealName);
      if (filteredConstraintNames.length > 0) {
        sections.push({ header: "constraints", entries: filteredConstraintNames });
      }

      // State entries
      const stateEntries = compartmentEntries.filter(
        (e) => e.ruleName === "StateUsage" || e.ruleName === "ExhibitStateUsage",
      );
      const filteredStateNames = stateEntries.map((e) => e.name).filter(isRealName);
      if (filteredStateNames.length > 0) {
        sections.push({ header: "states", entries: filteredStateNames });
      }

      // Calculation entries
      const calcEntries = compartmentEntries.filter((e) => e.ruleName === "CalculationUsage");
      const filteredCalcNames = calcEntries.map((e) => e.name).filter(isRealName);
      if (filteredCalcNames.length > 0) {
        sections.push({ header: "calculations", entries: filteredCalcNames });
      }

      // Case entries (use case, analysis case, verification case)
      const caseEntries = compartmentEntries.filter(
        (e) =>
          e.ruleName === "UseCaseUsage" ||
          e.ruleName === "IncludeUseCaseUsage" ||
          e.ruleName === "AnalysisCaseUsage" ||
          e.ruleName === "VerificationCaseUsage" ||
          e.ruleName === "CaseUsage",
      );
      const filteredCaseNames = caseEntries.map((e) => e.name).filter(isRealName);
      if (filteredCaseNames.length > 0) {
        sections.push({ header: "cases", entries: filteredCaseNames });
      }

      // Item entries
      const itemEntries = compartmentEntries.filter((e) => e.ruleName === "ItemUsage");
      const filteredItemNames = itemEntries.map((e) => e.name).filter(isRealName);
      if (filteredItemNames.length > 0) {
        sections.push({ header: "items", entries: filteredItemNames });
      }

      // Enumeration entries
      const enumEntries = compartmentEntries.filter(
        (e) => e.ruleName === "EnumerationUsage" || e.ruleName === "EnumeratedValue",
      );
      const filteredEnumNames = enumEntries.map((e) => e.name).filter(isRealName);
      if (filteredEnumNames.length > 0) {
        sections.push({ header: "enumerations", entries: filteredEnumNames });
      }

      // Flow entries
      const flowEntries = compartmentEntries.filter(
        (e) => e.ruleName === "FlowUsage" || e.ruleName === "SuccessionFlowUsage",
      );
      const filteredFlowNames = flowEntries.map((e) => e.name).filter(isRealName);
      if (filteredFlowNames.length > 0) {
        sections.push({ header: "flows", entries: filteredFlowNames });
      }

      // Concern entries
      const concernEntries = compartmentEntries.filter((e) => e.ruleName === "ConcernUsage");
      const filteredConcernNames = concernEntries.map((e) => e.name).filter(isRealName);
      if (filteredConcernNames.length > 0) {
        sections.push({ header: "concerns", entries: filteredConcernNames });
      }

      // Transition entries (for state definitions)
      const transitionEntries = compartmentEntries.filter(
        (e) => e.ruleName === "TransitionUsage" || e.ruleName === "SuccessionAsUsage",
      );
      const filteredTransitionNames = transitionEntries.map((e) => e.name).filter(isRealName);
      if (filteredTransitionNames.length > 0) {
        sections.push({ header: "transitions", entries: filteredTransitionNames });
      }

      // Reference/metadata entries (generic catch-all for remaining)
      const alreadyCategorized = new Set([
        "AttributeUsage",
        "AttributeDefinition",
        "ConnectionUsage",
        "ConnectionDefinition",
        "ActionUsage",
        "ActionDefinition",
        "PerformActionUsage",
        "ActorUsage",
        "StakeholderUsage",
        "SubjectUsage",
        "RequirementUsage",
        "ObjectiveRequirementUsage",
        "ConstraintUsage",
        "AssertConstraintUsage",
        "RequirementConstraintUsage",
        "StateUsage",
        "ExhibitStateUsage",
        "CalculationUsage",
        "UseCaseUsage",
        "IncludeUseCaseUsage",
        "AnalysisCaseUsage",
        "VerificationCaseUsage",
        "CaseUsage",
        "ItemUsage",
        "EnumerationUsage",
        "EnumeratedValue",
        "FlowUsage",
        "SuccessionFlowUsage",
        "ConcernUsage",
        "TransitionUsage",
        "SuccessionAsUsage",
        // These become standalone nodes or ports
        "PartUsage",
        "PartDefinition",
        "PortUsage",
        "PortDefinition",
      ]);
      const otherEntries = compartmentEntries.filter((e) => !alreadyCategorized.has(e.ruleName) && isRealName(e.name));
      if (otherEntries.length > 0) {
        sections.push({
          header: "features",

          entries: otherEntries.map((e) => e.name!),
        });
      }
    }

    // ── Determine if this is a structural node needing dynamic compartments ──
    const isStructural =
      (STRUCTURAL_KINDS.has(sym.ruleName) || (Array.isArray(customCompartments) && customCompartments.length > 0)) &&
      sections.length > 0;

    // Resolve name for templates
    let nameText = sym.name ?? "";
    if (USAGE_KINDS.has(sym.ruleName)) {
      const typeName = resolveTypeName(sym.id, index, resolver, typingRules);
      if (typeName) {
        nameText = `${nameText} : ${typeName}`;
      }
    }

    // Extract colors from the rule's GraphicsConfig (falls back to neutral grey)
    const configAttrs = config.node?.attrs ?? {};
    const bodyAttrs = configAttrs["body"];
    const headerAttrs = configAttrs["header"];
    const strokeColor = (bodyAttrs?.["stroke"] as string) ?? "#757575";
    const fillColor = (bodyAttrs?.["fill"] as string) ?? "#f5f5f5";
    const isDef = sym.ruleName.endsWith("Definition");
    const rawStereo =
      (headerAttrs?.["text"] as string) ??
      (isDef
        ? `\u00ab${sym.ruleName.replace("Definition", " def")}\u00bb`
        : `\u00ab${sym.ruleName.replace("Usage", "")}\u00bb`);
    const stereoKeyword = rawStereo
      .replace(/[«»]/g, "")
      .replace(/Definition$/, " def")
      .replace(/Usage$/, "")
      .replace(/([a-z])([A-Z])/g, "$1 $2")
      .trim()
      .toLowerCase();
    const stereoText = `\u00ab${stereoKeyword}\u00bb`;
    const textColor = "#1e293b";
    const secHeaderColor = "#475569";
    const headerColor = strokeColor;
    const labelColor = "#0f172a";

    // ── Special case: ActorUsage/ActorDefinition → stick figure ──
    if (sym.ruleName === "ActorUsage" || sym.ruleName === "ActorDefinition") {
      const actorWidth = 60;
      const actorHeight = 80;

      // Stick figure SVG path (head circle + body + arms + legs)
      // Drawn in a 30×40 coordinate space, centered at x=15
      const stickFigurePath =
        "M 15 0 A 5 5 0 1 1 14.99 0 Z M 15 10 L 15 25 M 5 15 L 25 15 M 15 25 L 5 40 M 15 25 L 25 40";

      const actorMarkup: X6Markup[] = [
        { tagName: "rect", selector: "body" },
        { tagName: "path", selector: "stickFigure" },
        { tagName: "text", selector: "label" },
      ];

      const actorAttrs: X6Attrs = {
        body: {
          fill: "transparent",
          stroke: "none",
          refWidth: "100%",
          refHeight: "100%",
        },
        stickFigure: {
          d: stickFigurePath,
          fill: "transparent",
          stroke: strokeColor,
          strokeWidth: 2,
          // Center the 30-wide figure within the 60-wide node
          transform: "translate(15, 5)",
        },
        label: {
          text: nameText,
          fill: labelColor,
          fontSize: 13,
          fontWeight: "bold",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: 55,
        },
      };

      const parameters: { name: string; value: string }[] = [];
      for (const [key, value] of Object.entries(sym.metadata || {})) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          parameters.push({ name: key, value: String(value) });
        }
      }

      const node: PolyglotDiagramNode = {
        id: nodeId,
        x: 0,
        y: 0,
        width: actorWidth,
        height: actorHeight,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup: actorMarkup,
        attrs: actorAttrs,
        shape: "rect",
        ports: { groups: {}, items: [] },
        properties: {
          name: sym.name ?? "",
          className: sym.ruleName,
          description: sym.name ?? "",
          parameters,
        },
        data: {
          name: sym.name ?? "",
          label: sym.name ?? "",
          ruleName: sym.ruleName,
        },
        autoLayout: true,
      };

      // Resolve parent group embedding
      if (sym.parentId !== null) {
        let ancestorId: SymbolId | null = sym.parentId;
        while (ancestorId !== null) {
          const ancestorSym = index.symbols.get(ancestorId);
          if (!ancestorSym) break;
          if (groupKinds.has(ancestorSym.ruleName)) {
            node.parent = symbolIdToNodeId.get(ancestorId);
            node.autoLayout = false;
            break;
          }
          ancestorId = ancestorSym.parentId;
        }
      }

      enrichNodePresentation(node, config, sym);
      actualNodeIds.add(node.id);
      nodes.push(node);
      continue;
    }

    // ── Special case: State bubble rendering (driven by activeProjection.stateBubbleRules) ──
    if (STATE_BUBBLE_KINDS.has(sym.ruleName)) {
      // Collect entry/do/exit actions as compartment lines
      const stateChildren = compartmentsByParent.get(sym.id) ?? [];
      const actionLines: string[] = [];
      for (const child of stateChildren) {
        if (child.ruleName === "StateActionUsage" || child.ruleName === "ActionUsage") {
          const label = child.name ?? "";
          if (label) actionLines.push(label);
        }
      }

      // Check metadata for entry/do/exit (from EntryActionMember etc.)
      const childSymbols = index.childrenOf.get(sym.id) ?? [];
      for (const childId of childSymbols) {
        const childSym = index.symbols.get(childId);
        if (!childSym) continue;
        const fm = childSym.metadata?.["fieldName"];
        if (fm === "entry" || fm === "do" || fm === "exit") {
          actionLines.push(`${fm} / ${childSym.name ?? "..."}`);
        }
      }

      const hasCompartments = actionLines.length > 0;
      const LINE_HEIGHT = 18;
      const HEADER_H = 38;
      const bubbleWidth = Math.max(140, nameText.length * 9 + 40);
      const bubbleHeight = hasCompartments ? HEADER_H + actionLines.length * LINE_HEIGHT + 14 : 44;

      const stateMarkup: X6Markup[] = [
        { tagName: "rect", selector: "body" },
        { tagName: "text", selector: "label" },
      ];
      const stateAttrs: X6Attrs = {
        body: {
          fill: fillColor,
          stroke: strokeColor,
          strokeWidth: isDef ? 2.5 : 1.5,
          rx: 16,
          ry: 16,
          refWidth: "100%",
          refHeight: "100%",
        },
        label: {
          text: nameText,
          fill: labelColor,
          fontSize: 14,
          fontWeight: "bold",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: hasCompartments ? 8 : 14,
        },
      };

      if (hasCompartments) {
        stateMarkup.push({ tagName: "line", selector: "separator" });
        stateAttrs["separator"] = {
          x1: 0,
          y1: HEADER_H - 4,
          x2: bubbleWidth,
          y2: HEADER_H - 4,
          stroke: strokeColor,
          strokeWidth: 0.5,
        };
        for (let ai = 0; ai < actionLines.length; ai++) {
          const sel = `action_${ai}`;
          stateMarkup.push({ tagName: "text", selector: sel });
          stateAttrs[sel] = {
            text: actionLines[ai],
            fill: textColor,
            fontSize: 11,
            textAnchor: "start",
            textVerticalAnchor: "top",
            refX: 12,
            refY: HEADER_H + ai * LINE_HEIGHT,
          };
        }
      }

      const parameters: { name: string; value: string }[] = [];
      for (const [key, value] of Object.entries(sym.metadata || {})) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          parameters.push({ name: key, value: String(value) });
        }
      }

      const stateNode: PolyglotDiagramNode = {
        id: nodeId,
        x: 0,
        y: 0,
        width: bubbleWidth,
        height: bubbleHeight,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup: stateMarkup,
        attrs: stateAttrs,
        shape: "rect",
        ports: { groups: {}, items: [] },
        properties: {
          name: sym.name ?? "",
          className: sym.ruleName,
          description: sym.name ?? "",
          parameters,
        },
        data: {
          name: sym.name ?? "",
          label: sym.name ?? "",
          ruleName: sym.ruleName,
        },
        autoLayout: true,
      };

      // Resolve parent group embedding
      if (sym.parentId !== null) {
        let ancestorId: SymbolId | null = sym.parentId;
        while (ancestorId !== null) {
          const ancestorSym = index.symbols.get(ancestorId);
          if (!ancestorSym) break;
          if (groupKinds.has(ancestorSym.ruleName)) {
            stateNode.parent = symbolIdToNodeId.get(ancestorId);
            stateNode.autoLayout = false;
            break;
          }
          ancestorId = ancestorSym.parentId;
        }
      }

      enrichNodePresentation(stateNode, config, sym);
      actualNodeIds.add(stateNode.id);
      nodes.push(stateNode);
      continue;
    }

    // ── Special case: Activity control nodes (driven by activeProjection.controlNodeRules) ──
    if (CONTROL_NODE_KINDS.has(sym.ruleName)) {
      const isForkJoin = sym.ruleName === "ForkNode" || sym.ruleName === "JoinNode";
      const parameters: { name: string; value: string }[] = [];
      for (const [key, value] of Object.entries(sym.metadata || {})) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          parameters.push({ name: key, value: String(value) });
        }
      }

      let controlMarkup: X6Markup[];
      let controlAttrs: X6Attrs;
      let controlWidth: number;
      let controlHeight: number;

      if (isForkJoin) {
        // Fork/Join: thick horizontal bar
        controlWidth = 120;
        controlHeight = 8;
        controlMarkup = [{ tagName: "rect", selector: "body" }];
        controlAttrs = {
          body: {
            fill: "#333",
            stroke: "#333",
            strokeWidth: 1,
            rx: 2,
            ry: 2,
            refWidth: "100%",
            refHeight: "100%",
          },
        };
      } else {
        // Decision/Merge: diamond shape (rotated square)
        controlWidth = 40;
        controlHeight = 40;
        controlMarkup = [
          { tagName: "polygon", selector: "body" },
          { tagName: "text", selector: "label" },
        ];
        controlAttrs = {
          body: {
            points: "20,0 40,20 20,40 0,20",
            fill: "#fff8e1",
            stroke: "#f9a825",
            strokeWidth: 1.5,
          },
          label: {
            text: nameText || (sym.ruleName === "DecisionNode" ? "?" : ""),
            fill: "#333",
            fontSize: 12,
            fontWeight: "bold",
            textAnchor: "middle",
            textVerticalAnchor: "middle",
            refX: 0.5,
            refY: 0.5,
          },
        };
      }

      const controlNode: PolyglotDiagramNode = {
        id: nodeId,
        x: 0,
        y: 0,
        width: controlWidth,
        height: controlHeight,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup: controlMarkup,
        attrs: controlAttrs,
        shape: "rect",
        ports: { groups: {}, items: [] },
        properties: {
          name: sym.name ?? "",
          className: sym.ruleName,
          description: sym.name ?? "",
          parameters,
        },
        data: {
          name: sym.name ?? "",
          label: sym.name ?? "",
          ruleName: sym.ruleName,
        },
        autoLayout: true,
      };

      // Resolve parent group embedding
      if (sym.parentId !== null) {
        let ancestorId: SymbolId | null = sym.parentId;
        while (ancestorId !== null) {
          const ancestorSym = index.symbols.get(ancestorId);
          if (!ancestorSym) break;
          if (groupKinds.has(ancestorSym.ruleName)) {
            controlNode.parent = symbolIdToNodeId.get(ancestorId);
            controlNode.autoLayout = false;
            break;
          }
          ancestorId = ancestorSym.parentId;
        }
      }

      enrichNodePresentation(controlNode, config, sym);
      actualNodeIds.add(controlNode.id);
      nodes.push(controlNode);
      continue;
    }

    const isEllipse =
      nodeConfig.shape === "ellipse" ||
      config.node?.shape === "ellipse" ||
      sym.ruleName === "UseCaseDefinition" ||
      sym.ruleName === "UseCaseUsage" ||
      sym.ruleName === "IncludeUseCaseUsage";

    const hasExplicitVectorGlyph =
      sections.length === 0 &&
      config.node?.markup &&
      (config.node.shape === "ellipse" ||
        config.node.shape === "polygon" ||
        (Array.isArray(config.node.markup) &&
          config.node.markup.some(
            (m: X6Markup) =>
              m.selector === "actorHead" ||
              m.tagName === "polygon" ||
              m.tagName === "ellipse" ||
              m.selector === "actorSpine",
          )));

    if (isStructural && !hasExplicitVectorGlyph) {
      // ── Dynamic markup generation for compartmented BDD blocks & Use Cases ──
      const HEADER_HEIGHT = isEllipse ? 50 : 46; // stereotype + label area
      const LINE_HEIGHT = 18; // pixels per text line
      const SECTION_PAD = 4; // padding above section header

      // Build markup array and attrs dynamically
      const markup: X6Markup[] = isEllipse
        ? [
            { tagName: "ellipse", selector: "body" },
            { tagName: "text", selector: "stereotype" },
            { tagName: "text", selector: "label" },
            ...(sections.length > 0 ? [{ tagName: "line", selector: "headerSep" }] : []),
          ]
        : [
            { tagName: "rect", selector: "body" },
            { tagName: "path", selector: "headerBody" },
            { tagName: "text", selector: "stereotype" },
            { tagName: "text", selector: "label" },
            { tagName: "line", selector: "headerSep" },
          ];

      const rawShortName = sym.attributes?.["shortName"] ?? sym.metadata?.["shortName"];
      const shortName =
        typeof rawShortName === "string" &&
        rawShortName.trim().length > 0 &&
        rawShortName.trim().length <= 32 &&
        !rawShortName.includes(";") &&
        !rawShortName.includes("\n") &&
        !/^(attribute|part|port|def|item|action)\s+/i.test(rawShortName.trim())
          ? rawShortName.trim()
          : undefined;
      if (shortName && !isEllipse) {
        markup.push({ tagName: "rect", selector: "idBadgeRect" }, { tagName: "text", selector: "idBadgeText" });
      }

      const attrs: X6Attrs = {
        stereotype: {
          text: stereoText,
          fill: headerColor,
          fontSize: 10,
          fontStyle: "italic",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: isEllipse ? 10 : 7,
        },
        label: {
          text: nameText,
          fill: labelColor,
          fontSize: 13,
          fontWeight: "bold",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: isEllipse ? 28 : 24,
        },
      };

      let currentY = HEADER_HEIGHT;

      // Header separator line
      attrs["headerSep"] = {
        x1: 0,
        y1: currentY,
        x2: 999, // will be clamped by node width or chord
        y2: currentY,
        stroke: strokeColor,
        strokeWidth: 1,
      };

      const badgeWidth = shortName ? shortName.length * 6.8 + 12 : 0;
      // Find the required width based on longest text content and badge spacing
      let maxContentWidth = Math.max(
        size.width,
        nameText.length * 9.5 + 40,
        stereoText.length * 7.5 + 32,
        shortName ? nameText.length * 9.5 + badgeWidth * 2 + 28 : 0,
      );

      for (let si = 0; si < sections.length; si++) {
        const section = sections[si]!;
        const sepId = `sep_${si}`;
        const headerId = `secHead_${si}`;

        // Separator line above each section (beyond the first, which uses headerSep)
        if (si > 0) {
          markup.push({ tagName: "line", selector: sepId });
          attrs[sepId] = {
            x1: 0,
            y1: currentY,
            x2: 999, // will be clamped by node width or chord
            y2: currentY,
            stroke: strokeColor,
            strokeWidth: 0.5,
          };
          currentY += 4;
        }

        currentY += SECTION_PAD;

        // Section header (centered, italic)
        markup.push({ tagName: "text", selector: headerId });
        attrs[headerId] = {
          text: section.header.toLowerCase(),
          fill: secHeaderColor,
          fontSize: 10,
          fontWeight: "600",
          fontStyle: "italic",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: 0.5,
          refY: currentY,
        };
        currentY += 16;
        maxContentWidth = Math.max(maxContentWidth, section.header.length * 8 + 32);

        // Entries
        for (let ei = 0; ei < section.entries.length; ei++) {
          const entryId = `entry_${si}_${ei}`;
          let entryText = section.entries[ei]!;
          if (
            section.header === "constraints" ||
            section.header === "calculations" ||
            sym.ruleName?.includes("Constraint") ||
            sym.ruleName?.includes("Calculation")
          ) {
            entryText = formatMathExpression(entryText);
          } else if (sym.ruleName?.startsWith("State") && /^(entry|do|exit)\s+/i.test(entryText)) {
            entryText = entryText.replace(/^(entry|do|exit)\s+/i, "$1 / ");
          }

          markup.push({ tagName: "text", selector: entryId });
          attrs[entryId] = {
            text: entryText,
            fill: textColor,
            fontSize: 11,
            textAnchor: isEllipse ? "middle" : "start",
            textVerticalAnchor: "top",
            refX: isEllipse ? 0.5 : 16,
            refY: currentY,
          };
          currentY += LINE_HEIGHT;
          const entryWidth = entryText.length * (isEllipse ? 8.5 : 8.2) + 48;
          maxContentWidth = Math.max(maxContentWidth, entryWidth);
        }
        currentY += 4;
      }

      currentY += 6; // bottom padding

      const adjustedWidth = isEllipse
        ? Math.ceil(Math.max(size.width, maxContentWidth * 1.35 + 40, 200))
        : Math.ceil(maxContentWidth);
      const adjustedHeight = isEllipse
        ? Math.ceil(Math.max(size.height, currentY + 22, 80))
        : Math.max(size.height, currentY);
      const hasSections = sections.length > 0;

      if (!isEllipse) {
        // Header band covering top area with rounded top corners
        const headerPath = `M 0 6 A 6 6 0 0 1 6 0 L ${adjustedWidth - 6} 0 A 6 6 0 0 1 ${adjustedWidth} 6 L ${adjustedWidth} ${HEADER_HEIGHT} L 0 ${HEADER_HEIGHT} Z`;

        attrs["headerBody"] = {
          d: hasSections ? headerPath : "",
          fill: hasSections ? fillColor : "transparent",
          stroke: "none",
        };
      }

      if (shortName && !isEllipse) {
        attrs["idBadgeRect"] = {
          x: adjustedWidth - badgeWidth - 8,
          y: 7,
          width: badgeWidth,
          height: 16,
          rx: 3,
          ry: 3,
          fill: strokeColor,
          stroke: "none",
        };
        attrs["idBadgeText"] = {
          text: shortName,
          fill: "#ffffff",
          fontSize: 9,
          fontWeight: "bold",
          textAnchor: "middle",
          textVerticalAnchor: "top",
          refX: adjustedWidth - badgeWidth / 2 - 8,
          refY: 9,
        };
      }

      const isParallel = sym.attributes?.["isParallel"] || sym.metadata?.["isParallel"];
      if (isParallel && hasSections && !isEllipse) {
        const midY = (HEADER_HEIGHT + adjustedHeight) / 2;
        markup.push({ tagName: "line", selector: "parallelRegionDivider" });
        attrs["parallelRegionDivider"] = {
          x1: 4,
          y1: midY,
          x2: adjustedWidth - 4,
          y2: midY,
          stroke: strokeColor,
          strokeWidth: 1,
          strokeDasharray: "4 3",
        };
      }

      // Update separator positions matching bounds (chords for ellipse, full width for rect)
      if (isEllipse) {
        const calcChord = (y: number) => {
          const rx = adjustedWidth / 2;
          const ry = adjustedHeight / 2;
          const dy = y - ry;
          const ratio = Math.min(1, Math.abs(dy) / ry);
          const dx = rx * Math.sqrt(Math.max(0, 1 - ratio * ratio));
          return {
            x1: Math.round(rx - dx + 3),
            x2: Math.round(rx + dx - 3),
          };
        };

        if (attrs["headerSep"]) {
          const hChord = calcChord(HEADER_HEIGHT);
          attrs["headerSep"]["x1"] = hChord.x1;
          attrs["headerSep"]["x2"] = hChord.x2;
        }

        for (let si = 0; si < sections.length; si++) {
          const sepId = `sep_${si}`;
          if (attrs[sepId]) {
            const sChord = calcChord(Number(attrs[sepId]["y1"] ?? 0));
            attrs[sepId]["x1"] = sChord.x1;
            attrs[sepId]["x2"] = sChord.x2;
          }
        }
      } else {
        if (attrs["headerSep"]) {
          attrs["headerSep"]["x2"] = adjustedWidth;
        }
        for (let si = 0; si < sections.length; si++) {
          const sepId = `sep_${si}`;
          if (attrs[sepId]) {
            attrs[sepId]["x2"] = adjustedWidth;
          }
        }
      }

      // Body definition — ellipse or clean rect
      if (isEllipse) {
        attrs["body"] = {
          fill: fillColor || "#fdf2f8",
          stroke: strokeColor || "#db2777",
          strokeWidth: isDef ? 1.5 : 1,
          cx: adjustedWidth / 2,
          cy: adjustedHeight / 2,
          rx: adjustedWidth / 2,
          ry: adjustedHeight / 2,
          refCx: "50%",
          refCy: "50%",
          refRx: "50%",
          refRy: "50%",
          ...(isDef ? {} : { strokeDasharray: "6 3" }),
        };
      } else {
        attrs["body"] = {
          fill: hasSections ? "#ffffff" : fillColor,
          stroke: strokeColor,
          strokeWidth: isDef ? 1.5 : 1,
          rx: 6,
          ry: 6,
          refWidth: "100%",
          refHeight: "100%",
        };
      }

      // Build metadata for properties panel
      const parameters: { name: string; value: string }[] = [];
      for (const [key, value] of Object.entries(sym.metadata || {})) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          parameters.push({ name: key, value: String(value) });
        }
      }

      const node: PolyglotDiagramNode = {
        id: nodeId,
        x: 0,
        y: 0,
        width: adjustedWidth,
        height: adjustedHeight,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup,
        attrs,
        shape: isEllipse ? "ellipse" : nodeConfig.shape,
        ports: {
          groups: nodeConfig.ports?.groups ?? {},
          items: [...(nodeConfig.ports?.items ?? [])],
        },
        properties: {
          name: sym.name ?? "",
          className: sym.ruleName,
          description: sym.name ?? "",
          parameters,
        },
        compartments: sections,
        data: {
          name: sym.name ?? "",
          label: sym.name ?? "",
          ruleName: sym.ruleName,
          sections,
          multiplicity: sym.metadata?.["multiplicity"] ?? (sym.name?.includes("[") ? 2 : 1),
        },
        autoLayout: true,
      };

      // Resolve parent group embedding — walk up ancestry to find nearest package
      if (sym.parentId !== null) {
        let ancestorId: SymbolId | null = sym.parentId;
        while (ancestorId !== null) {
          const ancestorSym = index.symbols.get(ancestorId);
          if (!ancestorSym) break;
          if (groupKinds.has(ancestorSym.ruleName)) {
            node.parent = symbolIdToNodeId.get(ancestorId);
            node.autoLayout = false;
            break;
          }
          ancestorId = ancestorSym.parentId;
        }
      }

      // Group nodes get low zIndex so children render on top
      if (config.role === "group") {
        node.zIndex = 1;
      }

      enrichNodePresentation(node, config, sym);
      actualNodeIds.add(node.id);
      nodes.push(node);
      continue; // skip the normal node creation below
    }

    // ── Non-structural nodes: use the static config as-is ──
    const compartmentText = "";
    const resolvedAttrs = resolveTemplates(nodeConfig.attrs, sym, compartmentText);

    let adjustedHeight = size.height;
    let adjustedWidth = Math.ceil(Math.max(size.width, nameText.length * 9.5 + 40));

    // Strip separator/compartment for standalone usages that have no compartment text
    // to avoid the green line extending beyond the box
    if (resolvedAttrs && !compartmentText) {
      if (resolvedAttrs["separator"]) {
        resolvedAttrs["separator"]["display"] = "none";
      }
      if (resolvedAttrs["compartment"]) {
        resolvedAttrs["compartment"]["display"] = "none";
      }
      // Also shrink height since there's no compartment slot
      if (!hasExplicitVectorGlyph && config.role !== "group") {
        adjustedHeight = Math.min(adjustedHeight, 50);
      }
    }
    if (resolvedAttrs?.["label"] && nameText) {
      resolvedAttrs["label"]["text"] = nameText;
    }
    if (resolvedAttrs?.["tabLabel"] && nameText) {
      resolvedAttrs["tabLabel"]["text"] = nameText;
    }
    if (config.role === "group" && resolvedAttrs?.["tab"]) {
      const tabWidth = Math.max(120, Math.ceil((nameText.length + 4) * 8.5));
      resolvedAttrs["tab"]["width"] = tabWidth;
      resolvedAttrs["tab"]["height"] = 32;
      resolvedAttrs["tab"]["fill"] = resolvedAttrs["tab"]["fill"] || "#f1f5f9";
      resolvedAttrs["tab"]["stroke"] = resolvedAttrs["tab"]["stroke"] || strokeColor || "#475569";
      adjustedWidth = Math.max(adjustedWidth, tabWidth + 24);
    }
    if (resolvedAttrs?.["separator"]) {
      resolvedAttrs["separator"]["x2"] = adjustedWidth;
    }
    if (isEllipse && resolvedAttrs?.["body"]) {
      resolvedAttrs["body"]["cx"] = adjustedWidth / 2;
      resolvedAttrs["body"]["cy"] = adjustedHeight / 2;
      resolvedAttrs["body"]["rx"] = adjustedWidth / 2;
      resolvedAttrs["body"]["ry"] = adjustedHeight / 2;
      resolvedAttrs["body"]["refCx"] = "50%";
      resolvedAttrs["body"]["refCy"] = "50%";
      resolvedAttrs["body"]["refRx"] = "50%";
      resolvedAttrs["body"]["refRy"] = "50%";
      if (resolvedAttrs["stereotype"]) {
        resolvedAttrs["stereotype"]["refX"] = 0.5;
        resolvedAttrs["stereotype"]["refY"] = Math.round(adjustedHeight * 0.28);
      }
      if (resolvedAttrs["label"]) {
        resolvedAttrs["label"]["refX"] = 0.5;
        resolvedAttrs["label"]["refY"] = Math.round(adjustedHeight * 0.55);
      }
    }

    // Build metadata for properties panel
    const parameters: { name: string; value: string }[] = [];
    for (const [key, value] of Object.entries(sym.metadata || {})) {
      if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        parameters.push({ name: key, value: String(value) });
      }
    }

    const node: PolyglotDiagramNode = {
      id: nodeId,
      x: 0,
      y: 0,
      width: adjustedWidth,
      height: adjustedHeight,
      angle: 0,
      opacity: 1,
      zIndex: 10,
      markup: nodeConfig.markup ?? [],
      attrs: resolvedAttrs,
      shape: isEllipse ? "ellipse" : nodeConfig.shape,
      ports: {
        groups: nodeConfig.ports?.groups ?? {},
        items: [...(nodeConfig.ports?.items ?? [])],
      },
      properties: {
        name: sym.name ?? "",
        className: sym.ruleName,
        description: sym.name ?? "",
        parameters,
      },
      data: {
        name: sym.name ?? "",
        label: sym.name ?? "",
        ruleName: sym.ruleName,
        sections,
        multiplicity: sym.metadata?.["multiplicity"] ?? (sym.name?.includes("[") ? 2 : 1),
      },
      autoLayout: true,
    };

    // Resolve parent group embedding — walk up ancestry to find nearest package
    if (sym.parentId !== null) {
      let ancestorId: SymbolId | null = sym.parentId;
      while (ancestorId !== null) {
        const ancestorSym = index.symbols.get(ancestorId);
        if (!ancestorSym) break;
        if (groupKinds.has(ancestorSym.ruleName)) {
          node.parent = symbolIdToNodeId.get(ancestorId);
          node.autoLayout = false;
          break;
        }
        ancestorId = ancestorSym.parentId;
      }
    }

    // Group nodes get low zIndex so children render on top
    if (config.role === "group") {
      node.zIndex = 1;
    }

    enrichNodePresentation(node, config, sym);
    actualNodeIds.add(node.id);
    nodes.push(node);
  }

  // Build a parentId → ref-entry children map by scanning ALL symbols
  const refChildrenByParent = new Map<SymbolId, SymbolEntry[]>();
  for (const entry of index.symbols.values()) {
    if (entry.parentId === null) continue;
    if (resolver && resolver.isDeclaration(entry)) continue;
    const list = refChildrenByParent.get(entry.parentId) ?? [];
    list.push(entry);
    refChildrenByParent.set(entry.parentId, list);
  }

  const resolveEntryTargets = (refEntry: SymbolEntry): SymbolEntry[] => {
    if (resolver) return resolver.resolve(refEntry);
    if (!refEntry.name) return [];
    const res: SymbolEntry[] = [];
    for (const s of index.symbols.values()) {
      if ((s.name === refEntry.name || s.id === refEntry.name) && s.id !== refEntry.id) {
        res.push(s);
      }
    }
    return res;
  };

  // ── Create X6 port items for child port symbols ──
  // Ports are shown on the border of their parent node, not as compartment text.
  // Must run before edge creation so port endpoints can be resolved.
  for (const sym of allSymbols) {
    if (sym.parentId === null) continue;
    if (!PORT_KINDS.has(sym.ruleName) && gfxConfig[sym.ruleName]?.role !== "port") continue;

    const parentSym = index.symbols.get(sym.parentId);
    if (!parentSym) continue;
    const isStructuralParent =
      STRUCTURAL_KINDS.has(parentSym.ruleName) ||
      gfxConfig[parentSym.ruleName]?.role === "node" ||
      gfxConfig[parentSym.ruleName]?.role === "group";
    if (!isStructuralParent) continue;

    const parentNodeId = symbolIdToNodeId.get(sym.parentId);
    if (!parentNodeId) continue;

    const parentNode = nodes.find((n) => n.id === parentNodeId);
    if (!parentNode) continue;

    // Ensure port groups exist
    if (!parentNode.ports) {
      parentNode.ports = { groups: {}, items: [] };
    }

    const groups = parentNode.ports.groups!;
    if (!groups["in"]) {
      groups["in"] = {
        position: "left",
        attrs: {
          rect: { width: 10, height: 10, x: -5, y: -5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
          circle: { r: 5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
          text: { fontSize: 10, fill: "#334155" },
        },
        label: {
          position: { name: "left", args: { y: -10 } },
        },
      };
    } else if (!groups["in"].label || !groups["in"].label.position) {
      groups["in"].label = { position: { name: "left", args: { y: -10 } } };
    }

    if (!groups["out"]) {
      groups["out"] = {
        position: "right",
        attrs: {
          rect: { width: 10, height: 10, x: -5, y: -5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
          circle: { r: 5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
          text: { fontSize: 10, fill: "#334155" },
        },
        label: {
          position: { name: "right", args: { y: -10 } },
        },
      };
    } else if (!groups["out"].label || !groups["out"].label.position) {
      groups["out"].label = { position: { name: "right", args: { y: -10 } } };
    }

    for (const [gName, gVal] of Object.entries(groups)) {
      if (gVal && (!gVal.label || !gVal.label.position)) {
        const pos = typeof gVal.position === "string" ? gVal.position : gVal.position?.name;
        if (pos === "left" || pos === "right" || pos === "top" || pos === "bottom") {
          gVal.label = { position: { name: pos, args: { y: pos === "bottom" ? 10 : -10 } } };
        } else if (gName === "in") {
          gVal.label = { position: { name: "left", args: { y: -10 } } };
        } else if (gName === "out") {
          gVal.label = { position: { name: "right", args: { y: -10 } } };
        }
      }
    }

    const portName = sym.name ?? `port_${sym.id}`;
    const portItems = parentNode.ports.items ?? [];

    // Intelligently assign port side based on multi-tier semantic causality ladder:
    // 1. Direct metadata/attributes
    // 2. DAE linear memory arena (opts.dae.getVarCausality)
    // 3. ScopeResolver / Type definition declaration
    // 4. Connection topology inference
    // 5. Naming convention
    const rawCausality =
      sym.metadata?.["causality"] ??
      sym.attributes?.["causality"] ??
      sym.metadata?.["direction"] ??
      sym.attributes?.["direction"];
    let causalityStr = "";
    if (typeof rawCausality === "string") {
      causalityStr = rawCausality.toLowerCase().trim();
    } else if (typeof rawCausality === "number") {
      causalityStr = rawCausality === 1 ? "input" : rawCausality === 2 ? "output" : "";
    }

    // Tier 2: DAE linear memory arena lookup
    if (!causalityStr && opts.dae) {
      const fqName = parentNode.id ? `${parentNode.id}.${portName}` : portName;
      const vIdx = opts.dae.getVarIndex ? opts.dae.getVarIndex(fqName) : -1;
      if (vIdx !== undefined && vIdx >= 0 && opts.dae.getVarCausality) {
        const c = opts.dae.getVarCausality(vIdx);
        if (c === 1) causalityStr = "input";
        else if (c === 2) causalityStr = "output";
      }
    }

    // Tier 3: ScopeResolver type definition resolution
    if (!causalityStr && resolver) {
      const resolved = resolver.resolve(sym);
      for (const tgt of resolved) {
        const c =
          tgt.metadata?.["causality"] ??
          tgt.attributes?.["causality"] ??
          tgt.metadata?.["direction"] ??
          tgt.attributes?.["direction"];
        if (typeof c === "string") {
          causalityStr = c.toLowerCase().trim();
          break;
        } else if (typeof c === "number") {
          causalityStr = c === 1 ? "input" : c === 2 ? "output" : "";
          if (causalityStr) break;
        }
        if (/in(?:put)?port/i.test(tgt.ruleName) || (tgt.name && /in(?:put)?port/i.test(tgt.name))) {
          causalityStr = "input";
          break;
        } else if (/out(?:put)?port/i.test(tgt.ruleName) || (tgt.name && /out(?:put)?port/i.test(tgt.name))) {
          causalityStr = "output";
          break;
        }
      }
    }

    // Tier 4: Connection topology inference
    if (!causalityStr) {
      for (const edgeCandidate of allSymbols) {
        if (gfxConfig[edgeCandidate.ruleName]?.role === "edge") {
          const src = edgeCandidate.metadata?.["source"];
          const tgt = edgeCandidate.metadata?.["target"];
          const fullPort = parentNode.id ? `${parentNode.id}.${portName}` : portName;
          if (src === portName || src === fullPort) {
            causalityStr = "output";
            break;
          } else if (tgt === portName || tgt === fullPort) {
            causalityStr = "input";
            break;
          }
        }
      }
    }

    const metaDir = typeof rawCausality === "string" ? rawCausality : causalityStr || undefined;

    let group: string;
    if (causalityStr === "in" || causalityStr === "input") {
      group = "in";
    } else if (causalityStr === "out" || causalityStr === "output") {
      group = "out";
    } else if (/(?:^|[a-z0-9_])(?:in|input)$/i.test(portName) || /^in(?:[A-Z0-9_]|$)/.test(portName)) {
      group = "in";
    } else if (/(?:^|[a-z0-9_])(?:out|output)$/i.test(portName) || /^out(?:[A-Z0-9_]|$)/.test(portName)) {
      group = "out";
    } else {
      // Default: alternating sides starting with "in" on left, "out" on right
      group = portItems.length % 2 === 0 ? "in" : "out";
    }

    const groupDef = groups[group];
    const groupPos = typeof groupDef?.position === "string" ? groupDef.position : groupDef?.position?.name;
    const labelSide =
      groupPos === "right" || group === "out"
        ? "right"
        : groupPos === "top"
          ? "top"
          : groupPos === "bottom"
            ? "bottom"
            : "left";

    const symKids = index.childrenOf.get(sym.id) ?? [];
    const isConjugated = Boolean(
      sym.metadata?.["isConjugated"] ||
      sym.attributes?.["isConjugated"] ||
      portName.startsWith("~") ||
      sym.ruleName === "ConjugatedPortTyping" ||
      symKids.some((k) => index.symbols.get(k)?.ruleName === "ConjugatedPortTyping"),
    );

    const portCfg = gfxConfig[sym.ruleName];
    const portCustomAttrs =
      portCfg?.node?.attrs?.["body"] || portCfg?.node?.attrs?.["circle"] || portCfg?.node?.attrs?.["rect"];

    const { connectorType: portConnType, portSignature: portSig } = buildPolyglotPortCompatibilityMeta(
      sym,
      index,
      isConjugated,
      metaDir,
    );

    portItems.push({
      id: portName,
      group,
      direction: metaDir,
      isConjugated,
      ...(portConnType ? { connectorType: portConnType } : {}),
      ...(portSig ? { portSignature: portSig } : {}),
      attrs: {
        text: { text: portName },
        rect: {
          width: 10,
          height: 10,
          x: -5,
          y: -5,
          fill: isConjugated ? "#ea580c" : "#ffffff",
          stroke: "#ea580c",
          strokeWidth: 1.5,
          ...(portCustomAttrs ?? {}),
        },
        circle: {
          r: 5,
          fill: isConjugated ? "#ea580c" : "#ffffff",
          stroke: "#ea580c",
          strokeWidth: 1.5,
          ...(portCustomAttrs ?? {}),
        },
        portBody: {
          width: 10,
          height: 10,
          x: -5,
          y: -5,
          fill: isConjugated ? "#ea580c" : "#ffffff",
          stroke: "#ea580c",
          strokeWidth: 1.5,
          ...(portCustomAttrs ?? {}),
        },
      },
      label: {
        position: { name: labelSide, args: { y: labelSide === "bottom" ? 10 : -10 } },
        attrs: {
          text: {
            text: isConjugated && !portName.startsWith("~") ? `~${portName}` : portName,
            fontSize: 10,
            fill: "#334155",
            fontWeight: "500",
          },
        },
      },
    });
    parentNode.ports.items = portItems;

    // Also register in the symbol→node mapping for edge resolution
    symbolIdToNodeId.set(sym.id, `${parentNodeId}.${portName}`);
  }

  // ── Inherit ports from type definitions for PartUsage nodes ──
  for (const sym of allSymbols) {
    if (sym.ruleName !== "PartUsage") continue;
    const usageNodeId = symbolIdToNodeId.get(sym.id);
    if (!usageNodeId) continue;
    const usageNode = nodes.find((n) => n.id === usageNodeId);
    if (!usageNode) continue;

    if (!usageNode.ports) {
      usageNode.ports = { groups: {}, items: [] };
    }
    const groups = usageNode.ports.groups!;
    if (!groups["in"]) {
      groups["in"] = {
        position: "left",
        attrs: {
          rect: { width: 10, height: 10, x: -5, y: -5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
          circle: { r: 5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
          text: { fontSize: 10, fill: "#334155" },
        },
        label: { position: { name: "left", args: { y: -10 } } },
      };
    }
    if (!groups["out"]) {
      groups["out"] = {
        position: "right",
        attrs: {
          rect: { width: 10, height: 10, x: -5, y: -5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
          circle: { r: 5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
          text: { fontSize: 10, fill: "#334155" },
        },
        label: { position: { name: "right", args: { y: -10 } } },
      };
    }

    const refChildren = refChildrenByParent.get(sym.id) ?? [];
    for (const refEntry of refChildren) {
      const resolved = resolveEntryTargets(refEntry);
      for (const defSym of resolved) {
        const defChildIds = index.childrenOf.get(defSym.id) ?? [];
        for (const childId of defChildIds) {
          const portSym = index.symbols.get(childId);
          if (!portSym || (!PORT_KINDS.has(portSym.ruleName) && gfxConfig[portSym.ruleName]?.role !== "port")) continue;

          const portName = portSym.name ?? `port_${portSym.id}`;
          const portItems = usageNode.ports.items ?? [];
          if (portItems.some((p) => p.id === portName)) continue;

          const rawCausality =
            portSym.metadata?.["causality"] ??
            portSym.attributes?.["causality"] ??
            portSym.metadata?.["direction"] ??
            portSym.attributes?.["direction"];
          let causalityStr = "";
          if (typeof rawCausality === "string") {
            causalityStr = rawCausality.toLowerCase().trim();
          } else if (typeof rawCausality === "number") {
            causalityStr = rawCausality === 1 ? "input" : rawCausality === 2 ? "output" : "";
          }

          const portRefKids = index.childrenOf.get(portSym.id) ?? [];
          const isConjugated = Boolean(
            portSym.metadata?.["isConjugated"] ||
            portSym.attributes?.["isConjugated"] ||
            portName.startsWith("~") ||
            portSym.ruleName === "ConjugatedPortTyping" ||
            portRefKids.some((k) => index.symbols.get(k)?.ruleName === "ConjugatedPortTyping"),
          );

          let group: string;
          if (causalityStr === "in" || causalityStr === "input") {
            group = isConjugated ? "out" : "in";
          } else if (causalityStr === "out" || causalityStr === "output") {
            group = isConjugated ? "in" : "out";
          } else if (/(?:^|[a-z0-9_])(?:in|input)$/i.test(portName) || /^in(?:[A-Z0-9_]|$)/.test(portName)) {
            group = isConjugated ? "out" : "in";
          } else if (/(?:^|[a-z0-9_])(?:out|output)$/i.test(portName) || /^out(?:[A-Z0-9_]|$)/.test(portName)) {
            group = isConjugated ? "in" : "out";
          } else {
            group = isConjugated ? "in" : "out";
          }

          const groupDef = groups[group];
          const groupPos = typeof groupDef?.position === "string" ? groupDef.position : groupDef?.position?.name;
          const labelSide =
            groupPos === "right" || group === "out"
              ? "right"
              : groupPos === "top"
                ? "top"
                : groupPos === "bottom"
                  ? "bottom"
                  : "left";

          const { connectorType: inheritedConnType, portSignature: inheritedPortSig } =
            buildPolyglotPortCompatibilityMeta(portSym, index, isConjugated, causalityStr || undefined);

          portItems.push({
            id: portName,
            group,
            direction: causalityStr || undefined,
            isConjugated,
            ...(inheritedConnType ? { connectorType: inheritedConnType } : {}),
            ...(inheritedPortSig ? { portSignature: inheritedPortSig } : {}),
            attrs: {
              text: { text: portName },
              rect: {
                width: 10,
                height: 10,
                x: -5,
                y: -5,
                fill: isConjugated ? "#ea580c" : "#ffffff",
                stroke: "#ea580c",
                strokeWidth: 1.5,
              },
              circle: {
                r: 5,
                fill: isConjugated ? "#ea580c" : "#ffffff",
                stroke: "#ea580c",
                strokeWidth: 1.5,
              },
              portBody: {
                width: 10,
                height: 10,
                x: -5,
                y: -5,
                fill: isConjugated ? "#ea580c" : "#ffffff",
                stroke: "#ea580c",
                strokeWidth: 1.5,
              },
            },
            label: {
              position: { name: labelSide, args: { y: labelSide === "bottom" ? 10 : -10 } },
              attrs: {
                text: {
                  text: isConjugated && !portName.startsWith("~") ? `~${portName}` : portName,
                  fontSize: 10,
                  fill: "#334155",
                  fontWeight: "500",
                },
              },
            },
          });
          usageNode.ports.items = portItems;

          symbolIdToNodeId.set(`${sym.id}.${portName}`, `${usageNodeId}.${portName}`);
          if (sym.name) {
            symbolIdToNodeId.set(`${sym.name}.${portName}`, `${usageNodeId}.${portName}`);
          }
        }
      }
    }
  }

  // Second pass: create edges
  for (const sym of allSymbols) {
    const config = gfxConfig[sym.ruleName];
    if (!config || config.role !== "edge") continue;

    const edgeConfig = config.edge;
    if (!edgeConfig) continue;

    // Resolve edge source and target via the scope graph
    const { sourceId, targetId } = resolveEdgeEndpoints(sym, index, symbolIdToNodeId, gfxConfig, resolver);
    if (!sourceId || !targetId) continue;

    const sourceNodeId = sourceId.includes(".") ? sourceId.split(".")[0]! : sourceId;
    const targetNodeId = targetId.includes(".") ? targetId.split(".")[0]! : targetId;

    // Prevent rendering edges connected to nodes that were filtered out or fully absorbed
    if (!actualNodeIds.has(sourceNodeId) || !actualNodeIds.has(targetNodeId)) {
      continue;
    }

    // Resolve {{name}} templates in labels
    let resolvedLabels = edgeConfig.labels?.map((label) => {
      const resolvedAttrs = resolveTemplates(label.attrs, sym);
      if (resolvedAttrs?.["rect"]) {
        resolvedAttrs["rect"]["stroke"] = resolvedAttrs["rect"]["stroke"] || "#cbd5e1";
        resolvedAttrs["rect"]["strokeWidth"] = resolvedAttrs["rect"]["strokeWidth"] ?? 1;
        resolvedAttrs["rect"]["fill"] = resolvedAttrs["rect"]["fill"] || "#ffffff";
        resolvedAttrs["rect"]["rx"] = resolvedAttrs["rect"]["rx"] ?? 4;
        resolvedAttrs["rect"]["ry"] = resolvedAttrs["rect"]["ry"] ?? 4;
        resolvedAttrs["rect"]["refWidth"] = resolvedAttrs["rect"]["refWidth"] ?? 12;
        resolvedAttrs["rect"]["refHeight"] = resolvedAttrs["rect"]["refHeight"] ?? 6;
        resolvedAttrs["rect"]["refX"] = resolvedAttrs["rect"]["refX"] ?? -6;
        resolvedAttrs["rect"]["refY"] = resolvedAttrs["rect"]["refY"] ?? -3;
      }
      return {
        ...label,
        attrs: resolvedAttrs,
        position: label.position || { distance: 0.5, offset: -8 },
      };
    });

    // ── Dynamic transition labels: trigger [guard] / effect ──
    // If this is a TransitionUsage or SuccessionAsUsage with guard/trigger/effect metadata,
    // replace the static label with the UML/SysML convention.
    if (sym.ruleName === "TransitionUsage" || sym.ruleName === "SuccessionAsUsage") {
      const trigger = sym.metadata?.["trigger"] as string | undefined;
      const guard = sym.metadata?.["guard"] as string | undefined;
      const effect = sym.metadata?.["effect"] as string | undefined;

      const parts: string[] = [];
      if (trigger) parts.push(trigger.trim());
      if (guard) parts.push(`[${guard.trim()}]`);
      if (effect) parts.push(`/ ${effect.trim()}`);

      if (parts.length > 0) {
        const labelText = parts.join(" ");
        // Choose colors based on whether it's a state transition or an activity succession
        const isTransition = sym.ruleName === "TransitionUsage";
        const strokeColor = isTransition ? "#f9a825" : "#455a64";
        const bgColor = isTransition ? "#fffde7" : "#f5f5f5";

        resolvedLabels = [
          {
            attrs: {
              text: { text: labelText, fill: "#555", fontSize: 11, fontStyle: "italic" },
              rect: { fill: bgColor, stroke: strokeColor, strokeWidth: 0.5, rx: 3, ry: 3 },
            },
            position: { distance: 0.5, offset: -12 },
          },
        ];
      }
    }

    // Parse port assignments from IDs (e.g. "nodeId.portName")
    let finalSource: string | { cell: string; port: string } = sourceId;
    if (sourceId.includes(".")) {
      const parts = sourceId.split(".");

      const port = parts.pop()!;
      finalSource = { cell: parts.join("."), port };
    }

    let finalTarget: string | { cell: string; port: string } = targetId;
    if (targetId.includes(".")) {
      const parts = targetId.split(".");

      const port = parts.pop()!;
      finalTarget = { cell: parts.join("."), port };
    }

    // ── Self-transition loop routing ──
    // When source === target, add explicit vertices to create a visible loop arc
    // above/right of the state node, and use a normal router instead of manhattan.
    const isSelfLoop = sourceNodeId === targetNodeId;
    let edgeRouter = edgeConfig.router;
    let edgeVertices: { x: number; y: number }[] | undefined;
    if (isSelfLoop) {
      // Find the node to get its position (will be 0,0 before layout, but the
      // router will recompute). Use a fixed offset pattern that Dagre will respect.
      edgeRouter = "normal";
      edgeVertices = undefined; // Dagre will handle, but we mark it for the renderer
    }

    const resolvedAttrs = resolveTemplates(edgeConfig.attrs, sym) ?? {};
    if (sym.ruleName === "ConnectionUsage" || sym.ruleName === "BindingConnectorAsUsage") {
      // In IBD: Check delegation (boundary port of enclosing parent to internal port) vs assembly (internal to internal)
      const parentNodeId = sym.parentId ? symbolIdToNodeId.get(sym.parentId) : undefined;
      const srcCell = typeof finalSource === "string" ? finalSource : finalSource.cell;
      const tgtCell = typeof finalTarget === "string" ? finalTarget : finalTarget.cell;
      const srcIsBoundary = parentNodeId ? srcCell === parentNodeId : !srcCell?.includes(".");
      const tgtIsBoundary = parentNodeId ? tgtCell === parentNodeId : !tgtCell?.includes(".");
      const isDelegation = srcIsBoundary !== tgtIsBoundary;
      if (isDelegation && resolvedAttrs["line"]) {
        resolvedAttrs["line"]["strokeDasharray"] = "4 2";
      }
    }

    const edgeAnimBindings: { property: string; variableName: string; transform?: string | undefined }[] = [];
    const edgeAnimCfg = edgeConfig.animation || config.animation;
    if (edgeAnimCfg?.channels && Array.isArray(edgeAnimCfg.channels)) {
      for (const ch of edgeAnimCfg.channels) {
        if (ch.attribute && ch.signal) {
          edgeAnimBindings.push({
            property: ch.attribute,
            variableName: ch.signal,
            transform: typeof ch.transform === "string" ? ch.transform : undefined,
          });
        }
      }
    }

    edges.push({
      id: `${sym.ruleName}_${sym.id}`,
      shape: edgeConfig.shape ?? "edge",
      zIndex: 1,
      source: finalSource,
      target: finalTarget,
      router: isSelfLoop ? "normal" : edgeRouter,
      connector: edgeConfig.connector,
      attrs: resolvedAttrs,
      labels: resolvedLabels,
      vertices: edgeVertices,
      animations: edgeAnimBindings.length > 0 ? edgeAnimBindings : undefined,
    });
  }

  // ── Create composition edges for PartUsage/PartDefinition children ──
  // These are children of structural parents that were NOT absorbed;
  // they need a filled-diamond composition edge from parent to child.
  for (const sym of allSymbols) {
    if (sym.parentId === null) continue;
    if (sym.ruleName !== "PartUsage" && sym.ruleName !== "PartDefinition") continue;

    const parentSym = index.symbols.get(sym.parentId);
    if (!parentSym || !STRUCTURAL_KINDS.has(parentSym.ruleName)) continue;

    const parentNodeId = symbolIdToNodeId.get(sym.parentId);
    const childNodeId = symbolIdToNodeId.get(sym.id);
    if (!parentNodeId || !childNodeId) continue;

    edges.push({
      id: `composition_${sym.id}`,
      shape: "edge",
      zIndex: 1,
      source: parentNodeId,
      target: childNodeId,
      router: "manhattan",
      connector: "rounded",
      attrs: {
        line: {
          stroke: "#43a047",
          strokeWidth: 1.5,
          sourceMarker: {
            name: "diamond",
            width: 14,
            height: 8,
            fill: "#43a047",
          },
          targetMarker: "",
        },
      },
      labels: [],
    });
  }

  // ── Create association edges for ActorUsage children ──
  // Authors of use cases typically connect actors to the use case via a solid line without arrows.
  for (const sym of allSymbols) {
    if (sym.parentId === null) continue;
    if (sym.ruleName !== "ActorUsage" && sym.ruleName !== "StakeholderUsage") continue;

    const parentSym = index.symbols.get(sym.parentId);
    if (!parentSym) continue;

    const parentNodeId = symbolIdToNodeId.get(sym.parentId);
    const childNodeId = symbolIdToNodeId.get(sym.id);
    if (!parentNodeId || !childNodeId) continue;

    edges.push({
      id: `association_${sym.id}`,
      shape: "edge",
      zIndex: 1,
      source: parentNodeId,
      target: childNodeId,
      router: "manhattan",
      connector: "rounded",
      attrs: {
        line: {
          stroke: "#4a4a4a",
          strokeWidth: 1.5,
          strokeDasharray: "4 2", // Dashed to differentiate from hard structural composition
          sourceMarker: "",
          targetMarker: "",
        },
      },
      labels: [],
    });
  }

  // ── Create "typed-by" edges from Usages to their Definitions ──
  // In SysML2, `part engine : Engine` means PartUsage "engine" is typed by
  // PartDefinition "Engine". We scan ALL index entries for ref entries
  // parented to each usage (OwnedFeatureTyping isn't in the indexer config,
  // so it can't be found via childrenOf — we must scan symbols directly,
  // mirroring ScopeResolver.findRefChildren).
  const addedTypingEdges = new Set<string>();

  for (const sym of allSymbols) {
    if (!USAGE_KINDS.has(sym.ruleName)) continue;

    const usageNodeId = symbolIdToNodeId.get(sym.id);
    if (!usageNodeId) continue;

    // Find ref-entry children of this usage (e.g., OwnedFeatureTyping)
    const refChildren = refChildrenByParent.get(sym.id) ?? [];
    for (const refEntry of refChildren) {
      const resolved = resolveEntryTargets(refEntry);
      for (const target of resolved) {
        const defNodeId = symbolIdToNodeId.get(target.id);
        if (!defNodeId || defNodeId === usageNodeId) continue;

        // Skip if the target is a sibling usage (not a definition)
        if (USAGE_KINDS.has(target.ruleName)) continue;

        const edgeKey = `${usageNodeId}->${defNodeId}`;
        if (addedTypingEdges.has(edgeKey)) continue;
        addedTypingEdges.add(edgeKey);

        let finalSource: string | { cell: string; port: string } = usageNodeId;
        if (usageNodeId.includes(".")) {
          const parts = usageNodeId.split(".");

          const port = parts.pop()!;
          finalSource = { cell: parts.join("."), port };
        }

        let finalTarget: string | { cell: string; port: string } = defNodeId;
        if (defNodeId.includes(".")) {
          const parts = defNodeId.split(".");

          const port = parts.pop()!;
          finalTarget = { cell: parts.join("."), port };
        }

        edges.push({
          id: `typing_${sym.id}_${target.id}`,
          shape: "edge",
          zIndex: 1,
          source: finalSource,
          target: finalTarget,
          router: "manhattan",
          connector: "rounded",
          attrs: {
            line: {
              stroke: "#546e7a",
              strokeWidth: 1.5,
              strokeDasharray: "8 4",
              targetMarker: {
                name: "block",
                width: 12,
                height: 8,
              },
            },
          },
          labels: [],
        });

        // Also update the usage node's label to show "name : TypeName"
        const usageNode = nodes.find((n) => n.id === usageNodeId);
        if (usageNode && target.name && sym.name) {
          const typedLabel = `${sym.name} : ${target.name}`;
          if (usageNode.attrs) {
            if (usageNode.attrs["label"]) {
              usageNode.attrs["label"]["text"] = typedLabel;
            }
          }
          const neededWidth = Math.ceil(typedLabel.length * 9.5 + 40);
          if (neededWidth > usageNode.width) {
            usageNode.width = neededWidth;
            if (usageNode.attrs) {
              if (usageNode.attrs["headerBody"] && usageNode.attrs["headerBody"]["d"]) {
                usageNode.attrs["headerBody"]["d"] =
                  `M 0 6 A 6 6 0 0 1 6 0 L ${neededWidth - 6} 0 A 6 6 0 0 1 ${neededWidth} 6 L ${neededWidth} 42 L 0 42 Z`;
              }
              for (const [k, v] of Object.entries(usageNode.attrs)) {
                if ((k === "headerSep" || k.startsWith("sep_")) && typeof v === "object" && v !== null) {
                  v["x2"] = neededWidth;
                }
              }
            }
          }
        }
      }
    }
  }

  const subclassificationRules = opts.subclassificationRules
    ? new Set(opts.subclassificationRules)
    : new Set(["OwnedSubclassification"]);
  const subsettingRules = opts.subsettingRules ? new Set(opts.subsettingRules) : new Set(["OwnedSubsetting"]);
  const redefinitionRules = opts.redefinitionRules ? new Set(opts.redefinitionRules) : new Set(["OwnedRedefinition"]);

  // ── Specialization edges (subclass -> superclass with UML |> hollow triangle) ──
  for (const sym of allSymbols) {
    if (!DEFINITION_KINDS.has(sym.ruleName)) continue;
    const subNodeId = symbolIdToNodeId.get(sym.id);
    if (!subNodeId) continue;

    const refChildren = refChildrenByParent.get(sym.id) ?? [];
    for (const refEntry of refChildren) {
      if (subclassificationRules.has(refEntry.ruleName)) {
        const resolved = resolveEntryTargets(refEntry);
        for (const superDef of resolved) {
          const superNodeId = symbolIdToNodeId.get(superDef.id);
          if (!superNodeId || superNodeId === subNodeId) continue;

          const edgeKey = `specialization_${subNodeId}->${superNodeId}`;
          if (addedTypingEdges.has(edgeKey)) continue;
          addedTypingEdges.add(edgeKey);

          edges.push({
            id: `specialization_${sym.id}_${superDef.id}`,
            shape: "edge",
            zIndex: 1,
            source: subNodeId,
            target: superNodeId,
            router: "port-orthogonal-astar",
            connector: "rounded",
            attrs: {
              line: {
                stroke: "#333333",
                strokeWidth: 1.5,
                targetMarker: {
                  name: "path",
                  d: "M 0 -8 L 14 0 L 0 8 Z",
                  fill: "#ffffff",
                  stroke: "#333333",
                },
              },
            },
            labels: [],
          });
        }
      }
    }
  }

  // ── Subsetting & Redefinition edges (:> and :>>) ──
  for (const sym of allSymbols) {
    if (!USAGE_KINDS.has(sym.ruleName)) continue;
    const usageNodeId = symbolIdToNodeId.get(sym.id);
    if (!usageNodeId) continue;

    const refChildren = refChildrenByParent.get(sym.id) ?? [];
    for (const refEntry of refChildren) {
      if (subsettingRules.has(refEntry.ruleName) || redefinitionRules.has(refEntry.ruleName)) {
        const isRedef = redefinitionRules.has(refEntry.ruleName);
        const resolved = resolveEntryTargets(refEntry);
        for (const target of resolved) {
          const targetNodeId = symbolIdToNodeId.get(target.id);
          if (!targetNodeId || targetNodeId === usageNodeId) continue;

          const edgeKey = `${isRedef ? "redefines" : "subsets"}_${usageNodeId}->${targetNodeId}`;
          if (addedTypingEdges.has(edgeKey)) continue;
          addedTypingEdges.add(edgeKey);

          edges.push({
            id: `${isRedef ? "redefines" : "subsets"}_${sym.id}_${target.id}`,
            shape: "edge",
            zIndex: 1,
            source: usageNodeId,
            target: targetNodeId,
            router: "port-orthogonal-astar",
            connector: "rounded",
            attrs: {
              line: {
                stroke: "#546e7a",
                strokeWidth: 1.5,
                strokeDasharray: "6 3",
                targetMarker: {
                  name: "classic",
                  size: 8,
                },
              },
            },
            labels: [
              {
                attrs: {
                  text: {
                    text: isRedef ? "«redefines»" : "«subsets»",
                    fill: "#546e7a",
                    fontSize: 10,
                  },
                  rect: { fill: "#f5f5f5", stroke: "none", rx: 2, ry: 2 },
                },
                position: { distance: 0.5, offset: 0 },
              },
            ],
          });
        }
      }
    }
  }

  // Compute a bounding coordinate system from node count
  const gridSize = Math.ceil(Math.sqrt(nodes.length));
  const csWidth = Math.max(gridSize * 250, 500);
  const csHeight = Math.max(gridSize * 150, 400);

  // ── Post-process: populate `children` arrays on parent nodes ──
  // X6 requires BOTH parent (on child) and children (on parent) for
  // getChildren() to work. Without this, child stacking in diagram.ts is a no-op.
  const childrenMap = new Map<string, string[]>();
  for (const node of nodes) {
    if (node.parent) {
      const list = childrenMap.get(node.parent) ?? [];
      list.push(node.id);
      childrenMap.set(node.parent, list);
    }
  }
  for (const node of nodes) {
    const kids = childrenMap.get(node.id);
    if (kids && kids.length > 0) {
      node.children = kids;
    }
  }

  // ── Post-process: synthesize initial/final pseudo-state nodes when enabled by projection ──
  if (activeProjection?.synthesizePseudoStates && edges.length > 0) {
    // Analyze edge topology to find states with no incoming/outgoing transitions
    const hasIncoming = new Set<string>();
    const hasOutgoing = new Set<string>();
    for (const edge of edges) {
      const src = typeof edge.source === "string" ? edge.source : edge.source.cell;
      const tgt = typeof edge.target === "string" ? edge.target : edge.target.cell;
      if (src && actualNodeIds.has(src)) hasOutgoing.add(src);
      if (tgt && actualNodeIds.has(tgt)) hasIncoming.add(tgt);
    }

    // States with no incoming transitions get an initial pseudo-state (● → state)
    const noIncoming = [...actualNodeIds].filter((id) => !hasIncoming.has(id));
    if (noIncoming.length > 0) {
      const targetId = noIncoming[0]!; // First unreachable state is the entry point
      const initialId = "__pseudo_initial__";
      const pseudoSize = 20;

      nodes.push({
        id: initialId,
        x: 0,
        y: 0,
        width: pseudoSize,
        height: pseudoSize,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup: [{ tagName: "circle", selector: "body" }],
        attrs: {
          body: {
            r: pseudoSize / 2,
            cx: pseudoSize / 2,
            cy: pseudoSize / 2,
            fill: "#333",
            stroke: "#333",
            strokeWidth: 1,
          },
        },
        shape: "rect",
        ports: { groups: {}, items: [] },
        autoLayout: true,
      });

      // Add edge from initial → first state
      edges.push({
        id: `e_initial_${targetId}`,
        shape: "edge",
        zIndex: 5,
        source: initialId,
        target: targetId,
        attrs: {
          line: {
            stroke: "#333",
            strokeWidth: 1.5,
            targetMarker: { name: "classic", size: 8 },
          },
        },
      });
    }

    // States with no outgoing transitions get a final pseudo-state (state → ◎)
    const noOutgoing = [...actualNodeIds].filter((id) => !hasOutgoing.has(id));
    if (noOutgoing.length > 0) {
      const sourceId = noOutgoing[noOutgoing.length - 1]!; // Last dead-end state
      const finalId = "__pseudo_final__";
      const pseudoSize = 24;

      nodes.push({
        id: finalId,
        x: 0,
        y: 0,
        width: pseudoSize,
        height: pseudoSize,
        angle: 0,
        opacity: 1,
        zIndex: 10,
        markup: [
          { tagName: "circle", selector: "outer" },
          { tagName: "circle", selector: "inner" },
        ],
        attrs: {
          outer: {
            r: pseudoSize / 2,
            cx: pseudoSize / 2,
            cy: pseudoSize / 2,
            fill: "none",
            stroke: "#333",
            strokeWidth: 2,
          },
          inner: {
            r: pseudoSize / 2 - 4,
            cx: pseudoSize / 2,
            cy: pseudoSize / 2,
            fill: "#333",
            stroke: "none",
          },
        },
        shape: "rect",
        ports: { groups: {}, items: [] },
        autoLayout: true,
      });

      // Add edge from last state → final
      edges.push({
        id: `e_final_${sourceId}`,
        shape: "edge",
        zIndex: 5,
        source: sourceId,
        target: finalId,
        attrs: {
          line: {
            stroke: "#333",
            strokeWidth: 1.5,
            targetMarker: { name: "classic", size: 8 },
          },
        },
      });
    }
  }

  // ── Post-process: enrich nodes with source location from the symbol index ──
  // This enables source-line reveal on selection and cross-diagram navigation.
  const nodeIdToSymbolId = new Map<string, SymbolId>();
  for (const [symId, nodeId] of symbolIdToNodeId) {
    nodeIdToSymbolId.set(nodeId, symId);
  }
  for (const node of nodes) {
    const symId = nodeIdToSymbolId.get(node.id);
    if (symId !== undefined) {
      const sym = index.symbols.get(symId);
      if (sym && node.properties) {
        if (typeof sym.startOffset === "number" && typeof sym.endOffset === "number") {
          node.properties.sourceRange = { startOffset: sym.startOffset, endOffset: sym.endOffset };
        }
        node.properties.ruleName = sym.ruleName;
      }
    }
  }

  const availableViews = Object.entries(projectionsMap).map(([id, p]) => ({
    id,
    label: p.label || id,
    description: p.description,
  }));

  // Topological solder dots for multi-connection junctions
  if (opts.solderDots) {
    const nodeMap = new Map<string, PolyglotDiagramNode>(nodes.map((n) => [n.id, n]));
    const portPoints: { x: number; y: number }[] = [];

    for (const n of nodes) {
      if (!n.ports?.items) continue;
      for (const p of n.ports.items) {
        if (p.args && typeof p.args.x === "number" && typeof p.args.y === "number") {
          portPoints.push({ x: (n.x ?? 0) + p.args.x, y: (n.y ?? 0) + p.args.y });
        }
      }
    }

    const resolveEndpoint = (
      endpoint:
        | string
        | {
            cell?: string | undefined;
            port?: string | undefined;
            x?: number | undefined;
            y?: number | undefined;
          }
        | undefined,
    ): { x: number; y: number } | null => {
      if (!endpoint || typeof endpoint === "string") return null;
      if (typeof endpoint.x === "number" && typeof endpoint.y === "number") {
        return { x: endpoint.x, y: endpoint.y };
      }
      if (endpoint.cell) {
        const n = nodeMap.get(endpoint.cell);
        if (!n) return null;
        if (endpoint.port && n.ports?.items) {
          const p = n.ports.items.find((item: X6PortItem) => item.id === endpoint.port);
          if (p?.args && typeof p.args.x === "number" && typeof p.args.y === "number") {
            return { x: (n.x ?? 0) + p.args.x, y: (n.y ?? 0) + p.args.y };
          }
        }
        return { x: (n.x ?? 0) + (n.width ?? 0) / 2, y: (n.y ?? 0) + (n.height ?? 0) / 2 };
      }
      return null;
    };

    const edgePaths = edges
      .map((e) => {
        const src = resolveEndpoint(e.source);
        const tgt = resolveEndpoint(e.target);
        const pts: { x: number; y: number }[] = [];
        if (src) pts.push(src);
        if (e.vertices && e.vertices.length > 0) pts.push(...e.vertices);
        if (tgt) pts.push(tgt);
        return {
          id: e.id,
          points: pts,
          color: e.attrs?.["line"]?.["stroke"] as string | undefined,
        };
      })
      .filter((e) => e.points.length >= 2);

    const dots = computeSolderDots(edgePaths, { cellSize: 40, tolerance: 3.0, portPoints });
    for (const dot of dots) {
      nodes.push(solderDotToDiagramNode(dot));
    }
  }

  // Boundary stem lines for internal ports
  if (opts.stemLines) {
    for (const n of nodes) {
      if (!n.ports?.items || n.ports.items.length === 0) continue;
      const portPoints = n.ports.items
        .filter((p): p is X6PortItem & { args: { x: number; y: number } } =>
          Boolean(p.args && typeof p.args.x === "number" && typeof p.args.y === "number"),
        )
        .map((p) => ({
          id: p.id || "port",
          x: p.args.x,
          y: p.args.y,
          side: p.group as PortSide | undefined,
        }));
      if (portPoints.length === 0) continue;

      const stems = computeStemLines({ id: n.id, x: 0, y: 0, width: n.width, height: n.height }, portPoints);
      for (const stem of stems) {
        edges.push({
          id: stem.id,
          shape: "edge",
          zIndex: 0,
          source: { cell: n.id, port: stem.portId },
          target: { cell: n.id },
          vertices: [{ x: stem.end.x, y: stem.end.y }],
          router: { name: "normal" },
          connector: { name: "normal" },
          attrs: {
            line: {
              stroke: "#94a3b8",
              strokeWidth: 1,
              strokeDasharray: "2 2",
            },
          },
          labels: [],
        });
      }
    }
  }

  // Strict edge sanitization: verify both source and target cell IDs exist in nodes
  const validNodeIdSet = new Set(nodes.map((n) => n.id));
  const sanitizedEdges: PolyglotDiagramEdge[] = [];

  for (const edge of edges) {
    if (typeof edge.source === "string" && edge.source.includes(".")) {
      const parts = edge.source.split(".");
      const p = parts.pop()!;
      const c = parts.join(".");
      edge.source = { cell: c, port: p };
    } else if (typeof edge.source === "object" && edge.source?.cell && edge.source.cell.includes(".")) {
      const parts = edge.source.cell.split(".");
      const p = edge.source.port || parts.pop()!;
      const c = parts.join(".");
      edge.source = { cell: c, port: p };
    }

    if (typeof edge.target === "string" && edge.target.includes(".")) {
      const parts = edge.target.split(".");
      const p = parts.pop()!;
      const c = parts.join(".");
      edge.target = { cell: c, port: p };
    } else if (typeof edge.target === "object" && edge.target?.cell && edge.target.cell.includes(".")) {
      const parts = edge.target.cell.split(".");
      const p = edge.target.port || parts.pop()!;
      const c = parts.join(".");
      edge.target = { cell: c, port: p };
    }

    let srcCell = typeof edge.source === "string" ? edge.source : edge.source?.cell;
    let tgtCell = typeof edge.target === "string" ? edge.target : edge.target?.cell;

    if (srcCell && !validNodeIdSet.has(srcCell)) {
      const numId = srcCell.startsWith("n_") ? srcCell.slice(2) : srcCell;
      const sym = index.symbols.get(numId);
      if (sym?.parentId) {
        const parentNodeId = `n_${sym.parentId}`;
        if (validNodeIdSet.has(parentNodeId)) {
          srcCell = parentNodeId;
          if (typeof edge.source === "object") {
            edge.source.cell = parentNodeId;
          } else {
            edge.source = parentNodeId;
          }
        }
      }
    }
    if (tgtCell && !validNodeIdSet.has(tgtCell)) {
      const numId = tgtCell.startsWith("n_") ? tgtCell.slice(2) : tgtCell;
      const sym = index.symbols.get(numId);
      if (sym?.parentId) {
        const parentNodeId = `n_${sym.parentId}`;
        if (validNodeIdSet.has(parentNodeId)) {
          tgtCell = parentNodeId;
          if (typeof edge.target === "object") {
            edge.target.cell = parentNodeId;
          } else {
            edge.target = parentNodeId;
          }
        }
      }
    }

    // Drop accidental self-loops from remapping (unless intentional state transition)
    if (srcCell === tgtCell && !edge.id.startsWith("TransitionUsage") && !edge.id.startsWith("Transition_")) {
      continue;
    }

    if (srcCell && tgtCell && validNodeIdSet.has(srcCell) && validNodeIdSet.has(tgtCell)) {
      if (typeof edge.source === "object" && edge.source?.port) {
        const srcPortId = (edge.source as { port: string }).port;
        const srcNode = nodes.find((n) => n.id === srcCell);
        const hasPort = srcNode?.ports?.items?.some((p) => p.id === srcPortId);
        if (!hasPort && srcNode) {
          if (!srcNode.ports) srcNode.ports = { groups: {}, items: [] };
          if (!srcNode.ports.items) srcNode.ports.items = [];
          srcNode.ports.items.push({ id: srcPortId, group: "out" });
        }
      }
      if (typeof edge.target === "object" && edge.target?.port) {
        const tgtPortId = (edge.target as { port: string }).port;
        const tgtNode = nodes.find((n) => n.id === tgtCell);
        const hasPort = tgtNode?.ports?.items?.some((p) => p.id === tgtPortId);
        if (!hasPort && tgtNode) {
          if (!tgtNode.ports) tgtNode.ports = { groups: {}, items: [] };
          if (!tgtNode.ports.items) tgtNode.ports.items = [];
          tgtNode.ports.items.push({ id: tgtPortId, group: "in" });
        }
      }
      sanitizedEdges.push(edge);
    }
  }

  return {
    nodes,
    edges: sanitizedEdges,
    coordinateSystem: {
      x: -csWidth / 2,
      y: -csHeight / 2,
      width: csWidth,
      height: csHeight,
      grid: {
        type: "dot",
        x: 10,
        y: 10,
        visible: true,
      },
      axesStyle: {
        visible: false,
      },
      boundsStyle: {
        visible: false,
      },
    },
    diagramBackground: null,
    diagramType,
    layout: activeProjection?.defaultLayout,
    availableViews,
  };
}

// ── Edge Endpoint Resolution ──

function findNodeIdByPathOrName(
  ref: string,
  index: SymbolIndex,
  symbolIdToNodeId: Map<SymbolId, string>,
  scopeParentId: SymbolId | null,
): string | undefined {
  if (!ref) return undefined;

  // 1. Direct ID match in symbolIdToNodeId
  if (symbolIdToNodeId.has(ref)) return symbolIdToNodeId.get(ref);

  // 2. Direct name match in symbolIdToNodeId
  for (const [symId, nodeId] of symbolIdToNodeId.entries()) {
    const sym = index.symbols.get(symId);
    if (sym && sym.name === ref) return nodeId;
  }

  // 3. Dot-separated path match (e.g. "engine.power")
  if (ref.includes(".")) {
    const [partName, portName] = ref.split(".");
    for (const [symId, nodeId] of symbolIdToNodeId.entries()) {
      const sym = index.symbols.get(symId);
      if (sym && sym.name === partName) {
        return `${nodeId}.${portName}`;
      }
    }
  }

  // 4. Port on parent node
  if (scopeParentId) {
    const parentNodeId = symbolIdToNodeId.get(scopeParentId);
    if (parentNodeId) {
      return `${parentNodeId}.${ref}`;
    }
  }

  return ref;
}

/**
 * Resolves the source and target node IDs for an edge symbol.
 *
 * Strategy (in priority order):
 * 0. **Metadata endpoints**: Use edgeSym.metadata.source / target.
 * 1. **Scope graph** (preferred): Walk all descendants of the edge symbol,
 *    find ref-entry children, resolve each via the ScopeResolver to its
 *    target declaration, and map that declaration's ID to a diagram node ID.
 * 2. **Child heuristic**: Use the first two children that map to known nodes.
 * 3. **Sibling heuristic**: Use sibling nodes of the edge's parent scope.
 */
function resolveEdgeEndpoints(
  edgeSym: SymbolEntry,
  index: SymbolIndex,
  symbolIdToNodeId: Map<SymbolId, string>,
  gfxConfig: Record<string, GraphicsConfig>,
  resolver?: ScopeResolver,
): { sourceId: string | undefined; targetId: string | undefined } {
  let sourceId: string | undefined;
  let targetId: string | undefined;

  // Strategy 0: Direct metadata endpoints (e.g. from TransitionUsage or ConnectionUsage)
  if (edgeSym.metadata?.["source"] && edgeSym.metadata?.["target"]) {
    const rawSrc = String(edgeSym.metadata["source"]);
    const rawTgt = String(edgeSym.metadata["target"]);
    sourceId = findNodeIdByPathOrName(rawSrc, index, symbolIdToNodeId, edgeSym.parentId);
    targetId = findNodeIdByPathOrName(rawTgt, index, symbolIdToNodeId, edgeSym.parentId);
    if (sourceId && targetId) return { sourceId, targetId };
  }

  // Strategy 0.5: SysML v2 ConnectionUsage / FlowUsage / FlowConnectionUsage endpoint chaining
  if (
    edgeSym.ruleName === "ConnectionUsage" ||
    edgeSym.ruleName === "FlowUsage" ||
    edgeSym.ruleName === "FlowConnectionUsage" ||
    edgeSym.ruleName === "BindingConnectorAsUsage"
  ) {
    const connKids = index.childrenOf.get(edgeSym.id) ?? [];
    const endpointPaths: string[] = [];
    for (const kidId of connKids) {
      const grandKids = index.childrenOf.get(kidId) ?? [];
      const chainNames = grandKids.map((gkId) => index.symbols.get(gkId)?.name).filter((n): n is string => Boolean(n));
      if (chainNames.length > 0) {
        endpointPaths.push(chainNames.join("."));
      } else {
        const kidSym = index.symbols.get(kidId);
        if (kidSym?.name && kidSym.name !== "OwnedReferenceSubsetting") {
          endpointPaths.push(kidSym.name);
        }
      }
    }
    if (endpointPaths.length >= 2) {
      sourceId = findNodeIdByPathOrName(endpointPaths[0]!, index, symbolIdToNodeId, edgeSym.parentId);
      targetId = findNodeIdByPathOrName(endpointPaths[1]!, index, symbolIdToNodeId, edgeSym.parentId);
      if (sourceId && targetId) return { sourceId, targetId };
    }
  }

  // Strategy 0.6: SysML v2 TransitionUsage endpoint resolution (first -> then)
  if (edgeSym.ruleName === "TransitionUsage") {
    const srcState = edgeSym.metadata?.["first"] ?? edgeSym.metadata?.["source"] ?? edgeSym.name;
    const transKids = index.childrenOf.get(edgeSym.id) ?? [];
    let tgtState = edgeSym.metadata?.["then"] ?? edgeSym.metadata?.["target"];
    if (!tgtState) {
      for (const kidId of transKids) {
        const kid = index.symbols.get(kidId);
        if (kid && (kid.ruleName === "OwnedReferenceSubsetting" || kid.ruleName === "StateUsage")) {
          tgtState = kid.name;
          break;
        }
      }
    }
    if (srcState && tgtState) {
      sourceId = findNodeIdByPathOrName(String(srcState), index, symbolIdToNodeId, edgeSym.parentId);
      targetId = findNodeIdByPathOrName(String(tgtState), index, symbolIdToNodeId, edgeSym.parentId);
      if (sourceId && targetId) return { sourceId, targetId };
    }
  }

  // Strategy 0.7: SysML v2 SatisfyRequirementUsage / VerifyRequirementUsage / RequirementVerificationUsage
  if (
    edgeSym.ruleName === "SatisfyRequirementUsage" ||
    edgeSym.ruleName === "VerifyRequirementUsage" ||
    edgeSym.ruleName === "RequirementVerificationUsage"
  ) {
    const reqName = edgeSym.name;
    const kids = index.childrenOf.get(edgeSym.id) ?? [];
    let partName: string | undefined;
    for (const kidId of kids) {
      const kid = index.symbols.get(kidId);
      if (kid?.name) {
        partName = kid.name;
        break;
      }
    }
    if (reqName && partName) {
      sourceId = findNodeIdByPathOrName(partName, index, symbolIdToNodeId, edgeSym.parentId);
      targetId = findNodeIdByPathOrName(reqName, index, symbolIdToNodeId, edgeSym.parentId);
      if (sourceId && targetId) return { sourceId, targetId };
    }
  }

  // Strategy 1: Scope graph resolution
  if (resolver) {
    const refDescendants = collectRefDescendants(edgeSym.id, index, resolver);
    for (const refEntry of refDescendants) {
      const resolved = resolver.resolve(refEntry);
      for (const target of resolved) {
        const nodeId = symbolIdToNodeId.get(target.id);
        if (!nodeId) continue;
        if (!sourceId) {
          sourceId = nodeId;
        } else if (!targetId && nodeId !== sourceId) {
          targetId = nodeId;
        }
      }
      if (sourceId && targetId) break;
    }
  }

  // Strategy 2: Child heuristic (fallback)
  if (!sourceId || !targetId) {
    const children = index.childrenOf.get(edgeSym.id) ?? [];
    for (const childId of children) {
      const childSym = index.symbols.get(childId);
      if (!childSym) continue;
      const childNodeId = symbolIdToNodeId.get(childSym.id) ?? childSym.name;
      if (!sourceId) {
        sourceId = childNodeId;
      } else if (!targetId) {
        targetId = childNodeId;
      }
    }
  }

  // Strategy 3: Sibling heuristic (last resort)
  if (!sourceId || !targetId) {
    if (edgeSym.parentId !== null) {
      const siblings = index.childrenOf.get(edgeSym.parentId) ?? [];
      const nodeKindSiblings = siblings
        .map((id) => index.symbols.get(id))
        .filter((s): s is SymbolEntry => s !== undefined && gfxConfig[s.ruleName]?.role === "node")
        .map((s) => symbolIdToNodeId.get(s.id) ?? s.name);

      if (nodeKindSiblings.length >= 2) {
        sourceId = sourceId ?? nodeKindSiblings[0];
        targetId = targetId ?? nodeKindSiblings[1];
      }
    }
  }

  return { sourceId, targetId };
}

/**
 * Recursively collects all ref-entry descendants of a symbol.
 * These are the reference nodes (e.g. ConnectorEnd → OwnedReferenceSubsetting)
 * that can be resolved to their target declarations via the scope graph.
 */
function collectRefDescendants(parentId: SymbolId, index: SymbolIndex, resolver: ScopeResolver): SymbolEntry[] {
  const results: SymbolEntry[] = [];
  const childIds = index.childrenOf.get(parentId) ?? [];
  for (const childId of childIds) {
    const child = index.symbols.get(childId);
    if (!child) continue;
    // Check if this child is a reference entry (not a declaration)
    if (!resolver.isDeclaration(child)) {
      results.push(child);
    }
    // Recurse into children (ConnectorEnd → OwnedReferenceSubsetting hierarchy)
    results.push(...collectRefDescendants(childId, index, resolver));
  }
  return results;
}

// ── Template Resolution ──

/**
 * Deeply resolves `{{name}}` template placeholders in an X6 attrs object.
 * Replaces `{{name}}` with the symbol's name, `{{kind}}` with the kind,
 * and `{{compartment}}` with the compartment text (newline-separated attribute names).
 */
function resolveTemplates(attrs: X6Attrs | undefined, sym: SymbolEntry, compartmentText?: string): X6Attrs | undefined {
  if (!attrs) return undefined;
  const result: X6Attrs = {};
  for (const [selector, styles] of Object.entries(attrs)) {
    if (typeof styles === "object" && styles !== null) {
      const resolved: Record<string, X6AttrValue> = {};
      for (const [prop, value] of Object.entries(styles)) {
        if (typeof value === "string") {
          resolved[prop] = value
            .replace(/\{\{name\}\}/g, sym.name ?? "")
            .replace(/\{\{kind\}\}/g, sym.ruleName ?? "")
            .replace(/\{\{compartment\}\}/g, compartmentText ?? "");
        } else {
          resolved[prop] = value;
        }
      }
      result[selector] = resolved;
    } else {
      result[selector] = styles;
    }
  }
  return result;
}

// ── Type Name Resolution ──

/**
 * Resolves the type name for a usage symbol by finding its OwnedFeatureTyping
 * children in the index and resolving them via the scope graph.
 *
 * Falls back to the ref entry's own name (e.g., "Real") when resolution
 * fails (built-in/primitive types that aren't indexed).
 *
 * Returns the first resolved type name, or undefined if no type is found.
 */
function resolveTypeName(
  symbolId: SymbolId,
  index: SymbolIndex,
  resolver?: ScopeResolver,
  typingRules: Set<string> = new Set(["OwnedFeatureTyping", "FeatureTyping"]),
): string | undefined {
  // Strategy 1: Check childrenOf map (fast path if populated)
  const childIds = index.childrenOf.get(symbolId) ?? [];
  for (const childId of childIds) {
    const child = index.symbols.get(childId);
    if (!child) continue;
    if (!typingRules.has(child.ruleName)) continue;

    // Try resolving via scope graph
    if (resolver) {
      const resolved = resolver.resolve(child);
      for (const target of resolved) {
        if (target.name && target.name !== "<anonymous>") {
          return target.name;
        }
      }
    }

    // Fall back to the entry's own name (e.g., "Real", "Integer")
    if (child.name && child.name !== "<anonymous>") {
      return child.name;
    }
  }

  // Strategy 2: Full scan of all symbols (handles cases where childrenOf isn't populated)
  for (const entry of index.symbols.values()) {
    if (entry.parentId !== symbolId) continue;
    if (!typingRules.has(entry.ruleName)) continue;

    // Try resolving via scope graph
    if (resolver) {
      const resolved = resolver.resolve(entry);
      for (const target of resolved) {
        if (target.name && target.name !== "<anonymous>") {
          return target.name;
        }
      }
    }

    // Fall back to the entry's own name
    if (entry.name && entry.name !== "<anonymous>") {
      return entry.name;
    }
  }

  return undefined;
}

const DECL_MODIFIERS = new Set(["parameter", "constant", "input", "output", "flow", "discrete"]);

/**
 * Non-destructive linear scanner extracting optional type and component name
 * from declaration text without regular expression backtracking (immune to ReDoS).
 */
export function extractDeclarationFromText(text: string): { compType?: string; compName?: string } {
  if (!text) return {};

  const maxLen = Math.min(text.length, 1000);
  const words: string[] = [];
  let i = 0;

  while (i < maxLen) {
    const ch = text.charCodeAt(i);
    // [a-zA-Z_]
    if ((ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122) || ch === 95) {
      const start = i;
      while (i < maxLen) {
        const c = text.charCodeAt(i);
        if (
          (c >= 65 && c <= 90) ||
          (c >= 97 && c <= 122) ||
          (c >= 48 && c <= 57) ||
          c === 95 ||
          c === 46 // '.'
        ) {
          i++;
        } else {
          break;
        }
      }
      let word = text.slice(start, i);
      while (word.endsWith(".")) {
        word = word.slice(0, -1);
      }
      if (word.length > 0) {
        words.push(word);
      }
      if (words.length >= 8) break;
    } else {
      i++;
    }
  }

  let idx = 0;
  while (idx < words.length && DECL_MODIFIERS.has(words[idx]!)) {
    idx++;
  }

  if (idx < words.length) {
    if (idx + 1 < words.length) {
      const compType = words[idx]!;
      const compName = words[idx + 1]!.replace(/\..*$/, "");
      return { compType, compName };
    } else {
      const compName = words[idx]!.replace(/\..*$/, "");
      return { compName };
    }
  }

  return {};
}

export interface RawDSLNode {
  id: string;
  typeId?: number | undefined;
  nodePtr?: number | undefined;
  name?: string | undefined;
  label?: string | undefined;
  compType?: string | undefined;
  text?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  rotation?: number | undefined;
  lhs?: string | undefined;
  rhsText?: string | undefined;
  rhs?: string[] | undefined;
  [key: string]: unknown;
}

export interface RawDSLEdge {
  id: string;
  typeId?: number | undefined;
  source?: string | { cell: string; port?: string | undefined } | undefined;
  target?: string | { cell: string; port?: string | undefined } | undefined;
  [key: string]: unknown;
}

export interface DSLNodeConfig {
  shape?: string | undefined;
  role?: string | undefined;
  stereotype?: string | boolean | undefined;
  style?:
    | {
        fill?: string | undefined;
        stroke?: string | undefined;
        strokeWidth?: number | undefined;
        rx?: number | undefined;
        ry?: number | undefined;
        width?: number | undefined;
        height?: number | undefined;
        opacity?: number | undefined;
        textColor?: string | undefined;
      }
    | undefined;
  propertyBindings?: { label?: string | undefined; [key: string]: unknown } | undefined;
  ports?:
    | {
        style?:
          | {
              fill?: string | undefined;
              stroke?: string | undefined;
              size?: number | undefined;
            }
          | undefined;
      }
    | undefined;
  [key: string]: unknown;
}

export interface DSLEdgeConfig {
  style?:
    | {
        router?: string | undefined;
        connector?: string | undefined;
        stroke?: string | undefined;
        strokeWidth?: number | undefined;
      }
    | undefined;
  [key: string]: unknown;
}

export interface DSLDiagramConfig {
  nodes?: Record<string, DSLNodeConfig> | undefined;
  entities?: Record<string, DSLNodeConfig> | undefined;
  edges?: Record<string, DSLEdgeConfig> | undefined;
  connections?: Record<string, DSLEdgeConfig> | undefined;
  projections?: Record<string, PolyglotProjectionConfig> | undefined;
  views?: Record<string, PolyglotProjectionConfig> | undefined;
  layout?: string | undefined;
  [key: string]: unknown;
}

/**
 * Adapts raw AST diagram records and DSL DiagramConfig into full X6-compatible PolyglotDiagramData.
 */
export function buildDiagramFromDSL(
  data: { nodes: RawDSLNode[]; edges: RawDSLEdge[] },
  diagramConfig?: DSLDiagramConfig,
  syntaxNames?: Record<number, string> | string[],
  activeView?: string,
  sourceText?: string,
): PolyglotDiagramData {
  const nodes: PolyglotDiagramNode[] = [];
  const edges: PolyglotDiagramEdge[] = [];

  const rawNodes = data.nodes || [];
  const rawEdges = data.edges || [];

  const getNodeText = (rawNode: RawDSLNode): string => {
    if (rawNode.text) return rawNode.text;
    if (
      sourceText &&
      typeof rawNode.startOffset === "number" &&
      typeof rawNode.endOffset === "number" &&
      rawNode.endOffset > rawNode.startOffset &&
      rawNode.endOffset <= sourceText.length
    ) {
      return sourceText.slice(rawNode.startOffset, rawNode.endOffset);
    }
    return "";
  };

  const configuredNodeRules = new Set(Object.keys(diagramConfig?.nodes || diagramConfig?.entities || {}));
  const configuredEdgeRules = new Set(Object.keys(diagramConfig?.edges || diagramConfig?.connections || {}));

  // Identify container rules (subsystem, group)
  const containerRules = new Set<string>();
  for (const [rName, nCfg] of Object.entries(diagramConfig?.nodes || diagramConfig?.entities || {})) {
    if (nCfg?.shape === "subsystem" || nCfg?.role === "group") {
      containerRules.add(rName);
    }
  }

  // 1. Separate containers and component nodes
  const containerNodes: { rawNode: RawDSLNode; ruleName: string }[] = [];
  const componentNodes: { rawNode: RawDSLNode; ruleName: string }[] = [];
  const componentNameToNodeId = new Map<string, string>();

  const lookupRuleName = (typeId: number | undefined, fallback: string): string => {
    if (typeId !== undefined && syntaxNames) {
      const found = syntaxNames[typeId];
      if (found) return found;
    }
    return fallback;
  };

  for (const rawNode of rawNodes) {
    const ruleName = lookupRuleName(rawNode.typeId, "Node");

    // If nodes are explicitly configured in DSL, ignore non-configured wrapper nodes (e.g. Program)
    if (configuredNodeRules.size > 0 && !configuredNodeRules.has(ruleName)) {
      continue;
    }
    // If this rule is configured as an edge (e.g. Equation), handle it in edge pass
    if (configuredEdgeRules.has(ruleName)) {
      continue;
    }

    if (containerRules.has(ruleName)) {
      containerNodes.push({ rawNode, ruleName });
    } else {
      componentNodes.push({ rawNode, ruleName });
    }
  }

  // 2. Build Container Nodes (e.g. ModelDef)
  for (const { rawNode, ruleName } of containerNodes) {
    const nodeConfig = diagramConfig?.nodes?.[ruleName] || diagramConfig?.entities?.[ruleName];
    const style = nodeConfig?.style || {};
    let containerName = rawNode.name || rawNode.label;
    if (!containerName) {
      const text = getNodeText(rawNode);
      const match = text.match(/\b(?:model|package|block|subsystem|class)\s+([a-zA-Z_][a-zA-Z0-9_]*)/i);
      containerName = match ? match[1]! : `${ruleName} #${rawNode.nodePtr || rawNode.id.replace("node_", "")}`;
    }

    const fill = style.fill || "rgba(30, 41, 59, 0.7)";
    const stroke = style.stroke || "#38bdf8";
    const strokeWidth = style.strokeWidth || 2;
    const rx = style.rx || 8;
    const ry = style.ry || 8;

    const x6Node: PolyglotDiagramNode = {
      id: rawNode.id,
      x: rawNode.x || 0,
      y: rawNode.y || 0,
      width: rawNode.width || 340,
      height: rawNode.height || 200,
      angle: rawNode.rotation || 0,
      opacity: style.opacity !== undefined ? style.opacity : 1,
      zIndex: -1,
      shape: "rect",
      autoLayout: true,
      attrs: {
        body: { fill, stroke, strokeWidth, rx, ry },
        label: {
          text: containerName,
          fill: style.textColor || "#38bdf8",
          fontSize: 13,
          fontWeight: "bold",
          textAnchor: "start",
          textVerticalAnchor: "top",
          refX: 16,
          refY: 16,
        },
      },
      markup: [
        {
          tagName: "rect",
          selector: "body",
          attrs: { fill, stroke, strokeWidth, rx, ry },
        },
        {
          tagName: "text",
          selector: "label",
          textContent: containerName,
          attrs: {
            fill: style.textColor || "#38bdf8",
            fontSize: 13,
            fontWeight: "bold",
            textAnchor: "start",
            textVerticalAnchor: "top",
            refX: 16,
            refY: 16,
          },
        },
      ],
      properties: {
        name: containerName,
        className: ruleName,
        description: containerName,
        parameters: [],
        ruleName,
      },
      data: {
        name: containerName,
        label: containerName,
        ruleName,
      },
    };

    nodes.push(x6Node);
  }

  // 3. Build Component Nodes (e.g. Decl)
  for (const { rawNode, ruleName } of componentNodes) {
    const nodeConfig = diagramConfig?.nodes?.[ruleName] || diagramConfig?.entities?.[ruleName];
    const shape = nodeConfig?.shape || "rect";
    const stereotype =
      typeof nodeConfig?.stereotype === "string"
        ? nodeConfig.stereotype
        : ruleName
          ? `«${ruleName.toLowerCase()}»`
          : "";
    const style = nodeConfig?.style || {};
    let compType = rawNode.compType || "";
    let compName = rawNode.name || "";

    if (!compName) {
      const text = getNodeText(rawNode);
      const decl = extractDeclarationFromText(text);
      if (decl.compName) {
        compType = compType || decl.compType || "";
        compName = decl.compName;
      } else {
        compName = rawNode.label || `${ruleName} #${rawNode.nodePtr || rawNode.id.replace("node_", "")}`;
      }
    }

    componentNameToNodeId.set(compName, rawNode.id);

    let label = `${compName}${compType ? `: ${compType}` : ""}`;
    if (nodeConfig?.propertyBindings?.label && typeof nodeConfig.propertyBindings.label === "string") {
      label = nodeConfig.propertyBindings.label.replace("%name", compName).replace("%type", compType || ruleName);
    }

    // Determine parent container by byte range
    let parentId: string | undefined = undefined;
    for (const { rawNode: parentRaw } of containerNodes) {
      if (
        rawNode.startOffset !== undefined &&
        rawNode.endOffset !== undefined &&
        parentRaw.startOffset !== undefined &&
        parentRaw.endOffset !== undefined &&
        rawNode.startOffset >= parentRaw.startOffset &&
        rawNode.endOffset <= parentRaw.endOffset
      ) {
        parentId = parentRaw.id;
        break;
      }
    }

    const portItems: X6PortItem[] = [];
    if (nodeConfig?.ports) {
      const portStyle = nodeConfig.ports.style || {};
      const portFill = portStyle.fill || style.stroke || "#38bdf8";
      const portStroke = portStyle.stroke || "#ffffff";
      const portSize = portStyle.size || 8;

      portItems.push({
        id: "port_in",
        group: "left",
        attrs: {
          circle: { r: portSize / 2, magnet: true, stroke: portStroke, strokeWidth: 1.5, fill: portFill },
        },
      });
      portItems.push({
        id: "port_out",
        group: "right",
        attrs: {
          circle: { r: portSize / 2, magnet: true, stroke: portStroke, strokeWidth: 1.5, fill: portFill },
        },
      });
    }

    const portGroups: Record<string, X6PortGroup> = {
      left: {
        position: "left",
        label: { position: { name: "left", args: { y: -10 } } },
        attrs: { circle: { magnet: true } },
      },
      right: {
        position: "right",
        label: { position: { name: "right", args: { y: -10 } } },
        attrs: { circle: { magnet: true } },
      },
    };

    const fill = style.fill || "#1e293b";
    const stroke = style.stroke || "#3b82f6";
    const strokeWidth = style.strokeWidth || 2;
    const rx = style.rx || (shape === "pill" ? 18 : 6);
    const ry = style.ry || (shape === "pill" ? 18 : 6);

    const x6Node: PolyglotDiagramNode = {
      id: rawNode.id,
      parent: parentId,
      x: rawNode.x || 0,
      y: rawNode.y || 0,
      width: rawNode.width || Math.ceil(Math.max(style.width || 150, label.length * 9.5 + 40)),
      height: rawNode.height || style.height || 42,
      angle: rawNode.rotation || 0,
      opacity: style.opacity !== undefined ? style.opacity : 1,
      zIndex: 10,
      shape: "rect",
      autoLayout: true,
      attrs: {
        body: { fill, stroke, strokeWidth, rx, ry },
        ...(stereotype
          ? {
              stereotype: {
                text: stereotype,
                fill: "#94a3b8",
                fontSize: 9,
                textAnchor: "middle",
                textVerticalAnchor: "top",
                refX: 0.5,
                refY: 8,
              },
            }
          : {}),
        label: {
          text: label,
          fill: style.textColor || "#f8fafc",
          fontSize: 11,
          fontWeight: 600,
          textAnchor: "middle",
          textVerticalAnchor: "middle",
          refX: 0.5,
          refY: stereotype ? 26 : 0.5,
        },
      },
      markup: [
        {
          tagName: "rect",
          selector: "body",
          attrs: { fill, stroke, strokeWidth, rx, ry },
        },
        ...(stereotype
          ? [
              {
                tagName: "text",
                selector: "stereotype",
                textContent: stereotype,
                attrs: {
                  fill: "#94a3b8",
                  fontSize: 9,
                  textAnchor: "middle",
                  textVerticalAnchor: "top",
                  refX: 0.5,
                  refY: 8,
                },
              },
            ]
          : []),
        {
          tagName: "text",
          selector: "label",
          textContent: label,
          attrs: {
            fill: style.textColor || "#f8fafc",
            fontSize: 11,
            fontWeight: 600,
            textAnchor: "middle",
            textVerticalAnchor: "middle",
            refX: 0.5,
            refY: stereotype ? 26 : 0.5,
          },
        },
      ],
      ports: portItems.length > 0 ? { groups: portGroups, items: portItems } : undefined,
      properties: {
        name: label,
        className: ruleName,
        description: label,
        parameters: [],
        ruleName,
      },
      data: {
        name: label,
        label,
        ruleName,
      },
    };

    nodes.push(x6Node);
  }

  // 4. Build Equations as Directed Edges
  let edgeIdCounter = 0;
  for (const rawNode of rawNodes) {
    const ruleName = lookupRuleName(rawNode.typeId, "Node");
    if (!configuredEdgeRules.has(ruleName)) continue;

    const edgeConfig = diagramConfig?.edges?.[ruleName] || diagramConfig?.connections?.[ruleName];
    const edgeStyle = edgeConfig?.style || {};
    const routerName = edgeStyle.router || "manhattan";
    const connectorName = edgeStyle.connector || "jumpover";
    const stroke = edgeStyle.stroke || "#60a5fa";
    const strokeWidth = edgeStyle.strokeWidth || 2;

    const text = getNodeText(rawNode);
    let lhsText = rawNode.lhs;
    let rhsText = rawNode.rhsText ?? "";
    let rhsIdentifiers: string[] = Array.isArray(rawNode.rhs) ? rawNode.rhs : [];

    if (!lhsText || rhsIdentifiers.length === 0) {
      const eqParts = text.split("=");
      if (eqParts.length >= 2) {
        if (!lhsText) {
          const derMatch = eqParts[0]!.match(/\bder\s*\(\s*([a-zA-Z_][a-zA-Z0-9_.]*)\s*\)/);
          if (derMatch) {
            lhsText = derMatch[1]!;
          } else {
            const lhsMatch = eqParts[0]!.match(/\b([a-zA-Z_][a-zA-Z0-9_.]*)\b/);
            lhsText = lhsMatch ? lhsMatch[1]! : eqParts[0]!.trim();
          }
        }
        if (!rhsText) {
          rhsText = eqParts.slice(1).join("=").replace(/;$/, "").trim();
        }
        if (rhsIdentifiers.length === 0) {
          const rawIds = Array.from(new Set(rhsText.match(/\b[a-zA-Z_][a-zA-Z0-9_]*\b/g) || [])) as string[];
          const keywords = new Set([
            "if",
            "then",
            "else",
            "elseif",
            "time",
            "der",
            "true",
            "false",
            "and",
            "or",
            "not",
            "initial",
            "terminal",
            "sample",
            "pre",
            "edge",
            "change",
            "reinit",
            "sin",
            "cos",
            "tan",
            "asin",
            "acos",
            "atan",
            "atan2",
            "sinh",
            "cosh",
            "tanh",
            "exp",
            "log",
            "log10",
            "sqrt",
            "abs",
            "min",
            "max",
            "mod",
            "rem",
            "floor",
            "ceil",
            "sign",
            "div",
            "noEvent",
            "smooth",
            "cardinality",
            "homotopy",
            "semiLinear",
            "in",
            "out",
            "connect",
          ]);
          rhsIdentifiers = rawIds.filter((id) => !keywords.has(id));
        }
      }
    }

    if (lhsText) {
      const targetNodeId = componentNameToNodeId.get(lhsText);
      if (targetNodeId) {
        for (const rhsId of rhsIdentifiers) {
          const sourceNodeId = componentNameToNodeId.get(rhsId);
          if (sourceNodeId && sourceNodeId !== targetNodeId) {
            edgeIdCounter++;
            const x6Edge: PolyglotDiagramEdge = {
              id: `edge_${rawNode.id}_${sourceNodeId}_${targetNodeId}_${edgeIdCounter}`,
              shape: "edge",
              zIndex: 50,
              source: { cell: sourceNodeId, port: "port_out" },
              target: { cell: targetNodeId, port: "port_in" },
              router: { name: routerName },
              connector: { name: connectorName },
              attrs: {
                line: {
                  stroke,
                  strokeWidth,
                  targetMarker: {
                    name: "classic",
                    size: 6,
                  },
                },
              },
              labels: [
                {
                  attrs: {
                    text: {
                      text: `  ${rhsText}  `,
                      fill: "#cbd5e1",
                      fontSize: 10,
                    },
                    rect: {
                      fill: "#1e293b",
                      stroke: "#334155",
                      strokeWidth: 1,
                      rx: 3,
                      ry: 3,
                    },
                  },
                  position: 0.5,
                },
              ],
            };
            edges.push(x6Edge);
          }
        }
      }
    }
  }

  // 5. Forward any explicit edges if present
  for (const rawEdge of rawEdges) {
    const edgeRuleName = lookupRuleName(rawEdge.typeId, "Edge");
    const edgeConfig = diagramConfig?.edges?.[edgeRuleName] || diagramConfig?.connections?.[edgeRuleName];

    const edgeStyle = edgeConfig?.style || {};
    const routerName = edgeStyle.router || "manhattan";
    const connectorName = edgeStyle.connector || "jumpover";
    const stroke = edgeStyle.stroke || "#60a5fa";
    const strokeWidth = edgeStyle.strokeWidth || 2;

    const x6Edge: PolyglotDiagramEdge = {
      id: rawEdge.id,
      shape: "edge",
      zIndex: 50,
      source:
        typeof rawEdge.source === "string"
          ? rawEdge.source
          : rawEdge.source?.port
            ? { cell: rawEdge.source.cell, port: rawEdge.source.port }
            : (rawEdge.source?.cell ?? ""),
      target:
        typeof rawEdge.target === "string"
          ? rawEdge.target
          : rawEdge.target?.port
            ? { cell: rawEdge.target.cell, port: rawEdge.target.port }
            : (rawEdge.target?.cell ?? ""),
      router: { name: routerName },
      connector: { name: connectorName },
      attrs: {
        line: {
          stroke,
          strokeWidth,
          targetMarker: {
            name: "classic",
            size: 6,
          },
        },
      },
    };

    edges.push(x6Edge);
  }

  return {
    nodes,
    edges,
    coordinateSystem: null,
    diagramBackground: null,
    diagramType: activeView || "All",
    layout:
      diagramConfig?.projections?.[activeView || ""]?.defaultLayout ||
      diagramConfig?.views?.[activeView || ""]?.defaultLayout ||
      diagramConfig?.layout,
  };
}
