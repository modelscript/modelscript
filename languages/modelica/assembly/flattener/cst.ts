// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  getNodeFirstChild,
  getNodeNextSibling,
  getNodeType,
  getNodePadding,
  getNodeByteLength,
  atomicChunkAlloc,
  ASTNode,
} from "../arena";
import { SourceTextView } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import { CST_NODE_VIEW_SLOTS, CST_NODE_VIEW_MASK } from "./constants";
import {
  isActiveUtf16,
  getActiveSourceBuffer,
  nextCstNodeViewIdx,
  getCstNodeViewBuf,
  setCstNodeViewBuf,
} from "./state";
import {
  bytesMatch,
  bytesStartsWith,
  parseIntBytes,
  parseRealBytes,
  bytesHaveDotOrExp,
  internPoolSlice,
} from "./strings";

/**
 * 64-bit CST Locator primitives ((offset << 32) | ptr)
 * Packing (offset, ptr) into a single u64 primitive passes by value in registers
 * with zero GC/heap overhead and preserves absolute inputBuffer offsets across the CST.
 */
export type CstLoc = u64;

@inline
export function locMake(ptr: u32, offset: u32): u64 {
  return ((offset as u64) << 32) | (ptr as u64);
}

@inline
export function locPtr(loc: u64): u32 {
  return (loc & 0xffffffff) as u32;
}

@inline
export function locOffset(loc: u64): u32 {
  return (loc >> 32) as u32;
}

@inline
export function locIsNull(loc: u64): boolean {
  return (loc & 0xffffffff) == 0;
}

@inline
export function locPad(loc: u64): u32 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  return getNodePadding(p);
}

@inline
export function locLen(loc: u64): u32 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  return getNodeByteLength(p);
}

@inline
export function locByteLen(loc: u64): u32 {
  let len = locLen(loc);
  return isActiveUtf16() ? (len << 1) : len;
}

@inline
export function locType(loc: u64): u16 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  return getNodeType(p);
}

@inline
export function locBytes(loc: u64): usize {
  let p = locPtr(loc);
  if (p == 0) return 0;
  let off = locOffset(loc) as usize;
  return getActiveSourceBuffer() + (isActiveUtf16() ? (off << 1) : off);
}

@inline
export function locFirstChild(loc: u64): u64 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  let ch = getNodeFirstChild(p);
  if (ch == 0) return 0;
  return locMake(ch, locOffset(loc));
}

@inline
export function locNextSibling(loc: u64): u64 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  let next = getNodeNextSibling(p);
  if (next == 0) return 0;
  let nextPad = getNodePadding(next);
  let nextOffset = locOffset(loc) + locLen(loc) + nextPad;
  return locMake(next, nextOffset);
}

@inline
export function locMakeRoot(nodePtr: u32): u64 {
  if (nodePtr == 0) return 0;
  return locMake(nodePtr, getNodePadding(nodePtr));
}

@inline
export function locIntern(pool: ArenaStringPool, loc: u64): u32 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  let len = locByteLen(loc);
  if (len == 0) return 0;
  let bytes = locBytes(loc);
  if (isActiveUtf16()) {
    return pool.internUtf16(bytes, len);
  }
  return pool.intern(bytes, len);
}

export function locInternCompact(pool: ArenaStringPool, loc: u64): u32 {
  let p = locPtr(loc);
  if (p == 0) return 0;
  let len = locByteLen(loc);
  if (len == 0) return 0;
  let bytes = locBytes(loc);
  let utf16 = isActiveUtf16();
  let charCount = utf16 ? (len >> 1) : len;
  let hasWs = false;
  let inQuote = false;
  for (let i: u32 = 0; i < charCount; i++) {
    let ch: u32 = utf16 ? (load<u16>(bytes + ((i as usize) << 1)) as u32) : (load<u8>(bytes + (i as usize)) as u32);
    if (ch == 39) inQuote = !inQuote;
    else if (!inQuote && (ch == 32 || ch == 9 || ch == 10 || ch == 13)) {
      hasWs = true;
      break;
    }
  }
  if (!hasWs) {
    return utf16 ? pool.internUtf16(bytes, len) : pool.intern(bytes, len);
  }
  let startOff = pool.charBuffer.length;
  inQuote = false;
  for (let i: u32 = 0; i < charCount; i++) {
    let ch: u32 = utf16 ? (load<u16>(bytes + ((i as usize) << 1)) as u32) : (load<u8>(bytes + (i as usize)) as u32);
    if (ch == 39) inQuote = !inQuote;
    if (!inQuote && (ch == 32 || ch == 9 || ch == 10 || ch == 13)) continue;
    pool.charBuffer.push(ch as u8);
  }
  let outLen = pool.charBuffer.length - startOff;
  return internPoolSlice(pool, startOff, outLen);
}

@inline
export function locMatches(loc: u64, str: string): boolean {
  return bytesMatch(locBytes(loc), locByteLen(loc), str);
}

@inline
export function locStartsWith(loc: u64, str: string): boolean {
  return bytesStartsWith(locBytes(loc), locByteLen(loc), str);
}

@inline
export function locParseInt(loc: u64): i32 {
  return parseIntBytes(locBytes(loc), locByteLen(loc));
}

@inline
export function locParseReal(loc: u64): f64 {
  return parseRealBytes(locBytes(loc), locByteLen(loc));
}

@inline
export function locHasDotOrExp(loc: u64): boolean {
  return bytesHaveDotOrExp(locBytes(loc), locByteLen(loc));
}



export function locChild(loc: u64, index: u32): u64 {
  let ch = locFirstChild(loc);
  let i: u32 = 0;
  while (!locIsNull(ch)) {
    if (i == index) return ch;
    ch = locNextSibling(ch);
    i++;
  }
  return 0;
}

export function locChildCount(loc: u64): u32 {
  let count: u32 = 0;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    count++;
    ch = locNextSibling(ch);
  }
  return count;
}

export function locNonEmptyChildCount(loc: u64): u32 {
  let count: u32 = 0;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    if (locLen(ch) > 0) count++;
    ch = locNextSibling(ch);
  }
  return count;
}

export function locFirstNonEmptyChild(loc: u64): u64 {
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    if (locLen(ch) > 0) return ch;
    ch = locNextSibling(ch);
  }
  return 0;
}

@inline
export function locLastNonEmptyChild(loc: u64): u64 {
  let ch = locFirstChild(loc);
  let last: u64 = 0;
  while (!locIsNull(ch)) {
    if (locLen(ch) > 0) last = ch;
    ch = locNextSibling(ch);
  }
  return last;
}

@inline
export function locNextNonEmptySibling(loc: u64): u64 {
  let next = locNextSibling(loc);
  while (!locIsNull(next)) {
    if (locLen(next) > 0) return next;
    next = locNextSibling(next);
  }
  return 0;
}

export function locFindChild(loc: u64, type: u32): u64 {
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    if ((locType(ch) as u32) == type) return ch;
    ch = locNextSibling(ch);
  }
  return 0;
}

export function locFindDescendant(loc: u64, type: u32): u64 {
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    if ((locType(ch) as u32) == type) return ch;
    let found = locFindDescendant(ch, type);
    if (!locIsNull(found)) return found;
    ch = locNextSibling(ch);
  }
  return 0;
}

export function locFindLastDescendant(loc: u64, type: u32): u64 {
  let ch = locFirstChild(loc);
  let last: u64 = 0;
  while (!locIsNull(ch)) {
    if ((locType(ch) as u32) == type) last = ch;
    let found = locFindLastDescendant(ch, type);
    if (!locIsNull(found)) last = found;
    ch = locNextSibling(ch);
  }
  return last;
}

export function locFindMatchingDescendant(loc: u64, str: string): u64 {
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    if (locMatches(ch, str)) return ch;
    let found = locFindMatchingDescendant(ch, str);
    if (!locIsNull(found)) return found;
    ch = locNextSibling(ch);
  }
  return 0;
}


/**
 * High-level zero-cost unmanaged view over a CST node in linear memory.
 * Wraps 64-bit packed loc (offset << 32 | ptr) with type-safe inline getters and navigators.
 */
@unmanaged
export class CstNodeView {
  /** Packed 64-bit CST location (`(byteOffset << 32) | nodePtr`). */
  loc: u64;

  /** Allocates or reuses a ring-buffer `CstNodeView` slot wrapping `loc`. */
  @inline static at(loc: u64): CstNodeView {
    if (getCstNodeViewBuf() == 0) {
      setCstNodeViewBuf(atomicChunkAlloc(CST_NODE_VIEW_SLOTS * offsetof<CstNodeView>()));
    }
    let slot = (nextCstNodeViewIdx()) & CST_NODE_VIEW_MASK;
    let v = changetype<CstNodeView>(getCstNodeViewBuf() + slot * offsetof<CstNodeView>());
    v.loc = loc;
    return v;
  }

  /** Creates a `CstNodeView` from a CST `nodePtr` and absolute source byte `offset`. */
  @inline static from(ptr: u32, offset: u32 = 0): CstNodeView {
    return CstNodeView.at(locMake(ptr, offset));
  }

  /** Creates a `CstNodeView` rooted at `nodePtr` (initializing its byte offset from its leading trivia padding). */
  @inline static fromRoot(nodePtr: u32): CstNodeView {
    return CstNodeView.at(locMakeRoot(nodePtr));
  }

  /** Linear memory pointer (`u32`) to the underlying 32-byte green `ASTNode`. */
  @inline get ptr(): u32 { return locPtr(this.loc); }
  /** Absolute source byte offset (`u32`) of the start of this node's content. */
  @inline get offset(): u32 { return locOffset(this.loc); }
  /** `true` if `this.loc` is null (`ptr == 0`). */
  @inline get isNull(): bool { return locIsNull(this.loc); }
  /** Grammar `SyntaxType` ID (`u16`) of the CST node. */
  @inline get type(): u16 { return locType(this.loc); }
  /** Source byte length (`u32`) of the node's content (excluding leading trivia padding). */
  @inline get byteLength(): u32 { return locByteLen(this.loc); }
  /** Leading trivia byte padding (`u32`) preceding this CST node. */
  @inline get padding(): u32 { return locPad(this.loc); }
  /** Linear memory address (`usize`) of the node's first source byte in the input buffer. */
  @inline get bytes(): usize { return locBytes(this.loc); }
  /** Zero-copy `SourceTextView` over the node's source text slice. */
  @inline get text(): SourceTextView { return SourceTextView.at(this.bytes, this.byteLength, isActiveUtf16()); }

  @inline get firstChild(): CstNodeView { return CstNodeView.at(locFirstChild(this.loc)); }
  @inline get nextSibling(): CstNodeView { return CstNodeView.at(locNextSibling(this.loc)); }
  @inline get firstNonEmptyChild(): CstNodeView { return CstNodeView.at(locFirstNonEmptyChild(this.loc)); }
  @inline get lastNonEmptyChild(): CstNodeView { return CstNodeView.at(locLastNonEmptyChild(this.loc)); }
  @inline get nextNonEmptySibling(): CstNodeView { return CstNodeView.at(locNextNonEmptySibling(this.loc)); }

  @inline get firstChildLoc(): u64 { return locFirstChild(this.loc); }
  @inline get nextSiblingLoc(): u64 { return locNextSibling(this.loc); }
  @inline get firstNonEmptyChildLoc(): u64 { return locFirstNonEmptyChild(this.loc); }

  @inline child(index: u32): CstNodeView { return CstNodeView.at(locChild(this.loc, index)); }
  @inline childCount(): u32 { return locChildCount(this.loc); }
  @inline nonEmptyChildCount(): u32 { return locNonEmptyChildCount(this.loc); }

  @inline matches(str: string): bool { return locMatches(this.loc, str); }
  @inline parseInt(): i32 { return locParseInt(this.loc); }
  @inline parseReal(): f64 { return locParseReal(this.loc); }
  @inline hasDotOrExp(): bool { return locHasDotOrExp(this.loc); }

  @inline findChild(type: u32): CstNodeView { return CstNodeView.at(locFindChild(this.loc, type)); }
  @inline findDescendant(type: u32): CstNodeView { return CstNodeView.at(locFindDescendant(this.loc, type)); }
  @inline findChildLoc(type: u32): u64 { return locFindChild(this.loc, type); }
  @inline findDescendantLoc(type: u32): u64 { return locFindDescendant(this.loc, type); }
  @inline intern(pool: ArenaStringPool): u32 { return locIntern(pool, this.loc); }
}

/**
 * CST Node Traversal Cursor in Linear Memory (Compatibility Wrapper).
 */
@unmanaged
export class CstCursor {
  @inline static wrap(ptr: u32): CstCursor {
    return changetype<CstCursor>(ptr);
  }

  @inline get ptr(): u32 {
    return changetype<usize>(this) as u32;
  }

  @inline get isNull(): boolean {
    return changetype<usize>(this) == 0;
  }

  @inline get node(): ASTNode {
    return changetype<ASTNode>(changetype<usize>(this));
  }

  @inline get type(): u16 {
    return this.isNull ? 0 : getNodeType(this.ptr);
  }

  @inline get byteLength(): u32 {
    return this.isNull ? 0 : getNodeByteLength(this.ptr);
  }

  @inline get padding(): u32 {
    return this.isNull ? 0 : getNodePadding(this.ptr);
  }

  @inline get bytes(): usize {
    if (this.isNull) return 0;
    let pad = getNodePadding(this.ptr) as usize;
    return getActiveSourceBuffer() + (isActiveUtf16() ? (pad << 1) : pad);
  }

  @inline toLoc(offset: u32 = 0): u64 {
    return locMake(this.ptr, offset);
  }

  @inline firstChild(): CstCursor {
    return this.isNull ? CstCursor.wrap(0) : CstCursor.wrap(getNodeFirstChild(this.ptr));
  }

  @inline nextSibling(): CstCursor {
    return this.isNull ? CstCursor.wrap(0) : CstCursor.wrap(getNodeNextSibling(this.ptr));
  }

  child(index: u32): CstCursor {
    let ch = this.firstChild();
    let i: u32 = 0;
    while (!ch.isNull) {
      if (i == index) return ch;
      ch = ch.nextSibling();
      i++;
    }
    return CstCursor.wrap(0);
  }

  childCount(): u32 {
    let count: u32 = 0;
    let ch = this.firstChild();
    while (!ch.isNull) {
      count++;
      ch = ch.nextSibling();
    }
    return count;
  }

  findChild(type: u16): CstCursor {
    let ch = this.firstChild();
    while (!ch.isNull) {
      if (ch.type == type) return ch;
      ch = ch.nextSibling();
    }
    return CstCursor.wrap(0);
  }

  findDescendant(type: u16): CstCursor {
    let ch = this.firstChild();
    while (!ch.isNull) {
      if (ch.type == type) return ch;
      let found = ch.findDescendant(type);
      if (!found.isNull) return found;
      ch = ch.nextSibling();
    }
    return CstCursor.wrap(0);
  }
}



export function findOwnLongClassSpecifier(classLoc: u64, maxDepth: i32 = 6): u64 {
  if (locIsNull(classLoc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(classLoc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.LONG_CLASS_SPECIFIER) return ch;
    if (t == SyntaxType.COMPOSITION || t == SyntaxType.SHORT_CLASS_SPECIFIER || t == SyntaxType.DER_CLASS_SPECIFIER) {
      return 0;
    }
    let found = findOwnLongClassSpecifier(ch, maxDepth - 1);
    if (!locIsNull(found)) return found;
    ch = locNextSibling(ch);
  }
  return 0;
}

export function isClassExtendsLoc(classLoc: u64): boolean {
  let longSpec = findOwnLongClassSpecifier(classLoc);
  if (locIsNull(longSpec)) return false;
  let firstLeaf = findFirstLeafLoc(longSpec, 8);
  return !locIsNull(firstLeaf) && locMatches(firstLeaf, "extends");
}

export function findDirectCompClauseInElement(loc: u64, maxDepth: i32): u64 {
  if (locIsNull(loc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) return ch;
    if (t != SyntaxType.CLASS_DEFINITION && t != SyntaxType.COMPOSITION) {
      let found = findDirectCompClauseInElement(ch, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findFirstLeafLoc(loc: u64, maxDepth: i32): u64 {
  if (locIsNull(loc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(loc);
  if (locIsNull(ch)) return locLen(loc) > 0 ? loc : 0;
  while (!locIsNull(ch)) {
    if (locLen(ch) > 0) {
      let leaf = findFirstLeafLoc(ch, maxDepth - 1);
      if (!locIsNull(leaf)) return leaf;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findClassModBeforeComp(loc: u64, maxDepth: i32): u64 {
  if (locIsNull(loc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.COMPOSITION) return 0;
    if (t == SyntaxType.CLASS_MODIFICATION) return ch;
    if (t != SyntaxType.DESCRIPTION_STRING) {
      let found = findClassModBeforeComp(ch, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function findDirectClassDefInElement(loc: u64, maxDepth: i32): u64 {
  if (locIsNull(loc) || maxDepth <= 0) return 0;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.CLASS_DEFINITION) return ch;
    if (t != SyntaxType.COMPONENT_CLAUSE && t != SyntaxType.COMPONENT_CLAUSE1 && t != SyntaxType.COMPOSITION) {
      let found = findDirectClassDefInElement(ch, maxDepth - 1);
      if (!locIsNull(found)) return found;
    }
    ch = locNextSibling(ch);
  }
  return 0;
}

export function elementHasKeyword(loc: u64, kw: string, maxDepth: i32): boolean {
  if (locIsNull(loc) || maxDepth <= 0) return false;
  let ch = locFirstChild(loc);
  while (!locIsNull(ch)) {
    let t = locType(ch);
    if (t == SyntaxType.CLASS_DEFINITION || t == SyntaxType.COMPONENT_CLAUSE || t == SyntaxType.COMPONENT_CLAUSE1) {
      return false;
    }
    if (locLen(ch) > 0 && locMatches(ch, kw)) return true;
    if (elementHasKeyword(ch, kw, maxDepth - 1)) return true;
    ch = locNextSibling(ch);
  }
  return false;
}

