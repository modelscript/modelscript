// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 16C tests: `@derive(Cbor)` (`toCbor(): ByteBuffer`) & `@derive(FromJson)`
// (`static fromJson(v: JsonValue): Self throws Error`) on value structs, nested structs,
// and classes, including RFC 8259 JSON round-trips, RFC 8949 CBOR decoding via `CborReader`,
// optional fields (present & null), NaN handling, custom overrides, and error throwing on
// invalid/missing JSON fields.
import { arenaInit } from "@modelscript/std/mem/arena";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer, StringView } from "@modelscript/std/text";
import { parseJson, JsonValue } from "@modelscript/std/json";
import { CborReader, CborKind } from "@modelscript/std/data/cbor";

@derive(Eq, Json, FromJson, Cbor)
struct Point {
  x: i32;
  y: f64;
  ok: bool;
}

@derive(Eq, Json, FromJson, Cbor)
struct Segment {
  start: Point;
  end: Point;
  label: StringView;
  weight: u64;
}

@derive(Eq, Json, FromJson, Cbor)
class Config {
  name: StringView;
  enabled: bool;
  retries: i32;
  timeout: f64;
  port: i32?;
  origin: Point;

  constructor(name: StringView, enabled: bool, retries: i32, timeout: f64, port: i32?, origin: Point) {
    this.name = name;
    this.enabled = enabled;
    this.retries = retries;
    this.timeout = timeout;
    this.port = port;
    this.origin = origin;
  }
}

@derive(Eq, Json, FromJson, Cbor)
struct CustomCodec {
  code: i32;

  toCbor(): ByteBuffer {
    let b = new ByteBuffer(16);
    // Custom CBOR: 1-entry map {"c": code}
    b.writeByte(0xa1);
    b.writeByte(0x61);
    b.writeByte(99); // 'c'
    b.writeByte(this.code & 0x17);
    return b;
  }

  static fromJson(v: JsonValue): CustomCodec throws Error {
    switch (v) {
      JsonValue.Number(n) => {
        return CustomCodec { code: (n as i32) + 100 };
      }
      _ => {
        throw Error.new(ErrorKind.InvalidInput, 99);
      }
    }
  }
}

function parsePointHelper(raw: StringView): Point throws Error {
  let parsed = parseJson(raw);
  return Point.fromJson(parsed);
}

function parseSegmentHelper(raw: StringView): Segment throws Error {
  let parsed = parseJson(raw);
  return Segment.fromJson(parsed);
}

function parseConfigHelper(raw: StringView): Config throws Error {
  let parsed = parseJson(raw);
  return Config.fromJson(parsed);
}

export function test_derive_fromjson_roundtrip(): i32 {
  arenaInit(16);

  // 1. Value struct Point round-trip
  let p = Point { x: -42, y: 3.25, ok: true };
  let pRaw = p.toJson();
  let pBack = parsePointHelper(pRaw) catch Point { x: 0, y: 0.0, ok: false };
  if (!pBack.equals(p)) return 1;

  // 2. Nested struct Segment round-trip (including large u64)
  let seg = Segment {
    start: Point { x: -1000, y: -0.5, ok: false },
    end: Point { x: 2048, y: 12.75, ok: true },
    label: "edge-01",
    weight: 5000000000u64,
  };
  let segRaw = seg.toJson();
  let segBack = parseSegmentHelper(segRaw) catch Segment {
    start: Point { x: 0, y: 0.0, ok: false },
    end: Point { x: 0, y: 0.0, ok: false },
    label: "",
    weight: 0u64,
  };
  if (!segBack.equals(seg)) return 2;

  // 3. Class Config round-trip with optional present
  let cfg1 = new Config("alpha", true, -7, 1.5, 8080, p);
  let cfg1Raw = cfg1.toJson();
  let cfg1Back = parseConfigHelper(cfg1Raw) catch new Config("", false, 0, 0.0, null, Point { x: 0, y: 0.0, ok: false });
  if (!cfg1Back.equals(cfg1)) return 3;
  if (cfg1Back.port == null || cfg1Back.port != 8080) return 4;

  // 4. Class Config round-trip with optional == null
  let cfg2 = new Config("beta", false, 0, -2.25, null, Point { x: 9, y: 0.0, ok: false });
  let cfg2Raw = cfg2.toJson();
  let cfg2Back = parseConfigHelper(cfg2Raw) catch new Config("", true, 1, 1.0, 1, Point { x: 0, y: 0.0, ok: false });
  if (!cfg2Back.equals(cfg2)) return 5;
  if (cfg2Back.port != null) return 6;

  // 5. Optional field omitted entirely from JSON object -> defaults to null
  let cfgOmit = parseConfigHelper("{\"name\":\"gamma\",\"enabled\":true,\"retries\":3,\"timeout\":4.5,\"origin\":{\"x\":1,\"y\":2.0,\"ok\":true}}") catch new Config("", false, 0, 0.0, 99, Point { x: 0, y: 0.0, ok: false });
  if (!cfgOmit.name.equals("gamma")) return 7;
  if (cfgOmit.port != null) return 8;
  if (cfgOmit.retries != 3 || cfgOmit.origin.x != 1) return 9;

  // 6. NaN float round-trip (`toJson()` emits `null`, `fromJson()` restores `NaN`)
  let zero = 0.0;
  let nanPt = Point { x: 5, y: zero / zero, ok: true };
  let nanBack = parsePointHelper(nanPt.toJson()) catch Point { x: 0, y: 0.0, ok: false };
  if (nanBack.x != 5 || !nanBack.ok) return 10;
  if (nanBack.y == nanBack.y) return 11; // must be NaN

  // 7. Custom fromJson override preserved
  let cv = parseJson("7") catch JsonValue.Null;
  let cc = CustomCodec.fromJson(cv) catch CustomCodec { code: -1 };
  if (cc.code != 107) return 12;

  return 0;
}

export function test_derive_fromjson_errors(): i32 {
  arenaInit(16);

  // 1. Non-object root throws InvalidInput
  let err1 = false;
  try {
    let _r1 = parsePointHelper("[1,2,3]");
  } catch (e) {
    err1 = (e.kind == ErrorKind.InvalidInput);
  }
  if (!err1) return 1;

  // 2. Missing required field throws InvalidInput
  let err2 = false;
  try {
    let _r2 = parsePointHelper("{\"x\":1,\"y\":2.0}");
  } catch (e) {
    err2 = (e.kind == ErrorKind.InvalidInput);
  }
  if (!err2) return 2;

  // 3. Wrong type for int field throws InvalidInput
  let err3 = false;
  try {
    let _r3 = parsePointHelper("{\"x\":\"oops\",\"y\":2.0,\"ok\":true}");
  } catch (e) {
    err3 = (e.kind == ErrorKind.InvalidInput);
  }
  if (!err3) return 3;

  // 4. Wrong type for bool field throws InvalidInput
  let err4 = false;
  try {
    let _r4 = parsePointHelper("{\"x\":1,\"y\":2.0,\"ok\":123}");
  } catch (e) {
    err4 = (e.kind == ErrorKind.InvalidInput);
  }
  if (!err4) return 4;

  // 5. Wrong type for nested struct throws InvalidInput
  let err5 = false;
  try {
    let _r5 = parseConfigHelper("{\"name\":\"a\",\"enabled\":true,\"retries\":1,\"timeout\":1.0,\"port\":null,\"origin\":42}");
  } catch (e) {
    err5 = (e.kind == ErrorKind.InvalidInput);
  }
  if (!err5) return 5;

  // 6. Wrong type for present optional field throws InvalidInput
  let err6 = false;
  try {
    let _r6 = parseConfigHelper("{\"name\":\"a\",\"enabled\":true,\"retries\":1,\"timeout\":1.0,\"port\":\"bad\",\"origin\":{\"x\":1,\"y\":2.0,\"ok\":true}}");
  } catch (e) {
    err6 = (e.kind == ErrorKind.InvalidInput);
  }
  if (!err6) return 6;

  return 0;
}

function decodePointCbor(r: CborReader): Point throws Error {
  let n = r.readMapLen();
  if (n != 3u64) throw Error.new(ErrorKind.InvalidInput, 1);
  let k0 = r.readText();
  if (!k0.equals("x")) throw Error.new(ErrorKind.InvalidInput, 2);
  let x = r.readI64() as i32;
  let k1 = r.readText();
  if (!k1.equals("y")) throw Error.new(ErrorKind.InvalidInput, 3);
  let y = r.readF64();
  let k2 = r.readText();
  if (!k2.equals("ok")) throw Error.new(ErrorKind.InvalidInput, 4);
  let ok = r.readBool();
  return Point { x: x, y: y, ok: ok };
}

function verifyPointCbor(p: Point): i32 throws Error {
  let buf = p.toCbor();
  let r = new CborReader(buf.data, buf.len);
  let got = decodePointCbor(r);
  if (r.peekKind() != CborKind.Eof) return 10;
  if (!got.equals(p)) return 11;
  return 0;
}

function verifySegmentCbor(seg: Segment): i32 throws Error {
  let buf = seg.toCbor();
  let r = new CborReader(buf.data, buf.len);
  if (r.readMapLen() != 4u64) return 20;
  if (!r.readText().equals("start")) return 21;
  let s = decodePointCbor(r);
  if (!s.equals(seg.start)) return 22;
  if (!r.readText().equals("end")) return 23;
  let e = decodePointCbor(r);
  if (!e.equals(seg.end)) return 24;
  if (!r.readText().equals("label")) return 25;
  let lbl = r.readText();
  if (!lbl.equals(seg.label)) return 26;
  if (!r.readText().equals("weight")) return 27;
  let w = r.readU64();
  if (w != seg.weight) return 28;
  if (r.peekKind() != CborKind.Eof) return 29;
  return 0;
}

function verifyConfigCbor(cfg: Config): i32 throws Error {
  let buf = cfg.toCbor();
  let r = new CborReader(buf.data, buf.len);
  if (r.readMapLen() != 6u64) return 30;
  if (!r.readText().equals("name")) return 31;
  if (!r.readText().equals(cfg.name)) return 32;
  if (!r.readText().equals("enabled")) return 33;
  if (r.readBool() != cfg.enabled) return 34;
  if (!r.readText().equals("retries")) return 35;
  if ((r.readI64() as i32) != cfg.retries) return 36;
  if (!r.readText().equals("timeout")) return 37;
  if (r.readF64() != cfg.timeout) return 38;
  if (!r.readText().equals("port")) return 39;
  if (cfg.port == null) {
    if (r.peekKind() != CborKind.Null) return 40;
    r.readNull();
  } else {
    if ((r.readI64() as i32) != cfg.port) return 41;
  }
  if (!r.readText().equals("origin")) return 42;
  let orig = decodePointCbor(r);
  if (!orig.equals(cfg.origin)) return 43;
  if (r.peekKind() != CborKind.Eof) return 44;
  return 0;
}

export function test_derive_cbor_roundtrip(): i32 {
  arenaInit(16);

  // 1. Value struct Point (negative int, float, bool)
  let p = Point { x: -42, y: 3.25, ok: true };
  let rc1 = verifyPointCbor(p) catch 101;
  if (rc1 != 0) return rc1;

  // 2. Nested struct Segment (large u64, negative i32, multi-byte ints, string)
  let seg = Segment {
    start: Point { x: -100000, y: -123.5, ok: false },
    end: Point { x: 65536, y: 0.125, ok: true },
    label: "hello-cbor-rfc8949-payload!",
    weight: 5000000000u64,
  };
  let rc2 = verifySegmentCbor(seg) catch 102;
  if (rc2 != 0) return rc2;

  // 3. Class Config with optional present
  let cfg1 = new Config("svc-primary", true, -1, 2.5, 443, p);
  let rc3 = verifyConfigCbor(cfg1) catch 103;
  if (rc3 != 0) return rc3;

  // 4. Class Config with optional == null
  let cfg2 = new Config("svc-fallback", false, 0, -0.25, null, Point { x: 7, y: 1.0, ok: false });
  let rc4 = verifyConfigCbor(cfg2) catch 104;
  if (rc4 != 0) return rc4;

  // 5. Custom toCbor override preserved
  let cc = CustomCodec { code: 5 };
  let ccBuf = cc.toCbor();
  let ccR = new CborReader(ccBuf.data, ccBuf.len);
  let ccMapLen = ccR.readMapLen() catch 99u64;
  if (ccMapLen != 1u64) return 50;
  let ccKey = ccR.readText() catch "";
  if (!ccKey.equals("c")) return 51;
  let ccVal = ccR.readU64() catch 99u64;
  if (ccVal != 5u64) return 52;

  return 0;
}
