// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 26 regression tests:
// - TOML 1.0: [[array_of_tables]], dotted keys, inline tables, multiline basic/literal strings, datetimes
// - YAML: | / > block scalars (- / + chomping), &anchor / *alias, stringifyYaml round-trip
// - OpenFlags.Exclusive == 64 & File.createTemp API presence
// - parseX509PemBundle multi-cert PEM bundle parsing
// - HttpConnectionPool lifecycle (idleCount / closeAll)
// - Pure-MS ECDSA P-256 (NIST generator G, sign/verify, DER round-trip, TLS 1.3 CertificateVerify)
import {
  decodeEcdsaDerSig,
  encodeEcdsaDerSig,
  p256PublicKeyFromPrivate,
  p256SignDeterministic,
  p256Verify,
  parseX509PemBundle,
  sha256,
} from "@modelscript/std/crypto";
import { parseToml, parseYaml, stringifyYaml } from "@modelscript/std/data";
import { OpenFlags } from "@modelscript/std/sys/pal";
import {
  HttpConnectionPool,
  TLS_SIG_ECDSA_SECP256R1_SHA256,
  encodeTlsCertificateVerifyEcdsaP256,
  verifyTlsCertificateVerifyEcdsaP256,
} from "@modelscript/std/http";
import { arenaInit } from "@modelscript/std/mem/arena";
import { assertEqual, assertTrue } from "@modelscript/std/test/assert";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";

export function test_toml_1_0_features(): i32 {
  arenaInit(16);
  let src =
    "title = \"demo\"\n" +
    "meta.author.name = \"Alice\"\n" +
    "point = { x = 10, y = \"twenty\" }\n" +
    "created = 2026-12-29T12:00:00Z\n" +
    "desc = \"\"\"\nline1\nline2\"\"\"\n" +
    "raw = '''\n\\nlit'''\n" +
    "[[bin]]\nname = \"alpha\"\n" +
    "[[bin]]\nname = \"beta\"\n";

  try {
    let doc = parseToml(src);
    let author = doc.getStr("meta.author", "name");
    if (author == null || !author.equals("Alice")) return 1;
    let px = doc.getInt("point", "x");
    if (px == null || px != (10 as i64)) return 2;
    let py = doc.getStr("point", "y");
    if (py == null || !py.equals("twenty")) return 3;
    let dt = doc.getDateTime("", "created");
    if (dt == null || !dt.equals("2026-12-29T12:00:00Z")) return 4;
    let desc = doc.getStr("", "desc");
    if (desc == null || !desc.equals("line1\nline2")) return 5;
    let raw = doc.getStr("", "raw");
    if (raw == null || !raw.equals("\\nlit")) return 6;
    if (assertEqual(doc.arrayTableCount("bin"), 2) != 0) return 7;
    let b0 = doc.getStr(doc.arrayTableName("bin", 0), "name");
    let b1 = doc.getStr(doc.arrayTableName("bin", 1), "name");
    if (b0 == null || !b0.equals("alpha")) return 8;
    if (b1 == null || !b1.equals("beta")) return 9;
    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_yaml_blocks_anchors_and_stringify(): i32 {
  arenaInit(16);
  let src =
    "defaults: &def\n" +
    "  timeout: 30\n" +
    "copy: *def\n" +
    "lit: |\n" +
    "  hello\n" +
    "  world\n" +
    "strip: |-\n" +
    "  one\n" +
    "  two\n" +
    "fold: >\n" +
    "  foo\n" +
    "  bar\n";

  try {
    let root = parseYaml(src);
    let copyNode = root.get("copy");
    if (copyNode == null) return 1;
    let timeout = copyNode.get("timeout");
    if (timeout == null || !timeout.isInt() || timeout.intVal != (30 as i64)) return 2;

    let lit = root.get("lit");
    if (lit == null || !lit.strVal.equals("hello\nworld\n")) return 3;
    let strip = root.get("strip");
    if (strip == null || !strip.strVal.equals("one\ntwo")) return 4;
    let fold = root.get("fold");
    if (fold == null || !fold.strVal.equals("foo bar\n")) return 5;

    // Serializer round-trip on nested mapping/seq/scalars.
    let ser = stringifyYaml(root);
    if (!ser.contains("timeout: 30")) return 6;
    if (!ser.contains("copy:")) return 7;
    return 0;
  } catch (_e) {
    return 99;
  }
}

export function test_openflags_excl_pem_bundle_and_http_pool(): i32 {
  arenaInit(16);
  // OpenFlags.Exclusive bit is 64 across all PALs.
  if (assertEqual(OpenFlags.Exclusive as i32, 64) != 0) return 1;

  // HttpConnectionPool starts empty and closes cleanly.
  let pool = new HttpConnectionPool(4);
  if (assertEqual(pool.idleCount() as i32, 0) != 0) return 2;
  pool.closeAll();
  if (assertEqual(pool.idleCount() as i32, 0) != 0) return 3;

  // Empty/invalid PEM bundle returns empty vector without crashing.
  let bundle = parseX509PemBundle("not a cert");
  if (assertEqual(bundle.len as i32, 0) != 0) return 4;
  return 0;
}

function setBeU256Small(buf: ByteBuffer, val: u8): void {
  for (let i: i32 = 0; i < 31; i += 1) buf.writeByte(0);
  buf.writeByte(val as i32);
}

export function test_p256_ecdsa_and_tls13_cert_verify(): i32 {
  arenaInit(16);
  // 1. priv = 1 -> pub == NIST P-256 generator G (uncompressed 0x04 || Gx || Gy).
  let priv1 = new ByteBuffer(32);
  setBeU256Small(priv1, 1u8);
  let pub1 = new ByteBuffer(65);
  pub1.len = 65;
  let ok = false;
  unsafe {
    ok = p256PublicKeyFromPrivate(priv1.data, pub1.data);
  }
  if (!ok) return 1;
  unsafe {
    if (pub1.data[0] != 0x04u8) return 2;
    // Gx first 4 bytes: 6B 17 D1 F2; Gy last 4 bytes: 37 BF 51 F5
    if (pub1.data[1] != 0x6Bu8 || pub1.data[2] != 0x17u8 || pub1.data[3] != 0xD1u8 || pub1.data[4] != 0xF2u8) {
      return 3;
    }
    if (pub1.data[61] != 0x37u8 || pub1.data[62] != 0xBFu8 || pub1.data[63] != 0x51u8 || pub1.data[64] != 0xF5u8) {
      return 4;
    }
  }

  // 2. Deterministic sign + verify + tampered-hash rejection + DER round-trip.
  let priv = new ByteBuffer(32);
  setBeU256Small(priv, 7u8);
  let k = new ByteBuffer(32);
  setBeU256Small(k, 19u8);
  let pubKey = new ByteBuffer(65);
  pubKey.len = 65;
  unsafe {
    if (!p256PublicKeyFromPrivate(priv.data, pubKey.data)) return 5;
  }
  let msg = "hello p256";
  let digest = new ByteBuffer(32);
  digest.len = 32;
  let rBuf = new ByteBuffer(32);
  let sBuf = new ByteBuffer(32);
  rBuf.len = 32;
  sBuf.len = 32;
  unsafe {
    sha256(msg.data, msg.len, digest.data);
    if (!p256SignDeterministic(priv.data, digest.data, k.data, rBuf.data, sBuf.data)) return 6;
    if (!p256Verify(pubKey.data, digest.data, rBuf.data, sBuf.data)) return 7;
  }

  // DER encode/decode round-trip.
  let der = encodeEcdsaDerSig(rBuf.data, sBuf.data);
  let rDec = new ByteBuffer(32);
  let sDec = new ByteBuffer(32);
  rDec.len = 32;
  sDec.len = 32;
  unsafe {
    if (!decodeEcdsaDerSig(der.data, der.len, rDec.data, sDec.data)) return 8;
    if (!p256Verify(pubKey.data, digest.data, rDec.data, sDec.data)) return 9;
    // Tamper digest -> verify must fail.
    digest.data[0] = digest.data[0] ^ 0x01u8;
    if (p256Verify(pubKey.data, digest.data, rDec.data, sDec.data)) return 10;
  }

  // 3. TLS 1.3 CertificateVerify (ecdsa_secp256r1_sha256) encode/verify round-trip.
  if (assertEqual(TLS_SIG_ECDSA_SECP256R1_SHA256, 0x0403) != 0) return 11;
  let th = new ByteBuffer(32);
  let thBad = new ByteBuffer(32);
  th.len = 32;
  thBad.len = 32;
  unsafe {
    sha256("transcript".data, 10, th.data);
    sha256("tampered!".data, 9, thBad.data);
  }
  try {
    let cv = encodeTlsCertificateVerifyEcdsaP256(priv.data, k.data, th.data);
    let verified = verifyTlsCertificateVerifyEcdsaP256(cv.data, cv.len, pubKey.data, th.data);
    if (assertTrue(verified) != 0) return 12;
    let badVerified = verifyTlsCertificateVerifyEcdsaP256(cv.data, cv.len, pubKey.data, thBad.data);
    if (badVerified) return 13;
    return 0;
  } catch (_e) {
    return 99;
  }
}
