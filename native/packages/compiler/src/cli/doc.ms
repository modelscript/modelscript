// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc doc <file.ms> [-o <out.md>]` — extracts `///` doc comments, exported
// declarations/signatures, physical `@unit(...)` annotations, and
// `require`/`ensure`/`invariant`/`decreases` contracts directly from the AST
// into clean Markdown.
// Stage-0 safe: zero generics, no `Class*` pointer arrays.
import { alloc } from "@modelscript/std/mem/arena";
import { readFileToStringView, writeFile } from "@modelscript/std/sys/bootstrap/fs";
import { print, printError } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  CONTRACT_DECREASES,
  CONTRACT_ENSURE,
  CONTRACT_IMPLEMENTS,
  CONTRACT_INVARIANT,
  CONTRACT_REQUIRE,
  NodeKind,
  astPoolInit,
} from "../ir/ast";
import { diagError, diagFlushStructured, diagRegisterFile, diagRegisterFileSource } from "../diag";
import { aotGlrLastArena, ensureAotTablesLoaded, parseWithAot } from "../parse/driver";
import {
  TK_ANDAND,
  TK_BANG,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PLUS,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import { setLowerFileId } from "../syntax/helpers";
import { lowerGlrCstToAst } from "../syntax/lower";

class DocLineIndex {
  starts: i32*;
  ends: i32*;
  count: i32;
}

function buildLineIndex(src: String): DocLineIndex {
  let lineCount = 1;
  let i: isize = 0;
  while (i < src.len) {
    let ch = 0;
    unsafe { ch = src.data[i] as i32; }
    if (ch == 10) lineCount += 1;
    i += 1;
  }
  unsafe {
    let starts = alloc((lineCount * 4) as usize) as i32*;
    let ends = alloc((lineCount * 4) as usize) as i32*;
    let li = 0;
    let ls = 0;
    let p = 0;
    while (p < src.len as i32) {
      if ((src.data[p] as i32) == 10) {
        let le = p;
        if (le > ls && (src.data[le - 1] as i32) == 13) le -= 1;
        starts[li] = ls;
        ends[li] = le;
        li += 1;
        ls = p + 1;
      }
      p += 1;
    }
    let le = src.len as i32;
    if (le > ls && (src.data[le - 1] as i32) == 13) le -= 1;
    starts[li] = ls;
    ends[li] = le;
    return DocLineIndex { starts: starts, ends: ends, count: li + 1 };
  }
}

function lineTrimmedView(src: String, idx: DocLineIndex, line1: i32): String {
  if (line1 < 1 || line1 > idx.count) return String.new(0, 0);
  unsafe {
    let s = idx.starts[line1 - 1];
    let e = idx.ends[line1 - 1];
    while (s < e && ((src.data[s] as i32) == 32 || (src.data[s] as i32) == 9)) s += 1;
    while (e > s && ((src.data[e - 1] as i32) == 32 || (src.data[e - 1] as i32) == 9)) e -= 1;
    return String.new(src.data as usize + (s as usize), (e - s) as isize);
  }
}

function isDocCommentLine(trimmed: String): bool {
  if (trimmed.len < 3) return false;
  unsafe {
    if ((trimmed.data[0] as i32) != 47 || (trimmed.data[1] as i32) != 47 || (trimmed.data[2] as i32) != 47) {
      return false;
    }
    // Exclude `////` banner lines.
    if (trimmed.len >= 4 && (trimmed.data[3] as i32) == 47) return false;
  }
  return true;
}

function isAnnotationLine(trimmed: String): bool {
  if (trimmed.len < 2) return false;
  unsafe { return (trimmed.data[0] as i32) == 64; } // '@'
}

function extractLeadingDocComment(src: String, idx: DocLineIndex, declLine1: i32): String {
  let cursor = declLine1 - 1;
  // Walk upward past annotation lines (e.g. `@unit("m")`) sitting between `///` and declaration.
  while (cursor >= 1) {
    let t = lineTrimmedView(src, idx, cursor);
    if (isAnnotationLine(t)) {
      cursor -= 1;
      continue;
    }
    break;
  }
  let endLine = cursor;
  while (cursor >= 1) {
    let t = lineTrimmedView(src, idx, cursor);
    if (isDocCommentLine(t)) cursor -= 1;
    else break;
  }
  let startLine = cursor + 1;
  if (startLine > endLine) return String.new(0, 0);

  let out = new ByteBuffer(256);
  for (let ln = startLine; ln <= endLine; ln += 1) {
    let t = lineTrimmedView(src, idx, ln);
    let body = t.slice(3, t.len);
    if (body.len > 0) {
      let c0 = 0;
      unsafe { c0 = body.data[0] as i32; }
      if (c0 == 32) body = body.slice(1, body.len);
    }
    out.writeView(body);
    out.writeByte(10);
  }
  return out.toView();
}

function docOpSymbol(op: i32): String {
  if (op == TK_PLUS) return "+";
  if (op == TK_MINUS) return "-";
  if (op == TK_STAR) return "*";
  if (op == TK_SLASH) return "/";
  if (op == TK_PERCENT) return "%";
  if (op == TK_EQEQ) return "==";
  if (op == TK_NEQ) return "!=";
  if (op == TK_LT) return "<";
  if (op == TK_LTE) return "<=";
  if (op == TK_GT) return ">";
  if (op == TK_GTE) return ">=";
  if (op == TK_ANDAND) return "&&";
  if (op == TK_OROR) return "||";
  return "?";
}

function writeDocExpr(b: ByteBuffer, e: AstNode?, depth: i32): void {
  if (e == null || depth > 24) return;
  let k = e.kind;
  if (k == NodeKind.Ident) {
    b.writeView(e.nameView());
  } else if (k == NodeKind.Int) {
    b.writeDecimalI32(e.intVal);
  } else if (k == NodeKind.Float) {
    b.writeDecimalI32(e.getFloatVal() as i32);
    b.writeString(".0" as u8*);
  } else if (k == NodeKind.Bool) {
    b.writeString("true" as u8* if e.intVal != 0 else "false" as u8*);
  } else if (k == NodeKind.Str) {
    b.writeByte(34);
    b.writeView(e.nameView());
    b.writeByte(34);
  } else if (k == NodeKind.Null) {
    b.writeString("null" as u8*);
  } else if (k == NodeKind.Member) {
    writeDocExpr(b, e.left, depth + 1);
    b.writeByte(46);
    b.writeView(e.nameView());
  } else if (k == NodeKind.Index) {
    writeDocExpr(b, e.left, depth + 1);
    b.writeByte(91);
    writeDocExpr(b, e.right, depth + 1);
    b.writeByte(93);
  } else if (k == NodeKind.Unary) {
    if (e.op == TK_BANG) b.writeByte(33);
    else if (e.op == TK_MINUS) b.writeByte(45);
    writeDocExpr(b, e.left, depth + 1);
  } else if (k == NodeKind.Binary) {
    writeDocExpr(b, e.left, depth + 1);
    b.writeByte(32);
    b.writeView(docOpSymbol(e.op));
    b.writeByte(32);
    writeDocExpr(b, e.right, depth + 1);
  } else if (k == NodeKind.Call) {
    writeDocExpr(b, e.left, depth + 1);
    b.writeByte(40);
    let arg = e.firstChild;
    let first = true;
    while (arg != null) {
      if (!first) b.writeString(", " as u8*);
      writeDocExpr(b, arg, depth + 1);
      first = false;
      arg = arg.next;
    }
    b.writeByte(41);
  } else if (k == NodeKind.Block) {
    let st = e.firstChild;
    let first = true;
    while (st != null) {
      if (!first) b.writeString("; " as u8*);
      if (st.kind == NodeKind.ExprStmt && st.left != null) {
        writeDocExpr(b, st.left, depth + 1);
      } else {
        writeDocExpr(b, st, depth + 1);
      }
      first = false;
      st = st.next;
    }
  } else if (k == NodeKind.ExprStmt) {
    writeDocExpr(b, e.left, depth + 1);
  }
}

function contractKindLabel(op: i32): String {
  if (op == CONTRACT_REQUIRE) return "require";
  if (op == CONTRACT_ENSURE) return "ensure";
  if (op == CONTRACT_INVARIANT) return "invariant";
  if (op == CONTRACT_DECREASES) return "decreases";
  if (op == CONTRACT_IMPLEMENTS) return "implements";
  return "contract";
}

function writeUnitFromAnnotations(b: ByteBuffer, annHead: AstNode?): bool {
  let cur = annHead;
  let found = false;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.nameView().equals("unit")) {
      let uv = cur.extView();
      if (uv.len > 0) {
        b.writeString("- **Unit:** `" as u8*);
        b.writeView(uv);
        b.writeString("`\n" as u8*);
        found = true;
      }
    }
    cur = cur.next;
  }
  return found;
}

function writeContractsList(b: ByteBuffer, first: AstNode?): bool {
  let cur = first;
  let emitted = false;
  while (cur != null) {
    if (cur.kind == NodeKind.Contract) {
      if (!emitted) {
        b.writeString("\n**Contracts:**\n" as u8*);
        emitted = true;
      }
      b.writeString("- `" as u8*);
      b.writeView(contractKindLabel(cur.op));
      b.writeString("` " as u8*);
      if (cur.left != null) {
        b.writeByte(96);
        writeDocExpr(b, cur.left, 0);
        b.writeByte(96);
      }
      b.writeByte(10);
    }
    cur = cur.next;
  }
  return emitted;
}

function writeDocTypeNode(b: ByteBuffer, tn: AstNode?): void {
  if (tn == null) {
    b.writeString("unknown" as u8*);
    return;
  }
  if (tn.namePtr != 0 && tn.nameLen > 0) {
    unsafe { b.writeBytes(tn.namePtr as u8*, tn.nameLen as isize); }
  } else {
    b.writeString("unknown" as u8*);
  }
}

function writeFnSignature(b: ByteBuffer, fnNode: AstNode): void {
  if (fnNode.isExport()) b.writeString("export " as u8*);
  if (fnNode.isAsync()) b.writeString("async " as u8*);
  b.writeString("function " as u8*);
  b.writeView(fnNode.nameView());
  b.writeByte(40);
  let p = fnNode.firstChild;
  let pi = 0;
  while (p != null) {
    if (p.kind == NodeKind.Param) {
      if (pi > 0) b.writeString(", " as u8*);
      b.writeView(p.nameView());
      b.writeString(": " as u8*);
      writeDocTypeNode(b, p.typeNode);
      pi += 1;
    }
    p = p.next;
  }
  b.writeString("): " as u8*);
  if (fnNode.extra != null) writeDocTypeNode(b, fnNode.extra);
  else b.writeString("void" as u8*);
  if (fnNode.throwsType != null) {
    b.writeString(" throws " as u8*);
    writeDocTypeNode(b, fnNode.throwsType);
  }
}

function emitFnDoc(out: ByteBuffer, src: String, idx: DocLineIndex, fnNode: AstNode, headingPrefix: String): void {
  out.writeView(headingPrefix);
  out.writeString(" `" as u8*);
  out.writeView(fnNode.nameView());
  out.writeString("`\n\n" as u8*);

  out.writeString("```ms\n" as u8*);
  writeFnSignature(out, fnNode);
  out.writeString("\n```\n" as u8*);

  let doc = extractLeadingDocComment(src, idx, fnNode.line);
  if (doc.len > 0) {
    out.writeByte(10);
    out.writeView(doc);
  }

  let _ = writeUnitFromAnnotations(out, fnNode.typeNode);

  let wroteHeader = writeContractsList(out, fnNode.typeNode);
  let body = fnNode.right;
  if (body != null && body.kind == NodeKind.Block) {
    let st = body.firstChild;
    while (st != null) {
      if (st.kind == NodeKind.Contract) {
        if (!wroteHeader) {
          out.writeString("\n**Contracts:**\n" as u8*);
          wroteHeader = true;
        }
        out.writeString("- `" as u8*);
        out.writeView(contractKindLabel(st.op));
        out.writeString("` " as u8*);
        if (st.left != null) {
          out.writeByte(96);
          writeDocExpr(out, st.left, 0);
          out.writeByte(96);
        }
        out.writeByte(10);
      }
      st = st.next;
    }
  }
  out.writeByte(10);
}

function emitStructOrClassDoc(out: ByteBuffer, src: String, idx: DocLineIndex, node: AstNode): void {
  let kw: String = "struct";
  if (node.kind == NodeKind.Class) kw = "class";
  out.writeString("### `" as u8*);
  out.writeView(kw);
  out.writeByte(32);
  out.writeView(node.nameView());
  out.writeString("`\n\n" as u8*);

  let doc = extractLeadingDocComment(src, idx, node.line);
  if (doc.len > 0) {
    out.writeView(doc);
    out.writeByte(10);
  }
  let _ = writeUnitFromAnnotations(out, node.extra);
  let _ = writeContractsList(out, node.firstChild);

  let mem = node.firstChild;
  let wroteFields = false;
  while (mem != null) {
    if (mem.kind == NodeKind.Field) {
      if (!wroteFields) {
        out.writeString("**Fields:**\n" as u8*);
        wroteFields = true;
      }
      out.writeString("- `" as u8*);
      out.writeView(mem.nameView());
      out.writeString(": " as u8*);
      writeDocTypeNode(out, mem.typeNode);
      out.writeByte(96);
      let fAnn = mem.extra;
      while (fAnn != null) {
        if (fAnn.kind == NodeKind.Annotation && fAnn.nameView().equals("unit") && fAnn.extLen > 0) {
          out.writeString(" (`@unit(\"" as u8*);
          out.writeView(fAnn.extView());
          out.writeString("\")`)" as u8*);
        }
        fAnn = fAnn.next;
      }
      out.writeByte(10);
    }
    mem = mem.next;
  }
  if (wroteFields) out.writeByte(10);

  mem = node.firstChild;
  while (mem != null) {
    if (mem.kind == NodeKind.Fn) {
      emitFnDoc(out, src, idx, mem, "####");
    }
    mem = mem.next;
  }
}

function emitNewtypeDoc(out: ByteBuffer, src: String, idx: DocLineIndex, nt: AstNode): void {
  let kw: String = "newtype";
  if (nt.intVal == 1) kw = "type";
  out.writeString("### `" as u8*);
  out.writeView(nt.nameView());
  out.writeString("`\n\n```ms\n" as u8*);
  if (nt.isExport()) out.writeString("export " as u8*);
  out.writeView(kw);
  out.writeByte(32);
  out.writeView(nt.nameView());
  out.writeString(" = " as u8*);
  writeDocTypeNode(out, nt.typeNode);
  out.writeString(";\n```\n\n" as u8*);

  let doc = extractLeadingDocComment(src, idx, nt.line);
  if (doc.len > 0) {
    out.writeView(doc);
    out.writeByte(10);
  }
  if (nt.extLen > 0) {
    out.writeString("- **Unit:** `" as u8*);
    out.writeView(nt.extView());
    out.writeString("`\n\n" as u8*);
  }
}

function emitEnumDoc(out: ByteBuffer, src: String, idx: DocLineIndex, en: AstNode): void {
  out.writeString("### `enum " as u8*);
  out.writeView(en.nameView());
  out.writeString("`\n\n" as u8*);

  let doc = extractLeadingDocComment(src, idx, en.line);
  if (doc.len > 0) {
    out.writeView(doc);
    out.writeByte(10);
  }
  let v = en.firstChild;
  let wrote = false;
  while (v != null) {
    if (!wrote) {
      out.writeString("**Variants:**\n" as u8*);
      wrote = true;
    }
    out.writeString("- `" as u8*);
    out.writeView(v.nameView());
    out.writeString("`\n" as u8*);
    v = v.next;
  }
  out.writeByte(10);
}

function emitGlobalDoc(out: ByteBuffer, src: String, idx: DocLineIndex, g: AstNode): void {
  out.writeString("### `" as u8*);
  out.writeView(g.nameView());
  out.writeString("`\n\n```ms\n" as u8*);
  if (g.isExport()) out.writeString("export " as u8*);
  out.writeString("const " as u8*);
  out.writeView(g.nameView());
  out.writeString(": " as u8*);
  writeDocTypeNode(out, g.typeNode);
  out.writeString("\n```\n\n" as u8*);
  let doc = extractLeadingDocComment(src, idx, g.line);
  if (doc.len > 0) {
    out.writeView(doc);
    out.writeByte(10);
  }
  let _ = writeUnitFromAnnotations(out, g.extra);
}

function isDocumentableDecl(kind: i32): bool {
  return (
    kind == NodeKind.Fn ||
    kind == NodeKind.Struct ||
    kind == NodeKind.Class ||
    kind == NodeKind.Enum ||
    kind == NodeKind.Newtype ||
    kind == NodeKind.GlobalLet ||
    kind == NodeKind.Trait
  );
}

export function runCliDoc(inPath: String, outPath: String): i32 {
  if (!inPath.isValid() || inPath.len <= 0) {
    printError("usage: msc doc <file.ms> [-o <out.md>]\n" as usize, 38);
    return 1;
  }
  astPoolInit();
  let src = readFileToStringView(inPath);
  if (!src.isValid() || src.len < 0) {
    diagError("failed to read file for doc");
    diagFlushStructured();
    return 2;
  }
  if (!ensureAotTablesLoaded()) {
    diagError("failed to load grammar tables for doc");
    diagFlushStructured();
    return 2;
  }
  let entryFid = diagRegisterFile(inPath);
  diagRegisterFileSource(entryFid, src.data as usize, src.len as i32);
  let rootId = parseWithAot(src);
  if (rootId < 0) {
    diagError("failed to parse file for doc");
    diagFlushStructured();
    return 2;
  }
  setLowerFileId(entryFid);
  let prog = lowerGlrCstToAst(aotGlrLastArena(), rootId, src.data as usize);
  let idx = buildLineIndex(src);

  let exportCount = 0;
  let scan = prog.firstChild;
  while (scan != null) {
    if (isDocumentableDecl(scan.kind) && scan.isExport()) exportCount += 1;
    scan = scan.next;
  }
  let includeAll = exportCount == 0;

  let out = new ByteBuffer(2048);
  out.writeString("# API Reference: `" as u8*);
  out.writeView(inPath);
  out.writeString("`\n\n" as u8*);
  if (includeAll) {
    out.writeString("## Declarations\n\n" as u8*);
  } else {
    out.writeString("## Exported API\n\n" as u8*);
  }

  let decl = prog.firstChild;
  let emitted = 0;
  while (decl != null) {
    if (isDocumentableDecl(decl.kind) && (includeAll || decl.isExport())) {
      if (decl.kind == NodeKind.Fn) emitFnDoc(out, src, idx, decl, "###");
      else if (decl.kind == NodeKind.Struct || decl.kind == NodeKind.Class) emitStructOrClassDoc(out, src, idx, decl);
      else if (decl.kind == NodeKind.Newtype) emitNewtypeDoc(out, src, idx, decl);
      else if (decl.kind == NodeKind.Enum) emitEnumDoc(out, src, idx, decl);
      else if (decl.kind == NodeKind.GlobalLet) emitGlobalDoc(out, src, idx, decl);
      else if (decl.kind == NodeKind.Trait) {
        out.writeString("### `trait " as u8*);
        out.writeView(decl.nameView());
        out.writeString("`\n\n" as u8*);
        let tdoc = extractLeadingDocComment(src, idx, decl.line);
        if (tdoc.len > 0) {
          out.writeView(tdoc);
          out.writeByte(10);
        }
      }
      emitted += 1;
    }
    decl = decl.next;
  }

  if (emitted == 0) {
    out.writeString("_No documented declarations found._\n" as u8*);
  }

  if (outPath.isValid() && outPath.len > 0) {
    let wr = writeFile(outPath.data as usize, outPath.len, out.data as usize, out.len);
    if (wr < 0) {
      diagError("failed to write documentation output file");
      diagFlushStructured();
      return 3;
    }
  } else {
    print(out.data as usize, out.len as usize);
  }
  return 0;
}
