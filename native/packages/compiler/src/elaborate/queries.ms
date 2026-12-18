// SPDX-License-Identifier: AGPL-3.0-or-later
// Elaboration for f-strings, path expressions, graph queries, and comprehensions.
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
  cloneAstSubstGroup,
  cloneAstSubstIdent,
  emitElabIntToBuf,
  isLikelyFloatExpr,
  makeElabAllocCall,
  makeElabAssign,
  makeElabBin,
  makeElabCast,
  makeElabExprStmt,
  makeElabFloat,
  makeElabI32Type,
  makeElabIdx,
  makeElabLetView,
  makeElabPtrType,
  makeElabTempName,
  makeElabU8PtrType,
  makeElabUsizeType,
  parseFstrAdd,
} from "./util";
import {} from "./exprs";

class QueryClauseRev {
  node: AstNode;
  prev: QueryClauseRev?;
}

export extend Elaborator {
  lowerExprFstr(n: AstNode, hoistBlk: AstNode?): void {
    let hasInterp = false;
    let fi = 0;
    while (fi < n.nameLen) {
      if ((n.namePtr as u8*)[fi] == '{') { hasInterp = true; break; }
      fi += 1;
    }
    if (!hasInterp) {
      n.kind = NodeKind.Str;
      return;
    }
    let tid = this.freshCompTempId();
    let bufName = makeElabTempName('f', 's', 'b', tid); // _fsb_N
    let posName = makeElabTempName('f', 's', 'p', tid); // _fsp_N

    let castAlloc = newNode(NodeKind.Cast, n.line, n.col);
    castAlloc.left = makeElabAllocCall(makeInt(256, n.line, n.col), n.line, n.col);
    castAlloc.typeNode = makeElabU8PtrType(n.line, n.col);
    appendChild(hoistBlk, makeElabLetView(bufName, makeElabU8PtrType(n.line, n.col), castAlloc, n.line, n.col));
    appendChild(hoistBlk, makeLetView(posName, makeInt(0, n.line, n.col), n.line, n.col));

    fi = 0;
    while (fi < n.nameLen) {
      let chByte = (n.namePtr as u8*)[fi];
      if (chByte == '{') {
        let start = fi + 1;
        let depthP = 0;
        let colonPos = -1;
        while (fi < n.nameLen) {
          let cb = (n.namePtr as u8*)[fi];
          if (cb == '}' && depthP == 0) break;
          if (cb == '(' || cb == '[') depthP += 1;
          else if ((cb == ')' || cb == ']') && depthP > 0) depthP -= 1;
          else if (cb == ':' && depthP == 0) colonPos = fi;
          fi += 1;
        }
        let exprEnd = colonPos if colonPos >= start else fi;
        let exprLen = exprEnd - start;
        let fmtKind = 0; // 0=auto, 1=f64, 2=str, 3=bool, 4=i32
        if (colonPos >= start && colonPos + 1 < fi) {
          let fc = (n.namePtr as u8*)[colonPos + 1];
          if (fc == 'f') fmtKind = 1;
          else if (fc == 's') fmtKind = 2;
          else if (fc == 'b') fmtKind = 3;
          else if (fc == 'd') fmtKind = 4;
        }
        if (exprLen > 0) {
          let subTid = this.freshCompTempId();
          let pPos = alloc(4) as i32*;
          pPos[0] = 0;
          let parsedExpr = parseFstrAdd(StringView.new(n.namePtr + (start as usize), exprLen as isize), pPos, n.line, n.col);
          if (fmtKind == 0) fmtKind = this.inferTypeKindFromAst(null, parsedExpr);
          this.lowerExprInStmt(parsedExpr, hoistBlk);

          if (fmtKind == 2) {
            let sName = makeElabTempName('f', 's', 's', subTid); // _fss_N
            let siName = makeElabTempName('f', 's', 'i', subTid); // _fsi_N
            appendChild(hoistBlk, makeElabLetView(sName, makeElabU8PtrType(n.line, n.col), makeElabCast(parsedExpr, makeElabU8PtrType(n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlk, makeLetView(siName, makeInt(0, n.line, n.col), n.line, n.col));
            let sLoop = newNode(NodeKind.While, n.line, n.col);
            sLoop.left = makeElabBin(TK_NEQ, makeElabIdx(sName, makeIdentView(siName, n.line, n.col), n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col);
            let sBlk = newNode(NodeKind.Block, n.line, n.col);
            appendChild(sBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, n.line, n.col), n.line, n.col), makeElabIdx(sName, makeIdentView(siName, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(sBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(sBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(siName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
            sLoop.right = sBlk;
            appendChild(hoistBlk, sLoop);
          } else if (fmtKind == 1) {
            let fName = makeElabTempName('f', 's', 'f', subTid); // _fsf_N
            let ipName = makeElabTempName('f', 's', 'q', subTid); // _fsq_N
            let fpName = makeElabTempName('f', 's', 'r', subTid); // _fsr_N
            let f64Ty = newNode(NodeKind.TypeNamed, n.line, n.col);
            f64Ty.namePtr = "f64" as usize; // "f64"
            f64Ty.nameLen = 3;
            appendChild(hoistBlk, makeElabLetView(fName, f64Ty, parsedExpr, n.line, n.col));
            let fNegIf = newNode(NodeKind.If, n.line, n.col);
            fNegIf.left = makeElabBin(TK_LT, makeIdentView(fName, n.line, n.col), makeElabFloat(0.0, n.line, n.col), n.line, n.col);
            let fNegBlk = newNode(NodeKind.Block, n.line, n.col);
            appendChild(fNegBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, n.line, n.col), n.line, n.col), makeInt('-', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fNegBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fNegBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeIdentView(fName, n.line, n.col), makeElabBin(TK_MINUS, makeElabFloat(0.0, n.line, n.col), makeIdentView(fName, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
            fNegIf.right = fNegBlk;
            appendChild(hoistBlk, fNegIf);

            appendChild(hoistBlk, makeElabLetView(ipName, makeElabI32Type(n.line, n.col), makeElabCast(makeIdentView(fName, n.line, n.col), makeElabI32Type(n.line, n.col), n.line, n.col), n.line, n.col));
            let subTid2 = this.freshCompTempId();
            emitElabIntToBuf(bufName, posName, makeIdentView(ipName, n.line, n.col), hoistBlk, subTid2, n.line, n.col);
            appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, n.line, n.col), n.line, n.col), makeInt('.', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));

            let f64Ty2 = newNode(NodeKind.TypeNamed, n.line, n.col);
            f64Ty2.namePtr = "f64" as usize;
            f64Ty2.nameLen = 3;
            let fracPart = makeElabBin(TK_MINUS, makeIdentView(fName, n.line, n.col), makeElabCast(makeIdentView(ipName, n.line, n.col), f64Ty2, n.line, n.col), n.line, n.col);
            let scaled = makeElabBin(TK_PLUS, makeElabBin(TK_STAR, fracPart, makeElabFloat(100.0, n.line, n.col), n.line, n.col), makeElabFloat(0.5, n.line, n.col), n.line, n.col);
            appendChild(hoistBlk, makeElabLetView(fpName, makeElabI32Type(n.line, n.col), makeElabCast(scaled, makeElabI32Type(n.line, n.col), n.line, n.col), n.line, n.col));
            let d10 = makeElabBin(TK_SLASH, makeIdentView(fpName, n.line, n.col), makeInt(10, n.line, n.col), n.line, n.col);
            let d1 = makeElabBin(TK_MINUS, makeIdentView(fpName, n.line, n.col), makeElabBin(TK_STAR, d10, makeInt(10, n.line, n.col), n.line, n.col), n.line, n.col);
            appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, n.line, n.col), n.line, n.col), makeElabBin(TK_PLUS, makeInt('0', n.line, n.col), makeElabBin(TK_SLASH, makeIdentView(fpName, n.line, n.col), makeInt(10, n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, n.line, n.col), n.line, n.col), makeElabBin(TK_PLUS, makeInt('0', n.line, n.col), d1, n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
          } else if (fmtKind == 3) {
            let bIf = newNode(NodeKind.If, n.line, n.col);
            bIf.left = makeElabBin(TK_NEQ, parsedExpr, makeInt(0, n.line, n.col), n.line, n.col);
            let tBlk = newNode(NodeKind.Block, n.line, n.col);
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, n.line, n.col), n.line, n.col), makeInt('t', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeElabBin(TK_PLUS, makeIdentView(posName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col), makeInt('r', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeElabBin(TK_PLUS, makeIdentView(posName, n.line, n.col), makeInt(2, n.line, n.col), n.line, n.col), n.line, n.col), makeInt('u', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeElabBin(TK_PLUS, makeIdentView(posName, n.line, n.col), makeInt(3, n.line, n.col), n.line, n.col), n.line, n.col), makeInt('e', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(tBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, n.line, n.col), makeInt(4, n.line, n.col), n.line, n.col), n.line, n.col));
            let fBlk = newNode(NodeKind.Block, n.line, n.col);
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, n.line, n.col), n.line, n.col), makeInt('f', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeElabBin(TK_PLUS, makeIdentView(posName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col), makeInt('a', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeElabBin(TK_PLUS, makeIdentView(posName, n.line, n.col), makeInt(2, n.line, n.col), n.line, n.col), n.line, n.col), makeInt('l', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeElabBin(TK_PLUS, makeIdentView(posName, n.line, n.col), makeInt(3, n.line, n.col), n.line, n.col), n.line, n.col), makeInt('s', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeElabBin(TK_PLUS, makeIdentView(posName, n.line, n.col), makeInt(4, n.line, n.col), n.line, n.col), n.line, n.col), makeInt('e', n.line, n.col), n.line, n.col), n.line, n.col));
            appendChild(fBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, n.line, n.col), makeInt(5, n.line, n.col), n.line, n.col), n.line, n.col));
            bIf.right = tBlk;
            bIf.extra = fBlk;
            appendChild(hoistBlk, bIf);
          } else {
            emitElabIntToBuf(bufName, posName, parsedExpr, hoistBlk, subTid, n.line, n.col);
          }
        }
        if (fi < n.nameLen) fi += 1;
        continue;
      }
      appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, n.line, n.col), n.line, n.col), makeInt(chByte as i32, n.line, n.col), n.line, n.col), n.line, n.col));
      appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_PLUSEQ, makeIdentView(posName, n.line, n.col), makeInt(1, n.line, n.col), n.line, n.col), n.line, n.col));
      fi += 1;
    }
    appendChild(hoistBlk, makeElabExprStmt(makeElabAssign(TK_EQ, makeElabIdx(bufName, makeIdentView(posName, n.line, n.col), n.line, n.col), makeInt(0, n.line, n.col), n.line, n.col), n.line, n.col));
    n.kind = NodeKind.Ident;
    n.namePtr = bufName.data as usize;
    n.nameLen = bufName.len as i32;
  }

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

  lowerExprQuery(n: AstNode, hoistBlk: AstNode?): bool {
    // Handles both `from x in src [join/where/group/order/limit] select expr` (intVal==0)
    // and SPARQL/Datalog `query { a in src1; b in src2; where cond; select expr }` (intVal==1)
    let nl = n.left;
    let nr = n.right;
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
    this.lowerExprInStmt(nl, hoistBlk);
    this.lowerExprInStmt(nr, hoistBlk);
    if (ne != null) this.lowerExprInStmt(ne, hoistBlk);
    nr = n.right;
    if (nr != null && nr.kind == NodeKind.Range) {
      let isF64 = isLikelyFloatExpr(n.left);
      let elemSz = 8 if isF64 else 4;
      let tid = this.freshCompTempId();

      let loName = makeElabTempName('c', 'l', 'o', tid); // _clo_N
      appendChild(hoistBlk, makeLetView(loName, nr.left, n.line, n.col));

      let hiName = makeElabTempName('c', 'h', 'i', tid); // _chi_N
      appendChild(hoistBlk, makeLetView(hiName, nr.right, n.line, n.col));

      let cntExpr = makeElabBin(TK_MINUS, makeIdentView(hiName, n.line, n.col), makeIdentView(loName, n.line, n.col), n.line, n.col);
      let safeCnt = newNode(NodeKind.Ternary, n.line, n.col);
      safeCnt.left = makeElabBin(TK_GT, cntExpr, makeInt(0, n.line, n.col), n.line, n.col);
      safeCnt.right = makeElabBin(TK_MINUS, makeIdentView(hiName, n.line, n.col), makeIdentView(loName, n.line, n.col), n.line, n.col);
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

      let loopNode = buildRangeLoop(n.nameView(), makeIdentView(loName, n.line, n.col), makeIdentView(hiName, n.line, n.col), n.extra, bodyBlk, n.line, n.col);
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
