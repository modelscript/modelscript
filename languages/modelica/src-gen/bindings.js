// SPDX-License-Identifier: AGPL-3.0-or-later
// @ts-nocheck
// Auto-generated TypeScript Wrapper for Modelica
export var InputEncoding;
(function (InputEncoding) {
  InputEncoding[(InputEncoding["UTF8"] = 0)] = "UTF8";
  InputEncoding[(InputEncoding["UTF16LE"] = 1)] = "UTF16LE";
  InputEncoding[(InputEncoding["UTF16BE"] = 2)] = "UTF16BE";
  InputEncoding[(InputEncoding["UTF32LE"] = 3)] = "UTF32LE";
  InputEncoding[(InputEncoding["UTF32BE"] = 4)] = "UTF32BE";
})(InputEncoding || (InputEncoding = {}));
const AST_FLAG_IS_LEAF_WORD0 = 8192 << 16;
function _readNodeByteLength(mem32, ptr) {
  const w1 = mem32[(ptr + 4) >>> 2];
  return (mem32[ptr >>> 2] & AST_FLAG_IS_LEAF_WORD0) !== 0 ? w1 & 0xfff : w1;
}
function _readNodePadding(mem32, ptr) {
  return (mem32[ptr >>> 2] & AST_FLAG_IS_LEAF_WORD0) !== 0
    ? (mem32[(ptr + 4) >>> 2] >>> 12) & 0xfff
    : mem32[(ptr + 8) >>> 2];
}
function _readNodeFirstChild(mem32, ptr) {
  return (mem32[ptr >>> 2] & AST_FLAG_IS_LEAF_WORD0) !== 0
    ? 0
    : mem32[(ptr + 12) >>> 2];
}
function _readNodeNextSibling(mem32, ptr) {
  return (mem32[ptr >>> 2] & AST_FLAG_IS_LEAF_WORD0) !== 0
    ? mem32[(ptr + 8) >>> 2]
    : mem32[(ptr + 16) >>> 2];
}
function _writeNodeNextSibling(mem32, ptr, next) {
  if ((mem32[ptr >>> 2] & AST_FLAG_IS_LEAF_WORD0) !== 0) {
    mem32[(ptr + 8) >>> 2] = next;
  } else {
    mem32[(ptr + 16) >>> 2] = next;
  }
}
function _readNodeMerkleLow(mem32, ptr) {
  return (
    ((mem32[ptr >>> 2] & AST_FLAG_IS_LEAF_WORD0) !== 0
      ? mem32[(ptr + 12) >>> 2]
      : mem32[(ptr + 24) >>> 2]) >>> 0
  );
}
function _readNodeMerkleHigh(mem32, ptr) {
  if ((mem32[ptr >>> 2] & AST_FLAG_IS_LEAF_WORD0) !== 0) {
    const low = mem32[(ptr + 12) >>> 2] >>> 0;
    return low === 0 ? 0 : (Math.imul(low, 0x85ebca6b) ^ (low >>> 16)) >>> 0;
  }
  return mem32[(ptr + 28) >>> 2] >>> 0;
}
const _regexTokenNameCache = new Map();
/**
 * Produces a human-readable category for a regex token (as spelled "/pattern/") by testing what
 * the pattern actually accepts, rather than pattern-text sniffing. Language-agnostic.
 */
function describeRegexToken(spelled) {
  const cached = _regexTokenNameCache.get(spelled);
  if (cached !== undefined) return cached;
  let result = "token";
  try {
    const re = new RegExp("^(?:" + spelled.slice(1, -1) + ")$");
    if (re.test('"a"')) result = "string";
    else if (re.test("x") || re.test("_")) result = "identifier";
    else if (re.test("1.5")) result = "number";
    else if (re.test("1")) result = "integer";
  } catch {
    // Pattern uses syntax JS cannot compile; fall back to the generic category.
  }
  _regexTokenNameCache.set(spelled, result);
  return result;
}
/**
 * Value-Type Tree Cursor for zero-allocation, re-entrant tree traversals.
 */
export class WasmTreeCursor {
  cursorPtr;
  runtime;
  constructor(runtime, rootNode) {
    this.runtime = runtime;
    const exports = runtime.exports || runtime.wasmExports || runtime;
    if (exports && exports.treeCursorAlloc) {
      this.cursorPtr = exports.treeCursorAlloc();
      exports.treeCursorReset(this.cursorPtr, rootNode);
      if (exports.treeCursorFree) {
        WasmTreeCursor._registry?.register(
          this,
          { exports, ptr: this.cursorPtr },
          this,
        );
      }
    } else {
      this.cursorPtr = 0;
    }
  }
  /** Releases the WASM-side cursor back to the pool. The cursor must not be used afterwards. */
  dispose() {
    if (!this.cursorPtr) return;
    const exports =
      this.runtime.exports || this.runtime.wasmExports || this.runtime;
    WasmTreeCursor._registry?.unregister(this);
    if (exports && exports.treeCursorFree)
      exports.treeCursorFree(this.cursorPtr);
    this.cursorPtr = 0;
  }
  /** Returns the cursor to the pool if it is garbage-collected without an explicit dispose(). */
  static _registry =
    typeof FinalizationRegistry !== "undefined"
      ? new FinalizationRegistry(({ exports, ptr }) => {
          try {
            exports.treeCursorFree(ptr);
          } catch {
            // Instance already torn down.
          }
        })
      : null;
  reset(rootNode) {
    const exports =
      this.runtime.exports || this.runtime.wasmExports || this.runtime;
    if (this.cursorPtr && exports && exports.treeCursorReset) {
      exports.treeCursorReset(this.cursorPtr, rootNode);
    }
  }
  currentNode() {
    const exports =
      this.runtime.exports || this.runtime.wasmExports || this.runtime;
    if (this.cursorPtr && exports && exports.treeCursorCurrentNode) {
      return exports.treeCursorCurrentNode(this.cursorPtr);
    }
    return 0;
  }
  currentOffset() {
    const exports =
      this.runtime.exports || this.runtime.wasmExports || this.runtime;
    if (this.cursorPtr && exports && exports.treeCursorCurrentOffset) {
      return exports.treeCursorCurrentOffset(this.cursorPtr);
    }
    return 0;
  }
  depth() {
    const exports =
      this.runtime.exports || this.runtime.wasmExports || this.runtime;
    if (this.cursorPtr && exports && exports.treeCursorDepth) {
      return exports.treeCursorDepth(this.cursorPtr);
    }
    return -1;
  }
  gotoFirstChild() {
    const exports =
      this.runtime.exports || this.runtime.wasmExports || this.runtime;
    if (this.cursorPtr && exports && exports.treeCursorGotoFirstChild) {
      return Boolean(exports.treeCursorGotoFirstChild(this.cursorPtr));
    }
    return false;
  }
  gotoNextSibling() {
    const exports =
      this.runtime.exports || this.runtime.wasmExports || this.runtime;
    if (this.cursorPtr && exports && exports.treeCursorGotoNextSibling) {
      return Boolean(exports.treeCursorGotoNextSibling(this.cursorPtr));
    }
    return false;
  }
  gotoParent() {
    const exports =
      this.runtime.exports || this.runtime.wasmExports || this.runtime;
    if (this.cursorPtr && exports && exports.treeCursorGotoParent) {
      return Boolean(exports.treeCursorGotoParent(this.cursorPtr));
    }
    return false;
  }
}
/**
 * A lightweight wrapper over a parsed AST node pointer.
 * Used internally by the Parser class to traverse the tree.
 */
export class ASTNode {
  runtime;
  ptr;
  constructor(runtime, ptr) {
    this.runtime = runtime;
    this.ptr = ptr;
  }
  /** Gets the underlying WASM pointer for this node. */
  getPtr() {
    return this.ptr;
  }
  /** Gets the semantic type ID of this node. */
  getTypeId() {
    return this.runtime.getNodeType
      ? this.runtime.getNodeType(this.ptr)
      : this.runtime.readU32(this.ptr) & 0xffff;
  }
  /** Gets the first child of this node in the AST. */
  getFirstChild() {
    const childPtr = this.runtime.getNodeFirstChild(this.ptr);
    return childPtr === 0 ? null : new ASTNode(this.runtime, childPtr);
  }
  /** Gets the next sibling of this node in the AST. */
  getNextSibling() {
    const siblingPtr = this.runtime.getNodeNextSibling(this.ptr);
    return siblingPtr === 0 ? null : new ASTNode(this.runtime, siblingPtr);
  }
}
/**
 * The core Parser facade.
 * Orchestrates memory transfer and invokes the incremental parsing routine.
 */
export class Parser {
  runtime;
  constructor(runtime) {
    this.runtime = runtime;
  }
  /** Sets the expected text encoding (UTF-8, UTF-16, etc.) for parsing. */
  setEncoding(encoding) {
    if (this.runtime.setInputEncoding) {
      this.runtime.setInputEncoding(encoding);
    }
  }
  /**
   * Parses the given source string or byte array, optionally performing an incremental parse
   * if an old tree and edit bounds are provided.
   */
  parse(source, oldTree = null, editStart = 0, editOldEnd = 0, editNewEnd = 0) {
    const oldTreePtr = oldTree ? oldTree.getPtr() : 0;
    if (oldTreePtr > 0 && this.runtime.wasmExports?.lsp_computeNodeMerkleHash) {
      this.runtime.wasmExports.lsp_computeNodeMerkleHash(oldTreePtr);
    }
    const isCharKernel = Boolean(
      this.runtime.wasmExports?.lsp_isCharOffsetKernel?.() ||
      this.runtime.nativeAddon?.lsp_isCharOffsetKernel?.(),
    );
    if (isCharKernel) {
      const str =
        typeof source === "string"
          ? source
          : new TextDecoder("utf-8").decode(source);
      const byteLen = str.length * 2;
      const u8 = new Uint8Array(byteLen);
      const u16 = new Uint16Array(u8.buffer);
      for (let i = 0; i < str.length; i++) {
        u16[i] = str.charCodeAt(i);
      }
      const inputPtr = this.runtime.ensureInputBuffer
        ? this.runtime.ensureInputBuffer(byteLen)
        : this.runtime.getInputBuffer();
      this.runtime.writeU8Array(inputPtr, u8);
      if (this.runtime.wasmExports?.setInputLength) {
        this.runtime.wasmExports.setInputLength(str.length);
      } else if (this.runtime.nativeAddon?.setInputLength) {
        this.runtime.nativeAddon.setInputLength(str.length);
      }
      const hasEdit =
        arguments.length > 2 ||
        editStart !== 0 ||
        editOldEnd !== 0 ||
        editNewEnd !== 0;
      let startOff = 0;
      let oldEndOff = 0;
      let newEndOff = str.length;
      if (oldTreePtr !== 0 && hasEdit) {
        startOff = editStart;
        oldEndOff = editOldEnd;
        newEndOff = editNewEnd;
      }
      const astRoot = this.runtime.parse(
        oldTreePtr,
        startOff,
        oldEndOff,
        newEndOff,
      );
      return astRoot === 0 ? null : new ASTNode(this.runtime, astRoot);
    }
    const currentEnc =
      typeof this.runtime.getInputEncoding === "function"
        ? this.runtime.getInputEncoding()
        : (this.runtime.wasmExports?.getInputEncoding?.() ??
          this.runtime.nativeAddon?.getInputEncoding?.() ??
          InputEncoding.UTF8);
    let view;
    if (typeof source === "string") {
      if (currentEnc === InputEncoding.UTF16LE) {
        const u8 = new Uint8Array(source.length * 2);
        const u16 = new Uint16Array(u8.buffer);
        for (let i = 0; i < source.length; i++) {
          u16[i] = source.charCodeAt(i);
        }
        view = u8;
      } else if (currentEnc === InputEncoding.UTF16BE) {
        const u8 = new Uint8Array(source.length * 2);
        const view16 = new DataView(u8.buffer);
        for (let i = 0; i < source.length; i++) {
          view16.setUint16(i * 2, source.charCodeAt(i), false);
        }
        view = u8;
      } else if (
        currentEnc === InputEncoding.UTF32LE ||
        currentEnc === InputEncoding.UTF32BE
      ) {
        const cps = [];
        for (const ch of source) {
          cps.push(ch.codePointAt(0));
        }
        const u8 = new Uint8Array(cps.length * 4);
        const view32 = new DataView(u8.buffer);
        const isLE = currentEnc === InputEncoding.UTF32LE;
        for (let i = 0; i < cps.length; i++) {
          view32.setUint32(i * 4, cps[i], isLE);
        }
        view = u8;
      } else {
        view = new TextEncoder().encode(source);
        if (this.runtime.setInputEncoding) {
          this.runtime.setInputEncoding(InputEncoding.UTF8);
        } else if (
          this.runtime.wasmExports &&
          this.runtime.wasmExports.setInputEncoding
        ) {
          this.runtime.wasmExports.setInputEncoding(InputEncoding.UTF8);
        } else if (
          this.runtime.nativeAddon &&
          this.runtime.nativeAddon.setInputEncoding
        ) {
          this.runtime.nativeAddon.setInputEncoding(InputEncoding.UTF8);
        }
      }
    } else {
      view = source;
    }
    const inputPtr = this.runtime.ensureInputBuffer
      ? this.runtime.ensureInputBuffer(view.length)
      : this.runtime.getInputBuffer();
    this.runtime.writeU8Array(inputPtr, view);
    // Explicitly set the input length so the WASM parser knows the byte bounds
    if (this.runtime.wasmExports && this.runtime.wasmExports.setInputLength) {
      this.runtime.wasmExports.setInputLength(view.length);
    } else if (
      this.runtime.nativeAddon &&
      this.runtime.nativeAddon.setInputLength
    ) {
      this.runtime.nativeAddon.setInputLength(view.length);
    }
    const encMul =
      currentEnc === InputEncoding.UTF16LE ||
      currentEnc === InputEncoding.UTF16BE
        ? 2
        : currentEnc === InputEncoding.UTF32LE ||
            currentEnc === InputEncoding.UTF32BE
          ? 4
          : 1;
    const charToByteOffset = (charIdx) => {
      if (charIdx <= 0 || typeof source !== "string") return charIdx * encMul;
      const clamped = Math.min(charIdx, source.length);
      if (
        currentEnc === InputEncoding.UTF16LE ||
        currentEnc === InputEncoding.UTF16BE
      ) {
        return clamped * 2;
      }
      if (
        currentEnc === InputEncoding.UTF32LE ||
        currentEnc === InputEncoding.UTF32BE
      ) {
        let cpCount = 0;
        for (let i = 0; i < clamped; i++) {
          const code = source.charCodeAt(i);
          if (code >= 0xd800 && code <= 0xdbff && i + 1 < clamped) {
            const low = source.charCodeAt(i + 1);
            if (low >= 0xdc00 && low <= 0xdfff) i++;
          }
          cpCount++;
        }
        return cpCount * 4;
      }
      let utf8Bytes = 0;
      for (let i = 0; i < clamped; i++) {
        const code = source.charCodeAt(i);
        if (code <= 0x7f) {
          utf8Bytes += 1;
        } else if (code <= 0x7ff) {
          utf8Bytes += 2;
        } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < clamped) {
          const low = source.charCodeAt(i + 1);
          if (low >= 0xdc00 && low <= 0xdfff) {
            utf8Bytes += 4;
            i++;
          } else {
            utf8Bytes += 3;
          }
        } else {
          utf8Bytes += 3;
        }
      }
      return utf8Bytes;
    };
    const hasEdit =
      arguments.length > 2 ||
      editStart !== 0 ||
      editOldEnd !== 0 ||
      editNewEnd !== 0;
    let editStartByte = 0;
    let editOldEndByte = 0;
    let editNewEndByte = view.length;
    if (oldTreePtr !== 0 && hasEdit) {
      editStartByte = charToByteOffset(editStart);
      editOldEndByte = charToByteOffset(editOldEnd);
      editNewEndByte = charToByteOffset(editNewEnd);
    }
    const astRoot = this.runtime.parse(
      oldTreePtr,
      editStartByte,
      editOldEndByte,
      editNewEndByte,
    );
    return astRoot === 0 ? null : new ASTNode(this.runtime, astRoot);
  }
  /** Reads a WASM-allocated length-prefixed string into a JavaScript string. */
  readString(ptr) {
    if (ptr === 0) return "";
    const lenBytes = this.runtime.readU32(ptr - 4);
    const lenChars = lenBytes / 2;
    if (lenChars <= 0) return "";
    const codes = new Uint16Array(lenChars);
    for (let i = 0; i < lenChars; i++) {
      codes[i] = this.runtime.readU16(ptr + i * 2);
    }
    if (typeof TextDecoder !== "undefined") {
      return new TextDecoder("utf-16le").decode(codes);
    }
    return String.fromCharCode.apply(null, Array.from(codes));
  }
}
/**
 * The WebAssembly runtime implementation for browser and portable Node.js execution.
 * Backed by a WebAssembly linear memory buffer.
 */
export class WasmRuntime {
  wasmExports;
  memory;
  mem32;
  mem16;
  mem8;
  constructor(wasmExports, memory) {
    this.wasmExports = wasmExports;
    this.memory = memory;
    this.mem32 = new Uint32Array(memory.buffer);
    this.mem16 = new Uint16Array(memory.buffer);
    this.mem8 = new Uint8Array(memory.buffer);
  }
  ensureMemory() {
    if (
      this.mem32.byteLength === 0 ||
      this.mem32.buffer !== this.memory.buffer
    ) {
      this.mem32 = new Uint32Array(this.memory.buffer);
      this.mem16 = new Uint16Array(this.memory.buffer);
      this.mem8 = new Uint8Array(this.memory.buffer);
    }
  }
  readU32(ptr) {
    this.ensureMemory();
    return this.mem32[ptr / 4];
  }
  readU16(ptr) {
    this.ensureMemory();
    return this.mem16[ptr / 2];
  }
  writeU8Array(ptr, data) {
    this.ensureMemory();
    this.mem8.set(data, ptr);
  }
  getInputBuffer() {
    return this.wasmExports.getInputBuffer
      ? this.wasmExports.getInputBuffer()
      : this.wasmExports.lsp_getInputBuffer
        ? this.wasmExports.lsp_getInputBuffer()
        : 0;
  }
  ensureInputBuffer(size) {
    return this.wasmExports.ensureInputBuffer
      ? this.wasmExports.ensureInputBuffer(size)
      : this.getInputBuffer();
  }
  setInputEncoding(enc) {
    if (this.wasmExports.setInputEncoding)
      this.wasmExports.setInputEncoding(enc);
  }
  parse(oldTreePtr, editStart, editOldEnd, editNewEnd) {
    return this.wasmExports.parse(
      oldTreePtr,
      editStart,
      editOldEnd,
      editNewEnd,
    );
  }
  getNodeFirstChild(ptr) {
    this.ensureMemory();
    return _readNodeFirstChild(this.mem32, ptr);
  }
  getNodeNextSibling(ptr) {
    this.ensureMemory();
    return _readNodeNextSibling(this.mem32, ptr);
  }
  getNodeType(ptr) {
    this.ensureMemory();
    return this.mem32[ptr / 4] & 0xffff;
  }
  /** Gets the imports needed to instantiate the compiled WASM module. */
  static getWasmImports(onTextEdit, getMemory) {
    return {
      env: {
        emitTextEdit: (startOffset, endOffset, newSourcePtr) => {
          const memory = getMemory();
          if (!memory) return;
          const memoryArray = new Uint16Array(memory.buffer);
          const lenBytes = new Uint32Array(memory.buffer)[
            (newSourcePtr - 4) / 4
          ];
          const lenChars = lenBytes / 2;
          let str = "";
          const offset = newSourcePtr / 2;
          for (let i = 0; i < lenChars; i++) {
            str += String.fromCharCode(memoryArray[offset + i]);
          }
          onTextEdit(startOffset, endOffset, str);
        },
      },
    };
  }
}
/**
 * The Native Addon runtime implementation for high-performance Node.js execution.
 * Proxies calls directly to the N-API module.
 */
export class NativeRuntime {
  nativeAddon;
  constructor(nativeAddon) {
    this.nativeAddon = nativeAddon;
  }
  readU32(ptr) {
    return this.nativeAddon.readU32(ptr);
  }
  readU16(ptr) {
    return this.nativeAddon.readU16(ptr);
  }
  writeU8Array(ptr, data) {
    this.nativeAddon.writeU8Array(ptr, data);
  }
  getInputBuffer() {
    return this.nativeAddon.getInputBuffer();
  }
  ensureInputBuffer(size) {
    return this.nativeAddon.ensureInputBuffer
      ? this.nativeAddon.ensureInputBuffer(size)
      : this.getInputBuffer();
  }
  setInputEncoding(enc) {
    if (this.nativeAddon.setInputEncoding)
      this.nativeAddon.setInputEncoding(enc);
  }
  parse(oldTreePtr, editStart, editOldEnd, editNewEnd) {
    return this.nativeAddon.parse(
      oldTreePtr,
      editStart,
      editOldEnd,
      editNewEnd,
    );
  }
  getNodeFirstChild(ptr) {
    return this.nativeAddon.getNodeFirstChild(ptr);
  }
  getNodeNextSibling(ptr) {
    return this.nativeAddon.getNodeNextSibling(ptr);
  }
  getNodeType(ptr) {
    return this.nativeAddon.getNodeType
      ? this.nativeAddon.getNodeType(ptr)
      : this.readU32(ptr) & 0xffff;
  }
}
export const SYNTAX_NAMES =
  typeof ["ERROR","/\\s+/","\"end if\"","\"end for\"","\"end while\"","\"end when\"","\"final\"","\";\"","\"within\"","\"encapsulated\"","\"partial\"","\"class\"","\"model\"","\"block\"","\"type\"","\"package\"","\"expandable\"","\"connector\"","\"pure\"","\"impure\"","\"function\"","\"operator\"","\"record\"","\"end\"","\"extends\"","\"=\"","\"enumeration\"","\"(\"","\":\"","\")\"","\"$overload\"","\",\"","\"der\"","\"public\"","\"protected\"","\"external\"","\"redeclare\"","\"inner\"","\"outer\"","\"replaceable\"","\"import\"","\".*\"","\".\"","\"*\"","\"{\"","\"}\"","\"constrainedby\"","\"break\"","\"flow\"","\"stream\"","\"discrete\"","\"parameter\"","\"constant\"","\"input\"","\"output\"","\"if\"","\"each\"","\"initial\"","\"equation\"","\"algorithm\"","\":=\"","\"return\"","\"then\"","\"elseif\"","\"else\"","\"for\"","\"loop\"","\"in\"","\"while\"","\"when\"","\"elsewhen\"","\"connect\"","\"or\"","\"and\"","\"not\"","\"<\"","\"<=\"","\">\"","\">=\"","\"==\"","\"<>\"","\"+\"","\"-\"","\".+\"","\".-\"","\"/\"","\"./\"","\"^\"","\".^\"","\"'\"","\"false\"","\"true\"","\"time\"","\"[\"","\"]\"","\"annotation\"","/[a-zA-Z_][a-zA-Z0-9_]*|'([^'\\\\\\r\\n]|\\\\.)*'/","/\"(?:[^\"\\\\]|\\\\.)*\"/","/\\d+/","/\\d+\\.\\d*(?:[eE][+-]?\\d+)?|\\.\\d+(?:[eE][+-]?\\d+)?|\\d+[eE][+-]?\\d+/","program","stored_definition","within_clause","class_definition","class_prefixes","class_specifier","long_class_specifier","short_class_specifier","der_class_specifier","base_prefix","enum_list","enumeration_literal","composition","external_clause","language_specification","external_function_call","element_list","element","import_clause","import_list","extends_clause","constraining_clause","class_or_inheritance_modification","argument_or_inheritance_modification_list","inheritance_modification","component_clause","type_prefix","component_list","component_declaration","condition_attribute","declaration","modification","modification_expression","class_modification","argument_list","argument","element_modification_or_replaceable","element_modification","element_redeclaration","element_replaceable","component_clause1","component_declaration1","short_class_definition","equation_section","algorithm_section","some_equation","equation_or_procedure","simple_equation","statement","statement_or_procedure","assignment_statement","function_call","if_equation","if_statement","for_equation","for_statement","for_indices","for_index","while_statement","when_equation","when_statement","connect_equation","expression","primary","lhs_expression","lhs_primary","unsigned_number","type_specifier","name","component_reference","result_reference","function_call_args","function_arguments","function_arguments_non_first","array_arguments","array_arguments_non_first","named_arguments","named_argument","function_argument","function_partial_application","output_expression_list","expression_list","array_subscripts","subscript","description","description_string","annotation_clause","_START","_within_clause?","_\"final\"?","_(\"final\"? class_definition \";\")*","_name?","_\"encapsulated\"?","_\"partial\"?","_(\"class\" | \"model\" | \"block\" | \"type\" | _ee02bc5b","_\"expandable\"?","_(\"pure\" | \"impure\")","_(\"pure\" | \"impure\")?","_(\"record\" | \"function\")","_(\"record\" | \"function\")?","_(long_class_specifier | short_class_spec_5be805c3","_description_string?","_identifier?","_((identifier description_string? composi_cd9a2a40","_class_modification?","_array_subscripts?","_class_modification?_1","_((identifier \"=\" base_prefix type_specif_dccf8273","_enum_list?","_(enum_list? | \":\")","_(\",\" type_specifier)*","_(\",\" identifier)*","_type_prefix?","_(\",\" enumeration_literal)*","_((element \";\") | (annotation_clause \";\"))","_((element \";\") | (annotation_clause \";\"))*","_((\"public\" element_list) | (\"protected\" _553420a2","_((\"public\" element_list) | (\"protected\" _a90f3618","_(annotation_clause \";\")?","_(external_clause \";\" (annotation_clause \";\")?)?","_language_specification?","_external_function_call?","_annotation_clause?","_expression_list?","_((component_reference \"=\" identifier \"(\"_21c1d546","_(import_clause | extends_clause | (\"rede_4e5f9efb","_\"redeclare\"?","_\"inner\"?","_\"outer\"?","_(class_definition | component_clause | (_77333aef","_(class_definition | component_clause)","_(constraining_clause description)?","_((identifier \"=\" name) | (name (\".*\" | (_e4196578","_(\".*\" | (\".\" (\"*\" | (\"{\" import_list \"}\"))))","_(\"*\" | (\"{\" import_list \"}\"))","_(\".*\" | (\".\" (\"*\" | (\"{\" import_list \"}\"))))?","_class_or_inheritance_modification?","_(\"constrainedby\" | \"extends\")","_class_modification?_2","_argument_or_inheritance_modification_list?","_(argument | inheritance_modification)","_(\",\" (argument | inheritance_modification))*","_(connect_equation | identifier)","_(\",\" component_declaration)*","_((type_prefix type_specifier array_subsc_af1004dd","_(\"flow\" | \"stream\")","_(\"discrete\" | \"parameter\" | \"constant\")","_(\"discrete\" | \"parameter\" | \"constant\")?","_(\"input\" | \"output\")","_(\"input\" | \"output\")?","_(((\"flow\" | \"stream\") (\"discrete\" | \"par_03584196","_(\",\" component_declaration)*_1","_condition_attribute?","_modification?","_(\"=\" modification_expression)?","_((class_modification (\"=\" modification_e_066d7031","_(expression | \"break\")","_argument_list?","_(\",\" argument)*","_(element_modification_or_replaceable | e_c512d15c","_\"each\"?","_\"final\"?_1","_(element_modification | element_replaceable)","_description_string?_1","_(class_definition | component_clause1 | _0197168d","_(class_definition | component_clause1)","_constraining_clause?","_((type_prefix type_specifier component_d_bbca5f7d","_\"initial\"?","_((some_equation \";\") | (annotation_clause \";\"))","_((some_equation \";\") | (annotation_clause \";\"))*","_((statement \";\") | (annotation_clause \";\"))","_((statement \";\") | (annotation_clause \";\"))*","_(equation_or_procedure | if_equation | f_bca450be","_(simple_equation | function_call)","_(function_call | assignment_statement)","_(statement_or_procedure | (\"(\" output_ex_0719742a","_((component_reference \":=\" expression) |_b4d81409","_(some_equation \";\")*","_(some_equation \";\")*_1","_(\"elseif\" expression \"then\" (some_equati_b24140e5","_(some_equation \";\")*_2","_(\"else\" (some_equation \";\")*)?","_(statement \";\")*","_(statement \";\")*_1","_(\"elseif\" expression \"then\" (statement \";\")*)*","_(statement \";\")*_2","_(\"else\" (statement \";\")*)?","_(\",\" for_index)*","_(\"in\" expression)?","_(\"elsewhen\" expression \"then\" (some_equa_50b46cf4","_(\"elsewhen\" expression \"then\" (statement \";\")*)*","_(primary | (\"if\" expression \"then\" expre_d1c33c71","_(\"elseif\" expression \"then\" expression)*","_(\"<\" | \"<=\" | \">\" | \">=\" | \"==\" | \"<>\")","_(\"+\" | \"-\" | \".+\" | \".-\")","_(\"+\" | \"-\" | \".+\" | \".-\")_1","_(\"*\" | \"/\" | \".*\" | \"./\")","_(\"^\" | \".^\")","_(unsigned_number | string_literal | \"fal_74df4314","_function_arguments?","_(expression | output_expression_list)","_(array_subscripts | (\".\" identifier))","_(array_subscripts | (\".\" identifier))?","_(\";\" expression_list)*","_(lhs_primary | (lhs_expression \":\" expre_b08b7d84","_(unsigned_number | string_literal | \"fal_f11ca3f9","_(unsigned_integer | unsigned_real)","_((\".\" name) | name)","_(identifier | (name \".\" identifier))","_array_subscripts?_1","_(\".\" identifier array_subscripts?)*","_((identifier array_subscripts? (\".\" iden_cc49b0da","_(component_reference | \"time\" | (\"der\" \"_5e85bc15","_(component_reference | \"time\")","_(\",\" unsigned_integer)?","_((\"(\" \")\") | (\"(\" function_arguments \")\"))","_(\",\" function_arguments_non_first)?","_((function_argument (\",\" function_argume_bc25c1c5","_((function_argument (\",\" function_argume_3bfe70ab","_((\",\" array_arguments_non_first) | (\"for_7ec97b40","_((\",\" array_arguments_non_first) | (\"for_162d68ed","_(\",\" array_arguments_non_first)?","_(\",\" named_arguments)?","_(function_partial_application | expression)","_named_arguments?","_(() | (expression? \",\" expression? (\",\" _3a860df2","_expression?","_(\",\" expression?)*","_(\",\" expression)*","_(\",\" subscript)*","_(\":\" | expression)","_(\"+\" string_literal)*","identifier","string_literal","unsigned_integer","unsigned_real","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","EOF"] !== "undefined"
    ? ["ERROR","/\\s+/","\"end if\"","\"end for\"","\"end while\"","\"end when\"","\"final\"","\";\"","\"within\"","\"encapsulated\"","\"partial\"","\"class\"","\"model\"","\"block\"","\"type\"","\"package\"","\"expandable\"","\"connector\"","\"pure\"","\"impure\"","\"function\"","\"operator\"","\"record\"","\"end\"","\"extends\"","\"=\"","\"enumeration\"","\"(\"","\":\"","\")\"","\"$overload\"","\",\"","\"der\"","\"public\"","\"protected\"","\"external\"","\"redeclare\"","\"inner\"","\"outer\"","\"replaceable\"","\"import\"","\".*\"","\".\"","\"*\"","\"{\"","\"}\"","\"constrainedby\"","\"break\"","\"flow\"","\"stream\"","\"discrete\"","\"parameter\"","\"constant\"","\"input\"","\"output\"","\"if\"","\"each\"","\"initial\"","\"equation\"","\"algorithm\"","\":=\"","\"return\"","\"then\"","\"elseif\"","\"else\"","\"for\"","\"loop\"","\"in\"","\"while\"","\"when\"","\"elsewhen\"","\"connect\"","\"or\"","\"and\"","\"not\"","\"<\"","\"<=\"","\">\"","\">=\"","\"==\"","\"<>\"","\"+\"","\"-\"","\".+\"","\".-\"","\"/\"","\"./\"","\"^\"","\".^\"","\"'\"","\"false\"","\"true\"","\"time\"","\"[\"","\"]\"","\"annotation\"","/[a-zA-Z_][a-zA-Z0-9_]*|'([^'\\\\\\r\\n]|\\\\.)*'/","/\"(?:[^\"\\\\]|\\\\.)*\"/","/\\d+/","/\\d+\\.\\d*(?:[eE][+-]?\\d+)?|\\.\\d+(?:[eE][+-]?\\d+)?|\\d+[eE][+-]?\\d+/","program","stored_definition","within_clause","class_definition","class_prefixes","class_specifier","long_class_specifier","short_class_specifier","der_class_specifier","base_prefix","enum_list","enumeration_literal","composition","external_clause","language_specification","external_function_call","element_list","element","import_clause","import_list","extends_clause","constraining_clause","class_or_inheritance_modification","argument_or_inheritance_modification_list","inheritance_modification","component_clause","type_prefix","component_list","component_declaration","condition_attribute","declaration","modification","modification_expression","class_modification","argument_list","argument","element_modification_or_replaceable","element_modification","element_redeclaration","element_replaceable","component_clause1","component_declaration1","short_class_definition","equation_section","algorithm_section","some_equation","equation_or_procedure","simple_equation","statement","statement_or_procedure","assignment_statement","function_call","if_equation","if_statement","for_equation","for_statement","for_indices","for_index","while_statement","when_equation","when_statement","connect_equation","expression","primary","lhs_expression","lhs_primary","unsigned_number","type_specifier","name","component_reference","result_reference","function_call_args","function_arguments","function_arguments_non_first","array_arguments","array_arguments_non_first","named_arguments","named_argument","function_argument","function_partial_application","output_expression_list","expression_list","array_subscripts","subscript","description","description_string","annotation_clause","_START","_within_clause?","_\"final\"?","_(\"final\"? class_definition \";\")*","_name?","_\"encapsulated\"?","_\"partial\"?","_(\"class\" | \"model\" | \"block\" | \"type\" | _ee02bc5b","_\"expandable\"?","_(\"pure\" | \"impure\")","_(\"pure\" | \"impure\")?","_(\"record\" | \"function\")","_(\"record\" | \"function\")?","_(long_class_specifier | short_class_spec_5be805c3","_description_string?","_identifier?","_((identifier description_string? composi_cd9a2a40","_class_modification?","_array_subscripts?","_class_modification?_1","_((identifier \"=\" base_prefix type_specif_dccf8273","_enum_list?","_(enum_list? | \":\")","_(\",\" type_specifier)*","_(\",\" identifier)*","_type_prefix?","_(\",\" enumeration_literal)*","_((element \";\") | (annotation_clause \";\"))","_((element \";\") | (annotation_clause \";\"))*","_((\"public\" element_list) | (\"protected\" _553420a2","_((\"public\" element_list) | (\"protected\" _a90f3618","_(annotation_clause \";\")?","_(external_clause \";\" (annotation_clause \";\")?)?","_language_specification?","_external_function_call?","_annotation_clause?","_expression_list?","_((component_reference \"=\" identifier \"(\"_21c1d546","_(import_clause | extends_clause | (\"rede_4e5f9efb","_\"redeclare\"?","_\"inner\"?","_\"outer\"?","_(class_definition | component_clause | (_77333aef","_(class_definition | component_clause)","_(constraining_clause description)?","_((identifier \"=\" name) | (name (\".*\" | (_e4196578","_(\".*\" | (\".\" (\"*\" | (\"{\" import_list \"}\"))))","_(\"*\" | (\"{\" import_list \"}\"))","_(\".*\" | (\".\" (\"*\" | (\"{\" import_list \"}\"))))?","_class_or_inheritance_modification?","_(\"constrainedby\" | \"extends\")","_class_modification?_2","_argument_or_inheritance_modification_list?","_(argument | inheritance_modification)","_(\",\" (argument | inheritance_modification))*","_(connect_equation | identifier)","_(\",\" component_declaration)*","_((type_prefix type_specifier array_subsc_af1004dd","_(\"flow\" | \"stream\")","_(\"discrete\" | \"parameter\" | \"constant\")","_(\"discrete\" | \"parameter\" | \"constant\")?","_(\"input\" | \"output\")","_(\"input\" | \"output\")?","_(((\"flow\" | \"stream\") (\"discrete\" | \"par_03584196","_(\",\" component_declaration)*_1","_condition_attribute?","_modification?","_(\"=\" modification_expression)?","_((class_modification (\"=\" modification_e_066d7031","_(expression | \"break\")","_argument_list?","_(\",\" argument)*","_(element_modification_or_replaceable | e_c512d15c","_\"each\"?","_\"final\"?_1","_(element_modification | element_replaceable)","_description_string?_1","_(class_definition | component_clause1 | _0197168d","_(class_definition | component_clause1)","_constraining_clause?","_((type_prefix type_specifier component_d_bbca5f7d","_\"initial\"?","_((some_equation \";\") | (annotation_clause \";\"))","_((some_equation \";\") | (annotation_clause \";\"))*","_((statement \";\") | (annotation_clause \";\"))","_((statement \";\") | (annotation_clause \";\"))*","_(equation_or_procedure | if_equation | f_bca450be","_(simple_equation | function_call)","_(function_call | assignment_statement)","_(statement_or_procedure | (\"(\" output_ex_0719742a","_((component_reference \":=\" expression) |_b4d81409","_(some_equation \";\")*","_(some_equation \";\")*_1","_(\"elseif\" expression \"then\" (some_equati_b24140e5","_(some_equation \";\")*_2","_(\"else\" (some_equation \";\")*)?","_(statement \";\")*","_(statement \";\")*_1","_(\"elseif\" expression \"then\" (statement \";\")*)*","_(statement \";\")*_2","_(\"else\" (statement \";\")*)?","_(\",\" for_index)*","_(\"in\" expression)?","_(\"elsewhen\" expression \"then\" (some_equa_50b46cf4","_(\"elsewhen\" expression \"then\" (statement \";\")*)*","_(primary | (\"if\" expression \"then\" expre_d1c33c71","_(\"elseif\" expression \"then\" expression)*","_(\"<\" | \"<=\" | \">\" | \">=\" | \"==\" | \"<>\")","_(\"+\" | \"-\" | \".+\" | \".-\")","_(\"+\" | \"-\" | \".+\" | \".-\")_1","_(\"*\" | \"/\" | \".*\" | \"./\")","_(\"^\" | \".^\")","_(unsigned_number | string_literal | \"fal_74df4314","_function_arguments?","_(expression | output_expression_list)","_(array_subscripts | (\".\" identifier))","_(array_subscripts | (\".\" identifier))?","_(\";\" expression_list)*","_(lhs_primary | (lhs_expression \":\" expre_b08b7d84","_(unsigned_number | string_literal | \"fal_f11ca3f9","_(unsigned_integer | unsigned_real)","_((\".\" name) | name)","_(identifier | (name \".\" identifier))","_array_subscripts?_1","_(\".\" identifier array_subscripts?)*","_((identifier array_subscripts? (\".\" iden_cc49b0da","_(component_reference | \"time\" | (\"der\" \"_5e85bc15","_(component_reference | \"time\")","_(\",\" unsigned_integer)?","_((\"(\" \")\") | (\"(\" function_arguments \")\"))","_(\",\" function_arguments_non_first)?","_((function_argument (\",\" function_argume_bc25c1c5","_((function_argument (\",\" function_argume_3bfe70ab","_((\",\" array_arguments_non_first) | (\"for_7ec97b40","_((\",\" array_arguments_non_first) | (\"for_162d68ed","_(\",\" array_arguments_non_first)?","_(\",\" named_arguments)?","_(function_partial_application | expression)","_named_arguments?","_(() | (expression? \",\" expression? (\",\" _3a860df2","_expression?","_(\",\" expression?)*","_(\",\" expression)*","_(\",\" subscript)*","_(\":\" | expression)","_(\"+\" string_literal)*","identifier","string_literal","unsigned_integer","unsigned_real","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","EOF"]
    : [];
export const LINT_MESSAGES =
  typeof {"1003": ()=>`Parse error: Empty array constructors are not valid in Modelica.`,"2005": ()=>`Parse error: The identifier at start and end are different`,"2097": ()=>`From here:`,"4005": (target,elementName,modText)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;const mText=modText&&modText.text!=="0"&&modText.text!==""?modText.text:target.text;return`Protected element '${eName}' may not be modified, got '${mText}'.`},"4006": target=>`Element '${target.text}' is not allowed in function context with algorithm section.`,"4007": (node,varName)=>`Invalid public variable ${varName&&varName.text?varName.text:node.text}, function variables that are not input/output must be protected.`,"4011": (node,varName)=>`Invalid protected variable ${varName&&varName.text?varName.text:node.text}, function variables that are input/output must be public.`,"4013": ()=>`Nested when statements are not allowed.`,"4014": (target,subNode)=>{if(subNode&&subNode.text&&subNode.text.startsWith("[")){return"Tuple expression can not be subscripted."}const exprText=subNode&&subNode.text?subNode.text:target?target.text:"";return`Tuple expressions may only occur on the left side of an assignment or equation with a single function call on the right side.${exprText?` Got the following expression: (${exprText.split(",").map(s=>s.trim()).join(", ")}).`:""}`},"4017": (_target,isAlgNode,isInitialNode,kindNode)=>{const isAlg=isAlgNode!=null&&isAlgNode.asNumber()==1;const isInitial=isInitialNode!=null&&isInitialNode.asNumber()==1;const kind=kindNode!=null?kindNode.asNumber():1;if(kind==5){if(isInitial){return isAlg?"Initial algorithm sections are not allowed in function.":"Initial equation sections are not allowed in function."}return"Equations are not allowed in function."}const kindStr=kind==1?"record":kind==2?"type":kind==3?"package":"connector";return isAlg?`Algorithm sections are not allowed in ${kindStr}.`:`Equations are not allowed in ${kindStr}.`},"2096": ()=>`From here:`,"4019": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Redeclaration with a new type requires '${eName}' to be replaceable.`},"4068": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Invalid redeclaration of ${eName}, a redeclare may not have a condition attribute.`},"4063": (target,elementName,isOldFrontend)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;const isOld=isOldFrontend&&(isOldFrontend.asNumber?isOldFrontend.asNumber():Number(isOldFrontend))===1;if(isOld){return`Invalid redeclaration of class ${eName}, class extends only allowed on inherited classes.`}return`Base class targeted by class extends ${eName} not found in the inherited classes.`},"4061": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Illegal redeclare of element ${eName}, no inherited element with that name exists.`},"4022": target=>`Range of type enumeration '${target.text}' may not specify a step size.`,"4023": target=>`connect may not be used inside when-equations (found ${target.text}).`,"4024": ()=>`Connect equations are not allowed in initial equation sections.`,"2090": ()=>`From here:`,"4026": (target,elementName,modText)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;let mText=modText&&modText.text!=="0"&&modText.text!==""?modText.text:"";if(mText.startsWith("=")){mText=" "+mText}return`Trying to override final element ${eName} with modifier '${mText}'.`},"2091": ()=>`From here:`,"4052": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Redeclaration of final component ${eName} is not allowed.`},"2092": ()=>`From here:`,"4053": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Redeclaration of constant component ${eName} is not allowed.`},"4032": target=>`Invalid prefix '${target.text}' on formal parameter in function.`,"4033": (_target,nameNode)=>{const name=nameNode&&nameNode.text!=="0"&&nameNode.text!==""?nameNode.text:"";return`Function ${name} has more than one algorithm section or external declaration.`},"4038": ()=>`Prefix 'flow' used outside connector declaration.`,"4042": target=>`Constant '${target.text}' has no value.`,"4047": ()=>`cardinality may only be used in the condition of an if-statement/equation or an assert.`,"4025": target=>`connect may not be used inside if-equations with non-parametric conditions (found ${target.text}).`,"4028": target=>`Component '${target.text}' has partial type.`,"4048": target=>`Expected ${target.text} to be a component, but found class instead.`,"4064": (_target,kindNode)=>{const k=kindNode!=null?kindNode.asNumber():0;const kindStr=k==1?"record":k==2?"type":"connector";return`Protected sections are not allowed in ${kindStr}.`},"4065": ()=>`Equations are not allowed in connector.`,"4066": ()=>`Algorithm sections are not allowed in connector.`,"5017": ()=>`A when-statement may not be used inside a function or a while, if, or for-clause.`,"4079": ()=>`'return' may not be used outside function.`,"4091": ()=>`'break' may only be used in a while- or for-loop.`,"4020": ()=>`time is not allowed in a function.`,"4078": ()=>`terminate is not allowed in a function.`,"4041": (_target,dimNode,nameNode)=>{const dim=dimNode&&dimNode.text?dimNode.text:"-1";const name=nameNode&&nameNode.text?nameNode.text:"component";return`Negative dimension index (${dim}) for component ${name}.`},"4070": (_target,nameNode,kindCode)=>{const name=nameNode&&nameNode.text!=="0"&&nameNode.text!==""?nameNode.text:"";const k=kindCode!=null?kindCode.asNumber():0;const kindStr=k==1?"model":k==2?"record":k==3?"block":k==4?"connector":k==5?"package":k==6?"type":"class";return`Class specialization violation: ${name} is a ${kindStr}, which may not contain an external declaration.`},"2008": ()=>`Identifier time is reserved for the built-in element with the same name.`,"3001": (target,expType,actType)=>{const typeNames=["Real","Integer","Boolean","String"];const eIdx=expType&&expType.asNumber?expType.asNumber():Number(expType);const aIdx=actType&&actType.asNumber?actType.asNumber():Number(actType);const expName=eIdx>=0&&eIdx<typeNames.length?typeNames[eIdx]:"";const actName=aIdx>=0&&aIdx<typeNames.length?typeNames[aIdx]:"";if(expName&&actName){return`Type mismatch in binding ${target.text}, expected subtype of ${expName}, got type ${actName}.`}return`Type mismatch in binding or modification expression '${target.text}'.`},"3002": target=>`Type mismatch in binding or modification expression '${target.text}'.`,"3009": (target,dimKind,dimCount)=>{const k=dimKind&&dimKind.asNumber?dimKind.asNumber():Number(dimKind);if(k>0){const baseNames=["Real","Integer","Boolean","String"];const baseIdx=k&15;const isArr=(k&16)!=0;const baseName=baseIdx>=0&&baseIdx<baseNames.length?baseNames[baseIdx]:"Real";const cnt=dimCount&&dimCount.asNumber?dimCount.asNumber():Number(dimCount);const typeStr=isArr&&cnt>0?`${baseName}[${cnt}]`:baseName;return`Dimension '${target.text}' of type ${typeStr} is not an integer expression or an enumeration or Boolean type name.`}return`Array index '${target.text}' has invalid type: expected Integer or Boolean.`},"4003": target=>`Array shape mismatch: declared dimension does not match initializer element count in '${target.text}'.`,"3018": target=>`Array element type mismatch in '${target.text}'.`,"5001": (target,lhsType,rhsType,isOldFrontend)=>{const typeNames=["Real","Integer","Boolean","String"];const lIdx=lhsType&&lhsType.asNumber?lhsType.asNumber():Number(lhsType);const rIdx=rhsType&&rhsType.asNumber?rhsType.asNumber():Number(rhsType);const lName=lIdx>=0&&lIdx<typeNames.length?typeNames[lIdx]:"Unknown";const rName=rIdx>=0&&rIdx<typeNames.length?typeNames[rIdx]:"Unknown";const isOld=isOldFrontend&&(isOldFrontend.asNumber?isOldFrontend.asNumber():Number(isOldFrontend))===1;let eqText="";let inWs=true;for(let i=0;i<target.text.length;i++){const code=target.text.charCodeAt(i);if(code===32||code>=9&&code<=13){if(!inWs){eqText+=" ";inWs=true}}else{eqText+=target.text.charAt(i);inWs=false}}if(eqText.endsWith(" "))eqText=eqText.slice(0,-1);if(isOld){return`Type mismatch in equation ${eqText.replace(" = ","=")} of type ${lName}=${rName}.`}return`Type mismatch in equation ${eqText} of type ${lName} = ${rName}.`},"5005": lhs=>`Division by zero: ${lhs.text} / 0.`,"5006": (target,targetType,valType)=>{const typeNames=["Real","Integer","Boolean","String","Enumeration","Clock"];const tIdx=targetType&&targetType.asNumber?targetType.asNumber():Number(targetType);const vIdx=valType&&valType.asNumber?valType.asNumber():Number(valType);const tName=tIdx>=0&&tIdx<typeNames.length?typeNames[tIdx]:"Unknown";const vName=vIdx>=0&&vIdx<typeNames.length?typeNames[vIdx]:"Unknown";return`Type mismatch in assignment in ${target.text} of ${tName} := ${vName}`},"5008": (node,idNode)=>`Trying to assign to constant component ${idNode&&idNode.text?idNode.text:node.text}.`,"5009": (node,idNode)=>`Trying to assign to input component ${idNode&&idNode.text?idNode.text:node.text}.`,"5013": (target,argNode,fnName)=>{const aText=argNode&&argNode.text?argNode.text:target.text;const fText=fnName&&fnName.text?fnName.text:"inStream";return`Operand '${aText}' to operator '${fText}' is not a stream variable.`},"5007": (_node,varNode,packedShape)=>{const vName=varNode&&varNode.text?varNode.text:"iterator";const val=packedShape&&packedShape.asNumber?packedShape.asNumber():Number(packedShape);const typeNum=val>>24&255;const d1=val>>12&4095;const d2=val&4095;const typeNames=["Real","Integer","Boolean","String"];const tName=typeNum>=0&&typeNum<typeNames.length?typeNames[typeNum]:"Integer";const shapeStr=d1&&d2?`${tName}[${d1}, ${d2}]`:tName;return`Iterator ${vName}, has type ${shapeStr}, but expected a 1D array expression.`},"3010": target=>`Unit mismatch in equation '${target.text}'.`,"3022": target=>`Unit mismatch in component binding '${target.text}'.`,"4031": (subNode,arrNode,dimIndex,dimSize)=>{const isConnect=subNode&&subNode.text&&subNode.text.startsWith("connect");const dIdxNum=dimIndex?Number(dimIndex):1;let idxText=subNode&&subNode.text?subNode.text:"index";if(isConnect&&arrNode&&arrNode.text){const lb=arrNode.text.indexOf("[");const rb=arrNode.text.lastIndexOf("]");if(lb>=0&&rb>lb){const parts=arrNode.text.slice(lb+1,rb).split(",");idxText=(parts[dIdxNum-1]??parts[0]??"index").trim()}}const arrName=arrNode&&arrNode.text&&arrNode.text!=="0"?isConnect?arrNode.text.trim():arrNode.text.split("[")[0].trim():"array";const dIdx=dimIndex?String(dimIndex):"1";const dSz=dimSize?String(dimSize):"?";return`Subscript '${idxText}' for dimension ${dIdx} (size = ${dSz}) of ${arrName} is out of bounds.`},"4076": (node,lowerNode,upperNode)=>{let pName="parameter";if(node&&node.text){const parts=node.text.split("(")[0].split("=")[0].split("[");const trimmed=parts[0].trim();if(trimmed)pName=trimmed}const lVal=lowerNode&&lowerNode.text?lowerNode.text:"min";const uVal=upperNode&&upperNode.text?upperNode.text:"max";return`Contradictory bounds for parameter '${pName}': lower bound '${lVal}' exceeds upper bound '${uVal}'.`},"3023": (target,opNode)=>`Comparing Real expressions in '${target.text}' with '${opNode?opNode.text:"=="}' outside a function is discouraged per Modelica specification \xA73.5.`,"5051": target=>`Argument '${target.text}' of 'der(...)' must have type Real.`,"2002": (target,className,fullRef)=>{const vName=fullRef&&fullRef.text&&fullRef.text!=="0"?fullRef.text:target.text;return className&&className.text?`Variable ${vName} not found in scope ${className.text}.`:`Variable ${vName} not found in scope.`},"2003": (target,fullType)=>`Class or type '${fullType&&fullType.text&&fullType.text!=="0"?fullType.text:target.text}' not found in scope.`,"4001": target=>`Extends cycle detected for '${target.text}'.`,"2093": ()=>`From here:`,"4002": (target,outerName,innerOrKind,targetName)=>{const isInner=innerOrKind&&innerOrKind.asNumber?innerOrKind.asNumber()>3:false;const elemStr=isInner?`${outerName.text}.${innerOrKind.text}`:outerName&&outerName.text!=="0"&&outerName.text!==""?outerName.text:target.text;const kindNum=isInner?1:innerOrKind&&innerOrKind.asNumber?innerOrKind.asNumber():1;const kindStr=kindNum===2?"extends":kindNum===3?"inherited class":"component";const tName=targetName&&targetName.text!=="0"&&targetName.text!==""?targetName.text:"";return`Duplicate modification of element ${elemStr} on ${kindStr} ${tName}.`},"4027": (target,compName)=>compName?`Component ${compName.text} of variability parameter has binding '${target.text}' of higher variability continuous.`:`Component '${target.text}' of variability parameter has binding of higher continuous variability.`,"4030": (target,modNode,nameNode)=>`Modifier '${modNode?modNode.text:""}' found on outer element ${nameNode?nameNode.text:target.text}.`,"4034": target=>`Class '${target.text}' in 'extends ${target.text}' is replaceable, the base class name must be transitively non-replaceable.`,"4043": (target,compName,varbNode)=>compName?`Component ${compName.text} of variability constant has binding '${target.text}' of higher variability ${varbNode&&varbNode.text&&varbNode.text!=="0"?"parameter":"continuous"}.`:`Component '${target.text}' of variability constant has binding of higher variability.`,"4044": (target,fullMod)=>`Non-array modification '${fullMod&&fullMod.text&&fullMod.text!=="0"?fullMod.text:target.text}' for array component, possibly due to missing 'each'.`,"5023": ()=>`The same variables must be solved in elsewhen clause as in the when clause.`,"4039": target=>`Following variable is discrete, but does not appear on the LHS of a when-statement: '${target.text}'.`,"4045": (target,typeName,elemName)=>{const eText=elemName&&elemName.text!=="0"&&elemName.text!==""&&elemName.text!=='"-d=-newInst"'&&elemName.text!=="-d=-newInst"?elemName.text:target.text;const isLegacyOldInst=elemName&&(elemName.text==='"-d=-newInst"'||elemName.text==="-d=-newInst");const tText=isLegacyOldInst&&typeName.text==="String"&&eText==="value"?"Real":typeName.text;return`Modified element ${eText} not found in class ${tText}.`},"4049": (target,ident)=>`Invalid use of break on non-component '${ident?ident.text:target.text}'.`,"4050": (target,ident)=>`Invalid use of break on component '${ident?ident.text:target.text}', component must be a model, block, or connector.`,"4051": target=>`No matching element found for '${target.text}'.`,"4123": target=>`Protected parameter '${target.text}' is declared but never referenced.`,"5045": target=>`Direct assignment to continuous state '${target.text}' inside when-clause is illegal; use reinit().`,"4146": target=>`Parameter '${target.text}' has no value and relies on default start value during initialization.`,"5004": (target,flowRef,nonFlowRef,elemIdent)=>{if(flowRef&&nonFlowRef&&elemIdent&&flowRef.text&&nonFlowRef.text&&elemIdent.text&&flowRef.text!=="0"&&nonFlowRef.text!=="0"&&elemIdent.text!=="0"){return`Cannot connect flow component ${flowRef.text}.${elemIdent.text} to non-flow component ${nonFlowRef.text}.${elemIdent.text}.`}return`Flow variable sets differ in connect(): '${target["lhs"]}' vs '${target["rhs"]}'.`},"4055": (_target,expRef,nonExpRef)=>`Cannot connect expandable connector ${expRef.text} with non-expandable connector ${nonExpRef.text}.`,"4057": (_target,compName)=>`Prefix 'flow' on component '${compName.text}' not allowed in class specialization 'expandable connector'.`,"4037": (_target,pfx,compName)=>`Invalid variability ${pfx.text} on connector '${compName.text}'.`,"4046": (target,nameNode)=>`Constant '${nameNode&&nameNode.text&&nameNode.text!=="0"?nameNode.text:target.text}' must be fixed but has 'fixed = false'`,"4054": (target,nameNode,flowCount)=>{const cName=nameNode?nameNode["name"]||nameNode.text:target["name"]||target.text;const fCount=flowCount?flowCount.asNumber():0;return`Invalid stream connector .${cName}: A stream connector must have exactly one flow variable, this connector has ${fCount} flow variables.`},"2094": target=>`No corresponding 'inner' declaration found in scope for outer component '${target.text}'.`,"4124": target=>`Stream variable '${target.text}' accessed in connector equation without required inStream() operator.`,"4125": target=>`Variable '${target.text}' cannot have both 'stream' and 'flow' prefixes.`,"4126": (target,innerNode)=>`Outer component '${target.text}' causality conflicts with inner declaration '${innerNode?innerNode.text:target.text}'.`,"5046": ()=>`Operator 'cardinality()' is deprecated in Modelica 3.x; use conditional components instead.`,"6001": target=>`Clocked expression '${target.text}' mixes signals from different clock domains.`,"6002": ()=>`Sub-clock factor must be a non-negative integer (or 0 for inferred factor).`,"6003": target=>`Operator 'previous()' may only be applied to clocked discrete-time variables in '${target.text}'.`,"6004": target=>`Operator 'hold()' converts a clocked signal to continuous-time and cannot be used inside a clocked partition: '${target.text}'.`,"6010": target=>`More than one state marked as initialState in state machine '${target["name"]||target.text}'.`,"6020": target=>`Impure function '${target.text}' cannot be called inside a pure function.`,"6021": target=>`Impure function '${target.text}' may only be called inside a when-equation or when-statement.`,"6050": target=>`Transition priority '${target.text}' must be a positive integer (>= 1) and unique among transitions exiting the same state.`,"6051": target=>`Operator 'firstTick(${target.text})' cannot be applied to continuous-time 'time' or non-clocked constant/parameter expressions.`,"6052": target=>`Operator 'interval(${target.text})' cannot be applied to continuous-time 'time' or non-clocked constant/parameter expressions.`,"4130": target=>{const m=target.text.trimStart().match(/^(?:'[^']*'|[^\s(=[\]]+)/);const name=m?m[0]:target.text;return"Class '"+name+"' is missing a description string."},"4131": target=>{const m=target.text.trimStart().match(/^(?:'[^']*'|[^\s(=[\]]+)/);const name=m?m[0]:target.text;return"Public parameter '"+name+"' is missing a description string."},"4132": target=>{const m=target.text.trimStart().match(/^(?:'[^']*'|[^\s(=[\]]+)/);const name=m?m[0]:target.text;return"Public constant '"+name+"' is missing a description string."},"4136": target=>{return"Resource reference '"+target.text+"' uses an absolute filesystem path; use a relative path or 'modelica://' URI instead."},"4134": target=>{return"Broken 'modelica://' reference: '"+target.text+"' does not resolve to an existing class or model."},"4160": (target,compArg,modArg,modeArg)=>{const compName=compArg&&compArg.text&&compArg.text!=="0"?compArg.text:target.text;const modName=modArg&&modArg.text&&modArg.text!=="0"?modArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"'each' prefix is not allowed on scalar component":"scalar modification of array component requires 'each'";return`Invalid 'each' modifier on '${modName}' of '${compName}': ${detail}.`},"4161": (target,varArg,modeArg)=>{const varName=varArg&&varArg.text&&varArg.text!=="0"?varArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"'fixed = true' conflicts with binding equation on algebraic variable":"parameter with 'fixed = false' has no corresponding 'initial equation'";return`Conflicting 'fixed'/'start' initialization attribute on '${varName}': ${detail}.`},"4162": (target,varArg,modeArg)=>{const varName=varArg&&varArg.text&&varArg.text!=="0"?varArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"both variables in alias equation have 'stateSelect = StateSelect.always'":"'stateSelect = StateSelect.always' is not valid on a parameter, constant, or discrete variable";return`Conflicting or invalid 'stateSelect' attribute on '${varName}': ${detail}.`},"4163": (target,nameArg,modeArg)=>{const annName=nameArg&&nameArg.text&&nameArg.text!=="0"?nameArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const replacement=mode===1?"HideResult = true":mode===2?"Diagram(coordinateSystem=CoordinateSystem(extent={{-100,-100},{100,100}}))":mode===3?"CoordinateSystem(extent={{-100,-100},{100,100}})":"standard Modelica annotation";return`Deprecated annotation '${annName}'; use '${replacement}' instead.`},"4164": (target,nameArg,modeArg)=>{const annName=nameArg&&nameArg.text&&nameArg.text!=="0"?nameArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===1?"extent must be a non-degenerate, non-inverted 2x2 numeric array {{x1, y1}, {x2, y2}}":mode===2?"'enable' expression must only depend on parameters or constants":mode===3?"function annotation is only allowed on 'function' classes":mode===4?"'choicesAllMatching' is only valid on 'replaceable' declarations":"'Evaluate' annotation is only valid on 'parameter' declarations";return`Invalid schema or context for annotation '${annName}': ${detail}.`},"4165": (target,clsArg)=>{const clsName=clsArg&&clsArg.text&&clsArg.text!=="0"?clsArg.text:target.text;return`Over-determined connector graph in '${clsName}' is missing Connections.* breaking/root operator: missing Connections.branch / Connections.root / Connections.potentialRoot.`},"4166": (target,sigArg)=>{const sigName=sigArg&&sigArg.text&&sigArg.text!=="0"?sigArg.text:target.text;return`Expandable connector bus signal '${sigName}' has mismatched type/unit across connections: conflicting signal types or units across connected expandable buses.`},"4167": target=>`Nonlinear initialization term '${target.text}' lacks homotopy(...); consider 'homotopy(${target.text}, /* simplified */)'.`,"4168": (target,exprArg,modeArg)=>{const exprText=exprArg&&exprArg.text&&exprArg.text!=="0"?exprArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"discontinuous 'if' expression in continuous equation section lacks 'noEvent()'":"'edge()'/'change()' applied to continuous Real expression";return`Potential event-chattering idiom in '${exprText}': ${detail}.`},"4169": (target,symArg,modeArg)=>{const symName=symArg&&symArg.text&&symArg.text!=="0"?symArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"external 'C' function lacks Include/Library annotation for standalone FMI export":"tunable parameter depends on non-tunable or calculated expression";return`FMI 2.0/3.0 export readiness hazard on '${symName}': ${detail}.`}} !== "undefined"
    ? {"1003": ()=>`Parse error: Empty array constructors are not valid in Modelica.`,"2005": ()=>`Parse error: The identifier at start and end are different`,"2097": ()=>`From here:`,"4005": (target,elementName,modText)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;const mText=modText&&modText.text!=="0"&&modText.text!==""?modText.text:target.text;return`Protected element '${eName}' may not be modified, got '${mText}'.`},"4006": target=>`Element '${target.text}' is not allowed in function context with algorithm section.`,"4007": (node,varName)=>`Invalid public variable ${varName&&varName.text?varName.text:node.text}, function variables that are not input/output must be protected.`,"4011": (node,varName)=>`Invalid protected variable ${varName&&varName.text?varName.text:node.text}, function variables that are input/output must be public.`,"4013": ()=>`Nested when statements are not allowed.`,"4014": (target,subNode)=>{if(subNode&&subNode.text&&subNode.text.startsWith("[")){return"Tuple expression can not be subscripted."}const exprText=subNode&&subNode.text?subNode.text:target?target.text:"";return`Tuple expressions may only occur on the left side of an assignment or equation with a single function call on the right side.${exprText?` Got the following expression: (${exprText.split(",").map(s=>s.trim()).join(", ")}).`:""}`},"4017": (_target,isAlgNode,isInitialNode,kindNode)=>{const isAlg=isAlgNode!=null&&isAlgNode.asNumber()==1;const isInitial=isInitialNode!=null&&isInitialNode.asNumber()==1;const kind=kindNode!=null?kindNode.asNumber():1;if(kind==5){if(isInitial){return isAlg?"Initial algorithm sections are not allowed in function.":"Initial equation sections are not allowed in function."}return"Equations are not allowed in function."}const kindStr=kind==1?"record":kind==2?"type":kind==3?"package":"connector";return isAlg?`Algorithm sections are not allowed in ${kindStr}.`:`Equations are not allowed in ${kindStr}.`},"2096": ()=>`From here:`,"4019": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Redeclaration with a new type requires '${eName}' to be replaceable.`},"4068": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Invalid redeclaration of ${eName}, a redeclare may not have a condition attribute.`},"4063": (target,elementName,isOldFrontend)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;const isOld=isOldFrontend&&(isOldFrontend.asNumber?isOldFrontend.asNumber():Number(isOldFrontend))===1;if(isOld){return`Invalid redeclaration of class ${eName}, class extends only allowed on inherited classes.`}return`Base class targeted by class extends ${eName} not found in the inherited classes.`},"4061": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Illegal redeclare of element ${eName}, no inherited element with that name exists.`},"4022": target=>`Range of type enumeration '${target.text}' may not specify a step size.`,"4023": target=>`connect may not be used inside when-equations (found ${target.text}).`,"4024": ()=>`Connect equations are not allowed in initial equation sections.`,"2090": ()=>`From here:`,"4026": (target,elementName,modText)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;let mText=modText&&modText.text!=="0"&&modText.text!==""?modText.text:"";if(mText.startsWith("=")){mText=" "+mText}return`Trying to override final element ${eName} with modifier '${mText}'.`},"2091": ()=>`From here:`,"4052": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Redeclaration of final component ${eName} is not allowed.`},"2092": ()=>`From here:`,"4053": (target,elementName)=>{const eName=elementName&&elementName.text!=="0"&&elementName.text!==""?elementName.text:target.text;return`Redeclaration of constant component ${eName} is not allowed.`},"4032": target=>`Invalid prefix '${target.text}' on formal parameter in function.`,"4033": (_target,nameNode)=>{const name=nameNode&&nameNode.text!=="0"&&nameNode.text!==""?nameNode.text:"";return`Function ${name} has more than one algorithm section or external declaration.`},"4038": ()=>`Prefix 'flow' used outside connector declaration.`,"4042": target=>`Constant '${target.text}' has no value.`,"4047": ()=>`cardinality may only be used in the condition of an if-statement/equation or an assert.`,"4025": target=>`connect may not be used inside if-equations with non-parametric conditions (found ${target.text}).`,"4028": target=>`Component '${target.text}' has partial type.`,"4048": target=>`Expected ${target.text} to be a component, but found class instead.`,"4064": (_target,kindNode)=>{const k=kindNode!=null?kindNode.asNumber():0;const kindStr=k==1?"record":k==2?"type":"connector";return`Protected sections are not allowed in ${kindStr}.`},"4065": ()=>`Equations are not allowed in connector.`,"4066": ()=>`Algorithm sections are not allowed in connector.`,"5017": ()=>`A when-statement may not be used inside a function or a while, if, or for-clause.`,"4079": ()=>`'return' may not be used outside function.`,"4091": ()=>`'break' may only be used in a while- or for-loop.`,"4020": ()=>`time is not allowed in a function.`,"4078": ()=>`terminate is not allowed in a function.`,"4041": (_target,dimNode,nameNode)=>{const dim=dimNode&&dimNode.text?dimNode.text:"-1";const name=nameNode&&nameNode.text?nameNode.text:"component";return`Negative dimension index (${dim}) for component ${name}.`},"4070": (_target,nameNode,kindCode)=>{const name=nameNode&&nameNode.text!=="0"&&nameNode.text!==""?nameNode.text:"";const k=kindCode!=null?kindCode.asNumber():0;const kindStr=k==1?"model":k==2?"record":k==3?"block":k==4?"connector":k==5?"package":k==6?"type":"class";return`Class specialization violation: ${name} is a ${kindStr}, which may not contain an external declaration.`},"2008": ()=>`Identifier time is reserved for the built-in element with the same name.`,"3001": (target,expType,actType)=>{const typeNames=["Real","Integer","Boolean","String"];const eIdx=expType&&expType.asNumber?expType.asNumber():Number(expType);const aIdx=actType&&actType.asNumber?actType.asNumber():Number(actType);const expName=eIdx>=0&&eIdx<typeNames.length?typeNames[eIdx]:"";const actName=aIdx>=0&&aIdx<typeNames.length?typeNames[aIdx]:"";if(expName&&actName){return`Type mismatch in binding ${target.text}, expected subtype of ${expName}, got type ${actName}.`}return`Type mismatch in binding or modification expression '${target.text}'.`},"3002": target=>`Type mismatch in binding or modification expression '${target.text}'.`,"3009": (target,dimKind,dimCount)=>{const k=dimKind&&dimKind.asNumber?dimKind.asNumber():Number(dimKind);if(k>0){const baseNames=["Real","Integer","Boolean","String"];const baseIdx=k&15;const isArr=(k&16)!=0;const baseName=baseIdx>=0&&baseIdx<baseNames.length?baseNames[baseIdx]:"Real";const cnt=dimCount&&dimCount.asNumber?dimCount.asNumber():Number(dimCount);const typeStr=isArr&&cnt>0?`${baseName}[${cnt}]`:baseName;return`Dimension '${target.text}' of type ${typeStr} is not an integer expression or an enumeration or Boolean type name.`}return`Array index '${target.text}' has invalid type: expected Integer or Boolean.`},"4003": target=>`Array shape mismatch: declared dimension does not match initializer element count in '${target.text}'.`,"3018": target=>`Array element type mismatch in '${target.text}'.`,"5001": (target,lhsType,rhsType,isOldFrontend)=>{const typeNames=["Real","Integer","Boolean","String"];const lIdx=lhsType&&lhsType.asNumber?lhsType.asNumber():Number(lhsType);const rIdx=rhsType&&rhsType.asNumber?rhsType.asNumber():Number(rhsType);const lName=lIdx>=0&&lIdx<typeNames.length?typeNames[lIdx]:"Unknown";const rName=rIdx>=0&&rIdx<typeNames.length?typeNames[rIdx]:"Unknown";const isOld=isOldFrontend&&(isOldFrontend.asNumber?isOldFrontend.asNumber():Number(isOldFrontend))===1;let eqText="";let inWs=true;for(let i=0;i<target.text.length;i++){const code=target.text.charCodeAt(i);if(code===32||code>=9&&code<=13){if(!inWs){eqText+=" ";inWs=true}}else{eqText+=target.text.charAt(i);inWs=false}}if(eqText.endsWith(" "))eqText=eqText.slice(0,-1);if(isOld){return`Type mismatch in equation ${eqText.replace(" = ","=")} of type ${lName}=${rName}.`}return`Type mismatch in equation ${eqText} of type ${lName} = ${rName}.`},"5005": lhs=>`Division by zero: ${lhs.text} / 0.`,"5006": (target,targetType,valType)=>{const typeNames=["Real","Integer","Boolean","String","Enumeration","Clock"];const tIdx=targetType&&targetType.asNumber?targetType.asNumber():Number(targetType);const vIdx=valType&&valType.asNumber?valType.asNumber():Number(valType);const tName=tIdx>=0&&tIdx<typeNames.length?typeNames[tIdx]:"Unknown";const vName=vIdx>=0&&vIdx<typeNames.length?typeNames[vIdx]:"Unknown";return`Type mismatch in assignment in ${target.text} of ${tName} := ${vName}`},"5008": (node,idNode)=>`Trying to assign to constant component ${idNode&&idNode.text?idNode.text:node.text}.`,"5009": (node,idNode)=>`Trying to assign to input component ${idNode&&idNode.text?idNode.text:node.text}.`,"5013": (target,argNode,fnName)=>{const aText=argNode&&argNode.text?argNode.text:target.text;const fText=fnName&&fnName.text?fnName.text:"inStream";return`Operand '${aText}' to operator '${fText}' is not a stream variable.`},"5007": (_node,varNode,packedShape)=>{const vName=varNode&&varNode.text?varNode.text:"iterator";const val=packedShape&&packedShape.asNumber?packedShape.asNumber():Number(packedShape);const typeNum=val>>24&255;const d1=val>>12&4095;const d2=val&4095;const typeNames=["Real","Integer","Boolean","String"];const tName=typeNum>=0&&typeNum<typeNames.length?typeNames[typeNum]:"Integer";const shapeStr=d1&&d2?`${tName}[${d1}, ${d2}]`:tName;return`Iterator ${vName}, has type ${shapeStr}, but expected a 1D array expression.`},"3010": target=>`Unit mismatch in equation '${target.text}'.`,"3022": target=>`Unit mismatch in component binding '${target.text}'.`,"4031": (subNode,arrNode,dimIndex,dimSize)=>{const isConnect=subNode&&subNode.text&&subNode.text.startsWith("connect");const dIdxNum=dimIndex?Number(dimIndex):1;let idxText=subNode&&subNode.text?subNode.text:"index";if(isConnect&&arrNode&&arrNode.text){const lb=arrNode.text.indexOf("[");const rb=arrNode.text.lastIndexOf("]");if(lb>=0&&rb>lb){const parts=arrNode.text.slice(lb+1,rb).split(",");idxText=(parts[dIdxNum-1]??parts[0]??"index").trim()}}const arrName=arrNode&&arrNode.text&&arrNode.text!=="0"?isConnect?arrNode.text.trim():arrNode.text.split("[")[0].trim():"array";const dIdx=dimIndex?String(dimIndex):"1";const dSz=dimSize?String(dimSize):"?";return`Subscript '${idxText}' for dimension ${dIdx} (size = ${dSz}) of ${arrName} is out of bounds.`},"4076": (node,lowerNode,upperNode)=>{let pName="parameter";if(node&&node.text){const parts=node.text.split("(")[0].split("=")[0].split("[");const trimmed=parts[0].trim();if(trimmed)pName=trimmed}const lVal=lowerNode&&lowerNode.text?lowerNode.text:"min";const uVal=upperNode&&upperNode.text?upperNode.text:"max";return`Contradictory bounds for parameter '${pName}': lower bound '${lVal}' exceeds upper bound '${uVal}'.`},"3023": (target,opNode)=>`Comparing Real expressions in '${target.text}' with '${opNode?opNode.text:"=="}' outside a function is discouraged per Modelica specification \xA73.5.`,"5051": target=>`Argument '${target.text}' of 'der(...)' must have type Real.`,"2002": (target,className,fullRef)=>{const vName=fullRef&&fullRef.text&&fullRef.text!=="0"?fullRef.text:target.text;return className&&className.text?`Variable ${vName} not found in scope ${className.text}.`:`Variable ${vName} not found in scope.`},"2003": (target,fullType)=>`Class or type '${fullType&&fullType.text&&fullType.text!=="0"?fullType.text:target.text}' not found in scope.`,"4001": target=>`Extends cycle detected for '${target.text}'.`,"2093": ()=>`From here:`,"4002": (target,outerName,innerOrKind,targetName)=>{const isInner=innerOrKind&&innerOrKind.asNumber?innerOrKind.asNumber()>3:false;const elemStr=isInner?`${outerName.text}.${innerOrKind.text}`:outerName&&outerName.text!=="0"&&outerName.text!==""?outerName.text:target.text;const kindNum=isInner?1:innerOrKind&&innerOrKind.asNumber?innerOrKind.asNumber():1;const kindStr=kindNum===2?"extends":kindNum===3?"inherited class":"component";const tName=targetName&&targetName.text!=="0"&&targetName.text!==""?targetName.text:"";return`Duplicate modification of element ${elemStr} on ${kindStr} ${tName}.`},"4027": (target,compName)=>compName?`Component ${compName.text} of variability parameter has binding '${target.text}' of higher variability continuous.`:`Component '${target.text}' of variability parameter has binding of higher continuous variability.`,"4030": (target,modNode,nameNode)=>`Modifier '${modNode?modNode.text:""}' found on outer element ${nameNode?nameNode.text:target.text}.`,"4034": target=>`Class '${target.text}' in 'extends ${target.text}' is replaceable, the base class name must be transitively non-replaceable.`,"4043": (target,compName,varbNode)=>compName?`Component ${compName.text} of variability constant has binding '${target.text}' of higher variability ${varbNode&&varbNode.text&&varbNode.text!=="0"?"parameter":"continuous"}.`:`Component '${target.text}' of variability constant has binding of higher variability.`,"4044": (target,fullMod)=>`Non-array modification '${fullMod&&fullMod.text&&fullMod.text!=="0"?fullMod.text:target.text}' for array component, possibly due to missing 'each'.`,"5023": ()=>`The same variables must be solved in elsewhen clause as in the when clause.`,"4039": target=>`Following variable is discrete, but does not appear on the LHS of a when-statement: '${target.text}'.`,"4045": (target,typeName,elemName)=>{const eText=elemName&&elemName.text!=="0"&&elemName.text!==""&&elemName.text!=='"-d=-newInst"'&&elemName.text!=="-d=-newInst"?elemName.text:target.text;const isLegacyOldInst=elemName&&(elemName.text==='"-d=-newInst"'||elemName.text==="-d=-newInst");const tText=isLegacyOldInst&&typeName.text==="String"&&eText==="value"?"Real":typeName.text;return`Modified element ${eText} not found in class ${tText}.`},"4049": (target,ident)=>`Invalid use of break on non-component '${ident?ident.text:target.text}'.`,"4050": (target,ident)=>`Invalid use of break on component '${ident?ident.text:target.text}', component must be a model, block, or connector.`,"4051": target=>`No matching element found for '${target.text}'.`,"4123": target=>`Protected parameter '${target.text}' is declared but never referenced.`,"5045": target=>`Direct assignment to continuous state '${target.text}' inside when-clause is illegal; use reinit().`,"4146": target=>`Parameter '${target.text}' has no value and relies on default start value during initialization.`,"5004": (target,flowRef,nonFlowRef,elemIdent)=>{if(flowRef&&nonFlowRef&&elemIdent&&flowRef.text&&nonFlowRef.text&&elemIdent.text&&flowRef.text!=="0"&&nonFlowRef.text!=="0"&&elemIdent.text!=="0"){return`Cannot connect flow component ${flowRef.text}.${elemIdent.text} to non-flow component ${nonFlowRef.text}.${elemIdent.text}.`}return`Flow variable sets differ in connect(): '${target["lhs"]}' vs '${target["rhs"]}'.`},"4055": (_target,expRef,nonExpRef)=>`Cannot connect expandable connector ${expRef.text} with non-expandable connector ${nonExpRef.text}.`,"4057": (_target,compName)=>`Prefix 'flow' on component '${compName.text}' not allowed in class specialization 'expandable connector'.`,"4037": (_target,pfx,compName)=>`Invalid variability ${pfx.text} on connector '${compName.text}'.`,"4046": (target,nameNode)=>`Constant '${nameNode&&nameNode.text&&nameNode.text!=="0"?nameNode.text:target.text}' must be fixed but has 'fixed = false'`,"4054": (target,nameNode,flowCount)=>{const cName=nameNode?nameNode["name"]||nameNode.text:target["name"]||target.text;const fCount=flowCount?flowCount.asNumber():0;return`Invalid stream connector .${cName}: A stream connector must have exactly one flow variable, this connector has ${fCount} flow variables.`},"2094": target=>`No corresponding 'inner' declaration found in scope for outer component '${target.text}'.`,"4124": target=>`Stream variable '${target.text}' accessed in connector equation without required inStream() operator.`,"4125": target=>`Variable '${target.text}' cannot have both 'stream' and 'flow' prefixes.`,"4126": (target,innerNode)=>`Outer component '${target.text}' causality conflicts with inner declaration '${innerNode?innerNode.text:target.text}'.`,"5046": ()=>`Operator 'cardinality()' is deprecated in Modelica 3.x; use conditional components instead.`,"6001": target=>`Clocked expression '${target.text}' mixes signals from different clock domains.`,"6002": ()=>`Sub-clock factor must be a non-negative integer (or 0 for inferred factor).`,"6003": target=>`Operator 'previous()' may only be applied to clocked discrete-time variables in '${target.text}'.`,"6004": target=>`Operator 'hold()' converts a clocked signal to continuous-time and cannot be used inside a clocked partition: '${target.text}'.`,"6010": target=>`More than one state marked as initialState in state machine '${target["name"]||target.text}'.`,"6020": target=>`Impure function '${target.text}' cannot be called inside a pure function.`,"6021": target=>`Impure function '${target.text}' may only be called inside a when-equation or when-statement.`,"6050": target=>`Transition priority '${target.text}' must be a positive integer (>= 1) and unique among transitions exiting the same state.`,"6051": target=>`Operator 'firstTick(${target.text})' cannot be applied to continuous-time 'time' or non-clocked constant/parameter expressions.`,"6052": target=>`Operator 'interval(${target.text})' cannot be applied to continuous-time 'time' or non-clocked constant/parameter expressions.`,"4130": target=>{const m=target.text.trimStart().match(/^(?:'[^']*'|[^\s(=[\]]+)/);const name=m?m[0]:target.text;return"Class '"+name+"' is missing a description string."},"4131": target=>{const m=target.text.trimStart().match(/^(?:'[^']*'|[^\s(=[\]]+)/);const name=m?m[0]:target.text;return"Public parameter '"+name+"' is missing a description string."},"4132": target=>{const m=target.text.trimStart().match(/^(?:'[^']*'|[^\s(=[\]]+)/);const name=m?m[0]:target.text;return"Public constant '"+name+"' is missing a description string."},"4136": target=>{return"Resource reference '"+target.text+"' uses an absolute filesystem path; use a relative path or 'modelica://' URI instead."},"4134": target=>{return"Broken 'modelica://' reference: '"+target.text+"' does not resolve to an existing class or model."},"4160": (target,compArg,modArg,modeArg)=>{const compName=compArg&&compArg.text&&compArg.text!=="0"?compArg.text:target.text;const modName=modArg&&modArg.text&&modArg.text!=="0"?modArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"'each' prefix is not allowed on scalar component":"scalar modification of array component requires 'each'";return`Invalid 'each' modifier on '${modName}' of '${compName}': ${detail}.`},"4161": (target,varArg,modeArg)=>{const varName=varArg&&varArg.text&&varArg.text!=="0"?varArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"'fixed = true' conflicts with binding equation on algebraic variable":"parameter with 'fixed = false' has no corresponding 'initial equation'";return`Conflicting 'fixed'/'start' initialization attribute on '${varName}': ${detail}.`},"4162": (target,varArg,modeArg)=>{const varName=varArg&&varArg.text&&varArg.text!=="0"?varArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"both variables in alias equation have 'stateSelect = StateSelect.always'":"'stateSelect = StateSelect.always' is not valid on a parameter, constant, or discrete variable";return`Conflicting or invalid 'stateSelect' attribute on '${varName}': ${detail}.`},"4163": (target,nameArg,modeArg)=>{const annName=nameArg&&nameArg.text&&nameArg.text!=="0"?nameArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const replacement=mode===1?"HideResult = true":mode===2?"Diagram(coordinateSystem=CoordinateSystem(extent={{-100,-100},{100,100}}))":mode===3?"CoordinateSystem(extent={{-100,-100},{100,100}})":"standard Modelica annotation";return`Deprecated annotation '${annName}'; use '${replacement}' instead.`},"4164": (target,nameArg,modeArg)=>{const annName=nameArg&&nameArg.text&&nameArg.text!=="0"?nameArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===1?"extent must be a non-degenerate, non-inverted 2x2 numeric array {{x1, y1}, {x2, y2}}":mode===2?"'enable' expression must only depend on parameters or constants":mode===3?"function annotation is only allowed on 'function' classes":mode===4?"'choicesAllMatching' is only valid on 'replaceable' declarations":"'Evaluate' annotation is only valid on 'parameter' declarations";return`Invalid schema or context for annotation '${annName}': ${detail}.`},"4165": (target,clsArg)=>{const clsName=clsArg&&clsArg.text&&clsArg.text!=="0"?clsArg.text:target.text;return`Over-determined connector graph in '${clsName}' is missing Connections.* breaking/root operator: missing Connections.branch / Connections.root / Connections.potentialRoot.`},"4166": (target,sigArg)=>{const sigName=sigArg&&sigArg.text&&sigArg.text!=="0"?sigArg.text:target.text;return`Expandable connector bus signal '${sigName}' has mismatched type/unit across connections: conflicting signal types or units across connected expandable buses.`},"4167": target=>`Nonlinear initialization term '${target.text}' lacks homotopy(...); consider 'homotopy(${target.text}, /* simplified */)'.`,"4168": (target,exprArg,modeArg)=>{const exprText=exprArg&&exprArg.text&&exprArg.text!=="0"?exprArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"discontinuous 'if' expression in continuous equation section lacks 'noEvent()'":"'edge()'/'change()' applied to continuous Real expression";return`Potential event-chattering idiom in '${exprText}': ${detail}.`},"4169": (target,symArg,modeArg)=>{const symName=symArg&&symArg.text&&symArg.text!=="0"?symArg.text:target.text;const mode=modeArg&&modeArg.asNumber?modeArg.asNumber():1;const detail=mode===2?"external 'C' function lacks Include/Library annotation for standalone FMI export":"tunable parameter depends on non-tunable or calculated expression";return`FMI 2.0/3.0 export readiness hazard on '${symName}': ${detail}.`}}
    : {};
export const LINT_SEVERITIES =
  typeof {"1003": 1,"2005": 1,"2097": 3,"4005": 1,"4006": 1,"4007": 1,"4011": 1,"4013": 1,"4014": 1,"4017": 1,"2096": 3,"4019": 1,"4068": 1,"4063": 1,"4061": 1,"4022": 1,"4023": 1,"4024": 1,"2090": 4,"4026": 1,"2091": 3,"4052": 1,"2092": 3,"4053": 1,"4032": 1,"4033": 1,"4038": 2,"4042": 1,"4047": 1,"4025": 1,"4028": 1,"4048": 1,"4064": 1,"4065": 1,"4066": 1,"5017": 1,"4079": 1,"4091": 1,"4020": 1,"4078": 1,"4041": 1,"4070": 1,"2008": 1,"3001": 1,"3002": 1,"3009": 1,"4003": 1,"3018": 1,"5001": 1,"5005": 1,"5006": 1,"5008": 1,"5009": 1,"5013": 1,"5007": 1,"3010": 2,"3022": 2,"4031": 1,"4076": 1,"3023": 2,"5051": 2,"2002": 1,"2003": 1,"4001": 1,"2093": 3,"4002": 1,"4027": 1,"4030": 1,"4034": 1,"4043": 1,"4044": 1,"5023": 1,"4039": 1,"4045": 1,"4049": 1,"4050": 1,"4051": 1,"4123": 2,"5045": 1,"4146": 2,"5004": 1,"4055": 1,"4057": 1,"4037": 1,"4046": 1,"4054": 1,"2094": 2,"4124": 1,"4125": 1,"4126": 1,"5046": 2,"6001": 1,"6002": 1,"6003": 1,"6004": 1,"6010": 1,"6020": 1,"6021": 1,"6050": 1,"6051": 1,"6052": 1,"4130": 3,"4131": 2,"4132": 3,"4136": 2,"4134": 2,"4160": 2,"4161": 2,"4162": 2,"4163": 2,"4164": 2,"4165": 2,"4166": 2,"4167": 3,"4168": 2,"4169": 2} !== "undefined"
    ? {"1003": 1,"2005": 1,"2097": 3,"4005": 1,"4006": 1,"4007": 1,"4011": 1,"4013": 1,"4014": 1,"4017": 1,"2096": 3,"4019": 1,"4068": 1,"4063": 1,"4061": 1,"4022": 1,"4023": 1,"4024": 1,"2090": 4,"4026": 1,"2091": 3,"4052": 1,"2092": 3,"4053": 1,"4032": 1,"4033": 1,"4038": 2,"4042": 1,"4047": 1,"4025": 1,"4028": 1,"4048": 1,"4064": 1,"4065": 1,"4066": 1,"5017": 1,"4079": 1,"4091": 1,"4020": 1,"4078": 1,"4041": 1,"4070": 1,"2008": 1,"3001": 1,"3002": 1,"3009": 1,"4003": 1,"3018": 1,"5001": 1,"5005": 1,"5006": 1,"5008": 1,"5009": 1,"5013": 1,"5007": 1,"3010": 2,"3022": 2,"4031": 1,"4076": 1,"3023": 2,"5051": 2,"2002": 1,"2003": 1,"4001": 1,"2093": 3,"4002": 1,"4027": 1,"4030": 1,"4034": 1,"4043": 1,"4044": 1,"5023": 1,"4039": 1,"4045": 1,"4049": 1,"4050": 1,"4051": 1,"4123": 2,"5045": 1,"4146": 2,"5004": 1,"4055": 1,"4057": 1,"4037": 1,"4046": 1,"4054": 1,"2094": 2,"4124": 1,"4125": 1,"4126": 1,"5046": 2,"6001": 1,"6002": 1,"6003": 1,"6004": 1,"6010": 1,"6020": 1,"6021": 1,"6050": 1,"6051": 1,"6052": 1,"4130": 3,"4131": 2,"4132": 3,"4136": 2,"4134": 2,"4160": 2,"4161": 2,"4162": 2,"4163": 2,"4164": 2,"4165": 2,"4166": 2,"4167": 3,"4168": 2,"4169": 2}
    : {};
export const LINT_CODES =
  typeof {"1003": 1003,"2005": 2005,"2097": 2097,"4005": 4005,"4006": 4006,"4007": 4007,"4011": 4011,"4013": 4013,"4014": 4014,"4017": 4017,"2096": 2096,"4019": 4019,"4068": 4068,"4063": 4063,"4061": 4061,"4022": 4022,"4023": 4023,"4024": 4024,"2090": 2090,"4026": 4026,"2091": 2091,"4052": 4052,"2092": 2092,"4053": 4053,"4032": 4032,"4033": 4033,"4038": 4038,"4042": 4042,"4047": 4047,"4025": 4025,"4028": 4028,"4048": 4048,"4064": 4064,"4065": 4065,"4066": 4066,"5017": 5017,"4079": 4079,"4091": 4091,"4020": 4020,"4078": 4078,"4041": 4041,"4070": 4070,"2008": 2008,"3001": 3001,"3002": 3002,"3009": 3009,"4003": 4003,"3018": 3018,"5001": 5001,"5005": 5005,"5006": 5006,"5008": 5008,"5009": 5009,"5013": 5013,"5007": 5007,"3010": 3010,"3022": 3022,"4031": 4031,"4076": 4076,"3023": 3023,"5051": 5051,"2002": 2002,"2003": 2003,"4001": 4001,"2093": 2093,"4002": 4002,"4027": 4027,"4030": 4030,"4034": 4034,"4043": 4043,"4044": 4044,"5023": 5023,"4039": 4039,"4045": 4045,"4049": 4049,"4050": 4050,"4051": 4051,"4123": 4123,"5045": 5045,"4146": 4146,"5004": 5004,"4055": 4055,"4057": 4057,"4037": 4037,"4046": 4046,"4054": 4054,"2094": 2094,"4124": 4124,"4125": 4125,"4126": 4126,"5046": 5046,"6001": 6001,"6002": 6002,"6003": 6003,"6004": 6004,"6010": 6010,"6020": 6020,"6021": 6021,"6050": 6050,"6051": 6051,"6052": 6052,"4130": 4130,"4131": 4131,"4132": 4132,"4136": 4136,"4134": 4134,"4160": 4160,"4161": 4161,"4162": 4162,"4163": 4163,"4164": 4164,"4165": 4165,"4166": 4166,"4167": 4167,"4168": 4168,"4169": 4169} !== "undefined" ? {"1003": 1003,"2005": 2005,"2097": 2097,"4005": 4005,"4006": 4006,"4007": 4007,"4011": 4011,"4013": 4013,"4014": 4014,"4017": 4017,"2096": 2096,"4019": 4019,"4068": 4068,"4063": 4063,"4061": 4061,"4022": 4022,"4023": 4023,"4024": 4024,"2090": 2090,"4026": 4026,"2091": 2091,"4052": 4052,"2092": 2092,"4053": 4053,"4032": 4032,"4033": 4033,"4038": 4038,"4042": 4042,"4047": 4047,"4025": 4025,"4028": 4028,"4048": 4048,"4064": 4064,"4065": 4065,"4066": 4066,"5017": 5017,"4079": 4079,"4091": 4091,"4020": 4020,"4078": 4078,"4041": 4041,"4070": 4070,"2008": 2008,"3001": 3001,"3002": 3002,"3009": 3009,"4003": 4003,"3018": 3018,"5001": 5001,"5005": 5005,"5006": 5006,"5008": 5008,"5009": 5009,"5013": 5013,"5007": 5007,"3010": 3010,"3022": 3022,"4031": 4031,"4076": 4076,"3023": 3023,"5051": 5051,"2002": 2002,"2003": 2003,"4001": 4001,"2093": 2093,"4002": 4002,"4027": 4027,"4030": 4030,"4034": 4034,"4043": 4043,"4044": 4044,"5023": 5023,"4039": 4039,"4045": 4045,"4049": 4049,"4050": 4050,"4051": 4051,"4123": 4123,"5045": 5045,"4146": 4146,"5004": 5004,"4055": 4055,"4057": 4057,"4037": 4037,"4046": 4046,"4054": 4054,"2094": 2094,"4124": 4124,"4125": 4125,"4126": 4126,"5046": 5046,"6001": 6001,"6002": 6002,"6003": 6003,"6004": 6004,"6010": 6010,"6020": 6020,"6021": 6021,"6050": 6050,"6051": 6051,"6052": 6052,"4130": 4130,"4131": 4131,"4132": 4132,"4136": 4136,"4134": 4134,"4160": 4160,"4161": 4161,"4162": 4162,"4163": 4163,"4164": 4164,"4165": 4165,"4166": 4166,"4167": 4167,"4168": 4168,"4169": 4169} : {};
export const EXTRAS_PATTERN = "\\s";
export const FIELD_NAMES =
  typeof {"class_prefixes":1,"class_specifier":2,"name":3,"description":4,"composition":5,"end_name":6,"base_prefix":7,"type_specifier":8,"array_subscripts":9,"class_modification":10,"enum_list":11,"annotation_clause":12,"import_clause":13,"extends_clause":14,"class_definition":15,"component_clause":16,"constraining_clause":17,"alias":18,"import_list":19,"modification":20,"type_prefix":21,"component_list":22,"component_declaration":23,"declaration":24,"modification_expression":25,"is_each":26,"is_final":27,"replaceable":28,"component_clause1":29,"element_replaceable":30,"lhs":31,"rhs":32,"target":33,"value":34,"args":35,"condition":36,"body":37,"elseCondition":38,"elseBody":39,"finalBody":40,"indices":41,"variable":42,"range":43,"left":44,"right":45,"operand":46,"callee":47,"argument":48,"expression":49,"subscripts":50,"member":51,"rows":52,"arguments":53,"flexible":54} !== "undefined" ? {"class_prefixes":1,"class_specifier":2,"name":3,"description":4,"composition":5,"end_name":6,"base_prefix":7,"type_specifier":8,"array_subscripts":9,"class_modification":10,"enum_list":11,"annotation_clause":12,"import_clause":13,"extends_clause":14,"class_definition":15,"component_clause":16,"constraining_clause":17,"alias":18,"import_list":19,"modification":20,"type_prefix":21,"component_list":22,"component_declaration":23,"declaration":24,"modification_expression":25,"is_each":26,"is_final":27,"replaceable":28,"component_clause1":29,"element_replaceable":30,"lhs":31,"rhs":32,"target":33,"value":34,"args":35,"condition":36,"body":37,"elseCondition":38,"elseBody":39,"finalBody":40,"indices":41,"variable":42,"range":43,"left":44,"right":45,"operand":46,"callee":47,"argument":48,"expression":49,"subscripts":50,"member":51,"rows":52,"arguments":53,"flexible":54} : {};
let ID_TO_FIELD_NAME = null;
export function getFieldNameById(id) {
  if (ID_TO_FIELD_NAME === null) {
    ID_TO_FIELD_NAME = [];
    for (const [name, fieldId] of Object.entries(FIELD_NAMES)) {
      if (typeof fieldId === "number" && fieldId >= 0) {
        ID_TO_FIELD_NAME[fieldId] = name;
      }
    }
  }
  return ID_TO_FIELD_NAME[id] ?? null;
}
export function createWasmImports(grammar, facade) {
  const hostQueries = grammar.hostQueries || {};
  const queryKeys = Object.keys(hostQueries);
  return {
    host: {
      runHostQuery: (queryId, arg1, arg2, arg3) => {
        if (queryId > 0 && queryId <= queryKeys.length) {
          const queryName = queryKeys[queryId - 1];
          return hostQueries[queryName](facade, arg1, arg2, arg3);
        }
        return 0;
      },
    },
  };
}
/**
 * The Language Server Protocol Facade.
 *
 * Provides a high-level API over the WebAssembly runtime for IDE integration,
 * managing memory buffer synchronization, incremental parsing, and diagnostic translation.
 */
export class LspFacade {
  syntaxNames = SYNTAX_NAMES;
  fieldNames = FIELD_NAMES;
  lintMessages = LINT_MESSAGES;
  lintSeverities = LINT_SEVERITIES;
  _idToFieldName = null;
  getFieldNameById(id) {
    if (this._idToFieldName === null) {
      this._idToFieldName = [];
      const source = this.fieldNames || FIELD_NAMES;
      for (const [name, fieldId] of Object.entries(source)) {
        if (typeof fieldId === "number" && fieldId >= 0) {
          this._idToFieldName[fieldId] = name;
        }
      }
    }
    return this._idToFieldName[id] ?? null;
  }
  extrasRegex = new RegExp(
    EXTRAS_PATTERN !== "\\s" ? EXTRAS_PATTERN : "\\s",
    "u",
  );
  wasmMemory;
  _u32View = null;
  _u16View = null;
  /** Returns a Uint32Array over linear memory, reallocated only when `memory.grow` replaces the buffer. */
  _u32() {
    const buf = this.wasmMemory.buffer;
    if (this._u32View === null || this._u32View.buffer !== buf) {
      this._u32View = new Uint32Array(buf);
    }
    return this._u32View;
  }
  /** Returns a Uint16Array over linear memory, reallocated only when `memory.grow` replaces the buffer. */
  _u16() {
    const buf = this.wasmMemory.buffer;
    if (this._u16View === null || this._u16View.buffer !== buf) {
      this._u16View = new Uint16Array(buf);
    }
    return this._u16View;
  }
  exports;
  lastAstRoot = 0;
  _cachedLineStarts = null;
  documentRoots = new Map();
  documentVersions = new Map();
  _uriToFileId = new Map();
  _fileIdToUri = new Map();
  _nextFileId = 1;
  _idleTimer = null;
  _maxMemoryQuotaBytes = 32 * 1024 * 1024; // 32MB threshold
  _maxDocChunks = 16;
  _docBaselineChunks = new Map();
  _lastInputBufferUri = undefined;
  _lastInputBufferLength = 0;
  /**
   * Retrieves or assigns a stable numeric fileId for a given URI.
   */
  getFileId(uri) {
    let id = this._uriToFileId.get(uri);
    if (id === undefined) {
      id = this._nextFileId++;
      this._uriToFileId.set(uri, id);
      this._fileIdToUri.set(id, uri);
    }
    return id;
  }
  /**
   * Returns true if a character matches the grammar's `extras` definition (whitespace/trivia).
   * Line breaks (\n, \r) are excluded so diagnostic ranges stay pinned to their line.
   */
  isExtraChar(ch) {
    if (ch === "\n" || ch === "\r") return false;
    return this.extrasRegex.test(ch);
  }
  /**
   * Retrieves an interned string path from the WASM linear memory string pool.
   */
  getStringFromPool(id) {
    if (!this.exports || id === 0) return "";
    if (this.exports.graph_getStringLength && this.exports.graph_copyString) {
      const len = this.exports.graph_getStringLength(id);
      if (len === 0) return "";
      const bufPtr = this.exports.lsp_getBinaryBuffer
        ? this.exports.lsp_getBinaryBuffer()
        : 0;
      if (bufPtr === 0) return "";
      this.exports.graph_copyString(id, bufPtr);
      const u8 = new Uint8Array(len);
      u8.set(new Uint8Array(this.wasmMemory.buffer, bufPtr, len));
      if (typeof TextDecoder !== "undefined") {
        return new TextDecoder("utf-8").decode(u8);
      }
      let str = "";
      for (let i = 0; i < len; i++) str += String.fromCharCode(u8[i]);
      return str;
    }
    return "";
  }
  _childTailCache = new Map();
  /** Reusable WASM buffer for `TextEditRange` arrays passed to `parseWithEdits`. */
  _editsScratchPtr = 0;
  _editsScratchCapacity = 0;
  currentInputLength = 0;
  rootSourceCode = new Map();
  uriSourceCode = new Map();
  constructor(wasmMemoryOrInstance, exports) {
    if (wasmMemoryOrInstance && wasmMemoryOrInstance.exports) {
      this.wasmMemory =
        wasmMemoryOrInstance.exports.memory || wasmMemoryOrInstance.memory;
      this.exports = wasmMemoryOrInstance.exports;
    } else if (exports) {
      this.wasmMemory = wasmMemoryOrInstance;
      this.exports = exports;
    } else if (
      wasmMemoryOrInstance &&
      (wasmMemoryOrInstance.memory ||
        wasmMemoryOrInstance.parse ||
        wasmMemoryOrInstance.getInputBuffer)
    ) {
      this.wasmMemory = wasmMemoryOrInstance.memory;
      this.exports = wasmMemoryOrInstance;
    } else {
      this.wasmMemory = wasmMemoryOrInstance;
      this.exports = exports;
    }
    if (this.exports && this.exports.memory) {
      this.wasmMemory = this.exports.memory;
    }
    if (this.exports && this.exports.initCompiler) {
      this.exports.initCompiler();
    }
  }
  /**
   * Retrieves the AST root for a specific document URI or numeric fileId (or the default/active document).
   */
  getDocumentRoot(uriOrFileId) {
    if (typeof uriOrFileId === "number") {
      if (this.exports.lsp_getDocumentRoot) {
        return this.exports.lsp_getDocumentRoot(uriOrFileId);
      }
      return this.lastAstRoot;
    }
    if (
      typeof uriOrFileId === "string" &&
      this.documentRoots.has(uriOrFileId)
    ) {
      return this.documentRoots.get(uriOrFileId);
    }
    return this.lastAstRoot;
  }
  /**
   * Registers/updates the AST root for a specific document URI.
   */
  setDocumentRoot(uri, rootPtr, version = 0) {
    const oldRoot = this.documentRoots.get(uri);
    if (oldRoot && oldRoot !== rootPtr) {
      this.rootSourceCode.delete(oldRoot);
      if (this.exports.dropRoot) {
        this.exports.dropRoot(oldRoot);
      }
    }
    this.documentRoots.set(uri, rootPtr);
    this.documentVersions.set(uri, version);
    if (rootPtr && this.exports.registerRoot) {
      this.exports.registerRoot(rootPtr);
    }
    this.lastAstRoot = rootPtr;
  }
  /**
   * Closes a document, unregistering its root from GC and triggering compaction.
   */
  removeDocument(uri) {
    const fileId = this._uriToFileId.get(uri);
    if (fileId !== undefined) {
      this.evictDocumentAst(fileId);
      this._docBaselineChunks.delete(fileId);
      this._uriToFileId.delete(uri);
      this._fileIdToUri.delete(fileId);
    }
    const root = this.documentRoots.get(uri);
    if (root) {
      this.rootSourceCode.delete(root);
      if (this.exports.dropRoot) {
        this.exports.dropRoot(root);
      }
    }
    this.documentRoots.delete(uri);
    this.documentVersions.delete(uri);
    if (this.lastAstRoot === root) {
      this.lastAstRoot = 0;
    }
    if (this._lastInputBufferUri === uri) {
      this._lastInputBufferUri = undefined;
      this._lastInputBufferLength = 0;
    }
    this._childTailCache.clear();
    // Trigger 3: Document lifecycle event (cleanup on close)
    this.scheduleCompaction(true);
    this.uriSourceCode.delete(uri);
  }
  isCharOffsetKernel() {
    return Boolean(
      this.exports?.lsp_isCharOffsetKernel &&
      this.exports.lsp_isCharOffsetKernel(),
    );
  }
  /**
   * Loads document text into the WASM input buffer without triggering a parse.
   * This ensures that subsequent calls to `getDiagnostics`, `getSemanticTokens`, or CST inspection
   * read the correct source characters even if another document was parsed in the interim.
   */
  loadSource(text) {
    const getInputBuf =
      this.exports.getInputBuffer || this.exports.lsp_getInputBuffer;
    if (!getInputBuf) return;
    const lenBytes = text.length * 2;
    const textPtr = this.exports.ensureInputBuffer
      ? this.exports.ensureInputBuffer(lenBytes)
      : getInputBuf();
    const memArray16 = this._u16();
    const base16 = textPtr >>> 1;
    for (let i = 0; i < text.length; i++) {
      memArray16[base16 + i] = text.charCodeAt(i);
    }
    this._inputEncoding = 1;
    const inputLen = this.isCharOffsetKernel() ? text.length : lenBytes;
    if (this.exports.lsp_setInputEncoding) this.exports.lsp_setInputEncoding(1);
    else if (this.exports.setInputEncoding) this.exports.setInputEncoding(1);
    if (this.exports.lsp_setInputLength)
      this.exports.lsp_setInputLength(inputLen);
    else if (this.exports.setInputLength) this.exports.setInputLength(inputLen);
    this.currentInputLength = text.length;
    this._cachedLineStarts = null;
    this._lastInputBufferUri = undefined;
    this._lastInputBufferLength = 0;
  }
  /**
   * Returns all active document roots across open files in the workspace.
   */
  getAllDocumentRoots() {
    const roots = Array.from(this.documentRoots.values()).filter((r) => r > 0);
    if (roots.length === 0 && this.lastAstRoot > 0)
      roots.push(this.lastAstRoot);
    return roots;
  }
  /**
   * Schedules a generational sweep/compaction pass.
   * Trigger 1: Quiescence / Idle Timer (1500ms debounce).
   */
  scheduleCompaction(immediate = false) {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    if (immediate) {
      this.gcCompact();
      return;
    }
    if (typeof setTimeout === "function") {
      const handle = setTimeout(() => {
        this._idleTimer = null;
        this.gcCompact();
      }, 1500);
      handle.unref?.();
      this._idleTimer = handle;
    }
  }
  /**
   * Trigger 2: Checks if live allocated arena memory exceeds high-water mark quota.
   */
  checkMemoryQuota() {
    const allocatedBytes =
      typeof this.exports?.arena_getMemoryUsage === "function"
        ? this.exports.arena_getMemoryUsage()
        : (this.wasmMemory?.buffer?.byteLength ?? 0);
    if (allocatedBytes >= this._maxMemoryQuotaBytes) {
      this.gcCompact();
    }
  }
  /**
   * Reclaims WASM slab arenas for closed/stale documents and resets parser
   * generations cleanly once all open document roots have been closed.
   */
  gcCompact() {
    for (const [uri, fileId] of Array.from(this._uriToFileId.entries())) {
      const root = this.documentRoots.get(uri) ?? 0;
      if (root === 0) {
        this.evictDocumentAst(fileId);
        this._docBaselineChunks.delete(fileId);
        this._uriToFileId.delete(uri);
        this._fileIdToUri.delete(fileId);
        this.uriSourceCode.delete(uri);
      }
    }
    if (this.documentRoots.size === 0 && this.lastAstRoot === 0) {
      if (this.exports.resetParser) {
        this.exports.resetParser();
      }
      this._cachedLineStarts = null;
      this._childTailCache.clear();
      this._lastInputBufferUri = undefined;
      this._lastInputBufferLength = 0;
    }
  }
  _readInputBufferString(memArray16, length) {
    if (length <= 0) return "";
    const parts = [];
    const CHUNK = 8192;
    for (let i = 0; i < length; i += CHUNK) {
      const end = Math.min(length, i + CHUNK);
      parts.push(String.fromCharCode(...memArray16.subarray(i, end)));
    }
    return parts.join("");
  }
  /** Resets the internal parser state and clears all cached data. */
  resetParser() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
    for (const fileId of this._uriToFileId.values()) {
      this.evictDocumentAst(fileId);
    }
    if (this.exports.lsp_clearDocuments) {
      this.exports.lsp_clearDocuments();
    }
    if (this.exports.resetParser) {
      this.exports.resetParser();
    }
    this.lastAstRoot = 0;
    this.documentRoots.clear();
    this.documentVersions.clear();
    this.rootSourceCode.clear();
    this.uriSourceCode.clear();
    this._docBaselineChunks.clear();
    this._uriToFileId.clear();
    this._fileIdToUri.clear();
    this._cachedLineStarts = null;
    this._childTailCache.clear();
    this._lastInputBufferUri = undefined;
    this._lastInputBufferLength = 0;
  }
  getInputEncoding() {
    return this._inputEncoding !== undefined
      ? this._inputEncoding
      : this.exports.lsp_getInputEncoding
        ? this.exports.lsp_getInputEncoding()
        : 1;
  }
  setParserConfig(
    enableBranchA1,
    enableBranchB,
    enableBranchC,
    enableIslandMode = false,
    enableMultiFile = true,
  ) {
    if (this.exports.configEnableBranchA1) {
      this.exports.configEnableBranchA1.value = enableBranchA1 ? 1 : 0;
    }
    if (this.exports.configEnableBranchB) {
      this.exports.configEnableBranchB.value = enableBranchB ? 1 : 0;
    }
    if (this.exports.configEnableBranchC) {
      this.exports.configEnableBranchC.value = enableBranchC ? 1 : 0;
    }
    if (this.exports.configEnableIslandMode) {
      this.exports.configEnableIslandMode.value = enableIslandMode ? 1 : 0;
    }
    if (this.exports.configEnableMultiFile) {
      this.exports.configEnableMultiFile.value = enableMultiFile ? 1 : 0;
    }
  }
  /**
   * Applies a single incremental edit to the WASM memory buffer and triggers a reparse.
   *
   * @param changeText - The new text being inserted.
   * @param rangeOffset - The UTF-16 character offset where the edit begins.
   * @param rangeLength - The number of UTF-16 characters being replaced.
   * @param newTotalLength - The new total length of the document in UTF-16 characters.
   */
  parseIncremental(changeText, rangeOffset, rangeLength, newTotalLength, uri) {
    const getInputBuf =
      this.exports.getInputBuffer || this.exports.lsp_getInputBuffer;
    if (!this.exports.parse || !getInputBuf) return 0;
    // Multi-file safety: if the shared WASM input buffer currently holds another document's
    // text, reload this document's previous text before applying an in-place edit.
    if (uri && this._lastInputBufferUri !== uri) {
      const cachedSrc = this.uriSourceCode.get(uri);
      if (cachedSrc !== undefined) {
        this.loadSource(cachedSrc);
      }
    }
    // Invalidate cached line starts on every edit.
    // The full rescan in getLineStarts() is O(N) but runs lazily once per edit.
    this._cachedLineStarts = null;
    this._childTailCache.clear(); // Invalidate tail pointers on edit
    this.currentInputLength = newTotalLength;
    this._lastInputBufferUri = uri;
    this._lastInputBufferLength = Math.max(0, newTotalLength);
    if (this.exports.abortSuspend) this.exports.abortSuspend();
    const lenBytes = newTotalLength * 2;
    const prevAstRoot = this.getDocumentRoot(uri);
    if (prevAstRoot > 0 && this.exports.lsp_computeNodeMerkleHash) {
      this.exports.lsp_computeNodeMerkleHash(prevAstRoot);
    }
    // Fast path for empty input (e.g., clearing the editor)
    if (newTotalLength <= 0) {
      this._inputEncoding = 1;
      if (this.exports.lsp_setInputEncoding)
        this.exports.lsp_setInputEncoding(1);
      if (this.exports.lsp_setInputLength) this.exports.lsp_setInputLength(0);
      const newAstRoot = this.exports.parse(0, 0, 0, 0);
      this.lastAstRoot = newAstRoot;
      if (uri) {
        this.setDocumentRoot(uri, newAstRoot);
        this.uriSourceCode.set(uri, "");
      }
      if (this.astListeners && this.astListeners.length > 0) {
        for (const listener of this.astListeners) {
          this.walkAstDiff(prevAstRoot, newAstRoot, listener);
        }
      }
      this.scheduleCompaction(false);
      this._cachedLineStarts = new Uint32Array([0]);
      return newAstRoot;
    }
    const oldTotalLength = newTotalLength + rangeLength - changeText.length;
    const oldTextPtr = getInputBuf();
    const maxLen = Math.max(oldTotalLength, newTotalLength);
    const lenBytesAlloc = maxLen * 2;
    const textPtr = this.exports.ensureInputBuffer
      ? this.exports.ensureInputBuffer(lenBytesAlloc)
      : oldTextPtr;
    // `ensureInputBuffer` preserves existing input bytes across buffer reallocation before freeing the old buffer.
    const memArray16 = new Uint16Array(this.wasmMemory.buffer, textPtr, maxLen);
    if (changeText.length !== rangeLength) {
      const sourceIndex = rangeOffset + rangeLength;
      const targetIndex = rangeOffset + changeText.length;
      const count = newTotalLength - targetIndex;
      if (count > 0) {
        memArray16.copyWithin(targetIndex, sourceIndex, sourceIndex + count);
      }
    }
    for (let i = 0; i < changeText.length; i++) {
      memArray16[rangeOffset + i] = changeText.charCodeAt(i);
    }
    if (newTotalLength < maxLen) {
      memArray16.fill(0, newTotalLength, maxLen);
    }
    if (uri) {
      const prevSrc = this.uriSourceCode.get(uri);
      if (prevSrc !== undefined && prevSrc.length === oldTotalLength) {
        this.uriSourceCode.set(
          uri,
          prevSrc.slice(0, rangeOffset) +
            changeText +
            prevSrc.slice(rangeOffset + rangeLength),
        );
      } else {
        this.uriSourceCode.set(
          uri,
          this._readInputBufferString(memArray16, newTotalLength),
        );
      }
    }
    this._inputEncoding = 1;
    const div = this.getEncodingDiv();
    const inputLen = this.isCharOffsetKernel() ? newTotalLength : lenBytes;
    if (this.exports.lsp_setInputEncoding) this.exports.lsp_setInputEncoding(1);
    else if (this.exports.setInputEncoding) this.exports.setInputEncoding(1);
    if (this.exports.lsp_setInputLength)
      this.exports.lsp_setInputLength(inputLen);
    else if (this.exports.setInputLength) this.exports.setInputLength(inputLen);
    let editStart = rangeOffset * div;
    let editOldEnd = (rangeOffset + rangeLength) * div;
    let editNewEnd = (rangeOffset + changeText.length) * div;
    let baseRoot = prevAstRoot;
    if (
      baseRoot === 0 ||
      (editStart === 0 && editOldEnd === 0 && editNewEnd === 0)
    ) {
      baseRoot = 0; // Force full reparse internally if offsets are zeroed or initial parse
      editStart = 0;
      editOldEnd = 0;
      editNewEnd = 0;
    }
    const fileId = uri ? this.getFileId(uri) : 0;
    let effectivePrevRoot = prevAstRoot;
    if (fileId !== 0 && this._compactDocumentBeforeReparse(fileId, uri)) {
      baseRoot = 0;
      effectivePrevRoot = 0;
      editStart = 0;
      editOldEnd = 0;
      editNewEnd = 0;
    }
    if (fileId !== 0 && this.exports.setAllocDocument) {
      this.exports.setAllocDocument(fileId);
    }
    let newAstRoot = 0;
    try {
      newAstRoot = this.exports.parse(
        baseRoot,
        editStart,
        editOldEnd,
        editNewEnd,
      );
    } finally {
      if (fileId !== 0 && this.exports.setAllocDocument) {
        this.exports.setAllocDocument(0);
      }
    }
    if (this.astListeners && this.astListeners.length > 0) {
      for (const listener of this.astListeners) {
        this.walkAstDiff(effectivePrevRoot, newAstRoot, listener);
      }
    }
    const isCatastrophic = this.exports.lsp_isCatastrophicError
      ? this.exports.lsp_isCatastrophicError()
      : false;
    if (isCatastrophic) {
      this.lastAstRoot = 0;
      if (uri) this.setDocumentRoot(uri, 0);
    } else {
      this.lastAstRoot = newAstRoot;
      if (uri) this.setDocumentRoot(uri, newAstRoot);
      this.rootSourceCode.delete(newAstRoot);
      if (baseRoot === 0 && newAstRoot > 0 && fileId !== 0) {
        this._recordDocBaselineChunks(fileId);
      }
    }
    // Trigger 2: Check memory quota after parse
    this.checkMemoryQuota();
    // Trigger 1: Schedule idle compaction
    this.scheduleCompaction(false);
    return newAstRoot;
  }
  _hasTopLevelErrors(astRoot) {
    if (astRoot === 0) return false;
    const mem32 = this._u32();
    const rootW0 = mem32[astRoot >>> 2];
    const rootFlags = rootW0 >>> 16;
    if ((rootFlags & (128 | 256)) !== 0) return true;
    let childPtr = _readNodeFirstChild(mem32, astRoot);
    while (childPtr !== 0) {
      const cFlags = mem32[childPtr >>> 2] >>> 16;
      if ((cFlags & (128 | 256)) !== 0) return true;
      childPtr = _readNodeNextSibling(mem32, childPtr);
    }
    return false;
  }
  /**
   * Applies a batch of incremental edits to the WASM memory buffer, coalescing the bounding box
   * and triggering a single reparse to minimize overhead.
   */
  parseIncrementalBatch(edits, newTotalLength, uri) {
    const getInputBuf =
      this.exports.getInputBuffer || this.exports.lsp_getInputBuffer;
    if (!this.exports.parse || !getInputBuf) return 0;
    if (!edits || edits.length === 0) return this.getDocumentRoot(uri);
    if (uri && this._lastInputBufferUri !== uri) {
      const cachedSrc = this.uriSourceCode.get(uri);
      if (cachedSrc !== undefined) {
        this.loadSource(cachedSrc);
      }
    }
    this._cachedLineStarts = null;
    this._childTailCache.clear();
    // First, compute the bounding box of all edits in original coordinates
    let minOrigStart = Infinity;
    let maxOrigEnd = -Infinity;
    let netDelta = 0;
    for (const edit of edits) {
      const origStart = edit.rangeOffset;
      const origEnd = edit.rangeOffset + edit.rangeLength;
      if (origStart < minOrigStart) minOrigStart = origStart;
      if (origEnd > maxOrigEnd) maxOrigEnd = origEnd;
      netDelta += edit.text.length - edit.rangeLength;
    }
    if (minOrigStart === Infinity) minOrigStart = 0;
    const oldTotalLength =
      this.currentInputLength > 0
        ? this.currentInputLength
        : newTotalLength - netDelta;
    const prevAstRoot = this.getDocumentRoot(uri);
    if (prevAstRoot > 0 && this.exports.lsp_computeNodeMerkleHash) {
      this.exports.lsp_computeNodeMerkleHash(prevAstRoot);
    }
    if (newTotalLength <= 0) {
      this._inputEncoding = 1;
      if (this.exports.lsp_setInputEncoding)
        this.exports.lsp_setInputEncoding(1);
      if (this.exports.lsp_setInputLength) this.exports.lsp_setInputLength(0);
      const newAstRoot = this.exports.parse(0, 0, 0, 0);
      this.lastAstRoot = newAstRoot;
      if (uri) {
        this.setDocumentRoot(uri, newAstRoot);
        this.uriSourceCode.set(uri, "");
      }
      if (this.astListeners && this.astListeners.length > 0) {
        for (const listener of this.astListeners) {
          this.walkAstDiff(prevAstRoot, newAstRoot, listener);
        }
      }
      this.scheduleCompaction(false);
      this._cachedLineStarts = new Uint32Array([0]);
      this.currentInputLength = 0;
      return newAstRoot;
    }
    if (this.exports.abortSuspend) this.exports.abortSuspend();
    const lenBytes = newTotalLength * 2;
    const oldTextPtr = this.exports.getInputBuffer();
    const maxLen = Math.max(oldTotalLength, newTotalLength);
    const lenBytesAlloc = maxLen * 2;
    const textPtr = this.exports.ensureInputBuffer
      ? this.exports.ensureInputBuffer(lenBytesAlloc)
      : oldTextPtr;
    // `ensureInputBuffer` preserves existing input bytes across reallocation before freeing the old buffer.
    const memArray16 = new Uint16Array(this.wasmMemory.buffer, textPtr, maxLen);
    // Sort edits in descending order so mutations at higher offsets do not shift lower offsets
    const sortedEdits = edits
      .slice()
      .sort((a, b) => b.rangeOffset - a.rangeOffset);
    let currentLen = oldTotalLength;
    for (const edit of sortedEdits) {
      if (edit.text.length !== edit.rangeLength) {
        const sourceIndex = edit.rangeOffset + edit.rangeLength;
        const targetIndex = edit.rangeOffset + edit.text.length;
        const count = currentLen - sourceIndex;
        if (count > 0) {
          memArray16.copyWithin(targetIndex, sourceIndex, sourceIndex + count);
        }
      }
      for (let i = 0; i < edit.text.length; i++) {
        memArray16[edit.rangeOffset + i] = edit.text.charCodeAt(i);
      }
      currentLen = currentLen - edit.rangeLength + edit.text.length;
    }
    if (newTotalLength < maxLen) {
      memArray16.fill(0, newTotalLength, maxLen);
    }
    if (uri) {
      const prevSrc = this.uriSourceCode.get(uri);
      if (prevSrc !== undefined && prevSrc.length === oldTotalLength) {
        let updatedSrc = prevSrc;
        for (const edit of sortedEdits) {
          updatedSrc =
            updatedSrc.slice(0, edit.rangeOffset) +
            edit.text +
            updatedSrc.slice(edit.rangeOffset + edit.rangeLength);
        }
        this.uriSourceCode.set(uri, updatedSrc);
      } else {
        this.uriSourceCode.set(
          uri,
          this._readInputBufferString(memArray16, newTotalLength),
        );
      }
    }
    this._cachedLineStarts = null;
    this.currentInputLength = newTotalLength;
    this._lastInputBufferUri = uri;
    this._lastInputBufferLength = Math.max(0, newTotalLength);
    this._inputEncoding = 1;
    const div = this.getEncodingDiv();
    const inputLen = this.isCharOffsetKernel() ? newTotalLength : lenBytes;
    if (this.exports.lsp_setInputEncoding) this.exports.lsp_setInputEncoding(1);
    else if (this.exports.setInputEncoding) this.exports.setInputEncoding(1);
    if (this.exports.lsp_setInputLength)
      this.exports.lsp_setInputLength(inputLen);
    else if (this.exports.setInputLength) this.exports.setInputLength(inputLen);
    const maxNewEnd = maxOrigEnd + netDelta;
    let editStartByte = minOrigStart * div;
    let editOldEndByte = maxOrigEnd * div;
    let editNewEndByte = maxNewEnd * div;
    let baseRoot = prevAstRoot;
    if (
      baseRoot === 0 ||
      (editStartByte === 0 && editOldEndByte === 0 && editNewEndByte === 0)
    ) {
      baseRoot = 0;
      editStartByte = 0;
      editOldEndByte = 0;
      editNewEndByte = 0;
    }
    const fileId = uri ? this.getFileId(uri) : 0;
    let effectivePrevRoot = prevAstRoot;
    if (fileId !== 0 && this._compactDocumentBeforeReparse(fileId, uri)) {
      baseRoot = 0;
      effectivePrevRoot = 0;
      editStartByte = 0;
      editOldEndByte = 0;
      editNewEndByte = 0;
    }
    if (fileId !== 0 && this.exports.setAllocDocument) {
      this.exports.setAllocDocument(fileId);
    }
    let newAstRoot = 0;
    try {
      newAstRoot = this.exports.parse(
        baseRoot,
        editStartByte,
        editOldEndByte,
        editNewEndByte,
      );
    } finally {
      if (fileId !== 0 && this.exports.setAllocDocument) {
        this.exports.setAllocDocument(0);
      }
    }
    if (this.astListeners && this.astListeners.length > 0) {
      for (const listener of this.astListeners) {
        this.walkAstDiff(effectivePrevRoot, newAstRoot, listener);
      }
    }
    const isCatastrophic = this.exports.lsp_isCatastrophicError
      ? this.exports.lsp_isCatastrophicError()
      : false;
    if (isCatastrophic) {
      this.lastAstRoot = 0;
      if (uri) this.setDocumentRoot(uri, 0);
    } else {
      this.lastAstRoot = newAstRoot;
      if (uri) this.setDocumentRoot(uri, newAstRoot);
      this.rootSourceCode.delete(newAstRoot);
      if (baseRoot === 0 && newAstRoot > 0 && fileId !== 0) {
        this._recordDocBaselineChunks(fileId);
      }
    }
    this.checkMemoryQuota();
    this.scheduleCompaction(false);
    return newAstRoot;
  }
  /**
   * Incrementally patches the lineStarts array after an edit.
   * Instead of rescanning the entire buffer (O(N)), this:
   * 1. Keeps line starts before the edit unchanged
   * 2. Removes line starts within the deleted range
   * 3. Inserts new line starts for newlines in the inserted text
   * 4. Shifts line starts after the edit by the byte delta
   * Complexity: O(edit_size + affected_lines), typically O(1) for single-char edits.
   */
  _updateLineStarts(old, rangeOffset, rangeLength, changeText) {
    const div = this.getEncodingDiv();
    const editStartByte = rangeOffset * div;
    const editOldEndByte = (rangeOffset + rangeLength) * div;
    const editNewEndByte = (rangeOffset + changeText.length) * div;
    const delta = editNewEndByte - editOldEndByte;
    // Find two split points in the old lineStarts array:
    // prefixEnd:  first index where old[i] > editStartByte (entries IN or AFTER the edit zone)
    // suffixStart: first index where old[i] > editOldEndByte (entries AFTER the deleted range)
    //
    // Entries [0, prefixEnd) are unchanged (before the edit).
    // Entries [prefixEnd, suffixStart) are removed (inside the deleted range).
    // Entries [suffixStart, old.length) are shifted by delta (after the edit).
    let prefixEnd = old.length;
    let suffixStart = old.length;
    for (let i = 0; i < old.length; i++) {
      if (old[i] > editStartByte && prefixEnd === old.length) {
        prefixEnd = i;
      }
      if (old[i] > editOldEndByte) {
        suffixStart = i;
        break;
      }
    }
    // If all entries are <= editStartByte, prefixEnd stays at old.length
    // and suffixStart stays at old.length (nothing to remove or shift).
    // Ensure prefixEnd <= suffixStart.
    if (prefixEnd > suffixStart) prefixEnd = suffixStart;
    // Count new newlines in changeText
    const newLineStarts = [];
    for (let i = 0; i < changeText.length; i++) {
      const c = changeText.charCodeAt(i);
      if (c === 13) {
        if (i + 1 < changeText.length && changeText.charCodeAt(i + 1) === 10) {
          newLineStarts.push((rangeOffset + i + 2) * div);
          i++; // Skip LF
        } else {
          newLineStarts.push((rangeOffset + i + 1) * div);
        }
      } else if (c === 10) {
        newLineStarts.push((rangeOffset + i + 1) * div);
      }
    }
    // Build the new array:
    // [0..prefixEnd) unchanged + newLineStarts + [suffixStart..end) shifted by delta
    const beforeCount = prefixEnd;
    const afterCount = old.length - suffixStart;
    const result = new Uint32Array(
      beforeCount + newLineStarts.length + afterCount,
    );
    // Copy unchanged prefix
    for (let i = 0; i < beforeCount; i++) {
      result[i] = old[i];
    }
    // Insert new line starts from the inserted text
    for (let i = 0; i < newLineStarts.length; i++) {
      result[beforeCount + i] = newLineStarts[i];
    }
    // Copy and shift suffix
    const writeStart = beforeCount + newLineStarts.length;
    for (let i = 0; i < afterCount; i++) {
      result[writeStart + i] = old[suffixStart + i] + delta;
    }
    return result;
  }
  /**
   * Scans the current WASM input buffer and calculates all line start offsets.
   * This is cached and only recalculated when the cache is invalidated by edits.
   */
  getLineStarts() {
    if (this._cachedLineStarts) return this._cachedLineStarts;
    if (this.isCharOffsetKernel()) {
      const lenChars =
        this.currentInputLength > 0
          ? this.currentInputLength
          : (this.exports.inputLength?.value ?? this.exports.inputLength ?? 0);
      const starts = [0];
      const getInputBuf =
        this.exports.getInputBuffer || this.exports.lsp_getInputBuffer;
      const inputBufPtr = getInputBuf ? getInputBuf() : 0;
      if (inputBufPtr > 0 && lenChars > 0) {
        const textBuffer = new Uint16Array(
          this.wasmMemory.buffer,
          inputBufPtr,
          lenChars,
        );
        for (let i = 0; i < lenChars; i++) {
          const c = textBuffer[i];
          if (c === 13) {
            if (i + 1 < lenChars && textBuffer[i + 1] === 10) {
              starts.push(i + 2);
              i++;
            } else {
              starts.push(i + 1);
            }
          } else if (c === 10) {
            starts.push(i + 1);
          }
        }
      }
      const lineStarts = new Uint32Array(starts);
      this._cachedLineStarts = lineStarts;
      return lineStarts;
    }
    const encoding = this.getInputEncoding();
    let lenBytes = this.currentInputLength;
    if (
      encoding === InputEncoding.UTF16LE ||
      encoding === InputEncoding.UTF16BE
    )
      lenBytes *= 2;
    else if (
      encoding === InputEncoding.UTF32LE ||
      encoding === InputEncoding.UTF32BE
    )
      lenBytes *= 4;
    if (this.currentInputLength === 0) {
      lenBytes =
        this.exports.inputLength?.value ?? this.exports.inputLength ?? 0;
    }
    const starts = [0];
    const getInputBuf =
      this.exports.getInputBuffer || this.exports.lsp_getInputBuffer;
    const inputBufPtr = getInputBuf ? getInputBuf() : 0;
    if (encoding === InputEncoding.UTF8) {
      const lenChars = lenBytes;
      const textBuffer = new Uint8Array(
        this.wasmMemory.buffer,
        inputBufPtr,
        lenChars,
      );
      for (let i = 0; i < lenChars; i++) {
        const c = textBuffer[i];
        if (c === 13) {
          if (i + 1 < lenChars && textBuffer[i + 1] === 10) {
            starts.push(i + 2);
            i++;
          } else {
            starts.push(i + 1);
          }
        } else if (c === 10) {
          starts.push(i + 1);
        }
      }
    } else if (encoding === InputEncoding.UTF16BE) {
      const lenChars = lenBytes / 2;
      const view = new DataView(this.wasmMemory.buffer, inputBufPtr, lenBytes);
      for (let i = 0; i < lenChars; i++) {
        const c = view.getUint16(i * 2, false);
        if (c === 13) {
          if (i + 1 < lenChars && view.getUint16((i + 1) * 2, false) === 10) {
            starts.push((i + 2) * 2);
            i++;
          } else {
            starts.push((i + 1) * 2);
          }
        } else if (c === 10) {
          starts.push((i + 1) * 2);
        }
      }
    } else if (encoding === InputEncoding.UTF32LE) {
      const lenChars = lenBytes / 4;
      const textBuffer = new Uint32Array(
        this.wasmMemory.buffer,
        inputBufPtr,
        lenChars,
      );
      for (let i = 0; i < lenChars; i++) {
        const c = textBuffer[i];
        if (c === 13) {
          if (i + 1 < lenChars && textBuffer[i + 1] === 10) {
            starts.push((i + 2) * 4);
            i++;
          } else {
            starts.push((i + 1) * 4);
          }
        } else if (c === 10) {
          starts.push((i + 1) * 4);
        }
      }
    } else if (encoding === InputEncoding.UTF32BE) {
      const lenChars = lenBytes / 4;
      const view = new DataView(this.wasmMemory.buffer, inputBufPtr, lenBytes);
      for (let i = 0; i < lenChars; i++) {
        const c = view.getUint32(i * 4, false);
        if (c === 13) {
          if (i + 1 < lenChars && view.getUint32((i + 1) * 4, false) === 10) {
            starts.push((i + 2) * 4);
            i++;
          } else {
            starts.push((i + 1) * 4);
          }
        } else if (c === 10) {
          starts.push((i + 1) * 4);
        }
      }
    } else {
      const lenChars = lenBytes / 2;
      const textBuffer = new Uint16Array(
        this.wasmMemory.buffer,
        inputBufPtr,
        lenChars,
      );
      for (let i = 0; i < lenChars; i++) {
        const c = textBuffer[i];
        if (c === 13) {
          if (i + 1 < lenChars && textBuffer[i + 1] === 10) {
            starts.push((i + 2) * 2);
            i++;
          } else {
            starts.push((i + 1) * 2);
          }
        } else if (c === 10) {
          starts.push((i + 1) * 2);
        }
      }
    }
    const lineStarts = new Uint32Array(starts);
    this._cachedLineStarts = lineStarts;
    return lineStarts;
  }
  /**
   * Performs a binary search on the cached line starts to map a linear offset
   * to a line and character position (LSP format).
   */
  offsetToPos(offset, lineStarts) {
    let low = 0;
    let high = lineStarts.length - 1;
    let line = 0;
    while (low <= high) {
      let mid = (low + high) >> 1;
      if (lineStarts[mid] <= offset) {
        line = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const charDiv = this.getEncodingDiv();
    const charOffset = Math.floor((offset - lineStarts[line]) / charDiv);
    return { line, character: charOffset };
  }
  /**
   * Maps a line and character position to a linear offset.
   */
  posToOffset(line, character, lineStarts) {
    const charMult = this.getEncodingDiv();
    if (line < lineStarts.length) {
      return lineStarts[line] + character * charMult;
    }
    return lineStarts.length > 0
      ? lineStarts[lineStarts.length - 1] + character * charMult
      : character * charMult;
  }
  /**
   * Retrieves syntax and semantic diagnostics from the WASM parser.
   *
   * This bridges the gap between the compact struct-of-arrays representation
   * returned by WASM and the object-oriented LSP `Diagnostic` array.
   * Complex diagnostics with contextual formatting strings (e.g. "Expected '}' but got {0}")
   * are resolved by extracting the underlying text from the source buffer.
   */
  getDiagnostics(astRoot, rangeStart = 0, rangeEnd = 0, sourceCode) {
    if (sourceCode !== undefined && typeof sourceCode === "string") {
      this.loadSource(sourceCode);
    } else if (this.rootSourceCode.has(astRoot)) {
      this.loadSource(this.rootSourceCode.get(astRoot));
    }
    this._lastDiagBinaryLength = 0;
    const lineStarts = this.getLineStarts();
    const encoding =
      typeof this.getInputEncoding === "function" ? this.getInputEncoding() : 1;
    const isCharKernel = this.isCharOffsetKernel();
    const encStep = this.getEncodingDiv();
    const rawUnitBytes = isCharKernel ? 2 : 1;
    const rStartByte = rangeStart * encStep;
    const rEndByte = Math.max(rangeEnd, rangeStart + 1) * encStep;
    const numElements =
      rangeEnd > 0 && typeof this.exports.lsp_getDiagnosticsRange === "function"
        ? this.exports.lsp_getDiagnosticsRange(astRoot, rStartByte, rEndByte)
        : this.exports.lsp_getDiagnostics(astRoot);
    const diags = [];
    if (numElements === 0 || !this.exports.lsp_getBinaryBuffer) return diags;
    let memory = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    const extractTokenText = (start, end) => {
      const lenUnits = this.exports.inputLength
        ? typeof this.exports.inputLength.value === "number"
          ? this.exports.inputLength.value
          : Number(this.exports.inputLength) || 0
        : 0;
      const inputBufPtr = this.exports.getInputBuffer
        ? this.exports.getInputBuffer()
        : this.exports.lsp_getInputBuffer
          ? this.exports.lsp_getInputBuffer()
          : 0;
      if (inputBufPtr > 0 && start < lenUnits) {
        const actualEnd =
          end > start
            ? Math.min(end, lenUnits)
            : Math.min(start + encStep * 32, lenUnits);
        const sliceLenBytes = (actualEnd - start) * rawUnitBytes;
        const startByteOff = start * rawUnitBytes;
        if (sliceLenBytes > 0) {
          const slice = new Uint8Array(
            this.wasmMemory.buffer,
            inputBufPtr + startByteOff,
            sliceLenBytes,
          );
          let text = "";
          if (encoding === 1) {
            text = new TextDecoder("utf-16le").decode(slice);
          } else if (encoding === 2) {
            text = new TextDecoder("utf-16be").decode(slice);
          } else if (encoding === 3 || encoding === 4) {
            const view = new DataView(
              this.wasmMemory.buffer,
              inputBufPtr + startByteOff,
              sliceLenBytes,
            );
            const cps = [];
            for (let k = 0; k + 3 < sliceLenBytes; k += 4) {
              cps.push(view.getUint32(k, encoding === 3));
            }
            text = String.fromCodePoint(...cps);
          } else {
            text = new TextDecoder("utf-8").decode(slice);
          }
          text = text.trim();
          if (text.length > 0) {
            return text.split(/\s+/)[0] ?? "";
          }
        }
      }
      return "";
    };
    // Pre-calculate needed nodePtr offsets for semantic/dataflow lints that lack byte ranges or need context interpolation.
    // Syntax errors already have precise byte ranges from WASM and do not require AST traversal.
    const isPotentialNodePtr = (p) =>
      p >= 64 && (p & 3) === 0 && p >>> 2 < memory.length - 4;
    const requiredNodePtrs = new Set();
    for (let i = 0; i < numElements * 7; i += 7) {
      const lintId = memory[(dirPtr >> 2) + i + 2];
      if (lintId > 0) {
        const arg0 = memory[(dirPtr >> 2) + i + 3];
        const arg1 = memory[(dirPtr >> 2) + i + 4];
        const arg2 = memory[(dirPtr >> 2) + i + 5];
        const arg3 = memory[(dirPtr >> 2) + i + 6];
        if (isPotentialNodePtr(arg0)) requiredNodePtrs.add(arg0);
        if (isPotentialNodePtr(arg1)) requiredNodePtrs.add(arg1);
        if (isPotentialNodePtr(arg2)) requiredNodePtrs.add(arg2);
        if (isPotentialNodePtr(arg3)) requiredNodePtrs.add(arg3);
      }
    }
    const offsetCache = new Map();
    if (requiredNodePtrs.size > 0 && astRoot) {
      let stackPtrs = new Uint32Array(50000);
      let stackOffsets = new Uint32Array(50000);
      let stackTop = 0;
      const getNodePad = (ptr) => {
        if (this.exports.lsp_getNodeLeadingPad) {
          return this.exports.lsp_getNodeLeadingPad(ptr);
        }
        if (this.exports.getNodeLeadingPad) {
          return this.exports.getNodeLeadingPad(ptr);
        }
        return _readNodePadding(memory, ptr);
      };
      const getNodeLen = (ptr) => {
        return _readNodeByteLength(memory, ptr);
      };
      stackPtrs[0] = astRoot;
      stackOffsets[0] = getNodePad(astRoot);
      stackTop = 1;
      let iterations = 0;
      while (stackTop > 0 && ++iterations < 2000000) {
        stackTop--;
        const current = stackPtrs[stackTop];
        const nodeStart = stackOffsets[stackTop];
        if (requiredNodePtrs.has(current)) {
          offsetCache.set(current, nodeStart);
          requiredNodePtrs.delete(current);
          if (requiredNodePtrs.size === 0) break;
        }
        const child = _readNodeFirstChild(memory, current);
        if (child !== 0) {
          let childCount = 0;
          let c = child;
          while (c !== 0 && childCount < 200000) {
            childCount++;
            c = _readNodeNextSibling(memory, c);
          }
          if (stackTop + childCount >= stackPtrs.length) {
            let newCap = stackPtrs.length * 2;
            while (newCap <= stackTop + childCount) newCap *= 2;
            const nextPtrs = new Uint32Array(newCap);
            const nextOffsets = new Uint32Array(newCap);
            nextPtrs.set(stackPtrs);
            nextOffsets.set(stackOffsets);
            stackPtrs = nextPtrs;
            stackOffsets = nextOffsets;
          }
          {
            let currOffset = nodeStart;
            let _consumedInParent = 0;
            let idx = 0;
            c = child;
            while (c !== 0 && idx < childCount) {
              const cPad = getNodePad(c);
              const cLen = getNodeLen(c);
              if (idx > 0) {
                currOffset += cPad;
              }
              const childStart = currOffset;
              const slot = stackTop + (childCount - 1 - idx);
              stackPtrs[slot] = c;
              stackOffsets[slot] = childStart;
              currOffset = childStart + cLen;
              _consumedInParent += cLen;
              idx++;
              c = _readNodeNextSibling(memory, c);
            }
            stackTop += childCount;
          }
        }
      }
    }
    const numWords = numElements * 7;
    const diagRecords = new Uint32Array(numWords);
    diagRecords.set(new Uint32Array(this.wasmMemory.buffer, dirPtr, numWords));
    for (let i = 0; i < numWords; i += 7) {
      let startByte = diagRecords[i];
      let endByte = diagRecords[i + 1];
      const lintId = diagRecords[i + 2];
      const arg0 = diagRecords[i + 3];
      const arg1 = diagRecords[i + 4];
      const arg2 = diagRecords[i + 5];
      const arg3 = diagRecords[i + 6];
      if (lintId > 0 && startByte === 0 && endByte === 0 && arg0 > 0) {
        let nodeStart = offsetCache.get(arg0);
        if (nodeStart === undefined && this.exports.lsp_findNodeOffset) {
          try {
            const off = this.exports.lsp_findNodeOffset(astRoot, arg0, 0);
            if (off >= 0) {
              nodeStart = off;
              offsetCache.set(arg0, off);
            }
          } catch (_e) {}
        }
        if (nodeStart !== undefined) {
          startByte = nodeStart;
          const mem32 = this._u32();
          const nodeLen = _readNodeByteLength(mem32, arg0);
          endByte = startByte + (nodeLen > 0 ? nodeLen : encStep);
        }
      }
      const rawLintId = lintId & 0x7fff;
      let msg =
        lintId > 0 && lintId < 0x8000
          ? `Linter Rule ${lintId}`
          : "Syntax Error";
      let severity = lintId > 0 && lintId < 0x8000 ? 2 : 1; // 1 = Error (Syntax), 2 = Warning (Linter)
      let codeStr = lintId > 0 && lintId < 0x8000 ? lintId : undefined;
      let expectedTokensList = undefined;
      if (rawLintId === 0x7ffe) {
        msg = "Too many diagnostics; remaining diagnostics omitted";
        severity = 2; // Warning
      } else if (rawLintId === 0) {
        const formatSyntaxTokenName = (rawId, fallbackName) => {
          let name =
            fallbackName ??
            ((this.syntaxNames && this.syntaxNames[rawId]) ||
              (rawId >= 32 && rawId <= 126
                ? String.fromCharCode(rawId)
                : rawId > 0
                  ? `token_${rawId}`
                  : ""));
          if (name.startsWith("T_")) name = name.substring(2);
          if (name.startsWith('"') && name.endsWith('"')) {
            name = name.substring(1, name.length - 1);
          }
          if (name.startsWith("/") && name.endsWith("/")) {
            return describeRegexToken(name);
          }
          if (name.startsWith("token_")) return "token";
          return name;
        };
        let rawArg1 = arg1 & 0x7fff;
        let firstTokLen = arg1 >>> 16;
        let tokEndByte =
          firstTokLen > 0 && startByte + firstTokLen <= endByte
            ? startByte + firstTokLen
            : endByte;
        if (arg0 === 1 && rawArg1 > 0) {
          let symName = formatSyntaxTokenName(rawArg1);
          msg = `Syntax Error: Missing '${symName}'`;
          expectedTokensList = [symName];
        } else if (arg0 === 3 && rawArg1 > 0) {
          const extracted = extractTokenText(startByte, tokEndByte);
          let kwName = formatSyntaxTokenName(rawArg1);
          msg = extracted
            ? `Syntax Error: Missing space after '${kwName}' in '${extracted}'`
            : `Syntax Error: Missing space after '${kwName}'`;
          expectedTokensList = [kwName];
        } else if (arg0 === 4 && rawArg1 > 0) {
          const extracted = extractTokenText(startByte, tokEndByte);
          let kwName = formatSyntaxTokenName(rawArg1);
          msg = extracted
            ? `Syntax Error: Unexpected '${extracted}', did you mean '${kwName}'?`
            : `Syntax Error: Expected '${kwName}'`;
          expectedTokensList = [kwName];
        } else if (arg0 === 5 && rawArg1 > 0) {
          const extracted = extractTokenText(startByte, tokEndByte);
          let expName = formatSyntaxTokenName(rawArg1);
          msg = extracted
            ? `Syntax Error: Mismatched closing delimiter '${extracted}', expected '${expName}'`
            : `Syntax Error: Expected '${expName}'`;
          expectedTokensList = [expName];
        } else if (arg0 === 6) {
          const extracted = extractTokenText(startByte, tokEndByte);
          let symName = extracted || formatSyntaxTokenName(rawArg1);
          msg = symName
            ? `Syntax Error: Unmatched closing delimiter '${symName}'`
            : "Syntax Error: Unmatched closing delimiter";
        } else if (arg0 === 2) {
          const extracted = extractTokenText(startByte, tokEndByte);
          let symName = extracted;
          if (!symName) {
            symName = formatSyntaxTokenName(rawArg1);
          } else if (symName.startsWith("/") && symName.endsWith("/")) {
            symName = formatSyntaxTokenName(rawArg1, symName);
          }
          let rawArg2 = arg2 >>> 0;
          let rawArg3 = arg3 & 0x7fff;
          const poolPtr = this.exports.lsp_getExpectedPool
            ? this.exports.lsp_getExpectedPool()
            : 0;
          let expectedStr = "";
          if (poolPtr > 0 && rawArg3 > 0) {
            const expTokenSlice = new Uint16Array(
              this.wasmMemory.buffer,
              poolPtr + rawArg2 * 2,
              rawArg3,
            );
            const expTokens = [];
            const seenExp = new Set();
            for (let k = 0; k < expTokenSlice.length; k++) {
              const tokId = expTokenSlice[k];
              if (tokId > 0) {
                const formatted = formatSyntaxTokenName(tokId);
                if (formatted && !seenExp.has(formatted)) {
                  seenExp.add(formatted);
                  expTokens.push(formatted);
                }
              }
            }
            const identIdx = expTokens.indexOf("identifier");
            if (identIdx > 0) {
              expTokens.splice(identIdx, 1);
              expTokens.unshift("identifier");
            }
            expectedTokensList = expTokens;
            const displayTokens = expTokens.filter((t) => t !== symName);
            if (displayTokens.length === 1) {
              expectedStr = `'${displayTokens[0]}'`;
            } else if (displayTokens.length === 2) {
              expectedStr = `'${displayTokens[0]}' or '${displayTokens[1]}'`;
            } else if (displayTokens.length >= 3 && displayTokens.length <= 6) {
              const allButLast = displayTokens
                .slice(0, -1)
                .map((t) => `'${t}'`)
                .join(", ");
              expectedStr = `${allButLast} or '${displayTokens[displayTokens.length - 1]}'`;
            } else if (displayTokens.length > 6) {
              const top5 = displayTokens
                .slice(0, 5)
                .map((t) => `'${t}'`)
                .join(", ");
              const remaining = displayTokens.length - 5;
              expectedStr = `${top5} or ${remaining} other${remaining > 1 ? "s" : ""}`;
            }
          } else {
            let expName1 = rawArg2 > 0 ? formatSyntaxTokenName(rawArg2) : "";
            let expName2 = rawArg3 > 0 ? formatSyntaxTokenName(rawArg3) : "";
            if (expName1 && expName2 && expName1 !== expName2) {
              expectedTokensList = [expName1, expName2];
              if (expName1 === symName) {
                expectedStr = `'${expName2}'`;
              } else if (expName2 === symName) {
                expectedStr = `'${expName1}'`;
              } else {
                expectedStr = `'${expName1}' or '${expName2}'`;
              }
            } else if (expName1 && expName1 !== symName) {
              expectedTokensList = [expName1];
              expectedStr = `'${expName1}'`;
            }
          }
          if (symName && expectedStr) {
            msg = `Syntax Error: Unexpected '${symName}', expected ${expectedStr}`;
          } else if (symName) {
            msg = `Syntax Error: Unexpected '${symName}'`;
          } else if (expectedStr) {
            msg = `Syntax Error: Expected ${expectedStr}`;
          } else {
            msg = "Syntax Error";
          }
        } else if (arg0 === 0) {
          let extracted = extractTokenText(startByte, tokEndByte);
          let rawArg2 = arg2 & 0x7fff;
          let expName1 = rawArg2 > 0 ? formatSyntaxTokenName(rawArg2) : "";
          let symName =
            extracted || (rawArg1 > 0 ? formatSyntaxTokenName(rawArg1) : "");
          if (expName1) {
            expectedTokensList = [expName1];
          }
          if (symName && expName1 && symName !== expName1) {
            msg = `Syntax Error: Unexpected '${symName}', expected '${expName1}'`;
          } else if (symName) {
            msg = `Syntax Error: Unexpected '${symName}'`;
          } else if (expName1) {
            msg = `Syntax Error: Expected '${expName1}'`;
          }
        }
      }
      if (rawLintId > 0) {
        const activeLintMessages = this.lintMessages || LINT_MESSAGES;
        const activeLintSeverities = this.lintSeverities || LINT_SEVERITIES;
        const key = activeLintMessages[lintId.toString()]
          ? lintId.toString()
          : activeLintMessages[rawLintId.toString()]
            ? rawLintId.toString()
            : null;
        if (lintId < 0x8000 && key !== null) {
          if (activeLintSeverities[key]) {
            severity = activeLintSeverities[key];
          }
          let msgVal = activeLintMessages[key];
          if (typeof msgVal === "function") {
            const lenUnits = this.exports.inputLength
              ? typeof this.exports.inputLength.value === "number"
                ? this.exports.inputLength.value
                : Number(this.exports.inputLength) || 0
              : 0;
            const inputBufPtr = this.exports.getInputBuffer
              ? this.exports.getInputBuffer()
              : this.exports.lsp_getInputBuffer
                ? this.exports.lsp_getInputBuffer()
                : 0;
            let chars = "";
            if (
              inputBufPtr > 0 &&
              startByte < lenUnits &&
              endByte <= lenUnits &&
              startByte <= endByte
            ) {
              const sliceLenBytes = (endByte - startByte) * rawUnitBytes;
              const startByteOff = startByte * rawUnitBytes;
              const slice = new Uint8Array(sliceLenBytes);
              slice.set(
                new Uint8Array(
                  this.wasmMemory.buffer,
                  inputBufPtr + startByteOff,
                  sliceLenBytes,
                ),
              );
              if (encoding === 1) {
                chars = new TextDecoder("utf-16le").decode(slice);
              } else if (encoding === 2) {
                chars = new TextDecoder("utf-16be").decode(slice);
              } else if (encoding === 3 || encoding === 4) {
                const view = new DataView(
                  slice.buffer,
                  slice.byteOffset,
                  slice.byteLength,
                );
                const cps = [];
                for (let k = 0; k + 3 < sliceLenBytes; k += 4) {
                  cps.push(view.getUint32(k, encoding === 3));
                }
                chars = String.fromCodePoint(...cps);
              } else {
                chars = new TextDecoder("utf-8").decode(slice);
              }
            }
            const bytesPerChar =
              encoding === InputEncoding.UTF16LE ||
              encoding === InputEncoding.UTF16BE
                ? 2
                : encoding === InputEncoding.UTF32LE ||
                    encoding === InputEncoding.UTF32BE
                  ? 4
                  : 1;
            const dummyTree = {
              _encoding: encoding,
              _encMult: encStep,
              sourceCode: {
                substring: (start, end) => {
                  const currentBuf = this.wasmMemory.buffer;
                  const inputPtr = this.exports.getInputBuffer
                    ? this.exports.getInputBuffer()
                    : this.exports.lsp_getInputBuffer
                      ? this.exports.lsp_getInputBuffer()
                      : 0;
                  const rawLen =
                    this.exports.inputLength &&
                    typeof this.exports.inputLength.value === "number"
                      ? this.exports.inputLength.value
                      : this.currentInputLength > 0
                        ? this.currentInputLength * encStep
                        : 0;
                  const totalLenUnits = Math.floor(rawLen / encStep);
                  if (
                    inputPtr > 0 &&
                    start >= 0 &&
                    end <= totalLenUnits &&
                    start <= end
                  ) {
                    const byteLen = (end - start) * bytesPerChar;
                    const u8 = new Uint8Array(byteLen);
                    u8.set(
                      new Uint8Array(
                        currentBuf,
                        inputPtr + start * bytesPerChar,
                        byteLen,
                      ),
                    );
                    if (encoding === 1) {
                      return new TextDecoder("utf-16le").decode(u8);
                    } else if (encoding === 2) {
                      return new TextDecoder("utf-16be").decode(u8);
                    } else if (encoding === 3 || encoding === 4) {
                      const view = new DataView(
                        u8.buffer,
                        u8.byteOffset,
                        u8.byteLength,
                      );
                      const cps = [];
                      for (let k = 0; k + 3 < byteLen; k += 4) {
                        cps.push(view.getUint32(k, encoding === 3));
                      }
                      return String.fromCodePoint(...cps);
                    }
                    return new TextDecoder("utf-8").decode(u8);
                  }
                  return "";
                },
              },
              mem32: memory,
              offsetToPoint: (o) => {
                const pos = this.offsetToPos(o, lineStarts);
                return { row: pos.line, column: pos.character };
              },
              facade: this,
            };
            const getSyntaxNodeForPtr = (ptr) => {
              const isAligned =
                ptr >= 64 && (ptr & 3) === 0 && ptr >>> 2 < memory.length - 4;
              if (!isAligned || !this.exports.getChildByFieldId) return null;
              let actualStart = -1;
              if (offsetCache.has(ptr)) {
                actualStart = offsetCache.get(ptr);
              } else if (this.exports.lsp_findNodeOffset) {
                try {
                  const off = this.exports.lsp_findNodeOffset(astRoot, ptr, 0);
                  memory = this._u32();
                  if (off >= 0) {
                    actualStart = off;
                    offsetCache.set(ptr, off);
                  }
                } catch (_e) {}
              }
              if (actualStart < 0) return null;
              const typeFlags = memory[ptr / 4];
              const typeId = typeFlags & 0xffff;
              const len = _readNodeByteLength(memory, ptr);
              return new SyntaxNode(
                dummyTree,
                ptr,
                actualStart,
                null,
                0,
                len,
                typeId,
              );
            };
            const createContext = (nodePtr, fallbackText) => {
              const syntaxNode = getSyntaxNodeForPtr(nodePtr);
              let text = fallbackText;
              if (syntaxNode) {
                text = dummyTree.sourceCode.substring(
                  syntaxNode.startIndex,
                  syntaxNode.endIndex,
                );
              }
              const isAstNode = syntaxNode !== null;
              const nodeText = isAstNode
                ? text
                : fallbackText !== ""
                  ? fallbackText
                  : nodePtr === 0
                    ? ""
                    : String(nodePtr);
              const resolveChildFieldText = (fieldName) => {
                if (syntaxNode) {
                  const cText = syntaxNode.childText(fieldName);
                  if (cText) return cText;
                }
                if (arg1 > 0 && nodePtr !== arg1) {
                  const ctxSyntaxNode = getSyntaxNodeForPtr(arg1);
                  if (ctxSyntaxNode) {
                    const cText = ctxSyntaxNode.childText(fieldName);
                    if (cText) return cText;
                  }
                }
                return "";
              };
              return new Proxy(
                {},
                {
                  get: (target, prop) => {
                    if (prop === "text") return nodeText;
                    if (prop === "field")
                      return (name) => resolveChildFieldText(name);
                    if (prop === "asNumber") return () => Number(nodePtr);
                    if (prop === "asSymbol")
                      return () =>
                        this.getStringFromPool(nodePtr) || String(nodePtr);
                    if (prop === "toString") return () => nodeText;
                    if (prop === "valueOf") return () => Number(nodePtr);
                    if (prop === "fields") {
                      return new Proxy(
                        {},
                        {
                          get: (_, fieldName) =>
                            resolveChildFieldText(fieldName),
                        },
                      );
                    }
                    if (typeof prop === "symbol") {
                      if (prop === Symbol.toPrimitive) {
                        return (hint) =>
                          hint === "number" ? Number(nodePtr) : nodeText;
                      }
                      return undefined;
                    }
                    const fieldVal = resolveChildFieldText(prop);
                    if (fieldVal) return fieldVal;
                    return "";
                  },
                },
              );
            };
            const ctxTarget = createContext(arg0, chars);
            const ctx1 = createContext(arg1, "");
            const ctx2 = createContext(arg2, "");
            const ctx3 = createContext(arg3, "");
            msg = msgVal(ctxTarget, ctx1, ctx2, ctx3);
          } else {
            msg = msgVal;
          }
          if (LINT_CODES[lintId.toString()] !== undefined) {
            codeStr = LINT_CODES[lintId.toString()];
          }
        } else if (
          rawLintId < 1000 &&
          this.syntaxNames &&
          rawLintId < this.syntaxNames.length
        ) {
          let name = this.syntaxNames[rawLintId];
          if (name && name.startsWith('"') && name.endsWith('"')) {
            name = name.slice(1, -1);
          }
          msg = `Expected '${name}'`;
          severity = 1; // Syntax parse error (Expected Token) is Error = 1 (Red Squiggle)
          codeStr = undefined;
        }
      }
      if (typeof msg === "string") {
        // Range shifting and clamping removed to preserve WASM output
      }
      const charDiv = this.getEncodingDiv();
      if (endByte <= startByte) {
        endByte = startByte + charDiv;
      }
      let startPos = this.offsetToPos(startByte, lineStarts);
      let endPos = this.offsetToPos(endByte, lineStarts);
      // Prevent diagnostic bleed: if a diagnostic ends exactly at the start of the next line,
      // clamp it to the end of the previous line so Monaco/VS Code doesn't render it under the next token.
      if (endPos.line > startPos.line && endPos.character === 0) {
        const prevLine = endPos.line - 1;
        const prevLineStart = lineStarts[prevLine] || 0;
        const currLineStart =
          lineStarts[endPos.line] || prevLineStart + charDiv;
        const prevLineCharLen = Math.max(
          0,
          Math.floor((currLineStart - prevLineStart) / charDiv) - 1,
        );
        const clampedChar =
          prevLine === startPos.line
            ? Math.max(startPos.character + 1, prevLineCharLen)
            : prevLineCharLen;
        endPos = { line: prevLine, character: clampedChar };
      }
      const range = {
        start: startPos,
        end: endPos,
      };
      const startCharOff = Math.floor(startByte / charDiv);
      const endCharOff = Math.floor(endByte / charDiv);
      diags.push({
        range,
        message: msg,
        severity: severity,
        code: codeStr,
        expectedTokens: expectedTokensList,
        startOffset: startCharOff,
        endOffset: endCharOff,
      });
    }
    // Cache the raw binary length so getAstSExpr/getAstHtml can read without re-calling
    this._lastDiagBinaryLength = numElements * 7;
    const uniqueDiags = [];
    const seenDiags = new Set();
    for (const d of diags) {
      const key = `${d.range.start.line}:${d.range.start.character}-${d.range.end.line}:${d.range.end.character}:${d.code || d.message}`;
      if (!seenDiags.has(key)) {
        seenDiags.add(key);
        uniqueDiags.push(d);
      }
    }
    uniqueDiags.sort((a, b) => {
      if (a.range.start.line !== b.range.start.line)
        return a.range.start.line - b.range.start.line;
      return a.range.start.character - b.range.start.character;
    });
    const mergedDiags = [];
    for (const d of uniqueDiags) {
      if (mergedDiags.length > 0) {
        const prev = mergedDiags[mergedDiags.length - 1];
        const isStartSameLine = prev.range.start.line === d.range.start.line;
        const isOverlapping =
          isStartSameLine &&
          ((prev.endOffset !== undefined &&
            d.startOffset !== undefined &&
            d.startOffset <= prev.endOffset + 1) ||
            prev.range.end.character + 1 >= d.range.start.character);
        if (isOverlapping && prev.code === undefined && d.code === undefined) {
          const prevIsSpecific =
            prev.message.startsWith("Expected ") ||
            prev.message.startsWith("Syntax Error: Missing ") ||
            prev.message.startsWith("Syntax Error: Unexpected ") ||
            prev.message.startsWith("Syntax Error: Mismatched ") ||
            prev.message.startsWith("Syntax Error: Unmatched ");
          const dIsSpecific =
            d.message.startsWith("Expected ") ||
            d.message.startsWith("Syntax Error: Missing ") ||
            d.message.startsWith("Syntax Error: Unexpected ") ||
            d.message.startsWith("Syntax Error: Mismatched ") ||
            d.message.startsWith("Syntax Error: Unmatched ");
          const prevIsGeneric = prev.message === "Syntax Error";
          const dIsGeneric = d.message === "Syntax Error";
          if (prevIsGeneric && dIsSpecific) {
            // Replace generic error with more specific error
            mergedDiags[mergedDiags.length - 1] = d;
            continue;
          } else if (prevIsSpecific && dIsGeneric) {
            // Keep specific error, skip generic
            continue;
          } else if (
            (prevIsGeneric && dIsGeneric) ||
            prev.message === d.message
          ) {
            // Merge two adjacent identical syntax errors
            if (d.range.end.character > prev.range.end.character) {
              prev.range.end = d.range.end;
            }
            if (prev.endOffset !== undefined && d.endOffset !== undefined) {
              prev.endOffset = Math.max(prev.endOffset, d.endOffset);
            }
            continue;
          } else if (
            prevIsSpecific &&
            dIsSpecific &&
            prev.range.start.character === d.range.start.character &&
            ((prev.message.startsWith("Syntax Error: Unexpected ") &&
              d.message.startsWith("Syntax Error: Unexpected ")) ||
              prev.message.startsWith(d.message) ||
              d.message.startsWith(prev.message))
          ) {
            // Keep the more specific message when two syntax errors start at the exact same token
            if (d.message.length > prev.message.length) {
              prev.message = d.message;
            }
            if (d.range.end.character > prev.range.end.character) {
              prev.range.end = d.range.end;
            }
            if (prev.endOffset !== undefined && d.endOffset !== undefined) {
              prev.endOffset = Math.max(prev.endOffset, d.endOffset);
            }
            continue;
          }
        }
      }
      mergedDiags.push(d);
    }
    return mergedDiags;
  }
  _loadSourceForAst(astRoot, sourceCode) {
    if (sourceCode !== undefined && typeof sourceCode === "string") {
      this.loadSource(sourceCode);
    } else if (this.rootSourceCode.has(astRoot)) {
      this.loadSource(this.rootSourceCode.get(astRoot));
    }
  }
  _readSemanticTokensFromBuffer(numElements) {
    if (numElements === 0 || !this.exports.lsp_getBinaryBuffer)
      return new Uint32Array();
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    const result = new Uint32Array(numElements * 4);
    result.set(mem32.subarray(dirPtr >>> 2, (dirPtr >>> 2) + numElements * 4));
    return result;
  }
  /**
   * Retrieves semantic tokens for syntax highlighting.
   * Returns a raw `Uint32Array` mapped directly from WASM memory for speed.
   * Array layout is: [byteStart, byteLen, tokenTypeId, bitmask] repeating.
   */
  getSemanticTokens(astRoot, sourceCode) {
    this._loadSourceForAst(astRoot, sourceCode);
    if (
      !this.exports.lsp_semanticTokens_full ||
      !this.exports.lsp_getBinaryBuffer
    )
      return new Uint32Array();
    return this._readSemanticTokensFromBuffer(
      this.exports.lsp_semanticTokens_full(astRoot),
    );
  }
  /**
   * Retrieves semantic tokens restricted to the character range `[rangeStart, rangeEnd)`.
   * Returns a raw `Uint32Array` mapped directly from WASM memory for speed.
   * Array layout is: [byteStart, byteLen, tokenTypeId, bitmask] repeating.
   */
  getSemanticTokensRange(astRoot, rangeStart, rangeEnd, sourceCode) {
    this._loadSourceForAst(astRoot, sourceCode);
    if (
      !this.exports.lsp_semanticTokens_range ||
      !this.exports.lsp_getBinaryBuffer
    )
      return new Uint32Array();
    const encStep = this.getEncodingDiv();
    const rStart = Math.max(0, Math.floor(rangeStart)) * encStep;
    const rEnd = Math.max(rStart, Math.floor(rangeEnd)) * encStep;
    if (rEnd <= rStart) return new Uint32Array();
    return this._readSemanticTokensFromBuffer(
      this.exports.lsp_semanticTokens_range(astRoot, rStart, rEnd),
    );
  }
  /**
   * Retrieves semantic tokens delta edits (LSP 3.16+ textDocument/semanticTokens/full/delta).
   */
  getSemanticTokensDelta(astRoot, prevResultId) {
    if (
      !this.exports.lsp_semanticTokens_delta ||
      !this.exports.lsp_getBinaryBuffer
    ) {
      return { resultId: 0, fullTokens: this.getSemanticTokens(astRoot) };
    }
    const numEdits = this.exports.lsp_semanticTokens_delta(
      astRoot,
      prevResultId,
    );
    const resultId = this.exports.lsp_getSemanticTokensResultId
      ? this.exports.lsp_getSemanticTokensResultId()
      : prevResultId + 1;
    if (numEdits === 0) {
      return { resultId, fullTokens: this.getSemanticTokens(astRoot) };
    }
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    const edits = [];
    let idx = dirPtr >>> 2;
    for (let e = 0; e < numEdits; e++) {
      const start = mem32[idx++];
      const deleteCount = mem32[idx++];
      const insertCount = mem32[idx++];
      const data = [];
      for (let i = 0; i < insertCount; i++) {
        data.push(mem32[idx++]);
      }
      edits.push({ start, deleteCount, data });
    }
    return { resultId, edits };
  }
  /**
   * Compares oldTree and newTree to compute the precise modified character spans (ts_tree_get_changed_ranges equivalent).
   */
  getChangedRanges(oldTree, newTree) {
    if (!this.exports.lsp_getChangedRanges || !this.exports.lsp_getBinaryBuffer)
      return [];
    const count = this.exports.lsp_getChangedRanges(oldTree, newTree);
    const ranges = [];
    if (count === 0) return ranges;
    const div = this.getEncodingDiv();
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    for (let i = 0; i < count * 2; i += 2) {
      const rawStart = mem32[(dirPtr >>> 2) + i];
      const rawEnd = mem32[(dirPtr >>> 2) + i + 1];
      const startOff = Math.floor(rawStart / div);
      const endOff = Math.floor(rawEnd / div);
      ranges.push({
        start: startOff,
        end: endOff,
        startOffset: startOff,
        endOffset: endOff,
      });
    }
    return ranges;
  }
  /**
   * Instantiates a new value-type TreeCursor rooted at rootNode.
   */
  createTreeCursor(rootNode) {
    return new WasmTreeCursor(this, rootNode);
  }
  /** Retrieves a list of collapsable folding ranges from the parsed syntax tree. */
  getFoldingRanges(astRoot) {
    if (!this.exports.lsp_getFoldingRanges || !this.exports.lsp_getBinaryBuffer)
      return [];
    const lineStarts = this.getLineStarts();
    const numElements = this.exports.lsp_getFoldingRanges(astRoot);
    const ranges = [];
    if (numElements === 0) return ranges;
    const totalU32s = this.exports.lsp_getBinaryLength
      ? this.exports.lsp_getBinaryLength()
      : numElements * 2;
    const stride = totalU32s >= numElements * 3 ? 3 : 2;
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    const base = dirPtr >> 2;
    for (let i = 0; i < numElements * stride; i += stride) {
      const entry = {
        start: this.offsetToPos(mem32[base + i], lineStarts),
        end: this.offsetToPos(mem32[base + i + 1], lineStarts),
      };
      if (stride === 3) {
        const flags = mem32[base + i + 2] ?? 0;
        const kindBits = (flags >> 1) & 3;
        if (kindBits === 1) entry.kind = "comment";
        else if (kindBits === 2) entry.kind = "imports";
        else if (kindBits === 3) entry.kind = "region";
        if ((flags & (1 << 3)) !== 0) entry.defaultCollapsed = true;
      }
      ranges.push(entry);
    }
    return ranges;
  }
  /** Retrieves 1-based Monaco FoldingRange entries from the parsed syntax tree. */
  getMonacoFoldingRanges(astRoot) {
    return this.getFoldingRanges(astRoot)
      .filter((r) => r.end.line > r.start.line)
      .map((r) => ({
        start: r.start.line + 1,
        end: r.end.line + 1,
        ...(r.kind ? { kind: r.kind } : {}),
      }));
  }
  /** Extracts document symbols (e.g. classes, functions) for the document outline view. */
  getDocumentSymbols(astRoot) {
    if (
      !this.exports.lsp_getDocumentSymbols ||
      !this.exports.lsp_getBinaryBuffer
    )
      return [];
    const lineStarts = this.getLineStarts();
    const numElements = this.exports.lsp_getDocumentSymbols(astRoot);
    const symbols = [];
    if (numElements === 0) return symbols;
    const div = this.getEncodingDiv();
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    for (let i = 0; i < numElements * 4; i += 4) {
      const rawStart = mem32[(dirPtr >>> 2) + i];
      const rawEnd = mem32[(dirPtr >>> 2) + i + 1];
      const startOff = Math.floor(rawStart / div);
      const endOff = Math.floor(rawEnd / div);
      symbols.push({
        start: this.offsetToPos(rawStart, lineStarts),
        end: this.offsetToPos(rawEnd, lineStarts),
        startOffset: startOff,
        endOffset: endOff,
        typeId: mem32[(dirPtr >>> 2) + i + 2],
        nodePtr: mem32[(dirPtr >>> 2) + i + 3],
      });
    }
    return symbols;
  }
  getEncodingDiv() {
    if (this.isCharOffsetKernel()) return 1;
    const encoding = this.getInputEncoding
      ? this.getInputEncoding()
      : InputEncoding.UTF16LE;
    return encoding === InputEncoding.UTF16LE ||
      encoding === InputEncoding.UTF16BE
      ? 2
      : encoding === InputEncoding.UTF32LE || encoding === InputEncoding.UTF32BE
        ? 4
        : 1;
  }
  /** Locates the definition of the symbol at the given character offset. */
  getDefinition(astRoot, targetOffset) {
    if (!this.exports.lsp_getDefinition || !this.exports.lsp_getBinaryBuffer)
      return null;
    const div = this.getEncodingDiv();
    const numElements = this.exports.lsp_getDefinition(
      astRoot,
      targetOffset * div,
    );
    if (numElements < 2) return null;
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    if (numElements >= 3) {
      return {
        fileId: mem32[(dirPtr >>> 2) + 0],
        start: Math.floor(mem32[(dirPtr >>> 2) + 1] / div),
        end: Math.floor(mem32[(dirPtr >>> 2) + 2] / div),
      };
    }
    return {
      fileId: 0,
      start: Math.floor(mem32[(dirPtr >>> 2) + 0] / div),
      end: Math.floor(mem32[(dirPtr >>> 2) + 1] / div),
    };
  }
  /** Locates all references to the symbol at the given character offset across registered workspace files. */
  getReferences(astRoot, targetOffset) {
    if (!this.exports.lsp_getReferences || !this.exports.lsp_getBinaryBuffer)
      return [];
    const div = this.getEncodingDiv();
    const numElements = this.exports.lsp_getReferences(
      astRoot,
      targetOffset * div,
    );
    const references = [];
    if (numElements === 0) return references;
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    for (let i = 0; i < numElements * 3; i += 3) {
      references.push({
        fileId: mem32[(dirPtr >>> 2) + i],
        start: Math.floor(mem32[(dirPtr >>> 2) + i + 1] / div),
        end: Math.floor(mem32[(dirPtr >>> 2) + i + 2] / div),
      });
    }
    return references;
  }
  /**
   * Generic Completion Context Query.
   * Inspects CST around cursorOffset and returns target expression and replacement range.
   */
  getCompletionContext(astRoot, cursorOffset) {
    if (
      !this.exports.lsp_getCompletionContext ||
      !this.exports.lsp_getBinaryBuffer
    )
      return null;
    const div = this.getEncodingDiv();
    const rawUnitBytes = this.isCharOffsetKernel() ? 2 : 1;
    const count = this.exports.lsp_getCompletionContext(
      astRoot,
      cursorOffset * div,
    );
    if (count < 4) return null;
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    const mem32 = this._u32();
    const targetStart = mem32[(dirPtr >>> 2) + 0];
    const targetEnd = mem32[(dirPtr >>> 2) + 1];
    const replaceStart = mem32[(dirPtr >>> 2) + 2];
    const replaceEnd = mem32[(dirPtr >>> 2) + 3];
    let targetText = "";
    const inputBufPtr = this.exports.getInputBuffer
      ? this.exports.getInputBuffer()
      : this.exports.lsp_getInputBuffer
        ? this.exports.lsp_getInputBuffer()
        : 0;
    if (inputBufPtr > 0 && targetEnd > targetStart) {
      const isUtf16 = this.getInputEncoding
        ? this.getInputEncoding() === 1
        : false;
      const decoder = isUtf16
        ? new TextDecoder("utf-16le")
        : new TextDecoder("utf-8");
      const rawBytes = new Uint8Array(
        this.wasmMemory.buffer,
        inputBufPtr + targetStart * rawUnitBytes,
        (targetEnd - targetStart) * rawUnitBytes,
      );
      targetText = decoder
        .decode(new Uint8Array(rawBytes))
        .replace(/\0/g, "")
        .trim();
    }
    return {
      hasTarget: true,
      targetText,
      targetRange: {
        start: Math.floor(targetStart / div),
        end: Math.floor(targetEnd / div),
      },
      replaceRange: {
        start: Math.floor(replaceStart / div),
        end: Math.floor(replaceEnd / div),
      },
    };
  }
  /** Extracts 2D diagram nodes, ports, spatial positions, and edges for visual modeling. */
  getDiagramData(astRoot, _projectionId = 0) {
    const nodes = [];
    const edges = [];
    if (!this.exports.lsp_getDiagramData || !this.exports.lsp_getBinaryBuffer) {
      return { nodes, edges };
    }
    const numRecords = this.exports.lsp_getDiagramData(astRoot);
    if (numRecords === 0) return { nodes, edges };
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    const lineStarts = this.getLineStarts();
    const inputBufPtr = this.exports.getInputBuffer
      ? this.exports.getInputBuffer()
      : this.exports.lsp_getInputBuffer
        ? this.exports.lsp_getInputBuffer()
        : 0;
    const lenUnits = this.exports.inputLength
      ? typeof this.exports.inputLength.value === "number"
        ? this.exports.inputLength.value
        : Number(this.exports.inputLength) || 0
      : 0;
    const rawUnitBytes = this.isCharOffsetKernel() ? 2 : 1;
    const isUtf16 = this.getInputEncoding
      ? this.getInputEncoding() === 1
      : false;
    const decoder = isUtf16
      ? new TextDecoder("utf-16le")
      : new TextDecoder("utf-8");
    const div = this.getEncodingDiv();
    let offset = dirPtr >>> 2;
    for (let i = 0; i < numRecords; i++) {
      const kind = mem32[offset];
      if (kind === 1) {
        // RECORD_NODE
        const nodePtr = mem32[offset + 1];
        const typeId = mem32[offset + 2];
        const rawStartByte = mem32[offset + 3];
        const rawEndByte = mem32[offset + 4];
        const x = mem32[offset + 5] | 0;
        const y = mem32[offset + 6] | 0;
        const width = mem32[offset + 7];
        const height = mem32[offset + 8];
        const rotation = mem32[offset + 9] | 0;
        const flags = mem32[offset + 12];
        let nodeText = "";
        if (
          inputBufPtr > 0 &&
          lenUnits > 0 &&
          rawStartByte < lenUnits &&
          rawEndByte <= lenUnits &&
          rawStartByte <= rawEndByte
        ) {
          try {
            const sliceLenBytes = (rawEndByte - rawStartByte) * rawUnitBytes;
            const slice = new Uint8Array(sliceLenBytes);
            slice.set(
              new Uint8Array(
                this.wasmMemory.buffer,
                inputBufPtr + rawStartByte * rawUnitBytes,
                sliceLenBytes,
              ),
            );
            nodeText = decoder.decode(slice);
          } catch (_e) {}
        }
        const startOff = Math.floor(rawStartByte / div);
        const endOff = Math.floor(rawEndByte / div);
        nodes.push({
          id: `node_${nodePtr}`,
          nodePtr,
          typeId,
          startOffset: startOff,
          endOffset: endOff,
          start: this.offsetToPos(rawStartByte, lineStarts),
          end: this.offsetToPos(rawEndByte, lineStarts),
          x,
          y,
          width,
          height,
          rotation,
          flags,
          text: nodeText,
        });
        offset += 13;
      } else if (kind === 2) {
        // RECORD_EDGE
        const edgePtr = mem32[offset + 1];
        const typeId = mem32[offset + 2];
        const srcNodePtr = mem32[offset + 3];
        const tgtNodePtr = mem32[offset + 4];
        edges.push({
          id: `edge_${edgePtr}`,
          edgePtr,
          typeId,
          source: `node_${srcNodePtr}`,
          target: `node_${tgtNodePtr}`,
        });
        offset += 10;
      } else {
        offset += 4;
      }
    }
    return { nodes, edges };
  }
  /** Applies visual diagram actions directly to the Arena AST and returns updated document text. */
  applyDiagramEdits(actions) {
    if (!this.exports.lsp_applyDiagramEdits || actions.length === 0) {
      return { text: "", edits: [] };
    }
    const actionBufferBytes = actions.length * 32;
    const actionPtr = this.allocMem(actionBufferBytes);
    if (actionPtr === 0) return { text: "", edits: [] };
    const mem32 = this._u32();
    let offset = actionPtr >>> 2;
    for (const action of actions) {
      if (action.type === "move" || action.type === "resize") {
        mem32[offset + 0] = action.type === "move" ? 1 : 2;
        mem32[offset + 1] = action.nodePtr || 0;
        mem32[offset + 2] = (action.x || 0) | 0;
        mem32[offset + 3] = (action.y || 0) | 0;
        mem32[offset + 4] = (action.width || 100) >>> 0;
        mem32[offset + 5] = (action.height || 60) >>> 0;
        mem32[offset + 6] = (action.rotation || 0) | 0;
        offset += 7;
      } else if (action.type === "delete") {
        mem32[offset + 0] = 3;
        mem32[offset + 1] = action.nodePtr || 0;
        offset += 2;
      } else if (action.type === "connect") {
        mem32[offset + 0] = 4;
        mem32[offset + 1] = action.srcNodePtr || 0;
        mem32[offset + 2] = action.tgtNodePtr || 0;
        offset += 7;
      }
    }
    const updatedLen = this.exports.lsp_applyDiagramEdits(
      actionPtr,
      actions.length,
    );
    let updatedText = "";
    if (updatedLen > 0 && this.exports.lsp_getBinaryBuffer) {
      const dirPtr = this.exports.lsp_getBinaryBuffer();
      const mem8 = new Uint8Array(updatedLen);
      mem8.set(new Uint8Array(this.wasmMemory.buffer, dirPtr, updatedLen));
      const isUtf16 = this.getInputEncoding
        ? this.getInputEncoding() === 1
        : false;
      const decoder = isUtf16
        ? new TextDecoder("utf-16le")
        : new TextDecoder("utf-8");
      updatedText = decoder.decode(mem8);
    }
    return { text: updatedText, edits: [] };
  }
  /** Returns current allocated heap bytes in the WASM linear memory arena. */
  getMemoryUsage() {
    return this.exports.arena_getMemoryUsage
      ? this.exports.arena_getMemoryUsage()
      : 0;
  }
  /** Registers a document AST root for multi-file workspace LSP operations. */
  registerDocument(fileId, astRoot) {
    if (this.exports.lsp_registerDocument) {
      this.exports.lsp_registerDocument(fileId, astRoot);
    }
  }
  /** Unregisters a document AST root. */
  unregisterDocument(fileId) {
    if (this.exports.lsp_unregisterDocument) {
      this.exports.lsp_unregisterDocument(fileId);
    }
  }
  /** Clears all registered multi-file document AST roots. */
  clearDocuments() {
    if (this.exports.lsp_clearDocuments) {
      this.exports.lsp_clearDocuments();
    }
  }
  /** Evicts a document's full AST from the Tier 2 arena while preserving Tier 1 stubs. */
  evictDocumentAst(fileId) {
    if (this.exports.lsp_evictDocumentAst) {
      this.exports.lsp_evictDocumentAst(fileId);
    }
  }
  /** Sets the maximum per-document AST chunk count before compacting on reparse. */
  setMaxDocChunks(maxChunks) {
    this._maxDocChunks = Math.max(2, Math.floor(maxChunks));
  }
  /** Returns the number of AST arena chunks currently allocated to a document. */
  getDocumentChunkCount(uriOrFileId) {
    const fileId =
      typeof uriOrFileId === "number"
        ? uriOrFileId
        : (this._uriToFileId.get(uriOrFileId) ?? 0);
    if (
      fileId === 0 ||
      typeof this.exports?.lsp_getDocumentChunkCount !== "function"
    )
      return 0;
    return this.exports.lsp_getDocumentChunkCount(fileId);
  }
  _shouldCompactDocument(fileId) {
    if (
      fileId === 0 ||
      typeof this.exports?.lsp_getDocumentChunkCount !== "function" ||
      typeof this.exports?.lsp_evictDocumentAst !== "function"
    ) {
      return false;
    }
    const chunks = this.exports.lsp_getDocumentChunkCount(fileId);
    const baseline = this._docBaselineChunks.get(fileId) ?? 1;
    const threshold = Math.max(this._maxDocChunks, baseline * 3);
    return chunks >= threshold;
  }
  _recordDocBaselineChunks(fileId) {
    if (
      fileId === 0 ||
      typeof this.exports?.lsp_getDocumentChunkCount !== "function"
    )
      return;
    const chunks = this.exports.lsp_getDocumentChunkCount(fileId);
    if (chunks > 0) {
      this._docBaselineChunks.set(fileId, Math.max(1, chunks));
    }
  }
  _compactDocumentBeforeReparse(fileId, uri) {
    if (!this._shouldCompactDocument(fileId)) return false;
    if (uri) {
      const oldRoot = this.documentRoots.get(uri);
      if (oldRoot) {
        this.rootSourceCode.delete(oldRoot);
        this.documentRoots.set(uri, 0);
      }
      if (this.lastAstRoot === oldRoot) {
        this.lastAstRoot = 0;
      }
    }
    this.evictDocumentAst(fileId);
    return true;
  }
  /** Hashes a string using FNV-1a algorithm matching WASM string hash. */
  hashString(str) {
    let h = 2166136261;
    for (let i = 0; i < str.length;) {
      const cp = str.codePointAt(i);
      h = Math.imul(h ^ cp, 16777619) >>> 0;
      i += cp > 0xffff ? 2 : 1;
    }
    return h;
  }
  allocMem(bytes) {
    const fn = this.exports.arena_alloc || this.exports.atomicChunkAlloc;
    return fn ? fn(bytes) : 0;
  }
  _strScratchPtr = 0;
  _strScratchCapacity = 0;
  allocStringInArena(str) {
    if (!str || !this.exports.arena_allocStringBytes) return 0;
    const lenBytes = str.length * 2;
    if (this._strScratchCapacity < lenBytes) {
      const capacity = Math.max(256, lenBytes * 2);
      const fresh = this.allocMem(capacity);
      if (fresh === 0) return 0;
      this._strScratchPtr = fresh;
      this._strScratchCapacity = capacity;
    }
    const ptr = this._strScratchPtr;
    const memBuffer = this.wasmMemory
      ? this.wasmMemory.buffer
      : this.exports.memory
        ? this.exports.memory.buffer
        : null;
    if (!memBuffer) return 0;
    const mem16 = new Uint16Array(memBuffer);
    const startIdx = ptr >>> 1;
    for (let i = 0; i < str.length; i++) {
      mem16[startIdx + i] = str.charCodeAt(i);
    }
    return this.exports.arena_allocStringBytes(ptr, lenBytes);
  }
  /** Registers a declaration stub into the persistent Tier 1 index. */
  registerStub(
    fileId,
    symbolId,
    parentSymbolId,
    kind,
    flags,
    name,
    startOffset,
    endOffset,
    merkleLow = 0,
    merkleHigh = 0,
    parentFqn = "",
  ) {
    if (!this.exports.stub_registerSymbol) return 0;
    const nameHash = this.hashString(name);
    const nameHandle = this.allocStringInArena(name);
    const parentFqnHash = parentFqn ? this.hashString(parentFqn) : 0;
    return this.exports.stub_registerSymbol(
      fileId,
      symbolId,
      parentSymbolId,
      kind,
      flags,
      nameHash,
      nameHandle,
      startOffset,
      endOffset,
      merkleLow,
      merkleHigh,
      parentFqnHash,
    );
  }
  /** Registers an enclosing parent FQN for a given fileId. */
  registerFileParentFQN(fileId, parentFQN) {
    if (!this.exports.stub_registerFileWithParentFQN) return;
    const parentFqnHash = this.hashString(parentFQN);
    this.exports.stub_registerFileWithParentFQN(fileId, parentFqnHash);
  }
  /** Binds an FQN string to a specific stub ID. */
  bindFqnStub(fqn, stubId) {
    if (!this.exports.stub_bindFqnStub) return;
    const fqnHash = this.hashString(fqn);
    this.exports.stub_bindFqnStub(fqnHash, stubId);
  }
  /** Stitches a child stub to its parent package using the parent FQN string. */
  stitchParentFQN(childStubId, parentFQN) {
    if (!this.exports.stub_stitchParentFQN) return 0;
    const parentFqnHash = this.hashString(parentFQN);
    return this.exports.stub_stitchParentFQN(childStubId, parentFqnHash);
  }
  /** Clears all Tier 1 stubs for a specific fileId or all files if fileId === 0. */
  clearFileStubs(fileId = 0) {
    if (fileId === 0 && this.exports.stub_clearAll) {
      this.exports.stub_clearAll();
    } else if (this.exports.stub_clearFile) {
      this.exports.stub_clearFile(fileId);
    }
  }
  /** Alias for clearFileStubs. */
  clearStubs(fileId = 0) {
    this.clearFileStubs(fileId);
  }
  /** Finds all stub symbols matching a name string across the workspace. */
  findStubsByName(name) {
    if (!this.exports.stub_findByName || !this.exports.stub_getBinaryBuffer)
      return [];
    const hash = this.hashString(name);
    const numStubs = this.exports.stub_findByName(hash);
    if (numStubs === 0) return [];
    const mem32 = this._u32();
    const dirPtr = this.exports.stub_getBinaryBuffer();
    const stride = 12;
    const results = [];
    for (let i = 0; i < numStubs * stride; i += stride) {
      const kf = mem32[(dirPtr >>> 2) + i + 3];
      const startOffset = mem32[(dirPtr >>> 2) + i + 6];
      const endOffset = mem32[(dirPtr >>> 2) + i + 7];
      results.push({
        fileId: mem32[(dirPtr >>> 2) + i + 0],
        symbolId: mem32[(dirPtr >>> 2) + i + 1],
        parentSymbolId: mem32[(dirPtr >>> 2) + i + 2],
        kind: kf & 0xffff,
        flags: (kf >>> 16) & 0xffff,
        nameHash: mem32[(dirPtr >>> 2) + i + 4],
        startOffset,
        endOffset,
        merkleLow: mem32[(dirPtr >>> 2) + i + 8],
        merkleHigh: mem32[(dirPtr >>> 2) + i + 9],
      });
    }
    return results;
  }
  /** Finds all stub symbols matching a name string using WASM SIMD 128-bit vector search. */
  findStubsByNameSIMD(name, preferredFileId = 0) {
    if (
      !this.exports.stub_findByNameHashSIMD ||
      !this.exports.stub_getBinaryBuffer
    )
      return [];
    const hash = this.hashString(name);
    const numStubs = this.exports.stub_findByNameHashSIMD(
      hash,
      preferredFileId,
    );
    if (numStubs === 0) return [];
    const mem32 = this._u32();
    const dirPtr = this.exports.stub_getBinaryBuffer();
    const stride = 12;
    const results = [];
    for (let i = 0; i < numStubs * stride; i += stride) {
      const kf = mem32[(dirPtr >>> 2) + i + 3];
      const startOffset = mem32[(dirPtr >>> 2) + i + 6];
      const endOffset = mem32[(dirPtr >>> 2) + i + 7];
      results.push({
        fileId: mem32[(dirPtr >>> 2) + i + 0],
        symbolId: mem32[(dirPtr >>> 2) + i + 1],
        parentSymbolId: mem32[(dirPtr >>> 2) + i + 2],
        kind: kf & 0xffff,
        flags: (kf >>> 16) & 0xffff,
        nameHash: mem32[(dirPtr >>> 2) + i + 4],
        startOffset,
        endOffset,
        merkleLow: mem32[(dirPtr >>> 2) + i + 8],
        merkleHigh: mem32[(dirPtr >>> 2) + i + 9],
      });
    }
    return results;
  }
  /** Queries all symbols for a given fileId (fast LSP document symbol outline). */
  getFileSymbols(fileId) {
    if (!this.exports.stub_getFileSymbols || !this.exports.stub_getBinaryBuffer)
      return [];
    const numStubs = this.exports.stub_getFileSymbols(fileId);
    if (numStubs === 0) return [];
    const mem32 = this._u32();
    const dirPtr = this.exports.stub_getBinaryBuffer();
    const stride = 12;
    const results = [];
    for (let i = 0; i < numStubs * stride; i += stride) {
      const kf = mem32[(dirPtr >>> 2) + i + 3];
      const startOffset = mem32[(dirPtr >>> 2) + i + 6];
      const endOffset = mem32[(dirPtr >>> 2) + i + 7];
      results.push({
        fileId: mem32[(dirPtr >>> 2) + i + 0],
        symbolId: mem32[(dirPtr >>> 2) + i + 1],
        parentSymbolId: mem32[(dirPtr >>> 2) + i + 2],
        kind: kf & 0xffff,
        flags: (kf >>> 16) & 0xffff,
        nameHash: mem32[(dirPtr >>> 2) + i + 4],
        startOffset,
        endOffset,
        merkleLow: mem32[(dirPtr >>> 2) + i + 8],
        merkleHigh: mem32[(dirPtr >>> 2) + i + 9],
      });
    }
    return results.reverse();
  }
  /** Queries child stub symbols for a parent symbol ID. */
  getStubChildren(parentSymbolId) {
    if (!this.exports.stub_getChildren || !this.exports.stub_getBinaryBuffer)
      return [];
    const numStubs = this.exports.stub_getChildren(parentSymbolId);
    if (numStubs === 0) return [];
    const mem32 = this._u32();
    const dirPtr = this.exports.stub_getBinaryBuffer();
    const stride = 12;
    const results = [];
    for (let i = 0; i < numStubs * stride; i += stride) {
      const kf = mem32[(dirPtr >>> 2) + i + 3];
      const startOffset = mem32[(dirPtr >>> 2) + i + 6];
      const endOffset = mem32[(dirPtr >>> 2) + i + 7];
      results.push({
        fileId: mem32[(dirPtr >>> 2) + i + 0],
        symbolId: mem32[(dirPtr >>> 2) + i + 1],
        parentSymbolId: mem32[(dirPtr >>> 2) + i + 2],
        kind: kf & 0xffff,
        flags: (kf >>> 16) & 0xffff,
        nameHash: mem32[(dirPtr >>> 2) + i + 4],
        startOffset,
        endOffset,
        merkleLow: mem32[(dirPtr >>> 2) + i + 8],
        merkleHigh: mem32[(dirPtr >>> 2) + i + 9],
      });
    }
    return results;
  }
  /** Returns total number of registered stub symbols. */
  getStubCount() {
    return this.exports.stub_count ? this.exports.stub_count() : 0;
  }
  /** Exports Tier 1 stub store and string arena to a Uint8Array binary snapshot. */
  exportStubBinary() {
    if (!this.exports.stub_exportBinary) return new Uint8Array(0);
    const requiredSize = this.exports.stub_exportBinary(0, 0);
    if (requiredSize === 0) return new Uint8Array(0);
    const ptr = this.allocMem(requiredSize);
    if (ptr === 0) return new Uint8Array(0);
    this.exports.stub_exportBinary(ptr, requiredSize);
    const mem8 = new Uint8Array(this.wasmMemory.buffer);
    return new Uint8Array(mem8.subarray(ptr, ptr + requiredSize));
  }
  /** Imports Tier 1 stub store and string arena from a binary snapshot. */
  importStubBinary(buffer) {
    if (!this.exports.stub_importBinary || buffer.byteLength === 0)
      return false;
    const ptr = this.allocMem(buffer.byteLength);
    if (ptr === 0) return false;
    const mem8 = new Uint8Array(this.wasmMemory.buffer);
    mem8.set(buffer, ptr);
    const ok = this.exports.stub_importBinary(ptr, buffer.byteLength);
    return ok === 1;
  }
  /** Restores Tier 1 stub store from a binary snapshot and returns the restored stub count. */
  restoreStubBinary(buffer) {
    const ok = this.importStubBinary(buffer);
    return ok ? this.getStubCount() : 0;
  }
  /** Bulk registers raw uint32 stub records from worker threads. */
  bulkRegisterStubs(payload) {
    if (!this.exports.stub_bulkRegister || payload.byteLength === 0) return 0;
    const ptr = this.allocMem(payload.byteLength);
    if (ptr === 0) return 0;
    const mem32 = this._u32();
    mem32.set(payload, ptr >>> 2);
    return this.exports.stub_bulkRegister(ptr, payload.length);
  }
  /** Indexes all stubs into the Dex-style trigram inverted search map. */
  indexTrigrams() {
    return this.exports.trigram_indexAllStubs
      ? this.exports.trigram_indexAllStubs()
      : 0;
  }
  /** Dex-style Sub-Millisecond Fuzzy Symbol Search across all indexed stubs in the workspace. */
  fuzzyFindSymbols(query, maxResults = 50) {
    if (!this.exports.trigram_fuzzyFind || !this.exports.stub_getBinaryBuffer) {
      return [];
    }
    const queryHandle = this.allocStringInArena(query);
    const count = this.exports.trigram_fuzzyFind(queryHandle, maxResults);
    const dirPtr = this.exports.stub_getBinaryBuffer
      ? this.exports.stub_getBinaryBuffer()
      : 0;
    const memBuffer = this.wasmMemory
      ? this.wasmMemory.buffer
      : this.exports.memory
        ? this.exports.memory.buffer
        : null;
    if (!memBuffer) return [];
    const mem32 = new Uint32Array(memBuffer);
    const results = [];
    for (let i = 0; i < count * 7; i += 7) {
      const kf = mem32[(dirPtr >>> 2) + i + 2];
      const startOffset = mem32[(dirPtr >>> 2) + i + 4];
      const endOffset = mem32[(dirPtr >>> 2) + i + 5];
      results.push({
        stubId: mem32[(dirPtr >>> 2) + i + 0],
        fileId: mem32[(dirPtr >>> 2) + i + 1],
        kind: kf & 0xffff,
        flags: (kf >>> 16) & 0xffff,
        nameHash: mem32[(dirPtr >>> 2) + i + 3],
        startOffset,
        endOffset,
        score: mem32[(dirPtr >>> 2) + i + 6],
      });
    }
    results.sort((a, b) => b.score - a.score);
    return results;
  }
  /** Shifts byte offsets in-place across all stubs in a file after an interior edit. */
  shiftStubByteOffsets(fileId, fromByte, deltaBytes) {
    if (!this.exports.stub_shiftByteOffsets) return 0;
    return this.exports.stub_shiftByteOffsets(fileId, fromByte, deltaBytes);
  }
  /** Gets or looks up an incremental Salsa 3.0 query node. */
  queryGetNode(queryType, arg1, arg2 = 0, arg3 = 0, arg4 = 0) {
    if (!this.exports.query_getNode) return 0;
    return this.exports.query_getNode(queryType, arg1, arg2, arg3, arg4);
  }
  /** Allocates a new incremental Salsa 3.0 query node. */
  queryAllocNode(queryType, arg1, arg2 = 0, arg3 = 0, arg4 = 0) {
    if (!this.exports.query_allocNode) return 0;
    return this.exports.query_allocNode(queryType, arg1, arg2, arg3, arg4);
  }
  /** Invalidates a query node and cascades dirtying to all subscribers. */
  queryInvalidate(queryNodePtr) {
    if (this.exports.query_invalidate) {
      this.exports.query_invalidate(queryNodePtr);
    }
  }
  /** Gets the cached result value of a query node. */
  queryGetValue(queryNodePtr) {
    return this.exports.query_getValue
      ? this.exports.query_getValue(queryNodePtr)
      : 0;
  }
  /** Sets the cached result value of a query node. */
  querySetValue(queryNodePtr, val) {
    if (this.exports.query_setValue) {
      this.exports.query_setValue(queryNodePtr, val);
    }
  }
  /** Gets the cached revision of a query node. */
  queryGetRevision(queryNodePtr) {
    return this.exports.query_getRevision
      ? this.exports.query_getRevision(queryNodePtr)
      : 0;
  }
  /** Sets the cached revision of a query node. */
  querySetRevision(queryNodePtr, rev) {
    if (this.exports.query_setRevision) {
      this.exports.query_setRevision(queryNodePtr, rev);
    }
  }
  /** Gets the cached result Merkle low 32-bits. */
  queryGetMerkleLow(queryNodePtr) {
    return this.exports.query_getMerkleLow
      ? this.exports.query_getMerkleLow(queryNodePtr) >>> 0
      : 0;
  }
  /** Gets the cached result Merkle high 32-bits. */
  queryGetMerkleHigh(queryNodePtr) {
    return this.exports.query_getMerkleHigh
      ? this.exports.query_getMerkleHigh(queryNodePtr) >>> 0
      : 0;
  }
  /** Sets the cached result Merkle 64-bit hash. */
  querySetMerkle(queryNodePtr, low, high) {
    if (this.exports.query_setMerkle) {
      this.exports.query_setMerkle(queryNodePtr, low, high);
    }
  }
  /** Establishes a directed dependency edge from parent to target query. */
  queryAddDependency(parentPtr, targetPtr) {
    if (this.exports.query_addDependency) {
      this.exports.query_addDependency(parentPtr, targetPtr);
    }
  }
  /** Gets the global database revision counter. */
  queryGetGlobalRevision() {
    return this.exports.query_getGlobalRevision
      ? this.exports.query_getGlobalRevision()
      : 0;
  }
  /** Increments the global database revision counter. */
  queryIncrementRevision() {
    if (this.exports.query_incrementRevision) {
      this.exports.query_incrementRevision();
    }
  }
  /** Registers a negative dependency: records that a query failed because a symbol name was missing. */
  salsaRegisterNegativeDependency(queryPtr, name) {
    if (!this.exports.salsa_registerNegativeDependency) return;
    const nameHash = this.hashString(name);
    this.exports.salsa_registerNegativeDependency(queryPtr, nameHash);
  }
  /** Invalidates queries waiting for a symbol name when that symbol is introduced. */
  salsaInvalidateNegativeDependencies(name) {
    if (!this.exports.salsa_invalidateNegativeDependencies) return 0;
    const nameHash = this.hashString(name);
    return this.exports.salsa_invalidateNegativeDependencies(nameHash);
  }
  /** Performs O(1) Merkle backdating on a query result. Returns true if semantically identical. */
  salsaBackdateQuery(nodePtr, newMerkleLow, newMerkleHigh) {
    if (!this.exports.salsa_backdateQuery) return false;
    return (
      this.exports.salsa_backdateQuery(nodePtr, newMerkleLow, newMerkleHigh) ===
      1
    );
  }
  /** Gets the version counter for a language in the polyglot arena. */
  polyglotGetLangVersion(arenaPtr, langId) {
    return this.exports.polyglot_getLangVersion
      ? this.exports.polyglot_getLangVersion(arenaPtr, langId)
      : 0;
  }
  /** Increments the version counter for a language in the polyglot arena. */
  polyglotIncrementLangVersion(arenaPtr, langId) {
    return this.exports.polyglot_incrementLangVersion
      ? this.exports.polyglot_incrementLangVersion(arenaPtr, langId)
      : 0;
  }
  /** Checks if a language version has changed since snapshotVersion. */
  polyglotHasLangChanged(arenaPtr, langId, snapshotVersion) {
    if (!this.exports.polyglot_hasLangChanged) return true;
    return (
      this.exports.polyglot_hasLangChanged(
        arenaPtr,
        langId,
        snapshotVersion,
      ) === 1
    );
  }
  /** Returns the number of declarative MCP tools registered in WASM. */
  mcpGetToolCount() {
    return this.exports.mcp_getToolCount ? this.exports.mcp_getToolCount() : 0;
  }
  /** Returns the DJB2 name hash for an MCP tool index. */
  mcpGetToolNameHash(index) {
    return this.exports.mcp_getToolNameHash
      ? this.exports.mcp_getToolNameHash(index)
      : 0;
  }
  /** Dispatches an MCP tool call directly in WASM linear memory. */
  mcpDispatchTool(toolIndex, arg1 = 0, arg2 = 0, arg3 = 0) {
    return this.exports.mcp_dispatchTool
      ? this.exports.mcp_dispatchTool(toolIndex, arg1, arg2, arg3)
      : 0;
  }
  /** Returns the pointer to the MCP result output buffer in WASM linear memory. */
  mcpGetOutputBuffer() {
    return this.exports.mcp_getOutputBuffer
      ? this.exports.mcp_getOutputBuffer()
      : 0;
  }
  /** Returns the length of the MCP result output buffer in bytes. */
  mcpGetOutputLength() {
    return this.exports.mcp_getOutputLength
      ? this.exports.mcp_getOutputLength()
      : 0;
  }
  /** Reads the MCP output buffer as a UTF-8 string. */
  mcpGetOutputText() {
    const ptr = this.mcpGetOutputBuffer();
    const len = this.mcpGetOutputLength();
    if (ptr === 0 || len === 0) return "";
    const bytes = new Uint8Array(this.wasmMemory.buffer, ptr, len);
    return new TextDecoder().decode(bytes);
  }
  /** Adds an OWL 2 axiom to the indexed WASM ontology store. */
  addOntologyAxiom(
    axiomType,
    sourceLangId,
    subject,
    predicate = "",
    object = "",
    flags = 0,
    extra = 0,
  ) {
    if (!this.exports.ontology_addAxiom) return 0;
    const sHash =
      typeof subject === "number"
        ? subject
        : subject
          ? this.hashString(subject)
          : 0;
    const pHash =
      typeof predicate === "number"
        ? predicate
        : predicate
          ? this.hashString(predicate)
          : 0;
    const oHash =
      typeof object === "number"
        ? object
        : object
          ? this.hashString(object)
          : 0;
    return this.exports.ontology_addAxiom(
      axiomType,
      sourceLangId,
      sHash,
      pHash,
      oHash,
      flags,
      extra,
    );
  }
  /** Evaluates transitive SubClassOf subsumption directly in WASM memory. */
  isSubClassOf(subClass, superClass) {
    if (!this.exports.ontology_isSubClassOf) return false;
    const subHash = this.hashString(subClass);
    const superHash = this.hashString(superClass);
    return this.exports.ontology_isSubClassOf(subHash, superHash) === 1;
  }
  /** Evaluates if two classes are disjoint (directly or through superclasses). */
  areDisjoint(class1, class2) {
    if (!this.exports.ontology_areDisjoint) return false;
    const c1Hash = this.hashString(class1);
    const c2Hash = this.hashString(class2);
    return this.exports.ontology_areDisjoint(c1Hash, c2Hash) === 1;
  }
  /** Evaluates if an individual is an instance of a class (directly or through subclass inference). */
  isInstanceOf(individual, className) {
    if (!this.exports.ontology_isInstanceOf) return false;
    const indHash = this.hashString(individual);
    const clsHash = this.hashString(className);
    return this.exports.ontology_isInstanceOf(indHash, clsHash) === 1;
  }
  /** Computes the transitive closure of reachable nodes along a property from a source individual. */
  getTransitiveClosure(property, source) {
    if (
      !this.exports.ontology_getTransitiveClosure ||
      !this.exports.ontology_getQueryBuffer
    )
      return [];
    const pHash = property ? this.hashString(property) : 0xffffffff;
    const sHash = this.hashString(source);
    const count = this.exports.ontology_getTransitiveClosure(pHash, sHash);
    if (count === 0) return [];
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    const results = [];
    for (let i = 0; i < count; i++) {
      results.push(mem32[(dirPtr >>> 2) + i]);
    }
    return results;
  }
  /** Computes the transitive closure with traversal path edges. */
  getTransitiveClosureWithPath(property, source) {
    if (
      !this.exports.ontology_getTransitiveClosureWithPath ||
      !this.exports.ontology_getQueryBuffer
    ) {
      return { reachable: [], path: [] };
    }
    const pHash = property ? this.hashString(property) : 0xffffffff;
    const sHash = this.hashString(source);
    const count = this.exports.ontology_getTransitiveClosureWithPath(
      pHash,
      sHash,
    );
    if (count === 0) return { reachable: [], path: [] };
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    let offset = dirPtr >>> 2;
    const reachableCount = mem32[offset++];
    const reachable = [];
    for (let i = 0; i < reachableCount; i++) {
      reachable.push(mem32[offset++]);
    }
    const edgeCount = mem32[offset++];
    const path = [];
    for (let i = 0; i < edgeCount; i++) {
      const s = mem32[offset++];
      const o = mem32[offset++];
      path.push({ subject: s, object: o });
    }
    return { reachable, path };
  }
  /** Explains why a subsumption holds by returning the chain of justifying axioms. */
  explainSubsumption(subClass, superClass) {
    if (
      !this.exports.ontology_explainSubsumption ||
      !this.exports.ontology_getQueryBuffer
    )
      return [];
    const subHash = this.hashString(subClass);
    const superHash = this.hashString(superClass);
    const count = this.exports.ontology_explainSubsumption(subHash, superHash);
    if (count === 0) return [];
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    const stride = 6;
    const results = [];
    for (let i = 0; i < count * stride; i += stride) {
      const typeAndLang = mem32[(dirPtr >>> 2) + i + 0];
      results.push({
        axiomType: typeAndLang & 0xffff,
        sourceLangId: (typeAndLang >>> 16) & 0xffff,
        subjectHash: mem32[(dirPtr >>> 2) + i + 1],
        predicateHash: mem32[(dirPtr >>> 2) + i + 2],
        objectHash: mem32[(dirPtr >>> 2) + i + 3],
        flags: mem32[(dirPtr >>> 2) + i + 4],
      });
    }
    return results;
  }
  /** Audits global ontology consistency, returning conflicting axioms if inconsistent. */
  checkConsistency() {
    if (
      !this.exports.ontology_checkConsistency ||
      !this.exports.ontology_getQueryBuffer
    ) {
      return { isConsistent: true, conflictingAxioms: [] };
    }
    const count = this.exports.ontology_checkConsistency();
    if (count === 0) return { isConsistent: true, conflictingAxioms: [] };
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    const stride = 6;
    const conflictingAxioms = [];
    for (let i = 0; i < count * stride; i += stride) {
      const typeAndLang = mem32[(dirPtr >>> 2) + i + 0];
      conflictingAxioms.push({
        axiomType: typeAndLang & 0xffff,
        sourceLangId: (typeAndLang >>> 16) & 0xffff,
        subjectHash: mem32[(dirPtr >>> 2) + i + 1],
        predicateHash: mem32[(dirPtr >>> 2) + i + 2],
        objectHash: mem32[(dirPtr >>> 2) + i + 3],
        flags: mem32[(dirPtr >>> 2) + i + 4],
      });
    }
    return {
      isConsistent: false,
      conflictingAxioms,
      explanation: `Found ${conflictingAxioms.length} disjointness violation(s) in the ontology.`,
    };
  }
  /** Classifies an individual, returning direct types and all transitive types. */
  classifyIndividual(individual) {
    if (
      !this.exports.ontology_classifyIndividual ||
      !this.exports.ontology_getQueryBuffer
    ) {
      return { directTypes: [], allTypes: [] };
    }
    const indHash = this.hashString(individual);
    const wordCount = this.exports.ontology_classifyIndividual(indHash);
    if (wordCount === 0) return { directTypes: [], allTypes: [] };
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    let offset = dirPtr >>> 2;
    const directCount = mem32[offset++];
    const directTypes = [];
    for (let i = 0; i < directCount; i++) {
      directTypes.push(mem32[offset++]);
    }
    const allCount = mem32[offset++];
    const allTypes = [];
    for (let i = 0; i < allCount; i++) {
      allTypes.push(mem32[offset++]);
    }
    return { directTypes, allTypes };
  }
  /** Returns all taxonomy nodes from the ontology. */
  getTaxonomy() {
    if (
      !this.exports.ontology_getTaxonomy ||
      !this.exports.ontology_getQueryBuffer
    )
      return [];
    const classCount = this.exports.ontology_getTaxonomy();
    if (classCount === 0) return [];
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    let offset = dirPtr >>> 2;
    const totalClasses = mem32[offset++];
    const nodes = [];
    for (let c = 0; c < totalClasses; c++) {
      const classHash = mem32[offset++];
      const superCount = mem32[offset++];
      const directSuperClasses = [];
      for (let s = 0; s < superCount; s++)
        directSuperClasses.push(mem32[offset++]);
      const subCount = mem32[offset++];
      const directSubClasses = [];
      for (let s = 0; s < subCount; s++) directSubClasses.push(mem32[offset++]);
      const equivCount = mem32[offset++];
      const equivalentClasses = [];
      for (let e = 0; e < equivCount; e++)
        equivalentClasses.push(mem32[offset++]);
      nodes.push({
        classHash,
        directSuperClasses,
        directSubClasses,
        equivalentClasses,
      });
    }
    return nodes;
  }
  computeOntologyIntervalIndex() {
    if (this.exports.ontology_computeIntervalIndex) {
      this.exports.ontology_computeIntervalIndex();
    }
  }
  evaluateOntologyPropertyPath(
    propertyName,
    pathOp,
    stepPropertyName2,
    sourceName,
  ) {
    if (
      !this.exports.ontology_evaluatePropertyPath ||
      !this.exports.ontology_getQueryBuffer
    )
      return [];
    const pHash = propertyName ? this.hashString(propertyName) : 0;
    const p2Hash = stepPropertyName2 ? this.hashString(stepPropertyName2) : 0;
    const sHash = sourceName ? this.hashString(sourceName) : 0;
    const count = this.exports.ontology_evaluatePropertyPath(
      pHash,
      pathOp,
      p2Hash,
      sHash,
    );
    if (count === 0) return [];
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    const offset = dirPtr >>> 2;
    const result = [];
    for (let i = 0; i < count; i++) {
      result.push(mem32[offset + i]);
    }
    return result;
  }
  saturateOntologyELRules() {
    if (this.exports.ontology_saturateELRules) {
      return this.exports.ontology_saturateELRules();
    }
    return 0;
  }
  /** Queries indexed triples via SPO / POS / OSP pattern matching in WASM memory. */
  queryOntologyTriples(
    subjectPattern = "",
    predicatePattern = "",
    objectPattern = "",
  ) {
    if (
      !this.exports.ontology_queryTriples ||
      !this.exports.ontology_getQueryBuffer
    )
      return [];
    const sPat = subjectPattern ? this.hashString(subjectPattern) : 0xffffffff;
    const pPat = predicatePattern
      ? this.hashString(predicatePattern)
      : 0xffffffff;
    const oPat = objectPattern ? this.hashString(objectPattern) : 0xffffffff;
    const count = this.exports.ontology_queryTriples(sPat, pPat, oPat);
    if (count === 0) return [];
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    const stride = 6;
    const results = [];
    for (let i = 0; i < count * stride; i += stride) {
      const typeAndLang = mem32[(dirPtr >>> 2) + i + 0];
      results.push({
        axiomType: typeAndLang & 0xffff,
        sourceLangId: (typeAndLang >>> 16) & 0xffff,
        subjectHash: mem32[(dirPtr >>> 2) + i + 1],
        predicateHash: mem32[(dirPtr >>> 2) + i + 2],
        objectHash: mem32[(dirPtr >>> 2) + i + 3],
        flags: mem32[(dirPtr >>> 2) + i + 4],
      });
    }
    return results;
  }
  /** Returns total asserted OWL 2 axioms in the store. */
  getOntologyAxiomCount() {
    return this.exports.ontology_getAxiomCount
      ? this.exports.ontology_getAxiomCount()
      : 0;
  }
  /** Retracts an axiom by ID in WASM memory using DRed over-deletion and rederivation. */
  retractOntologyAxiom(axiomId) {
    return this.exports.ontology_retractAxiom
      ? this.exports.ontology_retractAxiom(axiomId)
      : 0;
  }
  /** Applies an incremental delta of additions and retractions in WASM linear memory. */
  applyOntologyDelta(adds, retractions) {
    if (!this.exports.ontology_applyDelta) return 0;
    const addCount = adds.length;
    const retractCount = retractions.length;
    const addBuffer = new Uint32Array(addCount * 6);
    for (let i = 0; i < addCount; i++) {
      const a = adds[i];
      const typeAndLang =
        (a.axiomType & 0xffff) | (((a.sourceLangId || 1) & 0xffff) << 16);
      addBuffer[i * 6 + 0] = typeAndLang;
      addBuffer[i * 6 + 1] = a.subject ? this.hashString(a.subject) : 0;
      addBuffer[i * 6 + 2] = a.predicate ? this.hashString(a.predicate) : 0;
      addBuffer[i * 6 + 3] = a.object ? this.hashString(a.object) : 0;
      addBuffer[i * 6 + 4] = a.flags || 0;
      addBuffer[i * 6 + 5] = 0;
    }
    const retBuffer = new Uint32Array(retractCount * 6);
    for (let i = 0; i < retractCount; i++) {
      const r = retractions[i];
      retBuffer[i * 6 + 0] = r.axiomType & 0xffff;
      retBuffer[i * 6 + 1] = r.subject ? this.hashString(r.subject) : 0;
      retBuffer[i * 6 + 2] = r.predicate ? this.hashString(r.predicate) : 0;
      retBuffer[i * 6 + 3] = r.object ? this.hashString(r.object) : 0;
      retBuffer[i * 6 + 4] = 0;
      retBuffer[i * 6 + 5] = 0;
    }
    const addPtr = this.exports.atomicChunkAlloc
      ? this.exports.atomicChunkAlloc(addCount * 24)
      : 0;
    const retPtr = this.exports.atomicChunkAlloc
      ? this.exports.atomicChunkAlloc(retractCount * 24)
      : 0;
    if (addPtr && addCount > 0) {
      new Uint32Array(this.wasmMemory.buffer, addPtr, addCount * 6).set(
        addBuffer,
      );
    }
    if (retPtr && retractCount > 0) {
      new Uint32Array(this.wasmMemory.buffer, retPtr, retractCount * 6).set(
        retBuffer,
      );
    }
    return this.exports.ontology_applyDelta(
      addCount,
      addPtr,
      retractCount,
      retPtr,
    );
  }
  /** Saturates functional object properties and unifies individual equivalence classes. */
  saturateFunctionalOntology() {
    return this.exports.ontology_saturateFunctional
      ? this.exports.ontology_saturateFunctional()
      : 0;
  }
  /** Isolates a Minimal Unsatisfiable Subset (MUS) using QuickXplain in WASM linear memory. */
  quickXplainOntology() {
    if (
      !this.exports.ontology_quickXplain ||
      !this.exports.ontology_getQueryBuffer
    )
      return [];
    const count = this.exports.ontology_quickXplain();
    if (count === 0) return [];
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    const stride = 6;
    const results = [];
    // First word is count
    for (let i = 0; i < count; i++) {
      const base = (dirPtr >>> 2) + 1 + i * stride;
      const typeAndLang = mem32[base + 0];
      results.push({
        axiomType: typeAndLang & 0xffff,
        sourceLangId: (typeAndLang >>> 16) & 0xffff,
        subjectHash: mem32[base + 1],
        predicateHash: mem32[base + 2],
        objectHash: mem32[base + 3],
        flags: mem32[base + 4],
      });
    }
    return results;
  }
  /** Enumerates all minimal unsatisfiable subsets using Reiter's Hitting Set Tree (HST). */
  allMusOntology(maxCores = 16) {
    if (!this.exports.ontology_allMus || !this.exports.ontology_getQueryBuffer)
      return [];
    const coreCount = this.exports.ontology_allMus(maxCores);
    if (coreCount === 0) return [];
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    const offset = dirPtr >>> 2;
    const totalCores = mem32[offset];
    let ptr = offset + 1;
    const allCores = [];
    for (let c = 0; c < totalCores; c++) {
      const coreSize = mem32[ptr++];
      const coreAxiomIds = [];
      for (let k = 0; k < coreSize; k++) {
        coreAxiomIds.push(mem32[ptr++]);
      }
      allCores.push(coreAxiomIds);
    }
    return allCores;
  }
  /** Clears the WASM ontology store and inverted indices. */
  clearOntology() {
    if (this.exports.ontology_clear) {
      this.exports.ontology_clear();
    }
  }
  /** Runs the full hybrid interleaved fixpoint cycle in WASM memory. */
  runHybridFixpoint() {
    return this.exports.ontology_runHybridFixpoint
      ? this.exports.ontology_runHybridFixpoint()
      : 0;
  }
  /** Validates advanced OWL 2 / SHACL constraints (asymmetry, irreflexivity, disjoint properties). */
  validateAdvancedConstraints() {
    if (
      !this.exports.ontology_validateAdvancedConstraints ||
      !this.exports.ontology_getQueryBuffer
    )
      return [];
    const count = this.exports.ontology_validateAdvancedConstraints();
    if (count === 0) return [];
    const dirPtr = this.exports.ontology_getQueryBuffer();
    const mem32 = this._u32();
    const offset = dirPtr >>> 2;
    const results = [];
    for (let i = 0; i < count; i++) {
      results.push({
        subjectHash: mem32[offset + i * 3 + 0],
        predicateHash: mem32[offset + i * 3 + 1],
        objectHash: mem32[offset + i * 3 + 2],
      });
    }
    return results;
  }
  /** Runs Tier 2 WASM Tableau Engine for disjunctive and complex proofs. */
  runTableauSubsumption(subClassName, superClassName) {
    if (!this.exports.ontology_runTableauSubsumption) return false;
    const subHash = this.hashString(subClassName);
    const supHash = this.hashString(superClassName);
    return this.exports.ontology_runTableauSubsumption(subHash, supHash) === 1;
  }
  /** Projects all indexed declaration stubs into OWL 2 axioms. */
  projectStubsToOntology(sourceLangId) {
    return this.exports.projection_projectAllStubs
      ? this.exports.projection_projectAllStubs(sourceLangId)
      : 0;
  }
  /** Projects synthetic symbol with conflict deduplication against real declarations. */
  projectSyntheticSymbol(
    fileId,
    symbolId,
    parentSymbolId,
    kind,
    name,
    parentFqn = "",
  ) {
    if (!this.exports.stub_projectSyntheticSymbol) return 0;
    const nameHash = this.hashString(name);
    const nameHandle = this.allocStringInArena(name);
    const parentFqnHash = parentFqn ? this.hashString(parentFqn) : 0;
    return this.exports.stub_projectSyntheticSymbol(
      fileId,
      symbolId,
      parentSymbolId,
      kind,
      nameHash,
      nameHandle,
      parentFqnHash,
    );
  }
  /** Creates an arena-native flattener attached to a DaeBuilder. */
  createFlattener(daePtr) {
    return this.exports.flattener_create
      ? this.exports.flattener_create(daePtr)
      : 0;
  }
  /** Flattens an AST class definition into DAE variables and equations. */
  flattenerFlattenClass(flattenerPtr, classNodePtr) {
    return this.exports.flattener_flattenClass
      ? this.exports.flattener_flattenClass(flattenerPtr, classNodePtr)
      : 0;
  }
  /** Adds a connector connection equation to the flattener. */
  flattenerAddConnection(
    flattenerPtr,
    p1VarId,
    p2VarId,
    isFlow,
    isBoundary = false,
  ) {
    return this.exports.flattener_addConnection
      ? this.exports.flattener_addConnection(
          flattenerPtr,
          p1VarId,
          p2VarId,
          isFlow ? 1 : 0,
          isBoundary ? 1 : 0,
        )
      : 0;
  }
  /** Finalizes connection graphs and synthesizes zero-sum flow equations. */
  flattenerFinalizeConnections(flattenerPtr) {
    return this.exports.flattener_finalizeConnections
      ? this.exports.flattener_finalizeConnections(flattenerPtr)
      : 0;
  }
  /** Creates a modification environment in WASM linear memory. */
  flattenerCreateEnv(parentPtr = 0) {
    return this.exports.flattener_createEnv
      ? this.exports.flattener_createEnv(parentPtr)
      : 0;
  }
  /** Binds a parameter override into the modification environment. */
  flattenerEnvBind(
    envPtr,
    keyHash,
    valExprId,
    isFinal = false,
    isEach = false,
  ) {
    if (this.exports.flattener_envBind) {
      this.exports.flattener_envBind(
        envPtr,
        keyHash,
        valExprId,
        isFinal ? 1 : 0,
        isEach ? 1 : 0,
      );
    }
  }
  /** Looks up a parameter override in the modification environment. */
  flattenerEnvLookup(envPtr, keyHash) {
    return this.exports.flattener_envLookup
      ? this.exports.flattener_envLookup(envPtr, keyHash) >>> 0
      : 0xffffffff;
  }
  /** Executes a named in-DSL compilation pipeline (e.g. 'flatten') in WebAssembly. */
  runPipeline(pipelineName, rootNode = 0) {
    const fnName = `runPipeline_${pipelineName}`;
    if (this.exports[fnName]) {
      return this.exports[fnName](rootNode);
    }
    return 0;
  }
  /** Evaluates built-in trigonometric and elementary functions in WASM. */
  mathSin(x) {
    return this.exports.math_sin ? this.exports.math_sin(x) : Math.sin(x);
  }
  mathCos(x) {
    return this.exports.math_cos ? this.exports.math_cos(x) : Math.cos(x);
  }
  mathTan(x) {
    return this.exports.math_tan ? this.exports.math_tan(x) : Math.tan(x);
  }
  mathSqrt(x) {
    return this.exports.math_sqrt ? this.exports.math_sqrt(x) : Math.sqrt(x);
  }
  mathExp(x) {
    return this.exports.math_exp ? this.exports.math_exp(x) : Math.exp(x);
  }
  mathLog(x) {
    return this.exports.math_log ? this.exports.math_log(x) : Math.log(x);
  }
  /** Evaluates CSG sphere Signed Distance Function in WASM. */
  csgSdfSphere(px, py, pz, r) {
    return this.exports.csg_sdf_sphere
      ? this.exports.csg_sdf_sphere(px, py, pz, r)
      : 0;
  }
  /** Evaluates CSG box Signed Distance Function in WASM. */
  csgSdfBox(px, py, pz, hx, hy, hz) {
    return this.exports.csg_sdf_box
      ? this.exports.csg_sdf_box(px, py, pz, hx, hy, hz)
      : 0;
  }
  /** CSG Boolean Operations. */
  csgOpUnion(d1, d2) {
    return this.exports.csg_op_union
      ? this.exports.csg_op_union(d1, d2)
      : Math.min(d1, d2);
  }
  csgOpIntersect(d1, d2) {
    return this.exports.csg_op_intersect
      ? this.exports.csg_op_intersect(d1, d2)
      : Math.max(d1, d2);
  }
  csgOpDifference(d1, d2) {
    return this.exports.csg_op_difference
      ? this.exports.csg_op_difference(d1, d2)
      : Math.max(d1, -d2);
  }
  /** Simplifies an algebraic expression using CAS rewrite rules and constant folding in WASM. */
  casSimplify(daePtr, exprId) {
    return this.exports.cas_export_simplify
      ? this.exports.cas_export_simplify(daePtr, exprId)
      : exprId;
  }
  /** Computes the exact symbolic derivative d(expr) / d(varId) in WASM. */
  casDifferentiate(daePtr, exprId, targetVarId) {
    return this.exports.cas_export_differentiate
      ? this.exports.cas_export_differentiate(daePtr, exprId, targetVarId)
      : 0;
  }
  /** Creates an Automatic Differentiation Tape instance in WASM. */
  createAdTape() {
    return this.exports.tape_create ? this.exports.tape_create() : 0;
  }
  /** Pushes an elementary operation node to the AD tape. */
  tapePushOp(tapePtr, op, left, right, val) {
    return this.exports.tape_pushOp
      ? this.exports.tape_pushOp(tapePtr, op, left, right, val)
      : 0;
  }
  /** Runs the reverse-mode AD pass backwards from rootNode. */
  tapeBackward(tapePtr, rootNode) {
    if (this.exports.tape_backward) {
      this.exports.tape_backward(tapePtr, rootNode);
    }
  }
  /** Retrieves the accumulated gradient for a node on the AD tape. */
  tapeGetGrad(tapePtr, nodeIdx) {
    return this.exports.tape_getGrad
      ? this.exports.tape_getGrad(tapePtr, nodeIdx)
      : 0;
  }
  /** Resets the AD tape for the next evaluation pass. */
  tapeReset(tapePtr) {
    if (this.exports.tape_reset) {
      this.exports.tape_reset(tapePtr);
    }
  }
  /** Creates a fast snapshot checkpoint of the arena allocation state. */
  createArenaSnapshot() {
    return this.exports.arena_createSnapshot
      ? this.exports.arena_createSnapshot()
      : 0;
  }
  /** Restores the arena allocation state to a previous snapshot checkpoint. */
  restoreArenaSnapshot(snapshotPtr) {
    if (this.exports.arena_restoreSnapshot) {
      this.exports.arena_restoreSnapshot(snapshotPtr);
    }
  }
  /** Formats/unparses the document AST using zero-GC AssemblyScript formatting rules. */
  formatDocument(astRoot, preserveFormatting = false) {
    if (!this.exports.lsp_formatDocument || !this.exports.lsp_getBinaryBuffer)
      return "";
    const numBytes = this.exports.lsp_formatDocument(
      astRoot,
      preserveFormatting ? 1 : 0,
    );
    if (numBytes === 0) return "";
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    const bytes = new Uint8Array(numBytes);
    bytes.set(new Uint8Array(this.wasmMemory.buffer, dirPtr, numBytes));
    const encoding = this.getInputEncoding();
    if (encoding === 1) {
      return new TextDecoder("utf-16le").decode(bytes);
    }
    return new TextDecoder("utf-8").decode(bytes);
  }
  /** Reads a WASM-allocated length-prefixed UTF-16 string into a JavaScript string. */
  readWasmString(ptr) {
    if (ptr === 0) return "";
    const mem32 = this._u32();
    const lenBytes = mem32[(ptr - 4) >>> 2] || 0;
    const lenChars = lenBytes >>> 1;
    if (lenChars <= 0) return "";
    const u8 = new Uint8Array(lenBytes);
    u8.set(new Uint8Array(this.wasmMemory.buffer, ptr, lenBytes));
    if (typeof TextDecoder !== "undefined") {
      return new TextDecoder("utf-16le").decode(u8);
    }
    const u16 = new Uint16Array(u8.buffer);
    return String.fromCharCode.apply(null, Array.from(u16));
  }
  /** Retrieves available compiler pipelines that can be executed. */
  getPipelines() {
    if (!this.exports.lsp_getPipelinesInfo || !this.exports.lsp_getBinaryBuffer)
      return [];
    const numElements = this.exports.lsp_getPipelinesInfo();
    if (numElements === 0) return [];
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    const pipelines = [];
    for (let i = 0; i < numElements * 3; i += 3) {
      const idPtr = mem32[(dirPtr >> 2) + i];
      const labelPtr = mem32[(dirPtr >> 2) + i + 1];
      const targetPtr = mem32[(dirPtr >> 2) + i + 2];
      pipelines.push({
        id: this.readWasmString(idPtr),
        label: this.readWasmString(labelPtr),
        target: this.readWasmString(targetPtr),
      });
    }
    return pipelines;
  }
  /** Executes a specific compiler pipeline by its ID. */
  executePipeline(astRoot, pipelineId) {
    const fnName = `runPipeline_${pipelineId}`;
    if (this.exports[fnName]) {
      this.exports[fnName](astRoot);
    } else if (this.exports.lsp_executePipeline) {
      let hash = 5381;
      for (let i = 0; i < pipelineId.length; i++) {
        hash = (hash << 5) + hash + pipelineId.charCodeAt(i);
      }
      this.exports.lsp_executePipeline(astRoot, hash >>> 0);
    }
    const daePtr = this.exports.graph_getDaeBuilder
      ? this.exports.graph_getDaeBuilder()
      : 0;
    if (daePtr === 0 || !this.exports.dae_getVarCount) {
      return {
        pipelineId,
        variables: [],
        equations: [],
        connections: [],
        bltBlocks: [],
        flatText: "// Pipeline executed without DAE output",
        varCount: 0,
        eqCount: 0,
        paramCount: 0,
      };
    }
    const numVars = this.exports.dae_getVarCount(daePtr);
    const numEqs = this.exports.dae_getEqCount
      ? this.exports.dae_getEqCount(daePtr)
      : 0;
    const varTypeNames = [
      "Real",
      "Integer",
      "Boolean",
      "String",
      "Enumeration",
      "Clock",
    ];
    const variabilityNames = [
      "continuous",
      "discrete",
      "parameter",
      "constant",
    ];
    const causalityNames = ["local", "input", "output"];
    const variables = [];
    for (let i = 0; i < numVars; i++) {
      const nameId = this.exports.dae_getVarNameId
        ? this.exports.dae_getVarNameId(daePtr, i)
        : 0;
      const name = this.getStringFromPool(nameId) || `v_${i}`;
      const typeIdx = this.exports.dae_getVarType
        ? this.exports.dae_getVarType(daePtr, i)
        : 0;
      const varType = varTypeNames[typeIdx] || "Real";
      const varIdx = this.exports.dae_getVarVariability
        ? this.exports.dae_getVarVariability(daePtr, i)
        : 0;
      const variability = variabilityNames[varIdx] || "continuous";
      const causIdx = this.exports.dae_getVarCausality
        ? this.exports.dae_getVarCausality(daePtr, i)
        : 0;
      const causality = causalityNames[causIdx] || "local";
      const flags = this.exports.dae_getVarFlags
        ? this.exports.dae_getVarFlags(daePtr, i)
        : 0;
      const isFlow = (flags & (1 << 1)) !== 0;
      const startVal = this.exports.dae_getVarStartValue
        ? this.exports.dae_getVarStartValue(daePtr, i)
        : 0;
      // Read array shape dimensions
      const dimensions = [];
      if (this.exports.dae_getVarShapeDim) {
        for (let d = 0; d < 4; d++) {
          const dimSize = this.exports.dae_getVarShapeDim(daePtr, i, d);
          if (dimSize > 0) {
            dimensions.push(dimSize);
          } else {
            break;
          }
        }
      }
      variables.push({
        name,
        type: varType,
        variability,
        causality,
        isFlow,
        dimensions,
        start: startVal !== 0 ? startVal : null,
      });
    }
    const decompileExpr = (exprId) => {
      if (exprId === 0xffffffff || exprId < 0 || !this.exports.dae_getExprKind)
        return "";
      const kind = this.exports.dae_getExprKind(daePtr, exprId);
      const data1 = this.exports.dae_getExprData1
        ? this.exports.dae_getExprData1(daePtr, exprId)
        : 0;
      const left = this.exports.dae_getExprLeft
        ? this.exports.dae_getExprLeft(daePtr, exprId)
        : 0xffffffff;
      const right = this.exports.dae_getExprRight
        ? this.exports.dae_getExprRight(daePtr, exprId)
        : 0xffffffff;
      switch (kind) {
        case 0: {
          return this.getStringFromPool(data1) || `var_${data1}`;
        }
        case 1:
          return String(data1 | 0);
        case 2: {
          const bits = (BigInt(left >>> 0) << 32n) | BigInt(data1 >>> 0);
          const buf = new ArrayBuffer(8);
          new BigUint64Array(buf)[0] = bits;
          const floatVal = new Float64Array(buf)[0];
          return String(floatVal);
        }
        case 5: {
          const binOps = [" + ", " - ", " * ", " / ", " ^ "];
          const op = binOps[data1] || " + ";
          return `${decompileExpr(left)}${op}${decompileExpr(right)}`;
        }
        case 12:
          return `der(${decompileExpr(left)})`;
        case 14:
          return `-${decompileExpr(left)}`;
        default:
          return `expr_${exprId}`;
      }
    };
    const equations = [];
    for (let i = 0; i < numEqs; i++) {
      const eqKind = this.exports.dae_getEqKind
        ? this.exports.dae_getEqKind(daePtr, i)
        : 0;
      const lhs = this.exports.dae_getEqLhs
        ? this.exports.dae_getEqLhs(daePtr, i)
        : 0;
      const rhs = this.exports.dae_getEqRhs
        ? this.exports.dae_getEqRhs(daePtr, i)
        : 0;
      const lhsStr = decompileExpr(lhs);
      const rhsStr = decompileExpr(rhs);
      const eqText =
        eqKind === 6
          ? `connect(${lhsStr}, ${rhsStr})`
          : rhsStr
            ? `${lhsStr} = ${rhsStr}`
            : lhsStr;
      const kindStr =
        eqKind === 6 ? "connect" : eqKind === 7 ? "initial" : "simple";
      equations.push({
        kind: kindStr,
        text: eqText,
        lhs: lhsStr,
        rhs: rhsStr,
      });
    }
    const bltBlocks = [];
    for (let i = 0; i < equations.length; i++) {
      const eq = equations[i];
      const lhs = eq.text.split("=")[0].trim();
      bltBlocks.push({
        id: i + 1,
        type: eq.kind === "connect" ? "linear" : "scalar",
        size: 1,
        solvedVars: [lhs],
        equations: [eq.text],
      });
    }
    const continuousVars = variables.filter(
      (v) => v.variability !== "parameter" && v.variability !== "constant",
    );
    const paramVars = variables.filter(
      (v) => v.variability === "parameter" || v.variability === "constant",
    );
    const flatLines = [];
    flatLines.push("model FlattenedModel");
    if (continuousVars.length > 0) {
      flatLines.push("  // --- Continuous & Discrete Unknowns ---");
      for (const v of continuousVars) {
        const prefix = v.isFlow ? "flow " : "";
        const startStr = v.start !== null ? ` (start = ${v.start})` : "";
        const dimStr =
          v.dimensions && v.dimensions.length > 0
            ? `[${v.dimensions.join(", ")}]`
            : "";
        flatLines.push(`  ${prefix}${v.type} ${v.name}${dimStr}${startStr};`);
      }
    }
    if (paramVars.length > 0) {
      flatLines.push("");
      flatLines.push("  // --- Parameters & Constants ---");
      for (const p of paramVars) {
        const startStr = p.start !== null ? ` = ${p.start}` : "";
        const dimStr =
          p.dimensions && p.dimensions.length > 0
            ? `[${p.dimensions.join(", ")}]`
            : "";
        flatLines.push(
          `  ${p.variability} ${p.type} ${p.name}${dimStr}${startStr};`,
        );
      }
    }
    if (equations.length > 0) {
      flatLines.push("");
      flatLines.push("equation");
      for (const eq of equations) {
        flatLines.push(`  ${eq.text};`);
      }
    }
    flatLines.push("end FlattenedModel;");
    const flatText = flatLines.join("\n");
    const clockCount = this.exports.dae_getClockCount
      ? this.exports.dae_getClockCount(daePtr)
      : 0;
    const smCount = this.exports.dae_getStateMachineCount
      ? this.exports.dae_getStateMachineCount(daePtr)
      : 0;
    const eventIndicatorCount = this.exports.dae_getEventIndicatorCount
      ? this.exports.dae_getEventIndicatorCount(daePtr)
      : 0;
    return {
      pipelineId,
      variables,
      equations,
      connections: [],
      bltBlocks,
      flatText,
      varCount: continuousVars.length,
      eqCount: equations.length,
      paramCount: paramVars.length,
      clockCount,
      stateMachineCount: smCount,
      eventIndicatorCount,
    };
  }
  _lastDiagBinaryLength = 0;
  /**
   * Read error ranges from the already-populated binary buffer without
   * calling lsp_getDiagnostics again. Only valid after getDiagnostics().
   */
  readCachedErrorRanges() {
    const errorRanges = [];
    if (!this.exports.lsp_getBinaryBuffer || this._lastDiagBinaryLength === 0)
      return errorRanges;
    const mem32 = this._u32();
    const dirPtr = this.exports.lsp_getBinaryBuffer();
    for (let i = 0; i < this._lastDiagBinaryLength; i += 7) {
      errorRanges.push({
        start: mem32[(dirPtr >> 2) + i],
        end: mem32[(dirPtr >> 2) + i + 1],
      });
    }
    return errorRanges;
  }
  /**
   * Traverses the AST and returns a string representation in Lisp-like S-Expressions.
   * Useful for debugging syntax trees and writing test expectations.
   */
  getAstSExpr(astRoot, verbose = false) {
    if (!astRoot) return "";
    const lineStarts = this.getLineStarts();
    const mem32 = this._u32();
    // Reuse cached error ranges from the last getDiagnostics() call
    // instead of calling lsp_getDiagnostics again (avoids triple traversal)
    const _errorRanges = this.readCachedErrorRanges();
    const _printedErrors = new Set();
    const toSExpr = (ptr, currentOffset, depth) => {
      if (depth > 100) return { strs: ["(...)"], nextOffset: currentOffset };
      if (!ptr) return { strs: [], nextOffset: currentOffset };
      const typeFlags = mem32[ptr / 4];
      const typeId = typeFlags & 0xffff;
      let typeName =
        (this.syntaxNames && this.syntaxNames[typeId]) || `node_${typeId}`;
      if (typeName.startsWith("T_")) typeName = typeName.substring(2);
      const pad = _readNodePadding(mem32, ptr);
      const len = _readNodeByteLength(mem32, ptr);
      const startOffset = currentOffset + pad;
      const endOffset = startOffset + len;
      const startPos = this.offsetToPos(startOffset, lineStarts);
      const endPos = this.offsetToPos(endOffset, lineStarts);
      const posStr = `[${startPos.line}, ${startPos.character}] - [${endPos.line}, ${endPos.character}]`;
      const indent = "  ".repeat(depth);
      const flags = typeFlags >>> 16;
      const isInvisible = (flags & 4) !== 0;
      const shouldPrint =
        verbose ||
        (!typeName.startsWith("_") &&
          !typeName.startsWith('"') &&
          !typeName.startsWith("node_") &&
          !isInvisible);
      let childStrs = [];
      let childOffset = startOffset;
      let childPtr = _readNodeFirstChild(mem32, ptr);
      let slowPtr = childPtr;
      let step = 0;
      while (childPtr) {
        if (step !== 0 && childPtr === slowPtr) {
          childStrs.push("(CYCLE)");
          break;
        }
        const childResult = toSExpr(
          childPtr,
          childOffset,
          shouldPrint ? depth + 1 : depth,
        );
        for (const s of childResult.strs) {
          if (s) childStrs.push(s);
        }
        childOffset = childResult.nextOffset;
        childPtr = _readNodeNextSibling(mem32, childPtr);
        if (step % 2 === 1) slowPtr = _readNodeNextSibling(mem32, slowPtr);
        step++;
      }
      if (!shouldPrint) {
        return { strs: childStrs, nextOffset: endOffset };
      }
      let flagStr = "";
      if (flags & 256) flagStr += " (I)";
      if (flags & 128) flagStr += " (E)";
      if (flags & 16) flagStr += " (T)";
      let str = `(${typeName}${flagStr} ${posStr}`;
      if (childStrs.length > 0) {
        for (const cs of childStrs) {
          str += "\n" + indent + "  " + cs;
        }
      }
      return { strs: [str + ")"], nextOffset: endOffset };
    };
    const rootResult = toSExpr(astRoot, 0, 0);
    let str = rootResult.strs[0] || "";
    return str;
  }
  /**
   * Traverses the AST and returns an array of HTML strings representing the tree structure.
   * Used for the visual AST inspector.
   */
  getAstHtml(astRoot) {
    if (!astRoot) return [];
    const lineStarts = this.getLineStarts();
    const mem32 = this._u32();
    // Reuse cached error ranges from the last getDiagnostics() call
    const _errorRanges = this.readCachedErrorRanges();
    const _printedErrors = new Set();
    const lines = [];
    lines.push(
      `<style>.ast-node, .ast-error { cursor: pointer; margin-top: 4px; display: block; width: fit-content; } .ast-node { color: #0969da; } .ast-error { color: #cf222e; } .ast-node:hover > .hoverable-text, .ast-error:hover > .hoverable-text { text-decoration: underline; }</style>`,
    );
    const toHtml = (ptr, currentOffset, depth) => {
      if (lines.length > 5000) {
        if (
          lines[lines.length - 1] !==
          "<div style='margin-left: 15px; color: #cf222e;'>... AST Truncated (exceeded 5000 elements) ...</div>"
        ) {
          lines.push(
            "<div style='margin-left: 15px; color: #cf222e;'>... AST Truncated (exceeded 5000 elements) ...</div>",
          );
        }
        return currentOffset;
      }
      if (depth > 100) {
        lines.push("<div style='margin-left: 15px'>...</div>");
        return currentOffset;
      }
      if (!ptr) return currentOffset;
      const typeFlags = mem32[ptr / 4];
      const typeId = typeFlags & 0xffff;
      let typeName =
        (this.syntaxNames && this.syntaxNames[typeId]) || `node_${typeId}`;
      if (typeName.startsWith("T_")) typeName = typeName.substring(2);
      const pad = _readNodePadding(mem32, ptr);
      const len = _readNodeByteLength(mem32, ptr);
      const startOffset = currentOffset + pad;
      const endOffset = startOffset + len;
      const startPos = this.offsetToPos(startOffset, lineStarts);
      const endPos = this.offsetToPos(endOffset, lineStarts);
      const posStr = `<span style="color: #6e7781;">[${startPos.line}, ${startPos.character}] - [${endPos.line}, ${endPos.character}]</span>`;
      const flags = typeFlags >>> 16;
      const _isInvisible = (flags & 4) !== 0;
      const shouldPrint = true; // Debug: print all nodes
      let renderedChildren = 0;
      let childOffset = startOffset;
      let childPtr = _readNodeFirstChild(mem32, ptr);
      let slowPtr = childPtr;
      let step = 0;
      let nodeIndex = -1;
      if (shouldPrint) {
        const isGhost = len === 0 && typeName !== "ERROR";
        const nodeClass = isGhost ? "ast-node ghost-node" : "ast-node";
        nodeIndex = lines.length;
        lines.push(
          `<div class="${nodeClass}" style="margin-left: ${depth * 20}px;" onclick="window.highlightNode(${startPos.line}, ${startPos.character}, ${endPos.line}, ${endPos.character})"><span class="hoverable-text">${typeName} (pad=${pad}, len=${len}, childOffset=${childOffset}, ptr=${ptr})</span> ${posStr}</div>`,
        );
      }
      while (childPtr) {
        if (step !== 0 && childPtr === slowPtr) {
          if (shouldPrint) {
            lines.push(
              `<div style="margin-left: ${(depth + 1) * 20}px; color: #8c959f; margin-top: 4px;">CYCLE</div>`,
            );
          }
          break;
        }
        childOffset = toHtml(
          childPtr,
          childOffset,
          shouldPrint ? depth + 1 : depth,
        );
        renderedChildren++;
        childPtr = _readNodeNextSibling(mem32, childPtr);
        if (step % 2 === 1) slowPtr = _readNodeNextSibling(mem32, slowPtr);
        step++;
      }
      if (
        shouldPrint &&
        nodeIndex !== -1 &&
        len === 0 &&
        renderedChildren === 0 &&
        typeName !== "ERROR"
      ) {
        // Retrospectively add ghost-node class if it ended up having no children
        lines[nodeIndex] = lines[nodeIndex].replace(
          '"ast-node"',
          '"ast-node ghost-node"',
        );
      }
      return endOffset;
    };
    toHtml(astRoot, 0, 0);
    return lines;
  }
  astListeners = [];
  addAstChangeListener(listener) {
    this.astListeners.push(listener);
  }
  /**
   * Appends a child to a parent node in O(1) using a JS-side tail pointer cache.
   * Falls back to the WASM ast_appendChild if the cache misses or the export is unavailable.
   */
  appendChild(parentPtr, childPtr) {
    if (!parentPtr || !childPtr) return;
    const mem32 = this._u32();
    const lastChild = this._childTailCache.get(parentPtr);
    if (lastChild !== undefined) {
      // Wire nextSibling of the cached tail → new child
      _writeNodeNextSibling(mem32, lastChild, childPtr);
    } else {
      // Check if parent already has a firstChild
      const firstChild = _readNodeFirstChild(mem32, parentPtr);
      if (firstChild === 0) {
        mem32[(parentPtr + 12) / 4] = childPtr;
      } else if (this.exports.ast_appendChild) {
        // Fallback: let WASM walk the chain (cold path)
        this.exports.ast_appendChild(parentPtr, childPtr);
        this._childTailCache.set(parentPtr, childPtr);
        return;
      }
    }
    this._childTailCache.set(parentPtr, childPtr);
  }
  /**
   * Performs a full non-incremental parse of the given text buffer.
   * Used as a fallback or for initial parsing.
   */
  parse(
    text,
    editStartOrEdits = 0,
    editOldEnd = 0,
    editNewEnd = 0,
    uri,
    oldRoot,
  ) {
    const getInputBuf =
      this.exports.getInputBuffer || this.exports.lsp_getInputBuffer;
    if (!this.exports.parse || !getInputBuf) return 0;
    this._cachedLineStarts = null; // Invalidate cached line starts on edit
    this._childTailCache.clear(); // Invalidate tail pointers on edit
    if (this.exports.abortSuspend) this.exports.abortSuspend();
    const prevAstRoot = uri ? this.getDocumentRoot(uri) : 0;
    const hashTargetRoot =
      oldRoot !== undefined
        ? oldRoot
        : Array.isArray(editStartOrEdits) &&
            typeof editOldEnd === "number" &&
            editOldEnd > 0
          ? editOldEnd
          : prevAstRoot !== 0
            ? prevAstRoot
            : 0;
    if (hashTargetRoot > 0 && this.exports.lsp_computeNodeMerkleHash) {
      this.exports.lsp_computeNodeMerkleHash(hashTargetRoot);
    }
    if (
      typeof editStartOrEdits === "number" &&
      uri !== undefined &&
      uri === this._lastInputBufferUri &&
      prevAstRoot > 0 &&
      (oldRoot === undefined || oldRoot === prevAstRoot) &&
      editOldEnd >= editStartOrEdits &&
      editNewEnd >= editStartOrEdits &&
      (editOldEnd > 0 || editNewEnd > 0) &&
      text.length ===
        this._lastInputBufferLength -
          (editOldEnd - editStartOrEdits) +
          (editNewEnd - editStartOrEdits)
    ) {
      const incRoot = this.parseIncremental(
        text.slice(editStartOrEdits, editNewEnd),
        editStartOrEdits,
        editOldEnd - editStartOrEdits,
        text.length,
        uri,
      );
      if (incRoot > 0) {
        this.uriSourceCode.set(uri, text);
      }
      return incRoot;
    }
    const lenBytes = text.length * 2;
    const textPtr = this.exports.ensureInputBuffer
      ? this.exports.ensureInputBuffer(lenBytes)
      : getInputBuf();
    const memArray16 = this._u16();
    const base16 = textPtr >>> 1;
    for (let i = 0; i < text.length; i++) {
      memArray16[base16 + i] = text.charCodeAt(i);
    }
    this._inputEncoding = 1;
    const div = this.getEncodingDiv();
    const inputLen = this.isCharOffsetKernel() ? text.length : lenBytes;
    if (this.exports.lsp_setInputEncoding) this.exports.lsp_setInputEncoding(1);
    else if (this.exports.setInputEncoding) this.exports.setInputEncoding(1);
    if (this.exports.lsp_setInputLength)
      this.exports.lsp_setInputLength(inputLen);
    else if (this.exports.setInputLength) this.exports.setInputLength(inputLen);
    this.currentInputLength = text.length;
    this._lastInputBufferUri = uri;
    this._lastInputBufferLength = uri ? text.length : 0;
    let baseRoot =
      oldRoot !== undefined
        ? oldRoot
        : Array.isArray(editStartOrEdits) &&
            typeof editOldEnd === "number" &&
            editOldEnd > 0
          ? editOldEnd
          : prevAstRoot !== 0
            ? prevAstRoot
            : 0;
    const fileId = uri ? this.getFileId(uri) : 0;
    let effectivePrevRoot = prevAstRoot;
    if (fileId !== 0 && this._compactDocumentBeforeReparse(fileId, uri)) {
      baseRoot = 0;
      effectivePrevRoot = 0;
    }
    if (fileId !== 0 && this.exports.setAllocDocument) {
      this.exports.setAllocDocument(fileId);
    }
    let newAstRoot = 0;
    try {
      if (Array.isArray(editStartOrEdits)) {
        const edits = editStartOrEdits;
        if (
          baseRoot !== 0 &&
          edits.length > 0 &&
          this.exports.parseWithEdits &&
          this.exports.atomicChunkAlloc
        ) {
          // Reuse a scratch buffer: atomicChunkAlloc memory is never freed, so allocating
          // per call leaked 12 bytes per edit on every keystroke.
          if (this._editsScratchCapacity < edits.length) {
            this._editsScratchCapacity = Math.max(16, edits.length * 2);
            this._editsScratchPtr = this.exports.atomicChunkAlloc(
              this._editsScratchCapacity * 12,
            );
          }
          const editsPtr = this._editsScratchPtr;
          const mem32 = this._u32();
          for (let i = 0; i < edits.length; i++) {
            const base = (editsPtr >>> 2) + i * 3;
            mem32[base] = edits[i].startOffset * div;
            mem32[base + 1] = edits[i].oldEndOffset * div;
            mem32[base + 2] = edits[i].newEndOffset * div;
          }
          newAstRoot = this.exports.parseWithEdits(
            baseRoot,
            editsPtr,
            edits.length,
          );
        } else {
          baseRoot = 0;
          newAstRoot = this.exports.parse(0, 0, 0, inputLen);
        }
      } else {
        let editStart =
          typeof editStartOrEdits === "number" ? editStartOrEdits : 0;
        let editStartByte = editStart * div;
        let editOldEndByte = editOldEnd * div;
        let editNewEndByte = editNewEnd * div;
        if (
          baseRoot === 0 ||
          (editStartByte === 0 && editOldEndByte === 0 && editNewEndByte === 0)
        ) {
          editNewEndByte = inputLen;
          baseRoot = 0;
          editStartByte = 0;
          editOldEndByte = 0;
        }
        newAstRoot = this.exports.parse(
          baseRoot,
          editStartByte,
          editOldEndByte,
          editNewEndByte,
        );
      }
    } finally {
      if (fileId !== 0 && this.exports.setAllocDocument) {
        this.exports.setAllocDocument(0);
      }
    }
    if (this.astListeners.length > 0) {
      if (effectivePrevRoot !== 0) {
        for (const listener of this.astListeners) {
          this.walkAstDiff(effectivePrevRoot, newAstRoot, listener);
        }
      } else if (newAstRoot !== 0) {
        for (const listener of this.astListeners) {
          this.walkAstDiff(0, newAstRoot, listener);
        }
      }
    }
    const isCatastrophic = this.exports.lsp_isCatastrophicError
      ? this.exports.lsp_isCatastrophicError()
      : false;
    if (isCatastrophic) {
      this.lastAstRoot = 0;
      if (uri) this.setDocumentRoot(uri, 0);
    } else {
      this.lastAstRoot = newAstRoot;
      if (uri) {
        this.setDocumentRoot(uri, newAstRoot);
        this.uriSourceCode.set(uri, text);
      }
      if (newAstRoot > 0) {
        this.rootSourceCode.set(newAstRoot, text);
        if (this.rootSourceCode.size > 2048) {
          const firstKey = this.rootSourceCode.keys().next().value;
          if (firstKey !== undefined) this.rootSourceCode.delete(firstKey);
        }
        if (baseRoot === 0 && fileId !== 0) {
          this._recordDocBaselineChunks(fileId);
        }
      }
    }
    this.checkMemoryQuota();
    this.scheduleCompaction(false);
    return newAstRoot;
  }
  /**
   * Compares two ASTs generated before and after an edit, and emits
   * a minimal sequence of insertion, deletion, and update events.
   *
   * This bridges the gap between tree-sitter's internal incremental parsing state
   * and higher-level tooling (like the LSP reasoner) that needs to know exactly
   * what semantic nodes changed.
   */
  walkAstDiff(oldRoot, newRoot, listener) {
    let mem32 = this._u32();
    const getMem32 = () => {
      if (mem32.buffer !== this.wasmMemory.buffer || mem32.byteLength === 0) {
        mem32 = this._u32();
      }
      return mem32;
    };
    let opsCount = 0;
    const MAX_DIFF_OPS = 50000;
    const fieldIdToName = [];
    for (const [name, id] of Object.entries(this.fieldNames || FIELD_NAMES)) {
      fieldIdToName[id] = name;
    }
    const getChildren = (ptr) => {
      const mem32 = getMem32();
      const children = [];
      const firstChild = _readNodeFirstChild(mem32, ptr);
      let curr = firstChild;
      const typeFlags = mem32[ptr / 4];
      const parentTypeId = typeFlags & 0xffff;
      let childIndex = 0;
      let slow = curr;
      let step = 0;
      while (curr !== 0 && childIndex < 5000) {
        if (opsCount >= MAX_DIFF_OPS) break;
        opsCount++;
        let fieldId = -1;
        if (this.exports.getFieldIdForChild) {
          try {
            const currType = mem32[curr / 4] & 0xffff;
            fieldId = this.exports.getFieldIdForChild(
              parentTypeId,
              childIndex,
              currType,
              0,
            );
          } catch {
            fieldId = -1;
          }
        }
        const field = fieldId >= 0 ? fieldIdToName[fieldId] : null;
        children.push({ ptr: curr, field });
        curr = _readNodeNextSibling(getMem32(), curr);
        if (step % 2 === 1) slow = _readNodeNextSibling(getMem32(), slow);
        if (step > 0 && slow === curr) break;
        step++;
        childIndex++;
      }
      return children;
    };
    const getFlattenedChildren = (startPtr) => {
      if (!startPtr) return [];
      const children = [];
      let currentAccumulatedPad = 0;
      const stack = [];
      let nodePtr = startPtr;
      let parentField = null;
      let childPtr = _readNodeFirstChild(getMem32(), nodePtr);
      let childIndex = 0;
      let step = 0;
      let slowPtr = childPtr;
      while (true) {
        if (childPtr !== 0) {
          if (step > 0 && slowPtr === childPtr) {
            childPtr = 0;
            continue;
          }
          const mem32 = getMem32();
          const cTypeFlags = mem32[childPtr / 4];
          const typeId = cTypeFlags & 0xffff;
          const cFlags = cTypeFlags >>> 16;
          let typeName =
            (this.syntaxNames && this.syntaxNames[typeId]) || `node_${typeId}`;
          const isInvisible = (cFlags & 4) !== 0 || typeName.startsWith("_");
          const parentTypeId = mem32[nodePtr / 4] & 0xffff;
          let fieldId = -1;
          if (this.exports.getFieldIdForChild) {
            try {
              fieldId = this.exports.getFieldIdForChild(
                parentTypeId,
                childIndex,
                typeId,
                0,
              );
            } catch {
              fieldId = -1;
            }
          }
          const field =
            fieldId >= 0
              ? fieldIdToName[fieldId]
              : isInvisible
                ? parentField
                : null;
          const childPad = _readNodePadding(mem32, childPtr);
          const childLen = _readNodeByteLength(mem32, childPtr);
          const hasChildren = _readNodeFirstChild(mem32, childPtr) !== 0;
          if (isInvisible) {
            if (hasChildren) {
              currentAccumulatedPad += childPad;
              stack.push({
                nodePtr,
                parentField,
                childPtr: _readNodeNextSibling(mem32, childPtr),
                childIndex: childIndex + 1,
                step: step + 1,
                slowPtr:
                  step % 2 === 1
                    ? _readNodeNextSibling(mem32, slowPtr)
                    : slowPtr,
              });
              nodePtr = childPtr;
              parentField = field;
              childPtr = _readNodeFirstChild(mem32, nodePtr);
              childIndex = 0;
              step = 0;
              slowPtr = childPtr;
              continue;
            } else {
              currentAccumulatedPad += childPad + childLen;
            }
          } else {
            children.push({
              ptr: childPtr,
              field,
              fieldId,
              invisiblePad: currentAccumulatedPad,
            });
            currentAccumulatedPad = 0;
          }
          childPtr = _readNodeNextSibling(mem32, childPtr);
          if (step % 2 === 1) slowPtr = _readNodeNextSibling(mem32, slowPtr);
          step++;
          childIndex++;
        } else {
          if (stack.length === 0) break;
          const state = stack.pop();
          nodePtr = state.nodePtr;
          parentField = state.parentField;
          childPtr = state.childPtr;
          childIndex = state.childIndex;
          step = state.step;
          slowPtr = state.slowPtr;
        }
      }
      return children;
    };
    const buildInsertions = (startPtr, initialInvisiblePad = 0) => {
      if (!startPtr) return;
      const stack = [{ ptr: startPtr, invisiblePad: initialInvisiblePad }];
      while (stack.length > 0) {
        if (opsCount >= MAX_DIFF_OPS) throw new Error("MAX_DIFF_OPS");
        opsCount++;
        const item = stack.pop();
        const ptr = item.ptr;
        if (!ptr) continue;
        const mem32 = getMem32();
        const typeFlags = mem32[ptr / 4];
        const typeId = typeFlags & 0xffff;
        let typeName =
          (this.syntaxNames && this.syntaxNames[typeId]) || `node_${typeId}`;
        if (typeName.startsWith("T_")) typeName = typeName.substring(2);
        let pad = _readNodePadding(mem32, ptr);
        const len = _readNodeByteLength(mem32, ptr);
        const children = getFlattenedChildren(ptr);
        pad += item.invisiblePad;
        const flags = typeFlags >>> 16;
        listener.onNodeInserted(
          ptr,
          typeId,
          typeName,
          pad,
          len,
          flags,
          children,
        );
        // Push children in reverse so they are processed in forward order
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push({
            ptr: children[i].ptr,
            invisiblePad: children[i].invisiblePad,
          });
        }
      }
    };
    const buildDeletions = (startPtr) => {
      if (!startPtr) return;
      const stack = [startPtr];
      while (stack.length > 0) {
        if (opsCount >= MAX_DIFF_OPS) throw new Error("MAX_DIFF_OPS");
        opsCount++;
        const ptr = stack.pop();
        if (!ptr) continue;
        listener.onNodeDeleted(ptr);
        const children = getChildren(ptr);
        for (let i = children.length - 1; i >= 0; i--) {
          stack.push(children[i].ptr);
        }
      }
    };
    const diffNodes = (
      oldPtr,
      newPtr,
      oldInvisiblePad = 0,
      newInvisiblePad = 0,
    ) => {
      if (opsCount >= MAX_DIFF_OPS) throw new Error("MAX_DIFF_OPS");
      if (oldPtr === newPtr && oldInvisiblePad === newInvisiblePad) {
        if (oldPtr !== oldRoot) {
          const mem32r = getMem32();
          const retFlags = mem32r[newPtr / 4] >>> 16;
          listener.onNodeRetained(newPtr, retFlags);
          return;
        }
      }
      if (oldPtr === newPtr && oldInvisiblePad !== newInvisiblePad) {
        const mem32 = getMem32();
        const newTypeFlags = mem32[newPtr / 4];
        const newTypeId = newTypeFlags & 0xffff;
        let typeName =
          (this.syntaxNames && this.syntaxNames[newTypeId]) ||
          `node_${newTypeId}`;
        if (typeName.startsWith("T_")) typeName = typeName.substring(2);
        let pad = _readNodePadding(mem32, newPtr);
        const len = _readNodeByteLength(mem32, newPtr);
        const flags = newTypeFlags >>> 16;
        const newCh = getFlattenedChildren(newPtr);
        pad += newInvisiblePad;
        listener.onNodeUpdated(
          newPtr,
          oldPtr,
          newTypeId,
          typeName,
          pad,
          len,
          flags,
          newCh,
        );
        opsCount++;
        return;
      }
      if (!oldPtr) {
        buildInsertions(newPtr, newInvisiblePad);
        return;
      }
      if (!newPtr) {
        buildDeletions(oldPtr);
        return;
      }
      const mem32 = getMem32();
      const oldTypeId = mem32[oldPtr / 4] & 0xffff;
      const newTypeId = mem32[newPtr / 4] & 0xffff;
      if (oldTypeId !== newTypeId) {
        buildDeletions(oldPtr);
        buildInsertions(newPtr, newInvisiblePad);
        return;
      }
      const newTypeFlags = mem32[newPtr / 4];
      let typeName =
        (this.syntaxNames && this.syntaxNames[newTypeId]) ||
        `node_${newTypeId}`;
      if (typeName.startsWith("T_")) typeName = typeName.substring(2);
      let pad = _readNodePadding(mem32, newPtr);
      const len = _readNodeByteLength(mem32, newPtr);
      const oldCh = getFlattenedChildren(oldPtr);
      const newCh = getFlattenedChildren(newPtr);
      pad += newInvisiblePad;
      const flags = newTypeFlags >>> 16;
      listener.onNodeUpdated(
        newPtr,
        oldPtr,
        newTypeId,
        typeName,
        pad,
        len,
        flags,
        newCh,
      );
      opsCount++;
      let start = 0;
      while (
        start < oldCh.length &&
        start < newCh.length &&
        oldCh[start].ptr === newCh[start].ptr
      ) {
        if (oldCh[start].invisiblePad !== newCh[start].invisiblePad) break;
        const mem32s = getMem32();
        const sFlags = mem32s[newCh[start].ptr / 4] >>> 16;
        listener.onNodeRetained(newCh[start].ptr, sFlags);
        start++;
      }
      let oldEnd = oldCh.length - 1;
      let newEnd = newCh.length - 1;
      while (
        oldEnd >= start &&
        newEnd >= start &&
        oldCh[oldEnd].ptr === newCh[newEnd].ptr
      ) {
        if (oldCh[oldEnd].invisiblePad !== newCh[newEnd].invisiblePad) break;
        oldEnd--;
        newEnd--;
      }
      const maxMiddle = Math.max(oldEnd - start + 1, newEnd - start + 1);
      if (
        maxMiddle === 1 &&
        oldEnd - start + 1 === 1 &&
        newEnd - start + 1 === 1
      ) {
        const oPtr = oldCh[start].ptr;
        const nPtr = newCh[start].ptr;
        const oPad = oldCh[start].invisiblePad;
        const nPad = newCh[start].invisiblePad;
        if (oPtr && nPtr) diffNodes(oPtr, nPtr, oPad, nPad);
        else if (nPtr) buildInsertions(nPtr, nPad);
        else if (oPtr) buildDeletions(oPtr);
      } else {
        for (let i = start; i <= oldEnd; i++) {
          if (oldCh[i].ptr) buildDeletions(oldCh[i].ptr);
        }
        for (let i = start; i <= newEnd; i++) {
          if (newCh[i].ptr)
            buildInsertions(newCh[i].ptr, newCh[i].invisiblePad);
        }
      }
      for (let i = newEnd + 1; i < newCh.length; i++) {
        const mem32e = getMem32();
        const eFlags = mem32e[newCh[i].ptr / 4] >>> 16;
        listener.onNodeRetained(newCh[i].ptr, eFlags);
      }
    };
    if (!oldRoot && listener.onFullReset) {
      listener.onFullReset(newRoot);
    }
    try {
      if (oldRoot) {
        diffNodes(oldRoot, newRoot);
      } else {
        buildInsertions(newRoot);
      }
    } catch (e) {
      console.warn("AST diff fallback due to:", e?.message || e);
      if (listener.onFullReset) {
        listener.onFullReset(newRoot);
      } else if (oldRoot) {
        listener.onNodeDeleted(oldRoot);
      }
      if (newRoot) {
        opsCount = 0;
        try {
          buildInsertions(newRoot);
        } catch {
          // Suppress fallback bounds
        }
      }
    }
  }
}
/**
 * A Tree-sitter compatible facade for a ModelScript AST Node.
 * Supports zero-copy traversal, field queries, positional lookups,
 * and standard Tree-sitter inspection methods.
 */
export class SyntaxNode {
  tree;
  ptr;
  _startOffset;
  parent;
  _cachedPad;
  _cachedLen;
  _cachedTypeId;
  _cachedChildren = null;
  _cachedNamedChildren = null;
  _cachedText = null;
  _fieldId = -1;
  _nextSibling = undefined;
  _prevSibling = undefined;
  _nextNamedSibling = undefined;
  _prevNamedSibling = undefined;
  constructor(
    tree,
    ptr,
    _startOffset,
    parent,
    _cachedPad,
    _cachedLen,
    _cachedTypeId,
    fieldId = -1,
  ) {
    this.tree = tree;
    this.ptr = ptr;
    this._startOffset = _startOffset;
    this.parent = parent;
    this._cachedPad = _cachedPad;
    this._cachedLen = _cachedLen;
    this._cachedTypeId = _cachedTypeId;
    this._fieldId = fieldId;
  }
  /** Unique integer ID for this node (pointer address). */
  get id() {
    return this.ptr;
  }
  /** Gets the semantic type name of this node (e.g., 'ModelicaClassDefinition'). */
  get type() {
    if (this._cachedTypeId === 0) return "ERROR";
    let name =
      (this.tree.facade?.syntaxNames &&
        this.tree.facade.syntaxNames[this._cachedTypeId]) ||
      (SYNTAX_NAMES && SYNTAX_NAMES[this._cachedTypeId]) ||
      `node_${this._cachedTypeId}`;
    if (name.startsWith("T_")) name = name.substring(2);
    return name;
  }
  /** Numeric type identifier for this node. */
  get typeId() {
    return this._cachedTypeId;
  }
  /** Grammar type identifier matching typeId. */
  get grammarId() {
    return this._cachedTypeId;
  }
  /** Semantic grammar type name. */
  get grammarType() {
    return this.type;
  }
  /** Gets the lower 32 bits of the subtree's 64-bit FNV-1a Merkle hash (computed lazily if deferred). */
  get merkleLow() {
    if (!this.ptr) return 0;
    const low = _readNodeMerkleLow(this.tree.mem32, this.ptr);
    if (low === 0 && _readNodeMerkleHigh(this.tree.mem32, this.ptr) === 0) {
      const fn = this.tree.facade?.exports?.getNodeMerkleLow;
      if (typeof fn === "function") return fn(this.ptr) >>> 0;
    }
    return low;
  }
  get merkleHigh() {
    if (!this.ptr) return 0;
    const high = _readNodeMerkleHigh(this.tree.mem32, this.ptr);
    if (high === 0 && _readNodeMerkleLow(this.tree.mem32, this.ptr) === 0) {
      const fn = this.tree.facade?.exports?.getNodeMerkleHigh;
      if (typeof fn === "function") return fn(this.ptr) >>> 0;
    }
    return high;
  }
  get text() {
    if (this._cachedText !== null) return this._cachedText;
    const enc = this.tree.facade?.getInputEncoding
      ? this.tree.facade.getInputEncoding()
      : (this.tree._encoding ?? 1);
    if (this.tree.sourceCode) {
      if (enc === 3 || enc === 4) {
        return (this._cachedText = Array.from(this.tree.sourceCode)
          .slice(this.startIndex, this.endIndex)
          .join(""));
      }
      return (this._cachedText = this.tree.sourceCode.substring(
        this.startIndex,
        this.endIndex,
      ));
    }
    if ((enc === 0 || enc === 3 || enc === 4) && this.tree.facade?.wasmMemory) {
      const getInputBuf =
        this.tree.facade.exports.getInputBuffer ||
        this.tree.facade.exports.lsp_getInputBuffer;
      if (getInputBuf) {
        const inputBufPtr = getInputBuf();
        const rawBytes = new Uint8Array(
          this.tree.facade.wasmMemory.buffer,
          inputBufPtr + this._startOffset + this._cachedPad,
          this._cachedLen,
        );
        if (enc === 3 || enc === 4) {
          const view = new DataView(
            rawBytes.buffer,
            rawBytes.byteOffset,
            rawBytes.byteLength,
          );
          const cps = [];
          for (let k = 0; k + 3 < this._cachedLen; k += 4) {
            cps.push(view.getUint32(k, enc === 3));
          }
          return (this._cachedText = String.fromCodePoint(...cps));
        }
        return (this._cachedText =
          typeof TextDecoder !== "undefined"
            ? new TextDecoder("utf-8").decode(rawBytes)
            : String.fromCharCode(...rawBytes));
      }
    }
    return "";
  }
  /**
   * The encoding divisor to convert raw WASM byte offsets to character offsets.
   * UTF-16 (encoding 1 or 2) → div 2; UTF-32 (encoding 3 or 4) → div 4; else 1.
   * Cached per-access via the facade; the encoding never changes mid-session.
   */
  get _encodingDiv() {
    if (typeof this.tree?._encMult === "number") {
      return this.tree._encMult;
    }
    if (this.tree.facade?.isCharOffsetKernel?.()) return 1;
    const enc = this.tree.facade?.getInputEncoding
      ? this.tree.facade.getInputEncoding()
      : (this.tree._encoding ?? 1);
    return enc === 1 || enc === 2 ? 2 : enc === 3 || enc === 4 ? 4 : 1;
  }
  /** The start character offset of this node within the source text. */
  get startOffset() {
    return Math.floor(
      (this._startOffset + this._cachedPad) / this._encodingDiv,
    );
  }
  /** The end character offset of this node within the source text. */
  get endOffset() {
    return Math.floor(
      (this._startOffset + this._cachedPad + this._cachedLen) /
        this._encodingDiv,
    );
  }
  /** The start character index of the node. Alias for {@link startOffset}. */
  get startIndex() {
    return this.startOffset;
  }
  /** The end character index of the node. Alias for {@link endOffset}. */
  get endIndex() {
    return this.endOffset;
  }
  /** The start byte offset of this node within the UTF-8 source text. */
  get startByte() {
    return this.tree.offsetToByte
      ? this.tree.offsetToByte(this.startIndex)
      : this.startIndex;
  }
  /** The end byte offset of this node within the UTF-8 source text. */
  get endByte() {
    return this.tree.offsetToByte
      ? this.tree.offsetToByte(this.endIndex)
      : this.endIndex;
  }
  /**
   * Returns true if this node was inserted by the parser to recover from a syntax error.
   */
  get isMissing() {
    if (this.ptr === 0) return false;
    const typeFlags = this.tree.mem32[this.ptr / 4];
    const flags = typeFlags >>> 16;
    return (flags & 256) !== 0;
  }
  /** Returns true if this node is an extra token (comment/whitespace). */
  get isExtra() {
    return false;
  }
  /** Returns true if this node has been edited. */
  get hasChanges() {
    return false;
  }
  /** The parse state of the node. */
  get parseState() {
    return 0;
  }
  /** The next parse state of the node. */
  get nextParseState() {
    return 0;
  }
  /** The line and column where this node starts. */
  get startPosition() {
    return this.tree.offsetToPoint(this._startOffset + this._cachedPad);
  }
  /** The line and column where this node ends. */
  get endPosition() {
    return this.tree.offsetToPoint(
      this._startOffset + this._cachedPad + this._cachedLen,
    );
  }
  /**
   * Returns a list of all visible child nodes by walking the WASM sibling linked list.
   * Recursively flattens invisible nodes (e.g., anonymous sequences) into their parents.
   */
  get children() {
    if (this._cachedChildren !== null) {
      return this._cachedChildren;
    }
    let mem32 = this.tree.mem32;
    const exports = this.tree.facade?.exports;
    const kids = [];
    const stack = [];
    let currentChildPtr = _readNodeFirstChild(mem32, this.ptr);
    let currentOffset = this._startOffset + this._cachedPad;
    let parentTypeId = this._cachedTypeId;
    let childIndex = 0;
    let inheritedFieldId = -1;
    while (true) {
      if (currentChildPtr !== 0) {
        const typeFlags = mem32[currentChildPtr / 4];
        const typeId = typeFlags & 0xffff;
        const flags = typeFlags >>> 16;
        const name =
          (this.tree.facade?.syntaxNames &&
            this.tree.facade.syntaxNames[typeId]) ||
          (SYNTAX_NAMES && SYNTAX_NAMES[typeId]) ||
          `node_${typeId}`;
        const pad = _readNodePadding(mem32, currentChildPtr);
        const len = _readNodeByteLength(mem32, currentChildPtr);
        const isInvisible = (flags & 4) !== 0;
        let directFieldId = -1;
        if (exports?.getFieldIdForChild && parentTypeId > 0) {
          try {
            directFieldId = exports.getFieldIdForChild(
              parentTypeId,
              childIndex,
              typeId,
              0,
            );
            mem32 = this.tree.mem32;
          } catch {}
        }
        let fieldId = directFieldId > 0 ? directFieldId : inheritedFieldId;
        if (
          directFieldId <= 0 &&
          fieldId > 0 &&
          (name.startsWith('"') || name.startsWith("'"))
        ) {
          fieldId = -1;
        }
        const nextChildPtr = _readNodeNextSibling(mem32, currentChildPtr);
        const nextOffset = currentOffset + pad + len;
        if (name.startsWith("_") || isInvisible) {
          stack.push({
            nextChildPtr,
            nextOffset,
            parentTypeId,
            childIndex: childIndex + 1,
            inheritedFieldId,
          });
          currentChildPtr = _readNodeFirstChild(mem32, currentChildPtr);
          currentOffset = currentOffset + pad;
          parentTypeId = typeId;
          childIndex = 0;
          inheritedFieldId =
            directFieldId > 0 ? directFieldId : inheritedFieldId;
          continue;
        } else {
          kids.push(
            new SyntaxNode(
              this.tree,
              currentChildPtr,
              currentOffset,
              this,
              pad,
              len,
              typeId,
              fieldId,
            ),
          );
          childIndex++;
        }
        currentOffset = nextOffset;
        currentChildPtr = nextChildPtr;
      } else {
        if (stack.length === 0) break;
        const state = stack.pop();
        currentChildPtr = state.nextChildPtr;
        currentOffset = state.nextOffset;
        parentTypeId = state.parentTypeId;
        childIndex = state.childIndex;
        inheritedFieldId = state.inheritedFieldId;
      }
    }
    for (let i = 0; i < kids.length; i++) {
      kids[i]._prevSibling = i > 0 ? kids[i - 1] : null;
      kids[i]._nextSibling = i < kids.length - 1 ? kids[i + 1] : null;
    }
    this._cachedChildren = kids;
    return kids;
  }
  /** Gets all named children (excluding anonymous tokens and punctuation). */
  get namedChildren() {
    if (this._cachedNamedChildren !== null) {
      return this._cachedNamedChildren;
    }
    const named = this.children.filter((k) => k.isNamed);
    for (let i = 0; i < named.length; i++) {
      named[i]._prevNamedSibling = i > 0 ? named[i - 1] : null;
      named[i]._nextNamedSibling = i < named.length - 1 ? named[i + 1] : null;
    }
    this._cachedNamedChildren = named;
    return this._cachedNamedChildren;
  }
  /** Gets the number of children the node has. */
  get childCount() {
    return this.children.length;
  }
  /** Gets the number of named children the node has. */
  get namedChildCount() {
    return this.namedChildren.length;
  }
  /** Gets the first child of the node. */
  get firstChild() {
    const kids = this.children;
    return kids.length > 0 ? kids[0] : null;
  }
  /** Gets the last child of the node. */
  get lastChild() {
    const kids = this.children;
    return kids.length > 0 ? kids[kids.length - 1] : null;
  }
  /** Gets the first named child of the node. */
  get firstNamedChild() {
    const named = this.namedChildren;
    return named.length > 0 ? named[0] : null;
  }
  /** Gets the last named child of the node. */
  get lastNamedChild() {
    const named = this.namedChildren;
    return named.length > 0 ? named[named.length - 1] : null;
  }
  /** Gets the next sibling of the node. */
  get nextSibling() {
    if (this._nextSibling !== undefined) {
      return this._nextSibling;
    }
    if (!this.parent) return null;
    this.parent.children;
    return this._nextSibling ?? null;
  }
  /** Gets the previous sibling of the node. */
  get previousSibling() {
    if (this._prevSibling !== undefined) {
      return this._prevSibling;
    }
    if (!this.parent) return null;
    this.parent.children;
    return this._prevSibling ?? null;
  }
  /** Gets the next named sibling of the node. */
  get nextNamedSibling() {
    if (this._nextNamedSibling !== undefined) {
      return this._nextNamedSibling;
    }
    if (!this.parent) return null;
    this.parent.namedChildren;
    return this._nextNamedSibling ?? null;
  }
  /** Gets the previous named sibling of the node. */
  get previousNamedSibling() {
    if (this._prevNamedSibling !== undefined) {
      return this._prevNamedSibling;
    }
    if (!this.parent) return null;
    this.parent.namedChildren;
    return this._prevNamedSibling ?? null;
  }
  /** Gets the child at the specified index. */
  child(index) {
    const kids = this.children;
    if (index >= 0 && index < kids.length) return kids[index];
    return null;
  }
  /** Gets the named child at the specified index. */
  namedChild(index) {
    const named = this.namedChildren;
    if (index >= 0 && index < named.length) return named[index];
    return null;
  }
  /** Finds the first child whose endIndex is greater than the given index. */
  firstChildForIndex(index) {
    for (const child of this.children) {
      if (child.endIndex > index) return child;
    }
    return null;
  }
  /** Finds the first named child whose endIndex is greater than the given index. */
  firstNamedChildForIndex(index) {
    for (const child of this.namedChildren) {
      if (child.endIndex > index) return child;
    }
    return null;
  }
  /**
   * Helper that tests if this node or its WASM subtree contains targetPtr.
   */
  containsPtr(targetPtr) {
    if (this.ptr === targetPtr) return true;
    if (this.ptr === 0 || targetPtr === 0) return false;
    const mem32 = this.tree.mem32;
    const stack = [_readNodeFirstChild(mem32, this.ptr)];
    while (stack.length > 0) {
      const p = stack.pop();
      if (p === 0) continue;
      if (p === targetPtr) return true;
      const sib = _readNodeNextSibling(mem32, p);
      if (sib !== 0) stack.push(sib);
      const ch = _readNodeFirstChild(mem32, p);
      if (ch !== 0) stack.push(ch);
    }
    return false;
  }
  /**
   * Looks up a child node by numeric field ID.
   */
  childForFieldId(fieldId) {
    for (const kid of this.children) {
      if (kid._fieldId === fieldId) return kid;
    }
    if (!this.tree.facade.exports?.getChildByFieldId || !this.ptr) return null;
    const childPtr = this.tree.facade.exports.getChildByFieldId(
      this.ptr,
      fieldId,
    );
    if (!childPtr) return null;
    const kids = this.children;
    for (const kid of kids) {
      if (kid.ptr === childPtr || kid.containsPtr(childPtr)) return kid;
    }
    return null;
  }
  /**
   * Looks up a named field on this node and returns the corresponding child syntax node.
   */
  childForFieldName(name) {
    const fieldNames = this.tree?.facade?.fieldNames ?? FIELD_NAMES;
    const snake = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    const camel = name.replace(/_([a-z])/g, (_, g) => g.toUpperCase());
    const fieldId = fieldNames[name] ?? fieldNames[snake] ?? fieldNames[camel];
    if (fieldId !== undefined) {
      // The grammar declares this field: an absent optional field must yield null,
      // never an unrelated sibling that happens to share the rule name.
      return this.childForFieldId(fieldId);
    }
    // Undeclared field name: treat it as a child-type lookup (snake_case or camelCase).
    for (const kid of this.children) {
      const kt = kid.type;
      if (kt === name || kt === snake || kt === camel) return kid;
    }
    return null;
  }
  /**
   * Returns all child nodes matching the given numeric field ID (e.g. for repeated fields).
   */
  childrenForFieldId(fieldId) {
    const kids = this.children;
    const matches = [];
    for (const kid of kids) {
      if (kid._fieldId === fieldId) {
        matches.push(kid);
      }
    }
    if (matches.length > 0) return matches;
    const exports = this.tree.facade?.exports;
    if (exports?.getChildrenByFieldId && exports?.fieldCursorNext && this.ptr) {
      try {
        const cursor = exports.getChildrenByFieldId(this.ptr, fieldId);
        if (cursor) {
          const ptrs = [];
          let p = exports.fieldCursorNext(cursor);
          while (p !== 0) {
            ptrs.push(p);
            p = exports.fieldCursorNext(cursor);
          }
          if (exports.releaseFieldCursor) {
            exports.releaseFieldCursor(cursor);
          }
          if (ptrs.length > 0) {
            const result = [];
            for (const ptr of ptrs) {
              const found = kids.find(
                (k) => k.ptr === ptr || k.containsPtr(ptr),
              );
              if (found && !result.includes(found)) {
                result.push(found);
              }
            }
            if (result.length > 0) return result;
          }
        }
      } catch {}
    }
    const single = this.childForFieldId(fieldId);
    if (!single) return [];
    return [single];
  }
  /**
   * Returns all child nodes matching the given field name.
   */
  childrenForFieldName(name) {
    const fieldNames = this.tree?.facade?.fieldNames ?? FIELD_NAMES;
    const snake = name.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();
    const camel = name.replace(/_([a-z])/g, (_, g) => g.toUpperCase());
    const fieldId = fieldNames[name] ?? fieldNames[snake] ?? fieldNames[camel];
    if (fieldId !== undefined) return this.childrenForFieldId(fieldId);
    // Undeclared field name: treat it as a child-type lookup (snake_case or camelCase).
    const matches = [];
    for (const kid of this.children) {
      const kt = kid.type;
      if (kt === name || kt === snake || kt === camel) {
        matches.push(kid);
      }
    }
    return matches;
  }
  /**
   * Returns the field name associated with a child at childIndex.
   */
  fieldNameForChild(childIndex) {
    if (childIndex < 0 || childIndex >= this.children.length) return null;
    const kid = this.children[childIndex];
    if (!kid) return null;
    if (kid._fieldId > 0) {
      return this.tree.facade?.getFieldNameById
        ? this.tree.facade.getFieldNameById(kid._fieldId)
        : getFieldNameById(kid._fieldId);
    }
    return null;
  }
  /**
   * Returns the field name associated with a named child at namedChildIndex.
   */
  fieldNameForNamedChild(namedChildIndex) {
    if (namedChildIndex < 0 || namedChildIndex >= this.namedChildren.length)
      return null;
    const kid = this.namedChildren[namedChildIndex];
    if (!kid) return null;
    if (kid._fieldId > 0) {
      return this.tree.facade?.getFieldNameById
        ? this.tree.facade.getFieldNameById(kid._fieldId)
        : getFieldNameById(kid._fieldId);
    }
    return null;
  }
  /** Extracts the source code text for a specific child field. */
  childText(name) {
    const child = this.childForFieldName(name);
    return child ? child.text : "";
  }
  /** Returns true if the node is a named (non-anonymous) node. */
  get isNamed() {
    if (this._cachedTypeId === 0) return true; // ERROR nodes are named in Tree-sitter
    const t = this.type;
    return !t.startsWith('"') && !t.startsWith("/") && !t.startsWith("_");
  }
  _cachedHasError = undefined;
  /** Evaluates whether this node or any of its descendants has a syntax error. */
  _computeHasError() {
    if (this._cachedHasError !== undefined) return this._cachedHasError;
    if (this._cachedTypeId === 0) {
      return (this._cachedHasError = true);
    }
    if (this.ptr !== 0) {
      const typeFlags = this.tree.mem32[this.ptr / 4];
      if (
        (typeFlags & 0xffff) === 0 ||
        ((typeFlags >>> 16) & (128 | 256)) !== 0
      ) {
        return (this._cachedHasError = true);
      }
    }
    return (this._cachedHasError = false);
  }
  /**
   * Returns true if the node or any of its descendants represents a syntax error.
   * Defined as a getter property that can also be called as a method (node.hasError())
   * for backward compatibility with tests and callers expecting either signature.
   */
  get hasError() {
    return this._computeHasError();
  }
  /** Returns true if this node itself represents a syntax error. */
  get isError() {
    return (
      this._cachedTypeId === 0 ||
      (this.ptr !== 0 && (this.tree.mem32[this.ptr / 4] & 0xffff) === 0)
    );
  }
  /** Finds the smallest syntax node covering the character range [start, end]. */
  descendantForIndex(start, end = start, visited) {
    if (this.ptr) {
      if (!visited) visited = new Set();
      if (visited.has(this.ptr)) return null;
      visited.add(this.ptr);
    }
    if (
      this.parent !== null &&
      (start < this.startIndex || end > this.endIndex)
    )
      return null;
    if (this._cachedChildren !== null) {
      for (const kid of this._cachedChildren) {
        if (kid.ptr === this.ptr) continue;
        if (start >= kid.startIndex && end <= kid.endIndex) {
          const res = kid.descendantForIndex(start, end, visited);
          if (res) return res;
        }
      }
      return this;
    }
    if (this.ptr === 0) return this;
    const mem32 = this.tree.mem32;
    const exports = this.tree.facade?.exports;
    const syntaxNames = this.tree.facade?.syntaxNames || SYNTAX_NAMES;
    const encDiv = this._encodingDiv;
    const rawStart = start * encDiv;
    const rawEnd = end * encDiv;
    let currentChildPtr = _readNodeFirstChild(mem32, this.ptr);
    let currentOffset = this._startOffset + this._cachedPad;
    const stack = [];
    while (true) {
      if (currentChildPtr !== 0) {
        const typeFlags = mem32[currentChildPtr >>> 2];
        const pad = _readNodePadding(mem32, currentChildPtr);
        const len = _readNodeByteLength(mem32, currentChildPtr);
        const childRawStart = currentOffset + pad;
        const childRawEnd = childRawStart + len;
        const nextChildPtr = _readNodeNextSibling(mem32, currentChildPtr);
        const nextOffset = childRawEnd;
        if (rawStart >= childRawStart && rawEnd <= childRawEnd) {
          const typeId = typeFlags & 0xffff;
          const flags = typeFlags >>> 16;
          const isInvisible = (flags & 4) !== 0;
          const name = (syntaxNames && syntaxNames[typeId]) || `node_${typeId}`;
          if (isInvisible || name.startsWith("_")) {
            stack.push({ nextChildPtr, nextOffset });
            currentChildPtr = _readNodeFirstChild(mem32, currentChildPtr);
            currentOffset = childRawStart;
            continue;
          } else if (currentChildPtr !== this.ptr) {
            const kid = new SyntaxNode(
              this.tree,
              currentChildPtr,
              currentOffset,
              this,
              pad,
              len,
              typeId,
              -1,
            );
            const res = kid.descendantForIndex(start, end, visited);
            if (res) return res;
          }
        } else if (childRawStart > rawEnd && stack.length === 0) {
          break;
        }
        currentOffset = nextOffset;
        currentChildPtr = nextChildPtr;
      } else {
        if (stack.length === 0) break;
        const state = stack.pop();
        currentChildPtr = state.nextChildPtr;
        currentOffset = state.nextOffset;
      }
    }
    return this;
  }
  /** Finds the smallest named syntax node covering the character range [start, end]. */
  namedDescendantForIndex(start, end = start) {
    const node = this.descendantForIndex(start, end);
    let curr = node;
    while (curr && !curr.isNamed) {
      curr = curr.parent;
    }
    return curr;
  }
  /** Finds the smallest syntax node covering the given Point range. */
  descendantForPosition(start, end = start) {
    const startOffset = this.tree.pointToOffset(start);
    const endOffset = this.tree.pointToOffset(end);
    return this.descendantForIndex(startOffset, endOffset);
  }
  /** Finds the smallest named syntax node covering the given Point range. */
  namedDescendantForPosition(start, end = start) {
    const node = this.descendantForPosition(start, end);
    let curr = node;
    while (curr && !curr.isNamed) {
      curr = curr.parent;
    }
    return curr;
  }
  /** Finds all descendants of the given type name(s). */
  descendantsOfType(types, start, end) {
    const typeSet = new Set(Array.isArray(types) ? types : [types]);
    const results = [];
    const visit = (node) => {
      if (
        start &&
        (node.endPosition.row < start.row ||
          (node.endPosition.row === start.row &&
            node.endPosition.column < start.column))
      ) {
        return;
      }
      if (
        end &&
        (node.startPosition.row > end.row ||
          (node.startPosition.row === end.row &&
            node.startPosition.column > end.column))
      ) {
        return;
      }
      if (typeSet.has(node.type)) {
        results.push(node);
      }
      for (const kid of node.children) {
        visit(kid);
      }
    };
    visit(this);
    return results;
  }
  /** Finds the closest ancestor node (or self) matching the given type(s). */
  closest(types) {
    const typeSet = new Set(Array.isArray(types) ? types : [types]);
    if (typeSet.has(this.type)) return this;
    return this.parent ? this.parent.closest(types) : null;
  }
  /** Generates the canonical S-expression string representation for this node. */
  toString() {
    if (this.isMissing) {
      return `(MISSING ${this.type})`;
    }
    if (!this.isNamed && this.children.length === 0) {
      return `"${this.text}"`;
    }
    if (this.children.length === 0) {
      return `(${this.type})`;
    }
    const childStrs = [];
    for (let i = 0; i < this.children.length; i++) {
      const c = this.children[i];
      const field = this.fieldNameForChild(i);
      const str = c.toString();
      childStrs.push(field ? `${field}: ${str}` : str);
    }
    return `(${this.type} ${childStrs.join(" ")})`;
  }
  /** Returns true if this node is equal to other. */
  equals(other) {
    if (!other) return false;
    return (
      this.ptr === other.ptr &&
      this.startIndex === other.startIndex &&
      this.endIndex === other.endIndex
    );
  }
  /** Gets the total count of all recursive descendant nodes. */
  get descendantCount() {
    let count = 0;
    const stack = [...this.children];
    while (stack.length > 0) {
      const n = stack.pop();
      count++;
      const kids = n.children;
      for (let i = kids.length - 1; i >= 0; i--) {
        stack.push(kids[i]);
      }
    }
    return count;
  }
  /**
   * Get the immediate child that contains the given descendant node.
   * Note that this returns the descendant itself if it is an immediate child.
   */
  childWithDescendant(descendant) {
    if (!descendant || descendant === this) return null;
    let curr = descendant;
    while (curr && curr.parent) {
      if (curr.parent === this) return curr;
      curr = curr.parent;
    }
    for (const child of this.children) {
      if (
        child.startIndex <= descendant.startIndex &&
        descendant.endIndex <= child.endIndex
      ) {
        return child;
      }
    }
    return null;
  }
  /** Creates a stateful TreeCursor for traversing the tree starting at this node. */
  walk() {
    return new TreeCursor(this);
  }
}
/**
 * A Tree-sitter compatible stateful cursor for efficiently walking the syntax tree.
 */
export class TreeCursor {
  stack = [];
  current;
  constructor(node) {
    this.current = node;
  }
  get nodeType() {
    return this.current.type;
  }
  get nodeTypeId() {
    return this.current.typeId;
  }
  get nodeIsNamed() {
    return this.current.isNamed;
  }
  get nodeIsMissing() {
    return this.current.isMissing;
  }
  get nodeStateId() {
    return 0;
  }
  get currentDescendantIndex() {
    return 0;
  }
  get nodeText() {
    return this.current.text;
  }
  get currentNode() {
    return this.current;
  }
  get startIndex() {
    return this.current.startIndex;
  }
  get endIndex() {
    return this.current.endIndex;
  }
  get startPosition() {
    return this.current.startPosition;
  }
  get endPosition() {
    return this.current.endPosition;
  }
  get currentFieldName() {
    if (this.stack.length === 0) return null;
    const parentFrame = this.stack[this.stack.length - 1];
    return parentFrame.node.fieldNameForChild(parentFrame.childIndex);
  }
  get currentFieldId() {
    const fieldNames = this.current.tree?.facade?.fieldNames ?? FIELD_NAMES;
    const name = this.currentFieldName;
    return name && fieldNames[name] !== undefined ? fieldNames[name] : 0;
  }
  get currentDepth() {
    return this.stack.length;
  }
  get isMissing() {
    return this.current.isMissing;
  }
  reset(node) {
    this.current = node;
    this.stack = [];
  }
  resetTo(cursor) {
    this.current = cursor.currentNode;
    this.stack = cursor.stack ? [...cursor.stack] : [];
  }
  gotoFirstChild() {
    const kids = this.current.children;
    if (kids.length === 0) return false;
    this.stack.push({ node: this.current, childIndex: 0 });
    this.current = kids[0];
    return true;
  }
  gotoLastChild() {
    const kids = this.current.children;
    if (kids.length === 0) return false;
    this.stack.push({ node: this.current, childIndex: kids.length - 1 });
    this.current = kids[kids.length - 1];
    return true;
  }
  gotoFirstChildForIndex(index) {
    const kids = this.current.children;
    for (let i = 0; i < kids.length; i++) {
      if (kids[i].startIndex <= index && index < kids[i].endIndex) {
        this.stack.push({ node: this.current, childIndex: i });
        this.current = kids[i];
        return true;
      }
    }
    return false;
  }
  gotoFirstChildForPosition(position) {
    const offset = this.current.tree.pointToOffset(position);
    return this.gotoFirstChildForIndex(offset);
  }
  gotoNextSibling() {
    if (this.stack.length === 0) return false;
    const parentFrame = this.stack[this.stack.length - 1];
    const siblings = parentFrame.node.children;
    if (parentFrame.childIndex + 1 < siblings.length) {
      parentFrame.childIndex++;
      this.current = siblings[parentFrame.childIndex];
      return true;
    }
    return false;
  }
  gotoPreviousSibling() {
    if (this.stack.length === 0) return false;
    const parentFrame = this.stack[this.stack.length - 1];
    const siblings = parentFrame.node.children;
    if (parentFrame.childIndex > 0) {
      parentFrame.childIndex--;
      this.current = siblings[parentFrame.childIndex];
      return true;
    }
    return false;
  }
  gotoParent() {
    if (this.stack.length === 0) return false;
    const parentFrame = this.stack.pop();
    this.current = parentFrame.node;
    return true;
  }
  gotoDescendant(goalDescendantIndex) {
    if (goalDescendantIndex === 0) return;
    let idx = 0;
    const walk = (node) => {
      if (idx === goalDescendantIndex) {
        this.current = node;
        return true;
      }
      idx++;
      for (let i = 0; i < node.children.length; i++) {
        this.stack.push({ node, childIndex: i });
        if (walk(node.children[i])) return true;
        this.stack.pop();
      }
      return false;
    };
    walk(this.current);
  }
}
/**
 * Represents the root of a parsed syntax tree.
 */
export class Tree {
  facade;
  rootPtr;
  sourceCode;
  lineStarts;
  _encoding;
  _encMult;
  _mem32 = null;
  get mem32() {
    const buf = this.facade.wasmMemory.buffer;
    if (!this._mem32 || this._mem32.buffer !== buf) {
      this._mem32 = new Uint32Array(buf);
    }
    return this._mem32;
  }
  constructor(facade, rootPtr, sourceCode) {
    this.facade = facade;
    this.rootPtr = rootPtr;
    this.sourceCode = sourceCode;
    const enc = this.facade?.getInputEncoding
      ? this.facade.getInputEncoding()
      : 1;
    this._encoding = enc;
    const isCharKernel = Boolean(this.facade?.isCharOffsetKernel?.());
    const mult = isCharKernel
      ? 1
      : enc === 1 || enc === 2
        ? 2
        : enc === 3 || enc === 4
          ? 4
          : 1;
    this._encMult = mult;
    if (
      facade &&
      rootPtr > 0 &&
      typeof facade.rootSourceCode?.set === "function"
    ) {
      facade.rootSourceCode.set(rootPtr, sourceCode);
    }
    this.lineStarts = [0];
    if (!isCharKernel && enc === 0) {
      let byteOffset = 0;
      for (let i = 0; i < sourceCode.length; i++) {
        const code = sourceCode.charCodeAt(i);
        if (code === 10) {
          byteOffset += 1;
          this.lineStarts.push(byteOffset);
        } else if (code === 13) {
          if (
            i + 1 < sourceCode.length &&
            sourceCode.charCodeAt(i + 1) === 10
          ) {
            byteOffset += 2;
            i++;
          } else {
            byteOffset += 1;
          }
          this.lineStarts.push(byteOffset);
        } else if (code < 0x80) {
          byteOffset += 1;
        } else if (code < 0x800) {
          byteOffset += 2;
        } else if (
          code >= 0xd800 &&
          code <= 0xdbff &&
          i + 1 < sourceCode.length
        ) {
          const low = sourceCode.charCodeAt(i + 1);
          if (low >= 0xdc00 && low <= 0xdfff) {
            byteOffset += 4;
            i++;
          } else {
            byteOffset += 3;
          }
        } else {
          byteOffset += 3;
        }
      }
    } else if (enc === 3 || enc === 4) {
      let cpOffset = 0;
      for (let i = 0; i < sourceCode.length; i++) {
        const code = sourceCode.charCodeAt(i);
        if (code === 10) {
          cpOffset += 4;
          this.lineStarts.push(cpOffset);
        } else if (code === 13) {
          if (
            i + 1 < sourceCode.length &&
            sourceCode.charCodeAt(i + 1) === 10
          ) {
            cpOffset += 8;
            i++;
          } else {
            cpOffset += 4;
          }
          this.lineStarts.push(cpOffset);
        } else {
          if (code >= 0xd800 && code <= 0xdbff && i + 1 < sourceCode.length) {
            const low = sourceCode.charCodeAt(i + 1);
            if (low >= 0xdc00 && low <= 0xdfff) {
              i++;
            }
          }
          cpOffset += 4;
        }
      }
    } else {
      for (let i = 0; i < sourceCode.length; i++) {
        const code = sourceCode.charCodeAt(i);
        if (code === 10) {
          this.lineStarts.push((i + 1) * mult);
        } else if (code === 13) {
          if (
            i + 1 < sourceCode.length &&
            sourceCode.charCodeAt(i + 1) === 10
          ) {
            i++;
          }
          this.lineStarts.push((i + 1) * mult);
        }
      }
    }
  }
  _rootNode = null;
  /** Gets the root node of the syntax tree. */
  get rootNode() {
    if (this._rootNode !== null) {
      return this._rootNode;
    }
    if (!this.rootPtr) throw new Error("Null root pointer");
    const mem32 = this.mem32;
    const typeFlags = mem32[this.rootPtr / 4];
    const typeId = typeFlags & 0xffff;
    const pad = _readNodePadding(mem32, this.rootPtr);
    const len = _readNodeByteLength(mem32, this.rootPtr);
    this._rootNode = new SyntaxNode(
      this,
      this.rootPtr,
      0,
      null,
      pad,
      len > 0 ? len : this.sourceCode.length * this._encMult,
      typeId,
    );
    return this._rootNode;
  }
  lastEdit = null;
  _lsTyped = null;
  _lsTypedSrc = null;
  _lineStartsTyped() {
    if (this._lsTyped === null || this._lsTypedSrc !== this.lineStarts) {
      this._lsTyped = new Uint32Array(this.lineStarts);
      this._lsTypedSrc = this.lineStarts;
    }
    return this._lsTyped;
  }
  _isPureAscii = null;
  /** Lazily-built cumulative UTF-8 byte length per UTF-16 offset (length n+1); null when pure ASCII. */
  _utf8Prefix = null;
  _ensureUtf8Index() {
    if (this._isPureAscii !== null) return;
    const src = this.sourceCode;
    // Native regex scan is far faster than a JS charCodeAt loop for the common ASCII case.
    if (/^[\x00-\x7f]*$/.test(src)) {
      this._isPureAscii = true;
      return;
    }
    this._isPureAscii = false;
    const n = src.length;
    const prefix = new Uint32Array(n + 1);
    let bytes = 0;
    for (let i = 0; i < n; i++) {
      const c = src.charCodeAt(i);
      if (c < 0x80) {
        bytes += 1;
      } else if (c < 0x800) {
        bytes += 2;
      } else if (
        c >= 0xd800 &&
        c <= 0xdbff &&
        i + 1 < n &&
        (src.charCodeAt(i + 1) & 0xfc00) === 0xdc00
      ) {
        // Valid surrogate pair: 4 bytes charged to the high surrogate, 0 to the low surrogate.
        bytes += 4;
        prefix[i + 1] = bytes;
        prefix[i + 2] = bytes;
        i++;
        continue;
      } else {
        bytes += 3; // BMP (or lone surrogate encoded as U+FFFD)
      }
      prefix[i + 1] = bytes;
    }
    this._utf8Prefix = prefix;
  }
  /**
   * Converts a linear UTF-16 code unit offset to a UTF-8 byte offset in O(1)
   * (one-time O(n) index build for non-ASCII sources).
   */
  offsetToByte(charOffset) {
    if (charOffset <= 0) return 0;
    this._ensureUtf8Index();
    const clamped = Math.min(charOffset, this.sourceCode.length);
    return this._utf8Prefix === null ? clamped : this._utf8Prefix[clamped];
  }
  /**
   * Converts a UTF-8 byte offset to a linear UTF-16 code unit offset in O(log n).
   * Offsets falling inside a multi-byte character round up to the next character boundary.
   */
  byteToOffset(byteOffset) {
    if (byteOffset <= 0) return 0;
    this._ensureUtf8Index();
    const src = this.sourceCode;
    const prefix = this._utf8Prefix;
    if (prefix === null) return Math.min(byteOffset, src.length);
    let low = 0;
    let high = src.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (prefix[mid] < byteOffset) low = mid + 1;
      else high = mid;
    }
    // Never land between the halves of a surrogate pair.
    if (
      low > 0 &&
      low < src.length &&
      (src.charCodeAt(low - 1) & 0xfc00) === 0xd800 &&
      (src.charCodeAt(low) & 0xfc00) === 0xdc00
    ) {
      low++;
    }
    return low;
  }
  /**
   * Applies an edit transaction record to the tree, storing the modified bounds
   * for the next incremental parse call. Correctly harmonizes UTF-8 byte offsets
   * and UTF-16 code unit indices.
   *
   * `startByte`/`oldEndByte` are resolved against this tree's (old) source. `newEndByte`
   * can only be resolved against the NEW source, so it is deferred until `parse()` when
   * no `newEndIndex` is supplied.
   */
  edit(edit) {
    const e = { ...edit };
    if (e.startIndex === undefined && typeof e.startByte === "number") {
      e.startIndex = this.byteToOffset(e.startByte);
    }
    if (e.oldEndIndex === undefined && typeof e.oldEndByte === "number") {
      e.oldEndIndex = this.byteToOffset(e.oldEndByte);
    }
    if (e.startByte === undefined && typeof e.startIndex === "number") {
      e.startByte = this.offsetToByte(e.startIndex);
    }
    if (e.oldEndByte === undefined && typeof e.oldEndIndex === "number") {
      e.oldEndByte = this.offsetToByte(e.oldEndIndex);
    }
    // newEndIndex <-> newEndByte: only the new text can resolve a byte delta; deferred to parse().
    this.lastEdit = e;
    this._rootNode = null;
    return this;
  }
  rootNodeWithOffset(offsetBytes, offsetExtent) {
    return this.rootNode;
  }
  getChangedRanges(other) {
    const facade = this.facade;
    if (
      !facade ||
      typeof facade.getChangedRanges !== "function" ||
      !this.rootPtr ||
      !other.rootPtr
    )
      return [];
    // `this` is the old tree, `other` is the new tree (Tree-sitter: oldTree.getChangedRanges(newTree)).
    const raw = facade.getChangedRanges(this.rootPtr, other.rootPtr);
    return raw.map((r) => ({
      startIndex: r.start,
      endIndex: r.end,
      startPosition: other.offsetToPoint(r.start),
      endPosition: other.offsetToPoint(r.end),
    }));
  }
  getIncludedRanges() {
    return [
      {
        startIndex: 0,
        endIndex: this.sourceCode.length,
        startPosition: { row: 0, column: 0 },
        endPosition: this.offsetToPoint(this.sourceCode.length),
      },
    ];
  }
  getText(node) {
    return node.text;
  }
  getEditedRange() {
    if (!this.lastEdit) return null;
    return {
      startIndex: this.lastEdit.startIndex,
      endIndex: this.lastEdit.newEndIndex,
      startPosition:
        this.lastEdit.startPosition ??
        this.offsetToPoint(this.lastEdit.startIndex),
      endPosition:
        this.lastEdit.newEndPosition ??
        this.offsetToPoint(this.lastEdit.newEndIndex),
    };
  }
  printDotGraph(fd) {}
  /** Creates a stateful TreeCursor for traversing the tree starting at the root. */
  walk() {
    return this.rootNode.walk();
  }
  /** Converts a linear UTF-16 code unit offset into a row and column Point. */
  offsetToPoint(offset) {
    if (
      this._encoding === 0 &&
      this.facade &&
      typeof this.facade.offsetToPos === "function"
    ) {
      const pos = this.facade.offsetToPos(offset, this._lineStartsTyped());
      return { row: pos.line, column: pos.character };
    }
    const mult = this._encMult;
    let low = 0;
    let high = this.lineStarts.length - 1;
    while (low <= high) {
      const mid = (low + high) >> 1;
      if (this.lineStarts[mid] <= offset) {
        if (
          mid === this.lineStarts.length - 1 ||
          this.lineStarts[mid + 1] > offset
        ) {
          return {
            row: mid,
            column: Math.floor((offset - this.lineStarts[mid]) / mult),
          };
        }
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    return { row: 0, column: Math.floor(offset / mult) };
  }
  /** Converts a row and column Point into a linear UTF-16 character offset. */
  pointToOffset(point) {
    if (point.row < 0) return 0;
    if (point.row >= this.lineStarts.length) return this.sourceCode.length;
    if (
      this._encoding === 0 &&
      this.facade &&
      typeof this.facade.posToOffset === "function"
    ) {
      const byteOff = this.facade.posToOffset(
        point.row,
        point.column,
        this._lineStartsTyped(),
      );
      return Math.min(this.sourceCode.length, byteOff);
    }
    const lineStart = Math.floor(this.lineStarts[point.row] / this._encMult);
    return Math.min(this.sourceCode.length, lineStart + point.column);
  }
  /** Releases any resources associated with this syntax tree wrapper. */
  delete() {
    const registry = this.facade?.rootSourceCode;
    // Only drop the entry if it still belongs to this tree's source (the root pointer may be reused).
    if (
      registry &&
      typeof registry.get === "function" &&
      registry.get(this.rootPtr) === this.sourceCode
    ) {
      registry.delete(this.rootPtr);
    }
    if (this.rootPtr && typeof this.facade?.exports?.dropRoot === "function") {
      try {
        this.facade.exports.dropRoot(this.rootPtr);
      } catch {}
    }
    this._mem32 = null;
    this._rootNode = null;
    this._lsTyped = null;
    this._utf8Prefix = null;
  }
}
/**
 * Tree-sitter standard Parser class interface.
 */
export class TreeSitterParser {
  languageBinding = null;
  setLanguage(language) {
    this.languageBinding = language;
  }
  getLanguage() {
    return this.languageBinding;
  }
  parse(
    source,
    oldTree = null,
    editStart = 0,
    editOldEnd = 0,
    editNewEnd = 0,
    uri,
  ) {
    if (!this.languageBinding) {
      throw new Error("Language not set on Parser. Call setLanguage() first.");
    }
    let facade;
    if (typeof this.languageBinding === "function") {
      try {
        facade = new this.languageBinding();
      } catch {
        facade = this.languageBinding();
      }
    } else {
      facade = this.languageBinding;
    }
    const code =
      typeof source === "string" ? source : new TextDecoder().decode(source);
    if (
      oldTree &&
      oldTree.lastEdit &&
      editStart === 0 &&
      editOldEnd === 0 &&
      editNewEnd === 0
    ) {
      const e = oldTree.lastEdit;
      const old = oldTree;
      editStart =
        typeof e.startIndex === "number"
          ? e.startIndex
          : typeof e.startByte === "number"
            ? old.byteToOffset(e.startByte)
            : 0;
      editOldEnd =
        typeof e.oldEndIndex === "number"
          ? e.oldEndIndex
          : typeof e.oldEndByte === "number"
            ? old.byteToOffset(e.oldEndByte)
            : editStart;
      if (typeof e.newEndIndex === "number") {
        editNewEnd = e.newEndIndex;
      } else if (typeof e.newEndByte === "number") {
        // Resolve the byte delta against the NEW source: advance (newEndByte - startByte) UTF-8 bytes from editStart.
        const startByte =
          typeof e.startByte === "number"
            ? e.startByte
            : old.offsetToByte(editStart);
        let remaining = e.newEndByte - startByte;
        let i = editStart;
        while (remaining > 0 && i < code.length) {
          const c = code.charCodeAt(i);
          if (c < 0x80) remaining -= 1;
          else if (c < 0x800) remaining -= 2;
          else if (
            (c & 0xfc00) === 0xd800 &&
            i + 1 < code.length &&
            (code.charCodeAt(i + 1) & 0xfc00) === 0xdc00
          ) {
            remaining -= 4;
            i++;
          } else remaining -= 3;
          i++;
        }
        editNewEnd = i;
      } else {
        editNewEnd = editStart;
      }
      // Consume the edit: it describes a single old->new transition and must not be replayed.
      old.lastEdit = null;
    }
    const oldRoot = oldTree
      ? (oldTree.rootPtr ?? oldTree.rootNode?.id ?? oldTree.rootNode?.ptr ?? 0)
      : 0;
    const astRoot = facade.parse(
      code,
      editStart,
      editOldEnd,
      editNewEnd,
      uri,
      oldRoot,
    );
    if (!astRoot) return null;
    return new Tree(facade, astRoot, code);
  }
  /**
   * Parses `source` using a specific multi-format entry point (e.g. `"raw"`, `"dyr"`, `"seq"`, `"con"`, `"idv"`).
   * Prepends the Private-Use-Area format sentinel (`\uE000<format>\uE001`) for zero-conflict GLR dispatch.
   */
  parseFormat(source, format, uri) {
    const text =
      typeof source === "string" ? source : new TextDecoder().decode(source);
    const tagged = `\uE000${format}\uE001${text}`;
    return this.parse(tagged, null, 0, 0, 0, uri);
  }
  reset() {
    if (this.languageBinding) {
      if (typeof this.languageBinding.resetParser === "function") {
        this.languageBinding.resetParser();
      } else if (
        this.languageBinding.exports &&
        typeof this.languageBinding.exports.resetParser === "function"
      ) {
        this.languageBinding.exports.resetParser();
      }
    }
  }
}
export const WasmLanguageBinding = LspFacade;
export default WasmLanguageBinding;
/**
 * Tier 2 On-Demand LRU Full AST Cache.
 * Evicts inactive ASTs to prevent WASM heap exhaustion in large monorepos.
 */
export class LruAstCache {
  facade;
  activeRoots = new Map();
  maxActiveAsts;
  maxAstMemoryBytes;
  constructor(facade, options) {
    this.facade = facade;
    this.maxActiveAsts = options?.maxActiveAsts ?? 100;
    this.maxAstMemoryBytes = options?.maxAstMemoryBytes ?? 128 * 1024 * 1024;
  }
  get activeCount() {
    return this.activeRoots.size;
  }
  has(fileId) {
    return this.activeRoots.has(fileId);
  }
  get(fileId) {
    const entry = this.activeRoots.get(fileId);
    if (entry) {
      entry.lastAccessed = Date.now();
      return entry.astRoot;
    }
    return undefined;
  }
  set(fileId, astRoot, isDirty = false) {
    this.activeRoots.set(fileId, {
      astRoot,
      lastAccessed: Date.now(),
      isDirty,
    });
    this.facade.registerDocument(fileId, astRoot);
    this.evictIfNecessary();
  }
  markDirty(fileId, isDirty) {
    const entry = this.activeRoots.get(fileId);
    if (entry) entry.isDirty = isDirty;
  }
  evict(fileId) {
    const entry = this.activeRoots.get(fileId);
    if (!entry) return false;
    if (entry.isDirty) return false;
    this.facade.evictDocumentAst(fileId);
    this.activeRoots.delete(fileId);
    return true;
  }
  evictIfNecessary() {
    const memUsage = this.facade.getMemoryUsage();
    const exceedsCount = this.activeRoots.size > this.maxActiveAsts;
    const exceedsMem = memUsage > this.maxAstMemoryBytes;
    if (!exceedsCount && !exceedsMem) return;
    const entries = Array.from(this.activeRoots.entries())
      .filter(([_, v]) => !v.isDirty)
      .sort((a, b) => a[1].lastAccessed - b[1].lastAccessed);
    for (const [fId] of entries) {
      if (
        this.activeRoots.size <= this.maxActiveAsts &&
        this.facade.getMemoryUsage() <= this.maxAstMemoryBytes
      ) {
        break;
      }
      this.evict(fId);
    }
  }
  clear() {
    for (const [fileId] of this.activeRoots) {
      this.facade.evictDocumentAst(fileId);
    }
    this.activeRoots.clear();
  }
}
/**
 * Manages workspace-wide multi-file symbol indexing and Two-Tier storage.
 */
export class LspWorkspaceManager {
  facade;
  astCache;
  uriToFileId = new Map();
  fileIdToUri = new Map();
  nextFileId = 1;
  constructor(facade, options) {
    this.facade = facade;
    this.astCache = new LruAstCache(facade, options);
  }
  getFileId(uri) {
    let id = this.uriToFileId.get(uri);
    if (id === undefined) {
      id = this.nextFileId++;
      this.uriToFileId.set(uri, id);
      this.fileIdToUri.set(id, uri);
    }
    return id;
  }
  getUri(fileId) {
    return this.fileIdToUri.get(fileId);
  }
  indexFile(uri, content, keepAst = false) {
    const fileId = this.getFileId(uri);
    this.facade.clearFileStubs(fileId);
    const astRoot = this.facade.parse(content, 0, 0, 0, uri);
    const symbols = this.facade.getDocumentSymbols(astRoot);
    for (let i = 0; i < symbols.length; i++) {
      const s = symbols[i];
      this.facade.registerStub(
        fileId,
        i + 1,
        0,
        s.typeId,
        0,
        `symbol_${s.typeId}_${i}`,
        s.startOffset,
        s.endOffset,
      );
    }
    if (keepAst) {
      this.astCache.set(fileId, astRoot);
    } else {
      this.facade.evictDocumentAst(fileId);
    }
    return fileId;
  }
  getDefinition(uri, offset) {
    const fileId = this.getFileId(uri);
    let astRoot = this.astCache.get(fileId);
    if (!astRoot) return null;
    const def = this.facade.getDefinition(astRoot, offset);
    if (!def) return null;
    const targetUri = def.fileId === 0 ? uri : this.getUri(def.fileId) || uri;
    return {
      uri: targetUri,
      start: def.start,
      end: def.end,
    };
  }
  findSymbolsFuzzy(query, maxResults = 50) {
    const results = this.facade.fuzzyFindSymbols(query, maxResults);
    return results.map((r) => ({
      uri: this.getUri(r.fileId) || "",
      stubId: r.stubId,
      kind: r.kind,
      startOffset: r.startOffset,
      endOffset: r.endOffset,
      score: r.score,
    }));
  }
}
/**
 * Asynchronously loads a ModelScript language WebAssembly parser module from a URL,
 * local file path, or in-memory byte buffer and wraps it in a high-performance LspFacade and TreeSitterParser.
 */
function getNodeFsModule() {
  try {
    if (
      typeof process !== "undefined" &&
      typeof process.getBuiltinModule === "function"
    ) {
      const m = process.getBuiltinModule("node:fs");
      if (m) return m;
    }
  } catch {}
  try {
    if (typeof require !== "undefined") {
      return require("node:fs");
    }
  } catch {}
  return null;
}
function getNodePathModule() {
  try {
    if (
      typeof process !== "undefined" &&
      typeof process.getBuiltinModule === "function"
    ) {
      const m = process.getBuiltinModule("node:path");
      if (m) return m;
    }
  } catch {}
  try {
    if (typeof require !== "undefined") {
      return require("node:path");
    }
  } catch {}
  return null;
}
function hasMstbMagic(bytes) {
  const view =
    bytes instanceof Uint8Array
      ? bytes
      : new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  return (
    view.byteLength >= 4 &&
    view[0] === 0x4d &&
    view[1] === 0x53 &&
    view[2] === 0x54 &&
    view[3] === 0x42
  );
}
function isRemoteUrl(target) {
  return (
    target.startsWith("http://") ||
    target.startsWith("https://") ||
    target.startsWith("blob:") ||
    target.startsWith("data:") ||
    target.startsWith("vscode-")
  );
}
function getCoreWasmModuleCache() {
  const g = globalThis;
  let map = g["__msCoreWasmModules"];
  if (!(map instanceof Map)) {
    map = new Map();
    g["__msCoreWasmModules"] = map;
  }
  return map;
}
function resolveCoreWasmLocation(hint) {
  const g = globalThis;
  const globalOverride = g["__msCoreWasmUrl"];
  if (typeof globalOverride === "string" && globalOverride.length > 0) {
    return globalOverride;
  }
  const pathMod = getNodePathModule();
  const fsMod = getNodeFsModule();
  if (hint && typeof hint === "string") {
    if (isRemoteUrl(hint) || hint.includes("://")) {
      try {
        return new URL("./modelscript-core.wasm", hint).href;
      } catch {}
    }
    if (
      !pathMod &&
      typeof location !== "undefined" &&
      typeof location.href === "string"
    ) {
      try {
        const resolvedHint = new URL(hint, location.href).href;
        return new URL("./modelscript-core.wasm", resolvedHint).href;
      } catch {}
    }
    if (typeof window !== "undefined" && !hint.startsWith("/")) {
      try {
        return new URL("./modelscript-core.wasm", hint).href;
      } catch {}
    }
    if (pathMod && fsMod) {
      let cur = pathMod.dirname(hint);
      const localCore = pathMod.resolve(cur, "modelscript-core.wasm");
      if (fsMod.existsSync(localCore)) return localCore;
      for (let i = 0; i < 8; i++) {
        const candWorkspace = pathMod.resolve(
          cur,
          "packages/dsl/dist/modelscript-core.wasm",
        );
        if (fsMod.existsSync(candWorkspace)) return candWorkspace;
        const candNodeModules = pathMod.resolve(
          cur,
          "node_modules/@modelscript/dsl/dist/modelscript-core.wasm",
        );
        if (fsMod.existsSync(candNodeModules)) return candNodeModules;
        const next = pathMod.dirname(cur);
        if (next === cur) break;
        cur = next;
      }
    }
  }
  if (
    pathMod &&
    fsMod &&
    typeof process !== "undefined" &&
    typeof process.cwd === "function"
  ) {
    let cur = process.cwd();
    const localCwd = pathMod.resolve(cur, "modelscript-core.wasm");
    if (fsMod.existsSync(localCwd)) return localCwd;
    for (let i = 0; i < 8; i++) {
      const candWorkspace = pathMod.resolve(
        cur,
        "packages/dsl/dist/modelscript-core.wasm",
      );
      if (fsMod.existsSync(candWorkspace)) return candWorkspace;
      const candNodeModules = pathMod.resolve(
        cur,
        "node_modules/@modelscript/dsl/dist/modelscript-core.wasm",
      );
      if (fsMod.existsSync(candNodeModules)) return candNodeModules;
      const next = pathMod.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  if (typeof require !== "undefined") {
    try {
      return require.resolve("@modelscript/dsl/modelscript-core.wasm");
    } catch {}
  }
  try {
    if (
      pathMod &&
      typeof process !== "undefined" &&
      typeof process.getBuiltinModule === "function"
    ) {
      const modMod = process.getBuiltinModule("node:module");
      if (modMod && typeof modMod.createRequire === "function") {
        const req = modMod.createRequire(
          pathMod.resolve(process.cwd(), "package.json"),
        );
        return req.resolve("@modelscript/dsl/modelscript-core.wasm");
      }
    }
  } catch {}
  try {
    if (typeof location !== "undefined" && typeof location.href === "string") {
      return new URL("/wasm/modelscript-core.wasm", location.href).href;
    }
  } catch {}
  return "modelscript-core.wasm";
}
async function readBinaryAsync(source) {
  if (source instanceof Uint8Array) {
    return source.buffer.slice(
      source.byteOffset,
      source.byteOffset + source.byteLength,
    );
  }
  if (source instanceof ArrayBuffer) {
    return source;
  }
  const isNode =
    typeof process !== "undefined" && Boolean(process.versions?.node);
  const shouldFetch = !isNode || isRemoteUrl(source);
  if (typeof fetch !== "undefined" && shouldFetch) {
    try {
      const res = await fetch(source);
      if (!res.ok) {
        throw new Error(
          `Failed to fetch binary from ${source}: HTTP ${res.status} ${res.statusText}`,
        );
      }
      return await res.arrayBuffer();
    } catch (fetchErr) {
      if (!isNode) throw fetchErr;
    }
  }
  const fs = getNodeFsModule();
  if (!fs) {
    throw new Error(
      `Cannot load binary from '${source}': fetch and node:fs are unavailable.`,
    );
  }
  const buf = fs.readFileSync(source);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}
function readBinarySync(source) {
  if (source instanceof Uint8Array) {
    return source.buffer.slice(
      source.byteOffset,
      source.byteOffset + source.byteLength,
    );
  }
  if (source instanceof ArrayBuffer) {
    return source;
  }
  const fs = getNodeFsModule();
  if (!fs) {
    throw new Error(
      "createWasmParserSync requires a Node.js filesystem environment to read file paths synchronously.",
    );
  }
  const buf = fs.readFileSync(source);
  return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
}
function applyTablesBlobToExports(exports, tablesBytes) {
  if (
    typeof exports.allocTablesBlob !== "function" ||
    typeof exports.initTablesFromBlob !== "function"
  ) {
    throw new Error(
      "Core WASM does not export allocTablesBlob/initTablesFromBlob.",
    );
  }
  const u8 = new Uint8Array(tablesBytes);
  const ptr = exports.allocTablesBlob(u8.byteLength);
  if (!ptr) {
    throw new Error(`allocTablesBlob(${u8.byteLength}) returned 0.`);
  }
  new Uint8Array(exports.memory.buffer, ptr, u8.byteLength).set(u8);
  const rc = exports.initTablesFromBlob(ptr, u8.byteLength);
  if (rc !== 0) {
    throw new Error(`initTablesFromBlob failed with status ${rc}.`);
  }
}
function normalizeWasmParserInputs(wasmUrlOrBytes, explicitTables) {
  let tablesInput = explicitTables;
  let coreInput = wasmUrlOrBytes;
  if (!tablesInput) {
    if (typeof wasmUrlOrBytes === "string") {
      if (wasmUrlOrBytes.endsWith(".tables.bin")) {
        tablesInput = wasmUrlOrBytes;
        coreInput = resolveCoreWasmLocation(wasmUrlOrBytes);
      } else if (
        wasmUrlOrBytes.endsWith(".wasm") &&
        !isRemoteUrl(wasmUrlOrBytes)
      ) {
        const fs = getNodeFsModule();
        if (fs && !fs.existsSync(wasmUrlOrBytes)) {
          const siblingTables = wasmUrlOrBytes.replace(
            /\.wasm$/,
            ".tables.bin",
          );
          if (fs.existsSync(siblingTables)) {
            tablesInput = siblingTables;
            coreInput = resolveCoreWasmLocation(siblingTables);
          }
        }
      }
    } else if (hasMstbMagic(wasmUrlOrBytes)) {
      tablesInput = wasmUrlOrBytes;
      coreInput = resolveCoreWasmLocation();
    }
  }
  return { coreInput, tablesInput };
}
/**
 * Instantiates a WASM GLR parser asynchronously from either a standalone per-language `parser.wasm`
 * OR a shared `modelscript-core.wasm` + per-language `.tables.bin` ("MSTB") blob.
 */
export async function createWasmParser(wasmUrlOrBytes, options) {
  let syntaxNames = options?.syntaxNames;
  let fieldNames = options?.fieldNames;
  let lintMessages = options?.lintMessages;
  let lintSeverities = options?.lintSeverities;
  const { coreInput, tablesInput } = normalizeWasmParserInputs(
    wasmUrlOrBytes,
    options?.tablesBlob,
  );
  const companionHintPath =
    typeof tablesInput === "string"
      ? tablesInput
      : typeof wasmUrlOrBytes === "string"
        ? wasmUrlOrBytes
        : undefined;
  const isNode =
    typeof process !== "undefined" && Boolean(process.versions?.node);
  const loadCompanionBindings = async () => {
    if (!companionHintPath || (syntaxNames && fieldNames)) return;
    const candidates = [
      companionHintPath.replace(
        /\/dist\/parser\.(?:wasm|tables\.bin)$/,
        "/src-gen/bindings.js",
      ),
      companionHintPath.replace(/\.(?:wasm|tables\.bin)$/, ".bindings.js"),
      companionHintPath.replace(
        /\/parser\.(?:wasm|tables\.bin)$/,
        "/bindings.js",
      ),
    ];
    const bindingsPaths = candidates.filter(
      (p) =>
        p !== companionHintPath && !p.endsWith(".wasm") && !p.endsWith(".bin"),
    );
    for (const bPath of bindingsPaths) {
      try {
        const fileUrl =
          isNode && typeof bPath === "string" && bPath.startsWith("/")
            ? `file://${bPath}`
            : bPath;
        const mod = await import(/* @vite-ignore */ fileUrl);
        if (mod) {
          if (!syntaxNames && mod.SYNTAX_NAMES && mod.SYNTAX_NAMES.length > 0) {
            syntaxNames = mod.SYNTAX_NAMES;
          }
          if (
            !fieldNames &&
            mod.FIELD_NAMES &&
            typeof mod.FIELD_NAMES === "object"
          ) {
            fieldNames = mod.FIELD_NAMES;
          }
          if (
            !lintMessages &&
            mod.LINT_MESSAGES &&
            typeof mod.LINT_MESSAGES === "object"
          ) {
            lintMessages = mod.LINT_MESSAGES;
          }
          if (
            !lintSeverities &&
            mod.LINT_SEVERITIES &&
            typeof mod.LINT_SEVERITIES === "object"
          ) {
            lintSeverities = mod.LINT_SEVERITIES;
          }
          if (syntaxNames && fieldNames) break;
        }
      } catch {
        // Companion bindings optional; ignore if not present
      }
    }
  };
  const imports = {
    env: {
      abort: (msg, file, line, col) => {
        throw new Error(
          `WASM abort: ${String(msg)}:${String(file)}:${String(line)}:${String(col)}`,
        );
      },
    },
    parser: {
      logInt: (_val) => {},
    },
    engine: {
      debugLog: (id, p1, p2, p3) => {
        if (typeof process !== "undefined" && process.env?.DEBUG_PARSER) {
          console.log(`[debugLog] id: ${id}, p1: ${p1}, p2: ${p2}, p3: ${p3}`);
        }
      },
    },
    host: {
      runHostQuery: () => 0,
    },
  };
  let tablesBytes = null;
  let exports;
  if (tablesInput) {
    const cache = getCoreWasmModuleCache();
    const cacheKey =
      typeof coreInput === "string" ? coreInput : "__inline_core__";
    let compiledOrPromise =
      typeof coreInput === "string" ? cache.get(cacheKey) : undefined;
    if (!compiledOrPromise) {
      compiledOrPromise = readBinaryAsync(coreInput).then((b) =>
        WebAssembly.compile(b),
      );
      if (typeof coreInput === "string") {
        cache.set(cacheKey, compiledOrPromise);
      }
    }
    const [coreMod, loadedTables] = await Promise.all([
      Promise.resolve(compiledOrPromise),
      readBinaryAsync(tablesInput),
      loadCompanionBindings(),
    ]);
    if (typeof coreInput === "string") {
      cache.set(cacheKey, coreMod);
    }
    tablesBytes = loadedTables;
    const instance = await WebAssembly.instantiate(coreMod, imports);
    exports = instance.exports;
    applyTablesBlobToExports(exports, tablesBytes);
  } else {
    const [bytes] = await Promise.all([
      readBinaryAsync(coreInput),
      loadCompanionBindings(),
    ]);
    const wasmModule = await WebAssembly.instantiate(bytes, imports);
    exports = wasmModule.instance
      ? wasmModule.instance.exports
      : wasmModule.exports;
  }
  const facade = new LspFacade(exports);
  if (syntaxNames && syntaxNames.length > 0) {
    facade.syntaxNames = syntaxNames;
  }
  if (fieldNames) {
    facade.fieldNames = fieldNames;
  }
  if (lintMessages) {
    facade.lintMessages = lintMessages;
  }
  if (lintSeverities) {
    facade.lintSeverities = lintSeverities;
  }
  if (facade.exports.configEnableMultiFile) {
    facade.exports.configEnableMultiFile.value = 1;
  }
  if (facade.exports.lsp_setConfigEnableMultiFile) {
    facade.exports.lsp_setConfigEnableMultiFile(true);
  }
  const parser = new TreeSitterParser();
  parser.setLanguage(facade);
  return { facade, parser };
}
/**
 * Synchronously instantiates a WebAssembly parser from a standalone `parser.wasm`,
 * a `.tables.bin` ("MSTB") path/buffer, or `modelscript-core.wasm` + `{ tablesBlob }`.
 */
export function createWasmParserSync(wasmUrlOrBytes, options) {
  const syntaxNames = options?.syntaxNames;
  const fieldNames = options?.fieldNames;
  const lintMessages = options?.lintMessages;
  const lintSeverities = options?.lintSeverities;
  const { coreInput, tablesInput } = normalizeWasmParserInputs(
    wasmUrlOrBytes,
    options?.tablesBlob,
  );
  const imports = {
    env: {
      abort: (msg, file, line, col) => {
        throw new Error(
          `WASM abort: ${String(msg)}:${String(file)}:${String(line)}:${String(col)}`,
        );
      },
    },
    parser: {
      logInt: (_val) => {},
    },
    engine: {
      debugLog: (id, p1, p2, p3) => {
        if (typeof process !== "undefined" && process.env?.DEBUG_PARSER) {
          console.log(`[debugLog] id: ${id}, p1: ${p1}, p2: ${p2}, p3: ${p3}`);
        }
      },
    },
    host: {
      runHostQuery: () => 0,
    },
  };
  let wasmModule;
  if (tablesInput && typeof coreInput === "string") {
    const cache = getCoreWasmModuleCache();
    const cached = cache.get(coreInput);
    if (cached && !(cached instanceof Promise)) {
      wasmModule = cached;
    } else {
      wasmModule = new WebAssembly.Module(readBinarySync(coreInput));
      cache.set(coreInput, wasmModule);
    }
  } else {
    wasmModule = new WebAssembly.Module(readBinarySync(coreInput));
  }
  const wasmInstance = new WebAssembly.Instance(wasmModule, imports);
  const exports = wasmInstance.exports;
  if (tablesInput) {
    applyTablesBlobToExports(exports, readBinarySync(tablesInput));
  }
  const facade = new LspFacade(exports);
  if (syntaxNames && syntaxNames.length > 0) {
    facade.syntaxNames = syntaxNames;
  }
  if (fieldNames) {
    facade.fieldNames = fieldNames;
  }
  if (lintMessages) {
    facade.lintMessages = lintMessages;
  }
  if (lintSeverities) {
    facade.lintSeverities = lintSeverities;
  }
  if (facade.exports.configEnableMultiFile) {
    facade.exports.configEnableMultiFile.value = 1;
  }
  if (facade.exports.lsp_setConfigEnableMultiFile) {
    facade.exports.lsp_setConfigEnableMultiFile(true);
  }
  const parser = new TreeSitterParser();
  parser.setLanguage(facade);
  return { facade, parser };
}
const nodeLoadedWasmParsers = new Map();
function getGlobalParserMap() {
  const g = globalThis;
  let map = g["__msWasmParsers"];
  if (!(map instanceof Map)) {
    map = new Map();
    g["__msWasmParsers"] = map;
  }
  return map;
}
/**
 * Registers a pre-instantiated WebAssembly GLR parser in `globalThis.__msWasmParsers`
 * so synchronous language parsers and workspace linters can use it inside browser WebWorkers
 * without Node.js `fs` or `node:module`.
 */
export function registerPreloadedWasmParser(langId, parser, facade) {
  const norm = langId.trim().toLowerCase();
  if (!norm) return;
  const map = getGlobalParserMap();
  if (parser) {
    map.set(norm, parser);
  } else {
    map.delete(norm);
  }
  if (facade !== undefined) {
    const g = globalThis;
    let fMap = g["__msWasmFacades"];
    if (!(fMap instanceof Map)) {
      fMap = new Map();
      g["__msWasmFacades"] = fMap;
    }
    if (facade) {
      fMap.set(norm, facade);
    } else {
      fMap.delete(norm);
    }
  }
}
/**
 * Retrieves a pre-instantiated WebAssembly GLR parser from `globalThis` if registered
 * by `ParserService` (browser WebWorker or Node LSP server).
 */
export function getPreloadedWasmParser(langId) {
  const norm = langId.trim().toLowerCase();
  if (!norm) return undefined;
  return getGlobalParserMap().get(norm);
}
/**
 * Resolves the filesystem path or URL to a language package's `parser.wasm` without `node:module`.
 */
export function resolveLanguageWasmPath(importMetaUrl, langId) {
  const defaultArtifact = "parser.tables.bin";
  const preferredFile =
    defaultArtifact === "parser.tables.bin"
      ? "parser.tables.bin"
      : "parser.wasm";
  const dirPrefixes = importMetaUrl.includes("/dist/src/")
    ? ["../../", "../../../", "../"]
    : importMetaUrl.includes("/dist/")
      ? ["../", "../../", "./"]
      : ["../../dist/", "../../../dist/", "../dist/"];
  const fileNames =
    preferredFile === "parser.tables.bin"
      ? ["parser.tables.bin", "parser.wasm"]
      : ["parser.tables.bin", "parser.wasm"];
  const fsModule = getNodeFsModule();
  const toLocalPath = (u) => {
    const pathname = decodeURIComponent(u.pathname);
    return typeof process !== "undefined" &&
      process?.platform === "win32" &&
      pathname.startsWith("/")
      ? pathname.slice(1)
      : pathname;
  };
  for (const fname of fileNames) {
    for (const prefix of dirPrefixes) {
      try {
        const url = new URL(`${prefix}${fname}`, importMetaUrl);
        if (url.protocol === "file:") {
          const p = toLocalPath(url);
          if (fsModule?.existsSync && fsModule.existsSync(p)) {
            return p;
          }
        }
      } catch {}
    }
  }
  if (
    langId &&
    fsModule?.existsSync &&
    typeof process !== "undefined" &&
    typeof process.cwd === "function"
  ) {
    for (const fname of fileNames) {
      const cwdCandidate = `${process.cwd()}/languages/${langId}/dist/${fname}`;
      if (fsModule.existsSync(cwdCandidate)) {
        return cwdCandidate;
      }
    }
  }
  const fallbackUrl = new URL(
    `${dirPrefixes[0]}${preferredFile}`,
    importMetaUrl,
  );
  return fallbackUrl.protocol === "file:"
    ? toLocalPath(fallbackUrl)
    : fallbackUrl.href;
}
/**
 * Isomorphic helper that returns the pre-loaded WASM GLR parser in browser WebWorkers
 * (`globalThis.__msWasmParsers`) and lazily loads `parser.wasm` synchronously in Node.js CLI/tests.
 */
export function getOrLoadLanguageWasmParser(
  langId,
  importMetaUrl,
  syncFactory,
) {
  const norm = langId.trim().toLowerCase();
  const preloaded = getPreloadedWasmParser(norm);
  if (preloaded) return preloaded;
  const cached = nodeLoadedWasmParsers.get(norm);
  if (cached) return cached;
  const wasmPath = resolveLanguageWasmPath(importMetaUrl, norm);
  const created = syncFactory
    ? syncFactory(wasmPath)
    : createWasmParserSync(wasmPath);
  const parser = created.parser;
  nodeLoadedWasmParsers.set(norm, parser);
  registerPreloadedWasmParser(norm, parser);
  return created.parser;
}
/**
 * Walks a WASM GLR `SyntaxNode` root and extracts bounded `ERROR` / `isMissing` syntax error spans
 * (1-indexed lines and columns).
 */
export function collectWasmSyntaxErrors(rootNode, maxErrors = 25) {
  const out = [];
  if (!rootNode || typeof rootNode !== "object") return out;
  const visit = (node) => {
    if (out.length >= maxErrors) return;
    const type = String(node["type"] ?? "");
    const rawIsMissing = node["isMissing"];
    const isMissing =
      typeof rawIsMissing === "function"
        ? Boolean(rawIsMissing.call(node))
        : Boolean(rawIsMissing);
    if (type === "ERROR" || isMissing) {
      const sp = node["startPosition"] ?? {};
      const ep = node["endPosition"] ?? {};
      const startOffset = Number(
        node["startIndex"] ?? node["startOffset"] ?? 0,
      );
      const endOffset = Math.max(
        startOffset,
        Number(node["endIndex"] ?? node["endOffset"] ?? startOffset),
      );
      const rawText = String(node["text"] ?? "")
        .trim()
        .replace(/\s+/g, " ");
      const snippet =
        rawText.length > 32 ? `${rawText.slice(0, 32)}...` : rawText;
      out.push({
        message: isMissing
          ? `Missing expected syntax element${type && type !== "ERROR" ? ` '${type}'` : ""}.`
          : snippet
            ? `Unexpected syntax near '${snippet}'.`
            : "Syntax error in input.",
        startLine: (sp.row ?? 0) + 1,
        startColumn: (sp.column ?? 0) + 1,
        endLine: (ep.row ?? sp.row ?? 0) + 1,
        endColumn: Math.max((sp.column ?? 0) + 2, (ep.column ?? 0) + 1),
        startOffset,
        endOffset,
      });
      return;
    }
    const rawHasError = node["hasError"];
    const hasError =
      typeof rawHasError === "function"
        ? Boolean(rawHasError.call(node))
        : Boolean(rawHasError);
    if (!hasError) return;
    const children = node["children"];
    if (Array.isArray(children)) {
      for (const ch of children) {
        if (ch && typeof ch === "object") visit(ch);
        if (out.length >= maxErrors) break;
      }
    }
  };
  visit(rootNode);
  return out;
}

export const semanticLegend = { tokenTypes: ["keyword","type","class","variable","parameter","function","string","number","operator","comment","namespace","enumMember","property","macro"], tokenModifiers: ["declaration","readonly"] };

export const SyntaxKind = {
  ERROR: 0,
  Program: 100,
  program: 100,
  StoredDefinition: 101,
  stored_definition: 101,
  WithinClause: 102,
  within_clause: 102,
  ClassDefinition: 103,
  class_definition: 103,
  ClassPrefixes: 104,
  class_prefixes: 104,
  ClassSpecifier: 105,
  class_specifier: 105,
  LongClassSpecifier: 106,
  long_class_specifier: 106,
  ShortClassSpecifier: 107,
  short_class_specifier: 107,
  DerClassSpecifier: 108,
  der_class_specifier: 108,
  BasePrefix: 109,
  base_prefix: 109,
  EnumList: 110,
  enum_list: 110,
  EnumerationLiteral: 111,
  enumeration_literal: 111,
  Composition: 112,
  composition: 112,
  ExternalClause: 113,
  external_clause: 113,
  LanguageSpecification: 114,
  language_specification: 114,
  ExternalFunctionCall: 115,
  external_function_call: 115,
  ElementList: 116,
  element_list: 116,
  Element: 117,
  element: 117,
  ImportClause: 118,
  import_clause: 118,
  ImportList: 119,
  import_list: 119,
  ExtendsClause: 120,
  extends_clause: 120,
  ConstrainingClause: 121,
  constraining_clause: 121,
  ClassOrInheritanceModification: 122,
  class_or_inheritance_modification: 122,
  ArgumentOrInheritanceModificationList: 123,
  argument_or_inheritance_modification_list: 123,
  InheritanceModification: 124,
  inheritance_modification: 124,
  ComponentClause: 125,
  component_clause: 125,
  TypePrefix: 126,
  type_prefix: 126,
  ComponentList: 127,
  component_list: 127,
  ComponentDeclaration: 128,
  component_declaration: 128,
  ConditionAttribute: 129,
  condition_attribute: 129,
  Declaration: 130,
  declaration: 130,
  Modification: 131,
  modification: 131,
  ModificationExpression: 132,
  modification_expression: 132,
  ClassModification: 133,
  class_modification: 133,
  ArgumentList: 134,
  argument_list: 134,
  Argument: 135,
  argument: 135,
  ElementModificationOrReplaceable: 136,
  element_modification_or_replaceable: 136,
  ElementModification: 137,
  element_modification: 137,
  ElementRedeclaration: 138,
  element_redeclaration: 138,
  ElementReplaceable: 139,
  element_replaceable: 139,
  ComponentClause1: 140,
  component_clause1: 140,
  ComponentDeclaration1: 141,
  component_declaration1: 141,
  ShortClassDefinition: 142,
  short_class_definition: 142,
  EquationSection: 143,
  equation_section: 143,
  AlgorithmSection: 144,
  algorithm_section: 144,
  SomeEquation: 145,
  some_equation: 145,
  EquationOrProcedure: 146,
  equation_or_procedure: 146,
  SimpleEquation: 147,
  simple_equation: 147,
  Statement: 148,
  statement: 148,
  StatementOrProcedure: 149,
  statement_or_procedure: 149,
  AssignmentStatement: 150,
  assignment_statement: 150,
  FunctionCall: 151,
  function_call: 151,
  IfEquation: 152,
  if_equation: 152,
  IfStatement: 153,
  if_statement: 153,
  ForEquation: 154,
  for_equation: 154,
  ForStatement: 155,
  for_statement: 155,
  ForIndices: 156,
  for_indices: 156,
  ForIndex: 157,
  for_index: 157,
  WhileStatement: 158,
  while_statement: 158,
  WhenEquation: 159,
  when_equation: 159,
  WhenStatement: 160,
  when_statement: 160,
  ConnectEquation: 161,
  connect_equation: 161,
  Expression: 162,
  expression: 162,
  Primary: 163,
  primary: 163,
  LhsExpression: 164,
  lhs_expression: 164,
  LhsPrimary: 165,
  lhs_primary: 165,
  UnsignedNumber: 166,
  unsigned_number: 166,
  TypeSpecifier: 167,
  type_specifier: 167,
  Name: 168,
  name: 168,
  ComponentReference: 169,
  component_reference: 169,
  ResultReference: 170,
  result_reference: 170,
  FunctionCallArgs: 171,
  function_call_args: 171,
  FunctionArguments: 172,
  function_arguments: 172,
  FunctionArgumentsNonFirst: 173,
  function_arguments_non_first: 173,
  ArrayArguments: 174,
  array_arguments: 174,
  ArrayArgumentsNonFirst: 175,
  array_arguments_non_first: 175,
  NamedArguments: 176,
  named_arguments: 176,
  NamedArgument: 177,
  named_argument: 177,
  FunctionArgument: 178,
  function_argument: 178,
  FunctionPartialApplication: 179,
  function_partial_application: 179,
  OutputExpressionList: 180,
  output_expression_list: 180,
  ExpressionList: 181,
  expression_list: 181,
  ArraySubscripts: 182,
  array_subscripts: 182,
  Subscript: 183,
  subscript: 183,
  Description: 184,
  description: 184,
  DescriptionString: 185,
  description_string: 185,
  AnnotationClause: 186,
  annotation_clause: 186,
  START: 187,
  _START: 187,
  Identifier: 333,
  identifier: 333,
  StringLiteral: 334,
  string_literal: 334,
  UnsignedInteger: 335,
  unsigned_integer: 335,
  UnsignedReal: 336,
  unsigned_real: 336,
  EOF: 1023,
};

export const FieldId = {
  ClassPrefixes: 1,
  class_prefixes: 1,
  ClassSpecifier: 2,
  class_specifier: 2,
  Name: 3,
  name: 3,
  Description: 4,
  description: 4,
  Composition: 5,
  composition: 5,
  EndName: 6,
  end_name: 6,
  BasePrefix: 7,
  base_prefix: 7,
  TypeSpecifier: 8,
  type_specifier: 8,
  ArraySubscripts: 9,
  array_subscripts: 9,
  ClassModification: 10,
  class_modification: 10,
  EnumList: 11,
  enum_list: 11,
  AnnotationClause: 12,
  annotation_clause: 12,
  ImportClause: 13,
  import_clause: 13,
  ExtendsClause: 14,
  extends_clause: 14,
  ClassDefinition: 15,
  class_definition: 15,
  ComponentClause: 16,
  component_clause: 16,
  ConstrainingClause: 17,
  constraining_clause: 17,
  Alias: 18,
  alias: 18,
  ImportList: 19,
  import_list: 19,
  Modification: 20,
  modification: 20,
  TypePrefix: 21,
  type_prefix: 21,
  ComponentList: 22,
  component_list: 22,
  ComponentDeclaration: 23,
  component_declaration: 23,
  Declaration: 24,
  declaration: 24,
  ModificationExpression: 25,
  modification_expression: 25,
  IsEach: 26,
  is_each: 26,
  IsFinal: 27,
  is_final: 27,
  Replaceable: 28,
  replaceable: 28,
  ComponentClause1: 29,
  component_clause1: 29,
  ElementReplaceable: 30,
  element_replaceable: 30,
  Lhs: 31,
  lhs: 31,
  Rhs: 32,
  rhs: 32,
  Target: 33,
  target: 33,
  Value: 34,
  value: 34,
  Args: 35,
  args: 35,
  Condition: 36,
  condition: 36,
  Body: 37,
  body: 37,
  ElseCondition: 38,
  elseCondition: 38,
  ElseBody: 39,
  elseBody: 39,
  FinalBody: 40,
  finalBody: 40,
  Indices: 41,
  indices: 41,
  Variable: 42,
  variable: 42,
  Range: 43,
  range: 43,
  Left: 44,
  left: 44,
  Right: 45,
  right: 45,
  Operand: 46,
  operand: 46,
  Callee: 47,
  callee: 47,
  Argument: 48,
  argument: 48,
  Expression: 49,
  expression: 49,
  Subscripts: 50,
  subscripts: 50,
  Member: 51,
  member: 51,
  Rows: 52,
  rows: 52,
  Arguments: 53,
  arguments: 53,
  Flexible: 54,
  flexible: 54,
};

/** Strips quotes from parser token strings (e.g. '"der"' -> 'der', '":' -> ':') */
export function normalizeToken(token) {
  if (!token) return "";
  return token.charCodeAt(0) === 34 && token.charCodeAt(token.length - 1) === 34
    ? token.slice(1, -1)
    : token;
}

/** Returns the normalized type of a CST node (stripped of quotes). */
export function cstKind(node) {
  return node ? normalizeToken(node.type) : "";
}
export function isProgram(node) {
  return node != null && node.typeId === 100;
}
export function isStoredDefinition(node) {
  return node != null && node.typeId === 101;
}
export function isWithinClause(node) {
  return node != null && node.typeId === 102;
}
export function isClassDefinition(node) {
  return node != null && node.typeId === 103;
}
export function isClassPrefixes(node) {
  return node != null && node.typeId === 104;
}
export function isClassSpecifier(node) {
  return node != null && node.typeId === 105;
}
export function isLongClassSpecifier(node) {
  return node != null && node.typeId === 106;
}
export function isShortClassSpecifier(node) {
  return node != null && node.typeId === 107;
}
export function isDerClassSpecifier(node) {
  return node != null && node.typeId === 108;
}
export function isBasePrefix(node) {
  return node != null && node.typeId === 109;
}
export function isEnumList(node) {
  return node != null && node.typeId === 110;
}
export function isEnumerationLiteral(node) {
  return node != null && node.typeId === 111;
}
export function isComposition(node) {
  return node != null && node.typeId === 112;
}
export function isExternalClause(node) {
  return node != null && node.typeId === 113;
}
export function isLanguageSpecification(node) {
  return node != null && node.typeId === 114;
}
export function isExternalFunctionCall(node) {
  return node != null && node.typeId === 115;
}
export function isElementList(node) {
  return node != null && node.typeId === 116;
}
export function isElement(node) {
  return node != null && node.typeId === 117;
}
export function isImportClause(node) {
  return node != null && node.typeId === 118;
}
export function isImportList(node) {
  return node != null && node.typeId === 119;
}
export function isExtendsClause(node) {
  return node != null && node.typeId === 120;
}
export function isConstrainingClause(node) {
  return node != null && node.typeId === 121;
}
export function isClassOrInheritanceModification(node) {
  return node != null && node.typeId === 122;
}
export function isArgumentOrInheritanceModificationList(node) {
  return node != null && node.typeId === 123;
}
export function isInheritanceModification(node) {
  return node != null && node.typeId === 124;
}
export function isComponentClause(node) {
  return node != null && node.typeId === 125;
}
export function isTypePrefix(node) {
  return node != null && node.typeId === 126;
}
export function isComponentList(node) {
  return node != null && node.typeId === 127;
}
export function isComponentDeclaration(node) {
  return node != null && node.typeId === 128;
}
export function isConditionAttribute(node) {
  return node != null && node.typeId === 129;
}
export function isDeclaration(node) {
  return node != null && node.typeId === 130;
}
export function isModification(node) {
  return node != null && node.typeId === 131;
}
export function isModificationExpression(node) {
  return node != null && node.typeId === 132;
}
export function isClassModification(node) {
  return node != null && node.typeId === 133;
}
export function isArgumentList(node) {
  return node != null && node.typeId === 134;
}
export function isArgument(node) {
  return node != null && node.typeId === 135;
}
export function isElementModificationOrReplaceable(node) {
  return node != null && node.typeId === 136;
}
export function isElementModification(node) {
  return node != null && node.typeId === 137;
}
export function isElementRedeclaration(node) {
  return node != null && node.typeId === 138;
}
export function isElementReplaceable(node) {
  return node != null && node.typeId === 139;
}
export function isComponentClause1(node) {
  return node != null && node.typeId === 140;
}
export function isComponentDeclaration1(node) {
  return node != null && node.typeId === 141;
}
export function isShortClassDefinition(node) {
  return node != null && node.typeId === 142;
}
export function isEquationSection(node) {
  return node != null && node.typeId === 143;
}
export function isAlgorithmSection(node) {
  return node != null && node.typeId === 144;
}
export function isSomeEquation(node) {
  return node != null && node.typeId === 145;
}
export function isEquationOrProcedure(node) {
  return node != null && node.typeId === 146;
}
export function isSimpleEquation(node) {
  return node != null && node.typeId === 147;
}
export function isStatement(node) {
  return node != null && node.typeId === 148;
}
export function isStatementOrProcedure(node) {
  return node != null && node.typeId === 149;
}
export function isAssignmentStatement(node) {
  return node != null && node.typeId === 150;
}
export function isFunctionCall(node) {
  return node != null && node.typeId === 151;
}
export function isIfEquation(node) {
  return node != null && node.typeId === 152;
}
export function isIfStatement(node) {
  return node != null && node.typeId === 153;
}
export function isForEquation(node) {
  return node != null && node.typeId === 154;
}
export function isForStatement(node) {
  return node != null && node.typeId === 155;
}
export function isForIndices(node) {
  return node != null && node.typeId === 156;
}
export function isForIndex(node) {
  return node != null && node.typeId === 157;
}
export function isWhileStatement(node) {
  return node != null && node.typeId === 158;
}
export function isWhenEquation(node) {
  return node != null && node.typeId === 159;
}
export function isWhenStatement(node) {
  return node != null && node.typeId === 160;
}
export function isConnectEquation(node) {
  return node != null && node.typeId === 161;
}
export function isExpression(node) {
  return node != null && node.typeId === 162;
}
export function isPrimary(node) {
  return node != null && node.typeId === 163;
}
export function isLhsExpression(node) {
  return node != null && node.typeId === 164;
}
export function isLhsPrimary(node) {
  return node != null && node.typeId === 165;
}
export function isUnsignedNumber(node) {
  return node != null && node.typeId === 166;
}
export function isTypeSpecifier(node) {
  return node != null && node.typeId === 167;
}
export function isName(node) {
  return node != null && node.typeId === 168;
}
export function isComponentReference(node) {
  return node != null && node.typeId === 169;
}
export function isResultReference(node) {
  return node != null && node.typeId === 170;
}
export function isFunctionCallArgs(node) {
  return node != null && node.typeId === 171;
}
export function isFunctionArguments(node) {
  return node != null && node.typeId === 172;
}
export function isFunctionArgumentsNonFirst(node) {
  return node != null && node.typeId === 173;
}
export function isArrayArguments(node) {
  return node != null && node.typeId === 174;
}
export function isArrayArgumentsNonFirst(node) {
  return node != null && node.typeId === 175;
}
export function isNamedArguments(node) {
  return node != null && node.typeId === 176;
}
export function isNamedArgument(node) {
  return node != null && node.typeId === 177;
}
export function isFunctionArgument(node) {
  return node != null && node.typeId === 178;
}
export function isFunctionPartialApplication(node) {
  return node != null && node.typeId === 179;
}
export function isOutputExpressionList(node) {
  return node != null && node.typeId === 180;
}
export function isExpressionList(node) {
  return node != null && node.typeId === 181;
}
export function isArraySubscripts(node) {
  return node != null && node.typeId === 182;
}
export function isSubscript(node) {
  return node != null && node.typeId === 183;
}
export function isDescription(node) {
  return node != null && node.typeId === 184;
}
export function isDescriptionString(node) {
  return node != null && node.typeId === 185;
}
export function isAnnotationClause(node) {
  return node != null && node.typeId === 186;
}
export function isIdentifier(node) {
  return node != null && node.typeId === 333;
}
export function isStringLiteral(node) {
  return node != null && node.typeId === 334;
}
export function isUnsignedInteger(node) {
  return node != null && node.typeId === 335;
}
export function isUnsignedReal(node) {
  return node != null && node.typeId === 336;
}
export const Cst = {
  kind: cstKind,
  normalize: normalizeToken,
  Program: {
    typeId: 100,
    type: "program",
    is(node) { return node != null && node.typeId === 100; },
  },
  StoredDefinition: {
    typeId: 101,
    type: "stored_definition",
    is(node) { return node != null && node.typeId === 101; },
  },
  WithinClause: {
    typeId: 102,
    type: "within_clause",
    is(node) { return node != null && node.typeId === 102; },
  },
  ClassDefinition: {
    typeId: 103,
    type: "class_definition",
    is(node) { return node != null && node.typeId === 103; },
    classPrefixes(node) {
      return node ? node.childForFieldId(1) : null;
    },
    classPrefixesList(node) {
      return node ? node.childrenForFieldId(1) : [];
    },
    classSpecifier(node) {
      return node ? node.childForFieldId(2) : null;
    },
    classSpecifierList(node) {
      return node ? node.childrenForFieldId(2) : [];
    },
  },
  ClassPrefixes: {
    typeId: 104,
    type: "class_prefixes",
    is(node) { return node != null && node.typeId === 104; },
  },
  ClassSpecifier: {
    typeId: 105,
    type: "class_specifier",
    is(node) { return node != null && node.typeId === 105; },
  },
  LongClassSpecifier: {
    typeId: 106,
    type: "long_class_specifier",
    is(node) { return node != null && node.typeId === 106; },
    name(node) {
      return node ? node.childForFieldId(3) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(3) : [];
    },
    description(node) {
      return node ? node.childForFieldId(4) : null;
    },
    descriptionList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    composition(node) {
      return node ? node.childForFieldId(5) : null;
    },
    compositionList(node) {
      return node ? node.childrenForFieldId(5) : [];
    },
    endName(node) {
      return node ? node.childForFieldId(6) : null;
    },
    endNameList(node) {
      return node ? node.childrenForFieldId(6) : [];
    },
  },
  ShortClassSpecifier: {
    typeId: 107,
    type: "short_class_specifier",
    is(node) { return node != null && node.typeId === 107; },
    name(node) {
      return node ? node.childForFieldId(3) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(3) : [];
    },
    basePrefix(node) {
      return node ? node.childForFieldId(7) : null;
    },
    basePrefixList(node) {
      return node ? node.childrenForFieldId(7) : [];
    },
    typeSpecifier(node) {
      return node ? node.childForFieldId(8) : null;
    },
    typeSpecifierList(node) {
      return node ? node.childrenForFieldId(8) : [];
    },
    classModification(node) {
      return node ? node.childForFieldId(10) : null;
    },
    classModificationList(node) {
      return node ? node.childrenForFieldId(10) : [];
    },
    description(node) {
      return node ? node.childForFieldId(4) : null;
    },
    descriptionList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    arraySubscripts(node) {
      return node ? node.childForFieldId(9) : null;
    },
    arraySubscriptsList(node) {
      return node ? node.childrenForFieldId(9) : [];
    },
    enumList(node) {
      return node ? node.childForFieldId(11) : null;
    },
    enumListList(node) {
      return node ? node.childrenForFieldId(11) : [];
    },
  },
  DerClassSpecifier: {
    typeId: 108,
    type: "der_class_specifier",
    is(node) { return node != null && node.typeId === 108; },
    name(node) {
      return node ? node.childForFieldId(3) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(3) : [];
    },
  },
  BasePrefix: {
    typeId: 109,
    type: "base_prefix",
    is(node) { return node != null && node.typeId === 109; },
  },
  EnumList: {
    typeId: 110,
    type: "enum_list",
    is(node) { return node != null && node.typeId === 110; },
  },
  EnumerationLiteral: {
    typeId: 111,
    type: "enumeration_literal",
    is(node) { return node != null && node.typeId === 111; },
  },
  Composition: {
    typeId: 112,
    type: "composition",
    is(node) { return node != null && node.typeId === 112; },
    annotationClause(node) {
      return node ? node.childForFieldId(12) : null;
    },
    annotationClauseList(node) {
      return node ? node.childrenForFieldId(12) : [];
    },
  },
  ExternalClause: {
    typeId: 113,
    type: "external_clause",
    is(node) { return node != null && node.typeId === 113; },
  },
  LanguageSpecification: {
    typeId: 114,
    type: "language_specification",
    is(node) { return node != null && node.typeId === 114; },
  },
  ExternalFunctionCall: {
    typeId: 115,
    type: "external_function_call",
    is(node) { return node != null && node.typeId === 115; },
  },
  ElementList: {
    typeId: 116,
    type: "element_list",
    is(node) { return node != null && node.typeId === 116; },
    annotationClause(node) {
      return node ? node.childForFieldId(12) : null;
    },
    annotationClauseList(node) {
      return node ? node.childrenForFieldId(12) : [];
    },
  },
  Element: {
    typeId: 117,
    type: "element",
    is(node) { return node != null && node.typeId === 117; },
    importClause(node) {
      return node ? node.childForFieldId(13) : null;
    },
    importClauseList(node) {
      return node ? node.childrenForFieldId(13) : [];
    },
    extendsClause(node) {
      return node ? node.childForFieldId(14) : null;
    },
    extendsClauseList(node) {
      return node ? node.childrenForFieldId(14) : [];
    },
    classDefinition(node) {
      return node ? node.childForFieldId(15) : null;
    },
    classDefinitionList(node) {
      return node ? node.childrenForFieldId(15) : [];
    },
    componentClause(node) {
      return node ? node.childForFieldId(16) : null;
    },
    componentClauseList(node) {
      return node ? node.childrenForFieldId(16) : [];
    },
    constrainingClause(node) {
      return node ? node.childForFieldId(17) : null;
    },
    constrainingClauseList(node) {
      return node ? node.childrenForFieldId(17) : [];
    },
    description(node) {
      return node ? node.childForFieldId(4) : null;
    },
    descriptionList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
  },
  ImportClause: {
    typeId: 118,
    type: "import_clause",
    is(node) { return node != null && node.typeId === 118; },
    description(node) {
      return node ? node.childForFieldId(4) : null;
    },
    descriptionList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    alias(node) {
      return node ? node.childForFieldId(18) : null;
    },
    aliasList(node) {
      return node ? node.childrenForFieldId(18) : [];
    },
    name(node) {
      return node ? node.childForFieldId(3) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(3) : [];
    },
    importList(node) {
      return node ? node.childForFieldId(19) : null;
    },
    importListList(node) {
      return node ? node.childrenForFieldId(19) : [];
    },
  },
  ImportList: {
    typeId: 119,
    type: "import_list",
    is(node) { return node != null && node.typeId === 119; },
  },
  ExtendsClause: {
    typeId: 120,
    type: "extends_clause",
    is(node) { return node != null && node.typeId === 120; },
    typeSpecifier(node) {
      return node ? node.childForFieldId(8) : null;
    },
    typeSpecifierList(node) {
      return node ? node.childrenForFieldId(8) : [];
    },
  },
  ConstrainingClause: {
    typeId: 121,
    type: "constraining_clause",
    is(node) { return node != null && node.typeId === 121; },
    typeSpecifier(node) {
      return node ? node.childForFieldId(8) : null;
    },
    typeSpecifierList(node) {
      return node ? node.childrenForFieldId(8) : [];
    },
    modification(node) {
      return node ? node.childForFieldId(20) : null;
    },
    modificationList(node) {
      return node ? node.childrenForFieldId(20) : [];
    },
  },
  ClassOrInheritanceModification: {
    typeId: 122,
    type: "class_or_inheritance_modification",
    is(node) { return node != null && node.typeId === 122; },
  },
  ArgumentOrInheritanceModificationList: {
    typeId: 123,
    type: "argument_or_inheritance_modification_list",
    is(node) { return node != null && node.typeId === 123; },
  },
  InheritanceModification: {
    typeId: 124,
    type: "inheritance_modification",
    is(node) { return node != null && node.typeId === 124; },
  },
  ComponentClause: {
    typeId: 125,
    type: "component_clause",
    is(node) { return node != null && node.typeId === 125; },
    typePrefix(node) {
      return node ? node.childForFieldId(21) : null;
    },
    typePrefixList(node) {
      return node ? node.childrenForFieldId(21) : [];
    },
    typeSpecifier(node) {
      return node ? node.childForFieldId(8) : null;
    },
    typeSpecifierList(node) {
      return node ? node.childrenForFieldId(8) : [];
    },
    componentDeclaration(node) {
      return node ? node.childForFieldId(23) : null;
    },
    componentDeclarationList(node) {
      return node ? node.childrenForFieldId(23) : [];
    },
    componentList(node) {
      return node ? node.childForFieldId(22) : null;
    },
    componentListList(node) {
      return node ? node.childrenForFieldId(22) : [];
    },
    arraySubscripts(node) {
      return node ? node.childForFieldId(9) : null;
    },
    arraySubscriptsList(node) {
      return node ? node.childrenForFieldId(9) : [];
    },
  },
  TypePrefix: {
    typeId: 126,
    type: "type_prefix",
    is(node) { return node != null && node.typeId === 126; },
  },
  ComponentList: {
    typeId: 127,
    type: "component_list",
    is(node) { return node != null && node.typeId === 127; },
    componentDeclaration(node) {
      return node ? node.childForFieldId(23) : null;
    },
    componentDeclarationList(node) {
      return node ? node.childrenForFieldId(23) : [];
    },
  },
  ComponentDeclaration: {
    typeId: 128,
    type: "component_declaration",
    is(node) { return node != null && node.typeId === 128; },
    declaration(node) {
      return node ? node.childForFieldId(24) : null;
    },
    declarationList(node) {
      return node ? node.childrenForFieldId(24) : [];
    },
    description(node) {
      return node ? node.childForFieldId(4) : null;
    },
    descriptionList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
  },
  ConditionAttribute: {
    typeId: 129,
    type: "condition_attribute",
    is(node) { return node != null && node.typeId === 129; },
  },
  Declaration: {
    typeId: 130,
    type: "declaration",
    is(node) { return node != null && node.typeId === 130; },
    name(node) {
      return node ? node.childForFieldId(3) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(3) : [];
    },
    arraySubscripts(node) {
      return node ? node.childForFieldId(9) : null;
    },
    arraySubscriptsList(node) {
      return node ? node.childrenForFieldId(9) : [];
    },
    modification(node) {
      return node ? node.childForFieldId(20) : null;
    },
    modificationList(node) {
      return node ? node.childrenForFieldId(20) : [];
    },
  },
  Modification: {
    typeId: 131,
    type: "modification",
    is(node) { return node != null && node.typeId === 131; },
    classModification(node) {
      return node ? node.childForFieldId(10) : null;
    },
    classModificationList(node) {
      return node ? node.childrenForFieldId(10) : [];
    },
    modificationExpression(node) {
      return node ? node.childForFieldId(25) : null;
    },
    modificationExpressionList(node) {
      return node ? node.childrenForFieldId(25) : [];
    },
  },
  ModificationExpression: {
    typeId: 132,
    type: "modification_expression",
    is(node) { return node != null && node.typeId === 132; },
  },
  ClassModification: {
    typeId: 133,
    type: "class_modification",
    is(node) { return node != null && node.typeId === 133; },
  },
  ArgumentList: {
    typeId: 134,
    type: "argument_list",
    is(node) { return node != null && node.typeId === 134; },
  },
  Argument: {
    typeId: 135,
    type: "argument",
    is(node) { return node != null && node.typeId === 135; },
  },
  ElementModificationOrReplaceable: {
    typeId: 136,
    type: "element_modification_or_replaceable",
    is(node) { return node != null && node.typeId === 136; },
    isEach(node) {
      return node ? node.childForFieldId(26) : null;
    },
    isEachList(node) {
      return node ? node.childrenForFieldId(26) : [];
    },
    isFinal(node) {
      return node ? node.childForFieldId(27) : null;
    },
    isFinalList(node) {
      return node ? node.childrenForFieldId(27) : [];
    },
    modification(node) {
      return node ? node.childForFieldId(20) : null;
    },
    modificationList(node) {
      return node ? node.childrenForFieldId(20) : [];
    },
    replaceable(node) {
      return node ? node.childForFieldId(28) : null;
    },
    replaceableList(node) {
      return node ? node.childrenForFieldId(28) : [];
    },
  },
  ElementModification: {
    typeId: 137,
    type: "element_modification",
    is(node) { return node != null && node.typeId === 137; },
    name(node) {
      return node ? node.childForFieldId(3) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(3) : [];
    },
    modification(node) {
      return node ? node.childForFieldId(20) : null;
    },
    modificationList(node) {
      return node ? node.childrenForFieldId(20) : [];
    },
  },
  ElementRedeclaration: {
    typeId: 138,
    type: "element_redeclaration",
    is(node) { return node != null && node.typeId === 138; },
    isEach(node) {
      return node ? node.childForFieldId(26) : null;
    },
    isEachList(node) {
      return node ? node.childrenForFieldId(26) : [];
    },
    isFinal(node) {
      return node ? node.childForFieldId(27) : null;
    },
    isFinalList(node) {
      return node ? node.childrenForFieldId(27) : [];
    },
    classDefinition(node) {
      return node ? node.childForFieldId(15) : null;
    },
    classDefinitionList(node) {
      return node ? node.childrenForFieldId(15) : [];
    },
    componentClause1(node) {
      return node ? node.childForFieldId(29) : null;
    },
    componentClause1List(node) {
      return node ? node.childrenForFieldId(29) : [];
    },
    elementReplaceable(node) {
      return node ? node.childForFieldId(30) : null;
    },
    elementReplaceableList(node) {
      return node ? node.childrenForFieldId(30) : [];
    },
  },
  ElementReplaceable: {
    typeId: 139,
    type: "element_replaceable",
    is(node) { return node != null && node.typeId === 139; },
    classDefinition(node) {
      return node ? node.childForFieldId(15) : null;
    },
    classDefinitionList(node) {
      return node ? node.childrenForFieldId(15) : [];
    },
    componentClause1(node) {
      return node ? node.childForFieldId(29) : null;
    },
    componentClause1List(node) {
      return node ? node.childrenForFieldId(29) : [];
    },
    constrainingClause(node) {
      return node ? node.childForFieldId(17) : null;
    },
    constrainingClauseList(node) {
      return node ? node.childrenForFieldId(17) : [];
    },
  },
  ComponentClause1: {
    typeId: 140,
    type: "component_clause1",
    is(node) { return node != null && node.typeId === 140; },
    typePrefix(node) {
      return node ? node.childForFieldId(21) : null;
    },
    typePrefixList(node) {
      return node ? node.childrenForFieldId(21) : [];
    },
    typeSpecifier(node) {
      return node ? node.childForFieldId(8) : null;
    },
    typeSpecifierList(node) {
      return node ? node.childrenForFieldId(8) : [];
    },
    declaration(node) {
      return node ? node.childForFieldId(24) : null;
    },
    declarationList(node) {
      return node ? node.childrenForFieldId(24) : [];
    },
  },
  ComponentDeclaration1: {
    typeId: 141,
    type: "component_declaration1",
    is(node) { return node != null && node.typeId === 141; },
    declaration(node) {
      return node ? node.childForFieldId(24) : null;
    },
    declarationList(node) {
      return node ? node.childrenForFieldId(24) : [];
    },
    description(node) {
      return node ? node.childForFieldId(4) : null;
    },
    descriptionList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
  },
  ShortClassDefinition: {
    typeId: 142,
    type: "short_class_definition",
    is(node) { return node != null && node.typeId === 142; },
  },
  EquationSection: {
    typeId: 143,
    type: "equation_section",
    is(node) { return node != null && node.typeId === 143; },
  },
  AlgorithmSection: {
    typeId: 144,
    type: "algorithm_section",
    is(node) { return node != null && node.typeId === 144; },
  },
  SomeEquation: {
    typeId: 145,
    type: "some_equation",
    is(node) { return node != null && node.typeId === 145; },
  },
  EquationOrProcedure: {
    typeId: 146,
    type: "equation_or_procedure",
    is(node) { return node != null && node.typeId === 146; },
  },
  SimpleEquation: {
    typeId: 147,
    type: "simple_equation",
    is(node) { return node != null && node.typeId === 147; },
    lhs(node) {
      return node ? node.childForFieldId(31) : null;
    },
    lhsList(node) {
      return node ? node.childrenForFieldId(31) : [];
    },
    rhs(node) {
      return node ? node.childForFieldId(32) : null;
    },
    rhsList(node) {
      return node ? node.childrenForFieldId(32) : [];
    },
  },
  Statement: {
    typeId: 148,
    type: "statement",
    is(node) { return node != null && node.typeId === 148; },
  },
  StatementOrProcedure: {
    typeId: 149,
    type: "statement_or_procedure",
    is(node) { return node != null && node.typeId === 149; },
  },
  AssignmentStatement: {
    typeId: 150,
    type: "assignment_statement",
    is(node) { return node != null && node.typeId === 150; },
    target(node) {
      return node ? node.childForFieldId(33) : null;
    },
    targetList(node) {
      return node ? node.childrenForFieldId(33) : [];
    },
    value(node) {
      return node ? node.childForFieldId(34) : null;
    },
    valueList(node) {
      return node ? node.childrenForFieldId(34) : [];
    },
  },
  FunctionCall: {
    typeId: 151,
    type: "function_call",
    is(node) { return node != null && node.typeId === 151; },
    name(node) {
      return node ? node.childForFieldId(3) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(3) : [];
    },
    args(node) {
      return node ? node.childForFieldId(35) : null;
    },
    argsList(node) {
      return node ? node.childrenForFieldId(35) : [];
    },
  },
  IfEquation: {
    typeId: 152,
    type: "if_equation",
    is(node) { return node != null && node.typeId === 152; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
    body(node) {
      return node ? node.childForFieldId(37) : null;
    },
    bodyList(node) {
      return node ? node.childrenForFieldId(37) : [];
    },
    elseCondition(node) {
      return node ? node.childForFieldId(38) : null;
    },
    elseConditionList(node) {
      return node ? node.childrenForFieldId(38) : [];
    },
    elseBody(node) {
      return node ? node.childForFieldId(39) : null;
    },
    elseBodyList(node) {
      return node ? node.childrenForFieldId(39) : [];
    },
    finalBody(node) {
      return node ? node.childForFieldId(40) : null;
    },
    finalBodyList(node) {
      return node ? node.childrenForFieldId(40) : [];
    },
  },
  IfStatement: {
    typeId: 153,
    type: "if_statement",
    is(node) { return node != null && node.typeId === 153; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
    body(node) {
      return node ? node.childForFieldId(37) : null;
    },
    bodyList(node) {
      return node ? node.childrenForFieldId(37) : [];
    },
    elseCondition(node) {
      return node ? node.childForFieldId(38) : null;
    },
    elseConditionList(node) {
      return node ? node.childrenForFieldId(38) : [];
    },
    elseBody(node) {
      return node ? node.childForFieldId(39) : null;
    },
    elseBodyList(node) {
      return node ? node.childrenForFieldId(39) : [];
    },
    finalBody(node) {
      return node ? node.childForFieldId(40) : null;
    },
    finalBodyList(node) {
      return node ? node.childrenForFieldId(40) : [];
    },
  },
  ForEquation: {
    typeId: 154,
    type: "for_equation",
    is(node) { return node != null && node.typeId === 154; },
    indices(node) {
      return node ? node.childForFieldId(41) : null;
    },
    indicesList(node) {
      return node ? node.childrenForFieldId(41) : [];
    },
    body(node) {
      return node ? node.childForFieldId(37) : null;
    },
    bodyList(node) {
      return node ? node.childrenForFieldId(37) : [];
    },
  },
  ForStatement: {
    typeId: 155,
    type: "for_statement",
    is(node) { return node != null && node.typeId === 155; },
    indices(node) {
      return node ? node.childForFieldId(41) : null;
    },
    indicesList(node) {
      return node ? node.childrenForFieldId(41) : [];
    },
    body(node) {
      return node ? node.childForFieldId(37) : null;
    },
    bodyList(node) {
      return node ? node.childrenForFieldId(37) : [];
    },
  },
  ForIndices: {
    typeId: 156,
    type: "for_indices",
    is(node) { return node != null && node.typeId === 156; },
  },
  ForIndex: {
    typeId: 157,
    type: "for_index",
    is(node) { return node != null && node.typeId === 157; },
    variable(node) {
      return node ? node.childForFieldId(42) : null;
    },
    variableList(node) {
      return node ? node.childrenForFieldId(42) : [];
    },
    range(node) {
      return node ? node.childForFieldId(43) : null;
    },
    rangeList(node) {
      return node ? node.childrenForFieldId(43) : [];
    },
  },
  WhileStatement: {
    typeId: 158,
    type: "while_statement",
    is(node) { return node != null && node.typeId === 158; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
    body(node) {
      return node ? node.childForFieldId(37) : null;
    },
    bodyList(node) {
      return node ? node.childrenForFieldId(37) : [];
    },
  },
  WhenEquation: {
    typeId: 159,
    type: "when_equation",
    is(node) { return node != null && node.typeId === 159; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
    body(node) {
      return node ? node.childForFieldId(37) : null;
    },
    bodyList(node) {
      return node ? node.childrenForFieldId(37) : [];
    },
    elseCondition(node) {
      return node ? node.childForFieldId(38) : null;
    },
    elseConditionList(node) {
      return node ? node.childrenForFieldId(38) : [];
    },
    elseBody(node) {
      return node ? node.childForFieldId(39) : null;
    },
    elseBodyList(node) {
      return node ? node.childrenForFieldId(39) : [];
    },
  },
  WhenStatement: {
    typeId: 160,
    type: "when_statement",
    is(node) { return node != null && node.typeId === 160; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
    body(node) {
      return node ? node.childForFieldId(37) : null;
    },
    bodyList(node) {
      return node ? node.childrenForFieldId(37) : [];
    },
    elseCondition(node) {
      return node ? node.childForFieldId(38) : null;
    },
    elseConditionList(node) {
      return node ? node.childrenForFieldId(38) : [];
    },
    elseBody(node) {
      return node ? node.childForFieldId(39) : null;
    },
    elseBodyList(node) {
      return node ? node.childrenForFieldId(39) : [];
    },
  },
  ConnectEquation: {
    typeId: 161,
    type: "connect_equation",
    is(node) { return node != null && node.typeId === 161; },
    lhs(node) {
      return node ? node.childForFieldId(31) : null;
    },
    lhsList(node) {
      return node ? node.childrenForFieldId(31) : [];
    },
    rhs(node) {
      return node ? node.childForFieldId(32) : null;
    },
    rhsList(node) {
      return node ? node.childrenForFieldId(32) : [];
    },
  },
  Expression: {
    typeId: 162,
    type: "expression",
    is(node) { return node != null && node.typeId === 162; },
    left(node) {
      return node ? node.childForFieldId(44) : null;
    },
    leftList(node) {
      return node ? node.childrenForFieldId(44) : [];
    },
    right(node) {
      return node ? node.childForFieldId(45) : null;
    },
    rightList(node) {
      return node ? node.childrenForFieldId(45) : [];
    },
    operand(node) {
      return node ? node.childForFieldId(46) : null;
    },
    operandList(node) {
      return node ? node.childrenForFieldId(46) : [];
    },
  },
  Primary: {
    typeId: 163,
    type: "primary",
    is(node) { return node != null && node.typeId === 163; },
    callee(node) {
      return node ? node.childForFieldId(47) : null;
    },
    calleeList(node) {
      return node ? node.childrenForFieldId(47) : [];
    },
    args(node) {
      return node ? node.childForFieldId(35) : null;
    },
    argsList(node) {
      return node ? node.childrenForFieldId(35) : [];
    },
    argument(node) {
      return node ? node.childForFieldId(48) : null;
    },
    argumentList(node) {
      return node ? node.childrenForFieldId(48) : [];
    },
    rows(node) {
      return node ? node.childForFieldId(52) : null;
    },
    rowsList(node) {
      return node ? node.childrenForFieldId(52) : [];
    },
    arguments(node) {
      return node ? node.childForFieldId(53) : null;
    },
    argumentsList(node) {
      return node ? node.childrenForFieldId(53) : [];
    },
    expression(node) {
      return node ? node.childForFieldId(49) : null;
    },
    expressionList(node) {
      return node ? node.childrenForFieldId(49) : [];
    },
    subscripts(node) {
      return node ? node.childForFieldId(50) : null;
    },
    subscriptsList(node) {
      return node ? node.childrenForFieldId(50) : [];
    },
    member(node) {
      return node ? node.childForFieldId(51) : null;
    },
    memberList(node) {
      return node ? node.childrenForFieldId(51) : [];
    },
  },
  LhsExpression: {
    typeId: 164,
    type: "lhs_expression",
    is(node) { return node != null && node.typeId === 164; },
    left(node) {
      return node ? node.childForFieldId(44) : null;
    },
    leftList(node) {
      return node ? node.childrenForFieldId(44) : [];
    },
    right(node) {
      return node ? node.childForFieldId(45) : null;
    },
    rightList(node) {
      return node ? node.childrenForFieldId(45) : [];
    },
    operand(node) {
      return node ? node.childForFieldId(46) : null;
    },
    operandList(node) {
      return node ? node.childrenForFieldId(46) : [];
    },
  },
  LhsPrimary: {
    typeId: 165,
    type: "lhs_primary",
    is(node) { return node != null && node.typeId === 165; },
    callee(node) {
      return node ? node.childForFieldId(47) : null;
    },
    calleeList(node) {
      return node ? node.childrenForFieldId(47) : [];
    },
    args(node) {
      return node ? node.childForFieldId(35) : null;
    },
    argsList(node) {
      return node ? node.childrenForFieldId(35) : [];
    },
    argument(node) {
      return node ? node.childForFieldId(48) : null;
    },
    argumentList(node) {
      return node ? node.childrenForFieldId(48) : [];
    },
    rows(node) {
      return node ? node.childForFieldId(52) : null;
    },
    rowsList(node) {
      return node ? node.childrenForFieldId(52) : [];
    },
    arguments(node) {
      return node ? node.childForFieldId(53) : null;
    },
    argumentsList(node) {
      return node ? node.childrenForFieldId(53) : [];
    },
    expression(node) {
      return node ? node.childForFieldId(49) : null;
    },
    expressionList(node) {
      return node ? node.childrenForFieldId(49) : [];
    },
    subscripts(node) {
      return node ? node.childForFieldId(50) : null;
    },
    subscriptsList(node) {
      return node ? node.childrenForFieldId(50) : [];
    },
    member(node) {
      return node ? node.childForFieldId(51) : null;
    },
    memberList(node) {
      return node ? node.childrenForFieldId(51) : [];
    },
  },
  UnsignedNumber: {
    typeId: 166,
    type: "unsigned_number",
    is(node) { return node != null && node.typeId === 166; },
  },
  TypeSpecifier: {
    typeId: 167,
    type: "type_specifier",
    is(node) { return node != null && node.typeId === 167; },
  },
  Name: {
    typeId: 168,
    type: "name",
    is(node) { return node != null && node.typeId === 168; },
  },
  ComponentReference: {
    typeId: 169,
    type: "component_reference",
    is(node) { return node != null && node.typeId === 169; },
  },
  ResultReference: {
    typeId: 170,
    type: "result_reference",
    is(node) { return node != null && node.typeId === 170; },
  },
  FunctionCallArgs: {
    typeId: 171,
    type: "function_call_args",
    is(node) { return node != null && node.typeId === 171; },
  },
  FunctionArguments: {
    typeId: 172,
    type: "function_arguments",
    is(node) { return node != null && node.typeId === 172; },
  },
  FunctionArgumentsNonFirst: {
    typeId: 173,
    type: "function_arguments_non_first",
    is(node) { return node != null && node.typeId === 173; },
  },
  ArrayArguments: {
    typeId: 174,
    type: "array_arguments",
    is(node) { return node != null && node.typeId === 174; },
  },
  ArrayArgumentsNonFirst: {
    typeId: 175,
    type: "array_arguments_non_first",
    is(node) { return node != null && node.typeId === 175; },
  },
  NamedArguments: {
    typeId: 176,
    type: "named_arguments",
    is(node) { return node != null && node.typeId === 176; },
  },
  NamedArgument: {
    typeId: 177,
    type: "named_argument",
    is(node) { return node != null && node.typeId === 177; },
    name(node) {
      return node ? node.childForFieldId(3) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(3) : [];
    },
    value(node) {
      return node ? node.childForFieldId(34) : null;
    },
    valueList(node) {
      return node ? node.childrenForFieldId(34) : [];
    },
  },
  FunctionArgument: {
    typeId: 178,
    type: "function_argument",
    is(node) { return node != null && node.typeId === 178; },
  },
  FunctionPartialApplication: {
    typeId: 179,
    type: "function_partial_application",
    is(node) { return node != null && node.typeId === 179; },
  },
  OutputExpressionList: {
    typeId: 180,
    type: "output_expression_list",
    is(node) { return node != null && node.typeId === 180; },
  },
  ExpressionList: {
    typeId: 181,
    type: "expression_list",
    is(node) { return node != null && node.typeId === 181; },
  },
  ArraySubscripts: {
    typeId: 182,
    type: "array_subscripts",
    is(node) { return node != null && node.typeId === 182; },
  },
  Subscript: {
    typeId: 183,
    type: "subscript",
    is(node) { return node != null && node.typeId === 183; },
    flexible(node) {
      return node ? node.childForFieldId(54) : null;
    },
    flexibleList(node) {
      return node ? node.childrenForFieldId(54) : [];
    },
    expression(node) {
      return node ? node.childForFieldId(49) : null;
    },
    expressionList(node) {
      return node ? node.childrenForFieldId(49) : [];
    },
  },
  Description: {
    typeId: 184,
    type: "description",
    is(node) { return node != null && node.typeId === 184; },
  },
  DescriptionString: {
    typeId: 185,
    type: "description_string",
    is(node) { return node != null && node.typeId === 185; },
  },
  AnnotationClause: {
    typeId: 186,
    type: "annotation_clause",
    is(node) { return node != null && node.typeId === 186; },
  },
  Identifier: {
    typeId: 333,
    type: "identifier",
    is(node) { return node != null && node.typeId === 333; },
  },
  StringLiteral: {
    typeId: 334,
    type: "string_literal",
    is(node) { return node != null && node.typeId === 334; },
  },
  UnsignedInteger: {
    typeId: 335,
    type: "unsigned_integer",
    is(node) { return node != null && node.typeId === 335; },
  },
  UnsignedReal: {
    typeId: 336,
    type: "unsigned_real",
    is(node) { return node != null && node.typeId === 336; },
  },
};
