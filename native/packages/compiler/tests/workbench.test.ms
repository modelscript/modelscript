// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end tests for Wave 3A Language Workbench Core:
//   - Grammar composition (`compose.ms`) + reusable fragments (`shared-grammars.ms`)
//   - TBLB v2 validation, TLV section extraction/replacement, runtime hot-patch, & WASM section patch (`table-patcher.ms`)
//   - Declarative 20 B relative-span `CstArena` -> `WorkspaceIndex` auto-indexer (`cst-indexer.ms`)
//   - Generic grammar-driven LSP host (`lsp-host.ms`) serving diagnostics, outline, hover, semantic tokens, & completions.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { CstArena, cstNodeSetFieldId } from "../src/parse/cst";
import { DslLexer, LEX_IDENT, LEX_KW_BASE, LEX_OP_BASE, Token } from "../src/parse/lexer";
import {
  TBLB_TAG_CORE,
  TBLB_TAG_LEXT,
  TBLB_TAG_LSPT,
  TBLB_TAG_SEMT,
  TBLB_TAG_SYMN,
} from "../src/parse/table-codec";
import { loadEmbeddedMirTblb } from "../gen/mir-tblb";
import { loadEmbeddedModelscriptTblb } from "../gen/modelscript-tblb";
import { queryNew } from "@modelscript/query/query";
import {
  WS_DOMAIN_MS,
  wsGetSymbolById,
  wsNew,
  wsResolvePolyglotSymbol,
  wsSymbolCount,
} from "@modelscript/query/workspace-index";
import {
  WB_COMPOSE_EXTEND_ALT,
  WB_COMPOSE_OVERRIDE,
  WB_COMPOSE_PREFIX_MERGE,
  wbApplyTokensToLexer,
  wbComposeGrammars,
  wbGrammarConflictCount,
  wbGrammarFindRuleByName,
  wbGrammarRuleCount,
} from "../src/workbench/compose";
import {
  wbBuildCardDeckGrammar,
  wbBuildExprBlockGrammar,
  wbBuildIniGrammar,
  wbBuildJsonGrammar,
  wbBuildXmlGrammar,
} from "../src/workbench/shared-grammars";
import {
  WB_TBLB_ERR_BAD_MAGIC,
  WB_TBLB_ERR_BAD_VERSION,
  WB_TBLB_ERR_MISSING_CORE,
  WB_TBLB_ERR_OVERLAP,
  WB_TBLB_ERR_TRUNCATED,
  WB_TBLB_OK,
  wbAppendWasmCustomSection,
  wbExtractTblbSection,
  wbFindWasmCustomSection,
  wbListTblbSections,
  wbNewRuntimeTables,
  wbPatchTblbIntoRuntime,
  wbPatchWasmDataSection,
  wbReplaceTblbSection,
  wbValidateTblb,
} from "../src/workbench/table-patcher";
import {
  wbCstCollectOutline,
  wbCstIndexRootIntoWorkspace,
  wbCstSchemaAddDecl,
  wbCstSchemaFromTblb,
  wbCstSchemaNew,
} from "../src/workbench/cst-indexer";
import {
  WB_LSP_REQ_COMPLETIONS,
  WB_LSP_REQ_DIAGNOSTICS,
  WB_LSP_REQ_DID_CLOSE,
  WB_LSP_REQ_DID_OPEN,
  WB_LSP_REQ_HOVER,
  WB_LSP_REQ_OUTLINE,
  WB_LSP_REQ_SEMANTIC_TOKENS,
  wbLspHostDiagCount,
  wbLspHostFindSymbol,
  wbLspHostHandleDocument,
  wbLspHostHotSwapTblb,
  wbLspHostNewFromTblb,
  wbLspHostRegisterLintRule,
  wbLspHostStepLints,
  wbLspHostSymbolCount,
  wbLspHostSyntaxErrorCount,
} from "../src/workbench/lsp-host";

function strContains(hay: String, needle: String): bool {
  if (needle.len <= 0) return true;
  if (hay.len < needle.len) return false;
  let limit = hay.len - needle.len;
  for (let i: isize = 0; i <= limit; i += 1) {
    if (bytesSliceEqual((hay.data as usize) + (i as usize), needle.len as usize, needle.data as usize, needle.len as usize)) {
      return true;
    }
  }
  return false;
}

function writeLeU32(p: usize, off: i32, val: i32): void {
  unsafe {
    let b = p as u8*;
    b[off] = (val & 255) as u8;
    b[off + 1] = ((val >> 8) & 255) as u8;
    b[off + 2] = ((val >> 16) & 255) as u8;
    b[off + 3] = ((val >> 24) & 255) as u8;
  }
}

export function test_grammar_composition_and_shared_fragments(): i32 {
  let exprG = wbBuildExprBlockGrammar();
  let jsonG = wbBuildJsonGrammar();
  let xmlG = wbBuildXmlGrammar();
  let iniG = wbBuildIniGrammar();
  let cardG = wbBuildCardDeckGrammar();

  let baseCount = wbGrammarRuleCount(exprG);
  let jsonCount = wbGrammarRuleCount(jsonG);
  if (baseCount < 6 || jsonCount < 5) return 1;
  if (wbGrammarRuleCount(xmlG) < 4) return 2;
  if (wbGrammarRuleCount(iniG) < 4) return 3;
  if (wbGrammarRuleCount(cardG) < 4) return 4;

  // Both start at ruleId 0 -> conflict count must be > 0 before prefix merge
  let conflicts = wbGrammarConflictCount(exprG, jsonG);
  if (conflicts < 3) return 5;

  let merged = wbComposeGrammars(exprG, jsonG, WB_COMPOSE_PREFIX_MERGE, "json");
  if (merged.rulesAdded != jsonCount) return 6;
  if (merged.ruleIdOffset <= 0 || merged.cstKindOffset <= 0) return 7;
  if (wbGrammarRuleCount(exprG) != baseCount + jsonCount) return 8;

  // Namespaced rules must exist without colliding with base rules
  let jsonObjRule = wbGrammarFindRuleByName(exprG, "json_object");
  let baseExprRule = wbGrammarFindRuleByName(exprG, "expr");
  if (jsonObjRule < merged.ruleIdOffset) return 9;
  if (baseExprRule < 0 || baseExprRule >= merged.ruleIdOffset) return 10;

  // Tokens from both grammars should work on DslLexer
  let lex = new DslLexer(0, 0);
  let tokApplied = wbApplyTokensToLexer(exprG, lex);
  if (tokApplied < 10) return 11;
  let sample: String = "let x = true == false";
  lex.resetForSource(sample.data as usize, sample.len as i32);
  let nTok = lex.tokenize();
  if (nTok < 5) return 12;
  let t0Kind = 0;
  unsafe { t0Kind = (lex.tokenAt(0) as Token).kind; }
  if (t0Kind != LEX_KW_BASE + 6) return 13; // "let"

  // Verify EXTEND_ALT and OVERRIDE modes
  let extRes = wbComposeGrammars(iniG, cardG, WB_COMPOSE_EXTEND_ALT, "card");
  if (extRes.rulesExtended <= 0) return 14;
  let ovrRes = wbComposeGrammars(xmlG, cardG, WB_COMPOSE_OVERRIDE, "card");
  if (ovrRes.rulesOverridden <= 0) return 15;

  return 0;
}

export function test_tblb_v2_validation_extract_replace_and_hotpatch(): i32 {
  let msLenBox: i32*;
  let mirLenBox: i32*;
  unsafe {
    msLenBox = alloc(4) as i32*;
    mirLenBox = alloc(4) as i32*;
  }
  let msPtr = loadEmbeddedModelscriptTblb(msLenBox);
  let mirPtr = loadEmbeddedMirTblb(mirLenBox);
  let msLen = 0;
  let mirLen = 0;
  unsafe {
    msLen = msLenBox[0];
    mirLen = mirLenBox[0];
  }
  if (msPtr == 0 || msLen < 128) return 1;
  if (mirPtr == 0 || mirLen < 128) return 2;

  // Valid TBLB v2 blobs
  if (wbValidateTblb(msPtr, msLen) != WB_TBLB_OK) return 3;
  if (wbValidateTblb(mirPtr, mirLen) != WB_TBLB_OK) return 4;

  // Negative validation cases
  if (wbValidateTblb(msPtr, 4) != WB_TBLB_ERR_TRUNCATED) return 5;
  let badMagic = alloc(32);
  writeLeU32(badMagic, 0, 0x12345678);
  writeLeU32(badMagic, 4, 2);
  writeLeU32(badMagic, 8, 0);
  if (wbValidateTblb(badMagic, 32) != WB_TBLB_ERR_BAD_MAGIC) return 6;

  let badVer = alloc(32);
  writeLeU32(badVer, 0, 0x54424C42);
  writeLeU32(badVer, 4, 99);
  writeLeU32(badVer, 8, 1);
  if (wbValidateTblb(badVer, 32) != WB_TBLB_ERR_BAD_VERSION) return 7;

  let noCore = alloc(64);
  writeLeU32(noCore, 0, 0x54424C42);
  writeLeU32(noCore, 4, 2);
  writeLeU32(noCore, 8, 1);
  writeLeU32(noCore, 12, TBLB_TAG_LEXT);
  writeLeU32(noCore, 16, 24);
  writeLeU32(noCore, 20, 8);
  if (wbValidateTblb(noCore, 64) != WB_TBLB_ERR_MISSING_CORE) return 8;

  let overlap = alloc(64);
  writeLeU32(overlap, 0, 0x54424C42);
  writeLeU32(overlap, 4, 2);
  writeLeU32(overlap, 8, 2);
  writeLeU32(overlap, 12, TBLB_TAG_CORE);
  writeLeU32(overlap, 16, 36);
  writeLeU32(overlap, 20, 16);
  writeLeU32(overlap, 24, TBLB_TAG_LEXT);
  writeLeU32(overlap, 28, 44);
  writeLeU32(overlap, 32, 16);
  if (wbValidateTblb(overlap, 64) != WB_TBLB_ERR_OVERLAP) return 9;

  // Section enumeration & extraction
  let tagsOut: i32*;
  let offsOut: i32*;
  let lensOut: i32*;
  let secPtrOut: usize*;
  let secLenOut: i32*;
  unsafe {
    tagsOut = alloc(64) as i32*;
    offsOut = alloc(64) as i32*;
    lensOut = alloc(64) as i32*;
    secPtrOut = alloc(8) as usize*;
    secLenOut = alloc(4) as i32*;
  }
  let secCount = wbListTblbSections(msPtr, msLen, tagsOut, offsOut, lensOut, 16);
  if (secCount < 4) return 10;
  if (!wbExtractTblbSection(msPtr, msLen, TBLB_TAG_CORE, secPtrOut, secLenOut)) return 11;
  if (!wbExtractTblbSection(msPtr, msLen, TBLB_TAG_LSPT, secPtrOut, secLenOut)) return 12;
  if (!wbExtractTblbSection(msPtr, msLen, TBLB_TAG_SEMT, secPtrOut, secLenOut)) return 13;
  if (!wbExtractTblbSection(msPtr, msLen, TBLB_TAG_SYMN, secPtrOut, secLenOut)) return 14;

  // Replace/append custom TLV section and verify round-trip
  let customTag: i32 = 0x54534554; // "TEST"
  let customPayload: String = "wb-hotpatch-payload";
  let patchedBuf = new ByteBuffer((msLen + 128) as isize);
  let patchedLen = wbReplaceTblbSection(
    msPtr,
    msLen,
    customTag,
    customPayload.data as usize,
    customPayload.len as i32,
    patchedBuf
  );
  if (patchedLen <= msLen) return 15;
  if (wbValidateTblb(patchedBuf.data as usize, patchedLen) != WB_TBLB_OK) return 16;
  if (!wbExtractTblbSection(patchedBuf.data as usize, patchedLen, customTag, secPtrOut, secLenOut)) return 17;
  let extPtr: usize = 0;
  let extLen = 0;
  unsafe {
    extPtr = secPtrOut[0];
    extLen = secLenOut[0];
  }
  if (!bytesSliceEqual(extPtr, extLen as usize, customPayload.data as usize, customPayload.len as usize)) return 18;

  // Runtime hot-patch: load modelscript -> fail bad blob cleanly -> swap to mir
  let rt = wbNewRuntimeTables();
  let g1 = wbPatchTblbIntoRuntime(rt, msPtr, msLen);
  if (g1 != 1 || rt.tblPtr == 0 || rt.lsptTblPtr == 0) return 19;
  let oldTbl = rt.tblPtr;
  let badRes = wbPatchTblbIntoRuntime(rt, badMagic, 32);
  if (badRes >= 0 || rt.generation != 1 || rt.tblPtr != oldTbl) return 20;
  let g2 = wbPatchTblbIntoRuntime(rt, mirPtr, mirLen);
  if (g2 != 2 || rt.tblPtr == oldTbl) return 21;

  // WASM custom & data section patching
  let minWasm = alloc(8);
  unsafe {
    let wb = minWasm as u8*;
    wb[0] = 0u8; wb[1] = 97u8; wb[2] = 115u8; wb[3] = 109u8;
    wb[4] = 1u8; wb[5] = 0u8; wb[6] = 0u8; wb[7] = 0u8;
  }
  let secName: String = "tblb";
  let wasmCustomOut = new ByteBuffer(256);
  let wLen = wbAppendWasmCustomSection(
    minWasm,
    8,
    secName.data as usize,
    secName.len as i32,
    customPayload.data as usize,
    customPayload.len as i32,
    wasmCustomOut
  );
  if (wLen <= 8) return 22;
  let cOffBox: i32*;
  let cLenBox: i32*;
  unsafe {
    cOffBox = alloc(4) as i32*;
    cLenBox = alloc(4) as i32*;
  }
  if (!wbFindWasmCustomSection(wasmCustomOut.data as usize, wLen, secName.data as usize, secName.len as i32, cOffBox, cLenBox)) return 23;
  let cOff = 0;
  let cLen = 0;
  unsafe { cOff = cOffBox[0]; cLen = cLenBox[0]; }
  if (cLen != (customPayload.len as i32)) return 24;
  if (!bytesSliceEqual((wasmCustomOut.data as usize) + (cOff as usize), cLen as usize, customPayload.data as usize, customPayload.len as usize)) return 25;

  let wasmDataOut = new ByteBuffer(256);
  let wdLen = wbPatchWasmDataSection(minWasm, 8, 65536, customPayload.data as usize, customPayload.len as i32, wasmDataOut);
  if (wdLen <= 8) return 26;

  return 0;
}

export function test_cst_indexer_relative_span_and_lspt(): i32 {
  // Hand-build a 20 B relative-span CstArena matching:
  // "struct Outer { fn inner() {} }"
  //  012345678901234567890123456789
  let src: String = "struct Outer { fn inner() {} }";
  let arena = new CstArena(src.data as usize, src.len as i32, 32);
  let KIND_ROOT: i32 = 1;
  let KIND_STRUCT: i32 = 10;
  let KIND_FN: i32 = 11;

  let root = arena.newNode(KIND_ROOT, 0, src.len as i32);
  let outer = arena.newNode(KIND_STRUCT, 0, 30);
  let outerName = arena.newNode(LEX_IDENT, 7, 12); // "Outer"
  cstNodeSetFieldId(arena.nodePtr(outerName), 1);

  let inner = arena.newNode(KIND_FN, 15, 28);
  let innerName = arena.newNode(LEX_IDENT, 18, 23); // "inner"
  cstNodeSetFieldId(arena.nodePtr(innerName), 1);

  arena.addChild(inner, innerName);
  arena.addChild(outer, outerName);
  arena.addChild(outer, inner);
  arena.addChild(root, outer);

  let schema = wbCstSchemaNew(8);
  wbCstSchemaAddDecl(schema, KIND_STRUCT, 23, 1); // LSP SymbolKind.Struct
  wbCstSchemaAddDecl(schema, KIND_FN, 12, 1);     // LSP SymbolKind.Function

  let qdb = queryNew(65536);
  let ws = wsNew(qdb as usize, 8192);
  let indexed = wbCstIndexRootIntoWorkspace(arena, root, schema, ws, 1, WS_DOMAIN_MS);
  if (indexed != 2) return 1;
  if (wsSymbolCount(ws) != 2) return 2;

  let outerNameS: String = "Outer";
  let innerFqnS: String = "Outer.inner";
  let outerId = wsResolvePolyglotSymbol(ws, outerNameS.data as usize, outerNameS.len as i32, WS_DOMAIN_MS);
  let innerId = wsResolvePolyglotSymbol(ws, innerFqnS.data as usize, innerFqnS.len as i32, WS_DOMAIN_MS);
  if (outerId <= 0 || innerId <= 0) return 3;

  let outerSym = wsGetSymbolById(ws, outerId);
  let innerSym = wsGetSymbolById(ws, innerId);
  if (outerSym.startOffset != 0 || outerSym.endOffset != 30) return 4;
  if (innerSym.startOffset != 15 || innerSym.endOffset != 28) return 5;
  if (innerSym.parentId != outerId) return 6;

  // Outline JSON check
  let out = new ByteBuffer(256);
  let outlineCnt = wbCstCollectOutline(arena, root, schema, out);
  if (outlineCnt != 2) return 7;
  let outlineStr = out.toView();
  if (!strContains(outlineStr, "\"Outer\"")) return 8;
  if (!strContains(outlineStr, "\"inner\"")) return 9;

  // Real TBLB v2 LSPT `@symbol` metadata schema decode
  let msLenBox: i32*;
  unsafe { msLenBox = alloc(4) as i32*; }
  let msPtr = loadEmbeddedModelscriptTblb(msLenBox);
  let msLen = 0;
  unsafe { msLen = msLenBox[0]; }
  let lsptSchema = wbCstSchemaFromTblb(String.new(msPtr, msLen as isize), LEX_IDENT);
  if (lsptSchema.count <= 0) return 10;

  return 0;
}

export function test_lsp_host_end_to_end(): i32 {
  let msLenBox: i32*;
  let mirLenBox: i32*;
  unsafe {
    msLenBox = alloc(4) as i32*;
    mirLenBox = alloc(4) as i32*;
  }
  let msPtr = loadEmbeddedModelscriptTblb(msLenBox);
  let mirPtr = loadEmbeddedMirTblb(mirLenBox);
  let msLen = 0;
  let mirLen = 0;
  unsafe {
    msLen = msLenBox[0];
    mirLen = mirLenBox[0];
  }

  let host = wbLspHostNewFromTblb(msPtr, msLen, WS_DOMAIN_MS, LEX_IDENT);
  if ((host as usize) == 0) return 1;
  if (host.schema.count <= 0) return 2;

  let validSrc: String = "export function add(a: i32, b: i32): i32 { return a + b; }\n";
  let diagBuf = new ByteBuffer(256);
  let dCnt = wbLspHostHandleDocument(host, WB_LSP_REQ_DID_OPEN, 1, validSrc, 0, diagBuf);
  if (dCnt != 0 || wbLspHostSyntaxErrorCount(host, 1) != 0) return 3;
  if (!strContains(diagBuf.toView(), "[]")) return 4;

  // Outline JSON
  let outlineBuf = new ByteBuffer(256);
  let oCnt = wbLspHostHandleDocument(host, WB_LSP_REQ_OUTLINE, 1, "", 0, outlineBuf);
  let outlineStr = outlineBuf.toView();
  if (oCnt < 1 || !strContains(outlineStr, "\"add\"")) return 5;
  if (wbLspHostSymbolCount(host) < 1) return 6;
  if (wbLspHostFindSymbol(host, "add") <= 0) return 7;

  // Hover on "add" (byte 17)
  let hoverBuf = new ByteBuffer(256);
  let hOk = wbLspHostHandleDocument(host, WB_LSP_REQ_HOVER, 1, "", 17, hoverBuf);
  if (hOk != 1 || !strContains(hoverBuf.toView(), "add")) return 8;

  // Semantic tokens from TBLB SEMT section
  let semBuf = new ByteBuffer(512);
  let sCnt = wbLspHostHandleDocument(host, WB_LSP_REQ_SEMANTIC_TOKENS, 1, "", 0, semBuf);
  if (sCnt <= 0 || !strContains(semBuf.toView(), "\"data\":[")) return 9;

  // Completions with prefix "ret" (cursor at byte 46 inside "return")
  let compBuf = new ByteBuffer(512);
  let cCnt = wbLspHostHandleDocument(host, WB_LSP_REQ_COMPLETIONS, 1, "", 46, compBuf);
  if (cCnt <= 0 || !strContains(compBuf.toView(), "\"return\"")) return 10;

  // Incremental lint stepping
  wbLspHostRegisterLintRule(host, 1);
  let stepped = wbLspHostStepLints(host, 16);
  if (stepped < 1) return 11;

  // Syntax error diagnostics
  let brokenSrc: String = "export function broken( { return ;";
  let errBuf = new ByteBuffer(512);
  wbLspHostHandleDocument(host, WB_LSP_REQ_DID_OPEN, 2, brokenSrc, 0, errBuf);
  if (wbLspHostSyntaxErrorCount(host, 2) <= 0 || wbLspHostDiagCount(host) <= 0) return 12;
  if (!strContains(errBuf.toView(), "\"range\"")) return 13;

  // Close files
  wbLspHostHandleDocument(host, WB_LSP_REQ_DID_CLOSE, 1, "", 0, errBuf);
  wbLspHostHandleDocument(host, WB_LSP_REQ_DID_CLOSE, 2, "", 0, errBuf);
  if (wbLspHostSymbolCount(host) != 0) return 14;

  // Hot-swap live LSP host from ModelScript TBLB v2 to MIR TBLB v2 (zero recompilation!)
  let gen2 = wbLspHostHotSwapTblb(host, mirPtr, mirLen);
  if (gen2 != 2) return 15;
  let diagBuf2 = new ByteBuffer(128);
  let diagOut2 = new ByteBuffer(128);
  let mirSrc: String = "ir mir module\n";
  wbLspHostHandleDocument(host, WB_LSP_REQ_DID_OPEN, 3, mirSrc, 0, diagBuf2);
  wbLspHostHandleDocument(host, WB_LSP_REQ_DIAGNOSTICS, 3, "", 0, diagOut2);

  return 0;
}

export function main(): i32 {
  arenaInit(64);
  let r1 = test_grammar_composition_and_shared_fragments();
  if (r1 != 0) return 100 + r1;
  let r2 = test_tblb_v2_validation_extract_replace_and_hotpatch();
  if (r2 != 0) return 200 + r2;
  let r3 = test_cst_indexer_relative_span_and_lspt();
  if (r3 != 0) return 300 + r3;
  let r4 = test_lsp_host_end_to_end();
  if (r4 != 0) return 400 + r4;
  return 0;
}
