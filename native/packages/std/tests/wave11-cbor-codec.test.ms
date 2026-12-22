// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 11D: RFC 8949 CBOR encoder & zero-copy pull decoder verification.
import { arenaAllocatedBytes, arenaInit } from "@modelscript/std/mem/arena";
import { abs } from "@modelscript/std/core/math";
import { String } from "@modelscript/std/text/string";
import { CborKind, CborReader, CborWriter } from "@modelscript/std/data/cbor";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function bytesEq(got: Slice<u8>, expected: u8*, expLen: isize): bool {
  if (got.len != expLen) return false;
  for (let i: isize = 0; i < expLen; i += 1) {
    unsafe { if (got.data[i] != expected[i]) return false; }
  }
  return true;
}

@effects(no_alloc)
function peekCheck(r: CborReader): CborKind {
  return r.peekKind();
}

export function test_cbor_canonical_vectors(): i32 {
  arenaInit(4);
  let w = new CborWriter();

  // Unsigned integers: 0, 23, 24, 255, 256, 65535, 65536, 2^32
  w.writeU64(0u64);
  let e0: u8[] = [0x00u8];
  if (!bytesEq(w.toBytes(), e0.data, e0.len)) return 1;

  w.clear();
  if (w.len() != 0) return 2;
  w.writeU64(23u64);
  let e23: u8[] = [0x17u8];
  if (!bytesEq(w.toBytes(), e23.data, e23.len)) return 3;

  w.clear();
  w.writeU64(24u64);
  let e24: u8[] = [0x18u8, 0x18u8];
  if (!bytesEq(w.toBytes(), e24.data, e24.len)) return 4;

  w.clear();
  w.writeU64(255u64);
  let e255: u8[] = [0x18u8, 0xffu8];
  if (!bytesEq(w.toBytes(), e255.data, e255.len)) return 5;

  w.clear();
  w.writeU64(256u64);
  let e256: u8[] = [0x19u8, 0x01u8, 0x00u8];
  if (!bytesEq(w.toBytes(), e256.data, e256.len)) return 6;

  w.clear();
  w.writeU64(65535u64);
  let e65535: u8[] = [0x19u8, 0xffu8, 0xffu8];
  if (!bytesEq(w.toBytes(), e65535.data, e65535.len)) return 7;

  w.clear();
  w.writeU64(65536u64);
  let e65536: u8[] = [0x1au8, 0x00u8, 0x01u8, 0x00u8, 0x00u8];
  if (!bytesEq(w.toBytes(), e65536.data, e65536.len)) return 8;

  w.clear();
  w.writeU64(0x100000000u64);
  let eU64: u8[] = [0x1bu8, 0x00u8, 0x00u8, 0x00u8, 0x01u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8];
  if (!bytesEq(w.toBytes(), eU64.data, eU64.len)) return 9;

  // Signed negative integers: -1, -24, -25, -1000, INT64_MIN
  w.clear();
  w.writeI64(-1 as i64);
  let em1: u8[] = [0x20u8];
  if (!bytesEq(w.toBytes(), em1.data, em1.len)) return 10;

  w.clear();
  w.writeI64(-24 as i64);
  let em24: u8[] = [0x37u8];
  if (!bytesEq(w.toBytes(), em24.data, em24.len)) return 11;

  w.clear();
  w.writeI64(-25 as i64);
  let em25: u8[] = [0x38u8, 0x18u8];
  if (!bytesEq(w.toBytes(), em25.data, em25.len)) return 12;

  w.clear();
  w.writeI64(-1000 as i64);
  let em1000: u8[] = [0x39u8, 0x03u8, 0xe7u8];
  if (!bytesEq(w.toBytes(), em1000.data, em1000.len)) return 13;

  w.clear();
  let i64Min: i64 = (-9223372036854775807 as i64) - (1 as i64);
  w.writeI64(i64Min);
  let eMin: u8[] = [0x3bu8, 0x7fu8, 0xffu8, 0xffu8, 0xffu8, 0xffu8, 0xffu8, 0xffu8, 0xffu8];
  if (!bytesEq(w.toBytes(), eMin.data, eMin.len)) return 14;

  // Simple values: true, false, null
  w.clear();
  w.writeBool(true);
  let eTrue: u8[] = [0xf5u8];
  if (!bytesEq(w.toBytes(), eTrue.data, eTrue.len)) return 15;

  w.clear();
  w.writeBool(false);
  let eFalse: u8[] = [0xf4u8];
  if (!bytesEq(w.toBytes(), eFalse.data, eFalse.len)) return 16;

  w.clear();
  w.writeNull();
  let eNull: u8[] = [0xf6u8];
  if (!bytesEq(w.toBytes(), eNull.data, eNull.len)) return 17;

  // IEEE-754 big-endian f64 (`0xfb`): 1.5, -4.1
  w.clear();
  w.writeF64(1.5);
  let e15: u8[] = [0xfbu8, 0x3fu8, 0xf8u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8];
  if (!bytesEq(w.toBytes(), e15.data, e15.len)) return 18;

  w.clear();
  w.writeF64(-4.1);
  let em41: u8[] = [0xfbu8, 0xc0u8, 0x10u8, 0x66u8, 0x66u8, 0x66u8, 0x66u8, 0x66u8, 0x66u8];
  if (!bytesEq(w.toBytes(), em41.data, em41.len)) return 19;

  // Text strings: "", "a", "IETF"
  w.clear();
  w.writeText(sv("" as u8*));
  let eEmpty: u8[] = [0x60u8];
  if (!bytesEq(w.toBytes(), eEmpty.data, eEmpty.len)) return 20;

  w.clear();
  w.writeText(sv("a" as u8*));
  let eA: u8[] = [0x61u8, 0x61u8];
  if (!bytesEq(w.toBytes(), eA.data, eA.len)) return 21;

  w.clear();
  w.writeText(sv("IETF" as u8*));
  let eIetf: u8[] = [0x64u8, 0x49u8, 0x45u8, 0x54u8, 0x46u8];
  if (!bytesEq(w.toBytes(), eIetf.data, eIetf.len)) return 22;

  // RFC 8949 float32 (`0xfa`) decoding: 100000.0 = fa 47 c3 50 00
  let f32Vec: u8[] = [0xfau8, 0x47u8, 0xc3u8, 0x50u8, 0x00u8];
  let rf = new CborReader(f32Vec.data, f32Vec.len);
  let m0 = arenaAllocatedBytes();
  if (peekCheck(rf) != CborKind.Float64) return 23;
  let m1 = arenaAllocatedBytes();
  if (m1 != m0) return 24;
  let fv = rf.readF64() catch (e) { let _e = e; return 25; };
  if (abs(fv - 100000.0) > 0.0) return 26;
  if (peekCheck(rf) != CborKind.Eof) return 27;

  // Round-trip INT64_MIN
  let rMin = new CborReader(eMin.data, eMin.len);
  if (peekCheck(rMin) != CborKind.Nint) return 28;
  let decodedMin = rMin.readI64() catch (e) { let _e = e; return 29; };
  if (decodedMin != i64Min) return 30;

  return 0;
}

export function test_cbor_nested_zerocopy_and_skip(): i32 {
  arenaInit(4);
  let w = new CborWriter();

  // Build map: {"id": 65536, "temp": -4.1, "ok": true, "err": null, "tag": "IETF", "raw": [0xde, 0xad, 0xbe, 0xef], "arr": [0, -25, 1.5, [1, 2]]}
  w.writeMapHeader(7u64);
  w.writeText(sv("id" as u8*));
  w.writeU64(65536u64);
  w.writeText(sv("temp" as u8*));
  w.writeF64(-4.1);
  w.writeText(sv("ok" as u8*));
  w.writeBool(true);
  w.writeText(sv("err" as u8*));
  w.writeNull();
  w.writeText(sv("tag" as u8*));
  w.writeText(sv("IETF" as u8*));
  w.writeText(sv("raw" as u8*));
  let rawBytes: u8[] = [0xdeu8, 0xadu8, 0xbeu8, 0xefu8];
  w.writeBytes(rawBytes.data, rawBytes.len);
  w.writeText(sv("arr" as u8*));
  w.writeArrayHeader(4u64);
  w.writeU64(0u64);
  w.writeI64(-25 as i64);
  w.writeF64(1.5);
  w.writeArrayHeader(2u64);
  w.writeU64(1u64);
  w.writeU64(2u64);

  let wire = w.toBytes();
  let bufStart = wire.data as usize;
  let bufEnd = bufStart + (wire.len as usize);

  let r = new CborReader(wire.data, wire.len);
  if (peekCheck(r) != CborKind.Map) return 1;
  let pairs = r.readMapLen() catch (e) { let _e = e; return 2; };
  if (pairs != 7u64) return 3;

  // Entry 1: "id" -> 65536
  let k1 = r.readText() catch (e) { let _e = e; return 4; };
  if (!k1.equals(sv("id" as u8*))) return 5;
  if ((k1.data as usize) < bufStart || (k1.data as usize) + (k1.len as usize) > bufEnd) return 6;
  let v1 = r.readU64() catch (e) { let _e = e; return 7; };
  if (v1 != 65536u64) return 8;

  // Entry 2: "temp" -> -4.1
  let k2 = r.readText() catch (e) { let _e = e; return 9; };
  if (!k2.equals(sv("temp" as u8*))) return 10;
  let v2 = r.readF64() catch (e) { let _e = e; return 11; };
  if (v2 != -4.1) return 12;

  // Entry 3: "ok" -> true
  let k3 = r.readText() catch (e) { let _e = e; return 13; };
  if (!k3.equals(sv("ok" as u8*))) return 14;
  if (peekCheck(r) != CborKind.Bool) return 15;
  let v3 = r.readBool() catch (e) { let _e = e; return 16; };
  if (!v3) return 17;

  // Entry 4: "err" -> null
  let k4 = r.readText() catch (e) { let _e = e; return 18; };
  if (!k4.equals(sv("err" as u8*))) return 19;
  if (peekCheck(r) != CborKind.Null) return 20;
  r.readNull() catch (e) { let _e = e; return 21; };

  // Entry 5: "tag" -> "IETF" (zero-copy pointer check)
  let k5 = r.readText() catch (e) { let _e = e; return 22; };
  if (!k5.equals(sv("tag" as u8*))) return 23;
  if (peekCheck(r) != CborKind.Text) return 24;
  let v5 = r.readText() catch (e) { let _e = e; return 25; };
  if (!v5.equals(sv("IETF" as u8*))) return 26;
  if ((v5.data as usize) < bufStart || (v5.data as usize) + (v5.len as usize) > bufEnd) return 27;

  // Entry 6: "raw" -> [0xde, 0xad, 0xbe, 0xef] (zero-copy pointer check)
  let k6 = r.readText() catch (e) { let _e = e; return 28; };
  if (!k6.equals(sv("raw" as u8*))) return 29;
  if (peekCheck(r) != CborKind.Bytes) return 30;
  let v6 = r.readBytes() catch (e) { let _e = e; return 31; };
  if (!bytesEq(v6, rawBytes.data, rawBytes.len)) return 32;
  if ((v6.data as usize) < bufStart || (v6.data as usize) + (v6.len as usize) > bufEnd) return 33;

  // Entry 7: "arr" -> [0, -25, 1.5, [1, 2]]
  let k7 = r.readText() catch (e) { let _e = e; return 34; };
  if (!k7.equals(sv("arr" as u8*))) return 35;
  if (peekCheck(r) != CborKind.Array) return 36;
  let arrLen = r.readArrayLen() catch (e) { let _e = e; return 37; };
  if (arrLen != 4u64) return 38;
  let a0 = r.readI64() catch (e) { let _e = e; return 39; };
  let a1 = r.readI64() catch (e) { let _e = e; return 40; };
  let a2 = r.readF64() catch (e) { let _e = e; return 41; };
  if (a0 != (0 as i64) || a1 != (-25 as i64) || a2 != 1.5) return 42;
  let innerLen = r.readArrayLen() catch (e) { let _e = e; return 43; };
  if (innerLen != 2u64) return 44;
  let ia0 = r.readU64() catch (e) { let _e = e; return 45; };
  let ia1 = r.readU64() catch (e) { let _e = e; return 46; };
  if (ia0 != 1u64 || ia1 != 2u64) return 47;
  if (r.pos != wire.len) return 48;

  // skipValue() across the entire nested map from offset 0 must land at exact EOF.
  let rs = new CborReader(wire.data, wire.len);
  rs.skipValue() catch (e) { let _e = e; return 49; };
  if (rs.pos != wire.len) return 50;

  // skipValue() on a sequence of values including f32, f16, tag, and bool.
  let seq: u8[] = [
    0xfau8, 0x47u8, 0xc3u8, 0x50u8, 0x00u8, // f32
    0xf9u8, 0x3eu8, 0x00u8,                 // f16 (1.5)
    0xc1u8, 0x1au8, 0x51u8, 0x4bu8, 0x67u8, 0xb0u8, // tag(1) + uint32
    0xf5u8,                                 // true
    0x07u8,                                 // trailing uint 7
  ];
  let rseq = new CborReader(seq.data, seq.len);
  rseq.skipValue() catch (e) { let _e = e; return 51; };
  rseq.skipValue() catch (e) { let _e = e; return 52; };
  rseq.skipValue() catch (e) { let _e = e; return 53; };
  rseq.skipValue() catch (e) { let _e = e; return 54; };
  let tail = rseq.readU64() catch (e) { let _e = e; return 55; };
  if (tail != 7u64 || rseq.pos != seq.len) return 56;

  return 0;
}

function expectU64Err(r: CborReader): bool {
  let _v = r.readU64() catch (e) { let _e = e; return true; };
  return false;
}

function expectI64Err(r: CborReader): bool {
  let _v = r.readI64() catch (e) { let _e = e; return true; };
  return false;
}

function expectF64Err(r: CborReader): bool {
  let _v = r.readF64() catch (e) { let _e = e; return true; };
  return false;
}

function expectTextErr(r: CborReader): bool {
  let _v = r.readText() catch (e) { let _e = e; return true; };
  return false;
}

function expectBytesErr(r: CborReader): bool {
  let _v = r.readBytes() catch (e) { let _e = e; return true; };
  return false;
}

function expectNullErr(r: CborReader): bool {
  r.readNull() catch (e) { let _e = e; return true; };
  return false;
}

function expectArrayLenErr(r: CborReader): bool {
  let _v = r.readArrayLen() catch (e) { let _e = e; return true; };
  return false;
}

function expectSkipErr(r: CborReader): bool {
  r.skipValue() catch (e) { let _e = e; return true; };
  return false;
}

export function test_cbor_errors(): i32 {
  arenaInit(4);

  // 1. Empty input EOF
  let empty: u8[] = [];
  let r0 = new CborReader(empty.data, 0);
  if (peekCheck(r0) != CborKind.Eof) return 1;
  if (!expectU64Err(r0)) return 2;

  // 2. Truncated uint16 header
  let truncU16: u8[] = [0x19u8, 0x01u8];
  let r1 = new CborReader(truncU16.data, truncU16.len);
  if (!expectU64Err(r1) || r1.pos != 0) return 3;

  // 3. Truncated f64
  let truncF64: u8[] = [0xfbu8, 0x3fu8, 0xf8u8, 0x00u8];
  let r2 = new CborReader(truncF64.data, truncF64.len);
  if (!expectF64Err(r2) || r2.pos != 0) return 4;

  // 4. Truncated f32
  let truncF32: u8[] = [0xfau8, 0x47u8, 0xc3u8];
  let r3 = new CborReader(truncF32.data, truncF32.len);
  if (!expectF64Err(r3) || r3.pos != 0) return 5;

  // 5. Truncated text payload (declares len 5, provides 2)
  let truncText: u8[] = [0x65u8, 0x61u8, 0x62u8];
  let r4 = new CborReader(truncText.data, truncText.len);
  if (!expectTextErr(r4) || r4.pos != 0) return 6;

  // 6. Truncated byte string payload
  let truncBytes: u8[] = [0x44u8, 0x01u8, 0x02u8];
  let r5 = new CborReader(truncBytes.data, truncBytes.len);
  if (!expectBytesErr(r5) || r5.pos != 0) return 7;

  // 7. Invalid UTF-8 in text string
  let badUtf8: u8[] = [0x62u8, 0xc3u8, 0x28u8];
  let r6 = new CborReader(badUtf8.data, badUtf8.len);
  if (!expectTextErr(r6) || r6.pos != 0) return 8;

  // 8. Major type mismatch (bool read as uint, bool read as null)
  let bTrue: u8[] = [0xf5u8];
  let r7 = new CborReader(bTrue.data, bTrue.len);
  if (!expectU64Err(r7)) return 9;
  if (!expectNullErr(r7)) return 10;

  // 9. Indefinite-length array rejected
  let indefArr: u8[] = [0x9fu8, 0x01u8, 0xffu8];
  let r8 = new CborReader(indefArr.data, indefArr.len);
  if (!expectArrayLenErr(r8)) return 11;

  // 10. Reserved additional info (0x1c)
  let resAi: u8[] = [0x1cu8];
  let r9 = new CborReader(resAi.data, resAi.len);
  if (!expectU64Err(r9)) return 12;

  // 11. uint64 overflowing i64 in readI64
  let bigUint: u8[] = [0x1bu8, 0x80u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8];
  let r10 = new CborReader(bigUint.data, bigUint.len);
  if (!expectI64Err(r10) || r10.pos != 0) return 13;

  // 12. Huge array count DoS guard in skipValue()
  let dosArr: u8[] = [0x9bu8, 0xffu8, 0xffu8, 0xffu8, 0xffu8, 0xffu8, 0xffu8, 0xffu8, 0xffu8];
  let r11 = new CborReader(dosArr.data, dosArr.len);
  if (!expectSkipErr(r11) || r11.pos != 0) return 14;

  // 13. Huge map count DoS guard in skipValue()
  let dosMap: u8[] = [0xbbu8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x10u8, 0x01u8];
  let r12 = new CborReader(dosMap.data, dosMap.len);
  if (!expectSkipErr(r12) || r12.pos != 0) return 15;

  // 14. nint underflowing i64 in readI64 (-2^63 - 1)
  let smallNint: u8[] = [0x3bu8, 0x80u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8, 0x00u8];
  let r13 = new CborReader(smallNint.data, smallNint.len);
  if (!expectI64Err(r13) || r13.pos != 0) return 16;

  // 15. Empty byte string round-trip (zero-copy pointer still valid)
  let wEmpty = new CborWriter();
  wEmpty.writeBytes(0 as u8*, 0);
  let ew = wEmpty.toBytes();
  unsafe { if (ew.len != 1 || ew.data[0] != 0x40u8) return 17; }
  let r14 = new CborReader(ew.data, ew.len);
  let eb = r14.readBytes() catch (e) { let _e = e; return 18; };
  if (eb.len != 0 || r14.pos != 1) return 19;

  return 0;
}

export function main(): i32 {
  let e1 = test_cbor_canonical_vectors();
  if (e1 != 0) return 100 + e1;
  let e2 = test_cbor_nested_zerocopy_and_skip();
  if (e2 != 0) return 200 + e2;
  let e3 = test_cbor_errors();
  if (e3 != 0) return 300 + e3;
  return 0;
}
