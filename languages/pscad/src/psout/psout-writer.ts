// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * High-performance writer for PSCAD V5+ multi-page binary *.psout files.
 *
 * Allocates chained multi-page CallTable, TraceMap, VarList, RootDir, StringTable,
 * and DescPage pointer tables supporting > 15,616 (40,000+) samples, >= 40 (50+) traces,
 * VAR_TYPE_REAL64 / VAR_TYPE_REAL32 / VAR_TYPE_INT32, dynamic pageSize / bytesPerSample,
 * multi-run indexing, and cross-page string table encoding.
 */

import type { SimulationResultLike } from "../comtrade/comtrade-writer.js";
import type { PscadPsoutWriteOptions } from "./psout-types.js";

const HEADER_SIZE = 160;
const GUID_PART_0 = 0xf385ca3d83104ea2n;
const GUID_PART_1 = 0xaaf6d6a10e09c907n;
const VERIFY_FLOAT_1 = 3.141592653589793;
const VERIFY_FLOAT_2 = 9461000000000000.0;
const VERIFY_FLOAT_3 = 6.62607004e-34;
const VERIFY_FLOAT_4 = -1.23456789;

const CALL_TYPE_MODULE = 1;
const CALL_TYPE_TRACE = 2;
const CALL_TYPE_ROOT = 3;

const VAR_TYPE_STRING = 128;
const VAR_TYPE_REAL32 = 32;
const VAR_TYPE_REAL64 = 33;
const VAR_TYPE_INT32 = 18;

interface ChannelSpec {
  callId: number;
  name: string;
  unit: string;
  group: string;
  data: Float64Array;
  varType: number;
  firstDescPage: number;
  numDescPages: number;
  startDataPage: number;
  numDataPages: number;
}

export interface PsoutRunInput {
  description?: string | undefined;
  result: SimulationResultLike;
}

function collectChannels(result: SimulationResultLike, varType: number): ChannelSpec[] {
  const channels: ChannelSpec[] = [];
  let nextCallId = 10;

  for (const [bus, v] of result.busVoltages) {
    channels.push({
      callId: nextCallId++,
      name: `V_${bus}`,
      unit: "V",
      group: "Voltages",
      data: v,
      varType,
      firstDescPage: 0,
      numDescPages: 0,
      startDataPage: 0,
      numDataPages: 0,
    });
    const ph = result.busPhaseVoltages?.get(bus);
    if (ph) {
      channels.push({
        callId: nextCallId++,
        name: `V_${bus}_B`,
        unit: "V",
        group: "Voltages",
        data: ph.b,
        varType,
        firstDescPage: 0,
        numDescPages: 0,
        startDataPage: 0,
        numDataPages: 0,
      });
      channels.push({
        callId: nextCallId++,
        name: `V_${bus}_C`,
        unit: "V",
        group: "Voltages",
        data: ph.c,
        varType,
        firstDescPage: 0,
        numDescPages: 0,
        startDataPage: 0,
        numDataPages: 0,
      });
    }
  }

  for (const [br, i] of result.branchCurrents ?? []) {
    channels.push({
      callId: nextCallId++,
      name: `I_${br}`,
      unit: "A",
      group: "Currents",
      data: i,
      varType,
      firstDescPage: 0,
      numDescPages: 0,
      startDataPage: 0,
      numDataPages: 0,
    });
    const ph = result.branchPhaseCurrents?.get(br);
    if (ph) {
      channels.push({
        callId: nextCallId++,
        name: `I_${br}_B`,
        unit: "A",
        group: "Currents",
        data: ph.b,
        varType,
        firstDescPage: 0,
        numDescPages: 0,
        startDataPage: 0,
        numDataPages: 0,
      });
      channels.push({
        callId: nextCallId++,
        name: `I_${br}_C`,
        unit: "A",
        group: "Currents",
        data: ph.c,
        varType,
        firstDescPage: 0,
        numDescPages: 0,
        startDataPage: 0,
        numDataPages: 0,
      });
    }
  }

  for (const [sig, s] of result.controlSignals ?? []) {
    channels.push({
      callId: nextCallId++,
      name: sig,
      unit: "",
      group: "Controls",
      data: s,
      varType,
      firstDescPage: 0,
      numDescPages: 0,
      startDataPage: 0,
      numDataPages: 0,
    });
  }

  return channels;
}

const utf8Encoder = new TextEncoder();

function taggedStringByteLength(text: string): number {
  const len = utf8Encoder.encode(text).length;
  return (4 + len + 3) & ~3;
}

function writeTaggedString(bytes: Uint8Array, view: DataView, pos: number, text: string): number {
  const encoded = utf8Encoder.encode(text);
  const len = Math.min(encoded.length, 65535);
  bytes[pos + 0] = 0x01;
  bytes[pos + 1] = 0x01;
  view.setUint16(pos + 2, len, true);
  bytes.set(encoded.subarray(0, len), pos + 4);
  const total = 4 + len;
  return pos + ((total + 3) & ~3);
}

function writeVarListEntries(
  bytes: Uint8Array,
  view: DataView,
  startPage: number,
  pageSize: number,
  entries: [string, string][],
): void {
  const baseOff = startPage * pageSize;
  view.setUint32(baseOff + 0, 0, true);
  view.setUint32(baseOff + 4, entries.length, true);
  let pos = baseOff + 8;
  for (const [k, v] of entries) {
    const need = 4 + taggedStringByteLength(k) + taggedStringByteLength(v);
    if (pos + need > baseOff + pageSize) break;
    view.setUint32(pos, VAR_TYPE_STRING, true);
    pos += 4;
    pos = writeTaggedString(bytes, view, pos, k);
    pos = writeTaggedString(bytes, view, pos, v);
  }
}

export function writePscadPsout(result: SimulationResultLike, options?: PscadPsoutWriteOptions): Uint8Array {
  return writePscadPsoutMultiRun([{ description: options?.runDescription ?? "Main Simulation Run", result }], options);
}

export function writePscadPsoutMultiRun(runsInput: PsoutRunInput[], options?: PscadPsoutWriteOptions): Uint8Array {
  const pageSize = options?.pageSize ?? 1024;
  const varType =
    options?.valueType === "real32"
      ? VAR_TYPE_REAL32
      : options?.valueType === "int32"
        ? VAR_TYPE_INT32
        : VAR_TYPE_REAL64;
  const bps = varType === VAR_TYPE_REAL32 || varType === VAR_TYPE_INT32 ? 4 : 8;
  const doublesPerPage = Math.floor(pageSize / 8);
  const samplesPerPage = Math.floor(pageSize / bps);
  const ptrsPerDescPage = Math.floor((pageSize - 44) / 8);
  const callsPerCallPage = Math.floor((pageSize - 16) / 24);
  const mapEntriesPerPage = Math.floor((pageSize - 8) / 12);

  const runs: PsoutRunInput[] =
    runsInput.length > 0
      ? runsInput
      : [{ description: "Main Simulation Run", result: { time: new Float64Array(0), busVoltages: new Map() } }];

  // Use Run 0 channels for CallTable + StringTable metadata
  const runData = runs.map((r) => ({
    description: r.description ?? "Main Simulation Run",
    time: r.result.time,
    channels: collectChannels(r.result, varType),
    varListPage: 0,
    traceMapStartPage: 0,
    numTraceMapPages: 0,
    timeDescStartPage: 0,
    numTimeDescPages: 0,
    timeStartPage: 0,
    numTimeDataPages: 0,
  }));

  const primaryChannels = runData[0]!.channels;
  const totalCalls = 3 + primaryChannels.length;

  // Layout pages dynamically
  const callTableStartPage = 2;
  const numCallPages = Math.max(1, Math.ceil(totalCalls / callsPerCallPage));

  // String table size calculation (cross-page contiguous layout)
  let stringBytes = 16;
  const stringPairs: [string, string][] = [
    ["1:Name", "Root"],
    ["3:Name", "Time"],
    ["3:Unit", "s"],
    ["3:Group", "Domain"],
    ["2:Name", "Voltages"],
  ];
  for (const ch of primaryChannels) {
    stringPairs.push([`${ch.callId}:Name`, ch.name]);
    stringPairs.push([`${ch.callId}:Component`, ch.name]);
    stringPairs.push([`${ch.callId}:Group`, ch.group || "Voltages"]);
    if (ch.unit) stringPairs.push([`${ch.callId}:Unit`, ch.unit]);
  }
  for (const [k, v] of stringPairs) {
    stringBytes += taggedStringByteLength(k) + taggedStringByteLength(v);
  }
  const stringPages = Math.max(1, Math.ceil(stringBytes / pageSize));
  const stringStartPage = callTableStartPage + numCallPages;

  let curPage = stringStartPage + stringPages;
  const globalVarListPage = curPage++;

  for (const rd of runData) {
    rd.varListPage = curPage++;
    rd.traceMapStartPage = curPage;
    rd.numTraceMapPages = Math.max(1, Math.ceil((1 + rd.channels.length) / mapEntriesPerPage));
    curPage += rd.numTraceMapPages;

    rd.numTimeDataPages = Math.ceil(rd.time.length / doublesPerPage);
    rd.numTimeDescPages = Math.max(1, Math.ceil(Math.max(1, rd.numTimeDataPages) / ptrsPerDescPage));
    rd.timeDescStartPage = curPage;
    curPage += rd.numTimeDescPages;

    for (const ch of rd.channels) {
      ch.numDataPages = Math.ceil(ch.data.length / samplesPerPage);
      ch.numDescPages = Math.max(1, Math.ceil(Math.max(1, ch.numDataPages) / ptrsPerDescPage));
      ch.firstDescPage = curPage;
      curPage += ch.numDescPages;
    }

    rd.timeStartPage = curPage;
    curPage += rd.numTimeDataPages;

    for (const ch of rd.channels) {
      ch.startDataPage = curPage;
      curPage += ch.numDataPages;
    }
  }

  const totalPages = curPage;
  const totalFileSize = totalPages * pageSize;
  const bytes = new Uint8Array(totalFileSize);
  const view = new DataView(bytes.buffer);
  const createdSec =
    options?.createdEpochSec != null ? BigInt(options.createdEpochSec) : BigInt(Math.floor(Date.now() / 1000));

  // 1. Page 0 Header
  view.setBigUint64(0, GUID_PART_0, true);
  view.setBigUint64(8, GUID_PART_1, true);
  view.setFloat64(16, VERIFY_FLOAT_1, true);
  view.setFloat64(24, VERIFY_FLOAT_2, true);
  view.setFloat64(32, VERIFY_FLOAT_3, true);
  view.setFloat64(40, VERIFY_FLOAT_4, true);
  view.setUint32(48, 1, true);
  view.setUint32(52, pageSize >= 4096 ? 3 : pageSize >= 2048 ? 2 : 1, true);
  view.setBigUint64(56, BigInt(HEADER_SIZE), true);
  view.setBigUint64(64, BigInt(pageSize), true);
  view.setBigUint64(72, 1048576n, true);
  view.setBigUint64(80, 44n, true);
  view.setBigUint64(88, BigInt(totalPages), true);
  view.setBigUint64(96, 1n, true);
  view.setBigUint64(104, BigInt(callTableStartPage), true);
  view.setBigUint64(112, BigInt(stringStartPage), true);
  view.setBigUint64(120, BigInt(globalVarListPage), true);
  view.setBigUint64(128, BigInt(runData[0]!.traceMapStartPage), true);
  view.setBigInt64(136, createdSec, true);
  view.setBigInt64(144, createdSec, true);

  // Multi-run index starting at offset 160
  view.setUint32(160, runData.length, true);
  for (let r = 0; r < runData.length && 164 + r * 16 + 12 <= pageSize; r++) {
    const rd = runData[r]!;
    const off = 164 + r * 16;
    view.setUint32(off + 0, rd.varListPage, true);
    view.setUint32(off + 4, 0, true);
    view.setUint32(off + 8, rd.traceMapStartPage, true);
  }

  // 2. Page 1 Root Call
  const p1 = pageSize;
  view.setUint32(p1 + 0, CALL_TYPE_ROOT, true);
  view.setUint32(p1 + 4, 1, true);
  view.setUint32(p1 + 8, stringStartPage, true);
  view.setUint32(p1 + 12, totalCalls, true);

  // 3. Multi-page CallTable
  for (let cp = 0; cp < numCallPages; cp++) {
    const pOff = (callTableStartPage + cp) * pageSize;
    const startIdx = cp * callsPerCallPage;
    const cnt = Math.min(callsPerCallPage, totalCalls - startIdx);
    const nextCp = cp + 1 < numCallPages ? callTableStartPage + cp + 1 : 0;
    view.setUint32(pOff + 0, cnt, true);
    view.setUint32(pOff + 4, nextCp, true);
    let eOff = pOff + 16;

    for (let k = 0; k < cnt; k++) {
      const idx = startIdx + k;
      if (idx === 0) {
        view.setUint32(eOff + 0, 1, true);
        view.setUint32(eOff + 4, 0, true);
        view.setUint32(eOff + 8, globalVarListPage, true);
        view.setUint32(eOff + 16, CALL_TYPE_ROOT, true);
      } else if (idx === 1) {
        view.setUint32(eOff + 0, 3, true);
        view.setUint32(eOff + 4, 1, true);
        view.setUint32(eOff + 8, globalVarListPage, true);
        view.setUint32(eOff + 16, CALL_TYPE_TRACE, true);
      } else if (idx === 2) {
        view.setUint32(eOff + 0, 2, true);
        view.setUint32(eOff + 4, 1, true);
        view.setUint32(eOff + 8, globalVarListPage, true);
        view.setUint32(eOff + 16, CALL_TYPE_MODULE, true);
      } else {
        const ch = primaryChannels[idx - 3]!;
        view.setUint32(eOff + 0, ch.callId, true);
        view.setUint32(eOff + 4, 2, true);
        view.setUint32(eOff + 8, globalVarListPage, true);
        view.setUint32(eOff + 16, CALL_TYPE_TRACE, true);
      }
      eOff += 24;
    }
  }

  // 4. StringTable (contiguous across stringPages)
  let strPos = stringStartPage * pageSize + 4;
  for (const [k, v] of stringPairs) {
    strPos = writeTaggedString(bytes, view, strPos, k);
    strPos = writeTaggedString(bytes, view, strPos, v);
  }

  // 5. Global VarList & per-run VarLists
  writeVarListEntries(bytes, view, globalVarListPage, pageSize, [
    ["Format", "MHI_V5"],
    ...(options?.projectName ? [["Name", options.projectName] as [string, string]] : []),
    ["Description", options?.runDescription ?? "Main Simulation Run"],
  ]);

  for (let r = 0; r < runData.length; r++) {
    const rd = runData[r]!;
    writeVarListEntries(bytes, view, rd.varListPage, pageSize, [
      ["RunIndex", String(r)],
      ["Description", rd.description],
    ]);

    // Multi-page TraceMap
    const totalEntries = 1 + rd.channels.length;
    for (let mp = 0; mp < rd.numTraceMapPages; mp++) {
      const pOff = (rd.traceMapStartPage + mp) * pageSize;
      const nextMp = mp + 1 < rd.numTraceMapPages ? rd.traceMapStartPage + mp + 1 : 0;
      view.setUint32(pOff + 0, nextMp, true);
      view.setUint32(pOff + 4, 0, true);
      let mOff = pOff + 8;
      const startIdx = mp * mapEntriesPerPage;
      const cnt = Math.min(mapEntriesPerPage, totalEntries - startIdx);
      for (let k = 0; k < cnt; k++) {
        const idx = startIdx + k;
        if (idx === 0) {
          view.setUint32(mOff + 0, 3, true);
          view.setUint32(mOff + 4, rd.timeDescStartPage, true);
          view.setUint32(mOff + 8, 0, true);
        } else {
          const ch = rd.channels[idx - 1]!;
          view.setUint32(mOff + 0, ch.callId, true);
          view.setUint32(mOff + 4, ch.firstDescPage, true);
          view.setUint32(mOff + 8, 0, true);
        }
        mOff += 12;
      }
    }

    // Chained Time Descriptor Pages (always REAL64)
    for (let dp = 0; dp < rd.numTimeDescPages; dp++) {
      const pDesc = (rd.timeDescStartPage + dp) * pageSize;
      const nextDp = dp + 1 < rd.numTimeDescPages ? rd.timeDescStartPage + dp + 1 : 0;
      view.setUint32(pDesc + 0, nextDp, true);
      view.setUint32(pDesc + 8, rd.varListPage, true);
      view.setUint32(pDesc + 24, VAR_TYPE_REAL64, true);
      view.setUint32(pDesc + 28, 0, true);
      view.setUint32(pDesc + 36, dp === 0 ? rd.time.length : 0, true);
      const pStart = dp * ptrsPerDescPage;
      const pCnt = Math.min(ptrsPerDescPage, rd.numTimeDataPages - pStart);
      for (let k = 0; k < pCnt; k++) {
        view.setUint32(pDesc + 44 + k * 8, rd.timeStartPage + pStart + k, true);
      }
    }

    // Time Data Pages
    let tIdx = 0;
    for (let p = 0; p < rd.numTimeDataPages; p++) {
      const destOff = (rd.timeStartPage + p) * pageSize;
      const cnt = Math.min(doublesPerPage, rd.time.length - tIdx);
      for (let s = 0; s < cnt; s++) {
        view.setFloat64(destOff + s * 8, rd.time[tIdx + s]!, true);
      }
      tIdx += cnt;
    }

    // Chained Channel Descriptor Pages + Data Pages
    for (const ch of rd.channels) {
      for (let dp = 0; dp < ch.numDescPages; dp++) {
        const pDesc = (ch.firstDescPage + dp) * pageSize;
        const nextDp = dp + 1 < ch.numDescPages ? ch.firstDescPage + dp + 1 : 0;
        view.setUint32(pDesc + 0, nextDp, true);
        view.setUint32(pDesc + 8, rd.varListPage, true);
        view.setUint32(pDesc + 24, ch.varType, true);
        view.setUint32(pDesc + 28, 3, true);
        view.setUint32(pDesc + 36, dp === 0 ? ch.data.length : 0, true);
        const pStart = dp * ptrsPerDescPage;
        const pCnt = Math.min(ptrsPerDescPage, ch.numDataPages - pStart);
        for (let k = 0; k < pCnt; k++) {
          view.setUint32(pDesc + 44 + k * 8, ch.startDataPage + pStart + k, true);
        }
      }

      let sIdx = 0;
      for (let p = 0; p < ch.numDataPages; p++) {
        const destOff = (ch.startDataPage + p) * pageSize;
        const cnt = Math.min(samplesPerPage, ch.data.length - sIdx);
        if (ch.varType === VAR_TYPE_REAL32) {
          for (let s = 0; s < cnt; s++) {
            view.setFloat32(destOff + s * 4, ch.data[sIdx + s]!, true);
          }
        } else if (ch.varType === VAR_TYPE_INT32) {
          for (let s = 0; s < cnt; s++) {
            view.setInt32(destOff + s * 4, Math.trunc(ch.data[sIdx + s]!), true);
          }
        } else {
          for (let s = 0; s < cnt; s++) {
            view.setFloat64(destOff + s * 8, ch.data[sIdx + s]!, true);
          }
        }
        sIdx += cnt;
      }
    }
  }

  return bytes;
}
