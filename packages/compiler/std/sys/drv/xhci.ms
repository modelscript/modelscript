// SPDX-License-Identifier: AGPL-3.0-or-later
// xHCI USB 3.x Host Controller Command/Event TRB Ring Driver + USB HID Input Bridge.
// Zero-allocation: drives Command Ring TRBs, Doorbell registers, Event Ring, & feeds HidPs2State.

import { KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../core/types";
import { stdAlloc } from "../../alloc/arena";
import { hidPs2PushUsbBootKbdReport, hidPs2PushUsbBootMouseReport } from "./hid_ps2";

export const XHCI_CAP_CAPLENGTH: usize = 0x00 as usize;
export const XHCI_CAP_HCSPARAMS1: usize = 0x04 as usize;
export const XHCI_CAP_HCCPARAMS1: usize = 0x10 as usize;
export const XHCI_CAP_DBOFF: usize = 0x14 as usize;
export const XHCI_CAP_RTSOFF: usize = 0x18 as usize;

export const XHCI_OP_USBCMD: usize = 0x00 as usize;
export const XHCI_OP_USBSTS: usize = 0x04 as usize;
export const XHCI_OP_CRCR_LO: usize = 0x18 as usize;
export const XHCI_OP_CRCR_HI: usize = 0x1C as usize;
export const XHCI_OP_DCBAAP_LO: usize = 0x30 as usize;
export const XHCI_OP_DCBAAP_HI: usize = 0x34 as usize;
export const XHCI_OP_CONFIG: usize = 0x38 as usize;
export const XHCI_OP_PORTSC_BASE: usize = 0x400 as usize;

export const XHCI_TRB_NORMAL: i32 = 1;
export const XHCI_TRB_SETUP_STAGE: i32 = 2;
export const XHCI_TRB_DATA_STAGE: i32 = 3;
export const XHCI_TRB_STATUS_STAGE: i32 = 4;
export const XHCI_TRB_ENABLE_SLOT: i32 = 9;
export const XHCI_TRB_ADDRESS_DEV: i32 = 11;
export const XHCI_TRB_CONFIGURE_EP: i32 = 12;
export const XHCI_TRB_NOP_CMD: i32 = 23;
export const XHCI_TRB_TRANSFER_EVENT: i32 = 32;
export const XHCI_TRB_CMD_COMPLETE: i32 = 33;

export const XHCI_CBW_SIG: i32 = 0x43425355;
export const XHCI_CSW_SIG: i32 = 0x53425355;
export const SCSI_CMD_INQUIRY: u8 = 0x12 as u8;
export const SCSI_CMD_READ_CAPACITY_10: u8 = 0x25 as u8;
export const SCSI_CMD_READ_10: u8 = 0x28 as u8;
export const SCSI_CMD_WRITE_10: u8 = 0x2A as u8;

export struct XhciTrb {
  paramLo: i32;
  paramHi: i32;
  status: i32;
  control: i32;
}

export struct XhciDev {
  mmioBase: usize;
  opBase: usize;
  dbBase: usize;
  rtBase: usize;
  cmdRingPtr: usize;
  evtRingPtr: usize;
  ringSize: i32;
  cmdEnqueueIdx: i32;
  cmdCycle: i32;
  cmdSimIdx: i32;
  evtDequeueIdx: i32;
  evtCycle: i32;
  evtSimIdx: i32;
  cmdsCompleted: i64;
  hidEventsBridged: i64;
  ctxSize: i32;
  dcbaaPtr: usize;
  erstPtr: usize;
  devCtxPtr: usize;
  inCtxPtr: usize;
  ep0RingPtr: usize;
  ep0EnqueueIdx: i32;
  ep0Cycle: i32;
  bulkOutRingPtr: usize;
  bulkOutEnqueueIdx: i32;
  bulkOutCycle: i32;
  bulkInRingPtr: usize;
  bulkInEnqueueIdx: i32;
  bulkInCycle: i32;
  mscSlotId: i32;
  mscPortId: i32;
  mscSpeed: i32;
  bulkOutEpNum: i32;
  bulkOutDci: i32;
  bulkOutMps: i32;
  bulkInEpNum: i32;
  bulkInDci: i32;
  bulkInMps: i32;
  mscTag: i32;
  mscReady: i32;
  mscScratchPtr: usize;
  mscTotalSectors: i64;
  mscBlockSize: i32;
  hwEvtDeqIdx: i32;
  hwEvtCycle: i32;
  hidSlotId: i32;
  hidPortId: i32;
  hidSpeed: i32;
  hidIfaceNum: i32;
  hidIsMouse: i32;
  hidIntEpNum: i32;
  hidIntDci: i32;
  hidIntMps: i32;
  hidIntRingPtr: usize;
  hidIntEnqueueIdx: i32;
  hidIntCycle: i32;
  hidEp0RingPtr: usize;
  hidEp0EnqueueIdx: i32;
  hidEp0Cycle: i32;
  hidDevCtxPtr: usize;
  hidInCtxPtr: usize;
  hidReportBufPtr: usize;
  hidReady: i32;
  hidLastPollMs: i64;
  mscRoute: i32;
  hidRoute: i32;
}

export fn xhciRequiredBytes(ringSize: i32): i32 {
  let n: i32 = ringSize > 0 ? ringSize : 16;
  // Command Ring (n * 16) + Event Ring (n * 16)
  return n * 32;
}

@no_alloc
export fn xhciSimSetup(mmioBase: usize): void {
  if (mmioBase == 0) return;
  memZero(mmioBase, 4096);
  volatileStore<u8>(mmioBase + XHCI_CAP_CAPLENGTH, 0x20 as u8);
  volatileStore<i32>(mmioBase + XHCI_CAP_DBOFF, 0x400);
  volatileStore<i32>(mmioBase + XHCI_CAP_RTSOFF, 0x800);
  ioBarrier();
}

@no_alloc
export fn xhciInitAt(
  devPtr: usize,
  mmioBase: usize,
  ringMemPtr: usize,
  ringSize: i32
): i32 {
  if (devPtr == 0 || mmioBase == 0 || ringMemPtr == 0 || ringSize <= 1) return KERR_INVAL;
  ioBarrier();
  let capLen: i32 = volatileLoad<u8>(mmioBase + XHCI_CAP_CAPLENGTH) as i32;
  if (capLen <= 0) return KERR_INVAL;
  let dbOff: i32 = volatileLoad<i32>(mmioBase + XHCI_CAP_DBOFF) & (~3);
  let rtOff: i32 = volatileLoad<i32>(mmioBase + XHCI_CAP_RTSOFF) & (~31);

  let opBase: usize = mmioBase + (capLen as usize);
  let dbBase: usize = mmioBase + (dbOff as usize);
  let rtBase: usize = mmioBase + (rtOff as usize);

  memZero(devPtr, sizeof(XhciDev));
  memZero(ringMemPtr, xhciRequiredBytes(ringSize));
  let cmdRingPtr: usize = ringMemPtr;
  let evtRingPtr: usize = ringMemPtr + ((ringSize * 16) as usize);

  // Set Command Ring Pointer & Run Bit (USBCMD.RS = 1)
  volatileStore<i32>(opBase + XHCI_OP_CRCR_LO, ((cmdRingPtr as i64) as i32) | 1);
  let cmd: i32 = volatileLoad<i32>(opBase + XHCI_OP_USBCMD);
  volatileStore<i32>(opBase + XHCI_OP_USBCMD, cmd | 1);
  ioBarrier();

  let d: XhciDev = changetype<XhciDev>(devPtr);
  d.mmioBase = mmioBase;
  d.opBase = opBase;
  d.dbBase = dbBase;
  d.rtBase = rtBase;
  d.cmdRingPtr = cmdRingPtr;
  d.evtRingPtr = evtRingPtr;
  d.ringSize = ringSize;
  d.cmdCycle = 1;
  d.evtCycle = 1;
  return KERR_OK;
}

@no_alloc
export fn xhciEnqueueCmdTrb(
  devPtr: usize,
  trbType: i32,
  paramLo: i32,
  paramHi: i32
): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  if (d.cmdRingPtr == 0 || d.ringSize <= 1) return KERR_INVAL;

  let idx: i32 = d.cmdEnqueueIdx;
  let trbPtr: usize = d.cmdRingPtr + ((idx * 16) as usize);
  let t: XhciTrb = changetype<XhciTrb>(trbPtr);
  t.paramLo = paramLo;
  t.paramHi = paramHi;
  t.status = 0;
  t.control = ((trbType & 0x3F) << 10) | (d.cmdCycle & 1);
  ioBarrier();

  let nxt: i32 = idx + 1;
  if (nxt >= d.ringSize) {
    nxt = 0;
    d.cmdCycle = d.cmdCycle ^ 1;
  }
  d.cmdEnqueueIdx = nxt;

  // Ring Doorbell 0 (Host Controller Command Ring)
  volatileStore<i32>(d.dbBase, 0);
  ioBarrier();
  return KERR_OK;
}

@no_alloc
export fn xhciSimProcessCmdRing(devPtr: usize): i32 {
  if (devPtr == 0) return KERR_INVAL;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  let processed: i32 = 0;

  while (d.cmdSimIdx != d.cmdEnqueueIdx) {
    let cmdPtr: usize = d.cmdRingPtr + ((d.cmdSimIdx * 16) as usize);
    let cTrb: XhciTrb = changetype<XhciTrb>(cmdPtr);
    let trbType: i32 = (cTrb.control >> 10) & 0x3F;

    // Emit Command Completion Event TRB into Event Ring
    let evPtr: usize = d.evtRingPtr + ((d.evtSimIdx * 16) as usize);
    let eTrb: XhciTrb = changetype<XhciTrb>(evPtr);
    eTrb.paramLo = (cmdPtr as i64) as i32;
    eTrb.paramHi = trbType;
    eTrb.status = (1 << 24); // Completion Code = 1 (SUCCESS)
    eTrb.control = (XHCI_TRB_CMD_COMPLETE << 10) | (d.evtCycle & 1);

    d.cmdSimIdx = (d.cmdSimIdx + 1) % d.ringSize;
    d.evtSimIdx = (d.evtSimIdx + 1) % d.ringSize;
    d.cmdsCompleted = d.cmdsCompleted + (1 as i64);
    processed = processed + 1;
  }
  return processed;
}

@no_alloc
export fn xhciPollEventTrb(devPtr: usize, outTrbPtr: usize): i32 {
  if (devPtr == 0 || outTrbPtr == 0) return KERR_INVAL;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  if (d.evtDequeueIdx == d.evtSimIdx) return 0;

  let srcPtr: usize = d.evtRingPtr + ((d.evtDequeueIdx * 16) as usize);
  let s: XhciTrb = changetype<XhciTrb>(srcPtr);
  let dst: XhciTrb = changetype<XhciTrb>(outTrbPtr);
  dst.paramLo = s.paramLo;
  dst.paramHi = s.paramHi;
  dst.status = s.status;
  dst.control = s.control;

  d.evtDequeueIdx = (d.evtDequeueIdx + 1) % d.ringSize;
  return 1;
}

@no_alloc
export fn xhciBridgeHidTransferTrb(
  devPtr: usize,
  reportBufPtr: usize,
  hidPs2StatePtr: usize,
  isMouse: i32
): i32 {
  if (devPtr == 0 || reportBufPtr == 0 || hidPs2StatePtr == 0) return KERR_INVAL;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  let rc: i32 = isMouse != 0
    ? hidPs2PushUsbBootMouseReport(hidPs2StatePtr, reportBufPtr)
    : hidPs2PushUsbBootKbdReport(hidPs2StatePtr, reportBufPtr);
  if (rc == KERR_OK) {
    d.hidEventsBridged = d.hidEventsBridged + (1 as i64);
  }
  return rc;
}

function xhciAllocAligned64(bytes: i32): usize {
  let raw: usize = stdAlloc(bytes + 4096);
  if (raw == 0) return 0;
  let aligned: usize = (raw + (4095 as usize)) & ((~(4095 as i64)) as usize);
  memZero(aligned, bytes);
  return aligned;
}

function xhciHwPollEvent(d: XhciDev, wantType: i32, outStatus: usize, outControl: usize): i32 {
  for (let iter: i32 = 0; iter < 5000000; iter++) {
    let evPtr: usize = d.evtRingPtr + ((d.hwEvtDeqIdx * 16) as usize);
    let ctrl: i32 = volatileLoad<i32>(evPtr + 12);
    if ((ctrl & 1) == (d.hwEvtCycle & 1)) {
      let st: i32 = volatileLoad<i32>(evPtr + 8);
      let trbType: i32 = (ctrl >> 10) & 0x3F;
      let nxt: i32 = d.hwEvtDeqIdx + 1;
      if (nxt >= d.ringSize) {
        nxt = 0;
        d.hwEvtCycle = d.hwEvtCycle ^ 1;
      }
      d.hwEvtDeqIdx = nxt;
      let nextPtr: usize = d.evtRingPtr + ((nxt * 16) as usize);
      let ir0: usize = d.rtBase + (0x20 as usize);
      volatileStore<i32>(ir0 + 0x18, (((nextPtr as i64) as i32) & (~15)) | 8);
      volatileStore<i32>(ir0 + 0x1C, ((nextPtr as i64) >> 32) as i32);
      ioBarrier();
      if (wantType == 0 || trbType == wantType) {
        if (outStatus != 0) store<i32>(outStatus, st);
        if (outControl != 0) store<i32>(outControl, ctrl);
        return 1;
      }
    }
    ioBarrier();
  }
  return 0;
}

function xhciHwCmd(d: XhciDev, trbType: i32, paramLo: i32, paramHi: i32, slotId: i32, outCtrl: usize): i32 {
  let idx: i32 = d.cmdEnqueueIdx;
  if (idx >= d.ringSize - 1) {
    let lnk: usize = d.cmdRingPtr + ((idx * 16) as usize);
    volatileStore<i32>(lnk + 0, (d.cmdRingPtr as i64) as i32);
    volatileStore<i32>(lnk + 4, ((d.cmdRingPtr as i64) >> 32) as i32);
    volatileStore<i32>(lnk + 8, 0);
    volatileStore<i32>(lnk + 12, (6 << 10) | (1 << 1) | (d.cmdCycle & 1));
    d.cmdCycle = d.cmdCycle ^ 1;
    idx = 0;
  }
  let trbPtr: usize = d.cmdRingPtr + ((idx * 16) as usize);
  volatileStore<i32>(trbPtr + 0, paramLo);
  volatileStore<i32>(trbPtr + 4, paramHi);
  volatileStore<i32>(trbPtr + 8, 0);
  volatileStore<i32>(trbPtr + 12, ((slotId & 0xFF) << 24) | ((trbType & 0x3F) << 10) | (d.cmdCycle & 1));
  ioBarrier();
  d.cmdEnqueueIdx = idx + 1;
  volatileStore<i32>(d.dbBase, 0);
  ioBarrier();

  let evSt: usize = d.mscScratchPtr + 2048;
  let evCt: usize = d.mscScratchPtr + 2056;
  if (xhciHwPollEvent(d, XHCI_TRB_CMD_COMPLETE, evSt, evCt) != 1) return -1;
  let cc: i32 = (load<i32>(evSt) >> 24) & 0xFF;
  if (outCtrl != 0) store<i32>(outCtrl, load<i32>(evCt));
  return cc == 1 ? 0 : -cc;
}

function xhciEp0PushTrbSlot(
  d: XhciDev,
  isHid: i32,
  pLo: i32,
  pHi: i32,
  st: i32,
  ctrlNoCycle: i32
): void {
  let ring: usize = isHid != 0 ? d.hidEp0RingPtr : d.ep0RingPtr;
  let idx: i32 = isHid != 0 ? d.hidEp0EnqueueIdx : d.ep0EnqueueIdx;
  let cyc: i32 = isHid != 0 ? d.hidEp0Cycle : d.ep0Cycle;
  if (idx >= 15) {
    let lnk: usize = ring + ((idx * 16) as usize);
    volatileStore<i32>(lnk + 0, (ring as i64) as i32);
    volatileStore<i32>(lnk + 4, ((ring as i64) >> 32) as i32);
    volatileStore<i32>(lnk + 8, 0);
    volatileStore<i32>(lnk + 12, (6 << 10) | (1 << 1) | (cyc & 1));
    cyc = cyc ^ 1;
    idx = 0;
  }
  let trb: usize = ring + ((idx * 16) as usize);
  volatileStore<i32>(trb + 0, pLo);
  volatileStore<i32>(trb + 4, pHi);
  volatileStore<i32>(trb + 8, st);
  volatileStore<i32>(trb + 12, ctrlNoCycle | (cyc & 1));
  idx += 1;
  if (isHid != 0) {
    d.hidEp0EnqueueIdx = idx;
    d.hidEp0Cycle = cyc;
  } else {
    d.ep0EnqueueIdx = idx;
    d.ep0Cycle = cyc;
  }
}

function xhciEp0ControlSlot(
  d: XhciDev,
  slotId: i32,
  isHid: i32,
  bmReqType: i32,
  bReq: i32,
  wVal: i32,
  wIdx: i32,
  wLen: i32,
  dataBuf: usize
): i32 {
  let isIn: i32 = (bmReqType & 0x80) != 0 ? 1 : 0;
  let trt: i32 = wLen == 0 ? 0 : (isIn != 0 ? 3 : 2);
  let setupLo: i32 = (bmReqType & 0xFF) | ((bReq & 0xFF) << 8) | ((wVal & 0xFFFF) << 16);
  let setupHi: i32 = (wIdx & 0xFFFF) | ((wLen & 0xFFFF) << 16);
  xhciEp0PushTrbSlot(d, isHid, setupLo, setupHi, 8, (1 << 6) | (XHCI_TRB_SETUP_STAGE << 10) | (trt << 16));
  if (wLen > 0) {
    xhciEp0PushTrbSlot(
      d,
      isHid,
      (dataBuf as i64) as i32,
      ((dataBuf as i64) >> 32) as i32,
      wLen,
      (XHCI_TRB_DATA_STAGE << 10) | (isIn << 16)
    );
  }
  let statDir: i32 = (wLen > 0 && isIn != 0) ? 0 : 1;
  xhciEp0PushTrbSlot(d, isHid, 0, 0, 0, (1 << 5) | (XHCI_TRB_STATUS_STAGE << 10) | (statDir << 16));
  ioBarrier();
  volatileStore<i32>(d.dbBase + ((slotId * 4) as usize), 1);
  ioBarrier();

  let evSt: usize = d.mscScratchPtr + 2048;
  if (xhciHwPollEvent(d, XHCI_TRB_TRANSFER_EVENT, evSt, 0) != 1) return -1;
  let cc: i32 = (load<i32>(evSt) >> 24) & 0xFF;
  return (cc == 1 || cc == 13) ? 0 : -cc;
}

function xhciEp0Control(
  d: XhciDev,
  bmReqType: i32,
  bReq: i32,
  wVal: i32,
  wIdx: i32,
  wLen: i32,
  dataBuf: usize
): i32 {
  return xhciEp0ControlSlot(d, d.mscSlotId, 0, bmReqType, bReq, wVal, wIdx, wLen, dataBuf);
}

function xhciEp0InitRing(ringPtr: usize): void {
  memZero(ringPtr, 16 * 16 + 16);
  store<i32>(ringPtr + 256, 0);
  store<i32>(ringPtr + 260, 1);
}

function xhciEp0PushTrbRing(
  ring: usize,
  pLo: i32,
  pHi: i32,
  st: i32,
  ctrlNoCycle: i32
): void {
  let idx: i32 = load<i32>(ring + 256);
  let cyc: i32 = load<i32>(ring + 260);
  if (idx >= 15) {
    let lnk: usize = ring + ((idx * 16) as usize);
    volatileStore<i32>(lnk + 0, (ring as i64) as i32);
    volatileStore<i32>(lnk + 4, ((ring as i64) >> 32) as i32);
    volatileStore<i32>(lnk + 8, 0);
    volatileStore<i32>(lnk + 12, (6 << 10) | (1 << 1) | (cyc & 1));
    cyc = cyc ^ 1;
    idx = 0;
  }
  let trb: usize = ring + ((idx * 16) as usize);
  volatileStore<i32>(trb + 0, pLo);
  volatileStore<i32>(trb + 4, pHi);
  volatileStore<i32>(trb + 8, st);
  volatileStore<i32>(trb + 12, ctrlNoCycle | (cyc & 1));
  store<i32>(ring + 256, idx + 1);
  store<i32>(ring + 260, cyc);
}

function xhciEp0ControlRing(
  d: XhciDev,
  slotId: i32,
  ring: usize,
  bmReqType: i32,
  bReq: i32,
  wVal: i32,
  wIdx: i32,
  wLen: i32,
  dataBuf: usize
): i32 {
  let isIn: i32 = (bmReqType & 0x80) != 0 ? 1 : 0;
  let trt: i32 = wLen == 0 ? 0 : (isIn != 0 ? 3 : 2);
  let setupLo: i32 = (bmReqType & 0xFF) | ((bReq & 0xFF) << 8) | ((wVal & 0xFFFF) << 16);
  let setupHi: i32 = (wIdx & 0xFFFF) | ((wLen & 0xFFFF) << 16);
  xhciEp0PushTrbRing(ring, setupLo, setupHi, 8, (1 << 6) | (XHCI_TRB_SETUP_STAGE << 10) | (trt << 16));
  if (wLen > 0) {
    xhciEp0PushTrbRing(
      ring,
      (dataBuf as i64) as i32,
      ((dataBuf as i64) >> 32) as i32,
      wLen,
      (XHCI_TRB_DATA_STAGE << 10) | (isIn << 16)
    );
  }
  let statDir: i32 = (wLen > 0 && isIn != 0) ? 0 : 1;
  xhciEp0PushTrbRing(ring, 0, 0, 0, (1 << 5) | (XHCI_TRB_STATUS_STAGE << 10) | (statDir << 16));
  ioBarrier();
  volatileStore<i32>(d.dbBase + ((slotId * 4) as usize), 1);
  ioBarrier();

  let evSt: usize = d.mscScratchPtr + 2048;
  if (xhciHwPollEvent(d, XHCI_TRB_TRANSFER_EVENT, evSt, 0) != 1) return -1;
  let cc: i32 = (load<i32>(evSt) >> 24) & 0xFF;
  return (cc == 1 || cc == 13) ? 0 : -cc;
}

function xhciBulkXfer(d: XhciDev, isIn: i32, buf: usize, len: i32): i32 {
  let ring: usize = isIn != 0 ? d.bulkInRingPtr : d.bulkOutRingPtr;
  let idx: i32 = isIn != 0 ? d.bulkInEnqueueIdx : d.bulkOutEnqueueIdx;
  let cyc: i32 = isIn != 0 ? d.bulkInCycle : d.bulkOutCycle;
  let dci: i32 = isIn != 0 ? d.bulkInDci : d.bulkOutDci;

  if (idx >= 15) {
    let lnk: usize = ring + ((idx * 16) as usize);
    volatileStore<i32>(lnk + 0, (ring as i64) as i32);
    volatileStore<i32>(lnk + 4, ((ring as i64) >> 32) as i32);
    volatileStore<i32>(lnk + 8, 0);
    volatileStore<i32>(lnk + 12, (6 << 10) | (1 << 1) | (cyc & 1));
    cyc = cyc ^ 1;
    idx = 0;
  }
  let trb: usize = ring + ((idx * 16) as usize);
  volatileStore<i32>(trb + 0, (buf as i64) as i32);
  volatileStore<i32>(trb + 4, ((buf as i64) >> 32) as i32);
  volatileStore<i32>(trb + 8, len);
  volatileStore<i32>(trb + 12, (1 << 5) | (XHCI_TRB_NORMAL << 10) | (cyc & 1));
  ioBarrier();
  idx += 1;
  if (isIn != 0) {
    d.bulkInEnqueueIdx = idx;
    d.bulkInCycle = cyc;
  } else {
    d.bulkOutEnqueueIdx = idx;
    d.bulkOutCycle = cyc;
  }

  volatileStore<i32>(d.dbBase + ((d.mscSlotId * 4) as usize), dci);
  ioBarrier();

  let evSt: usize = d.mscScratchPtr + 2048;
  if (xhciHwPollEvent(d, XHCI_TRB_TRANSFER_EVENT, evSt, 0) != 1) return -1;
  let cc: i32 = (load<i32>(evSt) >> 24) & 0xFF;
  return (cc == 1 || cc == 13) ? 0 : -cc;
}

function xhciEnsureControllerReady(d: XhciDev): i32 {
  if (d.mmioBase == 0 || d.opBase == 0 || d.cmdRingPtr == 0 || d.evtRingPtr == 0) return -1;
  let hcs1: i32 = volatileLoad<i32>(d.mmioBase + XHCI_CAP_HCSPARAMS1);
  let maxSlots: i32 = hcs1 & 0xFF;
  let maxPorts: i32 = (hcs1 >> 24) & 0xFF;
  if (maxSlots <= 0 || maxPorts <= 0) return -1;

  if (d.dcbaaPtr != 0 && d.erstPtr != 0 && d.mscScratchPtr != 0) {
    if (d.inCtxPtr == 0) d.inCtxPtr = xhciAllocAligned64(33 * d.ctxSize);
    return maxPorts;
  }

  let hcc1: i32 = volatileLoad<i32>(d.mmioBase + XHCI_CAP_HCCPARAMS1);
  let ctxSize: i32 = ((hcc1 >> 2) & 1) != 0 ? 64 : 32;
  d.ctxSize = ctxSize;

  d.mscScratchPtr = xhciAllocAligned64(4096);
  d.dcbaaPtr = xhciAllocAligned64((maxSlots + 1) * 8);
  d.erstPtr = xhciAllocAligned64(64);
  if (d.inCtxPtr == 0) d.inCtxPtr = xhciAllocAligned64(33 * ctxSize);
  if (d.mscScratchPtr == 0 || d.dcbaaPtr == 0 || d.erstPtr == 0 || d.inCtxPtr == 0) return -1;
  memZero(d.mscScratchPtr, 4096);
  memZero(d.dcbaaPtr, (maxSlots + 1) * 8);
  memZero(d.erstPtr, 64);

  // Halt and Reset controller (HCRST) so any BIOS/SeaBIOS slot state is cleared
  let cmd: i32 = volatileLoad<i32>(d.opBase + XHCI_OP_USBCMD);
  volatileStore<i32>(d.opBase + XHCI_OP_USBCMD, cmd & (~1));
  ioBarrier();
  for (let h: i32 = 0; h < 100000; h++) {
    if ((volatileLoad<i32>(d.opBase + XHCI_OP_USBSTS) & 1) != 0) break;
  }
  volatileStore<i32>(d.opBase + XHCI_OP_USBCMD, 2);
  ioBarrier();
  for (let rst: i32 = 0; rst < 1000000; rst++) {
    let c2: i32 = volatileLoad<i32>(d.opBase + XHCI_OP_USBCMD);
    let s2: i32 = volatileLoad<i32>(d.opBase + XHCI_OP_USBSTS);
    if ((c2 & 2) == 0 && (s2 & (1 << 11)) == 0) break;
  }

  memZero(d.cmdRingPtr, d.ringSize * 16);
  memZero(d.evtRingPtr, d.ringSize * 16);
  d.cmdEnqueueIdx = 0;
  d.cmdCycle = 1;
  d.hwEvtDeqIdx = 0;
  d.hwEvtCycle = 1;

  volatileStore<i32>(d.opBase + XHCI_OP_CONFIG, maxSlots);
  volatileStore<i32>(d.opBase + XHCI_OP_DCBAAP_LO, (d.dcbaaPtr as i64) as i32);
  volatileStore<i32>(d.opBase + XHCI_OP_DCBAAP_HI, ((d.dcbaaPtr as i64) >> 32) as i32);
  volatileStore<i32>(d.opBase + XHCI_OP_CRCR_LO, ((d.cmdRingPtr as i64) as i32) | 1);
  volatileStore<i32>(d.opBase + XHCI_OP_CRCR_HI, ((d.cmdRingPtr as i64) >> 32) as i32);

  store<i64>(d.erstPtr + 0, d.evtRingPtr as i64);
  store<i32>(d.erstPtr + 8, d.ringSize);
  store<i32>(d.erstPtr + 12, 0);

  let ir0: usize = d.rtBase + (0x20 as usize);
  volatileStore<i32>(ir0 + 0x08, 1);
  volatileStore<i32>(ir0 + 0x18, (d.evtRingPtr as i64) as i32);
  volatileStore<i32>(ir0 + 0x1C, ((d.evtRingPtr as i64) >> 32) as i32);
  volatileStore<i32>(ir0 + 0x10, (d.erstPtr as i64) as i32);
  volatileStore<i32>(ir0 + 0x14, ((d.erstPtr as i64) >> 32) as i32);
  ioBarrier();

  volatileStore<i32>(d.opBase + XHCI_OP_USBCMD, 1);
  ioBarrier();
  for (let r: i32 = 0; r < 100000; r++) {
    if ((volatileLoad<i32>(d.opBase + XHCI_OP_USBSTS) & 1) == 0) break;
  }
  return maxPorts;
}

function xhciPopulateSlotCtx(
  slotCtx: usize,
  routeString: i32,
  speed: i32,
  maxDci: i32,
  rootPortId: i32,
  isHub: i32,
  nbrPorts: i32,
  parentHubSlotId: i32,
  parentPort: i32,
  parentHubSpeed: i32
): void {
  let dw0: i32 = (routeString & 0xFFFFF) | ((speed & 0xF) << 20) | ((maxDci & 0x1F) << 27);
  if (isHub != 0) dw0 = dw0 | (1 << 26);
  store<i32>(slotCtx + 0, dw0);
  let dw1: i32 = (rootPortId & 0xFF) << 16;
  if (isHub != 0) dw1 = dw1 | ((nbrPorts & 0xFF) << 24);
  store<i32>(slotCtx + 4, dw1);
  if (parentHubSlotId > 0 && (parentHubSpeed == 3 || parentHubSpeed == 0) && (speed == 1 || speed == 2)) {
    store<i32>(slotCtx + 8, (parentHubSlotId & 0xFF) | ((parentPort & 0xFF) << 8));
  } else {
    store<i32>(slotCtx + 8, 0);
  }
}

function xhciResetRootPort(portscAddr: usize): i32 {
  let ps: i32 = volatileLoad<i32>(portscAddr);
  if ((ps & 1) == 0) return -1;
  if ((ps & 2) == 0) {
    volatileStore<i32>(portscAddr, (ps & 0x0E000200) | (1 << 4));
    ioBarrier();
    for (let pr: i32 = 0; pr < 2000000; pr++) {
      if ((volatileLoad<i32>(portscAddr) & (1 << 4)) == 0) break;
    }
    let psClr: i32 = volatileLoad<i32>(portscAddr);
    volatileStore<i32>(portscAddr, (psClr & 0x0E000200) | 0x00FE0000);
    ioBarrier();
    ps = volatileLoad<i32>(portscAddr);
  }
  if ((ps & 2) == 0) return -2;
  return (ps >> 10) & 0xF;
}

function xhciAddressSlot(
  d: XhciDev,
  slotId: i32,
  ep0RingPtr: usize,
  routeString: i32,
  rootPortId: i32,
  speed: i32,
  parentHubSlotId: i32,
  parentPort: i32,
  parentHubSpeed: i32
): i32 {
  let ctxSize: i32 = d.ctxSize;
  memZero(d.inCtxPtr, 33 * ctxSize);
  store<i32>(d.inCtxPtr + 4, 0x3);
  xhciPopulateSlotCtx(
    d.inCtxPtr + (ctxSize as usize),
    routeString,
    speed,
    1,
    rootPortId,
    0,
    0,
    parentHubSlotId,
    parentPort,
    parentHubSpeed
  );
  let ep0Mps: i32 = speed == 4 ? 512 : (speed == 3 ? 64 : 8);
  let ep0Ctx: usize = d.inCtxPtr + ((2 * ctxSize) as usize);
  store<i32>(ep0Ctx + 4, (3 << 1) | (4 << 3) | (ep0Mps << 16));
  store<i64>(ep0Ctx + 8, (ep0RingPtr as i64) | (1 as i64));
  store<i32>(ep0Ctx + 16, 8);
  ioBarrier();
  return xhciHwCmd(
    d,
    XHCI_TRB_ADDRESS_DEV,
    (d.inCtxPtr as i64) as i32,
    ((d.inCtxPtr as i64) >> 32) as i32,
    slotId,
    0
  );
}

function xhciTryAttachMscSlot(
  d: XhciDev,
  slotId: i32,
  devCtxPtr: usize,
  ep0RingPtr: usize,
  routeString: i32,
  rootPortId: i32,
  speed: i32,
  parentHubSlotId: i32,
  parentPort: i32,
  parentHubSpeed: i32
): i32 {
  let ctxSize: i32 = d.ctxSize;
  let descBuf: usize = d.mscScratchPtr + 1024;
  memZero(descBuf, 1024);
  if (xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x80, 6, 0x0200, 0, 9, descBuf) != 0) return -5;
  let totalLen: i32 = (load<u8>(descBuf + 2) as i32) | ((load<u8>(descBuf + 3) as i32) << 8);
  let cfgVal: i32 = load<u8>(descBuf + 5) as i32;
  if (totalLen < 9) totalLen = 9;
  if (totalLen > 1024) totalLen = 1024;
  if (xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x80, 6, 0x0200, 0, totalLen, descBuf) != 0) return -5;

  let inMsc: i32 = 0;
  let off: i32 = 0;
  let bulkInEpNum: i32 = 0;
  let bulkInDci: i32 = 0;
  let bulkInMps: i32 = 0;
  let bulkOutEpNum: i32 = 0;
  let bulkOutDci: i32 = 0;
  let bulkOutMps: i32 = 0;
  while (off + 2 <= totalLen) {
    let bLen: i32 = load<u8>(descBuf + (off as usize)) as i32;
    let bType: i32 = load<u8>(descBuf + ((off + 1) as usize)) as i32;
    if (bLen <= 0) break;
    if (bType == 4 && off + 9 <= totalLen) {
      let bCls: i32 = load<u8>(descBuf + ((off + 5) as usize)) as i32;
      let bSub: i32 = load<u8>(descBuf + ((off + 6) as usize)) as i32;
      let bPro: i32 = load<u8>(descBuf + ((off + 7) as usize)) as i32;
      inMsc = (bCls == 0x08 && bSub == 0x06 && bPro == 0x50) ? 1 : 0;
    } else if (bType == 5 && inMsc != 0 && off + 7 <= totalLen) {
      let epAddr: i32 = load<u8>(descBuf + ((off + 2) as usize)) as i32;
      let bmAttr: i32 = load<u8>(descBuf + ((off + 3) as usize)) as i32;
      let mps: i32 =
        (load<u8>(descBuf + ((off + 4) as usize)) as i32) |
        ((load<u8>(descBuf + ((off + 5) as usize)) as i32) << 8);
      if ((bmAttr & 3) == 2) {
        let epNum: i32 = epAddr & 0x0F;
        if ((epAddr & 0x80) != 0) {
          bulkInEpNum = epNum;
          bulkInDci = epNum * 2 + 1;
          bulkInMps = mps;
        } else {
          bulkOutEpNum = epNum;
          bulkOutDci = epNum * 2;
          bulkOutMps = mps;
        }
      }
    }
    off += bLen;
  }
  if (bulkInDci == 0 || bulkOutDci == 0) return -6;

  if (xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x00, 9, cfgVal, 0, 0, 0) != 0) return -7;

  if (d.bulkOutRingPtr == 0) d.bulkOutRingPtr = xhciAllocAligned64(16 * 16);
  if (d.bulkInRingPtr == 0) d.bulkInRingPtr = xhciAllocAligned64(16 * 16);
  if (d.bulkOutRingPtr == 0 || d.bulkInRingPtr == 0) return -1;
  memZero(d.bulkOutRingPtr, 16 * 16);
  memZero(d.bulkInRingPtr, 16 * 16);
  d.bulkOutEnqueueIdx = 0;
  d.bulkOutCycle = 1;
  d.bulkInEnqueueIdx = 0;
  d.bulkInCycle = 1;

  memZero(d.inCtxPtr, 33 * ctxSize);
  let maxDci: i32 = bulkInDci > bulkOutDci ? bulkInDci : bulkOutDci;
  store<i32>(d.inCtxPtr + 4, 1 | (1 << bulkOutDci) | (1 << bulkInDci));
  xhciPopulateSlotCtx(
    d.inCtxPtr + (ctxSize as usize),
    routeString,
    speed,
    maxDci,
    rootPortId,
    0,
    0,
    parentHubSlotId,
    parentPort,
    parentHubSpeed
  );

  let outCtx: usize = d.inCtxPtr + (((1 + bulkOutDci) * ctxSize) as usize);
  store<i32>(outCtx + 4, (3 << 1) | (2 << 3) | (bulkOutMps << 16));
  store<i64>(outCtx + 8, (d.bulkOutRingPtr as i64) | (1 as i64));
  store<i32>(outCtx + 16, 512);

  let inCtx: usize = d.inCtxPtr + (((1 + bulkInDci) * ctxSize) as usize);
  store<i32>(inCtx + 4, (3 << 1) | (6 << 3) | (bulkInMps << 16));
  store<i64>(inCtx + 8, (d.bulkInRingPtr as i64) | (1 as i64));
  store<i32>(inCtx + 16, 512);
  ioBarrier();

  if (
    xhciHwCmd(
      d,
      XHCI_TRB_CONFIGURE_EP,
      (d.inCtxPtr as i64) as i32,
      ((d.inCtxPtr as i64) >> 32) as i32,
      slotId,
      0
    ) != 0
  ) {
    return -8;
  }

  d.mscSlotId = slotId;
  d.mscPortId = rootPortId;
  d.mscRoute = routeString;
  d.mscSpeed = speed;
  d.devCtxPtr = devCtxPtr;
  d.ep0RingPtr = ep0RingPtr;
  d.ep0EnqueueIdx = load<i32>(ep0RingPtr + 256);
  d.ep0Cycle = load<i32>(ep0RingPtr + 260);
  d.bulkOutEpNum = bulkOutEpNum;
  d.bulkOutDci = bulkOutDci;
  d.bulkOutMps = bulkOutMps;
  d.bulkInEpNum = bulkInEpNum;
  d.bulkInDci = bulkInDci;
  d.bulkInMps = bulkInMps;
  d.mscTag = 1;
  d.mscBlockSize = 512;
  d.mscReady = 1;
  return 0;
}

function xhciHidQueueIntIn(d: XhciDev): void {
  let ring: usize = d.hidIntRingPtr;
  let idx: i32 = d.hidIntEnqueueIdx;
  let cyc: i32 = d.hidIntCycle;
  if (idx >= 15) {
    let lnk: usize = ring + ((idx * 16) as usize);
    volatileStore<i32>(lnk + 0, (ring as i64) as i32);
    volatileStore<i32>(lnk + 4, ((ring as i64) >> 32) as i32);
    volatileStore<i32>(lnk + 8, 0);
    volatileStore<i32>(lnk + 12, (6 << 10) | (1 << 1) | (cyc & 1));
    cyc = cyc ^ 1;
    idx = 0;
  }
  let len: i32 = d.hidIntMps > 0 ? d.hidIntMps : 8;
  memZero(d.hidReportBufPtr, len);
  let trb: usize = ring + ((idx * 16) as usize);
  volatileStore<i32>(trb + 0, (d.hidReportBufPtr as i64) as i32);
  volatileStore<i32>(trb + 4, ((d.hidReportBufPtr as i64) >> 32) as i32);
  volatileStore<i32>(trb + 8, len);
  volatileStore<i32>(trb + 12, (1 << 5) | (1 << 2) | (XHCI_TRB_NORMAL << 10) | (cyc & 1));
  ioBarrier();
  d.hidIntEnqueueIdx = idx + 1;
  d.hidIntCycle = cyc;
  volatileStore<i32>(d.dbBase + ((d.hidSlotId * 4) as usize), d.hidIntDci);
  ioBarrier();
}

function xhciTryAttachHidSlot(
  d: XhciDev,
  slotId: i32,
  devCtxPtr: usize,
  ep0RingPtr: usize,
  routeString: i32,
  rootPortId: i32,
  speed: i32,
  parentHubSlotId: i32,
  parentPort: i32,
  parentHubSpeed: i32
): i32 {
  let ctxSize: i32 = d.ctxSize;
  let descBuf: usize = d.mscScratchPtr + 1024;
  memZero(descBuf, 1024);
  if (xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x80, 6, 0x0200, 0, 9, descBuf) != 0) return -2;
  let totalLen: i32 = (load<u8>(descBuf + 2) as i32) | ((load<u8>(descBuf + 3) as i32) << 8);
  let cfgVal: i32 = load<u8>(descBuf + 5) as i32;
  if (totalLen < 9) totalLen = 9;
  if (totalLen > 1024) totalLen = 1024;
  if (xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x80, 6, 0x0200, 0, totalLen, descBuf) != 0) return -2;

  let inHid: i32 = 0;
  let ifaceNum: i32 = 0;
  let isMouse: i32 = 0;
  let intEpNum: i32 = 0;
  let intDci: i32 = 0;
  let intMps: i32 = 8;
  let off: i32 = 0;
  while (off + 2 <= totalLen) {
    let bLen: i32 = load<u8>(descBuf + (off as usize)) as i32;
    let bType: i32 = load<u8>(descBuf + ((off + 1) as usize)) as i32;
    if (bLen <= 0) break;
    if (bType == 4 && off + 9 <= totalLen) {
      let bIface: i32 = load<u8>(descBuf + ((off + 2) as usize)) as i32;
      let bCls: i32 = load<u8>(descBuf + ((off + 5) as usize)) as i32;
      let bSub: i32 = load<u8>(descBuf + ((off + 6) as usize)) as i32;
      let bPro: i32 = load<u8>(descBuf + ((off + 7) as usize)) as i32;
      if (bCls == 0x03 && bSub == 0x01 && (bPro == 1 || bPro == 2)) {
        inHid = 1;
        ifaceNum = bIface;
        isMouse = bPro == 2 ? 1 : 0;
      } else {
        inHid = 0;
      }
    } else if (bType == 5 && inHid != 0 && off + 7 <= totalLen) {
      let epAddr: i32 = load<u8>(descBuf + ((off + 2) as usize)) as i32;
      let bmAttr: i32 = load<u8>(descBuf + ((off + 3) as usize)) as i32;
      let mps: i32 =
        (load<u8>(descBuf + ((off + 4) as usize)) as i32) |
        ((load<u8>(descBuf + ((off + 5) as usize)) as i32) << 8);
      if ((bmAttr & 3) == 3 && (epAddr & 0x80) != 0) {
        intEpNum = epAddr & 0x0F;
        intDci = intEpNum * 2 + 1;
        intMps = mps > 0 ? mps : 8;
        break;
      }
    }
    off += bLen;
  }
  if (intDci == 0) return -2;

  if (xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x00, 9, cfgVal, 0, 0, 0) != 0) return -2;
  xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x21, 0x0B, 0, ifaceNum, 0, 0);

  if (d.hidIntRingPtr == 0) d.hidIntRingPtr = xhciAllocAligned64(16 * 16);
  if (d.hidReportBufPtr == 0) d.hidReportBufPtr = xhciAllocAligned64(64);
  if (d.hidIntRingPtr == 0 || d.hidReportBufPtr == 0) return -1;
  memZero(d.hidIntRingPtr, 16 * 16);
  d.hidIntEnqueueIdx = 0;
  d.hidIntCycle = 1;

  memZero(d.inCtxPtr, 33 * ctxSize);
  store<i32>(d.inCtxPtr + 4, 1 | (1 << intDci));
  xhciPopulateSlotCtx(
    d.inCtxPtr + (ctxSize as usize),
    routeString,
    speed,
    intDci,
    rootPortId,
    0,
    0,
    parentHubSlotId,
    parentPort,
    parentHubSpeed
  );

  let intCtx: usize = d.inCtxPtr + (((1 + intDci) * ctxSize) as usize);
  store<i32>(intCtx + 0, 6 << 16);
  store<i32>(intCtx + 4, (3 << 1) | (7 << 3) | (intMps << 16));
  store<i64>(intCtx + 8, (d.hidIntRingPtr as i64) | (1 as i64));
  store<i32>(intCtx + 16, intMps | (intMps << 16));
  ioBarrier();

  if (
    xhciHwCmd(
      d,
      XHCI_TRB_CONFIGURE_EP,
      (d.inCtxPtr as i64) as i32,
      ((d.inCtxPtr as i64) >> 32) as i32,
      slotId,
      0
    ) != 0
  ) {
    return -2;
  }

  d.hidSlotId = slotId;
  d.hidPortId = rootPortId;
  d.hidRoute = routeString;
  d.hidSpeed = speed;
  d.hidDevCtxPtr = devCtxPtr;
  d.hidInCtxPtr = d.inCtxPtr;
  d.hidEp0RingPtr = ep0RingPtr;
  d.hidEp0EnqueueIdx = load<i32>(ep0RingPtr + 256);
  d.hidEp0Cycle = load<i32>(ep0RingPtr + 260);
  d.hidIfaceNum = ifaceNum;
  d.hidIsMouse = isMouse;
  d.hidIntEpNum = intEpNum;
  d.hidIntDci = intDci;
  d.hidIntMps = intMps;
  d.hidReady = 1;

  xhciHidQueueIntIn(d);
  return 0;
}

function xhciEnumerateHubPort(
  d: XhciDev,
  hubSlotId: i32,
  hubEp0RingPtr: usize,
  hubRoute: i32,
  hubDepth: i32,
  rootPortId: i32,
  hubSpeed: i32,
  hubPort: i32,
  wantMode: i32
): i32 {
  let ctxSize: i32 = d.ctxSize;
  let statusBuf: usize = d.mscScratchPtr + 2072;
  let evCtrlOut: usize = d.mscScratchPtr + 2064;
  let descBuf: usize = d.mscScratchPtr + 1024;

  // SET_FEATURE(PORT_POWER = 8)
  xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0x23, 3, 8, hubPort, 0, 0);

  // GET_PORT_STATUS
  memZero(statusBuf, 8);
  if (xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0xA3, 0, 0, hubPort, 4, statusBuf) != 0) {
    return 0;
  }
  let wPortStatus: i32 = (load<u8>(statusBuf + 0) as i32) | ((load<u8>(statusBuf + 1) as i32) << 8);
  let wPortChange: i32 = (load<u8>(statusBuf + 2) as i32) | ((load<u8>(statusBuf + 3) as i32) << 8);
  if ((wPortChange & 1) != 0) {
    xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0x23, 1, 16, hubPort, 0, 0);
  }
  // Check CCS (bit 0)
  if ((wPortStatus & 1) == 0) return 0;

  // SET_FEATURE(PORT_RESET = 4)
  if (xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0x23, 3, 4, hubPort, 0, 0) != 0) {
    return -1;
  }

  // Poll GET_PORT_STATUS until PED (bit 1) is set and PRS (bit 4) is clear
  wPortStatus = 0;
  for (let i: i32 = 0; i < 2000; i++) {
    memZero(statusBuf, 8);
    if (xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0xA3, 0, 0, hubPort, 4, statusBuf) != 0) {
      break;
    }
    wPortStatus = (load<u8>(statusBuf + 0) as i32) | ((load<u8>(statusBuf + 1) as i32) << 8);
    wPortChange = (load<u8>(statusBuf + 2) as i32) | ((load<u8>(statusBuf + 3) as i32) << 8);
    if ((wPortChange & 0x10) != 0) {
      xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0x23, 1, 20, hubPort, 0, 0);
    }
    if ((wPortStatus & 2) != 0 && (wPortStatus & 0x10) == 0) break;
  }
  if ((wPortStatus & 2) == 0) return -1;

  // Extract downstream device speed: LSDA (bit 9)=2, HSDA (bit 10)=3, FS=1, SS hub=4
  let devSpeed: i32 = hubSpeed == 4
    ? 4
    : ((wPortStatus & 0x0200) != 0 ? 2 : ((wPortStatus & 0x0400) != 0 ? 3 : 1));
  let routeString: i32 = hubRoute | ((hubPort & 0xF) << (hubDepth * 4));

  if (xhciHwCmd(d, XHCI_TRB_ENABLE_SLOT, 0, 0, 0, evCtrlOut) != 0) return -2;
  let devSlotId: i32 = (load<i32>(evCtrlOut) >> 24) & 0xFF;
  if (devSlotId <= 0) return -2;

  let devCtxPtr: usize = xhciAllocAligned64(32 * ctxSize);
  let devEp0RingPtr: usize = xhciAllocAligned64(16 * 16 + 16);
  if (devCtxPtr == 0 || devEp0RingPtr == 0) return -1;
  xhciEp0InitRing(devEp0RingPtr);
  store<i64>(d.dcbaaPtr + ((devSlotId * 8) as usize), devCtxPtr as i64);

  if (xhciAddressSlot(d, devSlotId, devEp0RingPtr, routeString, rootPortId, devSpeed, hubSlotId, hubPort, hubSpeed) != 0) {
    return -3;
  }

  memZero(descBuf, 64);
  if (xhciEp0ControlRing(d, devSlotId, devEp0RingPtr, 0x80, 6, 0x0100, 0, 18, descBuf) != 0) {
    return wantMode == 0 ? 1 : 0;
  }
  let bDevClass: i32 = load<u8>(descBuf + 4) as i32;
  if (bDevClass == 0x09 && hubDepth + 1 < 5) {
    let subCount: i32 = xhciProbeHubAndAttach(
      d,
      devSlotId,
      devEp0RingPtr,
      routeString,
      hubDepth + 1,
      rootPortId,
      devSpeed,
      hubSlotId,
      hubPort,
      hubSpeed,
      wantMode
    );
    return wantMode == 0 ? (1 + (subCount > 0 ? subCount : 0)) : (subCount > 0 ? 1 : 0);
  }

  if (wantMode == 0) return 1;
  if (wantMode == 1) {
    return xhciTryAttachMscSlot(d, devSlotId, devCtxPtr, devEp0RingPtr, routeString, rootPortId, devSpeed, hubSlotId, hubPort, hubSpeed) == 0 ? 1 : 0;
  }
  if (wantMode == 2) {
    return xhciTryAttachHidSlot(d, devSlotId, devCtxPtr, devEp0RingPtr, routeString, rootPortId, devSpeed, hubSlotId, hubPort, hubSpeed) == 0 ? 1 : 0;
  }
  return 0;
}

function xhciProbeHubAndAttach(
  d: XhciDev,
  hubSlotId: i32,
  hubEp0RingPtr: usize,
  hubRoute: i32,
  hubDepth: i32,
  rootPortId: i32,
  hubSpeed: i32,
  parentHubSlotId: i32,
  parentPort: i32,
  parentHubSpeed: i32,
  wantMode: i32
): i32 {
  let ctxSize: i32 = d.ctxSize;
  let descBuf: usize = d.mscScratchPtr + 1024;
  memZero(descBuf, 1024);
  if (xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0x80, 6, 0x0200, 0, 9, descBuf) != 0) return -1;
  let totalLen: i32 = (load<u8>(descBuf + 2) as i32) | ((load<u8>(descBuf + 3) as i32) << 8);
  let cfgVal: i32 = load<u8>(descBuf + 5) as i32;
  if (totalLen < 9) totalLen = 9;
  if (totalLen > 1024) totalLen = 1024;
  if (xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0x80, 6, 0x0200, 0, totalLen, descBuf) != 0) return -1;

  let hubIntDci: i32 = 0;
  let hubIntMps: i32 = 8;
  let off: i32 = 0;
  while (off + 2 <= totalLen) {
    let bLen: i32 = load<u8>(descBuf + (off as usize)) as i32;
    let bType: i32 = load<u8>(descBuf + ((off + 1) as usize)) as i32;
    if (bLen <= 0) break;
    if (bType == 5 && off + 7 <= totalLen) {
      let epAddr: i32 = load<u8>(descBuf + ((off + 2) as usize)) as i32;
      let bmAttr: i32 = load<u8>(descBuf + ((off + 3) as usize)) as i32;
      let mps: i32 =
        (load<u8>(descBuf + ((off + 4) as usize)) as i32) |
        ((load<u8>(descBuf + ((off + 5) as usize)) as i32) << 8);
      if ((bmAttr & 3) == 3 && (epAddr & 0x80) != 0) {
        hubIntDci = (epAddr & 0x0F) * 2 + 1;
        hubIntMps = mps > 0 ? mps : 8;
        break;
      }
    }
    off += bLen;
  }

  if (xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0x00, 9, cfgVal, 0, 0, 0) != 0) return -2;

  // GET_DESCRIPTOR(Hub Descriptor: bmRequestType=0xA0, bRequest=6, wValue=0x2900)
  memZero(descBuf, 64);
  if (xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0xA0, 6, 0x2900, 0, 9, descBuf) != 0) {
    if (hubSpeed != 4 || xhciEp0ControlRing(d, hubSlotId, hubEp0RingPtr, 0xA0, 6, 0x2A00, 0, 9, descBuf) != 0) {
      return -3;
    }
  }
  let bNbrPorts: i32 = load<u8>(descBuf + 2) as i32;
  if (bNbrPorts <= 0) return 0;

  // Configure Hub Slot Context (Hub = 1, Number of Ports = bNbrPorts) via CONFIGURE_EP
  memZero(d.inCtxPtr, 33 * ctxSize);
  let maxDci: i32 = 1;
  if (hubIntDci != 0) {
    let hubIntRingPtr: usize = xhciAllocAligned64(16 * 16);
    if (hubIntRingPtr == 0) return -1;
    maxDci = hubIntDci;
    store<i32>(d.inCtxPtr + 4, 1 | (1 << hubIntDci));
    let intCtx: usize = d.inCtxPtr + (((1 + hubIntDci) * ctxSize) as usize);
    store<i32>(intCtx + 0, 8 << 16);
    store<i32>(intCtx + 4, (3 << 1) | (7 << 3) | (hubIntMps << 16));
    store<i64>(intCtx + 8, (hubIntRingPtr as i64) | (1 as i64));
    store<i32>(intCtx + 16, hubIntMps | (hubIntMps << 16));
  } else {
    store<i32>(d.inCtxPtr + 4, 1);
  }
  xhciPopulateSlotCtx(
    d.inCtxPtr + (ctxSize as usize),
    hubRoute,
    hubSpeed,
    maxDci,
    rootPortId,
    1,
    bNbrPorts,
    parentHubSlotId,
    parentPort,
    parentHubSpeed
  );
  ioBarrier();

  if (
    xhciHwCmd(
      d,
      XHCI_TRB_CONFIGURE_EP,
      (d.inCtxPtr as i64) as i32,
      ((d.inCtxPtr as i64) >> 32) as i32,
      hubSlotId,
      0
    ) != 0
  ) {
    return -4;
  }

  let attached: i32 = 0;
  for (let hp: i32 = 1; hp <= bNbrPorts; hp++) {
    let rc: i32 = xhciEnumerateHubPort(
      d,
      hubSlotId,
      hubEp0RingPtr,
      hubRoute,
      hubDepth,
      rootPortId,
      hubSpeed,
      hp,
      wantMode
    );
    if (rc > 0) attached += rc;
    if (wantMode == 1 && d.mscReady != 0) return attached;
    if (wantMode == 2 && d.hidReady != 0) return attached;
  }
  return attached;
}

export fn xhciHubProbe(devPtr: usize, rootPortId: i32): i32 {
  if (devPtr == 0 || rootPortId <= 0) return -1;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  let maxPorts: i32 = xhciEnsureControllerReady(d);
  if (maxPorts <= 0 || rootPortId > maxPorts) return -1;

  let portscAddr: usize = d.opBase + XHCI_OP_PORTSC_BASE + (((rootPortId - 1) * 0x10) as usize);
  let speed: i32 = xhciResetRootPort(portscAddr);
  if (speed < 0) return speed;

  let evCtrlOut: usize = d.mscScratchPtr + 2064;
  if (xhciHwCmd(d, XHCI_TRB_ENABLE_SLOT, 0, 0, 0, evCtrlOut) != 0) return -3;
  let slotId: i32 = (load<i32>(evCtrlOut) >> 24) & 0xFF;
  if (slotId <= 0) return -3;

  let ctxSize: i32 = d.ctxSize;
  let devCtxPtr: usize = xhciAllocAligned64(32 * ctxSize);
  let ep0RingPtr: usize = xhciAllocAligned64(16 * 16 + 16);
  if (devCtxPtr == 0 || ep0RingPtr == 0) return -1;
  xhciEp0InitRing(ep0RingPtr);
  store<i64>(d.dcbaaPtr + ((slotId * 8) as usize), devCtxPtr as i64);

  if (xhciAddressSlot(d, slotId, ep0RingPtr, 0, rootPortId, speed, 0, 0, 0) != 0) return -4;

  let descBuf: usize = d.mscScratchPtr + 1024;
  memZero(descBuf, 64);
  if (xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x80, 6, 0x0100, 0, 18, descBuf) != 0) return -5;
  let bDevClass: i32 = load<u8>(descBuf + 4) as i32;
  if (bDevClass != 0x09) return -6;

  return xhciProbeHubAndAttach(d, slotId, ep0RingPtr, 0, 0, rootPortId, speed, 0, 0, 0, 0);
}

export fn xhciMscInit(devPtr: usize): i32 {
  if (devPtr == 0) return -1;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  if (d.mscReady != 0) return 0;

  let maxPorts: i32 = xhciEnsureControllerReady(d);
  if (maxPorts <= 0) return -1;
  let ctxSize: i32 = d.ctxSize;
  let evCtrlOut: usize = d.mscScratchPtr + 2064;
  let descBuf: usize = d.mscScratchPtr + 1024;
  let anyConnected: i32 = 0;

  for (let p: i32 = 1; p <= maxPorts; p++) {
    if (d.hidReady != 0 && p == d.hidPortId && d.hidRoute == 0) continue;
    let portscAddr: usize = d.opBase + XHCI_OP_PORTSC_BASE + (((p - 1) * 0x10) as usize);
    let ps0: i32 = volatileLoad<i32>(portscAddr);
    if ((ps0 & 1) == 0) continue;
    anyConnected = 1;

    let speed: i32 = xhciResetRootPort(portscAddr);
    if (speed < 0) continue;

    if (xhciHwCmd(d, XHCI_TRB_ENABLE_SLOT, 0, 0, 0, evCtrlOut) != 0) continue;
    let slotId: i32 = (load<i32>(evCtrlOut) >> 24) & 0xFF;
    if (slotId <= 0) continue;

    let devCtxPtr: usize = xhciAllocAligned64(32 * ctxSize);
    let ep0RingPtr: usize = xhciAllocAligned64(16 * 16 + 16);
    if (devCtxPtr == 0 || ep0RingPtr == 0) return -1;
    xhciEp0InitRing(ep0RingPtr);
    store<i64>(d.dcbaaPtr + ((slotId * 8) as usize), devCtxPtr as i64);

    if (xhciAddressSlot(d, slotId, ep0RingPtr, 0, p, speed, 0, 0, 0) != 0) continue;

    memZero(descBuf, 64);
    if (xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x80, 6, 0x0100, 0, 18, descBuf) == 0) {
      let bDevClass: i32 = load<u8>(descBuf + 4) as i32;
      if (bDevClass == 0x09) {
        xhciProbeHubAndAttach(d, slotId, ep0RingPtr, 0, 0, p, speed, 0, 0, 0, 1);
        if (d.mscReady != 0) return 0;
        continue;
      }
    }

    if (xhciTryAttachMscSlot(d, slotId, devCtxPtr, ep0RingPtr, 0, p, speed, 0, 0, 0) == 0) {
      return 0;
    }
  }
  return anyConnected != 0 ? -6 : -1;
}

export fn xhciMscInquiry(devPtr: usize, outBuf: usize): i32 {
  if (devPtr == 0 || outBuf == 0) return -1;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  if (d.mscReady == 0 || d.mscScratchPtr == 0) return -1;

  let cbw: usize = d.mscScratchPtr;
  memZero(cbw, 32);
  d.mscTag += 1;
  let tag: i32 = d.mscTag;

  store<i32>(cbw + 0, XHCI_CBW_SIG);
  store<i32>(cbw + 4, tag);
  store<i32>(cbw + 8, 36);
  store<u8>(cbw + 12, 0x80 as u8);
  store<u8>(cbw + 13, 0 as u8);
  store<u8>(cbw + 14, 6 as u8);
  store<u8>(cbw + 15, SCSI_CMD_INQUIRY);
  store<u8>(cbw + 16, 0 as u8);
  store<u8>(cbw + 17, 0 as u8);
  store<u8>(cbw + 18, 0 as u8);
  store<u8>(cbw + 19, 36 as u8);
  store<u8>(cbw + 20, 0 as u8);
  ioBarrier();

  if (xhciBulkXfer(d, 0, cbw, 31) != 0) return -2;
  if (xhciBulkXfer(d, 1, outBuf, 36) != 0) return -3;

  let csw: usize = d.mscScratchPtr + 64;
  memZero(csw, 16);
  if (xhciBulkXfer(d, 1, csw, 13) != 0) return -4;
  if (load<i32>(csw + 0) != XHCI_CSW_SIG || load<i32>(csw + 4) != tag || load<u8>(csw + 12) != (0 as u8)) {
    return -5;
  }
  return 0;
}

export fn xhciMscReadCapacity10(
  devPtr: usize,
  outLastLbaPtr: usize,
  outBlockSizePtr: usize
): i32 {
  if (devPtr == 0) return -1;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  if (d.mscReady == 0 || d.mscScratchPtr == 0) return -1;

  let cbw: usize = d.mscScratchPtr;
  memZero(cbw, 32);
  d.mscTag += 1;
  let tag: i32 = d.mscTag;

  store<i32>(cbw + 0, XHCI_CBW_SIG);
  store<i32>(cbw + 4, tag);
  store<i32>(cbw + 8, 8);
  store<u8>(cbw + 12, 0x80 as u8);
  store<u8>(cbw + 13, 0 as u8);
  store<u8>(cbw + 14, 10 as u8);
  store<u8>(cbw + 15, SCSI_CMD_READ_CAPACITY_10);
  ioBarrier();

  if (xhciBulkXfer(d, 0, cbw, 31) != 0) return -2;

  let capBuf: usize = d.mscScratchPtr + 128;
  memZero(capBuf, 16);
  if (xhciBulkXfer(d, 1, capBuf, 8) != 0) return -3;

  let csw: usize = d.mscScratchPtr + 64;
  memZero(csw, 16);
  if (xhciBulkXfer(d, 1, csw, 13) != 0) return -4;
  if (load<i32>(csw + 0) != XHCI_CSW_SIG || load<i32>(csw + 4) != tag || load<u8>(csw + 12) != (0 as u8)) {
    return -5;
  }

  let b0: i64 = load<u8>(capBuf + 0) as i64;
  let b1: i64 = load<u8>(capBuf + 1) as i64;
  let b2: i64 = load<u8>(capBuf + 2) as i64;
  let b3: i64 = load<u8>(capBuf + 3) as i64;
  let lastLba: i64 = (b0 << 24) | (b1 << 16) | (b2 << 8) | b3;

  let s0: i32 = load<u8>(capBuf + 4) as i32;
  let s1: i32 = load<u8>(capBuf + 5) as i32;
  let s2: i32 = load<u8>(capBuf + 6) as i32;
  let s3: i32 = load<u8>(capBuf + 7) as i32;
  let blockSize: i32 = (s0 << 24) | (s1 << 16) | (s2 << 8) | s3;

  d.mscTotalSectors = lastLba + (1 as i64);
  d.mscBlockSize = blockSize;
  if (outLastLbaPtr != 0) store<i64>(outLastLbaPtr, lastLba);
  if (outBlockSizePtr != 0) store<i32>(outBlockSizePtr, blockSize);
  return 0;
}

function xhciMscSectorsIo(devPtr: usize, lba: i64, count: i32, buf: usize, isWrite: i32): i32 {
  if (devPtr == 0 || buf == 0 || lba < (0 as i64) || count <= 0) return -1;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  if (d.mscReady == 0 || d.mscScratchPtr == 0) return -1;

  let blkSize: i32 = d.mscBlockSize > 0 ? d.mscBlockSize : 512;
  let maxPerXfer: i32 = 65536 / blkSize;
  if (maxPerXfer < 1) maxPerXfer = 1;
  if (maxPerXfer > 65535) maxPerXfer = 65535;

  let rem: i32 = count;
  let curLba: i64 = lba;
  let curBuf: usize = buf;
  while (rem > 0) {
    let chunk: i32 = rem > maxPerXfer ? maxPerXfer : rem;
    let totalBytes: i32 = chunk * blkSize;

    let cbw: usize = d.mscScratchPtr;
    memZero(cbw, 32);
    d.mscTag += 1;
    let tag: i32 = d.mscTag;

    store<i32>(cbw + 0, XHCI_CBW_SIG);
    store<i32>(cbw + 4, tag);
    store<i32>(cbw + 8, totalBytes);
    store<u8>(cbw + 12, isWrite != 0 ? (0x00 as u8) : (0x80 as u8));
    store<u8>(cbw + 13, 0 as u8);
    store<u8>(cbw + 14, 10 as u8);
    store<u8>(cbw + 15, isWrite != 0 ? SCSI_CMD_WRITE_10 : SCSI_CMD_READ_10);
    store<u8>(cbw + 16, 0 as u8);
    store<u8>(cbw + 17, ((curLba >> 24) & (0xFF as i64)) as u8);
    store<u8>(cbw + 18, ((curLba >> 16) & (0xFF as i64)) as u8);
    store<u8>(cbw + 19, ((curLba >> 8) & (0xFF as i64)) as u8);
    store<u8>(cbw + 20, (curLba & (0xFF as i64)) as u8);
    store<u8>(cbw + 21, 0 as u8);
    store<u8>(cbw + 22, ((chunk >> 8) & 0xFF) as u8);
    store<u8>(cbw + 23, (chunk & 0xFF) as u8);
    store<u8>(cbw + 24, 0 as u8);
    ioBarrier();

    if (xhciBulkXfer(d, 0, cbw, 31) != 0) return -2;
    if (xhciBulkXfer(d, isWrite != 0 ? 0 : 1, curBuf, totalBytes) != 0) return -3;

    let csw: usize = d.mscScratchPtr + 64;
    memZero(csw, 16);
    if (xhciBulkXfer(d, 1, csw, 13) != 0) return -4;
    if (load<i32>(csw + 0) != XHCI_CSW_SIG || load<i32>(csw + 4) != tag || load<u8>(csw + 12) != (0 as u8)) {
      return -5;
    }

    rem -= chunk;
    curLba += (chunk as i64);
    curBuf += (totalBytes as usize);
  }
  return 0;
}

export fn xhciReadSectors(devPtr: usize, lba: i64, count: i32, outBuf: usize): i32 {
  return xhciMscSectorsIo(devPtr, lba, count, outBuf, 0);
}

export fn xhciWriteSectors(devPtr: usize, lba: i64, count: i32, inBuf: usize): i32 {
  return xhciMscSectorsIo(devPtr, lba, count, inBuf, 1);
}

export fn xhciReadSector(devPtr: usize, lba: i64, outBuf: usize): i32 {
  return xhciReadSectors(devPtr, lba, 1, outBuf);
}

export fn xhciWriteSector(devPtr: usize, lba: i64, inBuf: usize): i32 {
  return xhciWriteSectors(devPtr, lba, 1, inBuf);
}

export fn xhciHidInit(devPtr: usize): i32 {
  if (devPtr == 0) return -1;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  if (d.hidReady != 0) return 0;

  let maxPorts: i32 = xhciEnsureControllerReady(d);
  if (maxPorts <= 0) return -1;
  let ctxSize: i32 = d.ctxSize;

  if (d.hidIntRingPtr == 0) d.hidIntRingPtr = xhciAllocAligned64(16 * 16);
  if (d.hidReportBufPtr == 0) d.hidReportBufPtr = xhciAllocAligned64(64);
  if (d.hidIntRingPtr == 0 || d.hidReportBufPtr == 0) return -1;

  let evCtrlOut: usize = d.mscScratchPtr + 2064;
  let descBuf: usize = d.mscScratchPtr + 1024;

  for (let p: i32 = 1; p <= maxPorts; p++) {
    if (d.mscReady != 0 && p == d.mscPortId && d.mscRoute == 0) continue;
    let portscAddr: usize = d.opBase + XHCI_OP_PORTSC_BASE + (((p - 1) * 0x10) as usize);
    let ps0: i32 = volatileLoad<i32>(portscAddr);
    if ((ps0 & 1) == 0) continue;

    let speed: i32 = xhciResetRootPort(portscAddr);
    if (speed < 0) continue;

    if (xhciHwCmd(d, XHCI_TRB_ENABLE_SLOT, 0, 0, 0, evCtrlOut) != 0) continue;
    let slotId: i32 = (load<i32>(evCtrlOut) >> 24) & 0xFF;
    if (slotId <= 0) continue;

    let devCtxPtr: usize = xhciAllocAligned64(32 * ctxSize);
    let ep0RingPtr: usize = xhciAllocAligned64(16 * 16 + 16);
    if (devCtxPtr == 0 || ep0RingPtr == 0) return -1;
    xhciEp0InitRing(ep0RingPtr);
    store<i64>(d.dcbaaPtr + ((slotId * 8) as usize), devCtxPtr as i64);

    if (xhciAddressSlot(d, slotId, ep0RingPtr, 0, p, speed, 0, 0, 0) != 0) continue;

    memZero(descBuf, 64);
    if (xhciEp0ControlRing(d, slotId, ep0RingPtr, 0x80, 6, 0x0100, 0, 18, descBuf) == 0) {
      let bDevClass: i32 = load<u8>(descBuf + 4) as i32;
      if (bDevClass == 0x09) {
        xhciProbeHubAndAttach(d, slotId, ep0RingPtr, 0, 0, p, speed, 0, 0, 0, 2);
        if (d.hidReady != 0) return 0;
        continue;
      }
    }

    if (xhciTryAttachHidSlot(d, slotId, devCtxPtr, ep0RingPtr, 0, p, speed, 0, 0, 0) == 0) {
      return 0;
    }
  }

  return -2;
}

export fn xhciHidPollLive(devPtr: usize, hidStatePtr: usize, timestampMs: i64): i32 {
  if (devPtr == 0 || hidStatePtr == 0) return -1;
  let d: XhciDev = changetype<XhciDev>(devPtr);
  if (d.hidReady == 0 || d.evtRingPtr == 0 || d.ringSize <= 1) return -1;
  d.hidLastPollMs = timestampMs;

  let processed: i32 = 0;
  while (true) {
    let evPtr: usize = d.evtRingPtr + ((d.hwEvtDeqIdx * 16) as usize);
    let ctrl: i32 = volatileLoad<i32>(evPtr + 12);
    if ((ctrl & 1) != (d.hwEvtCycle & 1)) break;

    let st: i32 = volatileLoad<i32>(evPtr + 8);
    let trbType: i32 = (ctrl >> 10) & 0x3F;
    let nxt: i32 = d.hwEvtDeqIdx + 1;
    if (nxt >= d.ringSize) {
      nxt = 0;
      d.hwEvtCycle = d.hwEvtCycle ^ 1;
    }
    d.hwEvtDeqIdx = nxt;

    let nextPtr: usize = d.evtRingPtr + ((nxt * 16) as usize);
    let ir0: usize = d.rtBase + (0x20 as usize);
    volatileStore<i32>(ir0 + 0x18, (((nextPtr as i64) as i32) & (~15)) | 8);
    volatileStore<i32>(ir0 + 0x1C, ((nextPtr as i64) >> 32) as i32);
    ioBarrier();

    if (trbType == XHCI_TRB_TRANSFER_EVENT) {
      let evSlot: i32 = (ctrl >> 24) & 0xFF;
      let evDci: i32 = (ctrl >> 16) & 0x1F;
      if (evSlot == d.hidSlotId && evDci == d.hidIntDci) {
        let cc: i32 = (st >> 24) & 0xFF;
        if (cc == 1 || cc == 13) {
          let rc: i32 = d.hidIsMouse != 0
            ? hidPs2PushUsbBootMouseReport(hidStatePtr, d.hidReportBufPtr)
            : hidPs2PushUsbBootKbdReport(hidStatePtr, d.hidReportBufPtr);
          if (rc == KERR_OK) {
            d.hidEventsBridged = d.hidEventsBridged + (1 as i64);
          }
          processed += 1;
        }
        xhciHidQueueIntIn(d);
      }
    }
  }
  return processed;
}
