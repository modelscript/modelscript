// SPDX-License-Identifier: AGPL-3.0-or-later
// HMAC-SHA256 (RFC 2104 / RFC 4231) (`@modelscript/std/crypto/hmac`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import { SHA256_BLOCK_SIZE, SHA256_DIGEST_SIZE, Sha256, bytesToLowerHex, sha256 } from "./sha256";
import { memZeroize } from "./subtle";

export class HmacSha256 {
  private inner: Sha256;
  private outer: Sha256;
  private ipad: u8*;
  private opad: u8*;

  constructor(key: u8*, keyLen: isize) {
    let keyBlock: u8* = 0 as u8*;
    unsafe {
      this.ipad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
      this.opad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
      keyBlock = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
    }
    zeroBytes(keyBlock as usize, SHA256_BLOCK_SIZE as usize);

    if (keyLen > SHA256_BLOCK_SIZE) {
      sha256(key, keyLen, keyBlock);
    } else if (keyLen > 0 && (key as usize) != 0) {
      copyBytes(keyBlock as usize, key as usize, keyLen as usize);
    }

    unsafe {
      for (let i: isize = 0; i < SHA256_BLOCK_SIZE; i += 1) {
        this.ipad[i] = keyBlock[i] ^ 0x36u8;
        this.opad[i] = keyBlock[i] ^ 0x5cu8;
      }
    }
    memZeroize(keyBlock, SHA256_BLOCK_SIZE);

    this.inner = new Sha256();
    this.outer = new Sha256();
    this.inner.update(this.ipad, SHA256_BLOCK_SIZE);
  }

  reset(): void {
    this.inner.reset();
    this.inner.update(this.ipad, SHA256_BLOCK_SIZE);
  }

  update(data: u8*, len: isize): void {
    this.inner.update(data, len);
  }

  updateView(sv: String): void {
    this.inner.updateView(sv);
  }

  finish(out32: u8*): void {
    let innerDigest: u8* = 0 as u8*;
    unsafe {
      innerDigest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    }
    this.inner.finalize(innerDigest);

    this.outer.reset();
    this.outer.update(this.opad, SHA256_BLOCK_SIZE);
    this.outer.update(innerDigest, SHA256_DIGEST_SIZE);
    this.outer.finalize(out32);

    memZeroize(innerDigest, SHA256_DIGEST_SIZE);
  }

  zeroize(): void {
    memZeroize(this.ipad, SHA256_BLOCK_SIZE);
    memZeroize(this.opad, SHA256_BLOCK_SIZE);
  }

  static mac(key: u8*, keyLen: isize, msg: u8*, msgLen: isize, out32: u8*): void {
    let h = new HmacSha256(key, keyLen);
    h.update(msg, msgLen);
    h.finish(out32);
    h.zeroize();
  }
}

export function hmacSha256(key: u8*, keyLen: isize, msg: u8*, msgLen: isize, out32: u8*): void {
  HmacSha256.mac(key, keyLen, msg, msgLen, out32);
}

export function hmacSha256View(key: String, msg: String, out32: u8*): void {
  hmacSha256(key.data, key.len, msg.data, msg.len, out32);
}

export function hmacSha256Hex(key: String, msg: String): String {
  let digest: u8* = 0 as u8*;
  unsafe {
    digest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  }
  hmacSha256View(key, msg, digest);
  return bytesToLowerHex(digest, SHA256_DIGEST_SIZE);
}
