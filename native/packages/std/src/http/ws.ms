// SPDX-License-Identifier: AGPL-3.0-or-later
// WebSocket framing and handshake accept key (RFC 6455) (`@modelscript/std/http/ws`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { base64Encode } from "@modelscript/std/encoding/base64";
import { alloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { httpErr } from "./headers";

export enum WsOpcode {
  Continuation = 0,
  Text = 1,
  Binary = 2,
  Close = 8,
  Ping = 9,
  Pong = 10,
}

export struct WsFrame {
  fin: bool;
  opcode: i32;
  masked: bool;
  payload: ByteBuffer;
  bytesConsumed: isize;
}

// ---------------------------------------------------------------------------
// Minimal FIPS 180-4 SHA-1 helper for RFC 6455 §1.3 Sec-WebSocket-Accept
// ---------------------------------------------------------------------------

function rotl32(x: u32, n: u32): u32 {
  return (x << n) | (x >> ((32 as u32) - n));
}

function byteAt(p: u8*, idx: isize): u8 {
  unsafe {
    return p[idx];
  }
}

function ptrAdd(p: u8*, off: isize): u8* {
  unsafe {
    return ((p as usize) + (off as usize)) as u8*;
  }
}

function loadBe32(p: u8*, offset: isize): u32 {
  unsafe {
    return ((p[offset] as u32) << (24 as u32))
      | ((p[offset + 1] as u32) << (16 as u32))
      | ((p[offset + 2] as u32) << (8 as u32))
      | (p[offset + 3] as u32);
  }
}

function storeBe32(p: u8*, offset: isize, v: u32): void {
  unsafe {
    p[offset] = ((v >> (24 as u32)) & (0xff as u32)) as u8;
    p[offset + 1] = ((v >> (16 as u32)) & (0xff as u32)) as u8;
    p[offset + 2] = ((v >> (8 as u32)) & (0xff as u32)) as u8;
    p[offset + 3] = (v & (0xff as u32)) as u8;
  }
}

function storeBe64(p: u8*, offset: isize, v: u64): void {
  unsafe {
    p[offset] = ((v >> (56 as u64)) & (0xff as u64)) as u8;
    p[offset + 1] = ((v >> (48 as u64)) & (0xff as u64)) as u8;
    p[offset + 2] = ((v >> (40 as u64)) & (0xff as u64)) as u8;
    p[offset + 3] = ((v >> (32 as u64)) & (0xff as u64)) as u8;
    p[offset + 4] = ((v >> (24 as u64)) & (0xff as u64)) as u8;
    p[offset + 5] = ((v >> (16 as u64)) & (0xff as u64)) as u8;
    p[offset + 6] = ((v >> (8 as u64)) & (0xff as u64)) as u8;
    p[offset + 7] = (v & (0xff as u64)) as u8;
  }
}

function sha1Compress(state: u32*, block: u8*, w: u32*): void {
  unsafe {
    for (let i = 0; i < 16; i += 1) {
      w[i] = loadBe32(block, (i * 4) as isize);
    }
    for (let i = 16; i < 80; i += 1) {
      w[i] = rotl32(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1 as u32);
    }

    let a = state[0];
    let b = state[1];
    let c = state[2];
    let d = state[3];
    let e = state[4];

    for (let i = 0; i < 80; i += 1) {
      let f: u32 = 0 as u32;
      let k: u32 = 0 as u32;
      if (i < 20) {
        f = (b & c) | ((~b) & d);
        k = 0x5a827999 as u32;
      } else if (i < 40) {
        f = b ^ c ^ d;
        k = 0x6ed9eba1 as u32;
      } else if (i < 60) {
        f = (b & c) | (b & d) | (c & d);
        k = 0x8f1bbcdc as u32;
      } else {
        f = b ^ c ^ d;
        k = 0xca62c1d6 as u32;
      }
      let temp = rotl32(a, 5 as u32) + f + e + k + w[i];
      e = d;
      d = c;
      c = rotl32(b, 30 as u32);
      b = a;
      a = temp;
    }

    state[0] = state[0] + a;
    state[1] = state[1] + b;
    state[2] = state[2] + c;
    state[3] = state[3] + d;
    state[4] = state[4] + e;
  }
}

function sha1Digest(data: u8*, len: isize, out20: u8*): void {
  unsafe {
    let state = alloc(5 * 4) as u32*;
    let block = alloc(64) as u8*;
    let w = alloc(80 * 4) as u32*;

    state[0] = 0x67452301 as u32;
    state[1] = 0xefcdab89 as u32;
    state[2] = 0x98badcfe as u32;
    state[3] = 0x10325476 as u32;
    state[4] = 0xc3d2e1f0 as u32;

    let actualLen: isize = len if len > 0 && (data as usize) != 0 else 0;
    let offset: isize = 0;
    while (offset + 64 <= actualLen) {
      sha1Compress(state, ((data as usize) + (offset as usize)) as u8*, w);
      offset += 64;
    }

    zeroBytes(block as usize, 64);
    let rem = actualLen - offset;
    if (rem > 0) {
      copyBytes(block as usize, (data as usize) + (offset as usize), rem as usize);
    }
    block[rem] = 0x80u8;
    if (rem + 1 > 56) {
      sha1Compress(state, block, w);
      zeroBytes(block as usize, 64);
    }
    storeBe64(block, 56, (actualLen as u64) << (3 as u64));
    sha1Compress(state, block, w);

    for (let i = 0; i < 5; i += 1) {
      storeBe32(out20, (i * 4) as isize, state[i]);
    }
  }
}

// RFC 6455 §1.3: Computes `Base64(SHA-1(clientKey || "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"))`.
export function wsAcceptKey(clientKey: String): String {
  let guid = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11" as u8*;
  let input = new ByteBuffer(clientKey.len + 36);
  input.writeView(clientKey);
  input.writeString(guid);
  let digest: u8* = 0 as u8*;
  unsafe {
    digest = alloc(20) as u8*;
  }
  sha1Digest(input.data, input.len, digest);
  return base64Encode(digest, 20);
}

// ---------------------------------------------------------------------------
// RFC 6455 §5.2 Frame Encoder / Decoder
// ---------------------------------------------------------------------------

// Encodes a single WebSocket frame with configurable `fin` bit and raw byte slice payload.
// Supports 7-bit (<= 125), 16-bit (`126`, <= 65535), and 64-bit (`127`, >= 65536) payload lengths.
export function wsEncodeFrameEx(
  fin: bool,
  opcode: i32,
  payload: u8*,
  payloadLen: isize,
  mask: bool,
  maskKey: u32
): ByteBuffer {
  let actualLen: isize = payloadLen if payloadLen > 0 && (payload as usize) != 0 else 0;
  let extLen: isize = 0;
  if (actualLen > 65535) {
    extLen = 8;
  } else if (actualLen > 125) {
    extLen = 2;
  }
  let maskLen: isize = 4 if mask else 0;
  let out = new ByteBuffer(2 + extLen + maskLen + actualLen);

  let b0 = opcode & 0x0f;
  if (fin) b0 = b0 | 0x80;
  out.writeByte(b0);

  let maskBit = 0x80 if mask else 0;
  if (actualLen <= 125) {
    out.writeByte(maskBit | (actualLen as i32));
  } else if (actualLen <= 65535) {
    out.writeByte(maskBit | 126);
    out.writeByte(((actualLen as i32) >> 8) & 0xff);
    out.writeByte((actualLen as i32) & 0xff);
  } else {
    out.writeByte(maskBit | 127);
    let len64 = actualLen as u64;
    out.writeByte(((len64 >> (56 as u64)) & (0xff as u64)) as i32);
    out.writeByte(((len64 >> (48 as u64)) & (0xff as u64)) as i32);
    out.writeByte(((len64 >> (40 as u64)) & (0xff as u64)) as i32);
    out.writeByte(((len64 >> (32 as u64)) & (0xff as u64)) as i32);
    out.writeByte(((len64 >> (24 as u64)) & (0xff as u64)) as i32);
    out.writeByte(((len64 >> (16 as u64)) & (0xff as u64)) as i32);
    out.writeByte(((len64 >> (8 as u64)) & (0xff as u64)) as i32);
    out.writeByte((len64 & (0xff as u64)) as i32);
  }

  let mk0: u8 = ((maskKey >> (24 as u32)) & (0xff as u32)) as u8;
  let mk1: u8 = ((maskKey >> (16 as u32)) & (0xff as u32)) as u8;
  let mk2: u8 = ((maskKey >> (8 as u32)) & (0xff as u32)) as u8;
  let mk3: u8 = (maskKey & (0xff as u32)) as u8;

  if (mask) {
    out.writeByte(mk0 as i32);
    out.writeByte(mk1 as i32);
    out.writeByte(mk2 as i32);
    out.writeByte(mk3 as i32);
    for (let i: isize = 0; i < actualLen; i += 1) {
      let m: u8 = mk0;
      let lane = i & 3;
      if (lane == 1) m = mk1;
      else if (lane == 2) m = mk2;
      else if (lane == 3) m = mk3;
      out.writeByte((byteAt(payload, i) ^ m) as i32);
    }
  } else if (actualLen > 0) {
    out.writeBytes(payload, actualLen);
  }

  return out;
}

// Encodes a final (`fin = true`) WebSocket frame from a `String` payload view.
export function wsEncodeFrame(opcode: i32, payload: String, mask: bool, maskKey: u32): ByteBuffer {
  return wsEncodeFrameEx(true, opcode, payload.data, payload.len, mask, maskKey);
}

// Decodes a single WebSocket frame from `data[0..len]`, unmasking if masked and validating bounds.
export function wsDecodeFrame(data: u8*, len: isize): WsFrame throws Error {
  if ((data as usize) == 0 || len < 2) {
    throw httpErr(ErrorKind.UnexpectedEof, "ws: truncated frame header" as u8*);
  }

  let b0 = byteAt(data, 0) as i32;
  let b1 = byteAt(data, 1) as i32;
  if ((b0 & 0x70) != 0) {
    throw httpErr(ErrorKind.InvalidInput, "ws: reserved RSV bits set" as u8*);
  }

  let fin = (b0 & 0x80) != 0;
  let opcode = b0 & 0x0f;
  let masked = (b1 & 0x80) != 0;
  let lenCode = b1 & 0x7f;

  let pos: isize = 2;
  let payloadLen64: u64 = 0 as u64;

  if (lenCode == 126) {
    if (len < pos + 2) {
      throw httpErr(ErrorKind.UnexpectedEof, "ws: truncated 16-bit payload length" as u8*);
    }
    payloadLen64 = (((byteAt(data, pos) as u32) << (8 as u32)) | (byteAt(data, pos + 1) as u32)) as u64;
    pos += 2;
  } else if (lenCode == 127) {
    if (len < pos + 8) {
      throw httpErr(ErrorKind.UnexpectedEof, "ws: truncated 64-bit payload length" as u8*);
    }
    if ((byteAt(data, pos) & 0x80u8) != 0u8) {
      throw httpErr(ErrorKind.InvalidInput, "ws: 64-bit payload length MSB must be zero" as u8*);
    }
    unsafe {
      payloadLen64 = ((data[pos] as u64) << (56 as u64))
        | ((data[pos + 1] as u64) << (48 as u64))
        | ((data[pos + 2] as u64) << (40 as u64))
        | ((data[pos + 3] as u64) << (32 as u64))
        | ((data[pos + 4] as u64) << (24 as u64))
        | ((data[pos + 5] as u64) << (16 as u64))
        | ((data[pos + 6] as u64) << (8 as u64))
        | (data[pos + 7] as u64);
    }
    pos += 8;
  } else {
    payloadLen64 = lenCode as u64;
  }

  let mk0: u8 = 0u8;
  let mk1: u8 = 0u8;
  let mk2: u8 = 0u8;
  let mk3: u8 = 0u8;
  if (masked) {
    if (len < pos + 4) {
      throw httpErr(ErrorKind.UnexpectedEof, "ws: truncated masking key" as u8*);
    }
    unsafe {
      mk0 = data[pos];
      mk1 = data[pos + 1];
      mk2 = data[pos + 2];
      mk3 = data[pos + 3];
    }
    pos += 4;
  }

  let remaining = (len - pos) as u64;
  if (payloadLen64 > remaining) {
    throw httpErr(ErrorKind.UnexpectedEof, "ws: truncated frame payload" as u8*);
  }

  let payloadLen = payloadLen64 as isize;
  let payload = new ByteBuffer(payloadLen);
  if (masked) {
    for (let i: isize = 0; i < payloadLen; i += 1) {
      let m: u8 = mk0;
      let lane = i & 3;
      if (lane == 1) m = mk1;
      else if (lane == 2) m = mk2;
      else if (lane == 3) m = mk3;
      payload.writeByte((byteAt(data, pos + i) ^ m) as i32);
    }
  } else if (payloadLen > 0) {
    payload.writeBytes(ptrAdd(data, pos), payloadLen);
  }

  return WsFrame {
    fin: fin,
    opcode: opcode,
    masked: masked,
    payload: payload,
    bytesConsumed: pos + payloadLen,
  };
}
