// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * High-performance parser and reader for PSCAD *.psout binary files.
 *
 * Implements full MHI v5 multi-page binary decoding:
 * - Multi-page RootDir / CallTable / TraceMap / VarList / StringTable / DescPage chains
 * - VAR_TYPE_REAL64 (33), VAR_TYPE_REAL32 (32), VAR_TYPE_INT32 (18)
 * - Dynamic pageSize / bytesPerSample (supports > 15,616 samples & 50+ traces)
 * - Multi-run indexing and cross-page string table decoding
 */

import type { SimulationResultLike } from "../comtrade/comtrade-writer.js";
import {
  type PscadCallType,
  type PscadPsoutCall,
  type PscadPsoutDocument,
  type PscadPsoutHeader,
  type PscadPsoutRun,
  type PscadPsoutTrace,
} from "./psout-types.js";

const HEADER_SIZE = 160;
const DEFAULT_PAGE_SIZE = 1024;
const GUID_PART_0 = 0xf385ca3d83104ea2n;
const GUID_PART_1 = 0xaaf6d6a10e09c907n;
const VERIFY_FLOAT_1 = 3.141592653589793;
const VERIFY_FLOAT_2 = 9461000000000000.0;
const VERIFY_FLOAT_3 = 6.62607004e-34;
const VERIFY_FLOAT_4 = -1.23456789;

const VAR_TYPE_REAL32 = 32;
const VAR_TYPE_REAL64 = 33;
const VAR_TYPE_INT32 = 18;

const CALL_TYPE_MODULE = 1;
const CALL_TYPE_TRACE = 2;
const CALL_TYPE_ROOT = 3;

interface RawCallRecord {
  id: number;
  parentId: number;
  callType: number;
  varListPage: number;
  descPage: number;
  sampleCount: number;
  domainCallId: number;
  varType: number;
  order: number;
  runIndex: number;
}

function bytesPerSampleForVarType(varType: number): number {
  if (varType === VAR_TYPE_REAL32 || varType === VAR_TYPE_INT32) return 4;
  return 8;
}

function readTraceSamples(
  bytes: Uint8Array,
  view: DataView,
  pageSize: number,
  pageCount: number,
  descPage: number,
  totalSamples: number,
  varType: number,
): Float64Array {
  if (descPage <= 0 || descPage >= pageCount || totalSamples <= 0) {
    return new Float64Array(0);
  }
  const out = new Float64Array(totalSamples);
  const bps = bytesPerSampleForVarType(varType);
  const samplesPerPage = Math.max(1, Math.floor(pageSize / bps));
  const ptrsPerDescPage = Math.max(1, Math.floor((pageSize - 44) / 8));
  let readCount = 0;
  let curDescPage = descPage;
  const visitedDesc = new Set<number>();

  while (curDescPage > 0 && curDescPage < pageCount && readCount < totalSamples && !visitedDesc.has(curDescPage)) {
    visitedDesc.add(curDescPage);
    const descOffset = curDescPage * pageSize;
    if (descOffset + pageSize > bytes.length) break;
    const nextDescPage = view.getUint32(descOffset + 0, true);

    for (let chunk = 0; chunk < ptrsPerDescPage && readCount < totalSamples; chunk++) {
      const ptrOffset = descOffset + 44 + chunk * 8;
      if (ptrOffset + 4 > descOffset + pageSize) break;
      const dataPage = view.getUint32(ptrOffset, true);
      if (dataPage <= 0 || dataPage >= pageCount) break;
      const dataOffset = dataPage * pageSize;
      if (dataOffset + pageSize > bytes.length) break;

      const remaining = totalSamples - readCount;
      const chunkCount = remaining < samplesPerPage ? remaining : samplesPerPage;
      if (varType === VAR_TYPE_REAL32) {
        for (let s = 0; s < chunkCount; s++) {
          out[readCount + s] = view.getFloat32(dataOffset + s * 4, true);
        }
      } else if (varType === VAR_TYPE_INT32) {
        for (let s = 0; s < chunkCount; s++) {
          out[readCount + s] = view.getInt32(dataOffset + s * 4, true);
        }
      } else {
        for (let s = 0; s < chunkCount; s++) {
          out[readCount + s] = view.getFloat64(dataOffset + s * 8, true);
        }
      }
      readCount += chunkCount;
    }

    curDescPage = nextDescPage;
  }

  return readCount === totalSamples ? out : out.slice(0, readCount);
}

export function readPscadPsout(rawInput: Uint8Array | ArrayBuffer): PscadPsoutDocument {
  const bytes = rawInput instanceof Uint8Array ? rawInput : new Uint8Array(rawInput);
  if (bytes.length < HEADER_SIZE) {
    throw new Error(`Invalid PSCAD .psout file: buffer size (${bytes.length}) is smaller than 160-byte header.`);
  }

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // 1. Verify Magic GUID & endianness float verification constants
  const guid0 = view.getBigUint64(0, true);
  const guid1 = view.getBigUint64(8, true);
  if (guid0 !== GUID_PART_0 || guid1 !== GUID_PART_1) {
    throw new Error("Invalid PSCAD .psout file: Magic GUID mismatch.");
  }

  const d1 = view.getFloat64(16, true);
  const d2 = view.getFloat64(24, true);
  const d3 = view.getFloat64(32, true);
  const d4 = view.getFloat64(40, true);
  if (d1 !== VERIFY_FLOAT_1 || d2 !== VERIFY_FLOAT_2 || d3 !== VERIFY_FLOAT_3 || d4 !== VERIFY_FLOAT_4) {
    throw new Error("Invalid PSCAD .psout file: Verification float constant mismatch (unsupported byte order).");
  }

  const version = view.getUint32(48, true);
  if (version !== 1) {
    throw new Error("Unsupported PSCAD .psout format version.");
  }

  const guid = Array.from(bytes.subarray(0, 16))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

  const rawPageSize = Number(view.getBigUint64(64, true));
  const pageSize = rawPageSize > 0 ? rawPageSize : DEFAULT_PAGE_SIZE;
  const rawPageCount = Number(view.getBigUint64(88, true));
  const maxPagesInBuf = Math.floor(bytes.length / pageSize);
  const pageCount = rawPageCount > 0 && rawPageCount <= maxPagesInBuf ? rawPageCount : maxPagesInBuf;

  const stringTableStartPage = Number(view.getBigUint64(112, true));
  const varListHdrPage = Number(view.getBigUint64(120, true));
  const createdSec = Number(view.getBigInt64(136, true));
  const modifiedSec = Number(view.getBigInt64(144, true));

  const header: PscadPsoutHeader = {
    version,
    pageSize,
    pageCount,
    createdOn: new Date(createdSec * 1000),
    modifiedOn: new Date(modifiedSec * 1000),
    guid,
  };

  const rawRuns = bytes.length >= 164 ? view.getUint32(160, true) : 1;
  const numRuns = rawRuns > 0 && rawRuns < 1024 ? rawRuns : 1;

  // 2. Read multi-page Call Table
  let callTablePage = Number(view.getBigUint64(104, true));
  if (callTablePage <= 0 || callTablePage >= pageCount) callTablePage = 2;

  const baseCalls: RawCallRecord[] = [];
  const callById = new Map<number, RawCallRecord>();
  const visitedCallPages = new Set<number>();
  const maxCallsPerPage = Math.max(1, Math.floor((pageSize - 16) / 24));
  let order = 0;

  while (callTablePage > 0 && callTablePage < pageCount && !visitedCallPages.has(callTablePage)) {
    visitedCallPages.add(callTablePage);
    const pOff = callTablePage * pageSize;
    if (pOff + pageSize > bytes.length) break;
    const callCountOnPage = view.getUint32(pOff + 0, true);
    const nextCallPage = view.getUint32(pOff + 4, true);
    const countToRead = Math.min(callCountOnPage, maxCallsPerPage);
    let eOff = pOff + 16;

    for (let i = 0; i < countToRead; i++) {
      const cId = view.getUint32(eOff + 0, true);
      const pId = view.getUint32(eOff + 4, true);
      const vlPage = view.getUint32(eOff + 8, true);
      const cType = view.getUint32(eOff + 16, true);
      if (cId > 0) {
        const rec: RawCallRecord = {
          id: cId,
          parentId: pId,
          callType: cType > 0 ? cType : CALL_TYPE_TRACE,
          varListPage: vlPage,
          descPage: 0,
          sampleCount: 0,
          domainCallId: 0,
          varType: VAR_TYPE_REAL64,
          order: order++,
          runIndex: 0,
        };
        baseCalls.push(rec);
        callById.set(cId, rec);
      }
      eOff += 24;
    }

    callTablePage = nextCallPage;
  }

  // 3. Scan string tables & metadata pages (supporting cross-page string table spans)
  const propertyMap = new Map<number, Map<string, string>>();
  const nameMap = new Map<number, string>();
  scanMetadata(bytes, pageSize, pageCount, stringTableStartPage, varListHdrPage, propertyMap, nameMap);

  // 4. Build calls hierarchy from CallTable
  const callsById = new Map<number, PscadPsoutCall>();
  let rootCall: PscadPsoutCall | undefined;

  for (const raw of baseCalls) {
    let callType: PscadCallType = "Unknown";
    if (raw.callType === CALL_TYPE_MODULE) callType = "Module";
    else if (raw.callType === CALL_TYPE_TRACE) callType = "Trace";
    else if (raw.callType === CALL_TYPE_ROOT) callType = "Root";

    let props = propertyMap.get(raw.id);
    if (!props) {
      props = new Map<string, string>();
      propertyMap.set(raw.id, props);
    }
    if (raw.varListPage > 0 && raw.varListPage < pageCount) {
      const varProps = parseVarListChain(bytes, view, raw.varListPage, pageSize, pageCount);
      for (const [k, v] of varProps) {
        if (!props.has(k)) props.set(k, v);
      }
    }

    const explicitName =
      nameMap.get(raw.id) ||
      props.get("Name") ||
      props.get("Component") ||
      props.get("DataName") ||
      props.get("Description") ||
      `Call_${raw.id}`;

    const call: PscadPsoutCall = {
      id: raw.id,
      parentId: raw.parentId,
      callType,
      name: explicitName,
      order: raw.order,
      properties: props,
      children: [],
    };
    callsById.set(raw.id, call);
    if (callType === "Root" && !rootCall) rootCall = call;
  }

  if (!rootCall && callsById.size > 0) {
    rootCall = callsById.get(1) ?? callsById.values().next().value;
  }

  for (const call of callsById.values()) {
    if (call.parentId > 0 && call.parentId !== call.id) {
      const parent = callsById.get(call.parentId);
      if (parent) {
        parent.children = parent.children ?? [];
        parent.children.push(call);
      }
    }
  }

  const callPaths = new Map<string, PscadPsoutCall>();
  const pathForCall = new Map<number, string>();
  function indexPaths(node: PscadPsoutCall, currentPath: string): void {
    const fullPath = currentPath ? `${currentPath}/${node.name}` : node.name;
    callPaths.set(fullPath, node);
    pathForCall.set(node.id, fullPath);
    for (const child of node.children ?? []) indexPaths(child, fullPath);
  }
  if (rootCall) indexPaths(rootCall, "");

  // 5. Decode traces per run across chained TraceMap and chained DescPages
  const extractRunTraces = (runIdx: number): { traces: Map<number, PscadPsoutTrace>; timeTrace?: PscadPsoutTrace } => {
    const runTraces = new Map<number, PscadPsoutTrace>();
    let timeTrace: PscadPsoutTrace | undefined;
    let traceMapPage = 0;
    const runRecOff = 164 + runIdx * 16;
    let runVarListPage = 0;
    if (bytes.length >= runRecOff + 12) {
      runVarListPage = view.getUint32(runRecOff + 0, true);
      traceMapPage = view.getUint32(runRecOff + 8, true);
    }
    if ((traceMapPage <= 0 || traceMapPage >= pageCount) && runIdx === 0) {
      const hdrTracePage = Number(view.getBigUint64(128, true));
      traceMapPage = hdrTracePage > 0 && hdrTracePage < pageCount ? hdrTracePage : 9;
    }

    const visitedMap = new Set<number>();
    while (traceMapPage > 0 && traceMapPage < pageCount && !visitedMap.has(traceMapPage)) {
      visitedMap.add(traceMapPage);
      const pOff = traceMapPage * pageSize;
      if (pOff + pageSize > bytes.length) break;
      const nextTraceMapPage = view.getUint32(pOff + 0, true);
      let mOff = pOff + 8;
      const pEnd = pOff + pageSize;

      while (mOff + 12 <= pEnd) {
        const tCallId = view.getUint32(mOff + 0, true);
        const tDescPage = view.getUint32(mOff + 4, true);
        mOff += 12;
        if (tCallId === 0 && tDescPage === 0) break;
        if (tDescPage <= 0 || tDescPage >= pageCount) continue;

        const descOff = tDescPage * pageSize;
        if (descOff + pageSize > bytes.length) continue;
        const varType = view.getUint32(descOff + 24, true) || VAR_TYPE_REAL64;
        const domainId = view.getUint32(descOff + 28, true);
        const sampleCount = view.getUint32(descOff + 36, true);
        if (sampleCount === 0) continue;

        let call = callsById.get(tCallId);
        if (!call) {
          const props = propertyMap.get(tCallId) ?? new Map<string, string>();
          if (runVarListPage > 0 && runVarListPage < pageCount) {
            for (const [k, v] of parseVarListChain(bytes, view, runVarListPage, pageSize, pageCount)) {
              if (!props.has(k)) props.set(k, v);
            }
          }
          call = {
            id: tCallId,
            parentId: 1,
            callType: "Trace",
            name: nameMap.get(tCallId) || props.get("Name") || `Call_${tCallId}`,
            order: callsById.size,
            dataPage: tDescPage,
            properties: props,
            children: [],
          };
          callsById.set(tCallId, call);
        } else if (runIdx === 0) {
          call.dataPage = tDescPage;
        }

        const values = readTraceSamples(bytes, view, pageSize, pageCount, tDescPage, sampleCount, varType);
        let min = Infinity;
        let max = -Infinity;
        for (let k = 0; k < values.length; k++) {
          const v = values[k]!;
          if (v < min) min = v;
          if (v > max) max = v;
        }
        if (!Number.isFinite(min)) min = max = 0;

        const unit = call.properties.get("Unit") ?? "";
        const group = call.properties.get("Group") || (call.parentId === 3 ? "Currents" : "Voltages");
        const description = call.properties.get("Description") || call.name;

        const traceObj: PscadPsoutTrace = {
          id: call.id,
          call,
          name: call.name,
          unit,
          group,
          description,
          values,
          min,
          max,
        };
        runTraces.set(call.id, traceObj);

        if (
          !timeTrace &&
          (call.id === 3 ||
            domainId === 0 ||
            unit === "s" ||
            call.name.toLowerCase().includes("time") ||
            call.name.toLowerCase().includes("domain"))
        ) {
          timeTrace = traceObj;
        }
      }

      traceMapPage = nextTraceMapPage;
    }

    let runTime = timeTrace?.values;
    if (!runTime) {
      const maxLen = Math.max(0, ...Array.from(runTraces.values()).map((t) => t.values.length));
      runTime = new Float64Array(maxLen);
      const dt = 50e-6;
      for (let k = 0; k < maxLen; k++) runTime[k] = k * dt;
    }
    for (const tr of runTraces.values()) tr.time = runTime;
    return timeTrace ? { traces: runTraces, timeTrace } : { traces: runTraces };
  };

  const extractedRuns: { traces: Map<number, PscadPsoutTrace>; timeTrace?: PscadPsoutTrace }[] = [];
  for (let r = 0; r < numRuns; r++) {
    extractedRuns.push(extractRunTraces(r));
  }
  const primaryTraces = extractedRuns[0]!.traces;
  const primaryTimeTrace = extractedRuns[0]!.timeTrace;

  const buildRun = (idx: number, desc: string, runTraces: Map<number, PscadPsoutTrace>): PscadPsoutRun => ({
    index: idx,
    description: desc,
    traces: runTraces,
    getTrace(pathOrId: string | number): PscadPsoutTrace | undefined {
      if (typeof pathOrId === "number") return runTraces.get(pathOrId);
      const call = callPaths.get(pathOrId);
      if (call) {
        const direct = runTraces.get(call.id);
        if (direct) return direct;
        for (const child of call.children ?? []) {
          const t = runTraces.get(child.id);
          if (t) return t;
        }
      }
      for (const t of runTraces.values()) {
        if (t.name === pathOrId || t.description === pathOrId) return t;
      }
      return undefined;
    },
    listTracePaths(): string[] {
      const paths: string[] = [];
      for (const t of runTraces.values()) {
        const p = pathForCall.get(t.call.id);
        if (p) paths.push(p);
      }
      return paths;
    },
  });

  const collectDescendantIds = (call: PscadPsoutCall, out: Set<number>) => {
    out.add(call.id);
    for (const ch of call.children ?? []) collectDescendantIds(ch, out);
  };

  let runs: PscadPsoutRun[];
  if (extractedRuns.length > 1) {
    runs = extractedRuns.map((er, idx) => {
      const runVarListPage = bytes.length >= 164 + idx * 16 + 4 ? view.getUint32(164 + idx * 16, true) : 0;
      const runProps =
        runVarListPage > 0 && runVarListPage < pageCount
          ? parseVarListChain(bytes, view, runVarListPage, pageSize, pageCount)
          : undefined;
      const desc = runProps?.get("Description") || `Run #${idx + 1}`;
      return buildRun(idx, desc, er.traces);
    });
  } else {
    const runNodes = (rootCall?.children ?? []).filter((c) => /^run\s*#?\d+/i.test(c.name));
    runs =
      runNodes.length > 1
        ? runNodes.map((rn, idx) => {
            const ids = new Set<number>();
            collectDescendantIds(rn, ids);
            const subset = new Map<number, PscadPsoutTrace>();
            for (const [tid, tr] of primaryTraces.entries()) {
              if (ids.has(tid)) subset.set(tid, tr);
            }
            return buildRun(idx, rn.name, subset.size > 0 ? subset : primaryTraces);
          })
        : [buildRun(0, "Main Simulation Run", primaryTraces)];
  }

  return {
    header,
    numRuns: runs.length,
    rootCall,
    run(index = 0): PscadPsoutRun {
      return runs[index] ?? runs[0]!;
    },
    getCall(path: string): PscadPsoutCall | undefined {
      return callPaths.get(path);
    },
    toSimulationResult(runIndex: number = 0): SimulationResultLike {
      const busVoltages = new Map<string, Float64Array>();
      const branchCurrents = new Map<string, Float64Array>();
      const controlSignals = new Map<string, Float64Array>();
      const selectedRun = runs[Math.max(0, Math.min(runs.length - 1, runIndex))]!;
      const selectedTraces = selectedRun.traces;
      const selectedTime =
        Array.from(selectedTraces.values()).find(
          (t) => (t.id === 3 || /^(domain|time)$/i.test(t.name)) && t.time?.length,
        )?.time ??
        primaryTimeTrace?.values ??
        new Float64Array(0);

      for (const trace of selectedTraces.values()) {
        if (trace.id === 3 || /^(domain|time)$/i.test(trace.name)) continue;

        const cleanName = trace.name.replace(/^V_/, "").replace(/^I_/, "");
        const grp = trace.group.toLowerCase();
        const nm = trace.name.toLowerCase();
        const u = trace.unit.toLowerCase();

        if (grp.includes("volt") || nm.includes("volt") || u === "kv" || u === "v" || u === "pu") {
          const finalName = busVoltages.has(cleanName) ? `${cleanName}_${trace.id}` : cleanName;
          busVoltages.set(finalName, trace.values);
        } else if (grp.includes("curr") || nm.includes("curr") || u === "ka" || u === "a") {
          const finalName = branchCurrents.has(cleanName) ? `${cleanName}_${trace.id}` : cleanName;
          branchCurrents.set(finalName, trace.values);
        } else {
          const finalName = controlSignals.has(cleanName) ? `${cleanName}_${trace.id}` : cleanName;
          controlSignals.set(finalName, trace.values);
        }
      }

      return {
        time: selectedTime,
        busVoltages,
        branchCurrents,
        controlSignals,
      };
    },
  };
}

/**
 * Scans tagged strings `[0x01, 0x01, len_lo, len_hi, chars...]` across contiguous
 * string-table regions (without clipping entries crossing page boundaries) and metadata pages.
 */
function scanMetadata(
  bytes: Uint8Array,
  pageSize: number,
  pageCount: number,
  stringTableStartPage: number,
  varListHdrPage: number,
  propertyMap: Map<number, Map<string, string>>,
  nameMap: Map<number, string>,
): void {
  const decoder = new TextDecoder();

  const scanByteSpan = (startOff: number, endOff: number) => {
    let pos = startOff;
    while (pos + 4 < endOff) {
      if (bytes[pos] === 0x01 && bytes[pos + 1] === 0x01) {
        const slen = bytes[pos + 2]! | (bytes[pos + 3]! << 8);
        if (slen > 0 && slen < 512 && pos + 4 + slen <= endOff) {
          const str = decoder.decode(bytes.subarray(pos + 4, pos + 4 + slen));
          const colonIdx = str.indexOf(":");
          if (colonIdx > 0) {
            const id = parseInt(str.substring(0, colonIdx), 10);
            const key = str.substring(colonIdx + 1);
            if (!Number.isNaN(id)) {
              let nextPos = pos + 4 + slen;
              while (nextPos % 4 !== 0) nextPos++;
              let val = "";
              if (nextPos + 4 < endOff && bytes[nextPos] === 0x01 && bytes[nextPos + 1] === 0x01) {
                const vlen = bytes[nextPos + 2]! | (bytes[nextPos + 3]! << 8);
                if (vlen > 0 && vlen < 512 && nextPos + 4 + vlen <= endOff) {
                  val = decoder.decode(bytes.subarray(nextPos + 4, nextPos + 4 + vlen));
                }
              }
              let props = propertyMap.get(id);
              if (!props) {
                props = new Map<string, string>();
                propertyMap.set(id, props);
              }
              if (val || !props.has(key)) props.set(key, val);
              if (key === "Name" && val) nameMap.set(id, val);
            }
          }
          pos += 4 + slen;
          continue;
        }
      }
      pos++;
    }
  };

  // First, scan contiguous string table region without page-boundary clipping
  const strStart = stringTableStartPage > 0 && stringTableStartPage < pageCount ? stringTableStartPage : 3;
  const strEndPage =
    varListHdrPage > strStart && varListHdrPage <= pageCount ? varListHdrPage : Math.min(pageCount, strStart + 16);
  scanByteSpan(strStart * pageSize, Math.min(bytes.length, strEndPage * pageSize));

  // Second, scan earlier/remaining metadata pages (for fixtures where strings appear in other metadata pages)
  const fallbackEnd = Math.min(pageCount, 2000);
  for (let p = 0; p < fallbackEnd; p++) {
    if (p >= strStart && p < strEndPage) continue;
    const pStart = p * pageSize;
    const pEnd = pStart + pageSize;
    if (pEnd > bytes.length) break;
    scanByteSpan(pStart, pEnd);
  }
}

/**
 * Parses chained binary VarList pages containing tagged key-value pairs.
 */
function parseVarListChain(
  bytes: Uint8Array,
  view: DataView,
  startPage: number,
  pageSize: number,
  pageCount: number,
): Map<string, string> {
  const map = new Map<string, string>();
  let pageNum = startPage;
  const visited = new Set<number>();

  while (pageNum > 0 && pageNum < pageCount && !visited.has(pageNum)) {
    visited.add(pageNum);
    const pageOffset = pageNum * pageSize;
    if (pageOffset + pageSize > bytes.length) break;

    const nextPage = view.getUint32(pageOffset + 0, true);
    const pageBytes = bytes.subarray(pageOffset, pageOffset + pageSize);
    let pos = 8;

    while (pos + 12 < pageSize) {
      const varType =
        pageBytes[pos]! | (pageBytes[pos + 1]! << 8) | (pageBytes[pos + 2]! << 16) | (pageBytes[pos + 3]! << 24);
      if (varType === 0) {
        pos += 4;
        continue;
      }
      pos += 4;

      if (pageBytes[pos] !== 0x01 || pageBytes[pos + 1] !== 0x01) {
        pos++;
        continue;
      }
      const keyLen = pageBytes[pos + 2]! | (pageBytes[pos + 3]! << 8);
      pos += 4;
      let key = "";
      for (let i = 0; i < keyLen && pos + i < pageSize; i++) {
        const b = pageBytes[pos + i]!;
        if (b >= 32 && b <= 126) key += String.fromCharCode(b);
      }
      pos += (keyLen + 3) & ~3;

      while (pos < pageSize && pageBytes[pos] === 0) pos++;
      if (pos >= pageSize) break;

      if (pageBytes[pos] === 0x01 && pageBytes[pos + 1] === 0x01) {
        const valLen = pageBytes[pos + 2]! | (pageBytes[pos + 3]! << 8);
        pos += 4;
        let val = "";
        for (let i = 0; i < valLen && pos + i < pageSize; i++) {
          const b = pageBytes[pos + i]!;
          if (b >= 32 && b <= 126) val += String.fromCharCode(b);
        }
        pos += (valLen + 3) & ~3;
        if (key && val) map.set(key, val);
      }
    }

    pageNum = nextPage;
  }

  return map;
}
