// SPDX-License-Identifier: AGPL-3.0-or-later

/* eslint-disable */
import {
  atomicChunkAlloc,
  atomicChunkFree,
  FLAG_HAS_ERROR,
  FLAG_INVISIBLE,
  FLAG_IS_INSERTED,
  FLAG_IS_LIST,
  getNodeByteLength,
  getNodeFirstChild,
  getNodeFlags,
  getNodeNextSibling,
  getNodeType,
} from "../arena";
import { UnmanagedUint32Array } from "../core/array";
import { MAX_FIELD_CURSOR_DEPTH, MAX_TERMINAL_ID } from "../parser";
import { cursorNodeStack, globalCursorDepth } from "./gss";
import { NODE_TYPE_ERROR, type_field_data, type_fields } from "./engine";

/**
 * Zero-allocation linear-memory cursor that iterates over all child CST nodes
 * assigned to a specific grammar `fieldId` on a parent node.
 *
 * Decodes `type_fields` and `type_field_data` on the fly, transparently descending
 * into synthetic (`_`-prefixed) rules marked with the `0x8000` indirect-hop flag
 * using an inline 64-frame stack (`stackPtr`, 32 bytes per frame).
 */
@unmanaged
export class FieldCursor {
  /** Arena pointer to the CST node currently being scanned for field children. */
  node: u32;
  /** Target grammar field ID being queried. */
  fieldId: i32;

  /** Start index in `type_field_data` for the current `(nodeType, fieldId)` entry (`-1` if none). */
  offset: i32;
  /** Remaining `(childIndex, expectedType)` pairs to inspect in the current frame. */
  indexCount: i32;
  /** Current read index into `type_field_data` for the next `(rawIndex, expectedType)` pair. */
  currentIdxPtr: i32;

  /** Arena pointer to the current child node in `node`'s sibling list. */
  currentChild: u32;
  /** 0-based logical child index of `currentChild` (skipping error/null nodes). */
  currentChildIdx: i32;

  /** Current recursion depth in `stackPtr` when descending through `0x8000` synthetic rules. */
  frameDepth: i32;
  /** Linear-memory pointer to the 64-entry frame stack (each frame is 32 bytes = `1 << 5`). */
  stackPtr: usize;
  /** Cached next matching CST node pointer populated by `hasNext()`. */
  private cachedNext: u32;
  /** True when `cachedNext` holds an unconsumed lookahead result from `hasNext()`. */
  private hasCachedNext: boolean;
  /** True while this cursor is checked out from `cursorPool`. */
  isActive: boolean;

  /** Pushes the current node and `type_field_data` iteration state onto the 32-byte-per-frame stack before descending into a synthetic child. */
  @inline
  pushFrame(node: u32, offset: i32, count: i32, ptr: i32): void {
    if (this.frameDepth < MAX_FIELD_CURSOR_DEPTH) {
      let base = this.stackPtr + ((this.frameDepth as usize) << 5);
      store<u32>(base, node);
      store<i32>(base + 4, offset);
      store<i32>(base + 8, count);
      store<i32>(base + 12, ptr);
      store<u32>(base + 16, this.currentChild);
      store<i32>(base + 20, this.currentChildIdx);
      store<u32>(base + 24, 0); // 0 = synthetic frame
      this.frameDepth++;
    }
  }

  /** Pushes a list container onto the frame stack to iterate through all of its elements. */
  @inline
  pushListFrame(listNode: u32): void {
    if (this.frameDepth < MAX_FIELD_CURSOR_DEPTH) {
      let base = this.stackPtr + ((this.frameDepth as usize) << 5);
      store<u32>(base, this.node);
      store<i32>(base + 4, this.offset);
      store<i32>(base + 8, this.indexCount);
      store<i32>(base + 12, this.currentIdxPtr);
      store<u32>(base + 16, this.currentChild);
      store<i32>(base + 20, this.currentChildIdx);
      store<u32>(base + 24, 1); // 1 = list frame
      this.frameDepth++;

      this.node = listNode;
      this.offset = -1;
      this.indexCount = -1; // -1 marks list iteration mode
      this.currentChild = getNodeFirstChild(listNode);
      this.currentChildIdx = 0;
    }
  }

  /** Restores the parent node and `type_field_data` iteration state from the top of the frame stack. */
  @inline
  popFrame(): void {
    if (this.frameDepth > 0) {
      this.frameDepth--;
      let base = this.stackPtr + ((this.frameDepth as usize) << 5);
      this.node = load<u32>(base);
      this.offset = load<i32>(base + 4);
      this.indexCount = load<i32>(base + 8);
      this.currentIdxPtr = load<i32>(base + 12);
      this.currentChild = load<u32>(base + 16);
      this.currentChildIdx = load<i32>(base + 20);
    }
  }

  /** Initializes the cursor to iterate over children of `node` matching `fieldId`. */
  @inline
  init(node: u32, fieldId: i32): void {
    if (this.stackPtr == 0) {
      this.stackPtr = atomicChunkAlloc(64 << 5) as usize;
    }
    this.node = node;
    this.fieldId = fieldId;
    this.hasCachedNext = false;
    this.cachedNext = 0;
    this.offset = -1;
    this.indexCount = 0;
    this.currentIdxPtr = 0;
    this.currentChild = node != 0 ? getNodeFirstChild(node) : 0;
    this.currentChildIdx = 0;
    this.frameDepth = 0;
    this.isActive = true;
    
    if (node == 0) {
      this.offset = -1;
      return;
    }
    
    let type = getNodeType(node);
    if (type >= (type_fields.length as u16)) {
      this.offset = -1;
      return;
    }
    let offset = type_fields[type];
    if (offset == -1) {
      this.offset = -1;
      return;
    }
    
    if (offset < 0 || offset >= type_field_data.length) {
      this.offset = -1;
      return;
    }
    
    let fieldCount = type_field_data[offset];
    let currentOffset = offset + 1;
    
    // Scan the field descriptors for `type`: [fieldId, indexCount, (rawIndex, expectedType)*]
    for (let i = 0; i < fieldCount; i++) {
      if (currentOffset + 1 >= type_field_data.length) {
        break;
      }
      let currentFieldId = type_field_data[currentOffset];
      let indexCount = type_field_data[currentOffset + 1];
      if (currentFieldId == fieldId && indexCount > 0) {
        this.offset = currentOffset;
        this.indexCount = indexCount;
        this.currentIdxPtr = currentOffset + 2;
        return;
      }
      currentOffset += 2 + (indexCount * 2);
    }
    this.offset = -1;
  }

  /** Returns true if at least one more child node matching `fieldId` exists. */
  @inline
  hasNext(): boolean {
    if (this.hasCachedNext) return this.cachedNext != 0;
    this.cachedNext = this._advance();
    this.hasCachedNext = true;
    return this.cachedNext != 0;
  }

  /** Advances the cursor and returns the next matching child node pointer (`0` when exhausted). */
  @inline
  next(): u32 {
    if (this.hasCachedNext) {
      this.hasCachedNext = false;
      return this.cachedNext;
    }
    return this._advance();
  }

  /**
   * Core state machine that steps through `(rawIndex, expectedType)` pairs in `type_field_data`.
   * Bit 15 (`0x8000`) of `rawIndex` indicates that the child at `rawIndex & 0x7fff` is a
   * synthetic rule node that must be pushed onto the frame stack and searched recursively.
   */
  private _advance(): u32 {
    while (true) {
      // List frame iteration: step through children of list container
      if (this.indexCount == -1) {
        if (this.currentChild == 0) {
          this.popFrame();
          continue;
        }
        let child = this.currentChild;
        this.currentChild = getNodeNextSibling(this.currentChild);
        this.currentChildIdx++;

        let childType = getNodeType(child);
        if (childType == NODE_TYPE_ERROR || childType == 0) {
          continue;
        }

        // If this child is another nested list chunk (FLAG_IS_LIST), push another list frame
        if ((getNodeFlags(child) & FLAG_IS_LIST) != 0) {
          this.pushListFrame(child);
          continue;
        }

        // Unwrap any invisible synthetic wrapper node down to the real child
        while (child != 0 && (getNodeFlags(child) & FLAG_INVISIBLE) != 0 && (getNodeFlags(child) & FLAG_IS_INSERTED) == 0) {
          let first = getNodeFirstChild(child);
          if (first != 0) {
            child = first;
          } else {
            break;
          }
        }
        if (child != 0 && (getNodeFlags(child) & FLAG_IS_INSERTED) == 0 && getNodeByteLength(child) == 0 && getNodeFirstChild(child) == 0) {
          continue;
        }
        return child;
      }

      if (this.indexCount == 0) {
        if (this.frameDepth > 0) {
          this.popFrame();
          continue;
        }
        this.offset = -1;
        return 0;
      }

      if (this.currentIdxPtr < 0 || this.currentIdxPtr >= type_field_data.length) {
        this.offset = -1;
        return 0;
      }

      let rawIndex = type_field_data[this.currentIdxPtr];
      let expectedType = type_field_data[this.currentIdxPtr + 1] as u16;
      this.currentIdxPtr += 2;
      this.indexCount--;

      // Bit 15 (0x8000) marks an indirect hop through a synthetic rule child
      let isSyntheticField = (rawIndex & 0x8000) != 0;
      let logicalIndex = rawIndex & 0x7fff;
      let targetIdx = logicalIndex;
      
      // Rewind sibling pointer if the next field entry refers to an earlier child index
      if (targetIdx < this.currentChildIdx) {
        this.currentChild = getNodeFirstChild(this.node);
        this.currentChildIdx = 0;
      }

      // Advance sibling pointer to `targetIdx`, ignoring error recovery nodes
      while (this.currentChild != 0) {
        let childType = getNodeType(this.currentChild);
        if (childType == NODE_TYPE_ERROR || childType == 0) {
          this.currentChild = getNodeNextSibling(this.currentChild);
          continue;
        }
        if (this.currentChildIdx == targetIdx) break;
        this.currentChildIdx++;
        this.currentChild = getNodeNextSibling(this.currentChild);
      }

      let child = this.currentChild;
      if (child != 0) {
        this.currentChildIdx++;
        this.currentChild = getNodeNextSibling(this.currentChild);
      }

      if (child == 0) continue;

      let rawChildType = getNodeType(child);
      if (!isSyntheticField && (getNodeFlags(child) & FLAG_IS_LIST) != 0) {
        this.pushListFrame(child);
        continue;
      }

      // If `0x8000` is set, push the current frame and descend into `child`'s field table
      if (isSyntheticField) {
        if (this.frameDepth < MAX_FIELD_CURSOR_DEPTH) {
          this.pushFrame(this.node, this.offset, this.indexCount, this.currentIdxPtr);

          this.node = child;
          this.offset = -1;
          this.indexCount = 0;
          this.currentChild = getNodeFirstChild(child);
          this.currentChildIdx = 0;
          
          let type = getNodeType(child);
          if (type < (type_fields.length as u16)) {
            let offset = type_fields[type];
            if (offset != -1 && offset >= 0 && offset < type_field_data.length) {
              let fieldCount = type_field_data[offset];
              let currentOffset = offset + 1;
              for (let i = 0; i < fieldCount; i++) {
                if (currentOffset + 1 >= type_field_data.length) break;
                let currentFieldId = type_field_data[currentOffset];
                let indexCount = type_field_data[currentOffset + 1];
                if (currentFieldId == this.fieldId && indexCount > 0) {
                  this.offset = currentOffset;
                  this.indexCount = indexCount;
                  this.currentIdxPtr = currentOffset + 2;
                  break;
                }
                currentOffset += 2 + (indexCount * 2);
              }
            }
          }
        }
        continue;
      }
      if (child != 0 && (getNodeFlags(child) & FLAG_HAS_ERROR) != 0) {
        let inner = getNodeFirstChild(child);
        if (inner != 0 && getNodeType(inner) == getNodeType(child)) {
          return inner;
        }
      }
      // Unwrap any invisible synthetic wrapper node down to the real child
      while (child != 0 && (getNodeFlags(child) & FLAG_INVISIBLE) != 0 && (getNodeFlags(child) & FLAG_IS_INSERTED) == 0) {
        let first = getNodeFirstChild(child);
        if (first != 0) {
          child = first;
        } else {
          break;
        }
      }
      // If child is an empty epsilon node (0 length, no children, not inserted by recovery), it is absent
      if (child != 0 && (getNodeFlags(child) & FLAG_IS_INSERTED) == 0 && getNodeByteLength(child) == 0 && getNodeFirstChild(child) == 0) {
        continue;
      }
      if (expectedType != 0 && rawChildType != expectedType && getNodeType(child) != expectedType) {
        continue;
      }
      return child;
    }
    return 0;
  }

  /** Returns this `FieldCursor` instance to `cursorPool` for reuse. */
  @inline
  release(): void {
    if (!this.isActive) return;
    this.isActive = false;
    releaseFieldCursor(this);
  }
}

let cursorPoolInitialized: boolean = false;
const CURSOR_POOL_CAPACITY: i32 = 64;
let cursorPool: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
let cursorPoolAll: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
let cursorPoolDepth: i32 = 0;

function initCursorPool(): void {
  cursorPool = changetype<UnmanagedUint32Array>(atomicChunkAlloc(CURSOR_POOL_CAPACITY * 4));
  cursorPoolAll = changetype<UnmanagedUint32Array>(atomicChunkAlloc(CURSOR_POOL_CAPACITY * 4));
  for (let i = 0; i < CURSOR_POOL_CAPACITY; i++) {
    let ptr = atomicChunkAlloc(offsetof<FieldCursor>());
    let cursor = changetype<FieldCursor>(ptr);
    cursor.isActive = false;
    cursor.stackPtr = atomicChunkAlloc(64 << 5) as usize;
    cursorPool[i] = ptr as u32;
    cursorPoolAll[i] = ptr as u32;
  }
  cursorPoolDepth = CURSOR_POOL_CAPACITY;
  cursorPoolInitialized = true;
}

/** Reclaims all pooled `FieldCursor` instances back into `cursorPool`, pre-initializing on first parse. */
export function resetCursorPool(): void {
  if (!cursorPoolInitialized) {
    initCursorPool();
    return;
  }
  for (let i = 0; i < CURSOR_POOL_CAPACITY; i++) {
    let ptr = cursorPoolAll[i];
    cursorPool[i] = ptr;
    let c = changetype<FieldCursor>(ptr);
    if (changetype<usize>(c) != 0) c.isActive = false;
  }
  cursorPoolDepth = CURSOR_POOL_CAPACITY;
}

/** Acquires and initializes a pooled `FieldCursor` for `(node, fieldId)`. */
export function getChildrenByFieldId(node: u32, fieldId: i32): FieldCursor {
  if (!cursorPoolInitialized) initCursorPool();
  let cursor: FieldCursor;
  if (cursorPoolDepth > 0) {
    cursorPoolDepth--;
    cursor = changetype<FieldCursor>(cursorPool[cursorPoolDepth]);
  } else {
    let ptr = atomicChunkAlloc(offsetof<FieldCursor>());
    cursor = changetype<FieldCursor>(ptr);
    cursor.stackPtr = atomicChunkAlloc(64 << 5) as usize;
  }
  cursor.init(node, fieldId);
  return cursor;
}

/** Releases a `FieldCursor` back into `cursorPool`. */
export function releaseFieldCursor(cursor: FieldCursor): void {
  if (!cursorPoolInitialized) initCursorPool();
  cursor.isActive = false;
  if (cursorPoolDepth < CURSOR_POOL_CAPACITY) {
    cursorPool[cursorPoolDepth] = changetype<u32>(cursor);
    cursorPoolDepth++;
  }
}

/** Advances `cursor` and returns the next matching child CST node pointer (`0` if none). */
export function fieldCursorNext(cursor: FieldCursor): u32 {
  if (changetype<usize>(cursor) == 0) return 0;
  return cursor.next();
}

/** Returns the first child CST node of `ptr` matching `fieldId`, or `0` if absent. */
export function getChildByFieldId(ptr: u32, fieldId: i32): u32 {
  let cursor = getChildrenByFieldId(ptr, fieldId);
  let child = cursor.next();
  cursor.release();
  return child;
}

/**
 * Reverse-maps a `(parentType, childIndex, childType)` triple to its grammar `fieldId`
 * by scanning `type_fields` and `type_field_data` (returns `-1` if the child has no field name).
 */
export function getFieldIdForChild(type: u16, childIndex: u16, childType: u16, directOnly: i32): i32 {
  let tablePtr = changetype<usize>(type_fields);
  if (tablePtr < 4) return -1;
  let len = type_fields.length;
  if ((type as i32) < 0 || (type as i32) >= len) return -1;
  let offset = type_fields[type as i32];
  let dataTablePtr = changetype<usize>(type_field_data);
  let dataLen = type_field_data.length;
  if (dataTablePtr < 4 || offset == -1 || offset < 0 || offset >= dataLen) return -1;
  let fieldCount = type_field_data[offset];
  if (fieldCount <= 0 || fieldCount > 1000) return -1;
  let currentOffset = offset + 1;
  for (let i = 0; i < fieldCount; i++) {
    if (currentOffset + 1 >= dataLen) break;
    let currentFieldId = type_field_data[currentOffset];
    let indexCount = type_field_data[currentOffset + 1];
    if (indexCount <= 0 || indexCount > 1000) break;
    let idxPtr = currentOffset + 2;
    for (let j = 0; j < indexCount; j++) {
      if (idxPtr + 1 >= dataLen) break;
      let rawIdx = type_field_data[idxPtr];
      let expectedType = type_field_data[idxPtr + 1] as u16;
      let isSynthetic = (rawIdx & 0x8000) != 0;
      if (directOnly != 0 && isSynthetic) {
        idxPtr += 2;
        continue;
      }
      if (rawIdx == (childIndex as i32) || (rawIdx & 0x7FFF) == (childIndex as i32)) {
        if (childType == 0 || expectedType == 0 || expectedType == childType) {
          return currentFieldId;
        }
      }
      idxPtr += 2;
    }
    currentOffset += 2 + (indexCount * 2);
  }
  return -1;
}

/** Returns the direct (non-synthetic) `fieldId` for the child at `childIndex` of `type`, or `-1`. */
export function getDirectFieldIdForChild(type: u16, childIndex: u16, childType: u16): i32 {
  return getFieldIdForChild(type, childIndex, childType, 1);
}

// ---------------------------------------------------------------------------
// Parent-table cache. Nodes carry no parent pointers, so without a cache every
// getAncestors() call is an O(file size) DFS from the root. While a lint run is
// active (tree immutable) we build a node->parent open-addressing hash table
// once per root and answer ancestor queries in O(depth).
// ---------------------------------------------------------------------------
let ancestorCacheOn: boolean = false;
let ancestorCacheRoot: u32 = 0;
let ancestorTable: usize = 0; // entries of (key u32, parent u32)
let ancestorTableCap: u32 = 0; // power of two
let ancestorTableCount: u32 = 0;

/** Generation counter incremented on each lint pass to invalidate per-pass lint memo tables. */
export let lintRunGeneration: u32 = 0;

/** Enables or disables the $O(1)$ node-to-parent hash table used by `AncestorCursor` during lint runs. */
export function setAncestorCacheEnabled(on: boolean): void {
  ancestorCacheOn = on;
  ancestorCacheRoot = 0; // force rebuild on next use
  if (on) lintRunGeneration++; // invalidates per-run lint memo caches
}

function ancestorTableInsert(key: u32, parent: u32): void {
  let mask = ancestorTableCap - 1;
  let i = (key * 2654435761) & mask;
  while (true) {
    let k = load<u32>(ancestorTable + ((<usize>i) << 3));
    if (k == 0) {
      store<u32>(ancestorTable + ((<usize>i) << 3), key);
      store<u32>(ancestorTable + ((<usize>i) << 3) + 4, parent);
      ancestorTableCount++;
      return;
    }
    if (k == key) {
      store<u32>(ancestorTable + ((<usize>i) << 3) + 4, parent);
      return;
    }
    i = (i + 1) & mask;
  }
}

function ancestorTableLookup(key: u32): i64 {
  let mask = ancestorTableCap - 1;
  let i = (key * 2654435761) & mask;
  while (true) {
    let k = load<u32>(ancestorTable + ((<usize>i) << 3));
    if (k == 0) return -1;
    if (k == key) return <i64>load<u32>(ancestorTable + ((<usize>i) << 3) + 4);
    i = (i + 1) & mask;
  }
  return -1;
}

function ancestorTableGrow(): void {
  let oldTable = ancestorTable;
  let oldCap = ancestorTableCap;
  let newCap: u32 = oldCap == 0 ? 1 << 16 : oldCap << 1;
  ancestorTable = atomicChunkAlloc(newCap << 3);
  memory.fill(ancestorTable, 0, <usize>newCap << 3);
  ancestorTableCap = newCap;
  ancestorTableCount = 0;
  for (let j: u32 = 0; j < oldCap; j++) {
    let k = load<u32>(oldTable + ((<usize>j) << 3));
    if (k != 0) ancestorTableInsert(k, load<u32>(oldTable + ((<usize>j) << 3) + 4));
  }
  if (oldTable != 0) {
    atomicChunkFree(oldTable);
  }
}

function buildAncestorTable(rootNode: u32): void {
  if (ancestorTableCap == 0) ancestorTableGrow();
  else memory.fill(ancestorTable, 0, <usize>ancestorTableCap << 3);
  ancestorTableCount = 0;
  ancestorTableInsert(rootNode, 0xFFFFFFFF);
  let current = getNodeFirstChild(rootNode);
  if (current != 0) ancestorTableInsert(current, rootNode);
  let guard = 0;
  while (current != 0 && ++guard < 50000000) {
    if (ancestorTableCount * 2 > ancestorTableCap) ancestorTableGrow();
    let child = getNodeFirstChild(current);
    if (child != 0) {
      ancestorTableInsert(child, current);
      current = child;
      continue;
    }
    // climb until a sibling exists
    let n = current;
    let next: u32 = 0;
    while (n != 0 && n != rootNode) {
      let sib = getNodeNextSibling(n);
      let p = <u32>ancestorTableLookup(n);
      if (sib != 0) {
        ancestorTableInsert(sib, p);
        next = sib;
        break;
      }
      n = p;
    }
    current = next;
  }
  ancestorCacheRoot = rootNode;
}

/**
 * Pooled linear-memory cursor that iterates bottom-up over the ancestor chain
 * of a target CST node (optionally filtered by syntax type `filterType`).
 */
@unmanaged
export class AncestorCursor {
  /** Linear-memory pointer to the 4096-entry `u32` ancestor path buffer. */
  pathStack: usize; 
  /** Total number of ancestors recorded in `pathStack`. */
  pathLength: i32;
  /** Current read index in `pathStack` (iterates downward from `pathLength - 1` to `0`). */
  currentIndex: i32;
  /** True while checked out from `ancestorCursorPool`. */
  isActive: boolean;
  /** Syntax type filter (`0` or `0xFFFF` matches any ancestor type). */
  filterType: u16;
  /** Intrusive free-list link when pooled. */
  nextFree: usize;
  
  /** Populates `pathStack` with the ancestors of `targetNode` up to `rootNode`. */
  @inline init(targetNode: u32, stopAtType: u16, rootNode: u32): void {
     this.filterType = stopAtType;
     this.pathLength = 0;
     this.currentIndex = -1;
     this.isActive = true;
     
     if (targetNode == rootNode || rootNode == 0) return;

     if (globalCursorDepth >= 0 && cursorNodeStack[globalCursorDepth] == targetNode) {
       let depth = globalCursorDepth;
       if (depth > 128) depth = 128;
       let stack = this.pathStack;
       for (let d = 0; d < depth; d++) {
         store<u32>(stack + (d << 2), cursorNodeStack[d]);
       }
       this.pathLength = depth;
       this.currentIndex = depth - 1;
       return;
     }
     
     if (ancestorCacheOn) {
       // Rebuild only if rootNode is not already covered by the current table.
       if (ancestorCacheRoot == 0 || (ancestorCacheRoot != rootNode && ancestorTableLookup(rootNode) < 0)) {
         buildAncestorTable(rootNode);
       }
       let tmp = ancestorTableLookup(targetNode);
       if (tmp >= 0) {
         let depth = 0;
         let p = <u32>tmp;
         while (p != 0xFFFFFFFF && p != 0 && depth < 4096) {
           depth++;
           let up = ancestorTableLookup(p);
           if (up < 0) break;
           p = <u32>up;
         }
         let stk = this.pathStack;
         let idx = depth - 1;
         p = <u32>tmp;
         while (idx >= 0 && p != 0xFFFFFFFF && p != 0) {
           store<u32>(stk + (<usize>idx << 2), p);
           idx--;
           let up = ancestorTableLookup(p);
           if (up < 0) break;
           p = <u32>up;
         }
         if (rootNode != ancestorCacheRoot) {
           // Path must start at rootNode: drop everything above it.
           let k = 0;
           while (k < depth && load<u32>(stk + (<usize>k << 2)) != rootNode) k++;
           if (k >= depth) {
             depth = 0; // target is not under rootNode
           } else if (k > 0) {
             for (let m = k; m < depth; m++) {
               store<u32>(stk + (<usize>(m - k) << 2), load<u32>(stk + (<usize>m << 2)));
             }
             depth -= k;
           }
         }
         this.pathLength = depth;
         this.currentIndex = depth - 1;
       }
       return;
     }

     // Iterative DFS to find targetNode
     let stack = this.pathStack; 
     let stackDepth = 0;
     let current = rootNode;
     let iters = 0;
     
     while (current != 0 && ++iters < 2000000) {
         if (current == targetNode) {
             this.pathLength = stackDepth;
             this.currentIndex = stackDepth - 1;
             return;
         }
         let child = getNodeFirstChild(current);
         if (child != 0) {
             if (stackDepth < 4096) {
                 store<u32>(stack + (stackDepth << 2), current);
                 stackDepth++;
             }
             current = child;
             continue;
         }
         let sibling = getNodeNextSibling(current);
         if (sibling != 0) {
             current = sibling;
             continue;
         }
         let foundSibling = false;
         while (stackDepth > 0) {
             stackDepth--;
             let parent = load<u32>(stack + (stackDepth << 2));
             let psib = getNodeNextSibling(parent);
             if (psib != 0) {
                 current = psib;
                 foundSibling = true;
                 break;
             }
         }
         if (!foundSibling) current = 0;
     }
  }

  /** Returns true if another ancestor matching `filterType` exists along the path to `rootNode`. */
  @inline hasNext(): boolean {
      while (this.currentIndex >= 0) {
          let n = load<u32>(this.pathStack + (this.currentIndex << 2));
          if (this.filterType == 0xFFFF || this.filterType == 0 || getNodeType(n) == this.filterType) {
              return true;
          }
          this.currentIndex--;
      }
      return false;
   }
  
  /** Returns the next matching ancestor CST node pointer moving upward toward `rootNode`. */
  @inline next(): u32 {
     let n = load<u32>(this.pathStack + (this.currentIndex << 2));
     this.currentIndex--;
     return n;
  }

  /** Releases this cursor back to `ancestorCursorPool`. */
  @inline release(): void {
     if (!this.isActive) return;
     this.isActive = false;
     releaseAncestorCursor(this);
  }
}

let ancestorCursorPoolInitialized: boolean = false;
let ancestorCursorFreeHead: usize = 0;

function initAncestorCursorPool(): void {
  for (let i = 0; i < 16; i++) {
    let ptr = atomicChunkAlloc(offsetof<AncestorCursor>());
    let cursor = changetype<AncestorCursor>(ptr);
    cursor.isActive = false;
    cursor.pathStack = atomicChunkAlloc(4096 * 4) as usize;
    cursor.nextFree = ancestorCursorFreeHead;
    ancestorCursorFreeHead = ptr as usize;
  }
  ancestorCursorPoolInitialized = true;
}

/** Acquires and initializes an `AncestorCursor` walking upward from `node` to `rootNode`. */
export function getAncestors(node: u32, filterType: u16, rootNode: u32): AncestorCursor {
  if (!ancestorCursorPoolInitialized) initAncestorCursorPool();
  let cursor: AncestorCursor;
  if (ancestorCursorFreeHead != 0) {
    cursor = changetype<AncestorCursor>(ancestorCursorFreeHead);
    ancestorCursorFreeHead = cursor.nextFree;
    cursor.nextFree = 0;
  } else {
    let ptr = atomicChunkAlloc(offsetof<AncestorCursor>());
    cursor = changetype<AncestorCursor>(ptr);
    cursor.pathStack = atomicChunkAlloc(4096 * 4) as usize;
    cursor.nextFree = 0;
  }
  cursor.init(node, filterType, rootNode);
  return cursor;
}

/** Releases an `AncestorCursor` back into the free-list pool. */
export function releaseAncestorCursor(cursor: AncestorCursor): void {
  if (!ancestorCursorPoolInitialized) initAncestorCursorPool();
  cursor.nextFree = ancestorCursorFreeHead;
  ancestorCursorFreeHead = changetype<usize>(cursor);
}


/**
 * Pooled linear-memory cursor that performs an iterative pre-order DFS traversal
 * over all descendants of a subtree root, optionally filtering by `filterType`.
 */
@unmanaged
export class DescendantCursor {
  /** Linear-memory pointer to the 4096-entry `u32` DFS ancestor stack. */
  stack: u32;
  /** Current number of ancestor nodes pushed onto `stack`. */
  stackDepth: i32;
  /** Arena pointer to the descendant node currently under the cursor (`0` when finished). */
  current: u32;
  /** True while checked out from `descendantCursorPool`. */
  isActive: boolean;
  /** Syntax type filter (`0` or `0xFFFF` matches all descendant node types). */
  filterType: u16;
  /** Intrusive free-list link when pooled. */
  nextFree: usize;

  /** Initializes a pre-order descendant traversal starting at the first child of `root`. */
  @inline init(root: u32, filterType: u16): void {
     this.filterType = filterType;
     this.stackDepth = 0;
     this.current = getNodeFirstChild(root);
     this.isActive = true;
  }
  
  /** Advances until a descendant matching `filterType` is reached and returns true if found. */
  @inline hasNext(): boolean {
     while (this.current != 0) {
         if (this.filterType == 0xFFFF || this.filterType == 0 || getNodeType(this.current) == this.filterType) {
             return true;
         }
         this.advance();
     }
     return false;
  }
  
  /** Returns the current matching descendant CST node pointer and advances to the next node. */
  @inline next(): u32 {
     let n = this.current;
     this.advance();
     return n;
  }

  /** Steps `current` to the next node in pre-order DFS (`firstChild`, else `nextSibling`, else climb `stack`). */
  @inline advance(): void {
     let child = getNodeFirstChild(this.current);
     if (child != 0) {
         if (this.stackDepth < 4096) {
             store<u32>(this.stack + (this.stackDepth << 2), this.current);
             this.stackDepth++;
         }
         this.current = child;
         return;
     }
     let sibling = getNodeNextSibling(this.current);
     if (sibling != 0) {
         this.current = sibling;
         return;
     }
     while (this.stackDepth > 0) {
         this.stackDepth--;
         let parent = load<u32>(this.stack + (this.stackDepth << 2));
         let psib = getNodeNextSibling(parent);
         if (psib != 0) {
             this.current = psib;
             return;
         }
     }
     this.current = 0;
  }
  
  /** Releases this cursor back to `descendantCursorPool`. */
  @inline release(): void {
     if (!this.isActive) return;
     this.isActive = false;
     releaseDescendantCursor(this);
  }
}

let descendantCursorPoolInitialized: boolean = false;
let descendantCursorFreeHead: usize = 0;

function initDescendantCursorPool(): void {
  for (let i = 0; i < 16; i++) {
    let ptr = atomicChunkAlloc(offsetof<DescendantCursor>());
    let cursor = changetype<DescendantCursor>(ptr);
    cursor.isActive = false;
    cursor.stack = atomicChunkAlloc(4096 * 4);
    cursor.nextFree = descendantCursorFreeHead;
    descendantCursorFreeHead = ptr as usize;
  }
  descendantCursorPoolInitialized = true;
}

/** Acquires and initializes a pooled `DescendantCursor` rooted at `node`. */
export function getDescendants(node: u32, filterType: u16): DescendantCursor {
  if (!descendantCursorPoolInitialized) initDescendantCursorPool();
  let cursor: DescendantCursor;
  if (descendantCursorFreeHead != 0) {
    cursor = changetype<DescendantCursor>(descendantCursorFreeHead);
    descendantCursorFreeHead = cursor.nextFree;
    cursor.nextFree = 0;
  } else {
    let ptr = atomicChunkAlloc(offsetof<DescendantCursor>());
    cursor = changetype<DescendantCursor>(ptr);
    cursor.stack = atomicChunkAlloc(4096 * 4);
    cursor.nextFree = 0;
  }
  cursor.init(node, filterType);
  return cursor;
}

/** Releases a `DescendantCursor` back into the free-list pool. */
export function releaseDescendantCursor(cursor: DescendantCursor): void {
  if (!descendantCursorPoolInitialized) initDescendantCursorPool();
  cursor.nextFree = descendantCursorFreeHead;
  descendantCursorFreeHead = changetype<usize>(cursor);
}


/**
 * Pooled linear-memory cursor that iterates over the direct children of a CST node
 * via `firstChild` / `nextSibling` links.
 */
@unmanaged
export class SemanticCursor {
  /** Arena pointer to the next direct child node to yield (`0` when exhausted). */
  currentChild: u32;
  /** True while checked out from `semanticCursorPool`. */
  isActive: boolean;
  
  /** Initializes the cursor at the first direct child of `node`. */
  @inline init(node: u32): void {
     this.currentChild = getNodeFirstChild(node);
     this.isActive = true;
  }
  
  /** Returns true if `currentChild` is non-null. */
  @inline hasNext(): boolean {
     return this.currentChild != 0;
  }
  
  /** Returns `currentChild` and advances to `getNodeNextSibling(currentChild)`. */
  @inline next(): u32 {
     let c = this.currentChild;
     this.currentChild = getNodeNextSibling(c);
     return c;
  }
  
  /** Releases this cursor back to `semanticCursorPool`. */
  @inline release(): void {
     if (!this.isActive) return;
     this.isActive = false;
     releaseSemanticCursor(this);
  }
}

let semanticCursorPoolInitialized: boolean = false;
let semanticCursorPool: UnmanagedUint32Array = changetype<UnmanagedUint32Array>(0);
let semanticCursorPoolDepth: i32 = 0;

function initSemanticCursorPool(): void {
  semanticCursorPool = changetype<UnmanagedUint32Array>(atomicChunkAlloc(16 * 4));
  for (let i = 0; i < 16; i++) {
    let ptr = atomicChunkAlloc(offsetof<SemanticCursor>());
    let cursor = changetype<SemanticCursor>(ptr);
    cursor.isActive = false;
    semanticCursorPool[i] = ptr;
  }
  semanticCursorPoolDepth = 16;
  semanticCursorPoolInitialized = true;
}

export function getSemanticChildren(node: u32): SemanticCursor {
  if (!semanticCursorPoolInitialized) initSemanticCursorPool();
  let cursor: SemanticCursor;
  if (semanticCursorPoolDepth > 0) {
    semanticCursorPoolDepth--;
    cursor = changetype<SemanticCursor>(semanticCursorPool[semanticCursorPoolDepth]);
  } else {
    let ptr = atomicChunkAlloc(offsetof<SemanticCursor>());
    cursor = changetype<SemanticCursor>(ptr);
  }
  cursor.init(node);
  return cursor;
}

export function releaseSemanticCursor(cursor: SemanticCursor): void {
  if (!semanticCursorPoolInitialized) initSemanticCursorPool();
  if (semanticCursorPoolDepth < 16) {
    semanticCursorPool[semanticCursorPoolDepth] = changetype<u32>(cursor);
    semanticCursorPoolDepth++;
  }
}

export function getPathTokens(node: u32): DescendantCursor {
  // PathTokens is essentially a DescendantCursor filtering for all terminal nodes. 
  // In our engine, MAX_TERMINAL_ID defines terminals, but we can't easily filter by "isTerminal" 
  // inside DescendantCursor. We can let the user filter, or we can just yield all descendants.
  // We'll yield all descendants and let the caller handle it.
  return getDescendants(node, 0xFFFF);
}

