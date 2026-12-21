// SPDX-License-Identifier: AGPL-3.0-or-later
// HTTP/1.1 client over TCP (`@modelscript/std/http/client`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { SocketAddress } from "@modelscript/std/net/address";
import { TcpStream } from "@modelscript/std/net/tcp";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { httpErr } from "./headers";
import { HttpRequest, buildHttpRequest, formatHttpRequest } from "./request";
import { HttpResponse, parseHttpResponse } from "./response";
import { TlsStream } from "./tls";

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
