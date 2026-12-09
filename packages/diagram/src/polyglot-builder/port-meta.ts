// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DiagramPortDirection, DiagramPortSignature, DiagramPortVariable } from "../port-compatibility.js";
import type {
  GraphicsConfig,
  PolyglotDiagramNode,
  PolyglotDiagramOptions,
  ScopeResolver,
  SymbolEntry,
  SymbolId,
  SymbolIndex,
  X6PortGroup,
} from "./types.js";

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

function makeDefaultPortGroup(side: "left" | "right"): X6PortGroup {
  return {
    position: side,
    attrs: {
      rect: { width: 10, height: 10, x: -5, y: -5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
      circle: { r: 5, fill: "#ffffff", stroke: "#ea580c", strokeWidth: 1.5 },
      text: { fontSize: 10, fill: "#334155" },
    },
    label: {
      position: { name: side, args: { y: -10 } },
    },
  };
}

function ensureDefaultInOutGroups(groups: Record<string, X6PortGroup>, normalizeExistingLabels: boolean): void {
  if (!groups["in"]) {
    groups["in"] = makeDefaultPortGroup("left");
  } else if (normalizeExistingLabels && (!groups["in"].label || !groups["in"].label.position)) {
    groups["in"].label = { position: { name: "left", args: { y: -10 } } };
  }

  if (!groups["out"]) {
    groups["out"] = makeDefaultPortGroup("right");
  } else if (normalizeExistingLabels && (!groups["out"].label || !groups["out"].label.position)) {
    groups["out"].label = { position: { name: "right", args: { y: -10 } } };
  }

  if (normalizeExistingLabels) {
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
  }
}

export function attachChildSymbolPorts(
  allSymbols: SymbolEntry[],
  index: SymbolIndex,
  nodes: PolyglotDiagramNode[],
  symbolIdToNodeId: Map<SymbolId, string>,
  gfxConfig: Record<string, GraphicsConfig>,
  PORT_KINDS: Set<string>,
  STRUCTURAL_KINDS: Set<string>,
  opts: PolyglotDiagramOptions,
  resolver?: ScopeResolver,
): void {
  for (const sym of allSymbols) {
    if (sym.parentId === null) continue;
    if (!PORT_KINDS.has(sym.ruleName) && gfxConfig[sym.ruleName]?.role !== "port") continue;

    const parentSym = index.symbols.get(sym.parentId);
    if (!parentSym) continue;
    // PortDefinition inside a Package/LibraryPackage is a type definition, not a port instance on the package boundary.
    if (
      sym.ruleName === "PortDefinition" &&
      (parentSym.ruleName === "Package" || parentSym.ruleName === "LibraryPackage")
    ) {
      continue;
    }
    const isStructuralParent =
      STRUCTURAL_KINDS.has(parentSym.ruleName) ||
      gfxConfig[parentSym.ruleName]?.role === "node" ||
      gfxConfig[parentSym.ruleName]?.role === "group";
    if (!isStructuralParent) continue;

    const parentNodeId = symbolIdToNodeId.get(sym.parentId);
    if (!parentNodeId) continue;

    const parentNode = nodes.find((n) => n.id === parentNodeId);
    if (!parentNode) continue;

    if (!parentNode.ports) {
      parentNode.ports = { groups: {}, items: [] };
    }

    const groups = parentNode.ports.groups!;
    ensureDefaultInOutGroups(groups, true);

    const portName = sym.name ?? `port_${sym.id}`;
    const portItems = parentNode.ports.items ?? [];

    // Multi-tier semantic causality ladder:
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
}

export function inheritPartUsagePorts(
  allSymbols: SymbolEntry[],
  index: SymbolIndex,
  nodes: PolyglotDiagramNode[],
  symbolIdToNodeId: Map<SymbolId, string>,
  gfxConfig: Record<string, GraphicsConfig>,
  PORT_KINDS: Set<string>,
  refChildrenByParent: Map<SymbolId, SymbolEntry[]>,
  resolveEntryTargets: (refEntry: SymbolEntry) => SymbolEntry[],
): void {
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
    ensureDefaultInOutGroups(groups, false);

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
            group = "in";
          } else if (/(?:^|[a-z0-9_])(?:out|output)$/i.test(portName) || /^out(?:[A-Z0-9_]|$)/.test(portName)) {
            group = "out";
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
}

const EXPLICIT_PORT_DIR_NAME_RE = /(?:^|[a-z0-9_])(?:in|input|out|output)$/i;
const EXPLICIT_PORT_DIR_PREFIX_RE = /^(?:in|out)(?:[A-Z0-9_]|$)/;

/**
 * Places undirected, non-conjugated ports without explicit `in`/`out` names on the
 * `"in"` (left) side when they are targeted by an `"out"` port on another node.
 */
export function alignUndirectedTargetPorts(
  nodes: PolyglotDiagramNode[],
  edges: {
    id: string;
    source: string | { cell: string; port?: string | undefined };
    target: string | { cell: string; port?: string | undefined };
  }[],
): void {
  const nodeMap = new Map<string, PolyglotDiagramNode>(nodes.map((n) => [n.id, n]));

  for (const edge of edges) {
    if (!edge.id.startsWith("ConnectionUsage_")) continue;
    const src = typeof edge.source === "object" ? edge.source : null;
    const tgt = typeof edge.target === "object" ? edge.target : null;
    if (!src?.cell || !src.port || !tgt?.cell || !tgt.port || src.cell === tgt.cell) continue;

    const srcNode = nodeMap.get(src.cell);
    const tgtNode = nodeMap.get(tgt.cell);
    if (!srcNode || !tgtNode) continue;

    const srcPort = srcNode.ports?.items?.find((p) => p.id === src.port);
    const tgtPort = tgtNode.ports?.items?.find((p) => p.id === tgt.port);
    if (!srcPort || !tgtPort) continue;
    if (srcPort.group !== "out" || tgtPort.group !== "out") continue;
    if (tgtPort["direction"] || tgtPort["isConjugated"]) continue;

    const portId = tgtPort.id ?? "";
    if (EXPLICIT_PORT_DIR_NAME_RE.test(portId) || EXPLICIT_PORT_DIR_PREFIX_RE.test(portId)) continue;

    tgtPort.group = "in";
    if (tgtPort.label?.position) {
      tgtPort.label.position.name = "left";
    }
  }
}
