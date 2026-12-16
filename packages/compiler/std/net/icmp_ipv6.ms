// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation ICMPv4, IPv6, ICMPv6 (Echo & NDP NS), and UDPv6 codec.
// Architecture-neutral across x86_64, AArch64 (byte-safe for Device memory), RISC-V32, and WASM.

import {
  KERR_INVAL,
  KERR_NOSPC,
  KERR_OK,
} from "../sys/core/types";
import {
  getBe16,
  netChecksum16,
  putBe16,
  putBe32,
} from "./netstack";

// --- ICMPv4 Constants (RFC 792) ---
export const ICMP_ECHO_REPLY: i32 = 0;
export const ICMP_ECHO_REQUEST: i32 = 8;
export const ICMP_HDR_LEN: i32 = 8;

// --- IPv6 / ICMPv6 / UDPv6 Constants (RFC 8200 / RFC 4443 / RFC 4861) ---
export const IPV6_HDR_LEN: i32 = 40;
export const IPV6_NEXT_UDP: i32 = 17;
export const IPV6_NEXT_ICMPV6: i32 = 58;

export const ICMPV6_ECHO_REQUEST: i32 = 128;
export const ICMPV6_ECHO_REPLY: i32 = 129;
export const ICMPV6_NEIGHBOR_SOL: i32 = 135;
export const ICMPV6_NEIGHBOR_ADV: i32 = 136;

export const UDP6_HDR_LEN: i32 = 8;

// 16-byte IPv6 address container (stored in network byte order when used with packet helpers).
export struct Ipv6Addr {
  w0: u32;
  w1: u32;
  w2: u32;
  w3: u32;
}

// Byte-granular copy and zero helpers safe for unaligned packet buffers and AArch64 Device memory.
function copyBytes(dst: usize, src: usize, len: i32): void {
  if (dst == 0 || src == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), load<u8>(src + (i as usize)));
  }
}

function zeroBytes(dst: usize, len: i32): void {
  if (dst == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i++) {
    store<u8>(dst + (i as usize), 0 as u8);
  }
}

export function ipv6AddrSetBe32(
  addrPtr: usize,
  w0: u32,
  w1: u32,
  w2: u32,
  w3: u32
): void {
  if (addrPtr == 0) return;
  putBe32(addrPtr, 0, w0 as i32);
  putBe32(addrPtr, 4, w1 as i32);
  putBe32(addrPtr, 8, w2 as i32);
  putBe32(addrPtr, 12, w3 as i32);
}

export function ipv6AddrEq(aPtr: usize, bPtr: usize): bool {
  if (aPtr == 0 || bPtr == 0) return false;
  for (let i: i32 = 0; i < 16; i++) {
    if (load<u8>(aPtr + (i as usize)) != load<u8>(bPtr + (i as usize))) {
      return false;
    }
  }
  return true;
}

// --- ICMPv4 ---

// Build an ICMPv4 Echo Request (8-byte header + payload) and compute RFC 792 checksum.
// Returns total ICMPv4 message byte length, or negative KERR_*.
export function icmpBuildEchoRequest(
  bufPtr: usize,
  cap: i32,
  id: u16,
  seq: u16,
  payloadPtr: usize,
  payloadLen: i32
): i32 {
  if (bufPtr == 0 || payloadLen < 0) return KERR_INVAL;
  if (payloadLen > 0 && payloadPtr == 0) return KERR_INVAL;
  let totalLen: i32 = ICMP_HDR_LEN + payloadLen;
  if (cap < totalLen) return KERR_NOSPC;

  store<u8>(bufPtr + (0 as usize), ICMP_ECHO_REQUEST as u8);
  store<u8>(bufPtr + (1 as usize), 0 as u8);
  putBe16(bufPtr, 2, 0);
  putBe16(bufPtr, 4, id as i32);
  putBe16(bufPtr, 6, seq as i32);
  if (payloadLen > 0) {
    copyBytes(bufPtr + (ICMP_HDR_LEN as usize), payloadPtr, payloadLen);
  }

  let csum: i32 = netChecksum16(bufPtr, totalLen);
  putBe16(bufPtr, 2, csum);
  return totalLen;
}

// Parse & checksum-validate an ICMPv4 Echo Request or Echo Reply.
// Writes type (i32), id (u16), and seq (u16) to non-null out pointers.
// Returns payload byte length (>= 0) on success, or negative KERR_*.
export function icmpParseEcho(
  bufPtr: usize,
  len: i32,
  outTypePtr: usize,
  outIdPtr: usize,
  outSeqPtr: usize
): i32 {
  if (bufPtr == 0 || len < ICMP_HDR_LEN) return KERR_INVAL;
  if (netChecksum16(bufPtr, len) != 0) return KERR_INVAL;

  let msgType: i32 = load<u8>(bufPtr + (0 as usize)) as i32;
  let code: i32 = load<u8>(bufPtr + (1 as usize)) as i32;
  if ((msgType != ICMP_ECHO_REQUEST && msgType != ICMP_ECHO_REPLY) || code != 0) {
    return KERR_INVAL;
  }

  let id: i32 = getBe16(bufPtr, 4);
  let seq: i32 = getBe16(bufPtr, 6);
  if (outTypePtr != 0) store<i32>(outTypePtr, msgType);
  if (outIdPtr != 0) store<u16>(outIdPtr, id as u16);
  if (outSeqPtr != 0) store<u16>(outSeqPtr, seq as u16);

  return len - ICMP_HDR_LEN;
}

// Validate an incoming ICMPv4 Echo Request and construct the matching Echo Reply
// reusing id, sequence number, and payload, with recomputed RFC 792 checksum.
// Returns reply byte length, or negative KERR_*.
export function icmpHandleEchoRequest(
  reqPtr: usize,
  reqLen: i32,
  outReplyPtr: usize,
  outCap: i32
): i32 {
  if (reqPtr == 0 || outReplyPtr == 0 || reqLen < ICMP_HDR_LEN) return KERR_INVAL;
  if (netChecksum16(reqPtr, reqLen) != 0) return KERR_INVAL;

  let msgType: i32 = load<u8>(reqPtr + (0 as usize)) as i32;
  let code: i32 = load<u8>(reqPtr + (1 as usize)) as i32;
  if (msgType != ICMP_ECHO_REQUEST || code != 0) return KERR_INVAL;
  if (outCap < reqLen) return KERR_NOSPC;

  store<u8>(outReplyPtr + (0 as usize), ICMP_ECHO_REPLY as u8);
  store<u8>(outReplyPtr + (1 as usize), 0 as u8);
  putBe16(outReplyPtr, 2, 0);
  copyBytes(outReplyPtr + (4 as usize), reqPtr + (4 as usize), reqLen - 4);

  let csum: i32 = netChecksum16(outReplyPtr, reqLen);
  putBe16(outReplyPtr, 2, csum);
  return reqLen;
}

// --- IPv6 / ICMPv6 / UDPv6 ---

// Build a 40-byte RFC 8200 IPv6 header.
// Returns IPV6_HDR_LEN (40), or negative KERR_*.
export function ipv6BuildHeader(
  bufPtr: usize,
  cap: i32,
  payloadLen: i32,
  nextHdr: i32,
  hopLimit: i32,
  srcIp6Ptr: usize,
  dstIp6Ptr: usize
): i32 {
  if (bufPtr == 0 || srcIp6Ptr == 0 || dstIp6Ptr == 0) return KERR_INVAL;
  if (payloadLen < 0 || payloadLen > 65535) return KERR_INVAL;
  if (nextHdr < 0 || nextHdr > 255 || hopLimit < 0 || hopLimit > 255) return KERR_INVAL;
  if (cap < IPV6_HDR_LEN) return KERR_NOSPC;

  // Version = 6, Traffic Class = 0, Flow Label = 0
  store<u8>(bufPtr + (0 as usize), 0x60 as u8);
  store<u8>(bufPtr + (1 as usize), 0 as u8);
  store<u8>(bufPtr + (2 as usize), 0 as u8);
  store<u8>(bufPtr + (3 as usize), 0 as u8);
  putBe16(bufPtr, 4, payloadLen);
  store<u8>(bufPtr + (6 as usize), nextHdr as u8);
  store<u8>(bufPtr + (7 as usize), hopLimit as u8);
  copyBytes(bufPtr + (8 as usize), srcIp6Ptr, 16);
  copyBytes(bufPtr + (24 as usize), dstIp6Ptr, 16);
  return IPV6_HDR_LEN;
}

// Parse and validate a 40-byte IPv6 header.
// Writes payloadLen (i32), nextHdr (i32), srcIp6 (16B), and dstIp6 (16B) to non-null out pointers.
// Returns KERR_OK (0) on success, or negative KERR_*.
export function ipv6ParseHeader(
  bufPtr: usize,
  len: i32,
  outPayloadLenPtr: usize,
  outNextHdrPtr: usize,
  outSrcPtr: usize,
  outDstPtr: usize
): i32 {
  if (bufPtr == 0 || len < IPV6_HDR_LEN) return KERR_INVAL;
  let ver: i32 = (load<u8>(bufPtr + (0 as usize)) as i32) >> 4;
  if (ver != 6) return KERR_INVAL;

  let payloadLen: i32 = getBe16(bufPtr, 4);
  if (IPV6_HDR_LEN + payloadLen > len) return KERR_INVAL;
  let nextHdr: i32 = load<u8>(bufPtr + (6 as usize)) as i32;

  if (outPayloadLenPtr != 0) store<i32>(outPayloadLenPtr, payloadLen);
  if (outNextHdrPtr != 0) store<i32>(outNextHdrPtr, nextHdr);
  if (outSrcPtr != 0) copyBytes(outSrcPtr, bufPtr + (8 as usize), 16);
  if (outDstPtr != 0) copyBytes(outDstPtr, bufPtr + (24 as usize), 16);
  return KERR_OK;
}

function sumBe16Slice(sum: i64, ptr: usize, byteLen: i32): i64 {
  let acc: i64 = sum;
  let i: i32 = 0;
  while (i + 1 < byteLen) {
    let w: i32 =
      ((load<u8>(ptr + (i as usize)) as i32) << 8) |
      (load<u8>(ptr + ((i + 1) as usize)) as i32);
    acc += w as i64;
    i += 2;
  }
  if (i < byteLen) {
    acc += ((load<u8>(ptr + (i as usize)) as i32) << 8) as i64;
  }
  return acc;
}

// Compute RFC 8200 Section 8.1 IPv6 pseudo-header + upper-layer payload 16-bit one's complement checksum.
export function ipv6PseudoChecksum(
  srcIp6Ptr: usize,
  dstIp6Ptr: usize,
  nextHdr: i32,
  payloadPtr: usize,
  payloadLen: i32
): u16 {
  if (srcIp6Ptr == 0 || dstIp6Ptr == 0 || payloadLen < 0) return 0 as u16;
  if (payloadLen > 0 && payloadPtr == 0) return 0 as u16;

  let sum: i64 = 0 as i64;
  sum = sumBe16Slice(sum, srcIp6Ptr, 16);
  sum = sumBe16Slice(sum, dstIp6Ptr, 16);
  // 32-bit upper-layer packet length
  sum += ((payloadLen >> 16) & 0xFFFF) as i64;
  sum += (payloadLen & 0xFFFF) as i64;
  // 3 zero bytes + nextHdr byte
  sum += (nextHdr & 0xFF) as i64;

  if (payloadLen > 0) {
    sum = sumBe16Slice(sum, payloadPtr, payloadLen);
  }

  let mask16: i64 = 0xFFFF as i64;
  while ((sum >> (16 as i64)) != (0 as i64)) {
    sum = (sum & mask16) + (sum >> (16 as i64));
  }
  return ((~sum) & mask16) as u16;
}

// Build an ICMPv6 Echo Request (Type 128) with RFC 4443 IPv6 pseudo-header checksum.
// Returns total ICMPv6 message byte length (8 + payloadLen), or negative KERR_*.
export function icmpv6BuildEchoRequest(
  bufPtr: usize,
  cap: i32,
  srcIp6Ptr: usize,
  dstIp6Ptr: usize,
  id: u16,
  seq: u16,
  payloadPtr: usize,
  payloadLen: i32
): i32 {
  if (bufPtr == 0 || srcIp6Ptr == 0 || dstIp6Ptr == 0 || payloadLen < 0) return KERR_INVAL;
  if (payloadLen > 0 && payloadPtr == 0) return KERR_INVAL;
  let totalLen: i32 = ICMP_HDR_LEN + payloadLen;
  if (cap < totalLen) return KERR_NOSPC;

  store<u8>(bufPtr + (0 as usize), ICMPV6_ECHO_REQUEST as u8);
  store<u8>(bufPtr + (1 as usize), 0 as u8);
  putBe16(bufPtr, 2, 0);
  putBe16(bufPtr, 4, id as i32);
  putBe16(bufPtr, 6, seq as i32);
  if (payloadLen > 0) {
    copyBytes(bufPtr + (ICMP_HDR_LEN as usize), payloadPtr, payloadLen);
  }

  let csum: u16 = ipv6PseudoChecksum(srcIp6Ptr, dstIp6Ptr, IPV6_NEXT_ICMPV6, bufPtr, totalLen);
  putBe16(bufPtr, 2, csum as i32);
  return totalLen;
}

// Build an RFC 4861 Neighbor Solicitation (Type 135) with optional Source Link-Layer Address option (8 bytes).
// When `srcMacPtr != 0`, emits 32 bytes (24-byte NS + 8-byte SLLA option); when `srcMacPtr == 0`, emits 24 bytes.
// Returns ICMPv6 message byte length, or negative KERR_*.
export function icmpv6BuildNeighborSol(
  bufPtr: usize,
  cap: i32,
  srcIp6Ptr: usize,
  dstIp6Ptr: usize,
  targetIp6Ptr: usize,
  srcMacPtr: usize
): i32 {
  if (bufPtr == 0 || srcIp6Ptr == 0 || dstIp6Ptr == 0 || targetIp6Ptr == 0) return KERR_INVAL;
  let totalLen: i32 = srcMacPtr != 0 ? 32 : 24;
  if (cap < totalLen) return KERR_NOSPC;

  zeroBytes(bufPtr, totalLen);
  store<u8>(bufPtr + (0 as usize), ICMPV6_NEIGHBOR_SOL as u8);
  store<u8>(bufPtr + (1 as usize), 0 as u8);
  // Checksum (2..3) = 0, Reserved (4..7) = 0
  copyBytes(bufPtr + (8 as usize), targetIp6Ptr, 16);

  if (srcMacPtr != 0) {
    // Option Type 1 (Source Link-Layer Address), Length 1 (8 bytes)
    store<u8>(bufPtr + (24 as usize), 1 as u8);
    store<u8>(bufPtr + (25 as usize), 1 as u8);
    copyBytes(bufPtr + (26 as usize), srcMacPtr, 6);
  }

  let csum: u16 = ipv6PseudoChecksum(srcIp6Ptr, dstIp6Ptr, IPV6_NEXT_ICMPV6, bufPtr, totalLen);
  putBe16(bufPtr, 2, csum as i32);
  return totalLen;
}

// Build a UDPv6 datagram (8-byte UDP header + payload) with mandatory RFC 8200 pseudo-header checksum.
// Per RFC 8200 Section 8.1, a computed checksum of 0x0000 is transmitted as 0xFFFF.
// Returns total UDPv6 byte length (8 + dataLen), or negative KERR_*.
export function udp6BuildPacket(
  bufPtr: usize,
  cap: i32,
  srcIp6Ptr: usize,
  dstIp6Ptr: usize,
  srcPort: u16,
  dstPort: u16,
  dataPtr: usize,
  dataLen: i32
): i32 {
  if (bufPtr == 0 || srcIp6Ptr == 0 || dstIp6Ptr == 0 || dataLen < 0) return KERR_INVAL;
  if (dataLen > 0 && dataPtr == 0) return KERR_INVAL;
  let udpLen: i32 = UDP6_HDR_LEN + dataLen;
  if (udpLen > 65535) return KERR_INVAL;
  if (cap < udpLen) return KERR_NOSPC;

  putBe16(bufPtr, 0, srcPort as i32);
  putBe16(bufPtr, 2, dstPort as i32);
  putBe16(bufPtr, 4, udpLen);
  putBe16(bufPtr, 6, 0);
  if (dataLen > 0) {
    copyBytes(bufPtr + (UDP6_HDR_LEN as usize), dataPtr, dataLen);
  }

  let csum: u16 = ipv6PseudoChecksum(srcIp6Ptr, dstIp6Ptr, IPV6_NEXT_UDP, bufPtr, udpLen);
  if (csum == (0 as u16)) {
    csum = 0xFFFF as u16;
  }
  putBe16(bufPtr, 6, csum as i32);
  return udpLen;
}

// Parse and verify a UDPv6 datagram against `srcIp6Ptr` and `dstIp6Ptr` using RFC 8200 pseudo-header checksum.
// Rejects zero checksum (illegal in UDPv6) and checksum mismatches.
// Writes srcPort (u16), dstPort (u16), payloadPtr (usize), and payloadLen (i32) to non-null out pointers.
// Returns KERR_OK (0) on success, or negative KERR_*.
export function udp6ParsePacket(
  bufPtr: usize,
  len: i32,
  srcIp6Ptr: usize,
  dstIp6Ptr: usize,
  outSrcPortPtr: usize,
  outDstPortPtr: usize,
  outPayloadPtrPtr: usize,
  outPayloadLenPtr: usize
): i32 {
  if (bufPtr == 0 || srcIp6Ptr == 0 || dstIp6Ptr == 0 || len < UDP6_HDR_LEN) {
    return KERR_INVAL;
  }

  let srcPort: i32 = getBe16(bufPtr, 0);
  let dstPort: i32 = getBe16(bufPtr, 2);
  let udpLen: i32 = getBe16(bufPtr, 4);
  let hdrCsum: i32 = getBe16(bufPtr, 6);

  if (udpLen < UDP6_HDR_LEN || udpLen > len) return KERR_INVAL;
  // RFC 8200 Section 8.1: IPv6 receivers MUST discard UDP packets with a 0 checksum.
  if (hdrCsum == 0) return KERR_INVAL;
  if (ipv6PseudoChecksum(srcIp6Ptr, dstIp6Ptr, IPV6_NEXT_UDP, bufPtr, udpLen) != (0 as u16)) {
    return KERR_INVAL;
  }

  let payloadLen: i32 = udpLen - UDP6_HDR_LEN;
  if (outSrcPortPtr != 0) store<u16>(outSrcPortPtr, srcPort as u16);
  if (outDstPortPtr != 0) store<u16>(outDstPortPtr, dstPort as u16);
  if (outPayloadPtrPtr != 0) store<usize>(outPayloadPtrPtr, bufPtr + (UDP6_HDR_LEN as usize));
  if (outPayloadLenPtr != 0) store<i32>(outPayloadLenPtr, payloadLen);
  return KERR_OK;
}
