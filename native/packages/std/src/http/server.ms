// SPDX-License-Identifier: AGPL-3.0-or-later
// Single-request and keep-alive HTTP/1.1 server wrapper over `TcpListener` (`@modelscript/std/http/server`).
import { ThrowingCloseable } from "@modelscript/std/core/throwing-closeable";
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { moveBytes } from "@modelscript/std/mem/bytes";
import { regionEnter, regionExit } from "@modelscript/std/mem/region";
import { rcRelease, rcRetain } from "@modelscript/std/mem/rc";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpListener, TcpStream } from "@modelscript/std/net/tcp";
import { Atomic } from "@modelscript/std/sync/atomic";
import { TaskPool } from "@modelscript/std/sync/pool";
import { Descriptor } from "@modelscript/std/sys/pal";
import { acceptConnection } from "@modelscript/std/sys/pal/net";
import { POLL_READ, pollFdReadiness } from "@modelscript/std/sys/pal/poll";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import { asciiEqualIgnoreCase, httpErr } from "./headers";
import { HttpRequest, parseHttpRequest } from "./request";
import { HttpResponse, formatHttpResponse } from "./response";

function hexDigitVal(b: u8): i32 {
  if (b >= 48u8 && b <= 57u8) return (b as i32) - 48;
  if (b >= 65u8 && b <= 70u8) return (b as i32) - 55;
  if (b >= 97u8 && b <= 102u8) return (b as i32) - 87;
  return -1;
}

function completeChunkedEnd(buf: String, bodyStart: isize): isize {
  let crlf = String.fromCString("\r\n" as usize);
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
      let crlfCrlf = String.fromCString("\r\n\r\n" as usize);
      let trEnd = trailer.find(crlfCrlf);
      if (trEnd >= 0) return pos + trEnd + 4;
      return -1;
    }
    if (pos + chunkSize + 2 > buf.len) return -1;
    pos = pos + chunkSize + 2;
  }
}

function completeRequestLength(buf: String): isize {
  let sep = String.fromCString("\r\n\r\n" as usize);
  let headerEnd = buf.find(sep);
  if (headerEnd < 0) return -1;

  let crlf = String.fromCString("\r\n" as usize);
  let clName = String.fromCString("Content-Length" as usize);
  let teName = String.fromCString("Transfer-Encoding" as usize);
  let bodyStart = headerEnd + 4;
  let lineEnd = buf.slice(0, headerEnd).find(crlf);
  if (lineEnd < 0) return bodyStart;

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

  let bodyLen = buf.len - bodyStart;
  if (isChunked) {
    return completeChunkedEnd(buf, bodyStart);
  }
  if (contentLength >= (0 as i64)) {
    if ((bodyLen as i64) >= contentLength) {
      return bodyStart + (contentLength as isize);
    }
    return -1;
  }
  return bodyStart;
}

function isRequestComplete(buf: String): bool {
  return completeRequestLength(buf) >= 0;
}

function writeAll(stream: TcpStream, wire: String): void throws Error {
  let sent: isize = 0;
  while (sent < wire.len) {
    let ptr: u8* = 0 as u8*;
    unsafe {
      ptr = ((wire.data as usize) + (sent as usize)) as u8*;
    }
    let w = stream.write(ptr, (wire.len - sent) as usize);
    if (w <= 0) {
      throw httpErr(ErrorKind.BrokenPipe, "http: short write on TCP stream" as u8*);
    }
    sent += w as isize;
  }
}

function shouldKeepAlive(req: HttpRequest, res: HttpResponse): bool {
  let connName = String.fromCString("Connection" as usize);
  let closeVal = String.fromCString("close" as usize);
  let keepVal = String.fromCString("keep-alive" as usize);

  let resConn = res.getHeader(connName);
  if (resConn != null && asciiEqualIgnoreCase(resConn, closeVal)) {
    return false;
  }

  let reqConn = req.getHeader(connName);
  if (reqConn != null) {
    if (asciiEqualIgnoreCase(reqConn, closeVal)) return false;
    if (asciiEqualIgnoreCase(reqConn, keepVal)) return true;
  }

  return asciiEqualIgnoreCase(req.version, String.fromCString("HTTP/1.1" as usize));
}

class PoolConnJob {
  server: HttpServer;
  streamFd: i32;
  handler: (HttpRequest) => HttpResponse;
  errors: Atomic<i32>;

  constructor(
    server: HttpServer,
    streamFd: i32,
    handler: (HttpRequest) => HttpResponse,
    errors: Atomic<i32>
  ) {
    this.server = server;
    this.streamFd = streamFd;
    this.handler = handler;
    this.errors = errors;
  }
}

function poolConnTrampoline(ctx: usize): void {
  let job: PoolConnJob;
  unsafe {
    job = ctx as PoolConnJob;
  }
  let stream = new TcpStream(job.streamFd as Descriptor);
  try {
    job.server.handleAcceptedStream(stream, job.handler) catch (_e) {
      job.errors.fetchAdd(1);
    };
  } finally {
    unsafe {
      rcRelease(ctx);
    }
  }
}

export class HttpServer implements ThrowingCloseable {
  listener: TcpListener;
  private readTimeoutMs: i32;
  private shutdownFlag: Atomic<i32>;

  constructor(listener: TcpListener) {
    this.listener = listener;
    this.readTimeoutMs = 0;
    this.shutdownFlag = new Atomic<i32>(0);
  }

  requestShutdown(): void {
    this.shutdownFlag.store(1);
  }

  isShutdownRequested(): bool {
    return this.shutdownFlag.load() != 0;
  }

  setReadTimeoutMs(timeoutMs: i32): void {
    this.readTimeoutMs = timeoutMs if timeoutMs > 0 else 0;
  }

  getReadTimeoutMs(): i32 {
    return this.readTimeoutMs;
  }

  private readWithDeadline(stream: TcpStream, chunk: u8*, chunkCap: usize): i32 throws Error {
    if (this.readTimeoutMs > 0) {
      let ready = pollFdReadiness(stream.fd(), POLL_READ, (this.readTimeoutMs as u64) * (1000000 as u64));
      if (ready == 0) {
        throw httpErr(ErrorKind.TimedOut, "http: request read timed out" as u8*);
      }
      if (ready < 0) {
        throw Error.fromNegativeErrno(ready);
      }
    }
    return stream.read(chunk, chunkCap);
  }

  dispose(): void {
    this.listener.dispose();
  }

  static bind(address: SocketAddress): HttpServer throws Error {
    let listener = TcpListener.bind(address);
    return new HttpServer(listener);
  }

  localPort(): i32 throws Error {
    return this.listener.localPort();
  }

  handleAcceptedStream(stream: TcpStream, handler: (HttpRequest) => HttpResponse): void throws Error {
    let reqRegion = regionEnter();
    let mark = scratchMark();
    try {
      let reqBuf = new ByteBuffer(4096);
      let chunkCap: usize = 4096;
      let chunk: u8* = 0 as u8*;
      unsafe {
        chunk = scratchAlloc(chunkCap) as u8*;
      }
      while (true) {
        let n = this.readWithDeadline(stream, chunk, chunkCap);
        if (n == 0) break;
        reqBuf.writeBytes(chunk, n as isize);
        if (isRequestComplete(reqBuf.toView())) break;
      }
      let req = parseHttpRequest(reqBuf.toView());
      let res = handler(req);
      let wire = formatHttpResponse(res);
      writeAll(stream, wire);
    } finally {
      scratchReset(mark);
      regionExit(reqRegion);
      stream.close() catch (_ce) {};
    }
  }

  serveOnce(handler: (HttpRequest) => HttpResponse): void throws Error {
    let stream: TcpStream = this.listener.accept();
    this.handleAcceptedStream(stream, handler);
  }

  servePool(workerCount: i32, maxRequests: i32, handler: (HttpRequest) => HttpResponse): i32 throws Error {
    if (maxRequests == 0 || this.isShutdownRequested()) return 0;
    let served: i32 = 0;

    if (workerCount <= 1) {
      while ((maxRequests < 0 || served < maxRequests) && !this.isShutdownRequested()) {
        let stream: TcpStream = this.listener.accept();
        this.handleAcceptedStream(stream, handler);
        served += 1;
      }
      return served;
    }

    let pool = new TaskPool(workerCount);
    let _started = pool.startWorkers();
    let errors = new Atomic<i32>(0);
    try {
      while ((maxRequests < 0 || served < maxRequests) && !this.isShutdownRequested()) {
        let fd = acceptConnection(this.listener.fd());
        if (fd < 0) {
          if (this.isShutdownRequested()) break;
          throw Error.fromNegativeErrno(fd);
        }
        let job = new PoolConnJob(this, fd, handler, errors);
        let jobPtr: usize = 0;
        unsafe {
          jobPtr = job as usize;
        }
        rcRetain(jobPtr);
        let ok = pool.submit(poolConnTrampoline, jobPtr);
        if (!ok) {
          unsafe {
            rcRelease(jobPtr);
          }
          let s = new TcpStream(fd as Descriptor);
          s.close() catch (_ce) {};
          break;
        }
        served += 1;
      }
    } finally {
      pool.joinWorkers();
    }
    return served;
  }

  serveLoop(maxRequests: i32, handler: (HttpRequest) => HttpResponse): i32 throws Error {
    let served: i32 = 0;
    while ((maxRequests < 0 || served < maxRequests) && !this.isShutdownRequested()) {
      let stream: TcpStream = this.listener.accept();
      try {
        let connBuf = new ByteBuffer(4096);
        while ((maxRequests < 0 || served < maxRequests) && !this.isShutdownRequested()) {
          let reqRegion = regionEnter();
          let mark = scratchMark();
          let keepAlive = false;
          let handled = false;
          try {
            let chunkCap: usize = 4096;
            let chunk: u8* = 0 as u8*;
            unsafe {
              chunk = scratchAlloc(chunkCap) as u8*;
            }
            let reqLen: isize = completeRequestLength(connBuf.toView());
            while (reqLen < 0) {
              let n = this.readWithDeadline(stream, chunk, chunkCap);
              if (n == 0) break;
              connBuf.writeBytes(chunk, n as isize);
              reqLen = completeRequestLength(connBuf.toView());
            }
            if (reqLen < 0) {
              if (connBuf.len == 0) {
                // Clean EOF between keep-alive requests.
                break;
              }
              throw httpErr(ErrorKind.UnexpectedEof, "http: incomplete request before EOF" as u8*);
            }
            let rawReq = connBuf.toView().slice(0, reqLen);
            let req = parseHttpRequest(rawReq);
            let res = handler(req);
            keepAlive = shouldKeepAlive(req, res);
            let wire = formatHttpResponse(res);
            writeAll(stream, wire);

            let remaining = connBuf.len - reqLen;
            if (remaining > 0) {
              moveBytes(
                connBuf.data as usize,
                (connBuf.data as usize) + (reqLen as usize),
                remaining as usize
              );
            }
            connBuf.len = remaining;
            served += 1;
            handled = true;
          } finally {
            scratchReset(mark);
            regionExit(reqRegion);
          }
          if (!handled || !keepAlive) break;
        }
      } finally {
        stream.close() catch (_ce) {};
      }
    }
    return served;
  }

  close(): void throws Error {
    this.listener.close();
  }
}
