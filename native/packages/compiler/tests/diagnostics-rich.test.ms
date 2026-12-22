// SPDX-License-Identifier: AGPL-3.0-or-later
// Tests for Wave 12A rich diagnostics: multi-error accumulation, --fail-fast,
// stable MSP0xxx/MSE0xxx error codes, Levenshtein suggestions, rich JSON schema,
// and `msc explain <code>`.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind, newNode } from "../src/ir/ast";
import {
  DIAG_FORMAT_JSON,
  DIAG_FORMAT_SARIF,
  DIAG_FORMAT_TEXT,
  diagAttachCode,
  diagAttachFix,
  diagAttachHelp,
  diagAttachRelated,
  diagClearRecords,
  diagErrorAtFileId,
  diagErrorCount,
  diagErrorWithMeta,
  diagFormatStructuredToBuffer,
  diagRecordCount,
  diagRecordFixCount,
  diagRecordGetCode,
  diagRecordGetHelp,
  diagRecordRelatedCount,
  diagRegisterFile,
  diagReset,
  diagSetFormat,
} from "../src/diag";
import {
  CheckError,
  MAX_ACCUMULATED_ERRORS,
  PARSE_ERR_INVALID_LITERAL,
  PARSE_ERR_LIMIT,
  PARSE_ERR_MISSING_CLOSER,
  PARSE_ERR_UNEXPECTED_TOKEN,
  checkErrorCode,
  checkErrorCodeString,
  diagHintDidYouMean,
  editDistance,
  getAccumulateErrors,
  getFailFast,
  parseErrorCodeString,
  reportParseErrorCode,
  setAccumulateErrors,
  setCheckerExitOnError,
  setFailFast,
  suggestClosestName,
} from "../src/check/diag";
import { explainCodeToBuffer } from "../src/diag-explain";

function contains(hay: String, needle: String): bool {
  if (!hay.isValid() || !needle.isValid()) return false;
  if (needle.len <= 0) return true;
  if (hay.len < needle.len) return false;
  let limit = hay.len - needle.len;
  unsafe {
    for (let i: isize = 0; i <= limit; i += 1) {
      let ok = true;
      for (let j: isize = 0; j < needle.len; j += 1) {
        if (hay.data[i + j] != needle.data[j]) {
          ok = false;
          break;
        }
      }
      if (ok) return true;
    }
  }
  return false;
}

function makeDummyIdent(fileId: i32, line: i32, col: i32, name: String): AstNode {
  let n = newNode(NodeKind.Ident, line, col);
  n.fileId = fileId;
  n.namePtr = name.data as usize;
  n.nameLen = name.len as i32;
  return n;
}

function testAccumulationAndCap(): i32 {
  diagReset();
  diagClearRecords();
  diagSetFormat(DIAG_FORMAT_JSON);
  setCheckerExitOnError(false);

  // Default mode accumulates errors without failing fast.
  if (!getAccumulateErrors()) return 1;
  if (getFailFast()) return 2;

  let fid = diagRegisterFile("accum.ms");
  let n1 = makeDummyIdent(fid, 1, 1, "foo");
  let n2 = makeDummyIdent(fid, 2, 1, "bar");
  checkErrorCode(n1, CheckError.UndefinedIdent, 0, 0);
  checkErrorCode(n2, CheckError.UndefinedFn, 0, 0);
  if (diagErrorCount() != 2) return 3;
  if (diagRecordCount() != 2) return 4;
  if (!diagRecordGetCode(0).equals(String.fromCString("MSE0002" as usize))) return 5;
  if (!diagRecordGetCode(1).equals(String.fromCString("MSE0003" as usize))) return 6;

  // Test cap at MAX_ACCUMULATED_ERRORS (50) with single suppression note.
  diagReset();
  diagClearRecords();
  for (let i: i32 = 0; i < MAX_ACCUMULATED_ERRORS + 15; i += 1) {
    let nd = makeDummyIdent(fid, i + 1, 1, "dup");
    checkErrorCode(nd, CheckError.UndefinedIdent, 0, 0);
  }
  if (diagErrorCount() != MAX_ACCUMULATED_ERRORS) return 7;
  // 50 errors + 1 note = 51 records
  if (diagRecordCount() != MAX_ACCUMULATED_ERRORS + 1) return 8;

  diagClearRecords();
  diagReset();
  diagSetFormat(DIAG_FORMAT_TEXT);
  return 0;
}

function testFailFastToggle(): i32 {
  setFailFast(true);
  if (!getFailFast()) return 1;
  if (getAccumulateErrors()) return 2;

  // setAccumulateErrors(1) must not silently override --fail-fast.
  setAccumulateErrors(1);
  if (getAccumulateErrors()) return 3;

  // Disabling fail-fast restores accumulation.
  setFailFast(false);
  if (getFailFast()) return 4;
  if (!getAccumulateErrors()) return 5;
  return 0;
}

function testErrorCodeMappings(): i32 {
  if (!checkErrorCodeString(CheckError.Unknown).equals(String.fromCString("MSE0000" as usize))) return 1;
  if (!checkErrorCodeString(CheckError.UnknownType).equals(String.fromCString("MSE0001" as usize))) return 2;
  if (!checkErrorCodeString(CheckError.UndefinedIdent).equals(String.fromCString("MSE0002" as usize))) return 3;
  if (!checkErrorCodeString(CheckError.InvalidAlign).equals(String.fromCString("MSE0029" as usize))) return 4;
  if (!checkErrorCodeString(999).equals(String.fromCString("MSE0000" as usize))) return 5;

  if (!parseErrorCodeString(PARSE_ERR_UNEXPECTED_TOKEN).equals(String.fromCString("MSP0001" as usize))) return 6;
  if (!parseErrorCodeString(PARSE_ERR_MISSING_CLOSER).equals(String.fromCString("MSP0003" as usize))) return 7;
  if (!parseErrorCodeString(PARSE_ERR_INVALID_LITERAL).equals(String.fromCString("MSP0005" as usize))) return 8;
  if (!parseErrorCodeString(PARSE_ERR_LIMIT).equals(String.fromCString("MSP0010" as usize))) return 9;
  if (!parseErrorCodeString(999).equals(String.fromCString("MSP0000" as usize))) return 10;

  diagReset();
  diagClearRecords();
  diagSetFormat(DIAG_FORMAT_JSON);
  let fid = diagRegisterFile("parse.ms");
  reportParseErrorCode(fid, 4, 9, 4, 15, PARSE_ERR_MISSING_CLOSER, "expected ')'", "add ')' to close the group");
  if (diagRecordCount() != 1) return 11;
  if (!diagRecordGetCode(0).equals(String.fromCString("MSP0003" as usize))) return 12;
  if (!contains(diagRecordGetHelp(0), "add ')'")) return 13;

  diagClearRecords();
  diagReset();
  diagSetFormat(DIAG_FORMAT_TEXT);
  return 0;
}

function testLevenshteinSuggestions(): i32 {
  if (editDistance("count", "count") != 0) return 1;
  if (editDistance("coutn", "count") != 2) return 2;
  if (editDistance("cont", "count") != 1) return 3;
  if (editDistance("abcdef", "xyz123") <= 2) return 4;

  let c0: String = "alpha";
  let c1: String = "count";
  let c2: String = "length";
  let c3: String = "counter";
  let ptrs: usize*;
  let lens: i32*;
  unsafe {
    ptrs = alloc(32) as usize*;
    lens = alloc(16) as i32*;
    ptrs[0] = c0.data as usize; lens[0] = c0.len as i32;
    ptrs[1] = c1.data as usize; lens[1] = c1.len as i32;
    ptrs[2] = c2.data as usize; lens[2] = c2.len as i32;
    ptrs[3] = c3.data as usize; lens[3] = c3.len as i32;
  }

  let s1 = suggestClosestName("coutn", ptrs, lens, 4);
  if (!s1.equals(String.fromCString("count" as usize))) return 5;

  let s2 = suggestClosestName("lenght", ptrs, lens, 4);
  if (!s2.equals(String.fromCString("length" as usize))) return 6;

  // Exact match (distance 0) is excluded.
  let s3 = suggestClosestName("alpha", ptrs, lens, 4);
  if (s3.len != 0) return 7;

  // Distant string produces no suggestion.
  let s4 = suggestClosestName("zzzzzzz", ptrs, lens, 4);
  if (s4.len != 0) return 8;

  // diagHintDidYouMean attaches help in JSON mode.
  diagReset();
  diagClearRecords();
  diagSetFormat(DIAG_FORMAT_JSON);
  let fid = diagRegisterFile("hint.ms");
  diagErrorAtFileId(fid, 1, 1, "Undefined identifier 'coutn'");
  diagHintDidYouMean(s1);
  if (!contains(diagRecordGetHelp(0), "did you mean 'count'?")) return 9;

  diagClearRecords();
  diagReset();
  diagSetFormat(DIAG_FORMAT_TEXT);
  return 0;
}

function testJsonSchemaAndAttachments(): i32 {
  diagReset();
  diagClearRecords();
  diagSetFormat(DIAG_FORMAT_JSON);

  let fid = diagRegisterFile("schema.ms");

  // 1) Plain backward-compatible diagnostic gets empty/default rich fields.
  diagErrorAtFileId(fid, 3, 5, "plain error");

  // 2) Rich diagnostic with code, help, related, and fix-it (including quotes & backslash).
  diagErrorWithMeta(
    fid,
    7,
    2,
    7,
    9,
    "error: " as u8*,
    "unknown name 'coutn'",
    "MSE0002",
    "declare 'coutn' or rename"
  );
  diagAttachRelated(fid, 2, 5, 2, 10, "similarly named \"count\" here");
  diagAttachFix(fid, 7, 2, 7, 7, "count", "replace with 'count'");

  // 3) Post-emit attachCode / attachHelp mutates latest record.
  diagErrorAtFileId(fid, 10, 1, "manual meta");
  diagAttachCode("MSP0001");
  diagAttachHelp("remove stray token");

  if (diagRecordCount() != 3) return 1;
  if (diagRecordRelatedCount(1) != 1) return 2;
  if (diagRecordFixCount(1) != 1) return 3;

  let jb = new ByteBuffer(1024);
  diagFormatStructuredToBuffer(jb);
  let js = jb.toView();

  // Default fields on plain diagnostic.
  if (!contains(js, "\"code\":\"\"")) return 4;
  if (!contains(js, "\"help\":\"\"")) return 5;
  if (!contains(js, "\"related\":[]")) return 6;
  if (!contains(js, "\"fixes\":[]")) return 7;

  // Backward-compatible keys.
  if (!contains(js, "\"file\":\"schema.ms\"")) return 8;
  if (!contains(js, "\"line\":7")) return 9;
  if (!contains(js, "\"col\":2")) return 10;
  if (!contains(js, "\"endLine\":7")) return 11;
  if (!contains(js, "\"endCol\":9")) return 12;
  if (!contains(js, "\"severity\":\"error\"")) return 13;
  if (!contains(js, "\"message\":\"unknown name 'coutn'\"")) return 14;

  // Rich fields and JSON escaping.
  if (!contains(js, "\"code\":\"MSE0002\"")) return 15;
  if (!contains(js, "\"help\":\"declare 'coutn' or rename\"")) return 16;
  if (!contains(js, "\"message\":\"similarly named \\\"count\\\" here\"")) return 17;
  if (!contains(js, "\"replacement\":\"count\"")) return 18;
  if (!contains(js, "\"title\":\"replace with 'count'\"")) return 19;
  if (!contains(js, "\"code\":\"MSP0001\"")) return 20;
  if (!contains(js, "\"help\":\"remove stray token\"")) return 21;

  // SARIF includes ruleId when code is attached.
  diagSetFormat(DIAG_FORMAT_SARIF);
  let sb = new ByteBuffer(1024);
  diagFormatStructuredToBuffer(sb);
  let ss = sb.toView();
  if (!contains(ss, "\"ruleId\":\"MSE0002\"")) return 22;

  diagClearRecords();
  diagReset();
  diagSetFormat(DIAG_FORMAT_TEXT);
  return 0;
}

function checkExplainKnown(code: String): bool {
  let b = new ByteBuffer(512);
  let rc = explainCodeToBuffer(code, b);
  if (rc != 0) return false;
  let txt = b.toView();
  if (!contains(txt, "Before:")) return false;
  if (!contains(txt, "After:")) return false;
  return true;
}

function testExplainCodes(): i32 {
  // Parse codes MSP0000..MSP0010
  for (let i: i32 = 0; i <= 10; i += 1) {
    if (!checkExplainKnown(parseErrorCodeString(i))) return 100 + i;
  }
  // Semantic codes MSE0000..MSE0029
  for (let i: i32 = 0; i <= 29; i += 1) {
    if (!checkExplainKnown(checkErrorCodeString(i))) return 200 + i;
  }
  // Lint codes MSW001..MSW018
  if (!checkExplainKnown("MSW001")) return 301;
  if (!checkExplainKnown("MSW002")) return 302;
  if (!checkExplainKnown("MSW003")) return 303;
  if (!checkExplainKnown("MSW004")) return 304;
  if (!checkExplainKnown("MSW005")) return 305;
  if (!checkExplainKnown("MSW006")) return 306;
  if (!checkExplainKnown("MSW007")) return 307;
  if (!checkExplainKnown("MSW008")) return 308;
  if (!checkExplainKnown("MSW009")) return 309;
  if (!checkExplainKnown("MSW010")) return 310;
  if (!checkExplainKnown("MSW011")) return 311;
  if (!checkExplainKnown("MSW012")) return 312;
  if (!checkExplainKnown("MSW013")) return 313;
  if (!checkExplainKnown("MSW014")) return 314;
  if (!checkExplainKnown("MSW015")) return 315;
  if (!checkExplainKnown("MSW016")) return 316;
  if (!checkExplainKnown("MSW017")) return 317;
  if (!checkExplainKnown("MSW018")) return 318;

  // Case-insensitive lookup.
  if (!checkExplainKnown("mse0002")) return 401;
  if (!checkExplainKnown("msp0003")) return 402;
  if (!checkExplainKnown("msw014")) return 403;

  // Unknown codes return 1 with valid prefixes listed.
  let ub = new ByteBuffer(256);
  if (explainCodeToBuffer("MSX999", ub) != 1) return 501;
  let ut = ub.toView();
  if (!contains(ut, "MSP0000-MSP0010")) return 502;
  if (!contains(ut, "MSE0000-MSE0029")) return 503;
  if (!contains(ut, "MSW001-MSW018")) return 504;

  let ub2 = new ByteBuffer(256);
  if (explainCodeToBuffer("", ub2) != 1) return 505;
  return 0;
}

export function main(): i32 {
  arenaInit(16);
  let r1 = testAccumulationAndCap();
  if (r1 != 0) return 10 + r1;
  let r2 = testFailFastToggle();
  if (r2 != 0) return 30 + r2;
  let r3 = testErrorCodeMappings();
  if (r3 != 0) return 50 + r3;
  let r4 = testLevenshteinSuggestions();
  if (r4 != 0) return 70 + r4;
  let r5 = testJsonSchemaAndAttachments();
  if (r5 != 0) return 100 + r5;
  let r6 = testExplainCodes();
  if (r6 != 0) return 1000 + r6;
  return 0;
}
