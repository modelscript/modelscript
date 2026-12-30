// SPDX-License-Identifier: AGPL-3.0-or-later
// Opt-in Lean 4 emitter (`msc --emit=lean`) for `@verified` functions and contracts.
// Captures pre-lowered `require` / `ensure` / `invariant` / `decreases` AST nodes
// right after `validateAndInheritContracts(prog)` so proofs reflect user contracts.
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId, diagFilePathForId } from "../diag";
import { cloneAstTree } from "../ir/clone";
import { cloneAstSubstIdent } from "../elaborate/util";
import { findFnByName } from "../elaborate/decls";
import { hasVerifiedCertForFn } from "../verify/cert";
import {
  AstNode,
  CONTRACT_DECREASES,
  CONTRACT_ENSURE,
  CONTRACT_INVARIANT,
  CONTRACT_REQUIRE,
  DECL_FLAG_DECLARE,
  NodeKind,
} from "../ir/ast";
import {
  TK_ANDAND,
  TK_BANG,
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
  TK_PLUS,
  TK_PLUSEQ,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";

let gEmitLeanMode: bool = false;
let gLeanBitVec: bool = false;
let gLeanUnprovedOnly: bool = false;
let gLeanAllowSorry: bool = false;
let gLeanEntryPathPtr: usize = 0;
let gLeanEntryPathLen: isize = 0;
let gCapturedLean: ByteBuffer? = null;

export function setEmitLeanMode(on: bool): void {
  gEmitLeanMode = on;
}

export function getEmitLeanMode(): bool {
  return gEmitLeanMode;
}

export function setLeanIntBitVec(on: bool): void {
  gLeanBitVec = on;
}

export function setLeanUnprovedOnly(on: bool): void {
  gLeanUnprovedOnly = on;
}

export function setLeanAllowSorry(on: bool): void {
  gLeanAllowSorry = on;
}

export function setLeanEntryPath(ptr: usize, len: isize): void {
  gLeanEntryPathPtr = ptr;
  gLeanEntryPathLen = len;
}

export function getCapturedLeanOutput(): ByteBuffer? {
  return gCapturedLean;
}

function writeIndent(b: ByteBuffer, n: i32): void {
  let i: i32 = 0;
  while (i < n) {
    b.writeString("  " as u8*);
    i += 1;
  }
}

// Strip internal module mangling prefix `_m<digits>_` for readable Lean 4 identifiers.
function stripModulePrefix(sv: String): String {
  if (sv.len < 4) return sv;
  unsafe { if (sv.data[0] != ('_' as u8) || sv.data[1] != ('m' as u8)) return sv; }
  let i: isize = 2;
  let sawDigit = false;
  unsafe { while (i < sv.len && sv.data[i] >= ('0' as u8) && sv.data[i] <= ('9' as u8)) {
    sawDigit = true;
    i += 1;
  }
  if (sawDigit && i < sv.len - 1 && sv.data[i] == ('_' as u8)) {
    return sv.slice(i + 1, sv.len);
  } }
  return sv;
}

function writeLeanType(b: ByteBuffer, ty: AstNode?): void {
  if (ty == null) {
    b.writeString("Unit" as u8*);
    return;
  }
  if (ty.kind == NodeKind.TypeNamed) {
    let nm = ty.nameView();
    if (nm.equals(String.fromCString("i32" as usize)) || nm.equals(String.fromCString("isize" as usize))) {
      b.writeString("BitVec 32" as u8* if gLeanBitVec else "Int" as u8*);
      return;
    }
    if (nm.equals(String.fromCString("i64" as usize))) {
      b.writeString("BitVec 64" as u8* if gLeanBitVec else "Int" as u8*);
      return;
    }
    if (nm.equals(String.fromCString("i8" as usize)) || nm.equals(String.fromCString("i16" as usize))) {
      b.writeString("BitVec 32" as u8* if gLeanBitVec else "Int" as u8*);
      return;
    }
    if (nm.equals(String.fromCString("u8" as usize)) || nm.equals(String.fromCString("u16" as usize)) ||
        nm.equals(String.fromCString("u32" as usize)) || nm.equals(String.fromCString("u64" as usize)) ||
        nm.equals(String.fromCString("usize" as usize))) {
      b.writeString("BitVec 32" as u8* if gLeanBitVec else "Nat" as u8*);
      return;
    }
    if (nm.equals(String.fromCString("f32" as usize)) || nm.equals(String.fromCString("f64" as usize))) {
      b.writeString("Float" as u8*);
      return;
    }
    if (nm.equals(String.fromCString("bool" as usize))) {
      b.writeString("Bool" as u8*);
      return;
    }
    if (nm.equals(String.fromCString("void" as usize))) {
      b.writeString("Unit" as u8*);
      return;
    }
    b.writeView(nm);
    return;
  }
  b.writeString("Int" as u8*);
}

function writeLeanBinOp(b: ByteBuffer, op: i32, isProp: bool): void {
  if (op == TK_PLUS) b.writeString(" + " as u8*);
  else if (op == TK_MINUS) b.writeString(" - " as u8*);
  else if (op == TK_STAR) b.writeString(" * " as u8*);
  else if (op == TK_SLASH) b.writeString(" / " as u8*);
  else if (op == TK_PERCENT) b.writeString(" % " as u8*);
  else if (op == TK_EQEQ) b.writeString(" = " as u8* if isProp else " == " as u8*);
  else if (op == TK_NEQ) b.writeString(" != " as u8*);
  else if (op == TK_LT) b.writeString(" < " as u8*);
  else if (op == TK_LTE) b.writeString(" <= " as u8*);
  else if (op == TK_GT) b.writeString(" > " as u8*);
  else if (op == TK_GTE) b.writeString(" >= " as u8*);
  else if (op == TK_ANDAND) b.writeString(" /\\ " as u8* if isProp else " && " as u8*);
  else if (op == TK_OROR) b.writeString(" \\/ " as u8* if isProp else " || " as u8*);
  else b.writeString(" = " as u8*);
}

function writeLeanFloat(b: ByteBuffer, v: f64): void {
  let iv = v as i32;
  if ((iv as f64) == v) {
    b.writeDecimalI32(iv);
    b.writeString(".0" as u8*);
    return;
  }
  let scaled = (v * 1000.0) as i32;
  b.writeByte('(' as u8);
  b.writeDecimalI32(scaled);
  b.writeString(".0 / 1000.0)" as u8*);
}

function writeLeanExpr(b: ByteBuffer, e: AstNode?, isProp: bool, depth: i32): void {
  if (e == null || depth > 32) {
    b.writeString("()" as u8*);
    return;
  }
  let k = e.kind;
  if (k == NodeKind.Ident) {
    b.writeView(stripModulePrefix(e.nameView()));
    return;
  }
  if (k == NodeKind.Int) {
    if (e.intVal < 0) {
      b.writeByte('(' as u8);
      b.writeDecimalI32(e.intVal);
      b.writeByte(')' as u8);
    } else {
      b.writeDecimalI32(e.intVal);
    }
    return;
  }
  if (k == NodeKind.Float) {
    writeLeanFloat(b, e.getFloatVal());
    return;
  }
  if (k == NodeKind.Bool) {
    if (isProp) b.writeString("True" as u8* if e.intVal != 0 else "False" as u8*);
    else b.writeString("true" as u8* if e.intVal != 0 else "false" as u8*);
    return;
  }
  if (k == NodeKind.Unary) {
    if (e.op == TK_BANG) {
      b.writeString("Not (" as u8* if isProp else "!(" as u8*);
      writeLeanExpr(b, e.left, isProp, depth + 1);
      b.writeByte(')' as u8);
      return;
    }
    if (e.op == TK_MINUS) {
      b.writeString("(-" as u8*);
      writeLeanExpr(b, e.left, false, depth + 1);
      b.writeByte(')' as u8);
      return;
    }
  }
  if (k == NodeKind.Binary) {
    if (gLeanBitVec && (e.op == TK_LT || e.op == TK_LTE || e.op == TK_GT || e.op == TK_GTE)) {
      b.writeByte('(' as u8);
      if (e.op == TK_LT) {
        b.writeString("BitVec.slt " as u8*);
        writeLeanExpr(b, e.left, false, depth + 1);
        b.writeByte(' ' as u8);
        writeLeanExpr(b, e.right, false, depth + 1);
      } else if (e.op == TK_LTE) {
        b.writeString("BitVec.sle " as u8*);
        writeLeanExpr(b, e.left, false, depth + 1);
        b.writeByte(' ' as u8);
        writeLeanExpr(b, e.right, false, depth + 1);
      } else if (e.op == TK_GT) {
        b.writeString("BitVec.slt " as u8*);
        writeLeanExpr(b, e.right, false, depth + 1);
        b.writeByte(' ' as u8);
        writeLeanExpr(b, e.left, false, depth + 1);
      } else {
        b.writeString("BitVec.sle " as u8*);
        writeLeanExpr(b, e.right, false, depth + 1);
        b.writeByte(' ' as u8);
        writeLeanExpr(b, e.left, false, depth + 1);
      }
      if (isProp) b.writeString(" = true" as u8*);
      b.writeByte(')' as u8);
      return;
    }
    b.writeByte('(' as u8);
    let childProp = isProp && (e.op == TK_ANDAND || e.op == TK_OROR);
    writeLeanExpr(b, e.left, childProp, depth + 1);
    writeLeanBinOp(b, e.op, isProp);
    writeLeanExpr(b, e.right, childProp, depth + 1);
    b.writeByte(')' as u8);
    return;
  }
  if (k == NodeKind.Member) {
    writeLeanExpr(b, e.left, false, depth + 1);
    b.writeByte('.' as u8);
    b.writeView(e.nameView());
    return;
  }
  if (k == NodeKind.Call) {
    b.writeByte('(' as u8);
    writeLeanExpr(b, e.left, false, depth + 1);
    let arg = e.firstChild;
    while (arg != null) {
      b.writeByte(' ' as u8);
      writeLeanExpr(b, arg, false, depth + 1);
      arg = arg.next;
    }
    b.writeByte(')' as u8);
    return;
  }
  if (k == NodeKind.Is) {
    b.writeString("(decide (" as u8*);
    writeLeanExpr(b, e.left, false, depth + 1);
    b.writeString(" = " as u8*);
    if (e.typeNode != null) b.writeView(e.typeNode.nameView());
    else b.writeString("_" as u8*);
    b.writeString("))" as u8*);
    return;
  }
  if (gLeanAllowSorry) {
    b.writeString("sorry" as u8*);
  } else {
    diagErrorAtFileId(e.fileId, e.line, e.col, String.fromCString("emit=lean: unsupported expression (pass --lean-allow-sorry to stub)" as usize));
    b.writeString("sorry" as u8*);
  }
}

function isInternalCompilerName(sv: String): bool {
  unsafe { if (sv.len >= 2 && sv.data[0] == ('_' as u8) && sv.data[1] == ('_' as u8)) return true; }
  if (sv.startsWith(String.fromCString("test_" as usize))) return true;
  return false;
}

class LeanContractNode {
  expr: AstNode;
  next: LeanContractNode?;
  constructor(expr: AstNode, next: LeanContractNode?) {
    this.expr = expr;
    this.next = next;
  }
}

class LeanContractBag {
  reqHead: LeanContractNode?;
  reqTail: LeanContractNode?;
  ensHead: LeanContractNode?;
  ensTail: LeanContractNode?;
  hasLoop: bool;

  constructor() {
    this.reqHead = null;
    this.reqTail = null;
    this.ensHead = null;
    this.ensTail = null;
    this.hasLoop = false;
  }

  addReq(e: AstNode): void {
    let n = new LeanContractNode(e, null);
    let t = this.reqTail;
    if (t == null) this.reqHead = n;
    else t.next = n;
    this.reqTail = n;
  }

  addEns(e: AstNode): void {
    let n = new LeanContractNode(e, null);
    let t = this.ensTail;
    if (t == null) this.ensHead = n;
    else t.next = n;
    this.ensTail = n;
  }
}

function collectContractNodeIntoBag(cn: AstNode, bag: LeanContractBag): void {
  if (cn.kind != NodeKind.Contract) return;
  if (cn.op != CONTRACT_REQUIRE && cn.op != CONTRACT_ENSURE) return;
  if (cn.intVal == 0 && cn.left != null) {
    if (cn.op == CONTRACT_REQUIRE) bag.addReq(cn.left);
    else bag.addEns(cn.left);
  } else if (cn.intVal == 1 && cn.left != null && cn.left.kind == NodeKind.Block) {
    let it = cn.left.firstChild;
    while (it != null) {
      if (it.kind == NodeKind.ExprStmt && it.left != null) {
        if (cn.op == CONTRACT_REQUIRE) bag.addReq(it.left);
        else bag.addEns(it.left);
      }
      it = it.next;
    }
  }
}

function collectFnContractsForLean(fn: AstNode, bag: LeanContractBag): void {
  let tc = fn.typeNode;
  while (tc != null) {
    collectContractNodeIntoBag(tc, bag);
    tc = tc.next;
  }
  let body = fn.right;
  if (body != null && body.kind == NodeKind.Block) {
    let st = body.firstChild;
    while (st != null) {
      if (st.kind == NodeKind.Contract) {
        collectContractNodeIntoBag(st, bag);
      } else if (st.kind == NodeKind.While || st.kind == NodeKind.For || st.kind == NodeKind.ForIn) {
        bag.hasLoop = true;
      }
      st = st.next;
    }
  }
}

function emitLeanStmtList(b: ByteBuffer, st: AstNode?, indent: i32, depth: i32): void {
  if (depth > 32) {
    if (!gLeanAllowSorry && st != null) {
      diagErrorAtFileId(st.fileId, st.line, st.col, String.fromCString("emit=lean: statement nesting depth exceeded (pass --lean-allow-sorry to stub)" as usize));
    }
    writeIndent(b, indent);
    b.writeString("sorry\n" as u8*);
    return;
  }
  while (st != null && st.kind == NodeKind.Contract) {
    st = st.next;
  }
  if (st == null) {
    writeIndent(b, indent);
    b.writeString("()\n" as u8*);
    return;
  }
  let k = st.kind;
  if (k == NodeKind.Return) {
    writeIndent(b, indent);
    writeLeanExpr(b, st.left, false, 0);
    b.writeByte('\n' as u8);
    return;
  }
  if (k == NodeKind.Let) {
    writeIndent(b, indent);
    b.writeString("let " as u8*);
    b.writeView(st.nameView());
    b.writeString(" := " as u8*);
    writeLeanExpr(b, st.right, false, 0);
    b.writeByte('\n' as u8);
    emitLeanStmtList(b, st.next, indent, depth + 1);
    return;
  }
  if (k == NodeKind.If) {
    writeIndent(b, indent);
    b.writeString("if " as u8*);
    writeLeanExpr(b, st.left, false, 0);
    b.writeString(" then\n" as u8*);
    if (st.right != null && st.right.kind == NodeKind.Block) {
      emitLeanStmtList(b, st.right.firstChild, indent + 1, depth + 1);
    } else {
      emitLeanStmtList(b, st.right, indent + 1, depth + 1);
    }
    writeIndent(b, indent);
    b.writeString("else\n" as u8*);
    if (st.extra != null) {
      if (st.extra.kind == NodeKind.Block) {
        emitLeanStmtList(b, st.extra.firstChild, indent + 1, depth + 1);
      } else {
        emitLeanStmtList(b, st.extra, indent + 1, depth + 1);
      }
    } else {
      emitLeanStmtList(b, st.next, indent + 1, depth + 1);
    }
    return;
  }
  if (k == NodeKind.While) {
    emitLeanLoopContractNotes(b, st.right, indent);
    return;
  }
  if (k == NodeKind.For) {
    emitLeanLoopContractNotes(b, st.firstChild, indent);
    return;
  }
  emitLeanStmtList(b, st.next, indent, depth + 1);
}

function findLoopDecreasesExpr(body: AstNode?): AstNode? {
  if (body == null) return null;
  if (body.kind == NodeKind.Contract && body.op == CONTRACT_DECREASES) return body.left;
  if (body.kind == NodeKind.Block) {
    let c = body.firstChild;
    while (c != null) {
      if (c.kind == NodeKind.Contract && c.op == CONTRACT_DECREASES) return c.left;
      c = c.next;
    }
  }
  return null;
}

class LeanVarList {
  name: String;
  next: LeanVarList?;
  constructor(name: String, next: LeanVarList?) {
    this.name = name;
    this.next = next;
  }
}

function leanVarListContains(head: LeanVarList?, nm: String): bool {
  let cur = head;
  while (cur != null) {
    if (cur.name.equals(nm)) return true;
    cur = cur.next;
  }
  return false;
}

function collectLoopStateVarsRec(st: AstNode?, acc: LeanVarList?, depth: i32): LeanVarList? {
  if (st == null || depth > 24) return acc;
  let k = st.kind;
  if (k == NodeKind.Block) {
    let cur = acc;
    let c = st.firstChild;
    while (c != null) {
      cur = collectLoopStateVarsRec(c, cur, depth + 1);
      c = c.next;
    }
    return cur;
  }
  if (k == NodeKind.ExprStmt && st.left != null && st.left.kind == NodeKind.Assign) {
    let lhs = st.left.left;
    if (lhs != null && lhs.kind == NodeKind.Ident) {
      let nm = lhs.nameView();
      if (!leanVarListContains(acc, nm)) return new LeanVarList(nm, acc);
    }
  }
  if (k == NodeKind.Assign) {
    let lhs = st.left;
    if (lhs != null && lhs.kind == NodeKind.Ident) {
      let nm = lhs.nameView();
      if (!leanVarListContains(acc, nm)) return new LeanVarList(nm, acc);
    }
  }
  return acc;
}

function emitLeanAssignLet(b: ByteBuffer, assignNode: AstNode, indent: i32): void {
  let lhs = assignNode.left;
  if (lhs == null || lhs.kind != NodeKind.Ident) return;
  let nm = lhs.nameView();
  writeIndent(b, indent);
  b.writeString("let " as u8*);
  b.writeView(nm);
  b.writeString(" := " as u8*);
  if (assignNode.op == TK_PLUSEQ) {
    b.writeByte('(' as u8);
    b.writeView(nm);
    b.writeString(" + " as u8*);
    writeLeanExpr(b, assignNode.right, false, 0);
    b.writeByte(')' as u8);
  } else if (assignNode.op == TK_MINUSEQ) {
    b.writeByte('(' as u8);
    b.writeView(nm);
    b.writeString(" - " as u8*);
    writeLeanExpr(b, assignNode.right, false, 0);
    b.writeByte(')' as u8);
  } else {
    writeLeanExpr(b, assignNode.right, false, 0);
  }
  b.writeByte('\n' as u8);
}

function emitLeanLoopBodyUpdates(b: ByteBuffer, st: AstNode?, indent: i32): void {
  let c = st;
  while (c != null) {
    if (c.kind == NodeKind.Let) {
      writeIndent(b, indent);
      b.writeString("let " as u8*);
      b.writeView(c.nameView());
      b.writeString(" := " as u8*);
      writeLeanExpr(b, c.right, false, 0);
      b.writeByte('\n' as u8);
    } else if (c.kind == NodeKind.ExprStmt && c.left != null && c.left.kind == NodeKind.Assign) {
      emitLeanAssignLet(b, c.left, indent);
    }
    c = c.next;
  }
}

function emitLeanLoopCallArgs(b: ByteBuffer, fn: AstNode, vars: LeanVarList?): void {
  let p = fn.firstChild;
  while (p != null) {
    b.writeByte(' ' as u8);
    b.writeView(p.nameView());
    p = p.next;
  }
  let v = vars;
  while (v != null) {
    b.writeByte(' ' as u8);
    b.writeView(v.name);
    v = v.next;
  }
}

function findTopLevelLoop(body: AstNode?): AstNode? {
  if (body == null || body.kind != NodeKind.Block) return null;
  let c = body.firstChild;
  while (c != null) {
    if (c.kind == NodeKind.While || c.kind == NodeKind.For) return c;
    c = c.next;
  }
  return null;
}

function emitTailRecLoopHelper(b: ByteBuffer, fn: AstNode, nm: String, loopNode: AstNode): LeanVarList? {
  let isFor = loopNode.kind == NodeKind.For;
  let loopBody = loopNode.firstChild if isFor else loopNode.right;
  let dec = findLoopDecreasesExpr(loopBody);
  if (dec == null) return null;

  let vars: LeanVarList? = null;
  if (isFor && loopNode.right != null) {
    vars = collectLoopStateVarsRec(loopNode.right, vars, 0);
  }
  vars = collectLoopStateVarsRec(loopBody, vars, 0);

  b.writeString("def " as u8*);
  b.writeView(nm);
  b.writeString("_loop" as u8*);
  emitLeanFnParams(b, fn);
  let v = vars;
  while (v != null) {
    b.writeString(" (" as u8*);
    b.writeView(v.name);
    b.writeString(" : " as u8*);
    b.writeString("BitVec 32" as u8* if gLeanBitVec else "Int" as u8*);
    b.writeByte(')' as u8);
    v = v.next;
  }
  b.writeString(" : " as u8*);
  writeLeanType(b, fn.extra);
  b.writeString(" :=\n  if _h_cond : " as u8*);
  writeLeanExpr(b, loopNode.left, true, 0);
  b.writeString(" then\n" as u8*);
  if (loopBody != null && loopBody.kind == NodeKind.Block) {
    emitLeanLoopBodyUpdates(b, loopBody.firstChild, 2);
  }
  if (isFor && loopNode.right != null && loopNode.right.kind == NodeKind.Assign) {
    emitLeanAssignLet(b, loopNode.right, 2);
  }
  writeIndent(b, 2);
  b.writeView(nm);
  b.writeString("_loop" as u8*);
  emitLeanLoopCallArgs(b, fn, vars);
  b.writeString("\n  else\n" as u8*);
  emitLeanStmtList(b, loopNode.next, 2, 0);
  b.writeString("termination_by (" as u8*);
  writeLeanExpr(b, dec, false, 0);
  b.writeString(").toNat\ndecreasing_by\n  " as u8*);
  if (gLeanAllowSorry) {
    b.writeString("first | bv_decide | sorry\n\n" as u8* if gLeanBitVec else "first | omega | sorry\n\n" as u8*);
  } else {
    b.writeString("bv_decide\n\n" as u8* if gLeanBitVec else "omega\n\n" as u8*);
  }
  return vars;
}

function emitLeanLoopContractNotes(b: ByteBuffer, body: AstNode?, indent: i32): void {
  let dec = findLoopDecreasesExpr(body);
  if (dec != null) {
    writeIndent(b, indent);
    b.writeString("-- termination_by (" as u8*);
    writeLeanExpr(b, dec, false, 0);
    b.writeString(").toNat\n" as u8*);
  }
  if (!gLeanAllowSorry && body != null) {
    diagErrorAtFileId(body.fileId, body.line, body.col, String.fromCString("emit=lean: unsupported loop construct (pass --lean-allow-sorry to stub)" as usize));
  }
  writeIndent(b, indent);
  b.writeString("sorry\n" as u8*);
}

function emitLeanFnParams(b: ByteBuffer, fn: AstNode): void {
  let p = fn.firstChild;
  while (p != null) {
    b.writeString(" (" as u8*);
    b.writeView(p.nameView());
    b.writeString(" : " as u8*);
    writeLeanType(b, p.typeNode);
    b.writeByte(')' as u8);
    p = p.next;
  }
}

function substCalleeReqForCall(reqExpr: AstNode, calleeParams: AstNode?, callArgs: AstNode?): AstNode? {
  let cur = cloneAstTree(reqExpr, 0);
  if (cur == null) return null;
  let cp = calleeParams;
  let ca = callArgs;
  while (cp != null && ca != null) {
    if (ca.kind == NodeKind.Ident) {
      let pn = cp.nameView();
      let an = ca.nameView();
      if (!pn.equals(an)) {
        let sub = cloneAstSubstIdent(cur, pn.data as usize, pn.len as i32, an.data as usize, an.len as i32);
        if (sub != null) cur = sub;
      }
    }
    cp = cp.next;
    ca = ca.next;
  }
  return cur;
}

class CallVcCounter {
  idx: i32;
  constructor() {
    this.idx = 0;
  }
}

class LeanPathCond {
  expr: AstNode;
  negated: bool;
  next: LeanPathCond?;
  constructor(expr: AstNode, negated: bool, next: LeanPathCond?) {
    this.expr = expr;
    this.negated = negated;
    this.next = next;
  }
}

function stmtAlwaysExitsLean(st: AstNode?): bool {
  if (st == null) return false;
  if (st.kind == NodeKind.Return) return true;
  if (st.kind == NodeKind.Block) {
    let c = st.firstChild;
    while (c != null) {
      if (stmtAlwaysExitsLean(c)) return true;
      c = c.next;
    }
  }
  return false;
}

function emitCallVcsInExpr(
  b: ByteBuffer,
  e: AstNode?,
  caller: AstNode,
  callerBag: LeanContractBag,
  path: LeanPathCond?,
  prog: AstNode,
  counter: CallVcCounter,
  depth: i32
): void {
  if (e == null || depth > 24) return;
  if (e.kind == NodeKind.Call && e.left != null && e.left.kind == NodeKind.Ident) {
    let callee = findFnByName(prog, e.left.nameView());
    if (callee != null && callee != caller) {
      let calleeBag = new LeanContractBag();
      collectFnContractsForLean(callee, calleeBag);
      let req = calleeBag.reqHead;
      while (req != null) {
        let goal = substCalleeReqForCall(req.expr, callee.firstChild, e.firstChild);
        if (goal != null) {
          let callerClean = stripModulePrefix(caller.nameView());
          let calleeClean = stripModulePrefix(callee.nameView());
          b.writeString("theorem " as u8*);
          b.writeView(callerClean);
          b.writeString("_call_" as u8*);
          b.writeView(calleeClean);
          b.writeByte('_' as u8);
          b.writeDecimalI32(counter.idx);
          emitLeanFnParams(b, caller);
          let rq = callerBag.reqHead;
          let rqIdx: i32 = 0;
          while (rq != null) {
            b.writeString(" (h" as u8*);
            b.writeDecimalI32(rqIdx);
            b.writeString(" : " as u8*);
            writeLeanExpr(b, rq.expr, true, 0);
            b.writeByte(')' as u8);
            rqIdx += 1;
            rq = rq.next;
          }
          let pc = path;
          let pIdx: i32 = 0;
          while (pc != null) {
            b.writeString(" (h_path" as u8*);
            b.writeDecimalI32(pIdx);
            b.writeString(" : " as u8*);
            if (pc.negated) {
              b.writeString("Not " as u8*);
              writeLeanExpr(b, pc.expr, true, 0);
            } else {
              writeLeanExpr(b, pc.expr, true, 0);
            }
            b.writeByte(')' as u8);
            pIdx += 1;
            pc = pc.next;
          }
          b.writeString(" :\n  " as u8*);
          writeLeanExpr(b, goal, true, 0);
          b.writeString(" := by\n" as u8*);
          if (gLeanBitVec) b.writeString("  bv_decide\n\n" as u8*);
          else b.writeString("  omega\n\n" as u8*);
          counter.idx = counter.idx + 1;
        }
        req = req.next;
      }
    }
    let arg = e.firstChild;
    while (arg != null) {
      emitCallVcsInExpr(b, arg, caller, callerBag, path, prog, counter, depth + 1);
      arg = arg.next;
    }
    return;
  }
  emitCallVcsInExpr(b, e.left, caller, callerBag, path, prog, counter, depth + 1);
  emitCallVcsInExpr(b, e.right, caller, callerBag, path, prog, counter, depth + 1);
}

function emitCallVcsInStmt(
  b: ByteBuffer,
  st: AstNode?,
  caller: AstNode,
  callerBag: LeanContractBag,
  path: LeanPathCond?,
  prog: AstNode,
  counter: CallVcCounter,
  depth: i32
): void {
  if (st == null || depth > 24) return;
  let k = st.kind;
  if (k == NodeKind.Block) {
    let curPath = path;
    let c = st.firstChild;
    while (c != null) {
      emitCallVcsInStmt(b, c, caller, callerBag, curPath, prog, counter, depth + 1);
      if (c.kind == NodeKind.If && c.extra == null && stmtAlwaysExitsLean(c.right)) {
        let cond = c.left;
        if (cond != null) {
          curPath = new LeanPathCond(cond, true, curPath);
        }
      }
      c = c.next;
    }
    return;
  }
  if (k == NodeKind.Return || k == NodeKind.ExprStmt) {
    emitCallVcsInExpr(b, st.left, caller, callerBag, path, prog, counter, 0);
    return;
  }
  if (k == NodeKind.Let) {
    emitCallVcsInExpr(b, st.right, caller, callerBag, path, prog, counter, 0);
    return;
  }
  if (k == NodeKind.If) {
    let cond = st.left;
    emitCallVcsInExpr(b, cond, caller, callerBag, path, prog, counter, 0);
    let thenPath = new LeanPathCond(cond, false, path) if cond != null else path;
    let elsePath = new LeanPathCond(cond, true, path) if cond != null else path;
    emitCallVcsInStmt(b, st.right, caller, callerBag, thenPath, prog, counter, depth + 1);
    emitCallVcsInStmt(b, st.extra, caller, callerBag, elsePath, prog, counter, depth + 1);
  }
}

function emitLeanFn(b: ByteBuffer, fn: AstNode, prog: AstNode): void {
  let rawNm = fn.nameView();
  if (isInternalCompilerName(rawNm)) return;
  let nm = stripModulePrefix(rawNm);
  let bag = new LeanContractBag();
  collectFnContractsForLean(fn, bag);

  if ((fn.op & DECL_FLAG_DECLARE) != 0 || fn.right == null) {
    b.writeString("opaque " as u8*);
    b.writeView(nm);
    emitLeanFnParams(b, fn);
    b.writeString(" : " as u8*);
    writeLeanType(b, fn.extra);
    b.writeString("\n\n" as u8*);
    return;
  }

  let loopNode = findTopLevelLoop(fn.right);
  let loopVars: LeanVarList? = null;
  let emittedLoopHelper = false;
  if (loopNode != null) {
    loopVars = emitTailRecLoopHelper(b, fn, nm, loopNode);
    if (loopVars != null) emittedLoopHelper = true;
  }

  b.writeString("def " as u8*);
  b.writeView(nm);
  emitLeanFnParams(b, fn);
  b.writeString(" : " as u8*);
  writeLeanType(b, fn.extra);
  b.writeString(" :=\n" as u8*);
  let body = fn.right;
  if (emittedLoopHelper && loopNode != null && body != null && body.kind == NodeKind.Block) {
    let st = body.firstChild;
    while (st != null && st != loopNode) {
      if (st.kind == NodeKind.Let) {
        writeIndent(b, 1);
        b.writeString("let " as u8*);
        b.writeView(st.nameView());
        b.writeString(" := " as u8*);
        writeLeanExpr(b, st.right, false, 0);
        b.writeByte('\n' as u8);
      }
      st = st.next;
    }
    let initLet = loopNode.extra;
    if (loopNode.kind == NodeKind.For && initLet != null && initLet.kind == NodeKind.Let) {
      writeIndent(b, 1);
      b.writeString("let " as u8*);
      b.writeView(initLet.nameView());
      b.writeString(" := " as u8*);
      writeLeanExpr(b, initLet.right, false, 0);
      b.writeByte('\n' as u8);
    }
    writeIndent(b, 1);
    b.writeView(nm);
    b.writeString("_loop" as u8*);
    emitLeanLoopCallArgs(b, fn, loopVars);
    b.writeByte('\n' as u8);
  } else if (body != null && body.kind == NodeKind.Block) {
    emitLeanStmtList(b, body.firstChild, 1, 0);
  } else {
    emitLeanStmtList(b, body, 1, 0);
  }
  b.writeByte('\n' as u8);

  // Emit per-call-site precondition proof obligation theorems for top-level straight-line calls.
  if (!bag.hasLoop) {
    let vcCounter = new CallVcCounter();
    emitCallVcsInStmt(b, fn.right, fn, bag, null, prog, vcCounter, 0);
  }

  // Emit one theorem per `ensure` clause with all `require` clauses as hypotheses.
  let ens = bag.ensHead;
  let ensIdx: i32 = 0;
  while (ens != null) {
    b.writeString("theorem " as u8*);
    b.writeView(nm);
    b.writeString("_ensures_" as u8*);
    b.writeDecimalI32(ensIdx);
    emitLeanFnParams(b, fn);
    let rq = bag.reqHead;
    let rqIdx: i32 = 0;
    while (rq != null) {
      b.writeString(" (h" as u8*);
      b.writeDecimalI32(rqIdx);
      b.writeString(" : " as u8*);
      writeLeanExpr(b, rq.expr, true, 0);
      b.writeByte(')' as u8);
      rqIdx += 1;
      rq = rq.next;
    }
    b.writeString(" :\n  let result := " as u8*);
    b.writeView(nm);
    let p = fn.firstChild;
    while (p != null) {
      b.writeByte(' ' as u8);
      b.writeView(p.nameView());
      p = p.next;
    }
    b.writeString("\n  " as u8*);
    writeLeanExpr(b, ens.expr, true, 0);
    b.writeString(" := by\n" as u8*);
    if (bag.hasLoop) {
      if (!gLeanAllowSorry) {
        diagErrorAtFileId(fn.fileId, fn.line, fn.col, String.fromCString("emit=lean: loop ensures theorem requires --lean-allow-sorry" as usize));
      }
      b.writeString("  sorry\n\n" as u8*);
    } else if (gLeanBitVec) {
      b.writeString("  unfold " as u8*);
      b.writeView(nm);
      b.writeString("; bv_decide\n\n" as u8*);
    } else {
      b.writeString("  unfold " as u8*);
      b.writeView(nm);
      b.writeString("; split <;> omega\n\n" as u8*);
    }
    ensIdx += 1;
    ens = ens.next;
  }
}

function emitLeanStruct(b: ByteBuffer, decl: AstNode): void {
  let rawNm = decl.nameView();
  if (isInternalCompilerName(rawNm) || decl.left != null) return;
  let nm = stripModulePrefix(rawNm);
  b.writeString("structure " as u8*);
  b.writeView(nm);
  b.writeString(" where\n" as u8*);
  let ch = decl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Field) {
      b.writeString("  " as u8*);
      b.writeView(ch.nameView());
      b.writeString(" : " as u8*);
      writeLeanType(b, ch.typeNode);
      b.writeByte('\n' as u8);
    }
    ch = ch.next;
  }
  b.writeByte('\n' as u8);
}

function emitLeanEnum(b: ByteBuffer, decl: AstNode): void {
  let rawNm = decl.nameView();
  if (isInternalCompilerName(rawNm)) return;
  let nm = stripModulePrefix(rawNm);
  b.writeString("inductive " as u8*);
  b.writeView(nm);
  b.writeString(" where\n" as u8*);
  let ch = decl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Field || ch.kind == NodeKind.Ident) {
      b.writeString("  | " as u8*);
      b.writeView(ch.nameView());
      b.writeByte('\n' as u8);
    }
    ch = ch.next;
  }
  b.writeString("  deriving Repr, DecidableEq\n\n" as u8*);
}

function countParForInNode(node: AstNode?, depth: i32): i32 {
  if (node == null || depth > 64) return 0;
  let count: i32 = 0;
  if (node.kind == NodeKind.Call && node.left != null && node.left.kind == NodeKind.Ident) {
    let nv = stripModulePrefix(node.left.nameView());
    if (nv.equals("parFor") || nv.equals("parMap")) {
      count += 1;
    }
  }
  count += countParForInNode(node.left, depth + 1);
  count += countParForInNode(node.right, depth + 1);
  count += countParForInNode(node.extra, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    count += countParForInNode(ch, depth + 1);
    ch = ch.next;
  }
  return count;
}

export function emitLean(prog: AstNode): ByteBuffer {
  let b = new ByteBuffer(2048);
  b.writeString("-- Generated by `msc --emit=lean`\n" as u8*);
  if (gLeanBitVec) {
    b.writeString("import Std.Tactic.BVDecide\n" as u8*);
  }
  b.writeString("set_option linter.unusedVariables false\n" as u8*);
  b.writeString("namespace ModelScript\n\n" as u8*);

  let entryFileId: i32 = -1;
  let entryPath = String.new(gLeanEntryPathPtr, gLeanEntryPathLen);
  let scan = prog.firstChild;
  while (scan != null) {
    if (scan.fileId > 0) {
      if (entryPath.len > 0) {
        let fp = diagFilePathForId(scan.fileId);
        if (fp.equals(entryPath) || fp.endsWith(entryPath)) {
          entryFileId = scan.fileId;
          break;
        }
      } else {
        entryFileId = scan.fileId;
        break;
      }
    }
    scan = scan.next;
  }

  let cur = prog.firstChild;
  while (cur != null) {
    if (entryFileId < 0 || cur.fileId == entryFileId) {
      if (cur.kind == NodeKind.Enum) {
        emitLeanEnum(b, cur);
      } else if (cur.kind == NodeKind.Struct || cur.kind == NodeKind.Class) {
        emitLeanStruct(b, cur);
      } else if (cur.kind == NodeKind.Fn && cur.left == null) {
        if (gLeanUnprovedOnly && hasVerifiedCertForFn(cur.nameView())) {
          b.writeString("-- discharged by TCB ProofCert: " as u8*);
          b.writeView(stripModulePrefix(cur.nameView()));
          b.writeString("\n" as u8*);
        } else {
          emitLeanFn(b, cur, prog);
        }
      }
    }
    cur = cur.next;
  }

  // Emit machine-checkable Lean 4 disjointness proof certificates for `parFor`/`parMap` calls
  let pfCount: i32 = 0;
  let pfScan = prog.firstChild;
  while (pfScan != null) {
    if ((entryFileId < 0 || pfScan.fileId == entryFileId) && pfScan.kind == NodeKind.Fn) {
      let localCount = countParForInNode(pfScan.right, 0);
      let k: i32 = 0;
      while (k < localCount) {
        b.writeString("theorem parFor_disjoint_" as u8*);
        b.writeDecimalI32(pfCount);
        b.writeString(" (i1 i2 stride j1 j2 : Int) (hneq : i1 ≠ i2) (hs : stride > 0) (hj1 : 0 ≤ j1 ∧ j1 < stride) (hj2 : 0 ≤ j2 ∧ j2 < stride) : i1 * stride + j1 ≠ i2 * stride + j2 := by\n" as u8*);
        b.writeString("  intro heq\n  have hdiff : (i1 - i2) * stride = j2 - j1 := by omega\n  have hbound : -stride < j2 - j1 ∧ j2 - j1 < stride := by omega\n  by_cases hlt : i1 < i2\n  · have : (i1 - i2) * stride ≤ -stride := by nlinarith\n    omega\n  · have hgt : i2 < i1 := by omega\n    have : (i1 - i2) * stride ≥ stride := by nlinarith\n    omega\n\n" as u8*);
        pfCount += 1;
        k += 1;
      }
    }
    pfScan = pfScan.next;
  }

  b.writeString("end ModelScript\n" as u8*);
  return b;
}

export function captureLeanFromProgram(prog: AstNode): void {
  if (!gEmitLeanMode) return;
  gCapturedLean = emitLean(prog);
}
