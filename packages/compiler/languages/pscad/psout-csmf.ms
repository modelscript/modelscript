// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSCAD CSMF Control Block Extractor & .psout / CSV Trajectory Writer.

import { ScratchPool } from "../../std/alloc/scratch-pool";
import { stdBufByte, stdBufI32, stdBufStr } from "../../std/text/buf";
import { EmtSolver } from "../../std/domain/power/power-systems";
import { XmlDoc, XmlElem, xmlElemPtr, xmlGetAttrValueSpan, xmlNewDoc, xmlParse } from "../../dsl/xml";

export struct PscadCsmfSummary {
  nGains: i32;
  nIntegrators: i32;
  nPlls: i32;
}

function eqLit(p: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  if (len != litLen) return false;
  for (let i: i32 = 0; i < len; i += 1) {
    if (load<u8>(p + (i as usize)) != load<u8>((lit as usize) + (i as usize))) return false;
  }
  return true;
}

export function pscadExtractCsmf(pool: ptr<ScratchPool>, src: usize, len: i32): ptr<PscadCsmfSummary> {
  let summary: ptr<PscadCsmfSummary> = pool.allocBytes(sizeof(PscadCsmfSummary) as i32) as ptr<PscadCsmfSummary>;
  summary.nGains = 0;
  summary.nIntegrators = 0;
  summary.nPlls = 0;

  let docPtr: usize = xmlNewDoc(src, len);
  xmlParse(docPtr);
  let doc: XmlDoc = (docPtr as XmlDoc);
  let spanBuf: ptr<i32> = pool.allocI32(2);

  for (let eid: i32 = 0; eid < doc.elemCount; eid += 1) {
    let ep: XmlElem = ((xmlElemPtr(docPtr, eid)) as XmlElem);
    let tagPtr: usize = doc.srcPtr + (ep.nameOff as usize);
    if (eqLit(tagPtr, ep.nameLen, "User" as ptr<u8>, 4) || eqLit(tagPtr, ep.nameLen, "Component" as ptr<u8>, 9)) {
      let ok: i32 = xmlGetAttrValueSpan(docPtr, eid, "name" as ptr<u8> as usize, 4, spanBuf, ((spanBuf as usize) + 4) as ptr<i32>);
      if (ok == 0) continue;
      let nPtr: usize = doc.srcPtr + (spanBuf[0] as usize);
      let nLen: i32 = spanBuf[1] - spanBuf[0];
      if (eqLit(nPtr, nLen, "gain" as ptr<u8>, 4)) summary.nGains += 1;
      else if (eqLit(nPtr, nLen, "integrator" as ptr<u8>, 10)) summary.nIntegrators += 1;
      else if (eqLit(nPtr, nLen, "pll" as ptr<u8>, 3)) summary.nPlls += 1;
    }
  }
  return summary;
}

export function pscadWriteTrajectoryStep(buf: usize, emt: ptr<EmtSolver>): void {
  stdBufI32(buf, emt.stepCount);
  for (let i: i32 = 0; i < emt.nNodes; i += 1) {
    stdBufStr(buf, "," as ptr<u8>);
    stdBufI32(buf, (emt.vNode[i] * 1000.0) as i32);
  }
  stdBufStr(buf, "\n" as ptr<u8>);
}

// IEEE C37.111 COMTRADE .cfg header emitter
export function pscadWriteComtradeCfg(buf: usize, emt: ptr<EmtSolver>, freqHz: f64): void {
  stdBufStr(buf, "MODELSCRIPT_EMT,1,2013\n" as ptr<u8>);
  stdBufI32(buf, emt.nNodes);
  stdBufByte(buf, 44);
  stdBufI32(buf, emt.nNodes);
  stdBufStr(buf, "A,0D\n" as ptr<u8>);
  for (let i: i32 = 0; i < emt.nNodes; i += 1) {
    stdBufI32(buf, i + 1);
    stdBufStr(buf, ",V_NODE_" as ptr<u8>);
    stdBufI32(buf, i);
    stdBufStr(buf, ",,,V,1.0,0.0,0.0,-1000000,1000000,1.0,1.0,P\n" as ptr<u8>);
  }
  stdBufI32(buf, freqHz as i32);
  stdBufStr(buf, "\n1\n" as ptr<u8>);
  let sampleRate: i32 = ((1.0 / emt.dt) if emt.dt > 1.0e-9 else 20000.0) as i32;
  stdBufI32(buf, sampleRate);
  stdBufByte(buf, 44);
  stdBufI32(buf, emt.stepCount);
  stdBufStr(buf, "\n01/01/2026,00:00:00.000000\n01/01/2026,00:00:00.000000\nASCII\n1.0\n" as ptr<u8>);
}

// IEEE C37.111 COMTRADE ASCII .dat sample row emitter
export function pscadWriteComtradeDat(buf: usize, emt: ptr<EmtSolver>, sampleIdx: i32): void {
  stdBufI32(buf, sampleIdx);
  stdBufByte(buf, 44);
  stdBufI32(buf, (emt.time * 1000000.0) as i32);
  for (let i: i32 = 0; i < emt.nNodes; i += 1) {
    stdBufByte(buf, 44);
    stdBufI32(buf, (emt.vNode[i] * 1000.0) as i32);
  }
  stdBufByte(buf, 10);
}
