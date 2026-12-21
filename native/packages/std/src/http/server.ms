// SPDX-License-Identifier: AGPL-3.0-or-later
// Single-request HTTP/1.1 server wrapper over `TcpListener` (`@modelscript/std/http/server`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpListener, TcpStream } from "@modelscript/std/net/tcp";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI64 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";
import { asciiEqualIgnoreCase, httpErr } from "./headers";
import { HttpRequest, parseHttpRequest } from "./request";
import { HttpResponse, formatHttpResponse } from "./response";

function isRequestComplete(buf: String): bool {
  let sep = String.fromCString("\r\n\r\n" as usize);
  let headerEnd = buf.find(sep);
  if (headerEnd < 0) return false;

  let crlf = String.fromCString("\r\n" as usize);
  let clName = String.fromCString("Content-Length" as usize);
  let teName = String.fromCString("Transfer-Encoding" as usize);
  let lineEnd = buf.slice(0, headerEnd).find(crlf);
  if (lineEnd < 0) return true;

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

  let bodyStart = headerEnd + 4;
  let bodyLen = buf.len - bodyStart;
  if (isChunked) {
    let chunkEnd = String.fromCString("0\r\n\r\n" as usize);
    return buf.slice(bodyStart, buf.len).find(chunkEnd) >= 0;
  }
  if (contentLength >= (0 as i64)) {
    return (bodyLen as i64) >= contentLength;
  }
  return true;
}

@resource
export class HttpServer {
  listener: TcpListener;

  constructor(listener: TcpListener) {
    this.listener = listener;
  }

  @closes("default")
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

  @alloc(ManualScratch)
  serveOnce(handler: (HttpRequest) => HttpResponse): void throws Error {
    let stream: TcpStream = this.listener.accept();
    let reqBuf = new ByteBuffer(4096);
    let mark = scratchMark();
    let chunkCap: usize = 4096;
    let chunk: u8* = 0 as u8*;
    unsafe {
      chunk = scratchAlloc(chunkCap) as u8*;
    }
    try {
      while (true) {
        let n = stream.read(chunk, chunkCap);
        if (n == 0) break;
        reqBuf.writeBytes(chunk, n as isize);
        if (isRequestComplete(reqBuf.toView())) break;
      }
      let req = parseHttpRequest(reqBuf.toView());
      let res = handler(req);
      let wire = formatHttpResponse(res);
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
    } finally {
      scratchReset(mark);
      stream.close() catch (_ce) {};
    }
  }

  @closes
  close(): void throws Error {
    this.listener.close();
  }
}
