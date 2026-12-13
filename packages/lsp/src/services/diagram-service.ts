// SPDX-License-Identifier: AGPL-3.0-or-later

import type { DiagramBackend } from "@modelscript/diagram/protocol";
import * as defaultModelicaDiagramOps from "@modelscript/modelica/diagram";
import type { TableauReasoner as TableauReasonerType } from "@modelscript/ontology";
import * as fs from "node:fs";
import { fileURLToPath } from "node:url";
import { Connection } from "vscode-languageserver";
import type { TextDocument } from "vscode-languageserver-textdocument";
import { resolveCrossLanguageComponentDrop } from "../cross-language-drop.js";
import { createDiagramDispatch } from "../diagram/domain-diagram-dispatch.js";
import { GenericDSLDiagramBackend } from "../diagram/generic-dsl-diagram-backend.js";
import { ModelicaDiagramBackend } from "../diagram/modelica-diagram-backend.js";
import { globalLanguageRegistry } from "../registry/LanguageRegistry.js";
import type { CstNodeLike, CstTreeLike } from "../utils/ast-utils.js";
import { isIdentContCode, isWsCode, readIdentAt, skipWs } from "../utils/lexical-utils.js";
import { detectPolyglotLanguage } from "../utils/polyglot-detector.js";
import { DocumentManager } from "./document-manager.js";
import { WorkspaceManager } from "./workspace-manager.js";

function extractDocCommentBody(snippet: string): string | undefined {
  let pos = 0;
  while (pos < snippet.length) {
    const idx = snippet.indexOf("doc", pos);
    if (idx === -1) return undefined;
    const prevOk = idx === 0 || !isIdentContCode(snippet.charCodeAt(idx - 1));
    if (prevOk && !isIdentContCode(snippet.charCodeAt(idx + 3))) {
      const wsEnd = skipWs(snippet, idx + 3);
      if (snippet.startsWith("/*", wsEnd)) {
        const close = snippet.indexOf("*/", wsEnd + 2);
        if (close !== -1) {
          return snippet.slice(wsEnd + 2, close).trim();
        }
      }
    }
    pos = idx + 3;
  }
  return undefined;
}

const MODELICA_CLASS_KINDS = new Set(["model", "block", "class"]);

let cachedPscadCleanroomIcons: Map<string, string> | null = null;
let cachedPscadCleanroomCount = -1;

function getMemoizedPscadCleanroomIcons(
  diagrams: ReadonlyArray<{ namePath: string; svg?: string | undefined }>,
): Map<string, string> {
  if (cachedPscadCleanroomIcons && cachedPscadCleanroomCount === diagrams.length) {
    return cachedPscadCleanroomIcons;
  }
  const icons = new Map<string, string>();
  for (const d of diagrams) {
    if (!d.svg) continue;
    icons.set(d.namePath, d.svg);
    icons.set(d.namePath.toLowerCase(), d.svg);
  }
  cachedPscadCleanroomIcons = icons;
  cachedPscadCleanroomCount = diagrams.length;
  return icons;
}

function hasModelicaDiagramHint(text: string): boolean {
  let headerPos = -1;
  let i = 0;
  while (i < text.length) {
    if (isWsCode(text.charCodeAt(i))) {
      i++;
      continue;
    }
    const prevOk = i === 0 || !isIdentContCode(text.charCodeAt(i - 1));
    const tok = readIdentAt(text, i);
    if (tok) {
      if (prevOk && MODELICA_CLASS_KINDS.has(tok.token.toLowerCase())) {
        headerPos = tok.next;
        break;
      }
      i = tok.next;
    } else {
      i++;
    }
  }
  if (headerPos === -1) return false;
  const tail = text.slice(headerPos);
  if (tail.includes("annotation") && tail.includes("Placement")) return true;
  let j = 0;
  while (j < tail.length) {
    const t1 = readIdentAt(tail, j);
    if (!t1) {
      j++;
      continue;
    }
    const prevOk = j === 0 || !isIdentContCode(tail.charCodeAt(j - 1));
    if (prevOk) {
      const ws1 = skipWs(tail, t1.next);
      if (ws1 > t1.next) {
        const t2 = readIdentAt(tail, ws1);
        if (t2) {
          const ws2 = skipWs(tail, t2.next);
          if (tail[ws2] === "(" || tail[ws2] === ";") return true;
        }
      }
    }
    j = t1.next;
  }
  return false;
}

export interface EmbeddedDiagramPortalRef {
  kind: "cad" | "fea" | "cfd" | "step" | "usd" | "urdf" | "vtk" | "subdiagram";
  artifactUri: string;
  animateWithSimulation: boolean;
}

function unwrapPortalCstRoot(
  rootNodeOrTree: CstNodeLike | CstTreeLike | { tree?: CstTreeLike | null } | null | undefined,
): CstNodeLike | undefined {
  if (!rootNodeOrTree || typeof rootNodeOrTree !== "object") return undefined;
  if ("rootNode" in rootNodeOrTree && rootNodeOrTree.rootNode) {
    return rootNodeOrTree.rootNode;
  }
  if ("tree" in rootNodeOrTree && rootNodeOrTree.tree?.rootNode) {
    return rootNodeOrTree.tree.rootNode;
  }
  if ("type" in rootNodeOrTree && typeof rootNodeOrTree.type === "string") {
    return rootNodeOrTree as CstNodeLike;
  }
  return undefined;
}

function isPortalCommentNode(type: string): boolean {
  const lower = type.toLowerCase();
  return (
    lower === "line_comment" ||
    lower === "block_comment" ||
    lower === "doc_comment" ||
    lower === "regular_comment" ||
    lower === "single_line_note" ||
    lower === "multiline_note"
  );
}

function getCstNodeSpanText(node: CstNodeLike, sourceText?: string | null): string {
  if (
    sourceText &&
    typeof node.startIndex === "number" &&
    typeof node.endIndex === "number" &&
    node.startIndex >= 0 &&
    node.endIndex > node.startIndex &&
    node.endIndex <= sourceText.length
  ) {
    return sourceText.slice(node.startIndex, node.endIndex);
  }
  return node.text ?? "";
}

function parsePortalFromAnnotationBody(annBody: string): EmbeddedDiagramPortalRef | undefined {
  const portalMatch = /\b(CAD|FEA|CFD)\s*\([^)]*\buri\s*=\s*"([^"]+)"/.exec(annBody);
  if (!portalMatch) return undefined;
  const rawKind = portalMatch[1]!.toLowerCase();
  const uri = portalMatch[2]!;
  const kind: EmbeddedDiagramPortalRef["kind"] =
    rawKind === "fea"
      ? "fea"
      : rawKind === "cfd"
        ? "cfd"
        : /\.step$|\.stp$/i.test(uri)
          ? "step"
          : /\.usd[azc]?$/i.test(uri)
            ? "usd"
            : /\.urdf$/i.test(uri)
              ? "urdf"
              : /\.vtk$|\.vtu$/i.test(uri)
                ? "vtk"
                : "cad";
  return {
    kind,
    artifactUri: uri,
    animateWithSimulation: true,
  };
}

function extractComponentNameFromCst(declNode: CstNodeLike, sourceText?: string | null): string | undefined {
  const innerDecl =
    (declNode.children ?? []).find((c) => c.type === "declaration" || c.type === "component_declaration1") ?? declNode;
  const nameField = innerDecl.childForFieldName?.("name") ?? declNode.childForFieldName?.("name");
  if (nameField) {
    const trimmed = getCstNodeSpanText(nameField, sourceText).trim();
    if (trimmed) return trimmed;
  }

  const stack: CstNodeLike[] = [innerDecl];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || isPortalCommentNode(cur.type)) continue;
    const lower = cur.type.toLowerCase();
    if (lower.includes("annotation") || lower === "modification" || lower === "class_modification") continue;
    if (cur.type === "identifier" || cur.type === "IDENT" || cur.type === "name") {
      const trimmed = getCstNodeSpanText(cur, sourceText).trim();
      if (trimmed) return trimmed;
    }
    const children = cur.children;
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) {
        const ch = children[i];
        if (ch) stack.push(ch);
      }
    }
  }
  return undefined;
}

function findAnnotationNodesInCst(declNode: CstNodeLike): CstNodeLike[] {
  const annotations: CstNodeLike[] = [];
  const stack: CstNodeLike[] = [];
  const topChildren = declNode.children;
  if (topChildren) {
    for (let i = topChildren.length - 1; i >= 0; i--) {
      const ch = topChildren[i];
      if (ch) stack.push(ch);
    }
  }
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || isPortalCommentNode(cur.type)) continue;
    if (cur.type === "component_declaration" || cur.type === "component_declaration1") continue;
    const lower = cur.type.toLowerCase();
    if (lower === "annotation_clause" || lower === "annotation" || lower.includes("annotation")) {
      annotations.push(cur);
      continue;
    }
    const children = cur.children;
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) {
        const ch = children[i];
        if (ch) stack.push(ch);
      }
    }
  }
  return annotations;
}

function collectPortalsFromCst(
  rootNode: CstNodeLike,
  sourceText: string | null | undefined,
  portalByComponent: Map<string, EmbeddedDiagramPortalRef>,
): void {
  const stack: CstNodeLike[] = [rootNode];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node || isPortalCommentNode(node.type)) continue;

    const isComponentDecl =
      node.type === "component_declaration" ||
      node.type === "component_declaration1" ||
      node.type === "PartUsage" ||
      node.type === "part_usage";

    if (isComponentDecl) {
      const annNodes = findAnnotationNodesInCst(node);
      if (annNodes.length > 0) {
        const compName = extractComponentNameFromCst(node, sourceText);
        if (compName) {
          for (const annNode of annNodes) {
            const annText = getCstNodeSpanText(annNode, sourceText);
            const portal = parsePortalFromAnnotationBody(annText);
            if (portal) {
              portalByComponent.set(compName, portal);
              break;
            }
          }
        }
      }
      continue;
    }

    const children = node.children;
    if (children) {
      for (let i = children.length - 1; i >= 0; i--) {
        const ch = children[i];
        if (ch) stack.push(ch);
      }
    }
  }
}

/**
 * Enriches Modelica / polyglot `DiagramData` nodes with `node.portal` metadata whenever
 * the source text declares an embedded `CAD(uri="...")`, `FEA(uri="...")`, or `CFD(uri="...")`
 * annotation on that component — enabling live nested 3D CAD/FEA/CFD viewports inside the schematic canvas.
 *
 * Uses CST traversal over component/declaration nodes containing `annotation` children when a
 * cached CST tree or root node is provided, falling back to regex scanning only when no CST is available.
 */
export function enrichDiagramWithEmbeddedPortals(
  diagramData: { nodes?: { id?: string; portal?: unknown; data?: Record<string, unknown> }[] } | null | undefined,
  sourceText: string | null | undefined,
  rootNodeOrTree?: CstNodeLike | CstTreeLike | { tree?: CstTreeLike | null } | null | undefined,
): void {
  const cstRoot = unwrapPortalCstRoot(rootNodeOrTree);
  if (!diagramData || !Array.isArray(diagramData.nodes) || (!sourceText && !cstRoot)) return;
  if (sourceText && !sourceText.includes("CAD(") && !sourceText.includes("FEA(") && !sourceText.includes("CFD("))
    return;

  const portalByComponent = new Map<string, EmbeddedDiagramPortalRef>();

  if (cstRoot) {
    collectPortalsFromCst(cstRoot, sourceText, portalByComponent);
  } else if (sourceText) {
    // Fallback regex scan when no cached CST is available
    const stmtRe = /\b([A-Za-z_]\w*)\s*(?:\([^;]*\))?\s*(?:"[^"]*"\s*)?annotation\s*\(([^;]*)\)\s*;/g;
    let match: RegExpExecArray | null;
    while ((match = stmtRe.exec(sourceText)) !== null) {
      const compName = match[1];
      const annBody = match[2];
      if (!compName || !annBody) continue;
      const portal = parsePortalFromAnnotationBody(annBody);
      if (portal) {
        portalByComponent.set(compName, portal);
      }
    }
  }

  if (portalByComponent.size === 0) return;
  for (const node of diagramData.nodes) {
    if (!node.id || node.portal) continue;
    const portal = portalByComponent.get(node.id);
    if (portal) {
      node.portal = portal;
    }
  }
}

interface DiagramElementLayoutLike {
  x: number;
  y: number;
  width?: number | undefined;
  height?: number | undefined;
}

interface DiagramLayoutLike {
  elements?: Record<string, DiagramElementLayoutLike> | undefined;
  connections?: Record<string, { vertices?: unknown } | Array<{ x: number; y: number }>> | undefined;
}

interface DiagramNodeLike {
  id: string;
  name?: string | undefined;
  label?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  autoLayout?: boolean | undefined;
}

interface DiagramEdgeLike {
  id: string;
  source?: string | { cell?: string | undefined; port?: string | undefined } | undefined;
  target?: string | { cell?: string | undefined; port?: string | undefined } | undefined;
  vertices?: unknown;
}

export interface DiagramDataLike {
  nodes?: DiagramNodeLike[] | undefined;
  edges?: DiagramEdgeLike[] | undefined;
  cells?: unknown[] | undefined;
  coordinateSystem?: unknown;
  diagramBackground?: unknown;
  isLoading?: boolean | undefined;
}

interface ModelicaDiagramOpsLike {
  buildDiagramData?(classInstance: unknown, diagramType?: string): Promise<unknown> | unknown;
  buildComponentProperties?(cls: unknown, componentName: string): unknown;
}

interface SysML2DiagramOpsLike {
  parseLayout?(text: string): DiagramLayoutLike | null | undefined;
  serializeLayout?(layout: unknown): string;
  createEmptyLayout?(): DiagramLayoutLike;
  layoutUriFromSysmlUri?(uri: string): string;
  findElementLayout?(layout: unknown, name: string, symbolId?: string): DiagramElementLayoutLike | undefined;
  buildSysML2DiagramData?(unified: unknown, uri: string, arg3?: unknown, diagramType?: string): unknown;
  updateElementPositions?(...args: unknown[]): unknown;
  updateConnectionVertices?(...args: unknown[]): unknown;
  removeElements?(...args: unknown[]): unknown;
  renameElement?(...args: unknown[]): unknown;
  computeSysML2ConnectionInsert?(...args: unknown[]): unknown[];
  computeSysML2ConnectionDelete?(...args: unknown[]): unknown[];
  computeSysML2ElementInsert?(...args: unknown[]): unknown[];
  computeSysML2ElementDelete?(...args: unknown[]): unknown[];
  generateUniqueName?(...args: unknown[]): string;
  computeSysML2NameEdit?(...args: unknown[]): unknown[];
  computeSysML2DescriptionEdit?(...args: unknown[]): unknown[];
  computeSysML2ParameterEdit?(...args: unknown[]): unknown[];
}

interface DiagramValidationServiceLike {
  lastIndexedText?: Map<string, string>;
  dependenciesReady?: boolean;
  beginDiagramRequest?: () => void;
  endDiagramRequest?: () => void;
  syncDocumentForDiagram?: (uri: string, explicitText?: string) => Promise<boolean>;
  flushValidation?: (uri: string) => Promise<void>;
  validateTextDocument?: (doc: TextDocument) => Promise<void>;
  setClearDiagramCache?: (fn: () => void) => void;
}

interface DiagramParserServiceLike {
  ensureLanguageParserLoaded?: (langOrUri: string) => Promise<unknown>;
  isParserReady?: (langId: string) => boolean;
  getParser?: (langId: string) => unknown;
  setClearDiagramCache?: (fn: () => void) => void;
}

export interface DiagramServiceOptions {
  modelicaDiagramOps?: ModelicaDiagramOpsLike;
  sysml2DiagramOps?: SysML2DiagramOpsLike;
}

const DEFAULT_MODELICA_DIAGRAM_OPS: ModelicaDiagramOpsLike =
  defaultModelicaDiagramOps as unknown as ModelicaDiagramOpsLike;

function getModelicaDiagramOps(service?: DiagramService): ModelicaDiagramOpsLike {
  return service?.modelicaDiagramOps ?? DEFAULT_MODELICA_DIAGRAM_OPS;
}

async function resolveSysML2DiagramOps(service?: DiagramService): Promise<SysML2DiagramOpsLike> {
  if (service?.sysml2DiagramOps) return service.sysml2DiagramOps;
  const [defaultSysml2DiagramOps, { buildSysML2DiagramData }] = await Promise.all([
    import("@modelscript/sysml2/diagram"),
    import("@modelscript/sysml2/factory"),
  ]);
  return {
    ...defaultSysml2DiagramOps,
    buildSysML2DiagramData,
  } as unknown as SysML2DiagramOpsLike;
}

function createLazyServiceBackend(loader: () => Promise<DiagramBackend>): DiagramBackend {
  let cached: Promise<DiagramBackend> | null = null;
  const load = () => {
    if (!cached) cached = loader();
    return cached;
  };
  return {
    async getData(params) {
      return (await load()).getData(params);
    },
    async getComponentProperties(params) {
      return (await load()).getComponentProperties(params);
    },
    async applyEdits(params) {
      return (await load()).applyEdits(params);
    },
    async getPalette(params) {
      const b = await load();
      return b.getPalette ? b.getPalette(params) : null;
    },
    async drillDown(params) {
      const b = await load();
      return b.drillDown ? b.drillDown(params) : null;
    },
  };
}

/**
 * Computes a fast 32-bit rolling hash of a string for diagram cache invalidation.
 *
 * @param str - Input text to hash.
 * @returns Signed 32-bit integer hash.
 */
function simpleHash(str: string): number {
  let hash = 0;
  for (let i = 0; i < str.length; i++) {
    hash = ((hash << 5) - hash + str.charCodeAt(i)) | 0;
  }
  return hash;
}

/**
 * Language server service responsible for building, caching, and mutating
 * interactive graphical diagrams across Modelica, SysML v2, OWL2, PSCAD, and generic DSLs.
 */
export class DiagramService {
  /** Maximum number of entries retained in `diagramCache` before FIFO/LRU eviction. */
  private static readonly MAX_DIAGRAM_CACHE_ENTRIES = 200;
  /** In-memory cache of SysML v2 `.layout` sidecar data keyed by document URI. */
  private sysml2Layouts = new Map<string, DiagramLayoutLike>();
  /** In-memory cache of OWL2 `.layout` sidecar data keyed by document URI. */
  private owl2Layouts = new Map<string, DiagramLayoutLike>();
  /** Lazily initialized multi-language diagram protocol dispatcher. */
  private diagramDispatch: ReturnType<typeof createDiagramDispatch> | undefined;
  /** Versioned cache of computed diagram payloads keyed by URI, class name, and diagram type. */
  private diagramCache = new Map<string, { version: string; data: DiagramDataLike | null }>();
  private inflightDiagramBuilds = new Map<string, Promise<DiagramDataLike | null>>();
  /** Optional reference to the validation service for checking indexing and dependency readiness. */
  public validationService?: DiagramValidationServiceLike | undefined;
  /** Optional reference to the parser service for retrieving active WASM parsers. */
  public parserService?: DiagramParserServiceLike | undefined;
  /** Injected Modelica diagram operations module. */
  public modelicaDiagramOps?: ModelicaDiagramOpsLike | undefined;
  /** Injected SysML v2 diagram operations module. */
  public sysml2DiagramOps?: SysML2DiagramOpsLike | undefined;

  /**
   * Returns the shared diagram payload cache map owned by this service.
   */
  getDiagramCache(): Map<string, { version: string; data: DiagramDataLike | null }> {
    return this.diagramCache;
  }

  /**
   * Inserts or updates a diagram cache entry while enforcing `MAX_DIAGRAM_CACHE_ENTRIES`.
   */
  private setDiagramCacheEntry(key: string, entry: { version: string; data: DiagramDataLike | null }): void {
    if (this.diagramCache.has(key)) {
      this.diagramCache.delete(key);
    } else if (this.diagramCache.size >= DiagramService.MAX_DIAGRAM_CACHE_ENTRIES) {
      const oldest = this.diagramCache.keys().next().value;
      if (oldest !== undefined) {
        this.diagramCache.delete(oldest);
      }
    }
    this.diagramCache.set(key, entry);
  }

  /**
   * Clears the diagram payload cache.
   */
  clearCache(): void {
    this.diagramCache.clear();
    this.inflightDiagramBuilds.clear();
  }

  /**
   * Removes cached diagram entries and sidecar layouts associated with a closed or invalidated URI.
   */
  deleteCacheForUri(uri: string): void {
    const eff = uri.startsWith("modelscript-lib://global")
      ? "file://" + uri.substring("modelscript-lib://global".length)
      : uri;
    const norm = eff.replace(/^file:\/\/\/+/, "file:///");
    const prefixes = new Set([`${uri}|`, `${eff}|`, `${norm}|`, `pscad:${uri}:`, `pscad:${eff}:`, `pscad:${norm}:`]);
    for (const key of Array.from(this.diagramCache.keys())) {
      for (const prefix of prefixes) {
        if (key.startsWith(prefix)) {
          this.diagramCache.delete(key);
          break;
        }
      }
    }
    this.sysml2Layouts.delete(uri);
    this.sysml2Layouts.delete(eff);
    this.owl2Layouts.delete(uri);
    this.owl2Layouts.delete(eff);
  }

  /**
   * Creates a new `DiagramService`.
   *
   * @param connection - Active LSP connection for logging and notifications.
   * @param documentManager - Document manager providing access to open text buffers.
   * @param workspaceManager - Workspace manager providing symbol resolution and class instantiation.
   * @param validationService - Optional validation service reference.
   * @param parserService - Optional parser service reference.
   * @param options - Optional diagram operations injection options.
   */
  constructor(
    private connection: Connection,
    private documentManager: DocumentManager,
    private workspaceManager: WorkspaceManager,
    validationService?: DiagramValidationServiceLike,
    parserService?: DiagramParserServiceLike,
    options?: DiagramServiceOptions,
  ) {
    this.validationService = validationService;
    this.parserService = parserService;
    this.modelicaDiagramOps = options?.modelicaDiagramOps;
    this.sysml2DiagramOps = options?.sysml2DiagramOps;
    this.validationService?.setClearDiagramCache?.(() => this.clearCache());
    this.parserService?.setClearDiagramCache?.(() => this.clearCache());
  }

  /**
   * Computes or returns cached graphical diagram data (nodes, edges, coordinate bounds)
   * for the specified document URI and optional target class or diagram type.
   *
   * @param params - Diagram request parameters including URI, class name, diagram kind, and optional layout sidecar content.
   * @returns Diagram data payload for rendering in the webview, or `null` if unavailable.
   */
  async handleGetDiagramData(params: {
    uri: string;
    className?: string | undefined;
    diagramType?: string | undefined;
    sidecarContent?: string | undefined;
    documentText?: string | undefined;
    psseOptions?: import("@modelscript/diagram/protocol").DiagramGetDataParams["psseOptions"];
  }): Promise<DiagramDataLike | null> {
    // Do NOT flush validation here — it blocks the event loop and starves the
    // text editor of diagnostic updates. Instead, build the diagram from the
    // most recently indexed AST (at worst ~300ms stale).

    // PSCAD — generate AntV X6 diagram data directly (with content hash caching)
    if (/\.(pscx|pslx|pswx|psmx)($|\?|#)/i.test(params.uri)) {
      try {
        let text = params.documentText ?? this.documentManager?.documents?.get(params.uri)?.getText();
        if (!text) {
          const filePath = params.uri.startsWith("file://") ? fileURLToPath(params.uri) : params.uri;
          try {
            text = await fs.promises.readFile(filePath, "utf-8");
          } catch {
            // File not readable on disk or running in browser worker
          }
        }
        if (text) {
          const targetModule = params.className;
          const pscadCacheKey = `pscad:${params.uri}:${targetModule ?? ""}`;
          const pscadVersion = `idx:${text.length}:${simpleHash(text)}`;
          const cachedPscad = this.diagramCache.get(pscadCacheKey);
          if (cachedPscad && cachedPscad.version === pscadVersion) {
            return cachedPscad.data;
          }

          const [{ parsePscx }, { PSCAD_MASTER_LIB_DIAGRAMS }, { buildPscadDiagram }] = await Promise.all([
            import("@modelscript/pscad/parser"),
            import("@modelscript/pscad/catalog/pscad-master-lib-data"),
            import("@modelscript/diagram/pscad-diagram-builder"),
          ]);
          const cachedDoc = this.documentManager?.documentTrees?.get(params.uri);
          const cachedProject =
            cachedDoc && cachedDoc.text === text
              ? (cachedDoc.tree?.rootNode as { data?: ReturnType<typeof parsePscx> } | undefined)?.data
              : undefined;
          const project = cachedProject ?? parsePscx(text);
          const cleanroomIcons = getMemoizedPscadCleanroomIcons(PSCAD_MASTER_LIB_DIAGRAMS);
          const rawDiagram = buildPscadDiagram(project, targetModule, { cleanroomIcons });
          const nodes = rawDiagram.cells.filter((c) => c.shape !== "edge");
          const edges = rawDiagram.cells.filter((c) => c.shape === "edge");
          const rootName = project.rootModule.name || "Main";
          const isSubModule = Boolean(targetModule && targetModule !== rootName);
          const existingBreadcrumbs = (rawDiagram.metadata as { breadcrumbs?: unknown } | undefined)?.breadcrumbs;
          let breadcrumbs: Array<{ id: string; label: string; uri: string }>;
          if (Array.isArray(existingBreadcrumbs) && existingBreadcrumbs.length > 0) {
            breadcrumbs = existingBreadcrumbs as Array<{ id: string; label: string; uri: string }>;
          } else if (isSubModule && targetModule) {
            // Preserve multi-level hierarchy path from root module to target sub-module
            const queue: string[][] = [[rootName]];
            const visited = new Set<string>([rootName]);
            let foundPath: string[] | null = null;
            while (queue.length > 0) {
              const path = queue.shift()!;
              const curr = path[path.length - 1]!;
              if (curr === targetModule) {
                foundPath = path;
                break;
              }
              const modObj = curr === rootName ? project.rootModule : project.subModules?.get(curr);
              if (modObj) {
                for (const cmp of modObj.components) {
                  const def = cmp.definitionName.includes(":")
                    ? cmp.definitionName.split(":").pop()!
                    : cmp.definitionName;
                  const childKey = project.subModules?.has(def)
                    ? def
                    : project.subModules?.has(cmp.definitionName)
                      ? cmp.definitionName
                      : cmp.instanceName && project.subModules?.has(cmp.instanceName)
                        ? cmp.instanceName
                        : undefined;
                  if (childKey && !visited.has(childKey)) {
                    visited.add(childKey);
                    queue.push([...path, childKey]);
                  }
                }
              }
            }
            const crumbPath = foundPath ?? [rootName, targetModule];
            breadcrumbs = crumbPath.map((mName, idx) => ({
              id: mName,
              label: idx === 0 ? `${mName} (Overview)` : mName,
              uri: params.uri,
            }));
          } else {
            breadcrumbs = [{ id: rootName, label: rootName, uri: params.uri }];
          }
          const pscadResult = {
            nodes: nodes as unknown as DiagramNodeLike[],
            edges: edges as unknown as DiagramEdgeLike[],
            coordinateSystem: null,
            cells: rawDiagram.cells,
            breadcrumbs,
            metadata: {
              ...rawDiagram.metadata,
              currentModule: targetModule || rootName,
              isSubModule,
              breadcrumbs,
            },
          };
          this.setDiagramCacheEntry(pscadCacheKey, { version: pscadVersion, data: pscadResult });
          return pscadResult;
        }
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        this.connection.console.error(`[diagram] Failed to build PSCAD diagram for ${params.uri}: ${msg}`);
      }
      return null;
    }

    // Non-Modelica (SysML2 or generic DSL) — cache by content hash + deduplicate in-flight builds
    if (!params.uri.endsWith(".mo")) {
      const effectiveText =
        params.documentText ??
        this.documentManager.documents.get(params.uri)?.getText() ??
        this.validationService?.lastIndexedText?.get(params.uri) ??
        "";
      const psseOptsSig = params.psseOptions ? JSON.stringify(params.psseOptions) : "";
      const cacheKey = `nonmo:${params.uri}|${params.className ?? ""}|${params.diagramType ?? ""}|${psseOptsSig}`;
      const sidecarSig = params.sidecarContent
        ? `${params.sidecarContent.length}:${simpleHash(params.sidecarContent)}`
        : "";
      const version = `txt:${effectiveText.length}:${simpleHash(effectiveText)}|sc:${sidecarSig}`;

      if (effectiveText) {
        const cachedNonMo = this.diagramCache.get(cacheKey);
        if (cachedNonMo && cachedNonMo.version === version) {
          return cachedNonMo.data;
        }
      }

      const inflightKey = `${cacheKey}|${version}`;
      const existingInflight = this.inflightDiagramBuilds.get(inflightKey);
      if (existingInflight) {
        return existingInflight;
      }

      const buildPromise = (async (): Promise<DiagramDataLike | null> => {
        if (params.sidecarContent) {
          try {
            const lowerUri = params.uri.toLowerCase();
            let parsed: DiagramLayoutLike | undefined;
            if (lowerUri.endsWith(".sysml") || lowerUri.endsWith(".sysml2") || lowerUri.endsWith(".kerml")) {
              const sysmlOps = await resolveSysML2DiagramOps(this);
              parsed = (
                sysmlOps.parseLayout ? sysmlOps.parseLayout(params.sidecarContent) : JSON.parse(params.sidecarContent)
              ) as DiagramLayoutLike | undefined;
            } else {
              parsed = JSON.parse(params.sidecarContent) as DiagramLayoutLike | undefined;
            }
            if (parsed) {
              this.sysml2Layouts.set(params.uri, parsed);
              this.owl2Layouts.set(params.uri, parsed);
            }
          } catch {
            // ignore parse errors
          }
        }
        const isPsseUri = /\.(raw|dyr|sld|drw)($|\?|#)/i.test(params.uri);
        const docLangId = this.documentManager.documents.get(params.uri)?.languageId;
        const detectedSlug = effectiveText ? detectPolyglotLanguage(effectiveText, params.uri)?.slug : undefined;
        const parserTarget =
          detectedSlug || (docLangId && docLangId !== "plaintext" ? docLangId : undefined) || params.uri;
        await this.parserService?.ensureLanguageParserLoaded?.(parserTarget);
        if (!isPsseUri && this.validationService && params.documentText !== undefined) {
          const lastIndexed = this.validationService.lastIndexedText?.get(params.uri);
          if (lastIndexed === undefined || params.documentText !== lastIndexed) {
            if (typeof this.validationService.syncDocumentForDiagram === "function") {
              await this.validationService.syncDocumentForDiagram(params.uri, params.documentText);
            } else if (typeof this.validationService.flushValidation === "function") {
              await this.validationService.flushValidation(params.uri);
            }
          }
        }
        let result: DiagramDataLike | null = null;
        try {
          const dispatchParams =
            params.documentText === undefined && effectiveText ? { ...params, documentText: effectiveText } : params;
          result = (await this.getDiagramDispatch().getData(dispatchParams)) as DiagramDataLike | null;
        } catch (err) {
          this.connection?.console?.warn?.(
            `[diagram] Failed to build diagram for ${params.uri}: ${err instanceof Error ? err.message : String(err)}`,
          );
          return null;
        }
        if (effectiveText && result && !result.isLoading) {
          this.setDiagramCacheEntry(cacheKey, { version, data: result });
        }
        return result;
      })();

      this.inflightDiagramBuilds.set(inflightKey, buildPromise);
      void buildPromise.finally(() => {
        if (this.inflightDiagramBuilds.get(inflightKey) === buildPromise) {
          this.inflightDiagramBuilds.delete(inflightKey);
        }
      });
      return buildPromise;
    }

    // Modelica — check cache first.
    const effectiveUri = params.uri.startsWith("modelscript-lib://global")
      ? "file://" + params.uri.substring("modelscript-lib://global".length)
      : params.uri;

    // Check if the document has pending edits or has not been re-indexed yet.
    // If so, run the fast diagram sync immediately to produce up-to-date CST/index/QueryEngine data without waiting on full lints.
    if (this.validationService) {
      const doc = this.documentManager.documents.get(params.uri) ?? this.documentManager.documents.get(effectiveUri);
      const textToCheck = params.documentText ?? doc?.getText();
      const lastIndexed =
        this.validationService.lastIndexedText?.get(params.uri) ??
        this.validationService.lastIndexedText?.get(effectiveUri);
      const isTextStale = textToCheck !== undefined && (lastIndexed === undefined || textToCheck !== lastIndexed);
      const hasInstances =
        (this.workspaceManager.documentInstances.get(params.uri)?.length ?? 0) > 0 ||
        (this.workspaceManager.documentInstances.get(effectiveUri)?.length ?? 0) > 0;

      if (isTextStale || !hasInstances) {
        if (typeof this.validationService.syncDocumentForDiagram === "function") {
          await this.validationService.syncDocumentForDiagram(params.uri, params.documentText);
          if (effectiveUri !== params.uri) {
            await this.validationService.syncDocumentForDiagram(effectiveUri, params.documentText);
          }
        } else if (typeof this.validationService.flushValidation === "function") {
          await this.validationService.flushValidation(params.uri);
          if (effectiveUri !== params.uri) {
            await this.validationService.flushValidation(effectiveUri);
          }
        }
      }
    }

    const lastIndexedMap = this.validationService?.lastIndexedText;
    const dependenciesReady = this.validationService?.dependenciesReady ?? true;
    const indexedText = params.documentText !== undefined ? params.documentText : lastIndexedMap?.get(effectiveUri);
    const version =
      indexedText != null
        ? `idx:${indexedText.length}:${simpleHash(indexedText)}|${dependenciesReady}`
        : dependenciesReady
          ? "deps-ready"
          : "deps-loading";
    const cacheKey = `${params.uri}|${params.className ?? ""}|${params.diagramType ?? "All"}`;
    const cached = this.diagramCache.get(cacheKey);
    if (cached && cached.version === version) {
      const text = indexedText ?? "";
      let likelyHasComponents = false;
      const treeRoot = this.documentManager.documentTrees.get(effectiveUri)?.tree?.rootNode;
      if (treeRoot) {
        const stack: import("../utils/ast-utils.js").CstNodeLike[] = [treeRoot];
        while (stack.length > 0 && !likelyHasComponents) {
          const n = stack.pop();
          if (!n) continue;
          if (n.type === "component_clause" || (n.type === "annotation_clause" && n.text.includes("Placement"))) {
            likelyHasComponents = true;
            break;
          }
          for (const c of n.children || []) stack.push(c);
        }
      } else {
        likelyHasComponents = hasModelicaDiagramHint(text);
      }
      if (!(likelyHasComponents && (!cached.data?.nodes || cached.data.nodes.length === 0))) {
        this.connection.console.info(`[diagram-perf] cache hit for ${params.uri}`);
        return cached.data;
      }
      this.diagramCache.delete(cacheKey);
    }

    if (!dependenciesReady) {
      return {
        nodes: [],
        edges: [],
        coordinateSystem: { x: -100, y: -100, width: 200, height: 200 },
        diagramBackground: null,
        isLoading: true,
      };
    }

    const t0 = performance.now();
    this.validationService?.beginDiagramRequest?.();
    let endedDiagramRequest = false;
    const finishDiagramRequest = () => {
      if (!endedDiagramRequest) {
        endedDiagramRequest = true;
        this.validationService?.endDiagramRequest?.();
      }
    };

    let classInstance = this.workspaceManager.resolveClassInstance(params.uri, params.className);

    if (!classInstance && params.className) {
      // Requested class was not found in this document (e.g. stale class name from previously open model).
      // Fall back to resolving the primary class instance in this document.
      classInstance = this.workspaceManager.resolveClassInstance(params.uri);
    }

    if (!classInstance) {
      finishDiagramRequest();
      // Dependencies are ready but class instance not yet available (re-validation in progress).
      // Return last cached data to avoid blanking the diagram during the brief window
      // between dependencies loading and re-validation completing.
      if (cached && cached.data?.nodes && cached.data.nodes.length > 0) {
        this.connection.console.info(`[diagram-perf] class not resolved, returning stale cache for ${params.uri}`);
        return cached.data;
      }
      return null;
    }

    const tResolve = performance.now() - t0;

    const inflightKey = `${cacheKey}|${version}`;
    const existingInflight = this.inflightDiagramBuilds.get(inflightKey);
    if (existingInflight) {
      finishDiagramRequest();
      return existingInflight;
    }

    const buildPromise = (async (): Promise<DiagramDataLike | null> => {
      try {
        const tBuild0 = performance.now();
        const ops = getModelicaDiagramOps(this);
        const result = (
          ops.buildDiagramData ? await ops.buildDiagramData(classInstance, params.diagramType) : null
        ) as DiagramDataLike | null;
        const tBuild = performance.now() - tBuild0;
        if (result) {
          result.isLoading = !dependenciesReady;
          const sourceForPortals = indexedText ?? this.documentManager.documents.get(effectiveUri)?.getText();
          const cachedPortalTree = this.documentManager?.documentTrees?.get(effectiveUri)?.tree;
          enrichDiagramWithEmbeddedPortals(
            result as unknown as Parameters<typeof enrichDiagramWithEmbeddedPortals>[0],
            sourceForPortals,
            cachedPortalTree,
          );
        }
        this.connection.console.info(
          `[diagram-perf] ${classInstance.name}: resolve=${tResolve.toFixed(0)}ms build=${tBuild.toFixed(0)}ms nodes=${result?.nodes?.length ?? 0} edges=${result?.edges?.length ?? 0}`,
        );

        // Cache the result (do not cache empty nodes if class actually had component declarations)
        const hasDeclaredComponents = Array.isArray(classInstance.components) && classInstance.components.length > 0;
        if (result && (!hasDeclaredComponents || (result.nodes && result.nodes.length > 0))) {
          this.setDiagramCacheEntry(cacheKey, { version, data: result });
        }

        return result;
      } catch (e: unknown) {
        const msg = e instanceof Error ? e.message : String(e);
        const stack = e instanceof Error ? (e.stack ?? "") : "";
        this.connection.console.error(`[diagram] Error building diagram data: ${msg}\n${stack}`);
        return null;
      } finally {
        finishDiagramRequest();
      }
    })();

    this.inflightDiagramBuilds.set(inflightKey, buildPromise);
    void buildPromise.finally(() => {
      if (this.inflightDiagramBuilds.get(inflightKey) === buildPromise) {
        this.inflightDiagramBuilds.delete(inflightKey);
      }
    });
    return buildPromise;
  }

  /**
   * Returns (lazily initializing if necessary) the multi-language diagram protocol dispatcher
   * configured with Modelica, SysML v2, OWL2, and generic DSL diagram backends.
   */
  getDiagramDispatch(): ReturnType<typeof createDiagramDispatch> {
    if (!this.diagramDispatch) {
      const modelicaBackend = new ModelicaDiagramBackend({
        getDocumentInstances: (uri) => {
          let insts = this.workspaceManager.documentInstances.get(uri);
          if (!insts || insts.length === 0 || typeof insts[0].annotation !== "function") {
            const resolved = this.workspaceManager.resolveClassInstance(uri);
            if (resolved) {
              insts = [resolved];
            }
          }
          return insts as unknown as ReturnType<
            ConstructorParameters<typeof ModelicaDiagramBackend>[0]["getDocumentInstances"]
          >;
        },
        getDocumentText: (uri) => this.documentManager.documents.get(uri)?.getText(),
        resolveClassInstance: (uri: string, name?: string) =>
          this.workspaceManager.resolveClassInstance(uri, name) as unknown as ReturnType<
            ConstructorParameters<typeof ModelicaDiagramBackend>[0]["resolveClassInstance"]
          >,
        getUnifiedIndex: () => {
          try {
            return this.workspaceManager.unifiedWorkspace?.getIndex?.({ eager: false }) ?? null;
          } catch {
            return null;
          }
        },
        isDocumentStale: (uri: string) => {
          if (!this.validationService) return false;
          const doc = this.documentManager.documents.get(uri);
          if (doc && this.validationService.lastIndexedText) {
            const effectiveUri = uri.startsWith("modelscript-lib://global")
              ? "file://" + uri.substring("modelscript-lib://global".length)
              : uri;
            const normUri = effectiveUri.replace(/^([a-z0-9+-]+):\/{1,3}/i, "$1:///");
            const indexedText =
              this.validationService.lastIndexedText.get(uri) ??
              this.validationService.lastIndexedText.get(effectiveUri) ??
              this.validationService.lastIndexedText.get(normUri);
            if (indexedText === undefined || indexedText !== doc.getText()) {
              return true;
            }
          }
          const hasInstances = (this.workspaceManager.documentInstances.get(uri)?.length ?? 0) > 0;
          if (!hasInstances) return true;
          return false;
        },
        flushValidation: async (uri: string) => {
          if (typeof this.validationService?.syncDocumentForDiagram === "function") {
            await this.validationService.syncDocumentForDiagram(uri);
            return;
          }
          if (this.validationService?.flushValidation) {
            await this.validationService.flushValidation(uri);
            return;
          }
          if (this.validationService?.validateTextDocument) {
            const doc = this.documentManager.documents.get(uri);
            if (doc) await this.validationService.validateTextDocument(doc);
          }
        },
      });

      const sysml2Backend = createLazyServiceBackend(async () => {
        const [{ SysML2DiagramBackend }, sysmlOps] = await Promise.all([
          import("@modelscript/sysml2/diagram-backend"),
          resolveSysML2DiagramOps(this),
        ]);
        return new SysML2DiagramBackend({
          resolveCrossLanguageDrop: (unifiedIndex, className, targetLang, docText) =>
            resolveCrossLanguageComponentDrop(
              unifiedIndex as Parameters<typeof resolveCrossLanguageComponentDrop>[0],
              className,
              targetLang,
              docText,
            ),
          getDocumentText: (uri) => this.documentManager.documents.get(uri)?.getText(),
          getLayout: (uri) => {
            let layout = this.sysml2Layouts.get(uri);
            if (!layout && typeof uri === "string" && uri.startsWith("file://")) {
              try {
                const candidates = [fileURLToPath(`${uri}.layout`)];
                const lastDot = uri.lastIndexOf(".");
                if (lastDot !== -1) {
                  candidates.push(fileURLToPath(`${uri.substring(0, lastDot)}.layout`));
                }
                for (const layoutPath of candidates) {
                  if (fs.existsSync(layoutPath)) {
                    const content = fs.readFileSync(layoutPath, "utf-8");
                    layout = sysmlOps.parseLayout ? (sysmlOps.parseLayout(content) ?? undefined) : undefined;
                    if (layout) {
                      this.sysml2Layouts.set(uri, layout);
                      break;
                    }
                  }
                }
              } catch {
                // ignore
              }
            }
            return layout as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["getLayout"]>
            >;
          },
          setLayout: (uri, layout) => {
            this.sysml2Layouts.set(uri, layout as unknown as DiagramLayoutLike);
            if (typeof uri === "string" && uri.startsWith("file://") && layout) {
              try {
                const layoutPath = fileURLToPath(`${uri}.layout`);
                if (sysmlOps.serializeLayout) {
                  fs.writeFileSync(layoutPath, sysmlOps.serializeLayout(layout), "utf-8");
                }
              } catch {
                // ignore
              }
            }
          },
          createEmptyLayout: () =>
            (sysmlOps.createEmptyLayout
              ? sysmlOps.createEmptyLayout()
              : { elements: {}, connections: {} }) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["createEmptyLayout"]>
            >,
          updateElementPositions: (...args: unknown[]) =>
            sysmlOps.updateElementPositions?.(...args) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["updateElementPositions"]>
            >,
          updateConnectionVertices: (...args: unknown[]) =>
            sysmlOps.updateConnectionVertices?.(...args) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["updateConnectionVertices"]>
            >,
          removeElements: (...args: unknown[]) =>
            sysmlOps.removeElements?.(...args) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["removeElements"]>
            >,
          renameElement: (...args: unknown[]) =>
            sysmlOps.renameElement?.(...args) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["renameElement"]>
            >,
          serializeLayout: (layout) =>
            sysmlOps.serializeLayout ? sysmlOps.serializeLayout(layout) : JSON.stringify(layout, null, 2) + "\n",
          parseLayout: (text) =>
            (sysmlOps.parseLayout ? sysmlOps.parseLayout(text) : JSON.parse(text)) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["parseLayout"]>
            >,
          getSidecarUri: (uri) =>
            sysmlOps.layoutUriFromSysmlUri ? sysmlOps.layoutUriFromSysmlUri(uri) : `${uri}.layout`,
          buildDiagramData: (params) => {
            // Delegate to the existing SysML2 diagram data builder inline
            try {
              const sysmlIdx = this.workspaceManager.getWorkspaceIndex?.("sysml2") as
                { ensureIndexed?: (uri: string) => void } | undefined;
              sysmlIdx?.ensureIndexed?.(params.uri);
              const unified = this.workspaceManager.unifiedWorkspace.getIndex();
              const diagramTypeRaw = params.diagramType ?? "All";
              const validTypes = [
                "All",
                "BDD",
                "IBD",
                "StateMachine",
                "Activity",
                "UseCase",
                "Requirement",
                "Parametric",
                "Sequence",
                "Package",
              ] as const;
              const matchedType = validTypes.find((t) => t.toLowerCase() === diagramTypeRaw.toLowerCase());
              const diagramType = matchedType ?? "All";
              const data = (
                sysmlOps.buildSysML2DiagramData
                  ? sysmlOps.buildSysML2DiagramData(unified, params.uri, undefined, diagramType)
                  : null
              ) as DiagramDataLike | null;

              // Merge stored layout positions
              let layout = this.sysml2Layouts.get(params.uri);
              if (!layout && typeof params.uri === "string" && params.uri.startsWith("file://")) {
                try {
                  const candidates = [fileURLToPath(`${params.uri}.layout`)];
                  const lastDot = params.uri.lastIndexOf(".");
                  if (lastDot !== -1) {
                    candidates.push(fileURLToPath(`${params.uri.substring(0, lastDot)}.layout`));
                  }
                  for (const layoutPath of candidates) {
                    if (fs.existsSync(layoutPath)) {
                      const content = fs.readFileSync(layoutPath, "utf-8");
                      const parsed = (
                        sysmlOps.parseLayout ? sysmlOps.parseLayout(content) : JSON.parse(content)
                      ) as DiagramLayoutLike | null;
                      if (parsed) {
                        layout = parsed;
                        this.sysml2Layouts.set(params.uri, parsed);
                        break;
                      }
                    }
                  }
                } catch {
                  // ignore
                }
              }
              if (layout && data) {
                const nodeSymMap = new Map<
                  string,
                  { id: number; name?: string | undefined; resourceId?: string | undefined }
                >();
                const resSymIds = unified.symbolsByResource?.get(params.uri);
                if (resSymIds) {
                  for (const id of resSymIds) {
                    const s = unified.symbols.get(id);
                    if (s) nodeSymMap.set(`n_${s.id}`, s);
                  }
                } else {
                  for (const s of unified.symbols.values()) {
                    if (s.resourceId === params.uri) {
                      nodeSymMap.set(`n_${s.id}`, s);
                    }
                  }
                }

                const nodeIdToName = new Map<string, string>();
                for (const node of data.nodes ?? []) {
                  const sym = nodeSymMap.get(node.id);
                  const resolvedName = sym?.name ?? node.name ?? node.label;
                  if (resolvedName) {
                    nodeIdToName.set(node.id, resolvedName);
                  }
                }

                if (layout.elements && data.nodes) {
                  const nodeById = new Map<string, (typeof data.nodes)[number]>();
                  for (const node of data.nodes) {
                    nodeById.set(node.id, node);
                    const sym = nodeSymMap.get(node.id);
                    const name = sym?.name;
                    const symbolId = sym ? String(sym.id) : undefined;
                    const el = sysmlOps.findElementLayout
                      ? sysmlOps.findElementLayout(layout, name ?? "", symbolId)
                      : name
                        ? layout.elements[name]
                        : undefined;
                    if (el) {
                      if (el.x !== undefined) node.x = el.x;
                      if (el.y !== undefined) node.y = el.y;
                      // Never shrink a node below its computed text/compartment minimum dimensions
                      if (el.width && el.width > (node.width ?? 0)) node.width = el.width;
                      if (el.height && el.height > (node.height ?? 0)) node.height = el.height;
                      node.autoLayout = false;
                      const existingData = ((node as { data?: Record<string, unknown> }).data ?? {}) as Record<
                        string,
                        unknown
                      >;
                      (node as { data?: Record<string, unknown> }).data = {
                        ...existingData,
                        hasExplicitPosition: true,
                      };
                    }
                  }

                  // If a node has an explicit saved position outside its parent package bounds (or the parent
                  // itself is auto-laid out), detach its visual parent so it stays at its exact drop location.
                  for (const node of data.nodes) {
                    const nodeParent = (node as { parent?: string }).parent;
                    const nodeData = (node as { data?: Record<string, unknown> }).data;
                    if (!nodeParent || nodeData?.["hasExplicitPosition"] !== true) continue;
                    const parentNode = nodeById.get(nodeParent);
                    if (!parentNode) continue;
                    const parentData = (parentNode as { data?: Record<string, unknown> }).data;
                    if (parentData?.["hasExplicitPosition"] !== true) {
                      delete (node as { parent?: string }).parent;
                      continue;
                    }
                    const px = parentNode.x ?? 0;
                    const py = parentNode.y ?? 0;
                    const pw = parentNode.width ?? 0;
                    const ph = parentNode.height ?? 0;
                    const nx = node.x ?? 0;
                    const ny = node.y ?? 0;
                    if (pw > 0 && ph > 0 && (nx < px || ny < py || nx > px + pw || ny > py + ph)) {
                      delete (node as { parent?: string }).parent;
                    }
                  }
                }
                if (layout.connections && data.edges) {
                  const resolveEndpointCandidates = (
                    ep: string | { cell?: string | undefined; port?: string | undefined } | undefined,
                  ): string[] => {
                    if (!ep) return [];
                    const rawCell = typeof ep === "string" ? ep : ep.cell;
                    const rawPort = typeof ep === "string" ? undefined : ep.port;
                    if (!rawCell) return [];

                    let cellOnly = rawCell;
                    let portOnly = rawPort;
                    if (!portOnly && !nodeIdToName.has(rawCell)) {
                      const dotIdx = rawCell.indexOf(".");
                      if (dotIdx !== -1) {
                        cellOnly = rawCell.slice(0, dotIdx);
                        portOnly = rawCell.slice(dotIdx + 1);
                      }
                    }

                    let name = nodeIdToName.get(cellOnly);
                    if (!name && cellOnly.startsWith("n_")) {
                      const symId = cellOnly.slice(2);
                      const sym = [...unified.symbols.values()].find(
                        (s) => String(s.id) === symId && s.resourceId === params.uri,
                      );
                      if (sym?.name) name = sym.name;
                    }

                    const candidates: string[] = [];
                    if (name) {
                      if (portOnly) candidates.push(`${name}.${portOnly}`);
                      candidates.push(name);
                    }
                    if (portOnly) candidates.push(`${cellOnly}.${portOnly}`);
                    candidates.push(cellOnly);
                    if (rawCell !== cellOnly) candidates.push(rawCell);
                    return [...new Set(candidates)];
                  };

                  for (const edge of data.edges) {
                    let conn = layout.connections[edge.id];
                    if (!conn) {
                      const srcCands = resolveEndpointCandidates(edge.source);
                      const tgtCands = resolveEndpointCandidates(edge.target);
                      for (const s of srcCands) {
                        for (const t of tgtCands) {
                          const hit = layout.connections[`${s}→${t}`];
                          if (hit) {
                            conn = hit;
                            break;
                          }
                        }
                        if (conn) break;
                      }
                    }
                    if (conn) {
                      const verts = Array.isArray(conn) ? conn : conn.vertices;
                      if (verts) {
                        edge.vertices = verts;
                      }
                    }
                  }
                }
              }
              return data as ReturnType<
                NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["buildDiagramData"]>
              >;
            } catch (e: unknown) {
              const msg = e instanceof Error ? e.message : String(e);
              const stack = e instanceof Error ? (e.stack ?? "") : "";
              this.connection.console.error(`[sysml2-diagram] Error building diagram data: ${msg}\n${stack}`);
              return null;
            }
          },
          getSysML2Parser: () => {
            if (this.parserService?.isParserReady?.("sysml2")) {
              return this.parserService.getParser?.("sysml2") as ReturnType<
                NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["getSysML2Parser"]>
              >;
            }
            const p = globalLanguageRegistry.getPluginById("sysml2")?.parser;
            return (p ?? null) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["getSysML2Parser"]>
            >;
          },
          computeConnectionInsert: (...args: unknown[]) =>
            (sysmlOps.computeSysML2ConnectionInsert?.(...args) ?? []) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["computeConnectionInsert"]>
            >,
          computeConnectionDelete: (...args: unknown[]) =>
            (sysmlOps.computeSysML2ConnectionDelete?.(...args) ?? []) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["computeConnectionDelete"]>
            >,
          computeElementInsert: (...args: unknown[]) =>
            (sysmlOps.computeSysML2ElementInsert?.(...args) ?? []) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["computeElementInsert"]>
            >,
          computeElementDelete: (...args: unknown[]) =>
            (sysmlOps.computeSysML2ElementDelete?.(...args) ?? []) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["computeElementDelete"]>
            >,
          generateUniqueName: (...args: unknown[]) => sysmlOps.generateUniqueName?.(...args) ?? "element",
          computeNameEdit: (...args: unknown[]) =>
            (sysmlOps.computeSysML2NameEdit?.(...args) ?? []) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["computeNameEdit"]>
            >,
          computeDescriptionEdit: (...args: unknown[]) =>
            (sysmlOps.computeSysML2DescriptionEdit?.(...args) ?? []) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["computeDescriptionEdit"]>
            >,
          computeParameterEdit: (...args: unknown[]) =>
            (sysmlOps.computeSysML2ParameterEdit?.(...args) ?? []) as ReturnType<
              NonNullable<ConstructorParameters<typeof SysML2DiagramBackend>[0]["computeParameterEdit"]>
            >,
          getSymbolData: (uri, componentName) => {
            try {
              const unified = this.workspaceManager.unifiedWorkspace.getIndex();
              // Find the symbol matching the component name in this document
              for (const [, sym] of unified.symbols) {
                if (sym.resourceId === uri && sym.name === componentName) {
                  // Get children of this symbol
                  const childIds = unified.childrenOf?.get(sym.id) ?? [];
                  const children: {
                    name: string;
                    ruleName: string;
                    value?: string | undefined;
                    description?: string | undefined;
                  }[] = [];
                  for (const childId of childIds) {
                    const child = unified.symbols.get(childId);
                    if (child && child.name) {
                      const meta = child.metadata as Record<string, unknown> | undefined;
                      children.push({
                        name: child.name,
                        ruleName: child.ruleName,
                        value: typeof meta?.["defaultValue"] === "string" ? meta["defaultValue"] : undefined,
                        description: typeof meta?.["description"] === "string" ? meta["description"] : undefined,
                      });
                    }
                  }
                  // Try to extract doc comment from CST node or source slice
                  let description: string | undefined;
                  const docText = this.documentManager.documents.get(uri)?.getText();
                  const startOff = sym.startOffset;
                  const endOff = sym.endOffset;
                  const treeRoot = this.documentManager.documentTrees.get(uri)?.tree?.rootNode;
                  if (treeRoot && typeof startOff === "number" && typeof endOff === "number") {
                    const stack: import("../utils/ast-utils.js").CstNodeLike[] = [treeRoot];
                    while (stack.length > 0) {
                      const n = stack.pop();
                      if (!n) continue;
                      if (
                        typeof n.startIndex === "number" &&
                        n.startIndex >= startOff &&
                        typeof n.endIndex === "number" &&
                        n.endIndex <= endOff &&
                        (n.type === "Documentation" || n.type === "DOC_COMMENT" || n.type === "COMMENT")
                      ) {
                        description = extractDocCommentBody(n.text);
                        if (description !== undefined) break;
                      }
                      for (let i = (n.children?.length ?? 0) - 1; i >= 0; i--) {
                        const ch = n.children?.[i];
                        if (ch) stack.push(ch);
                      }
                    }
                  }
                  if (
                    description === undefined &&
                    docText &&
                    typeof startOff === "number" &&
                    typeof endOff === "number"
                  ) {
                    description = extractDocCommentBody(docText.substring(startOff, endOff));
                  }
                  return {
                    ruleName: sym.ruleName,
                    name: sym.name,
                    description,
                    children,
                  };
                }
              }
              return null;
            } catch (e) {
              this.connection.console.error(`[sysml2] Error getting symbol data: ${e}`);
              return null;
            }
          },
          getUnifiedIndex: () => {
            try {
              return this.workspaceManager.unifiedWorkspace?.getIndex?.({ eager: false }) ?? null;
            } catch {
              return null;
            }
          },
        });
      });

      const wsExt = this.workspaceManager as unknown as {
        scopeResolver?: unknown;
        getLanguageForUri?: (uri: string) => { diagram?: unknown } | undefined;
      };

      const genericBackend = new GenericDSLDiagramBackend({
        getDocumentText: (uri) => this.documentManager.documents.get(uri)?.getText(),
        getSymbolIndex: () => {
          try {
            return this.workspaceManager.unifiedWorkspace.getIndex();
          } catch {
            return undefined;
          }
        },
        getScopeResolver: () => {
          try {
            return wsExt.scopeResolver as ReturnType<
              NonNullable<ConstructorParameters<typeof GenericDSLDiagramBackend>[0]["getScopeResolver"]>
            >;
          } catch {
            return undefined;
          }
        },
        getParser: (langId) =>
          this.parserService?.getParser?.(langId) as ReturnType<
            NonNullable<ConstructorParameters<typeof GenericDSLDiagramBackend>[0]["getParser"]>
          >,
        getDiagramConfig: (uri) => {
          try {
            const plugin = globalLanguageRegistry.getPluginForUri(uri);
            if (plugin?.languageDef?.diagram) {
              return plugin.languageDef.diagram as ReturnType<
                NonNullable<ConstructorParameters<typeof GenericDSLDiagramBackend>[0]["getDiagramConfig"]>
              >;
            }
            const lang = wsExt.getLanguageForUri?.(uri);
            return lang?.diagram as ReturnType<
              NonNullable<ConstructorParameters<typeof GenericDSLDiagramBackend>[0]["getDiagramConfig"]>
            >;
          } catch {
            return undefined;
          }
        },
      });

      const owl2Backend = createLazyServiceBackend(async () => {
        const [{ Owl2DiagramBackend }, { TableauReasoner }] = await Promise.all([
          import("@modelscript/owl2/diagram"),
          import("@modelscript/ontology"),
        ]);
        return new Owl2DiagramBackend({
          getDocumentText: (uri) => this.documentManager.documents.get(uri)?.getText(),
          getAxioms: (uri) => {
            const store = this.workspaceManager.unifiedWorkspace?.owl2Store;
            if (store) {
              const uriAxioms = store.axiomsBySource?.get(uri);
              if (uriAxioms && uriAxioms.length > 0) return [...uriAxioms];
              if (store.axioms && store.axioms.length > 0) return [...store.axioms];
            }
            return [];
          },
          getInferredSubClassOf: (_uri, axioms) => {
            if (!axioms || axioms.length === 0) return [];
            try {
              const reasoner: TableauReasonerType = new TableauReasoner();
              reasoner.loadOntology(axioms as Parameters<TableauReasonerType["loadOntology"]>[0]);
              reasoner.classify();
              const taxonomy = reasoner.getTaxonomy();
              const pairs: { subClassIri: string; superClassIri: string }[] = [];
              if (Array.isArray(taxonomy)) {
                for (const node of taxonomy) {
                  for (const sup of node.directSuperClasses || []) {
                    if (sup !== "owl:Thing" && sup !== node.iri) {
                      pairs.push({ subClassIri: node.iri, superClassIri: sup });
                    }
                  }
                }
              }
              return pairs;
            } catch {
              return [];
            }
          },

          getLayout: (uri) => {
            let layout = this.owl2Layouts.get(uri);
            if (!layout && typeof uri === "string" && uri.startsWith("file://")) {
              try {
                const layoutPath = fileURLToPath(`${uri}.layout`);
                if (fs.existsSync(layoutPath)) {
                  const content = fs.readFileSync(layoutPath, "utf-8");
                  layout = JSON.parse(content);
                  if (layout) this.owl2Layouts.set(uri, layout);
                }
              } catch {
                // ignore
              }
            }
            return layout;
          },
          setLayout: (uri, layout) => {
            this.owl2Layouts.set(uri, layout);
            if (typeof uri === "string" && uri.startsWith("file://")) {
              try {
                const layoutPath = fileURLToPath(`${uri}.layout`);
                fs.writeFileSync(layoutPath, JSON.stringify(layout, null, 2), "utf-8");
              } catch {
                // ignore
              }
            }
          },
          createEmptyLayout: () => ({ elements: {}, connections: {} }),
          updateElementPositions: (layout, items) => {
            const updated = { ...layout, elements: { ...(layout?.elements ?? {}) } };
            for (const item of items) {
              updated.elements[item.name] = {
                x: item.x,
                y: item.y,
                width: item.width,
                height: item.height,
              };
            }
            return updated;
          },
          updateConnectionVertices: (layout, updates) => {
            const prevConns = (layout as DiagramLayoutLike | undefined)?.connections ?? {};
            const updated: DiagramLayoutLike = { ...layout, connections: { ...prevConns } };
            for (const u of updates) {
              updated.connections![u.id] = u.vertices;
            }
            return updated;
          },
          removeElements: (layout, names) => {
            const updated = { ...layout, elements: { ...(layout?.elements ?? {}) } };
            const nameSet = new Set(names);
            updated.elements = Object.fromEntries(
              Object.entries(updated.elements).filter(([key]) => !nameSet.has(key)),
            );
            return updated;
          },
        });
      });

      this.diagramDispatch = createDiagramDispatch({
        modelica: modelicaBackend,
        sysml2: sysml2Backend,
        generic: genericBackend,
        owl2: owl2Backend,
        getDocumentText: (uri) => this.documentManager.documents.get(uri)?.getText(),
        getUnifiedIndex: () => {
          try {
            return this.workspaceManager.unifiedWorkspace?.getIndex?.({ eager: false }) ?? null;
          } catch {
            return null;
          }
        },
      });
    }
    return this.diagramDispatch;
  }
}
