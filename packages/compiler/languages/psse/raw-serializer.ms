// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSS/E v33 .raw Serializer from PsseRawCase.

import { MATH_PI } from "../../std/math/elementary";
import { stdBufByte, stdBufI32, stdBufStr } from "../../std/text/buf";
import { PsseRawCase } from "./raw-parser";

function emitF64_4(buf: usize, val: f64): void {
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(buf, 45);
    v = -v;
  }
  let scaled: i64 = ((v * 10000.0) + 0.5) as i64;
  let whole: i32 = (scaled / (10000i64)) as i32;
  let frac: i32 = (scaled % (10000i64)) as i32;
  stdBufI32(buf, whole);
  stdBufByte(buf, 46); // '.'
  if (frac < 1000) stdBufByte(buf, 48);
  if (frac < 100) stdBufByte(buf, 48);
  if (frac < 10) stdBufByte(buf, 48);
  stdBufI32(buf, frac);
}

export function psseSerializeRaw(buf: usize, raw: ptr<PsseRawCase>): void {
  stdBufStr(buf, "0, " as ptr<u8>);
  emitF64_4(buf, raw.sbase);
  stdBufStr(buf, ", 33, 0, 1, 60.0" as ptr<u8>); stdBufByte(buf, 10);
  stdBufStr(buf, "MODELICASCRIPT EXPORT" as ptr<u8>); stdBufByte(buf, 10);
  stdBufStr(buf, "PSS/E V33 CASE" as ptr<u8>); stdBufByte(buf, 10);

  // Bus section
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    let ide: i32 = 3 if raw.busTypes[i] == 0 else (2 if raw.busTypes[i] == 1 else 1);
    stdBufI32(buf, raw.busIds[i]);
    stdBufStr(buf, ",'BUS" as ptr<u8>);
    stdBufI32(buf, raw.busIds[i]);
    stdBufStr(buf, "',230.0," as ptr<u8>);
    stdBufI32(buf, ide);
    stdBufStr(buf, ",1,1,1," as ptr<u8>);
    emitF64_4(buf, raw.busVm[i]);
    stdBufByte(buf, 44);
    emitF64_4(buf, raw.busVaRad[i] * (180.0 / MATH_PI));
    stdBufStr(buf, ",1.1,0.9,1.1,0.9" as ptr<u8>); stdBufByte(buf, 10);
  }
  stdBufStr(buf, "0 / END OF BUS DATA" as ptr<u8>); stdBufByte(buf, 10);

  // Load section (negative P/Q net injections)
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busPMw[i] < 0.0 || raw.busQMvar[i] < 0.0) {
      stdBufI32(buf, raw.busIds[i]);
      stdBufStr(buf, ",'1',1,1,1," as ptr<u8>);
      emitF64_4(buf, -raw.busPMw[i] if raw.busPMw[i] < 0.0 else 0.0);
      stdBufByte(buf, 44);
      emitF64_4(buf, -raw.busQMvar[i] if raw.busQMvar[i] < 0.0 else 0.0);
      stdBufStr(buf, ",0.0,0.0,0.0,0.0,1,1,1" as ptr<u8>); stdBufByte(buf, 10);
    }
  }
  stdBufStr(buf, "0 / END OF LOAD DATA" as ptr<u8>); stdBufByte(buf, 10);

  // Fixed shunt section
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busGShuntPu[i] != 0.0 || raw.busBShuntPu[i] != 0.0) {
      stdBufI32(buf, raw.busIds[i]);
      stdBufStr(buf, ",'1',1," as ptr<u8>);
      emitF64_4(buf, raw.busGShuntPu[i] * raw.sbase);
      stdBufByte(buf, 44);
      emitF64_4(buf, raw.busBShuntPu[i] * raw.sbase);
      stdBufByte(buf, 10);
    }
  }
  stdBufStr(buf, "0 / END OF FIXED SHUNT DATA" as ptr<u8>); stdBufByte(buf, 10);

  // Generator section (positive P/Q injections)
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busPMw[i] > 0.0 || raw.busQMvar[i] > 0.0 || raw.busTypes[i] == 0) {
      stdBufI32(buf, raw.busIds[i]);
      stdBufStr(buf, ",'1'," as ptr<u8>);
      emitF64_4(buf, raw.busPMw[i] if raw.busPMw[i] > 0.0 else 0.0);
      stdBufByte(buf, 44);
      emitF64_4(buf, raw.busQMvar[i] if raw.busQMvar[i] > 0.0 else 0.0);
      stdBufStr(buf, ",9999.0,-9999.0," as ptr<u8>);
      emitF64_4(buf, raw.busVm[i]);
      stdBufStr(buf, ",0,100.0,0.0,1.0,0.0,0.0,1.0,1,100.0,9999.0,-9999.0,1,1.0" as ptr<u8>); stdBufByte(buf, 10);
    }
  }
  stdBufStr(buf, "0 / END OF GENERATOR DATA" as ptr<u8>); stdBufByte(buf, 10);

  // Branch section
  for (let k: i32 = 0; k < raw.nBranches; k += 1) {
    let fIdx: i32 = raw.brFrom[k];
    let tIdx: i32 = raw.brTo[k];
    stdBufI32(buf, raw.busIds[fIdx]);
    stdBufByte(buf, 44);
    stdBufI32(buf, raw.busIds[tIdx]);
    stdBufStr(buf, ",'1'," as ptr<u8>);
    emitF64_4(buf, raw.brR[k]);
    stdBufByte(buf, 44);
    emitF64_4(buf, raw.brX[k]);
    stdBufByte(buf, 44);
    emitF64_4(buf, raw.brB[k]);
    stdBufStr(buf, ",100.0,100.0,100.0,0.0,0.0,0.0,0.0,1,1,0.0,1,1.0" as ptr<u8>); stdBufByte(buf, 10);
  }
  stdBufStr(buf, "0 / END OF BRANCH DATA" as ptr<u8>); stdBufByte(buf, 10);
  stdBufStr(buf, "Q" as ptr<u8>); stdBufByte(buf, 10);
}
