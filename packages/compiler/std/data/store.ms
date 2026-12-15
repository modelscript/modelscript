// SPDX-License-Identifier: AGPL-3.0-or-later
// Federated SPARQL / SQL / Named-Graph Store Runtime with Query Pushdown & Bind-Join.
import { stdAlloc, sliceEq } from "../alloc/arena";
import { qgraphNew } from "../graph/query-graph";

@external("env", "host_http_post")
export declare function host_http_post(
  urlPtr: usize,
  urlLen: i32,
  bodyPtr: usize,
  bodyLen: i32,
  outPtr: usize,
  maxLen: i32
): i32;

export const STORE_SPARQL: i32 = 0;
export const STORE_SQL: i32 = 1;
export const STORE_LOCAL: i32 = 2;

export struct NamedGraphSlot {
  namePtr: usize;
  nameLen: i32;
  graphPtr: usize;
  next: usize;
}

export struct RemoteStore {
  kind: i32;
  endpointPtr: usize;
  endpointLen: i32;
  lastQueryPtr: usize;
  lastQueryLen: i32;
  graphsHead: usize;
}

export function sparqlStore(urlPtr: usize, urlLen: i32): usize {
  let sp: usize = stdAlloc(sizeof(RemoteStore));
  let s: RemoteStore = changetype<RemoteStore>(sp);
  s.kind = STORE_SPARQL;
  s.endpointPtr = urlPtr;
  s.endpointLen = urlLen;
  return sp;
}

export function sqlStore(dsnPtr: usize, dsnLen: i32): usize {
  let sp: usize = stdAlloc(sizeof(RemoteStore));
  let s: RemoteStore = changetype<RemoteStore>(sp);
  s.kind = STORE_SQL;
  s.endpointPtr = dsnPtr;
  s.endpointLen = dsnLen;
  return sp;
}

export function localGraphStore(): usize {
  let sp: usize = stdAlloc(sizeof(RemoteStore));
  changetype<RemoteStore>(sp).kind = STORE_LOCAL;
  return sp;
}

export function storeGraph(sp: usize, namePtr: usize, nameLen: i32): usize {
  if (sp == 0) return 0;
  let s: RemoteStore = changetype<RemoteStore>(sp);
  let cur: usize = s.graphsHead;
  while (cur != 0) {
    let slot: NamedGraphSlot = changetype<NamedGraphSlot>(cur);
    if (sliceEq(slot.namePtr, slot.nameLen, namePtr, nameLen)) return slot.graphPtr;
    cur = slot.next;
  }
  let gp: usize = qgraphNew(64, 128);
  let np: usize = stdAlloc(sizeof(NamedGraphSlot));
  let ns: NamedGraphSlot = changetype<NamedGraphSlot>(np);
  ns.namePtr = namePtr;
  ns.nameLen = nameLen;
  ns.graphPtr = gp;
  ns.next = s.graphsHead;
  s.graphsHead = np;
  return gp;
}

function appendBufStr(dst: ptr<u8>, pos: i32, srcPtr: usize, srcLen: i32): i32 {
  for (let i: i32 = 0; i < srcLen; i++) {
    dst[pos + i] = load<u8>(srcPtr + (i as usize));
  }
  return pos + srcLen;
}

function appendBufInt(dst: ptr<u8>, pos: i32, v: i32): i32 {
  if (v < 0) {
    dst[pos] = 45;
    pos += 1;
    v = -v;
  }
  if (v == 0) {
    dst[pos] = 48;
    return pos + 1;
  }
  let tmp: ptr<u8> = stdAlloc(16) as ptr<u8>;
  let k: i32 = 0;
  while (v > 0) {
    let d10: i32 = v / 10;
    tmp[k] = (48 + (v - d10 * 10)) as u8;
    v = d10;
    k += 1;
  }
  while (k > 0) {
    k -= 1;
    dst[pos] = tmp[k];
    pos += 1;
  }
  return pos;
}

// Serialize pushed-down SELECT ... WHERE { ... } LIMIT N for SPARQL or SQL RemoteStore
export function storePushdownSelect(
  sp: usize,
  projPtr: usize,
  projLen: i32,
  wherePtr: usize,
  whereLen: i32,
  limitVal: i32,
  outBuf: ptr<u8>
): i32 {
  let s: RemoteStore = changetype<RemoteStore>(sp);
  let pos: i32 = 0;
  pos = appendBufStr(outBuf, pos, "SELECT " as usize, 7);
  pos = appendBufStr(outBuf, pos, projPtr, projLen);
  if (s.kind == STORE_SPARQL) {
    pos = appendBufStr(outBuf, pos, " WHERE { " as usize, 9);
    pos = appendBufStr(outBuf, pos, wherePtr, whereLen);
    pos = appendBufStr(outBuf, pos, " }" as usize, 2);
  } else {
    pos = appendBufStr(outBuf, pos, " FROM nodes WHERE " as usize, 18);
    pos = appendBufStr(outBuf, pos, wherePtr, whereLen);
  }
  if (limitVal > 0) {
    pos = appendBufStr(outBuf, pos, " LIMIT " as usize, 7);
    pos = appendBufInt(outBuf, pos, limitVal);
  }
  outBuf[pos] = 0;
  s.lastQueryPtr = outBuf as usize;
  s.lastQueryLen = pos;
  return pos;
}

// Serialize batched VALUES (?var) { v0 v1 ... } for federated bind-join pushdown
export function storePushdownValues(
  varPtr: usize,
  varLen: i32,
  vals: ptr<i32>,
  count: i32,
  outBuf: ptr<u8>
): i32 {
  let pos: i32 = 0;
  pos = appendBufStr(outBuf, pos, "VALUES (?" as usize, 9);
  pos = appendBufStr(outBuf, pos, varPtr, varLen);
  pos = appendBufStr(outBuf, pos, ") { " as usize, 4);
  for (let i: i32 = 0; i < count; i++) {
    pos = appendBufInt(outBuf, pos, vals[i]);
    outBuf[pos] = 32;
    pos += 1;
  }
  pos = appendBufStr(outBuf, pos, "}" as usize, 1);
  outBuf[pos] = 0;
  return pos;
}

export function storeExecHttp(sp: usize, outBuf: ptr<u8>, maxLen: i32): i32 {
  if (sp == 0) return -1;
  let s: RemoteStore = changetype<RemoteStore>(sp);
  if (s.endpointLen <= 0 || s.lastQueryLen <= 0) return -1;
  return host_http_post(s.endpointPtr, s.endpointLen, s.lastQueryPtr, s.lastQueryLen, outBuf as usize, maxLen);
}
