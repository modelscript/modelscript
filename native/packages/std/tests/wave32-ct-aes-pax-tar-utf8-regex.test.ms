// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 32 regression tests:
// - Constant-time bitsliced AES-128 / AES-256 (FIPS 197 Appendix C.1 & C.3) + AES-128-GCM / AES-256-GCM
// - POSIX.1-2001 PAX extended headers ('x'/'g') & GNU LongName ('L') in TarWriter / TarReader
// - UTF-8 multi-byte literal atoms & quantifiers (é+, é*, é?, é{2,3}, 中+, 😀{2}, ^café+$) in Regex
import { TarReader, TarWriter } from "@modelscript/std/compress";
import { Aes128Gcm, Aes256Gcm, aesDecryptBlock, aesEncryptBlock } from "@modelscript/std/crypto";
import { arenaInit } from "@modelscript/std/mem/arena";
import { zeroBytes } from "@modelscript/std/mem/bytes";
import { Regex } from "@modelscript/std/regex";
import { ByteBuffer, String, encodeUtf8Into } from "@modelscript/std/text";

function hexVal(b: u8): u8 {
  if (b >= 48u8 && b <= 57u8) return (b - 48u8) as u8;
  if (b >= 65u8 && b <= 70u8) return (b - 55u8) as u8;
  if (b >= 97u8 && b <= 102u8) return (b - 87u8) as u8;
  return 0u8;
}

function hexToBuf(hex: String): ByteBuffer {
  let out = new ByteBuffer(hex.len / 2);
  let i: isize = 0;
  while (i + 1 < hex.len) {
    let hi: u8 = 0u8;
    let lo: u8 = 0u8;
    unsafe {
      hi = hexVal(hex.data[i]);
      lo = hexVal(hex.data[i + 1]);
    }
    out.writeByte(((hi as i32) << 4) | (lo as i32));
    i += 2;
  }
  return out;
}

function bytesEq(a: u8*, b: u8*, len: isize): bool {
  unsafe {
    for (let i: isize = 0; i < len; i += 1) {
      if (a[i] != b[i]) return false;
    }
  }
  return true;
}

function appendCp(buf: ByteBuffer, cp: i32): void {
  let tmp = new ByteBuffer(4);
  let n: i32 = 0;
  unsafe {
    n = encodeUtf8Into(cp, tmp.data);
    for (let k = 0; k < n; k += 1) {
      buf.writeByte(tmp.data[k] as i32);
    }
  }
}

export function test_ct_aes_nist_vectors(): i32 {
  arenaInit(16);
  // FIPS 197 Appendix C.1 (AES-128)
  let k128 = hexToBuf(String.fromCString("000102030405060708090a0b0c0d0e0f" as usize));
  let pt = hexToBuf(String.fromCString("00112233445566778899aabbccddeeff" as usize));
  let ct128Exp = hexToBuf(String.fromCString("69c4e0d86a7b0430d8cdb78070b4c55a" as usize));
  let out16 = new ByteBuffer(16);
  let back16 = new ByteBuffer(16);
  aesEncryptBlock(k128.data, 16, pt.data, out16.data);
  if (!bytesEq(out16.data, ct128Exp.data, 16)) return 1;
  aesDecryptBlock(k128.data, 16, out16.data, back16.data);
  if (!bytesEq(back16.data, pt.data, 16)) return 2;

  // FIPS 197 Appendix C.3 (AES-256)
  let k256 = hexToBuf(String.fromCString("000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f" as usize));
  let ct256Exp = hexToBuf(String.fromCString("8ea2b7ca516745bfeafc49904b496089" as usize));
  aesEncryptBlock(k256.data, 32, pt.data, out16.data);
  if (!bytesEq(out16.data, ct256Exp.data, 16)) return 3;
  aesDecryptBlock(k256.data, 32, out16.data, back16.data);
  if (!bytesEq(back16.data, pt.data, 16)) return 4;

  // Aes128Gcm seal/open + tamper rejection
  let nonce = hexToBuf(String.fromCString("000102030405060708090a0b" as usize));
  let aad = String.fromCString("wave32-aad" as usize);
  let msg = String.fromCString("constant-time bitsliced AES-GCM payload!" as usize);
  let ctBuf = new ByteBuffer(msg.len);
  let tagBuf = new ByteBuffer(16);
  let ptBuf = new ByteBuffer(msg.len);
  let g128 = new Aes128Gcm(k128.data);
  g128.seal(nonce.data, aad.data, aad.len, msg.data, msg.len, ctBuf.data, tagBuf.data);
  if (!g128.open(nonce.data, aad.data, aad.len, ctBuf.data, msg.len, tagBuf.data, ptBuf.data)) return 6;
  if (!bytesEq(ptBuf.data, msg.data, msg.len)) return 7;
  unsafe {
    tagBuf.data[0] = (tagBuf.data[0] ^ 1u8) as u8;
  }
  if (g128.open(nonce.data, aad.data, aad.len, ctBuf.data, msg.len, tagBuf.data, ptBuf.data)) return 8;

  // Aes256Gcm seal/open + tamper rejection
  let g256 = new Aes256Gcm(k256.data);
  g256.seal(nonce.data, aad.data, aad.len, msg.data, msg.len, ctBuf.data, tagBuf.data);
  if (!g256.open(nonce.data, aad.data, aad.len, ctBuf.data, msg.len, tagBuf.data, ptBuf.data)) return 10;
  if (!bytesEq(ptBuf.data, msg.data, msg.len)) return 11;
  unsafe {
    ctBuf.data[0] = (ctBuf.data[0] ^ 0x80u8) as u8;
  }
  if (g256.open(nonce.data, aad.data, aad.len, ctBuf.data, msg.len, tagBuf.data, ptBuf.data)) return 12;

  return 0;
}

function writeTestOctal(hdr: u8*, off: isize, fieldLen: isize, val: u64): void {
  let digits = fieldLen - 1;
  unsafe { hdr[off + digits] = 0u8; }
  let v = val;
  let i = digits - 1;
  while (i >= 0) {
    unsafe { hdr[off + i] = (48u64 + (v & 7u64)) as u8; }
    v = v >> 3u64;
    i -= 1;
  }
}

function appendGnuLongNameTarEntry(buf: ByteBuffer, longName: String, body: String): void {
  // 1. GNU 'L' header + padded longName payload (with NUL terminator)
  let nameWithNul = new ByteBuffer(longName.len + 1);
  nameWithNul.writeView(longName);
  nameWithNul.writeByte(0);

  let hdrL = new ByteBuffer(512);
  hdrL.ensure(512);
  zeroBytes(hdrL.data as usize, 512);
  hdrL.len = 512;
  let tag = String.fromCString("././@LongLink" as usize);
  unsafe {
    for (let i: isize = 0; i < tag.len; i += 1) hdrL.data[i] = tag.data[i];
    hdrL.data[156] = 76u8; // 'L'
    hdrL.data[257] = 117u8; hdrL.data[258] = 115u8; hdrL.data[259] = 116u8;
    hdrL.data[260] = 97u8; hdrL.data[261] = 114u8; hdrL.data[262] = 32u8;
    hdrL.data[263] = 32u8; hdrL.data[264] = 0u8;
  }
  writeTestOctal(hdrL.data, 100, 8, 0o644 as u64);
  writeTestOctal(hdrL.data, 108, 8, 0 as u64);
  writeTestOctal(hdrL.data, 116, 8, 0 as u64);
  writeTestOctal(hdrL.data, 124, 12, nameWithNul.len as u64);
  writeTestOctal(hdrL.data, 136, 12, 0 as u64);
  let sum: u32 = 0 as u32;
  for (let i: isize = 0; i < 512; i += 1) {
    unsafe { sum += (32 as u32) if (i >= 148 && i < 156) else (hdrL.data[i] as u32); }
  }
  writeTestOctal(hdrL.data, 148, 7, sum as u64);
  unsafe { hdrL.data[155] = 32u8; }
  buf.writeBytes(hdrL.data, 512);
  buf.writeBytes(nameWithNul.data, nameWithNul.len);
  let remL = nameWithNul.len % 512;
  if (remL != 0) {
    for (let i: isize = 0; i < 512 - remL; i += 1) buf.writeByte(0);
  }

  // 2. Actual file header with truncated name + payload
  let hdrF = new ByteBuffer(512);
  hdrF.ensure(512);
  zeroBytes(hdrF.data as usize, 512);
  hdrF.len = 512;
  unsafe {
    for (let i: isize = 0; i < 100; i += 1) hdrF.data[i] = longName.data[i];
    hdrF.data[156] = 48u8; // '0'
    hdrF.data[257] = 117u8; hdrF.data[258] = 115u8; hdrF.data[259] = 116u8;
    hdrF.data[260] = 97u8; hdrF.data[261] = 114u8; hdrF.data[262] = 0u8;
    hdrF.data[263] = 48u8; hdrF.data[264] = 48u8;
  }
  writeTestOctal(hdrF.data, 100, 8, 0o644 as u64);
  writeTestOctal(hdrF.data, 108, 8, 0 as u64);
  writeTestOctal(hdrF.data, 116, 8, 0 as u64);
  writeTestOctal(hdrF.data, 124, 12, body.len as u64);
  writeTestOctal(hdrF.data, 136, 12, 0 as u64);
  let sumF: u32 = 0 as u32;
  for (let i: isize = 0; i < 512; i += 1) {
    unsafe { sumF += (32 as u32) if (i >= 148 && i < 156) else (hdrF.data[i] as u32); }
  }
  writeTestOctal(hdrF.data, 148, 7, sumF as u64);
  unsafe { hdrF.data[155] = 32u8; }
  buf.writeBytes(hdrF.data, 512);
  buf.writeView(body);
  let remF = body.len % 512;
  if (remF != 0) {
    for (let i: isize = 0; i < 512 - remF; i += 1) buf.writeByte(0);
  }
}

export function test_tar_pax_long_paths_and_gnu_longname(): i32 {
  arenaInit(16);
  // 180-byte slashless filename
  let slashlessBuf = new ByteBuffer(200);
  for (let i = 0; i < 180; i += 1) slashlessBuf.writeByte(97 + (i % 26));
  let slashlessName = slashlessBuf.toView();

  // 320-byte nested path (> 255 USTAR limit)
  let nestedBuf = new ByteBuffer(340);
  for (let seg = 0; seg < 16; seg += 1) {
    nestedBuf.writeView(String.fromCString("segment_0123456789/" as usize));
  }
  nestedBuf.writeView(String.fromCString("leaf.txt" as usize));
  let nestedName = nestedBuf.toView();

  // UTF-8 filename (café.txt)
  let utf8Buf = new ByteBuffer(16);
  utf8Buf.writeView(String.fromCString("caf" as usize));
  appendCp(utf8Buf, 0x00E9);
  utf8Buf.writeView(String.fromCString(".txt" as usize));
  let utf8Name = utf8Buf.toView();

  let shortName = String.fromCString("short.txt" as usize);
  let p1 = String.fromCString("payload-slashless" as usize);
  let p2 = String.fromCString("payload-nested" as usize);
  let p3 = String.fromCString("payload-utf8" as usize);
  let p4 = String.fromCString("payload-short" as usize);

  let tw = new TarWriter();
  tw.addFile(slashlessName, p1.data, p1.len);
  tw.addFile(nestedName, p2.data, p2.len);
  tw.addFile(utf8Name, p3.data, p3.len);
  tw.addFile(shortName, p4.data, p4.len);
  let archive = tw.finish();

  try {
    let tr = new TarReader(archive.data, archive.len);
    let e1 = tr.next();
    if (e1 == null || !e1.name.equals(slashlessName) || !e1.toView().equals(p1)) return 1;
    let e2 = tr.next();
    if (e2 == null || !e2.name.equals(nestedName) || !e2.toView().equals(p2)) return 2;
    let e3 = tr.next();
    if (e3 == null || !e3.name.equals(utf8Name) || !e3.toView().equals(p3)) return 3;
    let e4 = tr.next();
    if (e4 == null || !e4.name.equals(shortName) || !e4.toView().equals(p4)) return 4;
    if (tr.next() != null) return 5;

    // GNU 'L' LongName entry
    let gnuBuf = new ByteBuffer(4096);
    let gnuBody = String.fromCString("gnu-longname-body" as usize);
    appendGnuLongNameTarEntry(gnuBuf, slashlessName, gnuBody);
    for (let i = 0; i < 1024; i += 1) gnuBuf.writeByte(0);
    let trGnu = new TarReader(gnuBuf.data, gnuBuf.len);
    let eg = trGnu.next();
    if (eg == null || !eg.name.equals(slashlessName) || !eg.toView().equals(gnuBody)) return 6;
    if (trGnu.next() != null) return 7;
  } catch (_e) {
    return 99;
  }
  return 0;
}

export function test_regex_utf8_multibyte_quantifiers(): i32 {
  arenaInit(16);
  try {
    // é+
    let pPlus = new ByteBuffer(8);
    pPlus.writeByte(94); // ^
    appendCp(pPlus, 0x00E9);
    pPlus.writeByte(43); // +
    pPlus.writeByte(36); // $
    let rPlus = Regex.compile(pPlus.toView());

    let h1 = new ByteBuffer(12);
    appendCp(h1, 0x00E9);
    appendCp(h1, 0x00E9);
    appendCp(h1, 0x00E9);
    if (!rPlus.isMatch(h1.toView())) return 1;

    // Must NOT match truncated continuation byte after single é
    let hBad = new ByteBuffer(8);
    appendCp(hBad, 0x00E9);
    hBad.writeByte(0xA9);
    if (rPlus.isMatch(hBad.toView())) return 2;

    // é* matches empty and 2 é's
    let pStar = new ByteBuffer(8);
    pStar.writeByte(94);
    appendCp(pStar, 0x00E9);
    pStar.writeByte(42);
    pStar.writeByte(36);
    let rStar = Regex.compile(pStar.toView());
    if (!rStar.isMatch(String.fromCString("" as usize))) return 3;
    let h2 = new ByteBuffer(8);
    appendCp(h2, 0x00E9);
    appendCp(h2, 0x00E9);
    if (!rStar.isMatch(h2.toView())) return 4;

    // é? matches empty and 1 é, not 2 é's
    let pOpt = new ByteBuffer(8);
    pOpt.writeByte(94);
    appendCp(pOpt, 0x00E9);
    pOpt.writeByte(63);
    pOpt.writeByte(36);
    let rOpt = Regex.compile(pOpt.toView());
    if (!rOpt.isMatch(String.fromCString("" as usize))) return 5;
    let hOne = new ByteBuffer(4);
    appendCp(hOne, 0x00E9);
    if (!rOpt.isMatch(hOne.toView())) return 6;
    if (rOpt.isMatch(h2.toView())) return 7;

    // é{2,3}
    let pRange = new ByteBuffer(12);
    pRange.writeByte(94);
    appendCp(pRange, 0x00E9);
    pRange.writeView(String.fromCString("{2,3}$" as usize));
    let rRange = Regex.compile(pRange.toView());
    if (rRange.isMatch(hOne.toView())) return 8;
    if (!rRange.isMatch(h2.toView())) return 9;
    if (!rRange.isMatch(h1.toView())) return 10;
    let h4 = new ByteBuffer(12);
    appendCp(h4, 0x00E9); appendCp(h4, 0x00E9); appendCp(h4, 0x00E9); appendCp(h4, 0x00E9);
    if (rRange.isMatch(h4.toView())) return 11;

    // 中+ (3-byte UTF-8)
    let pCjk = new ByteBuffer(8);
    pCjk.writeByte(94);
    appendCp(pCjk, 0x4E2D);
    pCjk.writeByte(43);
    pCjk.writeByte(36);
    let rCjk = Regex.compile(pCjk.toView());
    let hCjk = new ByteBuffer(12);
    appendCp(hCjk, 0x4E2D);
    appendCp(hCjk, 0x4E2D);
    if (!rCjk.isMatch(hCjk.toView())) return 12;

    // 😀{2} (4-byte UTF-8)
    let pEmoji = new ByteBuffer(12);
    pEmoji.writeByte(94);
    appendCp(pEmoji, 0x1F600);
    pEmoji.writeView(String.fromCString("{2}$" as usize));
    let rEmoji = Regex.compile(pEmoji.toView());
    let hEmoji2 = new ByteBuffer(12);
    appendCp(hEmoji2, 0x1F600);
    appendCp(hEmoji2, 0x1F600);
    let hEmoji1 = new ByteBuffer(8);
    appendCp(hEmoji1, 0x1F600);
    if (!rEmoji.isMatch(hEmoji2.toView())) return 13;
    if (rEmoji.isMatch(hEmoji1.toView())) return 14;

    // ^café+$
    let pCafe = new ByteBuffer(12);
    pCafe.writeView(String.fromCString("^caf" as usize));
    appendCp(pCafe, 0x00E9);
    pCafe.writeView(String.fromCString("+$" as usize));
    let rCafe = Regex.compile(pCafe.toView());
    let hCafe = new ByteBuffer(12);
    hCafe.writeView(String.fromCString("caf" as usize));
    appendCp(hCafe, 0x00E9);
    appendCp(hCafe, 0x00E9);
    if (!rCafe.isMatch(hCafe.toView())) return 15;
    if (rCafe.isMatch(String.fromCString("caf" as usize))) return 16;
  } catch (_e) {
    return 99;
  }
  return 0;
}
