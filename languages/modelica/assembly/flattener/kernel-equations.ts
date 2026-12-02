// SPDX-License-Identifier: AGPL-3.0-or-later
/* eslint-disable */
// @ts-nocheck
import {
  VarType,
  Variability,
  EqKind,
  ExprKind,
  BinOp,
  UnaryOp,
  VarAttrKind,
  FLAG_VAR_FLOW,
  FLAG_EQ_INITIAL,
  EXPR_STRIDE,
  EXPR_KIND,
  EXPR_DATA1,
  VarAccessor,
  ExprAccessor,
} from "../dae";
import { ChunkedInt32Array, createChunkedInt32Array } from "../array";
import { ArenaStringPool } from "../string_pool";
import { SyntaxType } from "../types";
import {
  WasmBailReason,
  FLAG_VAR_PROTECTED,
  FLAG_VAR_FINAL,
  FLAG_VAR_VIRTUAL,
  FLAG_VAR_EVALUATE,
  EXPR_BREAK_COMPONENT_SENTINEL,
} from "./constants";
import {
  isOmcNewInst,
  getLastParsedDim3,
  getLastParsedDim4,
} from "./state";
import {
  locMakeRoot,
  locIsNull,
  locType,
  locLen,
  locFirstChild,
  locNextSibling,
  locFirstNonEmptyChild,
  locLastNonEmptyChild,
  locFindChild,
  locFindDescendant,
  locFindMatchingDescendant,
  locIntern,
  locInternCompact,
  locMatches,
  locChildCount,
  CstNodeView,
} from "./cst";
import {
  internStaticString,
  poolMatchesSimple,
  concatArrayIndex1D,
  concatArrayIndex2D,
  concatArrayIndex3D,
  stripTrailingSubscriptsId,
  findLastDotInStringPool,
  getPathLastPart,
} from "./strings";
import {
  getArrayCtorCount,
  getArrayCtorElement,
  isRank1ArrayCtor,
  isRank2ArrayCtor,
  addArrayCtorFromChunked,
  resolveVarToArrayCtor,
  expandColonToArrayCtor,
  evalNumberOfSymmetricBaseSystems,
} from "./arrays";
import {
  findClassDefinitionLoc,
  findCompositionLoc,
  findConstantDeclInClass,
  isConnectorClassLoc,
  isExpandableConnectorClassLoc,
  getExprDimensions,
} from "./cst-lookup";
import {
  parseArrayDimensionsLoc,
  parseForIndexRange,
  evalDimExpr,
  findNthSubscriptLoc,
  countEnumLiterals,
} from "./dimensions";
import {
  ModificationEnvironment,
  ScopeStack,
  findClassModificationLoc,
  findBindingExpressionLoc,
  populateEnvFromClassModLoc,
} from "./modifications";
import { ModelicaFlattener } from "./kernel";

  /**
   * Flattens an equation section (simple, connect, initial equations) in linear memory.
   */
export function ke_flattenEquationSection(self: ModelicaFlattener, sectionNodePtr: u32, isInitial: boolean = false) : u32 {
    return self.lowerEquationSectionLoc(locMakeRoot(sectionNodePtr), isInitial);
  }

export function ke_flattenInitialEquationSection(self: ModelicaFlattener, sectionNodePtr: u32) : u32 {
    return self.lowerEquationSectionLoc(locMakeRoot(sectionNodePtr), true);
  }

export function ke_lowerEquationSectionLoc(self: ModelicaFlattener, sectionLoc: u64, isInitial: boolean) : u32 {
    let sec = CstNodeView.at(sectionLoc);
    if (sec.isNull) return 0;
    let eqCountBefore = self.dae.eqCount;
    let prevEqCtx = self.exprVisitor.inEquationContext;
    self.exprVisitor.inEquationContext = true;
    let firstChLoc = sec.firstNonEmptyChildLoc;
    if (!locIsNull(firstChLoc)) {
      let firstCh = CstNodeView.at(firstChLoc);
      if (firstCh.matches("initial") || firstCh.type == 60) {
        isInitial = true;
      }
    }
    self.lowerEquationsUnderSection(sectionLoc, isInitial);
    self.exprVisitor.inEquationContext = prevEqCtx;
    return self.dae.eqCount - eqCountBefore;
  }

export function ke_lowerEquationsUnderSection(self: ModelicaFlattener, parentLoc: u64, isInitial: boolean) : void {
    let parent = CstNodeView.at(parentLoc);
    let chLoc = parent.firstChildLoc;
    while (!locIsNull(chLoc)) {
      if (self.hasError) return;
      self.lowerEquationNode(chLoc, isInitial);
      if (self.hasError) return;
      chLoc = locNextSibling(chLoc);
    }
  }

export function ke_extractSomeEqDescId(self: ModelicaFlattener, someEqLoc: u64) : u32 {
    let descLoc = locFindChild(someEqLoc, SyntaxType.DESCRIPTION);
    if (locIsNull(descLoc)) {
      let ch = locFirstChild(someEqLoc);
      while (!locIsNull(ch)) {
        let ct = locType(ch);
        if (ct == SyntaxType.DESCRIPTION) {
          descLoc = ch;
          break;
        }
        if (ct != SyntaxType.SIMPLE_EQUATION && ct != SyntaxType.EQUATION_OR_PROCEDURE &&
            ct != SyntaxType.FUNCTION_CALL && ct != SyntaxType.IF_EQUATION &&
            ct != SyntaxType.FOR_EQUATION && ct != SyntaxType.CONNECT_EQUATION &&
            ct != SyntaxType.WHEN_EQUATION) {
          let d = locFindDescendant(ch, SyntaxType.DESCRIPTION);
          if (!locIsNull(d)) {
            descLoc = d;
            break;
          }
        }
        ch = locNextSibling(ch);
      }
    }
    if (locIsNull(descLoc)) return 0xffffffff;
    let dsLoc = locFindChild(descLoc, SyntaxType.DESCRIPTION_STRING);
    if (locIsNull(dsLoc)) dsLoc = locFindDescendant(descLoc, SyntaxType.DESCRIPTION_STRING);
    if (locIsNull(dsLoc)) return 0xffffffff;
    let strLoc = locFindDescendant(dsLoc, SyntaxType.STRING_LITERAL);
    if (locIsNull(strLoc)) return 0xffffffff;
    let strExpr = self.exprVisitor.visitLoc(strLoc);
    if (strExpr != 0xffffffff && self.dae.getExprKind(strExpr) == ExprKind.StringLiteral) {
      return self.dae.getExprData1(strExpr);
    }
    return 0xffffffff;
  }

export function ke_recordEqDesc(self: ModelicaFlattener, eqIdx: u32) : void {
    if (self.curEqDescId != 0xffffffff && eqIdx != 0xffffffff) {
      self.eqDescIndices.push(eqIdx);
      self.eqDescStrIds.push(self.curEqDescId);
      self.eqDescCount++;
    }
  }

export function ke_lowerEquationNode(self: ModelicaFlattener, nodeLoc: u64, isInitial: boolean) : u32 {
    if (locIsNull(nodeLoc)) return 0;
    if (locMatches(nodeLoc, ";")) return 0;
    let ch = CstNodeView.at(nodeLoc);
    let t = ch.type;
    if (t == SyntaxType.SIMPLE_EQUATION) {
      return self.lowerSimpleEquation(nodeLoc, isInitial);
    } else if (t == SyntaxType.CONNECT_EQUATION) {
      return self.lowerConnectEquation(nodeLoc);
    } else if (t == SyntaxType.FUNCTION_CALL) {
      let compRef = locFindChild(nodeLoc, SyntaxType.COMPONENT_REFERENCE);
      if (locIsNull(compRef)) compRef = locFirstNonEmptyChild(nodeLoc);
      let pool = self.dae.getStringPool();
      let fnNameId = locIntern(pool, compRef);
      if (self.isConnectionsOp(fnNameId)) {
        self.handleConnectionsOp(nodeLoc, fnNameId);
        return 0;
      }
      let callExpr = self.exprVisitor.visitLoc(nodeLoc);
      if (callExpr != 0xffffffff) {
        if (self.isOmcCompatibility && isOmcNewInst() && poolMatchesSimple(pool, fnNameId, "assert") &&
            self.dae.getExprKind(callExpr) == ExprKind.Call && self.dae.getExprRight(callExpr) >= 2) {
          let condId = self.dae.getExprLeft(callExpr);
          if (condId < self.dae.exprCount) {
            let ck = self.dae.getExprKind(condId);
            if (ck == ExprKind.BoolLiteral && self.dae.getExprData1(condId) == 1) {
              return 0;
            }
            if (ck == ExprKind.Binary) {
              let cop = self.dae.getExprData1(condId) as u16;
              if (cop == (BinOp.Eq as u16) || cop == (BinOp.Neq as u16)) {
                let cl = self.dae.getExprLeft(condId);
                let cr = self.dae.getExprRight(condId);
                let lNameId: u32 = 0;
                let rNameId: u32 = 0;
                if (cl < self.dae.exprCount) {
                  let clk = self.dae.getExprKind(cl);
                  if (clk == ExprKind.EnumLiteral) {
                    lNameId = self.dae.getExprLeft(cl);
                  } else if (clk == ExprKind.Name) {
                    let rawL = self.dae.getExprData1(cl);
                    let viL = self.dae.lookupVariableByName(rawL);
                    if (viL >= 0) {
                      let vaL = VarAccessor.at(self.dae.getVarData(), viL as u32);
                      if (vaL.variability == (Variability.Constant as u8) || (vaL.variability == (Variability.Parameter as u8) && (vaL.flags & (FLAG_VAR_FINAL | FLAG_VAR_PROTECTED)) != 0)) {
                        let bL = self.dae.getVarAttrExpr(viL as u32, VarAttrKind.Binding as u32);
                        if (bL != 0xffffffff && bL < self.dae.exprCount) {
                          let bkL = self.dae.getExprKind(bL);
                          if (bkL == ExprKind.EnumLiteral) {
                            lNameId = self.dae.getExprLeft(bL);
                          } else if (bkL == ExprKind.Name) {
                            lNameId = self.dae.getExprData1(bL);
                          }
                        }
                      }
                    } else if (pool.hasDot(rawL)) {
                      lNameId = rawL;
                    }
                  }
                }
                if (cr < self.dae.exprCount) {
                  let crk = self.dae.getExprKind(cr);
                  if (crk == ExprKind.EnumLiteral) {
                    rNameId = self.dae.getExprLeft(cr);
                  } else if (crk == ExprKind.Name) {
                    let rawR = self.dae.getExprData1(cr);
                    let viR = self.dae.lookupVariableByName(rawR);
                    if (viR >= 0) {
                      let vaR = VarAccessor.at(self.dae.getVarData(), viR as u32);
                      if (vaR.variability == (Variability.Constant as u8) || (vaR.variability == (Variability.Parameter as u8) && (vaR.flags & (FLAG_VAR_FINAL | FLAG_VAR_PROTECTED)) != 0)) {
                        let bR = self.dae.getVarAttrExpr(viR as u32, VarAttrKind.Binding as u32);
                        if (bR != 0xffffffff && bR < self.dae.exprCount) {
                          let bkR = self.dae.getExprKind(bR);
                          if (bkR == ExprKind.EnumLiteral) {
                            rNameId = self.dae.getExprLeft(bR);
                          } else if (bkR == ExprKind.Name) {
                            rNameId = self.dae.getExprData1(bR);
                          }
                        }
                      }
                    } else if (pool.hasDot(rawR)) {
                      rNameId = rawR;
                    }
                  }
                }
                if (lNameId != 0 && rNameId != 0 &&
                    self.dae.lookupVariableByName(lNameId) < 0 && self.dae.lookupVariableByName(rNameId) < 0 &&
                    pool.hasDot(lNameId) && pool.hasDot(rNameId)) {
                  let lOff = pool.getOffset(lNameId);
                  let lLen = pool.getLength(lNameId);
                  let rOff = pool.getOffset(rNameId);
                  let rLen = pool.getLength(rNameId);
                  let lDot: i32 = (lLen as i32) - 1;
                  while (lDot >= 0 && pool.charBuffer.get(lOff + (lDot as u32)) != 46) lDot--;
                  let rDot: i32 = (rLen as i32) - 1;
                  while (rDot >= 0 && pool.charBuffer.get(rOff + (rDot as u32)) != 46) rDot--;
                  if (lDot > 0 && lDot == rDot) {
                    let samePfx = true;
                    for (let k: i32 = 0; k < lDot; k++) {
                      if (pool.charBuffer.get(lOff + (k as u32)) != pool.charBuffer.get(rOff + (k as u32))) {
                        samePfx = false;
                        break;
                      }
                    }
                    if (samePfx) {
                      let isTrue = cop == (BinOp.Eq as u16) ? (lNameId == rNameId) : (lNameId != rNameId);
                      if (isTrue) return 0;
                    }
                  }
                }
              }
            }
          }
        }
        let eqKind = isInitial ? EqKind.InitialFunctionCall : EqKind.FunctionCall;
        self.dae.addEquation(eqKind as u32, callExpr, 0xffffffff);
        return 1;
      }
      return 0;
    } else if (t == SyntaxType.FOR_EQUATION) {
      return self.lowerForEquation(nodeLoc, isInitial);
    } else if (t == SyntaxType.WHEN_EQUATION) {
      return self.lowerWhenEquation(nodeLoc, isInitial);
    } else if (t == SyntaxType.IF_EQUATION) {
      return self.lowerIfEquation(nodeLoc, isInitial);
    } else if (t != SyntaxType.CLASS_DEFINITION) {
      let prevDescId = self.curEqDescId;
      if (t == SyntaxType.SOME_EQUATION && self.isOmcCompatibility && isOmcNewInst()) {
        let dId = self.extractSomeEqDescId(nodeLoc);
        self.curEqDescId = dId;
      }
      let count: u32 = 0;
      let sub = ch.firstChildLoc;
      while (!locIsNull(sub)) {
        if (!locMatches(sub, ";") && locLen(sub) > 0 && locType(sub) != SyntaxType.DESCRIPTION) {
          count += self.lowerEquationNode(sub, isInitial);
          if (self.hasError) {
            self.curEqDescId = prevDescId;
            return 0;
          }
        }
        sub = locNextSibling(sub);
      }
      self.curEqDescId = prevDescId;
      return count;
    }
    return 0;
  }

export function ke_searchImplicitArrayDim(self: ModelicaFlattener, nodeLoc: u64, iterVarNameId: u32, prefixPathId: u32) : u32 {
    if (locIsNull(nodeLoc)) return 0;
    let pool = self.dae.getStringPool();
    let t = locType(nodeLoc);
    if (t == SyntaxType.COMPONENT_REFERENCE) {
      let arrSubLoc = locFindDescendant(nodeLoc, SyntaxType.ARRAY_SUBSCRIPTS);
      if (!locIsNull(arrSubLoc)) {
        let baseNameId: u32 = 0;
        let baseIdLoc = locFindDescendant(nodeLoc, SyntaxType.IDENTIFIER);
        if (locIsNull(baseIdLoc)) baseIdLoc = locFindDescendant(nodeLoc, SyntaxType.TOKEN_IDENTIFIER_ALT);
        if (locIsNull(baseIdLoc)) baseIdLoc = locFindDescendant(nodeLoc, SyntaxType.NAME);
        if (!locIsNull(baseIdLoc)) {
          baseNameId = locIntern(pool, baseIdLoc);
        }
        if (baseNameId != 0) {
          let sCh = locFirstChild(arrSubLoc);
          let dimIdx: u32 = 1;
          while (!locIsNull(sCh)) {
            if (locType(sCh) == SyntaxType.SUBSCRIPT) {
              let idLoc = locFindDescendant(sCh, SyntaxType.IDENTIFIER);
              if (locIsNull(idLoc)) idLoc = locFindDescendant(sCh, SyntaxType.TOKEN_IDENTIFIER_ALT);
              if (locIsNull(idLoc)) idLoc = locFindDescendant(sCh, SyntaxType.NAME);
              if (!locIsNull(idLoc)) {
                let subId = locIntern(pool, idLoc);
                if (subId == iterVarNameId) {
                  let fullNameId = baseNameId;
                  if (prefixPathId != 0) {
                    fullNameId = pool.concatIds(prefixPathId, baseNameId);
                  }
                  let dSize = self.getArrayShapeDim(fullNameId, dimIdx);
                  if (dSize == 0) dSize = self.getArrayShapeDim(baseNameId, dimIdx);
                  if (dSize == 0) {
                    if (self.dae.lookupVariableByName(concatArrayIndex2D(pool, fullNameId, 1, 1)) >= 0) {
                      if (dimIdx == 1) {
                        while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, fullNameId, dSize + 1, 1)) >= 0) dSize++;
                      } else if (dimIdx == 2) {
                        while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, fullNameId, 1, dSize + 1)) >= 0) dSize++;
                      }
                    } else if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, fullNameId, 1)) >= 0) {
                      while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, fullNameId, dSize + 1)) >= 0) dSize++;
                    }
                    if (dSize == 0 && prefixPathId != 0) {
                      if (self.dae.lookupVariableByName(concatArrayIndex2D(pool, baseNameId, 1, 1)) >= 0) {
                        if (dimIdx == 1) {
                          while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, baseNameId, dSize + 1, 1)) >= 0) dSize++;
                        } else if (dimIdx == 2) {
                          while (self.dae.lookupVariableByName(concatArrayIndex2D(pool, baseNameId, 1, dSize + 1)) >= 0) dSize++;
                        }
                      } else if (self.dae.lookupVariableByName(concatArrayIndex1D(pool, baseNameId, 1)) >= 0) {
                        while (self.dae.lookupVariableByName(concatArrayIndex1D(pool, baseNameId, dSize + 1)) >= 0) dSize++;
                      }
                    }
                  }
                  if (dSize > 0) return dSize;
                }
              }
              dimIdx++;
            }
            sCh = locNextSibling(sCh);
          }
        }
      }
    }

    let sub = locFirstChild(nodeLoc);
    while (!locIsNull(sub)) {
      let d = self.searchImplicitArrayDim(sub, iterVarNameId, prefixPathId);
      if (d > 0) return d;
      sub = locNextSibling(sub);
    }
    return 0;
  }

export function ke_findImplicitArrayDim(self: ModelicaFlattener, loopLoc: u64, iterVarNameId: u32, prefixPathId: u32) : u32 {
    let bodyCh = locNextSibling(loopLoc);
    while (!locIsNull(bodyCh)) {
      if (locMatches(bodyCh, "end") || locMatches(bodyCh, "end for")) break;
      if (!locMatches(bodyCh, ";") && locLen(bodyCh) > 0) {
        let dim = self.searchImplicitArrayDim(bodyCh, iterVarNameId, prefixPathId);
        if (dim > 0) return dim;
      }
      bodyCh = locNextSibling(bodyCh);
    }
    return 0;
  }

export function ke_collectForIndexLocs(self: ModelicaFlattener, loc: u64, out: StaticArray<u64>, count: i32) : i32 {
    if (count >= out.length) return count;
    if (locType(loc) == SyntaxType.FOR_INDEX) {
      out[count] = loc;
      return count + 1;
    }
    let ch = locFirstChild(loc);
    while (!locIsNull(ch)) {
      if (locMatches(ch, "loop")) break;
      count = self.collectForIndexLocs(ch, out, count);
      ch = locNextSibling(ch);
    }
    return count;
  }

export function ke_lowerForEquation(self: ModelicaFlattener, forLoc: u64, isInitial: boolean, outInline: ChunkedInt32Array | null = null, isWhen: boolean = false) : u32 {
    let fiLocs = new StaticArray<u64>(16);
    let numIndices = self.collectForIndexLocs(forLoc, fiLocs, 0);
    if (numIndices == 0) {
      let fiFallback = locFindDescendant(forLoc, SyntaxType.FOR_INDICES);
      if (locIsNull(fiFallback)) {
        self.setErrorAt(WasmBailReason.ForEquationNoIndex, forLoc);
        return 0;
      }
      fiLocs[0] = fiFallback;
      numIndices = 1;
    }

    let loopLoc: u64 = 0;
    let ch = locFirstChild(forLoc);
    while (!locIsNull(ch)) {
      if (locMatches(ch, "loop")) {
        loopLoc = ch;
        break;
      }
      ch = locNextSibling(ch);
    }
    if (locIsNull(loopLoc)) {
      self.setErrorAt(WasmBailReason.ForEquationNoBody, forLoc);
      return 0;
    }

    return self.lowerForIndexChain(fiLocs, 0, numIndices, loopLoc, isInitial, outInline, isWhen);
  }

export function ke_lowerForIndexChain(self: ModelicaFlattener, fiLocs: StaticArray<u64>, depth: i32, numIndices: i32, loopLoc: u64, isInitial: boolean, outInline: ChunkedInt32Array | null = null, isWhen: boolean = false) : u32 {
    let fiLoc = fiLocs[depth];
    let hasNext = depth + 1 < numIndices;

    let pool = self.dae.getStringPool();
    let prefixPathId = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
    let tempRange = createChunkedInt32Array(8);
    let ok: u32 = 0;
    if (self.exprVisitor.loopVarsPtr != 0 && !locIsNull(locFindMatchingDescendant(fiLoc, ":"))) {
      let idLoc0 = locFindDescendant(fiLoc, SyntaxType.IDENTIFIER);
      let rangeLoc0 = locFindChild(fiLoc, SyntaxType.EXPRESSION);
      if (locIsNull(rangeLoc0)) rangeLoc0 = locFindDescendant(fiLoc, SyntaxType.EXPRESSION);
      if (!locIsNull(idLoc0) && !locIsNull(rangeLoc0)) {
        let prevKR = self.exprVisitor.keepRanges;
        self.exprVisitor.keepRanges = true;
        let rExpr = self.exprVisitor.visitLoc(rangeLoc0);
        self.exprVisitor.keepRanges = prevKR;
        if (rExpr != 0xffffffff && self.dae.getExprKind(rExpr) == ExprKind.Range) {
          let rStart = self.dae.getExprData1(rExpr);
          let rStep = self.dae.getExprLeft(rExpr);
          let rStop = self.dae.getExprRight(rExpr);
          let sv = self.exprVisitor.evalConstIntArg(rStart);
          let ev = self.exprVisitor.evalConstIntArg(rStop);
          let stv: i32 = rStep != 0xffffffff ? self.exprVisitor.evalConstIntArg(rStep) : 1;
          if (sv != I32.MIN_VALUE && ev != I32.MIN_VALUE && stv != I32.MIN_VALUE && stv != 0) {
            tempRange.push(locIntern(pool, idLoc0) as i32);
            tempRange.push(sv);
            tempRange.push(stv);
            tempRange.push(ev);
            ok = 1;
          }
        }
      }
    }
    if (ok == 0) {
      ok = parseForIndexRange(fiLoc, self.dae, pool, tempRange, prefixPathId, self.scopeStackPtr);
    }
    if (ok == 0) {
      let idLoc = locFindDescendant(fiLoc, SyntaxType.IDENTIFIER);
      let rangeLoc = locFindChild(fiLoc, SyntaxType.EXPRESSION);
      if (locIsNull(rangeLoc)) rangeLoc = locFindDescendant(fiLoc, SyntaxType.EXPRESSION);
      if (!locIsNull(idLoc) && !locIsNull(rangeLoc)) {
        let rangeExprId = self.exprVisitor.visitLoc(rangeLoc);
        if (rangeExprId != 0xffffffff && self.dae.getExprKind(rangeExprId) == ExprKind.ArrayCtor) {
          let elemCount = getArrayCtorCount(self.dae, rangeExprId);
          let allScalarInt = elemCount > 0;
          for (let idx: u32 = 0; idx < elemCount; idx++) {
            let elemId = getArrayCtorElement(self.dae, rangeExprId, idx);
            let ek = elemId < self.dae.exprCount ? self.dae.getExprKind(elemId) : 0;
            if (elemId >= self.dae.exprCount || (ek != ExprKind.IntLiteral && ek != ExprKind.EnumLiteral)) {
              allScalarInt = false;
              break;
            }
          }
          if (allScalarInt) {
            let varNameId = locIntern(pool, idLoc);
            let count: u32 = 0;
            for (let idx: u32 = 0; idx < elemCount; idx++) {
              let elemId = getArrayCtorElement(self.dae, rangeExprId, idx);
              self.exprVisitor.setLoopVar(varNameId, elemId);
              if (hasNext) {
                count += self.lowerForIndexChain(fiLocs, depth + 1, numIndices, loopLoc, isInitial, outInline, isWhen);
                if (self.hasError) {
                  self.exprVisitor.removeLoopVar(varNameId);
                  return 0;
                }
              } else {
                let bodyCh = locNextSibling(loopLoc);
                while (!locIsNull(bodyCh)) {
                  if (locMatches(bodyCh, "end") || locMatches(bodyCh, "end for")) break;
                  if (!locMatches(bodyCh, ";") && locLen(bodyCh) > 0) {
                    if (outInline != null) {
                      if (!self.lowerInlineEquation(bodyCh, outInline, isWhen) || self.hasError) {
                        self.exprVisitor.removeLoopVar(varNameId);
                        return 0;
                      }
                      count++;
                    } else {
                      count += self.lowerEquationNode(bodyCh, isInitial);
                      if (self.hasError) {
                        self.exprVisitor.removeLoopVar(varNameId);
                        return 0;
                      }
                    }
                  }
                  bodyCh = locNextSibling(bodyCh);
                }
              }
            }
            self.exprVisitor.removeLoopVar(varNameId);
            return count;
          }
        } else if (rangeExprId != 0xffffffff && self.dae.getExprKind(rangeExprId) == ExprKind.Name) {
          let enumNameId = self.dae.getExprData1(rangeExprId);
          let enumLoc = self.findClassLoc(self.currentClassLoc, enumNameId, pool);
          if (locIsNull(enumLoc)) enumLoc = self.findClassLoc(self.rootProgramLoc, enumNameId, pool);
          if (!locIsNull(enumLoc)) {
            let enumListLoc = locFindDescendant(enumLoc, SyntaxType.ENUM_LIST);
            if (!locIsNull(enumListLoc)) {
              let litCount = countEnumLiterals(enumListLoc);
              if (litCount > 0) {
                tempRange.set(0, locIntern(pool, idLoc) as i32);
                tempRange.set(1, 1);
                tempRange.set(2, 1);
                tempRange.set(3, litCount);
                ok = 1;
              }
            }
          }
        }
      }
      if (ok == 0) {
        self.setErrorAt(WasmBailReason.ForEquationRange, fiLoc);
        return 0;
      }
    }

    let varNameId = tempRange.get(0) as u32;
    let startVal = tempRange.get(1);
    let stepVal = tempRange.get(2);
    let endVal = tempRange.get(3);
    if (stepVal == 0) stepVal = 1;

    if (ok == 2) {
      let inferredDim = self.findImplicitArrayDim(loopLoc, varNameId, prefixPathId);
      if (inferredDim > 0) {
        endVal = inferredDim as i32;
      } else {
        self.setErrorAt(WasmBailReason.ForEquationRange, fiLoc);
        return 0;
      }
    }

    let count: u32 = 0;
    for (let v: i32 = startVal; stepVal > 0 ? v <= endVal : v >= endVal; v += stepVal) {
      let litId = self.dae.addIntLiteral(v);
      self.exprVisitor.setLoopVar(varNameId, litId);

      if (hasNext) {
        count += self.lowerForIndexChain(fiLocs, depth + 1, numIndices, loopLoc, isInitial, outInline, isWhen);
        if (self.hasError) {
          self.exprVisitor.removeLoopVar(varNameId);
          return 0;
        }
      } else {
        let bodyCh = locNextSibling(loopLoc);
        while (!locIsNull(bodyCh)) {
          if (locMatches(bodyCh, "end") || locMatches(bodyCh, "end for")) break;
          if (!locMatches(bodyCh, ";") && locLen(bodyCh) > 0) {
            if (outInline != null) {
              if (!self.lowerInlineEquation(bodyCh, outInline, isWhen) || self.hasError) {
                self.exprVisitor.removeLoopVar(varNameId);
                return 0;
              }
              count++;
            } else {
              count += self.lowerEquationNode(bodyCh, isInitial);
              if (self.hasError) {
                self.exprVisitor.removeLoopVar(varNameId);
                return 0;
              }
            }
          }
          bodyCh = locNextSibling(bodyCh);
        }
      }
    }

    self.exprVisitor.removeLoopVar(varNameId);
    return count;
  }

export function ke_lowerSimpleEquation(self: ModelicaFlattener, eqLoc: u64, isInitial: boolean) : u32 {
    let eq = CstNodeView.at(eqLoc);
    let lhsLoc: u64 = 0;
    let rhsLoc: u64 = 0;
    let seenEq = false;
    let chLoc = eq.firstChildLoc;
    while (!locIsNull(chLoc)) {
      let ch = CstNodeView.at(chLoc);
      if (ch.byteLength > 0) {
        if (!seenEq && ch.matches("=")) {
          seenEq = true;
        } else if (!seenEq) {
          let ct = locType(chLoc);
          if (ct == SyntaxType.OUTPUT_EXPRESSION_LIST) {
            lhsLoc = chLoc;
          } else if (lhsLoc == 0 && !ch.matches("(") && !ch.matches(")")) {
            lhsLoc = chLoc;
          }
        } else if (rhsLoc == 0) {
          rhsLoc = chLoc;
        }
      }
      chLoc = locNextSibling(chLoc);
    }
    if (locIsNull(lhsLoc) || locIsNull(rhsLoc)) {
      lhsLoc = eq.child(0).loc;
      rhsLoc = eq.child(2).loc;
      if (locIsNull(rhsLoc)) rhsLoc = eq.child(1).loc;
    }
    if (locIsNull(lhsLoc) || locIsNull(rhsLoc)) {
      self.setErrorAt(WasmBailReason.SimpleEquationOperands, eqLoc);
      return 0;
    }

    let lhsExpr = self.exprVisitor.visitLoc(lhsLoc);
    let prevDeferEq = self.allowDeferredComprehension;
    self.allowDeferredComprehension = self.isOmcCompatibility && isOmcNewInst() && self.dae.getExprKind(lhsExpr) == ExprKind.Name;
    let rhsExpr = self.exprVisitor.visitLoc(rhsLoc);
    self.allowDeferredComprehension = prevDeferEq;
    if (lhsExpr == 0xffffffff || rhsExpr == 0xffffffff) {
      self.setErrorAt(WasmBailReason.SimpleEquationExpr, eqLoc);
      return 0;
    }
    let pool = self.dae.getStringPool();
    let origLhs = lhsExpr;
    let origRhs = rhsExpr;
    lhsExpr = resolveVarToArrayCtor(self.dae, pool, lhsExpr, self.exprVisitor.tempBuffer);
    rhsExpr = resolveVarToArrayCtor(self.dae, pool, rhsExpr, self.exprVisitor.tempBuffer);

    let lKind = self.dae.getExprKind(lhsExpr);
    let rKind = self.dae.getExprKind(rhsExpr);
    if (lKind == ExprKind.ArrayCtor && rKind == ExprKind.Call && self.dae.getExprRight(rhsExpr) == 1) {
      let fnNameId = self.dae.getExprData1(rhsExpr);
      let arg0 = self.dae.getExprLeft(rhsExpr);
      if (self.dae.getExprKind(arg0) == ExprKind.ArrayCtor &&
          getArrayCtorCount(self.dae, lhsExpr) == getArrayCtorCount(self.dae, arg0) &&
          (poolMatchesSimple(pool, fnNameId, "abs") || poolMatchesSimple(pool, fnNameId, "sign") ||
           poolMatchesSimple(pool, fnNameId, "sqrt") || poolMatchesSimple(pool, fnNameId, "sin") ||
           poolMatchesSimple(pool, fnNameId, "cos") || poolMatchesSimple(pool, fnNameId, "tan") ||
           poolMatchesSimple(pool, fnNameId, "asin") || poolMatchesSimple(pool, fnNameId, "acos") ||
           poolMatchesSimple(pool, fnNameId, "atan") || poolMatchesSimple(pool, fnNameId, "sinh") ||
           poolMatchesSimple(pool, fnNameId, "cosh") || poolMatchesSimple(pool, fnNameId, "tanh") ||
           poolMatchesSimple(pool, fnNameId, "exp") || poolMatchesSimple(pool, fnNameId, "log") ||
           poolMatchesSimple(pool, fnNameId, "log10") || poolMatchesSimple(pool, fnNameId, "floor") ||
           poolMatchesSimple(pool, fnNameId, "ceil") || poolMatchesSimple(pool, fnNameId, "previous") ||
           poolMatchesSimple(pool, fnNameId, "pre") || poolMatchesSimple(pool, fnNameId, "hold") ||
           poolMatchesSimple(pool, fnNameId, "noEvent") || poolMatchesSimple(pool, fnNameId, "interval") ||
           poolMatchesSimple(pool, fnNameId, "noClock"))) {
        let n = getArrayCtorCount(self.dae, arg0);
        let vecStart = self.exprVisitor.tempBuffer.length;
        for (let i: u32 = 0; i < n; i++) {
          let elemArg = getArrayCtorElement(self.dae, arg0, i);
          let elemCall = self.dae.addExpression(ExprKind.Call, fnNameId, elemArg, 1);
          self.exprVisitor.tempBuffer.push(elemCall);
        }
        rhsExpr = addArrayCtorFromChunked(self.dae, self.exprVisitor.tempBuffer, vecStart, n);
        self.exprVisitor.tempBuffer.length = vecStart;
        rKind = ExprKind.ArrayCtor;
      }
    }
    if (lKind == ExprKind.ArrayCtor && (rKind == ExprKind.Call || rKind == ExprKind.Comprehension || ((rKind == ExprKind.Unary || rKind == ExprKind.Negate || rKind == ExprKind.Binary) && self.exprContainsCall(rhsExpr))) && self.dae.getExprKind(origLhs) == ExprKind.Name) {
      lhsExpr = origLhs;
    } else if (rKind == ExprKind.ArrayCtor && (lKind == ExprKind.Call || lKind == ExprKind.Comprehension || ((lKind == ExprKind.Unary || lKind == ExprKind.Negate || lKind == ExprKind.Binary) && self.exprContainsCall(lhsExpr))) && self.dae.getExprKind(origRhs) == ExprKind.Name) {
      rhsExpr = origRhs;
    }

    let prevEqLoc = self.curEqLoc;
    self.curEqLoc = eqLoc;
    let emitted = self.emitExpandedEquation(lhsExpr, rhsExpr, isInitial);
    self.curEqLoc = prevEqLoc;
    return emitted;
  }

  /**
   * Distributes an array-valued `if ... elseif ... else ...` expression into an `ArrayCtor`
   * of element-wise `IfElse` expressions. Returns `exprId` unchanged when all branches are scalar.
   */
export function ke_distributeIfElseOverArrays(self: ModelicaFlattener, exprId: u32, pool: ArenaStringPool, depth: i32 = 0) : u32 {
    if (exprId >= self.dae.exprCount || depth > 24) return exprId;
    if (self.dae.getExprKind(exprId) != ExprKind.IfElse) return exprId;
    let condId = self.dae.getExprData1(exprId);
    let rawThen = self.dae.getExprLeft(exprId);
    let rawElse = self.dae.getExprRight(exprId);

    let thenExpr = resolveVarToArrayCtor(self.dae, pool, rawThen, self.exprVisitor.tempBuffer);
    if (self.dae.getExprKind(thenExpr) == ExprKind.IfElse) {
      thenExpr = self.distributeIfElseOverArrays(thenExpr, pool, depth + 1);
      if (self.hasError) return exprId;
    }

    let elseExpr = resolveVarToArrayCtor(self.dae, pool, rawElse, self.exprVisitor.tempBuffer);
    if (self.dae.getExprKind(elseExpr) == ExprKind.IfElse) {
      elseExpr = self.distributeIfElseOverArrays(elseExpr, pool, depth + 1);
      if (self.hasError) return exprId;
    }

    let tKind = self.dae.getExprKind(thenExpr);
    let eKind = self.dae.getExprKind(elseExpr);
    if (tKind == ExprKind.ArrayCtor && eKind == ExprKind.ArrayCtor) {
      let tCount = getArrayCtorCount(self.dae, thenExpr);
      let eCount = getArrayCtorCount(self.dae, elseExpr);
      if (tCount != eCount) {
        self.setError(WasmBailReason.IfExprArraySize);
        return exprId;
      }
      if (tCount == 0) return thenExpr;
      let tFirst = getArrayCtorElement(self.dae, thenExpr, 0);
      let eFirst = getArrayCtorElement(self.dae, elseExpr, 0);
      let tFirstKind = self.dae.getExprKind(tFirst);
      let eFirstKind = self.dae.getExprKind(eFirst);
      if ((tFirstKind == ExprKind.ArrayCtor && eFirstKind != ExprKind.ArrayCtor) ||
          (tFirstKind != ExprKind.ArrayCtor && eFirstKind == ExprKind.ArrayCtor)) {
        self.setError(WasmBailReason.IfExprArrayNesting);
        return exprId;
      }
      let elemIds = new StaticArray<u32>(tCount as i32);
      for (let i: u32 = 0; i < tCount; i++) {
        let tElem = getArrayCtorElement(self.dae, thenExpr, i);
        let eElem = getArrayCtorElement(self.dae, elseExpr, i);
        let elemIf = self.dae.addIfElse(condId, tElem, eElem);
        if (self.dae.getExprKind(tElem) == ExprKind.ArrayCtor) {
          elemIf = self.distributeIfElseOverArrays(elemIf, pool, depth + 1);
          if (self.hasError) return exprId;
        }
        unchecked(elemIds[i as i32] = elemIf);
      }
      let start = self.exprVisitor.tempBuffer.length;
      for (let i: u32 = 0; i < tCount; i++) {
        self.exprVisitor.tempBuffer.push(unchecked(elemIds[i as i32]));
      }
      let arrId = addArrayCtorFromChunked(self.dae, self.exprVisitor.tempBuffer, start, tCount);
      self.exprVisitor.tempBuffer.length = start;
      return arrId;
    } else if (tKind == ExprKind.ArrayCtor || eKind == ExprKind.ArrayCtor) {
      self.setError(WasmBailReason.IfExprArrayScalarMix);
      return exprId;
    }
    return exprId;
  }

export function ke_isEmptyArrayCtor(self: ModelicaFlattener, exprId: u32, depth: i32 = 0) : boolean {
    if (exprId >= self.dae.exprCount || depth > 8) return false;
    if (self.dae.getExprKind(exprId) != ExprKind.ArrayCtor) return false;
    let cnt = getArrayCtorCount(self.dae, exprId);
    if (cnt == 0) return true;
    for (let i: u32 = 0; i < cnt; i++) {
      if (!self.isEmptyArrayCtor(getArrayCtorElement(self.dae, exprId, i), depth + 1)) return false;
    }
    return true;
  }

export function ke_emitExpandedEquation(self: ModelicaFlattener, lhs: u32, rhs: u32, isInitial: boolean) : u32 {
    let exprData = self.dae.getExprData();
    let lExpr = ExprAccessor.at(exprData, lhs);
    let rExpr = ExprAccessor.at(exprData, rhs);
    let lKind = lExpr.kind;
    let rKind = rExpr.kind;

    if (isOmcNewInst() && lKind == ExprKind.Tuple && rKind == ExprKind.Call) {
      let tCount = lExpr.data1 as u32;
      if (tCount > 0) {
        let poolTup = self.dae.getStringPool();
        let anyZeroSlot = false;
        for (let ti: u32 = 0; ti < tCount; ti++) {
          let le = self.dae.getExprLeft(lhs + ti);
          if (le < self.dae.exprCount && self.dae.getExprKind(le) == ExprKind.Name) {
            let lnId = self.dae.getExprData1(le);
            if (self.exprVisitor.hasArrayShape(lnId)) {
              let nd = self.exprVisitor.getArrayNDims(lnId);
              for (let d: u32 = 1; d <= nd; d++) {
                if (self.exprVisitor.getArrayShapeDim(lnId, d) == 0) {
                  anyZeroSlot = true;
                  break;
                }
              }
            }
          }
        }
        if (anyZeroSlot) {
          let wildId = internStaticString(poolTup, "_");
          let slots = new Array<u32>(tCount as i32);
          for (let ti: u32 = 0; ti < tCount; ti++) {
            let le = self.dae.getExprLeft(lhs + ti);
            let isZeroSlot = false;
            if (le < self.dae.exprCount && self.dae.getExprKind(le) == ExprKind.Name) {
              let lnId = self.dae.getExprData1(le);
              if (self.exprVisitor.hasArrayShape(lnId)) {
                let nd = self.exprVisitor.getArrayNDims(lnId);
                for (let d: u32 = 1; d <= nd; d++) {
                  if (self.exprVisitor.getArrayShapeDim(lnId, d) == 0) {
                    isZeroSlot = true;
                    break;
                  }
                }
              }
            }
            unchecked(slots[ti as i32] = isZeroSlot ? self.dae.addExpression(ExprKind.Name, wildId) : le);
          }
          let newLhs = self.dae.addExpression(ExprKind.Tuple, tCount, unchecked(slots[0]), 0xffffffff);
          for (let ti: u32 = 1; ti < tCount; ti++) {
            self.dae.addExpression(ExprKind.Tuple, 0, unchecked(slots[ti as i32]), 0);
          }
          lhs = newLhs;
          lExpr = ExprAccessor.at(exprData, lhs);
        }
      }
    }

    if (lKind == ExprKind.Tuple && rKind == ExprKind.Tuple) {
      let lCount = lExpr.data1 as u32;
      let rCount = rExpr.data1 as u32;
      if (lCount > 0 && lCount == rCount) {
        let totalEmitted: u32 = 0;
        for (let i: u32 = 0; i < lCount; i++) {
          let lElem = self.dae.getExprLeft(lhs + i);
          let rElem = self.dae.getExprLeft(rhs + i);
          if (lElem != 0xffffffff && rElem != 0xffffffff) {
            totalEmitted += self.emitExpandedEquation(lElem, rElem, isInitial);
          }
        }
        return totalEmitted;
      }
    }

    if (lKind == ExprKind.Name && self.exprVisitor.hasArrayShape(lExpr.data1)) {
      let lNd = self.exprVisitor.getArrayNDims(lExpr.data1);
      for (let d: u32 = 1; d <= lNd; d++) {
        if (self.exprVisitor.getArrayShapeDim(lExpr.data1, d) == 0) {
          return 0;
        }
      }
    }

    if (rKind == ExprKind.IfElse || lKind == ExprKind.IfElse) {
      let pool = self.dae.getStringPool();
      if (lKind == ExprKind.IfElse) {
        let expandedL = self.distributeIfElseOverArrays(lhs, pool);
        if (self.hasError) return 0;
        if (expandedL != lhs) {
          return self.emitExpandedEquation(expandedL, rhs, isInitial);
        }
      }
      if (rKind == ExprKind.IfElse) {
        let expandedR = self.distributeIfElseOverArrays(rhs, pool);
        if (self.hasError) return 0;
        if (expandedR != rhs) {
          return self.emitExpandedEquation(lhs, expandedR, isInitial);
        }
      }
    }

    if ((lKind == ExprKind.ArrayCtor && rKind == ExprKind.Der) || (rKind == ExprKind.ArrayCtor && lKind == ExprKind.Der)) {
      let derSide = rKind == ExprKind.Der ? rhs : lhs;
      let arrSide = rKind == ExprKind.Der ? lhs : rhs;
      let cPool = self.dae.getStringPool();
      let da0 = resolveVarToArrayCtor(self.dae, cPool, self.dae.getExprData1(derSide), self.exprVisitor.tempBuffer);
      if (self.dae.getExprKind(da0) == ExprKind.ArrayCtor) {
        let expandedDer = self.expandDerOverArray(da0);
        return rKind == ExprKind.Der
          ? self.emitExpandedEquation(arrSide, expandedDer, isInitial)
          : self.emitExpandedEquation(expandedDer, arrSide, isInitial);
      }
      let collapsed = self.tryCollapseArrayCtorToWholeExpr(arrSide, cPool);
      if (collapsed != 0xffffffff) {
        let eqL = rKind == ExprKind.Der ? collapsed : derSide;
        let eqR = rKind == ExprKind.Der ? derSide : collapsed;
        let eqIdx = self.dae.addEquation(isInitial ? EqKind.InitialSimple : EqKind.Simple, eqL, eqR, isInitial ? (FLAG_EQ_INITIAL as u32) : 0);
        self.recordEqDesc(eqIdx);
        return 1;
      }
    }

    if ((lKind == ExprKind.ArrayCtor && rKind == ExprKind.Call) || (rKind == ExprKind.ArrayCtor && lKind == ExprKind.Call)) {
      let callSide = rKind == ExprKind.Call ? rhs : lhs;
      let arrSide = rKind == ExprKind.Call ? lhs : rhs;
      let cFnId = self.dae.getExprData1(callSide);
      let cArgc = self.dae.getExprRight(callSide);
      let cPool = self.dae.getStringPool();
      if (cArgc == 1 && (poolMatchesSimple(cPool, cFnId, "der") || poolMatchesSimple(cPool, cFnId, "pre"))) {
        let ca0 = resolveVarToArrayCtor(self.dae, cPool, self.dae.getExprLeft(callSide), self.exprVisitor.tempBuffer);
        if (self.dae.getExprKind(ca0) == ExprKind.ArrayCtor) {
          let expandedCall = self.expandUnaryCallOverArray(cFnId, ca0);
          return rKind == ExprKind.Call
            ? self.emitExpandedEquation(arrSide, expandedCall, isInitial)
            : self.emitExpandedEquation(expandedCall, arrSide, isInitial);
        }
      }
      if (
        !poolMatchesSimple(cPool, cFnId, "fill") &&
        !poolMatchesSimple(cPool, cFnId, "zeros") &&
        !poolMatchesSimple(cPool, cFnId, "ones") &&
        !poolMatchesSimple(cPool, cFnId, "identity") &&
        !poolMatchesSimple(cPool, cFnId, "diagonal") &&
        !poolMatchesSimple(cPool, cFnId, "linspace") &&
        !poolMatchesSimple(cPool, cFnId, "cat")
      ) {
        let collapsed = self.tryCollapseArrayCtorToWholeExpr(arrSide, cPool);
        if (collapsed != 0xffffffff) {
          let eqL = rKind == ExprKind.Call ? collapsed : callSide;
          let eqR = rKind == ExprKind.Call ? callSide : collapsed;
          let eqIdx = self.dae.addEquation(isInitial ? EqKind.InitialSimple : EqKind.Simple, eqL, eqR, isInitial ? (FLAG_EQ_INITIAL as u32) : 0);
          self.recordEqDesc(eqIdx);
          return 1;
        }
      }
    }

    if (lKind == ExprKind.ArrayCtor && rKind == ExprKind.ArrayCtor) {
      let lCount = getArrayCtorCount(self.dae, lhs);
      let rCount = getArrayCtorCount(self.dae, rhs);
      if (lCount != rCount) {
        self.setError(WasmBailReason.ArrayEquationSize);
        return 0;
      }
      if (lCount == 0) return 0;
      let total: u32 = 0;
      for (let i: u32 = 0; i < lCount; i++) {
        let lElem = getArrayCtorElement(self.dae, lhs, i);
        let rElem = getArrayCtorElement(self.dae, rhs, i);
        let count = self.emitExpandedEquation(lElem, rElem, isInitial);
        if (self.hasError) return 0;
        total += count;
      }
      return total;
    }

    let pool = self.dae.getStringPool();
    if ((lKind == ExprKind.ArrayCtor && rKind == ExprKind.Name) || (rKind == ExprKind.ArrayCtor && lKind == ExprKind.Name)) {
      let arrSide = lKind == ExprKind.ArrayCtor ? lhs : rhs;
      let nameSide = lKind == ExprKind.ArrayCtor ? rhs : lhs;
      let otherNameId = self.dae.getExprData1(nameSide);
      if (self.dae.lookupVariableByName(otherNameId) == -1) {
        let resolvedOther = self.resolveOuterToInner(pool, otherNameId);
        if (resolvedOther != otherNameId) otherNameId = resolvedOther;
      }
      let nameSideExpr = otherNameId != self.dae.getExprData1(nameSide) ? self.dae.addExpression(ExprKind.Name, otherNameId) : nameSide;
      let resolvedNameSide = resolveVarToArrayCtor(self.dae, pool, nameSideExpr, self.exprVisitor.tempBuffer);
      if (self.dae.getExprKind(resolvedNameSide) == ExprKind.ArrayCtor) {
        return lKind == ExprKind.Name
          ? self.emitExpandedEquation(resolvedNameSide, arrSide, isInitial)
          : self.emitExpandedEquation(arrSide, resolvedNameSide, isInitial);
      }
      let arrCount = getArrayCtorCount(self.dae, arrSide);
      if (self.isEmptyArrayCtor(arrSide) && self.exprVisitor.isArrayExplicitZero(otherNameId)) {
        return 0;
      }
      if (arrCount > 0 && self.isRecordPrefix(concatArrayIndex1D(pool, otherNameId, 1))) {
        let allRecElems = self.isRecordPrefix(concatArrayIndex1D(pool, otherNameId, arrCount)) &&
          !self.isRecordPrefix(concatArrayIndex1D(pool, otherNameId, arrCount + 1));
        if (allRecElems) {
          let total: u32 = 0;
          for (let i: u32 = 1; i <= arrCount; i++) {
            let elemNameExpr = self.dae.addExpression(ExprKind.Name, concatArrayIndex1D(pool, otherNameId, i));
            let elemArrVal = getArrayCtorElement(self.dae, arrSide, i - 1);
            let count = lKind == ExprKind.Name
              ? self.emitExpandedEquation(elemNameExpr, elemArrVal, isInitial)
              : self.emitExpandedEquation(elemArrVal, elemNameExpr, isInitial);
            if (self.hasError) return 0;
            total += count;
          }
          return total;
        }
      }
      if (arrCount > 0 && self.isRecordPrefix(concatArrayIndex2D(pool, otherNameId, 1, 1))) {
        let row0 = getArrayCtorElement(self.dae, arrSide, 0);
        if (self.dae.getExprKind(row0) == ExprKind.ArrayCtor) {
          let cols = getArrayCtorCount(self.dae, row0);
          if (cols > 0 && self.isRecordPrefix(concatArrayIndex2D(pool, otherNameId, arrCount, cols)) &&
              !self.isRecordPrefix(concatArrayIndex2D(pool, otherNameId, arrCount + 1, 1))) {
            let total: u32 = 0;
            for (let i: u32 = 1; i <= arrCount; i++) {
              let rowCtor = getArrayCtorElement(self.dae, arrSide, i - 1);
              if (self.dae.getExprKind(rowCtor) != ExprKind.ArrayCtor || getArrayCtorCount(self.dae, rowCtor) != cols) {
                self.setError(WasmBailReason.ArrayEquationSize);
                return 0;
              }
              for (let j: u32 = 1; j <= cols; j++) {
                let elemNameExpr = self.dae.addExpression(ExprKind.Name, concatArrayIndex2D(pool, otherNameId, i, j));
                let elemArrVal = getArrayCtorElement(self.dae, rowCtor, j - 1);
                let count = lKind == ExprKind.Name
                  ? self.emitExpandedEquation(elemNameExpr, elemArrVal, isInitial)
                  : self.emitExpandedEquation(elemArrVal, elemNameExpr, isInitial);
                if (self.hasError) return 0;
                total += count;
              }
            }
            return total;
          }
        }
      }
    }

    if (lKind == ExprKind.ArrayCtor && rKind != ExprKind.ArrayCtor &&
        (rKind == ExprKind.Call || ((rKind == ExprKind.Binary || rKind == ExprKind.Unary || rKind == ExprKind.Negate) && self.exprContainsCall(rhs)))) {
      let lDimsEq = getExprDimensions(self.dae, lhs, pool, changetype<usize>(self));
      let rDimsEq = getExprDimensions(self.dae, rhs, pool, changetype<usize>(self));
      if (lDimsEq != 0 && lDimsEq == rDimsEq) {
        let eqIdx = self.dae.addEquation(isInitial ? EqKind.InitialSimple : EqKind.Simple, lhs, rhs, isInitial ? (FLAG_EQ_INITIAL as u32) : 0);
        self.recordEqDesc(eqIdx);
        return 1;
      }
    } else if (rKind == ExprKind.ArrayCtor && lKind != ExprKind.ArrayCtor &&
        (lKind == ExprKind.Call || ((lKind == ExprKind.Binary || lKind == ExprKind.Unary || lKind == ExprKind.Negate) && self.exprContainsCall(lhs)))) {
      let lDimsEq = getExprDimensions(self.dae, lhs, pool, changetype<usize>(self));
      let rDimsEq = getExprDimensions(self.dae, rhs, pool, changetype<usize>(self));
      if (lDimsEq != 0 && lDimsEq == rDimsEq) {
        let eqIdx = self.dae.addEquation(isInitial ? EqKind.InitialSimple : EqKind.Simple, lhs, rhs, isInitial ? (FLAG_EQ_INITIAL as u32) : 0);
        self.recordEqDesc(eqIdx);
        return 1;
      }
    }

    if (lKind == ExprKind.ArrayCtor || rKind == ExprKind.ArrayCtor) {
      self.setError(WasmBailReason.ArrayEquationNonCtor);
      return 0;
    }

    if (lKind == ExprKind.Name) {
      let lNameId = lExpr.data1;
      if (self.dae.lookupVariableByName(lNameId) == -1) {
        lNameId = self.resolveOuterToInner(pool, lNameId);
        if (lNameId != lExpr.data1) {
          lhs = self.dae.addExpression(ExprKind.Name, lNameId);
          lExpr = ExprAccessor.at(self.dae.getExprData(), lhs);
        }
      }
      if (self.dae.lookupVariableByName(lNameId) == -1 && !pool.isTime(lNameId) && !self.isInsideExpandableBus(lNameId, pool)) {
        if (self.isRecordPrefix(lNameId)) {
          return self.emitRecordExpandedEquation(lNameId, rhs, isInitial);
        }
        if (rKind == ExprKind.Name && self.isRecordPrefix(concatArrayIndex1D(pool, lNameId, 1))) {
          let rNameIdSym = rExpr.data1;
          if (self.dae.lookupVariableByName(rNameIdSym) == -1) {
            rNameIdSym = self.resolveOuterToInner(pool, rNameIdSym);
          }
          if (self.isRecordPrefix(concatArrayIndex1D(pool, rNameIdSym, 1))) {
            let total: u32 = 0;
            let idx: u32 = 1;
            while (self.isRecordPrefix(concatArrayIndex1D(pool, lNameId, idx)) &&
                   self.isRecordPrefix(concatArrayIndex1D(pool, rNameIdSym, idx))) {
              let lElemExpr = self.dae.addExpression(ExprKind.Name, concatArrayIndex1D(pool, lNameId, idx));
              let rElemExpr = self.dae.addExpression(ExprKind.Name, concatArrayIndex1D(pool, rNameIdSym, idx));
              total += self.emitExpandedEquation(lElemExpr, rElemExpr, isInitial);
              if (self.hasError) return 0;
              idx++;
            }
            if (total > 0) return total;
          }
        }
        let isScalarizedArr = self.exprVisitor.getArrayShapeDim(lNameId, 1) > 0 ||
          self.dae.lookupVariableByName(concatArrayIndex1D(pool, lNameId, 1)) >= 0;
        if (!isScalarizedArr) {
          if (self.isComponentDisabled(lNameId, pool)) {
            if (rKind == ExprKind.IntLiteral) {
              rhs = self.dae.addRealLiteral(rExpr.data1 as f64);
            }
            let eqKind = isInitial ? EqKind.InitialSimple : EqKind.Simple;
            self.dae.addEquation(eqKind, lhs, rhs);
            return 1;
          }
          self.setError(WasmBailReason.EquationLhsUnresolved);
          return 0;
        }
      }
    }
    if (rKind == ExprKind.Name) {
      let rNameId = rExpr.data1;
      if (self.dae.lookupVariableByName(rNameId) == -1) {
        rNameId = self.resolveOuterToInner(pool, rNameId);
        if (rNameId != rExpr.data1) {
          rhs = self.dae.addExpression(ExprKind.Name, rNameId);
          rExpr = ExprAccessor.at(self.dae.getExprData(), rhs);
        }
      }
      if (self.dae.lookupVariableByName(rNameId) == -1 && !pool.isTime(rNameId) && !self.isInsideExpandableBus(rNameId, pool) && !self.isRecordPrefix(rNameId)) {
        let isScalarizedArr = self.exprVisitor.getArrayShapeDim(rNameId, 1) > 0 ||
          self.dae.lookupVariableByName(concatArrayIndex1D(pool, rNameId, 1)) >= 0;
        if (!isScalarizedArr) {
          self.setError(WasmBailReason.EquationRhsUnresolved);
          return 0;
        }
      }
    }

    let isLhsLit = (lKind == ExprKind.IntLiteral || lKind == ExprKind.RealLiteral || lKind == ExprKind.BoolLiteral || lKind == ExprKind.EnumLiteral);
    let isRhsVar = (rKind == ExprKind.Name);
    if (isLhsLit && isRhsVar) {
      let tmp = lhs;
      lhs = rhs;
      rhs = tmp;
      let tmpKind = lKind;
      lKind = rKind;
      rKind = tmpKind;
    }

    let isArrCallEq = !isInitial && (
      (lKind == ExprKind.Name && (rKind == ExprKind.Call || rKind == ExprKind.Comprehension || self.exprContainsCall(rhs)) && self.dae.lookupVariableByName(self.dae.getExprData1(lhs)) == -1) ||
      (rKind == ExprKind.Name && (lKind == ExprKind.Call || lKind == ExprKind.Comprehension || self.exprContainsCall(lhs)) && self.dae.lookupVariableByName(self.dae.getExprData1(rhs)) == -1)
    );
    if (!isArrCallEq) {
      if (self.exprVisitor.isRealExpr(lhs) && !self.exprVisitor.isRealExpr(rhs)) {
        rhs = self.exprVisitor.wrapRealCast(rhs);
      } else if (!self.exprVisitor.isRealExpr(lhs) && self.exprVisitor.isRealExpr(rhs)) {
        lhs = self.exprVisitor.wrapRealCast(lhs);
      }
    }

    let eqKind = isArrCallEq ? EqKind.Array : (isInitial ? EqKind.InitialSimple : EqKind.Simple);
    let eqIdx = self.dae.addEquation(eqKind, lhs, rhs, isInitial ? (FLAG_EQ_INITIAL as u32) : 0);
    self.recordEqDesc(eqIdx);
    return 1;
  }


export function ke_lowerAllClassEquations(self: ModelicaFlattener, classNodePtr: u32, prefixPathId: u32) : u32 {
    return self.lowerAllClassEquationsLoc(locMakeRoot(classNodePtr), prefixPathId);
  }

export function ke_lowerAllClassEquationsLoc(self: ModelicaFlattener, classLoc: u64, prefixPathId: u32) : u32 {
    if (locIsNull(classLoc)) return 0;
    let pool = self.dae.getStringPool();
    let compLoc = findCompositionLoc(classLoc);
    if (locIsNull(compLoc)) {
      let shortSpec = self.findShortClassSpecifier(classLoc);
      if (!locIsNull(shortSpec)) {
        let baseNameNode = locFindDescendant(shortSpec, SyntaxType.TYPE_SPECIFIER);
        if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(shortSpec, SyntaxType.NAME);
        if (!locIsNull(baseNameNode)) {
          let baseNameId = locIntern(pool, baseNameNode);
          let targetClassLoc = self.findClassLoc(classLoc, baseNameId, pool);
          if (!locIsNull(targetClassLoc) && targetClassLoc != classLoc) {
            let shortModLoc = findClassModificationLoc(shortSpec);
            if (!locIsNull(shortModLoc)) {
              let shortEnvPtr = ModificationEnvironment.create(self.scopeStack.currentEnvPtrForPrefix(prefixPathId));
              populateEnvFromClassModLoc(shortEnvPtr, shortModLoc, pool, self.exprVisitor, true);
              self.scopeStack.push(0, shortEnvPtr, prefixPathId, 0);
              let eqRes = self.lowerAllClassEquationsLoc(targetClassLoc, prefixPathId);
              self.scopeStack.pop();
              return eqRes;
            }
            return self.lowerAllClassEquationsLoc(targetClassLoc, prefixPathId);
          }
        }
      }
      return 0;
    }

    let prevClassLoc = self.currentClassLoc;
    self.currentClassLoc = classLoc;
    let eqCountBefore = self.dae.eqCount;
    self.lowerCompositionEquations(compLoc, prefixPathId, pool);
    self.currentClassLoc = prevClassLoc;
    return self.dae.eqCount - eqCountBefore;
  }

export function ke_lowerCompositionEquations(self: ModelicaFlattener, parentLoc: u64, prefixPathId: u32, pool: ArenaStringPool) : void {
    // Pass 1: Equation and algorithm sections (matching OpenModelica composition equation priority)
    let ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let ct = locType(ch);
      if (ct == SyntaxType.EQUATION_SECTION || ct == SyntaxType.ALGORITHM_SECTION) {
        self.lowerElementEquationsLoc(ch, prefixPathId, pool);
      }
      ch = locNextSibling(ch);
    }
    // Pass 2: Other elements (sub-components, extends clauses, etc.)
    ch = locFirstChild(parentLoc);
    while (!locIsNull(ch)) {
      let ct = locType(ch);
      if (ct != SyntaxType.EQUATION_SECTION && ct != SyntaxType.ALGORITHM_SECTION) {
        self.lowerElementEquationsLoc(ch, prefixPathId, pool);
      }
      ch = locNextSibling(ch);
    }
  }

export function ke_lowerElementEquationsLoc(self: ModelicaFlattener, elementLoc: u64, prefixPathId: u32, pool: ArenaStringPool, maxDepth: i32 = 120) : u32 {
    if (locIsNull(elementLoc) || maxDepth <= 0) return 0;
    if (self.hasError) return 0;
    let ct = locType(elementLoc);

    if (ct == SyntaxType.ALGORITHM_SECTION) {
      return self.lowerAlgorithmSectionLoc(elementLoc, prefixPathId);
    }

    if (ct == SyntaxType.EQUATION_SECTION) {
      let isInit: boolean = false;
      let firstCh = locFirstNonEmptyChild(elementLoc);
      if (!locIsNull(firstCh) && (locMatches(firstCh, "initial") || locType(firstCh) == 60)) {
        isInit = true;
      }
      self.scopeStack.push(0, 0, prefixPathId, 0);
      let res = self.lowerEquationSectionLoc(elementLoc, isInit);
      self.scopeStack.pop();
      return res;
    }

    if (ct == SyntaxType.EXTENDS_CLAUSE) {
      let baseNameNode = locFindChild(elementLoc, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindChild(elementLoc, SyntaxType.NAME);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(elementLoc, SyntaxType.TYPE_SPECIFIER);
      if (locIsNull(baseNameNode)) baseNameNode = locFindDescendant(elementLoc, SyntaxType.NAME);
      if (!locIsNull(baseNameNode)) {
        let baseNameId = locIntern(pool, baseNameNode);
        let baseClassLoc: u64 = self.findClassLoc(self.currentClassLoc, baseNameId, pool);
        if (!locIsNull(baseClassLoc)) {
          let extModLoc = findClassModificationLoc(elementLoc);
          let extEnvPtr: u32 = 0;
          if (!locIsNull(extModLoc)) {
            extEnvPtr = ModificationEnvironment.create(self.scopeStack.currentEnvPtrForPrefix(prefixPathId));
            populateEnvFromClassModLoc(extEnvPtr, extModLoc, pool, self.exprVisitor, true);
          }
          if (extEnvPtr != 0) {
            self.scopeStack.push(0, extEnvPtr, prefixPathId, 0);
            let eqRes = self.lowerAllClassEquationsLoc(baseClassLoc, prefixPathId);
            self.scopeStack.pop();
            return eqRes;
          }
          return self.lowerAllClassEquationsLoc(baseClassLoc, prefixPathId);
        }
      }
      return 0;
    }

    if (ct == SyntaxType.COMPONENT_CLAUSE || ct == SyntaxType.COMPONENT_CLAUSE1) {
      return self.lowerComponentEquationsLoc(elementLoc, prefixPathId, pool);
    }

    if (ct != SyntaxType.CLASS_DEFINITION) {
      let sub = locFirstChild(elementLoc);
      let isInner = false;
      let isOuter = false;
      while (!locIsNull(sub)) {
        let st = locType(sub);
        if (locMatches(sub, "inner") || (st == SyntaxType.TOKEN_INNER && locLen(sub) > 0)) {
          isInner = true;
        } else if (locMatches(sub, "outer") || (st == SyntaxType.TOKEN_OUTER && locLen(sub) > 0)) {
          isOuter = true;
        }
        sub = locNextSibling(sub);
      }
      if (isOuter && !isInner) {
        return 0;
      }
      sub = locFirstChild(elementLoc);
      let count: u32 = 0;
      while (!locIsNull(sub)) {
        count += self.lowerElementEquationsLoc(sub, prefixPathId, pool, maxDepth - 1);
        sub = locNextSibling(sub);
      }
      return count;
    }

    return 0;
  }

export function ke_lowerComponentEquationsLoc(self: ModelicaFlattener, clauseLoc: u64, prefixPathId: u32, pool: ArenaStringPool) : u32 {
    let typeSpecLoc = locFindDescendant(clauseLoc, SyntaxType.TYPE_SPECIFIER);
    if (locIsNull(typeSpecLoc)) return 0;

    if (locMatches(typeSpecLoc, "Real") ||
        locMatches(typeSpecLoc, "Integer") ||
        locMatches(typeSpecLoc, "Boolean") ||
        locMatches(typeSpecLoc, "String")) {
      return 0;
    }

    let clauseSubscriptsLoc = self.findClauseSubscripts(clauseLoc);
    let clauseDims = !locIsNull(clauseSubscriptsLoc)
      ? parseArrayDimensionsLoc(clauseSubscriptsLoc, self.dae, pool, prefixPathId, self.scopeStackPtr)
      : 0;
    let clauseDim1: u32 = 0;
    let clauseDim2: u32 = 0;
    let clauseDim3: u32 = 0;
    let clauseDim4: u32 = 0;
    if (clauseDims != 0xffffffffffffffff && clauseDims != 0) {
      clauseDim1 = (clauseDims >> 32) as u32;
      clauseDim2 = (clauseDims & 0xffffffff) as u32;
      clauseDim3 = getLastParsedDim3();
      clauseDim4 = getLastParsedDim4();
    }

    let typeNameId = locIntern(pool, typeSpecLoc);
    let subClassLoc: u64 = self.findClassLoc(self.currentClassLoc, typeNameId, pool);

    return self.lowerComponentEquationsDeclarations(clauseLoc, subClassLoc, prefixPathId, pool, typeNameId, clauseDim1, clauseDim2, clauseDim3, clauseDim4);
  }

export function ke_lowerComponentEquationsDeclarations(self: ModelicaFlattener, parentLoc: u64, subClassLoc: u64, prefixPathId: u32, pool: ArenaStringPool, clauseTypeNameId: u32 = 0, clauseDim1: u32 = 0, clauseDim2: u32 = 0, clauseDim3: u32 = 0, clauseDim4: u32 = 0) : u32 {
    let ch = locFirstChild(parentLoc);
    let count: u32 = 0;
    while (!locIsNull(ch)) {
      let t = locType(ch);
      if (t == SyntaxType.DECLARATION) {
        let idLoc = locFirstNonEmptyChild(ch);
        if (!locIsNull(idLoc)) {
          let innerId = locFindDescendant(idLoc, SyntaxType.IDENTIFIER);
          if (!locIsNull(innerId)) idLoc = innerId;
          let compNameId = locIntern(pool, idLoc);
          let fullVarNameId = prefixPathId != 0 ? pool.concatIds(prefixPathId, compNameId) : compNameId;

          if (self.isComponentDisabled(fullVarNameId, pool)) {
            ch = locNextSibling(ch);
            continue;
          }

          let origTypeNameId = clauseTypeNameId;
          let effectiveTypeNameId = clauseTypeNameId;
          let effectiveSubClassLoc = subClassLoc;
          if (self.scopeStackPtr != 0) {
            let ss = changetype<ScopeStack>(self.scopeStackPtr);
            let redeclCompTypeId = ss.lookupRedeclareCurrentPrefix(compNameId);
            if (redeclCompTypeId == 0 && prefixPathId != 0) {
              redeclCompTypeId = ss.lookupRedeclareRootPath(pool, fullVarNameId);
            }
            if (redeclCompTypeId != 0) {
              effectiveTypeNameId = redeclCompTypeId;
              effectiveSubClassLoc = self.findClassLoc(self.currentClassLoc, effectiveTypeNameId, pool);
            } else if (effectiveTypeNameId != 0) {
              let redeclClassId = ss.lookupRedeclare(effectiveTypeNameId);
              if (redeclClassId == 0) redeclClassId = ss.lookupRedeclarePath(pool, effectiveTypeNameId);
              if (redeclClassId != 0) {
                effectiveTypeNameId = redeclClassId;
                effectiveSubClassLoc = self.findClassLoc(self.currentClassLoc, effectiveTypeNameId, pool);
              }
            }
          }

          if (locIsNull(effectiveSubClassLoc)) {
            ch = locNextSibling(ch);
            continue;
          }

          let modLoc = locFindDescendant(ch, SyntaxType.MODIFICATION);
          let subEnvPtr: u32 = 0;
          if (origTypeNameId != 0 && origTypeNameId != effectiveTypeNameId) {
            subEnvPtr = self.applyRedeclareShortMods(origTypeNameId, effectiveTypeNameId, subEnvPtr, pool);
          }
          let classModLoc = findClassModificationLoc(modLoc);
          if (!locIsNull(classModLoc)) {
            if (subEnvPtr == 0) subEnvPtr = ModificationEnvironment.create(0);
            populateEnvFromClassModLoc(subEnvPtr, classModLoc, pool, self.exprVisitor);
          }
          if (self.scopeStackPtr != 0) {
            let ss = changetype<ScopeStack>(self.scopeStackPtr);
            if (origTypeNameId != 0 && origTypeNameId != effectiveTypeNameId) {
              let origTypeEnv = ss.lookupNested(origTypeNameId);
              if (origTypeEnv == 0) origTypeEnv = ss.lookupNestedPath(pool, origTypeNameId);
              if (origTypeEnv != 0) {
                if (subEnvPtr == 0) subEnvPtr = ModificationEnvironment.create(0);
                changetype<ModificationEnvironment>(subEnvPtr).mergeFrom(changetype<ModificationEnvironment>(origTypeEnv));
              }
            }
            if (effectiveTypeNameId != 0) {
              let typeEnv = ss.lookupNested(effectiveTypeNameId);
              if (typeEnv == 0) typeEnv = ss.lookupNestedPath(pool, effectiveTypeNameId);
              if (typeEnv != 0) {
                if (subEnvPtr == 0) subEnvPtr = ModificationEnvironment.create(0);
                changetype<ModificationEnvironment>(subEnvPtr).mergeFrom(changetype<ModificationEnvironment>(typeEnv));
              }
            }
            let outerChildEnv = ss.lookupNestedCurrentPrefix(compNameId);
            if (outerChildEnv == 0 && prefixPathId != 0) {
              outerChildEnv = ss.lookupNestedRootPath(pool, fullVarNameId);
            }
            if (outerChildEnv != 0) {
              if (subEnvPtr == 0) subEnvPtr = ModificationEnvironment.create(0);
              changetype<ModificationEnvironment>(subEnvPtr).mergeFrom(changetype<ModificationEnvironment>(outerChildEnv));
            }
          }

          let dim1: u32 = clauseDim1;
          let dim2: u32 = clauseDim2;
          let dim3: u32 = clauseDim3;
          let dim4: u32 = clauseDim4;
          let declSubscriptsLoc = self.findDeclarationSubscripts(ch);
          let declDims = parseArrayDimensionsLoc(declSubscriptsLoc, self.dae, pool, prefixPathId, self.scopeStackPtr);
          if (declDims != 0xffffffffffffffff && declDims != 0) {
            let d1 = (declDims >> 32) as u32;
            let d2 = (declDims & 0xffffffff) as u32;
            let d3 = getLastParsedDim3();
            let d4 = getLastParsedDim4();
            if (dim1 == 0) {
              dim1 = d1; dim2 = d2; dim3 = d3; dim4 = d4;
            } else if (dim2 == 0) {
              dim2 = d1; dim3 = d2; dim4 = d3;
            } else if (dim3 == 0) {
              dim3 = d1; dim4 = d2;
            } else if (dim4 == 0) {
              dim4 = d1;
            }
          }
          if (dim1 > 0) {
            self.registerArrayShape(fullVarNameId, dim1, dim2, dim3, 0, dim4);
            if (prefixPathId != 0) {
              self.registerArrayShape(compNameId, dim1, dim2, dim3, 0, dim4);
            }
            if (dim2 == 0) {
              for (let i: u32 = 1; i <= dim1; i++) {
                let elemWatermark = ModificationEnvironment.getWatermark();
                let subPrefix = concatArrayIndex1D(pool, fullVarNameId, i);
                let elemEnvPtr = subEnvPtr != 0 ? self.sliceEnvForArrayElem1D(subEnvPtr, i, prefixPathId, pool) : 0;
                self.scopeStack.push(0, elemEnvPtr, subPrefix, 0);
                count += self.lowerAllClassEquationsLoc(effectiveSubClassLoc, subPrefix);
                self.scopeStack.pop();
                ModificationEnvironment.restoreWatermark(elemWatermark);
              }
            } else {
              for (let i: u32 = 1; i <= dim1; i++) {
                for (let j: u32 = 1; j <= dim2; j++) {
                  let elemWatermark = ModificationEnvironment.getWatermark();
                  let subPrefix = concatArrayIndex2D(pool, fullVarNameId, i, j);
                  let elemEnvPtr = subEnvPtr != 0 ? self.sliceEnvForArrayElem2D(subEnvPtr, i, j, dim2, prefixPathId, pool) : 0;
                  self.scopeStack.push(0, elemEnvPtr, subPrefix, 0);
                  count += self.lowerAllClassEquationsLoc(effectiveSubClassLoc, subPrefix);
                  self.scopeStack.pop();
                  ModificationEnvironment.restoreWatermark(elemWatermark);
                }
              }
            }
          } else {
            self.scopeStack.push(0, subEnvPtr, fullVarNameId, 0);
            count += self.lowerAllClassEquationsLoc(effectiveSubClassLoc, fullVarNameId);
            self.scopeStack.pop();
          }
        }
      } else if (t != SyntaxType.TYPE_SPECIFIER && t != SyntaxType.TYPE_PREFIX) {
        count += self.lowerComponentEquationsDeclarations(ch, subClassLoc, prefixPathId, pool, clauseTypeNameId, clauseDim1, clauseDim2, clauseDim3, clauseDim4);
      }
      ch = locNextSibling(ch);
    }
    return count;
  }

