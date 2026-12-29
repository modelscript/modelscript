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
  DECL_FLAG_EXPORT,
  DECL_FLAG_STATIC,
  NodeKind,
  appendChild,
  makeBlock,
  makeIdent,
  makeInt,
  makeType,
  newNode,
} from "../ir/ast";
import { copyAstNodeScalars } from "../ir/clone";

const MAX_MACRO_DEPTH: i32 = 64;
const MAX_CLONE_DEPTH: i32 = 128;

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

class MacroPass {
  private prog: AstNode;
  private macroCounter: i32;
  private macros: MacroEntry?;

  constructor(prog: AstNode) {
    this.prog = prog;
    this.macroCounter = 0;
    this.macros = null;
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

    let dst = newNode(k, src.line, src.col);
    copyNodeScalars(dst, src);

    if (k == NodeKind.Block) {
      let blkBindings = bindings;
      let ch = src.firstChild;
      while (ch != null) {
        let clonedCh = this.cloneAstMacroSubst(ch, blkBindings, depth + 1);
        appendChild(dst, clonedCh);
        if (clonedCh != null && clonedCh.kind == NodeKind.Let) {
          blkBindings = this.renameLetBindings(clonedCh, blkBindings);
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
      let macroNode = this.findMacroForCall(n);
      if (macroNode != null) {
        return this.expandMacroCallExpr(n, macroNode, depth);
      }
      let nl = n.left;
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

  // Expands `@derive(Schema)` on top-level non-generic structs/classes directly in the macro pass.
  // `@derive(Eq, Clone, Json)` (plus `Hash`, `Display`, `Cbor`, `FromJson`) remain in `decl.extra`
  // so `elaborate/decls.ms` (`synthesizeDerivesForStructOrClass`) emits their full implementations
  // (including inheritance, nested derives, optionals, NaN/Inf, RFC 8259 escaping, and `Eq` impls)
  // without duplication or override conflicts.
  private expandDeriveForDecl(decl: AstNode): void {
    if ((decl.kind != NodeKind.Struct && decl.kind != NodeKind.Class) || decl.left != null) return;
    let deriveName = String.fromCString("derive" as usize);
    let schemaName = String.fromCString("Schema" as usize);
    let hasSchema = false;

    let ann = decl.extra;
    while (ann != null) {
      if (ann.kind == NodeKind.Annotation && ann.hasName(deriveName)) {
        let arg = ann.firstChild;
        while (arg != null) {
          if (arg.kind == NodeKind.Ident && arg.nameView().equals(schemaName)) {
            hasSchema = true;
          }
          arg = arg.next;
        }
      }
      ann = ann.next;
    }

    if (hasSchema) {
      this.synthesizeSchemaMethod(decl);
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
    if (this.macros == null) return;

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
