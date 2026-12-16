// SPDX-License-Identifier: AGPL-3.0-or-later
// Compile-time Ontology Classification, Consistency Verification, & Datalog Materialization.
import { alloc, host_eprint, sliceEq } from "../../stage0/arena";
import {
  AstNode,
  NK_BINARY,
  NK_CALL,
  NK_ENTITY,
  NK_FN,
  NK_IDENT,
  NK_IF,
  NK_INT,
  NK_IS,
  NK_METACLASS,
  NK_QUERY,
  NK_STR,
  NK_SYM_BLOCK,
} from "../../stage0/ast";
import { TK_ANDAND } from "../../stage0/lexer";
import { CERR_ONTOLOGY_ERROR, checkErrorCode } from "../../stage0/checker";
import {
  OntologyModel,
  ontoAddFact,
  ontoAddJoinRule,
  ontoAddNegRule,
  ontoAddSubClass,
  ontoAreDisjoint,
  ontoCheckBundle,
  ontoClassify,
  ontoDispatchAxiom,
  ontoDynamicNew,
  ontoEvalRules,
  ontoFindSymbol,
  ontoHasFact,
  ontoIntern,
  ontoIsSubtype,
} from "../../std/formal/ontology";
import { TypeReasoner } from "../../std/formal/reasoner";

let gSharedTaxPtr: usize = 0;
let gSharedNames: ptr<usize> = 0 as ptr<usize>;
let gSharedLens: ptr<i32> = 0 as ptr<i32>;
let gSharedCnt: i32 = 0;

export function verifyOntologySharedTaxPtr(): usize { return gSharedTaxPtr; }
export function verifyOntologySharedNames(): ptr<usize> { return gSharedNames; }
export function verifyOntologySharedLens(): ptr<i32> { return gSharedLens; }
export function verifyOntologySharedCount(): i32 { return gSharedCnt; }

@unsafe
function getAstSlot(arr: usize, idx: i32): usize {
  return load<i64>(arr + ((idx * 8) as usize)) as usize;
}

@unsafe
function setAstSlot(arr: usize, idx: i32, val: usize): void {
  store<i64>(arr + ((idx * 8) as usize), val as i64);
}

@unsafe
function getAstI32(arr: usize, idx: i32): i32 {
  return load<i32>(arr + ((idx * 4) as usize));
}

@unsafe
function setAstI32(arr: usize, idx: i32, val: i32): void {
  store<i32>(arr + ((idx * 4) as usize), val);
}

function isBlkName(ptr: usize, len: i32, lit: usize, litLen: i32): bool {
  return sliceEq(ptr, len, lit, litLen);
}

function internAstArg(oPtr: usize, argPtr: usize): i32 {
  if (argPtr == 0) return 0;
  let n: AstNode = changetype<AstNode>(argPtr);
  if (n.kind == NK_INT) return n.intVal;
  if ((n.kind == NK_IDENT || n.kind == NK_STR) && n.nameLen > 0) {
    return ontoIntern(oPtr, n.namePtr, n.nameLen);
  }
  return 0;
}

function findAstVar(varsPtr: usize, varLens: usize, varCount: i32, namePtr: usize, nameLen: i32): i32 {
  for (let i: i32 = 0; i < varCount; i++) {
    if (sliceEq(getAstSlot(varsPtr, i), getAstI32(varLens, i), namePtr, nameLen)) return i;
  }
  return -1;
}

function lowerAstRuleCall(oPtr: usize, callPtr: usize): void {
  let c: AstNode = changetype<AstNode>(callPtr);
  if (c.kind != NK_CALL || c.left == 0) return;
  let callee: AstNode = changetype<AstNode>(c.left);
  if (!sliceEq(callee.namePtr, callee.nameLen, "rule" as usize, 4) &&
      !sliceEq(callee.namePtr, callee.nameLen, "infer" as usize, 5)) return;

  let headPtr: usize = c.firstChild;
  if (headPtr == 0) return;
  let head: AstNode = changetype<AstNode>(headPtr);
  if (head.kind != NK_CALL || head.left == 0) return;
  let headCallee: AstNode = changetype<AstNode>(head.left);

  let b1Ptr: usize = head.next;
  if (b1Ptr == 0) return;
  let b1: AstNode = changetype<AstNode>(b1Ptr);
  if (b1.kind != NK_CALL || b1.left == 0) return;
  let b1Callee: AstNode = changetype<AstNode>(b1.left);

  let b2Ptr: usize = b1.next;
  let isNeg: bool = false;
  let b2NodePtr: usize = b2Ptr;
  if (b2Ptr != 0) {
    let b2Check: AstNode = changetype<AstNode>(b2Ptr);
    if (b2Check.kind == NK_CALL && b2Check.left != 0) {
      let nc: AstNode = changetype<AstNode>(b2Check.left);
      if (sliceEq(nc.namePtr, nc.nameLen, "not" as usize, 3)) {
        isNeg = true;
        b2NodePtr = b2Check.firstChild;
      }
    }
  }

  let headPred: i32 = ontoIntern(oPtr, headCallee.namePtr, headCallee.nameLen);
  let b1Pred: i32 = ontoIntern(oPtr, b1Callee.namePtr, b1Callee.nameLen);
  let b2Pred: i32 = -1;
  if (b2NodePtr != 0) {
    let b2: AstNode = changetype<AstNode>(b2NodePtr);
    if (b2.kind == NK_CALL && b2.left != 0) {
      let b2Callee: AstNode = changetype<AstNode>(b2.left);
      b2Pred = ontoIntern(oPtr, b2Callee.namePtr, b2Callee.nameLen);
    }
  }

  let b1Vars: usize = alloc(24);
  let b1Lens: usize = alloc(12);
  let b1Cnt: i32 = 0;
  let a: usize = b1.firstChild;
  while (a != 0 && b1Cnt < 3) {
    let an: AstNode = changetype<AstNode>(a);
    setAstSlot(b1Vars, b1Cnt, an.namePtr);
    setAstI32(b1Lens, b1Cnt, an.nameLen);
    b1Cnt += 1;
    a = an.next;
  }

  let b2Vars: usize = alloc(24);
  let b2Lens: usize = alloc(12);
  let b2Cnt: i32 = 0;
  if (b2Pred > 0 && b2NodePtr != 0) {
    let b2: AstNode = changetype<AstNode>(b2NodePtr);
    a = b2.firstChild;
    while (a != 0 && b2Cnt < 3) {
      let an: AstNode = changetype<AstNode>(a);
      setAstSlot(b2Vars, b2Cnt, an.namePtr);
      setAstI32(b2Lens, b2Cnt, an.nameLen);
      b2Cnt += 1;
      a = an.next;
    }
  }

  let j1s1: i32 = 0;
  let j1s2: i32 = 0;
  let j2s1: i32 = 0;
  let j2s2: i32 = 0;
  if (b2Pred > 0) {
    for (let i: i32 = 0; i < b1Cnt; i++) {
      let m: i32 = findAstVar(b2Vars, b2Lens, b2Cnt, getAstSlot(b1Vars, i), getAstI32(b1Lens, i));
      if (m >= 0) {
        if (j1s1 == 0) { j1s1 = i + 1; j1s2 = m + 1; }
        else if (j2s1 == 0) { j2s1 = i + 1; j2s2 = m + 1; }
      }
    }
  }

  let hSrc: ptr<i32> = alloc(12) as ptr<i32>;
  hSrc[0] = 0; hSrc[1] = 0; hSrc[2] = 0;
  let ha: usize = head.firstChild;
  let hi: i32 = 0;
  while (ha != 0 && hi < 3) {
    let han: AstNode = changetype<AstNode>(ha);
    let idx1: i32 = findAstVar(b1Vars, b1Lens, b1Cnt, han.namePtr, han.nameLen);
    if (idx1 >= 0) {
      hSrc[hi] = idx1 + 1;
    } else if (b2Pred > 0 && !isNeg) {
      let idx2: i32 = findAstVar(b2Vars, b2Lens, b2Cnt, han.namePtr, han.nameLen);
      if (idx2 >= 0) hSrc[hi] = idx2 + 4;
    }
    hi += 1;
    ha = han.next;
  }

  if (isNeg && b2Pred > 0) {
    ontoAddNegRule(oPtr, 1, headPred, b1Pred, b2Pred, j1s1, j1s2, j2s1, j2s2, hSrc[0], hSrc[1], hSrc[2]);
  } else {
    ontoAddJoinRule(oPtr, 0, headPred, b1Pred, b2Pred, j1s1, j1s2, hSrc[0], hSrc[1], hSrc[2]);
  }
}

function lowerAstAxiomCall(oPtr: usize, callPtr: usize): bool {
  let n: AstNode = changetype<AstNode>(callPtr);
  if (n.kind != NK_CALL || n.left == 0) return false;
  let callee: AstNode = changetype<AstNode>(n.left);
  let arg1Ptr: usize = n.firstChild;
  if (arg1Ptr == 0) return false;
  let arg2Ptr: usize = changetype<AstNode>(arg1Ptr).next;
  let arg3Ptr: usize = arg2Ptr != 0 ? changetype<AstNode>(arg2Ptr).next : 0;
  return ontoDispatchAxiom(
    oPtr,
    callee.namePtr,
    callee.nameLen,
    internAstArg(oPtr, arg1Ptr),
    arg2Ptr != 0 ? internAstArg(oPtr, arg2Ptr) : 0,
    arg3Ptr != 0 ? internAstArg(oPtr, arg3Ptr) : 0,
    arg2Ptr != 0,
    arg3Ptr != 0
  );
}

function lowerAstFactCall(oPtr: usize, callPtr: usize): void {
  let n: AstNode = changetype<AstNode>(callPtr);
  if (n.kind != NK_CALL || n.left == 0) return;
  let callee: AstNode = changetype<AstNode>(n.left);
  let predId: i32 = ontoIntern(oPtr, callee.namePtr, callee.nameLen);
  let a1: i32 = 0;
  let a2: i32 = 0;
  let a3: i32 = 0;
  let cur: usize = n.firstChild;
  if (cur != 0) {
    a1 = internAstArg(oPtr, cur);
    cur = changetype<AstNode>(cur).next;
    if (cur != 0) {
      a2 = internAstArg(oPtr, cur);
      cur = changetype<AstNode>(cur).next;
      if (cur != 0) {
        a3 = internAstArg(oPtr, cur);
      }
    }
  }
  ontoAddFact(oPtr, predId, a1, a2, a3, 1);
}

function checkFactCallMatches(oPtr: usize, callPtr: usize): bool {
  let n: AstNode = changetype<AstNode>(callPtr);
  if (n.kind != NK_CALL || n.left == 0) return false;
  let callee: AstNode = changetype<AstNode>(n.left);
  let predId: i32 = ontoFindSymbol(oPtr, callee.namePtr, callee.nameLen);
  if (predId <= 0) return false;
  let a1: i32 = 0;
  let a2: i32 = 0;
  let a3: i32 = 0;
  let cur: usize = n.firstChild;
  if (cur != 0) {
    a1 = internAstArg(oPtr, cur);
    cur = changetype<AstNode>(cur).next;
    if (cur != 0) {
      a2 = internAstArg(oPtr, cur);
      cur = changetype<AstNode>(cur).next;
      if (cur != 0) {
        a3 = internAstArg(oPtr, cur);
      }
    }
  }
  return ontoHasFact(oPtr, predId, a1, a2, a3);
}

@unsafe
export function verifyOntologyProgram(progPtr: usize): i32 {
  gSharedTaxPtr = 0;
  gSharedCnt = 0;
  if (progPtr == 0) return 0;
  let oPtr: usize = ontoDynamicNew();
  let hasOntologyContent: bool = false;
  let lastAxiomNode: usize = 0;

  let cur: usize = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_ENTITY && d.typeNode != 0) {
      let metaRef: AstNode = changetype<AstNode>(d.typeNode);
      if (metaRef.nameLen > 0) {
        let mCur: usize = changetype<AstNode>(progPtr).firstChild;
        while (mCur != 0) {
          let md: AstNode = changetype<AstNode>(mCur);
          if (md.kind == NK_METACLASS && sliceEq(md.namePtr, md.nameLen, metaRef.namePtr, metaRef.nameLen)) {
            let mf: usize = md.firstChild;
            while (mf != 0) {
              let mfN: AstNode = changetype<AstNode>(mf);
              if ((mfN.kind == NK_FIELD || mfN.kind == NK_PROP) && mfN.right == 0 && mfN.nameLen > 0) {
                let foundField: bool = false;
                let ef: usize = d.firstChild;
                while (ef != 0) {
                  let efN: AstNode = changetype<AstNode>(ef);
                  if ((efN.kind == NK_FIELD || efN.kind == NK_PROP) && efN.right != 0 && sliceEq(efN.namePtr, efN.nameLen, mfN.namePtr, mfN.nameLen)) {
                    foundField = true;
                    break;
                  }
                  ef = efN.next;
                }
                if (!foundField) {
                  checkErrorCode(d, CERR_ONTOLOGY_ERROR, 0, 0);
                }
              }
              mf = mfN.next;
            }
            break;
          }
          mCur = md.next;
        }
      }
    }
    if ((d.kind == NK_ENTITY || d.kind == NK_METACLASS) && d.nameLen > 0) {
      let cid: i32 = ontoIntern(oPtr, d.namePtr, d.nameLen);
      if (d.left != 0) {
        let baseRef: AstNode = changetype<AstNode>(d.left);
        if (baseRef.nameLen > 0) {
          let pid: i32 = ontoIntern(oPtr, baseRef.namePtr, baseRef.nameLen);
          ontoAddSubClass(oPtr, cid, pid);
        }
      }
      if (d.typeNode != 0) {
        let metaRef: AstNode = changetype<AstNode>(d.typeNode);
        if (metaRef.nameLen > 0) {
          let pid: i32 = ontoIntern(oPtr, metaRef.namePtr, metaRef.nameLen);
          ontoAddSubClass(oPtr, cid, pid);
        }
      }

      let ch: usize = d.firstChild;
      while (ch != 0) {
        let blk: AstNode = changetype<AstNode>(ch);
        if (blk.kind == NK_SYM_BLOCK) {
          let isAxiom: bool =
            isBlkName(blk.namePtr, blk.nameLen, "axiom" as usize, 5) ||
            isBlkName(blk.namePtr, blk.nameLen, "axioms" as usize, 6);
          let isRules: bool =
            isBlkName(blk.namePtr, blk.nameLen, "rules" as usize, 5) ||
            isBlkName(blk.namePtr, blk.nameLen, "rule" as usize, 4);
          let isFacts: bool = isBlkName(blk.namePtr, blk.nameLen, "facts" as usize, 5);
          if (isAxiom || isRules || isFacts) {
            hasOntologyContent = true;
            let ex: usize = blk.firstChild;
            while (ex != 0) {
              if (isAxiom) {
                if (lowerAstAxiomCall(oPtr, ex)) lastAxiomNode = ex;
              } else if (isRules) {
                lowerAstRuleCall(oPtr, ex);
              } else if (isFacts) {
                lowerAstFactCall(oPtr, ex);
              }
              ex = changetype<AstNode>(ex).next;
            }
          }
        }
        ch = blk.next;
      }
    }
    cur = d.next;
  }

  if (!hasOntologyContent) return 0;

  let errs: i32 = 0;
  let consistent: bool = ontoClassify(oPtr);
  if (!consistent) {
    if (lastAxiomNode != 0) checkErrorCode(changetype<AstNode>(lastAxiomNode), CERR_ONTOLOGY_ERROR, 0, 0);
    errs += 1;
  }

  // Expose classified TaxonomyIndex to verify-requires.ms so entity/axiom subtypes are shared
  let om: OntologyModel = changetype<OntologyModel>(oPtr);
  gSharedTaxPtr = changetype<TypeReasoner>(om.reasonerPtr).taxPtr;
  gSharedNames = om.symPtrs as ptr<usize>;
  gSharedLens = om.symLens as ptr<i32>;
  gSharedCnt = om.symCount + 1;

  ontoEvalRules(oPtr);

  // Evaluate ontology assertions in `require { ... }` blocks
  cur = changetype<AstNode>(progPtr).firstChild;
  while (cur != 0) {
    let d: AstNode = changetype<AstNode>(cur);
    if (d.kind == NK_ENTITY || d.kind == NK_METACLASS) {
      let ch: usize = d.firstChild;
      while (ch != 0) {
        let blk: AstNode = changetype<AstNode>(ch);
        if (blk.kind == NK_SYM_BLOCK && isBlkName(blk.namePtr, blk.nameLen, "require" as usize, 7)) {
          let ex: usize = blk.firstChild;
          while (ex != 0) {
            let exNode: AstNode = changetype<AstNode>(ex);
            if (exNode.kind == NK_CALL && exNode.left != 0) {
              let callee: AstNode = changetype<AstNode>(exNode.left);
              if (sliceEq(callee.namePtr, callee.nameLen, "consistent" as usize, 10)) {
                if (!consistent) {
                  checkError(exNode);
                  errs += 1;
                }
              } else if (sliceEq(callee.namePtr, callee.nameLen, "closedWorld" as usize, 11)) {
                if (!ontoCheckBundle(oPtr)) {
                  checkError(exNode);
                  errs += 1;
                }
              } else if (sliceEq(callee.namePtr, callee.nameLen, "subClass" as usize, 8) ||
                         sliceEq(callee.namePtr, callee.nameLen, "subClassOf" as usize, 10)) {
                let a1: usize = exNode.firstChild;
                let a2: usize = a1 != 0 ? changetype<AstNode>(a1).next : 0;
                if (!ontoIsSubtype(oPtr, internAstArg(oPtr, a1), internAstArg(oPtr, a2))) {
                  checkError(exNode);
                  errs += 1;
                }
              } else if (sliceEq(callee.namePtr, callee.nameLen, "hasFact" as usize, 7)) {
                if (exNode.firstChild == 0 || !checkFactCallMatches(oPtr, exNode.firstChild)) {
                  checkError(exNode);
                  errs += 1;
                }
              } else if (sliceEq(callee.namePtr, callee.nameLen, "not" as usize, 3)) {
                let inner: usize = exNode.firstChild;
                if (inner != 0) {
                  let inNode: AstNode = changetype<AstNode>(inner);
                  if (inNode.kind == NK_CALL && inNode.left != 0) {
                    let inc: AstNode = changetype<AstNode>(inNode.left);
                    if (sliceEq(inc.namePtr, inc.nameLen, "hasFact" as usize, 7)) {
                      if (inNode.firstChild != 0 && checkFactCallMatches(oPtr, inNode.firstChild)) {
                        checkError(exNode);
                        errs += 1;
                      }
                    } else if (checkFactCallMatches(oPtr, inner)) {
                      checkError(exNode);
                      errs += 1;
                    }
                  }
                }
              }
            }
            ex = exNode.next;
          }
        }
        ch = blk.next;
      }
    }
    cur = d.next;
  }

  // Warn on unsatisfiable FLWOR `where` predicates (e.g. `x is A && x is B` for disjoint A, B)
  if (oPtr != 0 && changetype<OntologyModel>(oPtr).disjointCount > 0) {
    let fcur: usize = changetype<AstNode>(progPtr).firstChild;
    while (fcur != 0) {
      let fd: AstNode = changetype<AstNode>(fcur);
      if (fd.kind == NK_FN) {
        scanAstForQueryWarnings(oPtr, fcur);
      }
      fcur = fd.next;
    }
  }

  return errs;
}

fn collectAndIsTerms(
  exprPtr: usize,
  varPtrs: usize,
  varLens: usize,
  symIds: usize,
  cnt: i32,
  oPtr: usize
): i32 {
  if (exprPtr == 0 || cnt >= 16) return cnt;
  let n: AstNode = changetype<AstNode>(exprPtr);
  if (n.kind == NK_BINARY && n.op == TK_ANDAND) {
    cnt = collectAndIsTerms(n.left, varPtrs, varLens, symIds, cnt, oPtr);
    cnt = collectAndIsTerms(n.right, varPtrs, varLens, symIds, cnt, oPtr);
    return cnt;
  }
  if (n.kind == NK_IS && n.left != 0 && n.typeNode != 0) {
    let lhs: AstNode = changetype<AstNode>(n.left);
    let ty: AstNode = changetype<AstNode>(n.typeNode);
    if (lhs.kind == NK_IDENT && ty.nameLen > 0) {
      let tid: i32 = ontoFindSymbol(oPtr, ty.namePtr, ty.nameLen);
      if (tid > 0 && cnt < 16) {
        store<usize>(varPtrs + (cnt as usize) * 8, lhs.namePtr);
        store<i32>(varLens + (cnt as usize) * 4, lhs.nameLen);
        store<i32>(symIds + (cnt as usize) * 4, tid);
        return cnt + 1;
      }
    }
  }
  return cnt;
}

fn checkWherePredicateDisjoint(oPtr: usize, exprPtr: usize): void {
  if (exprPtr == 0) return;
  let varPtrs: usize = alloc(16 * 8);
  let varLens: usize = alloc(16 * 4);
  let symIds: usize = alloc(16 * 4);
  let cnt: i32 = collectAndIsTerms(exprPtr, varPtrs, varLens, symIds, 0, oPtr);
  for (let i: i32 = 0; i < cnt; i++) {
    let vp1: usize = load<usize>(varPtrs + (i as usize) * 8);
    let vl1: i32 = load<i32>(varLens + (i as usize) * 4);
    let s1: i32 = load<i32>(symIds + (i as usize) * 4);
    for (let j: i32 = i + 1; j < cnt; j++) {
      let vp2: usize = load<usize>(varPtrs + (j as usize) * 8);
      let vl2: i32 = load<i32>(varLens + (j as usize) * 4);
      let s2: i32 = load<i32>(symIds + (j as usize) * 4);
      if (sliceEq(vp1, vl1, vp2, vl2) && ontoAreDisjoint(oPtr, s1, s2)) {
        host_eprint("warning: unsatisfiable query predicate (disjoint ontology types)\n" as usize, 62);
        return;
      }
    }
  }
}

fn scanAstForQueryWarnings(oPtr: usize, nodePtr: usize): void {
  if (nodePtr == 0) return;
  let n: AstNode = changetype<AstNode>(nodePtr);
  if (n.kind == NK_IF) {
    checkWherePredicateDisjoint(oPtr, n.left);
  }
  if (n.kind == NK_QUERY) {
    let cl: usize = n.firstChild;
    while (cl != 0) {
      let c: AstNode = changetype<AstNode>(cl);
      if (c.op == 1) {
        checkWherePredicateDisjoint(oPtr, c.left);
      }
      cl = c.next;
    }
  }
  scanAstForQueryWarnings(oPtr, n.left);
  scanAstForQueryWarnings(oPtr, n.right);
  scanAstForQueryWarnings(oPtr, n.extra);
  let ch: usize = n.firstChild;
  while (ch != 0) {
    scanAstForQueryWarnings(oPtr, ch);
    ch = changetype<AstNode>(ch).next;
  }
}
