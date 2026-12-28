// SPDX-License-Identifier: AGPL-3.0-or-later
// WHATWG Server-Sent Events (SSE) formatter and stream response builder (`@modelscript/std/http/sse`).
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { HttpHeader } from "./headers";
import { HttpResponse } from "./response";
import { statusReason } from "./status";

export struct SseEvent {
  id: String;
  event: String;
  data: String;
  retryMs: i32;
}

export function formatSseEvent(ev: SseEvent): String {
  let buf = new ByteBuffer(64 + ev.id.len + ev.event.len + ev.data.len);
  if (!ev.id.isEmpty()) {
    buf.writeString("id: " as u8*);
    buf.writeView(ev.id);
    buf.writeByte(10); // '\n'
  }
  if (!ev.event.isEmpty()) {
    buf.writeString("event: " as u8*);
    buf.writeView(ev.event);
    buf.writeByte(10); // '\n'
  }
  if (ev.retryMs >= 0) {
    buf.writeString("retry: " as u8*);
    buf.writeDecimalI32(ev.retryMs);
    buf.writeByte(10); // '\n'
  }

  let pos: isize = 0;
  let dataLen = ev.data.len;
  while (true) {
    let rest = ev.data.slice(pos, dataLen);
    let nl = rest.indexOf(10u8); // '\n'
    let lineEnd = nl if nl >= 0 else rest.len;
    if (lineEnd > 0) {
      let lastByte: u8 = 0u8;
      unsafe { lastByte = rest.data[lineEnd - 1]; }
      if (lastByte == 13u8) { // strip CR in CRLF
        lineEnd -= 1;
      }
    }
    buf.writeString("data: " as u8*);
    if (lineEnd > 0) {
      buf.writeView(rest.slice(0, lineEnd));
    }
    buf.writeByte(10); // '\n'
    if (nl < 0) break;
    pos = pos + nl + 1;
  }

  buf.writeByte(10); // terminating blank line
  return buf.toView();
}

export function formatSseComment(text: String): String {
  let buf = new ByteBuffer(8 + text.len);
  buf.writeString(": " as u8*);
  buf.writeView(text);
  buf.writeString("\n\n" as u8*);
  return buf.toView();
}

export class SseStreamBuilder {
  buf: ByteBuffer;

  constructor(initCap: isize = 256) {
    this.buf = new ByteBuffer(initCap);
  }

  push(ev: SseEvent): void {
    this.buf.writeView(formatSseEvent(ev));
  }

  comment(text: String): void {
    this.buf.writeView(formatSseComment(text));
  }

  toString(): String {
    return this.buf.toView();
  }

  buildResponse(): HttpResponse {
    let headers = new Vector<HttpHeader>(4);
    headers.push(HttpHeader {
      name: String.fromCString("Content-Type" as usize),
      value: String.fromCString("text/event-stream" as usize),
    });
    headers.push(HttpHeader {
      name: String.fromCString("Cache-Control" as usize),
      value: String.fromCString("no-cache" as usize),
    });
    headers.push(HttpHeader {
      name: String.fromCString("Connection" as usize),
      value: String.fromCString("keep-alive" as usize),
    });
    return HttpResponse {
      statusCode: 200,
      reason: statusReason(200),
      version: String.fromCString("HTTP/1.1" as usize),
      headers: headers,
      body: this.buf.toView(),
    };
  }
}
