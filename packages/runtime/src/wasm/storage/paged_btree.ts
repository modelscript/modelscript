// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  atomicChunkAlloc,
  ChunkedUint32Array,
  createChunkedUint32Array,
} from "../core/array";
import { UnmanagedMap64, createMap64 } from "../core/hashmap";
import {
  PAGE_SIZE,
  MAX_ENTRIES_PER_LEAF,
  MAX_ENTRIES_PER_INTERNAL,
  PAGE_TYPE_LEAF,
  PAGE_TYPE_INTERNAL,
  TREE_SPO,
  TREE_POS,
  TREE_OSP,
  BTreePage,
} from "./btree_page";
import { BufferPool } from "./buffer_pool";

export * from "./btree_page";
export * from "./buffer_pool";
export * from "./paged_btree_exports";

/**
 * Paged 4KB Slotted B+Tree Triple Store in WebAssembly linear memory.
 * Features:
 *   1. Three covering B+Tree index permutations (SPO, POS, OSP) for O(log N + K) range scans on any pattern.
 *   2. Generation-Tagged Copy-on-Write (CoW) MVCC transactions with O(1) snapshot isolation and rollback.
 *   3. Epoch freelist page reclamation for bounded storage footprint across transactions.
 *   4. B+Tree deletion with empty leaf unlinking and root collapse.
 */
@unmanaged
export class PagedBTreeStore {
  bufferPool: BufferPool;
  rootPageId: u32;      // Mirror of spoRootPageId
  spoRootPageId: u32;
  posRootPageId: u32;
  ospRootPageId: u32;
  totalTriples: u32;

  // MVCC & Generation-Tagged CoW State
  currentTxId: u64;
  inTransaction: bool;
  committedTxId: u64;
  committedSpoRoot: u32;
  committedPosRoot: u32;
  committedOspRoot: u32;
  committedTotalTriples: u32;
  cowClonesCount: u32;

  // Active transaction shadow tracking & Epoch Freelist
  txShadowMap: UnmanagedMap64;
  txShadowedLogicIds: ChunkedUint32Array;
  txShadowPhysicalIds: ChunkedUint32Array;
  txAllocatedPages: ChunkedUint32Array;
  txRetireOnCommitPages: ChunkedUint32Array;
  freePages: ChunkedUint32Array;

  init(numFrames: u32 = 256): void {
    let bpPtr = atomicChunkAlloc(offsetof<BufferPool>()) as usize;
    this.bufferPool = changetype<BufferPool>(bpPtr);
    this.bufferPool.init(numFrames);

    this.currentTxId = 1;
    this.inTransaction = false;
    this.cowClonesCount = 0;

    this.txShadowMap = changetype<UnmanagedMap64>(createMap64(64));
    this.txShadowedLogicIds = createChunkedUint32Array(64);
    this.txShadowPhysicalIds = createChunkedUint32Array(64);
    this.txAllocatedPages = createChunkedUint32Array(64);
    this.txRetireOnCommitPages = createChunkedUint32Array(64);
    this.freePages = createChunkedUint32Array(64);

    // Create root leaf pages for SPO (Page 1), POS (Page 2), OSP (Page 3)
    this.spoRootPageId = this.bufferPool.allocateNewPage(PAGE_TYPE_LEAF, this.currentTxId);
    this.posRootPageId = this.bufferPool.allocateNewPage(PAGE_TYPE_LEAF, this.currentTxId);
    this.ospRootPageId = this.bufferPool.allocateNewPage(PAGE_TYPE_LEAF, this.currentTxId);
    this.rootPageId = this.spoRootPageId;
    this.totalTriples = 0;

    this.committedTxId = this.currentTxId;
    this.committedSpoRoot = this.spoRootPageId;
    this.committedPosRoot = this.posRootPageId;
    this.committedOspRoot = this.ospRootPageId;
    this.committedTotalTriples = 0;
  }

  @inline
  getTreeRoot(treeId: u8, committed: bool = false): u32 {
    if (committed && this.inTransaction) {
      if (treeId == TREE_SPO) return this.committedSpoRoot;
      if (treeId == TREE_POS) return this.committedPosRoot;
      return this.committedOspRoot;
    }
    if (treeId == TREE_SPO) return this.spoRootPageId;
    if (treeId == TREE_POS) return this.posRootPageId;
    return this.ospRootPageId;
  }

  @inline
  setTreeRoot(treeId: u8, newRootId: u32): void {
    if (treeId == TREE_SPO) {
      this.spoRootPageId = newRootId;
      this.rootPageId = newRootId;
    } else if (treeId == TREE_POS) {
      this.posRootPageId = newRootId;
    } else {
      this.ospRootPageId = newRootId;
    }
  }

  // ---------------------------------------------------------------------------
  // MVCC Transaction Lifecycle & Generation-Tagged Copy-on-Write
  // ---------------------------------------------------------------------------

  beginTransaction(): u64 {
    if (this.inTransaction) {
      return this.currentTxId;
    }
    this.bufferPool.flushAll();
    this.committedTxId = this.currentTxId;
    this.committedSpoRoot = this.spoRootPageId;
    this.committedPosRoot = this.posRootPageId;
    this.committedOspRoot = this.ospRootPageId;
    this.committedTotalTriples = this.totalTriples;

    this.currentTxId++;
    this.inTransaction = true;
    this.txShadowMap.clear();
    this.txShadowedLogicIds.clear();
    this.txShadowPhysicalIds.clear();
    this.txAllocatedPages.clear();
    this.txRetireOnCommitPages.clear();
    return this.currentTxId;
  }

  commitTransaction(): u32 {
    if (!this.inTransaction) return 0;
    this.bufferPool.flushAll();

    // Reclaim shadowed pre-transaction physical pages into the epoch freelist
    let shadowCount = this.txShadowPhysicalIds.length;
    for (let i: u32 = 0; i < shadowCount; i++) {
      let shadowId = this.txShadowPhysicalIds.get(i);
      this.freePages.push(shadowId);
    }

    // Reclaim any empty pages unlinked during delete() in this transaction
    let retireCount = this.txRetireOnCommitPages.length;
    for (let i: u32 = 0; i < retireCount; i++) {
      let retId = this.txRetireOnCommitPages.get(i);
      this.bufferPool.evictAndClearPage(retId);
      this.freePages.push(retId);
    }

    this.committedTxId = this.currentTxId;
    this.committedSpoRoot = this.spoRootPageId;
    this.committedPosRoot = this.posRootPageId;
    this.committedOspRoot = this.ospRootPageId;
    this.committedTotalTriples = this.totalTriples;
    this.rootPageId = this.spoRootPageId;

    this.txShadowMap.clear();
    this.txShadowedLogicIds.clear();
    this.txShadowPhysicalIds.clear();
    this.txAllocatedPages.clear();
    this.txRetireOnCommitPages.clear();
    this.inTransaction = false;
    return 1;
  }

  abortTransaction(): u32 {
    if (!this.inTransaction) return 0;

    // 1. Restore all CoW-shadowed pages from their untouched pre-transaction 4KB clones
    let shadowCount = this.txShadowedLogicIds.length;
    for (let i: u32 = 0; i < shadowCount; i++) {
      let logicId = this.txShadowedLogicIds.get(i);
      let shadowId = this.txShadowPhysicalIds.get(i);
      let shadowDiskPtr = this.bufferPool.getVirtualDiskPage(shadowId);
      if (shadowDiskPtr != 0) {
        this.bufferPool.overwritePage(logicId, shadowDiskPtr);
      }
      this.freePages.push(shadowId);
    }

    // 2. Reclaim all pages newly allocated during the aborted transaction
    let allocCount = this.txAllocatedPages.length;
    for (let i: u32 = 0; i < allocCount; i++) {
      let allocId = this.txAllocatedPages.get(i);
      this.bufferPool.evictAndClearPage(allocId);
      this.freePages.push(allocId);
    }

    // 3. Restore committed superblock state
    this.spoRootPageId = this.committedSpoRoot;
    this.posRootPageId = this.committedPosRoot;
    this.ospRootPageId = this.committedOspRoot;
    this.rootPageId = this.committedSpoRoot;
    this.totalTriples = this.committedTotalTriples;
    this.currentTxId = this.committedTxId;

    this.txShadowMap.clear();
    this.txShadowedLogicIds.clear();
    this.txShadowPhysicalIds.clear();
    this.txAllocatedPages.clear();
    this.txRetireOnCommitPages.clear();
    this.inTransaction = false;
    return 1;
  }

  @inline
  private _allocRawPageId(): u32 {
    if (this.freePages.length > 0) {
      return this.freePages.pop();
    }
    return this.bufferPool.nextAllocPageId++;
  }

  @inline
  private _allocTreePage(pageType: u16): u32 {
    let reuseId: u32 = 0;
    if (this.freePages.length > 0) {
      reuseId = this.freePages.pop();
    }
    let pageId = this.bufferPool.allocateNewPage(pageType, this.currentTxId, reuseId);
    if (this.inTransaction) {
      this.txAllocatedPages.push(pageId);
    }
    return pageId;
  }

  @inline
  private _retireTreePage(pageId: u32): void {
    if (pageId == 0) return;
    if (this.inTransaction) {
      this.txRetireOnCommitPages.push(pageId);
    } else {
      this.bufferPool.evictAndClearPage(pageId);
      this.freePages.push(pageId);
    }
  }

  /**
   * Generation-Tagged Copy-on-Write (CoW) page barrier.
   * Clones a page's pre-transaction 4KB buffer ONLY the first time it is dirtied
   * in `currentTxId` (`pageLsn < currentTxId`). Subsequent mutations in the same
   * transaction execute in-place with zero allocation or copy overhead.
   */
  @inline
  private _touchPage(pageId: u32, pagePtr: usize): void {
    let pageLsn = BTreePage.getLSN(pagePtr);
    if (pageLsn < this.currentTxId) {
      if (this.inTransaction && pageLsn > 0) {
        if (this.txShadowMap.get(pageId as u64) == 0) {
          let shadowPageId = this._allocRawPageId();
          let shadowDiskPtr = this.bufferPool.ensureVirtualDiskPage(shadowPageId);
          memory.copy(shadowDiskPtr, pagePtr, PAGE_SIZE);
          this.txShadowMap.set(pageId as u64, shadowPageId);
          this.txShadowedLogicIds.push(pageId);
          this.txShadowPhysicalIds.push(shadowPageId);
          this.cowClonesCount++;
        }
      }
      BTreePage.setLSN(pagePtr, this.currentTxId);
    }
    this.bufferPool.markDirty(pageId);
  }

  @inline
  private _fetchPageForRead(pageId: u32, committedSnapshot: bool): usize {
    if (committedSnapshot && this.inTransaction) {
      let shadowId = this.txShadowMap.get(pageId as u64);
      if (shadowId != 0) {
        let shadowPtr = this.bufferPool.getVirtualDiskPage(shadowId);
        if (shadowPtr != 0) return shadowPtr;
      }
    }
    return this.bufferPool.fetchPage(pageId);
  }

  // ---------------------------------------------------------------------------
  // Public Triple Store Operations (Insert, Delete, Find, Snapshot Find)
  // ---------------------------------------------------------------------------

  /**
   * Inserts an asserted or inferred triple into all three covering B+Trees (SPO, POS, OSP).
   */
  insert(s: u32, p: u32, o: u32, axiomType: u16 = 0, flags: u16 = 0): u32 {
    let status = this._insertIntoTree(TREE_SPO, s, p, o, axiomType, flags);
    this._insertIntoTree(TREE_POS, p, o, s, axiomType, flags);
    this._insertIntoTree(TREE_OSP, o, s, p, axiomType, flags);

    if (status == 1) {
      this.totalTriples++;
      if (!this.inTransaction) {
        this.committedTotalTriples = this.totalTriples;
        this.committedSpoRoot = this.spoRootPageId;
        this.committedPosRoot = this.posRootPageId;
        this.committedOspRoot = this.ospRootPageId;
      }
    }
    return 1;
  }

  /**
   * Deletes a triple (s, p, o) from all three covering B+Trees (SPO, POS, OSP).
   * Returns 1 if the triple existed and was deleted, 0 otherwise.
   */
  delete(s: u32, p: u32, o: u32): u32 {
    let deletedSpo = this._deleteFromTree(TREE_SPO, s, p, o);
    if (deletedSpo == 0) return 0;

    this._deleteFromTree(TREE_POS, p, o, s);
    this._deleteFromTree(TREE_OSP, o, s, p);

    if (this.totalTriples > 0) {
      this.totalTriples--;
    }
    if (!this.inTransaction) {
      this.committedTotalTriples = this.totalTriples;
      this.committedSpoRoot = this.spoRootPageId;
      this.committedPosRoot = this.posRootPageId;
      this.committedOspRoot = this.ospRootPageId;
    }
    return 1;
  }

  /**
   * Finds matching triples in the optimal B+Tree index (SPO, POS, or OSP) and writes them to outBuffer.
   * Wildcards are represented by 0 or 0xffffffff.
   */
  find(s: u32, p: u32, o: u32, outBuffer: ChunkedUint32Array): u32 {
    return this._findInternal(s, p, o, outBuffer, false);
  }

  /**
   * Finds matching triples against the last committed MVCC snapshot, isolated from uncommitted writes.
   */
  findCommitted(s: u32, p: u32, o: u32, outBuffer: ChunkedUint32Array): u32 {
    return this._findInternal(s, p, o, outBuffer, true);
  }

  /**
   * Executes an O(log N + K) B+Tree range scan on TREE_POS for a bound predicate `p`
   * and object NodeId in the closed unsigned interval `[minObj, maxObj]`.
   * Enables direct index range pushdown for inline numeric literals (`FILTER(?v >= a && ?v <= b)`).
   */
  findObjectRange(p: u32, minObj: u32, maxObj: u32, outBuffer: ChunkedUint32Array): u32 {
    if (p == 0 || minObj > maxObj) return 0;

    let rootId = this.getTreeRoot(TREE_POS, false);
    let currPageId = this._findLeafPageForRead(rootId, p, minObj, 0, false);
    let matchCount: u32 = 0;
    let isFirstLeaf: bool = true;

    while (currPageId != 0) {
      let pagePtr = this._fetchPageForRead(currPageId, false);
      this.bufferPool.pinPage(currPageId);
      let count = BTreePage.getItemCount(pagePtr) as u32;

      let startIdx: u32 = 0;
      if (isFirstLeaf && count > 0) {
        let bs = BTreePage.binarySearch(pagePtr, p, minObj, 0);
        startIdx = bs >= 0 ? (bs as u32) : ((~bs) as u32);
      }
      isFirstLeaf = false;

      let exhausted: bool = false;
      for (let i: u32 = startIdx; i < count; i++) {
        let ek1 = BTreePage.getEntryS(pagePtr, i); // predicate in TREE_POS
        let ek2 = BTreePage.getEntryP(pagePtr, i); // object in TREE_POS
        if (ek1 != p || ek2 > maxObj) {
          exhausted = true;
          break;
        }
        if (ek2 >= minObj) {
          let ek3 = BTreePage.getEntryO(pagePtr, i); // subject in TREE_POS
          let aType = BTreePage.getEntryType(pagePtr, i) as u32;
          let flags = BTreePage.getEntryFlags(pagePtr, i) as u32;
          outBuffer.push(ek3); // subject
          outBuffer.push(ek1); // predicate
          outBuffer.push(ek2); // object
          outBuffer.push(aType);
          outBuffer.push(flags);
          matchCount++;
        }
      }

      let nextPage = BTreePage.getNextPage(pagePtr);
      this.bufferPool.unpinPage(currPageId);
      if (exhausted) break;
      currPageId = nextPage;
    }

    return matchCount;
  }

  private _findInternal(
    s: u32,
    p: u32,
    o: u32,
    outBuffer: ChunkedUint32Array,
    committedSnapshot: bool,
  ): u32 {
    let sWild = s == 0 || s == 0xffffffff;
    let pWild = p == 0 || p == 0xffffffff;
    let oWild = o == 0 || o == 0xffffffff;

    // Select the optimal covering index permutation so every bound pattern
    // executes as a contiguous prefix range scan in O(log N + K):
    //   1. (S, P, O), (S, P, ?), (S, ?, ?) -> TREE_SPO (k1=S, k2=P, k3=O)
    //   2. (S, ?, O)                       -> TREE_OSP (k1=O, k2=S)
    //   3. (?, P, O), (?, P, ?)            -> TREE_POS (k1=P, k2=O)
    //   4. (?, ?, O)                       -> TREE_OSP (k1=O)
    //   5. (?, ?, ?)                       -> TREE_SPO full leaf scan
    let treeId: u8 = TREE_SPO;
    let b1: u32 = 0;
    let b1Bound: bool = false;
    let b2: u32 = 0;
    let b2Bound: bool = false;
    let b3: u32 = 0;
    let b3Bound: bool = false;

    if (!sWild) {
      if (pWild && !oWild) {
        // Pattern (S, ?, O) is a contiguous 2-key prefix (O, S) inOSP!
        treeId = TREE_OSP;
        b1 = o;
        b1Bound = true;
        b2 = s;
        b2Bound = true;
      } else {
        // Patterns (S, P, O), (S, P, ?), (S, ?, ?) use SPO
        treeId = TREE_SPO;
        b1 = s;
        b1Bound = true;
        if (!pWild) {
          b2 = p;
          b2Bound = true;
          if (!oWild) {
            b3 = o;
            b3Bound = true;
          }
        }
      }
    } else if (!pWild) {
      // Patterns (?, P, O) and (?, P, ?) use POS
      treeId = TREE_POS;
      b1 = p;
      b1Bound = true;
      if (!oWild) {
        b2 = o;
        b2Bound = true;
      }
    } else if (!oWild) {
      // Pattern (?, ?, O) uses OSP
      treeId = TREE_OSP;
      b1 = o;
      b1Bound = true;
    }

    let rootId = this.getTreeRoot(treeId, committedSnapshot);
    let currPageId: u32 = 0;

    if (!b1Bound) {
      // Unbound full scan: descend to leftmost leaf of SPO
      let currId = rootId;
      while (currId != 0) {
        let pagePtr = this._fetchPageForRead(currId, committedSnapshot);
        if (BTreePage.getPageType(pagePtr) == PAGE_TYPE_LEAF) {
          currPageId = currId;
          break;
        }
        currId = BTreePage.getPrevPage(pagePtr);
      }
    } else {
      currPageId = this._findLeafPageForRead(
        rootId,
        b1,
        b2Bound ? b2 : 0,
        b3Bound ? b3 : 0,
        committedSnapshot,
      );
    }

    let matchCount: u32 = 0;
    let isFirstLeaf: bool = true;

    while (currPageId != 0) {
      let pagePtr = this._fetchPageForRead(currPageId, committedSnapshot);
      if (!committedSnapshot) {
        this.bufferPool.pinPage(currPageId);
      }
      let count = BTreePage.getItemCount(pagePtr) as u32;

      let startIdx: u32 = 0;
      if (isFirstLeaf && b1Bound && count > 0) {
        let bs = BTreePage.binarySearch(pagePtr, b1, b2Bound ? b2 : 0, b3Bound ? b3 : 0);
        startIdx = bs >= 0 ? (bs as u32) : ((~bs) as u32);
      }
      isFirstLeaf = false;

      for (let i: u32 = startIdx; i < count; i++) {
        let ek1 = BTreePage.getEntryS(pagePtr, i);
        let ek2 = BTreePage.getEntryP(pagePtr, i);
        let ek3 = BTreePage.getEntryO(pagePtr, i);

        if (b1Bound) {
          if (ek1 > b1) {
            if (!committedSnapshot) this.bufferPool.unpinPage(currPageId);
            return matchCount;
          }
          if (ek1 < b1) continue;

          if (b2Bound) {
            if (ek2 > b2) {
              if (!committedSnapshot) this.bufferPool.unpinPage(currPageId);
              return matchCount;
            }
            if (ek2 < b2) continue;

            if (b3Bound) {
              if (ek3 > b3) {
                if (!committedSnapshot) this.bufferPool.unpinPage(currPageId);
                return matchCount;
              }
              if (ek3 < b3) continue;
            }
          }
        }

        // Unpack (s, p, o) from permutation (ek1, ek2, ek3)
        let outS: u32;
        let outP: u32;
        let outO: u32;
        if (treeId == TREE_SPO) {
          outS = ek1;
          outP = ek2;
          outO = ek3;
        } else if (treeId == TREE_POS) {
          outP = ek1;
          outO = ek2;
          outS = ek3;
        } else {
          outO = ek1;
          outS = ek2;
          outP = ek3;
        }

        outBuffer.push(outS);
        outBuffer.push(outP);
        outBuffer.push(outO);
        outBuffer.push(BTreePage.getEntryType(pagePtr, i) as u32);
        outBuffer.push(BTreePage.getEntryFlags(pagePtr, i) as u32);
        matchCount++;
      }

      let next = BTreePage.getNextPage(pagePtr);
      if (!committedSnapshot) {
        this.bufferPool.unpinPage(currPageId);
      }
      currPageId = next;
    }

    return matchCount;
  }

  // ---------------------------------------------------------------------------
  // Internal Per-Tree Insert, Delete, Traversal & Node Splitting
  // ---------------------------------------------------------------------------

  /**
   * Inserts (k1, k2, k3, axiomType, flags) into the specified B+Tree index.
   * Returns 1 if newly inserted, 2 if updated existing entry.
   */
  private _insertIntoTree(
    treeId: u8,
    k1: u32,
    k2: u32,
    k3: u32,
    axiomType: u16,
    flags: u16,
  ): u32 {
    let rootId = this.getTreeRoot(treeId, false);
    let leafPageId = this._findLeafPage(rootId, k1, k2, k3);
    let leafPtr = this.bufferPool.fetchPage(leafPageId);
    this.bufferPool.pinPage(leafPageId);

    let idx = BTreePage.binarySearch(leafPtr, k1, k2, k3);
    if (idx >= 0) {
      // Entry already present: update axiomType and flags
      this._touchPage(leafPageId, leafPtr);
      BTreePage.setEntryType(leafPtr, idx as u32, axiomType);
      BTreePage.setEntryFlags(leafPtr, idx as u32, flags);
      this.bufferPool.unpinPage(leafPageId);
      return 2;
    }

    let insertIdx = (~idx) as u32;
    let count = BTreePage.getItemCount(leafPtr);

    if ((count as u32) < MAX_ENTRIES_PER_LEAF) {
      this._touchPage(leafPageId, leafPtr);
      for (let i = (count as u32); i > insertIdx; i--) {
        let srcOffset = BTreePage.getEntryOffset(i - 1);
        let dstOffset = BTreePage.getEntryOffset(i);
        memory.copy(leafPtr + dstOffset, leafPtr + srcOffset, ENTRY_SIZE);
      }

      BTreePage.setEntryS(leafPtr, insertIdx, k1);
      BTreePage.setEntryP(leafPtr, insertIdx, k2);
      BTreePage.setEntryO(leafPtr, insertIdx, k3);
      BTreePage.setEntryType(leafPtr, insertIdx, axiomType);
      BTreePage.setEntryFlags(leafPtr, insertIdx, flags);
      BTreePage.setItemCount(leafPtr, count + 1);

      this.bufferPool.unpinPage(leafPageId);
      return 1;
    }

    // Leaf page is full: split leaf page
    this._splitLeafPage(treeId, leafPageId, leafPtr, k1, k2, k3, axiomType, flags);
    this.bufferPool.unpinPage(leafPageId);
    return 1;
  }

  /**
   * Deletes (k1, k2, k3) from the specified B+Tree index.
   * Returns 1 if found and removed, 0 otherwise.
   */
  private _deleteFromTree(treeId: u8, k1: u32, k2: u32, k3: u32): u32 {
    let rootId = this.getTreeRoot(treeId, false);
    let leafPageId = this._findLeafPage(rootId, k1, k2, k3);
    let leafPtr = this.bufferPool.fetchPage(leafPageId);
    this.bufferPool.pinPage(leafPageId);

    let idx = BTreePage.binarySearch(leafPtr, k1, k2, k3);
    if (idx < 0) {
      this.bufferPool.unpinPage(leafPageId);
      return 0;
    }

    this._touchPage(leafPageId, leafPtr);
    let count = BTreePage.getItemCount(leafPtr) as u32;
    let delIdx = idx as u32;

    for (let i = delIdx; i + 1 < count; i++) {
      let srcOffset = BTreePage.getEntryOffset(i + 1);
      let dstOffset = BTreePage.getEntryOffset(i);
      memory.copy(leafPtr + dstOffset, leafPtr + srcOffset, ENTRY_SIZE);
    }

    let newCount = (count - 1) as u16;
    BTreePage.setItemCount(leafPtr, newCount);

    // Handle empty non-root leaf page by unlinking from parent and sibling chain
    if (newCount == 0 && leafPageId != rootId) {
      let parentId = BTreePage.getParentPage(leafPtr);
      if (parentId != 0) {
        let parentPtr = this.bufferPool.fetchPage(parentId);
        this.bufferPool.pinPage(parentId);
        let pCount = BTreePage.getItemCount(parentPtr) as u32;

        // Only unlink if parent has at least 1 pivot entry (so >= 2 children exist before removal)
        if (pCount >= 1) {
          let removedFromParent = false;
          if (BTreePage.getPrevPage(parentPtr) == leafPageId) {
            this._touchPage(parentId, parentPtr);
            let newChild0 = BTreePage.getChildPageId(parentPtr, 0);
            BTreePage.setPrevPage(parentPtr, newChild0);
            for (let i: u32 = 0; i + 1 < pCount; i++) {
              memory.copy(
                parentPtr + BTreePage.getEntryOffset(i),
                parentPtr + BTreePage.getEntryOffset(i + 1),
                ENTRY_SIZE,
              );
            }
            BTreePage.setItemCount(parentPtr, (pCount - 1) as u16);
            removedFromParent = true;
          } else {
            for (let i: u32 = 0; i < pCount; i++) {
              if (BTreePage.getChildPageId(parentPtr, i) == leafPageId) {
                this._touchPage(parentId, parentPtr);
                for (let j: u32 = i; j + 1 < pCount; j++) {
                  memory.copy(
                    parentPtr + BTreePage.getEntryOffset(j),
                    parentPtr + BTreePage.getEntryOffset(j + 1),
                    ENTRY_SIZE,
                  );
                }
                BTreePage.setItemCount(parentPtr, (pCount - 1) as u16);
                removedFromParent = true;
                break;
              }
            }
          }

          if (removedFromParent) {
            // Unlink leaf from doubly-linked leaf chain
            let prevId = BTreePage.getPrevPage(leafPtr);
            let nextId = BTreePage.getNextPage(leafPtr);
            if (prevId != 0) {
              let prevPtr = this.bufferPool.fetchPage(prevId);
              this.bufferPool.pinPage(prevId);
              this._touchPage(prevId, prevPtr);
              BTreePage.setNextPage(prevPtr, nextId);
              this.bufferPool.unpinPage(prevId);
            }
            if (nextId != 0) {
              let nextPtr = this.bufferPool.fetchPage(nextId);
              this.bufferPool.pinPage(nextId);
              this._touchPage(nextId, nextPtr);
              BTreePage.setPrevPage(nextPtr, prevId);
              this.bufferPool.unpinPage(nextId);
            }

            // If parent is root and now has 0 pivot keys (only prevPage child left), collapse root
            if (parentId == rootId && BTreePage.getItemCount(parentPtr) == 0) {
              let soleChildId = BTreePage.getPrevPage(parentPtr);
              if (soleChildId != 0) {
                let soleChildPtr = this.bufferPool.fetchPage(soleChildId);
                this._touchPage(soleChildId, soleChildPtr);
                BTreePage.setParentPage(soleChildPtr, 0);
                this.setTreeRoot(treeId, soleChildId);
                this.bufferPool.unpinPage(parentId);
                this._retireTreePage(parentId);
                this.bufferPool.unpinPage(leafPageId);
                this._retireTreePage(leafPageId);
                return 1;
              }
            }

            this.bufferPool.unpinPage(parentId);
            this.bufferPool.unpinPage(leafPageId);
            this._retireTreePage(leafPageId);
            return 1;
          }
        }
        this.bufferPool.unpinPage(parentId);
      }
    }

    this.bufferPool.unpinPage(leafPageId);
    return 1;
  }

  private _findLeafPage(pageId: u32, k1: u32, k2: u32, k3: u32): u32 {
    let currId = pageId;

    while (currId != 0) {
      let pagePtr = this.bufferPool.fetchPage(currId);
      let pType = BTreePage.getPageType(pagePtr);

      if (pType == PAGE_TYPE_LEAF) {
        return currId;
      }

      let idx = BTreePage.binarySearch(pagePtr, k1, k2, k3);
      if (idx >= 0) {
        currId = BTreePage.getChildPageId(pagePtr, idx as u32);
      } else {
        let insertIdx = (~idx) as u32;
        if (insertIdx == 0) {
          currId = BTreePage.getPrevPage(pagePtr);
        } else {
          currId = BTreePage.getChildPageId(pagePtr, insertIdx - 1);
        }
      }
    }

    return pageId;
  }

  private _findLeafPageForRead(
    pageId: u32,
    k1: u32,
    k2: u32,
    k3: u32,
    committedSnapshot: bool,
  ): u32 {
    let currId = pageId;

    while (currId != 0) {
      let pagePtr = this._fetchPageForRead(currId, committedSnapshot);
      let pType = BTreePage.getPageType(pagePtr);

      if (pType == PAGE_TYPE_LEAF) {
        return currId;
      }

      let idx = BTreePage.binarySearch(pagePtr, k1, k2, k3);
      if (idx >= 0) {
        currId = BTreePage.getChildPageId(pagePtr, idx as u32);
      } else {
        let insertIdx = (~idx) as u32;
        if (insertIdx == 0) {
          currId = BTreePage.getPrevPage(pagePtr);
        } else {
          currId = BTreePage.getChildPageId(pagePtr, insertIdx - 1);
        }
      }
    }

    return pageId;
  }

  private _splitLeafPage(
    treeId: u8,
    leafPageId: u32,
    leafPtr: usize,
    k1: u32,
    k2: u32,
    k3: u32,
    axiomType: u16,
    flags: u16,
  ): void {
    this._touchPage(leafPageId, leafPtr);

    let newLeafId = this._allocTreePage(PAGE_TYPE_LEAF);
    this.bufferPool.pinPage(newLeafId);
    let newLeafPtr = this.bufferPool.fetchPage(newLeafId);
    BTreePage.setParentPage(newLeafPtr, BTreePage.getParentPage(leafPtr));

    let oldCount = BTreePage.getItemCount(leafPtr);
    let mid = oldCount >> 1;

    // Copy upper half (from mid to oldCount) to new leaf
    let newCount: u16 = 0;
    for (let i = mid; i < oldCount; i++) {
      let srcOffset = BTreePage.getEntryOffset(i as u32);
      let dstOffset = BTreePage.getEntryOffset(newCount as u32);
      memory.copy(newLeafPtr + dstOffset, leafPtr + srcOffset, ENTRY_SIZE);
      newCount++;
    }

    BTreePage.setItemCount(leafPtr, mid);
    BTreePage.setItemCount(newLeafPtr, newCount);

    // Update doubly-linked leaf pointers
    let oldNext = BTreePage.getNextPage(leafPtr);
    BTreePage.setNextPage(leafPtr, newLeafId);
    BTreePage.setPrevPage(newLeafPtr, leafPageId);
    BTreePage.setNextPage(newLeafPtr, oldNext);
    if (oldNext != 0) {
      let nextPtr = this.bufferPool.fetchPage(oldNext);
      this.bufferPool.pinPage(oldNext);
      this._touchPage(oldNext, nextPtr);
      BTreePage.setPrevPage(nextPtr, newLeafId);
      this.bufferPool.unpinPage(oldNext);
    }

    // Insert pending triple into appropriate split leaf
    let firstNewK1 = BTreePage.getEntryS(newLeafPtr, 0);
    let firstNewK2 = BTreePage.getEntryP(newLeafPtr, 0);
    let firstNewK3 = BTreePage.getEntryO(newLeafPtr, 0);

    let goLeft =
      k1 < firstNewK1 ||
      (k1 == firstNewK1 && k2 < firstNewK2) ||
      (k1 == firstNewK1 && k2 == firstNewK2 && k3 < firstNewK3);
    let targetPageId = goLeft ? leafPageId : newLeafId;

    let targetPtr = this.bufferPool.fetchPage(targetPageId);
    let tIdx = BTreePage.binarySearch(targetPtr, k1, k2, k3);
    let insertIdx = (~tIdx) as u32;
    let tCount = BTreePage.getItemCount(targetPtr);

    for (let i = (tCount as u32); i > insertIdx; i--) {
      let srcOffset = BTreePage.getEntryOffset(i - 1);
      let dstOffset = BTreePage.getEntryOffset(i);
      memory.copy(targetPtr + dstOffset, targetPtr + srcOffset, ENTRY_SIZE);
    }
    BTreePage.setEntryS(targetPtr, insertIdx, k1);
    BTreePage.setEntryP(targetPtr, insertIdx, k2);
    BTreePage.setEntryO(targetPtr, insertIdx, k3);
    BTreePage.setEntryType(targetPtr, insertIdx, axiomType);
    BTreePage.setEntryFlags(targetPtr, insertIdx, flags);
    BTreePage.setItemCount(targetPtr, tCount + 1);

    this.bufferPool.markDirty(leafPageId);
    this.bufferPool.markDirty(newLeafId);

    // Promote first key of right leaf into parent
    let pivotK1 = BTreePage.getEntryS(newLeafPtr, 0);
    let pivotK2 = BTreePage.getEntryP(newLeafPtr, 0);
    let pivotK3 = BTreePage.getEntryO(newLeafPtr, 0);
    this._insertIntoParent(treeId, leafPageId, pivotK1, pivotK2, pivotK3, newLeafId);

    this.bufferPool.unpinPage(newLeafId);
  }

  private _insertIntoParent(
    treeId: u8,
    leftPageId: u32,
    pivotK1: u32,
    pivotK2: u32,
    pivotK3: u32,
    rightPageId: u32,
  ): void {
    let leftPtr = this.bufferPool.fetchPage(leftPageId);
    let parentId = BTreePage.getParentPage(leftPtr);

    if (parentId == 0) {
      // Left was root: allocate new internal root for this tree
      let newRootId = this._allocTreePage(PAGE_TYPE_INTERNAL);
      this.bufferPool.pinPage(newRootId);
      let newRootPtr = this.bufferPool.fetchPage(newRootId);

      BTreePage.setEntryS(newRootPtr, 0, pivotK1);
      BTreePage.setEntryP(newRootPtr, 0, pivotK2);
      BTreePage.setEntryO(newRootPtr, 0, pivotK3);
      BTreePage.setPrevPage(newRootPtr, leftPageId); // child 0
      BTreePage.setChildPageId(newRootPtr, 0, rightPageId); // child 1
      BTreePage.setItemCount(newRootPtr, 1);

      this._touchPage(leftPageId, leftPtr);
      BTreePage.setParentPage(leftPtr, newRootId);
      let rightPtr = this.bufferPool.fetchPage(rightPageId);
      this._touchPage(rightPageId, rightPtr);
      BTreePage.setParentPage(rightPtr, newRootId);

      this.setTreeRoot(treeId, newRootId);
      this.bufferPool.markDirty(newRootId);
      this.bufferPool.unpinPage(newRootId);
      return;
    }

    // Insert into existing parent
    let parentPtr = this.bufferPool.fetchPage(parentId);
    this.bufferPool.pinPage(parentId);
    let count = BTreePage.getItemCount(parentPtr) as u32;

    if (count < MAX_ENTRIES_PER_INTERNAL) {
      this._touchPage(parentId, parentPtr);
      let idx = BTreePage.binarySearch(parentPtr, pivotK1, pivotK2, pivotK3);
      let insIdx = (idx >= 0 ? idx + 1 : ~idx) as u32;

      for (let i = count; i > insIdx; i--) {
        let srcOffset = BTreePage.getEntryOffset(i - 1);
        let dstOffset = BTreePage.getEntryOffset(i);
        memory.copy(parentPtr + dstOffset, parentPtr + srcOffset, ENTRY_SIZE);
      }

      BTreePage.setEntryS(parentPtr, insIdx, pivotK1);
      BTreePage.setEntryP(parentPtr, insIdx, pivotK2);
      BTreePage.setEntryO(parentPtr, insIdx, pivotK3);
      BTreePage.setChildPageId(parentPtr, insIdx, rightPageId);
      BTreePage.setItemCount(parentPtr, (count + 1) as u16);

      let rightPtr = this.bufferPool.fetchPage(rightPageId);
      this._touchPage(rightPageId, rightPtr);
      BTreePage.setParentPage(rightPtr, parentId);

      this.bufferPool.unpinPage(parentId);
      return;
    }

    // Parent is full: split internal node
    this._splitInternalPage(treeId, parentId, parentPtr, pivotK1, pivotK2, pivotK3, rightPageId);
    this.bufferPool.unpinPage(parentId);
  }

  private _splitInternalPage(
    treeId: u8,
    parentPageId: u32,
    parentPtr: usize,
    pivotK1: u32,
    pivotK2: u32,
    pivotK3: u32,
    rightChildId: u32,
  ): void {
    this._touchPage(parentPageId, parentPtr);

    let newInternalId = this._allocTreePage(PAGE_TYPE_INTERNAL);
    this.bufferPool.pinPage(newInternalId);
    let newInternalPtr = this.bufferPool.fetchPage(newInternalId);
    BTreePage.setParentPage(newInternalPtr, BTreePage.getParentPage(parentPtr));

    let count = BTreePage.getItemCount(parentPtr) as u32;
    let mid = count >> 1;

    let promotedK1 = BTreePage.getEntryS(parentPtr, mid);
    let promotedK2 = BTreePage.getEntryP(parentPtr, mid);
    let promotedK3 = BTreePage.getEntryO(parentPtr, mid);
    let newChild0 = BTreePage.getChildPageId(parentPtr, mid);
    BTreePage.setPrevPage(newInternalPtr, newChild0);

    let newCount: u16 = 0;
    for (let i = mid + 1; i < count; i++) {
      let srcOffset = BTreePage.getEntryOffset(i);
      let dstOffset = BTreePage.getEntryOffset(newCount as u32);
      memory.copy(newInternalPtr + dstOffset, parentPtr + srcOffset, ENTRY_SIZE);
      let cId = BTreePage.getChildPageId(newInternalPtr, newCount as u32);
      let cPtr = this.bufferPool.fetchPage(cId);
      this.bufferPool.pinPage(cId);
      this._touchPage(cId, cPtr);
      BTreePage.setParentPage(cPtr, newInternalId);
      this.bufferPool.unpinPage(cId);
      newCount++;
    }

    let c0Ptr = this.bufferPool.fetchPage(newChild0);
    this.bufferPool.pinPage(newChild0);
    this._touchPage(newChild0, c0Ptr);
    BTreePage.setParentPage(c0Ptr, newInternalId);
    this.bufferPool.unpinPage(newChild0);

    BTreePage.setItemCount(parentPtr, mid as u16);
    BTreePage.setItemCount(newInternalPtr, newCount);

    let isLeft =
      pivotK1 < promotedK1 ||
      (pivotK1 == promotedK1 && pivotK2 < promotedK2) ||
      (pivotK1 == promotedK1 && pivotK2 == promotedK2 && pivotK3 < promotedK3);
    let targetPageId = isLeft ? parentPageId : newInternalId;
    let targetPtr = isLeft ? parentPtr : newInternalPtr;
    let tCount = BTreePage.getItemCount(targetPtr) as u32;
    let idx = BTreePage.binarySearch(targetPtr, pivotK1, pivotK2, pivotK3);
    let insIdx = (idx >= 0 ? idx + 1 : ~idx) as u32;

    for (let i = tCount; i > insIdx; i--) {
      let srcOffset = BTreePage.getEntryOffset(i - 1);
      let dstOffset = BTreePage.getEntryOffset(i);
      memory.copy(targetPtr + dstOffset, targetPtr + srcOffset, ENTRY_SIZE);
    }
    BTreePage.setEntryS(targetPtr, insIdx, pivotK1);
    BTreePage.setEntryP(targetPtr, insIdx, pivotK2);
    BTreePage.setEntryO(targetPtr, insIdx, pivotK3);
    BTreePage.setChildPageId(targetPtr, insIdx, rightChildId);
    BTreePage.setItemCount(targetPtr, (tCount + 1) as u16);

    let rcPtr = this.bufferPool.fetchPage(rightChildId);
    this.bufferPool.pinPage(rightChildId);
    this._touchPage(rightChildId, rcPtr);
    BTreePage.setParentPage(rcPtr, targetPageId);
    this.bufferPool.unpinPage(rightChildId);

    this.bufferPool.markDirty(parentPageId);
    this.bufferPool.markDirty(newInternalId);
    this.bufferPool.unpinPage(newInternalId);

    this._insertIntoParent(
      treeId,
      parentPageId,
      promotedK1,
      promotedK2,
      promotedK3,
      newInternalId,
    );
  }

  // ---------------------------------------------------------------------------
  // Prefix-Compressed Slotted Leaf Inspection & Worst-Case Optimal Join (WCOJ)
  // ---------------------------------------------------------------------------

  /**
   * Computes the total byte size of all active pages if leaf pages are serialized
   * using shared (k1, k2) Prefix Run-Length Compression.
   */
  getPrefixCompressedSize(): u32 {
    let maxPageId = this.bufferPool.nextAllocPageId;
    let totalBytes: u32 = 0;
    let scratchPtr = this.bufferPool.exchangeBuffer;

    for (let pageId: u32 = 1; pageId < maxPageId; pageId++) {
      let pagePtr = this.bufferPool.fetchPage(pageId);
      if (pagePtr == 0) continue;
      let itemCount = BTreePage.getItemCount(pagePtr);
      if (itemCount == 0 && pageId > 3) continue;
      let pType = BTreePage.getPageType(pagePtr);
      if (pType == PAGE_TYPE_LEAF) {
        totalBytes += BTreePage.compressPagePrefixRuns(pagePtr, scratchPtr);
      } else {
        totalBytes += PAGE_HEADER_SIZE + (itemCount as u32) * ENTRY_SIZE;
      }
    }
    return totalBytes;
  }

  /**
   * Worst-Case Optimal Join (Leapfrog Triejoin) for cyclic 3-pattern triangle queries:
   *   (?x, p1, ?y) /\ (?y, p2, ?z) /\ (?z, p3, ?x)
   *
   * Executes directly over the sorted B+Tree leaf chains of TREE_POS and TREE_SPO
   * with zero intermediate hash tables or tuple materializations:
   *   1. Scans (k1 = p1, k2 = y, k3 = x) in TREE_POS (grouped by y).
   *   2. For each distinct y, locates the starting leaf cursor for (k1 = y, k2 = p2) in TREE_SPO
   *      which yields candidate zA values in ascending sorted order. If empty, skips all x for y.
   *   3. For each (y, x), locates the starting leaf cursor for (k1 = p3, k2 = x, k3 >= first_zA)
   *      in TREE_POS which yields candidate zB values in ascending sorted order.
   *   4. Leapfrogs the two sorted leaf iterators (zA in SPO vs zB in POS), emitting (x, y, z)
   *      to outBuffer whenever zA == zB.
   */
  leapfrogJoinTriangle(p1: u32, p2: u32, p3: u32, outBuffer: ChunkedUint32Array): u32 {
    let posRoot = this.posRootPageId;
    let spoRoot = this.spoRootPageId;
    let matchCount: u32 = 0;

    // 1. Seek TREE_POS to the first entry for (k1 = p1, k2 = 0, k3 = 0)
    let outerPageId = this._findLeafPage(posRoot, p1, 0, 0);
    if (outerPageId == 0) return 0;

    let outerPagePtr = this.bufferPool.fetchPage(outerPageId);
    this.bufferPool.pinPage(outerPageId);
    let outerCount = BTreePage.getItemCount(outerPagePtr) as u32;
    let outerIdx: u32 = 0;
    if (outerCount > 0) {
      let bs = BTreePage.binarySearch(outerPagePtr, p1, 0, 0);
      outerIdx = bs >= 0 ? (bs as u32) : ((~bs) as u32);
    }

    // Cached SPO cursor for the current y under (k1 = y, k2 = p2)
    let cachedY: u32 = 0xffffffff;
    let cachedYHasZ: bool = false;
    let cachedSpoLeafId: u32 = 0;
    let cachedSpoStartIdx: u32 = 0;
    let cachedFirstZ: u32 = 0;

    while (outerPageId != 0) {
      while (outerIdx < outerCount) {
        let ek1 = BTreePage.getEntryS(outerPagePtr, outerIdx); // P = p1
        if (ek1 > p1) {
          this.bufferPool.unpinPage(outerPageId);
          return matchCount;
        }
        if (ek1 < p1) {
          outerIdx++;
          continue;
        }

        let y = BTreePage.getEntryP(outerPagePtr, outerIdx); // O = y
        let x = BTreePage.getEntryO(outerPagePtr, outerIdx); // S = x
        outerIdx++;

        // Resolve (y, p2, ?z) start cursor in TREE_SPO once per distinct y
        if (y != cachedY) {
          cachedY = y;
          cachedYHasZ = false;
          let spoLeafId = this._findLeafPage(spoRoot, y, p2, 0);
          if (spoLeafId != 0) {
            let spoPtr = this.bufferPool.fetchPage(spoLeafId);
            let sCount = BTreePage.getItemCount(spoPtr) as u32;
            let sIdx: u32 = 0;
            if (sCount > 0) {
              let sBs = BTreePage.binarySearch(spoPtr, y, p2, 0);
              sIdx = sBs >= 0 ? (sBs as u32) : ((~sBs) as u32);
            }
            if (sIdx >= sCount) {
              let nextSpoId = BTreePage.getNextPage(spoPtr);
              if (nextSpoId != 0) {
                spoLeafId = nextSpoId;
                spoPtr = this.bufferPool.fetchPage(spoLeafId);
                sCount = BTreePage.getItemCount(spoPtr) as u32;
                sIdx = 0;
              }
            }
            if (
              sIdx < sCount &&
              BTreePage.getEntryS(spoPtr, sIdx) == y &&
              BTreePage.getEntryP(spoPtr, sIdx) == p2
            ) {
              cachedYHasZ = true;
              cachedSpoLeafId = spoLeafId;
              cachedSpoStartIdx = sIdx;
              cachedFirstZ = BTreePage.getEntryO(spoPtr, sIdx);
            }
          }
        }

        if (!cachedYHasZ) {
          continue;
        }

        // Seek TREE_POS for (k1 = p3, k2 = x, k3 >= cachedFirstZ)
        let bLeafId = this._findLeafPage(posRoot, p3, x, cachedFirstZ);
        if (bLeafId == 0) continue;
        let bPtr = this.bufferPool.fetchPage(bLeafId);
        let bCount = BTreePage.getItemCount(bPtr) as u32;
        let bIdx: u32 = 0;
        if (bCount > 0) {
          let bBs = BTreePage.binarySearch(bPtr, p3, x, cachedFirstZ);
          bIdx = bBs >= 0 ? (bBs as u32) : ((~bBs) as u32);
        }
        if (bIdx >= bCount) {
          let nextBId = BTreePage.getNextPage(bPtr);
          if (nextBId != 0) {
            bLeafId = nextBId;
            bPtr = this.bufferPool.fetchPage(bLeafId);
            bCount = BTreePage.getItemCount(bPtr) as u32;
            bIdx = 0;
          }
        }
        if (
          bIdx >= bCount ||
          BTreePage.getEntryS(bPtr, bIdx) != p3 ||
          BTreePage.getEntryP(bPtr, bIdx) != x
        ) {
          continue;
        }

        // Leapfrog Intersection over ?z between Stream A (SPO: y, p2, zA) and Stream B (POS: p3, x, zB)
        let aLeafId = cachedSpoLeafId;
        let aIdx = cachedSpoStartIdx;
        let aPtr = this.bufferPool.fetchPage(aLeafId);
        let aCount = BTreePage.getItemCount(aPtr) as u32;

        this.bufferPool.pinPage(aLeafId);
        this.bufferPool.pinPage(bLeafId);

        let zA = BTreePage.getEntryO(aPtr, aIdx);
        let zB = BTreePage.getEntryO(bPtr, bIdx);

        while (true) {
          if (zA == zB) {
            outBuffer.push(x);
            outBuffer.push(y);
            outBuffer.push(zA);
            matchCount++;

            // Advance Stream A
            aIdx++;
            if (aIdx >= aCount) {
              let nextA = BTreePage.getNextPage(aPtr);
              this.bufferPool.unpinPage(aLeafId);
              if (nextA == 0) {
                aLeafId = 0;
                break;
              }
              aLeafId = nextA;
              aPtr = this.bufferPool.fetchPage(aLeafId);
              this.bufferPool.pinPage(aLeafId);
              aCount = BTreePage.getItemCount(aPtr) as u32;
              aIdx = 0;
            }
            if (
              aIdx >= aCount ||
              BTreePage.getEntryS(aPtr, aIdx) != y ||
              BTreePage.getEntryP(aPtr, aIdx) != p2
            ) {
              break;
            }
            zA = BTreePage.getEntryO(aPtr, aIdx);

            // Advance Stream B
            bIdx++;
            if (bIdx >= bCount) {
              let nextB = BTreePage.getNextPage(bPtr);
              this.bufferPool.unpinPage(bLeafId);
              if (nextB == 0) {
                bLeafId = 0;
                break;
              }
              bLeafId = nextB;
              bPtr = this.bufferPool.fetchPage(bLeafId);
              this.bufferPool.pinPage(bLeafId);
              bCount = BTreePage.getItemCount(bPtr) as u32;
              bIdx = 0;
            }
            if (
              bIdx >= bCount ||
              BTreePage.getEntryS(bPtr, bIdx) != p3 ||
              BTreePage.getEntryP(bPtr, bIdx) != x
            ) {
              break;
            }
            zB = BTreePage.getEntryO(bPtr, bIdx);
          } else if (zA < zB) {
            // Advance Stream A to first entry >= zB
            aIdx++;
            while (true) {
              if (aIdx >= aCount) {
                let nextA = BTreePage.getNextPage(aPtr);
                this.bufferPool.unpinPage(aLeafId);
                if (nextA == 0) {
                  aLeafId = 0;
                  break;
                }
                aLeafId = nextA;
                aPtr = this.bufferPool.fetchPage(aLeafId);
                this.bufferPool.pinPage(aLeafId);
                aCount = BTreePage.getItemCount(aPtr) as u32;
                aIdx = 0;
              }
              if (
                aIdx >= aCount ||
                BTreePage.getEntryS(aPtr, aIdx) != y ||
                BTreePage.getEntryP(aPtr, aIdx) != p2
              ) {
                this.bufferPool.unpinPage(aLeafId);
                aLeafId = 0;
                break;
              }
              zA = BTreePage.getEntryO(aPtr, aIdx);
              if (zA >= zB) break;
              aIdx++;
            }
            if (aLeafId == 0) break;
          } else {
            // zB < zA: Advance Stream B to first entry >= zA
            bIdx++;
            while (true) {
              if (bIdx >= bCount) {
                let nextB = BTreePage.getNextPage(bPtr);
                this.bufferPool.unpinPage(bLeafId);
                if (nextB == 0) {
                  bLeafId = 0;
                  break;
                }
                bLeafId = nextB;
                bPtr = this.bufferPool.fetchPage(bLeafId);
                this.bufferPool.pinPage(bLeafId);
                bCount = BTreePage.getItemCount(bPtr) as u32;
                bIdx = 0;
              }
              if (
                bIdx >= bCount ||
                BTreePage.getEntryS(bPtr, bIdx) != p3 ||
                BTreePage.getEntryP(bPtr, bIdx) != x
              ) {
                this.bufferPool.unpinPage(bLeafId);
                bLeafId = 0;
                break;
              }
              zB = BTreePage.getEntryO(bPtr, bIdx);
              if (zB >= zA) break;
              bIdx++;
            }
            if (bLeafId == 0) break;
          }
        }

        if (aLeafId != 0) this.bufferPool.unpinPage(aLeafId);
        if (bLeafId != 0) this.bufferPool.unpinPage(bLeafId);

        // Re-fetch outerPagePtr in case buffer pool frame moved (though outerPageId is pinned)
        outerPagePtr = this.bufferPool.fetchPage(outerPageId);
      }

      let nextOuter = BTreePage.getNextPage(outerPagePtr);
      this.bufferPool.unpinPage(outerPageId);
      outerPageId = nextOuter;
      if (outerPageId != 0) {
        outerPagePtr = this.bufferPool.fetchPage(outerPageId);
        this.bufferPool.pinPage(outerPageId);
        outerCount = BTreePage.getItemCount(outerPagePtr) as u32;
        outerIdx = 0;
      }
    }

    return matchCount;
  }
}

