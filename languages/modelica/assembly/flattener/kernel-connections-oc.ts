// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  ExprKind,
  EXPR_STRIDE,
  EXPR_LEFT,
  ExprAccessor,
  EqAccessor,
} from "../dae";
import { createMap64, UnmanagedMap64 } from "../hashmap";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import {
  locIsNull,
  locType,
  locFirstChild,
  locNextSibling,
  locFindChild,
  locFindDescendant,
  locFindMatchingDescendant,
  locParseInt,
} from "./cst";
import { internStaticString, poolMatchesSimple, stripTrailingSubscriptsId } from "./strings";
import { findClassDefinitionLoc } from "./cst-lookup";
import { ModelicaFlattener } from "./kernel";

export function kc_isConnectionsOp(self: ModelicaFlattener, fnNameId: u32) : boolean {
    let pool = self.dae.getStringPool();
    return (
      poolMatchesSimple(pool, fnNameId, "Connections.branch") ||
      poolMatchesSimple(pool, fnNameId, "branch") ||
      poolMatchesSimple(pool, fnNameId, "Connections.root") ||
      poolMatchesSimple(pool, fnNameId, "Connections.uniqueRoot") ||
      poolMatchesSimple(pool, fnNameId, "root") ||
      poolMatchesSimple(pool, fnNameId, "uniqueRoot") ||
      poolMatchesSimple(pool, fnNameId, "Connections.potentialRoot") ||
      poolMatchesSimple(pool, fnNameId, "potentialRoot") ||
      poolMatchesSimple(pool, fnNameId, "Connections.isRoot") ||
      poolMatchesSimple(pool, fnNameId, "isRoot")
    );
  }

export function kc_resolveOverconstrainedArgName(self: ModelicaFlattener, exprId: u32) : u32 {
    if (exprId >= self.dae.exprCount) return 0;
    let pool = self.dae.getStringPool();
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.Name) {
      return self.dae.getExprData1(exprId);
    }
    if (k == ExprKind.ArrayCtor) {
      let count = self.dae.getExprData1(exprId);
      if (count > 0) {
        let firstElem = self.dae.getExprData().get(exprId * EXPR_STRIDE + EXPR_LEFT) as u32;
        if (firstElem < self.dae.exprCount && self.dae.getExprKind(firstElem) == ExprKind.Name) {
          return stripTrailingSubscriptsId(pool, self.dae.getExprData1(firstElem));
        }
      }
    }
    return 0;
  }

export function kc_handleConnectionsOp(self: ModelicaFlattener, nodeLoc: u64, fnNameId: u32) : void {
    let callArgsLoc = locFindChild(nodeLoc, SyntaxType.FUNCTION_CALL_ARGS);
    if (locIsNull(callArgsLoc)) return;
    let pool = self.dae.getStringPool();

    let argStart = self.exprVisitor.tempBuffer.length;
    self.exprVisitor.collectFunctionArguments(callArgsLoc, self.exprVisitor.tempBuffer);
    let argCount = self.exprVisitor.tempBuffer.length - argStart;
    if (argCount == 0) return;

    let isBranch = poolMatchesSimple(pool, fnNameId, "Connections.branch") || poolMatchesSimple(pool, fnNameId, "branch");
    let isRoot = poolMatchesSimple(pool, fnNameId, "Connections.root") || poolMatchesSimple(pool, fnNameId, "Connections.uniqueRoot") ||
                 poolMatchesSimple(pool, fnNameId, "root") || poolMatchesSimple(pool, fnNameId, "uniqueRoot");
    let isPotentialRoot = poolMatchesSimple(pool, fnNameId, "Connections.potentialRoot") || poolMatchesSimple(pool, fnNameId, "potentialRoot");
    let isIsRoot = poolMatchesSimple(pool, fnNameId, "Connections.isRoot") || poolMatchesSimple(pool, fnNameId, "isRoot");

    if (isBranch && argCount >= 2) {
      let aNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart));
      let bNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart + 1));
      if (aNameId != 0 && bNameId != 0) {
        self.ocBranchA.push(aNameId);
        self.ocBranchB.push(bNameId);
        self.ocBranchCount++;
      }
    } else if (isRoot && argCount >= 1) {
      let aNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart));
      if (aNameId != 0) {
        self.ocRoots.push(aNameId);
        self.ocRootCount++;
      }
    } else if (isPotentialRoot && argCount >= 1) {
      let aNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart));
      let prio: i32 = 0;
      if (argCount >= 2) {
        let pExpr = self.exprVisitor.tempBuffer.get(argStart + 1);
        let pk = self.dae.getExprKind(pExpr);
        if (pk == ExprKind.IntLiteral) {
          prio = self.dae.getExprData1(pExpr) as i32;
        } else if (pk == ExprKind.RealLiteral) {
          prio = self.dae.getExprRealValue(pExpr) as i32;
        }
      }
      if (aNameId != 0) {
        self.ocPotentialRoots.push(aNameId);
        self.ocPotentialRootPrios.push(prio);
        self.ocPotentialRootCount++;
      }
    } else if (isIsRoot && argCount >= 1) {
      let aNameId = self.resolveOverconstrainedArgName(self.exprVisitor.tempBuffer.get(argStart));
      if (aNameId != 0) {
        self.ocQueriedRoots.push(aNameId);
        self.ocQueriedRootCount++;
      }
    }

    self.exprVisitor.tempBuffer.length = argStart;
  }

export function kc_matchOcEndpoint(self: ModelicaFlattener, pool: ArenaStringPool, nameId: u32, targetId: u32) : boolean {
    if (nameId == targetId) return true;
    if (pool.hasPrefix(nameId, targetId)) {
      let tLen = pool.getLength(targetId);
      let nOff = pool.getOffset(nameId);
      let nextChar = pool.charBuffer.get(nOff + tLen);
      if (nextChar == 91 || nextChar == 46) return true;
    }
    return false;
  }

export function kc_isBrokenOcPair(self: ModelicaFlattener, nameAId: u32, nameBId: u32) : boolean {
    if (self.brokenOcConnCount == 0) return false;
    let pool = self.dae.getStringPool();
    for (let i: u32 = 0; i < self.brokenOcConnCount; i++) {
      let uId = self.brokenOcConnU.get(i);
      let vId = self.brokenOcConnV.get(i);
      let matchAB = self.matchOcEndpoint(pool, nameAId, uId) && self.matchOcEndpoint(pool, nameBId, vId);
      let matchBA = self.matchOcEndpoint(pool, nameAId, vId) && self.matchOcEndpoint(pool, nameBId, uId);
      if (matchAB || matchBA) return true;
    }
    return false;
  }

export function kc_resolveOverconstrainedGraph(self: ModelicaFlattener) : void {
    if (self.ocBranchCount == 0 && self.ocRootCount == 0 && self.ocPotentialRootCount == 0) {
      return;
    }

    let pool = self.dae.getStringPool();
    let initialEqCount = self.dae.eqCount;

    let nodeMap = changetype<UnmanagedMap64>(createMap64(64));
    let nodeList = new Array<u32>();

    for (let i: u32 = 0; i < self.ocRoots.length && i < self.ocRootCount; i++) {
      let n = self.ocRoots.get(i);
      if (!nodeMap.has(n)) {
        nodeMap.set(n, nodeList.length);
        nodeList.push(n);
      }
    }
    for (let i: u32 = 0; i < self.ocPotentialRoots.length && i < self.ocPotentialRootCount; i++) {
      let n = self.ocPotentialRoots.get(i);
      if (!nodeMap.has(n)) {
        nodeMap.set(n, nodeList.length);
        nodeList.push(n);
      }
    }
    for (let i: u32 = 0; i < self.ocBranchCount; i++) {
      let na = self.ocBranchA.get(i);
      let nb = self.ocBranchB.get(i);
      if (!nodeMap.has(na)) {
        nodeMap.set(na, nodeList.length);
        nodeList.push(na);
      }
      if (!nodeMap.has(nb)) {
        nodeMap.set(nb, nodeList.length);
        nodeList.push(nb);
      }
    }
    for (let i: u32 = 0; i < self.ocQueriedRoots.length && i < self.ocQueriedRootCount; i++) {
      let n = self.ocQueriedRoots.get(i);
      if (!nodeMap.has(n)) {
        nodeMap.set(n, nodeList.length);
        nodeList.push(n);
      }
    }

    if (nodeList.length == 0) return;

    let suffixes = new Array<u32>();
    let hasEmptySuffix = false;

    for (let e: u32 = 0; e < initialEqCount; e++) {
      let eq = EqAccessor.at(self.dae.getEqData(), e);
      if (eq.isConnect) {
        let lhsExpr = eq.lhs;
        let rhsExpr = eq.rhs;
        if (lhsExpr < self.dae.exprCount && rhsExpr < self.dae.exprCount) {
          let lhs = ExprAccessor.at(self.dae.getExprData(), lhsExpr);
          let rhs = ExprAccessor.at(self.dae.getExprData(), rhsExpr);
          if (lhs.isName && rhs.isName) {
            let fromNameId = lhs.varId;
            let toNameId = rhs.varId;
            for (let i = 0; i < nodeList.length; i++) {
              let n = nodeList[i];
              if (n == fromNameId || n == toNameId) {
                hasEmptySuffix = true;
              } else {
                if (pool.hasPrefix(n, fromNameId)) {
                  let suff = pool.getSuffixAfterPrefix(n, fromNameId);
                  if (suff != 0) {
                    let found = false;
                    for (let s = 0; s < suffixes.length; s++) {
                      if (suffixes[s] == suff) { found = true; break; }
                    }
                    if (!found) suffixes.push(suff);
                  }
                }
                if (pool.hasPrefix(n, toNameId)) {
                  let suff = pool.getSuffixAfterPrefix(n, toNameId);
                  if (suff != 0) {
                    let found = false;
                    for (let s = 0; s < suffixes.length; s++) {
                      if (suffixes[s] == suff) { found = true; break; }
                    }
                    if (!found) suffixes.push(suff);
                  }
                }
              }
            }
          }
        }
      }
    }
    if (suffixes.length == 0 && !hasEmptySuffix) {
      hasEmptySuffix = true;
    }

    let uf = new Array<i32>(nodeList.length);
    for (let i = 0; i < nodeList.length; i++) uf[i] = i;

    // Union all branch edges first
    for (let i: u32 = 0; i < self.ocBranchCount; i++) {
      let na = self.ocBranchA.get(i);
      let nb = self.ocBranchB.get(i);
      let idxA = nodeMap.get(na) as i32;
      let idxB = nodeMap.get(nb) as i32;
      let ra = idxA;
      while (uf[ra] != ra) ra = uf[ra];
      let rb = idxB;
      while (uf[rb] != rb) rb = uf[rb];
      if (ra != rb) {
        uf[rb] = ra;
      }
    }

    // Process connect equations in reverse order
    for (let e: i32 = (initialEqCount as i32) - 1; e >= 0; e--) {
      let eq = EqAccessor.at(self.dae.getEqData(), e as u32);
      if (eq.isConnect) {
        let lhsExpr = eq.lhs;
        let rhsExpr = eq.rhs;
        if (lhsExpr < self.dae.exprCount && rhsExpr < self.dae.exprCount) {
          let lhs = ExprAccessor.at(self.dae.getExprData(), lhsExpr);
          let rhs = ExprAccessor.at(self.dae.getExprData(), rhsExpr);
          if (lhs.isName && rhs.isName) {
            let fromNameId = lhs.varId;
            let toNameId = rhs.varId;

            let maxSfx = suffixes.length + (hasEmptySuffix ? 1 : 0);
            for (let s = 0; s < maxSfx; s++) {
              let sfx = (s < suffixes.length) ? suffixes[s] : 0;
              let u = sfx != 0 ? pool.concatIds(fromNameId, sfx) : fromNameId;
              let v = sfx != 0 ? pool.concatIds(toNameId, sfx) : toNameId;

              let hasU = nodeMap.has(u) || (self.componentTypesPtr != 0 && self.componentTypes.has(u)) || self.dae.lookupVariableByName(u) >= 0;
              let hasV = nodeMap.has(v) || (self.componentTypesPtr != 0 && self.componentTypes.has(v)) || self.dae.lookupVariableByName(v) >= 0;
              if (!hasU || !hasV) continue;

              if (!nodeMap.has(u)) {
                nodeMap.set(u, nodeList.length);
                nodeList.push(u);
                uf.push((nodeList.length - 1) as i32);
              }
              if (!nodeMap.has(v)) {
                nodeMap.set(v, nodeList.length);
                nodeList.push(v);
                uf.push((nodeList.length - 1) as i32);
              }

              let idxU = nodeMap.get(u) as i32;
              let idxV = nodeMap.get(v) as i32;
              let ru = idxU;
              while (uf[ru] != ru) ru = uf[ru];
              let rv = idxV;
              while (uf[rv] != rv) rv = uf[rv];

              if (ru == rv) {
                if (self.ocBranchCount > 0) {
                  self.brokenOcConnU.push(u);
                  self.brokenOcConnV.push(v);
                  self.brokenOcConnCount++;
                }
              } else {
                uf[rv] = ru;
              }
            }
          }
        }
      }
    }

    // Select roots per connected component
    for (let r = 0; r < nodeList.length; r++) {
      if (uf[r] != r) continue;
      let explicitRoot: u32 = 0;
      let bestPotentialRoot: u32 = 0;
      let bestPrio: i32 = 0x7fffffff;
      let firstNode: u32 = 0;

      for (let i = 0; i < nodeList.length; i++) {
        let rootOfI = i;
        while (uf[rootOfI] != rootOfI) rootOfI = uf[rootOfI];
        if (rootOfI == r) {
          let nodeNameId = nodeList[i];
          if (firstNode == 0) firstNode = nodeNameId;
          for (let er: u32 = 0; er < self.ocRootCount; er++) {
            if (self.ocRoots.get(er) == nodeNameId) {
              explicitRoot = nodeNameId;
              self.selectedRoots.add(nodeNameId);
              break;
            }
          }
          for (let pr: u32 = 0; pr < self.ocPotentialRootCount; pr++) {
            if (self.ocPotentialRoots.get(pr) == nodeNameId) {
              let p = self.ocPotentialRootPrios.get(pr);
              if (p < bestPrio) {
                bestPrio = p;
                bestPotentialRoot = nodeNameId;
              }
            }
          }
        }
      }

      if (explicitRoot == 0) {
        if (bestPotentialRoot != 0) {
          self.selectedRoots.add(bestPotentialRoot);
        } else if (firstNode != 0) {
          self.selectedRoots.add(firstNode);
        }
      }
    }
  }

export function kc_getEqualityConstraintResidueLen(self: ModelicaFlattener, typeNameId: u32) : u32 {
    let pool = self.dae.getStringPool();
    let classLoc = self.findClassLoc(self.currentClassLoc, typeNameId, pool);
    if (locIsNull(classLoc)) return 1;

    let eqConstId = internStaticString(pool, "equalityConstraint");
    let fnLoc = findClassDefinitionLoc(classLoc, eqConstId, pool);
    if (locIsNull(fnLoc)) return 1;

    let stk = new Array<u64>();
    stk.push(fnLoc);
    while (stk.length > 0) {
      let cur = stk.pop();
      let ct = locType(cur);
      if (cur != fnLoc && ct == SyntaxType.CLASS_DEFINITION) continue;
      if (ct == SyntaxType.COMPONENT_CLAUSE) {
        let isOutput = !locIsNull(locFindChild(cur, SyntaxType.TOKEN_OUTPUT)) ||
                       !locIsNull(locFindMatchingDescendant(cur, "output"));
        if (isOutput) {
          let compDecl = locFindDescendant(cur, SyntaxType.COMPONENT_DECLARATION);
          if (!locIsNull(compDecl)) {
            let arrSub = locFindDescendant(compDecl, SyntaxType.ARRAY_SUBSCRIPTS);
            if (!locIsNull(arrSub)) {
              let subCh = locFindDescendant(arrSub, SyntaxType.SUBSCRIPT);
              if (locIsNull(subCh)) subCh = arrSub;
              let numLoc = locFindDescendant(subCh, SyntaxType.UNSIGNED_INTEGER);
              if (locIsNull(numLoc)) numLoc = locFindDescendant(subCh, SyntaxType.TOKEN_UNSIGNED_INT_ALT);
              if (locIsNull(numLoc)) numLoc = locFindDescendant(subCh, SyntaxType.UNSIGNED_NUMBER);
              if (!locIsNull(numLoc)) {
                return locParseInt(numLoc) as u32;
              }
            }
            return 1;
          }
        }
        continue;
      }
      if (ct == SyntaxType.EQUATION_SECTION || ct == SyntaxType.ALGORITHM_SECTION || ct == SyntaxType.ANNOTATION_CLAUSE) {
        continue;
      }
      let sibs = new Array<u64>();
      let ch = locFirstChild(cur);
      while (!locIsNull(ch)) {
        sibs.push(ch);
        ch = locNextSibling(ch);
      }
      for (let si = sibs.length - 1; si >= 0; si--) stk.push(sibs[si]);
    }
    return 1;
  }
