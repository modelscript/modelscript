// SPDX-License-Identifier: AGPL-3.0-or-later
// Contract collection, interface contract & invariant inheritance, Liskov subtyping checks,
// static inference (`inferredRequires` / `inferredEnsures` / `modifies`), call-site discharge,
// realtime `decreases` termination checks, and JSON export (`--emit-contracts-json`).
//
// Runs in `Elaborator.run()` after `synthesizeDefaultInterfaceMethods(prog)` and before
// `lowerFnContracts(fn)` / `lowerAsyncFunctions(prog)`.
import { alloc } from "@modelscript/std/mem/arena";
import { print } from "@modelscript/std/sys/bootstrap/io";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import { diagErrorAtFileId, diagErrorCount, diagFilePathForId } from "../diag";
import { getPkgTarget } from "../module/package";
import { cloneAstTree } from "../ir/clone";
import {
  AstNode,
  CONTRACT_DECREASES,
  CONTRACT_ENSURE,
  CONTRACT_IMPLEMENTS,
  CONTRACT_INVARIANT,
  CONTRACT_REQUIRE,
  DECL_FLAG_CALLABLE,
  DECL_FLAG_DECLARE,
  DECL_FLAG_PRIVATE,
  DECL_FLAG_RETHROWS,
  DECL_FLAG_STATIC,
  NodeKind,
  makeBool,
  makeIdent,
  newNode,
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
  TK_MINUSMINUS,
  TK_NEQ,
  TK_OROR,
  TK_PERCENT,
  TK_PLUS,
  TK_PLUSEQ,
  TK_PLUSPLUS,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import { findDeclByKindAndNamePtr, findFnByName, findTypeDeclByName, joinMethodName } from "../elaborate/decls";
import { cloneAstSubstIdent } from "../elaborate/util";
import { getOverloadRegistry } from "./overloads";
import { MAX_OCT_VARS, OCT_INF, Octagon } from "../verify/octagon";
import {
  Interval,
  IntervalEnv,
  f64PosInf,
  ivAdd,
  ivConst,
  ivContainsZero,
  ivDiv,
  ivEnvBind,
  ivEnvForget,
  ivEnvJoin,
  ivEnvLookup,
  ivHasNaN,
  ivIntersect,
  ivIsEmpty,
  ivIsFinite,
  ivIsZero,
  ivJoin,
  ivMul,
  ivNeg,
  ivRange,
  ivSub,
  ivTop,
  nextDown,
  nextUp,
} from "../verify/interval";
import { parseUnitDim, parseUnitOffset, parseUnitScale } from "../ir/units";
import {
  LRA_MAX_USER_VARS,
  LRA_OP_EQ,
  LRA_MAX_USER_VARS,
  LRA_OP_EQ,
  LRA_OP_GE,
  LRA_OP_GT,
  LRA_OP_LE,
  LRA_OP_LT,
  LRA_SAT,
  LRA_UNSAT,
  LraTableau,
} from "../verify/lra";
import {
  CERT_DIRECT,
  CERT_EUF,
  CERT_FARKAS,
  CERT_HORN,
  CERT_INTERVAL,
  CERT_LRA,
  EUF_STEP_CONG,
  EUF_STEP_HYP,
  EUF_STEP_REFL,
  EUF_STEP_SYMM,
  EUF_STEP_TRANS,
  EUF_TERM_APP,
  EUF_TERM_VAR,
  EufCertData,
  FarkasTerm,
  HornCertData,
  LraCertData,
  ProofCert,
  getEmitCertsJson,
  recordProofCert,
  resetProofCerts,
  verifyEufCert,
  verifyHornFarkasCert,
  verifyIntervalCmpCert,
} from "../verify/cert";
import { getEmitProofLock } from "../verify/proof-lock";
import {
  CACHE_DISPROVED,
  CACHE_PROVED,
  proofCacheLookupFn,
  proofCacheStoreFn,
} from "../verify/proof-cache";
import {
  EUF_PROOF_CONG,
  EUF_PROOF_HYP,
  EUF_PROOF_REFL,
  EUF_PROOF_SYMM,
  EUF_PROOF_TRANS,
  EufContext,
  EufProofStep,
} from "../verify/euf";
import { EXACT_LRA_UNSAT, ExactLraSimplex } from "../verify/exact-lra";
import { synthesizeChcLoopInvariants } from "../verify/chc";
import {
  MAX_ZONO_GENS,
  Zonotope,
  zonoAdd,
  zonoConst,
  zonoFromInterval,
  zonoMul,
  zonoSub,
} from "../verify/zonotope";
import {
  CounterexampleModel,
  attachCounterexampleHelp,
  extractCounterexampleFromLra,
  synthesizeCounterexampleForExpr,
  synthesizeIntervalViolation,
} from "../verify/counterexample";

export const VERIFY_MODE_INFER: i32 = 0;
export const VERIFY_MODE_STRICT: i32 = 1;
export const VERIFY_MODE_OFF: i32 = 2;
export const VERIFY_MODE_RUNTIME: i32 = 3;

const PRED_UNKNOWN: i32 = 0;
const PRED_TRUE: i32 = 1;
const PRED_FALSE: i32 = -1;

let gVerifyMode: i32 = VERIFY_MODE_INFER;
let gEmitContractsJson: bool = false;
let gSummariesHead: FnContractSummary? = null;
let gSummariesTail: FnContractSummary? = null;
let gLastFarkasTerms: FarkasTerm? = null;
let gLastFarkasRhs: i32 = 0;
let gLastOctHypI: i32* = 0 as i32*;
let gLastOctHypJ: i32* = 0 as i32*;
let gLastOctHypC: i32* = 0 as i32*;
let gLastOctHypCount: i32 = 0;
let gLastOctNumVars: i32 = 0;
let gLastOctSlack: i32 = 0;
let gLastIvLo: f64 = 0.0;
let gLastIvHi: f64 = 0.0;
let gLastIvOp: i32 = 0;
let gLastIvLLo: f64 = 0.0;
let gLastIvLHi: f64 = 0.0;
let gLastIvRLo: f64 = 0.0;
let gLastIvRHi: f64 = 0.0;
let gLastLraCert: LraCertData? = null;
let gLastEufCert: EufCertData? = null;
let gCurrentCheckFnNamePtr: usize = 0;
let gCurrentCheckFnNameLen: isize = 0;
let gLastCounterexamplePtr: usize = 0;
let gLastCounterexampleLen: isize = 0;
let gLastCounterexampleModel: CounterexampleModel? = null;
let gCurrentCheckSummary: FnContractSummary? = null;
let gOctPool: usize* = 0 as usize*;
let gOctPoolLen: i32 = 0;
let gEufPool: usize* = 0 as usize*;
let gEufPoolLen: i32 = 0;
let gSharedLra: LraTableau? = null;
let gSharedExactLra: ExactLraSimplex? = null;

function acquireOctagon(): Octagon {
  if (gOctPoolLen > 0) {
    gOctPoolLen -= 1;
    unsafe { let o = (gOctPool[gOctPoolLen]) as Octagon;
    o.reset();
    return o; }
  }
  return new Octagon(MAX_OCT_VARS);
}

function acquireOctagonCopy(src: Octagon): Octagon {
  let o = acquireOctagon();
  o.copyFrom(src);
  return o;
}

function releaseOctagon(o: Octagon): void {
  if ((gOctPool as usize) == 0) {
    unsafe { gOctPool = alloc((64 as usize) * (sizeof(usize) as usize)) as usize*; }
  }
  if (gOctPoolLen < 64) {
    unsafe { gOctPool[gOctPoolLen] = o as usize; }
    gOctPoolLen += 1;
  }
}

function acquireEuf(): EufContext {
  if (gEufPoolLen > 0) {
    gEufPoolLen -= 1;
    unsafe { let e = (gEufPool[gEufPoolLen]) as EufContext;
    e.reset();
    return e; }
  }
  return new EufContext();
}

function acquireEufCopy(src: EufContext): EufContext {
  let e = acquireEuf();
  e.copyFrom(src);
  return e;
}

function releaseEuf(e: EufContext): void {
  if ((gEufPool as usize) == 0) {
    unsafe { gEufPool = alloc((64 as usize) * (sizeof(usize) as usize)) as usize*; }
  }
  if (gEufPoolLen < 64) {
    unsafe { gEufPool[gEufPoolLen] = e as usize; }
    gEufPoolLen += 1;
  }
}

function acquireSharedLra(): LraTableau {
  let cur = gSharedLra;
  if (cur != null) {
    cur.reset();
    return cur;
  }
  let created = new LraTableau();
  gSharedLra = created;
  return created;
}

function acquireSharedExactLra(): ExactLraSimplex {
  let cur = gSharedExactLra;
  if (cur != null) {
    cur.reset();
    return cur;
  }
  let created = new ExactLraSimplex();
  gSharedExactLra = created;
  return created;
}

export function setVerifyMode(mode: i32): void {
  gVerifyMode = mode;
}

export function getVerifyMode(): i32 {
  return gVerifyMode;
}

export function setEmitContractsJson(on: bool): void {
  gEmitContractsJson = on;
}

export function getEmitContractsJson(): bool {
  return gEmitContractsJson;
}

class StrListNode {
  text: String;
  next: StrListNode?;

  constructor(text: String, next: StrListNode?) {
    this.text = text;
    this.next = next;
  }
}

class StrList {
  head: StrListNode?;
  tail: StrListNode?;

  constructor() {
    this.head = null;
    this.tail = null;
  }

  contains(sv: String): bool {
    let cur = this.head;
    while (cur != null) {
      if (cur.text.equals(sv)) return true;
      cur = cur.next;
    }
    return false;
  }

  addUnique(sv: String): void {
    if (sv.len <= 0 || this.contains(sv)) return;
    let node = new StrListNode(sv, null);
    let t = this.tail;
    if (t == null) this.head = node;
    else t.next = node;
    this.tail = node;
  }
}

export class FnContractSummary {
  name: String;
  fileId: i32;
  line: i32;
  col: i32;
  isEntity: bool;
  pureFrame: bool;
  requires: StrList;
  ensures: StrList;
  modifies: StrList;
  inferredRequires: StrList;
  inferredEnsures: StrList;
  counterexamples: StrList;
  next: FnContractSummary?;

  constructor(name: String, fileId: i32, line: i32, col: i32, isEntity: bool) {
    this.name = name;
    this.fileId = fileId;
    this.line = line;
    this.col = col;
    this.isEntity = isEntity;
    this.pureFrame = true;
    this.requires = new StrList();
    this.ensures = new StrList();
    this.modifies = new StrList();
    this.inferredRequires = new StrList();
    this.inferredEnsures = new StrList();
    this.counterexamples = new StrList();
    this.next = null;
  }
}

function recordSummary(s: FnContractSummary): void {
  s.next = null;
  let t = gSummariesTail;
  if (t == null) gSummariesHead = s;
  else t.next = s;
  gSummariesTail = s;
}

export class PathRequireEntry {
  pathCond: AstNode?;
  reqNode: AstNode;
  next: PathRequireEntry?;

  constructor(pathCond: AstNode?, reqNode: AstNode) {
    this.pathCond = pathCond;
    this.reqNode = reqNode;
    this.next = null;
  }
}

class ContractList {
  head: AstNode?;
  tail: AstNode?;

  constructor() {
    this.head = null;
    this.tail = null;
  }

  push(n: AstNode): void {
    n.next = null;
    let t = this.tail;
    if (t == null) this.head = n;
    else t.next = n;
    this.tail = n;
  }
}

class PathRequireList {
  head: PathRequireEntry?;
  constructor() {
    this.head = null;
  }
}

class FactEntry {
  expr: AstNode;
  negated: bool;
  next: FactEntry?;

  constructor(expr: AstNode, negated: bool, next: FactEntry?) {
    this.expr = expr;
    this.negated = negated;
    this.next = next;
  }
}

class ConstIntEntry {
  name: String;
  val: i64;
  valid: bool;
  next: ConstIntEntry?;

  constructor(name: String, val: i64, valid: bool, next: ConstIntEntry?) {
    this.name = name;
    this.val = val;
    this.valid = valid;
    this.next = next;
  }
}

class IntEvalBox {
  ok: bool;
  val: i64;
  constructor() {
    this.ok = false;
    this.val = 0;
  }
}

function findTraitByName(prog: AstNode, name: String): AstNode? {
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Trait && cur.hasName(name)) {
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function isReceiverParam(p: AstNode?): bool {
  if (p == null) return false;
  let nv = p.nameView();
  return nv.equals(String.fromCString("this" as usize)) || nv.equals(String.fromCString("self" as usize));
}

function skipReceiverParam(p: AstNode?): AstNode? {
  if (isReceiverParam(p) && p != null) return p.next;
  return p;
}

function countParams(p: AstNode?): i32 {
  let n = 0;
  let cur = p;
  while (cur != null) {
    n += 1;
    cur = cur.next;
  }
  return n;
}

function listHasContractKind(head: AstNode?, kindOp: i32): bool {
  let cur = head;
  while (cur != null) {
    if (cur.kind == NodeKind.Contract && cur.op == kindOp) return true;
    cur = cur.next;
  }
  return false;
}

function hasAnnotationNamed(fn: AstNode, target: String): bool {
  let cur = fn.typeNode;
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation && cur.hasName(target)) return true;
    cur = cur.next;
  }
  return false;
}

function hasProfileRealtime(fn: AstNode): bool {
  if (getPkgTarget().equals(String.fromCString("realtime" as usize))) return true;
  let cur = fn.typeNode;
  let intName = String.fromCString("interrupt" as usize);
  let profName = String.fromCString("profile" as usize);
  let rtName = String.fromCString("realtime" as usize);
  while (cur != null) {
    if (cur.kind == NodeKind.Annotation) {
      if (cur.hasName(intName)) return true;
      if (cur.hasName(profName)) {
        let arg = cur.firstChild;
        if (arg != null && arg.kind == NodeKind.Ident && arg.hasName(rtName)) return true;
        if (cur.extLen > 0 && cur.extView().equals(rtName)) return true;
      }
    }
    cur = cur.next;
  }
  return false;
}

function isVerifiedFn(fn: AstNode): bool {
  return hasAnnotationNamed(fn, String.fromCString("verified" as usize));
}

function fnHasTopLevelRequire(fn: AstNode): bool {
  if (listHasContractKind(fn.typeNode, CONTRACT_REQUIRE)) return true;
  let body = fn.right;
  if (body == null || body.kind != NodeKind.Block) return false;
  let st = body.firstChild;
  while (st != null) {
    if (st.kind == NodeKind.Contract && st.op == CONTRACT_REQUIRE) return true;
    st = st.next;
  }
  return false;
}

function appendContractToFn(fn: AstNode, cn: AstNode): void {
  cn.next = null;
  let head = fn.typeNode;
  if (head == null) {
    fn.typeNode = cn;
    return;
  }
  let cur: AstNode = head;
  while (true) {
    let nxt = cur.next;
    if (nxt == null) {
      cur.next = cn;
      return;
    }
    cur = nxt;
  }
}

function cloneContractWithParamSubst(c: AstNode, srcParams: AstNode?, dstParams: AstNode?): AstNode? {
  let cloned = cloneAstTree(c.left, 0);
  if (cloned == null) return null;
  let sp: AstNode? = srcParams;
  let dp: AstNode? = dstParams;
  while (sp != null && dp != null) {
    let sName = sp.nameView();
    let dName = dp.nameView();
    if (!sName.equals(dName)) {
      let sub = cloneAstSubstIdent(
        cloned,
        sName.data as usize,
        sName.len as i32,
        dName.data as usize,
        dName.len as i32
      );
      if (sub != null) cloned = sub;
    }
    sp = sp.next;
    dp = dp.next;
  }
  let res = newNode(NodeKind.Contract, c.line, c.col);
  res.op = c.op;
  res.intVal = c.intVal;
  res.left = cloned;
  return res;
}

function isFieldOfType(typeDecl: AstNode, name: String): bool {
  let ch = typeDecl.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Field && ch.hasName(name)) return true;
    ch = ch.next;
  }
  return false;
}

function rewriteInvariantFieldsToThis(node: AstNode?, typeDecl: AstNode, depth: i32): void {
  if (node == null || depth > 128) return;
  let k = node.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Ident) {
    if (isFieldOfType(typeDecl, node.nameView())) {
      node.kind = NodeKind.Member;
      node.left = makeIdent("this" as usize, 4, node.line, node.col);
      node.right = null;
      node.op = 0;
    }
    return;
  }
  if (k == NodeKind.Member) {
    rewriteInvariantFieldsToThis(node.left, typeDecl, depth + 1);
    return;
  }
  if (k == NodeKind.Call) {
    rewriteInvariantFieldsToThis(node.left, typeDecl, depth + 1);
    let arg = node.firstChild;
    while (arg != null) {
      rewriteInvariantFieldsToThis(arg, typeDecl, depth + 1);
      arg = arg.next;
    }
    return;
  }
  rewriteInvariantFieldsToThis(node.left, typeDecl, depth + 1);
  rewriteInvariantFieldsToThis(node.right, typeDecl, depth + 1);
  rewriteInvariantFieldsToThis(node.extra, typeDecl, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    rewriteInvariantFieldsToThis(ch, typeDecl, depth + 1);
    ch = ch.next;
  }
}

function checkThrowsLiskov(implFn: AstNode, baseFn: AstNode, isMethod: bool): void {
  if (implFn.throwsType != null && baseFn.throwsType == null && (baseFn.op & DECL_FLAG_RETHROWS) == 0) {
    if (isMethod) {
      diagErrorAtFileId(
        implFn.fileId,
        implFn.line,
        implFn.col,
        "method cannot declare 'throws' when implemented interface method does not"
      );
    } else {
      diagErrorAtFileId(
        implFn.fileId,
        implFn.line,
        implFn.col,
        "function cannot declare 'throws' when implemented callable interface does not"
      );
    }
  }
}

function inheritMethodContracts(prog: AstNode, tr: AstNode, typeDecl: AstNode, invList: ContractList): void {
  let tAnn = tr.typeNode;
  while (tAnn != null) {
    if (tAnn.kind == NodeKind.Contract && tAnn.op == CONTRACT_REQUIRE) {
      let cloned = cloneAstTree(tAnn.left, 0);
      if (cloned != null) {
        let copy = newNode(NodeKind.Contract, tAnn.line, tAnn.col);
        copy.op = CONTRACT_REQUIRE;
        copy.intVal = tAnn.intVal;
        copy.left = cloned;
        invList.push(copy);
      }
    }
    tAnn = tAnn.next;
  }

  let m = tr.firstChild;
  while (m != null) {
    if (m.kind == NodeKind.Fn) {
      let implName = joinMethodName(typeDecl.nameView(), m.nameView());
      let implFn = findFnByName(prog, implName);
      if (implFn != null && implFn.right != null) {
        let mHasReq = listHasContractKind(m.typeNode, CONTRACT_REQUIRE);
        let mHasEns = listHasContractKind(m.typeNode, CONTRACT_ENSURE);
        if (mHasReq || mHasEns) {
          checkThrowsLiskov(implFn, m, true);
          if (!mHasReq && fnHasTopLevelRequire(implFn)) {
            diagErrorAtFileId(
              implFn.fileId,
              implFn.line,
              implFn.col,
              "method cannot strengthen precondition of interface method"
            );
          }
          let implParams = skipReceiverParam(implFn.firstChild);
          let mc = m.typeNode;
          while (mc != null) {
            if (mc.kind == NodeKind.Contract && (mc.op == CONTRACT_REQUIRE || mc.op == CONTRACT_ENSURE)) {
              let inherited = cloneContractWithParamSubst(mc, m.firstChild, implParams);
              if (inherited != null) appendContractToFn(implFn, inherited);
            }
            mc = mc.next;
          }
        }
      }
    }
    m = m.next;
  }
}

function isTypeMethodName(fnName: String, typeName: String): bool {
  if (fnName.len <= typeName.len + 1) return false;
  if (!fnName.startsWith(typeName)) return false;
  unsafe { return fnName.data[typeName.len] == ('_' as u8); }
}

function attachInvariantsToTypeMethods(prog: AstNode, typeDecl: AstNode, invList: ContractList): void {
  if (invList.head == null) return;
  let tName = typeDecl.nameView();
  let ctorName = joinMethodName(tName, String.fromCString("constructor" as usize));
  let dtorName = joinMethodName(tName, String.fromCString("destructor" as usize));
  let closesSv = String.fromCString("closes" as usize);
  let cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.right != null) {
      let fnName = cur.nameView();
      if (isTypeMethodName(fnName, tName)) {
        let isCtor = fnName.equals(ctorName);
        let isDtor = fnName.equals(dtorName);
        let isCloses = false;
        let ann = cur.typeNode;
        while (ann != null) {
          if (ann.kind == NodeKind.Annotation && ann.hasName(closesSv)) {
            isCloses = true;
            break;
          }
          ann = ann.next;
        }
        let isStatic = (cur.op & DECL_FLAG_STATIC) != 0;
        let isPrivate = (cur.op & DECL_FLAG_PRIVATE) != 0;
        if (!isDtor && !isCloses && !isStatic && (isCtor || !isPrivate) && isReceiverParam(cur.firstChild)) {
          let ic = invList.head;
          while (ic != null) {
            let cloned = cloneAstTree(ic.left, 0);
            if (cloned != null) {
              rewriteInvariantFieldsToThis(cloned, typeDecl, 0);
              let ensureNode = newNode(NodeKind.Contract, ic.line, ic.col);
              ensureNode.op = CONTRACT_ENSURE;
              ensureNode.intVal = ic.intVal;
              ensureNode.left = cloned;
              appendContractToFn(cur, ensureNode);
            }
            ic = ic.next;
          }
        }
      }
    }
    cur = cur.next;
  }

  // Synthesize `<Type>___invariant(this: Type): void` so object-literal `new Type { ... }`
  // can enforce the exact same class/struct invariants after field initialization.
  let invFnName = joinMethodName(tName, String.fromCString("__invariant" as usize));
  if (findFnByName(prog, invFnName) == null) {
    let invFn = newNode(NodeKind.Fn, typeDecl.line, typeDecl.col);
    invFn.namePtr = invFnName.data as usize;
    invFn.nameLen = invFnName.len as i32;
    invFn.extPtr = typeDecl.namePtr;
    invFn.extLen = typeDecl.nameLen;
    let thisParam = newNode(NodeKind.Param, typeDecl.line, typeDecl.col);
    thisParam.namePtr = "this" as usize;
    thisParam.nameLen = 4;
    thisParam.typeNode = makeTypeView(tName, typeDecl.line, typeDecl.col);
    appendChild(invFn, thisParam);
    invFn.right = makeBlock(typeDecl.line, typeDecl.col);
    let ic2 = invList.head;
    while (ic2 != null) {
      let cloned2 = cloneAstTree(ic2.left, 0);
      if (cloned2 != null) {
        rewriteInvariantFieldsToThis(cloned2, typeDecl, 0);
        let ensureNode2 = newNode(NodeKind.Contract, ic2.line, ic2.col);
        ensureNode2.op = CONTRACT_ENSURE;
        ensureNode2.intVal = ic2.intVal;
        ensureNode2.left = cloned2;
        appendContractToFn(invFn, ensureNode2);
      }
      ic2 = ic2.next;
    }
    appendChild(prog, invFn);
  }
}

function collectPathRequiresRec(stmt: AstNode?, curPath: AstNode?, out: PathRequireList): void {
  if (stmt == null) return;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Contract && stmt.op == CONTRACT_REQUIRE) {
    let entry = new PathRequireEntry(curPath, stmt);
    entry.next = out.head;
    out.head = entry;
    return;
  }
  if (k == NodeKind.Block) {
    let c = stmt.firstChild;
    while (c != null) {
      collectPathRequiresRec(c, curPath, out);
      c = c.next;
    }
    return;
  }
  if (k == NodeKind.If) {
    collectPathRequiresRec(stmt.right, stmt.left, out);
    collectPathRequiresRec(stmt.extra, null, out);
    return;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn || k == NodeKind.With) {
    collectPathRequiresRec(stmt.right, curPath, out);
    return;
  }
  if (k == NodeKind.For) {
    collectPathRequiresRec(stmt.firstChild, curPath, out);
    return;
  }
}

export function collectPathConditionedRequires(fn: AstNode): PathRequireEntry? {
  let out = new PathRequireList();
  collectPathRequiresRec(fn.right, null, out);
  return out.head;
}

// ---------- Expression Formatting & JSON Export ----------

function opSymbol(op: i32): String {
  if (op == TK_PLUS) return String.fromCString("+" as usize);
  if (op == TK_MINUS) return String.fromCString("-" as usize);
  if (op == TK_STAR) return String.fromCString("*" as usize);
  if (op == TK_SLASH) return String.fromCString("/" as usize);
  if (op == TK_PERCENT) return String.fromCString("%" as usize);
  if (op == TK_EQEQ) return String.fromCString("==" as usize);
  if (op == TK_NEQ) return String.fromCString("!=" as usize);
  if (op == TK_LT) return String.fromCString("<" as usize);
  if (op == TK_LTE) return String.fromCString("<=" as usize);
  if (op == TK_GT) return String.fromCString(">" as usize);
  if (op == TK_GTE) return String.fromCString(">=" as usize);
  if (op == TK_ANDAND) return String.fromCString("&&" as usize);
  if (op == TK_OROR) return String.fromCString("||" as usize);
  return String.fromCString("?" as usize);
}

function writeExprText(b: ByteBuffer, e: AstNode?, depth: i32): void {
  if (e == null || depth > 24) return;
  let k = e.kind;
  if (k == NodeKind.Ident) {
    b.writeView(e.nameView());
    return;
  }
  if (k == NodeKind.Int) {
    b.writeDecimalI32(e.intVal);
    return;
  }
  if (k == NodeKind.Float) {
    let iv = e.getFloatVal() as i32;
    b.writeDecimalI32(iv);
    b.writeString(".0" as u8*);
    return;
  }
  if (k == NodeKind.Bool) {
    b.writeString("true" as u8* if e.intVal != 0 else "false" as u8*);
    return;
  }
  if (k == NodeKind.Null) {
    b.writeString("null" as u8*);
    return;
  }
  if (k == NodeKind.Member) {
    writeExprText(b, e.left, depth + 1);
    b.writeByte('.' as u8);
    b.writeView(e.nameView());
    return;
  }
  if (k == NodeKind.Index) {
    writeExprText(b, e.left, depth + 1);
    b.writeByte('[' as u8);
    writeExprText(b, e.right, depth + 1);
    b.writeByte(']' as u8);
    return;
  }
  if (k == NodeKind.Unary) {
    if (e.op == TK_BANG) b.writeByte('!' as u8);
    else if (e.op == TK_MINUS) b.writeByte('-' as u8);
    writeExprText(b, e.left, depth + 1);
    return;
  }
  if (k == NodeKind.Binary) {
    writeExprText(b, e.left, depth + 1);
    b.writeByte(' ' as u8);
    b.writeView(opSymbol(e.op));
    b.writeByte(' ' as u8);
    writeExprText(b, e.right, depth + 1);
    return;
  }
  if (k == NodeKind.Call) {
    writeExprText(b, e.left, depth + 1);
    b.writeByte('(' as u8);
    let arg = e.firstChild;
    let first = true;
    while (arg != null) {
      if (!first) b.writeString(", " as u8*);
      writeExprText(b, arg, depth + 1);
      first = false;
      arg = arg.next;
    }
    b.writeByte(')' as u8);
    return;
  }
}

function exprToStringView(e: AstNode): String {
  let b = new ByteBuffer(64);
  writeExprText(b, e, 0);
  return b.toView();
}

function writeJsonEscaped(b: ByteBuffer, sv: String): void {
  b.writeByte('"' as u8);
  for (let i: isize = 0; i < sv.len; i += 1) {
    unsafe { let ch = sv.data[i];
    if (ch == ('"' as u8)) b.writeString("\\\"" as u8*);
    else if (ch == ('\\' as u8)) b.writeString("\\\\" as u8*);
    else if (ch == ('\n' as u8)) b.writeString("\\n" as u8*);
    else if (ch == ('\r' as u8)) b.writeString("\\r" as u8*);
    else if (ch == ('\t' as u8)) b.writeString("\\t" as u8*);
    else b.writeByte(ch); }
  }
  b.writeByte('"' as u8);
}

function writeJsonStrList(b: ByteBuffer, list: StrList): void {
  b.writeByte('[' as u8);
  let cur = list.head;
  let first = true;
  while (cur != null) {
    if (!first) b.writeByte(',' as u8);
    writeJsonEscaped(b, cur.text);
    first = false;
    cur = cur.next;
  }
  b.writeByte(']' as u8);
}

function writeJsonRawList(b: ByteBuffer, list: StrList): void {
  b.writeByte('[' as u8);
  let cur = list.head;
  let first = true;
  while (cur != null) {
    if (!first) b.writeByte(',' as u8);
    b.writeView(cur.text);
    first = false;
    cur = cur.next;
  }
  b.writeByte(']' as u8);
}

function attachAndRecordCounterexample(model: CounterexampleModel?): void {
  if (model == null || model.isEmpty()) return;
  attachCounterexampleHelp(model);
  let sum = gCurrentCheckSummary;
  if (sum != null) {
    sum.counterexamples.addUnique(model.toJson());
  }
}

export function formatContractsJsonToBuffer(b: ByteBuffer): void {
  b.writeByte('[' as u8);
  let cur = gSummariesHead;
  let first = true;
  while (cur != null) {
    if (!first) b.writeByte(',' as u8);
    b.writeString("{\"name\":" as u8*);
    writeJsonEscaped(b, cur.name);
    b.writeString(",\"file\":" as u8*);
    writeJsonEscaped(b, diagFilePathForId(cur.fileId));
    b.writeString(",\"line\":" as u8*);
    b.writeDecimalI32(cur.line);
    b.writeString(",\"kind\":" as u8*);
    b.writeString("\"entity\"" as u8* if cur.isEntity else "\"function\"" as u8*);
    b.writeString(",\"requires\":" as u8*);
    writeJsonStrList(b, cur.requires);
    b.writeString(",\"ensures\":" as u8*);
    writeJsonStrList(b, cur.ensures);
    b.writeString(",\"modifies\":" as u8*);
    writeJsonStrList(b, cur.modifies);
    b.writeString(",\"inferredRequires\":" as u8*);
    writeJsonStrList(b, cur.inferredRequires);
    b.writeString(",\"inferredEnsures\":" as u8*);
    writeJsonStrList(b, cur.inferredEnsures);
    b.writeString(",\"counterexamples\":" as u8*);
    writeJsonRawList(b, cur.counterexamples);
    b.writeString(",\"pureFrame\":" as u8*);
    b.writeString("true" as u8* if cur.pureFrame else "false" as u8*);
    b.writeByte('}' as u8);
    first = false;
    cur = cur.next;
  }
  b.writeString("]\n" as u8*);
}

export function emitContractsJson(): void {
  let b = new ByteBuffer(1024);
  formatContractsJsonToBuffer(b);
  print(b.data as usize, b.len as usize);
}

// ---------- Symbolic Fact Matching & Constant Evaluation ----------

function isUnitOrFloatTypeNode(ty: AstNode?): bool {
  if (ty == null) return false;
  if (ty.kind != NodeKind.TypeNamed && ty.kind != NodeKind.Ident) return false;
  let nm = ty.nameView();
  if (nm.equals(String.fromCString("f64" as usize)) ||
      nm.equals(String.fromCString("f32" as usize))) {
    return true;
  }
  if (parseUnitDim(nm.data as usize, nm.len) >= 0) return true;
  let ch = ty.firstChild;
  if (ch != null && (ch.kind == NodeKind.TypeNamed || ch.kind == NodeKind.Ident) &&
      parseUnitDim(ch.namePtr, ch.nameLen) >= 0) {
    return true;
  }
  return false;
}

function isUnitOrFloatCast(e: AstNode?): bool {
  if (e == null || e.kind != NodeKind.Cast || e.left == null) return false;
  return isUnitOrFloatTypeNode(e.typeNode);
}

function stripUnitCast(e: AstNode?): AstNode? {
  let cur = e;
  let depth: i32 = 0;
  while (cur != null && depth < 16) {
    if (isUnitOrFloatCast(cur)) {
      cur = cur.left;
      depth += 1;
    } else {
      break;
    }
  }
  return cur;
}

function isQtyCall(e: AstNode?): bool {
  if (e == null || e.kind != NodeKind.Call) return false;
  let cal = e.left;
  if (cal == null || cal.kind != NodeKind.Ident) return false;
  if (!cal.hasName(String.fromCString("__qty" as usize))) return false;
  let v = e.firstChild;
  if (v == null || (v.kind != NodeKind.Float && v.kind != NodeKind.Int)) return false;
  let u = v.next;
  return u != null && u.kind == NodeKind.Str;
}

function evalQtyCallF64(e: AstNode): f64 {
  let valNode = e.firstChild;
  if (valNode == null) return 0.0;
  let unitNode = valNode.next;
  if (unitNode == null) return 0.0;
  let numVal: f64 = 0.0;
  if (valNode.kind == NodeKind.Float) {
    numVal = valNode.getFloatVal();
  } else if (valNode.kind == NodeKind.Int) {
    let iv64 = valNode.intVal64 if (valNode.intVal64 as i32) == valNode.intVal else (valNode.intVal as i64);
    numVal = iv64 as f64;
  }
  let dim = parseUnitDim(unitNode.namePtr, unitNode.nameLen);
  if (dim < 0) return numVal;
  let scale = parseUnitScale(unitNode.namePtr, unitNode.nameLen);
  let offset = parseUnitOffset(unitNode.namePtr, unitNode.nameLen);
  return numVal * scale + offset;
}

function astExprEqual(a: AstNode?, b: AstNode?, depth: i32): bool {
  let na = stripUnitCast(a);
  let nb = stripUnitCast(b);
  if (na == null && nb == null) return true;
  if (na == null || nb == null || depth > 32) return false;
  if (isQtyCall(na) && isQtyCall(nb)) {
    let va = evalQtyCallF64(na);
    let vb = evalQtyCallF64(nb);
    let naVal = na.firstChild;
    let nbVal = nb.firstChild;
    if (naVal == null || nbVal == null) return false;
    let ua = naVal.next;
    let ub = nbVal.next;
    if (ua == null || ub == null) return false;
    return va == vb && ua.nameView().equals(ub.nameView());
  }
  if (na.kind != nb.kind) return false;
  let k = na.kind;
  if (k == NodeKind.Ident) return na.nameView().equals(nb.nameView());
  if (k == NodeKind.Int) return na.intVal == nb.intVal;
  if (k == NodeKind.Float) return na.getFloatVal() == nb.getFloatVal();
  if (k == NodeKind.Bool) return (na.intVal != 0) == (nb.intVal != 0);
  if (k == NodeKind.Null) return true;
  if (k == NodeKind.Member) {
    return na.nameView().equals(nb.nameView()) && astExprEqual(na.left, nb.left, depth + 1);
  }
  if (k == NodeKind.Index) {
    return astExprEqual(na.left, nb.left, depth + 1) && astExprEqual(na.right, nb.right, depth + 1);
  }
  if (k == NodeKind.Unary) {
    return na.op == nb.op && astExprEqual(na.left, nb.left, depth + 1);
  }
  if (k == NodeKind.Binary) {
    if (na.op != nb.op) return false;
    if (astExprEqual(na.left, nb.left, depth + 1) && astExprEqual(na.right, nb.right, depth + 1)) return true;
    if ((na.op == TK_EQEQ || na.op == TK_NEQ) &&
        astExprEqual(na.left, nb.right, depth + 1) && astExprEqual(na.right, nb.left, depth + 1)) {
      return true;
    }
    return false;
  }
  return false;
}

function flipCmpOp(op: i32): i32 {
  if (op == TK_LT) return TK_GT;
  if (op == TK_LTE) return TK_GTE;
  if (op == TK_GT) return TK_LT;
  if (op == TK_GTE) return TK_LTE;
  return op;
}

function negateCmpOp(op: i32): i32 {
  if (op == TK_EQEQ) return TK_NEQ;
  if (op == TK_NEQ) return TK_EQEQ;
  if (op == TK_LT) return TK_GTE;
  if (op == TK_LTE) return TK_GT;
  if (op == TK_GT) return TK_LTE;
  if (op == TK_GTE) return TK_LT;
  return -1;
}

function singleFactImplies(fact: AstNode, negated: bool, goal: AstNode): i32 {
  if (!negated && astExprEqual(fact, goal, 0)) return PRED_TRUE;
  if (negated && astExprEqual(fact, goal, 0)) return PRED_FALSE;
  if (fact.kind == NodeKind.Binary && goal.kind == NodeKind.Binary) {
    let fOp = negateCmpOp(fact.op) if negated else fact.op;
    if (fOp < 0) return PRED_UNKNOWN;
    let fL = fact.left;
    let fR = fact.right;
    let gOp = goal.op;
    let gL = goal.left;
    let gR = goal.right;
    if (fL == null || fR == null || gL == null || gR == null) return PRED_UNKNOWN;
    // Normalize symmetric comparison direction if sides are swapped
    if (astExprEqual(fL, gR, 0) && astExprEqual(fR, gL, 0)) {
      fOp = flipCmpOp(fOp);
      let tmp = fL;
      fL = fR;
      fR = tmp;
    }
    if (astExprEqual(fL, gL, 0) && astExprEqual(fR, gR, 0)) {
      if (fOp == gOp) return PRED_TRUE;
      if (fOp == negateCmpOp(gOp)) return PRED_FALSE;
      if (fOp == TK_GT && (gOp == TK_GTE || gOp == TK_NEQ)) return PRED_TRUE;
      if (fOp == TK_LT && (gOp == TK_LTE || gOp == TK_NEQ)) return PRED_TRUE;
      if (fOp == TK_EQEQ && (gOp == TK_LTE || gOp == TK_GTE)) return PRED_TRUE;
      if (fOp == TK_GT && (gOp == TK_LT || gOp == TK_LTE || gOp == TK_EQEQ)) return PRED_FALSE;
      if (fOp == TK_LT && (gOp == TK_GT || gOp == TK_GTE || gOp == TK_EQEQ)) return PRED_FALSE;
      if (fOp == TK_EQEQ && (gOp == TK_LT || gOp == TK_GT || gOp == TK_NEQ)) return PRED_FALSE;
    }
    // Same LHS with integer RHS constants (e.g. `x > 5` implies `x != 0`, `x >= 0`)
    if (astExprEqual(fL, gL, 0) && fR.kind == NodeKind.Int && gR.kind == NodeKind.Int) {
      let fv = fR.intVal;
      let gv = gR.intVal;
      if (fOp == TK_GT && gOp == TK_NEQ && fv >= gv) return PRED_TRUE;
      if (fOp == TK_GTE && gOp == TK_NEQ && fv > gv) return PRED_TRUE;
      if (fOp == TK_LT && gOp == TK_NEQ && fv <= gv) return PRED_TRUE;
      if (fOp == TK_LTE && gOp == TK_NEQ && fv < gv) return PRED_TRUE;
      if (fOp == TK_GT && gOp == TK_GTE && fv >= gv) return PRED_TRUE;
      if (fOp == TK_GTE && gOp == TK_GTE && fv >= gv) return PRED_TRUE;
      if (fOp == TK_GT && gOp == TK_GT && fv >= gv) return PRED_TRUE;
      if (fOp == TK_LT && gOp == TK_LTE && fv <= gv) return PRED_TRUE;
      if (fOp == TK_LTE && gOp == TK_LTE && fv <= gv) return PRED_TRUE;
      if (fOp == TK_LT && gOp == TK_LT && fv <= gv) return PRED_TRUE;
      if (fOp == TK_EQEQ) {
        if (gOp == TK_EQEQ) return PRED_TRUE if fv == gv else PRED_FALSE;
        if (gOp == TK_NEQ) return PRED_TRUE if fv != gv else PRED_FALSE;
        if (gOp == TK_LT) return PRED_TRUE if fv < gv else PRED_FALSE;
        if (gOp == TK_LTE) return PRED_TRUE if fv <= gv else PRED_FALSE;
        if (gOp == TK_GT) return PRED_TRUE if fv > gv else PRED_FALSE;
        if (gOp == TK_GTE) return PRED_TRUE if fv >= gv else PRED_FALSE;
      }
    }
  }
  return PRED_UNKNOWN;
}

function findConstInt(consts: ConstIntEntry?, name: String): ConstIntEntry? {
  let cur = consts;
  while (cur != null) {
    if (cur.name.equals(name)) {
      if (!cur.valid) return null;
      return cur;
    }
    cur = cur.next;
  }
  return null;
}

function evalConstInt(e: AstNode?, consts: ConstIntEntry?, out: IntEvalBox, depth: i32): void {
  out.ok = false;
  if (e == null || depth > 24) return;
  if (e.kind == NodeKind.Int) {
    out.ok = true;
    out.val = e.intVal as i64;
    return;
  }
  if (e.kind == NodeKind.Ident) {
    let ce = findConstInt(consts, e.nameView());
    if (ce != null) {
      out.ok = true;
      out.val = ce.val;
    }
    return;
  }
  if (e.kind == NodeKind.Unary && e.op == TK_MINUS) {
    evalConstInt(e.left, consts, out, depth + 1);
    if (out.ok) out.val = -out.val;
    return;
  }
  if (e.kind == NodeKind.Binary) {
    let lb = new IntEvalBox();
    let rb = new IntEvalBox();
    evalConstInt(e.left, consts, lb, depth + 1);
    if (!lb.ok) return;
    evalConstInt(e.right, consts, rb, depth + 1);
    if (!rb.ok) return;
    if (e.op == TK_PLUS) { out.ok = true; out.val = lb.val + rb.val; }
    else if (e.op == TK_MINUS) { out.ok = true; out.val = lb.val - rb.val; }
    else if (e.op == TK_STAR) { out.ok = true; out.val = lb.val * rb.val; }
    else if (e.op == TK_SLASH && rb.val != (0 as i64)) { out.ok = true; out.val = lb.val / rb.val; }
    else if (e.op == TK_PERCENT && rb.val != (0 as i64)) { out.ok = true; out.val = lb.val % rb.val; }
  }
}

function evalPredStatus(expr: AstNode?, facts: FactEntry?, consts: ConstIntEntry?, depth: i32): i32 {
  if (expr == null || depth > 32) return PRED_UNKNOWN;
  if (expr.kind == NodeKind.Bool) return PRED_TRUE if expr.intVal != 0 else PRED_FALSE;
  if (expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    let inner = evalPredStatus(expr.left, facts, consts, depth + 1);
    if (inner == PRED_TRUE) return PRED_FALSE;
    if (inner == PRED_FALSE) return PRED_TRUE;
    return PRED_UNKNOWN;
  }
  if (expr.kind == NodeKind.Binary) {
    if (expr.op == TK_ANDAND) {
      let l = evalPredStatus(expr.left, facts, consts, depth + 1);
      let r = evalPredStatus(expr.right, facts, consts, depth + 1);
      if (l == PRED_FALSE || r == PRED_FALSE) return PRED_FALSE;
      if (l == PRED_TRUE && r == PRED_TRUE) return PRED_TRUE;
      return PRED_UNKNOWN;
    }
    if (expr.op == TK_OROR) {
      let l = evalPredStatus(expr.left, facts, consts, depth + 1);
      let r = evalPredStatus(expr.right, facts, consts, depth + 1);
      if (l == PRED_TRUE || r == PRED_TRUE) return PRED_TRUE;
      if (l == PRED_FALSE && r == PRED_FALSE) return PRED_FALSE;
      return PRED_UNKNOWN;
    }
    let lb = new IntEvalBox();
    let rb = new IntEvalBox();
    evalConstInt(expr.left, consts, lb, 0);
    evalConstInt(expr.right, consts, rb, 0);
    if (lb.ok && rb.ok) {
      if (expr.op == TK_EQEQ) return PRED_TRUE if lb.val == rb.val else PRED_FALSE;
      if (expr.op == TK_NEQ) return PRED_TRUE if lb.val != rb.val else PRED_FALSE;
      if (expr.op == TK_LT) return PRED_TRUE if lb.val < rb.val else PRED_FALSE;
      if (expr.op == TK_LTE) return PRED_TRUE if lb.val <= rb.val else PRED_FALSE;
      if (expr.op == TK_GT) return PRED_TRUE if lb.val > rb.val else PRED_FALSE;
      if (expr.op == TK_GTE) return PRED_TRUE if lb.val >= rb.val else PRED_FALSE;
    }
  }
  let f = facts;
  while (f != null) {
    let st = singleFactImplies(f.expr, f.negated, expr);
    if (st != PRED_UNKNOWN) return st;
    f = f.next;
  }
  return PRED_UNKNOWN;
}

function pushConjunctFacts(cond: AstNode?, negated: bool, facts: FactEntry?): FactEntry? {
  if (cond == null) return facts;
  if (!negated && cond.kind == NodeKind.Binary && cond.op == TK_ANDAND) {
    let f1 = pushConjunctFacts(cond.left, false, facts);
    return pushConjunctFacts(cond.right, false, f1);
  }
  if (negated && cond.kind == NodeKind.Binary && cond.op == TK_OROR) {
    let f1 = pushConjunctFacts(cond.left, true, facts);
    return pushConjunctFacts(cond.right, true, f1);
  }
  if (cond.kind == NodeKind.Unary && cond.op == TK_BANG) {
    return pushConjunctFacts(cond.left, !negated, facts);
  }
  return new FactEntry(cond, negated, facts);
}

// ---------- Tier 1 Formal Domains: Octagon + Outward-Rounded Interval ----------

const OCT_SAFE_CONST: i32 = 100000000;

function octSafeConst(v: i64): bool {
  return v >= (-OCT_SAFE_CONST as i64) && v <= (OCT_SAFE_CONST as i64);
}

function findSummaryByName(name: String): FnContractSummary? {
  let cur: FnContractSummary? = gSummariesHead;
  while (cur != null) {
    if (!cur.isEntity && cur.name.equals(name)) return cur;
    cur = cur.next;
  }
  return null;
}

function exprVarKey(e: AstNode?): String {
  if (e == null) return String.new(0, 0);
  if (e.kind == NodeKind.Ident && e.nameLen > 0) return e.nameView();
  if (e.kind == NodeKind.Member && e.nameLen == 3) {
    let base = e.left;
    let mem = e.nameView();
    if (base != null && base.kind == NodeKind.Ident && base.nameLen > 0 &&
        mem.equals(String.fromCString("len" as usize))) {
      let b = new ByteBuffer(base.nameLen + 5);
      b.writeView(base.nameView());
      b.writeString(".len" as u8*);
      return b.toView();
    }
  }
  return String.new(0, 0);
}

function isLenVarKey(key: String): bool {
  if (key.len <= 4) return false;
  return key.endsWith(String.fromCString(".len" as usize));
}

function octInternKey(oct: Octagon, key: String): i32 {
  let existing = oct.findVar(key);
  if (existing >= 0) return existing;
  let v = oct.internVar(key);
  if (v >= 0 && isLenVarKey(key)) {
    oct.addLower(v, 0);
  }
  return v;
}

class LinearSide {
  ok: bool;
  hasVar: bool;
  varKey: String;
  offset: i32;

  constructor(ok: bool, hasVar: bool, varKey: String, offset: i32) {
    this.ok = ok;
    this.hasVar = hasVar;
    this.varKey = varKey;
    this.offset = offset;
  }
}

function parseLinearSide(e: AstNode?, consts: ConstIntEntry?, depth: i32): LinearSide {
  let empty = String.new(0, 0);
  if (e == null || depth > 8) return new LinearSide(false, false, empty, 0);
  let k = exprVarKey(e);
  if (k.len > 0) {
    let ce = findConstInt(consts, k);
    if (ce != null && octSafeConst(ce.val)) {
      return new LinearSide(true, false, empty, ce.val as i32);
    }
    return new LinearSide(true, true, k, 0);
  }
  let cb = new IntEvalBox();
  evalConstInt(e, consts, cb, 0);
  if (cb.ok && octSafeConst(cb.val)) {
    return new LinearSide(true, false, empty, cb.val as i32);
  }
  if (e.kind == NodeKind.Binary && (e.op == TK_PLUS || e.op == TK_MINUS)) {
    let l = parseLinearSide(e.left, consts, depth + 1);
    let r = parseLinearSide(e.right, consts, depth + 1);
    if (!l.ok || !r.ok) return new LinearSide(false, false, empty, 0);
    if (!l.hasVar && !r.hasVar) {
      let val = (l.offset + r.offset) if e.op == TK_PLUS else (l.offset - r.offset);
      if (!octSafeConst(val as i64)) return new LinearSide(false, false, empty, 0);
      return new LinearSide(true, false, empty, val);
    }
    if (l.hasVar && !r.hasVar) {
      let off = (l.offset + r.offset) if e.op == TK_PLUS else (l.offset - r.offset);
      if (!octSafeConst(off as i64)) return new LinearSide(false, false, empty, 0);
      return new LinearSide(true, true, l.varKey, off);
    }
    if (!l.hasVar && r.hasVar && e.op == TK_PLUS) {
      let off = l.offset + r.offset;
      if (!octSafeConst(off as i64)) return new LinearSide(false, false, empty, 0);
      return new LinearSide(true, true, r.varKey, off);
    }
  }
  return new LinearSide(false, false, empty, 0);
}

// Asserts `ls <= rs` (in integer arithmetic) into `oct`.
// Returns false if the side shapes are unsupported (no constraint added).
function addLinearLeInOct(oct: Octagon, ls: LinearSide, rs: LinearSide, delta: i32): bool {
  if (!ls.ok || !rs.ok) return false;
  let c = rs.offset - ls.offset + delta;
  if (!octSafeConst(c as i64)) return false;
  if (!ls.hasVar && !rs.hasVar) {
    // 0 <= c
    if (c < 0) {
      // Force contradiction on diagonal 0
      unsafe { oct.mat[0] = -1; }
    }
    return true;
  }
  if (ls.hasVar && !rs.hasVar) {
    let vl = octInternKey(oct, ls.varKey);
    if (vl < 0) return false;
    oct.addUpper(vl, c);
    return true;
  }
  if (!ls.hasVar && rs.hasVar) {
    let vr = octInternKey(oct, rs.varKey);
    if (vr < 0) return false;
    oct.addLower(vr, -c);
    return true;
  }
  let vl = octInternKey(oct, ls.varKey);
  let vr = octInternKey(oct, rs.varKey);
  if (vl < 0 || vr < 0) return false;
  if (vl == vr) {
    unsafe { if (c < 0) oct.mat[0] = -1; }
    return true;
  }
  oct.addDiff(vl, vr, c);
  return true;
}

function addCmpInOct(oct: Octagon, op: i32, lNode: AstNode?, rNode: AstNode?, consts: ConstIntEntry?): bool {
  let ls = parseLinearSide(lNode, consts, 0);
  let rs = parseLinearSide(rNode, consts, 0);
  if (!ls.ok || !rs.ok) return false;
  if (op == TK_LTE) return addLinearLeInOct(oct, ls, rs, 0);
  if (op == TK_LT) return addLinearLeInOct(oct, ls, rs, -1);
  if (op == TK_GTE) return addLinearLeInOct(oct, rs, ls, 0);
  if (op == TK_GT) return addLinearLeInOct(oct, rs, ls, -1);
  if (op == TK_EQEQ) {
    let a = addLinearLeInOct(oct, ls, rs, 0);
    let b = addLinearLeInOct(oct, rs, ls, 0);
    return a && b;
  }
  return false;
}

function assertPredInOctRec(oct: Octagon, expr: AstNode?, negated: bool, consts: ConstIntEntry?, depth: i32): bool {
  if (expr == null || depth > 24) return false;
  if (expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    return assertPredInOctRec(oct, expr.left, !negated, consts, depth + 1);
  }
  if (expr.kind == NodeKind.Binary) {
    if (!negated && expr.op == TK_ANDAND) {
      let a = assertPredInOctRec(oct, expr.left, false, consts, depth + 1);
      let b = assertPredInOctRec(oct, expr.right, false, consts, depth + 1);
      return a || b;
    }
    if (negated && expr.op == TK_OROR) {
      let a = assertPredInOctRec(oct, expr.left, true, consts, depth + 1);
      let b = assertPredInOctRec(oct, expr.right, true, consts, depth + 1);
      return a || b;
    }
    let op = negateCmpOp(expr.op) if negated else expr.op;
    if (op >= 0) {
      return addCmpInOct(oct, op, expr.left, expr.right, consts);
    }
  }
  return false;
}

function assertPredInOct(oct: Octagon, expr: AstNode?, negated: bool, consts: ConstIntEntry?): bool {
  if (!assertPredInOctRec(oct, expr, negated, consts, 0)) return true;
  return oct.close();
}

function shiftVarInOct(oct: Octagon, v: i32, delta: i32): void {
  if (v < 0 || v >= oct.varCount || delta == 0) return;
  if (!octSafeConst(delta as i64)) {
    oct.forgetVar(v);
    return;
  }
  oct.close();
  let activeDim = oct.varCount * 2;
  let d = oct.dim;
  let m: i32* = oct.mat;
  let p = v * 2;
  let n = p + 1;
  let halfInf = OCT_INF / 2;
  // +x_new = +x_old + delta,  -x_new = -x_old - delta
  let i: i32 = 0;
  while (i < activeDim) {
    if (i != p && i != n) {
      // m[i, p] bounds (+x_new) - s_i => old + delta
      unsafe { let mip = m[i * d + p];
      if (mip < halfInf) m[i * d + p] = mip + delta;
      // m[p, i] bounds s_i - (+x_new) => old - delta
      let mpi = m[p * d + i];
      if (mpi < halfInf) m[p * d + i] = mpi - delta;
      // m[i, n] bounds (-x_new) - s_i => old - delta
      let min = m[i * d + n];
      if (min < halfInf) m[i * d + n] = min - delta;
      // m[n, i] bounds s_i - (-x_new) => old + delta
      let mni = m[n * d + i];
      if (mni < halfInf) m[n * d + i] = mni + delta; }
    }
    i += 1;
  }
  // Unary bounds: m[n, p] bounds 2*x_new => old + 2*delta; m[p, n] bounds -2*x_new => old - 2*delta
  unsafe { let mnp = m[n * d + p];
  if (mnp < halfInf) m[n * d + p] = mnp + delta * 2;
  let mpn = m[p * d + n];
  if (mpn < halfInf) m[p * d + n] = mpn - delta * 2; }
  oct.snapshotHyps();
}

function checkOctRefutationCert(oct: Octagon): bool {
  unsafe { let rhsBox = alloc(4 as usize) as i32*;
  let terms = oct.extractVerifiedFarkas(rhsBox);
  if (terms == null) return false;
  gLastFarkasTerms = terms;
  gLastFarkasRhs = rhsBox[0]; }
  gLastOctNumVars = oct.varCount;
  gLastOctSlack = oct.lastSlack;
  let hc = oct.hypCount;
  if (hc > 0) {
    unsafe { let hi = alloc((hc as usize) * 4) as i32*;
    let hj = alloc((hc as usize) * 4) as i32*;
    let hcv = alloc((hc as usize) * 4) as i32*;
    let k: i32 = 0;
    while (k < hc) {
      hi[k] = oct.hypI[k];
      hj[k] = oct.hypJ[k];
      hcv[k] = oct.hypC[k];
      k += 1;
    }
    gLastOctHypI = hi;
    gLastOctHypJ = hj;
    gLastOctHypC = hcv; }
    gLastOctHypCount = hc;
  } else {
    gLastOctHypCount = 0;
  }
  return true;
}

function evalOctCmpRefute(oct: Octagon, op: i32, lNode: AstNode?, rNode: AstNode?, consts: ConstIntEntry?): i32 {
  let ls = parseLinearSide(lNode, consts, 0);
  let rs = parseLinearSide(rNode, consts, 0);
  if (!ls.ok || !rs.ok) return PRED_UNKNOWN;

  if (op == TK_NEQ) {
    let t1 = acquireOctagonCopy(oct);
    if (addLinearLeInOct(t1, ls, rs, 0) && addLinearLeInOct(t1, rs, ls, 0) && !t1.close()) {
      let ok1 = checkOctRefutationCert(t1);
      releaseOctagon(t1);
      if (ok1) return PRED_TRUE;
      return PRED_UNKNOWN;
    }
    releaseOctagon(t1);
    let tl = acquireOctagonCopy(oct);
    let ltUnsat = addLinearLeInOct(tl, ls, rs, -1) && !tl.close();
    releaseOctagon(tl);
    if (!ltUnsat) return PRED_UNKNOWN;
    let tg = acquireOctagonCopy(oct);
    let gtUnsat = addLinearLeInOct(tg, rs, ls, -1) && !tg.close();
    releaseOctagon(tg);
    if (gtUnsat) return PRED_FALSE;
    return PRED_UNKNOWN;
  }
  if (op == TK_EQEQ) {
    let t1 = acquireOctagonCopy(oct);
    if (addLinearLeInOct(t1, ls, rs, 0) && addLinearLeInOct(t1, rs, ls, 0) && !t1.close()) {
      releaseOctagon(t1);
      return PRED_FALSE;
    }
    releaseOctagon(t1);
    let tl = acquireOctagonCopy(oct);
    let ltUnsat = addLinearLeInOct(tl, ls, rs, -1) && !tl.close();
    let ltCert = ltUnsat && checkOctRefutationCert(tl);
    releaseOctagon(tl);
    if (!ltCert) return PRED_UNKNOWN;
    let tg = acquireOctagonCopy(oct);
    let gtUnsat = addLinearLeInOct(tg, rs, ls, -1) && !tg.close();
    let gtCert = gtUnsat && checkOctRefutationCert(tg);
    releaseOctagon(tg);
    if (gtCert) return PRED_TRUE;
    return PRED_UNKNOWN;
  }
  let negOp = negateCmpOp(op);
  if (negOp < 0) return PRED_UNKNOWN;
  let tn = acquireOctagonCopy(oct);
  if (addCmpInOct(tn, negOp, lNode, rNode, consts) && !tn.close()) {
    let okn = checkOctRefutationCert(tn);
    releaseOctagon(tn);
    if (okn) return PRED_TRUE;
    return PRED_UNKNOWN;
  }
  releaseOctagon(tn);
  let tp = acquireOctagonCopy(oct);
  let pUnsat = addCmpInOct(tp, op, lNode, rNode, consts) && !tp.close();
  releaseOctagon(tp);
  if (pUnsat) {
    return PRED_FALSE;
  }
  return PRED_UNKNOWN;
}

function evalOctPredStatus(oct: Octagon, expr: AstNode?, consts: ConstIntEntry?, depth: i32): i32 {
  if (expr == null || depth > 24) return PRED_UNKNOWN;
  if (expr.kind == NodeKind.Bool) return PRED_TRUE if expr.intVal != 0 else PRED_FALSE;
  if (expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    let inner = evalOctPredStatus(oct, expr.left, consts, depth + 1);
    if (inner == PRED_TRUE) return PRED_FALSE;
    if (inner == PRED_FALSE) return PRED_TRUE;
    return PRED_UNKNOWN;
  }
  if (expr.kind == NodeKind.Binary) {
    if (expr.op == TK_ANDAND) {
      let l = evalOctPredStatus(oct, expr.left, consts, depth + 1);
      let r = evalOctPredStatus(oct, expr.right, consts, depth + 1);
      if (l == PRED_FALSE || r == PRED_FALSE) return PRED_FALSE;
      if (l == PRED_TRUE && r == PRED_TRUE) return PRED_TRUE;
      return PRED_UNKNOWN;
    }
    if (expr.op == TK_OROR) {
      let l = evalOctPredStatus(oct, expr.left, consts, depth + 1);
      let r = evalOctPredStatus(oct, expr.right, consts, depth + 1);
      if (l == PRED_TRUE || r == PRED_TRUE) return PRED_TRUE;
      if (l == PRED_FALSE && r == PRED_FALSE) return PRED_FALSE;
      return PRED_UNKNOWN;
    }
    return evalOctCmpRefute(oct, expr.op, expr.left, expr.right, consts);
  }
  return PRED_UNKNOWN;
}

class MulFactorNode {
  expr: AstNode;
  used: bool;
  next: MulFactorNode?;
  constructor(expr: AstNode, next: MulFactorNode?) {
    this.expr = expr;
    this.used = false;
    this.next = next;
  }
}

class MulFactorList {
  head: MulFactorNode?;
  count: i32;
  constructor() {
    this.head = null;
    this.count = 0;
  }
  push(e: AstNode): void {
    this.head = new MulFactorNode(e, this.head);
    this.count += 1;
  }
}

function flattenMulFactors(expr: AstNode, out: MulFactorList, depth: i32): void {
  let unwrapped = stripUnitCast(expr);
  if (unwrapped == null) return;
  if (unwrapped.kind == NodeKind.Binary && unwrapped.op == TK_STAR && depth < 16 && out.count < 15) {
    let l = unwrapped.left;
    let r = unwrapped.right;
    if (l != null && r != null) {
      flattenMulFactors(l, out, depth + 1);
      if (out.count < 16) {
        flattenMulFactors(r, out, depth + 1);
      } else {
        out.push(r);
      }
      return;
    }
  }
  out.push(unwrapped);
}

function ivMulSafe(a: Interval, b: Interval): Interval {
  if (ivHasNaN(a) || ivHasNaN(b)) return ivTop();
  if (ivIsEmpty(a) || ivIsEmpty(b)) return ivRange(1.0, 0.0);
  if (a.lo >= 0.0 && b.lo >= 0.0) {
    let lo: f64 = 0.0;
    if (a.lo > 0.0 && b.lo > 0.0 && ivIsFinite(a.lo) && ivIsFinite(b.lo)) {
      let rawLo = nextDown(a.lo * b.lo);
      if (rawLo == rawLo && rawLo > 0.0) lo = rawLo;
    }
    let hi: f64 = f64PosInf();
    if (ivIsFinite(a.hi) && ivIsFinite(b.hi)) {
      let rawHi = nextUp(a.hi * b.hi);
      if (rawHi == rawHi) hi = rawHi;
    }
    return ivRange(lo, hi);
  }
  if (a.lo >= 0.0 && b.hi <= 0.0) {
    return ivNeg(ivMulSafe(a, ivNeg(b)));
  }
  if (a.hi <= 0.0 && b.lo >= 0.0) {
    return ivNeg(ivMulSafe(ivNeg(a), b));
  }
  if (a.hi <= 0.0 && b.hi <= 0.0) {
    return ivMulSafe(ivNeg(a), ivNeg(b));
  }
  return ivMul(a, b);
}

function evalMulInterval(expr: AstNode, ivEnv: IntervalEnv?, consts: ConstIntEntry?, depth: i32): Interval? {
  let fl = new MulFactorList();
  flattenMulFactors(expr, fl, 0);
  if (fl.count <= 1) return null;
  let hasAcc = false;
  let acc: Interval = ivRange(1.0, 1.0);
  let iNode = fl.head;
  while (iNode != null) {
    if (!iNode.used) {
      let jNode = iNode.next;
      while (jNode != null) {
        if (!jNode.used && astExprEqual(iNode.expr, jNode.expr, 0)) {
          iNode.used = true;
          jNode.used = true;
          let fi = evalExprInterval(iNode.expr, ivEnv, consts, depth + 1);
          let sq = ivRange(0.0, f64PosInf());
          if (fi != null && !ivIsEmpty(fi) && !ivHasNaN(fi)) {
            let p = ivMulSafe(fi, fi);
            if (!ivIsEmpty(p) && !ivHasNaN(p)) {
              let sqLo = 0.0 if p.lo < 0.0 else p.lo;
              sq = ivRange(sqLo, p.hi);
            }
          }
          if (!hasAcc) {
            acc = sq;
            hasAcc = true;
          } else {
            acc = ivMulSafe(acc, sq);
          }
          break;
        }
        jNode = jNode.next;
      }
    }
    iNode = iNode.next;
  }
  iNode = fl.head;
  while (iNode != null) {
    if (!iNode.used) {
      let fi = evalExprInterval(iNode.expr, ivEnv, consts, depth + 1);
      if (fi == null || ivIsEmpty(fi)) return null;
      if (!hasAcc) {
        acc = fi;
        hasAcc = true;
      } else {
        acc = ivMulSafe(acc, fi);
      }
    }
    iNode = iNode.next;
  }
  if (!hasAcc) return null;
  return acc;
}

function evalExprInterval(expr: AstNode?, ivEnv: IntervalEnv?, consts: ConstIntEntry?, depth: i32): Interval? {
  if (expr == null || depth > 20) return null;
  if (isUnitOrFloatCast(expr)) {
    return evalExprInterval(expr.left, ivEnv, consts, depth + 1);
  }
  if (isQtyCall(expr)) {
    let fv = evalQtyCallF64(expr);
    if (fv != fv) return null;
    if (fv == 0.0) return ivRange(0.0, 0.0);
    return ivConst(fv);
  }
  if (expr.kind == NodeKind.Float) {
    let fv = expr.getFloatVal();
    if (fv == 0.0) return ivRange(0.0, 0.0);
    return ivConst(fv);
  }
  if (expr.kind == NodeKind.Int) {
    let iv = expr.intVal as f64;
    return ivRange(iv, iv);
  }
  if (expr.kind == NodeKind.Ident) {
    let name = expr.nameView();
    let iv = ivEnvLookup(ivEnv, name);
    if (iv != null) return iv;
    let ce = findConstInt(consts, name);
    if (ce != null) {
      let cv = ce.val as f64;
      return ivRange(cv, cv);
    }
    return null;
  }
  if (expr.kind == NodeKind.Ternary) {
    let ti = evalExprInterval(expr.right, ivEnv, consts, depth + 1);
    let ei = evalExprInterval(expr.extra, ivEnv, consts, depth + 1);
    if (ti == null || ei == null || ivIsEmpty(ti) || ivIsEmpty(ei)) return null;
    return ivJoin(ti, ei);
  }
  if (expr.kind == NodeKind.Unary && expr.op == TK_MINUS) {
    let inner = evalExprInterval(expr.left, ivEnv, consts, depth + 1);
    if (inner == null) return null;
    return ivNeg(inner);
  }
  if (expr.kind == NodeKind.Binary) {
    if (expr.op == TK_STAR) {
      return evalMulInterval(expr, ivEnv, consts, depth);
    }
    let l = evalExprInterval(expr.left, ivEnv, consts, depth + 1);
    let r = evalExprInterval(expr.right, ivEnv, consts, depth + 1);
    if (l == null || r == null) return null;
    if (expr.op == TK_PLUS) return ivAdd(l, r);
    if (expr.op == TK_MINUS) return ivSub(l, r);
    if (expr.op == TK_SLASH) return ivDiv(l, r);
  }
  return null;
}

class ZonoSymEntry {
  name: String;
  idx: i32;
  next: ZonoSymEntry?;
  constructor(name: String, idx: i32, next: ZonoSymEntry?) {
    this.name = name;
    this.idx = idx;
    this.next = next;
  }
}

class ZonoSymTable {
  head: ZonoSymEntry?;
  count: i32;
  constructor() {
    this.head = null;
    this.count = 0;
  }

  intern(name: String): i32 {
    let cur = this.head;
    while (cur != null) {
      if (cur.name.equals(name)) return cur.idx;
      cur = cur.next;
    }
    if (this.count >= MAX_ZONO_GENS) return -1;
    let id = this.count;
    this.count = id + 1;
    this.head = new ZonoSymEntry(name, id, this.head);
    return id;
  }
}

function evalExprZonotope(
  expr: AstNode?,
  ivEnv: IntervalEnv?,
  consts: ConstIntEntry?,
  syms: ZonoSymTable,
  depth: i32
): Zonotope? {
  if (expr == null || depth > 20) return null;
  if (isUnitOrFloatCast(expr)) {
    return evalExprZonotope(expr.left, ivEnv, consts, syms, depth + 1);
  }
  if (isQtyCall(expr)) {
    let fv = evalQtyCallF64(expr);
    if (fv != fv) return null;
    return zonoConst(fv);
  }
  if (expr.kind == NodeKind.Float) return zonoConst(expr.getFloatVal());
  if (expr.kind == NodeKind.Int) return zonoConst(expr.intVal as f64);
  if (expr.kind == NodeKind.Ident) {
    let name = expr.nameView();
    let ce = findConstInt(consts, name);
    if (ce != null) return zonoConst(ce.val as f64);
    let iv = ivEnvLookup(ivEnv, name);
    if (iv == null || ivIsEmpty(iv)) return null;
    if (iv.lo < -1.0e100 || iv.hi > 1.0e100) return null;
    let sid = syms.intern(name);
    return zonoFromInterval(iv.lo, iv.hi, sid);
  }
  if (expr.kind == NodeKind.Unary && expr.op == TK_MINUS) {
    let inner = evalExprZonotope(expr.left, ivEnv, consts, syms, depth + 1);
    if (inner == null) return null;
    return zonoSub(zonoConst(0.0), inner);
  }
  if (expr.kind == NodeKind.Binary) {
    let l = evalExprZonotope(expr.left, ivEnv, consts, syms, depth + 1);
    let r = evalExprZonotope(expr.right, ivEnv, consts, syms, depth + 1);
    if (l == null || r == null) return null;
    if (expr.op == TK_PLUS) return zonoAdd(l, r);
    if (expr.op == TK_MINUS) return zonoSub(l, r);
    if (expr.op == TK_STAR) return zonoMul(l, r);
  }
  return null;
}

function evalZonoCmpStatus(op: i32, lNode: AstNode?, rNode: AstNode?, ivEnv: IntervalEnv?, consts: ConstIntEntry?): i32 {
  let syms = new ZonoSymTable();
  let lz = evalExprZonotope(lNode, ivEnv, consts, syms, 0);
  let rz = evalExprZonotope(rNode, ivEnv, consts, syms, 0);
  if (lz == null || rz == null) return PRED_UNKNOWN;
  let diff = zonoSub(lz, rz).toInterval();
  if (ivIsEmpty(diff)) return PRED_UNKNOWN;
  let zero = ivRange(0.0, 0.0);
  if (verifyIntervalCmpCert(op, diff, zero)) {
    gLastIvLo = diff.lo;
    gLastIvHi = diff.hi;
    gLastIvOp = op;
    gLastIvLLo = diff.lo;
    gLastIvLHi = diff.hi;
    gLastIvRLo = 0.0;
    gLastIvRHi = 0.0;
    return PRED_TRUE;
  }
  let negOp = negateCmpOp(op);
  if (negOp >= 0 && verifyIntervalCmpCert(negOp, diff, zero)) {
    return PRED_FALSE;
  }
  return PRED_UNKNOWN;
}

function evalIntervalPredStatus(ivEnv: IntervalEnv?, consts: ConstIntEntry?, expr: AstNode?, depth: i32): i32 {
  if (expr == null || depth > 20) return PRED_UNKNOWN;
  if (expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    let inner = evalIntervalPredStatus(ivEnv, consts, expr.left, depth + 1);
    if (inner == PRED_TRUE) return PRED_FALSE;
    if (inner == PRED_FALSE) return PRED_TRUE;
    return PRED_UNKNOWN;
  }
  if (expr.kind == NodeKind.Binary) {
    if (expr.op == TK_ANDAND) {
      let l = evalIntervalPredStatus(ivEnv, consts, expr.left, depth + 1);
      let r = evalIntervalPredStatus(ivEnv, consts, expr.right, depth + 1);
      if (l == PRED_FALSE || r == PRED_FALSE) return PRED_FALSE;
      if (l == PRED_TRUE && r == PRED_TRUE) return PRED_TRUE;
      return PRED_UNKNOWN;
    }
    if (expr.op == TK_OROR) {
      let l = evalIntervalPredStatus(ivEnv, consts, expr.left, depth + 1);
      let r = evalIntervalPredStatus(ivEnv, consts, expr.right, depth + 1);
      if (l == PRED_TRUE || r == PRED_TRUE) return PRED_TRUE;
      if (l == PRED_FALSE && r == PRED_FALSE) return PRED_FALSE;
      return PRED_UNKNOWN;
    }
    let li = evalExprInterval(expr.left, ivEnv, consts, 0);
    let ri = evalExprInterval(expr.right, ivEnv, consts, 0);
    if (li == null || ri == null || ivIsEmpty(li) || ivIsEmpty(ri)) return PRED_UNKNOWN;
    let op = expr.op;
    if (op == TK_GT) {
      if (li.lo > ri.hi) {
        if (!verifyIntervalCmpCert(op, li, ri)) return PRED_UNKNOWN;
        gLastIvLo = li.lo;
        gLastIvHi = li.hi;
        gLastIvOp = op;
        gLastIvLLo = li.lo; gLastIvLHi = li.hi; gLastIvRLo = ri.lo; gLastIvRHi = ri.hi;
        return PRED_TRUE;
      }
      if (li.hi <= ri.lo) return PRED_FALSE;
    } else if (op == TK_GTE) {
      if (li.lo >= ri.hi) {
        if (!verifyIntervalCmpCert(op, li, ri)) return PRED_UNKNOWN;
        gLastIvLo = li.lo;
        gLastIvHi = li.hi;
        gLastIvOp = op;
        gLastIvLLo = li.lo; gLastIvLHi = li.hi; gLastIvRLo = ri.lo; gLastIvRHi = ri.hi;
        return PRED_TRUE;
      }
      if (li.hi < ri.lo) return PRED_FALSE;
    } else if (op == TK_LT) {
      if (li.hi < ri.lo) {
        if (!verifyIntervalCmpCert(op, li, ri)) return PRED_UNKNOWN;
        gLastIvLo = li.lo;
        gLastIvHi = li.hi;
        gLastIvOp = op;
        gLastIvLLo = li.lo; gLastIvLHi = li.hi; gLastIvRLo = ri.lo; gLastIvRHi = ri.hi;
        return PRED_TRUE;
      }
      if (li.lo >= ri.hi) return PRED_FALSE;
    } else if (op == TK_LTE) {
      if (li.hi <= ri.lo) {
        if (!verifyIntervalCmpCert(op, li, ri)) return PRED_UNKNOWN;
        gLastIvLo = li.lo;
        gLastIvHi = li.hi;
        gLastIvOp = op;
        gLastIvLLo = li.lo; gLastIvLHi = li.hi; gLastIvRLo = ri.lo; gLastIvRHi = ri.hi;
        return PRED_TRUE;
      }
      if (li.lo > ri.hi) return PRED_FALSE;
    } else if (op == TK_NEQ) {
      if (li.hi < ri.lo || li.lo > ri.hi) {
        if (!verifyIntervalCmpCert(op, li, ri)) return PRED_UNKNOWN;
        gLastIvLo = li.lo;
        gLastIvHi = li.hi;
        gLastIvOp = op;
        gLastIvLLo = li.lo; gLastIvLHi = li.hi; gLastIvRLo = ri.lo; gLastIvRHi = ri.hi;
        return PRED_TRUE;
      }
      if (li.lo == li.hi && ri.lo == ri.hi && li.lo == ri.lo) return PRED_FALSE;
    } else if (op == TK_EQEQ) {
      if (li.hi < ri.lo || li.lo > ri.hi) return PRED_FALSE;
      if (li.lo == li.hi && ri.lo == ri.hi && li.lo == ri.lo) {
        if (!verifyIntervalCmpCert(op, li, ri)) return PRED_UNKNOWN;
        gLastIvLo = li.lo;
        gLastIvHi = li.hi;
        gLastIvOp = op;
        gLastIvLLo = li.lo; gLastIvLHi = li.hi; gLastIvRLo = ri.lo; gLastIvRHi = ri.hi;
        return PRED_TRUE;
      }
    }
    // Correlated affine refinement via Zonotope (handles `x - x`, `2*x - x`, etc.)
    return evalZonoCmpStatus(op, expr.left, expr.right, ivEnv, consts);
  }
  return PRED_UNKNOWN;
}

function narrowIntervalEnv(ivEnv: IntervalEnv?, consts: ConstIntEntry?, expr: AstNode?, negated: bool, depth: i32): IntervalEnv? {
  if (expr == null || depth > 16) return ivEnv;
  if (expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    return narrowIntervalEnv(ivEnv, consts, expr.left, !negated, depth + 1);
  }
  if (expr.kind == NodeKind.Binary) {
    if (!negated && expr.op == TK_ANDAND) {
      let e1 = narrowIntervalEnv(ivEnv, consts, expr.left, false, depth + 1);
      return narrowIntervalEnv(e1, consts, expr.right, false, depth + 1);
    }
    if (negated && expr.op == TK_OROR) {
      let e1 = narrowIntervalEnv(ivEnv, consts, expr.left, true, depth + 1);
      return narrowIntervalEnv(e1, consts, expr.right, true, depth + 1);
    }
    let op = negateCmpOp(expr.op) if negated else expr.op;
    let lNode = expr.left;
    let rNode = expr.right;
    if (lNode != null && rNode != null && op >= 0 && op != TK_NEQ) {
      if (lNode.kind != NodeKind.Ident && rNode.kind == NodeKind.Ident) {
        let tmp = lNode;
        lNode = rNode;
        rNode = tmp;
        op = flipCmpOp(op);
      }
      if (lNode.kind == NodeKind.Ident) {
        let ri = evalExprInterval(rNode, ivEnv, consts, 0);
        if (ri != null && !ivIsEmpty(ri)) {
          let cur = ivEnvLookup(ivEnv, lNode.nameView());
          let base = cur if cur != null else ivTop();
          let lo = base.lo;
          let hi = base.hi;
          if (op == TK_GT) {
            let nl = nextUp(ri.lo) if ri.lo == ri.hi else ri.lo;
            if (nl > lo) lo = nl;
          } else if (op == TK_GTE) {
            if (ri.lo > lo) lo = ri.lo;
          } else if (op == TK_LT) {
            let nh = nextDown(ri.hi) if ri.lo == ri.hi else ri.hi;
            if (nh < hi) hi = nh;
          } else if (op == TK_LTE) {
            if (ri.hi < hi) hi = ri.hi;
          } else if (op == TK_EQEQ) {
            let inter = ivIntersect(base, ri);
            lo = inter.lo;
            hi = inter.hi;
          }
          if (lo <= hi) {
            return ivEnvBind(ivEnv, lNode.nameView(), ivRange(lo, hi));
          }
        }
      }
    }
  }
  return ivEnv;
}

function collectSingleExprEnsures(fn: AstNode): ContractList {
  let out = new ContractList();
  let tc = fn.typeNode;
  while (tc != null) {
    if (tc.kind == NodeKind.Contract && tc.op == CONTRACT_ENSURE) {
      if (tc.intVal == 0 && tc.left != null) {
        let cp = newNode(NodeKind.Contract, tc.line, tc.col);
        cp.left = tc.left;
        out.push(cp);
      } else if (tc.intVal == 1 && tc.left != null && tc.left.kind == NodeKind.Block) {
        let it = tc.left.firstChild;
        while (it != null) {
          if (it.kind == NodeKind.ExprStmt && it.left != null) {
            let cp = newNode(NodeKind.Contract, it.line, it.col);
            cp.left = it.left;
            out.push(cp);
          }
          it = it.next;
        }
      }
    }
    tc = tc.next;
  }
  let body = fn.right;
  if (body != null && body.kind == NodeKind.Block) {
    let st = body.firstChild;
    while (st != null) {
      if (st.kind == NodeKind.Contract && st.op == CONTRACT_ENSURE) {
        if (st.intVal == 0 && st.left != null) {
          let cp = newNode(NodeKind.Contract, st.line, st.col);
          cp.left = st.left;
          out.push(cp);
        } else if (st.intVal == 1 && st.left != null && st.left.kind == NodeKind.Block) {
          let it = st.left.firstChild;
          while (it != null) {
            if (it.kind == NodeKind.ExprStmt && it.left != null) {
              let cp = newNode(NodeKind.Contract, it.line, it.col);
              cp.left = it.left;
              out.push(cp);
            }
            it = it.next;
          }
        }
      }
      st = st.next;
    }
  }
  return out;
}

function collectLoopInvariants(body: AstNode?, out: ContractList): void {
  if (body == null || body.kind != NodeKind.Block) return;
  let c = body.firstChild;
  while (c != null) {
    if (c.kind == NodeKind.Contract && c.op == CONTRACT_INVARIANT) {
      if (c.intVal == 0 && c.left != null) {
        let cp = newNode(NodeKind.Contract, c.line, c.col);
        cp.left = c.left;
        out.push(cp);
      } else if (c.intVal == 1 && c.left != null && c.left.kind == NodeKind.Block) {
        let it = c.left.firstChild;
        while (it != null) {
          if (it.kind == NodeKind.ExprStmt && it.left != null) {
            let cp = newNode(NodeKind.Contract, it.line, it.col);
            cp.left = it.left;
            out.push(cp);
          }
          it = it.next;
        }
      }
    }
    c = c.next;
  }
}

function collectAssignedVars(stmt: AstNode?, out: StrList, depth: i32): void {
  if (stmt == null || depth > 48) return;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Assign) {
    let sl = stmt.left;
    if (sl != null && sl.kind == NodeKind.Ident) out.addUnique(sl.nameView());
    return;
  }
  if (k == NodeKind.Unary && (stmt.op == TK_PLUSPLUS || stmt.op == TK_MINUSMINUS)) {
    let sl = stmt.left;
    if (sl != null && sl.kind == NodeKind.Ident) out.addUnique(sl.nameView());
    return;
  }
  collectAssignedVars(stmt.left, out, depth + 1);
  collectAssignedVars(stmt.right, out, depth + 1);
  collectAssignedVars(stmt.extra, out, depth + 1);
  let ch = stmt.firstChild;
  while (ch != null) {
    collectAssignedVars(ch, out, depth + 1);
    ch = ch.next;
  }
}

function stmtAlwaysTerminates(stmt: AstNode?): bool {
  if (stmt == null) return false;
  if (stmt.kind == NodeKind.Return || stmt.kind == NodeKind.Throw) return true;
  if (stmt.kind == NodeKind.Block) {
    let c = stmt.firstChild;
    while (c != null) {
      if (stmtAlwaysTerminates(c)) return true;
      c = c.next;
    }
    return false;
  }
  if (stmt.kind == NodeKind.If && stmt.extra != null) {
    return stmtAlwaysTerminates(stmt.right) && stmtAlwaysTerminates(stmt.extra);
  }
  return false;
}

export function isConstTrueContractExpr(expr: AstNode?): bool {
  return evalPredStatus(expr, null, null, 0) == PRED_TRUE;
}

// ---------- Static Contract Inference ----------

function isParamOfFn(fn: AstNode, name: String): AstNode? {
  let p = fn.firstChild;
  while (p != null) {
    if (p.hasName(name)) return p;
    p = p.next;
  }
  return null;
}

function isGlobalVarName(prog: AstNode, namePtr: usize, nameLen: i32): bool {
  return findDeclByKindAndNamePtr(prog, NodeKind.GlobalLet, namePtr, nameLen) != null;
}

function isNullableParamNode(p: AstNode): bool {
  let tn = p.typeNode;
  if (tn == null || tn.kind != NodeKind.TypeNamed) return false;
  return tn.hasName(String.fromCString("opt" as usize));
}

function makeNonZeroCond(name: String, line: i32, col: i32): AstNode {
  let b = newNode(NodeKind.Binary, line, col);
  b.op = TK_NEQ;
  b.left = makeIdent(name.data as usize, name.len as i32, line, col);
  let z = newNode(NodeKind.Int, line, col);
  z.intVal = 0;
  b.right = z;
  return b;
}

function makeNonNullCond(name: String, line: i32, col: i32): AstNode {
  let b = newNode(NodeKind.Binary, line, col);
  b.op = TK_NEQ;
  b.left = makeIdent(name.data as usize, name.len as i32, line, col);
  b.right = newNode(NodeKind.Null, line, col);
  return b;
}

function makeIndexBoundsCond(arrName: String, idxName: String, line: i32, col: i32): AstNode {
  let ge = newNode(NodeKind.Binary, line, col);
  ge.op = TK_GTE;
  ge.left = makeIdent(idxName.data as usize, idxName.len as i32, line, col);
  let z = newNode(NodeKind.Int, line, col);
  z.intVal = 0;
  ge.right = z;

  let lenMem = newNode(NodeKind.Member, line, col);
  lenMem.left = makeIdent(arrName.data as usize, arrName.len as i32, line, col);
  lenMem.namePtr = "len" as usize;
  lenMem.nameLen = 3;
  let lt = newNode(NodeKind.Binary, line, col);
  lt.op = TK_LT;
  lt.left = makeIdent(idxName.data as usize, idxName.len as i32, line, col);
  lt.right = lenMem;

  let both = newNode(NodeKind.Binary, line, col);
  both.op = TK_ANDAND;
  both.left = ge;
  both.right = lt;
  return both;
}

function inferFromExpr(
  expr: AstNode?,
  fn: AstNode,
  prog: AstNode,
  facts: FactEntry?,
  summary: FnContractSummary,
  depth: i32
): void {
  if (expr == null || depth > 64) return;
  let k = expr.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Binary && (expr.op == TK_SLASH || expr.op == TK_PERCENT)) {
    let r = expr.right;
    if (r != null && r.kind == NodeKind.Ident && isParamOfFn(fn, r.nameView()) != null) {
      let goal = makeNonZeroCond(r.nameView(), r.line, r.col);
      if (evalPredStatus(goal, facts, null, 0) != PRED_TRUE) {
        summary.inferredRequires.addUnique(exprToStringView(goal));
      }
    }
  } else if (k == NodeKind.Index) {
    let arr = expr.left;
    let idx = expr.right;
    if (arr != null && arr.kind == NodeKind.Ident && idx != null && idx.kind == NodeKind.Ident) {
      if (isParamOfFn(fn, arr.nameView()) != null && isParamOfFn(fn, idx.nameView()) != null) {
        let goal = makeIndexBoundsCond(arr.nameView(), idx.nameView(), expr.line, expr.col);
        if (evalPredStatus(goal, facts, null, 0) != PRED_TRUE) {
          summary.inferredRequires.addUnique(exprToStringView(goal));
        }
      }
    }
  } else if (k == NodeKind.Member) {
    let base = expr.left;
    if (base != null && base.kind == NodeKind.Ident) {
      let p = isParamOfFn(fn, base.nameView());
      if (p != null && isNullableParamNode(p)) {
        let goal = makeNonNullCond(base.nameView(), base.line, base.col);
        if (evalPredStatus(goal, facts, null, 0) != PRED_TRUE) {
          summary.inferredRequires.addUnique(exprToStringView(goal));
        }
      }
    }
  } else if (k == NodeKind.Assign) {
    let lhs = expr.left;
    if (lhs != null) {
      let lBase = lhs.left;
      if (lhs.kind == NodeKind.Member && lBase != null && lBase.kind == NodeKind.Ident &&
          lBase.hasName(String.fromCString("this" as usize))) {
        summary.modifies.addUnique(exprToStringView(lhs));
        summary.pureFrame = false;
      } else if (lhs.kind == NodeKind.Ident && isGlobalVarName(prog, lhs.namePtr, lhs.nameLen)) {
        summary.modifies.addUnique(lhs.nameView());
        summary.pureFrame = false;
      }
    }
  } else if (k == NodeKind.Unary && (expr.op == TK_PLUSPLUS || expr.op == TK_MINUSMINUS)) {
    let lhs = expr.left;
    if (lhs != null) {
      let lBase = lhs.left;
      if (lhs.kind == NodeKind.Member && lBase != null && lBase.kind == NodeKind.Ident &&
          lBase.hasName(String.fromCString("this" as usize))) {
        summary.modifies.addUnique(exprToStringView(lhs));
        summary.pureFrame = false;
      } else if (lhs.kind == NodeKind.Ident && isGlobalVarName(prog, lhs.namePtr, lhs.nameLen)) {
        summary.modifies.addUnique(lhs.nameView());
        summary.pureFrame = false;
      }
    }
  }
  inferFromExpr(expr.left, fn, prog, facts, summary, depth + 1);
  inferFromExpr(expr.right, fn, prog, facts, summary, depth + 1);
  inferFromExpr(expr.extra, fn, prog, facts, summary, depth + 1);
  let ch = expr.firstChild;
  while (ch != null) {
    inferFromExpr(ch, fn, prog, facts, summary, depth + 1);
    ch = ch.next;
  }
}

class ReturnCheckState {
  sawReturn: bool;
  allNonNeg: bool;
  constructor() {
    this.sawReturn = false;
    this.allNonNeg = true;
  }
}

function isNonNegExpr(e: AstNode?, facts: FactEntry?): bool {
  if (e == null) return false;
  if (e.kind == NodeKind.Int) return e.intVal >= 0;
  if (e.kind == NodeKind.Member && e.hasName(String.fromCString("len" as usize))) return true;
  if (e.kind == NodeKind.Ident) {
    let z = newNode(NodeKind.Int, e.line, e.col);
    z.intVal = 0;
    let cmp = newNode(NodeKind.Binary, e.line, e.col);
    cmp.op = TK_GTE;
    cmp.left = e;
    cmp.right = z;
    return evalPredStatus(cmp, facts, null, 0) == PRED_TRUE;
  }
  return false;
}

function collectContractStrings(c: AstNode, target: StrList): void {
  if (c.intVal == 0) {
    if (c.left != null) target.addUnique(exprToStringView(c.left));
    return;
  }
  let blk = c.left;
  if (blk != null && blk.kind == NodeKind.Block) {
    let it = blk.firstChild;
    while (it != null) {
      if (it.kind == NodeKind.ExprStmt && it.left != null) {
        target.addUnique(exprToStringView(it.left));
      }
      it = it.next;
    }
  }
}

function inferFromStmt(
  stmt: AstNode?,
  fn: AstNode,
  prog: AstNode,
  facts: FactEntry?,
  summary: FnContractSummary,
  retState: ReturnCheckState,
  depth: i32
): FactEntry? {
  if (stmt == null || depth > 64) return facts;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return facts;
  if (k == NodeKind.Contract) {
    if (stmt.op == CONTRACT_REQUIRE) {
      collectContractStrings(stmt, summary.requires);
      if (stmt.intVal == 0 && stmt.left != null) {
        return pushConjunctFacts(stmt.left, false, facts);
      }
    } else if (stmt.op == CONTRACT_ENSURE) {
      collectContractStrings(stmt, summary.ensures);
    }
    return facts;
  }
  if (k == NodeKind.Block) {
    let curFacts = facts;
    let c = stmt.firstChild;
    while (c != null) {
      curFacts = inferFromStmt(c, fn, prog, curFacts, summary, retState, depth + 1);
      c = c.next;
    }
    return facts;
  }
  if (k == NodeKind.If) {
    inferFromExpr(stmt.left, fn, prog, facts, summary, 0);
    let thenFacts = pushConjunctFacts(stmt.left, false, facts);
    inferFromStmt(stmt.right, fn, prog, thenFacts, summary, retState, depth + 1);
    if (stmt.extra != null) {
      let elseFacts = pushConjunctFacts(stmt.left, true, facts);
      inferFromStmt(stmt.extra, fn, prog, elseFacts, summary, retState, depth + 1);
    }
    return facts;
  }
  if (k == NodeKind.While || k == NodeKind.ForIn) {
    inferFromExpr(stmt.left, fn, prog, facts, summary, 0);
    inferFromExpr(stmt.right, fn, prog, facts, summary, 0);
    if (stmt.right != null && k == NodeKind.While) {
      let bodyFacts = pushConjunctFacts(stmt.left, false, facts);
      inferFromStmt(stmt.right, fn, prog, bodyFacts, summary, retState, depth + 1);
    }
    return facts;
  }
  if (k == NodeKind.For) {
    inferFromStmt(stmt.extra, fn, prog, facts, summary, retState, depth + 1);
    inferFromExpr(stmt.left, fn, prog, facts, summary, 0);
    inferFromExpr(stmt.right, fn, prog, facts, summary, 0);
    inferFromStmt(stmt.firstChild, fn, prog, facts, summary, retState, depth + 1);
    return facts;
  }
  if (k == NodeKind.Return) {
    if (stmt.left != null) {
      retState.sawReturn = true;
      inferFromExpr(stmt.left, fn, prog, facts, summary, 0);
      if (!isNonNegExpr(stmt.left, facts)) retState.allNonNeg = false;
    }
    return facts;
  }
  if (k == NodeKind.Let) {
    inferFromExpr(stmt.right, fn, prog, facts, summary, 0);
    return facts;
  }
  if (k == NodeKind.ExprStmt) {
    inferFromExpr(stmt.left, fn, prog, facts, summary, 0);
    let mutated = new StrList();
    collectAssignedVars(stmt.left, mutated, 0);
    let mc = mutated.head;
    let curFacts = facts;
    while (mc != null) {
      curFacts = filterFactsWithoutVar(curFacts, mc.text);
      mc = mc.next;
    }
    return curFacts;
  }
  return facts;
}

function buildEntityIntervalEnv(ent: AstNode): IntervalEnv? {
  let env: IntervalEnv? = null;
  let ch = ent.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.Prop && ch.right != null && ch.nameLen > 0) {
      let iv = evalExprInterval(ch.right, env, null, 0);
      if (iv != null && !ivIsEmpty(iv)) {
        env = ivEnvBind(env, ch.nameView(), iv);
      }
    }
    ch = ch.next;
  }
  return env;
}

function inferEntityEquationPreconditions(ent: AstNode, summary: FnContractSummary): void {
  let ivEnv = buildEntityIntervalEnv(ent);
  let ch = ent.firstChild;
  while (ch != null) {
    if (ch.kind == NodeKind.SymBlock) {
      let bn = ch.nameView();
      if (bn.equals(String.fromCString("equation" as usize)) ||
          bn.equals(String.fromCString("constraint" as usize))) {
        inferDivNonZeroInSym(ch.firstChild, summary, ivEnv, 0);
      }
    }
    ch = ch.next;
  }
}

function inferDivNonZeroInSym(node: AstNode?, summary: FnContractSummary, ivEnv: IntervalEnv?, depth: i32): void {
  let cur = node;
  while (cur != null && depth < 64) {
    if (cur.kind == NodeKind.Binary && (cur.op == TK_SLASH || cur.op == TK_PERCENT)) {
      let r = cur.right;
      if (r != null) {
        let denIv = evalExprInterval(r, ivEnv, null, 0);
        if (denIv != null && ivIsZero(denIv)) {
          if (gVerifyMode != VERIFY_MODE_OFF) {
            diagErrorAtFileId(cur.fileId, cur.line, cur.col, "division by zero in entity equation/constraint");
            let divName = exprVarKey(r);
            let divCx = synthesizeIntervalViolation(divName, denIv, true, 0.0);
            if (divCx != null && !divCx.isEmpty()) {
              attachCounterexampleHelp(divCx);
              summary.counterexamples.addUnique(divCx.toJson());
            }
          }
        } else if (denIv != null && !ivContainsZero(denIv)) {
          // Statically proven non-zero via interval enclosure: no inferred require needed.
        } else if (r.kind == NodeKind.Ident) {
          let goal = makeNonZeroCond(r.nameView(), r.line, r.col);
          summary.inferredRequires.addUnique(exprToStringView(goal));
        }
      }
    }
    if (cur.left != null) inferDivNonZeroInSym(cur.left, summary, ivEnv, depth + 1);
    if (cur.right != null) inferDivNonZeroInSym(cur.right, summary, ivEnv, depth + 1);
    if (cur.firstChild != null) inferDivNonZeroInSym(cur.firstChild, summary, ivEnv, depth + 1);
    cur = cur.next;
  }
}

// ---------- Call-Site Static Discharge & Violation Checking ----------

function collectSingleExprRequires(fn: AstNode): ContractList {
  let out = new ContractList();
  let tc = fn.typeNode;
  while (tc != null) {
    if (tc.kind == NodeKind.Contract && tc.op == CONTRACT_REQUIRE) {
      if (tc.intVal == 0 && tc.left != null) {
        let cp = newNode(NodeKind.Contract, tc.line, tc.col);
        cp.left = tc.left;
        out.push(cp);
      } else if (tc.intVal == 1 && tc.left != null && tc.left.kind == NodeKind.Block) {
        let it = tc.left.firstChild;
        while (it != null) {
          if (it.kind == NodeKind.ExprStmt && it.left != null) {
            let cp = newNode(NodeKind.Contract, it.line, it.col);
            cp.left = it.left;
            out.push(cp);
          }
          it = it.next;
        }
      }
    }
    tc = tc.next;
  }
  let body = fn.right;
  if (body != null && body.kind == NodeKind.Block) {
    let st = body.firstChild;
    while (st != null) {
      if (st.kind == NodeKind.Contract && st.op == CONTRACT_REQUIRE) {
        if (st.intVal == 0 && st.left != null) {
          let cp = newNode(NodeKind.Contract, st.line, st.col);
          cp.left = st.left;
          out.push(cp);
        } else if (st.intVal == 1 && st.left != null && st.left.kind == NodeKind.Block) {
          let it = st.left.firstChild;
          while (it != null) {
            if (it.kind == NodeKind.ExprStmt && it.left != null) {
              let cp = newNode(NodeKind.Contract, it.line, it.col);
              cp.left = it.left;
              out.push(cp);
            }
            it = it.next;
          }
        }
      }
      st = st.next;
    }
  }
  return out;
}

function substCallArgsIntoExpr(expr: AstNode, params: AstNode?, args: AstNode?, depth: i32): AstNode? {
  if (depth > 32) return cloneAstTree(expr, 0);
  if (expr.kind == NodeKind.Ident) {
    let p = params;
    let a = args;
    while (p != null && a != null) {
      if (expr.hasName(p.nameView())) {
        return cloneAstTree(a, 0);
      }
      p = p.next;
      a = a.next;
    }
    return cloneAstTree(expr, 0);
  }
  let res = newNode(expr.kind, expr.line, expr.col);
  res.op = expr.op;
  res.intVal = expr.intVal;
  res.intVal64 = expr.intVal64;
  res.namePtr = expr.namePtr;
  res.nameLen = expr.nameLen;
  if (expr.typeNode != null) res.typeNode = cloneAstTree(expr.typeNode, depth + 1);
  if (expr.left != null) res.left = substCallArgsIntoExpr(expr.left, params, args, depth + 1);
  if (expr.right != null) res.right = substCallArgsIntoExpr(expr.right, params, args, depth + 1);
  if (expr.extra != null) res.extra = substCallArgsIntoExpr(expr.extra, params, args, depth + 1);
  let ch = expr.firstChild;
  let tail: AstNode? = null;
  while (ch != null) {
    let sub = substCallArgsIntoExpr(ch, params, args, depth + 1);
    if (sub != null) {
      sub.next = null;
      if (tail == null) res.firstChild = sub;
      else tail.next = sub;
      tail = sub;
    }
    ch = ch.next;
  }
  return res;
}

function checkSingleCallSite(
  call: AstNode,
  caller: AstNode,
  prog: AstNode,
  env: CheckEnv
): void {
  let cal = call.left;
  if (cal == null || cal.kind != NodeKind.Ident) return;
  let callee = findFnByName(prog, cal.nameView());
  if (callee == null) return;
  let reqs = collectSingleExprRequires(callee);
  if (reqs.head == null) return;
  let pCount = countParams(callee.firstChild);
  let aCount = countParams(call.firstChild);
  if (pCount != aCount) return;

  let strict = gVerifyMode == VERIFY_MODE_STRICT || isVerifiedFn(caller) || isVerifiedFn(callee);
  let rc = reqs.head;
  while (rc != null) {
    let reqExpr = rc.left;
    if (reqExpr != null) {
      let subst = substCallArgsIntoExpr(reqExpr, callee.firstChild, call.firstChild, 0);
      let status = evalPredInEnv(subst, env);
      if (status == PRED_FALSE) {
        let mb = new ByteBuffer(128);
        mb.writeString("contract precondition violated in call to '" as u8*);
        mb.writeView(callee.nameView());
        mb.writeByte('\'' as u8);
        diagErrorAtFileId(call.fileId, call.line, call.col, mb.toView());
        let cx = synthesizeCounterexampleForExpr(
          subst,
          env.oct,
          env.iv,
          exprMayBeFloat(subst, env, 0),
          String.fromCString("contract" as usize)
        );
        attachAndRecordCounterexample(cx);
      } else if (status == PRED_UNKNOWN && strict) {
        let mb = new ByteBuffer(128);
        mb.writeString("cannot statically prove precondition for call to '" as u8*);
        mb.writeView(callee.nameView());
        mb.writeByte('\'' as u8);
        if (gLastCounterexampleLen > 0) {
          mb.writeString(" (counterexample: " as u8*);
          mb.writeView(String.new(gLastCounterexamplePtr, gLastCounterexampleLen));
          mb.writeByte(')' as u8);
        }
        diagErrorAtFileId(call.fileId, call.line, call.col, mb.toView());
        let cx = gLastCounterexampleModel;
        if (cx == null || cx.isEmpty()) {
          cx = synthesizeCounterexampleForExpr(
            subst,
            env.oct,
            env.iv,
            exprMayBeFloat(subst, env, 0),
            String.fromCString("lra" as usize)
          );
        }
        attachAndRecordCounterexample(cx);
      }
    }
    rc = rc.next;
  }
}

function checkMathDomainNanFreedom(call: AstNode, caller: AstNode, env: CheckEnv): void {
  if (gVerifyMode != VERIFY_MODE_STRICT && !isVerifiedFn(caller)) return;
  let cal = call.left;
  let arg = call.firstChild;
  if (cal == null || arg == null) return;
  if (cal.kind != NodeKind.Ident && cal.kind != NodeKind.Member) return;
  let nm = cal.nameView();
  let isSqrt = nm.equals(String.fromCString("sqrt" as usize)) || nm.endsWith(String.fromCString("_sqrt" as usize));
  let isLog = nm.equals(String.fromCString("log" as usize)) || nm.endsWith(String.fromCString("_log" as usize));
  let isAsin = nm.equals(String.fromCString("asin" as usize)) ||
    nm.equals(String.fromCString("acos" as usize)) ||
    nm.endsWith(String.fromCString("_asin" as usize)) ||
    nm.endsWith(String.fromCString("_acos" as usize));
  if (!isSqrt && !isLog && !isAsin) return;
  let iv = evalExprInterval(arg, env.iv, env.consts, 0);
  if (iv == null || ivIsEmpty(iv)) return;
  if (isSqrt && (iv.hi < 0.0 || (iv.lo < 0.0 && iv.lo > -1.0e300))) {
    diagErrorAtFileId(call.fileId, call.line, call.col, "domain violation: 'sqrt' argument may be negative (produces NaN)");
    attachAndRecordCounterexample(synthesizeIntervalViolation(exprVarKey(arg), iv, true, -1.0));
  } else if (isLog && (iv.hi <= 0.0 || (iv.lo <= 0.0 && iv.lo > -1.0e300))) {
    diagErrorAtFileId(call.fileId, call.line, call.col, "domain violation: 'log' argument may be non-positive (produces NaN/Inf)");
    attachAndRecordCounterexample(synthesizeIntervalViolation(exprVarKey(arg), iv, true, 0.0));
  } else if (isAsin && (iv.hi < -1.0 || iv.lo > 1.0 || (iv.lo < -1.0 && iv.lo > -1.0e300) || (iv.hi > 1.0 && iv.hi < 1.0e300))) {
    diagErrorAtFileId(call.fileId, call.line, call.col, "domain violation: 'asin'/'acos' argument may be outside [-1, 1] (produces NaN)");
    if (iv.lo < -1.0 && iv.lo > -1.0e300) {
      attachAndRecordCounterexample(synthesizeIntervalViolation(exprVarKey(arg), iv, true, -2.0));
    } else {
      attachAndRecordCounterexample(synthesizeIntervalViolation(exprVarKey(arg), iv, false, 2.0));
    }
  }
}

function evalIntBoundsI64(e: AstNode?, env: CheckEnv, loOut: i64*, hiOut: i64*, exactOut: bool*): bool {
  if (e == null) return false;
  if (e.kind == NodeKind.Int) {
    let v = e.intVal as i64;
    unsafe { loOut[0] = v;
    hiOut[0] = v;
    exactOut[0] = true; }
    return true;
  }
  if (e.kind == NodeKind.Ident) {
    let nm = e.nameView();
    let ce = findConstInt(env.consts, nm);
    if (ce != null) {
      unsafe { loOut[0] = ce.val;
      hiOut[0] = ce.val;
      exactOut[0] = true; }
      return true;
    }
    let idx = env.oct.findVar(nm);
    if (idx >= 0) {
      let lb = env.oct.lowerBound(idx);
      let ub = env.oct.upperBound(idx);
      if (lb > -OCT_INF / 2 || ub < OCT_INF / 2) {
        let min32: i64 = -2147483648 as i64;
        let max32: i64 = 2147483647 as i64;
        let hasLo = lb > -OCT_INF / 2;
        let hasHi = ub < OCT_INF / 2;
        unsafe { if (hasLo) loOut[0] = lb as i64;
        else loOut[0] = min32;
        if (hasHi) hiOut[0] = ub as i64;
        else hiOut[0] = max32;
        exactOut[0] = hasLo && hasHi; }
        return true;
      }
    }
    let iv = ivEnvLookup(env.iv, nm);
    if (iv != null && !ivIsEmpty(iv) && (iv.lo >= -1.0e15 || iv.hi <= 1.0e15)) {
      let min32: i64 = -2147483648 as i64;
      let max32: i64 = 2147483647 as i64;
      let hasLo = iv.lo >= -2147483648.0 && iv.lo <= 2147483647.0;
      let hasHi = iv.hi >= -2147483648.0 && iv.hi <= 2147483647.0;
      unsafe { if (hasLo) loOut[0] = iv.lo as i64;
      else loOut[0] = min32;
      if (hasHi) hiOut[0] = iv.hi as i64;
      else hiOut[0] = max32;
      exactOut[0] = hasLo && hasHi; }
      return true;
    }
  }
  return false;
}

function checkVerifiedIntOverflow(expr: AstNode, caller: AstNode, env: CheckEnv): void {
  if (gVerifyMode != VERIFY_MODE_STRICT && !isVerifiedFn(caller)) return;
  if (expr.kind != NodeKind.Binary) return;
  let op = expr.op;
  if (op != TK_PLUS && op != TK_MINUS && op != TK_STAR) return;
  unsafe { let lLo = alloc(8 as usize) as i64*;
  let lHi = alloc(8 as usize) as i64*;
  let rLo = alloc(8 as usize) as i64*;
  let rHi = alloc(8 as usize) as i64*;
  let lExact = alloc(1 as usize) as bool*;
  let rExact = alloc(1 as usize) as bool*;
  if (!evalIntBoundsI64(expr.left, env, lLo, lHi, lExact) || !evalIntBoundsI64(expr.right, env, rLo, rHi, rExact)) return;
  let resLo: i64 = 0;
  let resHi: i64 = 0;
  if (op == TK_PLUS) {
    resLo = lLo[0] + rLo[0];
    resHi = lHi[0] + rHi[0];
  } else if (op == TK_MINUS) {
    resLo = lLo[0] - rHi[0];
    resHi = lHi[0] - rLo[0];
  } else {
    let p1 = lLo[0] * rLo[0];
    let p2 = lLo[0] * rHi[0];
    let p3 = lHi[0] * rLo[0];
    let p4 = lHi[0] * rHi[0];
    resLo = p1;
    if (p2 < resLo) resLo = p2;
    if (p3 < resLo) resLo = p3;
    if (p4 < resLo) resLo = p4;
    resHi = p1;
    if (p2 > resHi) resHi = p2;
    if (p3 > resHi) resHi = p3;
    if (p4 > resHi) resHi = p4;
  }
  // Provable definite overflow, or possible overflow when both operands have explicit finite two-sided bounds.
  let definite = resLo > 2147483647 || resHi < -2147483648;
  let possible = lExact[0] && rExact[0] && (resHi > 2147483647 || resLo < -2147483648);
  if (definite || possible) {
    diagErrorAtFileId(expr.fileId, expr.line, expr.col, "signed i32 overflow in '@verified' expression");
    let ovCx = new CounterexampleModel();
    ovCx.setSolver(String.fromCString("interval" as usize));
    let lk = exprVarKey(expr.left);
    let rk = exprVarKey(expr.right);
    if (resHi > 2147483647) {
      if (lk.len > 0) ovCx.setInt(lk, lHi[0]);
      if (rk.len > 0) {
        if (op == TK_MINUS) ovCx.setInt(rk, rLo[0]);
        else ovCx.setInt(rk, rHi[0]);
      }
    } else {
      if (lk.len > 0) ovCx.setInt(lk, lLo[0]);
      if (rk.len > 0) {
        if (op == TK_MINUS) ovCx.setInt(rk, rHi[0]);
        else ovCx.setInt(rk, rLo[0]);
      }
    }
    attachAndRecordCounterexample(ovCx);
  } }
}

function checkCallsInExpr(
  expr: AstNode?,
  caller: AstNode,
  prog: AstNode,
  env: CheckEnv,
  depth: i32
): void {
  if (expr == null || depth > 64) return;
  if (expr.kind == NodeKind.Lambda) return;
  if (expr.kind == NodeKind.Call) {
    checkSingleCallSite(expr, caller, prog, env);
    checkMathDomainNanFreedom(expr, caller, env);
  } else if (expr.kind == NodeKind.Binary) {
    checkVerifiedIntOverflow(expr, caller, env);
  }
  checkCallsInExpr(expr.left, caller, prog, env, depth + 1);
  checkCallsInExpr(expr.right, caller, prog, env, depth + 1);
  checkCallsInExpr(expr.extra, caller, prog, env, depth + 1);
  let ch = expr.firstChild;
  while (ch != null) {
    checkCallsInExpr(ch, caller, prog, env, depth + 1);
    ch = ch.next;
  }
}

function invalidateConstsInStmt(stmt: AstNode?, consts: ConstIntEntry?): ConstIntEntry? {
  if (stmt == null) return consts;
  let sl = stmt.left;
  if (stmt.kind == NodeKind.Assign && sl != null && sl.kind == NodeKind.Ident) {
    return new ConstIntEntry(sl.nameView(), 0, false, consts);
  }
  if (stmt.kind == NodeKind.Unary && (stmt.op == TK_PLUSPLUS || stmt.op == TK_MINUSMINUS) &&
      sl != null && sl.kind == NodeKind.Ident) {
    return new ConstIntEntry(sl.nameView(), 0, false, consts);
  }
  return consts;
}

class CheckEnv {
  facts: FactEntry?;
  consts: ConstIntEntry?;
  oct: Octagon;
  iv: IntervalEnv?;
  euf: EufContext;
  floatVars: StrList;
  inLoop: bool;

  constructor(facts: FactEntry?, consts: ConstIntEntry?, oct: Octagon, iv: IntervalEnv?, euf: EufContext) {
    this.facts = facts;
    this.consts = consts;
    this.oct = oct;
    this.iv = iv;
    this.euf = euf;
    this.floatVars = new StrList();
    this.inLoop = false;
  }
}

function isFloatTypeNode(ty: AstNode?): bool {
  if (ty == null || ty.kind != NodeKind.TypeNamed) return false;
  let nm = ty.nameView();
  return nm.equals(String.fromCString("f64" as usize)) ||
    nm.equals(String.fromCString("f32" as usize));
}

function exprMayBeFloat(expr: AstNode?, env: CheckEnv, depth: i32): bool {
  if (expr == null || depth > 24) return false;
  if (isQtyCall(expr)) return true;
  let k = expr.kind;
  if (k == NodeKind.Float) return true;
  if (k == NodeKind.Ident) return env.floatVars.contains(expr.nameView());
  if (k == NodeKind.Cast) return isUnitOrFloatTypeNode(expr.typeNode);
  if (k == NodeKind.Unary) return exprMayBeFloat(expr.left, env, depth + 1);
  if (k == NodeKind.Binary) {
    return exprMayBeFloat(expr.left, env, depth + 1) || exprMayBeFloat(expr.right, env, depth + 1);
  }
  if (k == NodeKind.Ternary) {
    return exprMayBeFloat(expr.right, env, depth + 1) || exprMayBeFloat(expr.extra, env, depth + 1);
  }
  return false;
}

function cloneStrList(src: StrList): StrList {
  let out = new StrList();
  let cur = src.head;
  while (cur != null) {
    out.addUnique(cur.text);
    cur = cur.next;
  }
  return out;
}

function collectDeclaredLetVars(blk: AstNode, out: StrList): void {
  let c = blk.firstChild;
  while (c != null) {
    if (c.kind == NodeKind.Let && c.nameLen > 0) {
      out.addUnique(c.nameView());
    }
    c = c.next;
  }
}

function stmtHasBreak(s: AstNode?, depth: i32): bool {
  if (s == null || depth > 48) return false;
  let k = s.kind;
  if (k == NodeKind.Break) return true;
  if (k == NodeKind.While || k == NodeKind.For || k == NodeKind.ForIn || k == NodeKind.Match || k == NodeKind.Lambda) {
    return false;
  }
  if (stmtHasBreak(s.left, depth + 1)) return true;
  if (stmtHasBreak(s.right, depth + 1)) return true;
  if (stmtHasBreak(s.extra, depth + 1)) return true;
  let ch = s.firstChild;
  while (ch != null) {
    if (stmtHasBreak(ch, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function recordDischargedCert(expr: AstNode?, kind: i32): void {
  if (expr == null) return;
  let fnSv = String.new(gCurrentCheckFnNamePtr, gCurrentCheckFnNameLen);
  let goalSv = exprToStringView(expr);
  let cert = new ProofCert(kind, fnSv, goalSv, expr.fileId, expr.line, expr.col, true);
  if (kind == CERT_FARKAS) {
    cert.farkasTerms = gLastFarkasTerms;
    cert.farkasRhs = gLastFarkasRhs;
    cert.octHypI = gLastOctHypI;
    cert.octHypJ = gLastOctHypJ;
    cert.octHypC = gLastOctHypC;
    cert.octHypCount = gLastOctHypCount;
    cert.octNumVars = gLastOctNumVars;
    cert.octSlack = gLastOctSlack;
  } else if (kind == CERT_INTERVAL) {
    cert.ivLo = gLastIvLo;
    cert.ivHi = gLastIvHi;
    cert.ivOp = gLastIvOp;
    cert.ivLLo = gLastIvLLo;
    cert.ivLHi = gLastIvLHi;
    cert.ivRLo = gLastIvRLo;
    cert.ivRHi = gLastIvRHi;
  } else if (kind == CERT_LRA) {
    cert.lraCert = gLastLraCert;
  } else if (kind == CERT_EUF) {
    cert.eufCert = gLastEufCert;
  }
  recordProofCert(cert);
}

function buildEufCertFromContext(ctx: EufContext, lhsExpr: AstNode?, rhsExpr: AstNode?): EufCertData? {
  let lhsId = ctx.internExpr(lhsExpr, 0);
  let rhsId = ctx.internExpr(rhsExpr, 0);
  if (lhsId < 0 || rhsId < 0 || ctx.count <= 0) return null;
  let chain = ctx.proveEquality(lhsId, rhsId);
  if (chain == null) return null;

  let tc = ctx.count;
  let rawCount: i32 = 0;
  let maxId: i32 = 0;
  let scan: EufProofStep? = chain;
  while (scan != null) {
    if (scan.id < 0 || rawCount >= 512) return null;
    if (scan.id > maxId) maxId = scan.id;
    rawCount += 1;
    scan = scan.next;
  }
  if (rawCount <= 0) return null;

  unsafe {
    let tKind = alloc((tc * 4) as usize) as i32*;
    let tSym = alloc((tc * 4) as usize) as i32*;
    let tArgOff = alloc(((tc + 1) * 4) as usize) as i32*;
    let tArgsCap = tc * 2 + 1;
    let tArgs = alloc((tArgsCap * 4) as usize) as i32*;
    let argCur: i32 = 0;
    let nextFnSym: i32 = 0;
    tArgOff[0] = 0;

    let ti: i32 = 0;
    while (ti < tc) {
      let ck = ctx.kind[ti];
      // EufContext: 1=TERM_IDENT, 2=TERM_INT, 3=TERM_MEMBER, 4=TERM_INDEX, 5=TERM_CALL
      if (ck == 1 || ck == 2) {
        tKind[ti] = EUF_TERM_VAR;
        tSym[ti] = ti;
      } else {
        tKind[ti] = EUF_TERM_APP;
        let hasA0 = ctx.arg0[ti] >= 0;
        let hasA1 = ctx.arg1[ti] >= 0;
        let foundSym: i32 = -1;
        let ui: i32 = 0;
        while (ui < ti) {
          if (
            ctx.kind[ui] == ck &&
            (ctx.arg0[ui] >= 0) == hasA0 &&
            (ctx.arg1[ui] >= 0) == hasA1 &&
            ctx.sameName(ui, ctx.namePtr[ti], ctx.nameLen[ti])
          ) {
            foundSym = tSym[ui];
            break;
          }
          ui += 1;
        }
        if (foundSym >= 0) {
          tSym[ti] = foundSym;
        } else {
          tSym[ti] = nextFnSym;
          nextFnSym += 1;
        }
        if (hasA0) {
          tArgs[argCur] = ctx.arg0[ti];
          argCur += 1;
        }
        if (hasA1) {
          tArgs[argCur] = ctx.arg1[ti];
          argCur += 1;
        }
      }
      tArgOff[ti + 1] = argCur;
      ti += 1;
    }

    let hc = ctx.hypCount;
    let hAlloc = hc if hc > 0 else 1;
    let hLhs = alloc((hAlloc * 4) as usize) as i32*;
    let hRhs = alloc((hAlloc * 4) as usize) as i32*;
    let hi: i32 = 0;
    while (hi < hc) {
      hLhs[hi] = ctx.hypA[hi];
      hRhs[hi] = ctx.hypB[hi];
      hi += 1;
    }

    let maxOutSteps = rawCount * 3 + 4;
    let maxCongPrems = rawCount * 2 + 4;
    let sRule = alloc((maxOutSteps * 4) as usize) as i32*;
    let sA = alloc((maxOutSteps * 4) as usize) as i32*;
    let sB = alloc((maxOutSteps * 4) as usize) as i32*;
    let sP1 = alloc((maxOutSteps * 4) as usize) as i32*;
    let sP2 = alloc((maxOutSteps * 4) as usize) as i32*;
    let sCongOff = alloc(((maxOutSteps + 1) * 4) as usize) as i32*;
    let sCongPrems = alloc((maxCongPrems * 4) as usize) as i32*;
    let idToOut = alloc(((maxId + 1) * 4) as usize) as i32*;
    let ii: i32 = 0;
    while (ii <= maxId) {
      idToOut[ii] = -1;
      ii += 1;
    }

    let outCount: i32 = 0;
    let congCur: i32 = 0;
    sCongOff[0] = 0;

    let cur: EufProofStep? = chain;
    while (cur != null) {
      let sk = cur.kind;
      let sl = cur.lhs;
      let sr = cur.rhs;
      let p0 = cur.prem0;
      let p1 = cur.prem1;
      if (sl < 0 || sl >= tc || sr < 0 || sr >= tc) return null;
      if (outCount >= maxOutSteps) return null;

      if (sk == EUF_PROOF_REFL) {
        sRule[outCount] = EUF_STEP_REFL;
        sA[outCount] = sl;
        sB[outCount] = sr;
        sP1[outCount] = -1;
        sP2[outCount] = -1;
        idToOut[cur.id] = outCount;
        outCount += 1;
        sCongOff[outCount] = congCur;
      } else if (sk == EUF_PROOF_HYP) {
        let hid: i32 = -1;
        let hk: i32 = 0;
        while (hk < hc) {
          if (hLhs[hk] == sl && hRhs[hk] == sr) {
            hid = hk;
            break;
          }
          hk += 1;
        }
        if (hid < 0) return null;
        sRule[outCount] = EUF_STEP_HYP;
        sA[outCount] = sl;
        sB[outCount] = sr;
        sP1[outCount] = hid;
        sP2[outCount] = -1;
        idToOut[cur.id] = outCount;
        outCount += 1;
        sCongOff[outCount] = congCur;
      } else if (sk == EUF_PROOF_SYMM) {
        if (p0 < 0 || p0 > maxId || idToOut[p0] < 0) return null;
        sRule[outCount] = EUF_STEP_SYMM;
        sA[outCount] = sl;
        sB[outCount] = sr;
        sP1[outCount] = idToOut[p0];
        sP2[outCount] = -1;
        idToOut[cur.id] = outCount;
        outCount += 1;
        sCongOff[outCount] = congCur;
      } else if (sk == EUF_PROOF_TRANS) {
        if (p0 < 0 || p0 > maxId || p1 < 0 || p1 > maxId || idToOut[p0] < 0 || idToOut[p1] < 0) return null;
        sRule[outCount] = EUF_STEP_TRANS;
        sA[outCount] = sl;
        sB[outCount] = sr;
        sP1[outCount] = idToOut[p0];
        sP2[outCount] = idToOut[p1];
        idToOut[cur.id] = outCount;
        outCount += 1;
        sCongOff[outCount] = congCur;
      } else if (sk == EUF_PROOF_CONG) {
        let la0 = ctx.arg0[sl];
        let ra0 = ctx.arg0[sr];
        let la1 = ctx.arg1[sl];
        let ra1 = ctx.arg1[sr];
        let cp0: i32 = -1;
        let cp1: i32 = -1;
        if (la0 >= 0 || ra0 >= 0) {
          if (la0 < 0 || ra0 < 0) return null;
          if (la0 == ra0) {
            if (outCount >= maxOutSteps) return null;
            sRule[outCount] = EUF_STEP_REFL;
            sA[outCount] = la0;
            sB[outCount] = la0;
            sP1[outCount] = -1;
            sP2[outCount] = -1;
            cp0 = outCount;
            outCount += 1;
            sCongOff[outCount] = congCur;
          } else {
            if (p0 < 0 || p0 > maxId || idToOut[p0] < 0) return null;
            cp0 = idToOut[p0];
          }
        }
        if (la1 >= 0 || ra1 >= 0) {
          if (la1 < 0 || ra1 < 0) return null;
          if (la1 == ra1) {
            if (outCount >= maxOutSteps) return null;
            sRule[outCount] = EUF_STEP_REFL;
            sA[outCount] = la1;
            sB[outCount] = la1;
            sP1[outCount] = -1;
            sP2[outCount] = -1;
            cp1 = outCount;
            outCount += 1;
            sCongOff[outCount] = congCur;
          } else {
            if (p1 < 0 || p1 > maxId || idToOut[p1] < 0) return null;
            cp1 = idToOut[p1];
          }
        }
        if (outCount >= maxOutSteps) return null;
        if (cp0 >= 0) {
          if (congCur >= maxCongPrems) return null;
          sCongPrems[congCur] = cp0;
          congCur += 1;
        }
        if (cp1 >= 0) {
          if (congCur >= maxCongPrems) return null;
          sCongPrems[congCur] = cp1;
          congCur += 1;
        }
        sRule[outCount] = EUF_STEP_CONG;
        sA[outCount] = sl;
        sB[outCount] = sr;
        sP1[outCount] = -1;
        sP2[outCount] = -1;
        idToOut[cur.id] = outCount;
        outCount += 1;
        sCongOff[outCount] = congCur;
      } else {
        return null;
      }
      cur = cur.next;
    }

    let ed = new EufCertData(
      tc, tKind, tSym, tArgOff, tArgs,
      hc, hLhs, hRhs,
      outCount, sRule, sA, sB, sP1, sP2, sCongOff, sCongPrems,
      lhsId, rhsId
    );
    if (!verifyEufCert(ed)) return null;
    return ed;
  }
}

function evalPredInEnv(expr: AstNode?, env: CheckEnv): i32 {
  gLastCounterexamplePtr = 0;
  gLastCounterexampleLen = 0;
  gLastCounterexampleModel = null;
  let st = evalPredStatus(expr, env.facts, env.consts, 0);
  if (st == PRED_TRUE) {
    recordDischargedCert(expr, CERT_DIRECT);
    return st;
  }
  if (st != PRED_UNKNOWN) return st;

  gLastFarkasTerms = null;
  gLastFarkasRhs = 0;
  gLastOctHypCount = 0;
  gLastOctNumVars = 0;
  gLastOctSlack = 0;
  if (!exprMayBeFloat(expr, env, 0)) {
    st = evalOctPredStatus(env.oct, expr, env.consts, 0);
    if (st == PRED_TRUE) {
      recordDischargedCert(expr, CERT_FARKAS);
      return st;
    }
    if (st != PRED_UNKNOWN) return st;
  }

  gLastIvLo = 0.0;
  gLastIvHi = 0.0;
  gLastIvOp = 0;
  st = evalIntervalPredStatus(env.iv, env.consts, expr, 0);
  if (st == PRED_TRUE) {
    recordDischargedCert(expr, CERT_INTERVAL);
    return st;
  }
  if (st != PRED_UNKNOWN) return st;

  if (expr != null && expr.kind == NodeKind.Binary && (expr.op == TK_EQEQ || expr.op == TK_NEQ)) {
    gLastEufCert = null;
    let eufSt = env.euf.evalCmpExpr(expr.op, expr.left, expr.right);
    if (eufSt == 1) {
      if (expr.op == TK_EQEQ) {
        gLastEufCert = buildEufCertFromContext(env.euf, expr.left, expr.right);
      }
      recordDischargedCert(expr, CERT_EUF);
      return PRED_TRUE;
    }
    if (eufSt == -1) return PRED_FALSE;
  }

  st = evalTier2PredStatus(expr, env);
  if (st == PRED_TRUE) {
    recordDischargedCert(expr, CERT_LRA);
  }
  return st;
}

// ---------- Tier 2 Formal Waterfall: LRA Simplex + Bounded DPLL(T) ----------

function evalNumericConstF64(e: AstNode?, consts: ConstIntEntry?, okOut: i32*): f64 {
  unsafe { okOut[0] = 0; }
  if (e == null) return 0.0;
  unsafe { if (e.kind == NodeKind.Int) { okOut[0] = 1; return e.intVal as f64; }
  if (e.kind == NodeKind.Float) { okOut[0] = 1; return e.getFloatVal(); } }
  if (e.kind == NodeKind.Unary && e.op == TK_MINUS) {
    let v = evalNumericConstF64(e.left, consts, okOut);
    return -v;
  }
  if (e.kind == NodeKind.Ident) {
    let ce = findConstInt(consts, e.nameView());
    unsafe { if (ce != null) { okOut[0] = 1; return ce.val as f64; } }
  }
  return 0.0;
}

function parseLinearPoly(
  e: AstNode?,
  tab: LraTableau,
  coeffs: f64*,
  constOut: f64*,
  sign: f64,
  consts: ConstIntEntry?,
  depth: i32
): bool {
  if (e == null || depth > 16) return false;
  if (e.kind == NodeKind.Int) {
    unsafe { constOut[0] = constOut[0] + sign * (e.intVal as f64); }
    return true;
  }
  if (e.kind == NodeKind.Float) {
    unsafe { constOut[0] = constOut[0] + sign * e.getFloatVal(); }
    return true;
  }
  let k = exprVarKey(e);
  if (k.len > 0) {
    let ce = findConstInt(consts, k);
    if (ce != null) {
      unsafe { constOut[0] = constOut[0] + sign * (ce.val as f64); }
      return true;
    }
    let v = tab.internVar(k);
    if (v < 0) return false;
    unsafe { coeffs[v] = coeffs[v] + sign; }
    return true;
  }
  if (e.kind == NodeKind.Unary && e.op == TK_MINUS) {
    return parseLinearPoly(e.left, tab, coeffs, constOut, -sign, consts, depth + 1);
  }
  if (e.kind == NodeKind.Binary) {
    if (e.op == TK_PLUS) {
      return parseLinearPoly(e.left, tab, coeffs, constOut, sign, consts, depth + 1) &&
             parseLinearPoly(e.right, tab, coeffs, constOut, sign, consts, depth + 1);
    }
    if (e.op == TK_MINUS) {
      return parseLinearPoly(e.left, tab, coeffs, constOut, sign, consts, depth + 1) &&
             parseLinearPoly(e.right, tab, coeffs, constOut, -sign, consts, depth + 1);
    }
    if (e.op == TK_STAR) {
      unsafe { let okBox = alloc(4 as usize) as i32*;
      let lk = evalNumericConstF64(e.left, consts, okBox);
      if (okBox[0] != 0) {
        return parseLinearPoly(e.right, tab, coeffs, constOut, sign * lk, consts, depth + 1);
      }
      let rk = evalNumericConstF64(e.right, consts, okBox);
      if (okBox[0] != 0) {
        return parseLinearPoly(e.left, tab, coeffs, constOut, sign * rk, consts, depth + 1);
      } }
    }
  }
  return false;
}

function addAstCmpToLra(tab: LraTableau, op: i32, lNode: AstNode?, rNode: AstNode?, consts: ConstIntEntry?): bool {
  let lraOp: i32 = -1;
  if (op == TK_LTE) lraOp = LRA_OP_LE;
  else if (op == TK_LT) lraOp = LRA_OP_LT;
  else if (op == TK_GTE) lraOp = LRA_OP_GE;
  else if (op == TK_GT) lraOp = LRA_OP_GT;
  else if (op == TK_EQEQ) lraOp = LRA_OP_EQ;
  else return true;

  unsafe { let coeffs = alloc((LRA_MAX_USER_VARS * 8) as usize) as f64*;
  let i: i32 = 0;
  while (i < LRA_MAX_USER_VARS) {
    coeffs[i] = 0.0;
    i += 1;
  }
  let cBox = alloc(8 as usize) as f64*;
  cBox[0] = 0.0;
  if (!parseLinearPoly(lNode, tab, coeffs, cBox, 1.0, consts, 0)) return true;
  if (!parseLinearPoly(rNode, tab, coeffs, cBox, -1.0, consts, 0)) return true;
  return tab.addConstraint(coeffs, tab.userCount, lraOp, -cBox[0]); }
}

function assertClauseInLra(tab: LraTableau, expr: AstNode?, negated: bool, consts: ConstIntEntry?, depth: i32): bool {
  if (expr == null || depth > 20) return true;
  if (expr.kind == NodeKind.Bool) {
    let val = (expr.intVal != 0);
    if (negated) val = !val;
    if (!val) {
      tab.unsat = true;
      return false;
    }
    return true;
  }
  if (expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    return assertClauseInLra(tab, expr.left, !negated, consts, depth + 1);
  }
  if (expr.kind == NodeKind.Binary) {
    if (!negated && expr.op == TK_ANDAND) {
      if (!assertClauseInLra(tab, expr.left, false, consts, depth + 1)) return false;
      return assertClauseInLra(tab, expr.right, false, consts, depth + 1);
    }
    if (negated && expr.op == TK_OROR) {
      if (!assertClauseInLra(tab, expr.left, true, consts, depth + 1)) return false;
      return assertClauseInLra(tab, expr.right, true, consts, depth + 1);
    }
    let op = negateCmpOp(expr.op) if negated else expr.op;
    if (op >= 0 && op != TK_NEQ) {
      return addAstCmpToLra(tab, op, expr.left, expr.right, consts);
    }
  }
  return true;
}

function seedLraFromOctagon(tab: LraTableau, oct: Octagon): bool {
  let halfInf = OCT_INF / 2;
  unsafe { let coeffs = alloc((LRA_MAX_USER_VARS * 8) as usize) as f64*;
  let n = tab.userCount;
  let i: i32 = 0;
  while (i < n) {
    let nm = String.new(tab.varPtrs[i], tab.varLens[i] as isize);
    let oi = oct.findVar(nm);
    if (oi >= 0) {
      let lo = oct.lowerBound(oi);
      if (lo > -halfInf) {
        if (!tab.tightenLo(i, lo as f64, 0.0)) return false;
      }
      let hi = oct.upperBound(oi);
      if (hi < halfInf) {
        if (!tab.tightenHi(i, hi as f64, 0.0)) return false;
      }
      let j: i32 = 0;
      while (j < n) {
        if (i != j) {
          let nmj = String.new(tab.varPtrs[j], tab.varLens[j] as isize);
          let oj = oct.findVar(nmj);
          if (oj >= 0) {
            // x_i - x_j <= oct[2*oj, 2*oi]
            let diff = oct.get(oj * 2, oi * 2);
            if (diff < halfInf) {
              let k: i32 = 0;
              while (k < n) { coeffs[k] = 0.0; k += 1; }
              coeffs[i] = 1.0;
              coeffs[j] = -1.0;
              if (!tab.addConstraint(coeffs, n, LRA_OP_LE, diff as f64)) return false;
            }
          }
        }
        j += 1;
      }
    }
    i += 1;
  } }
  return true;
}

function replaceClause(
  head: FactEntry?,
  target: FactEntry,
  newExpr: AstNode,
  newNeg: bool
): FactEntry? {
  let out: FactEntry? = null;
  let cur = head;
  while (cur != null) {
    if (cur == target) {
      out = new FactEntry(newExpr, newNeg, out);
    } else {
      out = new FactEntry(cur.expr, cur.negated, out);
    }
    cur = cur.next;
  }
  return out;
}

function replaceClauseWithCmp(
  head: FactEntry?,
  target: FactEntry,
  op: i32,
  lhs: AstNode,
  rhs: AstNode
): FactEntry? {
  let cmp = newNode(NodeKind.Binary, target.expr.line, target.expr.col);
  cmp.op = op;
  cmp.left = lhs;
  cmp.right = rhs;
  return replaceClause(head, target, cmp, false);
}

function tryExactIntFromF64(x: f64, out: i64*): bool {
  if (x != x || x > 1.0e9 || x < -1.0e9) return false;
  let r: i64 = ((x + 0.5) as i64) if x >= 0.0 else ((x - 0.5) as i64);
  let diff = x - (r as f64);
  if (diff < 0.0) diff = -diff;
  if (diff > 1.0e-7) return false;
  unsafe { out[0] = r; }
  return true;
}

function tryCeilIntFromF64(x: f64, isStrict: bool, out: i64*): bool {
  if (x != x || x > 1.0e9 || x < -1.0e9) return false;
  let r: i64 = x as i64;
  let diff = x - (r as f64);
  if (diff > 1.0e-7) r += 1 as i64;
  else if (diff >= -1.0e-7 && diff <= 1.0e-7 && isStrict) r += 1 as i64;
  unsafe { out[0] = r; }
  return true;
}

function tryFloorIntFromF64(x: f64, isStrict: bool, out: i64*): bool {
  if (x != x || x > 1.0e9 || x < -1.0e9) return false;
  let r: i64 = x as i64;
  let diff = x - (r as f64);
  if (diff < -1.0e-7) r -= 1 as i64;
  else if (diff >= -1.0e-7 && diff <= 1.0e-7 && isStrict) r -= 1 as i64;
  unsafe { out[0] = r; }
  return true;
}

function tryExactLiaFromLra(tab: LraTableau): bool {
  let nu = tab.userCount;
  if (nu <= 0 || nu > 24) return false;
  let hasFrac = false;
  unsafe { let tmp = alloc(8 as usize) as i64*;
  for (let v = 0; v < nu; v += 1) {
    let vd = tab.valD[v];
    if (vd < -1.0e-9 || vd > 1.0e-9 || !tryExactIntFromF64(tab.valR[v], tmp)) {
      hasFrac = true;
      break;
    }
  }
  if (!hasFrac) return false;

  let ex = acquireSharedExactLra();
  for (let v = 0; v < nu; v += 1) {
    ex.internVar(String.new(tab.varPtrs[v], tab.varLens[v] as isize));
  }
  let cs = alloc((nu as usize) * 8) as i64*;

  // Copy integer user-variable bounds (soundly tightened via ceil/floor over Z).
  for (let v = 0; v < nu; v += 1) {
    for (let z = 0; z < nu; z += 1) cs[z] = 0 as i64;
    cs[v] = 1 as i64;
    if (tab.hasLo[v] != 0) {
      if (!tryCeilIntFromF64(tab.loR[v], tab.loD[v] > 1.0e-9, tmp)) return false;
      if (!ex.addConstraintInt(cs, nu, LRA_OP_GE, tmp[0])) return ex.unsat;
    }
    if (tab.hasHi[v] != 0) {
      if (!tryFloorIntFromF64(tab.hiR[v], tab.hiD[v] < -1.0e-9, tmp)) return false;
      if (!ex.addConstraintInt(cs, nu, LRA_OP_LE, tmp[0])) return ex.unsat;
    }
  }

  // Copy original integer rows using slack variable bounds (s = LRA_MAX_USER_VARS + r).
  for (let r = 0; r < tab.rowCount; r += 1) {
    let rOff = r * 48; // LRA_MAX_VARS
    for (let v = 0; v < nu; v += 1) {
      let cv = tab.origCoeffs[rOff + v];
      if (cv > -1.0e-12 && cv < 1.0e-12) {
        cs[v] = 0 as i64;
      } else {
        if (!tryExactIntFromF64(cv, tmp)) return false;
        cs[v] = tmp[0];
      }
    }
    let s = LRA_MAX_USER_VARS + r;
    if (
      tab.hasLo[s] != 0 && tab.hasHi[s] != 0 &&
      tab.loD[s] > -1.0e-9 && tab.loD[s] < 1.0e-9 &&
      tab.hiD[s] > -1.0e-9 && tab.hiD[s] < 1.0e-9
    ) {
      let loVal = alloc(8 as usize) as i64*;
      let hiVal = alloc(8 as usize) as i64*;
      if (tryExactIntFromF64(tab.loR[s], loVal) && tryExactIntFromF64(tab.hiR[s], hiVal) && loVal[0] == hiVal[0]) {
        if (!ex.addConstraintInt(cs, nu, LRA_OP_EQ, loVal[0])) return ex.unsat;
        continue;
      }
    }
    if (tab.hasLo[s] != 0) {
      if (!tryExactIntFromF64(tab.loR[s], tmp)) return false;
      let op = LRA_OP_GT if tab.loD[s] > 1.0e-9 else LRA_OP_GE;
      if (!ex.addConstraintInt(cs, nu, op, tmp[0])) return ex.unsat;
    }
    if (tab.hasHi[s] != 0) {
      if (!tryExactIntFromF64(tab.hiR[s], tmp)) return false;
      let op = LRA_OP_LT if tab.hiD[s] < -1.0e-9 else LRA_OP_LE;
      if (!ex.addConstraintInt(cs, nu, op, tmp[0])) return ex.unsat;
    }
  }

  return ex.solveLia(64) == EXACT_LRA_UNSAT; }
}

function factsMayContainFloat(clauses: FactEntry?, env: CheckEnv): bool {
  let cur = clauses;
  while (cur != null) {
    if (exprMayBeFloat(cur.expr, env, 0)) return true;
    cur = cur.next;
  }
  return false;
}

function dpllCheckUnsat(
  clauses: FactEntry?,
  oct: Octagon,
  consts: ConstIntEntry?,
  splitDepth: i32,
  allowLia: bool
): bool {
  // Flatten negations & conjunctions first so we never waste split budget.
  let cur = clauses;
  while (cur != null) {
    let e = cur.expr;
    let neg = cur.negated;
    if (e.kind == NodeKind.Unary && e.op == TK_BANG && e.left != null) {
      let rep = replaceClause(clauses, cur, e.left, !neg);
      return dpllCheckUnsat(rep, oct, consts, splitDepth, allowLia);
    }
    if (e.kind == NodeKind.Binary) {
      let el = e.left;
      let er = e.right;
      if (el != null && er != null && ((!neg && e.op == TK_ANDAND) || (neg && e.op == TK_OROR))) {
        let flattened = replaceClause(clauses, cur, el, neg);
        flattened = new FactEntry(er, neg, flattened);
        return dpllCheckUnsat(flattened, oct, consts, splitDepth, allowLia);
      }
    }
    cur = cur.next;
  }

  if (splitDepth < 4) {
    cur = clauses;
    while (cur != null) {
      let e = cur.expr;
      let neg = cur.negated;
      if (e.kind == NodeKind.Binary) {
        let el = e.left;
        let er = e.right;
        if (el != null && er != null) {
          if ((!neg && e.op == TK_OROR) || (neg && e.op == TK_ANDAND)) {
            let b1 = replaceClause(clauses, cur, el, neg);
            if (!dpllCheckUnsat(b1, oct, consts, splitDepth + 1, allowLia)) return false;
            let b2 = replaceClause(clauses, cur, er, neg);
            return dpllCheckUnsat(b2, oct, consts, splitDepth + 1, allowLia);
          }
          if ((!neg && e.op == TK_NEQ) || (neg && e.op == TK_EQEQ)) {
            let b1 = replaceClauseWithCmp(clauses, cur, TK_LT, el, er);
            if (!dpllCheckUnsat(b1, oct, consts, splitDepth + 1, allowLia)) return false;
            let b2 = replaceClauseWithCmp(clauses, cur, TK_GT, el, er);
            return dpllCheckUnsat(b2, oct, consts, splitDepth + 1, allowLia);
          }
        }
      }
      cur = cur.next;
    }
  }

  let tab = acquireSharedLra();
  cur = clauses;
  while (cur != null) {
    if (!assertClauseInLra(tab, cur.expr, cur.negated, consts, 0)) {
      if (tab.verifyUnsatCert()) {
        gLastLraCert = tab.extractIntFarkasCert();
        return true;
      }
      return false;
    }
    cur = cur.next;
  }
  if (!seedLraFromOctagon(tab, oct)) {
    if (tab.verifyUnsatCert()) {
      gLastLraCert = tab.extractIntFarkasCert();
      return true;
    }
    return false;
  }
  let res = tab.check(128);
  if (res == LRA_UNSAT) {
    if (tab.verifyUnsatCert()) {
      gLastLraCert = tab.extractIntFarkasCert();
      return true;
    }
    return false;
  }
  if (res == LRA_SAT && allowLia && tryExactLiaFromLra(tab)) {
    return true;
  }
  if (res == LRA_SAT && gLastCounterexampleLen == 0) {
    let cb = new ByteBuffer(128);
    if (tab.formatModel(cb)) {
      let cv = cb.toView();
      gLastCounterexamplePtr = cv.data as usize;
      gLastCounterexampleLen = cv.len;
    }
    gLastCounterexampleModel = extractCounterexampleFromLra(tab);
  }
  return false;
}

function evalTier2PredStatus(expr: AstNode?, env: CheckEnv): i32 {
  if (expr == null) return PRED_UNKNOWN;
  gLastCounterexamplePtr = 0;
  gLastCounterexampleLen = 0;
  gLastCounterexampleModel = null;
  gLastLraCert = null;
  let allowLia = !exprMayBeFloat(expr, env, 0) && !factsMayContainFloat(env.facts, env);
  // Refute `facts && !expr` => expr is proven TRUE.
  let negClauses = new FactEntry(expr, true, env.facts);
  if (dpllCheckUnsat(negClauses, env.oct, env.consts, 0, allowLia)) return PRED_TRUE;
  // Refute `facts && expr` => expr is proven FALSE.
  let savedPtr = gLastCounterexamplePtr;
  let savedLen = gLastCounterexampleLen;
  let savedModel = gLastCounterexampleModel;
  let posClauses = new FactEntry(expr, false, env.facts);
  if (dpllCheckUnsat(posClauses, env.oct, env.consts, 0, allowLia)) return PRED_FALSE;
  gLastCounterexamplePtr = savedPtr;
  gLastCounterexampleLen = savedLen;
  gLastCounterexampleModel = savedModel;
  return PRED_UNKNOWN;
}

function assertIntoEuf(euf: EufContext, expr: AstNode?, negated: bool, depth: i32): void {
  if (expr == null || depth > 16) return;
  if (expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    assertIntoEuf(euf, expr.left, !negated, depth + 1);
    return;
  }
  if (expr.kind == NodeKind.Binary) {
    if (!negated && expr.op == TK_ANDAND) {
      assertIntoEuf(euf, expr.left, false, depth + 1);
      assertIntoEuf(euf, expr.right, false, depth + 1);
      return;
    }
    if (negated && expr.op == TK_OROR) {
      assertIntoEuf(euf, expr.left, true, depth + 1);
      assertIntoEuf(euf, expr.right, true, depth + 1);
      return;
    }
    let op = negateCmpOp(expr.op) if negated else expr.op;
    if (op == TK_EQEQ) {
      euf.assertEqExpr(expr.left, expr.right);
    } else if (op == TK_NEQ) {
      euf.assertNeqExpr(expr.left, expr.right);
    }
  }
}

function assertIntoEnv(env: CheckEnv, expr: AstNode?, negated: bool): void {
  if (expr == null) return;
  if (negated && expr.kind == NodeKind.Binary &&
      (expr.op == TK_LT || expr.op == TK_LTE || expr.op == TK_GT || expr.op == TK_GTE) &&
      exprMayBeFloat(expr, env, 0)) {
    // IEEE-754 NaN breaks trichotomy: `!(x <= 0.0)` does NOT imply `x > 0.0`.
    return;
  }
  if (negated && expr.kind == NodeKind.Unary && expr.op == TK_BANG) {
    assertIntoEnv(env, expr.left, false);
    return;
  }
  if (negated && expr.kind == NodeKind.Binary && expr.op == TK_OROR) {
    assertIntoEnv(env, expr.left, true);
    assertIntoEnv(env, expr.right, true);
    return;
  }
  if (!negated && expr.kind == NodeKind.Binary && expr.op == TK_ANDAND) {
    assertIntoEnv(env, expr.left, false);
    assertIntoEnv(env, expr.right, false);
    return;
  }
  env.facts = pushConjunctFacts(expr, negated, env.facts);
  if (!exprMayBeFloat(expr, env, 0)) {
    assertPredInOct(env.oct, expr, negated, env.consts);
  }
  env.iv = narrowIntervalEnv(env.iv, env.consts, expr, negated, 0);
  assertIntoEuf(env.euf, expr, negated, 0);
}

function cloneCheckEnv(env: CheckEnv): CheckEnv {
  let c = new CheckEnv(env.facts, env.consts, acquireOctagonCopy(env.oct), env.iv, acquireEufCopy(env.euf));
  if (env.floatVars.head != null) c.floatVars = cloneStrList(env.floatVars);
  c.inLoop = env.inLoop;
  return c;
}

function releaseCheckEnv(env: CheckEnv): void {
  releaseOctagon(env.oct);
  releaseEuf(env.euf);
}

function blockHasLet(blk: AstNode): bool {
  let c = blk.firstChild;
  while (c != null) {
    if (c.kind == NodeKind.Let && c.nameLen > 0) return true;
    c = c.next;
  }
  return false;
}

function stmtHasContractNode(s: AstNode?, depth: i32): bool {
  if (s == null || depth > 48) return false;
  if (s.kind == NodeKind.Contract) return true;
  if (stmtHasContractNode(s.left, depth + 1)) return true;
  if (stmtHasContractNode(s.right, depth + 1)) return true;
  if (stmtHasContractNode(s.extra, depth + 1)) return true;
  let ch = s.firstChild;
  while (ch != null) {
    if (stmtHasContractNode(ch, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function fnHasAnyContractOrVerify(fn: AstNode): bool {
  if (isVerifiedFn(fn) || hasProfileRealtime(fn)) return true;
  let tc = fn.typeNode;
  while (tc != null) {
    if (tc.kind == NodeKind.Contract) return true;
    tc = tc.next;
  }
  return stmtHasContractNode(fn.right, 0);
}

function exprMentionsVar(e: AstNode?, name: String, depth: i32): bool {
  if (e == null || depth > 24) return false;
  if (e.kind == NodeKind.Ident && e.hasName(name)) return true;
  if (exprMentionsVar(e.left, name, depth + 1)) return true;
  if (exprMentionsVar(e.right, name, depth + 1)) return true;
  if (exprMentionsVar(e.extra, name, depth + 1)) return true;
  let ch = e.firstChild;
  while (ch != null) {
    if (exprMentionsVar(ch, name, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function filterFactsWithoutVar(head: FactEntry?, name: String): FactEntry? {
  let out: FactEntry? = null;
  let cur = head;
  while (cur != null) {
    if (!exprMentionsVar(cur.expr, name, 0)) {
      out = new FactEntry(cur.expr, cur.negated, out);
    }
    cur = cur.next;
  }
  return out;
}

function forgetVarInEnv(env: CheckEnv, name: String): void {
  if (env.oct.varCount > 0) {
    let v = env.oct.findVar(name);
    if (v >= 0) env.oct.forgetVar(v);
  }
  if (env.iv != null) env.iv = ivEnvForget(env.iv, name);
  if (env.consts != null && findConstInt(env.consts, name) != null) {
    env.consts = new ConstIntEntry(name, 0, false, env.consts);
  }
  if (env.facts != null) env.facts = filterFactsWithoutVar(env.facts, name);
  env.euf.forgetVar(name);
}

function forgetVarsInEnv(env: CheckEnv, vars: StrList): void {
  let cur = vars.head;
  while (cur != null) {
    forgetVarInEnv(env, cur.text);
    cur = cur.next;
  }
}

function updateEnvOnLet(env: CheckEnv, name: String, rhs: AstNode?, prog: AstNode): void {
  if (rhs == null) return;
  // Constant integer binding
  let box = new IntEvalBox();
  evalConstInt(rhs, env.consts, box, 0);
  if (box.ok) {
    env.consts = new ConstIntEntry(name, box.val, true, env.consts);
    if (octSafeConst(box.val)) {
      let v = octInternKey(env.oct, name);
      if (v >= 0) {
        let cv = box.val as i32;
        env.oct.addLower(v, cv);
        env.oct.addUpper(v, cv);
        env.oct.close();
      }
    }
    let fv = box.val as f64;
    env.iv = ivEnvBind(env.iv, name, ivRange(fv, fv));
    return;
  }
  // Ternary binding: propagate joined bounds of then/else branches into octagon and interval envs
  if (rhs.kind == NodeKind.Ternary) {
    let tb = new IntEvalBox();
    let eb = new IntEvalBox();
    evalConstInt(rhs.right, env.consts, tb, 0);
    evalConstInt(rhs.extra, env.consts, eb, 0);
    let hasInt = false;
    let loI: i32 = 0;
    let hiI: i32 = 0;
    if (tb.ok && eb.ok && octSafeConst(tb.val) && octSafeConst(eb.val)) {
      let t32 = tb.val as i32;
      let e32 = eb.val as i32;
      loI = t32 if t32 < e32 else e32;
      hiI = t32 if t32 > e32 else e32;
      hasInt = true;
    } else if (!exprMayBeFloat(rhs, env, 0)) {
      let rNode = rhs.right;
      let eNode = rhs.extra;
      let rLo: i32 = 0;
      let rHi: i32 = 0;
      let rOk = false;
      if (tb.ok && octSafeConst(tb.val)) {
        rLo = tb.val as i32;
        rHi = rLo;
        rOk = true;
      } else if (rNode != null && rNode.kind == NodeKind.Ident) {
        let rv = env.oct.findVar(rNode.nameView());
        if (rv >= 0) {
          let lb = env.oct.lowerBound(rv);
          let ub = env.oct.upperBound(rv);
          if (lb > -OCT_INF / 2 && ub < OCT_INF / 2) {
            rLo = lb;
            rHi = ub;
            rOk = true;
          }
        }
      }
      let eLo: i32 = 0;
      let eHi: i32 = 0;
      let eOk = false;
      if (eb.ok && octSafeConst(eb.val)) {
        eLo = eb.val as i32;
        eHi = eLo;
        eOk = true;
      } else if (eNode != null && eNode.kind == NodeKind.Ident) {
        let ev = env.oct.findVar(eNode.nameView());
        if (ev >= 0) {
          let lb = env.oct.lowerBound(ev);
          let ub = env.oct.upperBound(ev);
          if (lb > -OCT_INF / 2 && ub < OCT_INF / 2) {
            eLo = lb;
            eHi = ub;
            eOk = true;
          }
        }
      }
      if (rOk && eOk) {
        loI = rLo if rLo < eLo else eLo;
        hiI = rHi if rHi > eHi else eHi;
        hasInt = true;
      }
    }
    if (hasInt) {
      let v = octInternKey(env.oct, name);
      if (v >= 0) {
        env.oct.addLower(v, loI);
        env.oct.addUpper(v, hiI);
        env.oct.close();
      }
      env.iv = ivEnvBind(env.iv, name, ivRange(loI as f64, hiI as f64));
      return;
    }
  }
  // Linear integer binding: `let x = y + c` / `let x = y`
  let ls = parseLinearSide(rhs, env.consts, 0);
  if (ls.ok && ls.hasVar) {
    let vl = octInternKey(env.oct, name);
    let vr = octInternKey(env.oct, ls.varKey);
    if (vl >= 0 && vr >= 0 && vl != vr) {
      env.oct.addDiff(vl, vr, ls.offset);
      env.oct.addDiff(vr, vl, -ls.offset);
      env.oct.close();
    }
  }
  // Interval binding for f64 expressions
  let iv = evalExprInterval(rhs, env.iv, env.consts, 0);
  if (iv != null && !ivIsEmpty(iv)) {
    env.iv = ivEnvBind(env.iv, name, iv);
  }
  // Inter-procedural `ensure` propagation from callee into `name`
  if (rhs.kind == NodeKind.Call && rhs.left != null && rhs.left.kind == NodeKind.Ident) {
    let calleeName = rhs.left.nameView();
    let callee = findFnByName(prog, calleeName);
    let resultSv = String.fromCString("result" as usize);
    if (callee != null) {
      let ensList = collectSingleExprEnsures(callee);
      let ec = ensList.head;
      while (ec != null) {
        let eExpr = ec.left;
        if (eExpr != null) {
          let sub = substCallArgsIntoExpr(eExpr, callee.firstChild, rhs.firstChild, 0);
          if (sub != null) {
            let bound = cloneAstSubstIdent(
              sub,
              resultSv.data as usize,
              resultSv.len as i32,
              name.data as usize,
              name.len as i32
            );
            assertIntoEnv(env, bound, false);
          }
        }
        ec = ec.next;
      }
    }
    let sum = findSummaryByName(calleeName);
    if (sum != null) {
      let ie = sum.inferredEnsures.head;
      let resGe0 = String.fromCString("result >= 0" as usize);
      while (ie != null) {
        if (ie.text.equals(resGe0)) {
          let v = octInternKey(env.oct, name);
          if (v >= 0) {
            env.oct.addLower(v, 0);
            env.oct.close();
          }
          env.iv = ivEnvBind(env.iv, name, ivRange(0.0, ivTop().hi));
        }
        ie = ie.next;
      }
    }
  }
}

function updateEnvOnAssignExpr(env: CheckEnv, expr: AstNode?): void {
  if (expr == null) return;
  let sl = expr.left;
  if (expr.kind == NodeKind.Unary && (expr.op == TK_PLUSPLUS || expr.op == TK_MINUSMINUS) &&
      sl != null && sl.kind == NodeKind.Ident) {
    let name = sl.nameView();
    let delta = 1 if expr.op == TK_PLUSPLUS else -1;
    let v = env.oct.findVar(name);
    if (v >= 0) shiftVarInOct(env.oct, v, delta);
    let oldIv = ivEnvLookup(env.iv, name);
    if (oldIv != null) {
      env.iv = ivEnvBind(env.iv, name, ivAdd(oldIv, ivRange(delta as f64, delta as f64)));
    }
    if (env.consts != null && findConstInt(env.consts, name) != null) {
      env.consts = new ConstIntEntry(name, 0, false, env.consts);
    }
    if (env.facts != null) env.facts = filterFactsWithoutVar(env.facts, name);
    env.euf.forgetVar(name);
    return;
  }
  if (expr.kind == NodeKind.Assign && sl != null && sl.kind == NodeKind.Index &&
      sl.left != null && sl.left.kind == NodeKind.Ident && expr.op == TK_EQ) {
    env.euf.recordArrayStore(sl.left.nameView(), sl.right, expr.right);
    return;
  }
  if (expr.kind == NodeKind.Assign && sl != null &&
      (sl.kind == NodeKind.Member || (sl.kind == NodeKind.Unary && sl.op == TK_STAR))) {
    env.euf.reset();
    return;
  }
  if (expr.kind == NodeKind.Assign && sl != null && sl.kind == NodeKind.Ident) {
    let name = sl.nameView();
    let rhs = expr.right;
    if ((expr.op == TK_PLUSEQ || expr.op == TK_MINUSEQ) && rhs != null) {
      let db = new IntEvalBox();
      evalConstInt(rhs, env.consts, db, 0);
      if (db.ok && octSafeConst(db.val)) {
        let delta = (db.val as i32) if expr.op == TK_PLUSEQ else (-(db.val as i32));
        let v = env.oct.findVar(name);
        if (v >= 0) shiftVarInOct(env.oct, v, delta);
        let oldIv = ivEnvLookup(env.iv, name);
        if (oldIv != null) {
          env.iv = ivEnvBind(env.iv, name, ivAdd(oldIv, ivRange(delta as f64, delta as f64)));
        }
        if (env.consts != null && findConstInt(env.consts, name) != null) {
          env.consts = new ConstIntEntry(name, 0, false, env.consts);
        }
        if (env.facts != null) env.facts = filterFactsWithoutVar(env.facts, name);
        env.euf.forgetVar(name);
        return;
      }
      forgetVarInEnv(env, name);
      return;
    }
    if (expr.op == TK_EQ && rhs != null) {
      let ls = parseLinearSide(rhs, env.consts, 0);
      if (ls.ok && ls.hasVar && ls.varKey.equals(name)) {
        let v = env.oct.findVar(name);
        if (v >= 0) shiftVarInOct(env.oct, v, ls.offset);
        let oldIv = ivEnvLookup(env.iv, name);
        if (oldIv != null) {
          env.iv = ivEnvBind(env.iv, name, ivAdd(oldIv, ivRange(ls.offset as f64, ls.offset as f64)));
        }
        if (env.consts != null && findConstInt(env.consts, name) != null) {
          env.consts = new ConstIntEntry(name, 0, false, env.consts);
        }
        if (env.facts != null) env.facts = filterFactsWithoutVar(env.facts, name);
        env.euf.forgetVar(name);
        return;
      }
      let newIv = evalExprInterval(rhs, env.iv, env.consts, 0);
      let newBox = new IntEvalBox();
      evalConstInt(rhs, env.consts, newBox, 0);
      forgetVarInEnv(env, name);
      if (newBox.ok) {
        env.consts = new ConstIntEntry(name, newBox.val, true, env.consts);
        if (octSafeConst(newBox.val)) {
          let v = octInternKey(env.oct, name);
          if (v >= 0) {
            let cv = newBox.val as i32;
            env.oct.addLower(v, cv);
            env.oct.addUpper(v, cv);
            env.oct.close();
          }
        }
      } else if (ls.ok && ls.hasVar) {
        let vl = octInternKey(env.oct, name);
        let vr = octInternKey(env.oct, ls.varKey);
        if (vl >= 0 && vr >= 0 && vl != vr) {
          env.oct.addDiff(vl, vr, ls.offset);
          env.oct.addDiff(vr, vl, -ls.offset);
          env.oct.close();
        }
      }
      if (newIv != null && !ivIsEmpty(newIv)) {
        env.iv = ivEnvBind(env.iv, name, newIv);
      }
      return;
    }
    forgetVarInEnv(env, name);
  }
}

function mergeChcDir(a: i32, b: i32): i32 {
  if (a == 0) return b;
  if (b == 0) return a;
  if (a == b) return a;
  return 3;
}

function classifyChcLoopDir(st: AstNode?, varName: String, depth: i32): i32 {
  if (st == null || depth > 32) return 0;
  let k = st.kind;
  if (k == NodeKind.Block) {
    let dir: i32 = 0;
    let c = st.firstChild;
    while (c != null) {
      dir = mergeChcDir(dir, classifyChcLoopDir(c, varName, depth + 1));
      c = c.next;
    }
    return dir;
  }
  if (k == NodeKind.ExprStmt && st.left != null) {
    let ex = st.left;
    let exL = ex.left;
    let exR = ex.right;
    if (ex.kind == NodeKind.Unary && exL != null && exL.kind == NodeKind.Ident && exL.hasName(varName)) {
      if (ex.op == TK_PLUSPLUS) return 1;
      if (ex.op == TK_MINUSMINUS) return 2;
    }
    if (ex.kind == NodeKind.Assign && exL != null && exL.kind == NodeKind.Ident && exL.hasName(varName)) {
      if (ex.op == TK_PLUSEQ && exR != null && exR.kind == NodeKind.Int) {
        return 1 if exR.intVal >= 0 else 2;
      }
      if (ex.op == TK_MINUSEQ && exR != null && exR.kind == NodeKind.Int) {
        return 2 if exR.intVal >= 0 else 1;
      }
      if (exR != null && exR.kind == NodeKind.Binary) {
        let rl = exR.left;
        let rr = exR.right;
        if (rl != null && rl.kind == NodeKind.Ident && rl.hasName(varName) && rr != null && rr.kind == NodeKind.Int) {
          if (exR.op == TK_PLUS) return 1 if rr.intVal >= 0 else 2;
          if (exR.op == TK_MINUS) return 2 if rr.intVal >= 0 else 1;
        }
      }
      return 3;
    }
  }
  let stL = st.left;
  let stR = st.right;
  if (k == NodeKind.Assign && stL != null && stL.kind == NodeKind.Ident && stL.hasName(varName)) {
    if (st.op == TK_PLUSEQ && stR != null && stR.kind == NodeKind.Int) {
      return 1 if stR.intVal >= 0 else 2;
    }
    if (st.op == TK_MINUSEQ && stR != null && stR.kind == NodeKind.Int) {
      return 2 if stR.intVal >= 0 else 1;
    }
    return 3;
  }
  if (k == NodeKind.If) {
    return mergeChcDir(
      classifyChcLoopDir(st.right, varName, depth + 1),
      classifyChcLoopDir(st.extra, varName, depth + 1)
    );
  }
  return 0;
}

function recordChcHornCerts(
  caller: AstNode,
  loopStmt: AstNode,
  preLoopOct: Octagon,
  mutated: StrList
): void {
  let halfInf = OCT_INF / 2;
  let fnSv = caller.nameView();
  let v: i32 = 0;
  while (v < preLoopOct.varCount) {
    unsafe {
      let nm = String.new(preLoopOct.varPtrs[v], preLoopOct.varLens[v] as isize);
      if (mutated.contains(nm)) {
        let dir = classifyChcLoopDir(loopStmt.right, nm, 0);
        let isInc = dir == 1;
        let isDec = dir == 2;
        if (isInc || isDec) {
          let bound = preLoopOct.lowerBound(v) if isInc else preLoopOct.upperBound(v);
          let inRange = (bound > -halfInf && bound > -1000000000 && bound < 1000000000) if isInc
            else (bound < halfInf && bound > -1000000000 && bound < 1000000000);
          if (inRange) {
            let initC = alloc(4 as usize) as i32*;
            let initR = alloc(4 as usize) as i32*;
            let transC = alloc(8 as usize) as i32*;
            let transR = alloc(4 as usize) as i32*;
            let badC = alloc(4 as usize) as i32*;
            let badR = alloc(4 as usize) as i32*;
            let invC = alloc(4 as usize) as i32*;
            let invR = alloc(4 as usize) as i32*;
            let initW = alloc(4 as usize) as i32*;
            let stepW = alloc(8 as usize) as i32*;
            let badW = alloc(8 as usize) as i32*;
            if (isInc) {
              // Init: -x <= -lb; Trans: x - x' <= 0; Inv: -x <= -lb; Bad: x <= lb - 1
              initC[0] = -1; initR[0] = -bound;
              transC[0] = 1; transC[1] = -1; transR[0] = 0;
              invC[0] = -1; invR[0] = -bound;
              badC[0] = 1; badR[0] = bound - 1;
            } else {
              // Init: x <= ub; Trans: x' - x <= 0; Inv: x <= ub; Bad: -x <= -(ub + 1)
              initC[0] = 1; initR[0] = bound;
              transC[0] = -1; transC[1] = 1; transR[0] = 0;
              invC[0] = 1; invR[0] = bound;
              badC[0] = -1; badR[0] = -(bound + 1);
            }
            initW[0] = 1;
            stepW[0] = 1; stepW[1] = 1;
            badW[0] = 1; badW[1] = 1;
            let hd = new HornCertData(
              1,
              1, initC, initR,
              1, transC, transR,
              1, badC, badR,
              1, invC, invR,
              initW, stepW, badW
            );
            if (verifyHornFarkasCert(hd)) {
              let gb = new ByteBuffer(64);
              gb.writeView(nm);
              gb.writeString(" >= " as u8* if isInc else " <= " as u8*);
              gb.writeDecimalI32(bound);
              let cert = new ProofCert(CERT_HORN, fnSv, gb.toView(), loopStmt.fileId, loopStmt.line, loopStmt.col, true);
              cert.hornCert = hd;
              recordProofCert(cert);
            }
          }
        }
      }
    }
    v += 1;
  }
}

function checkCallsInStmt(stmt: AstNode?, caller: AstNode, prog: AstNode, env: CheckEnv, depth: i32): void {
  if (stmt == null || depth > 64) return;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.Contract) {
    if (stmt.op == CONTRACT_REQUIRE && stmt.left != null) {
      let canErase = gVerifyMode != VERIFY_MODE_RUNTIME && !env.inLoop;
      if (stmt.intVal == 0) {
        if (canErase && evalPredInEnv(stmt.left, env) == PRED_TRUE) {
          // Redundant in-body require statically discharged: erase guard emission.
          stmt.left = makeBool(1, stmt.line, stmt.col);
        } else {
          assertIntoEnv(env, stmt.left, false);
        }
      } else if (stmt.intVal == 1 && stmt.left.kind == NodeKind.Block) {
        let it = stmt.left.firstChild;
        while (it != null) {
          if (it.kind == NodeKind.ExprStmt && it.left != null) {
            if (canErase && evalPredInEnv(it.left, env) == PRED_TRUE) {
              it.left = makeBool(1, it.line, it.col);
            } else {
              assertIntoEnv(env, it.left, false);
            }
          }
          it = it.next;
        }
      }
    }
    return;
  }
  if (k == NodeKind.Block) {
    let trackDeclared = depth > 0 && blockHasLet(stmt);
    let declared: StrList? = null;
    if (trackDeclared) {
      let dList = new StrList();
      collectDeclaredLetVars(stmt, dList);
      declared = dList;
    }
    let c = stmt.firstChild;
    while (c != null) {
      checkCallsInStmt(c, caller, prog, env, depth + 1);
      c = c.next;
    }
    if (declared != null) {
      let dc = declared.head;
      while (dc != null) {
        forgetVarInEnv(env, dc.text);
        dc = dc.next;
      }
    }
    return;
  }
  if (k == NodeKind.Let) {
    checkCallsInExpr(stmt.right, caller, prog, env, 0);
    let lName = stmt.nameView();
    if (isFloatTypeNode(stmt.typeNode) || exprMayBeFloat(stmt.right, env, 0)) {
      env.floatVars.addUnique(lName);
    }
    updateEnvOnLet(env, lName, stmt.right, prog);
    return;
  }
  if (k == NodeKind.If) {
    checkCallsInExpr(stmt.left, caller, prog, env, 0);
    let cond = stmt.left;
    let thenEnv = cloneCheckEnv(env);
    let elseEnv = cloneCheckEnv(env);
    assertIntoEnv(thenEnv, cond, false);
    assertIntoEnv(elseEnv, cond, true);

    checkCallsInStmt(stmt.right, caller, prog, thenEnv, depth + 1);
    let thenTerm = stmtAlwaysTerminates(stmt.right);
    let elseTerm = false;
    if (stmt.extra != null) {
      checkCallsInStmt(stmt.extra, caller, prog, elseEnv, depth + 1);
      elseTerm = stmtAlwaysTerminates(stmt.extra);
    }

    if (thenTerm && !elseTerm) {
      env.facts = elseEnv.facts;
      env.consts = elseEnv.consts;
      let oldOct = env.oct;
      env.oct = elseEnv.oct;
      elseEnv.oct = oldOct;
      env.iv = elseEnv.iv;
      let oldEuf = env.euf;
      env.euf = elseEnv.euf;
      elseEnv.euf = oldEuf;
    } else if (!thenTerm && elseTerm) {
      env.facts = thenEnv.facts;
      env.consts = thenEnv.consts;
      let oldOct = env.oct;
      env.oct = thenEnv.oct;
      thenEnv.oct = oldOct;
      env.iv = thenEnv.iv;
      let oldEuf = env.euf;
      env.euf = thenEnv.euf;
      thenEnv.euf = oldEuf;
    } else if (!thenTerm && !elseTerm) {
      let mutated = new StrList();
      collectAssignedVars(stmt.right, mutated, 0);
      if (stmt.extra != null) collectAssignedVars(stmt.extra, mutated, 0);
      let mc = mutated.head;
      while (mc != null) {
        env.consts = new ConstIntEntry(mc.text, 0, false, env.consts);
        env.facts = filterFactsWithoutVar(env.facts, mc.text);
        env.euf.forgetVar(mc.text);
        mc = mc.next;
      }
      thenEnv.oct.joinInto(elseEnv.oct, env.oct);
      env.iv = ivEnvJoin(thenEnv.iv, elseEnv.iv);
    }
    releaseCheckEnv(thenEnv);
    releaseCheckEnv(elseEnv);
    return;
  }
  if (k == NodeKind.While) {
    checkCallsInExpr(stmt.left, caller, prog, env, 0);
    let invs = new ContractList();
    collectLoopInvariants(stmt.right, invs);
    let strict = gVerifyMode == VERIFY_MODE_STRICT || isVerifiedFn(caller);
    let ic = invs.head;
    while (ic != null) {
      let invExpr = ic.left;
      if (invExpr != null) {
        let st = evalPredInEnv(invExpr, env);
        if (st == PRED_FALSE) {
          diagErrorAtFileId(ic.fileId, ic.line, ic.col, "loop invariant violated on entry");
          attachAndRecordCounterexample(
            synthesizeCounterexampleForExpr(
              invExpr,
              env.oct,
              env.iv,
              exprMayBeFloat(invExpr, env, 0),
              String.fromCString("octagon" as usize)
            )
          );
        } else if (st == PRED_UNKNOWN && strict) {
          diagErrorAtFileId(ic.fileId, ic.line, ic.col, "cannot statically prove loop invariant on entry");
          let cx = gLastCounterexampleModel;
          if (cx == null || cx.isEmpty()) {
            cx = synthesizeCounterexampleForExpr(
              invExpr,
              env.oct,
              env.iv,
              exprMayBeFloat(invExpr, env, 0),
              String.fromCString("lra" as usize)
            );
          }
          attachAndRecordCounterexample(cx);
        }
      }
      ic = ic.next;
    }
    let preLoopOct = acquireOctagonCopy(env.oct);
    let mutated = new StrList();
    collectAssignedVars(stmt.right, mutated, 0);
    let bodyEnv = cloneCheckEnv(env);
    bodyEnv.inLoop = true;
    forgetVarsInEnv(bodyEnv, mutated);
    let chcSynthCount = synthesizeChcLoopInvariants(preLoopOct, bodyEnv.oct, stmt.right, null);
    if (chcSynthCount > 0) {
      recordChcHornCerts(caller, stmt, preLoopOct, mutated);
    }
    ic = invs.head;
    while (ic != null) {
      assertIntoEnv(bodyEnv, ic.left, false);
      ic = ic.next;
    }
    assertIntoEnv(bodyEnv, stmt.left, false);
    checkCallsInStmt(stmt.right, caller, prog, bodyEnv, depth + 1);
    let mc = mutated.head;
    while (mc != null) {
      bodyEnv.facts = filterFactsWithoutVar(bodyEnv.facts, mc.text);
      bodyEnv.consts = new ConstIntEntry(mc.text, 0, false, bodyEnv.consts);
      mc = mc.next;
    }
    ic = invs.head;
    while (ic != null) {
      let invExpr = ic.left;
      if (invExpr != null) {
        let st = evalPredInEnv(invExpr, bodyEnv);
        if (st == PRED_FALSE) {
          diagErrorAtFileId(ic.fileId, ic.line, ic.col, "loop invariant violated in loop body");
          attachAndRecordCounterexample(
            synthesizeCounterexampleForExpr(
              invExpr,
              bodyEnv.oct,
              bodyEnv.iv,
              exprMayBeFloat(invExpr, bodyEnv, 0),
              String.fromCString("octagon" as usize)
            )
          );
        } else if (st == PRED_UNKNOWN && strict) {
          diagErrorAtFileId(ic.fileId, ic.line, ic.col, "cannot statically prove loop invariant preservation");
          let cx = gLastCounterexampleModel;
          if (cx == null || cx.isEmpty()) {
            cx = synthesizeCounterexampleForExpr(
              invExpr,
              bodyEnv.oct,
              bodyEnv.iv,
              exprMayBeFloat(invExpr, bodyEnv, 0),
              String.fromCString("lra" as usize)
            );
          }
          attachAndRecordCounterexample(cx);
        }
      }
      ic = ic.next;
    }

    // After loop: mutated vars hold only the loop invariants + CHC synthesized bounds + negated loop condition (if no break).
    forgetVarsInEnv(env, mutated);
    synthesizeChcLoopInvariants(preLoopOct, env.oct, stmt.right, null);
    ic = invs.head;
    while (ic != null) {
      assertIntoEnv(env, ic.left, false);
      ic = ic.next;
    }
    if (!stmtHasBreak(stmt.right, 0)) {
      assertIntoEnv(env, stmt.left, true);
    }
    releaseOctagon(preLoopOct);
    releaseCheckEnv(bodyEnv);
    return;
  }
  if (k == NodeKind.For) {
    let initName = String.new(0, 0);
    if (stmt.extra != null && stmt.extra.kind == NodeKind.Let && stmt.extra.nameLen > 0) {
      initName = stmt.extra.nameView();
    }
    checkCallsInStmt(stmt.extra, caller, prog, env, depth + 1);
    let invs = new ContractList();
    collectLoopInvariants(stmt.firstChild, invs);
    let strict = gVerifyMode == VERIFY_MODE_STRICT || isVerifiedFn(caller);
    let ic = invs.head;
    while (ic != null) {
      let invExpr = ic.left;
      if (invExpr != null) {
        let st = evalPredInEnv(invExpr, env);
        if (st == PRED_FALSE) {
          diagErrorAtFileId(ic.fileId, ic.line, ic.col, "loop invariant violated on entry");
          attachAndRecordCounterexample(
            synthesizeCounterexampleForExpr(
              invExpr,
              env.oct,
              env.iv,
              exprMayBeFloat(invExpr, env, 0),
              String.fromCString("octagon" as usize)
            )
          );
        } else if (st == PRED_UNKNOWN && strict) {
          diagErrorAtFileId(ic.fileId, ic.line, ic.col, "cannot statically prove loop invariant on entry");
          let cx = gLastCounterexampleModel;
          if (cx == null || cx.isEmpty()) {
            cx = synthesizeCounterexampleForExpr(
              invExpr,
              env.oct,
              env.iv,
              exprMayBeFloat(invExpr, env, 0),
              String.fromCString("lra" as usize)
            );
          }
          attachAndRecordCounterexample(cx);
        }
      }
      ic = ic.next;
    }
    let mutated = new StrList();
    collectAssignedVars(stmt.firstChild, mutated, 0);
    collectAssignedVars(stmt.right, mutated, 0);
    let bodyEnv = cloneCheckEnv(env);
    bodyEnv.inLoop = true;
    forgetVarsInEnv(bodyEnv, mutated);
    ic = invs.head;
    while (ic != null) {
      assertIntoEnv(bodyEnv, ic.left, false);
      ic = ic.next;
    }
    assertIntoEnv(bodyEnv, stmt.left, false);
    checkCallsInExpr(stmt.left, caller, prog, bodyEnv, 0);
    checkCallsInExpr(stmt.right, caller, prog, bodyEnv, 0);
    checkCallsInStmt(stmt.firstChild, caller, prog, bodyEnv, depth + 1);
    let mc = mutated.head;
    while (mc != null) {
      bodyEnv.facts = filterFactsWithoutVar(bodyEnv.facts, mc.text);
      bodyEnv.consts = new ConstIntEntry(mc.text, 0, false, bodyEnv.consts);
      mc = mc.next;
    }
    updateEnvOnAssignExpr(bodyEnv, stmt.right);
    ic = invs.head;
    while (ic != null) {
      let invExpr = ic.left;
      if (invExpr != null) {
        let st = evalPredInEnv(invExpr, bodyEnv);
        if (st == PRED_FALSE) {
          diagErrorAtFileId(ic.fileId, ic.line, ic.col, "loop invariant violated in loop body");
          attachAndRecordCounterexample(
            synthesizeCounterexampleForExpr(
              invExpr,
              bodyEnv.oct,
              bodyEnv.iv,
              exprMayBeFloat(invExpr, bodyEnv, 0),
              String.fromCString("octagon" as usize)
            )
          );
        } else if (st == PRED_UNKNOWN && strict) {
          diagErrorAtFileId(ic.fileId, ic.line, ic.col, "cannot statically prove loop invariant preservation");
          let cx = gLastCounterexampleModel;
          if (cx == null || cx.isEmpty()) {
            cx = synthesizeCounterexampleForExpr(
              invExpr,
              bodyEnv.oct,
              bodyEnv.iv,
              exprMayBeFloat(invExpr, bodyEnv, 0),
              String.fromCString("lra" as usize)
            );
          }
          attachAndRecordCounterexample(cx);
        }
      }
      ic = ic.next;
    }
    // After loop: forget mutated outer variables and drop loop-init local (do NOT restore pre-loop values of mutated vars).
    forgetVarsInEnv(env, mutated);
    if (!stmtHasBreak(stmt.firstChild, 0) && stmt.left != null && (initName.len <= 0 || !exprMentionsVar(stmt.left, initName, 0))) {
      assertIntoEnv(env, stmt.left, true);
    }
    if (initName.len > 0) forgetVarInEnv(env, initName);
    releaseCheckEnv(bodyEnv);
    return;
  }
  if (k == NodeKind.ForIn) {
    checkCallsInExpr(stmt.left, caller, prog, env, 0);
    let bodyEnv = cloneCheckEnv(env);
    bodyEnv.inLoop = true;
    let mutated = new StrList();
    collectAssignedVars(stmt.right, mutated, 0);
    forgetVarsInEnv(bodyEnv, mutated);
    checkCallsInStmt(stmt.right, caller, prog, bodyEnv, depth + 1);
    forgetVarsInEnv(env, mutated);
    releaseCheckEnv(bodyEnv);
    return;
  }
  if (k == NodeKind.Return) {
    checkCallsInExpr(stmt.left, caller, prog, env, 0);
    if (stmt.left != null) {
      let ensList = collectSingleExprEnsures(caller);
      if (ensList.head != null) {
        let strict = gVerifyMode == VERIFY_MODE_STRICT || isVerifiedFn(caller);
        let resultSv = String.fromCString("result" as usize);
        let retEnv = cloneCheckEnv(env);
        let rv = stmt.left;
        if (rv == null) {
          releaseCheckEnv(retEnv);
          return;
        }
        let rvLeft = rv.left;
        if (rv.kind == NodeKind.Unary && rv.op == TK_MINUS && rvLeft != null && rvLeft.kind == NodeKind.Ident) {
          let srcV = retEnv.oct.findVar(rvLeft.nameView());
          if (srcV >= 0) {
            let lb = retEnv.oct.lowerBound(srcV);
            let ub = retEnv.oct.upperBound(srcV);
            let dstV = octInternKey(retEnv.oct, resultSv);
            if (dstV >= 0) {
              if (lb > -OCT_INF / 2 && lb > -2147483647) retEnv.oct.addUpper(dstV, -lb);
              if (ub < OCT_INF / 2 && ub > -2147483647) retEnv.oct.addLower(dstV, -ub);
              retEnv.oct.close();
            }
          }
          let srcIv = ivEnvLookup(retEnv.iv, rvLeft.nameView());
          if (srcIv != null) {
            retEnv.iv = ivEnvBind(retEnv.iv, resultSv, ivNeg(srcIv));
          }
        } else {
          updateEnvOnLet(retEnv, resultSv, rv, prog);
          if (rv.kind == NodeKind.Ident) {
            let srcV = retEnv.oct.findVar(rv.nameView());
            let dstV = octInternKey(retEnv.oct, resultSv);
            if (srcV >= 0 && dstV >= 0 && srcV != dstV) {
              retEnv.oct.addDiff(dstV, srcV, 0);
              retEnv.oct.addDiff(srcV, dstV, 0);
              retEnv.oct.close();
            }
          }
        }
        let ec = ensList.head;
        while (ec != null) {
          let eExpr = ec.left;
          if (eExpr != null) {
            let st = evalPredInEnv(eExpr, retEnv);
            if (st == PRED_UNKNOWN && eExpr.kind == NodeKind.Binary && eExpr.op == TK_EQEQ) {
              let el = stripUnitCast(eExpr.left);
              let er = stripUnitCast(eExpr.right);
              if ((el != null && el.kind == NodeKind.Ident && el.hasName(resultSv) && astExprEqual(er, rv, 0)) ||
                  (er != null && er.kind == NodeKind.Ident && er.hasName(resultSv) && astExprEqual(el, rv, 0))) {
                st = PRED_TRUE;
                recordDischargedCert(eExpr, CERT_DIRECT);
              }
            }
            if (st == PRED_UNKNOWN) {
              let subst = cloneAstSubstIdent(
                eExpr,
                resultSv.data as usize,
                resultSv.len as i32,
                rv.namePtr,
                rv.nameLen
              );
              if (rv.kind == NodeKind.Ident && subst != null) {
                st = evalPredInEnv(subst, env);
              }
            }
            if (st == PRED_FALSE) {
              diagErrorAtFileId(stmt.fileId, stmt.line, stmt.col, "postcondition 'ensure' violated");
              attachAndRecordCounterexample(
                synthesizeCounterexampleForExpr(
                  eExpr,
                  retEnv.oct,
                  retEnv.iv,
                  exprMayBeFloat(eExpr, retEnv, 0),
                  String.fromCString("octagon" as usize)
                )
              );
            } else if (st == PRED_UNKNOWN && strict) {
              diagErrorAtFileId(stmt.fileId, stmt.line, stmt.col, "cannot statically prove postcondition 'ensure'");
              let cx = gLastCounterexampleModel;
              if (cx == null || cx.isEmpty()) {
                cx = synthesizeCounterexampleForExpr(
                  eExpr,
                  retEnv.oct,
                  retEnv.iv,
                  exprMayBeFloat(eExpr, retEnv, 0),
                  String.fromCString("lra" as usize)
                );
              }
              attachAndRecordCounterexample(cx);
            }
          }
          ec = ec.next;
        }
        releaseCheckEnv(retEnv);
      }
    }
    updateEnvOnAssignExpr(env, stmt.left);
    return;
  }
  if (k == NodeKind.ExprStmt) {
    checkCallsInExpr(stmt.left, caller, prog, env, 0);
    let callExpr = stmt.left;
    if (callExpr != null && callExpr.kind == NodeKind.Call && callExpr.left != null && callExpr.left.kind == NodeKind.Ident) {
      let callee = findFnByName(prog, callExpr.left.nameView());
      if (callee != null) {
        let resultSv = String.fromCString("result" as usize);
        let ensList = collectSingleExprEnsures(callee);
        let ec = ensList.head;
        while (ec != null) {
          let eExpr = ec.left;
          if (eExpr != null && !exprMentionsVar(eExpr, resultSv, 0)) {
            let sub = substCallArgsIntoExpr(eExpr, callee.firstChild, callExpr.firstChild, 0);
            if (sub != null) {
              assertIntoEnv(env, sub, false);
            }
          }
          ec = ec.next;
        }
      }
    }
    updateEnvOnAssignExpr(env, stmt.left);
    return;
  }
}

// ---------- Realtime Termination (`decreases`) Check ----------

function bodyHasDecreases(body: AstNode?): bool {
  if (body == null) return false;
  if (body.kind == NodeKind.Contract && body.op == CONTRACT_DECREASES) return true;
  if (body.kind == NodeKind.Block) {
    let c = body.firstChild;
    while (c != null) {
      if (bodyHasDecreases(c)) return true;
      c = c.next;
    }
  }
  return false;
}

function isCanonicalBoundedWhile(w: AstNode): bool {
  let cond = w.left;
  let body = w.right;
  if (cond == null || body == null || cond.kind != NodeKind.Binary) return false;
  if (cond.op != TK_LT && cond.op != TK_LTE) return false;
  let lhs = cond.left;
  if (lhs == null || lhs.kind != NodeKind.Ident) return false;
  if (body.kind != NodeKind.Block) return false;
  let last: AstNode? = null;
  let c = body.firstChild;
  while (c != null) {
    last = c;
    c = c.next;
  }
  if (last == null || last.kind != NodeKind.ExprStmt || last.left == null) return false;
  let ex = last.left;
  let el = ex.left;
  if (ex.kind == NodeKind.Unary && ex.op == TK_PLUSPLUS && el != null && el.kind == NodeKind.Ident) {
    return el.hasName(lhs.nameView());
  }
  return false;
}

function checkRealtimeLoopsRec(stmt: AstNode?, depth: i32): void {
  if (stmt == null || depth > 64) return;
  let k = stmt.kind;
  if (k == NodeKind.Lambda) return;
  if (k == NodeKind.While && stmt.op == 0) {
    if (!bodyHasDecreases(stmt.right) && !isCanonicalBoundedWhile(stmt)) {
      diagErrorAtFileId(
        stmt.fileId,
        stmt.line,
        stmt.col,
        "unbounded 'while' loop in '@profile(realtime)' requires a 'decreases' measure"
      );
    }
    checkRealtimeLoopsRec(stmt.right, depth + 1);
    return;
  }
  if (k == NodeKind.Block) {
    let c = stmt.firstChild;
    while (c != null) {
      checkRealtimeLoopsRec(c, depth + 1);
      c = c.next;
    }
    return;
  }
  if (k == NodeKind.If) {
    checkRealtimeLoopsRec(stmt.right, depth + 1);
    checkRealtimeLoopsRec(stmt.extra, depth + 1);
    return;
  }
  if (k == NodeKind.For) {
    checkRealtimeLoopsRec(stmt.firstChild, depth + 1);
    return;
  }
  if (k == NodeKind.ForIn) {
    checkRealtimeLoopsRec(stmt.right, depth + 1);
  }
}

function stmtCallsAnyFnName(s: AstNode?, names: StrList, depth: i32): bool {
  if (s == null || names.head == null || depth > 64) return false;
  if (s.kind == NodeKind.Lambda) return false;
  if (s.kind == NodeKind.Call && s.left != null && s.left.kind == NodeKind.Ident) {
    if (names.contains(s.left.nameView())) return true;
  }
  if (stmtCallsAnyFnName(s.left, names, depth + 1)) return true;
  if (stmtCallsAnyFnName(s.right, names, depth + 1)) return true;
  if (stmtCallsAnyFnName(s.extra, names, depth + 1)) return true;
  let ch = s.firstChild;
  while (ch != null) {
    if (stmtCallsAnyFnName(ch, names, depth + 1)) return true;
    ch = ch.next;
  }
  return false;
}

function checkMultiMethodLiskov(): void {
  let reg = getOverloadRegistry();
  if (reg == null) return;

  // 1. Validate Liskov subtyping on every `sub < base` edge inside polymorphic overload families.
  let edge = reg.liskovEdges;
  while (edge != null) {
    let subFn = edge.subEntry.fn;
    let baseFn = edge.baseEntry.fn;
    if (subFn.right != null && baseFn.right != null) {
      let baseHasReq = listHasContractKind(baseFn.typeNode, CONTRACT_REQUIRE);
      let baseHasEns = listHasContractKind(baseFn.typeNode, CONTRACT_ENSURE);
      checkThrowsLiskov(subFn, baseFn, edge.subEntry.isClassMethod);
      if (!baseHasReq && fnHasTopLevelRequire(subFn)) {
        diagErrorAtFileId(
          subFn.fileId,
          subFn.line,
          subFn.col,
          "overloaded method cannot strengthen precondition of less-specific overload"
        );
      }
      if (baseHasEns) {
        let subParams = skipReceiverParam(subFn.firstChild);
        let baseParams = skipReceiverParam(baseFn.firstChild);
        let bc = baseFn.typeNode;
        while (bc != null) {
          if (bc.kind == NodeKind.Contract && bc.op == CONTRACT_ENSURE) {
            let inherited = cloneContractWithParamSubst(bc, baseParams, subParams);
            if (inherited != null) appendContractToFn(subFn, inherited);
          }
          bc = bc.next;
        }
      }
    }
    edge = edge.next;
  }

  // 2. Attach base contracts onto synthesized multi-dispatchers before Lean 4 capture & contract lowering.
  let disp = reg.dispatchers;
  while (disp != null) {
    let baseEntry = disp.baseEntry;
    if (baseEntry != null) {
      let baseFn = baseEntry.fn;
      let dispFn = disp.dispFn;
      let baseParams = skipReceiverParam(baseFn.firstChild) if (baseEntry.hasReceiver && !baseEntry.isClassMethod) else baseFn.firstChild;
      let dispParams = dispFn.firstChild;
      let bc = baseFn.typeNode;
      while (bc != null) {
        if (bc.kind == NodeKind.Contract && (bc.op == CONTRACT_REQUIRE || bc.op == CONTRACT_ENSURE)) {
          let inherited = cloneContractWithParamSubst(bc, baseParams, dispParams);
          if (inherited != null) appendContractToFn(dispFn, inherited);
        }
        bc = bc.next;
      }
    }
    disp = disp.next;
  }
}

function mixFnVerifyHash(h: u64, v: u64): u64 {
  return (h ^ v) * (1099511628211 as u64);
}

function hashAstForVerify(node: AstNode?, h: u64, depth: i32): u64 {
  if (node == null || depth > 48) return h;
  let r = mixFnVerifyHash(h, node.kind as u64);
  r = mixFnVerifyHash(r, node.op as u64);
  r = mixFnVerifyHash(r, node.intVal as u64);
  if (node.nameLen > 0) {
    let i = 0;
    while (i < node.nameLen && i < 64) {
      unsafe { r = mixFnVerifyHash(r, (node.namePtr as u8*)[i] as u64); }
      i += 1;
    }
  }
  r = hashAstForVerify(node.typeNode, r, depth + 1);
  r = hashAstForVerify(node.left, r, depth + 1);
  r = hashAstForVerify(node.right, r, depth + 1);
  r = hashAstForVerify(node.extra, r, depth + 1);
  let ch = node.firstChild;
  while (ch != null) {
    r = hashAstForVerify(ch, r, depth + 1);
    ch = ch.next;
  }
  return r;
}

function hashSummariesContext(): u64 {
  let h: u64 = 14695981039346656037 as u64;
  h = mixFnVerifyHash(h, gVerifyMode as u64);
  let s = gSummariesHead;
  while (s != null) {
    let req = s.requires.head;
    while (req != null) {
      let i: isize = 0;
      while (i < req.text.len) {
        unsafe { h = mixFnVerifyHash(h, req.text.data[i] as u64); }
        i += 1;
      }
      req = req.next;
    }
    let ens = s.ensures.head;
    while (ens != null) {
      let i: isize = 0;
      while (i < ens.text.len) {
        unsafe { h = mixFnVerifyHash(h, ens.text.data[i] as u64); }
        i += 1;
      }
      ens = ens.next;
    }
    s = s.next;
  }
  return h;
}

export function validateAndInheritContracts(prog: AstNode): void {
  gSummariesHead = null;
  gSummariesTail = null;
  resetProofCerts();
  checkMultiMethodLiskov();

  // 1. Validate object vs. callable interface kind on `struct`/`class` and inherit object interface contracts + invariants.
  let cur = prog.firstChild;
  while (cur != null) {
    let d = cur;
    if ((d.kind == NodeKind.Struct || d.kind == NodeKind.Class) && d.left == null) {
      let invList: ContractList? = null;
      let prevCh: AstNode? = null;
      let ch = d.firstChild;
      while (ch != null) {
        let nxtCh = ch.next;
        if (ch.kind == NodeKind.Contract && ch.op == CONTRACT_REQUIRE) {
          if (prevCh == null) d.firstChild = nxtCh;
          else prevCh.next = nxtCh;
          let existing = invList;
          if (existing != null) {
            existing.push(ch);
          } else {
            let created = new ContractList();
            invList = created;
            created.push(ch);
          }
        } else {
          prevCh = ch;
        }
        ch = nxtCh;
      }

      let t = d.typeNode;
      while (t != null) {
        if (t.kind == NodeKind.TypeNamed) {
          let tr = findTraitByName(prog, t.nameView());
          if (tr != null) {
            if ((tr.op & DECL_FLAG_CALLABLE) != 0) {
              diagErrorAtFileId(t.fileId, t.line, t.col, "type cannot implement a callable interface");
            } else {
              let existing = invList;
              if (existing != null) {
                inheritMethodContracts(prog, tr, d, existing);
              } else {
                let created = new ContractList();
                invList = created;
                inheritMethodContracts(prog, tr, d, created);
              }
            }
          }
        }
        t = t.next;
      }
      let finalInv = invList;
      if (finalInv != null) attachInvariantsToTypeMethods(prog, d, finalInv);
    } else if (d.kind == NodeKind.Impl && d.nameLen > 0 && d.left == null && (d.typeNode == null || d.typeNode.firstChild == null)) {
      let tyNode = d.typeNode;
      if (tyNode != null && tyNode.kind == NodeKind.TypeNamed) {
        let tr = findTraitByName(prog, d.nameView());
        let target = findTypeDeclByName(prog, tyNode.nameView());
        if (tr != null && target != null) {
          if ((tr.op & DECL_FLAG_CALLABLE) != 0) {
            diagErrorAtFileId(d.fileId, d.line, d.col, "type cannot implement a callable interface");
          } else {
            let invList = new ContractList();
            inheritMethodContracts(prog, tr, target, invList);
            attachInvariantsToTypeMethods(prog, target, invList);
          }
        }
      }
    }
    cur = d.next;
  }

  // 2. Validate callable `interface` implementations on standalone functions (`fn ... implements CallableI`).
  cur = prog.firstChild;
  while (cur != null) {
    if (cur.kind == NodeKind.Fn && cur.typeNode != null) {
      let fn = cur;
      let keepHead: AstNode? = null;
      let keepTail: AstNode? = null;
      let inheritedBox: ContractList? = null;
      let ann: AstNode? = fn.typeNode;
      while (ann != null) {
        let nxt = ann.next;
        ann.next = null;
        if (ann.kind == NodeKind.Contract && ann.op == CONTRACT_IMPLEMENTS) {
          let implTy = ann.left;
          if (implTy != null && implTy.kind == NodeKind.TypeNamed) {
            let tr = findTraitByName(prog, implTy.nameView());
            if (tr == null || (tr.op & DECL_FLAG_CALLABLE) == 0) {
              diagErrorAtFileId(ann.fileId, ann.line, ann.col, "function can only implement a callable interface");
            } else {
              let tCount = countParams(tr.firstChild);
              let fCount = countParams(fn.firstChild);
              if (tCount != fCount) {
                diagErrorAtFileId(
                  ann.fileId,
                  ann.line,
                  ann.col,
                  "function parameter count does not match implemented callable interface"
                );
              } else {
                checkThrowsLiskov(fn, tr, false);
                let trHasReq = listHasContractKind(tr.typeNode, CONTRACT_REQUIRE);
                if (!trHasReq && fnHasTopLevelRequire(fn)) {
                  diagErrorAtFileId(
                    fn.fileId,
                    fn.line,
                    fn.col,
                    "function cannot strengthen precondition of implemented interface"
                  );
                }
                let tc: AstNode? = tr.typeNode;
                while (tc != null) {
                  if (tc.kind == NodeKind.Contract && (tc.op == CONTRACT_REQUIRE || tc.op == CONTRACT_ENSURE)) {
                    let inherited = cloneContractWithParamSubst(tc, tr.firstChild, fn.firstChild);
                    if (inherited != null) {
                      let existingIb = inheritedBox;
                      if (existingIb != null) {
                        existingIb.push(inherited);
                      } else {
                        let createdIb = new ContractList();
                        inheritedBox = createdIb;
                        createdIb.push(inherited);
                      }
                    }
                  }
                  tc = tc.next;
                }
              }
            }
          }
        } else {
          if (keepTail == null) keepHead = ann;
          else keepTail.next = ann;
          keepTail = ann;
        }
        ann = nxt;
      }
      fn.typeNode = keepHead;
      let ibDone = inheritedBox;
      if (ibDone != null) {
        let ih = ibDone.head;
        while (ih != null) {
          let nxtIh = ih.next;
          appendContractToFn(fn, ih);
          ih = nxtIh;
        }
      }
    }
    cur = cur.next;
  }

  // 3. Static contract inference (preconditions, postconditions, `modifies` frame, entity equations).
  if (gVerifyMode != VERIFY_MODE_OFF || gEmitContractsJson) {
    cur = prog.firstChild;
    while (cur != null) {
      if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0) {
        let sum = new FnContractSummary(cur.nameView(), cur.fileId, cur.line, cur.col, false);
        let tc = cur.typeNode;
        let initFacts: FactEntry? = null;
        while (tc != null) {
          if (tc.kind == NodeKind.Contract) {
            if (tc.op == CONTRACT_REQUIRE) {
              collectContractStrings(tc, sum.requires);
              if (tc.intVal == 0 && tc.left != null) initFacts = pushConjunctFacts(tc.left, false, initFacts);
            } else if (tc.op == CONTRACT_ENSURE) {
              collectContractStrings(tc, sum.ensures);
            }
          }
          tc = tc.next;
        }
        let retState = new ReturnCheckState();
        inferFromStmt(cur.right, cur, prog, initFacts, sum, retState, 0);
        if (retState.sawReturn && retState.allNonNeg) {
          sum.inferredEnsures.addUnique(String.fromCString("result >= 0" as usize));
        }
        recordSummary(sum);
      } else if (cur.kind == NodeKind.Entity) {
        let sum = new FnContractSummary(cur.nameView(), cur.fileId, cur.line, cur.col, true);
        inferEntityEquationPreconditions(cur, sum);
        recordSummary(sum);
      }
      cur = cur.next;
    }
  }

  // 4. Call-site static discharge & violation checks + realtime `decreases` checks (skipped when `--verify=off` or program has no contracts in non-strict mode).
  if (gVerifyMode != VERIFY_MODE_OFF) {
    let reqFnNames = new StrList();
    let runStep4 = gVerifyMode == VERIFY_MODE_STRICT;
    let sc = prog.firstChild;
    while (sc != null) {
      if (sc.kind == NodeKind.Fn && sc.right != null && (sc.op & DECL_FLAG_DECLARE) == 0) {
        if (collectSingleExprRequires(sc).head != null) {
          reqFnNames.addUnique(sc.nameView());
          runStep4 = true;
        } else if (!runStep4 && fnHasAnyContractOrVerify(sc)) {
          runStep4 = true;
        }
      }
      sc = sc.next;
    }
    if (!runStep4) {
      let sumCheck = gSummariesHead;
      while (sumCheck != null) {
        if (sumCheck.requires.head != null || sumCheck.ensures.head != null) {
          runStep4 = true;
          break;
        }
        sumCheck = sumCheck.next;
      }
    }
    if (runStep4) {
      let emitCertsOrLock = getEmitCertsJson() || getEmitProofLock();
      let ctxHash = hashSummariesContext();
      cur = prog.firstChild;
      while (cur != null) {
        if (cur.kind == NodeKind.Fn && cur.right != null && (cur.op & DECL_FLAG_DECLARE) == 0) {
          if (
            gVerifyMode != VERIFY_MODE_STRICT &&
            !fnHasAnyContractOrVerify(cur) &&
            !stmtCallsAnyFnName(cur.right, reqFnNames, 0)
          ) {
            cur = cur.next;
            continue;
          }
          let curFnName = cur.nameView();
          let bodyHash1 = hashAstForVerify(cur, 14695981039346656037 as u64, 0);
          let bodyHash2 = hashAstForVerify(cur, ctxHash ^ (0x9e3779b97f4a7c15 as u64), 0);
          if (!emitCertsOrLock && proofCacheLookupFn(curFnName, bodyHash1, bodyHash2) == CACHE_PROVED) {
            if (hasProfileRealtime(cur)) {
              checkRealtimeLoopsRec(cur.right, 0);
            }
            cur = cur.next;
            continue;
          }
          let errsBefore = diagErrorCount();
          gCurrentCheckFnNamePtr = curFnName.data as usize;
          gCurrentCheckFnNameLen = curFnName.len;
          gCurrentCheckSummary = findSummaryByName(curFnName);
          let env = new CheckEnv(null, null, acquireOctagon(), null, acquireEuf());
          let fp = cur.firstChild;
          while (fp != null) {
            if (fp.kind == NodeKind.Param && isFloatTypeNode(fp.typeNode) && fp.nameLen > 0) {
              env.floatVars.addUnique(fp.nameView());
            }
            fp = fp.next;
          }
          let tc = cur.typeNode;
          while (tc != null) {
            if (tc.kind == NodeKind.Contract && tc.op == CONTRACT_REQUIRE) {
              if (tc.intVal == 0 && tc.left != null) {
                assertIntoEnv(env, tc.left, false);
              } else if (tc.intVal == 1 && tc.left != null && tc.left.kind == NodeKind.Block) {
                let it = tc.left.firstChild;
                while (it != null) {
                  if (it.kind == NodeKind.ExprStmt && it.left != null) {
                    assertIntoEnv(env, it.left, false);
                  }
                  it = it.next;
                }
              }
            }
            tc = tc.next;
          }
          checkCallsInStmt(cur.right, cur, prog, env, 0);
          // Verify `ensure` postconditions at fall-through exit of void / lemma functions.
          if (!stmtAlwaysTerminates(cur.right)) {
            let ensList = collectSingleExprEnsures(cur);
            if (ensList.head != null) {
              let strict = gVerifyMode == VERIFY_MODE_STRICT || isVerifiedFn(cur);
              let resultSv = String.fromCString("result" as usize);
              let ec = ensList.head;
              while (ec != null) {
                let eExpr = ec.left;
                if (eExpr != null && !exprMentionsVar(eExpr, resultSv, 0)) {
                  let st = evalPredInEnv(eExpr, env);
                  if (st == PRED_FALSE) {
                    diagErrorAtFileId(ec.fileId, ec.line, ec.col, "postcondition 'ensure' violated");
                    attachAndRecordCounterexample(
                      synthesizeCounterexampleForExpr(
                        eExpr,
                        env.oct,
                        env.iv,
                        exprMayBeFloat(eExpr, env, 0),
                        String.fromCString("octagon" as usize)
                      )
                    );
                  } else if (st == PRED_UNKNOWN && strict) {
                    diagErrorAtFileId(ec.fileId, ec.line, ec.col, "cannot statically prove postcondition 'ensure'");
                    let cx = gLastCounterexampleModel;
                    if (cx == null || cx.isEmpty()) {
                      cx = synthesizeCounterexampleForExpr(
                        eExpr,
                        env.oct,
                        env.iv,
                        exprMayBeFloat(eExpr, env, 0),
                        String.fromCString("lra" as usize)
                      );
                    }
                    attachAndRecordCounterexample(cx);
                  }
                }
                ec = ec.next;
              }
            }
          }
          releaseCheckEnv(env);
          gCurrentCheckSummary = null;
          let stCache = CACHE_PROVED if diagErrorCount() == errsBefore else CACHE_DISPROVED;
          proofCacheStoreFn(curFnName, bodyHash1, bodyHash2, stCache);

          if (hasProfileRealtime(cur)) {
            checkRealtimeLoopsRec(cur.right, 0);
          }
        }
        cur = cur.next;
      }
    }
  }
}
