// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation DHCPv4 client/server packet builders & parsers and DNSv4 A-record codec.
// Operates directly on caller-provided UDP/IPv4 payload buffers.
import {
  KERR_INVAL,
  KERR_IO,
  KERR_NOENT,
  KERR_NOSPC,
  KERR_OK,
  KERR_PERM,
  memZero,
} from "../sys/core/types";
import {
  getBe16,
  getBe32,
  putBe16,
  putBe32,
} from "./netstack";

// DHCPv4 Constants (RFC 2131 / RFC 2132)
export const DHCP_SERVER_PORT: i32 = 67;
export const DHCP_CLIENT_PORT: i32 = 68;

export const DHCP_OP_REQUEST: i32 = 1;
export const DHCP_OP_REPLY: i32 = 2;

export const DHCP_HTYPE_ETH: i32 = 1;
export const DHCP_HLEN_ETH: i32 = 6;
export const DHCP_MAGIC_COOKIE: u32 = 0x63825363 as u32;

export const DHCP_DISCOVER: i32 = 1;
export const DHCP_OFFER: i32 = 2;
export const DHCP_REQUEST: i32 = 3;
export const DHCP_DECLINE: i32 = 4;
export const DHCP_ACK: i32 = 5;
export const DHCP_NAK: i32 = 6;
export const DHCP_RELEASE: i32 = 7;

const DHCP_HDR_LEN: i32 = 240; // 236-byte BOOTP header + 4-byte magic cookie

const DHCP_OPT_PAD: i32 = 0;
const DHCP_OPT_SUBNET_MASK: i32 = 1;
const DHCP_OPT_ROUTER: i32 = 3;
const DHCP_OPT_DNS: i32 = 6;
const DHCP_OPT_REQ_IP: i32 = 50;
const DHCP_OPT_LEASE_TIME: i32 = 51;
const DHCP_OPT_MSG_TYPE: i32 = 53;
const DHCP_OPT_SERVER_ID: i32 = 54;
const DHCP_OPT_PARAM_REQ: i32 = 55;
const DHCP_OPT_END: i32 = 255;

// Parsed DHCPv4 Lease Metadata
export struct DhcpLease {
  offeredIp: u32;
  serverIp: u32;
  subnetMask: u32;
  routerIp: u32;
  dnsIp: u32;
  leaseSec: u32;
  xid: u32;
  msgType: i32;
}

// DNSv4 Constants (RFC 1035)
export const DNS_PORT: i32 = 53;
export const DNS_HDR_LEN: i32 = 12;
export const DNS_TYPE_A: u16 = 1 as u16;
export const DNS_CLASS_IN: u16 = 1 as u16;

export const DNS_FLAG_QR: i32 = 0x8000;
export const DNS_FLAG_RD: i32 = 0x0100;
export const DNS_FLAG_RA: i32 = 0x0080;

export const DNS_RCODE_OK: i32 = 0;
export const DNS_RCODE_NXDOMAIN: i32 = 3;

export struct DnsResult {
  id: u16;
  _padId: u16;
  qtype: u16;
  _padQtype: u16;
  rcode: i32;
  ipAddr: u32;
  ttl: u32;
}

function writeBootpBase(
  bufPtr: usize,
  op: i32,
  macPtr: usize,
  xid: u32,
  flags: i32,
  yiaddr: u32,
  siaddr: u32
): void {
  memZero(bufPtr, DHCP_HDR_LEN);
  store<u8>(bufPtr + (0 as usize), op as u8);
  store<u8>(bufPtr + (1 as usize), DHCP_HTYPE_ETH as u8);
  store<u8>(bufPtr + (2 as usize), DHCP_HLEN_ETH as u8);
  store<u8>(bufPtr + (3 as usize), 0 as u8);
  putBe32(bufPtr, 4, xid as i32);
  putBe16(bufPtr, 8, 0);
  putBe16(bufPtr, 10, flags);
  putBe32(bufPtr, 12, 0);
  putBe32(bufPtr, 16, yiaddr as i32);
  putBe32(bufPtr, 20, siaddr as i32);
  putBe32(bufPtr, 24, 0);
  if (macPtr != 0) {
    for (let i: i32 = 0; i < 6; i++) {
      store<u8>(bufPtr + ((28 + i) as usize), load<u8>(macPtr + (i as usize)));
    }
  }
  putBe32(bufPtr, 236, DHCP_MAGIC_COOKIE as i32);
}

function putOptU8(bufPtr: usize, off: i32, code: i32, val: i32): i32 {
  store<u8>(bufPtr + (off as usize), code as u8);
  store<u8>(bufPtr + ((off + 1) as usize), 1 as u8);
  store<u8>(bufPtr + ((off + 2) as usize), val as u8);
  return off + 3;
}

function putOptBe32(bufPtr: usize, off: i32, code: i32, val: u32): i32 {
  store<u8>(bufPtr + (off as usize), code as u8);
  store<u8>(bufPtr + ((off + 1) as usize), 4 as u8);
  putBe32(bufPtr, off + 2, val as i32);
  return off + 6;
}

function putOptParamReqList(bufPtr: usize, off: i32): i32 {
  store<u8>(bufPtr + (off as usize), DHCP_OPT_PARAM_REQ as u8);
  store<u8>(bufPtr + ((off + 1) as usize), 4 as u8);
  store<u8>(bufPtr + ((off + 2) as usize), DHCP_OPT_SUBNET_MASK as u8);
  store<u8>(bufPtr + ((off + 3) as usize), DHCP_OPT_ROUTER as u8);
  store<u8>(bufPtr + ((off + 4) as usize), DHCP_OPT_DNS as u8);
  store<u8>(bufPtr + ((off + 5) as usize), DHCP_OPT_LEASE_TIME as u8);
  return off + 6;
}

// Build a DHCPv4 DISCOVER message into `bufPtr` (requires >= 250 bytes).
export function dhcpBuildDiscover(bufPtr: usize, bufCap: i32, macPtr: usize, xid: u32): i32 {
  if (bufPtr == 0 || macPtr == 0) return KERR_INVAL;
  if (bufCap < DHCP_HDR_LEN + 10) return KERR_NOSPC;

  writeBootpBase(bufPtr, DHCP_OP_REQUEST, macPtr, xid, 0x8000, 0 as u32, 0 as u32);
  let off: i32 = DHCP_HDR_LEN;
  off = putOptU8(bufPtr, off, DHCP_OPT_MSG_TYPE, DHCP_DISCOVER);
  off = putOptParamReqList(bufPtr, off);
  store<u8>(bufPtr + (off as usize), DHCP_OPT_END as u8);
  return off + 1;
}

function dhcpBuildReply(
  bufPtr: usize,
  bufCap: i32,
  macPtr: usize,
  xid: u32,
  msgType: i32,
  yiaddr: u32,
  siaddr: u32,
  mask: u32,
  router: u32,
  dns: u32,
  leaseSec: u32
): i32 {
  if (bufPtr == 0 || macPtr == 0) return KERR_INVAL;
  let need: i32 = DHCP_HDR_LEN + 3 + 6 + 6 + 1; // msgType + serverId + lease + END
  if (mask != (0 as u32)) need += 6;
  if (router != (0 as u32)) need += 6;
  if (dns != (0 as u32)) need += 6;
  if (bufCap < need) return KERR_NOSPC;

  writeBootpBase(bufPtr, DHCP_OP_REPLY, macPtr, xid, 0x8000, yiaddr, siaddr);
  let off: i32 = DHCP_HDR_LEN;
  off = putOptU8(bufPtr, off, DHCP_OPT_MSG_TYPE, msgType);
  off = putOptBe32(bufPtr, off, DHCP_OPT_SERVER_ID, siaddr);
  if (mask != (0 as u32)) off = putOptBe32(bufPtr, off, DHCP_OPT_SUBNET_MASK, mask);
  if (router != (0 as u32)) off = putOptBe32(bufPtr, off, DHCP_OPT_ROUTER, router);
  if (dns != (0 as u32)) off = putOptBe32(bufPtr, off, DHCP_OPT_DNS, dns);
  off = putOptBe32(bufPtr, off, DHCP_OPT_LEASE_TIME, leaseSec);
  store<u8>(bufPtr + (off as usize), DHCP_OPT_END as u8);
  return off + 1;
}

// Build a DHCPv4 OFFER message into `bufPtr`.
export function dhcpBuildOffer(
  bufPtr: usize,
  bufCap: i32,
  macPtr: usize,
  xid: u32,
  yiaddr: u32,
  siaddr: u32,
  mask: u32,
  router: u32,
  dns: u32,
  leaseSec: u32
): i32 {
  return dhcpBuildReply(bufPtr, bufCap, macPtr, xid, DHCP_OFFER, yiaddr, siaddr, mask, router, dns, leaseSec);
}

// Build a DHCPv4 ACK message into `bufPtr`.
export function dhcpBuildAck(
  bufPtr: usize,
  bufCap: i32,
  macPtr: usize,
  xid: u32,
  yiaddr: u32,
  siaddr: u32,
  mask: u32,
  router: u32,
  dns: u32,
  leaseSec: u32
): i32 {
  return dhcpBuildReply(bufPtr, bufCap, macPtr, xid, DHCP_ACK, yiaddr, siaddr, mask, router, dns, leaseSec);
}

// Build a DHCPv4 REQUEST message into `bufPtr` (requires >= 262 bytes).
export function dhcpBuildRequest(
  bufPtr: usize,
  bufCap: i32,
  macPtr: usize,
  xid: u32,
  reqIp: u32,
  serverIp: u32
): i32 {
  if (bufPtr == 0 || macPtr == 0) return KERR_INVAL;
  if (bufCap < DHCP_HDR_LEN + 22) return KERR_NOSPC;

  writeBootpBase(bufPtr, DHCP_OP_REQUEST, macPtr, xid, 0x8000, 0 as u32, 0 as u32);
  let off: i32 = DHCP_HDR_LEN;
  off = putOptU8(bufPtr, off, DHCP_OPT_MSG_TYPE, DHCP_REQUEST);
  off = putOptBe32(bufPtr, off, DHCP_OPT_REQ_IP, reqIp);
  off = putOptBe32(bufPtr, off, DHCP_OPT_SERVER_ID, serverIp);
  off = putOptParamReqList(bufPtr, off);
  store<u8>(bufPtr + (off as usize), DHCP_OPT_END as u8);
  return off + 1;
}

function dhcpParseReply(
  bufPtr: usize,
  len: i32,
  xid: u32,
  expectedMsgType: i32,
  leaseOutPtr: usize
): i32 {
  if (bufPtr == 0 || leaseOutPtr == 0 || len < DHCP_HDR_LEN) return KERR_INVAL;
  if ((load<u8>(bufPtr + (0 as usize)) as i32) != DHCP_OP_REPLY) return KERR_INVAL;
  if ((getBe32(bufPtr, 4) as u32) != xid) return KERR_INVAL;
  if ((getBe32(bufPtr, 236) as u32) != DHCP_MAGIC_COOKIE) return KERR_INVAL;

  memZero(leaseOutPtr, sizeof(DhcpLease));
  let lease: DhcpLease = changetype<DhcpLease>(leaseOutPtr);
  lease.offeredIp = getBe32(bufPtr, 16) as u32;
  lease.serverIp = getBe32(bufPtr, 20) as u32;
  lease.xid = xid;

  let off: i32 = DHCP_HDR_LEN;
  while (off < len) {
    let code: i32 = load<u8>(bufPtr + (off as usize)) as i32;
    off += 1;
    if (code == DHCP_OPT_PAD) continue;
    if (code == DHCP_OPT_END) break;
    if (off >= len) return KERR_INVAL;
    let optLen: i32 = load<u8>(bufPtr + (off as usize)) as i32;
    off += 1;
    if (off + optLen > len) return KERR_INVAL;

    if (code == DHCP_OPT_MSG_TYPE && optLen >= 1) {
      lease.msgType = load<u8>(bufPtr + (off as usize)) as i32;
    } else if (code == DHCP_OPT_SUBNET_MASK && optLen >= 4) {
      lease.subnetMask = getBe32(bufPtr, off) as u32;
    } else if (code == DHCP_OPT_ROUTER && optLen >= 4) {
      lease.routerIp = getBe32(bufPtr, off) as u32;
    } else if (code == DHCP_OPT_DNS && optLen >= 4) {
      lease.dnsIp = getBe32(bufPtr, off) as u32;
    } else if (code == DHCP_OPT_LEASE_TIME && optLen >= 4) {
      lease.leaseSec = getBe32(bufPtr, off) as u32;
    } else if (code == DHCP_OPT_SERVER_ID && optLen >= 4) {
      lease.serverIp = getBe32(bufPtr, off) as u32;
    }

    off += optLen;
  }

  if (lease.msgType == DHCP_NAK) return KERR_PERM;
  if (lease.msgType != expectedMsgType) return KERR_INVAL;
  return KERR_OK;
}

// Parse a DHCPv4 OFFER packet matching `xid` into `DhcpLease`.
export function dhcpParseOffer(bufPtr: usize, len: i32, xid: u32, leaseOutPtr: usize): i32 {
  return dhcpParseReply(bufPtr, len, xid, DHCP_OFFER, leaseOutPtr);
}

// Parse a DHCPv4 ACK packet matching `xid` into `DhcpLease`.
export function dhcpParseAck(bufPtr: usize, len: i32, xid: u32, leaseOutPtr: usize): i32 {
  return dhcpParseReply(bufPtr, len, xid, DHCP_ACK, leaseOutPtr);
}

// Encode a dotted domain name (e.g. "example.com") into DNS wire format.
// Returns encoded byte length (including trailing 0), or negative KERR_*.
export function dnsEncodeName(outPtr: usize, outCap: i32, namePtr: usize, nameLen: i32): i32 {
  if (outPtr == 0 || namePtr == 0 || nameLen <= 0) return KERR_INVAL;
  if (outCap < 2) return KERR_NOSPC;

  let effectiveLen: i32 = nameLen;
  if ((load<u8>(namePtr + ((effectiveLen - 1) as usize)) as i32) == 46) {
    effectiveLen -= 1;
  }
  if (effectiveLen <= 0 || effectiveLen > 253) return KERR_INVAL;

  let outOff: i32 = 0;
  let lblStart: i32 = 0;
  let i: i32 = 0;

  while (i <= effectiveLen) {
    let atEnd: bool = i == effectiveLen;
    let ch: i32 = atEnd ? 46 : (load<u8>(namePtr + (i as usize)) as i32);
    if (ch == 46) {
      let lblLen: i32 = i - lblStart;
      if (lblLen <= 0 || lblLen > 63) return KERR_INVAL;
      if (outOff + 1 + lblLen + 1 > outCap || outOff + 1 + lblLen + 1 > 255) return KERR_NOSPC;
      store<u8>(outPtr + (outOff as usize), lblLen as u8);
      outOff += 1;
      for (let j: i32 = 0; j < lblLen; j++) {
        store<u8>(outPtr + ((outOff + j) as usize), load<u8>(namePtr + ((lblStart + j) as usize)));
      }
      outOff += lblLen;
      lblStart = i + 1;
    }
    i += 1;
  }

  if (outOff >= outCap) return KERR_NOSPC;
  store<u8>(outPtr + (outOff as usize), 0 as u8);
  return outOff + 1;
}

// Skip a DNS wire-format name starting at `off`, handling label sequences and 0xC0 compression pointers.
// Returns the byte offset immediately after the name, or negative KERR_*.
function dnsSkipName(bufPtr: usize, len: i32, startOff: i32): i32 {
  let off: i32 = startOff;
  let steps: i32 = 0;
  while (off < len && steps < 128) {
    let b: i32 = load<u8>(bufPtr + (off as usize)) as i32;
    if (b == 0) {
      return off + 1;
    }
    if ((b & 0xC0) == 0xC0) {
      if (off + 2 > len) return KERR_INVAL;
      return off + 2;
    }
    if ((b & 0xC0) != 0) return KERR_INVAL;
    if (b > 63 || off + 1 + b > len) return KERR_INVAL;
    off += 1 + b;
    steps += 1;
  }
  return KERR_INVAL;
}

// Build a DNSv4 A-record standard query packet into `bufPtr`.
export function dnsBuildQueryA(
  bufPtr: usize,
  bufCap: i32,
  id: u16,
  namePtr: usize,
  nameLen: i32
): i32 {
  if (bufPtr == 0 || namePtr == 0 || nameLen <= 0) return KERR_INVAL;
  if (bufCap < DNS_HDR_LEN + 6) return KERR_NOSPC;

  memZero(bufPtr, DNS_HDR_LEN);
  putBe16(bufPtr, 0, id as i32);
  putBe16(bufPtr, 2, DNS_FLAG_RD);
  putBe16(bufPtr, 4, 1); // QDCOUNT = 1

  let qnameLen: i32 = dnsEncodeName(
    bufPtr + (DNS_HDR_LEN as usize),
    bufCap - DNS_HDR_LEN - 4,
    namePtr,
    nameLen
  );
  if (qnameLen < 0) return qnameLen;

  let off: i32 = DNS_HDR_LEN + qnameLen;
  if (off + 4 > bufCap) return KERR_NOSPC;
  putBe16(bufPtr, off, DNS_TYPE_A as i32);
  putBe16(bufPtr, off + 2, DNS_CLASS_IN as i32);
  return off + 4;
}

// Build a DNSv4 A-record response packet with compressed answer name pointer (`0xC00C`).
export function dnsBuildResponseA(
  bufPtr: usize,
  bufCap: i32,
  id: u16,
  namePtr: usize,
  nameLen: i32,
  ipAddr: u32,
  ttl: u32
): i32 {
  if (bufPtr == 0 || namePtr == 0 || nameLen <= 0) return KERR_INVAL;
  if (bufCap < DNS_HDR_LEN + 22) return KERR_NOSPC;

  memZero(bufPtr, DNS_HDR_LEN);
  putBe16(bufPtr, 0, id as i32);
  putBe16(bufPtr, 2, DNS_FLAG_QR | DNS_FLAG_RD | DNS_FLAG_RA);
  putBe16(bufPtr, 4, 1); // QDCOUNT = 1
  putBe16(bufPtr, 6, 1); // ANCOUNT = 1

  let qnameLen: i32 = dnsEncodeName(
    bufPtr + (DNS_HDR_LEN as usize),
    bufCap - DNS_HDR_LEN - 20,
    namePtr,
    nameLen
  );
  if (qnameLen < 0) return qnameLen;

  let off: i32 = DNS_HDR_LEN + qnameLen;
  if (off + 20 > bufCap) return KERR_NOSPC;

  // Question QTYPE=A, QCLASS=IN
  putBe16(bufPtr, off, DNS_TYPE_A as i32);
  putBe16(bufPtr, off + 2, DNS_CLASS_IN as i32);
  off += 4;

  // Answer RR: pointer 0xC00C to question QNAME at offset 12
  putBe16(bufPtr, off, 0xC00C);
  putBe16(bufPtr, off + 2, DNS_TYPE_A as i32);
  putBe16(bufPtr, off + 4, DNS_CLASS_IN as i32);
  putBe32(bufPtr, off + 6, ttl as i32);
  putBe16(bufPtr, off + 10, 4);
  putBe32(bufPtr, off + 12, ipAddr as i32);
  return off + 16;
}

// Parse a DNSv4 response packet, skipping question names and extracting the first A-record IPv4 + TTL.
export function dnsParseResponseA(
  bufPtr: usize,
  len: i32,
  expectedId: u16,
  resOutPtr: usize
): i32 {
  if (bufPtr == 0 || resOutPtr == 0 || len < DNS_HDR_LEN) return KERR_INVAL;

  let id: u16 = getBe16(bufPtr, 0) as u16;
  if (id != expectedId) return KERR_INVAL;

  let flags: i32 = getBe16(bufPtr, 2);
  if ((flags & DNS_FLAG_QR) == 0) return KERR_INVAL;

  let rcode: i32 = flags & 0x0F;
  let qdCount: i32 = getBe16(bufPtr, 4);
  let anCount: i32 = getBe16(bufPtr, 6);

  memZero(resOutPtr, sizeof(DnsResult));
  let res: DnsResult = changetype<DnsResult>(resOutPtr);
  res.id = id;
  res.rcode = rcode;

  let off: i32 = DNS_HDR_LEN;
  for (let q: i32 = 0; q < qdCount; q++) {
    let nextOff: i32 = dnsSkipName(bufPtr, len, off);
    if (nextOff < 0 || nextOff + 4 > len) return KERR_INVAL;
    if (q == 0) {
      res.qtype = getBe16(bufPtr, nextOff) as u16;
    }
    off = nextOff + 4;
  }

  if (rcode != DNS_RCODE_OK) {
    return rcode == DNS_RCODE_NXDOMAIN ? KERR_NOENT : KERR_IO;
  }

  for (let a: i32 = 0; a < anCount; a++) {
    let nextOff: i32 = dnsSkipName(bufPtr, len, off);
    if (nextOff < 0 || nextOff + 10 > len) return KERR_INVAL;

    let rtype: i32 = getBe16(bufPtr, nextOff);
    let rclass: i32 = getBe16(bufPtr, nextOff + 2);
    let rttl: u32 = getBe32(bufPtr, nextOff + 4) as u32;
    let rdlen: i32 = getBe16(bufPtr, nextOff + 8);
    let rdataOff: i32 = nextOff + 10;
    if (rdataOff + rdlen > len) return KERR_INVAL;

    if (rtype == (DNS_TYPE_A as i32) && rclass == (DNS_CLASS_IN as i32) && rdlen == 4) {
      res.qtype = DNS_TYPE_A;
      res.ipAddr = getBe32(bufPtr, rdataOff) as u32;
      res.ttl = rttl;
      return KERR_OK;
    }

    off = rdataOff + rdlen;
  }

  return KERR_NOENT;
}
