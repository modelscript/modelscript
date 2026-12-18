// SPDX-License-Identifier: AGPL-3.0-or-later
// Cross-Format Power Network Translator (Phase 3):
// PSS/E PsseRawCase -> Idiomatic ModelScript (.ms), PSCAD (.pscx XML), & Modelica (.mo)

import { MATH_PI } from "../std/math/elementary";
import { stdBufByte, stdBufI32, stdBufStr } from "../std/text/buf";
import { PsseRawCase } from "../languages/psse/raw-parser";

function fmtF64_4(buf: usize, val: f64): void {
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(buf, 45);
    v = -v;
  }
  let scaled: i64 = ((v * 10000.0) + 0.5) as i64;
  let whole: i32 = (scaled / (10000i64)) as i32;
  let frac: i32 = (scaled % (10000i64)) as i32;
  stdBufI32(buf, whole);
  stdBufByte(buf, 46);
  if (frac < 1000) stdBufByte(buf, 48);
  if (frac < 100) stdBufByte(buf, 48);
  if (frac < 10) stdBufByte(buf, 48);
  stdBufI32(buf, frac);
}

function emitNl(buf: usize): void { stdBufByte(buf, 10); }
function emitQt(buf: usize): void { stdBufByte(buf, 34); }

// Lower PsseRawCase -> idiomatic ModelScript (.ms) with table Bus/Branch
export function psseRawToModelScript(buf: usize, raw: ptr<PsseRawCase>): void {
  stdBufStr(buf, "meta Case { base_mva: f64 = " as ptr<u8>);
  fmtF64_4(buf, raw.sbase);
  stdBufStr(buf, "; }" as ptr<u8>); emitNl(buf); emitNl(buf);
  stdBufStr(buf, "Case ImportedGrid {" as ptr<u8>); emitNl(buf);
  stdBufStr(buf, "  table Bus(id, kv, kind, vm, va, p_mw, q_mvar) {" as ptr<u8>); emitNl(buf);
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    stdBufStr(buf, "    " as ptr<u8>);
    stdBufI32(buf, raw.busIds[i]);
    stdBufStr(buf, ", 230.0kV, " as ptr<u8>);
    if (raw.busTypes[i] == 0) stdBufStr(buf, "Slack, " as ptr<u8>);
    else if (raw.busTypes[i] == 1) stdBufStr(buf, "PV, " as ptr<u8>);
    else stdBufStr(buf, "PQ, " as ptr<u8>);
    fmtF64_4(buf, raw.busVm[i]);
    stdBufStr(buf, "pu, " as ptr<u8>);
    fmtF64_4(buf, raw.busVaRad[i] * (180.0 / MATH_PI));
    stdBufStr(buf, "deg, " as ptr<u8>);
    fmtF64_4(buf, raw.busPMw[i]);
    stdBufStr(buf, ", " as ptr<u8>);
    fmtF64_4(buf, raw.busQMvar[i]);
    stdBufByte(buf, 59); emitNl(buf);
  }
  stdBufStr(buf, "  }" as ptr<u8>); emitNl(buf); emitNl(buf);
  stdBufStr(buf, "  table Branch(from, to, r, x, b, tap) {" as ptr<u8>); emitNl(buf);
  for (let k: i32 = 0; k < raw.nBranches; k += 1) {
    stdBufStr(buf, "    " as ptr<u8>);
    stdBufI32(buf, raw.busIds[raw.brFrom[k]]);
    stdBufStr(buf, ", " as ptr<u8>);
    stdBufI32(buf, raw.busIds[raw.brTo[k]]);
    stdBufStr(buf, ", " as ptr<u8>);
    fmtF64_4(buf, raw.brR[k]);
    stdBufStr(buf, "pu, " as ptr<u8>);
    fmtF64_4(buf, raw.brX[k]);
    stdBufStr(buf, "pu, " as ptr<u8>);
    fmtF64_4(buf, raw.brB[k]);
    stdBufStr(buf, "pu, " as ptr<u8>);
    fmtF64_4(buf, raw.brTap[k]);
    stdBufByte(buf, 59); emitNl(buf);
  }
  stdBufStr(buf, "  }" as ptr<u8>); emitNl(buf);
  stdBufByte(buf, 125); emitNl(buf);
}

// Convert PsseRawCase -> PSCAD .pscx EMT XML (60 Hz base)
export function psseRawToPscadPscx(buf: usize, raw: ptr<PsseRawCase>): void {
  stdBufStr(buf, "<project name=" as ptr<u8>); emitQt(buf); stdBufStr(buf, "psse_to_pscad" as ptr<u8>); emitQt(buf); stdBufByte(buf, 62); emitNl(buf);
  stdBufStr(buf, "  <schematic>" as ptr<u8>); emitNl(buf);
  let zBase: f64 = 529.0; // 230^2 / 100 MVA
  let wBase: f64 = 376.99111843;
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busTypes[i] == 0 || raw.busTypes[i] == 1) {
      stdBufStr(buf, "    <User name=" as ptr<u8>); emitQt(buf); stdBufStr(buf, "source_1" as ptr<u8>); emitQt(buf);
      stdBufStr(buf, " from=" as ptr<u8>); emitQt(buf); stdBufI32(buf, i); emitQt(buf);
      stdBufStr(buf, " V=" as ptr<u8>); emitQt(buf); fmtF64_4(buf, raw.busVm[i] * 187794.0); emitQt(buf);
      stdBufStr(buf, " f=" as ptr<u8>); emitQt(buf); stdBufStr(buf, "60.0" as ptr<u8>); emitQt(buf);
      stdBufStr(buf, " R=" as ptr<u8>); emitQt(buf); stdBufStr(buf, "0.5" as ptr<u8>); emitQt(buf);
      stdBufStr(buf, "/>" as ptr<u8>); emitNl(buf);
    } else if (raw.busPMw[i] < -1.0e-3) {
      let pMw: f64 = -raw.busPMw[i];
      let rLoad: f64 = (230.0 * 230.0) / pMw;
      stdBufStr(buf, "    <User name=" as ptr<u8>); emitQt(buf); stdBufStr(buf, "resistor" as ptr<u8>); emitQt(buf);
      stdBufStr(buf, " from=" as ptr<u8>); emitQt(buf); stdBufI32(buf, i); emitQt(buf);
      stdBufStr(buf, " to=" as ptr<u8>); emitQt(buf); stdBufStr(buf, "-1" as ptr<u8>); emitQt(buf);
      stdBufStr(buf, " R=" as ptr<u8>); emitQt(buf); fmtF64_4(buf, rLoad); emitQt(buf);
      stdBufStr(buf, "/>" as ptr<u8>); emitNl(buf);
    }
  }
  for (let k: i32 = 0; k < raw.nBranches; k += 1) {
    let rOhm: f64 = raw.brR[k] * zBase;
    let lHenry: f64 = (raw.brX[k] * zBase) / wBase;
    stdBufStr(buf, "    <User name=" as ptr<u8>); emitQt(buf); stdBufStr(buf, "rl" as ptr<u8>); emitQt(buf);
    stdBufStr(buf, " from=" as ptr<u8>); emitQt(buf); stdBufI32(buf, raw.brFrom[k]); emitQt(buf);
    stdBufStr(buf, " to=" as ptr<u8>); emitQt(buf); stdBufI32(buf, raw.brTo[k]); emitQt(buf);
    stdBufStr(buf, " R=" as ptr<u8>); emitQt(buf); fmtF64_4(buf, rOhm if rOhm > 1.0e-4 else 0.01); emitQt(buf);
    stdBufStr(buf, " L=" as ptr<u8>); emitQt(buf); fmtF64_4(buf, lHenry if lHenry > 1.0e-6 else 0.001); emitQt(buf);
    stdBufStr(buf, "/>" as ptr<u8>); emitNl(buf);
  }
  stdBufStr(buf, "  </schematic>" as ptr<u8>); emitNl(buf);
  stdBufStr(buf, "</project>" as ptr<u8>); emitNl(buf);
}

// Convert PsseRawCase -> Modelica (.mo) equation model
export function psseRawToModelica(buf: usize, raw: ptr<PsseRawCase>): void {
  stdBufStr(buf, "model ImportedPowerGrid" as ptr<u8>); emitNl(buf);
  stdBufStr(buf, "  parameter Real Sbase = " as ptr<u8>);
  fmtF64_4(buf, raw.sbase);
  stdBufByte(buf, 59); emitNl(buf);
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    stdBufStr(buf, "  Real Vm_" as ptr<u8>);
    stdBufI32(buf, raw.busIds[i]);
    stdBufStr(buf, "(start=" as ptr<u8>);
    fmtF64_4(buf, raw.busVm[i]);
    stdBufStr(buf, ");" as ptr<u8>); emitNl(buf);
  }
  stdBufStr(buf, "equation" as ptr<u8>); emitNl(buf);
  for (let i: i32 = 0; i < raw.nBuses; i += 1) {
    if (raw.busTypes[i] == 0) {
      stdBufStr(buf, "  Vm_" as ptr<u8>);
      stdBufI32(buf, raw.busIds[i]);
      stdBufStr(buf, " = " as ptr<u8>);
      fmtF64_4(buf, raw.busVm[i]);
      stdBufByte(buf, 59); emitNl(buf);
    }
  }
  stdBufStr(buf, "end ImportedPowerGrid;" as ptr<u8>); emitNl(buf);
}
