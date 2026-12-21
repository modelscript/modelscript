// SPDX-License-Identifier: AGPL-3.0-or-later
// HKDF-SHA256 (RFC 5869) and PBKDF2-HMAC-SHA256 (RFC 2898 / RFC 6070) (`@modelscript/std/crypto/hkdf`).
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { SHA256_BLOCK_SIZE, SHA256_DIGEST_SIZE, Sha256, sha256 } from "./sha256";
import { hmacSha256 } from "./hmac";
import { memZeroize } from "./subtle";

const HKDF_MAX_OUTPUT: isize = 255 * SHA256_DIGEST_SIZE;

function precomputeHmacPads(key: u8*, keyLen: isize, ipad: u8*, opad: u8*): void {
  let keyBlock: u8* = 0 as u8*;
  unsafe {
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
      ipad[i] = keyBlock[i] ^ 0x36u8;
      opad[i] = keyBlock[i] ^ 0x5cu8;
    }
  }
  memZeroize(keyBlock, SHA256_BLOCK_SIZE);
}

export class HkdfSha256 {
  // RFC 5869 §2.2: HKDF-Extract(salt, IKM) -> PRK (32 bytes).
  // If `saltLen <= 0`, uses a string of 32 zero bytes as specified by the RFC.
  static extract(
    salt: u8*,
    saltLen: isize,
    ikm: u8*,
    ikmLen: isize,
    prkOut: u8*
  ): void {
    if (saltLen <= 0 || (salt as usize) == 0) {
      let zeroSalt: u8* = 0 as u8*;
      unsafe {
        zeroSalt = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
      }
      zeroBytes(zeroSalt as usize, SHA256_DIGEST_SIZE as usize);
      hmacSha256(zeroSalt, SHA256_DIGEST_SIZE, ikm, ikmLen, prkOut);
      return;
    }
    hmacSha256(salt, saltLen, ikm, ikmLen, prkOut);
  }

  // RFC 5869 §2.3: HKDF-Expand(PRK, info, L) -> OKM (`okmLen` bytes).
  // Returns `false` if `okmLen < 0 || okmLen > 255 * 32`.
  static expand(
    prk: u8*,
    prkLen: isize,
    info: u8*,
    infoLen: isize,
    okmOut: u8*,
    okmLen: isize
  ): bool {
    if (okmLen < 0 || okmLen > HKDF_MAX_OUTPUT) return false;
    if (okmLen == 0) return true;
    if ((okmOut as usize) == 0) return false;

    let ipad: u8* = 0 as u8*;
    let opad: u8* = 0 as u8*;
    let innerDigest: u8* = 0 as u8*;
    let tBlock: u8* = 0 as u8*;
    let ctrBuf: u8* = 0 as u8*;
    unsafe {
      ipad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
      opad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
      innerDigest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
      tBlock = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
      ctrBuf = alloc(1) as u8*;
    }
    precomputeHmacPads(prk, prkLen, ipad, opad);

    let inner = new Sha256();
    let outer = new Sha256();
    let blocks = (okmLen + SHA256_DIGEST_SIZE - 1) / SHA256_DIGEST_SIZE;
    let written: isize = 0;
    let hasPrev = false;

    for (let b: isize = 1; b <= blocks; b += 1) {
      unsafe {
        ctrBuf[0] = b as u8;
      }

      inner.reset();
      inner.update(ipad, SHA256_BLOCK_SIZE);
      if (hasPrev) {
        inner.update(tBlock, SHA256_DIGEST_SIZE);
      }
      if (infoLen > 0 && (info as usize) != 0) {
        inner.update(info, infoLen);
      }
      inner.update(ctrBuf, 1);
      inner.finalize(innerDigest);

      outer.reset();
      outer.update(opad, SHA256_BLOCK_SIZE);
      outer.update(innerDigest, SHA256_DIGEST_SIZE);
      outer.finalize(tBlock);

      let rem = okmLen - written;
      let take = SHA256_DIGEST_SIZE if rem > SHA256_DIGEST_SIZE else rem;
      copyBytes((okmOut as usize) + (written as usize), tBlock as usize, take as usize);
      written += take;
      hasPrev = true;
    }

    memZeroize(ipad, SHA256_BLOCK_SIZE);
    memZeroize(opad, SHA256_BLOCK_SIZE);
    memZeroize(innerDigest, SHA256_DIGEST_SIZE);
    memZeroize(tBlock, SHA256_DIGEST_SIZE);
    return true;
  }

  // RFC 5869: One-shot HKDF-SHA256 (Extract then Expand).
  static derive(
    salt: u8*,
    saltLen: isize,
    ikm: u8*,
    ikmLen: isize,
    info: u8*,
    infoLen: isize,
    okmOut: u8*,
    okmLen: isize
  ): bool {
    if (okmLen < 0 || okmLen > HKDF_MAX_OUTPUT) return false;
    let prk: u8* = 0 as u8*;
    unsafe {
      prk = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    }
    HkdfSha256.extract(salt, saltLen, ikm, ikmLen, prk);
    let ok = HkdfSha256.expand(prk, SHA256_DIGEST_SIZE, info, infoLen, okmOut, okmLen);
    memZeroize(prk, SHA256_DIGEST_SIZE);
    return ok;
  }
}

export function hkdfExtractSha256(
  salt: u8*,
  saltLen: isize,
  ikm: u8*,
  ikmLen: isize,
  prkOut: u8*
): void {
  HkdfSha256.extract(salt, saltLen, ikm, ikmLen, prkOut);
}

export function hkdfExpandSha256(
  prk: u8*,
  prkLen: isize,
  info: u8*,
  infoLen: isize,
  okmOut: u8*,
  okmLen: isize
): bool {
  return HkdfSha256.expand(prk, prkLen, info, infoLen, okmOut, okmLen);
}

export function hkdfSha256(
  salt: u8*,
  saltLen: isize,
  ikm: u8*,
  ikmLen: isize,
  info: u8*,
  infoLen: isize,
  okmOut: u8*,
  okmLen: isize
): bool {
  return HkdfSha256.derive(salt, saltLen, ikm, ikmLen, info, infoLen, okmOut, okmLen);
}

// RFC 2898 §5.2 / RFC 8018: PBKDF2-HMAC-SHA256 key derivation.
// Returns `false` if `iterations == 0`, `dkLen < 0`, `dkLen > 0xffffffff * 32`,
// or `dkLen > 0 && dkOut == null`.
export function pbkdf2HmacSha256(
  password: u8*,
  passwordLen: isize,
  salt: u8*,
  saltLen: isize,
  iterations: u32,
  dkOut: u8*,
  dkLen: isize
): bool {
  if (iterations == (0 as u32) || dkLen < 0) return false;
  if (dkLen == 0) return true;
  if ((dkOut as usize) == 0) return false;

  let maxBlocks: u64 = 0xffffffff as u64;
  let blocksU64: u64 = ((dkLen as u64) + (31 as u64)) / (32 as u64);
  if (blocksU64 > maxBlocks) return false;

  let ipad: u8* = 0 as u8*;
  let opad: u8* = 0 as u8*;
  let innerDigest: u8* = 0 as u8*;
  let uBlock: u8* = 0 as u8*;
  let tBlock: u8* = 0 as u8*;
  let ctrBuf: u8* = 0 as u8*;
  unsafe {
    ipad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
    opad = alloc(SHA256_BLOCK_SIZE as usize) as u8*;
    innerDigest = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    uBlock = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    tBlock = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    ctrBuf = alloc(4) as u8*;
  }
  precomputeHmacPads(password, passwordLen, ipad, opad);

  let inner = new Sha256();
  let outer = new Sha256();
  let written: isize = 0;
  let blocks = blocksU64 as u32;

  for (let b: u32 = 1 as u32; b <= blocks; b = b + (1 as u32)) {
    unsafe {
      ctrBuf[0] = ((b >> (24 as u32)) & (0xff as u32)) as u8;
      ctrBuf[1] = ((b >> (16 as u32)) & (0xff as u32)) as u8;
      ctrBuf[2] = ((b >> (8 as u32)) & (0xff as u32)) as u8;
      ctrBuf[3] = (b & (0xff as u32)) as u8;
    }

    // U_1 = HMAC-SHA256(password, salt || INT_32_BE(b))
    inner.reset();
    inner.update(ipad, SHA256_BLOCK_SIZE);
    if (saltLen > 0 && (salt as usize) != 0) {
      inner.update(salt, saltLen);
    }
    inner.update(ctrBuf, 4);
    inner.finalize(innerDigest);

    outer.reset();
    outer.update(opad, SHA256_BLOCK_SIZE);
    outer.update(innerDigest, SHA256_DIGEST_SIZE);
    outer.finalize(uBlock);

    copyBytes(tBlock as usize, uBlock as usize, SHA256_DIGEST_SIZE as usize);

    // U_2 .. U_iterations
    let j: u32 = 1 as u32;
    while (j < iterations) {
      inner.reset();
      inner.update(ipad, SHA256_BLOCK_SIZE);
      inner.update(uBlock, SHA256_DIGEST_SIZE);
      inner.finalize(innerDigest);

      outer.reset();
      outer.update(opad, SHA256_BLOCK_SIZE);
      outer.update(innerDigest, SHA256_DIGEST_SIZE);
      outer.finalize(uBlock);

      unsafe {
        for (let k: isize = 0; k < SHA256_DIGEST_SIZE; k += 1) {
          tBlock[k] = tBlock[k] ^ uBlock[k];
        }
      }
      j = j + (1 as u32);
    }

    let rem = dkLen - written;
    let take = SHA256_DIGEST_SIZE if rem > SHA256_DIGEST_SIZE else rem;
    copyBytes((dkOut as usize) + (written as usize), tBlock as usize, take as usize);
    written += take;
    if (b == maxBlocks) break;
  }

  memZeroize(ipad, SHA256_BLOCK_SIZE);
  memZeroize(opad, SHA256_BLOCK_SIZE);
  memZeroize(innerDigest, SHA256_DIGEST_SIZE);
  memZeroize(uBlock, SHA256_DIGEST_SIZE);
  memZeroize(tBlock, SHA256_DIGEST_SIZE);
  memZeroize(ctrBuf, 4);
  return true;
}
