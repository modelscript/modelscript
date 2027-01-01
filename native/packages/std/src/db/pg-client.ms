// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript PostgreSQL client (`PgConnection`, `PgPool`) built on top of the
// Wire Protocol v3 codec (`./postgres`) and `@modelscript/std/net/tcp`.
import { ThrowingCloseable } from "@modelscript/std/core/throwing-closeable";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { allocUninit } from "@modelscript/std/mem/arena";
import { copyBytes } from "@modelscript/std/mem/bytes";
import { fillRandomBytes } from "@modelscript/std/sys/pal/random";
import { base64Decode, base64Encode } from "@modelscript/std/encoding/base64";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI32 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import { Dns } from "@modelscript/std/net/dns";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpStream } from "@modelscript/std/net/tcp";
import {
  PG_AUTH_CLEARTEXT_PASSWORD,
  PG_AUTH_OK,
  PG_AUTH_SASL,
  PgColumnDesc,
  PgDataRow,
  PgErrorInfo,
  PgMessage,
  PgMessageKind,
  pgDecodeMessage,
  pgEncodeBind,
  pgEncodeExecute,
  pgEncodeParse,
  pgEncodePassword,
  pgEncodeQuery,
  pgEncodeStartup,
  pgEncodeSync,
  pgEncodeTerminate,
  pgParseAuthCode,
  pgParseDataRow,
  pgParseErrorResponse,
  pgParseRowDescription,
  pgScramClientFirst,
  pgScramComputeProof,
} from "./postgres";
import { SqliteValue } from "./sqlite";
import { DbExecutor, DbRow, DbValue, SqlDialect, dbValueToSqlite } from "./value";

const PG_AUTH_SASL_CONTINUE: i32 = 11;
const PG_AUTH_SASL_FINAL: i32 = 12;

export enum PgSslMode {
  Disable = 0,
  Prefer = 1,
  Require = 2,
}

// PostgreSQL SSLRequest protocol code (`80877103` == `0x04d2162f`).
export const PG_SSL_REQUEST_CODE: i32 = 80877103;

export struct PgConfig {
  host: String;
  port: i32;
  user: String;
  password: String;
  database: String;
  maxConnections: i32;

  new(
    host: String,
    port: i32,
    user: String,
    password: String,
    database: String,
    maxConnections: i32
  ): PgConfig {
    return PgConfig {
      host: host,
      port: port,
      user: user,
      password: password,
      database: database,
      maxConnections: maxConnections,
    };
  }
}

export class PgQueryResult {
  columns: Vector<PgColumnDesc>;
  rows: Vector<PgDataRow>;
  commandTag: String;

  constructor(columns: Vector<PgColumnDesc>, rows: Vector<PgDataRow>, commandTag: String) {
    this.columns = columns;
    this.rows = rows;
    this.commandTag = commandTag;
  }

  rowCount(): isize {
    return this.rows.len;
  }
}

function pgClientErr(kind: i32, msg: u8*): Error {
  return Error.withMessage(kind, 0, String.fromCString(msg as usize));
}

function copyOwnedSlice(data: u8*, start: isize, length: isize): String {
  if (length <= 0) return String.new(0, 0);
  let dst = allocUninit(length as usize);
  copyBytes(dst, (data as usize) + (start as usize), length as usize);
  return String.new(dst, length);
}

function parseNulTerminated(payload: ByteBuffer): String {
  let i: isize = 0;
  unsafe {
    while (i < payload.len && payload.data[i] != 0u8) {
      i += 1;
    }
  }
  return copyOwnedSlice(payload.data, 0, i);
}

function formatPgError(info: PgErrorInfo): Error {
  let buf = new ByteBuffer(32 + info.code.len + info.message.len);
  buf.writeString("postgres" as u8*);
  if (!info.code.isEmpty()) {
    buf.writeString(" [" as u8*);
    buf.writeView(info.code);
    buf.writeString("]: " as u8*);
  } else {
    buf.writeString(": " as u8*);
  }
  if (!info.message.isEmpty()) {
    buf.writeView(info.message);
  } else if (!info.severity.isEmpty()) {
    buf.writeView(info.severity);
  } else {
    buf.writeString("unknown error" as u8*);
  }
  return Error.withMessage(ErrorKind.Other, 0, buf.toView());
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

function writeAll(stream: TcpStream, data: u8*, len: isize): void throws Error {
  let sent: isize = 0;
  while (sent < len) {
    let ptr: u8* = 0 as u8*;
    unsafe {
      ptr = ((data as usize) + (sent as usize)) as u8*;
    }
    let n = stream.write(ptr, (len - sent) as usize);
    if (n <= 0) {
      throw pgClientErr(ErrorKind.BrokenPipe, "postgres: short write on socket" as u8*);
    }
    sent += n as isize;
  }
}

function appendFrame(dst: ByteBuffer, msg: PgMessage): void {
  dst.writeByte(msg.tag as i32);
  writeBeI32(dst, (4 + msg.payload.len) as i32);
  if (msg.payload.len > 0) {
    dst.writeBytes(msg.payload.data, msg.payload.len);
  }
}

function hasScramSha256(payload: ByteBuffer): bool {
  let target = String.fromCString("SCRAM-SHA-256" as usize);
  let pos: isize = 4;
  while (pos < payload.len) {
    let start = pos;
    unsafe {
      while (pos < payload.len && payload.data[pos] != 0u8) {
        pos += 1;
      }
    }
    if (pos == start) break;
    let mech = String.new((payload.data as usize) + (start as usize), pos - start);
    if (mech.equals(target)) return true;
    pos += 1;
  }
  return false;
}

function encodeSaslInitialResponse(mechanism: String, clientFirst: String): ByteBuffer {
  let buf = new ByteBuffer(16 + mechanism.len + clientFirst.len);
  buf.writeByte(112); // 'p'
  writeBeI32(buf, 0);
  buf.writeView(mechanism);
  buf.writeByte(0);
  writeBeI32(buf, clientFirst.len as i32);
  if (clientFirst.len > 0) {
    buf.writeView(clientFirst);
  }
  patchBeI32At(buf, 1, (buf.len - 1) as i32);
  return buf;
}

function encodeSaslResponse(clientFinal: String): ByteBuffer {
  let buf = new ByteBuffer(8 + clientFinal.len);
  buf.writeByte(112); // 'p'
  writeBeI32(buf, (4 + clientFinal.len) as i32);
  if (clientFinal.len > 0) {
    buf.writeView(clientFinal);
  }
  return buf;
}

function generateScramNonce(): String throws Error {
  let raw = allocUninit(18);
  let rc = fillRandomBytes(raw, 18);
  if (rc < 0) {
    throw Error.fromNegativeErrno(rc);
  }
  unsafe {
    return base64Encode(raw as u8*, 18);
  }
}

function findScramField(serverFirst: String, key: u8): String {
  let pos: isize = 0;
  while (pos < serverFirst.len) {
    let start = pos;
    unsafe {
      while (pos < serverFirst.len && serverFirst.data[pos] != 44u8) {
        pos += 1;
      }
    }
    let partLen = pos - start;
    if (partLen >= 2) {
      unsafe {
        if (serverFirst.data[start] == key && serverFirst.data[start + 1] == 61u8) {
          return serverFirst.slice(start + 2, pos);
        }
      }
    }
    pos += 1;
  }
  return String.new(0, 0);
}

// Encodes the 8-byte PostgreSQL SSLRequest message: big-endian length=8 + code=80877103 (0x04d2162f).
export function pgEncodeSslRequest(): ByteBuffer {
  let buf = new ByteBuffer(8);
  writeBeI32(buf, 8);
  writeBeI32(buf, PG_SSL_REQUEST_CODE);
  return buf;
}

// Parses the single-byte PostgreSQL SSLResponse: 'S' -> true (TLS supported), 'N' -> false, else InvalidInput.
export function pgParseSslResponseByte(b: u8): bool throws Error {
  if (b == 83u8) return true;  // 'S'
  if (b == 78u8) return false; // 'N'
  throw pgClientErr(ErrorKind.InvalidInput, "postgres: invalid SSLResponse byte" as u8*);
}

// Deterministic state machine decoding a sequence of PostgreSQL backend frames into a `PgQueryResult`.
export function pgCollectQueryResult(frames: ByteBuffer): PgQueryResult throws Error {
  let columns = new Vector<PgColumnDesc>(4);
  let rows = new Vector<PgDataRow>(8);
  let commandTag = String.new(0, 0);
  let offset: isize = 0;

  while (offset < frames.len) {
    let decoded = pgDecodeMessage(frames.data, frames.len, offset);
    offset += decoded.bytesConsumed;
    let msg = decoded.message;
    switch (msg.kind) {
      PgMessageKind.RowDescription => {
        columns = pgParseRowDescription(msg.payload);
      }
      PgMessageKind.DataRow => {
        rows.push(pgParseDataRow(msg.payload));
      }
      PgMessageKind.CommandComplete => {
        commandTag = parseNulTerminated(msg.payload);
      }
      PgMessageKind.ErrorResponse => {
        throw formatPgError(pgParseErrorResponse(msg.payload));
      }
      PgMessageKind.ReadyForQuery => {
        return new PgQueryResult(columns, rows, commandTag);
      }
      PgMessageKind.ParseComplete => {}
      PgMessageKind.BindComplete => {}
      PgMessageKind.ParameterStatus => {}
      PgMessageKind.Authentication => {}
      PgMessageKind.Unknown => {}
    }
  }

  throw pgClientErr(ErrorKind.UnexpectedEof, "postgres: missing ReadyForQuery frame" as u8*);
}

export class PgConnection implements ThrowingCloseable {
  private stream: TcpStream;
  private readBuf: ByteBuffer;
  private readPos: isize;
  private closed: bool;

  constructor(stream: TcpStream) {
    this.stream = stream;
    this.readBuf = new ByteBuffer(4096);
    this.readPos = 0;
    this.closed = false;
  }

  dispose(): void {
    if (!this.closed) {
      this.closed = true;
      this.stream.dispose();
    }
  }

  isClosed(): bool {
    return this.closed;
  }

  private ensureOpen(): void throws Error {
    if (this.closed) {
      throw pgClientErr(ErrorKind.InvalidDescriptor, "postgres: connection is closed" as u8*);
    }
  }

  private readMore(): void throws Error {
    if (this.readPos > 0) {
      let rem = this.readBuf.len - this.readPos;
      if (rem > 0) {
        copyBytes(this.readBuf.data as usize, (this.readBuf.data as usize) + (this.readPos as usize), rem as usize);
      }
      this.readBuf.len = rem;
      this.readPos = 0;
    }
    this.readBuf.ensure(4096);
    let dst: u8* = 0 as u8*;
    unsafe {
      dst = ((this.readBuf.data as usize) + (this.readBuf.len as usize)) as u8*;
    }
    let n = this.stream.read(dst, 4096);
    if (n <= 0) {
      throw pgClientErr(ErrorKind.UnexpectedEof, "postgres: connection closed by server" as u8*);
    }
    this.readBuf.len += n as isize;
  }

  private readNextFrame(): PgMessage throws Error {
    while (true) {
      let avail = this.readBuf.len - this.readPos;
      if (avail >= 5) {
        let msgLen = readBeI32(this.readBuf.data, this.readPos + 1);
        if (msgLen < 4) {
          throw pgClientErr(ErrorKind.InvalidInput, "postgres: invalid message length (< 4)" as u8*);
        }
        let totalLen = 1 + (msgLen as isize);
        if (avail >= totalLen) {
          let decoded = pgDecodeMessage(this.readBuf.data, this.readBuf.len, this.readPos);
          this.readPos += decoded.bytesConsumed;
          if (this.readPos == this.readBuf.len) {
            this.readBuf.len = 0;
            this.readPos = 0;
          }
          return decoded.message;
        }
      }
      this.readMore();
    }
  }

  private readUntilReady(): ByteBuffer throws Error {
    let frames = new ByteBuffer(256);
    while (true) {
      let msg = this.readNextFrame();
      appendFrame(frames, msg);
      if (msg.kind == PgMessageKind.ReadyForQuery) {
        return frames;
      }
    }
  }

  private sendBuf(buf: ByteBuffer): void throws Error {
    writeAll(this.stream, buf.data, buf.len);
  }

  static connect(cfg: PgConfig): PgConnection throws Error {
    let resolved = Dns.resolveIpv4(cfg.host);
    let addr = SocketAddress.new(resolved.address, cfg.port);
    let stream = TcpStream.connect(addr);
    let conn = new PgConnection(stream);

    let startup = pgEncodeStartup(cfg.user, cfg.database);
    conn.sendBuf(startup) catch (e) {
      conn.dispose();
      throw e;
    };

    let scramNonce = String.new(0, 0);
    let scramClientFirstBare = String.new(0, 0);

    while (true) {
      let msg = conn.readNextFrame() catch (e) {
        conn.dispose();
        throw e;
      };
      if (msg.kind == PgMessageKind.ErrorResponse) {
        let err = formatPgError(pgParseErrorResponse(msg.payload));
        conn.dispose();
        throw err;
      }
      if (msg.kind == PgMessageKind.ReadyForQuery) {
        return conn;
      }
      if (msg.kind == PgMessageKind.Authentication) {
        let code = pgParseAuthCode(msg.payload);
        if (code == PG_AUTH_OK) {
          continue;
        }
        if (code == PG_AUTH_CLEARTEXT_PASSWORD) {
          let pwMsg = pgEncodePassword(cfg.password);
          conn.sendBuf(pwMsg) catch (e) {
            conn.dispose();
            throw e;
          };
          continue;
        }
        if (code == PG_AUTH_SASL) {
          if (!hasScramSha256(msg.payload)) {
            conn.dispose();
            throw pgClientErr(ErrorKind.Unsupported, "postgres: server did not offer SCRAM-SHA-256" as u8*);
          }
          scramNonce = generateScramNonce() catch (e) {
            conn.dispose();
            throw e;
          };
          let clientFirst = pgScramClientFirst(cfg.user, scramNonce);
          scramClientFirstBare = clientFirst.slice(3, clientFirst.len);
          let initMsg = encodeSaslInitialResponse(String.fromCString("SCRAM-SHA-256" as usize), clientFirst);
          conn.sendBuf(initMsg) catch (e) {
            conn.dispose();
            throw e;
          };
          continue;
        }
        if (code == PG_AUTH_SASL_CONTINUE) {
          let serverFirst = copyOwnedSlice(msg.payload.data, 4, msg.payload.len - 4);
          let combinedNonce = findScramField(serverFirst, 114u8); // 'r'
          let saltB64 = findScramField(serverFirst, 115u8);       // 's'
          let iterStr = findScramField(serverFirst, 105u8);       // 'i'
          if (combinedNonce.isEmpty() || saltB64.isEmpty() || iterStr.isEmpty()) {
            conn.dispose();
            throw pgClientErr(ErrorKind.InvalidInput, "postgres: malformed SCRAM server-first message" as u8*);
          }
          if (!combinedNonce.startsWith(scramNonce)) {
            conn.dispose();
            throw pgClientErr(ErrorKind.InvalidInput, "postgres: SCRAM server nonce mismatch" as u8*);
          }
          let salt = base64Decode(saltB64) catch (e) {
            conn.dispose();
            throw e;
          };
          let iterations = parseI32(iterStr) catch (e) {
            conn.dispose();
            throw e;
          };
          let finalNoProof = new ByteBuffer(16 + combinedNonce.len);
          finalNoProof.writeString("c=biws,r=" as u8*);
          finalNoProof.writeView(combinedNonce);
          let clientFinalNoProof = finalNoProof.toView();

          let authBuf = new ByteBuffer(scramClientFirstBare.len + serverFirst.len + clientFinalNoProof.len + 4);
          authBuf.writeView(scramClientFirstBare);
          authBuf.writeByte(44);
          authBuf.writeView(serverFirst);
          authBuf.writeByte(44);
          authBuf.writeView(clientFinalNoProof);
          let authMessage = authBuf.toView();

          let proof = pgScramComputeProof(cfg.password, salt.data, salt.len, iterations, authMessage);
          if (proof.isEmpty()) {
            conn.dispose();
            throw pgClientErr(ErrorKind.InvalidInput, "postgres: failed to compute SCRAM proof" as u8*);
          }

          let finalBuf = new ByteBuffer(clientFinalNoProof.len + proof.len + 4);
          finalBuf.writeView(clientFinalNoProof);
          finalBuf.writeString(",p=" as u8*);
          finalBuf.writeView(proof);
          let respMsg = encodeSaslResponse(finalBuf.toView());
          conn.sendBuf(respMsg) catch (e) {
            conn.dispose();
            throw e;
          };
          continue;
        }
        if (code == PG_AUTH_SASL_FINAL) {
          continue;
        }
        conn.dispose();
        throw pgClientErr(ErrorKind.Unsupported, "postgres: unsupported authentication method" as u8*);
      }
    }
  }

  query(sql: String): PgQueryResult throws Error {
    this.ensureOpen();
    this.sendBuf(pgEncodeQuery(sql));
    let frames = this.readUntilReady();
    return pgCollectQueryResult(frames);
  }

  queryParams(sql: String, params: Vector<SqliteValue>): PgQueryResult throws Error {
    this.ensureOpen();
    let empty = String.new(0, 0);
    let parseMsg = pgEncodeParse(empty, sql);
    let bindMsg = pgEncodeBind(empty, empty, params);
    let execMsg = pgEncodeExecute(empty, 0);
    let syncMsg = pgEncodeSync();
    let batch = new ByteBuffer(parseMsg.len + bindMsg.len + execMsg.len + syncMsg.len);
    batch.writeBytes(parseMsg.data, parseMsg.len);
    batch.writeBytes(bindMsg.data, bindMsg.len);
    batch.writeBytes(execMsg.data, execMsg.len);
    batch.writeBytes(syncMsg.data, syncMsg.len);
    this.sendBuf(batch);
    let frames = this.readUntilReady();
    return pgCollectQueryResult(frames);
  }

  begin(): void throws Error {
    let _r = this.query(String.fromCString("BEGIN" as usize));
  }

  commit(): void throws Error {
    let _r = this.query(String.fromCString("COMMIT" as usize));
  }

  rollback(): void throws Error {
    let _r = this.query(String.fromCString("ROLLBACK" as usize));
  }

  toDbRows(res: PgQueryResult): Vector<DbRow> {
    let out = new Vector<DbRow>(res.rows.len if res.rows.len > 0 else 4);
    for (let i: isize = 0; i < res.rows.len; i += 1) {
      out.push(DbRow.fromPgRow(res.columns, res.rows.get(i)));
    }
    return out;
  }

  withTenantTransaction(tenantId: String, fn: (PgConnection) => bool): bool throws Error {
    this.begin();
    let cfgParams = new Vector<SqliteValue>(1);
    cfgParams.push(SqliteValue.Text(tenantId));
    let _cfg = this.queryParams(
      String.fromCString("SELECT set_config('app.current_tenant_id', $1, true)" as usize),
      cfgParams
    ) catch (e) {
      this.rollback() catch (_rbErr) {};
      throw e;
    };
    let shouldCommit = false;
    try {
      shouldCommit = fn(this);
    } catch (e) {
      this.rollback() catch (_rbErr) {};
      throw e;
    }
    if (shouldCommit) {
      this.commit();
      return true;
    }
    this.rollback();
    return false;
  }

  close(): void throws Error {
    if (this.closed) return;
    this.closed = true;
    let term = pgEncodeTerminate();
    writeAll(this.stream, term.data, term.len) catch (_e) {};
    this.stream.close();
  }
}

function parsePgCommandTagCount(tag: String): i32 {
  if (tag.len <= 0) return 0;
  let end = tag.len;
  let pos = end;
  unsafe {
    while (pos > 0 && tag.data[pos - 1] >= 48u8 && tag.data[pos - 1] <= 57u8) {
      pos -= 1;
    }
  }
  if (pos == end) return 0;
  return parseI32(tag.slice(pos, end)) catch 0;
}

export class PgDbExecutor extends DbExecutor {
  private conn: PgConnection;

  constructor(conn: PgConnection) {
    this.conn = conn;
  }

  override dialect(): SqlDialect {
    return SqlDialect.Postgres;
  }

  override execSql(sql: String, params: Vector<DbValue>): i32 throws Error {
    if (params.len <= 0) {
      let res = this.conn.query(sql);
      return parsePgCommandTagCount(res.commandTag);
    }
    let pgParams = new Vector<SqliteValue>(params.len);
    for (let i: isize = 0; i < params.len; i += 1) {
      pgParams.push(dbValueToSqlite(params.get(i)));
    }
    let res = this.conn.queryParams(sql, pgParams);
    return parsePgCommandTagCount(res.commandTag);
  }

  override querySql(sql: String, params: Vector<DbValue>): Vector<DbRow> throws Error {
    if (params.len <= 0) {
      let res = this.conn.query(sql);
      return this.conn.toDbRows(res);
    }
    let pgParams = new Vector<SqliteValue>(params.len);
    for (let i: isize = 0; i < params.len; i += 1) {
      pgParams.push(dbValueToSqlite(params.get(i)));
    }
    let res = this.conn.queryParams(sql, pgParams);
    return this.conn.toDbRows(res);
  }

  override beginTx(): void throws Error {
    this.conn.begin();
  }

  override commitTx(): void throws Error {
    this.conn.commit();
  }

  override rollbackTx(): void throws Error {
    this.conn.rollback();
  }
}

export class PgPool {
  private config: PgConfig;
  private idle: Vector<PgConnection>;

  constructor(cfg: PgConfig) {
    this.config = cfg;
    let cap: isize = (cfg.maxConnections as isize) if cfg.maxConnections > 0 else 4;
    this.idle = new Vector<PgConnection>(cap);
  }

  acquire(): PgConnection throws Error {
    let existing = this.idle.pop();
    if (existing != null) {
      if (!existing.isClosed()) {
        return existing;
      }
    }
    return PgConnection.connect(this.config);
  }

  release(conn: PgConnection): void {
    if (conn.isClosed()) return;
    if (this.config.maxConnections > 0 && this.idle.len < (this.config.maxConnections as isize)) {
      this.idle.push(conn);
      return;
    }
    conn.close() catch (_e) {};
  }

  idleCount(): isize {
    return this.idle.len;
  }

  maxConnections(): i32 {
    return this.config.maxConnections;
  }

  closeAll(): void {
    while (this.idle.len > 0) {
      let existing = this.idle.pop();
      if (existing != null) {
        existing.close() catch (_e) {};
      }
    }
  }
}
