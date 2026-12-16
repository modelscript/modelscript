// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 6 Microkernel Integration Test Suite.
// Compiles & executes cleanly on dist/msx.wasm AND dist/arch_wasm.wasm.
// Verifies:
//   1. 64-bit integer literals (intVal64): >32-bit hex/shift/sign-extension checks
//   2. simplefs_wal.ms: format, begin/log/commit/checkpoint, crash recovery replay, active rollback, corrupt checksum -> KERR_INVAL
//   3. icmp_ipv6.ms: ICMPv4 echo build/parse/reply, IPv6 header build/parse, ICMPv6 echo & NDP NS, UDPv6 build/parse/checksum rejection
//   4. tls13.ms: FIPS 180-4 SHA-256("abc"), RFC 4231 HMAC-SHA-256, RFC 5869 HKDF, ChaCha20-Poly1305 AEAD, TLS 1.3 handshake + bidirectional AppData + tamper rejection

import { host_print, stdAlloc, stdArenaInit } from "../std/alloc/arena";
import {
  KERR_INVAL,
  KERR_OK,
  KERR_PERM,
  memCopy,
  memZero,
} from "../std/sys/core/types";
import {
  SFS_BLK_READ,
  SFS_BLK_SIZE,
  SFS_BLK_WRITE,
  SfsBlkReq,
} from "../std/fs/simplefs";
import {
  WAL_MAGIC,
  WAL_STATE_ACTIVE,
  WAL_STATE_COMMITTED,
  WAL_STATE_EMPTY,
  WAL_VERSION,
  WalHeader,
  walBeginTx,
  walCheckpoint,
  walCommitTx,
  walFormat,
  walInitAt,
  walLogBlock,
  walRecover,
  walRequiredBytes,
} from "../std/fs/simplefs_wal";
import { getBe16 } from "../std/net/netstack";
import {
  ICMP_ECHO_REPLY,
  ICMP_ECHO_REQUEST,
  ICMP_HDR_LEN,
  ICMPV6_ECHO_REQUEST,
  ICMPV6_NEIGHBOR_SOL,
  IPV6_HDR_LEN,
  IPV6_NEXT_ICMPV6,
  UDP6_HDR_LEN,
  icmpBuildEchoRequest,
  icmpHandleEchoRequest,
  icmpParseEcho,
  icmpv6BuildEchoRequest,
  icmpv6BuildNeighborSol,
  ipv6AddrEq,
  ipv6AddrSetBe32,
  ipv6BuildHeader,
  ipv6ParseHeader,
  ipv6PseudoChecksum,
  udp6BuildPacket,
  udp6ParsePacket,
} from "../std/net/icmp_ipv6";
import {
  TLS_STATE_ESTABLISHED,
  Tls13Session,
  chacha20Poly1305Open,
  chacha20Poly1305Seal,
  hkdfExpandLabel,
  hkdfExtract,
  hmacSha256,
  sha256,
  tls13BuildClientHello,
  tls13BuildServerHello,
  tls13DecryptAppData,
  tls13DeriveTrafficKeys,
  tls13EncryptAppData,
  tls13InitAt,
  tls13ProcessClientHello,
  tls13ProcessServerHello,
  tls13RequiredBytes,
} from "../std/net/tls13";

function w6Log(msg: ptr<u8>, len: i32): void {
  host_print(msg as usize, len);
  let nl: usize = stdAlloc(4);
  store<u8>(nl, 10 as u8);
  host_print(nl, 1);
}

function failStep(code: i32): i32 {
  let buf: usize = stdAlloc(16);
  store<u8>(buf + 0, 70 as u8);
  store<u8>(buf + 1, 65 as u8);
  store<u8>(buf + 2, 73 as u8);
  store<u8>(buf + 3, 76 as u8);
  store<u8>(buf + 4, 32 as u8);
  store<u8>(buf + 5, (48 + ((code / 100) % 10)) as u8);
  store<u8>(buf + 6, (48 + ((code / 10) % 10)) as u8);
  store<u8>(buf + 7, (48 + (code % 10)) as u8);
  store<u8>(buf + 8, 10 as u8);
  host_print(buf, 9);
  return code;
}

function bytesEq(a: usize, b: usize, len: i32): bool {
  for (let i: i32 = 0; i < len; i++) {
    if (load<u8>(a + (i as usize)) != load<u8>(b + (i as usize))) return false;
  }
  return true;
}

function setHexByte(buf: usize, idx: i32, val: i32): void {
  store<u8>(buf + (idx as usize), (val & 0xFF) as u8);
}

// --- 1) 64-bit Integer Literals (intVal64) ---
function testIntVal64(): i32 {
  let mask32: i64 = 0xFFFFFFFF as i64;
  let shiftedMask: i64 = ((1 as i64) << (32 as i64)) - (1 as i64);
  if (mask32 != shiftedMask) return failStep(101);
  if ((0xFFFFFFFF as i64) != (((1 as i64) << (32 as i64)) - (1 as i64))) return failStep(102);

  let bigHex: i64 = 0x123456789ABCDEF as i64;
  if ((bigHex >> (32 as i64)) != (0x1234567 as i64)) return failStep(103);
  if (((0x123456789ABCDEF as i64) >> (32 as i64)) != (0x1234567 as i64)) return failStep(104);
  if ((bigHex & mask32) != (0x89ABCDEF as i64)) return failStep(105);

  if ((-1 as i64) == (0xFFFFFFFF as i64)) return failStep(106);
  if (!((-1 as i64) != (0xFFFFFFFF as i64))) return failStep(107);
  if ((-1 as i64) >= (0 as i64) || (0xFFFFFFFF as i64) <= (0 as i64)) return failStep(108);

  w6Log("WAVE6-INT64 OK" as ptr<u8>, 14);
  return 0;
}

// --- 2) SimpleFS Write-Ahead Journal (simplefs_wal.ms) ---
struct W6RamDisk {
  basePtr: usize;
  totalBlocks: u32;
}

function w6RamBlkOp(reqPtr: usize): i32 {
  if (reqPtr == 0) return KERR_INVAL;
  let req: SfsBlkReq = changetype<SfsBlkReq>(reqPtr);
  if (req.devCtx == 0 || req.bufPtr == 0 || req.count <= 0) return KERR_INVAL;
  let disk: W6RamDisk = changetype<W6RamDisk>(req.devCtx);
  if (req.lba + (req.count as u32) > disk.totalBlocks) return KERR_INVAL;
  let diskOff: usize = disk.basePtr + ((req.lba as usize) * (SFS_BLK_SIZE as usize));
  let bytes: i32 = req.count * SFS_BLK_SIZE;
  if (req.op == SFS_BLK_READ) {
    memCopy(req.bufPtr, diskOff, bytes);
    return KERR_OK;
  }
  if (req.op == SFS_BLK_WRITE) {
    memCopy(diskOff, req.bufPtr, bytes);
    return KERR_OK;
  }
  return KERR_INVAL;
}

function diskLbaPtr(diskMem: usize, lba: u32): usize {
  return diskMem + ((lba as usize) * (SFS_BLK_SIZE as usize));
}

function testSimpleFsWal(): i32 {
  let totalBlocks: u32 = 48 as u32;
  let diskPtr: usize = stdAlloc(sizeof(W6RamDisk));
  let diskMem: usize = stdAlloc((totalBlocks as i32) * SFS_BLK_SIZE);
  memZero(diskMem, (totalBlocks as i32) * SFS_BLK_SIZE);
  let disk: W6RamDisk = changetype<W6RamDisk>(diskPtr);
  disk.basePtr = diskMem;
  disk.totalBlocks = totalBlocks;

  let blkFn: usize = fnAddr(w6RamBlkOp);
  let journalLba: u32 = 4 as u32;
  let targetLba1: u32 = 30 as u32;
  let targetLba2: u32 = 31 as u32;
  let targetLba3: u32 = 32 as u32;

  let walBytes: i32 = walRequiredBytes() as i32;
  let walMem1: usize = stdAlloc(walBytes);
  if (walInitAt(walMem1, blkFn, diskPtr, journalLba) != KERR_OK) return failStep(201);
  if (walFormat(walMem1) != KERR_OK) return failStep(202);

  let hdrOnDisk: WalHeader = changetype<WalHeader>(diskLbaPtr(diskMem, journalLba));
  if (hdrOnDisk.magic != WAL_MAGIC || hdrOnDisk.version != WAL_VERSION || hdrOnDisk.state != WAL_STATE_EMPTY) {
    return failStep(203);
  }

  let blk1: usize = stdAlloc(SFS_BLK_SIZE);
  let blk2: usize = stdAlloc(SFS_BLK_SIZE);
  for (let i: i32 = 0; i < SFS_BLK_SIZE; i++) {
    store<u8>(blk1 + (i as usize), ((i * 3 + 11) & 0xFF) as u8);
    store<u8>(blk2 + (i as usize), ((i ^ 0x5C) & 0xFF) as u8);
  }

  // Normal transaction: begin -> log -> commit -> checkpoint
  if (walBeginTx(walMem1) != KERR_OK) return failStep(204);
  if (hdrOnDisk.state != WAL_STATE_ACTIVE) return failStep(205);
  if (walLogBlock(walMem1, targetLba1, blk1) != KERR_OK) return failStep(206);
  if (walLogBlock(walMem1, targetLba2, blk2) != KERR_OK) return failStep(207);
  if (walCommitTx(walMem1) != KERR_OK) return failStep(208);
  if (hdrOnDisk.state != WAL_STATE_COMMITTED) return failStep(209);

  // Target LBAs must still be zero before checkpoint
  if (load<u8>(diskLbaPtr(diskMem, targetLba1)) != (0 as u8)) return failStep(210);
  if (walCheckpoint(walMem1) != KERR_OK) return failStep(211);
  if (hdrOnDisk.state != WAL_STATE_EMPTY) return failStep(212);
  if (!bytesEq(diskLbaPtr(diskMem, targetLba1), blk1, SFS_BLK_SIZE)) return failStep(213);
  if (!bytesEq(diskLbaPtr(diskMem, targetLba2), blk2, SFS_BLK_SIZE)) return failStep(214);

  // Crash before checkpoint: begin -> log -> commit -> drop handle -> fresh walInitAt + walRecover
  let blk1Crash: usize = stdAlloc(SFS_BLK_SIZE);
  let blk2Crash: usize = stdAlloc(SFS_BLK_SIZE);
  for (let i: i32 = 0; i < SFS_BLK_SIZE; i++) {
    store<u8>(blk1Crash + (i as usize), ((i * 7 + 3) & 0xFF) as u8);
    store<u8>(blk2Crash + (i as usize), ((i ^ 0xA3) & 0xFF) as u8);
  }

  if (walBeginTx(walMem1) != KERR_OK) return failStep(215);
  if (walLogBlock(walMem1, targetLba1, blk1Crash) != KERR_OK) return failStep(216);
  if (walLogBlock(walMem1, targetLba2, blk2Crash) != KERR_OK) return failStep(217);
  if (walCommitTx(walMem1) != KERR_OK) return failStep(218);

  // Pre-recovery target LBAs still hold old committed contents
  if (!bytesEq(diskLbaPtr(diskMem, targetLba1), blk1, SFS_BLK_SIZE)) return failStep(219);

  let walMem2: usize = stdAlloc(walBytes);
  if (walInitAt(walMem2, blkFn, diskPtr, journalLba) != KERR_OK) return failStep(220);
  let replayed: i32 = walRecover(walMem2);
  if (replayed != 2) return failStep(221);
  if (!bytesEq(diskLbaPtr(diskMem, targetLba1), blk1Crash, SFS_BLK_SIZE)) return failStep(222);
  if (!bytesEq(diskLbaPtr(diskMem, targetLba2), blk2Crash, SFS_BLK_SIZE)) return failStep(223);
  if (hdrOnDisk.state != WAL_STATE_EMPTY) return failStep(224);

  // Uncommitted WAL_STATE_ACTIVE rollback: returns 0 without clobbering target LBA3
  let lba3Ptr: usize = diskLbaPtr(diskMem, targetLba3);
  for (let i: i32 = 0; i < SFS_BLK_SIZE; i++) {
    store<u8>(lba3Ptr + (i as usize), 0x5A as u8);
  }
  let dirtyBlk: usize = stdAlloc(SFS_BLK_SIZE);
  for (let i: i32 = 0; i < SFS_BLK_SIZE; i++) {
    store<u8>(dirtyBlk + (i as usize), 0xE7 as u8);
  }

  if (walBeginTx(walMem2) != KERR_OK) return failStep(225);
  if (walLogBlock(walMem2, targetLba3, dirtyBlk) != KERR_OK) return failStep(226);
  if (hdrOnDisk.state != WAL_STATE_ACTIVE) return failStep(227);

  let walMem3: usize = stdAlloc(walBytes);
  if (walInitAt(walMem3, blkFn, diskPtr, journalLba) != KERR_OK) return failStep(228);
  let rollbackRc: i32 = walRecover(walMem3);
  if (rollbackRc != 0) return failStep(229);
  if (hdrOnDisk.state != WAL_STATE_EMPTY) return failStep(230);
  for (let i: i32 = 0; i < SFS_BLK_SIZE; i++) {
    if (load<u8>(lba3Ptr + (i as usize)) != (0x5A as u8)) return failStep(231);
  }

  // Corrupt checksum on committed tx -> KERR_INVAL without modifying target LBA3
  if (walBeginTx(walMem3) != KERR_OK) return failStep(232);
  if (walLogBlock(walMem3, targetLba3, dirtyBlk) != KERR_OK) return failStep(233);
  if (walCommitTx(walMem3) != KERR_OK) return failStep(234);

  let hdrDiskPtr: usize = diskLbaPtr(diskMem, journalLba);
  store<u8>(hdrDiskPtr + (20 as usize), (load<u8>(hdrDiskPtr + (20 as usize)) ^ (0xFF as u8)) as u8);

  let walMem4: usize = stdAlloc(walBytes);
  if (walInitAt(walMem4, blkFn, diskPtr, journalLba) != KERR_OK) return failStep(235);
  if (walRecover(walMem4) != KERR_INVAL) return failStep(236);
  for (let i: i32 = 0; i < SFS_BLK_SIZE; i++) {
    if (load<u8>(lba3Ptr + (i as usize)) != (0x5A as u8)) return failStep(237);
  }

  w6Log("WAVE6-SIMPLEFS-WAL OK" as ptr<u8>, 21);
  return 0;
}

// --- 3) ICMPv4 / IPv6 / ICMPv6 / UDPv6 (icmp_ipv6.ms) ---
function testIcmpIpv6(): i32 {
  // 3a) ICMPv4 Echo Request -> Parse -> HandleEchoRequest -> Reply
  let icmpReq: usize = stdAlloc(128);
  let icmpRep: usize = stdAlloc(128);
  let pingPay: ptr<u8> = "PING-V4-OK" as ptr<u8>;
  let pingLen: i32 = 10;

  let reqLen: i32 = icmpBuildEchoRequest(icmpReq, 128, 0x1234 as u16, 7 as u16, pingPay as usize, pingLen);
  if (reqLen != ICMP_HDR_LEN + pingLen) return failStep(301);

  let outTypePtr: usize = stdAlloc(4);
  let outIdPtr: usize = stdAlloc(4);
  let outSeqPtr: usize = stdAlloc(4);
  let parsedPayLen: i32 = icmpParseEcho(icmpReq, reqLen, outTypePtr, outIdPtr, outSeqPtr);
  if (
    parsedPayLen != pingLen ||
    load<i32>(outTypePtr) != ICMP_ECHO_REQUEST ||
    (load<u16>(outIdPtr) as i32) != 0x1234 ||
    (load<u16>(outSeqPtr) as i32) != 7
  ) {
    return failStep(302);
  }

  // Corrupt byte -> checksum rejection
  store<u8>(icmpReq + 10, (load<u8>(icmpReq + 10) ^ (0x55 as u8)) as u8);
  if (icmpParseEcho(icmpReq, reqLen, outTypePtr, outIdPtr, outSeqPtr) != KERR_INVAL) return failStep(303);
  store<u8>(icmpReq + 10, (load<u8>(icmpReq + 10) ^ (0x55 as u8)) as u8);

  let repLen: i32 = icmpHandleEchoRequest(icmpReq, reqLen, icmpRep, 128);
  if (repLen != reqLen) return failStep(304);
  if (icmpParseEcho(icmpRep, repLen, outTypePtr, outIdPtr, outSeqPtr) != pingLen) return failStep(305);
  if (
    load<i32>(outTypePtr) != ICMP_ECHO_REPLY ||
    (load<u16>(outIdPtr) as i32) != 0x1234 ||
    (load<u16>(outSeqPtr) as i32) != 7
  ) {
    return failStep(306);
  }
  if (!bytesEq(icmpRep + (ICMP_HDR_LEN as usize), pingPay as usize, pingLen)) return failStep(307);

  // 3b) IPv6 Address & Header Build + Parse
  let srcIp6: usize = stdAlloc(16);
  let dstIp6: usize = stdAlloc(16);
  let outSrcIp6: usize = stdAlloc(16);
  let outDstIp6: usize = stdAlloc(16);
  ipv6AddrSetBe32(srcIp6, 0xFE800000 as u32, 0 as u32, 0 as u32, 1 as u32);
  ipv6AddrSetBe32(dstIp6, 0xFE800000 as u32, 0 as u32, 0 as u32, 2 as u32);
  if (!ipv6AddrEq(srcIp6, srcIp6) || ipv6AddrEq(srcIp6, dstIp6)) return failStep(308);

  let ip6Pkt: usize = stdAlloc(128);
  memZero(ip6Pkt, 128);
  if (ipv6BuildHeader(ip6Pkt, 128, 32, IPV6_NEXT_ICMPV6, 64, srcIp6, dstIp6) != IPV6_HDR_LEN) {
    return failStep(309);
  }
  let outPayLenPtr: usize = stdAlloc(4);
  let outNextHdrPtr: usize = stdAlloc(4);
  if (ipv6ParseHeader(ip6Pkt, IPV6_HDR_LEN + 32, outPayLenPtr, outNextHdrPtr, outSrcIp6, outDstIp6) != KERR_OK) {
    return failStep(310);
  }
  if (
    load<i32>(outPayLenPtr) != 32 ||
    load<i32>(outNextHdrPtr) != IPV6_NEXT_ICMPV6 ||
    !ipv6AddrEq(outSrcIp6, srcIp6) ||
    !ipv6AddrEq(outDstIp6, dstIp6)
  ) {
    return failStep(311);
  }
  // Reject non-v6 header
  store<u8>(ip6Pkt, 0x45 as u8);
  if (ipv6ParseHeader(ip6Pkt, IPV6_HDR_LEN + 32, outPayLenPtr, outNextHdrPtr, outSrcIp6, outDstIp6) != KERR_INVAL) {
    return failStep(312);
  }

  // 3c) ICMPv6 Echo Request & Neighbor Solicitation
  let icmp6Buf: usize = stdAlloc(128);
  let echo6Len: i32 = icmpv6BuildEchoRequest(
    icmp6Buf,
    128,
    srcIp6,
    dstIp6,
    0xABCD as u16,
    42 as u16,
    pingPay as usize,
    pingLen
  );
  if (echo6Len != ICMP_HDR_LEN + pingLen) return failStep(313);
  if ((load<u8>(icmp6Buf) as i32) != ICMPV6_ECHO_REQUEST) return failStep(314);
  if (ipv6PseudoChecksum(srcIp6, dstIp6, IPV6_NEXT_ICMPV6, icmp6Buf, echo6Len) != (0 as u16)) {
    return failStep(315);
  }

  let macBuf: usize = stdAlloc(8);
  setHexByte(macBuf, 0, 0x52);
  setHexByte(macBuf, 1, 0x54);
  setHexByte(macBuf, 2, 0x00);
  setHexByte(macBuf, 3, 0x12);
  setHexByte(macBuf, 4, 0x34);
  setHexByte(macBuf, 5, 0x56);

  let nsBuf: usize = stdAlloc(64);
  let nsLen: i32 = icmpv6BuildNeighborSol(nsBuf, 64, srcIp6, dstIp6, dstIp6, macBuf);
  if (nsLen != 32) return failStep(316);
  if ((load<u8>(nsBuf) as i32) != ICMPV6_NEIGHBOR_SOL) return failStep(317);
  if (!ipv6AddrEq(nsBuf + 8, dstIp6)) return failStep(318);
  if ((load<u8>(nsBuf + 24) as i32) != 1 || (load<u8>(nsBuf + 25) as i32) != 1 || !bytesEq(nsBuf + 26, macBuf, 6)) {
    return failStep(319);
  }
  if (ipv6PseudoChecksum(srcIp6, dstIp6, IPV6_NEXT_ICMPV6, nsBuf, nsLen) != (0 as u16)) {
    return failStep(320);
  }

  let nsNoMacLen: i32 = icmpv6BuildNeighborSol(nsBuf, 64, srcIp6, dstIp6, dstIp6, 0 as usize);
  if (nsNoMacLen != 24) return failStep(321);
  if (ipv6PseudoChecksum(srcIp6, dstIp6, IPV6_NEXT_ICMPV6, nsBuf, nsNoMacLen) != (0 as u16)) {
    return failStep(322);
  }

  // 3d) UDPv6 Build + Parse + Checksum Rejection
  let udp6Buf: usize = stdAlloc(256);
  let udpMsg: ptr<u8> = "UDPV6-PAYLOAD" as ptr<u8>;
  let udpMsgLen: i32 = 13;
  let udp6Len: i32 = udp6BuildPacket(
    udp6Buf,
    256,
    srcIp6,
    dstIp6,
    5353 as u16,
    8443 as u16,
    udpMsg as usize,
    udpMsgLen
  );
  if (udp6Len != UDP6_HDR_LEN + udpMsgLen) return failStep(323);
  if (getBe16(udp6Buf, 6) == 0) return failStep(324);

  let outSrcPort: usize = stdAlloc(4);
  let outDstPort: usize = stdAlloc(4);
  let outPayPtr: usize = stdAlloc(8);
  let outUdpPayLen: usize = stdAlloc(4);
  if (
    udp6ParsePacket(
      udp6Buf,
      udp6Len,
      srcIp6,
      dstIp6,
      outSrcPort,
      outDstPort,
      outPayPtr,
      outUdpPayLen
    ) != KERR_OK
  ) {
    return failStep(325);
  }
  if (
    (load<u16>(outSrcPort) as i32) != 5353 ||
    (load<u16>(outDstPort) as i32) != 8443 ||
    load<i32>(outUdpPayLen) != udpMsgLen ||
    !bytesEq(load<usize>(outPayPtr), udpMsg as usize, udpMsgLen)
  ) {
    return failStep(326);
  }

  // Corrupt payload -> KERR_INVAL
  store<u8>(udp6Buf + 10, (load<u8>(udp6Buf + 10) ^ (0xFF as u8)) as u8);
  if (
    udp6ParsePacket(
      udp6Buf,
      udp6Len,
      srcIp6,
      dstIp6,
      outSrcPort,
      outDstPort,
      outPayPtr,
      outUdpPayLen
    ) != KERR_INVAL
  ) {
    return failStep(327);
  }
  store<u8>(udp6Buf + 10, (load<u8>(udp6Buf + 10) ^ (0xFF as u8)) as u8);

  // Zero checksum (illegal in UDPv6 per RFC 8200) -> KERR_INVAL
  let savedC0: u8 = load<u8>(udp6Buf + 6);
  let savedC1: u8 = load<u8>(udp6Buf + 7);
  store<u8>(udp6Buf + 6, 0 as u8);
  store<u8>(udp6Buf + 7, 0 as u8);
  if (
    udp6ParsePacket(
      udp6Buf,
      udp6Len,
      srcIp6,
      dstIp6,
      outSrcPort,
      outDstPort,
      outPayPtr,
      outUdpPayLen
    ) != KERR_INVAL
  ) {
    return failStep(328);
  }
  store<u8>(udp6Buf + 6, savedC0);
  store<u8>(udp6Buf + 7, savedC1);

  // Wrong pseudo-header src IP -> KERR_INVAL
  if (
    udp6ParsePacket(
      udp6Buf,
      udp6Len,
      dstIp6,
      dstIp6,
      outSrcPort,
      outDstPort,
      outPayPtr,
      outUdpPayLen
    ) != KERR_INVAL
  ) {
    return failStep(329);
  }

  w6Log("WAVE6-ICMP-IPV6 OK" as ptr<u8>, 18);
  return 0;
}

// --- 4) TLS 1.3 Crypto Primitives & Record Layer (tls13.ms) ---
function testTls13(): i32 {
  // 4a) FIPS 180-4 SHA-256("abc")
  let abcDigest: usize = stdAlloc(32);
  sha256("abc" as usize, 3, abcDigest);
  let expAbc: usize = stdAlloc(32);
  // ba7816bf 8f01cfea 414140de 5dae2223 b00361a3 96177a9c b410ff61 f20015ad
  setHexByte(expAbc, 0, 0xba); setHexByte(expAbc, 1, 0x78); setHexByte(expAbc, 2, 0x16); setHexByte(expAbc, 3, 0xbf);
  setHexByte(expAbc, 4, 0x8f); setHexByte(expAbc, 5, 0x01); setHexByte(expAbc, 6, 0xcf); setHexByte(expAbc, 7, 0xea);
  setHexByte(expAbc, 8, 0x41); setHexByte(expAbc, 9, 0x41); setHexByte(expAbc, 10, 0x40); setHexByte(expAbc, 11, 0xde);
  setHexByte(expAbc, 12, 0x5d); setHexByte(expAbc, 13, 0xae); setHexByte(expAbc, 14, 0x22); setHexByte(expAbc, 15, 0x23);
  setHexByte(expAbc, 16, 0xb0); setHexByte(expAbc, 17, 0x03); setHexByte(expAbc, 18, 0x61); setHexByte(expAbc, 19, 0xa3);
  setHexByte(expAbc, 20, 0x96); setHexByte(expAbc, 21, 0x17); setHexByte(expAbc, 22, 0x7a); setHexByte(expAbc, 23, 0x9c);
  setHexByte(expAbc, 24, 0xb4); setHexByte(expAbc, 25, 0x10); setHexByte(expAbc, 26, 0xff); setHexByte(expAbc, 27, 0x61);
  setHexByte(expAbc, 28, 0xf2); setHexByte(expAbc, 29, 0x00); setHexByte(expAbc, 30, 0x15); setHexByte(expAbc, 31, 0xad);
  if (!bytesEq(abcDigest, expAbc, 32)) return failStep(401);

  // 4b) RFC 4231 HMAC-SHA-256 Test Case 1
  let hmacKey: usize = stdAlloc(20);
  for (let i: i32 = 0; i < 20; i++) store<u8>(hmacKey + (i as usize), 0x0b as u8);
  let hmacOut: usize = stdAlloc(32);
  hmacSha256(hmacKey, 20, "Hi There" as usize, 8, hmacOut);
  let expHmac: usize = stdAlloc(32);
  // b0344c61 d8db3853 5ca8afce af0bf12b 881dc200 c9833da7 26e9376c 2e32cff7
  setHexByte(expHmac, 0, 0xb0); setHexByte(expHmac, 1, 0x34); setHexByte(expHmac, 2, 0x4c); setHexByte(expHmac, 3, 0x61);
  setHexByte(expHmac, 4, 0xd8); setHexByte(expHmac, 5, 0xdb); setHexByte(expHmac, 6, 0x38); setHexByte(expHmac, 7, 0x53);
  setHexByte(expHmac, 8, 0x5c); setHexByte(expHmac, 9, 0xa8); setHexByte(expHmac, 10, 0xaf); setHexByte(expHmac, 11, 0xce);
  setHexByte(expHmac, 12, 0xaf); setHexByte(expHmac, 13, 0x0b); setHexByte(expHmac, 14, 0xf1); setHexByte(expHmac, 15, 0x2b);
  setHexByte(expHmac, 16, 0x88); setHexByte(expHmac, 17, 0x1d); setHexByte(expHmac, 18, 0xc2); setHexByte(expHmac, 19, 0x00);
  setHexByte(expHmac, 20, 0xc9); setHexByte(expHmac, 21, 0x83); setHexByte(expHmac, 22, 0x3d); setHexByte(expHmac, 23, 0xa7);
  setHexByte(expHmac, 24, 0x26); setHexByte(expHmac, 25, 0xe9); setHexByte(expHmac, 26, 0x37); setHexByte(expHmac, 27, 0x6c);
  setHexByte(expHmac, 28, 0x2e); setHexByte(expHmac, 29, 0x32); setHexByte(expHmac, 30, 0xcf); setHexByte(expHmac, 31, 0xf7);
  if (!bytesEq(hmacOut, expHmac, 32)) return failStep(402);

  // 4c) RFC 5869 HKDF-Extract Test Case 1 + hkdfExpandLabel
  let hkdfSalt: usize = stdAlloc(16);
  for (let i: i32 = 0; i < 13; i++) store<u8>(hkdfSalt + (i as usize), i as u8);
  let hkdfIkm: usize = stdAlloc(24);
  for (let i: i32 = 0; i < 22; i++) store<u8>(hkdfIkm + (i as usize), 0x0b as u8);
  let hkdfPrk: usize = stdAlloc(32);
  hkdfExtract(hkdfSalt, 13, hkdfIkm, 22, hkdfPrk);
  let expPrk: usize = stdAlloc(32);
  // 07770936 2c2e32df 0ddc3f0d c47bba63 90b6c73b b50f9c31 22ec844a d7c2b3e5
  setHexByte(expPrk, 0, 0x07); setHexByte(expPrk, 1, 0x77); setHexByte(expPrk, 2, 0x09); setHexByte(expPrk, 3, 0x36);
  setHexByte(expPrk, 4, 0x2c); setHexByte(expPrk, 5, 0x2e); setHexByte(expPrk, 6, 0x32); setHexByte(expPrk, 7, 0xdf);
  setHexByte(expPrk, 8, 0x0d); setHexByte(expPrk, 9, 0xdc); setHexByte(expPrk, 10, 0x3f); setHexByte(expPrk, 11, 0x0d);
  setHexByte(expPrk, 12, 0xc4); setHexByte(expPrk, 13, 0x7b); setHexByte(expPrk, 14, 0xba); setHexByte(expPrk, 15, 0x63);
  setHexByte(expPrk, 16, 0x90); setHexByte(expPrk, 17, 0xb6); setHexByte(expPrk, 18, 0xc7); setHexByte(expPrk, 19, 0x3b);
  setHexByte(expPrk, 20, 0xb5); setHexByte(expPrk, 21, 0x0f); setHexByte(expPrk, 22, 0x9c); setHexByte(expPrk, 23, 0x31);
  setHexByte(expPrk, 24, 0x22); setHexByte(expPrk, 25, 0xec); setHexByte(expPrk, 26, 0x84); setHexByte(expPrk, 27, 0x4a);
  setHexByte(expPrk, 28, 0xd7); setHexByte(expPrk, 29, 0xc2); setHexByte(expPrk, 30, 0xb3); setHexByte(expPrk, 31, 0xe5);
  if (!bytesEq(hkdfPrk, expPrk, 32)) return failStep(403);

  let expOut1: usize = stdAlloc(48);
  let expOut2: usize = stdAlloc(48);
  let expOutIv: usize = stdAlloc(16);
  if (hkdfExpandLabel(hkdfPrk, "key" as usize, 3, 0 as usize, 0, expOut1, 42) != KERR_OK) return failStep(404);
  if (hkdfExpandLabel(hkdfPrk, "key" as usize, 3, 0 as usize, 0, expOut2, 42) != KERR_OK) return failStep(405);
  if (!bytesEq(expOut1, expOut2, 42)) return failStep(406);
  if (hkdfExpandLabel(hkdfPrk, "iv" as usize, 2, abcDigest, 32, expOutIv, 12) != KERR_OK) return failStep(407);
  if (bytesEq(expOut1, expOutIv, 12)) return failStep(408);

  // 4d) ChaCha20-Poly1305 Seal / Open + Tamper Rejection (KERR_PERM)
  let aeadKey: usize = stdAlloc(32);
  let aeadNonce: usize = stdAlloc(12);
  for (let i: i32 = 0; i < 32; i++) store<u8>(aeadKey + (i as usize), (0x80 + i) as u8);
  for (let i: i32 = 0; i < 12; i++) store<u8>(aeadNonce + (i as usize), (0x10 + i) as u8);
  let aadBuf: usize = stdAlloc(8);
  store<u8>(aadBuf + 0, 0x17 as u8);
  store<u8>(aadBuf + 1, 0x03 as u8);
  store<u8>(aadBuf + 2, 0x03 as u8);
  store<u8>(aadBuf + 3, 0x00 as u8);
  store<u8>(aadBuf + 4, 0x23 as u8);

  let ptMsg: ptr<u8> = "TLS13-AEAD-PAYLOAD" as ptr<u8>;
  let ptLen: i32 = 18;
  let ctBuf: usize = stdAlloc(32);
  let tagBuf: usize = stdAlloc(16);
  let ptOut: usize = stdAlloc(32);
  if (chacha20Poly1305Seal(aeadKey, aeadNonce, aadBuf, 5, ptMsg as usize, ptLen, ctBuf, tagBuf) != KERR_OK) {
    return failStep(409);
  }
  if (bytesEq(ctBuf, ptMsg as usize, ptLen)) return failStep(410);
  if (chacha20Poly1305Open(aeadKey, aeadNonce, aadBuf, 5, ctBuf, ptLen, tagBuf, ptOut) != KERR_OK) {
    return failStep(411);
  }
  if (!bytesEq(ptOut, ptMsg as usize, ptLen)) return failStep(412);

  // Tamper ciphertext, tag, and AAD -> all must return KERR_PERM
  store<u8>(ctBuf + 3, (load<u8>(ctBuf + 3) ^ (1 as u8)) as u8);
  if (chacha20Poly1305Open(aeadKey, aeadNonce, aadBuf, 5, ctBuf, ptLen, tagBuf, ptOut) != KERR_PERM) {
    return failStep(413);
  }
  store<u8>(ctBuf + 3, (load<u8>(ctBuf + 3) ^ (1 as u8)) as u8);

  store<u8>(tagBuf + 15, (load<u8>(tagBuf + 15) ^ (1 as u8)) as u8);
  if (chacha20Poly1305Open(aeadKey, aeadNonce, aadBuf, 5, ctBuf, ptLen, tagBuf, ptOut) != KERR_PERM) {
    return failStep(414);
  }
  store<u8>(tagBuf + 15, (load<u8>(tagBuf + 15) ^ (1 as u8)) as u8);

  store<u8>(aadBuf + 0, (load<u8>(aadBuf + 0) ^ (1 as u8)) as u8);
  if (chacha20Poly1305Open(aeadKey, aeadNonce, aadBuf, 5, ctBuf, ptLen, tagBuf, ptOut) != KERR_PERM) {
    return failStep(415);
  }

  // 4e) Full TLS 1.3 ClientHello -> ServerHello -> DeriveTrafficKeys -> Bidirectional AppData
  let sessBytes: i32 = tls13RequiredBytes() as i32;
  let cliPtr: usize = stdAlloc(sessBytes);
  let srvPtr: usize = stdAlloc(sessBytes);
  if (tls13InitAt(cliPtr, 0) != KERR_OK) return failStep(416);
  if (tls13InitAt(srvPtr, 1) != KERR_OK) return failStep(417);

  let cliRand: usize = stdAlloc(32);
  let srvRand: usize = stdAlloc(32);
  let cliPub: usize = stdAlloc(32);
  let srvPub: usize = stdAlloc(32);
  let sharedSec: usize = stdAlloc(32);
  for (let i: i32 = 0; i < 32; i++) {
    store<u8>(cliRand + (i as usize), (0x11 + i) as u8);
    store<u8>(srvRand + (i as usize), (0x55 + i) as u8);
    store<u8>(cliPub + (i as usize), (0xA0 + i) as u8);
    store<u8>(srvPub + (i as usize), (0xC0 + i) as u8);
    store<u8>(sharedSec + (i as usize), (0x73 ^ i) as u8);
  }

  let recCh: usize = stdAlloc(256);
  let chLen: i32 = tls13BuildClientHello(cliPtr, cliRand, cliPub, recCh, 256);
  if (chLen != 101) return failStep(418);

  let outCliPub: usize = stdAlloc(32);
  if (tls13ProcessClientHello(srvPtr, recCh, chLen, outCliPub) != KERR_OK) return failStep(419);
  if (!bytesEq(outCliPub, cliPub, 32)) return failStep(420);

  let recSh: usize = stdAlloc(256);
  let shLen: i32 = tls13BuildServerHello(srvPtr, srvRand, srvPub, recSh, 256);
  if (shLen != 95) return failStep(421);

  let outSrvPub: usize = stdAlloc(32);
  if (tls13ProcessServerHello(cliPtr, recSh, shLen, outSrvPub) != KERR_OK) return failStep(422);
  if (!bytesEq(outSrvPub, srvPub, 32)) return failStep(423);

  if (tls13DeriveTrafficKeys(cliPtr, sharedSec) != KERR_OK) return failStep(424);
  if (tls13DeriveTrafficKeys(srvPtr, sharedSec) != KERR_OK) return failStep(425);

  let cliSess: Tls13Session = changetype<Tls13Session>(cliPtr);
  let srvSess: Tls13Session = changetype<Tls13Session>(srvPtr);
  if (cliSess.state != TLS_STATE_ESTABLISHED || srvSess.state != TLS_STATE_ESTABLISHED) return failStep(426);
  if (!bytesEq(cliSess.writeKeyPtr, srvSess.readKeyPtr, 32)) return failStep(427);
  if (!bytesEq(srvSess.writeKeyPtr, cliSess.readKeyPtr, 32)) return failStep(428);

  // Client -> Server encrypted record + tamper rejection + valid decrypt
  let msgC2S: ptr<u8> = "CLIENT-HELLO-WORLD!" as ptr<u8>;
  let msgC2SLen: i32 = 19;
  let wireC2S: usize = stdAlloc(256);
  let encC2S: i32 = tls13EncryptAppData(cliPtr, msgC2S as usize, msgC2SLen, wireC2S, 256);
  if (encC2S != 5 + msgC2SLen + 1 + 16) return failStep(429);

  let decBuf: usize = stdAlloc(256);
  // Tamper ciphertext byte -> must return KERR_PERM without advancing server readSeq
  store<u8>(wireC2S + 8, (load<u8>(wireC2S + 8) ^ (0x40 as u8)) as u8);
  if (tls13DecryptAppData(srvPtr, wireC2S, encC2S, decBuf, 256) != KERR_PERM) return failStep(430);
  store<u8>(wireC2S + 8, (load<u8>(wireC2S + 8) ^ (0x40 as u8)) as u8);

  let decC2S: i32 = tls13DecryptAppData(srvPtr, wireC2S, encC2S, decBuf, 256);
  if (decC2S != msgC2SLen || !bytesEq(decBuf, msgC2S as usize, msgC2SLen)) return failStep(431);

  // Server -> Client encrypted record
  let msgS2C: ptr<u8> = "SERVER-TLS13-ACK-200!" as ptr<u8>;
  let msgS2CLen: i32 = 21;
  let wireS2C: usize = stdAlloc(256);
  let encS2C: i32 = tls13EncryptAppData(srvPtr, msgS2C as usize, msgS2CLen, wireS2C, 256);
  if (encS2C != 5 + msgS2CLen + 1 + 16) return failStep(432);

  let decS2C: i32 = tls13DecryptAppData(cliPtr, wireS2C, encS2C, decBuf, 256);
  if (decS2C != msgS2CLen || !bytesEq(decBuf, msgS2C as usize, msgS2CLen)) return failStep(433);

  // Second Client -> Server message (exercises seq=1 nonce progression)
  let msgC2S2: ptr<u8> = "SEQ1-REKEYED" as ptr<u8>;
  let msgC2S2Len: i32 = 12;
  let encC2S2: i32 = tls13EncryptAppData(cliPtr, msgC2S2 as usize, msgC2S2Len, wireC2S, 256);
  if (encC2S2 != 5 + msgC2S2Len + 1 + 16) return failStep(434);

  let decC2S2: i32 = tls13DecryptAppData(srvPtr, wireC2S, encC2S2, decBuf, 256);
  if (decC2S2 != msgC2S2Len || !bytesEq(decBuf, msgC2S2 as usize, msgC2S2Len)) return failStep(435);

  w6Log("WAVE6-TLS13 OK" as ptr<u8>, 14);
  return 0;
}

export fn main(): i32 {
  stdArenaInit(128);

  let rc: i32 = testIntVal64();
  if (rc != 0) return rc;

  rc = testSimpleFsWal();
  if (rc != 0) return rc;

  rc = testIcmpIpv6();
  if (rc != 0) return rc;

  rc = testTls13();
  if (rc != 0) return rc;

  w6Log("MICROKERNEL-WAVE6-OK" as ptr<u8>, 20);
  return 0;
}
