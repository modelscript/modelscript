// SPDX-License-Identifier: AGPL-3.0-or-later
// IPv4 socket addresses (`SocketAddress`).
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { Eq, Ord } from "@modelscript/std/core/ops";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { parseI32 } from "@modelscript/std/text/parse";
import { StringView } from "@modelscript/std/text/string-view";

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
  static parse(text: StringView): SocketAddress throws Error {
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
