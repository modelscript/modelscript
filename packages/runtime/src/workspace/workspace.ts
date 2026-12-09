// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  extractValidWasmCstRoot,
  indexSymbolsFromWasmCst,
  type DslAddSymbolOptions,
  type DslBuiltinSymbol,
  type DslIndexFileContext,
  type DslSymbolInput,
  type LanguageIndexingConfig,
  type PolyglotConfig,
  type SyntheticSymbolSpec,
  type WorkspaceIndexingHooks,
} from "@modelscript/dsl";
import { WasmOntologyStore } from "@modelscript/ontology";
import { PolyglotTransformer, type PolyglotNode } from "../interop/polyglot-transformer.js";
import { TggCorrespondenceIndexer, TggSymbolProjectionTable } from "../interop/tgg-correspondence-indexer.js";
import { DigitalThreadHypergraph } from "../interop/thread_hypergraph.js";
import {
  getLanguageDomainId,
  getSymbolDomain,
  LanguageDomainId,
  makePolyglotSymbolId,
  type IndexerHook,
  type QueryDB,
  type SymbolEntry,
  type SymbolId,
  type SymbolIndex,
} from "../runtime.js";
import { computeEditRanges, type EditRange } from "../util/diff.js";
import { WorkspaceTypeRegistry } from "../util/type_registry.js";
import type { CorrespondenceIndexLike } from "./query_engine.js";

/**
 * Common interface implemented by single-language (`LanguageWorkspaceIndex`) and
 * polyglot (`UnifiedWorkspace`) workspace symbol indices.
 */
export interface IWorkspaceIndex {
  /** Monotonically increasing document/symbol mutation counter. */
  readonly version: number;
  /** Monotonically increasing counter incremented only when symbol signatures or hierarchy change. */
  readonly structuralRevision?: number | undefined;
  /** Total number of registered documents in the workspace. */
  readonly fileCount?: number | undefined;
  /** Canonical index accessor returning the unified `SymbolIndex` (`eager: true` forces evaluation of pending lazy loaders). */
  getIndex?(options?: { eager?: boolean | undefined }): SymbolIndex;
  /** Asynchronously materializes and returns the unified `SymbolIndex`. */
  getIndexAsync?(): Promise<SymbolIndex>;
  /** Returns a lightweight top-level skeleton `SymbolIndex` for workspace navigation. */
  getSkeletonIndex?(): SymbolIndex;
  /** Replaces the unified `SymbolIndex` with a prebuilt index and synchronizes ID/file tables. */
  setUnifiedIndex?(index: SymbolIndex): void;
}

/**
 * Compact WebAssembly Tier 1 declaration stub record representing a symbol's location,
 * hierarchy link, and Merkle hash in linear memory.
 */
export interface WasmStubSymbol {
  /** Integer file identifier assigned by `LanguageWorkspaceIndex.getFileId()`. */
  fileId: number;
  /** Unique integer symbol identifier within the workspace index. */
  symbolId: number;
  /** Enclosing parent symbol ID (`0` for top-level declarations). */
  parentSymbolId: number;
  /** Numeric symbol kind tag. */
  kind: number;
  /** Bitmask of declaration flags (e.g. visibility, variability, replaceable). */
  flags: number;
  /** 32-bit hash of the symbol's simple name for SIMD lookup acceleration. */
  nameHash: number;
  /** Start character offset of the declaration in its source file. */
  startOffset: number;
  /** End character offset of the declaration in its source file. */
  endOffset: number;
  /** Optional low 32 bits of the declaration's structural Merkle hash. */
  merkleLow?: number | undefined;
  /** Optional high 32 bits of the declaration's structural Merkle hash. */
  merkleHigh?: number | undefined;
}

/**
 * Low-level WebAssembly Tier 1 symbol stub store interface exported by language indexer modules.
 */
export interface WasmLanguageInstance {
  /** Registers a symbol stub in WebAssembly linear memory and returns its assigned stub ID. */
  registerSymbol(
    fileId: number,
    symbolId: number,
    parentSymbolId: number,
    kind: number,
    flags: number,
    name: string,
    startOffset: number,
    endOffset: number,
    merkleLow?: number,
    merkleHigh?: number,
    parentFqn?: string,
  ): number;
  /** Associates a file ID with its enclosing `within` package FQN in the WASM stub table. */
  registerFileParentFQN(fileId: number, parentFQN: string): void;
  /** Binds a fully qualified name string to a stub ID in the WASM FQN table. */
  bindFqnStub(fqn: string, stubId: number): void;
  /** Links a child stub ID to its parent package FQN and returns the resolved parent stub ID. */
  stitchParentFQN(childStubId: number, parentFQN: string): number;
  /** Removes all symbol stubs registered for `fileId` (or all files when `fileId` is `0`/omitted). */
  clearFileStubs(fileId?: number): void;
  /** Finds all declaration stubs matching `name`. */
  findStubsByName(name: string): WasmStubSymbol[];
  /** SIMD-accelerated stub lookup by `name`, prioritizing results from `preferredFileId`. */
  findStubsByNameSIMD(name: string, preferredFileId?: number): WasmStubSymbol[];
  /** Returns all declaration stubs registered for `fileId`. */
  getFileSymbols(fileId: number): WasmStubSymbol[];
  /** Returns all direct child stubs of `parentSymbolId`. */
  getStubChildren(parentSymbolId: number): WasmStubSymbol[];
  /** Returns the total number of stubs stored in linear memory. */
  getStubCount(): number;
  /** Serializes the WASM stub store and string pool into a compact binary snapshot. */
  exportStubBinary(): Uint8Array;
  /** Deserializes a binary snapshot into the WASM stub store. */
  importStubBinary(buffer: Uint8Array): boolean;
  /** Bulk-inserts packed `Uint32Array` stub records produced by background worker threads. */
  bulkRegisterStubs(payload: Uint32Array): number;
  /** Computes the 32-bit FNV/hash of `str` used by the WASM stub table. */
  hashString(str: string): number;
}

/** Structural interface for a green CST node produced by `@modelscript/dsl` WASM GLR parsers. */
export interface WorkspaceCstNode {
  type?: string | undefined;
  text?: string | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  merkleLow?: number | undefined;
  merkleHigh?: number | undefined;
  parent?: WorkspaceCstNode | null | undefined;
  children?: readonly WorkspaceCstNode[] | undefined;
  namedChildren?: readonly WorkspaceCstNode[] | undefined;
  tree?: WorkspaceCstTree | undefined;
  childForFieldName?: ((fieldName: string) => WorkspaceCstNode | null | undefined) | undefined;
  descendantForIndex?: ((start: number, end?: number) => WorkspaceCstNode | null | undefined) | undefined;
  descendantForByteRange?: ((start: number, end?: number) => WorkspaceCstNode | null | undefined) | undefined;
}

/** Structural interface for a parsed syntax tree stored in `UnifiedWorkspace` / `LanguageWorkspaceIndex`. */
export interface WorkspaceCstTree {
  rootNode?: WorkspaceCstNode | null | undefined;
  sourceCode?: string | undefined;
  text?: string | undefined;
  delete?: (() => void) | undefined;
  getText?: ((...args: never[]) => string | null | undefined) | undefined;
  getNode?: ((...args: never[]) => unknown) | undefined;
}

/** Incremental edit bounds passed to WASM GLR `parser.parse()`. */
export interface ParseEditBounds {
  editStart?: number | undefined;
  editOldEnd?: number | undefined;
  editNewEnd?: number | undefined;
  uri?: string | undefined;
}

/** Structural interface for a WASM GLR parser registered with `UnifiedWorkspace`. */
export interface WorkspaceParser {
  parse(
    input: string,
    oldTree?: WorkspaceCstTree | null,
    editStart?: number,
    editOldEnd?: number,
    editNewEnd?: number,
    uri?: string,
  ): WorkspaceCstTree | null | undefined;
  removeDocument?: ((uri: string) => void) | undefined;
}

/** Per-document CST handle stored by `LanguageWorkspaceIndex`. */
export interface LanguageWorkspaceDocument {
  uri: string;
  tree: WorkspaceCstTree;
  getText?: (() => string) | undefined;
}

/** Serialized or in-memory `SymbolIndex` payload accepted by `LanguageWorkspaceIndex.hydrate()`. */
export interface HydratableSymbolIndex {
  symbols?: Map<SymbolId | string, Partial<SymbolEntry>> | Record<string, Partial<SymbolEntry>> | undefined;
  byName?: Map<string, SymbolId[]> | Record<string, SymbolId[]> | undefined;
  childrenOf?: Map<SymbolId | string | null, SymbolId[]> | Record<string, SymbolId[]> | undefined;
}

/** Structural interface for language workspace indices or raw `SymbolIndex` objects registered in `UnifiedWorkspace`. */
export interface RegisteredWorkspaceLike extends Partial<IWorkspaceIndex> {
  __delegatesToUnifiedWorkspace?: UnifiedWorkspace | undefined;
  indexDocument?(
    uri: string,
    loader?: () => WorkspaceCstNode | null | undefined,
    parentFQN?: string,
    editRanges?: readonly { startOffset: number; endOffset: number }[],
    lazy?: boolean,
  ): number;
  register?(
    uri: string,
    loader?: () => WorkspaceCstNode | null | undefined,
    parentFQN?: string,
    editRanges?: readonly { startOffset: number; endOffset: number }[],
  ): number;
  clear?(uri?: string): void;
  getFileIndex?(uri: string): SymbolIndex | undefined;
  getFileStructuralRevision?(uri: string): number;
  takeGlobalChangedIds?(): { changedIds: Set<SymbolId>; structuralChangedIds?: Set<SymbolId> | undefined } | null;
  takeLazyChangedIds?(): { changedIds: Set<SymbolId>; structuralChangedIds: Set<SymbolId> } | null;
  ensureChildrenIndexed?(parentFQN?: string): void;
  ensureFQNIndexed?(fqn: string): void;
  getFileUriForFQN?(fqn: string): string | undefined;
  hasPendingChildren?(parentFQN?: string): boolean;
  symbols?: Map<SymbolId, SymbolEntry> | undefined;
  byName?: Map<string, SymbolId[]> | undefined;
  childrenOf?: Map<SymbolId | null, SymbolId[]> | undefined;
  fileIndices?: Map<string, SymbolIndex> | undefined;
}

/** Structural interface for language `WasmQueryEngine` instances registered in `UnifiedWorkspace`. */
export interface WorkspaceQueryEngineLike {
  query?<T = unknown>(queryName: string, id: SymbolId): T;
  queryWith?<T = unknown>(queryName: string, id: SymbolId, args: Record<string, unknown>, hashOverride?: string): T;
  toQueryDB?(): QueryDB;
  setCorrespondenceIndex?(
    corr: CorrespondenceIndexLike | undefined,
    slotMap?: Map<SymbolId, number>,
    slotsBySymbol?: Map<SymbolId, Set<number>>,
  ): void;
  getCorrespondenceIndex?(): CorrespondenceIndexLike | undefined;
  updateIndex?(
    newIndex: SymbolIndex,
    uri?: string,
    changedSymbolIds?: Set<SymbolId>,
    structuralChangedIds?: Set<SymbolId>,
    changedNames?: Set<string>,
  ): void;
  invalidate?(changedSymbolIds: Set<SymbolId>, structuralChangedIds?: Set<SymbolId>): void;
  index?: SymbolIndex | undefined;
}

/** Structural interface for declarative language definitions / configs registered in `UnifiedWorkspace`. */
export interface LanguageDefinitionLike {
  name?: string | undefined;
  priority?: number | undefined;
  polyglot?: PolyglotConfig | undefined;
  fileExtensions?: readonly string[] | undefined;
  lsp?:
    | {
        fileExtensions?: readonly string[] | undefined;
        fileExtension?: string | undefined;
      }
    | undefined;
  indexing?:
    | LanguageIndexingConfig
    | {
        builtins?: readonly DslBuiltinSymbol[] | (() => readonly DslBuiltinSymbol[]) | undefined;
        indexFile?: ((ctx: DslIndexFileContext) => void) | undefined;
        indexerHooks?:
          | readonly IndexerHook[]
          | (() => readonly IndexerHook[])
          | readonly unknown[]
          | (() => readonly unknown[])
          | undefined;
        packageHierarchy?: boolean | undefined;
        canIndex?: ((uri: string, text: string) => boolean) | undefined;
        workspaceHooks?: WorkspaceIndexingHooks | undefined;
      }
    | undefined;
}

/**
 * Searches a CST node and its non-body descendants for a child matching `fieldName`
 * (or an identifier child when `fieldName === "name"`).
 */
function findDescendantByFieldName(node: WorkspaceCstNode, fieldName: string): WorkspaceCstNode | null {
  const direct = node.childForFieldName ? (node.childForFieldName(fieldName) ?? null) : null;
  if (direct) return direct;
  if (fieldName === "name" && node.children) {
    const directId = node.children.find((c) => c.type === "identifier" || c.type === "IDENT");
    if (directId) return directId;
  }
  for (const child of node.children || []) {
    const type = child.type || "";
    if (type === "{" || type === "_DefinitionBody" || type === "_UsageBody") {
      break;
    }
    if (
      type.endsWith("Body") ||
      type.endsWith("BodyItem") ||
      type.endsWith("BodyElement") ||
      type.endsWith("Member") ||
      type.endsWith("Section") ||
      type === "class_body" ||
      type === "body"
    ) {
      continue;
    }
    const found = findDescendantByFieldName(child, fieldName);
    if (found) return found;
  }
  return null;
}

/**
 * Resolves a dot-separated field path (e.g. `"parent.name"`, `"$self"`, or `"type_specifier"`)
 * starting from `node` in the CST.
 */
function resolveFieldPath(node: WorkspaceCstNode, fieldPath: string): WorkspaceCstNode | null {
  if (!fieldPath || fieldPath === "$self") return node;
  if (!fieldPath.includes(".")) {
    if (fieldPath === "parent") return node.parent ?? null;
    let child: WorkspaceCstNode | null = node.childForFieldName ? (node.childForFieldName(fieldPath) ?? null) : null;
    if (!child) {
      const children: readonly WorkspaceCstNode[] = node.children || [];
      const pascalType = fieldPath.charAt(0).toUpperCase() + fieldPath.slice(1);
      child = children.find((c) => c.type === pascalType || c.type === fieldPath) ?? null;
    }
    if (!child) {
      child = findDescendantByFieldName(node, fieldPath);
    }
    return child;
  }
  const parts = fieldPath.split(".");
  let current: WorkspaceCstNode | null = node;

  for (const part of parts) {
    if (!current) return null;
    if (part === "parent") {
      current = current.parent ?? null;
    } else {
      let child: WorkspaceCstNode | null = current.childForFieldName ? (current.childForFieldName(part) ?? null) : null;
      if (!child) {
        const children: readonly WorkspaceCstNode[] = current.children || [];
        const pascalType = part.charAt(0).toUpperCase() + part.slice(1);
        child = children.find((c) => c.type === pascalType || c.type === part) ?? null;
      }
      if (!child) {
        child = findDescendantByFieldName(current, part);
      }
      current = child;
    }
  }

  return current;
}

/** Returns the trimmed source text of a CST node, or `""` if unavailable. */
function getNodeText(node: WorkspaceCstNode): string {
  return node.text ? node.text.trim() : "";
}

/** Scans direct CST children of `node` for a modifier or direction keyword token matching `fieldName`. */
function scanForKeyword(node: WorkspaceCstNode, fieldName: string): string | null {
  let keyword: string | null = null;
  let keywords: string[] | null = null;

  if (fieldName === "direction") {
    keywords = ["in", "out", "inout"];
  } else if (fieldName.startsWith("is") && fieldName.length > 2) {
    keyword = fieldName.slice(2, 3).toLowerCase() + fieldName.slice(3);
  } else {
    keyword = fieldName;
  }

  const children = node.children || [];
  for (const child of children) {
    const t = child.type;
    if (!t) continue;
    if (keywords) {
      if (keywords.includes(t)) return t;
    } else if (keyword && t === keyword) {
      return t;
    }
  }
  return null;
}

/** Compiled segment for dot-path traversal in `mem32`. */
interface CompiledFieldSegment {
  part: string;
  snake: string;
  camel: string;
  pascal: string;
  isSelf: boolean;
  isParent: boolean;
}

/** Compiled field lookup metadata cached once per `IndexerHook`. */
interface CompiledMetaField {
  key: string;
  fieldPath: string;
  isRangeKey: boolean;
  isSelf: boolean;
  isSimple: boolean;
  part: string;
  snake: string;
  camel: string;
  pascal: string;
  kwSingle: string | null;
  kwList: readonly string[] | null;
  dotSegments: readonly CompiledFieldSegment[] | null;
}

interface CompiledInheritPart {
  path: string;
  snake: string;
  camel: string;
  pascal: string;
  isSelf: boolean;
}

interface CompiledHookInfo {
  hook: IndexerHook;
  canExtractLinearFast: boolean;
  allMetaLinear: boolean;
  exportsSelfOnly: boolean;
  inheritsSimpleOnly: boolean;
  namePath: string;
  namePathKind: 0 | 1 | 2 | 3;
  nameSnake: string;
  nameCamel: string;
  namePascal: string;
  nameDotSegments: readonly CompiledFieldSegment[] | null;
  metaFields: readonly CompiledMetaField[];
  inheritParts: readonly CompiledInheritPart[];
}

const EMPTY_COMPILED_META_FIELDS: readonly CompiledMetaField[] = Object.freeze([]);
const EMPTY_COMPILED_INHERIT_PARTS: readonly CompiledInheritPart[] = Object.freeze([]);
const compiledHookInfoCache = new WeakMap<IndexerHook, CompiledHookInfo>();

function toSnakeCase(s: string): string {
  return s.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
}

function toCamelCase(s: string): string {
  return s.replace(/_([a-z])/g, (_, g: string) => g.toUpperCase());
}

function isSimpleFieldSegment(p: string): boolean {
  return Boolean(p) && p !== "$self" && p !== "parent" && !p.includes(".");
}

function compileDotPathSegments(fieldPath: string): CompiledFieldSegment[] | null {
  const rawParts = fieldPath.split(".");
  // Support leading `"parent"` segments (e.g. `parent.parent.type_prefix`); bail only on mid-path `"parent"`.
  for (let i = 0; i < rawParts.length; i++) {
    if (rawParts[i] === "parent") {
      for (let j = 0; j < i; j++) {
        if (rawParts[j] !== "parent") return null;
      }
    }
  }
  return rawParts.map((seg) => ({
    part: seg,
    snake: toSnakeCase(seg),
    camel: toCamelCase(seg),
    pascal: seg ? seg.charAt(0).toUpperCase() + seg.slice(1) : "",
    isSelf: !seg || seg === "$self",
    isParent: seg === "parent",
  }));
}

function getCompiledHookInfo(hook: IndexerHook): CompiledHookInfo {
  let cached = compiledHookInfoCache.get(hook);
  if (cached) return cached;

  let metaFields: CompiledMetaField[] | readonly CompiledMetaField[] = EMPTY_COMPILED_META_FIELDS;
  if (hook.metadataFieldPaths) {
    const entries = Object.entries(hook.metadataFieldPaths);
    if (entries.length > 0) {
      const list: CompiledMetaField[] = [];
      for (const [key, fieldPath] of entries) {
        const isSelf = !fieldPath || fieldPath === "$self";
        const isSimple = !isSelf && fieldPath !== "parent" && !fieldPath.includes(".");
        const part = fieldPath;
        const snake = toSnakeCase(part);
        const camel = toCamelCase(part);
        const pascal = part ? part.charAt(0).toUpperCase() + part.slice(1) : "";
        let kwSingle: string | null = null;
        let kwList: readonly string[] | null = null;
        if (fieldPath === "direction") {
          kwList = ["in", "out", "inout"];
        } else if (fieldPath.startsWith("is") && fieldPath.length > 2) {
          kwSingle = fieldPath.slice(2, 3).toLowerCase() + fieldPath.slice(3);
        } else {
          kwSingle = fieldPath;
        }
        let dotSegments: CompiledFieldSegment[] | null = null;
        if (!isSelf && !isSimple) {
          dotSegments = compileDotPathSegments(fieldPath);
        }
        list.push({
          key,
          fieldPath,
          isRangeKey: !/^is[A-Z]/.test(key),
          isSelf,
          isSimple,
          part,
          snake,
          camel,
          pascal,
          kwSingle,
          kwList,
          dotSegments,
        });
      }
      metaFields = list;
    }
  }

  const namePath = hook.namePath ?? "";
  const isSimpleOrEmptyName = namePath === "" || namePath === "$self" || isSimpleFieldSegment(namePath);
  const nameDotSegments = !isSimpleOrEmptyName ? compileDotPathSegments(namePath) : null;
  const namePathKind: 0 | 1 | 2 | 3 =
    namePath === "" ? 0 : namePath === "$self" ? 1 : isSimpleFieldSegment(namePath) ? 2 : nameDotSegments ? 3 : 0;
  const exportsLen = hook.exportPaths?.length ?? 0;
  const inheritsLen = hook.inheritPaths?.length ?? 0;
  const canExtractLinearFast = metaFields.length === 0 && exportsLen === 0 && inheritsLen === 0 && isSimpleOrEmptyName;

  if (Object.isExtensible(hook)) {
    (hook as IndexerHook & { canExtractLinearFast?: boolean }).canExtractLinearFast = canExtractLinearFast;
  }

  const allMetaLinear = metaFields.every((f) => f.isSelf || f.isSimple || f.dotSegments !== null);
  const exportsSelfOnly = exportsLen === 0 || hook.exportPaths!.every((p) => p === "" || p === "$self");
  const inheritsSimpleOnly =
    inheritsLen === 0 || hook.inheritPaths!.every((p) => p === "" || p === "$self" || isSimpleFieldSegment(p));

  const inheritParts: readonly CompiledInheritPart[] =
    inheritsLen > 0 && inheritsSimpleOnly
      ? hook.inheritPaths!.map((p) => ({
          path: p,
          snake: toSnakeCase(p),
          camel: toCamelCase(p),
          pascal: p ? p.charAt(0).toUpperCase() + p.slice(1) : "",
          isSelf: p === "" || p === "$self",
        }))
      : EMPTY_COMPILED_INHERIT_PARTS;

  cached = {
    hook,
    canExtractLinearFast,
    allMetaLinear,
    exportsSelfOnly,
    inheritsSimpleOnly,
    namePath,
    namePathKind,
    nameSnake: namePathKind === 2 ? toSnakeCase(namePath) : "",
    nameCamel: namePathKind === 2 ? toCamelCase(namePath) : "",
    namePascal: namePathKind === 2 ? namePath.charAt(0).toUpperCase() + namePath.slice(1) : "",
    nameDotSegments,
    metaFields,
    inheritParts,
  };
  compiledHookInfoCache.set(hook, cached);
  return cached;
}

function getCompiledHookMetaFields(hook: IndexerHook): readonly CompiledMetaField[] {
  return getCompiledHookInfo(hook).metaFields;
}

function isBodyPrunedType(type: string): boolean {
  return (
    type.endsWith("Body") ||
    type.endsWith("BodyItem") ||
    type.endsWith("BodyElement") ||
    type.endsWith("Member") ||
    type.endsWith("Section") ||
    type === "class_body" ||
    type === "body"
  );
}

/**
 * Resolves metadata fields and identifier ranges for a hooked CST node in a single shallow pass,
 * matching `resolveFieldPath` + `scanForKeyword` semantics without repeated recursive tree walks.
 */
function extractHookMetadataAndRanges(
  node: WorkspaceCstNode,
  hook: IndexerHook,
  initialRanges: Record<string, { startOffset: number; endOffset: number }> | undefined,
): {
  metadata: Record<string, unknown>;
  fieldRanges: Record<string, { startOffset: number; endOffset: number }> | undefined;
} {
  const fields = getCompiledHookMetaFields(hook);
  const metadata: Record<string, unknown> = {};
  let fieldRanges = initialRanges;
  if (fields.length === 0) return { metadata, fieldRanges };

  const simpleFields: CompiledMetaField[] = [];
  for (const f of fields) {
    if (f.isSimple) {
      simpleFields.push(f);
    } else {
      const fieldNode = resolveFieldPath(node, f.fieldPath);
      if (fieldNode) {
        metadata[f.key] = getNodeText(fieldNode);
        if (f.isRangeKey) {
          const fStart = fieldNode.startOffset ?? fieldNode.startIndex;
          const fEnd = fieldNode.endOffset ?? fieldNode.endIndex;
          if (typeof fStart === "number" && typeof fEnd === "number" && fEnd >= fStart) {
            if (!fieldRanges) fieldRanges = {};
            const range = { startOffset: fStart, endOffset: fEnd };
            fieldRanges[f.key] = range;
            if (f.fieldPath !== f.key) fieldRanges[f.fieldPath] = range;
          }
        }
      } else {
        metadata[f.key] = scanForKeyword(node, f.fieldPath);
      }
    }
  }

  if (simpleFields.length === 0) return { metadata, fieldRanges };

  type WasmSyntaxNodeLike = WorkspaceCstNode & {
    _fieldId?: number;
    tree?: { facade?: { fieldNames?: Record<string, number> } };
  };
  const wasmNode = node as WasmSyntaxNodeLike;
  const fieldNamesMap = wasmNode.tree?.facade?.fieldNames;
  const hasFieldIdLookup = fieldNamesMap !== undefined && typeof node.childForFieldName === "function";

  const resolved: (WorkspaceCstNode | null)[] = new Array(simpleFields.length).fill(null);
  const keywordHits: (string | null)[] = new Array(simpleFields.length).fill(null);
  const declaredFieldIds: (number | undefined)[] | null = hasFieldIdLookup
    ? simpleFields.map((f) => fieldNamesMap[f.part] ?? fieldNamesMap[f.snake] ?? fieldNamesMap[f.camel])
    : null;

  const directChildren = node.children || [];
  let unresolvedCount = simpleFields.length;

  // 1. Direct children pass: handles direct fieldIds, direct child types (`c.type === pascal || part`),
  // direct keyword matches (`scanForKeyword`), and `name` identifier fallback.
  for (let i = 0; i < simpleFields.length; i++) {
    const f = simpleFields[i]!;
    let hit: WorkspaceCstNode | null = null;
    if (declaredFieldIds) {
      const fid = declaredFieldIds[i];
      if (fid !== undefined) {
        for (const ch of directChildren) {
          if ((ch as WasmSyntaxNodeLike)._fieldId === fid) {
            hit = ch;
            break;
          }
        }
      } else {
        for (const ch of directChildren) {
          const kt = ch.type;
          if (kt === f.part || kt === f.snake || kt === f.camel || kt === f.pascal) {
            hit = ch;
            break;
          }
        }
      }
    } else {
      hit =
        (node.childForFieldName ? (node.childForFieldName(f.part) ?? null) : null) ??
        directChildren.find((c) => c.type === f.pascal || c.type === f.part) ??
        null;
    }

    if (!hit) {
      for (const ch of directChildren) {
        const kt = ch.type;
        if (kt === f.pascal || kt === f.part) {
          hit = ch;
          break;
        }
      }
    }

    if (!hit && f.part === "name") {
      for (const ch of directChildren) {
        if (ch.type === "identifier" || ch.type === "IDENT") {
          hit = ch;
          break;
        }
      }
    }

    if (hit) {
      resolved[i] = hit;
      unresolvedCount--;
    } else if (keywordHits[i] === null) {
      for (const ch of directChildren) {
        const t = ch.type;
        if (!t) continue;
        if (f.kwList) {
          if (f.kwList.includes(t)) {
            keywordHits[i] = t;
            break;
          }
        } else if (f.kwSingle && t === f.kwSingle) {
          keywordHits[i] = t;
          break;
        }
      }
    }
  }

  // 2. Single shallow DFS pass over non-body header descendants for any remaining unresolved fields.
  if (unresolvedCount > 0 && directChildren.length > 0) {
    const visitHeaderDescendant = (desc: WorkspaceCstNode): void => {
      if (unresolvedCount <= 0) return;
      const descChildren = desc.children || [];
      let descHasNameIdent = false;
      for (let i = 0; i < simpleFields.length; i++) {
        if (resolved[i] !== null) continue;
        const f = simpleFields[i]!;
        let hit: WorkspaceCstNode | null = null;
        if (declaredFieldIds) {
          const fid = declaredFieldIds[i];
          if (fid !== undefined) {
            for (const ch of descChildren) {
              if ((ch as WasmSyntaxNodeLike)._fieldId === fid) {
                hit = ch;
                break;
              }
            }
          } else {
            for (const ch of descChildren) {
              const kt = ch.type;
              if (kt === f.part || kt === f.snake || kt === f.camel) {
                hit = ch;
                break;
              }
            }
          }
        } else if (desc.childForFieldName) {
          hit = desc.childForFieldName(f.part) ?? null;
        }
        if (!hit && f.part === "name") {
          if (!descHasNameIdent) {
            descHasNameIdent = true;
            for (const ch of descChildren) {
              if (ch.type === "identifier" || ch.type === "IDENT") {
                hit = ch;
                break;
              }
            }
          }
        }
        if (hit) {
          resolved[i] = hit;
          unresolvedCount--;
          if (unresolvedCount <= 0) return;
        }
      }
      for (const ch of descChildren) {
        const t = ch.type || "";
        if (t === "{" || t === "_DefinitionBody" || t === "_UsageBody") break;
        if (isBodyPrunedType(t)) continue;
        visitHeaderDescendant(ch);
        if (unresolvedCount <= 0) return;
      }
    };

    for (const ch of directChildren) {
      const t = ch.type || "";
      if (t === "{" || t === "_DefinitionBody" || t === "_UsageBody") break;
      if (isBodyPrunedType(t)) continue;
      visitHeaderDescendant(ch);
      if (unresolvedCount <= 0) break;
    }
  }

  for (let i = 0; i < simpleFields.length; i++) {
    const f = simpleFields[i]!;
    const fieldNode = resolved[i];
    if (fieldNode) {
      metadata[f.key] = getNodeText(fieldNode);
      if (f.isRangeKey) {
        const fStart = fieldNode.startOffset ?? fieldNode.startIndex;
        const fEnd = fieldNode.endOffset ?? fieldNode.endIndex;
        if (typeof fStart === "number" && typeof fEnd === "number" && fEnd >= fStart) {
          if (!fieldRanges) fieldRanges = {};
          const range = { startOffset: fStart, endOffset: fEnd };
          fieldRanges[f.key] = range;
          if (f.fieldPath !== f.key) fieldRanges[f.fieldPath] = range;
        }
      }
    } else {
      metadata[f.key] = keywordHits[i];
    }
  }

  return { metadata, fieldRanges };
}

/** Extracts an array of non-empty trimmed string values from `node` for each field path in `paths`. */
function extractStringList(node: WorkspaceCstNode, paths?: string[]): string[] {
  if (!paths || paths.length === 0) return [];
  if (paths.length === 1 && (paths[0] === "" || paths[0] === "$self")) {
    const text = getNodeText(node);
    return text ? [text] : [];
  }
  const results: string[] = [];
  for (const path of paths) {
    const target = resolveFieldPath(node, path);
    if (target) {
      const text = getNodeText(target);
      if (text) results.push(text);
    }
  }
  return results;
}

const AST_FLAG_IS_LEAF_WORD0 = 8192 << 16;

type WasmGetFieldIdFn = (type: number, childIndex: number, childType: number, directOnly: number) => number;
type WasmGetChildByFieldIdFn = (ptr: number, fieldId: number) => number;

interface WasmTypeIdTable {
  skipRef: ReadonlySet<string> | undefined;
  fieldNamesRef: Record<string, number> | undefined;
  getFieldIdRef: WasmGetFieldIdFn | undefined;
  hookByTypeId: (IndexerHook | undefined)[];
  compiledByTypeId: (CompiledHookInfo | undefined)[];
  nameFieldIdByTypeId: Int32Array;
  nameDotFieldIdsByTypeId: (Int32Array | undefined)[];
  metaFieldIdsByTypeId: (Int32Array | undefined)[];
  metaHeaderMatchByTypeId: (Uint8Array | undefined)[];
  metaDotFieldIdsByTypeId: ((Int32Array | undefined)[] | undefined)[];
  inheritFieldIdsByTypeId: (Int32Array | undefined)[];
  skipByTypeId: Uint8Array;
  invisibleByTypeId: Uint8Array;
  isQuoteTokenByTypeId: Uint8Array;
  isStopBodyByTypeId: Uint8Array;
  isPrunedBodyByTypeId: Uint8Array;
  isIdentByTypeId: Uint8Array;
  pubNameByTypeId: string[];
  fieldIdCache: Map<number, number>;
  synthModeByFn: WeakMap<object, Uint8Array>;
}

function lookupDirectFieldId(
  getFieldIdForChild: WasmGetFieldIdFn | undefined,
  fieldIdCache: Map<number, number>,
  parentTypeId: number,
  childIndex: number,
  childTypeId: number,
): number {
  if (!getFieldIdForChild || parentTypeId <= 0) return -1;
  if (childIndex < 65536) {
    const cacheKey = (parentTypeId * 65536 + childTypeId) * 65536 + childIndex;
    let fid = fieldIdCache.get(cacheKey);
    if (fid === undefined) {
      try {
        fid = getFieldIdForChild(parentTypeId, childIndex, childTypeId, 0);
      } catch {
        fid = -1;
      }
      fieldIdCache.set(cacheKey, fid);
    }
    return fid;
  }
  try {
    return getFieldIdForChild(parentTypeId, childIndex, childTypeId, 0);
  } catch {
    return -1;
  }
}

interface LinearScanScratch {
  // Flattened direct children buffers
  dcPtr: number[];
  dcRawOff: number[];
  dcPad: number[];
  dcLen: number[];
  dcTypeId: number[];
  dcFieldId: number[];
  // Header descendant direct children buffers (separate from dc* so dc* is preserved)
  hdPtr: number[];
  hdRawOff: number[];
  hdPad: number[];
  hdLen: number[];
  hdTypeId: number[];
  hdFieldId: number[];
  // Iterative invisible-flattening stack
  fldPtr: number[];
  fldOff: number[];
  fldParentType: number[];
  fldChildIdx: number[];
  fldInheritedFid: number[];
  // Reusable resolved slot buffers
  metaStart: number[];
  metaEnd: number[];
  metaKw: (string | null)[];
  // Header DFS stack
  dfsPtr: number[];
  dfsOff: number[];
  dfsPad: number[];
  // Dot-path intermediate DFS and containsPtr stacks + reusable typed buffers
  subDfsPtr: number[];
  subDfsOff: number[];
  subDfsPad: number[];
  containsStack: number[];
  // Visible-ancestor stack for `parent.*` resolution in mem32 DFS
  ancPtr: number[];
  ancRawOff: number[];
  ancPad: number[];
  ancLen: number[];
  ancTypeId: number[];
  stackAncDepth: number[];
  spanBuf: Int32Array;
  dotNodeBuf: Int32Array;
  firstSegNode: Int32Array;
  wasmCollectDc?: ((ptr: number, childBaseRawOffset: number, parentNodeTypeId: number) => number) | undefined;
  wasmGetDcBuf?: (() => number) | undefined;
  wasmTree?: { mem32?: unknown } | undefined;
}

function createLinearScanScratch(): LinearScanScratch {
  return {
    dcPtr: [],
    dcRawOff: [],
    dcPad: [],
    dcLen: [],
    dcTypeId: [],
    dcFieldId: [],
    hdPtr: [],
    hdRawOff: [],
    hdPad: [],
    hdLen: [],
    hdTypeId: [],
    hdFieldId: [],
    fldPtr: [],
    fldOff: [],
    fldParentType: [],
    fldChildIdx: [],
    fldInheritedFid: [],
    metaStart: [],
    metaEnd: [],
    metaKw: [],
    dfsPtr: [],
    dfsOff: [],
    dfsPad: [],
    subDfsPtr: [],
    subDfsOff: [],
    subDfsPad: [],
    containsStack: [],
    ancPtr: [],
    ancRawOff: [],
    ancPad: [],
    ancLen: [],
    ancTypeId: [],
    stackAncDepth: [],
    spanBuf: new Int32Array(5),
    dotNodeBuf: new Int32Array(5),
    firstSegNode: new Int32Array(5),
  };
}

function sliceTrimmed(source: string, start: number, end: number): string {
  while (start < end && source.charCodeAt(start) <= 32) start++;
  while (end > start && source.charCodeAt(end - 1) <= 32) end--;
  if (start >= end) return "";
  if (source.charCodeAt(start) >= 127 || source.charCodeAt(end - 1) >= 127) {
    return source.substring(start, end).trim();
  }
  return source.substring(start, end);
}

/**
 * Finds the first direct flattened visible child of `ptr` with `fieldId === targetFieldId`
 * directly in `mem32`, writing `[rawOffset, pad, len]` to `outSpan`. Returns `false` if absent.
 */
function findDirectFieldChildSpanInMem32(
  mem32: Uint32Array,
  maxBytePtr: number,
  table: WasmTypeIdTable,
  getFieldIdForChild: WasmGetFieldIdFn | undefined,
  scratch: LinearScanScratch,
  ptr: number,
  childBaseRawOffset: number,
  parentNodeTypeId: number,
  targetFieldId: number,
  outSpan: Int32Array,
): boolean {
  const firstChild = mem32[(ptr + 12) >>> 2] ?? 0;
  if (firstChild === 0) return false;

  const { invisibleByTypeId, isQuoteTokenByTypeId, fieldIdCache } = table;
  const { fldPtr, fldOff, fldParentType, fldChildIdx, fldInheritedFid } = scratch;
  fldPtr.length = 0;
  fldOff.length = 0;
  fldParentType.length = 0;
  fldChildIdx.length = 0;
  fldInheritedFid.length = 0;

  let currentChildPtr = firstChild;
  let currentOffset = childBaseRawOffset;
  let curParentTypeId = parentNodeTypeId;
  let childIndex = 0;
  let inheritedFieldId = -1;

  while (true) {
    if (currentChildPtr !== 0 && currentChildPtr + 12 <= maxBytePtr) {
      const cTypeFlags = mem32[currentChildPtr >>> 2] ?? 0;
      const cIsLeaf = (cTypeFlags & AST_FLAG_IS_LEAF_WORD0) !== 0;
      const cTypeId = cTypeFlags & 0xffff;
      const cW1 = mem32[(currentChildPtr + 4) >>> 2] ?? 0;
      const cLen = cIsLeaf ? cW1 & 0xfff : cW1;
      const cPad = cIsLeaf ? (cW1 >>> 12) & 0xfff : (mem32[(currentChildPtr + 8) >>> 2] ?? 0);
      const cNext = cIsLeaf ? (mem32[(currentChildPtr + 8) >>> 2] ?? 0) : (mem32[(currentChildPtr + 16) >>> 2] ?? 0);
      const isInvisible = invisibleByTypeId[cTypeId] === 1 || ((cTypeFlags >>> 16) & 4) !== 0;

      const directFieldId = lookupDirectFieldId(getFieldIdForChild, fieldIdCache, curParentTypeId, childIndex, cTypeId);
      let fieldId = directFieldId > 0 ? directFieldId : inheritedFieldId;
      if (directFieldId <= 0 && fieldId > 0 && isQuoteTokenByTypeId[cTypeId] === 1) {
        fieldId = -1;
      }

      if (isInvisible) {
        if (cNext !== 0) {
          fldPtr.push(cNext);
          fldOff.push(currentOffset + cPad + cLen);
          fldParentType.push(curParentTypeId);
          fldChildIdx.push(childIndex + 1);
          fldInheritedFid.push(inheritedFieldId);
        }
        currentChildPtr = cIsLeaf ? 0 : (mem32[(currentChildPtr + 12) >>> 2] ?? 0);
        currentOffset = currentOffset + cPad;
        curParentTypeId = cTypeId;
        childIndex = 0;
        inheritedFieldId = directFieldId > 0 ? directFieldId : inheritedFieldId;
        continue;
      }

      if (fieldId === targetFieldId) {
        outSpan[0] = currentOffset;
        outSpan[1] = cPad;
        outSpan[2] = cLen;
        return true;
      }
      childIndex++;
      currentOffset = currentOffset + cPad + cLen;
      currentChildPtr = cNext;
    } else {
      if (fldPtr.length === 0) break;
      currentChildPtr = fldPtr.pop()!;
      currentOffset = fldOff.pop()!;
      curParentTypeId = fldParentType.pop()!;
      childIndex = fldChildIdx.pop()!;
      inheritedFieldId = fldInheritedFid.pop()!;
    }
  }
  return false;
}

/**
 * Collects direct flattened visible children of `ptr` into `scratch.dc*` buffers,
 * matching `SyntaxNode.children` field-ID inheritance semantics without allocating `SyntaxNode`s.
 */
function collectDirectChildrenInMem32(
  mem32: Uint32Array,
  maxBytePtr: number,
  table: WasmTypeIdTable,
  getFieldIdForChild: WasmGetFieldIdFn | undefined,
  scratch: LinearScanScratch,
  ptr: number,
  childBaseRawOffset: number,
  parentNodeTypeId: number,
  intoHeaderBuffers = false,
): number {
  const firstChild = mem32[(ptr + 12) >>> 2] ?? 0;
  if (firstChild === 0) return 0;

  if (scratch.wasmCollectDc && scratch.wasmGetDcBuf) {
    const outPtr = intoHeaderBuffers ? scratch.hdPtr : scratch.dcPtr;
    const outRawOff = intoHeaderBuffers ? scratch.hdRawOff : scratch.dcRawOff;
    const outPad = intoHeaderBuffers ? scratch.hdPad : scratch.dcPad;
    const outLen = intoHeaderBuffers ? scratch.hdLen : scratch.dcLen;
    const outTypeId = intoHeaderBuffers ? scratch.hdTypeId : scratch.dcTypeId;
    const outFieldId = intoHeaderBuffers ? scratch.hdFieldId : scratch.dcFieldId;
    const count = scratch.wasmCollectDc(ptr, childBaseRawOffset, parentNodeTypeId);
    if (count > 0) {
      const curMem32 = (scratch.wasmTree?.mem32 as Uint32Array | undefined) ?? mem32;
      const dcWord = scratch.wasmGetDcBuf() >>> 2;
      for (let k = 0; k < count; k++) {
        const off = dcWord + k * 6;
        outPtr[k] = curMem32[off]!;
        outRawOff[k] = curMem32[off + 1]!;
        outPad[k] = curMem32[off + 2]!;
        outLen[k] = curMem32[off + 3]!;
        outTypeId[k] = curMem32[off + 4]!;
        outFieldId[k] = curMem32[off + 5]! | 0;
      }
    }
    return count;
  }

  const { invisibleByTypeId, isQuoteTokenByTypeId, fieldIdCache } = table;
  const outPtr = intoHeaderBuffers ? scratch.hdPtr : scratch.dcPtr;
  const outRawOff = intoHeaderBuffers ? scratch.hdRawOff : scratch.dcRawOff;
  const outPad = intoHeaderBuffers ? scratch.hdPad : scratch.dcPad;
  const outLen = intoHeaderBuffers ? scratch.hdLen : scratch.dcLen;
  const outTypeId = intoHeaderBuffers ? scratch.hdTypeId : scratch.dcTypeId;
  const outFieldId = intoHeaderBuffers ? scratch.hdFieldId : scratch.dcFieldId;
  const { fldPtr, fldOff, fldParentType, fldChildIdx, fldInheritedFid } = scratch;
  let count = 0;
  fldPtr.length = 0;
  fldOff.length = 0;
  fldParentType.length = 0;
  fldChildIdx.length = 0;
  fldInheritedFid.length = 0;

  let currentChildPtr = firstChild;
  let currentOffset = childBaseRawOffset;
  let curParentTypeId = parentNodeTypeId;
  let childIndex = 0;
  let inheritedFieldId = -1;

  while (true) {
    if (currentChildPtr !== 0 && currentChildPtr + 12 <= maxBytePtr) {
      const cTypeFlags = mem32[currentChildPtr >>> 2] ?? 0;
      const cIsLeaf = (cTypeFlags & AST_FLAG_IS_LEAF_WORD0) !== 0;
      const cTypeId = cTypeFlags & 0xffff;
      const cW1 = mem32[(currentChildPtr + 4) >>> 2] ?? 0;
      const cLen = cIsLeaf ? cW1 & 0xfff : cW1;
      const cPad = cIsLeaf ? (cW1 >>> 12) & 0xfff : (mem32[(currentChildPtr + 8) >>> 2] ?? 0);
      const cNext = cIsLeaf ? (mem32[(currentChildPtr + 8) >>> 2] ?? 0) : (mem32[(currentChildPtr + 16) >>> 2] ?? 0);
      const isInvisible = invisibleByTypeId[cTypeId] === 1 || ((cTypeFlags >>> 16) & 4) !== 0;

      const directFieldId = lookupDirectFieldId(getFieldIdForChild, fieldIdCache, curParentTypeId, childIndex, cTypeId);
      let fieldId = directFieldId > 0 ? directFieldId : inheritedFieldId;
      if (directFieldId <= 0 && fieldId > 0 && isQuoteTokenByTypeId[cTypeId] === 1) {
        fieldId = -1;
      }

      if (isInvisible) {
        if (cNext !== 0) {
          fldPtr.push(cNext);
          fldOff.push(currentOffset + cPad + cLen);
          fldParentType.push(curParentTypeId);
          fldChildIdx.push(childIndex + 1);
          fldInheritedFid.push(inheritedFieldId);
        }
        currentChildPtr = cIsLeaf ? 0 : (mem32[(currentChildPtr + 12) >>> 2] ?? 0);
        currentOffset = currentOffset + cPad;
        curParentTypeId = cTypeId;
        childIndex = 0;
        inheritedFieldId = directFieldId > 0 ? directFieldId : inheritedFieldId;
        continue;
      }

      outPtr[count] = currentChildPtr;
      outRawOff[count] = currentOffset;
      outPad[count] = cPad;
      outLen[count] = cLen;
      outTypeId[count] = cTypeId;
      outFieldId[count] = fieldId;
      count++;
      childIndex++;
      currentOffset = currentOffset + cPad + cLen;
      currentChildPtr = cNext;
    } else {
      if (fldPtr.length === 0) break;
      currentChildPtr = fldPtr.pop()!;
      currentOffset = fldOff.pop()!;
      curParentTypeId = fldParentType.pop()!;
      childIndex = fldChildIdx.pop()!;
      inheritedFieldId = fldInheritedFid.pop()!;
    }
  }
  return count;
}

function containsPtrInMem32(mem32: Uint32Array, rootPtr: number, targetPtr: number, stack: number[]): boolean {
  if (rootPtr === targetPtr) return true;
  if (rootPtr === 0 || targetPtr === 0) return false;
  if ((mem32[rootPtr >>> 2]! & AST_FLAG_IS_LEAF_WORD0) !== 0) return false;
  const first = mem32[(rootPtr + 12) >>> 2] ?? 0;
  if (first === 0) return false;
  stack.length = 0;
  stack.push(first);
  while (stack.length > 0) {
    const p = stack.pop()!;
    if (p === 0) continue;
    if (p === targetPtr) return true;
    const isLeaf = (mem32[p >>> 2]! & AST_FLAG_IS_LEAF_WORD0) !== 0;
    const sib = isLeaf ? (mem32[(p + 8) >>> 2] ?? 0) : (mem32[(p + 16) >>> 2] ?? 0);
    if (sib !== 0) stack.push(sib);
    if (!isLeaf) {
      const ch = mem32[(p + 12) >>> 2] ?? 0;
      if (ch !== 0) stack.push(ch);
    }
  }
  return false;
}

/**
 * Mirrors `SyntaxNode.childForFieldId(fieldId)` over `scratch.dc*` without allocating `SyntaxNode`s.
 * Returns the matched index in `dc*`, or `-1` if absent.
 */
function resolveChildIdxForFieldIdInMem32(
  mem32: Uint32Array,
  getChildByFieldId: WasmGetChildByFieldIdFn | undefined,
  scratch: LinearScanScratch,
  dcCount: number,
  parentPtr: number,
  fieldId: number,
): number {
  const { dcPtr, dcFieldId, dfsPtr } = scratch;
  for (let j = 0; j < dcCount; j++) {
    if (dcFieldId[j] === fieldId) return j;
  }
  if (!getChildByFieldId || parentPtr === 0) return -1;
  const childPtr = getChildByFieldId(parentPtr, fieldId);
  if (childPtr === 0) return -1;
  for (let j = 0; j < dcCount; j++) {
    const kPtr = dcPtr[j]!;
    if (kPtr === childPtr || containsPtrInMem32(mem32, kPtr, childPtr, dfsPtr)) {
      return j;
    }
  }
  return -1;
}

/**
 * Resolves a simple field (`part`, `snake`, `camel`, `pascal`, `fieldId`, or `"name"` identifier)
 * across non-body header descendants in `mem32`, mirroring `findDescendantByFieldName` without allocating `SyntaxNode`s.
 * Returns `1` if found (span written to `outSpan`), or `0` if not found.
 */
function findDescendantFieldInMem32(
  mem32: Uint32Array,
  maxBytePtr: number,
  table: WasmTypeIdTable,
  getFieldIdForChild: WasmGetFieldIdFn | undefined,
  getChildByFieldId: WasmGetChildByFieldIdFn | undefined,
  scratch: LinearScanScratch,
  dcCount: number,
  fieldId: number,
  part: string,
  snake: string,
  camel: string,
  outSpan: Int32Array,
): 0 | 1 {
  const { pubNameByTypeId, isStopBodyByTypeId, isPrunedBodyByTypeId, isIdentByTypeId } = table;
  const {
    dcPtr,
    dcRawOff,
    dcPad,
    dcTypeId,
    dfsPtr,
    dfsOff,
    dfsPad,
    hdPtr,
    hdRawOff,
    hdPad,
    hdLen,
    hdTypeId,
    hdFieldId,
  } = scratch;
  const isNameField = part === "name";
  const hasFieldIdMap = table.fieldNamesRef !== undefined;

  dfsPtr.length = 0;
  dfsOff.length = 0;
  dfsPad.length = 0;
  // Push direct non-body non-leaf children up to stop-body boundary in reverse for pre-order DFS
  let stopIdx = dcCount;
  for (let j = 0; j < dcCount; j++) {
    const tId = dcTypeId[j]!;
    if (isStopBodyByTypeId[tId] === 1) {
      stopIdx = j;
      break;
    }
  }
  for (let j = stopIdx - 1; j >= 0; j--) {
    const tId = dcTypeId[j]!;
    if (isPrunedBodyByTypeId[tId] === 1) continue;
    const cPtr = dcPtr[j]!;
    if (((mem32[cPtr >>> 2] ?? 0) & AST_FLAG_IS_LEAF_WORD0) !== 0) continue;
    if ((mem32[(cPtr + 12) >>> 2] ?? 0) === 0) continue;
    dfsPtr.push(cPtr);
    dfsOff.push(dcRawOff[j]!);
    dfsPad.push(dcPad[j]!);
  }

  // Note: resolveChildIdxForFieldIdInMem32 uses dfsPtr temporarily if getChildByFieldId is non-zero;
  // use scratch.containsStack for containsPtr inside the DFS loop.
  const { containsStack } = scratch;

  while (dfsPtr.length > 0) {
    const dPtr = dfsPtr.pop()!;
    const dRawOff = dfsOff.pop()!;
    const dPad = dfsPad.pop()!;
    const dTypeId = (mem32[dPtr >>> 2] ?? 0) & 0xffff;
    const hCount = collectDirectChildrenInMem32(
      mem32,
      maxBytePtr,
      table,
      getFieldIdForChild,
      scratch,
      dPtr,
      dRawOff + dPad,
      dTypeId,
      true,
    );
    if (hCount === 0) continue;

    // 1. childForFieldName(part) equivalent on `desc`
    if (hasFieldIdMap) {
      if (fieldId >= 0) {
        let hitIdx = -1;
        for (let k = 0; k < hCount; k++) {
          if (hdFieldId[k] === fieldId) {
            hitIdx = k;
            break;
          }
        }
        if (hitIdx < 0 && getChildByFieldId) {
          const childPtr = getChildByFieldId(dPtr, fieldId);
          if (childPtr !== 0) {
            for (let k = 0; k < hCount; k++) {
              const kPtr = hdPtr[k]!;
              if (kPtr === childPtr || containsPtrInMem32(mem32, kPtr, childPtr, containsStack)) {
                hitIdx = k;
                break;
              }
            }
          }
        }
        if (hitIdx >= 0) {
          outSpan[0] = hdRawOff[hitIdx]!;
          outSpan[1] = hdPad[hitIdx]!;
          outSpan[2] = hdLen[hitIdx]!;
          outSpan[3] = hdPtr[hitIdx]!;
          outSpan[4] = hdTypeId[hitIdx]!;
          return 1;
        }
      } else {
        for (let k = 0; k < hCount; k++) {
          const kt = pubNameByTypeId[hdTypeId[k]!]!;
          if (kt === part || kt === snake || kt === camel) {
            outSpan[0] = hdRawOff[k]!;
            outSpan[1] = hdPad[k]!;
            outSpan[2] = hdLen[k]!;
            outSpan[3] = hdPtr[k]!;
            outSpan[4] = hdTypeId[k]!;
            return 1;
          }
        }
      }
    }

    // 2. `part === "name"` identifier fallback
    if (isNameField) {
      for (let k = 0; k < hCount; k++) {
        if (isIdentByTypeId[hdTypeId[k]!] === 1) {
          outSpan[0] = hdRawOff[k]!;
          outSpan[1] = hdPad[k]!;
          outSpan[2] = hdLen[k]!;
          outSpan[3] = hdPtr[k]!;
          outSpan[4] = hdTypeId[k]!;
          return 1;
        }
      }
    }

    // 3. Push non-body non-leaf children up to stop-body boundary
    let hStop = hCount;
    for (let k = 0; k < hCount; k++) {
      if (isStopBodyByTypeId[hdTypeId[k]!] === 1) {
        hStop = k;
        break;
      }
    }
    for (let k = hStop - 1; k >= 0; k--) {
      const kTypeId = hdTypeId[k]!;
      if (isPrunedBodyByTypeId[kTypeId] === 1) continue;
      const kPtr = hdPtr[k]!;
      if (((mem32[kPtr >>> 2] ?? 0) & AST_FLAG_IS_LEAF_WORD0) !== 0) continue;
      if ((mem32[(kPtr + 12) >>> 2] ?? 0) === 0) continue;
      dfsPtr.push(kPtr);
      dfsOff.push(hdRawOff[k]!);
      dfsPad.push(hdPad[k]!);
    }
  }
  return 0;
}

/**
 * Resolves a single-segment field from `curPtr` (given its direct children already in `hd*` or `dc*`),
 * writing `[ptr, rawOff, pad, len, typeId]` to `outNode` and returning `true` if found.
 */
function resolveSingleSegmentFromNodeInMem32(
  mem32: Uint32Array,
  maxBytePtr: number,
  table: WasmTypeIdTable,
  getFieldIdForChild: WasmGetFieldIdFn | undefined,
  getChildByFieldId: WasmGetChildByFieldIdFn | undefined,
  scratch: LinearScanScratch,
  curPtr: number,
  curRawOff: number,
  curPad: number,
  curTypeId: number,
  seg: CompiledFieldSegment,
  fid: number,
  useDirectDc: boolean,
  dcCount: number,
  outNode: Int32Array,
): boolean {
  if (seg.isSelf) {
    outNode[0] = curPtr;
    outNode[1] = curRawOff;
    outNode[2] = curPad;
    const tf = mem32[curPtr >>> 2] ?? 0;
    const isL = (tf & AST_FLAG_IS_LEAF_WORD0) !== 0;
    const w1 = mem32[(curPtr + 4) >>> 2] ?? 0;
    outNode[3] = isL ? w1 & 0xfff : w1;
    outNode[4] = curTypeId;
    return true;
  }

  const count = useDirectDc
    ? dcCount
    : collectDirectChildrenInMem32(
        mem32,
        maxBytePtr,
        table,
        getFieldIdForChild,
        scratch,
        curPtr,
        curRawOff + curPad,
        curTypeId,
        true,
      );
  if (count === 0) return false;

  const cPtrArr = useDirectDc ? scratch.dcPtr : scratch.hdPtr;
  const cRawArr = useDirectDc ? scratch.dcRawOff : scratch.hdRawOff;
  const cPadArr = useDirectDc ? scratch.dcPad : scratch.hdPad;
  const cLenArr = useDirectDc ? scratch.dcLen : scratch.hdLen;
  const cTypeArr = useDirectDc ? scratch.dcTypeId : scratch.hdTypeId;
  const cFidArr = useDirectDc ? scratch.dcFieldId : scratch.hdFieldId;
  const { pubNameByTypeId } = table;

  let hitIdx = -1;
  if (table.fieldNamesRef !== undefined) {
    if (fid >= 0) {
      for (let j = 0; j < count; j++) {
        if (cFidArr[j] === fid) {
          hitIdx = j;
          break;
        }
      }
      if (hitIdx < 0 && getChildByFieldId) {
        const childPtr = getChildByFieldId(curPtr, fid);
        if (childPtr !== 0) {
          const stack = scratch.containsStack;
          for (let j = 0; j < count; j++) {
            const kPtr = cPtrArr[j]!;
            if (kPtr === childPtr || containsPtrInMem32(mem32, kPtr, childPtr, stack)) {
              hitIdx = j;
              break;
            }
          }
        }
      }
    } else {
      for (let j = 0; j < count; j++) {
        const kt = pubNameByTypeId[cTypeArr[j]!]!;
        if (kt === seg.part || kt === seg.snake || kt === seg.camel) {
          hitIdx = j;
          break;
        }
      }
    }
  }

  if (hitIdx < 0) {
    for (let j = 0; j < count; j++) {
      const kt = pubNameByTypeId[cTypeArr[j]!]!;
      if (kt === seg.pascal || kt === seg.part) {
        hitIdx = j;
        break;
      }
    }
  }

  if (hitIdx < 0 && seg.part === "name") {
    const { isIdentByTypeId } = table;
    for (let j = 0; j < count; j++) {
      if (isIdentByTypeId[cTypeArr[j]!] === 1) {
        hitIdx = j;
        break;
      }
    }
  }

  if (hitIdx >= 0) {
    outNode[0] = cPtrArr[hitIdx]!;
    outNode[1] = cRawArr[hitIdx]!;
    outNode[2] = cPadArr[hitIdx]!;
    outNode[3] = cLenArr[hitIdx]!;
    outNode[4] = cTypeArr[hitIdx]!;
    return true;
  }

  // Fallback to non-body descendant search. Note: when `!useDirectDc`, `findDescendantFieldInMem32` reads `dc*`,
  // so only run `findDescendantFieldInMem32` directly if `useDirectDc`, or run a local descendant search otherwise.
  if (useDirectDc) {
    const spanBuf = scratch.spanBuf;
    if (
      findDescendantFieldInMem32(
        mem32,
        maxBytePtr,
        table,
        getFieldIdForChild,
        getChildByFieldId,
        scratch,
        count,
        fid,
        seg.part,
        seg.snake,
        seg.camel,
        spanBuf,
      ) === 1
    ) {
      outNode[0] = spanBuf[3]!;
      outNode[1] = spanBuf[0]!;
      outNode[2] = spanBuf[1]!;
      outNode[3] = spanBuf[2]!;
      outNode[4] = spanBuf[4]!;
      return true;
    }
    return false;
  }

  // For intermediate dot-path segments (`curPtr` != root), run descendant DFS using `hd*` snapshot
  const { isStopBodyByTypeId, isPrunedBodyByTypeId, isIdentByTypeId } = table;
  const { subDfsPtr, subDfsOff, subDfsPad, containsStack } = scratch;
  subDfsPtr.length = 0;
  subDfsOff.length = 0;
  subDfsPad.length = 0;
  let stopIdx = count;
  for (let j = 0; j < count; j++) {
    if (isStopBodyByTypeId[cTypeArr[j]!] === 1) {
      stopIdx = j;
      break;
    }
  }
  for (let j = stopIdx - 1; j >= 0; j--) {
    if (isPrunedBodyByTypeId[cTypeArr[j]!] === 1) continue;
    const p = cPtrArr[j]!;
    if (((mem32[p >>> 2] ?? 0) & AST_FLAG_IS_LEAF_WORD0) !== 0) continue;
    if ((mem32[(p + 12) >>> 2] ?? 0) === 0) continue;
    subDfsPtr.push(p);
    subDfsOff.push(cRawArr[j]!);
    subDfsPad.push(cPadArr[j]!);
  }
  const isNameSeg = seg.part === "name";
  while (subDfsPtr.length > 0) {
    const dPtr = subDfsPtr.pop()!;
    const dRaw = subDfsOff.pop()!;
    const dPad = subDfsPad.pop()!;
    const dTypeId = (mem32[dPtr >>> 2] ?? 0) & 0xffff;
    const hCount = collectDirectChildrenInMem32(
      mem32,
      maxBytePtr,
      table,
      getFieldIdForChild,
      scratch,
      dPtr,
      dRaw + dPad,
      dTypeId,
      true,
    );
    if (hCount === 0) continue;
    if (table.fieldNamesRef !== undefined) {
      if (fid >= 0) {
        for (let k = 0; k < hCount; k++) {
          if (scratch.hdFieldId[k] === fid) {
            outNode[0] = scratch.hdPtr[k]!;
            outNode[1] = scratch.hdRawOff[k]!;
            outNode[2] = scratch.hdPad[k]!;
            outNode[3] = scratch.hdLen[k]!;
            outNode[4] = scratch.hdTypeId[k]!;
            return true;
          }
        }
        if (getChildByFieldId) {
          const cp = getChildByFieldId(dPtr, fid);
          if (cp !== 0) {
            for (let k = 0; k < hCount; k++) {
              const kp = scratch.hdPtr[k]!;
              if (kp === cp || containsPtrInMem32(mem32, kp, cp, containsStack)) {
                outNode[0] = kp;
                outNode[1] = scratch.hdRawOff[k]!;
                outNode[2] = scratch.hdPad[k]!;
                outNode[3] = scratch.hdLen[k]!;
                outNode[4] = scratch.hdTypeId[k]!;
                return true;
              }
            }
          }
        }
      } else {
        for (let k = 0; k < hCount; k++) {
          const kt = pubNameByTypeId[scratch.hdTypeId[k]!]!;
          if (kt === seg.part || kt === seg.snake || kt === seg.camel) {
            outNode[0] = scratch.hdPtr[k]!;
            outNode[1] = scratch.hdRawOff[k]!;
            outNode[2] = scratch.hdPad[k]!;
            outNode[3] = scratch.hdLen[k]!;
            outNode[4] = scratch.hdTypeId[k]!;
            return true;
          }
        }
      }
    }
    if (isNameSeg) {
      for (let k = 0; k < hCount; k++) {
        if (isIdentByTypeId[scratch.hdTypeId[k]!] === 1) {
          outNode[0] = scratch.hdPtr[k]!;
          outNode[1] = scratch.hdRawOff[k]!;
          outNode[2] = scratch.hdPad[k]!;
          outNode[3] = scratch.hdLen[k]!;
          outNode[4] = scratch.hdTypeId[k]!;
          return true;
        }
      }
    }
    let hStop = hCount;
    for (let k = 0; k < hCount; k++) {
      if (isStopBodyByTypeId[scratch.hdTypeId[k]!] === 1) {
        hStop = k;
        break;
      }
    }
    for (let k = hStop - 1; k >= 0; k--) {
      if (isPrunedBodyByTypeId[scratch.hdTypeId[k]!] === 1) continue;
      const kp = scratch.hdPtr[k]!;
      if (((mem32[kp >>> 2] ?? 0) & AST_FLAG_IS_LEAF_WORD0) !== 0) continue;
      if ((mem32[(kp + 12) >>> 2] ?? 0) === 0) continue;
      subDfsPtr.push(kp);
      subDfsOff.push(scratch.hdRawOff[k]!);
      subDfsPad.push(scratch.hdPad[k]!);
    }
  }
  return false;
}

/**
 * Single-language multi-file workspace symbol indexer (`LanguageWorkspaceIndex` / `WorkspaceIndex`).
 *
 * Manages document URI-to-`fileId` mappings, demand-driven lazy CST loaders for large libraries
 * (such as the Modelica Standard Library), incremental CST re-indexing with stable `SymbolId`
 * preservation, and unified `SymbolIndex` materialization.
 */
export class LanguageWorkspaceIndex implements IWorkspaceIndex {
  /** Underlying WebAssembly Tier 1 symbol stub store instance (or fallback host object). */
  private instance: WasmLanguageInstance;
  /** Map from document URI string to sequential integer `fileId`. */
  private uriToId = new Map<string, number>();
  /** Reverse map from integer `fileId` back to document URI string. */
  private idToUri = new Map<number, string>();
  /** Next sequential integer `fileId` to allocate for a newly registered URI. */
  private nextFileId = 1;
  /** Next sequential integer `SymbolId` to allocate for a newly discovered symbol declaration. */
  private nextSymbolId = 1;
  /** Monotonically increasing workspace mutation version counter. */
  private _version = 0;
  /** Monotonically increasing revision counter incremented only when symbol structure/signatures change. */
  private _structuralRevision = 0;
  /** Per-document structural revision counters keyed by document URI. */
  private fileStructuralRevisions = new Map<string, number>();
  /** Grammar CST rule name -> `IndexerHook` lookup table driving `indexCst()`. */
  private hookMap = new Map<string, IndexerHook>();
  /** True if any registered hook uses a `parent` traversal in a field path (disables parentless linear fast-walk). */
  private hasParentFieldPaths = false;
  /** Per-language WASM `syntaxNames` -> `typeId` lookup tables for zero-allocation CST walking. */
  private typeIdTableCache = new WeakMap<readonly unknown[], WasmTypeIdTable>();
  /** Tracks which `(tableRef, typeCount)` config is currently loaded into each WASM exports instance. */
  private symScanConfiguredByExports = new WeakMap<object, { tableRef: object; typeCount: number }>();
  /** Reusable scratch buffers for zero-allocation linear-memory CST extraction. */
  private linearScratch = createLinearScanScratch();
  private linearScratchBusy = false;
  /** Map from document URI to the ordered list of `SymbolId`s declared in that file. */
  private fileSymbols = new Map<string, SymbolId[]>();
  /** Pending lazy CST loader callbacks keyed by document URI for on-demand package indexing. */
  private fileLoaders = new Map<
    string,
    {
      loader: () => WorkspaceCstNode | null | undefined;
      parentFQN?: string | undefined;
      editRanges?: readonly { startOffset: number; endOffset: number }[] | undefined;
      expectedFQN?: string | undefined;
      isPackageEntry?: boolean | undefined;
    }
  >();
  /** Bucketed index of pending lazy URIs grouped by normalized parentFQN (`""` for root) for O(1) lookup. */
  private pendingByParentFQN = new Map<string, Set<string>>();
  /** Map from top-level package/class FQN to the document URI that defines it. */
  private fqnToUri = new Map<string, string>();
  /** Re-entrancy guard set tracking FQNs currently being materialized in `ensureFQNIndexed()`. */
  private ensuringFQNSet = new Set<string>();
  /** Set of FQNs whose own ancestor chain has already been indexed via `ensureSelfFQNIndexed()`. */
  private ensuredSelfFQNs = new Set<string>();
  /** Set of FQNs that have already been fully materialized by `ensureFQNIndexed()`. */
  private ensuredFQNs = new Set<string>();
  /** Set of normalized parentFQNs whose pending direct children have already been materialized. */
  private ensuredChildrenFQNs = new Set<string>();
  /** Re-entrancy guard set tracking URIs currently being materialized in `ensureIndexed()`. */
  private ensuringUriSet = new Set<string>();
  /** Unified in-memory `SymbolIndex` aggregating all indexed declarations across files. */
  private unifiedIndex: SymbolIndex = {
    symbols: new Map<SymbolId, SymbolEntry>(),
    byName: new Map<string, SymbolId[]>(),
    childrenOf: new Map<SymbolId | null, SymbolId[]>(),
  };
  /** Map from document URI to parsed CST records ({ uri, tree }). */
  public documents = new Map<string, LanguageWorkspaceDocument>();

  /**
   * Creates a new `LanguageWorkspaceIndex` from either an array of grammar `IndexerHook`s
   * or a low-level `WasmLanguageInstance`.
   */
  constructor(
    instanceOrHooks: Partial<WasmLanguageInstance> | IndexerHook[] | null = {},
    workspaceHooks?: WorkspaceIndexingHooks,
  ) {
    if (workspaceHooks) this.wsHooks = workspaceHooks;
    if (Array.isArray(instanceOrHooks)) {
      const usesParentPath = (p?: string): boolean =>
        Boolean(p && (p === "parent" || p.startsWith("parent.") || p.includes(".parent.")));
      for (const hook of instanceOrHooks) {
        if (hook && hook.ruleName) {
          getCompiledHookInfo(hook);
          this.hookMap.set(hook.ruleName, hook);
          if (
            usesParentPath(hook.namePath) ||
            hook.exportPaths?.some(usesParentPath) ||
            hook.inheritPaths?.some(usesParentPath) ||
            (hook.metadataFieldPaths && Object.values(hook.metadataFieldPaths).some(usesParentPath))
          ) {
            this.hasParentFieldPaths = true;
          }
        }
      }
      this.instance = {} as WasmLanguageInstance;
    } else {
      this.instance = (instanceOrHooks || {}) as WasmLanguageInstance;
    }
  }

  /** Language-specific conventions (package layout, declared scopes, synthetic symbols). */
  private wsHooks: WorkspaceIndexingHooks = {};

  /** Replaces the language-specific indexing hooks (affects subsequent indexing only). */
  setWorkspaceHooks(hooks: WorkspaceIndexingHooks): void {
    this.wsHooks = hooks;
  }

  /** Current workspace mutation version counter. */
  get version(): number {
    return this._version;
  }

  /** Current workspace structural revision counter (incremented when symbol hierarchy or signatures change). */
  get structuralRevision(): number {
    return this._structuralRevision;
  }

  /** Returns the structural revision counter for a specific document `uri`. */
  getFileStructuralRevision(uri: string): number {
    return this.fileStructuralRevisions.get(uri) ?? 0;
  }

  /** Increments the per-file structural revision counter for `uri`. */
  bumpFileStructuralRevision(uri?: string): void {
    if (uri) {
      this.fileStructuralRevisions.set(uri, (this.fileStructuralRevisions.get(uri) ?? 0) + 1);
    }
  }

  /** Total number of registered document URIs in this workspace index. */
  get fileCount(): number {
    return this.uriToId.size;
  }

  /** Array of all document URIs registered in this workspace index. */
  get uris(): string[] {
    return Array.from(this.uriToId.keys());
  }

  /**
   * Returns or assigns a unique integer fileId for a given URI.
   */
  getFileId(uri: string): number {
    let id = this.uriToId.get(uri);
    if (!id) {
      id = this.nextFileId++;
      this.uriToId.set(uri, id);
      this.idToUri.set(id, uri);
    }
    return id;
  }

  /**
   * Resolves a fileId back to its original document URI.
   */
  getUri(fileId: number): string | undefined {
    return this.idToUri.get(fileId);
  }

  /**
   * Registers a file and optionally binds its enclosing parent FQN.
   */
  registerFile(uri: string, parentFQN?: string): number {
    const fileId = this.getFileId(uri);
    if (parentFQN && this.instance && this.instance.registerFileParentFQN) {
      this.instance.registerFileParentFQN(fileId, parentFQN);
    }
    this._version++;
    return fileId;
  }

  private addPendingLoader(
    uri: string,
    loader: () => WorkspaceCstNode | null | undefined,
    parentFQN?: string,
    editRanges?: readonly { startOffset: number; endOffset: number }[],
    expectedFQN?: string,
    isPackageEntry?: boolean,
  ): void {
    const prev = this.fileLoaders.get(uri);
    if (prev) {
      const prevNorm = !prev.parentFQN || prev.parentFQN === "" ? "" : prev.parentFQN;
      const prevBucket = this.pendingByParentFQN.get(prevNorm);
      if (prevBucket) {
        prevBucket.delete(uri);
        if (prevBucket.size === 0) this.pendingByParentFQN.delete(prevNorm);
      }
    }
    this.fileLoaders.set(uri, { loader, parentFQN, editRanges, expectedFQN, isPackageEntry });
    const norm = !parentFQN || parentFQN === "" ? "" : parentFQN;
    let bucket = this.pendingByParentFQN.get(norm);
    if (!bucket) {
      bucket = new Set<string>();
      this.pendingByParentFQN.set(norm, bucket);
    }
    bucket.add(uri);
    this.ensuredFQNs.clear();
    if (this.ensuredSelfFQNs.size > 0) this.ensuredSelfFQNs.clear();
    if (this.wsHooks.adoptsPendingChild) {
      this.ensuredChildrenFQNs.clear();
    } else {
      this.ensuredChildrenFQNs.delete(norm);
    }
  }

  private removePendingLoader(uri: string) {
    const entry = this.fileLoaders.get(uri);
    if (!entry) return undefined;
    this.fileLoaders.delete(uri);
    const norm = !entry.parentFQN || entry.parentFQN === "" ? "" : entry.parentFQN;
    const bucket = this.pendingByParentFQN.get(norm);
    if (bucket) {
      bucket.delete(uri);
      if (bucket.size === 0) this.pendingByParentFQN.delete(norm);
    }
    return entry;
  }

  /**
   * Indexes a document's CST into the symbol table.
   */
  indexDocument(
    uri: string,
    loader?: () => WorkspaceCstNode | null | undefined,
    parentFQN?: string,
    editRanges?: readonly { startOffset: number; endOffset: number }[],
    lazy = false,
  ): number {
    const fileId = this.registerFile(uri, parentFQN);
    if (editRanges && Array.isArray(editRanges)) {
      this.fileDirtyRanges.set(uri, [...editRanges]);
    }
    const rawFilename = uri.split("/").pop();
    const filename = rawFilename?.replace(/\.[^./]+$/, "");
    let expectedFQN: string | undefined;
    let isPackageEntry = false;
    if (filename && this.wsHooks.isPackageEntryFile?.(filename)) {
      isPackageEntry = true;
      const parts = uri.split("/");
      const pkgDirRaw = parts.length >= 2 ? decodeURIComponent(parts[parts.length - 2]!).split(" ")[0] : "";
      if (pkgDirRaw) {
        let pkgFqn = pkgDirRaw;
        if (parentFQN) {
          const parentLast = parentFQN.split(".").pop();
          pkgFqn = parentLast === pkgDirRaw ? parentFQN : `${parentFQN}.${pkgDirRaw}`;
          if (parentFQN.startsWith(`${pkgDirRaw} `) && !this.fqnToUri.has(pkgDirRaw)) {
            this.fqnToUri.set(pkgDirRaw, uri);
          }
        }
        this.fqnToUri.set(pkgFqn, uri);
        expectedFQN = pkgFqn;
      }
    } else if (filename) {
      const fqn = parentFQN ? `${parentFQN}.${filename}` : filename;
      this.fqnToUri.set(fqn, uri);
      expectedFQN = fqn;
    }
    if (typeof loader === "function") {
      if (lazy) {
        this.addPendingLoader(uri, loader, parentFQN, editRanges, expectedFQN, isPackageEntry);
      } else {
        this.removePendingLoader(uri);
        const rootNode = loader();
        if (rootNode) {
          this.indexCst(uri, rootNode, parentFQN);
        }
      }
    }
    return fileId;
  }

  /**
   * Backwards-compatible alias for indexDocument. Defaults to lazy loading when a loader function is supplied.
   */
  register(
    uri: string,
    loader?: () => WorkspaceCstNode | null | undefined,
    parentFQN?: string,
    editRanges?: readonly { startOffset: number; endOffset: number }[],
  ): number {
    return this.indexDocument(uri, loader, parentFQN, editRanges, true);
  }

  /**
   * Evaluates the lazy loader for the given URI if it has not yet been indexed.
   */
  ensureIndexed(uri: string): void {
    if (!uri || this.ensuringUriSet.has(uri)) return;
    const entry = this.removePendingLoader(uri);
    if (!entry) return;
    this.ensuringUriSet.add(uri);
    try {
      if (
        entry.parentFQN &&
        !this.ensuringFQNSet.has(entry.parentFQN) &&
        !this.ensuredSelfFQNs.has(entry.parentFQN) &&
        !this.ensuredFQNs.has(entry.parentFQN)
      ) {
        this.ensureSelfFQNIndexed(entry.parentFQN);
      }
      const rootNode = entry.loader();
      if (rootNode) {
        this.indexCst(uri, rootNode, entry.parentFQN);
      }
    } finally {
      this.ensuringUriSet.delete(uri);
    }
  }

  /**
   * Ensures only the ancestor package/file spine for `fqn` is indexed, without triggering
   * directory-wide child scans.
   */
  private ensureSelfFQNIndexed(fqn: string): void {
    if (!fqn || this.fileLoaders.size === 0 || this.ensuredSelfFQNs.has(fqn) || this.ensuringFQNSet.has(fqn)) return;
    this.ensuringFQNSet.add(fqn);
    try {
      const parts = fqn.split(".");
      let prefix = "";
      for (let i = 0; i < parts.length; i++) {
        prefix = prefix ? `${prefix}.${parts[i]!}` : parts[i]!;
        if (this.ensuredSelfFQNs.has(prefix)) continue;
        let uri = this.fqnToUri.get(prefix);
        if (!uri && prefix.includes(".")) {
          const pParts = prefix.split(".");
          for (let j = pParts.length - 1; j >= 1; j--) {
            const sub = pParts.slice(0, j).join(".");
            if (this.fqnToUri.has(sub)) {
              uri = this.fqnToUri.get(sub);
              break;
            }
          }
        }
        if (!uri && this.wsHooks.fallbackUriForFQN) {
          uri = this.wsHooks.fallbackUriForFQN(prefix, this.fileLoaders.keys());
        }
        if (uri) {
          this.ensureIndexed(uri);
        }
        this.ensuredSelfFQNs.add(prefix);
      }
    } finally {
      this.ensuringFQNSet.delete(fqn);
    }
  }

  /**
   * Ensures that all ancestor packages and files along the specified FQN path are indexed in hierarchical order.
   */
  ensureFQNIndexed(fqn: string): void {
    if (!fqn || this.fileLoaders.size === 0 || this.ensuredFQNs.has(fqn) || this.ensuringFQNSet.has(fqn)) return;
    this.ensuringFQNSet.add(fqn);
    try {
      const parts = fqn.split(".");
      const rootPart = parts[0]!;
      const hasPackageConventions = typeof this.wsHooks.isPackageEntryFile === "function";
      if (
        rootPart &&
        !this.ensuredChildrenFQNs.has("") &&
        !this.fqnToUri.has(rootPart) &&
        !this.ensuredSelfFQNs.has(rootPart)
      ) {
        const fbRoot = this.wsHooks.fallbackUriForFQN?.(rootPart, this.fileLoaders.keys());
        if (fbRoot) {
          this.ensureIndexed(fbRoot);
        } else {
          this.ensureChildrenIndexed("");
        }
      }
      let prefix = "";
      for (let i = 0; i < parts.length; i++) {
        prefix = prefix ? `${prefix}.${parts[i]!}` : parts[i]!;
        if (!this.ensuredSelfFQNs.has(prefix)) {
          let uri = this.fqnToUri.get(prefix);
          if (!uri && prefix.includes(".")) {
            const pParts = prefix.split(".");
            for (let j = pParts.length - 1; j >= 1; j--) {
              const sub = pParts.slice(0, j).join(".");
              if (this.fqnToUri.has(sub)) {
                uri = this.fqnToUri.get(sub);
                break;
              }
            }
          }
          if (!uri && this.wsHooks.fallbackUriForFQN) {
            uri = this.wsHooks.fallbackUriForFQN(prefix, this.fileLoaders.keys());
          }
          if (uri) {
            this.ensureIndexed(uri);
          }
          this.ensuredSelfFQNs.add(prefix);
        }
        if (i < parts.length - 1) {
          if (!hasPackageConventions) {
            const nextPrefix = `${prefix}.${parts[i + 1]!}`;
            if (!this.fqnToUri.has(nextPrefix) && !this.ensuredSelfFQNs.has(nextPrefix)) {
              this.ensureChildrenIndexed(prefix);
            }
          }
        } else if (i > 0 && this.fqnToUri.has(prefix)) {
          this.ensureChildrenIndexed(prefix);
        }
        this.ensuredFQNs.add(prefix);
      }
      this.ensuredFQNs.add(fqn);
    } finally {
      this.ensuringFQNSet.delete(fqn);
    }
  }

  /**
   * Evaluates lazy loaders for all files whose parentFQN matches targetParent.
   * Passing "" or undefined indexes root-level files.
   */
  ensureChildrenIndexed(parentFQN?: string): void {
    if (this.fileLoaders.size === 0) return;
    const norm = !parentFQN || parentFQN === "" ? "" : parentFQN;
    if (this.ensuredChildrenFQNs.has(norm)) return;
    const urisToIndex: string[] = [];
    const directBucket = this.pendingByParentFQN.get(norm);
    if (directBucket && directBucket.size > 0) {
      for (const uri of directBucket) urisToIndex.push(uri);
    }
    if (this.wsHooks.adoptsPendingChild) {
      for (const [uri, entry] of this.fileLoaders.entries()) {
        const entryParent = !entry.parentFQN || entry.parentFQN === "" ? "" : entry.parentFQN;
        if (entryParent !== norm && this.wsHooks.adoptsPendingChild(norm, entryParent, uri)) {
          urisToIndex.push(uri);
        }
      }
    }
    for (const uri of urisToIndex) {
      this.ensureIndexed(uri);
    }
    const remaining = this.pendingByParentFQN.get(norm);
    if (!remaining || remaining.size === 0) {
      this.ensuredChildrenFQNs.add(norm);
    }
  }

  /**
   * Checks if there are any unindexed lazy loaders whose parentFQN matches targetParent.
   */
  hasPendingChildren(parentFQN?: string): boolean {
    if (this.fileLoaders.size === 0) return false;
    const norm = !parentFQN || parentFQN === "" ? "" : parentFQN;
    const bucket = this.pendingByParentFQN.get(norm);
    return bucket !== undefined && bucket.size > 0;
  }

  /**
   * Returns count of files registered with a pending lazy loader.
   */
  get pendingFileCount(): number {
    return this.fileLoaders.size;
  }

  /**
   * Progressively indexes remaining lazy-registered files in the background, yielding to the event loop.
   */
  async indexRemainingInBackground(
    batchSize = 20,
    onProgress?: (indexed: number, total: number) => void,
  ): Promise<void> {
    const uris = Array.from(this.fileLoaders.keys());
    const total = uris.length;
    let indexed = 0;
    for (const uri of uris) {
      this.ensureIndexed(uri);
      indexed++;
      if (indexed % batchSize === 0) {
        onProgress?.(indexed, total);
        await new Promise((r) => setTimeout(r, 0));
      }
    }
    onProgress?.(total, total);
  }

  /**
   * Resolves a fully qualified class name to its backing file URI, evaluating lazy loader if needed.
   */
  getFileUriForFQN(fqn: string): string | undefined {
    let uri = this.fqnToUri.get(fqn);
    if (!uri) {
      this.ensureFQNIndexed(fqn);
      uri = this.fqnToUri.get(fqn);
    }
    if (!uri) {
      const parts = fqn.split(".");
      for (let i = parts.length - 1; i >= 1; i--) {
        const prefix = parts.slice(0, i).join(".");
        if (this.fqnToUri.has(prefix)) {
          uri = this.fqnToUri.get(prefix);
          break;
        }
      }
    }
    return uri;
  }

  /** Checks whether `uri` is registered (either eagerly indexed or pending in `fileLoaders`). */
  has(uri: string): boolean {
    return this.uriToId.has(uri) || this.fileSymbols.has(uri) || this.fileLoaders.has(uri);
  }

  /** Per-document dirty offset edit ranges used to narrow incremental symbol invalidation during `indexCst()`. */
  private fileDirtyRanges = new Map<string, { startOffset: number; endOffset: number }[]>();
  /** Per-document byte/char length delta accumulated alongside dirty edit ranges. */
  private fileDeltas = new Map<string, number>();

  /** Returns the pending dirty offset edit ranges recorded for `uri`, if any. */
  getDirtyRanges(uri: string): { startOffset: number; endOffset: number }[] | undefined {
    return this.fileDirtyRanges.get(uri);
  }

  /** Returns the pending character length delta recorded for `uri`, if any. */
  getDirtyDelta(uri: string): number | undefined {
    return this.fileDeltas.get(uri);
  }

  /** Clears recorded dirty edit ranges and deltas for `uri` after incremental indexing completes. */
  clearDirtyRanges(uri: string): void {
    this.fileDirtyRanges.delete(uri);
    this.fileDeltas.delete(uri);
  }

  /**
   * Re-indexes a document or marks it dirty upon edit.
   */
  reindexDocument(
    uri: string,
    loader?: () => WorkspaceCstNode | null | undefined,
    editRanges?: readonly { startOffset: number; endOffset: number }[],
    totalDelta?: number,
  ): void {
    const existingEntry = this.removePendingLoader(uri);
    if (editRanges && Array.isArray(editRanges)) {
      this.fileDirtyRanges.set(uri, [...editRanges]);
    }
    if (typeof totalDelta === "number" && totalDelta !== 0) {
      this.fileDeltas.set(uri, (this.fileDeltas.get(uri) ?? 0) + totalDelta);
    }
    if (typeof loader === "function") {
      const rootNode = loader();
      if (rootNode) {
        this.indexCst(uri, rootNode, existingEntry?.parentFQN);
      }
    } else {
      this._version++;
      this._structuralRevision++;
      this.bumpFileStructuralRevision(uri);
    }
  }

  /** Accumulated set of `SymbolId`s modified since the last `takeGlobalChangedIds()` call. */
  private globalChangedIds = new Set<number>();
  /** Accumulated set of `SymbolId`s whose structural signature/children changed since the last `takeGlobalChangedIds()` call. */
  private globalStructuralChangedIds = new Set<number>();
  /** Accumulated set of `SymbolId`s modified during lazy `ensureFQNIndexed()` / `ensureIndexed()` calls. */
  private lazyChangedIds = new Set<number>();
  /** Accumulated set of `SymbolId`s whose structural signature/children changed during lazy `ensureFQNIndexed()` / `ensureIndexed()` calls. */
  private lazyStructuralChangedIds = new Set<number>();

  /** Drains and returns the accumulated sets of modified and structurally modified `SymbolId`s for Salsa invalidation. */
  takeGlobalChangedIds(): { changedIds: Set<number>; structuralChangedIds?: Set<number> | undefined } | null {
    const ids = new Set(this.globalChangedIds);
    const structIds = new Set(this.globalStructuralChangedIds);
    this.globalChangedIds.clear();
    this.globalStructuralChangedIds.clear();
    return { changedIds: ids, structuralChangedIds: structIds };
  }

  /** Drains and returns the accumulated sets of modified and structurally modified `SymbolId`s from lazy indexing. */
  takeLazyChangedIds(): { changedIds: Set<number>; structuralChangedIds: Set<number> } | null {
    if (this.lazyChangedIds.size === 0 && this.lazyStructuralChangedIds.size === 0) return null;
    const ids = new Set(this.lazyChangedIds);
    const structIds = new Set(this.lazyStructuralChangedIds);
    this.lazyChangedIds.clear();
    this.lazyStructuralChangedIds.clear();
    return { changedIds: ids, structuralChangedIds: structIds };
  }

  private globalChangedNames = new Set<string>();

  /** Returns the drained set of globally modified symbol names. */
  takeGlobalChangedNames(): Set<string> | null {
    if (this.globalChangedNames.size === 0) return null;
    const names = new Set(this.globalChangedNames);
    this.globalChangedNames.clear();
    return names;
  }

  /**
   * Walks the green CST of a parsed document to populate or incrementally update
   * the unified `SymbolIndex` (classes, components, `extends` clauses, `connect`
   * equations, and FQN symbol lookup tables).
   *
   * Preserves existing `SymbolId` allocations when a declaration's parent, kind,
   * name, and grammar rule match its prior incarnation, minimizing Salsa query
   * invalidations across incremental edits.
   *
   * @param uri Document resource URI being indexed.
   * @param rootNode Root CST node produced by the WASM GLR parser.
   * @param _parentFQN Optional enclosing package FQN (a language hook may override it from a scope the file declares).
   */
  private indexCst(uri: string, rootNode: WorkspaceCstNode, _parentFQN?: string): void {
    // Step 1: Resolve the enclosing package scope the file itself declares (language hook), if any.
    if (rootNode) {
      this.documents.set(uri, {
        uri,
        tree: rootNode.tree ?? { rootNode },
      });
      const declared = this.wsHooks.extractDeclaredScope?.(rootNode) ?? null;
      if (declared !== null) {
        if (declared.length > 0) {
          _parentFQN = declared;
        } else if (!this.wsHooks.keepsDirectoryScopeAtRoot?.(uri)) {
          _parentFQN = undefined;
        }
      }
    }
    const existingIds = this.fileSymbols.get(uri);
    const prevSignatures: string[] = [];
    const oldEntriesByKey = new Map<string, SymbolEntry>();
    const oldSymbolsToDelete = new Set<SymbolId>();

    // Step 2: Snapshot prior symbols for this URI so stable declarations can reuse their SymbolIds,
    // and temporarily detach old entries from parent-child and byName lookup tables before re-walking.
    if (existingIds) {
      const existingSet = new Set(existingIds);
      for (const id of existingIds) {
        const entry = this.unifiedIndex.symbols.get(id);
        if (entry) {
          prevSignatures.push(`${entry.name}:${entry.kind}:${entry.ruleName}`);
          const parentKey = entry.parentId === null ? "root" : String(entry.parentId);
          const key = `${parentKey}:${entry.kind}:${entry.name}:${entry.ruleName}`;
          oldEntriesByKey.set(key, entry);
          oldSymbolsToDelete.add(id);
        }
        // Preserve children declared in other files (e.g., sibling .mo files inside a package.mo).
        const existingChildren = this.unifiedIndex.childrenOf.get(id);
        if (existingChildren) {
          const externalChildren = existingChildren.filter((cid) => !existingSet.has(cid));
          if (externalChildren.length > 0) {
            this.unifiedIndex.childrenOf.set(id, externalChildren);
          } else {
            this.unifiedIndex.childrenOf.delete(id);
          }
        }
        if (entry) {
          const parentIdKey = entry.parentId ?? 0;
          const parentChildren = this.unifiedIndex.childrenOf.get(parentIdKey);
          if (parentChildren) {
            this.unifiedIndex.childrenOf.set(
              parentIdKey,
              parentChildren.filter((symId) => symId !== id),
            );
          }
          const list = this.unifiedIndex.byName.get(entry.name);
          if (list) {
            this.unifiedIndex.byName.set(
              entry.name,
              list.filter((symId) => symId !== id),
            );
          }
          if (_parentFQN && entry.name) {
            const fqn = `${_parentFQN}.${entry.name}`;
            const fqnList = this.unifiedIndex.byName.get(fqn);
            if (fqnList) {
              this.unifiedIndex.byName.set(
                fqn,
                fqnList.filter((symId) => symId !== id),
              );
            }
          }
          if (entry.name && entry.name.includes(":")) {
            const localName = entry.name.split(":").pop()!;
            const localList = this.unifiedIndex.byName.get(localName);
            if (localList) {
              this.unifiedIndex.byName.set(
                localName,
                localList.filter((symId) => symId !== id),
              );
            }
          }
        }
      }
      const rootChildren = this.unifiedIndex.childrenOf.get(0);
      if (rootChildren) {
        this.unifiedIndex.childrenOf.set(
          0,
          rootChildren.filter((id) => !existingSet.has(id)),
        );
      }
    }

    // Step 3: Helper to purge any prior symbols that were not matched and reclaimed during the new CST walk,
    // recording both the removed symbols and their parents in the global changed/structural sets for Salsa invalidation.
    const cleanupDeletedSymbols = () => {
      for (const oldId of oldSymbolsToDelete) {
        this.globalChangedIds.add(oldId);
        this.globalStructuralChangedIds.add(oldId);
        const entry = this.unifiedIndex.symbols.get(oldId);
        if (entry && entry.parentId !== null) {
          this.globalChangedIds.add(entry.parentId);
          this.globalStructuralChangedIds.add(entry.parentId);
          const parentChildren = this.unifiedIndex.childrenOf.get(entry.parentId);
          if (parentChildren) {
            this.unifiedIndex.childrenOf.set(
              entry.parentId,
              parentChildren.filter((id) => id !== oldId),
            );
          }
        }
        if (entry) {
          this.unifiedIndex.symbols.delete(oldId);
          const byNameList = this.unifiedIndex.byName.get(entry.name);
          if (byNameList) {
            this.unifiedIndex.byName.set(
              entry.name,
              byNameList.filter((id) => id !== oldId),
            );
          }
        }
        this.unifiedIndex.childrenOf.delete(oldId);
      }
    };

    const newIds: SymbolId[] = [];

    // Shared emitter for symbols a language hook describes declaratively (see `SyntheticSymbolSpec`).
    // Reuses stable SymbolIds across re-indexes and only reports a symbol as changed when its span
    // moved (or the spec is flagged `dirty`), so Salsa early-cutoff still works for unchanged symbols.
    const emitSynthetic = (
      spec: SyntheticSymbolSpec,
      parentId: SymbolId | null,
      fqnPrefix: string | undefined,
    ): SymbolId => {
      const parentKey = parentId === null ? "root" : String(parentId);
      const matchKey = `${parentKey}:${spec.kind}:${spec.name}:${spec.ruleName}`;
      // A symbol previously indexed before its parent package existed was keyed under `root`.
      const existing =
        oldEntriesByKey.get(matchKey) ??
        (parentId !== null ? oldEntriesByKey.get(`root:${spec.kind}:${spec.name}:${spec.ruleName}`) : undefined);
      let symId: SymbolId;
      if (existing && oldSymbolsToDelete.has(existing.id)) {
        symId = existing.id;
        oldSymbolsToDelete.delete(symId);
        if (spec.dirty || existing.startOffset !== spec.startOffset || existing.endOffset !== spec.endOffset) {
          this.globalChangedIds.add(symId);
          this.globalStructuralChangedIds.add(symId);
          if (parentId !== null) {
            this.globalChangedIds.add(parentId);
            this.globalStructuralChangedIds.add(parentId);
          }
        }
      } else {
        symId = this.nextSymbolId++;
        this.globalChangedIds.add(symId);
        this.globalStructuralChangedIds.add(symId);
        if (parentId !== null) {
          this.globalChangedIds.add(parentId);
          this.globalStructuralChangedIds.add(parentId);
        }
      }
      newIds.push(symId);

      const entry: SymbolEntry = {
        id: symId,
        kind: spec.kind,
        name: spec.name,
        ruleName: spec.ruleName,
        namePath: spec.namePath ?? "",
        fieldName: null,
        parentId,
        resourceId: uri,
        startOffset: spec.startOffset,
        endOffset: spec.endOffset,
        exports: [],
        inherits: [],
        metadata: { ...(spec.metadata ?? {}) },
      };
      this.unifiedIndex.symbols.set(symId, entry);

      const nameList = this.unifiedIndex.byName.get(spec.name) || [];
      if (!nameList.includes(symId)) nameList.push(symId);
      this.unifiedIndex.byName.set(spec.name, nameList);

      if (fqnPrefix) {
        const fqn = `${fqnPrefix}.${spec.name}`;
        const fqnList = this.unifiedIndex.byName.get(fqn) || [];
        if (!fqnList.includes(symId)) fqnList.push(symId);
        this.unifiedIndex.byName.set(fqn, fqnList);
      }

      const siblings = this.unifiedIndex.childrenOf.get(parentId ?? 0) || [];
      if (!siblings.includes(symId)) siblings.push(symId);
      this.unifiedIndex.childrenOf.set(parentId ?? 0, siblings);

      for (const child of spec.children ?? []) {
        emitSynthetic(child, symId, undefined);
      }
      return symId;
    };

    // Step 4: Whole-resource indexing for non-grammar resources (e.g. tabular data files), driven by
    // the language's `indexResource` hook.
    const resourceSpec = this.wsHooks.indexResource?.(uri, rootNode, _parentFQN);
    if (resourceSpec) {
      let resourceParentId: SymbolId | null = null;
      if (_parentFQN) {
        const parentEntries = this.unifiedIndex.byName.get(_parentFQN);
        if (parentEntries && parentEntries.length > 0) {
          resourceParentId = parentEntries[0]!;
        }
      }
      emitSynthetic(resourceSpec, resourceParentId, _parentFQN);
      cleanupDeletedSymbols();
      this.fileSymbols.set(uri, newIds);
      this._version++;
      this._structuralRevision++;
      return;
    }

    // Step 5: Shared symbol extraction helper + recursive/linear CST walker that extracts symbols
    // (Classes, Components, Extends, Connect, etc.) according to language grammar `IndexerHook` definitions.
    const hasOldEntries = oldEntriesByKey.size > 0;
    const dirtyRanges = hasOldEntries ? this.fileDirtyRanges.get(uri) : undefined;

    const emitHookedSymbol = (
      hook: IndexerHook,
      name: string,
      parentId: SymbolId | null,
      nodeStart: number,
      nodeEnd: number,
      nodeMerkleLow: number,
      nodeMerkleHigh: number,
      fieldRanges: Record<string, { startOffset: number; endOffset: number }> | undefined,
      exportsList: string[],
      inheritsList: string[],
      metadata: Record<string, unknown>,
    ): SymbolId => {
      // Attempt to reuse the previous SymbolId if a symbol with the same parent, kind, name, and rule existed.
      let symId: SymbolId;
      let isNewSym = false;
      let existingEntry: SymbolEntry | undefined;
      if (hasOldEntries) {
        const parentKey = parentId === null ? "root" : String(parentId);
        const matchKey = `${parentKey}:${hook.kind}:${name}:${hook.ruleName}`;
        existingEntry = oldEntriesByKey.get(matchKey);
      }
      if (existingEntry && oldSymbolsToDelete.has(existingEntry.id)) {
        symId = existingEntry.id;
        oldSymbolsToDelete.delete(symId);
        // Use O(1) Merkle equality when both old and new nodes have valid non-zero Merkle hashes,
        // falling back to dirty-range intersection or span delta.
        const existingWithMerkle = existingEntry as SymbolEntry & { merkleLow?: number; merkleHigh?: number };
        const oldMerkleLow = existingWithMerkle.merkleLow ?? 0;
        const oldMerkleHigh = existingWithMerkle.merkleHigh ?? 0;
        const hasValidMerkle =
          (nodeMerkleLow !== 0 || nodeMerkleHigh !== 0) && (oldMerkleLow !== 0 || oldMerkleHigh !== 0);
        const merkleUnchanged = hasValidMerkle && nodeMerkleLow === oldMerkleLow && nodeMerkleHigh === oldMerkleHigh;

        const existingStart = existingEntry.startOffset;
        const existingEnd = existingEntry.endOffset;
        const intersectsDirty = merkleUnchanged
          ? false
          : dirtyRanges && dirtyRanges.length > 0
            ? dirtyRanges.some((r) => {
                const rStart = r.startOffset ?? 0;
                const rEnd = r.endOffset ?? 0;
                return (
                  Math.max(rStart, existingStart) <= Math.min(rEnd, existingEnd) ||
                  Math.max(rStart, nodeStart) <= Math.min(rEnd, nodeEnd)
                );
              })
            : existingStart !== nodeStart || existingEnd !== nodeEnd;
        if (intersectsDirty) {
          this.globalChangedIds.add(symId);
          this.globalStructuralChangedIds.add(symId);
          this.lazyChangedIds.add(symId);
          this.lazyStructuralChangedIds.add(symId);
          if (name) this.globalChangedNames.add(name);
          if (parentId !== null) {
            this.globalChangedIds.add(parentId);
            this.globalStructuralChangedIds.add(parentId);
            this.lazyChangedIds.add(parentId);
            this.lazyStructuralChangedIds.add(parentId);
          }
        }
      } else {
        symId = this.nextSymbolId++;
        isNewSym = true;
        this.globalChangedIds.add(symId);
        this.globalStructuralChangedIds.add(symId);
        this.lazyChangedIds.add(symId);
        this.lazyStructuralChangedIds.add(symId);
        if (name) this.globalChangedNames.add(name);
        if (parentId !== null) {
          this.globalChangedIds.add(parentId);
          this.globalStructuralChangedIds.add(parentId);
          this.lazyChangedIds.add(parentId);
          this.lazyStructuralChangedIds.add(parentId);
        }
      }

      newIds.push(symId);

      const entry: SymbolEntry = {
        id: symId,
        kind: hook.kind,
        name,
        ruleName: hook.ruleName,
        namePath: hook.namePath ?? "",
        fieldName: null,
        parentId,
        resourceId: uri,
        startOffset: nodeStart,
        endOffset: nodeEnd,
        fieldRanges,
        exports: exportsList,
        inherits: inheritsList,
        metadata,
      };
      if (nodeMerkleLow !== 0 || nodeMerkleHigh !== 0) {
        const entryWithMerkle = entry as SymbolEntry & { merkleLow?: number; merkleHigh?: number };
        entryWithMerkle.merkleLow = nodeMerkleLow;
        entryWithMerkle.merkleHigh = nodeMerkleHigh;
      }

      // Register symbol in the primary table, simple-name index, curried/prefixed local name index,
      // top-level FQN index (`_parentFQN.name`), and parent->children tree.
      this.unifiedIndex.symbols.set(symId, entry);

      const list = this.unifiedIndex.byName.get(name);
      if (list) {
        if (isNewSym || !list.includes(symId)) list.push(symId);
      } else {
        this.unifiedIndex.byName.set(name, [symId]);
      }

      if (name && name.includes(":")) {
        const localName = name.split(":").pop()!;
        if (localName) {
          const localList = this.unifiedIndex.byName.get(localName);
          if (localList) {
            if (isNewSym || !localList.includes(symId)) localList.push(symId);
          } else {
            this.unifiedIndex.byName.set(localName, [symId]);
          }
        }
      }

      if (_parentFQN && parentId === initialParentId && name) {
        const fqn = `${_parentFQN}.${name}`;
        const fqnList = this.unifiedIndex.byName.get(fqn);
        if (fqnList) {
          if (isNewSym || !fqnList.includes(symId)) fqnList.push(symId);
        } else {
          this.unifiedIndex.byName.set(fqn, [symId]);
        }
        this.fqnToUri.set(fqn, uri);
      }

      const childKey = parentId ?? 0;
      const childList = this.unifiedIndex.childrenOf.get(childKey);
      if (childList) {
        if (isNewSym || !childList.includes(symId)) childList.push(symId);
      } else {
        this.unifiedIndex.childrenOf.set(childKey, [symId]);
      }
      return symId;
    };

    const indexHookedNode = (node: WorkspaceCstNode, hook: IndexerHook, parentId: SymbolId | null): SymbolId => {
      const nameNode = hook.namePath ? resolveFieldPath(node, hook.namePath) : null;
      let name = nameNode ? getNodeText(nameNode) : "";
      if (!name && node.type) {
        name = node.type;
      }

      const nodeStart = node.startOffset ?? node.startIndex ?? 0;
      const nodeEnd = node.endOffset ?? node.endIndex ?? 0;
      const nodeMerkleLow: number = typeof node.merkleLow === "number" ? node.merkleLow : 0;
      const nodeMerkleHigh: number = typeof node.merkleHigh === "number" ? node.merkleHigh : 0;

      // Capture precise identifier and metadata field ranges + extracted metadata in a single pass.
      let fieldRanges: Record<string, { startOffset: number; endOffset: number }> | undefined;
      if (nameNode) {
        const nameStartOff = nameNode.startOffset ?? nameNode.startIndex ?? nodeStart;
        const nameEndOff = nameNode.endOffset ?? nameNode.endIndex ?? nameStartOff + name.length;
        fieldRanges = {
          name: {
            startOffset: nameStartOff,
            endOffset: nameEndOff,
          },
        };
        if (hook.namePath) {
          fieldRanges[hook.namePath] = fieldRanges["name"]!;
        }
      }
      const { metadata, fieldRanges: resolvedFieldRanges } = extractHookMetadataAndRanges(node, hook, fieldRanges);
      fieldRanges = resolvedFieldRanges;

      return emitHookedSymbol(
        hook,
        name,
        parentId,
        nodeStart,
        nodeEnd,
        nodeMerkleLow,
        nodeMerkleHigh,
        fieldRanges,
        extractStringList(node, hook.exportPaths),
        extractStringList(node, hook.inheritPaths),
        metadata,
      );
    };

    const walk = (node: WorkspaceCstNode, parentId: SymbolId | null) => {
      let currentId = parentId;
      const hook = node.type ? this.hookMap.get(node.type) : undefined;

      // Register any extra symbols the language implies for this node (when hook is configured).
      if (this.wsHooks.synthesizeSymbols) {
        const extras = this.wsHooks.synthesizeSymbols(node, parentId !== null);
        if (extras) {
          for (const spec of extras) emitSynthetic(spec, parentId, undefined);
        }
      }

      if (hook) {
        currentId = indexHookedNode(node, hook, parentId);
      }

      // Prune CST subtrees that the language declares can never contain structural symbol
      // declarations (expressions, statements, comments, annotations are lowered directly during flattening).
      if (node.type && this.wsHooks.skipNodeTypes?.has(node.type)) {
        return;
      }

      for (const child of node.children || []) {
        walk(child, currentId);
      }
    };

    // Step 6: Resolve the initial parent SymbolId from `_parentFQN` (lazily indexing the parent package if needed)
    // and execute the CST walk from `rootNode`.
    let initialParentId: SymbolId | null = null;
    if (_parentFQN) {
      this.ensureSelfFQNIndexed(_parentFQN);
      const isContainerParent = (id: SymbolId): boolean => {
        const sym = this.unifiedIndex.symbols.get(id);
        if (!sym) return false;
        return (
          sym.kind !== "Import" &&
          sym.kind !== "Extends" &&
          sym.kind !== "Component" &&
          sym.kind !== "Connect" &&
          sym.kind !== "Reference" &&
          sym.kind !== "Equation" &&
          sym.kind !== "Annotation"
        );
      };
      let parentEntries = this.unifiedIndex.byName.get(_parentFQN)?.filter(isContainerParent);
      if (!parentEntries || parentEntries.length === 0) {
        const parts = _parentFQN.split(".");
        const lastPart = parts.pop();
        if (lastPart) {
          const candidates = this.unifiedIndex.byName.get(lastPart)?.filter(isContainerParent);
          if (candidates && candidates.length > 0) {
            if (parts.length === 0) {
              const rootMatches = candidates.filter((candId) => {
                const sym = this.unifiedIndex.symbols.get(candId);
                return sym !== undefined && (sym.parentId === null || sym.parentId === undefined);
              });
              parentEntries = rootMatches.length > 0 ? rootMatches : candidates;
            } else {
              const matched = candidates.filter((candId) => {
                let curr: SymbolId | null = candId;
                for (let pIdx = parts.length; pIdx >= 0; pIdx--) {
                  if (curr === null || curr === undefined) return false;
                  const sym = this.unifiedIndex.symbols.get(curr);
                  if (!sym || !isContainerParent(curr)) return false;
                  const expectedName = pIdx === parts.length ? lastPart : parts[pIdx]!;
                  if (sym.name !== expectedName) return false;
                  curr = sym.parentId;
                }
                return curr === null || curr === undefined;
              });
              if (matched.length > 0) {
                parentEntries = matched;
              }
            }
          }
        }
      }
      if (parentEntries && parentEntries.length > 0) {
        initialParentId = parentEntries[0]!;
      }
    }

    const wasmRoot = rootNode as WorkspaceCstNode & {
      ptr?: unknown;
      _startOffset?: unknown;
      constructor?: new (
        tree: unknown,
        ptr: number,
        startOffset: number,
        parent: WorkspaceCstNode | null,
        pad: number,
        len: number,
        typeId: number,
        fieldId: number,
      ) => WorkspaceCstNode;
      tree?: WorkspaceCstTree & {
        mem32?: unknown;
        _encoding?: number;
        _encMult?: number;
        facade?: {
          syntaxNames?: unknown;
          fieldNames?: Record<string, number>;
          getInputEncoding?: () => number;
          isCharOffsetKernel?: () => boolean;
          exports?: {
            getFieldIdForChild?: WasmGetFieldIdFn;
            getChildByFieldId?: WasmGetChildByFieldIdFn;
            wasm_symscan_alloc_config?: (typeCount: number) => number;
            wasm_symscan_get_buf_ptr?: () => number;
            wasm_symscan_walk?: (firstChildPtr: number, startRawOffset: number, computeMerkle: number) => number;
            wasm_symscan_collect_direct_children?: (
              ptr: number,
              childBaseRawOffset: number,
              parentNodeTypeId: number,
            ) => number;
            wasm_symscan_get_dc_buf_ptr?: () => number;
          };
        };
      };
    };
    const syntaxNames = wasmRoot?.tree?.facade?.syntaxNames;
    const wasmMem32 = wasmRoot?.tree?.mem32;
    if (
      typeof wasmRoot?.ptr === "number" &&
      wasmRoot.ptr !== 0 &&
      typeof wasmRoot?.constructor === "function" &&
      wasmMem32 instanceof Uint32Array &&
      Array.isArray(syntaxNames)
    ) {
      const skipSet = this.wsHooks.skipNodeTypes;
      const facade = wasmRoot.tree?.facade;
      const fieldNamesMap = facade?.fieldNames;
      const getFieldIdForChild = facade?.exports?.getFieldIdForChild;
      const getChildByFieldId = facade?.exports?.getChildByFieldId;

      let cachedTable = this.typeIdTableCache.get(syntaxNames);
      if (
        !cachedTable ||
        cachedTable.skipRef !== skipSet ||
        cachedTable.fieldNamesRef !== fieldNamesMap ||
        cachedTable.getFieldIdRef !== getFieldIdForChild
      ) {
        const lenNames = syntaxNames.length;
        const hookByTypeId = new Array<IndexerHook | undefined>(lenNames);
        const compiledByTypeId = new Array<CompiledHookInfo | undefined>(lenNames);
        const nameFieldIdByTypeId = new Int32Array(lenNames);
        nameFieldIdByTypeId.fill(-1);
        const nameDotFieldIdsByTypeId = new Array<Int32Array | undefined>(lenNames);
        const metaFieldIdsByTypeId = new Array<Int32Array | undefined>(lenNames);
        const metaHeaderMatchByTypeId = new Array<Uint8Array | undefined>(lenNames);
        const metaDotFieldIdsByTypeId = new Array<(Int32Array | undefined)[] | undefined>(lenNames);
        const inheritFieldIdsByTypeId = new Array<Int32Array | undefined>(lenNames);
        const skipByTypeId = new Uint8Array(lenNames);
        const invisibleByTypeId = new Uint8Array(lenNames);
        const isQuoteTokenByTypeId = new Uint8Array(lenNames);
        const isStopBodyByTypeId = new Uint8Array(lenNames);
        const isPrunedBodyByTypeId = new Uint8Array(lenNames);
        const isIdentByTypeId = new Uint8Array(lenNames);
        const pubNameByTypeId = new Array<string>(lenNames);
        const pubNameSet = new Set<string>();

        for (let i = 0; i < lenNames; i++) {
          const rawName = syntaxNames[i];
          if (typeof rawName !== "string") {
            const fallback = i === 0 ? "ERROR" : `node_${i}`;
            pubNameByTypeId[i] = fallback;
            pubNameSet.add(fallback);
            continue;
          }
          const pubName = i === 0 ? "ERROR" : rawName.startsWith("T_") ? rawName.slice(2) : rawName;
          pubNameByTypeId[i] = pubName;
          pubNameSet.add(pubName);
        }

        for (let i = 0; i < lenNames; i++) {
          const rawName = syntaxNames[i];
          if (typeof rawName !== "string") continue;
          const pubName = pubNameByTypeId[i]!;
          if (rawName.charCodeAt(0) === 95 /* _ */) {
            invisibleByTypeId[i] = 1;
          } else {
            const hook = this.hookMap.get(pubName) ?? (pubName !== rawName ? this.hookMap.get(rawName) : undefined);
            if (hook) {
              hookByTypeId[i] = hook;
              const info = getCompiledHookInfo(hook);
              compiledByTypeId[i] = info;
              if (fieldNamesMap) {
                if (info.namePathKind === 2) {
                  const fid =
                    fieldNamesMap[info.namePath] ?? fieldNamesMap[info.nameSnake] ?? fieldNamesMap[info.nameCamel];
                  if (fid !== undefined) nameFieldIdByTypeId[i] = fid;
                } else if (info.namePathKind === 3 && info.nameDotSegments) {
                  const nDotIds = new Int32Array(info.nameDotSegments.length);
                  for (let s = 0; s < info.nameDotSegments.length; s++) {
                    const seg = info.nameDotSegments[s]!;
                    const sfid = fieldNamesMap[seg.part] ?? fieldNamesMap[seg.snake] ?? fieldNamesMap[seg.camel];
                    nDotIds[s] = sfid !== undefined ? sfid : -1;
                  }
                  nameDotFieldIdsByTypeId[i] = nDotIds;
                }
                if (info.metaFields.length > 0) {
                  const mfIds = new Int32Array(info.metaFields.length);
                  const headerMatch = new Uint8Array(info.metaFields.length);
                  let dotIdsArr: (Int32Array | undefined)[] | undefined;
                  for (let m = 0; m < info.metaFields.length; m++) {
                    const mf = info.metaFields[m]!;
                    const mfid = fieldNamesMap[mf.part] ?? fieldNamesMap[mf.snake] ?? fieldNamesMap[mf.camel];
                    const resolvedId = mfid !== undefined ? mfid : -1;
                    mfIds[m] = resolvedId;
                    if (
                      mf.isSimple &&
                      (resolvedId >= 0 ||
                        mf.part === "name" ||
                        pubNameSet.has(mf.part) ||
                        pubNameSet.has(mf.snake) ||
                        pubNameSet.has(mf.camel))
                    ) {
                      headerMatch[m] = 1;
                    }
                    if (mf.dotSegments) {
                      if (!dotIdsArr) dotIdsArr = new Array<Int32Array | undefined>(info.metaFields.length);
                      const segIds = new Int32Array(mf.dotSegments.length);
                      for (let s = 0; s < mf.dotSegments.length; s++) {
                        const seg = mf.dotSegments[s]!;
                        const sfid = fieldNamesMap[seg.part] ?? fieldNamesMap[seg.snake] ?? fieldNamesMap[seg.camel];
                        segIds[s] = sfid !== undefined ? sfid : -1;
                      }
                      dotIdsArr[m] = segIds;
                    }
                  }
                  metaFieldIdsByTypeId[i] = mfIds;
                  metaHeaderMatchByTypeId[i] = headerMatch;
                  if (dotIdsArr) metaDotFieldIdsByTypeId[i] = dotIdsArr;
                }
                if (info.inheritParts.length > 0) {
                  const ihIds = new Int32Array(info.inheritParts.length);
                  for (let k = 0; k < info.inheritParts.length; k++) {
                    const ip = info.inheritParts[k]!;
                    if (ip.isSelf) {
                      ihIds[k] = -2;
                    } else {
                      const ihfid = fieldNamesMap[ip.path] ?? fieldNamesMap[ip.snake] ?? fieldNamesMap[ip.camel];
                      ihIds[k] = ihfid !== undefined ? ihfid : -1;
                    }
                  }
                  inheritFieldIdsByTypeId[i] = ihIds;
                }
              }
            }
          }
          if (rawName.charCodeAt(0) === 34 /* " */ || rawName.charCodeAt(0) === 39 /* ' */) {
            isQuoteTokenByTypeId[i] = 1;
          }
          if (pubName === "{" || pubName === "_DefinitionBody" || pubName === "_UsageBody") {
            isStopBodyByTypeId[i] = 1;
          }
          if (isBodyPrunedType(pubName)) {
            isPrunedBodyByTypeId[i] = 1;
          }
          if (pubName === "identifier" || pubName === "IDENT") {
            isIdentByTypeId[i] = 1;
          }
          if (skipSet && (skipSet.has(pubName) || (pubName !== rawName && skipSet.has(rawName)))) {
            skipByTypeId[i] = 1;
          }
        }
        cachedTable = {
          skipRef: skipSet,
          fieldNamesRef: fieldNamesMap,
          getFieldIdRef: getFieldIdForChild,
          hookByTypeId,
          compiledByTypeId,
          nameFieldIdByTypeId,
          nameDotFieldIdsByTypeId,
          metaFieldIdsByTypeId,
          metaHeaderMatchByTypeId,
          metaDotFieldIdsByTypeId,
          inheritFieldIdsByTypeId,
          skipByTypeId,
          invisibleByTypeId,
          isQuoteTokenByTypeId,
          isStopBodyByTypeId,
          isPrunedBodyByTypeId,
          isIdentByTypeId,
          pubNameByTypeId,
          fieldIdCache: new Map<number, number>(),
          synthModeByFn: new WeakMap<object, Uint8Array>(),
        };
        this.typeIdTableCache.set(syntaxNames, cachedTable);
      }

      const NodeCtor = wasmRoot.constructor;
      const wasmTree = wasmRoot.tree!;
      let mem32: Uint32Array = wasmMem32;
      let maxBytePtr = mem32.length * 4;
      const {
        hookByTypeId,
        compiledByTypeId,
        nameFieldIdByTypeId,
        nameDotFieldIdsByTypeId,
        metaFieldIdsByTypeId,
        metaHeaderMatchByTypeId,
        metaDotFieldIdsByTypeId,
        inheritFieldIdsByTypeId,
        skipByTypeId,
        invisibleByTypeId,
        isQuoteTokenByTypeId,
        isStopBodyByTypeId,
        isPrunedBodyByTypeId,
        isIdentByTypeId,
        pubNameByTypeId,
      } = cachedTable;
      const wasmExports = facade?.exports;

      const sourceCode = wasmTree.sourceCode;
      const enc =
        typeof facade?.getInputEncoding === "function" ? facade.getInputEncoding() : (wasmTree._encoding ?? 1);
      const encDiv =
        typeof wasmTree._encMult === "number"
          ? wasmTree._encMult
          : facade?.isCharOffsetKernel?.()
            ? 1
            : enc === 1 || enc === 2
              ? 2
              : enc === 3 || enc === 4
                ? 4
                : 1;
      const canUseLinearSlice =
        typeof sourceCode === "string" &&
        sourceCode.length > 0 &&
        enc !== 3 &&
        enc !== 4 &&
        fieldNamesMap !== undefined;

      const ownsSharedScratch = !this.linearScratchBusy;
      if (ownsSharedScratch) this.linearScratchBusy = true;
      const scratch = ownsSharedScratch ? this.linearScratch : createLinearScanScratch();
      const { spanBuf, dotNodeBuf, firstSegNode, ancPtr, ancRawOff, ancPad, ancLen, ancTypeId } = scratch;

      const extractLinearSymbol = (
        ptr: number,
        rawOffset: number,
        pad: number,
        len: number,
        isLeaf: boolean,
        typeId: number,
        hook: IndexerHook,
        parentId: SymbolId | null,
        hasPrecomputed = false,
        preMerkleLow = 0,
        preMerkleHigh = 0,
        preNameFound = false,
        preNameRaw = 0,
        preNamePad = 0,
        preNameLen = 0,
      ): SymbolId | null => {
        if (!canUseLinearSlice) return null;
        const info = compiledByTypeId[typeId];
        if (!info) return null;

        const pubName = pubNameByTypeId[typeId]!;
        const nodeStart = encDiv === 1 ? rawOffset + pad : Math.floor((rawOffset + pad) / encDiv);
        const nodeEnd = encDiv === 1 ? rawOffset + pad + len : Math.floor((rawOffset + pad + len) / encDiv);
        let nodeMerkleLow: number;
        let nodeMerkleHigh: number;
        if (hasPrecomputed) {
          nodeMerkleLow = preMerkleLow >>> 0;
          nodeMerkleHigh = preMerkleHigh >>> 0;
        } else {
          nodeMerkleLow = (isLeaf ? (mem32[(ptr + 12) >>> 2] ?? 0) : (mem32[(ptr + 24) >>> 2] ?? 0)) >>> 0;
          nodeMerkleHigh = isLeaf
            ? nodeMerkleLow === 0
              ? 0
              : (Math.imul(nodeMerkleLow, 0x85ebca6b) ^ (nodeMerkleLow >>> 16)) >>> 0
            : (mem32[(ptr + 28) >>> 2] ?? 0) >>> 0;
          if (nodeMerkleLow === 0 && nodeMerkleHigh === 0) {
            const lazyMerkleAt = (
              facade?.exports as
                { getNodeMerkleHashAt?: (nodeId: number, absoluteStart: number) => unknown } | undefined
            )?.getNodeMerkleHashAt;
            if (typeof lazyMerkleAt === "function") {
              lazyMerkleAt(ptr, rawOffset + pad);
              if (mem32.byteLength === 0) {
                mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
                maxBytePtr = mem32.length * 4;
              }
              nodeMerkleLow = (isLeaf ? (mem32[(ptr + 12) >>> 2] ?? 0) : (mem32[(ptr + 24) >>> 2] ?? 0)) >>> 0;
              nodeMerkleHigh = isLeaf
                ? nodeMerkleLow === 0
                  ? 0
                  : (Math.imul(nodeMerkleLow, 0x85ebca6b) ^ (nodeMerkleLow >>> 16)) >>> 0
                : (mem32[(ptr + 28) >>> 2] ?? 0) >>> 0;
            }
          }
        }

        // Fast Path 1: zero-SyntaxNode extraction for simple/Reference hooks (no metadata, exports, or inherits)
        if (info.canExtractLinearFast) {
          let name: string;
          let fieldRanges: Record<string, { startOffset: number; endOffset: number }> | undefined;
          if (info.namePathKind === 0) {
            name = pubName;
          } else if (info.namePathKind === 1) {
            const rawText = sliceTrimmed(sourceCode!, nodeStart, nodeEnd);
            name = rawText || pubName;
            const range = { startOffset: nodeStart, endOffset: nodeEnd };
            fieldRanges = { name: range, $self: range };
          } else {
            const nameFieldId = nameFieldIdByTypeId[typeId]!;
            if (nameFieldId < 0) return null;
            if (isLeaf || (mem32[(ptr + 12) >>> 2] ?? 0) === 0) {
              name = pubName;
            } else if (hasPrecomputed) {
              if (!preNameFound) return null;
              const cStart = encDiv === 1 ? preNameRaw + preNamePad : Math.floor((preNameRaw + preNamePad) / encDiv);
              const cEnd =
                encDiv === 1
                  ? preNameRaw + preNamePad + preNameLen
                  : Math.floor((preNameRaw + preNamePad + preNameLen) / encDiv);
              const rawText = sliceTrimmed(sourceCode!, cStart, cEnd);
              name = rawText || pubName;
              const range = { startOffset: cStart, endOffset: cEnd };
              fieldRanges = { name: range, [info.namePath]: range };
            } else if (
              findDirectFieldChildSpanInMem32(
                mem32,
                maxBytePtr,
                cachedTable,
                getFieldIdForChild,
                scratch,
                ptr,
                rawOffset + pad,
                typeId,
                nameFieldId,
                spanBuf,
              )
            ) {
              const cRaw = spanBuf[0]!;
              const cPad = spanBuf[1]!;
              const cLen = spanBuf[2]!;
              const cStart = encDiv === 1 ? cRaw + cPad : Math.floor((cRaw + cPad) / encDiv);
              const cEnd = encDiv === 1 ? cRaw + cPad + cLen : Math.floor((cRaw + cPad + cLen) / encDiv);
              const rawText = sliceTrimmed(sourceCode!, cStart, cEnd);
              name = rawText || pubName;
              const range = { startOffset: cStart, endOffset: cEnd };
              fieldRanges = { name: range, [info.namePath]: range };
            } else {
              // Rare miss (~2.8%): fall back to full SyntaxNode path to preserve exact getChildByFieldId / descendant behavior
              return null;
            }
          }
          return emitHookedSymbol(
            hook,
            name,
            parentId,
            nodeStart,
            nodeEnd,
            nodeMerkleLow,
            nodeMerkleHigh,
            fieldRanges,
            [],
            [],
            {},
          );
        }

        // Fast Path 2: zero-SyntaxNode extraction for full hooks (Usage, Definition, Package, Import, Alias)
        if (!info.allMetaLinear || !info.exportsSelfOnly || !info.inheritsSimpleOnly) {
          return null;
        }

        const dcCount = isLeaf
          ? 0
          : collectDirectChildrenInMem32(
              mem32,
              maxBytePtr,
              cachedTable,
              getFieldIdForChild,
              scratch,
              ptr,
              rawOffset + pad,
              typeId,
              false,
            );
        const { dcPtr, dcRawOff, dcPad, dcLen, dcTypeId, dcFieldId } = scratch;

        // 1. Resolve `namePath`
        let name = pubName;
        let fieldRanges: Record<string, { startOffset: number; endOffset: number }> | undefined;
        let cachedFirstSegPart = "";
        let cachedFirstSegHit = false;

        const resolveDotChain = (segs: readonly CompiledFieldSegment[], segFids: Int32Array | undefined): boolean => {
          const seg0 = segs[0]!;
          let curPtr = ptr;
          let curRaw = rawOffset;
          let curPad = pad;
          let curLen = len;
          let curType = typeId;
          let curAncIdx = ancPtr.length;
          let startSegIdx = 0;

          if (segs.length > 1 && !seg0.isParent && !seg0.isSelf && cachedFirstSegPart === seg0.part) {
            if (!cachedFirstSegHit) return false;
            curPtr = firstSegNode[0]!;
            curRaw = firstSegNode[1]!;
            curPad = firstSegNode[2]!;
            curLen = firstSegNode[3]!;
            curType = firstSegNode[4]!;
            startSegIdx = 1;
            if (curPtr === 0) return false;
          }

          for (let sIdx = startSegIdx; sIdx < segs.length; sIdx++) {
            const seg = segs[sIdx]!;
            if (seg.isParent) {
              if (curAncIdx <= 0) return false;
              curAncIdx--;
              curPtr = ancPtr[curAncIdx]!;
              curRaw = ancRawOff[curAncIdx]!;
              curPad = ancPad[curAncIdx]!;
              curLen = ancLen[curAncIdx]!;
              curType = ancTypeId[curAncIdx]!;
              continue;
            }
            if (seg.isSelf) continue;
            const sfid = segFids ? segFids[sIdx]! : -1;
            const resolvedSeg = resolveSingleSegmentFromNodeInMem32(
              mem32,
              maxBytePtr,
              cachedTable,
              getFieldIdForChild,
              getChildByFieldId,
              scratch,
              curPtr,
              curRaw,
              curPad,
              curType,
              seg,
              sfid,
              curPtr === ptr,
              dcCount,
              dotNodeBuf,
            );
            if (mem32.byteLength === 0) {
              mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
              maxBytePtr = mem32.length * 4;
            }
            if (sIdx === 0 && segs.length > 1 && !seg0.isParent && !seg0.isSelf) {
              cachedFirstSegPart = seg.part;
              cachedFirstSegHit = resolvedSeg;
              if (resolvedSeg) {
                firstSegNode[0] = dotNodeBuf[0]!;
                firstSegNode[1] = dotNodeBuf[1]!;
                firstSegNode[2] = dotNodeBuf[2]!;
                firstSegNode[3] = dotNodeBuf[3]!;
                firstSegNode[4] = dotNodeBuf[4]!;
              }
            }
            if (!resolvedSeg) return false;
            curPtr = dotNodeBuf[0]!;
            curRaw = dotNodeBuf[1]!;
            curPad = dotNodeBuf[2]!;
            curLen = dotNodeBuf[3]!;
            curType = dotNodeBuf[4]!;
            if (sIdx + 1 < segs.length && curPtr === 0) return false;
          }
          dotNodeBuf[0] = curPtr;
          dotNodeBuf[1] = curRaw;
          dotNodeBuf[2] = curPad;
          dotNodeBuf[3] = curLen;
          dotNodeBuf[4] = curType;
          return true;
        };

        if (info.namePathKind === 1) {
          const rawText = sliceTrimmed(sourceCode!, nodeStart, nodeEnd);
          name = rawText || pubName;
          const range = { startOffset: nodeStart, endOffset: nodeEnd };
          fieldRanges = { name: range, $self: range };
        } else if (info.namePathKind === 3 && info.nameDotSegments) {
          if (resolveDotChain(info.nameDotSegments, nameDotFieldIdsByTypeId[typeId])) {
            const nr = dotNodeBuf[1]! + dotNodeBuf[2]!;
            const nStart = encDiv === 1 ? nr : Math.floor(nr / encDiv);
            const nEnd = encDiv === 1 ? nr + dotNodeBuf[3]! : Math.floor((nr + dotNodeBuf[3]!) / encDiv);
            const rawText = sliceTrimmed(sourceCode!, nStart, nEnd);
            name = rawText || pubName;
            const range = { startOffset: nStart, endOffset: nEnd };
            fieldRanges = { name: range, [info.namePath]: range };
          }
        } else if (info.namePathKind === 2) {
          const nameFieldId = nameFieldIdByTypeId[typeId]!;
          let nStart = -1;
          let nEnd = -1;
          let matchedDirect = false;

          if (nameFieldId >= 0) {
            const hitIdx = resolveChildIdxForFieldIdInMem32(
              mem32,
              getChildByFieldId,
              scratch,
              dcCount,
              ptr,
              nameFieldId,
            );
            if (hitIdx >= 0) {
              const r = dcRawOff[hitIdx]! + dcPad[hitIdx]!;
              nStart = encDiv === 1 ? r : Math.floor(r / encDiv);
              nEnd = encDiv === 1 ? r + dcLen[hitIdx]! : Math.floor((r + dcLen[hitIdx]!) / encDiv);
              matchedDirect = true;
            }
          } else {
            for (let j = 0; j < dcCount; j++) {
              const kt = pubNameByTypeId[dcTypeId[j]!]!;
              if (kt === info.namePath || kt === info.nameSnake || kt === info.nameCamel) {
                const r = dcRawOff[j]! + dcPad[j]!;
                nStart = encDiv === 1 ? r : Math.floor(r / encDiv);
                nEnd = encDiv === 1 ? r + dcLen[j]! : Math.floor((r + dcLen[j]!) / encDiv);
                matchedDirect = true;
                break;
              }
            }
          }

          if (!matchedDirect) {
            for (let j = 0; j < dcCount; j++) {
              const kt = pubNameByTypeId[dcTypeId[j]!]!;
              if (kt === info.namePascal || kt === info.namePath) {
                const r = dcRawOff[j]! + dcPad[j]!;
                nStart = encDiv === 1 ? r : Math.floor(r / encDiv);
                nEnd = encDiv === 1 ? r + dcLen[j]! : Math.floor((r + dcLen[j]!) / encDiv);
                matchedDirect = true;
                break;
              }
            }
          }

          if (!matchedDirect && info.namePath === "name") {
            for (let j = 0; j < dcCount; j++) {
              if (isIdentByTypeId[dcTypeId[j]!] === 1) {
                const r = dcRawOff[j]! + dcPad[j]!;
                nStart = encDiv === 1 ? r : Math.floor(r / encDiv);
                nEnd = encDiv === 1 ? r + dcLen[j]! : Math.floor((r + dcLen[j]!) / encDiv);
                matchedDirect = true;
                break;
              }
            }
          }

          if (!matchedDirect && dcCount > 0) {
            const descStatus = findDescendantFieldInMem32(
              mem32,
              maxBytePtr,
              cachedTable,
              getFieldIdForChild,
              getChildByFieldId,
              scratch,
              dcCount,
              nameFieldId,
              info.namePath,
              info.nameSnake,
              info.nameCamel,
              spanBuf,
            );
            if (descStatus === 1) {
              const r = spanBuf[0]! + spanBuf[1]!;
              nStart = encDiv === 1 ? r : Math.floor(r / encDiv);
              nEnd = encDiv === 1 ? r + spanBuf[2]! : Math.floor((r + spanBuf[2]!) / encDiv);
              matchedDirect = true;
            }
          }

          if (matchedDirect) {
            const rawText = sliceTrimmed(sourceCode!, nStart, nEnd);
            name = rawText || pubName;
            const range = { startOffset: nStart, endOffset: nEnd };
            fieldRanges = { name: range, [info.namePath]: range };
          }
        }

        // 2. Resolve `metadataFieldPaths`
        const mCount = info.metaFields.length;
        const metadata: Record<string, unknown> = {};
        if (mCount > 0) {
          const metaFieldIds = metaFieldIdsByTypeId[typeId];
          const metaHeaderMatch = metaHeaderMatchByTypeId[typeId];
          const metaDotIds = metaDotFieldIdsByTypeId[typeId];
          const { metaStart, metaEnd, metaKw } = scratch;
          let unresolvedHeaderCount = 0;
          let hasSimpleFields = false;

          for (let i = 0; i < mCount; i++) {
            const f = info.metaFields[i]!;
            if (f.isSelf) {
              metadata[f.key] = sliceTrimmed(sourceCode!, nodeStart, nodeEnd);
              if (f.isRangeKey && nodeEnd >= nodeStart) {
                if (!fieldRanges) fieldRanges = {};
                const range = { startOffset: nodeStart, endOffset: nodeEnd };
                fieldRanges[f.key] = range;
                if (f.fieldPath !== f.key) fieldRanges[f.fieldPath] = range;
              }
              continue;
            }
            if (!f.isSimple && f.dotSegments) {
              const segFids = metaDotIds?.[i];
              if (resolveDotChain(f.dotSegments, segFids)) {
                const curRaw = dotNodeBuf[1]!;
                const curPad = dotNodeBuf[2]!;
                const curLen = dotNodeBuf[3]!;
                const fStart = encDiv === 1 ? curRaw + curPad : Math.floor((curRaw + curPad) / encDiv);
                const fEnd = encDiv === 1 ? curRaw + curPad + curLen : Math.floor((curRaw + curPad + curLen) / encDiv);
                metadata[f.key] = sliceTrimmed(sourceCode!, fStart, fEnd);
                if (f.isRangeKey && fEnd >= fStart) {
                  if (!fieldRanges) fieldRanges = {};
                  const range = { startOffset: fStart, endOffset: fEnd };
                  fieldRanges[f.key] = range;
                  if (f.fieldPath !== f.key) fieldRanges[f.fieldPath] = range;
                }
              } else {
                let kwHit: string | null = null;
                for (let j = 0; j < dcCount; j++) {
                  const t = pubNameByTypeId[dcTypeId[j]!]!;
                  if (f.kwList) {
                    if (f.kwList.includes(t)) {
                      kwHit = t;
                      break;
                    }
                  } else if (f.kwSingle && t === f.kwSingle) {
                    kwHit = t;
                    break;
                  }
                }
                metadata[f.key] = kwHit;
              }
              continue;
            }

            hasSimpleFields = true;
            const fid = metaFieldIds ? metaFieldIds[i]! : -1;
            let hitIdx = -1;

            if (fid >= 0) {
              for (let j = 0; j < dcCount; j++) {
                if (dcFieldId[j] === fid) {
                  hitIdx = j;
                  break;
                }
              }
            } else {
              for (let j = 0; j < dcCount; j++) {
                const kt = pubNameByTypeId[dcTypeId[j]!]!;
                if (kt === f.part || kt === f.snake || kt === f.camel || kt === f.pascal) {
                  hitIdx = j;
                  break;
                }
              }
            }

            if (hitIdx < 0) {
              for (let j = 0; j < dcCount; j++) {
                const kt = pubNameByTypeId[dcTypeId[j]!]!;
                if (kt === f.pascal || kt === f.part) {
                  hitIdx = j;
                  break;
                }
              }
            }

            if (hitIdx < 0 && f.part === "name") {
              for (let j = 0; j < dcCount; j++) {
                if (isIdentByTypeId[dcTypeId[j]!] === 1) {
                  hitIdx = j;
                  break;
                }
              }
            }

            if (hitIdx >= 0) {
              const r = dcRawOff[hitIdx]! + dcPad[hitIdx]!;
              metaStart[i] = encDiv === 1 ? r : Math.floor(r / encDiv);
              metaEnd[i] = encDiv === 1 ? r + dcLen[hitIdx]! : Math.floor((r + dcLen[hitIdx]!) / encDiv);
              metaKw[i] = null;
            } else {
              metaStart[i] = -1;
              if (!metaHeaderMatch || metaHeaderMatch[i] === 1) {
                unresolvedHeaderCount++;
              }
              let kwHit: string | null = null;
              for (let j = 0; j < dcCount; j++) {
                const t = pubNameByTypeId[dcTypeId[j]!]!;
                if (f.kwList) {
                  if (f.kwList.includes(t)) {
                    kwHit = t;
                    break;
                  }
                } else if (f.kwSingle && t === f.kwSingle) {
                  kwHit = t;
                  break;
                }
              }
              metaKw[i] = kwHit;
            }
          }

          if (unresolvedHeaderCount > 0 && dcCount > 0) {
            const { dfsPtr, dfsOff, dfsPad, hdPtr, hdRawOff, hdPad, hdLen, hdTypeId, hdFieldId } = scratch;
            dfsPtr.length = 0;
            dfsOff.length = 0;
            dfsPad.length = 0;

            let stopIdx = dcCount;
            for (let j = 0; j < dcCount; j++) {
              if (isStopBodyByTypeId[dcTypeId[j]!] === 1) {
                stopIdx = j;
                break;
              }
            }
            for (let j = stopIdx - 1; j >= 0; j--) {
              if (isPrunedBodyByTypeId[dcTypeId[j]!] === 1) continue;
              const cPtr = dcPtr[j]!;
              if (((mem32[cPtr >>> 2] ?? 0) & AST_FLAG_IS_LEAF_WORD0) !== 0) continue;
              if ((mem32[(cPtr + 12) >>> 2] ?? 0) === 0) continue;
              dfsPtr.push(cPtr);
              dfsOff.push(dcRawOff[j]!);
              dfsPad.push(dcPad[j]!);
            }

            while (dfsPtr.length > 0 && unresolvedHeaderCount > 0) {
              const dPtr = dfsPtr.pop()!;
              const dRawOff = dfsOff.pop()!;
              const dPad = dfsPad.pop()!;
              const dTypeId = (mem32[dPtr >>> 2] ?? 0) & 0xffff;
              const hCount = collectDirectChildrenInMem32(
                mem32,
                maxBytePtr,
                cachedTable,
                getFieldIdForChild,
                scratch,
                dPtr,
                dRawOff + dPad,
                dTypeId,
                true,
              );
              if (hCount === 0) continue;

              for (let i = 0; i < mCount; i++) {
                const f = info.metaFields[i]!;
                if (!f.isSimple || metaStart[i] !== -1) continue;
                if (metaHeaderMatch && metaHeaderMatch[i] !== 1) continue;
                const fid = metaFieldIds ? metaFieldIds[i]! : -1;
                let hitIdx = -1;

                if (fid >= 0) {
                  for (let k = 0; k < hCount; k++) {
                    if (hdFieldId[k] === fid) {
                      hitIdx = k;
                      break;
                    }
                  }
                } else {
                  for (let k = 0; k < hCount; k++) {
                    const kt = pubNameByTypeId[hdTypeId[k]!]!;
                    if (kt === f.part || kt === f.snake || kt === f.camel) {
                      hitIdx = k;
                      break;
                    }
                  }
                }

                if (hitIdx < 0 && f.part === "name") {
                  for (let k = 0; k < hCount; k++) {
                    if (isIdentByTypeId[hdTypeId[k]!] === 1) {
                      hitIdx = k;
                      break;
                    }
                  }
                }

                if (hitIdx >= 0) {
                  const r = hdRawOff[hitIdx]! + hdPad[hitIdx]!;
                  metaStart[i] = encDiv === 1 ? r : Math.floor(r / encDiv);
                  metaEnd[i] = encDiv === 1 ? r + hdLen[hitIdx]! : Math.floor((r + hdLen[hitIdx]!) / encDiv);
                  unresolvedHeaderCount--;
                  if (unresolvedHeaderCount <= 0) break;
                }
              }

              if (unresolvedHeaderCount > 0) {
                let hStop = hCount;
                for (let k = 0; k < hCount; k++) {
                  if (isStopBodyByTypeId[hdTypeId[k]!] === 1) {
                    hStop = k;
                    break;
                  }
                }
                for (let k = hStop - 1; k >= 0; k--) {
                  if (isPrunedBodyByTypeId[hdTypeId[k]!] === 1) continue;
                  const kPtr = hdPtr[k]!;
                  if (((mem32[kPtr >>> 2] ?? 0) & AST_FLAG_IS_LEAF_WORD0) !== 0) continue;
                  if ((mem32[(kPtr + 12) >>> 2] ?? 0) === 0) continue;
                  dfsPtr.push(kPtr);
                  dfsOff.push(hdRawOff[k]!);
                  dfsPad.push(hdPad[k]!);
                }
              }
            }
          }

          if (hasSimpleFields) {
            for (let i = 0; i < mCount; i++) {
              const f = info.metaFields[i]!;
              if (!f.isSimple) continue;
              const s = metaStart[i]!;
              if (s !== -1) {
                const e = metaEnd[i]!;
                metadata[f.key] = sliceTrimmed(sourceCode!, s, e);
                if (f.isRangeKey && e >= s) {
                  if (!fieldRanges) fieldRanges = {};
                  const range = { startOffset: s, endOffset: e };
                  fieldRanges[f.key] = range;
                  if (f.fieldPath !== f.key) fieldRanges[f.fieldPath] = range;
                }
              } else {
                metadata[f.key] = metaKw[i] ?? null;
              }
            }
          }
        }

        // 3. Resolve `exportPaths` (only `""` / `"$self"` here)
        let exportsList: string[] = [];
        if (hook.exportPaths && hook.exportPaths.length > 0) {
          const selfTxt = sliceTrimmed(sourceCode!, nodeStart, nodeEnd);
          if (selfTxt) {
            exportsList = hook.exportPaths.length === 1 ? [selfTxt] : hook.exportPaths.map(() => selfTxt);
          }
        }

        // 4. Resolve `inheritPaths` (simple fields or `$self` / `""`)
        const inheritsList: string[] = [];
        if (info.inheritParts.length > 0) {
          const inheritFieldIds = inheritFieldIdsByTypeId[typeId];
          for (let k = 0; k < info.inheritParts.length; k++) {
            const ip = info.inheritParts[k]!;
            if (ip.isSelf) {
              const selfTxt = sliceTrimmed(sourceCode!, nodeStart, nodeEnd);
              if (selfTxt) inheritsList.push(selfTxt);
              continue;
            }
            const ihFid = inheritFieldIds ? inheritFieldIds[k]! : -1;
            let ihStart = -1;
            let ihEnd = -1;
            let matched = false;
            if (ihFid >= 0) {
              const hitIdx = resolveChildIdxForFieldIdInMem32(mem32, getChildByFieldId, scratch, dcCount, ptr, ihFid);
              if (hitIdx >= 0) {
                const r = dcRawOff[hitIdx]! + dcPad[hitIdx]!;
                ihStart = encDiv === 1 ? r : Math.floor(r / encDiv);
                ihEnd = encDiv === 1 ? r + dcLen[hitIdx]! : Math.floor((r + dcLen[hitIdx]!) / encDiv);
                matched = true;
              }
            } else {
              for (let j = 0; j < dcCount; j++) {
                const kt = pubNameByTypeId[dcTypeId[j]!]!;
                if (kt === ip.path || kt === ip.snake || kt === ip.camel) {
                  const r = dcRawOff[j]! + dcPad[j]!;
                  ihStart = encDiv === 1 ? r : Math.floor(r / encDiv);
                  ihEnd = encDiv === 1 ? r + dcLen[j]! : Math.floor((r + dcLen[j]!) / encDiv);
                  matched = true;
                  break;
                }
              }
            }
            if (!matched) {
              for (let j = 0; j < dcCount; j++) {
                const kt = pubNameByTypeId[dcTypeId[j]!]!;
                if (kt === ip.pascal || kt === ip.path) {
                  const r = dcRawOff[j]! + dcPad[j]!;
                  ihStart = encDiv === 1 ? r : Math.floor(r / encDiv);
                  ihEnd = encDiv === 1 ? r + dcLen[j]! : Math.floor((r + dcLen[j]!) / encDiv);
                  matched = true;
                  break;
                }
              }
            }
            if (!matched && dcCount > 0) {
              const descStatus = findDescendantFieldInMem32(
                mem32,
                maxBytePtr,
                cachedTable,
                getFieldIdForChild,
                getChildByFieldId,
                scratch,
                dcCount,
                ihFid,
                ip.path,
                ip.snake,
                ip.camel,
                spanBuf,
              );
              if (descStatus === 1) {
                const r = spanBuf[0]! + spanBuf[1]!;
                ihStart = encDiv === 1 ? r : Math.floor(r / encDiv);
                ihEnd = encDiv === 1 ? r + spanBuf[2]! : Math.floor((r + spanBuf[2]!) / encDiv);
                matched = true;
              }
            }
            if (matched) {
              const txt = sliceTrimmed(sourceCode!, ihStart, ihEnd);
              if (txt) inheritsList.push(txt);
            }
          }
        }

        return emitHookedSymbol(
          hook,
          name,
          parentId,
          nodeStart,
          nodeEnd,
          nodeMerkleLow,
          nodeMerkleHigh,
          fieldRanges,
          exportsList,
          inheritsList,
          metadata,
        );
      };

      const rootPtr = wasmRoot.ptr;
      const rootRawOffset = typeof wasmRoot._startOffset === "number" ? wasmRoot._startOffset : 0;

      const rootTypeFlags = mem32[rootPtr >>> 2] ?? 0;
      const rootIsLeaf = (rootTypeFlags & AST_FLAG_IS_LEAF_WORD0) !== 0;
      const rootTypeId = rootTypeFlags & 0xffff;
      const rootW1 = mem32[(rootPtr + 4) >>> 2] ?? 0;
      const rootPad = rootIsLeaf ? (rootW1 >>> 12) & 0xfff : (mem32[(rootPtr + 8) >>> 2] ?? 0);
      const rootHook = hookByTypeId[rootTypeId];
      const synthFn = this.wsHooks.synthesizeSymbols;
      let synthMode: Uint8Array | undefined;
      let synthProbeNode: WorkspaceCstNode | undefined;
      let synthProbeAccessed = false;
      if (synthFn) {
        const keyObj = synthFn as unknown as object;
        synthMode = cachedTable.synthModeByFn.get(keyObj);
        if (!synthMode) {
          synthMode = new Uint8Array(pubNameByTypeId.length);
          cachedTable.synthModeByFn.set(keyObj, synthMode);
        }
        const markProbe = () => {
          synthProbeAccessed = true;
        };
        synthProbeNode = {
          type: "",
          get children() {
            markProbe();
            return [];
          },
          get namedChildren() {
            markProbe();
            return [];
          },
          get text() {
            markProbe();
            return "";
          },
          get startOffset() {
            markProbe();
            return 0;
          },
          get endOffset() {
            markProbe();
            return 0;
          },
          get startIndex() {
            markProbe();
            return 0;
          },
          get endIndex() {
            markProbe();
            return 0;
          },
          get parent() {
            markProbe();
            return null;
          },
          childForFieldName() {
            markProbe();
            return null;
          },
          descendantForIndex() {
            markProbe();
            return null;
          },
        };
      }

      let rootParentId = initialParentId;
      try {
        if (synthFn) {
          const rootExtras = synthFn(rootNode, initialParentId !== null);
          if (rootExtras) {
            for (const spec of rootExtras) emitSynthetic(spec, initialParentId, undefined);
          }
        }
        if (rootHook !== undefined) {
          rootParentId = indexHookedNode(rootNode, rootHook, initialParentId);
          mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
          maxBytePtr = mem32.length * 4;
        }
        const rootFirstChild = skipByTypeId[rootTypeId] === 1 || rootIsLeaf ? 0 : (mem32[(rootPtr + 12) >>> 2] ?? 0);

        if (rootFirstChild !== 0) {
          if (typeof wasmExports?.wasm_symscan_alloc_config === "function") {
            const lenNames = Array.isArray(syntaxNames) ? syntaxNames.length : 0;
            const cfgEntry = this.symScanConfiguredByExports.get(wasmExports);
            if (!cfgEntry || cfgEntry.tableRef !== cachedTable || cfgEntry.typeCount !== lenNames) {
              const cfgPtr = wasmExports.wasm_symscan_alloc_config(lenNames);
              mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
              maxBytePtr = mem32.length * 4;
              if (cfgPtr !== 0 && lenNames > 0) {
                const memU8 = new Uint8Array(mem32.buffer);
                const memI32 = new Int32Array(mem32.buffer);
                const hookOff = cfgPtr;
                const skipOff = cfgPtr + lenNames;
                const invisOff = cfgPtr + lenNames * 2;
                const nfWordOff = (cfgPtr + ((lenNames * 3 + 3) & ~3)) >>> 2;
                for (let t = 0; t < lenNames; t++) {
                  memU8[hookOff + t] = hookByTypeId[t] !== undefined ? 1 : 0;
                  memU8[skipOff + t] = skipByTypeId[t]!;
                  memU8[invisOff + t] = (invisibleByTypeId[t]! & 1) | ((isQuoteTokenByTypeId[t]! & 1) << 1);
                  const cInfo = compiledByTypeId[t];
                  memI32[nfWordOff + t] =
                    cInfo?.canExtractLinearFast && cInfo.namePathKind === 2 ? nameFieldIdByTypeId[t]! : -1;
                }
                this.symScanConfiguredByExports.set(wasmExports, { tableRef: cachedTable, typeCount: lenNames });
              }
            }
            if (
              typeof wasmExports.wasm_symscan_collect_direct_children === "function" &&
              typeof wasmExports.wasm_symscan_get_dc_buf_ptr === "function"
            ) {
              scratch.wasmCollectDc = wasmExports.wasm_symscan_collect_direct_children;
              scratch.wasmGetDcBuf = wasmExports.wasm_symscan_get_dc_buf_ptr;
              scratch.wasmTree = wasmTree;
            }
          }
          if (
            !this.hasParentFieldPaths &&
            !synthFn &&
            typeof wasmExports?.wasm_symscan_walk === "function" &&
            typeof wasmExports?.wasm_symscan_alloc_config === "function" &&
            typeof wasmExports?.wasm_symscan_get_buf_ptr === "function"
          ) {
            const recCount = wasmExports.wasm_symscan_walk(rootFirstChild, rootRawOffset + rootPad, 1);
            mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
            maxBytePtr = mem32.length * 4;
            if (recCount > 0) {
              let bufWord = wasmExports.wasm_symscan_get_buf_ptr() >>> 2;
              const recSymbolIds = new Array<SymbolId | null>(recCount);
              for (let r = 0; r < recCount; r++) {
                if (mem32.byteLength === 0) {
                  mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
                  maxBytePtr = mem32.length * 4;
                  bufWord = wasmExports.wasm_symscan_get_buf_ptr() >>> 2;
                }
                const base = bufWord + r * 12;
                const ptr = mem32[base]!;
                const rawOffset = mem32[base + 1]!;
                const pad = mem32[base + 2]!;
                const len = mem32[base + 3]!;
                const flagsWord = mem32[base + 4]!;
                const typeId = flagsWord & 0xffff;
                const isLeaf = (flagsWord & 0x10000) !== 0;
                const nameFound = (flagsWord & 0x20000) !== 0;
                const parentRecIdx = mem32[base + 5]! | 0;
                const mLow = mem32[base + 6]! >>> 0;
                const mHigh = mem32[base + 7]! >>> 0;
                const nRaw = mem32[base + 8]!;
                const nPad = mem32[base + 9]!;
                const nLen = mem32[base + 10]!;
                const parentId = parentRecIdx < 0 ? rootParentId : recSymbolIds[parentRecIdx]!;
                const hook = hookByTypeId[typeId]!;
                const fastId = extractLinearSymbol(
                  ptr,
                  rawOffset,
                  pad,
                  len,
                  isLeaf,
                  typeId,
                  hook,
                  parentId,
                  true,
                  mLow,
                  mHigh,
                  nameFound,
                  nRaw,
                  nPad,
                  nLen,
                );
                if (fastId !== null) {
                  recSymbolIds[r] = fastId;
                } else {
                  const symNode = new NodeCtor(wasmTree, ptr, rawOffset, null, pad, len, typeId, -1);
                  recSymbolIds[r] = indexHookedNode(symNode, hook, parentId);
                  mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
                  maxBytePtr = mem32.length * 4;
                }
              }
            }
          } else {
            const stackPtr: number[] = [];
            const stackOffset: number[] = [];
            const stackParent: (SymbolId | null)[] = [];
            const stackAncDepth = scratch.stackAncDepth;
            stackAncDepth.length = 0;
            ancPtr.length = 0;
            ancRawOff.length = 0;
            ancPad.length = 0;
            ancLen.length = 0;
            ancTypeId.length = 0;
            const rootIsInvisible = invisibleByTypeId[rootTypeId] === 1 || ((rootTypeFlags >>> 16) & 4) !== 0;
            if (!rootIsInvisible) {
              const rootLen = rootIsLeaf ? rootW1 & 0xfff : rootW1;
              ancPtr.push(rootPtr);
              ancRawOff.push(rootRawOffset);
              ancPad.push(rootPad);
              ancLen.push(rootLen);
              ancTypeId.push(rootTypeId);
            }
            let ptr = rootFirstChild;
            let rawOffset = rootRawOffset + rootPad;
            let parentId: SymbolId | null = rootParentId;

            while (true) {
              if (ptr !== 0) {
                const typeFlags = mem32[ptr >>> 2] ?? 0;
                const isLeaf = (typeFlags & AST_FLAG_IS_LEAF_WORD0) !== 0;
                const typeId = typeFlags & 0xffff;
                const w1 = mem32[(ptr + 4) >>> 2] ?? 0;
                const len = isLeaf ? w1 & 0xfff : w1;
                const pad = isLeaf ? (w1 >>> 12) & 0xfff : (mem32[(ptr + 8) >>> 2] ?? 0);
                const nextSibling = isLeaf ? (mem32[(ptr + 8) >>> 2] ?? 0) : (mem32[(ptr + 16) >>> 2] ?? 0);
                const firstChild = isLeaf || skipByTypeId[typeId] === 1 ? 0 : (mem32[(ptr + 12) >>> 2] ?? 0);
                const isInvisible = invisibleByTypeId[typeId] === 1 || ((typeFlags >>> 16) & 4) !== 0;

                let nextParentId = parentId;
                if (!isInvisible) {
                  if (synthFn && synthMode && synthProbeNode) {
                    let mode = synthMode[typeId]!;
                    if (mode === 0) {
                      (synthProbeNode as { type: string }).type = pubNameByTypeId[typeId]!;
                      synthProbeAccessed = false;
                      const r1 = synthFn(synthProbeNode, true);
                      const hit1 = synthProbeAccessed || r1 !== undefined;
                      synthProbeAccessed = false;
                      const r2 = synthFn(synthProbeNode, false);
                      const hit2 = synthProbeAccessed || r2 !== undefined;
                      mode = hit1 || hit2 ? 2 : 1;
                      synthMode[typeId] = mode;
                    }
                    if (mode === 2) {
                      const symNode = new NodeCtor(wasmTree, ptr, rawOffset, null, pad, len, typeId, -1);
                      const extras = synthFn(symNode, parentId !== null);
                      if (extras) {
                        for (const spec of extras) emitSynthetic(spec, parentId, undefined);
                      }
                      mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
                      maxBytePtr = mem32.length * 4;
                    }
                  }
                  const hook = hookByTypeId[typeId];
                  if (hook !== undefined) {
                    const fastId = extractLinearSymbol(ptr, rawOffset, pad, len, isLeaf, typeId, hook, parentId);
                    if (mem32.byteLength === 0) {
                      mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
                      maxBytePtr = mem32.length * 4;
                    }
                    if (fastId !== null) {
                      nextParentId = fastId;
                    } else {
                      const symNode = new NodeCtor(wasmTree, ptr, rawOffset, null, pad, len, typeId, -1);
                      nextParentId = indexHookedNode(symNode, hook, parentId);
                      mem32 = (wasmTree.mem32 as Uint32Array | undefined) ?? mem32;
                      maxBytePtr = mem32.length * 4;
                    }
                  }
                }

                if (firstChild !== 0) {
                  const baseAncDepth = ancPtr.length;
                  if (nextSibling !== 0) {
                    stackPtr.push(nextSibling);
                    stackOffset.push(rawOffset + pad + len);
                    stackParent.push(parentId);
                    stackAncDepth.push(baseAncDepth);
                  }
                  if (!isInvisible) {
                    ancPtr.push(ptr);
                    ancRawOff.push(rawOffset);
                    ancPad.push(pad);
                    ancLen.push(len);
                    ancTypeId.push(typeId);
                  }
                  ptr = firstChild;
                  rawOffset = rawOffset + pad;
                  parentId = nextParentId;
                  continue;
                }

                rawOffset = rawOffset + pad + len;
                ptr = nextSibling;
              } else {
                if (stackPtr.length === 0) break;
                ptr = stackPtr.pop()!;
                rawOffset = stackOffset.pop()!;
                parentId = stackParent.pop()!;
                const restoreDepth = stackAncDepth.pop()!;
                if (ancPtr.length !== restoreDepth) {
                  ancPtr.length = restoreDepth;
                  ancRawOff.length = restoreDepth;
                  ancPad.length = restoreDepth;
                  ancLen.length = restoreDepth;
                  ancTypeId.length = restoreDepth;
                }
              }
            }
          }
        }
      } finally {
        scratch.wasmCollectDc = undefined;
        scratch.wasmGetDcBuf = undefined;
        scratch.wasmTree = undefined;
        if (ownsSharedScratch) this.linearScratchBusy = false;
      }
    } else {
      walk(rootNode, initialParentId);
    }

    // Step 7: Finalize symbol cleanup, record the file's symbol list, and bump structural revisions
    // only if the ordered signature sequence (`name:kind:ruleName`) of declared symbols changed.
    cleanupDeletedSymbols();

    this.fileSymbols.set(uri, newIds);
    this._version++;

    const isFirstIndex = !existingIds || existingIds.length === 0;
    let structurallyEqual = false;
    if (!isFirstIndex && prevSignatures.length === newIds.length) {
      structurallyEqual = true;
      for (let i = 0; i < newIds.length; i++) {
        const entry = this.unifiedIndex.symbols.get(newIds[i]!);
        const sig = entry ? `${entry.name}:${entry.kind}:${entry.ruleName}` : "";
        if (!entry || sig !== prevSignatures[i]) {
          structurallyEqual = false;
          break;
        }
      }
    }

    if (!structurallyEqual) {
      this._structuralRevision++;
      this.bumpFileStructuralRevision(uri);
    }
  }

  /** Ensures `uri` is indexed and returns the partial unified `SymbolIndex`. */
  getFileIndex(uri: string): SymbolIndex {
    this.ensureIndexed(uri);
    return this.getIndex({ eager: false });
  }

  /**
   * Hydrates pre-serialized `SymbolIndex` bundle data (`symbols`, `byName`, `childrenOf`)
   * for `uri` into `unifiedIndex`, remapping symbol IDs to avoid collisions with existing entries.
   */
  hydrate(
    uri: string,
    indexData: HydratableSymbolIndex | SymbolIndex | null | undefined,
    parentFQN?: string,
    mapResourceId?: (path: string) => string,
  ): void {
    if (!indexData) {
      this._version++;
      this._structuralRevision++;
      return;
    }

    const fileId = this.getFileId(uri);
    if (parentFQN && this.instance && typeof this.instance.registerFileParentFQN === "function") {
      this.instance.registerFileParentFQN(fileId, parentFQN);
    }

    // 1. Build ID remapping table to prevent collisions between bundles and existing symbols
    const symbolsSource: [string | number, Partial<SymbolEntry>][] =
      indexData.symbols instanceof Map
        ? Array.from(indexData.symbols.entries())
        : Object.entries(indexData.symbols || {});

    const isCorruptedSymbolEntry = (rawEntry: Partial<SymbolEntry> | null | undefined): boolean => {
      if (!rawEntry || typeof rawEntry.name !== "string") return true;
      const n = rawEntry.name;
      if (/[\r\n]/.test(n) || n.startsWith("/") || /^\s/.test(n)) return true;
      return (
        this.wsHooks.isCorruptedStub?.({
          name: n,
          ...(rawEntry.kind !== undefined ? { kind: rawEntry.kind } : {}),
        }) ?? false
      );
    };

    const idMap = new Map<number, number>();
    const skippedOldIds = new Set<number>();
    for (const [rawId, rawEntry] of symbolsSource) {
      const oldId = typeof rawId === "string" && !isNaN(Number(rawId)) ? Number(rawId) : Number(rawId);
      if (isCorruptedSymbolEntry(rawEntry)) {
        skippedOldIds.add(oldId);
        continue;
      }
      const newId = this.nextSymbolId++;
      idMap.set(oldId, newId);
    }

    // 2. Merge symbols
    for (const [rawId, rawEntry] of symbolsSource) {
      const oldId = typeof rawId === "string" && !isNaN(Number(rawId)) ? Number(rawId) : Number(rawId);
      if (skippedOldIds.has(oldId)) continue;
      const newId = idMap.get(oldId) ?? oldId;
      const entry: SymbolEntry = { ...(rawEntry as SymbolEntry) };
      const startOff = entry.startOffset ?? 0;
      const endOff = entry.endOffset ?? 0;
      entry.startOffset = startOff;
      entry.endOffset = endOff;
      if (entry.fieldRanges) {
        const mappedRanges: Record<string, { startOffset: number; endOffset: number }> = {};
        for (const [k, v] of Object.entries(entry.fieldRanges)) {
          if (v) {
            const fStart = v.startOffset ?? 0;
            const fEnd = v.endOffset ?? 0;
            mappedRanges[k] = {
              startOffset: fStart,
              endOffset: fEnd,
            };
          }
        }
        entry.fieldRanges = mappedRanges;
      }
      entry.id = newId as SymbolId;

      if (entry.parentId !== null && entry.parentId !== undefined) {
        const oldParent = Number(entry.parentId);
        if (skippedOldIds.has(oldParent)) continue;
        entry.parentId = (idMap.get(oldParent) ?? oldParent) as SymbolId;
      }

      if (mapResourceId && entry.resourceId) {
        entry.resourceId = mapResourceId(entry.resourceId);
      }
      this.unifiedIndex.symbols.set(newId as SymbolId, entry);

      // Associate with file URI for tracking
      const effectiveUri = entry.resourceId || uri;
      let list = this.fileSymbols.get(effectiveUri);
      if (!list) {
        list = [];
        this.fileSymbols.set(effectiveUri, list);
      }
      list.push(newId as SymbolId);

      // Register into WASM linear memory if instance supports it
      if (this.instance && typeof this.instance.registerSymbol === "function") {
        try {
          const sFileId = entry.resourceId ? this.getFileId(entry.resourceId) : fileId;
          const sParentId = entry.parentId === null ? 0 : Number(entry.parentId);
          this.instance.registerSymbol(
            sFileId,
            Number(newId),
            sParentId,
            0,
            0,
            entry.name || "",
            entry.startOffset ?? 0,
            entry.endOffset ?? 0,
            0,
            0,
            parentFQN || "",
          );
        } catch {
          /* ignore WASM registration errors during hydration */
        }
      }
    }

    // 3. Merge byName
    const byNameSource =
      indexData.byName instanceof Map ? indexData.byName.entries() : Object.entries(indexData.byName || {});
    for (const [name, ids] of byNameSource) {
      if (/[\r\n]/.test(name) || name.startsWith("/") || /^\s/.test(name)) continue;
      const idList = Array.isArray(ids) ? (ids as SymbolId[]) : [];
      const mappedIds = idList
        .filter((id) => !skippedOldIds.has(Number(id)))
        .map((id) => (idMap.get(Number(id)) ?? id) as SymbolId);
      if (mappedIds.length === 0) continue;
      const existing = this.unifiedIndex.byName.get(name);
      if (!existing) {
        this.unifiedIndex.byName.set(name, [...mappedIds]);
      } else {
        const idSet = new Set(existing);
        for (const id of mappedIds) idSet.add(id);
        this.unifiedIndex.byName.set(name, Array.from(idSet));
      }
    }

    // 4. Merge childrenOf
    const childrenOfSource =
      indexData.childrenOf instanceof Map ? indexData.childrenOf.entries() : Object.entries(indexData.childrenOf || {});
    for (const [rawParentId, children] of childrenOfSource) {
      const rawParent =
        rawParentId === "null" || rawParentId === null || rawParentId === undefined
          ? null
          : typeof rawParentId === "string" && !isNaN(Number(rawParentId))
            ? Number(rawParentId)
            : Number(rawParentId);
      if (rawParent !== null && skippedOldIds.has(rawParent)) continue;
      const parentId = rawParent === null ? null : ((idMap.get(rawParent) ?? rawParent) as SymbolId);
      const childList = Array.isArray(children) ? (children as SymbolId[]) : [];
      const mappedChildren = childList
        .filter((c) => !skippedOldIds.has(Number(c)))
        .map((c) => (idMap.get(Number(c)) ?? c) as SymbolId);
      if (mappedChildren.length === 0) continue;
      const existing = this.unifiedIndex.childrenOf.get(parentId);
      if (!existing) {
        this.unifiedIndex.childrenOf.set(parentId, [...mappedChildren]);
      } else {
        const childSet = new Set(existing);
        for (const c of mappedChildren) childSet.add(c);
        this.unifiedIndex.childrenOf.set(parentId, Array.from(childSet));
      }
    }

    this._version++;
    this._structuralRevision++;
    this.bumpFileStructuralRevision(uri);
  }

  /**
   * Canonical index accessor returning the workspace `SymbolIndex`.
   * Pass `{ eager: true }` to evaluate all remaining lazy file loaders before returning.
   */
  getIndex(options?: { eager?: boolean | undefined }): SymbolIndex {
    if (options?.eager && this.fileLoaders.size > 0) {
      const uris = Array.from(this.fileLoaders.keys());
      for (const uri of uris) {
        this.ensureIndexed(uri);
      }
    }
    const attached = this.unifiedIndex as SymbolIndex & {
      documents?: Map<string, LanguageWorkspaceDocument> | undefined;
      workspace?: LanguageWorkspaceIndex | undefined;
      workspaceIndex?: LanguageWorkspaceIndex | undefined;
    };
    attached.documents = this.documents;
    attached.workspace = this;
    attached.workspaceIndex = this;
    return this.unifiedIndex;
  }

  /** Asynchronously evaluates remaining lazy loaders and returns the unified `SymbolIndex`. */
  async getIndexAsync(): Promise<SymbolIndex> {
    return this.getIndex({ eager: true });
  }

  /** Returns the workspace skeleton `SymbolIndex`: the already-indexed symbols, without running pending lazy loaders. */
  getSkeletonIndex(): SymbolIndex {
    return this.getIndex({ eager: false });
  }

  /**
   * Registers a declaration symbol in the WASM Tier 1 store.
   */
  registerSymbol(
    uri: string,
    symbolId: number,
    parentSymbolId: number,
    kind: number,
    flags: number,
    name: string,
    startOffset: number,
    endOffset: number,
    merkleLow = 0,
    merkleHigh = 0,
    parentFqn = "",
  ): number {
    const fileId = this.getFileId(uri);
    let stubId = symbolId;
    if (this.instance && typeof this.instance.registerSymbol === "function") {
      stubId = this.instance.registerSymbol(
        fileId,
        symbolId,
        parentSymbolId,
        kind,
        flags,
        name,
        startOffset,
        endOffset,
        merkleLow,
        merkleHigh,
        parentFqn,
      );
    }
    this._version++;
    this._structuralRevision++;
    const fileUri = this.idToUri.get(fileId);
    if (fileUri) this.bumpFileStructuralRevision(fileUri);
    return stubId;
  }

  /**
   * Finds all declaration stubs matching a given name across the workspace.
   */
  findByName(name: string, preferredUri?: string): WasmStubSymbol[] {
    const preferredFileId = preferredUri ? this.uriToId.get(preferredUri) || 0 : 0;
    if (this.instance && typeof this.instance.findStubsByNameSIMD === "function") {
      return this.instance.findStubsByNameSIMD(name, preferredFileId);
    }
    const ids = this.unifiedIndex.byName.get(name) ?? [];
    return ids.map((id) => {
      const sym = this.unifiedIndex.symbols.get(id);
      const start = sym?.startOffset ?? 0;
      const end = sym?.endOffset ?? 0;
      return {
        symbolId: id,
        fileId: sym ? (this.uriToId.get(sym.resourceId ?? "") ?? 0) : 0,
        parentSymbolId: typeof sym?.parentId === "number" ? sym.parentId : 0,
        kind: typeof sym?.kind === "number" ? sym.kind : 0,
        flags: 0,
        nameHash: 0,
        startOffset: start,
        endOffset: end,
      } as WasmStubSymbol;
    });
  }

  /**
   * Returns all child stubs for a parent symbol ID.
   */
  getChildren(parentSymbolId: number): WasmStubSymbol[] {
    if (this.instance && typeof this.instance.getStubChildren === "function") {
      return this.instance.getStubChildren(parentSymbolId);
    }
    const childrenIds = this.unifiedIndex.childrenOf.get(parentSymbolId) ?? [];
    return childrenIds.map((id) => {
      const sym = this.unifiedIndex.symbols.get(id);
      const start = sym?.startOffset ?? 0;
      const end = sym?.endOffset ?? 0;
      return {
        symbolId: id,
        fileId: sym ? (this.uriToId.get(sym.resourceId ?? "") ?? 0) : 0,
        parentSymbolId: typeof sym?.parentId === "number" ? sym.parentId : parentSymbolId,
        kind: typeof sym?.kind === "number" ? sym.kind : 0,
        flags: 0,
        nameHash: 0,
        startOffset: start,
        endOffset: end,
      } as WasmStubSymbol;
    });
  }

  /**
   * Returns all symbols belonging to a specific file.
   */
  getFileSymbols(uriOrFileId: string | number): WasmStubSymbol[] {
    const fileId = typeof uriOrFileId === "number" ? uriOrFileId : this.uriToId.get(uriOrFileId);
    if (!fileId) return [];
    if (this.instance && typeof this.instance.getFileSymbols === "function") {
      return this.instance.getFileSymbols(fileId);
    }
    const uri = this.idToUri.get(fileId);
    const symIds = uri ? (this.fileSymbols.get(uri) ?? []) : [];
    return symIds.map((id) => {
      const sym = this.unifiedIndex.symbols.get(id);
      const start = sym?.startOffset ?? 0;
      const end = sym?.endOffset ?? 0;
      return {
        symbolId: id,
        fileId,
        parentSymbolId: typeof sym?.parentId === "number" ? sym.parentId : 0,
        kind: typeof sym?.kind === "number" ? sym.kind : 0,
        flags: 0,
        nameHash: 0,
        startOffset: start,
        endOffset: end,
      } as WasmStubSymbol;
    });
  }

  /**
   * Clears stubs and indexed symbols for a single file, or all files if uri is omitted.
   */
  clear(uri?: string): void {
    if (uri) {
      const fileId = this.uriToId.get(uri);
      if (fileId) {
        if (this.instance && typeof this.instance.clearFileStubs === "function") {
          this.instance.clearFileStubs(fileId);
        }
        this.uriToId.delete(uri);
        this.idToUri.delete(fileId);
      }
      this.fileDirtyRanges.delete(uri);
      this.fileStructuralRevisions.delete(uri);
      this.removePendingLoader(uri);
      for (const [fqn, mappedUri] of this.fqnToUri.entries()) {
        if (mappedUri === uri) {
          this.fqnToUri.delete(fqn);
        }
      }
      const symIds = this.fileSymbols.get(uri);
      if (symIds) {
        for (const id of symIds) {
          const entry = this.unifiedIndex.symbols.get(id);
          if (entry) {
            const byNameList = this.unifiedIndex.byName.get(entry.name);
            if (byNameList) {
              const filtered = byNameList.filter((x) => x !== id);
              if (filtered.length > 0) this.unifiedIndex.byName.set(entry.name, filtered);
              else this.unifiedIndex.byName.delete(entry.name);
            }
            const pKey = entry.parentId ?? null;
            const pChildren = this.unifiedIndex.childrenOf.get(pKey);
            if (pChildren) {
              const filteredChildren = pChildren.filter((x) => x !== id);
              if (filteredChildren.length > 0) {
                this.unifiedIndex.childrenOf.set(pKey, filteredChildren);
              } else {
                this.unifiedIndex.childrenOf.delete(pKey);
              }
            }
            if (pKey !== 0) {
              const zeroChildren = this.unifiedIndex.childrenOf.get(0);
              if (zeroChildren) {
                const filteredZero = zeroChildren.filter((x) => x !== id);
                if (filteredZero.length > 0) {
                  this.unifiedIndex.childrenOf.set(0, filteredZero);
                } else {
                  this.unifiedIndex.childrenOf.delete(0);
                }
              }
            }
          }
          this.unifiedIndex.childrenOf.delete(id);
          this.unifiedIndex.symbols.delete(id);
        }
        this.fileSymbols.delete(uri);
      }
    } else {
      if (this.instance && typeof this.instance.clearFileStubs === "function") {
        this.instance.clearFileStubs(0);
      }
      this.uriToId.clear();
      this.idToUri.clear();
      this.nextFileId = 1;
      this.fileSymbols.clear();
      this.fileDirtyRanges.clear();
      this.fileStructuralRevisions.clear();
      this.fileLoaders.clear();
      this.pendingByParentFQN.clear();
      this.ensuredFQNs.clear();
      this.ensuredSelfFQNs.clear();
      this.ensuredChildrenFQNs.clear();
      this.fqnToUri.clear();
      this.unifiedIndex.symbols.clear();
      this.unifiedIndex.byName.clear();
      this.unifiedIndex.childrenOf.clear();
    }
    this._version++;
    this._structuralRevision++;
  }

  /**
   * Installs a prebuilt `SymbolIndex` (such as a serialized MSL library index) and synchronizes
   * `nextSymbolId`, `fileSymbols`, and `fqnToUri` so subsequent lazy/incremental indexing never
   * collides with existing symbol IDs or re-parses already-indexed files.
   */
  setUnifiedIndex(index: SymbolIndex): void {
    this.unifiedIndex = index;
    this.fileSymbols.clear();
    this.fqnToUri.clear();
    this.ensuredFQNs.clear();
    this.ensuredSelfFQNs.clear();
    this.ensuredChildrenFQNs.clear();

    let maxId = 0;
    for (const [id, entry] of index.symbols.entries()) {
      if (id > maxId) maxId = id;
      const uri = entry.resourceId;
      if (!uri) continue;
      if (!this.uriToId.has(uri)) {
        const fid = this.nextFileId++;
        this.uriToId.set(uri, fid);
        this.idToUri.set(fid, uri);
      }
      let list = this.fileSymbols.get(uri);
      if (!list) {
        list = [];
        this.fileSymbols.set(uri, list);
      }
      list.push(id);
      this.removePendingLoader(uri);

      if (entry.kind === "Class" || entry.kind === "Package") {
        const parts: string[] = [entry.name];
        let curr = entry.parentId;
        let depth = 0;
        while (curr !== null && curr !== undefined && depth < 32) {
          const p = index.symbols.get(curr);
          if (!p || (p.kind !== "Class" && p.kind !== "Package")) break;
          parts.unshift(p.name);
          curr = p.parentId;
          depth++;
        }
        if (curr === null || curr === undefined) {
          const fqn = parts.join(".");
          if (!this.fqnToUri.has(fqn)) {
            this.fqnToUri.set(fqn, uri);
          }
          this.ensuredFQNs.add(fqn);
          this.ensuredSelfFQNs.add(fqn);
        }
      }
    }

    if (maxId >= this.nextSymbolId) {
      this.nextSymbolId = maxId + 1;
    }
    this._version++;
    this._structuralRevision++;
  }

  /**
   * Exports the entire Tier 1 stub store and string pool to a compact binary snapshot.
   */
  exportSnapshot(): Uint8Array {
    return this.instance.exportStubBinary();
  }

  /**
   * Imports a pre-compiled binary snapshot into the WASM stub store.
   */
  importSnapshot(buffer: Uint8Array): boolean {
    const ok = this.instance.importStubBinary(buffer);
    if (ok) {
      this._version++;
      this._structuralRevision++;
    }
    return ok;
  }

  /**
   * Ingests a bulk batch of raw uint32 stub records from worker threads.
   */
  bulkRegister(payload: Uint32Array): number {
    const count = this.instance.bulkRegisterStubs(payload);
    if (count > 0) {
      this._version++;
      this._structuralRevision++;
    }
    return count;
  }

  /**
   * Exports all SymbolEntry items associated with a given document URI.
   */
  exportFileEntries(uri: string): SymbolEntry[] {
    const ids = this.fileSymbols.get(uri);
    if (!ids) return [];
    const result: SymbolEntry[] = [];
    for (const id of ids) {
      const entry = this.unifiedIndex.symbols.get(id);
      if (entry) {
        result.push(entry);
      }
    }
    return result;
  }

  /**
   * Directly ingests a pre-compiled array of SymbolEntry items for a URI without CST parsing.
   */
  registerPrecompiledEntries(uri: string, entries: SymbolEntry[]): number {
    const fileId = this.registerFile(uri);
    const newIds: SymbolId[] = [];

    // Remove existing entries for this URI if any
    const existingIds = this.fileSymbols.get(uri);
    if (existingIds) {
      for (const id of existingIds) {
        const entry = this.unifiedIndex.symbols.get(id);
        if (entry) {
          const list = this.unifiedIndex.byName.get(entry.name);
          if (list) {
            const filtered = list.filter((symId) => symId !== id);
            if (filtered.length > 0) {
              this.unifiedIndex.byName.set(entry.name, filtered);
            } else {
              this.unifiedIndex.byName.delete(entry.name);
            }
          }
          for (const pKey of entry.parentId === null || entry.parentId === undefined ? [null, 0] : [entry.parentId]) {
            const pChildren = this.unifiedIndex.childrenOf.get(pKey as SymbolId);
            if (pChildren) {
              const filteredChildren = pChildren.filter((symId) => symId !== id);
              if (filteredChildren.length > 0) {
                this.unifiedIndex.childrenOf.set(pKey as SymbolId, filteredChildren);
              } else {
                this.unifiedIndex.childrenOf.delete(pKey as SymbolId);
              }
            }
          }
        }
        this.unifiedIndex.symbols.delete(id);
        this.unifiedIndex.childrenOf.delete(id);
      }
    }

    for (const rawEntry of entries) {
      const startOff = rawEntry.startOffset ?? 0;
      const endOff = rawEntry.endOffset ?? 0;
      const entry: SymbolEntry = {
        ...rawEntry,
        startOffset: startOff,
        endOffset: endOff,
      };
      this.unifiedIndex.symbols.set(entry.id, entry);
      newIds.push(entry.id);

      const list = this.unifiedIndex.byName.get(entry.name) || [];
      if (!list.includes(entry.id)) {
        list.push(entry.id);
      }
      this.unifiedIndex.byName.set(entry.name, list);

      const parentKey = entry.parentId ?? null;
      const childList = this.unifiedIndex.childrenOf.get(parentKey) || [];
      if (!childList.includes(entry.id)) {
        childList.push(entry.id);
      }
      this.unifiedIndex.childrenOf.set(parentKey, childList);

      if (getSymbolDomain(entry.id) === 0 && entry.id >= this.nextSymbolId) {
        this.nextSymbolId = entry.id + 1;
      }
    }

    this.fileSymbols.set(uri, newIds);
    this._version++;
    this._structuralRevision++;
    return fileId;
  }
}

/**
 * In-memory document entry stored by `UnifiedWorkspace` containing source text,
 * mutation version, and cached WASM GLR syntax tree.
 */
export interface DocumentRecord {
  /** Document resource URI. */
  uri: string;
  /** Full UTF-16 source text of the document. */
  text: string;
  /** Monotonically increasing per-document edit version. */
  version: number;
  /** Cached parsed syntax tree (`CSTTree`), if parsed. */
  tree?: WorkspaceCstTree | null | undefined;
  /** Canonical language identifier, if known. */
  language?: string | undefined;
}

/**
 * Polyglot multi-language workspace coordinator (`UnifiedWorkspace`).
 *
 * Aggregates per-language `LanguageWorkspaceIndex` instances, `WasmQueryEngine` instances,
 * WASM GLR parsers, document text/tree stores, OWL2 ontology stores, and cross-domain
 * `SymbolIndex` merging with optional domain-prefixed `SymbolId` partitioning.
 */
export class UnifiedWorkspace implements IWorkspaceIndex {
  /** Embedded WebAssembly OWL2 ontology store for semantic knowledge graph queries. */
  public owl2Store: WasmOntologyStore;
  /** Cross-language type registry used by `PolyglotTransformer` projections. */
  public typeRegistry = new WorkspaceTypeRegistry();
  /** Declarative TGG metaclass projection and type-mapping table across registered languages. */
  public tggProjectionTable = new TggSymbolProjectionTable();
  /** Incremental TGG correspondence indexer aligning symbols into `DigitalThreadHypergraph`. */
  public tggCorrespondenceIndexer: TggCorrespondenceIndexer;
  /** Map from language identifier (e.g. `"modelica"`, `"sysml2"`) to its `LanguageWorkspaceIndex`. */
  private workspaces = new Map<string, RegisteredWorkspaceLike>();
  /** Map from language identifier to its associated `WasmQueryEngine`. */
  private queryEngines = new Map<string, WorkspaceQueryEngineLike>();
  /** Map from language identifier to its registered language configuration object. */
  private configs = new Map<string, LanguageDefinitionLike>();
  /** Map from language identifier to its DSL `language(...)` definition (with optional `indexing`). */
  private languageDefs = new Map<string, LanguageDefinitionLike>();
  /** Built-in standard-library `SymbolIndex` per language materialized from `langDef.indexing.builtins`. */
  private nativeBuiltinIndices = new Map<string, SymbolIndex>();
  /** Per-document `SymbolIndex` materialized by `langDef.indexing.indexFile`. */
  private nativeFileIndices = new Map<string, { language: string; index: SymbolIndex }>();
  /** Arbitrary parsed domain models (e.g. `PsseCase`, `PsseDyrCase`) keyed by `uri -> slotKey -> model`. */
  private parsedModels = new Map<string, Map<string, unknown>>();
  /** Deterministic monotonic symbol ID slot assignment per language. */
  private languageSlots = new Map<string, number>();
  private nextLanguageSlot = 1;
  private languageNextIds = new Map<string, number>();
  /** Version-keyed merged index caches. */
  private cachedIndexPartial: { version: number; domainPartitioning: boolean; index: SymbolIndex } | null = null;
  private cachedIndexEager: { version: number; domainPartitioning: boolean; index: SymbolIndex } | null = null;
  /** Monotonically increasing workspace mutation counter. */
  private _version = 0;

  /**
   * Mounts an immutable `FrozenLibrarySnapshot` from a shared `PolyglotEngine` directly into
   * this `UnifiedWorkspace` without copying symbol entries, invalidating merged index caches.
   */
  public mountFrozenLibrary(snapshot: {
    readonly libraryId: string;
    readonly symbols: ReadonlyMap<SymbolId, Readonly<SymbolEntry>>;
    readonly byName: ReadonlyMap<string, readonly SymbolId[]>;
    readonly childrenOf: ReadonlyMap<SymbolId | null, readonly SymbolId[]>;
  }): this {
    this.nativeBuiltinIndices.set(`frozen:${snapshot.libraryId}`, {
      symbols: snapshot.symbols as Map<SymbolId, SymbolEntry>,
      byName: snapshot.byName as Map<string, SymbolId[]>,
      childrenOf: snapshot.childrenOf as Map<SymbolId | null, SymbolId[]>,
    });
    this._version++;
    this.cachedIndexPartial = null;
    this.cachedIndexEager = null;
    return this;
  }

  /** Unmounts a previously mounted `FrozenLibrarySnapshot` by `libraryId`. */
  public unmountFrozenLibrary(libraryId: string): boolean {
    const removed = this.nativeBuiltinIndices.delete(`frozen:${libraryId}`);
    if (removed) {
      this._version++;
      this.cachedIndexPartial = null;
      this.cachedIndexEager = null;
    }
    return removed;
  }

  /** Process-wide fallback registry mapping file extensions (e.g. `".mo"`) to WASM GLR parser instances. */
  private static globalParsers = new Map<string, WorkspaceParser>();
  /** Instance-level registry mapping file extensions to WASM GLR parser instances. */
  private parsers = new Map<string, WorkspaceParser>();
  /** Instance-level registry mapping file extensions to canonical language identifiers. */
  private instanceExtensionMap = new Map<string, string>();
  /** Instance-level registry mapping ambiguous file extensions to candidate language identifiers. */
  private instanceExtensionCandidates = new Map<string, string[]>();
  /** Map from document URI to its `DocumentRecord` (text, version, and parsed CST tree). */
  private documents = new Map<string, DocumentRecord>();

  /** Callback used to resolve a `SymbolId` to its backing CST node across workspace documents. */
  public cstNodeProvider?: ((id: SymbolId) => unknown | null) | undefined;
  /** Callback used to slice raw source text `[startOffset, endOffset]` for a `SymbolEntry`. */
  public cstTextProvider?: ((startOffset: number, endOffset: number, entry: SymbolEntry) => string | null) | undefined;
  /** Callback routing semantic `query(queryName, id)` invocations to the appropriate language `QueryEngine`. */
  public queryProvider?: ((queryName: string, id: SymbolId) => unknown | null) | undefined;

  /** Initializes a new `UnifiedWorkspace` with default CST node, text, and query providers, optionally registering `languages`. */
  constructor(...languages: Array<LanguageDefinitionLike | LanguageDefinitionLike[] | null | undefined>) {
    this.owl2Store = new WasmOntologyStore(null, this);
    this.tggCorrespondenceIndexer = new TggCorrespondenceIndexer(
      this.tggProjectionTable,
      new DigitalThreadHypergraph(),
    );

    this.cstNodeProvider = (id: SymbolId): unknown | null => {
      const idx = this.getIndex();
      const entry = idx.symbols.get(id);
      if (!entry || !entry.resourceId) return null;
      const tree = this.getDocumentTree(entry.resourceId);
      if (!tree || !tree.rootNode) return null;
      const start = entry.startOffset;
      const end = Math.max(start, entry.endOffset);
      return typeof tree.rootNode.descendantForIndex === "function"
        ? (tree.rootNode.descendantForIndex(start, end) ?? null)
        : null;
    };

    this.cstTextProvider = (startOffset: number, endOffset: number, entry: SymbolEntry): string | null => {
      if (!entry || !entry.resourceId) return null;
      const text = this.getDocumentText(entry.resourceId);
      if (text === undefined) return null;
      const start = startOffset !== undefined ? startOffset : entry.startOffset;
      const end = endOffset !== undefined ? endOffset : entry.endOffset;
      return text.substring(start, end);
    };

    this.queryProvider = (queryName: string, id: SymbolId): unknown | null => {
      const idx = this.getIndex();
      const entry = idx.symbols.get(id);
      if (!entry) return null;
      const lang = entry.language ?? (entry.resourceId ? this.detectLanguage(entry.resourceId) : undefined);
      const engine = (lang ? this.queryEngines.get(lang) : undefined) ?? this.queryEngines.values().next().value;
      return engine?.query ? engine.query(queryName, id) : null;
    };

    for (const arg of languages) {
      if (Array.isArray(arg)) {
        for (const item of arg) {
          if (item) this.registerLanguage(item);
        }
      } else if (arg) {
        this.registerLanguage(arg);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // CST & Semantic Query Methods
  // ---------------------------------------------------------------------------

  /** Recovers the CST node for `id` using `cstNodeProvider`. */
  getCstNode(id: SymbolId): unknown | null {
    if (this.cstNodeProvider) return this.cstNodeProvider(id);
    return null;
  }

  /** Extracts the source text slice `[startOffset, endOffset]` for `entry` using `cstTextProvider`. */
  getCstText(startOffset: number, endOffset: number, entry: SymbolEntry): string | null {
    if (this.cstTextProvider) return this.cstTextProvider(startOffset, endOffset, entry);
    return null;
  }

  /** Evaluates a semantic query `queryName` on `id` via the owning language's `QueryEngine`. */
  query(queryName: string, id: SymbolId): unknown | null {
    if (this.queryProvider) return this.queryProvider(queryName, id);
    return null;
  }

  // ---------------------------------------------------------------------------
  // Parser Registry
  // ---------------------------------------------------------------------------

  /** Registers a WASM GLR parser globally for the file extension `extname` (e.g. `".mo"`). */
  static registerGlobalParser(extname: string, parser: WorkspaceParser): void {
    const ext = extname.startsWith(".") ? extname : `.${extname}`;
    UnifiedWorkspace.globalParsers.set(ext, parser);
  }

  /** Unregisters all global extension entries bound to `parser`. */
  static unregisterGlobalParserInstance(parser: unknown): void {
    if (!parser) return;
    for (const [ext, entry] of UnifiedWorkspace.globalParsers.entries()) {
      if ((entry as unknown) === parser) {
        UnifiedWorkspace.globalParsers.delete(ext);
      }
    }
  }

  /** Retrieves the globally registered WASM GLR parser for `extname`, if any. */
  static getGlobalParser(extname: string): WorkspaceParser | undefined {
    const ext = extname.startsWith(".") ? extname : `.${extname}`;
    return UnifiedWorkspace.globalParsers.get(ext);
  }

  /** Registers a WASM GLR parser on both this workspace instance and the global parser registry. */
  registerParser(extname: string, parser: WorkspaceParser): void {
    const ext = extname.startsWith(".") ? extname : `.${extname}`;
    this.parsers.set(ext, parser);
    UnifiedWorkspace.registerGlobalParser(ext, parser);
  }

  /** Unregisters all extension entries bound to `parser` on this workspace and the global parser registry. */
  unregisterParserInstance(parser: unknown): void {
    if (!parser) return;
    for (const [ext, entry] of this.parsers.entries()) {
      if ((entry as unknown) === parser) {
        this.parsers.delete(ext);
      }
    }
    UnifiedWorkspace.unregisterGlobalParserInstance(parser);
  }

  /** Returns the parser registered for `extname` (checking instance parsers first, then global parsers). */
  getParser(extname: string): WorkspaceParser | undefined {
    const ext = extname.startsWith(".") ? extname : `.${extname}`;
    return this.parsers.get(ext) ?? UnifiedWorkspace.getGlobalParser(ext);
  }

  /**
   * Parses `input` using the WASM GLR parser registered for `uriOrExt`, supporting incremental
   * re-parsing when `oldTree` and `editBounds` are provided.
   */
  parse(
    uriOrExt: string,
    input: string,
    oldTree?: WorkspaceCstTree | null,
    editBounds?: ParseEditBounds,
  ): WorkspaceCstTree | null | undefined {
    const ext = uriOrExt.startsWith(".") ? uriOrExt.toLowerCase() : UnifiedWorkspace.extractExtension(uriOrExt);
    const parser =
      this.getParser(ext) ?? (ext.includes(".") ? this.getParser(ext.slice(ext.lastIndexOf("."))) : undefined);
    if (!parser) {
      throw new Error(`[UnifiedWorkspace] No parser registered for extension '${ext}'`);
    }
    if (typeof parser.parse === "function") {
      return parser.parse(
        input,
        oldTree,
        editBounds?.editStart ?? 0,
        editBounds?.editOldEnd ?? 0,
        editBounds?.editNewEnd ?? 0,
        editBounds?.uri ?? "",
      );
    }
    throw new Error(`[UnifiedWorkspace] Registered parser for '${ext}' does not have a parse() method`);
  }

  // ---------------------------------------------------------------------------
  // Document & CST Tree Store
  // ---------------------------------------------------------------------------

  /**
   * Stores or updates a document's text in the workspace, computing incremental diff ranges,
   * re-parsing its CST tree (unless `options.parse === false`), and indexing its symbols into
   * the corresponding `LanguageWorkspaceIndex` or declarative DSL `indexing.indexFile` hook
   * (unless `options.index === false`).
   */
  setDocument(
    uri: string,
    text: string,
    options?: {
      parse?: boolean | undefined;
      oldTree?: WorkspaceCstTree | null | undefined;
      editBounds?: ParseEditBounds | undefined;
      editRanges?: EditRange[] | undefined;
      index?: boolean | undefined;
      language?: string | undefined;
    },
  ): { editRanges: EditRange[]; delta: number; tree?: WorkspaceCstTree | null | undefined } {
    const prev = this.documents.get(uri);
    let editRanges: EditRange[] = options?.editRanges ?? [];
    let delta = 0;

    if (prev && prev.text !== text && editRanges.length === 0) {
      editRanges = computeEditRanges(prev.text, text);
      delta = text.length - prev.text.length;
    }

    let tree = prev?.tree;
    if (options?.parse !== false) {
      const ext = UnifiedWorkspace.extractExtension(uri);
      const parser =
        this.getParser(ext) ?? (ext.includes(".") ? this.getParser(ext.slice(ext.lastIndexOf("."))) : undefined);
      if (parser) {
        try {
          const firstEdit = editRanges[0];
          const editBounds =
            options?.editBounds ??
            (prev && firstEdit
              ? {
                  editStart: firstEdit.startOffset,
                  editOldEnd: firstEdit.endOffset,
                  editNewEnd: firstEdit.endOffset + delta,
                  uri,
                }
              : undefined);
          tree = this.parse(uri, text, options?.oldTree ?? prev?.tree, editBounds);
        } catch {
          // ignore or keep previous
        }
      }
    }

    if (prev?.tree && prev.tree !== tree && typeof prev.tree.delete === "function") {
      try {
        prev.tree.delete();
      } catch {
        // Best-effort release of superseded CST tree
      }
    }

    const lang = options?.language?.toLowerCase() ?? this.detectLanguage(uri, text);
    const version = (prev?.version ?? 0) + 1;
    this.documents.set(uri, { uri, text, version, tree, language: lang });
    this._version++;

    // Automated ingestion: update language workspace index or native DSL indexing hook if registered
    if (options?.index !== false) {
      const ws = lang ? this.workspaces.get(lang) : undefined;
      if (tree && ws && !this.isDelegatedSelf(ws)) {
        if (typeof ws.indexDocument === "function") {
          ws.indexDocument(uri, () => tree.rootNode, undefined, editRanges);
        } else if (typeof ws.register === "function") {
          ws.register(uri, () => tree.rootNode, undefined, editRanges);
        }
      }
      const langDef = lang ? (this.languageDefs.get(lang) ?? this.configs.get(lang)) : undefined;
      if (lang && typeof langDef?.indexing?.indexFile === "function") {
        this.indexDocumentText(uri, text, lang, tree);
      }
    }

    return { editRanges, delta, tree };
  }

  /** Returns the `DocumentRecord` for `uri`, or `undefined` if not stored. */
  getDocument(uri: string): DocumentRecord | undefined {
    return this.documents.get(uri);
  }

  /** Returns the raw source text for `uri`, or `undefined` if not stored. */
  getDocumentText(uri: string): string | undefined {
    return this.documents.get(uri)?.text;
  }

  /** Returns the parsed CST tree for `uri`, parsing on-demand if only source text is currently stored. */
  getDocumentTree(uri: string): WorkspaceCstTree | undefined {
    const doc = this.documents.get(uri);
    if (!doc) return undefined;
    if (doc.tree) return doc.tree;
    const ext = UnifiedWorkspace.extractExtension(uri);
    const parser =
      this.getParser(ext) ?? (ext.includes(".") ? this.getParser(ext.slice(ext.lastIndexOf("."))) : undefined);
    if (parser && doc.text !== undefined) {
      try {
        doc.tree = this.parse(uri, doc.text);
      } catch {
        // ignore
      }
    }
    return doc.tree ?? undefined;
  }

  /** Explicitly attaches a pre-parsed CST `tree` to `uri` in the document store. */
  setDocumentTree(uri: string, tree: WorkspaceCstTree | null | undefined): void {
    const doc = this.documents.get(uri);
    if (doc) {
      doc.tree = tree;
    } else {
      this.documents.set(uri, { uri, text: "", version: 1, tree });
    }
  }

  /** Removes `uri` from the document store and clears its indexed symbols from the owning language workspace. */
  deleteDocument(uri: string): boolean {
    const doc = this.documents.get(uri);
    if (doc?.tree && typeof doc.tree.delete === "function") {
      try {
        doc.tree.delete();
      } catch {
        // Best-effort release of deleted document CST tree
      }
    }
    const lang = doc?.language ?? this.nativeFileIndices.get(uri)?.language ?? this.detectLanguage(uri);
    const existed = this.documents.delete(uri);
    const ws = lang ? this.workspaces.get(lang) : undefined;
    if (ws && !this.isDelegatedSelf(ws) && typeof ws.clear === "function") {
      ws.clear(uri);
    }
    const oldNative = this.nativeFileIndices.get(uri);
    this.nativeFileIndices.delete(uri);
    this.parsedModels.delete(uri);
    const ext = UnifiedWorkspace.extractExtension(uri);
    const parser =
      this.getParser(ext) ?? (ext.includes(".") ? this.getParser(ext.slice(ext.lastIndexOf("."))) : undefined);
    if (parser && typeof parser.removeDocument === "function") {
      try {
        parser.removeDocument(uri);
      } catch {
        // Best-effort removal from parser document cache
      }
    }
    if (existed || oldNative) {
      this._version++;
      const changedIds = new Set<SymbolId>();
      if (oldNative && oldNative.index.symbols.size > 0) {
        for (const id of oldNative.index.symbols.keys()) changedIds.add(id);
      }
      if (ws && !this.isDelegatedSelf(ws) && typeof ws.takeGlobalChangedIds === "function") {
        const drained = ws.takeGlobalChangedIds();
        if (drained?.changedIds) {
          for (const id of drained.changedIds) changedIds.add(id);
        }
      }
      if (changedIds.size > 0 || existed) {
        this.notifyQueryEngines(uri, changedIds);
      }
    }
    return existed || Boolean(oldNative);
  }

  /** Extracts the normalized file extension or compound extension from a URI, stripping query and hash. */
  static extractExtension(uri: string): string {
    const cleanUri = uri.split(/[?#]/)[0]!;
    const lastSlash = Math.max(cleanUri.lastIndexOf("/"), cleanUri.lastIndexOf("\\"));
    const filename = lastSlash >= 0 ? cleanUri.slice(lastSlash + 1) : cleanUri;
    const lower = filename.toLowerCase();

    // Compound extensions
    const compoundExts = [
      ".swmm.inp",
      ".epanet.inp",
      ".sima.inp",
      ".relap5.inp",
      ".aspen.inp",
      ".jsbsim.xml",
      ".plcopen.xml",
      ".sbml.xml",
      ".plus.xml",
      ".oscal.json",
      ".oscal.yaml",
      ".oscal.yml",
      ".oscal.xml",
      ".dcm.json",
      ".dcm.xml",
      ".nii.json",
      ".igtl.json",
    ];
    for (const ce of compoundExts) {
      if (lower.endsWith(ce)) return ce;
    }

    const lastDot = filename.lastIndexOf(".");
    if (lastDot < 0) return "";
    return filename.slice(lastDot).toLowerCase();
  }

  /** Static lookup table mapping file extensions (e.g. `".mo"`, `".sysml"`) to canonical language IDs. */
  private static languageExtensionMap = new Map<string, string>([
    [".sysml", "sysml2"],
    [".sysml2", "sysml2"],
    [".kerml", "sysml2"],
    [".mo", "modelica"],
    [".msim", "modelica"],
    [".mos", "modelica"],
    [".raw", "psse"],
    [".dyr", "psse"],
    [".pscx", "pscad"],
    [".pslx", "pscad"],
    [".step", "step"],
    [".stp", "step"],
    [".p21", "step"],
    [".owl", "owl2"],
    [".ttl", "owl2"],
    [".ofn", "owl2"],
    [".rdf", "owl2"],
    [".csv", "csv"],
    [".las", "las"],
    [".scad", "scad"],
    [".inp", "fea"],
    [".bdf", "fea"],
    [".cfg", "cfd"],
  ]);

  /** Globally associates a file extension `ext` with a canonical language identifier `lang`. */
  static registerLanguageExtension(ext: string, lang: string): void {
    const normalized = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
    UnifiedWorkspace.languageExtensionMap.set(normalized, lang.toLowerCase());
  }

  /** Instance helper that delegates to `UnifiedWorkspace.registerLanguageExtension(ext, lang)`. */
  registerLanguageExtension(ext: string, lang: string): void {
    UnifiedWorkspace.registerLanguageExtension(ext, lang);
  }

  private detectByTextHeuristics(text: string): string | undefined {
    if (text.includes("<sbml")) return "sbml";
    if (text.includes("<project") && text.includes("plcopen")) return "plcopen";
    if (text.includes("<fdm_config")) return "jsbsim";
    if (text.includes("[JUNCTIONS]")) return "epanet";
    if (text.includes("[CONDUITS]")) return "swmm";
    if (text.includes(".MODEL") || text.includes(".SUBCKT")) return "spice";
    return undefined;
  }

  private resolveExtensionCandidates(ext: string, uri: string, textHint?: string): string | undefined {
    const candidates = this.instanceExtensionCandidates.get(ext);
    if (!candidates || candidates.length === 0) return undefined;
    if (candidates.length === 1) return candidates[0];
    for (const candidate of candidates) {
      const def = this.languageDefs.get(candidate) ?? this.configs.get(candidate);
      if (typeof def?.indexing?.canIndex === "function" && def.indexing.canIndex(uri, textHint ?? "")) {
        return candidate;
      }
    }
    if (textHint) {
      const guessed = this.detectByTextHeuristics(textHint);
      if (guessed && candidates.includes(guessed)) return guessed;
    }
    const globalDefault = UnifiedWorkspace.languageExtensionMap.get(ext);
    if (globalDefault && candidates.includes(globalDefault)) return globalDefault;
    return candidates[0];
  }

  /** Infers the canonical language identifier (e.g. `"modelica"`, `"sysml2"`) from a document URI's file extension or content. */
  detectLanguage(uri: string, text?: string): string | undefined {
    const existingLang = this.documents.get(uri)?.language ?? this.nativeFileIndices.get(uri)?.language;
    if (existingLang) return existingLang;

    const ext = UnifiedWorkspace.extractExtension(uri);
    if (!ext) {
      if (this.languageDefs.size === 1 && this.workspaces.size === 0) {
        return this.languageDefs.keys().next().value;
      }
      return undefined;
    }
    if (ext === ".swmm.inp") return "swmm";
    if (ext === ".epanet.inp") return "epanet";
    if (ext === ".sima.inp") return "sima";
    if (ext === ".relap5.inp") return "relap5";
    if (ext === ".aspen.inp") return "aspen";
    if (ext === ".jsbsim.xml") return "jsbsim";
    if (ext === ".plcopen.xml") return "plcopen";
    if (ext === ".sbml.xml") return "sbml";
    if (ext === ".plus.xml" || ext === ".igtl.json") return "igtl";
    if (ext.startsWith(".oscal.")) return "oscal";
    if (ext.startsWith(".dcm.")) return "dicom-rt";
    if (ext === ".nii.json") return "nifti";

    const textHint = text ?? this.documents.get(uri)?.text;
    const fromCandidates = this.resolveExtensionCandidates(ext, uri, textHint);
    if (fromCandidates) return fromCandidates;

    if (textHint) {
      const guessed = this.detectByTextHeuristics(textHint);
      if (guessed) return guessed;
    }

    if (this.instanceExtensionMap.has(ext)) {
      return this.instanceExtensionMap.get(ext);
    }
    const dotIdx = ext.lastIndexOf(".");
    if (dotIdx > 0) {
      const simple = ext.slice(dotIdx);
      const fromSimpleCandidates = this.resolveExtensionCandidates(simple, uri, textHint);
      if (fromSimpleCandidates) return fromSimpleCandidates;
      if (this.instanceExtensionMap.has(simple)) {
        return this.instanceExtensionMap.get(simple);
      }
    }
    if (this.languageDefs.size === 1 && this.workspaces.size === 0) {
      return this.languageDefs.keys().next().value;
    }
    if (UnifiedWorkspace.languageExtensionMap.has(ext)) {
      return UnifiedWorkspace.languageExtensionMap.get(ext);
    }
    if (dotIdx > 0) {
      const simple = ext.slice(dotIdx);
      if (UnifiedWorkspace.languageExtensionMap.has(simple)) {
        return UnifiedWorkspace.languageExtensionMap.get(simple);
      }
    }
    return undefined;
  }

  // ---------------------------------------------------------------------------
  // Polyglot Directory Ingestion
  // ---------------------------------------------------------------------------

  /**
   * Recursively crawls `dirPath` using the provided virtual/host `fs` adapter, loading and
   * indexing all files whose extension has a registered parser.
   */
  async loadDirectory(
    dirPath: string,
    fs: {
      stat: (p: string) => { isFile(): boolean; isDirectory(): boolean } | null | undefined;
      readdir: (p: string) => { name: string }[];
      read: (p: string) => string;
      join: (...p: string[]) => string;
    },
    options?: { ignore?: string[] | undefined },
  ): Promise<string[]> {
    const loadedUris: string[] = [];
    const ignoreList = new Set(
      options?.ignore ?? ["node_modules", "dist", ".git", "testsuite", "cache", "tmp", "connectors"],
    );

    const crawl = (dir: string) => {
      const stat = fs.stat(dir);
      if (!stat) return;
      if (stat.isFile()) {
        const ext = UnifiedWorkspace.extractExtension(dir);
        if (this.getParser(ext)) {
          const content = fs.read(dir);
          this.setDocument(dir, content);
          loadedUris.push(dir);
        }
      } else if (stat.isDirectory()) {
        for (const entry of fs.readdir(dir)) {
          if (ignoreList.has(entry.name)) continue;
          crawl(fs.join(dir, entry.name));
        }
      }
    };

    crawl(dirPath);
    return loadedUris;
  }

  // ---------------------------------------------------------------------------
  // Workspace & Query Engine Management
  // ---------------------------------------------------------------------------

  private isDelegatedSelf(ws: RegisteredWorkspaceLike | null | undefined): boolean {
    return !ws || ws === this || ws.__delegatesToUnifiedWorkspace === this;
  }

  /** Total number of documents stored in `this.documents`. */
  get fileCount(): number {
    return this.documents.size;
  }

  /** Returns all indexed document entries (URI, raw text, and language ID) stored in `UnifiedWorkspace`. */
  getAllDocumentEntries(): Array<{ uri: string; text: string; language?: string | undefined }> {
    return Array.from(this.documents.values()).map((d) => ({
      uri: d.uri,
      text: d.text,
      language: d.language,
    }));
  }

  /** Aggregate mutation version across `UnifiedWorkspace` and all registered language workspaces. */
  get version(): number {
    let v = this._version;
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.version === "number") v += ws.version;
    }
    return v;
  }

  /** Aggregate structural revision sum across all registered language workspaces. */
  get structuralRevision(): number {
    let r = 0;
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.structuralRevision === "number") r += ws.structuralRevision;
    }
    return r;
  }

  /** Returns the per-file structural revision for `uri` from its owning language workspace. */
  getFileStructuralRevision(uri: string): number {
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.getFileStructuralRevision === "function") {
        const rev = ws.getFileStructuralRevision(uri);
        if (rev > 0) return rev;
      }
    }
    return 0;
  }

  /** Registers a language workspace index (and optional language DSL configuration) under `language`. */
  registerWorkspace(
    language: string,
    index: RegisteredWorkspaceLike | SymbolIndex | null | undefined,
    config?: LanguageDefinitionLike,
  ): void {
    if (!index) return;
    this.workspaces.set(language, index);
    if (config) {
      this.configs.set(language, config);
      if (config.polyglot) {
        this.tggProjectionTable.registerPolyglotConfig(language, config.polyglot);
      }
      if (config.indexing || config.fileExtensions || config.lsp) {
        this.registerLanguageDef(language, config);
      }
    }
    this._version++;
  }

  /** Unregisters the workspace index, configuration, and query engine for `language`. */
  unregisterWorkspace(language: string): boolean {
    const existed = this.workspaces.has(language) || this.languageDefs.has(language);
    this.workspaces.delete(language);
    this.configs.delete(language);
    this.languageDefs.delete(language);
    this.nativeBuiltinIndices.delete(language);
    this.queryEngines.delete(language);
    if (existed) {
      this._version++;
    }
    return existed;
  }

  /** Returns the registered workspace index for `language`, if any. */
  getWorkspace(language: string): RegisteredWorkspaceLike | undefined {
    return this.workspaces.get(language);
  }

  /** Returns the registered language configuration for `language`, if any. */
  getLanguageConfig(language: string): LanguageDefinitionLike | undefined {
    return this.configs.get(language) ?? this.languageDefs.get(language);
  }

  /** Returns the registered DSL `language(...)` definition for `language`, if any. */
  getLanguageDef(language: string): LanguageDefinitionLike | undefined {
    return this.languageDefs.get(language) ?? this.configs.get(language);
  }

  private getLanguageSlot(language: string): number {
    let slot = this.languageSlots.get(language);
    if (slot === undefined) {
      slot = this.nextLanguageSlot++;
      this.languageSlots.set(language, slot);
    }
    return slot;
  }

  private makeNativeSlotBaseId(slot: number, offset: number): SymbolId {
    const domain = 16 + Math.min(14, Math.floor(slot / 20));
    const localBase = (slot % 20) * 100_000 + offset;
    return (((domain & 0x1f) << 24) | (localBase & 0x00ff_ffff)) >>> 0;
  }

  private allocateNativeFileSymbolId(language: string): SymbolId {
    let next = this.languageNextIds.get(language);
    if (next === undefined) {
      const slot = this.getLanguageSlot(language);
      next = this.makeNativeSlotBaseId(slot, 20_000);
    }
    this.languageNextIds.set(language, next + 1);
    return next;
  }

  private emitSymbolIntoIndex(
    target: SymbolIndex,
    language: string,
    defaultUri: string,
    sym: DslSymbolInput,
    defaultParentId: SymbolId | null,
    allocateId: () => SymbolId,
  ): SymbolId {
    const id = allocateId();
    const parentId: SymbolId | null = sym.parentId !== undefined ? sym.parentId : defaultParentId;
    const startOffset = sym.startOffset ?? 0;
    const endOffset = sym.endOffset ?? startOffset;
    let fieldRanges: Record<string, { startOffset: number; endOffset: number }> | undefined = sym.fieldRanges
      ? { ...sym.fieldRanges }
      : undefined;
    if (!fieldRanges && sym.nameStartOffset !== undefined && sym.nameEndOffset !== undefined) {
      fieldRanges = {
        name: { startOffset: sym.nameStartOffset, endOffset: sym.nameEndOffset },
        declaredName: { startOffset: sym.nameStartOffset, endOffset: sym.nameEndOffset },
      };
    }
    const entry: SymbolEntry = {
      id,
      name: sym.name,
      kind: sym.kind,
      ruleName: sym.ruleName ?? sym.kind,
      namePath: sym.namePath ?? sym.name,
      startOffset,
      endOffset,
      ...(fieldRanges ? { fieldRanges } : {}),
      parentId,
      exports: sym.exports ? [...sym.exports] : [],
      inherits: sym.inherits ? [...sym.inherits] : [],
      metadata: sym.metadata ? { ...sym.metadata } : {},
      fieldName: null,
      resourceId: sym.resourceId ?? defaultUri,
      language,
    };

    target.symbols.set(id, entry);

    const byNameList = target.byName.get(entry.name) ?? [];
    byNameList.push(id);
    target.byName.set(entry.name, byNameList);

    if (Array.isArray(sym.aliases)) {
      for (const alias of sym.aliases) {
        if (typeof alias === "string" && alias && alias !== entry.name) {
          const aliasList = target.byName.get(alias) ?? [];
          if (!aliasList.includes(id)) {
            aliasList.push(id);
            target.byName.set(alias, aliasList);
          }
        }
      }
    }

    const siblings = target.childrenOf.get(parentId) ?? [];
    siblings.push(id);
    target.childrenOf.set(parentId, siblings);

    if (Array.isArray(sym.children) && sym.children.length > 0) {
      if (!target.childrenOf.has(id)) {
        target.childrenOf.set(id, []);
      }
      for (const child of sym.children) {
        this.emitSymbolIntoIndex(target, language, entry.resourceId ?? defaultUri, child, id, allocateId);
      }
    }

    return id;
  }

  private static readonly AMBIGUOUS_SHARED_EXTENSIONS = new Set<string>([
    ".inp",
    ".dat",
    ".xml",
    ".json",
    ".yaml",
    ".yml",
    ".txt",
    ".cfg",
    ".mod",
    ".m",
    ".sp",
    ".cir",
    ".net",
    ".csv",
    ".c",
    ".h",
  ]);

  /**
   * Registers a `@modelscript/dsl` `language(...)` definition on this `UnifiedWorkspace`
   * using `langDef.name` (or `idOverride`), returning `this` for chaining.
   */
  registerLanguage(langDef: LanguageDefinitionLike | null | undefined, idOverride?: string): this {
    const id = (idOverride ?? langDef?.name ?? "").toString().trim().toLowerCase();
    if (id && langDef) {
      this.registerLanguageDef(id, langDef);
    }
    return this;
  }

  /**
   * Registers a declarative `@modelscript/dsl` `language(...)` definition on `UnifiedWorkspace`,
   * wiring file extensions, optional CST `indexerHooks`, and materializing any `indexing.builtins`
   * into the unified symbol table.
   */
  registerLanguageDef(language: string, langDef: LanguageDefinitionLike | null | undefined): void {
    if (!langDef || typeof langDef !== "object") return;
    const normLang = language.toLowerCase();
    this.languageDefs.set(normLang, langDef);
    if (!this.configs.has(normLang)) {
      this.configs.set(normLang, langDef);
    }
    if (langDef.polyglot) {
      this.tggProjectionTable.registerPolyglotConfig(normLang, langDef.polyglot);
    }

    const exts = new Set<string>();
    if (Array.isArray(langDef.fileExtensions)) {
      for (const ext of langDef.fileExtensions) if (typeof ext === "string") exts.add(ext);
    }
    if (Array.isArray(langDef.lsp?.fileExtensions)) {
      for (const ext of langDef.lsp.fileExtensions) if (typeof ext === "string") exts.add(ext);
    }
    if (typeof langDef.lsp?.fileExtension === "string") {
      exts.add(langDef.lsp.fileExtension);
    }
    for (const rawExt of exts) {
      const normalized = rawExt.startsWith(".") ? rawExt.toLowerCase() : `.${rawExt.toLowerCase()}`;
      this.instanceExtensionMap.set(normalized, normLang);
      const candidates = this.instanceExtensionCandidates.get(normalized) ?? [];
      if (!candidates.includes(normLang)) {
        candidates.push(normLang);
        this.instanceExtensionCandidates.set(normalized, candidates);
      }
      if (
        !UnifiedWorkspace.AMBIGUOUS_SHARED_EXTENSIONS.has(normalized) ||
        !UnifiedWorkspace.languageExtensionMap.has(normalized)
      ) {
        UnifiedWorkspace.registerLanguageExtension(normalized, normLang);
      }
    }

    const hooksCfg = langDef.indexing?.indexerHooks;
    if (hooksCfg && !this.workspaces.has(normLang)) {
      const hooks = typeof hooksCfg === "function" ? hooksCfg() : hooksCfg;
      if (Array.isArray(hooks) && hooks.length > 0) {
        this.workspaces.set(
          normLang,
          new LanguageWorkspaceIndex(hooks as IndexerHook[], langDef.indexing?.workspaceHooks),
        );
      }
    }

    const builtinsCfg = langDef.indexing?.builtins;
    if (builtinsCfg) {
      const builtins = typeof builtinsCfg === "function" ? builtinsCfg() : builtinsCfg;
      if (Array.isArray(builtins) && builtins.length > 0) {
        const slot = this.getLanguageSlot(normLang);
        let builtinNextId = this.makeNativeSlotBaseId(slot, 1);
        const builtinIdx: SymbolIndex = {
          symbols: new Map<SymbolId, SymbolEntry>(),
          byName: new Map<string, SymbolId[]>(),
          childrenOf: new Map<SymbolId | null, SymbolId[]>(),
        };
        const defaultUri = `builtin://${normLang}`;
        const prevBuiltin = this.nativeBuiltinIndices.get(normLang);
        const changedIds = new Set<SymbolId>();
        if (prevBuiltin) {
          for (const oldId of prevBuiltin.symbols.keys()) changedIds.add(oldId);
        }
        for (const sym of builtins) {
          this.emitSymbolIntoIndex(builtinIdx, normLang, defaultUri, sym, null, () => builtinNextId++);
        }
        for (const newId of builtinIdx.symbols.keys()) changedIds.add(newId);
        this.nativeBuiltinIndices.set(normLang, builtinIdx);
        this._version++;
        this.notifyQueryEngines(defaultUri, changedIds);
        return;
      }
    }
    this._version++;
  }

  /** Stores an arbitrary parsed domain model (e.g. `PsseCase`, `PsseDyrCase`) keyed by `uri` and `key`. */
  setParsedModel<T = unknown>(uri: string, model: T, key = "default"): void {
    let bucket = this.parsedModels.get(uri);
    if (!bucket) {
      bucket = new Map<string, unknown>();
      this.parsedModels.set(uri, bucket);
    }
    bucket.set(key, model);
  }

  /** Retrieves a previously stored parsed domain model for `uri` and `key`. */
  getParsedModel<T = unknown>(uri: string, key = "default"): T | undefined {
    return this.parsedModels.get(uri)?.get(key) as T | undefined;
  }

  /** Returns all parsed domain models stored under `key` across all indexed URIs. */
  getAllParsedModels<T = unknown>(key = "default"): Map<string, T> {
    const out = new Map<string, T>();
    for (const [uri, bucket] of this.parsedModels.entries()) {
      if (bucket.has(key)) {
        out.set(uri, bucket.get(key) as T);
      }
    }
    return out;
  }

  /** Returns `true` if `uri` is currently stored or indexed in this `UnifiedWorkspace`. */
  hasDocument(uri: string): boolean {
    return this.documents.has(uri) || this.nativeFileIndices.has(uri);
  }

  /** Returns the per-file `SymbolIndex` for `uri`, if indexed. */
  getFileIndex(uri: string): SymbolIndex | undefined {
    const native = this.nativeFileIndices.get(uri);
    if (native) return native.index;
    const lang = this.detectLanguage(uri);
    const ws = lang ? this.workspaces.get(lang) : undefined;
    if (ws && !this.isDelegatedSelf(ws) && typeof ws.getFileIndex === "function") {
      return ws.getFileIndex(uri);
    }
    return undefined;
  }

  /** Returns all `SymbolEntry` records belonging to `uri` (or across the entire workspace if `uri` is omitted). */
  getSymbolsForUri(uri?: string): SymbolEntry[] {
    if (uri !== undefined) {
      const native = this.nativeFileIndices.get(uri);
      if (native) return Array.from(native.index.symbols.values());
      const idx = this.getIndex();
      const out: SymbolEntry[] = [];
      for (const entry of idx.symbols.values()) {
        if (entry.resourceId === uri) out.push(entry);
      }
      return out;
    }
    return Array.from(this.getIndex().symbols.values());
  }

  /** Finds all `SymbolEntry` records matching `name` (optionally scoped to `uri`). */
  findSymbolsByName(name: string, uri?: string): SymbolEntry[] {
    if (uri !== undefined) {
      const native = this.nativeFileIndices.get(uri);
      if (native) {
        const ids = native.index.byName.get(name) ?? [];
        return ids.map((id) => native.index.symbols.get(id)).filter((e): e is SymbolEntry => Boolean(e));
      }
    }
    const idx = this.getIndex();
    const ids = idx.byName.get(name) ?? [];
    const entries = ids.map((id) => idx.symbols.get(id)).filter((e): e is SymbolEntry => Boolean(e));
    return uri !== undefined ? entries.filter((e) => e.resourceId === uri) : entries;
  }

  /** Clears a single document `uri`, or all user documents and parsed models when `uri` is omitted. */
  clear(uri?: string): void {
    if (uri !== undefined) {
      this.deleteDocument(uri);
      return;
    }
    this.documents.clear();
    this.clearNativeFiles();
    this.parsedModels.clear();
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.clear === "function") {
        ws.clear();
      }
    }
    this._version++;
  }

  /** Lists all document URIs currently tracked in `UnifiedWorkspace` (optionally filtered by extension). */
  listDocumentUris(extension?: string): string[] {
    const uris = new Set<string>(this.documents.keys());
    for (const uri of this.nativeFileIndices.keys()) uris.add(uri);
    if (!extension) return Array.from(uris);
    const normExt = extension.startsWith(".") ? extension.toLowerCase() : `.${extension.toLowerCase()}`;
    return Array.from(uris).filter((u) => u.toLowerCase().endsWith(normExt));
  }

  /** Finds a companion document URI with matching stem or directory and one of `extensions`. */
  findCompanionUri(uri: string, extensions: string[]): string | undefined {
    const normExts = extensions.map((e) => (e.startsWith(".") ? e.toLowerCase() : `.${e.toLowerCase()}`));
    const cleanUri = uri.split(/[?#]/)[0]!;
    const lastDot = cleanUri.lastIndexOf(".");
    const lastSlash = Math.max(cleanUri.lastIndexOf("/"), cleanUri.lastIndexOf("\\"));
    const stem = lastDot > lastSlash ? cleanUri.slice(0, lastDot) : cleanUri;
    const dir = lastSlash >= 0 ? cleanUri.slice(0, lastSlash + 1) : "";

    const candidates = this.listDocumentUris();
    // 1. Exact stem match (e.g. foo/ieee39.dyr -> foo/ieee39.raw)
    for (const ext of normExts) {
      const targetLower = `${stem}${ext}`.toLowerCase();
      const exact = candidates.find((u) => u !== uri && u.split(/[?#]/)[0]!.toLowerCase() === targetLower);
      if (exact) return exact;
    }
    // 2. Same directory fallback
    for (const ext of normExts) {
      const inDir = candidates.find((u) => {
        if (u === uri) return false;
        const clean = u.split(/[?#]/)[0]!;
        const uSlash = Math.max(clean.lastIndexOf("/"), clean.lastIndexOf("\\"));
        const uDir = uSlash >= 0 ? clean.slice(0, uSlash + 1) : "";
        return uDir === dir && clean.toLowerCase().endsWith(ext);
      });
      if (inDir) return inDir;
    }
    return undefined;
  }

  /**
   * Indexes `text` for `uri` using the owning language's declarative `indexing.indexFile` hook,
   * storing the resulting `SymbolIndex` in `UnifiedWorkspace` and invalidating registered `QueryEngine`s.
   */
  indexDocumentText(
    uri: string,
    text: string,
    langOverride?: string,
    tree?: WorkspaceCstTree | null,
  ): SymbolIndex | undefined {
    const lang = (langOverride ?? this.detectLanguage(uri, text))?.toLowerCase();
    if (!this.documents.has(uri) || this.documents.get(uri)?.text !== text) {
      const prev = this.documents.get(uri);
      this.documents.set(uri, {
        uri,
        text,
        version: (prev?.version ?? 0) + 1,
        tree: tree ?? prev?.tree,
        language: lang ?? prev?.language,
      });
    } else if (tree && !this.documents.get(uri)?.tree) {
      const prev = this.documents.get(uri)!;
      this.documents.set(uri, { ...prev, tree });
    }
    if (!lang) return undefined;
    const effectiveTree = tree ?? this.documents.get(uri)?.tree;
    const cstRoot = extractValidWasmCstRoot(effectiveTree);
    const langDef = this.languageDefs.get(lang) ?? this.configs.get(lang);
    const indexFileFn = langDef?.indexing?.indexFile;
    if (typeof indexFileFn !== "function" && !cstRoot) return undefined;

    const prevNative = this.nativeFileIndices.get(uri);
    const changedIds = new Set<SymbolId>();
    if (prevNative) {
      for (const oldId of prevNative.index.symbols.keys()) changedIds.add(oldId);
    }
    this.parsedModels.delete(uri);

    const fileIndex: SymbolIndex = {
      symbols: new Map<SymbolId, SymbolEntry>(),
      byName: new Map<string, SymbolId[]>(),
      childrenOf: new Map<SymbolId | null, SymbolId[]>(),
    };

    const ext = UnifiedWorkspace.extractExtension(uri);
    const ctx: DslIndexFileContext = {
      uri,
      text,
      extension: ext,
      language: lang,
      tree: effectiveTree,
      emitSymbol: (sym: DslSymbolInput): number => {
        return this.emitSymbolIntoIndex(fileIndex, lang, uri, sym, null, () => this.allocateNativeFileSymbolId(lang));
      },
      addSymbol: (
        name: string,
        kind: string,
        parentId: number | null = null,
        startOffset = 0,
        endOffset = 0,
        metadata?: Record<string, unknown>,
        options?: DslAddSymbolOptions,
      ): number => {
        return this.emitSymbolIntoIndex(
          fileIndex,
          lang,
          uri,
          {
            name,
            kind,
            parentId,
            startOffset,
            endOffset,
            metadata,
            ...options,
          },
          null,
          () => this.allocateNativeFileSymbolId(lang),
        );
      },
      getFileIndex: (): SymbolIndex => {
        return fileIndex;
      },
      setParsedModel: <T = unknown>(model: T, key = "default"): void => {
        this.setParsedModel(uri, model, key);
      },
      getParsedModel: <T = unknown>(targetUri: string, key = "default"): T | undefined => {
        return this.getParsedModel<T>(targetUri, key);
      },
      getDocumentText: (targetUri: string): string | undefined => {
        return this.getDocumentText(targetUri);
      },
      listDocumentUris: (filterExt?: string): string[] => {
        return this.listDocumentUris(filterExt);
      },
      findCompanionUri: (extensions: string[]): string | undefined => {
        return this.findCompanionUri(uri, extensions);
      },
    };

    if (typeof indexFileFn === "function") {
      indexFileFn(ctx);
    }

    // Universal WASM CST enrichment / fallback for all 169 languages:
    // - If indexFileFn emitted 0 symbols (or is absent), populate directly from the WASM CST.
    // - Otherwise, enrich any symbol lacking exact CST byte offsets or fieldRanges.name.
    if (cstRoot) {
      const needsEnrichment =
        fileIndex.symbols.size === 0 ||
        Array.from(fileIndex.symbols.values()).some(
          (entry) => (entry.startOffset === 0 && entry.endOffset === 0) || !entry.fieldRanges?.["name"],
        );
      if (needsEnrichment) {
        const cstSymbols = indexSymbolsFromWasmCst(cstRoot, text);
        if (fileIndex.symbols.size === 0) {
          for (const sym of cstSymbols) {
            ctx.addSymbol(sym.name, sym.kind, null, sym.startOffset, sym.endOffset, undefined, {
              fieldRanges: {
                name: { startOffset: sym.nameStartOffset, endOffset: sym.nameEndOffset },
              },
            });
          }
        } else if (cstSymbols.length > 0) {
          const cstByName = new Map<string, (typeof cstSymbols)[number][]>();
          for (const sym of cstSymbols) {
            const list = cstByName.get(sym.name) ?? [];
            list.push(sym);
            cstByName.set(sym.name, list);
          }
          for (const entry of fileIndex.symbols.values()) {
            const matches = cstByName.get(entry.name);
            if (!matches || matches.length === 0) continue;
            const best =
              matches.find(
                (m) =>
                  entry.endOffset > entry.startOffset &&
                  m.startOffset >= entry.startOffset &&
                  m.endOffset <= entry.endOffset,
              ) ?? matches[0]!;
            if (entry.startOffset === 0 && entry.endOffset === 0 && best.endOffset > best.startOffset) {
              entry.startOffset = best.startOffset;
              entry.endOffset = best.endOffset;
            }
            if (!entry.fieldRanges?.["name"] && best.nameEndOffset > best.nameStartOffset) {
              entry.fieldRanges = {
                ...(entry.fieldRanges ?? {}),
                name: { startOffset: best.nameStartOffset, endOffset: best.nameEndOffset },
              };
            }
          }
        }
      }
    }

    for (const newId of fileIndex.symbols.keys()) changedIds.add(newId);
    this.nativeFileIndices.set(uri, { language: lang, index: fileIndex });
    this._version++;
    this.notifyQueryEngines(uri, changedIds);
    return fileIndex;
  }

  /** Returns the per-file `SymbolIndex` produced by `indexing.indexFile` for `uri`, if any. */
  getNativeFileIndex(uri: string): SymbolIndex | undefined {
    return this.nativeFileIndices.get(uri)?.index;
  }

  /** Clears native DSL-indexed files and parsed models (optionally scoped to `language`). */
  clearNativeFiles(language?: string): void {
    const changedIds = new Set<SymbolId>();
    for (const [uri, rec] of Array.from(this.nativeFileIndices.entries())) {
      if (!language || rec.language === language) {
        for (const id of rec.index.symbols.keys()) changedIds.add(id);
        this.nativeFileIndices.delete(uri);
        this.parsedModels.delete(uri);
        this.documents.delete(uri);
      }
    }
    this._version++;
    if (changedIds.size > 0) {
      this.notifyQueryEngines(undefined, changedIds);
    }
  }

  /** Attaches an external `DigitalThreadHypergraph` (e.g. owned by `WorkspaceManager`) to `this.tggCorrespondenceIndexer`. */
  public attachHypergraph(
    hypergraph: DigitalThreadHypergraph,
    options?: { autoAlignTopLevel?: boolean | undefined },
  ): TggCorrespondenceIndexer {
    this.tggCorrespondenceIndexer = new TggCorrespondenceIndexer(this.tggProjectionTable, hypergraph, options);
    for (const engine of this.queryEngines.values()) {
      if (engine && typeof engine.setCorrespondenceIndex === "function") {
        engine.setCorrespondenceIndex(
          this.tggCorrespondenceIndexer.hypergraph,
          this.tggCorrespondenceIndexer.slotMap,
          this.tggCorrespondenceIndexer.slotsBySymbol,
        );
      }
    }
    return this.tggCorrespondenceIndexer;
  }

  /** Incrementally synchronizes TGG correspondences across `index` when multiple languages are present. */
  public syncTggCorrespondences(
    index?: SymbolIndex,
    changedIds?: Iterable<SymbolId> | null,
    changedNames?: Iterable<string> | null,
  ): ReturnType<TggCorrespondenceIndexer["syncIndex"]> {
    const merged = index ?? this.getIndex();
    if (this.tggProjectionTable.getAllRules().length === 0) {
      return { slotCount: 0, boundSymbolCount: 0, touchedSlots: [] };
    }
    // Zero-cost fast path when workspace only contains symbols from 0 or 1 language
    let firstLang: string | undefined;
    let multiLang = false;
    for (const sym of merged.symbols.values()) {
      const l = sym.language;
      if (!l) continue;
      if (firstLang === undefined) {
        firstLang = l;
      } else if (l !== firstLang) {
        multiLang = true;
        break;
      }
    }
    if (!multiLang && this.tggCorrespondenceIndexer.slotMap.size === 0) {
      return { slotCount: 0, boundSymbolCount: 0, touchedSlots: [] };
    }
    const summary = this.tggCorrespondenceIndexer.syncIndex(
      merged,
      this.version,
      changedIds ?? undefined,
      changedNames ?? undefined,
    );
    for (const engine of this.queryEngines.values()) {
      if (engine && typeof engine.setCorrespondenceIndex === "function") {
        engine.setCorrespondenceIndex(
          this.tggCorrespondenceIndexer.hypergraph,
          this.tggCorrespondenceIndexer.slotMap,
          this.tggCorrespondenceIndexer.slotsBySymbol,
        );
      }
    }
    return summary;
  }

  /** Broadcasts merged `SymbolIndex` invalidations to every registered language `QueryEngine`. */
  public updateQueryEngines(
    uri?: string | undefined,
    changedIds?: Set<SymbolId> | null | undefined,
    structuralChangedIds?: Set<SymbolId> | null | undefined,
    changedNames?: Set<string> | null | undefined,
  ): SymbolIndex {
    this._version++;
    const merged = this.getIndex();
    this.syncTggCorrespondences(merged, changedIds, changedNames);
    if (this.queryEngines.size === 0) return merged;
    for (const engine of this.queryEngines.values()) {
      if (engine && typeof engine.setCorrespondenceIndex === "function") {
        engine.setCorrespondenceIndex(
          this.tggCorrespondenceIndexer.hypergraph,
          this.tggCorrespondenceIndexer.slotMap,
          this.tggCorrespondenceIndexer.slotsBySymbol,
        );
      }
      if (engine && typeof engine.updateIndex === "function") {
        engine.updateIndex(
          merged,
          uri,
          changedIds ?? undefined,
          structuralChangedIds ?? changedIds ?? undefined,
          changedNames ?? undefined,
        );
      }
    }
    return merged;
  }

  private notifyQueryEngines(uri: string | undefined, changedIds: Set<SymbolId>): void {
    this.updateQueryEngines(uri, changedIds, changedIds);
  }

  /** Creates a `PolyglotTransformer` for `language` if its config defines polyglot projection rules. */
  createPolyglotTransformer(language: string): PolyglotTransformer | null {
    const config = this.configs.get(language);
    if (!config?.polyglot) return null;
    return new PolyglotTransformer(config.polyglot, this.typeRegistry);
  }

  /** Projects a `PolyglotNode` from `sourceLang` into `targetLang` source text. */
  projectPolyglot(sourceLang: string, targetLang: string, node: PolyglotNode): string | null {
    const transformer = this.createPolyglotTransformer(sourceLang);
    if (!transformer) return null;
    return transformer.transform(node, targetLang);
  }

  /** Registers a `WasmQueryEngine` instance for `language`. */
  registerQueryEngine(language: string, engine: WorkspaceQueryEngineLike): void {
    this.queryEngines.set(language, engine);
    if (engine && typeof engine.setCorrespondenceIndex === "function") {
      engine.setCorrespondenceIndex(this.tggCorrespondenceIndexer.hypergraph, this.tggCorrespondenceIndexer.slotMap);
    }
    this._version++;
  }

  /** Returns the registered `WasmQueryEngine` for `language`, if any. */
  getQueryEngine(language: string): WorkspaceQueryEngineLike | undefined {
    return this.queryEngines.get(language);
  }

  /**
   * Convenience getter returning the primary registered `WasmQueryEngine`
   * (prioritizing `modelica` or `sysml2`, otherwise the first registered engine).
   */
  get queryEngine(): WorkspaceQueryEngineLike | undefined {
    return (
      this.queryEngines.get("modelica") ?? this.queryEngines.get("sysml2") ?? this.queryEngines.values().next().value
    );
  }

  /** When `true`, forces symbol IDs merged across multiple languages to be bit-prefixed with their `LanguageDomainId`. */
  public domainPartitioning = false;

  /**
   * Merges per-language `SymbolIndex` snapshots into `merged`, applying `makePolyglotSymbolId`
   * domain bit-partitioning whenever `domainPartitioning` is enabled or a `SymbolId` collision is detected.
   */
  private mergeIndices(merged: SymbolIndex, entries: [string, SymbolIndex | null][]): SymbolIndex {
    const seenIndices = new Set<SymbolIndex>();
    for (const [lang, idx] of entries) {
      if (!idx || seenIndices.has(idx)) continue;
      seenIndices.add(idx);

      const domain = getLanguageDomainId(lang);
      const mustRemap = this.domainPartitioning && domain !== LanguageDomainId.Default;

      // Check if there is an ID collision with any symbol already in merged
      let hasCollision = false;
      if (!mustRemap) {
        for (const id of idx.symbols.keys()) {
          if (merged.symbols.has(id)) {
            hasCollision = true;
            break;
          }
        }
      }

      const shouldRemap = mustRemap || hasCollision;
      const idMap = new Map<SymbolId, SymbolId>();
      const remap = (id: SymbolId): SymbolId => {
        if (!shouldRemap) return id;
        if (getSymbolDomain(id) !== 0) return id;
        let mapped = idMap.get(id);
        if (mapped === undefined) {
          mapped = makePolyglotSymbolId(domain, id);
          idMap.set(id, mapped);
        }
        return mapped;
      };

      for (const [id, entry] of idx.symbols.entries()) {
        const newId = remap(id);
        const newParentId =
          entry.parentId !== null && entry.parentId !== undefined
            ? entry.parentId === 0
              ? 0
              : remap(entry.parentId)
            : null;
        const startOff = entry.startOffset ?? 0;
        const endOff = entry.endOffset ?? 0;
        const mergedEntry: SymbolEntry = {
          ...entry,
          id: newId,
          parentId: newParentId,
          startOffset: startOff,
          endOffset: endOff,
          language: entry.language ?? lang,
        };
        merged.symbols.set(newId, mergedEntry);

        if (merged.symbolsByResource) {
          const res = mergedEntry.resourceId;
          if (res) {
            let list = merged.symbolsByResource.get(res);
            if (!list) {
              list = [];
              merged.symbolsByResource.set(res, list);
            }
            list.push(newId);
          }
          const docUri = mergedEntry.documentUri;
          if (docUri && docUri !== res) {
            let docList = merged.symbolsByResource.get(docUri);
            if (!docList) {
              docList = [];
              merged.symbolsByResource.set(docUri, docList);
            }
            docList.push(newId);
          }
        }
      }

      for (const [name, ids] of idx.byName.entries()) {
        const existing = merged.byName.get(name) || [];
        const newIds = shouldRemap ? ids.map(remap) : ids;
        merged.byName.set(name, existing.concat(newIds));
      }

      for (const [parentId, childIds] of idx.childrenOf.entries()) {
        const targetParent =
          parentId !== null && parentId !== undefined ? (parentId === 0 ? 0 : remap(parentId)) : null;
        const existing = merged.childrenOf.get(targetParent) || [];
        const newChildIds = shouldRemap ? childIds.map(remap) : childIds;
        merged.childrenOf.set(targetParent, existing.concat(newChildIds));
      }
    }
    return merged;
  }

  private readonly extractingWorkspaces = new Set<RegisteredWorkspaceLike>();

  private extractWorkspaceEntries(
    lang: string,
    ws: RegisteredWorkspaceLike,
    eager: boolean,
    out: [string, SymbolIndex | null][],
  ): void {
    if (this.isDelegatedSelf(ws) || this.extractingWorkspaces.has(ws)) return;
    if (typeof ws.getIndex === "function") {
      this.extractingWorkspaces.add(ws);
      try {
        out.push([lang, ws.getIndex({ eager })]);
      } finally {
        this.extractingWorkspaces.delete(ws);
      }
      return;
    }
    if (ws.symbols instanceof Map && ws.byName instanceof Map && ws.childrenOf instanceof Map) {
      out.push([lang, ws as SymbolIndex]);
      return;
    }
    const fileIndices = ws.fileIndices;
    if (fileIndices instanceof Map) {
      for (const fileIdx of fileIndices.values()) {
        if (fileIdx && fileIdx.symbols instanceof Map) {
          out.push([lang, fileIdx]);
        }
      }
    }
  }

  /**
   * Canonical index accessor returning the unified multi-language `SymbolIndex` across:
   * 1. Declarative DSL `indexing.builtins`
   * 2. Declarative DSL `indexing.indexFile` documents
   * 3. Registered `LanguageWorkspaceIndex` instances
   *
   * Pass `{ eager: true }` to force evaluation of any pending lazy file loaders.
   */
  getIndex(options?: { eager?: boolean | undefined }): SymbolIndex {
    const eager = options?.eager === true;
    const hasNative = this.nativeBuiltinIndices.size > 0 || this.nativeFileIndices.size > 0;

    if (!hasNative && this.workspaces.size === 0) {
      const empty: SymbolIndex = {
        symbols: new Map<SymbolId, SymbolEntry>(),
        byName: new Map<string, SymbolId[]>(),
        childrenOf: new Map<SymbolId | null, SymbolId[]>(),
        symbolsByResource: new Map<string, SymbolId[]>(),
      };
      Object.defineProperty(empty, "workspace", { value: this, enumerable: false, configurable: true, writable: true });
      return empty;
    }

    // Single-workspace zero-copy fast path when no native DSL indices or domain partitioning are active
    if (!hasNative && this.workspaces.size === 1 && !this.domainPartitioning) {
      for (const ws of this.workspaces.values()) {
        if (this.isDelegatedSelf(ws)) continue;
        const single: SymbolIndex | null =
          typeof ws.getIndex === "function"
            ? ws.getIndex({ eager })
            : ws.symbols instanceof Map
              ? (ws as SymbolIndex)
              : null;
        if (single) {
          Object.defineProperty(single, "workspace", {
            value: this,
            enumerable: false,
            configurable: true,
            writable: true,
          });
          return single;
        }
      }
    }

    let allVersioned = true;
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.version !== "number") {
        allVersioned = false;
        break;
      }
    }

    const curVer = this.version;
    if (allVersioned) {
      const cached = eager ? this.cachedIndexEager : this.cachedIndexPartial;
      if (cached && cached.version === curVer && cached.domainPartitioning === this.domainPartitioning) {
        return cached.index;
      }
    }

    const merged: SymbolIndex = {
      symbols: new Map<SymbolId, SymbolEntry>(),
      byName: new Map<string, SymbolId[]>(),
      childrenOf: new Map<SymbolId | null, SymbolId[]>(),
      symbolsByResource: new Map<string, SymbolId[]>(),
    };
    const entries: [string, SymbolIndex | null][] = [];

    for (const [lang, ws] of this.workspaces.entries()) {
      this.extractWorkspaceEntries(lang, ws, eager, entries);
    }
    for (const [lang, builtinIdx] of this.nativeBuiltinIndices.entries()) {
      entries.push([lang, builtinIdx]);
    }
    for (const rec of this.nativeFileIndices.values()) {
      entries.push([rec.language, rec.index]);
    }

    this.mergeIndices(merged, entries);
    Object.defineProperty(merged, "workspace", { value: this, enumerable: false, configurable: true, writable: true });
    Object.defineProperty(merged, "documents", {
      value: this.documents,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(merged, "tggProjectionTable", {
      value: this.tggProjectionTable,
      enumerable: false,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(merged, "tggCorrespondenceIndexer", {
      value: this.tggCorrespondenceIndexer,
      enumerable: false,
      configurable: true,
      writable: true,
    });

    if (allVersioned) {
      const snap = { version: this.version, domainPartitioning: this.domainPartitioning, index: merged };
      if (eager) {
        this.cachedIndexEager = snap;
      } else {
        this.cachedIndexPartial = snap;
      }
    }

    return merged;
  }

  /** Ensures all direct child files under `parentFQN` are indexed across all language workspaces. */
  ensureChildrenIndexed(parentFQN?: string): void {
    const dotFqn = parentFQN && parentFQN.includes("::") ? parentFQN.replace(/::/g, ".") : parentFQN;
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.ensureChildrenIndexed === "function") {
        ws.ensureChildrenIndexed(dotFqn);
      }
    }
  }

  /** Ensures all ancestor packages and files along `fqn` are indexed across all language workspaces. */
  ensureFQNIndexed(fqn: string): void {
    const dotFqn = fqn.includes("::") ? fqn.replace(/::/g, ".") : fqn;
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.ensureFQNIndexed === "function") {
        ws.ensureFQNIndexed(dotFqn);
      }
    }
  }

  /** Drains symbol IDs mutated during lazy file loading across all language workspaces. */
  takeLazyChangedIds(): { changedIds: Set<SymbolId>; structuralChangedIds: Set<SymbolId> } {
    const changedIds = new Set<SymbolId>();
    const structuralChangedIds = new Set<SymbolId>();
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.takeLazyChangedIds === "function") {
        const res = ws.takeLazyChangedIds();
        if (res) {
          for (const id of res.changedIds) changedIds.add(id);
          for (const id of res.structuralChangedIds) structuralChangedIds.add(id);
        }
      }
    }
    return { changedIds, structuralChangedIds };
  }

  /** Resolves a fully qualified name `fqn` to its defining document URI across all language workspaces. */
  getFileUriForFQN(fqn: string): string | undefined {
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.getFileUriForFQN === "function") {
        const uri = ws.getFileUriForFQN(fqn);
        if (uri) return uri;
      }
    }
    this.ensureFQNIndexed(fqn);
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.getFileUriForFQN === "function") {
        const uri = ws.getFileUriForFQN(fqn);
        if (uri) return uri;
      }
    }
    return undefined;
  }

  /** Checks whether any language workspace has unindexed lazy loaders under `parentFQN`. */
  hasPendingChildren(parentFQN?: string): boolean {
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.hasPendingChildren === "function") {
        if (ws.hasPendingChildren(parentFQN)) return true;
      }
    }
    return false;
  }

  /** Asynchronously materializes and merges the `SymbolIndex` across all registered language workspaces. */
  async getIndexAsync(): Promise<SymbolIndex> {
    for (const ws of this.workspaces.values()) {
      if (this.isDelegatedSelf(ws)) continue;
      if (typeof ws.getIndexAsync === "function") {
        await ws.getIndexAsync();
      }
    }
    return this.getIndex({ eager: true });
  }

  /** Returns a lightweight skeleton `SymbolIndex` across registered language workspaces. */
  getSkeletonIndex(): SymbolIndex {
    for (const ws of this.workspaces.values()) {
      if (!this.isDelegatedSelf(ws) && typeof ws.getSkeletonIndex === "function") {
        return ws.getSkeletonIndex();
      }
    }
    return this.getIndex({ eager: false });
  }
}
