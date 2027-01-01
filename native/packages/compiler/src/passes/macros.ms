// SPDX-License-Identifier: AGPL-3.0-or-later
// Macro expansion pass: collects `macro function` declarations, unlinks them from the program,
// and expands `@macro(...)` / `macro(...)` calls by unwrapping `quote { ... }` AST templates
// with parameter substitution and hygienic local variable renaming before elaboration.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual, copyBytes } from "@modelscript/std/mem/bytes";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  BLOCK_FLAG_UNSAFE,
  DECL_FLAG_EXPORT,
  DECL_FLAG_STATIC,
  NodeKind,
  appendChild,
  invalidateAppendChildCache,
  makeBlock,
  makeBool,
  makeCall,
  makeIdent,
  makeInt,
  makeLet,
  makeMember,
  makeParam,
  makeType,
  newNode,
} from "../ir/ast";
import { copyAstNodeScalars } from "../ir/clone";
import {
  TK_AMP,
  TK_ANDAND,
  TK_BANG,
  TK_CARET,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSEQ,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PERCENTEQ,
  TK_PIPE,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_SLASHEQ,
  TK_STAR,
  TK_STAREQ,
  TK_TILDE,
} from "../parse/tokens";
import { diagErrorAtFileId } from "../diag";
import {
  ctConcatBytes,
  ctStrFindByte,
  ctStrSplitAt,
  ctStrSplitCount,
  evalConstExprNode,
  evalTypeMetaQueryCall,
  makeConstStrNode,
  writeDecimalI64Buf,
} from "./comptime-eval";

const MAX_MACRO_DEPTH: i32 = 64;
const MAX_CLONE_DEPTH: i32 = 128;
const MAX_MACRO_STEPS: i32 = 50000;
const EINSUM_TILE_SIZE: i32 = 32;

const MV_NONE: i32 = 0;
const MV_INT: i32 = 1;
const MV_FLOAT: i32 = 2;
const MV_BOOL: i32 = 3;
const MV_STR: i32 = 4;
const MV_AST: i32 = 5;
const MV_STMTS: i32 = 6;

const MFLOW_NONE: i32 = 0;
const MFLOW_RETURN: i32 = 1;
const MFLOW_BREAK: i32 = 2;
const MFLOW_CONTINUE: i32 = 3;
const MFLOW_ERROR: i32 = 4;

class MacVal {
  kind: i32;
  i64Val: i64;
  f64Val: f64;
  boolVal: i32;
  strPtr: usize;
  strLen: i32;
  ast: AstNode?;
  stmtHead: AstNode?;
  stmtTail: AstNode?;

  constructor() {
    this.kind = MV_NONE;
    this.i64Val = 0 as i64;
    this.f64Val = 0.0;
    this.boolVal = 0;
    this.strPtr = 0;
    this.strLen = 0;
    this.ast = null;
    this.stmtHead = null;
    this.stmtTail = null;
  }

  public clear(): void {
    this.kind = MV_NONE;
    this.i64Val = 0 as i64;
    this.f64Val = 0.0;
    this.boolVal = 0;
    this.strPtr = 0;
    this.strLen = 0;
    this.ast = null;
    this.stmtHead = null;
    this.stmtTail = null;
  }

  public copyFrom(src: MacVal): void {
    this.kind = src.kind;
    this.i64Val = src.i64Val;
    this.f64Val = src.f64Val;
    this.boolVal = src.boolVal;
    this.strPtr = src.strPtr;
    this.strLen = src.strLen;
    this.ast = src.ast;
    this.stmtHead = src.stmtHead;
    this.stmtTail = src.stmtTail;
  }

  public setInt(v: i64): void {
    this.clear();
    this.kind = MV_INT;
    this.i64Val = v;
  }

  public setFloat(v: f64): void {
    this.clear();
    this.kind = MV_FLOAT;
    this.f64Val = v;
  }

  public setBool(b: bool): void {
    this.clear();
    this.kind = MV_BOOL;
    this.boolVal = 1 if b else 0;
  }

  public setStr(ptr: usize, len: i32): void {
    this.clear();
    this.kind = MV_STR;
    this.strPtr = ptr;
    this.strLen = len;
  }

  public setAst(n: AstNode?): void {
    this.clear();
    this.kind = MV_AST;
    this.ast = n;
  }

  public setStmts(head: AstNode?, tail: AstNode?): void {
    this.clear();
    this.kind = MV_STMTS;
    this.stmtHead = head;
    this.stmtTail = tail;
  }
}

class MacBinding {
  namePtr: usize;
  nameLen: i32;
  val: MacVal;
  next: MacBinding?;

  constructor(namePtr: usize, nameLen: i32, val: MacVal, next: MacBinding?) {
    this.namePtr = namePtr;
    this.nameLen = nameLen;
    this.val = val;
    this.next = next;
  }
}

function findMacBinding(head: MacBinding?, ptr: usize, len: i32): MacBinding? {
  let cur = head;
  while (cur != null) {
    if (cur.nameLen == len && bytesSliceEqual(cur.namePtr, len, ptr, len)) return cur;
    cur = cur.next;
  }
  return null;
}

function macAssignOpToBinOp(op: i32): i32 {
  switch (op) {
    case TK_PLUSEQ: return TK_PLUS;
    case TK_MINUSEQ: return TK_MINUS;
    case TK_STAREQ: return TK_STAR;
    case TK_SLASHEQ: return TK_SLASH;
    case TK_PERCENTEQ: return TK_PERCENT;
    default: return 0;
  }
}

function macAppendNodeToStmtList(target: MacVal, node: AstNode?): void {
  if (node == null) return;
  if (node.kind == NodeKind.Block) {
    let ch = node.firstChild;
    while (ch != null) {
      let nxt = ch.next;
      ch.next = null;
      if (target.stmtTail == null) {
        target.stmtHead = ch;
        target.stmtTail = ch;
      } else {
        target.stmtTail.next = ch;
        target.stmtTail = ch;
      }
      ch = nxt;
    }
    return;
  }
  let s = node;
  if (!isStmtKind(s.kind)) {
    let es = newNode(NodeKind.ExprStmt, s.line, s.col);
    es.fileId = s.fileId;
    es.left = s;
    s = es;
  }
  s.next = null;
  if (target.stmtTail == null) {
    target.stmtHead = s;
    target.stmtTail = s;
  } else {
    target.stmtTail.next = s;
    target.stmtTail = s;
  }
}

function isProceduralMacroBody(body: AstNode?): bool {
  if (body == null) return false;
  if (isQuoteCall(body)) return false;
  if (body.kind != NodeKind.Block) return false;
  let fc = body.firstChild;
  if (fc == null) return false;
  if (fc.next != null) return true;
  if (fc.kind == NodeKind.Return) {
    let fcl = fc.left;
    if (fcl != null && isQuoteCall(fcl)) return false;
    if (fcl == null) return false;
    // Single `return <non-quote-expr>;` — procedural if it contains calls/binary/control/etc.
    if (fcl.kind == NodeKind.Call || fcl.kind == NodeKind.Binary || fcl.kind == NodeKind.Ternary) return true;
    return false;
  }
  if (fc.kind == NodeKind.ExprStmt) {
    let fcl = fc.left;
    if (fcl != null && isQuoteCall(fcl)) return false;
  }
  if (isQuoteCall(fc)) return false;
  if (fc.kind == NodeKind.Let || fc.kind == NodeKind.If || fc.kind == NodeKind.For || fc.kind == NodeKind.ForIn || fc.kind == NodeKind.While) {
    return true;
  }
  return false;
}

function macMakeFloatNode(v: f64, fileId: i32, ln: i32, cl: i32): AstNode {
  let n = newNode(NodeKind.Float, ln, cl);
  n.fileId = fileId;
  n.setFloatVal(v);
  return n;
}

function macMakeIndexExpr(baseExpr: AstNode, idxExpr: AstNode, fileId: i32, ln: i32, cl: i32): AstNode {
  let ix = newNode(NodeKind.Index, ln, cl);
  ix.fileId = fileId;
  ix.left = baseExpr;
  ix.right = idxExpr;
  return ix;
}

function macMakeMemberExpr(baseExpr: AstNode, namePtr: usize, nameLen: i32, fileId: i32, ln: i32, cl: i32): AstNode {
  let m = makeMember(baseExpr, namePtr, nameLen, ln, cl);
  m.fileId = fileId;
  return m;
}

function macMakeForRange(varName: String, loExpr: AstNode, hiExpr: AstNode, stepExpr: AstNode, bodyBlk: AstNode, fileId: i32, ln: i32, cl: i32): AstNode {
  let f = newNode(NodeKind.For, ln, cl);
  f.fileId = fileId;
  let initLet = makeDeriveLetNamed(varName, loExpr, null, fileId, ln, cl);
  let cond = makeDeriveBin(TK_LT, makeDeriveNamedIdent(varName, fileId, ln, cl), hiExpr, fileId, ln, cl);
  let stepAssign = newNode(NodeKind.Assign, ln, cl);
  stepAssign.fileId = fileId;
  stepAssign.op = TK_EQ;
  stepAssign.left = makeDeriveNamedIdent(varName, fileId, ln, cl);
  stepAssign.right = makeDeriveBin(TK_PLUS, makeDeriveNamedIdent(varName, fileId, ln, cl), stepExpr, fileId, ln, cl);
  f.extra = initLet;
  f.left = cond;
  f.right = stepAssign;
  f.firstChild = bodyBlk;
  return f;
}

function macMakeClampedEndExpr(baseVar: String, tileVar: String, limitVar: String, fileId: i32, ln: i32, cl: i32): AstNode {
  let sum1 = makeDeriveBin(TK_PLUS, makeDeriveNamedIdent(baseVar, fileId, ln, cl), makeDeriveNamedIdent(tileVar, fileId, ln, cl), fileId, ln, cl);
  let sum2 = makeDeriveBin(TK_PLUS, makeDeriveNamedIdent(baseVar, fileId, ln, cl), makeDeriveNamedIdent(tileVar, fileId, ln, cl), fileId, ln, cl);
  let t = newNode(NodeKind.Ternary, ln, cl);
  t.fileId = fileId;
  t.left = makeDeriveBin(TK_LT, sum1, makeDeriveNamedIdent(limitVar, fileId, ln, cl), fileId, ln, cl);
  t.right = sum2;
  t.extra = makeDeriveNamedIdent(limitVar, fileId, ln, cl);
  return t;
}

function macMakeTensorShapeField(varName: String, axisIdx: i32, fileId: i32, ln: i32, cl: i32): AstNode {
  let base = makeDeriveNamedIdent(varName, fileId, ln, cl);
  if (axisIdx == 0) return macMakeMemberExpr(base, "s0" as usize, 2, fileId, ln, cl);
  if (axisIdx == 1) return macMakeMemberExpr(base, "s1" as usize, 2, fileId, ln, cl);
  if (axisIdx == 2) return macMakeMemberExpr(base, "s2" as usize, 2, fileId, ln, cl);
  return macMakeMemberExpr(base, "s3" as usize, 2, fileId, ln, cl);
}

function macMakeTensorStrideField(varName: String, axisIdx: i32, fileId: i32, ln: i32, cl: i32): AstNode {
  let base = makeDeriveNamedIdent(varName, fileId, ln, cl);
  if (axisIdx == 0) return macMakeMemberExpr(base, "st0" as usize, 3, fileId, ln, cl);
  if (axisIdx == 1) return macMakeMemberExpr(base, "st1" as usize, 3, fileId, ln, cl);
  if (axisIdx == 2) return macMakeMemberExpr(base, "st2" as usize, 3, fileId, ln, cl);
  return macMakeMemberExpr(base, "st3" as usize, 3, fileId, ln, cl);
}

function isEinsumLetter(b: i32): bool {
  return (b >= 65 && b <= 90) || (b >= 97 && b <= 122);
}

function isEinsumSpace(b: i32): bool {
  return b == 32 || b == 9 || b == 10 || b == 13;
}

function emitMacroError(node: AstNode, msg: String): void {
  diagErrorAtFileId(node.fileId, node.line, node.col, msg);
}

function emitMacroErrorCStr(node: AstNode, msg: u8*): void {
  diagErrorAtFileId(node.fileId, node.line, node.col, String.fromCString(msg as usize));
}

function macStrIsBuiltinCallName(name: String, target: u8*): bool {
  return name.equals(String.fromCString(target as usize));
}

// Helper for cloning a single AST node with no bindings (preserving origin hygiene).
function buildEinsumStrFromSingleByte(ch: i32): String {
  let buf = alloc(2);
  unsafe {
    (buf as u8*)[0] = ch as u8;
    (buf as u8*)[1] = 0 as u8;
  }
  return String.new(buf, 1);
}

function extractEinsumSpecString(prog: AstNode, specArg: AstNode?, outPtr: usize*, outLen: i32*): bool {
  if (specArg == null) return false;
  if (specArg.kind == NodeKind.Str) {
    unsafe {
      outPtr[0] = specArg.namePtr;
      outLen[0] = specArg.nameLen;
    }
    return true;
  }
  let folded = evalConstExprNode(prog, specArg);
  if (folded != null && folded.kind == NodeKind.Str) {
    unsafe {
      outPtr[0] = folded.namePtr;
      outLen[0] = folded.nameLen;
    }
    return true;
  }
  return false;
}

class MacroEntry {
  name: String;
  fnNode: AstNode;
  next: MacroEntry?;
}

class MacroBinding {
  oldPtr: usize;
  oldLen: i32;
  expr: AstNode?;
  newPtr: usize;
  newLen: i32;
  next: MacroBinding?;
}

function isQuoteCall(node: AstNode?): bool {
  if (node == null) return false;
  let callee = node.left;
  if (node.kind != NodeKind.Call || callee == null) return false;
  return callee.kind == NodeKind.Ident && callee.hasName(String.fromCString("__quote" as usize));
}

function isStmtKind(kind: i32): bool {
  return (
    kind == NodeKind.Block ||
    kind == NodeKind.Let ||
    kind == NodeKind.Return ||
    kind == NodeKind.If ||
    kind == NodeKind.While ||
    kind == NodeKind.ExprStmt ||
    kind == NodeKind.Break ||
    kind == NodeKind.Continue ||
    kind == NodeKind.For ||
    kind == NodeKind.ForIn ||
    kind == NodeKind.With ||
    kind == NodeKind.ComptimeIf ||
    kind == NodeKind.Defer ||
    kind == NodeKind.Throw ||
    kind == NodeKind.DeleteStmt ||
    kind == NodeKind.Label ||
    kind == NodeKind.Jump
  );
}

function copyNodeScalars(dst: AstNode, src: AstNode): void {
  copyAstNodeScalars(dst, src);
}

function findMacroBinding(bindings: MacroBinding?, namePtr: usize, nameLen: i32): MacroBinding? {
  let cur = bindings;
  while (cur != null) {
    if (cur.oldLen == nameLen && bytesSliceEqual(cur.oldPtr, cur.oldLen, namePtr, nameLen)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

// Extracts the template AST from a `MacroFn` body (`quote { ... }`, `return quote { ... };`,
// `return <expr>;`, or direct statement block).
function unwrapMacroTemplate(body: AstNode?): AstNode? {
  if (body == null) return null;
  if (isQuoteCall(body)) {
    return body.firstChild;
  }
  if (body.kind != NodeKind.Block) {
    return body;
  }
  let fc = body.firstChild;
  if (fc != null && fc.next == null) {
    if (fc.kind == NodeKind.Return) {
      let fcl = fc.left;
      if (fcl != null && isQuoteCall(fcl)) return fcl.firstChild;
      if (fcl != null) return fcl;
      return body;
    }
    if (fc.kind == NodeKind.ExprStmt) {
      let fcl = fc.left;
      if (fcl != null && isQuoteCall(fcl)) return fcl.firstChild;
    }
    if (isQuoteCall(fc)) {
      return fc.firstChild;
    }
  }
  return body;
}

class SchemaFieldEntry {
  namePtr: usize;
  nameLen: i32;
  typeNode: AstNode?;
  annHead: AstNode?;
  next: SchemaFieldEntry?;
}

class SchemaFieldList {
  head: SchemaFieldEntry?;
  tail: SchemaFieldEntry?;
}

function findDeriveTypeDecl(prog: AstNode, name: String): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if ((cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) && cur.left == null && cur.hasName(name)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function declHasDirectMethod(decl: AstNode, methodName: String): bool {
  let ch = decl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Fn && ch.hasName(methodName)) return true;
    ch = ch.next;
  }
  return false;
}

function isDeriveOptType(ty: AstNode?): bool {
  return ty != null && ty.kind == NodeKind.TypeNamed && ty.hasName(String.fromCString("opt" as usize)) && ty.firstChild != null;
}

function collectSchemaFieldsRec(prog: AstNode, decl: AstNode, depth: i32, outList: SchemaFieldList): void {
  if (depth > 16) return;
  if (decl.kind == NodeKind.Class && decl.right != null) {
    let baseRef = decl.right;
    if (baseRef != null && (baseRef.kind == NodeKind.Ident || baseRef.kind == NodeKind.TypeNamed)) {
      let baseDecl = findDeriveTypeDecl(prog, baseRef.nameView());
      if (baseDecl != null) {
        collectSchemaFieldsRec(prog, baseDecl, depth + 1, outList);
      }
    }
  }
  let ch = decl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Field && (ch.op & DECL_FLAG_STATIC) == 0) {
      let entry = SchemaFieldEntry {
        namePtr: ch.namePtr,
        nameLen: ch.nameLen,
        typeNode: ch.typeNode,
        annHead: ch.extra,
        next: null,
      };
      if (outList.tail == null) {
        outList.head = entry;
        outList.tail = entry;
      } else {
        outList.tail.next = entry;
        outList.tail = entry;
      }
    }
    ch = ch.next;
  }
}

function schemaHexDigit(v: i32): i32 {
  let d = v & 15;
  if (d < 10) return 48 + d;
  return 87 + d;
}

function writeJsonEscapedString(buf: ByteBuffer, s: String): void {
  buf.writeByte(34);
  let i: isize = 0;
  while (i < s.len) {
    let c = 0;
    unsafe { c = s.data[i] as i32; }
    if (c == 34) {
      buf.writeString("\\\"" as u8*);
    } else if (c == 92) {
      buf.writeString("\\\\" as u8*);
    } else if (c == 10) {
      buf.writeString("\\n" as u8*);
    } else if (c == 13) {
      buf.writeString("\\r" as u8*);
    } else if (c == 9) {
      buf.writeString("\\t" as u8*);
    } else if (c == 8) {
      buf.writeString("\\b" as u8*);
    } else if (c == 12) {
      buf.writeString("\\f" as u8*);
    } else if (c >= 0 && c < 32) {
      buf.writeString("\\u00" as u8*);
      buf.writeByte(schemaHexDigit(c >> 4));
      buf.writeByte(schemaHexDigit(c));
    } else {
      buf.writeByte(c);
    }
    i += 1;
  }
  buf.writeByte(34);
}

function writeJsonSchemaType(buf: ByteBuffer, tyNode: AstNode?, depth: i32): void {
  if (depth > 8 || tyNode == null) {
    buf.writeString("{\"type\":\"object\"}" as u8*);
    return;
  }
  let ty = tyNode;
  if (isDeriveOptType(ty)) {
    writeJsonSchemaType(buf, ty.firstChild, depth + 1);
    return;
  }
  if (ty.kind != NodeKind.TypeNamed) {
    buf.writeString("{\"type\":\"object\"}" as u8*);
    return;
  }
  let nm = ty.nameView();
  if (
    nm.equals(String.fromCString("String" as usize)) ||
    nm.equals(String.fromCString("ByteBuffer" as usize)) ||
    nm.equals(String.fromCString("char" as usize))
  ) {
    buf.writeString("{\"type\":\"string\"}" as u8*);
    return;
  }
  if (nm.equals(String.fromCString("bool" as usize))) {
    buf.writeString("{\"type\":\"boolean\"}" as u8*);
    return;
  }
  if (
    nm.equals(String.fromCString("i8" as usize)) ||
    nm.equals(String.fromCString("i16" as usize)) ||
    nm.equals(String.fromCString("i32" as usize)) ||
    nm.equals(String.fromCString("i64" as usize)) ||
    nm.equals(String.fromCString("u8" as usize)) ||
    nm.equals(String.fromCString("u16" as usize)) ||
    nm.equals(String.fromCString("u32" as usize)) ||
    nm.equals(String.fromCString("u64" as usize)) ||
    nm.equals(String.fromCString("isize" as usize)) ||
    nm.equals(String.fromCString("usize" as usize))
  ) {
    buf.writeString("{\"type\":\"integer\"}" as u8*);
    return;
  }
  if (nm.equals(String.fromCString("f32" as usize)) || nm.equals(String.fromCString("f64" as usize))) {
    buf.writeString("{\"type\":\"number\"}" as u8*);
    return;
  }
  if (
    nm.equals(String.fromCString("Vector" as usize)) ||
    nm.equals(String.fromCString("Array" as usize)) ||
    nm.equals(String.fromCString("slice" as usize)) ||
    nm.equals(String.fromCString("array" as usize))
  ) {
    if (ty.firstChild != null) {
      buf.writeString("{\"type\":\"array\",\"items\":" as u8*);
      writeJsonSchemaType(buf, ty.firstChild, depth + 1);
      buf.writeByte(125);
    } else {
      buf.writeString("{\"type\":\"array\"}" as u8*);
    }
    return;
  }
  if (nm.equals(String.fromCString("ptr" as usize))) {
    let elem = ty.firstChild;
    if (elem != null && elem.kind == NodeKind.TypeNamed && elem.hasName(String.fromCString("u8" as usize))) {
      buf.writeString("{\"type\":\"string\"}" as u8*);
      return;
    }
  }
  buf.writeString("{\"type\":\"object\"}" as u8*);
}

function buildJsonSchemaText(prog: AstNode, decl: AstNode): String {
  let fieldList = SchemaFieldList { head: null, tail: null };
  collectSchemaFieldsRec(prog, decl, 0, fieldList);

  let buf = new ByteBuffer(128);
  buf.writeString("{\"type\":\"object\",\"properties\":{" as u8*);
  let fc = fieldList.head;
  let firstProp = true;
  while (fc != null) {
    if (!firstProp) buf.writeByte(44);
    let fName = String.new(fc.namePtr, fc.nameLen as isize);
    writeJsonEscapedString(buf, fName);
    buf.writeByte(58);
    writeJsonSchemaType(buf, fc.typeNode, 0);
    firstProp = false;
    fc = fc.next;
  }
  buf.writeString("},\"required\":[" as u8*);
  fc = fieldList.head;
  let firstReq = true;
  while (fc != null) {
    if (!isDeriveOptType(fc.typeNode)) {
      if (!firstReq) buf.writeByte(44);
      let fName = String.new(fc.namePtr, fc.nameLen as isize);
      writeJsonEscapedString(buf, fName);
      firstReq = false;
    }
    fc = fc.next;
  }
  buf.writeString("]}" as u8*);
  return buf.toView();
}

function makeDeriveStringLitExpr(text: String, fileId: i32, ln: i32, cl: i32): AstNode {
  let len = text.len as i32;
  let copyBuf = alloc((len + 1) as usize);
  if (len > 0) copyBytes(copyBuf, text.data as usize, len as usize);
  unsafe { (copyBuf as u8*)[len] = 0 as u8; }

  let sNode = newNode(NodeKind.Str, ln, cl);
  sNode.fileId = fileId;
  sNode.namePtr = copyBuf;
  sNode.nameLen = len;

  let ptrTy = makeType("ptr" as usize, 3, ln, cl);
  ptrTy.fileId = fileId;
  let u8Ty = makeType("u8" as usize, 2, ln, cl);
  u8Ty.fileId = fileId;
  appendChild(ptrTy, u8Ty);

  let castN = newNode(NodeKind.Cast, ln, cl);
  castN.fileId = fileId;
  castN.left = sNode;
  castN.typeNode = ptrTy;

  let pData = newNode(NodeKind.Prop, ln, cl);
  pData.fileId = fileId;
  pData.namePtr = "data" as usize;
  pData.nameLen = 4;
  pData.right = castN;

  let lenNode = makeInt(len, ln, cl);
  lenNode.fileId = fileId;
  let pLen = newNode(NodeKind.Prop, ln, cl);
  pLen.fileId = fileId;
  pLen.namePtr = "len" as usize;
  pLen.nameLen = 3;
  pLen.right = lenNode;

  let strIdent = makeIdent("String" as usize, 6, ln, cl);
  strIdent.fileId = fileId;
  let rec = newNode(NodeKind.RecordLit, ln, cl);
  rec.fileId = fileId;
  rec.left = strIdent;
  appendChild(rec, pData);
  appendChild(rec, pLen);
  return rec;
}

function makeDeriveNamedIdent(name: String, fileId: i32, ln: i32, cl: i32): AstNode {
  let id = makeIdent(name.data as usize, name.len as i32, ln, cl);
  id.fileId = fileId;
  return id;
}

function makeDeriveInt64(val: i64, fileId: i32, ln: i32, cl: i32): AstNode {
  let n = newNode(NodeKind.Int, ln, cl);
  n.fileId = fileId;
  n.intVal = val as i32;
  n.intVal64 = val;
  return n;
}

function makeDeriveCast(expr: AstNode, tyName: u8*, tyLen: i32, fileId: i32, ln: i32, cl: i32): AstNode {
  let c = newNode(NodeKind.Cast, ln, cl);
  c.fileId = fileId;
  c.left = expr;
  let ty = makeType(tyName as usize, tyLen, ln, cl);
  ty.fileId = fileId;
  c.typeNode = ty;
  return c;
}

function makeDeriveCastNode(expr: AstNode, ty: AstNode, fileId: i32, ln: i32, cl: i32): AstNode {
  let c = newNode(NodeKind.Cast, ln, cl);
  c.fileId = fileId;
  c.left = expr;
  let cp = makeType(ty.namePtr, ty.nameLen, ln, cl);
  cp.fileId = fileId;
  c.typeNode = cp;
  return c;
}

function makeDeriveBin(op: i32, lhs: AstNode, rhs: AstNode, fileId: i32, ln: i32, cl: i32): AstNode {
  let b = newNode(NodeKind.Binary, ln, cl);
  b.fileId = fileId;
  b.op = op;
  b.left = lhs;
  b.right = rhs;
  return b;
}

function makeDeriveUnary(op: i32, expr: AstNode, fileId: i32, ln: i32, cl: i32): AstNode {
  let u = newNode(NodeKind.Unary, ln, cl);
  u.fileId = fileId;
  u.op = op;
  u.left = expr;
  return u;
}

function makeDeriveAssignStmt(lhs: AstNode, rhs: AstNode, fileId: i32, ln: i32, cl: i32): AstNode {
  let a = newNode(NodeKind.Assign, ln, cl);
  a.fileId = fileId;
  a.op = TK_EQ;
  a.left = lhs;
  a.right = rhs;
  let es = newNode(NodeKind.ExprStmt, ln, cl);
  es.fileId = fileId;
  es.left = a;
  return es;
}

function makeDeriveExprStmt(expr: AstNode, fileId: i32, ln: i32, cl: i32): AstNode {
  let es = newNode(NodeKind.ExprStmt, ln, cl);
  es.fileId = fileId;
  es.left = expr;
  return es;
}

function makeDeriveIf(cond: AstNode, thenBlk: AstNode, elseNode: AstNode?, fileId: i32, ln: i32, cl: i32): AstNode {
  let st = newNode(NodeKind.If, ln, cl);
  st.fileId = fileId;
  st.left = cond;
  st.right = thenBlk;
  st.extra = elseNode;
  return st;
}

function makeDeriveIndexedName(prefix: u8*, idx: i32): String {
  let buf = new ByteBuffer(24);
  buf.writeString(prefix);
  buf.writeDecimalI32(idx);
  return buf.toView();
}

function writeDeriveI64(buf: ByteBuffer, val: i64): void {
  if (val == 0i64) {
    buf.writeByte(48);
    return;
  }
  let v = val;
  if (v < 0i64) {
    buf.writeByte(45);
    if (v == (-9223372036854775807i64 - 1i64)) {
      buf.writeString("9223372036854775808" as u8*);
      return;
    }
    v = -v;
  }
  let digits = alloc(24);
  let n = 0;
  while (v > 0i64) {
    unsafe { (digits as u8*)[n] = (48i64 + (v % 10i64)) as u8; }
    v = v / 10i64;
    n += 1;
  }
  while (n > 0) {
    n -= 1;
    let b = 0;
    unsafe { b = (digits as u8*)[n] as i32; }
    buf.writeByte(b);
  }
}

function makeDeriveLetNamed(name: String, init: AstNode, ty: AstNode?, fileId: i32, ln: i32, cl: i32): AstNode {
  let l = makeLet(name.data as usize, name.len as i32, init, ln, cl);
  l.fileId = fileId;
  l.typeNode = ty;
  return l;
}

function makeDeriveMethodCall1(recv: AstNode, method: u8*, methodLen: i32, arg0: AstNode, fileId: i32, ln: i32, cl: i32): AstNode {
  let mem = makeMember(recv, method as usize, methodLen, ln, cl);
  mem.fileId = fileId;
  let c = makeCall(mem, ln, cl);
  c.fileId = fileId;
  appendChild(c, arg0);
  return c;
}

function findFieldAnnotation(annHead: AstNode?, annName: String): AstNode? {
  let cur = annHead;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(annName)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function extractFieldColumnName(fc: SchemaFieldEntry): String {
  let ann = findFieldAnnotation(fc.annHead, String.fromCString("column" as usize));
  if (ann != null) {
    if (ann.extLen > 0) {
      return String.new(ann.extPtr, ann.extLen as isize);
    }
    let arg = ann.firstChild;
    if (arg != null && arg.kind == NodeKind.Str && arg.nameLen > 0) {
      return String.new(arg.namePtr, arg.nameLen as isize);
    }
  }
  return String.new(fc.namePtr, fc.nameLen as isize);
}

function extractAnnInt64(arg: AstNode?, outOk: i32*): i64 {
  unsafe { outOk[0] = 0; }
  if (arg == null) return 0i64;
  if (arg.kind == NodeKind.Int) {
    unsafe { outOk[0] = 1; }
    return arg.intVal64;
  }
  if (arg.kind == NodeKind.Unary && arg.op == TK_MINUS) {
    let inner = arg.left;
    if (inner != null && inner.kind == NodeKind.Int) {
      unsafe { outOk[0] = 1; }
      return -inner.intVal64;
    }
  }
  return 0i64;
}

function isDeriveIntTypeName(nm: String): bool {
  return (
    nm.equals(String.fromCString("i8" as usize)) ||
    nm.equals(String.fromCString("i16" as usize)) ||
    nm.equals(String.fromCString("i32" as usize)) ||
    nm.equals(String.fromCString("i64" as usize)) ||
    nm.equals(String.fromCString("u8" as usize)) ||
    nm.equals(String.fromCString("u16" as usize)) ||
    nm.equals(String.fromCString("u32" as usize)) ||
    nm.equals(String.fromCString("u64" as usize)) ||
    nm.equals(String.fromCString("isize" as usize)) ||
    nm.equals(String.fromCString("usize" as usize))
  );
}

function isDeriveFloatTypeName(nm: String): bool {
  return nm.equals(String.fromCString("f32" as usize)) || nm.equals(String.fromCString("f64" as usize));
}

function makeDerivePushError(msg: String, fileId: i32, ln: i32, cl: i32): AstNode {
  let call = makeDeriveMethodCall1(
    makeIdent("_errs" as usize, 5, ln, cl),
    "push" as u8*,
    4,
    makeDeriveStringLitExpr(msg, fileId, ln, cl),
    fileId,
    ln,
    cl
  );
  return makeDeriveExprStmt(call, fileId, ln, cl);
}

function buildDeriveErrMsg(fieldName: String, suffix: u8*, valA: i64, hasA: bool, valB: i64, hasB: bool, sep: u8*): String {
  let buf = new ByteBuffer(64);
  buf.writeView(fieldName);
  buf.writeString(suffix);
  if (hasA) writeDeriveI64(buf, valA);
  if (hasB) {
    buf.writeString(sep);
    writeDeriveI64(buf, valB);
  }
  return buf.toView();
}

function makeThisFieldAccess(fc: SchemaFieldEntry, fileId: i32, ln: i32, cl: i32): AstNode {
  let thisId = makeIdent("this" as usize, 4, ln, cl);
  thisId.fileId = fileId;
  let mem = makeMember(thisId, fc.namePtr, fc.nameLen, ln, cl);
  mem.fileId = fileId;
  return mem;
}

function emitValidateEmailCheck(blk: AstNode, fc: SchemaFieldEntry, fName: String, idx: i32, fileId: i32, ln: i32, cl: i32): void {
  let sName = makeDeriveIndexedName("_es" as u8*, idx);
  let atName = makeDeriveIndexedName("_eat" as u8*, idx);
  let dotName = makeDeriveIndexedName("_edot" as u8*, idx);
  let okName = makeDeriveIndexedName("_eok" as u8*, idx);
  let iName = makeDeriveIndexedName("_ei" as u8*, idx);
  let bName = makeDeriveIndexedName("_eb" as u8*, idx);

  appendChild(blk, makeDeriveLetNamed(sName, makeThisFieldAccess(fc, fileId, ln, cl), null, fileId, ln, cl));
  appendChild(blk, makeDeriveLetNamed(atName, makeInt(-1, ln, cl), null, fileId, ln, cl));
  appendChild(blk, makeDeriveLetNamed(dotName, makeBool(0, ln, cl), null, fileId, ln, cl));
  appendChild(blk, makeDeriveLetNamed(okName, makeBool(1, ln, cl), null, fileId, ln, cl));
  let isizeTy = makeType("isize" as usize, 5, ln, cl);
  isizeTy.fileId = fileId;
  appendChild(blk, makeDeriveLetNamed(iName, makeDeriveCast(makeInt(0, ln, cl), "isize" as u8*, 5, fileId, ln, cl), isizeTy, fileId, ln, cl));

  let sLen = makeMember(makeDeriveNamedIdent(sName, fileId, ln, cl), "len" as usize, 3, ln, cl);
  sLen.fileId = fileId;
  let loopCond = makeDeriveBin(TK_LT, makeDeriveNamedIdent(iName, fileId, ln, cl), sLen, fileId, ln, cl);
  let loopBody = makeBlock(ln, cl);
  loopBody.fileId = fileId;

  appendChild(loopBody, makeDeriveLetNamed(bName, makeInt(0, ln, cl), null, fileId, ln, cl));
  let unsafeBlk = makeBlock(ln, cl);
  unsafeBlk.fileId = fileId;
  unsafeBlk.op = BLOCK_FLAG_UNSAFE;
  let sData = makeMember(makeDeriveNamedIdent(sName, fileId, ln, cl), "data" as usize, 4, ln, cl);
  sData.fileId = fileId;
  let dataIdx = newNode(NodeKind.Index, ln, cl);
  dataIdx.fileId = fileId;
  dataIdx.left = sData;
  dataIdx.right = makeDeriveNamedIdent(iName, fileId, ln, cl);
  appendChild(
    unsafeBlk,
    makeDeriveAssignStmt(
      makeDeriveNamedIdent(bName, fileId, ln, cl),
      makeDeriveCast(dataIdx, "i32" as u8*, 3, fileId, ln, cl),
      fileId,
      ln,
      cl
    )
  );
  appendChild(loopBody, unsafeBlk);

  // if (_eb <= 32 || _eb == 127) { _eok = false; break; }
  let wsCond = makeDeriveBin(
    TK_OROR,
    makeDeriveBin(TK_LTE, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(32, ln, cl), fileId, ln, cl),
    makeDeriveBin(TK_EQEQ, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(127, ln, cl), fileId, ln, cl),
    fileId,
    ln,
    cl
  );
  let wsThen = makeBlock(ln, cl);
  wsThen.fileId = fileId;
  appendChild(wsThen, makeDeriveAssignStmt(makeDeriveNamedIdent(okName, fileId, ln, cl), makeBool(0, ln, cl), fileId, ln, cl));
  let brk1 = newNode(NodeKind.Break, ln, cl);
  brk1.fileId = fileId;
  appendChild(wsThen, brk1);
  appendChild(loopBody, makeDeriveIf(wsCond, wsThen, null, fileId, ln, cl));

  // if (_eb == 64) { if (_eat >= 0) { _eok = false; break; } _eat = _ei as i32; }
  let atCond = makeDeriveBin(TK_EQEQ, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(64, ln, cl), fileId, ln, cl);
  let atThen = makeBlock(ln, cl);
  atThen.fileId = fileId;
  let dupAtThen = makeBlock(ln, cl);
  dupAtThen.fileId = fileId;
  appendChild(dupAtThen, makeDeriveAssignStmt(makeDeriveNamedIdent(okName, fileId, ln, cl), makeBool(0, ln, cl), fileId, ln, cl));
  let brk2 = newNode(NodeKind.Break, ln, cl);
  brk2.fileId = fileId;
  appendChild(dupAtThen, brk2);
  appendChild(
    atThen,
    makeDeriveIf(
      makeDeriveBin(TK_GTE, makeDeriveNamedIdent(atName, fileId, ln, cl), makeInt(0, ln, cl), fileId, ln, cl),
      dupAtThen,
      null,
      fileId,
      ln,
      cl
    )
  );
  appendChild(
    atThen,
    makeDeriveAssignStmt(
      makeDeriveNamedIdent(atName, fileId, ln, cl),
      makeDeriveCast(makeDeriveNamedIdent(iName, fileId, ln, cl), "i32" as u8*, 3, fileId, ln, cl),
      fileId,
      ln,
      cl
    )
  );

  // else if (_eb == 46) { if (_eat >= 0 && (_ei as i32) > _eat + 1 && _ei < _es.len - 1) { _edot = true; } }
  let dotElse = makeBlock(ln, cl);
  dotElse.fileId = fileId;
  let sLen2 = makeMember(makeDeriveNamedIdent(sName, fileId, ln, cl), "len" as usize, 3, ln, cl);
  sLen2.fileId = fileId;
  let dotGuard = makeDeriveBin(
    TK_ANDAND,
    makeDeriveBin(
      TK_ANDAND,
      makeDeriveBin(TK_GTE, makeDeriveNamedIdent(atName, fileId, ln, cl), makeInt(0, ln, cl), fileId, ln, cl),
      makeDeriveBin(
        TK_GT,
        makeDeriveCast(makeDeriveNamedIdent(iName, fileId, ln, cl), "i32" as u8*, 3, fileId, ln, cl),
        makeDeriveBin(TK_PLUS, makeDeriveNamedIdent(atName, fileId, ln, cl), makeInt(1, ln, cl), fileId, ln, cl),
        fileId,
        ln,
        cl
      ),
      fileId,
      ln,
      cl
    ),
    makeDeriveBin(
      TK_LT,
      makeDeriveNamedIdent(iName, fileId, ln, cl),
      makeDeriveBin(TK_MINUS, sLen2, makeInt(1, ln, cl), fileId, ln, cl),
      fileId,
      ln,
      cl
    ),
    fileId,
    ln,
    cl
  );
  let dotThen = makeBlock(ln, cl);
  dotThen.fileId = fileId;
  appendChild(dotThen, makeDeriveAssignStmt(makeDeriveNamedIdent(dotName, fileId, ln, cl), makeBool(1, ln, cl), fileId, ln, cl));
  appendChild(dotElse, makeDeriveIf(dotGuard, dotThen, null, fileId, ln, cl));

  let ifDot = makeDeriveIf(
    makeDeriveBin(TK_EQEQ, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(46, ln, cl), fileId, ln, cl),
    dotElse,
    null,
    fileId,
    ln,
    cl
  );
  appendChild(loopBody, makeDeriveIf(atCond, atThen, ifDot, fileId, ln, cl));

  // _ei = _ei + (1 as isize);
  appendChild(
    loopBody,
    makeDeriveAssignStmt(
      makeDeriveNamedIdent(iName, fileId, ln, cl),
      makeDeriveBin(
        TK_PLUS,
        makeDeriveNamedIdent(iName, fileId, ln, cl),
        makeDeriveCast(makeInt(1, ln, cl), "isize" as u8*, 5, fileId, ln, cl),
        fileId,
        ln,
        cl
      ),
      fileId,
      ln,
      cl
    )
  );

  let wl = newNode(NodeKind.While, ln, cl);
  wl.fileId = fileId;
  wl.left = loopCond;
  wl.right = loopBody;
  appendChild(blk, wl);

  // if (!_eok || _eat <= 0 || !_edot) { _errs.push("<field>: invalid email"); }
  let failCond = makeDeriveBin(
    TK_OROR,
    makeDeriveBin(
      TK_OROR,
      makeDeriveUnary(TK_BANG, makeDeriveNamedIdent(okName, fileId, ln, cl), fileId, ln, cl),
      makeDeriveBin(TK_LTE, makeDeriveNamedIdent(atName, fileId, ln, cl), makeInt(0, ln, cl), fileId, ln, cl),
      fileId,
      ln,
      cl
    ),
    makeDeriveUnary(TK_BANG, makeDeriveNamedIdent(dotName, fileId, ln, cl), fileId, ln, cl),
    fileId,
    ln,
    cl
  );
  let failThen = makeBlock(ln, cl);
  failThen.fileId = fileId;
  appendChild(
    failThen,
    makeDerivePushError(
      buildDeriveErrMsg(fName, ": invalid email" as u8*, 0i64, false, 0i64, false, "" as u8*),
      fileId,
      ln,
      cl
    )
  );
  appendChild(blk, makeDeriveIf(failCond, failThen, null, fileId, ln, cl));
}

function emitValidateIbanCheck(blk: AstNode, fc: SchemaFieldEntry, fName: String, idx: i32, fileId: i32, ln: i32, cl: i32): void {
  let sName = makeDeriveIndexedName("_is" as u8*, idx);
  let lenName = makeDeriveIndexedName("_ilen" as u8*, idx);
  let okName = makeDeriveIndexedName("_iok" as u8*, idx);
  let remName = makeDeriveIndexedName("_irem" as u8*, idx);
  let iName = makeDeriveIndexedName("_ii" as u8*, idx);
  let posName = makeDeriveIndexedName("_ipos" as u8*, idx);
  let bName = makeDeriveIndexedName("_ib" as u8*, idx);

  appendChild(blk, makeDeriveLetNamed(sName, makeThisFieldAccess(fc, fileId, ln, cl), null, fileId, ln, cl));
  let sLen = makeMember(makeDeriveNamedIdent(sName, fileId, ln, cl), "len" as usize, 3, ln, cl);
  sLen.fileId = fileId;
  appendChild(blk, makeDeriveLetNamed(lenName, makeDeriveCast(sLen, "i32" as u8*, 3, fileId, ln, cl), null, fileId, ln, cl));
  let lenOk = makeDeriveBin(
    TK_ANDAND,
    makeDeriveBin(TK_GTE, makeDeriveNamedIdent(lenName, fileId, ln, cl), makeInt(15, ln, cl), fileId, ln, cl),
    makeDeriveBin(TK_LTE, makeDeriveNamedIdent(lenName, fileId, ln, cl), makeInt(34, ln, cl), fileId, ln, cl),
    fileId,
    ln,
    cl
  );
  appendChild(blk, makeDeriveLetNamed(okName, lenOk, null, fileId, ln, cl));

  let outerThen = makeBlock(ln, cl);
  outerThen.fileId = fileId;
  appendChild(outerThen, makeDeriveLetNamed(remName, makeInt(0, ln, cl), null, fileId, ln, cl));
  appendChild(outerThen, makeDeriveLetNamed(iName, makeInt(0, ln, cl), null, fileId, ln, cl));

  let loopBody = makeBlock(ln, cl);
  loopBody.fileId = fileId;
  let posExpr = makeDeriveBin(
    TK_PERCENT,
    makeDeriveBin(TK_PLUS, makeDeriveNamedIdent(iName, fileId, ln, cl), makeInt(4, ln, cl), fileId, ln, cl),
    makeDeriveNamedIdent(lenName, fileId, ln, cl),
    fileId,
    ln,
    cl
  );
  appendChild(loopBody, makeDeriveLetNamed(posName, posExpr, null, fileId, ln, cl));
  appendChild(loopBody, makeDeriveLetNamed(bName, makeInt(0, ln, cl), null, fileId, ln, cl));

  let unsafeBlk = makeBlock(ln, cl);
  unsafeBlk.fileId = fileId;
  unsafeBlk.op = BLOCK_FLAG_UNSAFE;
  let sData = makeMember(makeDeriveNamedIdent(sName, fileId, ln, cl), "data" as usize, 4, ln, cl);
  sData.fileId = fileId;
  let dataIdx = newNode(NodeKind.Index, ln, cl);
  dataIdx.fileId = fileId;
  dataIdx.left = sData;
  dataIdx.right = makeDeriveNamedIdent(posName, fileId, ln, cl);
  appendChild(
    unsafeBlk,
    makeDeriveAssignStmt(
      makeDeriveNamedIdent(bName, fileId, ln, cl),
      makeDeriveCast(dataIdx, "i32" as u8*, 3, fileId, ln, cl),
      fileId,
      ln,
      cl
    )
  );
  appendChild(loopBody, unsafeBlk);

  // if (_ib >= 97 && _ib <= 122) { _ib = _ib - 32; }
  let lowerCond = makeDeriveBin(
    TK_ANDAND,
    makeDeriveBin(TK_GTE, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(97, ln, cl), fileId, ln, cl),
    makeDeriveBin(TK_LTE, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(122, ln, cl), fileId, ln, cl),
    fileId,
    ln,
    cl
  );
  let lowerThen = makeBlock(ln, cl);
  lowerThen.fileId = fileId;
  appendChild(
    lowerThen,
    makeDeriveAssignStmt(
      makeDeriveNamedIdent(bName, fileId, ln, cl),
      makeDeriveBin(TK_MINUS, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(32, ln, cl), fileId, ln, cl),
      fileId,
      ln,
      cl
    )
  );
  appendChild(loopBody, makeDeriveIf(lowerCond, lowerThen, null, fileId, ln, cl));

  // if (_ib >= 48 && _ib <= 57) { _irem = (_irem * 10 + (_ib - 48)) % 97; }
  let digCond = makeDeriveBin(
    TK_ANDAND,
    makeDeriveBin(TK_GTE, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(48, ln, cl), fileId, ln, cl),
    makeDeriveBin(TK_LTE, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(57, ln, cl), fileId, ln, cl),
    fileId,
    ln,
    cl
  );
  let digThen = makeBlock(ln, cl);
  digThen.fileId = fileId;
  let digCalc = makeDeriveBin(
    TK_PERCENT,
    makeDeriveBin(
      TK_PLUS,
      makeDeriveBin(TK_STAR, makeDeriveNamedIdent(remName, fileId, ln, cl), makeInt(10, ln, cl), fileId, ln, cl),
      makeDeriveBin(TK_MINUS, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(48, ln, cl), fileId, ln, cl),
      fileId,
      ln,
      cl
    ),
    makeInt(97, ln, cl),
    fileId,
    ln,
    cl
  );
  appendChild(digThen, makeDeriveAssignStmt(makeDeriveNamedIdent(remName, fileId, ln, cl), digCalc, fileId, ln, cl));

  // else if (_ib >= 65 && _ib <= 90) { _irem = (_irem * 100 + (_ib - 55)) % 97; }
  let alphaCond = makeDeriveBin(
    TK_ANDAND,
    makeDeriveBin(TK_GTE, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(65, ln, cl), fileId, ln, cl),
    makeDeriveBin(TK_LTE, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(90, ln, cl), fileId, ln, cl),
    fileId,
    ln,
    cl
  );
  let alphaThen = makeBlock(ln, cl);
  alphaThen.fileId = fileId;
  let alphaCalc = makeDeriveBin(
    TK_PERCENT,
    makeDeriveBin(
      TK_PLUS,
      makeDeriveBin(TK_STAR, makeDeriveNamedIdent(remName, fileId, ln, cl), makeInt(100, ln, cl), fileId, ln, cl),
      makeDeriveBin(TK_MINUS, makeDeriveNamedIdent(bName, fileId, ln, cl), makeInt(55, ln, cl), fileId, ln, cl),
      fileId,
      ln,
      cl
    ),
    makeInt(97, ln, cl),
    fileId,
    ln,
    cl
  );
  appendChild(alphaThen, makeDeriveAssignStmt(makeDeriveNamedIdent(remName, fileId, ln, cl), alphaCalc, fileId, ln, cl));

  // else { _iok = false; break; }
  let badCharBlk = makeBlock(ln, cl);
  badCharBlk.fileId = fileId;
  appendChild(badCharBlk, makeDeriveAssignStmt(makeDeriveNamedIdent(okName, fileId, ln, cl), makeBool(0, ln, cl), fileId, ln, cl));
  let brk = newNode(NodeKind.Break, ln, cl);
  brk.fileId = fileId;
  appendChild(badCharBlk, brk);
  appendChild(loopBody, makeDeriveIf(digCond, digThen, makeDeriveIf(alphaCond, alphaThen, badCharBlk, fileId, ln, cl), fileId, ln, cl));

  appendChild(
    loopBody,
    makeDeriveAssignStmt(
      makeDeriveNamedIdent(iName, fileId, ln, cl),
      makeDeriveBin(TK_PLUS, makeDeriveNamedIdent(iName, fileId, ln, cl), makeInt(1, ln, cl), fileId, ln, cl),
      fileId,
      ln,
      cl
    )
  );

  let wl = newNode(NodeKind.While, ln, cl);
  wl.fileId = fileId;
  wl.left = makeDeriveBin(TK_LT, makeDeriveNamedIdent(iName, fileId, ln, cl), makeDeriveNamedIdent(lenName, fileId, ln, cl), fileId, ln, cl);
  wl.right = loopBody;
  appendChild(outerThen, wl);

  // if (_irem != 1) { _iok = false; }
  let remFailThen = makeBlock(ln, cl);
  remFailThen.fileId = fileId;
  appendChild(remFailThen, makeDeriveAssignStmt(makeDeriveNamedIdent(okName, fileId, ln, cl), makeBool(0, ln, cl), fileId, ln, cl));
  appendChild(
    outerThen,
    makeDeriveIf(
      makeDeriveBin(TK_NEQ, makeDeriveNamedIdent(remName, fileId, ln, cl), makeInt(1, ln, cl), fileId, ln, cl),
      remFailThen,
      null,
      fileId,
      ln,
      cl
    )
  );

  appendChild(blk, makeDeriveIf(makeDeriveNamedIdent(okName, fileId, ln, cl), outerThen, null, fileId, ln, cl));

  let failThen = makeBlock(ln, cl);
  failThen.fileId = fileId;
  appendChild(
    failThen,
    makeDerivePushError(
      buildDeriveErrMsg(fName, ": invalid iban" as u8*, 0i64, false, 0i64, false, "" as u8*),
      fileId,
      ln,
      cl
    )
  );
  appendChild(blk, makeDeriveIf(makeDeriveUnary(TK_BANG, makeDeriveNamedIdent(okName, fileId, ln, cl), fileId, ln, cl), failThen, null, fileId, ln, cl));
}

class MacroPass {
  private prog: AstNode;
  private macroCounter: i32;
  private macros: MacroEntry?;
  private procSteps: i32;
  private procFlow: i32;
  private procRet: MacVal;
  private procEnv: MacBinding?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.macroCounter = 0;
    this.macros = null;
    this.procSteps = 0;
    this.procFlow = MFLOW_NONE;
    this.procRet = new MacVal();
    this.procEnv = null;
  }

  private freshLocalName(origPtr: usize, origLen: i32): String {
    let id = this.macroCounter;
    this.macroCounter += 1;
    let b = new ByteBuffer(origLen + 24);
    b.writeString("__mac_" as u8*);
    b.writeDecimalI32(id);
    b.writeByte('_');
    unsafe { if (origLen > 0) b.writeBytes(origPtr as u8*, origLen); }
    return b.toView();
  }

  private pushRename(head: MacroBinding?, oldPtr: usize, oldLen: i32, newPtr: usize, newLen: i32): MacroBinding {
    return MacroBinding {
      oldPtr: oldPtr,
      oldLen: oldLen,
      expr: null,
      newPtr: newPtr,
      newLen: newLen,
      next: head,
    };
  }

  private pushSubst(head: MacroBinding?, oldPtr: usize, oldLen: i32, expr: AstNode?): MacroBinding {
    return MacroBinding {
      oldPtr: oldPtr,
      oldLen: oldLen,
      expr: expr,
      newPtr: 0,
      newLen: 0,
      next: head,
    };
  }

  private findMacro(name: String): AstNode? {
    let cur = this.macros;
    while (cur != null) {
      if (cur.name.equals(name)) return cur.fnNode;
      cur = cur.next;
    }
    return null;
  }

  private findMacroForCall(call: AstNode?): AstNode? {
    if (call == null) return null;
    let callee = call.left;
    if (call.kind != NodeKind.Call || call.op == 1 || callee == null) return null;
    if (callee.kind != NodeKind.Ident || callee.nameLen <= 0) return null;
    return this.findMacro(callee.nameView());
  }

  private collectAndUnlinkMacros(): void {
    let prog = this.prog;
    let prev: AstNode? = null;
    let cur = prog.firstChild;
    while (cur != null) {
      let d = cur;
      let nxt = d.next;
      if (d.kind == NodeKind.MacroFn) {
        d.next = null;
        if (prev == null) prog.firstChild = nxt;
        else prev.next = nxt;
        this.macros = MacroEntry {
          name: d.nameView(),
          fnNode: d,
          next: this.macros,
        };
      } else {
        prev = cur;
      }
      cur = nxt;
    }
    invalidateAppendChildCache();
  }

  private renameLetBindings(letNode: AstNode, bindings: MacroBinding?): MacroBinding? {
    let out = bindings;
    if (letNode.op == 0) {
      if (letNode.nameLen > 0) {
        let fresh = this.freshLocalName(letNode.namePtr, letNode.nameLen);
        out = this.pushRename(out, letNode.namePtr, letNode.nameLen, fresh.data as usize, fresh.len as i32);
        letNode.namePtr = fresh.data as usize;
        letNode.nameLen = fresh.len as i32;
      }
      return out;
    }
    let pat = letNode.firstChild;
    while (pat != null) {
      let pn = pat;
      if (pn.kind == NodeKind.Ident && pn.nameLen > 0) {
        let fresh = this.freshLocalName(pn.namePtr, pn.nameLen);
        out = this.pushRename(out, pn.namePtr, pn.nameLen, fresh.data as usize, fresh.len as i32);
        pn.namePtr = fresh.data as usize;
        pn.nameLen = fresh.len as i32;
      }
      pat = pn.next;
    }
    return out;
  }

  private cloneExtraChain(headNode: AstNode?, bindings: MacroBinding?, depth: i32): AstNode? {
    let head: AstNode? = null;
    let tail: AstNode? = null;
    let cur = headNode;
    while (cur != null) {
      let cloned = this.cloneAstMacroSubst(cur, bindings, depth);
      if (cloned != null) {
        cloned.next = null;
        if (tail == null) head = cloned;
        else tail.next = cloned;
        tail = cloned;
      }
      cur = cur.next;
    }
    return head;
  }

  private cloneAstMacroSubst(node: AstNode?, bindings: MacroBinding?, depth: i32): AstNode? {
    if (node == null || depth > MAX_CLONE_DEPTH) return null;
    let src = node;
    let k = src.kind;

    if (k == NodeKind.Ident) {
      let b = findMacroBinding(bindings, src.namePtr, src.nameLen);
      if (b != null) {
        let be = b.expr;
        if (be != null) {
          return this.cloneAstMacroSubst(be, null, depth + 1);
        }
        let rn = makeIdent(b.newPtr, b.newLen, src.line, src.col);
        rn.endSpan = src.endSpan;
        rn.fileId = src.fileId;
        return rn;
      }
      let id = makeIdent(src.namePtr, src.nameLen, src.line, src.col);
      id.endSpan = src.endSpan;
      id.fileId = src.fileId;
      return id;
    }

    if (k == NodeKind.QuoteSplice) {
      if (src.op == 0) {
        // `$ident` splice: check template MacroBinding, then procedural MacEnv.
        let b = findMacroBinding(bindings, src.namePtr, src.nameLen);
        if (b != null) {
          let be = b.expr;
          if (be != null) {
            return this.cloneAstMacroSubst(be, null, depth + 1);
          }
          let rn = makeIdent(b.newPtr, b.newLen, src.line, src.col);
          rn.endSpan = src.endSpan;
          rn.fileId = src.fileId;
          return rn;
        }
        let mb = findMacBinding(this.procEnv, src.namePtr, src.nameLen);
        if (mb != null) {
          let mn = this.macValToAst(mb.val, src.fileId, src.line, src.col);
          if (mn != null) return mn;
        }
        let fallbackId = makeIdent(src.namePtr, src.nameLen, src.line, src.col);
        fallbackId.endSpan = src.endSpan;
        fallbackId.fileId = src.fileId;
        return fallbackId;
      }
      if (src.op == 1) {
        // `${expr}` splice: evaluate expression in current macro env, falling back to comptime-eval.
        let sExpr = src.left;
        if (sExpr != null) {
          let mv = new MacVal();
          if (this.evalMacroExprWithSubst(sExpr, this.procEnv, bindings, mv)) {
            let mn = this.macValToAst(mv, src.fileId, src.line, src.col);
            if (mn != null) return mn;
          }
          let substExpr = this.cloneAstMacroSubst(sExpr, bindings, depth + 1);
          let folded = evalConstExprNode(this.prog, substExpr);
          if (folded != null) {
            folded.fileId = src.fileId;
            return folded;
          }
          return substExpr;
        }
        return makeInt(0, src.line, src.col);
      }
      // `op == 2` (`$...expr;`) outside a block context: wrap in a Block containing the spliced statements.
      let wrapBlk = makeBlock(src.line, src.col);
      wrapBlk.fileId = src.fileId;
      this.appendSplicedStmtsInto(wrapBlk, src.left, bindings, depth + 1);
      return wrapBlk;
    }

    let dst = newNode(k, src.line, src.col);
    copyNodeScalars(dst, src);

    if (k == NodeKind.Block) {
      let blkBindings = bindings;
      let ch = src.firstChild;
      while (ch != null) {
        if (ch.kind == NodeKind.QuoteSplice && ch.op == 2) {
          this.appendSplicedStmtsInto(dst, ch.left, blkBindings, depth + 1);
        } else {
          let clonedCh = this.cloneAstMacroSubst(ch, blkBindings, depth + 1);
          appendChild(dst, clonedCh);
          if (clonedCh != null && clonedCh.kind == NodeKind.Let) {
            blkBindings = this.renameLetBindings(clonedCh, blkBindings);
          }
        }
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.For) {
      let de = this.cloneAstMacroSubst(src.extra, bindings, depth + 1);
      dst.extra = de;
      let forBindings = bindings;
      if (de != null && de.kind == NodeKind.Let) {
        forBindings = this.renameLetBindings(de, forBindings);
      }
      dst.left = this.cloneAstMacroSubst(src.left, forBindings, depth + 1);
      dst.right = this.cloneAstMacroSubst(src.right, forBindings, depth + 1);
      dst.firstChild = this.cloneAstMacroSubst(src.firstChild, forBindings, depth + 1);
      return dst;
    }

    if (k == NodeKind.ForIn) {
      dst.left = this.cloneAstMacroSubst(src.left, bindings, depth + 1);
      let fiBindings = bindings;
      if (src.op == 0 && src.nameLen > 0) {
        let fresh = this.freshLocalName(src.namePtr, src.nameLen);
        fiBindings = this.pushRename(fiBindings, src.namePtr, src.nameLen, fresh.data as usize, fresh.len as i32);
        dst.namePtr = fresh.data as usize;
        dst.nameLen = fresh.len as i32;
      } else if (src.op == 1 && src.firstChild != null) {
        let pat: AstNode? = src.firstChild;
        while (pat != null) {
          let clonedPat = this.cloneAstMacroSubst(pat, null, depth + 1);
          if (clonedPat != null) {
            let pn = clonedPat;
            if (pn.kind == NodeKind.Ident && pn.nameLen > 0) {
              let fresh = this.freshLocalName(pn.namePtr, pn.nameLen);
              fiBindings = this.pushRename(fiBindings, pn.namePtr, pn.nameLen, fresh.data as usize, fresh.len as i32);
              pn.namePtr = fresh.data as usize;
              pn.nameLen = fresh.len as i32;
            }
            appendChild(dst, clonedPat);
          }
          pat = pat.next;
        }
      }
      dst.right = this.cloneAstMacroSubst(src.right, fiBindings, depth + 1);
      return dst;
    }

    if (k == NodeKind.Lambda) {
      let lamBindings = bindings;
      let p = src.firstChild;
      while (p != null) {
        let clonedP = this.cloneAstMacroSubst(p, null, depth + 1);
        if (clonedP != null) {
          let pn = clonedP;
          if (pn.kind == NodeKind.Param && pn.nameLen > 0) {
            let fresh = this.freshLocalName(pn.namePtr, pn.nameLen);
            lamBindings = this.pushRename(lamBindings, pn.namePtr, pn.nameLen, fresh.data as usize, fresh.len as i32);
            pn.namePtr = fresh.data as usize;
            pn.nameLen = fresh.len as i32;
          }
          appendChild(dst, clonedP);
        }
        p = p.next;
      }
      dst.right = this.cloneAstMacroSubst(src.right, lamBindings, depth + 1);
      return dst;
    }

    if (k == NodeKind.Try) {
      dst.left = this.cloneAstMacroSubst(src.left, bindings, depth + 1);
      if (src.op == 1 && src.nameLen > 0) {
        let fresh = this.freshLocalName(src.namePtr, src.nameLen);
        let tryBindings = this.pushRename(bindings, src.namePtr, src.nameLen, fresh.data as usize, fresh.len as i32);
        dst.namePtr = fresh.data as usize;
        dst.nameLen = fresh.len as i32;
        dst.right = this.cloneAstMacroSubst(src.right, tryBindings, depth + 1);
      } else {
        dst.right = this.cloneAstMacroSubst(src.right, bindings, depth + 1);
      }
      return dst;
    }

    if (k == NodeKind.Match) {
      dst.left = this.cloneAstMacroSubst(src.left, bindings, depth + 1);
      let arm = src.firstChild;
      while (arm != null) {
        let an = arm;
        let ca = newNode(an.kind, an.line, an.col);
        copyNodeScalars(ca, an);
        ca.typeNode = this.cloneAstMacroSubst(an.typeNode, null, depth + 1);
        let armBindings = bindings;
        if (an.extLen > 0) {
          let fresh = this.freshLocalName(an.extPtr, an.extLen);
          armBindings = this.pushRename(armBindings, an.extPtr, an.extLen, fresh.data as usize, fresh.len as i32);
          ca.extPtr = fresh.data as usize;
          ca.extLen = fresh.len as i32;
        }
        ca.left = this.cloneAstMacroSubst(an.left, armBindings, depth + 1);
        ca.extra = this.cloneAstMacroSubst(an.extra, armBindings, depth + 1);
        ca.right = this.cloneAstMacroSubst(an.right, armBindings, depth + 1);
        appendChild(dst, ca);
        arm = an.next;
      }
      return dst;
    }

    if (k == NodeKind.Comp) {
      dst.right = this.cloneAstMacroSubst(src.right, bindings, depth + 1);
      let cBindings = bindings;
      if (src.nameLen > 0) {
        let fresh = this.freshLocalName(src.namePtr, src.nameLen);
        cBindings = this.pushRename(cBindings, src.namePtr, src.nameLen, fresh.data as usize, fresh.len as i32);
        dst.namePtr = fresh.data as usize;
        dst.nameLen = fresh.len as i32;
      }
      dst.left = this.cloneAstMacroSubst(src.left, cBindings, depth + 1);
      dst.extra = this.cloneAstMacroSubst(src.extra, cBindings, depth + 1);
      return dst;
    }

    if (k == NodeKind.Let) {
      dst.typeNode = this.cloneAstMacroSubst(src.typeNode, null, depth + 1);
      dst.right = this.cloneAstMacroSubst(src.right, bindings, depth + 1);
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAstMacroSubst(ch, null, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    if (k == NodeKind.TypeNamed) {
      let ch = src.firstChild;
      while (ch != null) {
        appendChild(dst, this.cloneAstMacroSubst(ch, null, depth + 1));
        ch = ch.next;
      }
      return dst;
    }

    let typeBindings: MacroBinding? = null;
    dst.typeNode = this.cloneAstMacroSubst(src.typeNode, typeBindings, depth + 1);
    dst.throwsType = this.cloneAstMacroSubst(src.throwsType, typeBindings, depth + 1);
    dst.left = this.cloneAstMacroSubst(src.left, bindings, depth + 1);
    dst.right = this.cloneAstMacroSubst(src.right, bindings, depth + 1);
    if (k == NodeKind.Call || k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.PathRec || k == NodeKind.PathInv || k == NodeKind.NewExpr || k == NodeKind.DeleteStmt) {
      dst.extra = this.cloneExtraChain(src.extra, null, depth + 1);
    } else {
      dst.extra = this.cloneExtraChain(src.extra, bindings, depth + 1);
    }
    let ch = src.firstChild;
    while (ch != null) {
      appendChild(dst, this.cloneAstMacroSubst(ch, bindings, depth + 1));
      ch = ch.next;
    }
    return dst;
  }

  private macTick(): bool {
    this.procSteps += 1;
    if (this.procSteps > MAX_MACRO_STEPS) {
      this.procFlow = MFLOW_ERROR;
      return false;
    }
    return true;
  }

  private macValToAst(v: MacVal, fileId: i32, ln: i32, cl: i32): AstNode? {
    if (v.kind == MV_INT) {
      let n = makeDeriveInt64(v.i64Val, fileId, ln, cl);
      return n;
    }
    if (v.kind == MV_FLOAT) {
      return macMakeFloatNode(v.f64Val, fileId, ln, cl);
    }
    if (v.kind == MV_BOOL) {
      let b = makeBool(v.boolVal, ln, cl);
      b.fileId = fileId;
      return b;
    }
    if (v.kind == MV_STR) {
      let sn = makeConstStrNode(v.strPtr, v.strLen, ln, cl);
      sn.fileId = fileId;
      return sn;
    }
    if (v.kind == MV_AST && v.ast != null) {
      return this.cloneAstMacroSubst(v.ast, null, 0);
    }
    if (v.kind == MV_STMTS) {
      let blk = makeBlock(ln, cl);
      blk.fileId = fileId;
      let cur = v.stmtHead;
      while (cur != null) {
        appendChild(blk, this.cloneAstMacroSubst(cur, null, 0));
        cur = cur.next;
      }
      return blk;
    }
    return null;
  }

  private appendSplicedStmtsInto(dstBlk: AstNode, expr: AstNode?, bindings: MacroBinding?, depth: i32): void {
    if (expr == null || depth > MAX_CLONE_DEPTH) return;
    let mv = new MacVal();
    if (this.evalMacroExprWithSubst(expr, this.procEnv, bindings, mv)) {
      if (mv.kind == MV_STMTS) {
        let cur = mv.stmtHead;
        while (cur != null) {
          let cloned = this.cloneAstMacroSubst(cur, null, depth + 1);
          if (cloned != null) {
            if (isStmtKind(cloned.kind)) {
              appendChild(dstBlk, cloned);
            } else {
              appendChild(dstBlk, makeDeriveExprStmt(cloned, dstBlk.fileId, cloned.line, cloned.col));
            }
          }
          cur = cur.next;
        }
        return;
      }
      if (mv.kind == MV_AST && mv.ast != null) {
        let an = mv.ast;
        if (an.kind == NodeKind.Block) {
          let ch = an.firstChild;
          while (ch != null) {
            let cloned = this.cloneAstMacroSubst(ch, null, depth + 1);
            if (cloned != null) {
              if (isStmtKind(cloned.kind)) appendChild(dstBlk, cloned);
              else appendChild(dstBlk, makeDeriveExprStmt(cloned, dstBlk.fileId, cloned.line, cloned.col));
            }
            ch = ch.next;
          }
        } else {
          let cloned = this.cloneAstMacroSubst(an, null, depth + 1);
          if (cloned != null) {
            if (isStmtKind(cloned.kind)) appendChild(dstBlk, cloned);
            else appendChild(dstBlk, makeDeriveExprStmt(cloned, dstBlk.fileId, cloned.line, cloned.col));
          }
        }
        return;
      }
      let litAst = this.macValToAst(mv, dstBlk.fileId, expr.line, expr.col);
      if (litAst != null) {
        appendChild(dstBlk, makeDeriveExprStmt(litAst, dstBlk.fileId, expr.line, expr.col));
      }
      return;
    }
    // Fallback: clone spliced AST node directly (if it's a block, splice its children).
    let raw = this.cloneAstMacroSubst(expr, bindings, depth + 1);
    if (raw == null) return;
    if (raw.kind == NodeKind.Block) {
      let ch = raw.firstChild;
      while (ch != null) {
        let nxt = ch.next;
        ch.next = null;
        appendChild(dstBlk, ch);
        ch = nxt;
      }
      return;
    }
    if (isStmtKind(raw.kind)) {
      appendChild(dstBlk, raw);
    } else {
      appendChild(dstBlk, makeDeriveExprStmt(raw, dstBlk.fileId, raw.line, raw.col));
    }
  }

  private evalMacroBinary(op: i32, lv: MacVal, rv: MacVal, out: MacVal): bool {
    if (lv.kind == MV_STR && rv.kind == MV_STR) {
      if (op == TK_PLUS) {
        let joined = ctConcatBytes(lv.strPtr, lv.strLen, rv.strPtr, rv.strLen);
        out.setStr(joined, lv.strLen + rv.strLen);
        return true;
      }
      if (op == TK_EQEQ) {
        out.setBool(lv.strLen == rv.strLen && bytesSliceEqual(lv.strPtr, lv.strLen, rv.strPtr, rv.strLen));
        return true;
      }
      if (op == TK_NEQ) {
        out.setBool(lv.strLen != rv.strLen || !bytesSliceEqual(lv.strPtr, lv.strLen, rv.strPtr, rv.strLen));
        return true;
      }
      return false;
    }
    if (lv.kind == MV_BOOL && rv.kind == MV_BOOL) {
      if (op == TK_EQEQ) { out.setBool(lv.boolVal == rv.boolVal); return true; }
      if (op == TK_NEQ) { out.setBool(lv.boolVal != rv.boolVal); return true; }
      return false;
    }
    if (lv.kind == MV_STMTS && op == TK_PLUS) {
      let combined = new MacVal();
      combined.setStmts(null, null);
      let c1 = lv.stmtHead;
      while (c1 != null) {
        macAppendNodeToStmtList(combined, this.cloneAstMacroSubst(c1, null, 0));
        c1 = c1.next;
      }
      if (rv.kind == MV_STMTS) {
        let c2 = rv.stmtHead;
        while (c2 != null) {
          macAppendNodeToStmtList(combined, this.cloneAstMacroSubst(c2, null, 0));
          c2 = c2.next;
        }
      } else if (rv.kind == MV_AST && rv.ast != null) {
        macAppendNodeToStmtList(combined, this.cloneAstMacroSubst(rv.ast, null, 0));
      } else {
        return false;
      }
      out.copyFrom(combined);
      return true;
    }
    if (lv.kind == MV_FLOAT || rv.kind == MV_FLOAT) {
      let a: f64 = lv.f64Val if lv.kind == MV_FLOAT else (lv.i64Val as f64 if lv.kind == MV_INT else 0.0);
      let b: f64 = rv.f64Val if rv.kind == MV_FLOAT else (rv.i64Val as f64 if rv.kind == MV_INT else 0.0);
      if ((lv.kind != MV_FLOAT && lv.kind != MV_INT) || (rv.kind != MV_FLOAT && rv.kind != MV_INT)) return false;
      switch (op) {
        case TK_PLUS: { out.setFloat(a + b); return true; }
        case TK_MINUS: { out.setFloat(a - b); return true; }
        case TK_STAR: { out.setFloat(a * b); return true; }
        case TK_SLASH: {
          if (b == 0.0) return false;
          out.setFloat(a / b);
          return true;
        }
        case TK_EQEQ: { out.setBool(a == b); return true; }
        case TK_NEQ: { out.setBool(a != b); return true; }
        case TK_LT: { out.setBool(a < b); return true; }
        case TK_LTE: { out.setBool(a <= b); return true; }
        case TK_GT: { out.setBool(a > b); return true; }
        case TK_GTE: { out.setBool(a >= b); return true; }
        default: return false;
      }
    }
    if (lv.kind != MV_INT || rv.kind != MV_INT) return false;
    let a = lv.i64Val;
    let b = rv.i64Val;
    switch (op) {
      case TK_PLUS: { out.setInt(a + b); return true; }
      case TK_MINUS: { out.setInt(a - b); return true; }
      case TK_STAR: { out.setInt(a * b); return true; }
      case TK_SLASH: {
        if (b == (0 as i64)) return false;
        out.setInt(a / b);
        return true;
      }
      case TK_PERCENT: {
        if (b == (0 as i64)) return false;
        out.setInt(a % b);
        return true;
      }
      case TK_AMP: { out.setInt(a & b); return true; }
      case TK_PIPE: { out.setInt(a | b); return true; }
      case TK_CARET: { out.setInt(a ^ b); return true; }
      case TK_SHL: { out.setInt(a << (b & (63 as i64))); return true; }
      case TK_SHR: { out.setInt(a >> (b & (63 as i64))); return true; }
      case TK_EQEQ: { out.setBool(a == b); return true; }
      case TK_NEQ: { out.setBool(a != b); return true; }
      case TK_LT: { out.setBool(a < b); return true; }
      case TK_LTE: { out.setBool(a <= b); return true; }
      case TK_GT: { out.setBool(a > b); return true; }
      case TK_GTE: { out.setBool(a >= b); return true; }
      default: return false;
    }
  }

  private macEnvToBindings(env: MacBinding?): MacroBinding? {
    let head: MacroBinding? = null;
    let cur = env;
    while (cur != null) {
      let astNode: AstNode? = null;
      if (cur.val.kind == MV_AST) {
        astNode = cur.val.ast;
      } else {
        astNode = this.macValToAst(cur.val, 0, 1, 1);
      }
      if (astNode != null && cur.nameLen > 0) {
        head = this.pushSubst(head, cur.namePtr, cur.nameLen, astNode);
      }
      cur = cur.next;
    }
    return head;
  }

  private evalMacroBuiltinCall(callNode: AstNode, env: MacBinding?, subst: MacroBinding?, out: MacVal): bool {
    let callee = callNode.left;
    if (callee == null) return false;

    // Method calls on macro values: `stmts.push(q)`, `s.charCodeAt(i)`, `s.len()`
    if (callee.kind == NodeKind.Member) {
      let recvExpr = callee.left;
      let mName = callee.nameView();
      if (recvExpr != null && mName.equals(String.fromCString("push" as usize))) {
        let a0 = callNode.firstChild;
        if (a0 == null) return false;
        let qv = new MacVal();
        if (!this.evalMacroExprWithSubst(a0, env, subst, qv)) return false;
        if (recvExpr.kind == NodeKind.Ident) {
          let b = findMacBinding(env, recvExpr.namePtr, recvExpr.nameLen);
          if (b != null && b.val.kind == MV_STMTS) {
            if (qv.kind == MV_AST && qv.ast != null) {
              macAppendNodeToStmtList(b.val, this.cloneAstMacroSubst(qv.ast, null, 0));
            } else if (qv.kind == MV_STMTS) {
              let sc = qv.stmtHead;
              while (sc != null) {
                macAppendNodeToStmtList(b.val, this.cloneAstMacroSubst(sc, null, 0));
                sc = sc.next;
              }
            } else {
              let astN = this.macValToAst(qv, callNode.fileId, callNode.line, callNode.col);
              if (astN != null) macAppendNodeToStmtList(b.val, astN);
            }
            out.copyFrom(b.val);
            return true;
          }
        }
        return false;
      }
      if (recvExpr != null && mName.equals(String.fromCString("charCodeAt" as usize))) {
        let a0 = callNode.firstChild;
        if (a0 == null) return false;
        let sv = new MacVal();
        let iv = new MacVal();
        if (!this.evalMacroExprWithSubst(recvExpr, env, subst, sv) || sv.kind != MV_STR) return false;
        if (!this.evalMacroExprWithSubst(a0, env, subst, iv) || iv.kind != MV_INT) return false;
        let idx = iv.i64Val as i32;
        if (idx < 0 || idx >= sv.strLen) return false;
        unsafe { out.setInt(((sv.strPtr as u8*)[idx]) as i64); }
        return true;
      }
      return false;
    }

    if (callee.kind != NodeKind.Ident) return false;
    let cName = callee.nameView();

    // `quote { ... }` inside procedural macro body!
    if (cName.equals(String.fromCString("__quote" as usize))) {
      let body = callNode.firstChild;
      if (body == null) {
        out.setAst(makeBlock(callNode.line, callNode.col));
        return true;
      }
      let savedEnv = this.procEnv;
      this.procEnv = env;
      let mergedB = subst;
      // Preserve template MacroBinding precedence, falling back to MacEnv inside cloneAstMacroSubst.
      let cloned = this.cloneAstMacroSubst(body, mergedB, 0);
      this.procEnv = savedEnv;
      out.setAst(cloned);
      return true;
    }

    // Type metadata queries inside macro body.
    if (
      macStrIsBuiltinCallName(cName, "typeOf" as u8*) ||
      macStrIsBuiltinCallName(cName, "rankOf" as u8*) ||
      macStrIsBuiltinCallName(cName, "shapeOf" as u8*) ||
      macStrIsBuiltinCallName(cName, "unitOf" as u8*)
    ) {
      let metaAst = evalTypeMetaQueryCall(callNode);
      if (metaAst == null) return false;
      if (metaAst.kind == NodeKind.Int) {
        out.setInt(metaAst.intVal64);
        return true;
      }
      if (metaAst.kind == NodeKind.Str) {
        out.setStr(metaAst.namePtr, metaAst.nameLen);
        return true;
      }
      out.setAst(metaAst);
      return true;
    }

    // Statement list & AST constructors.
    if (macStrIsBuiltinCallName(cName, "stmtList" as u8*) || macStrIsBuiltinCallName(cName, "astList" as u8*)) {
      out.setStmts(null, null);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "pushStmt" as u8*)) {
      let a0 = callNode.firstChild;
      let a1 = a0.next if a0 != null else null;
      if (a0 == null || a1 == null || a0.kind != NodeKind.Ident) return false;
      let b = findMacBinding(env, a0.namePtr, a0.nameLen);
      if (b == null || b.val.kind != MV_STMTS) return false;
      let qv = new MacVal();
      if (!this.evalMacroExprWithSubst(a1, env, subst, qv)) return false;
      if (qv.kind == MV_AST && qv.ast != null) {
        macAppendNodeToStmtList(b.val, this.cloneAstMacroSubst(qv.ast, null, 0));
      } else if (qv.kind == MV_STMTS) {
        let sc = qv.stmtHead;
        while (sc != null) {
          macAppendNodeToStmtList(b.val, this.cloneAstMacroSubst(sc, null, 0));
          sc = sc.next;
        }
      } else {
        let astN = this.macValToAst(qv, callNode.fileId, callNode.line, callNode.col);
        if (astN != null) macAppendNodeToStmtList(b.val, astN);
      }
      out.copyFrom(b.val);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "ident" as u8*)) {
      let a0 = callNode.firstChild;
      if (a0 == null) return false;
      let sv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sv) || sv.kind != MV_STR) return false;
      let idBuf = alloc((sv.strLen + 1) as usize);
      if (sv.strLen > 0) copyBytes(idBuf, sv.strPtr, sv.strLen as usize);
      unsafe { (idBuf as u8*)[sv.strLen] = 0 as u8; }
      let idN = makeIdent(idBuf, sv.strLen, callNode.line, callNode.col);
      idN.fileId = callNode.fileId;
      out.setAst(idN);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "gensym" as u8*)) {
      let a0 = callNode.firstChild;
      let prefPtr = "sym" as usize;
      let prefLen = 3;
      if (a0 != null) {
        let sv = new MacVal();
        if (this.evalMacroExprWithSubst(a0, env, subst, sv) && sv.kind == MV_STR && sv.strLen > 0) {
          prefPtr = sv.strPtr;
          prefLen = sv.strLen;
        }
      }
      let fresh = this.freshLocalName(prefPtr, prefLen);
      let idN = makeIdent(fresh.data as usize, fresh.len as i32, callNode.line, callNode.col);
      idN.fileId = callNode.fileId;
      out.setAst(idN);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "intLit" as u8*)) {
      let a0 = callNode.firstChild;
      if (a0 == null) return false;
      let iv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, iv) || iv.kind != MV_INT) return false;
      out.setAst(makeDeriveInt64(iv.i64Val, callNode.fileId, callNode.line, callNode.col));
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "floatLit" as u8*)) {
      let a0 = callNode.firstChild;
      if (a0 == null) return false;
      let fv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, fv)) return false;
      let val = fv.f64Val if fv.kind == MV_FLOAT else (fv.i64Val as f64 if fv.kind == MV_INT else 0.0);
      out.setAst(macMakeFloatNode(val, callNode.fileId, callNode.line, callNode.col));
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "strLit" as u8*)) {
      let a0 = callNode.firstChild;
      if (a0 == null) return false;
      let sv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sv) || sv.kind != MV_STR) return false;
      let sn = makeConstStrNode(sv.strPtr, sv.strLen, callNode.line, callNode.col);
      sn.fileId = callNode.fileId;
      out.setAst(sn);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "boolLit" as u8*)) {
      let a0 = callNode.firstChild;
      if (a0 == null) return false;
      let bv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, bv) || bv.kind != MV_BOOL) return false;
      let bn = makeBool(bv.boolVal, callNode.line, callNode.col);
      bn.fileId = callNode.fileId;
      out.setAst(bn);
      return true;
    }

    // String builtins.
    let a0 = callNode.firstChild;
    let a1 = a0.next if a0 != null else null;
    let a2 = a1.next if a1 != null else null;
    if (macStrIsBuiltinCallName(cName, "strLen" as u8*)) {
      if (a0 == null) return false;
      let sv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sv) || sv.kind != MV_STR) return false;
      out.setInt(sv.strLen as i64);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "strAt" as u8*)) {
      if (a0 == null || a1 == null) return false;
      let sv = new MacVal();
      let iv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sv) || sv.kind != MV_STR) return false;
      if (!this.evalMacroExprWithSubst(a1, env, subst, iv) || iv.kind != MV_INT) return false;
      let idx = iv.i64Val as i32;
      if (idx < 0 || idx >= sv.strLen) return false;
      unsafe { out.setInt(((sv.strPtr as u8*)[idx]) as i64); }
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "strSlice" as u8*)) {
      if (a0 == null || a1 == null || a2 == null) return false;
      let sv = new MacVal();
      let stV = new MacVal();
      let enV = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sv) || sv.kind != MV_STR) return false;
      if (!this.evalMacroExprWithSubst(a1, env, subst, stV) || stV.kind != MV_INT) return false;
      if (!this.evalMacroExprWithSubst(a2, env, subst, enV) || enV.kind != MV_INT) return false;
      let lo = stV.i64Val as i32;
      let hi = enV.i64Val as i32;
      if (lo < 0) lo = 0;
      if (hi > sv.strLen) hi = sv.strLen;
      if (hi < lo) hi = lo;
      let subLen = hi - lo;
      let buf = alloc((subLen + 1) as usize);
      if (subLen > 0 && sv.strPtr != 0) copyBytes(buf, sv.strPtr + (lo as usize), subLen as usize);
      unsafe { (buf as u8*)[subLen] = 0 as u8; }
      out.setStr(buf, subLen);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "strEq" as u8*)) {
      if (a0 == null || a1 == null) return false;
      let sA = new MacVal();
      let sB = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sA) || sA.kind != MV_STR) return false;
      if (!this.evalMacroExprWithSubst(a1, env, subst, sB) || sB.kind != MV_STR) return false;
      out.setBool(sA.strLen == sB.strLen && bytesSliceEqual(sA.strPtr, sA.strLen, sB.strPtr, sB.strLen));
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "strConcat" as u8*)) {
      if (a0 == null || a1 == null) return false;
      let sA = new MacVal();
      let sB = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sA) || sA.kind != MV_STR) return false;
      if (!this.evalMacroExprWithSubst(a1, env, subst, sB) || sB.kind != MV_STR) return false;
      let joined = ctConcatBytes(sA.strPtr, sA.strLen, sB.strPtr, sB.strLen);
      out.setStr(joined, sA.strLen + sB.strLen);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "strFind" as u8*)) {
      if (a0 == null || a1 == null) return false;
      let sv = new MacVal();
      let chV = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sv) || sv.kind != MV_STR) return false;
      if (!this.evalMacroExprWithSubst(a1, env, subst, chV)) return false;
      let target = 0;
      if (chV.kind == MV_INT) target = chV.i64Val as i32;
      else if (chV.kind == MV_STR && chV.strLen > 0) unsafe { target = ((chV.strPtr as u8*)[0]) as i32; }
      else return false;
      out.setInt(ctStrFindByte(sv.strPtr, sv.strLen, target) as i64);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "strSplitCount" as u8*)) {
      if (a0 == null || a1 == null) return false;
      let sv = new MacVal();
      let dv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sv) || sv.kind != MV_STR) return false;
      if (!this.evalMacroExprWithSubst(a1, env, subst, dv)) return false;
      let delim = 0;
      if (dv.kind == MV_INT) delim = dv.i64Val as i32;
      else if (dv.kind == MV_STR && dv.strLen > 0) unsafe { delim = ((dv.strPtr as u8*)[0]) as i32; }
      else return false;
      out.setInt(ctStrSplitCount(sv.strPtr, sv.strLen, delim) as i64);
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "strSplitAt" as u8*)) {
      if (a0 == null || a1 == null || a2 == null) return false;
      let sv = new MacVal();
      let dv = new MacVal();
      let iv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, sv) || sv.kind != MV_STR) return false;
      if (!this.evalMacroExprWithSubst(a1, env, subst, dv)) return false;
      if (!this.evalMacroExprWithSubst(a2, env, subst, iv) || iv.kind != MV_INT) return false;
      let delim = 0;
      if (dv.kind == MV_INT) delim = dv.i64Val as i32;
      else if (dv.kind == MV_STR && dv.strLen > 0) unsafe { delim = ((dv.strPtr as u8*)[0]) as i32; }
      else return false;
      let outPtrBuf: usize* = 0 as usize*;
      let outLenBuf: i32* = 0 as i32*;
      unsafe {
        outPtrBuf = alloc(8) as usize*;
        outLenBuf = alloc(4) as i32*;
      }
      if (!ctStrSplitAt(sv.strPtr, sv.strLen, delim, iv.i64Val as i32, outPtrBuf, outLenBuf)) return false;
      unsafe { out.setStr(outPtrBuf[0], outLenBuf[0]); }
      return true;
    }
    if (macStrIsBuiltinCallName(cName, "intToStr" as u8*)) {
      if (a0 == null) return false;
      let iv = new MacVal();
      if (!this.evalMacroExprWithSubst(a0, env, subst, iv) || iv.kind != MV_INT) return false;
      let buf = new ByteBuffer(24);
      writeDecimalI64Buf(buf, iv.i64Val);
      let v = buf.toView();
      let len = v.len as i32;
      let raw = alloc((len + 1) as usize);
      if (len > 0) copyBytes(raw, v.data as usize, len as usize);
      unsafe { (raw as u8*)[len] = 0 as u8; }
      out.setStr(raw, len);
      return true;
    }

    // Fallback: call a pure user function via comptime-eval!
    let clonedCall = this.cloneAstMacroSubst(callNode, this.macEnvToBindings(env), 0);
    let folded = evalConstExprNode(this.prog, clonedCall);
    if (folded != null) {
      if (folded.kind == NodeKind.Int) { out.setInt(folded.intVal64); return true; }
      if (folded.kind == NodeKind.Float) { out.setFloat(folded.getFloatVal()); return true; }
      if (folded.kind == NodeKind.Bool) { out.setBool(folded.intVal != 0); return true; }
      if (folded.kind == NodeKind.Str) { out.setStr(folded.namePtr, folded.nameLen); return true; }
      out.setAst(folded);
      return true;
    }
    return false;
  }

  private evalMacroExprWithSubst(expr: AstNode?, env: MacBinding?, subst: MacroBinding?, out: MacVal): bool {
    if (expr == null || this.procFlow != MFLOW_NONE) return false;
    if (!this.macTick()) return false;
    let k = expr.kind;
    switch (k) {
      case NodeKind.Int: {
        let v = expr.intVal64 if (expr.intVal64 != (0 as i64) || expr.intVal == 0) else (expr.intVal as i64);
        out.setInt(v);
        return true;
      }
      case NodeKind.Float: {
        out.setFloat(expr.getFloatVal());
        return true;
      }
      case NodeKind.Bool: {
        out.setBool(expr.intVal != 0);
        return true;
      }
      case NodeKind.Str: {
        out.setStr(expr.namePtr, expr.nameLen);
        return true;
      }
      case NodeKind.Ident: {
        let mb = findMacBinding(env, expr.namePtr, expr.nameLen);
        if (mb != null) {
          out.copyFrom(mb.val);
          return true;
        }
        let sb = findMacroBinding(subst, expr.namePtr, expr.nameLen);
        if (sb != null && sb.expr != null) {
          let se = sb.expr;
          if (se.kind == NodeKind.Int) {
            let v = se.intVal64 if (se.intVal64 != (0 as i64) || se.intVal == 0) else (se.intVal as i64);
            out.setInt(v);
            return true;
          }
          if (se.kind == NodeKind.Float) { out.setFloat(se.getFloatVal()); return true; }
          if (se.kind == NodeKind.Bool) { out.setBool(se.intVal != 0); return true; }
          if (se.kind == NodeKind.Str) { out.setStr(se.namePtr, se.nameLen); return true; }
          out.setAst(se);
          return true;
        }
        return false;
      }
      case NodeKind.Unary: {
        let inner = new MacVal();
        if (!this.evalMacroExprWithSubst(expr.left, env, subst, inner)) return false;
        if (expr.op == TK_MINUS) {
          if (inner.kind == MV_INT) { out.setInt(-inner.i64Val); return true; }
          if (inner.kind == MV_FLOAT) { out.setFloat(-inner.f64Val); return true; }
          return false;
        }
        if (expr.op == TK_PLUS) {
          out.copyFrom(inner);
          return inner.kind == MV_INT || inner.kind == MV_FLOAT;
        }
        if (expr.op == TK_BANG) {
          if (inner.kind != MV_BOOL) return false;
          out.setBool(inner.boolVal == 0);
          return true;
        }
        if (expr.op == TK_TILDE) {
          if (inner.kind != MV_INT) return false;
          out.setInt(~inner.i64Val);
          return true;
        }
        return false;
      }
      case NodeKind.Binary: {
        if (expr.op == TK_ANDAND) {
          let lv = new MacVal();
          if (!this.evalMacroExprWithSubst(expr.left, env, subst, lv) || lv.kind != MV_BOOL) return false;
          if (lv.boolVal == 0) { out.setBool(false); return true; }
          let rv = new MacVal();
          if (!this.evalMacroExprWithSubst(expr.right, env, subst, rv) || rv.kind != MV_BOOL) return false;
          out.setBool(rv.boolVal != 0);
          return true;
        }
        if (expr.op == TK_OROR) {
          let lv = new MacVal();
          if (!this.evalMacroExprWithSubst(expr.left, env, subst, lv) || lv.kind != MV_BOOL) return false;
          if (lv.boolVal != 0) { out.setBool(true); return true; }
          let rv = new MacVal();
          if (!this.evalMacroExprWithSubst(expr.right, env, subst, rv) || rv.kind != MV_BOOL) return false;
          out.setBool(rv.boolVal != 0);
          return true;
        }
        let lv = new MacVal();
        let rv = new MacVal();
        if (!this.evalMacroExprWithSubst(expr.left, env, subst, lv)) return false;
        if (!this.evalMacroExprWithSubst(expr.right, env, subst, rv)) return false;
        return this.evalMacroBinary(expr.op, lv, rv, out);
      }
      case NodeKind.Ternary: {
        let cv = new MacVal();
        if (!this.evalMacroExprWithSubst(expr.left, env, subst, cv) || cv.kind != MV_BOOL) return false;
        if (cv.boolVal != 0) return this.evalMacroExprWithSubst(expr.right, env, subst, out);
        return this.evalMacroExprWithSubst(expr.extra, env, subst, out);
      }
      case NodeKind.Member: {
        if (!expr.hasName(String.fromCString("len" as usize))) return false;
        let bv = new MacVal();
        if (!this.evalMacroExprWithSubst(expr.left, env, subst, bv)) return false;
        if (bv.kind == MV_STR) { out.setInt(bv.strLen as i64); return true; }
        if (bv.kind == MV_STMTS) {
          let count: i64 = 0;
          let sc = bv.stmtHead;
          while (sc != null) { count += 1; sc = sc.next; }
          out.setInt(count);
          return true;
        }
        return false;
      }
      case NodeKind.Index: {
        let bv = new MacVal();
        let iv = new MacVal();
        if (!this.evalMacroExprWithSubst(expr.left, env, subst, bv)) return false;
        if (!this.evalMacroExprWithSubst(expr.right, env, subst, iv) || iv.kind != MV_INT) return false;
        if (bv.kind == MV_STR) {
          let idx = iv.i64Val as i32;
          if (idx < 0 || idx >= bv.strLen) return false;
          unsafe { out.setInt(((bv.strPtr as u8*)[idx]) as i64); }
          return true;
        }
        return false;
      }
      case NodeKind.Assign: {
        return this.evalMacroAssign(expr, env, subst, out);
      }
      case NodeKind.Call: {
        return this.evalMacroBuiltinCall(expr, env, subst, out);
      }
      default:
        return false;
    }
  }

  private evalMacroAssign(expr: AstNode, env: MacBinding?, subst: MacroBinding?, out: MacVal): bool {
    let lhs = expr.left;
    if (lhs == null || lhs.kind != NodeKind.Ident) return false;
    let b = findMacBinding(env, lhs.namePtr, lhs.nameLen);
    if (b == null) return false;
    let rv = new MacVal();
    if (!this.evalMacroExprWithSubst(expr.right, env, subst, rv)) return false;
    if (expr.op == TK_EQ) {
      b.val.copyFrom(rv);
      out.copyFrom(rv);
      return true;
    }
    let binOp = macAssignOpToBinOp(expr.op);
    if (binOp == 0) return false;
    let res = new MacVal();
    if (!this.evalMacroBinary(binOp, b.val, rv, res)) return false;
    b.val.copyFrom(res);
    out.copyFrom(res);
    return true;
  }

  private execMacroBlock(blk: AstNode, env: MacBinding?): void {
    let curEnv = env;
    let ch = blk.firstChild;
    while (ch != null) {
      if (this.procFlow != MFLOW_NONE) break;
      if (ch.kind == NodeKind.Let) {
        let lv = new MacVal();
        if (!this.evalMacroExprWithSubst(ch.right, curEnv, null, lv)) {
          this.procFlow = MFLOW_ERROR;
          break;
        }
        curEnv = new MacBinding(ch.namePtr, ch.nameLen, lv, curEnv);
      } else {
        this.execMacroStmt(ch, curEnv);
      }
      ch = ch.next;
    }
  }

  private execMacroStmt(stmt: AstNode?, env: MacBinding?): void {
    if (stmt == null || this.procFlow != MFLOW_NONE) return;
    if (!this.macTick()) return;
    switch (stmt.kind) {
      case NodeKind.Block: {
        this.execMacroBlock(stmt, env);
        break;
      }
      case NodeKind.Return: {
        if (stmt.left == null) {
          this.procRet.clear();
          this.procFlow = MFLOW_RETURN;
          break;
        }
        let rv = new MacVal();
        if (!this.evalMacroExprWithSubst(stmt.left, env, null, rv)) {
          this.procFlow = MFLOW_ERROR;
          break;
        }
        this.procRet.copyFrom(rv);
        this.procFlow = MFLOW_RETURN;
        break;
      }
      case NodeKind.ExprStmt: {
        let tmp = new MacVal();
        if (!this.evalMacroExprWithSubst(stmt.left, env, null, tmp)) {
          this.procFlow = MFLOW_ERROR;
        }
        break;
      }
      case NodeKind.Assign: {
        let tmpA = new MacVal();
        if (!this.evalMacroAssign(stmt, env, null, tmpA)) {
          this.procFlow = MFLOW_ERROR;
        }
        break;
      }
      case NodeKind.If: {
        let cv = new MacVal();
        if (!this.evalMacroExprWithSubst(stmt.ifCond(), env, null, cv) || cv.kind != MV_BOOL) {
          this.procFlow = MFLOW_ERROR;
          break;
        }
        if (cv.boolVal != 0) this.execMacroStmt(stmt.ifThen(), env);
        else if (stmt.ifElse() != null) this.execMacroStmt(stmt.ifElse(), env);
        break;
      }
      case NodeKind.While: {
        while (this.procFlow == MFLOW_NONE) {
          if (!this.macTick()) break;
          let cv = new MacVal();
          if (!this.evalMacroExprWithSubst(stmt.left, env, null, cv) || cv.kind != MV_BOOL) {
            this.procFlow = MFLOW_ERROR;
            break;
          }
          if (cv.boolVal == 0) break;
          this.execMacroStmt(stmt.right, env);
          if (this.procFlow == MFLOW_BREAK) { this.procFlow = MFLOW_NONE; break; }
          if (this.procFlow == MFLOW_CONTINUE) { this.procFlow = MFLOW_NONE; }
        }
        break;
      }
      case NodeKind.For: {
        let curEnv = env;
        let fInit = stmt.forInit();
        if (fInit != null) {
          if (fInit.kind == NodeKind.Let) {
            let lv = new MacVal();
            if (!this.evalMacroExprWithSubst(fInit.right, curEnv, null, lv)) {
              this.procFlow = MFLOW_ERROR;
              break;
            }
            curEnv = new MacBinding(fInit.namePtr, fInit.nameLen, lv, curEnv);
          } else {
            this.execMacroStmt(fInit, curEnv);
            if (this.procFlow != MFLOW_NONE) break;
          }
        }
        while (this.procFlow == MFLOW_NONE) {
          if (!this.macTick()) break;
          let fCond = stmt.forCond();
          if (fCond != null) {
            let cv = new MacVal();
            if (!this.evalMacroExprWithSubst(fCond, curEnv, null, cv) || cv.kind != MV_BOOL) {
              this.procFlow = MFLOW_ERROR;
              break;
            }
            if (cv.boolVal == 0) break;
          }
          this.execMacroStmt(stmt.forBody(), curEnv);
          if (this.procFlow == MFLOW_BREAK) { this.procFlow = MFLOW_NONE; break; }
          if (this.procFlow == MFLOW_CONTINUE) { this.procFlow = MFLOW_NONE; }
          if (this.procFlow == MFLOW_NONE && stmt.forStep() != null) {
            let stepTmp = new MacVal();
            if (!this.evalMacroExprWithSubst(stmt.forStep(), curEnv, null, stepTmp)) {
              this.procFlow = MFLOW_ERROR;
              break;
            }
          }
        }
        break;
      }
      case NodeKind.ForIn: {
        let iterExpr = stmt.left;
        if (iterExpr == null || iterExpr.kind != NodeKind.Range) {
          this.procFlow = MFLOW_ERROR;
          break;
        }
        let loV = new MacVal();
        let hiV = new MacVal();
        if (!this.evalMacroExprWithSubst(iterExpr.left, env, null, loV) || loV.kind != MV_INT) {
          this.procFlow = MFLOW_ERROR;
          break;
        }
        if (!this.evalMacroExprWithSubst(iterExpr.right, env, null, hiV) || hiV.kind != MV_INT) {
          this.procFlow = MFLOW_ERROR;
          break;
        }
        let endV = (hiV.i64Val + (1 as i64)) if iterExpr.op != 0 else hiV.i64Val;
        let iv = loV.i64Val;
        let loopVal = new MacVal();
        let loopEnv = new MacBinding(stmt.namePtr, stmt.nameLen, loopVal, env);
        while (iv < endV && this.procFlow == MFLOW_NONE) {
          if (!this.macTick()) break;
          loopVal.setInt(iv);
          this.execMacroStmt(stmt.right, loopEnv);
          if (this.procFlow == MFLOW_BREAK) { this.procFlow = MFLOW_NONE; break; }
          if (this.procFlow == MFLOW_CONTINUE) { this.procFlow = MFLOW_NONE; }
          iv += (1 as i64);
        }
        break;
      }
      case NodeKind.Break: {
        this.procFlow = MFLOW_BREAK;
        break;
      }
      case NodeKind.Continue: {
        this.procFlow = MFLOW_CONTINUE;
        break;
      }
      default: {
        this.procFlow = MFLOW_ERROR;
        break;
      }
    }
  }

  private runProceduralMacro(macroNode: AstNode, callNode: AstNode): AstNode? {
    let body = macroNode.right;
    if (body == null) return null;

    let env: MacBinding? = null;
    let p = macroNode.firstChild;
    let a = callNode.firstChild;
    while (p != null) {
      let pn = p;
      if (pn.kind == NodeKind.Param) {
        let valExpr: AstNode? = null;
        if (a != null) {
          let an = a;
          if (an.kind == NodeKind.Prop) valExpr = an.right;
          else valExpr = an;
          a = an.next;
        } else {
          valExpr = pn.right;
        }
        if (valExpr != null && pn.nameLen > 0) {
          let mv = new MacVal();
          if (valExpr.kind == NodeKind.Int) {
            let v = valExpr.intVal64 if (valExpr.intVal64 != (0 as i64) || valExpr.intVal == 0) else (valExpr.intVal as i64);
            mv.setInt(v);
          } else if (valExpr.kind == NodeKind.Float) {
            mv.setFloat(valExpr.getFloatVal());
          } else if (valExpr.kind == NodeKind.Bool) {
            mv.setBool(valExpr.intVal != 0);
          } else if (valExpr.kind == NodeKind.Str) {
            mv.setStr(valExpr.namePtr, valExpr.nameLen);
          } else {
            mv.setAst(valExpr);
          }
          env = new MacBinding(pn.namePtr, pn.nameLen, mv, env);
        }
      }
      p = pn.next;
    }

    let savedSteps = this.procSteps;
    let savedFlow = this.procFlow;
    let savedRet = new MacVal();
    savedRet.copyFrom(this.procRet);
    let savedEnv = this.procEnv;

    this.procSteps = 0;
    this.procFlow = MFLOW_NONE;
    this.procRet.clear();
    this.procEnv = env;

    this.execMacroStmt(body, env);

    let flow = this.procFlow;
    let retV = new MacVal();
    retV.copyFrom(this.procRet);

    this.procSteps = savedSteps;
    this.procFlow = savedFlow;
    this.procRet.copyFrom(savedRet);
    this.procEnv = savedEnv;

    if (flow == MFLOW_ERROR) {
      emitMacroErrorCStr(callNode, "procedural macro evaluation failed or exceeded step budget" as u8*);
      return null;
    }
    if (flow == MFLOW_RETURN) {
      return this.macValToAst(retV, callNode.fileId, callNode.line, callNode.col);
    }
    return makeBlock(callNode.line, callNode.col);
  }

  private expandEinsumCall(callNode: AstNode, kernelMode: bool, depth: i32): AstNode? {
    let fileId = callNode.fileId;
    let ln = callNode.line;
    let cl = callNode.col;
    let specArg = callNode.firstChild;
    if (specArg == null) {
      emitMacroErrorCStr(callNode, "@einsum expects a subscript specification string as its first argument" as u8*);
      return makeInt(0, ln, cl);
    }
    let specPtrBuf: usize* = 0 as usize*;
    let specLenBuf: i32* = 0 as i32*;
    unsafe {
      specPtrBuf = alloc(8) as usize*;
      specLenBuf = alloc(4) as i32*;
    }
    if (!extractEinsumSpecString(this.prog, specArg, specPtrBuf, specLenBuf)) {
      emitMacroErrorCStr(specArg, "@einsum subscript specification must be a compile-time string literal" as u8*);
      return makeInt(0, ln, cl);
    }
    let specPtr: usize = 0;
    let specLen: i32 = 0;
    unsafe {
      specPtr = specPtrBuf[0];
      specLen = specLenBuf[0];
    }

    // Parse input arguments after the spec string.
    let MAX_IN: i32 = 4;
    let MAX_AX: i32 = 4;
    let MAX_IDX: i32 = 16;
    let argCount = 0;
    let argScan = specArg.next;
    while (argScan != null) {
      argCount += 1;
      argScan = argScan.next;
    }

    // Split spec into lhs (inputs) and optional rhs (output) around "->".
    let arrowPos = -1;
    let i = 0;
    unsafe {
      let sp = specPtr as u8*;
      while (i < specLen - 1) {
        if ((sp[i] as i32) == 45 && (sp[i + 1] as i32) == 62) {
          if (arrowPos >= 0) {
            emitMacroErrorCStr(specArg, "@einsum specification contains multiple '->' arrows" as u8*);
            return makeInt(0, ln, cl);
          }
          arrowPos = i;
          i += 2;
          continue;
        }
        i += 1;
      }
    }
    let lhsEnd = arrowPos if arrowPos >= 0 else specLen;
    let rhsStart = (arrowPos + 2) if arrowPos >= 0 else specLen;

    // Parse input index lists: inChars[t * MAX_AX + a], inRank[t].
    let inChars: i32* = 0 as i32*;
    let inRank: i32* = 0 as i32*;
    unsafe {
      inChars = alloc(64) as i32*;
      inRank = alloc(16) as i32*;
    }
    let numInputs = 1;
    unsafe {
      let k = 0;
      while (k < MAX_IN) { inRank[k] = 0; k += 1; }
      let sp = specPtr as u8*;
      let curT = 0;
      i = 0;
      while (i < lhsEnd) {
        let b = sp[i] as i32;
        if (isEinsumSpace(b)) { i += 1; continue; }
        if (b == 44) {
          curT += 1;
          numInputs += 1;
          if (numInputs > MAX_IN) {
            emitMacroErrorCStr(specArg, "@einsum supports at most 4 input operands" as u8*);
            return makeInt(0, ln, cl);
          }
          i += 1;
          continue;
        }
        if (!isEinsumLetter(b)) {
          emitMacroErrorCStr(specArg, "@einsum index must be an ASCII letter (a-z, A-Z)" as u8*);
          return makeInt(0, ln, cl);
        }
        let r = inRank[curT];
        if (r >= MAX_AX) {
          emitMacroErrorCStr(specArg, "@einsum operand rank exceeds supported maximum of 4" as u8*);
          return makeInt(0, ln, cl);
        }
        inChars[curT * MAX_AX + r] = b;
        inRank[curT] = r + 1;
        i += 1;
      }
    }

    // Validate arg count: either `numInputs` (allocating) or `numInputs + 1` (explicit dest).
    let hasDest = false;
    if (argCount == numInputs + 1) {
      hasDest = true;
    } else if (argCount != numInputs) {
      emitMacroErrorCStr(callNode, "@einsum argument count does not match number of subscript terms" as u8*);
      return makeInt(0, ln, cl);
    }

    // Collect unique index symbols and occurrence counts.
    let allChars: i32* = 0 as i32*;
    let allCounts: i32* = 0 as i32*;
    let allFirstT: i32* = 0 as i32*;
    let allFirstA: i32* = 0 as i32*;
    unsafe {
      allChars = alloc(64) as i32*;
      allCounts = alloc(64) as i32*;
      allFirstT = alloc(64) as i32*;
      allFirstA = alloc(64) as i32*;
    }
    let numAll = 0;
    unsafe {
      let t = 0;
      while (t < numInputs) {
        let a = 0;
        while (a < inRank[t]) {
          let ch = inChars[t * MAX_AX + a];
          let found = -1;
          let u = 0;
          while (u < numAll) {
            if (allChars[u] == ch) { found = u; break; }
            u += 1;
          }
          if (found >= 0) {
            allCounts[found] = allCounts[found] + 1;
          } else {
            if (numAll >= MAX_IDX) {
              emitMacroErrorCStr(specArg, "@einsum exceeds maximum of 16 unique indices" as u8*);
              return makeInt(0, ln, cl);
            }
            allChars[numAll] = ch;
            allCounts[numAll] = 1;
            allFirstT[numAll] = t;
            allFirstA[numAll] = a;
            numAll += 1;
          }
          a += 1;
        }
        t += 1;
      }
    }

    // Parse or infer output indices.
    let outChars: i32* = 0 as i32*;
    unsafe { outChars = alloc(16) as i32*; }
    let outRank = 0;
    unsafe {
      if (arrowPos >= 0) {
        let sp = specPtr as u8*;
        i = rhsStart;
        while (i < specLen) {
          let b = sp[i] as i32;
          if (isEinsumSpace(b)) { i += 1; continue; }
          if (!isEinsumLetter(b)) {
            emitMacroErrorCStr(specArg, "@einsum output index must be an ASCII letter (a-z, A-Z)" as u8*);
            return makeInt(0, ln, cl);
          }
          // Reject duplicate output index.
          let d = 0;
          while (d < outRank) {
            if (outChars[d] == b) {
              emitMacroErrorCStr(specArg, "@einsum output subscript contains duplicate index" as u8*);
              return makeInt(0, ln, cl);
            }
            d += 1;
          }
          // Reject output index missing from all inputs.
          let seen = false;
          let u = 0;
          while (u < numAll) {
            if (allChars[u] == b) { seen = true; break; }
            u += 1;
          }
          if (!seen) {
            let mb = new ByteBuffer(64);
            mb.writeString("@einsum output index '" as u8*);
            mb.writeByte(b);
            mb.writeString("' does not appear in any input" as u8*);
            emitMacroError(specArg, mb.toView());
            return makeInt(0, ln, cl);
          }
          if (outRank >= MAX_AX) {
            emitMacroErrorCStr(specArg, "@einsum output rank exceeds supported maximum of 4" as u8*);
            return makeInt(0, ln, cl);
          }
          outChars[outRank] = b;
          outRank += 1;
          i += 1;
        }
      } else {
        // Implicit mode: unique indices appearing exactly once, sorted alphabetically.
        let u = 0;
        while (u < numAll) {
          if (allCounts[u] == 1) {
            if (outRank >= MAX_AX) {
              emitMacroErrorCStr(specArg, "@einsum inferred output rank exceeds supported maximum of 4" as u8*);
              return makeInt(0, ln, cl);
            }
            outChars[outRank] = allChars[u];
            outRank += 1;
          }
          u += 1;
        }
        // Insertion sort output indices.
        let s = 1;
        while (s < outRank) {
          let key = outChars[s];
          let j = s - 1;
          while (j >= 0 && outChars[j] > key) {
            outChars[j + 1] = outChars[j];
            j -= 1;
          }
          outChars[j + 1] = key;
          s += 1;
        }
      }
    }

    // Partition indices into contracted indices (those not in outChars).
    let conChars: i32* = 0 as i32*;
    unsafe { conChars = alloc(64) as i32*; }
    let numCon = 0;
    unsafe {
      let u = 0;
      while (u < numAll) {
        let ch = allChars[u];
        let isOut = false;
        let o = 0;
        while (o < outRank) {
          if (outChars[o] == ch) { isOut = true; break; }
          o += 1;
        }
        if (!isOut) {
          conChars[numCon] = ch;
          numCon += 1;
        }
        u += 1;
      }
    }

    // Expand input operand AST expressions and bind to hygienic locals `__mac_N_inT`.
    let blk = makeBlock(ln, cl);
    blk.fileId = fileId;

    let inVarPtrs: usize* = 0 as usize*;
    let inVarLens: i32* = 0 as i32*;
    unsafe {
      inVarPtrs = alloc(64) as usize*;
      inVarLens = alloc(16) as i32*;
    }
    let curArg = specArg.next;
    let ti = 0;
    while (ti < numInputs && curArg != null) {
      let nextArg = curArg.next;
      let pref = makeDeriveIndexedName("ein_" as u8*, ti);
      let vName = this.freshLocalName(pref.data as usize, pref.len as i32);
      unsafe {
        inVarPtrs[ti] = vName.data as usize;
        inVarLens[ti] = vName.len as i32;
      }
      let expandedArg = this.expandExpr(curArg, depth + 1);
      if (expandedArg != null) expandedArg.next = null;
      appendChild(blk, makeDeriveLetNamed(vName, expandedArg if expandedArg != null else makeInt(0, ln, cl), null, fileId, ln, cl));
      curArg = nextArg;
      ti += 1;
    }

    // Create fresh loop var name and dimension var name for each unique index.
    let idxLoopPtrs: usize* = 0 as usize*;
    let idxLoopLens: i32* = 0 as i32*;
    let idxDimPtrs: usize* = 0 as usize*;
    let idxDimLens: i32* = 0 as i32*;
    unsafe {
      idxLoopPtrs = alloc(128) as usize*;
      idxLoopLens = alloc(64) as i32*;
      idxDimPtrs = alloc(128) as usize*;
      idxDimLens = alloc(64) as i32*;
    }
    let ui = 0;
    while (ui < numAll) {
      let ch = 0;
      let ft = 0;
      let fa = 0;
      unsafe {
        ch = allChars[ui];
        ft = allFirstT[ui];
        fa = allFirstA[ui];
      }
      let lPref = buildEinsumStrFromSingleByte(ch);
      let lvName = this.freshLocalName(lPref.data as usize, 1);
      let dPref = makeDeriveIndexedName("ed_" as u8*, ui);
      let dvName = this.freshLocalName(dPref.data as usize, dPref.len as i32);
      let inNm = String.new(0, 0);
      unsafe {
        idxLoopPtrs[ui] = lvName.data as usize;
        idxLoopLens[ui] = lvName.len as i32;
        idxDimPtrs[ui] = dvName.data as usize;
        idxDimLens[ui] = dvName.len as i32;
        inNm = String.new(inVarPtrs[ft], inVarLens[ft] as isize);
      }
      appendChild(blk, makeDeriveLetNamed(dvName, macMakeTensorShapeField(inNm, fa, fileId, ln, cl), null, fileId, ln, cl));
      ui += 1;
    }

    // Find slot for each output index and contracted index.
    let outSlots: i32* = 0 as i32*;
    let conSlots: i32* = 0 as i32*;
    unsafe {
      outSlots = alloc(16) as i32*;
      conSlots = alloc(64) as i32*;
    }
    unsafe {
      let o = 0;
      while (o < outRank) {
        let ch = outChars[o];
        let u = 0;
        while (u < numAll) {
          if (allChars[u] == ch) { outSlots[o] = u; break; }
          u += 1;
        }
        o += 1;
      }
      let c = 0;
      while (c < numCon) {
        let ch = conChars[c];
        let u = 0;
        while (u < numAll) {
          if (allChars[u] == ch) { conSlots[c] = u; break; }
          u += 1;
        }
        c += 1;
      }
    }

    // Case 1: Scalar output (rank 0) — no allocation, returns f64!
    if (outRank == 0) {
      let accName = this.freshLocalName("acc" as usize, 3);
      appendChild(blk, makeDeriveLetNamed(accName, macMakeFloatNode(0.0, fileId, ln, cl), null, fileId, ln, cl));
      let prod = this.buildEinsumInputElem(0, inVarPtrs, inVarLens, inRank, inChars, MAX_AX, allChars, numAll, idxLoopPtrs, idxLoopLens, fileId, ln, cl);
      let pIdx = 1;
      while (pIdx < numInputs) {
        let nextE = this.buildEinsumInputElem(pIdx, inVarPtrs, inVarLens, inRank, inChars, MAX_AX, allChars, numAll, idxLoopPtrs, idxLoopLens, fileId, ln, cl);
        prod = makeDeriveBin(TK_STAR, prod, nextE, fileId, ln, cl);
        pIdx += 1;
      }
      let unsafeInner = makeBlock(ln, cl);
      unsafeInner.fileId = fileId;
      unsafeInner.op = BLOCK_FLAG_UNSAFE;
      appendChild(
        unsafeInner,
        makeDeriveAssignStmt(
          makeDeriveNamedIdent(accName, fileId, ln, cl),
          makeDeriveBin(TK_PLUS, makeDeriveNamedIdent(accName, fileId, ln, cl), prod, fileId, ln, cl),
          fileId,
          ln,
          cl
        )
      );
      let body: AstNode = unsafeInner;
      let ci = numCon - 1;
      while (ci >= 0) {
        let slot = 0;
        let lvNm = String.new(0, 0);
        let dvNm = String.new(0, 0);
        unsafe {
          slot = conSlots[ci];
          lvNm = String.new(idxLoopPtrs[slot], idxLoopLens[slot] as isize);
          dvNm = String.new(idxDimPtrs[slot], idxDimLens[slot] as isize);
        }
        let loopBlk = makeBlock(ln, cl);
        loopBlk.fileId = fileId;
        appendChild(loopBlk, body);
        body = macMakeForRange(
          lvNm,
          makeInt(0, ln, cl),
          makeDeriveNamedIdent(dvNm, fileId, ln, cl),
          makeInt(1, ln, cl),
          loopBlk,
          fileId,
          ln,
          cl
        );
        ci -= 1;
      }
      appendChild(blk, body);
      if (hasDest && curArg != null) {
        let destExpr = this.expandExpr(curArg, depth + 1);
        if (destExpr != null) {
          let dstName = this.freshLocalName("eout" as usize, 4);
          appendChild(blk, makeDeriveLetNamed(dstName, destExpr, null, fileId, ln, cl));
          appendChild(
            blk,
            makeDeriveAssignStmt(
              macMakeMemberExpr(makeDeriveNamedIdent(dstName, fileId, ln, cl), "scalarVal" as usize, 9, fileId, ln, cl),
              makeDeriveNamedIdent(accName, fileId, ln, cl),
              fileId,
              ln,
              cl
            )
          );
          appendChild(blk, makeDeriveNamedIdent(dstName, fileId, ln, cl));
          return blk;
        }
      }
      appendChild(blk, makeDeriveNamedIdent(accName, fileId, ln, cl));
      return blk;
    }

    // Bind or allocate output Tensor `outVarName`.
    let outVarName = this.freshLocalName("eout" as usize, 4);
    if (hasDest && curArg != null) {
      let expandedDest = this.expandExpr(curArg, depth + 1);
      if (expandedDest != null) expandedDest.next = null;
      appendChild(blk, makeDeriveLetNamed(outVarName, expandedDest if expandedDest != null else makeInt(0, ln, cl), null, fileId, ln, cl));
      // Zero destination buffer before accumulating.
      let numelName = this.freshLocalName("enum" as usize, 4);
      let numelExpr: AstNode = makeInt(1, ln, cl);
      let o = 0;
      while (o < outRank) {
        numelExpr = makeDeriveBin(TK_STAR, numelExpr, macMakeTensorShapeField(outVarName, o, fileId, ln, cl), fileId, ln, cl);
        o += 1;
      }
      appendChild(blk, makeDeriveLetNamed(numelName, numelExpr, null, fileId, ln, cl));
      let ziName = this.freshLocalName("ez" as usize, 2);
      let zUnsafe = makeBlock(ln, cl);
      zUnsafe.fileId = fileId;
      zUnsafe.op = BLOCK_FLAG_UNSAFE;
      appendChild(
        zUnsafe,
        makeDeriveAssignStmt(
          macMakeIndexExpr(
            macMakeMemberExpr(makeDeriveNamedIdent(outVarName, fileId, ln, cl), "data" as usize, 4, fileId, ln, cl),
            makeDeriveNamedIdent(ziName, fileId, ln, cl),
            fileId,
            ln,
            cl
          ),
          macMakeFloatNode(0.0, fileId, ln, cl),
          fileId,
          ln,
          cl
        )
      );
      appendChild(
        blk,
        macMakeForRange(ziName, makeInt(0, ln, cl), makeDeriveNamedIdent(numelName, fileId, ln, cl), makeInt(1, ln, cl), zUnsafe, fileId, ln, cl)
      );
    } else {
      let zCall = makeCall(makeIdent("tensorZeros" as usize, 11, ln, cl), ln, cl);
      zCall.fileId = fileId;
      appendChild(zCall, makeInt(outRank, ln, cl));
      let o = 0;
      while (o < 4) {
        if (o < outRank) {
          let dvNm = String.new(0, 0);
          unsafe {
            let slot = outSlots[o];
            dvNm = String.new(idxDimPtrs[slot], idxDimLens[slot] as isize);
          }
          appendChild(zCall, makeDeriveNamedIdent(dvNm, fileId, ln, cl));
        } else {
          appendChild(zCall, makeInt(1, ln, cl));
        }
        o += 1;
      }
      appendChild(blk, makeDeriveLetNamed(outVarName, zCall, null, fileId, ln, cl));
    }

    // Fast path: 2D matmul-like contraction (e.g., "ij,jk->ik", "ij,kj->ik", "ji,jk->ik", "ji,kj->ik")
    // Emit cache-friendly tiled CPU loops (ii/kk/jj with TILE=32 and hoisted scalar aVal)!
    let r0 = 0;
    let r1 = 0;
    unsafe { r0 = inRank[0]; r1 = inRank[1]; }
    if (!kernelMode && numInputs == 2 && outRank == 2 && numCon == 1 && r0 == 2 && r1 == 2) {
      let sI = 0;
      let sJ = 0;
      let sK = 0;
      let lI = String.new(0, 0);
      let lJ = String.new(0, 0);
      let lK = String.new(0, 0);
      let dI = String.new(0, 0);
      let dJ = String.new(0, 0);
      let dK = String.new(0, 0);
      unsafe {
        sI = outSlots[0];
        sJ = outSlots[1];
        sK = conSlots[0];
        lI = String.new(idxLoopPtrs[sI], idxLoopLens[sI] as isize);
        lJ = String.new(idxLoopPtrs[sJ], idxLoopLens[sJ] as isize);
        lK = String.new(idxLoopPtrs[sK], idxLoopLens[sK] as isize);
        dI = String.new(idxDimPtrs[sI], idxDimLens[sI] as isize);
        dJ = String.new(idxDimPtrs[sJ], idxDimLens[sJ] as isize);
        dK = String.new(idxDimPtrs[sK], idxDimLens[sK] as isize);
      }
      let tileVar = this.freshLocalName("tile" as usize, 4);
      appendChild(blk, makeDeriveLetNamed(tileVar, makeInt(EINSUM_TILE_SIZE, ln, cl), null, fileId, ln, cl));
      let iiVar = this.freshLocalName("ii" as usize, 2);
      let kkVar = this.freshLocalName("kk" as usize, 2);
      let jjVar = this.freshLocalName("jj" as usize, 2);
      let iEndVar = this.freshLocalName("ie" as usize, 2);
      let kEndVar = this.freshLocalName("ke" as usize, 2);
      let jEndVar = this.freshLocalName("je" as usize, 2);
      let aValVar = this.freshLocalName("av" as usize, 2);

      let innerJBody = makeBlock(ln, cl);
      innerJBody.fileId = fileId;
      let uJ = makeBlock(ln, cl);
      uJ.fileId = fileId;
      uJ.op = BLOCK_FLAG_UNSAFE;
      let outEl1 = this.buildEinsumOutElem(outVarName, outRank, outSlots, idxLoopPtrs, idxLoopLens, fileId, ln, cl);
      let outEl2 = this.buildEinsumOutElem(outVarName, outRank, outSlots, idxLoopPtrs, idxLoopLens, fileId, ln, cl);
      let in1El = this.buildEinsumInputElem(1, inVarPtrs, inVarLens, inRank, inChars, MAX_AX, allChars, numAll, idxLoopPtrs, idxLoopLens, fileId, ln, cl);
      appendChild(
        uJ,
        makeDeriveAssignStmt(
          outEl1,
          makeDeriveBin(
            TK_PLUS,
            outEl2,
            makeDeriveBin(TK_STAR, makeDeriveNamedIdent(aValVar, fileId, ln, cl), in1El, fileId, ln, cl),
            fileId,
            ln,
            cl
          ),
          fileId,
          ln,
          cl
        )
      );
      appendChild(innerJBody, uJ);

      let innerKBody = makeBlock(ln, cl);
      innerKBody.fileId = fileId;
      let uA = makeBlock(ln, cl);
      uA.fileId = fileId;
      uA.op = BLOCK_FLAG_UNSAFE;
      let in0El = this.buildEinsumInputElem(0, inVarPtrs, inVarLens, inRank, inChars, MAX_AX, allChars, numAll, idxLoopPtrs, idxLoopLens, fileId, ln, cl);
      appendChild(innerKBody, makeDeriveLetNamed(aValVar, macMakeFloatNode(0.0, fileId, ln, cl), null, fileId, ln, cl));
      appendChild(uA, makeDeriveAssignStmt(makeDeriveNamedIdent(aValVar, fileId, ln, cl), in0El, fileId, ln, cl));
      appendChild(innerKBody, uA);
      appendChild(
        innerKBody,
        macMakeForRange(lJ, makeDeriveNamedIdent(jjVar, fileId, ln, cl), makeDeriveNamedIdent(jEndVar, fileId, ln, cl), makeInt(1, ln, cl), innerJBody, fileId, ln, cl)
      );

      let innerIBody = makeBlock(ln, cl);
      innerIBody.fileId = fileId;
      appendChild(
        innerIBody,
        macMakeForRange(lK, makeDeriveNamedIdent(kkVar, fileId, ln, cl), makeDeriveNamedIdent(kEndVar, fileId, ln, cl), makeInt(1, ln, cl), innerKBody, fileId, ln, cl)
      );

      let jjBody = makeBlock(ln, cl);
      jjBody.fileId = fileId;
      appendChild(
        jjBody,
        makeDeriveLetNamed(
          jEndVar,
          macMakeClampedEndExpr(jjVar, tileVar, dJ, fileId, ln, cl),
          null,
          fileId,
          ln,
          cl
        )
      );
      appendChild(
        jjBody,
        macMakeForRange(lI, makeDeriveNamedIdent(iiVar, fileId, ln, cl), makeDeriveNamedIdent(iEndVar, fileId, ln, cl), makeInt(1, ln, cl), innerIBody, fileId, ln, cl)
      );

      let kkBody = makeBlock(ln, cl);
      kkBody.fileId = fileId;
      appendChild(
        kkBody,
        makeDeriveLetNamed(
          kEndVar,
          macMakeClampedEndExpr(kkVar, tileVar, dK, fileId, ln, cl),
          null,
          fileId,
          ln,
          cl
        )
      );
      appendChild(
        kkBody,
        macMakeForRange(jjVar, makeInt(0, ln, cl), makeDeriveNamedIdent(dJ, fileId, ln, cl), makeDeriveNamedIdent(tileVar, fileId, ln, cl), jjBody, fileId, ln, cl)
      );

      let iiBody = makeBlock(ln, cl);
      iiBody.fileId = fileId;
      appendChild(
        iiBody,
        makeDeriveLetNamed(
          iEndVar,
          macMakeClampedEndExpr(iiVar, tileVar, dI, fileId, ln, cl),
          null,
          fileId,
          ln,
          cl
        )
      );
      appendChild(
        iiBody,
        macMakeForRange(kkVar, makeInt(0, ln, cl), makeDeriveNamedIdent(dK, fileId, ln, cl), makeDeriveNamedIdent(tileVar, fileId, ln, cl), kkBody, fileId, ln, cl)
      );

      appendChild(
        blk,
        macMakeForRange(iiVar, makeInt(0, ln, cl), makeDeriveNamedIdent(dI, fileId, ln, cl), makeDeriveNamedIdent(tileVar, fileId, ln, cl), iiBody, fileId, ln, cl)
      );
      appendChild(blk, makeDeriveNamedIdent(outVarName, fileId, ln, cl));
      return blk;
    }

    // General loop form (also GPU/kernel-compatible flat outer-output, inner-contraction form):
    let accName = this.freshLocalName("acc" as usize, 3);
    let prod = this.buildEinsumInputElem(0, inVarPtrs, inVarLens, inRank, inChars, MAX_AX, allChars, numAll, idxLoopPtrs, idxLoopLens, fileId, ln, cl);
    let pIdx = 1;
    while (pIdx < numInputs) {
      let ne = this.buildEinsumInputElem(pIdx, inVarPtrs, inVarLens, inRank, inChars, MAX_AX, allChars, numAll, idxLoopPtrs, idxLoopLens, fileId, ln, cl);
      prod = makeDeriveBin(TK_STAR, prod, ne, fileId, ln, cl);
      pIdx += 1;
    }
    let innerAccumUnsafe = makeBlock(ln, cl);
    innerAccumUnsafe.fileId = fileId;
    innerAccumUnsafe.op = BLOCK_FLAG_UNSAFE;
    appendChild(
      innerAccumUnsafe,
      makeDeriveAssignStmt(
        makeDeriveNamedIdent(accName, fileId, ln, cl),
        makeDeriveBin(TK_PLUS, makeDeriveNamedIdent(accName, fileId, ln, cl), prod, fileId, ln, cl),
        fileId,
        ln,
        cl
      )
    );
    let conLoop: AstNode = innerAccumUnsafe;
    let ci = numCon - 1;
    while (ci >= 0) {
      let lvNm = String.new(0, 0);
      let dvNm = String.new(0, 0);
      unsafe {
        let slot = conSlots[ci];
        lvNm = String.new(idxLoopPtrs[slot], idxLoopLens[slot] as isize);
        dvNm = String.new(idxDimPtrs[slot], idxDimLens[slot] as isize);
      }
      let lb = makeBlock(ln, cl);
      lb.fileId = fileId;
      appendChild(lb, conLoop);
      conLoop = macMakeForRange(lvNm, makeInt(0, ln, cl), makeDeriveNamedIdent(dvNm, fileId, ln, cl), makeInt(1, ln, cl), lb, fileId, ln, cl);
      ci -= 1;
    }

    let outInnerBlk = makeBlock(ln, cl);
    outInnerBlk.fileId = fileId;
    appendChild(outInnerBlk, makeDeriveLetNamed(accName, macMakeFloatNode(0.0, fileId, ln, cl), null, fileId, ln, cl));
    appendChild(outInnerBlk, conLoop);
    let storeUnsafe = makeBlock(ln, cl);
    storeUnsafe.fileId = fileId;
    storeUnsafe.op = BLOCK_FLAG_UNSAFE;
    let outElStore = this.buildEinsumOutElem(outVarName, outRank, outSlots, idxLoopPtrs, idxLoopLens, fileId, ln, cl);
    appendChild(storeUnsafe, makeDeriveAssignStmt(outElStore, makeDeriveNamedIdent(accName, fileId, ln, cl), fileId, ln, cl));
    appendChild(outInnerBlk, storeUnsafe);

    let outLoop: AstNode = outInnerBlk;
    let oi = outRank - 1;
    while (oi >= 0) {
      let lvNm = String.new(0, 0);
      let dvNm = String.new(0, 0);
      unsafe {
        let slot = outSlots[oi];
        lvNm = String.new(idxLoopPtrs[slot], idxLoopLens[slot] as isize);
        dvNm = String.new(idxDimPtrs[slot], idxDimLens[slot] as isize);
      }
      let lb = makeBlock(ln, cl);
      lb.fileId = fileId;
      appendChild(lb, outLoop);
      outLoop = macMakeForRange(lvNm, makeInt(0, ln, cl), makeDeriveNamedIdent(dvNm, fileId, ln, cl), makeInt(1, ln, cl), lb, fileId, ln, cl);
      oi -= 1;
    }

    appendChild(blk, outLoop);
    appendChild(blk, makeDeriveNamedIdent(outVarName, fileId, ln, cl));
    return blk;
  }

  private buildEinsumInputElem(
    tIdx: i32,
    inVarPtrs: usize*,
    inVarLens: i32*,
    inRank: i32*,
    inChars: i32*,
    maxAx: i32,
    allChars: i32*,
    numAll: i32,
    idxLoopPtrs: usize*,
    idxLoopLens: i32*,
    fileId: i32,
    ln: i32,
    cl: i32
  ): AstNode {
    let rank = 0;
    let inName = String.new(0, 0);
    unsafe {
      rank = inRank[tIdx];
      inName = String.new(inVarPtrs[tIdx], inVarLens[tIdx] as isize);
    }
    if (rank == 0) {
      return macMakeMemberExpr(makeDeriveNamedIdent(inName, fileId, ln, cl), "scalarVal" as usize, 9, fileId, ln, cl);
    }
    let dataMem = macMakeMemberExpr(makeDeriveNamedIdent(inName, fileId, ln, cl), "data" as usize, 4, fileId, ln, cl);
    let offsetExpr: AstNode? = null;
    let a = 0;
    while (a < rank) {
      let lvNm = String.new(0, 0);
      unsafe {
        let ch = inChars[tIdx * maxAx + a];
        let slot = 0;
        let u = 0;
        while (u < numAll) {
          if (allChars[u] == ch) { slot = u; break; }
          u += 1;
        }
        lvNm = String.new(idxLoopPtrs[slot], idxLoopLens[slot] as isize);
      }
      let term = makeDeriveBin(
        TK_STAR,
        makeDeriveNamedIdent(lvNm, fileId, ln, cl),
        macMakeTensorStrideField(inName, a, fileId, ln, cl),
        fileId,
        ln,
        cl
      );
      if (offsetExpr == null) offsetExpr = term;
      else offsetExpr = makeDeriveBin(TK_PLUS, offsetExpr, term, fileId, ln, cl);
      a += 1;
    }
    return macMakeIndexExpr(dataMem, offsetExpr if offsetExpr != null else makeInt(0, ln, cl), fileId, ln, cl);
  }

  private buildEinsumOutElem(
    outVarName: String,
    outRank: i32,
    outSlots: i32*,
    idxLoopPtrs: usize*,
    idxLoopLens: i32*,
    fileId: i32,
    ln: i32,
    cl: i32
  ): AstNode {
    let dataMem = macMakeMemberExpr(makeDeriveNamedIdent(outVarName, fileId, ln, cl), "data" as usize, 4, fileId, ln, cl);
    let offExpr: AstNode? = null;
    let o = 0;
    while (o < outRank) {
      let lvNm = String.new(0, 0);
      unsafe {
        let slot = outSlots[o];
        lvNm = String.new(idxLoopPtrs[slot], idxLoopLens[slot] as isize);
      }
      let term = makeDeriveBin(
        TK_STAR,
        makeDeriveNamedIdent(lvNm, fileId, ln, cl),
        macMakeTensorStrideField(outVarName, o, fileId, ln, cl),
        fileId,
        ln,
        cl
      );
      if (offExpr == null) offExpr = term;
      else offExpr = makeDeriveBin(TK_PLUS, offExpr, term, fileId, ln, cl);
      o += 1;
    }
    return macMakeIndexExpr(dataMem, offExpr if offExpr != null else makeInt(0, ln, cl), fileId, ln, cl);
  }

  private expandCallArgs(callNode: AstNode, depth: i32): void {
    let prev: AstNode? = null;
    let cur = callNode.firstChild;
    while (cur != null) {
      let cn = cur;
      let nxt = cn.next;
      cn.next = null;
      let repl: AstNode? = cn;
      if (cn.kind == NodeKind.Prop) {
        let cr = cn.right;
        if (cr != null) cn.right = this.expandExpr(cr, depth);
      } else {
        repl = this.expandExpr(cn, depth);
      }
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) callNode.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      } else {
        if (prev == null) callNode.firstChild = nxt;
        else prev.next = nxt;
      }
      cur = nxt;
    }
  }

  private buildCallBindings(macroNode: AstNode, callNode: AstNode): MacroBinding? {
    let head: MacroBinding? = null;
    let p = macroNode.firstChild;
    let a = callNode.firstChild;
    while (p != null) {
      let pn = p;
      if (pn.kind == NodeKind.Param) {
        let valExpr: AstNode? = null;
        if (a != null) {
          let an = a;
          if (an.kind == NodeKind.Prop) valExpr = an.right;
          else valExpr = an;
          a = an.next;
        } else {
          let pr = pn.right;
          if (pr != null) valExpr = pr;
        }
        if (valExpr != null && pn.nameLen > 0) {
          head = this.pushSubst(head, pn.namePtr, pn.nameLen, valExpr);
        }
      }
      p = pn.next;
    }
    return head;
  }

  private expandMacroCallExpr(callNode: AstNode, macroNode: AstNode, depth: i32): AstNode? {
    if (depth > MAX_MACRO_DEPTH) return callNode;
    this.expandCallArgs(callNode, depth + 1);

    let tmpl: AstNode? = null;
    if (isProceduralMacroBody(macroNode.right)) {
      let produced = this.runProceduralMacro(macroNode, callNode);
      if (produced == null) return newNode(NodeKind.Block, callNode.line, callNode.col);
      if (produced.kind != NodeKind.Block) return this.expandExpr(produced, depth + 1);
      let pBlk: AstNode = produced;
      let pfc = pBlk.firstChild;
      if (pfc == null) return newNode(NodeKind.Block, callNode.line, callNode.col);
      if (pfc.next == null) {
        let pfcl = pfc.left;
        if ((pfc.kind == NodeKind.ExprStmt || pfc.kind == NodeKind.Return) && pfcl != null) {
          return this.expandExpr(pfcl, depth + 1);
        }
      }
      // Unwrap trailing ExprStmt into value expression for expression position.
      let pPrev: AstNode? = null;
      let pCur = pBlk.firstChild;
      while (pCur != null) {
        let pcn = pCur;
        if (pcn.next == null) {
          let inner = pcn.left;
          if (pcn.kind == NodeKind.ExprStmt && inner != null) {
            inner.next = null;
            if (pPrev == null) pBlk.firstChild = inner;
            else pPrev.next = inner;
          }
          break;
        }
        pPrev = pcn;
        pCur = pcn.next;
      }
      return this.expandExpr(pBlk, depth + 1);
    }

    let bindings = this.buildCallBindings(macroNode, callNode);

    let tmpl = unwrapMacroTemplate(macroNode.right);
    if (tmpl == null) {
      return newNode(NodeKind.Block, callNode.line, callNode.col);
    }
    if (tmpl.kind != NodeKind.Block) {
      let cloned = this.cloneAstMacroSubst(tmpl, bindings, 0);
      return this.expandExpr(cloned, depth + 1);
    }

    let fc = tmpl.firstChild;
    if (fc == null) {
      return newNode(NodeKind.Block, callNode.line, callNode.col);
    }
    if (fc.next == null) {
      let fcl = fc.left;
      if ((fc.kind == NodeKind.ExprStmt || fc.kind == NodeKind.Return) && fcl != null) {
        let cloned = this.cloneAstMacroSubst(fcl, bindings, 0);
        return this.expandExpr(cloned, depth + 1);
      }
    }

    // Multi-statement quote block in expression context: clone as a Block and unwrap
    // the trailing ExprStmt into a value expression for checkExpr / emitExpr.
    let clonedBlk = this.cloneAstMacroSubst(tmpl, bindings, 0);
    if (clonedBlk == null) return newNode(NodeKind.Block, callNode.line, callNode.col);
    let prev: AstNode? = null;
    let cur = clonedBlk.firstChild;
    while (cur != null) {
      let cn = cur;
      if (cn.next == null) {
        let inner = cn.left;
        if (cn.kind == NodeKind.ExprStmt && inner != null) {
          inner.next = null;
          if (prev == null) clonedBlk.firstChild = inner;
          else prev.next = inner;
        }
        break;
      }
      prev = cn;
      cur = cn.next;
    }
    return this.expandExpr(clonedBlk, depth + 1);
  }

  private expandMacroCallStmt(stmtNode: AstNode, callNode: AstNode, macroNode: AstNode, depth: i32): AstNode? {
    if (depth > MAX_MACRO_DEPTH) return stmtNode;
    this.expandCallArgs(callNode, depth + 1);

    if (isProceduralMacroBody(macroNode.right)) {
      let produced = this.runProceduralMacro(macroNode, callNode);
      if (produced == null) return newNode(NodeKind.Block, stmtNode.line, stmtNode.col);
      if (produced.kind != NodeKind.Block) {
        if (isStmtKind(produced.kind)) return this.expandStmt(produced, depth + 1);
        let es = newNode(NodeKind.ExprStmt, stmtNode.line, stmtNode.col);
        es.left = produced;
        return this.expandStmt(es, depth + 1);
      }
      let pfc = produced.firstChild;
      if (pfc != null && pfc.next == null && pfc.kind == NodeKind.ExprStmt) {
        return this.expandStmt(pfc, depth + 1);
      }
      return this.expandStmt(produced, depth + 1);
    }

    let bindings = this.buildCallBindings(macroNode, callNode);

    let tmpl = unwrapMacroTemplate(macroNode.right);
    if (tmpl == null) {
      return newNode(NodeKind.Block, stmtNode.line, stmtNode.col);
    }
    if (tmpl.kind != NodeKind.Block) {
      let cloned = this.cloneAstMacroSubst(tmpl, bindings, 0);
      let es = newNode(NodeKind.ExprStmt, stmtNode.line, stmtNode.col);
      es.left = cloned;
      return this.expandStmt(es, depth + 1);
    }

    let fc = tmpl.firstChild;
    if (fc != null && fc.next == null && fc.kind == NodeKind.ExprStmt) {
      let clonedEs = this.cloneAstMacroSubst(fc, bindings, 0);
      return this.expandStmt(clonedEs, depth + 1);
    }

    let clonedBlk = this.cloneAstMacroSubst(tmpl, bindings, 0);
    return this.expandStmt(clonedBlk, depth + 1);
  }

  private expandChildExprList(parent: AstNode, depth: i32): void {
    let prev: AstNode? = null;
    let cur = parent.firstChild;
    while (cur != null) {
      let cn = cur;
      let nxt = cn.next;
      cn.next = null;
      let repl: AstNode? = cn;
      if (cn.kind == NodeKind.Prop) {
        let cr = cn.right;
        if (cr != null) cn.right = this.expandExpr(cr, depth);
      } else {
        repl = this.expandExpr(cn, depth);
      }
      if (repl != null) {
        repl.next = nxt;
        if (prev == null) parent.firstChild = repl;
        else prev.next = repl;
        prev = repl;
      } else {
        if (prev == null) parent.firstChild = nxt;
        else prev.next = nxt;
      }
      cur = nxt;
    }
  }

  private expandExpr(expr: AstNode?, depth: i32): AstNode? {
    if (expr == null || depth > MAX_MACRO_DEPTH) return expr;
    let n = expr;
    let k = n.kind;

    if (k == NodeKind.Call) {
      let nl = n.left;
      if (nl != null && nl.kind == NodeKind.Ident && nl.nameLen > 0) {
        let cName = nl.nameView();
        // Built-in `@einsum` / `@einsum_tiled` / `@einsum_kernel` expansion.
        if (n.op == 2) {
          if (macStrIsBuiltinCallName(cName, "einsum" as u8*) || macStrIsBuiltinCallName(cName, "einsum_tiled" as u8*)) {
            return this.expandEinsumCall(n, false, depth);
          }
          if (macStrIsBuiltinCallName(cName, "einsum_kernel" as u8*)) {
            return this.expandEinsumCall(n, true, depth);
          }
        }
        // Built-in compile-time type metadata queries (`typeOf<T>()`, `rankOf<T>()`, `shapeOf<T>()`, `unitOf<T>()`).
        let metaRepl = evalTypeMetaQueryCall(n);
        if (metaRepl != null) {
          return metaRepl;
        }
      }
      // Handle postfix-applied `@einsum(...)` lowered as `Call(Call(op=2, Ident("einsum")), args...)`.
      if (nl != null && nl.kind == NodeKind.Call && nl.op == 2 && nl.firstChild == null && nl.left != null && nl.left.kind == NodeKind.Ident) {
        let innerName = nl.left.nameView();
        if (macStrIsBuiltinCallName(innerName, "einsum" as u8*) || macStrIsBuiltinCallName(innerName, "einsum_tiled" as u8*)) {
          return this.expandEinsumCall(n, false, depth);
        }
        if (macStrIsBuiltinCallName(innerName, "einsum_kernel" as u8*)) {
          return this.expandEinsumCall(n, true, depth);
        }
      }
      let macroNode = this.findMacroForCall(n);
      if (macroNode != null) {
        return this.expandMacroCallExpr(n, macroNode, depth);
      }
      if (nl != null) n.left = this.expandExpr(nl, depth);
      this.expandCallArgs(n, depth);
      return n;
    }

    if (k == NodeKind.Block) {
      let prev: AstNode? = null;
      let cur = n.firstChild;
      while (cur != null) {
        let cn = cur;
        let nxt = cn.next;
        cn.next = null;
        let repl: AstNode? = cn;
        if (nxt == null && !isStmtKind(cn.kind)) {
          repl = this.expandExpr(cn, depth);
        } else {
          repl = this.expandStmt(cn, depth);
        }
        if (repl != null) {
          repl.next = nxt;
          if (prev == null) n.firstChild = repl;
          else prev.next = repl;
          prev = repl;
        } else {
          if (prev == null) n.firstChild = nxt;
          else prev.next = nxt;
        }
        cur = nxt;
      }
      return n;
    }

    if (
      k == NodeKind.Unary ||
      k == NodeKind.Member ||
      k == NodeKind.OptMember ||
      k == NodeKind.Cast ||
      k == NodeKind.Is ||
      k == NodeKind.Spread ||
      k == NodeKind.PathRec ||
      k == NodeKind.PathInv
    ) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      return n;
    }

    if (k == NodeKind.Binary || k == NodeKind.Assign || k == NodeKind.Index || k == NodeKind.Coalesce || k == NodeKind.Range) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let nr = n.right;
      if (nr != null) n.right = this.expandExpr(nr, depth);
      return n;
    }

    if (k == NodeKind.Ternary || k == NodeKind.Slice) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let nr = n.right;
      if (nr != null) n.right = this.expandExpr(nr, depth);
      let ex = n.extra;
      if (ex != null) n.extra = this.expandExpr(ex, depth);
      return n;
    }

    if (k == NodeKind.ArrayLit || k == NodeKind.RecordLit || k == NodeKind.NewExpr) {
      let nl = n.left;
      if (k == NodeKind.RecordLit && nl != null) n.left = this.expandExpr(nl, depth);
      this.expandChildExprList(n, depth);
      return n;
    }

    if (k == NodeKind.Lambda) {
      let nr = n.right;
      if (nr != null) {
        if (nr.kind == NodeKind.Block) {
          n.right = this.expandStmt(nr, depth);
        } else {
          n.right = this.expandExpr(nr, depth);
        }
      }
      return n;
    }

    if (k == NodeKind.Try) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let nr = n.right;
      if (nr != null) {
        if (n.op == 1) n.right = this.expandStmt(nr, depth);
        else n.right = this.expandExpr(nr, depth);
      }
      return n;
    }

    if (k == NodeKind.Match) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let arm = n.firstChild;
      while (arm != null) {
        let an = arm;
        let aex = an.extra;
        if (aex != null) an.extra = this.expandExpr(aex, depth);
        let ar = an.right;
        if (ar != null) an.right = this.expandStmt(ar, depth);
        arm = an.next;
      }
      return n;
    }

    if (k == NodeKind.Comp) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let nr = n.right;
      if (nr != null) n.right = this.expandExpr(nr, depth);
      let ex = n.extra;
      if (ex != null) n.extra = this.expandExpr(ex, depth);
      return n;
    }

    if (k == NodeKind.Query) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let nr = n.right;
      if (nr != null) n.right = this.expandExpr(nr, depth);
      let qc = n.firstChild;
      while (qc != null) {
        let qn = qc;
        let ql = qn.left;
        if (ql != null) qn.left = this.expandExpr(ql, depth);
        let qr = qn.right;
        if (qr != null) qn.right = this.expandExpr(qr, depth);
        qc = qn.next;
      }
      return n;
    }

    return n;
  }

  private expandStmt(stmt: AstNode?, depth: i32): AstNode? {
    if (stmt == null || depth > MAX_MACRO_DEPTH) return stmt;
    let n = stmt;
    let k = n.kind;

    if (k == NodeKind.Block) {
      let prev: AstNode? = null;
      let cur = n.firstChild;
      while (cur != null) {
        let nxt = cur.next;
        cur.next = null;
        let repl = this.expandStmt(cur, depth);
        if (repl != null) {
          repl.next = nxt;
          if (prev == null) n.firstChild = repl;
          else prev.next = repl;
          prev = repl;
        } else {
          if (prev == null) n.firstChild = nxt;
          else prev.next = nxt;
        }
        cur = nxt;
      }
      return n;
    }

    if (k == NodeKind.ExprStmt) {
      let nl = n.left;
      if (nl != null) {
        if (nl.kind == NodeKind.Call && nl.op == 2 && nl.left != null && nl.left.kind == NodeKind.Ident) {
          let cName = nl.left.nameView();
          if (macStrIsBuiltinCallName(cName, "einsum" as u8*) || macStrIsBuiltinCallName(cName, "einsum_tiled" as u8*)) {
            return this.expandEinsumCall(nl, false, depth);
          }
          if (macStrIsBuiltinCallName(cName, "einsum_kernel" as u8*)) {
            return this.expandEinsumCall(nl, true, depth);
          }
        }
        if (nl.kind == NodeKind.Call && nl.left != null && nl.left.kind == NodeKind.Call && nl.left.op == 2 && nl.left.firstChild == null && nl.left.left != null && nl.left.left.kind == NodeKind.Ident) {
          let innerName = nl.left.left.nameView();
          if (macStrIsBuiltinCallName(innerName, "einsum" as u8*) || macStrIsBuiltinCallName(innerName, "einsum_tiled" as u8*)) {
            return this.expandEinsumCall(nl, false, depth);
          }
          if (macStrIsBuiltinCallName(innerName, "einsum_kernel" as u8*)) {
            return this.expandEinsumCall(nl, true, depth);
          }
        }
        let macroNode = this.findMacroForCall(nl);
        if (macroNode != null) {
          return this.expandMacroCallStmt(n, nl, macroNode, depth);
        }
        n.left = this.expandExpr(nl, depth);
      }
      return n;
    }

    if (k == NodeKind.Let) {
      let nr = n.right;
      if (nr != null) n.right = this.expandExpr(nr, depth);
      return n;
    }

    if (k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.DeleteStmt) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      return n;
    }

    if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let nr = n.right;
      if (nr != null) n.right = this.expandStmt(nr, depth);
      let ex = n.extra;
      if (ex != null) n.extra = this.expandStmt(ex, depth);
      return n;
    }

    if (k == NodeKind.While) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let nr = n.right;
      if (nr != null) n.right = this.expandStmt(nr, depth);
      return n;
    }

    if (k == NodeKind.For) {
      let ex = n.extra;
      if (ex != null) n.extra = this.expandStmt(ex, depth);
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let nr = n.right;
      if (nr != null) n.right = this.expandExpr(nr, depth);
      let fc = n.firstChild;
      if (fc != null) n.firstChild = this.expandStmt(fc, depth);
      return n;
    }

    if (k == NodeKind.ForIn || k == NodeKind.With) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let nr = n.right;
      if (nr != null) n.right = this.expandStmt(nr, depth);
      return n;
    }

    if (k == NodeKind.Defer) {
      let nl = n.left;
      if (nl != null) n.left = this.expandStmt(nl, depth);
      return n;
    }

    if (k == NodeKind.Match) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      let arm = n.firstChild;
      while (arm != null) {
        let an = arm;
        let aex = an.extra;
        if (aex != null) an.extra = this.expandExpr(aex, depth);
        let ar = an.right;
        if (ar != null) an.right = this.expandStmt(ar, depth);
        arm = an.next;
      }
      return n;
    }

    if (k == NodeKind.Jump) {
      let nl = n.left;
      if (nl != null) n.left = this.expandExpr(nl, depth);
      this.expandChildExprList(n, depth);
      let nr = n.right;
      if (nr != null) n.right = this.expandStmt(nr, depth);
      return n;
    }

    return n;
  }

  private expandFn(fnNode: AstNode): void {
    let p = fnNode.firstChild;
    while (p != null) {
      let pn = p;
      let pr = pn.right;
      if (pn.kind == NodeKind.Param && pr != null) {
        pn.right = this.expandExpr(pr, 0);
      }
      p = pn.next;
    }
    let body = fnNode.right;
    if (body != null) {
      fnNode.right = this.expandStmt(body, 0);
    }
  }

  private expandDecl(d: AstNode): void {
    let k = d.kind;
    if (k == NodeKind.Fn) {
      this.expandFn(d);
      return;
    }
    if (k == NodeKind.GlobalLet) {
      let dr = d.right;
      if (dr != null) d.right = this.expandExpr(dr, 0);
      return;
    }
    if (k == NodeKind.ComptimeIf) {
      this.expandStmt(d, 0);
      return;
    }
    if (k == NodeKind.Enum) {
      let v = d.firstChild;
      while (v != null) {
        let vn = v;
        let vr = vn.right;
        if (vr != null) vn.right = this.expandExpr(vr, 0);
        v = vn.next;
      }
      return;
    }
    if (
      k == NodeKind.Struct ||
      k == NodeKind.Class ||
      k == NodeKind.Entity ||
      k == NodeKind.Metaclass ||
      k == NodeKind.Impl ||
      k == NodeKind.Trait
    ) {
      let ch = d.firstChild;
      while (ch != null) {
        let cn = ch;
        if (cn.kind == NodeKind.Fn) {
          this.expandFn(cn);
        } else if (cn.kind == NodeKind.Field || cn.kind == NodeKind.Prop) {
          let cnr = cn.right;
          if (cnr != null) cn.right = this.expandExpr(cnr, 0);
        } else if (cn.kind == NodeKind.SymBlock) {
          let sc = cn.firstChild;
          while (sc != null) {
            let scn = sc;
            let scr = scn.right;
            if (scn.kind == NodeKind.Fn) this.expandFn(scn);
            else if (scn.kind == NodeKind.Prop && scr != null) scn.right = this.expandExpr(scr, 0);
            else if (isStmtKind(scn.kind)) this.expandStmt(scn, 0);
            sc = scn.next;
          }
        }
        ch = cn.next;
      }
    }
  }

  // Synthesizes `static jsonSchema(): String` returning a compile-time constant JSON Schema string.
  private synthesizeSchemaMethod(decl: AstNode): void {
    let methodName = String.fromCString("jsonSchema" as usize);
    if (declHasDirectMethod(decl, methodName)) return;

    let ln = decl.line;
    let cl = decl.col;
    let fileId = decl.fileId;
    let schemaText = buildJsonSchemaText(this.prog, decl);

    let fnNode = newNode(NodeKind.Fn, ln, cl);
    fnNode.fileId = fileId;
    fnNode.setNameView(methodName);
    fnNode.op = (decl.op & DECL_FLAG_EXPORT) | DECL_FLAG_STATIC;

    let retTy = makeType("String" as usize, 6, ln, cl);
    retTy.fileId = fileId;
    fnNode.extra = retTy;

    let blk = makeBlock(ln, cl);
    blk.fileId = fileId;

    let ret = newNode(NodeKind.Return, ln, cl);
    ret.fileId = fileId;
    ret.left = makeDeriveStringLitExpr(schemaText, fileId, ln, cl);
    appendChild(blk, ret);

    fnNode.right = blk;
    appendChild(decl, fnNode);
  }

  // Synthesizes `static fromRow(row: DbRow): <Self> throws Error` honoring `@column("...")`.
  private synthesizeFromRowMethod(decl: AstNode): void {
    let methodName = String.fromCString("fromRow" as usize);
    if (declHasDirectMethod(decl, methodName)) return;

    let ln = decl.line;
    let cl = decl.col;
    let fileId = decl.fileId;
    let fieldList = SchemaFieldList { head: null, tail: null };
    collectSchemaFieldsRec(this.prog, decl, 0, fieldList);

    let fnNode = newNode(NodeKind.Fn, ln, cl);
    fnNode.fileId = fileId;
    fnNode.setNameView(methodName);
    fnNode.op = (decl.op & DECL_FLAG_EXPORT) | DECL_FLAG_STATIC;

    let rowTy = makeType("DbRow" as usize, 5, ln, cl);
    rowTy.fileId = fileId;
    let rowParam = makeParam("row" as usize, 3, rowTy, ln, cl);
    rowParam.fileId = fileId;
    appendChild(fnNode, rowParam);

    let retTy = makeType(decl.namePtr, decl.nameLen, ln, cl);
    retTy.fileId = fileId;
    fnNode.extra = retTy;

    let errTy = makeType("Error" as usize, 5, ln, cl);
    errTy.fileId = fileId;
    fnNode.throwsType = errTy;

    let blk = makeBlock(ln, cl);
    blk.fileId = fileId;

    let recIdent = makeIdent(decl.namePtr, decl.nameLen, ln, cl);
    recIdent.fileId = fileId;
    let rec = newNode(NodeKind.RecordLit, ln, cl);
    rec.fileId = fileId;
    rec.left = recIdent;

    let fc = fieldList.head;
    let colIdx = 0;
    while (fc != null) {
      let colName = extractFieldColumnName(fc);
      let colExpr = makeDeriveStringLitExpr(colName, fileId, ln, cl);
      let fTy = fc.typeNode;
      let isOpt = isDeriveOptType(fTy);
      let innerTy: AstNode? = fTy.firstChild if (isOpt && fTy != null) else fTy;
      let valExpr: AstNode? = null;

      if (innerTy != null && innerTy.kind == NodeKind.TypeNamed) {
        let nm = innerTy.nameView();
        let rowId = makeIdent("row" as usize, 3, ln, cl);
        rowId.fileId = fileId;
        if (nm.equals(String.fromCString("String" as usize))) {
          if (isOpt) {
            valExpr = makeDeriveMethodCall1(rowId, "getOptTextByName" as u8*, 16, colExpr, fileId, ln, cl);
          } else {
            valExpr = makeDeriveMethodCall1(rowId, "getTextByName" as u8*, 13, colExpr, fileId, ln, cl);
          }
        } else if (nm.equals(String.fromCString("bool" as usize))) {
          if (isOpt) {
            let cVar = makeDeriveIndexedName("_col" as u8*, colIdx);
            colIdx += 1;
            let findCall = makeDeriveMethodCall1(rowId, "findColumn" as u8*, 10, colExpr, fileId, ln, cl);
            appendChild(blk, makeDeriveLetNamed(cVar, findCall, null, fileId, ln, cl));
            let rowId2 = makeIdent("row" as usize, 3, ln, cl);
            rowId2.fileId = fileId;
            let rowId3 = makeIdent("row" as usize, 3, ln, cl);
            rowId3.fileId = fileId;
            let nullExpr = newNode(NodeKind.Null, ln, cl);
            nullExpr.fileId = fileId;
            let tern = newNode(NodeKind.Ternary, ln, cl);
            tern.fileId = fileId;
            tern.left = makeDeriveMethodCall1(rowId2, "isNull" as u8*, 6, makeDeriveNamedIdent(cVar, fileId, ln, cl), fileId, ln, cl);
            tern.right = nullExpr;
            tern.extra = makeDeriveMethodCall1(rowId3, "getBool" as u8*, 7, makeDeriveNamedIdent(cVar, fileId, ln, cl), fileId, ln, cl);
            valExpr = tern;
          } else {
            valExpr = makeDeriveMethodCall1(rowId, "getBoolByName" as u8*, 13, colExpr, fileId, ln, cl);
          }
        } else if (isDeriveIntTypeName(nm)) {
          if (isOpt) {
            if (nm.equals(String.fromCString("i64" as usize))) {
              let rowId2 = makeIdent("row" as usize, 3, ln, cl);
              rowId2.fileId = fileId;
              let findCall = makeDeriveMethodCall1(rowId2, "findColumn" as u8*, 10, colExpr, fileId, ln, cl);
              valExpr = makeDeriveMethodCall1(rowId, "getOptInt" as u8*, 9, findCall, fileId, ln, cl);
            } else {
              let cVar = makeDeriveIndexedName("_col" as u8*, colIdx);
              colIdx += 1;
              let findCall = makeDeriveMethodCall1(rowId, "findColumn" as u8*, 10, colExpr, fileId, ln, cl);
              appendChild(blk, makeDeriveLetNamed(cVar, findCall, null, fileId, ln, cl));
              let rowId2 = makeIdent("row" as usize, 3, ln, cl);
              rowId2.fileId = fileId;
              let rowId3 = makeIdent("row" as usize, 3, ln, cl);
              rowId3.fileId = fileId;
              let nullExpr = newNode(NodeKind.Null, ln, cl);
              nullExpr.fileId = fileId;
              let rawInt = makeDeriveMethodCall1(rowId3, "getInt" as u8*, 6, makeDeriveNamedIdent(cVar, fileId, ln, cl), fileId, ln, cl);
              let tern = newNode(NodeKind.Ternary, ln, cl);
              tern.fileId = fileId;
              tern.left = makeDeriveMethodCall1(rowId2, "isNull" as u8*, 6, makeDeriveNamedIdent(cVar, fileId, ln, cl), fileId, ln, cl);
              tern.right = nullExpr;
              tern.extra = makeDeriveCastNode(rawInt, innerTy, fileId, ln, cl);
              valExpr = tern;
            }
          } else {
            let rawInt = makeDeriveMethodCall1(rowId, "getIntByName" as u8*, 12, colExpr, fileId, ln, cl);
            if (nm.equals(String.fromCString("i64" as usize))) {
              valExpr = rawInt;
            } else {
              valExpr = makeDeriveCastNode(rawInt, innerTy, fileId, ln, cl);
            }
          }
        } else if (isDeriveFloatTypeName(nm)) {
          if (isOpt) {
            let cVar = makeDeriveIndexedName("_col" as u8*, colIdx);
            colIdx += 1;
            let findCall = makeDeriveMethodCall1(rowId, "findColumn" as u8*, 10, colExpr, fileId, ln, cl);
            appendChild(blk, makeDeriveLetNamed(cVar, findCall, null, fileId, ln, cl));
            let rowId2 = makeIdent("row" as usize, 3, ln, cl);
            rowId2.fileId = fileId;
            let rowId3 = makeIdent("row" as usize, 3, ln, cl);
            rowId3.fileId = fileId;
            let nullExpr = newNode(NodeKind.Null, ln, cl);
            nullExpr.fileId = fileId;
            let rawF = makeDeriveMethodCall1(rowId3, "getFloat" as u8*, 8, makeDeriveNamedIdent(cVar, fileId, ln, cl), fileId, ln, cl);
            let tern = newNode(NodeKind.Ternary, ln, cl);
            tern.fileId = fileId;
            tern.left = makeDeriveMethodCall1(rowId2, "isNull" as u8*, 6, makeDeriveNamedIdent(cVar, fileId, ln, cl), fileId, ln, cl);
            tern.right = nullExpr;
            tern.extra = rawF if nm.equals(String.fromCString("f64" as usize)) else makeDeriveCastNode(rawF, innerTy, fileId, ln, cl);
            valExpr = tern;
          } else {
            let rowId2 = makeIdent("row" as usize, 3, ln, cl);
            rowId2.fileId = fileId;
            let findCall = makeDeriveMethodCall1(rowId2, "findColumn" as u8*, 10, colExpr, fileId, ln, cl);
            let rawF = makeDeriveMethodCall1(rowId, "getFloat" as u8*, 8, findCall, fileId, ln, cl);
            if (nm.equals(String.fromCString("f64" as usize))) {
              valExpr = rawF;
            } else {
              valExpr = makeDeriveCastNode(rawF, innerTy, fileId, ln, cl);
            }
          }
        } else {
          valExpr = makeDeriveMethodCall1(rowId, "getTextByName" as u8*, 13, colExpr, fileId, ln, cl);
        }
      } else {
        let rowId = makeIdent("row" as usize, 3, ln, cl);
        rowId.fileId = fileId;
        valExpr = makeDeriveMethodCall1(rowId, "getTextByName" as u8*, 13, colExpr, fileId, ln, cl);
      }

      let prop = newNode(NodeKind.Prop, ln, cl);
      prop.fileId = fileId;
      prop.namePtr = fc.namePtr;
      prop.nameLen = fc.nameLen;
      prop.right = valExpr;
      appendChild(rec, prop);
      fc = fc.next;
    }

    let ret = newNode(NodeKind.Return, ln, cl);
    ret.fileId = fileId;
    ret.left = rec;
    appendChild(blk, ret);

    fnNode.right = blk;
    appendChild(decl, fnNode);
  }

  // Synthesizes `validate(): Vector<String>` honoring `@required`, `@nonEmpty`, `@min(N)`, `@max(N)`,
  // `@length(min, max)`, `@email`, and `@iban` (ISO 13616 mod-97).
  private synthesizeValidateMethod(decl: AstNode): void {
    let methodName = String.fromCString("validate" as usize);
    if (declHasDirectMethod(decl, methodName)) return;

    let ln = decl.line;
    let cl = decl.col;
    let fileId = decl.fileId;
    let fieldList = SchemaFieldList { head: null, tail: null };
    collectSchemaFieldsRec(this.prog, decl, 0, fieldList);

    let fnNode = newNode(NodeKind.Fn, ln, cl);
    fnNode.fileId = fileId;
    fnNode.setNameView(methodName);
    fnNode.op = decl.op & DECL_FLAG_EXPORT;

    let retVecTy = makeType("Vector" as usize, 6, ln, cl);
    retVecTy.fileId = fileId;
    let retStrTy = makeType("String" as usize, 6, ln, cl);
    retStrTy.fileId = fileId;
    appendChild(retVecTy, retStrTy);
    fnNode.extra = retVecTy;

    let blk = makeBlock(ln, cl);
    blk.fileId = fileId;

    let newVecTy = makeType("Vector" as usize, 6, ln, cl);
    newVecTy.fileId = fileId;
    let newStrTy = makeType("String" as usize, 6, ln, cl);
    newStrTy.fileId = fileId;
    appendChild(newVecTy, newStrTy);
    let newVec = newNode(NodeKind.NewExpr, ln, cl);
    newVec.fileId = fileId;
    newVec.typeNode = newVecTy;
    appendChild(newVec, makeDeriveCast(makeInt(4, ln, cl), "isize" as u8*, 5, fileId, ln, cl));

    let letVecTy = makeType("Vector" as usize, 6, ln, cl);
    letVecTy.fileId = fileId;
    let letStrTy = makeType("String" as usize, 6, ln, cl);
    letStrTy.fileId = fileId;
    appendChild(letVecTy, letStrTy);
    appendChild(blk, makeDeriveLetNamed(String.fromCString("_errs" as usize), newVec, letVecTy, fileId, ln, cl));

    let reqName = String.fromCString("required" as usize);
    let nonEmptyName = String.fromCString("nonEmpty" as usize);
    let minName = String.fromCString("min" as usize);
    let maxName = String.fromCString("max" as usize);
    let lenName = String.fromCString("length" as usize);
    let emailName = String.fromCString("email" as usize);
    let ibanName = String.fromCString("iban" as usize);

    let okFlagBuf: i32* = 0 as i32*;
    let okFlagBuf2: i32* = 0 as i32*;
    unsafe {
      okFlagBuf = alloc(4) as i32*;
      okFlagBuf2 = alloc(4) as i32*;
    }
    let fc = fieldList.head;
    let checkIdx = 0;
    while (fc != null) {
      let fName = String.new(fc.namePtr, fc.nameLen as isize);
      let fTy = fc.typeNode;
      let isOpt = isDeriveOptType(fTy);
      let innerTy: AstNode? = fTy.firstChild if (isOpt && fTy != null) else fTy;
      let tyNm = innerTy.nameView() if (innerTy != null && innerTy.kind == NodeKind.TypeNamed) else String.new(0, 0);
      let isStr = tyNm.equals(String.fromCString("String" as usize));
      let isInt = isDeriveIntTypeName(tyNm);
      let isFlt = isDeriveFloatTypeName(tyNm);

      let reqAnn = findFieldAnnotation(fc.annHead, reqName);
      if (reqAnn == null) reqAnn = findFieldAnnotation(fc.annHead, nonEmptyName);
      if (reqAnn != null && isStr) {
        let reqMsg = buildDeriveErrMsg(fName, ": required" as u8*, 0i64, false, 0i64, false, "" as u8*);
        if (isOpt) {
          let vName = makeDeriveIndexedName("_rv" as u8*, checkIdx);
          checkIdx += 1;
          appendChild(blk, makeDeriveLetNamed(vName, makeThisFieldAccess(fc, fileId, ln, cl), null, fileId, ln, cl));
          let nullNode = newNode(NodeKind.Null, ln, cl);
          nullNode.fileId = fileId;
          let then1 = makeBlock(ln, cl);
          then1.fileId = fileId;
          appendChild(then1, makeDerivePushError(reqMsg, fileId, ln, cl));
          let vLen = makeMember(makeDeriveNamedIdent(vName, fileId, ln, cl), "len" as usize, 3, ln, cl);
          vLen.fileId = fileId;
          let then2 = makeBlock(ln, cl);
          then2.fileId = fileId;
          appendChild(then2, makeDerivePushError(reqMsg, fileId, ln, cl));
          let elseIf = makeDeriveIf(makeDeriveBin(TK_EQEQ, vLen, makeInt(0, ln, cl), fileId, ln, cl), then2, null, fileId, ln, cl);
          appendChild(blk, makeDeriveIf(makeDeriveBin(TK_EQEQ, makeDeriveNamedIdent(vName, fileId, ln, cl), nullNode, fileId, ln, cl), then1, elseIf, fileId, ln, cl));
        } else {
          let fLen = makeMember(makeThisFieldAccess(fc, fileId, ln, cl), "len" as usize, 3, ln, cl);
          fLen.fileId = fileId;
          let thenB = makeBlock(ln, cl);
          thenB.fileId = fileId;
          appendChild(thenB, makeDerivePushError(reqMsg, fileId, ln, cl));
          appendChild(blk, makeDeriveIf(makeDeriveBin(TK_EQEQ, fLen, makeInt(0, ln, cl), fileId, ln, cl), thenB, null, fileId, ln, cl));
        }
      }

      let minAnn = findFieldAnnotation(fc.annHead, minName);
      if (minAnn != null && !isOpt && (isInt || isFlt)) {
        let bound = extractAnnInt64(minAnn.firstChild, okFlagBuf);
        let ok = 0;
        unsafe { ok = okFlagBuf[0]; }
        if (ok != 0) {
          let msg = buildDeriveErrMsg(fName, ": min " as u8*, bound, true, 0i64, false, "" as u8*);
          let thenB = makeBlock(ln, cl);
          thenB.fileId = fileId;
          appendChild(thenB, makeDerivePushError(msg, fileId, ln, cl));
          let lhs = makeDeriveCast(makeThisFieldAccess(fc, fileId, ln, cl), "i64" as u8*, 3, fileId, ln, cl) if isInt else makeDeriveCast(makeThisFieldAccess(fc, fileId, ln, cl), "f64" as u8*, 3, fileId, ln, cl);
          let rhs = makeDeriveInt64(bound, fileId, ln, cl) if isInt else makeDeriveCast(makeDeriveInt64(bound, fileId, ln, cl), "f64" as u8*, 3, fileId, ln, cl);
          appendChild(blk, makeDeriveIf(makeDeriveBin(TK_LT, lhs, rhs, fileId, ln, cl), thenB, null, fileId, ln, cl));
        }
      }

      let maxAnn = findFieldAnnotation(fc.annHead, maxName);
      if (maxAnn != null && !isOpt && (isInt || isFlt)) {
        let bound = extractAnnInt64(maxAnn.firstChild, okFlagBuf);
        let ok = 0;
        unsafe { ok = okFlagBuf[0]; }
        if (ok != 0) {
          let msg = buildDeriveErrMsg(fName, ": max " as u8*, bound, true, 0i64, false, "" as u8*);
          let thenB = makeBlock(ln, cl);
          thenB.fileId = fileId;
          appendChild(thenB, makeDerivePushError(msg, fileId, ln, cl));
          let lhs = makeDeriveCast(makeThisFieldAccess(fc, fileId, ln, cl), "i64" as u8*, 3, fileId, ln, cl) if isInt else makeDeriveCast(makeThisFieldAccess(fc, fileId, ln, cl), "f64" as u8*, 3, fileId, ln, cl);
          let rhs = makeDeriveInt64(bound, fileId, ln, cl) if isInt else makeDeriveCast(makeDeriveInt64(bound, fileId, ln, cl), "f64" as u8*, 3, fileId, ln, cl);
          appendChild(blk, makeDeriveIf(makeDeriveBin(TK_GT, lhs, rhs, fileId, ln, cl), thenB, null, fileId, ln, cl));
        }
      }

      let lenAnn = findFieldAnnotation(fc.annHead, lenName);
      if (lenAnn != null && isStr && !isOpt) {
        let arg0 = lenAnn.firstChild;
        let arg1: AstNode? = arg0.next if arg0 != null else null;
        let minB = extractAnnInt64(arg0, okFlagBuf);
        let maxB = extractAnnInt64(arg1, okFlagBuf2);
        let ok0 = 0;
        let ok1 = 0;
        unsafe { ok0 = okFlagBuf[0]; ok1 = okFlagBuf2[0]; }
        if (ok0 != 0) {
          let lVar = makeDeriveIndexedName("_lv" as u8*, checkIdx);
          checkIdx += 1;
          let fLen = makeMember(makeThisFieldAccess(fc, fileId, ln, cl), "len" as usize, 3, ln, cl);
          fLen.fileId = fileId;
          appendChild(blk, makeDeriveLetNamed(lVar, makeDeriveCast(fLen, "i64" as u8*, 3, fileId, ln, cl), null, fileId, ln, cl));
          let tooShort = makeDeriveBin(TK_LT, makeDeriveNamedIdent(lVar, fileId, ln, cl), makeDeriveInt64(minB, fileId, ln, cl), fileId, ln, cl);
          let cond = tooShort;
          let msg = buildDeriveErrMsg(fName, ": length " as u8*, minB, true, 0i64, false, ".." as u8*);
          if (ok1 != 0) {
            let tooLong = makeDeriveBin(TK_GT, makeDeriveNamedIdent(lVar, fileId, ln, cl), makeDeriveInt64(maxB, fileId, ln, cl), fileId, ln, cl);
            cond = makeDeriveBin(TK_OROR, tooShort, tooLong, fileId, ln, cl);
            msg = buildDeriveErrMsg(fName, ": length " as u8*, minB, true, maxB, true, ".." as u8*);
          }
          let thenB = makeBlock(ln, cl);
          thenB.fileId = fileId;
          appendChild(thenB, makeDerivePushError(msg, fileId, ln, cl));
          appendChild(blk, makeDeriveIf(cond, thenB, null, fileId, ln, cl));
        }
      }

      if (findFieldAnnotation(fc.annHead, emailName) != null && isStr && !isOpt) {
        emitValidateEmailCheck(blk, fc, fName, checkIdx, fileId, ln, cl);
        checkIdx += 1;
      }

      if (findFieldAnnotation(fc.annHead, ibanName) != null && isStr && !isOpt) {
        emitValidateIbanCheck(blk, fc, fName, checkIdx, fileId, ln, cl);
        checkIdx += 1;
      }

      fc = fc.next;
    }

    let ret = newNode(NodeKind.Return, ln, cl);
    ret.fileId = fileId;
    ret.left = makeIdent("_errs" as usize, 5, ln, cl);
    appendChild(blk, ret);

    fnNode.right = blk;
    appendChild(decl, fnNode);
  }

  // Expands `@derive(Schema, FromRow, Validate)` on top-level non-generic structs/classes directly in the macro pass.
  // `@derive(Eq, Clone, Json)` (plus `Hash`, `Display`, `Cbor`, `FromJson`) remain in `decl.extra`
  // so `elaborate/decls.ms` (`synthesizeDerivesForStructOrClass`) emits their full implementations
  // (including inheritance, nested derives, optionals, NaN/Inf, RFC 8259 escaping, and `Eq` impls)
  // without duplication or override conflicts.
  private expandDeriveForDecl(decl: AstNode): void {
    if ((decl.kind != NodeKind.Struct && decl.kind != NodeKind.Class) || decl.left != null) return;
    let deriveName = String.fromCString("derive" as usize);
    let schemaName = String.fromCString("Schema" as usize);
    let fromRowName = String.fromCString("FromRow" as usize);
    let validateName = String.fromCString("Validate" as usize);
    let hasSchema = false;
    let hasFromRow = false;
    let hasValidate = false;

    let ann = decl.extra;
    while (ann != null) {
      if (ann.kind == NodeKind.Annotation && ann.hasName(deriveName)) {
        let arg = ann.firstChild;
        while (arg != null) {
          if (arg.kind == NodeKind.Ident) {
            let av = arg.nameView();
            if (av.equals(schemaName)) hasSchema = true;
            else if (av.equals(fromRowName)) hasFromRow = true;
            else if (av.equals(validateName)) hasValidate = true;
          }
          arg = arg.next;
        }
      }
      ann = ann.next;
    }

    if (hasSchema) {
      this.synthesizeSchemaMethod(decl);
    }
    if (hasFromRow) {
      this.synthesizeFromRowMethod(decl);
    }
    if (hasValidate) {
      this.synthesizeValidateMethod(decl);
    }
  }

  private expandDerives(): void {
    let cur = this.prog.firstChild;
    while (cur != null) {
      this.expandDeriveForDecl(cur);
      cur = cur.next;
    }
  }

  public run(): void {
    this.collectAndUnlinkMacros();
    this.expandDerives();

    let cur = this.prog.firstChild;
    while (cur != null) {
      let nxt = cur.next;
      this.expandDecl(cur);
      cur = nxt;
    }
  }
}

export function expandMacros(prog: AstNode): void {
  let pass = new MacroPass(prog);
  pass.run();
}
