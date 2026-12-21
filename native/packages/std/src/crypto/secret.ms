// SPDX-License-Identifier: AGPL-3.0-or-later
// Owned secret byte buffer with explicit zeroization (`@modelscript/std/crypto/secret`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { constantTimeEqual, secureZeroBytes } from "./subtle";

// Owned secret byte buffer with explicit zeroize() and RAII close() support.
export class SecretBytes {
  data: u8*;
  len: isize;
  wiped: bool;

  constructor(data: u8*, len: isize) {
    this.data = data;
    this.len = len;
    this.wiped = false;
  }

  static fromBytes(src: u8*, len: isize): SecretBytes {
    let n = len if len > 0 else 0;
    let buf: u8* = 0 as u8*;
    unsafe {
      buf = alloc((n if n > 0 else 1) as usize) as u8*;
    }
    if (n > 0 && (src as usize) != 0) copyBytes(buf as usize, src as usize, n as usize);
    return new SecretBytes(buf, n);
  }

  zeroize(): void {
    if (!this.wiped && this.len > 0) {
      secureZeroBytes(this.data as usize, this.len as usize);
    }
    this.wiped = true;
  }

  close(): void {
    this.zeroize();
  }

  equalsConstantTime(other: SecretBytes): bool {
    if (this.len != other.len) return false;
    return constantTimeEqual(this.data, other.data, this.len);
  }
}
