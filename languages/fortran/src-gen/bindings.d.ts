export declare enum InputEncoding {
  UTF8 = 0,
  UTF16LE = 1,
  UTF16BE = 2,
  UTF32LE = 3,
  UTF32BE = 4,
}
/**
 * Abstract interface for interacting with the underlying WebAssembly or Native C++ runtime.
 * Provides memory read/write and parser invocation methods.
 */
export interface RuntimeAdapter {
  readU32(ptr: number): number;
  readU16(ptr: number): number;
  writeU8Array(ptr: number, data: Uint8Array): void;
  getInputBuffer(): number;
  ensureInputBuffer?(size: number): number;
  setInputEncoding?(enc: number): void;
  parse(
    oldTreePtr: number,
    editStart: number,
    editOldEnd: number,
    editNewEnd: number,
  ): number;
  getNodeFirstChild(ptr: number): number;
  getNodeNextSibling(ptr: number): number;
  getNodeType?(ptr: number): number;
}
export interface EditRange {
  startOffset: number;
  oldEndOffset: number;
  newEndOffset: number;
}
export interface Edit {
  startIndex?: number;
  oldEndIndex?: number;
  newEndIndex?: number;
  startPosition?: Point;
  oldEndPosition?: Point;
  newEndPosition?: Point;
  startByte?: number;
  oldEndByte?: number;
  newEndByte?: number;
}
export interface SemanticTokensEdit {
  start: number;
  deleteCount: number;
  data: number[];
}
export interface SemanticTokensDeltaResponse {
  resultId: number;
  edits?: SemanticTokensEdit[] | undefined;
  fullTokens?: Uint32Array | undefined;
}
/**
 * Value-Type Tree Cursor for zero-allocation, re-entrant tree traversals.
 */
export declare class WasmTreeCursor {
  private cursorPtr;
  private runtime;
  constructor(runtime: any, rootNode: number);
  /** Releases the WASM-side cursor back to the pool. The cursor must not be used afterwards. */
  dispose(): void;
  /** Returns the cursor to the pool if it is garbage-collected without an explicit dispose(). */
  private static _registry;
  reset(rootNode: number): void;
  currentNode(): number;
  currentOffset(): number;
  depth(): number;
  gotoFirstChild(): boolean;
  gotoNextSibling(): boolean;
  gotoParent(): boolean;
}
/**
 * A lightweight wrapper over a parsed AST node pointer.
 * Used internally by the Parser class to traverse the tree.
 */
export declare class ASTNode {
  private runtime;
  private ptr;
  constructor(runtime: RuntimeAdapter, ptr: number);
  /** Gets the underlying WASM pointer for this node. */
  getPtr(): number;
  /** Gets the semantic type ID of this node. */
  getTypeId(): number;
  /** Gets the first child of this node in the AST. */
  getFirstChild(): ASTNode | null;
  /** Gets the next sibling of this node in the AST. */
  getNextSibling(): ASTNode | null;
}
/**
 * The core Parser facade.
 * Orchestrates memory transfer and invokes the incremental parsing routine.
 */
export declare class Parser {
  private runtime;
  constructor(runtime: RuntimeAdapter);
  /** Sets the expected text encoding (UTF-8, UTF-16, etc.) for parsing. */
  setEncoding(encoding: InputEncoding): void;
  /**
   * Parses the given source string or byte array, optionally performing an incremental parse
   * if an old tree and edit bounds are provided.
   */
  parse(
    source: string | Uint8Array,
    oldTree?: ASTNode | null,
    editStart?: number,
    editOldEnd?: number,
    editNewEnd?: number,
  ): ASTNode | null;
  /** Reads a WASM-allocated length-prefixed string into a JavaScript string. */
  readString(ptr: number): string;
}
/**
 * The WebAssembly runtime implementation for browser and portable Node.js execution.
 * Backed by a WebAssembly linear memory buffer.
 */
export declare class WasmRuntime implements RuntimeAdapter {
  private wasmExports;
  private memory;
  private mem32;
  private mem16;
  private mem8;
  constructor(wasmExports: any, memory: WebAssembly.Memory);
  private ensureMemory;
  readU32(ptr: number): number;
  readU16(ptr: number): number;
  writeU8Array(ptr: number, data: Uint8Array): void;
  getInputBuffer(): number;
  ensureInputBuffer(size: number): number;
  setInputEncoding(enc: number): void;
  parse(
    oldTreePtr: number,
    editStart: number,
    editOldEnd: number,
    editNewEnd: number,
  ): number;
  getNodeFirstChild(ptr: number): number;
  getNodeNextSibling(ptr: number): number;
  getNodeType(ptr: number): number;
  /** Gets the imports needed to instantiate the compiled WASM module. */
  static getWasmImports(
    onTextEdit: (start: number, end: number, text: string) => void,
    getMemory: () => WebAssembly.Memory,
  ): any;
}
/**
 * The Native Addon runtime implementation for high-performance Node.js execution.
 * Proxies calls directly to the N-API module.
 */
export declare class NativeRuntime implements RuntimeAdapter {
  private nativeAddon;
  constructor(nativeAddon: any);
  readU32(ptr: number): number;
  readU16(ptr: number): number;
  writeU8Array(ptr: number, data: Uint8Array): void;
  getInputBuffer(): number;
  ensureInputBuffer(size: number): number;
  setInputEncoding(enc: number): void;
  parse(
    oldTreePtr: number,
    editStart: number,
    editOldEnd: number,
    editNewEnd: number,
  ): number;
  getNodeFirstChild(ptr: number): number;
  getNodeNextSibling(ptr: number): number;
  getNodeType(ptr: number): number;
}
export interface Position {
  line: number;
  character: number;
}
export interface Range {
  start: Position;
  end: Position;
}
export interface Diagnostic {
  range: Range;
  message: string;
  severity: number;
  code?: number | string | undefined;
  expectedTokens?: string[] | undefined;
  /** Character offset of the diagnostic start within the source text. */
  startOffset?: number | undefined;
  /** Character offset of the diagnostic end within the source text. */
  endOffset?: number | undefined;
}
export declare const SYNTAX_NAMES: string[];
export declare const LINT_MESSAGES: Record<string, string>;
export declare const LINT_SEVERITIES: Record<string, number>;
export declare const LINT_CODES: Record<string, string | number>;
export declare const EXTRAS_PATTERN: string;
export declare const FIELD_NAMES: Record<string, number>;
export declare function getFieldNameById(id: number): string | null;
export interface AstChangeListener {
  onFullReset?(newRoot: number): void;
  onNodeRetained(ptr: number, flags?: number): void;
  onNodeDeleted(ptr: number): void;
  onNodeInserted(
    ptr: number,
    typeId: number,
    typeName: string,
    pad: number,
    len: number,
    flags: number,
    children: {
      ptr: number;
      field: string | null;
      invisiblePad: number;
    }[],
  ): void;
  onNodeUpdated(
    newPtr: number,
    oldPtr: number,
    typeId: number,
    typeName: string,
    pad: number,
    len: number,
    flags: number,
    children: {
      ptr: number;
      field: string | null;
      invisiblePad: number;
    }[],
  ): void;
}
export declare function createWasmImports(grammar: any, facade: LspFacade): any;
/**
 * The Language Server Protocol Facade.
 *
 * Provides a high-level API over the WebAssembly runtime for IDE integration,
 * managing memory buffer synchronization, incremental parsing, and diagnostic translation.
 */
export declare class LspFacade {
  syntaxNames: string[];
  fieldNames: Record<string, number>;
  lintMessages: Record<string, any>;
  lintSeverities: Record<string, number>;
  private _idToFieldName;
  getFieldNameById(id: number): string | null;
  extrasRegex: RegExp;
  private wasmMemory;
  private _u32View;
  private _u16View;
  /** Returns a Uint32Array over linear memory, reallocated only when `memory.grow` replaces the buffer. */
  private _u32;
  /** Returns a Uint16Array over linear memory, reallocated only when `memory.grow` replaces the buffer. */
  private _u16;
  exports: any;
  lastAstRoot: number;
  private _cachedLineStarts;
  private documentRoots;
  private documentVersions;
  private _uriToFileId;
  private _fileIdToUri;
  private _nextFileId;
  private _idleTimer;
  private _maxMemoryQuotaBytes;
  private _maxDocChunks;
  private _docBaselineChunks;
  private _lastInputBufferUri;
  private _lastInputBufferLength;
  /**
   * Retrieves or assigns a stable numeric fileId for a given URI.
   */
  getFileId(uri: string): number;
  /**
   * Returns true if a character matches the grammar's `extras` definition (whitespace/trivia).
   * Line breaks (\n, \r) are excluded so diagnostic ranges stay pinned to their line.
   */
  isExtraChar(ch: string): boolean;
  /**
   * Retrieves an interned string path from the WASM linear memory string pool.
   */
  getStringFromPool(id: number): string;
  private _childTailCache;
  /** Reusable WASM buffer for `TextEditRange` arrays passed to `parseWithEdits`. */
  private _editsScratchPtr;
  private _editsScratchCapacity;
  private currentInputLength;
  readonly rootSourceCode: Map<number, string>;
  readonly uriSourceCode: Map<string, string>;
  constructor(wasmMemoryOrInstance: any, exports?: any);
  /**
   * Retrieves the AST root for a specific document URI or numeric fileId (or the default/active document).
   */
  getDocumentRoot(uriOrFileId?: string | number): number;
  /**
   * Registers/updates the AST root for a specific document URI.
   */
  setDocumentRoot(uri: string, rootPtr: number, version?: number): void;
  /**
   * Closes a document, unregistering its root from GC and triggering compaction.
   */
  removeDocument(uri: string): void;
  isCharOffsetKernel(): boolean;
  /**
   * Loads document text into the WASM input buffer without triggering a parse.
   * This ensures that subsequent calls to `getDiagnostics`, `getSemanticTokens`, or CST inspection
   * read the correct source characters even if another document was parsed in the interim.
   */
  loadSource(text: string): void;
  /**
   * Returns all active document roots across open files in the workspace.
   */
  getAllDocumentRoots(): number[];
  /**
   * Schedules a generational sweep/compaction pass.
   * Trigger 1: Quiescence / Idle Timer (1500ms debounce).
   */
  scheduleCompaction(immediate?: boolean): void;
  /**
   * Trigger 2: Checks if live allocated arena memory exceeds high-water mark quota.
   */
  checkMemoryQuota(): void;
  /**
   * Reclaims WASM slab arenas for closed/stale documents and resets parser
   * generations cleanly once all open document roots have been closed.
   */
  gcCompact(): void;
  private _readInputBufferString;
  /** Resets the internal parser state and clears all cached data. */
  resetParser(): void;
  getInputEncoding(): number;
  setParserConfig(
    enableBranchA1: boolean,
    enableBranchB: boolean,
    enableBranchC: boolean,
    enableIslandMode?: boolean,
    enableMultiFile?: boolean,
  ): void;
  /**
   * Applies a single incremental edit to the WASM memory buffer and triggers a reparse.
   *
   * @param changeText - The new text being inserted.
   * @param rangeOffset - The UTF-16 character offset where the edit begins.
   * @param rangeLength - The number of UTF-16 characters being replaced.
   * @param newTotalLength - The new total length of the document in UTF-16 characters.
   */
  parseIncremental(
    changeText: string,
    rangeOffset: number,
    rangeLength: number,
    newTotalLength: number,
    uri?: string,
  ): number;
  private _hasTopLevelErrors;
  /**
   * Applies a batch of incremental edits to the WASM memory buffer, coalescing the bounding box
   * and triggering a single reparse to minimize overhead.
   */
  parseIncrementalBatch(
    edits: {
      text: string;
      rangeOffset: number;
      rangeLength: number;
    }[],
    newTotalLength: number,
    uri?: string,
  ): number;
  /**
   * Incrementally patches the lineStarts array after an edit.
   * Instead of rescanning the entire buffer (O(N)), this:
   * 1. Keeps line starts before the edit unchanged
   * 2. Removes line starts within the deleted range
   * 3. Inserts new line starts for newlines in the inserted text
   * 4. Shifts line starts after the edit by the byte delta
   * Complexity: O(edit_size + affected_lines), typically O(1) for single-char edits.
   */
  private _updateLineStarts;
  /**
   * Scans the current WASM input buffer and calculates all line start offsets.
   * This is cached and only recalculated when the cache is invalidated by edits.
   */
  getLineStarts(): Uint32Array;
  /**
   * Performs a binary search on the cached line starts to map a linear offset
   * to a line and character position (LSP format).
   */
  offsetToPos(offset: number, lineStarts: Uint32Array): Position;
  /**
   * Maps a line and character position to a linear offset.
   */
  posToOffset(line: number, character: number, lineStarts: Uint32Array): number;
  /**
   * Retrieves syntax and semantic diagnostics from the WASM parser.
   *
   * This bridges the gap between the compact struct-of-arrays representation
   * returned by WASM and the object-oriented LSP `Diagnostic` array.
   * Complex diagnostics with contextual formatting strings (e.g. "Expected '}' but got {0}")
   * are resolved by extracting the underlying text from the source buffer.
   */
  getDiagnostics(
    astRoot: number,
    rangeStart?: number,
    rangeEnd?: number,
    sourceCode?: string,
  ): Diagnostic[];
  private _loadSourceForAst;
  private _readSemanticTokensFromBuffer;
  /**
   * Retrieves semantic tokens for syntax highlighting.
   * Returns a raw `Uint32Array` mapped directly from WASM memory for speed.
   * Array layout is: [byteStart, byteLen, tokenTypeId, bitmask] repeating.
   */
  getSemanticTokens(astRoot: number, sourceCode?: string): Uint32Array;
  /**
   * Retrieves semantic tokens restricted to the character range `[rangeStart, rangeEnd)`.
   * Returns a raw `Uint32Array` mapped directly from WASM memory for speed.
   * Array layout is: [byteStart, byteLen, tokenTypeId, bitmask] repeating.
   */
  getSemanticTokensRange(
    astRoot: number,
    rangeStart: number,
    rangeEnd: number,
    sourceCode?: string,
  ): Uint32Array;
  /**
   * Retrieves semantic tokens delta edits (LSP 3.16+ textDocument/semanticTokens/full/delta).
   */
  getSemanticTokensDelta(
    astRoot: number,
    prevResultId: number,
  ): SemanticTokensDeltaResponse;
  /**
   * Compares oldTree and newTree to compute the precise modified character spans (ts_tree_get_changed_ranges equivalent).
   */
  getChangedRanges(
    oldTree: number,
    newTree: number,
  ): {
    start: number;
    end: number;
    startOffset: number;
    endOffset: number;
  }[];
  /**
   * Instantiates a new value-type TreeCursor rooted at rootNode.
   */
  createTreeCursor(rootNode: number): WasmTreeCursor;
  /** Retrieves a list of collapsable folding ranges from the parsed syntax tree. */
  getFoldingRanges(astRoot: number): {
    start: Position;
    end: Position;
    kind?: "comment" | "imports" | "region";
    defaultCollapsed?: boolean;
  }[];
  /** Retrieves 1-based Monaco FoldingRange entries from the parsed syntax tree. */
  getMonacoFoldingRanges(astRoot: number): {
    start: number;
    end: number;
    kind?: "comment" | "imports" | "region";
  }[];
  /** Extracts document symbols (e.g. classes, functions) for the document outline view. */
  getDocumentSymbols(astRoot: number): {
    start: Position;
    end: Position;
    startOffset: number;
    endOffset: number;
    typeId: number;
    nodePtr: number;
  }[];
  private getEncodingDiv;
  /** Locates the definition of the symbol at the given character offset. */
  getDefinition(
    astRoot: number,
    targetOffset: number,
  ): {
    fileId: number;
    start: number;
    end: number;
  } | null;
  /** Locates all references to the symbol at the given character offset across registered workspace files. */
  getReferences(
    astRoot: number,
    targetOffset: number,
  ): {
    fileId: number;
    start: number;
    end: number;
  }[];
  /**
   * Generic Completion Context Query.
   * Inspects CST around cursorOffset and returns target expression and replacement range.
   */
  getCompletionContext(
    astRoot: number,
    cursorOffset: number,
  ): {
    hasTarget: boolean;
    targetText: string;
    targetRange: {
      start: number;
      end: number;
    };
    replaceRange: {
      start: number;
      end: number;
    };
  } | null;
  /** Extracts 2D diagram nodes, ports, spatial positions, and edges for visual modeling. */
  getDiagramData(
    astRoot: number,
    _projectionId?: number,
  ): {
    nodes: any[];
    edges: any[];
  };
  /** Applies visual diagram actions directly to the Arena AST and returns updated document text. */
  applyDiagramEdits(actions: any[]): {
    text: string;
    edits: any[];
  };
  /** Returns current allocated heap bytes in the WASM linear memory arena. */
  getMemoryUsage(): number;
  /** Registers a document AST root for multi-file workspace LSP operations. */
  registerDocument(fileId: number, astRoot: number): void;
  /** Unregisters a document AST root. */
  unregisterDocument(fileId: number): void;
  /** Clears all registered multi-file document AST roots. */
  clearDocuments(): void;
  /** Evicts a document's full AST from the Tier 2 arena while preserving Tier 1 stubs. */
  evictDocumentAst(fileId: number): void;
  /** Sets the maximum per-document AST chunk count before compacting on reparse. */
  setMaxDocChunks(maxChunks: number): void;
  /** Returns the number of AST arena chunks currently allocated to a document. */
  getDocumentChunkCount(uriOrFileId: string | number): number;
  private _shouldCompactDocument;
  private _recordDocBaselineChunks;
  private _compactDocumentBeforeReparse;
  /** Hashes a string using FNV-1a algorithm matching WASM string hash. */
  hashString(str: string): number;
  allocMem(bytes: number): number;
  private _strScratchPtr;
  private _strScratchCapacity;
  allocStringInArena(str: string): number;
  /** Registers a declaration stub into the persistent Tier 1 index. */
  registerStub(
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
  /** Registers an enclosing parent FQN for a given fileId. */
  registerFileParentFQN(fileId: number, parentFQN: string): void;
  /** Binds an FQN string to a specific stub ID. */
  bindFqnStub(fqn: string, stubId: number): void;
  /** Stitches a child stub to its parent package using the parent FQN string. */
  stitchParentFQN(childStubId: number, parentFQN: string): number;
  /** Clears all Tier 1 stubs for a specific fileId or all files if fileId === 0. */
  clearFileStubs(fileId?: number): void;
  /** Alias for clearFileStubs. */
  clearStubs(fileId?: number): void;
  /** Finds all stub symbols matching a name string across the workspace. */
  findStubsByName(name: string): {
    fileId: number;
    symbolId: number;
    parentSymbolId: number;
    kind: number;
    flags: number;
    nameHash: number;
    startOffset: number;
    endOffset: number;
    merkleLow?: number | undefined;
    merkleHigh?: number | undefined;
  }[];
  /** Finds all stub symbols matching a name string using WASM SIMD 128-bit vector search. */
  findStubsByNameSIMD(
    name: string,
    preferredFileId?: number,
  ): {
    fileId: number;
    symbolId: number;
    parentSymbolId: number;
    kind: number;
    flags: number;
    nameHash: number;
    startOffset: number;
    endOffset: number;
    merkleLow?: number | undefined;
    merkleHigh?: number | undefined;
  }[];
  /** Queries all symbols for a given fileId (fast LSP document symbol outline). */
  getFileSymbols(fileId: number): {
    fileId: number;
    symbolId: number;
    parentSymbolId: number;
    kind: number;
    flags: number;
    nameHash: number;
    startOffset: number;
    endOffset: number;
    merkleLow?: number | undefined;
    merkleHigh?: number | undefined;
  }[];
  /** Queries child stub symbols for a parent symbol ID. */
  getStubChildren(parentSymbolId: number): {
    fileId: number;
    symbolId: number;
    parentSymbolId: number;
    kind: number;
    flags: number;
    nameHash: number;
    startOffset: number;
    endOffset: number;
    merkleLow?: number | undefined;
    merkleHigh?: number | undefined;
  }[];
  /** Returns total number of registered stub symbols. */
  getStubCount(): number;
  /** Exports Tier 1 stub store and string arena to a Uint8Array binary snapshot. */
  exportStubBinary(): Uint8Array;
  /** Imports Tier 1 stub store and string arena from a binary snapshot. */
  importStubBinary(buffer: Uint8Array): boolean;
  /** Restores Tier 1 stub store from a binary snapshot and returns the restored stub count. */
  restoreStubBinary(buffer: Uint8Array): number;
  /** Bulk registers raw uint32 stub records from worker threads. */
  bulkRegisterStubs(payload: Uint32Array): number;
  /** Indexes all stubs into the Dex-style trigram inverted search map. */
  indexTrigrams(): number;
  /** Dex-style Sub-Millisecond Fuzzy Symbol Search across all indexed stubs in the workspace. */
  fuzzyFindSymbols(
    query: string,
    maxResults?: number,
  ): {
    stubId: number;
    fileId: number;
    kind: number;
    flags: number;
    nameHash: number;
    startOffset: number;
    endOffset: number;
    score: number;
  }[];
  /** Shifts byte offsets in-place across all stubs in a file after an interior edit. */
  shiftStubByteOffsets(
    fileId: number,
    fromByte: number,
    deltaBytes: number,
  ): number;
  /** Gets or looks up an incremental Salsa 3.0 query node. */
  queryGetNode(
    queryType: number,
    arg1: number,
    arg2?: number,
    arg3?: number,
    arg4?: number,
  ): number;
  /** Allocates a new incremental Salsa 3.0 query node. */
  queryAllocNode(
    queryType: number,
    arg1: number,
    arg2?: number,
    arg3?: number,
    arg4?: number,
  ): number;
  /** Invalidates a query node and cascades dirtying to all subscribers. */
  queryInvalidate(queryNodePtr: number): void;
  /** Gets the cached result value of a query node. */
  queryGetValue(queryNodePtr: number): number;
  /** Sets the cached result value of a query node. */
  querySetValue(queryNodePtr: number, val: number): void;
  /** Gets the cached revision of a query node. */
  queryGetRevision(queryNodePtr: number): number;
  /** Sets the cached revision of a query node. */
  querySetRevision(queryNodePtr: number, rev: number): void;
  /** Gets the cached result Merkle low 32-bits. */
  queryGetMerkleLow(queryNodePtr: number): number;
  /** Gets the cached result Merkle high 32-bits. */
  queryGetMerkleHigh(queryNodePtr: number): number;
  /** Sets the cached result Merkle 64-bit hash. */
  querySetMerkle(queryNodePtr: number, low: number, high: number): void;
  /** Establishes a directed dependency edge from parent to target query. */
  queryAddDependency(parentPtr: number, targetPtr: number): void;
  /** Gets the global database revision counter. */
  queryGetGlobalRevision(): number;
  /** Increments the global database revision counter. */
  queryIncrementRevision(): void;
  /** Registers a negative dependency: records that a query failed because a symbol name was missing. */
  salsaRegisterNegativeDependency(queryPtr: number, name: string): void;
  /** Invalidates queries waiting for a symbol name when that symbol is introduced. */
  salsaInvalidateNegativeDependencies(name: string): number;
  /** Performs O(1) Merkle backdating on a query result. Returns true if semantically identical. */
  salsaBackdateQuery(
    nodePtr: number,
    newMerkleLow: number,
    newMerkleHigh: number,
  ): boolean;
  /** Gets the version counter for a language in the polyglot arena. */
  polyglotGetLangVersion(arenaPtr: number, langId: number): number;
  /** Increments the version counter for a language in the polyglot arena. */
  polyglotIncrementLangVersion(arenaPtr: number, langId: number): number;
  /** Checks if a language version has changed since snapshotVersion. */
  polyglotHasLangChanged(
    arenaPtr: number,
    langId: number,
    snapshotVersion: number,
  ): boolean;
  /** Returns the number of declarative MCP tools registered in WASM. */
  mcpGetToolCount(): number;
  /** Returns the DJB2 name hash for an MCP tool index. */
  mcpGetToolNameHash(index: number): number;
  /** Dispatches an MCP tool call directly in WASM linear memory. */
  mcpDispatchTool(
    toolIndex: number,
    arg1?: number,
    arg2?: number,
    arg3?: number,
  ): number;
  /** Returns the pointer to the MCP result output buffer in WASM linear memory. */
  mcpGetOutputBuffer(): number;
  /** Returns the length of the MCP result output buffer in bytes. */
  mcpGetOutputLength(): number;
  /** Reads the MCP output buffer as a UTF-8 string. */
  mcpGetOutputText(): string;
  /** Adds an OWL 2 axiom to the indexed WASM ontology store. */
  addOntologyAxiom(
    axiomType: number,
    sourceLangId: number,
    subject: string | number,
    predicate?: string | number,
    object?: string | number,
    flags?: number,
    extra?: number,
  ): number;
  /** Evaluates transitive SubClassOf subsumption directly in WASM memory. */
  isSubClassOf(subClass: string, superClass: string): boolean;
  /** Evaluates if two classes are disjoint (directly or through superclasses). */
  areDisjoint(class1: string, class2: string): boolean;
  /** Evaluates if an individual is an instance of a class (directly or through subclass inference). */
  isInstanceOf(individual: string, className: string): boolean;
  /** Computes the transitive closure of reachable nodes along a property from a source individual. */
  getTransitiveClosure(property: string, source: string): number[];
  /** Computes the transitive closure with traversal path edges. */
  getTransitiveClosureWithPath(
    property: string,
    source: string,
  ): {
    reachable: number[];
    path: {
      subject: number;
      object: number;
    }[];
  };
  /** Explains why a subsumption holds by returning the chain of justifying axioms. */
  explainSubsumption(
    subClass: string,
    superClass: string,
  ): {
    axiomType: number;
    sourceLangId: number;
    subjectHash: number;
    predicateHash: number;
    objectHash: number;
    flags: number;
  }[];
  /** Audits global ontology consistency, returning conflicting axioms if inconsistent. */
  checkConsistency(): {
    isConsistent: boolean;
    conflictingAxioms: {
      axiomType: number;
      sourceLangId: number;
      subjectHash: number;
      predicateHash: number;
      objectHash: number;
      flags: number;
    }[];
    explanation?: string | undefined;
  };
  /** Classifies an individual, returning direct types and all transitive types. */
  classifyIndividual(individual: string): {
    directTypes: number[];
    allTypes: number[];
  };
  /** Returns all taxonomy nodes from the ontology. */
  getTaxonomy(): {
    classHash: number;
    directSuperClasses: number[];
    directSubClasses: number[];
    equivalentClasses: number[];
  }[];
  computeOntologyIntervalIndex(): void;
  evaluateOntologyPropertyPath(
    propertyName: string,
    pathOp: number,
    stepPropertyName2: string,
    sourceName: string,
  ): number[];
  saturateOntologyELRules(): number;
  /** Queries indexed triples via SPO / POS / OSP pattern matching in WASM memory. */
  queryOntologyTriples(
    subjectPattern?: string,
    predicatePattern?: string,
    objectPattern?: string,
  ): {
    axiomType: number;
    sourceLangId: number;
    subjectHash: number;
    predicateHash: number;
    objectHash: number;
    flags: number;
  }[];
  /** Returns total asserted OWL 2 axioms in the store. */
  getOntologyAxiomCount(): number;
  /** Retracts an axiom by ID in WASM memory using DRed over-deletion and rederivation. */
  retractOntologyAxiom(axiomId: number): number;
  /** Applies an incremental delta of additions and retractions in WASM linear memory. */
  applyOntologyDelta(
    adds: {
      axiomType: number;
      sourceLangId?: number | undefined;
      subject: string;
      predicate?: string | undefined;
      object?: string | undefined;
      flags?: number | undefined;
    }[],
    retractions: {
      axiomType: number;
      subject: string;
      predicate?: string | undefined;
      object?: string | undefined;
    }[],
  ): number;
  /** Saturates functional object properties and unifies individual equivalence classes. */
  saturateFunctionalOntology(): number;
  /** Isolates a Minimal Unsatisfiable Subset (MUS) using QuickXplain in WASM linear memory. */
  quickXplainOntology(): {
    axiomType: number;
    sourceLangId: number;
    subjectHash: number;
    predicateHash: number;
    objectHash: number;
    flags: number;
  }[];
  /** Enumerates all minimal unsatisfiable subsets using Reiter's Hitting Set Tree (HST). */
  allMusOntology(maxCores?: number): number[][];
  /** Clears the WASM ontology store and inverted indices. */
  clearOntology(): void;
  /** Runs the full hybrid interleaved fixpoint cycle in WASM memory. */
  runHybridFixpoint(): number;
  /** Validates advanced OWL 2 / SHACL constraints (asymmetry, irreflexivity, disjoint properties). */
  validateAdvancedConstraints(): {
    subjectHash: number;
    predicateHash: number;
    objectHash: number;
  }[];
  /** Runs Tier 2 WASM Tableau Engine for disjunctive and complex proofs. */
  runTableauSubsumption(subClassName: string, superClassName: string): boolean;
  /** Projects all indexed declaration stubs into OWL 2 axioms. */
  projectStubsToOntology(sourceLangId: number): number;
  /** Projects synthetic symbol with conflict deduplication against real declarations. */
  projectSyntheticSymbol(
    fileId: number,
    symbolId: number,
    parentSymbolId: number,
    kind: number,
    name: string,
    parentFqn?: string,
  ): number;
  /** Creates an arena-native flattener attached to a DaeBuilder. */
  createFlattener(daePtr: number): number;
  /** Flattens an AST class definition into DAE variables and equations. */
  flattenerFlattenClass(flattenerPtr: number, classNodePtr: number): number;
  /** Adds a connector connection equation to the flattener. */
  flattenerAddConnection(
    flattenerPtr: number,
    p1VarId: number,
    p2VarId: number,
    isFlow: boolean,
    isBoundary?: boolean,
  ): number;
  /** Finalizes connection graphs and synthesizes zero-sum flow equations. */
  flattenerFinalizeConnections(flattenerPtr: number): number;
  /** Creates a modification environment in WASM linear memory. */
  flattenerCreateEnv(parentPtr?: number): number;
  /** Binds a parameter override into the modification environment. */
  flattenerEnvBind(
    envPtr: number,
    keyHash: number,
    valExprId: number,
    isFinal?: boolean,
    isEach?: boolean,
  ): void;
  /** Looks up a parameter override in the modification environment. */
  flattenerEnvLookup(envPtr: number, keyHash: number): number;
  /** Executes a named in-DSL compilation pipeline (e.g. 'flatten') in WebAssembly. */
  runPipeline(pipelineName: string, rootNode?: number): number;
  /** Evaluates built-in trigonometric and elementary functions in WASM. */
  mathSin(x: number): number;
  mathCos(x: number): number;
  mathTan(x: number): number;
  mathSqrt(x: number): number;
  mathExp(x: number): number;
  mathLog(x: number): number;
  /** Evaluates CSG sphere Signed Distance Function in WASM. */
  csgSdfSphere(px: number, py: number, pz: number, r: number): number;
  /** Evaluates CSG box Signed Distance Function in WASM. */
  csgSdfBox(
    px: number,
    py: number,
    pz: number,
    hx: number,
    hy: number,
    hz: number,
  ): number;
  /** CSG Boolean Operations. */
  csgOpUnion(d1: number, d2: number): number;
  csgOpIntersect(d1: number, d2: number): number;
  csgOpDifference(d1: number, d2: number): number;
  /** Simplifies an algebraic expression using CAS rewrite rules and constant folding in WASM. */
  casSimplify(daePtr: number, exprId: number): number;
  /** Computes the exact symbolic derivative d(expr) / d(varId) in WASM. */
  casDifferentiate(daePtr: number, exprId: number, targetVarId: number): number;
  /** Creates an Automatic Differentiation Tape instance in WASM. */
  createAdTape(): number;
  /** Pushes an elementary operation node to the AD tape. */
  tapePushOp(
    tapePtr: number,
    op: number,
    left: number,
    right: number,
    val: number,
  ): number;
  /** Runs the reverse-mode AD pass backwards from rootNode. */
  tapeBackward(tapePtr: number, rootNode: number): void;
  /** Retrieves the accumulated gradient for a node on the AD tape. */
  tapeGetGrad(tapePtr: number, nodeIdx: number): number;
  /** Resets the AD tape for the next evaluation pass. */
  tapeReset(tapePtr: number): void;
  /** Creates a fast snapshot checkpoint of the arena allocation state. */
  createArenaSnapshot(): number;
  /** Restores the arena allocation state to a previous snapshot checkpoint. */
  restoreArenaSnapshot(snapshotPtr: number): void;
  /** Formats/unparses the document AST using zero-GC AssemblyScript formatting rules. */
  formatDocument(astRoot: number, preserveFormatting?: boolean): string;
  /** Reads a WASM-allocated length-prefixed UTF-16 string into a JavaScript string. */
  readWasmString(ptr: number): string;
  /** Retrieves available compiler pipelines that can be executed. */
  getPipelines(): {
    id: string;
    label: string;
    target: string;
  }[];
  /** Executes a specific compiler pipeline by its ID. */
  executePipeline(astRoot: number, pipelineId: string): any;
  private _lastDiagBinaryLength;
  /**
   * Read error ranges from the already-populated binary buffer without
   * calling lsp_getDiagnostics again. Only valid after getDiagnostics().
   */
  private readCachedErrorRanges;
  /**
   * Traverses the AST and returns a string representation in Lisp-like S-Expressions.
   * Useful for debugging syntax trees and writing test expectations.
   */
  getAstSExpr(astRoot: number, verbose?: boolean): string;
  /**
   * Traverses the AST and returns an array of HTML strings representing the tree structure.
   * Used for the visual AST inspector.
   */
  getAstHtml(astRoot: number): string[];
  private astListeners;
  addAstChangeListener(listener: AstChangeListener): void;
  /**
   * Appends a child to a parent node in O(1) using a JS-side tail pointer cache.
   * Falls back to the WASM ast_appendChild if the cache misses or the export is unavailable.
   */
  appendChild(parentPtr: number, childPtr: number): void;
  /**
   * Performs a full non-incremental parse of the given text buffer.
   * Used as a fallback or for initial parsing.
   */
  parse(
    text: string,
    editStartOrEdits?: number | EditRange[],
    editOldEnd?: number,
    editNewEnd?: number,
    uri?: string,
    oldRoot?: number,
  ): number;
  /**
   * Compares two ASTs generated before and after an edit, and emits
   * a minimal sequence of insertion, deletion, and update events.
   *
   * This bridges the gap between tree-sitter's internal incremental parsing state
   * and higher-level tooling (like the LSP reasoner) that needs to know exactly
   * what semantic nodes changed.
   */
  walkAstDiff(
    oldRoot: number,
    newRoot: number,
    listener: AstChangeListener,
  ): void;
}
export interface Point {
  row: number;
  column: number;
}
/**
 * A Tree-sitter compatible facade for a ModelScript AST Node.
 * Supports zero-copy traversal, field queries, positional lookups,
 * and standard Tree-sitter inspection methods.
 */
export declare class SyntaxNode {
  readonly tree: Tree;
  readonly ptr: number;
  readonly _startOffset: number;
  readonly parent: SyntaxNode | null;
  readonly _cachedPad: number;
  readonly _cachedLen: number;
  readonly _cachedTypeId: number;
  private _cachedChildren;
  private _cachedNamedChildren;
  private _cachedText;
  _fieldId: number;
  _nextSibling: SyntaxNode | null | undefined;
  _prevSibling: SyntaxNode | null | undefined;
  _nextNamedSibling: SyntaxNode | null | undefined;
  _prevNamedSibling: SyntaxNode | null | undefined;
  constructor(
    tree: Tree,
    ptr: number,
    _startOffset: number,
    parent: SyntaxNode | null,
    _cachedPad: number,
    _cachedLen: number,
    _cachedTypeId: number,
    fieldId?: number,
  );
  /** Unique integer ID for this node (pointer address). */
  get id(): number;
  /** Gets the semantic type name of this node (e.g., 'ModelicaClassDefinition'). */
  get type(): string;
  /** Numeric type identifier for this node. */
  get typeId(): number;
  /** Grammar type identifier matching typeId. */
  get grammarId(): number;
  /** Semantic grammar type name. */
  get grammarType(): string;
  /** Gets the lower 32 bits of the subtree's 64-bit FNV-1a Merkle hash (computed lazily if deferred). */
  get merkleLow(): number;
  get merkleHigh(): number;
  get text(): string;
  /**
   * The encoding divisor to convert raw WASM byte offsets to character offsets.
   * UTF-16 (encoding 1 or 2) → div 2; UTF-32 (encoding 3 or 4) → div 4; else 1.
   * Cached per-access via the facade; the encoding never changes mid-session.
   */
  private get _encodingDiv();
  /** The start character offset of this node within the source text. */
  get startOffset(): number;
  /** The end character offset of this node within the source text. */
  get endOffset(): number;
  /** The start character index of the node. Alias for {@link startOffset}. */
  get startIndex(): number;
  /** The end character index of the node. Alias for {@link endOffset}. */
  get endIndex(): number;
  /** The start byte offset of this node within the UTF-8 source text. */
  get startByte(): number;
  /** The end byte offset of this node within the UTF-8 source text. */
  get endByte(): number;
  /**
   * Returns true if this node was inserted by the parser to recover from a syntax error.
   */
  get isMissing(): boolean;
  /** Returns true if this node is an extra token (comment/whitespace). */
  get isExtra(): boolean;
  /** Returns true if this node has been edited. */
  get hasChanges(): boolean;
  /** The parse state of the node. */
  get parseState(): number;
  /** The next parse state of the node. */
  get nextParseState(): number;
  /** The line and column where this node starts. */
  get startPosition(): Point;
  /** The line and column where this node ends. */
  get endPosition(): Point;
  /**
   * Returns a list of all visible child nodes by walking the WASM sibling linked list.
   * Recursively flattens invisible nodes (e.g., anonymous sequences) into their parents.
   */
  get children(): SyntaxNode[];
  /** Gets all named children (excluding anonymous tokens and punctuation). */
  get namedChildren(): SyntaxNode[];
  /** Gets the number of children the node has. */
  get childCount(): number;
  /** Gets the number of named children the node has. */
  get namedChildCount(): number;
  /** Gets the first child of the node. */
  get firstChild(): SyntaxNode | null;
  /** Gets the last child of the node. */
  get lastChild(): SyntaxNode | null;
  /** Gets the first named child of the node. */
  get firstNamedChild(): SyntaxNode | null;
  /** Gets the last named child of the node. */
  get lastNamedChild(): SyntaxNode | null;
  /** Gets the next sibling of the node. */
  get nextSibling(): SyntaxNode | null;
  /** Gets the previous sibling of the node. */
  get previousSibling(): SyntaxNode | null;
  /** Gets the next named sibling of the node. */
  get nextNamedSibling(): SyntaxNode | null;
  /** Gets the previous named sibling of the node. */
  get previousNamedSibling(): SyntaxNode | null;
  /** Gets the child at the specified index. */
  child(index: number): SyntaxNode | null;
  /** Gets the named child at the specified index. */
  namedChild(index: number): SyntaxNode | null;
  /** Finds the first child whose endIndex is greater than the given index. */
  firstChildForIndex(index: number): SyntaxNode | null;
  /** Finds the first named child whose endIndex is greater than the given index. */
  firstNamedChildForIndex(index: number): SyntaxNode | null;
  /**
   * Helper that tests if this node or its WASM subtree contains targetPtr.
   */
  containsPtr(targetPtr: number): boolean;
  /**
   * Looks up a child node by numeric field ID.
   */
  childForFieldId(fieldId: number): SyntaxNode | null;
  /**
   * Looks up a named field on this node and returns the corresponding child syntax node.
   */
  childForFieldName(name: string): SyntaxNode | null;
  /**
   * Returns all child nodes matching the given numeric field ID (e.g. for repeated fields).
   */
  childrenForFieldId(fieldId: number): SyntaxNode[];
  /**
   * Returns all child nodes matching the given field name.
   */
  childrenForFieldName(name: string): SyntaxNode[];
  /**
   * Returns the field name associated with a child at childIndex.
   */
  fieldNameForChild(childIndex: number): string | null;
  /**
   * Returns the field name associated with a named child at namedChildIndex.
   */
  fieldNameForNamedChild(namedChildIndex: number): string | null;
  /** Extracts the source code text for a specific child field. */
  childText(name: string): string;
  /** Returns true if the node is a named (non-anonymous) node. */
  get isNamed(): boolean;
  private _cachedHasError;
  /** Evaluates whether this node or any of its descendants has a syntax error. */
  private _computeHasError;
  /**
   * Returns true if the node or any of its descendants represents a syntax error.
   * Defined as a getter property that can also be called as a method (node.hasError())
   * for backward compatibility with tests and callers expecting either signature.
   */
  get hasError(): boolean;
  /** Returns true if this node itself represents a syntax error. */
  get isError(): boolean;
  /** Finds the smallest syntax node covering the character range [start, end]. */
  descendantForIndex(
    start: number,
    end?: number,
    visited?: Set<number>,
  ): SyntaxNode | null;
  /** Finds the smallest named syntax node covering the character range [start, end]. */
  namedDescendantForIndex(start: number, end?: number): SyntaxNode | null;
  /** Finds the smallest syntax node covering the given Point range. */
  descendantForPosition(start: Point, end?: Point): SyntaxNode | null;
  /** Finds the smallest named syntax node covering the given Point range. */
  namedDescendantForPosition(start: Point, end?: Point): SyntaxNode | null;
  /** Finds all descendants of the given type name(s). */
  descendantsOfType(
    types: string | string[],
    start?: Point,
    end?: Point,
  ): SyntaxNode[];
  /** Finds the closest ancestor node (or self) matching the given type(s). */
  closest(types: string | string[]): SyntaxNode | null;
  /** Generates the canonical S-expression string representation for this node. */
  toString(): string;
  /** Returns true if this node is equal to other. */
  equals(other: SyntaxNode | null | undefined): boolean;
  /** Gets the total count of all recursive descendant nodes. */
  get descendantCount(): number;
  /**
   * Get the immediate child that contains the given descendant node.
   * Note that this returns the descendant itself if it is an immediate child.
   */
  childWithDescendant(descendant: SyntaxNode): SyntaxNode | null;
  /** Creates a stateful TreeCursor for traversing the tree starting at this node. */
  walk(): TreeCursor;
}
/**
 * A Tree-sitter compatible stateful cursor for efficiently walking the syntax tree.
 */
export declare class TreeCursor {
  private stack;
  private current;
  constructor(node: SyntaxNode);
  get nodeType(): string;
  get nodeTypeId(): number;
  get nodeIsNamed(): boolean;
  get nodeIsMissing(): boolean;
  get nodeStateId(): number;
  get currentDescendantIndex(): number;
  get nodeText(): string;
  get currentNode(): SyntaxNode;
  get startIndex(): number;
  get endIndex(): number;
  get startPosition(): Point;
  get endPosition(): Point;
  get currentFieldName(): string | null;
  get currentFieldId(): number;
  get currentDepth(): number;
  get isMissing(): boolean;
  reset(node: SyntaxNode): void;
  resetTo(cursor: TreeCursor): void;
  gotoFirstChild(): boolean;
  gotoLastChild(): boolean;
  gotoFirstChildForIndex(index: number): boolean;
  gotoFirstChildForPosition(position: Point): boolean;
  gotoNextSibling(): boolean;
  gotoPreviousSibling(): boolean;
  gotoParent(): boolean;
  gotoDescendant(goalDescendantIndex: number): void;
}
/**
 * Represents the root of a parsed syntax tree.
 */
export declare class Tree {
  readonly facade: LspFacade;
  readonly rootPtr: number;
  readonly sourceCode: string;
  lineStarts: number[];
  readonly _encoding: number;
  readonly _encMult: number;
  private _mem32;
  get mem32(): Uint32Array;
  constructor(facade: LspFacade, rootPtr: number, sourceCode: string);
  private _rootNode;
  /** Gets the root node of the syntax tree. */
  get rootNode(): SyntaxNode;
  lastEdit: Edit | null;
  private _lsTyped;
  private _lsTypedSrc;
  private _lineStartsTyped;
  private _isPureAscii;
  /** Lazily-built cumulative UTF-8 byte length per UTF-16 offset (length n+1); null when pure ASCII. */
  private _utf8Prefix;
  private _ensureUtf8Index;
  /**
   * Converts a linear UTF-16 code unit offset to a UTF-8 byte offset in O(1)
   * (one-time O(n) index build for non-ASCII sources).
   */
  offsetToByte(charOffset: number): number;
  /**
   * Converts a UTF-8 byte offset to a linear UTF-16 code unit offset in O(log n).
   * Offsets falling inside a multi-byte character round up to the next character boundary.
   */
  byteToOffset(byteOffset: number): number;
  /**
   * Applies an edit transaction record to the tree, storing the modified bounds
   * for the next incremental parse call. Correctly harmonizes UTF-8 byte offsets
   * and UTF-16 code unit indices.
   *
   * `startByte`/`oldEndByte` are resolved against this tree's (old) source. `newEndByte`
   * can only be resolved against the NEW source, so it is deferred until `parse()` when
   * no `newEndIndex` is supplied.
   */
  edit(edit: Edit): Tree;
  rootNodeWithOffset(offsetBytes: number, offsetExtent: Point): SyntaxNode;
  getChangedRanges(other: Tree): Range[];
  getIncludedRanges(): Range[];
  getText(node: SyntaxNode): string;
  getEditedRange(): Range | null;
  printDotGraph(fd?: number): void;
  /** Creates a stateful TreeCursor for traversing the tree starting at the root. */
  walk(): TreeCursor;
  /** Converts a linear UTF-16 code unit offset into a row and column Point. */
  offsetToPoint(offset: number): Point;
  /** Converts a row and column Point into a linear UTF-16 character offset. */
  pointToOffset(point: Point): number;
  /** Releases any resources associated with this syntax tree wrapper. */
  delete(): void;
}
/**
 * Tree-sitter standard Parser class interface.
 */
export declare class TreeSitterParser {
  private languageBinding;
  setLanguage(language: any): void;
  getLanguage(): any;
  parse(
    source: string | Uint8Array,
    oldTree?: Tree | null,
    editStart?: number,
    editOldEnd?: number,
    editNewEnd?: number,
    uri?: string,
  ): Tree | null;
  /**
   * Parses `source` using a specific multi-format entry point (e.g. `"raw"`, `"dyr"`, `"seq"`, `"con"`, `"idv"`).
   * Prepends the Private-Use-Area format sentinel (`\uE000<format>\uE001`) for zero-conflict GLR dispatch.
   */
  parseFormat(
    source: string | Uint8Array,
    format: string,
    uri?: string,
  ): Tree | null;
  reset(): void;
}
export declare const WasmLanguageBinding: typeof LspFacade;
export default WasmLanguageBinding;
export interface LruAstCacheOptions {
  /** Maximum number of full document ASTs to keep in memory simultaneously (default: 100). */
  maxActiveAsts?: number | undefined;
  /** Maximum memory threshold in bytes before LRU eviction triggers (default: 128 MB). */
  maxAstMemoryBytes?: number | undefined;
}
/**
 * Tier 2 On-Demand LRU Full AST Cache.
 * Evicts inactive ASTs to prevent WASM heap exhaustion in large monorepos.
 */
export declare class LruAstCache {
  readonly facade: LspFacade;
  private activeRoots;
  maxActiveAsts: number;
  maxAstMemoryBytes: number;
  constructor(facade: LspFacade, options?: LruAstCacheOptions);
  get activeCount(): number;
  has(fileId: number): boolean;
  get(fileId: number): number | undefined;
  set(fileId: number, astRoot: number, isDirty?: boolean): void;
  markDirty(fileId: number, isDirty: boolean): void;
  evict(fileId: number): boolean;
  evictIfNecessary(): void;
  clear(): void;
}
/**
 * Manages workspace-wide multi-file symbol indexing and Two-Tier storage.
 */
export declare class LspWorkspaceManager {
  readonly facade: LspFacade;
  readonly astCache: LruAstCache;
  private uriToFileId;
  private fileIdToUri;
  private nextFileId;
  constructor(facade: LspFacade, options?: LruAstCacheOptions);
  getFileId(uri: string): number;
  getUri(fileId: number): string | undefined;
  indexFile(uri: string, content: string, keepAst?: boolean): number;
  getDefinition(
    uri: string,
    offset: number,
  ): {
    uri: string;
    start: number;
    end: number;
  } | null;
  findSymbolsFuzzy(
    query: string,
    maxResults?: number,
  ): {
    uri: string;
    stubId: number;
    kind: number;
    startOffset: number;
    endOffset: number;
    score: number;
  }[];
}
/**
 * Instantiates a WASM GLR parser asynchronously from either a standalone per-language `parser.wasm`
 * OR a shared `modelscript-core.wasm` + per-language `.tables.bin` ("MSTB") blob.
 */
export declare function createWasmParser(
  wasmUrlOrBytes: string | Uint8Array | ArrayBuffer,
  options?: {
    syntaxNames?: string[] | undefined;
    fieldNames?: Record<string, number> | undefined;
    lintMessages?: Record<string, any> | undefined;
    lintSeverities?: Record<string, number> | undefined;
    tablesBlob?: string | Uint8Array | ArrayBuffer | undefined;
  },
): Promise<{
  facade: LspFacade;
  parser: TreeSitterParser;
}>;
/**
 * Synchronously instantiates a WebAssembly parser from a standalone `parser.wasm`,
 * a `.tables.bin` ("MSTB") path/buffer, or `modelscript-core.wasm` + `{ tablesBlob }`.
 */
export declare function createWasmParserSync(
  wasmUrlOrBytes: string | Uint8Array | ArrayBuffer,
  options?: {
    syntaxNames?: string[] | undefined;
    fieldNames?: Record<string, number> | undefined;
    lintMessages?: Record<string, any> | undefined;
    lintSeverities?: Record<string, number> | undefined;
    tablesBlob?: string | Uint8Array | ArrayBuffer | undefined;
  },
): {
  facade: LspFacade;
  parser: TreeSitterParser;
};
/**
 * Registers a pre-instantiated WebAssembly GLR parser in `globalThis.__msWasmParsers`
 * so synchronous language parsers and workspace linters can use it inside browser WebWorkers
 * without Node.js `fs` or `node:module`.
 */
export declare function registerPreloadedWasmParser(
  langId: string,
  parser: TreeSitterParser | null | undefined,
  facade?: LspFacade | null,
): void;
/**
 * Retrieves a pre-instantiated WebAssembly GLR parser from `globalThis` if registered
 * by `ParserService` (browser WebWorker or Node LSP server).
 */
export declare function getPreloadedWasmParser(
  langId: string,
): TreeSitterParser | undefined;
/**
 * Resolves the filesystem path or URL to a language package's `parser.wasm` without `node:module`.
 */
export declare function resolveLanguageWasmPath(
  importMetaUrl: string,
  langId?: string,
): string;
/**
 * Isomorphic helper that returns the pre-loaded WASM GLR parser in browser WebWorkers
 * (`globalThis.__msWasmParsers`) and lazily loads `parser.wasm` synchronously in Node.js CLI/tests.
 */
export declare function getOrLoadLanguageWasmParser<TParser = TreeSitterParser>(
  langId: string,
  importMetaUrl: string,
  syncFactory?: (wasmPath: string) => {
    parser: TParser;
  },
): TParser;
export interface WasmSyntaxErrorSpan {
  message: string;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}
/**
 * Walks a WASM GLR `SyntaxNode` root and extracts bounded `ERROR` / `isMissing` syntax error spans
 * (1-indexed lines and columns).
 */
export declare function collectWasmSyntaxErrors(
  rootNode: unknown,
  maxErrors?: number,
): WasmSyntaxErrorSpan[];

export declare const semanticLegend: { tokenTypes: string[]; tokenModifiers: string[] };

export declare enum SyntaxKind {
  ERROR = 0,
  SourceFile = 154,
  ProgramUnit = 155,
  ProcedurePrefix = 156,
  IntrinsicTypeSpec = 157,
  _IntrinsicTypeSpec = 157,
  FunctionReturnType = 158,
  BindCSpec = 159,
  ProgramDeclaration = 160,
  SubroutineDeclaration = 161,
  FunctionDeclaration = 162,
  ModuleDeclaration = 163,
  ParentIdentifier = 164,
  SeparateModuleSubprogram = 165,
  SubmoduleDeclaration = 166,
  ENDPROGRAM = 167,
  END_PROGRAM = 167,
  ENDSUBROUTINE = 168,
  END_SUBROUTINE = 168,
  ENDFUNCTION = 169,
  END_FUNCTION = 169,
  ENDMODULE = 170,
  END_MODULE = 170,
  ENDSUBMODULE = 171,
  END_SUBMODULE = 171,
  ENDPROCEDURE = 172,
  END_PROCEDURE = 172,
  ParameterList = 173,
  Statement = 174,
  StatementBody = 175,
  _StatementBody = 175,
  UseRename = 176,
  UseOnlyItem = 177,
  UseStatement = 178,
  ImportStatement = 179,
  AllocateStatement = 180,
  DeallocateStatement = 181,
  NullifyStatement = 182,
  DerivedTypeSpec = 183,
  ClassTypeSpec = 184,
  TypeAttribute = 185,
  TypeBoundBindingAttr = 186,
  TypeBoundBinding = 187,
  TypeBoundProcedureStatement = 188,
  TypeBoundGenericStatement = 189,
  TypeBoundFinalStatement = 190,
  TypeBoundMember = 191,
  TypeDeclaration = 192,
  ProcedureDeclarationStatement = 193,
  InterfaceGenericSpec = 194,
  ModuleProcedureStatement = 195,
  InterfaceBlock = 196,
  KindSelectorItem = 197,
  DeclarationStatement = 198,
  CoarrayBound = 199,
  CoarraySpec = 200,
  AttributeSpec = 201,
  DeclaratorList = 202,
  Declarator = 203,
  SubscriptItem = 204,
  DimensionList = 205,
  DimensionStatement = 206,
  CodimensionStatement = 207,
  CommonStatement = 208,
  EquivalenceSet = 209,
  EquivalenceStatement = 210,
  DataTargetItem = 211,
  DataTargetList = 212,
  DataValue = 213,
  DataValueList = 214,
  DataStmtSet = 215,
  DataStatement = 216,
  ParameterStatement = 217,
  ParameterAssignmentList = 218,
  ParameterAssignment = 219,
  ImplicitNoneSpec = 220,
  ImplicitRange = 221,
  ImplicitGroup = 222,
  ImplicitStatement = 223,
  ExternalStatement = 224,
  IntrinsicStatement = 225,
  PublicPrivateStatement = 226,
  SaveStatement = 227,
  IdentifierList = 228,
  AssignmentStatement = 229,
  PointerAssignmentStatement = 230,
  Target = 231,
  StateRef = 232,
  PortRef = 233,
  ComponentRef = 234,
  BlockIfStatement = 235,
  ElseIfClause = 236,
  ElseClause = 237,
  ArithmeticIfStatement = 238,
  InlineIfStatement = 239,
  InlineAction = 240,
  SelectCaseStatement = 241,
  SelectTypeStatement = 242,
  TypeGuardClause = 243,
  CaseClause = 244,
  CaseSelectorList = 245,
  CaseSelector = 246,
  DoStatement = 247,
  DoWhileStatement = 248,
  DoConcurrentHeader = 249,
  DoConcurrentStatement = 250,
  LabeledDoStatement = 251,
  LabeledContinueEnd = 252,
  ElsewhereClause = 253,
  WhereBlockBody = 254,
  WhereStatement = 255,
  ForallTriplet = 256,
  ForallHeader = 257,
  ForallBlockBody = 258,
  ForallStatement = 259,
  BlockStatement = 260,
  AssociateItem = 261,
  AssociateStatement = 262,
  CallStatement = 263,
  ReturnStatement = 264,
  StopStatement = 265,
  PauseStatement = 266,
  ExitStatement = 267,
  CycleStatement = 268,
  NumberList = 269,
  GotoStatement = 270,
  ExpressionList = 271,
  IoControlItem = 272,
  IoControlList = 273,
  PrintStatement = 274,
  WriteStatement = 275,
  ReadStatement = 276,
  OpenStatement = 277,
  CloseStatement = 278,
  FormatItem = 279,
  FormatParenGroup = 280,
  FormatStatement = 281,
  ContinueStatement = 282,
  SyncAllStatement = 283,
  SyncImagesStatement = 284,
  SyncMemoryStatement = 285,
  KeywordArgument = 286,
  ArgumentItem = 287,
  ArgumentList = 288,
  Expression = 289,
  BinaryExpression = 290,
  UnaryExpression = 291,
  ArrayConstructor = 292,
  PrimaryExpression = 293,
  ArrayOrCallRef = 294,
  LOGICALOR = 295,
  LOGICAL_OR = 295,
  LOGICALAND = 296,
  LOGICAL_AND = 296,
  EQUALITYOP = 297,
  EQUALITY_OP = 297,
  RELATIONALOP = 298,
  RELATIONAL_OP = 298,
  LOGICALNOT = 299,
  LOGICAL_NOT = 299,
  CONCATOP = 300,
  CONCAT_OP = 300,
  POWEROP = 301,
  POWER_OP = 301,
  START = 302,
  _START = 302,
  EmptyStatement = 305,
  _EmptyStatement = 305,
  PROGRAMKEYWORD = 485,
  PROGRAM_KEYWORD = 485,
  SUBROUTINEKEYWORD = 486,
  SUBROUTINE_KEYWORD = 486,
  FUNCTIONKEYWORD = 487,
  FUNCTION_KEYWORD = 487,
  MODULEKEYWORD = 488,
  MODULE_KEYWORD = 488,
  SUBMODULEKEYWORD = 489,
  SUBMODULE_KEYWORD = 489,
  MODULEPROCEDUREKW = 490,
  MODULE_PROCEDURE_KW = 490,
  CONTAINSKEYWORD = 491,
  CONTAINS_KEYWORD = 491,
  PUREKEYWORD = 492,
  PURE_KEYWORD = 492,
  ELEMENTALKEYWORD = 493,
  ELEMENTAL_KEYWORD = 493,
  RECURSIVEKEYWORD = 494,
  RECURSIVE_KEYWORD = 494,
  RESULTKEYWORD = 495,
  RESULT_KEYWORD = 495,
  BINDKEYWORD = 496,
  BIND_KEYWORD = 496,
  IMPORTKEYWORD = 497,
  IMPORT_KEYWORD = 497,
  USEKEYWORD = 498,
  USE_KEYWORD = 498,
  ONLYKEYWORD = 499,
  ONLY_KEYWORD = 499,
  NONINTRINSICKEYWORD = 500,
  NON_INTRINSIC_KEYWORD = 500,
  ALLOCATEKEYWORD = 501,
  ALLOCATE_KEYWORD = 501,
  DEALLOCATEKEYWORD = 502,
  DEALLOCATE_KEYWORD = 502,
  NULLIFYKEYWORD = 503,
  NULLIFY_KEYWORD = 503,
  ENDKEYWORD = 504,
  END_KEYWORD = 504,
  ENDPROGRAMKW = 505,
  END_PROGRAM_KW = 505,
  ENDSUBROUTINEKW = 506,
  END_SUBROUTINE_KW = 506,
  ENDFUNCTIONKW = 507,
  END_FUNCTION_KW = 507,
  ENDMODULEKW = 508,
  END_MODULE_KW = 508,
  ENDSUBMODULEKW = 509,
  END_SUBMODULE_KW = 509,
  ENDPROCEDUREKW = 510,
  END_PROCEDURE_KW = 510,
  ENDTYPE = 511,
  END_TYPE = 511,
  ENDINTERFACE = 512,
  END_INTERFACE = 512,
  ENDSELECT = 513,
  END_SELECT = 513,
  ENDWHERE = 514,
  END_WHERE = 514,
  ENDFORALL = 515,
  END_FORALL = 515,
  ENDBLOCK = 516,
  END_BLOCK = 516,
  ENDASSOCIATE = 517,
  END_ASSOCIATE = 517,
  KINDPREFIX = 518,
  KIND_PREFIX = 518,
  IFKEYWORD = 519,
  IF_KEYWORD = 519,
  THENKEYWORD = 520,
  THEN_KEYWORD = 520,
  ENDIF = 521,
  END_IF = 521,
  ELSEIF = 522,
  ELSE_IF = 522,
  ELSEKEYWORD = 523,
  ELSE_KEYWORD = 523,
  SELECTCASEKW = 524,
  SELECT_CASE_KW = 524,
  SELECTTYPEKW = 525,
  SELECT_TYPE_KW = 525,
  TYPEISKW = 526,
  TYPE_IS_KW = 526,
  CLASSISKW = 527,
  CLASS_IS_KW = 527,
  CLASSDEFAULTKW = 528,
  CLASS_DEFAULT_KW = 528,
  CASEKEYWORD = 529,
  CASE_KEYWORD = 529,
  DEFAULTKEYWORD = 530,
  DEFAULT_KEYWORD = 530,
  DOKEYWORD = 531,
  DO_KEYWORD = 531,
  WHILEKEYWORD = 532,
  WHILE_KEYWORD = 532,
  CONCURRENTKEYWORD = 533,
  CONCURRENT_KEYWORD = 533,
  ENDDO = 534,
  END_DO = 534,
  WHEREKEYWORD = 535,
  WHERE_KEYWORD = 535,
  ELSEWHEREKEYWORD = 536,
  ELSEWHERE_KEYWORD = 536,
  FORALLKEYWORD = 537,
  FORALL_KEYWORD = 537,
  BLOCKKEYWORD = 538,
  BLOCK_KEYWORD = 538,
  ASSOCIATEKEYWORD = 539,
  ASSOCIATE_KEYWORD = 539,
  INTERFACEKEYWORD = 540,
  INTERFACE_KEYWORD = 540,
  PROCEDUREKEYWORD = 541,
  PROCEDURE_KEYWORD = 541,
  GENERICKEYWORD = 542,
  GENERIC_KEYWORD = 542,
  PASSKEYWORD = 543,
  PASS_KEYWORD = 543,
  NOPASSKEYWORD = 544,
  NOPASS_KEYWORD = 544,
  DEFERREDKEYWORD = 545,
  DEFERRED_KEYWORD = 545,
  NONOVERRIDABLEKEYWORD = 546,
  NON_OVERRIDABLE_KEYWORD = 546,
  FINALKEYWORD = 547,
  FINAL_KEYWORD = 547,
  OPERATORKEYWORD = 548,
  OPERATOR_KEYWORD = 548,
  ASSIGNMENTKEYWORD = 549,
  ASSIGNMENT_KEYWORD = 549,
  TYPEKEYWORD = 550,
  TYPE_KEYWORD = 550,
  CLASSKEYWORD = 551,
  CLASS_KEYWORD = 551,
  ABSTRACTKEYWORD = 552,
  ABSTRACT_KEYWORD = 552,
  EXTENDSKEYWORD = 553,
  EXTENDS_KEYWORD = 553,
  CODIMENSIONKEYWORD = 554,
  CODIMENSION_KEYWORD = 554,
  SYNCALLKW = 555,
  SYNC_ALL_KW = 555,
  SYNCIMAGESKW = 556,
  SYNC_IMAGES_KW = 556,
  SYNCMEMORYKW = 557,
  SYNC_MEMORY_KW = 557,
  CALLKEYWORD = 558,
  CALL_KEYWORD = 558,
  RETURNKEYWORD = 559,
  RETURN_KEYWORD = 559,
  CONTINUEKEYWORD = 560,
  CONTINUE_KEYWORD = 560,
  STOPKEYWORD = 561,
  STOP_KEYWORD = 561,
  PAUSEKEYWORD = 562,
  PAUSE_KEYWORD = 562,
  EXITKEYWORD = 563,
  EXIT_KEYWORD = 563,
  CYCLEKEYWORD = 564,
  CYCLE_KEYWORD = 564,
  GOTOKEYWORD = 565,
  GOTO_KEYWORD = 565,
  PRINTKEYWORD = 566,
  PRINT_KEYWORD = 566,
  WRITEKEYWORD = 567,
  WRITE_KEYWORD = 567,
  READKEYWORD = 568,
  READ_KEYWORD = 568,
  OPENKEYWORD = 569,
  OPEN_KEYWORD = 569,
  CLOSEKEYWORD = 570,
  CLOSE_KEYWORD = 570,
  FORMATKEYWORD = 571,
  FORMAT_KEYWORD = 571,
  COMMONKEYWORD = 572,
  COMMON_KEYWORD = 572,
  EQUIVALENCEKEYWORD = 573,
  EQUIVALENCE_KEYWORD = 573,
  DATAKEYWORD = 574,
  DATA_KEYWORD = 574,
  PARAMETERKEYWORD = 575,
  PARAMETER_KEYWORD = 575,
  DIMENSIONKEYWORD = 576,
  DIMENSION_KEYWORD = 576,
  IMPLICITKEYWORD = 577,
  IMPLICIT_KEYWORD = 577,
  NONEKEYWORD = 578,
  NONE_KEYWORD = 578,
  INTENTKEYWORD = 579,
  INTENT_KEYWORD = 579,
  INTENTSPEC = 580,
  INTENT_SPEC = 580,
  SAVEKEYWORD = 581,
  SAVE_KEYWORD = 581,
  ALLOCATABLEKEYWORD = 582,
  ALLOCATABLE_KEYWORD = 582,
  OPTIONALKEYWORD = 583,
  OPTIONAL_KEYWORD = 583,
  VALUEKEYWORD = 584,
  VALUE_KEYWORD = 584,
  POINTERKEYWORD = 585,
  POINTER_KEYWORD = 585,
  TARGETKEYWORD = 586,
  TARGET_KEYWORD = 586,
  PROTECTEDKEYWORD = 587,
  PROTECTED_KEYWORD = 587,
  VOLATILEKEYWORD = 588,
  VOLATILE_KEYWORD = 588,
  CONTIGUOUSKEYWORD = 589,
  CONTIGUOUS_KEYWORD = 589,
  PUBLICKEYWORD = 590,
  PUBLIC_KEYWORD = 590,
  PRIVATEKEYWORD = 591,
  PRIVATE_KEYWORD = 591,
  EXTERNALKEYWORD = 592,
  EXTERNAL_KEYWORD = 592,
  INTRINSICKEYWORD = 593,
  INTRINSIC_KEYWORD = 593,
  TYPESPECIFIER = 594,
  TYPE_SPECIFIER = 594,
  STATEARRAY = 595,
  STATE_ARRAY = 595,
  SPECIALCONSTANT = 596,
  SPECIAL_CONSTANT = 596,
  IDENTIFIER = 597,
  PORTIDENTIFIER = 598,
  PORT_IDENTIFIER = 598,
  DIMDIRECTIVE = 599,
  DIM_DIRECTIVE = 599,
  NUMBER = 600,
  STRING = 601,
  BOOLEAN = 602,
  EOF = 1023,
}

export declare enum FieldId {
  Len = 1,
  len = 1,
  Kind = 2,
  kind = 2,
  BindName = 3,
  bindName = 3,
  Name = 4,
  name = 4,
  Parameters = 5,
  parameters = 5,
  Bind = 6,
  bind = 6,
  ReturnType = 7,
  returnType = 7,
  ResultVar = 8,
  resultVar = 8,
  Ancestor = 9,
  ancestor = 9,
  Parent = 10,
  parent = 10,
  EndName = 11,
  endName = 11,
  Local = 12,
  local = 12,
  Original = 13,
  original = 13,
  Module = 14,
  module = 14,
  Items = 15,
  items = 15,
  TypeName = 16,
  typeName = 16,
  Binding = 17,
  binding = 17,
  Target = 18,
  target = 18,
  InterfaceName = 19,
  interfaceName = 19,
  GenericSpec = 20,
  genericSpec = 20,
  Declarators = 21,
  declarators = 21,
  Type = 22,
  type = 22,
  Intent = 23,
  intent = 23,
  Dimensions = 24,
  dimensions = 24,
  Codimensions = 25,
  codimensions = 25,
  Init = 26,
  init = 26,
  Variables = 27,
  variables = 27,
  Assignments = 28,
  assignments = 28,
  Value = 29,
  value = 29,
  Pointer = 30,
  pointer = 30,
  Array = 31,
  array = 31,
  Index = 32,
  index = 32,
  Dim = 33,
  dim = 33,
  ObjectNode = 34,
  object = 34,
  Member = 35,
  member = 35,
  Condition = 36,
  condition = 36,
  NegLabel = 37,
  negLabel = 37,
  ZeroLabel = 38,
  zeroLabel = 38,
  PosLabel = 39,
  posLabel = 39,
  Action = 40,
  action = 40,
  Selector = 41,
  selector = 41,
  GuardType = 42,
  guardType = 42,
  Variable = 43,
  variable = 43,
  Start = 44,
  start = 44,
  End = 45,
  end = 45,
  Step = 46,
  step = 46,
  Mask = 47,
  mask = 47,
  Header = 48,
  header = 48,
  Label = 49,
  label = 49,
  Var = 50,
  var = 50,
  Stride = 51,
  stride = 51,
  Alias = 52,
  alias = 52,
  Subroutine = 53,
  subroutine = 53,
  Arguments = 54,
  arguments = 54,
  Labels = 55,
  labels = 55,
  Expr = 56,
  expr = 56,
  Key = 57,
  key = 57,
  Stats = 58,
  stats = 58,
  Images = 59,
  images = 59,
  Left = 60,
  left = 60,
  Right = 61,
  right = 61,
  Operand = 62,
  operand = 62,
  Callee = 63,
  callee = 63,
}

/** Strips quotes from parser token strings (e.g. '"der"' -> 'der', '":' -> ':') */
export declare function normalizeToken(token: string | null | undefined): string;

/** Returns the normalized type of a CST node (stripped of quotes). */
export declare function cstKind(node: SyntaxNode | null | undefined): string;
export interface SourceFileNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SourceFile;
}
export declare function isSourceFile(node: SyntaxNode | null | undefined): node is SourceFileNode;
export interface ProgramUnitNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ProgramUnit;
}
export declare function isProgramUnit(node: SyntaxNode | null | undefined): node is ProgramUnitNode;
export interface ProcedurePrefixNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ProcedurePrefix;
}
export declare function isProcedurePrefix(node: SyntaxNode | null | undefined): node is ProcedurePrefixNode;
export interface FunctionReturnTypeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FunctionReturnType;
}
export declare function isFunctionReturnType(node: SyntaxNode | null | undefined): node is FunctionReturnTypeNode;
export interface BindCSpecNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BindCSpec;
}
export declare function isBindCSpec(node: SyntaxNode | null | undefined): node is BindCSpecNode;
export interface ProgramDeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ProgramDeclaration;
}
export declare function isProgramDeclaration(node: SyntaxNode | null | undefined): node is ProgramDeclarationNode;
export interface SubroutineDeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SubroutineDeclaration;
}
export declare function isSubroutineDeclaration(node: SyntaxNode | null | undefined): node is SubroutineDeclarationNode;
export interface FunctionDeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FunctionDeclaration;
}
export declare function isFunctionDeclaration(node: SyntaxNode | null | undefined): node is FunctionDeclarationNode;
export interface ModuleDeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ModuleDeclaration;
}
export declare function isModuleDeclaration(node: SyntaxNode | null | undefined): node is ModuleDeclarationNode;
export interface ParentIdentifierNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ParentIdentifier;
}
export declare function isParentIdentifier(node: SyntaxNode | null | undefined): node is ParentIdentifierNode;
export interface SeparateModuleSubprogramNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SeparateModuleSubprogram;
}
export declare function isSeparateModuleSubprogram(node: SyntaxNode | null | undefined): node is SeparateModuleSubprogramNode;
export interface SubmoduleDeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SubmoduleDeclaration;
}
export declare function isSubmoduleDeclaration(node: SyntaxNode | null | undefined): node is SubmoduleDeclarationNode;
export interface ENDPROGRAMNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDPROGRAM;
}
export declare function isENDPROGRAM(node: SyntaxNode | null | undefined): node is ENDPROGRAMNode;
export interface ENDSUBROUTINENode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDSUBROUTINE;
}
export declare function isENDSUBROUTINE(node: SyntaxNode | null | undefined): node is ENDSUBROUTINENode;
export interface ENDFUNCTIONNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDFUNCTION;
}
export declare function isENDFUNCTION(node: SyntaxNode | null | undefined): node is ENDFUNCTIONNode;
export interface ENDMODULENode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDMODULE;
}
export declare function isENDMODULE(node: SyntaxNode | null | undefined): node is ENDMODULENode;
export interface ENDSUBMODULENode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDSUBMODULE;
}
export declare function isENDSUBMODULE(node: SyntaxNode | null | undefined): node is ENDSUBMODULENode;
export interface ENDPROCEDURENode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDPROCEDURE;
}
export declare function isENDPROCEDURE(node: SyntaxNode | null | undefined): node is ENDPROCEDURENode;
export interface ParameterListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ParameterList;
}
export declare function isParameterList(node: SyntaxNode | null | undefined): node is ParameterListNode;
export interface StatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Statement;
}
export declare function isStatement(node: SyntaxNode | null | undefined): node is StatementNode;
export interface UseRenameNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UseRename;
}
export declare function isUseRename(node: SyntaxNode | null | undefined): node is UseRenameNode;
export interface UseOnlyItemNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UseOnlyItem;
}
export declare function isUseOnlyItem(node: SyntaxNode | null | undefined): node is UseOnlyItemNode;
export interface UseStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UseStatement;
}
export declare function isUseStatement(node: SyntaxNode | null | undefined): node is UseStatementNode;
export interface ImportStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ImportStatement;
}
export declare function isImportStatement(node: SyntaxNode | null | undefined): node is ImportStatementNode;
export interface AllocateStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AllocateStatement;
}
export declare function isAllocateStatement(node: SyntaxNode | null | undefined): node is AllocateStatementNode;
export interface DeallocateStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DeallocateStatement;
}
export declare function isDeallocateStatement(node: SyntaxNode | null | undefined): node is DeallocateStatementNode;
export interface NullifyStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NullifyStatement;
}
export declare function isNullifyStatement(node: SyntaxNode | null | undefined): node is NullifyStatementNode;
export interface DerivedTypeSpecNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DerivedTypeSpec;
}
export declare function isDerivedTypeSpec(node: SyntaxNode | null | undefined): node is DerivedTypeSpecNode;
export interface ClassTypeSpecNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ClassTypeSpec;
}
export declare function isClassTypeSpec(node: SyntaxNode | null | undefined): node is ClassTypeSpecNode;
export interface TypeAttributeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeAttribute;
}
export declare function isTypeAttribute(node: SyntaxNode | null | undefined): node is TypeAttributeNode;
export interface TypeBoundBindingAttrNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeBoundBindingAttr;
}
export declare function isTypeBoundBindingAttr(node: SyntaxNode | null | undefined): node is TypeBoundBindingAttrNode;
export interface TypeBoundBindingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeBoundBinding;
}
export declare function isTypeBoundBinding(node: SyntaxNode | null | undefined): node is TypeBoundBindingNode;
export interface TypeBoundProcedureStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeBoundProcedureStatement;
}
export declare function isTypeBoundProcedureStatement(node: SyntaxNode | null | undefined): node is TypeBoundProcedureStatementNode;
export interface TypeBoundGenericStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeBoundGenericStatement;
}
export declare function isTypeBoundGenericStatement(node: SyntaxNode | null | undefined): node is TypeBoundGenericStatementNode;
export interface TypeBoundFinalStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeBoundFinalStatement;
}
export declare function isTypeBoundFinalStatement(node: SyntaxNode | null | undefined): node is TypeBoundFinalStatementNode;
export interface TypeBoundMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeBoundMember;
}
export declare function isTypeBoundMember(node: SyntaxNode | null | undefined): node is TypeBoundMemberNode;
export interface TypeDeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeDeclaration;
}
export declare function isTypeDeclaration(node: SyntaxNode | null | undefined): node is TypeDeclarationNode;
export interface ProcedureDeclarationStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ProcedureDeclarationStatement;
}
export declare function isProcedureDeclarationStatement(node: SyntaxNode | null | undefined): node is ProcedureDeclarationStatementNode;
export interface InterfaceGenericSpecNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InterfaceGenericSpec;
}
export declare function isInterfaceGenericSpec(node: SyntaxNode | null | undefined): node is InterfaceGenericSpecNode;
export interface ModuleProcedureStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ModuleProcedureStatement;
}
export declare function isModuleProcedureStatement(node: SyntaxNode | null | undefined): node is ModuleProcedureStatementNode;
export interface InterfaceBlockNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InterfaceBlock;
}
export declare function isInterfaceBlock(node: SyntaxNode | null | undefined): node is InterfaceBlockNode;
export interface KindSelectorItemNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KindSelectorItem;
}
export declare function isKindSelectorItem(node: SyntaxNode | null | undefined): node is KindSelectorItemNode;
export interface DeclarationStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DeclarationStatement;
}
export declare function isDeclarationStatement(node: SyntaxNode | null | undefined): node is DeclarationStatementNode;
export interface CoarrayBoundNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CoarrayBound;
}
export declare function isCoarrayBound(node: SyntaxNode | null | undefined): node is CoarrayBoundNode;
export interface CoarraySpecNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CoarraySpec;
}
export declare function isCoarraySpec(node: SyntaxNode | null | undefined): node is CoarraySpecNode;
export interface AttributeSpecNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AttributeSpec;
}
export declare function isAttributeSpec(node: SyntaxNode | null | undefined): node is AttributeSpecNode;
export interface DeclaratorListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DeclaratorList;
}
export declare function isDeclaratorList(node: SyntaxNode | null | undefined): node is DeclaratorListNode;
export interface DeclaratorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Declarator;
}
export declare function isDeclarator(node: SyntaxNode | null | undefined): node is DeclaratorNode;
export interface SubscriptItemNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SubscriptItem;
}
export declare function isSubscriptItem(node: SyntaxNode | null | undefined): node is SubscriptItemNode;
export interface DimensionListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DimensionList;
}
export declare function isDimensionList(node: SyntaxNode | null | undefined): node is DimensionListNode;
export interface DimensionStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DimensionStatement;
}
export declare function isDimensionStatement(node: SyntaxNode | null | undefined): node is DimensionStatementNode;
export interface CodimensionStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CodimensionStatement;
}
export declare function isCodimensionStatement(node: SyntaxNode | null | undefined): node is CodimensionStatementNode;
export interface CommonStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CommonStatement;
}
export declare function isCommonStatement(node: SyntaxNode | null | undefined): node is CommonStatementNode;
export interface EquivalenceSetNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EquivalenceSet;
}
export declare function isEquivalenceSet(node: SyntaxNode | null | undefined): node is EquivalenceSetNode;
export interface EquivalenceStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EquivalenceStatement;
}
export declare function isEquivalenceStatement(node: SyntaxNode | null | undefined): node is EquivalenceStatementNode;
export interface DataTargetItemNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataTargetItem;
}
export declare function isDataTargetItem(node: SyntaxNode | null | undefined): node is DataTargetItemNode;
export interface DataTargetListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataTargetList;
}
export declare function isDataTargetList(node: SyntaxNode | null | undefined): node is DataTargetListNode;
export interface DataValueNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataValue;
}
export declare function isDataValue(node: SyntaxNode | null | undefined): node is DataValueNode;
export interface DataValueListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataValueList;
}
export declare function isDataValueList(node: SyntaxNode | null | undefined): node is DataValueListNode;
export interface DataStmtSetNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataStmtSet;
}
export declare function isDataStmtSet(node: SyntaxNode | null | undefined): node is DataStmtSetNode;
export interface DataStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataStatement;
}
export declare function isDataStatement(node: SyntaxNode | null | undefined): node is DataStatementNode;
export interface ParameterStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ParameterStatement;
}
export declare function isParameterStatement(node: SyntaxNode | null | undefined): node is ParameterStatementNode;
export interface ParameterAssignmentListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ParameterAssignmentList;
}
export declare function isParameterAssignmentList(node: SyntaxNode | null | undefined): node is ParameterAssignmentListNode;
export interface ParameterAssignmentNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ParameterAssignment;
}
export declare function isParameterAssignment(node: SyntaxNode | null | undefined): node is ParameterAssignmentNode;
export interface ImplicitNoneSpecNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ImplicitNoneSpec;
}
export declare function isImplicitNoneSpec(node: SyntaxNode | null | undefined): node is ImplicitNoneSpecNode;
export interface ImplicitRangeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ImplicitRange;
}
export declare function isImplicitRange(node: SyntaxNode | null | undefined): node is ImplicitRangeNode;
export interface ImplicitGroupNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ImplicitGroup;
}
export declare function isImplicitGroup(node: SyntaxNode | null | undefined): node is ImplicitGroupNode;
export interface ImplicitStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ImplicitStatement;
}
export declare function isImplicitStatement(node: SyntaxNode | null | undefined): node is ImplicitStatementNode;
export interface ExternalStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExternalStatement;
}
export declare function isExternalStatement(node: SyntaxNode | null | undefined): node is ExternalStatementNode;
export interface IntrinsicStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IntrinsicStatement;
}
export declare function isIntrinsicStatement(node: SyntaxNode | null | undefined): node is IntrinsicStatementNode;
export interface PublicPrivateStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PublicPrivateStatement;
}
export declare function isPublicPrivateStatement(node: SyntaxNode | null | undefined): node is PublicPrivateStatementNode;
export interface SaveStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SaveStatement;
}
export declare function isSaveStatement(node: SyntaxNode | null | undefined): node is SaveStatementNode;
export interface IdentifierListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IdentifierList;
}
export declare function isIdentifierList(node: SyntaxNode | null | undefined): node is IdentifierListNode;
export interface AssignmentStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AssignmentStatement;
}
export declare function isAssignmentStatement(node: SyntaxNode | null | undefined): node is AssignmentStatementNode;
export interface PointerAssignmentStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PointerAssignmentStatement;
}
export declare function isPointerAssignmentStatement(node: SyntaxNode | null | undefined): node is PointerAssignmentStatementNode;
export interface TargetNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Target;
}
export declare function isTarget(node: SyntaxNode | null | undefined): node is TargetNode;
export interface StateRefNode extends SyntaxNode {
  readonly typeId: SyntaxKind.StateRef;
}
export declare function isStateRef(node: SyntaxNode | null | undefined): node is StateRefNode;
export interface PortRefNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PortRef;
}
export declare function isPortRef(node: SyntaxNode | null | undefined): node is PortRefNode;
export interface ComponentRefNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ComponentRef;
}
export declare function isComponentRef(node: SyntaxNode | null | undefined): node is ComponentRefNode;
export interface BlockIfStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BlockIfStatement;
}
export declare function isBlockIfStatement(node: SyntaxNode | null | undefined): node is BlockIfStatementNode;
export interface ElseIfClauseNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ElseIfClause;
}
export declare function isElseIfClause(node: SyntaxNode | null | undefined): node is ElseIfClauseNode;
export interface ElseClauseNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ElseClause;
}
export declare function isElseClause(node: SyntaxNode | null | undefined): node is ElseClauseNode;
export interface ArithmeticIfStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ArithmeticIfStatement;
}
export declare function isArithmeticIfStatement(node: SyntaxNode | null | undefined): node is ArithmeticIfStatementNode;
export interface InlineIfStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InlineIfStatement;
}
export declare function isInlineIfStatement(node: SyntaxNode | null | undefined): node is InlineIfStatementNode;
export interface InlineActionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InlineAction;
}
export declare function isInlineAction(node: SyntaxNode | null | undefined): node is InlineActionNode;
export interface SelectCaseStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SelectCaseStatement;
}
export declare function isSelectCaseStatement(node: SyntaxNode | null | undefined): node is SelectCaseStatementNode;
export interface SelectTypeStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SelectTypeStatement;
}
export declare function isSelectTypeStatement(node: SyntaxNode | null | undefined): node is SelectTypeStatementNode;
export interface TypeGuardClauseNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeGuardClause;
}
export declare function isTypeGuardClause(node: SyntaxNode | null | undefined): node is TypeGuardClauseNode;
export interface CaseClauseNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CaseClause;
}
export declare function isCaseClause(node: SyntaxNode | null | undefined): node is CaseClauseNode;
export interface CaseSelectorListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CaseSelectorList;
}
export declare function isCaseSelectorList(node: SyntaxNode | null | undefined): node is CaseSelectorListNode;
export interface CaseSelectorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CaseSelector;
}
export declare function isCaseSelector(node: SyntaxNode | null | undefined): node is CaseSelectorNode;
export interface DoStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DoStatement;
}
export declare function isDoStatement(node: SyntaxNode | null | undefined): node is DoStatementNode;
export interface DoWhileStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DoWhileStatement;
}
export declare function isDoWhileStatement(node: SyntaxNode | null | undefined): node is DoWhileStatementNode;
export interface DoConcurrentHeaderNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DoConcurrentHeader;
}
export declare function isDoConcurrentHeader(node: SyntaxNode | null | undefined): node is DoConcurrentHeaderNode;
export interface DoConcurrentStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DoConcurrentStatement;
}
export declare function isDoConcurrentStatement(node: SyntaxNode | null | undefined): node is DoConcurrentStatementNode;
export interface LabeledDoStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LabeledDoStatement;
}
export declare function isLabeledDoStatement(node: SyntaxNode | null | undefined): node is LabeledDoStatementNode;
export interface LabeledContinueEndNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LabeledContinueEnd;
}
export declare function isLabeledContinueEnd(node: SyntaxNode | null | undefined): node is LabeledContinueEndNode;
export interface ElsewhereClauseNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ElsewhereClause;
}
export declare function isElsewhereClause(node: SyntaxNode | null | undefined): node is ElsewhereClauseNode;
export interface WhereBlockBodyNode extends SyntaxNode {
  readonly typeId: SyntaxKind.WhereBlockBody;
}
export declare function isWhereBlockBody(node: SyntaxNode | null | undefined): node is WhereBlockBodyNode;
export interface WhereStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.WhereStatement;
}
export declare function isWhereStatement(node: SyntaxNode | null | undefined): node is WhereStatementNode;
export interface ForallTripletNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ForallTriplet;
}
export declare function isForallTriplet(node: SyntaxNode | null | undefined): node is ForallTripletNode;
export interface ForallHeaderNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ForallHeader;
}
export declare function isForallHeader(node: SyntaxNode | null | undefined): node is ForallHeaderNode;
export interface ForallBlockBodyNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ForallBlockBody;
}
export declare function isForallBlockBody(node: SyntaxNode | null | undefined): node is ForallBlockBodyNode;
export interface ForallStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ForallStatement;
}
export declare function isForallStatement(node: SyntaxNode | null | undefined): node is ForallStatementNode;
export interface BlockStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BlockStatement;
}
export declare function isBlockStatement(node: SyntaxNode | null | undefined): node is BlockStatementNode;
export interface AssociateItemNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AssociateItem;
}
export declare function isAssociateItem(node: SyntaxNode | null | undefined): node is AssociateItemNode;
export interface AssociateStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AssociateStatement;
}
export declare function isAssociateStatement(node: SyntaxNode | null | undefined): node is AssociateStatementNode;
export interface CallStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CallStatement;
}
export declare function isCallStatement(node: SyntaxNode | null | undefined): node is CallStatementNode;
export interface ReturnStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ReturnStatement;
}
export declare function isReturnStatement(node: SyntaxNode | null | undefined): node is ReturnStatementNode;
export interface StopStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.StopStatement;
}
export declare function isStopStatement(node: SyntaxNode | null | undefined): node is StopStatementNode;
export interface PauseStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PauseStatement;
}
export declare function isPauseStatement(node: SyntaxNode | null | undefined): node is PauseStatementNode;
export interface ExitStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExitStatement;
}
export declare function isExitStatement(node: SyntaxNode | null | undefined): node is ExitStatementNode;
export interface CycleStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CycleStatement;
}
export declare function isCycleStatement(node: SyntaxNode | null | undefined): node is CycleStatementNode;
export interface NumberListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NumberList;
}
export declare function isNumberList(node: SyntaxNode | null | undefined): node is NumberListNode;
export interface GotoStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.GotoStatement;
}
export declare function isGotoStatement(node: SyntaxNode | null | undefined): node is GotoStatementNode;
export interface ExpressionListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExpressionList;
}
export declare function isExpressionList(node: SyntaxNode | null | undefined): node is ExpressionListNode;
export interface IoControlItemNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IoControlItem;
}
export declare function isIoControlItem(node: SyntaxNode | null | undefined): node is IoControlItemNode;
export interface IoControlListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IoControlList;
}
export declare function isIoControlList(node: SyntaxNode | null | undefined): node is IoControlListNode;
export interface PrintStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PrintStatement;
}
export declare function isPrintStatement(node: SyntaxNode | null | undefined): node is PrintStatementNode;
export interface WriteStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.WriteStatement;
}
export declare function isWriteStatement(node: SyntaxNode | null | undefined): node is WriteStatementNode;
export interface ReadStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ReadStatement;
}
export declare function isReadStatement(node: SyntaxNode | null | undefined): node is ReadStatementNode;
export interface OpenStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OpenStatement;
}
export declare function isOpenStatement(node: SyntaxNode | null | undefined): node is OpenStatementNode;
export interface CloseStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CloseStatement;
}
export declare function isCloseStatement(node: SyntaxNode | null | undefined): node is CloseStatementNode;
export interface FormatItemNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FormatItem;
}
export declare function isFormatItem(node: SyntaxNode | null | undefined): node is FormatItemNode;
export interface FormatParenGroupNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FormatParenGroup;
}
export declare function isFormatParenGroup(node: SyntaxNode | null | undefined): node is FormatParenGroupNode;
export interface FormatStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FormatStatement;
}
export declare function isFormatStatement(node: SyntaxNode | null | undefined): node is FormatStatementNode;
export interface ContinueStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ContinueStatement;
}
export declare function isContinueStatement(node: SyntaxNode | null | undefined): node is ContinueStatementNode;
export interface SyncAllStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SyncAllStatement;
}
export declare function isSyncAllStatement(node: SyntaxNode | null | undefined): node is SyncAllStatementNode;
export interface SyncImagesStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SyncImagesStatement;
}
export declare function isSyncImagesStatement(node: SyntaxNode | null | undefined): node is SyncImagesStatementNode;
export interface SyncMemoryStatementNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SyncMemoryStatement;
}
export declare function isSyncMemoryStatement(node: SyntaxNode | null | undefined): node is SyncMemoryStatementNode;
export interface KeywordArgumentNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KeywordArgument;
}
export declare function isKeywordArgument(node: SyntaxNode | null | undefined): node is KeywordArgumentNode;
export interface ArgumentItemNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ArgumentItem;
}
export declare function isArgumentItem(node: SyntaxNode | null | undefined): node is ArgumentItemNode;
export interface ArgumentListNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ArgumentList;
}
export declare function isArgumentList(node: SyntaxNode | null | undefined): node is ArgumentListNode;
export interface ExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Expression;
}
export declare function isExpression(node: SyntaxNode | null | undefined): node is ExpressionNode;
export interface BinaryExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BinaryExpression;
}
export declare function isBinaryExpression(node: SyntaxNode | null | undefined): node is BinaryExpressionNode;
export interface UnaryExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UnaryExpression;
}
export declare function isUnaryExpression(node: SyntaxNode | null | undefined): node is UnaryExpressionNode;
export interface ArrayConstructorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ArrayConstructor;
}
export declare function isArrayConstructor(node: SyntaxNode | null | undefined): node is ArrayConstructorNode;
export interface PrimaryExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PrimaryExpression;
}
export declare function isPrimaryExpression(node: SyntaxNode | null | undefined): node is PrimaryExpressionNode;
export interface ArrayOrCallRefNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ArrayOrCallRef;
}
export declare function isArrayOrCallRef(node: SyntaxNode | null | undefined): node is ArrayOrCallRefNode;
export interface LOGICALORNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LOGICALOR;
}
export declare function isLOGICALOR(node: SyntaxNode | null | undefined): node is LOGICALORNode;
export interface LOGICALANDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LOGICALAND;
}
export declare function isLOGICALAND(node: SyntaxNode | null | undefined): node is LOGICALANDNode;
export interface EQUALITYOPNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EQUALITYOP;
}
export declare function isEQUALITYOP(node: SyntaxNode | null | undefined): node is EQUALITYOPNode;
export interface RELATIONALOPNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RELATIONALOP;
}
export declare function isRELATIONALOP(node: SyntaxNode | null | undefined): node is RELATIONALOPNode;
export interface LOGICALNOTNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LOGICALNOT;
}
export declare function isLOGICALNOT(node: SyntaxNode | null | undefined): node is LOGICALNOTNode;
export interface CONCATOPNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CONCATOP;
}
export declare function isCONCATOP(node: SyntaxNode | null | undefined): node is CONCATOPNode;
export interface POWEROPNode extends SyntaxNode {
  readonly typeId: SyntaxKind.POWEROP;
}
export declare function isPOWEROP(node: SyntaxNode | null | undefined): node is POWEROPNode;
export interface PROGRAMKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PROGRAMKEYWORD;
}
export declare function isPROGRAMKEYWORD(node: SyntaxNode | null | undefined): node is PROGRAMKEYWORDNode;
export interface SUBROUTINEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SUBROUTINEKEYWORD;
}
export declare function isSUBROUTINEKEYWORD(node: SyntaxNode | null | undefined): node is SUBROUTINEKEYWORDNode;
export interface FUNCTIONKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FUNCTIONKEYWORD;
}
export declare function isFUNCTIONKEYWORD(node: SyntaxNode | null | undefined): node is FUNCTIONKEYWORDNode;
export interface MODULEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MODULEKEYWORD;
}
export declare function isMODULEKEYWORD(node: SyntaxNode | null | undefined): node is MODULEKEYWORDNode;
export interface SUBMODULEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SUBMODULEKEYWORD;
}
export declare function isSUBMODULEKEYWORD(node: SyntaxNode | null | undefined): node is SUBMODULEKEYWORDNode;
export interface MODULEPROCEDUREKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MODULEPROCEDUREKW;
}
export declare function isMODULEPROCEDUREKW(node: SyntaxNode | null | undefined): node is MODULEPROCEDUREKWNode;
export interface CONTAINSKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CONTAINSKEYWORD;
}
export declare function isCONTAINSKEYWORD(node: SyntaxNode | null | undefined): node is CONTAINSKEYWORDNode;
export interface PUREKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PUREKEYWORD;
}
export declare function isPUREKEYWORD(node: SyntaxNode | null | undefined): node is PUREKEYWORDNode;
export interface ELEMENTALKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ELEMENTALKEYWORD;
}
export declare function isELEMENTALKEYWORD(node: SyntaxNode | null | undefined): node is ELEMENTALKEYWORDNode;
export interface RECURSIVEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RECURSIVEKEYWORD;
}
export declare function isRECURSIVEKEYWORD(node: SyntaxNode | null | undefined): node is RECURSIVEKEYWORDNode;
export interface RESULTKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RESULTKEYWORD;
}
export declare function isRESULTKEYWORD(node: SyntaxNode | null | undefined): node is RESULTKEYWORDNode;
export interface BINDKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BINDKEYWORD;
}
export declare function isBINDKEYWORD(node: SyntaxNode | null | undefined): node is BINDKEYWORDNode;
export interface IMPORTKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IMPORTKEYWORD;
}
export declare function isIMPORTKEYWORD(node: SyntaxNode | null | undefined): node is IMPORTKEYWORDNode;
export interface USEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.USEKEYWORD;
}
export declare function isUSEKEYWORD(node: SyntaxNode | null | undefined): node is USEKEYWORDNode;
export interface ONLYKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ONLYKEYWORD;
}
export declare function isONLYKEYWORD(node: SyntaxNode | null | undefined): node is ONLYKEYWORDNode;
export interface NONINTRINSICKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NONINTRINSICKEYWORD;
}
export declare function isNONINTRINSICKEYWORD(node: SyntaxNode | null | undefined): node is NONINTRINSICKEYWORDNode;
export interface ALLOCATEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ALLOCATEKEYWORD;
}
export declare function isALLOCATEKEYWORD(node: SyntaxNode | null | undefined): node is ALLOCATEKEYWORDNode;
export interface DEALLOCATEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DEALLOCATEKEYWORD;
}
export declare function isDEALLOCATEKEYWORD(node: SyntaxNode | null | undefined): node is DEALLOCATEKEYWORDNode;
export interface NULLIFYKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NULLIFYKEYWORD;
}
export declare function isNULLIFYKEYWORD(node: SyntaxNode | null | undefined): node is NULLIFYKEYWORDNode;
export interface ENDKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDKEYWORD;
}
export declare function isENDKEYWORD(node: SyntaxNode | null | undefined): node is ENDKEYWORDNode;
export interface ENDPROGRAMKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDPROGRAMKW;
}
export declare function isENDPROGRAMKW(node: SyntaxNode | null | undefined): node is ENDPROGRAMKWNode;
export interface ENDSUBROUTINEKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDSUBROUTINEKW;
}
export declare function isENDSUBROUTINEKW(node: SyntaxNode | null | undefined): node is ENDSUBROUTINEKWNode;
export interface ENDFUNCTIONKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDFUNCTIONKW;
}
export declare function isENDFUNCTIONKW(node: SyntaxNode | null | undefined): node is ENDFUNCTIONKWNode;
export interface ENDMODULEKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDMODULEKW;
}
export declare function isENDMODULEKW(node: SyntaxNode | null | undefined): node is ENDMODULEKWNode;
export interface ENDSUBMODULEKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDSUBMODULEKW;
}
export declare function isENDSUBMODULEKW(node: SyntaxNode | null | undefined): node is ENDSUBMODULEKWNode;
export interface ENDPROCEDUREKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDPROCEDUREKW;
}
export declare function isENDPROCEDUREKW(node: SyntaxNode | null | undefined): node is ENDPROCEDUREKWNode;
export interface ENDTYPENode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDTYPE;
}
export declare function isENDTYPE(node: SyntaxNode | null | undefined): node is ENDTYPENode;
export interface ENDINTERFACENode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDINTERFACE;
}
export declare function isENDINTERFACE(node: SyntaxNode | null | undefined): node is ENDINTERFACENode;
export interface ENDSELECTNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDSELECT;
}
export declare function isENDSELECT(node: SyntaxNode | null | undefined): node is ENDSELECTNode;
export interface ENDWHERENode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDWHERE;
}
export declare function isENDWHERE(node: SyntaxNode | null | undefined): node is ENDWHERENode;
export interface ENDFORALLNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDFORALL;
}
export declare function isENDFORALL(node: SyntaxNode | null | undefined): node is ENDFORALLNode;
export interface ENDBLOCKNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDBLOCK;
}
export declare function isENDBLOCK(node: SyntaxNode | null | undefined): node is ENDBLOCKNode;
export interface ENDASSOCIATENode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDASSOCIATE;
}
export declare function isENDASSOCIATE(node: SyntaxNode | null | undefined): node is ENDASSOCIATENode;
export interface KINDPREFIXNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KINDPREFIX;
}
export declare function isKINDPREFIX(node: SyntaxNode | null | undefined): node is KINDPREFIXNode;
export interface IFKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IFKEYWORD;
}
export declare function isIFKEYWORD(node: SyntaxNode | null | undefined): node is IFKEYWORDNode;
export interface THENKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.THENKEYWORD;
}
export declare function isTHENKEYWORD(node: SyntaxNode | null | undefined): node is THENKEYWORDNode;
export interface ENDIFNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDIF;
}
export declare function isENDIF(node: SyntaxNode | null | undefined): node is ENDIFNode;
export interface ELSEIFNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ELSEIF;
}
export declare function isELSEIF(node: SyntaxNode | null | undefined): node is ELSEIFNode;
export interface ELSEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ELSEKEYWORD;
}
export declare function isELSEKEYWORD(node: SyntaxNode | null | undefined): node is ELSEKEYWORDNode;
export interface SELECTCASEKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SELECTCASEKW;
}
export declare function isSELECTCASEKW(node: SyntaxNode | null | undefined): node is SELECTCASEKWNode;
export interface SELECTTYPEKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SELECTTYPEKW;
}
export declare function isSELECTTYPEKW(node: SyntaxNode | null | undefined): node is SELECTTYPEKWNode;
export interface TYPEISKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TYPEISKW;
}
export declare function isTYPEISKW(node: SyntaxNode | null | undefined): node is TYPEISKWNode;
export interface CLASSISKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CLASSISKW;
}
export declare function isCLASSISKW(node: SyntaxNode | null | undefined): node is CLASSISKWNode;
export interface CLASSDEFAULTKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CLASSDEFAULTKW;
}
export declare function isCLASSDEFAULTKW(node: SyntaxNode | null | undefined): node is CLASSDEFAULTKWNode;
export interface CASEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CASEKEYWORD;
}
export declare function isCASEKEYWORD(node: SyntaxNode | null | undefined): node is CASEKEYWORDNode;
export interface DEFAULTKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DEFAULTKEYWORD;
}
export declare function isDEFAULTKEYWORD(node: SyntaxNode | null | undefined): node is DEFAULTKEYWORDNode;
export interface DOKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DOKEYWORD;
}
export declare function isDOKEYWORD(node: SyntaxNode | null | undefined): node is DOKEYWORDNode;
export interface WHILEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.WHILEKEYWORD;
}
export declare function isWHILEKEYWORD(node: SyntaxNode | null | undefined): node is WHILEKEYWORDNode;
export interface CONCURRENTKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CONCURRENTKEYWORD;
}
export declare function isCONCURRENTKEYWORD(node: SyntaxNode | null | undefined): node is CONCURRENTKEYWORDNode;
export interface ENDDONode extends SyntaxNode {
  readonly typeId: SyntaxKind.ENDDO;
}
export declare function isENDDO(node: SyntaxNode | null | undefined): node is ENDDONode;
export interface WHEREKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.WHEREKEYWORD;
}
export declare function isWHEREKEYWORD(node: SyntaxNode | null | undefined): node is WHEREKEYWORDNode;
export interface ELSEWHEREKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ELSEWHEREKEYWORD;
}
export declare function isELSEWHEREKEYWORD(node: SyntaxNode | null | undefined): node is ELSEWHEREKEYWORDNode;
export interface FORALLKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FORALLKEYWORD;
}
export declare function isFORALLKEYWORD(node: SyntaxNode | null | undefined): node is FORALLKEYWORDNode;
export interface BLOCKKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BLOCKKEYWORD;
}
export declare function isBLOCKKEYWORD(node: SyntaxNode | null | undefined): node is BLOCKKEYWORDNode;
export interface ASSOCIATEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ASSOCIATEKEYWORD;
}
export declare function isASSOCIATEKEYWORD(node: SyntaxNode | null | undefined): node is ASSOCIATEKEYWORDNode;
export interface INTERFACEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.INTERFACEKEYWORD;
}
export declare function isINTERFACEKEYWORD(node: SyntaxNode | null | undefined): node is INTERFACEKEYWORDNode;
export interface PROCEDUREKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PROCEDUREKEYWORD;
}
export declare function isPROCEDUREKEYWORD(node: SyntaxNode | null | undefined): node is PROCEDUREKEYWORDNode;
export interface GENERICKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.GENERICKEYWORD;
}
export declare function isGENERICKEYWORD(node: SyntaxNode | null | undefined): node is GENERICKEYWORDNode;
export interface PASSKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PASSKEYWORD;
}
export declare function isPASSKEYWORD(node: SyntaxNode | null | undefined): node is PASSKEYWORDNode;
export interface NOPASSKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NOPASSKEYWORD;
}
export declare function isNOPASSKEYWORD(node: SyntaxNode | null | undefined): node is NOPASSKEYWORDNode;
export interface DEFERREDKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DEFERREDKEYWORD;
}
export declare function isDEFERREDKEYWORD(node: SyntaxNode | null | undefined): node is DEFERREDKEYWORDNode;
export interface NONOVERRIDABLEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NONOVERRIDABLEKEYWORD;
}
export declare function isNONOVERRIDABLEKEYWORD(node: SyntaxNode | null | undefined): node is NONOVERRIDABLEKEYWORDNode;
export interface FINALKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FINALKEYWORD;
}
export declare function isFINALKEYWORD(node: SyntaxNode | null | undefined): node is FINALKEYWORDNode;
export interface OPERATORKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OPERATORKEYWORD;
}
export declare function isOPERATORKEYWORD(node: SyntaxNode | null | undefined): node is OPERATORKEYWORDNode;
export interface ASSIGNMENTKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ASSIGNMENTKEYWORD;
}
export declare function isASSIGNMENTKEYWORD(node: SyntaxNode | null | undefined): node is ASSIGNMENTKEYWORDNode;
export interface TYPEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TYPEKEYWORD;
}
export declare function isTYPEKEYWORD(node: SyntaxNode | null | undefined): node is TYPEKEYWORDNode;
export interface CLASSKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CLASSKEYWORD;
}
export declare function isCLASSKEYWORD(node: SyntaxNode | null | undefined): node is CLASSKEYWORDNode;
export interface ABSTRACTKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ABSTRACTKEYWORD;
}
export declare function isABSTRACTKEYWORD(node: SyntaxNode | null | undefined): node is ABSTRACTKEYWORDNode;
export interface EXTENDSKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EXTENDSKEYWORD;
}
export declare function isEXTENDSKEYWORD(node: SyntaxNode | null | undefined): node is EXTENDSKEYWORDNode;
export interface CODIMENSIONKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CODIMENSIONKEYWORD;
}
export declare function isCODIMENSIONKEYWORD(node: SyntaxNode | null | undefined): node is CODIMENSIONKEYWORDNode;
export interface SYNCALLKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SYNCALLKW;
}
export declare function isSYNCALLKW(node: SyntaxNode | null | undefined): node is SYNCALLKWNode;
export interface SYNCIMAGESKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SYNCIMAGESKW;
}
export declare function isSYNCIMAGESKW(node: SyntaxNode | null | undefined): node is SYNCIMAGESKWNode;
export interface SYNCMEMORYKWNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SYNCMEMORYKW;
}
export declare function isSYNCMEMORYKW(node: SyntaxNode | null | undefined): node is SYNCMEMORYKWNode;
export interface CALLKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CALLKEYWORD;
}
export declare function isCALLKEYWORD(node: SyntaxNode | null | undefined): node is CALLKEYWORDNode;
export interface RETURNKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RETURNKEYWORD;
}
export declare function isRETURNKEYWORD(node: SyntaxNode | null | undefined): node is RETURNKEYWORDNode;
export interface CONTINUEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CONTINUEKEYWORD;
}
export declare function isCONTINUEKEYWORD(node: SyntaxNode | null | undefined): node is CONTINUEKEYWORDNode;
export interface STOPKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.STOPKEYWORD;
}
export declare function isSTOPKEYWORD(node: SyntaxNode | null | undefined): node is STOPKEYWORDNode;
export interface PAUSEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PAUSEKEYWORD;
}
export declare function isPAUSEKEYWORD(node: SyntaxNode | null | undefined): node is PAUSEKEYWORDNode;
export interface EXITKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EXITKEYWORD;
}
export declare function isEXITKEYWORD(node: SyntaxNode | null | undefined): node is EXITKEYWORDNode;
export interface CYCLEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CYCLEKEYWORD;
}
export declare function isCYCLEKEYWORD(node: SyntaxNode | null | undefined): node is CYCLEKEYWORDNode;
export interface GOTOKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.GOTOKEYWORD;
}
export declare function isGOTOKEYWORD(node: SyntaxNode | null | undefined): node is GOTOKEYWORDNode;
export interface PRINTKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PRINTKEYWORD;
}
export declare function isPRINTKEYWORD(node: SyntaxNode | null | undefined): node is PRINTKEYWORDNode;
export interface WRITEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.WRITEKEYWORD;
}
export declare function isWRITEKEYWORD(node: SyntaxNode | null | undefined): node is WRITEKEYWORDNode;
export interface READKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.READKEYWORD;
}
export declare function isREADKEYWORD(node: SyntaxNode | null | undefined): node is READKEYWORDNode;
export interface OPENKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OPENKEYWORD;
}
export declare function isOPENKEYWORD(node: SyntaxNode | null | undefined): node is OPENKEYWORDNode;
export interface CLOSEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CLOSEKEYWORD;
}
export declare function isCLOSEKEYWORD(node: SyntaxNode | null | undefined): node is CLOSEKEYWORDNode;
export interface FORMATKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FORMATKEYWORD;
}
export declare function isFORMATKEYWORD(node: SyntaxNode | null | undefined): node is FORMATKEYWORDNode;
export interface COMMONKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.COMMONKEYWORD;
}
export declare function isCOMMONKEYWORD(node: SyntaxNode | null | undefined): node is COMMONKEYWORDNode;
export interface EQUIVALENCEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EQUIVALENCEKEYWORD;
}
export declare function isEQUIVALENCEKEYWORD(node: SyntaxNode | null | undefined): node is EQUIVALENCEKEYWORDNode;
export interface DATAKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DATAKEYWORD;
}
export declare function isDATAKEYWORD(node: SyntaxNode | null | undefined): node is DATAKEYWORDNode;
export interface PARAMETERKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PARAMETERKEYWORD;
}
export declare function isPARAMETERKEYWORD(node: SyntaxNode | null | undefined): node is PARAMETERKEYWORDNode;
export interface DIMENSIONKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DIMENSIONKEYWORD;
}
export declare function isDIMENSIONKEYWORD(node: SyntaxNode | null | undefined): node is DIMENSIONKEYWORDNode;
export interface IMPLICITKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IMPLICITKEYWORD;
}
export declare function isIMPLICITKEYWORD(node: SyntaxNode | null | undefined): node is IMPLICITKEYWORDNode;
export interface NONEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NONEKEYWORD;
}
export declare function isNONEKEYWORD(node: SyntaxNode | null | undefined): node is NONEKEYWORDNode;
export interface INTENTKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.INTENTKEYWORD;
}
export declare function isINTENTKEYWORD(node: SyntaxNode | null | undefined): node is INTENTKEYWORDNode;
export interface INTENTSPECNode extends SyntaxNode {
  readonly typeId: SyntaxKind.INTENTSPEC;
}
export declare function isINTENTSPEC(node: SyntaxNode | null | undefined): node is INTENTSPECNode;
export interface SAVEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SAVEKEYWORD;
}
export declare function isSAVEKEYWORD(node: SyntaxNode | null | undefined): node is SAVEKEYWORDNode;
export interface ALLOCATABLEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ALLOCATABLEKEYWORD;
}
export declare function isALLOCATABLEKEYWORD(node: SyntaxNode | null | undefined): node is ALLOCATABLEKEYWORDNode;
export interface OPTIONALKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OPTIONALKEYWORD;
}
export declare function isOPTIONALKEYWORD(node: SyntaxNode | null | undefined): node is OPTIONALKEYWORDNode;
export interface VALUEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.VALUEKEYWORD;
}
export declare function isVALUEKEYWORD(node: SyntaxNode | null | undefined): node is VALUEKEYWORDNode;
export interface POINTERKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.POINTERKEYWORD;
}
export declare function isPOINTERKEYWORD(node: SyntaxNode | null | undefined): node is POINTERKEYWORDNode;
export interface TARGETKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TARGETKEYWORD;
}
export declare function isTARGETKEYWORD(node: SyntaxNode | null | undefined): node is TARGETKEYWORDNode;
export interface PROTECTEDKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PROTECTEDKEYWORD;
}
export declare function isPROTECTEDKEYWORD(node: SyntaxNode | null | undefined): node is PROTECTEDKEYWORDNode;
export interface VOLATILEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.VOLATILEKEYWORD;
}
export declare function isVOLATILEKEYWORD(node: SyntaxNode | null | undefined): node is VOLATILEKEYWORDNode;
export interface CONTIGUOUSKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CONTIGUOUSKEYWORD;
}
export declare function isCONTIGUOUSKEYWORD(node: SyntaxNode | null | undefined): node is CONTIGUOUSKEYWORDNode;
export interface PUBLICKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PUBLICKEYWORD;
}
export declare function isPUBLICKEYWORD(node: SyntaxNode | null | undefined): node is PUBLICKEYWORDNode;
export interface PRIVATEKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PRIVATEKEYWORD;
}
export declare function isPRIVATEKEYWORD(node: SyntaxNode | null | undefined): node is PRIVATEKEYWORDNode;
export interface EXTERNALKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EXTERNALKEYWORD;
}
export declare function isEXTERNALKEYWORD(node: SyntaxNode | null | undefined): node is EXTERNALKEYWORDNode;
export interface INTRINSICKEYWORDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.INTRINSICKEYWORD;
}
export declare function isINTRINSICKEYWORD(node: SyntaxNode | null | undefined): node is INTRINSICKEYWORDNode;
export interface TYPESPECIFIERNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TYPESPECIFIER;
}
export declare function isTYPESPECIFIER(node: SyntaxNode | null | undefined): node is TYPESPECIFIERNode;
export interface STATEARRAYNode extends SyntaxNode {
  readonly typeId: SyntaxKind.STATEARRAY;
}
export declare function isSTATEARRAY(node: SyntaxNode | null | undefined): node is STATEARRAYNode;
export interface SPECIALCONSTANTNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SPECIALCONSTANT;
}
export declare function isSPECIALCONSTANT(node: SyntaxNode | null | undefined): node is SPECIALCONSTANTNode;
export interface IDENTIFIERNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IDENTIFIER;
}
export declare function isIDENTIFIER(node: SyntaxNode | null | undefined): node is IDENTIFIERNode;
export interface PORTIDENTIFIERNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PORTIDENTIFIER;
}
export declare function isPORTIDENTIFIER(node: SyntaxNode | null | undefined): node is PORTIDENTIFIERNode;
export interface DIMDIRECTIVENode extends SyntaxNode {
  readonly typeId: SyntaxKind.DIMDIRECTIVE;
}
export declare function isDIMDIRECTIVE(node: SyntaxNode | null | undefined): node is DIMDIRECTIVENode;
export interface NUMBERNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NUMBER;
}
export declare function isNUMBER(node: SyntaxNode | null | undefined): node is NUMBERNode;
export interface STRINGNode extends SyntaxNode {
  readonly typeId: SyntaxKind.STRING;
}
export declare function isSTRING(node: SyntaxNode | null | undefined): node is STRINGNode;
export interface BOOLEANNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BOOLEAN;
}
export declare function isBOOLEAN(node: SyntaxNode | null | undefined): node is BOOLEANNode;
export declare namespace Cst {
  export function kind(node: SyntaxNode | null | undefined): string;
  export function normalize(token: string | null | undefined): string;
  export const SourceFile: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SourceFileNode;
  };
  export const ProgramUnit: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ProgramUnitNode;
  };
  export const ProcedurePrefix: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ProcedurePrefixNode;
  };
  export const FunctionReturnType: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FunctionReturnTypeNode;
    kind(node: SyntaxNode | null | undefined): SyntaxNode | null;
    kindList(node: SyntaxNode | null | undefined): SyntaxNode[];
    len(node: SyntaxNode | null | undefined): SyntaxNode | null;
    lenList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const BindCSpec: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BindCSpecNode;
    bindName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bindNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ProgramDeclaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ProgramDeclarationNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SubroutineDeclaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SubroutineDeclarationNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    parameters(node: SyntaxNode | null | undefined): SyntaxNode | null;
    parametersList(node: SyntaxNode | null | undefined): SyntaxNode[];
    bind(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bindList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FunctionDeclaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FunctionDeclarationNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    returnType(node: SyntaxNode | null | undefined): SyntaxNode | null;
    returnTypeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    parameters(node: SyntaxNode | null | undefined): SyntaxNode | null;
    parametersList(node: SyntaxNode | null | undefined): SyntaxNode[];
    resultVar(node: SyntaxNode | null | undefined): SyntaxNode | null;
    resultVarList(node: SyntaxNode | null | undefined): SyntaxNode[];
    bind(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bindList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ModuleDeclaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ModuleDeclarationNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ParentIdentifier: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ParentIdentifierNode;
    ancestor(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ancestorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    parent(node: SyntaxNode | null | undefined): SyntaxNode | null;
    parentList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SeparateModuleSubprogram: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SeparateModuleSubprogramNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SubmoduleDeclaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SubmoduleDeclarationNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ENDPROGRAM: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDPROGRAMNode;
    endName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    endNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ENDSUBROUTINE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDSUBROUTINENode;
    endName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    endNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ENDFUNCTION: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDFUNCTIONNode;
    endName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    endNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ENDMODULE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDMODULENode;
    endName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    endNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ENDSUBMODULE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDSUBMODULENode;
    endName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    endNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ENDPROCEDURE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDPROCEDURENode;
    endName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    endNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ParameterList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ParameterListNode;
  };
  export const Statement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is StatementNode;
  };
  export const UseRename: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UseRenameNode;
    local(node: SyntaxNode | null | undefined): SyntaxNode | null;
    localList(node: SyntaxNode | null | undefined): SyntaxNode[];
    original(node: SyntaxNode | null | undefined): SyntaxNode | null;
    originalList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const UseOnlyItem: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UseOnlyItemNode;
  };
  export const UseStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UseStatementNode;
    module(node: SyntaxNode | null | undefined): SyntaxNode | null;
    moduleList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ImportStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImportStatementNode;
  };
  export const AllocateStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AllocateStatementNode;
    items(node: SyntaxNode | null | undefined): SyntaxNode | null;
    itemsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DeallocateStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DeallocateStatementNode;
    items(node: SyntaxNode | null | undefined): SyntaxNode | null;
    itemsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NullifyStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NullifyStatementNode;
    items(node: SyntaxNode | null | undefined): SyntaxNode | null;
    itemsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DerivedTypeSpec: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DerivedTypeSpecNode;
    typeName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ClassTypeSpec: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ClassTypeSpecNode;
    typeName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TypeAttribute: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeAttributeNode;
  };
  export const TypeBoundBindingAttr: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeBoundBindingAttrNode;
  };
  export const TypeBoundBinding: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeBoundBindingNode;
    binding(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bindingList(node: SyntaxNode | null | undefined): SyntaxNode[];
    target(node: SyntaxNode | null | undefined): SyntaxNode | null;
    targetList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TypeBoundProcedureStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeBoundProcedureStatementNode;
    interfaceName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    interfaceNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TypeBoundGenericStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeBoundGenericStatementNode;
    genericSpec(node: SyntaxNode | null | undefined): SyntaxNode | null;
    genericSpecList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TypeBoundFinalStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeBoundFinalStatementNode;
  };
  export const TypeBoundMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeBoundMemberNode;
  };
  export const TypeDeclaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeDeclarationNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ProcedureDeclarationStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ProcedureDeclarationStatementNode;
    declarators(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaratorsList(node: SyntaxNode | null | undefined): SyntaxNode[];
    interfaceName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    interfaceNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    kind(node: SyntaxNode | null | undefined): SyntaxNode | null;
    kindList(node: SyntaxNode | null | undefined): SyntaxNode[];
    len(node: SyntaxNode | null | undefined): SyntaxNode | null;
    lenList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const InterfaceGenericSpec: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InterfaceGenericSpecNode;
  };
  export const ModuleProcedureStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ModuleProcedureStatementNode;
  };
  export const InterfaceBlock: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InterfaceBlockNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KindSelectorItem: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KindSelectorItemNode;
  };
  export const DeclarationStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DeclarationStatementNode;
    typeField(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declarators(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaratorsList(node: SyntaxNode | null | undefined): SyntaxNode[];
    kind(node: SyntaxNode | null | undefined): SyntaxNode | null;
    kindList(node: SyntaxNode | null | undefined): SyntaxNode[];
    len(node: SyntaxNode | null | undefined): SyntaxNode | null;
    lenList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const CoarrayBound: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CoarrayBoundNode;
  };
  export const CoarraySpec: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CoarraySpecNode;
  };
  export const AttributeSpec: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AttributeSpecNode;
    intent(node: SyntaxNode | null | undefined): SyntaxNode | null;
    intentList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DeclaratorList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DeclaratorListNode;
  };
  export const Declarator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DeclaratorNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    dimensions(node: SyntaxNode | null | undefined): SyntaxNode | null;
    dimensionsList(node: SyntaxNode | null | undefined): SyntaxNode[];
    codimensions(node: SyntaxNode | null | undefined): SyntaxNode | null;
    codimensionsList(node: SyntaxNode | null | undefined): SyntaxNode[];
    init(node: SyntaxNode | null | undefined): SyntaxNode | null;
    initList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SubscriptItem: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SubscriptItemNode;
  };
  export const DimensionList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DimensionListNode;
  };
  export const DimensionStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DimensionStatementNode;
  };
  export const CodimensionStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CodimensionStatementNode;
  };
  export const CommonStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CommonStatementNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    variables(node: SyntaxNode | null | undefined): SyntaxNode | null;
    variablesList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EquivalenceSet: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EquivalenceSetNode;
  };
  export const EquivalenceStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EquivalenceStatementNode;
  };
  export const DataTargetItem: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataTargetItemNode;
  };
  export const DataTargetList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataTargetListNode;
  };
  export const DataValue: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataValueNode;
  };
  export const DataValueList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataValueListNode;
  };
  export const DataStmtSet: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataStmtSetNode;
  };
  export const DataStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataStatementNode;
  };
  export const ParameterStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ParameterStatementNode;
    assignments(node: SyntaxNode | null | undefined): SyntaxNode | null;
    assignmentsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ParameterAssignmentList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ParameterAssignmentListNode;
  };
  export const ParameterAssignment: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ParameterAssignmentNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ImplicitNoneSpec: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImplicitNoneSpecNode;
  };
  export const ImplicitRange: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImplicitRangeNode;
  };
  export const ImplicitGroup: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImplicitGroupNode;
  };
  export const ImplicitStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImplicitStatementNode;
  };
  export const ExternalStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExternalStatementNode;
  };
  export const IntrinsicStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IntrinsicStatementNode;
  };
  export const PublicPrivateStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PublicPrivateStatementNode;
  };
  export const SaveStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SaveStatementNode;
  };
  export const IdentifierList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IdentifierListNode;
  };
  export const AssignmentStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AssignmentStatementNode;
    target(node: SyntaxNode | null | undefined): SyntaxNode | null;
    targetList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PointerAssignmentStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PointerAssignmentStatementNode;
    pointer(node: SyntaxNode | null | undefined): SyntaxNode | null;
    pointerList(node: SyntaxNode | null | undefined): SyntaxNode[];
    target(node: SyntaxNode | null | undefined): SyntaxNode | null;
    targetList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const Target: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TargetNode;
  };
  export const StateRef: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is StateRefNode;
    array(node: SyntaxNode | null | undefined): SyntaxNode | null;
    arrayList(node: SyntaxNode | null | undefined): SyntaxNode[];
    index(node: SyntaxNode | null | undefined): SyntaxNode | null;
    indexList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PortRef: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PortRefNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    dim(node: SyntaxNode | null | undefined): SyntaxNode | null;
    dimList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ComponentRef: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ComponentRefNode;
    object(node: SyntaxNode | null | undefined): SyntaxNode | null;
    objectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    member(node: SyntaxNode | null | undefined): SyntaxNode | null;
    memberList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const BlockIfStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BlockIfStatementNode;
    condition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    conditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ElseIfClause: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ElseIfClauseNode;
    condition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    conditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ElseClause: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ElseClauseNode;
  };
  export const ArithmeticIfStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ArithmeticIfStatementNode;
    condition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    conditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    negLabel(node: SyntaxNode | null | undefined): SyntaxNode | null;
    negLabelList(node: SyntaxNode | null | undefined): SyntaxNode[];
    zeroLabel(node: SyntaxNode | null | undefined): SyntaxNode | null;
    zeroLabelList(node: SyntaxNode | null | undefined): SyntaxNode[];
    posLabel(node: SyntaxNode | null | undefined): SyntaxNode | null;
    posLabelList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const InlineIfStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InlineIfStatementNode;
    condition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    conditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    action(node: SyntaxNode | null | undefined): SyntaxNode | null;
    actionList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const InlineAction: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InlineActionNode;
  };
  export const SelectCaseStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SelectCaseStatementNode;
    selector(node: SyntaxNode | null | undefined): SyntaxNode | null;
    selectorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SelectTypeStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SelectTypeStatementNode;
    selector(node: SyntaxNode | null | undefined): SyntaxNode | null;
    selectorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TypeGuardClause: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeGuardClauseNode;
    guardType(node: SyntaxNode | null | undefined): SyntaxNode | null;
    guardTypeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    kind(node: SyntaxNode | null | undefined): SyntaxNode | null;
    kindList(node: SyntaxNode | null | undefined): SyntaxNode[];
    len(node: SyntaxNode | null | undefined): SyntaxNode | null;
    lenList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const CaseClause: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CaseClauseNode;
  };
  export const CaseSelectorList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CaseSelectorListNode;
  };
  export const CaseSelector: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CaseSelectorNode;
  };
  export const DoStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DoStatementNode;
    variable(node: SyntaxNode | null | undefined): SyntaxNode | null;
    variableList(node: SyntaxNode | null | undefined): SyntaxNode[];
    start(node: SyntaxNode | null | undefined): SyntaxNode | null;
    startList(node: SyntaxNode | null | undefined): SyntaxNode[];
    end(node: SyntaxNode | null | undefined): SyntaxNode | null;
    endList(node: SyntaxNode | null | undefined): SyntaxNode[];
    step(node: SyntaxNode | null | undefined): SyntaxNode | null;
    stepList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DoWhileStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DoWhileStatementNode;
    condition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    conditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DoConcurrentHeader: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DoConcurrentHeaderNode;
    kind(node: SyntaxNode | null | undefined): SyntaxNode | null;
    kindList(node: SyntaxNode | null | undefined): SyntaxNode[];
    len(node: SyntaxNode | null | undefined): SyntaxNode | null;
    lenList(node: SyntaxNode | null | undefined): SyntaxNode[];
    mask(node: SyntaxNode | null | undefined): SyntaxNode | null;
    maskList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DoConcurrentStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DoConcurrentStatementNode;
    header(node: SyntaxNode | null | undefined): SyntaxNode | null;
    headerList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const LabeledDoStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LabeledDoStatementNode;
    label(node: SyntaxNode | null | undefined): SyntaxNode | null;
    labelList(node: SyntaxNode | null | undefined): SyntaxNode[];
    variable(node: SyntaxNode | null | undefined): SyntaxNode | null;
    variableList(node: SyntaxNode | null | undefined): SyntaxNode[];
    start(node: SyntaxNode | null | undefined): SyntaxNode | null;
    startList(node: SyntaxNode | null | undefined): SyntaxNode[];
    end(node: SyntaxNode | null | undefined): SyntaxNode | null;
    endList(node: SyntaxNode | null | undefined): SyntaxNode[];
    step(node: SyntaxNode | null | undefined): SyntaxNode | null;
    stepList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const LabeledContinueEnd: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LabeledContinueEndNode;
    label(node: SyntaxNode | null | undefined): SyntaxNode | null;
    labelList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ElsewhereClause: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ElsewhereClauseNode;
  };
  export const WhereBlockBody: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is WhereBlockBodyNode;
  };
  export const WhereStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is WhereStatementNode;
    mask(node: SyntaxNode | null | undefined): SyntaxNode | null;
    maskList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ForallTriplet: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ForallTripletNode;
    var(node: SyntaxNode | null | undefined): SyntaxNode | null;
    varList(node: SyntaxNode | null | undefined): SyntaxNode[];
    start(node: SyntaxNode | null | undefined): SyntaxNode | null;
    startList(node: SyntaxNode | null | undefined): SyntaxNode[];
    end(node: SyntaxNode | null | undefined): SyntaxNode | null;
    endList(node: SyntaxNode | null | undefined): SyntaxNode[];
    stride(node: SyntaxNode | null | undefined): SyntaxNode | null;
    strideList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ForallHeader: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ForallHeaderNode;
  };
  export const ForallBlockBody: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ForallBlockBodyNode;
  };
  export const ForallStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ForallStatementNode;
  };
  export const BlockStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BlockStatementNode;
  };
  export const AssociateItem: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AssociateItemNode;
    alias(node: SyntaxNode | null | undefined): SyntaxNode | null;
    aliasList(node: SyntaxNode | null | undefined): SyntaxNode[];
    selector(node: SyntaxNode | null | undefined): SyntaxNode | null;
    selectorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AssociateStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AssociateStatementNode;
  };
  export const CallStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CallStatementNode;
    subroutine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subroutineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    arguments(node: SyntaxNode | null | undefined): SyntaxNode | null;
    argumentsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ReturnStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ReturnStatementNode;
  };
  export const StopStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is StopStatementNode;
  };
  export const PauseStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PauseStatementNode;
  };
  export const ExitStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExitStatementNode;
  };
  export const CycleStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CycleStatementNode;
  };
  export const NumberList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NumberListNode;
  };
  export const GotoStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is GotoStatementNode;
    label(node: SyntaxNode | null | undefined): SyntaxNode | null;
    labelList(node: SyntaxNode | null | undefined): SyntaxNode[];
    labels(node: SyntaxNode | null | undefined): SyntaxNode | null;
    labelsList(node: SyntaxNode | null | undefined): SyntaxNode[];
    expr(node: SyntaxNode | null | undefined): SyntaxNode | null;
    exprList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ExpressionList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExpressionListNode;
  };
  export const IoControlItem: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IoControlItemNode;
    key(node: SyntaxNode | null | undefined): SyntaxNode | null;
    keyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const IoControlList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IoControlListNode;
  };
  export const PrintStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PrintStatementNode;
  };
  export const WriteStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is WriteStatementNode;
  };
  export const ReadStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ReadStatementNode;
  };
  export const OpenStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OpenStatementNode;
    arguments(node: SyntaxNode | null | undefined): SyntaxNode | null;
    argumentsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const CloseStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CloseStatementNode;
    arguments(node: SyntaxNode | null | undefined): SyntaxNode | null;
    argumentsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FormatItem: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FormatItemNode;
  };
  export const FormatParenGroup: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FormatParenGroupNode;
  };
  export const FormatStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FormatStatementNode;
  };
  export const ContinueStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ContinueStatementNode;
  };
  export const SyncAllStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SyncAllStatementNode;
    stats(node: SyntaxNode | null | undefined): SyntaxNode | null;
    statsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SyncImagesStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SyncImagesStatementNode;
    stats(node: SyntaxNode | null | undefined): SyntaxNode | null;
    statsList(node: SyntaxNode | null | undefined): SyntaxNode[];
    images(node: SyntaxNode | null | undefined): SyntaxNode | null;
    imagesList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SyncMemoryStatement: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SyncMemoryStatementNode;
    stats(node: SyntaxNode | null | undefined): SyntaxNode | null;
    statsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KeywordArgument: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KeywordArgumentNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ArgumentItem: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ArgumentItemNode;
  };
  export const ArgumentList: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ArgumentListNode;
  };
  export const Expression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExpressionNode;
  };
  export const BinaryExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BinaryExpressionNode;
    left(node: SyntaxNode | null | undefined): SyntaxNode | null;
    leftList(node: SyntaxNode | null | undefined): SyntaxNode[];
    right(node: SyntaxNode | null | undefined): SyntaxNode | null;
    rightList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const UnaryExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UnaryExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ArrayConstructor: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ArrayConstructorNode;
  };
  export const PrimaryExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PrimaryExpressionNode;
    expr(node: SyntaxNode | null | undefined): SyntaxNode | null;
    exprList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ArrayOrCallRef: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ArrayOrCallRefNode;
    callee(node: SyntaxNode | null | undefined): SyntaxNode | null;
    calleeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    arguments(node: SyntaxNode | null | undefined): SyntaxNode | null;
    argumentsList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const LOGICALOR: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LOGICALORNode;
  };
  export const LOGICALAND: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LOGICALANDNode;
  };
  export const EQUALITYOP: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EQUALITYOPNode;
  };
  export const RELATIONALOP: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RELATIONALOPNode;
  };
  export const LOGICALNOT: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LOGICALNOTNode;
  };
  export const CONCATOP: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CONCATOPNode;
  };
  export const POWEROP: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is POWEROPNode;
  };
  export const PROGRAMKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PROGRAMKEYWORDNode;
  };
  export const SUBROUTINEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SUBROUTINEKEYWORDNode;
  };
  export const FUNCTIONKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FUNCTIONKEYWORDNode;
  };
  export const MODULEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MODULEKEYWORDNode;
  };
  export const SUBMODULEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SUBMODULEKEYWORDNode;
  };
  export const MODULEPROCEDUREKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MODULEPROCEDUREKWNode;
  };
  export const CONTAINSKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CONTAINSKEYWORDNode;
  };
  export const PUREKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PUREKEYWORDNode;
  };
  export const ELEMENTALKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ELEMENTALKEYWORDNode;
  };
  export const RECURSIVEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RECURSIVEKEYWORDNode;
  };
  export const RESULTKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RESULTKEYWORDNode;
  };
  export const BINDKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BINDKEYWORDNode;
  };
  export const IMPORTKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IMPORTKEYWORDNode;
  };
  export const USEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is USEKEYWORDNode;
  };
  export const ONLYKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ONLYKEYWORDNode;
  };
  export const NONINTRINSICKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NONINTRINSICKEYWORDNode;
  };
  export const ALLOCATEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ALLOCATEKEYWORDNode;
  };
  export const DEALLOCATEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DEALLOCATEKEYWORDNode;
  };
  export const NULLIFYKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NULLIFYKEYWORDNode;
  };
  export const ENDKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDKEYWORDNode;
  };
  export const ENDPROGRAMKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDPROGRAMKWNode;
  };
  export const ENDSUBROUTINEKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDSUBROUTINEKWNode;
  };
  export const ENDFUNCTIONKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDFUNCTIONKWNode;
  };
  export const ENDMODULEKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDMODULEKWNode;
  };
  export const ENDSUBMODULEKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDSUBMODULEKWNode;
  };
  export const ENDPROCEDUREKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDPROCEDUREKWNode;
  };
  export const ENDTYPE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDTYPENode;
  };
  export const ENDINTERFACE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDINTERFACENode;
  };
  export const ENDSELECT: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDSELECTNode;
  };
  export const ENDWHERE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDWHERENode;
  };
  export const ENDFORALL: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDFORALLNode;
  };
  export const ENDBLOCK: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDBLOCKNode;
  };
  export const ENDASSOCIATE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDASSOCIATENode;
  };
  export const KINDPREFIX: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KINDPREFIXNode;
  };
  export const IFKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IFKEYWORDNode;
  };
  export const THENKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is THENKEYWORDNode;
  };
  export const ENDIF: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDIFNode;
  };
  export const ELSEIF: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ELSEIFNode;
  };
  export const ELSEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ELSEKEYWORDNode;
  };
  export const SELECTCASEKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SELECTCASEKWNode;
  };
  export const SELECTTYPEKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SELECTTYPEKWNode;
  };
  export const TYPEISKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TYPEISKWNode;
  };
  export const CLASSISKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CLASSISKWNode;
  };
  export const CLASSDEFAULTKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CLASSDEFAULTKWNode;
  };
  export const CASEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CASEKEYWORDNode;
  };
  export const DEFAULTKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DEFAULTKEYWORDNode;
  };
  export const DOKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DOKEYWORDNode;
  };
  export const WHILEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is WHILEKEYWORDNode;
  };
  export const CONCURRENTKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CONCURRENTKEYWORDNode;
  };
  export const ENDDO: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ENDDONode;
  };
  export const WHEREKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is WHEREKEYWORDNode;
  };
  export const ELSEWHEREKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ELSEWHEREKEYWORDNode;
  };
  export const FORALLKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FORALLKEYWORDNode;
  };
  export const BLOCKKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BLOCKKEYWORDNode;
  };
  export const ASSOCIATEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ASSOCIATEKEYWORDNode;
  };
  export const INTERFACEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is INTERFACEKEYWORDNode;
  };
  export const PROCEDUREKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PROCEDUREKEYWORDNode;
  };
  export const GENERICKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is GENERICKEYWORDNode;
  };
  export const PASSKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PASSKEYWORDNode;
  };
  export const NOPASSKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NOPASSKEYWORDNode;
  };
  export const DEFERREDKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DEFERREDKEYWORDNode;
  };
  export const NONOVERRIDABLEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NONOVERRIDABLEKEYWORDNode;
  };
  export const FINALKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FINALKEYWORDNode;
  };
  export const OPERATORKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OPERATORKEYWORDNode;
  };
  export const ASSIGNMENTKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ASSIGNMENTKEYWORDNode;
  };
  export const TYPEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TYPEKEYWORDNode;
  };
  export const CLASSKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CLASSKEYWORDNode;
  };
  export const ABSTRACTKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ABSTRACTKEYWORDNode;
  };
  export const EXTENDSKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EXTENDSKEYWORDNode;
  };
  export const CODIMENSIONKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CODIMENSIONKEYWORDNode;
  };
  export const SYNCALLKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SYNCALLKWNode;
  };
  export const SYNCIMAGESKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SYNCIMAGESKWNode;
  };
  export const SYNCMEMORYKW: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SYNCMEMORYKWNode;
  };
  export const CALLKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CALLKEYWORDNode;
  };
  export const RETURNKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RETURNKEYWORDNode;
  };
  export const CONTINUEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CONTINUEKEYWORDNode;
  };
  export const STOPKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is STOPKEYWORDNode;
  };
  export const PAUSEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PAUSEKEYWORDNode;
  };
  export const EXITKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EXITKEYWORDNode;
  };
  export const CYCLEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CYCLEKEYWORDNode;
  };
  export const GOTOKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is GOTOKEYWORDNode;
  };
  export const PRINTKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PRINTKEYWORDNode;
  };
  export const WRITEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is WRITEKEYWORDNode;
  };
  export const READKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is READKEYWORDNode;
  };
  export const OPENKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OPENKEYWORDNode;
  };
  export const CLOSEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CLOSEKEYWORDNode;
  };
  export const FORMATKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FORMATKEYWORDNode;
  };
  export const COMMONKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is COMMONKEYWORDNode;
  };
  export const EQUIVALENCEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EQUIVALENCEKEYWORDNode;
  };
  export const DATAKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DATAKEYWORDNode;
  };
  export const PARAMETERKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PARAMETERKEYWORDNode;
  };
  export const DIMENSIONKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DIMENSIONKEYWORDNode;
  };
  export const IMPLICITKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IMPLICITKEYWORDNode;
  };
  export const NONEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NONEKEYWORDNode;
  };
  export const INTENTKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is INTENTKEYWORDNode;
  };
  export const INTENTSPEC: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is INTENTSPECNode;
  };
  export const SAVEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SAVEKEYWORDNode;
  };
  export const ALLOCATABLEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ALLOCATABLEKEYWORDNode;
  };
  export const OPTIONALKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OPTIONALKEYWORDNode;
  };
  export const VALUEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is VALUEKEYWORDNode;
  };
  export const POINTERKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is POINTERKEYWORDNode;
  };
  export const TARGETKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TARGETKEYWORDNode;
  };
  export const PROTECTEDKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PROTECTEDKEYWORDNode;
  };
  export const VOLATILEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is VOLATILEKEYWORDNode;
  };
  export const CONTIGUOUSKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CONTIGUOUSKEYWORDNode;
  };
  export const PUBLICKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PUBLICKEYWORDNode;
  };
  export const PRIVATEKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PRIVATEKEYWORDNode;
  };
  export const EXTERNALKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EXTERNALKEYWORDNode;
  };
  export const INTRINSICKEYWORD: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is INTRINSICKEYWORDNode;
  };
  export const TYPESPECIFIER: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TYPESPECIFIERNode;
  };
  export const STATEARRAY: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is STATEARRAYNode;
  };
  export const SPECIALCONSTANT: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SPECIALCONSTANTNode;
  };
  export const IDENTIFIER: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IDENTIFIERNode;
  };
  export const PORTIDENTIFIER: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PORTIDENTIFIERNode;
  };
  export const DIMDIRECTIVE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DIMDIRECTIVENode;
  };
  export const NUMBER: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NUMBERNode;
  };
  export const STRING: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is STRINGNode;
  };
  export const BOOLEAN: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BOOLEANNode;
  };
}
