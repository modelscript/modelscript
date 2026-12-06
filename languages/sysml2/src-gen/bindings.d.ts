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
  RootNamespace = 229,
  PackageBodyElement = 230,
  _PackageBodyElement = 230,
  Identification = 231,
  _Identification = 231,
  RelationshipBody = 232,
  _RelationshipBody = 232,
  KermlRelationshipBody = 233,
  _KermlRelationshipBody = 233,
  VisibilityIndicator = 234,
  OptVisibility = 235,
  _OptVisibility = 235,
  OptEmptySuccession = 236,
  _OptEmptySuccession = 236,
  OptPrefixMetadataMembers = 237,
  _OptPrefixMetadataMembers = 237,
  OptUsageModifiers = 238,
  _OptUsageModifiers = 238,
  OptFrom = 239,
  _OptFrom = 239,
  Dependency = 240,
  Annotation = 241,
  OwnedAnnotation = 242,
  AnnotatingMember = 243,
  AnnotatingElement = 244,
  _AnnotatingElement = 244,
  Comment = 245,
  Documentation = 246,
  TextualRepresentation = 247,
  OptShortName = 248,
  _OptShortName = 248,
  PrefixMetadataAnnotation = 249,
  PrefixMetadataMember = 250,
  PrefixMetadataUsage = 251,
  OptMetadataDecl = 252,
  _OptMetadataDecl = 252,
  MetadataUsage = 253,
  MetadataTyping = 254,
  MetadataBody = 255,
  _MetadataBody = 255,
  MetadataBodyUsageMember = 256,
  OptRef = 257,
  _OptRef = 257,
  MetadataBodyUsage = 258,
  MetadataDefinition = 259,
  Package = 260,
  LibraryPackage = 261,
  PackageBody = 262,
  _PackageBody = 262,
  PackageMember = 263,
  ElementFilterMember = 264,
  AliasMember = 265,
  ImportPrefix = 266,
  _ImportPrefix = 266,
  Import = 267,
  MembershipImport = 268,
  ImportedMembership = 269,
  _ImportedMembership = 269,
  NamespaceImport = 270,
  ImportedNamespace = 271,
  _ImportedNamespace = 271,
  FilterPackage = 272,
  FilterPackageImport = 273,
  FilterPackageMembershipImport = 274,
  FilterPackageNamespaceImport = 275,
  FilterPackageMember = 276,
  DefinitionElement = 277,
  _DefinitionElement = 277,
  UsageElement = 278,
  _UsageElement = 278,
  NonOccurrenceUsageElement = 279,
  _NonOccurrenceUsageElement = 279,
  OccurrenceUsageElement = 280,
  _OccurrenceUsageElement = 280,
  StructureUsageElement = 281,
  _StructureUsageElement = 281,
  BehaviorUsageElement = 282,
  _BehaviorUsageElement = 282,
  SubclassificationPart = 283,
  _SubclassificationPart = 283,
  OwnedSubclassification = 284,
  FeatureDeclaration = 285,
  _FeatureDeclaration = 285,
  FeatureSpecializationPart = 286,
  _FeatureSpecializationPart = 286,
  MultiplicityPart = 287,
  _MultiplicityPart = 287,
  FeatureSpecialization = 288,
  _FeatureSpecialization = 288,
  Chains = 289,
  _Chains = 289,
  Inverting = 290,
  _Inverting = 290,
  Featuring = 291,
  _Featuring = 291,
  FeatureConjugation = 292,
  _FeatureConjugation = 292,
  FeatureTypeRelationships = 293,
  _FeatureTypeRelationships = 293,
  Typings = 294,
  _Typings = 294,
  Subsettings = 295,
  _Subsettings = 295,
  References = 296,
  _References = 296,
  Crosses = 297,
  _Crosses = 297,
  Redefinitions = 298,
  _Redefinitions = 298,
  FeatureTyping = 299,
  OwnedFeatureTyping = 300,
  OwnedSubsetting = 301,
  OwnedReferenceSubsetting = 302,
  OwnedCrossSubsetting = 303,
  OwnedRedefinition = 304,
  OwnedMultiplicity = 305,
  MultiplicityRange = 306,
  MultiplicityExpressionMember = 307,
  Definition = 308,
  _Definition = 308,
  DefinitionBody = 309,
  _DefinitionBody = 309,
  DefinitionBodyItem = 310,
  _DefinitionBodyItem = 310,
  DefinitionMember = 311,
  VariantUsageMember = 312,
  NonOccurrenceUsageMember = 313,
  OccurrenceUsageMember = 314,
  UsageModifier = 315,
  _usage_modifier = 315,
  UsageDeclaration = 316,
  _UsageDeclaration = 316,
  UsageCompletion = 317,
  _UsageCompletion = 317,
  Usage = 318,
  _Usage = 318,
  ValuePart = 319,
  _ValuePart = 319,
  FeatureValue = 320,
  DefaultReferenceUsage = 321,
  ReferenceUsage = 322,
  AttributeDefinition = 323,
  AttributeUsage = 324,
  EnumerationDefinition = 325,
  EnumerationBody = 326,
  _EnumerationBody = 326,
  EnumerationUsageMember = 327,
  EnumeratedValue = 328,
  EnumerationUsage = 329,
  OccurrenceDefinition = 330,
  IndividualDefinition = 331,
  UserDefinedDefinition = 332,
  OccurrenceUsage = 333,
  EventOccurrenceUsage = 334,
  KermlTypeRelationship = 335,
  _KermlTypeRelationship = 335,
  KermlDefinitionHeader = 336,
  _KermlDefinitionHeader = 336,
  KermlClassifierDefinition = 337,
  KermlTypeDefinition = 338,
  KermlDataTypeDefinition = 339,
  KermlClassDefinition = 340,
  KermlStructureDefinition = 341,
  KermlAssociationDefinition = 342,
  KermlInteractionDefinition = 343,
  KermlBehaviorDefinition = 344,
  KermlFunctionDefinition = 345,
  KermlPredicateDefinition = 346,
  KermlMetaclassDefinition = 347,
  KermlMultiplicityDefinition = 348,
  KermlFeatureUsage = 349,
  KermlConnectorUsage = 350,
  KermlDisjoining = 351,
  KermlSpecialization = 352,
  KermlConjugation = 353,
  KermlFeatureInverting = 354,
  KermlTypeFeaturing = 355,
  KermlStepUsage = 356,
  KermlExprUsage = 357,
  ItemDefinition = 358,
  ItemUsage = 359,
  PartDefinition = 360,
  PartUsage = 361,
  PortDefinition = 362,
  PortUsage = 363,
  ConjugatedPortTyping = 364,
  ConnectorEndMember = 365,
  OptConnectorEndName = 366,
  _OptConnectorEndName = 366,
  ConnectorEnd = 367,
  ConnectionDefinition = 368,
  ConnectionUsage = 369,
  ConnectorPart = 370,
  _ConnectorPart = 370,
  BinaryConnectorPart = 371,
  _BinaryConnectorPart = 371,
  NaryConnectorPart = 372,
  _NaryConnectorPart = 372,
  BindingConnectorAsUsage = 373,
  OptSuccessionDecl = 374,
  _OptSuccessionDecl = 374,
  SuccessionAsUsage = 375,
  InterfaceDefinition = 376,
  InterfaceUsage = 377,
  AllocationDefinition = 378,
  AllocationUsage = 379,
  FlowDefinition = 380,
  FlowUsage = 381,
  SuccessionFlowUsage = 382,
  PayloadFeatureMember = 383,
  PayloadFeature = 384,
  FlowEndMember = 385,
  OptRefSubDot = 386,
  _OptRefSubDot = 386,
  FlowEnd = 387,
  FlowFeatureMember = 388,
  FlowFeature = 389,
  ActionDefinition = 390,
  ActionBody = 391,
  _ActionBody = 391,
  ActionBodyItem = 392,
  _ActionBodyItem = 392,
  TargetSuccessionMember = 393,
  EmptySuccessionMember = 394,
  MultiplicitySourceEnd = 395,
  ActionNodeMember = 396,
  OptActionPrefix = 397,
  _OptActionPrefix = 397,
  ActionNode = 398,
  _ActionNode = 398,
  IfNode = 399,
  ActionBodyParameter = 400,
  WhileLoopNode = 401,
  ForLoopNode = 402,
  ForVariableDeclaration = 403,
  ControlNode = 404,
  MergeNode = 405,
  DecisionNode = 406,
  JoinNode = 407,
  ForkNode = 408,
  ActionUsage = 409,
  AcceptParameterPart = 410,
  _AcceptParameterPart = 410,
  AcceptActionNode = 411,
  SendActionNode = 412,
  AssignActionNode = 413,
  TerminateActionNode = 414,
  PerformActionUsage = 415,
  CalculationDefinition = 416,
  CalculationBody = 417,
  _CalculationBody = 417,
  ParameterList = 418,
  _ParameterList = 418,
  ParameterMember = 419,
  ReturnParameterMember = 420,
  ResultExpressionMember = 421,
  CalculationUsage = 422,
  ConstraintDefinition = 423,
  ConstraintUsage = 424,
  AssertConstraintUsage = 425,
  RequirementDefinition = 426,
  RequirementBody = 427,
  _RequirementBody = 427,
  RequirementBodyItem = 428,
  _RequirementBodyItem = 428,
  FramedConcernMember = 429,
  SubjectMember = 430,
  SubjectUsage = 431,
  RequirementConstraintMember = 432,
  RequirementConstraintUsage = 433,
  ActorMember = 434,
  ActorUsage = 435,
  StakeholderMember = 436,
  StakeholderUsage = 437,
  RequirementUsage = 438,
  SatisfyRequirementUsage = 439,
  ConcernDefinition = 440,
  ConcernUsage = 441,
  CaseDefinition = 442,
  CaseBody = 443,
  _CaseBody = 443,
  CaseUsage = 444,
  AnalysisCaseDefinition = 445,
  AnalysisCaseUsage = 446,
  VerificationCaseDefinition = 447,
  VerificationCaseUsage = 448,
  VerificationBody = 449,
  _VerificationBody = 449,
  VerificationBodyItem = 450,
  _VerificationBodyItem = 450,
  VerifyRequirementUsageMember = 451,
  VerifyRequirementUsage = 452,
  ObjectiveMember = 453,
  ObjectiveRequirementUsage = 454,
  UseCaseDefinition = 455,
  UseCaseUsage = 456,
  IncludeUseCaseUsage = 457,
  StateDefinition = 458,
  StateBodyItem = 459,
  _StateBodyItem = 459,
  EntryActionMember = 460,
  DoActionMember = 461,
  ExitActionMember = 462,
  StateActionUsage = 463,
  StateUsage = 464,
  ExhibitStateUsage = 465,
  TransitionEffectAction = 466,
  _TransitionEffectAction = 466,
  TransitionUsageMember = 467,
  TargetTransitionUsageMember = 468,
  TargetTransitionUsage = 469,
  TransitionUsage = 470,
  ExposeMember = 471,
  ViewRenderingMember = 472,
  ViewDefinition = 473,
  ViewUsage = 474,
  ViewpointDefinition = 475,
  ViewpointUsage = 476,
  RenderingDefinition = 477,
  RenderingUsage = 478,
  OwnedExpressionMember = 479,
  OwnedExpression = 480,
  Expression = 481,
  _Expression = 481,
  OwnedExpressionReference = 482,
  ConditionalExpression = 483,
  NullCoalescingTail = 484,
  _NullCoalescingTail = 484,
  NullCoalescingExpression = 485,
  ImpliesExpressionReference = 486,
  ImpliesExpressionMember = 487,
  ImpliesTail = 488,
  _ImpliesTail = 488,
  ImpliesExpression = 489,
  OrExpressionReference = 490,
  OrExpressionMember = 491,
  OrTail = 492,
  _OrTail = 492,
  OrExpression = 493,
  XorExpressionReference = 494,
  XorExpressionMember = 495,
  XorTail = 496,
  _XorTail = 496,
  XorExpression = 497,
  AndTail = 498,
  _AndTail = 498,
  AndExpression = 499,
  EqualityExpressionReference = 500,
  EqualityExpressionMember = 501,
  EqualityExpression = 502,
  EqualityOperator = 503,
  ClassificationExpression = 504,
  ClassificationTestOperator = 505,
  MetadataReference = 506,
  TypeReferenceMember = 507,
  TypeResultMember = 508,
  TypeReference = 509,
  ReferenceTyping = 510,
  RelationalExpression = 511,
  RelationalOperator = 512,
  RangeExpression = 513,
  AdditiveExpression = 514,
  AdditiveOperator = 515,
  MultiplicativeExpression = 516,
  MultiplicativeOperator = 517,
  ExponentiationExpression = 518,
  ExponentiationOperator = 519,
  UnaryExpression = 520,
  UnaryOperator = 521,
  ExtentExpression = 522,
  PostfixOperation = 523,
  _postfix_operation = 523,
  LitOrRef = 524,
  _LitOrRef = 524,
  MeasurementExpression = 525,
  UnitExpression = 526,
  _UnitExpression = 526,
  UnitBinaryExpression = 527,
  UnitExponentExpression = 528,
  UnitPrimaryExpression = 529,
  _UnitPrimaryExpression = 529,
  PrimaryExpression = 530,
  FunctionReferenceExpression = 531,
  FunctionReferenceMember = 532,
  FunctionReference = 533,
  FeatureChainMember = 534,
  OwnedFeatureChain = 535,
  BaseExpression = 536,
  _BaseExpression = 536,
  BodyExpression = 537,
  ExpressionBodyMember = 538,
  ExpressionBody = 539,
  SequenceExpression = 540,
  FeatureReferenceExpression = 541,
  FeatureReferenceMember = 542,
  ElementReferenceMember = 543,
  InvocationExpression = 544,
  ConstructorExpression = 545,
  ConstructorResultMember = 546,
  ConstructorResult = 547,
  InstantiatedTypeMember = 548,
  FeatureChain = 549,
  _FeatureChain = 549,
  OwnedFeatureChaining = 550,
  ArgumentList = 551,
  _ArgumentList = 551,
  PositionalArgumentList = 552,
  _PositionalArgumentList = 552,
  ArgumentMember = 553,
  Argument = 554,
  NamedArgumentList = 555,
  _NamedArgumentList = 555,
  NamedArgumentMember = 556,
  NamedArgument = 557,
  ParameterRedefinition = 558,
  ArgumentValue = 559,
  NullExpression = 560,
  LiteralExpression = 561,
  _LiteralExpression = 561,
  LiteralBoolean = 562,
  BooleanValue = 563,
  LiteralString = 564,
  LiteralInteger = 565,
  LiteralReal = 566,
  RealValue = 567,
  Name = 568,
  GlobalQualification = 569,
  Qualification = 570,
  QualifiedName = 571,
  START = 572,
  _START = 572,
  MetaClassificationTestOperator = 815,
  CastOperator = 816,
  MetaCastOperator = 817,
  LiteralInfinity = 850,
  DECIMALVALUE = 854,
  DECIMAL_VALUE = 854,
  EXPVALUE = 855,
  EXP_VALUE = 855,
  ID = 856,
  UNRESTRICTEDNAME = 857,
  UNRESTRICTED_NAME = 857,
  STRINGVALUE = 858,
  STRING_VALUE = 858,
  REGULARCOMMENT = 859,
  REGULAR_COMMENT = 859,
  MLNOTE = 860,
  ML_NOTE = 860,
  SLNOTE = 861,
  SL_NOTE = 861,
  EOF = 1023,
}

export declare enum FieldId {
  DeclaredShortName = 1,
  declaredShortName = 1,
  DeclaredName = 2,
  declaredName = 2,
  Client = 3,
  client = 3,
  Supplier = 4,
  supplier = 4,
  AnnotatedElement = 5,
  annotatedElement = 5,
  OwnedRelatedElement = 6,
  ownedRelatedElement = 6,
  Locale = 7,
  locale = 7,
  Body = 8,
  body = 8,
  Language = 9,
  language = 9,
  OwnedRelationship = 10,
  ownedRelationship = 10,
  Type = 11,
  type = 11,
  IsStandard = 12,
  isStandard = 12,
  MemberShortName = 13,
  memberShortName = 13,
  MemberName = 14,
  memberName = 14,
  MemberElement = 15,
  memberElement = 15,
  IsImportAll = 16,
  isImportAll = 16,
  ImportedMembership = 17,
  importedMembership = 17,
  IsRecursive = 18,
  isRecursive = 18,
  ImportedNamespace = 19,
  importedNamespace = 19,
  Superclassifier = 20,
  superclassifier = 20,
  IsOrdered = 21,
  isOrdered = 21,
  IsNonunique = 22,
  isNonunique = 22,
  SubsettedFeature = 23,
  subsettedFeature = 23,
  ReferencedFeature = 24,
  referencedFeature = 24,
  CrossedFeature = 25,
  crossedFeature = 25,
  RedefinedFeature = 26,
  redefinedFeature = 26,
  LowerBound = 27,
  lowerBound = 27,
  UpperBound = 28,
  upperBound = 28,
  IsEnd = 29,
  isEnd = 29,
  Direction = 30,
  direction = 30,
  IsDerived = 31,
  isDerived = 31,
  IsAbstract = 32,
  isAbstract = 32,
  IsVariation = 33,
  isVariation = 33,
  IsConstant = 34,
  isConstant = 34,
  IsRef = 35,
  isRef = 35,
  IsRedefine = 36,
  isRedefine = 36,
  IsSubsetting = 37,
  isSubsetting = 37,
  IsInitial = 38,
  isInitial = 38,
  IsDefault = 39,
  isDefault = 39,
  IsSufficient = 40,
  isSufficient = 40,
  ConjugatedPortDefinition = 41,
  conjugatedPortDefinition = 41,
  Guard = 42,
  guard = 42,
  Condition = 43,
  condition = 43,
  ThenBody = 44,
  thenBody = 44,
  ElseBody = 45,
  elseBody = 45,
  UntilCondition = 46,
  untilCondition = 46,
  Variable = 47,
  variable = 47,
  Range = 48,
  range = 48,
  TimeInstant = 49,
  timeInstant = 49,
  TimeDelay = 50,
  timeDelay = 50,
  ChangeCondition = 51,
  changeCondition = 51,
  SentItem = 52,
  sentItem = 52,
  Receiver = 53,
  receiver = 53,
  TargetFeature = 54,
  targetFeature = 54,
  AssignedValue = 55,
  assignedValue = 55,
  TerminatedOccurrence = 56,
  terminatedOccurrence = 56,
  IsNegated = 57,
  isNegated = 57,
  ConstraintKind = 58,
  constraintKind = 58,
  SatisfyingFeature = 59,
  satisfyingFeature = 59,
  IsParallel = 60,
  isParallel = 60,
  EntryTarget = 61,
  entryTarget = 61,
  Trigger = 62,
  trigger = 62,
  Effect = 63,
  effect = 63,
  Source = 64,
  source = 64,
  Operator = 65,
  operator = 65,
  Operand = 66,
  operand = 66,
  ThenOperand = 67,
  thenOperand = 67,
  ElseOperand = 68,
  elseOperand = 68,
  TypeReference = 69,
  typeReference = 69,
  TypeResult = 70,
  typeResult = 70,
  Base = 71,
  base = 71,
  Exponent = 72,
  exponent = 72,
  FeatureChain = 73,
  featureChain = 73,
  IndexOperand = 74,
  indexOperand = 74,
  FilterOperand = 75,
  filterOperand = 75,
  InvocationType = 76,
  invocationType = 76,
  FunctionRef = 77,
  functionRef = 77,
  Collect = 78,
  collect = 78,
  Select = 79,
  select = 79,
  Value = 80,
  value = 80,
  Unit = 81,
  unit = 81,
  Left = 82,
  left = 82,
  Right = 83,
  right = 83,
  Result = 84,
  result = 84,
  Chaining = 85,
  chaining = 85,
  ChainingFeature = 86,
  chainingFeature = 86,
  Argument = 87,
  argument = 87,
  NamedArgument = 88,
  namedArgument = 88,
  ParameterRedefinition = 89,
  parameterRedefinition = 89,
  Name = 90,
  name = 90,
}

/** Strips quotes from parser token strings (e.g. '"der"' -> 'der', '":' -> ':') */
export declare function normalizeToken(token: string | null | undefined): string;

/** Returns the normalized type of a CST node (stripped of quotes). */
export declare function cstKind(node: SyntaxNode | null | undefined): string;
export interface RootNamespaceNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RootNamespace;
}
export declare function isRootNamespace(node: SyntaxNode | null | undefined): node is RootNamespaceNode;
export interface VisibilityIndicatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.VisibilityIndicator;
}
export declare function isVisibilityIndicator(node: SyntaxNode | null | undefined): node is VisibilityIndicatorNode;
export interface DependencyNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Dependency;
}
export declare function isDependency(node: SyntaxNode | null | undefined): node is DependencyNode;
export interface AnnotationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Annotation;
}
export declare function isAnnotation(node: SyntaxNode | null | undefined): node is AnnotationNode;
export interface OwnedAnnotationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedAnnotation;
}
export declare function isOwnedAnnotation(node: SyntaxNode | null | undefined): node is OwnedAnnotationNode;
export interface AnnotatingMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AnnotatingMember;
}
export declare function isAnnotatingMember(node: SyntaxNode | null | undefined): node is AnnotatingMemberNode;
export interface CommentNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Comment;
}
export declare function isComment(node: SyntaxNode | null | undefined): node is CommentNode;
export interface DocumentationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Documentation;
}
export declare function isDocumentation(node: SyntaxNode | null | undefined): node is DocumentationNode;
export interface TextualRepresentationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TextualRepresentation;
}
export declare function isTextualRepresentation(node: SyntaxNode | null | undefined): node is TextualRepresentationNode;
export interface PrefixMetadataAnnotationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PrefixMetadataAnnotation;
}
export declare function isPrefixMetadataAnnotation(node: SyntaxNode | null | undefined): node is PrefixMetadataAnnotationNode;
export interface PrefixMetadataMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PrefixMetadataMember;
}
export declare function isPrefixMetadataMember(node: SyntaxNode | null | undefined): node is PrefixMetadataMemberNode;
export interface PrefixMetadataUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PrefixMetadataUsage;
}
export declare function isPrefixMetadataUsage(node: SyntaxNode | null | undefined): node is PrefixMetadataUsageNode;
export interface MetadataUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MetadataUsage;
}
export declare function isMetadataUsage(node: SyntaxNode | null | undefined): node is MetadataUsageNode;
export interface MetadataTypingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MetadataTyping;
}
export declare function isMetadataTyping(node: SyntaxNode | null | undefined): node is MetadataTypingNode;
export interface MetadataBodyUsageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MetadataBodyUsageMember;
}
export declare function isMetadataBodyUsageMember(node: SyntaxNode | null | undefined): node is MetadataBodyUsageMemberNode;
export interface MetadataBodyUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MetadataBodyUsage;
}
export declare function isMetadataBodyUsage(node: SyntaxNode | null | undefined): node is MetadataBodyUsageNode;
export interface MetadataDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MetadataDefinition;
}
export declare function isMetadataDefinition(node: SyntaxNode | null | undefined): node is MetadataDefinitionNode;
export interface PackageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Package;
}
export declare function isPackage(node: SyntaxNode | null | undefined): node is PackageNode;
export interface LibraryPackageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LibraryPackage;
}
export declare function isLibraryPackage(node: SyntaxNode | null | undefined): node is LibraryPackageNode;
export interface PackageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PackageMember;
}
export declare function isPackageMember(node: SyntaxNode | null | undefined): node is PackageMemberNode;
export interface ElementFilterMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ElementFilterMember;
}
export declare function isElementFilterMember(node: SyntaxNode | null | undefined): node is ElementFilterMemberNode;
export interface AliasMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AliasMember;
}
export declare function isAliasMember(node: SyntaxNode | null | undefined): node is AliasMemberNode;
export interface ImportNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Import;
}
export declare function isImport(node: SyntaxNode | null | undefined): node is ImportNode;
export interface MembershipImportNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MembershipImport;
}
export declare function isMembershipImport(node: SyntaxNode | null | undefined): node is MembershipImportNode;
export interface NamespaceImportNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NamespaceImport;
}
export declare function isNamespaceImport(node: SyntaxNode | null | undefined): node is NamespaceImportNode;
export interface FilterPackageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FilterPackage;
}
export declare function isFilterPackage(node: SyntaxNode | null | undefined): node is FilterPackageNode;
export interface FilterPackageImportNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FilterPackageImport;
}
export declare function isFilterPackageImport(node: SyntaxNode | null | undefined): node is FilterPackageImportNode;
export interface FilterPackageMembershipImportNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FilterPackageMembershipImport;
}
export declare function isFilterPackageMembershipImport(node: SyntaxNode | null | undefined): node is FilterPackageMembershipImportNode;
export interface FilterPackageNamespaceImportNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FilterPackageNamespaceImport;
}
export declare function isFilterPackageNamespaceImport(node: SyntaxNode | null | undefined): node is FilterPackageNamespaceImportNode;
export interface FilterPackageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FilterPackageMember;
}
export declare function isFilterPackageMember(node: SyntaxNode | null | undefined): node is FilterPackageMemberNode;
export interface OwnedSubclassificationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedSubclassification;
}
export declare function isOwnedSubclassification(node: SyntaxNode | null | undefined): node is OwnedSubclassificationNode;
export interface FeatureTypingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FeatureTyping;
}
export declare function isFeatureTyping(node: SyntaxNode | null | undefined): node is FeatureTypingNode;
export interface OwnedFeatureTypingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedFeatureTyping;
}
export declare function isOwnedFeatureTyping(node: SyntaxNode | null | undefined): node is OwnedFeatureTypingNode;
export interface OwnedSubsettingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedSubsetting;
}
export declare function isOwnedSubsetting(node: SyntaxNode | null | undefined): node is OwnedSubsettingNode;
export interface OwnedReferenceSubsettingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedReferenceSubsetting;
}
export declare function isOwnedReferenceSubsetting(node: SyntaxNode | null | undefined): node is OwnedReferenceSubsettingNode;
export interface OwnedCrossSubsettingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedCrossSubsetting;
}
export declare function isOwnedCrossSubsetting(node: SyntaxNode | null | undefined): node is OwnedCrossSubsettingNode;
export interface OwnedRedefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedRedefinition;
}
export declare function isOwnedRedefinition(node: SyntaxNode | null | undefined): node is OwnedRedefinitionNode;
export interface OwnedMultiplicityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedMultiplicity;
}
export declare function isOwnedMultiplicity(node: SyntaxNode | null | undefined): node is OwnedMultiplicityNode;
export interface MultiplicityRangeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MultiplicityRange;
}
export declare function isMultiplicityRange(node: SyntaxNode | null | undefined): node is MultiplicityRangeNode;
export interface MultiplicityExpressionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MultiplicityExpressionMember;
}
export declare function isMultiplicityExpressionMember(node: SyntaxNode | null | undefined): node is MultiplicityExpressionMemberNode;
export interface DefinitionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DefinitionMember;
}
export declare function isDefinitionMember(node: SyntaxNode | null | undefined): node is DefinitionMemberNode;
export interface VariantUsageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.VariantUsageMember;
}
export declare function isVariantUsageMember(node: SyntaxNode | null | undefined): node is VariantUsageMemberNode;
export interface NonOccurrenceUsageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NonOccurrenceUsageMember;
}
export declare function isNonOccurrenceUsageMember(node: SyntaxNode | null | undefined): node is NonOccurrenceUsageMemberNode;
export interface OccurrenceUsageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OccurrenceUsageMember;
}
export declare function isOccurrenceUsageMember(node: SyntaxNode | null | undefined): node is OccurrenceUsageMemberNode;
export interface FeatureValueNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FeatureValue;
}
export declare function isFeatureValue(node: SyntaxNode | null | undefined): node is FeatureValueNode;
export interface DefaultReferenceUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DefaultReferenceUsage;
}
export declare function isDefaultReferenceUsage(node: SyntaxNode | null | undefined): node is DefaultReferenceUsageNode;
export interface ReferenceUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ReferenceUsage;
}
export declare function isReferenceUsage(node: SyntaxNode | null | undefined): node is ReferenceUsageNode;
export interface AttributeDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AttributeDefinition;
}
export declare function isAttributeDefinition(node: SyntaxNode | null | undefined): node is AttributeDefinitionNode;
export interface AttributeUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AttributeUsage;
}
export declare function isAttributeUsage(node: SyntaxNode | null | undefined): node is AttributeUsageNode;
export interface EnumerationDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EnumerationDefinition;
}
export declare function isEnumerationDefinition(node: SyntaxNode | null | undefined): node is EnumerationDefinitionNode;
export interface EnumerationUsageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EnumerationUsageMember;
}
export declare function isEnumerationUsageMember(node: SyntaxNode | null | undefined): node is EnumerationUsageMemberNode;
export interface EnumeratedValueNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EnumeratedValue;
}
export declare function isEnumeratedValue(node: SyntaxNode | null | undefined): node is EnumeratedValueNode;
export interface EnumerationUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EnumerationUsage;
}
export declare function isEnumerationUsage(node: SyntaxNode | null | undefined): node is EnumerationUsageNode;
export interface OccurrenceDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OccurrenceDefinition;
}
export declare function isOccurrenceDefinition(node: SyntaxNode | null | undefined): node is OccurrenceDefinitionNode;
export interface IndividualDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IndividualDefinition;
}
export declare function isIndividualDefinition(node: SyntaxNode | null | undefined): node is IndividualDefinitionNode;
export interface UserDefinedDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UserDefinedDefinition;
}
export declare function isUserDefinedDefinition(node: SyntaxNode | null | undefined): node is UserDefinedDefinitionNode;
export interface OccurrenceUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OccurrenceUsage;
}
export declare function isOccurrenceUsage(node: SyntaxNode | null | undefined): node is OccurrenceUsageNode;
export interface EventOccurrenceUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EventOccurrenceUsage;
}
export declare function isEventOccurrenceUsage(node: SyntaxNode | null | undefined): node is EventOccurrenceUsageNode;
export interface KermlClassifierDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlClassifierDefinition;
}
export declare function isKermlClassifierDefinition(node: SyntaxNode | null | undefined): node is KermlClassifierDefinitionNode;
export interface KermlTypeDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlTypeDefinition;
}
export declare function isKermlTypeDefinition(node: SyntaxNode | null | undefined): node is KermlTypeDefinitionNode;
export interface KermlDataTypeDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlDataTypeDefinition;
}
export declare function isKermlDataTypeDefinition(node: SyntaxNode | null | undefined): node is KermlDataTypeDefinitionNode;
export interface KermlClassDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlClassDefinition;
}
export declare function isKermlClassDefinition(node: SyntaxNode | null | undefined): node is KermlClassDefinitionNode;
export interface KermlStructureDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlStructureDefinition;
}
export declare function isKermlStructureDefinition(node: SyntaxNode | null | undefined): node is KermlStructureDefinitionNode;
export interface KermlAssociationDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlAssociationDefinition;
}
export declare function isKermlAssociationDefinition(node: SyntaxNode | null | undefined): node is KermlAssociationDefinitionNode;
export interface KermlInteractionDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlInteractionDefinition;
}
export declare function isKermlInteractionDefinition(node: SyntaxNode | null | undefined): node is KermlInteractionDefinitionNode;
export interface KermlBehaviorDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlBehaviorDefinition;
}
export declare function isKermlBehaviorDefinition(node: SyntaxNode | null | undefined): node is KermlBehaviorDefinitionNode;
export interface KermlFunctionDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlFunctionDefinition;
}
export declare function isKermlFunctionDefinition(node: SyntaxNode | null | undefined): node is KermlFunctionDefinitionNode;
export interface KermlPredicateDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlPredicateDefinition;
}
export declare function isKermlPredicateDefinition(node: SyntaxNode | null | undefined): node is KermlPredicateDefinitionNode;
export interface KermlMetaclassDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlMetaclassDefinition;
}
export declare function isKermlMetaclassDefinition(node: SyntaxNode | null | undefined): node is KermlMetaclassDefinitionNode;
export interface KermlMultiplicityDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlMultiplicityDefinition;
}
export declare function isKermlMultiplicityDefinition(node: SyntaxNode | null | undefined): node is KermlMultiplicityDefinitionNode;
export interface KermlFeatureUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlFeatureUsage;
}
export declare function isKermlFeatureUsage(node: SyntaxNode | null | undefined): node is KermlFeatureUsageNode;
export interface KermlConnectorUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlConnectorUsage;
}
export declare function isKermlConnectorUsage(node: SyntaxNode | null | undefined): node is KermlConnectorUsageNode;
export interface KermlDisjoiningNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlDisjoining;
}
export declare function isKermlDisjoining(node: SyntaxNode | null | undefined): node is KermlDisjoiningNode;
export interface KermlSpecializationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlSpecialization;
}
export declare function isKermlSpecialization(node: SyntaxNode | null | undefined): node is KermlSpecializationNode;
export interface KermlConjugationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlConjugation;
}
export declare function isKermlConjugation(node: SyntaxNode | null | undefined): node is KermlConjugationNode;
export interface KermlFeatureInvertingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlFeatureInverting;
}
export declare function isKermlFeatureInverting(node: SyntaxNode | null | undefined): node is KermlFeatureInvertingNode;
export interface KermlTypeFeaturingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlTypeFeaturing;
}
export declare function isKermlTypeFeaturing(node: SyntaxNode | null | undefined): node is KermlTypeFeaturingNode;
export interface KermlStepUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlStepUsage;
}
export declare function isKermlStepUsage(node: SyntaxNode | null | undefined): node is KermlStepUsageNode;
export interface KermlExprUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.KermlExprUsage;
}
export declare function isKermlExprUsage(node: SyntaxNode | null | undefined): node is KermlExprUsageNode;
export interface ItemDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ItemDefinition;
}
export declare function isItemDefinition(node: SyntaxNode | null | undefined): node is ItemDefinitionNode;
export interface ItemUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ItemUsage;
}
export declare function isItemUsage(node: SyntaxNode | null | undefined): node is ItemUsageNode;
export interface PartDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PartDefinition;
}
export declare function isPartDefinition(node: SyntaxNode | null | undefined): node is PartDefinitionNode;
export interface PartUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PartUsage;
}
export declare function isPartUsage(node: SyntaxNode | null | undefined): node is PartUsageNode;
export interface PortDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PortDefinition;
}
export declare function isPortDefinition(node: SyntaxNode | null | undefined): node is PortDefinitionNode;
export interface PortUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PortUsage;
}
export declare function isPortUsage(node: SyntaxNode | null | undefined): node is PortUsageNode;
export interface ConjugatedPortTypingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConjugatedPortTyping;
}
export declare function isConjugatedPortTyping(node: SyntaxNode | null | undefined): node is ConjugatedPortTypingNode;
export interface ConnectorEndMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConnectorEndMember;
}
export declare function isConnectorEndMember(node: SyntaxNode | null | undefined): node is ConnectorEndMemberNode;
export interface ConnectorEndNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConnectorEnd;
}
export declare function isConnectorEnd(node: SyntaxNode | null | undefined): node is ConnectorEndNode;
export interface ConnectionDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConnectionDefinition;
}
export declare function isConnectionDefinition(node: SyntaxNode | null | undefined): node is ConnectionDefinitionNode;
export interface ConnectionUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConnectionUsage;
}
export declare function isConnectionUsage(node: SyntaxNode | null | undefined): node is ConnectionUsageNode;
export interface BindingConnectorAsUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BindingConnectorAsUsage;
}
export declare function isBindingConnectorAsUsage(node: SyntaxNode | null | undefined): node is BindingConnectorAsUsageNode;
export interface SuccessionAsUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SuccessionAsUsage;
}
export declare function isSuccessionAsUsage(node: SyntaxNode | null | undefined): node is SuccessionAsUsageNode;
export interface InterfaceDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InterfaceDefinition;
}
export declare function isInterfaceDefinition(node: SyntaxNode | null | undefined): node is InterfaceDefinitionNode;
export interface InterfaceUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InterfaceUsage;
}
export declare function isInterfaceUsage(node: SyntaxNode | null | undefined): node is InterfaceUsageNode;
export interface AllocationDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AllocationDefinition;
}
export declare function isAllocationDefinition(node: SyntaxNode | null | undefined): node is AllocationDefinitionNode;
export interface AllocationUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AllocationUsage;
}
export declare function isAllocationUsage(node: SyntaxNode | null | undefined): node is AllocationUsageNode;
export interface FlowDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FlowDefinition;
}
export declare function isFlowDefinition(node: SyntaxNode | null | undefined): node is FlowDefinitionNode;
export interface FlowUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FlowUsage;
}
export declare function isFlowUsage(node: SyntaxNode | null | undefined): node is FlowUsageNode;
export interface SuccessionFlowUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SuccessionFlowUsage;
}
export declare function isSuccessionFlowUsage(node: SyntaxNode | null | undefined): node is SuccessionFlowUsageNode;
export interface PayloadFeatureMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PayloadFeatureMember;
}
export declare function isPayloadFeatureMember(node: SyntaxNode | null | undefined): node is PayloadFeatureMemberNode;
export interface PayloadFeatureNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PayloadFeature;
}
export declare function isPayloadFeature(node: SyntaxNode | null | undefined): node is PayloadFeatureNode;
export interface FlowEndMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FlowEndMember;
}
export declare function isFlowEndMember(node: SyntaxNode | null | undefined): node is FlowEndMemberNode;
export interface FlowEndNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FlowEnd;
}
export declare function isFlowEnd(node: SyntaxNode | null | undefined): node is FlowEndNode;
export interface FlowFeatureMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FlowFeatureMember;
}
export declare function isFlowFeatureMember(node: SyntaxNode | null | undefined): node is FlowFeatureMemberNode;
export interface FlowFeatureNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FlowFeature;
}
export declare function isFlowFeature(node: SyntaxNode | null | undefined): node is FlowFeatureNode;
export interface ActionDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ActionDefinition;
}
export declare function isActionDefinition(node: SyntaxNode | null | undefined): node is ActionDefinitionNode;
export interface TargetSuccessionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TargetSuccessionMember;
}
export declare function isTargetSuccessionMember(node: SyntaxNode | null | undefined): node is TargetSuccessionMemberNode;
export interface EmptySuccessionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EmptySuccessionMember;
}
export declare function isEmptySuccessionMember(node: SyntaxNode | null | undefined): node is EmptySuccessionMemberNode;
export interface MultiplicitySourceEndNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MultiplicitySourceEnd;
}
export declare function isMultiplicitySourceEnd(node: SyntaxNode | null | undefined): node is MultiplicitySourceEndNode;
export interface ActionNodeMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ActionNodeMember;
}
export declare function isActionNodeMember(node: SyntaxNode | null | undefined): node is ActionNodeMemberNode;
export interface IfNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IfNode;
}
export declare function isIfNode(node: SyntaxNode | null | undefined): node is IfNodeNode;
export interface ActionBodyParameterNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ActionBodyParameter;
}
export declare function isActionBodyParameter(node: SyntaxNode | null | undefined): node is ActionBodyParameterNode;
export interface WhileLoopNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.WhileLoopNode;
}
export declare function isWhileLoopNode(node: SyntaxNode | null | undefined): node is WhileLoopNodeNode;
export interface ForLoopNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ForLoopNode;
}
export declare function isForLoopNode(node: SyntaxNode | null | undefined): node is ForLoopNodeNode;
export interface ForVariableDeclarationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ForVariableDeclaration;
}
export declare function isForVariableDeclaration(node: SyntaxNode | null | undefined): node is ForVariableDeclarationNode;
export interface ControlNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ControlNode;
}
export declare function isControlNode(node: SyntaxNode | null | undefined): node is ControlNodeNode;
export interface MergeNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MergeNode;
}
export declare function isMergeNode(node: SyntaxNode | null | undefined): node is MergeNodeNode;
export interface DecisionNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DecisionNode;
}
export declare function isDecisionNode(node: SyntaxNode | null | undefined): node is DecisionNodeNode;
export interface JoinNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.JoinNode;
}
export declare function isJoinNode(node: SyntaxNode | null | undefined): node is JoinNodeNode;
export interface ForkNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ForkNode;
}
export declare function isForkNode(node: SyntaxNode | null | undefined): node is ForkNodeNode;
export interface ActionUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ActionUsage;
}
export declare function isActionUsage(node: SyntaxNode | null | undefined): node is ActionUsageNode;
export interface AcceptActionNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AcceptActionNode;
}
export declare function isAcceptActionNode(node: SyntaxNode | null | undefined): node is AcceptActionNodeNode;
export interface SendActionNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SendActionNode;
}
export declare function isSendActionNode(node: SyntaxNode | null | undefined): node is SendActionNodeNode;
export interface AssignActionNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AssignActionNode;
}
export declare function isAssignActionNode(node: SyntaxNode | null | undefined): node is AssignActionNodeNode;
export interface TerminateActionNodeNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TerminateActionNode;
}
export declare function isTerminateActionNode(node: SyntaxNode | null | undefined): node is TerminateActionNodeNode;
export interface PerformActionUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PerformActionUsage;
}
export declare function isPerformActionUsage(node: SyntaxNode | null | undefined): node is PerformActionUsageNode;
export interface CalculationDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CalculationDefinition;
}
export declare function isCalculationDefinition(node: SyntaxNode | null | undefined): node is CalculationDefinitionNode;
export interface ParameterMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ParameterMember;
}
export declare function isParameterMember(node: SyntaxNode | null | undefined): node is ParameterMemberNode;
export interface ReturnParameterMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ReturnParameterMember;
}
export declare function isReturnParameterMember(node: SyntaxNode | null | undefined): node is ReturnParameterMemberNode;
export interface ResultExpressionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ResultExpressionMember;
}
export declare function isResultExpressionMember(node: SyntaxNode | null | undefined): node is ResultExpressionMemberNode;
export interface CalculationUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CalculationUsage;
}
export declare function isCalculationUsage(node: SyntaxNode | null | undefined): node is CalculationUsageNode;
export interface ConstraintDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConstraintDefinition;
}
export declare function isConstraintDefinition(node: SyntaxNode | null | undefined): node is ConstraintDefinitionNode;
export interface ConstraintUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConstraintUsage;
}
export declare function isConstraintUsage(node: SyntaxNode | null | undefined): node is ConstraintUsageNode;
export interface AssertConstraintUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AssertConstraintUsage;
}
export declare function isAssertConstraintUsage(node: SyntaxNode | null | undefined): node is AssertConstraintUsageNode;
export interface RequirementDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RequirementDefinition;
}
export declare function isRequirementDefinition(node: SyntaxNode | null | undefined): node is RequirementDefinitionNode;
export interface FramedConcernMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FramedConcernMember;
}
export declare function isFramedConcernMember(node: SyntaxNode | null | undefined): node is FramedConcernMemberNode;
export interface SubjectMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SubjectMember;
}
export declare function isSubjectMember(node: SyntaxNode | null | undefined): node is SubjectMemberNode;
export interface SubjectUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SubjectUsage;
}
export declare function isSubjectUsage(node: SyntaxNode | null | undefined): node is SubjectUsageNode;
export interface RequirementConstraintMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RequirementConstraintMember;
}
export declare function isRequirementConstraintMember(node: SyntaxNode | null | undefined): node is RequirementConstraintMemberNode;
export interface RequirementConstraintUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RequirementConstraintUsage;
}
export declare function isRequirementConstraintUsage(node: SyntaxNode | null | undefined): node is RequirementConstraintUsageNode;
export interface ActorMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ActorMember;
}
export declare function isActorMember(node: SyntaxNode | null | undefined): node is ActorMemberNode;
export interface ActorUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ActorUsage;
}
export declare function isActorUsage(node: SyntaxNode | null | undefined): node is ActorUsageNode;
export interface StakeholderMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.StakeholderMember;
}
export declare function isStakeholderMember(node: SyntaxNode | null | undefined): node is StakeholderMemberNode;
export interface StakeholderUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.StakeholderUsage;
}
export declare function isStakeholderUsage(node: SyntaxNode | null | undefined): node is StakeholderUsageNode;
export interface RequirementUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RequirementUsage;
}
export declare function isRequirementUsage(node: SyntaxNode | null | undefined): node is RequirementUsageNode;
export interface SatisfyRequirementUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SatisfyRequirementUsage;
}
export declare function isSatisfyRequirementUsage(node: SyntaxNode | null | undefined): node is SatisfyRequirementUsageNode;
export interface ConcernDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConcernDefinition;
}
export declare function isConcernDefinition(node: SyntaxNode | null | undefined): node is ConcernDefinitionNode;
export interface ConcernUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConcernUsage;
}
export declare function isConcernUsage(node: SyntaxNode | null | undefined): node is ConcernUsageNode;
export interface CaseDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CaseDefinition;
}
export declare function isCaseDefinition(node: SyntaxNode | null | undefined): node is CaseDefinitionNode;
export interface CaseUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CaseUsage;
}
export declare function isCaseUsage(node: SyntaxNode | null | undefined): node is CaseUsageNode;
export interface AnalysisCaseDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AnalysisCaseDefinition;
}
export declare function isAnalysisCaseDefinition(node: SyntaxNode | null | undefined): node is AnalysisCaseDefinitionNode;
export interface AnalysisCaseUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AnalysisCaseUsage;
}
export declare function isAnalysisCaseUsage(node: SyntaxNode | null | undefined): node is AnalysisCaseUsageNode;
export interface VerificationCaseDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.VerificationCaseDefinition;
}
export declare function isVerificationCaseDefinition(node: SyntaxNode | null | undefined): node is VerificationCaseDefinitionNode;
export interface VerificationCaseUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.VerificationCaseUsage;
}
export declare function isVerificationCaseUsage(node: SyntaxNode | null | undefined): node is VerificationCaseUsageNode;
export interface VerifyRequirementUsageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.VerifyRequirementUsageMember;
}
export declare function isVerifyRequirementUsageMember(node: SyntaxNode | null | undefined): node is VerifyRequirementUsageMemberNode;
export interface VerifyRequirementUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.VerifyRequirementUsage;
}
export declare function isVerifyRequirementUsage(node: SyntaxNode | null | undefined): node is VerifyRequirementUsageNode;
export interface ObjectiveMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectiveMember;
}
export declare function isObjectiveMember(node: SyntaxNode | null | undefined): node is ObjectiveMemberNode;
export interface ObjectiveRequirementUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ObjectiveRequirementUsage;
}
export declare function isObjectiveRequirementUsage(node: SyntaxNode | null | undefined): node is ObjectiveRequirementUsageNode;
export interface UseCaseDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UseCaseDefinition;
}
export declare function isUseCaseDefinition(node: SyntaxNode | null | undefined): node is UseCaseDefinitionNode;
export interface UseCaseUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UseCaseUsage;
}
export declare function isUseCaseUsage(node: SyntaxNode | null | undefined): node is UseCaseUsageNode;
export interface IncludeUseCaseUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.IncludeUseCaseUsage;
}
export declare function isIncludeUseCaseUsage(node: SyntaxNode | null | undefined): node is IncludeUseCaseUsageNode;
export interface StateDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.StateDefinition;
}
export declare function isStateDefinition(node: SyntaxNode | null | undefined): node is StateDefinitionNode;
export interface EntryActionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EntryActionMember;
}
export declare function isEntryActionMember(node: SyntaxNode | null | undefined): node is EntryActionMemberNode;
export interface DoActionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.DoActionMember;
}
export declare function isDoActionMember(node: SyntaxNode | null | undefined): node is DoActionMemberNode;
export interface ExitActionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExitActionMember;
}
export declare function isExitActionMember(node: SyntaxNode | null | undefined): node is ExitActionMemberNode;
export interface StateActionUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.StateActionUsage;
}
export declare function isStateActionUsage(node: SyntaxNode | null | undefined): node is StateActionUsageNode;
export interface StateUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.StateUsage;
}
export declare function isStateUsage(node: SyntaxNode | null | undefined): node is StateUsageNode;
export interface ExhibitStateUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExhibitStateUsage;
}
export declare function isExhibitStateUsage(node: SyntaxNode | null | undefined): node is ExhibitStateUsageNode;
export interface TransitionUsageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TransitionUsageMember;
}
export declare function isTransitionUsageMember(node: SyntaxNode | null | undefined): node is TransitionUsageMemberNode;
export interface TargetTransitionUsageMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TargetTransitionUsageMember;
}
export declare function isTargetTransitionUsageMember(node: SyntaxNode | null | undefined): node is TargetTransitionUsageMemberNode;
export interface TargetTransitionUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TargetTransitionUsage;
}
export declare function isTargetTransitionUsage(node: SyntaxNode | null | undefined): node is TargetTransitionUsageNode;
export interface TransitionUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TransitionUsage;
}
export declare function isTransitionUsage(node: SyntaxNode | null | undefined): node is TransitionUsageNode;
export interface ExposeMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExposeMember;
}
export declare function isExposeMember(node: SyntaxNode | null | undefined): node is ExposeMemberNode;
export interface ViewRenderingMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ViewRenderingMember;
}
export declare function isViewRenderingMember(node: SyntaxNode | null | undefined): node is ViewRenderingMemberNode;
export interface ViewDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ViewDefinition;
}
export declare function isViewDefinition(node: SyntaxNode | null | undefined): node is ViewDefinitionNode;
export interface ViewUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ViewUsage;
}
export declare function isViewUsage(node: SyntaxNode | null | undefined): node is ViewUsageNode;
export interface ViewpointDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ViewpointDefinition;
}
export declare function isViewpointDefinition(node: SyntaxNode | null | undefined): node is ViewpointDefinitionNode;
export interface ViewpointUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ViewpointUsage;
}
export declare function isViewpointUsage(node: SyntaxNode | null | undefined): node is ViewpointUsageNode;
export interface RenderingDefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RenderingDefinition;
}
export declare function isRenderingDefinition(node: SyntaxNode | null | undefined): node is RenderingDefinitionNode;
export interface RenderingUsageNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RenderingUsage;
}
export declare function isRenderingUsage(node: SyntaxNode | null | undefined): node is RenderingUsageNode;
export interface OwnedExpressionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedExpressionMember;
}
export declare function isOwnedExpressionMember(node: SyntaxNode | null | undefined): node is OwnedExpressionMemberNode;
export interface OwnedExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedExpression;
}
export declare function isOwnedExpression(node: SyntaxNode | null | undefined): node is OwnedExpressionNode;
export interface OwnedExpressionReferenceNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedExpressionReference;
}
export declare function isOwnedExpressionReference(node: SyntaxNode | null | undefined): node is OwnedExpressionReferenceNode;
export interface ConditionalExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConditionalExpression;
}
export declare function isConditionalExpression(node: SyntaxNode | null | undefined): node is ConditionalExpressionNode;
export interface NullCoalescingExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NullCoalescingExpression;
}
export declare function isNullCoalescingExpression(node: SyntaxNode | null | undefined): node is NullCoalescingExpressionNode;
export interface ImpliesExpressionReferenceNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ImpliesExpressionReference;
}
export declare function isImpliesExpressionReference(node: SyntaxNode | null | undefined): node is ImpliesExpressionReferenceNode;
export interface ImpliesExpressionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ImpliesExpressionMember;
}
export declare function isImpliesExpressionMember(node: SyntaxNode | null | undefined): node is ImpliesExpressionMemberNode;
export interface ImpliesExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ImpliesExpression;
}
export declare function isImpliesExpression(node: SyntaxNode | null | undefined): node is ImpliesExpressionNode;
export interface OrExpressionReferenceNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OrExpressionReference;
}
export declare function isOrExpressionReference(node: SyntaxNode | null | undefined): node is OrExpressionReferenceNode;
export interface OrExpressionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OrExpressionMember;
}
export declare function isOrExpressionMember(node: SyntaxNode | null | undefined): node is OrExpressionMemberNode;
export interface OrExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OrExpression;
}
export declare function isOrExpression(node: SyntaxNode | null | undefined): node is OrExpressionNode;
export interface XorExpressionReferenceNode extends SyntaxNode {
  readonly typeId: SyntaxKind.XorExpressionReference;
}
export declare function isXorExpressionReference(node: SyntaxNode | null | undefined): node is XorExpressionReferenceNode;
export interface XorExpressionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.XorExpressionMember;
}
export declare function isXorExpressionMember(node: SyntaxNode | null | undefined): node is XorExpressionMemberNode;
export interface XorExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.XorExpression;
}
export declare function isXorExpression(node: SyntaxNode | null | undefined): node is XorExpressionNode;
export interface AndExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AndExpression;
}
export declare function isAndExpression(node: SyntaxNode | null | undefined): node is AndExpressionNode;
export interface EqualityExpressionReferenceNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EqualityExpressionReference;
}
export declare function isEqualityExpressionReference(node: SyntaxNode | null | undefined): node is EqualityExpressionReferenceNode;
export interface EqualityExpressionMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EqualityExpressionMember;
}
export declare function isEqualityExpressionMember(node: SyntaxNode | null | undefined): node is EqualityExpressionMemberNode;
export interface EqualityExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EqualityExpression;
}
export declare function isEqualityExpression(node: SyntaxNode | null | undefined): node is EqualityExpressionNode;
export interface EqualityOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.EqualityOperator;
}
export declare function isEqualityOperator(node: SyntaxNode | null | undefined): node is EqualityOperatorNode;
export interface ClassificationExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ClassificationExpression;
}
export declare function isClassificationExpression(node: SyntaxNode | null | undefined): node is ClassificationExpressionNode;
export interface ClassificationTestOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ClassificationTestOperator;
}
export declare function isClassificationTestOperator(node: SyntaxNode | null | undefined): node is ClassificationTestOperatorNode;
export interface MetadataReferenceNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MetadataReference;
}
export declare function isMetadataReference(node: SyntaxNode | null | undefined): node is MetadataReferenceNode;
export interface TypeReferenceMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeReferenceMember;
}
export declare function isTypeReferenceMember(node: SyntaxNode | null | undefined): node is TypeReferenceMemberNode;
export interface TypeResultMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeResultMember;
}
export declare function isTypeResultMember(node: SyntaxNode | null | undefined): node is TypeResultMemberNode;
export interface TypeReferenceNode extends SyntaxNode {
  readonly typeId: SyntaxKind.TypeReference;
}
export declare function isTypeReference(node: SyntaxNode | null | undefined): node is TypeReferenceNode;
export interface ReferenceTypingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ReferenceTyping;
}
export declare function isReferenceTyping(node: SyntaxNode | null | undefined): node is ReferenceTypingNode;
export interface RelationalExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RelationalExpression;
}
export declare function isRelationalExpression(node: SyntaxNode | null | undefined): node is RelationalExpressionNode;
export interface RelationalOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RelationalOperator;
}
export declare function isRelationalOperator(node: SyntaxNode | null | undefined): node is RelationalOperatorNode;
export interface RangeExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RangeExpression;
}
export declare function isRangeExpression(node: SyntaxNode | null | undefined): node is RangeExpressionNode;
export interface AdditiveExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AdditiveExpression;
}
export declare function isAdditiveExpression(node: SyntaxNode | null | undefined): node is AdditiveExpressionNode;
export interface AdditiveOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.AdditiveOperator;
}
export declare function isAdditiveOperator(node: SyntaxNode | null | undefined): node is AdditiveOperatorNode;
export interface MultiplicativeExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MultiplicativeExpression;
}
export declare function isMultiplicativeExpression(node: SyntaxNode | null | undefined): node is MultiplicativeExpressionNode;
export interface MultiplicativeOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MultiplicativeOperator;
}
export declare function isMultiplicativeOperator(node: SyntaxNode | null | undefined): node is MultiplicativeOperatorNode;
export interface ExponentiationExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExponentiationExpression;
}
export declare function isExponentiationExpression(node: SyntaxNode | null | undefined): node is ExponentiationExpressionNode;
export interface ExponentiationOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExponentiationOperator;
}
export declare function isExponentiationOperator(node: SyntaxNode | null | undefined): node is ExponentiationOperatorNode;
export interface UnaryExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UnaryExpression;
}
export declare function isUnaryExpression(node: SyntaxNode | null | undefined): node is UnaryExpressionNode;
export interface UnaryOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UnaryOperator;
}
export declare function isUnaryOperator(node: SyntaxNode | null | undefined): node is UnaryOperatorNode;
export interface ExtentExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExtentExpression;
}
export declare function isExtentExpression(node: SyntaxNode | null | undefined): node is ExtentExpressionNode;
export interface MeasurementExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MeasurementExpression;
}
export declare function isMeasurementExpression(node: SyntaxNode | null | undefined): node is MeasurementExpressionNode;
export interface UnitBinaryExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UnitBinaryExpression;
}
export declare function isUnitBinaryExpression(node: SyntaxNode | null | undefined): node is UnitBinaryExpressionNode;
export interface UnitExponentExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.UnitExponentExpression;
}
export declare function isUnitExponentExpression(node: SyntaxNode | null | undefined): node is UnitExponentExpressionNode;
export interface PrimaryExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.PrimaryExpression;
}
export declare function isPrimaryExpression(node: SyntaxNode | null | undefined): node is PrimaryExpressionNode;
export interface FunctionReferenceExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FunctionReferenceExpression;
}
export declare function isFunctionReferenceExpression(node: SyntaxNode | null | undefined): node is FunctionReferenceExpressionNode;
export interface FunctionReferenceMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FunctionReferenceMember;
}
export declare function isFunctionReferenceMember(node: SyntaxNode | null | undefined): node is FunctionReferenceMemberNode;
export interface FunctionReferenceNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FunctionReference;
}
export declare function isFunctionReference(node: SyntaxNode | null | undefined): node is FunctionReferenceNode;
export interface FeatureChainMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FeatureChainMember;
}
export declare function isFeatureChainMember(node: SyntaxNode | null | undefined): node is FeatureChainMemberNode;
export interface OwnedFeatureChainNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedFeatureChain;
}
export declare function isOwnedFeatureChain(node: SyntaxNode | null | undefined): node is OwnedFeatureChainNode;
export interface BodyExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BodyExpression;
}
export declare function isBodyExpression(node: SyntaxNode | null | undefined): node is BodyExpressionNode;
export interface ExpressionBodyMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExpressionBodyMember;
}
export declare function isExpressionBodyMember(node: SyntaxNode | null | undefined): node is ExpressionBodyMemberNode;
export interface ExpressionBodyNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ExpressionBody;
}
export declare function isExpressionBody(node: SyntaxNode | null | undefined): node is ExpressionBodyNode;
export interface SequenceExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.SequenceExpression;
}
export declare function isSequenceExpression(node: SyntaxNode | null | undefined): node is SequenceExpressionNode;
export interface FeatureReferenceExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FeatureReferenceExpression;
}
export declare function isFeatureReferenceExpression(node: SyntaxNode | null | undefined): node is FeatureReferenceExpressionNode;
export interface FeatureReferenceMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.FeatureReferenceMember;
}
export declare function isFeatureReferenceMember(node: SyntaxNode | null | undefined): node is FeatureReferenceMemberNode;
export interface ElementReferenceMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ElementReferenceMember;
}
export declare function isElementReferenceMember(node: SyntaxNode | null | undefined): node is ElementReferenceMemberNode;
export interface InvocationExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InvocationExpression;
}
export declare function isInvocationExpression(node: SyntaxNode | null | undefined): node is InvocationExpressionNode;
export interface ConstructorExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConstructorExpression;
}
export declare function isConstructorExpression(node: SyntaxNode | null | undefined): node is ConstructorExpressionNode;
export interface ConstructorResultMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConstructorResultMember;
}
export declare function isConstructorResultMember(node: SyntaxNode | null | undefined): node is ConstructorResultMemberNode;
export interface ConstructorResultNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ConstructorResult;
}
export declare function isConstructorResult(node: SyntaxNode | null | undefined): node is ConstructorResultNode;
export interface InstantiatedTypeMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.InstantiatedTypeMember;
}
export declare function isInstantiatedTypeMember(node: SyntaxNode | null | undefined): node is InstantiatedTypeMemberNode;
export interface OwnedFeatureChainingNode extends SyntaxNode {
  readonly typeId: SyntaxKind.OwnedFeatureChaining;
}
export declare function isOwnedFeatureChaining(node: SyntaxNode | null | undefined): node is OwnedFeatureChainingNode;
export interface ArgumentMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ArgumentMember;
}
export declare function isArgumentMember(node: SyntaxNode | null | undefined): node is ArgumentMemberNode;
export interface ArgumentNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Argument;
}
export declare function isArgument(node: SyntaxNode | null | undefined): node is ArgumentNode;
export interface NamedArgumentMemberNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NamedArgumentMember;
}
export declare function isNamedArgumentMember(node: SyntaxNode | null | undefined): node is NamedArgumentMemberNode;
export interface NamedArgumentNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NamedArgument;
}
export declare function isNamedArgument(node: SyntaxNode | null | undefined): node is NamedArgumentNode;
export interface ParameterRedefinitionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ParameterRedefinition;
}
export declare function isParameterRedefinition(node: SyntaxNode | null | undefined): node is ParameterRedefinitionNode;
export interface ArgumentValueNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ArgumentValue;
}
export declare function isArgumentValue(node: SyntaxNode | null | undefined): node is ArgumentValueNode;
export interface NullExpressionNode extends SyntaxNode {
  readonly typeId: SyntaxKind.NullExpression;
}
export declare function isNullExpression(node: SyntaxNode | null | undefined): node is NullExpressionNode;
export interface LiteralBooleanNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LiteralBoolean;
}
export declare function isLiteralBoolean(node: SyntaxNode | null | undefined): node is LiteralBooleanNode;
export interface BooleanValueNode extends SyntaxNode {
  readonly typeId: SyntaxKind.BooleanValue;
}
export declare function isBooleanValue(node: SyntaxNode | null | undefined): node is BooleanValueNode;
export interface LiteralStringNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LiteralString;
}
export declare function isLiteralString(node: SyntaxNode | null | undefined): node is LiteralStringNode;
export interface LiteralIntegerNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LiteralInteger;
}
export declare function isLiteralInteger(node: SyntaxNode | null | undefined): node is LiteralIntegerNode;
export interface LiteralRealNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LiteralReal;
}
export declare function isLiteralReal(node: SyntaxNode | null | undefined): node is LiteralRealNode;
export interface RealValueNode extends SyntaxNode {
  readonly typeId: SyntaxKind.RealValue;
}
export declare function isRealValue(node: SyntaxNode | null | undefined): node is RealValueNode;
export interface NameNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Name;
}
export declare function isName(node: SyntaxNode | null | undefined): node is NameNode;
export interface GlobalQualificationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.GlobalQualification;
}
export declare function isGlobalQualification(node: SyntaxNode | null | undefined): node is GlobalQualificationNode;
export interface QualificationNode extends SyntaxNode {
  readonly typeId: SyntaxKind.Qualification;
}
export declare function isQualification(node: SyntaxNode | null | undefined): node is QualificationNode;
export interface QualifiedNameNode extends SyntaxNode {
  readonly typeId: SyntaxKind.QualifiedName;
}
export declare function isQualifiedName(node: SyntaxNode | null | undefined): node is QualifiedNameNode;
export interface MetaClassificationTestOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MetaClassificationTestOperator;
}
export declare function isMetaClassificationTestOperator(node: SyntaxNode | null | undefined): node is MetaClassificationTestOperatorNode;
export interface CastOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.CastOperator;
}
export declare function isCastOperator(node: SyntaxNode | null | undefined): node is CastOperatorNode;
export interface MetaCastOperatorNode extends SyntaxNode {
  readonly typeId: SyntaxKind.MetaCastOperator;
}
export declare function isMetaCastOperator(node: SyntaxNode | null | undefined): node is MetaCastOperatorNode;
export interface LiteralInfinityNode extends SyntaxNode {
  readonly typeId: SyntaxKind.LiteralInfinity;
}
export declare function isLiteralInfinity(node: SyntaxNode | null | undefined): node is LiteralInfinityNode;
export interface DECIMALVALUENode extends SyntaxNode {
  readonly typeId: SyntaxKind.DECIMALVALUE;
}
export declare function isDECIMALVALUE(node: SyntaxNode | null | undefined): node is DECIMALVALUENode;
export interface EXPVALUENode extends SyntaxNode {
  readonly typeId: SyntaxKind.EXPVALUE;
}
export declare function isEXPVALUE(node: SyntaxNode | null | undefined): node is EXPVALUENode;
export interface IDNode extends SyntaxNode {
  readonly typeId: SyntaxKind.ID;
}
export declare function isID(node: SyntaxNode | null | undefined): node is IDNode;
export interface UNRESTRICTEDNAMENode extends SyntaxNode {
  readonly typeId: SyntaxKind.UNRESTRICTEDNAME;
}
export declare function isUNRESTRICTEDNAME(node: SyntaxNode | null | undefined): node is UNRESTRICTEDNAMENode;
export interface STRINGVALUENode extends SyntaxNode {
  readonly typeId: SyntaxKind.STRINGVALUE;
}
export declare function isSTRINGVALUE(node: SyntaxNode | null | undefined): node is STRINGVALUENode;
export interface REGULARCOMMENTNode extends SyntaxNode {
  readonly typeId: SyntaxKind.REGULARCOMMENT;
}
export declare function isREGULARCOMMENT(node: SyntaxNode | null | undefined): node is REGULARCOMMENTNode;
export interface MLNOTENode extends SyntaxNode {
  readonly typeId: SyntaxKind.MLNOTE;
}
export declare function isMLNOTE(node: SyntaxNode | null | undefined): node is MLNOTENode;
export interface SLNOTENode extends SyntaxNode {
  readonly typeId: SyntaxKind.SLNOTE;
}
export declare function isSLNOTE(node: SyntaxNode | null | undefined): node is SLNOTENode;
export declare namespace Cst {
  export function kind(node: SyntaxNode | null | undefined): string;
  export function normalize(token: string | null | undefined): string;
  export const RootNamespace: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RootNamespaceNode;
  };
  export const VisibilityIndicator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is VisibilityIndicatorNode;
  };
  export const Dependency: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DependencyNode;
    client(node: SyntaxNode | null | undefined): SyntaxNode | null;
    clientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    supplier(node: SyntaxNode | null | undefined): SyntaxNode | null;
    supplierList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const Annotation: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AnnotationNode;
    annotatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    annotatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedAnnotation: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedAnnotationNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AnnotatingMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AnnotatingMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const Comment: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CommentNode;
    locale(node: SyntaxNode | null | undefined): SyntaxNode | null;
    localeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    body(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bodyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const Documentation: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DocumentationNode;
    body(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bodyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    locale(node: SyntaxNode | null | undefined): SyntaxNode | null;
    localeList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TextualRepresentation: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TextualRepresentationNode;
    language(node: SyntaxNode | null | undefined): SyntaxNode | null;
    languageList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    body(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bodyList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PrefixMetadataAnnotation: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PrefixMetadataAnnotationNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PrefixMetadataMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PrefixMetadataMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PrefixMetadataUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PrefixMetadataUsageNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MetadataUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MetadataUsageNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MetadataTyping: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MetadataTypingNode;
    typeField(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MetadataBodyUsageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MetadataBodyUsageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MetadataBodyUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MetadataBodyUsageNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MetadataDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MetadataDefinitionNode;
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const Package: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PackageNode;
    body(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bodyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const LibraryPackage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LibraryPackageNode;
    body(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bodyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isStandard(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isStandardList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PackageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PackageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ElementFilterMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ElementFilterMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AliasMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AliasMemberNode;
    memberElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    memberElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
    memberShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    memberShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    memberName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    memberNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const Import: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImportNode;
  };
  export const MembershipImport: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MembershipImportNode;
    isImportAll(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isImportAllList(node: SyntaxNode | null | undefined): SyntaxNode[];
    importedMembership(node: SyntaxNode | null | undefined): SyntaxNode | null;
    importedMembershipList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRecursive(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRecursiveList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NamespaceImport: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NamespaceImportNode;
    isImportAll(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isImportAllList(node: SyntaxNode | null | undefined): SyntaxNode[];
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
    importedNamespace(node: SyntaxNode | null | undefined): SyntaxNode | null;
    importedNamespaceList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRecursive(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRecursiveList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FilterPackage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FilterPackageNode;
  };
  export const FilterPackageImport: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FilterPackageImportNode;
  };
  export const FilterPackageMembershipImport: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FilterPackageMembershipImportNode;
    importedMembership(node: SyntaxNode | null | undefined): SyntaxNode | null;
    importedMembershipList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRecursive(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRecursiveList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FilterPackageNamespaceImport: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FilterPackageNamespaceImportNode;
    importedNamespace(node: SyntaxNode | null | undefined): SyntaxNode | null;
    importedNamespaceList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRecursive(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRecursiveList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FilterPackageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FilterPackageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedSubclassification: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedSubclassificationNode;
    superclassifier(node: SyntaxNode | null | undefined): SyntaxNode | null;
    superclassifierList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FeatureTyping: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FeatureTypingNode;
  };
  export const OwnedFeatureTyping: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedFeatureTypingNode;
    typeField(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedSubsetting: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedSubsettingNode;
    subsettedFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    subsettedFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedReferenceSubsetting: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedReferenceSubsettingNode;
    referencedFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    referencedFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedCrossSubsetting: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedCrossSubsettingNode;
    crossedFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    crossedFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedRedefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedRedefinitionNode;
    redefinedFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    redefinedFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedMultiplicity: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedMultiplicityNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MultiplicityRange: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MultiplicityRangeNode;
    lowerBound(node: SyntaxNode | null | undefined): SyntaxNode | null;
    lowerBoundList(node: SyntaxNode | null | undefined): SyntaxNode[];
    upperBound(node: SyntaxNode | null | undefined): SyntaxNode | null;
    upperBoundList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MultiplicityExpressionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MultiplicityExpressionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DefinitionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DefinitionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const VariantUsageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is VariantUsageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NonOccurrenceUsageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NonOccurrenceUsageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OccurrenceUsageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OccurrenceUsageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FeatureValue: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FeatureValueNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isInitial(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isInitialList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDefault(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDefaultList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DefaultReferenceUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DefaultReferenceUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ReferenceUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ReferenceUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AttributeDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AttributeDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AttributeUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AttributeUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EnumerationDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EnumerationDefinitionNode;
    body(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bodyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EnumerationUsageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EnumerationUsageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EnumeratedValue: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EnumeratedValueNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EnumerationUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EnumerationUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OccurrenceDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OccurrenceDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const IndividualDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IndividualDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const UserDefinedDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UserDefinedDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OccurrenceUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OccurrenceUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EventOccurrenceUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EventOccurrenceUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlClassifierDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlClassifierDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlTypeDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlTypeDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlDataTypeDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlDataTypeDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlClassDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlClassDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlStructureDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlStructureDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlAssociationDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlAssociationDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlInteractionDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlInteractionDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlBehaviorDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlBehaviorDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlFunctionDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlFunctionDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlPredicateDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlPredicateDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlMetaclassDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlMetaclassDefinitionNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlMultiplicityDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlMultiplicityDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlFeatureUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlFeatureUsageNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlConnectorUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlConnectorUsageNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlDisjoining: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlDisjoiningNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlSpecialization: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlSpecializationNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlConjugation: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlConjugationNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlFeatureInverting: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlFeatureInvertingNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlTypeFeaturing: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlTypeFeaturingNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlStepUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlStepUsageNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const KermlExprUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is KermlExprUsageNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ItemDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ItemDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ItemUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ItemUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PartDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PartDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PartUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PartUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PortDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PortDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PortUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PortUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConjugatedPortTyping: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConjugatedPortTypingNode;
    conjugatedPortDefinition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    conjugatedPortDefinitionList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConnectorEndMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConnectorEndMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConnectorEnd: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConnectorEndNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConnectionDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConnectionDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConnectionUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConnectionUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const BindingConnectorAsUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BindingConnectorAsUsageNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SuccessionAsUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SuccessionAsUsageNode;
    isSufficient(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSufficientList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    guard(node: SyntaxNode | null | undefined): SyntaxNode | null;
    guardList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const InterfaceDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InterfaceDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const InterfaceUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InterfaceUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AllocationDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AllocationDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AllocationUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AllocationUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FlowDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FlowDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FlowUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FlowUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SuccessionFlowUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SuccessionFlowUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PayloadFeatureMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PayloadFeatureMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PayloadFeature: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PayloadFeatureNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FlowEndMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FlowEndMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FlowEnd: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FlowEndNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FlowFeatureMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FlowFeatureMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FlowFeature: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FlowFeatureNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ActionDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ActionDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TargetSuccessionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TargetSuccessionMemberNode;
    guard(node: SyntaxNode | null | undefined): SyntaxNode | null;
    guardList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EmptySuccessionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EmptySuccessionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MultiplicitySourceEnd: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MultiplicitySourceEndNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ActionNodeMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ActionNodeMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const IfNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IfNodeNode;
    condition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    conditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    thenBody(node: SyntaxNode | null | undefined): SyntaxNode | null;
    thenBodyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    elseBody(node: SyntaxNode | null | undefined): SyntaxNode | null;
    elseBodyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ActionBodyParameter: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ActionBodyParameterNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const WhileLoopNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is WhileLoopNodeNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    condition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    conditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    untilCondition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    untilConditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ForLoopNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ForLoopNodeNode;
    variable(node: SyntaxNode | null | undefined): SyntaxNode | null;
    variableList(node: SyntaxNode | null | undefined): SyntaxNode[];
    range(node: SyntaxNode | null | undefined): SyntaxNode | null;
    rangeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ForVariableDeclaration: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ForVariableDeclarationNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ControlNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ControlNodeNode;
  };
  export const MergeNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MergeNodeNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DecisionNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DecisionNodeNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const JoinNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is JoinNodeNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ForkNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ForkNodeNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ActionUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ActionUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AcceptActionNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AcceptActionNodeNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    timeInstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    timeInstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    timeDelay(node: SyntaxNode | null | undefined): SyntaxNode | null;
    timeDelayList(node: SyntaxNode | null | undefined): SyntaxNode[];
    changeCondition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    changeConditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SendActionNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SendActionNodeNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    sentItem(node: SyntaxNode | null | undefined): SyntaxNode | null;
    sentItemList(node: SyntaxNode | null | undefined): SyntaxNode[];
    receiver(node: SyntaxNode | null | undefined): SyntaxNode | null;
    receiverList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AssignActionNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AssignActionNodeNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    targetFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    targetFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
    assignedValue(node: SyntaxNode | null | undefined): SyntaxNode | null;
    assignedValueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TerminateActionNode: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TerminateActionNodeNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    terminatedOccurrence(node: SyntaxNode | null | undefined): SyntaxNode | null;
    terminatedOccurrenceList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PerformActionUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PerformActionUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const CalculationDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CalculationDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ParameterMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ParameterMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ReturnParameterMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ReturnParameterMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ResultExpressionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ResultExpressionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const CalculationUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CalculationUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConstraintDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConstraintDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConstraintUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConstraintUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AssertConstraintUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AssertConstraintUsageNode;
    isNegated(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNegatedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const RequirementDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RequirementDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FramedConcernMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FramedConcernMemberNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SubjectMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SubjectMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SubjectUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SubjectUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const RequirementConstraintMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RequirementConstraintMemberNode;
    constraintKind(node: SyntaxNode | null | undefined): SyntaxNode | null;
    constraintKindList(node: SyntaxNode | null | undefined): SyntaxNode[];
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const RequirementConstraintUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RequirementConstraintUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ActorMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ActorMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ActorUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ActorUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const StakeholderMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is StakeholderMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const StakeholderUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is StakeholderUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const RequirementUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RequirementUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const SatisfyRequirementUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SatisfyRequirementUsageNode;
    isNegated(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNegatedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    satisfyingFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    satisfyingFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConcernDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConcernDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConcernUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConcernUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const CaseDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CaseDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const CaseUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CaseUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AnalysisCaseDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AnalysisCaseDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AnalysisCaseUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AnalysisCaseUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const VerificationCaseDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is VerificationCaseDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const VerificationCaseUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is VerificationCaseUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const VerifyRequirementUsageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is VerifyRequirementUsageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const VerifyRequirementUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is VerifyRequirementUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectiveMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectiveMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ObjectiveRequirementUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ObjectiveRequirementUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const UseCaseDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UseCaseDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const UseCaseUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UseCaseUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const IncludeUseCaseUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IncludeUseCaseUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const StateDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is StateDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isParallel(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isParallelList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EntryActionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EntryActionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
    entryTarget(node: SyntaxNode | null | undefined): SyntaxNode | null;
    entryTargetList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const DoActionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DoActionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ExitActionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExitActionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const StateActionUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is StateActionUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const StateUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is StateUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isParallel(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isParallelList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ExhibitStateUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExhibitStateUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isParallel(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isParallelList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TransitionUsageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TransitionUsageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TargetTransitionUsageMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TargetTransitionUsageMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TargetTransitionUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TargetTransitionUsageNode;
    trigger(node: SyntaxNode | null | undefined): SyntaxNode | null;
    triggerList(node: SyntaxNode | null | undefined): SyntaxNode[];
    guard(node: SyntaxNode | null | undefined): SyntaxNode | null;
    guardList(node: SyntaxNode | null | undefined): SyntaxNode[];
    effect(node: SyntaxNode | null | undefined): SyntaxNode | null;
    effectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    timeInstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    timeInstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    timeDelay(node: SyntaxNode | null | undefined): SyntaxNode | null;
    timeDelayList(node: SyntaxNode | null | undefined): SyntaxNode[];
    changeCondition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    changeConditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    sentItem(node: SyntaxNode | null | undefined): SyntaxNode | null;
    sentItemList(node: SyntaxNode | null | undefined): SyntaxNode[];
    receiver(node: SyntaxNode | null | undefined): SyntaxNode | null;
    receiverList(node: SyntaxNode | null | undefined): SyntaxNode[];
    targetFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    targetFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
    assignedValue(node: SyntaxNode | null | undefined): SyntaxNode | null;
    assignedValueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TransitionUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TransitionUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    source(node: SyntaxNode | null | undefined): SyntaxNode | null;
    sourceList(node: SyntaxNode | null | undefined): SyntaxNode[];
    trigger(node: SyntaxNode | null | undefined): SyntaxNode | null;
    triggerList(node: SyntaxNode | null | undefined): SyntaxNode[];
    timeInstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    timeInstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    timeDelay(node: SyntaxNode | null | undefined): SyntaxNode | null;
    timeDelayList(node: SyntaxNode | null | undefined): SyntaxNode[];
    changeCondition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    changeConditionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    guard(node: SyntaxNode | null | undefined): SyntaxNode | null;
    guardList(node: SyntaxNode | null | undefined): SyntaxNode[];
    effect(node: SyntaxNode | null | undefined): SyntaxNode | null;
    effectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    sentItem(node: SyntaxNode | null | undefined): SyntaxNode | null;
    sentItemList(node: SyntaxNode | null | undefined): SyntaxNode[];
    receiver(node: SyntaxNode | null | undefined): SyntaxNode | null;
    receiverList(node: SyntaxNode | null | undefined): SyntaxNode[];
    targetFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    targetFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
    assignedValue(node: SyntaxNode | null | undefined): SyntaxNode | null;
    assignedValueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ExposeMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExposeMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
    importedNamespace(node: SyntaxNode | null | undefined): SyntaxNode | null;
    importedNamespaceList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRecursive(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRecursiveList(node: SyntaxNode | null | undefined): SyntaxNode[];
    importedMembership(node: SyntaxNode | null | undefined): SyntaxNode | null;
    importedMembershipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ViewRenderingMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ViewRenderingMemberNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ViewDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ViewDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ViewUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ViewUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ViewpointDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ViewpointDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ViewpointUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ViewpointUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const RenderingDefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RenderingDefinitionNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const RenderingUsage: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RenderingUsageNode;
    declaredShortName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredShortNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    declaredName(node: SyntaxNode | null | undefined): SyntaxNode | null;
    declaredNameList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isEnd(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isEndList(node: SyntaxNode | null | undefined): SyntaxNode[];
    direction(node: SyntaxNode | null | undefined): SyntaxNode | null;
    directionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isDerived(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isDerivedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isAbstract(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isAbstractList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isVariation(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isVariationList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isConstant(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isConstantList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isOrdered(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isOrderedList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isNonunique(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isNonuniqueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isRedefine(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isRedefineList(node: SyntaxNode | null | undefined): SyntaxNode[];
    isSubsetting(node: SyntaxNode | null | undefined): SyntaxNode | null;
    isSubsettingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedExpressionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedExpressionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedExpressionNode;
  };
  export const OwnedExpressionReference: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedExpressionReferenceNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConditionalExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConditionalExpressionNode;
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    thenOperand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    thenOperandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    elseOperand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    elseOperandList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NullCoalescingExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NullCoalescingExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ImpliesExpressionReference: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImpliesExpressionReferenceNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ImpliesExpressionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImpliesExpressionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ImpliesExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ImpliesExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OrExpressionReference: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OrExpressionReferenceNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OrExpressionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OrExpressionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OrExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OrExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const XorExpressionReference: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is XorExpressionReferenceNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const XorExpressionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is XorExpressionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const XorExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is XorExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AndExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AndExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EqualityExpressionReference: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EqualityExpressionReferenceNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EqualityExpressionMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EqualityExpressionMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EqualityExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EqualityExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const EqualityOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EqualityOperatorNode;
  };
  export const ClassificationExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ClassificationExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    typeReference(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeReferenceList(node: SyntaxNode | null | undefined): SyntaxNode[];
    typeResult(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeResultList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ClassificationTestOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ClassificationTestOperatorNode;
  };
  export const MetadataReference: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MetadataReferenceNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TypeReferenceMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeReferenceMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TypeResultMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeResultMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const TypeReference: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is TypeReferenceNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ReferenceTyping: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ReferenceTypingNode;
    typeField(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const RelationalExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RelationalExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const RelationalOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RelationalOperatorNode;
  };
  export const RangeExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RangeExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AdditiveExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AdditiveExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const AdditiveOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is AdditiveOperatorNode;
  };
  export const MultiplicativeExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MultiplicativeExpressionNode;
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MultiplicativeOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MultiplicativeOperatorNode;
  };
  export const ExponentiationExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExponentiationExpressionNode;
    base(node: SyntaxNode | null | undefined): SyntaxNode | null;
    baseList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    exponent(node: SyntaxNode | null | undefined): SyntaxNode | null;
    exponentList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ExponentiationOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExponentiationOperatorNode;
  };
  export const UnaryExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UnaryExpressionNode;
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const UnaryOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UnaryOperatorNode;
  };
  export const ExtentExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExtentExpressionNode;
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    typeResult(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeResultList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MeasurementExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MeasurementExpressionNode;
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
    unit(node: SyntaxNode | null | undefined): SyntaxNode | null;
    unitList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const UnitBinaryExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UnitBinaryExpressionNode;
    left(node: SyntaxNode | null | undefined): SyntaxNode | null;
    leftList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    right(node: SyntaxNode | null | undefined): SyntaxNode | null;
    rightList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const UnitExponentExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UnitExponentExpressionNode;
    base(node: SyntaxNode | null | undefined): SyntaxNode | null;
    baseList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    exponent(node: SyntaxNode | null | undefined): SyntaxNode | null;
    exponentList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const PrimaryExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is PrimaryExpressionNode;
    base(node: SyntaxNode | null | undefined): SyntaxNode | null;
    baseList(node: SyntaxNode | null | undefined): SyntaxNode[];
    featureChain(node: SyntaxNode | null | undefined): SyntaxNode | null;
    featureChainList(node: SyntaxNode | null | undefined): SyntaxNode[];
    indexOperand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    indexOperandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    filterOperand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    filterOperandList(node: SyntaxNode | null | undefined): SyntaxNode[];
    invocationType(node: SyntaxNode | null | undefined): SyntaxNode | null;
    invocationTypeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    collect(node: SyntaxNode | null | undefined): SyntaxNode | null;
    collectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    select(node: SyntaxNode | null | undefined): SyntaxNode | null;
    selectList(node: SyntaxNode | null | undefined): SyntaxNode[];
    body(node: SyntaxNode | null | undefined): SyntaxNode | null;
    bodyList(node: SyntaxNode | null | undefined): SyntaxNode[];
    functionRef(node: SyntaxNode | null | undefined): SyntaxNode | null;
    functionRefList(node: SyntaxNode | null | undefined): SyntaxNode[];
    argument(node: SyntaxNode | null | undefined): SyntaxNode | null;
    argumentList(node: SyntaxNode | null | undefined): SyntaxNode[];
    namedArgument(node: SyntaxNode | null | undefined): SyntaxNode | null;
    namedArgumentList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FunctionReferenceExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FunctionReferenceExpressionNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FunctionReferenceMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FunctionReferenceMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FunctionReference: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FunctionReferenceNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FeatureChainMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FeatureChainMemberNode;
    memberElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    memberElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedFeatureChain: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedFeatureChainNode;
    chaining(node: SyntaxNode | null | undefined): SyntaxNode | null;
    chainingList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const BodyExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BodyExpressionNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ExpressionBodyMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExpressionBodyMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ExpressionBody: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ExpressionBodyNode;
  };
  export const SequenceExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SequenceExpressionNode;
    operator(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operatorList(node: SyntaxNode | null | undefined): SyntaxNode[];
    operand(node: SyntaxNode | null | undefined): SyntaxNode | null;
    operandList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FeatureReferenceExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FeatureReferenceExpressionNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const FeatureReferenceMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is FeatureReferenceMemberNode;
    memberElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    memberElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ElementReferenceMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ElementReferenceMemberNode;
    memberElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    memberElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const InvocationExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InvocationExpressionNode;
    typeField(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    argument(node: SyntaxNode | null | undefined): SyntaxNode | null;
    argumentList(node: SyntaxNode | null | undefined): SyntaxNode[];
    namedArgument(node: SyntaxNode | null | undefined): SyntaxNode | null;
    namedArgumentList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConstructorExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConstructorExpressionNode;
    typeField(node: SyntaxNode | null | undefined): SyntaxNode | null;
    typeList(node: SyntaxNode | null | undefined): SyntaxNode[];
    result(node: SyntaxNode | null | undefined): SyntaxNode | null;
    resultList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConstructorResultMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConstructorResultMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ConstructorResult: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ConstructorResultNode;
    argument(node: SyntaxNode | null | undefined): SyntaxNode | null;
    argumentList(node: SyntaxNode | null | undefined): SyntaxNode[];
    namedArgument(node: SyntaxNode | null | undefined): SyntaxNode | null;
    namedArgumentList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const InstantiatedTypeMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is InstantiatedTypeMemberNode;
    memberElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    memberElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const OwnedFeatureChaining: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is OwnedFeatureChainingNode;
    chainingFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    chainingFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ArgumentMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ArgumentMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const Argument: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ArgumentNode;
    ownedRelationship(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelationshipList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NamedArgumentMember: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NamedArgumentMemberNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NamedArgument: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NamedArgumentNode;
    parameterRedefinition(node: SyntaxNode | null | undefined): SyntaxNode | null;
    parameterRedefinitionList(node: SyntaxNode | null | undefined): SyntaxNode[];
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ParameterRedefinition: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ParameterRedefinitionNode;
    redefinedFeature(node: SyntaxNode | null | undefined): SyntaxNode | null;
    redefinedFeatureList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const ArgumentValue: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is ArgumentValueNode;
    ownedRelatedElement(node: SyntaxNode | null | undefined): SyntaxNode | null;
    ownedRelatedElementList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const NullExpression: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NullExpressionNode;
  };
  export const LiteralBoolean: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LiteralBooleanNode;
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const BooleanValue: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is BooleanValueNode;
  };
  export const LiteralString: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LiteralStringNode;
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const LiteralInteger: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LiteralIntegerNode;
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const LiteralReal: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LiteralRealNode;
    value(node: SyntaxNode | null | undefined): SyntaxNode | null;
    valueList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const RealValue: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is RealValueNode;
  };
  export const Name: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is NameNode;
  };
  export const GlobalQualification: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is GlobalQualificationNode;
  };
  export const Qualification: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is QualificationNode;
  };
  export const QualifiedName: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is QualifiedNameNode;
    name(node: SyntaxNode | null | undefined): SyntaxNode | null;
    nameList(node: SyntaxNode | null | undefined): SyntaxNode[];
  };
  export const MetaClassificationTestOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MetaClassificationTestOperatorNode;
  };
  export const CastOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is CastOperatorNode;
  };
  export const MetaCastOperator: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MetaCastOperatorNode;
  };
  export const LiteralInfinity: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is LiteralInfinityNode;
  };
  export const DECIMALVALUE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is DECIMALVALUENode;
  };
  export const EXPVALUE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is EXPVALUENode;
  };
  export const ID: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is IDNode;
  };
  export const UNRESTRICTEDNAME: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is UNRESTRICTEDNAMENode;
  };
  export const STRINGVALUE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is STRINGVALUENode;
  };
  export const REGULARCOMMENT: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is REGULARCOMMENTNode;
  };
  export const MLNOTE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is MLNOTENode;
  };
  export const SLNOTE: {
    readonly typeId: number;
    readonly type: string;
    is(node: SyntaxNode | null | undefined): node is SLNOTENode;
  };
}
