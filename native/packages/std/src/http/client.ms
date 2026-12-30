// SPDX-License-Identifier: AGPL-3.0-or-later
// HTTP/1.1 client over TCP (`@modelscript/std/http/client`).
import { Vector } from "@modelscript/std/coll/vector";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpStream } from "@modelscript/std/net/tcp";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import { asciiEqualIgnoreCase, httpErr } from "./headers";
import { HttpRequest, buildHttpRequest, formatHttpRequest } from "./request";
import { HttpResponse, parseHttpResponse } from "./response";
import { TlsStream } from "./tls";

function hexDigitVal(b: u8): i32 {
  if (b >= 48u8 && b <= 57u8) return (b as i32) - 48;
  if (b >= 65u8 && b <= 70u8) return (b as i32) - 55;
  if (b >= 97u8 && b <= 102u8) return (b as i32) - 87;
  return -1;
}

function completeChunkedEnd(buf: String, bodyStart: isize): isize {
  let crlf = String.fromCString("\r\n" as usize);
  let crlfCrlf = String.fromCString("\r\n\r\n" as usize);
  let pos = bodyStart;
  while (true) {
    let rest = buf.slice(pos, buf.len);
    let lineEndRel = rest.find(crlf);
    if (lineEndRel < 0) return -1;
    let sizeLine = rest.slice(0, lineEndRel);
    let semi = sizeLine.indexOf(59u8);
    let hexPart = sizeLine.slice(0, semi) if semi >= 0 else sizeLine;
    hexPart = hexPart.trim();
    if (hexPart.isEmpty()) return -1;
    let chunkSize: isize = 0;
    for (let i: isize = 0; i < hexPart.len; i += 1) {
      let b: u8 = 0u8;
      unsafe { b = hexPart.data[i]; }
      let d = hexDigitVal(b);
      if (d < 0) return -1;
      if (chunkSize > ((buf.len - pos) >> 4) + 1) return -1;
      chunkSize = (chunkSize << 4) | (d as isize);
    }
    pos = pos + lineEndRel + 2;
    if (chunkSize == 0) {
      let trailer = buf.slice(pos, buf.len);
      if (trailer.startsWith(crlf)) return pos + 2;
      let trEnd = trailer.find(crlfCrlf);
      if (trEnd >= 0) return pos + trEnd + 4;
      return -1;
    }
    if (pos + chunkSize + 2 > buf.len) return -1;
    pos = pos + chunkSize + 2;
  }
}

// Returns the byte length of a complete HTTP/1.x response in `buf`, or `-1` if incomplete.
export function completeResponseLength(buf: String): isize {
  let sep = String.fromCString("\r\n\r\n" as usize);
  let headerEnd = buf.find(sep);
  if (headerEnd < 0) return -1;

  let crlf = String.fromCString("\r\n" as usize);
  let clName = String.fromCString("Content-Length" as usize);
  let teName = String.fromCString("Transfer-Encoding" as usize);
  let bodyStart = headerEnd + 4;

  let lineEnd = buf.slice(0, headerEnd).find(crlf);
  let statusLine = buf.slice(0, lineEnd) if lineEnd >= 0 else buf.slice(0, headerEnd);
  let sp1 = statusLine.indexOf(32u8);
  if (sp1 >= 0 && sp1 + 4 <= statusLine.len) {
    let codeStr = statusLine.slice(sp1 + 1, sp1 + 4);
    let statusCode = parseI64(codeStr) catch -1;
    if ((statusCode >= (100 as i64) && statusCode < (200 as i64)) || statusCode == (204 as i64) || statusCode == (304 as i64)) {
      return bodyStart;
    }
  }
  if (lineEnd < 0) return -1;

  let pos = lineEnd + 2;
  let contentLength: i64 = -1;
  let isChunked = false;

  while (pos < headerEnd) {
    let rest = buf.slice(pos, headerEnd);
    let rel = rest.find(crlf);
    let line = rest.slice(0, rel) if rel >= 0 else rest;
    let colon = line.indexOf(58u8);
    if (colon > 0) {
      let name = line.slice(0, colon);
      let val = line.slice(colon + 1, line.len).trim();
      if (asciiEqualIgnoreCase(name, clName)) {
        contentLength = parseI64(val) catch -1;
      } else if (asciiEqualIgnoreCase(name, teName)) {
        if (asciiEqualIgnoreCase(val, String.fromCString("chunked" as usize))) {
          isChunked = true;
        }
      }
    }
    if (rel < 0) break;
    pos = pos + rel + 2;
  }

  if (isChunked) {
    return completeChunkedEnd(buf, bodyStart);
  }
  if (contentLength >= (0 as i64)) {
    let bodyLen = buf.len - bodyStart;
    if ((bodyLen as i64) >= contentLength) {
      return bodyStart + (contentLength as isize);
    }
    return -1;
  }
  return -1;
}

// Performs an HTTP/1.1 request over a TCP connection, reading until peer close and
// parsing via `parseHttpResponse` (enforces CL+TE smuggling rejection and chunk decoding).
@alloc(ManualScratch)
export function httpRequestOverTcp(
  address: SocketAddress,
  host: String,
  method: String,
  path: String,
  contentType: String,
  body: String
): HttpResponse throws Error {
  let wire = buildHttpRequest(method, host, path, contentType, body);
  let stream = TcpStream.connect(address);
  let respBuf = new ByteBuffer(4096);
  let mark = scratchMark();
  let chunkCap: usize = 4096;
  let chunk: u8* = 0 as u8*;
  unsafe {
    chunk = scratchAlloc(chunkCap) as u8*;
  }
  try {
    let sent: isize = 0;
    while (sent < wire.len) {
      let ptr: u8* = 0 as u8*;
      unsafe {
        ptr = ((wire.data as usize) + (sent as usize)) as u8*;
      }
      let n = stream.write(ptr, (wire.len - sent) as usize);
      if (n <= 0) {
        throw httpErr(ErrorKind.BrokenPipe, "http: short write on TCP stream" as u8*);
      }
      sent += n as isize;
    }
    while (true) {
      let n = stream.read(chunk, chunkCap);
      if (n == 0) break;
      respBuf.writeBytes(chunk, n as isize);
      if (completeResponseLength(respBuf.toView()) >= 0) break;
    }
  } finally {
    scratchReset(mark);
    stream.close() catch (_ce) {};
  }
  return parseHttpResponse(respBuf.toView());
}

export function httpGet(address: SocketAddress, host: String, path: String): HttpResponse throws Error {
  return httpRequestOverTcp(
    address,
    host,
    String.fromCString("GET" as usize),
    path,
    String.new(0, 0),
    String.new(0, 0)
  );
}

export function httpPost(
  address: SocketAddress,
  host: String,
  path: String,
  contentType: String,
  body: String
): HttpResponse throws Error {
  return httpRequestOverTcp(address, host, String.fromCString("POST" as usize), path, contentType, body);
}

@alloc(ManualScratch)
function sendHttpWireOverTls(tls: TlsStream, wire: String): HttpResponse throws Error {
  let respBuf = new ByteBuffer(4096);
  let mark = scratchMark();
  let chunkCap: usize = 4096;
  let chunk: u8* = 0 as u8*;
  unsafe {
    chunk = scratchAlloc(chunkCap) as u8*;
  }
  try {
    let sent: isize = 0;
    while (sent < wire.len) {
      let ptr: u8* = 0 as u8*;
      unsafe {
        ptr = ((wire.data as usize) + (sent as usize)) as u8*;
      }
      let n = tls.write(ptr, (wire.len - sent) as usize);
      if (n <= 0) {
        throw httpErr(ErrorKind.BrokenPipe, "http: short write on TLS stream" as u8*);
      }
      sent += n as isize;
    }
    tls.flush();
    while (true) {
      let n = tls.read(chunk, chunkCap);
      if (n == 0) break;
      respBuf.writeBytes(chunk, n as isize);
      if (completeResponseLength(respBuf.toView()) >= 0) break;
    }
  } finally {
    scratchReset(mark);
  }
  return parseHttpResponse(respBuf.toView());
}

// Sends a formatted `HttpRequest` over an established `TlsStream` and parses the response.
export function httpRequestOverTls(tls: TlsStream, req: HttpRequest): HttpResponse throws Error {
  return sendHttpWireOverTls(tls, formatHttpRequest(req));
}

// Sends an HTTP/1.1 GET request over an established `TlsStream` and parses the response.
export function httpsGet(tls: TlsStream, host: String, path: String): HttpResponse throws Error {
  let wire = buildHttpRequest(
    String.fromCString("GET" as usize),
    host,
    path,
    String.new(0, 0),
    String.new(0, 0)
  );
  return sendHttpWireOverTls(tls, wire);
}

// Sends an HTTP/1.1 POST request over an established `TlsStream` and parses the response.
export function httpsPost(
  tls: TlsStream,
  host: String,
  path: String,
  contentType: String,
  body: String
): HttpResponse throws Error {
  let wire = buildHttpRequest(
    String.fromCString("POST" as usize),
    host,
    path,
    contentType,
    body
  );
  return sendHttpWireOverTls(tls, wire);
}

export class HttpClient {
  address: SocketAddress;
  host: String;

  constructor(address: SocketAddress, host: String) {
    this.address = address;
    this.host = host;
  }

  request(method: String, path: String, contentType: String, body: String): HttpResponse throws Error {
    return httpRequestOverTcp(this.address, this.host, method, path, contentType, body);
  }

  get(path: String): HttpResponse throws Error {
    return this.request(
      String.fromCString("GET" as usize),
      path,
      String.new(0, 0),
      String.new(0, 0)
    );
  }

  post(path: String, contentType: String, body: String): HttpResponse throws Error {
    return this.request(
      String.fromCString("POST" as usize),
      path,
      contentType,
      body
    );
  }
}

struct PooledTcpSlot {
  key: String;
  stream: TcpStream;
  inUse: bool;
}

// Keep-alive HTTP/1.1 TCP connection pool reusing idle sockets across requests.
export class HttpConnectionPool {
  private slots: Vector<PooledTcpSlot>;
  private maxIdle: isize;

  constructor(maxIdle: isize = 8) {
    this.slots = new Vector<PooledTcpSlot>(maxIdle if maxIdle > 0 else 1);
    this.maxIdle = maxIdle if maxIdle > 0 else 1;
  }

  private poolKey(address: SocketAddress, host: String): String {
    let b = new ByteBuffer(host.len + 16);
    b.writeView(host);
    b.writeByte(58); // ':'
    b.writeDecimalI32(address.port);
    return b.toView();
  }

  private takeIdle(key: String): TcpStream? {
    for (let i: isize = this.slots.len - 1; i >= 0; i -= 1) {
      let s = this.slots.getUnchecked(i);
      if (!s.inUse && s.key.equals(key)) {
        let last = this.slots.len - 1;
        if (i != last) {
          this.slots.setUnchecked(i, this.slots.getUnchecked(last));
        }
        this.slots.len = last;
        return s.stream;
      }
    }
    return null;
  }

  private putIdle(key: String, stream: TcpStream): void {
    if (this.slots.len >= this.maxIdle) {
      stream.close() catch (_ce) {};
      return;
    }
    this.slots.push(PooledTcpSlot { key: key, stream: stream, inUse: false });
  }

  idleCount(): isize {
    return this.slots.len;
  }

  closeAll(): void {
    for (let i: isize = 0; i < this.slots.len; i += 1) {
      let s = this.slots.getUnchecked(i);
      s.stream.close() catch (_ce) {};
    }
    this.slots.len = 0;
  }

  private buildKeepAliveWire(method: String, host: String, path: String, contentType: String, body: String): String throws Error {
    let base = buildHttpRequest(method, host, path, contentType, body);
    let closeHdr = String.fromCString("Connection: close\r\n" as usize);
    let keepHdr = String.fromCString("Connection: keep-alive\r\n" as usize);
    let idx = base.find(closeHdr);
    if (idx < 0) return base;
    let b = new ByteBuffer(base.len + 8);
    b.writeView(base.slice(0, idx));
    b.writeView(keepHdr);
    b.writeView(base.slice(idx + closeHdr.len, base.len));
    return b.toView();
  }

  @alloc(ManualScratch)
  request(
    address: SocketAddress,
    host: String,
    method: String,
    path: String,
    contentType: String,
    body: String,
  ): HttpResponse throws Error {
    let key = this.poolKey(address, host);
    let wire = this.buildKeepAliveWire(method, host, path, contentType, body);
    let mark = scratchMark();
    let chunkCap: usize = 4096;
    let chunk: u8* = 0 as u8*;
    unsafe { chunk = scratchAlloc(chunkCap) as u8*; }

    for (let attempt: i32 = 0; attempt < 2; attempt += 1) {
      let reused = false;
      let streamOpt = this.takeIdle(key);
      let stream: TcpStream;
      if (streamOpt != null && attempt == 0) {
        stream = streamOpt;
        reused = true;
      } else {
        if (streamOpt != null) streamOpt.close() catch (_ce) {};
        stream = TcpStream.connect(address);
      }

      let respBuf = new ByteBuffer(4096);
      let stale = false;
      try {
        let sent: isize = 0;
        while (sent < wire.len) {
          let ptr: u8* = 0 as u8*;
          unsafe { ptr = ((wire.data as usize) + (sent as usize)) as u8*; }
          let n = stream.write(ptr, (wire.len - sent) as usize);
          if (n <= 0) {
            if (reused) { stale = true; break; }
            throw httpErr(ErrorKind.BrokenPipe, "http: short write on pooled TCP stream" as u8*);
          }
          sent += n as isize;
        }
        if (!stale) {
          let firstRead = true;
          while (true) {
            let n = stream.read(chunk, chunkCap);
            if (n == 0) {
              if (firstRead && reused) stale = true;
              break;
            }
            firstRead = false;
            respBuf.writeBytes(chunk, n as isize);
            if (completeResponseLength(respBuf.toView()) >= 0) break;
          }
        }
      } catch (e) {
        stream.close() catch (_ce) {};
        if (reused && attempt == 0) continue;
        scratchReset(mark);
        throw e;
      }

      if (stale) {
        stream.close() catch (_ce) {};
        continue;
      }

      scratchReset(mark);
      let rawResp = respBuf.toView();
      let resp = parseHttpResponse(rawResp);
      let connHeader = resp.header(String.fromCString("Connection" as usize));
      let closeRequested = connHeader != null && asciiEqualIgnoreCase(connHeader, String.fromCString("close" as usize));
      if (!closeRequested && completeResponseLength(rawResp) >= 0) {
        this.putIdle(key, stream);
      } else {
        stream.close() catch (_ce) {};
      }
      return resp;
    }

    scratchReset(mark);
    throw httpErr(ErrorKind.ConnectionReset, "http: pooled connection retry exhausted" as u8*);
  }
}
