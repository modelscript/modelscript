// SPDX-License-Identifier: AGPL-3.0-or-later
// Subset lexer/parser for SysML v2 (.sysml / .kerml).
// Supports: package, part def/usage, port def/usage (~ conjugated), connection ... connect a to b,
// requirement def/usage, constraint def/usage, attribute, satisfy <req> by <part>,
// verify <req> by <case>, verification def/usage, doc /* ... */.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import { SysmlElemKind, SysmlModel } from "./ast";

function syIsAlpha(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function syIsDigit(c: i32): bool {
  return c >= 48 && c <= 57;
}

function syIsAlnum(c: i32): bool {
  return syIsAlpha(c) || syIsDigit(c);
}

class SysmlParser {
  src: usize;
  len: i32;
  pos: i32;
  line: i32;
  model: SysmlModel;

  constructor(src: usize, len: i32, model: SysmlModel) {
    this.src = src;
    this.len = len;
    this.pos = 0;
    this.line = 1;
    this.model = model;
  }

  peek(off: i32): i32 {
    let idx: i32 = this.pos + off;
    if (idx < 0 || idx >= this.len) return 0;
    unsafe {
      return (this.src as u8*)[idx] as i32;
    }
  }

  skipWs(): void {
    while (this.pos < this.len) {
      let c: i32 = this.peek(0);
      if (c == 32 || c == 9 || c == 13) {
        this.pos += 1;
      } else if (c == 10) {
        this.pos += 1;
        this.line += 1;
      } else if (c == 47 && this.peek(1) == 47) {
        this.pos += 2;
        while (this.pos < this.len && this.peek(0) != 10) this.pos += 1;
      } else if (c == 47 && this.peek(1) == 42) {
        this.pos += 2;
        while (this.pos + 1 < this.len) {
          if (this.peek(0) == 10) this.line += 1;
          if (this.peek(0) == 42 && this.peek(1) == 47) {
            this.pos += 2;
            break;
          }
          this.pos += 1;
        }
      } else {
        break;
      }
    }
  }

  matchChar(ch: i32): bool {
    this.skipWs();
    if (this.peek(0) == ch) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  peekKw(lit: u8*): bool {
    this.skipWs();
    if (!syIsAlpha(this.peek(0))) return false;
    let start: i32 = this.pos;
    let i: i32 = start;
    unsafe {
      while (i < this.len && syIsAlnum((this.src as u8*)[i] as i32)) i += 1;
      let n: i32 = 0;
      while (lit[n] != 0u8) n += 1;
      if (i - start != n) return false;
      for (let k: i32 = 0; k < n; k += 1) {
        if ((this.src as u8*)[start + k] != lit[k]) return false;
      }
    }
    return true;
  }

  consumeKw(lit: u8*): bool {
    if (!this.peekKw(lit)) return false;
    while (this.pos < this.len && syIsAlnum(this.peek(0))) this.pos += 1;
    return true;
  }

  readQualifiedName(): i32 {
    this.skipWs();
    if (!syIsAlpha(this.peek(0))) return -1;
    let start: i32 = this.pos;
    while (this.pos < this.len) {
      let c: i32 = this.peek(0);
      if (syIsAlnum(c) || c == 46) {
        this.pos += 1;
      } else if (c == 58 && this.peek(1) == 58) {
        this.pos += 2;
      } else {
        break;
      }
    }
    return this.model.pool.intern(this.src + (start as usize), this.pos - start);
  }

  readSimpleLastSegment(qnameId: i32): i32 {
    let p: usize = this.model.pool.getPtr(qnameId);
    let n: i32 = this.model.pool.getLen(qnameId);
    let start: i32 = 0;
    unsafe {
      let s = p as u8*;
      for (let i: i32 = n - 1; i >= 0; i -= 1) {
        if (s[i] == 46u8 || s[i] == 58u8) {
          start = i + 1;
          break;
        }
      }
      return this.model.pool.intern(p + (start as usize), n - start);
    }
  }

  readDocBlock(): i32 {
    this.skipWs();
    if (this.peek(0) == 47 && this.peek(1) == 42) {
      this.pos += 2;
      let start: i32 = this.pos;
      while (this.pos + 1 < this.len) {
        if (this.peek(0) == 10) this.line += 1;
        if (this.peek(0) == 42 && this.peek(1) == 47) {
          let id: i32 = this.model.pool.intern(this.src + (start as usize), this.pos - start);
          this.pos += 2;
          return id;
        }
        this.pos += 1;
      }
    }
    return -1;
  }

  readUntilSemiOrBrace(): i32 {
    this.skipWs();
    let start: i32 = this.pos;
    let end: i32 = start;
    while (this.pos < this.len) {
      let c: i32 = this.peek(0);
      if (c == 59 || c == 123 || c == 125) break;
      if (c == 10) this.line += 1;
      this.pos += 1;
      if (c != 32 && c != 9 && c != 13 && c != 10) end = this.pos;
    }
    if (end <= start) return -1;
    return this.model.pool.intern(this.src + (start as usize), end - start);
  }

  parseOptionalTypeAndConj(): i32 {
    this.skipWs();
    if (this.peek(0) == 58 && this.peek(1) != 58) {
      this.pos += 1;
      this.skipWs();
      if (this.peek(0) == 126) this.pos += 1;
      return this.readQualifiedName();
    }
    return -1;
  }

  parseBody(parentId: i32): void {
    this.skipWs();
    if (this.peek(0) == 59) {
      this.pos += 1;
      return;
    }
    if (this.peek(0) != 123) return;
    this.pos += 1;
    while (this.pos < this.len) {
      this.skipWs();
      if (this.pos >= this.len) break;
      if (this.peek(0) == 125) {
        this.pos += 1;
        break;
      }
      this.parseStatement(parentId);
    }
  }

  parseStatement(parentId: i32): void {
    this.skipWs();
    if (this.pos >= this.len) return;
    let ln: i32 = this.line;
    unsafe {
      if (this.consumeKw("doc" as u8*)) {
        let docId: i32 = this.readDocBlock();
        if (parentId >= 0 && docId >= 0) {
          this.model.nodes[parentId].docId = docId;
        }
        return;
      }
      if (this.consumeKw("package" as u8*)) {
        let name: i32 = this.readQualifiedName();
        let nid: i32 = this.model.addNode(SysmlElemKind.Package as i32, name, parentId, ln);
        this.parseBody(nid);
        return;
      }
      if (this.consumeKw("part" as u8*)) {
        let isDef: bool = this.consumeKw("def" as u8*);
        let name: i32 = this.readQualifiedName();
        let kind: i32 = (SysmlElemKind.PartDef as i32) if isDef else (SysmlElemKind.PartUsage as i32);
        let nid: i32 = this.model.addNode(kind, name, parentId, ln);
        this.model.nodes[nid].typeNameId = this.parseOptionalTypeAndConj();
        this.parseBody(nid);
        return;
      }
      if (this.consumeKw("port" as u8*)) {
        let isDef: bool = this.consumeKw("def" as u8*);
        let name: i32 = this.readQualifiedName();
        let kind: i32 = (SysmlElemKind.PortDef as i32) if isDef else (SysmlElemKind.PortUsage as i32);
        let nid: i32 = this.model.addNode(kind, name, parentId, ln);
        this.skipWs();
        if (this.peek(0) == 58 && this.peek(1) != 58) {
          this.pos += 1;
          this.skipWs();
          if (this.peek(0) == 126) {
            this.model.nodes[nid].isConjugated = true;
            this.pos += 1;
          }
          this.model.nodes[nid].typeNameId = this.readQualifiedName();
        }
        this.parseBody(nid);
        return;
      }
      if (this.consumeKw("connection" as u8*)) {
        let name: i32 = -1;
        if (!this.peekKw("connect" as u8*)) {
          name = this.readQualifiedName();
        }
        let nid: i32 = this.model.addNode(SysmlElemKind.Connection as i32, name, parentId, ln);
        let _connKw = this.consumeKw("connect" as u8*);
        let src: i32 = this.readQualifiedName();
        let _toKw = this.consumeKw("to" as u8*);
        let dst: i32 = this.readQualifiedName();
        this.model.nodes[nid].srcNameId = src;
        this.model.nodes[nid].dstNameId = dst;
        this.parseBody(nid);
        return;
      }
      if (this.consumeKw("connect" as u8*)) {
        let nid: i32 = this.model.addNode(SysmlElemKind.Connection as i32, -1, parentId, ln);
        let src: i32 = this.readQualifiedName();
        let _toKw = this.consumeKw("to" as u8*);
        let dst: i32 = this.readQualifiedName();
        this.model.nodes[nid].srcNameId = src;
        this.model.nodes[nid].dstNameId = dst;
        this.parseBody(nid);
        return;
      }
      if (this.consumeKw("requirement" as u8*)) {
        let isDef: bool = this.consumeKw("def" as u8*);
        let name: i32 = this.readQualifiedName();
        let kind: i32 = (SysmlElemKind.RequirementDef as i32) if isDef else (SysmlElemKind.RequirementUsage as i32);
        let nid: i32 = this.model.addNode(kind, name, parentId, ln);
        this.model.nodes[nid].typeNameId = this.parseOptionalTypeAndConj();
        this.parseBody(nid);
        return;
      }
      if (this.consumeKw("constraint" as u8*)) {
        let isDef: bool = this.consumeKw("def" as u8*);
        let name: i32 = -1;
        if (this.peekKw("def" as u8*) || syIsAlpha(this.peek(0))) {
          let savePos: i32 = this.pos;
          let maybeName: i32 = this.readQualifiedName();
          this.skipWs();
          if (this.peek(0) == 123 || this.peek(0) == 58 || this.peek(0) == 59) {
            name = maybeName;
          } else {
            this.pos = savePos;
          }
        }
        let kind: i32 = (SysmlElemKind.ConstraintDef as i32) if isDef else (SysmlElemKind.ConstraintUsage as i32);
        let nid: i32 = this.model.addNode(kind, name, parentId, ln);
        this.model.nodes[nid].typeNameId = this.parseOptionalTypeAndConj();
        this.skipWs();
        if (this.peek(0) == 123) {
          this.pos += 1;
          let exprId: i32 = this.readUntilSemiOrBrace();
          this.model.nodes[nid].exprId = exprId;
          while (this.pos < this.len && this.peek(0) != 125) this.pos += 1;
          if (this.peek(0) == 125) this.pos += 1;
        } else {
          this.model.nodes[nid].exprId = this.readUntilSemiOrBrace();
          let _semi = this.matchChar(59);
        }
        return;
      }
      if (this.consumeKw("verification" as u8*)) {
        let isDef: bool = this.consumeKw("def" as u8*);
        let name: i32 = this.readQualifiedName();
        let kind: i32 = (SysmlElemKind.VerificationDef as i32) if isDef else (SysmlElemKind.VerificationUsage as i32);
        let nid: i32 = this.model.addNode(kind, name, parentId, ln);
        this.model.nodes[nid].typeNameId = this.parseOptionalTypeAndConj();
        this.parseBody(nid);
        return;
      }
      if (this.consumeKw("satisfy" as u8*)) {
        let _reqOpt = this.consumeKw("requirement" as u8*);
        let reqName: i32 = this.readQualifiedName();
        let _byKw = this.consumeKw("by" as u8*);
        let partName: i32 = this.readQualifiedName();
        let nid: i32 = this.model.addNode(SysmlElemKind.Satisfy as i32, reqName, parentId, ln);
        this.model.nodes[nid].srcNameId = partName;
        this.model.nodes[nid].dstNameId = reqName;
        this.parseBody(nid);
        return;
      }
      if (this.consumeKw("verify" as u8*)) {
        let _reqOpt = this.consumeKw("requirement" as u8*);
        let reqName: i32 = this.readQualifiedName();
        let _byKw = this.consumeKw("by" as u8*);
        let verName: i32 = this.readQualifiedName();
        let nid: i32 = this.model.addNode(SysmlElemKind.Verify as i32, reqName, parentId, ln);
        this.model.nodes[nid].srcNameId = verName;
        this.model.nodes[nid].dstNameId = reqName;
        this.parseBody(nid);
        return;
      }
      if (this.consumeKw("attribute" as u8*)) {
        let name: i32 = this.readQualifiedName();
        let nid: i32 = this.model.addNode(SysmlElemKind.Attribute as i32, name, parentId, ln);
        this.model.nodes[nid].typeNameId = this.parseOptionalTypeAndConj();
        if (this.matchChar(61)) {
          this.model.nodes[nid].exprId = this.readUntilSemiOrBrace();
        }
        let _semi = this.matchChar(59);
        return;
      }
      if (this.consumeKw("in" as u8*) || this.consumeKw("out" as u8*) || this.consumeKw("ref" as u8*) || this.consumeKw("subject" as u8*)) {
        let _skip = this.readUntilSemiOrBrace();
        let _semi = this.matchChar(59);
        return;
      }
    }
    // Skip unrecognized statement safely
    let _rest = this.readUntilSemiOrBrace();
    if (this.peek(0) == 59) this.pos += 1;
    else if (this.peek(0) == 123) this.parseBody(-1);
  }
}

export function sysmlParse(srcPtr: usize, srcLen: i32): SysmlModel {
  let model = new SysmlModel();
  let parser = new SysmlParser(srcPtr, srcLen, model);
  while (parser.pos < parser.len) {
    parser.skipWs();
    if (parser.pos >= parser.len) break;
    parser.parseStatement(-1);
  }
  return model;
}
