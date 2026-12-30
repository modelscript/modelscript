// SPDX-License-Identifier: AGPL-3.0-or-later
// Asymmetric Multi-Processing (AMP) lock-free SPSC mailbox over a caller-supplied or
// linker-placed `.shared_sram` base address.
// Header layout (16 bytes): [head: i32, tail: i32, doorbell: i32, pad: i32]
// followed by `capPow2` elements of `T`.

const AMP_HEADER_BYTES: usize = 16;

// Stage0 / bootstrap fallback: compilers supporting Track 2C type traits fold
// `comptimeIsRefType<T>()` to a boolean literal in `passes/monomorph.ms` before checking.
function comptimeIsRefType<T>(): bool {
  return false;
}

function normalizePow2(n: i32): i32 {
  let target = n;
  if (target < 1) target = 1;
  let p: i32 = 1;
  while (p < target) {
    if (p >= 0x40000000) return p;
    p = p << 1;
  }
  return p;
}

export class AmpMailbox<T> {
  basePtr: usize;
  capPow2: i32;
  private mask: u32;

  constructor(basePtr: usize, capPow2: i32, initialize: bool = false) {
    let cap = normalizePow2(capPow2);
    this.basePtr = basePtr;
    this.capPow2 = cap;
    this.mask = (cap - 1) as u32;
    if (initialize) {
      this.init();
    }
  }

  static requiredBytes(capPow2: i32): usize {
    let cap = normalizePow2(capPow2);
    let esz: usize = sizeof(usize) if comptimeIsRefType<T>() else sizeof(T);
    return AMP_HEADER_BYTES + (cap as usize) * esz;
  }

  private headPtr(): i32* {
    unsafe {
      return this.basePtr as i32*;
    }
  }

  private tailPtr(): i32* {
    unsafe {
      return (this.basePtr + 4) as i32*;
    }
  }

  private doorbellPtr(): i32* {
    unsafe {
      return (this.basePtr + 8) as i32*;
    }
  }

  private dataPtr(): T* {
    unsafe {
      return (this.basePtr + AMP_HEADER_BYTES) as T*;
    }
  }

  init(): void {
    unsafe {
      atomicStore(this.headPtr(), 0, 0);
      atomicStore(this.tailPtr(), 0, 0);
      atomicStore(this.doorbellPtr(), 0, 0);
      let pad = (this.basePtr + 12) as i32*;
      *pad = 0;
    }
  }

  capacity(): i32 {
    return this.capPow2;
  }

  pendingCount(): i32 {
    unsafe {
      let tail = atomicLoad(this.tailPtr(), 2);
      let head = atomicLoad(this.headPtr(), 2);
      return ((tail - head) as u32) as i32;
    }
  }

  trySend(val: T): bool {
    unsafe {
      let tail = atomicLoad(this.tailPtr(), 1);
      let head = atomicLoad(this.headPtr(), 2);
      if (((tail - head) as u32) >= (this.capPow2 as u32)) return false;
      let slot = ((tail as u32) & this.mask) as isize;
      let data = this.dataPtr();
      data[slot] = val;
      atomicStore(this.tailPtr(), tail + 1, 3);
      return true;
    }
  }

  tryRecv(): T? {
    unsafe {
      let head = atomicLoad(this.headPtr(), 1);
      let tail = atomicLoad(this.tailPtr(), 2);
      if (head == tail) return null;
      let slot = ((head as u32) & this.mask) as isize;
      let data = this.dataPtr();
      let val = data[slot];
      atomicStore(this.headPtr(), head + 1, 3);
      return val;
    }
  }

  ringDoorbell(): void {
    unsafe {
      let db = this.doorbellPtr();
      atomicAdd(db, 1, 3);
      atomicNotify(db, 1);
    }
  }

  waitRecv(): T {
    let db = this.doorbellPtr();
    while (true) {
      let seen = atomicLoad(db, 2);
      let msg = this.tryRecv();
      if (msg != null) return msg;
      unsafe {
        atomicWait32(db, seen, -1);
      }
    }
  }
}
