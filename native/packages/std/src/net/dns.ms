// SPDX-License-Identifier: AGPL-3.0-or-later
// Portable DNS resolution helper (`@modelscript/std/net/dns`).
// Validates dotted-quad IPv4 literals portably and delegates hostname resolution to
// `resolveIpv4` from `@modelscript/std/sys/pal/net`.
import { Error, ErrorKind } from "@modelscript/std/core/error";
import { resolveIpv4 } from "@modelscript/std/sys/pal/net";
import { String } from "@modelscript/std/text/string";
import { SocketAddress } from "./address";

function strByteAt(s: String, idx: isize): u8 {
  unsafe {
    return s.data[idx];
  }
}

function isAsciiDigit(b: u8): bool {
  return b >= 48u8 && b <= 57u8;
}

function isOnlyDigitsAndDots(s: String): bool {
  for (let i: isize = 0; i < s.len; i += 1) {
    let b = strByteAt(s, i);
    if (!isAsciiDigit(b) && b != 46u8) return false;
  }
  return true;
}

function parseDottedQuadIpv4(host: String): SocketAddress throws Error {
  let packed = 0;
  let start: isize = 0;
  for (let part = 0; part < 4; part += 1) {
    let end = host.len;
    if (part < 3) {
      let rel = host.slice(start, host.len).indexOf(46u8);
      if (rel < 0) {
        throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("dns: invalid IPv4 literal" as usize));
      }
      end = start + rel;
    } else if (host.slice(start, host.len).indexOf(46u8) >= 0) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("dns: invalid IPv4 literal" as usize));
    }
    let len = end - start;
    if (len <= 0 || len > 3) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("dns: invalid IPv4 literal" as usize));
    }
    let octet = 0;
    for (let i = start; i < end; i += 1) {
      let b = strByteAt(host, i);
      if (!isAsciiDigit(b)) {
        throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("dns: invalid IPv4 literal" as usize));
      }
      octet = octet * 10 + ((b as i32) - 48);
    }
    if (octet < 0 || octet > 255) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("dns: invalid IPv4 literal" as usize));
    }
    packed = (packed << 8) | octet;
    start = end + 1;
  }
  return SocketAddress.new(packed as u32, 0);
}

export class Dns {
  // Resolves a dotted-quad IPv4 literal or hostname into a `SocketAddress` with port 0.
  // Rejects empty/malformed numeric inputs with `ErrorKind.InvalidInput`.
  // Delegates hostname resolution to `@modelscript/std/sys/pal/net`'s `resolveIpv4`.
  static resolveIpv4(host: String): SocketAddress throws Error {
    if (host.isEmpty()) {
      throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("dns: empty host" as usize));
    }
    for (let i: isize = 0; i < host.len; i += 1) {
      let c = strByteAt(host, i) as i32;
      if (c <= 32 || c >= 127) {
        throw Error.withMessage(ErrorKind.InvalidInput, 0, String.fromCString("dns: invalid host character" as usize));
      }
    }
    if (isOnlyDigitsAndDots(host)) {
      return parseDottedQuadIpv4(host);
    }
    let resolved = resolveIpv4(host.data as usize, host.len as usize);
    if (resolved < (0 as i64)) {
      throw Error.fromNegativeErrno(resolved as i32);
    }
    return SocketAddress.new(resolved as u32, 0);
  }
}
