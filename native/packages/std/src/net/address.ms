// SPDX-License-Identifier: AGPL-3.0-or-later
// IPv4 socket addresses (`SocketAddress`) and IPv6 addresses (`Ipv6Address`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Eq, Ord } from "@modelscript/std/core/ops";
import { scratchAlloc, scratchMark, scratchReset } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI32 } from "@modelscript/std/text/parse";
import { String } from "@modelscript/std/text/string";

export struct SocketAddress implements Eq<SocketAddress>, Ord<SocketAddress> {
  address: u32;
  port: i32;

  new(address: u32, port: i32): SocketAddress {
    this.address = address;
    this.port = port;
  }

  equals(other: SocketAddress): bool {
    return this.address == other.address && this.port == other.port;
  }

  compare(other: SocketAddress): i32 {
    if (this.address < other.address) return -1;
    if (this.address > other.address) return 1;
    if (this.port < other.port) return -1;
    if (this.port > other.port) return 1;
    return 0;
  }

  static ipv4(a: i32, b: i32, c: i32, d: i32, port: i32): SocketAddress {
    let packed = ((a & 255) << 24) | ((b & 255) << 16) | ((c & 255) << 8) | (d & 255);
    return SocketAddress.new(packed as u32, port);
  }

  static loopback(port: i32): SocketAddress {
    return SocketAddress.ipv4(127, 0, 0, 1, port);
  }

  octet(index: i32): i32 {
    return ((this.address as i32) >> (24 - index * 8)) & 255;
  }

  // Parses `a.b.c.d:port`.
  static parse(text: String): SocketAddress throws Error {
    let colon = text.indexOf(58u8);
    if (colon < 0) throw Error.new(ErrorKind.InvalidInput, 0);
    let host = text.slice(0, colon);
    let port = parseI32(text.slice(colon + 1, text.len)) catch -1;
    if (port < 0 || port > 65535) throw Error.new(ErrorKind.InvalidInput, 0);
    let packed = 0;
    let start: isize = 0;
    for (let part = 0; part < 4; part += 1) {
      let dot = host.slice(start, host.len).indexOf(46u8);
      let end = host.len;
      if (part < 3) {
        if (dot < 0) throw Error.new(ErrorKind.InvalidInput, 0);
        end = start + dot;
      }
      let octet = parseI32(host.slice(start, end)) catch -1;
      if (octet < 0 || octet > 255) throw Error.new(ErrorKind.InvalidInput, 0);
      packed = (packed << 8) | octet;
      start = end + 1;
    }
    return SocketAddress.new(packed as u32, port);
  }

  write(buffer: ByteBuffer): void {
    for (let i = 0; i < 4; i += 1) {
      if (i > 0) buffer.writeByte(46);
      buffer.writeDecimalI32(this.octet(i));
    }
    buffer.writeByte(58);
    buffer.writeDecimalI32(this.port);
  }
}

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function ipv6HexValue(b: u8): i32 {
  if (b >= 48u8 && b <= 57u8) return (b as i32) - 48;
  if (b >= 65u8 && b <= 70u8) return (b as i32) - 55;
  if (b >= 97u8 && b <= 102u8) return (b as i32) - 87;
  return -1;
}

function parseIpv6Group(group: String): i32 {
  if (group.len <= 0 || group.len > 4) return -1;
  let val = 0;
  for (let i: isize = 0; i < group.len; i += 1) {
    let d = ipv6HexValue(strByteAt(group, i));
    if (d < 0) return -1;
    val = (val << 4) | d;
  }
  return val;
}

function parseIpv6Side(side: String, out: i32*, offset: i32, maxCount: i32): i32 {
  if (side.isEmpty()) return 0;
  if (strByteAt(side, 0) == 58u8 || strByteAt(side, side.len - 1) == 58u8) return -1;
  let count = 0;
  let pos: isize = 0;
  while (pos < side.len) {
    let rest = side.slice(pos, side.len);
    let colon = rest.indexOf(58u8);
    let group = rest.slice(0, colon) if colon >= 0 else rest;
    let parsed = parseIpv6Group(group);
    if (parsed < 0 || count >= maxCount) return -1;
    unsafe {
      out[offset + count] = parsed;
    }
    count += 1;
    if (colon < 0) break;
    pos = pos + colon + 1;
  }
  return count;
}

export struct Ipv6Address implements Eq<Ipv6Address>, Ord<Ipv6Address> {
  s0: u16;
  s1: u16;
  s2: u16;
  s3: u16;
  s4: u16;
  s5: u16;
  s6: u16;
  s7: u16;

  new(
    s0: u16,
    s1: u16,
    s2: u16,
    s3: u16,
    s4: u16,
    s5: u16,
    s6: u16,
    s7: u16
  ): Ipv6Address {
    this.s0 = s0;
    this.s1 = s1;
    this.s2 = s2;
    this.s3 = s3;
    this.s4 = s4;
    this.s5 = s5;
    this.s6 = s6;
    this.s7 = s7;
  }

  static loopback(): Ipv6Address {
    return Ipv6Address.new(0u16, 0u16, 0u16, 0u16, 0u16, 0u16, 0u16, 1u16);
  }

  static unspecified(): Ipv6Address {
    return Ipv6Address.new(0u16, 0u16, 0u16, 0u16, 0u16, 0u16, 0u16, 0u16);
  }

  segment(index: i32): u16 {
    switch (index) {
      case 0: return this.s0;
      case 1: return this.s1;
      case 2: return this.s2;
      case 3: return this.s3;
      case 4: return this.s4;
      case 5: return this.s5;
      case 6: return this.s6;
      case 7: return this.s7;
      default: return 0u16;
    }
  }

  equals(other: Ipv6Address): bool {
    return this.s0 == other.s0 &&
      this.s1 == other.s1 &&
      this.s2 == other.s2 &&
      this.s3 == other.s3 &&
      this.s4 == other.s4 &&
      this.s5 == other.s5 &&
      this.s6 == other.s6 &&
      this.s7 == other.s7;
  }

  compare(other: Ipv6Address): i32 {
    for (let i = 0; i < 8; i += 1) {
      let a = this.segment(i) as i32;
      let b = other.segment(i) as i32;
      if (a < b) return -1;
      if (a > b) return 1;
    }
    return 0;
  }

  // Parses standard IPv6 literal text (including `::` zero compression, e.g. `::1`, `2001:db8::1`).
  @alloc(ManualScratch)
  static parse(text: String): Ipv6Address throws Error {
    if (text.isEmpty()) throw Error.new(ErrorKind.InvalidInput, 0);
    let dblColon = String.fromCString("::" as usize);
    let dcIdx = text.find(dblColon);
    let mark = scratchMark();
    let baseAddr: usize = scratchAlloc(96);
    let segs: i32* = 0 as i32*;
    let leftBuf: i32* = 0 as i32*;
    let rightBuf: i32* = 0 as i32*;
    unsafe {
      segs = baseAddr as i32*;
      for (let k = 0; k < 24; k += 1) segs[k] = 0;
      leftBuf = (baseAddr + 32) as i32*;
      rightBuf = (baseAddr + 64) as i32*;
    }

    if (dcIdx >= 0) {
      let after = text.slice(dcIdx + 2, text.len);
      // Reject multiple `::` occurrences (including `:::`).
      if (after.find(dblColon) >= 0) {
        scratchReset(mark);
        throw Error.new(ErrorKind.InvalidInput, 0);
      }
      let before = text.slice(0, dcIdx);
      let leftCount = parseIpv6Side(before, leftBuf, 0, 8);
      if (leftCount < 0) {
        scratchReset(mark);
        throw Error.new(ErrorKind.InvalidInput, 0);
      }
      let rightCount = parseIpv6Side(after, rightBuf, 0, 8);
      if (rightCount < 0) {
        scratchReset(mark);
        throw Error.new(ErrorKind.InvalidInput, 0);
      }
      if (leftCount + rightCount >= 8) {
        scratchReset(mark);
        throw Error.new(ErrorKind.InvalidInput, 0);
      }
      unsafe {
        for (let i = 0; i < leftCount; i += 1) {
          segs[i] = leftBuf[i];
        }
        let rightStart = 8 - rightCount;
        for (let j = 0; j < rightCount; j += 1) {
          segs[rightStart + j] = rightBuf[j];
        }
      }
    } else {
      let count = parseIpv6Side(text, segs, 0, 8);
      if (count != 8) {
        scratchReset(mark);
        throw Error.new(ErrorKind.InvalidInput, 0);
      }
    }

    let result = Ipv6Address.unspecified();
    unsafe {
      result = Ipv6Address.new(
        segs[0] as u16,
        segs[1] as u16,
        segs[2] as u16,
        segs[3] as u16,
        segs[4] as u16,
        segs[5] as u16,
        segs[6] as u16,
        segs[7] as u16
      );
    }
    scratchReset(mark);
    return result;
  }

  // RFC 5952 canonical lowercase compressed formatting.
  write(buffer: ByteBuffer): void {
    let bestStart = -1;
    let bestLen = 0;
    let curStart = -1;
    let curLen = 0;
    for (let i = 0; i < 8; i += 1) {
      if ((this.segment(i) as i32) == 0) {
        if (curStart < 0) {
          curStart = i;
          curLen = 1;
        } else {
          curLen += 1;
        }
        if (curLen > bestLen) {
          bestStart = curStart;
          bestLen = curLen;
        }
      } else {
        curStart = -1;
        curLen = 0;
      }
    }

    let i = 0;
    while (i < 8) {
      if (bestLen >= 2 && i == bestStart) {
        buffer.writeString("::" as u8*);
        i += bestLen;
        continue;
      }
      if (i > 0 && !(bestLen >= 2 && i == bestStart + bestLen)) {
        buffer.writeByte(58); // ':'
      }
      buffer.writeHexU32(this.segment(i) as i32, 1);
      i += 1;
    }
  }

  toString(): String {
    let buf = new ByteBuffer(40);
    this.write(buf);
    return buf.toView();
  }
}
