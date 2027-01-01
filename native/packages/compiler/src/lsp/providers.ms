// SPDX-License-Identifier: AGPL-3.0-or-later
// Full LSP query providers backed by active/lastGood AST, CheckContext, and WorkspaceIndex.
// Stage-0 compatible: zero generics, no `Class*` pointer arrays, linked lists & typed primitive pointers only.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { collectLintFixesForSource } from "../passes/lint-fix";
import { collectInferParamCodeActionsForDoc } from "./code-actions-infer";
import { WorkspaceIndex, wsSymbolAtIndex } from "@modelscript/query/workspace-index";
import { AstNode, NodeKind } from "../ir/ast";
import {
  FieldInfo,
  FunctionInfo,
  StructInfo,
  TY_STRUCT_BASE,
  isNewtypeId,
  isNullableType,
  isStructId,
  isTypedPtr,
  ptrElemType,
  unwrapNullable,
} from "../ir/types";
import { CheckContext } from "../ir/symbols";
import { CstArena, CstNode, cstNodeKind } from "../parse/cst";
import {
  LEX_EOF,
  LEX_IDENT,
  TRIVIA_BLOCK_COMMENT,
  TRIVIA_LINE_COMMENT,
  Token,
  TriviaSpan,
} from "../parse/lexer";
import { GlrLsptCompKw, GlrLsptTable } from "../parse/table-codec";
import {
  aotGlrAuxLexer,
  aotGlrIsFoldableRule,
  aotGlrIsKeywordText,
  aotGlrIsPrimitiveTypeText,
  aotGlrLsptTable,
  aotGlrSemtKindForTok,
  aotGlrSymNameForTok,
  aotGlrValidKeywordsAtOffset,
} from "../parse/driver";
import {
  LSP_SYM_CLASS,
  LSP_SYM_ENUM,
  LSP_SYM_FUNCTION,
  LSP_SYM_INTERFACE,
  LSP_SYM_STRUCT,
  LSP_SYM_TYPE_PARAM,
  LSP_SYM_VARIABLE,
  LspDoc,
  LspSymbol,
  lspActiveCheckCtx,
  lspActiveProg,
  lspActiveSymbols,
  lspBuildFnAstSignature,
  lspBuildFnSignature,
  lspByteToLineCol0,
  lspComputeRelativeImport,
  lspDocExtractWordAt,
  lspDocExtractWordRangeAt,
  lspFindEnclosingFn,
  lspFindLocalOrParam,
  lspGetWorkspace,
  lspIsCancelled,
  lspIsIdentChar,
  lspIsIdentStartChar,
  lspLineCol0ToByte,
  lspNodeToSymbolKind,
  lspWriteJsonBytes,
  lspWriteJsonString,
  lspWriteRange0Json,
  lspWriteRangeJson,
  lspWriteTypeName,
  lspWriteTypeNodeText,
} from "./workspace";

// CompletionItemKind constants
const COMP_METHOD: i32 = 2;
const COMP_FUNCTION: i32 = 3;
const COMP_FIELD: i32 = 5;
const COMP_VARIABLE: i32 = 6;
const COMP_CLASS: i32 = 7;
const COMP_INTERFACE: i32 = 8;
const COMP_ENUM: i32 = 13;
const COMP_KEYWORD: i32 = 14;
const COMP_ENUM_MEMBER: i32 = 20;
const COMP_STRUCT: i32 = 22;
const COMP_TYPE_PARAM: i32 = 25;

// Semantic token type indices matching initialize legend:
// ["namespace","type","class","enum","struct","interface","function","method",
//  "parameter","variable","property","enumMember","keyword","string","number","comment","operator"]
const ST_TYPE: i32 = 1;
const ST_CLASS: i32 = 2;
const ST_ENUM: i32 = 3;
const ST_STRUCT: i32 = 4;
const ST_INTERFACE: i32 = 5;
const ST_FUNCTION: i32 = 6;
const ST_METHOD: i32 = 7;
const ST_PARAMETER: i32 = 8;
const ST_VARIABLE: i32 = 9;
const ST_ENUM_MEMBER: i32 = 11;
const ST_KEYWORD: i32 = 12;
const ST_STRING: i32 = 13;
const ST_NUMBER: i32 = 14;
const ST_COMMENT: i32 = 15;
const ST_OPERATOR: i32 = 16;

// DocumentHighlightKind constants
const HIGHLIGHT_READ: i32 = 2;
const HIGHLIGHT_WRITE: i32 = 3;

export function lspSemanticTokensLegendJson(): String {
  return "{\"tokenTypes\":[\"namespace\",\"type\",\"class\",\"enum\",\"struct\",\"interface\",\"function\",\"method\",\"parameter\",\"variable\",\"property\",\"enumMember\",\"keyword\",\"string\",\"number\",\"comment\",\"operator\"],\"tokenModifiers\":[\"declaration\",\"readonly\",\"static\"]}";
}

// ---------------------------------------------------------------------------
// Keywords & primitive types (driven by TBLB v2 LSPT metadata)
// ---------------------------------------------------------------------------

function lspIsKeyword(w: String): bool {
  return aotGlrIsKeywordText(w);
}

function lspIsPrimitiveTypeName(w: String): bool {
  return aotGlrIsPrimitiveTypeText(w);
}

function lspPrefixMatches(cand: String, prefix: String): bool {
  if (prefix.len <= 0) return true;
  if (cand.len < prefix.len) return false;
  for (let i: isize = 0; i < prefix.len; i += 1) {
    unsafe { let a = cand.data[i] as i32;
      let b = prefix.data[i] as i32;
      if (a >= 65 && a <= 90) a += 32;
      if (b >= 65 && b <= 90) b += 32;
      if (a != b) return false; }
  }
  return true;
}

function lspContainsCaseInsensitive(hay: String, needle: String): bool {
  if (needle.len <= 0) return true;
  if (hay.len < needle.len) return false;
  let maxStart = hay.len - needle.len;
  for (let s: isize = 0; s <= maxStart; s += 1) {
    let ok = true;
    for (let k: isize = 0; k < needle.len; k += 1) {
      unsafe { let a = hay.data[s + k] as i32;
        let b = needle.data[k] as i32;
        if (a >= 65 && a <= 90) a += 32;
        if (b >= 65 && b <= 90) b += 32;
        if (a != b) {
          ok = false;
          break;
        } }
    }
    if (ok) return true;
  }
  return false;
}

// Linked-list dedup set for completion labels (zero generics).
class StrSeenNode {
  text: String;
  next: StrSeenNode?;

  constructor(text: String, next: StrSeenNode?) {
    this.text = text;
    this.next = next;
  }
}

function lspMarkSeen(headPtr: usize*, text: String): bool {
  unsafe { let cur = (headPtr[0]) as StrSeenNode?;
    while (cur != null) {
      if (cur.text.equals(text)) return false;
      cur = cur.next;
    }
    let n = new StrSeenNode(text, (headPtr[0]) as StrSeenNode?);
    headPtr[0] = n as usize; }
  return true;
}

// ---------------------------------------------------------------------------
// AST lookup helpers (structs, classes, enums, methods, fields)
// ---------------------------------------------------------------------------

function lspFindDeclByNameInProg(prog: AstNode?, name: String, wantKind: i32): AstNode? {
  if (prog == null || name.len <= 0) return null;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.nameLen > 0 && cur.hasName(name)) {
      if (wantKind == 0 || cur.kind == wantKind) return cur;
    }
    cur = cur.next;
  }
  return null;
}

function lspFindTypeDeclAcrossWorkspace(doc: LspDoc, typeName: String): AstNode? {
  let local = lspActiveProg(doc);
  if (local != null) {
    let cur = local.firstChild;
    while (cur != null) {
      if (
      (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class || cur.kind == NodeKind.Enum || cur.kind == NodeKind.Trait) &&
      cur.nameLen > 0 &&
      cur.hasName(typeName)
      ) {
        return cur;
      }
      cur = cur.next;
    }
  }
  let w = lspGetWorkspace();
  let d = w.docsHead;
  while (d != null) {
    if (d != doc) {
      let p = lspActiveProg(d);
      if (p != null) {
        let cur = p.firstChild;
        while (cur != null) {
          if (
          (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class || cur.kind == NodeKind.Enum || cur.kind == NodeKind.Trait) &&
          cur.nameLen > 0 &&
          cur.hasName(typeName)
          ) {
            return cur;
          }
          cur = cur.next;
        }
      }
    }
    d = d.next;
  }
  return null;
}

function lspFindFnAcrossWorkspace(doc: LspDoc, name: String, outCtx: usize*): AstNode? {
  let local = lspActiveProg(doc);
  if (local != null) {
    let f = lspFindDeclByNameInProg(local, name, NodeKind.Fn);
    if (f != null) {
      unsafe { outCtx[0] = (lspActiveCheckCtx(doc)) as usize; }
      return f;
    }
  }
  let w = lspGetWorkspace();
  let d = w.docsHead;
  while (d != null) {
    if (d != doc) {
      let p = lspActiveProg(d);
      if (p != null) {
        let f = lspFindDeclByNameInProg(p, name, NodeKind.Fn);
        if (f != null) {
          unsafe { outCtx[0] = (lspActiveCheckCtx(d)) as usize; }
          return f;
        }
      }
    }
    d = d.next;
  }
  return null;
}

function lspInferExprTypeName(prog: AstNode?, ctx: CheckContext?, expr: AstNode?): String {
  if (expr == null) return String.new(0, 0);
  if (expr.resolvedType != 0 && ctx != null) {
    let tb = new ByteBuffer(32);
    lspWriteTypeName(tb, ctx, expr.resolvedType);
    let tv = tb.toView();
    if (!tv.equals("unknown") && !tv.equals("<error>")) return tv;
  }
  if (expr.kind == NodeKind.Int) return "i32";
  if (expr.kind == NodeKind.Float) return "f64";
  if (expr.kind == NodeKind.Bool) return "bool";
  if (expr.kind == NodeKind.Str) return "str";
  if (expr.kind == NodeKind.Cast && expr.typeNode != null && expr.typeNode.nameLen > 0) {
    return expr.typeNode.nameView();
  }
  if (expr.kind == NodeKind.RecordLit && expr.left != null && expr.left.nameLen > 0) {
    return expr.left.nameView();
  }
  if (expr.kind == NodeKind.NewExpr && expr.left != null && expr.left.nameLen > 0) {
    return expr.left.nameView();
  }
  if (expr.kind == NodeKind.Call && expr.left != null) {
    if (expr.left.kind == NodeKind.Ident && expr.left.nameLen > 0) {
      let callee = expr.left.nameView();
      let fnNode = lspFindDeclByNameInProg(prog, callee, NodeKind.Fn);
      if (fnNode != null) {
        if (fnNode.extra != null && fnNode.extra.nameLen > 0) return fnNode.extra.nameView();
      }
      if (ctx != null) {
        let fPtr = ctx.findFunction(callee.data as usize, callee.len as i32);
        if (fPtr != 0) {
          unsafe { let fi = fPtr as FunctionInfo;
            let tb = new ByteBuffer(32);
            lspWriteTypeName(tb, ctx, fi.retType);
            return tb.toView(); }
        }
      }
    }
  }
  return String.new(0, 0);
}

function lspResolveReceiverTypeName(doc: LspDoc, recv: String, line0: i32): String {
  let prog = lspActiveProg(doc);
  let ctx = lspActiveCheckCtx(doc);
  if (recv.len <= 0) return String.new(0, 0);

  // 1. Direct type name (Enum.Variant, static Class.method)
  let directDecl = lspFindTypeDeclAcrossWorkspace(doc, recv);
  if (directDecl != null) return recv;

  // 2. Local variable / parameter in enclosing function
  if (prog != null) {
    let encFn = lspFindEnclosingFn(prog, line0 + 1);
    if (encFn != null) {
      let local = lspFindLocalOrParam(encFn, recv);
      if (local != null) {
        if (local.resolvedType != 0 && ctx != null) {
          let ty = local.resolvedType;
          while (isNullableType(ty)) ty = unwrapNullable(ty);
          while (isTypedPtr(ty)) ty = ptrElemType(ty);
          if (isStructId(ty)) {
            let stPtr = ctx.findStructById(ty - TY_STRUCT_BASE);
            if (stPtr != 0) {
              unsafe { let st = stPtr as StructInfo;
                if (st.namePtr != 0 && st.nameLen > 0) {
                  return String.new(st.namePtr, st.nameLen as isize);
                } }
            }
          }
          if (isNewtypeId(ty)) {
            let tb = new ByteBuffer(32);
            lspWriteTypeName(tb, ctx, ty);
            return tb.toView();
          }
        }
        if (local.typeNode != null && local.typeNode.nameLen > 0) {
          return local.typeNode.nameView();
        }
        if (local.left != null) {
          let inf = lspInferExprTypeName(prog, ctx, local.left);
          if (inf.len > 0) return inf;
        }
      }
      // 3. `this.` inside a struct/class method
      if (recv.equals("this") && prog != null) {
        let cur = prog.firstChild;
        while (cur != null) {
          if (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) {
            let sLine = cur.line;
            let eLine = cur.getEndLine();
            if (eLine < sLine) eLine = sLine;
            if (line0 + 1 >= sLine && line0 + 1 <= eLine && cur.nameLen > 0) {
              return cur.nameView();
            }
          }
          cur = cur.next;
        }
      }
    }

    // 4. Fallback lexical scan of `let <recv>[: Type] = Type { ... }` in raw text (helps mid-edit!)
    let srcPtr = doc.textPtr;
    let srcLen = doc.textLen;
    unsafe { let data = srcPtr as u8*;
      let p = 0;
      while (p < srcLen) {
        while (p < srcLen && !lspIsIdentStartChar(data[p] as i32)) p += 1;
        let ks = p;
        while (p < srcLen && lspIsIdentChar(data[p] as i32)) p += 1;
        let kw = String.new(srcPtr + (ks as usize), (p - ks) as isize);
        if (kw.equals("let") || kw.equals("const")) {
          while (p < srcLen && ((data[p] as i32) == 32 || (data[p] as i32) == 9)) p += 1;
          let ns = p;
          while (p < srcLen && lspIsIdentChar(data[p] as i32)) p += 1;
          let nm = String.new(srcPtr + (ns as usize), (p - ns) as isize);
          if (nm.equals(recv)) {
            while (p < srcLen && ((data[p] as i32) == 32 || (data[p] as i32) == 9)) p += 1;
            if (p < srcLen && (data[p] as i32) == 58) { // ':'
              p += 1;
              while (p < srcLen && ((data[p] as i32) == 32 || (data[p] as i32) == 9)) p += 1;
              let ts = p;
              while (p < srcLen && lspIsIdentChar(data[p] as i32)) p += 1;
              if (p > ts) return String.new(srcPtr + (ts as usize), (p - ts) as isize);
            } else if (p < srcLen && (data[p] as i32) == 61) { // '='
              p += 1;
              while (p < srcLen && ((data[p] as i32) == 32 || (data[p] as i32) == 9)) p += 1;
              let ts = p;
              while (p < srcLen && lspIsIdentChar(data[p] as i32)) p += 1;
              let rhsWord = String.new(srcPtr + (ts as usize), (p - ts) as isize);
              if (rhsWord.equals("new")) {
                while (p < srcLen && ((data[p] as i32) == 32 || (data[p] as i32) == 9)) p += 1;
                ts = p;
                while (p < srcLen && lspIsIdentChar(data[p] as i32)) p += 1;
                rhsWord = String.new(srcPtr + (ts as usize), (p - ts) as isize);
              }
              if (rhsWord.len > 0) return rhsWord;
            }
          }
        }
      } }
  }
  return String.new(0, 0);
}

// ---------------------------------------------------------------------------
// 1. textDocument/completion (with dot-probe + lastGoodProg fallback)
// ---------------------------------------------------------------------------

function lspWriteCompletionItem(b: ByteBuffer, firstPtr: i32*, label: String, kind: i32, detail: String): void {
  unsafe { if (firstPtr[0] == 0) b.writeByte(44); // ','
    firstPtr[0] = 0; }
  b.writeString("{\"label\":" as u8*);
  lspWriteJsonString(b, label);
  b.writeString(",\"kind\":" as u8*);
  b.writeDecimalI32(kind);
  if (detail.len > 0) {
    b.writeString(",\"detail\":" as u8*);
    lspWriteJsonString(b, detail);
  }
  b.writeByte(125); // '}'
}

function lspCollectStructMembers(
doc: LspDoc,
typeName: String,
prefix: String,
b: ByteBuffer,
firstPtr: i32*,
seenHeadPtr: usize*,
depth: i32
): void {
  if (depth > 8 || typeName.len <= 0) return;
  let ctx = lspActiveCheckCtx(doc);
  if (ctx != null) {
    let stPtr = ctx.findStruct(typeName.data as usize, typeName.len as i32);
    if (stPtr != 0) {
      unsafe { let st = stPtr as StructInfo;
        let fp = st.firstField;
        while (fp != 0) {
          let fi = fp as FieldInfo;
          if (fi.namePtr != 0 && fi.nameLen > 0) {
            let fname = String.new(fi.namePtr, fi.nameLen as isize);
            if (lspPrefixMatches(fname, prefix) && lspMarkSeen(seenHeadPtr, fname)) {
              let db = new ByteBuffer(32);
              lspWriteTypeName(db, ctx, fi.nominalTypeId if fi.nominalTypeId != 0 else fi.typeId);
              lspWriteCompletionItem(b, firstPtr, fname, COMP_FIELD, db.toView());
            }
          }
          fp = fi.next;
        }
        if (st.baseStructId >= 0) {
          let bp = ctx.findStructById(st.baseStructId);
          if (bp != 0) {
            let bst = bp as StructInfo;
            if (bst.namePtr != 0 && bst.nameLen > 0) {
              lspCollectStructMembers(doc, String.new(bst.namePtr, bst.nameLen as isize), prefix, b, firstPtr, seenHeadPtr, depth + 1);
            }
          }
        } }
    }
  }

  // Also walk AST declaration for methods, enum variants, and fallback fields when checkCtx is stale.
  let decl = lspFindTypeDeclAcrossWorkspace(doc, typeName);
  if (decl == null) return;
  if (decl.kind == NodeKind.Enum) {
    let v = decl.firstChild;
    while (v != null) {
      if (v.nameLen > 0 && v.namePtr != 0) {
        let vname = v.nameView();
        if (lspPrefixMatches(vname, prefix) && lspMarkSeen(seenHeadPtr, vname)) {
          lspWriteCompletionItem(b, firstPtr, vname, COMP_ENUM_MEMBER, typeName);
        }
      }
      v = v.next;
    }
    return;
  }
  let ch = decl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Field && ch.nameLen > 0) {
      let fnm = ch.nameView();
      if (lspPrefixMatches(fnm, prefix) && lspMarkSeen(seenHeadPtr, fnm)) {
        let db = new ByteBuffer(32);
        if (ch.typeNode != null) lspWriteTypeNodeText(db, ch.typeNode);
        lspWriteCompletionItem(b, firstPtr, fnm, COMP_FIELD, db.toView());
      }
    } else if (ch.kind == NodeKind.Fn && ch.nameLen > 0) {
      let mname = ch.nameView();
      if (lspPrefixMatches(mname, prefix) && lspMarkSeen(seenHeadPtr, mname)) {
        let db = new ByteBuffer(64);
        lspBuildFnAstSignature(db, ctx, ch);
        lspWriteCompletionItem(b, firstPtr, mname, COMP_METHOD, db.toView());
      }
    }
    ch = ch.next;
  }
  if (decl.right != null && decl.right.nameLen > 0) {
    lspCollectStructMembers(doc, decl.right.nameView(), prefix, b, firstPtr, seenHeadPtr, depth + 1);
  }
}

function lspCollectLocalsCompletion(
stmt: AstNode?,
prefix: String,
ctx: CheckContext?,
b: ByteBuffer,
firstPtr: i32*,
seenHeadPtr: usize*
): void {
  if (stmt == null) return;
  let k = stmt.kind;
  if (k == NodeKind.Let) {
    if (stmt.nameLen > 0 && stmt.namePtr != 0) {
      let nm = stmt.nameView();
      if (lspPrefixMatches(nm, prefix) && lspMarkSeen(seenHeadPtr, nm)) {
        let db = new ByteBuffer(32);
        if (stmt.resolvedType != 0 && ctx != null) lspWriteTypeName(db, ctx, stmt.resolvedType);
        else if (stmt.typeNode != null) lspWriteTypeNodeText(db, stmt.typeNode);
        lspWriteCompletionItem(b, firstPtr, nm, COMP_VARIABLE, db.toView());
      }
    }
    return;
  }
  if (k == NodeKind.Block) {
    let ch = stmt.firstChild;
    while (ch != null) {
      lspCollectLocalsCompletion(ch, prefix, ctx, b, firstPtr, seenHeadPtr);
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.If) {
    lspCollectLocalsCompletion(stmt.right, prefix, ctx, b, firstPtr, seenHeadPtr);
    lspCollectLocalsCompletion(stmt.extra, prefix, ctx, b, firstPtr, seenHeadPtr);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    lspCollectLocalsCompletion(stmt.right, prefix, ctx, b, firstPtr, seenHeadPtr);
    return;
  }
  if (k == NodeKind.For) {
    lspCollectLocalsCompletion(stmt.extra, prefix, ctx, b, firstPtr, seenHeadPtr);
    lspCollectLocalsCompletion(stmt.firstChild, prefix, ctx, b, firstPtr, seenHeadPtr);
    return;
  }
  if (k == NodeKind.Try) {
    lspCollectLocalsCompletion(stmt.left, prefix, ctx, b, firstPtr, seenHeadPtr);
    lspCollectLocalsCompletion(stmt.right, prefix, ctx, b, firstPtr, seenHeadPtr);
  }
}

function lspSymKindToCompKind(sk: i32): i32 {
  if (sk == LSP_SYM_FUNCTION) return COMP_FUNCTION;
  if (sk == LSP_SYM_STRUCT) return COMP_STRUCT;
  if (sk == LSP_SYM_CLASS) return COMP_CLASS;
  if (sk == LSP_SYM_ENUM) return COMP_ENUM;
  if (sk == LSP_SYM_INTERFACE) return COMP_INTERFACE;
  if (sk == LSP_SYM_TYPE_PARAM) return COMP_TYPE_PARAM;
  return COMP_VARIABLE;
}

function lspIsAsciiUpper(c: i32): bool {
  return c >= 65 && c <= 90;
}

function lspIsAsciiAlpha(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

function lspIsJsxTagNameChar(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || (c >= 48 && c <= 57) || c == 95 || c == 45 || c == 46;
}

function lspIsMsxDoc(doc: LspDoc?): bool {
  if (doc == null) return false;
  if (doc.fsPath.endsWith(".msx") || doc.uri.endsWith(".msx")) return true;
  return false;
}

function lspIsJsxStartAllowedBefore(data: u8*, ltPos: i32, jsxDepth: i32): bool {
  unsafe { let p = ltPos - 1;
    while (p >= 0 && ((data[p] as i32) == 32 || (data[p] as i32) == 9 || (data[p] as i32) == 13)) p -= 1;
    if (p < 0) return true;
    let prev = data[p] as i32;
    if (
    prev == 40 || prev == 61 || prev == 44 || prev == 58 || prev == 63 ||
    prev == 123 || prev == 91 || prev == 62 || prev == 59 || prev == 38 ||
    prev == 124 || prev == 33 || prev == 10
    ) {
      return true;
    }
    if (jsxDepth > 0 && (prev == 125 || prev == 34 || prev == 39)) {
      return true;
    }
    if (p == ltPos - 1 && lspIsIdentChar(prev)) {
      return false;
    }
    if (lspIsIdentChar(prev)) {
      let we = p + 1;
      let ws = p;
      while (ws > 0 && lspIsIdentChar(data[ws - 1] as i32)) ws -= 1;
      let w = String.new((data as usize) + (ws as usize), (we - ws) as isize);
      if (
      w.equals("return") || w.equals("else") || w.equals("yield") ||
      w.equals("throw") || w.equals("await") || w.equals("case") || w.equals("default")
      ) {
        return true;
      }
      if (jsxDepth > 0) return true;
      return false;
    }
    if (jsxDepth > 0) return true; }
  return false;
}

// Detects if `(line0, col0)` is positioned on a PascalCase JSX `<ComponentName ...>` or `</ComponentName>` tag name.
function lspDetectJsxComponentTagAt(doc: LspDoc, line0: i32, col0: i32): String {
  if (doc.textPtr == 0 || doc.textLen <= 0 || line0 < 0 || col0 < 0) return String.new(0, 0);
  unsafe { let bounds = alloc(8) as i32*;
    let word = lspDocExtractWordRangeAt(doc, line0, col0, bounds, (bounds as usize + 4) as i32*);
    if (word.len <= 0 || !lspIsAsciiUpper(word.data[0] as i32)) return String.new(0, 0);
    let lb = alloc(8) as i32*;
    if (!lspGetLineBounds(doc, line0, lb, (lb as usize + 4) as i32*)) return String.new(0, 0);
    let data = doc.textPtr as u8*;
    let ls = lb[0];
    let ws = ls + bounds[0];
    if (ws > ls && (data[ws - 1] as i32) == 60) { // '<ComponentName'
      return word;
    }
    if (ws > ls + 1 && (data[ws - 1] as i32) == 47 && (data[ws - 2] as i32) == 60) { // '</ComponentName'
      return word;
    } }
  return String.new(0, 0);
}

// Detects if byte offset `cursor` is inside a PascalCase `<ComponentName | ...>` opening tag attribute position.
function lspDetectJsxOpenTagAttrComponent(doc: LspDoc, cursor: i32): String {
  if (doc.textPtr == 0 || doc.textLen <= 0 || cursor <= 0) return String.new(0, 0);
  let limit = cursor if cursor <= doc.textLen else doc.textLen;
  unsafe { let data = doc.textPtr as u8*;
    let i = 0;
    let inTag = false;
    let tagStart = -1;
    let tagEnd = -1;
    let sawWsAfterTag = false;
    let afterEq = false;
    let tagExprDepth = 0;
    let jsxDepth = 0;
    let inBlockComment = false;

    while (i < limit) {
      let c = data[i] as i32;
      if (inBlockComment) {
        if (c == 42 && i + 1 < limit && (data[i + 1] as i32) == 47) {
          inBlockComment = false;
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (c == 47 && i + 1 < limit && (data[i + 1] as i32) == 47 && (!inTag || tagExprDepth > 0)) {
        while (i < limit && (data[i] as i32) != 10) i += 1;
        continue;
      }
      if (c == 47 && i + 1 < limit && (data[i + 1] as i32) == 42 && (!inTag || tagExprDepth > 0)) {
        inBlockComment = true;
        i += 2;
        continue;
      }
      if (c == 34 || c == 39) {
        let q = c;
        i += 1;
        while (i < limit) {
          let ch = data[i] as i32;
          if (ch == 92 && i + 1 < limit) { i += 2; continue; }
          i += 1;
          if (ch == q) break;
        }
        if (inTag && tagExprDepth == 0) afterEq = false;
        continue;
      }

      if (inTag) {
        if (tagExprDepth > 0) {
          if (c == 123) tagExprDepth += 1;
          else if (c == 125) {
            tagExprDepth -= 1;
            if (tagExprDepth == 0) afterEq = false;
          }
          i += 1;
          continue;
        }
        if (c == 123) { // '{'
          tagExprDepth = 1;
          i += 1;
          continue;
        }
        if (c == 47 && i + 1 < limit && (data[i + 1] as i32) == 62) { // '/>'
          inTag = false;
          tagStart = -1;
          tagEnd = -1;
          sawWsAfterTag = false;
          afterEq = false;
          i += 2;
          continue;
        }
        if (c == 62) { // '>'
          inTag = false;
          tagStart = -1;
          tagEnd = -1;
          sawWsAfterTag = false;
          afterEq = false;
          jsxDepth += 1;
          i += 1;
          continue;
        }
        if (c == 61) { // '='
          afterEq = true;
          i += 1;
          continue;
        }
        if (c == 32 || c == 9 || c == 10 || c == 13) {
          if (i >= tagEnd) sawWsAfterTag = true;
          i += 1;
          continue;
        }
        if (afterEq && lspIsIdentChar(c)) {
          while (i < limit && lspIsIdentChar(data[i] as i32)) i += 1;
          afterEq = false;
          continue;
        }
        i += 1;
        continue;
      }

      if (c == 60 && i + 1 < limit) { // '<'
        let nxt = data[i + 1] as i32;
        if (nxt == 47) { // '</'
          if (jsxDepth > 0) jsxDepth -= 1;
          i += 2;
          while (i < limit && (data[i] as i32) != 62) i += 1;
          if (i < limit) i += 1;
          continue;
        }
        if (nxt == 62 && lspIsJsxStartAllowedBefore(data, i, jsxDepth)) { // '<>'
          jsxDepth += 1;
          i += 2;
          continue;
        }
        if (lspIsAsciiAlpha(nxt) && lspIsJsxStartAllowedBefore(data, i, jsxDepth)) {
          let ts = i + 1;
          let te = ts;
          while (te < limit && lspIsJsxTagNameChar(data[te] as i32)) te += 1;
          inTag = true;
          tagStart = ts;
          tagEnd = te;
          sawWsAfterTag = false;
          afterEq = false;
          tagExprDepth = 0;
          i = te;
          continue;
        }
      }
      i += 1;
    }

    if (inTag && tagExprDepth == 0 && !inBlockComment && sawWsAfterTag && !afterEq && tagStart >= 0 && tagEnd > tagStart) {
      let firstCh = data[tagStart] as i32;
      if (lspIsAsciiUpper(firstCh)) {
        return String.new(doc.textPtr + (tagStart as usize), (tagEnd - tagStart) as isize);
      }
    } }
  return String.new(0, 0);
}

function lspCollectStructFieldsOnly(
doc: LspDoc,
typeName: String,
prefix: String,
b: ByteBuffer,
firstPtr: i32*,
seenHeadPtr: usize*,
depth: i32
): void {
  if (depth > 8 || typeName.len <= 0) return;
  let ctx = lspActiveCheckCtx(doc);
  if (ctx != null) {
    let stPtr = ctx.findStruct(typeName.data as usize, typeName.len as i32);
    if (stPtr != 0) {
      unsafe { let st = stPtr as StructInfo;
        let fp = st.firstField;
        while (fp != 0) {
          let fi = fp as FieldInfo;
          if (fi.namePtr != 0 && fi.nameLen > 0) {
            let fname = String.new(fi.namePtr, fi.nameLen as isize);
            if (lspPrefixMatches(fname, prefix) && lspMarkSeen(seenHeadPtr, fname)) {
              let db = new ByteBuffer(32);
              lspWriteTypeName(db, ctx, fi.nominalTypeId if fi.nominalTypeId != 0 else fi.typeId);
              lspWriteCompletionItem(b, firstPtr, fname, COMP_FIELD, db.toView());
            }
          }
          fp = fi.next;
        }
        if (st.baseStructId >= 0) {
          let bp = ctx.findStructById(st.baseStructId);
          if (bp != 0) {
            let bst = bp as StructInfo;
            if (bst.namePtr != 0 && bst.nameLen > 0) {
              lspCollectStructFieldsOnly(doc, String.new(bst.namePtr, bst.nameLen as isize), prefix, b, firstPtr, seenHeadPtr, depth + 1);
            }
          }
        } }
    }
  }

  let decl = lspFindTypeDeclAcrossWorkspace(doc, typeName);
  if (decl == null) return;
  if (decl.kind != NodeKind.Struct && decl.kind != NodeKind.Class) return;
  let ch = decl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Field && ch.nameLen > 0) {
      let fnm = ch.nameView();
      if (lspPrefixMatches(fnm, prefix) && lspMarkSeen(seenHeadPtr, fnm)) {
        let db = new ByteBuffer(32);
        if (ch.typeNode != null) lspWriteTypeNodeText(db, ch.typeNode);
        lspWriteCompletionItem(b, firstPtr, fnm, COMP_FIELD, db.toView());
      }
    }
    ch = ch.next;
  }
  if (decl.right != null && decl.right.nameLen > 0) {
    lspCollectStructFieldsOnly(doc, decl.right.nameView(), prefix, b, firstPtr, seenHeadPtr, depth + 1);
  }
}

function lspResolveComponentPropsTypeName(doc: LspDoc, compName: String): String {
  if (compName.len <= 0) return String.new(0, 0);
  let ctx = lspActiveCheckCtx(doc);
  if (ctx != null) {
    let fPtr = ctx.findFunction(compName.data as usize, compName.len as i32);
    if (fPtr != 0) {
      unsafe { let fi = fPtr as FunctionInfo;
        if (fi.paramCount >= 1 && (fi.paramTypesPtr as usize) != 0) {
          let p0Ty = (fi.paramTypesPtr as i32*)[0];
          while (isNullableType(p0Ty)) p0Ty = unwrapNullable(p0Ty);
          while (isTypedPtr(p0Ty)) p0Ty = ptrElemType(p0Ty);
          if (isStructId(p0Ty)) {
            let stPtr = ctx.findStructById(p0Ty - TY_STRUCT_BASE);
            if (stPtr != 0) {
              let st = stPtr as StructInfo;
              if (st.namePtr != 0 && st.nameLen > 0) {
                let sn = String.new(st.namePtr, st.nameLen as isize);
                if (!sn.equals("MsxProp")) return sn;
              }
            }
          }
        } }
    }
  }
  unsafe { let ctxOut = alloc(sizeof(usize) as usize) as usize*;
    ctxOut[0] = 0;
    let fnNode = lspFindFnAcrossWorkspace(doc, compName, ctxOut);
    if (fnNode != null) {
      let p = fnNode.firstChild;
      while (p != null) {
        if (p.kind == NodeKind.Param) {
          if (p.resolvedType != 0 && ctxOut[0] != 0) {
            let fCtx = ctxOut[0] as CheckContext;
            let ty = p.resolvedType;
            while (isNullableType(ty)) ty = unwrapNullable(ty);
            while (isTypedPtr(ty)) ty = ptrElemType(ty);
            if (isStructId(ty)) {
              let stPtr = fCtx.findStructById(ty - TY_STRUCT_BASE);
              if (stPtr != 0) {
                let st = stPtr as StructInfo;
                if (st.namePtr != 0 && st.nameLen > 0) {
                  let sn = String.new(st.namePtr, st.nameLen as isize);
                  if (!sn.equals("MsxProp")) return sn;
                }
              }
            }
          }
          if (p.typeNode != null && p.typeNode.nameLen > 0) {
            let cand = lspStripTypeDecorators(p.typeNode.nameView());
            if (cand.len > 0 && !cand.equals("MsxProp")) {
              let tDecl = lspFindTypeDeclAcrossWorkspace(doc, cand);
              if (tDecl != null && (tDecl.kind == NodeKind.Struct || tDecl.kind == NodeKind.Class)) {
                return cand;
              }
            }
          }
          break;
        }
        p = p.next;
      }
    } }
  return String.new(0, 0);
}

export function lspHandleCompletion(doc: LspDoc?, line0: i32, col0: i32): String {
  if (doc == null || doc.textPtr == 0) return "{\"isIncomplete\":false,\"items\":[]}";
  let cursor = lspLineCol0ToByte(doc.textPtr, doc.textLen, line0, col0);
  unsafe { let data = doc.textPtr as u8*;
    let lineStart = cursor;
    while (lineStart > 0 && (data[lineStart - 1] as i32) != 10) lineStart -= 1;

    // Extract partial identifier immediately before cursor.
    let ps = cursor;
    while (ps > lineStart && lspIsIdentChar(data[ps - 1] as i32)) ps -= 1;
    let prefix = String.new(doc.textPtr + (ps as usize), (cursor - ps) as isize);

    let b = new ByteBuffer(512);
    let firstBuf = alloc(4) as i32*;
    firstBuf[0] = 1;
    let seenBuf = alloc(sizeof(usize) as usize) as usize*;
    seenBuf[0] = 0;

    b.writeString("{\"isIncomplete\":false,\"items\":[" as u8*);

    // Dot-probe: `receiver.prefix`
    let checkDot = ps;
    while (checkDot > lineStart && ((data[checkDot - 1] as i32) == 32 || (data[checkDot - 1] as i32) == 9)) checkDot -= 1;
    if (checkDot > lineStart && (data[checkDot - 1] as i32) == 46) {
      let rs = checkDot - 1;
      while (rs > lineStart && ((data[rs - 1] as i32) == 32 || (data[rs - 1] as i32) == 9)) rs -= 1;
      // Skip balanced (...) or [...] before dot.
      while (rs > lineStart) {
        let prevC = data[rs - 1] as i32;
        if (prevC == 41 || prevC == 93) {
          let closeC = prevC;
          let openC = 40 if prevC == 41 else 91;
          let depth = 1;
          rs -= 1;
          while (rs > lineStart && depth > 0) {
            let ch = data[rs - 1] as i32;
            if (ch == closeC) depth += 1;
            else if (ch == openC) depth -= 1;
            rs -= 1;
          }
          continue;
        }
        break;
      }
      let rEnd = rs;
      while (rs > lineStart && lspIsIdentChar(data[rs - 1] as i32)) rs -= 1;
      if (rEnd > rs) {
        let recv = String.new(doc.textPtr + (rs as usize), (rEnd - rs) as isize);
        let recvType = lspResolveReceiverTypeName(doc, recv, line0);
        if (recvType.len > 0) {
          lspCollectStructMembers(doc, recvType, prefix, b, firstBuf, seenBuf, 0);
        }
      }
      b.writeString("]}" as u8*);
      return b.toView();
    }

    // JSX component attribute completion: `<ComponentName | ...>`
    let jsxComp = lspDetectJsxOpenTagAttrComponent(doc, cursor);
    if (jsxComp.len > 0) {
      let propsTypeName = lspResolveComponentPropsTypeName(doc, jsxComp);
      if (propsTypeName.len > 0) {
        lspCollectStructFieldsOnly(doc, propsTypeName, prefix, b, firstBuf, seenBuf, 0);
        b.writeString("]}" as u8*);
        return b.toView();
      }
    }

    // Bare identifier completion: locals, params, doc/workspace symbols, keywords.
    let prog = lspActiveProg(doc);
    let ctx = lspActiveCheckCtx(doc);
    if (prog != null) {
      let encFn = lspFindEnclosingFn(prog, line0 + 1);
      if (encFn != null) {
        let p = encFn.firstChild;
        while (p != null) {
          if (p.kind == NodeKind.Param && p.nameLen > 0) {
            let pn = p.nameView();
            if (lspPrefixMatches(pn, prefix) && lspMarkSeen(seenBuf, pn)) {
              let db = new ByteBuffer(32);
              if (p.resolvedType != 0 && ctx != null) lspWriteTypeName(db, ctx, p.resolvedType);
              else if (p.typeNode != null) lspWriteTypeNodeText(db, p.typeNode);
              lspWriteCompletionItem(b, firstBuf, pn, COMP_VARIABLE, db.toView());
            }
          }
          p = p.next;
        }
        lspCollectLocalsCompletion(encFn.right, prefix, ctx, b, firstBuf, seenBuf);
      }
    }

    // Open & workspace docs top-level symbols
    let w = lspGetWorkspace();
    let curDoc = w.docsHead;
    while (curDoc != null) {
      let sym = lspActiveSymbols(curDoc);
      while (sym != null) {
        if (lspPrefixMatches(sym.name, prefix) && lspMarkSeen(seenBuf, sym.name)) {
          let detail: String = "";
          if (sym.lspKind == LSP_SYM_FUNCTION) detail = "function";
          else if (sym.lspKind == LSP_SYM_STRUCT) detail = "struct";
          else if (sym.lspKind == LSP_SYM_CLASS) detail = "class";
          else if (sym.lspKind == LSP_SYM_ENUM) detail = "enum";
          lspWriteCompletionItem(b, firstBuf, sym.name, lspSymKindToCompKind(sym.lspKind), detail);
        }
        sym = sym.next;
      }
      curDoc = curDoc.next;
    }

    // GLR-state-aware keyword completions from comb table, falling back to full LSPT keyword table.
    let docSrc = String.new(doc.textPtr, doc.textLen as isize);
    let maxGlrKw = 64;
    let glrKwToks = alloc((maxGlrKw as usize) * 4) as i32*;
    let glrKwCount = aotGlrValidKeywordsAtOffset(docSrc, cursor, glrKwToks, maxGlrKw);
    if (glrKwCount > 0) {
      for (let gi = 0; gi < glrKwCount; gi += 1) {
        let tid = (((glrKwToks as usize) + (gi as usize) * 4) as i32*)[0];
        let kw = aotGlrSymNameForTok(tid);
        if (kw.len > 0 && lspPrefixMatches(kw, prefix) && lspMarkSeen(seenBuf, kw)) {
          lspWriteCompletionItem(b, firstBuf, kw, COMP_KEYWORD, "keyword");
        }
      }
    }
    let lsptPtr = aotGlrLsptTable();
    if (lsptPtr != 0) {
      let lt = lsptPtr as GlrLsptTable;
      let kSz = sizeof(GlrLsptCompKw) as usize;
      for (let ki = 0; ki < lt.compKwCount; ki += 1) {
        let ke = (lt.compKwsPtr + (ki as usize) * kSz) as GlrLsptCompKw;
        if (ke.len <= 0) continue;
        // When GLR state succeeded, still offer primitive types; skip unrelated keywords.
        if (glrKwCount > 0 && ke.compKind != COMP_TYPE_PARAM) continue;
        let kw = String.new(ke.ptr, ke.len as isize);
        if (lspPrefixMatches(kw, prefix) && lspMarkSeen(seenBuf, kw)) {
          let ckind = COMP_TYPE_PARAM if ke.compKind == COMP_TYPE_PARAM else COMP_KEYWORD;
          let detail: String = "keyword";
          if (ke.compKind == COMP_TYPE_PARAM) detail = "type";
          lspWriteCompletionItem(b, firstBuf, kw, ckind, detail);
        }
      }
    }

    b.writeString("]}" as u8*);
    return b.toView(); }
}

// ---------------------------------------------------------------------------
// 2. textDocument/signatureHelp
// ---------------------------------------------------------------------------

export function lspHandleSignatureHelp(doc: LspDoc?, line0: i32, col0: i32): String {
  if (doc == null || doc.textPtr == 0) return "null";
  let cursor = lspLineCol0ToByte(doc.textPtr, doc.textLen, line0, col0);
  unsafe { let data = doc.textPtr as u8*;

    // Walk backwards to locate the enclosing unclosed '(' and count top-level commas.
    let depth = 0;
    let commas = 0;
    let openParen = -1;
    let p = cursor - 1;
    while (p >= 0) {
      let c = data[p] as i32;
      if (c == 41 || c == 93 || c == 125) {
        depth += 1;
      } else if (c == 40 || c == 91 || c == 123) {
        if (depth == 0) {
          if (c == 40) {
            openParen = p;
            break;
          }
          return "null";
        }
        depth -= 1;
      } else if (c == 44 && depth == 0) {
        commas += 1;
      } else if (c == 59 && depth == 0) {
        return "null";
      }
      p -= 1;
    }
    if (openParen < 0) return "null";

    // Extract callee name right before '('
    let ce = openParen;
    while (ce > 0 && ((data[ce - 1] as i32) == 32 || (data[ce - 1] as i32) == 9)) ce -= 1;
    let cs = ce;
    while (cs > 0 && lspIsIdentChar(data[cs - 1] as i32)) cs -= 1;
    if (ce <= cs) return "null";
    let callee = String.new(doc.textPtr + (cs as usize), (ce - cs) as isize);

    let fnNode: AstNode? = null;
    let fnCtx: CheckContext? = lspActiveCheckCtx(doc);
    let ctxOut = alloc(sizeof(usize) as usize) as usize*;
    ctxOut[0] = 0;

    // Check if it is a method call `recv.method(`
    if (cs > 0 && (data[cs - 1] as i32) == 46) {
      let re = cs - 1;
      let rs = re;
      while (rs > 0 && lspIsIdentChar(data[rs - 1] as i32)) rs -= 1;
      if (re > rs) {
        let recv = String.new(doc.textPtr + (rs as usize), (re - rs) as isize);
        let recvType = lspResolveReceiverTypeName(doc, recv, line0);
        if (recvType.len > 0) {
          let tDecl = lspFindTypeDeclAcrossWorkspace(doc, recvType);
          if (tDecl != null) {
            let m = tDecl.firstChild;
            while (m != null) {
              if (m.kind == NodeKind.Fn && m.hasName(callee)) {
                fnNode = m;
                break;
              }
              m = m.next;
            }
          }
        }
      }
    }

    let sigLabel = new ByteBuffer(128);
    let paramLabels = new ByteBuffer(128);
    paramLabels.writeByte(91); // '['
    let paramCount = 0;

    if (fnNode == null) {
      if (fnCtx != null) {
        let fPtr = fnCtx.findFunction(callee.data as usize, callee.len as i32);
        if (fPtr != 0) {
          let fi = fPtr as FunctionInfo;
          lspBuildFnSignature(sigLabel, fnCtx, fi);
          let ptPtr = fi.paramTypesPtr as i32*;
          let nPtr = fi.nodePtr;
          let pn: AstNode? = nPtr.firstChild if nPtr != null else null;
          for (let pi = 0; pi < fi.paramCount; pi += 1) {
            let pb = new ByteBuffer(32);
            if (pn != null && pn.kind == NodeKind.Param && pn.nameLen > 0) {
              pb.writeBytes(pn.namePtr as u8*, pn.nameLen as isize);
              pb.writeString(": " as u8*);
            }
            if ((ptPtr as usize) != 0) lspWriteTypeName(pb, fnCtx, ptPtr[pi]);
            else if (pn != null && pn.typeNode != null) lspWriteTypeNodeText(pb, pn.typeNode);
            else pb.writeString("unknown" as u8*);
            if (pi > 0) paramLabels.writeByte(44);
            paramLabels.writeString("{\"label\":" as u8*);
            lspWriteJsonString(paramLabels, pb.toView());
            paramLabels.writeByte(125);
            if (pn != null) pn = pn.next;
            paramCount += 1;
          }
        }
      }
    }

    if (sigLabel.len == 0) {
      if (fnNode == null) {
        fnNode = lspFindFnAcrossWorkspace(doc, callee, ctxOut);
        if (ctxOut[0] != 0) fnCtx = ctxOut[0] as CheckContext;
      }
      if (fnNode == null) return "null";
      lspBuildFnAstSignature(sigLabel, fnCtx, fnNode);
      let pn = fnNode.firstChild;
      while (pn != null) {
        if (pn.kind == NodeKind.Param) {
          let pb = new ByteBuffer(32);
          if (pn.namePtr != 0 && pn.nameLen > 0) {
            pb.writeBytes(pn.namePtr as u8*, pn.nameLen as isize);
            pb.writeString(": " as u8*);
          }
          if (pn.resolvedType != 0 && fnCtx != null) lspWriteTypeName(pb, fnCtx, pn.resolvedType);
          else if (pn.typeNode != null) lspWriteTypeNodeText(pb, pn.typeNode);
          else pb.writeString("unknown" as u8*);
          if (paramCount > 0) paramLabels.writeByte(44);
          paramLabels.writeString("{\"label\":" as u8*);
          lspWriteJsonString(paramLabels, pb.toView());
          paramLabels.writeByte(125);
          paramCount += 1;
        }
        pn = pn.next;
      }
    }
    paramLabels.writeByte(93); // ']'

    let activeParam = commas;
    if (paramCount > 0 && activeParam >= paramCount) activeParam = paramCount - 1;
    if (paramCount == 0) activeParam = 0;

    let res = new ByteBuffer(sigLabel.len + paramLabels.len + 96);
    res.writeString("{\"signatures\":[{\"label\":" as u8*);
    lspWriteJsonString(res, sigLabel.toView());
    res.writeString(",\"parameters\":" as u8*);
    res.writeView(paramLabels.toView());
    res.writeString("}],\"activeSignature\":0,\"activeParameter\":" as u8*);
    res.writeDecimalI32(activeParam);
    res.writeByte(125);
    return res.toView(); }
}

// ---------------------------------------------------------------------------
// Identifier occurrence scanner (respects strings & comments)
// ---------------------------------------------------------------------------

function lspIsDefOrWritePos(data: u8*, n: i32, s: i32, e: i32): bool {
  // Check if preceded by `let`, `const`, `function`, `struct`, `class`, `enum`, `interface`
  let k = s;
  unsafe { while (k > 0 && ((data[k - 1] as i32) == 32 || (data[k - 1] as i32) == 9)) k -= 1; }
  let ke = k;
  unsafe { while (k > 0 && lspIsIdentChar(data[k - 1] as i32)) k -= 1; }
  if (ke > k) {
    let prev = String.new((data as usize) + (k as usize), (ke - k) as isize);
    if (prev.equals("let") || prev.equals("const") || prev.equals("function") || prev.equals("struct") || prev.equals("class") || prev.equals("enum")) {
      return true;
    }
  }
  // Check if followed by `=` (not `==`)
  let a = e;
  unsafe { while (a < n && ((data[a] as i32) == 32 || (data[a] as i32) == 9)) a += 1;
    if (a < n && (data[a] as i32) == 61) {
      if (a + 1 >= n || (data[a + 1] as i32) != 61) return true;
    } }
  return false;
}

// Calls callback-style emit into ByteBuffer for each matching identifier in [rangeStart, rangeEnd).
function lspScanIdentOccurrencesInDoc(
doc: LspDoc,
word: String,
rangeStartLine0: i32,
rangeEndLine0: i32,
skipDotAccess: bool,
mode: i32, // 0 = locations, 1 = highlights, 2 = textEdits
newText: String,
outBuf: ByteBuffer,
firstPtr: i32*
): void {
  if (doc.textPtr == 0 || doc.textLen <= 0 || word.len <= 0) return;
  unsafe { let data = doc.textPtr as u8*;
    let n = doc.textLen;
    let line = 0;
    let col = 0;
    let i = 0;
    let wLen = word.len as i32;

    while (i < n) {
      let c = data[i] as i32;
      if (c == 10) {
        line += 1;
        col = 0;
        i += 1;
        continue;
      }
      // Skip line comment `//`
      if (c == 47 && i + 1 < n && (data[i + 1] as i32) == 47) {
        while (i < n && (data[i] as i32) != 10) i += 1;
        continue;
      }
      // Skip block comment `/* ... */`
      if (c == 47 && i + 1 < n && (data[i + 1] as i32) == 42) {
        i += 2;
        col += 2;
        while (i < n) {
          if ((data[i] as i32) == 10) { line += 1; col = 0; i += 1; continue; }
          if ((data[i] as i32) == 42 && i + 1 < n && (data[i + 1] as i32) == 47) { i += 2; col += 2; break; }
          i += 1;
          col += 1;
        }
        continue;
      }
      // Skip string literal `"..."` or `'...'`
      if (c == 34 || c == 39) {
        let qCh = c;
        i += 1;
        col += 1;
        while (i < n) {
          let ch = data[i] as i32;
          if (ch == 92 && i + 1 < n) { i += 2; col += 2; continue; }
          if (ch == 10) { line += 1; col = 0; i += 1; continue; }
          if (ch == qCh) { i += 1; col += 1; break; }
          i += 1;
          col += 1;
        }
        continue;
      }
      if (lspIsIdentStartChar(c)) {
        let s = i;
        let startCol = col;
        while (i < n && lspIsIdentChar(data[i] as i32)) {
          i += 1;
          col += 1;
        }
        let len = i - s;
        if (len == wLen && line >= rangeStartLine0 && (rangeEndLine0 < 0 || line <= rangeEndLine0)) {
          if (bytesSliceEqual(doc.textPtr + (s as usize), len, word.data as usize, wLen)) {
            if (skipDotAccess && s > 0 && (data[s - 1] as i32) == 46) continue;
            if (firstPtr[0] == 0) outBuf.writeByte(44);
            firstPtr[0] = 0;
            if (mode == 0) {
              outBuf.writeString("{\"uri\":" as u8*);
              lspWriteJsonString(outBuf, doc.uri);
              outBuf.writeString(",\"range\":" as u8*);
              lspWriteRange0Json(outBuf, line, startCol, line, startCol + len);
              outBuf.writeByte(125);
            } else if (mode == 1) {
              let hk = HIGHLIGHT_WRITE if lspIsDefOrWritePos(data, n, s, i) else HIGHLIGHT_READ;
              outBuf.writeString("{\"range\":" as u8*);
              lspWriteRange0Json(outBuf, line, startCol, line, startCol + len);
              outBuf.writeString(",\"kind\":" as u8*);
              outBuf.writeDecimalI32(hk);
              outBuf.writeByte(125);
            } else {
              outBuf.writeString("{\"range\":" as u8*);
              lspWriteRange0Json(outBuf, line, startCol, line, startCol + len);
              outBuf.writeString(",\"newText\":" as u8*);
              lspWriteJsonString(outBuf, newText);
              outBuf.writeByte(125);
            }
          }
        }
        continue;
      }
      i += 1;
      col += 1;
    } }
}

// ---------------------------------------------------------------------------
// 3. textDocument/references
// ---------------------------------------------------------------------------

export function lspHandleReferences(doc: LspDoc?, line0: i32, col0: i32, includeDecl: bool): String {
  if (doc == null) return "[]";
  let word = lspDocExtractWordAt(doc, line0, col0);
  if (word.len <= 0 || lspIsKeyword(word)) return "[]";

  let b = new ByteBuffer(256);
  unsafe { let firstBuf = alloc(4) as i32*;
    firstBuf[0] = 1;
    b.writeByte(91); // '['

    let prog = lspActiveProg(doc);
    let isLocal = false;
    let localStart0 = 0;
    let localEnd0 = -1;
    if (prog != null) {
      let encFn = lspFindEnclosingFn(prog, line0 + 1);
      if (encFn != null && lspFindLocalOrParam(encFn, word) != null) {
        isLocal = true;
        localStart0 = encFn.line - 1;
        let el = encFn.getEndLine();
        localEnd0 = (el - 1) if el >= encFn.line else -1;
      }
    }

    let _inc = includeDecl; // Keep flag wired for API completeness.
    if (isLocal) {
      lspScanIdentOccurrencesInDoc(doc, word, localStart0, localEnd0, true, 0, "", b, firstBuf);
    } else {
      let w = lspGetWorkspace();
      let cur = w.docsHead;
      while (cur != null) {
        if (lspIsCancelled()) break;
        lspScanIdentOccurrencesInDoc(cur, word, 0, -1, false, 0, "", b, firstBuf);
        cur = cur.next;
      }
    } }

  b.writeByte(93); // ']'
  return b.toView();
}

// ---------------------------------------------------------------------------
// 4. textDocument/documentHighlight
// ---------------------------------------------------------------------------

export function lspHandleDocumentHighlight(doc: LspDoc?, line0: i32, col0: i32): String {
  if (doc == null) return "[]";
  let word = lspDocExtractWordAt(doc, line0, col0);
  if (word.len <= 0 || lspIsKeyword(word)) return "[]";

  let b = new ByteBuffer(256);
  unsafe { let firstBuf = alloc(4) as i32*;
    firstBuf[0] = 1;
    b.writeByte(91);

    let prog = lspActiveProg(doc);
    let startLine0 = 0;
    let endLine0 = -1;
    if (prog != null) {
      let encFn = lspFindEnclosingFn(prog, line0 + 1);
      if (encFn != null && lspFindLocalOrParam(encFn, word) != null) {
        startLine0 = encFn.line - 1;
        let el = encFn.getEndLine();
        endLine0 = (el - 1) if el >= encFn.line else -1;
      }
    }
    lspScanIdentOccurrencesInDoc(doc, word, startLine0, endLine0, true, 1, "", b, firstBuf); }
  b.writeByte(93);
  return b.toView();
}

// ---------------------------------------------------------------------------
// 5. textDocument/prepareRename & textDocument/rename
// ---------------------------------------------------------------------------

export function lspHandlePrepareRename(doc: LspDoc?, line0: i32, col0: i32): String {
  if (doc == null) return "null";
  unsafe { let bounds = alloc(8) as i32*;
    let word = lspDocExtractWordRangeAt(doc, line0, col0, bounds, (bounds as usize + 4) as i32*);
    if (word.len <= 0 || lspIsKeyword(word)) return "null";
    let b = new ByteBuffer(128);
    b.writeString("{\"range\":" as u8*);
    lspWriteRange0Json(b, line0, bounds[0], line0, bounds[1]);
    b.writeString(",\"placeholder\":" as u8*);
    lspWriteJsonString(b, word);
    b.writeByte(125);
    return b.toView(); }
}

export function lspIsValidIdentifier(name: String): bool {
  if (name.len <= 0) return false;
  unsafe { if (!lspIsIdentStartChar(name.data[0] as i32)) return false; }
  for (let i: isize = 1; i < name.len; i += 1) {
    unsafe { if (!lspIsIdentChar(name.data[i] as i32)) return false; }
  }
  return !lspIsKeyword(name);
}

export function lspHandleRename(doc: LspDoc?, line0: i32, col0: i32, newName: String): String {
  if (doc == null) return "null";
  let word = lspDocExtractWordAt(doc, line0, col0);
  if (word.len <= 0 || lspIsKeyword(word)) return "null";

  let b = new ByteBuffer(256);
  b.writeString("{\"changes\":{" as u8*);
  let firstDoc = true;
  let prog = lspActiveProg(doc);
  let isLocal = false;
  let localStart0 = 0;
  let localEnd0 = -1;
  if (prog != null) {
    let encFn = lspFindEnclosingFn(prog, line0 + 1);
    if (encFn != null && lspFindLocalOrParam(encFn, word) != null) {
      isLocal = true;
      localStart0 = encFn.line - 1;
      let el = encFn.getEndLine();
      localEnd0 = (el - 1) if el >= encFn.line else -1;
    }
  }

  unsafe { let firstEditBuf = alloc(4) as i32*;
    if (isLocal) {
      let edits = new ByteBuffer(128);
      firstEditBuf[0] = 1;
      lspScanIdentOccurrencesInDoc(doc, word, localStart0, localEnd0, true, 2, newName, edits, firstEditBuf);
      if (edits.len > 0) {
        lspWriteJsonString(b, doc.uri);
        b.writeString(":[" as u8*);
        b.writeView(edits.toView());
        b.writeByte(93);
      }
    } else {
      let w = lspGetWorkspace();
      let cur = w.docsHead;
      while (cur != null) {
        let edits = new ByteBuffer(128);
        firstEditBuf[0] = 1;
        lspScanIdentOccurrencesInDoc(cur, word, 0, -1, false, 2, newName, edits, firstEditBuf);
        if (edits.len > 0) {
          if (!firstDoc) b.writeByte(44);
          firstDoc = false;
          lspWriteJsonString(b, cur.uri);
          b.writeString(":[" as u8*);
          b.writeView(edits.toView());
          b.writeByte(93);
        }
        cur = cur.next;
      }
    } }

  b.writeString("}}" as u8*);
  return b.toView();
}

// ---------------------------------------------------------------------------
// 6. textDocument/inlayHints
// ---------------------------------------------------------------------------

function lspEmitInlayHintsStmt(
stmt: AstNode?,
prog: AstNode,
ctx: CheckContext?,
startLine1: i32,
endLine1: i32,
b: ByteBuffer,
firstPtr: i32*
): void {
  if (stmt == null) return;
  let k = stmt.kind;
  if (k == NodeKind.Let) {
    if (stmt.typeNode == null && stmt.nameLen > 0 && stmt.line >= startLine1 && (endLine1 < 0 || stmt.line <= endLine1)) {
      let tyStr = String.new(0, 0);
      if (stmt.resolvedType != 0 && ctx != null) {
        let tb = new ByteBuffer(32);
        lspWriteTypeName(tb, ctx, stmt.resolvedType);
        tyStr = tb.toView();
      } else if (stmt.left != null) {
        tyStr = lspInferExprTypeName(prog, ctx, stmt.left);
      }
      if (tyStr.len > 0 && !tyStr.equals("unknown") && !tyStr.equals("<error>")) {
        unsafe { if (firstPtr[0] == 0) b.writeByte(44);
          firstPtr[0] = 0; }
        let lbl = new ByteBuffer(tyStr.len + 4);
        lbl.writeString(": " as u8*);
        lbl.writeView(tyStr);
        let posLine0 = (stmt.line - 1) if stmt.line > 0 else 0;
        // `let <name>` -> place hint right after `<name>`
        let posCol0 = (stmt.col - 1) + 4 + stmt.nameLen;
        b.writeString("{\"position\":{\"line\":" as u8*);
        b.writeDecimalI32(posLine0);
        b.writeString(",\"character\":" as u8*);
        b.writeDecimalI32(posCol0);
        b.writeString("},\"label\":" as u8*);
        lspWriteJsonString(b, lbl.toView());
        b.writeString(",\"kind\":1,\"paddingLeft\":false}" as u8*);
      }
    }
    return;
  }
  if (k == NodeKind.Block) {
    let ch = stmt.firstChild;
    while (ch != null) {
      lspEmitInlayHintsStmt(ch, prog, ctx, startLine1, endLine1, b, firstPtr);
      ch = ch.next;
    }
    return;
  }
  if (k == NodeKind.If) {
    lspEmitInlayHintsStmt(stmt.right, prog, ctx, startLine1, endLine1, b, firstPtr);
    lspEmitInlayHintsStmt(stmt.extra, prog, ctx, startLine1, endLine1, b, firstPtr);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    lspEmitInlayHintsStmt(stmt.right, prog, ctx, startLine1, endLine1, b, firstPtr);
    return;
  }
  if (k == NodeKind.For) {
    lspEmitInlayHintsStmt(stmt.extra, prog, ctx, startLine1, endLine1, b, firstPtr);
    lspEmitInlayHintsStmt(stmt.firstChild, prog, ctx, startLine1, endLine1, b, firstPtr);
    return;
  }
  if (k == NodeKind.Try) {
    lspEmitInlayHintsStmt(stmt.left, prog, ctx, startLine1, endLine1, b, firstPtr);
    lspEmitInlayHintsStmt(stmt.right, prog, ctx, startLine1, endLine1, b, firstPtr);
  }
}

export function lspHandleInlayHints(doc: LspDoc?, startLine0: i32, endLine0: i32): String {
  if (doc == null) return "[]";
  let prog = lspActiveProg(doc);
  if (prog == null) return "[]";
  let ctx = lspActiveCheckCtx(doc);
  let b = new ByteBuffer(256);
  unsafe { let firstBuf = alloc(4) as i32*;
    firstBuf[0] = 1;
    b.writeByte(91);

    let s1 = (startLine0 + 1) if startLine0 >= 0 else 1;
    let e1 = (endLine0 + 1) if endLine0 >= 0 else -1;
    let cur = prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn || cur.kind == NodeKind.MacroFn) {
        lspEmitInlayHintsStmt(cur.right, prog, ctx, s1, e1, b, firstBuf);
      }
      cur = cur.next;
    } }
  b.writeByte(93);
  return b.toView();
}

// ---------------------------------------------------------------------------
// 7. textDocument/semanticTokens/full
// ---------------------------------------------------------------------------

function lspClassifyIdentSemanticToken(doc: LspDoc, word: String, line0: i32): i32 {
  if (lspIsPrimitiveTypeName(word)) return ST_TYPE;
  let prog = lspActiveProg(doc);
  if (prog != null) {
    let encFn = lspFindEnclosingFn(prog, line0 + 1);
    if (encFn != null) {
      let local = lspFindLocalOrParam(encFn, word);
      if (local != null) {
        if (local.kind == NodeKind.Param) return ST_PARAMETER;
        return ST_VARIABLE;
      }
    }
  }
  let sym = lspActiveSymbols(doc);
  while (sym != null) {
    if (sym.name.equals(word)) {
      if (sym.lspKind == LSP_SYM_FUNCTION) return ST_FUNCTION;
      if (sym.lspKind == LSP_SYM_STRUCT) return ST_STRUCT;
      if (sym.lspKind == LSP_SYM_CLASS) return ST_CLASS;
      if (sym.lspKind == LSP_SYM_ENUM) return ST_ENUM;
      if (sym.lspKind == LSP_SYM_INTERFACE) return ST_INTERFACE;
      if (sym.lspKind == LSP_SYM_TYPE_PARAM) return ST_TYPE;
      return ST_VARIABLE;
    }
    sym = sym.next;
  }
  let ctx = lspActiveCheckCtx(doc);
  if (ctx != null) {
    if (ctx.findFunction(word.data as usize, word.len as i32) != 0) return ST_FUNCTION;
    if (ctx.findStruct(word.data as usize, word.len as i32) != 0) return ST_STRUCT;
    if (ctx.findGlobal(word.data as usize, word.len as i32) != 0) return ST_VARIABLE;
    if (ctx.findNewtype(word.data as usize, word.len as i32) != 0) return ST_TYPE;
  }
  return ST_VARIABLE;
}

function lspEmitSemanticTok(
b: ByteBuffer,
firstPtr: i32*,
prevLinePtr: i32*,
prevColPtr: i32*,
line: i32,
col: i32,
len: i32,
tokType: i32,
tokMod: i32
): void {
  if (len <= 0) return;
  unsafe { let dLine = line - prevLinePtr[0];
    let dCol = col if dLine > 0 else (col - prevColPtr[0]);
    if (dLine < 0 || dCol < 0) return;
    if (firstPtr[0] == 0) b.writeByte(44);
    firstPtr[0] = 0;
    b.writeDecimalI32(dLine);
    b.writeByte(44);
    b.writeDecimalI32(dCol); }
  b.writeByte(44);
  b.writeDecimalI32(len);
  b.writeByte(44);
  b.writeDecimalI32(tokType);
  b.writeByte(44);
  b.writeDecimalI32(tokMod);
  unsafe { prevLinePtr[0] = line;
    prevColPtr[0] = col; }
}

function lspAdvanceLineCol(
data: u8*,
target: i32,
posPtr: i32*,
linePtr: i32*,
colPtr: i32*
): void {
  unsafe { let pos = posPtr[0];
    let line = linePtr[0];
    let col = colPtr[0];
    while (pos < target) {
      if ((data[pos] as i32) == 10) {
        line += 1;
        col = 0;
      } else {
        col += 1;
      }
      pos += 1;
    }
    posPtr[0] = pos;
    linePtr[0] = line;
    colPtr[0] = col; }
}

function lspEmitSpanSemanticToks(
b: ByteBuffer,
data: u8*,
start: i32,
end: i32,
semKind: i32,
firstPtr: i32*,
prevLinePtr: i32*,
prevColPtr: i32*,
curPosPtr: i32*,
curLinePtr: i32*,
curColPtr: i32*
): void {
  if (end <= start || semKind < 0) return;
  lspAdvanceLineCol(data, start, curPosPtr, curLinePtr, curColPtr);
  let segStart = start;
  unsafe { let line = curLinePtr[0];
    let col = curColPtr[0];
    let p = start;
    while (p < end) {
      if ((data[p] as i32) == 10) {
        if (p > segStart) {
          lspEmitSemanticTok(b, firstPtr, prevLinePtr, prevColPtr, line, col, p - segStart, semKind, 0);
        }
        line += 1;
        col = 0;
        p += 1;
        segStart = p;
        continue;
      }
      p += 1;
    }
    if (p > segStart) {
      lspEmitSemanticTok(b, firstPtr, prevLinePtr, prevColPtr, line, col, p - segStart, semKind, 0);
    }
    let endCol = col + (p - segStart);
    curPosPtr[0] = end;
    curLinePtr[0] = line;
    curColPtr[0] = endCol; }
}

export function lspHandleSemanticTokensFull(doc: LspDoc?): String {
  if (doc == null || doc.textPtr == 0 || doc.textLen <= 0) return "{\"data\":[]}";
  let lex = aotGlrAuxLexer();
  if (lex == null) return "{\"data\":[]}";
  unsafe { let data = doc.textPtr as u8*;
    let n = doc.textLen;

    lex.resetForSource(doc.textPtr, n);
    lex.setRecordTrivia(true);
    lex.setRecordModeSnapshots(false);
    lex.tokenize();

    let b = new ByteBuffer(512);
    let state = alloc(24) as i32*;
    state[0] = 1; // first
    state[1] = 0; // prevLine
    state[2] = 0; // prevCol
    state[3] = 0; // curPos
    state[4] = 0; // curLine
    state[5] = 0; // curCol
    let firstPtr = state;
    let prevLinePtr = (state as usize + 4) as i32*;
    let prevColPtr = (state as usize + 8) as i32*;
    let curPosPtr = (state as usize + 12) as i32*;
    let curLinePtr = (state as usize + 16) as i32*;
    let curColPtr = (state as usize + 20) as i32*;

    b.writeString("{\"data\":[" as u8*);
    let ti = 0;
    let tCnt = lex.tokCount;
    let ci = 0;
    let cCnt = lex.triviaCount;
    let prevTokEnd = -1;

    while (ti < tCnt || ci < cCnt) {
      // Advance trivia cursor to next comment trivia span.
      while (ci < cCnt) {
        let tr = lex.triviaAt(ci) as TriviaSpan;
        if (tr.kind == TRIVIA_LINE_COMMENT || tr.kind == TRIVIA_BLOCK_COMMENT) break;
        ci += 1;
      }
      let hasTok = ti < tCnt;
      let tok: Token = lex.tokenAt(ti) as Token if hasTok else (0 as Token);
      if (hasTok && tok.kind == LEX_EOF) {
        hasTok = false;
        ti = tCnt;
      }
      let hasCom = ci < cCnt;
      let com: TriviaSpan = lex.triviaAt(ci) as TriviaSpan if hasCom else (0 as TriviaSpan);

      if (!hasTok && !hasCom) break;

      if (hasCom && (!hasTok || com.start < tok.start)) {
        if (com.start >= curPosPtr[0] && com.end > com.start && com.end <= n) {
          lspEmitSpanSemanticToks(
          b, data, com.start, com.end, ST_COMMENT,
          firstPtr, prevLinePtr, prevColPtr, curPosPtr, curLinePtr, curColPtr
          );
        }
        ci += 1;
        continue;
      }

      ti += 1;
      if (tok.start < curPosPtr[0] || tok.end <= tok.start || tok.end > n) continue;

      let semKind = aotGlrSemtKindForTok(tok.kind);
      if (tok.kind == LEX_IDENT) {
        lspAdvanceLineCol(data, tok.start, curPosPtr, curLinePtr, curColPtr);
        let word = String.new(doc.textPtr + (tok.start as usize), (tok.end - tok.start) as isize);
        semKind = lspClassifyIdentSemanticToken(doc, word, curLinePtr[0]);
        if (semKind == ST_VARIABLE) {
          let la = tok.end;
          while (la < n && ((data[la] as i32) == 32 || (data[la] as i32) == 9)) la += 1;
          if (la < n && (data[la] as i32) == 40) {
            semKind = ST_METHOD if (prevTokEnd >= 0 && prevTokEnd == tok.start && tok.start > 0 && (data[tok.start - 1] as i32) == 46) else ST_FUNCTION;
          } else if (tok.start > 0 && (data[tok.start - 1] as i32) == 46) {
            semKind = ST_ENUM_MEMBER;
          }
        }
      }
      prevTokEnd = tok.end;
      if (semKind >= 0) {
        lspEmitSpanSemanticToks(
        b, data, tok.start, tok.end, semKind,
        firstPtr, prevLinePtr, prevColPtr, curPosPtr, curLinePtr, curColPtr
        );
      }
    }
    lex.setRecordTrivia(false);
    b.writeString("]}" as u8*);
    return b.toView(); }
}

// ---------------------------------------------------------------------------
// 8. textDocument/codeAction
// ---------------------------------------------------------------------------

// Pluggable hook for extra quick fixes (e.g., LintFix integration) without
// creating a circular/cross-track import during Wave 1.
// Signature (WASM & C23 safe):
//   fn(docPtr: usize, reqStartLine0: i32, reqEndLine0: i32, outBufPtr: usize, firstPtr: i32*): void
// `docPtr` is `LspDoc as usize`, `outBufPtr` is `ByteBuffer as usize` positioned
// inside the JSON array `[...]`, and `firstPtr[0]` is 1 before the first emitted item.
let gLspExtraCodeActionHook: usize = 0;

export function setLspExtraCodeActionHook(fnPtr: usize): void {
  gLspExtraCodeActionHook = fnPtr;
}

function invokeLspExtraCodeActionHook(
fn: (usize, i32, i32, usize, i32*) => void,
docPtr: usize,
reqStartLine0: i32,
reqEndLine0: i32,
outBufPtr: usize,
firstPtr: i32*
): void {
  fn(docPtr, reqStartLine0, reqEndLine0, outBufPtr, firstPtr);
}

function lspGetLineBounds(doc: LspDoc, line0: i32, outStart: i32*, outEnd: i32*): bool {
  if (doc.textPtr == 0 || doc.textLen <= 0 || line0 < 0) return false;
  unsafe { let data = doc.textPtr as u8*;
    let n = doc.textLen;
    let curLine = 0;
    let i = 0;
    while (i < n && curLine < line0) {
      if ((data[i] as i32) == 10) curLine += 1;
      i += 1;
    }
    if (curLine != line0) return false;
    let le = i;
    while (le < n && (data[le] as i32) != 10) le += 1;
    if (le > i && (data[le - 1] as i32) == 13) le -= 1;
    outStart[0] = i;
    outEnd[0] = le; }
  return true;
}

function lspFindExportedSymbolInOtherDoc(doc: LspDoc, name: String, outDoc: usize*): LspSymbol? {
  if (name.len <= 0) return null;
  let w = lspGetWorkspace();
  let cur = w.docsHead;
  // Pass 1: prefer explicitly exported symbols.
  while (cur != null) {
    if (cur != doc) {
      let sym = lspActiveSymbols(cur);
      while (sym != null) {
        if (sym.name.equals(name) && sym.declNode != null && sym.declNode.isExport()) {
          unsafe { outDoc[0] = cur as usize; }
          return sym;
        }
        sym = sym.next;
      }
    }
    cur = cur.next;
  }
  // Pass 2: fallback to any indexed top-level symbol in another workspace file.
  cur = w.docsHead;
  while (cur != null) {
    if (cur != doc) {
      let sym = lspActiveSymbols(cur);
      while (sym != null) {
        if (sym.name.equals(name) && sym.line > 0) {
          unsafe { outDoc[0] = cur as usize; }
          return sym;
        }
        sym = sym.next;
      }
    }
    cur = cur.next;
  }
  return null;
}

function lspExtractSingleQuotedName(msg: String): String {
  let first = -1;
  for (let i: isize = 0; i < msg.len; i += 1) {
    unsafe { let ch = msg.data[i] as i32;
      if (ch == 39) { // '\''
        if (first < 0) first = i as i32;
        else if ((i as i32) > first + 1) return msg.slice((first + 1) as isize, i);
      } }
  }
  return String.new(0, 0);
}

function lspWriteQuickFixAction(
b: ByteBuffer,
firstPtr: i32*,
title: String,
uri: String,
sl: i32,
sc: i32,
el: i32,
ec: i32,
newText: String
): void {
  unsafe { if (firstPtr[0] == 0) b.writeByte(44);
    firstPtr[0] = 0; }
  b.writeString("{\"title\":" as u8*);
  lspWriteJsonString(b, title);
  b.writeString(",\"kind\":\"quickfix\",\"edit\":{\"changes\":{" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(":[{\"range\":" as u8*);
  lspWriteRange0Json(b, sl, sc, el, ec);
  b.writeString(",\"newText\":" as u8*);
  lspWriteJsonString(b, newText);
  b.writeString("}]}}}" as u8*);
}

export function lspHandleCodeAction(doc: LspDoc?, reqStartLine0: i32, reqEndLine0: i32): String {
  if (doc == null) return "[]";
  let b = new ByteBuffer(256);
  unsafe { let firstBuf = alloc(4) as i32*;
    firstBuf[0] = 1;
    b.writeByte(91);

    let prog = lspActiveProg(doc);
    let dCount = doc.diagCount;
    for (let i = 0; i < dCount; i += 1) {
      let ln0 = (doc.diagLines[i] - 1) if doc.diagLines[i] > 0 else 0;
      if (ln0 < reqStartLine0 || (reqEndLine0 >= reqStartLine0 && ln0 > reqEndLine0 + 2)) continue;
      let msg = String.new(doc.diagMsgs[i], doc.diagMsgLens[i] as isize);

      // Quick fix 1: non-exhaustive switch -> add missing enum arms / default arm
      if (lspContainsCaseInsensitive(msg, "non-exhaustive switch")) {
        let insertBuf = new ByteBuffer(128);
        let addedArm = false;
        if (prog != null) {
          let cur = prog.firstChild;
          while (cur != null) {
            if (cur.kind == NodeKind.Enum && cur.nameLen > 0) {
              let v = cur.firstChild;
              while (v != null) {
                if (v.nameLen > 0) {
                  insertBuf.writeString("    case " as u8*);
                  insertBuf.writeView(cur.nameView());
                  insertBuf.writeByte(46);
                  insertBuf.writeView(v.nameView());
                  insertBuf.writeString(": break;\n" as u8*);
                  addedArm = true;
                }
                v = v.next;
              }
              if (addedArm) break;
            }
            cur = cur.next;
          }
        }
        if (!addedArm) insertBuf.writeString("    default: break;\n" as u8*);
        lspWriteQuickFixAction(b, firstBuf, "Add missing switch arms", doc.uri, ln0 + 1, 0, ln0 + 1, 0, insertBuf.toView());
      }

      // Quick fix 2: unused variable -> prefix with '_'
      if (lspContainsCaseInsensitive(msg, "unused")) {
        let nm = lspExtractSingleQuotedName(msg);
        if (nm.len > 0 && (nm.data[0] as i32) != 95) {
          let col0 = (doc.diagCols[i] - 1) if doc.diagCols[i] > 0 else 0;
          let title = new ByteBuffer(48);
          title.writeString("Prefix unused variable '" as u8*);
          title.writeView(nm);
          title.writeString("' with '_'" as u8*);
          lspWriteQuickFixAction(b, firstBuf, title.toView(), doc.uri, ln0, col0, ln0, col0, "_");
        }
      }

      // Quick fix 3: unknown / undefined identifier -> auto-import from WorkspaceIndex or stub function
      if (lspContainsCaseInsensitive(msg, "unknown") || lspContainsCaseInsensitive(msg, "undefined")) {
        let nm = lspExtractSingleQuotedName(msg);
        if (nm.len > 0 && lspIsValidIdentifier(nm)) {
          let outDocBuf = alloc(sizeof(usize) as usize) as usize*;
          outDocBuf[0] = 0;
          let expSym = lspFindExportedSymbolInOtherDoc(doc, nm, outDocBuf);
          if (expSym != null && outDocBuf[0] != 0) {
            let targetDoc = outDocBuf[0] as LspDoc;
            let modPath = lspComputeRelativeImport(doc.fsPath, targetDoc.fsPath);
            if (modPath.len > 0) {
              let impTitle = new ByteBuffer(nm.len + modPath.len + 32);
              impTitle.writeString("Auto-import '" as u8*);
              impTitle.writeView(nm);
              impTitle.writeString("' from '" as u8*);
              impTitle.writeView(modPath);
              impTitle.writeByte(39);
              let impEdit = new ByteBuffer(nm.len + modPath.len + 32);
              impEdit.writeString("import { " as u8*);
              impEdit.writeView(nm);
              impEdit.writeString(" } from \"" as u8*);
              impEdit.writeView(modPath);
              impEdit.writeString("\";\n" as u8*);
              lspWriteQuickFixAction(b, firstBuf, impTitle.toView(), doc.uri, 0, 0, 0, 0, impEdit.toView());
            }
          }
          let endLineBuf = alloc(8) as i32*;
          lspByteToLineCol0(doc.textPtr, doc.textLen, doc.textLen, endLineBuf, (endLineBuf as usize + 4) as i32*);
          let stub = new ByteBuffer(64);
          stub.writeString("\nfunction " as u8*);
          stub.writeView(nm);
          stub.writeString("(): void {\n}\n" as u8*);
          let title = new ByteBuffer(48);
          title.writeString("Create stub function '" as u8*);
          title.writeView(nm);
          title.writeByte(39);
          lspWriteQuickFixAction(b, firstBuf, title.toView(), doc.uri, endLineBuf[0], endLineBuf[1], endLineBuf[0], endLineBuf[1], stub.toView());
        }
      }

      // Quick fix 4: requires an 'unsafe' block -> wrap statement in `unsafe { ... }`
      if (
      lspContainsCaseInsensitive(msg, "requires an 'unsafe' block") ||
      (lspContainsCaseInsensitive(msg, "unsafe") && lspContainsCaseInsensitive(msg, "block"))
      ) {
        let lb = alloc(8) as i32*;
        if (lspGetLineBounds(doc, ln0, lb, (lb as usize + 4) as i32*)) {
          let data = doc.textPtr as u8*;
          let ls = lb[0];
          let le = lb[1];
          let ts = ls;
          while (ts < le && ((data[ts] as i32) == 32 || (data[ts] as i32) == 9)) ts += 1;
          if (le > ts) {
            let indentLen = ts - ls;
            let trimmedLen = le - ts;
            let rep = new ByteBuffer(indentLen + trimmedLen + 16);
            if (indentLen > 0) rep.writeBytes((doc.textPtr + ls as usize) as u8*, indentLen as isize);
            rep.writeString("unsafe { " as u8*);
            rep.writeBytes((doc.textPtr + ts as usize) as u8*, trimmedLen as isize);
            rep.writeString(" }" as u8*);
            lspWriteQuickFixAction(
            b,
            firstBuf,
            "Wrap statement in 'unsafe { ... }'",
            doc.uri,
            ln0,
            0,
            ln0,
            le - ls,
            rep.toView()
            );
          }
        }
      }
    }

    // Track 5 LintFix quick fixes for the requested line range.
    let lintProg = doc.prog if doc.prog != null else doc.lastGoodProg;
    if (lintProg != null && doc.textPtr != 0 && doc.textLen > 0) {
      let lSrc = String.new(doc.textPtr, doc.textLen as isize);
      let lFixes = collectLintFixesForSource(lintProg, doc.fileId, lSrc);
      for (let li = 0; li < lFixes.count; li += 1) {
        let fx = lFixes.at(li);
        if (fx == null) continue;
        let sLine0 = (fx.startLine - 1) if fx.startLine > 0 else 0;
        let eLine0 = (fx.endLine - 1) if fx.endLine > 0 else sLine0;
        if (eLine0 < reqStartLine0 || sLine0 > reqEndLine0) continue;
        if (firstBuf[0] == 0) b.writeByte(44);
        firstBuf[0] = 0;
        b.writeString("{\"title\":" as u8*);
        lspWriteJsonString(b, fx.message);
        b.writeString(",\"kind\":\"quickfix\",\"isPreferred\":true,\"edit\":{\"changes\":{" as u8*);
        lspWriteJsonString(b, doc.uri);
        b.writeString(":[{\"range\":{\"start\":{\"line\":" as u8*);
        b.writeDecimalI32(sLine0);
        b.writeString(",\"character\":" as u8*);
        b.writeDecimalI32((fx.startCol - 1) if fx.startCol > 0 else 0);
        b.writeString("},\"end\":{\"line\":" as u8*);
        b.writeDecimalI32(eLine0);
        b.writeString(",\"character\":" as u8*);
        b.writeDecimalI32((fx.endCol - 1) if fx.endCol > 0 else 0);
        b.writeString("}},\"newText\":" as u8*);
        lspWriteJsonString(b, fx.replacement);
        b.writeString("}]}}}" as u8*);
      }
    }

    // Optional pluggable extra quick-fix hook.
    if (gLspExtraCodeActionHook != 0) {
      invokeLspExtraCodeActionHook(
      gLspExtraCodeActionHook as (usize, i32, i32, usize, i32*) => void,
      doc as usize,
      reqStartLine0,
      reqEndLine0,
      b as usize,
      firstBuf
      );
    }

    // Track E: inferred parameter type annotation code actions.
    collectInferParamCodeActionsForDoc(doc as usize, reqStartLine0, reqEndLine0, b as usize, firstBuf);

    // Empty catch quick fix: scan lines in range for `catch (e)` without `_`.
    if (doc.textPtr != 0 && doc.textLen > 0) {
      let data = doc.textPtr as u8*;
      let n = doc.textLen;
      let line = 0;
      let i = 0;
      while (i < n && line <= reqEndLine0) {
        let lineStart = i;
        while (i < n && (data[i] as i32) != 10) i += 1;
        if (line >= reqStartLine0) {
          let lineView = String.new(doc.textPtr + (lineStart as usize), (i - lineStart) as isize);
          if (lspContainsCaseInsensitive(lineView, "catch")) {
            let paren = -1;
            for (let k = lineStart; k < i; k += 1) {
              if ((data[k] as i32) == 40) { paren = k; break; }
            }
            if (paren >= 0) {
              let p = paren + 1;
              while (p < i && ((data[p] as i32) == 32 || (data[p] as i32) == 9)) p += 1;
              if (p < i && lspIsIdentStartChar(data[p] as i32) && (data[p] as i32) != 95) {
                let col0 = p - lineStart;
                lspWriteQuickFixAction(b, firstBuf, "Prefix catch variable with '_'", doc.uri, line, col0, line, col0, "_");
              }
            }
          }
        }
        line += 1;
        i += 1;
      }
    } }

  b.writeByte(93);
  return b.toView();
}

// ---------------------------------------------------------------------------
// 9. textDocument/foldingRange
// ---------------------------------------------------------------------------

function lspEmitFoldingRange(b: ByteBuffer, firstPtr: i32*, startLine: i32, endLine: i32, kind: String): void {
  if (endLine <= startLine) return;
  unsafe { if (firstPtr[0] == 0) b.writeByte(44);
    firstPtr[0] = 0; }
  b.writeString("{\"startLine\":" as u8*);
  b.writeDecimalI32(startLine);
  b.writeString(",\"endLine\":" as u8*);
  b.writeDecimalI32(endLine);
  if (kind.len > 0) {
    b.writeString(",\"kind\":" as u8*);
    lspWriteJsonString(b, kind);
  }
  b.writeByte(125);
}

function lspWalkCstFoldRanges(
arena: CstArena,
nodeId: i32,
prevEnd: i32,
textPtr: usize,
textLen: i32,
depth: i32,
lcBuf: i32*,
seenStarts: i32*,
seenEnds: i32*,
seenCntPtr: i32*,
b: ByteBuffer,
firstPtr: i32*
): void {
  if ((arena as usize) == 0 || nodeId < 0 || nodeId >= arena.nodeCount || depth > 128) return;
  unsafe { let n = arena.nodePtr(nodeId) as CstNode;
    let nKind = cstNodeKind(n);
    let ns = (prevEnd + n.padLen) if n.byteLen >= 0 else -1;
    let ne = (ns + n.byteLen) if n.byteLen >= 0 else -1;
    if (nKind > 0 && aotGlrIsFoldableRule(nKind) && ns >= 0 && ne > ns) {
      lspByteToLineCol0(textPtr, textLen, ns, lcBuf, (lcBuf as usize + 4) as i32*);
      let sLine = lcBuf[0];
      lspByteToLineCol0(textPtr, textLen, ne, lcBuf, (lcBuf as usize + 4) as i32*);
      let eLine = lcBuf[0];
      if (eLine > sLine) {
        let dup = false;
        let sc = seenCntPtr[0];
        for (let si = 0; si < sc; si += 1) {
          if (seenStarts[si] == sLine && seenEnds[si] == eLine) { dup = true; break; }
        }
        if (!dup && sc < 256) {
          seenStarts[sc] = sLine;
          seenEnds[sc] = eLine;
          seenCntPtr[0] = sc + 1;
          lspEmitFoldingRange(b, firstPtr, sLine, eLine, "region");
        }
      }
    }
    let ch = n.firstChild;
    let cur = ns if ns >= 0 else 0;
    while (ch >= 0 && ch < arena.nodeCount) {
      let cn = arena.nodePtr(ch) as CstNode;
      lspWalkCstFoldRanges(arena, ch, cur, textPtr, textLen, depth + 1, lcBuf, seenStarts, seenEnds, seenCntPtr, b, firstPtr);
      if (cn.byteLen >= 0) cur = cur + cn.padLen + cn.byteLen;
      ch = cn.nextSibling;
    } }
}

export function lspHandleFoldingRange(doc: LspDoc?): String {
  if (doc == null || doc.textPtr == 0 || doc.textLen <= 0) return "[]";
  let b = new ByteBuffer(256);
  unsafe { let firstBuf = alloc(4) as i32*;
    firstBuf[0] = 1;
    let lcBuf = alloc(8) as i32*;
    let seenStarts = alloc(256 * 4) as i32*;
    let seenEnds = alloc(256 * 4) as i32*;
    let seenCntPtr = alloc(4) as i32*;
    seenCntPtr[0] = 0;
    b.writeByte(91);

    // 1. Metadata-driven CST `@foldable` region ranges from TBLB v2 LSPT section.
    if ((doc.cstArena as usize) != 0 && doc.cstRootId >= 0) {
      lspWalkCstFoldRanges(doc.cstArena, doc.cstRootId, 0, doc.textPtr, doc.textLen, 0, lcBuf, seenStarts, seenEnds, seenCntPtr, b, firstBuf);
    }

    // 2. Comment folding ranges from DslLexer trivia stream.
    let lex = aotGlrAuxLexer();
    if (lex != null) {
      lex.resetForSource(doc.textPtr, doc.textLen);
      lex.setRecordTrivia(true);
      lex.setRecordModeSnapshots(false);
      lex.tokenize();
      let runStart = -1;
      let runEnd = -1;
      for (let i = 0; i < lex.triviaCount; i += 1) {
        let tr = lex.triviaAt(i) as TriviaSpan;
        if (tr.kind == TRIVIA_LINE_COMMENT) {
          lspByteToLineCol0(doc.textPtr, doc.textLen, tr.start, lcBuf, (lcBuf as usize + 4) as i32*);
          let ln = lcBuf[0];
          if (runStart >= 0 && ln == runEnd + 1) {
            runEnd = ln;
          } else {
            if (runEnd > runStart) lspEmitFoldingRange(b, firstBuf, runStart, runEnd, "comment");
            runStart = ln;
            runEnd = ln;
          }
        } else if (tr.kind == TRIVIA_BLOCK_COMMENT) {
          if (runEnd > runStart) lspEmitFoldingRange(b, firstBuf, runStart, runEnd, "comment");
          runStart = -1;
          runEnd = -1;
          lspByteToLineCol0(doc.textPtr, doc.textLen, tr.start, lcBuf, (lcBuf as usize + 4) as i32*);
          let sl = lcBuf[0];
          lspByteToLineCol0(doc.textPtr, doc.textLen, tr.end, lcBuf, (lcBuf as usize + 4) as i32*);
          let el = lcBuf[0];
          if (el > sl) lspEmitFoldingRange(b, firstBuf, sl, el, "comment");
        }
      }
      if (runEnd > runStart) lspEmitFoldingRange(b, firstBuf, runStart, runEnd, "comment");
      lex.setRecordTrivia(false);
    } }

  b.writeByte(93);
  return b.toView();
}

// ---------------------------------------------------------------------------
// 10. workspace/symbol (open docs + WorkspaceIndex)
// ---------------------------------------------------------------------------

export function lspHandleWorkspaceSymbol(query: String): String {
  let w = lspGetWorkspace();
  let b = new ByteBuffer(256);
  let first = true;
  unsafe { let seenBuf = alloc(sizeof(usize) as usize) as usize*;
    seenBuf[0] = 0;

    b.writeByte(91);
    // 1. Walk open/loaded docs for exact line/col ranges.
    let doc = w.docsHead;
    while (doc != null) {
      let sym = lspActiveSymbols(doc);
      while (sym != null) {
        if (lspContainsCaseInsensitive(sym.name, query)) {
          if (!first) b.writeByte(44);
          first = false;
          b.writeString("{\"name\":" as u8*);
          lspWriteJsonString(b, sym.name);
          b.writeString(",\"kind\":" as u8*);
          b.writeDecimalI32(sym.lspKind);
          b.writeString(",\"location\":{\"uri\":" as u8*);
          lspWriteJsonString(b, doc.uri);
          b.writeString(",\"range\":" as u8*);
          lspWriteRangeJson(b, sym.line, sym.col, sym.endLine, sym.endCol, sym.name.len as i32);
          b.writeString("}}" as u8*);
          lspMarkSeen(seenBuf, sym.name);
        }
        sym = sym.next;
      }
      doc = doc.next;
    }

    // 2. Also include any remaining symbols directly registered in WorkspaceIndex.
    let ws: WorkspaceIndex = w.ws;
    let total = ws.symbolCount;
    for (let idx = 0; idx < total; idx += 1) {
      let wsSym = wsSymbolAtIndex(ws, idx);
      if ((wsSym as usize) == 0 || wsSym.used == 0 || wsSym.nameOff < 0 || wsSym.nameLen <= 0) continue;
      let nm = String.new(ws.strSlabPtr + (wsSym.nameOff as usize), wsSym.nameLen as isize);
      if (!lspContainsCaseInsensitive(nm, query)) continue;
      if (!lspMarkSeen(seenBuf, nm)) continue;
      let uri: String = "";
      let dcur = w.docsHead;
      while (dcur != null) {
        if (dcur.resourceId == wsSym.resourceId) {
          uri = dcur.uri;
          break;
        }
        dcur = dcur.next;
      }
      if (!first) b.writeByte(44);
      first = false;
      b.writeString("{\"name\":" as u8*);
      lspWriteJsonString(b, nm);
      b.writeString(",\"kind\":" as u8*);
      b.writeDecimalI32(lspNodeToSymbolKind(wsSym.ruleKind));
      b.writeString(",\"location\":{\"uri\":" as u8*);
      lspWriteJsonString(b, uri);
      b.writeString(",\"range\":" as u8*);
      lspWriteRange0Json(b, 0, 0, 0, wsSym.nameLen);
      b.writeString("}}" as u8*);
    } }

  b.writeByte(93);
  return b.toView();
}

// ---------------------------------------------------------------------------
// 11. textDocument/formatting (indentation formatter preserving comments/lines)
// ---------------------------------------------------------------------------

function lspCountLineBraces(line: String, inBlockCommentPtr: i32*, outLeadingClose: i32*, outNetDelta: i32*): void {
  let leadClose = 0;
  let sawCode = false;
  let net = 0;
  unsafe { let inBlock = inBlockCommentPtr[0] != 0;
    let i: isize = 0;
    let n = line.len;

    while (i < n) {
      let c = line.data[i] as i32;
      if (inBlock) {
        if (c == 42 && i + 1 < n && (line.data[i + 1] as i32) == 47) {
          inBlock = false;
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (c == 47 && i + 1 < n && (line.data[i + 1] as i32) == 47) {
        break;
      }
      if (c == 47 && i + 1 < n && (line.data[i + 1] as i32) == 42) {
        inBlock = true;
        i += 2;
        continue;
      }
      if (c == 34 || c == 39) {
        sawCode = true;
        let q = c;
        i += 1;
        while (i < n) {
          let ch = line.data[i] as i32;
          if (ch == 92 && i + 1 < n) { i += 2; continue; }
          i += 1;
          if (ch == q) break;
        }
        continue;
      }
      if (c == 125 || c == 93) { // '}' or ']'
        if (!sawCode) leadClose += 1;
        net -= 1;
        sawCode = true;
      } else if (c == 123 || c == 91) { // '{' or '['
        net += 1;
        sawCode = true;
      } else if (c != 32 && c != 9 && c != 13) {
        sawCode = true;
      }
      i += 1;
    }
    inBlockCommentPtr[0] = 1 if inBlock else 0;
    outLeadingClose[0] = leadClose;
    outNetDelta[0] = net; }
}

function lspCountMsxLine(
line: String,
statePtr: i32*, // [0]=inBlockComment, [1]=jsxDepth, [2]=inOpenTag, [3]=tagExprDepth
outLeadingClose: i32*,
outNetDelta: i32*
): void {
  let leadClose = 0;
  let sawCode = false;
  let net = 0;
  let tagStartedHere = 0;
  unsafe { let inBlock = statePtr[0] != 0;
    let jsxDepth = statePtr[1];
    let inOpenTag = statePtr[2] != 0;
    let tagExprDepth = statePtr[3];
    let i: isize = 0;
    let n = line.len;

    while (i < n) {
      let c = line.data[i] as i32;
      if (inBlock) {
        if (c == 42 && i + 1 < n && (line.data[i + 1] as i32) == 47) {
          inBlock = false;
          i += 2;
          continue;
        }
        i += 1;
        continue;
      }
      if (c == 47 && i + 1 < n && (line.data[i + 1] as i32) == 47 && (!inOpenTag || tagExprDepth > 0)) {
        break;
      }
      if (c == 47 && i + 1 < n && (line.data[i + 1] as i32) == 42 && (!inOpenTag || tagExprDepth > 0)) {
        inBlock = true;
        i += 2;
        continue;
      }
      if (c == 34 || c == 39) {
        sawCode = true;
        let q = c;
        i += 1;
        while (i < n) {
          let ch = line.data[i] as i32;
          if (ch == 92 && i + 1 < n) { i += 2; continue; }
          i += 1;
          if (ch == q) break;
        }
        continue;
      }

      if (inOpenTag) {
        if (tagExprDepth > 0) {
          if (c == 125 || c == 93 || c == 41) { // '}', ']', ')'
            if (!sawCode) leadClose += 1;
            net -= 1;
            if (c == 125) tagExprDepth -= 1;
            sawCode = true;
          } else if (c == 123 || c == 91 || c == 40) { // '{', '[', '('
            net += 1;
            if (c == 123) tagExprDepth += 1;
            sawCode = true;
          } else if (c != 32 && c != 9 && c != 13) {
            sawCode = true;
          }
          i += 1;
          continue;
        }
        if (c == 123) { // '{' attr expression
          net += 1;
          tagExprDepth = 1;
          sawCode = true;
          i += 1;
          continue;
        }
        if (c == 47 && i + 1 < n && (line.data[i + 1] as i32) == 62) { // '/>'
          if (!sawCode) leadClose += 1;
          if (tagStartedHere == 0) net -= 1;
          inOpenTag = false;
          sawCode = true;
          i += 2;
          continue;
        }
        if (c == 62) { // '>'
          if (!sawCode) leadClose += 1;
          if (tagStartedHere != 0) net += 1;
          jsxDepth += 1;
          inOpenTag = false;
          sawCode = true;
          i += 1;
          continue;
        }
        if (c != 32 && c != 9 && c != 13) {
          sawCode = true;
        }
        i += 1;
        continue;
      }

      if (c == 60 && i + 1 < n) { // '<'
        let nxt = line.data[i + 1] as i32;
        if (nxt == 47 && i + 2 < n) { // '</'
          let afterSlash = line.data[i + 2] as i32;
          if (afterSlash == 62) { // '</>'
            if (jsxDepth > 0 || !sawCode) {
              if (!sawCode) leadClose += 1;
              net -= 1;
              if (jsxDepth > 0) jsxDepth -= 1;
              sawCode = true;
              i += 3;
              continue;
            }
          } else if (lspIsAsciiAlpha(afterSlash) && (jsxDepth > 0 || !sawCode)) {
            if (!sawCode) leadClose += 1;
            net -= 1;
            if (jsxDepth > 0) jsxDepth -= 1;
            sawCode = true;
            i += 2;
            while (i < n && lspIsJsxTagNameChar(line.data[i] as i32)) i += 1;
            while (i < n && ((line.data[i] as i32) == 32 || (line.data[i] as i32) == 9)) i += 1;
            if (i < n && (line.data[i] as i32) == 62) i += 1;
            continue;
          }
        } else if (nxt == 62 && lspIsJsxStartAllowedBefore(line.data, i as i32, jsxDepth)) { // '<>'
          net += 1;
          jsxDepth += 1;
          sawCode = true;
          i += 2;
          continue;
        } else if (lspIsAsciiAlpha(nxt) && lspIsJsxStartAllowedBefore(line.data, i as i32, jsxDepth)) {
          inOpenTag = true;
          tagStartedHere = 1;
          tagExprDepth = 0;
          sawCode = true;
          i += 1;
          while (i < n && lspIsJsxTagNameChar(line.data[i] as i32)) i += 1;
          continue;
        }
      }

      if (c == 125 || c == 93 || c == 41) { // '}', ']', ')'
        if (!sawCode) leadClose += 1;
        net -= 1;
        sawCode = true;
      } else if (c == 123 || c == 91 || c == 40) { // '{', '[', '('
        net += 1;
        sawCode = true;
      } else if (c != 32 && c != 9 && c != 13) {
        sawCode = true;
      }
      i += 1;
    }

    if (inOpenTag && tagStartedHere != 0) {
      net += 1;
    }
    statePtr[0] = 1 if inBlock else 0;
    statePtr[1] = jsxDepth;
    statePtr[2] = 1 if inOpenTag else 0;
    statePtr[3] = tagExprDepth;
    outLeadingClose[0] = leadClose;
    outNetDelta[0] = net; }
}

export function lspHandleMsxFormatting(doc: LspDoc?, tabSize: i32, insertSpaces: bool): String {
  if (doc == null || doc.textPtr == 0 || doc.textLen <= 0) return "[]";
  let indentUnit = tabSize if (tabSize > 0 && tabSize <= 8) else 2;
  unsafe { let data = doc.textPtr as u8*;
    let n = doc.textLen;
    let out = new ByteBuffer(n + 128);

    let depth = 0;
    let stateBuf = alloc(24) as i32*;
    stateBuf[0] = 0; // inBlockComment
    stateBuf[1] = 0; // jsxDepth
    stateBuf[2] = 0; // inOpenTag
    stateBuf[3] = 0; // tagExprDepth
    let leadClosePtr = (stateBuf as usize + 16) as i32*;
    let netDeltaPtr = (stateBuf as usize + 20) as i32*;

    let i = 0;
    let lineCount = 0;
    let lastLineLen = 0;
    while (i < n) {
      let ls = i;
      while (i < n && (data[i] as i32) != 10) i += 1;
      let le = i;
      if (le > ls && (data[le - 1] as i32) == 13) le -= 1;
      lastLineLen = le - ls;

      let ts = ls;
      while (ts < le && ((data[ts] as i32) == 32 || (data[ts] as i32) == 9)) ts += 1;
      let te = le;
      while (te > ts && ((data[te - 1] as i32) == 32 || (data[te - 1] as i32) == 9)) te -= 1;

      if (te > ts) {
        let trimmed = String.new(doc.textPtr + (ts as usize), (te - ts) as isize);
        let wasInBlock = stateBuf[0] != 0;
        lspCountMsxLine(trimmed, stateBuf, leadClosePtr, netDeltaPtr);
        let emitDepth = depth - leadClosePtr[0];
        if (emitDepth < 0) emitDepth = 0;
        for (let k = 0; k < emitDepth; k += 1) {
          if (insertSpaces) {
            for (let s = 0; s < indentUnit; s += 1) out.writeByte(32);
          } else {
            out.writeByte(9);
          }
        }
        if (wasInBlock && (trimmed.data[0] as i32) == 42) {
          out.writeByte(32);
        }
        out.writeView(trimmed);
        depth += netDeltaPtr[0];
        if (depth < 0) depth = 0;
      }
      if (i < n && (data[i] as i32) == 10) {
        out.writeByte(10);
        lineCount += 1;
        i += 1;
      }
    }
    if (out.len > 0 && (out.data[out.len - 1] as i32) != 10) {
      out.writeByte(10);
    }

    let orig = String.new(doc.textPtr, n as isize);
    let formatted = out.toView();
    if (orig.equals(formatted)) return "[]";

    let res = new ByteBuffer(formatted.len + 128);
    res.writeString("[{\"range\":" as u8*);
    lspWriteRange0Json(res, 0, 0, lineCount, lastLineLen);
    res.writeString(",\"newText\":" as u8*);
    lspWriteJsonString(res, formatted);
    res.writeString("}]" as u8*);
    return res.toView(); }
}

export function lspHandleFormatting(doc: LspDoc?, tabSize: i32, insertSpaces: bool): String {
  if (doc == null || doc.textPtr == 0 || doc.textLen <= 0) return "[]";
  if (lspIsMsxDoc(doc)) return lspHandleMsxFormatting(doc, tabSize, insertSpaces);
  let indentUnit = tabSize if (tabSize > 0 && tabSize <= 8) else 2;
  unsafe { let data = doc.textPtr as u8*;
    let n = doc.textLen;
    let out = new ByteBuffer(n + 128);

    let depth = 0;
    let inBlockBuf = alloc(12) as i32*;
    inBlockBuf[0] = 0;
    let leadClosePtr = (inBlockBuf as usize + 4) as i32*;
    let netDeltaPtr = (inBlockBuf as usize + 8) as i32*;

    let i = 0;
    let lineCount = 0;
    let lastLineLen = 0;
    while (i < n) {
      let ls = i;
      while (i < n && (data[i] as i32) != 10) i += 1;
      let le = i;
      if (le > ls && (data[le - 1] as i32) == 13) le -= 1;
      lastLineLen = le - ls;

      // Trim leading & trailing horizontal whitespace.
      let ts = ls;
      while (ts < le && ((data[ts] as i32) == 32 || (data[ts] as i32) == 9)) ts += 1;
      let te = le;
      while (te > ts && ((data[te - 1] as i32) == 32 || (data[te - 1] as i32) == 9)) te -= 1;

      if (te > ts) {
        let trimmed = String.new(doc.textPtr + (ts as usize), (te - ts) as isize);
        let wasInBlock = inBlockBuf[0] != 0;
        lspCountLineBraces(trimmed, inBlockBuf, leadClosePtr, netDeltaPtr);
        let emitDepth = depth - leadClosePtr[0];
        if (emitDepth < 0) emitDepth = 0;
        if (wasInBlock && (trimmed.data[0] as i32) == 42) {
          // Align continuation lines of `/* ... */` by 1 space.
          for (let k = 0; k < emitDepth; k += 1) {
            if (insertSpaces) {
              for (let s = 0; s < indentUnit; s += 1) out.writeByte(32);
            } else {
              out.writeByte(9);
            }
          }
          out.writeByte(32);
        } else {
          for (let k = 0; k < emitDepth; k += 1) {
            if (insertSpaces) {
              for (let s = 0; s < indentUnit; s += 1) out.writeByte(32);
            } else {
              out.writeByte(9);
            }
          }
        }
        out.writeView(trimmed);
        depth += netDeltaPtr[0];
        if (depth < 0) depth = 0;
      }
      if (i < n && (data[i] as i32) == 10) {
        out.writeByte(10);
        lineCount += 1;
        i += 1;
      }
    }
    if (out.len > 0 && (out.data[out.len - 1] as i32) != 10) {
      out.writeByte(10);
    }

    let orig = String.new(doc.textPtr, n as isize);
    let formatted = out.toView();
    if (orig.equals(formatted)) return "[]";

    let res = new ByteBuffer(formatted.len + 128);
    res.writeString("[{\"range\":" as u8*);
    lspWriteRange0Json(res, 0, 0, lineCount, lastLineLen);
    res.writeString(",\"newText\":" as u8*);
    lspWriteJsonString(res, formatted);
    res.writeString("}]" as u8*);
    return res.toView(); }
}

// ---------------------------------------------------------------------------
// 12. textDocument/typeDefinition
// ---------------------------------------------------------------------------

function lspStripTypeDecorators(raw: String): String {
  let s = raw;
  while (s.len > 0) {
    unsafe { let last = s.data[s.len - 1] as i32;
      if (last == 63 || last == 42 || last == 32 || last == 9) { // '?', '*', ws
        s = s.slice(0, s.len - 1);
      } else if (last == 93) { // ']' strip array suffix
        let k = s.len - 1;
        while (k >= 0 && (s.data[k] as i32) != 91) k -= 1;
        if (k > 0) s = s.slice(0, k);
        else break;
      } else {
        break;
      } }
  }
  return s;
}

function lspFindTypeDeclAndDocAcrossWorkspace(
doc: LspDoc,
typeName: String,
outDoc: usize*
): AstNode? {
  let clean = lspStripTypeDecorators(typeName);
  if (clean.len <= 0) return null;
  let local = lspActiveProg(doc);
  if (local != null) {
    let cur = local.firstChild;
    while (cur != null) {
      if (
      (cur.kind == NodeKind.Struct ||
      cur.kind == NodeKind.Class ||
      cur.kind == NodeKind.Enum ||
      cur.kind == NodeKind.Trait ||
      cur.kind == NodeKind.Newtype) &&
      cur.nameLen > 0 &&
      cur.hasName(clean)
      ) {
        unsafe { outDoc[0] = doc as usize; }
        return cur;
      }
      cur = cur.next;
    }
  }
  let w = lspGetWorkspace();
  let d = w.docsHead;
  while (d != null) {
    if (d != doc) {
      let p = lspActiveProg(d);
      if (p != null) {
        let cur = p.firstChild;
        while (cur != null) {
          if (
          (cur.kind == NodeKind.Struct ||
          cur.kind == NodeKind.Class ||
          cur.kind == NodeKind.Enum ||
          cur.kind == NodeKind.Trait ||
          cur.kind == NodeKind.Newtype) &&
          cur.nameLen > 0 &&
          cur.hasName(clean)
          ) {
            unsafe { outDoc[0] = d as usize; }
            return cur;
          }
          cur = cur.next;
        }
      }
    }
    d = d.next;
  }
  return null;
}

function lspFindMemberTypeName(doc: LspDoc, recvType: String, memberName: String): String {
  unsafe { let outDoc = alloc(sizeof(usize) as usize) as usize*;
    outDoc[0] = 0;
    let tDecl = lspFindTypeDeclAndDocAcrossWorkspace(doc, recvType, outDoc);
    if (tDecl == null) return String.new(0, 0);
    let targetDoc = outDoc[0] as LspDoc if outDoc[0] != 0 else doc;
    let ctx = lspActiveCheckCtx(targetDoc);
    let ch = tDecl.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Field && ch.nameLen > 0 && ch.hasName(memberName)) {
        if (ch.resolvedType != 0 && ctx != null) {
          let tb = new ByteBuffer(32);
          lspWriteTypeName(tb, ctx, ch.resolvedType);
          return tb.toView();
        }
        if (ch.typeNode != null && ch.typeNode.nameLen > 0) return ch.typeNode.nameView();
      } else if (ch.kind == NodeKind.Fn && ch.nameLen > 0 && ch.hasName(memberName)) {
        if (ch.extra != null && ch.extra.nameLen > 0) return ch.extra.nameView();
      }
      ch = ch.next;
    }
    if (tDecl.right != null && tDecl.right.nameLen > 0) {
      return lspFindMemberTypeName(targetDoc, tDecl.right.nameView(), memberName);
    } }
  return String.new(0, 0);
}

export function lspHandleTypeDefinition(doc: LspDoc?, line0: i32, col0: i32): String {
  if (doc == null) return "null";
  unsafe { let bounds = alloc(8) as i32*;
    let word = lspDocExtractWordRangeAt(doc, line0, col0, bounds, (bounds as usize + 4) as i32*);
    if (word.len <= 0 || lspIsKeyword(word)) return "null";

    let typeName = String.new(0, 0);
    let data = doc.textPtr as u8*;
    let lb = alloc(8) as i32*;
    // If cursor is on member of `recv.field`, resolve `recv`'s type and look up `field`'s type.
    if (lspGetLineBounds(doc, line0, lb, (lb as usize + 4) as i32*)) {
      let ls = lb[0];
      let ws = ls + bounds[0];
      if (ws > ls && (data[ws - 1] as i32) == 46) {
        let re = ws - 1;
        let rs = re;
        while (rs > ls && lspIsIdentChar(data[rs - 1] as i32)) rs -= 1;
        if (re > rs) {
          let recv = String.new(doc.textPtr + (rs as usize), (re - rs) as isize);
          let recvType = lspResolveReceiverTypeName(doc, recv, line0);
          if (recvType.len > 0) {
            typeName = lspFindMemberTypeName(doc, recvType, word);
          }
        }
      }
    }

    // Otherwise resolve variable / param / function return / direct type name.
    if (typeName.len <= 0) {
      typeName = lspResolveReceiverTypeName(doc, word, line0);
    }
    if (typeName.len <= 0) {
      let ctx = lspActiveCheckCtx(doc);
      if (ctx != null) {
        let fp = ctx.findFunction(word.data as usize, word.len as i32);
        if (fp != 0) {
          let fi = fp as FunctionInfo;
          let tb = new ByteBuffer(32);
          lspWriteTypeName(tb, ctx, fi.retType);
          typeName = tb.toView();
        }
      }
    }
    if (typeName.len <= 0) {
      let prog = lspActiveProg(doc);
      if (prog != null) {
        let fnNode = lspFindDeclByNameInProg(prog, word, NodeKind.Fn);
        if (fnNode != null && fnNode.extra != null && fnNode.extra.nameLen > 0) {
          typeName = fnNode.extra.nameView();
        }
      }
    }
    if (typeName.len <= 0) {
      let outDoc = alloc(sizeof(usize) as usize) as usize*;
      outDoc[0] = 0;
      let direct = lspFindTypeDeclAndDocAcrossWorkspace(doc, word, outDoc);
      if (direct != null) typeName = word;
    }
    if (typeName.len <= 0) return "null";

    let outDoc = alloc(sizeof(usize) as usize) as usize*;
    outDoc[0] = 0;
    let decl = lspFindTypeDeclAndDocAcrossWorkspace(doc, typeName, outDoc);
    if (decl == null || outDoc[0] == 0) return "null";
    let targetDoc = outDoc[0] as LspDoc;
    let res = new ByteBuffer(targetDoc.uri.len + 128);
    res.writeString("{\"uri\":" as u8*);
    lspWriteJsonString(res, targetDoc.uri);
    res.writeString(",\"range\":" as u8*);
    lspWriteRangeJson(res, decl.line, decl.col, decl.getEndLine(), decl.getEndCol(), decl.nameLen);
    res.writeByte(125);
    return res.toView(); }
}

// ---------------------------------------------------------------------------
// 13. textDocument/implementation
// ---------------------------------------------------------------------------

function lspDeclDirectlyImplementsOrExtends(decl: AstNode, baseName: String): bool {
  if (decl.kind != NodeKind.Class && decl.kind != NodeKind.Struct && decl.kind != NodeKind.Trait) {
    return false;
  }
  // `extends Base` stored on `decl.right` for Struct/Class.
  let rightNode = decl.right;
  if (rightNode != null && rightNode.nameLen > 0 && rightNode.hasName(baseName)) {
    return true;
  }
  // `implements A, B` (or interface `extends A, B`) stored as chain on `decl.typeNode`.
  let impl = decl.typeNode;
  while (impl != null) {
    if (impl.kind == NodeKind.TypeNamed && impl.nameLen > 0 && impl.hasName(baseName)) {
      return true;
    }
    impl = impl.next;
  }
  return false;
}

function lspEmitLocationEntry(
b: ByteBuffer,
firstPtr: i32*,
uri: String,
line1: i32,
col1: i32,
endLine1: i32,
endCol1: i32,
nameLen: i32
): void {
  unsafe { if (firstPtr[0] == 0) b.writeByte(44);
    firstPtr[0] = 0; }
  b.writeString("{\"uri\":" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(",\"range\":" as u8*);
  lspWriteRangeJson(b, line1, col1, endLine1, endCol1, nameLen);
  b.writeByte(125);
}

function lspFnNameMatchesClassMethod(fnName: String, clsName: String, methodName: String): bool {
  let expectedLen = clsName.len + 1 + methodName.len;
  if (fnName.len != expectedLen) return false;
  if (clsName.len <= 0 || methodName.len <= 0) return false;
  unsafe { if ((fnName.data[clsName.len] as i32) != 95) return false; }
  for (let i: isize = 0; i < clsName.len; i += 1) {
    unsafe { if (fnName.data[i] != clsName.data[i]) return false; }
  }
  let baseOff = clsName.len + 1;
  for (let j: isize = 0; j < methodName.len; j += 1) {
    unsafe { if (fnName.data[baseOff + j] != methodName.data[j]) return false; }
  }
  return true;
}

function lspFindEnclosingTypeForMethodLine(prog: AstNode, line1: i32, methodName: String): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Class || cur.kind == NodeKind.Struct || cur.kind == NodeKind.Trait) {
      let m = cur.firstChild;
      while (m != null) {
        if (m.kind == NodeKind.Fn && m.nameLen > 0 && m.hasName(methodName)) {
          let el = m.getEndLine();
          if (el < m.line) el = m.line;
          if (line1 >= m.line && line1 <= el) return cur;
        }
        m = m.next;
      }
      if (cur.nameLen > 0) {
        let clsName = cur.nameView();
        let top = prog.firstChild;
        while (top != null) {
          if (top.kind == NodeKind.Fn && top.nameLen > 0 && lspFnNameMatchesClassMethod(top.nameView(), clsName, methodName)) {
            let el2 = top.getEndLine();
            if (el2 < top.line) el2 = top.line;
            if (line1 >= top.line && line1 <= el2) return cur;
          }
          top = top.next;
        }
      }
    }
    cur = cur.next;
  }
  return null;
}

function lspCollectImplementors(
baseName: String,
methodName: String,
b: ByteBuffer,
firstPtr: i32*,
seenHeadPtr: usize*,
depth: i32
): void {
  if (depth > 8 || baseName.len <= 0) return;
  let w = lspGetWorkspace();
  let d = w.docsHead;
  while (d != null) {
    if (lspIsCancelled()) return;
    let p = lspActiveProg(d);
    if (p != null) {
      let cur = p.firstChild;
      while (cur != null) {
        if (cur.nameLen > 0 && lspDeclDirectlyImplementsOrExtends(cur, baseName)) {
          let cname = cur.nameView();
          let dedupKey = new ByteBuffer(d.uri.len + cname.len + methodName.len + 4);
          dedupKey.writeView(d.uri);
          dedupKey.writeByte(35);
          dedupKey.writeView(cname);
          dedupKey.writeByte(46);
          dedupKey.writeView(methodName);
          if (lspMarkSeen(seenHeadPtr, dedupKey.toView())) {
            if (methodName.len > 0) {
              let foundMethod = false;
              let m = cur.firstChild;
              while (m != null) {
                if (m.kind == NodeKind.Fn && m.nameLen > 0 && m.hasName(methodName)) {
                  lspEmitLocationEntry(b, firstPtr, d.uri, m.line, m.col, m.getEndLine(), m.getEndCol(), m.nameLen);
                  foundMethod = true;
                }
                m = m.next;
              }
              if (!foundMethod) {
                let top = p.firstChild;
                while (top != null) {
                  if (top.kind == NodeKind.Fn && top.nameLen > 0 && lspFnNameMatchesClassMethod(top.nameView(), cname, methodName)) {
                    lspEmitLocationEntry(b, firstPtr, d.uri, top.line, top.col, top.getEndLine(), top.getEndCol(), top.nameLen);
                  }
                  top = top.next;
                }
              }
            } else {
              lspEmitLocationEntry(b, firstPtr, d.uri, cur.line, cur.col, cur.getEndLine(), cur.getEndCol(), cur.nameLen);
            }
          }
          lspCollectImplementors(cname, methodName, b, firstPtr, seenHeadPtr, depth + 1);
        }
        cur = cur.next;
      }
    }
    d = d.next;
  }
}

export function lspHandleImplementation(doc: LspDoc?, line0: i32, col0: i32): String {
  if (doc == null) return "[]";
  let word = lspDocExtractWordAt(doc, line0, col0);
  if (word.len <= 0 || lspIsKeyword(word)) return "[]";

  let b = new ByteBuffer(256);
  unsafe { let firstBuf = alloc(4) as i32*;
    firstBuf[0] = 1;
    let seenBuf = alloc(sizeof(usize) as usize) as usize*;
    seenBuf[0] = 0;
    b.writeByte(91);

    let baseName = String.new(0, 0);
    let methodName = String.new(0, 0);

    // Case 1: cursor is on a method declaration inside an interface/class/struct.
    let prog = lspActiveProg(doc);
    if (prog != null) {
      let owner = lspFindEnclosingTypeForMethodLine(prog, line0 + 1, word);
      if (owner != null && owner.nameLen > 0) {
        baseName = owner.nameView();
        methodName = word;
      }
    }

    // Case 2: cursor is on a `receiver.method` call site.
    if (baseName.len <= 0) {
      let bounds = alloc(8) as i32*;
      let _w = lspDocExtractWordRangeAt(doc, line0, col0, bounds, (bounds as usize + 4) as i32*);
      let lb = alloc(8) as i32*;
      if (lspGetLineBounds(doc, line0, lb, (lb as usize + 4) as i32*)) {
        let data = doc.textPtr as u8*;
        let ls = lb[0];
        let ws = ls + bounds[0];
        if (ws > ls && (data[ws - 1] as i32) == 46) {
          let re = ws - 1;
          let rs = re;
          while (rs > ls && lspIsIdentChar(data[rs - 1] as i32)) rs -= 1;
          if (re > rs) {
            let recv = String.new(doc.textPtr + (rs as usize), (re - rs) as isize);
            let recvType = lspResolveReceiverTypeName(doc, recv, line0);
            if (recvType.len > 0) {
              baseName = recvType;
              methodName = word;
            }
          }
        }
      }
    }

    // Case 3: cursor is directly on an interface / class / struct name.
    if (baseName.len <= 0) {
      let outDoc = alloc(sizeof(usize) as usize) as usize*;
      outDoc[0] = 0;
      let decl = lspFindTypeDeclAndDocAcrossWorkspace(doc, word, outDoc);
      if (decl != null && (decl.kind == NodeKind.Trait || decl.kind == NodeKind.Class || decl.kind == NodeKind.Struct)) {
        baseName = word;
      }
    }

    if (baseName.len > 0) {
      lspCollectImplementors(baseName, methodName, b, firstBuf, seenBuf, 0);
    } }

  b.writeByte(93);
  return b.toView();
}

// ---------------------------------------------------------------------------
// 14. Call Hierarchy (prepareCallHierarchy, incomingCalls, outgoingCalls)
// ---------------------------------------------------------------------------

function lspWriteCallHierarchyItem(
b: ByteBuffer,
name: String,
kind: i32,
uri: String,
line1: i32,
col1: i32,
endLine1: i32,
endCol1: i32
): void {
  b.writeString("{\"name\":" as u8*);
  lspWriteJsonString(b, name);
  b.writeString(",\"kind\":" as u8*);
  b.writeDecimalI32(kind);
  b.writeString(",\"uri\":" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(",\"range\":" as u8*);
  lspWriteRangeJson(b, line1, col1, endLine1, endCol1, name.len as i32);
  b.writeString(",\"selectionRange\":" as u8*);
  lspWriteRangeJson(b, line1, col1, line1, col1 + (name.len as i32), name.len as i32);
  b.writeString(",\"data\":{\"uri\":" as u8*);
  lspWriteJsonString(b, uri);
  b.writeString(",\"name\":" as u8*);
  lspWriteJsonString(b, name);
  b.writeString("}}" as u8*);
}

function lspFindCallableAndDoc(
preferredDoc: LspDoc?,
name: String,
outDoc: usize*,
outKind: i32*
): AstNode? {
  if (name.len <= 0) return null;
  if (preferredDoc != null) {
    let p = lspActiveProg(preferredDoc);
    if (p != null) {
      let cur = p.firstChild;
      while (cur != null) {
        if ((cur.kind == NodeKind.Fn || cur.kind == NodeKind.MacroFn) && cur.nameLen > 0 && cur.hasName(name)) {
          unsafe { outDoc[0] = preferredDoc as usize;
            outKind[0] = 12; } // Function
          return cur;
        }
        if (cur.kind == NodeKind.Class || cur.kind == NodeKind.Struct || cur.kind == NodeKind.Trait) {
          let m = cur.firstChild;
          while (m != null) {
            if (m.kind == NodeKind.Fn && m.nameLen > 0 && m.hasName(name)) {
              unsafe { outDoc[0] = preferredDoc as usize;
                outKind[0] = 6; } // Method
              return m;
            }
            m = m.next;
          }
        }
        cur = cur.next;
      }
    }
  }
  let w = lspGetWorkspace();
  let d = w.docsHead;
  while (d != null) {
    if (d != preferredDoc) {
      let p = lspActiveProg(d);
      if (p != null) {
        let cur = p.firstChild;
        while (cur != null) {
          if ((cur.kind == NodeKind.Fn || cur.kind == NodeKind.MacroFn) && cur.nameLen > 0 && cur.hasName(name)) {
            unsafe { outDoc[0] = d as usize;
              outKind[0] = 12; }
            return cur;
          }
          if (cur.kind == NodeKind.Class || cur.kind == NodeKind.Struct || cur.kind == NodeKind.Trait) {
            let m = cur.firstChild;
            while (m != null) {
              if (m.kind == NodeKind.Fn && m.nameLen > 0 && m.hasName(name)) {
                unsafe { outDoc[0] = d as usize;
                  outKind[0] = 6; }
                return m;
              }
              m = m.next;
            }
          }
          cur = cur.next;
        }
      }
    }
    d = d.next;
  }
  return null;
}

export function lspHandlePrepareCallHierarchy(doc: LspDoc?, line0: i32, col0: i32): String {
  if (doc == null) return "null";
  let word = lspDocExtractWordAt(doc, line0, col0);
  if (word.len <= 0 || lspIsKeyword(word)) return "null";
  unsafe { let outDoc = alloc(sizeof(usize) as usize) as usize*;
    outDoc[0] = 0;
    let outKind = alloc(4) as i32*;
    outKind[0] = 12;
    let fnNode = lspFindCallableAndDoc(doc, word, outDoc, outKind);
    if (fnNode == null || outDoc[0] == 0) return "null";
    let targetDoc = outDoc[0] as LspDoc;
    let b = new ByteBuffer(256);
    b.writeByte(91);
    lspWriteCallHierarchyItem(
    b,
    fnNode.nameView(),
    outKind[0],
    targetDoc.uri,
    fnNode.line,
    fnNode.col,
    fnNode.getEndLine(),
    fnNode.getEndCol()
    );
    b.writeByte(93);
    return b.toView(); }
}

function lspExtractCalleeName(callNode: AstNode): String {
  let target = callNode.left;
  if (target == null) return String.new(0, 0);
  if (target.kind == NodeKind.Ident && target.nameLen > 0) return target.nameView();
  if (target.kind == NodeKind.Member && target.nameLen > 0) return target.nameView();
  return String.new(0, 0);
}

function lspCollectCallRangesInNode(
node: AstNode?,
targetName: String,
rangesBuf: ByteBuffer,
firstRangePtr: i32*,
depth: i32
): void {
  if (node == null || depth > 128) return;
  if (node.kind == NodeKind.Call) {
    let cname = lspExtractCalleeName(node);
    if (cname.len > 0 && cname.equals(targetName)) {
      unsafe { if (firstRangePtr[0] == 0) rangesBuf.writeByte(44);
        firstRangePtr[0] = 0; }
      let ln = node.line if node.line > 0 else 1;
      let cl = node.col if node.col > 0 else 1;
      if (node.left != null && node.left.line > 0) {
        ln = node.left.line;
        cl = node.left.col;
      }
      lspWriteRangeJson(rangesBuf, ln, cl, ln, cl + (cname.len as i32), cname.len as i32);
    }
  }
  lspCollectCallRangesInNode(node.left, targetName, rangesBuf, firstRangePtr, depth + 1);
  lspCollectCallRangesInNode(node.right, targetName, rangesBuf, firstRangePtr, depth + 1);
  lspCollectCallRangesInNode(node.extra, targetName, rangesBuf, firstRangePtr, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    lspCollectCallRangesInNode(ch, targetName, rangesBuf, firstRangePtr, depth + 1);
    ch = ch.next;
  }
}

function lspCollectCalleeNamesInNode(
node: AstNode?,
seenHeadPtr: usize*,
namesHeadPtr: usize*,
depth: i32
): void {
  if (node == null || depth > 128) return;
  if (node.kind == NodeKind.Call) {
    let cname = lspExtractCalleeName(node);
    if (cname.len > 0 && lspMarkSeen(seenHeadPtr, cname)) {
      unsafe { let item = new StrSeenNode(cname, (namesHeadPtr[0]) as StrSeenNode?);
        namesHeadPtr[0] = item as usize; }
    }
  }
  lspCollectCalleeNamesInNode(node.left, seenHeadPtr, namesHeadPtr, depth + 1);
  lspCollectCalleeNamesInNode(node.right, seenHeadPtr, namesHeadPtr, depth + 1);
  lspCollectCalleeNamesInNode(node.extra, seenHeadPtr, namesHeadPtr, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    lspCollectCalleeNamesInNode(ch, seenHeadPtr, namesHeadPtr, depth + 1);
    ch = ch.next;
  }
}

function lspCheckCallerForIncoming(
callerDoc: LspDoc,
callerFn: AstNode,
callerKind: i32,
targetName: String,
outBuf: ByteBuffer,
firstPtr: i32*
): void {
  if (callerFn.right == null || callerFn.nameLen <= 0) return;
  let rBuf = new ByteBuffer(128);
  unsafe { let frBuf = alloc(4) as i32*;
    frBuf[0] = 1;
    lspCollectCallRangesInNode(callerFn.right, targetName, rBuf, frBuf, 0);
    if (frBuf[0] != 0) return;
    if (firstPtr[0] == 0) outBuf.writeByte(44);
    firstPtr[0] = 0; }
  outBuf.writeString("{\"from\":" as u8*);
  lspWriteCallHierarchyItem(
  outBuf,
  callerFn.nameView(),
  callerKind,
  callerDoc.uri,
  callerFn.line,
  callerFn.col,
  callerFn.getEndLine(),
  callerFn.getEndCol()
  );
  outBuf.writeString(",\"fromRanges\":[" as u8*);
  outBuf.writeView(rBuf.toView());
  outBuf.writeString("]}" as u8*);
}

export function lspHandleIncomingCalls(itemUri: String, itemName: String): String {
  if (itemName.len <= 0) return "[]";
  let _u = itemUri;
  let b = new ByteBuffer(256);
  unsafe { let firstBuf = alloc(4) as i32*;
    firstBuf[0] = 1;
    b.writeByte(91);

    let w = lspGetWorkspace();
    let d = w.docsHead;
    while (d != null) {
      if (lspIsCancelled()) break;
      let p = lspActiveProg(d);
      if (p != null) {
        let cur = p.firstChild;
        while (cur != null) {
          if (cur.kind == NodeKind.Fn || cur.kind == NodeKind.MacroFn) {
            lspCheckCallerForIncoming(d, cur, 12, itemName, b, firstBuf);
          } else if (cur.kind == NodeKind.Class || cur.kind == NodeKind.Struct) {
            let m = cur.firstChild;
            while (m != null) {
              if (m.kind == NodeKind.Fn) {
                lspCheckCallerForIncoming(d, m, 6, itemName, b, firstBuf);
              }
              m = m.next;
            }
          }
          cur = cur.next;
        }
      }
      d = d.next;
    } }

  b.writeByte(93);
  return b.toView();
}

export function lspHandleOutgoingCalls(itemUri: String, itemName: String): String {
  if (itemName.len <= 0) return "[]";
  let w = lspGetWorkspace();
  let prefDoc: LspDoc? = null;
  if (itemUri.len > 0) {
    let cur = w.docsHead;
    while (cur != null) {
      if (cur.uri.equals(itemUri)) {
        prefDoc = cur;
        break;
      }
      cur = cur.next;
    }
  }
  unsafe { let outDoc = alloc(sizeof(usize) as usize) as usize*;
    outDoc[0] = 0;
    let outKind = alloc(4) as i32*;
    outKind[0] = 12;
    let callerFn = lspFindCallableAndDoc(prefDoc, itemName, outDoc, outKind);
    if (callerFn == null || callerFn.right == null) return "[]";

    let seenBuf = alloc(sizeof(usize) as usize) as usize*;
    seenBuf[0] = 0;
    let namesBuf = alloc(sizeof(usize) as usize) as usize*;
    namesBuf[0] = 0;
    lspCollectCalleeNamesInNode(callerFn.right, seenBuf, namesBuf, 0);

    let b = new ByteBuffer(256);
    let first = true;
    b.writeByte(91);

    let calleeNode = (namesBuf[0]) as StrSeenNode?;
    while (calleeNode != null) {
      if (lspIsCancelled()) break;
      let cName = calleeNode.text;
      let cDocBuf = alloc(sizeof(usize) as usize) as usize*;
      cDocBuf[0] = 0;
      let cKindBuf = alloc(4) as i32*;
      cKindBuf[0] = 12;
      let cDecl = lspFindCallableAndDoc(prefDoc, cName, cDocBuf, cKindBuf);
      if (cDecl != null && cDocBuf[0] != 0) {
        let cDoc = cDocBuf[0] as LspDoc;
        let rBuf = new ByteBuffer(128);
        let frBuf = alloc(4) as i32*;
        frBuf[0] = 1;
        lspCollectCallRangesInNode(callerFn.right, cName, rBuf, frBuf, 0);
        if (frBuf[0] == 0) {
          if (!first) b.writeByte(44);
          first = false;
          b.writeString("{\"to\":" as u8*);
          lspWriteCallHierarchyItem(
          b,
          cDecl.nameView(),
          cKindBuf[0],
          cDoc.uri,
          cDecl.line,
          cDecl.col,
          cDecl.getEndLine(),
          cDecl.getEndCol()
          );
          b.writeString(",\"fromRanges\":[" as u8*);
          b.writeView(rBuf.toView());
          b.writeString("]}" as u8*);
        }
      }
      calleeNode = calleeNode.next;
    }

    b.writeByte(93);
    return b.toView(); }
}

// ---------------------------------------------------------------------------
// 15. .msx JSX component definition & hover helpers
// ---------------------------------------------------------------------------

// Returns LSP Location JSON pointing to the component function declaration when cursor is on `<ComponentName ...>` or `</ComponentName>`.
export function lspHandleMsxDefinition(doc: LspDoc?, line0: i32, col0: i32): String {
  if (doc == null) return "null";
  let compName = lspDetectJsxComponentTagAt(doc, line0, col0);
  if (compName.len <= 0) return "null";

  // 1. Local top-level symbols (exact pre-elaboration positions).
  let sym = lspActiveSymbols(doc);
  while (sym != null) {
    if (sym.name.equals(compName) && sym.line > 0 && (sym.nodeKind == NodeKind.Fn || sym.nodeKind == NodeKind.MacroFn)) {
      let b = new ByteBuffer(doc.uri.len + 128);
      b.writeString("{\"uri\":" as u8*);
      lspWriteJsonString(b, doc.uri);
      b.writeString(",\"range\":" as u8*);
      lspWriteRangeJson(b, sym.line, sym.col, sym.endLine, sym.endCol, sym.name.len as i32);
      b.writeByte(125);
      return b.toView();
    }
    sym = sym.next;
  }

  // 2. Local CheckContext function info.
  let ctx = lspActiveCheckCtx(doc);
  if (ctx != null) {
    let fPtr = ctx.findFunction(compName.data as usize, compName.len as i32);
    if (fPtr != 0) {
      unsafe { let fnNode = (fPtr as FunctionInfo).nodePtr;
        if (fnNode != null && fnNode.line > 0) {
          let b = new ByteBuffer(doc.uri.len + 128);
          b.writeString("{\"uri\":" as u8*);
          lspWriteJsonString(b, doc.uri);
          b.writeString(",\"range\":" as u8*);
          lspWriteRangeJson(b, fnNode.line, fnNode.col, fnNode.getEndLine(), fnNode.getEndCol(), compName.len as i32);
          b.writeByte(125);
          return b.toView();
        } }
    }
  }

  // 3. Cross-file workspace function declarations.
  let w = lspGetWorkspace();
  let d = w.docsHead;
  while (d != null) {
    if (d != doc) {
      let dSym = lspActiveSymbols(d);
      while (dSym != null) {
        if (dSym.name.equals(compName) && dSym.line > 0 && (dSym.nodeKind == NodeKind.Fn || dSym.nodeKind == NodeKind.MacroFn)) {
          let b = new ByteBuffer(d.uri.len + 128);
          b.writeString("{\"uri\":" as u8*);
          lspWriteJsonString(b, d.uri);
          b.writeString(",\"range\":" as u8*);
          lspWriteRangeJson(b, dSym.line, dSym.col, dSym.endLine, dSym.endCol, dSym.name.len as i32);
          b.writeByte(125);
          return b.toView();
        }
        dSym = dSym.next;
      }
      let dProg = lspActiveProg(d);
      if (dProg != null) {
        let fnNode = lspFindDeclByNameInProg(dProg, compName, NodeKind.Fn);
        if (fnNode != null && fnNode.line > 0) {
          let b = new ByteBuffer(d.uri.len + 128);
          b.writeString("{\"uri\":" as u8*);
          lspWriteJsonString(b, d.uri);
          b.writeString(",\"range\":" as u8*);
          lspWriteRangeJson(b, fnNode.line, fnNode.col, fnNode.getEndLine(), fnNode.getEndCol(), compName.len as i32);
          b.writeByte(125);
          return b.toView();
        }
      }
    }
    d = d.next;
  }

  return "null";
}

// Returns LSP Hover JSON showing the component function signature (including typed PropsTy struct name if any).
export function lspHandleMsxHover(doc: LspDoc?, line0: i32, col0: i32): String {
  if (doc == null) return "null";
  let compName = lspDetectJsxComponentTagAt(doc, line0, col0);
  if (compName.len <= 0) return "null";

  let sig = new ByteBuffer(128);
  let ctx = lspActiveCheckCtx(doc);
  if (ctx != null) {
    let fPtr = ctx.findFunction(compName.data as usize, compName.len as i32);
    if (fPtr != 0) {
      unsafe { lspBuildFnSignature(sig, ctx, fPtr as FunctionInfo); }
    }
  }
  if (sig.len == 0) {
    unsafe { let ctxOut = alloc(sizeof(usize) as usize) as usize*;
      ctxOut[0] = 0;
      let fnNode = lspFindFnAcrossWorkspace(doc, compName, ctxOut);
      if (fnNode != null) {
        let fnCtx: CheckContext? = ctxOut[0] as CheckContext if ctxOut[0] != 0 else ctx;
        lspBuildFnAstSignature(sig, fnCtx, fnNode);
      } }
  }
  if (sig.len == 0) return "null";

  let md = new ByteBuffer(sig.len + 32);
  md.writeString("```modelscript\n" as u8*);
  md.writeView(sig.toView());
  md.writeString("\n```" as u8*);
  let res = new ByteBuffer(md.len + 64);
  res.writeString("{\"contents\":{\"kind\":\"markdown\",\"value\":" as u8*);
  lspWriteJsonString(res, md.toView());
  res.writeString("}}" as u8*);
  return res.toView();
}
