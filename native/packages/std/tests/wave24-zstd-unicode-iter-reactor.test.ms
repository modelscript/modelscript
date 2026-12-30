// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 24 regression tests:
// - Real LZ77 + predefined FSE zstdCompress (ratio + round-trip across sizes)
// - Incremental streaming DeflateEncoder / GzipEncoder (> 32 KiB) & ZstdEncoder/ZstdDecoder
// - Hangul algorithmic NFD/NFC, Cyrillic/Arabic/Greek NFC/NFD, UAX #29 nextGraphemeEnd/graphemeCount
// - CLDR plural rules (ru, pl, fr, ja, ar) & locale-aware Collator (tr, de, es, sv)
// - Value-struct fluent Iter<It, T> & IterStep<T>
// - Formatter.f64Shortest / fmtShortest, Error.withLocation / withFrame / formatTrace
// - Reactor.setBatchPollBackend single-call multi-fd wakeup
import { Vector, VectorIter } from "@modelscript/std/coll/vector";
import { FilterIter, SkipIter, TakeIter, filterIter, iterOf, skipIter, takeIter } from "@modelscript/std/coll/iter-ops";
import {
  DeflateEncoder,
  GzipDecoder,
  GzipEncoder,
  InflateDecoder,
  ZstdDecoder,
  ZstdEncoder,
  zstdCompress,
  zstdDecompress,
} from "@modelscript/std/compress";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { IterStep } from "@modelscript/std/core/iter";
import { Formatter, fmtShortest } from "@modelscript/std/fmt";
import { Collator, Locale, PluralCategory, isRtlLanguage, selectPluralCategory } from "@modelscript/std/i18n";
import { InputStream, OutputStream } from "@modelscript/std/io/stream";
import { arenaInit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { INTEREST_READ, INTEREST_WRITE, Reactor } from "@modelscript/std/sync";
import { POLL_READ, POLL_WRITE } from "@modelscript/std/sys/pal/poll";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  graphemeCount,
  nextGraphemeEnd,
  normalizeNfcUtf8,
  normalizeNfdUtf8,
} from "@modelscript/std/text/unicode";

class MemOut implements OutputStream {
  buf: ByteBuffer;

  constructor(cap: isize) {
    this.buf = new ByteBuffer(cap);
  }

  write(data: u8*, len: usize): i32 throws Error {
    if ((data as usize) != 0 && len > 0) {
      this.buf.writeBytes(data, len as isize);
    }
    return len as i32;
  }

  flush(): void throws Error {}
}

class MemIn implements InputStream {
  data: u8*;
  len: isize;
  pos: isize;

  constructor(data: u8*, len: isize) {
    this.data = data;
    this.len = len;
    this.pos = 0;
  }

  read(buffer: u8*, len: usize): i32 throws Error {
    let rem = this.len - this.pos;
    if (rem <= 0 || len == 0 || (buffer as usize) == 0) return 0;
    let take = rem;
    if ((len as isize) < take) take = len as isize;
    copyBytes(buffer as usize, (this.data as usize) + (this.pos as usize), take as usize);
    this.pos += take;
    return take as i32;
  }
}

function bytesEqual(a: u8*, aLen: isize, b: u8*, bLen: isize): bool {
  if (aLen != bLen) return false;
  unsafe {
    for (let i: isize = 0; i < aLen; i += 1) {
      if (a[i] != b[i]) return false;
    }
  }
  return true;
}

export function test_zstd_lz77_fse_compress_ratio_and_roundtrip(): i32 {
  arenaInit(16);
  // Build repetitive structured text with no long RLE runs (~4 KiB).
  let src = new ByteBuffer(4200);
  for (let i: i32 = 0; i < 60; i += 1) {
    src.writeString("{\"event\":\"metric\",\"service\":\"compiler\",\"ok\":true,\"name\":\"wave24\"}\n" as u8*);
  }

  let comp = zstdCompress(src.data, src.len);
  // Must achieve < 40% of original size via real LZ77 + FSE compressed blocks.
  if (comp.len * 10 >= src.len * 4) return 1;

  try {
    let dec = zstdDecompress(comp.data, comp.len);
    if (!bytesEqual(dec.data, dec.len, src.data, src.len)) return 2;

    // Small payload round-trip.
    let small = "hello zstd!";
    let sc = zstdCompress(small.data, small.len);
    let sd = zstdDecompress(sc.data, sc.len);
    if (!sd.toView().equals(small)) return 3;

    // Incompressible pseudo-random bytes fall back cleanly to Raw block.
    let rnd = new ByteBuffer(256);
    let x: u32 = 0x12345678 as u32;
    for (let k: i32 = 0; k < 256; k += 1) {
      x = x * (1664525 as u32) + (1013904223 as u32);
      rnd.writeByte(((x >> (16 as u32)) & (0xFF as u32)) as i32);
    }
    let rc = zstdCompress(rnd.data, rnd.len);
    let rd = zstdDecompress(rc.data, rc.len);
    if (!bytesEqual(rd.data, rd.len, rnd.data, rnd.len)) return 4;

    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_streaming_deflate_gzip_zstd_multichunk(): i32 {
  arenaInit(16);
  // Build ~70 KiB input (> 2x 32 KiB streaming window) to exercise incremental flushing.
  let src = new ByteBuffer(72000);
  let pattern = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ-_";
  for (let i: i32 = 0; i < 1100; i += 1) {
    src.writeView(pattern);
  }

  try {
    // 1. DeflateEncoder / InflateDecoder multi-chunk
    let dOut = new MemOut(8192);
    let dEnc = new DeflateEncoder(dOut);
    dEnc.write(src.data, src.len as usize);
    dEnc.finish();
    let dIn = new MemIn(dOut.buf.data, dOut.buf.len);
    let dDec = new InflateDecoder(dIn);
    let dBack = dDec.readAll();
    if (!bytesEqual(dBack.data, dBack.len, src.data, src.len)) return 1;

    // 2. GzipEncoder / GzipDecoder multi-chunk
    let gOut = new MemOut(8192);
    let gEnc = new GzipEncoder(gOut);
    gEnc.write(src.data, src.len as usize);
    gEnc.finish();
    let gIn = new MemIn(gOut.buf.data, gOut.buf.len);
    let gDec = new GzipDecoder(gIn);
    let gBack = gDec.readAll();
    if (!bytesEqual(gBack.data, gBack.len, src.data, src.len)) return 2;

    // 3. ZstdEncoder / ZstdDecoder
    let zOut = new MemOut(8192);
    let zEnc = new ZstdEncoder(zOut);
    zEnc.write(src.data, src.len as usize);
    zEnc.finish();
    let zIn = new MemIn(zOut.buf.data, zOut.buf.len);
    let zDec = new ZstdDecoder(zIn);
    let zBack = zDec.readAll();
    if (!bytesEqual(zBack.data, zBack.len, src.data, src.len)) return 3;

    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_unicode_hangul_scripts_and_graphemes(): i32 {
  arenaInit(16);
  // Hangul algorithmic NFD/NFC round-trip: "한글"
  let hangul = "한글";
  let nfd = normalizeNfdUtf8(hangul);
  // Each Hangul LVT syllable decomposes into 3 Jamo x 3 UTF-8 bytes = 9 bytes -> 18 bytes total.
  if (assertEqual(nfd.len as i32, 18) != 0) return 1;
  let nfc = normalizeNfcUtf8(nfd);
  if (!nfc.equals(hangul)) return 2;

  // Cyrillic "Ё" (U+0401) -> NFD (Е + U+0308) -> NFC "Ё".
  let cyr = "Ё";
  let cyrNfd = normalizeNfdUtf8(cyr);
  if (assertEqual(cyrNfd.len as i32, 4) != 0) return 3;
  if (!normalizeNfcUtf8(cyrNfd).equals(cyr)) return 4;

  // Arabic "أ" (U+0623) -> NFD (ا + U+0654) -> NFC "أ".
  let ar = "أ";
  let arNfd = normalizeNfdUtf8(ar);
  if (assertEqual(arNfd.len as i32, 4) != 0) return 5;
  if (!normalizeNfcUtf8(arNfd).equals(ar)) return 6;

  // Greek "ά" (U+03AC) -> NFD (α + U+0301) -> NFC "ά".
  let gr = "ά";
  let grNfd = normalizeNfdUtf8(gr);
  if (assertEqual(grNfd.len as i32, 4) != 0) return 7;
  if (!normalizeNfcUtf8(grNfd).equals(gr)) return 8;

  // UAX #29 grapheme clusters.
  let eAcute = new ByteBuffer(4);
  eAcute.writeByte(0x65); eAcute.writeByte(0xCC); eAcute.writeByte(0x81);
  if (assertEqual(graphemeCount("a\r\nb") as i32, 3) != 0) return 9;
  if (assertEqual(graphemeCount(eAcute.toView()) as i32, 1) != 0) return 10;
  if (assertEqual(graphemeCount("🇺🇸") as i32, 1) != 0) return 11;
  if (assertEqual(graphemeCount("👨‍👩‍👧") as i32, 1) != 0) return 12;
  if (assertEqual(graphemeCount(nfd) as i32, 2) != 0) return 13;
  if (assertEqual(nextGraphemeEnd("a\r\nb", 0) as i32, 1) != 0) return 14;
  if (assertEqual(nextGraphemeEnd("a\r\nb", 1) as i32, 3) != 0) return 15;

  return 0;
}

export function test_i18n_plurals_and_locale_collator(): i32 {
  arenaInit(16);
  // CLDR plural rules.
  if (selectPluralCategory("ru", 1 as i64) != PluralCategory.One) return 1;
  if (selectPluralCategory("ru", 2 as i64) != PluralCategory.Few) return 2;
  if (selectPluralCategory("ru", 5 as i64) != PluralCategory.Many) return 3;
  if (selectPluralCategory("ru", 11 as i64) != PluralCategory.Many) return 4;
  if (selectPluralCategory("pl", 1 as i64) != PluralCategory.One) return 5;
  if (selectPluralCategory("pl", 22 as i64) != PluralCategory.Few) return 6;
  if (selectPluralCategory("pl", 21 as i64) != PluralCategory.Many) return 7;
  if (selectPluralCategory("fr", 0 as i64) != PluralCategory.One) return 8;
  if (selectPluralCategory("fr", 2 as i64) != PluralCategory.Other) return 9;
  if (selectPluralCategory("ja", 1 as i64) != PluralCategory.Other) return 10;
  if (selectPluralCategory("ar", 2 as i64) != PluralCategory.Two) return 11;
  if (!isRtlLanguage("yi") || !isRtlLanguage("ps")) return 12;

  // Turkish dotted/dotless I.
  let tr = new Collator(Locale.parse("tr-TR"), true);
  if (tr.compare("İ", "i") != 0) return 13;
  if (tr.compare("I", "ı") != 0) return 14;

  // German ß == ss.
  let de = new Collator(Locale.parse("de-DE"), true);
  if (de.compare("straße", "strasse") != 0) return 15;

  // Spanish ñ sorts between n and o.
  let es = new Collator(Locale.parse("es-ES"), true);
  if (es.compare("n", "ñ") >= 0) return 16;
  if (es.compare("ñ", "o") >= 0) return 17;

  // Swedish å < ä < ö after z.
  let sv = new Collator(Locale.parse("sv-SE"), true);
  if (sv.compare("z", "å") >= 0) return 18;
  if (sv.compare("å", "ä") >= 0) return 19;
  if (sv.compare("ä", "ö") >= 0) return 20;

  return 0;
}

function isEven(x: i32): bool {
  return (x & 1) == 0;
}

export function test_fluent_iter_and_iter_step(): i32 {
  arenaInit(16);
  let v = new Vector<i32>(8);
  for (let i: i32 = 1; i <= 8; i += 1) {
    v.push(i);
  }
  let i0 = iterOf<VectorIter<i32>, i32>(v.iter());
  let i1 = filterIter<VectorIter<i32>, i32>(i0, isEven);
  let i2 = skipIter<FilterIter<VectorIter<i32>, i32>, i32>(i1, 1);
  let i3 = takeIter<SkipIter<FilterIter<VectorIter<i32>, i32>, i32>, i32>(i2, 2);
  let res = i3.collect();
  if (assertEqual(res.len as i32, 2) != 0) return 1;
  if (assertEqual(res.getUnchecked(0), 4) != 0) return 2;
  if (assertEqual(res.getUnchecked(1), 6) != 0) return 3;

  let step: IterStep<i32> = IterStep<i32>.Yield(42);
  let got: i32 = 0;
  switch (step) {
    IterStep.Done => { return 4; }
    IterStep.Yield(val) => { got = val; }
  }
  if (assertEqual(got, 42) != 0) return 5;
  return 0;
}

let gBatchCalls: i32 = 0;
let gBatchCount: i32 = 0;

function fakeBatchPoll(fdsPtr: usize, count: i32, _timeoutMs: i32): i32 {
  gBatchCalls += 1;
  gBatchCount = count;
  unsafe {
    // Mark fd 10 readable and fd 20 writable.
    for (let i: i32 = 0; i < count; i += 1) {
      let slot = fdsPtr + (i as usize) * 8;
      let fd = load<i32>(slot);
      if (fd == 10) {
        store<i16>(slot + 6, POLL_READ as i16);
      } else if (fd == 20) {
        store<i16>(slot + 6, POLL_WRITE as i16);
      }
    }
  }
  return 2;
}

function dummyTask(_ctx: usize): bool {
  return true;
}

export function test_formatter_error_trace_and_batch_reactor(): i32 {
  arenaInit(16);
  // Formatter Dragon4 shortest representation.
  if (!fmtShortest(0.1).equals("0.1")) return 1;
  if (!fmtShortest(1.0000000000000002).equals("1.0000000000000002")) return 2;
  let fmt = new Formatter();
  fmt.text("x=").f64Shortest(0.3);
  if (!fmt.toView().equals("x=0.3")) return 3;

  // Error stack traces.
  let e = Error.withLocation(ErrorKind.InvalidInput, 0, "bad cfg", "cfg.ms", 12)
    .withFrame("loadCfg", "app.ms", 44);
  if (!e.hasTrace()) return 4;
  let trace = e.formatTrace();
  if (!trace.contains("bad cfg")) return 5;
  if (!trace.contains("loadCfg (app.ms:44)")) return 6;
  if (!trace.contains("(cfg.ms:12)")) return 7;

  // Reactor single-call multi-fd batch polling.
  gBatchCalls = 0;
  gBatchCount = 0;
  let r = new Reactor();
  r.setBatchPollBackend(fakeBatchPoll);
  let t1 = r.executor.spawn(dummyTask, 0);
  let t2 = r.executor.spawn(dummyTask, 0);
  r.registerInterest(10, INTEREST_READ, r.executor.waker(t1));
  r.registerInterest(20, INTEREST_WRITE, r.executor.waker(t2));
  let woken = r.pollOs(5000000 as u64);
  if (assertEqual(gBatchCalls, 1) != 0) return 8;
  if (assertEqual(gBatchCount, 2) != 0) return 9;
  if (assertEqual(woken, 2) != 0) return 10;

  return 0;
}
