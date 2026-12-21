// SPDX-License-Identifier: AGPL-3.0-or-later
// HTTP/2 binary framing (RFC 9113) and HPACK header compression (RFC 7541, static + dynamic tables + Huffman)
// (`@modelscript/std/http/h2`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Vector } from "@modelscript/std/coll/vector";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { HttpHeader, httpErr } from "./headers";

export const H2_CONNECTION_PREFACE: u8* = "PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n" as u8*;
export const H2_CONNECTION_PREFACE_LEN: isize = 24;
export const H2_FRAME_HEADER_SIZE: isize = 9;
export const H2_DEFAULT_MAX_FRAME_SIZE: isize = 16384;
export const H2_MAX_FRAME_SIZE: isize = 16777215;

export enum H2FrameType {
  Data = 0,
  Headers = 1,
  Priority = 2,
  RstStream = 3,
  Settings = 4,
  PushPromise = 5,
  Ping = 6,
  GoAway = 7,
  WindowUpdate = 8,
  Continuation = 9,
}

export enum H2Flags {
  EndStream = 1,
  Ack = 1,
  EndHeaders = 4,
  Padded = 8,
  Priority = 32,
}

export struct H2Frame {
  frameType: i32;
  flags: i32;
  streamId: u32;
  payload: ByteBuffer;
  bytesConsumed: isize;
}

function writeU24BE(buf: ByteBuffer, v: isize): void {
  let n = v as i32;
  buf.writeByte((n >> 16) & 0xff);
  buf.writeByte((n >> 8) & 0xff);
  buf.writeByte(n & 0xff);
}

function writeU32BE(buf: ByteBuffer, v: u32): void {
  buf.writeByte(((v >> (24 as u32)) & (0xff as u32)) as i32);
  buf.writeByte(((v >> (16 as u32)) & (0xff as u32)) as i32);
  buf.writeByte(((v >> (8 as u32)) & (0xff as u32)) as i32);
  buf.writeByte((v & (0xff as u32)) as i32);
}

function byteAt(data: u8*, offset: isize): u8 {
  unsafe {
    return data[offset];
  }
}

function ptrAdd(data: u8*, off: isize): u8* {
  unsafe {
    return ((data as usize) + (off as usize)) as u8*;
  }
}

function readU24BE(data: u8*, offset: isize): isize {
  unsafe {
    return (((data[offset] as i32) << 16)
      | ((data[offset + 1] as i32) << 8)
      | (data[offset + 2] as i32)) as isize;
  }
}

function readU32BE(data: u8*, offset: isize): u32 {
  unsafe {
    return ((data[offset] as u32) << (24 as u32))
      | ((data[offset + 1] as u32) << (16 as u32))
      | ((data[offset + 2] as u32) << (8 as u32))
      | (data[offset + 3] as u32);
  }
}

// Encodes an HTTP/2 frame with 9-byte RFC 9113 §4.1 header.
export function h2EncodeFrame(
  frameType: i32,
  flags: i32,
  streamId: u32,
  payload: u8*,
  payloadLen: isize
): ByteBuffer throws Error {
  if (frameType < 0 || frameType > 255) {
    throw httpErr(ErrorKind.InvalidInput, "h2: frame type out of range" as u8*);
  }
  if (flags < 0 || flags > 255) {
    throw httpErr(ErrorKind.InvalidInput, "h2: frame flags out of range" as u8*);
  }
  if ((streamId & (0x80000000 as u32)) != (0 as u32)) {
    throw httpErr(ErrorKind.InvalidInput, "h2: reserved bit set in stream identifier" as u8*);
  }
  if (payloadLen < 0 || payloadLen > H2_MAX_FRAME_SIZE) {
    throw httpErr(ErrorKind.InvalidInput, "h2: frame payload length out of range" as u8*);
  }
  let out = new ByteBuffer(H2_FRAME_HEADER_SIZE + payloadLen);
  writeU24BE(out, payloadLen);
  out.writeByte(frameType & 0xff);
  out.writeByte(flags & 0xff);
  writeU32BE(out, streamId);
  if (payloadLen > 0 && (payload as usize) != 0) {
    out.writeBytes(payload, payloadLen);
  }
  return out;
}

// Decodes a single HTTP/2 frame from `data[0..len]`, validating header and payload bounds.
export function h2DecodeFrame(data: u8*, len: isize): H2Frame throws Error {
  if ((data as usize) == 0 || len < H2_FRAME_HEADER_SIZE) {
    throw httpErr(ErrorKind.UnexpectedEof, "h2: truncated frame header" as u8*);
  }
  let payloadLen = readU24BE(data, 0);
  let frameType = byteAt(data, 3) as i32;
  let flags = byteAt(data, 4) as i32;
  // RFC 9113 §4.1: the reserved R bit MUST be ignored on receipt.
  let streamId = readU32BE(data, 5) & (0x7fffffff as u32);
  let totalLen = H2_FRAME_HEADER_SIZE + payloadLen;
  if (len < totalLen) {
    throw httpErr(ErrorKind.UnexpectedEof, "h2: truncated frame payload" as u8*);
  }
  let payload = new ByteBuffer(payloadLen);
  if (payloadLen > 0) {
    payload.writeBytes(ptrAdd(data, H2_FRAME_HEADER_SIZE), payloadLen);
  }
  return H2Frame {
    frameType: frameType,
    flags: flags,
    streamId: streamId,
    payload: payload,
    bytesConsumed: totalLen,
  };
}

// ---------------------------------------------------------------------------
// RFC 7541 Appendix A: HPACK Static Table (indices 1..61)
// ---------------------------------------------------------------------------

const HPACK_STATIC_TABLE_LEN: i32 = 61;

function hpackStaticName(index: i32): String {
  switch (index) {
    case 1: return String.fromCString(":authority" as usize);
    case 2: return String.fromCString(":method" as usize);
    case 3: return String.fromCString(":method" as usize);
    case 4: return String.fromCString(":path" as usize);
    case 5: return String.fromCString(":path" as usize);
    case 6: return String.fromCString(":scheme" as usize);
    case 7: return String.fromCString(":scheme" as usize);
    case 8: return String.fromCString(":status" as usize);
    case 9: return String.fromCString(":status" as usize);
    case 10: return String.fromCString(":status" as usize);
    case 11: return String.fromCString(":status" as usize);
    case 12: return String.fromCString(":status" as usize);
    case 13: return String.fromCString(":status" as usize);
    case 14: return String.fromCString(":status" as usize);
    case 15: return String.fromCString("accept-charset" as usize);
    case 16: return String.fromCString("accept-encoding" as usize);
    case 17: return String.fromCString("accept-language" as usize);
    case 18: return String.fromCString("accept-ranges" as usize);
    case 19: return String.fromCString("accept" as usize);
    case 20: return String.fromCString("access-control-allow-origin" as usize);
    case 21: return String.fromCString("age" as usize);
    case 22: return String.fromCString("allow" as usize);
    case 23: return String.fromCString("authorization" as usize);
    case 24: return String.fromCString("cache-control" as usize);
    case 25: return String.fromCString("content-disposition" as usize);
    case 26: return String.fromCString("content-encoding" as usize);
    case 27: return String.fromCString("content-language" as usize);
    case 28: return String.fromCString("content-length" as usize);
    case 29: return String.fromCString("content-location" as usize);
    case 30: return String.fromCString("content-range" as usize);
    case 31: return String.fromCString("content-type" as usize);
    case 32: return String.fromCString("cookie" as usize);
    case 33: return String.fromCString("date" as usize);
    case 34: return String.fromCString("etag" as usize);
    case 35: return String.fromCString("expect" as usize);
    case 36: return String.fromCString("expires" as usize);
    case 37: return String.fromCString("from" as usize);
    case 38: return String.fromCString("host" as usize);
    case 39: return String.fromCString("if-match" as usize);
    case 40: return String.fromCString("if-modified-since" as usize);
    case 41: return String.fromCString("if-none-match" as usize);
    case 42: return String.fromCString("if-range" as usize);
    case 43: return String.fromCString("if-unmodified-since" as usize);
    case 44: return String.fromCString("last-modified" as usize);
    case 45: return String.fromCString("link" as usize);
    case 46: return String.fromCString("location" as usize);
    case 47: return String.fromCString("max-forwards" as usize);
    case 48: return String.fromCString("proxy-authenticate" as usize);
    case 49: return String.fromCString("proxy-authorization" as usize);
    case 50: return String.fromCString("range" as usize);
    case 51: return String.fromCString("referer" as usize);
    case 52: return String.fromCString("refresh" as usize);
    case 53: return String.fromCString("retry-after" as usize);
    case 54: return String.fromCString("server" as usize);
    case 55: return String.fromCString("set-cookie" as usize);
    case 56: return String.fromCString("strict-transport-security" as usize);
    case 57: return String.fromCString("transfer-encoding" as usize);
    case 58: return String.fromCString("user-agent" as usize);
    case 59: return String.fromCString("vary" as usize);
    case 60: return String.fromCString("via" as usize);
    case 61: return String.fromCString("www-authenticate" as usize);
    default: return String.new(0, 0);
  }
}

function hpackStaticValue(index: i32): String {
  switch (index) {
    case 2: return String.fromCString("GET" as usize);
    case 3: return String.fromCString("POST" as usize);
    case 4: return String.fromCString("/" as usize);
    case 5: return String.fromCString("/index.html" as usize);
    case 6: return String.fromCString("http" as usize);
    case 7: return String.fromCString("https" as usize);
    case 8: return String.fromCString("200" as usize);
    case 9: return String.fromCString("204" as usize);
    case 10: return String.fromCString("206" as usize);
    case 11: return String.fromCString("304" as usize);
    case 12: return String.fromCString("400" as usize);
    case 13: return String.fromCString("404" as usize);
    case 14: return String.fromCString("500" as usize);
    case 16: return String.fromCString("gzip, deflate" as usize);
    default: return String.new(0, 0);
  }
}

function findStaticExact(name: String, value: String): i32 {
  for (let i: i32 = 1; i <= HPACK_STATIC_TABLE_LEN; i += 1) {
    if (hpackStaticName(i).equals(name) && hpackStaticValue(i).equals(value)) {
      return i;
    }
  }
  return 0;
}

function findStaticName(name: String): i32 {
  for (let i: i32 = 1; i <= HPACK_STATIC_TABLE_LEN; i += 1) {
    if (hpackStaticName(i).equals(name)) {
      return i;
    }
  }
  return 0;
}

// ---------------------------------------------------------------------------
// RFC 7541 Appendix B: Canonical Huffman Code (symbols 0..255 + EOS 256)
// ---------------------------------------------------------------------------

function hpackHuffCode(sym: i32): u32 {
  switch (sym) {
    case 0: return 0x1ff8 as u32;
    case 1: return 0x7fffd8 as u32;
    case 2: return 0xfffffe2 as u32;
    case 3: return 0xfffffe3 as u32;
    case 4: return 0xfffffe4 as u32;
    case 5: return 0xfffffe5 as u32;
    case 6: return 0xfffffe6 as u32;
    case 7: return 0xfffffe7 as u32;
    case 8: return 0xfffffe8 as u32;
    case 9: return 0xffffea as u32;
    case 10: return 0x3ffffffc as u32;
    case 11: return 0xfffffe9 as u32;
    case 12: return 0xfffffea as u32;
    case 13: return 0x3ffffffd as u32;
    case 14: return 0xfffffeb as u32;
    case 15: return 0xfffffec as u32;
    case 16: return 0xfffffed as u32;
    case 17: return 0xfffffee as u32;
    case 18: return 0xfffffef as u32;
    case 19: return 0xffffff0 as u32;
    case 20: return 0xffffff1 as u32;
    case 21: return 0xffffff2 as u32;
    case 22: return 0x3ffffffe as u32;
    case 23: return 0xffffff3 as u32;
    case 24: return 0xffffff4 as u32;
    case 25: return 0xffffff5 as u32;
    case 26: return 0xffffff6 as u32;
    case 27: return 0xffffff7 as u32;
    case 28: return 0xffffff8 as u32;
    case 29: return 0xffffff9 as u32;
    case 30: return 0xffffffa as u32;
    case 31: return 0xffffffb as u32;
    case 32: return 0x14 as u32;
    case 33: return 0x3f8 as u32;
    case 34: return 0x3f9 as u32;
    case 35: return 0xffa as u32;
    case 36: return 0x1ff9 as u32;
    case 37: return 0x15 as u32;
    case 38: return 0xf8 as u32;
    case 39: return 0x7fa as u32;
    case 40: return 0x3fa as u32;
    case 41: return 0x3fb as u32;
    case 42: return 0xf9 as u32;
    case 43: return 0x7fb as u32;
    case 44: return 0xfa as u32;
    case 45: return 0x16 as u32;
    case 46: return 0x17 as u32;
    case 47: return 0x18 as u32;
    case 48: return 0x0 as u32;
    case 49: return 0x1 as u32;
    case 50: return 0x2 as u32;
    case 51: return 0x19 as u32;
    case 52: return 0x1a as u32;
    case 53: return 0x1b as u32;
    case 54: return 0x1c as u32;
    case 55: return 0x1d as u32;
    case 56: return 0x1e as u32;
    case 57: return 0x1f as u32;
    case 58: return 0x5c as u32;
    case 59: return 0xfb as u32;
    case 60: return 0x7ffc as u32;
    case 61: return 0x20 as u32;
    case 62: return 0xffb as u32;
    case 63: return 0x3fc as u32;
    case 64: return 0x1ffa as u32;
    case 65: return 0x21 as u32;
    case 66: return 0x5d as u32;
    case 67: return 0x5e as u32;
    case 68: return 0x5f as u32;
    case 69: return 0x60 as u32;
    case 70: return 0x61 as u32;
    case 71: return 0x62 as u32;
    case 72: return 0x63 as u32;
    case 73: return 0x64 as u32;
    case 74: return 0x65 as u32;
    case 75: return 0x66 as u32;
    case 76: return 0x67 as u32;
    case 77: return 0x68 as u32;
    case 78: return 0x69 as u32;
    case 79: return 0x6a as u32;
    case 80: return 0x6b as u32;
    case 81: return 0x6c as u32;
    case 82: return 0x6d as u32;
    case 83: return 0x6e as u32;
    case 84: return 0x6f as u32;
    case 85: return 0x70 as u32;
    case 86: return 0x71 as u32;
    case 87: return 0x72 as u32;
    case 88: return 0xfc as u32;
    case 89: return 0x73 as u32;
    case 90: return 0xfd as u32;
    case 91: return 0x1ffb as u32;
    case 92: return 0x7fff0 as u32;
    case 93: return 0x1ffc as u32;
    case 94: return 0x3ffc as u32;
    case 95: return 0x22 as u32;
    case 96: return 0x7ffd as u32;
    case 97: return 0x3 as u32;
    case 98: return 0x23 as u32;
    case 99: return 0x4 as u32;
    case 100: return 0x24 as u32;
    case 101: return 0x5 as u32;
    case 102: return 0x25 as u32;
    case 103: return 0x26 as u32;
    case 104: return 0x27 as u32;
    case 105: return 0x6 as u32;
    case 106: return 0x74 as u32;
    case 107: return 0x75 as u32;
    case 108: return 0x28 as u32;
    case 109: return 0x29 as u32;
    case 110: return 0x2a as u32;
    case 111: return 0x7 as u32;
    case 112: return 0x2b as u32;
    case 113: return 0x76 as u32;
    case 114: return 0x2c as u32;
    case 115: return 0x8 as u32;
    case 116: return 0x9 as u32;
    case 117: return 0x2d as u32;
    case 118: return 0x77 as u32;
    case 119: return 0x78 as u32;
    case 120: return 0x79 as u32;
    case 121: return 0x7a as u32;
    case 122: return 0x7b as u32;
    case 123: return 0x7ffe as u32;
    case 124: return 0x7fc as u32;
    case 125: return 0x3ffd as u32;
    case 126: return 0x1ffd as u32;
    case 127: return 0xffffffc as u32;
    case 128: return 0xfffe6 as u32;
    case 129: return 0x3fffd2 as u32;
    case 130: return 0xfffe7 as u32;
    case 131: return 0xfffe8 as u32;
    case 132: return 0x3fffd3 as u32;
    case 133: return 0x3fffd4 as u32;
    case 134: return 0x3fffd5 as u32;
    case 135: return 0x7fffd9 as u32;
    case 136: return 0x3fffd6 as u32;
    case 137: return 0x7fffda as u32;
    case 138: return 0x7fffdb as u32;
    case 139: return 0x7fffdc as u32;
    case 140: return 0x7fffdd as u32;
    case 141: return 0x7fffde as u32;
    case 142: return 0xffffeb as u32;
    case 143: return 0x7fffdf as u32;
    case 144: return 0xffffec as u32;
    case 145: return 0xffffed as u32;
    case 146: return 0x3fffd7 as u32;
    case 147: return 0x7fffe0 as u32;
    case 148: return 0xffffee as u32;
    case 149: return 0x7fffe1 as u32;
    case 150: return 0x7fffe2 as u32;
    case 151: return 0x7fffe3 as u32;
    case 152: return 0x7fffe4 as u32;
    case 153: return 0x1fffdc as u32;
    case 154: return 0x3fffd8 as u32;
    case 155: return 0x7fffe5 as u32;
    case 156: return 0x3fffd9 as u32;
    case 157: return 0x7fffe6 as u32;
    case 158: return 0x7fffe7 as u32;
    case 159: return 0xffffef as u32;
    case 160: return 0x3fffda as u32;
    case 161: return 0x1fffdd as u32;
    case 162: return 0xfffe9 as u32;
    case 163: return 0x3fffdb as u32;
    case 164: return 0x3fffdc as u32;
    case 165: return 0x7fffe8 as u32;
    case 166: return 0x7fffe9 as u32;
    case 167: return 0x1fffde as u32;
    case 168: return 0x7fffea as u32;
    case 169: return 0x3fffdd as u32;
    case 170: return 0x3fffde as u32;
    case 171: return 0xfffff0 as u32;
    case 172: return 0x1fffdf as u32;
    case 173: return 0x3fffdf as u32;
    case 174: return 0x7fffeb as u32;
    case 175: return 0x7fffec as u32;
    case 176: return 0x1fffe0 as u32;
    case 177: return 0x1fffe1 as u32;
    case 178: return 0x3fffe0 as u32;
    case 179: return 0x1fffe2 as u32;
    case 180: return 0x7fffed as u32;
    case 181: return 0x3fffe1 as u32;
    case 182: return 0x7fffee as u32;
    case 183: return 0x7fffef as u32;
    case 184: return 0xfffea as u32;
    case 185: return 0x3fffe2 as u32;
    case 186: return 0x3fffe3 as u32;
    case 187: return 0x3fffe4 as u32;
    case 188: return 0x7ffff0 as u32;
    case 189: return 0x3fffe5 as u32;
    case 190: return 0x3fffe6 as u32;
    case 191: return 0x7ffff1 as u32;
    case 192: return 0x3ffffe0 as u32;
    case 193: return 0x3ffffe1 as u32;
    case 194: return 0xfffeb as u32;
    case 195: return 0x7fff1 as u32;
    case 196: return 0x3fffe7 as u32;
    case 197: return 0x7ffff2 as u32;
    case 198: return 0x3fffe8 as u32;
    case 199: return 0x1ffffec as u32;
    case 200: return 0x3ffffe2 as u32;
    case 201: return 0x3ffffe3 as u32;
    case 202: return 0x3ffffe4 as u32;
    case 203: return 0x7ffffde as u32;
    case 204: return 0x7ffffdf as u32;
    case 205: return 0x3ffffe5 as u32;
    case 206: return 0xfffff1 as u32;
    case 207: return 0x1ffffed as u32;
    case 208: return 0x7fff2 as u32;
    case 209: return 0x1fffe3 as u32;
    case 210: return 0x3ffffe6 as u32;
    case 211: return 0x7ffffe0 as u32;
    case 212: return 0x7ffffe1 as u32;
    case 213: return 0x3ffffe7 as u32;
    case 214: return 0x7ffffe2 as u32;
    case 215: return 0xfffff2 as u32;
    case 216: return 0x1fffe4 as u32;
    case 217: return 0x1fffe5 as u32;
    case 218: return 0x3ffffe8 as u32;
    case 219: return 0x3ffffe9 as u32;
    case 220: return 0xffffffd as u32;
    case 221: return 0x7ffffe3 as u32;
    case 222: return 0x7ffffe4 as u32;
    case 223: return 0x7ffffe5 as u32;
    case 224: return 0xfffec as u32;
    case 225: return 0xfffff3 as u32;
    case 226: return 0xfffed as u32;
    case 227: return 0x1fffe6 as u32;
    case 228: return 0x3fffe9 as u32;
    case 229: return 0x1fffe7 as u32;
    case 230: return 0x1fffe8 as u32;
    case 231: return 0x7ffff3 as u32;
    case 232: return 0x3fffea as u32;
    case 233: return 0x3fffeb as u32;
    case 234: return 0x1ffffee as u32;
    case 235: return 0x1ffffef as u32;
    case 236: return 0xfffff4 as u32;
    case 237: return 0xfffff5 as u32;
    case 238: return 0x3ffffea as u32;
    case 239: return 0x7ffff4 as u32;
    case 240: return 0x3ffffeb as u32;
    case 241: return 0x7ffffe6 as u32;
    case 242: return 0x3ffffec as u32;
    case 243: return 0x3ffffed as u32;
    case 244: return 0x7ffffe7 as u32;
    case 245: return 0x7ffffe8 as u32;
    case 246: return 0x7ffffe9 as u32;
    case 247: return 0x7ffffea as u32;
    case 248: return 0x7ffffeb as u32;
    case 249: return 0xffffffe as u32;
    case 250: return 0x7ffffec as u32;
    case 251: return 0x7ffffed as u32;
    case 252: return 0x7ffffee as u32;
    case 253: return 0x7ffffef as u32;
    case 254: return 0x7fffff0 as u32;
    case 255: return 0x3ffffee as u32;
    case 256: return 0x3fffffff as u32;
    default: return 0x3fffffff as u32;
  }
}

function hpackHuffLen(sym: i32): i32 {
  switch (sym) {
    case 0: return 13;
    case 1: return 23;
    case 2: return 28;
    case 3: return 28;
    case 4: return 28;
    case 5: return 28;
    case 6: return 28;
    case 7: return 28;
    case 8: return 28;
    case 9: return 24;
    case 10: return 30;
    case 11: return 28;
    case 12: return 28;
    case 13: return 30;
    case 14: return 28;
    case 15: return 28;
    case 16: return 28;
    case 17: return 28;
    case 18: return 28;
    case 19: return 28;
    case 20: return 28;
    case 21: return 28;
    case 22: return 30;
    case 23: return 28;
    case 24: return 28;
    case 25: return 28;
    case 26: return 28;
    case 27: return 28;
    case 28: return 28;
    case 29: return 28;
    case 30: return 28;
    case 31: return 28;
    case 32: return 6;
    case 33: return 10;
    case 34: return 10;
    case 35: return 12;
    case 36: return 13;
    case 37: return 6;
    case 38: return 8;
    case 39: return 11;
    case 40: return 10;
    case 41: return 10;
    case 42: return 8;
    case 43: return 11;
    case 44: return 8;
    case 45: return 6;
    case 46: return 6;
    case 47: return 6;
    case 48: return 5;
    case 49: return 5;
    case 50: return 5;
    case 51: return 6;
    case 52: return 6;
    case 53: return 6;
    case 54: return 6;
    case 55: return 6;
    case 56: return 6;
    case 57: return 6;
    case 58: return 7;
    case 59: return 8;
    case 60: return 15;
    case 61: return 6;
    case 62: return 12;
    case 63: return 10;
    case 64: return 13;
    case 65: return 6;
    case 66: return 7;
    case 67: return 7;
    case 68: return 7;
    case 69: return 7;
    case 70: return 7;
    case 71: return 7;
    case 72: return 7;
    case 73: return 7;
    case 74: return 7;
    case 75: return 7;
    case 76: return 7;
    case 77: return 7;
    case 78: return 7;
    case 79: return 7;
    case 80: return 7;
    case 81: return 7;
    case 82: return 7;
    case 83: return 7;
    case 84: return 7;
    case 85: return 7;
    case 86: return 7;
    case 87: return 7;
    case 88: return 8;
    case 89: return 7;
    case 90: return 8;
    case 91: return 13;
    case 92: return 19;
    case 93: return 13;
    case 94: return 14;
    case 95: return 6;
    case 96: return 15;
    case 97: return 5;
    case 98: return 6;
    case 99: return 5;
    case 100: return 6;
    case 101: return 5;
    case 102: return 6;
    case 103: return 6;
    case 104: return 6;
    case 105: return 5;
    case 106: return 7;
    case 107: return 7;
    case 108: return 6;
    case 109: return 6;
    case 110: return 6;
    case 111: return 5;
    case 112: return 6;
    case 113: return 7;
    case 114: return 6;
    case 115: return 5;
    case 116: return 5;
    case 117: return 6;
    case 118: return 7;
    case 119: return 7;
    case 120: return 7;
    case 121: return 7;
    case 122: return 7;
    case 123: return 15;
    case 124: return 11;
    case 125: return 14;
    case 126: return 13;
    case 127: return 28;
    case 128: return 20;
    case 129: return 22;
    case 130: return 20;
    case 131: return 20;
    case 132: return 22;
    case 133: return 22;
    case 134: return 22;
    case 135: return 23;
    case 136: return 22;
    case 137: return 23;
    case 138: return 23;
    case 139: return 23;
    case 140: return 23;
    case 141: return 23;
    case 142: return 24;
    case 143: return 23;
    case 144: return 24;
    case 145: return 24;
    case 146: return 22;
    case 147: return 23;
    case 148: return 24;
    case 149: return 23;
    case 150: return 23;
    case 151: return 23;
    case 152: return 23;
    case 153: return 21;
    case 154: return 22;
    case 155: return 23;
    case 156: return 22;
    case 157: return 23;
    case 158: return 23;
    case 159: return 24;
    case 160: return 22;
    case 161: return 21;
    case 162: return 20;
    case 163: return 22;
    case 164: return 22;
    case 165: return 23;
    case 166: return 23;
    case 167: return 21;
    case 168: return 23;
    case 169: return 22;
    case 170: return 22;
    case 171: return 24;
    case 172: return 21;
    case 173: return 22;
    case 174: return 23;
    case 175: return 23;
    case 176: return 21;
    case 177: return 21;
    case 178: return 22;
    case 179: return 21;
    case 180: return 23;
    case 181: return 22;
    case 182: return 23;
    case 183: return 23;
    case 184: return 20;
    case 185: return 22;
    case 186: return 22;
    case 187: return 22;
    case 188: return 23;
    case 189: return 22;
    case 190: return 22;
    case 191: return 23;
    case 192: return 26;
    case 193: return 26;
    case 194: return 20;
    case 195: return 19;
    case 196: return 22;
    case 197: return 23;
    case 198: return 22;
    case 199: return 25;
    case 200: return 26;
    case 201: return 26;
    case 202: return 26;
    case 203: return 27;
    case 204: return 27;
    case 205: return 26;
    case 206: return 24;
    case 207: return 25;
    case 208: return 19;
    case 209: return 21;
    case 210: return 26;
    case 211: return 27;
    case 212: return 27;
    case 213: return 26;
    case 214: return 27;
    case 215: return 24;
    case 216: return 21;
    case 217: return 21;
    case 218: return 26;
    case 219: return 26;
    case 220: return 28;
    case 221: return 27;
    case 222: return 27;
    case 223: return 27;
    case 224: return 20;
    case 225: return 24;
    case 226: return 20;
    case 227: return 21;
    case 228: return 22;
    case 229: return 21;
    case 230: return 21;
    case 231: return 23;
    case 232: return 22;
    case 233: return 22;
    case 234: return 25;
    case 235: return 25;
    case 236: return 24;
    case 237: return 24;
    case 238: return 26;
    case 239: return 23;
    case 240: return 26;
    case 241: return 27;
    case 242: return 26;
    case 243: return 26;
    case 244: return 27;
    case 245: return 27;
    case 246: return 27;
    case 247: return 27;
    case 248: return 27;
    case 249: return 28;
    case 250: return 27;
    case 251: return 27;
    case 252: return 27;
    case 253: return 27;
    case 254: return 27;
    case 255: return 26;
    case 256: return 30;
    default: return 30;
  }
}

function hpackHuffSymAt(offset: i32): i32 {
  switch (offset) {
    case 0: return 48;
    case 1: return 49;
    case 2: return 50;
    case 3: return 97;
    case 4: return 99;
    case 5: return 101;
    case 6: return 105;
    case 7: return 111;
    case 8: return 115;
    case 9: return 116;
    case 10: return 32;
    case 11: return 37;
    case 12: return 45;
    case 13: return 46;
    case 14: return 47;
    case 15: return 51;
    case 16: return 52;
    case 17: return 53;
    case 18: return 54;
    case 19: return 55;
    case 20: return 56;
    case 21: return 57;
    case 22: return 61;
    case 23: return 65;
    case 24: return 95;
    case 25: return 98;
    case 26: return 100;
    case 27: return 102;
    case 28: return 103;
    case 29: return 104;
    case 30: return 108;
    case 31: return 109;
    case 32: return 110;
    case 33: return 112;
    case 34: return 114;
    case 35: return 117;
    case 36: return 58;
    case 37: return 66;
    case 38: return 67;
    case 39: return 68;
    case 40: return 69;
    case 41: return 70;
    case 42: return 71;
    case 43: return 72;
    case 44: return 73;
    case 45: return 74;
    case 46: return 75;
    case 47: return 76;
    case 48: return 77;
    case 49: return 78;
    case 50: return 79;
    case 51: return 80;
    case 52: return 81;
    case 53: return 82;
    case 54: return 83;
    case 55: return 84;
    case 56: return 85;
    case 57: return 86;
    case 58: return 87;
    case 59: return 89;
    case 60: return 106;
    case 61: return 107;
    case 62: return 113;
    case 63: return 118;
    case 64: return 119;
    case 65: return 120;
    case 66: return 121;
    case 67: return 122;
    case 68: return 38;
    case 69: return 42;
    case 70: return 44;
    case 71: return 59;
    case 72: return 88;
    case 73: return 90;
    case 74: return 33;
    case 75: return 34;
    case 76: return 40;
    case 77: return 41;
    case 78: return 63;
    case 79: return 39;
    case 80: return 43;
    case 81: return 124;
    case 82: return 35;
    case 83: return 62;
    case 84: return 0;
    case 85: return 36;
    case 86: return 64;
    case 87: return 91;
    case 88: return 93;
    case 89: return 126;
    case 90: return 94;
    case 91: return 125;
    case 92: return 60;
    case 93: return 96;
    case 94: return 123;
    case 95: return 92;
    case 96: return 195;
    case 97: return 208;
    case 98: return 128;
    case 99: return 130;
    case 100: return 131;
    case 101: return 162;
    case 102: return 184;
    case 103: return 194;
    case 104: return 224;
    case 105: return 226;
    case 106: return 153;
    case 107: return 161;
    case 108: return 167;
    case 109: return 172;
    case 110: return 176;
    case 111: return 177;
    case 112: return 179;
    case 113: return 209;
    case 114: return 216;
    case 115: return 217;
    case 116: return 227;
    case 117: return 229;
    case 118: return 230;
    case 119: return 129;
    case 120: return 132;
    case 121: return 133;
    case 122: return 134;
    case 123: return 136;
    case 124: return 146;
    case 125: return 154;
    case 126: return 156;
    case 127: return 160;
    case 128: return 163;
    case 129: return 164;
    case 130: return 169;
    case 131: return 170;
    case 132: return 173;
    case 133: return 178;
    case 134: return 181;
    case 135: return 185;
    case 136: return 186;
    case 137: return 187;
    case 138: return 189;
    case 139: return 190;
    case 140: return 196;
    case 141: return 198;
    case 142: return 228;
    case 143: return 232;
    case 144: return 233;
    case 145: return 1;
    case 146: return 135;
    case 147: return 137;
    case 148: return 138;
    case 149: return 139;
    case 150: return 140;
    case 151: return 141;
    case 152: return 143;
    case 153: return 147;
    case 154: return 149;
    case 155: return 150;
    case 156: return 151;
    case 157: return 152;
    case 158: return 155;
    case 159: return 157;
    case 160: return 158;
    case 161: return 165;
    case 162: return 166;
    case 163: return 168;
    case 164: return 174;
    case 165: return 175;
    case 166: return 180;
    case 167: return 182;
    case 168: return 183;
    case 169: return 188;
    case 170: return 191;
    case 171: return 197;
    case 172: return 231;
    case 173: return 239;
    case 174: return 9;
    case 175: return 142;
    case 176: return 144;
    case 177: return 145;
    case 178: return 148;
    case 179: return 159;
    case 180: return 171;
    case 181: return 206;
    case 182: return 215;
    case 183: return 225;
    case 184: return 236;
    case 185: return 237;
    case 186: return 199;
    case 187: return 207;
    case 188: return 234;
    case 189: return 235;
    case 190: return 192;
    case 191: return 193;
    case 192: return 200;
    case 193: return 201;
    case 194: return 202;
    case 195: return 205;
    case 196: return 210;
    case 197: return 213;
    case 198: return 218;
    case 199: return 219;
    case 200: return 238;
    case 201: return 240;
    case 202: return 242;
    case 203: return 243;
    case 204: return 255;
    case 205: return 203;
    case 206: return 204;
    case 207: return 211;
    case 208: return 212;
    case 209: return 214;
    case 210: return 221;
    case 211: return 222;
    case 212: return 223;
    case 213: return 241;
    case 214: return 244;
    case 215: return 245;
    case 216: return 246;
    case 217: return 247;
    case 218: return 248;
    case 219: return 250;
    case 220: return 251;
    case 221: return 252;
    case 222: return 253;
    case 223: return 254;
    case 224: return 2;
    case 225: return 3;
    case 226: return 4;
    case 227: return 5;
    case 228: return 6;
    case 229: return 7;
    case 230: return 8;
    case 231: return 11;
    case 232: return 12;
    case 233: return 14;
    case 234: return 15;
    case 235: return 16;
    case 236: return 17;
    case 237: return 18;
    case 238: return 19;
    case 239: return 20;
    case 240: return 21;
    case 241: return 23;
    case 242: return 24;
    case 243: return 25;
    case 244: return 26;
    case 245: return 27;
    case 246: return 28;
    case 247: return 29;
    case 248: return 30;
    case 249: return 31;
    case 250: return 127;
    case 251: return 220;
    case 252: return 249;
    case 253: return 10;
    case 254: return 13;
    case 255: return 22;
    case 256: return 256;
    default: return -1;
  }
}

function hpackHuffTryDecode(bits: i32, code: u32): i32 {
  switch (bits) {
    case 5: if (code >= (0x0 as u32) && code < (0xa as u32)) { return hpackHuffSymAt(0 + ((code - (0x0 as u32)) as i32)); } return -1;
    case 6: if (code >= (0x14 as u32) && code < (0x2e as u32)) { return hpackHuffSymAt(10 + ((code - (0x14 as u32)) as i32)); } return -1;
    case 7: if (code >= (0x5c as u32) && code < (0x7c as u32)) { return hpackHuffSymAt(36 + ((code - (0x5c as u32)) as i32)); } return -1;
    case 8: if (code >= (0xf8 as u32) && code < (0xfe as u32)) { return hpackHuffSymAt(68 + ((code - (0xf8 as u32)) as i32)); } return -1;
    case 10: if (code >= (0x3f8 as u32) && code < (0x3fd as u32)) { return hpackHuffSymAt(74 + ((code - (0x3f8 as u32)) as i32)); } return -1;
    case 11: if (code >= (0x7fa as u32) && code < (0x7fd as u32)) { return hpackHuffSymAt(79 + ((code - (0x7fa as u32)) as i32)); } return -1;
    case 12: if (code >= (0xffa as u32) && code < (0xffc as u32)) { return hpackHuffSymAt(82 + ((code - (0xffa as u32)) as i32)); } return -1;
    case 13: if (code >= (0x1ff8 as u32) && code < (0x1ffe as u32)) { return hpackHuffSymAt(84 + ((code - (0x1ff8 as u32)) as i32)); } return -1;
    case 14: if (code >= (0x3ffc as u32) && code < (0x3ffe as u32)) { return hpackHuffSymAt(90 + ((code - (0x3ffc as u32)) as i32)); } return -1;
    case 15: if (code >= (0x7ffc as u32) && code < (0x7fff as u32)) { return hpackHuffSymAt(92 + ((code - (0x7ffc as u32)) as i32)); } return -1;
    case 19: if (code >= (0x7fff0 as u32) && code < (0x7fff3 as u32)) { return hpackHuffSymAt(95 + ((code - (0x7fff0 as u32)) as i32)); } return -1;
    case 20: if (code >= (0xfffe6 as u32) && code < (0xfffee as u32)) { return hpackHuffSymAt(98 + ((code - (0xfffe6 as u32)) as i32)); } return -1;
    case 21: if (code >= (0x1fffdc as u32) && code < (0x1fffe9 as u32)) { return hpackHuffSymAt(106 + ((code - (0x1fffdc as u32)) as i32)); } return -1;
    case 22: if (code >= (0x3fffd2 as u32) && code < (0x3fffec as u32)) { return hpackHuffSymAt(119 + ((code - (0x3fffd2 as u32)) as i32)); } return -1;
    case 23: if (code >= (0x7fffd8 as u32) && code < (0x7ffff5 as u32)) { return hpackHuffSymAt(145 + ((code - (0x7fffd8 as u32)) as i32)); } return -1;
    case 24: if (code >= (0xffffea as u32) && code < (0xfffff6 as u32)) { return hpackHuffSymAt(174 + ((code - (0xffffea as u32)) as i32)); } return -1;
    case 25: if (code >= (0x1ffffec as u32) && code < (0x1fffff0 as u32)) { return hpackHuffSymAt(186 + ((code - (0x1ffffec as u32)) as i32)); } return -1;
    case 26: if (code >= (0x3ffffe0 as u32) && code < (0x3ffffef as u32)) { return hpackHuffSymAt(190 + ((code - (0x3ffffe0 as u32)) as i32)); } return -1;
    case 27: if (code >= (0x7ffffde as u32) && code < (0x7fffff1 as u32)) { return hpackHuffSymAt(205 + ((code - (0x7ffffde as u32)) as i32)); } return -1;
    case 28: if (code >= (0xfffffe2 as u32) && code < (0xfffffff as u32)) { return hpackHuffSymAt(224 + ((code - (0xfffffe2 as u32)) as i32)); } return -1;
    case 30: if (code >= (0x3ffffffc as u32) && code < (0x40000000 as u32)) { return hpackHuffSymAt(253 + ((code - (0x3ffffffc as u32)) as i32)); } return -1;
    default: return -1;
  }
}

// Encodes raw bytes using the RFC 7541 Appendix B canonical Huffman code with EOS padding.
export function hpackHuffmanEncode(data: u8*, len: isize): ByteBuffer {
  if (len <= 0 || (data as usize) == 0) {
    return new ByteBuffer(0);
  }
  let out = new ByteBuffer(len);
  let acc: u64 = 0 as u64;
  let bits: i32 = 0;
  for (let i: isize = 0; i < len; i += 1) {
    let sym = byteAt(data, i) as i32;
    let code = hpackHuffCode(sym) as u64;
    let codeLen = hpackHuffLen(sym);
    acc = (acc << (codeLen as u64)) | code;
    bits += codeLen;
    while (bits >= 8) {
      bits -= 8;
      out.writeByte(((acc >> (bits as u64)) & (0xff as u64)) as i32);
    }
    if (bits == 0) {
      acc = 0 as u64;
    } else {
      acc = acc & (((1 as u64) << (bits as u64)) - (1 as u64));
    }
  }
  if (bits > 0) {
    let pad = 8 - bits;
    let last = ((acc << (pad as u64)) | (((1 as u64) << (pad as u64)) - (1 as u64))) & (0xff as u64);
    out.writeByte(last as i32);
  }
  return out;
}

// Decodes an RFC 7541 Appendix B Huffman-encoded byte slice, enforcing strict EOS padding rules.
export function hpackHuffmanDecode(data: u8*, len: isize): String throws Error {
  if (len < 0) {
    throw httpErr(ErrorKind.InvalidInput, "hpack: negative Huffman input length" as u8*);
  }
  if (len == 0) {
    return String.new(0, 0);
  }
  if ((data as usize) == 0) {
    throw httpErr(ErrorKind.InvalidInput, "hpack: null Huffman input pointer" as u8*);
  }
  let out = new ByteBuffer(len * 2);
  let acc: u32 = 0 as u32;
  let bits: i32 = 0;
  for (let i: isize = 0; i < len; i += 1) {
    let b = byteAt(data, i) as u32;
    for (let shift: i32 = 7; shift >= 0; shift -= 1) {
      let bit = (b >> (shift as u32)) & (1 as u32);
      acc = (acc << (1 as u32)) | bit;
      bits += 1;
      let sym = hpackHuffTryDecode(bits, acc);
      if (sym >= 0) {
        if (sym == 256) {
          throw httpErr(ErrorKind.InvalidInput, "hpack: EOS symbol in Huffman string" as u8*);
        }
        out.writeByte(sym);
        acc = 0 as u32;
        bits = 0;
      } else if (bits >= 30) {
        throw httpErr(ErrorKind.InvalidInput, "hpack: invalid Huffman code" as u8*);
      }
    }
  }
  if (bits > 7) {
    throw httpErr(ErrorKind.InvalidInput, "hpack: invalid Huffman padding longer than 7 bits" as u8*);
  }
  if (bits > 0) {
    let padMask = ((1 as u32) << (bits as u32)) - (1 as u32);
    if ((acc & padMask) != padMask) {
      throw httpErr(ErrorKind.InvalidInput, "hpack: invalid Huffman EOS padding" as u8*);
    }
  }
  return out.toView();
}

// ---------------------------------------------------------------------------
// RFC 7541 §5.1 Integer Representation & §5.2 String Literal Coding
// ---------------------------------------------------------------------------

struct HpackIntResult {
  value: isize;
  nextPos: isize;
}

struct HpackStrResult {
  value: String;
  nextPos: isize;
}

function encodeHpackInt(buf: ByteBuffer, prefixBits: i32, prefixMask: i32, value: isize): void {
  let maxPrefix = ((1 << prefixBits) - 1) as isize;
  if (value < maxPrefix) {
    buf.writeByte(prefixMask | (value as i32));
    return;
  }
  buf.writeByte(prefixMask | (maxPrefix as i32));
  let rem = value - maxPrefix;
  while (rem >= 128) {
    buf.writeByte(((rem & 0x7f) | 0x80) as i32);
    rem = rem >> 7;
  }
  buf.writeByte((rem & 0x7f) as i32);
}

function decodeHpackInt(data: u8*, len: isize, pos: isize, prefixBits: i32): HpackIntResult throws Error {
  if (pos >= len) {
    throw httpErr(ErrorKind.UnexpectedEof, "hpack: truncated integer" as u8*);
  }
  let maxPrefix = ((1 << prefixBits) - 1) as isize;
  let initial = (byteAt(data, pos) as isize) & maxPrefix;
  let p = pos + 1;
  if (initial < maxPrefix) {
    return HpackIntResult { value: initial, nextPos: p };
  }
  let value = maxPrefix;
  let shift: i32 = 0;
  while (true) {
    if (p >= len) {
      throw httpErr(ErrorKind.UnexpectedEof, "hpack: truncated integer continuation" as u8*);
    }
    if (shift >= 28) {
      throw httpErr(ErrorKind.InvalidInput, "hpack: integer overflow" as u8*);
    }
    let b = byteAt(data, p) as isize;
    p += 1;
    value = value + ((b & 0x7f) << (shift as isize));
    shift += 7;
    if ((b & 0x80) == 0) {
      break;
    }
  }
  return HpackIntResult { value: value, nextPos: p };
}

function encodeHpackString(buf: ByteBuffer, s: String): void {
  encodeHpackInt(buf, 7, 0x00, s.len);
  if (s.len > 0) {
    buf.writeView(s);
  }
}

function decodeHpackString(data: u8*, len: isize, pos: isize): HpackStrResult throws Error {
  if (pos >= len) {
    throw httpErr(ErrorKind.UnexpectedEof, "hpack: truncated string header" as u8*);
  }
  let isHuffman = (byteAt(data, pos) & 0x80u8) != 0u8;
  let lenRes = decodeHpackInt(data, len, pos, 7);
  if (lenRes.value < 0 || lenRes.value > len - lenRes.nextPos) {
    throw httpErr(ErrorKind.UnexpectedEof, "hpack: truncated string payload" as u8*);
  }
  let payloadPtr = ptrAdd(data, lenRes.nextPos);
  if (isHuffman) {
    let decoded = hpackHuffmanDecode(payloadPtr, lenRes.value);
    return HpackStrResult {
      value: decoded,
      nextPos: lenRes.nextPos + lenRes.value,
    };
  }
  let out = new ByteBuffer(lenRes.value);
  if (lenRes.value > 0) {
    out.writeBytes(payloadPtr, lenRes.value);
  }
  return HpackStrResult {
    value: out.toView(),
    nextPos: lenRes.nextPos + lenRes.value,
  };
}

// Encodes headers using RFC 7541 static table indexed entries and literal-without-indexing fields.
export function hpackEncodeHeaders(headers: Vector<HttpHeader>): ByteBuffer {
  let out = new ByteBuffer(128);
  for (let i: isize = 0; i < headers.len; i += 1) {
    let h = headers.get(i);
    let exactIdx = findStaticExact(h.name, h.value);
    if (exactIdx > 0) {
      // RFC 7541 §6.1: Indexed Header Field (1xxxxxxx)
      encodeHpackInt(out, 7, 0x80, exactIdx as isize);
    } else {
      let nameIdx = findStaticName(h.name);
      if (nameIdx > 0) {
        // RFC 7541 §6.2.2: Literal Header Field without Indexing — Indexed Name (0000xxxx)
        encodeHpackInt(out, 4, 0x00, nameIdx as isize);
        encodeHpackString(out, h.value);
      } else {
        // RFC 7541 §6.2.2: Literal Header Field without Indexing — New Name (0x00)
        out.writeByte(0x00);
        encodeHpackString(out, h.name);
        encodeHpackString(out, h.value);
      }
    }
  }
  return out;
}

// Decodes an RFC 7541 HPACK header block using the static table (no dynamic table state).
export function hpackDecodeHeaders(data: u8*, len: isize): Vector<HttpHeader> throws Error {
  let headers = new Vector<HttpHeader>(8);
  if (len < 0) {
    throw httpErr(ErrorKind.InvalidInput, "hpack: negative input length" as u8*);
  }
  if (len == 0) {
    return headers;
  }
  if ((data as usize) == 0) {
    throw httpErr(ErrorKind.InvalidInput, "hpack: null input pointer" as u8*);
  }

  let pos: isize = 0;
  while (pos < len) {
    let b = byteAt(data, pos) as i32;
    if ((b & 0x80) != 0) {
      // RFC 7541 §6.1: Indexed Header Field
      let idxRes = decodeHpackInt(data, len, pos, 7);
      pos = idxRes.nextPos;
      if (idxRes.value <= 0 || idxRes.value > (HPACK_STATIC_TABLE_LEN as isize)) {
        throw httpErr(ErrorKind.InvalidInput, "hpack: invalid static table index" as u8*);
      }
      let idx = idxRes.value as i32;
      headers.push(HttpHeader { name: hpackStaticName(idx), value: hpackStaticValue(idx) });
    } else if ((b & 0x40) != 0) {
      // RFC 7541 §6.2.1: Literal Header Field with Incremental Indexing
      let idxRes = decodeHpackInt(data, len, pos, 6);
      pos = idxRes.nextPos;
      let name = String.new(0, 0);
      if (idxRes.value == 0) {
        let nameRes = decodeHpackString(data, len, pos);
        name = nameRes.value;
        pos = nameRes.nextPos;
      } else if (idxRes.value <= (HPACK_STATIC_TABLE_LEN as isize)) {
        name = hpackStaticName(idxRes.value as i32);
      } else {
        throw httpErr(ErrorKind.InvalidInput, "hpack: invalid static table name index" as u8*);
      }
      let valRes = decodeHpackString(data, len, pos);
      pos = valRes.nextPos;
      headers.push(HttpHeader { name: name, value: valRes.value });
    } else if ((b & 0x20) != 0) {
      // RFC 7541 §6.3: Dynamic Table Size Update
      let sizeRes = decodeHpackInt(data, len, pos, 5);
      pos = sizeRes.nextPos;
    } else {
      // RFC 7541 §6.2.2 (without indexing, 0000xxxx) & §6.2.3 (never indexed, 0001xxxx)
      let idxRes = decodeHpackInt(data, len, pos, 4);
      pos = idxRes.nextPos;
      let name = String.new(0, 0);
      if (idxRes.value == 0) {
        let nameRes = decodeHpackString(data, len, pos);
        name = nameRes.value;
        pos = nameRes.nextPos;
      } else if (idxRes.value <= (HPACK_STATIC_TABLE_LEN as isize)) {
        name = hpackStaticName(idxRes.value as i32);
      } else {
        throw httpErr(ErrorKind.InvalidInput, "hpack: invalid static table name index" as u8*);
      }
      let valRes = decodeHpackString(data, len, pos);
      pos = valRes.nextPos;
      headers.push(HttpHeader { name: name, value: valRes.value });
    }
  }
  return headers;
}

// ---------------------------------------------------------------------------
// RFC 7541 §4 Dynamic Table & Stateful HpackEncoder / HpackDecoder
// ---------------------------------------------------------------------------

function hpackCloneString(s: String): String {
  if (s.len <= 0) {
    return String.new(0, 0);
  }
  let buf = new ByteBuffer(s.len);
  buf.writeView(s);
  return buf.toView();
}

function hpackEntrySize(name: String, value: String): isize {
  return name.len + value.len + 32;
}

function encodeHpackStringOpt(buf: ByteBuffer, s: String, useHuffman: bool): void {
  if (useHuffman) {
    let enc = hpackHuffmanEncode(s.data, s.len);
    encodeHpackInt(buf, 7, 0x80, enc.len);
    if (enc.len > 0) {
      buf.writeBytes(enc.data, enc.len);
    }
    return;
  }
  encodeHpackInt(buf, 7, 0x00, s.len);
  if (s.len > 0) {
    buf.writeView(s);
  }
}

class HpackDynamicTable {
  entries: Vector<HttpHeader>;
  head: isize;
  size: isize;
  maxSize: isize;

  constructor(maxSize: isize) {
    this.entries = new Vector<HttpHeader>(16);
    this.head = 0;
    this.size = 0;
    if (maxSize < 0) {
      this.maxSize = 0;
    } else {
      this.maxSize = maxSize;
    }
  }

  count(): isize {
    return this.entries.len - this.head;
  }

  currentSize(): isize {
    return this.size;
  }

  // Returns entry at 0-based dynamic index (0 = newest entry).
  get(dynOffset: isize): HttpHeader {
    return this.entries.get(this.entries.len - 1 - dynOffset);
  }

  evictOldest(): void {
    let old = this.entries.get(this.head);
    this.size -= hpackEntrySize(old.name, old.value);
    this.head += 1;
    if (this.head == this.entries.len) {
      this.entries.clear();
      this.head = 0;
      this.size = 0;
      return;
    }
    if (this.head >= 32 && this.head * 2 >= this.entries.len) {
      let rem = this.entries.len - this.head;
      let compacted = new Vector<HttpHeader>(rem + 8);
      for (let i: isize = 0; i < rem; i += 1) {
        compacted.push(this.entries.get(this.head + i));
      }
      this.entries = compacted;
      this.head = 0;
    }
  }

  evictToFit(targetMax: isize): void {
    while (this.size > targetMax && this.count() > 0) {
      this.evictOldest();
    }
  }

  setMaxSize(newMax: isize): void {
    let clamped = newMax;
    if (clamped < 0) {
      clamped = 0;
    }
    this.maxSize = clamped;
    this.evictToFit(this.maxSize);
  }

  insert(name: String, value: String): void {
    let entrySize = hpackEntrySize(name, value);
    // RFC 7541 §4.4: evict oldest entries until entry fits; if entry itself > maxSize, clear table.
    while (this.size + entrySize > this.maxSize && this.count() > 0) {
      this.evictOldest();
    }
    if (entrySize > this.maxSize) {
      this.entries.clear();
      this.head = 0;
      this.size = 0;
      return;
    }
    this.entries.push(HttpHeader { name: hpackCloneString(name), value: hpackCloneString(value) });
    this.size += entrySize;
  }

  // Returns 1-based dynamic index (1 = newest, corresponding to HPACK index 62), or 0 if not found.
  findExact(name: String, value: String): isize {
    let n = this.count();
    for (let i: isize = 0; i < n; i += 1) {
      let e = this.get(i);
      if (e.name.equals(name) && e.value.equals(value)) {
        return i + 1;
      }
    }
    return 0;
  }

  // Returns 1-based dynamic index (1 = newest, corresponding to HPACK index 62), or 0 if not found.
  findName(name: String): isize {
    let n = this.count();
    for (let i: isize = 0; i < n; i += 1) {
      if (this.get(i).name.equals(name)) {
        return i + 1;
      }
    }
    return 0;
  }
}

// Stateful RFC 7541 HPACK header encoder with dynamic table and optional Huffman coding.
export class HpackEncoder {
  table: HpackDynamicTable;
  useHuffman: bool;
  pendingMinUpdate: isize;
  pendingMaxUpdate: isize;

  constructor(maxDynamicSize: isize = 4096, useHuffman: bool = true) {
    this.table = new HpackDynamicTable(maxDynamicSize);
    this.useHuffman = useHuffman;
    this.pendingMinUpdate = -1;
    this.pendingMaxUpdate = -1;
  }

  setMaxTableSize(size: isize): void {
    let clamped = size;
    if (clamped < 0) {
      clamped = 0;
    }
    this.table.setMaxSize(clamped);
    if (this.pendingMinUpdate < 0 || clamped < this.pendingMinUpdate) {
      this.pendingMinUpdate = clamped;
    }
    this.pendingMaxUpdate = clamped;
  }

  dynamicTableSize(): isize {
    return this.table.currentSize();
  }

  dynamicTableCount(): isize {
    return this.table.count();
  }

  encode(headers: Vector<HttpHeader>): ByteBuffer {
    let out = new ByteBuffer(128);
    if (this.pendingMinUpdate >= 0) {
      encodeHpackInt(out, 5, 0x20, this.pendingMinUpdate);
      if (this.pendingMaxUpdate != this.pendingMinUpdate) {
        encodeHpackInt(out, 5, 0x20, this.pendingMaxUpdate);
      }
      this.pendingMinUpdate = -1;
      this.pendingMaxUpdate = -1;
    }
    for (let i: isize = 0; i < headers.len; i += 1) {
      let h = headers.get(i);
      let staticExact = findStaticExact(h.name, h.value);
      if (staticExact > 0) {
        // RFC 7541 §6.1: Indexed Header Field (1xxxxxxx)
        encodeHpackInt(out, 7, 0x80, staticExact as isize);
        continue;
      }
      let dynExact = this.table.findExact(h.name, h.value);
      if (dynExact > 0) {
        encodeHpackInt(out, 7, 0x80, (HPACK_STATIC_TABLE_LEN as isize) + dynExact);
        continue;
      }
      // RFC 7541 §6.2.1: Literal Header Field with Incremental Indexing (01xxxxxx)
      let nameIdx: isize = findStaticName(h.name) as isize;
      if (nameIdx == 0) {
        let dynName = this.table.findName(h.name);
        if (dynName > 0) {
          nameIdx = (HPACK_STATIC_TABLE_LEN as isize) + dynName;
        }
      }
      if (nameIdx > 0) {
        encodeHpackInt(out, 6, 0x40, nameIdx);
      } else {
        out.writeByte(0x40);
        encodeHpackStringOpt(out, h.name, this.useHuffman);
      }
      encodeHpackStringOpt(out, h.value, this.useHuffman);
      this.table.insert(h.name, h.value);
    }
    return out;
  }
}

// Stateful RFC 7541 HPACK header decoder with dynamic table and Huffman decoding.
export class HpackDecoder {
  table: HpackDynamicTable;
  maxAllowedSize: isize;

  constructor(maxDynamicSize: isize = 4096) {
    let clamped = maxDynamicSize;
    if (clamped < 0) {
      clamped = 0;
    }
    this.table = new HpackDynamicTable(clamped);
    this.maxAllowedSize = clamped;
  }

  setMaxTableSize(size: isize): void {
    let clamped = size;
    if (clamped < 0) {
      clamped = 0;
    }
    this.maxAllowedSize = clamped;
    this.table.setMaxSize(clamped);
  }

  dynamicTableSize(): isize {
    return this.table.currentSize();
  }

  dynamicTableCount(): isize {
    return this.table.count();
  }

  resolveHeader(index: isize): HttpHeader throws Error {
    if (index <= 0) {
      throw httpErr(ErrorKind.InvalidInput, "hpack: invalid table index" as u8*);
    }
    if (index <= (HPACK_STATIC_TABLE_LEN as isize)) {
      let sIdx = index as i32;
      return HttpHeader { name: hpackStaticName(sIdx), value: hpackStaticValue(sIdx) };
    }
    let dynOffset = index - (HPACK_STATIC_TABLE_LEN as isize) - 1;
    if (dynOffset >= this.table.count()) {
      throw httpErr(ErrorKind.InvalidInput, "hpack: dynamic table index out of range" as u8*);
    }
    let e = this.table.get(dynOffset);
    return HttpHeader { name: e.name, value: e.value };
  }

  resolveName(index: isize): String throws Error {
    if (index <= 0) {
      throw httpErr(ErrorKind.InvalidInput, "hpack: invalid table name index" as u8*);
    }
    if (index <= (HPACK_STATIC_TABLE_LEN as isize)) {
      return hpackStaticName(index as i32);
    }
    let dynOffset = index - (HPACK_STATIC_TABLE_LEN as isize) - 1;
    if (dynOffset >= this.table.count()) {
      throw httpErr(ErrorKind.InvalidInput, "hpack: dynamic table name index out of range" as u8*);
    }
    return this.table.get(dynOffset).name;
  }

  decode(data: u8*, len: isize): Vector<HttpHeader> throws Error {
    let headers = new Vector<HttpHeader>(8);
    if (len < 0) {
      throw httpErr(ErrorKind.InvalidInput, "hpack: negative input length" as u8*);
    }
    if (len == 0) {
      return headers;
    }
    if ((data as usize) == 0) {
      throw httpErr(ErrorKind.InvalidInput, "hpack: null input pointer" as u8*);
    }

    let pos: isize = 0;
    let seenHeaderField = false;
    while (pos < len) {
      let b = byteAt(data, pos) as i32;
      if ((b & 0x80) != 0) {
        // RFC 7541 §6.1: Indexed Header Field
        seenHeaderField = true;
        let idxRes = decodeHpackInt(data, len, pos, 7);
        pos = idxRes.nextPos;
        headers.push(this.resolveHeader(idxRes.value));
      } else if ((b & 0x40) != 0) {
        // RFC 7541 §6.2.1: Literal Header Field with Incremental Indexing
        seenHeaderField = true;
        let idxRes = decodeHpackInt(data, len, pos, 6);
        pos = idxRes.nextPos;
        let name = String.new(0, 0);
        if (idxRes.value == 0) {
          let nameRes = decodeHpackString(data, len, pos);
          name = nameRes.value;
          pos = nameRes.nextPos;
        } else {
          name = this.resolveName(idxRes.value);
        }
        let valRes = decodeHpackString(data, len, pos);
        pos = valRes.nextPos;
        this.table.insert(name, valRes.value);
        headers.push(HttpHeader { name: name, value: valRes.value });
      } else if ((b & 0x20) != 0) {
        // RFC 7541 §6.3: Dynamic Table Size Update
        if (seenHeaderField) {
          throw httpErr(ErrorKind.InvalidInput, "hpack: dynamic table size update after header field" as u8*);
        }
        let sizeRes = decodeHpackInt(data, len, pos, 5);
        pos = sizeRes.nextPos;
        if (sizeRes.value > this.maxAllowedSize) {
          throw httpErr(ErrorKind.InvalidInput, "hpack: dynamic table size update exceeds maximum" as u8*);
        }
        this.table.setMaxSize(sizeRes.value);
      } else {
        // RFC 7541 §6.2.2 (without indexing, 0000xxxx) & §6.2.3 (never indexed, 0001xxxx)
        seenHeaderField = true;
        let idxRes = decodeHpackInt(data, len, pos, 4);
        pos = idxRes.nextPos;
        let name = String.new(0, 0);
        if (idxRes.value == 0) {
          let nameRes = decodeHpackString(data, len, pos);
          name = nameRes.value;
          pos = nameRes.nextPos;
        } else {
          name = this.resolveName(idxRes.value);
        }
        let valRes = decodeHpackString(data, len, pos);
        pos = valRes.nextPos;
        headers.push(HttpHeader { name: name, value: valRes.value });
      }
    }
    return headers;
  }
}
