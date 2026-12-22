// SPDX-License-Identifier: AGPL-3.0-or-later
// Subset recursive-descent parser for Modelica (.mo).
// Supports: package/model/connector/record/block, extends, parameter/constant/input/output/flow,
// modifications (R=10.0, unit="V"), equation/initial equation, connect(a.p, b.n), der(x), expressions.
// Stage-0 compatible (zero generics, zero closures, strict unsafe).
import {
  MO_CODE_PARSE_ERROR,
  MoCausality,
  MoClassDef,
  MoClassKind,
  MoComponent,
  MoDiagSeverity,
  MoEquation,
  MoExpr,
  MoExprKind,
  MoMod,
  MoProgram,
  MoVariability,
} from "./ast";

function moIsAlpha(c: i32): bool {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c == 95;
}

function moIsDigit(c: i32): bool {
  return c >= 48 && c <= 57;
}

function moIsAlnum(c: i32): bool {
  return moIsAlpha(c) || moIsDigit(c);
}

class MoParser {
  src: usize;
  len: i32;
  pos: i32;
  line: i32;
  prog: MoProgram;

  constructor(src: usize, len: i32, prog: MoProgram) {
    this.src = src;
    this.len = len;
    this.pos = 0;
    this.line = 1;
    this.prog = prog;
  }

  peek(off: i32): i32 {
    let idx: i32 = this.pos + off;
    if (idx < 0 || idx >= this.len) return 0;
    unsafe {
      return (this.src as u8*)[idx] as i32;
    }
  }

  skipWsAndComments(): void {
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
    this.skipWsAndComments();
    if (this.peek(0) == ch) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  readIdent(): i32 {
    this.skipWsAndComments();
    if (!moIsAlpha(this.peek(0))) return -1;
    let start: i32 = this.pos;
    while (this.pos < this.len && moIsAlnum(this.peek(0))) this.pos += 1;
    return this.prog.pool.intern(this.src + (start as usize), this.pos - start);
  }

  peekIdentEq(lit: u8*): bool {
    this.skipWsAndComments();
    if (!moIsAlpha(this.peek(0))) return false;
    let start: i32 = this.pos;
    let i: i32 = start;
    unsafe {
      while (i < this.len && moIsAlnum((this.src as u8*)[i] as i32)) i += 1;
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
    if (!this.peekIdentEq(lit)) return false;
    while (this.pos < this.len && moIsAlnum(this.peek(0))) this.pos += 1;
    return true;
  }

  readStringLit(): i32 {
    this.skipWsAndComments();
    if (this.peek(0) != 34) return -1;
    this.pos += 1;
    let start: i32 = this.pos;
    while (this.pos < this.len && this.peek(0) != 34) {
      if (this.peek(0) == 92 && this.pos + 1 < this.len) {
        this.pos += 2;
      } else {
        if (this.peek(0) == 10) this.line += 1;
        this.pos += 1;
      }
    }
    let id: i32 = this.prog.pool.intern(this.src + (start as usize), this.pos - start);
    if (this.peek(0) == 34) this.pos += 1;
    return id;
  }

  skipStringComment(): void {
    this.skipWsAndComments();
    if (this.peek(0) == 34) {
      let _ = this.readStringLit();
    }
  }

  skipBalancedParens(): void {
    if (!this.matchChar(40)) return;
    let depth: i32 = 1;
    while (this.pos < this.len && depth > 0) {
      let c: i32 = this.peek(0);
      if (c == 34) {
        let _ = this.readStringLit();
      } else if (c == 40) {
        depth += 1;
        this.pos += 1;
      } else if (c == 41) {
        depth -= 1;
        this.pos += 1;
      } else {
        if (c == 10) this.line += 1;
        this.pos += 1;
      }
    }
  }

  skipAnnotationIfPresent(): void {
    unsafe {
      if (this.consumeKw("annotation" as u8*)) {
        this.skipWsAndComments();
        if (this.peek(0) == 40) this.skipBalancedParens();
      }
    }
  }

  parseQualifiedIdent(): i32 {
    let first: i32 = this.readIdent();
    if (first < 0) return -1;
    let acc: i32 = first;
    while (this.matchChar(46)) {
      let part: i32 = this.readIdent();
      if (part < 0) break;
      acc = this.prog.pool.concatDot(acc, part);
    }
    return acc;
  }

  parseNumber(): i32 {
    this.skipWsAndComments();
    let ln: i32 = this.line;
    let val: f64 = 0.0;
    let isFloat: bool = false;
    while (this.pos < this.len && moIsDigit(this.peek(0))) {
      val = val * 10.0 + ((this.peek(0) - 48) as f64);
      this.pos += 1;
    }
    if (this.peek(0) == 46) {
      isFloat = true;
      this.pos += 1;
      let scale: f64 = 0.1;
      while (this.pos < this.len && moIsDigit(this.peek(0))) {
        val += ((this.peek(0) - 48) as f64) * scale;
        scale *= 0.1;
        this.pos += 1;
      }
    }
    if (this.peek(0) == 101 || this.peek(0) == 69) {
      isFloat = true;
      this.pos += 1;
      let negExp: bool = false;
      if (this.peek(0) == 45) {
        negExp = true;
        this.pos += 1;
      } else if (this.peek(0) == 43) {
        this.pos += 1;
      }
      let ev: i32 = 0;
      while (this.pos < this.len && moIsDigit(this.peek(0))) {
        ev = ev * 10 + (this.peek(0) - 48);
        this.pos += 1;
      }
      let p10: f64 = 1.0;
      for (let i: i32 = 0; i < ev && i < 64; i += 1) p10 *= 10.0;
      val = (val / p10) if negExp else (val * p10);
    }
    let kind: i32 = (MoExprKind.RealLit as i32) if isFloat else (MoExprKind.IntLit as i32);
    return this.prog.addExpr(new MoExpr(kind, val, -1, -1, -1, ln));
  }

  parsePrimary(): i32 {
    this.skipWsAndComments();
    let ln: i32 = this.line;
    let c: i32 = this.peek(0);
    if (c == 40) {
      this.pos += 1;
      let inner: i32 = this.parseAddSub();
      let _ = this.matchChar(41);
      return inner;
    }
    if (moIsDigit(c)) {
      return this.parseNumber();
    }
    if (moIsAlpha(c)) {
      unsafe {
        if (this.consumeKw("true" as u8*)) {
          return this.prog.addExpr(new MoExpr(MoExprKind.BoolLit as i32, 1.0, -1, -1, -1, ln));
        }
        if (this.consumeKw("false" as u8*)) {
          return this.prog.addExpr(new MoExpr(MoExprKind.BoolLit as i32, 0.0, -1, -1, -1, ln));
        }
        if (this.consumeKw("der" as u8*)) {
          if (this.matchChar(40)) {
            let arg: i32 = this.parseAddSub();
            let _ = this.matchChar(41);
            return this.prog.addExpr(new MoExpr(MoExprKind.Der as i32, 0.0, -1, arg, -1, ln));
          }
        }
      }
      let qname: i32 = this.parseQualifiedIdent();
      this.skipWsAndComments();
      if (this.peek(0) == 40) {
        this.pos += 1;
        let firstArg: i32 = -1;
        this.skipWsAndComments();
        if (this.peek(0) != 41) {
          firstArg = this.parseAddSub();
          while (this.matchChar(44)) {
            let _ = this.parseAddSub();
          }
        }
        let _ = this.matchChar(41);
        return this.prog.addExpr(new MoExpr(MoExprKind.Call as i32, 0.0, qname, firstArg, -1, ln));
      }
      return this.prog.addExpr(new MoExpr(MoExprKind.Ident as i32, 0.0, qname, -1, -1, ln));
    }
    return this.prog.addExpr(new MoExpr(MoExprKind.RealLit as i32, 0.0, -1, -1, -1, ln));
  }

  parsePow(): i32 {
    let left: i32 = this.parsePrimary();
    this.skipWsAndComments();
    if (this.peek(0) == 94) {
      let ln: i32 = this.line;
      this.pos += 1;
      let right: i32 = this.parseUnary();
      return this.prog.addExpr(new MoExpr(MoExprKind.Pow as i32, 0.0, -1, left, right, ln));
    }
    return left;
  }

  parseUnary(): i32 {
    this.skipWsAndComments();
    let ln: i32 = this.line;
    if (this.peek(0) == 45) {
      this.pos += 1;
      let operand: i32 = this.parseUnary();
      return this.prog.addExpr(new MoExpr(MoExprKind.Neg as i32, 0.0, -1, operand, -1, ln));
    }
    if (this.peek(0) == 43) {
      this.pos += 1;
      return this.parseUnary();
    }
    return this.parsePow();
  }

  parseMulDiv(): i32 {
    let left: i32 = this.parseUnary();
    while (true) {
      this.skipWsAndComments();
      let ln: i32 = this.line;
      let c: i32 = this.peek(0);
      if (c == 42) {
        this.pos += 1;
        let right: i32 = this.parseUnary();
        left = this.prog.addExpr(new MoExpr(MoExprKind.Mul as i32, 0.0, -1, left, right, ln));
      } else if (c == 47 && this.peek(1) != 47 && this.peek(1) != 42) {
        this.pos += 1;
        let right: i32 = this.parseUnary();
        left = this.prog.addExpr(new MoExpr(MoExprKind.Div as i32, 0.0, -1, left, right, ln));
      } else {
        break;
      }
    }
    return left;
  }

  parseAddSub(): i32 {
    let left: i32 = this.parseMulDiv();
    while (true) {
      this.skipWsAndComments();
      let ln: i32 = this.line;
      let c: i32 = this.peek(0);
      if (c == 43) {
        this.pos += 1;
        let right: i32 = this.parseMulDiv();
        left = this.prog.addExpr(new MoExpr(MoExprKind.Add as i32, 0.0, -1, left, right, ln));
      } else if (c == 45) {
        this.pos += 1;
        let right: i32 = this.parseMulDiv();
        left = this.prog.addExpr(new MoExpr(MoExprKind.Sub as i32, 0.0, -1, left, right, ln));
      } else {
        break;
      }
    }
    return left;
  }

  parseModsInto(comp: MoComponent): void {
    comp.modStart = this.prog.modCount;
    comp.modCount = 0;
    if (!this.matchChar(40)) return;
    while (true) {
      this.skipWsAndComments();
      if (this.peek(0) == 41 || this.pos >= this.len) break;
      let modName: i32 = this.readIdent();
      if (modName < 0) {
        this.pos += 1;
        continue;
      }
      if (this.matchChar(61)) {
        this.skipWsAndComments();
        let strVal: i32 = -1;
        let exprVal: i32 = -1;
        if (this.peek(0) == 34) {
          strVal = this.readStringLit();
          unsafe {
            if (this.prog.pool.eqLit(modName, "unit" as u8*)) {
              comp.unitId = strVal;
            }
          }
        } else {
          exprVal = this.parseAddSub();
          unsafe {
            if (this.prog.pool.eqLit(modName, "start" as u8*)) {
              comp.startExpr = exprVal;
            }
          }
        }
        let _ = this.prog.addMod(new MoMod(modName, exprVal, strVal));
        comp.modCount += 1;
      }
      if (!this.matchChar(44)) break;
    }
    let _ = this.matchChar(41);
  }

  parseClassKind(): i32 {
    unsafe {
      if (this.consumeKw("model" as u8*)) return MoClassKind.Model as i32;
      if (this.consumeKw("connector" as u8*)) return MoClassKind.Connector as i32;
      if (this.consumeKw("record" as u8*)) return MoClassKind.Record as i32;
      if (this.consumeKw("block" as u8*)) return MoClassKind.Block as i32;
      if (this.consumeKw("package" as u8*)) return MoClassKind.Package as i32;
      if (this.consumeKw("type" as u8*)) return MoClassKind.Type as i32;
      if (this.consumeKw("function" as u8*)) return MoClassKind.Function as i32;
    }
    return -1;
  }

  parseClass(): i32 {
    let ln: i32 = this.line;
    let kind: i32 = this.parseClassKind();
    if (kind < 0) return -1;
    let clsName: i32 = this.readIdent();
    if (clsName < 0) {
      unsafe {
        this.prog.addDiag(MO_CODE_PARSE_ERROR, MoDiagSeverity.Error as i32, ln, "Expected class name." as u8*);
      }
      return -1;
    }
    this.skipStringComment();

    let cls = new MoClassDef();
    cls.nameId = clsName;
    cls.kind = kind;
    cls.line = ln;
    cls.compStart = this.prog.compCount;
    cls.compCount = 0;
    cls.eqStart = this.prog.eqCount;
    cls.eqCount = 0;

    // Collect components and equations into local buffers then append contiguously
    // (nested classes like inside a `package` are parsed independently into prog.classes).
    let inEquation: bool = false;
    let isInitial: bool = false;
    let isProtected: bool = false;

    while (this.pos < this.len) {
      this.skipWsAndComments();
      if (this.pos >= this.len) break;
      unsafe {
        if (this.consumeKw("end" as u8*)) {
          let _endName = this.readIdent();
          let _semi = this.matchChar(59);
          break;
        }
        if (this.consumeKw("public" as u8*)) {
          inEquation = false;
          isProtected = false;
          continue;
        }
        if (this.consumeKw("protected" as u8*)) {
          inEquation = false;
          isProtected = true;
          continue;
        }
        if (this.consumeKw("initial" as u8*)) {
          if (this.consumeKw("equation" as u8*)) {
            inEquation = true;
            isInitial = true;
            continue;
          }
          continue;
        }
        if (this.consumeKw("equation" as u8*)) {
          inEquation = true;
          isInitial = false;
          continue;
        }
        if (this.peekIdentEq("model" as u8*) ||
            this.peekIdentEq("connector" as u8*) ||
            this.peekIdentEq("record" as u8*) ||
            this.peekIdentEq("block" as u8*) ||
            this.peekIdentEq("package" as u8*) ||
            this.peekIdentEq("type" as u8*) ||
            this.peekIdentEq("function" as u8*)) {
          let _nested = this.parseClass();
          continue;
        }
        if (this.consumeKw("extends" as u8*)) {
          cls.extendsNameId = this.parseQualifiedIdent();
          this.skipWsAndComments();
          if (this.peek(0) == 40) this.skipBalancedParens();
          this.skipStringComment();
          this.skipAnnotationIfPresent();
          let _semi = this.matchChar(59);
          continue;
        }
      }

      if (inEquation) {
        let eqLn: i32 = this.line;
        unsafe {
          if (this.consumeKw("connect" as u8*)) {
            let _lp = this.matchChar(40);
            let aName: i32 = this.parseQualifiedIdent();
            let _comma = this.matchChar(44);
            let bName: i32 = this.parseQualifiedIdent();
            let _rp = this.matchChar(41);
            this.skipStringComment();
            this.skipAnnotationIfPresent();
            let _semi = this.matchChar(59);
            let aExpr: i32 = this.prog.addExpr(new MoExpr(MoExprKind.Ident as i32, 0.0, aName, -1, -1, eqLn));
            let bExpr: i32 = this.prog.addExpr(new MoExpr(MoExprKind.Ident as i32, 0.0, bName, -1, -1, eqLn));
            let _eqIdx = this.prog.addEq(new MoEquation(isInitial, true, aExpr, bExpr, eqLn));
            cls.eqCount += 1;
            continue;
          }
        }
        let lhs: i32 = this.parseAddSub();
        if (this.matchChar(61)) {
          let rhs: i32 = this.parseAddSub();
          this.skipStringComment();
          this.skipAnnotationIfPresent();
          let _semi = this.matchChar(59);
          let _eqIdx = this.prog.addEq(new MoEquation(isInitial, false, lhs, rhs, eqLn));
          cls.eqCount += 1;
        } else {
          // Recover to next semicolon
          while (this.pos < this.len && this.peek(0) != 59) {
            if (this.peek(0) == 10) this.line += 1;
            this.pos += 1;
          }
          let _semi = this.matchChar(59);
        }
        continue;
      }

      // Component declaration
      let compLn: i32 = this.line;
      let comp = new MoComponent();
      comp.line = compLn;
      comp.isProtected = isProtected;
      while (true) {
        unsafe {
          if (this.consumeKw("parameter" as u8*)) {
            comp.variability = MoVariability.Parameter as i32;
          } else if (this.consumeKw("constant" as u8*)) {
            comp.variability = MoVariability.Constant as i32;
          } else if (this.consumeKw("discrete" as u8*)) {
            comp.variability = MoVariability.Discrete as i32;
          } else if (this.consumeKw("input" as u8*)) {
            comp.causality = MoCausality.Input as i32;
          } else if (this.consumeKw("output" as u8*)) {
            comp.causality = MoCausality.Output as i32;
          } else if (this.consumeKw("flow" as u8*)) {
            comp.isFlow = true;
          } else if (this.consumeKw("final" as u8*)) {
            continue;
          } else {
            break;
          }
        }
      }
      let typeName: i32 = this.parseQualifiedIdent();
      if (typeName < 0) {
        this.pos += 1;
        continue;
      }
      comp.typeNameId = typeName;
      let compName: i32 = this.readIdent();
      if (compName < 0) {
        while (this.pos < this.len && this.peek(0) != 59) this.pos += 1;
        let _semi = this.matchChar(59);
        continue;
      }
      comp.nameId = compName;
      this.skipWsAndComments();
      if (this.peek(0) == 40) {
        this.parseModsInto(comp);
      }
      if (this.matchChar(61)) {
        comp.bindingExpr = this.parseAddSub();
      }
      this.skipStringComment();
      this.skipAnnotationIfPresent();
      let _semi = this.matchChar(59);
      let _cIdx = this.prog.addComp(comp);
      cls.compCount += 1;
    }

    return this.prog.addClass(cls);
  }
}

export function moParseProgram(srcPtr: usize, srcLen: i32): MoProgram {
  let prog = new MoProgram();
  let parser = new MoParser(srcPtr, srcLen, prog);
  while (parser.pos < parser.len) {
    parser.skipWsAndComments();
    if (parser.pos >= parser.len) break;
    unsafe {
      if (parser.consumeKw("within" as u8*)) {
        let _pkg = parser.parseQualifiedIdent();
        let _semi = parser.matchChar(59);
        continue;
      }
    }
    let cid: i32 = parser.parseClass();
    if (cid < 0) {
      parser.pos += 1;
    }
  }
  return prog;
}
