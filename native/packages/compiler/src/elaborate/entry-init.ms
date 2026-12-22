// SPDX-License-Identifier: AGPL-3.0-or-later
// Default arena runtime initialization pass for hosted entry points (`main` and `export function test_*`).
import { String } from "@modelscript/std/text/string";
import { diagFilePathForId } from "../diag";
import {
  AstNode,
  DECL_FLAG_ASYNC,
  DECL_FLAG_DECLARE,
  DECL_FLAG_EXPORT,
  NodeKind,
  appendChild,
  makeCall,
  makeIdentView,
  makeInt,
  newNode,
} from "../ir/ast";
import { getPkgTarget } from "../module/package";

const DEFAULT_ARENA_PAGES: i32 = 16;

export function isFreestandingTarget(): bool {
  let target = getPkgTarget();
  if (target.len == 0) return false;
  return (
    target.equals(String.fromCString("freestanding" as usize)) ||
    target.equals(String.fromCString("kernel" as usize)) ||
    target.equals(String.fromCString("baremetal" as usize)) ||
    target.equals(String.fromCString("bare-metal" as usize)) ||
    target.equals(String.fromCString("embedded" as usize)) ||
    target.startsWith(String.fromCString("arm-none" as usize)) ||
    target.startsWith(String.fromCString("thumb" as usize))
  );
}

function hasAnnotationNamed(fnNode: AstNode, targetName: String): bool {
  let ann = fnNode.typeNode;
  while (ann != null) {
    if (ann.kind == NodeKind.Annotation && ann.hasName(targetName)) {
      return true;
    }
    ann = ann.next;
  }
  return false;
}

function progDeclaresFn(prog: AstNode, targetName: String): bool {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.hasName(targetName)) {
      return true;
    }
    cur = cur.next;
  }
  return false;
}

function nodeCallsFn(node: AstNode?, targetName: String, depth: i32): bool {
  if (node == null || depth > 128) return false;
  let cur: AstNode? = node;
  while (cur != null) {
    let n = cur;
    if (n.kind == NodeKind.Call) {
      let callee = n.left;
      if (callee != null && callee.kind == NodeKind.Ident && callee.hasName(targetName)) {
        return true;
      }
    }
    if (n.typeNode != null && nodeCallsFn(n.typeNode, targetName, depth + 1)) return true;
    if (n.extra != null && nodeCallsFn(n.extra, targetName, depth + 1)) return true;
    if (n.left != null && nodeCallsFn(n.left, targetName, depth + 1)) return true;
    if (n.right != null && nodeCallsFn(n.right, targetName, depth + 1)) return true;
    if (n.firstChild != null && nodeCallsFn(n.firstChild, targetName, depth + 1)) return true;
    cur = n.next;
  }
  return false;
}

function isAutoInitEntryFn(fnNode: AstNode, mainName: String, testPrefix: String): bool {
  if (fnNode.kind != NodeKind.Fn) return false;
  if ((fnNode.op & DECL_FLAG_DECLARE) != 0) return false;
  if (fnNode.extLen > 0 && fnNode.left != null) return false;
  let body = fnNode.right;
  if (body == null || body.kind != NodeKind.Block) return false;
  if (fnNode.hasName(mainName)) return true;
  if ((fnNode.op & DECL_FLAG_EXPORT) != 0 && fnNode.nameView().startsWith(testPrefix)) return true;
  return false;
}

function isArenaRuntimeFile(path: String): bool {
  if (!path.isValid() || path.len == 0) return false;
  return (
    path.endsWith(String.fromCString("/mem/arena.ms" as usize)) ||
    path.equals(String.fromCString("mem/arena.ms" as usize)) ||
    path.endsWith(String.fromCString("/mem/bytes.ms" as usize)) ||
    path.equals(String.fromCString("mem/bytes.ms" as usize)) ||
    path.endsWith(String.fromCString("/sys/pal/wasi.ms" as usize)) ||
    path.equals(String.fromCString("sys/pal/wasi.ms" as usize)) ||
    path.contains(String.fromCString("/packages/std/src/sys/pal/" as usize))
  );
}

function isAllocatingTypeName(n: AstNode): bool {
  return (
    n.hasName(String.fromCString("String" as usize)) ||
    n.hasName(String.fromCString("Vector" as usize)) ||
    n.hasName(String.fromCString("HashMap" as usize)) ||
    n.hasName(String.fromCString("HashSet" as usize)) ||
    n.hasName(String.fromCString("ByteBuffer" as usize)) ||
    n.hasName(String.fromCString("Slice" as usize)) ||
    n.hasName(String.fromCString("Error" as usize)) ||
    n.hasName(String.fromCString("Display" as usize))
  );
}

function isAllocatingCallName(n: AstNode): bool {
  return (
    n.hasName(String.fromCString("alloc" as usize)) ||
    n.hasName(String.fromCString("scratchAlloc" as usize)) ||
    n.hasName(String.fromCString("arenaAlloc" as usize)) ||
    n.hasName(String.fromCString("rcAlloc" as usize)) ||
    n.hasName(String.fromCString("poolAlloc" as usize)) ||
    n.hasName(String.fromCString("malloc" as usize)) ||
    n.hasName(String.fromCString("printLine" as usize)) ||
    n.hasName(String.fromCString("printErrorView" as usize)) ||
    n.hasName(String.fromCString("println" as usize)) ||
    n.hasName(String.fromCString("eprintln" as usize)) ||
    n.hasName(String.fromCString("print" as usize)) ||
    n.hasName(String.fromCString("eprint" as usize)) ||
    n.hasName(String.fromCString("format" as usize)) ||
    n.hasName(String.fromCString("assertTrue" as usize)) ||
    n.hasName(String.fromCString("spawn" as usize))
  );
}

function singleNodeNeedsArenaInit(n: AstNode, depth: i32): bool {
  if (depth > 128) return true;
  let k = n.kind;
  if (
    k == NodeKind.Class ||
    k == NodeKind.NewExpr ||
    k == NodeKind.ArrayLit ||
    k == NodeKind.RecordLit ||
    k == NodeKind.Str ||
    k == NodeKind.Fstr ||
    k == NodeKind.Template ||
    k == NodeKind.Lambda ||
    k == NodeKind.Throw ||
    k == NodeKind.Try ||
    k == NodeKind.Await ||
    k == NodeKind.SymBlock
  ) {
    return true;
  }
  if (k == NodeKind.Fn && (n.op & DECL_FLAG_ASYNC) != 0) return true;
  if (n.throwsType != null) return true;
  if (k == NodeKind.TypeNamed && isAllocatingTypeName(n)) return true;
  if (k == NodeKind.Call) {
    let callee = n.left;
    if (callee != null && callee.kind == NodeKind.Ident && isAllocatingCallName(callee)) {
      return true;
    }
  }
  if (n.typeNode != null && listNeedsArenaInit(n.typeNode, depth + 1)) return true;
  if (n.extra != null && listNeedsArenaInit(n.extra, depth + 1)) return true;
  if (n.left != null && listNeedsArenaInit(n.left, depth + 1)) return true;
  if (n.right != null && listNeedsArenaInit(n.right, depth + 1)) return true;
  if (n.firstChild != null && listNeedsArenaInit(n.firstChild, depth + 1)) return true;
  return false;
}

function listNeedsArenaInit(head: AstNode?, depth: i32): bool {
  let cur: AstNode? = head;
  while (cur != null) {
    if (singleNodeNeedsArenaInit(cur, depth)) return true;
    cur = cur.next;
  }
  return false;
}

// Conservative check: returns false only when every non-arena-prelude declaration in `prog`
// is free of heap/arena allocation, reference classes, strings, closures, exceptions, async,
// symbolic blocks, and non-arena stdlib modules so pure arithmetic WASM modules stay zero-import.
function progNeedsArenaInit(prog: AstNode): bool {
  let stdMarker = String.fromCString("/packages/std/" as usize);
  let decl = prog.firstChild;
  while (decl != null) {
    if (decl.kind != NodeKind.Import) {
      let path = diagFilePathForId(decl.fileId);
      if (!isArenaRuntimeFile(path)) {
        if (path.isValid() && path.contains(stdMarker)) return true;
        if (singleNodeNeedsArenaInit(decl, 0)) return true;
      }
    }
    decl = decl.next;
  }
  return false;
}

// Injects an idempotent `arenaInit(16);` call at entry of hosted `main()` and `export function test_*()`
// functions when `arenaInit` is available in `prog`, unless `isFreestanding` is true, the program needs
// no arena initialization, the function carries `@noRuntimeInit`, or the function body already calls `arenaInit(...)`.
export function injectDefaultArenaInit(prog: AstNode, isFreestanding: bool): void {
  if (isFreestanding) return;
  if (getPkgTarget().equals(String.fromCString("posix" as usize))) return;
  let arenaInitName = String.fromCString("arenaInit" as usize);
  if (!progDeclaresFn(prog, arenaInitName)) return;
  if (!progNeedsArenaInit(prog)) return;
  let mainName = String.fromCString("main" as usize);
  let testPrefix = String.fromCString("test_" as usize);
  let noInitName = String.fromCString("noRuntimeInit" as usize);

  let cur = prog.firstChild;
  while (cur != null) {
    let fnNode = cur;
    if (isAutoInitEntryFn(fnNode, mainName, testPrefix)) {
      let body = fnNode.right;
      if (body != null && !hasAnnotationNamed(fnNode, noInitName) && !nodeCallsFn(body.firstChild, arenaInitName, 0)) {
        let callee = makeIdentView(arenaInitName, fnNode.line, fnNode.col);
        callee.fileId = fnNode.fileId;
        let call = makeCall(callee, fnNode.line, fnNode.col);
        call.fileId = fnNode.fileId;
        let arg = makeInt(DEFAULT_ARENA_PAGES, fnNode.line, fnNode.col);
        arg.fileId = fnNode.fileId;
        appendChild(call, arg);
        let stmt = newNode(NodeKind.ExprStmt, fnNode.line, fnNode.col);
        stmt.fileId = fnNode.fileId;
        stmt.left = call;
        stmt.next = body.firstChild;
        body.firstChild = stmt;
      }
    }
    cur = fnNode.next;
  }
}
