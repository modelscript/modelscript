// SPDX-License-Identifier: AGPL-3.0-or-later
// Track 3 tests: HttpRouter, middleware, SSE formatting/builder, and multipart/form-data parsing.
import { ErrorKind } from "@modelscript/std/core/error";
import { arenaInit } from "@modelscript/std/mem/arena";
import { Vector } from "@modelscript/std/coll/vector";
import { String } from "@modelscript/std/text/string";
import {
  HttpHeader,
  HttpRequest,
  HttpResponse,
  HttpRouter,
  MultipartPart,
  RouteContext,
  SseEvent,
  SseStreamBuilder,
  extractMultipartBoundary,
  formatSseComment,
  formatSseEvent,
  parseMultipartFormData,
} from "@modelscript/std/http";

function sv(cstr: u8*): String {
  return String.fromCString(cstr as usize);
}

function makeReq(method: u8*, target: u8*, body: u8*): HttpRequest {
  return HttpRequest {
    method: sv(method),
    target: sv(target),
    version: sv("HTTP/1.1" as u8*),
    headers: new Vector<HttpHeader>(2),
    body: sv(body),
  };
}

export function test_router_params_and_wildcards(): i32 {
  arenaInit(16);
  let router = new HttpRouter();

  router.get(sv("/api/v1/orgs/:orgId/invoices/:id" as u8*), (ctx: RouteContext): HttpResponse => {
    let orgId = ctx.param(sv("orgId" as u8*));
    let id = ctx.param(sv("id" as u8*));
    if (orgId == null || id == null) {
      return ctx.text(500, sv("missing param" as u8*));
    }
    let body = sv("{\"org\":\"" as u8*)
      .add(orgId)
      .add(sv("\",\"id\":\"" as u8*))
      .add(id)
      .add(sv("\"}" as u8*));
    return ctx.json(200, body);
  });

  router.get(sv("/static/*" as u8*), (ctx: RouteContext): HttpResponse => {
    let rest = ctx.param(sv("*" as u8*));
    if (rest == null) return ctx.text(500, sv("missing wildcard" as u8*));
    return ctx.text(200, rest);
  });

  // Path params + query string ignored during route match
  let r1 = router.dispatch(makeReq("GET" as u8*, "/api/v1/orgs/acme/invoices/42?expand=true" as u8*, "" as u8*));
  if (r1.statusCode != 200) return 1;
  if (!r1.body.equals(sv("{\"org\":\"acme\",\"id\":\"42\"}" as u8*))) return 2;
  let ct1 = r1.getHeader(sv("Content-Type" as u8*));
  if (ct1 == null || !ct1.equals(sv("application/json" as u8*))) return 3;

  // Wildcard nested suffix
  let r2 = router.dispatch(makeReq("GET" as u8*, "/static/css/app.css" as u8*, "" as u8*));
  if (r2.statusCode != 200) return 4;
  if (!r2.body.equals(sv("css/app.css" as u8*))) return 5;
  let ct2 = r2.getHeader(sv("Content-Type" as u8*));
  if (ct2 == null || !ct2.equals(sv("text/plain; charset=utf-8" as u8*))) return 6;

  // Wildcard empty suffix
  let r3 = router.dispatch(makeReq("GET" as u8*, "/static/" as u8*, "" as u8*));
  if (r3.statusCode != 200 || !r3.body.isEmpty()) return 7;

  // Non-matching prefix sibling must 404
  let r4 = router.dispatch(makeReq("GET" as u8*, "/static2/app.css" as u8*, "" as u8*));
  if (r4.statusCode != 404) return 8;

  return 0;
}

export function test_router_404_and_405_allow(): i32 {
  arenaInit(16);
  let router = new HttpRouter();

  router.get(sv("/items/:id" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(200, sv("get" as u8*));
  });
  router.put(sv("/items/:id" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(200, sv("put" as u8*));
  });
  router.del(sv("/items/:id" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(200, sv("delete" as u8*));
  });
  router.patch(sv("/items/:id" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(200, sv("patch" as u8*));
  });
  router.post(sv("/items" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(201, sv("created" as u8*));
  });

  // Unknown path -> 404
  let r404 = router.dispatch(makeReq("GET" as u8*, "/does/not/exist" as u8*, "" as u8*));
  if (r404.statusCode != 404) return 1;
  if (!r404.reason.equals(sv("Not Found" as u8*))) return 2;

  // Matching path, wrong method -> 405 with Allow header
  let r405 = router.dispatch(makeReq("POST" as u8*, "/items/99" as u8*, "" as u8*));
  if (r405.statusCode != 405) return 3;
  if (!r405.reason.equals(sv("Method Not Allowed" as u8*))) return 4;
  let allow = r405.getHeader(sv("Allow" as u8*));
  if (allow == null || !allow.equals(sv("GET, PUT, DELETE, PATCH" as u8*))) return 5;

  // Matching collection POST works
  let rPost = router.dispatch(makeReq("POST" as u8*, "/items" as u8*, "{}" as u8*));
  if (rPost.statusCode != 201 || !rPost.body.equals(sv("created" as u8*))) return 6;

  // Wrong method on collection -> 405 Allow: POST
  let r405c = router.dispatch(makeReq("GET" as u8*, "/items" as u8*, "" as u8*));
  if (r405c.statusCode != 405) return 7;
  let allowC = r405c.getHeader(sv("Allow" as u8*));
  if (allowC == null || !allowC.equals(sv("POST" as u8*))) return 8;

  return 0;
}

export function test_router_middleware_ordering(): i32 {
  arenaInit(16);
  let router = new HttpRouter();

  router.use((ctx: RouteContext, next: (RouteContext) => HttpResponse): HttpResponse => {
    let res = next(ctx);
    res.headers.push(HttpHeader { name: sv("X-MW" as u8*), value: sv("1" as u8*) });
    res.body = sv("[1:" as u8*).add(res.body).add(sv(":1]" as u8*));
    return res;
  });

  router.use((ctx: RouteContext, next: (RouteContext) => HttpResponse): HttpResponse => {
    if (ctx.req.target.equals(sv("/blocked" as u8*))) {
      return ctx.text(403, sv("forbidden" as u8*));
    }
    let res = next(ctx);
    res.body = sv("[2:" as u8*).add(res.body).add(sv(":2]" as u8*));
    return res;
  });

  router.get(sv("/ping" as u8*), (ctx: RouteContext): HttpResponse => {
    return ctx.text(200, sv("pong" as u8*));
  });

  let r = router.dispatch(makeReq("GET" as u8*, "/ping" as u8*, "" as u8*));
  if (r.statusCode != 200) return 1;
  if (!r.body.equals(sv("[1:[2:pong:2]:1]" as u8*))) return 2;
  let mwHdr = r.getHeader(sv("X-MW" as u8*));
  if (mwHdr == null || !mwHdr.equals(sv("1" as u8*))) return 3;

  // Short-circuit in mw2 still unwinds through mw1
  let rBlk = router.dispatch(makeReq("GET" as u8*, "/blocked" as u8*, "" as u8*));
  if (rBlk.statusCode != 403) return 4;
  if (!rBlk.body.equals(sv("[1:forbidden:1]" as u8*))) return 5;

  return 0;
}

export function test_sse_formatting_and_stream_builder(): i32 {
  arenaInit(16);

  // Full event with multi-line data (LF and CRLF)
  let ev1 = SseEvent {
    id: sv("evt-1" as u8*),
    event: sv("update" as u8*),
    data: sv("line1\nline2\r\nline3" as u8*),
    retryMs: 3000,
  };
  let s1 = formatSseEvent(ev1);
  let exp1 = sv("id: evt-1\nevent: update\nretry: 3000\ndata: line1\ndata: line2\ndata: line3\n\n" as u8*);
  if (!s1.equals(exp1)) return 1;

  // Minimal event omitting empty id/event and negative retryMs
  let ev2 = SseEvent {
    id: sv("" as u8*),
    event: sv("" as u8*),
    data: sv("ping" as u8*),
    retryMs: -1,
  };
  let s2 = formatSseEvent(ev2);
  if (!s2.equals(sv("data: ping\n\n" as u8*))) return 2;

  // Comment
  let cmt = formatSseComment(sv("keepalive" as u8*));
  if (!cmt.equals(sv(": keepalive\n\n" as u8*))) return 3;

  // SseStreamBuilder response headers and concatenated body
  let b = new SseStreamBuilder(128);
  b.comment(sv("hello" as u8*));
  b.push(ev1);
  b.push(ev2);
  let res = b.buildResponse();
  if (res.statusCode != 200) return 4;
  let ct = res.getHeader(sv("Content-Type" as u8*));
  if (ct == null || !ct.equals(sv("text/event-stream" as u8*))) return 5;
  let cc = res.getHeader(sv("Cache-Control" as u8*));
  if (cc == null || !cc.equals(sv("no-cache" as u8*))) return 6;
  let conn = res.getHeader(sv("Connection" as u8*));
  if (conn == null || !conn.equals(sv("keep-alive" as u8*))) return 7;
  let expBody = sv(": hello\n\n" as u8*).add(exp1).add(sv("data: ping\n\n" as u8*));
  if (!res.body.equals(expBody)) return 8;

  return 0;
}

export function test_multipart_boundary_and_form_data(): i32 {
  arenaInit(16);

  // Boundary extraction: unquoted, quoted, case-insensitive, semicolon in quotes
  let b1 = extractMultipartBoundary(sv("multipart/form-data; boundary=----FormBoundary123" as u8*));
  if (b1 == null || !b1.equals(sv("----FormBoundary123" as u8*))) return 1;

  let b2 = extractMultipartBoundary(sv("MULTIPART/FORM-DATA; BOUNDARY=\"abc;def\"" as u8*));
  if (b2 == null || !b2.equals(sv("abc;def" as u8*))) return 2;

  let b3 = extractMultipartBoundary(sv("application/json" as u8*));
  if (b3 != null) return 3;

  let b4 = extractMultipartBoundary(sv("multipart/form-data; charset=utf-8" as u8*));
  if (b4 != null) return 4;

  // Parse form field + file attachment + empty field + epilogue
  let ct = sv("multipart/form-data; boundary=\"B123\"" as u8*);
  let raw = sv(
    "--B123\r\n" as u8*
  ).add(sv("Content-Disposition: form-data; name=\"title\"\r\n\r\nhello world\r\n" as u8*))
   .add(sv("--B123\r\n" as u8*))
   .add(sv("Content-Disposition: form-data; name=\"file\"; filename=\"note.txt\"\r\n" as u8*))
   .add(sv("Content-Type: text/plain\r\n\r\nline A\r\nline B\r\n" as u8*))
   .add(sv("--B123\r\n" as u8*))
   .add(sv("Content-Disposition: form-data; name=\"empty\"\r\n\r\n\r\n" as u8*))
   .add(sv("--B123--\r\nignored epilogue data" as u8*));

  let parts: Vector<MultipartPart> = parseMultipartFormData(ct, raw) catch (_e) { return 5; };
  if (parts.len != 3) return 6;

  let p0 = parts.get(0);
  if (!p0.name.equals(sv("title" as u8*))) return 7;
  if (!p0.filename.isEmpty()) return 8;
  if (!p0.contentType.isEmpty()) return 9;
  if (!p0.body.equals(sv("hello world" as u8*))) return 10;

  let p1 = parts.get(1);
  if (!p1.name.equals(sv("file" as u8*))) return 11;
  if (!p1.filename.equals(sv("note.txt" as u8*))) return 12;
  if (!p1.contentType.equals(sv("text/plain" as u8*))) return 13;
  if (!p1.body.equals(sv("line A\r\nline B" as u8*))) return 14;

  let p2 = parts.get(2);
  if (!p2.name.equals(sv("empty" as u8*))) return 15;
  if (!p2.body.isEmpty()) return 16;

  // Missing boundary error
  let errKind = 0;
  parseMultipartFormData(sv("text/plain" as u8*), raw) catch (e) { errKind = e.kind; };
  if (errKind != (ErrorKind.InvalidInput as i32)) return 17;

  return 0;
}
