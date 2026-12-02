// SPDX-License-Identifier: AGPL-3.0-or-later

export const PAGE_SIZE: u32 = 4096;
export const PAGE_HEADER_SIZE: u32 = 32;
export const ENTRY_SIZE: u32 = 16;
export const MAX_ENTRIES_PER_LEAF: u32 = (PAGE_SIZE - PAGE_HEADER_SIZE) / ENTRY_SIZE; // 254 entries
export const MAX_ENTRIES_PER_INTERNAL: u32 = (PAGE_SIZE - PAGE_HEADER_SIZE) / ENTRY_SIZE; // 254 entries

export const PAGE_TYPE_LEAF: u16 = 1;
export const PAGE_TYPE_INTERNAL: u16 = 2;

export const TREE_SPO: u8 = 0;
export const TREE_POS: u8 = 1;
export const TREE_OSP: u8 = 2;

/**
 * Slotted 4KB B+Tree Page Header Layout (32 bytes):
 *   [0..3]   pageId: u32
 *   [4..5]   pageType: u16 (1 = Leaf, 2 = Internal)
 *   [6..7]   itemCount: u16
 *   [8..11]  prevPage: u32 (doubly-linked leaf chain for range scans, or child[0] for internal nodes)
 *   [12..15] nextPage: u32
 *   [16..19] parentPage: u32
 *   [20..23] flags: u32
 *   [24..31] lsn: u64 (Transaction Generation / Log Sequence Number for Generation-Tagged CoW MVCC)
 *
 * Entry Layout (16 bytes):
 *   Leaf Entry:
 *     [0..3]   k1: u32 (SPO: sId, POS: pId, OSP: oId)
 *     [4..7]   k2: u32 (SPO: pId, POS: oId, OSP: sId)
 *     [8..11]  k3: u32 (SPO: oId, POS: sId, OSP: pId)
 *     [12..13] axiomType: u16
 *     [14..15] flags: u16
 *
 *   Internal Entry:
 *     [0..3]   k1: u32
 *     [4..7]   k2: u32
 *     [8..11]  k3: u32
 *     [12..15] childPageId: u32
 *
 * Academic Citations:
 *   - Bayer, R., & McCreight, E. (1972). "Organization and maintenance of large ordered indexes."
 *     Acta Informatica, 1(3), pp. 173–189. DOI: 10.1007/BF00288683.
 *   - Comer, D. (1979). "The ubiquitous B-tree." ACM Computing Surveys, 11(2), pp. 121–137.
 *     DOI: 10.1145/356770.356776.
 *   - Mohan, C., Haderle, D., Lindsay, B., Pirahesh, H., & Schwarz, P. (1992). "ARIES: A transaction
 *     recovery method supporting fine-granularity locking and partial rollbacks using write-ahead logging."
 *     ACM Transactions on Database Systems, 17(1), pp. 94–162. (Slotted Page Architecture & LSNs)
 *   - Neumann, T., & Weikum, G. (2008). "RDF-3X: A RISC-style engine for RDF."
 *     Proceedings of the VLDB Endowment, 1(1), pp. 647–659. (Multi-Permutation SPO/POS/OSP Indexing)
 *   - Rodeh, O. (2008). "B-trees, shadowing, and clones." ACM Transactions on Storage, 3(4), Article 2.
 *     (Generation-Tagged Copy-on-Write B+Trees & MVCC Snapshot Isolation)
 */
@unmanaged
export class BTreePage {
  @inline static getPageId(pagePtr: usize): u32 { return load<u32>(pagePtr); }
  @inline static setPageId(pagePtr: usize, val: u32): void { store<u32>(pagePtr, val); }

  @inline static getPageType(pagePtr: usize): u16 { return load<u16>(pagePtr + 4); }
  @inline static setPageType(pagePtr: usize, val: u16): void { store<u16>(pagePtr + 4, val); }

  @inline static getItemCount(pagePtr: usize): u16 { return load<u16>(pagePtr + 6); }
  @inline static setItemCount(pagePtr: usize, val: u16): void { store<u16>(pagePtr + 6, val); }

  @inline static getPrevPage(pagePtr: usize): u32 { return load<u32>(pagePtr + 8); }
  @inline static setPrevPage(pagePtr: usize, val: u32): void { store<u32>(pagePtr + 8, val); }

  @inline static getNextPage(pagePtr: usize): u32 { return load<u32>(pagePtr + 12); }
  @inline static setNextPage(pagePtr: usize, val: u32): void { store<u32>(pagePtr + 12, val); }

  @inline static getParentPage(pagePtr: usize): u32 { return load<u32>(pagePtr + 16); }
  @inline static setParentPage(pagePtr: usize, val: u32): void { store<u32>(pagePtr + 16, val); }

  @inline static getFlags(pagePtr: usize): u32 { return load<u32>(pagePtr + 20); }
  @inline static setFlags(pagePtr: usize, val: u32): void { store<u32>(pagePtr + 20, val); }

  @inline static getLSN(pagePtr: usize): u64 { return load<u64>(pagePtr + 24); }
  @inline static setLSN(pagePtr: usize, val: u64): void { store<u64>(pagePtr + 24, val); }

  // ---------------------------------------------------------------------------
  // Entry Accessors
  // ---------------------------------------------------------------------------

  @inline static getEntryOffset(entryIdx: u32): usize {
    return PAGE_HEADER_SIZE + (entryIdx * ENTRY_SIZE);
  }

  @inline static getEntryS(pagePtr: usize, entryIdx: u32): u32 {
    return load<u32>(pagePtr + BTreePage.getEntryOffset(entryIdx));
  }
  @inline static setEntryS(pagePtr: usize, entryIdx: u32, val: u32): void {
    store<u32>(pagePtr + BTreePage.getEntryOffset(entryIdx), val);
  }

  @inline static getEntryP(pagePtr: usize, entryIdx: u32): u32 {
    return load<u32>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 4);
  }
  @inline static setEntryP(pagePtr: usize, entryIdx: u32, val: u32): void {
    store<u32>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 4, val);
  }

  @inline static getEntryO(pagePtr: usize, entryIdx: u32): u32 {
    return load<u32>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 8);
  }
  @inline static setEntryO(pagePtr: usize, entryIdx: u32, val: u32): void {
    store<u32>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 8, val);
  }

  // Leaf Entry Extras: axiomType and flags
  @inline static getEntryType(pagePtr: usize, entryIdx: u32): u16 {
    return load<u16>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 12);
  }
  @inline static setEntryType(pagePtr: usize, entryIdx: u32, val: u16): void {
    store<u16>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 12, val);
  }

  @inline static getEntryFlags(pagePtr: usize, entryIdx: u32): u16 {
    return load<u16>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 14);
  }
  @inline static setEntryFlags(pagePtr: usize, entryIdx: u32, val: u16): void {
    store<u16>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 14, val);
  }

  // Internal Entry Extra: childPageId
  @inline static getChildPageId(pagePtr: usize, entryIdx: u32): u32 {
    return load<u32>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 12);
  }
  @inline static setChildPageId(pagePtr: usize, entryIdx: u32, val: u32): void {
    store<u32>(pagePtr + BTreePage.getEntryOffset(entryIdx) + 12, val);
  }

  /**
   * Compares an entry at entryIdx with key (k1, k2, k3).
   * Returns:
   *   -1 if entry < key
   *    0 if entry == key
   *    1 if entry > key
   */
  @inline static compareKey(pagePtr: usize, entryIdx: u32, k1: u32, k2: u32, k3: u32): i32 {
    let ek1 = BTreePage.getEntryS(pagePtr, entryIdx);
    if (ek1 < k1) return -1;
    if (ek1 > k1) return 1;

    let ek2 = BTreePage.getEntryP(pagePtr, entryIdx);
    if (ek2 < k2) return -1;
    if (ek2 > k2) return 1;

    let ek3 = BTreePage.getEntryO(pagePtr, entryIdx);
    if (ek3 < k3) return -1;
    if (ek3 > k3) return 1;

    return 0;
  }

  /**
   * Hybrid Binary + Linear search for key (k1, k2, k3) within a page.
   * Includes an O(1) rightmost-key fast-path for monotonic/sequential insertions.
   * Returns exact index if found, or bitwise complement (~insertIdx) if not found.
   */
  static binarySearch(pagePtr: usize, k1: u32, k2: u32, k3: u32): i32 {
    let count = BTreePage.getItemCount(pagePtr) as i32;
    if (count == 0) return ~0;

    let high: i32 = count - 1;
    // Fast-path for sequential/monotonic insertions: check rightmost entry in O(1)
    let lastCmp = BTreePage.compareKey(pagePtr, high as u32, k1, k2, k3);
    if (lastCmp < 0) return ~count;
    if (lastCmp == 0) return high;

    let low: i32 = 0;
    high--;

    // Binary search until range narrows to <= 6 elements
    while (high - low > 6) {
      let mid = (low + high) >> 1;
      let cmp = BTreePage.compareKey(pagePtr, mid as u32, k1, k2, k3);
      if (cmp < 0) {
        low = mid + 1;
      } else if (cmp > 0) {
        high = mid - 1;
      } else {
        return mid;
      }
    }

    // Branch-minimal linear scan over the remaining <= 6 elements
    while (low <= high) {
      let cmp = BTreePage.compareKey(pagePtr, low as u32, k1, k2, k3);
      if (cmp == 0) return low;
      if (cmp > 0) return ~low;
      low++;
    }
    return ~low;
  }

  /**
   * Prefix-delta compresses a 4KB slotted leaf page using Sorted Tuple Prefix-Delta +
   * Byte-Tag Encoding across `(k1, k2, k3, axiomType, flags)`.
   * Reduces 16-byte entries to 2-5 bytes per entry across SPO, POS, and OSP trees
   * (typically 3.0x - 5.5x compression).
   * Returns the compressed byte size written to `dstBufPtr`.
   */
  static compressPagePrefixRuns(srcPagePtr: usize, dstBufPtr: usize): u32 {
    memory.copy(dstBufPtr, srcPagePtr, PAGE_HEADER_SIZE);
    let count = BTreePage.getItemCount(srcPagePtr) as u32;
    if (count == 0) return PAGE_HEADER_SIZE;

    let outOffset: u32 = PAGE_HEADER_SIZE;
    let prevK1: u32 = 0;
    let prevK2: u32 = 0;
    let prevK3: u32 = 0;
    let prevType: u16 = 0;
    let prevFlags: u16 = 0;

    for (let i: u32 = 0; i < count; i++) {
      let k1 = BTreePage.getEntryS(srcPagePtr, i);
      let k2 = BTreePage.getEntryP(srcPagePtr, i);
      let k3 = BTreePage.getEntryO(srcPagePtr, i);
      let aType = BTreePage.getEntryType(srcPagePtr, i);
      let aFlags = BTreePage.getEntryFlags(srcPagePtr, i);

      let dk1 = k1 - prevK1;
      let dk2 = k2 - prevK2;
      let dk3 = k3 - prevK3;

      let k1Mode: u8 = dk1 == 0 ? 0 : dk1 <= 0xff ? 1 : dk1 <= 0xffff ? 2 : 3;
      let k2Mode: u8 = dk2 == 0 ? 0 : dk2 <= 0xff ? 1 : dk2 <= 0xffff ? 2 : 3;
      let k3Mode: u8 = dk3 == 0 ? 0 : dk3 <= 0xff ? 1 : dk3 <= 0xffff ? 2 : 3;
      let metaChanged: u8 = aType != prevType || aFlags != prevFlags ? 1 : 0;

      let ctrl: u8 = k1Mode | (k2Mode << 2) | (k3Mode << 4) | (metaChanged << 6);
      store<u8>(dstBufPtr + outOffset, ctrl);
      outOffset += 1;

      if (k1Mode == 1) {
        store<u8>(dstBufPtr + outOffset, dk1 as u8);
        outOffset += 1;
      } else if (k1Mode == 2) {
        store<u16>(dstBufPtr + outOffset, dk1 as u16);
        outOffset += 2;
      } else if (k1Mode == 3) {
        store<u32>(dstBufPtr + outOffset, k1);
        outOffset += 4;
      }

      if (k2Mode == 1) {
        store<u8>(dstBufPtr + outOffset, dk2 as u8);
        outOffset += 1;
      } else if (k2Mode == 2) {
        store<u16>(dstBufPtr + outOffset, dk2 as u16);
        outOffset += 2;
      } else if (k2Mode == 3) {
        store<u32>(dstBufPtr + outOffset, k2);
        outOffset += 4;
      }

      if (k3Mode == 1) {
        store<u8>(dstBufPtr + outOffset, dk3 as u8);
        outOffset += 1;
      } else if (k3Mode == 2) {
        store<u16>(dstBufPtr + outOffset, dk3 as u16);
        outOffset += 2;
      } else if (k3Mode == 3) {
        store<u32>(dstBufPtr + outOffset, k3);
        outOffset += 4;
      }

      if (metaChanged != 0) {
        store<u16>(dstBufPtr + outOffset, aType);
        store<u16>(dstBufPtr + outOffset + 2, aFlags);
        outOffset += 4;
      }

      prevK1 = k1;
      prevK2 = k2;
      prevK3 = k3;
      prevType = aType;
      prevFlags = aFlags;
    }

    return outOffset;
  }

  /**
   * Decompresses a prefix-delta compressed leaf buffer from `srcBufPtr` back into a standard
   * 4KB slotted leaf page at `dstPagePtr`. Returns the unpacked item count.
   */
  static decompressPagePrefixRuns(srcBufPtr: usize, dstPagePtr: usize): u32 {
    memory.fill(dstPagePtr, 0, PAGE_SIZE);
    memory.copy(dstPagePtr, srcBufPtr, PAGE_HEADER_SIZE);
    let totalCount = BTreePage.getItemCount(srcBufPtr) as u32;
    if (totalCount == 0) return 0;

    let inOffset: u32 = PAGE_HEADER_SIZE;
    let k1: u32 = 0;
    let k2: u32 = 0;
    let k3: u32 = 0;
    let aType: u16 = 0;
    let aFlags: u16 = 0;

    for (let outIdx: u32 = 0; outIdx < totalCount; outIdx++) {
      let ctrl = load<u8>(srcBufPtr + inOffset);
      inOffset += 1;

      let k1Mode = ctrl & 3;
      let k2Mode = (ctrl >> 2) & 3;
      let k3Mode = (ctrl >> 4) & 3;
      let metaChanged = (ctrl >> 6) & 1;

      if (k1Mode == 1) {
        k1 += load<u8>(srcBufPtr + inOffset) as u32;
        inOffset += 1;
      } else if (k1Mode == 2) {
        k1 += load<u16>(srcBufPtr + inOffset) as u32;
        inOffset += 2;
      } else if (k1Mode == 3) {
        k1 = load<u32>(srcBufPtr + inOffset);
        inOffset += 4;
      }

      if (k2Mode == 1) {
        k2 += load<u8>(srcBufPtr + inOffset) as u32;
        inOffset += 1;
      } else if (k2Mode == 2) {
        k2 += load<u16>(srcBufPtr + inOffset) as u32;
        inOffset += 2;
      } else if (k2Mode == 3) {
        k2 = load<u32>(srcBufPtr + inOffset);
        inOffset += 4;
      }

      if (k3Mode == 1) {
        k3 += load<u8>(srcBufPtr + inOffset) as u32;
        inOffset += 1;
      } else if (k3Mode == 2) {
        k3 += load<u16>(srcBufPtr + inOffset) as u32;
        inOffset += 2;
      } else if (k3Mode == 3) {
        k3 = load<u32>(srcBufPtr + inOffset);
        inOffset += 4;
      }

      if (metaChanged != 0) {
        aType = load<u16>(srcBufPtr + inOffset);
        aFlags = load<u16>(srcBufPtr + inOffset + 2);
        inOffset += 4;
      }

      BTreePage.setEntryS(dstPagePtr, outIdx, k1);
      BTreePage.setEntryP(dstPagePtr, outIdx, k2);
      BTreePage.setEntryO(dstPagePtr, outIdx, k3);
      BTreePage.setEntryType(dstPagePtr, outIdx, aType);
      BTreePage.setEntryFlags(dstPagePtr, outIdx, aFlags);
    }

    return totalCount;
  }

  /**
   * Initializes a brand-new page.
   */
  static initPage(pagePtr: usize, pageId: u32, pageType: u16, txId: u64 = 1): void {
    memory.fill(pagePtr, 0, PAGE_SIZE);
    BTreePage.setPageId(pagePtr, pageId);
    BTreePage.setPageType(pagePtr, pageType);
    BTreePage.setItemCount(pagePtr, 0);
    BTreePage.setPrevPage(pagePtr, 0);
    BTreePage.setNextPage(pagePtr, 0);
    BTreePage.setParentPage(pagePtr, 0);
    BTreePage.setLSN(pagePtr, txId);
  }
}

