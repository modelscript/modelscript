// SPDX-License-Identifier: AGPL-3.0-or-later
// Wave 3C Verification Suite:
// - GetPut / PutGet bidirectional lens round-trips preserving comments & whitespace
// - Transactional unparser & XML splice adapters
// - Symbolic expression inversion, dialect translation & isolation
// - CST-aware structural diff & 3-way semantic merge (clean disjoint + conflict detection)
// - WCOJ Leapfrog Triejoin triangle queries & QGraph traversal
// - CPA confluence checking, DPO gluing rules & Tarjan SCC topology
// - TGG forward/backward rule bijection & tgg-verify losslessness checking
// - WIT component interface, MCP tool schema, binary codec, and XML codec emission
import {
  CPA_CYCLE,
  CPA_OVERLAP,
  CPA_TARGET_COLLISION,
  DPO_STATUS_DANGLING_EDGE,
  DPO_STATUS_IDENTIFICATION,
  DPO_STATUS_OK,
  DPO_TGG_INFORMATION_LOSS,
  DPO_TGG_LOSSLESS_WITH_COMPLEMENT,
  DPO_TGG_PROVEN_LOSSLESS,
  cpaAddRule,
  cpaAnalyze,
  cpaNew,
  dpoAddEdge,
  dpoApplyRule,
  dpoCheckGluingCondition,
  dpoCheckTggLossless,
  dpoCreateNode,
  dpoLiveEdgeCount,
  dpoLiveNodeCount,
  dpoNewGraph,
  qgraphAddEdge,
  qgraphAddNode,
  qgraphIsType,
  qgraphNew,
  qgraphReach,
  qgraphSetTaxonomy,
  qgraphTriangles,
  tggAddRule,
  tggBackward,
  tggCheckLossless,
  tggForward,
  tggNew,
  topoAddEdge,
  topoHasCycle,
  topoNew,
  topoTarjanScc,
  wcojAddTuple,
  wcojJoinTriangles,
  wcojNewRel,
} from "@modelscript/std/graph/index";
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, cStringLength } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { CstArena } from "../src/parse/cst";
import {
  BC_BE,
  BC_LE,
  bcAddArrayF64,
  bcAddArrayI32,
  bcAddBitfieldU32,
  bcAddF32,
  bcAddF64,
  bcAddFixedStr,
  bcAddI32,
  bcAddMagic,
  bcAddU16,
  bcAddU8,
  bcDecode,
  bcDecodeWindowF64,
  bcEncode,
  bcRecordNew,
  bcSchemaNew,
} from "../src/workbench/binary-codec";
import {
  emitMcpSchemaJsonToBuf,
  emitWitRuleInterface,
} from "../src/workbench/emit-wit-mcp";
import {
  DIALECT_MODELICA_TO_SYSML2,
  DIALECT_SYSML2_TO_MODELICA,
  INV_AFFINE,
  INV_NONLINEAR,
  INV_UNIT,
  PEEL_EXP,
  PEEL_SIN,
  invertExpression,
  isolateHarmonic,
  isolateLinear,
  isolateQuadratic,
  isolateTreePeelTrig,
  lambertW0,
  translateExpression,
} from "../src/workbench/inversion";
import {
  DIAG_LAYOUT_DAGRE,
  DIAG_ROUTER_ORTH,
  DIAG_SCHEMA_MODELICA,
  SEC_FIELD_F64,
  SEC_FIELD_IDENTIFIER,
  SEC_KIND_KEYWORD,
  UI_MODE_WORKBENCH,
  UI_TARGET_VSCODE,
  UiPanelDecl,
  diagramAddEdgeSpec,
  diagramAddNodeSpec,
  diagramConfigEmitJson,
  diagramConfigNew,
  sectionSchemaAddField,
  sectionSchemaEmitTabularJson,
  sectionSchemaNew,
  uiPanelEmitJson,
  writebackAddEdit,
  writebackApplyEdits,
  writebackBatchNew,
} from "../src/workbench/projection";
import { DiffStats, cstDiff, cstDiffEmitJson } from "../src/workbench/semantic-diff";
import { MergeStats, cstMerge3Way } from "../src/workbench/semantic-merge";
import {
  TGG_CPA_BACKWARD_OVERLAP,
  TGG_CPA_FORWARD_OVERLAP,
  TGG_CPA_NO_CONFLICT,
  TGG_CPA_TARGET_COLLISION,
  TGG_VERIFY_LOSSLESS_INFO_LOSS,
  TGG_VERIFY_LOSSLESS_PROVEN,
  TGG_VERIFY_LOSSLESS_WITH_COMPLEMENT,
  tggVerifyAddRuleAttr,
  tggVerifyAddRulePattern,
  tggVerifyCheckOverlap,
  tggVerifyCountConflicts,
  tggVerifyLosslessRule,
  tggVerifyLosslessRules,
  tggVerifyNew,
} from "../src/workbench/tgg-verify";
import {
  unparseCstPreserveTrivia,
  unparseSessionAdd,
  unparseSessionApply,
  unparseSessionNew,
  unparseSplice,
} from "../src/workbench/unparser";
import {
  unparseSessionEmit,
  unparseTxBegin,
  unparseTxCommit,
  unparseTxInsertAt,
  unparseTxReplaceRange,
  unparseTxRollback,
  xmlAdaptAttrEdit,
  xmlAdaptTagRename,
} from "../src/workbench/unparser-tx";
import {
  XML_ATTR_NUMBER,
  XML_CARD_ONE,
  XML_EV_START_ELEMENT,
  xmlAttrGet,
  xmlDecodeEntities,
  xmlDocToCstArena,
  xmlElemSchemaAdd,
  xmlElemSchemaAddAttr,
  xmlElemSchemaAddChild,
  xmlEncodeAttr,
  xmlEventStreamNew,
  xmlFindChild,
  xmlLangSchemaNew,
  xmlNewDoc,
  xmlParse,
  xmlStreamScan,
  xmlValidateDocAgainstSchema,
} from "../src/workbench/xml";

function bufEqLit(buf: ByteBuffer, lit: u8*): bool {
  unsafe {
    let litLen: usize = cStringLength(lit as usize);
    return bytesSliceEqual(buf.data as usize, buf.len as usize, lit as usize, litLen);
  }
}

function bufContainsLit(buf: ByteBuffer, lit: u8*): bool {
  unsafe {
    let needleLen: isize = cStringLength(lit as usize) as isize;
    if (needleLen <= 0) return true;
    if (buf.len < needleLen) return false;
    let limit: isize = buf.len - needleLen;
    for (let i: isize = 0; i <= limit; i += 1) {
      let ok: bool = true;
      for (let j: isize = 0; j < needleLen; j += 1) {
        if (buf.data[i + j] != lit[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
  }
  return false;
}

function absF64(x: f64): f64 {
  return -x if x < 0.0 else x;
}

export function test_lens_getput_putget_trivia(): i32 {
  unsafe {
    let src = "/* header */\nlet x = 10; // keep me\nlet y = 20;\n" as u8*;
    let srcLen: i32 = cStringLength(src as usize) as i32;

    // 1. GetPut identity lens: preserving comments and whitespace byte-for-byte
    let arena = new CstArena(src as usize, srcLen, 16);
    let root: i32 = arena.newNode(1, 0, srcLen);
    let outId = new ByteBuffer(128);
    unparseCstPreserveTrivia(arena, root, outId);
    if (!bufEqLit(outId, src)) return 1;

    // 2. PutGet surgical edit via unparseSplice: "10" (offset 21..23) -> "42"
    let outSplice = new ByteBuffer(128);
    unparseSplice(src as usize, srcLen, 21, 23, "42" as usize, 2, outSplice);
    let expected1 = "/* header */\nlet x = 42; // keep me\nlet y = 20;\n" as u8*;
    if (!bufEqLit(outSplice, expected1)) return 2;

    // 3. EditSession preserves trivia across multiple edits (submitted out-of-order)
    let sess = unparseSessionNew(src as usize, srcLen);
    unparseSessionAdd(sess, 44, 46, "99" as usize, 2); // "20" -> "99"
    unparseSessionAdd(sess, 21, 23, "42" as usize, 2); // "10" -> "42"
    let outSess = new ByteBuffer(128);
    unparseSessionApply(sess, outSess);
    let expected2 = "/* header */\nlet x = 42; // keep me\nlet y = 99;\n" as u8*;
    if (!bufEqLit(outSess, expected2)) return 3;

    // 4. Transactional edit: rollback discards; commit merges coincident inserts & detects conflicts
    let sessTx = unparseSessionNew(src as usize, srcLen);
    let txRb = unparseTxBegin(sessTx);
    unparseTxReplaceRange(txRb, 21, 23, "999" as usize, 3);
    if (!unparseTxRollback(txRb)) return 4;
    if (unparseTxCommit(txRb) != -1) return 5;

    let tx = unparseTxBegin(sessTx);
    unparseTxReplaceRange(tx, 21, 23, "77" as usize, 2);
    unparseTxInsertAt(tx, 46, " // a" as usize, 5);
    unparseTxInsertAt(tx, 46, "+b" as usize, 2);
    // Overlapping conflict on 22..24 should be skipped
    unparseTxReplaceRange(tx, 22, 24, "BAD" as usize, 3);
    let committed: i32 = unparseTxCommit(tx);
    if (committed != 2) return 6;
    if (tx.skippedCount != 1) return 7;
    let outTx = new ByteBuffer(128);
    unparseSessionEmit(sessTx, outTx);
    let expectedTx = "/* header */\nlet x = 77; // keep me\nlet y = 20 // a+b;\n" as u8*;
    if (!bufEqLit(outTx, expectedTx)) return 8;

    // 5. Projection WritebackBatch + Tabular/Diagram/UI JSON emission
    let wb = writebackBatchNew(8);
    writebackAddEdit(wb, 21, 23, "88" as usize, 2);
    let outWb = new ByteBuffer(128);
    writebackApplyEdits(src as usize, srcLen, wb, outWb);
    if (!bufContainsLit(outWb, "let x = 88; // keep me" as u8*)) return 9;

    let ss = sectionSchemaNew("params" as usize, 6, SEC_KIND_KEYWORD, 1);
    sectionSchemaAddField(ss, "name" as usize, 4, SEC_FIELD_IDENTIFIER, 0, 1);
    sectionSchemaAddField(ss, "val" as usize, 3, SEC_FIELD_F64, 1, 0);
    let tabJson = new ByteBuffer(256);
    sectionSchemaEmitTabularJson(ss, tabJson);
    if (!bufContainsLit(tabJson, "\"type\":\"number\"" as u8*)) return 10;

    let dc = diagramConfigNew(DIAG_SCHEMA_MODELICA, DIAG_LAYOUT_DAGRE, 1);
    diagramAddNodeSpec(dc, "resistor" as usize, 8, "rect" as usize, 4, "#fff" as usize, 4, "#000" as usize, 4, 40, 20);
    diagramAddEdgeSpec(dc, "wire" as usize, 4, DIAG_ROUTER_ORTH, "#333" as usize, 4);
    let dcJson = new ByteBuffer(256);
    diagramConfigEmitJson(dc, dcJson);
    if (!bufContainsLit(dcJson, "\"shape\":\"rect\"" as u8*)) return 11;

    let panel = new UiPanelDecl();
    panel.idPtr = "inspector" as usize;
    panel.idLen = 9;
    panel.titlePtr = "Inspector" as usize;
    panel.titleLen = 9;
    panel.entryPtr = "panel.js" as usize;
    panel.entryLen = 8;
    panel.targetMask = UI_TARGET_VSCODE;
    panel.defaultMode = UI_MODE_WORKBENCH;
    let pJson = new ByteBuffer(256);
    uiPanelEmitJson(panel, pJson);
    if (!bufContainsLit(pJson, "\"id\":\"inspector\"" as u8*)) return 12;
  }
  return 0;
}

export function test_inversion_and_isolation(): i32 {
  unsafe {
    let e1 = "y = 2 * x + 4" as u8*;
    let outE1 = new ByteBuffer(64);
    let outS1 = new ByteBuffer(16);
    let outT1 = new ByteBuffer(16);
    let k1: i32 = invertExpression(e1 as usize, 13, 0, 0, 0, 0, outE1, outS1, outT1);
    if (k1 != INV_AFFINE) return 1;
    if (!bufEqLit(outE1, "(y - 4) / 2" as u8*)) return 2;
    if (!bufEqLit(outS1, "x" as u8*)) return 3;

    let e2 = "(c + 273.15) * 1.8" as u8*;
    let outE2 = new ByteBuffer(64);
    let outS2 = new ByteBuffer(16);
    let outT2 = new ByteBuffer(16);
    let k2: i32 = invertExpression(e2 as usize, 18, "F" as usize, 1, 0, 0, outE2, outS2, outT2);
    if (k2 != INV_UNIT) return 4;
    if (!bufEqLit(outE2, "F / 1.8 - 273.15" as u8*)) return 5;

    let e3 = "x ^ 2" as u8*;
    let outE3 = new ByteBuffer(64);
    let outS3 = new ByteBuffer(16);
    let outT3 = new ByteBuffer(16);
    let k3: i32 = invertExpression(e3 as usize, 5, "y" as usize, 1, 0, 0, outE3, outS3, outT3);
    if (k3 != INV_NONLINEAR) return 6;
    if (!bufEqLit(outE3, "Math.sqrt(y)" as u8*)) return 7;

    // Dialect translation round-trip Modelica <-> SysML2
    let moExpr = "der(x) <> y^2" as u8*;
    let sysBuf = new ByteBuffer(64);
    translateExpression(moExpr as usize, 13, DIALECT_MODELICA_TO_SYSML2, sysBuf);
    if (!bufEqLit(sysBuf, "rate(x) != y**2" as u8*)) return 8;
    let backBuf = new ByteBuffer(64);
    translateExpression(sysBuf.data as usize, sysBuf.len as i32, DIALECT_SYSML2_TO_MODELICA, backBuf);
    if (!bufEqLit(backBuf, "der(x) <> y^2" as u8*)) return 9;

    // Numerical isolation checks
    if (absF64(isolateLinear(2.0, -6.0) - 3.0) > 1e-9) return 10;
    if (absF64(isolateQuadratic(1.0, -5.0, 6.0) - 3.0) > 1e-9) return 11;
    let w1: f64 = lambertW0(2.718281828459045);
    if (absF64(w1 - 1.0) > 1e-7) return 12;
    let h: f64 = isolateHarmonic(3.0, 4.0, 0.0);
    if (absF64(h - (-0.9272952180016122)) > 1e-6) return 13;
    if (absF64(isolateTreePeelTrig(PEEL_SIN, 0.0)) > 1e-9) return 14;
    if (absF64(isolateTreePeelTrig(PEEL_EXP, 1.0)) > 1e-9) return 15;
  }
  return 0;
}

export function test_semantic_diff_and_merge(): i32 {
  unsafe {
    let baseSrc = "let a = 1;let b = 2;let c = 3;" as u8*;
    let oursSrc = "let a = 9;let b = 2;let c = 3;" as u8*;
    let theirsSrc = "let a = 1;let b = 2;let c = 7;" as u8*;
    let confSrc = "let a = 8;let b = 2;let c = 3;" as u8*;

    let bA = new CstArena(baseSrc as usize, 30, 16);
    let bRoot: i32 = bA.newNode(100, 0, 30);
    bA.addChild(bRoot, bA.newNode(2, 0, 10));
    bA.addChild(bRoot, bA.newNode(2, 10, 20));
    bA.addChild(bRoot, bA.newNode(2, 20, 30));

    let oA = new CstArena(oursSrc as usize, 30, 16);
    let oRoot: i32 = oA.newNode(100, 0, 30);
    oA.addChild(oRoot, oA.newNode(2, 0, 10));
    oA.addChild(oRoot, oA.newNode(2, 10, 20));
    oA.addChild(oRoot, oA.newNode(2, 20, 30));

    let tA = new CstArena(theirsSrc as usize, 30, 16);
    let tRoot: i32 = tA.newNode(100, 0, 30);
    tA.addChild(tRoot, tA.newNode(2, 0, 10));
    tA.addChild(tRoot, tA.newNode(2, 10, 20));
    tA.addChild(tRoot, tA.newNode(2, 20, 30));

    // Structural diff
    let dStats = new DiffStats();
    cstDiff(bA, bRoot, oA, oRoot, dStats);
    if (dStats.modified != 1 || dStats.added != 0 || dStats.removed != 0) return 1;
    let dJson = new ByteBuffer(128);
    cstDiffEmitJson(dStats, dJson);
    if (!bufContainsLit(dJson, "\"modified\":1" as u8*)) return 2;

    // Clean disjoint 3-way merge
    let mStats = new MergeStats();
    let mOut = new ByteBuffer(256);
    cstMerge3Way(bA, bRoot, oA, oRoot, tA, tRoot, mOut, mStats);
    if (mStats.conflicts != 0) return 3;
    if (mStats.tookOurs != 1 || mStats.tookBase != 1 || mStats.tookTheirs != 1) return 4;
    if (!bufEqLit(mOut, "let a = 9;\nlet b = 2;\nlet c = 7;\n" as u8*)) return 5;

    // Conflicting 3-way merge
    let cA = new CstArena(confSrc as usize, 30, 16);
    let cRoot: i32 = cA.newNode(100, 0, 30);
    cA.addChild(cRoot, cA.newNode(2, 0, 10));
    cA.addChild(cRoot, cA.newNode(2, 10, 20));
    cA.addChild(cRoot, cA.newNode(2, 20, 30));

    let cStats = new MergeStats();
    let cOut = new ByteBuffer(256);
    cstMerge3Way(bA, bRoot, oA, oRoot, cA, cRoot, cOut, cStats);
    if (cStats.conflicts != 1) return 6;
    if (!bufContainsLit(cOut, "<<<<<<< ours\nlet a = 9;\n=======\nlet a = 8;\n>>>>>>> theirs\n" as u8*)) return 7;
  }
  return 0;
}

export function test_wcoj_and_qgraph_triangles(): i32 {
  unsafe {
    let r1 = wcojNewRel(8);
    let r2 = wcojNewRel(8);
    let r3 = wcojNewRel(8);
    // Unsorted + duplicate tuples forming triangles (1,2,3) and (2,3,4)
    wcojAddTuple(r1, 2, 3);
    wcojAddTuple(r1, 1, 2);
    wcojAddTuple(r1, 1, 2); // dup
    wcojAddTuple(r1, 4, 5);

    wcojAddTuple(r2, 3, 4);
    wcojAddTuple(r2, 2, 3);
    wcojAddTuple(r2, 2, 3); // dup

    wcojAddTuple(r3, 2, 4);
    wcojAddTuple(r3, 1, 3);
    wcojAddTuple(r3, 1, 9);

    let outA = alloc(16usize * 4usize) as i32*;
    let outB = alloc(16usize * 4usize) as i32*;
    let outC = alloc(16usize * 4usize) as i32*;
    let cnt: i32 = wcojJoinTriangles(r1, r2, r3, outA, outB, outC, 16);
    if (cnt != 2) return 1;
    if (outA[0] != 1 || outB[0] != 2 || outC[0] != 3) return 2;
    if (outA[1] != 2 || outB[1] != 3 || outC[1] != 4) return 3;

    // QGraph taxonomy + reachability + triangle query
    let qg = qgraphNew(16, 32);
    let tax = alloc(16usize) as i32*;
    tax[0] = -1; // root
    tax[1] = 0;
    tax[2] = 1;
    tax[3] = 0;
    qgraphSetTaxonomy(qg, tax, 4);
    qgraphAddNode(qg, 1, 2, 1.0);
    qgraphAddNode(qg, 2, 1, 2.0);
    qgraphAddNode(qg, 3, 3, 3.0);
    if (qgraphIsType(qg, 1, 0) != 1) return 4;
    if (qgraphIsType(qg, 1, 3) != 0) return 5;

    let lbl = "edge" as u8*;
    qgraphAddEdge(qg, 1, lbl as usize, 4, 2, 1.0);
    qgraphAddEdge(qg, 2, lbl as usize, 4, 3, 1.0);
    qgraphAddEdge(qg, 1, lbl as usize, 4, 3, 1.0);
    let reached = alloc(16usize * 4usize) as i32*;
    if (qgraphReach(qg, 1, lbl as usize, 4, 2, reached) != 2) return 6;
    let triples = alloc(24usize * 4usize) as i32*;
    if (qgraphTriangles(qg, lbl as usize, 4, triples) != 1) return 7;
    if (triples[0] != 1 || triples[1] != 2 || triples[2] != 3) return 8;
  }
  return 0;
}

export function test_cpa_dpo_and_topology(): i32 {
  unsafe {
    // 1. CPA overlap, target collision, and cycle
    let cpa = cpaNew(16);
    cpaAddRule(cpa, 1, 10, 20, 0);
    cpaAddRule(cpa, 2, 10, 30, 0); // overlap with 1
    cpaAddRule(cpa, 3, 40, 20, 1); // target collision with 1
    cpaAddRule(cpa, 4, 20, 10, 2); // cycle with 1 (10 -> 20 -> 10)
    let kinds = alloc(16usize * 4usize) as i32*;
    let r1 = alloc(16usize * 4usize) as i32*;
    let r2 = alloc(16usize * 4usize) as i32*;
    let nConf: i32 = cpaAnalyze(cpa, kinds, r1, r2, 16);
    let sawOverlap: bool = false;
    let sawCollision: bool = false;
    let sawCycle: bool = false;
    for (let i: i32 = 0; i < nConf; i += 1) {
      if (kinds[i] == CPA_OVERLAP) sawOverlap = true;
      if (kinds[i] == CPA_TARGET_COLLISION) sawCollision = true;
      if (kinds[i] == CPA_CYCLE) sawCycle = true;
    }
    if (!sawOverlap || !sawCollision || !sawCycle) return 1;

    // 2. DPO gluing checks + apply rule
    let g = dpoNewGraph(16, 32);
    let n1: i32 = dpoCreateNode(g, 1);
    let n2: i32 = dpoCreateNode(g, 2);
    dpoAddEdge(g, n1, n2, 9);
    if (dpoLiveNodeCount(g) != 2 || dpoLiveEdgeCount(g) != 1) return 2;

    let delNodes = alloc(8usize) as i32*;
    let delDeg = alloc(8usize) as i32*;
    let presNodes = alloc(8usize) as i32*;
    let addTypes = alloc(8usize) as i32*;
    let outNew = alloc(8usize) as i32*;

    // Identification conflict (n1 both deleted and preserved)
    delNodes[0] = n1;
    delDeg[0] = 1;
    presNodes[0] = n1;
    if (dpoCheckGluingCondition(g, delNodes, delDeg, 1, presNodes, 1) != DPO_STATUS_IDENTIFICATION) return 3;

    // Dangling edge conflict (actual deg=1, matched deg=0)
    delDeg[0] = 0;
    presNodes[0] = n2;
    if (dpoCheckGluingCondition(g, delNodes, delDeg, 1, presNodes, 1) != DPO_STATUS_DANGLING_EDGE) return 4;

    // Valid rewrite: delete n1 (deg 1), keep n2, add type 3
    delDeg[0] = 1;
    addTypes[0] = 3;
    if (dpoApplyRule(g, delNodes, delDeg, 1, presNodes, 1, addTypes, 1, outNew) != DPO_STATUS_OK) return 5;
    if (dpoLiveNodeCount(g) != 2 || dpoLiveEdgeCount(g) != 0) return 6;

    // DPO TGG losslessness check
    let srcA = alloc(8usize) as i32*;
    let mapA = alloc(8usize) as i32*;
    let cmpA = alloc(8usize) as i32*;
    srcA[0] = 10; srcA[1] = 20;
    mapA[0] = 10; mapA[1] = 20;
    if (dpoCheckTggLossless(srcA, 2, mapA, 2, cmpA, 0) != DPO_TGG_PROVEN_LOSSLESS) return 7;
    cmpA[0] = 20;
    if (dpoCheckTggLossless(srcA, 2, mapA, 1, cmpA, 1) != DPO_TGG_LOSSLESS_WITH_COMPLEMENT) return 8;
    if (dpoCheckTggLossless(srcA, 2, mapA, 1, cmpA, 0) != DPO_TGG_INFORMATION_LOSS) return 9;

    // 3. Topology Tarjan SCC + cycle detection
    let dag = topoNew(3, 8);
    topoAddEdge(dag, 0, 1);
    topoAddEdge(dag, 1, 2);
    if (topoHasCycle(dag)) return 10;
    let scc = alloc(16usize) as i32*;
    if (topoTarjanScc(dag, scc) != 3) return 11;

    let cyc = topoNew(3, 8);
    topoAddEdge(cyc, 0, 1);
    topoAddEdge(cyc, 1, 0);
    if (!topoHasCycle(cyc)) return 12;
  }
  return 0;
}

export function test_tgg_and_tgg_verify(): i32 {
  unsafe {
    let t = tggNew(16);
    tggAddRule(t, 1, 101, 11);
    tggAddRule(t, 2, 102, 12);

    let sK = alloc(8usize) as i32*;
    let sI = alloc(8usize) as i32*;
    let tK = alloc(8usize) as i32*;
    let tI = alloc(8usize) as i32*;
    let cK = alloc(8usize) as i32*;
    let rK = alloc(8usize) as i32*;
    let rI = alloc(8usize) as i32*;
    sK[0] = 1; sI[0] = 42;
    sK[1] = 2; sI[1] = 99;
    if (tggForward(t, sK, sI, 2, tK, tI, cK) != 2) return 1;
    if (tK[0] != 11 || cK[0] != 101 || tK[1] != 12) return 2;
    if (tggBackward(t, tK, tI, 2, rK, rI) != 2) return 3;
    if (rK[0] != 1 || rI[0] != 42 || rK[1] != 2 || rI[1] != 99) return 4;
    if (!tggCheckLossless(t, sK, sI, 2)) return 5;

    // tgg-verify CPA & losslessness checks
    let v = tggVerifyNew();
    let i0: i32 = tggVerifyAddRulePattern(v, 1, 100, 200, 1, 2, 0, 0, 0u32, 0u32);
    let i1: i32 = tggVerifyAddRulePattern(v, 2, 100, 201, 1, 2, 0, 0, 0u32, 0u32); // forward overlap
    let i2: i32 = tggVerifyAddRulePattern(v, 3, 100, 200, 1, 2, 0, 0, 0u32, 0u32); // target collision with i0
    let i3: i32 = tggVerifyAddRulePattern(v, 4, 101, 200, 1, 2, 0, 0, 0u32, 0u32); // backward overlap with i0
    let i4: i32 = tggVerifyAddRulePattern(v, 5, 100, 202, 1, 2, 0, 0, 7u32, 1u32);
    let i5: i32 = tggVerifyAddRulePattern(v, 6, 100, 203, 1, 2, 0, 0, 7u32, 2u32); // disjoint guard
    if (tggVerifyCheckOverlap(v, i0, i1) != TGG_CPA_FORWARD_OVERLAP) return 6;
    if (tggVerifyCheckOverlap(v, i0, i2) != TGG_CPA_TARGET_COLLISION) return 7;
    if (tggVerifyCheckOverlap(v, i0, i3) != TGG_CPA_BACKWARD_OVERLAP) return 8;
    if (tggVerifyCheckOverlap(v, i4, i5) != TGG_CPA_NO_CONFLICT) return 9;
    if (tggVerifyCountConflicts(v) <= 0) return 10;

    tggVerifyAddRuleAttr(v, i0, 1u32, true, false);
    if (tggVerifyLosslessRule(v, i0) != TGG_VERIFY_LOSSLESS_PROVEN) return 11;
    tggVerifyAddRuleAttr(v, i1, 2u32, false, true);
    if (tggVerifyLosslessRule(v, i1) != TGG_VERIFY_LOSSLESS_WITH_COMPLEMENT) return 12;
    tggVerifyAddRuleAttr(v, i2, 3u32, false, false);
    if (tggVerifyLosslessRule(v, i2) != TGG_VERIFY_LOSSLESS_INFO_LOSS) return 13;
    if (tggVerifyLosslessRules(v) != 1) return 14;
  }
  return 0;
}

export function test_wit_mcp_emission(): i32 {
  unsafe {
    let rPtrs = alloc(16usize) as usize*;
    let rLens = alloc(8usize) as i32*;
    rPtrs[0] = "exprStmt" as usize;
    rLens[0] = 8;
    rPtrs[1] = "class_def" as usize;
    rLens[1] = 9;

    let witBuf = new ByteBuffer(512);
    emitWitRuleInterface("modelscript:demo" as u8*, "demo-runner" as u8*, rPtrs, rLens, 2, witBuf);
    if (!bufContainsLit(witBuf, "package modelscript:demo;" as u8*)) return 1;
    if (!bufContainsLit(witBuf, "export parse-expr-stmt: func(node: u32) -> u32;" as u8*)) return 2;
    if (!bufContainsLit(witBuf, "export parse-class-def: func(node: u32) -> u32;" as u8*)) return 3;

    let mcpBuf = new ByteBuffer(1024);
    emitMcpSchemaJsonToBuf(0, 0, 0, mcpBuf);
    if (!bufContainsLit(mcpBuf, "\"name\":\"parse\"" as u8*)) return 4;
    if (!bufContainsLit(mcpBuf, "\"name\":\"lint\"" as u8*)) return 5;
    if (!bufContainsLit(mcpBuf, "\"name\":\"format\"" as u8*)) return 6;
  }
  return 0;
}

export function test_binary_codec_roundtrip(): i32 {
  unsafe {
    let magic = "MSX!" as u8*;
    let s = bcSchemaNew(12, BC_BE);
    bcAddMagic(s, magic as usize, 4);
    let fU8: i32 = bcAddU8(s);
    let fU16: i32 = bcAddU16(s);
    let fI32: i32 = bcAddI32(s);
    let fF32: i32 = bcAddF32(s);
    let fF64: i32 = bcAddF64(s);
    let fBf: i32 = bcAddBitfieldU32(s, 4, 0x0f);
    let fStr: i32 = bcAddFixedStr(s, 6);
    let fArrI: i32 = bcAddArrayI32(s, fU8);
    let fArrF: i32 = bcAddArrayF64(s, fU8);

    let r = bcRecordNew(s);
    r.i64Vals[fU8] = 2i64;
    r.i64Vals[fU16] = 0x1234i64;
    r.i64Vals[fI32] = -42i64;
    r.f64Vals[fF32] = 3.5;
    r.f64Vals[fF64] = -12.75;
    r.i64Vals[fBf] = 0x0ai64;
    let hi = "Hi" as u8*;
    r.strPtrs[fStr] = hi as usize;
    r.strLens[fStr] = 2;

    let ai = alloc(8usize) as i32*;
    ai[0] = 100; ai[1] = -200;
    r.arrI32Ptrs[fArrI] = ai as usize;
    r.arrLens[fArrI] = 2;

    let af = alloc(16usize) as f64*;
    af[0] = 1.25; af[1] = 9.5;
    r.arrF64Ptrs[fArrF] = af as usize;
    r.arrLens[fArrF] = 2;

    let enc = new ByteBuffer(128);
    if (!bcEncode(s, r, enc)) return 1;

    let dec = bcDecode(s, enc.data as usize, enc.len as i32);
    if (!dec.ok) return 2;
    if (dec.i64Vals[fU8] != 2i64 || dec.i64Vals[fU16] != 0x1234i64) return 3;
    if (dec.i64Vals[fI32] != -42i64) return 4;
    if (absF64(dec.f64Vals[fF32] - 3.5) > 1e-6) return 5;
    if (absF64(dec.f64Vals[fF64] - (-12.75)) > 1e-12) return 6;
    if (dec.i64Vals[fBf] != 0x0ai64) return 7;
    if (!bytesSliceEqual(dec.strPtrs[fStr], dec.strLens[fStr] as usize, hi as usize, 2usize)) return 8;
    let dai = dec.arrI32Ptrs[fArrI] as i32*;
    if (dai[0] != 100 || dai[1] != -200) return 9;
    let daf = dec.arrF64Ptrs[fArrF] as f64*;
    if (absF64(daf[0] - 1.25) > 1e-12 || absF64(daf[1] - 9.5) > 1e-12) return 10;

    // O(1) trajectory window seek (LE packed f64 table: 3 rows x 2 cols)
    let tbl = new ByteBuffer(64);
    tbl.writeU32(0); // 4-byte header
    tbl.writeF64(1.0); tbl.writeF64(10.0);
    tbl.writeF64(2.0); tbl.writeF64(20.0);
    tbl.writeF64(3.0); tbl.writeF64(30.0);
    let win = alloc(32usize) as f64*;
    let got: i32 = bcDecodeWindowF64(tbl.data as usize, tbl.len as i32, 4, 2, 1, 2, BC_LE, win);
    if (got != 2) return 11;
    if (absF64(win[0] - 2.0) > 1e-12 || absF64(win[3] - 30.0) > 1e-12) return 12;
  }
  return 0;
}

export function test_xml_codec_and_adapter(): i32 {
  unsafe {
    let xmlSrc = "<model name=\"pendulum\"><mass value=\"2.5\"/></model>" as u8*;
    let xmlLen: i32 = cStringLength(xmlSrc as usize) as i32;

    // Stream scan
    let evs = xmlEventStreamNew(16);
    let evCnt: i32 = xmlStreamScan(xmlSrc as usize, xmlLen, evs);
    if (evCnt != 3) return 1;
    if (evs.kind[0] != XML_EV_START_ELEMENT) return 2;

    // DOM parse + lookup
    let doc = xmlNewDoc(xmlSrc as usize, xmlLen);
    let rootId: i32 = xmlParse(doc);
    if (rootId < 0 || doc.errorCount != 0) return 3;
    let massId: i32 = xmlFindChild(doc, rootId, "mass" as usize, 4);
    if (massId < 0) return 4;
    if (xmlAttrGet(doc, massId, "value" as usize, 5) < 0) return 5;

    // Entity encode / decode round-trip
    let raw = "a < b & \"c\"" as u8*;
    let encBuf = new ByteBuffer(64);
    xmlEncodeAttr(raw as usize, 11, 34, encBuf);
    if (!bufEqLit(encBuf, "a &lt; b &amp; &quot;c&quot;" as u8*)) return 6;
    let decBuf = new ByteBuffer(64);
    xmlDecodeEntities(encBuf.data as usize, encBuf.len as i32, decBuf);
    if (!bufEqLit(decBuf, raw)) return 7;

    // XML -> unparseTx attribute edit & tag rename
    let sess = unparseSessionNew(xmlSrc as usize, xmlLen);
    let tx = unparseTxBegin(sess);
    if (!xmlAdaptAttrEdit(tx, doc, rootId, "name" as usize, 4, "spring" as usize, 6)) return 8;
    if (!xmlAdaptTagRename(tx, doc, rootId, "sys" as usize, 3)) return 9;
    if (unparseTxCommit(tx) != 3) return 10;
    let patched = new ByteBuffer(128);
    unparseSessionEmit(sess, patched);
    if (!bufEqLit(patched, "<sys name=\"spring\"><mass value=\"2.5\"/></sys>" as u8*)) return 11;

    // XML -> CstArena adapter
    let outRoot = alloc(4usize) as i32*;
    let cstArena = xmlDocToCstArena(doc, outRoot);
    if (cstArena.nodeCount < 4) return 12;

    // XML Schema validation
    let sch = xmlLangSchemaNew("model" as usize, 5);
    let mEs: i32 = xmlElemSchemaAdd(sch, "model" as usize, 5);
    xmlElemSchemaAddChild(sch, mEs, "mass" as usize, 4, XML_CARD_ONE);
    let massEs: i32 = xmlElemSchemaAdd(sch, "mass" as usize, 4);
    xmlElemSchemaAddAttr(sch, massEs, "value" as usize, 5, XML_ATTR_NUMBER, 1);
    if (xmlValidateDocAgainstSchema(doc, sch) != 0) return 13;
  }
  return 0;
}
