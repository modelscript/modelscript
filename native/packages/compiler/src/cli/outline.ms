// SPDX-License-Identifier: AGPL-3.0-or-later
// `msc outline <file.ms>` — emits a compact, body-stripped API skeleton
// (1-line signatures, exported types/functions/methods/fields, throws,
// require/ensure/invariant contracts, @unit(...), and first line of `///` docs).
// Stage-0 safe: zero generics, no `Class*` pointer arrays, no ternary string literals.
import { alloc } from "@modelscript/std/mem/arena";
import { readFileToStringView } from "@modelscript/std/sys/bootstrap/fs";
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
  DECL_FLAG_ABSTRACT,
  DECL_FLAG_CALLABLE,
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

class OutlineLineIndex {
  starts: i32*;
  ends: i32*;
  count: i32;
}

function buildLineIndex(src: String): OutlineLineIndex {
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
    return OutlineLineIndex { starts: starts, ends: ends, count: li + 1 };
  }
}

function lineTrimmedView(src: String, idx: OutlineLineIndex, line1: i32): String {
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
  unsafe { return (trimmed.data[0] as i32) == 64; }
}

function extractFirstDocLine(src: String, idx: OutlineLineIndex, declLine1: i32): String {
  let cursor = declLine1 - 1;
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

  let ln = startLine;
  while (ln <= endLine) {
    let t = lineTrimmedView(src, idx, ln);
    let body = t.slice(3, t.len);
    body = body.trim();
    if (body.len > 0) return body;
    ln += 1;
  }
  return String.new(0, 0);
}

function outlineOpSymbol(op: i32): String {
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

function writeOutlineExpr(b: ByteBuffer, e: AstNode?, depth: i32): void {
  if (e == null || depth > 20) return;
  let k = e.kind;
  if (k == NodeKind.Ident) {
    b.writeView(e.nameView());
    return;
  }
  if (k == NodeKind.Int) {
    b.writeDecimalI32(e.intVal);
    return;
  }
  if (k == NodeKind.Float) {
    b.writeDecimalI32(e.getFloatVal() as i32);
    b.writeString(".0" as u8*);
    return;
  }
  if (k == NodeKind.Bool) {
    if (e.intVal != 0) b.writeString("true" as u8*);
    else b.writeString("false" as u8*);
    return;
  }
  if (k == NodeKind.Str) {
    b.writeByte(34);
    b.writeView(e.nameView());
    b.writeByte(34);
    return;
  }
  if (k == NodeKind.Null) {
    b.writeString("null" as u8*);
    return;
  }
  if (k == NodeKind.Member) {
    writeOutlineExpr(b, e.left, depth + 1);
    b.writeByte(46);
    b.writeView(e.nameView());
    return;
  }
  if (k == NodeKind.Index) {
    writeOutlineExpr(b, e.left, depth + 1);
    b.writeByte(91);
    writeOutlineExpr(b, e.right, depth + 1);
    b.writeByte(93);
    return;
  }
  if (k == NodeKind.Unary) {
    if (e.op == TK_BANG) b.writeByte(33);
    else if (e.op == TK_MINUS) b.writeByte(45);
    writeOutlineExpr(b, e.left, depth + 1);
    return;
  }
  if (k == NodeKind.Binary) {
    writeOutlineExpr(b, e.left, depth + 1);
    b.writeByte(32);
    b.writeView(outlineOpSymbol(e.op));
    b.writeByte(32);
    writeOutlineExpr(b, e.right, depth + 1);
    return;
  }
  if (k == NodeKind.Call) {
    writeOutlineExpr(b, e.left, depth + 1);
    b.writeByte(40);
    let arg = e.firstChild;
    let first = true;
    while (arg != null) {
      if (!first) b.writeString(", " as u8*);
      writeOutlineExpr(b, arg, depth + 1);
      first = false;
      arg = arg.next;
    }
    b.writeByte(41);
    return;
  }
  if (k == NodeKind.Block) {
    let st = e.firstChild;
    let first = true;
    while (st != null) {
      if (!first) b.writeString("; " as u8*);
      if (st.kind == NodeKind.ExprStmt && st.left != null) {
        writeOutlineExpr(b, st.left, depth + 1);
      } else {
        writeOutlineExpr(b, st, depth + 1);
      }
      first = false;
      st = st.next;
    }
    return;
  }
  if (k == NodeKind.ExprStmt) {
    writeOutlineExpr(b, e.left, depth + 1);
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

function writeOutlineTypeNode(b: ByteBuffer, tn: AstNode?, depth: i32): void {
  if (tn == null || depth > 16) {
    b.writeString("unknown" as u8*);
    return;
  }
  if (tn.kind == NodeKind.Int) {
    if (tn.namePtr != 0 && tn.nameLen > 0) {
      unsafe { b.writeBytes(tn.namePtr as u8*, tn.nameLen as isize); }
    } else {
      b.writeDecimalI32(tn.intVal);
    }
    return;
  }
  if (tn.kind == NodeKind.Ident) {
    b.writeView(tn.nameView());
    return;
  }
  let name = tn.nameView();
  if (name.equals("ptr") && tn.firstChild != null) {
    writeOutlineTypeNode(b, tn.firstChild, depth + 1);
    b.writeByte(42);
    return;
  }
  if (name.equals("opt") && tn.firstChild != null) {
    writeOutlineTypeNode(b, tn.firstChild, depth + 1);
    b.writeByte(63);
    return;
  }
  if (name.equals("Slice") && tn.firstChild != null) {
    writeOutlineTypeNode(b, tn.firstChild, depth + 1);
    b.writeString("[]" as u8*);
    return;
  }
  if (name.equals("__array") && tn.firstChild != null) {
    writeOutlineTypeNode(b, tn.firstChild, depth + 1);
    b.writeByte(91);
    if (tn.right != null) writeOutlineTypeNode(b, tn.right, depth + 1);
    b.writeByte(93);
    return;
  }
  if (name.equals("__union") && tn.firstChild != null) {
    let mem: AstNode? = tn.firstChild;
    let first = true;
    while (mem != null) {
      if (!first) b.writeString(" | " as u8*);
      writeOutlineTypeNode(b, mem, depth + 1);
      first = false;
      mem = mem.next;
    }
    return;
  }
  if (name.equals("Tuple") && tn.firstChild != null) {
    b.writeByte(40);
    let el = tn.firstChild;
    let first = true;
    while (el != null) {
      if (!first) b.writeString(", " as u8*);
      writeOutlineTypeNode(b, el, depth + 1);
      first = false;
      el = el.next;
    }
    b.writeByte(41);
    return;
  }
  if (name.equals("Fn")) {
    b.writeByte(40);
    let arg = tn.firstChild;
    let first = true;
    while (arg != null) {
      if (!first) b.writeString(", " as u8*);
      writeOutlineTypeNode(b, arg, depth + 1);
      first = false;
      arg = arg.next;
    }
    b.writeString(") => " as u8*);
    if (tn.right != null) writeOutlineTypeNode(b, tn.right, depth + 1);
    else b.writeString("void" as u8*);
    return;
  }
  if (tn.op == 2 && tn.extLen > 0) {
    b.writeView(tn.extView());
    b.writeByte(46);
  }
  if (tn.namePtr != 0 && tn.nameLen > 0) {
    unsafe { b.writeBytes(tn.namePtr as u8*, tn.nameLen as isize); }
  } else {
    b.writeString("unknown" as u8*);
  }
  if (tn.firstChild != null) {
    b.writeByte(60);
    let tArg = tn.firstChild;
    let first = true;
    while (tArg != null) {
      if (!first) b.writeString(", " as u8*);
      writeOutlineTypeNode(b, tArg, depth + 1);
      first = false;
      tArg = tArg.next;
    }
    b.writeByte(62);
  }
}

function writeTypeParams(b: ByteBuffer, tpHead: AstNode?): void {
  if (tpHead == null) return;
  b.writeByte(60);
  let cur: AstNode? = tpHead;
  let first = true;
  while (cur != null) {
    if (!first) b.writeString(", " as u8*);
    if (cur.op == 1) {
      b.writeString("const " as u8*);
      b.writeView(cur.nameView());
      b.writeString(": " as u8*);
      writeOutlineTypeNode(b, cur.typeNode, 0);
    } else {
      b.writeView(cur.nameView());
      if (cur.typeNode != null) {
        b.writeString(": " as u8*);
        let bnd = cur.typeNode;
        let bFirst = true;
        while (bnd != null) {
          if (!bFirst) b.writeString(" + " as u8*);
          writeOutlineTypeNode(b, bnd, 0);
          bFirst = false;
          bnd = bnd.next;
        }
      }
    }
    first = false;
    cur = cur.next;
  }
  b.writeByte(62);
}

function writeInlineUnitAnn(b: ByteBuffer, annHead: AstNode?, indent: String): void {
  let cur = annHead;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.nameView().equals("unit") && cur.extLen > 0) {
      b.writeView(indent);
      b.writeString("@unit(\"" as u8*);
      b.writeView(cur.extView());
      b.writeString("\")\n" as u8*);
    }
    cur = cur.next;
  }
}

function writeInlineUnitSuffix(b: ByteBuffer, annHead: AstNode?): void {
  let cur = annHead;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.nameView().equals("unit") && cur.extLen > 0) {
      b.writeString(" @unit(\"" as u8*);
      b.writeView(cur.extView());
      b.writeString("\")" as u8*);
    }
    cur = cur.next;
  }
}

function writeContractInline(b: ByteBuffer, cn: AstNode): void {
  b.writeByte(32);
  b.writeView(contractKindLabel(cn.op));
  if (cn.left != null) {
    b.writeByte(32);
    writeOutlineExpr(b, cn.left, 0);
  }
}

function writeInlineContractsFromList(b: ByteBuffer, first: AstNode?): void {
  let cur = first;
  while (cur != null) {
    if (cur.kind == NodeKind.Contract) {
      writeContractInline(b, cur);
    }
    cur = cur.next;
  }
}

function writeFirstDocComment(out: ByteBuffer, src: String, idx: OutlineLineIndex, declLine1: i32, indent: String): void {
  let docLine = extractFirstDocLine(src, idx, declLine1);
  if (docLine.len > 0) {
    out.writeView(indent);
    out.writeString("/// " as u8*);
    out.writeView(docLine);
    out.writeByte(10);
  }
}

function writeFnModifiers(out: ByteBuffer, fnNode: AstNode, isMethod: bool): void {
  if (!isMethod && fnNode.isExport()) out.writeString("export " as u8*);
  if (fnNode.isDeclare()) out.writeString("declare " as u8*);
  if (isMethod && fnNode.isPrivate()) out.writeString("private " as u8*);
  if (isMethod && fnNode.isProtected()) out.writeString("protected " as u8*);
  if (isMethod && fnNode.isStatic()) out.writeString("static " as u8*);
  if (isMethod && fnNode.isOverride()) out.writeString("override " as u8*);
  if (fnNode.isAsync()) out.writeString("async " as u8*);
  if (fnNode.isUnsafe()) out.writeString("unsafe " as u8*);
  if (fnNode.isGetter()) out.writeString("get " as u8*);
  if (fnNode.isSetter()) out.writeString("set " as u8*);
  if (fnNode.kind == NodeKind.MacroFn) {
    out.writeString("macro function " as u8*);
  } else if (!isMethod) {
    out.writeString("function " as u8*);
  }
}

function writeFnParams(out: ByteBuffer, firstChild: AstNode?): void {
  out.writeByte(40);
  let p = firstChild;
  let pi = 0;
  while (p != null) {
    if (p.kind == NodeKind.Param) {
      if (pi > 0) out.writeString(", " as u8*);
      out.writeView(p.nameView());
      out.writeString(": " as u8*);
      writeOutlineTypeNode(out, p.typeNode, 0);
      pi += 1;
    }
    p = p.next;
  }
  out.writeByte(41);
}

function emitFnOutline(out: ByteBuffer, src: String, idx: OutlineLineIndex, fnNode: AstNode, isMethod: bool, indent: String): void {
  if (isMethod && fnNode.isPrivate()) return;
  writeFirstDocComment(out, src, idx, fnNode.line, indent);
  writeInlineUnitAnn(out, fnNode.typeNode, indent);
  out.writeView(indent);
  writeFnModifiers(out, fnNode, isMethod);
  out.writeView(fnNode.nameView());
  writeTypeParams(out, fnNode.left);
  writeFnParams(out, fnNode.firstChild);
  out.writeString(": " as u8*);
  if (fnNode.extra != null) writeOutlineTypeNode(out, fnNode.extra, 0);
  else out.writeString("void" as u8*);
  if (fnNode.throwsType != null) {
    out.writeString(" throws " as u8*);
    writeOutlineTypeNode(out, fnNode.throwsType, 0);
  } else if (fnNode.isRethrows()) {
    out.writeString(" rethrows" as u8*);
  }
  // Signature contracts (and implements clauses).
  writeInlineContractsFromList(out, fnNode.typeNode);
  // Body contracts only — zero function body statements emitted.
  let body = fnNode.right;
  if (body != null && body.kind == NodeKind.Block) {
    writeInlineContractsFromList(out, body.firstChild);
  }
  out.writeString(";\n" as u8*);
}

function emitStructOrClassOutline(out: ByteBuffer, src: String, idx: OutlineLineIndex, node: AstNode): void {
  let indent: String = "";
  let memIndent: String = "  ";
  writeFirstDocComment(out, src, idx, node.line, indent);
  writeInlineUnitAnn(out, node.extra, indent);
  if (node.isExport()) out.writeString("export " as u8*);
  if ((node.op & DECL_FLAG_ABSTRACT) != 0) out.writeString("abstract " as u8*);
  if (node.kind == NodeKind.Class) out.writeString("class " as u8*);
  else out.writeString("struct " as u8*);
  out.writeView(node.nameView());
  writeTypeParams(out, node.left);
  if (node.right != null) {
    out.writeString(" extends " as u8*);
    writeOutlineTypeNode(out, node.right, 0);
  }
  if (node.typeNode != null) {
    out.writeString(" implements " as u8*);
    let im = node.typeNode;
    let first = true;
    while (im != null) {
      if (!first) out.writeString(", " as u8*);
      writeOutlineTypeNode(out, im, 0);
      first = false;
      im = im.next;
    }
  }

  let hasBody = false;
  let scan = node.firstChild;
  while (scan != null) {
    if (scan.kind == NodeKind.Contract) hasBody = true;
    else if (scan.kind == NodeKind.Field && !scan.isPrivate()) hasBody = true;
    else if (scan.kind == NodeKind.Fn && !scan.isPrivate()) hasBody = true;
    if (hasBody) break;
    scan = scan.next;
  }
  if (!hasBody) {
    out.writeString(" {}\n" as u8*);
    return;
  }
  out.writeString(" {\n" as u8*);

  let mem = node.firstChild;
  while (mem != null) {
    if (mem.kind == NodeKind.Contract) {
      out.writeView(memIndent);
      out.writeView(contractKindLabel(mem.op));
      if (mem.left != null) {
        out.writeByte(32);
        writeOutlineExpr(out, mem.left, 0);
      }
      out.writeString(";\n" as u8*);
    } else if (mem.kind == NodeKind.Field && !mem.isPrivate()) {
      out.writeView(memIndent);
      if (mem.isStatic()) out.writeString("static " as u8*);
      if (mem.isProtected()) out.writeString("protected " as u8*);
      if ((mem.op & 16384) != 0) out.writeString("readonly " as u8*);
      out.writeView(mem.nameView());
      out.writeString(": " as u8*);
      writeOutlineTypeNode(out, mem.typeNode, 0);
      writeInlineUnitSuffix(out, mem.extra);
      out.writeString(";\n" as u8*);
    } else if (mem.kind == NodeKind.Fn) {
      emitFnOutline(out, src, idx, mem, true, memIndent);
    }
    mem = mem.next;
  }
  out.writeString("}\n" as u8*);
}

function emitEnumOutline(out: ByteBuffer, src: String, idx: OutlineLineIndex, en: AstNode): void {
  let indent: String = "";
  writeFirstDocComment(out, src, idx, en.line, indent);
  if (en.isExport()) out.writeString("export " as u8*);
  out.writeString("enum " as u8*);
  out.writeView(en.nameView());
  writeTypeParams(out, en.left);
  out.writeString(" {" as u8*);
  let v = en.firstChild;
  let first = true;
  while (v != null) {
    if (!first) out.writeByte(44);
    out.writeByte(32);
    out.writeView(v.nameView());
    if (v.firstChild != null) {
      out.writeByte(40);
      let vf = v.firstChild;
      let vfFirst = true;
      while (vf != null) {
        if (!vfFirst) out.writeString(", " as u8*);
        out.writeView(vf.nameView());
        out.writeString(": " as u8*);
        writeOutlineTypeNode(out, vf.typeNode, 0);
        vfFirst = false;
        vf = vf.next;
      }
      out.writeByte(41);
    }
    first = false;
    v = v.next;
  }
  out.writeString(" }\n" as u8*);
}

function emitTraitOutline(out: ByteBuffer, src: String, idx: OutlineLineIndex, tr: AstNode): void {
  let indent: String = "";
  let memIndent: String = "  ";
  writeFirstDocComment(out, src, idx, tr.line, indent);
  if (tr.isExport()) out.writeString("export " as u8*);
  out.writeString("interface " as u8*);
  out.writeView(tr.nameView());
  writeTypeParams(out, tr.left);
  let isCallable = (tr.op & DECL_FLAG_CALLABLE) != 0;
  if (isCallable) {
    writeFnParams(out, tr.firstChild);
    out.writeString(": " as u8*);
    if (tr.extra != null) writeOutlineTypeNode(out, tr.extra, 0);
    else out.writeString("void" as u8*);
    if (tr.throwsType != null) {
      out.writeString(" throws " as u8*);
      writeOutlineTypeNode(out, tr.throwsType, 0);
    } else if (tr.isRethrows()) {
      out.writeString(" rethrows" as u8*);
    }
  }
  let hasBase = false;
  let bScan = tr.typeNode;
  while (bScan != null) {
    if (bScan.kind != NodeKind.Contract) {
      if (!hasBase) {
        out.writeString(" extends " as u8*);
        hasBase = true;
      } else {
        out.writeString(", " as u8*);
      }
      writeOutlineTypeNode(out, bScan, 0);
    }
    bScan = bScan.next;
  }
  let hasMember = false;
  let mScan = tr.firstChild;
  while (mScan != null) {
    if (mScan.kind == NodeKind.Fn) {
      hasMember = true;
      break;
    }
    mScan = mScan.next;
  }
  if (!hasMember) {
    writeInlineContractsFromList(out, tr.typeNode);
    out.writeString(";\n" as u8*);
    return;
  }
  out.writeString(" {\n" as u8*);
  let cScan = tr.typeNode;
  while (cScan != null) {
    if (cScan.kind == NodeKind.Contract) {
      out.writeView(memIndent);
      out.writeView(contractKindLabel(cScan.op));
      if (cScan.left != null) {
        out.writeByte(32);
        writeOutlineExpr(out, cScan.left, 0);
      }
      out.writeString(";\n" as u8*);
    }
    cScan = cScan.next;
  }
  let mem = tr.firstChild;
  while (mem != null) {
    if (mem.kind == NodeKind.Fn) {
      emitFnOutline(out, src, idx, mem, true, memIndent);
    }
    mem = mem.next;
  }
  out.writeString("}\n" as u8*);
}

function emitNewtypeOutline(out: ByteBuffer, src: String, idx: OutlineLineIndex, nt: AstNode): void {
  let indent: String = "";
  writeFirstDocComment(out, src, idx, nt.line, indent);
  if (nt.extLen > 0) {
    out.writeString("@unit(\"" as u8*);
    out.writeView(nt.extView());
    out.writeString("\")\n" as u8*);
  }
  if (nt.isExport()) out.writeString("export " as u8*);
  if (nt.intVal == 1) out.writeString("type " as u8*);
  else out.writeString("newtype " as u8*);
  out.writeView(nt.nameView());
  out.writeString(" = " as u8*);
  writeOutlineTypeNode(out, nt.typeNode, 0);
  if (nt.right != null) {
    out.writeString(" where " as u8*);
    writeOutlineExpr(out, nt.right, 0);
  }
  out.writeString(";\n" as u8*);
}

function emitGlobalOutline(out: ByteBuffer, src: String, idx: OutlineLineIndex, g: AstNode): void {
  let indent: String = "";
  writeFirstDocComment(out, src, idx, g.line, indent);
  writeInlineUnitAnn(out, g.extra, indent);
  if (g.isExport()) out.writeString("export " as u8*);
  if (g.intVal == 1) out.writeString("const " as u8*);
  else out.writeString("let " as u8*);
  out.writeView(g.nameView());
  out.writeString(": " as u8*);
  writeOutlineTypeNode(out, g.typeNode, 0);
  out.writeString(";\n" as u8*);
}

function emitImplOutline(out: ByteBuffer, src: String, idx: OutlineLineIndex, im: AstNode): void {
  let indent: String = "";
  let memIndent: String = "  ";
  writeFirstDocComment(out, src, idx, im.line, indent);
  if (im.isExport()) out.writeString("export " as u8*);
  out.writeString("extend" as u8*);
  writeTypeParams(out, im.left);
  out.writeByte(32);
  writeOutlineTypeNode(out, im.typeNode, 0);
  if (im.extra != null) {
    out.writeString(" implements " as u8*);
    writeOutlineTypeNode(out, im.extra, 0);
  }
  let hasPub = false;
  let scan = im.firstChild;
  while (scan != null) {
    if (scan.kind == NodeKind.Fn && !scan.isPrivate()) {
      hasPub = true;
      break;
    }
    scan = scan.next;
  }
  if (!hasPub) {
    out.writeString(" {}\n" as u8*);
    return;
  }
  out.writeString(" {\n" as u8*);
  let mem = im.firstChild;
  while (mem != null) {
    if (mem.kind == NodeKind.Fn) {
      emitFnOutline(out, src, idx, mem, true, memIndent);
    }
    mem = mem.next;
  }
  out.writeString("}\n" as u8*);
}

function isOutlineableDecl(kind: i32): bool {
  return (
    kind == NodeKind.Fn ||
    kind == NodeKind.MacroFn ||
    kind == NodeKind.Struct ||
    kind == NodeKind.Class ||
    kind == NodeKind.Enum ||
    kind == NodeKind.Newtype ||
    kind == NodeKind.GlobalLet ||
    kind == NodeKind.Trait ||
    kind == NodeKind.Mmio
  );
}

function nameMatchesFilter(name: String, filterPtrs: usize*, filterLens: i32*, filterCount: i32): bool {
  unsafe {
    let i = 0;
    while (i < filterCount) {
      let fStr = String.new(filterPtrs[i], filterLens[i] as isize);
      if (name.equals(fStr)) return true;
      i += 1;
    }
  }
  return false;
}

function implTargetName(im: AstNode): String {
  let tn = im.typeNode;
  if (tn == null) return String.new(0, 0);
  return tn.nameView();
}

function isTargetExportedInProgram(prog: AstNode, targetName: String): bool {
  if (targetName.len <= 0) return false;
  let scan = prog.firstChild;
  while (scan != null) {
    if (
      (scan.kind == NodeKind.Struct || scan.kind == NodeKind.Class || scan.kind == NodeKind.Enum || scan.kind == NodeKind.Newtype) &&
      scan.isExport() &&
      scan.nameView().equals(targetName)
    ) {
      return true;
    }
    scan = scan.next;
  }
  return false;
}

export function outlineAstToBuffer(
  prog: AstNode,
  src: String,
  fileLabel: String,
  out: ByteBuffer,
  filterPtrs: usize*,
  filterLens: i32*,
  filterCount: i32
): i32 {
  let idx = buildLineIndex(src);
  let useFilter = filterCount > 0;

  let exportCount = 0;
  let scan = prog.firstChild;
  while (scan != null) {
    if (isOutlineableDecl(scan.kind) && scan.isExport()) exportCount += 1;
    scan = scan.next;
  }
  let includeAll = !useFilter && exportCount == 0;

  let emitted = 0;
  let decl = prog.firstChild;
  while (decl != null) {
    let shouldEmit = false;
    if (decl.kind == NodeKind.Impl) {
      let tName = implTargetName(decl);
      if (useFilter) {
        shouldEmit = nameMatchesFilter(tName, filterPtrs, filterLens, filterCount);
      } else if (includeAll || decl.isExport() || isTargetExportedInProgram(prog, tName)) {
        shouldEmit = true;
      }
    } else if (isOutlineableDecl(decl.kind)) {
      if (useFilter) {
        shouldEmit = nameMatchesFilter(decl.nameView(), filterPtrs, filterLens, filterCount);
      } else if (includeAll || decl.isExport()) {
        shouldEmit = true;
      }
    }

    if (shouldEmit) {
      if (emitted == 0 && fileLabel.len > 0) {
        out.writeString("// " as u8*);
        out.writeView(fileLabel);
        out.writeByte(10);
      }
      let dk = decl.kind;
      if (dk == NodeKind.Fn || dk == NodeKind.MacroFn) {
        emitFnOutline(out, src, idx, decl, false, "");
      }
      if (dk == NodeKind.Struct || dk == NodeKind.Class) {
        emitStructOrClassOutline(out, src, idx, decl);
      }
      if (dk == NodeKind.Newtype) {
        emitNewtypeOutline(out, src, idx, decl);
      }
      if (dk == NodeKind.Enum) {
        emitEnumOutline(out, src, idx, decl);
      }
      if (dk == NodeKind.GlobalLet) {
        emitGlobalOutline(out, src, idx, decl);
      }
      if (dk == NodeKind.Trait) {
        emitTraitOutline(out, src, idx, decl);
      }
      if (dk == NodeKind.Impl) {
        emitImplOutline(out, src, idx, decl);
      }
      if (dk == NodeKind.Mmio) {
        writeFirstDocComment(out, src, idx, decl.line, "");
        if (decl.isExport()) {
          out.writeString("export " as u8*);
        }
        out.writeString("mmio " as u8*);
        out.writeView(decl.nameView());
        out.writeString(";\n" as u8*);
      }
      emitted += 1;
    }
    decl = decl.next;
  }
  return emitted;
}

export function outlineFileFilteredToBuffer(
  inPath: String,
  fileLabel: String,
  out: ByteBuffer,
  filterPtrs: usize*,
  filterLens: i32*,
  filterCount: i32
): i32 {
  if (!inPath.isValid() || inPath.len <= 0) return -1;
  let src = readFileToStringView(inPath);
  if (!src.isValid() || src.len < 0) return -2;
  let entryFid = diagRegisterFile(inPath);
  diagRegisterFileSource(entryFid, src.data as usize, src.len as i32);
  let rootId = parseWithAot(src);
  if (rootId < 0) return -3;
  setLowerFileId(entryFid);
  let prog = lowerGlrCstToAst(aotGlrLastArena(), rootId, src.data as usize);
  return outlineAstToBuffer(prog, src, fileLabel, out, filterPtrs, filterLens, filterCount);
}

export function outlineFileToBuffer(inPath: String, out: ByteBuffer): i32 {
  if (!inPath.isValid() || inPath.len <= 0) return 1;
  astPoolInit();
  if (!ensureAotTablesLoaded()) {
    diagError("failed to load grammar tables for outline");
    diagFlushStructured();
    return 2;
  }
  let rc = outlineFileFilteredToBuffer(inPath, inPath, out, 0 as usize*, 0 as i32*, 0);
  if (rc == -2) {
    diagError("failed to read file for outline");
    diagFlushStructured();
    return 2;
  }
  if (rc == -3) {
    diagError("failed to parse file for outline");
    diagFlushStructured();
    return 2;
  }
  if (rc < 0) {
    diagError("invalid input path for outline");
    diagFlushStructured();
    return 1;
  }
  return 0;
}

export function runCliOutline(inPath: String): i32 {
  if (!inPath.isValid() || inPath.len <= 0) {
    printError("usage: msc outline <file.ms>\n" as usize, 27);
    return 1;
  }
  let out = new ByteBuffer(2048);
  let rc = outlineFileToBuffer(inPath, out);
  if (rc != 0) return rc;
  if (out.len > 0) {
    print(out.data as usize, out.len as usize);
  }
  return 0;
}
