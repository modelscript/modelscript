// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc } from "../core/array";
import { PAGE_SIZE, PAGE_TYPE_LEAF, BTreePage } from "./btree_page";

@unmanaged
export class FrameDesc {
  ptr: usize;       // +0  (4 bytes): pointer to 4KB frame memory
  pageId: u32;      // +4  (4 bytes): pageId loaded in this frame
  pin: u16;         // +8  (2 bytes): pin count
  dirty: u8;        // +10 (1 byte):  dirty flag (1 = dirty)
  ref: u8;          // +11 (1 byte):  second-chance reference bit
  _reserved: u32;   // +12 (4 bytes): 16-byte alignment padding
}

/**
 * Clock-Eviction Buffer Pool managing fixed-size 4KB frames in linear memory.
 * Backed by either in-WASM virtual disk pages or host OPFS/NVMe storage.
 */
@unmanaged
export class BufferPool {
  frames: usize; // pointer to array of FrameDesc [numFrames] (16 bytes each)
  pageToFrameArr: usize; // direct O(1) lookup table: pageId -> u32 (frameIdx + 1, 0 = not in pool)

  numFrames: u32;
  nextUnusedFrame: u32;
  clockHand: u32;

  // Virtual In-Memory Backing Disk
  virtualDiskPages: usize; // pointer to array of usize [virtualDiskCapacity]
  virtualDiskCapacity: u32;
  nextAllocPageId: u32;

  // Exchange buffer for Host I/O
  exchangeBuffer: usize;
  isHostIOEnabled: bool;

  // Metrics
  cacheHits: u64;
  cacheMisses: u64;

  init(numFrames: u32 = 256): void {
    if (numFrames < 16) numFrames = 16;
    this.numFrames = numFrames;
    this.nextUnusedFrame = 0;
    this.clockHand = 0;
    this.cacheHits = 0;
    this.cacheMisses = 0;
    this.nextAllocPageId = 1; // 1-indexed (0 reserved for null)
    this.isHostIOEnabled = false;

    this.frames = atomicChunkAlloc(numFrames * 16) as usize;

    this.virtualDiskCapacity = 2048;
    this.virtualDiskPages = atomicChunkAlloc(this.virtualDiskCapacity * sizeof<usize>()) as usize;
    this.pageToFrameArr = atomicChunkAlloc(this.virtualDiskCapacity * sizeof<u32>()) as usize;
    this.exchangeBuffer = atomicChunkAlloc(PAGE_SIZE) as usize;
  }

  @inline
  private _ensurePageCapacity(pageId: u32): void {
    if (pageId >= 0x7fffffff) return;
    if (pageId >= this.virtualDiskCapacity) {
      let newCap = this.virtualDiskCapacity * 2;
      while (newCap <= pageId) newCap *= 2;

      let newDiskPtr = atomicChunkAlloc(newCap * sizeof<usize>()) as usize;
      if (newDiskPtr != 0) {
        memory.copy(newDiskPtr, this.virtualDiskPages, this.virtualDiskCapacity * sizeof<usize>());
        this.virtualDiskPages = newDiskPtr;
      }

      let newMapPtr = atomicChunkAlloc(newCap * sizeof<u32>()) as usize;
      if (newMapPtr != 0) {
        memory.copy(newMapPtr, this.pageToFrameArr, this.virtualDiskCapacity * sizeof<u32>());
        this.pageToFrameArr = newMapPtr;
      }

      this.virtualDiskCapacity = newCap;
    }
  }

  @inline getPageFrameVal(pageId: u32): u32 {
    if (pageId >= this.virtualDiskCapacity) return 0;
    return load<u32>(this.pageToFrameArr + ((pageId as usize) << 2));
  }

  @inline setPageFrameVal(pageId: u32, val: u32): void {
    this._ensurePageCapacity(pageId);
    if (pageId < this.virtualDiskCapacity) {
      store<u32>(this.pageToFrameArr + ((pageId as usize) << 2), val);
    }
  }

  @inline getFramePointer(frameIdx: u32): usize {
    return load<usize>(this.frames + (frameIdx << 4));
  }
  @inline setFramePointer(frameIdx: u32, ptr: usize): void {
    store<usize>(this.frames + (frameIdx << 4), ptr);
  }

  @inline getFramePageId(frameIdx: u32): u32 {
    return load<u32>(this.frames + (frameIdx << 4) + 4);
  }
  @inline setFramePageId(frameIdx: u32, pageId: u32): void {
    store<u32>(this.frames + (frameIdx << 4) + 4, pageId);
  }

  @inline getFramePin(frameIdx: u32): u16 {
    return load<u16>(this.frames + (frameIdx << 4) + 8);
  }
  @inline setFramePin(frameIdx: u32, pin: u16): void {
    store<u16>(this.frames + (frameIdx << 4) + 8, pin);
  }

  @inline getFrameDirty(frameIdx: u32): u8 {
    return load<u8>(this.frames + (frameIdx << 4) + 10);
  }
  @inline setFrameDirty(frameIdx: u32, dirty: u8): void {
    store<u8>(this.frames + (frameIdx << 4) + 10, dirty);
  }

  @inline getFrameRef(frameIdx: u32): u8 {
    return load<u8>(this.frames + (frameIdx << 4) + 11);
  }
  @inline setFrameRef(frameIdx: u32, ref: u8): void {
    store<u8>(this.frames + (frameIdx << 4) + 11, ref);
  }

  @inline pinPage(pageId: u32): void {
    if (pageId == 0) return;
    let val = this.getPageFrameVal(pageId);
    if (val > 0) {
      let fIdx = val - 1;
      if (fIdx < this.numFrames) {
        let p = this.getFramePin(fIdx);
        this.setFramePin(fIdx, p + 1);
      }
    }
  }

  @inline unpinPage(pageId: u32): void {
    if (pageId == 0) return;
    let val = this.getPageFrameVal(pageId);
    if (val > 0) {
      let fIdx = val - 1;
      if (fIdx < this.numFrames) {
        let p = this.getFramePin(fIdx);
        if (p > 0) this.setFramePin(fIdx, p - 1);
      }
    }
  }

  @inline getVirtualDiskPage(pageId: u32): usize {
    if (pageId >= this.virtualDiskCapacity) return 0;
    return load<usize>(this.virtualDiskPages + (pageId * sizeof<usize>()));
  }

  @inline setVirtualDiskPage(pageId: u32, ptr: usize): void {
    this._ensurePageCapacity(pageId);
    if (pageId < this.virtualDiskCapacity) {
      store<usize>(this.virtualDiskPages + (pageId * sizeof<usize>()), ptr);
    }
  }

  @inline ensureVirtualDiskPage(pageId: u32): usize {
    let diskPtr = this.getVirtualDiskPage(pageId);
    if (diskPtr == 0) {
      diskPtr = atomicChunkAlloc(PAGE_SIZE) as usize;
      this.setVirtualDiskPage(pageId, diskPtr);
    }
    return diskPtr;
  }

  @inline
  getFramePtr(frameIdx: u32): usize {
    let ptr = this.getFramePointer(frameIdx);
    if (ptr == 0) {
      ptr = atomicChunkAlloc(PAGE_SIZE) as usize;
      this.setFramePointer(frameIdx, ptr);
    }
    return ptr;
  }

  /**
   * Allocates a new unique pageId (or reuses one) and initializes a fresh page in the buffer pool.
   */
  allocateNewPage(pageType: u16, txId: u64 = 1, reusePageId: u32 = 0): u32 {
    let pageId = reusePageId != 0 ? reusePageId : this.nextAllocPageId++;
    if (pageId >= this.nextAllocPageId) {
      this.nextAllocPageId = pageId + 1;
    }
    let frameIdx = this._findVictimFrame();
    this._loadNewPageIntoFrame(frameIdx, pageId, pageType, txId);
    return pageId;
  }

  /**
   * Overwrites a page in both virtual disk and any active buffer pool frame (used by CoW abort & disk page-in).
   */
  overwritePage(pageId: u32, srcPtr: usize): void {
    if (pageId == 0 || srcPtr == 0) return;
    let diskPtr = this.ensureVirtualDiskPage(pageId);
    memory.copy(diskPtr, srcPtr, PAGE_SIZE);

    let val = this.getPageFrameVal(pageId);
    if (val > 0) {
      let fIdx = val - 1;
      if (fIdx < this.numFrames) {
        let framePtr = this.getFramePtr(fIdx);
        memory.copy(framePtr, srcPtr, PAGE_SIZE);
        this.setFrameDirty(fIdx, 0);
      }
    }
  }

  /**
   * Evicts a page from the buffer pool without flushing it, and zeroes its virtual disk slot.
   */
  evictAndClearPage(pageId: u32): void {
    if (pageId == 0) return;
    let val = this.getPageFrameVal(pageId);
    if (val > 0) {
      let fIdx = val - 1;
      if (fIdx < this.numFrames) {
        this.setFramePageId(fIdx, 0);
        this.setFrameDirty(fIdx, 0);
        this.setFramePin(fIdx, 0);
        this.setFrameRef(fIdx, 0);
      }
      this.setPageFrameVal(pageId, 0);
    }
    let diskPtr = this.getVirtualDiskPage(pageId);
    if (diskPtr != 0) {
      memory.fill(diskPtr, 0, PAGE_SIZE);
    }
  }

  /**
   * Fetches a page into the buffer pool. Marks it active and returns its memory address.
   */
  @inline
  fetchPage(pageId: u32): usize {
    if (pageId == 0) return 0;

    // 1. Direct O(1) array lookup if page is already cached in buffer pool
    let val = this.getPageFrameVal(pageId);
    if (val > 0) {
      let fIdx = val - 1;
      this.setFrameRef(fIdx, 1);
      this.cacheHits++;
      return this.getFramePointer(fIdx);
    }

    // 2. Cache miss: find a victim frame to evict
    this.cacheMisses++;
    let victimIdx = this._findVictimFrame();
    this._readDiskPageIntoFrame(victimIdx, pageId);
    return this.getFramePointer(victimIdx);
  }

  /**
   * Marks a page as dirty so it will be flushed to disk upon eviction.
   */
  @inline
  markDirty(pageId: u32): void {
    let val = this.getPageFrameVal(pageId);
    if (val > 0) {
      this.setFrameDirty(val - 1, 1);
    }
  }

  /**
   * Flushes all dirty frames to backing storage.
   */
  flushAll(): u32 {
    let flushedCount: u32 = 0;
    let limit = this.nextUnusedFrame < this.numFrames ? this.nextUnusedFrame : this.numFrames;
    for (let f: u32 = 0; f < limit; f++) {
      if (this.getFrameDirty(f) != 0) {
        let pId = this.getFramePageId(f);
        if (pId != 0 && pId < 0x7fffffff) {
          this._writeFrameToDisk(f, pId);
          this.setFrameDirty(f, 0);
          flushedCount++;
        }
      }
    }
    return flushedCount;
  }

  getHitRate(): f32 {
    let total = this.cacheHits + this.cacheMisses;
    if (total == 0) return 1.0;
    return (this.cacheHits as f32) / (total as f32);
  }

  // ---------------------------------------------------------------------------
  // Internal Clock Eviction & Disk I/O
  // ---------------------------------------------------------------------------

  private _findVictimFrame(): u32 {
    // Fast path: claim an unused frame directly in O(1) before sweeping Clock hand
    if (this.nextUnusedFrame < this.numFrames) {
      let f = this.nextUnusedFrame++;
      this.getFramePtr(f);
      return f;
    }

    let count: u32 = 0;
    let maxSweeps = this.numFrames * 2;

    while (count < maxSweeps) {
      let f = this.clockHand;
      let nextHand = f + 1;
      this.clockHand = nextHand < this.numFrames ? nextHand : 0;

      let pins = this.getFramePin(f);
      if (pins == 0) {
        let ref = this.getFrameRef(f);
        if (ref == 1) {
          this.setFrameRef(f, 0); // Give second chance
        } else {
          // Victim found: evict dirty page if necessary
          let oldPageId = this.getFramePageId(f);
          if (oldPageId != 0 && oldPageId < 0x7fffffff) {
            if (this.getFrameDirty(f) != 0) {
              this._writeFrameToDisk(f, oldPageId);
              this.setFrameDirty(f, 0);
            }
            this.setPageFrameVal(oldPageId, 0);
          }
          return f;
        }
      }
      count++;
    }

    // Fallback to frame 0 if all are pinned: still flush dirty data and clear its old page mapping
    let fallbackPageId = this.getFramePageId(0);
    if (fallbackPageId != 0 && fallbackPageId < 0x7fffffff) {
      if (this.getFrameDirty(0) != 0) {
        this._writeFrameToDisk(0, fallbackPageId);
        this.setFrameDirty(0, 0);
      }
      this.setPageFrameVal(fallbackPageId, 0);
    }
    return 0;
  }

  private _loadNewPageIntoFrame(fIdx: u32, pageId: u32, pageType: u16, txId: u64 = 1): void {
    let ptr = this.getFramePtr(fIdx);
    BTreePage.initPage(ptr, pageId, pageType, txId);

    this.setFramePageId(fIdx, pageId);
    this.setFrameDirty(fIdx, 1);
    this.setFramePin(fIdx, 0);
    this.setFrameRef(fIdx, 1);
    this.setPageFrameVal(pageId, fIdx + 1);
  }

  private _readDiskPageIntoFrame(fIdx: u32, pageId: u32): void {
    let framePtr = this.getFramePtr(fIdx);

    // Read from Virtual Disk
    let diskPtr = this.getVirtualDiskPage(pageId);
    if (diskPtr != 0) {
      memory.copy(framePtr, diskPtr, PAGE_SIZE);
    } else {
      // Unallocated page: initialize as empty leaf
      BTreePage.initPage(framePtr, pageId, PAGE_TYPE_LEAF, 1);
    }

    this.setFramePageId(fIdx, pageId);
    this.setFrameDirty(fIdx, 0);
    this.setFramePin(fIdx, 0);
    this.setFrameRef(fIdx, 1);
    this.setPageFrameVal(pageId, fIdx + 1);
  }

  private _writeFrameToDisk(fIdx: u32, pageId: u32): void {
    if (pageId == 0 || pageId >= 0x7fffffff || fIdx >= this.numFrames) return;
    let framePtr = this.getFramePtr(fIdx);

    let diskPtr = this.ensureVirtualDiskPage(pageId);
    if (diskPtr != 0 && framePtr != 0) {
      memory.copy(diskPtr, framePtr, PAGE_SIZE);
    }

    // If host I/O is active, also copy to exchange buffer
    if (this.isHostIOEnabled && this.exchangeBuffer != 0 && framePtr != 0) {
      memory.copy(this.exchangeBuffer, framePtr, PAGE_SIZE);
    }
  }
}

