// SPDX-License-Identifier: AGPL-3.0-or-later
// Default arena runtime initialization pass for hosted entry points (`main` and `export function test_*`).
import { String } from "@modelscript/std/text/string";
import {
  AstNode,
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

// Injects an idempotent `arenaInit(16);` call at entry of hosted `main()` and `export function test_*()`
// functions when `arenaInit` is available in `prog`, unless `isFreestanding` is true, the function carries
// `@noRuntimeInit`, or the function body already calls `arenaInit(...)`.
export function injectDefaultArenaInit(prog: AstNode, isFreestanding: bool): void {
  if (isFreestanding) return;
  if (getPkgTarget().equals(String.fromCString("posix" as usize))) return;
  let arenaInitName = String.fromCString("arenaInit" as usize);
  if (!progDeclaresFn(prog, arenaInitName)) return;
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
