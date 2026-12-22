// SPDX-License-Identifier: AGPL-3.0-or-later
// Clippy-style lint warning pass (`--warn`, `--warn-strict`, `msc lint`):
//   MSW001 (style, auto-fix):       unused import
//   MSW002 (correctness):           unreachable statement or switch/match arm
//   MSW003 (suspicious):            empty `catch` block without `_`-prefixed binding
//   MSW004 (suspicious):            suspicious floating-point `==`/`!=` (skipping `x == x` and `0.0`)
//   MSW005 (style, auto-fix):       never-reassigned `let` local (suggest `const`)
//   MSW006 (style, auto-fix):       redundant identity cast (`x as T` where `x` is already `T`)
//   MSW007 (style):                 unused `private` class field or method
//   MSW008 (suspicious):            variable shadowing in nested block scope
//   MSW009 (correctness, auto-fix): self-assignment (`x = x`)
//   MSW010 (suspicious):            identical `if`/`else` branches (structural AST equality)
//   MSW011 (correctness):           constant boolean condition (`if (true)`, `if (false)`, `while (false)`)
//   MSW012 (style, auto-fix):       redundant boolean comparison / double negation / trivial if-return
//   MSW013 (correctness):           unsigned comparison tautology (`u >= 0` or `u < 0`)
//   MSW014 (suspicious):            suspicious bitwise/comparison precedence (`a & b == 0`)
//   MSW015 (suspicious):            empty `if`/`else`/`while`/`for` body
//   MSW016 (suspicious, --warn-strict): lossy integer narrowing cast without bitmask
//   MSW017 (suspicious):            ignored non-void pure/fallible call result
//   MSW018 (perf):                  needless `.clone()` or `.toString()` on `String` or temporary
import { String } from "@modelscript/std/text/string";
import { AstNode, NodeKind } from "../ir/ast";
import {
  TY_BOOL,
  TY_F32,
  TY_F64,
  TY_I8,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_STR,
  TY_U8,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_USIZE,
} from "../ir/types";
import {
  TK_AMP,
  TK_BANG,
  TK_CARET,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_MINUSMINUS,
  TK_NEQ,
  TK_PIPE,
  TK_PLUS,
  TK_PLUSPLUS,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import { diagWarnAtFileIdSpan } from "../diag";

const MAX_LINT_DEPTH: i32 = 256;
const MAX_AST_EQ_DEPTH: i32 = 64;

export const LINT_RULE_COUNT: i32 = 18;

// Auto-fix action kinds attached to structured `LintFinding` records.
export const LINT_FIX_NONE: i32 = 0;
export const LINT_FIX_REMOVE_IMPORT: i32 = 1;
export const LINT_FIX_LET_TO_CONST: i32 = 2;
export const LINT_FIX_UNWRAP_CAST: i32 = 3;
export const LINT_FIX_REMOVE_SELF_ASSIGN: i32 = 4;
export const LINT_FIX_SIMPLIFY_BOOL_CMP_RHS: i32 = 5;
export const LINT_FIX_SIMPLIFY_BOOL_CMP_LHS: i32 = 6;
export const LINT_FIX_REMOVE_DOUBLE_BANG: i32 = 7;

export class LintFinding {
  fileId: i32;
  ruleNum: i32;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  msg: String;
  node: AstNode?;
  auxNode: AstNode?;
  fixKind: i32;
  fixNegate: bool;
  next: LintFinding?;
}

// Active filter and strict-mode configuration (no cross-module String globals).
let gLintIncludePtr: usize = 0;
let gLintIncludeLen: i32 = 0;
let gLintDisablePtr: usize = 0;
let gLintDisableLen: i32 = 0;
let gLintStrict: bool = false;

export function setLintRuleFilter(includeRule: String, disableRules: String): void {
  if (includeRule.isValid() && includeRule.len > 0) {
    gLintIncludePtr = includeRule.data as usize;
    gLintIncludeLen = includeRule.len as i32;
  } else {
    gLintIncludePtr = 0;
    gLintIncludeLen = 0;
  }
  if (disableRules.isValid() && disableRules.len > 0) {
    gLintDisablePtr = disableRules.data as usize;
    gLintDisableLen = disableRules.len as i32;
  } else {
    gLintDisablePtr = 0;
    gLintDisableLen = 0;
  }
}

export function setLintStrict(enabled: bool): void {
  gLintStrict = enabled;
}

export function getLintStrict(): bool {
  return gLintStrict;
}

export function lintRuleCount(): i32 {
  return LINT_RULE_COUNT;
}

export function lintRuleCode(ruleNum: i32): String {
  switch (ruleNum) {
    case 1: return "MSW001";
    case 2: return "MSW002";
    case 3: return "MSW003";
    case 4: return "MSW004";
    case 5: return "MSW005";
    case 6: return "MSW006";
    case 7: return "MSW007";
    case 8: return "MSW008";
    case 9: return "MSW009";
    case 10: return "MSW010";
    case 11: return "MSW011";
    case 12: return "MSW012";
    case 13: return "MSW013";
    case 14: return "MSW014";
    case 15: return "MSW015";
    case 16: return "MSW016";
    case 17: return "MSW017";
    case 18: return "MSW018";
    default: return "MSW000";
  }
}

export function lintRuleName(ruleNum: i32): String {
  switch (ruleNum) {
    case 1: return "unused-import";
    case 2: return "unreachable-code";
    case 3: return "empty-catch";
    case 4: return "float-equality";
    case 5: return "prefer-const";
    case 6: return "redundant-cast";
    case 7: return "unused-private-member";
    case 8: return "shadowed-local";
    case 9: return "self-assignment";
    case 10: return "identical-branches";
    case 11: return "const-condition";
    case 12: return "redundant-bool";
    case 13: return "unsigned-tautology";
    case 14: return "suspicious-precedence";
    case 15: return "empty-body";
    case 16: return "lossy-narrowing-cast";
    case 17: return "ignored-call-result";
    case 18: return "needless-clone-tostring";
    default: return "unknown";
  }
}

export function lintRuleCategory(ruleNum: i32): String {
  switch (ruleNum) {
    case 1: return "style";
    case 2: return "correctness";
    case 3: return "suspicious";
    case 4: return "suspicious";
    case 5: return "style";
    case 6: return "style";
    case 7: return "style";
    case 8: return "suspicious";
    case 9: return "correctness";
    case 10: return "suspicious";
    case 11: return "correctness";
    case 12: return "style";
    case 13: return "correctness";
    case 14: return "suspicious";
    case 15: return "suspicious";
    case 16: return "suspicious";
    case 17: return "suspicious";
    case 18: return "perf";
    default: return "style";
  }
}

export function lintRuleIsAutoFixable(ruleNum: i32): bool {
  return ruleNum == 1 || ruleNum == 5 || ruleNum == 6 || ruleNum == 9 || ruleNum == 12;
}

function tokenMatchesRule(tok: String, ruleNum: i32): bool {
  if (!tok.isValid() || tok.len <= 0) return false;
  if (tok.equals(String.fromCString("all" as usize))) return true;
  if (ruleNum <= 0) return false;
  if (tok.equals(lintRuleCode(ruleNum))) return true;
  if (tok.equals(lintRuleName(ruleNum))) return true;
  return false;
}

function listContainsRule(listPtr: usize, listLen: i32, ruleNum: i32): bool {
  if (listPtr == 0 || listLen <= 0) return false;
  unsafe { let data = listPtr as u8*;
  let i: i32 = 0;
  while (i < listLen) {
    while (i < listLen && (data[i] == (' ' as u8) || data[i] == (',' as u8) || data[i] == ('\t' as u8))) {
      i += 1;
    }
    let start = i;
    while (i < listLen && data[i] != (',' as u8)) {
      i += 1;
    }
    let end = i;
    while (end > start && (data[end - 1] == (' ' as u8) || data[end - 1] == ('\t' as u8))) {
      end -= 1;
    }
    if (end > start) {
      let tok = String.new(listPtr + (start as usize), (end - start) as isize);
      if (tokenMatchesRule(tok, ruleNum)) return true;
    }
  } }
  return false;
}

export function isLintRuleEnabled(ruleNum: i32): bool {
  if (gLintIncludeLen > 0) {
    if (ruleNum <= 0) return false;
    if (!listContainsRule(gLintIncludePtr, gLintIncludeLen, ruleNum)) return false;
  }
  if (gLintDisableLen > 0 && ruleNum > 0) {
    if (listContainsRule(gLintDisablePtr, gLintDisableLen, ruleNum)) return false;
  }
  return true;
}

function isIgnoredLocalName(name: String): bool {
  if (!name.isValid() || name.len <= 0) return true;
  // Skip `_`-prefixed names (including compiler-generated `__` temps).
  unsafe { if (name.data[0] == ('_' as u8)) return true; }
  if (name.equals(String.fromCString("this" as usize))) return true;
  if (name.equals(String.fromCString("self" as usize))) return true;
  return false;
}

function isIgnoredPrivateMemberName(name: String): bool {
  if (!name.isValid() || name.len <= 0) return true;
  unsafe { if (name.data[0] == ('_' as u8)) return true; }
  if (name.equals(String.fromCString("constructor" as usize))) return true;
  if (name.equals(String.fromCString("destructor" as usize))) return true;
  return false;
}

function isFloatTypeId(ty: i32): bool {
  return ty == TY_F32 || ty == TY_F64;
}

function isUnsignedTypeId(ty: i32): bool {
  return ty == TY_U8 || ty == TY_U16 || ty == TY_U32 || ty == TY_U64 || ty == TY_USIZE;
}

function intTypeBitWidth(ty: i32): i32 {
  if (ty == TY_I8 || ty == TY_U8) return 8;
  if (ty == TY_I16 || ty == TY_U16) return 16;
  if (ty == TY_I32 || ty == TY_U32) return 32;
  if (ty == TY_I64 || ty == TY_U64) return 64;
  return 0;
}

function typeIdName(ty: i32): String {
  switch (ty) {
    case TY_I8: return "i8";
    case TY_I16: return "i16";
    case TY_I32: return "i32";
    case TY_I64: return "i64";
    case TY_U8: return "u8";
    case TY_U16: return "u16";
    case TY_U32: return "u32";
    case TY_U64: return "u64";
    case TY_USIZE: return "usize";
    case TY_F32: return "f32";
    case TY_F64: return "f64";
    case TY_BOOL: return "bool";
    case TY_STR: return "String";
    default: return "int";
  }
}

function isSimpleTypeNode(n: AstNode): bool {
  return n.kind == NodeKind.TypeNamed && n.op == 0 && n.firstChild == null && n.extLen == 0 && n.nameLen > 0;
}

function isStringTypeNode(tn: AstNode?): bool {
  if (tn == null || !isSimpleTypeNode(tn)) return false;
  return tn.nameView().equals(String.fromCString("String" as usize));
}

function exactTypeIdFromTypeNode(tn: AstNode?): i32 {
  if (tn == null || !isSimpleTypeNode(tn)) return 0;
  let s = tn.nameView();
  if (s.equals(String.fromCString("i32" as usize))) return TY_I32;
  if (s.equals(String.fromCString("i64" as usize))) return TY_I64;
  if (s.equals(String.fromCString("f64" as usize))) return TY_F64;
  if (s.equals(String.fromCString("f32" as usize))) return TY_F32;
  if (s.equals(String.fromCString("u8" as usize))) return TY_U8;
  if (s.equals(String.fromCString("u32" as usize))) return TY_U32;
  if (s.equals(String.fromCString("u64" as usize))) return TY_U64;
  if (s.equals(String.fromCString("i8" as usize))) return TY_I8;
  if (s.equals(String.fromCString("i16" as usize))) return TY_I16;
  if (s.equals(String.fromCString("u16" as usize))) return TY_U16;
  if (s.equals(String.fromCString("bool" as usize))) return TY_BOOL;
  if (s.equals(String.fromCString("usize" as usize))) return TY_USIZE;
  if (s.equals(String.fromCString("String" as usize))) return TY_STR;
  return 0;
}

function isSameIdent(a: AstNode, b: AstNode): bool {
  if (a.kind != NodeKind.Ident || b.kind != NodeKind.Ident) return false;
  if (a.nameLen <= 0 || b.nameLen <= 0) return false;
  return a.nameView().equals(b.nameView());
}

function isPureMemberOrIdent(n: AstNode?, depth: i32): bool {
  if (n == null || depth > 32) return false;
  if (n.kind == NodeKind.Ident) return n.nameLen > 0;
  if (n.kind == NodeKind.Member) {
    return n.nameLen > 0 && isPureMemberOrIdent(n.left, depth + 1);
  }
  return false;
}

function isZeroFloatLit(n: AstNode): bool {
  if (n.kind == NodeKind.Float) {
    return n.getFloatVal() == 0.0;
  }
  if (n.kind == NodeKind.Unary && n.op == TK_MINUS && n.left != null && n.left.kind == NodeKind.Float) {
    return n.left.getFloatVal() == 0.0;
  }
  return false;
}

function isZeroIntLit(n: AstNode): bool {
  return n.kind == NodeKind.Int && n.intVal == 0 && n.intVal64 == 0i64;
}

function intLitFitsInType(n: AstNode, targetTy: i32): bool {
  if (n.kind != NodeKind.Int) return false;
  let v = n.intVal64;
  switch (targetTy) {
    case TY_I8: return v >= -128i64 && v <= 127i64;
    case TY_U8: return v >= 0i64 && v <= 255i64;
    case TY_I16: return v >= -32768i64 && v <= 32767i64;
    case TY_U16: return v >= 0i64 && v <= 65535i64;
    case TY_I32: return v >= -2147483648i64 && v <= 2147483647i64;
    case TY_U32: return v >= 0i64 && v <= 4294967295i64;
    default: return false;
  }
}

function isTerminatingStmt(n: AstNode): bool {
  let k = n.kind;
  return k == NodeKind.Return || k == NodeKind.Throw || k == NodeKind.Break || k == NodeKind.Continue;
}

function isEmptyBlock(n: AstNode?): bool {
  return n != null && n.kind == NodeKind.Block && n.firstChild == null;
}

function isComparisonOp(op: i32): bool {
  return op == TK_EQEQ || op == TK_NEQ || op == TK_LT || op == TK_LTE || op == TK_GT || op == TK_GTE;
}

function isBitwiseOp(op: i32): bool {
  return op == TK_AMP || op == TK_PIPE || op == TK_CARET;
}

function boolReturnValueOfStmt(stmt: AstNode?): i32 {
  if (stmt == null) return -1;
  if (stmt.kind == NodeKind.Return && stmt.left != null && stmt.left.kind == NodeKind.Bool) {
    return stmt.left.intVal;
  }
  if (stmt.kind == NodeKind.Block) {
    let ch = stmt.firstChild;
    if (ch != null && ch.next == null && ch.kind == NodeKind.Return && ch.left != null && ch.left.kind == NodeKind.Bool) {
      return ch.left.intVal;
    }
  }
  return -1;
}

function astNodesEqual(a: AstNode?, b: AstNode?, depth: i32): bool {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  if (depth > MAX_AST_EQ_DEPTH) return false;
  if (a.kind != b.kind || a.op != b.op) return false;
  let k = a.kind;
  if (k == NodeKind.Int) {
    if (a.intVal != b.intVal || a.intVal64 != b.intVal64) return false;
  } else if (k == NodeKind.Float) {
    if (a.getFloatVal() != b.getFloatVal()) return false;
  } else if (k == NodeKind.Bool) {
    if (a.intVal != b.intVal) return false;
  } else if (
    k == NodeKind.Ident ||
    k == NodeKind.Str ||
    k == NodeKind.Member ||
    k == NodeKind.OptMember ||
    k == NodeKind.TypeNamed ||
    k == NodeKind.Field ||
    k == NodeKind.Prop ||
    k == NodeKind.Let
  ) {
    if (a.nameLen != b.nameLen) return false;
    if (a.nameLen > 0 && !a.nameView().equals(b.nameView())) return false;
    if (k == NodeKind.Let && a.intVal != b.intVal) return false;
  }
  if (a.extLen != b.extLen) return false;
  if (a.extLen > 0 && !a.extView().equals(b.extView())) return false;
  if (!astNodesEqual(a.typeNode, b.typeNode, depth + 1)) return false;
  if (!astNodesEqual(a.left, b.left, depth + 1)) return false;
  if (!astNodesEqual(a.right, b.right, depth + 1)) return false;
  if (!astNodesEqual(a.extra, b.extra, depth + 1)) return false;
  let ca = a.firstChild;
  let cb = b.firstChild;
  while (ca != null && cb != null) {
    if (!astNodesEqual(ca, cb, depth + 1)) return false;
    ca = ca.next;
    cb = cb.next;
  }
  return ca == null && cb == null;
}

function isPureCallName(rawName: String): bool {
  if (!rawName.isValid() || rawName.len <= 0) return false;
  let name = rawName;
  unsafe { if (name.len > 4 && (name.data[0] as i32) == 95 && (name.data[1] as i32) == 109) {
    let p: isize = 2;
    while (p < name.len && (name.data[p] as i32) >= 48 && (name.data[p] as i32) <= 57) p += 1;
    if (p > 2 && p < name.len && (name.data[p] as i32) == 95) {
      name = name.slice(p + 1, name.len);
    }
  } }
  if (name.equals(String.fromCString("abs" as usize))) return true;
  if (name.equals(String.fromCString("min" as usize))) return true;
  if (name.equals(String.fromCString("max" as usize))) return true;
  if (name.equals(String.fromCString("sqrt" as usize))) return true;
  if (name.equals(String.fromCString("pow" as usize))) return true;
  if (name.equals(String.fromCString("floor" as usize))) return true;
  if (name.equals(String.fromCString("ceil" as usize))) return true;
  if (name.equals(String.fromCString("round" as usize))) return true;
  if (name.equals(String.fromCString("sin" as usize))) return true;
  if (name.equals(String.fromCString("cos" as usize))) return true;
  if (name.equals(String.fromCString("tan" as usize))) return true;
  if (name.equals(String.fromCString("strlen" as usize))) return true;
  if (name.equals(String.fromCString("strcmp" as usize))) return true;
  if (name.equals(String.fromCString("strncmp" as usize))) return true;
  if (name.equals(String.fromCString("memcmp" as usize))) return true;
  if (name.equals(String.fromCString("parseI32" as usize))) return true;
  if (name.equals(String.fromCString("parseI64" as usize))) return true;
  if (name.equals(String.fromCString("parseF64" as usize))) return true;
  if (name.equals(String.fromCString("formatI32" as usize))) return true;
  if (name.equals(String.fromCString("concat" as usize))) return true;
  if (name.equals(String.fromCString("clone" as usize))) return true;
  return false;
}

function isPureMethodName(name: String): bool {
  if (!name.isValid() || name.len <= 0) return false;
  if (name.equals(String.fromCString("equals" as usize))) return true;
  if (name.equals(String.fromCString("startsWith" as usize))) return true;
  if (name.equals(String.fromCString("endsWith" as usize))) return true;
  if (name.equals(String.fromCString("contains" as usize))) return true;
  if (name.equals(String.fromCString("indexOf" as usize))) return true;
  if (name.equals(String.fromCString("slice" as usize))) return true;
  if (name.equals(String.fromCString("substring" as usize))) return true;
  if (name.equals(String.fromCString("trim" as usize))) return true;
  if (name.equals(String.fromCString("toLowerCase" as usize))) return true;
  if (name.equals(String.fromCString("toUpperCase" as usize))) return true;
  if (name.equals(String.fromCString("toString" as usize))) return true;
  if (name.equals(String.fromCString("clone" as usize))) return true;
  if (name.equals(String.fromCString("isEmpty" as usize))) return true;
  if (name.equals(String.fromCString("isValid" as usize))) return true;
  if (name.equals(String.fromCString("hash" as usize))) return true;
  if (name.equals(String.fromCString("compareTo" as usize))) return true;
  if (name.equals(String.fromCString("charAt" as usize))) return true;
  if (name.equals(String.fromCString("byteAt" as usize))) return true;
  return false;
}

function isTemporaryExpr(n: AstNode): bool {
  let k = n.kind;
  return k == NodeKind.Str || k == NodeKind.Fstr || k == NodeKind.NewExpr || k == NodeKind.Call;
}

class LintLocalEntry {
  name: String;
  blockDepth: i32;
  used: bool;
  isMutLet: bool;
  assigned: bool;
  isParam: bool;
  declaredType: i32;
  isFloatInferred: bool;
  isStringInferred: bool;
  fileId: i32;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  declNode: AstNode?;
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
  declNode: AstNode?;
  next: LintImportEntry?;
}

class LintPrivateMemberEntry {
  fileId: i32;
  name: String;
  isMethod: bool;
  line: i32;
  col: i32;
  endLine: i32;
  endCol: i32;
  used: bool;
  next: LintPrivateMemberEntry?;
}

class LintPass {
  private localsHead: LintLocalEntry?;
  private blockDepth: i32;
  private importsHead: LintImportEntry?;
  private importsTail: LintImportEntry?;
  private hasImports: bool;
  private privMembersHead: LintPrivateMemberEntry?;
  private privMembersTail: LintPrivateMemberEntry?;
  private hasPrivateMembers: bool;
  private emitDiags: bool;
  private collectFindings: bool;
  public findingsHead: LintFinding?;
  public findingsTail: LintFinding?;

  constructor(emitDiags: bool, collectFindings: bool) {
    this.localsHead = null;
    this.blockDepth = 0;
    this.importsHead = null;
    this.importsTail = null;
    this.hasImports = false;
    this.privMembersHead = null;
    this.privMembersTail = null;
    this.hasPrivateMembers = false;
    this.emitDiags = emitDiags;
    this.collectFindings = collectFindings;
    this.findingsHead = null;
    this.findingsTail = null;
  }

  private emitRule(
    ruleNum: i32,
    fileId: i32,
    line: i32,
    col: i32,
    endLine: i32,
    endCol: i32,
    msg: String,
    node: AstNode?,
    auxNode: AstNode?,
    fixKind: i32,
    fixNegate: bool
  ): void {
    if (!isLintRuleEnabled(ruleNum)) return;
    let ln = line if line > 0 else 1;
    let cl = col if col > 0 else 1;
    if (this.emitDiags) {
      diagWarnAtFileIdSpan(fileId, ln, cl, endLine, endCol, msg);
    }
    if (this.collectFindings) {
      let f = LintFinding {
        fileId: fileId,
        ruleNum: ruleNum,
        line: ln,
        col: cl,
        endLine: endLine,
        endCol: endCol,
        msg: msg,
        node: node,
        auxNode: auxNode,
        fixKind: fixKind,
        fixNegate: fixNegate,
        next: null,
      };
      let tail = this.findingsTail;
      if (tail == null) {
        this.findingsHead = f;
        this.findingsTail = f;
      } else {
        tail.next = f;
        this.findingsTail = f;
      }
    }
  }

  private emitWarn(fileId: i32, line: i32, col: i32, endLine: i32, endCol: i32, msg: String): void {
    this.emitRule(0, fileId, line, col, endLine, endCol, msg, null, null, LINT_FIX_NONE, false);
  }

  private addImport(fileId: i32, name: String, line: i32, col: i32, endLine: i32, endCol: i32, declNode: AstNode?): void {
    if (fileId <= 0 || !name.isValid() || name.len <= 0) return;
    unsafe { if (name.data[0] == ('_' as u8)) return; }
    let e = LintImportEntry {
      fileId: fileId,
      name: name,
      line: line,
      col: col,
      endLine: endLine,
      endCol: endCol,
      used: false,
      declNode: declNode,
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
            this.addImport(decl.fileId, decl.extView(), decl.line, decl.col, decl.getEndLine(), decl.getEndCol(), decl);
          }
        } else {
          // Named import: `import { a, b as c } from "..."`
          let spec = decl.firstChild;
          while (spec != null) {
            if (spec.kind == NodeKind.Prop) {
              let localName = spec.nameView() if spec.nameLen > 0 else spec.extView();
              let src = spec if spec.fileId > 0 else decl;
              this.addImport(decl.fileId, localName, src.line, src.col, src.getEndLine(), src.getEndCol(), decl);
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

  private isImportDeclAllUnused(declNode: AstNode?): bool {
    if (declNode == null) return false;
    let cur = this.importsHead;
    let total = 0;
    let unused = 0;
    while (cur != null) {
      if (cur.declNode == declNode) {
        total += 1;
        if (!cur.used) unused += 1;
      }
      cur = cur.next;
    }
    return total > 0 && total == unused;
  }

  private reportUnusedImports(): void {
    let cur = this.importsHead;
    while (cur != null) {
      if (!cur.used) {
        let msg = `unused import '${cur.name}' [MSW001]`;
        let canRemoveLine = this.isImportDeclAllUnused(cur.declNode);
        let fk = LINT_FIX_REMOVE_IMPORT if canRemoveLine else LINT_FIX_NONE;
        this.emitRule(1, cur.fileId, cur.line, cur.col, cur.endLine, cur.endCol, msg, cur.declNode, cur.declNode, fk, false);
      }
      cur = cur.next;
    }
  }

  private addPrivateMember(fileId: i32, name: String, isMethod: bool, line: i32, col: i32, endLine: i32, endCol: i32): void {
    if (isIgnoredPrivateMemberName(name)) return;
    let e = LintPrivateMemberEntry {
      fileId: fileId,
      name: name,
      isMethod: isMethod,
      line: line,
      col: col,
      endLine: endLine,
      endCol: endCol,
      used: false,
      next: null,
    };
    let tail = this.privMembersTail;
    if (tail == null) {
      this.privMembersHead = e;
      this.privMembersTail = e;
    } else {
      tail.next = e;
      this.privMembersTail = e;
    }
    this.hasPrivateMembers = true;
  }

  private collectPrivateMembers(prog: AstNode): void {
    let decl = prog.firstChild;
    while (decl != null) {
      if (decl.kind == NodeKind.Class) {
        let mem = decl.firstChild;
        while (mem != null) {
          if ((mem.kind == NodeKind.Field || mem.kind == NodeKind.Fn) && mem.isPrivate() && !mem.isDeclare() && !mem.isOverride() && mem.nameLen > 0) {
            let fid = mem.fileId if mem.fileId > 0 else decl.fileId;
            this.addPrivateMember(fid, mem.nameView(), mem.kind == NodeKind.Fn, mem.line, mem.col, mem.getEndLine(), mem.getEndCol());
          }
          mem = mem.next;
        }
      }
      decl = decl.next;
    }
  }

  private markPrivateMemberUsed(name: String): void {
    if (!this.hasPrivateMembers || !name.isValid() || name.len <= 0) return;
    let cur = this.privMembersHead;
    while (cur != null) {
      if (!cur.used && cur.name.equals(name)) {
        cur.used = true;
      }
      cur = cur.next;
    }
  }

  private scanMemberRefsNode(n: AstNode?, depth: i32): void {
    if (n == null || depth > MAX_LINT_DEPTH) return;
    let k = n.kind;
    if ((k == NodeKind.Member || k == NodeKind.OptMember) && n.nameLen > 0) {
      this.markPrivateMemberUsed(n.nameView());
    }
    if (n.typeNode != null) this.scanMemberRefsNode(n.typeNode, depth + 1);
    if (n.throwsType != null) this.scanMemberRefsNode(n.throwsType, depth + 1);
    if (n.left != null) this.scanMemberRefsNode(n.left, depth + 1);
    if (n.right != null) this.scanMemberRefsNode(n.right, depth + 1);
    if (n.extra != null) this.scanMemberRefsNode(n.extra, depth + 1);
    let ch = n.firstChild;
    while (ch != null) {
      this.scanMemberRefsNode(ch, depth + 1);
      ch = ch.next;
    }
  }

  private scanMemberRefs(prog: AstNode): void {
    if (!this.hasPrivateMembers) return;
    let decl = prog.firstChild;
    while (decl != null) {
      this.scanMemberRefsNode(decl, 0);
      decl = decl.next;
    }
  }

  private reportUnusedPrivateMembers(): void {
    let cur = this.privMembersHead;
    while (cur != null) {
      if (!cur.used) {
        let msg = `unused private method '${cur.name}' [MSW007]` if cur.isMethod else `unused private field '${cur.name}' [MSW007]`;
        this.emitRule(7, cur.fileId, cur.line, cur.col, cur.endLine, cur.endCol, msg, null, null, LINT_FIX_NONE, false);
      }
      cur = cur.next;
    }
  }

  private findLocal(name: String): LintLocalEntry? {
    if (!name.isValid() || name.len <= 0) return null;
    let cur = this.localsHead;
    while (cur != null) {
      if (cur.name.equals(name)) return cur;
      cur = cur.prev;
    }
    return null;
  }

  private markLocalUsed(name: String): void {
    let cur = this.findLocal(name);
    if (cur != null) {
      cur.used = true;
    }
  }

  private markLocalAssigned(name: String): void {
    let cur = this.findLocal(name);
    if (cur != null) {
      cur.assigned = true;
    }
  }

  private markLocalRootAssigned(expr: AstNode?): void {
    let cur = expr;
    let steps = 0;
    while (cur != null && steps < MAX_LINT_DEPTH) {
      let k = cur.kind;
      if (k == NodeKind.Ident) {
        this.markLocalAssigned(cur.nameView());
        return;
      }
      if (k == NodeKind.Member || k == NodeKind.OptMember || k == NodeKind.Index || k == NodeKind.Slice || k == NodeKind.Cast) {
        cur = cur.left;
        steps += 1;
        continue;
      }
      return;
    }
  }

  private certainExprType(expr: AstNode): i32 {
    if (expr.resolvedType > 0) return expr.resolvedType;
    let k = expr.kind;
    if (k == NodeKind.Str || k == NodeKind.Fstr) return TY_STR;
    if (k == NodeKind.Ident) {
      let ent = this.findLocal(expr.nameView());
      if (ent != null) return ent.declaredType;
      return 0;
    }
    if (k == NodeKind.Cast && (expr.op & 1) == 0 && expr.typeNode != null) {
      return exactTypeIdFromTypeNode(expr.typeNode);
    }
    return 0;
  }

  private isStringExpr(expr: AstNode): bool {
    if (expr.resolvedType == TY_STR) return true;
    let k = expr.kind;
    if (k == NodeKind.Str || k == NodeKind.Fstr) return true;
    if (k == NodeKind.Cast && expr.typeNode != null && isStringTypeNode(expr.typeNode)) return true;
    if (k == NodeKind.Ident) {
      let ent = this.findLocal(expr.nameView());
      if (ent != null) return ent.isStringInferred || ent.declaredType == TY_STR;
    }
    return false;
  }

  private isFloatExpr(expr: AstNode): bool {
    if (expr.resolvedType > 0) return isFloatTypeId(expr.resolvedType);
    let k = expr.kind;
    if (k == NodeKind.Float) return true;
    if (k == NodeKind.Cast && (expr.op & 1) == 0 && expr.typeNode != null) {
      return isFloatTypeId(exactTypeIdFromTypeNode(expr.typeNode));
    }
    if (k == NodeKind.Ident) {
      let ent = this.findLocal(expr.nameView());
      if (ent != null) return ent.isFloatInferred;
      return false;
    }
    if (k == NodeKind.Unary && (expr.op == TK_MINUS || expr.op == TK_PLUS)) {
      return expr.left != null && this.isFloatExpr(expr.left);
    }
    if (k == NodeKind.Binary && (expr.op == TK_PLUS || expr.op == TK_MINUS || expr.op == TK_STAR || expr.op == TK_SLASH)) {
      if (expr.left != null && this.isFloatExpr(expr.left)) return true;
      if (expr.right != null && this.isFloatExpr(expr.right)) return true;
    }
    return false;
  }

  private declareParam(name: String, declTy: i32, isStr: bool): void {
    if (!name.isValid() || name.len <= 0) return;
    let entry = LintLocalEntry {
      name: name,
      blockDepth: 0,
      used: true,
      isMutLet: false,
      assigned: true,
      isParam: true,
      declaredType: declTy,
      isFloatInferred: isFloatTypeId(declTy),
      isStringInferred: isStr || declTy == TY_STR,
      fileId: 0,
      line: 0,
      col: 0,
      endLine: 0,
      endCol: 0,
      declNode: null,
      prev: this.localsHead,
    };
    this.localsHead = entry;
  }

  private declareLocal(node: AstNode, fid: i32): void {
    if (node.op != 0 || node.nameLen <= 0) return;
    let name = node.nameView();
    if (isIgnoredLocalName(name)) return;

    // MSW008: Warn if this inner-block local shadows an active outer local in the same function.
    let cur = this.localsHead;
    while (cur != null) {
      if (!cur.isParam && cur.blockDepth < this.blockDepth && cur.name.equals(name)) {
        let msg = `local variable '${name}' shadows an outer binding [MSW008]`;
        this.emitRule(8, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), msg, node, null, LINT_FIX_NONE, false);
        break;
      }
      cur = cur.prev;
    }

    let declTy = node.resolvedType if node.resolvedType > 0 else exactTypeIdFromTypeNode(node.typeNode);
    if (declTy == 0 && node.right != null) {
      let init = node.right;
      let rk = init.kind;
      if (rk == NodeKind.Cast && (init.op & 1) == 0 && init.typeNode != null) {
        declTy = exactTypeIdFromTypeNode(init.typeNode);
      } else if (rk == NodeKind.Int && init.extLen == 0 && init.intVal64 >= (-2147483648 as i64) && init.intVal64 <= (2147483647 as i64)) {
        declTy = TY_I32;
      } else if (rk == NodeKind.Bool) {
        declTy = TY_BOOL;
      }
    }
    let floatInf = isFloatTypeId(declTy);
    if (!floatInf && declTy == 0 && node.right != null) {
      floatInf = this.isFloatExpr(node.right);
    }
    let strInf = declTy == TY_STR || isStringTypeNode(node.typeNode);
    if (!strInf && declTy == 0 && node.right != null) {
      strInf = this.isStringExpr(node.right);
    }
    let isMutLet = node.intVal == 0 && node.right != null;

    let entry = LintLocalEntry {
      name: name,
      blockDepth: this.blockDepth,
      used: false,
      isMutLet: isMutLet,
      assigned: false,
      isParam: false,
      declaredType: declTy,
      isFloatInferred: floatInf,
      isStringInferred: strInf,
      fileId: fid,
      line: node.line,
      col: node.col,
      endLine: node.getEndLine(),
      endCol: node.getEndCol(),
      declNode: node,
      prev: this.localsHead,
    };
    this.localsHead = entry;
  }

  private popLocalsTo(savedTop: LintLocalEntry?): void {
    let cur = this.localsHead;
    while (cur != null && cur != savedTop) {
      if (!cur.isParam) {
        if (!cur.used) {
          let msg = `unused local variable '${cur.name}'`;
          this.emitWarn(cur.fileId, cur.line, cur.col, cur.endLine, cur.endCol, msg);
        } else if (cur.isMutLet && !cur.assigned) {
          let msg = `local variable '${cur.name}' is never reassigned; consider using 'const' [MSW005]`;
          this.emitRule(5, cur.fileId, cur.line, cur.col, cur.endLine, cur.endCol, msg, cur.declNode, null, LINT_FIX_LET_TO_CONST, false);
        }
      }
      cur = cur.prev;
    }
    this.localsHead = savedTop;
  }

  private checkIgnoredCallResult(stmt: AstNode, fid: i32): void {
    let expr = stmt.left;
    if (expr == null || expr.kind != NodeKind.Call || expr.left == null) return;
    let callee = expr.left;
    if (callee.kind == NodeKind.Ident && callee.nameLen > 0) {
      let fnName = callee.nameView();
      if (isPureCallName(fnName)) {
        let msg = `ignoring return value of '${fnName}' [MSW017]`;
        this.emitRule(17, fid, expr.line, expr.col, expr.getEndLine(), expr.getEndCol(), msg, stmt, expr, LINT_FIX_NONE, false);
      }
    } else if (callee.kind == NodeKind.Member && callee.nameLen > 0) {
      let mName = callee.nameView();
      if (isPureMethodName(mName)) {
        let msg = `ignoring return value of '${mName}' [MSW017]`;
        this.emitRule(17, fid, expr.line, expr.col, expr.getEndLine(), expr.getEndCol(), msg, stmt, expr, LINT_FIX_NONE, false);
      }
    }
  }

  private checkNeedlessCloneOrToString(call: AstNode, fid: i32): void {
    if (call.firstChild != null) return;
    let callee = call.left;
    if (callee == null || callee.kind != NodeKind.Member || callee.left == null || callee.nameLen <= 0) return;
    let mName = callee.nameView();
    let recv = callee.left;
    if (recv == null) return;
    if (mName.equals(String.fromCString("toString" as usize)) && this.isStringExpr(recv)) {
      this.emitRule(18, fid, call.line, call.col, call.getEndLine(), call.getEndCol(), "needless '.toString()' on a value that is already 'String' [MSW018]", call, recv, LINT_FIX_NONE, false);
    } else if (mName.equals(String.fromCString("clone" as usize)) && isTemporaryExpr(recv)) {
      this.emitRule(18, fid, call.line, call.col, call.getEndLine(), call.getEndCol(), "needless '.clone()' on a temporary value [MSW018]", call, recv, LINT_FIX_NONE, false);
    }
  }

  private checkBinaryRules(node: AstNode, fid: i32): void {
    let l = node.left;
    let r = node.right;
    if (l == null || r == null) return;
    let op = node.op;

    // MSW004: suspicious floating-point `==`/`!=` comparison (skip `x == x` and `0.0`).
    if (op == TK_EQEQ || op == TK_NEQ) {
      if (!isSameIdent(l, r) && !isZeroFloatLit(l) && !isZeroFloatLit(r)) {
        let lIsFloat = false;
        let rIsFloat = false;
        if (l.resolvedType > 0 || r.resolvedType > 0) {
          lIsFloat = isFloatTypeId(l.resolvedType);
          rIsFloat = isFloatTypeId(r.resolvedType);
        } else {
          lIsFloat = this.isFloatExpr(l);
          rIsFloat = this.isFloatExpr(r);
        }
        if (lIsFloat || rIsFloat) {
          let msg = "floating-point equality comparison with '=='; consider comparing with an epsilon [MSW004]";
          if (op == TK_NEQ) {
            msg = "floating-point inequality comparison with '!='; consider comparing with an epsilon [MSW004]";
          }
          this.emitRule(4, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), msg, node, null, LINT_FIX_NONE, false);
        }
      }

      // MSW012: redundant boolean comparison (`x == true`, `x == false`, `x != true`, `x != false`).
      if (r.kind == NodeKind.Bool) {
        let bVal = r.intVal;
        let neg = (op == TK_EQEQ && bVal == 0) || (op == TK_NEQ && bVal == 1);
        this.emitRule(12, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "redundant comparison with boolean literal [MSW012]", node, l, LINT_FIX_SIMPLIFY_BOOL_CMP_RHS, neg);
      } else if (l.kind == NodeKind.Bool) {
        let bVal = l.intVal;
        let neg = (op == TK_EQEQ && bVal == 0) || (op == TK_NEQ && bVal == 1);
        this.emitRule(12, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "redundant comparison with boolean literal [MSW012]", node, r, LINT_FIX_SIMPLIFY_BOOL_CMP_LHS, neg);
      }
    }

    // MSW013: unsigned comparison tautology/impossibility (`u >= 0`, `u < 0`, `0 <= u`, `0 > u`).
    if (op == TK_GTE && isZeroIntLit(r) && isUnsignedTypeId(this.certainExprType(l))) {
      this.emitRule(13, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "unsigned comparison '>= 0' is always true [MSW013]", node, null, LINT_FIX_NONE, false);
    } else if (op == TK_LT && isZeroIntLit(r) && isUnsignedTypeId(this.certainExprType(l))) {
      this.emitRule(13, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "unsigned comparison '< 0' is always false [MSW013]", node, null, LINT_FIX_NONE, false);
    } else if (op == TK_LTE && isZeroIntLit(l) && isUnsignedTypeId(this.certainExprType(r))) {
      this.emitRule(13, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "unsigned comparison '0 <= u' is always true [MSW013]", node, null, LINT_FIX_NONE, false);
    } else if (op == TK_GT && isZeroIntLit(l) && isUnsignedTypeId(this.certainExprType(r))) {
      this.emitRule(13, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "unsigned comparison '0 > u' is always false [MSW013]", node, null, LINT_FIX_NONE, false);
    }

    // MSW014: suspicious bitwise/comparison precedence (e.g. `a & b == 0` parses as `a & (b == 0)`).
    if (isBitwiseOp(op)) {
      let lCmp = l.kind == NodeKind.Binary && isComparisonOp(l.op);
      let rCmp = r.kind == NodeKind.Binary && isComparisonOp(r.op);
      if (lCmp || rCmp) {
        this.emitRule(14, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "suspicious bitwise and comparison precedence; add parentheses to clarify intent [MSW014]", node, null, LINT_FIX_NONE, false);
      }
    }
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
        let terminated = false;
        let warnedDead = false;
        let ch = node.firstChild;
        while (ch != null) {
          let chFid = ch.fileId if ch.fileId > 0 else fid;
          if (terminated) {
            if (!warnedDead && ch.kind != NodeKind.Label && ch.kind != NodeKind.Fn) {
              this.emitRule(2, chFid, ch.line, ch.col, ch.getEndLine(), ch.getEndCol(), "unreachable statement [MSW002]", ch, null, LINT_FIX_NONE, false);
              warnedDead = true;
            }
          }
          this.lintStmtOrExpr(ch, fid, depth + 1);
          if (!terminated && isTerminatingStmt(ch)) {
            terminated = true;
          }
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
      case NodeKind.ExprStmt: {
        if (node.left != null) {
          if (node.left.kind == NodeKind.Assign) {
            let asg = node.left;
            if (asg.op == TK_EQ && asg.left != null && asg.right != null && isPureMemberOrIdent(asg.left, 0) && astNodesEqual(asg.left, asg.right, 0)) {
              let aFid = asg.fileId if asg.fileId > 0 else fid;
              this.emitRule(9, aFid, asg.line, asg.col, asg.getEndLine(), asg.getEndCol(), "self-assignment has no effect [MSW009]", asg, node, LINT_FIX_REMOVE_SELF_ASSIGN, false);
              // Still walk rhs so locals are marked used/assigned and no cascading MSW005 fires.
              this.markLocalRootAssigned(asg.left);
              this.lintStmtOrExpr(asg.right, fid, depth + 1);
              return;
            }
          } else if (node.left.kind == NodeKind.Call) {
            this.checkIgnoredCallResult(node, fid);
          }
          this.lintStmtOrExpr(node.left, fid, depth + 1);
        }
        return;
      }
      case NodeKind.Assign: {
        // MSW009 for non-ExprStmt assignments (e.g. inside expression position).
        if (node.op == TK_EQ && node.left != null && node.right != null && isPureMemberOrIdent(node.left, 0) && astNodesEqual(node.left, node.right, 0)) {
          this.emitRule(9, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "self-assignment has no effect [MSW009]", node, null, LINT_FIX_NONE, false);
        }
        this.markLocalRootAssigned(node.left);
        // Plain `x = expr` writes `x` without reading it; compound assigns and member/index targets still read `x`.
        if (node.op == TK_EQ && node.left != null && node.left.kind == NodeKind.Ident) {
          if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
          return;
        }
        if (node.left != null) this.lintStmtOrExpr(node.left, fid, depth + 1);
        if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
        return;
      }
      case NodeKind.Unary: {
        if (node.op == TK_AMP || node.op == TK_PLUSPLUS || node.op == TK_MINUSMINUS) {
          this.markLocalRootAssigned(node.left);
        }
        // MSW012: double boolean negation `!!x`.
        let uLeft = node.left;
        if (node.op == TK_BANG && uLeft != null && uLeft.kind == NodeKind.Unary && uLeft.op == TK_BANG) {
          this.emitRule(12, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "redundant double negation '!!' [MSW012]", node, uLeft.left, LINT_FIX_REMOVE_DOUBLE_BANG, false);
        }
        if (node.left != null) this.lintStmtOrExpr(node.left, fid, depth + 1);
        return;
      }
      case NodeKind.Call: {
        this.checkNeedlessCloneOrToString(node, fid);
        if (node.left != null) {
          let lk = node.left.kind;
          if (lk == NodeKind.Member || lk == NodeKind.OptMember) {
            this.markLocalRootAssigned(node.left.left);
          }
          this.lintStmtOrExpr(node.left, fid, depth + 1);
        }
        if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
        if (node.extra != null) this.lintStmtOrExpr(node.extra, fid, depth + 1);
        let ch = node.firstChild;
        while (ch != null) {
          this.lintStmtOrExpr(ch, fid, depth + 1);
          ch = ch.next;
        }
        return;
      }
      case NodeKind.Binary: {
        this.checkBinaryRules(node, fid);
        if (node.left != null) this.lintStmtOrExpr(node.left, fid, depth + 1);
        if (node.right != null) this.lintStmtOrExpr(node.right, fid, depth + 1);
        return;
      }
      case NodeKind.Cast: {
        let src = node.left;
        if (src != null) {
          let targetTy = node.resolvedType if node.resolvedType > 0 else exactTypeIdFromTypeNode(node.typeNode);
          let srcTy = src.resolvedType if src.resolvedType > 0 else this.certainExprType(src);
          let redundant = false;
          if (node.resolvedType > 0 && src.resolvedType == node.resolvedType) {
            redundant = true;
          } else if (node.resolvedType == 0 && (node.op & 1) == 0 && node.typeNode != null) {
            if (targetTy > 0 && srcTy == targetTy) {
              redundant = true;
            }
          }
          if (redundant) {
            let canFix = node.typeNode != null && isSimpleTypeNode(node.typeNode) && (node.op & 1) == 0;
            let fk = LINT_FIX_UNWRAP_CAST if canFix else LINT_FIX_NONE;
            this.emitRule(6, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "redundant cast to the same type [MSW006]", node, src, fk, false);
          } else if (gLintStrict && srcTy > 0 && targetTy > 0) {
            // MSW016: lossy integer narrowing cast (under `--warn-strict`).
            let srcBits = intTypeBitWidth(srcTy);
            let dstBits = intTypeBitWidth(targetTy);
            if (srcBits > 0 && dstBits > 0 && dstBits < srcBits) {
              let masked = src.kind == NodeKind.Binary && src.op == TK_AMP;
              let fitsLit = intLitFitsInType(src, targetTy);
              if (!masked && !fitsLit) {
                let sName = typeIdName(srcTy);
                let dName = typeIdName(targetTy);
                let msg = `lossy narrowing cast from '${sName}' to '${dName}' without bitmask [MSW016]`;
                this.emitRule(16, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), msg, node, src, LINT_FIX_NONE, false);
              }
            }
          }
          this.lintStmtOrExpr(src, fid, depth + 1);
        }
        return;
      }
      case NodeKind.If: {
        let cond = node.left;
        let thenB = node.right;
        let elseB = node.extra;
        // MSW011: constant boolean condition (`if (true)`, `if (false)`).
        if (node.op == 0 && cond != null && cond.kind == NodeKind.Bool) {
          let cMsg: String = "condition is always 'false' [MSW011]";
          if (cond.intVal != 0) cMsg = "condition is always 'true' [MSW011]";
          this.emitRule(11, fid, cond.line, cond.col, cond.getEndLine(), cond.getEndCol(), cMsg, node, cond, LINT_FIX_NONE, false);
        }
        // MSW015: empty `if` or `else` body.
        if (node.op == 0) {
          if (isEmptyBlock(thenB)) {
            this.emitRule(15, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "empty 'if' body [MSW015]", node, thenB, LINT_FIX_NONE, false);
          }
          if (elseB != null && isEmptyBlock(elseB)) {
            let eLine = elseB.line if elseB.line > 0 else node.line;
            let eCol = elseB.col if elseB.col > 0 else node.col;
            this.emitRule(15, fid, eLine, eCol, elseB.getEndLine(), elseB.getEndCol(), "empty 'else' body [MSW015]", node, elseB, LINT_FIX_NONE, false);
          }
        }
        // MSW010: identical `if` and `else` branches.
        if (thenB != null && elseB != null && !(isEmptyBlock(thenB) && isEmptyBlock(elseB)) && astNodesEqual(thenB, elseB, 0)) {
          this.emitRule(10, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "identical 'if' and 'else' branches [MSW010]", node, null, LINT_FIX_NONE, false);
        }
        // MSW012: `if (c) return true; else return false;` (or inverted).
        if (thenB != null && elseB != null) {
          let tv = boolReturnValueOfStmt(thenB);
          let ev = boolReturnValueOfStmt(elseB);
          if ((tv == 1 && ev == 0) || (tv == 0 && ev == 1)) {
            this.emitRule(12, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "redundant 'if' returning boolean literal; return the condition directly [MSW012]", node, cond, LINT_FIX_NONE, tv == 0);
          }
        }
        if (cond != null) this.lintStmtOrExpr(cond, fid, depth + 1);
        if (thenB != null) this.lintStmtOrExpr(thenB, fid, depth + 1);
        if (elseB != null) this.lintStmtOrExpr(elseB, fid, depth + 1);
        return;
      }
      case NodeKind.While: {
        let cond = node.left;
        let body = node.right;
        // MSW011: `while (false)` (note: `while (true)` is idiomatic loop form).
        if (cond != null && cond.kind == NodeKind.Bool && cond.intVal == 0) {
          this.emitRule(11, fid, cond.line, cond.col, cond.getEndLine(), cond.getEndCol(), "condition is always 'false' [MSW011]", node, cond, LINT_FIX_NONE, false);
        }
        // MSW015: empty `while` body.
        if (isEmptyBlock(body)) {
          this.emitRule(15, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "empty 'while' body [MSW015]", node, body, LINT_FIX_NONE, false);
        }
        if (cond != null) this.lintStmtOrExpr(cond, fid, depth + 1);
        if (body != null) this.lintStmtOrExpr(body, fid, depth + 1);
        return;
      }
      case NodeKind.Try: {
        if (node.left != null) this.lintStmtOrExpr(node.left, fid, depth + 1);
        let catchBody = node.right;
        if ((node.op == 1 || node.op == 3) && catchBody != null && catchBody.kind == NodeKind.Block && catchBody.firstChild == null) {
          let hasName = node.nameLen > 0;
          let ignored = false;
          if (hasName) {
            let bName = node.nameView();
            unsafe { if (bName.isValid() && bName.len > 0 && bName.data[0] == ('_' as u8)) {
              ignored = true;
            } }
          }
          if (!ignored) {
            let cFid = catchBody.fileId if catchBody.fileId > 0 else fid;
            let cLine = catchBody.line if catchBody.line > 0 else node.line;
            let cCol = catchBody.col if catchBody.col > 0 else node.col;
            let cEndLine = catchBody.getEndLine() if catchBody.line > 0 else node.getEndLine();
            let cEndCol = catchBody.getEndCol() if catchBody.col > 0 else node.getEndCol();
            if (hasName) {
              let bName = node.nameView();
              let msg = `empty catch block; handle error or rename '${bName}' to '_${bName}' [MSW003]`;
              this.emitRule(3, cFid, cLine, cCol, cEndLine, cEndCol, msg, catchBody, null, LINT_FIX_NONE, false);
            } else {
              this.emitRule(3, cFid, cLine, cCol, cEndLine, cEndCol, "empty catch block; handle error or rename binding to '_e' [MSW003]", catchBody, null, LINT_FIX_NONE, false);
            }
          }
        }
        if (catchBody != null) this.lintStmtOrExpr(catchBody, fid, depth + 1);
        return;
      }
      case NodeKind.For: {
        // MSW015: empty `for` body.
        if (isEmptyBlock(node.firstChild)) {
          this.emitRule(15, fid, node.line, node.col, node.getEndLine(), node.getEndCol(), "empty 'for' body [MSW015]", node, node.firstChild, LINT_FIX_NONE, false);
        }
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
            this.emitRule(2, armFid, arm.line, arm.col, arm.getEndLine(), arm.getEndCol(), "unreachable switch arm [MSW002]", arm, null, LINT_FIX_NONE, false);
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

    let ch = fn.firstChild;
    while (ch != null) {
      if (ch.kind == NodeKind.Param && ch.nameLen > 0) {
        let pTy = ch.resolvedType if ch.resolvedType > 0 else exactTypeIdFromTypeNode(ch.typeNode);
        let pIsStr = pTy == TY_STR || isStringTypeNode(ch.typeNode);
        if (pTy > 0 || pIsStr) {
          this.declareParam(ch.nameView(), pTy, pIsStr);
        }
      }
      ch = ch.next;
    }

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

    this.collectPrivateMembers(prog);
    this.scanMemberRefs(prog);
    this.reportUnusedPrivateMembers();

    let decl = prog.firstChild;
    while (decl != null) {
      this.lintDecl(decl);
      decl = decl.next;
    }
  }
}

export function runLintWarnings(prog: AstNode): void {
  let pass = new LintPass(true, false);
  pass.run(prog);
}

export function collectLintFindings(prog: AstNode, emitDiags: bool): LintFinding? {
  let pass = new LintPass(emitDiags, true);
  pass.run(prog);
  return pass.findingsHead;
}
