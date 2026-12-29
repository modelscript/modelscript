// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript PostgreSQL Wire Protocol v3 codec & SCRAM-SHA-256 helpers (`@modelscript/std/db/postgres`).
// Layer 1 implementation with zero C dependencies.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { alloc, allocUninit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { SHA256_DIGEST_SIZE, sha256View } from "@modelscript/std/crypto/sha256";
import { hmacSha256View } from "@modelscript/std/crypto/hmac";
import { pbkdf2HmacSha256 } from "@modelscript/std/crypto/hkdf";
import { memZeroize } from "@modelscript/std/crypto/subtle";
import { base64Encode } from "@modelscript/std/encoding/base64";
import { SqliteValue } from "./sqlite";

export const PG_PROTOCOL_VERSION: i32 = 0x00030000;

export const PG_AUTH_OK: i32 = 0;
export const PG_AUTH_CLEARTEXT_PASSWORD: i32 = 3;
export const PG_AUTH_MD5_PASSWORD: i32 = 5;
export const PG_AUTH_SASL: i32 = 10;

export enum PgMessageKind {
  Authentication,
  ReadyForQuery,
  RowDescription,
  DataRow,
  CommandComplete,
  ErrorResponse,
  ParseComplete,
  BindComplete,
  ParameterStatus,
  Unknown,
}

export class PgMessage {
  kind: PgMessageKind;
  tag: u8;
  payload: ByteBuffer;

  constructor(kind: PgMessageKind, tag: u8, payload: ByteBuffer) {
    this.kind = kind;
    this.tag = tag;
    this.payload = payload;
  }
}

export class PgDecodeResult {
  message: PgMessage;
  bytesConsumed: isize;

  constructor(message: PgMessage, bytesConsumed: isize) {
    this.message = message;
    this.bytesConsumed = bytesConsumed;
  }
}

export struct PgColumnDesc {
  name: String;
  tableOid: i32;
  attrNum: i16;
  typeOid: i32;
  typeSize: i16;
  typeMod: i32;
  formatCode: i16;

  new(
    name: String,
    tableOid: i32,
    attrNum: i16,
    typeOid: i32,
    typeSize: i16,
    typeMod: i32,
    formatCode: i16
  ): PgColumnDesc {
    return PgColumnDesc {
      name: name,
      tableOid: tableOid,
      attrNum: attrNum,
      typeOid: typeOid,
      typeSize: typeSize,
      typeMod: typeMod,
      formatCode: formatCode,
    };
  }
}

export struct PgErrorInfo {
  severity: String;
  code: String;
  message: String;

  new(severity: String, code: String, message: String): PgErrorInfo {
    return PgErrorInfo { severity: severity, code: code, message: message };
  }
}

export struct PgCell {
  isNull: bool;
  value: String;

  new(isNull: bool, value: String): PgCell {
    return PgCell { isNull: isNull, value: value };
  }
}

export class PgDataRow {
  cells: Vector<PgCell>;

  constructor(cells: Vector<PgCell>) {
    this.cells = cells;
  }

  len(): isize {
    return this.cells.len;
  }

  isNull(i: isize): bool {
    return this.cells.get(i).isNull;
  }

  get(i: isize): String? {
    let cell = this.cells.get(i);
    if (cell.isNull) return null;
    return cell.value;
  }
}

function pgErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function copyOwnedSlice(data: u8*, start: isize, length: isize): String {
  if (length <= 0) return String.new(0, 0);
  let dst = allocUninit(length as usize);
  unsafe {
    copyBytes(dst, (data as usize) + (start as usize), length as usize);
  }
  return String.new(dst, length);
}

function findNul(data: u8*, len: isize, start: isize): isize {
  let i = start;
  unsafe {
    while (i < len) {
      if (data[i] == 0u8) return i;
      i += 1;
    }
  }
  return -1;
}

function writeBeI16(buf: ByteBuffer, v: i32): void {
  buf.writeByte((v >> 8) & 0xff);
  buf.writeByte(v & 0xff);
}

function writeBeI32(buf: ByteBuffer, v: i32): void {
  buf.writeByte((v >> 24) & 0xff);
  buf.writeByte((v >> 16) & 0xff);
  buf.writeByte((v >> 8) & 0xff);
  buf.writeByte(v & 0xff);
}

function patchBeI32At(buf: ByteBuffer, offset: isize, v: i32): void {
  unsafe {
    buf.data[offset] = ((v >> 24) & 0xff) as u8;
    buf.data[offset + 1] = ((v >> 16) & 0xff) as u8;
    buf.data[offset + 2] = ((v >> 8) & 0xff) as u8;
    buf.data[offset + 3] = (v & 0xff) as u8;
  }
}

function writeCString(buf: ByteBuffer, s: String): void {
  if (s.len > 0) {
    buf.writeView(s);
  }
  buf.writeByte(0);
}

function readBeI16(data: u8*, offset: isize): i16 {
  unsafe {
    let b0 = (data[offset] as i32) & 0xff;
    let b1 = (data[offset + 1] as i32) & 0xff;
    let raw = (b0 << 8) | b1;
    return raw as i16;
  }
}

function readBeI32(data: u8*, offset: isize): i32 {
  unsafe {
    let b0 = (data[offset] as u32) & (0xff as u32);
    let b1 = (data[offset + 1] as u32) & (0xff as u32);
    let b2 = (data[offset + 2] as u32) & (0xff as u32);
    let b3 = (data[offset + 3] as u32) & (0xff as u32);
    let raw = (b0 << (24 as u32)) | (b1 << (16 as u32)) | (b2 << (8 as u32)) | b3;
    return raw as i32;
  }
}

function formatFloatParam(v: f64): ByteBuffer {
  let tmp = new ByteBuffer(32);
  tmp.writeDecimalF64(v, 15);
  let dotPos: isize = -1;
  unsafe {
    for (let i: isize = 0; i < tmp.len; i += 1) {
      if (tmp.data[i] == 46u8) {
        dotPos = i;
        break;
      }
    }
    if (dotPos >= 0) {
      while (tmp.len > dotPos + 2 && tmp.data[tmp.len - 1] == 48u8) {
        tmp.len -= 1;
      }
    }
  }
  return tmp;
}

function tagToMessageKind(tag: u8): PgMessageKind {
  let code = tag as i32;
  if (code == 82) return PgMessageKind.Authentication;   // 'R'
  if (code == 90) return PgMessageKind.ReadyForQuery;    // 'Z'
  if (code == 84) return PgMessageKind.RowDescription;   // 'T'
  if (code == 68) return PgMessageKind.DataRow;          // 'D'
  if (code == 67) return PgMessageKind.CommandComplete;  // 'C'
  if (code == 69) return PgMessageKind.ErrorResponse;    // 'E'
  if (code == 49) return PgMessageKind.ParseComplete;    // '1'
  if (code == 50) return PgMessageKind.BindComplete;     // '2'
  if (code == 83) return PgMessageKind.ParameterStatus;  // 'S'
  return PgMessageKind.Unknown;
}

// ============================================================================
// Frontend Message Encoders (big-endian network byte order)
// ============================================================================

// StartupMessage: 4B len + 4B protocol (0x00030000) + "user\0<user>\0database\0<db>\0\0".
export function pgEncodeStartup(user: String, database: String): ByteBuffer {
  let buf = new ByteBuffer(32 + user.len + database.len);
  writeBeI32(buf, 0);
  writeBeI32(buf, PG_PROTOCOL_VERSION);
  writeCString(buf, String.fromCString("user" as usize));
  writeCString(buf, user);
  writeCString(buf, String.fromCString("database" as usize));
  writeCString(buf, database);
  buf.writeByte(0);
  patchBeI32At(buf, 0, buf.len as i32);
  return buf;
}

// PasswordMessage: 'p' + 4B len + NUL-terminated password.
export function pgEncodePassword(password: String): ByteBuffer {
  let buf = new ByteBuffer(6 + password.len);
  buf.writeByte(112); // 'p'
  writeBeI32(buf, (5 + password.len) as i32);
  writeCString(buf, password);
  return buf;
}

// Simple Query: 'Q' + 4B len + NUL-terminated sql.
export function pgEncodeQuery(sql: String): ByteBuffer {
  let buf = new ByteBuffer(6 + sql.len);
  buf.writeByte(81); // 'Q'
  writeBeI32(buf, (5 + sql.len) as i32);
  writeCString(buf, sql);
  return buf;
}

// Extended Query Parse: 'P' + 4B len + NUL stmtName + NUL sql + 2B paramCount=0.
export function pgEncodeParse(stmtName: String, sql: String): ByteBuffer {
  let buf = new ByteBuffer(9 + stmtName.len + sql.len);
  buf.writeByte(80); // 'P'
  writeBeI32(buf, 0);
  writeCString(buf, stmtName);
  writeCString(buf, sql);
  writeBeI16(buf, 0);
  patchBeI32At(buf, 1, (buf.len - 1) as i32);
  return buf;
}

// Extended Query Bind: 'B' + 4B len + NUL portal + NUL stmtName + 2B fmtCount=0 +
// 2B paramCount + params (i32 -1 for Null, else i32 len + UTF-8 text) + 2B resultFmtCount=0.
export function pgEncodeBind(portal: String, stmtName: String, params: Vector<SqliteValue>): ByteBuffer {
  let buf = new ByteBuffer(16 + portal.len + stmtName.len + params.len * 8);
  buf.writeByte(66); // 'B'
  writeBeI32(buf, 0);
  writeCString(buf, portal);
  writeCString(buf, stmtName);
  writeBeI16(buf, 0);
  writeBeI16(buf, params.len as i32);

  for (let i: isize = 0; i < params.len; i += 1) {
    let val = params.get(i);
    switch (val) {
      SqliteValue.Null => {
        writeBeI32(buf, -1);
      }
      SqliteValue.Int(v) => {
        let tmp = new ByteBuffer(24);
        tmp.writeDecimalI64(v);
        writeBeI32(buf, tmp.len as i32);
        buf.writeBytes(tmp.data, tmp.len);
      }
      SqliteValue.Float(v) => {
        let tmp = formatFloatParam(v);
        writeBeI32(buf, tmp.len as i32);
        buf.writeBytes(tmp.data, tmp.len);
      }
      SqliteValue.Text(s) => {
        writeBeI32(buf, s.len as i32);
        if (s.len > 0) {
          buf.writeView(s);
        }
      }
    }
  }

  writeBeI16(buf, 0);
  patchBeI32At(buf, 1, (buf.len - 1) as i32);
  return buf;
}

// Extended Query Execute: 'E' + 4B len + NUL portal + 4B maxRows.
export function pgEncodeExecute(portal: String, maxRows: i32): ByteBuffer {
  let buf = new ByteBuffer(10 + portal.len);
  buf.writeByte(69); // 'E'
  writeBeI32(buf, (9 + portal.len) as i32);
  writeCString(buf, portal);
  writeBeI32(buf, maxRows);
  return buf;
}

// Extended Query Sync: 'S' + 4B len=4.
export function pgEncodeSync(): ByteBuffer {
  let buf = new ByteBuffer(5);
  buf.writeByte(83); // 'S'
  writeBeI32(buf, 4);
  return buf;
}

// Terminate: 'X' + 4B len=4.
export function pgEncodeTerminate(): ByteBuffer {
  let buf = new ByteBuffer(5);
  buf.writeByte(88); // 'X'
  writeBeI32(buf, 4);
  return buf;
}

// ============================================================================
// Backend Message Decoders
// ============================================================================

// Decodes a single backend frame starting at `offset` within `data[0..len)`.
export function pgDecodeMessage(data: u8*, len: isize, offset: isize): PgDecodeResult throws Error {
  if (offset < 0 || len < 0 || offset > len) {
    throw pgErr(ErrorKind.OutOfBounds, "postgres: decode offset out of bounds" as u8*);
  }
  let avail = len - offset;
  if (avail < 5) {
    throw pgErr(ErrorKind.UnexpectedEof, "postgres: truncated message header" as u8*);
  }
  let tag: u8 = 0u8;
  unsafe {
    tag = data[offset];
  }
  let msgLen = readBeI32(data, offset + 1);
  if (msgLen < 4) {
    throw pgErr(ErrorKind.InvalidInput, "postgres: invalid message length (< 4)" as u8*);
  }
  let totalLen = 1 + (msgLen as isize);
  if (totalLen > avail) {
    throw pgErr(ErrorKind.UnexpectedEof, "postgres: truncated message payload" as u8*);
  }
  let payloadLen = (msgLen - 4) as isize;
  let payload = new ByteBuffer(payloadLen);
  if (payloadLen > 0) {
    unsafe {
      payload.writeBytes(((data as usize) + (offset as usize) + 5) as u8*, payloadLen);
    }
  }
  let msg = new PgMessage(tagToMessageKind(tag), tag, payload);
  return new PgDecodeResult(msg, totalLen);
}

// Parses a `RowDescription` ('T') message payload.
export function pgParseRowDescription(payload: ByteBuffer): Vector<PgColumnDesc> throws Error {
  if (payload.len < 2) {
    throw pgErr(ErrorKind.UnexpectedEof, "postgres: truncated RowDescription header" as u8*);
  }
  let fieldCount = readBeI16(payload.data, 0) as isize;
  if (fieldCount < 0) {
    throw pgErr(ErrorKind.InvalidInput, "postgres: negative RowDescription field count" as u8*);
  }
  let cols = new Vector<PgColumnDesc>(fieldCount if fieldCount > 0 else 4);
  let pos: isize = 2;
  for (let i: isize = 0; i < fieldCount; i += 1) {
    let nulPos = findNul(payload.data, payload.len, pos);
    if (nulPos < 0) {
      throw pgErr(ErrorKind.UnexpectedEof, "postgres: unterminated column name in RowDescription" as u8*);
    }
    let name = copyOwnedSlice(payload.data, pos, nulPos - pos);
    pos = nulPos + 1;
    if (payload.len - pos < 18) {
      throw pgErr(ErrorKind.UnexpectedEof, "postgres: truncated column metadata in RowDescription" as u8*);
    }
    let tableOid = readBeI32(payload.data, pos);
    let attrNum = readBeI16(payload.data, pos + 4);
    let typeOid = readBeI32(payload.data, pos + 6);
    let typeSize = readBeI16(payload.data, pos + 10);
    let typeMod = readBeI32(payload.data, pos + 12);
    let formatCode = readBeI16(payload.data, pos + 16);
    pos += 18;
    cols.push(PgColumnDesc.new(name, tableOid, attrNum, typeOid, typeSize, typeMod, formatCode));
  }
  return cols;
}

// Parses a `DataRow` ('D') message payload (`-1` length -> null `PgCell`, else UTF-8 `String`).
export function pgParseDataRow(payload: ByteBuffer): PgDataRow throws Error {
  if (payload.len < 2) {
    throw pgErr(ErrorKind.UnexpectedEof, "postgres: truncated DataRow header" as u8*);
  }
  let colCount = readBeI16(payload.data, 0) as isize;
  if (colCount < 0) {
    throw pgErr(ErrorKind.InvalidInput, "postgres: negative DataRow column count" as u8*);
  }
  let cells = new Vector<PgCell>(colCount if colCount > 0 else 4);
  let pos: isize = 2;
  for (let i: isize = 0; i < colCount; i += 1) {
    if (payload.len - pos < 4) {
      throw pgErr(ErrorKind.UnexpectedEof, "postgres: truncated DataRow column length" as u8*);
    }
    let colLen = readBeI32(payload.data, pos);
    pos += 4;
    if (colLen == -1) {
      cells.push(PgCell.new(true, String.new(0, 0)));
    } else {
      if (colLen < 0 || (colLen as isize) > payload.len - pos) {
        throw pgErr(ErrorKind.UnexpectedEof, "postgres: invalid or truncated DataRow column value" as u8*);
      }
      cells.push(PgCell.new(false, copyOwnedSlice(payload.data, pos, colLen as isize)));
      pos += colLen as isize;
    }
  }
  return new PgDataRow(cells);
}

// Parses an `ErrorResponse` ('E') payload, extracting 'S' (severity), 'C' (SQLSTATE), and 'M' (message).
export function pgParseErrorResponse(payload: ByteBuffer): PgErrorInfo {
  let severity = String.new(0, 0);
  let code = String.new(0, 0);
  let message = String.new(0, 0);
  let pos: isize = 0;
  while (pos < payload.len) {
    let fieldType: u8 = 0u8;
    unsafe {
      fieldType = payload.data[pos];
    }
    pos += 1;
    if (fieldType == 0u8) break;
    let nulPos = findNul(payload.data, payload.len, pos);
    if (nulPos < 0) {
      let val = copyOwnedSlice(payload.data, pos, payload.len - pos);
      let ft = fieldType as i32;
      if (ft == 83) severity = val;
      else if (ft == 67) code = val;
      else if (ft == 77) message = val;
      break;
    }
    let val = copyOwnedSlice(payload.data, pos, nulPos - pos);
    let ft = fieldType as i32;
    if (ft == 83) severity = val;       // 'S'
    else if (ft == 67) code = val;      // 'C'
    else if (ft == 77) message = val;   // 'M'
    pos = nulPos + 1;
  }
  return PgErrorInfo.new(severity, code, message);
}

// Parses the 4-byte authentication code from an `Authentication` ('R') payload.
// Common values: 0=Ok, 3=Cleartext, 5=MD5, 10=SASL. Returns -1 if payload is too short.
export function pgParseAuthCode(payload: ByteBuffer): i32 {
  if (payload.len < 4) return -1;
  return readBeI32(payload.data, 0);
}

// ============================================================================
// SCRAM-SHA-256 Helpers (RFC 5802 / PostgreSQL)
// ============================================================================

// Builds the GS2-headered SCRAM client-first message: "n,,n=<user>,r=<nonce>".
export function pgScramClientFirst(user: String, nonce: String): String {
  let buf = new ByteBuffer(8 + user.len + nonce.len);
  buf.writeString("n,,n=" as u8*);
  buf.writeView(user);
  buf.writeString(",r=" as u8*);
  buf.writeView(nonce);
  return buf.toView();
}

// Computes the Base64-encoded SCRAM-SHA-256 ClientProof per RFC 5802 §3:
//   SaltedPassword  = Hi(password, salt, iterations)
//   ClientKey       = HMAC(SaltedPassword, "Client Key")
//   StoredKey       = H(ClientKey)
//   ClientSignature = HMAC(StoredKey, authMessage)
//   ClientProof     = ClientKey XOR ClientSignature
export function pgScramComputeProof(
  password: String,
  salt: u8*,
  saltLen: isize,
  iterations: i32,
  authMessage: String
): String {
  if (iterations <= 0) return String.new(0, 0);

  let saltedPassword: u8* = 0 as u8*;
  let clientKey: u8* = 0 as u8*;
  let storedKey: u8* = 0 as u8*;
  let clientSignature: u8* = 0 as u8*;
  let clientProof: u8* = 0 as u8*;
  unsafe {
    saltedPassword = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    clientKey = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    storedKey = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    clientSignature = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
    clientProof = alloc(SHA256_DIGEST_SIZE as usize) as u8*;
  }

  let ok = pbkdf2HmacSha256(
    password.data,
    password.len,
    salt,
    saltLen,
    iterations as u32,
    saltedPassword,
    SHA256_DIGEST_SIZE
  );
  if (!ok) {
    memZeroize(saltedPassword, SHA256_DIGEST_SIZE);
    return String.new(0, 0);
  }

  let saltedView = String.new(saltedPassword as usize, SHA256_DIGEST_SIZE);
  hmacSha256View(saltedView, String.fromCString("Client Key" as usize), clientKey);

  let clientKeyView = String.new(clientKey as usize, SHA256_DIGEST_SIZE);
  sha256View(clientKeyView, storedKey);

  let storedKeyView = String.new(storedKey as usize, SHA256_DIGEST_SIZE);
  hmacSha256View(storedKeyView, authMessage, clientSignature);

  unsafe {
    for (let i: isize = 0; i < SHA256_DIGEST_SIZE; i += 1) {
      clientProof[i] = clientKey[i] ^ clientSignature[i];
    }
  }

  let encoded = base64Encode(clientProof, SHA256_DIGEST_SIZE);
  memZeroize(saltedPassword, SHA256_DIGEST_SIZE);
  memZeroize(clientKey, SHA256_DIGEST_SIZE);
  memZeroize(storedKey, SHA256_DIGEST_SIZE);
  memZeroize(clientSignature, SHA256_DIGEST_SIZE);
  memZeroize(clientProof, SHA256_DIGEST_SIZE);
  return encoded;
}
