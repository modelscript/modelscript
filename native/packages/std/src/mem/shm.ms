// SPDX-License-Identifier: AGPL-3.0-or-later
// Cross-process anonymous mmap shared-memory IPC region (`SharedMemRegion`).
// Backed by POSIX `mmap(MAP_SHARED | MAP_ANONYMOUS)` on native targets.
import { Closeable } from "@modelscript/std/core/closeable";
import { shmAlloc, shmClose, shmRead, shmWrite } from "@modelscript/std/sys/pal/shm";

export class SharedMemRegion implements Closeable {
  private handle: i32;
  private lenBytes: i32;
  private active: bool;

  constructor(sizeBytes: i32) {
    let sz = sizeBytes if sizeBytes > 0 else 0;
    let h = shmAlloc(sz);
    this.handle = h;
    this.lenBytes = sz if h >= 0 else 0;
    this.active = h >= 0;
  }

  id(): i32 {
    return this.handle;
  }

  byteLen(): i32 {
    return this.lenBytes;
  }

  isValid(): bool {
    return this.active && this.handle >= 0;
  }

  writeBytes(offset: i32, srcPtr: usize, len: i32): i32 {
    if (!this.active || this.handle < 0) return -1;
    return shmWrite(this.handle, offset, srcPtr, len);
  }

  readBytes(offset: i32, dstPtr: usize, len: i32): i32 {
    if (!this.active || this.handle < 0) return -1;
    return shmRead(this.handle, offset, dstPtr, len);
  }

  close(): void {
    if (!this.active) return;
    this.active = false;
    if (this.handle >= 0) {
      let _ = shmClose(this.handle);
      this.handle = -1;
      this.lenBytes = 0;
    }
  }
}
