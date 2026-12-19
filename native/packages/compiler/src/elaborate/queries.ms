// SPDX-License-Identifier: AGPL-3.0-or-later
// Elaboration for path expressions, graph queries, and comprehensions.
import { copyBytes } from "@modelscript/std/mem/bytes";
import { alloc } from "@modelscript/std/mem/arena";
import { StringView } from "@modelscript/std/text/string-view";
import { AstNode, NodeKind, appendChild, makeIdent, makeIdentView, makeInt, makeLet, makeLetView, newNode } from "../ir/ast";
import {
  TK_AMP,
  TK_ANDAND,
  TK_EQ,
  TK_EQEQ,
  TK_GT,
  TK_GTE,
  TK_IN,
  TK_LT,
  TK_LTE,
  TK_MINUS,
  TK_NEQ,
  TK_PLUS,
  TK_PLUSEQ,
  TK_SLASH,
  TK_STAR,
} from "../parse/tokens";
import { hasFnByName } from "./decls";
import {
  Elaborator,
  buildRangeLoop,
  buildRangeLoopCmp,
  cloneAstSubstGroup,
  cloneAstSubstIdent,
  isElabF64TypeNode,
  isFilterPredExpr,
  isLikelyFloatExpr,
  makeElabAllocCall,
  makeElabAssign,
  makeElabBin,
  makeElabCast,
  makeElabExprStmt,
  makeElabF64Type,
  makeElabFloat,
  makeElabI32Type,
  makeElabIdx,
  makeElabLetView,
  makeElabPtrType,
  makeElabTempName,
  makeElabU8PtrType,
  makeElabUsizeType,
  matchElabBufCounterName,
} from "./util";
import {} from "./exprs";

class QueryClauseRev {
  node: AstNode;
  prev: QueryClauseRev?;
}

class FusedQueryStage {
  varName: StringView;
  tmpName: StringView;
  condExpr: AstNode?;
  selectExpr: AstNode?;
  letHead: AstNode?;
  outer: FusedQueryStage?;
}

function isFusibleQueryNode(q: AstNode?, allowLimit: bool): bool {
  if (q == null || q.kind != NodeKind.Query || q.intVal != 0) return false;
  if (q.left == null || q.right == null) return false;
  let cl = q.firstChild;
  while (cl != null) {
    let op = cl.op;
    if (op == 1 || op == 7) {
      if (cl.left == null) return false;
    } else if (op == 5 && allowLimit) {
      if (cl.left == null) return false;
    } else {
      return false;
    }
    cl = cl.next;
  }
  return true;
}

function isFusibleCompNode(c: AstNode?, allowLimit: bool): bool {
  if (c == null || c.kind != NodeKind.Comp) return false;
  if (c.left == null || c.right == null) return false;
  if (!allowLimit && c.typeNode != null) return false;
  return true;
}

function qIsSliceTypeNode(tn: AstNode?): bool {
  if (tn == null || tn.kind != NodeKind.TypeNamed) return false;
  let nv = tn.nameView();
  return nv.equals(StringView.fromCString("Slice" as usize)) || nv.startsWith(StringView.fromCString("Slice__" as usize));
}

function qPtrFromSliceType(tn: AstNode?, line: i32, col: i32): AstNode {
  if (tn != null) {
    let fc = tn.firstChild;
    if (tn.hasName(StringView.fromCString("Slice" as usize)) && fc != null) {
      let pt = newNode(NodeKind.TypeNamed, line, col);
      pt.setNameView(StringView.fromCString("ptr" as usize));
      appendChild(pt, cloneAstSubstIdent(fc, 0, 0, 0, 0));
      return pt;
    }
    if (tn.nameView().equals(StringView.fromCString("Slice__f64" as usize))) {
      return makeElabPtrType(true, line, col);
    }
  }
  return makeElabPtrType(false, line, col);
}

function qIsFloatContainerType(tn: AstNode?): bool {
  if (tn == null || tn.kind != NodeKind.TypeNamed) return false;
  let nv = tn.nameView();
  if (nv.equals(StringView.fromCString("Slice__f64" as usize))) return true;
  if (nv.equals(StringView.fromCString("ptr" as usize)) || nv.equals(StringView.fromCString("Slice" as usize))) {
    return isElabF64TypeNode(tn.firstChild);
  }
  return false;
}

function qSubstStageExpr(expr: AstNode?, oldName: StringView, newName: StringView): AstNode? {
  if (expr == null) return null;
  if (oldName.isEmpty() || newName.isEmpty()) return expr;
  return cloneAstSubstIdent(expr, oldName.data as usize, oldName.len as i32, newName.data as usize, newName.len as i32);
}

function qExtractQueryClauses(q: AstNode, line: i32, col: i32, outStage: FusedQueryStage): AstNode? {
  let condExpr: AstNode? = null;
  let limitExpr: AstNode? = null;
  let letHead: AstNode? = null;
  let letTail: AstNode? = null;
  let cl = q.firstChild;
  while (cl != null) {
    let cnl = cl.left;
    if (cl.op == 1 && cnl != null) {
      if (condExpr == null) condExpr = cnl;
      else condExpr = makeElabBin(TK_ANDAND, condExpr, cnl, line, col);
    } else if (cl.op == 5 && cnl != null) {
      limitExpr = cnl;
    } else if (cl.op == 7 && cnl != null) {
      let lp = makeLet(cl.namePtr, cl.nameLen, cnl, line, col);
      if (letTail == null) {
        letHead = lp;
        letTail = lp;
      } else {
        letTail.next = lp;
        letTail = lp;
      }
    }
    cl = cl.next;
  }
  outStage.condExpr = condExpr;
  outStage.letHead = letHead;
  return limitExpr;
}

export extend Elaborator {
  lowerExprPathRec(n: AstNode, hoistBlk: AstNode?): bool {
    let k = n.kind;
    this.lowerExprInStmt(n.left, hoistBlk);
    let qrName = StringView.fromCString("qgraphReach" as usize);
    let qiName = StringView.fromCString("qgraphIn" as usize);
    let hasFn = hasFnByName(this.prog, qrName) if k == NodeKind.PathRec else hasFnByName(this.prog, qiName);
    let baseNode = n.left;
    if (hasFn && baseNode != null) {
      let gpExpr: AstNode? = makeInt(0, n.line, n.col);
      let startExpr: AstNode? = baseNode;
      let bLeft = baseNode.left;
      if ((baseNode.kind == NodeKind.Index || baseNode.kind == NodeKind.Member) && bLeft != null) {
        gpExpr = bLeft;
        startExpr = baseNode.right if baseNode.kind == NodeKind.Index else makeInt(0, n.line, n.col);
      }
      let tid = this.freshCompTempId();
      let pName = makeElabTempName('p', 'b', 'f', tid); // _pbf_N
      let iName = makeElabTempName('p', 'i', 'x', tid); // _pix_N
      let castAlloc = newNode(NodeKind.Cast, n.line, n.col);
      castAlloc.left = makeElabAllocCall(makeInt(256, n.line, n.col), n.line, n.col);
      castAlloc.typeNode = makeElabPtrType(false, n.line, n.col);
      appendChild(hoistBlk, makeElabLetView(pName, makeElabPtrType(false, n.line, n.col), castAlloc, n.line, n.col));
      let callP = newNode(NodeKind.Call, n.line, n.col);
      callP.left = makeIdentView(qrName, n.line, n.col) if k == NodeKind.PathRec else makeIdentView(qiName, n.line, n.col);
      let lblNode = newNode(NodeKind.Str, n.line, n.col);
      if (k == NodeKind.PathRec && n.op == 1) {
        let starBuf = alloc(1);
        (starBuf as u8*)[0] = '*' as u8;
        lblNode.namePtr = starBuf;
        lblNode.nameLen = 1;
      } else {
        lblNode.namePtr = n.namePtr;
        lblNode.nameLen = n.nameLen;
      }
      let lblCast = makeElabCast(lblNode, makeElabUsizeType(n.line, n.col), n.line, n.col);
      let lblLenNode = makeInt(1 if (k == NodeKind.PathRec && n.op == 1) else n.nameLen, n.line, n.col);
      appendChild(callP, gpExpr);
      appendChild(callP, startExpr);
      appendChild(callP, lblCast);
      appendChild(callP, lblLenNode);
      if (k == NodeKind.PathRec) {
        appendChild(callP, makeInt(64, n.line, n.col));
      }
      appendChild(callP, makeIdentView(pName, n.line, n.col));
      appendChild(hoistBlk, makeLetView(iName, callP, n.line, n.col));
      n.kind = NodeKind.Ident;
      n.namePtr = pName.data as usize;
      n.nameLen = pName.len as i32;
      n.left = null;
      n.right = null;
      return true;
    }
    return false;
  }

  lowerFusedQueryChain(n: AstNode, hoistBlk: AstNode?): bool {
    let line = n.line;
    let col = n.col;
    let innerHead: FusedQueryStage? = null;
    let limitExpr: AstNode? = null;
    let cur: AstNode? = n;
    let stageCount = 0;
    while (cur != null) {
      let isOuter = stageCount == 0;
      if (isFusibleQueryNode(cur, isOuter)) {
        let st = new FusedQueryStage();
        st.varName = cur.nameView();
        st.tmpName = StringView.new(0, 0);
        st.selectExpr = cur.right;
        st.condExpr = null;
        st.letHead = null;
        st.outer = innerHead;
        let lim = qExtractQueryClauses(cur, line, col, st);
        if (isOuter) limitExpr = lim;
        innerHead = st;
        stageCount += 1;
        cur = cur.left;
      } else if (isFusibleCompNode(cur, isOuter)) {
        let st = new FusedQueryStage();
        st.varName = cur.nameView();
        st.tmpName = StringView.new(0, 0);
        st.selectExpr = cur.left;
        st.condExpr = cur.extra;
        st.letHead = null;
        st.outer = innerHead;
        if (isOuter) limitExpr = cur.typeNode;
        innerHead = st;
        stageCount += 1;
        cur = cur.right;
      } else if (
        !isOuter &&
        cur.kind == NodeKind.Index &&
        cur.left != null &&
        cur.right != null &&
        cur.right.kind != NodeKind.Ident &&
        isFilterPredExpr(cur.right) &&
        this.findElabLocal(StringView.fromCString("it" as usize)) == null
      ) {
        let itName = StringView.fromCString("it" as usize);
        let st = new FusedQueryStage();
        st.varName = itName;
        st.tmpName = StringView.new(0, 0);
        st.selectExpr = makeIdentView(itName, cur.line, cur.col);
        st.condExpr = cur.right;
        st.letHead = null;
        st.outer = innerHead;
        innerHead = st;
        stageCount += 1;
        cur = cur.left;
      } else {
        break;
      }
    }
    let srcExpr = cur;
    let firstStage = innerHead;
    if (stageCount < 2 || srcExpr == null || firstStage == null) return false;

    // Inspect & lower root source expression once
    let srcIsArrayLit = srcExpr.kind == NodeKind.ArrayLit && srcExpr.op == 0;
    let srcArrLitCount = 0;
    let srcIsFloat = false;
    if (srcIsArrayLit) {
      let ac = srcExpr.firstChild;
      while (ac != null) {
        if (ac.kind == NodeKind.Float && ac.op != 1) srcIsFloat = true;
        srcArrLitCount += 1;
        ac = ac.next;
      }
    }
    this.lowerExprInStmt(srcExpr, hoistBlk);
    if (!srcIsArrayLit) {
      srcIsFloat = qIsFloatContainerType(this.inferTypeNodeFromExpr(srcExpr));
    }

    // Check that we know how to iterate srcExpr before committing to fused codegen
    let srcMode = 0; // 1=Range, 2=ArrayLit, 3=ElabBuf(_qbf/_cbf), 4=LocalArrLen, 5=Slice
    let srcArrLen = 0;
    let srcCntName = StringView.new(0, 0);
    let srcTyNode: AstNode? = null;
    if (srcExpr.kind == NodeKind.Range) {
      srcMode = 1;
    } else if (srcIsArrayLit) {
      srcMode = 2;
      srcArrLen = srcArrLitCount;
    } else if (srcExpr.kind == NodeKind.Ident) {
      let cnt = matchElabBufCounterName(srcExpr.nameView());
      if (!cnt.isEmpty()) {
        srcMode = 3;
        srcCntName = cnt;
      } else {
        let al = this.findElabLocalArrLen(srcExpr.nameView());
        if (al > 0) {
          srcMode = 4;
          srcArrLen = al;
        } else {
          let tn = this.inferTypeNodeFromExpr(srcExpr);
          if (qIsSliceTypeNode(tn)) {
            srcMode = 5;
            srcTyNode = tn;
          }
        }
      }
    }
    if (srcMode == 0) return false;

    let tid = this.freshCompTempId();
    let bufName = makeElabTempName('q', 'b', 'f', tid); // _qbf_N
    let idxName = makeElabTempName('q', 'i', 'n', tid); // _qin_N

    // Assign fresh temp names, substitute variables forward, and propagate floatness
    let savedLoc = this.localHead;
    let prevIsF64 = srcIsFloat;
    let s: FusedQueryStage? = firstStage;
    while (s != null) {
      let vTid = this.freshCompTempId();
      let tmp = makeElabTempName('q', 'f', 'v', vTid);
      s.tmpName = tmp;
      if (s.letHead != null) {
        let lp: AstNode? = s.letHead;
        while (lp != null) {
          let lr = qSubstStageExpr(lp.right, s.varName, tmp);
          if (lr != null) this.lowerExprInStmt(lr, hoistBlk);
          lp.right = lr;
          lp = lp.next;
        }
      }
      if (s.condExpr != null) {
        let ce = qSubstStageExpr(s.condExpr, s.varName, tmp);
        if (ce != null) this.lowerExprInStmt(ce, hoistBlk);
        s.condExpr = ce;
      }
      let se = qSubstStageExpr(s.selectExpr, s.varName, tmp);
      if (se != null) this.lowerExprInStmt(se, hoistBlk);
      s.selectExpr = se;
      let seIsPassThrough = se != null && se.kind == NodeKind.Ident && se.hasName(tmp);
      let curIsF64 = prevIsF64 if seIsPassThrough else isLikelyFloatExpr(se);
      // Track type of temp name so later stages can detect float expressions
      if (prevIsF64) {
        this.recordElabLocal(tmp, makeElabF64Type(line, col), null);
      } else {
        this.recordElabLocal(tmp, makeElabI32Type(line, col), null);
      }
      prevIsF64 = curIsF64;
      s = s.outer;
    }
    this.localHead = savedLoc;

    let isF64 = prevIsF64;
    let elemSz = 8 if isF64 else 4;

    // Emit root source setup & single output buffer allocation
    let loName = makeElabTempName('c', 'l', 'o', tid);
    let hiName = makeElabTempName('c', 'h', 'i', tid);
    let srcPtrName = makeElabTempName('q', 's', 'p', tid);
    let srcLenName = makeElabTempName('q', 's', 'n', tid);
    let allocCntExpr: AstNode? = null;
    if (srcMode == 1) {
      let isIncl = srcExpr.op == 1;
      appendChild(hoistBlk, makeLetView(loName, srcExpr.left, line, col));
      appendChild(hoistBlk, makeLetView(hiName, srcExpr.right, line, col));
      let d1 = makeElabBin(TK_MINUS, makeIdentView(hiName, line, col), makeIdentView(loName, line, col), line, col);
      let c1 = makeElabBin(TK_PLUS, d1, makeInt(1, line, col), line, col) if isIncl else d1;
      let d2 = makeElabBin(TK_MINUS, makeIdentView(hiName, line, col), makeIdentView(loName, line, col), line, col);
      let c2 = makeElabBin(TK_PLUS, d2, makeInt(1, line, col), line, col) if isIncl else d2;
      let safeCnt = newNode(NodeKind.Ternary, line, col);
      safeCnt.left = makeElabBin(TK_GT, c1, makeInt(0, line, col), line, col);
      safeCnt.right = c2;
      safeCnt.extra = makeInt(1, line, col);
      allocCntExpr = safeCnt;
    } else if (srcMode == 2) {
      appendChild(hoistBlk, makeLetView(srcPtrName, srcExpr, line, col));
      allocCntExpr = makeInt(srcArrLen if srcArrLen > 0 else 1, line, col);
    } else if (srcMode == 3) {
      let safeCnt = newNode(NodeKind.Ternary, line, col);
      safeCnt.left = makeElabBin(TK_GT, makeIdentView(srcCntName, line, col), makeInt(0, line, col), line, col);
      safeCnt.right = makeIdentView(srcCntName, line, col);
      safeCnt.extra = makeInt(1, line, col);
      allocCntExpr = safeCnt;
    } else if (srcMode == 4) {
      allocCntExpr = makeInt(srcArrLen if srcArrLen > 0 else 1, line, col);
    } else {
      let memData = newNode(NodeKind.Member, line, col);
      memData.left = srcExpr;
      memData.setNameView(StringView.fromCString("data" as usize));
      appendChild(hoistBlk, makeElabLetView(srcPtrName, qPtrFromSliceType(srcTyNode, line, col), memData, line, col));
      let memLen = newNode(NodeKind.Member, line, col);
      memLen.left = cloneAstSubstIdent(srcExpr, 0, 0, 0, 0);
      memLen.setNameView(StringView.fromCString("len" as usize));
      appendChild(hoistBlk, makeLetView(srcLenName, makeElabCast(memLen, makeElabI32Type(line, col), line, col), line, col));
      let safeCnt = newNode(NodeKind.Ternary, line, col);
      safeCnt.left = makeElabBin(TK_GT, makeIdentView(srcLenName, line, col), makeInt(0, line, col), line, col);
      safeCnt.right = makeIdentView(srcLenName, line, col);
      safeCnt.extra = makeInt(1, line, col);
      allocCntExpr = safeCnt;
    }

    let castAlloc = newNode(NodeKind.Cast, line, col);
    castAlloc.left = makeElabAllocCall(makeElabBin(TK_STAR, allocCntExpr, makeInt(elemSz, line, col), line, col), line, col);
    castAlloc.typeNode = makeElabPtrType(isF64, line, col);
    appendChild(hoistBlk, makeElabLetView(bufName, makeElabPtrType(isF64, line, col), castAlloc, line, col));
    appendChild(hoistBlk, makeLetView(idxName, makeInt(0, line, col), line, col));

    let limName = makeElabTempName('c', 'l', 'm', tid);
    if (limitExpr != null) {
      this.lowerExprInStmt(limitExpr, hoistBlk);
      appendChild(hoistBlk, makeLetView(limName, limitExpr, line, col));
    }

    // Build single fused loop body recursively from innermost stage outward
    let bodyStmt = this.buildFusedStageStmt(firstStage, null, bufName, idxName, limitExpr != null, limName, line, col);

    if (srcMode == 1) {
      let loopNode = buildRangeLoopCmp(firstStage.tmpName, makeIdentView(loName, line, col), makeIdentView(hiName, line, col), srcExpr.op == 1, null, bodyStmt, line, col);
      appendChild(hoistBlk, loopNode);
    } else {
      let iName = makeElabTempName('q', 'i', 'x', tid);
      let endExpr: AstNode? = null;
      let iterPtr = srcPtrName;
      if (srcMode == 2) {
        endExpr = makeInt(srcArrLen, line, col);
      } else if (srcMode == 3) {
        iterPtr = srcExpr.nameView();
        endExpr = makeIdentView(srcCntName, line, col);
      } else if (srcMode == 4) {
        iterPtr = srcExpr.nameView();
        endExpr = makeInt(srcArrLen, line, col);
      } else {
        endExpr = makeIdentView(srcLenName, line, col);
      }
      let wrapBlk = newNode(NodeKind.Block, line, col);
      appendChild(wrapBlk, makeLetView(firstStage.tmpName, makeElabIdx(iterPtr, makeIdentView(iName, line, col), line, col), line, col));
      appendChild(wrapBlk, bodyStmt);
      appendChild(hoistBlk, buildRangeLoop(iName, makeInt(0, line, col), endExpr, null, wrapBlk, line, col));
    }

    n.kind = NodeKind.Ident;
    n.namePtr = bufName.data as usize;
    n.nameLen = bufName.len as i32;
    n.left = null;
    n.right = null;
    n.extra = null;
    n.typeNode = null;
    n.firstChild = null;
    return true;
  }

  buildFusedStageStmt(
    stage: FusedQueryStage,
    prevSelect: AstNode?,
    bufName: StringView,
    idxName: StringView,
    hasLimit: bool,
    limName: StringView,
    line: i32,
    col: i32
  ): AstNode {
    let nextStage = stage.outer;
    let innerStmt: AstNode = newNode(NodeKind.Block, line, col);
    if (nextStage != null) {
      innerStmt = this.buildFusedStageStmt(nextStage, stage.selectExpr, bufName, idxName, hasLimit, limName, line, col);
    } else {
      let emitBlk = newNode(NodeKind.Block, line, col);
      if (hasLimit) {
        let brkIf = newNode(NodeKind.If, line, col);
        brkIf.left = makeElabBin(TK_GTE, makeIdentView(idxName, line, col), makeIdentView(limName, line, col), line, col);
        brkIf.right = newNode(NodeKind.Break, line, col);
        appendChild(emitBlk, brkIf);
      }
      appendChild(emitBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(idxName, line, col), line, col), stage.selectExpr, line, col), line, col));
      appendChild(emitBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(idxName, line, col), makeInt(1, line, col), line, col), line, col));
      innerStmt = emitBlk;
    }

    let curStmt: AstNode = innerStmt;
    if (stage.condExpr != null) {
      let cIf = newNode(NodeKind.If, line, col);
      cIf.left = stage.condExpr;
      cIf.right = curStmt;
      curStmt = cIf;
    }
    if (stage.letHead != null || prevSelect != null) {
      let wrap = newNode(NodeKind.Block, line, col);
      if (prevSelect != null) {
        appendChild(wrap, makeLetView(stage.tmpName, prevSelect, line, col));
      }
      let lp: AstNode? = stage.letHead;
      while (lp != null) {
        let nxt = lp.next;
        lp.next = null;
        appendChild(wrap, lp);
        lp = nxt;
      }
      appendChild(wrap, curStmt);
      curStmt = wrap;
    }
    return curStmt;
  }

  lowerExprQuery(n: AstNode, hoistBlk: AstNode?): bool {
    // Push-based fusion: collapse chained `from`/`where`/`select` or `comp` pipelines into a single loop
    // with zero intermediate buffer allocations before lowering the inner source.
    let nl = n.left;
    let nr = n.right;
    if (
      isFusibleQueryNode(n, true) &&
      (
        isFusibleQueryNode(nl, false) ||
        isFusibleCompNode(nl, false) ||
        (
          nl != null &&
          nl.kind == NodeKind.Index &&
          nl.left != null &&
          nl.right != null &&
          nl.right.kind != NodeKind.Ident &&
          isFilterPredExpr(nl.right) &&
          this.findElabLocal(StringView.fromCString("it" as usize)) == null
        )
      )
    ) {
      if (this.lowerFusedQueryChain(n, hoistBlk)) return true;
    }
    // Handles both `from x in src [join/where/group/order/limit] select expr` (intVal==0)
    // and SPARQL/Datalog `query { a in src1; b in src2; where cond; select expr }` (intVal==1)
    if (nl != null) this.lowerExprInStmt(nl, hoistBlk);
    if (nr != null) this.lowerExprInStmt(nr, hoistBlk);
    let condExpr: AstNode? = null;
    let havingExpr: AstNode? = null;
    let limitExpr: AstNode? = null;
    let offsetExpr: AstNode? = null;
    let orderExpr: AstNode? = null;
    let orderDesc = 0;
    let groupKeyExpr: AstNode? = null;
    let groupVarPtr: usize = 0;
    let groupVarLen = 0;
    let joinNode: AstNode? = null;
    let optJoinNode: AstNode? = null;
    let letHead: AstNode? = null;
    let letTail: AstNode? = null;
    let extraFromNode: AstNode? = null;
    let isDistinct = 1 if n.intVal == 2 else 0;
    let cl = n.firstChild;
    while (cl != null) {
      let cNext = cl.next;
      let cnl = cl.left;
      let cnr = cl.right;
      if (cl.op == 1 && cnl != null) {
        this.lowerExprInStmt(cnl, hoistBlk);
        if (condExpr == null) condExpr = cnl;
        else condExpr = makeElabBin(TK_ANDAND, condExpr, cnl, n.line, n.col);
      } else if (cl.op == 2) {
        if (cnl != null) this.lowerExprInStmt(cnl, hoistBlk);
        if (cnr != null) this.lowerExprInStmt(cnr, hoistBlk);
        joinNode = cl;
      } else if (cl.op == 3 && cnl != null) {
        this.lowerExprInStmt(cnl, hoistBlk);
        groupKeyExpr = cnl;
        groupVarPtr = cl.namePtr;
        groupVarLen = cl.nameLen;
      } else if (cl.op == 4 && cnl != null) {
        this.lowerExprInStmt(cnl, hoistBlk);
        orderExpr = cnl;
        orderDesc = cl.intVal;
      } else if (cl.op == 5 && cnl != null) {
        this.lowerExprInStmt(cnl, hoistBlk);
        limitExpr = cnl;
      } else if (cl.op == 6 && cnl != null) {
        let cnlR = cnl.right;
        if (cnl.kind == NodeKind.Binary && cnl.op == TK_IN && cnlR != null) {
          this.lowerExprInStmt(cnlR, hoistBlk);
        } else {
          this.lowerExprInStmt(cnl, hoistBlk);
          extraFromNode = cl;
        }
      } else if (cl.op == 7 && cnl != null) {
        this.lowerExprInStmt(cnl, hoistBlk);
        let lp = makeLet(cl.namePtr, cl.nameLen, cnl, n.line, n.col);
        if (letTail == null) {
          letHead = lp;
          letTail = lp;
        } else {
          letTail.next = lp;
          letTail = lp;
        }
      } else if (cl.op == 8) {
        if (cnl != null) this.lowerExprInStmt(cnl, hoistBlk);
        if (cnr != null) this.lowerExprInStmt(cnr, hoistBlk);
        optJoinNode = cl;
      } else if (cl.op == 9 && cnl != null) {
        this.lowerExprInStmt(cnl, hoistBlk);
        if (havingExpr == null) havingExpr = cnl;
        else havingExpr = makeElabBin(TK_ANDAND, havingExpr, cnl, n.line, n.col);
      } else if (cl.op == 10 && cnl != null) {
        this.lowerExprInStmt(cnl, hoistBlk);
        offsetExpr = cnl;
      }
      cl = cNext;
    }

    // Graph query mode: `query { a in src1; b in src2; where cond; select expr }`
    nr = n.right;
    if (n.intVal == 1 && nr != null) {
      let tid = this.freshCompTempId();
      let bufName = makeElabTempName('g', 'b', 'f', tid); // _gbf_N
      let idxName = makeElabTempName('g', 'i', 'x', tid); // _gix_N
      let isF64 = isLikelyFloatExpr(nr);
      let elemSz = 8 if isF64 else 4;
      let castAlloc = newNode(NodeKind.Cast, n.line, n.col);
      castAlloc.left = makeElabAllocCall(makeInt(64 * elemSz, n.line, n.col), n.line, n.col);
      castAlloc.typeNode = makeElabPtrType(isF64, n.line, n.col);
      appendChild(hoistBlk, makeElabLetView(bufName, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));
      appendChild(hoistBlk, makeLetView(idxName, makeInt(0, n.line, n.col), n.line, n.col));

      let innerBlk = newNode(NodeKind.Block, n.line, n.col);
      appendChild(innerBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(idxName, n.line, n.col), n.line, n.col), nr, n.line, n.col), n.line, n.col));
      appendChild(innerBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(idxName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
      let curStmt: AstNode = innerBlk;
      if (condExpr != null) {
        let ifP = newNode(NodeKind.If, n.line, n.col);
        ifP.left = condExpr;
        ifP.right = curStmt;
        curStmt = ifP;
      }
      // Wrap in reverse order of `op == 6` (`var in iter`) clauses
      let cRev: QueryClauseRev? = null;
      let cCnt = 0;
      cl = n.firstChild;
      while (cl != null && cCnt < 8) {
        let cnl = cl.left;
        if (cl.op == 6 && cnl != null && cnl.kind == NodeKind.Binary && cnl.op == TK_IN) {
          cRev = QueryClauseRev { node: cnl, prev: cRev };
          cCnt += 1;
        }
        cl = cl.next;
      }
      while (cRev != null) {
        let inBin = cRev.node;
        cRev = cRev.prev;
        let vId = inBin.left;
        if (vId != null && vId.kind == NodeKind.Ident) {
          curStmt = this.buildIterLoop(vId.nameView(), inBin.right, null, curStmt, hoistBlk, n.line, n.col);
        }
      }
      appendChild(hoistBlk, curStmt);
      n.kind = NodeKind.Ident;
      n.namePtr = bufName.data as usize;
      n.nameLen = bufName.len as i32;
      n.left = null;
      n.right = null;
      n.firstChild = null;
      return true;
    }

    // Fast path for simple range query without join/group/order/let/optional/distinct/having/offset
    nl = n.left;
    if (joinNode == null && optJoinNode == null && letHead == null && extraFromNode == null && isDistinct == 0 && groupKeyExpr == null && orderExpr == null && havingExpr == null && offsetExpr == null && nl != null && nl.kind == NodeKind.Range && nr != null) {
      n.kind = NodeKind.Comp;
      n.left = nr;
      n.right = nl;
      n.extra = condExpr;
      n.typeNode = limitExpr;
      n.firstChild = null;
      this.lowerExprInStmt(n, hoistBlk);
      return true;
    }

    // General SQL/LINQ/FLWOR path: supports array/range, join..on, where, group by..into, order by..asc/desc, limit
    if (nl != null && nr != null) {
      let tid = this.freshCompTempId();
      let bufName = makeElabTempName('q', 'b', 'f', tid); // _qbf_N
      let idxName = makeElabTempName('q', 'i', 'n', tid); // _qin_N
      let isF64 = isLikelyFloatExpr(nr);
      let elemSz = 8 if isF64 else 4;
      let castAlloc = newNode(NodeKind.Cast, n.line, n.col);
      castAlloc.left = makeElabAllocCall(makeInt(64 * elemSz, n.line, n.col), n.line, n.col);
      castAlloc.typeNode = makeElabPtrType(isF64, n.line, n.col);
      appendChild(hoistBlk, makeElabLetView(bufName, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));
      appendChild(hoistBlk, makeLetView(idxName, makeInt(0, n.line, n.col), n.line, n.col));

      if (groupKeyExpr != null) {
        // Open-addressed group-by table (cap = 64)
        let gkName = makeElabTempName('g', 'k', 's', tid);
        let gcName = makeElabTempName('g', 'c', 'n', tid);
        let gsName = makeElabTempName('g', 's', 'm', tid);
        let guName = makeElabTempName('g', 'u', 's', tid);
        let gmnName = makeElabTempName('g', 'm', 'n', tid);
        let gmxName = makeElabTempName('g', 'm', 'x', tid);
        let pI32 = makeElabPtrType(false, n.line, n.col);
        let cGK = newNode(NodeKind.Cast, n.line, n.col); cGK.left = makeElabAllocCall(makeInt(256, n.line, n.col), n.line, n.col); cGK.typeNode = makeElabPtrType(false, n.line, n.col);
        let cGC = newNode(NodeKind.Cast, n.line, n.col); cGC.left = makeElabAllocCall(makeInt(256, n.line, n.col), n.line, n.col); cGC.typeNode = makeElabPtrType(false, n.line, n.col);
        let cGS = newNode(NodeKind.Cast, n.line, n.col); cGS.left = makeElabAllocCall(makeInt(256, n.line, n.col), n.line, n.col); cGS.typeNode = makeElabPtrType(false, n.line, n.col);
        let cGU = newNode(NodeKind.Cast, n.line, n.col); cGU.left = makeElabAllocCall(makeInt(256, n.line, n.col), n.line, n.col); cGU.typeNode = pI32;
        let cGMn = newNode(NodeKind.Cast, n.line, n.col); cGMn.left = makeElabAllocCall(makeInt(256, n.line, n.col), n.line, n.col); cGMn.typeNode = makeElabPtrType(false, n.line, n.col);
        let cGMx = newNode(NodeKind.Cast, n.line, n.col); cGMx.left = makeElabAllocCall(makeInt(256, n.line, n.col), n.line, n.col); cGMx.typeNode = makeElabPtrType(false, n.line, n.col);
        appendChild(hoistBlk, makeElabLetView(gkName, makeElabPtrType(false, n.line, n.col), cGK, n.line, n.col));
        appendChild(hoistBlk, makeElabLetView(gcName, makeElabPtrType(false, n.line, n.col), cGC, n.line, n.col));
        appendChild(hoistBlk, makeElabLetView(gsName, makeElabPtrType(false, n.line, n.col), cGS, n.line, n.col));
        appendChild(hoistBlk, makeElabLetView(guName, makeElabPtrType(false, n.line, n.col), cGU, n.line, n.col));
        appendChild(hoistBlk, makeElabLetView(gmnName, makeElabPtrType(false, n.line, n.col), cGMn, n.line, n.col));
        appendChild(hoistBlk, makeElabLetView(gmxName, makeElabPtrType(false, n.line, n.col), cGMx, n.line, n.col));
        // Zero used array
        let zName = makeElabTempName('g', 'z', 'i', tid);
        appendChild(hoistBlk, buildRangeLoop(zName, makeInt(0, n.line, n.col), makeInt(64, n.line, n.col), null, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(guName, makeIdentView(zName, n.line, n.col), n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));

        // Insert/accumulate loop body
        let kvName = makeElabTempName('g', 'k', 'v', tid);
        let slName = makeElabTempName('g', 's', 'l', tid);
        let gdName = makeElabTempName('g', 'g', 'd', tid);
        let insBlk = newNode(NodeKind.Block, n.line, n.col);
        appendChild(insBlk, makeLetView(kvName, groupKeyExpr, n.line, n.col));
        appendChild(insBlk, makeLetView(slName, makeElabBin(TK_AMP, makeIdentView(kvName, n.line, n.col), makeInt(63, n.line, n.col), n.line, n.col), n.line, n.col));
        let probeBody = newNode(NodeKind.Block, n.line, n.col);
        // if (gu[sl] == 0) { gu[sl] = 1; gk[sl] = kv; gc[sl] = 1; gs[sl] = kv; break; }
        let ifNew = newNode(NodeKind.If, n.line, n.col);
        ifNew.left = makeElabBin(TK_EQEQ, makeElabIdx(guName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col);
        let bNew = newNode(NodeKind.Block, n.line, n.col);
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(guName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gkName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeIdentView(kvName, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gcName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gsName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeIdentView(kvName, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gmnName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeIdentView(kvName, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gmxName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeIdentView(kvName, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bNew, newNode(NodeKind.Break, n.line, n.col));
        ifNew.right = bNew;
        appendChild(probeBody, ifNew);
        // if (gk[sl] == kv) { gc[sl] += 1; gs[sl] += kv; if (kv < gmn[sl]) gmn[sl] = kv; if (kv > gmx[sl]) gmx[sl] = kv; break; }
        let ifHit = newNode(NodeKind.If, n.line, n.col);
        ifHit.left = makeElabBin(TK_EQEQ, makeElabIdx(gkName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeIdentView(kvName, n.line, n.col), n.line, n.col);
        let bHit = newNode(NodeKind.Block, n.line, n.col);
        appendChild(bHit, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdx(gcName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(bHit, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeElabIdx(gsName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeIdentView(kvName, n.line, n.col), n.line, n.col), n.line, n.col));
        let ifMn = newNode(NodeKind.If, n.line, n.col);
        ifMn.left = makeElabBin(TK_LT, makeIdentView(kvName, n.line, n.col), makeElabIdx(gmnName, makeIdentView(slName, n.line, n.col), n.line, n.col), n.line, n.col);
        ifMn.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gmnName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeIdentView(kvName, n.line, n.col), n.line, n.col), n.line, n.col);
        appendChild(bHit, ifMn);
        let ifMx = newNode(NodeKind.If, n.line, n.col);
        ifMx.left = makeElabBin(TK_GT, makeIdentView(kvName, n.line, n.col), makeElabIdx(gmxName, makeIdentView(slName, n.line, n.col), n.line, n.col), n.line, n.col);
        ifMx.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(gmxName, makeIdentView(slName, n.line, n.col), n.line, n.col), makeIdentView(kvName, n.line, n.col), n.line, n.col), n.line, n.col);
        appendChild(bHit, ifMx);
        appendChild(bHit, newNode(NodeKind.Break, n.line, n.col));
        ifHit.right = bHit;
        appendChild(probeBody, ifHit);
        appendChild(probeBody, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(slName, n.line, n.col), makeElabBin(TK_AMP, makeElabBin(TK_PLUS, makeIdentView(slName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), makeInt(63, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(insBlk, buildRangeLoop(gdName, makeInt(0, n.line, n.col), makeInt(64, n.line, n.col), null, probeBody, n.line, n.col));

        let curStmt: AstNode = insBlk;
        let jn = joinNode;
        if (jn != null) {
          let jBody: AstNode = curStmt;
          let jnr = jn.right;
          if (jnr != null) {
            let jIf = newNode(NodeKind.If, n.line, n.col);
            jIf.left = jnr;
            jIf.right = jBody;
            jBody = jIf;
          }
          curStmt = this.buildIterLoop(jn.nameView(), jn.left, null, jBody, hoistBlk, n.line, n.col);
        }
        appendChild(hoistBlk, this.buildIterLoop(n.nameView(), nl, condExpr, curStmt, hoistBlk, n.line, n.col));

        // Collect grouped rows into _qbf_N
        let giName = makeElabTempName('g', 'i', 't', tid);
        let groupVar = StringView.new(groupVarPtr, groupVarLen as isize);
        let selSub = cloneAstSubstGroup(nr, groupVar, makeElabIdx(gkName, makeIdentView(giName, n.line, n.col), n.line, n.col), makeElabIdx(gcName, makeIdentView(giName, n.line, n.col), n.line, n.col), makeElabIdx(gsName, makeIdentView(giName, n.line, n.col), n.line, n.col), makeElabIdx(gmnName, makeIdentView(giName, n.line, n.col), n.line, n.col), makeElabIdx(gmxName, makeIdentView(giName, n.line, n.col), n.line, n.col)) if groupVarPtr != 0 else nr;
        let colBlk = newNode(NodeKind.Block, n.line, n.col);
        appendChild(colBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(idxName, n.line, n.col), n.line, n.col), selSub, n.line, n.col), n.line, n.col));
        appendChild(colBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(idxName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        let colStmt: AstNode = colBlk;
        if (havingExpr != null) {
          let havSub = cloneAstSubstGroup(havingExpr, groupVar, makeElabIdx(gkName, makeIdentView(giName, n.line, n.col), n.line, n.col), makeElabIdx(gcName, makeIdentView(giName, n.line, n.col), n.line, n.col), makeElabIdx(gsName, makeIdentView(giName, n.line, n.col), n.line, n.col), makeElabIdx(gmnName, makeIdentView(giName, n.line, n.col), n.line, n.col), makeElabIdx(gmxName, makeIdentView(giName, n.line, n.col), n.line, n.col)) if groupVarPtr != 0 else havingExpr;
          let havIf = newNode(NodeKind.If, n.line, n.col);
          havIf.left = havSub;
          havIf.right = colBlk;
          colStmt = havIf;
        }
        appendChild(hoistBlk, buildRangeLoop(giName, makeInt(0, n.line, n.col), makeInt(64, n.line, n.col), makeElabBin(TK_NEQ, makeElabIdx(guName, makeIdentView(giName, n.line, n.col), n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col), colStmt, n.line, n.col));
      } else {
        // Non-grouped `from ... [join ...] [where ...] [order by ...] [limit ...] select ...`
        let okName = makeElabTempName('o', 'k', 'b', tid);
        if (orderExpr != null) {
          let okCast = newNode(NodeKind.Cast, n.line, n.col);
          okCast.left = makeElabAllocCall(makeInt(256, n.line, n.col), n.line, n.col);
          okCast.typeNode = makeElabPtrType(false, n.line, n.col);
          appendChild(hoistBlk, makeElabLetView(okName, makeElabPtrType(false, n.line, n.col), okCast, n.line, n.col));
        }
        let bodyBlk = newNode(NodeKind.Block, n.line, n.col);
        if (limitExpr != null && orderExpr == null && offsetExpr == null) {
          let brkIf = newNode(NodeKind.If, n.line, n.col);
          brkIf.left = makeElabBin(TK_GTE, makeIdentView(idxName, n.line, n.col), limitExpr, n.line, n.col);
          brkIf.right = newNode(NodeKind.Break, n.line, n.col);
          appendChild(bodyBlk, brkIf);
        }
        if (isDistinct != 0) {
          let dvName = makeElabTempName('d', 'v', 'l', tid);
          let dfName = makeElabTempName('d', 'f', 'l', tid);
          let diName = makeElabTempName('d', 'i', 'x', tid);
          appendChild(bodyBlk, makeLetView(dvName, nr, n.line, n.col));
          appendChild(bodyBlk, makeLetView(dfName, makeInt(0, n.line, n.col), n.line, n.col));
          let dChkBlk = newNode(NodeKind.Block, n.line, n.col);
          let dIf = newNode(NodeKind.If, n.line, n.col);
          dIf.left = makeElabBin(TK_EQEQ, makeElabIdx(bufName, makeIdentView(diName, n.line, n.col), n.line, n.col), makeIdentView(dvName, n.line, n.col), n.line, n.col);
          let dHit = newNode(NodeKind.Block, n.line, n.col);
          appendChild(dHit, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(dfName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(dHit, newNode(NodeKind.Break, n.line, n.col));
          dIf.right = dHit;
          appendChild(dChkBlk, dIf);
          appendChild(bodyBlk, buildRangeLoop(diName, makeInt(0, n.line, n.col), makeIdentView(idxName, n.line, n.col), null, dChkBlk, n.line, n.col));
          let addIf = newNode(NodeKind.If, n.line, n.col);
          addIf.left = makeElabBin(TK_EQEQ, makeIdentView(dfName, n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col);
          let addBlk = newNode(NodeKind.Block, n.line, n.col);
          appendChild(addBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(idxName, n.line, n.col), n.line, n.col), makeIdentView(dvName, n.line, n.col), n.line, n.col), n.line, n.col));
          if (orderExpr != null) {
            appendChild(addBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(okName, makeIdentView(idxName, n.line, n.col), n.line, n.col), orderExpr, n.line, n.col), n.line, n.col));
          }
          appendChild(addBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(idxName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
          addIf.right = addBlk;
          appendChild(bodyBlk, addIf);
        } else {
          appendChild(bodyBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(idxName, n.line, n.col), n.line, n.col), nr, n.line, n.col), n.line, n.col));
          if (orderExpr != null) {
            appendChild(bodyBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(okName, makeIdentView(idxName, n.line, n.col), n.line, n.col), orderExpr, n.line, n.col), n.line, n.col));
          }
          appendChild(bodyBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(idxName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
        }
        let curStmt: AstNode = bodyBlk;
        if (condExpr != null) {
          let cIf = newNode(NodeKind.If, n.line, n.col);
          cIf.left = condExpr;
          cIf.right = curStmt;
          curStmt = cIf;
        }
        if (letHead != null) {
          let letWrap = newNode(NodeKind.Block, n.line, n.col);
          letWrap.firstChild = letHead;
          appendChild(letWrap, curStmt);
          curStmt = letWrap;
        }
        let ojn = optJoinNode;
        if (ojn != null) {
          let omName = makeElabTempName('o', 'm', 'a', tid);
          let ojWrap = newNode(NodeKind.Block, n.line, n.col);
          appendChild(ojWrap, makeLetView(omName, makeInt(0, n.line, n.col), n.line, n.col));
          let hitBlk = newNode(NodeKind.Block, n.line, n.col);
          appendChild(hitBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(omName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(hitBlk, cloneAstSubstIdent(curStmt, 0, 0, 0, 0));
          let ojInner: AstNode = hitBlk;
          let ojnr = ojn.right;
          if (ojnr != null) {
            let ojIf = newNode(NodeKind.If, n.line, n.col);
            ojIf.left = ojnr;
            ojIf.right = hitBlk;
            ojInner = ojIf;
          }
          appendChild(ojWrap, this.buildIterLoop(ojn.nameView(), ojn.left, null, ojInner, hoistBlk, n.line, n.col));
          let missIf = newNode(NodeKind.If, n.line, n.col);
          missIf.left = makeElabBin(TK_EQEQ, makeIdentView(omName, n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col);
          let missBlk = newNode(NodeKind.Block, n.line, n.col);
          appendChild(missBlk, makeLet(ojn.namePtr, ojn.nameLen, makeInt(0, n.line, n.col), n.line, n.col));
          appendChild(missBlk, curStmt);
          missIf.right = missBlk;
          appendChild(ojWrap, missIf);
          curStmt = ojWrap;
        }
        let jn = joinNode;
        if (jn != null) {
          let jBody: AstNode = curStmt;
          let jnr = jn.right;
          if (jnr != null) {
            let jIf = newNode(NodeKind.If, n.line, n.col);
            jIf.left = jnr;
            jIf.right = jBody;
            jBody = jIf;
          }
          curStmt = this.buildIterLoop(jn.nameView(), jn.left, null, jBody, hoistBlk, n.line, n.col);
        }
        let ef = extraFromNode;
        if (ef != null) {
          curStmt = this.buildIterLoop(ef.nameView(), ef.left, null, curStmt, hoistBlk, n.line, n.col);
        }
        appendChild(hoistBlk, this.buildIterLoop(n.nameView(), nl, null, curStmt, hoistBlk, n.line, n.col));

        if (orderExpr != null) {
          // In-place sort over [0.._qin_N]
          let siName = makeElabTempName('s', 'o', 'i', tid);
          let sjName = makeElabTempName('s', 'o', 'j', tid);
          let tkName = makeElabTempName('s', 't', 'k', tid);
          let tvName = makeElabTempName('s', 't', 'v', tid);
          let cmpOp = TK_LT if orderDesc != 0 else TK_GT;
          let swBlk = newNode(NodeKind.Block, n.line, n.col);
          appendChild(swBlk, makeLetView(tkName, makeElabIdx(okName, makeIdentView(siName, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(okName, makeIdentView(siName, n.line, n.col), n.line, n.col), makeElabIdx(okName, makeIdentView(sjName, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(okName, makeIdentView(sjName, n.line, n.col), n.line, n.col), makeIdentView(tkName, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeLetView(tvName, makeElabIdx(bufName, makeIdentView(siName, n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(siName, n.line, n.col), n.line, n.col), makeElabIdx(bufName, makeIdentView(sjName, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
          appendChild(swBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(sjName, n.line, n.col), n.line, n.col), makeIdentView(tvName, n.line, n.col), n.line, n.col), n.line, n.col));
          let swIf = newNode(NodeKind.If, n.line, n.col);
          swIf.left = makeElabBin(cmpOp, makeElabIdx(okName, makeIdentView(siName, n.line, n.col), n.line, n.col), makeElabIdx(okName, makeIdentView(sjName, n.line, n.col), n.line, n.col), n.line, n.col);
          swIf.right = swBlk;
          let innerSort = buildRangeLoop(sjName, makeElabBin(TK_PLUS, makeIdentView(siName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), makeIdentView(idxName, n.line, n.col), null, swIf, n.line, n.col);
          appendChild(hoistBlk, buildRangeLoop(siName, makeInt(0, n.line, n.col), makeIdentView(idxName, n.line, n.col), null, innerSort, n.line, n.col));
        }
      }

      // Post-collection offset & limit slicing on _qbf_N[0.._qin_N]
      if (offsetExpr != null) {
        let ofName = makeElabTempName('o', 'f', 'f', tid);
        let oiName = makeElabTempName('o', 'i', 't', tid);
        appendChild(hoistBlk, makeLetView(ofName, offsetExpr, n.line, n.col));
        let offPosIf = newNode(NodeKind.If, n.line, n.col);
        offPosIf.left = makeElabBin(TK_GT, makeIdentView(ofName, n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col);
        let offPosBlk = newNode(NodeKind.Block, n.line, n.col);
        let offClrIf = newNode(NodeKind.If, n.line, n.col);
        offClrIf.left = makeElabBin(TK_GTE, makeIdentView(ofName, n.line, n.col), makeIdentView(idxName, n.line, n.col), n.line, n.col);
        offClrIf.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(idxName, n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col), n.line, n.col);
        let offShiftBlk = newNode(NodeKind.Block, n.line, n.col);
        let newLenExpr = makeElabBin(TK_MINUS, makeIdentView(idxName, n.line, n.col), makeIdentView(ofName, n.line, n.col), n.line, n.col);
        appendChild(offShiftBlk, buildRangeLoop(oiName, makeInt(0, n.line, n.col), newLenExpr, null, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(oiName, n.line, n.col), n.line, n.col), makeElabIdx(bufName, makeElabBin(TK_PLUS, makeIdentView(oiName, n.line, n.col), makeIdentView(ofName, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        appendChild(offShiftBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(idxName, n.line, n.col), makeElabBin(TK_MINUS, makeIdentView(idxName, n.line, n.col), makeIdentView(ofName, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
        offClrIf.extra = offShiftBlk;
        appendChild(offPosBlk, offClrIf);
        offPosIf.right = offPosBlk;
        appendChild(hoistBlk, offPosIf);
      }
      if (limitExpr != null && (orderExpr != null || groupKeyExpr != null || offsetExpr != null)) {
        let lmName = makeElabTempName('l', 'm', 't', tid);
        appendChild(hoistBlk, makeLetView(lmName, limitExpr, n.line, n.col));
        let limIf = newNode(NodeKind.If, n.line, n.col);
        limIf.left = makeElabBin(TK_GT, makeIdentView(idxName, n.line, n.col), makeIdentView(lmName, n.line, n.col), n.line, n.col);
        limIf.right = makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(idxName, n.line, n.col), makeIdentView(lmName, n.line, n.col), n.line, n.col), n.line, n.col);
        appendChild(hoistBlk, limIf);
      }

      n.kind = NodeKind.Ident;
      n.namePtr = bufName.data as usize;
      n.nameLen = bufName.len as i32;
      n.left = null;
      n.right = null;
      n.firstChild = null;
      return true;
    }
    return false;
  }

  lowerExprComp(n: AstNode, hoistBlk: AstNode?): bool {
    let nl = n.left;
    let nr = n.right;
    let ne = n.extra;
    // Push-based fusion for nested comprehensions / comprehension over query
    if (isFusibleCompNode(n, true) && (isFusibleCompNode(nr, false) || isFusibleQueryNode(nr, false))) {
      if (this.lowerFusedQueryChain(n, hoistBlk)) return true;
    }
    this.lowerExprInStmt(nl, hoistBlk);
    this.lowerExprInStmt(nr, hoistBlk);
    if (ne != null) this.lowerExprInStmt(ne, hoistBlk);
    nr = n.right;
    if (nr != null && nr.kind == NodeKind.Range) {
      let isF64 = isLikelyFloatExpr(n.left);
      let elemSz = 8 if isF64 else 4;
      let tid = this.freshCompTempId();
      let isIncl = nr.op == 1;

      let loName = makeElabTempName('c', 'l', 'o', tid); // _clo_N
      appendChild(hoistBlk, makeLetView(loName, nr.left, n.line, n.col));

      let hiName = makeElabTempName('c', 'h', 'i', tid); // _chi_N
      appendChild(hoistBlk, makeLetView(hiName, nr.right, n.line, n.col));

      let diffExpr = makeElabBin(TK_MINUS, makeIdentView(hiName, n.line, n.col), makeIdentView(loName, n.line, n.col), n.line, n.col);
      let cntExpr = makeElabBin(TK_PLUS, diffExpr, makeInt(1, n.line, n.col), n.line, n.col) if isIncl else diffExpr;
      let diffExpr2 = makeElabBin(TK_MINUS, makeIdentView(hiName, n.line, n.col), makeIdentView(loName, n.line, n.col), n.line, n.col);
      let cntExpr2 = makeElabBin(TK_PLUS, diffExpr2, makeInt(1, n.line, n.col), n.line, n.col) if isIncl else diffExpr2;
      let safeCnt = newNode(NodeKind.Ternary, n.line, n.col);
      safeCnt.left = makeElabBin(TK_GT, cntExpr, makeInt(0, n.line, n.col), n.line, n.col);
      safeCnt.right = cntExpr2;
      safeCnt.extra = makeInt(1, n.line, n.col);

      let allocCall = newNode(NodeKind.Call, n.line, n.col);
      let allocNm = alloc(6);
      copyBytes(allocNm, "alloc" as usize, 5);
      (allocNm as u8*)[5] = 0 as u8;
      allocCall.left = makeIdent(allocNm, 5, n.line, n.col);
      appendChild(allocCall, makeElabBin(TK_STAR, safeCnt, makeInt(elemSz, n.line, n.col), n.line, n.col));

      let ptrTy = makeElabPtrType(isF64, n.line, n.col);
      let castAlloc = newNode(NodeKind.Cast, n.line, n.col);
      castAlloc.left = allocCall;
      castAlloc.typeNode = ptrTy;

      let bufName = makeElabTempName('c', 'b', 'f', tid); // _cbf_N
      appendChild(hoistBlk, makeElabLetView(bufName, makeElabPtrType(isF64, n.line, n.col), castAlloc, n.line, n.col));

      let idxName = makeElabTempName('c', 'i', 'x', tid); // _cix_N
      appendChild(hoistBlk, makeLetView(idxName, makeInt(0, n.line, n.col), n.line, n.col));

      let idxNode = newNode(NodeKind.Index, n.line, n.col);
      idxNode.left = makeIdentView(bufName, n.line, n.col);
      idxNode.right = makeIdentView(idxName, n.line, n.col);

      let storeAsg = newNode(NodeKind.Assign, n.line, n.col);
      storeAsg.op = TK_EQ;
      storeAsg.left = idxNode;
      storeAsg.right = n.left;
      let storeEs = newNode(NodeKind.ExprStmt, n.line, n.col);
      storeEs.left = storeAsg;

      let incAsg = newNode(NodeKind.Assign, n.line, n.col);
      incAsg.op = TK_PLUSEQ;
      incAsg.left = makeIdentView(idxName, n.line, n.col);
      incAsg.right = makeInt(1, n.line, n.col);
      let incEs = newNode(NodeKind.ExprStmt, n.line, n.col);
      incEs.left = incAsg;

      let bodyBlk = newNode(NodeKind.Block, n.line, n.col);
      let ntn = n.typeNode;
      if (ntn != null) {
        let limName = makeElabTempName('c', 'l', 'm', tid); // _clm_N
        appendChild(hoistBlk, makeLetView(limName, ntn, n.line, n.col));
        let brkIf = newNode(NodeKind.If, n.line, n.col);
        brkIf.left = makeElabBin(TK_GTE, makeIdentView(idxName, n.line, n.col), makeIdentView(limName, n.line, n.col), n.line, n.col);
        brkIf.right = newNode(NodeKind.Break, n.line, n.col);
        appendChild(bodyBlk, brkIf);
      }
      appendChild(bodyBlk, storeEs);
      appendChild(bodyBlk, incEs);

      let loopNode = buildRangeLoopCmp(n.nameView(), makeIdentView(loName, n.line, n.col), makeIdentView(hiName, n.line, n.col), isIncl, n.extra, bodyBlk, n.line, n.col);
      appendChild(hoistBlk, loopNode);

      n.kind = NodeKind.Ident;
      n.namePtr = bufName.data as usize;
      n.nameLen = bufName.len as i32;
      n.left = null;
      n.right = null;
      n.extra = null;
      return true;
    }
    return false;
  }
}
