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
  OntologyDocument = 78,
  PrefixDeclaration = 79,
  PrefixName = 80,
  AbbreviatedIRI = 81,
  IRI = 82,
  Annotation = 83,
  Ontology = 84,
  ImportDeclaration = 85,
  Axiom = 86,
  _Axiom = 86,
  Declaration = 87,
  AnnotationAssertionAxiom = 88,
  Entity = 89,
  _Entity = 89,
  ClassEntity = 90,
  ObjectPropertyEntity = 91,
  DataPropertyEntity = 92,
  AnnotationPropertyEntity = 93,
  DatatypeEntity = 94,
  NamedIndividualEntity = 95,
  ObjectInverseOf = 96,
  ObjectPropertyExpression = 97,
  _ObjectPropertyExpression = 97,
  ClassExpression = 98,
  _ClassExpression = 98,
  ObjectIntersectionOf = 99,
  ObjectUnionOf = 100,
  ObjectComplementOf = 101,
  ObjectSomeValuesFrom = 102,
  ObjectAllValuesFrom = 103,
  ObjectHasSelf = 104,
  ObjectHasValue = 105,
  ObjectOneOf = 106,
  ObjectMinCardinality = 107,
  ObjectMaxCardinality = 108,
  ObjectExactCardinality = 109,
  DataSomeValuesFrom = 110,
  DataAllValuesFrom = 111,
  DataHasValue = 112,
  DataMinCardinality = 113,
  DataMaxCardinality = 114,
  DataExactCardinality = 115,
  FacetRestriction = 116,
  DatatypeRestriction = 117,
  DataIntersectionOf = 118,
  DataUnionOf = 119,
  DataComplementOf = 120,
  DataOneOf = 121,
  DataRange = 122,
  SubClassOfAxiom = 123,
  EquivalentClassesAxiom = 124,
  DisjointClassesAxiom = 125,
  DisjointUnionAxiom = 126,
  ObjectPropertyChain = 127,
  SubObjectPropertyOfAxiom = 128,
  EquivalentObjectPropertiesAxiom = 129,
  SubDataPropertyOfAxiom = 130,
  EquivalentDataPropertiesAxiom = 131,
  InverseObjectPropertiesAxiom = 132,
  DisjointObjectPropertiesAxiom = 133,
  DisjointDataPropertiesAxiom = 134,
  HasKeyAxiom = 135,
  ObjectPropertyDomainAxiom = 136,
  ObjectPropertyRangeAxiom = 137,
  DataPropertyDomainAxiom = 138,
  DataPropertyRangeAxiom = 139,
  FunctionalObjectPropertyAxiom = 140,
  InverseFunctionalObjectPropertyAxiom = 141,
  ReflexiveObjectPropertyAxiom = 142,
  IrreflexiveObjectPropertyAxiom = 143,
  SymmetricObjectPropertyAxiom = 144,
  AsymmetricObjectPropertyAxiom = 145,
  TransitiveObjectPropertyAxiom = 146,
  FunctionalDataPropertyAxiom = 147,
  ObjectPropertyAssertionAxiom = 148,
  DataPropertyAssertionAxiom = 149,
  NegativeObjectPropertyAssertionAxiom = 150,
  NegativeDataPropertyAssertionAxiom = 151,
  ClassAssertionAxiom = 152,
  SameIndividualAxiom = 153,
  DifferentIndividualsAxiom = 154,
  START = 155,
  _START = 155,
  IDENT = 158,
  INTEGER = 159,
  FullIRI = 161,
  StringLiteral = 164,
  EOF = 1023,
}

export declare enum FieldId {
  Name = 1,
  name = 1,
  Iri = 2,
  iri = 2,
  Property = 3,
  property = 3,
  Value = 4,
  value = 4,
  VersionIri = 5,
  versionIri = 5,
  Import = 6,
  import = 6,
  Annotation = 7,
  annotation = 7,
  Axiom = 8,
  axiom = 8,
  Entity = 9,
  entity = 9,
  Subject = 10,
  subject = 10,
  Individual = 11,
  individual = 11,
  Cardinality = 12,
  cardinality = 12,
  Filler = 13,
  filler = 13,
  Range = 14,
  range = 14,
  Facet = 15,
  facet = 15,
  Datatype = 16,
  datatype = 16,
  SubClass = 17,
  subClass = 17,
  SuperClass = 18,
  superClass = 18,
  ClassExpr = 19,
  classExpr = 19,
  Class = 20,
  class = 20,
  DisjointClass = 21,
  disjointClass = 21,
  SubProperty = 22,
  subProperty = 22,
  SuperProperty = 23,
  superProperty = 23,
  InverseProperty = 24,
  inverseProperty = 24,
  ObjectProperty = 25,
  objectProperty = 25,
  DataProperty = 26,
  dataProperty = 26,
  Domain = 27,
  domain = 27,
  ObjectNode = 28,
  object = 28,
}

/** Strips quotes from parser token strings (e.g. '"der"' -> 'der', '":' -> ':') */
export declare function normalizeToken(token: string | null | undefined): string;

/** Returns the normalized type of a CST node (stripped of quotes). */
export declare function cstKind(node: SyntaxNode | null | undefined): string;
export interface OntologyDocumentNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OntologyDocument;
}
export declare function isOntologyDocument(node: SyntaxNode | null | undefined): node is OntologyDocumentNode;
export interface PrefixDeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PrefixDeclaration;
}
export declare function isPrefixDeclaration(node: SyntaxNode | null | undefined): node is PrefixDeclarationNode;
export interface PrefixNameNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PrefixName;
}
export declare function isPrefixName(node: SyntaxNode | null | undefined): node is PrefixNameNode;
export interface AbbreviatedIRINode extends SyntaxNode {
  readonly typeId: SyntaxKind.AbbreviatedIRI;
}
export declare function isAbbreviatedIRI(node: SyntaxNode | null | undefined): node is AbbreviatedIRINode;
export interface IRINode extends SyntaxNode {
  readonly typeId: SyntaxKind.IRI;
}
export declare function isIRI(node: SyntaxNode | null | undefined): node is IRINode;
export interface AnnotationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Annotation;
}
export declare function isAnnotation(node: SyntaxNode | null | undefined): node is AnnotationNode;
export interface OntologyNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Ontology;
}
export declare function isOntology(node: SyntaxNode | null | undefined): node is OntologyNode;
export interface ImportDeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ImportDeclaration;
}
export declare function isImportDeclaration(node: SyntaxNode | null | undefined): node is ImportDeclarationNode;
export interface DeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Declaration;
}
export declare function isDeclaration(node: SyntaxNode | null | undefined): node is DeclarationNode;
export interface AnnotationAssertionAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AnnotationAssertionAxiom;
}
export declare function isAnnotationAssertionAxiom(node: SyntaxNode | null | undefined): node is AnnotationAssertionAxiomNode;
export interface ClassEntityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ClassEntity;
}
export declare function isClassEntity(node: SyntaxNode | null | undefined): node is ClassEntityNode;
export interface ObjectPropertyEntityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectPropertyEntity;
}
export declare function isObjectPropertyEntity(node: SyntaxNode | null | undefined): node is ObjectPropertyEntityNode;
export interface DataPropertyEntityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataPropertyEntity;
}
export declare function isDataPropertyEntity(node: SyntaxNode | null | undefined): node is DataPropertyEntityNode;
export interface AnnotationPropertyEntityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AnnotationPropertyEntity;
}
export declare function isAnnotationPropertyEntity(node: SyntaxNode | null | undefined): node is AnnotationPropertyEntityNode;
export interface DatatypeEntityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DatatypeEntity;
}
export declare function isDatatypeEntity(node: SyntaxNode | null | undefined): node is DatatypeEntityNode;
export interface NamedIndividualEntityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NamedIndividualEntity;
}
export declare function isNamedIndividualEntity(node: SyntaxNode | null | undefined): node is NamedIndividualEntityNode;
export interface ObjectInverseOfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectInverseOf;
}
export declare function isObjectInverseOf(node: SyntaxNode | null | undefined): node is ObjectInverseOfNode;
export interface ObjectIntersectionOfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectIntersectionOf;
}
export declare function isObjectIntersectionOf(node: SyntaxNode | null | undefined): node is ObjectIntersectionOfNode;
export interface ObjectUnionOfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectUnionOf;
}
export declare function isObjectUnionOf(node: SyntaxNode | null | undefined): node is ObjectUnionOfNode;
export interface ObjectComplementOfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectComplementOf;
}
export declare function isObjectComplementOf(node: SyntaxNode | null | undefined): node is ObjectComplementOfNode;
export interface ObjectSomeValuesFromNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectSomeValuesFrom;
}
export declare function isObjectSomeValuesFrom(node: SyntaxNode | null | undefined): node is ObjectSomeValuesFromNode;
export interface ObjectAllValuesFromNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectAllValuesFrom;
}
export declare function isObjectAllValuesFrom(node: SyntaxNode | null | undefined): node is ObjectAllValuesFromNode;
export interface ObjectHasSelfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectHasSelf;
}
export declare function isObjectHasSelf(node: SyntaxNode | null | undefined): node is ObjectHasSelfNode;
export interface ObjectHasValueNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectHasValue;
}
export declare function isObjectHasValue(node: SyntaxNode | null | undefined): node is ObjectHasValueNode;
export interface ObjectOneOfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectOneOf;
}
export declare function isObjectOneOf(node: SyntaxNode | null | undefined): node is ObjectOneOfNode;
export interface ObjectMinCardinalityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectMinCardinality;
}
export declare function isObjectMinCardinality(node: SyntaxNode | null | undefined): node is ObjectMinCardinalityNode;
export interface ObjectMaxCardinalityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectMaxCardinality;
}
export declare function isObjectMaxCardinality(node: SyntaxNode | null | undefined): node is ObjectMaxCardinalityNode;
export interface ObjectExactCardinalityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectExactCardinality;
}
export declare function isObjectExactCardinality(node: SyntaxNode | null | undefined): node is ObjectExactCardinalityNode;
export interface DataSomeValuesFromNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataSomeValuesFrom;
}
export declare function isDataSomeValuesFrom(node: SyntaxNode | null | undefined): node is DataSomeValuesFromNode;
export interface DataAllValuesFromNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataAllValuesFrom;
}
export declare function isDataAllValuesFrom(node: SyntaxNode | null | undefined): node is DataAllValuesFromNode;
export interface DataHasValueNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataHasValue;
}
export declare function isDataHasValue(node: SyntaxNode | null | undefined): node is DataHasValueNode;
export interface DataMinCardinalityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataMinCardinality;
}
export declare function isDataMinCardinality(node: SyntaxNode | null | undefined): node is DataMinCardinalityNode;
export interface DataMaxCardinalityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataMaxCardinality;
}
export declare function isDataMaxCardinality(node: SyntaxNode | null | undefined): node is DataMaxCardinalityNode;
export interface DataExactCardinalityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataExactCardinality;
}
export declare function isDataExactCardinality(node: SyntaxNode | null | undefined): node is DataExactCardinalityNode;
export interface FacetRestrictionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FacetRestriction;
}
export declare function isFacetRestriction(node: SyntaxNode | null | undefined): node is FacetRestrictionNode;
export interface DatatypeRestrictionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DatatypeRestriction;
}
export declare function isDatatypeRestriction(node: SyntaxNode | null | undefined): node is DatatypeRestrictionNode;
export interface DataIntersectionOfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataIntersectionOf;
}
export declare function isDataIntersectionOf(node: SyntaxNode | null | undefined): node is DataIntersectionOfNode;
export interface DataUnionOfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataUnionOf;
}
export declare function isDataUnionOf(node: SyntaxNode | null | undefined): node is DataUnionOfNode;
export interface DataComplementOfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataComplementOf;
}
export declare function isDataComplementOf(node: SyntaxNode | null | undefined): node is DataComplementOfNode;
export interface DataOneOfNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataOneOf;
}
export declare function isDataOneOf(node: SyntaxNode | null | undefined): node is DataOneOfNode;
export interface DataRangeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataRange;
}
export declare function isDataRange(node: SyntaxNode | null | undefined): node is DataRangeNode;
export interface SubClassOfAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SubClassOfAxiom;
}
export declare function isSubClassOfAxiom(node: SyntaxNode | null | undefined): node is SubClassOfAxiomNode;
export interface EquivalentClassesAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EquivalentClassesAxiom;
}
export declare function isEquivalentClassesAxiom(node: SyntaxNode | null | undefined): node is EquivalentClassesAxiomNode;
export interface DisjointClassesAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DisjointClassesAxiom;
}
export declare function isDisjointClassesAxiom(node: SyntaxNode | null | undefined): node is DisjointClassesAxiomNode;
export interface DisjointUnionAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DisjointUnionAxiom;
}
export declare function isDisjointUnionAxiom(node: SyntaxNode | null | undefined): node is DisjointUnionAxiomNode;
export interface ObjectPropertyChainNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectPropertyChain;
}
export declare function isObjectPropertyChain(node: SyntaxNode | null | undefined): node is ObjectPropertyChainNode;
export interface SubObjectPropertyOfAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SubObjectPropertyOfAxiom;
}
export declare function isSubObjectPropertyOfAxiom(node: SyntaxNode | null | undefined): node is SubObjectPropertyOfAxiomNode;
export interface EquivalentObjectPropertiesAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EquivalentObjectPropertiesAxiom;
}
export declare function isEquivalentObjectPropertiesAxiom(node: SyntaxNode | null | undefined): node is EquivalentObjectPropertiesAxiomNode;
export interface SubDataPropertyOfAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SubDataPropertyOfAxiom;
}
export declare function isSubDataPropertyOfAxiom(node: SyntaxNode | null | undefined): node is SubDataPropertyOfAxiomNode;
export interface EquivalentDataPropertiesAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EquivalentDataPropertiesAxiom;
}
export declare function isEquivalentDataPropertiesAxiom(node: SyntaxNode | null | undefined): node is EquivalentDataPropertiesAxiomNode;
export interface InverseObjectPropertiesAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InverseObjectPropertiesAxiom;
}
export declare function isInverseObjectPropertiesAxiom(node: SyntaxNode | null | undefined): node is InverseObjectPropertiesAxiomNode;
export interface DisjointObjectPropertiesAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DisjointObjectPropertiesAxiom;
}
export declare function isDisjointObjectPropertiesAxiom(node: SyntaxNode | null | undefined): node is DisjointObjectPropertiesAxiomNode;
export interface DisjointDataPropertiesAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DisjointDataPropertiesAxiom;
}
export declare function isDisjointDataPropertiesAxiom(node: SyntaxNode | null | undefined): node is DisjointDataPropertiesAxiomNode;
export interface HasKeyAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.HasKeyAxiom;
}
export declare function isHasKeyAxiom(node: SyntaxNode | null | undefined): node is HasKeyAxiomNode;
export interface ObjectPropertyDomainAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectPropertyDomainAxiom;
}
export declare function isObjectPropertyDomainAxiom(node: SyntaxNode | null | undefined): node is ObjectPropertyDomainAxiomNode;
export interface ObjectPropertyRangeAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectPropertyRangeAxiom;
}
export declare function isObjectPropertyRangeAxiom(node: SyntaxNode | null | undefined): node is ObjectPropertyRangeAxiomNode;
export interface DataPropertyDomainAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataPropertyDomainAxiom;
}
export declare function isDataPropertyDomainAxiom(node: SyntaxNode | null | undefined): node is DataPropertyDomainAxiomNode;
export interface DataPropertyRangeAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataPropertyRangeAxiom;
}
export declare function isDataPropertyRangeAxiom(node: SyntaxNode | null | undefined): node is DataPropertyRangeAxiomNode;
export interface FunctionalObjectPropertyAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FunctionalObjectPropertyAxiom;
}
export declare function isFunctionalObjectPropertyAxiom(node: SyntaxNode | null | undefined): node is FunctionalObjectPropertyAxiomNode;
export interface InverseFunctionalObjectPropertyAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InverseFunctionalObjectPropertyAxiom;
}
export declare function isInverseFunctionalObjectPropertyAxiom(node: SyntaxNode | null | undefined): node is InverseFunctionalObjectPropertyAxiomNode;
export interface ReflexiveObjectPropertyAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ReflexiveObjectPropertyAxiom;
}
export declare function isReflexiveObjectPropertyAxiom(node: SyntaxNode | null | undefined): node is ReflexiveObjectPropertyAxiomNode;
export interface IrreflexiveObjectPropertyAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IrreflexiveObjectPropertyAxiom;
}
export declare function isIrreflexiveObjectPropertyAxiom(node: SyntaxNode | null | undefined): node is IrreflexiveObjectPropertyAxiomNode;
export interface SymmetricObjectPropertyAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SymmetricObjectPropertyAxiom;
}
export declare function isSymmetricObjectPropertyAxiom(node: SyntaxNode | null | undefined): node is SymmetricObjectPropertyAxiomNode;
export interface AsymmetricObjectPropertyAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AsymmetricObjectPropertyAxiom;
}
export declare function isAsymmetricObjectPropertyAxiom(node: SyntaxNode | null | undefined): node is AsymmetricObjectPropertyAxiomNode;
export interface TransitiveObjectPropertyAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TransitiveObjectPropertyAxiom;
}
export declare function isTransitiveObjectPropertyAxiom(node: SyntaxNode | null | undefined): node is TransitiveObjectPropertyAxiomNode;
export interface FunctionalDataPropertyAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FunctionalDataPropertyAxiom;
}
export declare function isFunctionalDataPropertyAxiom(node: SyntaxNode | null | undefined): node is FunctionalDataPropertyAxiomNode;
export interface ObjectPropertyAssertionAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectPropertyAssertionAxiom;
}
export declare function isObjectPropertyAssertionAxiom(node: SyntaxNode | null | undefined): node is ObjectPropertyAssertionAxiomNode;
export interface DataPropertyAssertionAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DataPropertyAssertionAxiom;
}
export declare function isDataPropertyAssertionAxiom(node: SyntaxNode | null | undefined): node is DataPropertyAssertionAxiomNode;
export interface NegativeObjectPropertyAssertionAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NegativeObjectPropertyAssertionAxiom;
}
export declare function isNegativeObjectPropertyAssertionAxiom(node: SyntaxNode | null | undefined): node is NegativeObjectPropertyAssertionAxiomNode;
export interface NegativeDataPropertyAssertionAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NegativeDataPropertyAssertionAxiom;
}
export declare function isNegativeDataPropertyAssertionAxiom(node: SyntaxNode | null | undefined): node is NegativeDataPropertyAssertionAxiomNode;
export interface ClassAssertionAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ClassAssertionAxiom;
}
export declare function isClassAssertionAxiom(node: SyntaxNode | null | undefined): node is ClassAssertionAxiomNode;
export interface SameIndividualAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SameIndividualAxiom;
}
export declare function isSameIndividualAxiom(node: SyntaxNode | null | undefined): node is SameIndividualAxiomNode;
export interface DifferentIndividualsAxiomNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DifferentIndividualsAxiom;
}
export declare function isDifferentIndividualsAxiom(node: SyntaxNode | null | undefined): node is DifferentIndividualsAxiomNode;
export interface IDENTNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IDENT;
}
export declare function isIDENT(node: SyntaxNode | null | undefined): node is IDENTNode;
export interface INTEGERNode extends SyntaxNode {
  readonly typeId: SyntaxKind.INTEGER;
}
export declare function isINTEGER(node: SyntaxNode | null | undefined): node is INTEGERNode;
export interface FullIRINode extends SyntaxNode {
  readonly typeId: SyntaxKind.FullIRI;
}
export declare function isFullIRI(node: SyntaxNode | null | undefined): node is FullIRINode;
export interface StringLiteralNode extends SyntaxNode {
  readonly typeId: SyntaxKind.StringLiteral;
}
export declare function isStringLiteral(node: SyntaxNode | null | undefined): node is StringLiteralNode;
export declare namespace Cst {
  export function kind(node: SyntaxNode | null | undefined): string;
  export function normalize(token: string | null | undefined): string;
  export const OntologyDocument: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OntologyDocumentNode;
  };
  export const PrefixDeclaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PrefixDeclarationNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    iri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    iriList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PrefixName: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PrefixNameNode;
  };
  export const AbbreviatedIRI: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AbbreviatedIRINode;
  };
  export const IRI: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IRINode;
  };
  export const Annotation: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AnnotationNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const Ontology: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OntologyNode;
    iri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    iriList(node: SyntaxNode | null | undefined): SyntaxNode[];
    versionIri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    versionIriList(node: SyntaxNode | null | undefined): SyntaxNode[];
    import(node: SyntaxNode | null | undefined): SyntaxNode | null;
    importList(node: SyntaxNode | null | undefined): SyntaxNode[];
    annotation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    annotationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    axiom(node: SyntaxNode | null | undefined): SyntaxNode | null;
    axiomList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ImportDeclaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImportDeclarationNode;
    iri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    iriList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const Declaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DeclarationNode;
    entity(node: SyntaxNode | null | undefined): SyntaxNode | null;
    entityList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AnnotationAssertionAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AnnotationAssertionAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    subject(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subjectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ClassEntity: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ClassEntityNode;
    iri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    iriList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectPropertyEntity: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectPropertyEntityNode;
    iri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    iriList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DataPropertyEntity: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataPropertyEntityNode;
    iri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    iriList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AnnotationPropertyEntity: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AnnotationPropertyEntityNode;
    iri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    iriList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DatatypeEntity: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DatatypeEntityNode;
    iri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    iriList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NamedIndividualEntity: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NamedIndividualEntityNode;
    iri(node: SyntaxNode | null | undefined): SyntaxNode | null;
    iriList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectInverseOf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectInverseOfNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectIntersectionOf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectIntersectionOfNode;
  };
  export const ObjectUnionOf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectUnionOfNode;
  };
  export const ObjectComplementOf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectComplementOfNode;
  };
  export const ObjectSomeValuesFrom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectSomeValuesFromNode;
  };
  export const ObjectAllValuesFrom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectAllValuesFromNode;
  };
  export const ObjectHasSelf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectHasSelfNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectHasValue: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectHasValueNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    individual(node: SyntaxNode | null | undefined): SyntaxNode | null;
    individualList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectOneOf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectOneOfNode;
    individual(node: SyntaxNode | null | undefined): SyntaxNode | null;
    individualList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectMinCardinality: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectMinCardinalityNode;
    cardinality(node: SyntaxNode | null | undefined): SyntaxNode | null;
    cardinalityList(node: SyntaxNode | null | undefined): SyntaxNode[];
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    filler(node: SyntaxNode | null | undefined): SyntaxNode | null;
    fillerList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectMaxCardinality: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectMaxCardinalityNode;
    cardinality(node: SyntaxNode | null | undefined): SyntaxNode | null;
    cardinalityList(node: SyntaxNode | null | undefined): SyntaxNode[];
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    filler(node: SyntaxNode | null | undefined): SyntaxNode | null;
    fillerList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectExactCardinality: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectExactCardinalityNode;
    cardinality(node: SyntaxNode | null | undefined): SyntaxNode | null;
    cardinalityList(node: SyntaxNode | null | undefined): SyntaxNode[];
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    filler(node: SyntaxNode | null | undefined): SyntaxNode | null;
    fillerList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DataSomeValuesFrom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataSomeValuesFromNode;
  };
  export const DataAllValuesFrom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataAllValuesFromNode;
  };
  export const DataHasValue: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataHasValueNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DataMinCardinality: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataMinCardinalityNode;
    cardinality(node: SyntaxNode | null | undefined): SyntaxNode | null;
    cardinalityList(node: SyntaxNode | null | undefined): SyntaxNode[];
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    range(node: SyntaxNode | null | undefined): SyntaxNode | null;
    rangeList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DataMaxCardinality: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataMaxCardinalityNode;
    cardinality(node: SyntaxNode | null | undefined): SyntaxNode | null;
    cardinalityList(node: SyntaxNode | null | undefined): SyntaxNode[];
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    range(node: SyntaxNode | null | undefined): SyntaxNode | null;
    rangeList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DataExactCardinality: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataExactCardinalityNode;
    cardinality(node: SyntaxNode | null | undefined): SyntaxNode | null;
    cardinalityList(node: SyntaxNode | null | undefined): SyntaxNode[];
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    range(node: SyntaxNode | null | undefined): SyntaxNode | null;
    rangeList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FacetRestriction: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FacetRestrictionNode;
    facet(node: SyntaxNode | null | undefined): SyntaxNode | null;
    facetList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DatatypeRestriction: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DatatypeRestrictionNode;
    datatype(node: SyntaxNode | null | undefined): SyntaxNode | null;
    datatypeList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DataIntersectionOf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataIntersectionOfNode;
  };
  export const DataUnionOf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataUnionOfNode;
  };
  export const DataComplementOf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataComplementOfNode;
  };
  export const DataOneOf: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataOneOfNode;
  };
  export const DataRange: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataRangeNode;
  };
  export const SubClassOfAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SubClassOfAxiomNode;
    subClass(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subClassList(node: SyntaxNode | null | undefined): SyntaxNode[];
    superClass(node: SyntaxNode | null | undefined): SyntaxNode | null;
    superClassList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EquivalentClassesAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EquivalentClassesAxiomNode;
    classExpr(node: SyntaxNode | null | undefined): SyntaxNode | null;
    classExprList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DisjointClassesAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DisjointClassesAxiomNode;
    classExpr(node: SyntaxNode | null | undefined): SyntaxNode | null;
    classExprList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DisjointUnionAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DisjointUnionAxiomNode;
    class(node: SyntaxNode | null | undefined): SyntaxNode | null;
    classList(node: SyntaxNode | null | undefined): SyntaxNode[];
    disjointClass(node: SyntaxNode | null | undefined): SyntaxNode | null;
    disjointClassList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectPropertyChain: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectPropertyChainNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SubObjectPropertyOfAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SubObjectPropertyOfAxiomNode;
    subProperty(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subPropertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    superProperty(node: SyntaxNode | null | undefined): SyntaxNode | null;
    superPropertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EquivalentObjectPropertiesAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EquivalentObjectPropertiesAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SubDataPropertyOfAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SubDataPropertyOfAxiomNode;
    subProperty(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subPropertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    superProperty(node: SyntaxNode | null | undefined): SyntaxNode | null;
    superPropertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EquivalentDataPropertiesAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EquivalentDataPropertiesAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const InverseObjectPropertiesAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InverseObjectPropertiesAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    inverseProperty(node: SyntaxNode | null | undefined): SyntaxNode | null;
    inversePropertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DisjointObjectPropertiesAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DisjointObjectPropertiesAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DisjointDataPropertiesAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DisjointDataPropertiesAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const HasKeyAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is HasKeyAxiomNode;
    classExpr(node: SyntaxNode | null | undefined): SyntaxNode | null;
    classExprList(node: SyntaxNode | null | undefined): SyntaxNode[];
    objectProperty(node: SyntaxNode | null | undefined): SyntaxNode | null;
    objectPropertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    dataProperty(node: SyntaxNode | null | undefined): SyntaxNode | null;
    dataPropertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectPropertyDomainAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectPropertyDomainAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    domain(node: SyntaxNode | null | undefined): SyntaxNode | null;
    domainList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectPropertyRangeAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectPropertyRangeAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    range(node: SyntaxNode | null | undefined): SyntaxNode | null;
    rangeList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DataPropertyDomainAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataPropertyDomainAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    domain(node: SyntaxNode | null | undefined): SyntaxNode | null;
    domainList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DataPropertyRangeAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataPropertyRangeAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    range(node: SyntaxNode | null | undefined): SyntaxNode | null;
    rangeList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FunctionalObjectPropertyAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FunctionalObjectPropertyAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const InverseFunctionalObjectPropertyAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InverseFunctionalObjectPropertyAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ReflexiveObjectPropertyAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ReflexiveObjectPropertyAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const IrreflexiveObjectPropertyAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IrreflexiveObjectPropertyAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SymmetricObjectPropertyAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SymmetricObjectPropertyAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AsymmetricObjectPropertyAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AsymmetricObjectPropertyAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TransitiveObjectPropertyAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TransitiveObjectPropertyAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FunctionalDataPropertyAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FunctionalDataPropertyAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectPropertyAssertionAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectPropertyAssertionAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    subject(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subjectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    object(node: SyntaxNode | null | undefined): SyntaxNode | null;
    objectList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DataPropertyAssertionAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DataPropertyAssertionAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    subject(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subjectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NegativeObjectPropertyAssertionAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NegativeObjectPropertyAssertionAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    subject(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subjectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    object(node: SyntaxNode | null | undefined): SyntaxNode | null;
    objectList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NegativeDataPropertyAssertionAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NegativeDataPropertyAssertionAxiomNode;
    property(node: SyntaxNode | null | undefined): SyntaxNode | null;
    propertyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    subject(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subjectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ClassAssertionAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ClassAssertionAxiomNode;
    classExpr(node: SyntaxNode | null | undefined): SyntaxNode | null;
    classExprList(node: SyntaxNode | null | undefined): SyntaxNode[];
    individual(node: SyntaxNode | null | undefined): SyntaxNode | null;
    individualList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SameIndividualAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SameIndividualAxiomNode;
    individual(node: SyntaxNode | null | undefined): SyntaxNode | null;
    individualList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DifferentIndividualsAxiom: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DifferentIndividualsAxiomNode;
    individual(node: SyntaxNode | null | undefined): SyntaxNode | null;
    individualList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const IDENT: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IDENTNode;
  };
  export const INTEGER: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is INTEGERNode;
  };
  export const FullIRI: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FullIRINode;
  };
  export const StringLiteral: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is StringLiteralNode;
  };
}
