// SPDX-License-Identifier: AGPL-3.0-or-later
// Opt-in lint warning pass (`--warn`):
//   - unused local variables (`let` / `const` inside functions)
//   - unused imports (`import { ... }` / `import * as ns`)
//   - shadowed locals (inner block `let` hiding an active outer `let` in the same function)
//   - unreachable `switch`/`match` arms after an unconditional wildcard `_` or `default` arm
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import { TK_EQ } from "../parse/tokens";
import { diagWarnAtFileIdSpan } from "../diag";

const MAX_LINT_DEPTH: i32 = 256;

function isIgnoredLocalName(name: String): bool {
  if (!name.isValid() || name.len <= 0) return true;
  // Skip `_`-prefixed names (including compiler-generated `__` temps).
  if (name.data[0] == ('_' as u8)) return true;
  if (name.equals(String.fromCString("this" as usize))) return true;
  if (name.equals(String.fromCString("self" as usize))) return true;
  return false;
}

class LintLocalEntry {
  name: String;
  blockDepth: i32;
  used: bool;
  fileId: i32;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  prev: LintLocalEntry?;
}

class LintImportEntry {
  fileId: i32;
  name: String;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  used: bool;
  next: LintImportEntry?;
}

class LintPass {
  private localsHead: LintLocalEntry?;
  private blockDepth: i32;
  private importsHead: LintImportEntry?;
  private importsTail: LintImportEntry?;
  private hasImports: bool;

  constructor() {
    this.localsHead = null;
    this.blockDepth = 0;
    this.importsHead = null;
    this.importsTail = null;
    this.hasImports = false;
  }

  private emitWarn(fileId: i32, line: i32, col: i32, endLine: i32, endCol: i32, msg: String): void {
    let ln = line if line > 0 else 1;
    let cl = col if col > 0 else 1;
    diagWarnAtFileIdSpan(fileId, ln, cl, endLine, endCol, msg);
  }

  private addImport(fileId: i32, name: String, line: i32, col: i32, endLine: i32, endCol: i32): void {
    if (fileId <= 0 || !name.isValid() || name.len <= 0) return;
    if (name.data[0] == ('_' as u8)) return;
    let e = LintImportEntry {
      fileId: fileId,
      name: name,
      line: line,
      col: col,
      endLine: endLine,
      endCol: endCol,
      used: false,
      next: null,
    };
    let tail = this.importsTail;
    if (tail == null) {
      this.importsHead = e;
      this.importsTail = e;
    } else {
      tail.next = e;
      this.importsTail = e;
    }
    this.hasImports = true;
  }

  private collectImports(prog: AstNode): void {
    let decl = prog.firstChild;
    while (decl != null) {
      if (decl.kind == NodeKind.Import) {
        // Skip re-export declarations (`export { ... } from "..."`).
        if (decl.intVal == 1) {
          decl = decl.next;
          continue;
        }
        if (decl.intVal == 2) {
          // Namespace import: `import * as ns from "..."`
          if (decl.extLen > 0) {
            this.addImport(decl.fileId, decl.extView(), decl.line, decl.col, decl.getEndLine(), decl.getEndCol());
          }
        } else {
          // Named import: `import { a, b as c } from "..."`
          let spec = decl.firstChild;
          while (spec != null) {
            if (spec.kind == NodeKind.Prop) {
              let localName = spec.nameView() if spec.nameLen > 0 else spec.extView();
              let src = spec if spec.fileId > 0 else decl;
              this.addImport(decl.fileId, localName, src.line, src.col, src.getEndLine(), src.getEndCol());
            }
            spec = spec.next;
          }
        }
      }
      decl = decl.next;
    }
  }

  private markImportUsed(fileId: i32, name: String): void {
    if (!this.hasImports || fileId <= 0 || !name.isValid() || name.len <= 0) return;
    let cur = this.importsHead;
    while (cur != null) {
      if (!cur.used && cur.fileId == fileId && cur.name.equals(name)) {
        cur.used = true;
      }
      cur = cur.next;
    }
  }

  private scanImportRefsNode(n: AstNode?, curFileId: i32, depth: i32): void {
    if (n == null || depth > MAX_LINT_DEPTH) return;
    let fid = n.fileId if n.fileId > 0 else curFileId;
    let k = n.kind;
    switch (k) {
      case NodeKind.Ident:
      case NodeKind.TypeNamed:
      case NodeKind.NewExpr:
      case NodeKind.RecordLit:
      case NodeKind.Qname:
      case NodeKind.PathRec:
      case NodeKind.PathInv:
      case NodeKind.Annotation:
      case NodeKind.Is:
      case NodeKind.Cast: {
        if (n.nameLen > 0) this.markImportUsed(fid, n.nameView());
        if (n.extLen > 0) this.markImportUsed(fid, n.extView());
        break;
      }
      case NodeKind.Prop: {
        if (n.nameLen > 0) this.markImportUsed(fid, n.nameView());
        if (n.extLen > 0) this.markImportUsed(fid, n.extView());
        break;
      }
      case NodeKind.Class:
      case NodeKind.Struct:
      case NodeKind.Trait:
      case NodeKind.Impl:
      case NodeKind.Entity:
      case NodeKind.Metaclass:
      case NodeKind.Enum:
      case NodeKind.Newtype: {
        if (n.extLen > 0) this.markImportUsed(fid, n.extView());
        break;
      }
      default: {}
    }
    if (n.typeNode != null) this.scanImportRefsNode(n.typeNode, fid, depth + 1);
    if (n.throwsType != null) this.scanImportRefsNode(n.throwsType, fid, depth + 1);
    if (n.left != null) this.scanImportRefsNode(n.left, fid, depth + 1);
    if (n.right != null) this.scanImportRefsNode(n.right, fid, depth + 1);
    if (n.extra != null) this.scanImportRefsNode(n.extra, fid, depth + 1);
    let ch = n.firstChild;
    while (ch != null) {
      this.scanImportRefsNode(ch, fid, depth + 1);
      ch = ch.next;
    }
  }

  private scanImportRefs(prog: AstNode): void {
    if (!this.hasImports) return;
    let decl = prog.firstChild;
    while (decl != null) {
      if (decl.kind == NodeKind.Import) {
        // Re-exports without `from` may reference locally imported bindings.
        if (decl.intVal == 1 && decl.nameLen == 0) {
          let spec = decl.firstChild;
          while (spec != null) {
            if (spec.kind == NodeKind.Prop && spec.extLen > 0) {
              this.markImportUsed(decl.fileId, spec.extView());
            }
            spec = spec.next;
          }
        }
        decl = decl.next;
        continue;
      }
      this.scanImportRefsNode(decl, decl.fileId, 0);
      decl = decl.next;
    }
  }

  private reportUnusedImports(): void {
    let cur = this.importsHead;
    while (cur != null) {
      if (!cur.used) {
        let msg = `unused import '${cur.name}'`;
        this.emitWarn(cur.fileId, cur.line, cur.col, cur.endLine, cur.endCol, msg);
      }
      cur = cur.next;
    }
  }

  private markLocalUsed(name: String): void {
    if (!name.isValid() || name.len <= 0) return;
    let cur = this.localsHead;
    while (cur != null) {
      if (cur.name.equals(name)) {
        cur.used = true;
        return;
      }
      cur = cur.prev;
    }
  }

  private declareLocal(node: AstNode, fid: i32): void {
    if (node.op != 0 || node.nameLen <= 0) return;
    let name = node.nameView();
    if (isIgnoredLocalName(name)) return;

    // Warn if this inner-block local shadows an active outer local in the same function.
    let cur = this.localsHead;
    while (cur != null) {
      if (cur.blockDepth < this.blockDepth && cur.name.equals(name)) {
        let msg = `local variable '${name}' shadows an outer binding`;
        this.emitWarn(fid, node.line, node.col, node.getEndLine(), node.getEndCol(), msg);
        break;
      }
      cur = cur.prev;
    }

    let entry = LintLocalEntry {
      name: name,
      blockDepth: this.blockDepth,
      used: false,
      fileId: fid,
      line: node.line,
      col: node.col,
      endLine: node.getEndLine(),
      endCol: node.getEndCol(),
      prev: this.localsHead,
    };
    this.localsHead = entry;
  }

  private popLocalsTo(savedTop: LintLocalEntry?): void {
    let cur = this.localsHead;
    while (cur != null && cur != savedTop) {
      if (!cur.used) {
        let msg = `unused local variable '${cur.name}'`;
        this.emitWarn(cur.fileId, cur.line, cur.col, cur.endLine, cur.endCol, msg);
      }
      cur = cur.prev;
    }
    this.localsHead = savedTop;
  }

  private lintStmtOrExpr(node: AstNode?, fallbackFileId: i32, depth: i32): void {
    if (node == null || depth > MAX_LINT_DEPTH) return;
    let fid = node.fileId if node.fileId > 0 else fallbackFileId;
    let k = node.kind;

    switch (k) {
      case NodeKind.Ident: {
        this.markLocalUsed(node.nameView());
        return;
      }
      case NodeKind.Block: {
        let savedTop = this.localsHead;
        this.blockDepth += 1;
        let ch = node.firstChild;
        while (ch != null) {
          this.lintStmtOrExpr(ch, fid, depth + 1);
          ch = ch.next;
        }
        this.blockDepth -= 1;
        this.popLocalsTo(savedTop);
        return;
      }
      case NodeKind.Let: {
        // Walk initializer and annotations before declaring the binding so `let x = x + 1` reads outer `x`.
        if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
        if (node.extra != null) this.lintStmtOrExpr(node.extra, fid, depth + 1);
        this.declareLocal(node, fid);
        return;
      }
      case NodeKind.Assign: {
        // Plain `x = expr` writes `x` without reading it; compound assigns and member/index targets still read `x`.
        if (node.op == TK_EQ && node.left != null && node.left.kind == NodeKind.Ident) {
          if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
          return;
        }
        if (node.left != null) this.lintStmtOrExpr(node.left, fid, depth + 1);
        if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
        return;
      }
      case NodeKind.For: {
        let savedTop = this.localsHead;
        this.blockDepth += 1;
        if (node.extra != null) this.lintStmtOrExpr(node.extra, fid, depth + 1);
        if (node.left != null) this.lintStmtOrExpr(node.left, fid, depth + 1);
        if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
        if (node.firstChild != null) this.lintStmtOrExpr(node.firstChild, fid, depth + 1);
        this.blockDepth -= 1;
        this.popLocalsTo(savedTop);
        return;
      }
      case NodeKind.ForIn: {
        if (node.left != null) this.lintStmtOrExpr(node.left, fid, depth + 1);
        if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
        return;
      }
      case NodeKind.Match: {
        if (node.left != null) this.lintStmtOrExpr(node.left, fid, depth + 1);
        let seenWildcard = false;
        let arm = node.firstChild;
        while (arm != null) {
          let armFid = arm.fileId if arm.fileId > 0 else fid;
          if (seenWildcard) {
            this.emitWarn(armFid, arm.line, arm.col, arm.getEndLine(), arm.getEndCol(), "unreachable switch arm");
          } else if (arm.op == 2 && arm.extra == null) {
            seenWildcard = true;
          }
          if (arm.extra != null) this.lintStmtOrExpr(arm.extra, armFid, depth + 1);
          if (arm.right != null) this.lintStmtOrExpr(arm.right, armFid, depth + 1);
          arm = arm.next;
        }
        return;
      }
      case NodeKind.Lambda: {
        let savedTop = this.localsHead;
        this.blockDepth += 1;
        if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
        this.blockDepth -= 1;
        this.popLocalsTo(savedTop);
        return;
      }
      case NodeKind.Fn: {
        this.lintFn(node);
        return;
      }
      default: {}
    }

    if (node.left != null) this.lintStmtOrExpr(node.left, fid, depth + 1);
    if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
    if (node.extra != null) this.lintStmtOrExpr(node.extra, fid, depth + 1);
    let ch = node.firstChild;
    while (ch != null) {
      this.lintStmtOrExpr(ch, fid, depth + 1);
      ch = ch.next;
    }
  }

  private lintFn(fn: AstNode): void {
    if (fn.isDeclare() || fn.right == null) return;
    let savedTop = this.localsHead;
    let savedDepth = this.blockDepth;
    this.localsHead = null;
    this.blockDepth = 0;

    this.lintStmtOrExpr(fn.right, fn.fileId, 0);
    this.popLocalsTo(null);

    this.localsHead = savedTop;
    this.blockDepth = savedDepth;
  }

  private lintDecl(decl: AstNode): void {
    let k = decl.kind;
    if (k == NodeKind.Fn) {
      this.lintFn(decl);
      return;
    }
    if (
      k == NodeKind.Class ||
      k == NodeKind.Struct ||
      k == NodeKind.Trait ||
      k == NodeKind.Impl ||
      k == NodeKind.Entity ||
      k == NodeKind.Metaclass
    ) {
      let ch = decl.firstChild;
      while (ch != null) {
        this.lintDecl(ch);
        ch = ch.next;
      }
    }
  }

  public run(prog: AstNode): void {
    this.collectImports(prog);
    this.scanImportRefs(prog);
    this.reportUnusedImports();

    let decl = prog.firstChild;
    while (decl != null) {
      this.lintDecl(decl);
      decl = decl.next;
    }
  }
}

export function runLintWarnings(prog: AstNode): void {
  let pass = new LintPass();
  pass.run(prog);
}
