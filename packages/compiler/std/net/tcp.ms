// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation RFC 793 TCP state machine and segment builder/parser.
// Architecture-neutral across x86_64, AArch64, RISC-V32, and WASM.
import {
  KERR_AGAIN,
  KERR_CANCELED,
  KERR_INVAL,
  KERR_IO,
  KERR_NOSPC,
  KERR_OK,
  KERR_TIMEDOUT,
  memCopy,
  memZero,
} from "../sys/core/types";
import {
  getBe16,
  getBe32,
  putBe16,
  putBe32,
} from "./netstack";

// RFC 793 TCP Connection States
export const TCP_CLOSED: i32 = 0;
export const TCP_LISTEN: i32 = 1;
export const TCP_SYN_SENT: i32 = 2;
export const TCP_SYN_RCVD: i32 = 3;
export const TCP_ESTABLISHED: i32 = 4;
export const TCP_FIN_WAIT_1: i32 = 5;
export const TCP_FIN_WAIT_2: i32 = 6;
export const TCP_CLOSE_WAIT: i32 = 7;
export const TCP_LAST_ACK: i32 = 8;
export const TCP_TIME_WAIT: i32 = 9;
export const TCP_CLOSING: i32 = 10;

// TCP Header Flags
export const TCP_FIN: i32 = 0x01;
export const TCP_SYN: i32 = 0x02;
export const TCP_RST: i32 = 0x04;
export const TCP_PSH: i32 = 0x08;
export const TCP_ACK: i32 = 0x10;
export const TCP_URG: i32 = 0x20;

export const TCP_HDR_LEN: i32 = 20;
export const TCP_PROTO: i32 = 6;
export const TCP_DEFAULT_MSS: i32 = 1460;
export const TCP_DEFAULT_WND: i32 = 4096;

// Caller-owned TCP Transmission Control Block (TCB).
// Fixed 4-byte fields precede usize pointers so alignment holds on 32-bit and 64-bit targets.
export struct TcpConn {
  state: i32;
  localPort: u16;
  _padLocalPort: u16;
  remotePort: u16;
  _padRemotePort: u16;
  localIp: u32;
  remoteIp: u32;
  sndUna: u32;
  sndNxt: u32;
  sndWl1: u32;
  sndWl2: u32;
  sndWnd: i32;
  rcvNxt: u32;
  rcvWnd: i32;
  iss: u32;
  irs: u32;
  mss: i32;
  rxCap: i32;
  rxHead: i32;
  rxTail: i32;
  rxLen: i32;
  txCap: i32;
  txHead: i32;
  txTail: i32;
  txLen: i32;
  rtoTicks: i32;
  retxTimer: i32;
  retxCount: i32;
  maxRetx: i32;
  lastErr: i32;
  flags: i32;
  _padFlags: i32;
  rxBufPtr: usize;
  txBufPtr: usize;
}

function align8I32(n: i32): i32 {
  let a: i32 = (n + 7) & ~7;
  return a < 8 ? 8 : a;
}

function minI32(a: i32, b: i32): i32 {
  return a < b ? a : b;
}

function clampWnd(w: i32): i32 {
  if (w < 0) return 0;
  if (w > 65535) return 65535;
  return w;
}

// RFC 793 modular 32-bit sequence number comparisons
function seqDiff(a: u32, b: u32): i32 {
  return (a as i32) - (b as i32);
}

function seqLt(a: u32, b: u32): bool {
  return ((a as i32) - (b as i32)) < 0;
}

function seqLe(a: u32, b: u32): bool {
  return ((a as i32) - (b as i32)) <= 0;
}

function seqGt(a: u32, b: u32): bool {
  return ((a as i32) - (b as i32)) > 0;
}

function seqGe(a: u32, b: u32): bool {
  return ((a as i32) - (b as i32)) >= 0;
}

function deriveIsn(localIp: u32, remoteIp: u32, localPort: u16, remotePort: u16, salt: u32): u32 {
  let h: u32 = localIp ^ (remoteIp * (2654435761 as u32));
  h = h ^ (((localPort as u32) << 16) | (remotePort as u32));
  h = h ^ salt;
  return h == (0 as u32) ? (1 as u32) : h;
}

// Write up to `len` contiguous source bytes into a ring buffer.
function ringWrite(ringPtr: usize, cap: i32, tail: i32, srcPtr: usize, len: i32): i32 {
  if (len <= 0 || ringPtr == 0 || cap <= 0) return tail;
  let first: i32 = minI32(len, cap - tail);
  memCopy(ringPtr + (tail as usize), srcPtr, first);
  let rem: i32 = len - first;
  if (rem > 0) {
    memCopy(ringPtr, srcPtr + (first as usize), rem);
  }
  return (tail + len) % cap;
}

// Read up to `len` bytes from a ring buffer into `dstPtr` without advancing head.
function ringPeek(ringPtr: usize, cap: i32, head: i32, dstPtr: usize, len: i32): void {
  if (len <= 0 || ringPtr == 0 || cap <= 0 || dstPtr == 0) return;
  let first: i32 = minI32(len, cap - head);
  memCopy(dstPtr, ringPtr + (head as usize), first);
  let rem: i32 = len - first;
  if (rem > 0) {
    memCopy(dstPtr + (first as usize), ringPtr, rem);
  }
}

function ringPop(head: i32, cap: i32, count: i32): i32 {
  if (cap <= 0 || count <= 0) return head;
  return (head + count) % cap;
}

function updateRcvWnd(conn: TcpConn): void {
  if (conn.rxCap > 0) {
    let free: i32 = conn.rxCap - conn.rxLen;
    conn.rcvWnd = clampWnd(free);
  } else {
    conn.rcvWnd = TCP_DEFAULT_WND;
  }
}

// Compute RFC 793 TCP checksum (IPv4 pseudo-header + TCP segment).
export function tcpChecksum(srcIp: u32, dstIp: u32, tcpSegPtr: usize, tcpLen: i32): u16 {
  if (tcpSegPtr == 0 || tcpLen <= 0) return 0 as u16;
  let sum: i64 = 0 as i64;
  let sIp: i64 = (srcIp as i64) & (0xFFFFFFFF as i64);
  let dIp: i64 = (dstIp as i64) & (0xFFFFFFFF as i64);

  sum += (sIp >> 16) & (0xFFFF as i64);
  sum += sIp & (0xFFFF as i64);
  sum += (dIp >> 16) & (0xFFFF as i64);
  sum += dIp & (0xFFFF as i64);
  sum += TCP_PROTO as i64;
  sum += (tcpLen as i64) & (0xFFFF as i64);

  let i: i32 = 0;
  while (i + 1 < tcpLen) {
    let hi: i32 = load<u8>(tcpSegPtr + (i as usize)) as i32;
    let lo: i32 = load<u8>(tcpSegPtr + ((i + 1) as usize)) as i32;
    sum += ((hi << 8) | lo) as i64;
    i += 2;
  }
  if (i < tcpLen) {
    sum += ((load<u8>(tcpSegPtr + (i as usize)) as i32) << 8) as i64;
  }

  while ((sum >> 16) != (0 as i64)) {
    sum = (sum & (0xFFFF as i64)) + (sum >> 16);
  }
  return ((~sum) & (0xFFFF as i64)) as u16;
}

// Write TCP header at `outPtr` assuming `payloadLen` bytes are already placed at `outPtr + 20`.
function tcpFinalizeSegment(
  outPtr: usize,
  srcIp: u32,
  dstIp: u32,
  srcPort: u16,
  dstPort: u16,
  seq: u32,
  ack: u32,
  flags: i32,
  wnd: i32,
  payloadLen: i32
): i32 {
  putBe16(outPtr, 0, srcPort as i32);
  putBe16(outPtr, 2, dstPort as i32);
  putBe32(outPtr, 4, seq as i32);
  putBe32(outPtr, 8, ack as i32);
  store<u8>(outPtr + (12 as usize), 0x50 as u8); // Data offset = 5 (20 bytes)
  store<u8>(outPtr + (13 as usize), (flags & 0x3F) as u8);
  putBe16(outPtr, 14, clampWnd(wnd));
  putBe16(outPtr, 16, 0);
  putBe16(outPtr, 18, 0);

  let totalLen: i32 = TCP_HDR_LEN + payloadLen;
  let csum: u16 = tcpChecksum(srcIp, dstIp, outPtr, totalLen);
  putBe16(outPtr, 16, csum as i32);
  return totalLen;
}

// Build a complete TCP segment (20-byte header + optional payload) with valid RFC 793 checksum.
export function tcpBuildSegment(
  outPtr: usize,
  outCap: i32,
  srcIp: u32,
  dstIp: u32,
  srcPort: u16,
  dstPort: u16,
  seq: u32,
  ack: u32,
  flags: i32,
  wnd: i32,
  payloadPtr: usize,
  payloadLen: i32
): i32 {
  if (outPtr == 0 || payloadLen < 0) return KERR_INVAL;
  let pLen: i32 = payloadLen;
  if (pLen > 0 && payloadPtr == 0) return KERR_INVAL;
  if (outCap < TCP_HDR_LEN + pLen) return KERR_NOSPC;
  if (pLen > 0) {
    memCopy(outPtr + (TCP_HDR_LEN as usize), payloadPtr, pLen);
  }
  return tcpFinalizeSegment(
    outPtr,
    srcIp,
    dstIp,
    srcPort,
    dstPort,
    seq,
    ack,
    flags,
    wnd,
    pLen
  );
}

// Required bytes for an inline TcpConn + rxCap + txCap buffers.
export function tcpConnRequiredBytes(rxCap: i32, txCap: i32): usize {
  let rc: i32 = rxCap > 0 ? rxCap : 0;
  let tc: i32 = txCap > 0 ? txCap : 0;
  return (align8I32(sizeof(TcpConn)) + rc + tc) as usize;
}

// Initialize a TcpConn with caller-supplied separate RX and TX ring buffers.
export function tcpConnInit(
  connPtr: usize,
  localIp: u32,
  localPort: u16,
  rxBufPtr: usize,
  rxCap: i32,
  txBufPtr: usize,
  txCap: i32
): i32 {
  if (connPtr == 0 || rxCap < 0 || txCap < 0) return KERR_INVAL;
  if (rxCap > 0 && rxBufPtr == 0) return KERR_INVAL;
  if (txCap > 0 && txBufPtr == 0) return KERR_INVAL;

  memZero(connPtr, sizeof(TcpConn));
  let conn: TcpConn = changetype<TcpConn>(connPtr);
  conn.state = TCP_CLOSED;
  conn.localIp = localIp;
  conn.localPort = localPort;
  conn.mss = TCP_DEFAULT_MSS;
  conn.sndWnd = TCP_DEFAULT_WND;
  conn.rxBufPtr = rxBufPtr;
  conn.rxCap = rxCap;
  conn.txBufPtr = txBufPtr;
  conn.txCap = txCap;
  conn.rtoTicks = 10;
  conn.maxRetx = 5;
  updateRcvWnd(conn);
  return KERR_OK;
}

// Initialize a TcpConn + inline RX/TX buffers inside a single caller-provided region.
export function tcpConnInitAt(
  memPtr: usize,
  rxCap: i32,
  txCap: i32,
  localIp: u32,
  localPort: u16
): i32 {
  if (memPtr == 0 || rxCap < 0 || txCap < 0) return KERR_INVAL;
  let hdrBytes: i32 = align8I32(sizeof(TcpConn));
  let rxPtr: usize = rxCap > 0 ? (memPtr + (hdrBytes as usize)) : (0 as usize);
  let txPtr: usize = txCap > 0 ? (memPtr + ((hdrBytes + rxCap) as usize)) : (0 as usize);
  if (rxCap > 0) memZero(rxPtr, rxCap);
  if (txCap > 0) memZero(txPtr, txCap);
  return tcpConnInit(memPtr, localIp, localPort, rxPtr, rxCap, txPtr, txCap);
}

// Put a closed connection into passive LISTEN state.
export function tcpListen(connPtr: usize): i32 {
  if (connPtr == 0) return KERR_INVAL;
  let conn: TcpConn = changetype<TcpConn>(connPtr);
  if (conn.state != TCP_CLOSED) return KERR_INVAL;

  conn.state = TCP_LISTEN;
  conn.remoteIp = 0 as u32;
  conn.remotePort = 0 as u16;
  conn.rxHead = 0;
  conn.rxTail = 0;
  conn.rxLen = 0;
  conn.txHead = 0;
  conn.txTail = 0;
  conn.txLen = 0;
  conn.retxTimer = 0;
  conn.retxCount = 0;
  conn.lastErr = KERR_OK;
  updateRcvWnd(conn);
  return KERR_OK;
}

// Initiate an active TCP open with an explicit Initial Sequence Number (ISN).
export function tcpConnectWithIsn(
  connPtr: usize,
  remoteIp: u32,
  remotePort: u16,
  isn: u32,
  outSegPtr: usize,
  outSegCap: i32
): i32 {
  if (connPtr == 0 || outSegPtr == 0) return KERR_INVAL;
  if (outSegCap < TCP_HDR_LEN) return KERR_NOSPC;
  let conn: TcpConn = changetype<TcpConn>(connPtr);
  if (conn.state != TCP_CLOSED) return KERR_INVAL;

  conn.remoteIp = remoteIp;
  conn.remotePort = remotePort;
  conn.iss = isn;
  conn.sndUna = isn;
  conn.sndNxt = isn + (1 as u32);
  conn.sndWnd = TCP_DEFAULT_WND;
  conn.irs = 0 as u32;
  conn.rcvNxt = 0 as u32;
  conn.rxHead = 0;
  conn.rxTail = 0;
  conn.rxLen = 0;
  conn.txHead = 0;
  conn.txTail = 0;
  conn.txLen = 0;
  conn.retxTimer = conn.rtoTicks;
  conn.retxCount = 0;
  conn.lastErr = KERR_OK;
  updateRcvWnd(conn);
  conn.state = TCP_SYN_SENT;

  return tcpBuildSegment(
    outSegPtr,
    outSegCap,
    conn.localIp,
    conn.remoteIp,
    conn.localPort,
    conn.remotePort,
    isn,
    0 as u32,
    TCP_SYN,
    conn.rcvWnd,
    0 as usize,
    0
  );
}

// Initiate an active TCP open (moves to SYN_SENT and emits SYN segment).
export function tcpConnect(
  connPtr: usize,
  remoteIp: u32,
  remotePort: u16,
  outSegPtr: usize,
  outSegCap: i32
): i32 {
  if (connPtr == 0) return KERR_INVAL;
  let conn: TcpConn = changetype<TcpConn>(connPtr);
  let isn: u32 = deriveIsn(conn.localIp, remoteIp, conn.localPort, remotePort, 0x13572468 as u32);
  return tcpConnectWithIsn(connPtr, remoteIp, remotePort, isn, outSegPtr, outSegCap);
}

// Queue payload and emit a PSH+ACK data segment when connected.
// Returns total TCP segment length written to `outSegPtr` (20 + payloadSent), or negative KERR_*.
export function tcpSend(
  connPtr: usize,
  dataPtr: usize,
  dataLen: i32,
  outSegPtr: usize,
  outSegCap: i32
): i32 {
  if (connPtr == 0 || outSegPtr == 0 || dataLen < 0) return KERR_INVAL;
  if (dataLen > 0 && dataPtr == 0) return KERR_INVAL;
  let conn: TcpConn = changetype<TcpConn>(connPtr);

  if (conn.state == TCP_SYN_SENT || conn.state == TCP_SYN_RCVD) return KERR_AGAIN;
  if (conn.state != TCP_ESTABLISHED && conn.state != TCP_CLOSE_WAIT) return KERR_INVAL;
  if (dataLen == 0) return 0;
  if (outSegCap <= TCP_HDR_LEN) return KERR_NOSPC;

  let maxSegData: i32 = outSegCap - TCP_HDR_LEN;
  if (conn.mss > 0 && conn.mss < maxSegData) maxSegData = conn.mss;

  if (conn.txCap > 0) {
    let txFree: i32 = conn.txCap - conn.txLen;
    if (txFree <= 0) return KERR_AGAIN;
    if (txFree < maxSegData) maxSegData = txFree;
  }

  let inFlight: i32 = seqDiff(conn.sndNxt, conn.sndUna);
  if (conn.sndWnd > 0) {
    let wndAvail: i32 = conn.sndWnd - inFlight;
    if (wndAvail <= 0) return KERR_AGAIN;
    if (wndAvail < maxSegData) maxSegData = wndAvail;
  }

  let chunk: i32 = minI32(dataLen, maxSegData);
  if (chunk <= 0) return KERR_AGAIN;

  if (conn.txCap > 0) {
    conn.txTail = ringWrite(conn.txBufPtr, conn.txCap, conn.txTail, dataPtr, chunk);
    conn.txLen = conn.txLen + chunk;
  }

  let seq: u32 = conn.sndNxt;
  conn.sndNxt = conn.sndNxt + (chunk as u32);
  conn.retxTimer = conn.rtoTicks;

  return tcpBuildSegment(
    outSegPtr,
    outSegCap,
    conn.localIp,
    conn.remoteIp,
    conn.localPort,
    conn.remotePort,
    seq,
    conn.rcvNxt,
    TCP_PSH | TCP_ACK,
    conn.rcvWnd,
    dataPtr,
    chunk
  );
}

// Read available in-order bytes from the RX ring buffer.
// Returns bytes read, 0 on peer EOF (FIN received), or KERR_AGAIN when empty while open.
export function tcpRecv(connPtr: usize, outPtr: usize, outCap: i32): i32 {
  if (connPtr == 0 || outCap < 0) return KERR_INVAL;
  if (outCap > 0 && outPtr == 0) return KERR_INVAL;
  if (outCap == 0) return 0;

  let conn: TcpConn = changetype<TcpConn>(connPtr);
  if (conn.rxLen <= 0) {
    if (
      conn.state == TCP_CLOSE_WAIT ||
      conn.state == TCP_CLOSED ||
      conn.state == TCP_TIME_WAIT ||
      conn.state == TCP_LAST_ACK ||
      conn.state == TCP_CLOSING
    ) {
      return 0;
    }
    return KERR_AGAIN;
  }

  let toRead: i32 = minI32(outCap, conn.rxLen);
  ringPeek(conn.rxBufPtr, conn.rxCap, conn.rxHead, outPtr, toRead);
  conn.rxHead = ringPop(conn.rxHead, conn.rxCap, toRead);
  conn.rxLen = conn.rxLen - toRead;
  updateRcvWnd(conn);
  return toRead;
}

// Initiate an orderly TCP close (emits FIN+ACK when in synchronized states).
export function tcpClose(connPtr: usize, outSegPtr: usize, outSegCap: i32): i32 {
  if (connPtr == 0) return KERR_INVAL;
  let conn: TcpConn = changetype<TcpConn>(connPtr);

  if (conn.state == TCP_CLOSED) return 0;
  if (conn.state == TCP_LISTEN || conn.state == TCP_SYN_SENT) {
    conn.state = TCP_CLOSED;
    conn.retxTimer = 0;
    return 0;
  }

  if (conn.state == TCP_SYN_RCVD || conn.state == TCP_ESTABLISHED || conn.state == TCP_CLOSE_WAIT) {
    if (outSegPtr == 0) return KERR_INVAL;
    if (outSegCap < TCP_HDR_LEN) return KERR_NOSPC;

    let seq: u32 = conn.sndNxt;
    conn.sndNxt = conn.sndNxt + (1 as u32);
    conn.retxTimer = conn.rtoTicks;
    conn.state = conn.state == TCP_CLOSE_WAIT ? TCP_LAST_ACK : TCP_FIN_WAIT_1;

    return tcpBuildSegment(
      outSegPtr,
      outSegCap,
      conn.localIp,
      conn.remoteIp,
      conn.localPort,
      conn.remotePort,
      seq,
      conn.rcvNxt,
      TCP_FIN | TCP_ACK,
      conn.rcvWnd,
      0 as usize,
      0
    );
  }

  return 0;
}

function emitReply(
  conn: TcpConn,
  dstIp: u32,
  dstPort: u16,
  seq: u32,
  ack: u32,
  flags: i32,
  outReplyPtr: usize,
  outReplyCap: i32
): i32 {
  if (outReplyPtr == 0 || outReplyCap < TCP_HDR_LEN) return KERR_NOSPC;
  return tcpBuildSegment(
    outReplyPtr,
    outReplyCap,
    conn.localIp,
    dstIp,
    conn.localPort,
    dstPort,
    seq,
    ack,
    flags,
    conn.rcvWnd,
    0 as usize,
    0
  );
}

// Process an incoming TCP segment and advance the RFC 793 state machine.
// Returns reply segment byte length written to `outReplyPtr` (0 if none), or negative KERR_*.
export function tcpInputSegment(
  connPtr: usize,
  srcIp: u32,
  dstIp: u32,
  segPtr: usize,
  segLen: i32,
  outReplyPtr: usize,
  outReplyCap: i32
): i32 {
  if (connPtr == 0 || segPtr == 0 || segLen < TCP_HDR_LEN) return KERR_INVAL;
  let conn: TcpConn = changetype<TcpConn>(connPtr);

  let srcPort: u16 = getBe16(segPtr, 0) as u16;
  let dstPort: u16 = getBe16(segPtr, 2) as u16;
  let segSeq: u32 = getBe32(segPtr, 4) as u32;
  let segAck: u32 = getBe32(segPtr, 8) as u32;
  let dataOff: i32 = ((load<u8>(segPtr + (12 as usize)) as i32) >> 4) * 4;
  if (dataOff < TCP_HDR_LEN || dataOff > segLen) return KERR_INVAL;

  let segFlags: i32 = (load<u8>(segPtr + (13 as usize)) as i32) & 0x3F;
  let segWnd: i32 = getBe16(segPtr, 14);
  let payloadPtr: usize = segPtr + (dataOff as usize);
  let payloadLen: i32 = segLen - dataOff;

  if (tcpChecksum(srcIp, dstIp, segPtr, segLen) != (0 as u16)) return KERR_INVAL;
  if (conn.localIp != (0 as u32) && dstIp != conn.localIp) return KERR_INVAL;
  if (conn.localPort != (0 as u16) && dstPort != conn.localPort) return KERR_INVAL;

  // 1. CLOSED
  if (conn.state == TCP_CLOSED) {
    if ((segFlags & TCP_RST) != 0) return 0;
    if (outReplyPtr == 0 || outReplyCap < TCP_HDR_LEN) return 0;
    if ((segFlags & TCP_ACK) != 0) {
      return emitReply(conn, srcIp, srcPort, segAck, 0 as u32, TCP_RST, outReplyPtr, outReplyCap);
    }
    let segSegLen: i32 = payloadLen + (((segFlags & TCP_SYN) != 0) ? 1 : 0) + (((segFlags & TCP_FIN) != 0) ? 1 : 0);
    return emitReply(
      conn,
      srcIp,
      srcPort,
      0 as u32,
      segSeq + (segSegLen as u32),
      TCP_RST | TCP_ACK,
      outReplyPtr,
      outReplyCap
    );
  }

  // 2. LISTEN
  if (conn.state == TCP_LISTEN) {
    if ((segFlags & TCP_RST) != 0) return 0;
    if ((segFlags & TCP_ACK) != 0) {
      if (outReplyPtr == 0 || outReplyCap < TCP_HDR_LEN) return 0;
      return emitReply(conn, srcIp, srcPort, segAck, 0 as u32, TCP_RST, outReplyPtr, outReplyCap);
    }
    if ((segFlags & TCP_SYN) != 0) {
      conn.remoteIp = srcIp;
      conn.remotePort = srcPort;
      conn.irs = segSeq;
      conn.rcvNxt = segSeq + (1 as u32);
      let iss: u32 = deriveIsn(conn.localIp, srcIp, conn.localPort, srcPort, 0x24681357 as u32);
      conn.iss = iss;
      conn.sndUna = iss;
      conn.sndNxt = iss + (1 as u32);
      conn.sndWnd = segWnd;
      conn.retxTimer = conn.rtoTicks;
      conn.retxCount = 0;
      conn.state = TCP_SYN_RCVD;
      return emitReply(
        conn,
        conn.remoteIp,
        conn.remotePort,
        iss,
        conn.rcvNxt,
        TCP_SYN | TCP_ACK,
        outReplyPtr,
        outReplyCap
      );
    }
    return 0;
  }

  // Verify 4-tuple for non-LISTEN states
  if (srcIp != conn.remoteIp || srcPort != conn.remotePort) return KERR_INVAL;

  // 3. SYN_SENT
  if (conn.state == TCP_SYN_SENT) {
    let ackAcceptable: bool = false;
    if ((segFlags & TCP_ACK) != 0) {
      if (seqLe(segAck, conn.iss) || seqGt(segAck, conn.sndNxt)) {
        if ((segFlags & TCP_RST) != 0) return 0;
        return emitReply(conn, conn.remoteIp, conn.remotePort, segAck, 0 as u32, TCP_RST, outReplyPtr, outReplyCap);
      }
      ackAcceptable = seqGe(segAck, conn.sndUna) && seqLe(segAck, conn.sndNxt);
    }

    if ((segFlags & TCP_RST) != 0) {
      if (ackAcceptable) {
        conn.state = TCP_CLOSED;
        conn.retxTimer = 0;
        conn.lastErr = KERR_CANCELED;
      }
      return 0;
    }

    if ((segFlags & TCP_SYN) != 0) {
      conn.irs = segSeq;
      conn.rcvNxt = segSeq + (1 as u32);
      if ((segFlags & TCP_ACK) != 0 && ackAcceptable) {
        conn.sndUna = segAck;
        conn.sndWnd = segWnd;
        conn.retxTimer = 0;
        conn.retxCount = 0;
        conn.state = TCP_ESTABLISHED;
        return emitReply(
          conn,
          conn.remoteIp,
          conn.remotePort,
          conn.sndNxt,
          conn.rcvNxt,
          TCP_ACK,
          outReplyPtr,
          outReplyCap
        );
      }
      // Simultaneous open
      conn.state = TCP_SYN_RCVD;
      conn.retxTimer = conn.rtoTicks;
      return emitReply(
        conn,
        conn.remoteIp,
        conn.remotePort,
        conn.iss,
        conn.rcvNxt,
        TCP_SYN | TCP_ACK,
        outReplyPtr,
        outReplyCap
      );
    }
    return 0;
  }

  // 4. Synchronized states (SYN_RCVD, ESTABLISHED, FIN_WAIT_1, FIN_WAIT_2, CLOSE_WAIT, LAST_ACK, TIME_WAIT, CLOSING)
  // Check sequence acceptability against receive window
  let wndEnd: u32 = conn.rcvNxt + (conn.rcvWnd as u32);
  let seqOk: bool = false;
  if (payloadLen == 0) {
    if (conn.rcvWnd == 0) {
      seqOk = segSeq == conn.rcvNxt;
    } else {
      seqOk = seqGe(segSeq, conn.rcvNxt) && seqLt(segSeq, wndEnd);
    }
  } else if (conn.rcvWnd > 0) {
    let segEnd: u32 = segSeq + ((payloadLen - 1) as u32);
    let startIn: bool = seqGe(segSeq, conn.rcvNxt) && seqLt(segSeq, wndEnd);
    let endIn: bool = seqGe(segEnd, conn.rcvNxt) && seqLt(segEnd, wndEnd);
    seqOk = startIn || endIn;
  }

  if (!seqOk) {
    if ((segFlags & TCP_RST) != 0) return 0;
    return emitReply(
      conn,
      conn.remoteIp,
      conn.remotePort,
      conn.sndNxt,
      conn.rcvNxt,
      TCP_ACK,
      outReplyPtr,
      outReplyCap
    );
  }

  // Check RST
  if ((segFlags & TCP_RST) != 0) {
    conn.state = TCP_CLOSED;
    conn.retxTimer = 0;
    conn.lastErr = KERR_CANCELED;
    return 0;
  }

  // Unexpected SYN in synchronized state -> challenge ACK
  if ((segFlags & TCP_SYN) != 0) {
    return emitReply(
      conn,
      conn.remoteIp,
      conn.remotePort,
      conn.sndNxt,
      conn.rcvNxt,
      TCP_ACK,
      outReplyPtr,
      outReplyCap
    );
  }

  // Require ACK in synchronized states
  if ((segFlags & TCP_ACK) == 0) return 0;

  if (conn.state == TCP_SYN_RCVD) {
    if (seqGe(segAck, conn.sndUna) && seqLe(segAck, conn.sndNxt)) {
      conn.sndUna = segAck;
      conn.sndWnd = segWnd;
      conn.retxTimer = 0;
      conn.retxCount = 0;
      conn.state = TCP_ESTABLISHED;
    } else {
      return emitReply(conn, conn.remoteIp, conn.remotePort, segAck, 0 as u32, TCP_RST, outReplyPtr, outReplyCap);
    }
  } else {
    if (seqGt(segAck, conn.sndUna) && seqLe(segAck, conn.sndNxt)) {
      let acked: i32 = seqDiff(segAck, conn.sndUna);
      let popTx: i32 = minI32(acked, conn.txLen);
      if (popTx > 0 && conn.txCap > 0) {
        conn.txHead = ringPop(conn.txHead, conn.txCap, popTx);
        conn.txLen = conn.txLen - popTx;
      }
      conn.sndUna = segAck;
      conn.sndWnd = segWnd;
      conn.retxCount = 0;
      conn.retxTimer = conn.txLen > 0 ? conn.rtoTicks : 0;

      if (conn.state == TCP_FIN_WAIT_1 && conn.sndUna == conn.sndNxt) {
        conn.state = TCP_FIN_WAIT_2;
      } else if (conn.state == TCP_CLOSING && conn.sndUna == conn.sndNxt) {
        conn.state = TCP_TIME_WAIT;
      } else if (conn.state == TCP_LAST_ACK && conn.sndUna == conn.sndNxt) {
        conn.state = TCP_CLOSED;
        conn.retxTimer = 0;
        return 0;
      }
    } else if (seqGt(segAck, conn.sndNxt)) {
      return emitReply(
        conn,
        conn.remoteIp,
        conn.remotePort,
        conn.sndNxt,
        conn.rcvNxt,
        TCP_ACK,
        outReplyPtr,
        outReplyCap
      );
    } else {
      // Duplicate or old ACK: refresh send window if appropriate
      conn.sndWnd = segWnd;
    }
  }

  let needAck: bool = false;

  // Deliver in-order payload bytes to RX ring buffer
  if (
    payloadLen > 0 &&
    (conn.state == TCP_ESTABLISHED || conn.state == TCP_FIN_WAIT_1 || conn.state == TCP_FIN_WAIT_2)
  ) {
    let skip: i32 = 0;
    if (seqLt(segSeq, conn.rcvNxt)) {
      skip = seqDiff(conn.rcvNxt, segSeq);
    }
    // Only accept in-order bytes starting at rcvNxt
    if (skip >= 0 && skip < payloadLen && (segSeq + (skip as u32)) == conn.rcvNxt) {
      let avail: i32 = payloadLen - skip;
      let rxFree: i32 = conn.rxCap > 0 ? (conn.rxCap - conn.rxLen) : 0;
      let toCopy: i32 = minI32(avail, rxFree);
      if (toCopy > 0) {
        conn.rxTail = ringWrite(
          conn.rxBufPtr,
          conn.rxCap,
          conn.rxTail,
          payloadPtr + (skip as usize),
          toCopy
        );
        conn.rxLen = conn.rxLen + toCopy;
        conn.rcvNxt = conn.rcvNxt + (toCopy as u32);
        updateRcvWnd(conn);
        needAck = true;
      }
    } else if (seqLt(segSeq, conn.rcvNxt)) {
      // Retransmitted already-acked segment -> acknowledge current rcvNxt
      needAck = true;
    }
  }

  // Handle FIN
  if ((segFlags & TCP_FIN) != 0) {
    let finSeq: u32 = segSeq + (payloadLen as u32);
    if (finSeq == conn.rcvNxt) {
      conn.rcvNxt = conn.rcvNxt + (1 as u32);
      needAck = true;
      if (conn.state == TCP_SYN_RCVD || conn.state == TCP_ESTABLISHED) {
        conn.state = TCP_CLOSE_WAIT;
      } else if (conn.state == TCP_FIN_WAIT_1) {
        if (conn.sndUna == conn.sndNxt) {
          conn.state = TCP_TIME_WAIT;
        } else {
          conn.state = TCP_CLOSING;
        }
      } else if (conn.state == TCP_FIN_WAIT_2) {
        conn.state = TCP_TIME_WAIT;
      }
    }
  }

  if (needAck) {
    return emitReply(
      conn,
      conn.remoteIp,
      conn.remotePort,
      conn.sndNxt,
      conn.rcvNxt,
      TCP_ACK,
      outReplyPtr,
      outReplyCap
    );
  }
  return 0;
}

// Advance retransmit timer by 1 tick.
// Emits a retransmission segment into `outRetxSegPtr` when timer expires, returning segment length,
// 0 if no retransmit is needed, or KERR_TIMEDOUT if `maxRetx` is exceeded.
export function tcpTick(connPtr: usize, outRetxSegPtr: usize, outRetxSegCap: i32): i32 {
  if (connPtr == 0) return KERR_INVAL;
  let conn: TcpConn = changetype<TcpConn>(connPtr);

  if (conn.state == TCP_CLOSED || conn.state == TCP_LISTEN) return 0;
  if (conn.sndUna == conn.sndNxt) return 0;
  if (conn.retxTimer > 1) {
    conn.retxTimer = conn.retxTimer - 1;
    return 0;
  }

  conn.retxCount = conn.retxCount + 1;
  if (conn.maxRetx > 0 && conn.retxCount > conn.maxRetx) {
    conn.state = TCP_CLOSED;
    conn.lastErr = KERR_TIMEDOUT;
    return KERR_TIMEDOUT;
  }
  conn.retxTimer = conn.rtoTicks << minI32(conn.retxCount, 4);

  if (outRetxSegPtr == 0 || outRetxSegCap < TCP_HDR_LEN) return KERR_NOSPC;

  if (conn.state == TCP_SYN_SENT) {
    return tcpBuildSegment(
      outRetxSegPtr,
      outRetxSegCap,
      conn.localIp,
      conn.remoteIp,
      conn.localPort,
      conn.remotePort,
      conn.iss,
      0 as u32,
      TCP_SYN,
      conn.rcvWnd,
      0 as usize,
      0
    );
  }

  if (conn.state == TCP_SYN_RCVD) {
    return tcpBuildSegment(
      outRetxSegPtr,
      outRetxSegCap,
      conn.localIp,
      conn.remoteIp,
      conn.localPort,
      conn.remotePort,
      conn.iss,
      conn.rcvNxt,
      TCP_SYN | TCP_ACK,
      conn.rcvWnd,
      0 as usize,
      0
    );
  }

  if (conn.txLen > 0 && conn.txCap > 0) {
    let chunk: i32 = minI32(conn.txLen, outRetxSegCap - TCP_HDR_LEN);
    if (conn.mss > 0 && conn.mss < chunk) chunk = conn.mss;
    if (chunk <= 0) return KERR_NOSPC;
    ringPeek(
      conn.txBufPtr,
      conn.txCap,
      conn.txHead,
      outRetxSegPtr + (TCP_HDR_LEN as usize),
      chunk
    );
    return tcpFinalizeSegment(
      outRetxSegPtr,
      conn.localIp,
      conn.remoteIp,
      conn.localPort,
      conn.remotePort,
      conn.sndUna,
      conn.rcvNxt,
      TCP_PSH | TCP_ACK,
      conn.rcvWnd,
      chunk
    );
  }

  if (conn.state == TCP_FIN_WAIT_1 || conn.state == TCP_LAST_ACK || conn.state == TCP_CLOSING) {
    return tcpBuildSegment(
      outRetxSegPtr,
      outRetxSegCap,
      conn.localIp,
      conn.remoteIp,
      conn.localPort,
      conn.remotePort,
      conn.sndNxt - (1 as u32),
      conn.rcvNxt,
      TCP_FIN | TCP_ACK,
      conn.rcvWnd,
      0 as usize,
      0
    );
  }

  return 0;
}

export function tcpRxAvailable(connPtr: usize): i32 {
  if (connPtr == 0) return 0;
  return changetype<TcpConn>(connPtr).rxLen;
}

export function tcpTxPending(connPtr: usize): i32 {
  if (connPtr == 0) return 0;
  return changetype<TcpConn>(connPtr).txLen;
}
