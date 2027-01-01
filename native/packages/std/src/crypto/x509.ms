// SPDX-License-Identifier: AGPL-3.0-or-later
// ASN.1 DER decoder and X.509 certificate parser (`@modelscript/std/crypto/x509`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Directory, File } from "@modelscript/std/fs/file";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { copySystemCaBundlePath, systemCaBundlePathCount, systemCaDirPath } from "@modelscript/std/sys/pal/tls-ca";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { ED25519_PUBLIC_KEY_SIZE, ED25519_SIGNATURE_SIZE, ed25519Verify } from "./ed25519";
import { decodeEcdsaDerSig, p256Verify } from "./p256";
import { parsePem } from "./pem";
import { parseRsaPublicKeyDer, rsaVerifyPkcs1v15Sha256, rsaVerifyPssSha256 } from "./rsa";
import { bytesToLowerHex, sha256 } from "./sha256";

export enum DerTag {
  Boolean = 0x01,
  Integer = 0x02,
  BitString = 0x03,
  OctetString = 0x04,
  Null = 0x05,
  Oid = 0x06,
  Utf8String = 0x0c,
  Sequence = 0x30,
  Set = 0x31,
  PrintableString = 0x13,
  TeletexString = 0x14,
  Ia5String = 0x16,
  UtcTime = 0x17,
  GeneralizedTime = 0x18,
  BmpString = 0x1e,
  Context0 = 0xa0,
  Context1 = 0xa1,
  Context2 = 0xa2,
  Context3 = 0xa3,
}

export struct DerValue {
  tag: i32;
  data: u8*;
  len: isize;
  headerLen: isize;
  totalLen: isize;
}

export struct X509Cert {
  version: i32;
  serial: String;
  signatureOid: String;
  issuerCn: String;
  subjectCn: String;
  notBefore: String;
  notAfter: String;
  spkiOid: String;
  publicKey: ByteBuffer;
  tbsBytes: ByteBuffer;
  signatureBytes: ByteBuffer;
  isCa: bool;
  hasBasicConstraints: bool;
  sanDnsNames: Vector<String>;
}

function byteAt(p: u8*, idx: isize): u8 {
  unsafe {
    return p[idx];
  }
}

function ptrAdd(p: u8*, off: isize): u8* {
  unsafe {
    return ((p as usize) + (off as usize)) as u8*;
  }
}

function x509Err(pos: isize, msg: u8*): Error {
  return Error.withMessage(ErrorKind.InvalidInput, pos as i32, String.fromCString(msg as usize));
}

// Parses a single DER TLV element from `data[0..len)`.
export function parseDer(data: u8*, len: isize): DerValue throws Error {
  if ((data as usize) == 0 || len < 2) {
    throw x509Err(0, "der: input too short" as u8*);
  }
  let tag: i32 = byteAt(data, 0) as i32;
  let lenByte: i32 = byteAt(data, 1) as i32;
  let headerLen: isize = 2;
  let contentLen: isize = 0;

  if ((lenByte & 0x80) == 0) {
    contentLen = lenByte as isize;
  } else {
    let numBytes = lenByte & 0x7f;
    if (numBytes == 0) {
      throw x509Err(1, "der: indefinite length not permitted" as u8*);
    }
    if (numBytes > 4) {
      throw x509Err(1, "der: length field exceeds 4 bytes" as u8*);
    }
    if (len < 2 + (numBytes as isize)) {
      throw x509Err(1, "der: truncated length field" as u8*);
    }
    if (byteAt(data, 2) == 0u8) {
      throw x509Err(2, "der: non-minimal length encoding" as u8*);
    }
    let acc: u64 = 0 as u64;
    for (let i: i32 = 0; i < numBytes; i += 1) {
      acc = (acc << (8 as u64)) | (byteAt(data, 2 + (i as isize)) as u64);
    }
    if (acc < (128 as u64)) {
      throw x509Err(2, "der: non-minimal long-form length" as u8*);
    }
    if (acc > (0x7fffffff as u64)) {
      throw x509Err(2, "der: length overflow" as u8*);
    }
    contentLen = acc as isize;
    headerLen = 2 + (numBytes as isize);
  }

  let totalLen = headerLen + contentLen;
  if (totalLen < headerLen || totalLen > len) {
    throw x509Err(headerLen, "der: truncated value" as u8*);
  }

  return DerValue {
    tag: tag,
    data: ptrAdd(data, headerLen),
    len: contentLen,
    headerLen: headerLen,
    totalLen: totalLen,
  };
}

function expectTag(data: u8*, len: isize, expected: i32, errMsg: u8*): DerValue throws Error {
  let v = parseDer(data, len);
  if (v.tag != expected) {
    throw x509Err(0, errMsg);
  }
  return v;
}

function decodeOid(data: u8*, len: isize): String throws Error {
  if (len < 1) {
    throw x509Err(0, "der: empty OID" as u8*);
  }
  let buf = new ByteBuffer(32);
  let first = byteAt(data, 0) as u64;
  let arc1: u64 = 0 as u64;
  let arc2: u64 = 0 as u64;
  if (first < (40 as u64)) {
    arc1 = 0 as u64;
    arc2 = first;
  } else if (first < (80 as u64)) {
    arc1 = 1 as u64;
    arc2 = first - (40 as u64);
  } else {
    arc1 = 2 as u64;
    arc2 = first - (80 as u64);
  }
  buf.writeDecimalU64(arc1);
  buf.writeByte(46); // '.'
  buf.writeDecimalU64(arc2);

  let i: isize = 1;
  while (i < len) {
    if (byteAt(data, i) == 0x80u8) {
      throw x509Err(i, "der: non-minimal OID subidentifier" as u8*);
    }
    let val: u64 = 0 as u64;
    let done = false;
    while (i < len) {
      let b = byteAt(data, i);
      i += 1;
      if (val > (0x01ffffffffffffff as u64)) {
        throw x509Err(i, "der: OID subidentifier overflow" as u8*);
      }
      val = (val << (7 as u64)) | ((b & 0x7fu8) as u64);
      if ((b & 0x80u8) == 0u8) {
        done = true;
        break;
      }
    }
    if (!done) {
      throw x509Err(i, "der: truncated OID subidentifier" as u8*);
    }
    buf.writeByte(46);
    buf.writeDecimalU64(val);
  }
  return buf.toView();
}

function parseAlgorithmOid(data: u8*, len: isize): String throws Error {
  let seq = expectTag(data, len, DerTag.Sequence as i32, "x509: expected AlgorithmIdentifier SEQUENCE" as u8*);
  let oid = expectTag(seq.data, seq.len, DerTag.Oid as i32, "x509: expected algorithm OID" as u8*);
  return decodeOid(oid.data, oid.len);
}

function formatSerialHex(data: u8*, len: isize): String throws Error {
  if (len <= 0) {
    throw x509Err(0, "x509: empty serial number" as u8*);
  }
  let start: isize = 0;
  if (len > 1 && byteAt(data, 0) == 0u8) {
    start = 1;
  }
  return bytesToLowerHex(ptrAdd(data, start), len - start);
}

function isCnOid(data: u8*, len: isize): bool {
  return len == 3 && byteAt(data, 0) == 0x55u8 && byteAt(data, 1) == 0x04u8 && byteAt(data, 2) == 0x03u8;
}

// Extracts the first Common Name (OID 2.5.4.3) from an X.509 Name SEQUENCE.
function parseNameCn(seqData: u8*, seqLen: isize): String throws Error {
  let off: isize = 0;
  let cn = String.new(0, 0);
  while (off < seqLen) {
    let rdn = expectTag(
      ptrAdd(seqData, off),
      seqLen - off,
      DerTag.Set as i32,
      "x509: expected RDN SET" as u8*
    );
    let innerOff: isize = 0;
    while (innerOff < rdn.len) {
      let atv = expectTag(
        ptrAdd(rdn.data, innerOff),
        rdn.len - innerOff,
        DerTag.Sequence as i32,
        "x509: expected AttributeTypeAndValue SEQUENCE" as u8*
      );
      let oid = expectTag(atv.data, atv.len, DerTag.Oid as i32, "x509: expected attribute OID" as u8*);
      if (isCnOid(oid.data, oid.len) && oid.totalLen < atv.len) {
        let val = parseDer(ptrAdd(atv.data, oid.totalLen), atv.len - oid.totalLen);
        cn = String.fromBytes(val.data, val.len);
      }
      innerOff += atv.totalLen;
    }
    off += rdn.totalLen;
  }
  return cn;
}

// Parses a DER-encoded X.509 certificate (RFC 5280 §4.1).
export function parseX509Der(data: u8*, len: isize): X509Cert throws Error {
  let cert = expectTag(data, len, DerTag.Sequence as i32, "x509: expected Certificate SEQUENCE" as u8*);
  let tbs = expectTag(cert.data, cert.len, DerTag.Sequence as i32, "x509: expected TBSCertificate SEQUENCE" as u8*);

  let off: isize = 0;
  let version: i32 = 1; // Default v1 when [0] EXPLICIT version is omitted.

  let first = parseDer(tbs.data, tbs.len);
  if (first.tag == (DerTag.Context0 as i32)) {
    let verInt = expectTag(first.data, first.len, DerTag.Integer as i32, "x509: expected version INTEGER" as u8*);
    if (verInt.len != 1) {
      throw x509Err(0, "x509: invalid version INTEGER length" as u8*);
    }
    version = (byteAt(verInt.data, 0) as i32) + 1;
    off += first.totalLen;
  }

  let serialDer = expectTag(
    ptrAdd(tbs.data, off),
    tbs.len - off,
    DerTag.Integer as i32,
    "x509: expected serialNumber INTEGER" as u8*
  );
  let serial = formatSerialHex(serialDer.data, serialDer.len);
  off += serialDer.totalLen;

  let sigAlgDer = expectTag(
    ptrAdd(tbs.data, off),
    tbs.len - off,
    DerTag.Sequence as i32,
    "x509: expected signature AlgorithmIdentifier" as u8*
  );
  let signatureOid = parseAlgorithmOid(
    ptrAdd(tbs.data, off),
    tbs.len - off
  );
  off += sigAlgDer.totalLen;

  let issuerDer = expectTag(
    ptrAdd(tbs.data, off),
    tbs.len - off,
    DerTag.Sequence as i32,
    "x509: expected issuer Name SEQUENCE" as u8*
  );
  let issuerCn = parseNameCn(issuerDer.data, issuerDer.len);
  off += issuerDer.totalLen;

  let validityDer = expectTag(
    ptrAdd(tbs.data, off),
    tbs.len - off,
    DerTag.Sequence as i32,
    "x509: expected Validity SEQUENCE" as u8*
  );
  let nbDer = parseDer(validityDer.data, validityDer.len);
  if (nbDer.tag != (DerTag.UtcTime as i32) && nbDer.tag != (DerTag.GeneralizedTime as i32)) {
    throw x509Err(off, "x509: expected notBefore Time" as u8*);
  }
  let naDer = parseDer(ptrAdd(validityDer.data, nbDer.totalLen), validityDer.len - nbDer.totalLen);
  if (naDer.tag != (DerTag.UtcTime as i32) && naDer.tag != (DerTag.GeneralizedTime as i32)) {
    throw x509Err(off, "x509: expected notAfter Time" as u8*);
  }
  let notBefore = String.fromBytes(nbDer.data, nbDer.len);
  let notAfter = String.fromBytes(naDer.data, naDer.len);
  off += validityDer.totalLen;

  let subjectDer = expectTag(
    ptrAdd(tbs.data, off),
    tbs.len - off,
    DerTag.Sequence as i32,
    "x509: expected subject Name SEQUENCE" as u8*
  );
  let subjectCn = parseNameCn(subjectDer.data, subjectDer.len);
  off += subjectDer.totalLen;

  let spkiDer = expectTag(
    ptrAdd(tbs.data, off),
    tbs.len - off,
    DerTag.Sequence as i32,
    "x509: expected SubjectPublicKeyInfo SEQUENCE" as u8*
  );
  let spkiAlgDer = expectTag(spkiDer.data, spkiDer.len, DerTag.Sequence as i32, "x509: expected SPKI AlgorithmIdentifier" as u8*);
  let spkiOid = parseAlgorithmOid(spkiDer.data, spkiDer.len);
  let pkBitDer = expectTag(
    ptrAdd(spkiDer.data, spkiAlgDer.totalLen),
    spkiDer.len - spkiAlgDer.totalLen,
    DerTag.BitString as i32,
    "x509: expected SPKI subjectPublicKey BIT STRING" as u8*
  );
  if (pkBitDer.len < 1 || byteAt(pkBitDer.data, 0) != 0u8) {
    throw x509Err(off, "x509: invalid SPKI BIT STRING unused bits" as u8*);
  }
  let pkLen = pkBitDer.len - 1;
  let publicKey = new ByteBuffer(pkLen if pkLen > 0 else 1);
  if (pkLen > 0) {
    publicKey.writeBytes(ptrAdd(pkBitDer.data, 1), pkLen);
  }
  off += spkiDer.totalLen;

  // Scan optional issuerUniqueID [1], subjectUniqueID [2], and v3 extensions [3].
  let isCa = false;
  let hasBasicConstraints = false;
  let sanDnsNames = new Vector<String>(0);
  let bcOid = String.fromCString("2.5.29.19" as usize);
  let sanOid = String.fromCString("2.5.29.17" as usize);
  while (off < tbs.len) {
    let optField = parseDer(ptrAdd(tbs.data, off), tbs.len - off);
    if (optField.tag == (DerTag.Context3 as i32)) {
      let extSeq = expectTag(optField.data, optField.len, DerTag.Sequence as i32, "x509: expected extensions SEQUENCE" as u8*);
      let eOff: isize = 0;
      while (eOff < extSeq.len) {
        let ext = expectTag(ptrAdd(extSeq.data, eOff), extSeq.len - eOff, DerTag.Sequence as i32, "x509: expected Extension SEQUENCE" as u8*);
        let xOff: isize = 0;
        let oidDer = expectTag(ext.data, ext.len, DerTag.Oid as i32, "x509: expected extension OID" as u8*);
        let extOid = decodeOid(oidDer.data, oidDer.len);
        xOff += oidDer.totalLen;
        if (xOff < ext.len) {
          let next = parseDer(ptrAdd(ext.data, xOff), ext.len - xOff);
          if (next.tag == (DerTag.Boolean as i32)) {
            xOff += next.totalLen;
          }
        }
        if (xOff < ext.len) {
          let valOct = expectTag(ptrAdd(ext.data, xOff), ext.len - xOff, DerTag.OctetString as i32, "x509: expected extnValue OCTET STRING" as u8*);
          if (extOid.equals(bcOid)) {
            hasBasicConstraints = true;
            let bcSeq = expectTag(valOct.data, valOct.len, DerTag.Sequence as i32, "x509: expected BasicConstraints SEQUENCE" as u8*);
            if (bcSeq.len > 0) {
              let bcFirst = parseDer(bcSeq.data, bcSeq.len);
              if (bcFirst.tag == (DerTag.Boolean as i32) && bcFirst.len == 1 && byteAt(bcFirst.data, 0) != 0u8) {
                isCa = true;
              }
            }
          } else if (extOid.equals(sanOid)) {
            let sanSeq = expectTag(valOct.data, valOct.len, DerTag.Sequence as i32, "x509: expected SAN SEQUENCE" as u8*);
            let sOff: isize = 0;
            while (sOff < sanSeq.len) {
              let gn = parseDer(ptrAdd(sanSeq.data, sOff), sanSeq.len - sOff);
              // GeneralName dNSName [2] IMPLICIT IA5String = 0x82
              if (gn.tag == 0x82 && gn.len > 0) {
                sanDnsNames.push(String.fromBytes(gn.data, gn.len));
              }
              sOff += gn.totalLen;
            }
          }
        }
        eOff += ext.totalLen;
      }
    }
    off += optField.totalLen;
  }

  let tbsBytes = new ByteBuffer(tbs.totalLen if tbs.totalLen > 0 else 1);
  if (tbs.totalLen > 0) {
    tbsBytes.writeBytes(cert.data, tbs.totalLen);
  }

  let certOff = tbs.totalLen;
  let certSigAlgDer = expectTag(
    ptrAdd(cert.data, certOff),
    cert.len - certOff,
    DerTag.Sequence as i32,
    "x509: expected Certificate signatureAlgorithm SEQUENCE" as u8*
  );
  let certSigAlgOid = parseAlgorithmOid(
    ptrAdd(cert.data, certOff),
    cert.len - certOff
  );
  if (!certSigAlgOid.equals(signatureOid)) {
    throw x509Err(certOff, "x509: signature algorithm mismatch" as u8*);
  }
  certOff += certSigAlgDer.totalLen;

  let sigBitDer = expectTag(
    ptrAdd(cert.data, certOff),
    cert.len - certOff,
    DerTag.BitString as i32,
    "x509: expected Certificate signatureValue BIT STRING" as u8*
  );
  if (sigBitDer.len < 1 || byteAt(sigBitDer.data, 0) != 0u8) {
    throw x509Err(certOff, "x509: invalid signatureValue BIT STRING unused bits" as u8*);
  }
  let sigLen = sigBitDer.len - 1;
  let signatureBytes = new ByteBuffer(sigLen if sigLen > 0 else 1);
  if (sigLen > 0) {
    signatureBytes.writeBytes(ptrAdd(sigBitDer.data, 1), sigLen);
  }

  return X509Cert {
    version: version,
    serial: serial,
    signatureOid: signatureOid,
    issuerCn: issuerCn,
    subjectCn: subjectCn,
    notBefore: notBefore,
    notAfter: notAfter,
    spkiOid: spkiOid,
    publicKey: publicKey,
    tbsBytes: tbsBytes,
    signatureBytes: signatureBytes,
    isCa: isCa,
    hasBasicConstraints: hasBasicConstraints,
    sanDnsNames: sanDnsNames,
  };
}

// Parses a PEM-encoded X.509 CERTIFICATE block using `./pem`.
export function parseX509Pem(pemText: String): X509Cert throws Error {
  let blocks = parsePem(pemText);
  let certLabel = String.fromCString("CERTIFICATE" as usize);
  for (let i: isize = 0; i < blocks.len; i += 1) {
    let blk = blocks.get(i);
    if (blk.label.equals(certLabel)) {
      return parseX509Der(blk.data.data, blk.data.len);
    }
  }
  throw x509Err(0, "x509: no CERTIFICATE PEM block found" as u8*);
}

// Verifies an X.509 certificate's Ed25519 signature (OID 1.3.101.112) against `issuerPub32`.
export function verifyX509Ed25519(cert: X509Cert, issuerPub32: u8*): bool {
  if ((issuerPub32 as usize) == 0) return false;
  let edOid = String.fromCString("1.3.101.112" as usize);
  if (!cert.signatureOid.equals(edOid)) return false;
  if (!cert.spkiOid.equals(edOid)) return false;
  if (cert.publicKey.len != ED25519_PUBLIC_KEY_SIZE) return false;
  if (cert.signatureBytes.len != ED25519_SIGNATURE_SIZE) return false;
  if (cert.tbsBytes.len <= 0) return false;
  return ed25519Verify(issuerPub32, cert.tbsBytes.data, cert.tbsBytes.len, cert.signatureBytes.data);
}

function parseTwoDigits(s: String, off: isize): i32 {
  if (off < 0 || off + 2 > s.len) return -1;
  let d0 = byteAt(s.data, off) as i32;
  let d1 = byteAt(s.data, off + 1) as i32;
  if (d0 < 48 || d0 > 57 || d1 < 48 || d1 > 57) return -1;
  return (d0 - 48) * 10 + (d1 - 48);
}

// Howard Hinnant civil date -> days since 1970-01-01.
function daysFromCivil(year: i64, month: i64, day: i64): i64 {
  let y = year - (1 as i64) if month <= (2 as i64) else year;
  let era = (y if y >= (0 as i64) else y - (399 as i64)) / (400 as i64);
  let yoe = y - era * (400 as i64);
  let mOff = month + (-3 as i64 if month > (2 as i64) else 9 as i64);
  let doy = ((153 as i64) * mOff + (2 as i64)) / (5 as i64) + day - (1 as i64);
  let doe = yoe * (365 as i64) + yoe / (4 as i64) - yoe / (100 as i64) + doy;
  return era * (146097 as i64) + doe - (719468 as i64);
}

// Parses ASN.1 UTCTime (`YYMMDDHHMMSSZ`) or GeneralizedTime (`YYYYMMDDHHMMSSZ`) to Unix seconds.
// Returns `-1` on malformed input.
export function parseX509TimeUnix(raw: String): i64 {
  let year: i32 = 0;
  let pos: isize = 0;
  if (raw.len == 13 && byteAt(raw.data, 12) == 90u8) {
    let yy = parseTwoDigits(raw, 0);
    if (yy < 0) return -1 as i64;
    year = (1900 + yy) if yy >= 50 else (2000 + yy);
    pos = 2;
  } else if (raw.len == 15 && byteAt(raw.data, 14) == 90u8) {
    let hi = parseTwoDigits(raw, 0);
    let lo = parseTwoDigits(raw, 2);
    if (hi < 0 || lo < 0) return -1 as i64;
    year = hi * 100 + lo;
    pos = 4;
  } else {
    return -1 as i64;
  }
  let month = parseTwoDigits(raw, pos);
  let day = parseTwoDigits(raw, pos + 2);
  let hour = parseTwoDigits(raw, pos + 4);
  let minute = parseTwoDigits(raw, pos + 6);
  let second = parseTwoDigits(raw, pos + 8);
  if (month < 1 || month > 12 || day < 1 || day > 31) return -1 as i64;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 60) return -1 as i64;
  let days = daysFromCivil(year as i64, month as i64, day as i64);
  return days * (86400 as i64) + (hour as i64) * (3600 as i64) + (minute as i64) * (60 as i64) + (second as i64);
}

// Verifies `cert.notBefore <= nowUnixSec <= cert.notAfter`.
export function verifyX509Validity(cert: X509Cert, nowUnixSec: i64): bool {
  let nb = parseX509TimeUnix(cert.notBefore);
  let na = parseX509TimeUnix(cert.notAfter);
  if (nb < (0 as i64) || na < (0 as i64)) return false;
  return nowUnixSec >= nb && nowUnixSec <= na;
}

function asciiLower(b: u8): u8 {
  if (b >= 65u8 && b <= 90u8) return ((b as i32) + 32) as u8;
  return b;
}

function dnsNameMatches(pattern: String, hostname: String): bool {
  if (pattern.len == 0 || hostname.len == 0) return false;
  if (pattern.len >= 3 && byteAt(pattern.data, 0) == 42u8 && byteAt(pattern.data, 1) == 46u8) {
    // RFC 6125 single-label left-most wildcard `*.suffix`.
    let suffix = pattern.slice(1, pattern.len); // includes leading '.'
    if (hostname.len <= suffix.len) return false;
    let firstDot = hostname.indexOf(46u8);
    // Reject bare domain, multi-label prefix, or suffix mismatch.
    if (firstDot <= 0 || firstDot != hostname.len - suffix.len) return false;
    for (let i: isize = 0; i < suffix.len; i += 1) {
      if (asciiLower(byteAt(hostname.data, firstDot + i)) != asciiLower(byteAt(suffix.data, i))) return false;
    }
    return true;
  }
  if (pattern.len != hostname.len) return false;
  for (let i: isize = 0; i < pattern.len; i += 1) {
    if (asciiLower(byteAt(pattern.data, i)) != asciiLower(byteAt(hostname.data, i))) return false;
  }
  return true;
}

// Verifies `hostname` against SAN `dNSName` entries when present, falling back to `subjectCn`.
export function verifyX509Hostname(cert: X509Cert, hostname: String): bool {
  if (hostname.isEmpty()) return false;
  if (cert.sanDnsNames.len > 0) {
    for (let i: isize = 0; i < cert.sanDnsNames.len; i += 1) {
      if (dnsNameMatches(cert.sanDnsNames.get(i), hostname)) return true;
    }
    return false;
  }
  return dnsNameMatches(cert.subjectCn, hostname);
}

// Verifies an X.509 certificate signed with RSASSA-PKCS1-v1_5 + SHA-256 (`1.2.840.113549.1.1.11`).
export function verifyX509RsaSha256(cert: X509Cert, issuerSpkiKeyDer: u8*, issuerKeyLen: isize): bool {
  if ((issuerSpkiKeyDer as usize) == 0 || issuerKeyLen < 16 || cert.tbsBytes.len <= 0 || cert.signatureBytes.len < 64) {
    return false;
  }
  if (!cert.signatureOid.equals(String.fromCString("1.2.840.113549.1.1.11" as usize))) return false;
  let pk = parseRsaPublicKeyDer(issuerSpkiKeyDer, issuerKeyLen);
  if (!pk.ok) return false;
  let digest = new ByteBuffer(32);
  unsafe {
    sha256(cert.tbsBytes.data, cert.tbsBytes.len, digest.data);
  }
  return rsaVerifyPkcs1v15Sha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, digest.data, cert.signatureBytes.data, cert.signatureBytes.len);
}

// Verifies an X.509 certificate signed with RSASSA-PSS (`1.2.840.113549.1.1.10`) using SHA-256 + MGF1-SHA256.
export function verifyX509RsaPssSha256(cert: X509Cert, issuerSpkiKeyDer: u8*, issuerKeyLen: isize): bool {
  if ((issuerSpkiKeyDer as usize) == 0 || issuerKeyLen < 16 || cert.tbsBytes.len <= 0 || cert.signatureBytes.len < 64) {
    return false;
  }
  if (!cert.signatureOid.equals(String.fromCString("1.2.840.113549.1.1.10" as usize))) return false;
  let pk = parseRsaPublicKeyDer(issuerSpkiKeyDer, issuerKeyLen);
  if (!pk.ok) return false;
  let digest = new ByteBuffer(32);
  unsafe {
    sha256(cert.tbsBytes.data, cert.tbsBytes.len, digest.data);
  }
  return rsaVerifyPssSha256(pk.n.data, pk.n.len, pk.e.data, pk.e.len, digest.data, cert.signatureBytes.data, cert.signatureBytes.len, -1);
}

// Verifies `cert`'s signature against `issuer`'s public key, dispatching Ed25519, ECDSA P-256,
// RSA-PKCS#1 v1.5 SHA-256, or RSA-PSS SHA-256.
export function verifyX509Signature(cert: X509Cert, issuer: X509Cert): bool {
  if (cert.signatureOid.equals(String.fromCString("1.3.101.112" as usize))) {
    return issuer.publicKey.len == ED25519_PUBLIC_KEY_SIZE && verifyX509Ed25519(cert, issuer.publicKey.data);
  }
  if (cert.signatureOid.equals(String.fromCString("1.2.840.10045.4.3.2" as usize))) {
    return issuer.publicKey.len == 65 && verifyX509EcdsaP256(cert, issuer.publicKey.data);
  }
  if (cert.signatureOid.equals(String.fromCString("1.2.840.113549.1.1.11" as usize))) {
    return verifyX509RsaSha256(cert, issuer.publicKey.data, issuer.publicKey.len);
  }
  if (cert.signatureOid.equals(String.fromCString("1.2.840.113549.1.1.10" as usize))) {
    return verifyX509RsaPssSha256(cert, issuer.publicKey.data, issuer.publicKey.len);
  }
  return false;
}

// Verifies a leaf-to-issuer Ed25519 or ECDSA P-256 certificate chain anchored at a self-signed `trustedRoot`.
// Enforces `BasicConstraints cA: TRUE` on issuers whenever the v3 extension is present.
export function verifyX509Chain(chain: Vector<X509Cert>, trustedRoot: X509Cert): bool {
  if (chain.len <= 0) return false;
  if (trustedRoot.hasBasicConstraints && !trustedRoot.isCa) return false;
  // Trusted root must be self-signed.
  if (!verifyX509Signature(trustedRoot, trustedRoot)) return false;
  for (let i: isize = 0; i < chain.len - 1; i += 1) {
    let cert = chain.get(i);
    let issuer = chain.get(i + 1);
    if (issuer.hasBasicConstraints && !issuer.isCa) return false;
    if (!verifyX509Signature(cert, issuer)) return false;
  }
  let top = chain.get(chain.len - 1);
  return verifyX509Signature(top, trustedRoot);
}

// Verifies a certificate chain against any trusted root in `roots` (e.g. `loadSystemCaRoots()`).
export function verifyX509AgainstBundle(chain: Vector<X509Cert>, roots: Vector<X509Cert>): bool {
  if (chain.len <= 0 || roots.len <= 0) return false;
  for (let i: isize = 0; i < roots.len; i += 1) {
    if (verifyX509Chain(chain, roots.get(i))) return true;
  }
  return false;
}

// Verifies an X.509 certificate signed with ECDSA P-256 + SHA-256 (`1.2.840.10045.4.3.2`)
// against an uncompressed 65-byte SEC1 issuer public key (`0x04 || X || Y`).
export function verifyX509EcdsaP256(cert: X509Cert, issuerPub65: u8*): bool {
  if ((issuerPub65 as usize) == 0 || cert.tbsBytes.len <= 0 || cert.signatureBytes.len < 8) return false;
  if (!cert.signatureOid.equals(String.fromCString("1.2.840.10045.4.3.2" as usize))) return false;
  let digest = new ByteBuffer(32);
  let rBuf = new ByteBuffer(32);
  let sBuf = new ByteBuffer(32);
  unsafe {
    sha256(cert.tbsBytes.data, cert.tbsBytes.len, digest.data);
    if (!decodeEcdsaDerSig(cert.signatureBytes.data, cert.signatureBytes.len, rBuf.data, sBuf.data)) {
      return false;
    }
    return p256Verify(issuerPub65, digest.data, rBuf.data, sBuf.data);
  }
}

// Parses all `CERTIFICATE` PEM blocks from a CA bundle string, skipping unparseable entries.
export function parseX509PemBundle(pemText: String): Vector<X509Cert> {
  let out = new Vector<X509Cert>(8);
  let blocks = parsePem(pemText) catch (_e) {
    return out;
  };
  let certLabel = String.fromCString("CERTIFICATE" as usize);
  for (let i: isize = 0; i < blocks.len; i += 1) {
    let blk = blocks.get(i);
    if (!blk.label.equals(certLabel)) continue;
    let cert = parseX509Der(blk.data.data, blk.data.len) catch (_e) {
      continue;
    };
    out.push(cert);
  }
  return out;
}

// Loads trusted root CA certificates from platform certificate locations supplied by `@modelscript/std/sys/pal/tls-ca`.
export function loadSystemCaRoots(): Vector<X509Cert> throws Error {
  let pathCount = systemCaBundlePathCount();
  let mark = scratchMark();
  let pathBuf = scratchAlloc(512);
  let i: i32 = 0;
  while (i < pathCount) {
    let n = copySystemCaBundlePath(i, pathBuf, 511);
    if (n > 0) {
      let p = String.new(0, 0);
      unsafe { p = String.fromBytes(pathBuf as u8*, n as isize); }
      let content: String = "";
      let ok = false;
      try {
        content = File.readAll(p);
        ok = true;
      } catch (_e) {
        ok = false;
      }
      if (ok && content.len > 0) {
        let certs = parseX509PemBundle(content);
        scratchReset(mark);
        return certs;
      }
    }
    i += 1;
  }
  let dirLen = systemCaDirPath(pathBuf, 511);
  if (dirLen > 0) {
    let dirPath = String.new(0, 0);
    unsafe { dirPath = String.fromBytes(pathBuf as u8*, dirLen as isize); }
    let out = new Vector<X509Cert>(8);
    let ok = false;
    try {
      let entries = Directory.read(dirPath);
      for (let ei: isize = 0; ei < entries.len; ei += 1) {
        let entry = entries.get(ei);
        if (entry.isDirectory) continue;
        let full = dirPath + "/" + entry.name;
        let content = File.readAll(full) catch (_e) {
          continue;
        };
        if (content.len > 0) {
          let batch = parseX509PemBundle(content);
          for (let j: isize = 0; j < batch.len; j += 1) {
            out.push(batch.get(j));
          }
        }
      }
      ok = true;
    } catch (_e) {
      ok = false;
    }
    if (ok && out.len > 0) {
      scratchReset(mark);
      return out;
    }
  }
  scratchReset(mark);
  throw Error.withMessage(ErrorKind.NotFound, 44, String.fromCString("x509: no system CA bundle found" as usize));
}
