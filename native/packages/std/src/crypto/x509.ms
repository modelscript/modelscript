// SPDX-License-Identifier: AGPL-3.0-or-later
// ASN.1 DER decoder and X.509 certificate parser (`@modelscript/std/crypto/x509`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { ED25519_PUBLIC_KEY_SIZE, ED25519_SIGNATURE_SIZE, ed25519Verify } from "./ed25519";
import { parsePem } from "./pem";
import { bytesToLowerHex } from "./sha256";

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

// Verifies a leaf-to-issuer Ed25519 certificate chain anchored at a self-signed `trustedRoot`.
export function verifyX509Chain(chain: Vector<X509Cert>, trustedRoot: X509Cert): bool {
  if (chain.len <= 0) return false;
  // Trusted root must be self-signed.
  if (!verifyX509Ed25519(trustedRoot, trustedRoot.publicKey.data)) return false;
  for (let i: isize = 0; i < chain.len - 1; i += 1) {
    let cert = chain.get(i);
    let issuer = chain.get(i + 1);
    if (!issuer.spkiOid.equals(String.fromCString("1.3.101.112" as usize))) return false;
    if (issuer.publicKey.len != ED25519_PUBLIC_KEY_SIZE) return false;
    if (!verifyX509Ed25519(cert, issuer.publicKey.data)) return false;
  }
  let top = chain.get(chain.len - 1);
  return verifyX509Ed25519(top, trustedRoot.publicKey.data);
}
