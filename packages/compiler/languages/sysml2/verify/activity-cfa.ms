// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Activity Control-Flow Graph (SoA) & Dataflow Analyzer:
//   - Flat SoA ActivityCfg (action, decide, merge, fork, join, accept, send, assign, done)
//   - Composes std/formal/dataflow.ms (dfNewCfg, dfComputeRpo, dfSolve DF_MEET_INTERSECT)
//   - Detects: unreachable nodes, unmatched fork / deadlock cycles, uninitialized out params,
//     and concurrent write-write races across parallel fork branches.

import { stdAlloc, stdSliceEq } from "../../../std/alloc/arena";
import { StdBuf as Buf, stdBufByte, stdBufI32, stdBufSlice } from "../../../std/text/buf";
import {
  DF_DIR_FWD,
  DF_MEET_INTERSECT,
  DfBlock,
  DfCfg,
  dfAddBlock,
  dfAddEdge,
  dfComputeRpo,
  dfNewCfg,
  dfRpoAt,
  dfSetBoundary,
  dfSetGenKill,
  dfSolve,
} from "../../../std/formal/dataflow";
import { CST_ANON_LIST, CstArena, CstNode, cstChildByField, cstNodePtr } from "../../../dsl/linear-cst";
import {
  CST_R_ACCEPT_STMT,
  CST_R_ACTION_NODE_STMT,
  CST_R_ASSIGN_PART,
  CST_R_ASSIGN_STMT,
  CST_R_BARE_FEATURE,
  CST_R_BLOCK_BODY,
  CST_R_CTRL_STMT,
  CST_R_FIRST_STMT,
  CST_R_NAMESPACE_MEMBER,
  CST_R_SEND_PART,
  CST_R_SEND_STMT,
  CST_R_STMT_END,
  CST_R_SUCCESSION_STMT,
  CST_R_TERMINATE_STMT,
  CST_R_USAGE_DECL,
  CST_R_VIS_DECL,
  CST_R_VALUE_INIT,
  cstField_body,
  cstField_kind_kw,
  cstField_lhs,
  cstField_name,
  cstField_source,
  cstField_target,
  cstField_value,
  sysmlGlrIsNamedRule,
} from "../glr-tables";
import {
  REL_TRANSITIONS,
  SYF_OUT,
  SYM_DEF,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlIntern,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymArena,
  sysmlSymPtr,
} from "../indexer";

export enum CfgNodeKind {
  Entry = 0,
  Action = 1,
  Decide = 2,
  Merge = 3,
  Fork = 4,
  Join = 5,
  Accept = 6,
  Send = 7,
  Assign = 8,
  Done = 9,
}

export enum CfaDiagKind {
  Unreachable = 0,
  UnmatchedFork = 1,
  DeadlockCycle = 2,
  UninitOut = 3,
  WriteRace = 4,
}

export struct ActivityCfg {
  tp: usize;
  actSymId: i32;
  nodeCount: i32;
  nodeCap: i32;
  nodeKind: ptr<i32>;
  nodeSymId: ptr<i32>;
  nodeNameId: ptr<i32>;
  nodeStart: ptr<i32>;
  nodeEnd: ptr<i32>;
  nodeWriteLo: ptr<i32>;
  nodeWriteHi: ptr<i32>;
  nodeReadLo: ptr<i32>;
  nodeReadHi: ptr<i32>;

  edgeCount: i32;
  edgeCap: i32;
  edgeFrom: ptr<i32>;
  edgeTo: ptr<i32>;

  varCount: i32;
  varCap: i32;
  varNameIds: ptr<i32>;
  varIsOut: ptr<u8>;
  varHasInit: ptr<u8>;

  dfCfg: usize;
}

@inline
function emitQuote(out: ptr<Buf>): void {
  stdBufByte(out as usize, 34);
}

@unsafe
function emitStrLit(out: ptr<Buf>, s: ptr<u8>): void {
  if ((out as usize) == 0 || (s as usize) == 0) return;
  let i: i32 = 0;
  while (true) {
    let ch: i32 = load<u8>((s as usize) + (i as usize)) as i32;
    if (ch == 0) break;
    stdBufByte(out as usize, ch);
    i += 1;
  }
}

@unsafe
function emitJsonKey(out: ptr<Buf>, key: ptr<u8>): void {
  emitQuote(out);
  emitStrLit(out, key);
  emitQuote(out);
  stdBufByte(out as usize, 58);
}

@unsafe
function emitJsonStrSlice(out: ptr<Buf>, p: usize, len: i32): void {
  emitQuote(out);
  if (p != 0 && len > 0) {
    for (let i: i32 = 0; i < len; i += 1) {
      let c: i32 = load<u8>(p + (i as usize)) as i32;
      if (c == 34 || c == 92) {
        stdBufByte(out as usize, 92);
        stdBufByte(out as usize, c);
      } else if (c == 10) {
        stdBufByte(out as usize, 92);
        stdBufByte(out as usize, 110);
      } else if (c >= 32) {
        stdBufByte(out as usize, c);
      }
    }
  }
  emitQuote(out);
}

@unsafe
function emitJsonStrLit(out: ptr<Buf>, s: ptr<u8>): void {
  emitQuote(out);
  emitStrLit(out, s);
  emitQuote(out);
}

function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

function trimStart(srcPtr: usize, s: i32, e: i32): i32 {
  let i: i32 = s;
  while (i < e) {
    let c: i32 = load<u8>(srcPtr + (i as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) i += 1;
    else break;
  }
  return i;
}

function trimEnd(srcPtr: usize, s: i32, e: i32): i32 {
  let i: i32 = e;
  while (i > s) {
    let c: i32 = load<u8>(srcPtr + ((i - 1) as usize)) as i32;
    if (c == 32 || c == 9 || c == 10 || c == 13) i -= 1;
    else break;
  }
  return i;
}

@unsafe
function internSpan(tp: usize, arenaPtr: usize, start: i32, end: i32): i32 {
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let s: i32 = trimStart(a.srcPtr, start, end);
  let e: i32 = trimEnd(a.srcPtr, s, end);
  if (e <= s) return -1;
  return sysmlIntern(tp, a.srcPtr + (s as usize), e - s);
}

@unsafe
function spanStartsWithWord(srcPtr: usize, start: i32, end: i32, lit: ptr<u8>, len: i32): bool {
  let s: i32 = trimStart(srcPtr, start, end);
  if (s + len > end) return false;
  if (!stdSliceEq(srcPtr + (s as usize), len, lit as usize, len)) return false;
  if (s + len == end) return true;
  let nxt: i32 = load<u8>(srcPtr + ((s + len) as usize)) as i32;
  return !((nxt >= 97 && nxt <= 122) || (nxt >= 65 && nxt <= 90) || (nxt >= 48 && nxt <= 57) || nxt == 95);
}

@unsafe
function findCstKindRec(arenaPtr: usize, nodeId: i32, targetKind: i32, depth: i32): i32 {
  if (nodeId < 0 || depth > 12) return -1;
  let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  if (cn.kind == targetKind) return nodeId;
  let ch: i32 = cn.firstChild;
  while (ch >= 0) {
    let sub: i32 = findCstKindRec(arenaPtr, ch, targetKind, depth + 1);
    if (sub >= 0) return sub;
    ch = changetype<CstNode>(cstNodePtr(arenaPtr, ch)).nextSibling;
  }
  return -1;
}

@unsafe
function findFieldRec(arenaPtr: usize, nodeId: i32, fieldId: i32, depth: i32): i32 {
  if (nodeId < 0 || depth > 10) return -1;
  let d: i32 = cstChildByField(arenaPtr, nodeId, fieldId);
  if (d >= 0) return d;
  let ch: i32 = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId)).firstChild;
  while (ch >= 0) {
    let cn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, ch));
    if (cn.kind != CST_R_BLOCK_BODY) {
      let sub: i32 = findFieldRec(arenaPtr, ch, fieldId, depth + 1);
      if (sub >= 0) return sub;
    }
    ch = cn.nextSibling;
  }
  return -1;
}

@unsafe
function cfgNew(tp: usize, actSymId: i32): ActivityCfg {
  let nCap: i32 = 128;
  let eCap: i32 = 256;
  let vCap: i32 = 64;
  let p: usize = stdAlloc(sizeof(ActivityCfg));
  let cfg: ActivityCfg = changetype<ActivityCfg>(p);
  cfg.tp = tp;
  cfg.actSymId = actSymId;
  cfg.nodeCount = 0;
  cfg.nodeCap = nCap;
  cfg.nodeKind = stdAlloc(nCap * 4) as ptr<i32>;
  cfg.nodeSymId = stdAlloc(nCap * 4) as ptr<i32>;
  cfg.nodeNameId = stdAlloc(nCap * 4) as ptr<i32>;
  cfg.nodeStart = stdAlloc(nCap * 4) as ptr<i32>;
  cfg.nodeEnd = stdAlloc(nCap * 4) as ptr<i32>;
  cfg.nodeWriteLo = stdAlloc(nCap * 4) as ptr<i32>;
  cfg.nodeWriteHi = stdAlloc(nCap * 4) as ptr<i32>;
  cfg.nodeReadLo = stdAlloc(nCap * 4) as ptr<i32>;
  cfg.nodeReadHi = stdAlloc(nCap * 4) as ptr<i32>;

  cfg.edgeCount = 0;
  cfg.edgeCap = eCap;
  cfg.edgeFrom = stdAlloc(eCap * 4) as ptr<i32>;
  cfg.edgeTo = stdAlloc(eCap * 4) as ptr<i32>;

  cfg.varCount = 0;
  cfg.varCap = vCap;
  cfg.varNameIds = stdAlloc(vCap * 4) as ptr<i32>;
  cfg.varIsOut = stdAlloc(vCap) as ptr<u8>;
  cfg.varHasInit = stdAlloc(vCap) as ptr<u8>;

  cfg.dfCfg = dfNewCfg(nCap, eCap);
  return cfg;
}

@unsafe
function cfgAddNode(cfg: ActivityCfg, kind: CfgNodeKind, symId: i32, nameId: i32, start: i32, end: i32): i32 {
  if (cfg.nodeCount >= cfg.nodeCap) return -1;
  let id: i32 = cfg.nodeCount;
  cfg.nodeCount += 1;
  cfg.nodeKind[id] = kind as i32;
  cfg.nodeSymId[id] = symId;
  cfg.nodeNameId[id] = nameId;
  cfg.nodeStart[id] = start;
  cfg.nodeEnd[id] = end;
  cfg.nodeWriteLo[id] = 0;
  cfg.nodeWriteHi[id] = 0;
  cfg.nodeReadLo[id] = 0;
  cfg.nodeReadHi[id] = 0;
  dfAddBlock(cfg.dfCfg);
  return id;
}

@unsafe
function cfgAddEdge(cfg: ActivityCfg, fromId: i32, toId: i32): void {
  if (fromId < 0 || toId < 0 || fromId >= cfg.nodeCount || toId >= cfg.nodeCount) return;
  for (let i: i32 = 0; i < cfg.edgeCount; i += 1) {
    if (cfg.edgeFrom[i] == fromId && cfg.edgeTo[i] == toId) return;
  }
  if (cfg.edgeCount >= cfg.edgeCap) return;
  let idx: i32 = cfg.edgeCount;
  cfg.edgeCount += 1;
  cfg.edgeFrom[idx] = fromId;
  cfg.edgeTo[idx] = toId;
  dfAddEdge(cfg.dfCfg, fromId, toId);
}

@unsafe
function cfgGetOrAddVar(cfg: ActivityCfg, nameId: i32, isOut: bool, hasInit: bool): i32 {
  if (nameId < 0) return -1;
  for (let i: i32 = 0; i < cfg.varCount; i += 1) {
    if (cfg.varNameIds[i] == nameId) {
      if (isOut) cfg.varIsOut[i] = 1;
      if (hasInit) cfg.varHasInit[i] = 1;
      return i;
    }
  }
  if (cfg.varCount >= cfg.varCap) return -1;
  let vi: i32 = cfg.varCount;
  cfg.varCount += 1;
  cfg.varNameIds[vi] = nameId;
  cfg.varIsOut[vi] = isOut ? 1 : 0;
  cfg.varHasInit[vi] = hasInit ? 1 : 0;
  return vi;
}

@unsafe
function cfgMarkWrite(cfg: ActivityCfg, nodeId: i32, varNameId: i32): void {
  if (nodeId < 0 || nodeId >= cfg.nodeCount || varNameId < 0) return;
  let vi: i32 = cfgGetOrAddVar(cfg, varNameId, false, false);
  if (vi < 0) return;
  if (vi < 32) {
    cfg.nodeWriteLo[nodeId] = cfg.nodeWriteLo[nodeId] | (1 << vi);
  } else if (vi < 64) {
    cfg.nodeWriteHi[nodeId] = cfg.nodeWriteHi[nodeId] | (1 << (vi - 32));
  }
}

@unsafe
function cfgFindNodeByName(cfg: ActivityCfg, nameId: i32): i32 {
  if (nameId < 0) return -1;
  // Strip any leading `pkg::` or `act::` prefix if present
  let np: usize = sysmlStrPtr(cfg.tp, nameId);
  let nl: i32 = sysmlStrLen(cfg.tp, nameId);
  let leafId: i32 = nameId;
  for (let i: i32 = 0; i + 1 < nl; i += 1) {
    if ((load<u8>(np + (i as usize)) as i32) == 58 && (load<u8>(np + ((i + 1) as usize)) as i32) == 58) {
      leafId = sysmlIntern(cfg.tp, np + ((i + 2) as usize), nl - (i + 2));
    }
  }
  for (let i: i32 = 1; i < cfg.nodeCount; i += 1) {
    if (cfg.nodeNameId[i] == nameId || cfg.nodeNameId[i] == leafId) return i;
  }
  return -1;
}

@unsafe
function cfgEmitNodeName(out: ptr<Buf>, cfg: ActivityCfg, nodeId: i32): void {
  if (nodeId < 0 || nodeId >= cfg.nodeCount) {
    emitJsonStrLit(out, "<unknown>" as ptr<u8>);
    return;
  }
  let nid: i32 = cfg.nodeNameId[nodeId];
  if (nid >= 0) {
    emitJsonStrSlice(out, sysmlStrPtr(cfg.tp, nid), sysmlStrLen(cfg.tp, nid));
    return;
  }
  emitQuote(out);
  let k: CfgNodeKind = cfg.nodeKind[nodeId] as CfgNodeKind;
  match (k) {
    Entry => { emitStrLit(out, "entry" as ptr<u8>); },
    Decide => { emitStrLit(out, "decide#" as ptr<u8>); stdBufI32(out as usize, nodeId); },
    Merge => { emitStrLit(out, "merge#" as ptr<u8>); stdBufI32(out as usize, nodeId); },
    Fork => { emitStrLit(out, "fork#" as ptr<u8>); stdBufI32(out as usize, nodeId); },
    Join => { emitStrLit(out, "join#" as ptr<u8>); stdBufI32(out as usize, nodeId); },
    Accept => { emitStrLit(out, "accept#" as ptr<u8>); stdBufI32(out as usize, nodeId); },
    Send => { emitStrLit(out, "send#" as ptr<u8>); stdBufI32(out as usize, nodeId); },
    Assign => { emitStrLit(out, "assign#" as ptr<u8>); stdBufI32(out as usize, nodeId); },
    Done => { emitStrLit(out, "done" as ptr<u8>); },
    _ => { emitStrLit(out, "action#" as ptr<u8>); stdBufI32(out as usize, nodeId); }
  }
  emitQuote(out);
}

@unsafe
function extractAssignWrites(cfg: ActivityCfg, arenaPtr: usize, nodeId: i32, cfgNodeId: i32): void {
  if (nodeId < 0) return;
  let lhsNode: i32 = findFieldRec(arenaPtr, nodeId, 11, 0); // CST_F_LHS
  if (lhsNode >= 0) {
    let ln: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, lhsNode));
    let vNameId: i32 = internSpan(cfg.tp, arenaPtr, ln.start, ln.end);
    cfgMarkWrite(cfg, cfgNodeId, vNameId);
  }
}

@unsafe
function isOutUsageFlags(arenaPtr: usize, nodeId: i32): bool {
  let a: CstArena = changetype<CstArena>(arenaPtr);
  let n: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, nodeId));
  return spanStartsWithWord(a.srcPtr, n.start, n.end, "out" as ptr<u8>, 3) ||
    spanStartsWithWord(a.srcPtr, n.start, n.end, "inout" as ptr<u8>, 5);
}

@unsafe
function buildActivityCfg(tp: usize, actSymId: i32): ActivityCfg {
  let cfg: ActivityCfg = cfgNew(tp, actSymId);
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let actSym: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, actSymId));
  let arenaPtr: usize = sysmlSymArena(tp, actSymId);
  let a: CstArena = changetype<CstArena>(arenaPtr);

  // Node 0 is always synthetic Entry
  cfgAddNode(cfg, CfgNodeKind.Entry, actSymId, sysmlIntern(tp, "entry" as usize, 5), actSym.startByte, actSym.startByte);

  // Register declared child variables / `out` parameters from symbol table
  for (let j: i32 = 0; j < tbl.symCount; j += 1) {
    let ch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
    if (ch.parentId != actSymId || ch.nameId < 0) continue;
    let isActionCtrl: bool = (
      kwIs(tp, ch.elemKwId, "action" as ptr<u8>, 6) ||
      kwIs(tp, ch.elemKwId, "step" as ptr<u8>, 4) ||
      kwIs(tp, ch.elemKwId, "decide" as ptr<u8>, 6) ||
      kwIs(tp, ch.elemKwId, "merge" as ptr<u8>, 5) ||
      kwIs(tp, ch.elemKwId, "fork" as ptr<u8>, 4) ||
      kwIs(tp, ch.elemKwId, "join" as ptr<u8>, 4) ||
      kwIs(tp, ch.elemKwId, "done" as ptr<u8>, 4) ||
      kwIs(tp, ch.elemKwId, "first" as ptr<u8>, 5) ||
      kwIs(tp, ch.elemKwId, "succession" as ptr<u8>, 10)
    );
    if (!isActionCtrl) {
      let isOut: bool = (ch.flags & SYF_OUT) != 0;
      let hasInit: bool = ch.valCstId >= 0;
      cfgGetOrAddVar(cfg, ch.nameId, isOut, hasInit);
    }
  }

  let bodyCst: i32 = findCstKindRec(arenaPtr, actSym.cstNodeId, CST_R_BLOCK_BODY, 0);
  if (bodyCst < 0) return cfg;

  // Deferred edge pairs (resolved by name once all nodes are created)
  let pendFromNode: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let pendToNameId: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let pendFromNameId: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let pendToNode: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let pendCount: i32 = 0;

  let prevSeqNode: i32 = 0; // tracks sequential predecessor
  let branchHubNode: i32 = -1; // tracks Fork or Decide for consecutive `then <target>`

  // Pass 1: Walk CST statements inside bodyCst
  let bNode: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, bodyCst));
  let memId: i32 = bNode.firstChild;
  while (memId >= 0) {
    let mn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, memId));
    if (mn.kind != CST_R_NAMESPACE_MEMBER && mn.kind != CST_ANON_LIST) {
      memId = mn.nextSibling;
      continue;
    }

    let startsWithThen: bool = spanStartsWithWord(a.srcPtr, mn.start, mn.end, "then" as ptr<u8>, 4);

    // Check `then done;`
    if (startsWithThen && mn.end - mn.start <= 16) {
      let s0: i32 = trimStart(a.srcPtr, mn.start, mn.end);
      if (s0 + 4 <= mn.end && stdSliceEq(a.srcPtr + (s0 as usize), 4, "then" as usize, 4)) {
        let s1: i32 = trimStart(a.srcPtr, s0 + 4, mn.end);
        if (spanStartsWithWord(a.srcPtr, s1, mn.end, "done" as ptr<u8>, 4)) {
          let dnId: i32 = cfgAddNode(cfg, CfgNodeKind.Done, -1, sysmlIntern(tp, "done" as usize, 4), mn.start, mn.end);
          let srcN: i32 = branchHubNode >= 0 ? branchHubNode : prevSeqNode;
          if (srcN >= 0) cfgAddEdge(cfg, srcN, dnId);
          prevSeqNode = dnId;
          memId = mn.nextSibling;
          continue;
        }
      }
    }

    // Locate inner statement inside CST_R_NAMESPACE_MEMBER -> CST_R_VIS_DECL / CST_R_CTRL_STMT
    let stmtId: i32 = -1;
    let visId: i32 = findCstKindRec(arenaPtr, memId, CST_R_VIS_DECL, 2);
    if (visId >= 0) {
      stmtId = changetype<CstNode>(cstNodePtr(arenaPtr, visId)).firstChild;
    } else {
      let ctrlId: i32 = findCstKindRec(arenaPtr, memId, CST_R_CTRL_STMT, 2);
      if (ctrlId >= 0) stmtId = ctrlId;
      else stmtId = mn.firstChild;
    }

    if (stmtId >= 0) {
      let sn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, stmtId));
      let sk: i32 = sn.kind;

      if (sk == CST_R_USAGE_DECL) {
        let kwC: i32 = findFieldRec(arenaPtr, stmtId, cstField_kind_kwId(), 0);
        let nameC: i32 = findFieldRec(arenaPtr, stmtId, cstField_nameId(), 0);
        let kwNameId: i32 = kwC >= 0 ? internSpan(tp, arenaPtr, changetype<CstNode>(cstNodePtr(arenaPtr, kwC)).start, changetype<CstNode>(cstNodePtr(arenaPtr, kwC)).end) : -1;
        let nameId: i32 = nameC >= 0 ? internSpan(tp, arenaPtr, changetype<CstNode>(cstNodePtr(arenaPtr, nameC)).start, changetype<CstNode>(cstNodePtr(arenaPtr, nameC)).end) : -1;

        let nodeKind: i32 = -1;
        if (kwIs(tp, kwNameId, "action" as ptr<u8>, 6) || kwIs(tp, kwNameId, "step" as ptr<u8>, 4)) nodeKind = CfgNodeKind.Action as i32;
        else if (kwIs(tp, kwNameId, "decide" as ptr<u8>, 6)) nodeKind = CfgNodeKind.Decide as i32;
        else if (kwIs(tp, kwNameId, "merge" as ptr<u8>, 5)) nodeKind = CfgNodeKind.Merge as i32;
        else if (kwIs(tp, kwNameId, "fork" as ptr<u8>, 4)) nodeKind = CfgNodeKind.Fork as i32;
        else if (kwIs(tp, kwNameId, "join" as ptr<u8>, 4)) nodeKind = CfgNodeKind.Join as i32;
        else if (kwIs(tp, kwNameId, "done" as ptr<u8>, 4)) nodeKind = CfgNodeKind.Done as i32;

        if (nodeKind >= 0) {
          let symId: i32 = -1;
          for (let j: i32 = 0; j < tbl.symCount; j += 1) {
            let cs: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
            if (cs.parentId == actSymId && cs.cstNodeId == stmtId) {
              symId = j;
              break;
            }
          }
          let nid: i32 = cfgAddNode(cfg, nodeKind as CfgNodeKind, symId, nameId, sn.start, sn.end);
          // Check if inline action body writes any variables via assign or value_init
          let assignSub: i32 = findCstKindRec(arenaPtr, stmtId, CST_R_ASSIGN_PART, 4);
          if (assignSub >= 0) extractAssignWrites(cfg, arenaPtr, assignSub, nid);
          let ctrlSub: i32 = findCstKindRec(arenaPtr, stmtId, CST_R_CTRL_STMT, 4);
          if (ctrlSub >= 0) extractAssignWrites(cfg, arenaPtr, ctrlSub, nid);
          // Also check if action usage has `out x := ...` inside its nested body
          if (symId >= 0) {
            for (let j: i32 = 0; j < tbl.symCount; j += 1) {
              let gch: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, j));
              if (gch.parentId == symId && gch.valCstId >= 0 && gch.nameId >= 0) {
                cfgMarkWrite(cfg, nid, gch.nameId);
              }
            }
          }

          if (startsWithThen) {
            let fromN: i32 = branchHubNode >= 0 ? branchHubNode : prevSeqNode;
            if (fromN >= 0) cfgAddEdge(cfg, fromN, nid);
          } else if (prevSeqNode == 0 && cfg.edgeCount == 0 && nodeKind != (CfgNodeKind.Merge as i32) && nodeKind != (CfgNodeKind.Join as i32)) {
            // Connect Entry to first non-merge/join node if no explicit `first` yet
          }

          if (nodeKind == (CfgNodeKind.Fork as i32) || nodeKind == (CfgNodeKind.Decide as i32)) {
            branchHubNode = nid;
          } else if (nodeKind == (CfgNodeKind.Join as i32) || nodeKind == (CfgNodeKind.Merge as i32)) {
            branchHubNode = -1;
          } else if (branchHubNode >= 0 && !startsWithThen) {
            branchHubNode = -1;
          }
          prevSeqNode = nid;
        } else {
          // Attribute / item / parameter usage
          if (nameId >= 0) {
            let hasVal: bool = findFieldRec(arenaPtr, stmtId, cstField_valueId(), 0) >= 0;
            cfgGetOrAddVar(cfg, nameId, isOutUsageFlags(arenaPtr, stmtId), hasVal);
            let assignSub: i32 = findCstKindRec(arenaPtr, stmtId, CST_R_ASSIGN_STMT, 2);
            if (assignSub >= 0) {
              let anId: i32 = cfgAddNode(cfg, CfgNodeKind.Assign, -1, nameId, sn.start, sn.end);
              cfgMarkWrite(cfg, anId, nameId);
              if (startsWithThen && prevSeqNode >= 0) cfgAddEdge(cfg, prevSeqNode, anId);
              prevSeqNode = anId;
            }
          }
        }
      } else if (sk == CST_R_BARE_FEATURE) {
        let nameC: i32 = findFieldRec(arenaPtr, stmtId, cstField_nameId(), 0);
        let refNameId: i32 = nameC >= 0 ? internSpan(tp, arenaPtr, changetype<CstNode>(cstNodePtr(arenaPtr, nameC)).start, changetype<CstNode>(cstNodePtr(arenaPtr, nameC)).end) : -1;
        let valC: i32 = findFieldRec(arenaPtr, stmtId, cstField_valueId(), 0);
        if (startsWithThen && refNameId >= 0 && valC < 0) {
          // `then existingNode;`
          let srcN: i32 = branchHubNode >= 0 ? branchHubNode : prevSeqNode;
          if (srcN >= 0 && pendCount < 256) {
            pendFromNode[pendCount] = srcN;
            pendFromNameId[pendCount] = -1;
            pendToNode[pendCount] = -1;
            pendToNameId[pendCount] = refNameId;
            pendCount += 1;
          }
        } else if (refNameId >= 0) {
          cfgGetOrAddVar(cfg, refNameId, isOutUsageFlags(arenaPtr, stmtId), valC >= 0);
        }
      } else if (sk == CST_R_ACTION_NODE_STMT || sk == CST_R_ACCEPT_STMT || sk == CST_R_SEND_STMT || sk == CST_R_TERMINATE_STMT) {
        let nameC: i32 = findFieldRec(arenaPtr, stmtId, cstField_nameId(), 0);
        let nameId: i32 = nameC >= 0 ? internSpan(tp, arenaPtr, changetype<CstNode>(cstNodePtr(arenaPtr, nameC)).start, changetype<CstNode>(cstNodePtr(arenaPtr, nameC)).end) : -1;
        let nk: CfgNodeKind = CfgNodeKind.Accept;
        if (sk == CST_R_SEND_STMT) nk = CfgNodeKind.Send;
        else if (sk == CST_R_TERMINATE_STMT) nk = CfgNodeKind.Done;
        else if (sk == CST_R_ACTION_NODE_STMT) {
          if (findCstKindRec(arenaPtr, stmtId, CST_R_SEND_PART, 2) >= 0 || spanStartsWithWord(a.srcPtr, sn.start, sn.end, "action" as ptr<u8>, 6) && findCstKindRec(arenaPtr, stmtId, CST_R_BLOCK_BODY, 2) >= 0) {
            nk = CfgNodeKind.Send;
          }
        }
        let nid: i32 = cfgAddNode(cfg, nk, -1, nameId, sn.start, sn.end);
        let assignSub: i32 = findCstKindRec(arenaPtr, stmtId, CST_R_ASSIGN_PART, 4);
        if (assignSub >= 0) extractAssignWrites(cfg, arenaPtr, assignSub, nid);
        if (startsWithThen) {
          let srcN: i32 = branchHubNode >= 0 ? branchHubNode : prevSeqNode;
          if (srcN >= 0) cfgAddEdge(cfg, srcN, nid);
        }
        let tgtC: i32 = findFieldRec(arenaPtr, stmtId, cstField_targetId(), 0);
        if (tgtC >= 0 && pendCount < 256) {
          let tn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, tgtC));
          pendFromNode[pendCount] = nid;
          pendFromNameId[pendCount] = -1;
          pendToNode[pendCount] = -1;
          pendToNameId[pendCount] = internSpan(tp, arenaPtr, tn.start, tn.end);
          pendCount += 1;
        }
        prevSeqNode = nid;
      } else if (sk == CST_R_ASSIGN_STMT) {
        let nid: i32 = cfgAddNode(cfg, CfgNodeKind.Assign, -1, -1, sn.start, sn.end);
        extractAssignWrites(cfg, arenaPtr, stmtId, nid);
        if (startsWithThen) {
          let srcN: i32 = branchHubNode >= 0 ? branchHubNode : prevSeqNode;
          if (srcN >= 0) cfgAddEdge(cfg, srcN, nid);
        }
        prevSeqNode = nid;
      } else if (sk == CST_R_FIRST_STMT || sk == CST_R_SUCCESSION_STMT) {
        let srcC: i32 = findFieldRec(arenaPtr, stmtId, cstField_nameId(), 0);
        if (srcC < 0) srcC = findFieldRec(arenaPtr, stmtId, cstField_sourceId(), 0);
        let tgtC: i32 = findFieldRec(arenaPtr, stmtId, cstField_targetId(), 0);
        if (srcC >= 0 && tgtC >= 0 && pendCount < 256) {
          let sNode: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, srcC));
          let tNode: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, tgtC));
          pendFromNode[pendCount] = -1;
          pendFromNameId[pendCount] = internSpan(tp, arenaPtr, sNode.start, sNode.end);
          pendToNode[pendCount] = -1;
          pendToNameId[pendCount] = internSpan(tp, arenaPtr, tNode.start, tNode.end);
          pendCount += 1;
        } else if (srcC >= 0 && tgtC < 0) {
          // `first start;` sets sequential origin to `start`
          let sNode: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, srcC));
          let sId: i32 = internSpan(tp, arenaPtr, sNode.start, sNode.end);
          if (pendCount < 256) {
            pendFromNode[pendCount] = 0;
            pendFromNameId[pendCount] = -1;
            pendToNode[pendCount] = -1;
            pendToNameId[pendCount] = sId;
            pendCount += 1;
          }
          branchHubNode = -1;
        }
      } else if (sk == CST_R_CTRL_STMT) {
        let lhsC: i32 = findFieldRec(arenaPtr, stmtId, cstField_lhsId(), 0);
        let tgtC: i32 = findFieldRec(arenaPtr, stmtId, cstField_targetId(), 0);
        if (lhsC >= 0) {
          let nid: i32 = cfgAddNode(cfg, CfgNodeKind.Assign, -1, -1, sn.start, sn.end);
          extractAssignWrites(cfg, arenaPtr, stmtId, nid);
          if (startsWithThen && prevSeqNode >= 0) cfgAddEdge(cfg, prevSeqNode, nid);
          prevSeqNode = nid;
        } else if (tgtC >= 0 && pendCount < 256) {
          let tn: CstNode = changetype<CstNode>(cstNodePtr(arenaPtr, tgtC));
          let srcN: i32 = branchHubNode >= 0 ? branchHubNode : prevSeqNode;
          if (srcN >= 0) {
            pendFromNode[pendCount] = srcN;
            pendFromNameId[pendCount] = -1;
            pendToNode[pendCount] = -1;
            pendToNameId[pendCount] = internSpan(tp, arenaPtr, tn.start, tn.end);
            pendCount += 1;
          }
        }
      }
    }

    memId = mn.nextSibling;
  }

  // Pass 2: Resolve deferred edges (including `done` / `start`)
  let startNameId: i32 = sysmlIntern(tp, "start" as usize, 5);
  let doneNameId: i32 = sysmlIntern(tp, "done" as usize, 4);
  for (let pi: i32 = 0; pi < pendCount; pi += 1) {
    let fId: i32 = pendFromNode[pi];
    if (fId < 0 && pendFromNameId[pi] >= 0) {
      if (pendFromNameId[pi] == startNameId) fId = 0;
      else fId = cfgFindNodeByName(cfg, pendFromNameId[pi]);
    }
    let tId: i32 = pendToNode[pi];
    if (tId < 0 && pendToNameId[pi] >= 0) {
      if (pendToNameId[pi] == doneNameId) {
        tId = cfgFindNodeByName(cfg, doneNameId);
        if (tId < 0) tId = cfgAddNode(cfg, CfgNodeKind.Done, -1, doneNameId, actSym.endByte, actSym.endByte);
      } else {
        tId = cfgFindNodeByName(cfg, pendToNameId[pi]);
      }
    }
    if (fId >= 0 && tId >= 0) {
      cfgAddEdge(cfg, fId, tId);
    }
  }

  // Also connect any SysmlRelEdge transitions owned by this action
  for (let ri: i32 = 0; ri < tbl.relCount; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tp, ri));
    if (r.ownerSymId != actSymId || r.kind != REL_TRANSITIONS) continue;
    let fId: i32 = r.srcNameId == startNameId ? 0 : cfgFindNodeByName(cfg, r.srcNameId);
    let tId: i32 = cfgFindNodeByName(cfg, r.tgtNameId);
    if (fId >= 0 && tId >= 0) cfgAddEdge(cfg, fId, tId);
  }

  // Connect Entry (node 0) to the first node if Entry has no outgoing edges
  let entryHasOut: bool = false;
  for (let ei: i32 = 0; ei < cfg.edgeCount; ei += 1) {
    if (cfg.edgeFrom[ei] == 0) {
      entryHasOut = true;
      break;
    }
  }
  if (!entryHasOut && cfg.nodeCount > 1) {
    cfgAddEdge(cfg, 0, 1);
  }

  return cfg;
}

@inline function cstField_kind_kwId(): i32 { return 9; }
@inline function cstField_nameId(): i32 { return 2; }
@inline function cstField_valueId(): i32 { return 3; }
@inline function cstField_targetId(): i32 { return 5; }
@inline function cstField_sourceId(): i32 { return 10; }
@inline function cstField_lhsId(): i32 { return 11; }

// BFS reachability from `startNode` stopping at `stopKind` (used for fork-join & race detection)
@unsafe
function bfsFromBranch(
  cfg: ActivityCfg,
  startNode: i32,
  stopKind: i32,
  visitedOut: ptr<u8>,
  hitStopNodes: ptr<u8>
): void {
  let n: i32 = cfg.nodeCount;
  for (let i: i32 = 0; i < n; i += 1) {
    visitedOut[i] = 0;
    if ((hitStopNodes as usize) != 0) hitStopNodes[i] = 0;
  }
  let q: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  let head: i32 = 0;
  let tail: i32 = 0;
  visitedOut[startNode] = 1;
  q[tail] = startNode;
  tail += 1;

  while (head < tail) {
    let u: i32 = q[head];
    head += 1;
    if (stopKind >= 0 && cfg.nodeKind[u] == stopKind && u != startNode) {
      if ((hitStopNodes as usize) != 0) hitStopNodes[u] = 1;
      continue;
    }
    for (let ei: i32 = 0; ei < cfg.edgeCount; ei += 1) {
      if (cfg.edgeFrom[ei] == u) {
        let v: i32 = cfg.edgeTo[ei];
        if (v >= 0 && v < n && visitedOut[v] == 0) {
          visitedOut[v] = 1;
          q[tail] = v;
          tail += 1;
        }
      }
    }
  }
}

// Detect cycle with no exit to any sink/Done node
@unsafe
function countDeadlockCycles(cfg: ActivityCfg, rpoVis: ptr<u8>): i32 {
  let n: i32 = cfg.nodeCount;
  if (n <= 1) return 0;
  // Find nodes that can reach any sink (outDegree == 0) or Done node
  let canExit: ptr<u8> = stdAlloc(n) as ptr<u8>;
  let outDeg: ptr<i32> = stdAlloc(n * 4) as ptr<i32>;
  for (let i: i32 = 0; i < n; i += 1) {
    canExit[i] = 0;
    outDeg[i] = 0;
  }
  for (let ei: i32 = 0; ei < cfg.edgeCount; ei += 1) {
    outDeg[cfg.edgeFrom[ei]] = outDeg[cfg.edgeFrom[ei]] + 1;
  }
  for (let i: i32 = 0; i < n; i += 1) {
    if (outDeg[i] == 0 || cfg.nodeKind[i] == (CfgNodeKind.Done as i32)) {
      canExit[i] = 1;
    }
  }
  let changed: bool = true;
  while (changed) {
    changed = false;
    for (let ei: i32 = 0; ei < cfg.edgeCount; ei += 1) {
      let u: i32 = cfg.edgeFrom[ei];
      let v: i32 = cfg.edgeTo[ei];
      if (canExit[v] != 0 && canExit[u] == 0) {
        canExit[u] = 1;
        changed = true;
      }
    }
  }
  let trapped: i32 = 0;
  for (let i: i32 = 1; i < n; i += 1) {
    if (rpoVis[i] != 0 && canExit[i] == 0) {
      trapped += 1;
    }
  }
  return trapped > 0 ? 1 : 0;
}

// Run Activity CFA over all action definitions/usages with bodies and emit JSON diagnostics + CFG summary.
@unsafe
export fn sysmlActivityCfa(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  if ((tp as usize) == 0 || (out as usize) == 0) return -1;
  let tpAddr: usize = tp as usize;
  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);

  let diagActSym: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let diagKind: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let diagNodeName: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let diagVarName: ptr<i32> = stdAlloc(256 * 4) as ptr<i32>;
  let diagCount: i32 = 0;

  let totActs: i32 = 0;
  let totNodes: i32 = 0;
  let totEdges: i32 = 0;
  let totUnreach: i32 = 0;
  let totUnmatchedFork: i32 = 0;
  let totDeadlocks: i32 = 0;
  let totUninitOut: i32 = 0;
  let totRaces: i32 = 0;

  stdBufByte(out as usize, 123);
  emitJsonKey(out, "activities" as ptr<u8>);
  stdBufByte(out as usize, 91);

  for (let si: i32 = 0; si < tbl.symCount; si += 1) {
    let act: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, si));
    if (!kwIs(tpAddr, act.elemKwId, "action" as ptr<u8>, 6)) continue;
    // Skip leaf steps that have no block body
    let arenaPtr: usize = sysmlSymArena(tpAddr, si);
    let bodyCst: i32 = findCstKindRec(arenaPtr, act.cstNodeId, CST_R_BLOCK_BODY, 0);
    if (bodyCst < 0) continue;

    let cfg: ActivityCfg = buildActivityCfg(tpAddr, si);
    if (cfg.nodeCount <= 1) continue;

    // 1. Setup Dataflow Gen/Kill for definite initialization of variables & `out` params
    let initMaskLo: i32 = 0;
    let initMaskHi: i32 = 0;
    for (let vi: i32 = 0; vi < cfg.varCount; vi += 1) {
      if (cfg.varHasInit[vi] != 0) {
        if (vi < 32) initMaskLo = initMaskLo | (1 << vi);
        else if (vi < 64) initMaskHi = initMaskHi | (1 << (vi - 32));
      }
    }
    dfSetBoundary(cfg.dfCfg, initMaskLo, initMaskHi);
    for (let ni: i32 = 0; ni < cfg.nodeCount; ni += 1) {
      dfSetGenKill(cfg.dfCfg, ni, cfg.nodeWriteLo[ni], cfg.nodeWriteHi[ni], 0, 0);
    }

    // Run RPO + forward must-init dataflow using std/formal/dataflow.ms
    let rpoCount: i32 = dfComputeRpo(cfg.dfCfg, 0);
    dfSolve(cfg.dfCfg, 0, DF_DIR_FWD, DF_MEET_INTERSECT);

    let rpoVis: ptr<u8> = stdAlloc(cfg.nodeCount) as ptr<u8>;
    for (let ni: i32 = 0; ni < cfg.nodeCount; ni += 1) rpoVis[ni] = 0;
    for (let ri: i32 = 0; ri < rpoCount; ri += 1) {
      let blk: i32 = dfRpoAt(cfg.dfCfg, ri);
      if (blk >= 0 && blk < cfg.nodeCount) rpoVis[blk] = 1;
    }

    // 2. Detect unreachable nodes
    let unreachList: ptr<i32> = stdAlloc(cfg.nodeCount * 4) as ptr<i32>;
    let unreachCnt: i32 = 0;
    for (let ni: i32 = 1; ni < cfg.nodeCount; ni += 1) {
      if (rpoVis[ni] == 0) {
        unreachList[unreachCnt] = ni;
        unreachCnt += 1;
        totUnreach += 1;
        if (diagCount < 256) {
          diagActSym[diagCount] = si;
          diagKind[diagCount] = CfaDiagKind.Unreachable as i32;
          diagNodeName[diagCount] = ni;
          diagVarName[diagCount] = -1;
          diagCount += 1;
        }
      }
    }

    // 3. Detect unmatched forks & write-write races across parallel fork branches
    let unmatchedForkList: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
    let unmatchedForkCnt: i32 = 0;
    let raceVarIds: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let raceForkNodes: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let raceBrA: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let raceBrB: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let raceCnt: i32 = 0;

    for (let fi: i32 = 1; fi < cfg.nodeCount; fi += 1) {
      if (cfg.nodeKind[fi] != (CfgNodeKind.Fork as i32)) continue;
      let branches: ptr<i32> = stdAlloc(32 * 4) as ptr<i32>;
      let brCnt: i32 = 0;
      for (let ei: i32 = 0; ei < cfg.edgeCount && brCnt < 32; ei += 1) {
        if (cfg.edgeFrom[ei] == fi) {
          branches[brCnt] = cfg.edgeTo[ei];
          brCnt += 1;
        }
      }
      if (brCnt == 0) {
        if (unmatchedForkCnt < 32) {
          unmatchedForkList[unmatchedForkCnt] = fi;
          unmatchedForkCnt += 1;
        }
        totUnmatchedFork += 1;
        if (diagCount < 256) {
          diagActSym[diagCount] = si;
          diagKind[diagCount] = CfaDiagKind.UnmatchedFork as i32;
          diagNodeName[diagCount] = fi;
          diagVarName[diagCount] = -1;
          diagCount += 1;
        }
        continue;
      }

      let brWriteLo: ptr<i32> = stdAlloc(brCnt * 4) as ptr<i32>;
      let brWriteHi: ptr<i32> = stdAlloc(brCnt * 4) as ptr<i32>;
      let brJoinMask: ptr<u8> = stdAlloc(brCnt * cfg.nodeCount) as ptr<u8>;
      let brVis: ptr<u8> = stdAlloc(cfg.nodeCount) as ptr<u8>;
      let brHits: ptr<u8> = stdAlloc(cfg.nodeCount) as ptr<u8>;

      for (let bi: i32 = 0; bi < brCnt; bi += 1) {
        bfsFromBranch(cfg, branches[bi], CfgNodeKind.Join as i32, brVis, brHits);
        let wLo: i32 = 0;
        let wHi: i32 = 0;
        for (let ni: i32 = 0; ni < cfg.nodeCount; ni += 1) {
          brJoinMask[bi * cfg.nodeCount + ni] = brHits[ni];
          if (brVis[ni] != 0 && cfg.nodeKind[ni] != (CfgNodeKind.Join as i32)) {
            wLo = wLo | cfg.nodeWriteLo[ni];
            wHi = wHi | cfg.nodeWriteHi[ni];
          }
        }
        brWriteLo[bi] = wLo;
        brWriteHi[bi] = wHi;
      }

      // Check whether there is a common Join reached by all branches
      let hasCommonJoin: bool = false;
      for (let ji: i32 = 1; ji < cfg.nodeCount; ji += 1) {
        if (cfg.nodeKind[ji] != (CfgNodeKind.Join as i32)) continue;
        let allReach: bool = true;
        for (let bi: i32 = 0; bi < brCnt; bi += 1) {
          if (brJoinMask[bi * cfg.nodeCount + ji] == 0) {
            allReach = false;
            break;
          }
        }
        if (allReach) {
          hasCommonJoin = true;
          break;
        }
      }
      if (!hasCommonJoin) {
        if (unmatchedForkCnt < 32) {
          unmatchedForkList[unmatchedForkCnt] = fi;
          unmatchedForkCnt += 1;
        }
        totUnmatchedFork += 1;
        if (diagCount < 256) {
          diagActSym[diagCount] = si;
          diagKind[diagCount] = CfaDiagKind.UnmatchedFork as i32;
          diagNodeName[diagCount] = fi;
          diagVarName[diagCount] = -1;
          diagCount += 1;
        }
      }

      // Check pairwise write-write races between parallel branches
      for (let b0: i32 = 0; b0 < brCnt; b0 += 1) {
        for (let b1: i32 = b0 + 1; b1 < brCnt; b1 += 1) {
          let rLo: i32 = brWriteLo[b0] & brWriteLo[b1];
          let rHi: i32 = brWriteHi[b0] & brWriteHi[b1];
          for (let vi: i32 = 0; vi < cfg.varCount && vi < 64; vi += 1) {
            let hit: bool = vi < 32 ? ((rLo & (1 << vi)) != 0) : ((rHi & (1 << (vi - 32))) != 0);
            if (hit && raceCnt < 64) {
              raceVarIds[raceCnt] = cfg.varNameIds[vi];
              raceForkNodes[raceCnt] = fi;
              raceBrA[raceCnt] = branches[b0];
              raceBrB[raceCnt] = branches[b1];
              raceCnt += 1;
              totRaces += 1;
              if (diagCount < 256) {
                diagActSym[diagCount] = si;
                diagKind[diagCount] = CfaDiagKind.WriteRace as i32;
                diagNodeName[diagCount] = fi;
                diagVarName[diagCount] = cfg.varNameIds[vi];
                diagCount += 1;
              }
            }
          }
        }
      }
    }

    // 4. Detect deadlock cycles (loops with no exit or joins with unreachable incoming edge)
    let dlCount: i32 = countDeadlockCycles(cfg, rpoVis);
    // Also check any Join node whose incoming edge originates from an unreachable node
    for (let ji: i32 = 1; ji < cfg.nodeCount; ji += 1) {
      if (cfg.nodeKind[ji] != (CfgNodeKind.Join as i32) || rpoVis[ji] == 0) continue;
      for (let ei: i32 = 0; ei < cfg.edgeCount; ei += 1) {
        if (cfg.edgeTo[ei] == ji && rpoVis[cfg.edgeFrom[ei]] == 0) {
          dlCount += 1;
          break;
        }
      }
    }
    if (dlCount > 0) {
      totDeadlocks += dlCount;
      if (diagCount < 256) {
        diagActSym[diagCount] = si;
        diagKind[diagCount] = CfaDiagKind.DeadlockCycle as i32;
        diagNodeName[diagCount] = 0;
        diagVarName[diagCount] = -1;
        diagCount += 1;
      }
    }

    // 5. Check uninitialized `out` parameters at reachable exit/sink nodes using DfCfg outLo/outHi
    let uninitOutList: ptr<i32> = stdAlloc(64 * 4) as ptr<i32>;
    let uninitOutCnt: i32 = 0;
    let df: DfCfg = changetype<DfCfg>(cfg.dfCfg);
    for (let vi: i32 = 0; vi < cfg.varCount && vi < 64; vi += 1) {
      if (cfg.varIsOut[vi] == 0) continue;
      let missingOnPath: bool = false;
      let checkedExit: bool = false;
      for (let ni: i32 = 1; ni < cfg.nodeCount; ni += 1) {
        if (rpoVis[ni] == 0) continue;
        let blk: DfBlock = changetype<DfBlock>(df.blocksPtr + ((ni * 48) as usize));
        if (cfg.nodeKind[ni] == (CfgNodeKind.Done as i32) || blk.succHead == 0) {
          checkedExit = true;
          let isSet: bool = vi < 32 ? ((blk.outLo & (1 << vi)) != 0) : ((blk.outHi & (1 << (vi - 32))) != 0);
          if (!isSet) {
            missingOnPath = true;
            break;
          }
        }
      }
      if (!checkedExit && cfg.varHasInit[vi] == 0) missingOnPath = true;
      if (missingOnPath && uninitOutCnt < 64) {
        uninitOutList[uninitOutCnt] = cfg.varNameIds[vi];
        uninitOutCnt += 1;
        totUninitOut += 1;
        if (diagCount < 256) {
          diagActSym[diagCount] = si;
          diagKind[diagCount] = CfaDiagKind.UninitOut as i32;
          diagNodeName[diagCount] = 0;
          diagVarName[diagCount] = cfg.varNameIds[vi];
          diagCount += 1;
        }
      }
    }

    if (totActs > 0) stdBufByte(out as usize, 44);
    totActs += 1;
    totNodes += cfg.nodeCount;
    totEdges += cfg.edgeCount;

    // Emit per-activity JSON object
    stdBufByte(out as usize, 123);
    emitJsonKey(out, "name" as ptr<u8>);
    if (act.nameId >= 0) {
      emitJsonStrSlice(out, sysmlStrPtr(tpAddr, act.nameId), sysmlStrLen(tpAddr, act.nameId));
    } else {
      emitJsonStrLit(out, "<anonymous>" as ptr<u8>);
    }
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "nodes" as ptr<u8>);
    stdBufI32(out as usize, cfg.nodeCount);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "edges" as ptr<u8>);
    stdBufI32(out as usize, cfg.edgeCount);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "reachable" as ptr<u8>);
    stdBufI32(out as usize, rpoCount);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "unreachableNodes" as ptr<u8>);
    stdBufByte(out as usize, 91);
    for (let ui: i32 = 0; ui < unreachCnt; ui += 1) {
      if (ui > 0) stdBufByte(out as usize, 44);
      cfgEmitNodeName(out, cfg, unreachList[ui]);
    }
    stdBufByte(out as usize, 93);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "unmatchedForks" as ptr<u8>);
    stdBufByte(out as usize, 91);
    for (let fi: i32 = 0; fi < unmatchedForkCnt; fi += 1) {
      if (fi > 0) stdBufByte(out as usize, 44);
      cfgEmitNodeName(out, cfg, unmatchedForkList[fi]);
    }
    stdBufByte(out as usize, 93);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "deadlockCycles" as ptr<u8>);
    stdBufI32(out as usize, dlCount);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "uninitOutParams" as ptr<u8>);
    stdBufByte(out as usize, 91);
    for (let oi: i32 = 0; oi < uninitOutCnt; oi += 1) {
      if (oi > 0) stdBufByte(out as usize, 44);
      emitJsonStrSlice(out, sysmlStrPtr(tpAddr, uninitOutList[oi]), sysmlStrLen(tpAddr, uninitOutList[oi]));
    }
    stdBufByte(out as usize, 93);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "writeWriteRaces" as ptr<u8>);
    stdBufByte(out as usize, 91);
    for (let ri: i32 = 0; ri < raceCnt; ri += 1) {
      if (ri > 0) stdBufByte(out as usize, 44);
      stdBufByte(out as usize, 123);
      emitJsonKey(out, "var" as ptr<u8>);
      emitJsonStrSlice(out, sysmlStrPtr(tpAddr, raceVarIds[ri]), sysmlStrLen(tpAddr, raceVarIds[ri]));
      stdBufByte(out as usize, 44);
      emitJsonKey(out, "fork" as ptr<u8>);
      cfgEmitNodeName(out, cfg, raceForkNodes[ri]);
      stdBufByte(out as usize, 44);
      emitJsonKey(out, "branches" as ptr<u8>);
      stdBufByte(out as usize, 91);
      cfgEmitNodeName(out, cfg, raceBrA[ri]);
      stdBufByte(out as usize, 44);
      cfgEmitNodeName(out, cfg, raceBrB[ri]);
      stdBufByte(out as usize, 93);
      stdBufByte(out as usize, 125);
    }
    stdBufByte(out as usize, 93);
    stdBufByte(out as usize, 125);
  }

  stdBufByte(out as usize, 93); // ]
  stdBufByte(out as usize, 44);

  // Diagnostics array
  emitJsonKey(out, "diagnostics" as ptr<u8>);
  stdBufByte(out as usize, 91);
  for (let di: i32 = 0; di < diagCount; di += 1) {
    if (di > 0) stdBufByte(out as usize, 44);
    let actE: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, diagActSym[di]));
    let dk: CfaDiagKind = diagKind[di] as CfaDiagKind;
    stdBufByte(out as usize, 123);
    emitJsonKey(out, "code" as ptr<u8>);
    match (dk) {
      Unreachable => { emitJsonStrLit(out, "CFA_UNREACHABLE" as ptr<u8>); },
      UnmatchedFork => { emitJsonStrLit(out, "CFA_UNMATCHED_FORK" as ptr<u8>); },
      DeadlockCycle => { emitJsonStrLit(out, "CFA_DEADLOCK_CYCLE" as ptr<u8>); },
      UninitOut => { emitJsonStrLit(out, "CFA_UNINIT_OUT" as ptr<u8>); },
      _ => { emitJsonStrLit(out, "CFA_WRITE_RACE" as ptr<u8>); }
    }
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "activity" as ptr<u8>);
    if (actE.nameId >= 0) emitJsonStrSlice(out, sysmlStrPtr(tpAddr, actE.nameId), sysmlStrLen(tpAddr, actE.nameId));
    else emitJsonStrLit(out, "<anonymous>" as ptr<u8>);
    stdBufByte(out as usize, 44);
    emitJsonKey(out, "message" as ptr<u8>);
    match (dk) {
      Unreachable => { emitJsonStrLit(out, "Unreachable action node in activity control flow." as ptr<u8>); },
      UnmatchedFork => { emitJsonStrLit(out, "Unmatched fork without converging join." as ptr<u8>); },
      DeadlockCycle => { emitJsonStrLit(out, "Potential deadlock cycle or unreachable join in activity." as ptr<u8>); },
      UninitOut => { emitJsonStrLit(out, "Output parameter may be uninitialized on path to exit." as ptr<u8>); },
      _ => { emitJsonStrLit(out, "Concurrent write-write race across parallel fork branches." as ptr<u8>); }
    }
    if (diagVarName[di] >= 0) {
      stdBufByte(out as usize, 44);
      emitJsonKey(out, "variable" as ptr<u8>);
      emitJsonStrSlice(out, sysmlStrPtr(tpAddr, diagVarName[di]), sysmlStrLen(tpAddr, diagVarName[di]));
    }
    stdBufByte(out as usize, 125);
  }
  stdBufByte(out as usize, 93);
  stdBufByte(out as usize, 44);

  // Summary object
  emitJsonKey(out, "summary" as ptr<u8>);
  stdBufByte(out as usize, 123);
  emitJsonKey(out, "activities" as ptr<u8>);
  stdBufI32(out as usize, totActs);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "nodes" as ptr<u8>);
  stdBufI32(out as usize, totNodes);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "edges" as ptr<u8>);
  stdBufI32(out as usize, totEdges);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "unreachable" as ptr<u8>);
  stdBufI32(out as usize, totUnreach);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "unmatchedForks" as ptr<u8>);
  stdBufI32(out as usize, totUnmatchedFork);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "deadlocks" as ptr<u8>);
  stdBufI32(out as usize, totDeadlocks);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "uninitOutParams" as ptr<u8>);
  stdBufI32(out as usize, totUninitOut);
  stdBufByte(out as usize, 44);
  emitJsonKey(out, "races" as ptr<u8>);
  stdBufI32(out as usize, totRaces);
  stdBufByte(out as usize, 125);

  stdBufByte(out as usize, 125);
  return diagCount;
}
