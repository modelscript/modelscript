// SPDX-License-Identifier: AGPL-3.0-or-later
// RFC 2046 / RFC 7578 multipart/form-data parser (`@modelscript/std/http/multipart`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { asciiEqualIgnoreCase, httpErr } from "./headers";

export struct MultipartPart {
  name: String;
  filename: String;
  contentType: String;
  body: String;
}

function byteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function unquoteParamValue(raw: String): String {
  let trimmed = raw.trim();
  if (trimmed.len >= 2 && byteAt(trimmed, 0) == 34u8 && byteAt(trimmed, trimmed.len - 1) == 34u8) {
    let inner = trimmed.slice(1, trimmed.len - 1);
    if (inner.indexOf(92u8) < 0) return inner; // fast path: no backslash escapes
    let buf = new ByteBuffer(inner.len);
    let i: isize = 0;
    while (i < inner.len) {
      let b = byteAt(inner, i);
      if (b == 92u8 && i + 1 < inner.len) {
        buf.writeByte(byteAt(inner, i + 1) as i32);
        i += 2;
      } else {
        buf.writeByte(b as i32);
        i += 1;
      }
    }
    return buf.toView();
  }
  return trimmed;
}

// Extracts parameter `paramName` (case-insensitive) from a semicolon-delimited header value.
function extractHeaderParam(headerValue: String, paramName: String): String? {
  let n = headerValue.len;
  let pos: isize = 0;

  while (pos < n) {
    let semi: isize = n;
    let inQuotes = false;
    let escaped = false;
    for (let i: isize = pos; i < n; i += 1) {
      let b = byteAt(headerValue, i);
      if (escaped) {
        escaped = false;
      } else if (inQuotes && b == 92u8) { // '\\'
        escaped = true;
      } else if (b == 34u8) { // '"'
        inQuotes = !inQuotes;
      } else if (!inQuotes && b == 59u8) { // ';'
        semi = i;
        break;
      }
    }

    let part = headerValue.slice(pos, semi).trim();
    let eq = part.indexOf(61u8); // '='
    if (eq > 0) {
      let key = part.slice(0, eq).trim();
      if (asciiEqualIgnoreCase(key, paramName)) {
        let val = unquoteParamValue(part.slice(eq + 1, part.len));
        return val;
      }
    }
    pos = semi + 1;
  }

  return null;
}

export function extractMultipartBoundary(contentType: String): String? {
  let trimmed = contentType.trim();
  let semi = trimmed.indexOf(59u8); // ';'
  if (semi < 0) return null;
  let mediaType = trimmed.slice(0, semi).trim().toLowerCase();
  let mpPrefix = String.fromCString("multipart/" as usize);
  if (!mediaType.startsWith(mpPrefix)) return null;

  let params = trimmed.slice(semi + 1, trimmed.len);
  let boundary = extractHeaderParam(params, String.fromCString("boundary" as usize));
  if (boundary == null || boundary.isEmpty()) return null;
  return boundary;
}

function findNextBoundary(body: String, start: isize, delim: String): isize {
  let searchPos = start;
  while (searchPos <= body.len - delim.len) {
    let rel = body.slice(searchPos, body.len).find(delim);
    if (rel < 0) return -1;
    let idx = searchPos + rel;
    if (idx == start) return idx;
    if (idx >= start + 2 && byteAt(body, idx - 2) == 13u8 && byteAt(body, idx - 1) == 10u8) {
      return idx;
    }
    if (idx >= start + 1 && byteAt(body, idx - 1) == 10u8) {
      return idx;
    }
    searchPos = idx + 1;
  }
  return -1;
}

export function parseMultipartFormData(contentType: String, body: String): Vector<MultipartPart> throws Error {
  let boundary = extractMultipartBoundary(contentType);
  if (boundary == null) {
    throw httpErr(ErrorKind.InvalidInput, "http: missing multipart boundary" as u8*);
  }

  let dashDash = String.fromCString("--" as usize);
  let delim = dashDash.add(boundary);
  let parts = new Vector<MultipartPart>(4);

  let pos = body.find(delim);
  if (pos < 0) {
    throw httpErr(ErrorKind.InvalidInput, "http: multipart opening boundary not found" as u8*);
  }

  let cdHeaderName = String.fromCString("Content-Disposition" as usize);
  let ctHeaderName = String.fromCString("Content-Type" as usize);
  let nameParam = String.fromCString("name" as usize);
  let filenameParam = String.fromCString("filename" as usize);
  let crlf = String.fromCString("\r\n" as usize);
  let crlfCrlf = String.fromCString("\r\n\r\n" as usize);
  let lfLf = String.fromCString("\n\n" as usize);

  while (true) {
    pos = pos + delim.len;
    if (pos + 2 <= body.len && byteAt(body, pos) == 45u8 && byteAt(body, pos + 1) == 45u8) {
      // Closing boundary `--<boundary>--`; ignore epilogue.
      break;
    }

    // Skip optional transport padding (SP / HTAB) before line break.
    while (pos < body.len && (byteAt(body, pos) == 32u8 || byteAt(body, pos) == 9u8)) {
      pos += 1;
    }
    if (pos + 2 <= body.len && byteAt(body, pos) == 13u8 && byteAt(body, pos + 1) == 10u8) {
      pos += 2;
    } else if (pos < body.len && byteAt(body, pos) == 10u8) {
      pos += 1;
    } else {
      throw httpErr(ErrorKind.InvalidInput, "http: malformed multipart boundary line" as u8*);
    }

    // Find end of part headers.
    let restFromHeaders = body.slice(pos, body.len);
    let hdrSepLen: isize = 4;
    let hdrEndRel = restFromHeaders.find(crlfCrlf);
    let useLf = false;
    let lfEndRel = restFromHeaders.find(lfLf);
    if (hdrEndRel < 0 || (lfEndRel >= 0 && lfEndRel < hdrEndRel)) {
      hdrEndRel = lfEndRel;
      hdrSepLen = 2;
      useLf = true;
    }
    if (hdrEndRel < 0) {
      throw httpErr(ErrorKind.InvalidInput, "http: unterminated multipart part headers" as u8*);
    }

    let hdrSection = restFromHeaders.slice(0, hdrEndRel);
    let partName = String.new(0, 0);
    let partFilename = String.new(0, 0);
    let partContentType = String.new(0, 0);

    let hPos: isize = 0;
    while (hPos < hdrSection.len) {
      let hRest = hdrSection.slice(hPos, hdrSection.len);
      let lineRel = hRest.find(crlf) if !useLf else hRest.indexOf(10u8);
      let step: isize = 2 if !useLf else 1;
      let line = hRest.slice(0, lineRel) if lineRel >= 0 else hRest;
      let colon = line.indexOf(58u8); // ':'
      if (colon > 0) {
        let hName = line.slice(0, colon).trim();
        let hVal = line.slice(colon + 1, line.len).trim();
        if (asciiEqualIgnoreCase(hName, cdHeaderName)) {
          let nVal = extractHeaderParam(hVal, nameParam);
          if (nVal != null) partName = nVal;
          let fVal = extractHeaderParam(hVal, filenameParam);
          if (fVal != null) partFilename = fVal;
        } else if (asciiEqualIgnoreCase(hName, ctHeaderName)) {
          partContentType = hVal;
        }
      }
      if (lineRel < 0) break;
      hPos = hPos + lineRel + step;
    }

    let bodyStart = pos + hdrEndRel + hdrSepLen;
    let nextDelim = findNextBoundary(body, bodyStart, delim);
    if (nextDelim < 0) {
      throw httpErr(ErrorKind.InvalidInput, "http: missing closing multipart boundary" as u8*);
    }

    let bodyEnd = nextDelim;
    if (bodyEnd >= bodyStart + 2 && byteAt(body, bodyEnd - 2) == 13u8 && byteAt(body, bodyEnd - 1) == 10u8) {
      bodyEnd -= 2;
    } else if (bodyEnd >= bodyStart + 1 && byteAt(body, bodyEnd - 1) == 10u8) {
      bodyEnd -= 1;
    }

    parts.push(MultipartPart {
      name: partName,
      filename: partFilename,
      contentType: partContentType,
      body: body.slice(bodyStart, bodyEnd),
    });

    pos = nextDelim;
  }

  return parts;
}
