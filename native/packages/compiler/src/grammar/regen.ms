// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript grammar artifact generator (`make regen-grammar`).
// Emits:
//   - packages/compiler/gen/stage0-grammar.ms
//   - packages/compiler/gen/modelscript.tblb (TBLB v2 TLV + comb compression)
//   - packages/compiler/gen/modelscript-tblb.ms (embedded base64 chunks)
//   - packages/compiler/gen/cst-kinds.ms
//   - editors/vscode/syntaxes/modelscript.tmLanguage.json
// Flags:
//   --strict-conflicts      Fail (exit 7) if undeclared conflicts or budget overflow exist
//   --print-conflicts       Print itemized conflict report even without --strict-conflicts
//   --out-tblb=<path>       Override TBLB output path
//   --out-embedded=<path>   Override embedded `.ms` output path
//   --out-stage0=<path>     Override stage0-grammar.ms output path
//   --out-cst-kinds=<path>  Override cst-kinds.ms output path
//   --out-textmate=<path>   Override TextMate grammar output path
//   --no-stage0             Skip writing stage0-grammar.ms
//   --no-cst-kinds          Skip writing cst-kinds.ms
//   --no-embedded           Skip writing modelscript-tblb.ms
//   --no-textmate           Skip writing modelscript.tmLanguage.json
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { printError, print } from "@modelscript/std/sys/bootstrap/io";
import { argumentCount, getArgument } from "@modelscript/std/sys/bootstrap/sys";
import { readFile, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  GlrLsptCompKw,
  GlrLsptTable,
  GlrSymNameEntry,
  glrLoadTablesBlobLspt,
  glrLoadTablesBlobSymNames,
} from "../parse/table-codec";
import {
  emitEmbeddedTblbMs,
  emitLanguageCstKindsMs,
  emitLanguageTablesBlobEx,
  TblbEmitStats,
} from "./emit-tables";
import { emitStage0Impl } from "./language";
import "./modelscript";

function argEquals(argPtr: usize, argLen: i32, lit: usize, litLen: i32): bool {
  return bytesSliceEqual(argPtr, argLen, lit, litLen);
}

function argStartsWith(argPtr: usize, argLen: i32, pfx: usize, pfxLen: i32): bool {
  if (argLen < pfxLen) return false;
  return bytesSliceEqual(argPtr, pfxLen, pfx, pfxLen);
}

function copyArgSuffix(argPtr: usize, argLen: i32, pfxLen: i32, outLen: i32*): usize {
  let rem = argLen - pfxLen;
  if (rem <= 0) {
    unsafe { outLen[0] = 0; }
    return 0;
  }
  let buf = alloc((rem as usize) + 1);
  unsafe { let src = argPtr as u8*;
  let dst = buf as u8*;
  for (let i = 0; i < rem; i++) dst[i] = src[pfxLen + i];
  dst[rem] = 0u8;
  outLen[0] = rem; }
  return buf;
}

// Exported strict-conflict audit hook (used by CLI and Gate 1 tooling).
export function checkStrictConflicts(
  srCount: i32,
  rrCount: i32,
  undeclaredCount: i32,
  budgetExceeded: i32
): i32 {
  if (undeclaredCount > 0 || budgetExceeded != 0) return 1;
  if (srCount < 0 || rrCount < 0) return 1;
  return 0;
}

function writeRatioX10(out: ByteBuffer, num: i32, den: i32): void {
  if (den <= 0) {
    out.writeString("0.0" as u8*);
    return;
  }
  let x10 = ((num as i64) * 10i64 + ((den as i64) / 2i64)) / (den as i64);
  let whole = (x10 / 10i64) as i32;
  let frac = (x10 % 10i64) as i32;
  out.writeDecimalI32(whole);
  out.writeByte('.');
  out.writeDecimalI32(frac);
}

function writeJsonRegexEscaped(out: ByteBuffer, ptr: usize, len: i32): void {
  unsafe { let b = ptr as u8*;
  for (let i = 0; i < len; i++) {
    let c = b[i] as i32;
    if (
      c == '.' || c == '*' || c == '+' || c == '?' ||
      c == '^' || c == '$' || c == '(' || c == ')' ||
      c == '[' || c == ']' || c == '{' || c == '}' ||
      c == '|'
    ) {
      out.writeString("\\\\" as u8*);
      out.writeByte(c);
    } else if (c == '\\') {
      out.writeString("\\\\\\\\" as u8*);
    } else if (c == '"') {
      out.writeString("\\\"" as u8*);
    } else {
      out.writeByte(c);
    }
  } }
}

function isKeywordInLit(ptr: usize, len: i32, csv: String): bool {
  let s: isize = 0;
  while (s < csv.len) {
    let e = s;
    unsafe { while (e < csv.len && (csv.data[e] as i32) != ',') e += 1; }
    if ((e - s) as i32 == len && bytesSliceEqual(ptr, len, (csv.data as usize) + (s as usize), len)) {
      return true;
    }
    s = e + 1;
  }
  return false;
}

function isOperatorPunctSym(ptr: usize, len: i32): bool {
  if (len != 1) return false;
  unsafe { let c = (ptr as u8*)[0] as i32;
  return c == '+' || c == '-' || c == '*' || c == '/' || c == '%' ||
    c == '=' || c == '!' || c == '<' || c == '>' || c == '&' ||
    c == '|' || c == '^' || c == '~' || c == '?'; }
}

function nonWhitespaceBytesEqual(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  unsafe { let a = aPtr as u8*;
  let b = bPtr as u8*;
  let i = 0;
  let j = 0;
  while (true) {
    while (i < aLen) {
      let ca = a[i] as i32;
      if (ca != 32 && ca != 9 && ca != 10 && ca != 13) break;
      i += 1;
    }
    while (j < bLen) {
      let cb = b[j] as i32;
      if (cb != 32 && cb != 9 && cb != 10 && cb != 13) break;
      j += 1;
    }
    if (i >= aLen && j >= bLen) return true;
    if (i >= aLen || j >= bLen) return false;
    if (a[i] != b[j]) return false;
    i += 1;
    j += 1;
  } }
  return true;
}

// Auto-generates TextMate grammar JSON from the emitted TBLB v2 blob (LSPT + SYMN).
export function emitTextMate(blobPtr: usize, blobLen: i32, outBufPtr: usize, outCap: i32): i32 {
  let blob = String.new(blobPtr, blobLen as isize);
  let lsptPtr = glrLoadTablesBlobLspt(blob);
  unsafe { let symCntOut = alloc(4) as i32*;
  symCntOut[0] = 0;
  let symNamesPtr = glrLoadTablesBlobSymNames(blob, symCntOut);
  let symCount = symCntOut[0];
  if (lsptPtr == 0) return -1;
  let lt = lsptPtr as GlrLsptTable;
  let kSz = sizeof(GlrLsptCompKw) as usize;

  let ctrlList: String = "if,else,while,for,in,do,switch,case,default,match,break,continue,return,try,catch,finally,throw,throws,rethrows,defer,errdefer,when,elsewhen,jump,join,with,critical,comptime,await";
  let opWordList: String = "as,is,new,delete,sizeof,unsafe";
  let impList: String = "import,export,from";
  let modList: String = "public,private,protected,static,readonly,override,abstract,async,declare,macro,mmio,reg,rw,ro,wo,get,set";
  let declList: String = "function,let,const,struct,class,enum,interface,extend,extends,implements,where,newtype,type,meta,entity,prefix";
  let constList: String = "true,false,null,this,self,super";

  let kwCtrl = new ByteBuffer(256);
  let kwOp = new ByteBuffer(128);
  let kwImp = new ByteBuffer(64);
  let kwMod = new ByteBuffer(128);
  let kwDecl = new ByteBuffer(128);
  let kwOther = new ByteBuffer(256);
  let primTypes = new ByteBuffer(256);

  for (let i = 0; i < lt.compKwCount; i++) {
    let ke = (lt.compKwsPtr + (i as usize) * kSz) as GlrLsptCompKw;
    if (ke.len <= 0) continue;
    if (ke.compKind == 25) {
      if (primTypes.len > 0) primTypes.writeByte('|');
      primTypes.writeBytes(ke.ptr as u8*, ke.len as isize);
      continue;
    }
    if (isKeywordInLit(ke.ptr, ke.len, constList)) continue;
    let dst = kwOther;
    if (isKeywordInLit(ke.ptr, ke.len, ctrlList)) dst = kwCtrl;
    else if (isKeywordInLit(ke.ptr, ke.len, opWordList)) dst = kwOp;
    else if (isKeywordInLit(ke.ptr, ke.len, impList)) dst = kwImp;
    else if (isKeywordInLit(ke.ptr, ke.len, modList)) dst = kwMod;
    else if (isKeywordInLit(ke.ptr, ke.len, declList)) dst = kwDecl;
    if (dst.len > 0) dst.writeByte('|');
    dst.writeBytes(ke.ptr as u8*, ke.len as isize);
  }

  // Collect operator terminals from SYMN and sort longest-first.
  let maxOps = 128;
  let opPtrs = alloc((maxOps as usize) * (sizeof(usize) as usize)) as usize*;
  let opLens = alloc((maxOps as usize) * 4) as i32*;
  let opCount = 0;
  if (symNamesPtr != 0 && symCount > 0) {
    let sSz = sizeof(GlrSymNameEntry) as usize;
    for (let i = 0; i < symCount && opCount < maxOps; i++) {
      let se = (symNamesPtr + (i as usize) * sSz) as GlrSymNameEntry;
      if (se.len <= 0) continue;
      if (se.category == 3 || (se.category == 4 && isOperatorPunctSym(se.ptr, se.len))) {
        let dup = false;
        for (let k = 0; k < opCount; k++) {
          let ol = (((opLens as usize) + (k as usize) * 4) as i32*)[0];
          let op = (((opPtrs as usize) + (k as usize) * (sizeof(usize) as usize)) as usize*)[0];
          if (ol == se.len && bytesSliceEqual(op, ol, se.ptr, se.len)) { dup = true; break; }
        }
        if (!dup) {
          (((opPtrs as usize) + (opCount as usize) * (sizeof(usize) as usize)) as usize*)[0] = se.ptr;
          (((opLens as usize) + (opCount as usize) * 4) as i32*)[0] = se.len;
          opCount += 1;
        }
      }
    }
    // Simple descending length selection sort for regex alternation priority.
    for (let i = 0; i < opCount; i++) {
      let best = i;
      let bestLen = (((opLens as usize) + (i as usize) * 4) as i32*)[0];
      for (let j = i + 1; j < opCount; j++) {
        let jl = (((opLens as usize) + (j as usize) * 4) as i32*)[0];
        if (jl > bestLen) { best = j; bestLen = jl; }
      }
      if (best != i) {
        let pI = (((opPtrs as usize) + (i as usize) * (sizeof(usize) as usize)) as usize*)[0];
        let lI = (((opLens as usize) + (i as usize) * 4) as i32*)[0];
        let pB = (((opPtrs as usize) + (best as usize) * (sizeof(usize) as usize)) as usize*)[0];
        let lB = (((opLens as usize) + (best as usize) * 4) as i32*)[0];
        (((opPtrs as usize) + (i as usize) * (sizeof(usize) as usize)) as usize*)[0] = pB;
        (((opLens as usize) + (i as usize) * 4) as i32*)[0] = lB;
        (((opPtrs as usize) + (best as usize) * (sizeof(usize) as usize)) as usize*)[0] = pI;
        (((opLens as usize) + (best as usize) * 4) as i32*)[0] = lI;
      }
    }
  }

  let out = new ByteBuffer(8192);
  out.writeString("{\n" as u8*);
  out.writeString("  \"$schema\": \"https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json\",\n" as u8*);
  out.writeString("  \"name\": \"ModelScript\",\n" as u8*);
  out.writeString("  \"scopeName\": \"source.modelscript\",\n" as u8*);
  out.writeString("  \"patterns\": [\n" as u8*);
  out.writeString("    { \"include\": \"#comments\" },\n" as u8*);
  out.writeString("    { \"include\": \"#annotations\" },\n" as u8*);
  out.writeString("    { \"include\": \"#strings\" },\n" as u8*);
  out.writeString("    { \"include\": \"#numbers\" },\n" as u8*);
  out.writeString("    { \"include\": \"#keywords\" },\n" as u8*);
  out.writeString("    { \"include\": \"#constants\" },\n" as u8*);
  out.writeString("    { \"include\": \"#types\" },\n" as u8*);
  out.writeString("    { \"include\": \"#declarations\" },\n" as u8*);
  out.writeString("    { \"include\": \"#functions\" },\n" as u8*);
  out.writeString("    { \"include\": \"#operators\" },\n" as u8*);
  out.writeString("    { \"include\": \"#punctuation\" }\n" as u8*);
  out.writeString("  ],\n" as u8*);
  out.writeString("  \"repository\": {\n" as u8*);
  out.writeString("    \"comments\": {\n" as u8*);
  out.writeString("      \"patterns\": [\n" as u8*);
  out.writeString("        { \"name\": \"comment.block.documentation.modelscript\", \"begin\": \"/\\\\*\\\\*(?!/)\", \"beginCaptures\": { \"0\": { \"name\": \"punctuation.definition.comment.modelscript\" } }, \"end\": \"\\\\*/\", \"endCaptures\": { \"0\": { \"name\": \"punctuation.definition.comment.modelscript\" } }, \"patterns\": [{ \"include\": \"#comments-doc-tags\" }] },\n" as u8*);
  out.writeString("        { \"name\": \"comment.block.modelscript\", \"begin\": \"/\\\\*\", \"beginCaptures\": { \"0\": { \"name\": \"punctuation.definition.comment.modelscript\" } }, \"end\": \"\\\\*/\", \"endCaptures\": { \"0\": { \"name\": \"punctuation.definition.comment.modelscript\" } } },\n" as u8*);
  out.writeString("        { \"name\": \"comment.line.documentation.modelscript\", \"match\": \"///.*$\" },\n" as u8*);
  out.writeString("        { \"name\": \"comment.line.double-slash.modelscript\", \"match\": \"//.*$\" }\n" as u8*);
  out.writeString("      ]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"comments-doc-tags\": {\n" as u8*);
  out.writeString("      \"patterns\": [{ \"name\": \"storage.type.class.jsdoc.modelscript\", \"match\": \"@(?:param|returns|throws|example|deprecated|note|see|todo|invariant|requires|ensures)\\\\b\" }]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"annotations\": {\n" as u8*);
  out.writeString("      \"patterns\": [{ \"name\": \"meta.annotation.modelscript\", \"match\": \"(@)([A-Za-z_][A-Za-z0-9_]*)\\\\b\", \"captures\": { \"1\": { \"name\": \"punctuation.definition.annotation.modelscript\" }, \"2\": { \"name\": \"entity.name.tag.annotation.modelscript\" } } }]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"strings\": {\n" as u8*);
  out.writeString("      \"patterns\": [{ \"include\": \"#string-template\" }, { \"include\": \"#string-double\" }, { \"include\": \"#prime-operator\" }, { \"include\": \"#char-literal\" }]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"string-double\": { \"name\": \"string.quoted.double.modelscript\", \"begin\": \"\\\"\", \"beginCaptures\": { \"0\": { \"name\": \"punctuation.definition.string.begin.modelscript\" } }, \"end\": \"\\\"\", \"endCaptures\": { \"0\": { \"name\": \"punctuation.definition.string.end.modelscript\" } }, \"patterns\": [{ \"include\": \"#string-escape\" }] },\n" as u8*);
  out.writeString("    \"prime-operator\": { \"name\": \"keyword.operator.transpose.modelscript\", \"match\": \"(?<=[\\\\w\\\\)\\\\]\\\\}\\\\'])'+\" },\n" as u8*);
  out.writeString("    \"char-literal\": { \"name\": \"constant.character.modelscript\", \"match\": \"(?<![\\\\w\\\\)\\\\]\\\\}\\\\'])'(?:\\\\\\\\(?:[nrtbf0\\\\\\\\'\\\"`]|x[0-9A-Fa-f]{2}|u\\\\{[0-9A-Fa-f]+\\\\}|u[0-9A-Fa-f]{4})|[^'\\\\\\\\\\\\n])'\" },\n" as u8*);
  out.writeString("    \"string-template\": { \"name\": \"string.template.modelscript\", \"begin\": \"`\", \"beginCaptures\": { \"0\": { \"name\": \"punctuation.definition.string.template.begin.modelscript\" } }, \"end\": \"`\", \"endCaptures\": { \"0\": { \"name\": \"punctuation.definition.string.template.end.modelscript\" } }, \"patterns\": [{ \"include\": \"#template-interpolation\" }, { \"include\": \"#string-escape\" }] },\n" as u8*);
  out.writeString("    \"template-interpolation\": { \"name\": \"meta.template.expression.modelscript\", \"begin\": \"\\\\$\\\\{\", \"beginCaptures\": { \"0\": { \"name\": \"punctuation.definition.template-expression.begin.modelscript\" } }, \"end\": \"\\\\}\", \"endCaptures\": { \"0\": { \"name\": \"punctuation.definition.template-expression.end.modelscript\" } }, \"contentName\": \"source.modelscript.embedded\", \"patterns\": [{ \"include\": \"$self\" }] },\n" as u8*);
  out.writeString("    \"string-escape\": {\n" as u8*);
  out.writeString("      \"patterns\": [\n" as u8*);
  out.writeString("        { \"name\": \"constant.character.escape.modelscript\", \"match\": \"\\\\\\\\(?:[nrtbf0\\\\\\\\'\\\"`]|x[0-9A-Fa-f]{2}|u\\\\{[0-9A-Fa-f]+\\\\}|u[0-9A-Fa-f]{4})\" },\n" as u8*);
  out.writeString("        { \"name\": \"invalid.illegal.escape.modelscript\", \"match\": \"\\\\\\\\.\" }\n" as u8*);
  out.writeString("      ]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"numbers\": {\n" as u8*);
  out.writeString("      \"patterns\": [\n" as u8*);
  out.writeString("        { \"name\": \"constant.numeric.hex.modelscript\", \"match\": \"\\\\b0[xX][0-9A-Fa-f][0-9A-Fa-f_]*(?:[iu](?:8|16|32|64|size))?\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"constant.numeric.binary.modelscript\", \"match\": \"\\\\b0[bB][01][01_]*(?:[iu](?:8|16|32|64|size))?\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"constant.numeric.octal.modelscript\", \"match\": \"\\\\b0[oO][0-7][0-7_]*(?:[iu](?:8|16|32|64|size))?\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"constant.numeric.float.modelscript\", \"match\": \"\\\\b(?:\\\\d[\\\\d_]*\\\\.\\\\d[\\\\d_]*(?:[eE][+-]?\\\\d[\\\\d_]*)?|\\\\d[\\\\d_]*[eE][+-]?\\\\d[\\\\d_]*)(?:f32|f64)?\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"constant.numeric.float.modelscript\", \"match\": \"\\\\b\\\\d[\\\\d_]*(?:f32|f64)\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"constant.numeric.integer.modelscript\", \"match\": \"\\\\b\\\\d[\\\\d_]*(?:[iu](?:8|16|32|64|size))?\\\\b\" }\n" as u8*);
  out.writeString("      ]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"keywords\": {\n" as u8*);
  out.writeString("      \"patterns\": [\n" as u8*);
  out.writeString("        { \"name\": \"keyword.control.modelscript\", \"match\": \"\\\\b(?:" as u8*);
  out.writeBytes(kwCtrl.data, kwCtrl.len);
  out.writeString(")\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"keyword.operator.word.modelscript\", \"match\": \"\\\\b(?:" as u8*);
  out.writeBytes(kwOp.data, kwOp.len);
  out.writeString(")\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"keyword.other.import.modelscript\", \"match\": \"\\\\b(?:" as u8*);
  out.writeBytes(kwImp.data, kwImp.len);
  out.writeString(")\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"storage.modifier.modelscript\", \"match\": \"\\\\b(?:" as u8*);
  out.writeBytes(kwMod.data, kwMod.len);
  out.writeString(")\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"storage.type.modelscript\", \"match\": \"\\\\b(?:" as u8*);
  out.writeBytes(kwDecl.data, kwDecl.len);
  out.writeString(")\\\\b\" }" as u8*);
  if (kwOther.len > 0) {
    out.writeString(",\n        { \"name\": \"keyword.other.modelscript\", \"match\": \"\\\\b(?:" as u8*);
    out.writeBytes(kwOther.data, kwOther.len);
    out.writeString(")\\\\b\" }\n" as u8*);
  } else {
    out.writeByte('\n');
  }
  out.writeString("      ]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"constants\": {\n" as u8*);
  out.writeString("      \"patterns\": [\n" as u8*);
  out.writeString("        { \"name\": \"constant.language.boolean.modelscript\", \"match\": \"\\\\b(?:true|false)\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"constant.language.null.modelscript\", \"match\": \"\\\\bnull\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"variable.language.modelscript\", \"match\": \"\\\\b(?:this|self|super)\\\\b\" }\n" as u8*);
  out.writeString("      ]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"types\": {\n" as u8*);
  out.writeString("      \"patterns\": [\n" as u8*);
  out.writeString("        { \"name\": \"support.type.primitive.modelscript\", \"match\": \"\\\\b(?:" as u8*);
  out.writeBytes(primTypes.data, primTypes.len);
  out.writeString(")\\\\b\" },\n" as u8*);
  out.writeString("        { \"name\": \"support.type.builtin.modelscript\", \"match\": \"\\\\b(?:String|Vector|HashMap|Error|Display)\\\\b\" }\n" as u8*);
  out.writeString("      ]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"declarations\": {\n" as u8*);
  out.writeString("      \"patterns\": [\n" as u8*);
  out.writeString("        { \"match\": \"\\\\b(function|macro)\\\\s+([A-Za-z_][A-Za-z0-9_]*)\", \"captures\": { \"1\": { \"name\": \"storage.type.modelscript\" }, \"2\": { \"name\": \"entity.name.function.modelscript\" } } },\n" as u8*);
  out.writeString("        { \"match\": \"\\\\b(struct|class|enum|interface|newtype|type|mmio)\\\\s+([A-Za-z_][A-Za-z0-9_]*)\", \"captures\": { \"1\": { \"name\": \"storage.type.modelscript\" }, \"2\": { \"name\": \"entity.name.type.modelscript\" } } }\n" as u8*);
  out.writeString("      ]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"functions\": {\n" as u8*);
  out.writeString("      \"patterns\": [{ \"match\": \"\\\\b([A-Za-z_][A-Za-z0-9_]*)\\\\s*(?=\\\\()\", \"captures\": { \"1\": { \"name\": \"entity.name.function.call.modelscript\" } } }]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"operators\": {\n" as u8*);
  out.writeString("      \"patterns\": [{ \"name\": \"keyword.operator.modelscript\", \"match\": \"" as u8*);
  for (let i = 0; i < opCount; i++) {
    if (i > 0) out.writeByte('|');
    let opP = (((opPtrs as usize) + (i as usize) * (sizeof(usize) as usize)) as usize*)[0];
    let opL = (((opLens as usize) + (i as usize) * 4) as i32*)[0];
    writeJsonRegexEscaped(out, opP, opL);
  }
  out.writeString("\" }]\n" as u8*);
  out.writeString("    },\n" as u8*);
  out.writeString("    \"punctuation\": {\n" as u8*);
  out.writeString("      \"patterns\": [\n" as u8*);
  out.writeString("        { \"name\": \"punctuation.separator.comma.modelscript\", \"match\": \",\" },\n" as u8*);
  out.writeString("        { \"name\": \"punctuation.terminator.statement.modelscript\", \"match\": \";\" },\n" as u8*);
  out.writeString("        { \"name\": \"punctuation.accessor.dot.modelscript\", \"match\": \"\\\\.\" },\n" as u8*);
  out.writeString("        { \"name\": \"punctuation.separator.colon.modelscript\", \"match\": \":\" }\n" as u8*);
  out.writeString("      ]\n" as u8*);
  out.writeString("    }\n" as u8*);
  out.writeString("  }\n" as u8*);
  out.writeString("}\n" as u8*);

  let totalLen = out.len as i32;
  if (totalLen > outCap) return -totalLen;
  let dst = outBufPtr as u8*;
  for (let j = 0; j < totalLen; j++) dst[j] = out.data[j];
  return totalLen; }
}

export function main(): i32 {
  arenaInit(64);
  let symPtr = __ms_sym_ptr();
  let symCount = __ms_sym_count();

  let strictConflicts = false;
  let printConflicts = false;
  let writeStage0 = true;
  let writeCstKinds = true;
  let writeEmbedded = true;
  let writeTextMate = true;

  let tblbPathPtr: usize = "packages/compiler/gen/modelscript.tblb" as usize;
  let tblbPathLen: i32 = 38;
  let embPathPtr: usize = "packages/compiler/gen/modelscript-tblb.ms" as usize;
  let embPathLen: i32 = 41;
  let s0PathPtr: usize = "packages/compiler/gen/stage0-grammar.ms" as usize;
  let s0PathLen: i32 = 39;
  let ckPathPtr: usize = "packages/compiler/gen/cst-kinds.ms" as usize;
  let ckPathLen: i32 = 34;
  let tmPathPtr: usize = "editors/vscode/syntaxes/modelscript.tmLanguage.json" as usize;
  let tmPathLen: i32 = 51;

  let argc = argumentCount();
  let argBuf = alloc(512);
  unsafe { let tmpLen = alloc(4) as i32*;
  for (let i = 0; i < argc; i++) {
    let alen = getArgument(i, argBuf, 511);
    if (alen <= 0) continue;
    if (argEquals(argBuf, alen, "--strict-conflicts" as usize, 18)) {
      strictConflicts = true;
    } else if (argEquals(argBuf, alen, "--print-conflicts" as usize, 17)) {
      printConflicts = true;
    } else if (argEquals(argBuf, alen, "--no-stage0" as usize, 11)) {
      writeStage0 = false;
    } else if (argEquals(argBuf, alen, "--no-cst-kinds" as usize, 14)) {
      writeCstKinds = false;
    } else if (argEquals(argBuf, alen, "--no-embedded" as usize, 13)) {
      writeEmbedded = false;
    } else if (argEquals(argBuf, alen, "--no-textmate" as usize, 13)) {
      writeTextMate = false;
    } else if (argStartsWith(argBuf, alen, "--out-tblb=" as usize, 11)) {
      let p = copyArgSuffix(argBuf, alen, 11, tmpLen);
      if (tmpLen[0] > 0) { tblbPathPtr = p; tblbPathLen = tmpLen[0]; }
    } else if (argStartsWith(argBuf, alen, "--out-embedded=" as usize, 15)) {
      let p = copyArgSuffix(argBuf, alen, 15, tmpLen);
      if (tmpLen[0] > 0) { embPathPtr = p; embPathLen = tmpLen[0]; }
    } else if (argStartsWith(argBuf, alen, "--out-stage0=" as usize, 13)) {
      let p = copyArgSuffix(argBuf, alen, 13, tmpLen);
      if (tmpLen[0] > 0) { s0PathPtr = p; s0PathLen = tmpLen[0]; }
    } else if (argStartsWith(argBuf, alen, "--out-cst-kinds=" as usize, 16)) {
      let p = copyArgSuffix(argBuf, alen, 16, tmpLen);
      if (tmpLen[0] > 0) { ckPathPtr = p; ckPathLen = tmpLen[0]; }
    } else if (argStartsWith(argBuf, alen, "--out-textmate=" as usize, 15)) {
      let p = copyArgSuffix(argBuf, alen, 15, tmpLen);
      if (tmpLen[0] > 0) { tmPathPtr = p; tmPathLen = tmpLen[0]; }
    }
  } }

  // 1. packages/compiler/gen/stage0-grammar.ms
  let s0Len = 0;
  if (writeStage0) {
    let s0Cap = 65536;
    let s0Buf = alloc(s0Cap as usize);
    s0Len = emitStage0Impl(symPtr, symCount, s0Buf, s0Cap, 0);
    if (s0Len <= 0) {
      printError("error: emitStage0 failed\n" as usize, 25);
      return 1;
    }
    if (writeFile(s0PathPtr, s0PathLen, s0Buf, s0Len) < 0) return 2;
  }

  // 2. packages/compiler/gen/modelscript.tblb (TBLB v2 TLV + comb compression)
  let tbCap = 1048576;
  let tbBuf = alloc(tbCap as usize);
  let statsPtr = alloc(sizeof(TblbEmitStats) as usize);
  let tbLen = emitLanguageTablesBlobEx(symPtr, symCount, tbBuf, tbCap, 0, statsPtr);
  if (tbLen <= 0) {
    printError("error: emitTablesBlobEx failed\n" as usize, 31);
    return 3;
  }
  if (writeFile(tblbPathPtr, tblbPathLen, tbBuf, tbLen) < 0) return 4;
  unsafe { let st = statsPtr as TblbEmitStats;

  // 3. packages/compiler/gen/modelscript-tblb.ms (embedded base64 chunks)
  let embLen = 0;
  if (writeEmbedded) {
    let embCap = 2097152;
    let embBuf = alloc(embCap as usize);
    embLen = emitEmbeddedTblbMs(tbBuf, tbLen, embBuf, embCap);
    if (embLen <= 0) {
      printError("error: emitEmbeddedTblbMs failed\n" as usize, 33);
      return 8;
    }
    if (writeFile(embPathPtr, embPathLen, embBuf, embLen) < 0) return 9;
  }

  // 4. packages/compiler/gen/cst-kinds.ms
  let ckLen = 0;
  if (writeCstKinds) {
    let ckCap = 65536;
    let ckBuf = alloc(ckCap as usize);
    ckLen = emitLanguageCstKindsMs(symPtr, symCount, ckBuf, ckCap, 0);
    if (ckLen <= 0) {
      printError("error: emitCstKinds failed\n" as usize, 27);
      return 5;
    }
    if (writeFile(ckPathPtr, ckPathLen, ckBuf, ckLen) < 0) return 6;
  }

  // 5. editors/vscode/syntaxes/modelscript.tmLanguage.json (auto-generated from TBLB v2)
  let tmLen = 0;
  if (writeTextMate) {
    let tmCap = 65536;
    let tmBuf = alloc(tmCap as usize);
    tmLen = emitTextMate(tbBuf, tbLen, tmBuf, tmCap);
    if (tmLen <= 0) {
      printError("error: emitTextMate failed\n" as usize, 27);
      return 10;
    }
    let tmOldCap = 131072;
    let tmOldBuf = alloc(tmOldCap as usize);
    let tmOldLen = readFile(tmPathPtr, tmPathLen as usize, tmOldBuf, tmOldCap as usize);
    let tmUnchanged = tmOldLen > 0 && nonWhitespaceBytesEqual(tmOldBuf, tmOldLen, tmBuf, tmLen);
    if (!tmUnchanged) {
      if (writeFile(tmPathPtr, tmPathLen, tmBuf, tmLen) < 0) return 11;
    }
  }

  let out = new ByteBuffer(512);
  out.writeString("[regen] TBLB v2" as u8*);
  if (writeStage0) { out.writeString(" stage0=" as u8*); out.writeDecimalI32(s0Len); out.writeByte('B'); }
  if (writeCstKinds) { out.writeString(" cst-kinds=" as u8*); out.writeDecimalI32(ckLen); out.writeByte('B'); }
  out.writeString(" tblb=" as u8*); out.writeDecimalI32(tbLen); out.writeByte('B');
  if (writeEmbedded) { out.writeString(" embedded=" as u8*); out.writeDecimalI32(embLen); out.writeByte('B'); }
  if (writeTextMate) { out.writeString(" textmate=" as u8*); out.writeDecimalI32(tmLen); out.writeByte('B'); }
  out.writeString(" (" as u8*); out.writeDecimalI32(st.numStates);
  out.writeString(" states, " as u8*); out.writeDecimalI32(st.numProds);
  out.writeString(" prods, " as u8*); out.writeDecimalI32(st.numTerms);
  out.writeString(" terms, " as u8*); out.writeDecimalI32(st.numNonTerms);
  out.writeString(" nonterms, " as u8*); out.writeDecimalI32(st.fieldCount);
  out.writeString(" fields, " as u8*); out.writeDecimalI32(st.fieldMapCount);
  out.writeString(" fieldMap)\n" as u8*);

  out.writeString("[regen] meta: SYMN=" as u8*); out.writeDecimalI32(st.symnBytes);
  out.writeString("B RECV=" as u8*); out.writeDecimalI32(st.recvBytes);
  out.writeString("B SEMT=" as u8*); out.writeDecimalI32(st.semtBytes);
  out.writeString("B LSPT=" as u8*); out.writeDecimalI32(st.lsptBytes);
  out.writeString("B\n" as u8*);

  out.writeString("[regen] comb: dense=" as u8*); out.writeDecimalI32(st.denseTableBytes);
  out.writeString("B -> core=" as u8*); out.writeDecimalI32(st.combCoreBytes);
  out.writeString("B (" as u8*); writeRatioX10(out, st.denseTableBytes, st.combCoreBytes);
  out.writeString("x) | act " as u8*); out.writeDecimalI32(st.actNzRaw);
  out.writeString("->" as u8*); out.writeDecimalI32(st.actKept);
  out.writeString(" (comb=" as u8*); out.writeDecimalI32(st.actCombLen);
  out.writeString(", maskRows=" as u8*); out.writeDecimalI32(st.actMaskRowCount);
  out.writeString(", dedup=" as u8*); out.writeDecimalI32(st.actDedupRows);
  out.writeString(") | goto " as u8*); out.writeDecimalI32(st.gotoNzRaw);
  out.writeString("->" as u8*); out.writeDecimalI32(st.gotoKept);
  out.writeString(" (comb=" as u8*); out.writeDecimalI32(st.gotoCombLen);
  out.writeString(", dedup=" as u8*); out.writeDecimalI32(st.gotoDedupRows);
  out.writeString(")\n" as u8*);

  out.writeString("[regen] conflicts: S/R=" as u8*); out.writeDecimalI32(st.shiftReduceCount);
  out.writeString(", R/R=" as u8*); out.writeDecimalI32(st.reduceReduceCount);
  out.writeString(", total=" as u8*); out.writeDecimalI32(st.shiftReduceCount + st.reduceReduceCount);
  out.writeString(", declared=" as u8*); out.writeDecimalI32(st.declaredConflictCount);
  out.writeString(", undeclared=" as u8*); out.writeDecimalI32(st.undeclaredConflictCount);
  if (st.conflictBudgetExceeded != 0) out.writeString(" [BUDGET EXCEEDED]" as u8*);
  out.writeByte('\n');
  print(out.data as usize, out.len as i32);

  if ((printConflicts || strictConflicts) && st.conflictReportPtr != 0) {
    let rpt = st.conflictReportPtr as ByteBuffer;
    if (rpt.len > 0) print(rpt.data as usize, rpt.len as i32);
  }

  if (strictConflicts) {
    if (checkStrictConflicts(st.shiftReduceCount, st.reduceReduceCount, st.undeclaredConflictCount, st.conflictBudgetExceeded) != 0) {
      printError("error: --strict-conflicts failed (undeclared conflicts or budget exceeded)\n" as usize, 76);
      return 7;
    }
  } }
  return 0;
}
