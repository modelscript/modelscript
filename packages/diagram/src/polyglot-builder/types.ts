// SPDX-License-Identifier: AGPL-3.0-or-later

import type { InteractiveBinding } from "../interactive.js";
import type { DiagramPortSignature } from "../port-compatibility.js";
import type { CoordinateSystem } from "../protocol.js";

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

export type SelfAccessor = unknown;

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

export interface CompartmentSection {
  header: string;
  entries: string[];
}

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
  entities?: Record<string, DSLNodeConfig> | undefined;
  connections?: Record<string, DSLEdgeConfig> | undefined;
  projections?: Record<string, PolyglotProjectionConfig> | undefined;
  layout?: string | undefined;
  [key: string]: unknown;
}
