// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc, atomicChunkFree } from "../core/array";
import { inputEncoding } from "../parser";

export { atomicChunkAlloc, atomicChunkFree, inputEncoding };

@external("engine", "debugLog")
export declare function debugLog(id: i32, p1: i32, p2: i32, p3: i32): void;

/** Fixed byte size of every interior `ASTNode` record in linear memory (32 bytes, 8-byte aligned). */
export const NODE_SIZE: u32 = 32;
/** Fixed byte size of every compact `LeafNode` record in linear memory (16 bytes, 8-byte aligned). */
export const LEAF_NODE_SIZE: u32 = 16;
/** Reserved base offset (0) representing a null `ASTNode` pointer. */
export const GLOBAL_BUMP_PTR: usize = 0;

export const FLAG_GC_MARK: u16 = 1;
export const FLAG_EXTRACTED: u16 = 2;
export const FLAG_INVISIBLE: u16 = 4;
export const FLAG_LSP_VISITED: u16 = 8;
export const FLAG_LSP_TRAVERSED: u16 = 2048;
export const FLAG_IS_TAINED: u16 = 16;
export const FLAG_IS_LIST: u16 = 32;
export const FLAG_LIST_BOUNDARY: u16 = 64;
export const FLAG_HAS_ERROR: u16 = 128;
export const FLAG_IS_INSERTED: u16 = 256;
export const FLAG_IS_SHARED: u16 = 512;
export const FLAG_IS_SYNTHETIC: u16 = 1024;
/** Stored in bit 31 of `startState` (see ASTNode.flags); word0 only has 12 flag bits. */
export const FLAG_FRAGILE: u16 = 4096;
/** Compact 16-byte `LeafNode` discriminator bit in `word0.flags` (never cleared by `setNodeFlags`). */
export const FLAG_IS_LEAF: u16 = 8192;
export const EPHEMERAL_FLAGS: u16 =
  FLAG_GC_MARK | FLAG_EXTRACTED | FLAG_LSP_VISITED | FLAG_LSP_TRAVERSED | FLAG_IS_SHARED | FLAG_IS_LEAF;

export const OVERRIDE_NONE: u8 = 0;
export const OVERRIDE_STRING: u8 = 1;
export const OVERRIDE_FLOAT: u8 = 2;
export const OVERRIDE_INT: u8 = 3;
export const OVERRIDE_TENSOR: u8 = 4;
export const OVERRIDE_NODEREF: u8 = 5;

/**
 * Compact 16-byte linear-memory record for terminal leaf tokens (`FLAG_IS_LEAF` set in `word0.flags`).
 */
@unmanaged
export class LeafNode {
  word0: u32;
  packedMeta: u32;
  nextSibling: u32;
  merkleLow: u32;
}

@inline
export function isLeafNode(ptr: u32): boolean {
  return ptr != 0 && (load<u32>(ptr as usize) & ((FLAG_IS_LEAF as u32) << 16)) != 0;
}

@inline
export function deriveLeafMerkleHigh(low: u32): u32 {
  return low == 0 ? 0 : (((low * 0x85ebca6b) ^ (low >>> 16)) as u32);
}

/**
 * Arena Allocator Node for CST/AST Trees (Persistent / Structural Sharing).
 */
@unmanaged
export class ASTNode {
  /** Packed word 0: `type` (bits 0..15), `flags` (bits 16..31). */
  word0: u32;
  /** Full 32-bit source text span length. */
  byteLength: u32;
  /** Full 32-bit leading trivia/whitespace byte length. */
  paddingLength: u32;
  /** Byte offset in the arena to the first child node (0 if leaf), or next free node when recycled. */
  firstChild: u32;
  /** Byte offset in the arena to the next sibling node (0 if last child). */
  nextSibling: u32;
  /** Packed word 5: LR start state (bits 0..15), envHash (bits 16..23), reduction lookahead (bits 24..31). */
  word5: u32;
  /** Lower 32 bits of the node's 64-bit structural + token Merkle hash. */
  merkleLow: u32;
  /** Upper 32 bits of the node's 64-bit structural + token Merkle hash. */
  merkleHigh: u32;

  @inline get type(): u16 {
    return (this.word0 & 0xffff) as u16;
  }
  @inline set type(t: u16) {
    this.word0 = (this.word0 & 0xffff0000) | ((t as u32) & 0xffff);
  }

  @inline get flags(): u16 {
    return (this.word0 >>> 16) as u16;
  }
  @inline set flags(f: u16) {
    this.word0 = (this.word0 & 0x0000ffff) | ((f as u32) << 16);
  }

  @inline get startState(): u16 {
    return (this.word5 & 0xffff) as u16;
  }
  @inline set startState(s: u16) {
    this.word5 = (this.word5 & 0xffff0000) | ((s as u32) & 0xffff);
  }

  @inline get envHash(): u32 {
    return (this.word5 >> 16) & 0xff;
  }
  @inline set envHash(hash: u32) {
    this.word5 = (this.word5 & ~(0xff << 16)) | ((hash & 0xff) << 16);
  }

  @inline get reductionLookahead(): u8 {
    return (this.word5 >>> 24) as u8;
  }
  @inline set reductionLookahead(rl: u8) {
    this.word5 = (this.word5 & 0x00ffffff) | ((rl as u32) << 24);
  }

  @inline get isFatPadding(): boolean {
    return false;
  }
  @inline set isFatPadding(val: boolean) {}

  @inline get fatPadding(): u32 {
    return this.paddingLength;
  }
  @inline set fatPadding(val: u32) {
    this.paddingLength = val;
  }

  @inline hasFlag(flag: u16): boolean {
    return (this.flags & flag) != 0;
  }
  @inline setFlag(flag: u16): void {
    this.flags |= flag;
  }
  @inline clearFlag(flag: u16): void {
    this.flags &= ~flag;
  }

  @inline get hasError(): boolean {
    return this.hasFlag(FLAG_HAS_ERROR);
  }
  @inline get isList(): boolean {
    return this.hasFlag(FLAG_IS_LIST);
  }
  @inline get isListBoundary(): boolean {
    return this.hasFlag(FLAG_LIST_BOUNDARY);
  }
  @inline get isInvisible(): boolean {
    return this.hasFlag(FLAG_INVISIBLE);
  }
  @inline get isInserted(): boolean {
    return this.hasFlag(FLAG_IS_INSERTED);
  }
  @inline get isShared(): boolean {
    return this.hasFlag(FLAG_IS_SHARED);
  }
  @inline get isExtracted(): boolean {
    return this.hasFlag(FLAG_EXTRACTED);
  }
  @inline get isSynthetic(): boolean {
    return this.hasFlag(FLAG_IS_SYNTHETIC);
  }

  @inline get isGcMarked(): boolean {
    return this.hasFlag(FLAG_GC_MARK);
  }
  @inline set isGcMarked(val: boolean) {
    val ? this.setFlag(FLAG_GC_MARK) : this.clearFlag(FLAG_GC_MARK);
  }

  @inline get isLspVisited(): boolean {
    return this.hasFlag(FLAG_LSP_VISITED);
  }
  @inline set isLspVisited(val: boolean) {
    val ? this.setFlag(FLAG_LSP_VISITED) : this.clearFlag(FLAG_LSP_VISITED);
  }

  @inline get isTainted(): boolean {
    return this.hasFlag(FLAG_IS_TAINED);
  }

  @inline get freeListNext(): u32 {
    return this.firstChild;
  }
  @inline set freeListNext(ptr: u32) {
    this.firstChild = ptr;
  }
}
