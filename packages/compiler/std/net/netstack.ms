// SPDX-License-Identifier: AGPL-3.0-or-later
// Minimal Ethernet / ARP / IPv4 / UDP zero-allocation network stack.

export function be16(v: i32): i32 {
  return ((v & 0xFF) << 8) | ((v >> 8) & 0xFF);
}

export function putBe16(buf: usize, off: i32, val: i32): void {
  store<u8>(buf + (off as usize), ((val >> 8) & 0xFF) as u8);
  store<u8>(buf + ((off + 1) as usize), (val & 0xFF) as u8);
}

export function putBe32(buf: usize, off: i32, val: i32): void {
  store<u8>(buf + (off as usize), ((val >> 24) & 0xFF) as u8);
  store<u8>(buf + ((off + 1) as usize), ((val >> 16) & 0xFF) as u8);
  store<u8>(buf + ((off + 2) as usize), ((val >> 8) & 0xFF) as u8);
  store<u8>(buf + ((off + 3) as usize), (val & 0xFF) as u8);
}

export function getBe16(buf: usize, off: i32): i32 {
  return (
    ((load<u8>(buf + (off as usize)) as i32) << 8) |
    (load<u8>(buf + ((off + 1) as usize)) as i32)
  );
}

export function getBe32(buf: usize, off: i32): i32 {
  return (
    ((load<u8>(buf + (off as usize)) as i32) << 24) |
    ((load<u8>(buf + ((off + 1) as usize)) as i32) << 16) |
    ((load<u8>(buf + ((off + 2) as usize)) as i32) << 8) |
    (load<u8>(buf + ((off + 3) as usize)) as i32)
  );
}

export function netChecksum16(buf: usize, len: i32): i32 {
  let sum: i32 = 0;
  let i: i32 = 0;
  while (i + 1 < len) {
    let word: i32 =
      ((load<u8>(buf + (i as usize)) as i32) << 8) |
      (load<u8>(buf + ((i + 1) as usize)) as i32);
    sum += word;
    i += 2;
  }
  if (i < len) {
    sum += (load<u8>(buf + (i as usize)) as i32) << 8;
  }
  while ((sum >> 16) != 0) {
    sum = (sum & 0xFFFF) + (sum >> 16);
  }
  return (~sum) & 0xFFFF;
}

export function netBuildArpRequest(
  outBuf: usize,
  srcMacPtr: usize,
  srcIp: i32,
  targetIp: i32
): i32 {
  // Ethernet header (14 bytes): broadcast dst, src MAC, EtherType 0x0806
  for (let i: i32 = 0; i < 6; i++) {
    store<u8>(outBuf + (i as usize), 0xFF as u8);
    store<u8>(outBuf + ((6 + i) as usize), load<u8>(srcMacPtr + (i as usize)));
  }
  putBe16(outBuf, 12, 0x0806);

  // ARP payload (28 bytes)
  putBe16(outBuf, 14, 1); // HTYPE: Ethernet
  putBe16(outBuf, 16, 0x0800); // PTYPE: IPv4
  store<u8>(outBuf + 18, 6 as u8); // HLEN
  store<u8>(outBuf + 19, 4 as u8); // PLEN
  putBe16(outBuf, 20, 1); // OPER: Request

  for (let i: i32 = 0; i < 6; i++) {
    store<u8>(outBuf + ((22 + i) as usize), load<u8>(srcMacPtr + (i as usize)));
    store<u8>(outBuf + ((32 + i) as usize), 0 as u8);
  }
  putBe32(outBuf, 28, srcIp);
  putBe32(outBuf, 38, targetIp);
  return 42;
}

export function netIsArpReplyFrom(
  frame: usize,
  len: i32,
  expectedIp: i32
): i32 {
  if (len < 42) return 0;
  if (getBe16(frame, 12) != 0x0806) return 0;
  if (getBe16(frame, 20) != 2) return 0;
  if (getBe32(frame, 28) != expectedIp) return 0;
  return 1;
}

export function netBuildUdpPacket(
  outBuf: usize,
  srcMac: usize,
  dstMac: usize,
  srcIp: i32,
  dstIp: i32,
  srcPort: i32,
  dstPort: i32,
  payload: usize,
  payloadLen: i32
): i32 {
  let pLen: i32 = payloadLen > 0 ? payloadLen : 0;

  // Ethernet header (14 bytes)
  for (let i: i32 = 0; i < 6; i++) {
    store<u8>(outBuf + (i as usize), load<u8>(dstMac + (i as usize)));
    store<u8>(outBuf + ((6 + i) as usize), load<u8>(srcMac + (i as usize)));
  }
  putBe16(outBuf, 12, 0x0800);

  // IPv4 header (20 bytes)
  store<u8>(outBuf + 14, 0x45 as u8);
  store<u8>(outBuf + 15, 0 as u8);
  putBe16(outBuf, 16, 28 + pLen);
  putBe16(outBuf, 18, 0);
  putBe16(outBuf, 20, 0);
  store<u8>(outBuf + 22, 64 as u8);
  store<u8>(outBuf + 23, 17 as u8);
  putBe16(outBuf, 24, 0);
  putBe32(outBuf, 26, srcIp);
  putBe32(outBuf, 30, dstIp);

  let ipCsum: i32 = netChecksum16(outBuf + 14, 20);
  putBe16(outBuf, 24, ipCsum);

  // UDP header (8 bytes)
  putBe16(outBuf, 34, srcPort);
  putBe16(outBuf, 36, dstPort);
  putBe16(outBuf, 38, 8 + pLen);
  putBe16(outBuf, 40, 0);

  if (payload != 0) {
    for (let i: i32 = 0; i < pLen; i++) {
      store<u8>(outBuf + ((42 + i) as usize), load<u8>(payload + (i as usize)));
    }
  }
  return 42 + pLen;
}

export function netParseUdpPayload(
  frame: usize,
  len: i32,
  outPortPtr: usize,
  outPayloadPtr: usize
): i32 {
  if (len < 42) return -1;
  if (getBe16(frame, 12) != 0x0800) return -1;

  let verIhl: i32 = load<u8>(frame + 14) as i32;
  if ((verIhl >> 4) != 4) return -1;
  let ihlBytes: i32 = (verIhl & 0x0F) * 4;
  if (ihlBytes < 20 || 14 + ihlBytes + 8 > len) return -1;

  if (netChecksum16(frame + 14, ihlBytes) != 0) return -1;
  if ((load<u8>(frame + 23) as i32) != 17) return -1;

  let ipTotLen: i32 = getBe16(frame, 16);
  if (ipTotLen < ihlBytes + 8 || 14 + ipTotLen > len) return -1;

  let udpOff: i32 = 14 + ihlBytes;
  let dstPort: i32 = getBe16(frame, udpOff + 2);
  let udpLen: i32 = getBe16(frame, udpOff + 4);
  if (udpLen < 8 || udpOff + udpLen > 14 + ipTotLen) return -1;

  let payloadLen: i32 = udpLen - 8;
  if (outPortPtr != 0) {
    store<i32>(outPortPtr, dstPort);
  }
  if (outPayloadPtr != 0) {
    let srcOff: i32 = udpOff + 8;
    for (let i: i32 = 0; i < payloadLen; i++) {
      store<u8>(
        outPayloadPtr + (i as usize),
        load<u8>(frame + ((srcOff + i) as usize))
      );
    }
  }
  return payloadLen;
}
