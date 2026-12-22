// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 19 tests: `@modelscript/std/compress` (LZ4 block/frame + XXHash-32, Zstandard RFC 8878 frame).
import { ErrorKind } from "@modelscript/std/core/error";
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { bytesEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  Lz4,
  Zstd,
  lz4CompressBlock,
  lz4CompressFrame,
  lz4DecompressBlock,
  lz4DecompressFrame,
  lz4DecompressFrameWithLimit,
  xxHash32,
  zstdCompress,
  zstdDecompress,
  zstdDecompressWithLimit,
} from "@modelscript/std/compress";

function sv(s: u8*): String {
  return String.fromCString(s as usize);
}

function hexNibble(c: u8): i32 {
  if (c >= 48u8 && c <= 57u8) return (c - 48u8) as i32;
  if (c >= 97u8 && c <= 102u8) return (c - 87u8) as i32;
  if (c >= 65u8 && c <= 70u8) return (c - 55u8) as i32;
  return -1;
}

function cstrLen(s: u8*): isize {
  let n: isize = 0;
  unsafe { while (s[n] != 0u8) n += 1; }
  return n;
}

function decodeHex(hex: u8*): u8* {
  let n = cstrLen(hex);
  let byteLen = n / 2;
  unsafe {
    let out = alloc((byteLen if byteLen > 0 else 1) as usize) as u8*;
    for (let i: isize = 0; i < byteLen; i += 1) {
      out[i] = ((hexNibble(hex[i * 2]) << 4) | hexNibble(hex[i * 2 + 1])) as u8;
    }
    return out;
  }
}

function cloneBytes(src: u8*, len: isize): u8* {
  unsafe {
    let dst = alloc((len if len > 0 else 1) as usize) as u8*;
    for (let i: isize = 0; i < len; i += 1) {
      dst[i] = src[i];
    }
    return dst;
  }
}

function makeIncompressible(len: isize): u8* {
  unsafe {
    let buf = alloc(len as usize) as u8*;
    let x: u32 = 0x12345678 as u32;
    for (let i: isize = 0; i < len; i += 1) {
      x = x ^ (x << (13 as u32));
      x = x ^ (x >> (17 as u32));
      x = x ^ (x << (5 as u32));
      buf[i] = (x & (0xFF as u32)) as u8;
    }
    return buf;
  }
}

function readU32LE(p: u8*, off: isize): u32 {
  unsafe {
    return (p[off] as u32) |
      ((p[off + 1] as u32) << (8 as u32)) |
      ((p[off + 2] as u32) << (16 as u32)) |
      ((p[off + 3] as u32) << (24 as u32));
  }
}

// ---------- XXHash-32 official vectors ----------

export function test_xxhash32_vectors(): i32 {
  arenaInit(16);

  if (xxHash32(0 as u8*, 0, 0 as u32) != (0x02CC5D05 as u32)) return 1;
  if (xxHash32(0 as u8*, 0, 0x9E3779B1 as u32) != (0x36B78AE7 as u32)) return 2;

  let abc = sv("abc" as u8*);
  if (xxHash32(abc.data, abc.len, 0 as u32) != (0x32D153FF as u32)) return 3;

  // 32-byte input exercises the 4-stripe accumulator path.
  unsafe {
    let seq = alloc(32) as u8*;
    for (let i: isize = 0; i < 32; i += 1) seq[i] = i as u8;
    if (xxHash32(seq, 32, 0 as u32) != (0x830741C1 as u32)) return 4;
    if (xxHash32(seq, 32, 0x42 as u32) != (0x5D1E4D94 as u32)) return 5;
  }

  return 0;
}

// ---------- LZ4 block codec ----------

export function test_lz4_block_roundtrips(): i32 {
  arenaInit(16);

  // Empty block.
  let emptyComp = new ByteBuffer(16);
  lz4CompressBlock(0 as u8*, 0, emptyComp);
  if (emptyComp.len != 0) return 1;
  let emptyDec = lz4DecompressBlock(emptyComp.data, emptyComp.len, 64) catch (e) { let _e = e; return 2; };
  if (emptyDec.len != 0) return 3;

  // Small (< 12 bytes, literal-only path).
  let small = sv("Hi, LZ4!" as u8*);
  let smallComp = new ByteBuffer(32);
  lz4CompressBlock(small.data, small.len, smallComp);
  let smallDec = lz4DecompressBlock(smallComp.data, smallComp.len, 64) catch (e) { let _e = e; return 4; };
  if (!smallDec.toView().equals(small)) return 5;

  // Exactly 15 and 300 literals (tests extended literal length encoding).
  let lit300 = makeIncompressible(300);
  let lit300Comp = new ByteBuffer(400);
  lz4CompressBlock(lit300, 300, lit300Comp);
  let lit300Dec = lz4DecompressBlock(lit300Comp.data, lit300Comp.len, 512) catch (e) { let _e = e; return 6; };
  if (lit300Dec.len != 300 || !bytesEqual(lit300Dec.data as usize, lit300 as usize, 300)) return 7;

  // Repetitive payload (exercises overlapping offset=1 RLE match & extended match length).
  unsafe {
    let rep = alloc(4096) as u8*;
    for (let i: isize = 0; i < 4096; i += 1) rep[i] = 65u8; // 'A'
    let repComp = new ByteBuffer(256);
    lz4CompressBlock(rep, 4096, repComp);
    if (repComp.len >= 128) return 8;
    let repDec = lz4DecompressBlock(repComp.data, repComp.len, 4096) catch (e) { let _e = e; return 9; };
    if (repDec.len != 4096 || !bytesEqual(repDec.data as usize, rep as usize, 4096)) return 10;

    // Zip-bomb limit rejection on block decompression.
    let capped = false;
    let _r = lz4DecompressBlock(repComp.data, repComp.len, 1024) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) capped = true;
    };
    if (!capped) return 11;
  }

  // Invalid offset (0) must be rejected with InvalidInput.
  unsafe {
    let badOff = alloc(4) as u8*;
    badOff[0] = 0x10u8; // 1 literal, matchlen-4=0
    badOff[1] = 65u8;
    badOff[2] = 0u8;
    badOff[3] = 0u8;
    let badOffErr = false;
    let _bo = lz4DecompressBlock(badOff, 4, 64) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) badOffErr = true;
    };
    if (!badOffErr) return 12;

    // Truncated match offset must be rejected with UnexpectedEof.
    let truncErr = false;
    let _tr = lz4DecompressBlock(badOff, 3, 64) catch (e) {
      if (e.kind == ErrorKind.UnexpectedEof) truncErr = true;
    };
    if (!truncErr) return 13;
  }

  return 0;
}

// ---------- LZ4 Frame Format v1.6.4 ----------

export function test_lz4_frame_roundtrips_and_errors(): i32 {
  arenaInit(16);

  // 1. Empty payload.
  let emptyFrame = lz4CompressFrame(0 as u8*, 0);
  if (readU32LE(emptyFrame.data, 0) != (0x184D2204 as u32)) return 1;
  let emptyOut = lz4DecompressFrame(emptyFrame.data, emptyFrame.len) catch (e) { let _e = e; return 2; };
  if (emptyOut.len != 0) return 3;

  // 2. Small payload via Lz4 static helpers.
  let small = sv("ModelScript LZ4!" as u8*);
  let smallFrame = Lz4.compress(small.data, small.len);
  let smallOut = Lz4.decompress(smallFrame.data, smallFrame.len) catch (e) { let _e = e; return 4; };
  if (!smallOut.toView().equals(small)) return 5;

  // 3. Repetitive multi-KB payload (must compress substantially).
  let repBuf = new ByteBuffer(12000);
  for (let i: i32 = 0; i < 400; i += 1) {
    repBuf.writeString("LZ4_FRAME_REPEAT_PATTERN_0123\n" as u8*);
  }
  let rep = repBuf.toView();
  let repFrame = lz4CompressFrame(rep.data, rep.len);
  if (repFrame.len >= rep.len / 4) return 6;
  let repOut = lz4DecompressFrame(repFrame.data, repFrame.len) catch (e) { let _e = e; return 7; };
  if (!repOut.toView().equals(rep)) return 8;

  // 4. Incompressible payload (exercises stored uncompressed block fallback).
  let incomp = makeIncompressible(8192);
  let incompFrame = lz4CompressFrame(incomp, 8192);
  let incompOut = lz4DecompressFrame(incompFrame.data, incompFrame.len) catch (e) { let _e = e; return 9; };
  if (incompOut.len != 8192 || !bytesEqual(incompOut.data as usize, incomp as usize, 8192)) return 10;

  // 5. Multi-block payload (> 64 KiB).
  let bigLen: isize = 80000;
  unsafe {
    let big = alloc(bigLen as usize) as u8*;
    for (let i: isize = 0; i < bigLen; i += 1) {
      big[i] = ((i % 97) + 32) as u8;
    }
    let bigFrame = lz4CompressFrame(big, bigLen);
    if (bigFrame.len >= bigLen / 2) return 11;
    let bigOut = lz4DecompressFrame(bigFrame.data, bigFrame.len) catch (e) { let _e = e; return 12; };
    if (bigOut.len != bigLen || !bytesEqual(bigOut.data as usize, big as usize, bigLen)) return 13;

    // 6. Magic byte tamper -> InvalidInput.
    let badMagic = cloneBytes(repFrame.data, repFrame.len);
    badMagic[0] = badMagic[0] ^ 0xFFu8;
    let magicErr = false;
    let _me = lz4DecompressFrame(badMagic, repFrame.len) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) magicErr = true;
    };
    if (!magicErr) return 14;

    // 7. Header checksum tamper -> InvalidInput.
    let badHc = cloneBytes(repFrame.data, repFrame.len);
    badHc[14] = badHc[14] ^ 0x01u8; // magic(4) + flg(1) + bd(1) + contentSize(8) = offset 14
    let hcErr = false;
    let _he = lz4DecompressFrame(badHc, repFrame.len) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) hcErr = true;
    };
    if (!hcErr) return 15;

    // 8. Content checksum tamper -> InvalidInput.
    let badCc = cloneBytes(repFrame.data, repFrame.len);
    badCc[repFrame.len - 1] = badCc[repFrame.len - 1] ^ 0x01u8;
    let ccErr = false;
    let _ce = lz4DecompressFrame(badCc, repFrame.len) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) ccErr = true;
    };
    if (!ccErr) return 16;

    // 9. Zip-bomb limit rejection (declared content size > maxOut AND class helper).
    let limitErr = false;
    let _le = lz4DecompressFrameWithLimit(repFrame.data, repFrame.len, 1024) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) limitErr = true;
    };
    if (!limitErr) return 17;

    let classLimitErr = false;
    let _cle = Lz4.decompressWithLimit(bigFrame.data, bigFrame.len, 10000) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) classLimitErr = true;
    };
    if (!classLimitErr) return 18;
  }

  // 10. Frame without C.Size bit (so limit is enforced during block decode).
  let noSizeFrame = new ByteBuffer(64);
  // magic LE
  noSizeFrame.writeByte(0x04);
  noSizeFrame.writeByte(0x22);
  noSizeFrame.writeByte(0x4D);
  noSizeFrame.writeByte(0x18);
  // FLG = 0x64 (ver=01, B.Indep=1, C.Checksum=1, no C.Size), BD = 0x40
  noSizeFrame.writeByte(0x64);
  noSizeFrame.writeByte(0x40);
  unsafe {
    let descHc = (xxHash32((noSizeFrame.data as usize + 4) as u8*, 2, 0 as u32) >> (8 as u32)) & (0xFF as u32);
    noSizeFrame.writeByte(descHc as i32);
  }
  let blockComp = new ByteBuffer(128);
  unsafe {
    let ones = alloc(500) as u8*;
    for (let i: isize = 0; i < 500; i += 1) ones[i] = 49u8;
    lz4CompressBlock(ones, 500, blockComp);
    let bl = blockComp.len as u32;
    noSizeFrame.writeByte((bl & (255 as u32)) as i32);
    noSizeFrame.writeByte(((bl >> (8 as u32)) & (255 as u32)) as i32);
    noSizeFrame.writeByte(((bl >> (16 as u32)) & (255 as u32)) as i32);
    noSizeFrame.writeByte(((bl >> (24 as u32)) & (255 as u32)) as i32);
    noSizeFrame.writeBytes(blockComp.data, blockComp.len);
    // EndMark
    noSizeFrame.writeByte(0); noSizeFrame.writeByte(0); noSizeFrame.writeByte(0); noSizeFrame.writeByte(0);
    let cc = xxHash32(ones, 500, 0 as u32);
    noSizeFrame.writeByte((cc & (255 as u32)) as i32);
    noSizeFrame.writeByte(((cc >> (8 as u32)) & (255 as u32)) as i32);
    noSizeFrame.writeByte(((cc >> (16 as u32)) & (255 as u32)) as i32);
    noSizeFrame.writeByte(((cc >> (24 as u32)) & (255 as u32)) as i32);

    let nsOut = lz4DecompressFrame(noSizeFrame.data, noSizeFrame.len) catch (e) { let _e = e; return 19; };
    if (nsOut.len != 500 || !bytesEqual(nsOut.data as usize, ones as usize, 500)) return 20;
  }
  let nsLimitErr = false;
  let _nsle = lz4DecompressFrameWithLimit(noSizeFrame.data, noSizeFrame.len, 100) catch (e) {
    if (e.kind == ErrorKind.OutOfBounds) nsLimitErr = true;
  };
  if (!nsLimitErr) return 21;

  return 0;
}

// ---------- Zstandard (RFC 8878) ----------

export function test_zstd_roundtrips_interop_and_errors(): i32 {
  arenaInit(16);

  // 1. Empty payload matches exact /usr/bin/zstd -c --check output byte-for-byte.
  let emptyFrame = zstdCompress(0 as u8*, 0);
  let refEmptyHex = "28b52ffd240001000099e9d851" as u8*;
  let refEmpty = decodeHex(refEmptyHex);
  let refEmptyLen = cstrLen(refEmptyHex) / 2;
  if (emptyFrame.len != refEmptyLen || !bytesEqual(emptyFrame.data as usize, refEmpty as usize, refEmptyLen)) {
    return 1;
  }
  let emptyOut = zstdDecompress(emptyFrame.data, emptyFrame.len) catch (e) { let _e = e; return 2; };
  if (emptyOut.len != 0) return 3;

  // 2. Interop: real /usr/bin/zstd raw frame with Window_Descriptor + XXH64 checksum.
  let refHelloHex = "28b52ffd045889000048656c6c6f2c205a7374616e6461726421ace5e4bf" as u8*;
  let refHello = decodeHex(refHelloHex);
  let refHelloLen = cstrLen(refHelloHex) / 2;
  let helloOut = zstdDecompress(refHello, refHelloLen) catch (e) { let _e = e; return 4; };
  if (!helloOut.toView().equals(sv("Hello, Zstandard!" as u8*))) return 5;

  // 3. Small payload via Zstd static helpers.
  let small = sv("Zstd RFC 8878 test" as u8*);
  let smallFrame = Zstd.compress(small.data, small.len);
  if (readU32LE(smallFrame.data, 0) != (0xFD2FB528 as u32)) return 6;
  let smallOut = Zstd.decompress(smallFrame.data, smallFrame.len) catch (e) { let _e = e; return 7; };
  if (!smallOut.toView().equals(small)) return 8;

  // 4. All-identical bytes (RLE block encoding: 4096 bytes should shrink to < 32 bytes).
  unsafe {
    let rle = alloc(4096) as u8*;
    for (let i: isize = 0; i < 4096; i += 1) rle[i] = 90u8; // 'Z'
    let rleFrame = zstdCompress(rle, 4096);
    if (rleFrame.len >= 32) return 9;
    let rleOut = zstdDecompress(rleFrame.data, rleFrame.len) catch (e) { let _e = e; return 10; };
    if (rleOut.len != 4096 || !bytesEqual(rleOut.data as usize, rle as usize, 4096)) return 11;

    // 5. Mixed payload (Raw + RLE + Raw blocks, verifying mid-stream RLE extraction).
    let mixed = new ByteBuffer(2048);
    mixed.writeString("HEAD_RAW_SECTION_1234567890" as u8*);
    for (let i: i32 = 0; i < 512; i += 1) mixed.writeByte(0);
    mixed.writeString("MID_BYTES_XYZ" as u8*);
    for (let i: i32 = 0; i < 300; i += 1) mixed.writeByte(0xAA);
    mixed.writeString("TAIL_END" as u8*);
    let mixedView = mixed.toView();
    let mixedFrame = zstdCompress(mixedView.data, mixedView.len);
    if (mixedFrame.len >= mixedView.len / 2) return 12;
    let mixedOut = zstdDecompress(mixedFrame.data, mixedFrame.len) catch (e) { let _e = e; return 13; };
    if (!mixedOut.toView().equals(mixedView)) return 14;

    // 6. Multi-KB incompressible payload > 128 KiB (exercises FCS_Flag=2 4-byte content size & multi-block raw).
    let bigLen: isize = 140000;
    let big = makeIncompressible(bigLen);
    let bigFrame = zstdCompress(big, bigLen);
    let bigOut = zstdDecompress(bigFrame.data, bigFrame.len) catch (e) { let _e = e; return 15; };
    if (bigOut.len != bigLen || !bytesEqual(bigOut.data as usize, big as usize, bigLen)) return 16;

    // 7. Magic tamper -> InvalidInput.
    let badMagic = cloneBytes(rleFrame.data, rleFrame.len);
    badMagic[0] = badMagic[0] ^ 0xFFu8;
    let magicErr = false;
    let _me = zstdDecompress(badMagic, rleFrame.len) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) magicErr = true;
    };
    if (!magicErr) return 17;

    // 8. Checksum tamper -> InvalidInput.
    let badCc = cloneBytes(mixedFrame.data, mixedFrame.len);
    badCc[mixedFrame.len - 1] = badCc[mixedFrame.len - 1] ^ 0x40u8;
    let ccErr = false;
    let _ce = zstdDecompress(badCc, mixedFrame.len) catch (e) {
      if (e.kind == ErrorKind.InvalidInput) ccErr = true;
    };
    if (!ccErr) return 18;

    // 9. Zip-bomb limit rejection (declared content size > maxOut).
    let limitErr = false;
    let _le = zstdDecompressWithLimit(rleFrame.data, rleFrame.len, 1024) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) limitErr = true;
    };
    if (!limitErr) return 19;

    let classLimitErr = false;
    let _cle = Zstd.decompressWithLimit(bigFrame.data, bigFrame.len, 65536) catch (e) {
      if (e.kind == ErrorKind.OutOfBounds) classLimitErr = true;
    };
    if (!classLimitErr) return 20;
  }

  // 10. Real /usr/bin/zstd compressed RLE literals block (type=2) decodes to 1000 'Z' bytes.
  let compBlkHex = "28b52ffd04584d0000105a5a0100e32b80051a490214" as u8*;
  let compBlk = decodeHex(compBlkHex);
  let compBlkLen = cstrLen(compBlkHex) / 2;
  let cbOut = zstdDecompress(compBlk, compBlkLen) catch (e) { let _e = e; return 21; };
  if (cbOut.len != 1000) return 21;
  for (let i: isize = 0; i < 1000; i += 1) {
    unsafe { if (cbOut.data[i] != 90u8) return 21; }
  }

  // 11. Truncated frame -> UnexpectedEof.
  let truncErr = false;
  let _te = zstdDecompress(refHello, 10) catch (e) {
    if (e.kind == ErrorKind.UnexpectedEof) truncErr = true;
  };
  if (!truncErr) return 22;

  return 0;
}
