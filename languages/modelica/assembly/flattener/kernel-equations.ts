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

export function ke_exprContainsCall(self: ModelicaFlattener, exprId: u32, depth: i32 = 0) : boolean {
    if (exprId >= self.dae.exprCount || depth > 24) return false;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.Call || k == ExprKind.Comprehension) return true;
    if (k == ExprKind.Unary || k == ExprKind.Negate) {
      return self.exprContainsCall(self.dae.getExprLeft(exprId), depth + 1);
    }
    if (k == ExprKind.Binary || k == ExprKind.IfElse) {
      return self.exprContainsCall(self.dae.getExprLeft(exprId), depth + 1) ||
        self.exprContainsCall(self.dae.getExprRight(exprId), depth + 1);
    }
    return false;
  }

export function ke_exprContainsNonCastCall(self: ModelicaFlattener, exprId: u32, depth: i32 = 0) : boolean {
    if (exprId >= self.dae.exprCount || depth > 24) return false;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.Call) {
      let fnId = self.dae.getExprData1(exprId);
      let pool = self.dae.getStringPool();
      if (!poolMatchesSimple(pool, fnId, "/*Real*/") && !poolMatchesSimple(pool, fnId, "Real")) {
        return true;
      }
      let argc = self.dae.getExprRight(exprId);
      if (argc > 0 && self.exprContainsNonCastCall(self.dae.getExprLeft(exprId), depth + 1)) return true;
      for (let i: u32 = 1; i < argc; i++) {
        if (exprId + i < self.dae.exprCount && self.dae.getExprKind(exprId + i) == ExprKind.Tuple) {
          if (self.exprContainsNonCastCall(self.dae.getExprLeft(exprId + i), depth + 1)) return true;
        }
      }
      return false;
    }
    if (k == ExprKind.Unary || k == ExprKind.Negate || k == ExprKind.Der || k == ExprKind.Pre) {
      return self.exprContainsNonCastCall(self.dae.getExprLeft(exprId), depth + 1);
    }
    if (k == ExprKind.Binary) {
      return self.exprContainsNonCastCall(self.dae.getExprLeft(exprId), depth + 1) ||
        self.exprContainsNonCastCall(self.dae.getExprRight(exprId), depth + 1);
    }
    if (k == ExprKind.IfElse) {
      return self.exprContainsNonCastCall(self.dae.getExprData1(exprId), depth + 1) ||
        self.exprContainsNonCastCall(self.dae.getExprLeft(exprId), depth + 1) ||
        self.exprContainsNonCastCall(self.dae.getExprRight(exprId), depth + 1);
    }
    if (k == ExprKind.ArrayCtor) {
      let cnt = getArrayCtorCount(self.dae, exprId);
      for (let i: u32 = 0; i < cnt; i++) {
        if (self.exprContainsNonCastCall(getArrayCtorElement(self.dae, exprId, i), depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.Subscript) {
      if (self.exprContainsNonCastCall(self.dae.getExprData1(exprId), depth + 1)) return true;
      let sc = self.dae.getExprRight(exprId);
      for (let i: u32 = 0; i < sc; i++) {
        let si = i == 0 ? self.dae.getExprLeft(exprId) : self.dae.getExprLeft(exprId + i);
        if (self.exprContainsNonCastCall(si, depth + 1)) return true;
      }
      return false;
    }
    return false;
  }

export function ke_exprReferencesVar(self: ModelicaFlattener, exprId: u32, varId: u32, depth: i32 = 0) : boolean {
    if (varId == 0 || exprId >= self.dae.exprCount || depth > 24) return false;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.Name) {
      return self.dae.getExprData1(exprId) == varId;
    }
    if (k == ExprKind.Unary || k == ExprKind.Negate || k == ExprKind.Der || k == ExprKind.Pre) {
      return self.exprReferencesVar(self.dae.getExprLeft(exprId), varId, depth + 1);
    }
    if (k == ExprKind.Binary) {
      return self.exprReferencesVar(self.dae.getExprLeft(exprId), varId, depth + 1) ||
        self.exprReferencesVar(self.dae.getExprRight(exprId), varId, depth + 1);
    }
    if (k == ExprKind.IfElse) {
      return self.exprReferencesVar(self.dae.getExprData1(exprId), varId, depth + 1) ||
        self.exprReferencesVar(self.dae.getExprLeft(exprId), varId, depth + 1) ||
        self.exprReferencesVar(self.dae.getExprRight(exprId), varId, depth + 1);
    }
    if (k == ExprKind.Call) {
      let argc = self.dae.getExprRight(exprId);
      if (argc > 0 && self.exprReferencesVar(self.dae.getExprLeft(exprId), varId, depth + 1)) return true;
      for (let i: u32 = 1; i < argc; i++) {
        if (exprId + i < self.dae.exprCount && self.dae.getExprKind(exprId + i) == ExprKind.Tuple) {
          if (self.exprReferencesVar(self.dae.getExprLeft(exprId + i), varId, depth + 1)) return true;
        }
      }
      return false;
    }
    if (k == ExprKind.ArrayCtor) {
      let cnt = getArrayCtorCount(self.dae, exprId);
      for (let i: u32 = 0; i < cnt; i++) {
        if (self.exprReferencesVar(getArrayCtorElement(self.dae, exprId, i), varId, depth + 1)) return true;
      }
      return false;
    }
    if (k == ExprKind.Subscript) {
      if (self.exprReferencesVar(self.dae.getExprData1(exprId), varId, depth + 1)) return true;
      let sc = self.dae.getExprRight(exprId);
      for (let i: u32 = 0; i < sc; i++) {
        let si = i == 0 ? self.dae.getExprLeft(exprId) : self.dae.getExprLeft(exprId + i);
        if (self.exprReferencesVar(si, varId, depth + 1)) return true;
      }
      return false;
    }
    return false;
  }

export function ke_expandDerOverArray(self: ModelicaFlattener, arrCtorId: u32) : u32 {
    let cnt = getArrayCtorCount(self.dae, arrCtorId);
    let sStart = self.exprVisitor.tempBuffer.length;
    for (let i: u32 = 0; i < cnt; i++) {
      self.exprVisitor.tempBuffer.push(0);
    }
    for (let i: u32 = 0; i < cnt; i++) {
      let elem = getArrayCtorElement(self.dae, arrCtorId, i);
      let v = self.dae.getExprKind(elem) == ExprKind.ArrayCtor
        ? self.expandDerOverArray(elem)
        : self.dae.addDer(elem);
      self.exprVisitor.tempBuffer.set(sStart + i, v);
    }
    let out = addArrayCtorFromChunked(self.dae, self.exprVisitor.tempBuffer, sStart, cnt);
    self.exprVisitor.tempBuffer.length = sStart;
    return out;
  }

export function ke_expandUnaryCallOverArray(self: ModelicaFlattener, fnNameId: u32, arrCtorId: u32) : u32 {
    let cnt = getArrayCtorCount(self.dae, arrCtorId);
    let sStart = self.exprVisitor.tempBuffer.length;
    for (let i: u32 = 0; i < cnt; i++) {
      self.exprVisitor.tempBuffer.push(0);
    }
    for (let i: u32 = 0; i < cnt; i++) {
      let elem = getArrayCtorElement(self.dae, arrCtorId, i);
      let v = self.dae.getExprKind(elem) == ExprKind.ArrayCtor
        ? self.expandUnaryCallOverArray(fnNameId, elem)
        : self.dae.addExpression(ExprKind.Call, fnNameId, elem, 1);
      self.exprVisitor.tempBuffer.set(sStart + i, v);
    }
    let out = addArrayCtorFromChunked(self.dae, self.exprVisitor.tempBuffer, sStart, cnt);
    self.exprVisitor.tempBuffer.length = sStart;
    return out;
  }

export function ke_tryCollapseArrayCtorToWholeExpr(self: ModelicaFlattener, arrCtorId: u32, pool: ArenaStringPool) : u32 {
    let cnt = getArrayCtorCount(self.dae, arrCtorId);
    if (cnt == 0) return 0xffffffff;
    let elem0 = getArrayCtorElement(self.dae, arrCtorId, 0);
    let ek0 = self.dae.getExprKind(elem0);
    if (ek0 == ExprKind.Name) {
      let n0 = self.dae.getExprData1(elem0);
      let base0 = stripTrailingSubscriptsId(pool, n0);
      if (base0 == n0 || concatArrayIndex1D(pool, base0, 1) != n0) return 0xffffffff;
      for (let i: u32 = 1; i < cnt; i++) {
        let ei = getArrayCtorElement(self.dae, arrCtorId, i);
        if (self.dae.getExprKind(ei) != ExprKind.Name || self.dae.getExprData1(ei) != concatArrayIndex1D(pool, base0, i + 1)) {
          return 0xffffffff;
        }
      }
      return self.dae.addExpression(ExprKind.Name, base0);
    }
    if (ek0 == ExprKind.ArrayCtor) {
      let cols = getArrayCtorCount(self.dae, elem0);
      if (cols == 0) return 0xffffffff;
      let e00 = getArrayCtorElement(self.dae, elem0, 0);
      if (self.dae.getExprKind(e00) != ExprKind.Name) return 0xffffffff;
      let n00 = self.dae.getExprData1(e00);
      let base0 = stripTrailingSubscriptsId(pool, n00);
      if (base0 == n00 || concatArrayIndex2D(pool, base0, 1, 1) != n00) return 0xffffffff;
      for (let r: u32 = 0; r < cnt; r++) {
        let rowC = getArrayCtorElement(self.dae, arrCtorId, r);
        if (self.dae.getExprKind(rowC) != ExprKind.ArrayCtor || getArrayCtorCount(self.dae, rowC) != cols) return 0xffffffff;
        for (let c: u32 = 0; c < cols; c++) {
          let rc = getArrayCtorElement(self.dae, rowC, c);
          if (self.dae.getExprKind(rc) != ExprKind.Name || self.dae.getExprData1(rc) != concatArrayIndex2D(pool, base0, r + 1, c + 1)) {
            return 0xffffffff;
          }
        }
      }
      return self.dae.addExpression(ExprKind.Name, base0);
    }
    if (ek0 == ExprKind.Call && self.dae.getExprRight(elem0) == 1 && poolMatchesSimple(pool, self.dae.getExprData1(elem0), "pre")) {
      let preFnId = self.dae.getExprData1(elem0);
      let a0 = self.dae.getExprLeft(elem0);
      if (self.dae.getExprKind(a0) != ExprKind.Name) return 0xffffffff;
      let n0 = self.dae.getExprData1(a0);
      let base0 = stripTrailingSubscriptsId(pool, n0);
      if (base0 == n0 || concatArrayIndex1D(pool, base0, 1) != n0) return 0xffffffff;
      for (let i: u32 = 1; i < cnt; i++) {
        let ei = getArrayCtorElement(self.dae, arrCtorId, i);
        if (self.dae.getExprKind(ei) != ExprKind.Call || self.dae.getExprRight(ei) != 1 || self.dae.getExprData1(ei) != preFnId) {
          return 0xffffffff;
        }
        let ai = self.dae.getExprLeft(ei);
        if (self.dae.getExprKind(ai) != ExprKind.Name || self.dae.getExprData1(ai) != concatArrayIndex1D(pool, base0, i + 1)) {
          return 0xffffffff;
        }
      }
      let baseExpr = self.dae.addExpression(ExprKind.Name, base0);
      return self.dae.addExpression(ExprKind.Call, preFnId, baseExpr, 1);
    }
    return 0xffffffff;
  }

export function ke_evalConstScalar(self: ModelicaFlattener, exprId: u32, depth: i32 = 0, markFinal: boolean = false, constOnly: boolean = false, noMutableRealParams: boolean = false, fromDaeBinding: boolean = false) : bool {
    if (exprId >= self.dae.exprCount || depth > 30) return false;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.RealLiteral) {
      self.scalarOutVal = self.dae.getExprRealValue(exprId);
      return true;
    }
    if (k == ExprKind.IntLiteral) {
      self.scalarOutVal = (self.dae.getExprData1(exprId) as i32) as f64;
      return true;
    }
    if (k == ExprKind.BoolLiteral) {
      self.scalarOutVal = self.dae.getExprData1(exprId) != 0 ? 1.0 : 0.0;
      return true;
    }
    if (k == ExprKind.EnumLiteral) {
      self.scalarOutVal = (self.dae.getExprData1(exprId) as i32) as f64;
      return true;
    }
    if (k == ExprKind.Name) {
      let nameId = self.dae.getExprData1(exprId);
      let pool = self.dae.getStringPool();
      let enumVal = self.lookupEnumLiteral(nameId);
      if (enumVal != 0) {
        let ord = (enumVal >> 32) as i32;
        if (ord >= 1) {
          self.scalarOutVal = ord as f64;
          return true;
        }
      }
      if (pool.hasDot(nameId)) {
        let enumTypeId = pool.getParentPrefix(nameId);
        let targetLitId = getPathLastPart(pool, nameId);
        let enumLoc = self.findClassLoc(self.currentClassLoc, enumTypeId, pool);
        if (locIsNull(enumLoc)) enumLoc = self.findClassLoc(self.rootProgramLoc, enumTypeId, pool);
        let enumListLoc: u64 = !locIsNull(enumLoc) ? locFindDescendant(enumLoc, SyntaxType.ENUM_LIST) : 0;
        if (!locIsNull(enumListLoc)) {
          let stk = new Array<u64>();
          stk.push(enumListLoc);
          let curOrd: i32 = 0;
          while (stk.length > 0) {
            let cur = stk.pop();
            if (locType(cur) == SyntaxType.ENUMERATION_LITERAL) {
              curOrd++;
              let idLoc = locFindDescendant(cur, SyntaxType.IDENTIFIER);
              if (locIsNull(idLoc)) idLoc = locFindDescendant(cur, SyntaxType.TOKEN_IDENTIFIER_ALT);
              if (!locIsNull(idLoc) && locIntern(pool, idLoc) == targetLitId) {
                self.scalarOutVal = curOrd as f64;
                return true;
              }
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
        }
      }
      let resolvedNameId = fromDaeBinding ? nameId : self.exprVisitor.resolveVarName(nameId);
      let varIdx: i32 = -1;
      let pfx: u32 = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
      if (fromDaeBinding) {
        varIdx = self.dae.lookupVariableByName(nameId);
      } else {
        if (pfx != 0 && !pool.hasDot(nameId)) {
          varIdx = self.dae.lookupVariableByName(self.exprVisitor.resolveVarName(pool.concatIds(pfx, nameId)));
        }
        if (varIdx < 0) varIdx = self.dae.lookupVariableByName(resolvedNameId);
        if (varIdx < 0) varIdx = self.dae.lookupVariableByName(nameId);
      }
      if (constOnly && varIdx >= 0) {
        let vVarCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32).variability;
        if (vVarCheck != Variability.Constant) return false;
      }
      if (noMutableRealParams && varIdx >= 0) {
        let vaCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        if (isOmcNewInst()) {
          if (vaCheck.variability == Variability.Parameter && !vaCheck.hasFlag(FLAG_VAR_EVALUATE)) {
            return false;
          }
        } else if (vaCheck.variability == Variability.Parameter && vaCheck.varType == (VarType.Real as i32) && !vaCheck.hasFlag(FLAG_VAR_FINAL)) {
          return false;
        }
      }
      if (!fromDaeBinding && self.scopeStackPtr != 0) {
        let ss = changetype<ScopeStack>(self.scopeStackPtr);
        let modVal = ss.lookup(nameId);
        if (modVal != 0xffffffff && modVal != exprId && self.evalConstScalar(modVal, depth + 1, markFinal, constOnly, noMutableRealParams, true)) {
          return true;
        }
      }
      if (varIdx >= 0) {
        let varAcc = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        let vVar = varAcc.variability;
        if (vVar == Variability.Constant || (!constOnly && vVar == Variability.Parameter)) {
          if (noMutableRealParams && vVar == Variability.Parameter) {
            if (isOmcNewInst()) {
              if (!varAcc.hasFlag(FLAG_VAR_EVALUATE)) return false;
            } else if (varAcc.varType == (VarType.Real as i32) && !varAcc.hasFlag(FLAG_VAR_FINAL)) {
              return false;
            }
          }
          let bExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Binding as u32);
          if (bExpr != 0xffffffff && bExpr != exprId) {
            if (self.evalConstScalar(bExpr, depth + 1, markFinal, constOnly, noMutableRealParams, true)) {
              if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
              return true;
            }
          }
          let vt = varAcc.varType;
          if (bExpr == 0xffffffff && (vt == VarType.Real || vt == VarType.Integer || vt == VarType.Boolean || vt == VarType.Enumeration)) {
            let fixedExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Fixed as u32);
            if (fixedExpr != 0xffffffff && self.dae.getExprKind(fixedExpr) == ExprKind.BoolLiteral && self.dae.getExprData1(fixedExpr) == 0) {
              return false;
            }
            if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
            self.scalarOutVal = varAcc.startValue;
            return true;
          }
        }
      } else {
        if (!constOnly) {
          let derBExpr = self.lookupDerivedClassParamBinding(nameId, pool);
          if (derBExpr == 0xffffffff && pool.hasDot(nameId)) {
            derBExpr = self.lookupDerivedClassParamBinding(getPathLastPart(pool, nameId), pool);
          }
          if (derBExpr != 0xffffffff && derBExpr != exprId) {
            return self.evalConstScalar(derBExpr, depth + 1, markFinal, constOnly, noMutableRealParams);
          }
        }
        let localNameId = nameId;
        let targetFullId = nameId;
        if (pfx != 0) {
          if (pool.hasPrefix(nameId, pfx)) {
            localNameId = pool.getSuffixAfterPrefix(nameId, pfx);
          } else if (!pool.hasDot(nameId)) {
            targetFullId = pool.concatIds(pfx, nameId);
          }
        }
        if (!constOnly && !noMutableRealParams && !locIsNull(self.currentClassLoc) && depth < 8 && !pool.hasDot(localNameId)) {
          let fwdDecl = self.findParamOrConstDeclInClass(self.currentClassLoc, localNameId, pool, 4);
          if (!locIsNull(fwdDecl)) {
            let fMod = locFindDescendant(fwdDecl, SyntaxType.MODIFICATION);
            let fBind = findBindingExpressionLoc(fMod);
            if (!locIsNull(fBind)) {
              let prevErr = self.hasError;
              let prevCode = self.errorCode;
              let prevS = self.errorStartByte;
              let prevE = self.errorEndByte;
              let fExpr = self.exprVisitor.visitLoc(fBind);
              if (self.hasError && !prevErr) {
                self.hasError = false;
                self.errorCode = prevCode;
                self.errorStartByte = prevS;
                self.errorEndByte = prevE;
              }
              if (
                fExpr != 0xffffffff &&
                fExpr != exprId &&
                !(self.dae.getExprKind(fExpr) == ExprKind.Name && self.dae.getExprData1(fExpr) == nameId) &&
                self.evalConstScalar(fExpr, depth + 1, markFinal, constOnly, noMutableRealParams)
              ) {
                if (markFinal && isOmcNewInst()) {
                  self.markDeferredFinal(targetFullId);
                }
                return true;
              }
            }
          }
        }
        let pkgCheckId = !pool.hasDot(localNameId) ? localNameId : nameId;
        let pkgTargetLoc = !locIsNull(self.evalConstRootPkgLoc) && pkgCheckId != self.evalConstActiveNameId
          ? self.evalConstRootPkgLoc
          : self.currentClassLoc;
        if (!locIsNull(pkgTargetLoc)) {
          let pkgVal = self.evalConstantInPackageHierarchy(pkgTargetLoc, pkgCheckId, pool, depth + 1);
          if (pkgVal >= 0) {
            self.scalarOutVal = pkgVal as f64;
            return true;
          }
        }
      }
      return false;
    }
    if (k == ExprKind.IfElse) {
      let c = self.evalCondExpr(self.dae.getExprData1(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
      if (c == 1) return self.evalConstScalar(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
      if (c == 0) return self.evalConstScalar(self.dae.getExprRight(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
      return false;
    }
    if (k == ExprKind.Call) {
      let fnId = self.dae.getExprData1(exprId);
      let argc = self.dae.getExprRight(exprId);
      let pool = self.dae.getStringPool();
      if ((argc == 1 || argc == 2) && poolMatchesSimple(pool, fnId, "size")) {
        let dimVal: i32 = 1;
        if (argc == 2) {
          if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 1), depth + 1, markFinal, constOnly, noMutableRealParams)) return false;
          dimVal = Math.round(self.scalarOutVal) as i32;
        }
        let a0 = self.dae.getCallArgExprId(exprId, 0);
        let k0 = self.dae.getExprKind(a0);
        if (k0 == ExprKind.ArrayCtor) {
          let c0 = getArrayCtorCount(self.dae, a0);
          if (dimVal == 1) {
            self.scalarOutVal = c0 as f64;
            return true;
          }
          if (dimVal == 2) {
            let c1: u32 = 0;
            if (c0 > 0) {
              let e0 = getArrayCtorElement(self.dae, a0, 0);
              if (self.dae.getExprKind(e0) == ExprKind.ArrayCtor) c1 = getArrayCtorCount(self.dae, e0);
            }
            self.scalarOutVal = c1 as f64;
            return true;
          }
          return false;
        }
        if (k0 == ExprKind.Name) {
          let arrNameId = self.dae.getExprData1(a0);
          if (self.scopeStackPtr != 0) {
            let modArr = changetype<ScopeStack>(self.scopeStackPtr).lookup(arrNameId);
            if (modArr != 0xffffffff && self.dae.getExprKind(modArr) == ExprKind.ArrayCtor) {
              let c0 = getArrayCtorCount(self.dae, modArr);
              if (dimVal == 1) {
                self.scalarOutVal = c0 as f64;
                return true;
              }
              if (dimVal == 2) {
                let c1: u32 = 0;
                if (c0 > 0) {
                  let e0 = getArrayCtorElement(self.dae, modArr, 0);
                  if (self.dae.getExprKind(e0) == ExprKind.ArrayCtor) c1 = getArrayCtorCount(self.dae, e0);
                }
                self.scalarOutVal = c1 as f64;
                return true;
              }
            }
          }
          let rNameId = self.exprVisitor.resolveVarName(arrNameId);
          let sh = self.exprVisitor.getArrayShapeDim(rNameId, dimVal as u32);
          if (sh == 0 && rNameId != arrNameId) sh = self.exprVisitor.getArrayShapeDim(arrNameId, dimVal as u32);
          if (sh > 0) {
            self.scalarOutVal = sh as f64;
            return true;
          }
          if (!locIsNull(self.currentClassLoc)) {
            let clsDim = self.evalConstantDimInClass(self.currentClassLoc, arrNameId, dimVal, pool, 8);
            if (clsDim >= 0) {
              self.scalarOutVal = clsDim as f64;
              return true;
            }
          }
          if (depth < 6 && self.evalConstPkgDepth < 5 && !locIsNull(self.currentClassLoc)) {
            let cDecl = self.findComponentDeclInClassOrExtends(self.currentClassLoc, arrNameId, pool);
            if (!locIsNull(cDecl)) {
              let cModLoc = locFindDescendant(cDecl, SyntaxType.MODIFICATION);
              let cBindLoc = findBindingExpressionLoc(cModLoc);
              if (!locIsNull(cBindLoc)) {
                let prevErr = self.hasError;
                let prevCode = self.errorCode;
                let prevS = self.errorStartByte;
                let prevE = self.errorEndByte;
                let cbExpr = self.exprVisitor.visitLoc(cBindLoc);
                if (self.hasError && !prevErr) {
                  self.hasError = false;
                  self.errorCode = prevCode;
                  self.errorStartByte = prevS;
                  self.errorEndByte = prevE;
                }
                if (cbExpr != 0xffffffff && self.dae.getExprKind(cbExpr) == ExprKind.ArrayCtor) {
                  let cc0 = getArrayCtorCount(self.dae, cbExpr);
                  if (dimVal == 1) {
                    self.scalarOutVal = cc0 as f64;
                    return true;
                  }
                  if (dimVal == 2) {
                    let cc1: u32 = 0;
                    if (cc0 > 0) {
                      let ce0 = getArrayCtorElement(self.dae, cbExpr, 0);
                      if (self.dae.getExprKind(ce0) == ExprKind.ArrayCtor) cc1 = getArrayCtorCount(self.dae, ce0);
                    }
                    self.scalarOutVal = cc1 as f64;
                    return true;
                  }
                }
              }
            }
          }
        }
        return false;
      }
      if (argc == 1) {
        let a0 = self.dae.getExprLeft(exprId);
        if (!self.evalConstScalar(a0, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let v = self.scalarOutVal;
        if (poolMatchesSimple(pool, fnId, "integer")) { self.scalarOutVal = Math.floor(v); return true; }
        if (poolMatchesSimple(pool, fnId, "Integer")) { self.scalarOutVal = v; return true; }
        if (poolMatchesSimple(pool, fnId, "/*Real*/") || poolMatchesSimple(pool, fnId, "Real")) { self.scalarOutVal = v; return true; }
        if (poolMatchesSimple(pool, fnId, "abs")) { self.scalarOutVal = Math.abs(v); return true; }
        if (poolMatchesSimple(pool, fnId, "floor")) { self.scalarOutVal = Math.floor(v); return true; }
        if (poolMatchesSimple(pool, fnId, "ceil")) { self.scalarOutVal = Math.ceil(v); return true; }
        let tailFnId = getPathLastPart(pool, fnId);
        if (poolMatchesSimple(pool, fnId, "numberOfSymmetricBaseSystems") || poolMatchesSimple(pool, tailFnId, "numberOfSymmetricBaseSystems")) {
          self.scalarOutVal = evalNumberOfSymmetricBaseSystems(v as i32) as f64;
          return true;
        }
        return false;
      }
      let tailFnIdMulti = getPathLastPart(pool, fnId);
      if ((argc == 2 || argc == 3) && (poolMatchesSimple(pool, fnId, "realFFTsamplePoints") || poolMatchesSimple(pool, tailFnIdMulti, "realFFTsamplePoints"))) {
        if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 0), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let fMax = self.scalarOutVal;
        if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 1), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let fRes = self.scalarOutVal;
        let fFactor: f64 = 5.0;
        if (argc == 3) {
          if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 2), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
          fFactor = self.scalarOutVal;
        }
        if (fRes > 0.0 && fMax > fRes && fFactor >= 1.0) {
          let ns1: i64 = 2 * (Math.ceil((fMax * fFactor) / fRes) as i64);
          let ns: i64 = (ns1 % 2) == 0 ? ns1 : ns1 + 1;
          while (ns <= 1048576) {
            let rem: i64 = ns;
            while (rem % 2 == 0) rem /= 2;
            while (rem % 3 == 0) rem /= 3;
            while (rem % 5 == 0) rem /= 5;
            if (rem <= 1) {
              self.scalarOutVal = ns as f64;
              return true;
            }
            ns += 2;
          }
        }
        return false;
      }
      if (argc == 2) {
        if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 0), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let lVal = self.scalarOutVal;
        if (!self.evalConstScalar(self.dae.getCallArgExprId(exprId, 1), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
        let rVal = self.scalarOutVal;
        if (poolMatchesSimple(pool, fnId, "min")) { self.scalarOutVal = lVal < rVal ? lVal : rVal; return true; }
        if (poolMatchesSimple(pool, fnId, "max")) { self.scalarOutVal = lVal > rVal ? lVal : rVal; return true; }
        if (rVal != 0.0) {
          if (poolMatchesSimple(pool, fnId, "mod")) { self.scalarOutVal = lVal - Math.floor(lVal / rVal) * rVal; return true; }
          if (poolMatchesSimple(pool, fnId, "rem")) { self.scalarOutVal = lVal - Math.trunc(lVal / rVal) * rVal; return true; }
          if (poolMatchesSimple(pool, fnId, "div")) { self.scalarOutVal = Math.trunc(lVal / rVal); return true; }
        }
        return false;
      }
      return false;
    }
    if (k == ExprKind.Negate) {
      if (self.evalConstScalar(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) {
        self.scalarOutVal = -self.scalarOutVal;
        return true;
      }
      return false;
    }
    if (k == ExprKind.Unary) {
      let op = self.dae.getExprData1(exprId);
      if (op == UnaryOp.Negate) {
        if (self.evalConstScalar(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) {
          self.scalarOutVal = -self.scalarOutVal;
          return true;
        }
      }
      return false;
    }
    if (k == ExprKind.Binary) {
      let op = self.dae.getExprData1(exprId);
      if (!self.evalConstScalar(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
      let lVal = self.scalarOutVal;
      if (!self.evalConstScalar(self.dae.getExprRight(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) return false;
      let rVal = self.scalarOutVal;
      if (op == BinOp.Add) { self.scalarOutVal = lVal + rVal; return true; }
      if (op == BinOp.Sub) { self.scalarOutVal = lVal - rVal; return true; }
      if (op == BinOp.Mul) { self.scalarOutVal = lVal * rVal; return true; }
      if (op == BinOp.Div) {
        if (rVal != 0.0) { self.scalarOutVal = lVal / rVal; return true; }
        return false;
      }
      if (op == BinOp.Pow) { self.scalarOutVal = Math.pow(lVal, rVal); return true; }
      return false;
    }
    return false;
  }

export function ke_evalConstString(self: ModelicaFlattener, exprId: u32, depth: i32 = 0, markFinal: boolean = false, constOnly: boolean = false, noMutableRealParams: boolean = false) : u32 {
    if (exprId >= self.dae.exprCount || depth > 30) return 0xffffffff;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.StringLiteral) {
      return self.dae.getExprData1(exprId);
    }
    if (k == ExprKind.IfElse) {
      let c = self.evalCondExpr(self.dae.getExprData1(exprId), depth + 1, markFinal, constOnly, noMutableRealParams);
      if (c == 1) return self.evalConstString(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams);
      if (c == 0) return self.evalConstString(self.dae.getExprRight(exprId), depth + 1, markFinal, constOnly, noMutableRealParams);
      return 0xffffffff;
    }
    if (k == ExprKind.Name) {
      let nameId = self.dae.getExprData1(exprId);
      let resolvedNameId = self.exprVisitor.resolveVarName(nameId);
      let varIdx = self.dae.lookupVariableByName(resolvedNameId);
      if (varIdx < 0) varIdx = self.dae.lookupVariableByName(nameId);
      if (varIdx < 0 && self.scopeStackPtr != 0) {
        let pfx = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
        if (pfx != 0) {
          let pool = self.dae.getStringPool();
          varIdx = self.dae.lookupVariableByName(self.exprVisitor.resolveVarName(pool.concatIds(pfx, nameId)));
        }
      }
      if (constOnly && varIdx >= 0) {
        let vVarCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32).variability;
        if (vVarCheck != Variability.Constant) return 0xffffffff;
      }
      if (noMutableRealParams && isOmcNewInst() && varIdx >= 0) {
        let vaCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        if (vaCheck.variability == Variability.Parameter && !vaCheck.hasFlag(FLAG_VAR_EVALUATE)) {
          return 0xffffffff;
        }
      }
      if (self.scopeStackPtr != 0) {
        let ss = changetype<ScopeStack>(self.scopeStackPtr);
        let modVal = ss.lookup(nameId);
        if (modVal != 0xffffffff && modVal != exprId) {
          let res = self.evalConstString(modVal, depth + 1, markFinal, constOnly, noMutableRealParams);
          if (res != 0xffffffff) return res;
        }
      }
      if (varIdx >= 0) {
        let varAcc = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        let vVar = varAcc.variability;
        if (varAcc.varType == (VarType.String as i32) && (vVar == Variability.Constant || (!constOnly && vVar == Variability.Parameter))) {
          let bExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Binding as u32);
          if (bExpr != 0xffffffff && bExpr != exprId) {
            let res = self.evalConstString(bExpr, depth + 1, markFinal, constOnly, noMutableRealParams);
            if (res != 0xffffffff) {
              if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
              return res;
            }
          } else if (bExpr == 0xffffffff) {
            let sExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Start as u32);
            if (sExpr != 0xffffffff && sExpr != exprId) {
              let res = self.evalConstString(sExpr, depth + 1, markFinal, constOnly, noMutableRealParams);
              if (res != 0xffffffff) {
                if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
                return res;
              }
            }
          }
        }
      }
      return 0xffffffff;
    }
    return 0xffffffff;
  }

export function ke_evalCondExpr(self: ModelicaFlattener, exprId: u32, depth: i32 = 0, markFinal: boolean = true, constOnly: boolean = false, noMutableRealParams: boolean = false, fromDaeBinding: boolean = false) : i32 {
    if (exprId >= self.dae.exprCount || depth > 30) return 2;
    let k = self.dae.getExprKind(exprId);
    if (k == ExprKind.BoolLiteral) {
      return self.dae.getExprData1(exprId) != 0 ? 1 : 0;
    }
    if (k == ExprKind.Call) {
      if (constOnly) return 2;
      let fnId = self.dae.getExprData1(exprId);
      let pool = self.dae.getStringPool();
      if (poolMatchesSimple(pool, fnId, "noEvent") && self.dae.getExprRight(exprId) == 1) {
        return self.evalCondExpr(self.dae.getExprLeft(exprId), depth + 1, markFinal, true, noMutableRealParams, fromDaeBinding);
      }
      return 2;
    }
    if (k == ExprKind.Name) {
      let nameId = self.dae.getExprData1(exprId);
      let varIdx: i32 = -1;
      if (fromDaeBinding) {
        varIdx = self.dae.lookupVariableByName(nameId);
        if (varIdx < 0) {
          let resolvedNameId = self.exprVisitor.resolveVarName(nameId);
          if (resolvedNameId != nameId) varIdx = self.dae.lookupVariableByName(resolvedNameId);
        }
      } else {
        let resolvedNameId = self.exprVisitor.resolveVarName(nameId);
        varIdx = self.dae.lookupVariableByName(resolvedNameId);
        if (varIdx < 0) varIdx = self.dae.lookupVariableByName(nameId);
        if (varIdx < 0 && self.scopeStackPtr != 0) {
          let pfx = changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId;
          if (pfx != 0) {
            let pool = self.dae.getStringPool();
            varIdx = self.dae.lookupVariableByName(self.exprVisitor.resolveVarName(pool.concatIds(pfx, nameId)));
          }
        }
      }
      if (constOnly && varIdx >= 0) {
        let vVarCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32).variability;
        if (vVarCheck != Variability.Constant) return 2;
      }
      if (noMutableRealParams && isOmcNewInst() && varIdx >= 0) {
        let vaCheck = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        if (vaCheck.variability == Variability.Parameter && !vaCheck.hasFlag(FLAG_VAR_EVALUATE)) {
          return 2;
        }
      }
      if (!fromDaeBinding && self.scopeStackPtr != 0) {
        let ss = changetype<ScopeStack>(self.scopeStackPtr);
        let modVal = ss.lookup(nameId);
        if (modVal != 0xffffffff && modVal != exprId) {
          let res = self.evalCondExpr(modVal, depth + 1, markFinal, constOnly, noMutableRealParams, true);
          if (res != 2) return res;
        }
      }
      if (varIdx >= 0) {
        let varAcc = VarAccessor.at(self.dae.getVarData(), varIdx as u32);
        let vVar = varAcc.variability;
        if (vVar == Variability.Constant || (!constOnly && vVar == Variability.Parameter)) {
          let bExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Binding as u32);
          if (bExpr != 0xffffffff && bExpr != exprId) {
            let res = self.evalCondExpr(bExpr, depth + 1, markFinal, constOnly, noMutableRealParams, true);
            if (res != 2) {
              if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
              return res;
            }
          }
          let vt = varAcc.varType;
          if (bExpr == 0xffffffff && vt == VarType.Boolean) {
            let fixedExpr = self.dae.getVarAttrExpr(varIdx as u32, VarAttrKind.Fixed as u32);
            if (fixedExpr != 0xffffffff && self.dae.getExprKind(fixedExpr) == ExprKind.BoolLiteral && self.dae.getExprData1(fixedExpr) == 0) {
              return 2;
            }
            if (markFinal && isOmcNewInst() && vVar == Variability.Parameter) varAcc.setFlag(FLAG_VAR_FINAL | FLAG_VAR_EVALUATE);
            return varAcc.startValue != 0.0 ? 1 : 0;
          }
        }
      } else {
        let pool = self.dae.getStringPool();
        if (!constOnly) {
          let derBExpr = self.lookupDerivedClassParamBinding(nameId, pool);
          if (derBExpr != 0xffffffff && derBExpr != exprId) {
            let res = self.evalCondExpr(derBExpr, depth + 1, markFinal, constOnly, noMutableRealParams, true);
            if (res != 2) return res;
          }
        }
        if (!locIsNull(self.currentClassLoc)) {
          let pkgVal = self.evalConstantInPackageHierarchy(self.currentClassLoc, nameId, pool, depth + 1);
          if (pkgVal >= 0) return pkgVal > 0 ? 1 : 0;
        }
      }
      return 2;
    }
    if (k == ExprKind.Unary) {
      let op = self.dae.getExprData1(exprId);
      if (op == UnaryOp.Not) {
        let sub = self.evalCondExpr(self.dae.getExprLeft(exprId), depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (sub == 0) return 1;
        if (sub == 1) return 0;
        return 2;
      }
    }
    if (k == ExprKind.Binary) {
      let op = self.dae.getExprData1(exprId);
      let left = self.dae.getExprLeft(exprId);
      let right = self.dae.getExprRight(exprId);
      if (op == BinOp.And) {
        let l = self.evalCondExpr(left, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (l == 0) {
          if (markFinal && isOmcNewInst()) {
            self.evalCondExpr(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
          }
          return 0;
        }
        let r = self.evalCondExpr(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (r == 0) return 0;
        if (l == 1 && r == 1) return 1;
        return 2;
      }
      if (op == BinOp.Or) {
        let l = self.evalCondExpr(left, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (l == 1) {
          if (markFinal && isOmcNewInst()) {
            self.evalCondExpr(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
          }
          return 1;
        }
        let r = self.evalCondExpr(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding);
        if (r == 1) return 1;
        if (l == 0 && r == 0) return 0;
        return 2;
      }
      if (self.evalConstScalar(left, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) {
        let lVal = self.scalarOutVal;
        if (self.evalConstScalar(right, depth + 1, markFinal, constOnly, noMutableRealParams, fromDaeBinding)) {
          let rVal = self.scalarOutVal;
          let diff = lVal - rVal;
          if (op == BinOp.Eq) return Math.abs(diff) < 1e-12 ? 1 : 0;
          if (op == BinOp.Neq) return Math.abs(diff) >= 1e-12 ? 1 : 0;
          if (op == BinOp.Lt) return lVal < rVal ? 1 : 0;
          if (op == BinOp.Lte) return lVal <= rVal ? 1 : 0;
          if (op == BinOp.Gt) return lVal > rVal ? 1 : 0;
          if (op == BinOp.Gte) return lVal >= rVal ? 1 : 0;
        }
      } else if (op == BinOp.Eq || op == BinOp.Neq) {
        let lStr = self.evalConstString(left, depth + 1, markFinal, constOnly, noMutableRealParams);
        if (lStr != 0xffffffff) {
          let rStr = self.evalConstString(right, depth + 1, markFinal, constOnly, noMutableRealParams);
          if (rStr != 0xffffffff) {
            return (lStr == rStr) ? (op == BinOp.Eq ? 1 : 0) : (op == BinOp.Eq ? 0 : 1);
          }
        }
      }
      return 2;
    }
    return 2;
  }

export function ke_isEqAtom(self: ModelicaFlattener, t: u16) : boolean {
    return t == SyntaxType.SOME_EQUATION || t == SyntaxType.EQUATION_OR_PROCEDURE ||
      t == SyntaxType.SIMPLE_EQUATION || t == SyntaxType.CONNECT_EQUATION ||
      t == SyntaxType.FUNCTION_CALL || t == SyntaxType.EXPRESSION ||
      t == SyntaxType.IF_EQUATION || t == SyntaxType.FOR_EQUATION ||
      t == SyntaxType.WHEN_EQUATION || t == SyntaxType.DESCRIPTION;
  }

export function ke_collectEqItems(self: ModelicaFlattener, nodeLoc: u64) : void {
    let ch = locFirstChild(nodeLoc);
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        if (self.isEqAtom(locType(ch)) || locChildCount(ch) == 0) {
          self.stmtItems.push((ch & 0xffffffff) as u32);
          self.stmtItems.push((ch >> 32) as u32);
        } else {
          self.collectEqItems(ch);
        }
      }
      ch = locNextSibling(ch);
    }
  }

export function ke_emitInlineSimplePair(self: ModelicaFlattener, lhsId: u32, rhsId: u32, out: ChunkedInt32Array, depth: i32 = 0) : void {
    if (depth < 8 && self.dae.getExprKind(lhsId) == ExprKind.ArrayCtor && self.dae.getExprKind(rhsId) == ExprKind.ArrayCtor) {
      let lCount = getArrayCtorCount(self.dae, lhsId);
      let rCount = getArrayCtorCount(self.dae, rhsId);
      if (lCount > 0 && lCount == rCount) {
        for (let i: u32 = 0; i < lCount; i++) {
          let lElem = getArrayCtorElement(self.dae, lhsId, i);
          let rElem = getArrayCtorElement(self.dae, rhsId, i);
          self.emitInlineSimplePair(lElem, rElem, out, depth + 1);
        }
        return;
      }
    }
    if (self.exprVisitor.isRealExpr(lhsId) && !self.exprVisitor.isRealExpr(rhsId)) {
      rhsId = self.exprVisitor.castToReal(rhsId);
    } else if (!self.exprVisitor.isRealExpr(lhsId) && self.exprVisitor.isRealExpr(rhsId)) {
      lhsId = self.exprVisitor.castToReal(lhsId);
    }
    out.push(EqKind.Simple as i32);
    out.push(lhsId as i32);
    out.push(rhsId as i32);
  }

export function ke_lowerInlineEquation(self: ModelicaFlattener, eqLoc: u64, out: ChunkedInt32Array, isWhen: boolean) : boolean {
    if (locIsNull(eqLoc) || locMatches(eqLoc, ";") || locLen(eqLoc) == 0 || locType(eqLoc) == SyntaxType.DESCRIPTION) return true;
    let t = locType(eqLoc);
    if (t == SyntaxType.SIMPLE_EQUATION) {
      let eq = CstNodeView.at(eqLoc);
      let lhsLoc: u64 = 0;
      let rhsLoc: u64 = 0;
      let chLoc = eq.firstChildLoc;
      while (!locIsNull(chLoc)) {
        let ch = CstNodeView.at(chLoc);
        if (ch.byteLength > 0) {
          if (lhsLoc == 0) {
            lhsLoc = chLoc;
          } else if (ch.matches("=")) {
            // skip '='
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
        return false;
      }
      let lhsId = self.exprVisitor.visitLoc(lhsLoc);
      let rhsId = self.exprVisitor.visitLoc(rhsLoc);
      if (lhsId == 0xffffffff || rhsId == 0xffffffff) {
        self.setErrorAt(WasmBailReason.SimpleEquationExpr, eqLoc);
        return false;
      }
      let pool = self.dae.getStringPool();
      lhsId = resolveVarToArrayCtor(self.dae, pool, lhsId, self.exprVisitor.tempBuffer);
      rhsId = resolveVarToArrayCtor(self.dae, pool, rhsId, self.exprVisitor.tempBuffer);
      if (isWhen) {
        let lhsKind = self.dae.getExprKind(lhsId);
        if (lhsKind == ExprKind.Binary || lhsKind == ExprKind.RealLiteral ||
            lhsKind == ExprKind.IntLiteral || lhsKind == ExprKind.Unary) {
          self.setErrorAt(WasmBailReason.InvalidWhenLhs, lhsLoc);
          return false;
        }
      }
      if (!isWhen) {
        self.emitInlineSimplePair(lhsId, rhsId, out);
        return true;
      }
      if (self.exprVisitor.isRealExpr(lhsId) && !self.exprVisitor.isRealExpr(rhsId)) {
        rhsId = self.exprVisitor.castToReal(rhsId);
      } else if (!self.exprVisitor.isRealExpr(lhsId) && self.exprVisitor.isRealExpr(rhsId)) {
        lhsId = self.exprVisitor.castToReal(lhsId);
      }
      out.push(EqKind.Simple as i32);
      out.push(lhsId as i32);
      out.push(rhsId as i32);
      return true;
    }
    if (t == SyntaxType.FUNCTION_CALL) {
      let compRef = locFindChild(eqLoc, SyntaxType.COMPONENT_REFERENCE);
      if (locIsNull(compRef)) compRef = locFirstNonEmptyChild(eqLoc);
      let pool = self.dae.getStringPool();
      let fnNameId = locIntern(pool, compRef);
      if (self.isConnectionsOp(fnNameId)) {
        self.handleConnectionsOp(eqLoc, fnNameId);
        return true;
      }
      let callExpr = self.exprVisitor.visitLoc(eqLoc);
      if (callExpr == 0xffffffff) {
        self.setErrorAt(WasmBailReason.SimpleEquationExpr, eqLoc);
        return false;
      }
      if (
        poolMatchesSimple(pool, fnNameId, "reinit") &&
        self.dae.getExprKind(callExpr) == ExprKind.Call &&
        self.dae.getExprRight(callExpr) == 2
      ) {
        let arg0 = self.dae.getExprLeft(callExpr);
        let arg1 = self.dae.getExprLeft(callExpr + 1);
        if (
          self.dae.getExprKind(arg0) == ExprKind.ArrayCtor &&
          self.dae.getExprKind(arg1) == ExprKind.ArrayCtor
        ) {
          let n0 = getArrayCtorCount(self.dae, arg0);
          let n1 = getArrayCtorCount(self.dae, arg1);
          if (n0 == n1 && n0 > 0) {
            for (let k: u32 = 0; k < n0; k++) {
              let e0 = getArrayCtorElement(self.dae, arg0, k);
              let e1 = getArrayCtorElement(self.dae, arg1, k);
              if (self.exprVisitor.isRealExpr(e0) && !self.exprVisitor.isRealExpr(e1)) {
                e1 = self.exprVisitor.castToReal(e1);
              }
              let rCall = self.dae.addCall(fnNameId as i32, e0, 2);
              self.dae.addExpression(ExprKind.Tuple, 0, e1, 0);
              out.push(EqKind.FunctionCall as i32);
              out.push(rCall as i32);
              out.push(0xffffffff);
            }
            return true;
          }
        }
      }
      out.push(EqKind.FunctionCall as i32);
      out.push(callExpr as i32);
      out.push(0xffffffff);
      return true;
    }
    if (t == SyntaxType.IF_EQUATION) {
      return self.lowerIfEquationInner(eqLoc, false, out) != 0;
    }
    if (t == SyntaxType.FOR_EQUATION) {
      self.lowerForEquation(eqLoc, false, out, isWhen);
      return !self.hasError;
    }
    if (t != SyntaxType.CLASS_DEFINITION && locChildCount(eqLoc) > 0) {
      let ch = locFirstChild(eqLoc);
      while (!locIsNull(ch)) {
        if (!locMatches(ch, ";") && locLen(ch) > 0 && locType(ch) != SyntaxType.DESCRIPTION) {
          if (!self.lowerInlineEquation(ch, out, isWhen)) return false;
        }
        ch = locNextSibling(ch);
      }
      return true;
    }
    return false;
  }

export function ke_lowerIfEquation(self: ModelicaFlattener, ifLoc: u64, isInitial: boolean) : u32 {
    return self.lowerIfEquationInner(ifLoc, isInitial, null);
  }

export function ke_lowerIfEquationInner(self: ModelicaFlattener, ifLoc: u64, isInitial: boolean, outInline: ChunkedInt32Array | null) : u32 {
    let start = self.stmtItems.length;
    self.collectEqItems(ifLoc);
    let end = self.stmtItems.length;
    let auxStart = self.stmtAux.length;
    self.collectStmtBranches(start, end, "if", "elseif", "end if");
    let auxEnd = self.stmtAux.length;

    let numBranches = (auxEnd - auxStart) / 4;
    if (numBranches == 0) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, ifLoc);
      return 0;
    }

    // Static parameter branch evaluation
    let isDynamic = false;
    let chosenBranch: i32 = -1;

    for (let b = auxStart; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx != 0xffffffff) {
        let condLoc = self.stmtItemAt(condIdx);
        let condId = self.exprVisitor.visitLoc(condLoc);
        if (condId == 0xffffffff) {
          isDynamic = true;
          break;
        }
        let st = self.evalCondExpr(condId);
        if (st == 2) {
          isDynamic = true;
          break;
        } else if (st == 1) {
          chosenBranch = (b - auxStart) / 4;
          break;
        }
      } else {
        chosenBranch = (b - auxStart) / 4;
        break;
      }
    }

    if (!isDynamic) {
      if (chosenBranch < 0) {
        self.stmtAux.length = auxStart;
        self.stmtItems.length = start;
        return outInline != null ? 1 : 0;
      }
      let b = auxStart + (chosenBranch as u32) * 4;
      let bodyFrom = self.stmtAux.get(b + 1);
      let bodyTo = self.stmtAux.get(b + 2);
      let locs = new Array<u64>();
      for (let i = bodyFrom; i < bodyTo; i += 2) {
        let it = self.stmtItemAt(i);
        if (!locMatches(it, ";") && locLen(it) > 0 && locType(it) != SyntaxType.DESCRIPTION) {
          locs.push(it);
        }
      }
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      if (outInline != null) {
        for (let i: i32 = 0; i < locs.length; i++) {
          if (!self.lowerInlineEquation(locs[i], outInline, false)) return 0;
          if (self.hasError) return 0;
        }
        return 1;
      }
      let count: u32 = 0;
      for (let i: i32 = 0; i < locs.length; i++) {
        count += self.lowerEquationNode(locs[i], isInitial);
        if (self.hasError) break;
      }
      return self.hasError ? 0 : count;
    }

    // Dynamic if-equation: check for connect()
    for (let b = auxStart; b < auxEnd; b += 4) {
      let bodyFrom = self.stmtAux.get(b + 1);
      let bodyTo = self.stmtAux.get(b + 2);
      for (let i = bodyFrom; i < bodyTo; i += 2) {
        let it = self.stmtItemAt(i);
        if (!locMatches(it, ";") && locLen(it) > 0 && locType(it) != SyntaxType.DESCRIPTION) {
          if (!locIsNull(locFindDescendant(it, SyntaxType.CONNECT_EQUATION))) {
            self.stmtAux.length = auxStart;
            self.stmtItems.length = start;
            self.setErrorAt(WasmBailReason.ConnectInDynamicIf, it);
            return 0;
          }
        }
      }
    }

    let firstCondIdx = self.stmtAux.get(auxStart);
    if (firstCondIdx == 0xffffffff) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, ifLoc);
      return 0;
    }
    let firstCondLoc = self.stmtItemAt(firstCondIdx);
    let firstCondId = self.exprVisitor.visitLoc(firstCondLoc);
    if (firstCondId == 0xffffffff) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, firstCondLoc);
      return 0;
    }

    // Buffer all branch equations before appending to `self.ifRecords` so nested if-equations
    // can emit their own complete sub-records without interleaving.
    let thenEqs = createChunkedInt32Array(16);
    let thenFrom = self.stmtAux.get(auxStart + 1);
    let thenTo = self.stmtAux.get(auxStart + 2);
    for (let i = thenFrom; i < thenTo; i += 2) {
      let eqLoc = self.stmtItemAt(i);
      if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
        if (!self.lowerInlineEquation(eqLoc, thenEqs, false)) {
          self.stmtAux.length = auxStart;
          self.stmtItems.length = start;
          if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
          return 0;
        }
      }
    }

    let elseIfBranchCount: i32 = 0;
    let elseIfBuf = createChunkedInt32Array(16);
    let tempEqs = createChunkedInt32Array(16);
    for (let b = auxStart + 4; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx != 0xffffffff) {
        let condLoc = self.stmtItemAt(condIdx);
        let elseCondId = self.exprVisitor.visitLoc(condLoc);
        if (elseCondId == 0xffffffff) {
          self.stmtAux.length = auxStart;
          self.stmtItems.length = start;
          self.setErrorAt(WasmBailReason.WhenOrIfEquation, condLoc);
          return 0;
        }
        let bFrom = self.stmtAux.get(b + 1);
        let bTo = self.stmtAux.get(b + 2);
        tempEqs.length = 0;
        for (let i = bFrom; i < bTo; i += 2) {
          let eqLoc = self.stmtItemAt(i);
          if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
            if (!self.lowerInlineEquation(eqLoc, tempEqs, false)) {
              self.stmtAux.length = auxStart;
              self.stmtItems.length = start;
              if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
              return 0;
            }
          }
        }
        elseIfBranchCount++;
        elseIfBuf.push(elseCondId as i32);
        elseIfBuf.push((tempEqs.length / 3) as i32);
        for (let i: u32 = 0; i < tempEqs.length; i++) {
          elseIfBuf.push(tempEqs.get(i));
        }
      }
    }

    let elseEqs = createChunkedInt32Array(16);
    for (let b = auxStart + 4; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx == 0xffffffff) {
        let bFrom = self.stmtAux.get(b + 1);
        let bTo = self.stmtAux.get(b + 2);
        for (let i = bFrom; i < bTo; i += 2) {
          let eqLoc = self.stmtItemAt(i);
          if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
            if (!self.lowerInlineEquation(eqLoc, elseEqs, false)) {
              self.stmtAux.length = auxStart;
              self.stmtItems.length = start;
              if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
              return 0;
            }
          }
        }
        break;
      }
    }

    let ifEqIdx: i32 = outInline == null ? (self.dae.addEquation(EqKind.If as i32, firstCondId, 0) as i32) : -1;
    let recIdx = self.ifRecordCount as i32;

    self.ifRecords.push(ifEqIdx);
    self.ifRecords.push(firstCondId as i32);
    self.ifRecords.push((thenEqs.length / 3) as i32);
    for (let i: u32 = 0; i < thenEqs.length; i++) {
      self.ifRecords.push(thenEqs.get(i));
    }
    self.ifRecords.push(elseIfBranchCount);
    for (let i: u32 = 0; i < elseIfBuf.length; i++) {
      self.ifRecords.push(elseIfBuf.get(i));
    }
    self.ifRecords.push((elseEqs.length / 3) as i32);
    for (let i: u32 = 0; i < elseEqs.length; i++) {
      self.ifRecords.push(elseEqs.get(i));
    }

    self.ifRecordCount++;
    if (outInline != null) {
      outInline.push(EqKind.If as i32);
      outInline.push(firstCondId as i32);
      outInline.push(recIdx);
    }
    self.stmtAux.length = auxStart;
    self.stmtItems.length = start;
    return 1;
  }

export function ke_lowerWhenEquation(self: ModelicaFlattener, whenLoc: u64, isInitial: boolean) : u32 {
    if (isInitial) {
      self.setErrorAt(WasmBailReason.WhenInInitialEquation, whenLoc);
      return 0;
    }

    let start = self.stmtItems.length;
    self.collectEqItems(whenLoc);
    let end = self.stmtItems.length;
    let auxStart = self.stmtAux.length;
    self.collectStmtBranches(start, end, "when", "elsewhen", "end when");
    let auxEnd = self.stmtAux.length;

    let numBranches = (auxEnd - auxStart) / 4;
    if (numBranches == 0) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, whenLoc);
      return 0;
    }

    // Check conditions for noEvent and connect()
    for (let b = auxStart; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      if (condIdx != 0xffffffff) {
        let condLoc = self.stmtItemAt(condIdx);
        if (
          !locIsNull(locFindMatchingDescendant(condLoc, "noEvent")) ||
          (numBranches > 1 && !locIsNull(locFindMatchingDescendant(condLoc, "Clock")))
        ) {
          self.stmtAux.length = auxStart;
          self.stmtItems.length = start;
          self.setErrorAt(WasmBailReason.WhenConditionNonDiscrete, condLoc);
          return 0;
        }
      }
      let bFrom = self.stmtAux.get(b + 1);
      let bTo = self.stmtAux.get(b + 2);
      for (let i = bFrom; i < bTo; i += 2) {
        let eqLoc = self.stmtItemAt(i);
        if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
          if (!locIsNull(locFindDescendant(eqLoc, SyntaxType.CONNECT_EQUATION))) {
            self.stmtAux.length = auxStart;
            self.stmtItems.length = start;
            self.setErrorAt(WasmBailReason.ConnectInWhen, eqLoc);
            return 0;
          }
        }
      }
    }

    let firstCondIdx = self.stmtAux.get(auxStart);
    if (firstCondIdx == 0xffffffff) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, whenLoc);
      return 0;
    }
    let firstCondLoc = self.stmtItemAt(firstCondIdx);
    let firstCondId = self.exprVisitor.visitLoc(firstCondLoc);
    if (firstCondId == 0xffffffff) {
      self.stmtAux.length = auxStart;
      self.stmtItems.length = start;
      self.setErrorAt(WasmBailReason.WhenOrIfEquation, firstCondLoc);
      return 0;
    }
    if (self.dae.getExprKind(firstCondId) == ExprKind.Name) {
      firstCondId = resolveVarToArrayCtor(self.dae, self.dae.getStringPool(), firstCondId, self.exprVisitor.tempBuffer);
    }

    let whenEqIdx = self.dae.addEquation(EqKind.When as i32, firstCondId, 0);

    let tempEqs = createChunkedInt32Array(32);
    self.whenRecords.push(whenEqIdx as i32);
    self.whenRecords.push(firstCondId as i32);

    let thenFrom = self.stmtAux.get(auxStart + 1);
    let thenTo = self.stmtAux.get(auxStart + 2);
    tempEqs.length = 0;
    for (let i = thenFrom; i < thenTo; i += 2) {
      let eqLoc = self.stmtItemAt(i);
      if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
        if (!self.lowerInlineEquation(eqLoc, tempEqs, true)) {
          self.stmtAux.length = auxStart;
          self.stmtItems.length = start;
          if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
          return 0;
        }
      }
    }
    self.whenRecords.push((tempEqs.length / 3) as i32);
    for (let i: u32 = 0; i < tempEqs.length; i++) {
      self.whenRecords.push(tempEqs.get(i));
    }

    // Elsewhen branches
    self.whenRecords.push((numBranches - 1) as i32);
    for (let b = auxStart + 4; b < auxEnd; b += 4) {
      let condIdx = self.stmtAux.get(b);
      let condLoc = condIdx != 0xffffffff ? self.stmtItemAt(condIdx) : 0;
      let elseCondId = condLoc != 0 ? self.exprVisitor.visitLoc(condLoc) : 0xffffffff;
      if (elseCondId == 0xffffffff) {
        self.stmtAux.length = auxStart;
        self.stmtItems.length = start;
        self.setErrorAt(WasmBailReason.WhenOrIfEquation, condLoc);
        return 0;
      }
      if (self.dae.getExprKind(elseCondId) == ExprKind.Name) {
        elseCondId = resolveVarToArrayCtor(self.dae, self.dae.getStringPool(), elseCondId, self.exprVisitor.tempBuffer);
      }
      let bFrom = self.stmtAux.get(b + 1);
      let bTo = self.stmtAux.get(b + 2);
      tempEqs.length = 0;
      for (let i = bFrom; i < bTo; i += 2) {
        let eqLoc = self.stmtItemAt(i);
        if (!locMatches(eqLoc, ";") && locLen(eqLoc) > 0 && locType(eqLoc) != SyntaxType.DESCRIPTION) {
          if (!self.lowerInlineEquation(eqLoc, tempEqs, true)) {
            self.stmtAux.length = auxStart;
            self.stmtItems.length = start;
            if (!self.hasError) self.setErrorAt(WasmBailReason.WhenOrIfEquation, eqLoc);
            return 0;
          }
        }
      }
      self.whenRecords.push(elseCondId as i32);
      self.whenRecords.push((tempEqs.length / 3) as i32);
      for (let i: u32 = 0; i < tempEqs.length; i++) {
        self.whenRecords.push(tempEqs.get(i));
      }
    }

    self.whenRecordCount++;
    self.stmtAux.length = auxStart;
    self.stmtItems.length = start;
    return 1;
  }

export function ke_collectConnectRefs(self: ModelicaFlattener, loc: u64) : void {
    let ch = locFirstChild(loc);
    while (!locIsNull(ch)) {
      if (locLen(ch) > 0) {
        let t = locType(ch);
        if (t == SyntaxType.COMPONENT_REFERENCE) {
          if (self.connectRefFound == 0) {
            self.connectRef1 = ch;
            self.connectRefFound = 1;
          } else if (self.connectRefFound == 1) {
            self.connectRef2 = ch;
            self.connectRefFound = 2;
            return;
          }
        } else if ((t == SyntaxType.NAME || t == SyntaxType.IDENTIFIER || t == SyntaxType.TOKEN_IDENTIFIER_ALT) && !locMatches(ch, "connect")) {
          if (self.connectRefFound == 0) {
            self.connectRef1 = ch;
            self.connectRefFound = 1;
          } else if (self.connectRefFound == 1) {
            self.connectRef2 = ch;
            self.connectRefFound = 2;
            return;
          }
        } else if (locChildCount(ch) > 0 && !locMatches(ch, "connect") && !locMatches(ch, "(") && !locMatches(ch, ")") && !locMatches(ch, ",") && !locMatches(ch, ";")) {
          self.collectConnectRefs(ch);
          if (self.connectRefFound >= 2) return;
        }
      }
      ch = locNextSibling(ch);
    }
  }

export function ke_lowerConnectEquation(self: ModelicaFlattener, eqLoc: u64) : u32 {
    self.connectRef1 = 0;
    self.connectRef2 = 0;
    self.connectRefFound = 0;
    self.collectConnectRefs(eqLoc);
    if (self.connectRefFound < 2) return 0;
    let c1 = self.connectRef1;
    let c2 = self.connectRef2;

    let pool = self.dae.getStringPool();
    let prefixId = self.scopeStackPtr != 0 ? changetype<ScopeStack>(self.scopeStackPtr).currentPrefixPathId : 0;
    let raw1 = locInternCompact(pool, c1);
    let raw2 = locInternCompact(pool, c2);
    let full1 = prefixId != 0 ? pool.concatIds(prefixId, raw1) : raw1;
    let full2 = prefixId != 0 ? pool.concatIds(prefixId, raw2) : raw2;
    let resolvedFull1 = self.resolveOuterToInner(pool, full1);
    let resolvedFull2 = self.resolveOuterToInner(pool, full2);
    if (self.isComponentDisabled(full1, pool) || (resolvedFull1 != full1 && self.isComponentDisabled(resolvedFull1, pool)) ||
        self.isComponentDisabled(full2, pool) || (resolvedFull2 != full2 && self.isComponentDisabled(resolvedFull2, pool))) {
      return 0;
    }
    if (self.scopeStackPtr != 0) {
      let ss = changetype<ScopeStack>(self.scopeStackPtr);
      let bcPrefix = internStaticString(pool, "__break_connect__");
      let bcKey = pool.concatIds(bcPrefix, pool.concatIds(raw1, raw2));
      if (ss.lookupCurrentPrefix(bcKey, prefixId) == EXPR_BREAK_COMPONENT_SENTINEL) {
        return 0;
      }
      let r1Loc = locFindDescendant(c1, SyntaxType.IDENTIFIER);
      if (locIsNull(r1Loc)) r1Loc = locFindDescendant(c1, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (!locIsNull(r1Loc) && ss.lookupCurrentPrefix(locIntern(pool, r1Loc), prefixId) == EXPR_BREAK_COMPONENT_SENTINEL) {
        return 0;
      }
      let r2Loc = locFindDescendant(c2, SyntaxType.IDENTIFIER);
      if (locIsNull(r2Loc)) r2Loc = locFindDescendant(c2, SyntaxType.TOKEN_IDENTIFIER_ALT);
      if (!locIsNull(r2Loc) && ss.lookupCurrentPrefix(locIntern(pool, r2Loc), prefixId) == EXPR_BREAK_COMPONENT_SENTINEL) {
        return 0;
      }
    }

    let prevConnRef = self.exprVisitor.inConnectRef;
    self.exprVisitor.inConnectRef = true;
    let e1 = self.exprVisitor.visitLoc(c1);
    let e2 = self.exprVisitor.visitLoc(c2);
    self.exprVisitor.inConnectRef = prevConnRef;
    if (e1 == 0xffffffff || e2 == 0xffffffff) {
      self.setErrorAt(WasmBailReason.ConnectRefExpr, eqLoc);
      return 0;
    }

    let isC1Outside = self.isConnectRefOutside(raw1, prefixId, pool);
    let isC2Outside = self.isConnectRefOutside(raw2, prefixId, pool);
    let connFlags: u32 = (isC1Outside ? 1 : 0) | (isC2Outside ? 2 : 0);

    return self.emitExpandedConnect(e1, e2, connFlags);
  }

export function ke_emitExpandedConnect(self: ModelicaFlattener, e1: u32, e2: u32, connFlags: u32) : u32 {
    let pool = self.dae.getStringPool();
    let ce1 = self.dae.getExprKind(e1) == ExprKind.ArrayCtor ? e1 : resolveVarToArrayCtor(self.dae, pool, e1, self.exprVisitor.tempBuffer, true);
    let ce2 = self.dae.getExprKind(e2) == ExprKind.ArrayCtor ? e2 : resolveVarToArrayCtor(self.dae, pool, e2, self.exprVisitor.tempBuffer, true);
    if (self.dae.getExprKind(ce1) == ExprKind.ArrayCtor && self.dae.getExprKind(ce2) == ExprKind.ArrayCtor) {
      e1 = ce1;
      e2 = ce2;
      let n1 = getArrayCtorCount(self.dae, e1);
      let n2 = getArrayCtorCount(self.dae, e2);
      if (n1 == n2 && n1 > 0) {
        let total: u32 = 0;
        for (let i: u32 = 0; i < n1; i++) {
          total += self.emitExpandedConnect(getArrayCtorElement(self.dae, e1, i), getArrayCtorElement(self.dae, e2, i), connFlags);
        }
        return total;
      }
    }
    self.dae.addEquation(EqKind.Connect, e1, e2, connFlags);
    return 1;
  }

export function ke_isConnectRefOutside(self: ModelicaFlattener, rawId: u32, prefixId: u32, pool: ArenaStringPool) : boolean {
    if (!pool.hasDot(rawId) && prefixId != 0) return true;
    let firstSeg = rawId;
    while (pool.hasDot(firstSeg)) {
      firstSeg = pool.getParentPrefix(firstSeg);
    }
    firstSeg = stripTrailingSubscriptsId(pool, firstSeg);
    let fullSeg = prefixId != 0 ? pool.concatIds(prefixId, firstSeg) : firstSeg;
    let segCls = self.resolveComponentTypeClassLoc(self.currentClassLoc, fullSeg, pool, 4);
    if (locIsNull(segCls)) {
      segCls = self.resolveComponentTypeClassLoc(self.currentClassLoc, firstSeg, pool, 4);
    }
    if (!locIsNull(segCls)) {
      return isConnectorClassLoc(segCls) || isExpandableConnectorClassLoc(segCls, self.rootProgramLoc, pool);
    }
    return false;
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

