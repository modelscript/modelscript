// SPDX-License-Identifier: AGPL-3.0-or-later
// Untargeted JSON map literal inference (`let m = { "a": 1, "b": 2 };` -> `HashMap<String, i32>`, NO `#` sigil)
// and `Vector.of([a, b])` / `HashSet.of([a, b])` / targeted `HashSet<T> = [a, b]` helper rewriting.
// Stage-0 safe: no generics, no 6-char *Mark locals, no ternary string literals.
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
  NodeKind,
  appendChild,
  makeBlock,
  makeCall,
  makeIdent,
  makeIdentView,
  makeInt,
  makeLetView,
  makeType,
  newNode,
} from "../ir/ast";
import { cloneAstTree } from "../ir/clone";
import { freshIndexedName } from "../ir/names";
import { TK_MINUS, TK_PLUS } from "../parse/tokens";

// Optional flag bit `syntax/queries.ms` may set on `NodeKind.Prop` when the key token was `LEX_STR`.
export const PROP_FLAG_STRING_KEY: i32 = 1;

let gCollLitTmpCounter: i32 = 0;

function freshCollLitTmp(): String {
  let id = gCollLitTmpCounter;
  gCollLitTmpCounter += 1;
  return freshIndexedName(String.fromCString("__cl_" as usize), id);
}

function isIdentCharByte(b: u8): bool {
  return (
    (b >= 97u8 && b <= 122u8) || // a-z
    (b >= 65u8 && b <= 90u8) ||  // A-Z
    (b >= 48u8 && b <= 57u8) ||  // 0-9
    b == 95u8 ||                 // _
    b == 36u8                    // $
  );
}

// Returns true when `prop` came from a quoted string key (e.g. `"a": 1`) rather than an
// identifier key (`a: 1`). Never conflicts with struct/record literals or anonymous records.
export function isStringKeyedProp(prop: AstNode?): bool {
  if (prop == null || prop.kind != NodeKind.Prop) return false;
  if ((prop.op & PROP_FLAG_STRING_KEY) != 0) return true;
  if (prop.namePtr == 0 || prop.nameLen < 0) return false;
  if (prop.nameLen == 0) return true; // Empty key `""` cannot be an identifier.
  unsafe {
    let b = prop.namePtr as u8*;
    let len = prop.nameLen;
    // Unescaped string keys from `decodeEscapes` are zero-copy slices inside `"..."`.
    if (prop.namePtr > 1 && ((prop.namePtr - 1) as u8*)[0] == 34u8 && b[len] == 34u8) {
      return true;
    }
    // Escaped/decoded keys that contain non-identifier characters or start with a digit.
    if (b[0] >= 48u8 && b[0] <= 57u8) return true;
    let i = 0;
    while (i < len) {
      if (!isIdentCharByte(b[i])) return true;
      i += 1;
    }
  }
  return false;
}

// Returns true when `node` is an untargeted JSON object literal `{ "k1": v1, ... }` with:
// - no explicit type name (`node.left == null`, `node.extra == null`)
// - at least one `NodeKind.Prop` entry
// - all entries string-keyed (so `{ a: 1, b: 2 }` and `Point { x: 1, y: 2 }` are untouched).
export function isUntargetedStringKeyedMapLit(node: AstNode?): bool {
  if (node == null || node.kind != NodeKind.RecordLit) return false;
  if (node.left != null || node.extra != null) return false;
  let prop = node.firstChild;
  if (prop == null) return false;
  let count = 0;
  while (prop != null) {
    if (prop.kind != NodeKind.Prop || prop.right == null) return false;
    if (!isStringKeyedProp(prop)) return false;
    count += 1;
    prop = prop.next;
  }
  return count > 0;
}

function makeHashMapTypeNode(keyTy: AstNode, valTy: AstNode, line: i32, col: i32): AstNode {
  let hm = makeType("HashMap" as usize, 7, line, col);
  appendChild(hm, keyTy);
  appendChild(hm, valTy);
  return hm;
}

function makeVectorTypeNode(elemTy: AstNode, line: i32, col: i32): AstNode {
  let vec = makeType("Vector" as usize, 6, line, col);
  appendChild(vec, elemTy);
  return vec;
}

function makeHashSetTypeNode(elemTy: AstNode, line: i32, col: i32): AstNode {
  let hs = makeType("HashSet" as usize, 7, line, col);
  appendChild(hs, elemTy);
  return hs;
}

function typeNodesEqualSimple(a: AstNode?, b: AstNode?, depth: i32): bool {
  if (a == null || b == null || depth > 16) return false;
  if (a.kind != b.kind) return false;
  if (a.nameLen != b.nameLen) return false;
  if (a.nameLen > 0 && !bytesSliceEqual(a.namePtr, a.nameLen, b.namePtr, b.nameLen)) return false;
  let ca = a.firstChild;
  let cb = b.firstChild;
  while (ca != null && cb != null) {
    if (!typeNodesEqualSimple(ca, cb, depth + 1)) return false;
    ca = ca.next;
    cb = cb.next;
  }
  return ca == null && cb == null;
}

function isPrimTypeNamed(ty: AstNode, namePtr: usize, nameLen: i32): bool {
  return ty.kind == NodeKind.TypeNamed && ty.firstChild == null && ty.nameLen == nameLen && bytesSliceEqual(ty.namePtr, ty.nameLen, namePtr, nameLen);
}

// Merges two inferred element/value types, widening compatible numeric primitives.
function widenCollElemTypes(a: AstNode, b: AstNode): AstNode? {
  if (typeNodesEqualSimple(a, b, 0)) return a;
  let aI32 = isPrimTypeNamed(a, "i32" as usize, 3);
  let bI32 = isPrimTypeNamed(b, "i32" as usize, 3);
  let aI64 = isPrimTypeNamed(a, "i64" as usize, 3);
  let bI64 = isPrimTypeNamed(b, "i64" as usize, 3);
  let aF32 = isPrimTypeNamed(a, "f32" as usize, 3);
  let bF32 = isPrimTypeNamed(b, "f32" as usize, 3);
  let aF64 = isPrimTypeNamed(a, "f64" as usize, 3);
  let bF64 = isPrimTypeNamed(b, "f64" as usize, 3);
  if ((aI32 && bI64) || (aI64 && bI32)) {
    return makeType("i64" as usize, 3, a.line, a.col);
  }
  if ((aF32 && bF64) || (aF64 && bF32)) {
    return makeType("f64" as usize, 3, a.line, a.col);
  }
  if ((aI32 || aI64 || aF32) && bF64) {
    return makeType("f64" as usize, 3, a.line, a.col);
  }
  if (aF64 && (bI32 || bI64 || bF32)) {
    return makeType("f64" as usize, 3, a.line, a.col);
  }
  return null;
}

// Infers the AST type node of a literal expression inside a map or collection literal.
export function inferCollValueType(expr: AstNode?, depth: i32): AstNode? {
  if (expr == null || depth > 16) return null;
  let k = expr.kind;
  let ln = expr.line;
  let cl = expr.col;

  if (k == NodeKind.Int) {
    let maxU32 = ((1 as i64) << (32 as i64)) - (1 as i64);
    let minI32 = (0 as i64) - ((1 as i64) << (31 as i64));
    if ((expr.intVal64 as i32) == expr.intVal && (expr.intVal64 > maxU32 || expr.intVal64 < minI32)) {
      return makeType("i64" as usize, 3, ln, cl);
    }
    return makeType("i32" as usize, 3, ln, cl);
  }
  if (k == NodeKind.Float) {
    if (expr.op == 1) return makeType("f32" as usize, 3, ln, cl);
    return makeType("f64" as usize, 3, ln, cl);
  }
  if (k == NodeKind.Bool) {
    return makeType("bool" as usize, 4, ln, cl);
  }
  if (k == NodeKind.Str || k == NodeKind.Fstr || k == NodeKind.Template) {
    return makeType("String" as usize, 6, ln, cl);
  }
  if (k == NodeKind.Unary && (expr.op == TK_MINUS || expr.op == TK_PLUS)) {
    return inferCollValueType(expr.left, depth + 1);
  }
  if (k == NodeKind.Cast || k == NodeKind.NewExpr) {
    if (expr.typeNode != null) return cloneAstTree(expr.typeNode, 0);
    return null;
  }
  if (k == NodeKind.RecordLit) {
    let rl = expr.left;
    if (rl != null && rl.kind == NodeKind.Ident && rl.nameLen > 0) {
      let rt = makeType(rl.namePtr, rl.nameLen, ln, cl);
      let ex = expr.extra;
      while (ex != null) {
        let cp = cloneAstTree(ex, 0);
        if (cp != null) appendChild(rt, cp);
        ex = ex.next;
      }
      return rt;
    }
    if (isUntargetedStringKeyedMapLit(expr)) {
      return inferUntargetedMapLitType(expr);
    }
    return null;
  }
  if (k == NodeKind.ArrayLit && expr.op == 0 && expr.firstChild != null) {
    let elemTy = inferArrayElemType(expr.firstChild, depth + 1);
    if (elemTy != null) {
      return makeVectorTypeNode(elemTy, ln, cl);
    }
  }
  return null;
}

// Infers a common element type across a linked list of element AST nodes.
export function inferArrayElemType(firstElem: AstNode?, depth: i32): AstNode? {
  if (firstElem == null || depth > 16) return null;
  let cur: AstNode? = firstElem;
  let acc: AstNode? = null;
  while (cur != null) {
    let nextTy = inferCollValueType(cur, depth + 1);
    if (nextTy == null) return null;
    if (acc == null) {
      acc = nextTy;
    } else {
      acc = widenCollElemTypes(acc, nextTy);
      if (acc == null) return null;
    }
    cur = cur.next;
  }
  return acc;
}

// Infers `HashMap<String, V>` for an untargeted string-keyed map literal `{ "a": 1, "b": 2 }`
// (NO `#` sigil). Returns `null` if `node` is not a string-keyed map literal or if value types conflict.
export function inferUntargetedMapLitType(node: AstNode?): AstNode? {
  if (!isUntargetedStringKeyedMapLit(node) || node == null) return null;
  let prop = node.firstChild;
  let valTy: AstNode? = null;
  while (prop != null) {
    let pv = inferCollValueType(prop.right, 0);
    if (pv == null) return null;
    if (valTy == null) {
      valTy = pv;
    } else {
      valTy = widenCollElemTypes(valTy, pv);
      if (valTy == null) return null;
    }
    prop = prop.next;
  }
  if (valTy == null) return null;
  let keyTy = makeType("String" as usize, 6, node.line, node.col);
  return makeHashMapTypeNode(keyTy, valTy, node.line, node.col);
}

function progHasTypeNamed(prog: AstNode, namePtr: usize, nameLen: i32): bool {
  let cur = prog.firstChild;
  while (cur != null) {
    if (
      (cur.kind == NodeKind.Class || cur.kind == NodeKind.Struct) &&
      cur.nameLen == nameLen &&
      bytesSliceEqual(cur.namePtr, cur.nameLen, namePtr, nameLen)
    ) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

// Annotates an untargeted `let m = { "a": 1, "b": 2 };` declaration with the inferred
// `HashMap<String, V>` type node so existing target-typed lowering in `passes/new-expr.ms`
// lowers it identically to `let m: HashMap<String, i32> = { "a": 1, "b": 2 };`.
// Returns true when an annotation was inserted.
export function annotateUntargetedMapLitLet(prog: AstNode, letNode: AstNode?): bool {
  if (letNode == null) return false;
  if (letNode.kind != NodeKind.Let && letNode.kind != NodeKind.GlobalLet) return false;
  if (letNode.typeNode != null || letNode.right == null) return false;
  if (!isUntargetedStringKeyedMapLit(letNode.right)) return false;
  if (!progHasTypeNamed(prog, "HashMap" as usize, 7)) return false;
  let inferred = inferUntargetedMapLitType(letNode.right);
  if (inferred == null) return false;
  letNode.typeNode = inferred;
  return true;
}

function isStaticCollOfCall(node: AstNode, typePtr: usize, typeLen: i32): bool {
  if (node.kind != NodeKind.Call) return false;
  let cal = node.left;
  if (cal == null || cal.kind != NodeKind.Member) return false;
  if (cal.nameLen != 2 || !bytesSliceEqual(cal.namePtr, 2, "of" as usize, 2)) return false;
  let recv = cal.left;
  if (recv == null || recv.kind != NodeKind.Ident) return false;
  return recv.nameLen == typeLen && bytesSliceEqual(recv.namePtr, recv.nameLen, typePtr, typeLen);
}

function buildCollFromElems(
  node: AstNode,
  collTypeNamePtr: usize,
  collTypeNameLen: i32,
  addMethodPtr: usize,
  addMethodLen: i32,
  elemTy: AstNode,
  firstElem: AstNode?
): void {
  let ln = node.line;
  let cl = node.col;
  let fid = node.fileId;
  let count = 0;
  let cntCur = firstElem;
  while (cntCur != null) {
    count += 1;
    cntCur = cntCur.next;
  }
  let initCap = 8;
  if (count * 2 > initCap) initCap = count * 2;

  let collTy = makeType(collTypeNamePtr, collTypeNameLen, ln, cl);
  let elemCopy = cloneAstTree(elemTy, 0);
  if (elemCopy != null) appendChild(collTy, elemCopy);

  let newExpr = newNode(NodeKind.NewExpr, ln, cl);
  newExpr.fileId = fid;
  newExpr.typeNode = collTy;
  newExpr.firstChild = makeInt(initCap, ln, cl);

  let tmp = freshCollLitTmp();
  let letStmt = makeLetView(tmp, newExpr, ln, cl);
  letStmt.fileId = fid;
  letStmt.typeNode = cloneAstTree(collTy, 0);

  let blk = makeBlock(ln, cl);
  blk.fileId = fid;
  appendChild(blk, letStmt);

  let el = firstElem;
  while (el != null) {
    let nxt = el.next;
    el.next = null;
    let mem = newNode(NodeKind.Member, el.line, el.col);
    mem.fileId = el.fileId;
    mem.left = makeIdentView(tmp, el.line, el.col);
    mem.namePtr = addMethodPtr;
    mem.nameLen = addMethodLen;
    let addCall = makeCall(mem, el.line, el.col);
    addCall.fileId = el.fileId;
    appendChild(addCall, el);
    let es = newNode(NodeKind.ExprStmt, el.line, el.col);
    es.fileId = el.fileId;
    es.left = addCall;
    appendChild(blk, es);
    el = nxt;
  }
  appendChild(blk, makeIdentView(tmp, ln, cl));

  node.kind = NodeKind.Block;
  node.op = 0;
  node.left = null;
  node.right = null;
  node.extra = null;
  node.typeNode = null;
  node.firstChild = blk.firstChild;
}

// Rewrites `Vector.of([a, b])` / `Vector.of(a, b)` and `HashSet.of([a, b])` / `HashSet.of(a, b)`
// calls in place into heap/arena construction followed by `.push(e)` / `.add(e)` statements.
// Returns true when rewritten.
export function rewriteCollOfCall(prog: AstNode, node: AstNode?): bool {
  if (node == null || node.kind != NodeKind.Call) return false;
  let isVec = isStaticCollOfCall(node, "Vector" as usize, 6);
  let isSet = !isVec && isStaticCollOfCall(node, "HashSet" as usize, 7);
  if (!isVec && !isSet) return false;
  if (isVec && !progHasTypeNamed(prog, "Vector" as usize, 6)) return false;
  if (isSet && !progHasTypeNamed(prog, "HashSet" as usize, 7)) return false;

  // Accept either `Vector.of([a, b])` (single ArrayLit arg) or `Vector.of(a, b)` (variadic args).
  let firstElem: AstNode? = node.firstChild;
  if (firstElem != null && firstElem.next == null && firstElem.kind == NodeKind.ArrayLit && firstElem.op == 0) {
    firstElem = firstElem.firstChild;
  }

  let elemTy: AstNode? = node.extra;
  if (elemTy == null && firstElem != null) {
    elemTy = inferArrayElemType(firstElem, 0);
  }
  if (elemTy == null) return false;

  if (isVec) {
    buildCollFromElems(node, "Vector" as usize, 6, "push" as usize, 4, elemTy, firstElem);
  } else {
    buildCollFromElems(node, "HashSet" as usize, 7, "add" as usize, 3, elemTy, firstElem);
  }
  return true;
}

// Rewrites a targeted `HashSet<T>` array literal (`let s: HashSet<i32> = [1, 2, 3];`) in place.
// Returns true when rewritten.
export function rewriteTargetedHashSetLit(prog: AstNode, expr: AstNode?, expectedTy: AstNode?): bool {
  if (expr == null || expectedTy == null) return false;
  if (expr.kind != NodeKind.ArrayLit || expr.op != 0) return false;
  if (expectedTy.kind != NodeKind.TypeNamed || expectedTy.firstChild == null) return false;
  if (expectedTy.nameLen != 7 || !bytesSliceEqual(expectedTy.namePtr, 7, "HashSet" as usize, 7)) return false;
  if (!progHasTypeNamed(prog, "HashSet" as usize, 7)) return false;
  let elemTy = expectedTy.firstChild;
  if (elemTy == null) return false;
  buildCollFromElems(expr, "HashSet" as usize, 7, "add" as usize, 3, elemTy, expr.firstChild);
  return true;
}

// Recursively walks a statement subtree, annotating untargeted `let m = { "k": v };` declarations
// and rewriting `Vector.of(...)` / `HashSet.of(...)` / targeted `HashSet<T> = [...]` literals.
// Returns the number of rewrites performed.
export function rewriteCollLiteralsInStmt(prog: AstNode, stmt: AstNode?, depth: i32): i32 {
  if (stmt == null || depth > 64) return 0;
  let count = 0;
  let k = stmt.kind;

  if (k == NodeKind.Let || k == NodeKind.GlobalLet) {
    if (annotateUntargetedMapLitLet(prog, stmt)) {
      count += 1;
    } else if (stmt.typeNode != null && stmt.right != null) {
      if (rewriteTargetedHashSetLit(prog, stmt.right, stmt.typeNode)) {
        count += 1;
      }
    }
    if (stmt.right != null) {
      count += rewriteCollLiteralsInStmt(prog, stmt.right, depth + 1);
    }
    return count;
  }
  if (k == NodeKind.Call) {
    if (rewriteCollOfCall(prog, stmt)) {
      return count + 1;
    }
    count += rewriteCollLiteralsInStmt(prog, stmt.left, depth + 1);
    let arg = stmt.firstChild;
    while (arg != null) {
      count += rewriteCollLiteralsInStmt(prog, arg, depth + 1);
      arg = arg.next;
    }
    return count;
  }
  if (k == NodeKind.Block) {
    let ch = stmt.firstChild;
    while (ch != null) {
      count += rewriteCollLiteralsInStmt(prog, ch, depth + 1);
      ch = ch.next;
    }
    return count;
  }
  if (k == NodeKind.If || k == NodeKind.ComptimeIf) {
    count += rewriteCollLiteralsInStmt(prog, stmt.right, depth + 1);
    count += rewriteCollLiteralsInStmt(prog, stmt.extra, depth + 1);
    return count;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn || k == NodeKind.With) {
    count += rewriteCollLiteralsInStmt(prog, stmt.right, depth + 1);
    return count;
  }
  if (k == NodeKind.For) {
    count += rewriteCollLiteralsInStmt(prog, stmt.firstChild, depth + 1);
    return count;
  }
  if (k == NodeKind.Match) {
    let arm = stmt.firstChild;
    while (arm != null) {
      count += rewriteCollLiteralsInStmt(prog, arm.right, depth + 1);
      arm = arm.next;
    }
    return count;
  }
  if (k == NodeKind.ExprStmt || k == NodeKind.Return || k == NodeKind.Throw) {
    count += rewriteCollLiteralsInStmt(prog, stmt.left, depth + 1);
    return count;
  }
  if (k == NodeKind.Assign) {
    count += rewriteCollLiteralsInStmt(prog, stmt.right, depth + 1);
    return count;
  }
  if (k == NodeKind.Lambda) {
    count += rewriteCollLiteralsInStmt(prog, stmt.right, depth + 1);
    return count;
  }
  return count;
}

// Program-wide pass over top-level declarations and function bodies.
export function rewriteCollLiteralsInProgram(prog: AstNode): i32 {
  let count = 0;
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null && !(cur.extLen > 0 && cur.left != null)) {
      count += rewriteCollLiteralsInStmt(prog, cur.right, 0);
    } else if (cur.kind == NodeKind.GlobalLet) {
      if (annotateUntargetedMapLitLet(prog, cur)) {
        count += 1;
      } else if (cur.typeNode != null && cur.right != null) {
        if (rewriteTargetedHashSetLit(prog, cur.right, cur.typeNode)) {
          count += 1;
        }
      }
    }
    cur = cur.next;
  }
  return count;
}
