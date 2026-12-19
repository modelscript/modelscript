// SPDX-License-Identifier: AGPL-3.0-or-later
// Multi-file module loader, import resolver, and symbol linker.
import { readFile, readFileToStringView } from "@modelscript/std/fs";
import { alloc } from "@modelscript/std/mem/arena";
import { printError } from "@modelscript/std/io";
import { exit } from "@modelscript/std/sys";
import { AstNode, DECL_FLAG_DECLARE, DECL_FLAG_EXPORT, NodeKind, newNode } from "../ir/ast";
import { CST_ERROR, CstArena, CstNode } from "../parse/cst";
import { HashMap } from "@modelscript/std/coll/hash-map";
import { StringView } from "@modelscript/std/text/string-view";
import { glrLowerErrorCount, setLowerFileId } from "../syntax/helpers";
import { hasTopExecStmts, lowerGlrCstToAst, synthesizeMainFromTopStmts } from "../syntax/lower";
import { aotGlrLastArena, parseWithAot } from "../parse/driver";
import { resolvePackageImport } from "./package";
import { ALLOC_FALLBACK_HEAP, ALLOC_FALLBACK_RC, getAllocFallback } from "../passes/alloc-config";
import { diagCountError, diagRegisterFile, diagRegisterFileSource } from "../diag";
import {
  findPrivateSymbol,
  PrivateSymbol,
  ShadowedSymbol,
  isShadowed,
  makeMangledName,
  mangleAstRefs,
} from "./mangle";

class LoadedPath {
  path: StringView;
  expHead: usize;

  constructor(path: StringView) {
    this.path = path;
    this.expHead = 0;
  }
}

function dirnameLen(path: StringView): isize {
  let i = path.len - 1;
  while (i >= 0) {
    let ch = path.data[i] as i32;
    if (ch == '/' || ch == '\\') return i + 1;
    i -= 1;
  }
  return 0;
}

function isDotDot(data: u8*, start: isize, len: isize): bool {
  return len == 2 && (data[start] as i32) == '.' && (data[start + 1] as i32) == '.';
}

function canonicalizePath(raw: StringView): StringView {
  if (raw.len <= 0) {
    return StringView.new(alloc(1), 0);
  }
  let firstCh = raw.data[0] as i32;
  let isAbs = firstCh == '/' || firstCh == '\\';
  let maxSegs = raw.len + 1;
  let segStarts = alloc(maxSegs * 4) as i32*;
  let segLens = alloc(maxSegs * 4) as i32*;
  let segCount = 0;

  let i: isize = 0;
  while (i < raw.len) {
    while (i < raw.len) {
      let ch = raw.data[i] as i32;
      if (ch != '/' && ch != '\\') break;
      i += 1;
    }
    if (i >= raw.len) break;
    let sStart = i;
    while (i < raw.len) {
      let ch = raw.data[i] as i32;
      if (ch == '/' || ch == '\\') break;
      i += 1;
    }
    let sLen = i - sStart;
    if (sLen == 1 && (raw.data[sStart] as i32) == '.') {
      continue;
    }
    if (isDotDot(raw.data, sStart, sLen)) {
      if (segCount > 0 && !isDotDot(raw.data, segStarts[segCount - 1], segLens[segCount - 1])) {
        segCount -= 1;
      } else if (!isAbs) {
        segStarts[segCount] = sStart;
        segLens[segCount] = 2;
        segCount += 1;
      }
      continue;
    }
    segStarts[segCount] = sStart;
    segLens[segCount] = sLen;
    segCount += 1;
  }

  if (segCount == 0) {
    let buf = alloc(2) as u8*;
    buf[0] = ('/' if isAbs else '.') as u8;
    return StringView.fromBytes(buf, 1);
  }

  let totalLen: isize = 1 if isAbs else 0;
  for (k in 0..segCount) {
    if (k > 0) totalLen += 1;
    totalLen += segLens[k];
  }

  let outBuf = alloc(totalLen + 1) as u8*;
  let pos: isize = 0;
  if (isAbs) {
    outBuf[0] = '/' as u8;
    pos = 1;
  }
  for (k in 0..segCount) {
    if (k > 0) {
      outBuf[pos] = '/' as u8;
      pos += 1;
    }
    let ss = segStarts[k];
    let sl = segLens[k];
    for (j in 0..sl) {
      outBuf[pos + j] = raw.data[ss + j];
    }
    pos += sl;
  }
  return StringView.fromBytes(outBuf, totalLen);
}

function buildImportPath(
  base: StringView,
  rel: StringView,
  ext0: i32,
  ext1: i32,
  ext2: i32
): StringView {
  let dirLen = dirnameLen(base);
  let rawLen = dirLen + rel.len + 3;
  let rawBuf = alloc(rawLen + 1) as u8*;
  for (i in 0..dirLen) {
    rawBuf[i] = base.data[i];
  }
  for (i in 0..rel.len) {
    rawBuf[dirLen + i] = rel.data[i];
  }
  rawBuf[dirLen + rel.len] = ext0 as u8;
  rawBuf[dirLen + rel.len + 1] = ext1 as u8;
  rawBuf[dirLen + rel.len + 2] = ext2 as u8;
  return canonicalizePath(StringView.fromBytes(rawBuf, rawLen));
}

function hasCstErrorNode(arena: CstArena, nodeId: i32, depth: i32): bool {
  if ((arena as usize) == 0 || depth > 1024 || nodeId < 0) return false;
  let n = arena.nodePtr(nodeId) as CstNode;
  if (n.kind == CST_ERROR) return true;
  let ch = n.firstChild;
  while (ch >= 0) {
    if (hasCstErrorNode(arena, ch, depth + 1)) return true;
    ch = (arena.nodePtr(ch) as CstNode).nextSibling;
  }
  return false;
}

function emitSimpleLoaderError(path: StringView, msg: u8*): void {
  diagCountError();
  let out = `${path}${StringView.fromCString(msg as usize)}`;
  printError(out.data as usize, out.len);
}

function reportCstError(
  path: StringView,
  arena: CstArena,
  nodeId: i32,
  src: StringView,
  depth: i32
): bool {
  if ((arena as usize) == 0 || depth > 1024 || nodeId < 0) return false;
  let n = arena.nodePtr(nodeId) as CstNode;
  if (n.kind == CST_ERROR) {
    let start: isize = n.start as isize;
    if (start < 0) start = 0;
    if (start > src.len) start = src.len;
    let end: isize = n.end as isize;
    if (end < start) end = start;
    if (end > src.len) end = src.len;
    let line = 1;
    let col = 1;
    for (i in 0..start) {
      if ((src.data[i] as i32) == '\n') {
        line += 1;
        col = 1;
      } else {
        col += 1;
      }
    }
    let snipLen = end - start;
    if (snipLen > 32) snipLen = 32;
    let clippedLen: isize = 0;
    while (clippedLen < snipLen) {
      let ch = src.data[start + clippedLen] as i32;
      if (ch == '\n' || ch == '\r') break;
      clippedLen += 1;
    }
    let out: StringView = "";
    if (clippedLen > 0) {
      out = `${path}:${line}:${col}: error: unexpected '${src.slice(start, start + clippedLen)}'\n`;
    } else {
      out = `${path}:${line}:${col}: error: unexpected syntax\n`;
    }
    diagCountError();
    printError(out.data as usize, out.len);
    return true;
  }
  let ch = n.firstChild;
  while (ch >= 0) {
    if (reportCstError(path, arena, ch, src, depth + 1)) return true;
    ch = (arena.nodePtr(ch) as CstNode).nextSibling;
  }
  return false;
}

class ModuleLoader {
  private loaded: HashMap<StringView, LoadedPath>;
  private firstExportedSym: usize;
  private nextModuleId: i32;
  private mergedTail: AstNode?;

  constructor() {
    this.loaded = new HashMap<StringView, LoadedPath>(32);
    this.firstExportedSym = 0;
    this.nextModuleId = 0;
    this.mergedTail = null;
  }

  private findLoaded(path: StringView): LoadedPath {
    let loaded: HashMap<StringView, LoadedPath> = this.loaded;
    return loaded.getOr(path, 0 as LoadedPath);
  }

  private markLoaded(path: StringView): LoadedPath {
    let lp = new LoadedPath(path);
    let loaded: HashMap<StringView, LoadedPath> = this.loaded;
    loaded.put(path, lp);
    return lp;
  }

  private claimExportedSym(name: StringView): void {
    let ss = ShadowedSymbol { ptr: name.data as usize, len: name.len as i32, next: this.firstExportedSym };
    this.firstExportedSym = ss as usize;
  }

  private pushPrivateSymbol(head: usize, oldName: StringView, newName: StringView): usize {
    let ps = PrivateSymbol {
      oldPtr: oldName.data as usize,
      oldLen: oldName.len as i32,
      newPtr: newName.data as usize,
      newLen: newName.len as i32,
      next: head,
    };
    return ps as usize;
  }

  private rewriteNamespaceChain(head: AstNode?, ns: StringView, expHead: usize, depth: i32): void {
    let cur = head;
    while (cur != null) {
      let nxt = cur.next;
      this.rewriteNamespaceRefs(cur, ns, expHead, depth);
      cur = nxt;
    }
  }

  private destructureShadowsName(firstChild: AstNode?, ns: StringView): bool {
    let ch = firstChild;
    while (ch != null) {
      if ((ch.kind == NodeKind.Ident || ch.kind == NodeKind.Prop) && ch.nameLen > 0 && ch.nameView().equals(ns)) {
        return true;
      }
      ch = ch.next;
    }
    return false;
  }

  // Rewrites `ns.member` into `Ident(resolvedName)` for `import * as ns from "..."`.
  private rewriteNamespaceRefs(node: AstNode?, ns: StringView, expHead: usize, depth: i32): void {
    if (node == null || depth > 256) return;
    let k = node.kind;
    if (k == NodeKind.Member) {
      let base = node.left;
      if (base != null && base.kind == NodeKind.Ident) {
        if (base.nameView().equals(ns)) {
          let mapped = node.nameView();
          if (expHead != 0) {
            let psPtr = findPrivateSymbol(expHead, mapped);
            if (psPtr != 0) {
              let ps = psPtr as PrivateSymbol;
              mapped = StringView.new(ps.newPtr, ps.newLen);
            }
          }
          node.kind = NodeKind.Ident;
          node.left = null;
          node.namePtr = mapped.data as usize;
          node.nameLen = mapped.len as i32;
          if (node.extra != null) this.rewriteNamespaceChain(node.extra, ns, expHead, depth + 1);
          return;
        }
      }
    }
    if (k == NodeKind.Fn || k == NodeKind.MacroFn || k == NodeKind.Lambda) {
      if (node.typeNode != null) this.rewriteNamespaceChain(node.typeNode, ns, expHead, depth + 1);
      if (node.throwsType != null) this.rewriteNamespaceChain(node.throwsType, ns, expHead, depth + 1);
      if (node.extra != null) this.rewriteNamespaceChain(node.extra, ns, expHead, depth + 1);
      if (node.left != null) this.rewriteNamespaceChain(node.left, ns, expHead, depth + 1);
      let shadowed = false;
      let p = node.firstChild;
      while (p != null) {
        let nxt = p.next;
        if (!shadowed) this.rewriteNamespaceRefs(p, ns, expHead, depth + 1);
        else if (p.typeNode != null) this.rewriteNamespaceChain(p.typeNode, ns, expHead, depth + 1);
        if (p.kind == NodeKind.Param && p.nameLen > 0 && p.nameView().equals(ns)) {
          shadowed = true;
        }
        p = nxt;
      }
      if (!shadowed && node.right != null) {
        this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
      }
      return;
    }
    if (k == NodeKind.Block) {
      let ch = node.firstChild;
      while (ch != null) {
        let nxt = ch.next;
        this.rewriteNamespaceRefs(ch, ns, expHead, depth + 1);
        if (ch.kind == NodeKind.Let || ch.kind == NodeKind.Signal || ch.kind == NodeKind.Derived) {
          if ((ch.nameLen > 0 && ch.nameView().equals(ns)) || this.destructureShadowsName(ch.firstChild, ns)) {
            break;
          }
        }
        ch = nxt;
      }
      return;
    }
    if (k == NodeKind.ForIn) {
      if (node.left != null) this.rewriteNamespaceRefs(node.left, ns, expHead, depth + 1);
      let shadowed = (node.nameLen > 0 && node.nameView().equals(ns)) || this.destructureShadowsName(node.firstChild, ns);
      if (!shadowed && node.right != null) this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
      return;
    }
    if (k == NodeKind.For) {
      let ex = node.extra;
      if (ex != null) this.rewriteNamespaceRefs(ex, ns, expHead, depth + 1);
      let shadowed =
        ex != null &&
        ex.kind == NodeKind.Let &&
        ((ex.nameLen > 0 && ex.nameView().equals(ns)) || this.destructureShadowsName(ex.firstChild, ns));
      if (!shadowed) {
        if (node.left != null) this.rewriteNamespaceRefs(node.left, ns, expHead, depth + 1);
        if (node.right != null) this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
        if (node.firstChild != null) this.rewriteNamespaceChain(node.firstChild, ns, expHead, depth + 1);
      }
      return;
    }
    if (k == NodeKind.Try) {
      if (node.left != null) this.rewriteNamespaceRefs(node.left, ns, expHead, depth + 1);
      let shadowed = (node.op == 1 || node.op == 3) && node.nameLen > 0 && node.nameView().equals(ns);
      if (!shadowed && node.right != null) this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
      return;
    }
    if (node.typeNode != null) this.rewriteNamespaceChain(node.typeNode, ns, expHead, depth + 1);
    if (node.throwsType != null) this.rewriteNamespaceChain(node.throwsType, ns, expHead, depth + 1);
    if (node.left != null) this.rewriteNamespaceRefs(node.left, ns, expHead, depth + 1);
    if (node.right != null) this.rewriteNamespaceRefs(node.right, ns, expHead, depth + 1);
    if (node.extra != null) this.rewriteNamespaceChain(node.extra, ns, expHead, depth + 1);
    if (node.firstChild != null) this.rewriteNamespaceChain(node.firstChild, ns, expHead, depth + 1);
  }

  private collectImportAliases(head: usize, targetExpHead: usize, firstAlias: AstNode?): usize {
    let curHead = head;
    let aChild = firstAlias;
    while (aChild != null) {
      if (aChild.kind == NodeKind.Prop && aChild.extLen > 0) {
        let extName = StringView.new(aChild.extPtr, aChild.extLen);
        let localName = aChild.nameView() if aChild.nameLen > 0 else extName;
        let mappedName = extName;
        if (targetExpHead != 0) {
          let expPsPtr = findPrivateSymbol(targetExpHead, extName);
          if (expPsPtr != 0) {
            let expPs = expPsPtr as PrivateSymbol;
            mappedName = StringView.new(expPs.newPtr, expPs.newLen);
          }
        }
        if (!localName.equals(mappedName)) {
          curHead = this.pushPrivateSymbol(curHead, localName, mappedName);
        }
      }
      aChild = aChild.next;
    }
    return curHead;
  }

  private loadModule(path: StringView, mergedProg: AstNode): LoadedPath {
    let existingLp = this.findLoaded(path);
    if ((existingLp as usize) != 0) return existingLp;
    let lp = this.markLoaded(path);

    let src = readFileToStringView(path);
    if (!src.isValid()) {
      emitSimpleLoaderError(path, ":1:1: error: could not read file\n");
      exit(2);
      return lp;
    }

    let root = parseWithAot(src);
    if (root < 0) {
      emitSimpleLoaderError(path, ":1:1: error: parse failed\n");
      exit(1);
      return lp;
    }
    if (hasCstErrorNode(aotGlrLastArena(), root, 0)) {
      if (!reportCstError(path, aotGlrLastArena(), root, src, 0)) {
        emitSimpleLoaderError(path, ":1:1: error: syntax error\n");
      }
      exit(1);
      return lp;
    }
    let fid = diagRegisterFile(path);
    diagRegisterFileSource(fid, src.data as usize, src.len as i32);
    setLowerFileId(fid);
    let prog = lowerGlrCstToAst(aotGlrLastArena(), root, src.data as usize);
    if (glrLowerErrorCount() > 0) {
      emitSimpleLoaderError(path, ":1:1: error: CST lowering failed\n");
      exit(1);
      return lp;
    }
    let modId = this.nextModuleId;
    this.nextModuleId += 1;
    if (modId == 0) {
      if (synthesizeMainFromTopStmts(prog) < 0) {
        emitSimpleLoaderError(path, ":1:1: error: cannot define both top-level statements and 'main()'\n");
        exit(1);
        return lp;
      }
    } else if (hasTopExecStmts(prog)) {
      emitSimpleLoaderError(path, ":1:1: error: top-level statements are only allowed in the entry module\n");
      exit(1);
      return lp;
    }

    let privHead: usize = 0;
    let expHead: usize = 0;
    let mCur = prog.firstChild;
    while (mCur != null) {
      let md = mCur;
      let isPriv: bool =
        (
          ((md.kind == NodeKind.Fn || md.kind == NodeKind.MacroFn) && (md.op & (DECL_FLAG_EXPORT | DECL_FLAG_DECLARE)) == 0) ||
          (md.kind == NodeKind.GlobalLet && (md.op & DECL_FLAG_EXPORT) == 0) ||
          ((md.kind == NodeKind.Struct || md.kind == NodeKind.Class || md.kind == NodeKind.Enum || md.kind == NodeKind.Newtype || md.kind == NodeKind.Mmio || md.kind == NodeKind.Trait) && (md.op & DECL_FLAG_EXPORT) == 0 && modId > 0)
        ) &&
        md.nameLen > 0;
      let isExp: bool =
        !isPriv &&
        md.nameLen > 0 &&
        (md.kind == NodeKind.Fn || md.kind == NodeKind.MacroFn || md.kind == NodeKind.GlobalLet || md.kind == NodeKind.Struct || md.kind == NodeKind.Class || md.kind == NodeKind.Enum || md.kind == NodeKind.Newtype || md.kind == NodeKind.Mmio || md.kind == NodeKind.Trait) &&
        (md.op & DECL_FLAG_EXPORT) != 0;

      if (isPriv) {
        let origName = md.nameView();
        let mangled = makeMangledName(modId, origName);
        privHead = this.pushPrivateSymbol(privHead, origName, mangled);
        md.namePtr = mangled.data as usize;
        md.nameLen = mangled.len as i32;
      } else if (isExp) {
        let origName = md.nameView();
        if (modId > 0 && isShadowed(this.firstExportedSym, origName)) {
          let mangled = makeMangledName(modId, origName);
          privHead = this.pushPrivateSymbol(privHead, origName, mangled);
          expHead = this.pushPrivateSymbol(expHead, origName, mangled);

          md.setNameView(mangled);
          if (md.kind == NodeKind.Fn) {
            md.op = md.op & (~DECL_FLAG_EXPORT);
          }
        } else {
          this.claimExportedSym(origName);
        }
      }
      mCur = md.next;
    }
    lp.expHead = expHead;

    if (privHead != 0) {
      mCur = prog.firstChild;
      while (mCur != null) {
        let nxt = mCur.next;
        mangleAstRefs(mCur, privHead, 0);
        mCur = nxt;
      }
    }

    let impHead: usize = 0;
    let cur = prog.firstChild;
    while (cur != null) {
      let decl = cur;
      if (decl.kind == NodeKind.Import) {
        let targetLp = 0 as LoadedPath;
        let importSpec = decl.nameView();
        let firstCh = (importSpec.data[0] as i32) if importSpec.len > 0 else 0;
        if (firstCh != '.' && firstCh != '/' && firstCh != 0) {
          let pkgRes = resolvePackageImport(path, importSpec);
          if (pkgRes.isValid() && pkgRes.len > 0) {
            targetLp = this.loadModule(canonicalizePath(pkgRes), mergedProg);
          }
        }
        if ((targetLp as usize) == 0) {
          let probeBuf = alloc(16);
          let msPath = buildImportPath(path, importSpec, '.', 'm', 's');
          let probe = readFile(msPath.data as usize, msPath.len, probeBuf, 16);
          if (probe >= 0 || probe == -2) {
            targetLp = this.loadModule(msPath, mergedProg);
          } else {
            let tsPath = buildImportPath(path, importSpec, '.', 't', 's');
            targetLp = this.loadModule(tsPath, mergedProg);
          }
        }
        let targetExpHead: usize = targetLp.expHead if (targetLp as usize) != 0 else 0;
        if (decl.intVal == 1) {
          if (decl.firstChild == null) {
            let te = targetExpHead;
            while (te != 0) {
              let ten = te as PrivateSymbol;
              lp.expHead = this.pushPrivateSymbol(
                lp.expHead,
                StringView.new(ten.oldPtr, ten.oldLen),
                StringView.new(ten.newPtr, ten.newLen)
              );
              te = ten.next;
            }
          } else {
            lp.expHead = this.collectImportAliases(lp.expHead, targetExpHead, decl.firstChild);
          }
          cur = decl.next;
          continue;
        }
        if (decl.intVal == 2 && decl.extLen > 0) {
          let ns = StringView.new(decl.extPtr, decl.extLen);
          let rc = prog.firstChild;
          while (rc != null) {
            let nxtRc = rc.next;
            if (rc.kind != NodeKind.Import) {
              this.rewriteNamespaceRefs(rc, ns, targetExpHead, 0);
            }
            rc = nxtRc;
          }
          cur = decl.next;
          continue;
        }
        impHead = this.collectImportAliases(impHead, targetExpHead, decl.firstChild);
      }
      cur = decl.next;
    }

    if (impHead != 0) {
      mCur = prog.firstChild;
      while (mCur != null) {
        let nxt = mCur.next;
        mangleAstRefs(mCur, impHead, 0);
        mCur = nxt;
      }
    }

    let tail = this.mergedTail ?? mergedProg.firstChild;
    if (tail != null) {
      while (true) {
        let nxt = tail.next;
        if (nxt == null) break;
        tail = nxt;
      }
    }
    cur = prog.firstChild;
    while (cur != null) {
      let nextDecl = cur.next;
      if (cur.kind != NodeKind.Import || cur.resolvedIdx > 0) {
        cur.next = null;
        if (tail == null) {
          mergedProg.firstChild = cur;
        } else {
          tail.next = cur;
        }
        tail = cur;
      }
      cur = nextDecl;
    }
    this.mergedTail = tail;
    return lp;
  }

  private astHasHeapAllocAnn(node: AstNode?, depth: i32): bool {
    if (node == null || depth > 128) return false;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if (n.kind == NodeKind.Annotation && n.nameView() == "alloc") {
        let arg = n.firstChild;
        if (arg != null && (arg.kind == NodeKind.Ident || arg.kind == NodeKind.Member) && arg.nameView() == "Heap") {
          return true;
        }
      }
      if (n.typeNode != null && this.astHasHeapAllocAnn(n.typeNode, depth + 1)) return true;
      if (n.extra != null && this.astHasHeapAllocAnn(n.extra, depth + 1)) return true;
      if (n.left != null && this.astHasHeapAllocAnn(n.left, depth + 1)) return true;
      if (n.right != null && this.astHasHeapAllocAnn(n.right, depth + 1)) return true;
      if (n.firstChild != null && this.astHasHeapAllocAnn(n.firstChild, depth + 1)) return true;
      cur = n.next;
    }
    return false;
  }

  private astHasTemplate(node: AstNode?, depth: i32): bool {
    if (node == null || depth > 128) return false;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if (n.kind == NodeKind.Template) return true;
      if (n.typeNode != null && this.astHasTemplate(n.typeNode, depth + 1)) return true;
      if (n.extra != null && this.astHasTemplate(n.extra, depth + 1)) return true;
      if (n.left != null && this.astHasTemplate(n.left, depth + 1)) return true;
      if (n.right != null && this.astHasTemplate(n.right, depth + 1)) return true;
      if (n.firstChild != null && this.astHasTemplate(n.firstChild, depth + 1)) return true;
      cur = n.next;
    }
    return false;
  }

  private astUsesIdent(node: AstNode?, name: StringView, depth: i32): bool {
    if (node == null || depth > 128) return false;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if ((n.kind == NodeKind.TypeNamed || n.kind == NodeKind.Ident) && n.hasName(name)) return true;
      if (n.typeNode != null && this.astUsesIdent(n.typeNode, name, depth + 1)) return true;
      if (n.extra != null && this.astUsesIdent(n.extra, name, depth + 1)) return true;
      if (n.left != null && this.astUsesIdent(n.left, name, depth + 1)) return true;
      if (n.right != null && this.astUsesIdent(n.right, name, depth + 1)) return true;
      if (n.firstChild != null && this.astUsesIdent(n.firstChild, name, depth + 1)) return true;
      cur = n.next;
    }
    return false;
  }

  private progDeclaresTopName(prog: AstNode, name: StringView): bool {
    let cur = prog.firstChild;
    while (cur != null) {
      if (
        (cur.kind == NodeKind.Struct ||
          cur.kind == NodeKind.Class ||
          cur.kind == NodeKind.Trait ||
          cur.kind == NodeKind.Newtype ||
          cur.kind == NodeKind.Enum) &&
        cur.hasName(name)
      ) {
        return true;
      }
      cur = cur.next;
    }
    return false;
  }

  private astRewriteTypeName(node: AstNode?, fromName: StringView, toName: StringView, depth: i32): void {
    if (node == null || depth > 128) return;
    let cur: AstNode? = node;
    while (cur != null) {
      let n = cur;
      if (n.kind == NodeKind.TypeNamed && n.hasName(fromName)) {
        n.setNameView(toName);
      }
      if (n.typeNode != null) this.astRewriteTypeName(n.typeNode, fromName, toName, depth + 1);
      if (n.extra != null) this.astRewriteTypeName(n.extra, fromName, toName, depth + 1);
      if (n.left != null) this.astRewriteTypeName(n.left, fromName, toName, depth + 1);
      if (n.right != null) this.astRewriteTypeName(n.right, fromName, toName, depth + 1);
      if (n.firstChild != null) this.astRewriteTypeName(n.firstChild, fromName, toName, depth + 1);
      cur = n.next;
    }
  }

  private tryLoadPreludeSymbol(entryPath: StringView, mergedProg: AstNode, sym: StringView, pkgSpec: StringView): void {
    if (this.progDeclaresTopName(mergedProg, sym)) return;
    if (!this.astUsesIdent(mergedProg.firstChild, sym, 0)) return;
    let resolved = resolvePackageImport(entryPath, pkgSpec);
    if (resolved.isValid() && resolved.len > 0) {
      this.loadModule(canonicalizePath(resolved), mergedProg);
    }
  }

  // Compiler-generated code (`Type.new(...)` constructors, closures) calls the arena `alloc`, so the arena
  // module is always part of the program; user modules no longer have to import it. A missing std package is
  // not an error here (programs that never allocate still compile).
  private loadPrelude(entryPath: StringView, mergedProg: AstNode): void {
    let spec: StringView = "@modelscript/std/mem/arena";
    let resolved = resolvePackageImport(entryPath, spec);
    if (resolved.isValid() && resolved.len > 0) {
      this.loadModule(canonicalizePath(resolved), mergedProg);
    }
    // Implicitly load commonly used stdlib types when referenced and not locally declared.
    if (!entryPath.contains("/packages/std/")) {
      if (!this.progDeclaresTopName(mergedProg, "String") && this.astUsesIdent(mergedProg.firstChild, "String", 0)) {
        let svRes = resolvePackageImport(entryPath, "@modelscript/std/text/string-view");
        if (svRes.isValid() && svRes.len > 0) {
          this.loadModule(canonicalizePath(svRes), mergedProg);
          this.astRewriteTypeName(mergedProg.firstChild, "String", "StringView", 0);
        }
      }
      this.tryLoadPreludeSymbol(entryPath, mergedProg, "Vector", "@modelscript/std/coll/vector");
      this.tryLoadPreludeSymbol(entryPath, mergedProg, "HashMap", "@modelscript/std/coll/hash-map");
      this.tryLoadPreludeSymbol(entryPath, mergedProg, "Display", "@modelscript/std/core/ops");
      this.tryLoadPreludeSymbol(entryPath, mergedProg, "Error", "@modelscript/std/core/error");
    }
    if (this.astHasTemplate(mergedProg.firstChild, 0)) {
      let bbSpec: StringView = "@modelscript/std/text/byte-buffer";
      let bbRes = resolvePackageImport(entryPath, bbSpec);
      if (bbRes.isValid() && bbRes.len > 0) {
        this.loadModule(canonicalizePath(bbRes), mergedProg);
      }
    }
    let fb = getAllocFallback();
    if (fb == ALLOC_FALLBACK_HEAP || fb == ALLOC_FALLBACK_RC || this.astHasHeapAllocAnn(mergedProg.firstChild, 0)) {
      let heapSpec: StringView = "@modelscript/std/mem/heap";
      let heapRes = resolvePackageImport(entryPath, heapSpec);
      if (heapRes.isValid() && heapRes.len > 0) {
        this.loadModule(canonicalizePath(heapRes), mergedProg);
      }
    }
    if (fb == ALLOC_FALLBACK_RC) {
      let rcSpec: StringView = "@modelscript/std/mem/rc";
      let rcRes = resolvePackageImport(entryPath, rcSpec);
      if (rcRes.isValid() && rcRes.len > 0) {
        this.loadModule(canonicalizePath(rcRes), mergedProg);
      }
    }
  }

  public loadEntry(inPath: StringView): AstNode? {
    let mergedProg = newNode(NodeKind.Program, 1, 1);
    let entryPath = canonicalizePath(inPath);
    this.loadModule(entryPath, mergedProg);
    this.loadPrelude(entryPath, mergedProg);
    return mergedProg;
  }
}

export function loadEntryProgram(inPath: StringView): AstNode? {
  let loader = new ModuleLoader();
  return loader.loadEntry(inPath);
}
