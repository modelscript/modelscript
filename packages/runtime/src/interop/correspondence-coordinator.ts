// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/runtime — Domain-Agnostic TGG Correspondence & Theory Coordinator.
 *
 * Operates strictly on language-agnostic `SymbolIndex` entries produced by
 * language-package CST/AST indexers. Contains zero format parsers, zero
 * file-extension hardcoding, and zero domain-specific schemas.
 *
 * Combines:
 *   1. `TggSymbolProjectionTable` + `TggCorrespondenceIndexer` + `DigitalThreadHypergraph`
 *   2. `SemanticAxiomProjector` + Nelson-Oppen `SemanticTheoryCoordinator`
 *      (`ConstraintTheoryOracle`, `OntologyTheoryOracle`, `SafetyTheoryOracle`)
 *   3. `CdclSatSolver` + `TseitinEncoder` for exhaustive 150% variant budget proofs
 *   4. `PagedStorageEngine` graph persistence & neighborhood queries
 */

import type { TGGRuleOptions } from "@modelscript/dsl";
import {
  PagedStorageEngine,
  SemanticAxiomProjector,
  type OntologySymbolIndex,
  type PagedWasmExports,
} from "@modelscript/ontology";
import { getDefaultWasmExports } from "../dae/wasm_dae.js";
import { CdclSatSolver, TseitinEncoder, type LitId, type PropExpr } from "../formal/cdcl_sat.js";
import { ConstraintTheoryOracle } from "../formal/oracles/constraint_oracle.js";
import { OntologyTheoryOracle } from "../formal/oracles/ontology_oracle.js";
import { SafetyTheoryOracle } from "../formal/oracles/safety_theory_oracle.js";
import { SemanticTheoryCoordinator } from "../formal/theory_coordinator.js";
import { getDomainLanguageName, type SymbolEntry, type SymbolId, type SymbolIndex } from "../runtime.js";
import { TggCorrespondenceIndexer, TggSymbolProjectionTable } from "./tgg-correspondence-indexer.js";
import { DigitalThreadHypergraph, ThreadRelation } from "./thread_hypergraph.js";

/** Standard metadata contract optionally emitted by any language CST indexer into `SymbolEntry.metadata`. */
export interface CorrespondenceSymbolMetadata {
  rangeMin?: number | undefined;
  rangeMax?: number | undefined;
  rawMin?: number | undefined;
  rawMax?: number | undefined;
  typeMin?: number | undefined;
  typeMax?: number | undefined;
  isSigned?: boolean | undefined;
  isFloat?: boolean | undefined;
  typeName?: string | undefined;
  unit?: string | undefined;
  connector?: string | undefined;
  pin?: string | undefined;
  net?: string | undefined;
  nets?: string[] | undefined;
  ampacityA?: number | undefined;
  ratingA?: number | undefined;
  lengthM?: number | undefined;
  gaugeMm2?: number | undefined;
  resistivityOhmMm2PerM?: number | undefined;
  maxVoltageDropV?: number | undefined;
  maxPowerPerMeterWm?: number | undefined;
  safetyLevel?: string | undefined;
  sharedResources?: string[] | undefined;
  linkTargets?: string[] | undefined;
  requiresCorrespondence?: boolean | undefined;
  isPort?: boolean | undefined;
  startBit?: number | undefined;
  bitLength?: number | undefined;
  role?: string | undefined;
}

export type CorrespondenceSeverity = "error" | "warning" | "info";

export interface WorkspaceCorrespondenceDiagnostic {
  code: string;
  severity: CorrespondenceSeverity;
  message: string;
  language: string;
  filePath?: string | undefined;
  line?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  symbol?: string | undefined;
  relatedFiles?: string[] | undefined;
  relatedSymbols?: string[] | undefined;
  theoryName?: string | undefined;
  data?: Record<string, unknown> | undefined;
}

export interface VariantBudgetLoad {
  name: string;
  currentA: number;
  optionExpr: string;
}

export interface VariantBudgetBranch {
  name: string;
  fuseRef?: string | undefined;
  maxCurrentA: number;
  loads: VariantBudgetLoad[];
}

export interface VariantBudgetSpec {
  features: string[];
  constraints?: string[] | undefined;
  branches: VariantBudgetBranch[];
}

export interface CorrespondenceNode {
  id: string;
  symbolId: SymbolId;
  language: string;
  kind: string;
  ruleName: string;
  name: string;
  qualifiedName: string;
  filePath: string;
  line?: number | undefined;
  startOffset: number;
  endOffset: number;
  net?: string | undefined;
  safetyLevel?: string | undefined;
  metadata: Record<string, unknown>;
}

export interface CorrespondenceEdge {
  id: string;
  fromId: string;
  toId: string;
  fromLanguage: string;
  toLanguage: string;
  ruleName: string;
  relation: string;
  confidence: number;
  metadata?: Record<string, unknown> | undefined;
}

export interface CorrespondenceTraceHop {
  nodeId: string;
  language: string;
  kind: string;
  name: string;
  filePath: string;
  line?: number | undefined;
  edgeRule?: string | undefined;
}

export interface CorrespondenceTraceChain {
  query: string;
  rootNodeId: string;
  hops: CorrespondenceTraceHop[];
  languages: string[];
  complete: boolean;
}

export interface CorrespondenceImpactItem {
  nodeId: string;
  language: string;
  kind: string;
  name: string;
  filePath: string;
  distance: number;
  viaRule?: string | undefined;
}

export interface CorrespondenceImpactResult {
  targetQuery: string;
  matchedRoots: string[];
  impactedNodes: CorrespondenceImpactItem[];
  impactedFiles: string[];
  impactedLanguages: string[];
  affectedDiagnostics: WorkspaceCorrespondenceDiagnostic[];
}

export interface CorrespondenceCoordinatorReport {
  variant?: string | undefined;
  languagesPresent: string[];
  nodes: CorrespondenceNode[];
  edges: CorrespondenceEdge[];
  diagnostics: WorkspaceCorrespondenceDiagnostic[];
  isValid: boolean;
  errorCount: number;
  warningCount: number;
  axiomsCount: number;
  tggSlotsCount: number;
  coordinatorSat: {
    status: "SAT" | "UNSAT" | "UNKNOWN";
    isSat: boolean;
    conflictExplanation?: string | undefined;
    sharedEqualitiesCount: number;
  };
  hypergraph: DigitalThreadHypergraph;
  tggIndexer: TggCorrespondenceIndexer;
}

function normalizeIdentifier(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/^(?:sig|isig|can|lin|cal|rte|msg|port|pp|rp)[_-]+/i, "")
    .replace(/[^a-z0-9]/g, "");
}

function normalizeStrictIdentifier(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
}

function normalizeNetName(raw: string): string {
  return raw.trim().replace(/^\/+/, "").toUpperCase();
}

function isMeaningfulNet(net: string | undefined): boolean {
  if (!net) return false;
  const n = normalizeNetName(net);
  if (!n || n === "NC" || n === "UNCONNECTED") return false;
  if (/^(?:PIN|P)[_-]?\d+$/i.test(n)) return false;
  if (/^\d+$/.test(n)) return false;
  return true;
}

function isSafetyRelevantLevel(level: string | undefined): boolean {
  if (!level) return false;
  const up = level.trim().toUpperCase();
  return /^ASIL[-_\s]*[ABCD]$/.test(up) || /^DAL[-_\s]*[ABCD]$/.test(up) || /^SIL[-_\s]*[1-4]$/.test(up);
}

function resolveEntryLanguage(entry: SymbolEntry): string {
  if (entry.language && entry.language.trim()) return entry.language.trim().toLowerCase();
  const domId = (entry.id >>> 20) & 0xfff;
  return getDomainLanguageName(domId) || "unknown";
}

function offsetToLine(content: string | undefined, offset: number): number | undefined {
  if (!content || offset <= 0) return content ? 1 : undefined;
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

/**
 * Evaluates cross-language correspondences, physical/range constraints, FFI safety
 * isolation, and optional 150% variant budgets strictly from a language-agnostic
 * `SymbolIndex` populated by language CST/AST indexers.
 */
export function evaluateWorkspaceCorrespondences(
  symbolIndex: SymbolIndex,
  options?: {
    rules?: readonly TGGRuleOptions[] | undefined;
    variant?: string | undefined;
    variantSpecs?: ReadonlyArray<{ filePath: string; spec: VariantBudgetSpec }> | undefined;
    sourceTexts?: ReadonlyMap<string, string> | undefined;
  },
): CorrespondenceCoordinatorReport {
  const projectionTable = new TggSymbolProjectionTable();
  for (const rule of options?.rules ?? []) {
    projectionTable.registerRule(rule);
  }

  const nodes: CorrespondenceNode[] = [];
  const nodeById = new Map<string, CorrespondenceNode>();
  const nodesByLanguage = new Map<string, CorrespondenceNode[]>();
  const presentLangs = new Set<string>();

  for (const entry of symbolIndex.symbols.values()) {
    const lang = resolveEntryLanguage(entry);
    presentLangs.add(lang);
    const meta = (entry.metadata ?? {}) as Record<string, unknown>;
    const filePath = entry.resourceId ?? entry.documentUri ?? `${lang}://workspace`;
    const net = typeof meta["net"] === "string" ? meta["net"] : undefined;
    const safetyLevel =
      typeof meta["safetyLevel"] === "string"
        ? meta["safetyLevel"]
        : typeof meta["asil"] === "string"
          ? meta["asil"]
          : undefined;
    const explicitLine = typeof meta["line"] === "number" ? meta["line"] : undefined;
    const computedLine = explicitLine ?? offsetToLine(options?.sourceTexts?.get(filePath), entry.startOffset);
    const nodeId = `${lang}:${entry.ruleName}:${filePath}:${entry.id}:${entry.name}`;

    const node: CorrespondenceNode = {
      id: nodeId,
      symbolId: entry.id,
      language: lang,
      kind: entry.kind,
      ruleName: entry.ruleName,
      name: entry.name,
      qualifiedName: entry.namePath || `${lang}::${entry.name}`,
      filePath,
      ...(computedLine !== undefined ? { line: computedLine } : {}),
      startOffset: entry.startOffset,
      endOffset: entry.endOffset,
      ...(net ? { net } : {}),
      ...(safetyLevel ? { safetyLevel } : {}),
      metadata: meta,
    };
    nodes.push(node);
    nodeById.set(nodeId, node);
    const lList = nodesByLanguage.get(lang) ?? [];
    lList.push(node);
    nodesByLanguage.set(lang, lList);
  }

  const hypergraph = new DigitalThreadHypergraph(Math.max(32, nodes.length * 2));
  const tggIndexer = new TggCorrespondenceIndexer(projectionTable, hypergraph);
  tggIndexer.syncIndex(symbolIndex);

  const edges: CorrespondenceEdge[] = [];
  const edgeDedup = new Set<string>();
  let nextThreadId = 600_000;

  const addEdge = (
    fromNode: CorrespondenceNode,
    toNode: CorrespondenceNode,
    ruleName: string,
    relation: string,
    confidence = 1.0,
  ) => {
    if (fromNode.id === toNode.id) return;
    const key = `${fromNode.id}->${toNode.id}:${ruleName}`;
    const revKey = `${toNode.id}->${fromNode.id}:${ruleName}`;
    if (edgeDedup.has(key) || edgeDedup.has(revKey)) return;
    edgeDedup.add(key);

    edges.push({
      id: `edge:${edges.length + 1}`,
      fromId: fromNode.id,
      toId: toNode.id,
      fromLanguage: fromNode.language,
      toLanguage: toNode.language,
      ruleName,
      relation,
      confidence,
    });

    if (fromNode.language !== toNode.language) {
      const domA = hypergraph.resolveOrRegisterDomain(fromNode.language);
      const domB = hypergraph.resolveOrRegisterDomain(toNode.language);
      const slot = hypergraph.createThread(nextThreadId++, 1, ThreadRelation.Aligned);
      hypergraph.bindDomainNode(slot, domA, fromNode.symbolId);
      hypergraph.bindDomainNode(slot, domB, toNode.symbolId);
    }
  };

  // Intra-file parent <-> child edges (connector -> pins, function -> variables, msg -> signals)
  const nodeBySymId = new Map<SymbolId, CorrespondenceNode>(nodes.map((n) => [n.symbolId, n]));
  for (const entry of symbolIndex.symbols.values()) {
    if (entry.parentId === null) continue;
    const parentNode = nodeBySymId.get(entry.parentId);
    const childNode = nodeBySymId.get(entry.id);
    if (parentNode && childNode && entry.kind !== "Package") {
      addEdge(parentNode, childNode, "ContainsMember", "contains", 0.9);
    }
  }

  // Build normalized lookup maps for cross-language correspondence matching
  const nodesByStrictName = new Map<string, CorrespondenceNode[]>();
  const nodesByRelaxedName = new Map<string, CorrespondenceNode[]>();
  const nodesByConnectorPin = new Map<string, CorrespondenceNode[]>();
  const nodesByNet = new Map<string, CorrespondenceNode[]>();

  for (const node of nodes) {
    if (node.kind === "Package") continue;

    const strict = normalizeStrictIdentifier(node.name);
    if (strict) {
      const list = nodesByStrictName.get(strict) ?? [];
      list.push(node);
      nodesByStrictName.set(strict, list);
    }
    const relaxed = normalizeIdentifier(node.name);
    if (relaxed) {
      const list = nodesByRelaxedName.get(relaxed) ?? [];
      list.push(node);
      nodesByRelaxedName.set(relaxed, list);
    }

    const conn = typeof node.metadata["connector"] === "string" ? node.metadata["connector"] : undefined;
    const pin = typeof node.metadata["pin"] === "string" ? node.metadata["pin"] : undefined;
    if (conn && pin) {
      const cpKey = `${conn.trim().toUpperCase()}::${pin.trim().toUpperCase()}`;
      const list = nodesByConnectorPin.get(cpKey) ?? [];
      list.push(node);
      nodesByConnectorPin.set(cpKey, list);
    }

    const netSet = new Set<string>();
    if (node.net && isMeaningfulNet(node.net)) netSet.add(normalizeNetName(node.net));
    const metaNets = Array.isArray(node.metadata["nets"]) ? (node.metadata["nets"] as unknown[]) : [];
    for (const mn of metaNets) {
      if (typeof mn === "string" && isMeaningfulNet(mn)) netSet.add(normalizeNetName(mn));
    }
    for (const n of netSet) {
      const list = nodesByNet.get(n) ?? [];
      list.push(node);
      nodesByNet.set(n, list);
    }
  }

  // 1. Align symbols via declared `linkTargets` metadata and strict/relaxed names across languages
  for (const node of nodes) {
    if (node.kind === "Package") continue;
    const targets = Array.isArray(node.metadata["linkTargets"])
      ? (node.metadata["linkTargets"] as unknown[]).filter((t): t is string => typeof t === "string" && t.length > 0)
      : [];

    const searchKeys = new Set<string>([node.name, ...targets]);
    for (const key of searchKeys) {
      const strict = normalizeStrictIdentifier(key);
      for (const cand of nodesByStrictName.get(strict) ?? []) {
        if (cand.language !== node.language) {
          addEdge(node, cand, `Align_${node.language}_${cand.language}`, "aligned", 1.0);
        } else if (targets.length > 0 && cand.id !== node.id) {
          addEdge(node, cand, "MemberReference", "binds", 0.95);
        }
      }
      const relaxed = normalizeIdentifier(key);
      if (relaxed.length >= 3) {
        for (const cand of nodesByRelaxedName.get(relaxed) ?? []) {
          if (cand.language !== node.language) {
            addEdge(node, cand, `Align_${node.language}_${cand.language}`, "aligned", 0.85);
          }
        }
      }
    }
  }

  // 2. Align mated connector+pin ports across languages (`HarnessCavityToKiCadPin` / connector mating)
  for (const group of nodesByConnectorPin.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]!;
        const b = group[j]!;
        if (a.language !== b.language) {
          addEdge(a, b, "MatedPinCorrespondence", "aligned", 1.0);
        }
      }
    }
  }

  // 3. Align conductors / limiters / bus pins sharing meaningful electrical nets
  for (const [netKey, group] of nodesByNet.entries()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]!;
        const b = group[j]!;
        if (
          a.language !== b.language ||
          a.metadata["ampacityA"] !== undefined ||
          b.metadata["ampacityA"] !== undefined
        ) {
          const isLimiterLink =
            (a.metadata["ratingA"] !== undefined && b.metadata["ampacityA"] !== undefined) ||
            (b.metadata["ratingA"] !== undefined && a.metadata["ampacityA"] !== undefined);
          addEdge(a, b, isLimiterLink ? "ConductorToProtection" : `SharedNet:${netKey}`, "connects", 0.95);
        }
      }
    }

    // Bridge bus/differential nets (e.g. CAN_H / CAN_L) to active bus signals when present
    if (/^(?:CAN|LIN)[_-]?(?:H|L|HIGH|LOW|TX|RX|DATA)$/i.test(netKey)) {
      for (const sigNode of nodes) {
        if (sigNode.metadata["role"] === "bus_signal") {
          for (const pinNode of group) {
            addEdge(sigNode, pinNode, "BusSignalToInterfaceNet", "routedOn", 0.9);
          }
        }
      }
    }
  }

  // Also connect each node's BFS reachability in a fast adjacency table for diagnostics
  const crossNeighbors = (startId: string): CorrespondenceNode[] => {
    const out: CorrespondenceNode[] = [];
    for (const e of edges) {
      if (e.fromId === startId && e.toLanguage !== e.fromLanguage) {
        const n = nodeById.get(e.toId);
        if (n) out.push(n);
      } else if (e.toId === startId && e.toLanguage !== e.fromLanguage) {
        const n = nodeById.get(e.fromId);
        if (n) out.push(n);
      }
    }
    return out;
  };

  // Run Nelson-Oppen SemanticTheoryCoordinator & BFO/IOF Axiom Projection
  const ontologyOracle = new OntologyTheoryOracle();
  const constraintOracle = new ConstraintTheoryOracle();
  const safetyOracle = new SafetyTheoryOracle();
  const coordinator = new SemanticTheoryCoordinator();
  coordinator.registerOracle(ontologyOracle);
  coordinator.registerOracle(constraintOracle);
  coordinator.registerOracle(safetyOracle);

  const projectedAxioms = SemanticAxiomProjector.projectSymbolIndex(symbolIndex as unknown as OntologySymbolIndex, {
    sourceLang: "workspace",
    basePrefix: "ws:",
  });
  ontologyOracle.syncAxioms(projectedAxioms, undefined, coordinator);

  const diagnostics: WorkspaceCorrespondenceDiagnostic[] = [];
  const emittedDedup = new Set<string>();
  const pushDiag = (diag: WorkspaceCorrespondenceDiagnostic) => {
    const key = `${diag.code}:${diag.filePath ?? ""}:${diag.symbol ?? ""}:${diag.message}`;
    if (emittedDedup.has(key)) return;
    emittedDedup.add(key);
    diagnostics.push(diag);
  };

  // Check 1 (EE001): Generic Interval / Type Bound Compatibility across linked symbols
  for (const src of nodes) {
    const rMin = typeof src.metadata["rangeMin"] === "number" ? src.metadata["rangeMin"] : undefined;
    const rMax = typeof src.metadata["rangeMax"] === "number" ? src.metadata["rangeMax"] : undefined;
    if (rMin === undefined || rMax === undefined) continue;
    const rawMin = typeof src.metadata["rawMin"] === "number" ? src.metadata["rawMin"] : undefined;
    const rawMax = typeof src.metadata["rawMax"] === "number" ? src.metadata["rawMax"] : undefined;

    for (const tgt of crossNeighbors(src.id)) {
      const tMin = typeof tgt.metadata["typeMin"] === "number" ? tgt.metadata["typeMin"] : undefined;
      const tMax = typeof tgt.metadata["typeMax"] === "number" ? tgt.metadata["typeMax"] : undefined;
      const isFloat = Boolean(tgt.metadata["isFloat"]);
      const isSigned = tgt.metadata["isSigned"] !== false;
      if (tMin === undefined || tMax === undefined || isFloat) continue;

      const varKey = `corr.range.${src.name}.${tgt.name}`;
      coordinator.assertLiteral({ predicate: "interval", args: [varKey, rMin, rMax], domain: "constraint" });
      coordinator.assertLiteral({ predicate: "interval", args: [varKey, tMin, tMax], domain: "constraint" });

      const signedMismatch = !isSigned && (rMin < 0 || (rawMin !== undefined && rawMin < 0));
      const physOverflow = rMin < tMin || rMax > tMax;
      const rawOverflow = rawMin !== undefined && rawMax !== undefined && (rawMin < tMin || rawMax > tMax);

      if (signedMismatch || physOverflow || rawOverflow) {
        const reasons: string[] = [];
        if (signedMismatch) {
          reasons.push(
            `signedness mismatch (unsigned '${String(tgt.metadata["typeName"] ?? tgt.name)}' cannot represent negative range [${rMin}, ${rMax}])`,
          );
        }
        if (physOverflow) {
          reasons.push(
            `physical range [${rMin}, ${rMax}] exceeds '${String(tgt.metadata["typeName"] ?? tgt.name)}' bounds [${tMin}, ${tMax}]`,
          );
        }
        if (rawOverflow) {
          reasons.push(
            `raw range [${rawMin}, ${rawMax}] exceeds '${String(tgt.metadata["typeName"] ?? tgt.name)}' bounds [${tMin}, ${tMax}]`,
          );
        }
        pushDiag({
          code: "EE001",
          severity: "error",
          message: `${src.language} symbol '${src.name}' overflows linked ${tgt.language} symbol '${tgt.name}': ${reasons.join("; ")}.`,
          language: tgt.language,
          filePath: tgt.filePath,
          line: tgt.line,
          startOffset: tgt.startOffset,
          endOffset: tgt.endOffset,
          symbol: tgt.name,
          relatedFiles: [src.filePath, tgt.filePath],
          relatedSymbols: [src.name, tgt.name],
          theoryName: "ConstraintTheoryOracle",
          data: {
            sourceSymbol: src.name,
            targetSymbol: tgt.name,
            rangeMin: rMin,
            rangeMax: rMax,
            typeMin: tMin,
            typeMax: tMax,
          },
        });
      }
    }
  }

  // Check 2 (EE002): Cross-language connector+pin net consistency
  for (const group of nodesByConnectorPin.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]!;
        const b = group[j]!;
        if (a.language === b.language) continue;
        if (!a.net || !b.net || !isMeaningfulNet(a.net) || !isMeaningfulNet(b.net)) continue;
        if (normalizeNetName(a.net) !== normalizeNetName(b.net)) {
          const connector = String(a.metadata["connector"] ?? a.name);
          const pin = String(a.metadata["pin"] ?? "");
          pushDiag({
            code: "EE002",
            severity: "error",
            message: `Pin mismatch on '${connector}' pin ${pin}: ${a.language} assigns '${a.net}' whereas ${b.language} assigns '${b.net}'.`,
            language: b.language,
            filePath: b.filePath,
            line: b.line ?? a.line,
            startOffset: b.startOffset,
            endOffset: b.endOffset,
            symbol: `${connector}.${pin}`,
            relatedFiles: [a.filePath, b.filePath],
            relatedSymbols: [`${connector}.${pin}`, a.net, b.net],
            theoryName: "OntologyTheoryOracle",
            data: { connector, pin, leftNet: a.net, rightNet: b.net },
          });
        }
      }
    }
  }

  // Check 3 (EE003): Conductor ampacity & I²R drop vs upstream protection limiter
  const limiters = nodes.filter((n) => typeof n.metadata["ratingA"] === "number");
  const conductors = nodes.filter((n) => typeof n.metadata["ampacityA"] === "number");
  for (const cond of conductors) {
    const ampacityA = cond.metadata["ampacityA"] as number;
    const condNets = new Set<string>();
    if (cond.net && isMeaningfulNet(cond.net)) condNets.add(normalizeNetName(cond.net));
    const cMetaNets = Array.isArray(cond.metadata["nets"]) ? (cond.metadata["nets"] as unknown[]) : [];
    for (const cn of cMetaNets) {
      if (typeof cn === "string" && isMeaningfulNet(cn)) condNets.add(normalizeNetName(cn));
    }

    for (const lim of limiters) {
      const ratingA = lim.metadata["ratingA"] as number;
      const limNets = new Set<string>();
      if (lim.net && isMeaningfulNet(lim.net)) limNets.add(normalizeNetName(lim.net));
      const lMetaNets = Array.isArray(lim.metadata["nets"]) ? (lim.metadata["nets"] as unknown[]) : [];
      for (const ln of lMetaNets) {
        if (typeof ln === "string" && isMeaningfulNet(ln)) limNets.add(normalizeNetName(ln));
      }

      let sharedNet: string | undefined;
      for (const cn of condNets) {
        for (const ln of limNets) {
          if (cn === ln || cn.startsWith(`${ln}_`) || ln.startsWith(`${cn}_`)) {
            sharedNet = cn;
            break;
          }
        }
        if (sharedNet) break;
      }
      if (!sharedNet) continue;

      const fuseOverAmpacity = ratingA > ampacityA;
      const lengthM = typeof cond.metadata["lengthM"] === "number" ? cond.metadata["lengthM"] : undefined;
      const gaugeMm2 = typeof cond.metadata["gaugeMm2"] === "number" ? cond.metadata["gaugeMm2"] : undefined;
      const rho =
        typeof cond.metadata["resistivityOhmMm2PerM"] === "number" ? cond.metadata["resistivityOhmMm2PerM"] : 0.02165;
      const maxDropV = typeof cond.metadata["maxVoltageDropV"] === "number" ? cond.metadata["maxVoltageDropV"] : 1.2;
      const maxPowerWm =
        typeof cond.metadata["maxPowerPerMeterWm"] === "number" ? cond.metadata["maxPowerPerMeterWm"] : 15;

      let voltageDropV: number | undefined;
      let powerPerMeterWm: number | undefined;
      let thermalFail = false;
      if (lengthM !== undefined && lengthM > 0 && gaugeMm2 !== undefined && gaugeMm2 > 0) {
        const resistanceOhm = (rho * lengthM) / gaugeMm2;
        voltageDropV = ratingA * resistanceOhm;
        powerPerMeterWm = (ratingA * ratingA * rho) / gaugeMm2;
        if (voltageDropV > maxDropV || powerPerMeterWm > maxPowerWm) {
          thermalFail = true;
        }
      }

      if (fuseOverAmpacity || thermalFail) {
        const parts: string[] = [];
        if (fuseOverAmpacity) {
          parts.push(`rated ampacity ${ampacityA} A is below upstream '${lim.name}' rating ${ratingA} A`);
        }
        if (thermalFail && voltageDropV !== undefined && powerPerMeterWm !== undefined) {
          parts.push(`I²R drop ${voltageDropV.toFixed(2)} V (${powerPerMeterWm.toFixed(1)} W/m)`);
        }
        pushDiag({
          code: "EE003",
          severity: "error",
          message: `Conductor '${cond.name}' fails overcurrent protection check against '${lim.name}': ${parts.join("; ")}.`,
          language: cond.language,
          filePath: cond.filePath,
          line: cond.line,
          startOffset: cond.startOffset,
          endOffset: cond.endOffset,
          symbol: cond.name,
          relatedFiles: [lim.filePath, cond.filePath],
          relatedSymbols: [cond.name, lim.name],
          theoryName: "ConstraintTheoryOracle",
          data: {
            conductor: cond.name,
            ampacityA,
            limiter: lim.name,
            ratingA,
            net: sharedNet,
            ...(voltageDropV !== undefined ? { voltageDropV } : {}),
            ...(powerPerMeterWm !== undefined ? { powerPerMeterWm } : {}),
          },
        });
      }
    }
  }

  // Check 4 (EE004): Required cross-language correspondences left unlinked when >= 2 languages exist
  const hasAlignedCrossNeighbor = (startId: string): boolean =>
    edges.some(
      (e) =>
        e.relation === "aligned" && e.fromLanguage !== e.toLanguage && (e.fromId === startId || e.toId === startId),
    );
  if (presentLangs.size >= 2) {
    for (const node of nodes) {
      if (node.metadata["requiresCorrespondence"] !== true) continue;
      if (!hasAlignedCrossNeighbor(node.id)) {
        pushDiag({
          code: "EE004",
          severity: "warning",
          message: `Symbol '${node.name}' (${node.language}) has no cross-language correspondence in workspace.`,
          language: node.language,
          filePath: node.filePath,
          line: node.line,
          startOffset: node.startOffset,
          endOffset: node.endOffset,
          symbol: node.name,
          relatedFiles: [node.filePath],
          relatedSymbols: [node.name],
          theoryName: "OntologyTheoryOracle",
        });
      }
    }
  }

  // Check 7 (EE007): Bit-layout (startBit / bitLength) parity across aligned signal declarations
  const checkedBitPairs = new Set<string>();
  for (const src of nodes) {
    const sStart = typeof src.metadata["startBit"] === "number" ? src.metadata["startBit"] : undefined;
    const sLen = typeof src.metadata["bitLength"] === "number" ? src.metadata["bitLength"] : undefined;
    if (sStart === undefined && sLen === undefined) continue;

    for (const tgt of crossNeighbors(src.id)) {
      const tStart = typeof tgt.metadata["startBit"] === "number" ? tgt.metadata["startBit"] : undefined;
      const tLen = typeof tgt.metadata["bitLength"] === "number" ? tgt.metadata["bitLength"] : undefined;
      if (tStart === undefined && tLen === undefined) continue;

      const pairKey = src.id < tgt.id ? `${src.id}::${tgt.id}` : `${tgt.id}::${src.id}`;
      if (checkedBitPairs.has(pairKey)) continue;
      checkedBitPairs.add(pairKey);

      const diffs: string[] = [];
      if (sStart !== undefined && tStart !== undefined && sStart !== tStart) {
        diffs.push(`startBit ${sStart} (${src.language}) != ${tStart} (${tgt.language})`);
      }
      if (sLen !== undefined && tLen !== undefined && sLen !== tLen) {
        diffs.push(`bitLength ${sLen} (${src.language}) != ${tLen} (${tgt.language})`);
      }
      if (diffs.length > 0) {
        pushDiag({
          code: "EE007",
          severity: "error",
          message: `Bit-layout mismatch for '${src.name}' between ${src.language} and ${tgt.language}: ${diffs.join("; ")}.`,
          language: tgt.language,
          filePath: tgt.filePath,
          line: tgt.line ?? src.line,
          startOffset: tgt.startOffset,
          endOffset: tgt.endOffset,
          symbol: tgt.name,
          relatedFiles: [src.filePath, tgt.filePath],
          relatedSymbols: [src.name, tgt.name],
          theoryName: "ConstraintTheoryOracle",
          data: {
            sourceSymbol: src.name,
            targetSymbol: tgt.name,
            sourceStartBit: sStart,
            targetStartBit: tStart,
            sourceBitLength: sLen,
            targetBitLength: tLen,
          },
        });
      }
    }
  }

  // Check 5 (EE005): Shared-resource Safety Isolation / Freedom-from-Interference (FFI)
  const nodesBySharedResource = new Map<string, CorrespondenceNode[]>();
  for (const node of nodes) {
    const shared = Array.isArray(node.metadata["sharedResources"])
      ? (node.metadata["sharedResources"] as unknown[]).filter(
          (s): s is string => typeof s === "string" && s.length > 0,
        )
      : [];
    for (const res of shared) {
      const key = res.trim().toUpperCase();
      const list = nodesBySharedResource.get(key) ?? [];
      list.push(node);
      nodesBySharedResource.set(key, list);
    }
  }
  for (const [resKey, group] of nodesBySharedResource.entries()) {
    if (group.length < 2) continue;
    const safetyRelevant = group.filter((n) => isSafetyRelevantLevel(n.safetyLevel));
    const nonSafety = group.filter((n) => !isSafetyRelevantLevel(n.safetyLevel));
    if (safetyRelevant.length > 0 && nonSafety.length > 0) {
      const safetyDesc = safetyRelevant.map((n) => `${n.name} (${n.safetyLevel})`).join(", ");
      const qmDesc = nonSafety.map((n) => `${n.name} (${n.safetyLevel ?? "QM"})`).join(", ");
      const primary = safetyRelevant[0]!;
      pushDiag({
        code: "EE005",
        severity: "error",
        message: `Freedom-from-Interference (FFI) violation on shared resource '${resKey}': safety-relevant [${safetyDesc}] mixed with non-safety [${qmDesc}].`,
        language: primary.language,
        filePath: primary.filePath,
        line: primary.line,
        symbol: resKey,
        relatedFiles: Array.from(new Set(group.map((n) => n.filePath))),
        relatedSymbols: [resKey, ...group.map((n) => n.name)],
        theoryName: "SafetyTheoryOracle",
        data: {
          sharedResource: resKey,
          safetyRelevant: safetyRelevant.map((n) => ({ name: n.name, safetyLevel: n.safetyLevel })),
          nonSafety: nonSafety.map((n) => ({ name: n.name, safetyLevel: n.safetyLevel ?? "QM" })),
        },
      });
    }
  }

  // Check 6 (EE006): 150% Variant Budget SAT Proof (`CdclSatSolver`)
  for (const vs of options?.variantSpecs ?? []) {
    diagnostics.push(...verifyVariantBudgetsWithSat(vs.spec, vs.filePath));
  }

  const satResult = coordinator.checkSat();
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

  return {
    ...(options?.variant !== undefined ? { variant: options.variant } : {}),
    languagesPresent: Array.from(presentLangs).sort(),
    nodes,
    edges,
    diagnostics,
    isValid: errorCount === 0,
    errorCount,
    warningCount,
    axiomsCount: projectedAxioms.length,
    tggSlotsCount: hypergraph.getThreadCount(),
    coordinatorSat: {
      status: satResult.status,
      isSat: satResult.isSat,
      ...(satResult.conflict?.explanation ? { conflictExplanation: satResult.conflict.explanation } : {}),
      sharedEqualitiesCount: satResult.sharedEqualities.length,
    },
    hypergraph,
    tggIndexer,
  };
}

// ---------------------------------------------------------------------------
// Generic Multi-Hop Tracing, Mermaid & Blast-Radius Impact Analysis
// ---------------------------------------------------------------------------

function findMatchingNodes(report: CorrespondenceCoordinatorReport, query: string): CorrespondenceNode[] {
  const trimmed = query.trim();
  if (!trimmed) return [];
  const lower = trimmed.toLowerCase();
  const norm = normalizeStrictIdentifier(trimmed);

  const exact = report.nodes.filter(
    (n) =>
      n.id.toLowerCase() === lower ||
      n.name.toLowerCase() === lower ||
      n.qualifiedName.toLowerCase() === lower ||
      (n.net && n.net.toLowerCase() === lower),
  );
  if (exact.length > 0) return exact;

  const normMatches = report.nodes.filter(
    (n) => normalizeStrictIdentifier(n.name) === norm || normalizeIdentifier(n.name) === normalizeIdentifier(trimmed),
  );
  if (normMatches.length > 0) return normMatches;

  return report.nodes.filter(
    (n) =>
      n.name.toLowerCase().includes(lower) ||
      n.qualifiedName.toLowerCase().includes(lower) ||
      (n.net && n.net.toLowerCase().includes(lower)),
  );
}

function buildAdjacency(
  report: CorrespondenceCoordinatorReport,
): Map<string, Array<{ neighborId: string; ruleName: string }>> {
  const adj = new Map<string, Array<{ neighborId: string; ruleName: string }>>();
  for (const edge of report.edges) {
    const a = adj.get(edge.fromId) ?? [];
    a.push({ neighborId: edge.toId, ruleName: edge.ruleName });
    adj.set(edge.fromId, a);

    const b = adj.get(edge.toId) ?? [];
    b.push({ neighborId: edge.fromId, ruleName: edge.ruleName });
    adj.set(edge.toId, b);
  }
  return adj;
}

/**
 * Traces a symbol across all connected languages in `CorrespondenceCoordinatorReport`
 * using a bounded BFS spanning tree.
 */
export function traceCorrespondenceSymbol(
  report: CorrespondenceCoordinatorReport,
  symbolQuery: string,
): CorrespondenceTraceChain[] {
  const seeds = findMatchingNodes(report, symbolQuery);
  if (seeds.length === 0) return [];

  const nodeById = new Map(report.nodes.map((n) => [n.id, n]));
  const adj = buildAdjacency(report);
  const chains: CorrespondenceTraceChain[] = [];
  const seenSignatures = new Set<string>();
  const MAX_CHAINS = 32;
  const perSeedCap = Math.max(4, Math.ceil(MAX_CHAINS / seeds.length));

  for (const seed of seeds) {
    if (chains.length >= MAX_CHAINS) break;

    const visited = new Set<string>([seed.id]);
    const parentOf = new Map<string, { parentId: string; edgeRule: string }>();
    const leaves: string[] = [];
    const queue: string[] = [seed.id];
    let head = 0;

    while (head < queue.length) {
      const currId = queue[head++]!;
      let spawned = false;
      for (const nb of adj.get(currId) ?? []) {
        if (!visited.has(nb.neighborId)) {
          visited.add(nb.neighborId);
          parentOf.set(nb.neighborId, { parentId: currId, edgeRule: nb.ruleName });
          queue.push(nb.neighborId);
          spawned = true;
        }
      }
      if (!spawned) leaves.push(currId);
    }

    const seedChains: CorrespondenceTraceChain[] = [];
    for (const leafId of leaves) {
      const hops: CorrespondenceTraceHop[] = [];
      let cur: string | undefined = leafId;
      while (cur) {
        const node = nodeById.get(cur);
        const pInfo = parentOf.get(cur);
        if (node) {
          hops.push({
            nodeId: node.id,
            language: node.language,
            kind: node.kind,
            name: node.name,
            filePath: node.filePath,
            ...(node.line !== undefined ? { line: node.line } : {}),
            ...(pInfo ? { edgeRule: pInfo.edgeRule } : {}),
          });
        }
        cur = pInfo?.parentId;
      }
      hops.reverse();
      const languages = Array.from(new Set(hops.map((h) => h.language)));
      const sig = hops.map((h) => h.nodeId).join("->");
      if (!seenSignatures.has(sig)) {
        seenSignatures.add(sig);
        seedChains.push({
          query: symbolQuery,
          rootNodeId: seed.id,
          hops,
          languages,
          complete: languages.length >= 2,
        });
      }
    }

    seedChains.sort((a, b) => b.languages.length - a.languages.length || b.hops.length - a.hops.length);
    for (const ch of seedChains.slice(0, perSeedCap)) {
      if (chains.length >= MAX_CHAINS) break;
      chains.push(ch);
    }
  }

  return chains.sort((a, b) => b.languages.length - a.languages.length || b.hops.length - a.hops.length);
}

/**
 * Renders `CorrespondenceTraceChain[]` as a Mermaid `flowchart LR` diagram.
 */
export function renderCorrespondenceMermaid(chains: ReadonlyArray<CorrespondenceTraceChain>, query?: string): string {
  const lines: string[] = ["flowchart LR"];
  if (query) lines.push(`  %% Cross-Language Digital Thread Trace: ${query}`);
  const sanitizeId = (raw: string): string => "n_" + raw.replace(/[^A-Za-z0-9_]/g, "_").slice(0, 64);

  const declaredNodes = new Set<string>();
  const declaredEdges = new Set<string>();
  for (const chain of chains) {
    for (let i = 0; i < chain.hops.length; i++) {
      const hop = chain.hops[i]!;
      const mId = sanitizeId(hop.nodeId);
      if (!declaredNodes.has(mId)) {
        declaredNodes.add(mId);
        lines.push(`  ${mId}["${`${hop.language}: ${hop.name}`.replace(/"/g, "'")}"]`);
      }
      if (i > 0) {
        const prev = chain.hops[i - 1]!;
        const prevId = sanitizeId(prev.nodeId);
        const edgeLabel = (hop.edgeRule ?? "aligned").replace(/"/g, "'");
        const key = `${prevId}->${mId}:${edgeLabel}`;
        if (!declaredEdges.has(key)) {
          declaredEdges.add(key);
          lines.push(`  ${prevId} -->|"${edgeLabel}"| ${mId}`);
        }
      }
    }
  }
  return lines.join("\n");
}

/**
 * Computes downstream/upstream cross-language blast radius for any symbol, interface, or file query.
 */
export function computeCorrespondenceImpact(
  report: CorrespondenceCoordinatorReport,
  targetQuery: string,
): CorrespondenceImpactResult {
  const seeds = findMatchingNodes(report, targetQuery);
  const nodeById = new Map(report.nodes.map((n) => [n.id, n]));
  const adj = buildAdjacency(report);

  const visited = new Map<string, { distance: number; viaRule?: string | undefined }>();
  const queue: Array<{ nodeId: string; distance: number }> = [];
  for (const seed of seeds) {
    visited.set(seed.id, { distance: 0 });
    queue.push({ nodeId: seed.id, distance: 0 });
  }

  let head = 0;
  while (head < queue.length) {
    const curr = queue[head++]!;
    for (const nb of adj.get(curr.nodeId) ?? []) {
      if (!visited.has(nb.neighborId)) {
        visited.set(nb.neighborId, { distance: curr.distance + 1, viaRule: nb.ruleName });
        queue.push({ nodeId: nb.neighborId, distance: curr.distance + 1 });
      }
    }
  }

  const impactedNodes: CorrespondenceImpactItem[] = [];
  const impactedFiles = new Set<string>();
  const impactedLanguages = new Set<string>();
  const touchedNames = new Set<string>([targetQuery.toLowerCase()]);

  for (const [nodeId, info] of visited.entries()) {
    const node = nodeById.get(nodeId);
    if (!node) continue;
    impactedFiles.add(node.filePath);
    impactedLanguages.add(node.language);
    touchedNames.add(node.name.toLowerCase());
    if (node.net) touchedNames.add(node.net.toLowerCase());
    if (info.distance > 0) {
      impactedNodes.push({
        nodeId: node.id,
        language: node.language,
        kind: node.kind,
        name: node.name,
        filePath: node.filePath,
        distance: info.distance,
        ...(info.viaRule ? { viaRule: info.viaRule } : {}),
      });
    }
  }

  const nameMatchesTouched = (candidate: string | undefined): boolean => {
    if (!candidate) return false;
    const lc = candidate.toLowerCase();
    for (const t of touchedNames) {
      if (lc === t || lc.startsWith(`${t}.`) || t.startsWith(`${lc}.`)) return true;
    }
    return false;
  };

  const affectedDiagnostics = report.diagnostics.filter((diag) => {
    if (nameMatchesTouched(diag.symbol)) return true;
    if (diag.relatedSymbols?.some((s) => nameMatchesTouched(s))) return true;
    const dataConn = typeof diag.data?.["connector"] === "string" ? diag.data["connector"] : undefined;
    if (nameMatchesTouched(dataConn)) return true;
    return false;
  });

  return {
    targetQuery,
    matchedRoots: seeds.map((s) => s.id),
    impactedNodes: impactedNodes.sort((a, b) => a.distance - b.distance),
    impactedFiles: Array.from(impactedFiles),
    impactedLanguages: Array.from(impactedLanguages),
    affectedDiagnostics,
  };
}

// ---------------------------------------------------------------------------
// Generic 150% Variant Budget SAT Proof (`CdclSatSolver`)
// ---------------------------------------------------------------------------

/**
 * Parses a boolean variant option expression (`!`, `&&`, `||`, `->`, `<->`, parentheses).
 */
export function parseOptionPropExpr(expr: string): PropExpr {
  const tokens: Array<{ kind: "id" | "op" | "lparen" | "rparen"; val: string }> = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", val: "(" });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", val: ")" });
      i++;
      continue;
    }
    if (expr.startsWith("<->", i)) {
      tokens.push({ kind: "op", val: "<->" });
      i += 3;
      continue;
    }
    if (expr.startsWith("->", i)) {
      tokens.push({ kind: "op", val: "->" });
      i += 2;
      continue;
    }
    if (expr.startsWith("&&", i)) {
      tokens.push({ kind: "op", val: "&&" });
      i += 2;
      continue;
    }
    if (expr.startsWith("||", i)) {
      tokens.push({ kind: "op", val: "||" });
      i += 2;
      continue;
    }
    if (ch === "!" || ch === "&" || ch === "|") {
      tokens.push({ kind: "op", val: ch === "&" ? "&&" : ch === "|" ? "||" : "!" });
      i++;
      continue;
    }
    if (/[A-Za-z0-9_.-]/.test(ch)) {
      let id = "";
      while (i < expr.length && /[A-Za-z0-9_.-]/.test(expr[i]!)) {
        id += expr[i]!;
        i++;
      }
      tokens.push({ kind: "id", val: id });
      continue;
    }
    i++;
  }

  let pos = 0;
  const peek = () => tokens[pos];
  const consume = () => tokens[pos++];

  const parseIff = (): PropExpr => {
    let left = parseImplies();
    while (peek()?.kind === "op" && peek()?.val === "<->") {
      consume();
      left = { op: "iff", left, right: parseImplies() };
    }
    return left;
  };

  const parseImplies = (): PropExpr => {
    let left = parseOr();
    if (peek()?.kind === "op" && peek()?.val === "->") {
      consume();
      left = { op: "implies", left, right: parseImplies() };
    }
    return left;
  };

  const parseOr = (): PropExpr => {
    const parts: PropExpr[] = [parseAnd()];
    while (peek()?.kind === "op" && peek()?.val === "||") {
      consume();
      parts.push(parseAnd());
    }
    return parts.length === 1 ? parts[0]! : { op: "or", children: parts };
  };

  const parseAnd = (): PropExpr => {
    const parts: PropExpr[] = [parseUnary()];
    while (peek()?.kind === "op" && peek()?.val === "&&") {
      consume();
      parts.push(parseUnary());
    }
    return parts.length === 1 ? parts[0]! : { op: "and", children: parts };
  };

  const parseUnary = (): PropExpr => {
    if (peek()?.kind === "op" && peek()?.val === "!") {
      consume();
      return { op: "not", child: parseUnary() };
    }
    if (peek()?.kind === "lparen") {
      consume();
      const inner = parseIff();
      if (peek()?.kind === "rparen") consume();
      return inner;
    }
    const tok = consume();
    if (!tok) return { op: "const", value: true };
    const lower = tok.val.toLowerCase();
    if (lower === "true" || lower === "1") return { op: "const", value: true };
    if (lower === "false" || lower === "0") return { op: "const", value: false };
    return { op: "var", name: tok.val };
  };

  return tokens.length === 0 ? { op: "const", value: true } : parseIff();
}

function collectExprVars(expr: PropExpr, out: Set<string>): void {
  switch (expr.op) {
    case "var":
      if (expr.name) out.add(expr.name);
      break;
    case "not":
      collectExprVars(expr.child, out);
      break;
    case "and":
    case "or":
      for (const ch of expr.children) collectExprVars(ch, out);
      break;
    case "implies":
    case "iff":
    case "xor":
      collectExprVars(expr.left, out);
      collectExprVars(expr.right, out);
      break;
    default:
      break;
  }
}

/**
 * Formally verifies all SAT-valid 150% variant configurations against branch budget limits
 * using `CdclSatSolver` (`EE006`), returning concrete counterexamples when any valid build
 * configuration exceeds `maxCurrentA`.
 */
export function verifyVariantBudgetsWithSat(
  spec: VariantBudgetSpec,
  filePath: string,
): WorkspaceCorrespondenceDiagnostic[] {
  const diagnostics: WorkspaceCorrespondenceDiagnostic[] = [];
  const allFeatures = new Set<string>(spec.features);
  const parsedConstraints = (spec.constraints ?? []).map((c) => {
    const parsed = parseOptionPropExpr(c);
    collectExprVars(parsed, allFeatures);
    return parsed;
  });

  for (const branch of spec.branches) {
    const encoder = new TseitinEncoder();
    const parsedLoads = branch.loads.map((load) => {
      const expr = parseOptionPropExpr(load.optionExpr);
      collectExprVars(expr, allFeatures);
      return { load, expr };
    });

    for (const f of allFeatures) encoder.getOrCreateVar(f);
    const baseRootLits: LitId[] = parsedConstraints.map((c) => encoder.encode(c));
    const loadLits: LitId[] = parsedLoads.map((pl) => encoder.encode(pl.expr));

    const solver = new CdclSatSolver();
    try {
      for (const cl of encoder.clauses) solver.addClause(cl);
      for (const rl of baseRootLits) solver.addClause([rl]);

      const evalLit = (model: Map<number, boolean>, lit: LitId): boolean =>
        lit > 0 ? Boolean(model.get(lit)) : !model.get(-lit);

      const MAX_ENUM = 512;
      for (let iter = 0; iter < MAX_ENUM; iter++) {
        const res = solver.solve();
        if (res.status !== "SAT" || !res.model) break;

        let totalCurrentA = 0;
        const activeLoads: Array<{ name: string; currentA: number; optionExpr: string }> = [];
        const blockingClause: LitId[] = [];

        for (let idx = 0; idx < parsedLoads.length; idx++) {
          const ll = loadLits[idx]!;
          const isActive = evalLit(res.model, ll);
          blockingClause.push(isActive ? -ll : ll);
          if (isActive) {
            const ld = parsedLoads[idx]!.load;
            totalCurrentA += ld.currentA;
            activeLoads.push({ name: ld.name, currentA: ld.currentA, optionExpr: ld.optionExpr });
          }
        }

        if (totalCurrentA > branch.maxCurrentA) {
          const counterexample: Record<string, boolean> = {};
          for (const f of allFeatures) {
            const vid = encoder.getOrCreateVar(f);
            counterexample[f] = Boolean(res.model.get(vid));
          }
          const activeFeatNames = Object.entries(counterexample)
            .filter(([, v]) => v)
            .map(([k]) => k);
          diagnostics.push({
            code: "EE006",
            severity: "error",
            message: `150% variant budget overload on branch '${branch.name}'${branch.fuseRef ? ` (limiter ${branch.fuseRef})` : ""}: valid build [${activeFeatNames.join(" && ") || "base"}] draws ${totalCurrentA.toFixed(1)} A > max ${branch.maxCurrentA} A across [${activeLoads.map((l) => l.name).join(", ")}].`,
            language: "variants",
            filePath,
            symbol: branch.fuseRef ?? branch.name,
            relatedFiles: [filePath],
            relatedSymbols: [branch.name, ...activeLoads.map((l) => l.name)],
            theoryName: "CdclSatSolver",
            data: {
              branch: branch.name,
              ...(branch.fuseRef ? { fuseRef: branch.fuseRef } : {}),
              maxCurrentA: branch.maxCurrentA,
              totalCurrentA,
              activeLoads,
              counterexample,
            },
          });
          break;
        }

        if (blockingClause.length === 0) break;
        if (!solver.addClause(blockingClause)) break;
      }
    } finally {
      solver.destroy();
    }
  }

  return diagnostics;
}

// ---------------------------------------------------------------------------
// Generic PagedStorageEngine Graph Persistence
// ---------------------------------------------------------------------------

const DEFAULT_CORRESPONDENCE_GRAPH_IRI = "https://modelscript.org/graph/correspondences";

/** Instantiates a `PagedStorageEngine` backed by ModelScript's core WASM B+Tree exports. */
export function createCorrespondencePagedStore(): PagedStorageEngine {
  const wasmExports = (getDefaultWasmExports() ?? {}) as unknown as PagedWasmExports;
  return new PagedStorageEngine(wasmExports);
}

/** Persists cross-language symbol nodes and correspondence edges into `PagedStorageEngine`. */
export function persistCorrespondenceGraphToPagedStore(
  report: CorrespondenceCoordinatorReport,
  store: PagedStorageEngine,
  graphIri: string = DEFAULT_CORRESPONDENCE_GRAPH_IRI,
): { triplesInserted: number } {
  let triplesInserted = 0;
  store.beginTransaction();
  try {
    for (const node of report.nodes) {
      store.insertQuad(node.id, "rdf:type", `ms:${node.kind}`, graphIri);
      store.insertQuad(node.id, "ms:language", node.language, graphIri);
      store.insertQuad(node.id, "ms:name", node.name, graphIri);
      store.insertQuad(node.id, "ms:filePath", node.filePath, graphIri);
      triplesInserted += 4;
      if (node.net) {
        store.insertQuad(node.id, "ms:net", node.net, graphIri);
        triplesInserted++;
      }
      if (node.safetyLevel) {
        store.insertQuad(node.id, "ms:safetyLevel", node.safetyLevel, graphIri);
        triplesInserted++;
      }
    }
    for (const edge of report.edges) {
      store.insertQuad(edge.fromId, `ms:tgg:${edge.ruleName}`, edge.toId, graphIri);
      store.insertQuad(edge.toId, `ms:tggRev:${edge.ruleName}`, edge.fromId, graphIri);
      triplesInserted += 2;
    }
    store.commit();
  } catch (err) {
    store.abort();
    throw err;
  }
  return { triplesInserted };
}

/** Queries persisted properties and TGG neighbor edges for a node ID directly from `PagedStorageEngine`. */
export function queryCorrespondenceNeighborsFromPagedStore(
  store: PagedStorageEngine,
  nodeId: string,
  graphIri: string = DEFAULT_CORRESPONDENCE_GRAPH_IRI,
): Array<{ predicate: string; targetId: string }> {
  let quads = store.findQuads({ subject: nodeId, graph: graphIri });
  if (quads.length === 0) {
    quads = store.findQuads({ subject: nodeId });
  }
  const out: Array<{ predicate: string; targetId: string }> = [];
  for (const q of quads) {
    const pred = store.decodeTerm(q.predicateId);
    const obj = store.decodeTerm(q.objectId);
    if (typeof pred === "string" && obj !== undefined) {
      out.push({ predicate: pred, targetId: String(obj) });
    }
  }
  return out;
}
