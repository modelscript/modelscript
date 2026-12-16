// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSCAD v5 .pscx XML Serializer from PscadCircuit.

import { stdBufByte, stdBufI32, stdBufStr } from "../../std/text/buf";
import { PscadCircuit } from "./pscx-parser";

function emitF64_6(buf: usize, val: f64): void {
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(buf, 45);
    v = -v;
  }
  let scaled: i64 = ((v * 1000000.0) + 0.5) as i64;
  let whole: i32 = (scaled / (1000000 as i64)) as i32;
  let frac: i32 = (scaled % (1000000 as i64)) as i32;
  stdBufI32(buf, whole);
  stdBufByte(buf, 46);
  if (frac < 100000) stdBufByte(buf, 48);
  if (frac < 10000) stdBufByte(buf, 48);
  if (frac < 1000) stdBufByte(buf, 48);
  if (frac < 100) stdBufByte(buf, 48);
  if (frac < 10) stdBufByte(buf, 48);
  stdBufI32(buf, frac);
}

function emitAttrStart(buf: usize, name: ptr<u8>): void {
  stdBufByte(buf, 32);
  stdBufStr(buf, name);
  stdBufByte(buf, 61);
  stdBufByte(buf, 34);
}

export fn pscadSerializePscx(buf: usize, c: ptr<PscadCircuit>): void {
  stdBufStr(buf, "<project name=" as ptr<u8>);
  stdBufByte(buf, 34);
  stdBufStr(buf, "modelscript_export" as ptr<u8>);
  stdBufByte(buf, 34);
  stdBufByte(buf, 62);
  stdBufByte(buf, 10);
  stdBufStr(buf, "  <schematic>" as ptr<u8>);
  stdBufByte(buf, 10);

  for (let s: i32 = 0; s < c.nSources; s += 1) {
    stdBufStr(buf, "    <User" as ptr<u8>);
    emitAttrStart(buf, "name" as ptr<u8>); stdBufStr(buf, "source_1" as ptr<u8>); stdBufByte(buf, 34);
    emitAttrStart(buf, "from" as ptr<u8>); stdBufI32(buf, c.srcNode[s]); stdBufByte(buf, 34);
    emitAttrStart(buf, "V" as ptr<u8>); emitF64_6(buf, c.srcAmp[s]); stdBufByte(buf, 34);
    emitAttrStart(buf, "f" as ptr<u8>); emitF64_6(buf, c.srcFreqHz[s]); stdBufByte(buf, 34);
    emitAttrStart(buf, "R" as ptr<u8>); emitF64_6(buf, c.srcRInt[s]); stdBufByte(buf, 34);
    stdBufStr(buf, "/>" as ptr<u8>); stdBufByte(buf, 10);
  }
  for (let b: i32 = 0; b < c.nBranches; b += 1) {
    let k: i32 = c.brKind[b];
    stdBufStr(buf, "    <User" as ptr<u8>);
    emitAttrStart(buf, "name" as ptr<u8>);
    if (k == 1) stdBufStr(buf, "inductor" as ptr<u8>);
    else if (k == 2) stdBufStr(buf, "capacitor" as ptr<u8>);
    else if (k == 3) stdBufStr(buf, "rl" as ptr<u8>);
    else if (k == 4) stdBufStr(buf, "rlc" as ptr<u8>);
    else if (k == 6) stdBufStr(buf, "breaker" as ptr<u8>);
    else if (k == 7) stdBufStr(buf, "tline" as ptr<u8>);
    else stdBufStr(buf, "resistor" as ptr<u8>);
    stdBufByte(buf, 34);
    emitAttrStart(buf, "from" as ptr<u8>); stdBufI32(buf, c.brFrom[b]); stdBufByte(buf, 34);
    emitAttrStart(buf, "to" as ptr<u8>); stdBufI32(buf, c.brTo[b]); stdBufByte(buf, 34);
    emitAttrStart(buf, "R" as ptr<u8>); emitF64_6(buf, c.brR[b]); stdBufByte(buf, 34);
    if (k == 7) {
      emitAttrStart(buf, "Zc" as ptr<u8>); emitF64_6(buf, c.brL[b]); stdBufByte(buf, 34);
      emitAttrStart(buf, "tau" as ptr<u8>); emitF64_6(buf, c.brC[b]); stdBufByte(buf, 34);
    } else if (k != 0 && k != 6) {
      emitAttrStart(buf, "L" as ptr<u8>); emitF64_6(buf, c.brL[b]); stdBufByte(buf, 34);
      emitAttrStart(buf, "C" as ptr<u8>); emitF64_6(buf, c.brC[b]); stdBufByte(buf, 34);
    }
    stdBufStr(buf, "/>" as ptr<u8>); stdBufByte(buf, 10);
  }
  stdBufStr(buf, "  </schematic>" as ptr<u8>); stdBufByte(buf, 10);
  stdBufStr(buf, "</project>" as ptr<u8>); stdBufByte(buf, 10);
}
