// SPDX-License-Identifier: AGPL-3.0-or-later
// @ts-nocheck
// Auto-generated TypeScript Wrapper for fortran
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
  typeof ["ERROR","/[ \\t\\r\\n]+/","/![^\\n]*/","\";\"","\"*\"","\"(\"","\")\"","\",\"","\"=\"","\":\"","\"=>\"","\"::\"","\"+\"","\"-\"","\"/\"","\"**\"","\"//\"","\"==\"","\"/=\"","\"<\"","\"<=\"","\">\"","\">=\"","\"[\"","\"]\"","\"%\"","\".\"","\"(/\"","\"/)\"","/[Pp][Rr][Oo][Gg][Rr][Aa][Mm]/","/[Ss][Uu][Bb][Rr][Oo][Uu][Tt][Ii][Nn][Ee]/","/[Ff][Uu][Nn][Cc][Tt][Ii][Oo][Nn]/","/[Mm][Oo][Dd][Uu][Ll][Ee]/","/[Ss][Uu][Bb][Mm][Oo][Dd][Uu][Ll][Ee]/","/[Mm][Oo][Dd][Uu][Ll][Ee][ \\t]+[Pp][Rr][Oo][Cc][Ee][Dd][Uu][Rr][Ee]/","/[Cc][Oo][Nn][Tt][Aa][Ii][Nn][Ss]/","/[Pp][Uu][Rr][Ee]/","/[Ee][Ll][Ee][Mm][Ee][Nn][Tt][Aa][Ll]/","/[Rr][Ee][Cc][Uu][Rr][Ss][Ii][Vv][Ee]/","/[Rr][Ee][Ss][Uu][Ll][Tt]/","/[Bb][Ii][Nn][Dd]/","/[Ii][Mm][Pp][Oo][Rr][Tt]/","/[Uu][Ss][Ee]/","/[Oo][Nn][Ll][Yy]/","/[Nn][Oo][Nn]_[Ii][Nn][Tt][Rr][Ii][Nn][Ss][Ii][Cc]/","/[Aa][Ll][Ll][Oo][Cc][Aa][Tt][Ee]/","/[Dd][Ee][Aa][Ll][Ll][Oo][Cc][Aa][Tt][Ee]/","/[Nn][Uu][Ll][Ll][Ii][Ff][Yy]/","/[Ee][Nn][Dd]/","/[Ee][Nn][Dd][ \\t]+[Pp][Rr][Oo][Gg][Rr][Aa][Mm]/","/[Ee][Nn][Dd][ \\t]+[Ss][Uu][Bb][Rr][Oo][Uu][Tt][Ii][Nn][Ee]/","/[Ee][Nn][Dd][ \\t]+[Ff][Uu][Nn][Cc][Tt][Ii][Oo][Nn]/","/[Ee][Nn][Dd][ \\t]+[Mm][Oo][Dd][Uu][Ll][Ee]/","/[Ee][Nn][Dd][ \\t]+[Ss][Uu][Bb][Mm][Oo][Dd][Uu][Ll][Ee]/","/[Ee][Nn][Dd][ \\t]+[Pp][Rr][Oo][Cc][Ee][Dd][Uu][Rr][Ee]/","/[Ee][Nn][Dd][ \\t]*[Tt][Yy][Pp][Ee](?:[ \\t]+[A-Za-z_][A-Za-z0-9_]*)?/","/[Ee][Nn][Dd][ \\t]*[Ii][Nn][Tt][Ee][Rr][Ff][Aa][Cc][Ee](?:[ \\t]+[^\\n!]*)?/","/[Ee][Nn][Dd][ \\t]*[Ss][Ee][Ll][Ee][Cc][Tt]/","/[Ee][Nn][Dd][ \\t]*[Ww][Hh][Ee][Rr][Ee]/","/[Ee][Nn][Dd][ \\t]*[Ff][Oo][Rr][Aa][Ll][Ll]/","/[Ee][Nn][Dd][ \\t]*[Bb][Ll][Oo][Cc][Kk]/","/[Ee][Nn][Dd][ \\t]*[Aa][Ss][Ss][Oo][Cc][Ii][Aa][Tt][Ee]/","/(?:[Kk][Ii][Nn][Dd]|[Ll][Ee][Nn])[ \\t]*=/","/[Ii][Ff]/","/[Tt][Hh][Ee][Nn]/","/[Ee][Nn][Dd][ \\t]*[Ii][Ff]/","/[Ee][Ll][Ss][Ee][ \\t]*[Ii][Ff]/","/[Ee][Ll][Ss][Ee]/","/[Ss][Ee][Ll][Ee][Cc][Tt][ \\t]*[Cc][Aa][Ss][Ee]/","/[Ss][Ee][Ll][Ee][Cc][Tt][ \\t]*[Tt][Yy][Pp][Ee]/","/[Tt][Yy][Pp][Ee][ \\t]+[Ii][Ss]/","/[Cc][Ll][Aa][Ss][Ss][ \\t]+[Ii][Ss]/","/[Cc][Ll][Aa][Ss][Ss][ \\t]+[Dd][Ee][Ff][Aa][Uu][Ll][Tt]/","/[Cc][Aa][Ss][Ee]/","/[Dd][Ee][Ff][Aa][Uu][Ll][Tt]/","/[Dd][Oo]/","/[Ww][Hh][Ii][Ll][Ee]/","/[Cc][Oo][Nn][Cc][Uu][Rr][Rr][Ee][Nn][Tt]/","/[Ee][Nn][Dd][ \\t]*[Dd][Oo]/","/[Ww][Hh][Ee][Rr][Ee]/","/[Ee][Ll][Ss][Ee][ \\t]*[Ww][Hh][Ee][Rr][Ee]/","/[Ff][Oo][Rr][Aa][Ll][Ll]/","/[Bb][Ll][Oo][Cc][Kk]/","/[Aa][Ss][Ss][Oo][Cc][Ii][Aa][Tt][Ee]/","/[Ii][Nn][Tt][Ee][Rr][Ff][Aa][Cc][Ee]/","/[Pp][Rr][Oo][Cc][Ee][Dd][Uu][Rr][Ee]/","/[Gg][Ee][Nn][Ee][Rr][Ii][Cc]/","/[Pp][Aa][Ss][Ss]/","/[Nn][Oo][Pp][Aa][Ss][Ss]/","/[Dd][Ee][Ff][Ee][Rr][Rr][Ee][Dd]/","/[Nn][Oo][Nn]_[Oo][Vv][Ee][Rr][Rr][Ii][Dd][Aa][Bb][Ll][Ee]/","/[Ff][Ii][Nn][Aa][Ll]/","/[Oo][Pp][Ee][Rr][Aa][Tt][Oo][Rr]/","/[Aa][Ss][Ss][Ii][Gg][Nn][Mm][Ee][Nn][Tt]/","/[Tt][Yy][Pp][Ee]/","/[Cc][Ll][Aa][Ss][Ss]/","/[Aa][Bb][Ss][Tt][Rr][Aa][Cc][Tt]/","/[Ee][Xx][Tt][Ee][Nn][Dd][Ss]/","/[Cc][Oo][Dd][Ii][Mm][Ee][Nn][Ss][Ii][Oo][Nn]/","/[Ss][Yy][Nn][Cc][ \\t]+[Aa][Ll][Ll]/","/[Ss][Yy][Nn][Cc][ \\t]+[Ii][Mm][Aa][Gg][Ee][Ss]/","/[Ss][Yy][Nn][Cc][ \\t]+[Mm][Ee][Mm][Oo][Rr][Yy]/","/[Cc][Aa][Ll][Ll]/","/[Rr][Ee][Tt][Uu][Rr][Nn]/","/[Cc][Oo][Nn][Tt][Ii][Nn][Uu][Ee]/","/[Ss][Tt][Oo][Pp]/","/[Pp][Aa][Uu][Ss][Ee]/","/[Ee][Xx][Ii][Tt]/","/[Cc][Yy][Cc][Ll][Ee]/","/(?:[Gg][Oo][ \\t]*[Tt][Oo]|[Gg][Oo][Tt][Oo])/","/[Pp][Rr][Ii][Nn][Tt]/","/[Ww][Rr][Ii][Tt][Ee]/","/[Rr][Ee][Aa][Dd]/","/[Oo][Pp][Ee][Nn]/","/[Cc][Ll][Oo][Ss][Ee]/","/[Ff][Oo][Rr][Mm][Aa][Tt]/","/[Cc][Oo][Mm][Mm][Oo][Nn]/","/[Ee][Qq][Uu][Ii][Vv][Aa][Ll][Ee][Nn][Cc][Ee]/","/[Dd][Aa][Tt][Aa]/","/[Pp][Aa][Rr][Aa][Mm][Ee][Tt][Ee][Rr]/","/[Dd][Ii][Mm][Ee][Nn][Ss][Ii][Oo][Nn]/","/[Ii][Mm][Pp][Ll][Ii][Cc][Ii][Tt]/","/[Nn][Oo][Nn][Ee]/","/[Ii][Nn][Tt][Ee][Nn][Tt]/","/(?:[Ii][Nn][ \\t]*[Oo][Uu][Tt]|[Ii][Nn]|[Oo][Uu][Tt])/","/[Ss][Aa][Vv][Ee]/","/[Aa][Ll][Ll][Oo][Cc][Aa][Tt][Aa][Bb][Ll][Ee]/","/[Oo][Pp][Tt][Ii][Oo][Nn][Aa][Ll]/","/[Vv][Aa][Ll][Uu][Ee]/","/[Pp][Oo][Ii][Nn][Tt][Ee][Rr]/","/[Tt][Aa][Rr][Gg][Ee][Tt]/","/[Pp][Rr][Oo][Tt][Ee][Cc][Tt][Ee][Dd]/","/[Vv][Oo][Ll][Aa][Tt][Ii][Ll][Ee]/","/[Cc][Oo][Nn][Tt][Ii][Gg][Uu][Oo][Uu][Ss]/","/[Pp][Uu][Bb][Ll][Ii][Cc]/","/[Pp][Rr][Ii][Vv][Aa][Tt][Ee]/","/[Ee][Xx][Tt][Ee][Rr][Nn][Aa][Ll]/","/[Ii][Nn][Tt][Rr][Ii][Nn][Ss][Ii][Cc]/","/(?:[Rr][Ee][Aa][Ll]|[Ii][Nn][Tt][Ee][Gg][Ee][Rr]|[Dd][Oo][Uu][Bb][Ll][Ee][ \\t]+[Pp][Rr][Ee][Cc][Ii][Ss][Ii][Oo][Nn]|[Ll][Oo][Gg][Ii][Cc][Aa][Ll]|[Cc][Oo][Mm][Pp][Ll][Ee][Xx]|[Cc][Hh][Aa][Rr][Aa][Cc][Tt][Ee][Rr])/","/(?:[Ss][Tt][Oo][Rr][Ff]|[Ss][Tt][Oo][Rr][Ii])/","/(?:[Tt][Ii][Mm][Ee]|[Dd][Ee][Ll][Tt]|[Ff][Ii][Rr][Ss][Tt][Ss][Tt][Ee][Pp])/","/(?:\\.[Oo][Rr]\\.|\\|\\|)/","/(?:\\.[Aa][Nn][Dd]\\.|&&)/","/(?:\\.[Ee][Qq]\\.|\\.[Nn][Ee]\\.|==|\\/=|!=)/","/(?:\\.[Ll][Tt]\\.|\\.[Ll][Ee]\\.|\\.[Gg][Tt]\\.|\\.[Gg][Ee]\\.|<=|>=|<|>)/","/(?:\\.[Nn][Oo][Tt]\\.|!)/","/\\/\\//","/(?:\\*\\*|\\^)/","/[A-Za-z_][A-Za-z0-9_]*/","/\\$[A-Za-z_][A-Za-z0-9_]*/","/\\$#DIM\\([A-Za-z_][A-Za-z0-9_]*\\)/","/(?:\\d+\\.?\\d*|\\.\\d+)(?:[eEdDqQ][+-]?\\d+)?(?:_(?:[A-Za-z_][A-Za-z0-9_]*|\\d+))?/","/'([^']|'')*'|\"([^\"]|\"\")*\"/","/\\.(?:TRUE|FALSE|true|false)\\./","SourceFile","ProgramUnit","ProcedurePrefix","_IntrinsicTypeSpec","FunctionReturnType","BindCSpec","ProgramDeclaration","SubroutineDeclaration","FunctionDeclaration","ModuleDeclaration","ParentIdentifier","SeparateModuleSubprogram","SubmoduleDeclaration","END_PROGRAM","END_SUBROUTINE","END_FUNCTION","END_MODULE","END_SUBMODULE","END_PROCEDURE","ParameterList","Statement","_StatementBody","UseRename","UseOnlyItem","UseStatement","ImportStatement","AllocateStatement","DeallocateStatement","NullifyStatement","DerivedTypeSpec","ClassTypeSpec","TypeAttribute","TypeBoundBindingAttr","TypeBoundBinding","TypeBoundProcedureStatement","TypeBoundGenericStatement","TypeBoundFinalStatement","TypeBoundMember","TypeDeclaration","ProcedureDeclarationStatement","InterfaceGenericSpec","ModuleProcedureStatement","InterfaceBlock","KindSelectorItem","DeclarationStatement","CoarrayBound","CoarraySpec","AttributeSpec","DeclaratorList","Declarator","SubscriptItem","DimensionList","DimensionStatement","CodimensionStatement","CommonStatement","EquivalenceSet","EquivalenceStatement","DataTargetItem","DataTargetList","DataValue","DataValueList","DataStmtSet","DataStatement","ParameterStatement","ParameterAssignmentList","ParameterAssignment","ImplicitNoneSpec","ImplicitRange","ImplicitGroup","ImplicitStatement","ExternalStatement","IntrinsicStatement","PublicPrivateStatement","SaveStatement","IdentifierList","AssignmentStatement","PointerAssignmentStatement","Target","StateRef","PortRef","ComponentRef","BlockIfStatement","ElseIfClause","ElseClause","ArithmeticIfStatement","InlineIfStatement","InlineAction","SelectCaseStatement","SelectTypeStatement","TypeGuardClause","CaseClause","CaseSelectorList","CaseSelector","DoStatement","DoWhileStatement","DoConcurrentHeader","DoConcurrentStatement","LabeledDoStatement","LabeledContinueEnd","ElsewhereClause","WhereBlockBody","WhereStatement","ForallTriplet","ForallHeader","ForallBlockBody","ForallStatement","BlockStatement","AssociateItem","AssociateStatement","CallStatement","ReturnStatement","StopStatement","PauseStatement","ExitStatement","CycleStatement","NumberList","GotoStatement","ExpressionList","IoControlItem","IoControlList","PrintStatement","WriteStatement","ReadStatement","OpenStatement","CloseStatement","FormatItem","FormatParenGroup","FormatStatement","ContinueStatement","SyncAllStatement","SyncImagesStatement","SyncMemoryStatement","KeywordArgument","ArgumentItem","ArgumentList","Expression","BinaryExpression","UnaryExpression","ArrayConstructor","PrimaryExpression","ArrayOrCallRef","LOGICAL_OR","LOGICAL_AND","EQUALITY_OP","RELATIONAL_OP","LOGICAL_NOT","CONCAT_OP","POWER_OP","_START","_(ProgramUnit | Statement)","_(ProgramUnit | Statement)*","_EmptyStatement","_(ProgramDeclaration | SubroutineDeclarat_21b7ad6c","_(PURE_KEYWORD | ELEMENTAL_KEYWORD | RECU_bfe0c6cf","_(NUMBER | (\"(\" (\"*\" | Expression) \")\"))","_(\"*\" | Expression)","_((\"*\" (NUMBER | (\"(\" (\"*\" | Expression) _899ce572","_(\",\" KindSelectorItem)*","_((\"*\" (NUMBER | (\"(\" (\"*\" | Expression) _eefcf837","_(DerivedTypeSpec | ClassTypeSpec | _Intr_bab44336","_(\",\" IDENTIFIER \"=\" Expression)?","_Statement*","_(SubroutineDeclaration | FunctionDeclaration)","_(SubroutineDeclaration | FunctionDeclaration)*","_(CONTAINS_KEYWORD (SubroutineDeclaration_c3138c03","_(SUBROUTINE_KEYWORD | (ProcedurePrefix P_1acb5e3d","_ProcedurePrefix*","_ParameterList?","_(\"(\" ParameterList? \")\")?","_BindCSpec?","_(FUNCTION_KEYWORD | (FunctionReturnType _2d0a0b83","_FunctionReturnType?","_((RESULT_KEYWORD \"(\" IDENTIFIER \")\") | B_31a8bcf6","_((RESULT_KEYWORD \"(\" IDENTIFIER \")\") | B_08a14e54","_(\":\" IDENTIFIER)?","_(SubroutineDeclaration | FunctionDeclara_587f6d41","_(SubroutineDeclaration | FunctionDeclara_bb993f71","_(CONTAINS_KEYWORD (SubroutineDeclaration_5caae3a4","_IDENTIFIER?","_((END_PROGRAM_KW IDENTIFIER?) | END_KEYWORD)","_((END_SUBROUTINE_KW IDENTIFIER?) | END_KEYWORD)","_((END_FUNCTION_KW IDENTIFIER?) | END_KEYWORD)","_((END_MODULE_KW IDENTIFIER?) | END_KEYWORD)","_((END_SUBMODULE_KW IDENTIFIER?) | END_KEYWORD)","_((END_PROCEDURE_KW IDENTIFIER?) | END_KEYWORD)","_(\",\" IDENTIFIER)*","_(_StatementBody | (NUMBER _StatementBody_fa605665","_(UseStatement | ImportStatement | Declar_5901f794","_(UseRename | IDENTIFIER)","_(INTRINSIC_KEYWORD | NON_INTRINSIC_KEYWORD)","_(\",\" (INTRINSIC_KEYWORD | NON_INTRINSIC__6ed986ce","_\"::\"?","_(\",\" UseOnlyItem)*","_(UseOnlyItem (\",\" UseOnlyItem)*)?","_((\",\" ONLY_KEYWORD \":\" (UseOnlyItem (\",\"_5c7fc892","_(\",\" UseRename)*","_((\",\" ONLY_KEYWORD \":\" (UseOnlyItem (\",\"_4a28e857","_(IMPORT_KEYWORD | (IMPORT_KEYWORD \"::\" I_348bee9d","_(NONE_KEYWORD | (ONLY_KEYWORD \":\" Identi_168156d5","_(\"*\" | IDENTIFIER)","_(PUBLIC_KEYWORD | PRIVATE_KEYWORD | ABST_82735921","_(PUBLIC_KEYWORD | PRIVATE_KEYWORD | DEFE_eb5d59e4","_(\"(\" IDENTIFIER \")\")?","_(\"=>\" IDENTIFIER)?","_(\"(\" IDENTIFIER \")\")?_1","_(\",\" TypeBoundBindingAttr)*","_\"::\"?_1","_(\",\" TypeBoundBinding)*","_(PUBLIC_KEYWORD | PRIVATE_KEYWORD)","_(\",\" (PUBLIC_KEYWORD | PRIVATE_KEYWORD))?","_(IDENTIFIER | InterfaceGenericSpec)","_(TypeBoundProcedureStatement | TypeBound_f6c98570","_(\",\" TypeAttribute)*","_TypeBoundMember*","_(CONTAINS_KEYWORD TypeBoundMember*)?","_(IDENTIFIER | DerivedTypeSpec | ClassTyp_40dc2c2f","_(IDENTIFIER | DerivedTypeSpec | ClassTyp_021255c7","_(\"(\" (IDENTIFIER | DerivedTypeSpec | Cla_38efab40","_(\",\" AttributeSpec)*","_(\"+\" | \"-\" | \"*\" | \"/\" | \"**\" | \"//\" | \"_75b1f791","_((OPERATOR_KEYWORD \"(\" (\"+\" | \"-\" | \"*\" _f5a32ad2","_ABSTRACT_KEYWORD?","_(IDENTIFIER | InterfaceGenericSpec)_1","_(IDENTIFIER | InterfaceGenericSpec)?","_(SubroutineDeclaration | FunctionDeclara_29e38722","_(SubroutineDeclaration | FunctionDeclara_f92d9198","_KIND_PREFIX?","_(DerivedTypeSpec | ClassTypeSpec | _Intr_bab44336_1","_(\"*\" | (\":\" Expression?) | (Expression (_14ec1223","_Expression?","_(\"*\" | Expression)?","_(\":\" (\"*\" | Expression)?)?","_(\",\" CoarrayBound)*","_((INTENT_KEYWORD \"(\" INTENT_SPEC \")\") | _6f044751","_CoarraySpec?","_(\",\" Declarator)*","_(NUMBER | (\"(\" (\"*\" | Expression) \")\"))_1","_(\"*\" (NUMBER | (\"(\" (\"*\" | Expression) \")\")))?","_(\"(\" DimensionList \")\")?","_CoarraySpec?_1","_((\"=\" Expression) | (\"=>\" Expression))","_((\"=\" Expression) | (\"=>\" Expression))?","_(\":\" Expression)?","_(Expression (\":\" Expression)?)?","_((\":\" (Expression (\":\" Expression)?)?) |_6999bf83","_(\":\" Expression? (\":\" Expression)?)?","_(\",\" SubscriptItem)*","_IDENTIFIER?_1","_(\",\" Expression)*","_(\",\" EquivalenceSet)*","_((\"(\" ArgumentList \")\") | Target)","_(\",\" DataTargetItem)*","_(Expression | (NUMBER \"*\" (STRING | BOOLEAN)))","_(STRING | BOOLEAN)","_(\",\" DataValue)*","_(DataStmtSet | (\",\" DataStmtSet))","_(DataStmtSet | (\",\" DataStmtSet))*","_(\",\" ParameterAssignment)*","_(TYPE_KEYWORD | EXTERNAL_KEYWORD)","_(\"-\" IDENTIFIER)?","_(\",\" ImplicitRange)*","_(\",\" ImplicitNoneSpec)*","_(\"(\" ImplicitNoneSpec (\",\" ImplicitNoneS_b5d065b1","_((NONE_KEYWORD (\"(\" ImplicitNoneSpec (\",_0c2ef78d","_(\",\" ImplicitGroup)*","_(\"::\" IdentifierList)?","_((\"::\" IdentifierList) | (\"/\" IDENTIFIER \"/\"))","_((\"::\" IdentifierList) | (\"/\" IDENTIFIER \"/\"))?","_(\",\" IDENTIFIER)*_1","_(StateRef | PortRef | ComponentRef | Arr_59fd2806","_(PORT_IDENTIFIER | DIM_DIRECTIVE)","_(ComponentRef | ArrayOrCallRef | IDENTIFIER)","_ElseIfClause*","_ElseClause?","_(AssignmentStatement | PointerAssignment_3fb96fee","_CaseClause*","_(AssociateItem | Expression)","_TypeGuardClause*","_(_IntrinsicTypeSpec | IDENTIFIER)","_((TYPE_IS_KW \"(\" (_IntrinsicTypeSpec | I_181b2c37","_(DEFAULT_KEYWORD | (\"(\" CaseSelectorList \")\"))","_(\",\" CaseSelector)*","_(\":\" Expression?)?","_((Expression (\":\" Expression?)?) | (\":\" _2daa2c11","_(\",\" Expression)?","_((DO_KEYWORD IDENTIFIER \"=\" Expression \"_b18fd4b5","_((DO_KEYWORD \",\" WHILE_KEYWORD \"(\" Expre_c4a68308","_(_IntrinsicTypeSpec \"::\")?","_(\",\" ForallTriplet)*","_(\",\" Expression)?_1","_\",\"?","_(END_DO | LabeledContinueEnd)","_((DO_KEYWORD NUMBER \",\" IDENTIFIER \"=\" E_fcd36612","_(\"(\" Expression \")\")?","_ElsewhereClause?","_((Statement Statement* ElsewhereClause? _1f48826e","_(WhereBlockBody | AssignmentStatement)","_(\":\" Expression)?_1","_(\",\" Expression)?_2","_((Statement Statement* END_FORALL) | END_FORALL)","_(ForallBlockBody | AssignmentStatement)","_(\",\" AssociateItem)*","_(ComponentRef | IDENTIFIER)","_ArgumentList?","_(\"(\" ArgumentList? \")\")?","_(STOP_KEYWORD | (STOP_KEYWORD (NUMBER | _7c19bf09","_(NUMBER | STRING)","_(PAUSE_KEYWORD | (PAUSE_KEYWORD (NUMBER _fa892643","_(\",\" NUMBER)*","_(NUMBER | (\"(\" NumberList \")\" \",\"? Expression))","_(\"*\" | (IDENTIFIER \"=\" (\"*\" | Expression_536ffc1a","_(\",\" IoControlItem)*","_((WRITE_KEYWORD IoControlList) | (WRITE__059e51da","_((READ_KEYWORD IoControlList) | (READ_KE_7c5b05b1","_(FormatParenGroup | NUMBER | STRING | ID_21cd3e4a","_FormatItem*","_ArgumentList?_1","_(\"(\" ArgumentList? \")\")?_1","_(\"*\" | (\"*\" \",\" ArgumentList) | ArgumentList)","_(KeywordArgument | SubscriptItem)","_(\",\" ArgumentItem)*","_(BinaryExpression | UnaryExpression | Pr_eeab6604","_((Expression LOGICAL_OR Expression) | (E_fc787333","_(\"+\" | \"-\")","_(\"*\" | \"/\")","_(\"+\" | \"-\" | LOGICAL_NOT)","_ArgumentList?_2","_((\"(/\" ArgumentList? \"/)\") | (\"[\" Argume_fc6ce91f","_(StateRef | PortRef | ComponentRef | Arr_dad8c8db","_(ComponentRef | IDENTIFIER)_1","_ArgumentList?_3","PROGRAM_KEYWORD","SUBROUTINE_KEYWORD","FUNCTION_KEYWORD","MODULE_KEYWORD","SUBMODULE_KEYWORD","MODULE_PROCEDURE_KW","CONTAINS_KEYWORD","PURE_KEYWORD","ELEMENTAL_KEYWORD","RECURSIVE_KEYWORD","RESULT_KEYWORD","BIND_KEYWORD","IMPORT_KEYWORD","USE_KEYWORD","ONLY_KEYWORD","NON_INTRINSIC_KEYWORD","ALLOCATE_KEYWORD","DEALLOCATE_KEYWORD","NULLIFY_KEYWORD","END_KEYWORD","END_PROGRAM_KW","END_SUBROUTINE_KW","END_FUNCTION_KW","END_MODULE_KW","END_SUBMODULE_KW","END_PROCEDURE_KW","END_TYPE","END_INTERFACE","END_SELECT","END_WHERE","END_FORALL","END_BLOCK","END_ASSOCIATE","KIND_PREFIX","IF_KEYWORD","THEN_KEYWORD","END_IF","ELSE_IF","ELSE_KEYWORD","SELECT_CASE_KW","SELECT_TYPE_KW","TYPE_IS_KW","CLASS_IS_KW","CLASS_DEFAULT_KW","CASE_KEYWORD","DEFAULT_KEYWORD","DO_KEYWORD","WHILE_KEYWORD","CONCURRENT_KEYWORD","END_DO","WHERE_KEYWORD","ELSEWHERE_KEYWORD","FORALL_KEYWORD","BLOCK_KEYWORD","ASSOCIATE_KEYWORD","INTERFACE_KEYWORD","PROCEDURE_KEYWORD","GENERIC_KEYWORD","PASS_KEYWORD","NOPASS_KEYWORD","DEFERRED_KEYWORD","NON_OVERRIDABLE_KEYWORD","FINAL_KEYWORD","OPERATOR_KEYWORD","ASSIGNMENT_KEYWORD","TYPE_KEYWORD","CLASS_KEYWORD","ABSTRACT_KEYWORD","EXTENDS_KEYWORD","CODIMENSION_KEYWORD","SYNC_ALL_KW","SYNC_IMAGES_KW","SYNC_MEMORY_KW","CALL_KEYWORD","RETURN_KEYWORD","CONTINUE_KEYWORD","STOP_KEYWORD","PAUSE_KEYWORD","EXIT_KEYWORD","CYCLE_KEYWORD","GOTO_KEYWORD","PRINT_KEYWORD","WRITE_KEYWORD","READ_KEYWORD","OPEN_KEYWORD","CLOSE_KEYWORD","FORMAT_KEYWORD","COMMON_KEYWORD","EQUIVALENCE_KEYWORD","DATA_KEYWORD","PARAMETER_KEYWORD","DIMENSION_KEYWORD","IMPLICIT_KEYWORD","NONE_KEYWORD","INTENT_KEYWORD","INTENT_SPEC","SAVE_KEYWORD","ALLOCATABLE_KEYWORD","OPTIONAL_KEYWORD","VALUE_KEYWORD","POINTER_KEYWORD","TARGET_KEYWORD","PROTECTED_KEYWORD","VOLATILE_KEYWORD","CONTIGUOUS_KEYWORD","PUBLIC_KEYWORD","PRIVATE_KEYWORD","EXTERNAL_KEYWORD","INTRINSIC_KEYWORD","TYPE_SPECIFIER","STATE_ARRAY","SPECIAL_CONSTANT","IDENTIFIER","PORT_IDENTIFIER","DIM_DIRECTIVE","NUMBER","STRING","BOOLEAN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","EOF"] !== "undefined"
    ? ["ERROR","/[ \\t\\r\\n]+/","/![^\\n]*/","\";\"","\"*\"","\"(\"","\")\"","\",\"","\"=\"","\":\"","\"=>\"","\"::\"","\"+\"","\"-\"","\"/\"","\"**\"","\"//\"","\"==\"","\"/=\"","\"<\"","\"<=\"","\">\"","\">=\"","\"[\"","\"]\"","\"%\"","\".\"","\"(/\"","\"/)\"","/[Pp][Rr][Oo][Gg][Rr][Aa][Mm]/","/[Ss][Uu][Bb][Rr][Oo][Uu][Tt][Ii][Nn][Ee]/","/[Ff][Uu][Nn][Cc][Tt][Ii][Oo][Nn]/","/[Mm][Oo][Dd][Uu][Ll][Ee]/","/[Ss][Uu][Bb][Mm][Oo][Dd][Uu][Ll][Ee]/","/[Mm][Oo][Dd][Uu][Ll][Ee][ \\t]+[Pp][Rr][Oo][Cc][Ee][Dd][Uu][Rr][Ee]/","/[Cc][Oo][Nn][Tt][Aa][Ii][Nn][Ss]/","/[Pp][Uu][Rr][Ee]/","/[Ee][Ll][Ee][Mm][Ee][Nn][Tt][Aa][Ll]/","/[Rr][Ee][Cc][Uu][Rr][Ss][Ii][Vv][Ee]/","/[Rr][Ee][Ss][Uu][Ll][Tt]/","/[Bb][Ii][Nn][Dd]/","/[Ii][Mm][Pp][Oo][Rr][Tt]/","/[Uu][Ss][Ee]/","/[Oo][Nn][Ll][Yy]/","/[Nn][Oo][Nn]_[Ii][Nn][Tt][Rr][Ii][Nn][Ss][Ii][Cc]/","/[Aa][Ll][Ll][Oo][Cc][Aa][Tt][Ee]/","/[Dd][Ee][Aa][Ll][Ll][Oo][Cc][Aa][Tt][Ee]/","/[Nn][Uu][Ll][Ll][Ii][Ff][Yy]/","/[Ee][Nn][Dd]/","/[Ee][Nn][Dd][ \\t]+[Pp][Rr][Oo][Gg][Rr][Aa][Mm]/","/[Ee][Nn][Dd][ \\t]+[Ss][Uu][Bb][Rr][Oo][Uu][Tt][Ii][Nn][Ee]/","/[Ee][Nn][Dd][ \\t]+[Ff][Uu][Nn][Cc][Tt][Ii][Oo][Nn]/","/[Ee][Nn][Dd][ \\t]+[Mm][Oo][Dd][Uu][Ll][Ee]/","/[Ee][Nn][Dd][ \\t]+[Ss][Uu][Bb][Mm][Oo][Dd][Uu][Ll][Ee]/","/[Ee][Nn][Dd][ \\t]+[Pp][Rr][Oo][Cc][Ee][Dd][Uu][Rr][Ee]/","/[Ee][Nn][Dd][ \\t]*[Tt][Yy][Pp][Ee](?:[ \\t]+[A-Za-z_][A-Za-z0-9_]*)?/","/[Ee][Nn][Dd][ \\t]*[Ii][Nn][Tt][Ee][Rr][Ff][Aa][Cc][Ee](?:[ \\t]+[^\\n!]*)?/","/[Ee][Nn][Dd][ \\t]*[Ss][Ee][Ll][Ee][Cc][Tt]/","/[Ee][Nn][Dd][ \\t]*[Ww][Hh][Ee][Rr][Ee]/","/[Ee][Nn][Dd][ \\t]*[Ff][Oo][Rr][Aa][Ll][Ll]/","/[Ee][Nn][Dd][ \\t]*[Bb][Ll][Oo][Cc][Kk]/","/[Ee][Nn][Dd][ \\t]*[Aa][Ss][Ss][Oo][Cc][Ii][Aa][Tt][Ee]/","/(?:[Kk][Ii][Nn][Dd]|[Ll][Ee][Nn])[ \\t]*=/","/[Ii][Ff]/","/[Tt][Hh][Ee][Nn]/","/[Ee][Nn][Dd][ \\t]*[Ii][Ff]/","/[Ee][Ll][Ss][Ee][ \\t]*[Ii][Ff]/","/[Ee][Ll][Ss][Ee]/","/[Ss][Ee][Ll][Ee][Cc][Tt][ \\t]*[Cc][Aa][Ss][Ee]/","/[Ss][Ee][Ll][Ee][Cc][Tt][ \\t]*[Tt][Yy][Pp][Ee]/","/[Tt][Yy][Pp][Ee][ \\t]+[Ii][Ss]/","/[Cc][Ll][Aa][Ss][Ss][ \\t]+[Ii][Ss]/","/[Cc][Ll][Aa][Ss][Ss][ \\t]+[Dd][Ee][Ff][Aa][Uu][Ll][Tt]/","/[Cc][Aa][Ss][Ee]/","/[Dd][Ee][Ff][Aa][Uu][Ll][Tt]/","/[Dd][Oo]/","/[Ww][Hh][Ii][Ll][Ee]/","/[Cc][Oo][Nn][Cc][Uu][Rr][Rr][Ee][Nn][Tt]/","/[Ee][Nn][Dd][ \\t]*[Dd][Oo]/","/[Ww][Hh][Ee][Rr][Ee]/","/[Ee][Ll][Ss][Ee][ \\t]*[Ww][Hh][Ee][Rr][Ee]/","/[Ff][Oo][Rr][Aa][Ll][Ll]/","/[Bb][Ll][Oo][Cc][Kk]/","/[Aa][Ss][Ss][Oo][Cc][Ii][Aa][Tt][Ee]/","/[Ii][Nn][Tt][Ee][Rr][Ff][Aa][Cc][Ee]/","/[Pp][Rr][Oo][Cc][Ee][Dd][Uu][Rr][Ee]/","/[Gg][Ee][Nn][Ee][Rr][Ii][Cc]/","/[Pp][Aa][Ss][Ss]/","/[Nn][Oo][Pp][Aa][Ss][Ss]/","/[Dd][Ee][Ff][Ee][Rr][Rr][Ee][Dd]/","/[Nn][Oo][Nn]_[Oo][Vv][Ee][Rr][Rr][Ii][Dd][Aa][Bb][Ll][Ee]/","/[Ff][Ii][Nn][Aa][Ll]/","/[Oo][Pp][Ee][Rr][Aa][Tt][Oo][Rr]/","/[Aa][Ss][Ss][Ii][Gg][Nn][Mm][Ee][Nn][Tt]/","/[Tt][Yy][Pp][Ee]/","/[Cc][Ll][Aa][Ss][Ss]/","/[Aa][Bb][Ss][Tt][Rr][Aa][Cc][Tt]/","/[Ee][Xx][Tt][Ee][Nn][Dd][Ss]/","/[Cc][Oo][Dd][Ii][Mm][Ee][Nn][Ss][Ii][Oo][Nn]/","/[Ss][Yy][Nn][Cc][ \\t]+[Aa][Ll][Ll]/","/[Ss][Yy][Nn][Cc][ \\t]+[Ii][Mm][Aa][Gg][Ee][Ss]/","/[Ss][Yy][Nn][Cc][ \\t]+[Mm][Ee][Mm][Oo][Rr][Yy]/","/[Cc][Aa][Ll][Ll]/","/[Rr][Ee][Tt][Uu][Rr][Nn]/","/[Cc][Oo][Nn][Tt][Ii][Nn][Uu][Ee]/","/[Ss][Tt][Oo][Pp]/","/[Pp][Aa][Uu][Ss][Ee]/","/[Ee][Xx][Ii][Tt]/","/[Cc][Yy][Cc][Ll][Ee]/","/(?:[Gg][Oo][ \\t]*[Tt][Oo]|[Gg][Oo][Tt][Oo])/","/[Pp][Rr][Ii][Nn][Tt]/","/[Ww][Rr][Ii][Tt][Ee]/","/[Rr][Ee][Aa][Dd]/","/[Oo][Pp][Ee][Nn]/","/[Cc][Ll][Oo][Ss][Ee]/","/[Ff][Oo][Rr][Mm][Aa][Tt]/","/[Cc][Oo][Mm][Mm][Oo][Nn]/","/[Ee][Qq][Uu][Ii][Vv][Aa][Ll][Ee][Nn][Cc][Ee]/","/[Dd][Aa][Tt][Aa]/","/[Pp][Aa][Rr][Aa][Mm][Ee][Tt][Ee][Rr]/","/[Dd][Ii][Mm][Ee][Nn][Ss][Ii][Oo][Nn]/","/[Ii][Mm][Pp][Ll][Ii][Cc][Ii][Tt]/","/[Nn][Oo][Nn][Ee]/","/[Ii][Nn][Tt][Ee][Nn][Tt]/","/(?:[Ii][Nn][ \\t]*[Oo][Uu][Tt]|[Ii][Nn]|[Oo][Uu][Tt])/","/[Ss][Aa][Vv][Ee]/","/[Aa][Ll][Ll][Oo][Cc][Aa][Tt][Aa][Bb][Ll][Ee]/","/[Oo][Pp][Tt][Ii][Oo][Nn][Aa][Ll]/","/[Vv][Aa][Ll][Uu][Ee]/","/[Pp][Oo][Ii][Nn][Tt][Ee][Rr]/","/[Tt][Aa][Rr][Gg][Ee][Tt]/","/[Pp][Rr][Oo][Tt][Ee][Cc][Tt][Ee][Dd]/","/[Vv][Oo][Ll][Aa][Tt][Ii][Ll][Ee]/","/[Cc][Oo][Nn][Tt][Ii][Gg][Uu][Oo][Uu][Ss]/","/[Pp][Uu][Bb][Ll][Ii][Cc]/","/[Pp][Rr][Ii][Vv][Aa][Tt][Ee]/","/[Ee][Xx][Tt][Ee][Rr][Nn][Aa][Ll]/","/[Ii][Nn][Tt][Rr][Ii][Nn][Ss][Ii][Cc]/","/(?:[Rr][Ee][Aa][Ll]|[Ii][Nn][Tt][Ee][Gg][Ee][Rr]|[Dd][Oo][Uu][Bb][Ll][Ee][ \\t]+[Pp][Rr][Ee][Cc][Ii][Ss][Ii][Oo][Nn]|[Ll][Oo][Gg][Ii][Cc][Aa][Ll]|[Cc][Oo][Mm][Pp][Ll][Ee][Xx]|[Cc][Hh][Aa][Rr][Aa][Cc][Tt][Ee][Rr])/","/(?:[Ss][Tt][Oo][Rr][Ff]|[Ss][Tt][Oo][Rr][Ii])/","/(?:[Tt][Ii][Mm][Ee]|[Dd][Ee][Ll][Tt]|[Ff][Ii][Rr][Ss][Tt][Ss][Tt][Ee][Pp])/","/(?:\\.[Oo][Rr]\\.|\\|\\|)/","/(?:\\.[Aa][Nn][Dd]\\.|&&)/","/(?:\\.[Ee][Qq]\\.|\\.[Nn][Ee]\\.|==|\\/=|!=)/","/(?:\\.[Ll][Tt]\\.|\\.[Ll][Ee]\\.|\\.[Gg][Tt]\\.|\\.[Gg][Ee]\\.|<=|>=|<|>)/","/(?:\\.[Nn][Oo][Tt]\\.|!)/","/\\/\\//","/(?:\\*\\*|\\^)/","/[A-Za-z_][A-Za-z0-9_]*/","/\\$[A-Za-z_][A-Za-z0-9_]*/","/\\$#DIM\\([A-Za-z_][A-Za-z0-9_]*\\)/","/(?:\\d+\\.?\\d*|\\.\\d+)(?:[eEdDqQ][+-]?\\d+)?(?:_(?:[A-Za-z_][A-Za-z0-9_]*|\\d+))?/","/'([^']|'')*'|\"([^\"]|\"\")*\"/","/\\.(?:TRUE|FALSE|true|false)\\./","SourceFile","ProgramUnit","ProcedurePrefix","_IntrinsicTypeSpec","FunctionReturnType","BindCSpec","ProgramDeclaration","SubroutineDeclaration","FunctionDeclaration","ModuleDeclaration","ParentIdentifier","SeparateModuleSubprogram","SubmoduleDeclaration","END_PROGRAM","END_SUBROUTINE","END_FUNCTION","END_MODULE","END_SUBMODULE","END_PROCEDURE","ParameterList","Statement","_StatementBody","UseRename","UseOnlyItem","UseStatement","ImportStatement","AllocateStatement","DeallocateStatement","NullifyStatement","DerivedTypeSpec","ClassTypeSpec","TypeAttribute","TypeBoundBindingAttr","TypeBoundBinding","TypeBoundProcedureStatement","TypeBoundGenericStatement","TypeBoundFinalStatement","TypeBoundMember","TypeDeclaration","ProcedureDeclarationStatement","InterfaceGenericSpec","ModuleProcedureStatement","InterfaceBlock","KindSelectorItem","DeclarationStatement","CoarrayBound","CoarraySpec","AttributeSpec","DeclaratorList","Declarator","SubscriptItem","DimensionList","DimensionStatement","CodimensionStatement","CommonStatement","EquivalenceSet","EquivalenceStatement","DataTargetItem","DataTargetList","DataValue","DataValueList","DataStmtSet","DataStatement","ParameterStatement","ParameterAssignmentList","ParameterAssignment","ImplicitNoneSpec","ImplicitRange","ImplicitGroup","ImplicitStatement","ExternalStatement","IntrinsicStatement","PublicPrivateStatement","SaveStatement","IdentifierList","AssignmentStatement","PointerAssignmentStatement","Target","StateRef","PortRef","ComponentRef","BlockIfStatement","ElseIfClause","ElseClause","ArithmeticIfStatement","InlineIfStatement","InlineAction","SelectCaseStatement","SelectTypeStatement","TypeGuardClause","CaseClause","CaseSelectorList","CaseSelector","DoStatement","DoWhileStatement","DoConcurrentHeader","DoConcurrentStatement","LabeledDoStatement","LabeledContinueEnd","ElsewhereClause","WhereBlockBody","WhereStatement","ForallTriplet","ForallHeader","ForallBlockBody","ForallStatement","BlockStatement","AssociateItem","AssociateStatement","CallStatement","ReturnStatement","StopStatement","PauseStatement","ExitStatement","CycleStatement","NumberList","GotoStatement","ExpressionList","IoControlItem","IoControlList","PrintStatement","WriteStatement","ReadStatement","OpenStatement","CloseStatement","FormatItem","FormatParenGroup","FormatStatement","ContinueStatement","SyncAllStatement","SyncImagesStatement","SyncMemoryStatement","KeywordArgument","ArgumentItem","ArgumentList","Expression","BinaryExpression","UnaryExpression","ArrayConstructor","PrimaryExpression","ArrayOrCallRef","LOGICAL_OR","LOGICAL_AND","EQUALITY_OP","RELATIONAL_OP","LOGICAL_NOT","CONCAT_OP","POWER_OP","_START","_(ProgramUnit | Statement)","_(ProgramUnit | Statement)*","_EmptyStatement","_(ProgramDeclaration | SubroutineDeclarat_21b7ad6c","_(PURE_KEYWORD | ELEMENTAL_KEYWORD | RECU_bfe0c6cf","_(NUMBER | (\"(\" (\"*\" | Expression) \")\"))","_(\"*\" | Expression)","_((\"*\" (NUMBER | (\"(\" (\"*\" | Expression) _899ce572","_(\",\" KindSelectorItem)*","_((\"*\" (NUMBER | (\"(\" (\"*\" | Expression) _eefcf837","_(DerivedTypeSpec | ClassTypeSpec | _Intr_bab44336","_(\",\" IDENTIFIER \"=\" Expression)?","_Statement*","_(SubroutineDeclaration | FunctionDeclaration)","_(SubroutineDeclaration | FunctionDeclaration)*","_(CONTAINS_KEYWORD (SubroutineDeclaration_c3138c03","_(SUBROUTINE_KEYWORD | (ProcedurePrefix P_1acb5e3d","_ProcedurePrefix*","_ParameterList?","_(\"(\" ParameterList? \")\")?","_BindCSpec?","_(FUNCTION_KEYWORD | (FunctionReturnType _2d0a0b83","_FunctionReturnType?","_((RESULT_KEYWORD \"(\" IDENTIFIER \")\") | B_31a8bcf6","_((RESULT_KEYWORD \"(\" IDENTIFIER \")\") | B_08a14e54","_(\":\" IDENTIFIER)?","_(SubroutineDeclaration | FunctionDeclara_587f6d41","_(SubroutineDeclaration | FunctionDeclara_bb993f71","_(CONTAINS_KEYWORD (SubroutineDeclaration_5caae3a4","_IDENTIFIER?","_((END_PROGRAM_KW IDENTIFIER?) | END_KEYWORD)","_((END_SUBROUTINE_KW IDENTIFIER?) | END_KEYWORD)","_((END_FUNCTION_KW IDENTIFIER?) | END_KEYWORD)","_((END_MODULE_KW IDENTIFIER?) | END_KEYWORD)","_((END_SUBMODULE_KW IDENTIFIER?) | END_KEYWORD)","_((END_PROCEDURE_KW IDENTIFIER?) | END_KEYWORD)","_(\",\" IDENTIFIER)*","_(_StatementBody | (NUMBER _StatementBody_fa605665","_(UseStatement | ImportStatement | Declar_5901f794","_(UseRename | IDENTIFIER)","_(INTRINSIC_KEYWORD | NON_INTRINSIC_KEYWORD)","_(\",\" (INTRINSIC_KEYWORD | NON_INTRINSIC__6ed986ce","_\"::\"?","_(\",\" UseOnlyItem)*","_(UseOnlyItem (\",\" UseOnlyItem)*)?","_((\",\" ONLY_KEYWORD \":\" (UseOnlyItem (\",\"_5c7fc892","_(\",\" UseRename)*","_((\",\" ONLY_KEYWORD \":\" (UseOnlyItem (\",\"_4a28e857","_(IMPORT_KEYWORD | (IMPORT_KEYWORD \"::\" I_348bee9d","_(NONE_KEYWORD | (ONLY_KEYWORD \":\" Identi_168156d5","_(\"*\" | IDENTIFIER)","_(PUBLIC_KEYWORD | PRIVATE_KEYWORD | ABST_82735921","_(PUBLIC_KEYWORD | PRIVATE_KEYWORD | DEFE_eb5d59e4","_(\"(\" IDENTIFIER \")\")?","_(\"=>\" IDENTIFIER)?","_(\"(\" IDENTIFIER \")\")?_1","_(\",\" TypeBoundBindingAttr)*","_\"::\"?_1","_(\",\" TypeBoundBinding)*","_(PUBLIC_KEYWORD | PRIVATE_KEYWORD)","_(\",\" (PUBLIC_KEYWORD | PRIVATE_KEYWORD))?","_(IDENTIFIER | InterfaceGenericSpec)","_(TypeBoundProcedureStatement | TypeBound_f6c98570","_(\",\" TypeAttribute)*","_TypeBoundMember*","_(CONTAINS_KEYWORD TypeBoundMember*)?","_(IDENTIFIER | DerivedTypeSpec | ClassTyp_40dc2c2f","_(IDENTIFIER | DerivedTypeSpec | ClassTyp_021255c7","_(\"(\" (IDENTIFIER | DerivedTypeSpec | Cla_38efab40","_(\",\" AttributeSpec)*","_(\"+\" | \"-\" | \"*\" | \"/\" | \"**\" | \"//\" | \"_75b1f791","_((OPERATOR_KEYWORD \"(\" (\"+\" | \"-\" | \"*\" _f5a32ad2","_ABSTRACT_KEYWORD?","_(IDENTIFIER | InterfaceGenericSpec)_1","_(IDENTIFIER | InterfaceGenericSpec)?","_(SubroutineDeclaration | FunctionDeclara_29e38722","_(SubroutineDeclaration | FunctionDeclara_f92d9198","_KIND_PREFIX?","_(DerivedTypeSpec | ClassTypeSpec | _Intr_bab44336_1","_(\"*\" | (\":\" Expression?) | (Expression (_14ec1223","_Expression?","_(\"*\" | Expression)?","_(\":\" (\"*\" | Expression)?)?","_(\",\" CoarrayBound)*","_((INTENT_KEYWORD \"(\" INTENT_SPEC \")\") | _6f044751","_CoarraySpec?","_(\",\" Declarator)*","_(NUMBER | (\"(\" (\"*\" | Expression) \")\"))_1","_(\"*\" (NUMBER | (\"(\" (\"*\" | Expression) \")\")))?","_(\"(\" DimensionList \")\")?","_CoarraySpec?_1","_((\"=\" Expression) | (\"=>\" Expression))","_((\"=\" Expression) | (\"=>\" Expression))?","_(\":\" Expression)?","_(Expression (\":\" Expression)?)?","_((\":\" (Expression (\":\" Expression)?)?) |_6999bf83","_(\":\" Expression? (\":\" Expression)?)?","_(\",\" SubscriptItem)*","_IDENTIFIER?_1","_(\",\" Expression)*","_(\",\" EquivalenceSet)*","_((\"(\" ArgumentList \")\") | Target)","_(\",\" DataTargetItem)*","_(Expression | (NUMBER \"*\" (STRING | BOOLEAN)))","_(STRING | BOOLEAN)","_(\",\" DataValue)*","_(DataStmtSet | (\",\" DataStmtSet))","_(DataStmtSet | (\",\" DataStmtSet))*","_(\",\" ParameterAssignment)*","_(TYPE_KEYWORD | EXTERNAL_KEYWORD)","_(\"-\" IDENTIFIER)?","_(\",\" ImplicitRange)*","_(\",\" ImplicitNoneSpec)*","_(\"(\" ImplicitNoneSpec (\",\" ImplicitNoneS_b5d065b1","_((NONE_KEYWORD (\"(\" ImplicitNoneSpec (\",_0c2ef78d","_(\",\" ImplicitGroup)*","_(\"::\" IdentifierList)?","_((\"::\" IdentifierList) | (\"/\" IDENTIFIER \"/\"))","_((\"::\" IdentifierList) | (\"/\" IDENTIFIER \"/\"))?","_(\",\" IDENTIFIER)*_1","_(StateRef | PortRef | ComponentRef | Arr_59fd2806","_(PORT_IDENTIFIER | DIM_DIRECTIVE)","_(ComponentRef | ArrayOrCallRef | IDENTIFIER)","_ElseIfClause*","_ElseClause?","_(AssignmentStatement | PointerAssignment_3fb96fee","_CaseClause*","_(AssociateItem | Expression)","_TypeGuardClause*","_(_IntrinsicTypeSpec | IDENTIFIER)","_((TYPE_IS_KW \"(\" (_IntrinsicTypeSpec | I_181b2c37","_(DEFAULT_KEYWORD | (\"(\" CaseSelectorList \")\"))","_(\",\" CaseSelector)*","_(\":\" Expression?)?","_((Expression (\":\" Expression?)?) | (\":\" _2daa2c11","_(\",\" Expression)?","_((DO_KEYWORD IDENTIFIER \"=\" Expression \"_b18fd4b5","_((DO_KEYWORD \",\" WHILE_KEYWORD \"(\" Expre_c4a68308","_(_IntrinsicTypeSpec \"::\")?","_(\",\" ForallTriplet)*","_(\",\" Expression)?_1","_\",\"?","_(END_DO | LabeledContinueEnd)","_((DO_KEYWORD NUMBER \",\" IDENTIFIER \"=\" E_fcd36612","_(\"(\" Expression \")\")?","_ElsewhereClause?","_((Statement Statement* ElsewhereClause? _1f48826e","_(WhereBlockBody | AssignmentStatement)","_(\":\" Expression)?_1","_(\",\" Expression)?_2","_((Statement Statement* END_FORALL) | END_FORALL)","_(ForallBlockBody | AssignmentStatement)","_(\",\" AssociateItem)*","_(ComponentRef | IDENTIFIER)","_ArgumentList?","_(\"(\" ArgumentList? \")\")?","_(STOP_KEYWORD | (STOP_KEYWORD (NUMBER | _7c19bf09","_(NUMBER | STRING)","_(PAUSE_KEYWORD | (PAUSE_KEYWORD (NUMBER _fa892643","_(\",\" NUMBER)*","_(NUMBER | (\"(\" NumberList \")\" \",\"? Expression))","_(\"*\" | (IDENTIFIER \"=\" (\"*\" | Expression_536ffc1a","_(\",\" IoControlItem)*","_((WRITE_KEYWORD IoControlList) | (WRITE__059e51da","_((READ_KEYWORD IoControlList) | (READ_KE_7c5b05b1","_(FormatParenGroup | NUMBER | STRING | ID_21cd3e4a","_FormatItem*","_ArgumentList?_1","_(\"(\" ArgumentList? \")\")?_1","_(\"*\" | (\"*\" \",\" ArgumentList) | ArgumentList)","_(KeywordArgument | SubscriptItem)","_(\",\" ArgumentItem)*","_(BinaryExpression | UnaryExpression | Pr_eeab6604","_((Expression LOGICAL_OR Expression) | (E_fc787333","_(\"+\" | \"-\")","_(\"*\" | \"/\")","_(\"+\" | \"-\" | LOGICAL_NOT)","_ArgumentList?_2","_((\"(/\" ArgumentList? \"/)\") | (\"[\" Argume_fc6ce91f","_(StateRef | PortRef | ComponentRef | Arr_dad8c8db","_(ComponentRef | IDENTIFIER)_1","_ArgumentList?_3","PROGRAM_KEYWORD","SUBROUTINE_KEYWORD","FUNCTION_KEYWORD","MODULE_KEYWORD","SUBMODULE_KEYWORD","MODULE_PROCEDURE_KW","CONTAINS_KEYWORD","PURE_KEYWORD","ELEMENTAL_KEYWORD","RECURSIVE_KEYWORD","RESULT_KEYWORD","BIND_KEYWORD","IMPORT_KEYWORD","USE_KEYWORD","ONLY_KEYWORD","NON_INTRINSIC_KEYWORD","ALLOCATE_KEYWORD","DEALLOCATE_KEYWORD","NULLIFY_KEYWORD","END_KEYWORD","END_PROGRAM_KW","END_SUBROUTINE_KW","END_FUNCTION_KW","END_MODULE_KW","END_SUBMODULE_KW","END_PROCEDURE_KW","END_TYPE","END_INTERFACE","END_SELECT","END_WHERE","END_FORALL","END_BLOCK","END_ASSOCIATE","KIND_PREFIX","IF_KEYWORD","THEN_KEYWORD","END_IF","ELSE_IF","ELSE_KEYWORD","SELECT_CASE_KW","SELECT_TYPE_KW","TYPE_IS_KW","CLASS_IS_KW","CLASS_DEFAULT_KW","CASE_KEYWORD","DEFAULT_KEYWORD","DO_KEYWORD","WHILE_KEYWORD","CONCURRENT_KEYWORD","END_DO","WHERE_KEYWORD","ELSEWHERE_KEYWORD","FORALL_KEYWORD","BLOCK_KEYWORD","ASSOCIATE_KEYWORD","INTERFACE_KEYWORD","PROCEDURE_KEYWORD","GENERIC_KEYWORD","PASS_KEYWORD","NOPASS_KEYWORD","DEFERRED_KEYWORD","NON_OVERRIDABLE_KEYWORD","FINAL_KEYWORD","OPERATOR_KEYWORD","ASSIGNMENT_KEYWORD","TYPE_KEYWORD","CLASS_KEYWORD","ABSTRACT_KEYWORD","EXTENDS_KEYWORD","CODIMENSION_KEYWORD","SYNC_ALL_KW","SYNC_IMAGES_KW","SYNC_MEMORY_KW","CALL_KEYWORD","RETURN_KEYWORD","CONTINUE_KEYWORD","STOP_KEYWORD","PAUSE_KEYWORD","EXIT_KEYWORD","CYCLE_KEYWORD","GOTO_KEYWORD","PRINT_KEYWORD","WRITE_KEYWORD","READ_KEYWORD","OPEN_KEYWORD","CLOSE_KEYWORD","FORMAT_KEYWORD","COMMON_KEYWORD","EQUIVALENCE_KEYWORD","DATA_KEYWORD","PARAMETER_KEYWORD","DIMENSION_KEYWORD","IMPLICIT_KEYWORD","NONE_KEYWORD","INTENT_KEYWORD","INTENT_SPEC","SAVE_KEYWORD","ALLOCATABLE_KEYWORD","OPTIONAL_KEYWORD","VALUE_KEYWORD","POINTER_KEYWORD","TARGET_KEYWORD","PROTECTED_KEYWORD","VOLATILE_KEYWORD","CONTIGUOUS_KEYWORD","PUBLIC_KEYWORD","PRIVATE_KEYWORD","EXTERNAL_KEYWORD","INTRINSIC_KEYWORD","TYPE_SPECIFIER","STATE_ARRAY","SPECIAL_CONSTANT","IDENTIFIER","PORT_IDENTIFIER","DIM_DIRECTIVE","NUMBER","STRING","BOOLEAN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","UNKNOWN","EOF"]
    : [];
export const LINT_MESSAGES =
  typeof {} !== "undefined"
    ? {}
    : {};
export const LINT_SEVERITIES =
  typeof {} !== "undefined"
    ? {}
    : {};
export const LINT_CODES =
  typeof {} !== "undefined" ? {} : {};
export const EXTRAS_PATTERN = "\\s";
export const FIELD_NAMES =
  typeof {"len":1,"kind":2,"bindName":3,"name":4,"parameters":5,"bind":6,"returnType":7,"resultVar":8,"ancestor":9,"parent":10,"endName":11,"local":12,"original":13,"module":14,"items":15,"typeName":16,"binding":17,"target":18,"interfaceName":19,"genericSpec":20,"declarators":21,"type":22,"intent":23,"dimensions":24,"codimensions":25,"init":26,"variables":27,"assignments":28,"value":29,"pointer":30,"array":31,"index":32,"dim":33,"object":34,"member":35,"condition":36,"negLabel":37,"zeroLabel":38,"posLabel":39,"action":40,"selector":41,"guardType":42,"variable":43,"start":44,"end":45,"step":46,"mask":47,"header":48,"label":49,"var":50,"stride":51,"alias":52,"subroutine":53,"arguments":54,"labels":55,"expr":56,"key":57,"stats":58,"images":59,"left":60,"right":61,"operand":62,"callee":63} !== "undefined" ? {"len":1,"kind":2,"bindName":3,"name":4,"parameters":5,"bind":6,"returnType":7,"resultVar":8,"ancestor":9,"parent":10,"endName":11,"local":12,"original":13,"module":14,"items":15,"typeName":16,"binding":17,"target":18,"interfaceName":19,"genericSpec":20,"declarators":21,"type":22,"intent":23,"dimensions":24,"codimensions":25,"init":26,"variables":27,"assignments":28,"value":29,"pointer":30,"array":31,"index":32,"dim":33,"object":34,"member":35,"condition":36,"negLabel":37,"zeroLabel":38,"posLabel":39,"action":40,"selector":41,"guardType":42,"variable":43,"start":44,"end":45,"step":46,"mask":47,"header":48,"label":49,"var":50,"stride":51,"alias":52,"subroutine":53,"arguments":54,"labels":55,"expr":56,"key":57,"stats":58,"images":59,"left":60,"right":61,"operand":62,"callee":63} : {};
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
  SourceFile: 154,
  ProgramUnit: 155,
  ProcedurePrefix: 156,
  IntrinsicTypeSpec: 157,
  _IntrinsicTypeSpec: 157,
  FunctionReturnType: 158,
  BindCSpec: 159,
  ProgramDeclaration: 160,
  SubroutineDeclaration: 161,
  FunctionDeclaration: 162,
  ModuleDeclaration: 163,
  ParentIdentifier: 164,
  SeparateModuleSubprogram: 165,
  SubmoduleDeclaration: 166,
  ENDPROGRAM: 167,
  END_PROGRAM: 167,
  ENDSUBROUTINE: 168,
  END_SUBROUTINE: 168,
  ENDFUNCTION: 169,
  END_FUNCTION: 169,
  ENDMODULE: 170,
  END_MODULE: 170,
  ENDSUBMODULE: 171,
  END_SUBMODULE: 171,
  ENDPROCEDURE: 172,
  END_PROCEDURE: 172,
  ParameterList: 173,
  Statement: 174,
  StatementBody: 175,
  _StatementBody: 175,
  UseRename: 176,
  UseOnlyItem: 177,
  UseStatement: 178,
  ImportStatement: 179,
  AllocateStatement: 180,
  DeallocateStatement: 181,
  NullifyStatement: 182,
  DerivedTypeSpec: 183,
  ClassTypeSpec: 184,
  TypeAttribute: 185,
  TypeBoundBindingAttr: 186,
  TypeBoundBinding: 187,
  TypeBoundProcedureStatement: 188,
  TypeBoundGenericStatement: 189,
  TypeBoundFinalStatement: 190,
  TypeBoundMember: 191,
  TypeDeclaration: 192,
  ProcedureDeclarationStatement: 193,
  InterfaceGenericSpec: 194,
  ModuleProcedureStatement: 195,
  InterfaceBlock: 196,
  KindSelectorItem: 197,
  DeclarationStatement: 198,
  CoarrayBound: 199,
  CoarraySpec: 200,
  AttributeSpec: 201,
  DeclaratorList: 202,
  Declarator: 203,
  SubscriptItem: 204,
  DimensionList: 205,
  DimensionStatement: 206,
  CodimensionStatement: 207,
  CommonStatement: 208,
  EquivalenceSet: 209,
  EquivalenceStatement: 210,
  DataTargetItem: 211,
  DataTargetList: 212,
  DataValue: 213,
  DataValueList: 214,
  DataStmtSet: 215,
  DataStatement: 216,
  ParameterStatement: 217,
  ParameterAssignmentList: 218,
  ParameterAssignment: 219,
  ImplicitNoneSpec: 220,
  ImplicitRange: 221,
  ImplicitGroup: 222,
  ImplicitStatement: 223,
  ExternalStatement: 224,
  IntrinsicStatement: 225,
  PublicPrivateStatement: 226,
  SaveStatement: 227,
  IdentifierList: 228,
  AssignmentStatement: 229,
  PointerAssignmentStatement: 230,
  Target: 231,
  StateRef: 232,
  PortRef: 233,
  ComponentRef: 234,
  BlockIfStatement: 235,
  ElseIfClause: 236,
  ElseClause: 237,
  ArithmeticIfStatement: 238,
  InlineIfStatement: 239,
  InlineAction: 240,
  SelectCaseStatement: 241,
  SelectTypeStatement: 242,
  TypeGuardClause: 243,
  CaseClause: 244,
  CaseSelectorList: 245,
  CaseSelector: 246,
  DoStatement: 247,
  DoWhileStatement: 248,
  DoConcurrentHeader: 249,
  DoConcurrentStatement: 250,
  LabeledDoStatement: 251,
  LabeledContinueEnd: 252,
  ElsewhereClause: 253,
  WhereBlockBody: 254,
  WhereStatement: 255,
  ForallTriplet: 256,
  ForallHeader: 257,
  ForallBlockBody: 258,
  ForallStatement: 259,
  BlockStatement: 260,
  AssociateItem: 261,
  AssociateStatement: 262,
  CallStatement: 263,
  ReturnStatement: 264,
  StopStatement: 265,
  PauseStatement: 266,
  ExitStatement: 267,
  CycleStatement: 268,
  NumberList: 269,
  GotoStatement: 270,
  ExpressionList: 271,
  IoControlItem: 272,
  IoControlList: 273,
  PrintStatement: 274,
  WriteStatement: 275,
  ReadStatement: 276,
  OpenStatement: 277,
  CloseStatement: 278,
  FormatItem: 279,
  FormatParenGroup: 280,
  FormatStatement: 281,
  ContinueStatement: 282,
  SyncAllStatement: 283,
  SyncImagesStatement: 284,
  SyncMemoryStatement: 285,
  KeywordArgument: 286,
  ArgumentItem: 287,
  ArgumentList: 288,
  Expression: 289,
  BinaryExpression: 290,
  UnaryExpression: 291,
  ArrayConstructor: 292,
  PrimaryExpression: 293,
  ArrayOrCallRef: 294,
  LOGICALOR: 295,
  LOGICAL_OR: 295,
  LOGICALAND: 296,
  LOGICAL_AND: 296,
  EQUALITYOP: 297,
  EQUALITY_OP: 297,
  RELATIONALOP: 298,
  RELATIONAL_OP: 298,
  LOGICALNOT: 299,
  LOGICAL_NOT: 299,
  CONCATOP: 300,
  CONCAT_OP: 300,
  POWEROP: 301,
  POWER_OP: 301,
  START: 302,
  _START: 302,
  EmptyStatement: 305,
  _EmptyStatement: 305,
  PROGRAMKEYWORD: 485,
  PROGRAM_KEYWORD: 485,
  SUBROUTINEKEYWORD: 486,
  SUBROUTINE_KEYWORD: 486,
  FUNCTIONKEYWORD: 487,
  FUNCTION_KEYWORD: 487,
  MODULEKEYWORD: 488,
  MODULE_KEYWORD: 488,
  SUBMODULEKEYWORD: 489,
  SUBMODULE_KEYWORD: 489,
  MODULEPROCEDUREKW: 490,
  MODULE_PROCEDURE_KW: 490,
  CONTAINSKEYWORD: 491,
  CONTAINS_KEYWORD: 491,
  PUREKEYWORD: 492,
  PURE_KEYWORD: 492,
  ELEMENTALKEYWORD: 493,
  ELEMENTAL_KEYWORD: 493,
  RECURSIVEKEYWORD: 494,
  RECURSIVE_KEYWORD: 494,
  RESULTKEYWORD: 495,
  RESULT_KEYWORD: 495,
  BINDKEYWORD: 496,
  BIND_KEYWORD: 496,
  IMPORTKEYWORD: 497,
  IMPORT_KEYWORD: 497,
  USEKEYWORD: 498,
  USE_KEYWORD: 498,
  ONLYKEYWORD: 499,
  ONLY_KEYWORD: 499,
  NONINTRINSICKEYWORD: 500,
  NON_INTRINSIC_KEYWORD: 500,
  ALLOCATEKEYWORD: 501,
  ALLOCATE_KEYWORD: 501,
  DEALLOCATEKEYWORD: 502,
  DEALLOCATE_KEYWORD: 502,
  NULLIFYKEYWORD: 503,
  NULLIFY_KEYWORD: 503,
  ENDKEYWORD: 504,
  END_KEYWORD: 504,
  ENDPROGRAMKW: 505,
  END_PROGRAM_KW: 505,
  ENDSUBROUTINEKW: 506,
  END_SUBROUTINE_KW: 506,
  ENDFUNCTIONKW: 507,
  END_FUNCTION_KW: 507,
  ENDMODULEKW: 508,
  END_MODULE_KW: 508,
  ENDSUBMODULEKW: 509,
  END_SUBMODULE_KW: 509,
  ENDPROCEDUREKW: 510,
  END_PROCEDURE_KW: 510,
  ENDTYPE: 511,
  END_TYPE: 511,
  ENDINTERFACE: 512,
  END_INTERFACE: 512,
  ENDSELECT: 513,
  END_SELECT: 513,
  ENDWHERE: 514,
  END_WHERE: 514,
  ENDFORALL: 515,
  END_FORALL: 515,
  ENDBLOCK: 516,
  END_BLOCK: 516,
  ENDASSOCIATE: 517,
  END_ASSOCIATE: 517,
  KINDPREFIX: 518,
  KIND_PREFIX: 518,
  IFKEYWORD: 519,
  IF_KEYWORD: 519,
  THENKEYWORD: 520,
  THEN_KEYWORD: 520,
  ENDIF: 521,
  END_IF: 521,
  ELSEIF: 522,
  ELSE_IF: 522,
  ELSEKEYWORD: 523,
  ELSE_KEYWORD: 523,
  SELECTCASEKW: 524,
  SELECT_CASE_KW: 524,
  SELECTTYPEKW: 525,
  SELECT_TYPE_KW: 525,
  TYPEISKW: 526,
  TYPE_IS_KW: 526,
  CLASSISKW: 527,
  CLASS_IS_KW: 527,
  CLASSDEFAULTKW: 528,
  CLASS_DEFAULT_KW: 528,
  CASEKEYWORD: 529,
  CASE_KEYWORD: 529,
  DEFAULTKEYWORD: 530,
  DEFAULT_KEYWORD: 530,
  DOKEYWORD: 531,
  DO_KEYWORD: 531,
  WHILEKEYWORD: 532,
  WHILE_KEYWORD: 532,
  CONCURRENTKEYWORD: 533,
  CONCURRENT_KEYWORD: 533,
  ENDDO: 534,
  END_DO: 534,
  WHEREKEYWORD: 535,
  WHERE_KEYWORD: 535,
  ELSEWHEREKEYWORD: 536,
  ELSEWHERE_KEYWORD: 536,
  FORALLKEYWORD: 537,
  FORALL_KEYWORD: 537,
  BLOCKKEYWORD: 538,
  BLOCK_KEYWORD: 538,
  ASSOCIATEKEYWORD: 539,
  ASSOCIATE_KEYWORD: 539,
  INTERFACEKEYWORD: 540,
  INTERFACE_KEYWORD: 540,
  PROCEDUREKEYWORD: 541,
  PROCEDURE_KEYWORD: 541,
  GENERICKEYWORD: 542,
  GENERIC_KEYWORD: 542,
  PASSKEYWORD: 543,
  PASS_KEYWORD: 543,
  NOPASSKEYWORD: 544,
  NOPASS_KEYWORD: 544,
  DEFERREDKEYWORD: 545,
  DEFERRED_KEYWORD: 545,
  NONOVERRIDABLEKEYWORD: 546,
  NON_OVERRIDABLE_KEYWORD: 546,
  FINALKEYWORD: 547,
  FINAL_KEYWORD: 547,
  OPERATORKEYWORD: 548,
  OPERATOR_KEYWORD: 548,
  ASSIGNMENTKEYWORD: 549,
  ASSIGNMENT_KEYWORD: 549,
  TYPEKEYWORD: 550,
  TYPE_KEYWORD: 550,
  CLASSKEYWORD: 551,
  CLASS_KEYWORD: 551,
  ABSTRACTKEYWORD: 552,
  ABSTRACT_KEYWORD: 552,
  EXTENDSKEYWORD: 553,
  EXTENDS_KEYWORD: 553,
  CODIMENSIONKEYWORD: 554,
  CODIMENSION_KEYWORD: 554,
  SYNCALLKW: 555,
  SYNC_ALL_KW: 555,
  SYNCIMAGESKW: 556,
  SYNC_IMAGES_KW: 556,
  SYNCMEMORYKW: 557,
  SYNC_MEMORY_KW: 557,
  CALLKEYWORD: 558,
  CALL_KEYWORD: 558,
  RETURNKEYWORD: 559,
  RETURN_KEYWORD: 559,
  CONTINUEKEYWORD: 560,
  CONTINUE_KEYWORD: 560,
  STOPKEYWORD: 561,
  STOP_KEYWORD: 561,
  PAUSEKEYWORD: 562,
  PAUSE_KEYWORD: 562,
  EXITKEYWORD: 563,
  EXIT_KEYWORD: 563,
  CYCLEKEYWORD: 564,
  CYCLE_KEYWORD: 564,
  GOTOKEYWORD: 565,
  GOTO_KEYWORD: 565,
  PRINTKEYWORD: 566,
  PRINT_KEYWORD: 566,
  WRITEKEYWORD: 567,
  WRITE_KEYWORD: 567,
  READKEYWORD: 568,
  READ_KEYWORD: 568,
  OPENKEYWORD: 569,
  OPEN_KEYWORD: 569,
  CLOSEKEYWORD: 570,
  CLOSE_KEYWORD: 570,
  FORMATKEYWORD: 571,
  FORMAT_KEYWORD: 571,
  COMMONKEYWORD: 572,
  COMMON_KEYWORD: 572,
  EQUIVALENCEKEYWORD: 573,
  EQUIVALENCE_KEYWORD: 573,
  DATAKEYWORD: 574,
  DATA_KEYWORD: 574,
  PARAMETERKEYWORD: 575,
  PARAMETER_KEYWORD: 575,
  DIMENSIONKEYWORD: 576,
  DIMENSION_KEYWORD: 576,
  IMPLICITKEYWORD: 577,
  IMPLICIT_KEYWORD: 577,
  NONEKEYWORD: 578,
  NONE_KEYWORD: 578,
  INTENTKEYWORD: 579,
  INTENT_KEYWORD: 579,
  INTENTSPEC: 580,
  INTENT_SPEC: 580,
  SAVEKEYWORD: 581,
  SAVE_KEYWORD: 581,
  ALLOCATABLEKEYWORD: 582,
  ALLOCATABLE_KEYWORD: 582,
  OPTIONALKEYWORD: 583,
  OPTIONAL_KEYWORD: 583,
  VALUEKEYWORD: 584,
  VALUE_KEYWORD: 584,
  POINTERKEYWORD: 585,
  POINTER_KEYWORD: 585,
  TARGETKEYWORD: 586,
  TARGET_KEYWORD: 586,
  PROTECTEDKEYWORD: 587,
  PROTECTED_KEYWORD: 587,
  VOLATILEKEYWORD: 588,
  VOLATILE_KEYWORD: 588,
  CONTIGUOUSKEYWORD: 589,
  CONTIGUOUS_KEYWORD: 589,
  PUBLICKEYWORD: 590,
  PUBLIC_KEYWORD: 590,
  PRIVATEKEYWORD: 591,
  PRIVATE_KEYWORD: 591,
  EXTERNALKEYWORD: 592,
  EXTERNAL_KEYWORD: 592,
  INTRINSICKEYWORD: 593,
  INTRINSIC_KEYWORD: 593,
  TYPESPECIFIER: 594,
  TYPE_SPECIFIER: 594,
  STATEARRAY: 595,
  STATE_ARRAY: 595,
  SPECIALCONSTANT: 596,
  SPECIAL_CONSTANT: 596,
  IDENTIFIER: 597,
  PORTIDENTIFIER: 598,
  PORT_IDENTIFIER: 598,
  DIMDIRECTIVE: 599,
  DIM_DIRECTIVE: 599,
  NUMBER: 600,
  STRING: 601,
  BOOLEAN: 602,
  EOF: 1023,
};

export const FieldId = {
  Len: 1,
  len: 1,
  Kind: 2,
  kind: 2,
  BindName: 3,
  bindName: 3,
  Name: 4,
  name: 4,
  Parameters: 5,
  parameters: 5,
  Bind: 6,
  bind: 6,
  ReturnType: 7,
  returnType: 7,
  ResultVar: 8,
  resultVar: 8,
  Ancestor: 9,
  ancestor: 9,
  Parent: 10,
  parent: 10,
  EndName: 11,
  endName: 11,
  Local: 12,
  local: 12,
  Original: 13,
  original: 13,
  Module: 14,
  module: 14,
  Items: 15,
  items: 15,
  TypeName: 16,
  typeName: 16,
  Binding: 17,
  binding: 17,
  Target: 18,
  target: 18,
  InterfaceName: 19,
  interfaceName: 19,
  GenericSpec: 20,
  genericSpec: 20,
  Declarators: 21,
  declarators: 21,
  Type: 22,
  type: 22,
  Intent: 23,
  intent: 23,
  Dimensions: 24,
  dimensions: 24,
  Codimensions: 25,
  codimensions: 25,
  Init: 26,
  init: 26,
  Variables: 27,
  variables: 27,
  Assignments: 28,
  assignments: 28,
  Value: 29,
  value: 29,
  Pointer: 30,
  pointer: 30,
  Array: 31,
  array: 31,
  Index: 32,
  index: 32,
  Dim: 33,
  dim: 33,
  ObjectNode: 34,
  object: 34,
  Member: 35,
  member: 35,
  Condition: 36,
  condition: 36,
  NegLabel: 37,
  negLabel: 37,
  ZeroLabel: 38,
  zeroLabel: 38,
  PosLabel: 39,
  posLabel: 39,
  Action: 40,
  action: 40,
  Selector: 41,
  selector: 41,
  GuardType: 42,
  guardType: 42,
  Variable: 43,
  variable: 43,
  Start: 44,
  start: 44,
  End: 45,
  end: 45,
  Step: 46,
  step: 46,
  Mask: 47,
  mask: 47,
  Header: 48,
  header: 48,
  Label: 49,
  label: 49,
  Var: 50,
  var: 50,
  Stride: 51,
  stride: 51,
  Alias: 52,
  alias: 52,
  Subroutine: 53,
  subroutine: 53,
  Arguments: 54,
  arguments: 54,
  Labels: 55,
  labels: 55,
  Expr: 56,
  expr: 56,
  Key: 57,
  key: 57,
  Stats: 58,
  stats: 58,
  Images: 59,
  images: 59,
  Left: 60,
  left: 60,
  Right: 61,
  right: 61,
  Operand: 62,
  operand: 62,
  Callee: 63,
  callee: 63,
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
export function isSourceFile(node) {
  return node != null && node.typeId === 154;
}
export function isProgramUnit(node) {
  return node != null && node.typeId === 155;
}
export function isProcedurePrefix(node) {
  return node != null && node.typeId === 156;
}
export function isFunctionReturnType(node) {
  return node != null && node.typeId === 158;
}
export function isBindCSpec(node) {
  return node != null && node.typeId === 159;
}
export function isProgramDeclaration(node) {
  return node != null && node.typeId === 160;
}
export function isSubroutineDeclaration(node) {
  return node != null && node.typeId === 161;
}
export function isFunctionDeclaration(node) {
  return node != null && node.typeId === 162;
}
export function isModuleDeclaration(node) {
  return node != null && node.typeId === 163;
}
export function isParentIdentifier(node) {
  return node != null && node.typeId === 164;
}
export function isSeparateModuleSubprogram(node) {
  return node != null && node.typeId === 165;
}
export function isSubmoduleDeclaration(node) {
  return node != null && node.typeId === 166;
}
export function isENDPROGRAM(node) {
  return node != null && node.typeId === 167;
}
export function isENDSUBROUTINE(node) {
  return node != null && node.typeId === 168;
}
export function isENDFUNCTION(node) {
  return node != null && node.typeId === 169;
}
export function isENDMODULE(node) {
  return node != null && node.typeId === 170;
}
export function isENDSUBMODULE(node) {
  return node != null && node.typeId === 171;
}
export function isENDPROCEDURE(node) {
  return node != null && node.typeId === 172;
}
export function isParameterList(node) {
  return node != null && node.typeId === 173;
}
export function isStatement(node) {
  return node != null && node.typeId === 174;
}
export function isUseRename(node) {
  return node != null && node.typeId === 176;
}
export function isUseOnlyItem(node) {
  return node != null && node.typeId === 177;
}
export function isUseStatement(node) {
  return node != null && node.typeId === 178;
}
export function isImportStatement(node) {
  return node != null && node.typeId === 179;
}
export function isAllocateStatement(node) {
  return node != null && node.typeId === 180;
}
export function isDeallocateStatement(node) {
  return node != null && node.typeId === 181;
}
export function isNullifyStatement(node) {
  return node != null && node.typeId === 182;
}
export function isDerivedTypeSpec(node) {
  return node != null && node.typeId === 183;
}
export function isClassTypeSpec(node) {
  return node != null && node.typeId === 184;
}
export function isTypeAttribute(node) {
  return node != null && node.typeId === 185;
}
export function isTypeBoundBindingAttr(node) {
  return node != null && node.typeId === 186;
}
export function isTypeBoundBinding(node) {
  return node != null && node.typeId === 187;
}
export function isTypeBoundProcedureStatement(node) {
  return node != null && node.typeId === 188;
}
export function isTypeBoundGenericStatement(node) {
  return node != null && node.typeId === 189;
}
export function isTypeBoundFinalStatement(node) {
  return node != null && node.typeId === 190;
}
export function isTypeBoundMember(node) {
  return node != null && node.typeId === 191;
}
export function isTypeDeclaration(node) {
  return node != null && node.typeId === 192;
}
export function isProcedureDeclarationStatement(node) {
  return node != null && node.typeId === 193;
}
export function isInterfaceGenericSpec(node) {
  return node != null && node.typeId === 194;
}
export function isModuleProcedureStatement(node) {
  return node != null && node.typeId === 195;
}
export function isInterfaceBlock(node) {
  return node != null && node.typeId === 196;
}
export function isKindSelectorItem(node) {
  return node != null && node.typeId === 197;
}
export function isDeclarationStatement(node) {
  return node != null && node.typeId === 198;
}
export function isCoarrayBound(node) {
  return node != null && node.typeId === 199;
}
export function isCoarraySpec(node) {
  return node != null && node.typeId === 200;
}
export function isAttributeSpec(node) {
  return node != null && node.typeId === 201;
}
export function isDeclaratorList(node) {
  return node != null && node.typeId === 202;
}
export function isDeclarator(node) {
  return node != null && node.typeId === 203;
}
export function isSubscriptItem(node) {
  return node != null && node.typeId === 204;
}
export function isDimensionList(node) {
  return node != null && node.typeId === 205;
}
export function isDimensionStatement(node) {
  return node != null && node.typeId === 206;
}
export function isCodimensionStatement(node) {
  return node != null && node.typeId === 207;
}
export function isCommonStatement(node) {
  return node != null && node.typeId === 208;
}
export function isEquivalenceSet(node) {
  return node != null && node.typeId === 209;
}
export function isEquivalenceStatement(node) {
  return node != null && node.typeId === 210;
}
export function isDataTargetItem(node) {
  return node != null && node.typeId === 211;
}
export function isDataTargetList(node) {
  return node != null && node.typeId === 212;
}
export function isDataValue(node) {
  return node != null && node.typeId === 213;
}
export function isDataValueList(node) {
  return node != null && node.typeId === 214;
}
export function isDataStmtSet(node) {
  return node != null && node.typeId === 215;
}
export function isDataStatement(node) {
  return node != null && node.typeId === 216;
}
export function isParameterStatement(node) {
  return node != null && node.typeId === 217;
}
export function isParameterAssignmentList(node) {
  return node != null && node.typeId === 218;
}
export function isParameterAssignment(node) {
  return node != null && node.typeId === 219;
}
export function isImplicitNoneSpec(node) {
  return node != null && node.typeId === 220;
}
export function isImplicitRange(node) {
  return node != null && node.typeId === 221;
}
export function isImplicitGroup(node) {
  return node != null && node.typeId === 222;
}
export function isImplicitStatement(node) {
  return node != null && node.typeId === 223;
}
export function isExternalStatement(node) {
  return node != null && node.typeId === 224;
}
export function isIntrinsicStatement(node) {
  return node != null && node.typeId === 225;
}
export function isPublicPrivateStatement(node) {
  return node != null && node.typeId === 226;
}
export function isSaveStatement(node) {
  return node != null && node.typeId === 227;
}
export function isIdentifierList(node) {
  return node != null && node.typeId === 228;
}
export function isAssignmentStatement(node) {
  return node != null && node.typeId === 229;
}
export function isPointerAssignmentStatement(node) {
  return node != null && node.typeId === 230;
}
export function isTarget(node) {
  return node != null && node.typeId === 231;
}
export function isStateRef(node) {
  return node != null && node.typeId === 232;
}
export function isPortRef(node) {
  return node != null && node.typeId === 233;
}
export function isComponentRef(node) {
  return node != null && node.typeId === 234;
}
export function isBlockIfStatement(node) {
  return node != null && node.typeId === 235;
}
export function isElseIfClause(node) {
  return node != null && node.typeId === 236;
}
export function isElseClause(node) {
  return node != null && node.typeId === 237;
}
export function isArithmeticIfStatement(node) {
  return node != null && node.typeId === 238;
}
export function isInlineIfStatement(node) {
  return node != null && node.typeId === 239;
}
export function isInlineAction(node) {
  return node != null && node.typeId === 240;
}
export function isSelectCaseStatement(node) {
  return node != null && node.typeId === 241;
}
export function isSelectTypeStatement(node) {
  return node != null && node.typeId === 242;
}
export function isTypeGuardClause(node) {
  return node != null && node.typeId === 243;
}
export function isCaseClause(node) {
  return node != null && node.typeId === 244;
}
export function isCaseSelectorList(node) {
  return node != null && node.typeId === 245;
}
export function isCaseSelector(node) {
  return node != null && node.typeId === 246;
}
export function isDoStatement(node) {
  return node != null && node.typeId === 247;
}
export function isDoWhileStatement(node) {
  return node != null && node.typeId === 248;
}
export function isDoConcurrentHeader(node) {
  return node != null && node.typeId === 249;
}
export function isDoConcurrentStatement(node) {
  return node != null && node.typeId === 250;
}
export function isLabeledDoStatement(node) {
  return node != null && node.typeId === 251;
}
export function isLabeledContinueEnd(node) {
  return node != null && node.typeId === 252;
}
export function isElsewhereClause(node) {
  return node != null && node.typeId === 253;
}
export function isWhereBlockBody(node) {
  return node != null && node.typeId === 254;
}
export function isWhereStatement(node) {
  return node != null && node.typeId === 255;
}
export function isForallTriplet(node) {
  return node != null && node.typeId === 256;
}
export function isForallHeader(node) {
  return node != null && node.typeId === 257;
}
export function isForallBlockBody(node) {
  return node != null && node.typeId === 258;
}
export function isForallStatement(node) {
  return node != null && node.typeId === 259;
}
export function isBlockStatement(node) {
  return node != null && node.typeId === 260;
}
export function isAssociateItem(node) {
  return node != null && node.typeId === 261;
}
export function isAssociateStatement(node) {
  return node != null && node.typeId === 262;
}
export function isCallStatement(node) {
  return node != null && node.typeId === 263;
}
export function isReturnStatement(node) {
  return node != null && node.typeId === 264;
}
export function isStopStatement(node) {
  return node != null && node.typeId === 265;
}
export function isPauseStatement(node) {
  return node != null && node.typeId === 266;
}
export function isExitStatement(node) {
  return node != null && node.typeId === 267;
}
export function isCycleStatement(node) {
  return node != null && node.typeId === 268;
}
export function isNumberList(node) {
  return node != null && node.typeId === 269;
}
export function isGotoStatement(node) {
  return node != null && node.typeId === 270;
}
export function isExpressionList(node) {
  return node != null && node.typeId === 271;
}
export function isIoControlItem(node) {
  return node != null && node.typeId === 272;
}
export function isIoControlList(node) {
  return node != null && node.typeId === 273;
}
export function isPrintStatement(node) {
  return node != null && node.typeId === 274;
}
export function isWriteStatement(node) {
  return node != null && node.typeId === 275;
}
export function isReadStatement(node) {
  return node != null && node.typeId === 276;
}
export function isOpenStatement(node) {
  return node != null && node.typeId === 277;
}
export function isCloseStatement(node) {
  return node != null && node.typeId === 278;
}
export function isFormatItem(node) {
  return node != null && node.typeId === 279;
}
export function isFormatParenGroup(node) {
  return node != null && node.typeId === 280;
}
export function isFormatStatement(node) {
  return node != null && node.typeId === 281;
}
export function isContinueStatement(node) {
  return node != null && node.typeId === 282;
}
export function isSyncAllStatement(node) {
  return node != null && node.typeId === 283;
}
export function isSyncImagesStatement(node) {
  return node != null && node.typeId === 284;
}
export function isSyncMemoryStatement(node) {
  return node != null && node.typeId === 285;
}
export function isKeywordArgument(node) {
  return node != null && node.typeId === 286;
}
export function isArgumentItem(node) {
  return node != null && node.typeId === 287;
}
export function isArgumentList(node) {
  return node != null && node.typeId === 288;
}
export function isExpression(node) {
  return node != null && node.typeId === 289;
}
export function isBinaryExpression(node) {
  return node != null && node.typeId === 290;
}
export function isUnaryExpression(node) {
  return node != null && node.typeId === 291;
}
export function isArrayConstructor(node) {
  return node != null && node.typeId === 292;
}
export function isPrimaryExpression(node) {
  return node != null && node.typeId === 293;
}
export function isArrayOrCallRef(node) {
  return node != null && node.typeId === 294;
}
export function isLOGICALOR(node) {
  return node != null && node.typeId === 295;
}
export function isLOGICALAND(node) {
  return node != null && node.typeId === 296;
}
export function isEQUALITYOP(node) {
  return node != null && node.typeId === 297;
}
export function isRELATIONALOP(node) {
  return node != null && node.typeId === 298;
}
export function isLOGICALNOT(node) {
  return node != null && node.typeId === 299;
}
export function isCONCATOP(node) {
  return node != null && node.typeId === 300;
}
export function isPOWEROP(node) {
  return node != null && node.typeId === 301;
}
export function isPROGRAMKEYWORD(node) {
  return node != null && node.typeId === 485;
}
export function isSUBROUTINEKEYWORD(node) {
  return node != null && node.typeId === 486;
}
export function isFUNCTIONKEYWORD(node) {
  return node != null && node.typeId === 487;
}
export function isMODULEKEYWORD(node) {
  return node != null && node.typeId === 488;
}
export function isSUBMODULEKEYWORD(node) {
  return node != null && node.typeId === 489;
}
export function isMODULEPROCEDUREKW(node) {
  return node != null && node.typeId === 490;
}
export function isCONTAINSKEYWORD(node) {
  return node != null && node.typeId === 491;
}
export function isPUREKEYWORD(node) {
  return node != null && node.typeId === 492;
}
export function isELEMENTALKEYWORD(node) {
  return node != null && node.typeId === 493;
}
export function isRECURSIVEKEYWORD(node) {
  return node != null && node.typeId === 494;
}
export function isRESULTKEYWORD(node) {
  return node != null && node.typeId === 495;
}
export function isBINDKEYWORD(node) {
  return node != null && node.typeId === 496;
}
export function isIMPORTKEYWORD(node) {
  return node != null && node.typeId === 497;
}
export function isUSEKEYWORD(node) {
  return node != null && node.typeId === 498;
}
export function isONLYKEYWORD(node) {
  return node != null && node.typeId === 499;
}
export function isNONINTRINSICKEYWORD(node) {
  return node != null && node.typeId === 500;
}
export function isALLOCATEKEYWORD(node) {
  return node != null && node.typeId === 501;
}
export function isDEALLOCATEKEYWORD(node) {
  return node != null && node.typeId === 502;
}
export function isNULLIFYKEYWORD(node) {
  return node != null && node.typeId === 503;
}
export function isENDKEYWORD(node) {
  return node != null && node.typeId === 504;
}
export function isENDPROGRAMKW(node) {
  return node != null && node.typeId === 505;
}
export function isENDSUBROUTINEKW(node) {
  return node != null && node.typeId === 506;
}
export function isENDFUNCTIONKW(node) {
  return node != null && node.typeId === 507;
}
export function isENDMODULEKW(node) {
  return node != null && node.typeId === 508;
}
export function isENDSUBMODULEKW(node) {
  return node != null && node.typeId === 509;
}
export function isENDPROCEDUREKW(node) {
  return node != null && node.typeId === 510;
}
export function isENDTYPE(node) {
  return node != null && node.typeId === 511;
}
export function isENDINTERFACE(node) {
  return node != null && node.typeId === 512;
}
export function isENDSELECT(node) {
  return node != null && node.typeId === 513;
}
export function isENDWHERE(node) {
  return node != null && node.typeId === 514;
}
export function isENDFORALL(node) {
  return node != null && node.typeId === 515;
}
export function isENDBLOCK(node) {
  return node != null && node.typeId === 516;
}
export function isENDASSOCIATE(node) {
  return node != null && node.typeId === 517;
}
export function isKINDPREFIX(node) {
  return node != null && node.typeId === 518;
}
export function isIFKEYWORD(node) {
  return node != null && node.typeId === 519;
}
export function isTHENKEYWORD(node) {
  return node != null && node.typeId === 520;
}
export function isENDIF(node) {
  return node != null && node.typeId === 521;
}
export function isELSEIF(node) {
  return node != null && node.typeId === 522;
}
export function isELSEKEYWORD(node) {
  return node != null && node.typeId === 523;
}
export function isSELECTCASEKW(node) {
  return node != null && node.typeId === 524;
}
export function isSELECTTYPEKW(node) {
  return node != null && node.typeId === 525;
}
export function isTYPEISKW(node) {
  return node != null && node.typeId === 526;
}
export function isCLASSISKW(node) {
  return node != null && node.typeId === 527;
}
export function isCLASSDEFAULTKW(node) {
  return node != null && node.typeId === 528;
}
export function isCASEKEYWORD(node) {
  return node != null && node.typeId === 529;
}
export function isDEFAULTKEYWORD(node) {
  return node != null && node.typeId === 530;
}
export function isDOKEYWORD(node) {
  return node != null && node.typeId === 531;
}
export function isWHILEKEYWORD(node) {
  return node != null && node.typeId === 532;
}
export function isCONCURRENTKEYWORD(node) {
  return node != null && node.typeId === 533;
}
export function isENDDO(node) {
  return node != null && node.typeId === 534;
}
export function isWHEREKEYWORD(node) {
  return node != null && node.typeId === 535;
}
export function isELSEWHEREKEYWORD(node) {
  return node != null && node.typeId === 536;
}
export function isFORALLKEYWORD(node) {
  return node != null && node.typeId === 537;
}
export function isBLOCKKEYWORD(node) {
  return node != null && node.typeId === 538;
}
export function isASSOCIATEKEYWORD(node) {
  return node != null && node.typeId === 539;
}
export function isINTERFACEKEYWORD(node) {
  return node != null && node.typeId === 540;
}
export function isPROCEDUREKEYWORD(node) {
  return node != null && node.typeId === 541;
}
export function isGENERICKEYWORD(node) {
  return node != null && node.typeId === 542;
}
export function isPASSKEYWORD(node) {
  return node != null && node.typeId === 543;
}
export function isNOPASSKEYWORD(node) {
  return node != null && node.typeId === 544;
}
export function isDEFERREDKEYWORD(node) {
  return node != null && node.typeId === 545;
}
export function isNONOVERRIDABLEKEYWORD(node) {
  return node != null && node.typeId === 546;
}
export function isFINALKEYWORD(node) {
  return node != null && node.typeId === 547;
}
export function isOPERATORKEYWORD(node) {
  return node != null && node.typeId === 548;
}
export function isASSIGNMENTKEYWORD(node) {
  return node != null && node.typeId === 549;
}
export function isTYPEKEYWORD(node) {
  return node != null && node.typeId === 550;
}
export function isCLASSKEYWORD(node) {
  return node != null && node.typeId === 551;
}
export function isABSTRACTKEYWORD(node) {
  return node != null && node.typeId === 552;
}
export function isEXTENDSKEYWORD(node) {
  return node != null && node.typeId === 553;
}
export function isCODIMENSIONKEYWORD(node) {
  return node != null && node.typeId === 554;
}
export function isSYNCALLKW(node) {
  return node != null && node.typeId === 555;
}
export function isSYNCIMAGESKW(node) {
  return node != null && node.typeId === 556;
}
export function isSYNCMEMORYKW(node) {
  return node != null && node.typeId === 557;
}
export function isCALLKEYWORD(node) {
  return node != null && node.typeId === 558;
}
export function isRETURNKEYWORD(node) {
  return node != null && node.typeId === 559;
}
export function isCONTINUEKEYWORD(node) {
  return node != null && node.typeId === 560;
}
export function isSTOPKEYWORD(node) {
  return node != null && node.typeId === 561;
}
export function isPAUSEKEYWORD(node) {
  return node != null && node.typeId === 562;
}
export function isEXITKEYWORD(node) {
  return node != null && node.typeId === 563;
}
export function isCYCLEKEYWORD(node) {
  return node != null && node.typeId === 564;
}
export function isGOTOKEYWORD(node) {
  return node != null && node.typeId === 565;
}
export function isPRINTKEYWORD(node) {
  return node != null && node.typeId === 566;
}
export function isWRITEKEYWORD(node) {
  return node != null && node.typeId === 567;
}
export function isREADKEYWORD(node) {
  return node != null && node.typeId === 568;
}
export function isOPENKEYWORD(node) {
  return node != null && node.typeId === 569;
}
export function isCLOSEKEYWORD(node) {
  return node != null && node.typeId === 570;
}
export function isFORMATKEYWORD(node) {
  return node != null && node.typeId === 571;
}
export function isCOMMONKEYWORD(node) {
  return node != null && node.typeId === 572;
}
export function isEQUIVALENCEKEYWORD(node) {
  return node != null && node.typeId === 573;
}
export function isDATAKEYWORD(node) {
  return node != null && node.typeId === 574;
}
export function isPARAMETERKEYWORD(node) {
  return node != null && node.typeId === 575;
}
export function isDIMENSIONKEYWORD(node) {
  return node != null && node.typeId === 576;
}
export function isIMPLICITKEYWORD(node) {
  return node != null && node.typeId === 577;
}
export function isNONEKEYWORD(node) {
  return node != null && node.typeId === 578;
}
export function isINTENTKEYWORD(node) {
  return node != null && node.typeId === 579;
}
export function isINTENTSPEC(node) {
  return node != null && node.typeId === 580;
}
export function isSAVEKEYWORD(node) {
  return node != null && node.typeId === 581;
}
export function isALLOCATABLEKEYWORD(node) {
  return node != null && node.typeId === 582;
}
export function isOPTIONALKEYWORD(node) {
  return node != null && node.typeId === 583;
}
export function isVALUEKEYWORD(node) {
  return node != null && node.typeId === 584;
}
export function isPOINTERKEYWORD(node) {
  return node != null && node.typeId === 585;
}
export function isTARGETKEYWORD(node) {
  return node != null && node.typeId === 586;
}
export function isPROTECTEDKEYWORD(node) {
  return node != null && node.typeId === 587;
}
export function isVOLATILEKEYWORD(node) {
  return node != null && node.typeId === 588;
}
export function isCONTIGUOUSKEYWORD(node) {
  return node != null && node.typeId === 589;
}
export function isPUBLICKEYWORD(node) {
  return node != null && node.typeId === 590;
}
export function isPRIVATEKEYWORD(node) {
  return node != null && node.typeId === 591;
}
export function isEXTERNALKEYWORD(node) {
  return node != null && node.typeId === 592;
}
export function isINTRINSICKEYWORD(node) {
  return node != null && node.typeId === 593;
}
export function isTYPESPECIFIER(node) {
  return node != null && node.typeId === 594;
}
export function isSTATEARRAY(node) {
  return node != null && node.typeId === 595;
}
export function isSPECIALCONSTANT(node) {
  return node != null && node.typeId === 596;
}
export function isIDENTIFIER(node) {
  return node != null && node.typeId === 597;
}
export function isPORTIDENTIFIER(node) {
  return node != null && node.typeId === 598;
}
export function isDIMDIRECTIVE(node) {
  return node != null && node.typeId === 599;
}
export function isNUMBER(node) {
  return node != null && node.typeId === 600;
}
export function isSTRING(node) {
  return node != null && node.typeId === 601;
}
export function isBOOLEAN(node) {
  return node != null && node.typeId === 602;
}
export const Cst = {
  kind: cstKind,
  normalize: normalizeToken,
  SourceFile: {
    typeId: 154,
    type: "SourceFile",
    is(node) { return node != null && node.typeId === 154; },
  },
  ProgramUnit: {
    typeId: 155,
    type: "ProgramUnit",
    is(node) { return node != null && node.typeId === 155; },
  },
  ProcedurePrefix: {
    typeId: 156,
    type: "ProcedurePrefix",
    is(node) { return node != null && node.typeId === 156; },
  },
  FunctionReturnType: {
    typeId: 158,
    type: "FunctionReturnType",
    is(node) { return node != null && node.typeId === 158; },
    kind(node) {
      return node ? node.childForFieldId(2) : null;
    },
    kindList(node) {
      return node ? node.childrenForFieldId(2) : [];
    },
    len(node) {
      return node ? node.childForFieldId(1) : null;
    },
    lenList(node) {
      return node ? node.childrenForFieldId(1) : [];
    },
  },
  BindCSpec: {
    typeId: 159,
    type: "BindCSpec",
    is(node) { return node != null && node.typeId === 159; },
    bindName(node) {
      return node ? node.childForFieldId(3) : null;
    },
    bindNameList(node) {
      return node ? node.childrenForFieldId(3) : [];
    },
  },
  ProgramDeclaration: {
    typeId: 160,
    type: "ProgramDeclaration",
    is(node) { return node != null && node.typeId === 160; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
  },
  SubroutineDeclaration: {
    typeId: 161,
    type: "SubroutineDeclaration",
    is(node) { return node != null && node.typeId === 161; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    parameters(node) {
      return node ? node.childForFieldId(5) : null;
    },
    parametersList(node) {
      return node ? node.childrenForFieldId(5) : [];
    },
    bind(node) {
      return node ? node.childForFieldId(6) : null;
    },
    bindList(node) {
      return node ? node.childrenForFieldId(6) : [];
    },
  },
  FunctionDeclaration: {
    typeId: 162,
    type: "FunctionDeclaration",
    is(node) { return node != null && node.typeId === 162; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    returnType(node) {
      return node ? node.childForFieldId(7) : null;
    },
    returnTypeList(node) {
      return node ? node.childrenForFieldId(7) : [];
    },
    parameters(node) {
      return node ? node.childForFieldId(5) : null;
    },
    parametersList(node) {
      return node ? node.childrenForFieldId(5) : [];
    },
    resultVar(node) {
      return node ? node.childForFieldId(8) : null;
    },
    resultVarList(node) {
      return node ? node.childrenForFieldId(8) : [];
    },
    bind(node) {
      return node ? node.childForFieldId(6) : null;
    },
    bindList(node) {
      return node ? node.childrenForFieldId(6) : [];
    },
  },
  ModuleDeclaration: {
    typeId: 163,
    type: "ModuleDeclaration",
    is(node) { return node != null && node.typeId === 163; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
  },
  ParentIdentifier: {
    typeId: 164,
    type: "ParentIdentifier",
    is(node) { return node != null && node.typeId === 164; },
    ancestor(node) {
      return node ? node.childForFieldId(9) : null;
    },
    ancestorList(node) {
      return node ? node.childrenForFieldId(9) : [];
    },
    parent(node) {
      return node ? node.childForFieldId(10) : null;
    },
    parentList(node) {
      return node ? node.childrenForFieldId(10) : [];
    },
  },
  SeparateModuleSubprogram: {
    typeId: 165,
    type: "SeparateModuleSubprogram",
    is(node) { return node != null && node.typeId === 165; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
  },
  SubmoduleDeclaration: {
    typeId: 166,
    type: "SubmoduleDeclaration",
    is(node) { return node != null && node.typeId === 166; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
  },
  ENDPROGRAM: {
    typeId: 167,
    type: "END_PROGRAM",
    is(node) { return node != null && node.typeId === 167; },
    endName(node) {
      return node ? node.childForFieldId(11) : null;
    },
    endNameList(node) {
      return node ? node.childrenForFieldId(11) : [];
    },
  },
  ENDSUBROUTINE: {
    typeId: 168,
    type: "END_SUBROUTINE",
    is(node) { return node != null && node.typeId === 168; },
    endName(node) {
      return node ? node.childForFieldId(11) : null;
    },
    endNameList(node) {
      return node ? node.childrenForFieldId(11) : [];
    },
  },
  ENDFUNCTION: {
    typeId: 169,
    type: "END_FUNCTION",
    is(node) { return node != null && node.typeId === 169; },
    endName(node) {
      return node ? node.childForFieldId(11) : null;
    },
    endNameList(node) {
      return node ? node.childrenForFieldId(11) : [];
    },
  },
  ENDMODULE: {
    typeId: 170,
    type: "END_MODULE",
    is(node) { return node != null && node.typeId === 170; },
    endName(node) {
      return node ? node.childForFieldId(11) : null;
    },
    endNameList(node) {
      return node ? node.childrenForFieldId(11) : [];
    },
  },
  ENDSUBMODULE: {
    typeId: 171,
    type: "END_SUBMODULE",
    is(node) { return node != null && node.typeId === 171; },
    endName(node) {
      return node ? node.childForFieldId(11) : null;
    },
    endNameList(node) {
      return node ? node.childrenForFieldId(11) : [];
    },
  },
  ENDPROCEDURE: {
    typeId: 172,
    type: "END_PROCEDURE",
    is(node) { return node != null && node.typeId === 172; },
    endName(node) {
      return node ? node.childForFieldId(11) : null;
    },
    endNameList(node) {
      return node ? node.childrenForFieldId(11) : [];
    },
  },
  ParameterList: {
    typeId: 173,
    type: "ParameterList",
    is(node) { return node != null && node.typeId === 173; },
  },
  Statement: {
    typeId: 174,
    type: "Statement",
    is(node) { return node != null && node.typeId === 174; },
  },
  UseRename: {
    typeId: 176,
    type: "UseRename",
    is(node) { return node != null && node.typeId === 176; },
    local(node) {
      return node ? node.childForFieldId(12) : null;
    },
    localList(node) {
      return node ? node.childrenForFieldId(12) : [];
    },
    original(node) {
      return node ? node.childForFieldId(13) : null;
    },
    originalList(node) {
      return node ? node.childrenForFieldId(13) : [];
    },
  },
  UseOnlyItem: {
    typeId: 177,
    type: "UseOnlyItem",
    is(node) { return node != null && node.typeId === 177; },
  },
  UseStatement: {
    typeId: 178,
    type: "UseStatement",
    is(node) { return node != null && node.typeId === 178; },
    module(node) {
      return node ? node.childForFieldId(14) : null;
    },
    moduleList(node) {
      return node ? node.childrenForFieldId(14) : [];
    },
  },
  ImportStatement: {
    typeId: 179,
    type: "ImportStatement",
    is(node) { return node != null && node.typeId === 179; },
  },
  AllocateStatement: {
    typeId: 180,
    type: "AllocateStatement",
    is(node) { return node != null && node.typeId === 180; },
    items(node) {
      return node ? node.childForFieldId(15) : null;
    },
    itemsList(node) {
      return node ? node.childrenForFieldId(15) : [];
    },
  },
  DeallocateStatement: {
    typeId: 181,
    type: "DeallocateStatement",
    is(node) { return node != null && node.typeId === 181; },
    items(node) {
      return node ? node.childForFieldId(15) : null;
    },
    itemsList(node) {
      return node ? node.childrenForFieldId(15) : [];
    },
  },
  NullifyStatement: {
    typeId: 182,
    type: "NullifyStatement",
    is(node) { return node != null && node.typeId === 182; },
    items(node) {
      return node ? node.childForFieldId(15) : null;
    },
    itemsList(node) {
      return node ? node.childrenForFieldId(15) : [];
    },
  },
  DerivedTypeSpec: {
    typeId: 183,
    type: "DerivedTypeSpec",
    is(node) { return node != null && node.typeId === 183; },
    typeName(node) {
      return node ? node.childForFieldId(16) : null;
    },
    typeNameList(node) {
      return node ? node.childrenForFieldId(16) : [];
    },
  },
  ClassTypeSpec: {
    typeId: 184,
    type: "ClassTypeSpec",
    is(node) { return node != null && node.typeId === 184; },
    typeName(node) {
      return node ? node.childForFieldId(16) : null;
    },
    typeNameList(node) {
      return node ? node.childrenForFieldId(16) : [];
    },
  },
  TypeAttribute: {
    typeId: 185,
    type: "TypeAttribute",
    is(node) { return node != null && node.typeId === 185; },
  },
  TypeBoundBindingAttr: {
    typeId: 186,
    type: "TypeBoundBindingAttr",
    is(node) { return node != null && node.typeId === 186; },
  },
  TypeBoundBinding: {
    typeId: 187,
    type: "TypeBoundBinding",
    is(node) { return node != null && node.typeId === 187; },
    binding(node) {
      return node ? node.childForFieldId(17) : null;
    },
    bindingList(node) {
      return node ? node.childrenForFieldId(17) : [];
    },
    target(node) {
      return node ? node.childForFieldId(18) : null;
    },
    targetList(node) {
      return node ? node.childrenForFieldId(18) : [];
    },
  },
  TypeBoundProcedureStatement: {
    typeId: 188,
    type: "TypeBoundProcedureStatement",
    is(node) { return node != null && node.typeId === 188; },
    interfaceName(node) {
      return node ? node.childForFieldId(19) : null;
    },
    interfaceNameList(node) {
      return node ? node.childrenForFieldId(19) : [];
    },
  },
  TypeBoundGenericStatement: {
    typeId: 189,
    type: "TypeBoundGenericStatement",
    is(node) { return node != null && node.typeId === 189; },
    genericSpec(node) {
      return node ? node.childForFieldId(20) : null;
    },
    genericSpecList(node) {
      return node ? node.childrenForFieldId(20) : [];
    },
  },
  TypeBoundFinalStatement: {
    typeId: 190,
    type: "TypeBoundFinalStatement",
    is(node) { return node != null && node.typeId === 190; },
  },
  TypeBoundMember: {
    typeId: 191,
    type: "TypeBoundMember",
    is(node) { return node != null && node.typeId === 191; },
  },
  TypeDeclaration: {
    typeId: 192,
    type: "TypeDeclaration",
    is(node) { return node != null && node.typeId === 192; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
  },
  ProcedureDeclarationStatement: {
    typeId: 193,
    type: "ProcedureDeclarationStatement",
    is(node) { return node != null && node.typeId === 193; },
    declarators(node) {
      return node ? node.childForFieldId(21) : null;
    },
    declaratorsList(node) {
      return node ? node.childrenForFieldId(21) : [];
    },
    interfaceName(node) {
      return node ? node.childForFieldId(19) : null;
    },
    interfaceNameList(node) {
      return node ? node.childrenForFieldId(19) : [];
    },
    kind(node) {
      return node ? node.childForFieldId(2) : null;
    },
    kindList(node) {
      return node ? node.childrenForFieldId(2) : [];
    },
    len(node) {
      return node ? node.childForFieldId(1) : null;
    },
    lenList(node) {
      return node ? node.childrenForFieldId(1) : [];
    },
  },
  InterfaceGenericSpec: {
    typeId: 194,
    type: "InterfaceGenericSpec",
    is(node) { return node != null && node.typeId === 194; },
  },
  ModuleProcedureStatement: {
    typeId: 195,
    type: "ModuleProcedureStatement",
    is(node) { return node != null && node.typeId === 195; },
  },
  InterfaceBlock: {
    typeId: 196,
    type: "InterfaceBlock",
    is(node) { return node != null && node.typeId === 196; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
  },
  KindSelectorItem: {
    typeId: 197,
    type: "KindSelectorItem",
    is(node) { return node != null && node.typeId === 197; },
  },
  DeclarationStatement: {
    typeId: 198,
    type: "DeclarationStatement",
    is(node) { return node != null && node.typeId === 198; },
    typeField(node) {
      return node ? node.childForFieldId(22) : null;
    },
    typeList(node) {
      return node ? node.childrenForFieldId(22) : [];
    },
    declarators(node) {
      return node ? node.childForFieldId(21) : null;
    },
    declaratorsList(node) {
      return node ? node.childrenForFieldId(21) : [];
    },
    kind(node) {
      return node ? node.childForFieldId(2) : null;
    },
    kindList(node) {
      return node ? node.childrenForFieldId(2) : [];
    },
    len(node) {
      return node ? node.childForFieldId(1) : null;
    },
    lenList(node) {
      return node ? node.childrenForFieldId(1) : [];
    },
  },
  CoarrayBound: {
    typeId: 199,
    type: "CoarrayBound",
    is(node) { return node != null && node.typeId === 199; },
  },
  CoarraySpec: {
    typeId: 200,
    type: "CoarraySpec",
    is(node) { return node != null && node.typeId === 200; },
  },
  AttributeSpec: {
    typeId: 201,
    type: "AttributeSpec",
    is(node) { return node != null && node.typeId === 201; },
    intent(node) {
      return node ? node.childForFieldId(23) : null;
    },
    intentList(node) {
      return node ? node.childrenForFieldId(23) : [];
    },
  },
  DeclaratorList: {
    typeId: 202,
    type: "DeclaratorList",
    is(node) { return node != null && node.typeId === 202; },
  },
  Declarator: {
    typeId: 203,
    type: "Declarator",
    is(node) { return node != null && node.typeId === 203; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    dimensions(node) {
      return node ? node.childForFieldId(24) : null;
    },
    dimensionsList(node) {
      return node ? node.childrenForFieldId(24) : [];
    },
    codimensions(node) {
      return node ? node.childForFieldId(25) : null;
    },
    codimensionsList(node) {
      return node ? node.childrenForFieldId(25) : [];
    },
    init(node) {
      return node ? node.childForFieldId(26) : null;
    },
    initList(node) {
      return node ? node.childrenForFieldId(26) : [];
    },
  },
  SubscriptItem: {
    typeId: 204,
    type: "SubscriptItem",
    is(node) { return node != null && node.typeId === 204; },
  },
  DimensionList: {
    typeId: 205,
    type: "DimensionList",
    is(node) { return node != null && node.typeId === 205; },
  },
  DimensionStatement: {
    typeId: 206,
    type: "DimensionStatement",
    is(node) { return node != null && node.typeId === 206; },
  },
  CodimensionStatement: {
    typeId: 207,
    type: "CodimensionStatement",
    is(node) { return node != null && node.typeId === 207; },
  },
  CommonStatement: {
    typeId: 208,
    type: "CommonStatement",
    is(node) { return node != null && node.typeId === 208; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    variables(node) {
      return node ? node.childForFieldId(27) : null;
    },
    variablesList(node) {
      return node ? node.childrenForFieldId(27) : [];
    },
  },
  EquivalenceSet: {
    typeId: 209,
    type: "EquivalenceSet",
    is(node) { return node != null && node.typeId === 209; },
  },
  EquivalenceStatement: {
    typeId: 210,
    type: "EquivalenceStatement",
    is(node) { return node != null && node.typeId === 210; },
  },
  DataTargetItem: {
    typeId: 211,
    type: "DataTargetItem",
    is(node) { return node != null && node.typeId === 211; },
  },
  DataTargetList: {
    typeId: 212,
    type: "DataTargetList",
    is(node) { return node != null && node.typeId === 212; },
  },
  DataValue: {
    typeId: 213,
    type: "DataValue",
    is(node) { return node != null && node.typeId === 213; },
  },
  DataValueList: {
    typeId: 214,
    type: "DataValueList",
    is(node) { return node != null && node.typeId === 214; },
  },
  DataStmtSet: {
    typeId: 215,
    type: "DataStmtSet",
    is(node) { return node != null && node.typeId === 215; },
  },
  DataStatement: {
    typeId: 216,
    type: "DataStatement",
    is(node) { return node != null && node.typeId === 216; },
  },
  ParameterStatement: {
    typeId: 217,
    type: "ParameterStatement",
    is(node) { return node != null && node.typeId === 217; },
    assignments(node) {
      return node ? node.childForFieldId(28) : null;
    },
    assignmentsList(node) {
      return node ? node.childrenForFieldId(28) : [];
    },
  },
  ParameterAssignmentList: {
    typeId: 218,
    type: "ParameterAssignmentList",
    is(node) { return node != null && node.typeId === 218; },
  },
  ParameterAssignment: {
    typeId: 219,
    type: "ParameterAssignment",
    is(node) { return node != null && node.typeId === 219; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    value(node) {
      return node ? node.childForFieldId(29) : null;
    },
    valueList(node) {
      return node ? node.childrenForFieldId(29) : [];
    },
  },
  ImplicitNoneSpec: {
    typeId: 220,
    type: "ImplicitNoneSpec",
    is(node) { return node != null && node.typeId === 220; },
  },
  ImplicitRange: {
    typeId: 221,
    type: "ImplicitRange",
    is(node) { return node != null && node.typeId === 221; },
  },
  ImplicitGroup: {
    typeId: 222,
    type: "ImplicitGroup",
    is(node) { return node != null && node.typeId === 222; },
  },
  ImplicitStatement: {
    typeId: 223,
    type: "ImplicitStatement",
    is(node) { return node != null && node.typeId === 223; },
  },
  ExternalStatement: {
    typeId: 224,
    type: "ExternalStatement",
    is(node) { return node != null && node.typeId === 224; },
  },
  IntrinsicStatement: {
    typeId: 225,
    type: "IntrinsicStatement",
    is(node) { return node != null && node.typeId === 225; },
  },
  PublicPrivateStatement: {
    typeId: 226,
    type: "PublicPrivateStatement",
    is(node) { return node != null && node.typeId === 226; },
  },
  SaveStatement: {
    typeId: 227,
    type: "SaveStatement",
    is(node) { return node != null && node.typeId === 227; },
  },
  IdentifierList: {
    typeId: 228,
    type: "IdentifierList",
    is(node) { return node != null && node.typeId === 228; },
  },
  AssignmentStatement: {
    typeId: 229,
    type: "AssignmentStatement",
    is(node) { return node != null && node.typeId === 229; },
    target(node) {
      return node ? node.childForFieldId(18) : null;
    },
    targetList(node) {
      return node ? node.childrenForFieldId(18) : [];
    },
    value(node) {
      return node ? node.childForFieldId(29) : null;
    },
    valueList(node) {
      return node ? node.childrenForFieldId(29) : [];
    },
  },
  PointerAssignmentStatement: {
    typeId: 230,
    type: "PointerAssignmentStatement",
    is(node) { return node != null && node.typeId === 230; },
    pointer(node) {
      return node ? node.childForFieldId(30) : null;
    },
    pointerList(node) {
      return node ? node.childrenForFieldId(30) : [];
    },
    target(node) {
      return node ? node.childForFieldId(18) : null;
    },
    targetList(node) {
      return node ? node.childrenForFieldId(18) : [];
    },
  },
  Target: {
    typeId: 231,
    type: "Target",
    is(node) { return node != null && node.typeId === 231; },
  },
  StateRef: {
    typeId: 232,
    type: "StateRef",
    is(node) { return node != null && node.typeId === 232; },
    array(node) {
      return node ? node.childForFieldId(31) : null;
    },
    arrayList(node) {
      return node ? node.childrenForFieldId(31) : [];
    },
    index(node) {
      return node ? node.childForFieldId(32) : null;
    },
    indexList(node) {
      return node ? node.childrenForFieldId(32) : [];
    },
  },
  PortRef: {
    typeId: 233,
    type: "PortRef",
    is(node) { return node != null && node.typeId === 233; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    dim(node) {
      return node ? node.childForFieldId(33) : null;
    },
    dimList(node) {
      return node ? node.childrenForFieldId(33) : [];
    },
  },
  ComponentRef: {
    typeId: 234,
    type: "ComponentRef",
    is(node) { return node != null && node.typeId === 234; },
    object(node) {
      return node ? node.childForFieldId(34) : null;
    },
    objectList(node) {
      return node ? node.childrenForFieldId(34) : [];
    },
    member(node) {
      return node ? node.childForFieldId(35) : null;
    },
    memberList(node) {
      return node ? node.childrenForFieldId(35) : [];
    },
  },
  BlockIfStatement: {
    typeId: 235,
    type: "BlockIfStatement",
    is(node) { return node != null && node.typeId === 235; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
  },
  ElseIfClause: {
    typeId: 236,
    type: "ElseIfClause",
    is(node) { return node != null && node.typeId === 236; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
  },
  ElseClause: {
    typeId: 237,
    type: "ElseClause",
    is(node) { return node != null && node.typeId === 237; },
  },
  ArithmeticIfStatement: {
    typeId: 238,
    type: "ArithmeticIfStatement",
    is(node) { return node != null && node.typeId === 238; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
    negLabel(node) {
      return node ? node.childForFieldId(37) : null;
    },
    negLabelList(node) {
      return node ? node.childrenForFieldId(37) : [];
    },
    zeroLabel(node) {
      return node ? node.childForFieldId(38) : null;
    },
    zeroLabelList(node) {
      return node ? node.childrenForFieldId(38) : [];
    },
    posLabel(node) {
      return node ? node.childForFieldId(39) : null;
    },
    posLabelList(node) {
      return node ? node.childrenForFieldId(39) : [];
    },
  },
  InlineIfStatement: {
    typeId: 239,
    type: "InlineIfStatement",
    is(node) { return node != null && node.typeId === 239; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
    action(node) {
      return node ? node.childForFieldId(40) : null;
    },
    actionList(node) {
      return node ? node.childrenForFieldId(40) : [];
    },
  },
  InlineAction: {
    typeId: 240,
    type: "InlineAction",
    is(node) { return node != null && node.typeId === 240; },
  },
  SelectCaseStatement: {
    typeId: 241,
    type: "SelectCaseStatement",
    is(node) { return node != null && node.typeId === 241; },
    selector(node) {
      return node ? node.childForFieldId(41) : null;
    },
    selectorList(node) {
      return node ? node.childrenForFieldId(41) : [];
    },
  },
  SelectTypeStatement: {
    typeId: 242,
    type: "SelectTypeStatement",
    is(node) { return node != null && node.typeId === 242; },
    selector(node) {
      return node ? node.childForFieldId(41) : null;
    },
    selectorList(node) {
      return node ? node.childrenForFieldId(41) : [];
    },
  },
  TypeGuardClause: {
    typeId: 243,
    type: "TypeGuardClause",
    is(node) { return node != null && node.typeId === 243; },
    guardType(node) {
      return node ? node.childForFieldId(42) : null;
    },
    guardTypeList(node) {
      return node ? node.childrenForFieldId(42) : [];
    },
    kind(node) {
      return node ? node.childForFieldId(2) : null;
    },
    kindList(node) {
      return node ? node.childrenForFieldId(2) : [];
    },
    len(node) {
      return node ? node.childForFieldId(1) : null;
    },
    lenList(node) {
      return node ? node.childrenForFieldId(1) : [];
    },
  },
  CaseClause: {
    typeId: 244,
    type: "CaseClause",
    is(node) { return node != null && node.typeId === 244; },
  },
  CaseSelectorList: {
    typeId: 245,
    type: "CaseSelectorList",
    is(node) { return node != null && node.typeId === 245; },
  },
  CaseSelector: {
    typeId: 246,
    type: "CaseSelector",
    is(node) { return node != null && node.typeId === 246; },
  },
  DoStatement: {
    typeId: 247,
    type: "DoStatement",
    is(node) { return node != null && node.typeId === 247; },
    variable(node) {
      return node ? node.childForFieldId(43) : null;
    },
    variableList(node) {
      return node ? node.childrenForFieldId(43) : [];
    },
    start(node) {
      return node ? node.childForFieldId(44) : null;
    },
    startList(node) {
      return node ? node.childrenForFieldId(44) : [];
    },
    end(node) {
      return node ? node.childForFieldId(45) : null;
    },
    endList(node) {
      return node ? node.childrenForFieldId(45) : [];
    },
    step(node) {
      return node ? node.childForFieldId(46) : null;
    },
    stepList(node) {
      return node ? node.childrenForFieldId(46) : [];
    },
  },
  DoWhileStatement: {
    typeId: 248,
    type: "DoWhileStatement",
    is(node) { return node != null && node.typeId === 248; },
    condition(node) {
      return node ? node.childForFieldId(36) : null;
    },
    conditionList(node) {
      return node ? node.childrenForFieldId(36) : [];
    },
  },
  DoConcurrentHeader: {
    typeId: 249,
    type: "DoConcurrentHeader",
    is(node) { return node != null && node.typeId === 249; },
    kind(node) {
      return node ? node.childForFieldId(2) : null;
    },
    kindList(node) {
      return node ? node.childrenForFieldId(2) : [];
    },
    len(node) {
      return node ? node.childForFieldId(1) : null;
    },
    lenList(node) {
      return node ? node.childrenForFieldId(1) : [];
    },
    mask(node) {
      return node ? node.childForFieldId(47) : null;
    },
    maskList(node) {
      return node ? node.childrenForFieldId(47) : [];
    },
  },
  DoConcurrentStatement: {
    typeId: 250,
    type: "DoConcurrentStatement",
    is(node) { return node != null && node.typeId === 250; },
    header(node) {
      return node ? node.childForFieldId(48) : null;
    },
    headerList(node) {
      return node ? node.childrenForFieldId(48) : [];
    },
  },
  LabeledDoStatement: {
    typeId: 251,
    type: "LabeledDoStatement",
    is(node) { return node != null && node.typeId === 251; },
    label(node) {
      return node ? node.childForFieldId(49) : null;
    },
    labelList(node) {
      return node ? node.childrenForFieldId(49) : [];
    },
    variable(node) {
      return node ? node.childForFieldId(43) : null;
    },
    variableList(node) {
      return node ? node.childrenForFieldId(43) : [];
    },
    start(node) {
      return node ? node.childForFieldId(44) : null;
    },
    startList(node) {
      return node ? node.childrenForFieldId(44) : [];
    },
    end(node) {
      return node ? node.childForFieldId(45) : null;
    },
    endList(node) {
      return node ? node.childrenForFieldId(45) : [];
    },
    step(node) {
      return node ? node.childForFieldId(46) : null;
    },
    stepList(node) {
      return node ? node.childrenForFieldId(46) : [];
    },
  },
  LabeledContinueEnd: {
    typeId: 252,
    type: "LabeledContinueEnd",
    is(node) { return node != null && node.typeId === 252; },
    label(node) {
      return node ? node.childForFieldId(49) : null;
    },
    labelList(node) {
      return node ? node.childrenForFieldId(49) : [];
    },
  },
  ElsewhereClause: {
    typeId: 253,
    type: "ElsewhereClause",
    is(node) { return node != null && node.typeId === 253; },
  },
  WhereBlockBody: {
    typeId: 254,
    type: "WhereBlockBody",
    is(node) { return node != null && node.typeId === 254; },
  },
  WhereStatement: {
    typeId: 255,
    type: "WhereStatement",
    is(node) { return node != null && node.typeId === 255; },
    mask(node) {
      return node ? node.childForFieldId(47) : null;
    },
    maskList(node) {
      return node ? node.childrenForFieldId(47) : [];
    },
  },
  ForallTriplet: {
    typeId: 256,
    type: "ForallTriplet",
    is(node) { return node != null && node.typeId === 256; },
    var(node) {
      return node ? node.childForFieldId(50) : null;
    },
    varList(node) {
      return node ? node.childrenForFieldId(50) : [];
    },
    start(node) {
      return node ? node.childForFieldId(44) : null;
    },
    startList(node) {
      return node ? node.childrenForFieldId(44) : [];
    },
    end(node) {
      return node ? node.childForFieldId(45) : null;
    },
    endList(node) {
      return node ? node.childrenForFieldId(45) : [];
    },
    stride(node) {
      return node ? node.childForFieldId(51) : null;
    },
    strideList(node) {
      return node ? node.childrenForFieldId(51) : [];
    },
  },
  ForallHeader: {
    typeId: 257,
    type: "ForallHeader",
    is(node) { return node != null && node.typeId === 257; },
  },
  ForallBlockBody: {
    typeId: 258,
    type: "ForallBlockBody",
    is(node) { return node != null && node.typeId === 258; },
  },
  ForallStatement: {
    typeId: 259,
    type: "ForallStatement",
    is(node) { return node != null && node.typeId === 259; },
  },
  BlockStatement: {
    typeId: 260,
    type: "BlockStatement",
    is(node) { return node != null && node.typeId === 260; },
  },
  AssociateItem: {
    typeId: 261,
    type: "AssociateItem",
    is(node) { return node != null && node.typeId === 261; },
    alias(node) {
      return node ? node.childForFieldId(52) : null;
    },
    aliasList(node) {
      return node ? node.childrenForFieldId(52) : [];
    },
    selector(node) {
      return node ? node.childForFieldId(41) : null;
    },
    selectorList(node) {
      return node ? node.childrenForFieldId(41) : [];
    },
  },
  AssociateStatement: {
    typeId: 262,
    type: "AssociateStatement",
    is(node) { return node != null && node.typeId === 262; },
  },
  CallStatement: {
    typeId: 263,
    type: "CallStatement",
    is(node) { return node != null && node.typeId === 263; },
    subroutine(node) {
      return node ? node.childForFieldId(53) : null;
    },
    subroutineList(node) {
      return node ? node.childrenForFieldId(53) : [];
    },
    arguments(node) {
      return node ? node.childForFieldId(54) : null;
    },
    argumentsList(node) {
      return node ? node.childrenForFieldId(54) : [];
    },
  },
  ReturnStatement: {
    typeId: 264,
    type: "ReturnStatement",
    is(node) { return node != null && node.typeId === 264; },
  },
  StopStatement: {
    typeId: 265,
    type: "StopStatement",
    is(node) { return node != null && node.typeId === 265; },
  },
  PauseStatement: {
    typeId: 266,
    type: "PauseStatement",
    is(node) { return node != null && node.typeId === 266; },
  },
  ExitStatement: {
    typeId: 267,
    type: "ExitStatement",
    is(node) { return node != null && node.typeId === 267; },
  },
  CycleStatement: {
    typeId: 268,
    type: "CycleStatement",
    is(node) { return node != null && node.typeId === 268; },
  },
  NumberList: {
    typeId: 269,
    type: "NumberList",
    is(node) { return node != null && node.typeId === 269; },
  },
  GotoStatement: {
    typeId: 270,
    type: "GotoStatement",
    is(node) { return node != null && node.typeId === 270; },
    label(node) {
      return node ? node.childForFieldId(49) : null;
    },
    labelList(node) {
      return node ? node.childrenForFieldId(49) : [];
    },
    labels(node) {
      return node ? node.childForFieldId(55) : null;
    },
    labelsList(node) {
      return node ? node.childrenForFieldId(55) : [];
    },
    expr(node) {
      return node ? node.childForFieldId(56) : null;
    },
    exprList(node) {
      return node ? node.childrenForFieldId(56) : [];
    },
  },
  ExpressionList: {
    typeId: 271,
    type: "ExpressionList",
    is(node) { return node != null && node.typeId === 271; },
  },
  IoControlItem: {
    typeId: 272,
    type: "IoControlItem",
    is(node) { return node != null && node.typeId === 272; },
    key(node) {
      return node ? node.childForFieldId(57) : null;
    },
    keyList(node) {
      return node ? node.childrenForFieldId(57) : [];
    },
  },
  IoControlList: {
    typeId: 273,
    type: "IoControlList",
    is(node) { return node != null && node.typeId === 273; },
  },
  PrintStatement: {
    typeId: 274,
    type: "PrintStatement",
    is(node) { return node != null && node.typeId === 274; },
  },
  WriteStatement: {
    typeId: 275,
    type: "WriteStatement",
    is(node) { return node != null && node.typeId === 275; },
  },
  ReadStatement: {
    typeId: 276,
    type: "ReadStatement",
    is(node) { return node != null && node.typeId === 276; },
  },
  OpenStatement: {
    typeId: 277,
    type: "OpenStatement",
    is(node) { return node != null && node.typeId === 277; },
    arguments(node) {
      return node ? node.childForFieldId(54) : null;
    },
    argumentsList(node) {
      return node ? node.childrenForFieldId(54) : [];
    },
  },
  CloseStatement: {
    typeId: 278,
    type: "CloseStatement",
    is(node) { return node != null && node.typeId === 278; },
    arguments(node) {
      return node ? node.childForFieldId(54) : null;
    },
    argumentsList(node) {
      return node ? node.childrenForFieldId(54) : [];
    },
  },
  FormatItem: {
    typeId: 279,
    type: "FormatItem",
    is(node) { return node != null && node.typeId === 279; },
  },
  FormatParenGroup: {
    typeId: 280,
    type: "FormatParenGroup",
    is(node) { return node != null && node.typeId === 280; },
  },
  FormatStatement: {
    typeId: 281,
    type: "FormatStatement",
    is(node) { return node != null && node.typeId === 281; },
  },
  ContinueStatement: {
    typeId: 282,
    type: "ContinueStatement",
    is(node) { return node != null && node.typeId === 282; },
  },
  SyncAllStatement: {
    typeId: 283,
    type: "SyncAllStatement",
    is(node) { return node != null && node.typeId === 283; },
    stats(node) {
      return node ? node.childForFieldId(58) : null;
    },
    statsList(node) {
      return node ? node.childrenForFieldId(58) : [];
    },
  },
  SyncImagesStatement: {
    typeId: 284,
    type: "SyncImagesStatement",
    is(node) { return node != null && node.typeId === 284; },
    stats(node) {
      return node ? node.childForFieldId(58) : null;
    },
    statsList(node) {
      return node ? node.childrenForFieldId(58) : [];
    },
    images(node) {
      return node ? node.childForFieldId(59) : null;
    },
    imagesList(node) {
      return node ? node.childrenForFieldId(59) : [];
    },
  },
  SyncMemoryStatement: {
    typeId: 285,
    type: "SyncMemoryStatement",
    is(node) { return node != null && node.typeId === 285; },
    stats(node) {
      return node ? node.childForFieldId(58) : null;
    },
    statsList(node) {
      return node ? node.childrenForFieldId(58) : [];
    },
  },
  KeywordArgument: {
    typeId: 286,
    type: "KeywordArgument",
    is(node) { return node != null && node.typeId === 286; },
    name(node) {
      return node ? node.childForFieldId(4) : null;
    },
    nameList(node) {
      return node ? node.childrenForFieldId(4) : [];
    },
    value(node) {
      return node ? node.childForFieldId(29) : null;
    },
    valueList(node) {
      return node ? node.childrenForFieldId(29) : [];
    },
  },
  ArgumentItem: {
    typeId: 287,
    type: "ArgumentItem",
    is(node) { return node != null && node.typeId === 287; },
  },
  ArgumentList: {
    typeId: 288,
    type: "ArgumentList",
    is(node) { return node != null && node.typeId === 288; },
  },
  Expression: {
    typeId: 289,
    type: "Expression",
    is(node) { return node != null && node.typeId === 289; },
  },
  BinaryExpression: {
    typeId: 290,
    type: "BinaryExpression",
    is(node) { return node != null && node.typeId === 290; },
    left(node) {
      return node ? node.childForFieldId(60) : null;
    },
    leftList(node) {
      return node ? node.childrenForFieldId(60) : [];
    },
    right(node) {
      return node ? node.childForFieldId(61) : null;
    },
    rightList(node) {
      return node ? node.childrenForFieldId(61) : [];
    },
  },
  UnaryExpression: {
    typeId: 291,
    type: "UnaryExpression",
    is(node) { return node != null && node.typeId === 291; },
    operand(node) {
      return node ? node.childForFieldId(62) : null;
    },
    operandList(node) {
      return node ? node.childrenForFieldId(62) : [];
    },
  },
  ArrayConstructor: {
    typeId: 292,
    type: "ArrayConstructor",
    is(node) { return node != null && node.typeId === 292; },
  },
  PrimaryExpression: {
    typeId: 293,
    type: "PrimaryExpression",
    is(node) { return node != null && node.typeId === 293; },
    expr(node) {
      return node ? node.childForFieldId(56) : null;
    },
    exprList(node) {
      return node ? node.childrenForFieldId(56) : [];
    },
  },
  ArrayOrCallRef: {
    typeId: 294,
    type: "ArrayOrCallRef",
    is(node) { return node != null && node.typeId === 294; },
    callee(node) {
      return node ? node.childForFieldId(63) : null;
    },
    calleeList(node) {
      return node ? node.childrenForFieldId(63) : [];
    },
    arguments(node) {
      return node ? node.childForFieldId(54) : null;
    },
    argumentsList(node) {
      return node ? node.childrenForFieldId(54) : [];
    },
  },
  LOGICALOR: {
    typeId: 295,
    type: "LOGICAL_OR",
    is(node) { return node != null && node.typeId === 295; },
  },
  LOGICALAND: {
    typeId: 296,
    type: "LOGICAL_AND",
    is(node) { return node != null && node.typeId === 296; },
  },
  EQUALITYOP: {
    typeId: 297,
    type: "EQUALITY_OP",
    is(node) { return node != null && node.typeId === 297; },
  },
  RELATIONALOP: {
    typeId: 298,
    type: "RELATIONAL_OP",
    is(node) { return node != null && node.typeId === 298; },
  },
  LOGICALNOT: {
    typeId: 299,
    type: "LOGICAL_NOT",
    is(node) { return node != null && node.typeId === 299; },
  },
  CONCATOP: {
    typeId: 300,
    type: "CONCAT_OP",
    is(node) { return node != null && node.typeId === 300; },
  },
  POWEROP: {
    typeId: 301,
    type: "POWER_OP",
    is(node) { return node != null && node.typeId === 301; },
  },
  PROGRAMKEYWORD: {
    typeId: 485,
    type: "PROGRAM_KEYWORD",
    is(node) { return node != null && node.typeId === 485; },
  },
  SUBROUTINEKEYWORD: {
    typeId: 486,
    type: "SUBROUTINE_KEYWORD",
    is(node) { return node != null && node.typeId === 486; },
  },
  FUNCTIONKEYWORD: {
    typeId: 487,
    type: "FUNCTION_KEYWORD",
    is(node) { return node != null && node.typeId === 487; },
  },
  MODULEKEYWORD: {
    typeId: 488,
    type: "MODULE_KEYWORD",
    is(node) { return node != null && node.typeId === 488; },
  },
  SUBMODULEKEYWORD: {
    typeId: 489,
    type: "SUBMODULE_KEYWORD",
    is(node) { return node != null && node.typeId === 489; },
  },
  MODULEPROCEDUREKW: {
    typeId: 490,
    type: "MODULE_PROCEDURE_KW",
    is(node) { return node != null && node.typeId === 490; },
  },
  CONTAINSKEYWORD: {
    typeId: 491,
    type: "CONTAINS_KEYWORD",
    is(node) { return node != null && node.typeId === 491; },
  },
  PUREKEYWORD: {
    typeId: 492,
    type: "PURE_KEYWORD",
    is(node) { return node != null && node.typeId === 492; },
  },
  ELEMENTALKEYWORD: {
    typeId: 493,
    type: "ELEMENTAL_KEYWORD",
    is(node) { return node != null && node.typeId === 493; },
  },
  RECURSIVEKEYWORD: {
    typeId: 494,
    type: "RECURSIVE_KEYWORD",
    is(node) { return node != null && node.typeId === 494; },
  },
  RESULTKEYWORD: {
    typeId: 495,
    type: "RESULT_KEYWORD",
    is(node) { return node != null && node.typeId === 495; },
  },
  BINDKEYWORD: {
    typeId: 496,
    type: "BIND_KEYWORD",
    is(node) { return node != null && node.typeId === 496; },
  },
  IMPORTKEYWORD: {
    typeId: 497,
    type: "IMPORT_KEYWORD",
    is(node) { return node != null && node.typeId === 497; },
  },
  USEKEYWORD: {
    typeId: 498,
    type: "USE_KEYWORD",
    is(node) { return node != null && node.typeId === 498; },
  },
  ONLYKEYWORD: {
    typeId: 499,
    type: "ONLY_KEYWORD",
    is(node) { return node != null && node.typeId === 499; },
  },
  NONINTRINSICKEYWORD: {
    typeId: 500,
    type: "NON_INTRINSIC_KEYWORD",
    is(node) { return node != null && node.typeId === 500; },
  },
  ALLOCATEKEYWORD: {
    typeId: 501,
    type: "ALLOCATE_KEYWORD",
    is(node) { return node != null && node.typeId === 501; },
  },
  DEALLOCATEKEYWORD: {
    typeId: 502,
    type: "DEALLOCATE_KEYWORD",
    is(node) { return node != null && node.typeId === 502; },
  },
  NULLIFYKEYWORD: {
    typeId: 503,
    type: "NULLIFY_KEYWORD",
    is(node) { return node != null && node.typeId === 503; },
  },
  ENDKEYWORD: {
    typeId: 504,
    type: "END_KEYWORD",
    is(node) { return node != null && node.typeId === 504; },
  },
  ENDPROGRAMKW: {
    typeId: 505,
    type: "END_PROGRAM_KW",
    is(node) { return node != null && node.typeId === 505; },
  },
  ENDSUBROUTINEKW: {
    typeId: 506,
    type: "END_SUBROUTINE_KW",
    is(node) { return node != null && node.typeId === 506; },
  },
  ENDFUNCTIONKW: {
    typeId: 507,
    type: "END_FUNCTION_KW",
    is(node) { return node != null && node.typeId === 507; },
  },
  ENDMODULEKW: {
    typeId: 508,
    type: "END_MODULE_KW",
    is(node) { return node != null && node.typeId === 508; },
  },
  ENDSUBMODULEKW: {
    typeId: 509,
    type: "END_SUBMODULE_KW",
    is(node) { return node != null && node.typeId === 509; },
  },
  ENDPROCEDUREKW: {
    typeId: 510,
    type: "END_PROCEDURE_KW",
    is(node) { return node != null && node.typeId === 510; },
  },
  ENDTYPE: {
    typeId: 511,
    type: "END_TYPE",
    is(node) { return node != null && node.typeId === 511; },
  },
  ENDINTERFACE: {
    typeId: 512,
    type: "END_INTERFACE",
    is(node) { return node != null && node.typeId === 512; },
  },
  ENDSELECT: {
    typeId: 513,
    type: "END_SELECT",
    is(node) { return node != null && node.typeId === 513; },
  },
  ENDWHERE: {
    typeId: 514,
    type: "END_WHERE",
    is(node) { return node != null && node.typeId === 514; },
  },
  ENDFORALL: {
    typeId: 515,
    type: "END_FORALL",
    is(node) { return node != null && node.typeId === 515; },
  },
  ENDBLOCK: {
    typeId: 516,
    type: "END_BLOCK",
    is(node) { return node != null && node.typeId === 516; },
  },
  ENDASSOCIATE: {
    typeId: 517,
    type: "END_ASSOCIATE",
    is(node) { return node != null && node.typeId === 517; },
  },
  KINDPREFIX: {
    typeId: 518,
    type: "KIND_PREFIX",
    is(node) { return node != null && node.typeId === 518; },
  },
  IFKEYWORD: {
    typeId: 519,
    type: "IF_KEYWORD",
    is(node) { return node != null && node.typeId === 519; },
  },
  THENKEYWORD: {
    typeId: 520,
    type: "THEN_KEYWORD",
    is(node) { return node != null && node.typeId === 520; },
  },
  ENDIF: {
    typeId: 521,
    type: "END_IF",
    is(node) { return node != null && node.typeId === 521; },
  },
  ELSEIF: {
    typeId: 522,
    type: "ELSE_IF",
    is(node) { return node != null && node.typeId === 522; },
  },
  ELSEKEYWORD: {
    typeId: 523,
    type: "ELSE_KEYWORD",
    is(node) { return node != null && node.typeId === 523; },
  },
  SELECTCASEKW: {
    typeId: 524,
    type: "SELECT_CASE_KW",
    is(node) { return node != null && node.typeId === 524; },
  },
  SELECTTYPEKW: {
    typeId: 525,
    type: "SELECT_TYPE_KW",
    is(node) { return node != null && node.typeId === 525; },
  },
  TYPEISKW: {
    typeId: 526,
    type: "TYPE_IS_KW",
    is(node) { return node != null && node.typeId === 526; },
  },
  CLASSISKW: {
    typeId: 527,
    type: "CLASS_IS_KW",
    is(node) { return node != null && node.typeId === 527; },
  },
  CLASSDEFAULTKW: {
    typeId: 528,
    type: "CLASS_DEFAULT_KW",
    is(node) { return node != null && node.typeId === 528; },
  },
  CASEKEYWORD: {
    typeId: 529,
    type: "CASE_KEYWORD",
    is(node) { return node != null && node.typeId === 529; },
  },
  DEFAULTKEYWORD: {
    typeId: 530,
    type: "DEFAULT_KEYWORD",
    is(node) { return node != null && node.typeId === 530; },
  },
  DOKEYWORD: {
    typeId: 531,
    type: "DO_KEYWORD",
    is(node) { return node != null && node.typeId === 531; },
  },
  WHILEKEYWORD: {
    typeId: 532,
    type: "WHILE_KEYWORD",
    is(node) { return node != null && node.typeId === 532; },
  },
  CONCURRENTKEYWORD: {
    typeId: 533,
    type: "CONCURRENT_KEYWORD",
    is(node) { return node != null && node.typeId === 533; },
  },
  ENDDO: {
    typeId: 534,
    type: "END_DO",
    is(node) { return node != null && node.typeId === 534; },
  },
  WHEREKEYWORD: {
    typeId: 535,
    type: "WHERE_KEYWORD",
    is(node) { return node != null && node.typeId === 535; },
  },
  ELSEWHEREKEYWORD: {
    typeId: 536,
    type: "ELSEWHERE_KEYWORD",
    is(node) { return node != null && node.typeId === 536; },
  },
  FORALLKEYWORD: {
    typeId: 537,
    type: "FORALL_KEYWORD",
    is(node) { return node != null && node.typeId === 537; },
  },
  BLOCKKEYWORD: {
    typeId: 538,
    type: "BLOCK_KEYWORD",
    is(node) { return node != null && node.typeId === 538; },
  },
  ASSOCIATEKEYWORD: {
    typeId: 539,
    type: "ASSOCIATE_KEYWORD",
    is(node) { return node != null && node.typeId === 539; },
  },
  INTERFACEKEYWORD: {
    typeId: 540,
    type: "INTERFACE_KEYWORD",
    is(node) { return node != null && node.typeId === 540; },
  },
  PROCEDUREKEYWORD: {
    typeId: 541,
    type: "PROCEDURE_KEYWORD",
    is(node) { return node != null && node.typeId === 541; },
  },
  GENERICKEYWORD: {
    typeId: 542,
    type: "GENERIC_KEYWORD",
    is(node) { return node != null && node.typeId === 542; },
  },
  PASSKEYWORD: {
    typeId: 543,
    type: "PASS_KEYWORD",
    is(node) { return node != null && node.typeId === 543; },
  },
  NOPASSKEYWORD: {
    typeId: 544,
    type: "NOPASS_KEYWORD",
    is(node) { return node != null && node.typeId === 544; },
  },
  DEFERREDKEYWORD: {
    typeId: 545,
    type: "DEFERRED_KEYWORD",
    is(node) { return node != null && node.typeId === 545; },
  },
  NONOVERRIDABLEKEYWORD: {
    typeId: 546,
    type: "NON_OVERRIDABLE_KEYWORD",
    is(node) { return node != null && node.typeId === 546; },
  },
  FINALKEYWORD: {
    typeId: 547,
    type: "FINAL_KEYWORD",
    is(node) { return node != null && node.typeId === 547; },
  },
  OPERATORKEYWORD: {
    typeId: 548,
    type: "OPERATOR_KEYWORD",
    is(node) { return node != null && node.typeId === 548; },
  },
  ASSIGNMENTKEYWORD: {
    typeId: 549,
    type: "ASSIGNMENT_KEYWORD",
    is(node) { return node != null && node.typeId === 549; },
  },
  TYPEKEYWORD: {
    typeId: 550,
    type: "TYPE_KEYWORD",
    is(node) { return node != null && node.typeId === 550; },
  },
  CLASSKEYWORD: {
    typeId: 551,
    type: "CLASS_KEYWORD",
    is(node) { return node != null && node.typeId === 551; },
  },
  ABSTRACTKEYWORD: {
    typeId: 552,
    type: "ABSTRACT_KEYWORD",
    is(node) { return node != null && node.typeId === 552; },
  },
  EXTENDSKEYWORD: {
    typeId: 553,
    type: "EXTENDS_KEYWORD",
    is(node) { return node != null && node.typeId === 553; },
  },
  CODIMENSIONKEYWORD: {
    typeId: 554,
    type: "CODIMENSION_KEYWORD",
    is(node) { return node != null && node.typeId === 554; },
  },
  SYNCALLKW: {
    typeId: 555,
    type: "SYNC_ALL_KW",
    is(node) { return node != null && node.typeId === 555; },
  },
  SYNCIMAGESKW: {
    typeId: 556,
    type: "SYNC_IMAGES_KW",
    is(node) { return node != null && node.typeId === 556; },
  },
  SYNCMEMORYKW: {
    typeId: 557,
    type: "SYNC_MEMORY_KW",
    is(node) { return node != null && node.typeId === 557; },
  },
  CALLKEYWORD: {
    typeId: 558,
    type: "CALL_KEYWORD",
    is(node) { return node != null && node.typeId === 558; },
  },
  RETURNKEYWORD: {
    typeId: 559,
    type: "RETURN_KEYWORD",
    is(node) { return node != null && node.typeId === 559; },
  },
  CONTINUEKEYWORD: {
    typeId: 560,
    type: "CONTINUE_KEYWORD",
    is(node) { return node != null && node.typeId === 560; },
  },
  STOPKEYWORD: {
    typeId: 561,
    type: "STOP_KEYWORD",
    is(node) { return node != null && node.typeId === 561; },
  },
  PAUSEKEYWORD: {
    typeId: 562,
    type: "PAUSE_KEYWORD",
    is(node) { return node != null && node.typeId === 562; },
  },
  EXITKEYWORD: {
    typeId: 563,
    type: "EXIT_KEYWORD",
    is(node) { return node != null && node.typeId === 563; },
  },
  CYCLEKEYWORD: {
    typeId: 564,
    type: "CYCLE_KEYWORD",
    is(node) { return node != null && node.typeId === 564; },
  },
  GOTOKEYWORD: {
    typeId: 565,
    type: "GOTO_KEYWORD",
    is(node) { return node != null && node.typeId === 565; },
  },
  PRINTKEYWORD: {
    typeId: 566,
    type: "PRINT_KEYWORD",
    is(node) { return node != null && node.typeId === 566; },
  },
  WRITEKEYWORD: {
    typeId: 567,
    type: "WRITE_KEYWORD",
    is(node) { return node != null && node.typeId === 567; },
  },
  READKEYWORD: {
    typeId: 568,
    type: "READ_KEYWORD",
    is(node) { return node != null && node.typeId === 568; },
  },
  OPENKEYWORD: {
    typeId: 569,
    type: "OPEN_KEYWORD",
    is(node) { return node != null && node.typeId === 569; },
  },
  CLOSEKEYWORD: {
    typeId: 570,
    type: "CLOSE_KEYWORD",
    is(node) { return node != null && node.typeId === 570; },
  },
  FORMATKEYWORD: {
    typeId: 571,
    type: "FORMAT_KEYWORD",
    is(node) { return node != null && node.typeId === 571; },
  },
  COMMONKEYWORD: {
    typeId: 572,
    type: "COMMON_KEYWORD",
    is(node) { return node != null && node.typeId === 572; },
  },
  EQUIVALENCEKEYWORD: {
    typeId: 573,
    type: "EQUIVALENCE_KEYWORD",
    is(node) { return node != null && node.typeId === 573; },
  },
  DATAKEYWORD: {
    typeId: 574,
    type: "DATA_KEYWORD",
    is(node) { return node != null && node.typeId === 574; },
  },
  PARAMETERKEYWORD: {
    typeId: 575,
    type: "PARAMETER_KEYWORD",
    is(node) { return node != null && node.typeId === 575; },
  },
  DIMENSIONKEYWORD: {
    typeId: 576,
    type: "DIMENSION_KEYWORD",
    is(node) { return node != null && node.typeId === 576; },
  },
  IMPLICITKEYWORD: {
    typeId: 577,
    type: "IMPLICIT_KEYWORD",
    is(node) { return node != null && node.typeId === 577; },
  },
  NONEKEYWORD: {
    typeId: 578,
    type: "NONE_KEYWORD",
    is(node) { return node != null && node.typeId === 578; },
  },
  INTENTKEYWORD: {
    typeId: 579,
    type: "INTENT_KEYWORD",
    is(node) { return node != null && node.typeId === 579; },
  },
  INTENTSPEC: {
    typeId: 580,
    type: "INTENT_SPEC",
    is(node) { return node != null && node.typeId === 580; },
  },
  SAVEKEYWORD: {
    typeId: 581,
    type: "SAVE_KEYWORD",
    is(node) { return node != null && node.typeId === 581; },
  },
  ALLOCATABLEKEYWORD: {
    typeId: 582,
    type: "ALLOCATABLE_KEYWORD",
    is(node) { return node != null && node.typeId === 582; },
  },
  OPTIONALKEYWORD: {
    typeId: 583,
    type: "OPTIONAL_KEYWORD",
    is(node) { return node != null && node.typeId === 583; },
  },
  VALUEKEYWORD: {
    typeId: 584,
    type: "VALUE_KEYWORD",
    is(node) { return node != null && node.typeId === 584; },
  },
  POINTERKEYWORD: {
    typeId: 585,
    type: "POINTER_KEYWORD",
    is(node) { return node != null && node.typeId === 585; },
  },
  TARGETKEYWORD: {
    typeId: 586,
    type: "TARGET_KEYWORD",
    is(node) { return node != null && node.typeId === 586; },
  },
  PROTECTEDKEYWORD: {
    typeId: 587,
    type: "PROTECTED_KEYWORD",
    is(node) { return node != null && node.typeId === 587; },
  },
  VOLATILEKEYWORD: {
    typeId: 588,
    type: "VOLATILE_KEYWORD",
    is(node) { return node != null && node.typeId === 588; },
  },
  CONTIGUOUSKEYWORD: {
    typeId: 589,
    type: "CONTIGUOUS_KEYWORD",
    is(node) { return node != null && node.typeId === 589; },
  },
  PUBLICKEYWORD: {
    typeId: 590,
    type: "PUBLIC_KEYWORD",
    is(node) { return node != null && node.typeId === 590; },
  },
  PRIVATEKEYWORD: {
    typeId: 591,
    type: "PRIVATE_KEYWORD",
    is(node) { return node != null && node.typeId === 591; },
  },
  EXTERNALKEYWORD: {
    typeId: 592,
    type: "EXTERNAL_KEYWORD",
    is(node) { return node != null && node.typeId === 592; },
  },
  INTRINSICKEYWORD: {
    typeId: 593,
    type: "INTRINSIC_KEYWORD",
    is(node) { return node != null && node.typeId === 593; },
  },
  TYPESPECIFIER: {
    typeId: 594,
    type: "TYPE_SPECIFIER",
    is(node) { return node != null && node.typeId === 594; },
  },
  STATEARRAY: {
    typeId: 595,
    type: "STATE_ARRAY",
    is(node) { return node != null && node.typeId === 595; },
  },
  SPECIALCONSTANT: {
    typeId: 596,
    type: "SPECIAL_CONSTANT",
    is(node) { return node != null && node.typeId === 596; },
  },
  IDENTIFIER: {
    typeId: 597,
    type: "IDENTIFIER",
    is(node) { return node != null && node.typeId === 597; },
  },
  PORTIDENTIFIER: {
    typeId: 598,
    type: "PORT_IDENTIFIER",
    is(node) { return node != null && node.typeId === 598; },
  },
  DIMDIRECTIVE: {
    typeId: 599,
    type: "DIM_DIRECTIVE",
    is(node) { return node != null && node.typeId === 599; },
  },
  NUMBER: {
    typeId: 600,
    type: "NUMBER",
    is(node) { return node != null && node.typeId === 600; },
  },
  STRING: {
    typeId: 601,
    type: "STRING",
    is(node) { return node != null && node.typeId === 601; },
  },
  BOOLEAN: {
    typeId: 602,
    type: "BOOLEAN",
    is(node) { return node != null && node.typeId === 602; },
  },
};
