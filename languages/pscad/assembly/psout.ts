// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AssemblyScript WebAssembly Kernel for PSCAD *.psout binary files.
 *
 * Implements multi-page MHI v5 `.psout` binary serialization & deserialization:
 * - Chained multi-page CallTable, TraceMap, VarList, RootDir, StringTable, and DescPage pointer tables
 * - Support for > 15,616 samples (40,000+ samples) and >= 40 traces (50+ traces)
 * - VAR_TYPE_REAL64, VAR_TYPE_REAL32, and VAR_TYPE_INT32
 * - Dynamic pageSize / bytesPerSample
 * - Multi-run indexing
 */

// =============================================================================
// Constants & Magic Identifiers
// =============================================================================

export const HEADER_SIZE: u32 = 160;
export const DEFAULT_PAGE_SIZE: u32 = 1024;

// 128-bit GUID: a2 4e 10 83 3d ca 85 f3 07 c9 09 0e a1 d6 f6 aa
export const GUID_PART_0: u64 = 0xf385ca3d83104ea2;
export const GUID_PART_1: u64 = 0xaaf6d6a10e09c907;

// IEEE 754 Float64 verification constants
export const VERIFY_FLOAT_1: f64 = 3.141592653589793;
export const VERIFY_FLOAT_2: f64 = 9461000000000000.0;
export const VERIFY_FLOAT_3: f64 = 6.62607004e-34;
export const VERIFY_FLOAT_4: f64 = -1.23456789;

// Call types
export const CALL_TYPE_INVALID: u32 = 0;
export const CALL_TYPE_MODULE: u32 = 1;
export const CALL_TYPE_TRACE: u32 = 2;
export const CALL_TYPE_ROOT: u32 = 3;

// Variable data types
export const VAR_TYPE_STRING: u32 = 128;
export const VAR_TYPE_REAL64: u32 = 33;
export const VAR_TYPE_REAL32: u32 = 32;
export const VAR_TYPE_INT32: u32 = 18;

// Error codes
export const ERR_OK: i32 = 0;
export const ERR_INVALID_BUFFER: i32 = -1;
export const ERR_INVALID_MAGIC: i32 = -2;
export const ERR_INVALID_FLOATS: i32 = -3;
export const ERR_UNSUPPORTED_VERSION: i32 = -4;
export const ERR_OUT_OF_BOUNDS: i32 = -5;
export const ERR_CORRUPT_PAGE: i32 = -6;

// =============================================================================
// Memory Management & Working Buffer
// =============================================================================

let g_output_buf_ptr: usize = 0;
let g_output_buf_len: u32 = 0;

export function psout_alloc_buffer(size: u32): usize {
  return heap.alloc(<usize>size);
}

export function psout_free_buffer(ptr: usize): void {
  if (ptr != 0) {
    heap.free(ptr);
  }
}

export function psout_get_buffer_ptr(): usize {
  return g_output_buf_ptr;
}

export function psout_get_buffer_len(): u32 {
  return g_output_buf_len;
}

function getBytesPerSample(varType: u32): u32 {
  if (varType == VAR_TYPE_REAL32 || varType == VAR_TYPE_INT32) return 4;
  return 8;
}

// =============================================================================
// Deserialization (Reading .psout)
// =============================================================================

class ParsedCall {
  id: u32 = 0;
  parentId: u32 = 0;
  callType: u32 = 0;
  varListPage: u32 = 0;
  descPage: u32 = 0;
  sampleCount: u32 = 0;
  domainCallId: u32 = 0;
  varType: u32 = VAR_TYPE_REAL64;
  order: u32 = 0;
  runIndex: u32 = 0;
}

let g_parsed_calls: Array<ParsedCall> | null = null;
let g_parsed_page_size: u32 = 1024;
let g_parsed_page_count: u32 = 0;
let g_parsed_num_runs: u32 = 1;
let g_parsed_created: i64 = 0;
let g_parsed_modified: i64 = 0;

export function psout_decode(ptr: usize, len: u32): i32 {
  if (ptr == 0 || len < HEADER_SIZE) {
    return ERR_INVALID_BUFFER;
  }

  // 1. Verify Magic GUID
  const guid0 = load<u64>(ptr + 0);
  const guid1 = load<u64>(ptr + 8);
  if (guid0 != GUID_PART_0 || guid1 != GUID_PART_1) {
    return ERR_INVALID_MAGIC;
  }

  // 2. Verify Floating Point Constants
  const d1 = load<f64>(ptr + 16);
  const d2 = load<f64>(ptr + 24);
  const d3 = load<f64>(ptr + 32);
  const d4 = load<f64>(ptr + 40);

  if (d1 != VERIFY_FLOAT_1 || d2 != VERIFY_FLOAT_2 || d3 != VERIFY_FLOAT_3 || d4 != VERIFY_FLOAT_4) {
    return ERR_INVALID_FLOATS;
  }

  // 3. Header fields
  const version = load<u32>(ptr + 48);
  if (version != 1) {
    return ERR_UNSUPPORTED_VERSION;
  }

  const pageSizeVal = <u32>load<u64>(ptr + 64);
  const pageCountVal = <u32>load<u64>(ptr + 88);
  g_parsed_page_size = pageSizeVal > 0 ? pageSizeVal : DEFAULT_PAGE_SIZE;
  const ps = g_parsed_page_size;
  const computedPages = <u32>(len / ps);
  g_parsed_page_count = pageCountVal > 0 && pageCountVal <= computedPages ? pageCountVal : computedPages;
  g_parsed_created = load<i64>(ptr + 136);
  g_parsed_modified = load<i64>(ptr + 144);

  const rawRuns = len >= 164 ? load<u32>(ptr + 160) : 1;
  g_parsed_num_runs = rawRuns > 0 && rawRuns < 1024 ? rawRuns : 1;

  if (g_parsed_calls == null) {
    g_parsed_calls = new Array<ParsedCall>();
  } else {
    g_parsed_calls!.length = 0;
  }

  // 4. Read multi-page Call Table starting at callTablePage (default 2)
  let callTablePage: u32 = <u32>load<u64>(ptr + 104);
  if (callTablePage == 0 || callTablePage >= g_parsed_page_count) {
    callTablePage = 2;
  }
  const visitedCallPages = new Set<u32>();
  let globalOrder: u32 = 0;
  const maxEntriesPerCallPage = (ps - 16) / 24;

  while (callTablePage > 0 && callTablePage < g_parsed_page_count && !visitedCallPages.has(callTablePage)) {
    visitedCallPages.add(callTablePage);
    if (<usize>((callTablePage + 1) * ps) > <usize>len) break;
    const pageOffset: usize = ptr + <usize>(callTablePage * ps);
    const callCountOnPage = load<u32>(pageOffset + 0);
    const nextCallPage = load<u32>(pageOffset + 4);
    const countToRead = callCountOnPage < maxEntriesPerCallPage ? callCountOnPage : maxEntriesPerCallPage;
    let entryOffset = pageOffset + 16;

    for (let i: u32 = 0; i < countToRead; i++) {
      const cId = load<u32>(entryOffset + 0);
      const pId = load<u32>(entryOffset + 4);
      const varListPage = load<u32>(entryOffset + 8);
      const cType = load<u32>(entryOffset + 16);

      if (cId > 0) {
        let call = new ParsedCall();
        call.id = cId;
        call.parentId = pId;
        call.varListPage = varListPage;
        call.callType = cType > 0 ? cType : CALL_TYPE_TRACE;
        call.order = globalOrder++;
        g_parsed_calls!.push(call);
      }
      entryOffset += 24;
    }

    callTablePage = nextCallPage;
  }

  // 5. Read multi-run, multi-page Trace Maps
  for (let r: u32 = 0; r < g_parsed_num_runs; r++) {
    let traceMapPage: u32 = 0;
    const runRecOff: usize = 164 + <usize>(r * 16);
    if (<usize>len >= runRecOff + 12) {
      traceMapPage = load<u32>(ptr + runRecOff + 8);
    }
    if ((traceMapPage == 0 || traceMapPage >= g_parsed_page_count) && r == 0) {
      const hdrTracePage = <u32>load<u64>(ptr + 128);
      if (hdrTracePage > 0 && hdrTracePage < g_parsed_page_count) {
        traceMapPage = hdrTracePage;
      } else {
        traceMapPage = 9;
      }
    }

    const visitedMapPages = new Set<u32>();
    while (traceMapPage > 0 && traceMapPage < g_parsed_page_count && !visitedMapPages.has(traceMapPage)) {
      visitedMapPages.add(traceMapPage);
      if (<usize>((traceMapPage + 1) * ps) > <usize>len) break;
      const pageOffset: usize = ptr + <usize>(traceMapPage * ps);
      const nextTraceMapPage = load<u32>(pageOffset + 0);
      let traceMapOff: usize = pageOffset + 8;
      const pageEnd: usize = pageOffset + <usize>ps;

      while (traceMapOff + 12 <= pageEnd) {
        const tCallId = load<u32>(traceMapOff + 0);
        const tDescPage = load<u32>(traceMapOff + 4);
        if (tCallId == 0 && tDescPage == 0) break;

        if (tDescPage > 0 && tDescPage < g_parsed_page_count) {
          if (<usize>((tDescPage + 1) * ps) <= <usize>len) {
            const descOffset: usize = ptr + <usize>(tDescPage * ps);
            const varType = load<u32>(descOffset + 24);
            const domainId = load<u32>(descOffset + 28);
            const sampleCount = load<u32>(descOffset + 36);

            let found: ParsedCall | null = null;
            if (r == 0) {
              for (let i = 0; i < g_parsed_calls!.length; i++) {
                if (g_parsed_calls![i].id == tCallId) {
                  found = g_parsed_calls![i];
                  break;
                }
              }
            }
            if (found == null) {
              found = new ParsedCall();
              found.id = tCallId;
              found.parentId = 1;
              found.callType = CALL_TYPE_TRACE;
              found.order = <u32>g_parsed_calls!.length;
              found.runIndex = r;
              g_parsed_calls!.push(found);
            }

            found.callType = CALL_TYPE_TRACE;
            found.descPage = tDescPage;
            found.sampleCount = sampleCount;
            found.domainCallId = domainId;
            found.varType = varType > 0 ? varType : VAR_TYPE_REAL64;
            found.runIndex = r;
          }
        }
        traceMapOff += 12;
      }

      traceMapPage = nextTraceMapPage;
    }
  }

  return ERR_OK;
}

export function psout_get_page_size(): u32 {
  return g_parsed_page_size;
}

export function psout_get_page_count(): u32 {
  return g_parsed_page_count;
}

export function psout_get_num_runs(): u32 {
  return g_parsed_num_runs;
}

export function psout_get_call_count(): u32 {
  return g_parsed_calls != null ? g_parsed_calls!.length : 0;
}

export function psout_get_call_id(idx: u32): u32 {
  if (g_parsed_calls == null || idx >= <u32>g_parsed_calls!.length) return 0;
  return g_parsed_calls![idx].id;
}

export function psout_get_call_parent_id(idx: u32): u32 {
  if (g_parsed_calls == null || idx >= <u32>g_parsed_calls!.length) return 0;
  return g_parsed_calls![idx].parentId;
}

export function psout_get_call_type(idx: u32): u32 {
  if (g_parsed_calls == null || idx >= <u32>g_parsed_calls!.length) return 0;
  return g_parsed_calls![idx].callType;
}

export function psout_get_call_data_page(idx: u32): u32 {
  if (g_parsed_calls == null || idx >= <u32>g_parsed_calls!.length) return 0;
  return g_parsed_calls![idx].descPage;
}

export function psout_get_call_sample_count(idx: u32): u32 {
  if (g_parsed_calls == null || idx >= <u32>g_parsed_calls!.length) return 0;
  return g_parsed_calls![idx].sampleCount;
}

export function psout_get_call_domain_id(idx: u32): u32 {
  if (g_parsed_calls == null || idx >= <u32>g_parsed_calls!.length) return 0;
  return g_parsed_calls![idx].domainCallId;
}

export function psout_get_call_varlist_page(idx: u32): u32 {
  if (g_parsed_calls == null || idx >= <u32>g_parsed_calls!.length) return 0;
  return g_parsed_calls![idx].varListPage;
}

export function psout_get_call_var_type(idx: u32): u32 {
  if (g_parsed_calls == null || idx >= <u32>g_parsed_calls!.length) return VAR_TYPE_REAL64;
  return g_parsed_calls![idx].varType;
}

export function psout_get_call_run_index(idx: u32): u32 {
  if (g_parsed_calls == null || idx >= <u32>g_parsed_calls!.length) return 0;
  return g_parsed_calls![idx].runIndex;
}

// Read all samples for a specific trace Call ID across chained descriptor pages and dynamic pageSize / varType
export function psout_read_samples_for_call(
  filePtr: usize,
  fileLen: u32,
  callId: u32,
  outSamplesPtr: usize,
  maxSamples: u32
): u32 {
  if (filePtr == 0 || outSamplesPtr == 0 || g_parsed_calls == null) return 0;

  let descPage: u32 = 0;
  let totalSamples: u32 = 0;
  let varType: u32 = VAR_TYPE_REAL64;

  for (let i = 0; i < g_parsed_calls!.length; i++) {
    if (g_parsed_calls![i].id == callId) {
      descPage = g_parsed_calls![i].descPage;
      totalSamples = g_parsed_calls![i].sampleCount;
      varType = g_parsed_calls![i].varType;
      break;
    }
  }

  const ps = g_parsed_page_size;
  const bps = getBytesPerSample(varType);
  const samplesPerPage = ps / bps;
  const samplesToRead = totalSamples < maxSamples ? totalSamples : maxSamples;
  let readCount: u32 = 0;

  let curDescPage = descPage;
  const visitedDesc = new Set<u32>();

  while (curDescPage > 0 && curDescPage < g_parsed_page_count && readCount < samplesToRead && !visitedDesc.has(curDescPage)) {
    visitedDesc.add(curDescPage);
    if (<usize>((curDescPage + 1) * ps) > <usize>fileLen) break;
    const descOffset: usize = filePtr + <usize>(curDescPage * ps);
    const nextDescPage = load<u32>(descOffset + 0);

    for (let chunk: u32 = 0; readCount < samplesToRead; chunk++) {
      const ptrOffset = descOffset + 44 + <usize>(chunk * 8);
      if (ptrOffset + 4 > descOffset + <usize>ps) break;

      const dataPage = load<u32>(ptrOffset);
      if (dataPage == 0 || dataPage >= g_parsed_page_count) break;
      if (<usize>((dataPage + 1) * ps) > <usize>lenOrFile(fileLen)) break;

      const dataOffset: usize = filePtr + <usize>(dataPage * ps);
      const remaining = samplesToRead - readCount;
      const chunkCount = remaining < samplesPerPage ? remaining : samplesPerPage;

      if (varType == VAR_TYPE_REAL32) {
        for (let s: u32 = 0; s < chunkCount; s++) {
          const val = <f64>load<f32>(dataOffset + <usize>(s * 4));
          store<f64>(outSamplesPtr + <usize>((readCount + s) * 8), val);
        }
      } else if (varType == VAR_TYPE_INT32) {
        for (let s: u32 = 0; s < chunkCount; s++) {
          const val = <f64>load<i32>(dataOffset + <usize>(s * 4));
          store<f64>(outSamplesPtr + <usize>((readCount + s) * 8), val);
        }
      } else {
        memory.copy(outSamplesPtr + <usize>(readCount * 8), dataOffset, <usize>(chunkCount * 8));
      }
      readCount += chunkCount;
    }

    curDescPage = nextDescPage;
  }

  return readCount;
}

@inline
function lenOrFile(fileLen: u32): u32 {
  return fileLen;
}

// =============================================================================
// Serialization (Writing multi-page .psout)
// =============================================================================

class OutputTrace {
  callId: u32 = 0;
  name: string = "";
  unit: string = "";
  group: string = "";
  dataPtr: usize = 0;
  sampleCount: u32 = 0;
  varType: u32 = VAR_TYPE_REAL64;
  firstDescPage: u32 = 0;
  numDescPages: u32 = 1;
  startDataPage: u32 = 0;
  numDataPages: u32 = 0;
}

let g_writer_traces: Array<OutputTrace> | null = null;
let g_writer_time_ptr: usize = 0;
let g_writer_time_count: u32 = 0;
let g_writer_page_size: u32 = 1024;
let g_writer_var_type: u32 = VAR_TYPE_REAL64;

export function psout_writer_init(pageSize: u32): void {
  g_writer_page_size = pageSize > 0 ? pageSize : DEFAULT_PAGE_SIZE;
  g_writer_var_type = VAR_TYPE_REAL64;
  if (g_writer_traces == null) {
    g_writer_traces = new Array<OutputTrace>();
  } else {
    g_writer_traces!.length = 0;
  }
  g_writer_time_ptr = 0;
  g_writer_time_count = 0;
}

export function psout_writer_set_var_type(varType: u32): void {
  g_writer_var_type =
    varType == VAR_TYPE_REAL32 || varType == VAR_TYPE_INT32 ? varType : VAR_TYPE_REAL64;
}

export function psout_writer_set_time(dataPtr: usize, count: u32): void {
  g_writer_time_ptr = dataPtr;
  g_writer_time_count = count;
}

export function psout_writer_add_trace(
  namePtr: usize,
  nameLen: u32,
  unitPtr: usize,
  unitLen: u32,
  groupPtr: usize,
  groupLen: u32,
  dataPtr: usize,
  count: u32
): u32 {
  if (g_writer_traces == null) {
    g_writer_traces = new Array<OutputTrace>();
  }

  let t = new OutputTrace();
  t.callId = <u32>(10 + g_writer_traces!.length);
  t.name = readAsciiString(namePtr, nameLen);
  t.unit = readAsciiString(unitPtr, unitLen);
  t.group = readAsciiString(groupPtr, groupLen);
  t.dataPtr = dataPtr;
  t.sampleCount = count;
  t.varType = g_writer_var_type;
  g_writer_traces!.push(t);
  return t.callId;
}

export function psout_writer_build(createdEpochSec: i64): u32 {
  const pageSize = g_writer_page_size;
  const doublesPerPage = pageSize / 8;
  const ptrsPerDescPage = (pageSize - 44) / 8;
  const callsPerCallPage = (pageSize - 16) / 24;
  const mapEntriesPerPage = (pageSize - 8) / 12;
  const numTraces = g_writer_traces != null ? g_writer_traces!.length : 0;
  const totalCalls: u32 = <u32>(3 + numTraces);

  // Page 0: Header, Page 1: Root Call (RootDir), Page 2+: multi-page CallTable
  const callTableStartPage: u32 = 2;
  const numCallPages: u32 = (totalCalls + callsPerCallPage - 1) / callsPerCallPage;

  // String table pages
  let stringBytes: u32 = 256;
  for (let i = 0; i < numTraces; i++) {
    const tr = g_writer_traces![i];
    stringBytes += 64 + <u32>(tr.name.length * 2 + tr.unit.length + tr.group.length + 32);
  }
  const stringPages: u32 = (stringBytes + pageSize - 1) / pageSize;
  const stringStartPage: u32 = callTableStartPage + numCallPages;

  // VarList page
  const varListPage: u32 = stringStartPage + stringPages;

  // Multi-page TraceMap
  const traceMapStartPage: u32 = varListPage + 1;
  const totalMapEntries: u32 = <u32>(1 + numTraces);
  const numTraceMapPages: u32 = (totalMapEntries + mapEntriesPerPage - 1) / mapEntriesPerPage;

  let curPage: u32 = traceMapStartPage + numTraceMapPages;

  // Time descriptor pages (always REAL64)
  const timeDataPages = (g_writer_time_count + doublesPerPage - 1) / doublesPerPage;
  const timeDescPages = timeDataPages > 0 ? (timeDataPages + ptrsPerDescPage - 1) / ptrsPerDescPage : 1;
  const timeDescStartPage = curPage;
  curPage += timeDescPages;

  // Channel descriptor pages (chained when samples > ptrsPerDescPage * samplesPerPage)
  for (let i = 0; i < numTraces; i++) {
    const tr = g_writer_traces![i];
    const bps = getBytesPerSample(tr.varType);
    const samplesPerPage = pageSize / bps;
    const trDataPages = (tr.sampleCount + samplesPerPage - 1) / samplesPerPage;
    const trDescPages = trDataPages > 0 ? (trDataPages + ptrsPerDescPage - 1) / ptrsPerDescPage : 1;
    tr.numDataPages = trDataPages;
    tr.numDescPages = trDescPages;
    tr.firstDescPage = curPage;
    curPage += trDescPages;
  }

  // Time data pages
  const timeStartPage = curPage;
  curPage += timeDataPages;

  // Channel data pages
  for (let i = 0; i < numTraces; i++) {
    const tr = g_writer_traces![i];
    tr.startDataPage = curPage;
    curPage += tr.numDataPages;
  }

  const totalPages = curPage;
  const totalFileSize = totalPages * pageSize;

  const buf = heap.alloc(<usize>totalFileSize);
  memory.fill(buf, 0, <usize>totalFileSize);
  g_output_buf_ptr = buf;
  g_output_buf_len = totalFileSize;

  // 1. Page 0 Header
  store<u64>(buf + 0, GUID_PART_0);
  store<u64>(buf + 8, GUID_PART_1);
  store<f64>(buf + 16, VERIFY_FLOAT_1);
  store<f64>(buf + 24, VERIFY_FLOAT_2);
  store<f64>(buf + 32, VERIFY_FLOAT_3);
  store<f64>(buf + 40, VERIFY_FLOAT_4);
  store<u32>(buf + 48, 1);
  store<u32>(buf + 52, pageSize >= 4096 ? 3 : pageSize >= 2048 ? 2 : 1);
  store<u64>(buf + 56, <u64>HEADER_SIZE);
  store<u64>(buf + 64, <u64>pageSize);
  store<u64>(buf + 72, <u64>1048576);
  store<u64>(buf + 80, <u64>44);
  store<u64>(buf + 88, <u64>totalPages);
  store<u64>(buf + 96, <u64>1);
  store<u64>(buf + 104, <u64>callTableStartPage);
  store<u64>(buf + 112, <u64>stringStartPage);
  store<u64>(buf + 120, <u64>varListPage);
  store<u64>(buf + 128, <u64>traceMapStartPage);
  store<i64>(buf + 136, createdEpochSec);
  store<i64>(buf + 144, createdEpochSec);
  store<u64>(buf + 152, 0);

  // Run 0 index entry at offset 160
  store<u32>(buf + 160, 1);
  store<u32>(buf + 164, varListPage);
  store<u32>(buf + 168, 0);
  store<u32>(buf + 172, traceMapStartPage);

  // 2. Page 1 Root Call
  const p1 = buf + <usize>(1 * pageSize);
  store<u32>(p1 + 0, CALL_TYPE_ROOT);
  store<u32>(p1 + 4, 1);
  store<u32>(p1 + 8, stringStartPage);
  store<u32>(p1 + 12, totalCalls);

  // 3. Multi-page CallTable
  for (let cp: u32 = 0; cp < numCallPages; cp++) {
    const pOff = buf + <usize>((callTableStartPage + cp) * pageSize);
    const startIdx = cp * callsPerCallPage;
    const rem = totalCalls - startIdx;
    const cnt = rem < callsPerCallPage ? rem : callsPerCallPage;
    const nextCp = cp + 1 < numCallPages ? callTableStartPage + cp + 1 : 0;
    store<u32>(pOff + 0, cnt);
    store<u32>(pOff + 4, nextCp);
    let eOff = pOff + 16;

    for (let k: u32 = 0; k < cnt; k++) {
      const idx = startIdx + k;
      if (idx == 0) {
        store<u32>(eOff + 0, 1);
        store<u32>(eOff + 4, 0);
        store<u32>(eOff + 8, varListPage);
        store<u32>(eOff + 16, CALL_TYPE_ROOT);
      } else if (idx == 1) {
        store<u32>(eOff + 0, 3);
        store<u32>(eOff + 4, 1);
        store<u32>(eOff + 8, varListPage);
        store<u32>(eOff + 16, CALL_TYPE_TRACE);
      } else if (idx == 2) {
        store<u32>(eOff + 0, 2);
        store<u32>(eOff + 4, 1);
        store<u32>(eOff + 8, varListPage);
        store<u32>(eOff + 16, CALL_TYPE_MODULE);
      } else {
        const tr = g_writer_traces![<i32>(idx - 3)];
        store<u32>(eOff + 0, tr.callId);
        store<u32>(eOff + 4, 2);
        store<u32>(eOff + 8, varListPage);
        store<u32>(eOff + 16, CALL_TYPE_TRACE);
      }
      eOff += 24;
    }
  }

  // 4. Populate VarList page
  const pVar = buf + <usize>(varListPage * pageSize);
  store<u32>(pVar + 0, 0);
  store<u32>(pVar + 4, 2);
  let vPos = pVar + 8;
  vPos = writeVariable(vPos, "Format", "MHI_V5");
  vPos = writeVariable(vPos, "Description", "Main Simulation Run");

  // 5. Multi-page TraceMap
  for (let mp: u32 = 0; mp < numTraceMapPages; mp++) {
    const pOff = buf + <usize>((traceMapStartPage + mp) * pageSize);
    const nextMp = mp + 1 < numTraceMapPages ? traceMapStartPage + mp + 1 : 0;
    store<u32>(pOff + 0, nextMp);
    store<u32>(pOff + 4, 0);
    let mOff = pOff + 8;
    const startIdx = mp * mapEntriesPerPage;
    const rem = totalMapEntries - startIdx;
    const cnt = rem < mapEntriesPerPage ? rem : mapEntriesPerPage;

    for (let k: u32 = 0; k < cnt; k++) {
      const idx = startIdx + k;
      if (idx == 0) {
        store<u32>(mOff + 0, 3);
        store<u32>(mOff + 4, timeDescStartPage);
        store<u32>(mOff + 8, 0);
      } else {
        const tr = g_writer_traces![<i32>(idx - 1)];
        store<u32>(mOff + 0, tr.callId);
        store<u32>(mOff + 4, tr.firstDescPage);
        store<u32>(mOff + 8, 0);
      }
      mOff += 12;
    }
  }

  // 6. Chained Time Descriptor Pages
  for (let dp: u32 = 0; dp < timeDescPages; dp++) {
    const pDesc = buf + <usize>((timeDescStartPage + dp) * pageSize);
    const nextDp = dp + 1 < timeDescPages ? timeDescStartPage + dp + 1 : 0;
    store<u32>(pDesc + 0, nextDp);
    store<u32>(pDesc + 8, varListPage);
    store<u32>(pDesc + 24, VAR_TYPE_REAL64);
    store<u32>(pDesc + 28, 0);
    store<u32>(pDesc + 36, dp == 0 ? g_writer_time_count : 0);
    const pStart = dp * ptrsPerDescPage;
    const pRem = timeDataPages - pStart;
    const pCnt = pRem < ptrsPerDescPage ? pRem : ptrsPerDescPage;
    for (let k: u32 = 0; k < pCnt; k++) {
      store<u32>(pDesc + 44 + <usize>(k * 8), timeStartPage + pStart + k);
    }
  }

  // 7. Chained Channel Descriptor Pages
  for (let i = 0; i < numTraces; i++) {
    const tr = g_writer_traces![i];
    for (let dp: u32 = 0; dp < tr.numDescPages; dp++) {
      const pDesc = buf + <usize>((tr.firstDescPage + dp) * pageSize);
      const nextDp = dp + 1 < tr.numDescPages ? tr.firstDescPage + dp + 1 : 0;
      store<u32>(pDesc + 0, nextDp);
      store<u32>(pDesc + 8, varListPage);
      store<u32>(pDesc + 24, tr.varType);
      store<u32>(pDesc + 28, 3);
      store<u32>(pDesc + 36, dp == 0 ? tr.sampleCount : 0);
      const pStart = dp * ptrsPerDescPage;
      const pRem = tr.numDataPages - pStart;
      const pCnt = pRem < ptrsPerDescPage ? pRem : ptrsPerDescPage;
      for (let k: u32 = 0; k < pCnt; k++) {
        store<u32>(pDesc + 44 + <usize>(k * 8), tr.startDataPage + pStart + k);
      }
    }
  }

  // 8. String Table (across stringPages)
  const pString = buf + <usize>(stringStartPage * pageSize);
  let strPos: usize = pString + 4;
  strPos = writeTaggedString(strPos, "1:Name");
  strPos = writeTaggedString(strPos, "Root");
  strPos = writeTaggedString(strPos, "3:Name");
  strPos = writeTaggedString(strPos, "Time");
  strPos = writeTaggedString(strPos, "3:Unit");
  strPos = writeTaggedString(strPos, "s");
  strPos = writeTaggedString(strPos, "3:Group");
  strPos = writeTaggedString(strPos, "Domain");
  strPos = writeTaggedString(strPos, "2:Name");
  strPos = writeTaggedString(strPos, "Voltages");

  for (let i = 0; i < numTraces; i++) {
    const tr = g_writer_traces![i];
    strPos = writeTaggedString(strPos, tr.callId.toString() + ":Name");
    strPos = writeTaggedString(strPos, tr.name);
    strPos = writeTaggedString(strPos, tr.callId.toString() + ":Component");
    strPos = writeTaggedString(strPos, tr.name);
    const grp = tr.group.length > 0 ? tr.group : "Voltages";
    strPos = writeTaggedString(strPos, tr.callId.toString() + ":Group");
    strPos = writeTaggedString(strPos, grp);
    if (tr.unit.length > 0) {
      strPos = writeTaggedString(strPos, tr.callId.toString() + ":Unit");
      strPos = writeTaggedString(strPos, tr.unit);
    }
  }

  // 9. Time Vector Data Pages
  if (g_writer_time_ptr != 0 && g_writer_time_count > 0) {
    let srcOffset = g_writer_time_ptr;
    let remaining = g_writer_time_count;
    for (let p: u32 = 0; p < timeDataPages; p++) {
      const dest = buf + <usize>((timeStartPage + p) * pageSize);
      const count = remaining < doublesPerPage ? remaining : doublesPerPage;
      memory.copy(dest, srcOffset, <usize>(count * 8));
      srcOffset += <usize>(count * 8);
      remaining -= count;
    }
  }

  // 10. Channel Trace Data Pages (REAL64 / REAL32 / INT32)
  for (let i = 0; i < numTraces; i++) {
    const tr = g_writer_traces![i];
    if (tr.dataPtr != 0 && tr.sampleCount > 0) {
      const bps = getBytesPerSample(tr.varType);
      const samplesPerPage = pageSize / bps;
      let remaining = tr.sampleCount;
      let sampleIdx: u32 = 0;
      for (let p: u32 = 0; p < tr.numDataPages; p++) {
        const dest = buf + <usize>((tr.startDataPage + p) * pageSize);
        const count = remaining < samplesPerPage ? remaining : samplesPerPage;
        if (tr.varType == VAR_TYPE_REAL32) {
          for (let s: u32 = 0; s < count; s++) {
            const v = load<f64>(tr.dataPtr + <usize>((sampleIdx + s) * 8));
            store<f32>(dest + <usize>(s * 4), <f32>v);
          }
        } else if (tr.varType == VAR_TYPE_INT32) {
          for (let s: u32 = 0; s < count; s++) {
            const v = load<f64>(tr.dataPtr + <usize>((sampleIdx + s) * 8));
            store<i32>(dest + <usize>(s * 4), <i32>v);
          }
        } else {
          memory.copy(dest, tr.dataPtr + <usize>(sampleIdx * 8), <usize>(count * 8));
        }
        sampleIdx += count;
        remaining -= count;
      }
    }
  }

  return totalFileSize;
}

function readAsciiString(ptr: usize, len: u32): string {
  let res = "";
  for (let i: u32 = 0; i < len; i++) {
    const ch = load<u8>(ptr + <usize>i);
    if (ch >= 32 && ch <= 126) {
      res += String.fromCharCode(ch);
    }
  }
  return res;
}

function writeTaggedString(dest: usize, text: string): usize {
  const len = <u16>text.length;
  store<u8>(dest + 0, 0x01);
  store<u8>(dest + 1, 0x01);
  store<u16>(dest + 2, len);
  for (let i: u16 = 0; i < len; i++) {
    store<u8>(dest + 4 + <usize>i, <u8>text.charCodeAt(i));
  }
  const total: usize = 4 + <usize>len;
  return dest + ((total + 3) & ~3);
}

function writeVariable(dest: usize, key: string, value: string): usize {
  store<u32>(dest, VAR_TYPE_STRING);
  let next = dest + 4;
  next = writeTaggedString(next, key);
  next = writeTaggedString(next, value);
  return next;
}
