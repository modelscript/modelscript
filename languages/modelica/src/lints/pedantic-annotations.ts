// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module lints/pedantic-annotations
 *
 * SOTA Pedantic, Annotations & Physical Modeling Lints for Modelica (`M4160`–`M4169`):
 * - `M4160` (`each-prefix-violation`): missing `each` on array component scalar mod / spurious `each` on scalar
 * - `M4161` (`fixed-start-conflict`): `parameter(fixed=false)` without `initial equation`, or `fixed=true` on bound algebraic var
 * - `M4162` (`stateselect-conflict`): `StateSelect.always` on alias pair or `parameter`/`constant`/`discrete`
 * - `M4163` (`deprecated-annotation`): legacy `Hide`, `Window`, `CoordinateSystem` missing `extent`, `Dymola` vendor annotations
 * - `M4164` (`invalid-annotation-schema`): invalid `extent`, `Dialog(enable=...)`, `Inline`/`LateInline`/`smoothOrder`, `choicesAllMatching`, `Evaluate`
 * - `M4165` (`overdetermined-connector-graph`): `equalityConstraint` / `Frame` / `Orientation` missing `Connections.*`
 * - `M4166` (`expandable-connector-mismatch`): connected `expandable connector` signal type/unit mismatch
 * - `M4167` (`missing-homotopy-hint`): steep nonlinearities lacking `homotopy(actual, simplified)` via `homotopy-synthesis`
 * - `M4168` (`event-chattering-idiom`): `edge()`/`change()` on continuous `Real`, or discontinuous `if` lacking `noEvent()`
 * - `M4169` (`fmi-export-readiness`): tunable parameter depending on non-tunable/calculated expr, or `external "C"` FFI mismatch via `BindCVerifier`
 */

import type { CodeGraph, CompilerLint, f64, u32 } from "@modelscript/dsl";
import type { Range } from "@modelscript/dsl/utils";
import { verifyBindCBoundary, type BindCRoutineSpec, type CPrototypeSpec } from "@modelscript/formal";
import { UnifiedWorkspace } from "@modelscript/runtime";
import {
  computeLineStarts,
  findBalancedClose,
  maskModelicaCommentsAndStrings,
  offsetToPosition,
} from "../diagram/scanner.js";
import { makeDiagnostic, ModelicaErrorCode, type ModelicaDiagnostic } from "../errors.js";
import { parseUnit, SI_UNITS, unitsCompatible, type SIUnit } from "../units.js";
import {
  findClassByName,
  findDeclInClass,
  getDeclaredArraySubscripts,
  getDottedVariableType,
  getEnclosingClass,
  hasTypePrefix,
  isClassKind,
  isDescendantOfInnerClass,
  isElementReplaceable,
  isExpandableConnector,
  resolveComponentClassDefinition,
  TYPE_UNKNOWN,
  type ModelicaGrammarSymbols,
} from "./helpers.js";
import { findNonlinearTermsInCst, type HomotopyCstNode } from "./homotopy-synthesis.js";

// ============================================================================
// Shared CST Error Guard & AssemblyScript-Compatible CST Helpers
// ============================================================================

/**
 * Returns `true` if `node` or any descendant is an `ERROR` node (`type == 0`) in WASM CST.
 * Transpiles cleanly to AssemblyScript for `CompilerLint` execution.
 */
function hasCstErrorInSubtree(db: CodeGraph, node: u32): boolean {
  if (node == 0) return true;
  if (db.ast.getType(node) == 0) return true;
  for (const d of db.ast.getDescendants(node)) {
    if (db.ast.getType(d) == 0) return true;
  }
  return false;
}

function isInsideAnnotationClause(db: CodeGraph, node: u32, $: ModelicaGrammarSymbols): boolean {
  if ($.annotation_clause == 0) return false;
  for (const anc of db.ast.getAncestors(node, 0)) {
    if (db.ast.getType(anc) == $.annotation_clause) return true;
  }
  return false;
}

function getModNameNode(db: CodeGraph, modNode: u32, $: ModelicaGrammarSymbols): u32 {
  let nameNode = db.ast.getChildByFieldId(modNode, "name");
  if (nameNode == 0 && $.name != 0) {
    for (const n of db.ast.getDescendants(modNode, $.name)) {
      nameNode = n;
      break;
    }
  }
  return nameNode;
}

function getModValueExprNode(db: CodeGraph, modNode: u32, $: ModelicaGrammarSymbols): u32 {
  let modVal = db.ast.getChildByFieldId(modNode, "modification");
  if (modVal == 0 && $.modification != 0) {
    for (const m of db.ast.getDescendants(modNode, $.modification)) {
      modVal = m;
      break;
    }
  }
  if (modVal == 0) return 0;
  let exprNode = db.ast.getChildByFieldId(modVal, "modification_expression");
  if (exprNode == 0 && $.modification_expression != 0) {
    for (const e of db.ast.getDescendants(modVal, $.modification_expression)) {
      exprNode = e;
      break;
    }
  }
  return exprNode;
}

function hasEachModifierOnAncestors(db: CodeGraph, modNode: u32, $: ModelicaGrammarSymbols): boolean {
  for (const anc of db.ast.getAncestors(modNode, 0)) {
    const t = db.ast.getType(anc);
    if (t == $.argument || t == $.element_modification_or_replaceable) {
      let ch = db.ast.getFirstChild(anc);
      while (ch != 0) {
        if (db.ast.textEquals(ch, "each")) return true;
        ch = db.ast.getNextSibling(ch);
      }
      if (t == $.argument) break;
    }
  }
  return false;
}

function isScalarLiteralExprCst(db: CodeGraph, exprNode: u32, $: ModelicaGrammarSymbols): boolean {
  if (exprNode == 0) return false;
  if ($.array_arguments != 0) {
    for (const _a of db.ast.getDescendants(exprNode, $.array_arguments)) return false;
  }
  if ($.array_subscripts != 0) {
    for (const _s of db.ast.getDescendants(exprNode, $.array_subscripts)) return false;
  }
  if (db.ast.startsWith(exprNode, "{") || db.ast.startsWith(exprNode, "[")) return false;
  if ($.function_call != 0) {
    for (const _fc of db.ast.getDescendants(exprNode, $.function_call)) return false;
  }
  if ($.primary != 0) {
    for (const p of db.ast.getDescendants(exprNode, $.primary)) {
      if (db.ast.getChildByFieldId(p, "callee") != 0) return false;
    }
  }
  if ($.unsigned_number != 0) {
    for (const _n of db.ast.getDescendants(exprNode, $.unsigned_number)) return true;
  }
  if ($.string_literal != 0) {
    for (const _st of db.ast.getDescendants(exprNode, $.string_literal)) return true;
  }
  if (db.ast.textEquals(exprNode, "true") || db.ast.textEquals(exprNode, "false")) return true;
  if (db.ast.startsWith(exprNode, "StateSelect.")) return true;
  return false;
}

function checkExtentCstInvalid(db: CodeGraph, exprNode: u32, $: ModelicaGrammarSymbols): boolean {
  if (exprNode == 0 || $.array_arguments == 0) return true;
  if (!db.ast.startsWith(exprNode, "{")) return true;
  let arrCount: u32 = 0;
  let numCount: u32 = 0;
  for (const _aa of db.ast.getDescendants(exprNode, $.array_arguments)) {
    arrCount++;
  }
  if (arrCount != 3) return true;
  if ($.identifier != 0) {
    for (const _id of db.ast.getDescendants(exprNode, $.identifier)) return true;
  }
  if ($.string_literal != 0) {
    for (const _st of db.ast.getDescendants(exprNode, $.string_literal)) return true;
  }
  let x1: f64 = 0.0;
  let y1: f64 = 0.0;
  let x2: f64 = 0.0;
  let y2: f64 = 0.0;
  if ($.unsigned_number != 0) {
    for (const n of db.ast.getDescendants(exprNode, $.unsigned_number)) {
      let val: f64 = db.ast.parseReal(n);
      for (const anc of db.ast.getAncestors(n, 0)) {
        if (anc == exprNode) break;
        if (db.ast.startsWith(anc, "-")) {
          val = -val;
          break;
        }
        if (db.ast.getType(anc) == $.array_arguments) break;
      }
      if (numCount == 0) x1 = val;
      else if (numCount == 1) y1 = val;
      else if (numCount == 2) x2 = val;
      else if (numCount == 3) y2 = val;
      numCount++;
    }
  }
  if (numCount != 4) return true;
  return x1 >= x2 || y1 >= y2;
}

function getDeclIdentifierNode(db: CodeGraph, declNode: u32, $: ModelicaGrammarSymbols): u32 {
  const n = db.ast.getChildByFieldId(declNode, "name");
  if (n != 0) return n;
  if ($.identifier != 0) {
    for (const id of db.ast.getDescendants(declNode, $.identifier)) return id;
  }
  return 0;
}

function getModificationAttrState(
  db: CodeGraph,
  declNode: u32,
  attrName: string,
  expectedVal: string,
  $: ModelicaGrammarSymbols,
): boolean {
  if (declNode == 0 || $.element_modification == 0) return false;
  for (const mod of db.ast.getDescendants(declNode, $.element_modification)) {
    const nameNode = getModNameNode(db, mod, $);
    if (nameNode != 0 && db.ast.textEquals(nameNode, attrName)) {
      const valNode = getModValueExprNode(db, mod, $);
      if (valNode != 0 && db.ast.textEquals(valNode, expectedVal)) return true;
    }
  }
  return false;
}

function hasBindingModificationCst(db: CodeGraph, declNode: u32, $: ModelicaGrammarSymbols): boolean {
  if (declNode == 0 || $.modification == 0) return false;
  const mod = db.ast.getChildByFieldId(declNode, "modification");
  if (mod == 0) return false;
  const modExpr = db.ast.getChildByFieldId(mod, "modification_expression");
  if (modExpr != 0) return true;
  if ($.modification_expression != 0) {
    for (const me of db.ast.getDescendants(mod, $.modification_expression)) {
      let direct = true;
      for (const anc of db.ast.getAncestors(me, 0)) {
        if (anc == mod) break;
        if (db.ast.getType(anc) == $.element_modification) {
          direct = false;
          break;
        }
      }
      if (direct) return true;
    }
  }
  return false;
}

function isIdentUsedInInitialSectionCst(
  db: CodeGraph,
  encClass: u32,
  identNode: u32,
  $: ModelicaGrammarSymbols,
): boolean {
  if (encClass == 0 || identNode == 0) return false;
  if ($.equation_section != 0) {
    for (const sec of db.ast.getDescendants(encClass, $.equation_section)) {
      if (isDescendantOfInnerClass(db, sec, encClass, $)) continue;
      if (db.ast.startsWith(sec, "initial")) {
        for (const id of db.ast.getDescendants(sec, $.identifier)) {
          if (db.ast.textEqualsNode(id, identNode)) return true;
        }
      }
    }
  }
  if ($.algorithm_section != 0) {
    for (const sec of db.ast.getDescendants(encClass, $.algorithm_section)) {
      if (isDescendantOfInnerClass(db, sec, encClass, $)) continue;
      if (db.ast.startsWith(sec, "initial")) {
        for (const id of db.ast.getDescendants(sec, $.identifier)) {
          if (db.ast.textEqualsNode(id, identNode)) return true;
        }
      }
    }
  }
  return false;
}

function hasConnectionsOperatorCst(db: CodeGraph, clsNode: u32, $: ModelicaGrammarSymbols): boolean {
  if (clsNode == 0 || $.component_reference == 0) return false;
  for (const ref of db.ast.getDescendants(clsNode, $.component_reference)) {
    if (isDescendantOfInnerClass(db, ref, clsNode, $)) continue;
    if (
      db.ast.textEquals(ref, "Connections.branch") ||
      db.ast.textEquals(ref, "Connections.root") ||
      db.ast.textEquals(ref, "Connections.potentialRoot")
    ) {
      return true;
    }
  }
  return false;
}

function isOverdeterminedTypeNameCst(db: CodeGraph, typeSpec: u32, $: ModelicaGrammarSymbols): boolean {
  if (typeSpec == 0) return false;
  if (
    db.ast.textEquals(typeSpec, "Frame") ||
    db.ast.textEquals(typeSpec, "Frame_a") ||
    db.ast.textEquals(typeSpec, "Frame_b") ||
    db.ast.textEquals(typeSpec, "Frame_resolve") ||
    db.ast.textEquals(typeSpec, "Orientation")
  ) {
    return true;
  }
  const targetCls = findClassByName(db, typeSpec, $);
  if (targetCls != 0 && $.class_definition != 0) {
    for (const innerCls of db.ast.getDescendants(targetCls, $.class_definition)) {
      if (innerCls == targetCls) continue;
      if (isClassKind(db, innerCls, "function")) {
        const fcName = db.ast.getChildByFieldId(innerCls, "class_specifier");
        if (fcName != 0 && db.ast.startsWith(fcName, "equalityConstraint")) return true;
      }
    }
  }
  return false;
}

function isStandardCMathCallCst(db: CodeGraph, extNode: u32, $: ModelicaGrammarSymbols): boolean {
  if (extNode == 0 || $.identifier == 0) return false;
  for (const id of db.ast.getDescendants(extNode, $.identifier)) {
    if (
      db.ast.textEquals(id, "sin") ||
      db.ast.textEquals(id, "cos") ||
      db.ast.textEquals(id, "tan") ||
      db.ast.textEquals(id, "exp") ||
      db.ast.textEquals(id, "log") ||
      db.ast.textEquals(id, "log10") ||
      db.ast.textEquals(id, "sqrt") ||
      db.ast.textEquals(id, "pow") ||
      db.ast.textEquals(id, "fabs") ||
      db.ast.textEquals(id, "atan") ||
      db.ast.textEquals(id, "atan2") ||
      db.ast.textEquals(id, "asin") ||
      db.ast.textEquals(id, "acos")
    ) {
      return true;
    }
  }
  return false;
}

function hasExtIncludeOrLibraryCst(db: CodeGraph, extNode: u32, $: ModelicaGrammarSymbols): boolean {
  if ($.element_modification != 0) {
    for (const mod of db.ast.getDescendants(extNode, $.element_modification)) {
      const n = getModNameNode(db, mod, $);
      if (n != 0 && (db.ast.textEquals(n, "Include") || db.ast.textEquals(n, "Library"))) {
        return true;
      }
    }
  }
  const encClass = getEnclosingClass(db, extNode, $);
  if (encClass != 0 && $.annotation_clause != 0) {
    for (const ann of db.ast.getDescendants(encClass, $.annotation_clause)) {
      if (isDescendantOfInnerClass(db, ann, encClass, $)) continue;
      if ($.element_modification != 0) {
        for (const mod of db.ast.getDescendants(ann, $.element_modification)) {
          const n = getModNameNode(db, mod, $);
          if (n != 0 && (db.ast.textEquals(n, "Include") || db.ast.textEquals(n, "Library"))) {
            return true;
          }
        }
      }
    }
  }
  return false;
}

// ============================================================================
// CompilerLint Registry (`modelicaPedanticAnnotationLints`)
// ============================================================================

/**
 * Linear-memory CST `CompilerLint` registry for Modelica SOTA pedantic, annotation,
 * and physical modeling diagnostics (`M4160`–`M4169`), compatible with `allModelicaLints`.
 */
export const modelicaPedanticAnnotationLints: Record<string, CompilerLint> = {
  /**
   * M4160: Missing `each` on scalar modification of an array component, or spurious `each` on a scalar component.
   */
  eachPrefixViolation: {
    nodes: ["element_modification"],
    severity: ModelicaErrorCode.EACH_PREFIX_VIOLATION.severity,
    code: ModelicaErrorCode.EACH_PREFIX_VIOLATION.code,
    message: (target, compArg, modArg, modeArg) => {
      const compName = compArg && compArg.text && compArg.text !== "0" ? compArg.text : target.text;
      const modName = modArg && modArg.text && modArg.text !== "0" ? modArg.text : target.text;
      const mode = modeArg && modeArg.asNumber ? modeArg.asNumber() : 1;
      const detail =
        mode === 2
          ? "'each' prefix is not allowed on scalar component"
          : "scalar modification of array component requires 'each'";
      return `Invalid 'each' modifier on '${modName}' of '${compName}': ${detail}.`;
    },
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      if (isInsideAnnotationClause(db, node, $)) return;

      let compClause: u32 = 0;
      let declNode: u32 = 0;
      let classModCount: u32 = 0;
      for (const anc of db.ast.getAncestors(node, 0)) {
        if (anc == node) continue;
        const t = db.ast.getType(anc);
        if (t == $.class_modification) classModCount++;
        if (t == $.declaration && declNode == 0) declNode = anc;
        if (t == $.component_clause || t == $.component_clause1) {
          compClause = anc;
          break;
        }
        if (t == $.extends_clause || t == $.short_class_specifier) return;
      }
      if (compClause == 0 || declNode == 0 || classModCount != 1) return;

      const modNameNode = getModNameNode(db, node, $);
      const declNameNode = getDeclIdentifierNode(db, declNode, $);
      if (modNameNode == 0 || declNameNode == 0) return;

      const isArray = getDeclaredArraySubscripts(db, declNode, $) != 0;
      const hasEach = hasEachModifierOnAncestors(db, node, $);

      if (isArray && !hasEach) {
        const valExpr = getModValueExprNode(db, node, $);
        if (isScalarLiteralExprCst(db, valExpr, $)) {
          db.diagnostic(node, declNameNode, modNameNode, 1);
        }
      } else if (!isArray && hasEach) {
        let isKnownScalarType = false;
        const ts = db.ast.getChildByFieldId(compClause, "type_specifier");
        if (
          ts != 0 &&
          (db.ast.textEquals(ts, "Real") ||
            db.ast.textEquals(ts, "Integer") ||
            db.ast.textEquals(ts, "Boolean") ||
            db.ast.textEquals(ts, "String"))
        ) {
          isKnownScalarType = true;
        }
        if (isKnownScalarType) {
          db.diagnostic(node, declNameNode, modNameNode, 2);
        }
      }
    },
  },

  /**
   * M4161: Conflicting `fixed` / `start` initialization attributes.
   */
  fixedStartConflict: {
    nodes: ["component_declaration"],
    severity: ModelicaErrorCode.FIXED_START_CONFLICT.severity,
    code: ModelicaErrorCode.FIXED_START_CONFLICT.code,
    message: (target, varArg, modeArg) => {
      const varName = varArg && varArg.text && varArg.text !== "0" ? varArg.text : target.text;
      const mode = modeArg && modeArg.asNumber ? modeArg.asNumber() : 1;
      const detail =
        mode === 2
          ? "'fixed = true' conflicts with binding equation on algebraic variable"
          : "parameter with 'fixed = false' has no corresponding 'initial equation'";
      return `Conflicting 'fixed'/'start' initialization attribute on '${varName}': ${detail}.`;
    },
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      const encClass = getEnclosingClass(db, node, $);
      if (encClass == 0 || isClassKind(db, encClass, "partial")) return;

      let compClause: u32 = 0;
      for (const anc of db.ast.getAncestors(node, 0)) {
        const t = db.ast.getType(anc);
        if (t == $.component_clause || t == $.component_clause1) {
          compClause = anc;
          break;
        }
        if (t == $.class_definition) break;
      }
      if (compClause == 0) return;

      let declNode: u32 = 0;
      if ($.declaration != 0) {
        for (const d of db.ast.getDescendants(node, $.declaration)) {
          declNode = d;
          break;
        }
      }
      if (declNode == 0) return;
      const declId = getDeclIdentifierNode(db, declNode, $);
      if (declId == 0) return;

      const isParam = hasTypePrefix(db, compClause, "parameter", $);
      const isConst = hasTypePrefix(db, compClause, "constant", $);

      if (isParam && getModificationAttrState(db, declNode, "fixed", "false", $)) {
        if (!isIdentUsedInInitialSectionCst(db, encClass, declId, $)) {
          db.diagnostic(node, declId, 1);
        }
      } else if (
        !isParam &&
        !isConst &&
        getModificationAttrState(db, declNode, "fixed", "true", $) &&
        hasBindingModificationCst(db, declNode, $)
      ) {
        db.diagnostic(node, declId, 2);
      }
    },
  },

  /**
   * M4162: Conflicting or invalid `stateSelect = StateSelect.always` attributes.
   */
  stateselectConflict: {
    nodes: ["component_declaration", "simple_equation"],
    severity: ModelicaErrorCode.STATESELECT_CONFLICT.severity,
    code: ModelicaErrorCode.STATESELECT_CONFLICT.code,
    message: (target, varArg, modeArg) => {
      const varName = varArg && varArg.text && varArg.text !== "0" ? varArg.text : target.text;
      const mode = modeArg && modeArg.asNumber ? modeArg.asNumber() : 1;
      const detail =
        mode === 2
          ? "both variables in alias equation have 'stateSelect = StateSelect.always'"
          : "'stateSelect = StateSelect.always' is not valid on a parameter, constant, or discrete variable";
      return `Conflicting or invalid 'stateSelect' attribute on '${varName}': ${detail}.`;
    },
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      const nodeType = db.ast.getType(node);

      if (nodeType == $.component_declaration) {
        let compClause: u32 = 0;
        for (const anc of db.ast.getAncestors(node, 0)) {
          const t = db.ast.getType(anc);
          if (t == $.component_clause || t == $.component_clause1) {
            compClause = anc;
            break;
          }
          if (t == $.class_definition) break;
        }
        if (compClause == 0) return;
        let declNode: u32 = 0;
        if ($.declaration != 0) {
          for (const d of db.ast.getDescendants(node, $.declaration)) {
            declNode = d;
            break;
          }
        }
        if (declNode == 0) return;
        const declId = getDeclIdentifierNode(db, declNode, $);
        if (declId == 0) return;

        const isNonCont =
          hasTypePrefix(db, compClause, "parameter", $) ||
          hasTypePrefix(db, compClause, "constant", $) ||
          hasTypePrefix(db, compClause, "discrete", $);
        if (isNonCont && getModificationAttrState(db, declNode, "stateSelect", "StateSelect.always", $)) {
          db.diagnostic(node, declId, 1);
        }
        return;
      }

      if (nodeType == $.simple_equation) {
        for (const anc of db.ast.getAncestors(node, 0)) {
          const at = db.ast.getType(anc);
          if (at == $.when_equation) return;
          if (at == $.equation_section && db.ast.startsWith(anc, "initial")) return;
          if (at == $.class_definition) break;
        }
        const lhs = db.ast.getChildByFieldId(node, "lhs");
        const rhs = db.ast.getChildByFieldId(node, "rhs");
        if (lhs == 0 || rhs == 0 || $.identifier == 0) return;
        let lhsId: u32 = 0;
        let lhsCount: u32 = 0;
        for (const id of db.ast.getDescendants(lhs, $.identifier)) {
          lhsCount++;
          lhsId = id;
        }
        let rhsId: u32 = 0;
        let rhsCount: u32 = 0;
        for (const id of db.ast.getDescendants(rhs, $.identifier)) {
          rhsCount++;
          rhsId = id;
        }
        if (lhsCount != 1 || rhsCount != 1 || lhsId == 0 || rhsId == 0) return;
        if (db.ast.textEqualsNode(lhsId, rhsId)) return;

        const encClass = getEnclosingClass(db, node, $);
        if (encClass == 0) return;
        const lhsDecl = findDeclInClass(db, encClass, lhsId, $);
        const rhsDecl = findDeclInClass(db, encClass, rhsId, $);
        if (
          lhsDecl != 0 &&
          rhsDecl != 0 &&
          getModificationAttrState(db, lhsDecl, "stateSelect", "StateSelect.always", $) &&
          getModificationAttrState(db, rhsDecl, "stateSelect", "StateSelect.always", $)
        ) {
          db.diagnostic(node, lhsId, 2);
        }
      }
    },
  },

  /**
   * M4163: Deprecated Modelica 2.x or vendor annotations (`Hide`, `Window`, legacy `CoordinateSystem`, `Dymola`).
   */
  deprecatedAnnotation: {
    nodes: ["element_modification"],
    severity: ModelicaErrorCode.DEPRECATED_ANNOTATION.severity,
    code: ModelicaErrorCode.DEPRECATED_ANNOTATION.code,
    message: (target, nameArg, modeArg) => {
      const annName = nameArg && nameArg.text && nameArg.text !== "0" ? nameArg.text : target.text;
      const mode = modeArg && modeArg.asNumber ? modeArg.asNumber() : 1;
      const replacement =
        mode === 1
          ? "HideResult = true"
          : mode === 2
            ? "Diagram(coordinateSystem=CoordinateSystem(extent={{-100,-100},{100,100}}))"
            : mode === 3
              ? "CoordinateSystem(extent={{-100,-100},{100,100}})"
              : "standard Modelica annotation";
      return `Deprecated annotation '${annName}'; use '${replacement}' instead.`;
    },
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      if (!isInsideAnnotationClause(db, node, $)) return;
      const nameNode = getModNameNode(db, node, $);
      if (nameNode == 0) return;

      if (db.ast.textEquals(nameNode, "Hide")) {
        db.diagnostic(node, nameNode, 1);
      } else if (db.ast.textEquals(nameNode, "Window")) {
        db.diagnostic(node, nameNode, 2);
      } else if (db.ast.textEquals(nameNode, "CoordinateSystem")) {
        let hasExtent = false;
        if ($.element_modification != 0) {
          for (const sub of db.ast.getDescendants(node, $.element_modification)) {
            if (sub == node) continue;
            const sn = getModNameNode(db, sub, $);
            if (sn != 0 && db.ast.textEquals(sn, "extent")) {
              hasExtent = true;
              break;
            }
          }
        }
        if (!hasExtent) {
          db.diagnostic(node, nameNode, 3);
        }
      } else if (
        db.ast.textEquals(nameNode, "Dymola") ||
        db.ast.startsWith(nameNode, "__Dymola_") ||
        db.ast.startsWith(nameNode, "Dymola_")
      ) {
        db.diagnostic(node, nameNode, 4);
      }
    },
  },

  /**
   * M4164: Invalid annotation schema or placement context.
   */
  invalidAnnotationSchema: {
    nodes: ["element_modification"],
    severity: ModelicaErrorCode.INVALID_ANNOTATION_SCHEMA.severity,
    code: ModelicaErrorCode.INVALID_ANNOTATION_SCHEMA.code,
    message: (target, nameArg, modeArg) => {
      const annName = nameArg && nameArg.text && nameArg.text !== "0" ? nameArg.text : target.text;
      const mode = modeArg && modeArg.asNumber ? modeArg.asNumber() : 1;
      const detail =
        mode === 1
          ? "extent must be a non-degenerate, non-inverted 2x2 numeric array {{x1, y1}, {x2, y2}}"
          : mode === 2
            ? "'enable' expression must only depend on parameters or constants"
            : mode === 3
              ? "function annotation is only allowed on 'function' classes"
              : mode === 4
                ? "'choicesAllMatching' is only valid on 'replaceable' declarations"
                : "'Evaluate' annotation is only valid on 'parameter' declarations";
      return `Invalid schema or context for annotation '${annName}': ${detail}.`;
    },
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      if (!isInsideAnnotationClause(db, node, $)) return;
      const nameNode = getModNameNode(db, node, $);
      if (nameNode == 0) return;

      if (db.ast.textEquals(nameNode, "extent")) {
        for (const anc of db.ast.getAncestors(node, 0)) {
          if (anc == node) continue;
          if (db.ast.getType(anc) == $.element_modification) {
            const pName = getModNameNode(db, anc, $);
            if (pName != 0) {
              if (db.ast.textEquals(pName, "graphics")) return;
              if (
                db.ast.textEquals(pName, "Placement") ||
                db.ast.textEquals(pName, "transformation") ||
                db.ast.textEquals(pName, "iconTransformation") ||
                db.ast.textEquals(pName, "Icon") ||
                db.ast.textEquals(pName, "Diagram") ||
                db.ast.textEquals(pName, "coordinateSystem") ||
                db.ast.textEquals(pName, "CoordinateSystem")
              ) {
                const exprNode = getModValueExprNode(db, node, $);
                if (checkExtentCstInvalid(db, exprNode, $)) {
                  db.diagnostic(node, nameNode, 1);
                }
                return;
              }
            }
          }
          if (db.ast.getType(anc) == $.annotation_clause) break;
        }
        return;
      }

      if (db.ast.textEquals(nameNode, "enable")) {
        let inDialog = false;
        for (const anc of db.ast.getAncestors(node, 0)) {
          if (anc == node) continue;
          if (db.ast.getType(anc) == $.element_modification) {
            const pName = getModNameNode(db, anc, $);
            if (pName != 0 && db.ast.textEquals(pName, "Dialog")) {
              inDialog = true;
            }
            break;
          }
          if (db.ast.getType(anc) == $.annotation_clause) break;
        }
        if (inDialog && $.identifier != 0) {
          const valExpr = getModValueExprNode(db, node, $);
          const encClass = getEnclosingClass(db, node, $);
          if (valExpr != 0 && encClass != 0) {
            for (const id of db.ast.getDescendants(valExpr, $.identifier)) {
              if (db.ast.textEquals(id, "time") || db.ast.textEquals(id, "der")) {
                db.diagnostic(node, nameNode, 2);
                return;
              }
              const decl = findDeclInClass(db, encClass, id, $);
              if (decl != 0) {
                for (const anc of db.ast.getAncestors(decl, 0)) {
                  if (db.ast.getType(anc) == $.component_clause) {
                    if (!hasTypePrefix(db, anc, "parameter", $) && !hasTypePrefix(db, anc, "constant", $)) {
                      db.diagnostic(node, nameNode, 2);
                      return;
                    }
                    break;
                  }
                }
              }
            }
          }
        }
        return;
      }

      if (
        db.ast.textEquals(nameNode, "Inline") ||
        db.ast.textEquals(nameNode, "LateInline") ||
        db.ast.textEquals(nameNode, "smoothOrder")
      ) {
        let onComponent = false;
        for (const anc of db.ast.getAncestors(node, 0)) {
          const at = db.ast.getType(anc);
          if (at == $.component_declaration || at == $.component_clause) {
            onComponent = true;
            break;
          }
          if (at == $.class_definition) break;
        }
        const encClass = getEnclosingClass(db, node, $);
        if (onComponent || encClass == 0 || !isClassKind(db, encClass, "function")) {
          db.diagnostic(node, nameNode, 3);
        }
        return;
      }

      if (db.ast.textEquals(nameNode, "choicesAllMatching")) {
        let ownerNode: u32 = 0;
        for (const anc of db.ast.getAncestors(node, 0)) {
          const at = db.ast.getType(anc);
          if (at == $.component_declaration || at == $.short_class_specifier || at == $.element) {
            ownerNode = anc;
            if (at == $.element) break;
          }
          if (at == $.class_definition) {
            if (ownerNode == 0) ownerNode = anc;
            break;
          }
        }
        if (ownerNode != 0 && !isElementReplaceable(db, ownerNode, $)) {
          db.diagnostic(node, nameNode, 4);
        }
        return;
      }

      if (db.ast.textEquals(nameNode, "Evaluate")) {
        let compClause: u32 = 0;
        for (const anc of db.ast.getAncestors(node, 0)) {
          const at = db.ast.getType(anc);
          if (at == $.component_clause || at == $.component_clause1) {
            compClause = anc;
            break;
          }
          if (at == $.class_definition) break;
        }
        if (compClause == 0 || !hasTypePrefix(db, compClause, "parameter", $)) {
          db.diagnostic(node, nameNode, 5);
        }
      }
    },
  },

  /**
   * M4165: Over-determined connector graph missing `Connections.branch`/`root`/`potentialRoot`.
   */
  overdeterminedConnectorGraph: {
    nodes: ["class_definition"],
    severity: ModelicaErrorCode.OVERDETERMINED_CONNECTOR_GRAPH.severity,
    code: ModelicaErrorCode.OVERDETERMINED_CONNECTOR_GRAPH.code,
    message: (target, clsArg) => {
      const clsName = clsArg && clsArg.text && clsArg.text !== "0" ? clsArg.text : target.text;
      return `Over-determined connector graph in '${clsName}' is missing Connections.* breaking/root operator: missing Connections.branch / Connections.root / Connections.potentialRoot.`;
    },
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      if (
        isClassKind(db, node, "partial") ||
        isClassKind(db, node, "connector") ||
        isClassKind(db, node, "record") ||
        isClassKind(db, node, "type") ||
        isClassKind(db, node, "package") ||
        isClassKind(db, node, "function")
      ) {
        return;
      }

      let hasEqSec = false;
      if ($.equation_section != 0) {
        for (const eqSec of db.ast.getDescendants(node, $.equation_section)) {
          if (!isDescendantOfInnerClass(db, eqSec, node, $)) {
            hasEqSec = true;
            break;
          }
        }
      }
      if (!hasEqSec) return;

      let hasOverdet = false;
      if ($.class_definition != 0) {
        for (const innerCls of db.ast.getDescendants(node, $.class_definition)) {
          if (innerCls == node) continue;
          if (isClassKind(db, innerCls, "function")) {
            const spec = db.ast.getChildByFieldId(innerCls, "class_specifier");
            if (spec != 0 && db.ast.startsWith(spec, "equalityConstraint")) {
              hasOverdet = true;
              break;
            }
          }
        }
      }
      if (!hasOverdet && $.component_clause != 0) {
        for (const comp of db.ast.getDescendants(node, $.component_clause)) {
          if (isDescendantOfInnerClass(db, comp, node, $)) continue;
          const ts = db.ast.getChildByFieldId(comp, "type_specifier");
          if (ts != 0 && isOverdeterminedTypeNameCst(db, ts, $)) {
            hasOverdet = true;
            break;
          }
        }
      }
      if (!hasOverdet) return;

      if (!hasConnectionsOperatorCst(db, node, $)) {
        const spec = db.ast.getChildByFieldId(node, "class_specifier");
        const nameNode = spec != 0 ? db.ast.getChildByFieldId(spec, "name") : 0;
        db.diagnostic(node, nameNode != 0 ? nameNode : node);
      }
    },
  },

  /**
   * M4166: Expandable connector signal accessed with conflicting type or unit across connections.
   */
  expandableConnectorMismatch: {
    nodes: ["class_definition"],
    severity: ModelicaErrorCode.EXPANDABLE_CONNECTOR_MISMATCH.severity,
    code: ModelicaErrorCode.EXPANDABLE_CONNECTOR_MISMATCH.code,
    message: (target, sigArg) => {
      const sigName = sigArg && sigArg.text && sigArg.text !== "0" ? sigArg.text : target.text;
      return `Expandable connector bus signal '${sigName}' has mismatched type/unit across connections: conflicting signal types or units across connected expandable buses.`;
    },
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      if (isClassKind(db, node, "package") || isClassKind(db, node, "function")) return;
      if ($.connect_equation == 0 || $.component_reference == 0) return;

      let hasConn = false;
      for (const _c of db.ast.getDescendants(node, $.connect_equation)) {
        hasConn = true;
        break;
      }
      if (!hasConn) return;

      for (const c1 of db.ast.getDescendants(node, $.connect_equation)) {
        if (isDescendantOfInnerClass(db, c1, node, $)) continue;
        const lhs1 = db.ast.getChildByFieldId(c1, "lhs");
        const rhs1 = db.ast.getChildByFieldId(c1, "rhs");
        if (lhs1 == 0 || rhs1 == 0) continue;
        const l1Root = db.ast.getFirstChild(lhs1);
        const r1Root = db.ast.getFirstChild(rhs1);
        if (l1Root == 0 || r1Root == 0) continue;

        let bus1Ref: u32 = 0;
        let sig1Id: u32 = 0;
        let other1Ref: u32 = 0;
        if (db.ast.getNextSibling(l1Root) != 0) {
          const l1Cls = resolveComponentClassDefinition(db, node, l1Root, $);
          if (l1Cls != 0 && isExpandableConnector(db, l1Cls, $)) {
            bus1Ref = l1Root;
            other1Ref = rhs1;
            for (const id of db.ast.getDescendants(lhs1, $.identifier)) sig1Id = id;
          }
        }
        if (bus1Ref == 0 && db.ast.getNextSibling(r1Root) != 0) {
          const r1Cls = resolveComponentClassDefinition(db, node, r1Root, $);
          if (r1Cls != 0 && isExpandableConnector(db, r1Cls, $)) {
            bus1Ref = r1Root;
            other1Ref = lhs1;
            for (const id of db.ast.getDescendants(rhs1, $.identifier)) sig1Id = id;
          }
        }
        if (bus1Ref == 0 || sig1Id == 0 || other1Ref == 0) continue;
        const t1 = getDottedVariableType(db, node, other1Ref, $);
        if (t1 == TYPE_UNKNOWN) continue;

        for (const c2 of db.ast.getDescendants(node, $.connect_equation)) {
          if (c2 == c1 || isDescendantOfInnerClass(db, c2, node, $)) continue;
          const lhs2 = db.ast.getChildByFieldId(c2, "lhs");
          const rhs2 = db.ast.getChildByFieldId(c2, "rhs");
          if (lhs2 == 0 || rhs2 == 0) continue;
          const l2Root = db.ast.getFirstChild(lhs2);
          const r2Root = db.ast.getFirstChild(rhs2);
          if (l2Root == 0 || r2Root == 0) continue;

          let sig2Id: u32 = 0;
          let other2Ref: u32 = 0;
          if (db.ast.getNextSibling(l2Root) != 0) {
            const l2Cls = resolveComponentClassDefinition(db, node, l2Root, $);
            if (l2Cls != 0 && isExpandableConnector(db, l2Cls, $)) {
              for (const id of db.ast.getDescendants(lhs2, $.identifier)) sig2Id = id;
              other2Ref = rhs2;
            }
          }
          if (other2Ref == 0 && db.ast.getNextSibling(r2Root) != 0) {
            const r2Cls = resolveComponentClassDefinition(db, node, r2Root, $);
            if (r2Cls != 0 && isExpandableConnector(db, r2Cls, $)) {
              for (const id of db.ast.getDescendants(rhs2, $.identifier)) sig2Id = id;
              other2Ref = lhs2;
            }
          }
          if (sig2Id != 0 && other2Ref != 0 && db.ast.textEqualsNode(sig1Id, sig2Id)) {
            const t2 = getDottedVariableType(db, node, other2Ref, $);
            if (t2 != TYPE_UNKNOWN && t1 != t2) {
              db.diagnostic(c2, sig2Id);
              return;
            }
          }
        }
      }
    },
  },

  /**
   * M4167: Steep nonlinear initialization term lacking `homotopy(actual, simplified)`.
   */
  missingHomotopyHint: {
    nodes: ["simple_equation"],
    severity: ModelicaErrorCode.MISSING_HOMOTOPY_HINT.severity,
    code: ModelicaErrorCode.MISSING_HOMOTOPY_HINT.code,
    message: (target) =>
      `Nonlinear initialization term '${target.text}' lacks homotopy(...); consider 'homotopy(${target.text}, /* simplified */)'.`,
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      const encClass = getEnclosingClass(db, node, $);
      if (encClass != 0 && isClassKind(db, encClass, "function")) return;
      if ($.function_call != 0) {
        for (const fc of db.ast.getDescendants(node, $.function_call)) {
          const fn = db.ast.getChildByFieldId(fc, "name");
          if (fn != 0 && db.ast.textEquals(fn, "homotopy")) return;
        }
      }
      if ($.primary != 0) {
        for (const p of db.ast.getDescendants(node, $.primary)) {
          const callee = db.ast.getChildByFieldId(p, "callee");
          if (callee != 0 && db.ast.textEquals(callee, "homotopy")) return;
          if (callee != 0 && (db.ast.textEquals(callee, "exp") || db.ast.textEquals(callee, "sqrt"))) {
            db.diagnostic(node, p);
            return;
          }
        }
      }
    },
  },

  /**
   * M4168: Potential event-chattering idiom (`edge`/`change` on continuous `Real`, or `if` lacking `noEvent`).
   */
  eventChatteringIdiom: {
    nodes: ["function_call", "primary", "expression"],
    severity: ModelicaErrorCode.EVENT_CHATTERING_IDIOM.severity,
    code: ModelicaErrorCode.EVENT_CHATTERING_IDIOM.code,
    message: (target, exprArg, modeArg) => {
      const exprText = exprArg && exprArg.text && exprArg.text !== "0" ? exprArg.text : target.text;
      const mode = modeArg && modeArg.asNumber ? modeArg.asNumber() : 1;
      const detail =
        mode === 2
          ? "discontinuous 'if' expression in continuous equation section lacks 'noEvent()'"
          : "'edge()'/'change()' applied to continuous Real expression";
      return `Potential event-chattering idiom in '${exprText}': ${detail}.`;
    },
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      let inEqSec = false;
      let inInitial = false;
      let inWhen = false;
      for (const anc of db.ast.getAncestors(node, 0)) {
        const at = db.ast.getType(anc);
        if (at == $.when_equation || at == $.when_statement) inWhen = true;
        if (at == $.equation_section) {
          inEqSec = true;
          if (db.ast.startsWith(anc, "initial")) inInitial = true;
          break;
        }
        if (at == $.algorithm_section || at == $.class_definition) return;
      }
      if (!inEqSec) return;

      const nt = db.ast.getType(node);
      if (nt == $.function_call || nt == $.primary) {
        const callee =
          db.ast.getChildByFieldId(node, "name") != 0
            ? db.ast.getChildByFieldId(node, "name")
            : db.ast.getChildByFieldId(node, "callee");
        if (callee == 0) return;
        if (!db.ast.textEquals(callee, "edge") && !db.ast.textEquals(callee, "change")) return;
        const args = db.ast.getChildByFieldId(node, "args");
        if (args == 0) return;
        let hasBoolOp = false;
        for (const d of db.ast.getDescendants(args)) {
          if (
            db.ast.textEquals(d, "<") ||
            db.ast.textEquals(d, "<=") ||
            db.ast.textEquals(d, ">") ||
            db.ast.textEquals(d, ">=") ||
            db.ast.textEquals(d, "==") ||
            db.ast.textEquals(d, "<>") ||
            db.ast.textEquals(d, "and") ||
            db.ast.textEquals(d, "or") ||
            db.ast.textEquals(d, "not") ||
            db.ast.textEquals(d, "true") ||
            db.ast.textEquals(d, "false")
          ) {
            hasBoolOp = true;
            break;
          }
        }
        if (hasBoolOp) return;
        const encClass = getEnclosingClass(db, node, $);
        if (encClass == 0 || $.identifier == 0) return;
        for (const id of db.ast.getDescendants(args, $.identifier)) {
          if (db.ast.textEquals(id, "time") || db.ast.textEquals(id, "der")) {
            db.diagnostic(node, node, 1);
            return;
          }
          const decl = findDeclInClass(db, encClass, id, $);
          if (decl != 0) {
            for (const anc of db.ast.getAncestors(decl, 0)) {
              if (db.ast.getType(anc) == $.component_clause) {
                const ts = db.ast.getChildByFieldId(anc, "type_specifier");
                if (
                  ts != 0 &&
                  db.ast.textEquals(ts, "Real") &&
                  !hasTypePrefix(db, anc, "discrete", $) &&
                  !hasTypePrefix(db, anc, "parameter", $) &&
                  !hasTypePrefix(db, anc, "constant", $)
                ) {
                  db.diagnostic(node, node, 1);
                  return;
                }
                break;
              }
            }
          }
        }
        return;
      }

      if (nt == $.expression && !inInitial && !inWhen && db.ast.startsWith(node, "if")) {
        for (const anc of db.ast.getAncestors(node, 0)) {
          const at = db.ast.getType(anc);
          if (at == $.function_call || at == $.primary) {
            const c =
              db.ast.getChildByFieldId(anc, "name") != 0
                ? db.ast.getChildByFieldId(anc, "name")
                : db.ast.getChildByFieldId(anc, "callee");
            if (c != 0 && db.ast.textEquals(c, "noEvent")) return;
          }
          if (at == $.simple_equation || at == $.equation_section) break;
        }
        // Check if condition uses noEvent(...)
        const firstChild = db.ast.getFirstChild(node);
        const condNode = firstChild != 0 ? db.ast.getNextSibling(firstChild) : 0;
        if (condNode != 0 && db.ast.startsWith(condNode, "noEvent")) return;
        const encClass = getEnclosingClass(db, node, $);
        if (condNode == 0 || encClass == 0 || $.identifier == 0) return;

        let hasContinuousVar = false;
        for (const id of db.ast.getDescendants(condNode, $.identifier)) {
          if (db.ast.textEquals(id, "time") || db.ast.textEquals(id, "der")) {
            hasContinuousVar = true;
            break;
          }
          const decl = findDeclInClass(db, encClass, id, $);
          if (decl != 0) {
            for (const anc of db.ast.getAncestors(decl, 0)) {
              if (db.ast.getType(anc) == $.component_clause) {
                if (!hasTypePrefix(db, anc, "parameter", $) && !hasTypePrefix(db, anc, "constant", $)) {
                  hasContinuousVar = true;
                }
                break;
              }
            }
          }
          if (hasContinuousVar) break;
        }
        if (hasContinuousVar) {
          db.diagnostic(node, node, 2);
        }
      }
    },
  },

  /**
   * M4169: FMI 2.0/3.0 export readiness hazards (tunable parameter dependencies & `external "C"` boundaries).
   */
  fmiExportReadiness: {
    nodes: ["component_declaration", "external_clause"],
    severity: ModelicaErrorCode.FMI_EXPORT_READINESS.severity,
    code: ModelicaErrorCode.FMI_EXPORT_READINESS.code,
    message: (target, symArg, modeArg) => {
      const symName = symArg && symArg.text && symArg.text !== "0" ? symArg.text : target.text;
      const mode = modeArg && modeArg.asNumber ? modeArg.asNumber() : 1;
      const detail =
        mode === 2
          ? "external 'C' function lacks Include/Library annotation for standalone FMI export"
          : "tunable parameter depends on non-tunable or calculated expression";
      return `FMI 2.0/3.0 export readiness hazard on '${symName}': ${detail}.`;
    },
    query: (db: CodeGraph, node: u32, $: ModelicaGrammarSymbols) => {
      if (hasCstErrorInSubtree(db, node)) return;
      const nt = db.ast.getType(node);

      if (nt == $.external_clause) {
        if (!isStandardCMathCallCst(db, node, $) && !hasExtIncludeOrLibraryCst(db, node, $)) {
          const encClass = getEnclosingClass(db, node, $);
          const spec = encClass != 0 ? db.ast.getChildByFieldId(encClass, "class_specifier") : 0;
          const nameNode = spec != 0 ? db.ast.getChildByFieldId(spec, "name") : 0;
          db.diagnostic(node, nameNode != 0 ? nameNode : node, 2);
        }
        return;
      }

      if (nt == $.component_declaration) {
        let compClause: u32 = 0;
        for (const anc of db.ast.getAncestors(node, 0)) {
          const t = db.ast.getType(anc);
          if (t == $.component_clause) {
            compClause = anc;
            break;
          }
          if (t == $.class_definition) break;
        }
        if (compClause == 0 || !hasTypePrefix(db, compClause, "parameter", $)) return;
        let declNode: u32 = 0;
        if ($.declaration != 0) {
          for (const d of db.ast.getDescendants(node, $.declaration)) {
            declNode = d;
            break;
          }
        }
        if (declNode == 0) return;
        const declId = getDeclIdentifierNode(db, declNode, $);
        if (declId == 0) return;

        // Check if annotated Evaluate = false (tunable) with binding depending on Evaluate=true or function call
        let isTunableExplicit = false;
        if ($.annotation_clause != 0) {
          for (const ann of db.ast.getDescendants(node, $.annotation_clause)) {
            if (getModificationAttrState(db, ann, "Evaluate", "false", $)) {
              isTunableExplicit = true;
              break;
            }
          }
        }
        if (!isTunableExplicit) return;
        const mod = db.ast.getChildByFieldId(declNode, "modification");
        const modExpr = mod != 0 ? db.ast.getChildByFieldId(mod, "modification_expression") : 0;
        if (modExpr == 0) return;

        if ($.function_call != 0) {
          for (const _fc of db.ast.getDescendants(modExpr, $.function_call)) {
            db.diagnostic(node, declId, 1);
            return;
          }
        }
        const encClass = getEnclosingClass(db, node, $);
        if (encClass != 0 && $.identifier != 0) {
          for (const id of db.ast.getDescendants(modExpr, $.identifier)) {
            const depDecl = findDeclInClass(db, encClass, id, $);
            if (depDecl != 0) {
              for (const anc of db.ast.getAncestors(depDecl, 0)) {
                if (db.ast.getType(anc) == $.component_declaration) {
                  if (getModificationAttrState(db, anc, "Evaluate", "true", $)) {
                    db.diagnostic(node, declId, 1);
                    return;
                  }
                  break;
                }
              }
            }
          }
        }
      }
    },
  },
};

// ============================================================================
// Standalone Source & CST Runner (`runModelicaPedanticSotaLints`)
// ============================================================================

export interface PedanticCstNode extends HomotopyCstNode {
  readonly isError?: boolean | undefined;
  readonly isMissing?: boolean | undefined;
  readonly hasError?: boolean | (() => boolean) | undefined;
  readonly children?: readonly PedanticCstNode[] | undefined;
  readonly child?: ((index: number) => PedanticCstNode | null | undefined) | undefined;
}

interface ParsedAnnotationArg {
  name: string;
  nameStart: number;
  nameEnd: number;
  valueText: string;
  valueStart: number;
  valueEnd: number;
  innerArgsText: string;
  innerStart: number;
  innerEnd: number;
  startOffset: number;
  endOffset: number;
}

interface ParsedComponentInfo {
  name: string;
  nameStart: number;
  nameEnd: number;
  typeName: string;
  isParameter: boolean;
  isConstant: boolean;
  isDiscrete: boolean;
  isInput: boolean;
  isOutput: boolean;
  isFinal: boolean;
  isReplaceable: boolean;
  isArray: boolean;
  rank: number;
  modStart: number;
  modEnd: number;
  modText: string;
  bindingStart: number;
  bindingEnd: number;
  bindingText: string;
  annotationStart: number;
  annotationEnd: number;
  declStart: number;
  declEnd: number;
  unit: SIUnit | null;
  unitLabel: string | null;
  stateSelect: string | null;
  fixedAttr: "true" | "false" | null;
  evaluateAttr: "true" | "false" | null;
}

interface ParsedAnnotationRecord {
  startOffset: number;
  endOffset: number;
  openParen: number;
  closeParen: number;
  ownerKind: "class" | "component" | "extends" | "equation" | "external";
  ownerComp?: ParsedComponentInfo | undefined;
  ownerIsReplaceable: boolean;
  ownerIsParameter: boolean;
}

interface ParsedExternalClause {
  startOffset: number;
  endOffset: number;
  language: string;
  retVar?: string | undefined;
  cName: string;
  args: string[];
}

interface ParsedEquationRecord {
  kind: "simple" | "connect" | "if_eq" | "for_eq" | "when_eq" | "call";
  startOffset: number;
  endOffset: number;
  text: string;
  lhs?: string | undefined;
  rhs?: string | undefined;
  lhsStart?: number | undefined;
  lhsEnd?: number | undefined;
  rhsStart?: number | undefined;
  rhsEnd?: number | undefined;
  inInitial: boolean;
  inWhen: boolean;
}

interface ParsedClassRecord {
  kind: string;
  name: string;
  qualifiedName: string;
  isPartial: boolean;
  isExpandable: boolean;
  isReplaceable: boolean;
  isShortClass: boolean;
  shortTargetType?: string | undefined;
  shortHasArraySubscripts: boolean;
  startOffset: number;
  endOffset: number;
  headerEndOffset: number;
  endKeywordOffset: number;
  nameStart: number;
  nameEnd: number;
  components: ParsedComponentInfo[];
  equations: ParsedEquationRecord[];
  initialSectionSpans: Array<{ start: number; end: number }>;
  equationSectionSpans: Array<{ start: number; end: number; inInitial: boolean }>;
  annotations: ParsedAnnotationRecord[];
  externalClauses: ParsedExternalClause[];
  nestedClasses: ParsedClassRecord[];
  extendsTypes: string[];
  hasEqualityConstraintFn: boolean;
  hasConnectionsOperator: boolean;
  hasSyntaxError: boolean;
}

const MODELICA_KEYWORDS = new Set([
  "algorithm",
  "and",
  "annotation",
  "block",
  "break",
  "class",
  "connect",
  "connector",
  "constant",
  "constrainedby",
  "der",
  "discrete",
  "each",
  "else",
  "elseif",
  "elsewhen",
  "encapsulated",
  "end",
  "enumeration",
  "equation",
  "expandable",
  "extends",
  "external",
  "false",
  "final",
  "flow",
  "for",
  "function",
  "if",
  "import",
  "impure",
  "in",
  "initial",
  "inner",
  "input",
  "loop",
  "model",
  "noEvent",
  "not",
  "operator",
  "or",
  "outer",
  "output",
  "package",
  "parameter",
  "partial",
  "protected",
  "public",
  "pure",
  "record",
  "redeclare",
  "replaceable",
  "return",
  "smooth",
  "stream",
  "then",
  "true",
  "type",
  "when",
  "while",
  "within",
]);

const ARRAY_CONSTRUCTOR_FNS = new Set([
  "fill",
  "zeros",
  "ones",
  "identity",
  "diagonal",
  "linspace",
  "cat",
  "array",
  "vector",
  "matrix",
  "transpose",
  "symmetric",
  "cross",
  "outerProduct",
  "subMatrix",
]);

const STANDARD_C_MATH_FNS = new Set([
  "sin",
  "cos",
  "tan",
  "asin",
  "acos",
  "atan",
  "atan2",
  "sinh",
  "cosh",
  "tanh",
  "exp",
  "log",
  "log10",
  "sqrt",
  "abs",
  "fabs",
  "pow",
  "ceil",
  "floor",
  "fmod",
]);

const STANDARD_SI_TYPE_UNITS: Record<string, string> = {
  Voltage: "V",
  ElectricPotential: "V",
  Current: "A",
  ElectricCurrent: "A",
  Resistance: "Ohm",
  Conductance: "S",
  Capacitance: "F",
  Inductance: "H",
  ElectricCharge: "C",
  MagneticFlux: "Wb",
  MagneticFluxDensity: "T",
  Time: "s",
  Duration: "s",
  Length: "m",
  Position: "m",
  Distance: "m",
  Diameter: "m",
  Radius: "m",
  Thickness: "m",
  Height: "m",
  Width: "m",
  Area: "m2",
  Volume: "m3",
  Velocity: "m/s",
  Speed: "m/s",
  Acceleration: "m/s2",
  Mass: "kg",
  Density: "kg/m3",
  Force: "N",
  Torque: "N.m",
  Pressure: "Pa",
  AbsolutePressure: "Pa",
  PressureDifference: "Pa",
  Power: "W",
  HeatFlowRate: "W",
  Energy: "J",
  Work: "J",
  Heat: "J",
  Temperature: "K",
  AbsoluteTemperature: "K",
  TemperatureDifference: "K",
  CelsiusTemperature: "K",
  Angle: "rad",
  AngularVelocity: "rad/s",
  AngularAcceleration: "rad/s2",
  Frequency: "Hz",
  MassFlowRate: "kg/s",
  VolumeFlowRate: "m3/s",
};

function offsetToRange(lineStarts: number[], startOffset: number, endOffset: number): Range {
  const s = Math.max(0, startOffset);
  const e = Math.max(s, endOffset);
  const sp = offsetToPosition(lineStarts, s);
  const ep = offsetToPosition(lineStarts, e);
  return {
    startIndex: s,
    endIndex: e,
    startPosition: { row: sp.line, column: sp.character },
    endPosition: { row: ep.line, column: ep.character },
  };
}

function tryParseModelicaCst(source: string): PedanticCstNode | null {
  const parser = UnifiedWorkspace.getGlobalParser(".mo") as
    { parse?: (src: string) => { rootNode?: PedanticCstNode } | null | undefined } | undefined;
  if (!parser || typeof parser.parse !== "function") return null;
  try {
    return parser.parse(source)?.rootNode ?? null;
  } catch {
    return null;
  }
}

function getCstChildren(node: PedanticCstNode): PedanticCstNode[] {
  if (Array.isArray(node.children)) return [...node.children];
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: PedanticCstNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const ch = node.child(i);
      if (ch) out.push(ch);
    }
    return out;
  }
  return [];
}

function cstNodeHasError(node: PedanticCstNode | null | undefined): boolean {
  if (!node) return false;
  if (node.isError || node.isMissing || node.type === "ERROR") return true;
  if (typeof node.hasError === "function") {
    try {
      if (node.hasError()) return true;
    } catch {
      // Ignore proxy call error
    }
  } else if (node.hasError === true) {
    return true;
  }
  for (const ch of getCstChildren(node)) {
    if (cstNodeHasError(ch)) return true;
  }
  return false;
}

function collectClassCstNodes(root: PedanticCstNode | null | undefined): PedanticCstNode[] {
  if (!root) return [];
  const out: PedanticCstNode[] = [];
  const walk = (n: PedanticCstNode): void => {
    if (n.type === "class_definition") out.push(n);
    for (const ch of getCstChildren(n)) walk(ch);
  };
  walk(root);
  return out;
}

function isWordChar(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) || (code >= 48 && code <= 57) || code === 95;
}

function skipWs(masked: string, pos: number, endLimit: number): number {
  let i = pos;
  while (i < endLimit && masked.charCodeAt(i) <= 32) i++;
  return i;
}

function trimSpan(masked: string, start: number, end: number): { start: number; end: number } {
  let s = start;
  let e = end;
  while (s < e && masked.charCodeAt(s) <= 32) s++;
  while (e > s && masked.charCodeAt(e - 1) <= 32) e--;
  return { start: s, end: e };
}

function findTopLevelChar(masked: string, start: number, end: number, targetCh: string): number {
  let depth = 0;
  for (let i = start; i < end; i++) {
    const ch = masked[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
    } else if (ch === targetCh && depth === 0) {
      return i;
    }
  }
  return -1;
}

function splitTopLevelSpans(
  masked: string,
  start: number,
  end: number,
  sep: string = ",",
): Array<{ start: number; end: number }> {
  const parts: Array<{ start: number; end: number }> = [];
  let depth = 0;
  let curStart = start;
  for (let i = start; i < end; i++) {
    const ch = masked[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
    } else if (ch === sep && depth === 0) {
      const trimmed = trimSpan(masked, curStart, i);
      if (trimmed.end > trimmed.start) parts.push(trimmed);
      curStart = i + 1;
    }
  }
  const last = trimSpan(masked, curStart, end);
  if (last.end > last.start) parts.push(last);
  return parts;
}

function findMatchingWord(masked: string, word: string, from: number, endLimit: number): number {
  let pos = from;
  while (pos <= endLimit - word.length) {
    const idx = masked.indexOf(word, pos);
    if (idx < 0 || idx + word.length > endLimit) return -1;
    const prevOk = idx === 0 || !isWordChar(masked.charCodeAt(idx - 1));
    const after = idx + word.length;
    const nextOk = after >= masked.length || !isWordChar(masked.charCodeAt(after));
    if (prevOk && nextOk) return idx;
    pos = idx + 1;
  }
  return -1;
}

function unquoteStringLiteral(raw: string): string {
  const t = raw.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return t;
}

function countArrayRank(subscriptsRaw: string): number {
  const inner = subscriptsRaw.trim();
  if (!inner.startsWith("[") || !inner.endsWith("]")) return 0;
  let depth = 0;
  let commas = 0;
  for (let i = 1; i < inner.length - 1; i++) {
    const ch = inner[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
    } else if (ch === "," && depth === 0) {
      commas++;
    }
  }
  return commas + 1;
}

/**
 * Parses top-level arguments inside a `(...)` modification or annotation list.
 */
function parseTopLevelModArgs(
  source: string,
  masked: string,
  openParen: number,
  closeParen: number,
): ParsedAnnotationArg[] {
  const out: ParsedAnnotationArg[] = [];
  if (openParen < 0 || closeParen <= openParen) return out;
  const spans = splitTopLevelSpans(masked, openParen + 1, closeParen, ",");

  for (const sp of spans) {
    const raw = source.slice(sp.start, sp.end);
    const mStr = masked.slice(sp.start, sp.end);

    // Strip leading modifiers (`each`, `final`, `redeclare`, `replaceable`) to get arg name
    let relCursor = 0;
    while (relCursor < mStr.length) {
      const m = /^\s*(each|final|redeclare|replaceable)\b/.exec(mStr.slice(relCursor));
      if (!m) break;
      relCursor += m[0].length;
    }
    const nameMatch = /^\s*([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/.exec(mStr.slice(relCursor));
    if (!nameMatch) continue;
    const nameRelStart = relCursor + nameMatch[0].indexOf(nameMatch[1]!);
    const nameStart = sp.start + nameRelStart;
    const nameEnd = nameStart + nameMatch[1]!.length;
    const name = source.slice(nameStart, nameEnd);

    let afterName = nameEnd;
    afterName = skipWs(masked, afterName, sp.end);
    let innerArgsText = "";
    let innerStart = -1;
    let innerEnd = -1;
    if (afterName < sp.end && masked[afterName] === "(") {
      const cParen = findBalancedClose(masked, afterName, sp.end);
      if (cParen !== -1) {
        innerStart = afterName;
        innerEnd = cParen;
        innerArgsText = source.slice(afterName + 1, cParen);
        afterName = skipWs(masked, cParen + 1, sp.end);
      }
    }

    let valueText = "";
    let valueStart = -1;
    let valueEnd = -1;
    if (afterName < sp.end && masked[afterName] === "=") {
      const valTrim = trimSpan(masked, afterName + 1, sp.end);
      // Strip trailing description string if any outside parens/braces
      valueStart = valTrim.start;
      valueEnd = valTrim.end;
      if (valueEnd > valueStart && masked[valueEnd - 1] === '"') {
        const lastOpenQ = masked.lastIndexOf('"', valueEnd - 2);
        if (lastOpenQ > valueStart) {
          const beforeQ = masked.slice(valueStart, lastOpenQ).trimEnd();
          if (beforeQ.length > 0 && !beforeQ.endsWith("=") && !beforeQ.endsWith("(") && !beforeQ.endsWith(",")) {
            const reTrim = trimSpan(masked, valueStart, lastOpenQ);
            valueEnd = reTrim.end;
          }
        }
      }
      valueText = source.slice(valueStart, valueEnd);
    } else if (innerStart >= 0 && innerEnd > innerStart) {
      valueStart = innerStart;
      valueEnd = innerEnd + 1;
      valueText = source.slice(valueStart, valueEnd);
    }

    void raw;
    out.push({
      name,
      nameStart,
      nameEnd,
      valueText,
      valueStart,
      valueEnd,
      innerArgsText,
      innerStart,
      innerEnd,
      startOffset: sp.start,
      endOffset: sp.end,
    });
  }
  return out;
}

/**
 * Extracts classes (including nested classes and short classes) and their components/equations/annotations.
 */
function parseModelicaDocumentClasses(
  source: string,
  masked: string,
  cstRoot: PedanticCstNode | null,
): ParsedClassRecord[] {
  const classCsts = collectClassCstNodes(cstRoot);

  interface Tok {
    kind: "word" | "string" | "qident" | "punct";
    text: string;
    start: number;
    end: number;
  }

  const tokens: Tok[] = [];
  for (let i = 0; i < masked.length;) {
    const ch = masked[i]!;
    if (ch <= " ") {
      i++;
      continue;
    }
    if (isWordChar(masked.charCodeAt(i))) {
      const s = i;
      i++;
      while (i < masked.length && isWordChar(masked.charCodeAt(i))) i++;
      tokens.push({ kind: "word", text: source.slice(s, i), start: s, end: i });
      continue;
    }
    if (ch === '"') {
      const s = i;
      i++;
      while (i < masked.length && masked[i] !== '"') i++;
      if (i < masked.length) i++;
      tokens.push({ kind: "string", text: source.slice(s, i), start: s, end: i });
      continue;
    }
    if (ch === "'") {
      // Quoted identifier vs transpose
      const prev = i > 0 ? masked.charCodeAt(i - 1) : 32;
      const isTransp = isWordChar(prev) || prev === 41 || prev === 93;
      if (!isTransp) {
        const s = i;
        i++;
        while (i < masked.length && masked[i] !== "'" && masked[i] !== "\n") i++;
        if (i < masked.length && masked[i] === "'") {
          i++;
          tokens.push({ kind: "qident", text: source.slice(s, i), start: s, end: i });
          continue;
        }
      }
      tokens.push({ kind: "punct", text: "'", start: i, end: i + 1 });
      i++;
      continue;
    }
    tokens.push({ kind: "punct", text: ch, start: i, end: i + 1 });
    i++;
  }

  const CLASS_KWS = new Set(["model", "class", "block", "connector", "record", "package", "type", "function"]);
  const PREFIX_KWS = new Set([
    "encapsulated",
    "partial",
    "expandable",
    "pure",
    "impure",
    "replaceable",
    "redeclare",
    "final",
    "inner",
    "outer",
  ]);
  const CTRL_END = new Set(["if", "for", "while", "when"]);

  interface OpenFrame {
    kind: string;
    name: string;
    qualifiedName: string;
    isPartial: boolean;
    isExpandable: boolean;
    isReplaceable: boolean;
    startOffset: number;
    headerEndOffset: number;
    nameStart: number;
    nameEnd: number;
    nestedClasses: ParsedClassRecord[];
  }

  const stack: OpenFrame[] = [];
  const topClasses: ParsedClassRecord[] = [];
  const allClassesFlat: ParsedClassRecord[] = [];
  let parenDepth = 0;

  const findClassCstForRange = (start: number, end: number): PedanticCstNode | undefined => {
    for (const c of classCsts) {
      const cs = c.startIndex ?? c.startOffset ?? -1;
      const ce = c.endIndex ?? c.endOffset ?? -1;
      if (Math.abs(cs - start) <= 2 && Math.abs(ce - end) <= 4) return c;
    }
    return undefined;
  };

  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok.kind === "punct") {
      if (tok.text === "(" || tok.text === "{" || tok.text === "[") parenDepth++;
      else if ((tok.text === ")" || tok.text === "}" || tok.text === "]") && parenDepth > 0) parenDepth--;
      idx++;
      continue;
    }

    if (tok.kind === "word" && tok.text === "end") {
      const nxt = tokens[idx + 1];
      if (nxt && nxt.kind === "word" && CTRL_END.has(nxt.text)) {
        idx += 2;
        continue;
      }
      if (stack.length > 0 && nxt && (nxt.kind === "word" || nxt.kind === "qident")) {
        let matchIdx = -1;
        for (let s = stack.length - 1; s >= 0; s--) {
          if (stack[s]!.name === nxt.text) {
            matchIdx = s;
            break;
          }
        }
        if (matchIdx >= 0) {
          parenDepth = 0;
          while (stack.length > matchIdx) {
            const popped = stack.pop()!;
            let endStmtEnd = nxt.end;
            let cursor = idx + 2;
            if (tokens[cursor]?.text === ";") {
              endStmtEnd = tokens[cursor]!.end;
              cursor++;
            }
            const cstNode = findClassCstForRange(popped.startOffset, endStmtEnd);
            const rec: ParsedClassRecord = {
              kind: popped.kind,
              name: popped.name,
              qualifiedName: popped.qualifiedName,
              isPartial: popped.isPartial,
              isExpandable: popped.isExpandable,
              isReplaceable: popped.isReplaceable,
              isShortClass: false,
              shortHasArraySubscripts: false,
              startOffset: popped.startOffset,
              endOffset: endStmtEnd,
              headerEndOffset: popped.headerEndOffset,
              endKeywordOffset: tok.start,
              nameStart: popped.nameStart,
              nameEnd: popped.nameEnd,
              components: [],
              equations: [],
              initialSectionSpans: [],
              equationSectionSpans: [],
              annotations: [],
              externalClauses: [],
              nestedClasses: popped.nestedClasses,
              extendsTypes: [],
              hasEqualityConstraintFn: popped.nestedClasses.some(
                (nc) => nc.kind === "function" && nc.name === "equalityConstraint",
              ),
              hasConnectionsOperator: false,
              hasSyntaxError: cstNode ? cstNodeHasError(cstNode) : false,
            };
            allClassesFlat.push(rec);
            if (stack.length > 0) {
              stack[stack.length - 1]!.nestedClasses.push(rec);
            } else {
              topClasses.push(rec);
            }
            idx = cursor;
          }
          continue;
        }
      }
    }

    if (tok.kind === "word" && parenDepth === 0) {
      let kwIdx = idx;
      let isClassStart = false;
      let kindStr = tok.text;
      if (CLASS_KWS.has(tok.text)) {
        isClassStart = true;
      } else if (tok.text === "operator") {
        const nxt = tokens[idx + 1];
        if (nxt?.kind === "word" && (nxt.text === "record" || nxt.text === "function")) {
          kwIdx = idx + 1;
          kindStr = nxt.text;
          isClassStart = true;
        } else if (nxt && (nxt.kind === "word" || nxt.kind === "qident")) {
          kindStr = "operator";
          isClassStart = true;
        }
      }

      const nameTok = tokens[kwIdx + 1];
      const isExtSpec = nameTok?.kind === "word" && nameTok.text === "extends";
      const actualNameTok = isExtSpec ? tokens[kwIdx + 2] : nameTok;

      if (
        isClassStart &&
        actualNameTok &&
        (actualNameTok.kind === "word" || actualNameTok.kind === "qident") &&
        !MODELICA_KEYWORDS.has(actualNameTok.text)
      ) {
        let headerStartIdx = idx;
        let isPartial = false;
        let isExpandable = false;
        let isReplaceable = false;
        while (
          headerStartIdx > 0 &&
          tokens[headerStartIdx - 1]?.kind === "word" &&
          PREFIX_KWS.has(tokens[headerStartIdx - 1]!.text)
        ) {
          headerStartIdx--;
          const pTxt = tokens[headerStartIdx]!.text;
          if (pTxt === "partial") isPartial = true;
          if (pTxt === "expandable") isExpandable = true;
          if (pTxt === "replaceable") isReplaceable = true;
        }

        const afterNameTok = tokens[isExtSpec ? kwIdx + 3 : kwIdx + 2];
        const parentQ = stack.length > 0 ? stack[stack.length - 1]!.qualifiedName : "";
        const qualName = parentQ ? `${parentQ}.${actualNameTok.text}` : actualNameTok.text;

        if (afterNameTok?.text === "=") {
          // Short class specifier: `type V = Real(unit="V");`
          let semiIdx = isExtSpec ? kwIdx + 3 : kwIdx + 2;
          let d = 0;
          while (semiIdx < tokens.length) {
            const t = tokens[semiIdx]!;
            if (t.text === "(" || t.text === "{" || t.text === "[") d++;
            else if ((t.text === ")" || t.text === "}" || t.text === "]") && d > 0) d--;
            else if (t.text === ";" && d === 0) break;
            semiIdx++;
          }
          const endOff = semiIdx < tokens.length ? tokens[semiIdx]!.end : tokens[tokens.length - 1]!.end;
          const stmtMasked = masked.slice(afterNameTok.end, endOff);
          const targetM =
            /^\s*(?:flow|stream|discrete|parameter|constant|input|output)?\s*\.?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/.exec(
              stmtMasked,
            );
          const hasSub = /\[[^\]]+\]/.test(stmtMasked.split("(")[0] ?? "");
          const cstNode = findClassCstForRange(tokens[headerStartIdx]!.start, endOff);
          const shortRec: ParsedClassRecord = {
            kind: kindStr,
            name: actualNameTok.text,
            qualifiedName: qualName,
            isPartial,
            isExpandable,
            isReplaceable,
            isShortClass: true,
            shortTargetType: targetM?.[1],
            shortHasArraySubscripts: hasSub,
            startOffset: tokens[headerStartIdx]!.start,
            endOffset: endOff,
            headerEndOffset: actualNameTok.end,
            endKeywordOffset: endOff,
            nameStart: actualNameTok.start,
            nameEnd: actualNameTok.end,
            components: [],
            equations: [],
            initialSectionSpans: [],
            equationSectionSpans: [],
            annotations: [],
            externalClauses: [],
            nestedClasses: [],
            extendsTypes: [],
            hasEqualityConstraintFn: false,
            hasConnectionsOperator: false,
            hasSyntaxError: cstNode ? cstNodeHasError(cstNode) : false,
          };
          // Extract annotation on short class if present
          const annIdx = findMatchingWord(masked, "annotation", afterNameTok.end, endOff);
          if (annIdx >= 0) {
            const openP = skipWs(masked, annIdx + 10, endOff);
            if (openP < endOff && masked[openP] === "(") {
              const closeP = findBalancedClose(masked, openP, endOff);
              if (closeP !== -1) {
                shortRec.annotations.push({
                  startOffset: annIdx,
                  endOffset: closeP + 1,
                  openParen: openP,
                  closeParen: closeP,
                  ownerKind: "class",
                  ownerIsReplaceable: isReplaceable,
                  ownerIsParameter: false,
                });
              }
            }
          }
          allClassesFlat.push(shortRec);
          if (stack.length > 0) {
            stack[stack.length - 1]!.nestedClasses.push(shortRec);
          } else {
            topClasses.push(shortRec);
          }
          idx = semiIdx + 1;
          continue;
        }

        // Long class specifier
        let hdrEndIdx = isExtSpec ? kwIdx + 2 : kwIdx + 1;
        if (tokens[hdrEndIdx + 1]?.text === "(") {
          const cOff = findBalancedClose(masked, tokens[hdrEndIdx + 1]!.start);
          if (cOff !== -1) {
            while (hdrEndIdx + 1 < tokens.length && tokens[hdrEndIdx + 1]!.end <= cOff + 1) hdrEndIdx++;
          }
        }
        while (tokens[hdrEndIdx + 1]?.kind === "string") {
          hdrEndIdx++;
          if (tokens[hdrEndIdx + 1]?.text === "+" && tokens[hdrEndIdx + 2]?.kind === "string") {
            hdrEndIdx++;
          } else {
            break;
          }
        }
        stack.push({
          kind: kindStr,
          name: actualNameTok.text,
          qualifiedName: qualName,
          isPartial,
          isExpandable,
          isReplaceable,
          startOffset: tokens[headerStartIdx]!.start,
          headerEndOffset: tokens[hdrEndIdx]!.end,
          nameStart: actualNameTok.start,
          nameEnd: actualNameTok.end,
          nestedClasses: [],
        });
        idx = hdrEndIdx + 1;
        continue;
      }
    }

    idx++;
  }

  // Populate body contents for every long class (skipping nested class ranges)
  for (const cls of allClassesFlat) {
    if (!cls.isShortClass) {
      populateClassBody(source, masked, cls);
    }
  }

  return topClasses;
}

function resolveUnitFromSpec(unitStr: string | null, typeName: string): { unit: SIUnit | null; label: string | null } {
  if (unitStr !== null) {
    const trimmed = unitStr.trim();
    if (trimmed.length > 0) {
      const parsed = SI_UNITS[trimmed] ?? parseUnit(trimmed);
      if (parsed) return { unit: parsed, label: trimmed };
    }
  }
  const simpleType = typeName.split(".").pop() ?? typeName;
  const mappedUnit = STANDARD_SI_TYPE_UNITS[simpleType];
  if (mappedUnit) {
    const parsed = SI_UNITS[mappedUnit] ?? parseUnit(mappedUnit);
    if (parsed) return { unit: parsed, label: mappedUnit };
  }
  return { unit: null, label: null };
}

function populateClassBody(source: string, masked: string, cls: ParsedClassRecord): void {
  const bodyStart = cls.headerEndOffset;
  const bodyEnd = cls.endKeywordOffset;
  if (bodyEnd <= bodyStart) return;

  const nestedSpans = cls.nestedClasses
    .map((nc) => ({ start: nc.startOffset, end: nc.endOffset }))
    .sort((a, b) => a.start - b.start);

  const skipNestedAt = (pos: number): number => {
    for (const sp of nestedSpans) {
      if (pos >= sp.start && pos < sp.end) return sp.end;
    }
    return pos;
  };

  // Detect `Connections.branch|root|potentialRoot` anywhere in own class body (skipping nested classes)
  let bodyOwnText = "";
  let cursor = bodyStart;
  for (const sp of nestedSpans) {
    if (sp.start > cursor) bodyOwnText += masked.slice(cursor, sp.start) + " ";
    cursor = Math.max(cursor, sp.end);
  }
  if (cursor < bodyEnd) bodyOwnText += masked.slice(cursor, bodyEnd);
  cls.hasConnectionsOperator = /\bConnections\s*\.\s*(branch|root|potentialRoot)\b/.test(bodyOwnText);

  type SecMode =
    "public" | "protected" | "initial_equation" | "equation" | "initial_algorithm" | "algorithm" | "external";
  let mode: SecMode = "public";
  let curSecStart = bodyStart;
  let pos = bodyStart;

  const closeSection = (endOff: number): void => {
    if (endOff <= curSecStart) return;
    if (mode === "initial_equation" || mode === "initial_algorithm") {
      cls.initialSectionSpans.push({ start: curSecStart, end: endOff });
    }
    if (mode === "equation" || mode === "initial_equation") {
      cls.equationSectionSpans.push({ start: curSecStart, end: endOff, inInitial: mode === "initial_equation" });
    }
  };

  const readWordAt = (p: number): { word: string; end: number } | null => {
    if (p >= bodyEnd || !isWordChar(masked.charCodeAt(p))) return null;
    let j = p + 1;
    while (j < bodyEnd && isWordChar(masked.charCodeAt(j))) j++;
    return { word: source.slice(p, j), end: j };
  };

  while (pos < bodyEnd) {
    pos = skipWs(masked, pos, bodyEnd);
    if (pos >= bodyEnd) break;
    const afterNested = skipNestedAt(pos);
    if (afterNested !== pos) {
      pos = afterNested;
      continue;
    }

    const w = readWordAt(pos);
    if (w) {
      // Section header checks
      if (w.word === "public" || w.word === "protected") {
        closeSection(pos);
        mode = w.word;
        curSecStart = w.end;
        pos = w.end;
        continue;
      }
      if (w.word === "initial") {
        const nextPos = skipWs(masked, w.end, bodyEnd);
        const w2 = readWordAt(nextPos);
        if (w2 && (w2.word === "equation" || w2.word === "algorithm")) {
          closeSection(pos);
          mode = w2.word === "equation" ? "initial_equation" : "initial_algorithm";
          curSecStart = w2.end;
          pos = w2.end;
          continue;
        }
      }
      if (w.word === "equation" || w.word === "algorithm") {
        closeSection(pos);
        mode = w.word;
        curSecStart = w.end;
        pos = w.end;
        continue;
      }
      if (w.word === "external") {
        closeSection(pos);
        mode = "external";
        const semi = findTopLevelChar(masked, pos, bodyEnd, ";");
        const extEnd = semi >= 0 ? semi + 1 : bodyEnd;
        parseExternalStatement(source, masked, pos, extEnd, cls);
        curSecStart = extEnd;
        pos = extEnd;
        continue;
      }
    }

    // Find end of current statement/element (respecting block constructs in equation/algorithm sections)
    const stmtStart = pos;
    let stmtEnd = bodyEnd;

    if (
      (mode === "equation" || mode === "initial_equation" || mode === "algorithm" || mode === "initial_algorithm") &&
      w &&
      (w.word === "if" || w.word === "for" || w.word === "while" || w.word === "when")
    ) {
      const kw = w.word;
      let blockDepth = 1;
      let scan = w.end;
      while (scan < bodyEnd && blockDepth > 0) {
        const sSkip = skipNestedAt(scan);
        if (sSkip !== scan) {
          scan = sSkip;
          continue;
        }
        if (isWordChar(masked.charCodeAt(scan))) {
          const sw = readWordAt(scan)!;
          if (sw.word === "end") {
            const afterEnd = skipWs(masked, sw.end, bodyEnd);
            const ew = readWordAt(afterEnd);
            if (ew && ew.word === kw) {
              blockDepth--;
              scan = ew.end;
              if (blockDepth === 0) {
                const afterEndKw = skipWs(masked, scan, bodyEnd);
                if (masked[afterEndKw] === ";") stmtEnd = afterEndKw + 1;
                else stmtEnd = scan;
                break;
              }
              continue;
            }
          } else if (sw.word === kw) {
            blockDepth++;
          }
          scan = sw.end;
          continue;
        }
        scan++;
      }
    } else {
      let depth = 0;
      let scan = pos;
      while (scan < bodyEnd) {
        const sSkip = skipNestedAt(scan);
        if (sSkip !== scan) {
          scan = sSkip;
          continue;
        }
        const c = masked[scan]!;
        if (c === "(" || c === "[" || c === "{") depth++;
        else if (c === ")" || c === "]" || c === "}") {
          if (depth > 0) depth--;
        } else if (c === ";" && depth === 0) {
          stmtEnd = scan + 1;
          break;
        } else if (
          depth === 0 &&
          scan > stmtStart &&
          isWordChar(masked.charCodeAt(scan)) &&
          !isWordChar(masked.charCodeAt(scan - 1))
        ) {
          const sw = readWordAt(scan)!;
          if (
            sw.word === "public" ||
            sw.word === "protected" ||
            sw.word === "equation" ||
            sw.word === "algorithm" ||
            sw.word === "external" ||
            sw.word === "initial"
          ) {
            stmtEnd = scan;
            break;
          }
          scan = sw.end;
          continue;
        }
        scan++;
      }
    }

    if (stmtEnd <= stmtStart) {
      pos = stmtStart + 1;
      continue;
    }

    if (mode === "public" || mode === "protected") {
      parseElementStatement(source, masked, stmtStart, stmtEnd, cls);
    } else if (mode === "equation" || mode === "initial_equation") {
      parseEquationStatement(source, masked, stmtStart, stmtEnd, mode === "initial_equation", false, cls);
    }

    pos = stmtEnd;
  }

  closeSection(bodyEnd);
}

function parseExternalStatement(
  source: string,
  masked: string,
  start: number,
  end: number,
  cls: ParsedClassRecord,
): void {
  let cursor = skipWs(masked, start + 8, end); // skip "external"
  let language = "C";
  if (cursor < end && masked[cursor] === '"') {
    const closeQ = masked.indexOf('"', cursor + 1);
    if (closeQ > cursor && closeQ < end) {
      language = unquoteStringLiteral(source.slice(cursor, closeQ + 1));
      cursor = skipWs(masked, closeQ + 1, end);
    }
  }

  // Optional annotation inside external clause
  const annIdx = findMatchingWord(masked, "annotation", cursor, end);
  let callEnd = annIdx >= 0 ? annIdx : end;
  if (annIdx >= 0) {
    const openP = skipWs(masked, annIdx + 10, end);
    if (openP < end && masked[openP] === "(") {
      const closeP = findBalancedClose(masked, openP, end);
      if (closeP !== -1) {
        cls.annotations.push({
          startOffset: annIdx,
          endOffset: closeP + 1,
          openParen: openP,
          closeParen: closeP,
          ownerKind: "external",
          ownerIsReplaceable: false,
          ownerIsParameter: false,
        });
      }
    }
  }
  if (callEnd > cursor && masked[callEnd - 1] === ";") callEnd--;

  const callSliceM = masked.slice(cursor, callEnd);
  const callSliceS = source.slice(cursor, callEnd);
  const openParenRel = callSliceM.indexOf("(");
  if (openParenRel >= 0) {
    const closeParenRel = findBalancedClose(callSliceM, openParenRel);
    if (closeParenRel > openParenRel) {
      const head = callSliceS.slice(0, openParenRel).trim();
      const argsRaw = callSliceS.slice(openParenRel + 1, closeParenRel);
      const argsMasked = callSliceM.slice(openParenRel + 1, closeParenRel);
      const argSpans = splitTopLevelSpans(argsMasked, 0, argsMasked.length, ",");
      const args = argSpans.map((sp) => argsRaw.slice(sp.start, sp.end).trim());

      let retVar: string | undefined;
      let cName = head;
      const eqIdx = head.indexOf("=");
      if (eqIdx >= 0) {
        retVar = head.slice(0, eqIdx).trim();
        cName = head.slice(eqIdx + 1).trim();
      }
      if (cName) {
        cls.externalClauses.push({
          startOffset: start,
          endOffset: end,
          language,
          retVar,
          cName,
          args,
        });
      }
    }
  }
}

function parseElementStatement(
  source: string,
  masked: string,
  start: number,
  end: number,
  cls: ParsedClassRecord,
): void {
  const mTrim = trimSpan(masked, start, end);
  if (mTrim.end <= mTrim.start) return;
  let cursor = mTrim.start;
  let limit = mTrim.end;
  if (masked[limit - 1] === ";") limit--;

  const firstWordM = /^([A-Za-z_]\w*)\b/.exec(masked.slice(cursor, limit));
  if (!firstWordM) return;
  const fw = firstWordM[1]!;

  if (fw === "import") return;

  if (fw === "annotation") {
    const openP = skipWs(masked, cursor + 10, limit);
    if (openP < limit && masked[openP] === "(") {
      const closeP = findBalancedClose(masked, openP, limit);
      if (closeP !== -1) {
        cls.annotations.push({
          startOffset: cursor,
          endOffset: closeP + 1,
          openParen: openP,
          closeParen: closeP,
          ownerKind: "class",
          ownerIsReplaceable: false,
          ownerIsParameter: false,
        });
      }
    }
    return;
  }

  if (fw === "extends") {
    cursor = skipWs(masked, cursor + 7, limit);
    const typeM = /^\.?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/.exec(masked.slice(cursor, limit));
    if (typeM) {
      cls.extendsTypes.push(typeM[1]!);
      cursor += typeM[0].length;
    }
    cursor = skipWs(masked, cursor, limit);
    if (cursor < limit && masked[cursor] === "(") {
      const closeP = findBalancedClose(masked, cursor, limit);
      if (closeP !== -1) cursor = skipWs(masked, closeP + 1, limit);
    }
    if (cursor < limit && masked[cursor] === '"') {
      const closeQ = masked.indexOf('"', cursor + 1);
      if (closeQ >= 0) cursor = skipWs(masked, closeQ + 1, limit);
    }
    const annIdx = findMatchingWord(masked, "annotation", cursor, limit);
    if (annIdx >= 0) {
      const openP = skipWs(masked, annIdx + 10, limit);
      if (openP < limit && masked[openP] === "(") {
        const closeP = findBalancedClose(masked, openP, limit);
        if (closeP !== -1) {
          cls.annotations.push({
            startOffset: annIdx,
            endOffset: closeP + 1,
            openParen: openP,
            closeParen: closeP,
            ownerKind: "extends",
            ownerIsReplaceable: false,
            ownerIsParameter: false,
          });
        }
      }
    }
    return;
  }

  // Parse component_clause: [redeclare] [final] [inner] [outer] [replaceable] [flow|stream] [discrete|parameter|constant] [input|output] type_specifier [array_subscripts] component_list [constraining_clause]
  let isFinal = false;
  let isReplaceable = false;
  let isParameter = false;
  let isConstant = false;
  let isDiscrete = false;
  let isInput = false;
  let isOutput = false;

  const ELEM_PFX = new Set([
    "redeclare",
    "final",
    "inner",
    "outer",
    "replaceable",
    "flow",
    "stream",
    "discrete",
    "parameter",
    "constant",
    "input",
    "output",
  ]);

  while (cursor < limit) {
    cursor = skipWs(masked, cursor, limit);
    const wm = /^([A-Za-z_]\w*)\b/.exec(masked.slice(cursor, limit));
    if (!wm || !ELEM_PFX.has(wm[1]!)) break;
    const p = wm[1]!;
    if (p === "final") isFinal = true;
    else if (p === "replaceable") isReplaceable = true;
    else if (p === "parameter") isParameter = true;
    else if (p === "constant") isConstant = true;
    else if (p === "discrete") isDiscrete = true;
    else if (p === "input") isInput = true;
    else if (p === "output") isOutput = true;
    cursor += wm[0].length;
  }

  cursor = skipWs(masked, cursor, limit);
  const typeMatch = /^\.?([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)/.exec(source.slice(cursor, limit));
  if (!typeMatch) return;
  const typeName = typeMatch[1]!;
  cursor += typeMatch[0].length;
  cursor = skipWs(masked, cursor, limit);

  let clauseRank = 0;
  if (cursor < limit && masked[cursor] === "[") {
    const closeBr = findBalancedClose(masked, cursor, limit);
    if (closeBr !== -1) {
      clauseRank = countArrayRank(source.slice(cursor, closeBr + 1));
      cursor = skipWs(masked, closeBr + 1, limit);
    }
  }

  // Exclude trailing `constrainedby ...` if present at top level
  const constByIdx = findMatchingWord(masked, "constrainedby", cursor, limit);
  const declListEnd = constByIdx >= 0 ? constByIdx : limit;

  const declSpans = splitTopLevelSpans(masked, cursor, declListEnd, ",");
  for (const dsp of declSpans) {
    let dCur = skipWs(masked, dsp.start, dsp.end);
    const idM = /^([A-Za-z_]\w*|'[^']*')/.exec(source.slice(dCur, dsp.end));
    if (!idM) continue;
    const compName = idM[1]!;
    const nameStart = dCur;
    const nameEnd = dCur + compName.length;
    dCur = skipWs(masked, nameEnd, dsp.end);

    let declRank = clauseRank;
    if (dCur < dsp.end && masked[dCur] === "[") {
      const closeBr = findBalancedClose(masked, dCur, dsp.end);
      if (closeBr !== -1) {
        declRank = Math.max(declRank, countArrayRank(source.slice(dCur, closeBr + 1)));
        dCur = skipWs(masked, closeBr + 1, dsp.end);
      }
    }

    let modStart = -1;
    let modEnd = -1;
    let modText = "";
    if (dCur < dsp.end && masked[dCur] === "(") {
      const closeP = findBalancedClose(masked, dCur, dsp.end);
      if (closeP !== -1) {
        modStart = dCur;
        modEnd = closeP;
        modText = source.slice(dCur + 1, closeP);
        dCur = skipWs(masked, closeP + 1, dsp.end);
      }
    }

    let bindingStart = -1;
    let bindingEnd = -1;
    let bindingText = "";
    if (dCur < dsp.end && (masked[dCur] === "=" || masked.slice(dCur, dCur + 2) === ":=")) {
      const afterEq = skipWs(masked, dCur + (masked[dCur] === ":" ? 2 : 1), dsp.end);
      let scan = afterEq;
      let bDepth = 0;
      while (scan < dsp.end) {
        const ch = masked[scan]!;
        if (ch === "(" || ch === "[" || ch === "{") bDepth++;
        else if ((ch === ")" || ch === "]" || ch === "}") && bDepth > 0) bDepth--;
        else if (bDepth === 0) {
          if (ch === '"') break;
          if (isWordChar(masked.charCodeAt(scan)) && (scan === afterEq || !isWordChar(masked.charCodeAt(scan - 1)))) {
            if (masked.startsWith("if", scan) && !isWordChar(masked.charCodeAt(scan + 2)) && scan > afterEq) {
              // Only stop if `if` is condition_attribute (after value, not `= if ... then ... else ...` expression!)
              // Check if there is a `then` before `dsp.end` at depth 0
              const hasThen = findMatchingWord(masked, "then", scan + 2, dsp.end) >= 0;
              if (!hasThen) break;
            }
            if (masked.startsWith("annotation", scan) && !isWordChar(masked.charCodeAt(scan + 10))) {
              break;
            }
          }
        }
        scan++;
      }
      const bTrim = trimSpan(masked, afterEq, scan);
      if (bTrim.end > bTrim.start) {
        bindingStart = bTrim.start;
        bindingEnd = bTrim.end;
        bindingText = source.slice(bindingStart, bindingEnd);
      }
      dCur = scan;
    }

    // Parse attributes from modText (unit, stateSelect, fixed)
    let unitStr: string | null = null;
    let stateSelect: string | null = null;
    let fixedAttr: "true" | "false" | null = null;
    if (modStart >= 0 && modEnd > modStart) {
      const modArgs = parseTopLevelModArgs(source, masked, modStart, modEnd);
      for (const ma of modArgs) {
        if (ma.name === "unit" && ma.valueText) {
          unitStr = unquoteStringLiteral(ma.valueText);
        } else if (ma.name === "stateSelect" && ma.valueText) {
          stateSelect = ma.valueText.trim();
        } else if (ma.name === "fixed" && (ma.valueText === "true" || ma.valueText === "false")) {
          fixedAttr = ma.valueText;
        }
      }
    }

    // Parse annotation on component
    let annStart = -1;
    let annEnd = -1;
    let evaluateAttr: "true" | "false" | null = null;
    const annIdx = findMatchingWord(masked, "annotation", dCur, dsp.end);
    if (annIdx >= 0) {
      const openP = skipWs(masked, annIdx + 10, dsp.end);
      if (openP < dsp.end && masked[openP] === "(") {
        const closeP = findBalancedClose(masked, openP, dsp.end);
        if (closeP !== -1) {
          annStart = annIdx;
          annEnd = closeP + 1;
          const annArgs = parseTopLevelModArgs(source, masked, openP, closeP);
          for (const aa of annArgs) {
            if (aa.name === "Evaluate" && (aa.valueText === "true" || aa.valueText === "false")) {
              evaluateAttr = aa.valueText;
            }
          }
        }
      }
    }

    const resolvedUnit = resolveUnitFromSpec(unitStr, typeName);
    const compInfo: ParsedComponentInfo = {
      name: compName,
      nameStart,
      nameEnd,
      typeName,
      isParameter,
      isConstant,
      isDiscrete,
      isInput,
      isOutput,
      isFinal,
      isReplaceable,
      isArray: declRank > 0,
      rank: declRank,
      modStart,
      modEnd,
      modText,
      bindingStart,
      bindingEnd,
      bindingText,
      annotationStart: annStart,
      annotationEnd: annEnd,
      declStart: dsp.start,
      declEnd: dsp.end,
      unit: resolvedUnit.unit,
      unitLabel: resolvedUnit.label,
      stateSelect,
      fixedAttr,
      evaluateAttr,
    };
    cls.components.push(compInfo);

    if (annStart >= 0 && annEnd > annStart) {
      const openP = skipWs(masked, annStart + 10, annEnd);
      const closeP = annEnd - 1;
      cls.annotations.push({
        startOffset: annStart,
        endOffset: annEnd,
        openParen: openP,
        closeParen: closeP,
        ownerKind: "component",
        ownerComp: compInfo,
        ownerIsReplaceable: isReplaceable,
        ownerIsParameter: isParameter,
      });
    }
  }
}

function parseEquationStatement(
  source: string,
  masked: string,
  start: number,
  end: number,
  inInitial: boolean,
  inWhen: boolean,
  cls: ParsedClassRecord,
): void {
  const tr = trimSpan(masked, start, end);
  if (tr.end <= tr.start) return;
  let limit = tr.end;
  if (masked[limit - 1] === ";") limit--;

  const firstW = /^([A-Za-z_]\w*)\b/.exec(masked.slice(tr.start, limit))?.[1];
  if (firstW === "annotation") {
    const openP = skipWs(masked, tr.start + 10, limit);
    if (openP < limit && masked[openP] === "(") {
      const closeP = findBalancedClose(masked, openP, limit);
      if (closeP !== -1) {
        cls.annotations.push({
          startOffset: tr.start,
          endOffset: closeP + 1,
          openParen: openP,
          closeParen: closeP,
          ownerKind: "equation",
          ownerIsReplaceable: false,
          ownerIsParameter: false,
        });
      }
    }
    return;
  }

  if (firstW === "when") {
    // Parse inner equations inside `when ... then ... [elsewhen ... then ...] end when`
    const thenPos = findMatchingWord(masked, "then", tr.start + 4, limit);
    if (thenPos >= 0) {
      // Record header condition for edge()/change() inspection
      cls.equations.push({
        kind: "when_eq",
        startOffset: tr.start,
        endOffset: thenPos,
        text: source.slice(tr.start, thenPos),
        inInitial,
        inWhen: true,
      });
      const endWhenPos = masked.lastIndexOf("when", limit);
      const bodyEnd = endWhenPos > thenPos ? endWhenPos - 4 : limit;
      const innerSpans = splitTopLevelSpans(masked, thenPos + 4, bodyEnd, ";");
      for (const isp of innerSpans) {
        parseEquationStatement(source, masked, isp.start, isp.end, inInitial, true, cls);
      }
    }
    return;
  }

  if (firstW === "for") {
    const loopPos = findMatchingWord(masked, "loop", tr.start + 3, limit);
    if (loopPos >= 0) {
      const endForPos = masked.lastIndexOf("for", limit);
      const bodyEnd = endForPos > loopPos ? endForPos - 4 : limit;
      const innerSpans = splitTopLevelSpans(masked, loopPos + 4, bodyEnd, ";");
      for (const isp of innerSpans) {
        parseEquationStatement(source, masked, isp.start, isp.end, inInitial, inWhen, cls);
      }
    }
    return;
  }

  if (firstW === "if") {
    const thenPos = findMatchingWord(masked, "then", tr.start + 2, limit);
    if (thenPos >= 0) {
      cls.equations.push({
        kind: "if_eq",
        startOffset: tr.start,
        endOffset: limit,
        text: source.slice(tr.start, limit),
        inInitial,
        inWhen,
      });
    }
    return;
  }

  // Strip trailing annotation(...) / description "..." on simple/connect equation
  let eqEnd = limit;
  const annIdx = findMatchingWord(masked, "annotation", tr.start, limit);
  if (annIdx >= 0) {
    const openP = skipWs(masked, annIdx + 10, limit);
    if (openP < limit && masked[openP] === "(") {
      const closeP = findBalancedClose(masked, openP, limit);
      if (closeP !== -1) {
        cls.annotations.push({
          startOffset: annIdx,
          endOffset: closeP + 1,
          openParen: openP,
          closeParen: closeP,
          ownerKind: "equation",
          ownerIsReplaceable: false,
          ownerIsParameter: false,
        });
        eqEnd = trimSpan(masked, tr.start, annIdx).end;
      }
    }
  }
  if (eqEnd > tr.start && masked[eqEnd - 1] === '"') {
    const openQ = masked.lastIndexOf('"', eqEnd - 2);
    if (openQ > tr.start) eqEnd = trimSpan(masked, tr.start, openQ).end;
  }

  if (firstW === "connect") {
    const openP = skipWs(masked, tr.start + 7, eqEnd);
    if (openP < eqEnd && masked[openP] === "(") {
      const closeP = findBalancedClose(masked, openP, eqEnd);
      if (closeP !== -1) {
        const argSpans = splitTopLevelSpans(masked, openP + 1, closeP, ",");
        if (argSpans.length === 2) {
          cls.equations.push({
            kind: "connect",
            startOffset: tr.start,
            endOffset: eqEnd,
            text: source.slice(tr.start, eqEnd),
            lhs: source.slice(argSpans[0]!.start, argSpans[0]!.end).trim(),
            rhs: source.slice(argSpans[1]!.start, argSpans[1]!.end).trim(),
            lhsStart: argSpans[0]!.start,
            lhsEnd: argSpans[0]!.end,
            rhsStart: argSpans[1]!.start,
            rhsEnd: argSpans[1]!.end,
            inInitial,
            inWhen,
          });
          return;
        }
      }
    }
  }

  // Simple equation: look for top-level single `=` (not `==`, `<=`, `>=`, `<>`, `:=`)
  let depth = 0;
  let eqOpIdx = -1;
  for (let i = tr.start; i < eqEnd; i++) {
    const ch = masked[i]!;
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth--;
    } else if (depth === 0 && ch === "=") {
      const prev = i > tr.start ? masked[i - 1] : "";
      const next = i + 1 < eqEnd ? masked[i + 1] : "";
      if (prev !== "<" && prev !== ">" && prev !== ":" && next !== "=") {
        eqOpIdx = i;
        break;
      }
    }
  }

  if (eqOpIdx > tr.start) {
    const lSpan = trimSpan(masked, tr.start, eqOpIdx);
    const rSpan = trimSpan(masked, eqOpIdx + 1, eqEnd);
    cls.equations.push({
      kind: "simple",
      startOffset: tr.start,
      endOffset: eqEnd,
      text: source.slice(tr.start, eqEnd),
      lhs: source.slice(lSpan.start, lSpan.end),
      rhs: source.slice(rSpan.start, rSpan.end),
      lhsStart: lSpan.start,
      lhsEnd: lSpan.end,
      rhsStart: rSpan.start,
      rhsEnd: rSpan.end,
      inInitial,
      inWhen,
    });
  } else {
    cls.equations.push({
      kind: "call",
      startOffset: tr.start,
      endOffset: eqEnd,
      text: source.slice(tr.start, eqEnd),
      inInitial,
      inWhen,
    });
  }
}

// ============================================================================
// Per-Rule Semantic Analyzers for `runModelicaPedanticSotaLints`
// ============================================================================

function flattenAllClasses(topClasses: ParsedClassRecord[]): ParsedClassRecord[] {
  const all: ParsedClassRecord[] = [];
  const visit = (cls: ParsedClassRecord): void => {
    all.push(cls);
    for (const nc of cls.nestedClasses) visit(nc);
  };
  for (const tc of topClasses) visit(tc);
  return all;
}

function buildClassLookupMap(allClasses: ParsedClassRecord[]): Map<string, ParsedClassRecord> {
  const map = new Map<string, ParsedClassRecord>();
  for (const c of allClasses) {
    map.set(c.qualifiedName, c);
    if (!map.has(c.name)) map.set(c.name, c);
  }
  return map;
}

function resolveClassByType(typeName: string, classMap: Map<string, ParsedClassRecord>): ParsedClassRecord | undefined {
  return classMap.get(typeName) ?? classMap.get(typeName.split(".").pop() ?? typeName);
}

function isScalarModificationExpression(
  valText: string,
  cls: ParsedClassRecord,
  classMap: Map<string, ParsedClassRecord>,
): boolean {
  const t = valText.trim();
  if (!t) return false;
  if (t.startsWith("{") || t.startsWith("[")) return false;
  // Range expression `1:5` outside parens
  if (/:/.test(t) && !t.startsWith('"')) return false;
  // Array constructor call
  const callM = /^([A-Za-z_]\w*)\s*\(/.exec(t);
  if (callM && ARRAY_CONSTRUCTOR_FNS.has(callM[1]!)) return false;

  // Literal scalar (`1`, `-1.0`, `true`, `false`, `"m"`, `StateSelect.*`)
  if (/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(t)) return true;
  if (t === "true" || t === "false") return true;
  if (/^"(?:[^"\\]|\\.)*"$/.test(t)) return true;
  if (/^StateSelect\.[A-Za-z_]\w*$/.test(t)) return true;

  // Single identifier referring to a scalar parameter/constant in enclosing class
  if (/^[A-Za-z_]\w*$/.test(t)) {
    const dep = cls.components.find((c) => c.name === t);
    if (dep) {
      const typeCls = resolveClassByType(dep.typeName, classMap);
      const depIsArr = dep.isArray || Boolean(typeCls?.shortHasArraySubscripts);
      return !depIsArr;
    }
  }
  return false;
}

function checkM4160EachPrefix(
  cls: ParsedClassRecord,
  source: string,
  masked: string,
  lineStarts: number[],
  classMap: Map<string, ParsedClassRecord>,
  out: ModelicaDiagnostic[],
): void {
  for (const comp of cls.components) {
    if (comp.modStart < 0 || comp.modEnd <= comp.modStart) continue;
    const typeCls = resolveClassByType(comp.typeName, classMap);
    const compIsArray = comp.isArray || Boolean(typeCls?.shortHasArraySubscripts);
    const modArgs = parseTopLevelModArgs(source, masked, comp.modStart, comp.modEnd);

    for (const arg of modArgs) {
      const rawPrefix = masked.slice(arg.startOffset, arg.nameStart);
      const hasEach = /\beach\b/.test(rawPrefix);

      if (compIsArray && !hasEach && arg.valueText) {
        if (isScalarModificationExpression(arg.valueText, cls, classMap)) {
          out.push(
            makeDiagnostic(
              ModelicaErrorCode.EACH_PREFIX_VIOLATION,
              offsetToRange(lineStarts, arg.startOffset, arg.endOffset),
              comp.name,
              arg.name,
              "scalar modification of array component requires 'each'",
            ),
          );
        }
      } else if (!compIsArray && hasEach) {
        out.push(
          makeDiagnostic(
            ModelicaErrorCode.EACH_PREFIX_VIOLATION,
            offsetToRange(lineStarts, arg.startOffset, arg.endOffset),
            comp.name,
            arg.name,
            "'each' prefix is not allowed on scalar component",
          ),
        );
      }
    }
  }
}

function checkM4161FixedStart(
  cls: ParsedClassRecord,
  masked: string,
  lineStarts: number[],
  out: ModelicaDiagnostic[],
): void {
  if (cls.isPartial || cls.kind === "package" || cls.kind === "function") return;

  // Collect differentiated state variables (`der(v)`)
  const derVars = new Set<string>();
  for (const eq of cls.equations) {
    const derRe = /\bder\s*\(\s*([A-Za-z_]\w*)\s*\)/g;
    let m: RegExpExecArray | null;
    while ((m = derRe.exec(eq.text)) !== null) {
      derVars.add(m[1]!);
    }
  }

  for (const comp of cls.components) {
    if (comp.isParameter && comp.fixedAttr === "false") {
      const varRe = new RegExp(`\\b${comp.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`);
      const constrainedInInit = cls.initialSectionSpans.some((sp) => varRe.test(masked.slice(sp.start, sp.end)));
      if (!constrainedInInit) {
        out.push(
          makeDiagnostic(
            ModelicaErrorCode.FIXED_START_CONFLICT,
            offsetToRange(lineStarts, comp.declStart, comp.declEnd),
            comp.name,
            "parameter with 'fixed = false' has no corresponding 'initial equation'",
          ),
        );
      }
    } else if (
      !comp.isParameter &&
      !comp.isConstant &&
      comp.fixedAttr === "true" &&
      comp.bindingStart >= 0 &&
      !derVars.has(comp.name)
    ) {
      out.push(
        makeDiagnostic(
          ModelicaErrorCode.FIXED_START_CONFLICT,
          offsetToRange(lineStarts, comp.declStart, comp.declEnd),
          comp.name,
          "'fixed = true' conflicts with binding equation on algebraic variable",
        ),
      );
    }
  }
}

function checkM4162StateSelect(cls: ParsedClassRecord, lineStarts: number[], out: ModelicaDiagnostic[]): void {
  const alwaysVars = new Map<string, ParsedComponentInfo>();

  for (const comp of cls.components) {
    if (comp.stateSelect === "StateSelect.always") {
      alwaysVars.set(comp.name, comp);
      const isNonContinuous =
        comp.isParameter ||
        comp.isConstant ||
        comp.isDiscrete ||
        comp.typeName === "Integer" ||
        comp.typeName === "Boolean" ||
        comp.typeName === "String";
      if (isNonContinuous) {
        out.push(
          makeDiagnostic(
            ModelicaErrorCode.STATESELECT_CONFLICT,
            offsetToRange(lineStarts, comp.declStart, comp.declEnd),
            comp.name,
            "'stateSelect = StateSelect.always' is not valid on a parameter, constant, or discrete variable",
          ),
        );
      }
    }
  }

  if (alwaysVars.size < 2) return;

  for (const eq of cls.equations) {
    if (eq.kind !== "simple" || eq.inInitial || eq.inWhen || !eq.lhs || !eq.rhs) continue;
    const lhsM = /^[+-]?\s*\(?\s*([A-Za-z_]\w*)\s*\)?$/.exec(eq.lhs.trim());
    const rhsM = /^[+-]?\s*\(?\s*([A-Za-z_]\w*)\s*\)?$/.exec(eq.rhs.trim());
    if (!lhsM || !rhsM) continue;
    const lName = lhsM[1]!;
    const rName = rhsM[1]!;
    if (lName !== rName && alwaysVars.has(lName) && alwaysVars.has(rName)) {
      out.push(
        makeDiagnostic(
          ModelicaErrorCode.STATESELECT_CONFLICT,
          offsetToRange(lineStarts, eq.startOffset, eq.endOffset),
          `${lName}, ${rName}`,
          "both variables in alias equation have 'stateSelect = StateSelect.always'",
        ),
      );
    }
  }
}

function parseExtentMatrix2x2(valText: string): { valid: boolean; reason?: string } {
  const t = valText.trim();
  if (!t.startsWith("{") || !t.endsWith("}")) {
    return { valid: false, reason: "extent must be a 2x2 numeric array {{x1, y1}, {x2, y2}}" };
  }
  const inner = t.slice(1, -1).trim();
  const rows = splitTopLevelSpans(inner, 0, inner.length, ",");
  if (rows.length !== 2) {
    return { valid: false, reason: "extent must contain exactly two corner points {{x1, y1}, {x2, y2}}" };
  }
  const coords: number[] = [];
  for (const r of rows) {
    const rt = inner.slice(r.start, r.end).trim();
    if (!rt.startsWith("{") || !rt.endsWith("}")) {
      return { valid: false, reason: "extent corner must be a 2-element numeric brace pair {x, y}" };
    }
    const rInner = rt.slice(1, -1);
    const cols = splitTopLevelSpans(rInner, 0, rInner.length, ",");
    if (cols.length !== 2) {
      return { valid: false, reason: "extent corner must contain exactly 2 coordinates {x, y}" };
    }
    for (const c of cols) {
      const ct = rInner.slice(c.start, c.end).trim();
      if (!/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(ct)) {
        return { valid: false, reason: `non-numeric extent coordinate '${ct}'` };
      }
      const num = Number(ct);
      if (!Number.isFinite(num)) {
        return { valid: false, reason: `non-finite extent coordinate '${ct}'` };
      }
      coords.push(num);
    }
  }
  const [x1, y1, x2, y2] = coords as [number, number, number, number];
  if (x1 === x2 || y1 === y2) {
    return { valid: false, reason: `degenerate extent {{${x1}, ${y1}}, {${x2}, ${y2}}} has zero width or height` };
  }
  if (x1 > x2 || y1 > y2) {
    return { valid: false, reason: `inverted extent {{${x1}, ${y1}}, {${x2}, ${y2}}} requires x1 < x2 and y1 < y2` };
  }
  return { valid: true };
}

function checkM4163AndM4164Annotations(
  cls: ParsedClassRecord,
  source: string,
  masked: string,
  lineStarts: number[],
  out: ModelicaDiagnostic[],
): void {
  const paramOrConstNames = new Set<string>();
  const nonParamVarNames = new Set<string>();
  for (const comp of cls.components) {
    if (comp.isParameter || comp.isConstant) paramOrConstNames.add(comp.name);
    else nonParamVarNames.add(comp.name);
  }

  const walkAnnotationArgs = (
    ann: ParsedAnnotationRecord,
    openParen: number,
    closeParen: number,
    parentChain: string[],
  ): void => {
    const args = parseTopLevelModArgs(source, masked, openParen, closeParen);
    for (const arg of args) {
      const r = offsetToRange(lineStarts, arg.startOffset, arg.endOffset);
      const parentName = parentChain[parentChain.length - 1] ?? "";

      // M4163: Deprecated / vendor annotations
      if (arg.name === "Hide") {
        out.push(makeDiagnostic(ModelicaErrorCode.DEPRECATED_ANNOTATION, r, "Hide", "HideResult = true"));
      } else if (arg.name === "Window") {
        out.push(
          makeDiagnostic(
            ModelicaErrorCode.DEPRECATED_ANNOTATION,
            r,
            "Window",
            "Diagram(coordinateSystem=CoordinateSystem(extent={{-100,-100},{100,100}}))",
          ),
        );
      } else if (arg.name === "CoordinateSystem") {
        const subArgs =
          arg.innerStart >= 0 && arg.innerEnd > arg.innerStart
            ? parseTopLevelModArgs(source, masked, arg.innerStart, arg.innerEnd)
            : [];
        if (!subArgs.some((sa) => sa.name === "extent")) {
          out.push(
            makeDiagnostic(
              ModelicaErrorCode.DEPRECATED_ANNOTATION,
              r,
              "CoordinateSystem",
              "CoordinateSystem(extent={{-100,-100},{100,100}})",
            ),
          );
        }
      } else if (/^(?:__)?Dymola(?:_.*)?$/i.test(arg.name)) {
        out.push(makeDiagnostic(ModelicaErrorCode.DEPRECATED_ANNOTATION, r, arg.name, "standard Modelica annotation"));
      }

      // M4164: Invalid annotation schema or context
      if (
        arg.name === "extent" &&
        !parentChain.includes("graphics") &&
        (parentName === "Placement" ||
          parentName === "transformation" ||
          parentName === "iconTransformation" ||
          parentName === "Icon" ||
          parentName === "Diagram" ||
          parentName === "coordinateSystem" ||
          parentName === "CoordinateSystem")
      ) {
        const res = parseExtentMatrix2x2(arg.valueText);
        if (!res.valid) {
          out.push(
            makeDiagnostic(
              ModelicaErrorCode.INVALID_ANNOTATION_SCHEMA,
              r,
              "extent",
              res.reason ?? "invalid extent matrix",
            ),
          );
        }
      }

      if (arg.name === "enable" && parentName === "Dialog" && arg.valueStart >= 0) {
        const valMasked = masked.slice(arg.valueStart, arg.valueEnd);
        const valRaw = source.slice(arg.valueStart, arg.valueEnd);
        const idMatches = valMasked.matchAll(/\b([A-Za-z_]\w*)\b/g);
        for (const m of idMatches) {
          const id = m[1]!;
          if (MODELICA_KEYWORDS.has(id) || id === "size" || id === "ndims") continue;
          if (id === "time" || id === "der" || nonParamVarNames.has(id)) {
            out.push(
              makeDiagnostic(
                ModelicaErrorCode.INVALID_ANNOTATION_SCHEMA,
                r,
                "Dialog",
                `'enable = ${valRaw.trim()}' references non-parameter/continuous symbol '${id}'`,
              ),
            );
            break;
          }
        }
      }

      if (arg.name === "Inline" || arg.name === "LateInline" || arg.name === "smoothOrder") {
        if (ann.ownerKind !== "class" || cls.kind !== "function") {
          out.push(
            makeDiagnostic(
              ModelicaErrorCode.INVALID_ANNOTATION_SCHEMA,
              r,
              arg.name,
              `'${arg.name}' annotation is only allowed on 'function' classes, not on '${ann.ownerKind === "component" ? "component" : cls.kind}'`,
            ),
          );
        } else if (arg.name === "smoothOrder" && arg.valueText) {
          const num = Number(arg.valueText.trim());
          if (!Number.isInteger(num) || num < 0) {
            out.push(
              makeDiagnostic(
                ModelicaErrorCode.INVALID_ANNOTATION_SCHEMA,
                r,
                "smoothOrder",
                `'smoothOrder = ${arg.valueText.trim()}' must be a non-negative integer`,
              ),
            );
          }
        }
      }

      if (arg.name === "choicesAllMatching") {
        if (!ann.ownerIsReplaceable) {
          out.push(
            makeDiagnostic(
              ModelicaErrorCode.INVALID_ANNOTATION_SCHEMA,
              r,
              "choicesAllMatching",
              "'choicesAllMatching' is only valid on 'replaceable' components or classes",
            ),
          );
        }
      }

      if (arg.name === "Evaluate") {
        if (ann.ownerKind !== "component" || !ann.ownerIsParameter) {
          out.push(
            makeDiagnostic(
              ModelicaErrorCode.INVALID_ANNOTATION_SCHEMA,
              r,
              "Evaluate",
              "'Evaluate' annotation is only valid on 'parameter' declarations",
            ),
          );
        }
      }

      // Recurse into nested `Key(...)` annotation arguments or `Key = Inner(...)`
      if (arg.innerStart >= 0 && arg.innerEnd > arg.innerStart) {
        walkAnnotationArgs(ann, arg.innerStart, arg.innerEnd, [...parentChain, arg.name]);
      } else if (arg.valueStart >= 0 && arg.valueEnd > arg.valueStart) {
        const vm = masked.slice(arg.valueStart, arg.valueEnd);
        const callM = /^([A-Za-z_]\w*)\s*\(/.exec(vm);
        if (callM) {
          const innerOpen = arg.valueStart + callM[0].length - 1;
          const innerClose = findBalancedClose(masked, innerOpen, arg.valueEnd);
          if (innerClose !== -1) {
            walkAnnotationArgs(ann, innerOpen, innerClose, [...parentChain, arg.name, callM[1]!]);
          }
        }
      }
    }
  };

  for (const ann of cls.annotations) {
    walkAnnotationArgs(ann, ann.openParen, ann.closeParen, []);
  }
}

function checkM4165OverdeterminedConnectors(
  cls: ParsedClassRecord,
  allOverdetClassNames: Set<string>,
  lineStarts: number[],
  out: ModelicaDiagnostic[],
): void {
  if (
    cls.isPartial ||
    cls.kind === "connector" ||
    cls.kind === "record" ||
    cls.kind === "type" ||
    cls.kind === "package" ||
    cls.kind === "function"
  ) {
    return;
  }
  if (cls.equationSectionSpans.length === 0 && !cls.hasEqualityConstraintFn) return;
  if (cls.hasConnectionsOperator) return;

  const overdetComps = cls.components.filter((c) => {
    const simpleType = c.typeName.split(".").pop() ?? c.typeName;
    return (
      allOverdetClassNames.has(c.typeName) ||
      allOverdetClassNames.has(simpleType) ||
      /^Frame(?:_a|_b|_resolve)?$/.test(simpleType) ||
      simpleType === "Orientation"
    );
  });

  if (cls.hasEqualityConstraintFn || overdetComps.length > 0) {
    const detail = cls.hasEqualityConstraintFn
      ? "class defines 'equalityConstraint' without Connections.branch/root/potentialRoot"
      : `over-determined connector '${overdetComps[0]!.name}' (${overdetComps[0]!.typeName}) used without Connections.branch/root/potentialRoot`;
    out.push(
      makeDiagnostic(
        ModelicaErrorCode.OVERDETERMINED_CONNECTOR_GRAPH,
        offsetToRange(lineStarts, cls.nameStart, cls.nameEnd),
        cls.name,
        detail,
      ),
    );
  }
}

function checkM4166ExpandableConnectorMismatch(
  cls: ParsedClassRecord,
  classMap: Map<string, ParsedClassRecord>,
  source: string,
  masked: string,
  lineStarts: number[],
  out: ModelicaDiagnostic[],
): void {
  const expConnComps = new Map<string, ParsedClassRecord>();
  const compByName = new Map<string, ParsedComponentInfo>();

  for (const comp of cls.components) {
    compByName.set(comp.name, comp);
    const tCls = resolveClassByType(comp.typeName, classMap);
    if (tCls && tCls.isExpandable && tCls.kind === "connector") {
      expConnComps.set(comp.name, tCls);
    }
  }
  if (expConnComps.size === 0) return;

  // Union-Find over expandable connector instances connected via `connect(bus1, bus2)`
  const parent = new Map<string, string>();
  const findRoot = (x: string): string => {
    let cur = x;
    while (parent.has(cur) && parent.get(cur) !== cur) {
      cur = parent.get(cur)!;
    }
    let p = x;
    while (parent.has(p) && parent.get(p) !== cur) {
      const nxt = parent.get(p)!;
      parent.set(p, cur);
      p = nxt;
    }
    return cur;
  };
  const union = (a: string, b: string): void => {
    if (!parent.has(a)) parent.set(a, a);
    if (!parent.has(b)) parent.set(b, b);
    const ra = findRoot(a);
    const rb = findRoot(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const name of expConnComps.keys()) parent.set(name, name);

  for (const eq of cls.equations) {
    if (eq.kind === "connect" && eq.lhs && eq.rhs) {
      if (expConnComps.has(eq.lhs) && expConnComps.has(eq.rhs)) {
        union(eq.lhs, eq.rhs);
      }
    }
  }

  interface SignalObservation {
    baseType: "Real" | "Integer" | "Boolean" | "String" | null;
    unit: SIUnit | null;
    unitLabel: string | null;
    range: Range;
  }

  const signalsByGroup = new Map<string, SignalObservation[]>();
  const recordSignal = (busInst: string, sigName: string, obs: SignalObservation): void => {
    if (!obs.baseType && !obs.unit) return;
    const key = `${findRoot(busInst)}::${sigName}`;
    const list = signalsByGroup.get(key) ?? [];
    list.push(obs);
    signalsByGroup.set(key, list);
  };

  const normalizePrimType = (typeName: string): "Real" | "Integer" | "Boolean" | "String" | null => {
    const simple = typeName.split(".").pop() ?? typeName;
    if (simple === "Real" || simple === "RealInput" || simple === "RealOutput" || STANDARD_SI_TYPE_UNITS[simple]) {
      return "Real";
    }
    if (simple === "Integer" || simple === "IntegerInput" || simple === "IntegerOutput") return "Integer";
    if (simple === "Boolean" || simple === "BooleanInput" || simple === "BooleanOutput") return "Boolean";
    if (simple === "String" || simple === "StringInput" || simple === "StringOutput") return "String";
    return null;
  };

  const resolveRefTypeAndUnit = (
    refText: string,
  ): { baseType: "Real" | "Integer" | "Boolean" | "String" | null; unit: SIUnit | null; unitLabel: string | null } => {
    const t = refText.trim();
    if (t === "true" || t === "false") return { baseType: "Boolean", unit: null, unitLabel: null };
    if (/^".*"$/.test(t)) return { baseType: "String", unit: null, unitLabel: null };
    if (/^[-+]?\d+$/.test(t)) return { baseType: "Integer", unit: null, unitLabel: null };
    if (/^[-+]?(?:\d+\.\d*|\.\d+|\d+[eE][+-]?\d+)(?:[eE][+-]?\d+)?$/.test(t)) {
      return { baseType: "Real", unit: null, unitLabel: null };
    }

    const parts = t.split(".").map((p) => p.replace(/\[[^\]]*\]$/, "").trim());
    let curCls: ParsedClassRecord | undefined = cls;
    let lastComp: ParsedComponentInfo | undefined;
    for (let i = 0; i < parts.length; i++) {
      if (!curCls) break;
      lastComp = curCls.components.find((c) => c.name === parts[i]);
      if (!lastComp) break;
      curCls = resolveClassByType(lastComp.typeName, classMap);
    }
    if (!lastComp) return { baseType: null, unit: null, unitLabel: null };

    let baseType = normalizePrimType(lastComp.typeName);
    let unit = lastComp.unit;
    let unitLabel = lastComp.unitLabel;
    if (!baseType && curCls?.isShortClass && curCls.shortTargetType) {
      baseType = normalizePrimType(curCls.shortTargetType);
    }
    if (!baseType && curCls && curCls.kind === "connector") {
      // e.g. RealInput/RealOutput or connector with single signal
      const prim = curCls.components.find((c) => normalizePrimType(c.typeName) !== null);
      if (prim) {
        baseType = normalizePrimType(prim.typeName);
        if (!unit) {
          unit = prim.unit;
          unitLabel = prim.unitLabel;
        }
      }
    }
    return { baseType, unit, unitLabel };
  };

  // 1. Seed declared members inside each expandable connector class
  for (const [instName, connCls] of expConnComps) {
    for (const m of connCls.components) {
      recordSignal(instName, m.name, {
        baseType: normalizePrimType(m.typeName),
        unit: m.unit,
        unitLabel: m.unitLabel,
        range: offsetToRange(lineStarts, m.declStart, m.declEnd),
      });
    }
  }

  // 2. Inspect `connect(...)` equations and simple equations referencing `busInst.signal`
  for (const eq of cls.equations) {
    if (eq.kind === "connect" && eq.lhs && eq.rhs) {
      const lDot = eq.lhs.indexOf(".");
      const rDot = eq.rhs.indexOf(".");
      const lRoot = lDot >= 0 ? eq.lhs.slice(0, lDot).trim() : "";
      const rRoot = rDot >= 0 ? eq.rhs.slice(0, rDot).trim() : "";
      const eqRange = offsetToRange(lineStarts, eq.startOffset, eq.endOffset);
      if (lDot >= 0 && expConnComps.has(lRoot)) {
        const sig = eq.lhs.slice(lDot + 1).trim();
        const info = resolveRefTypeAndUnit(eq.rhs);
        recordSignal(lRoot, sig, { ...info, range: eqRange });
      }
      if (rDot >= 0 && expConnComps.has(rRoot)) {
        const sig = eq.rhs.slice(rDot + 1).trim();
        const info = resolveRefTypeAndUnit(eq.lhs);
        recordSignal(rRoot, sig, { ...info, range: eqRange });
      }
    } else if (eq.kind === "simple" && eq.lhs && eq.rhs) {
      const eqRange = offsetToRange(lineStarts, eq.startOffset, eq.endOffset);
      const lDot = eq.lhs.indexOf(".");
      const rDot = eq.rhs.indexOf(".");
      const lRoot = lDot >= 0 ? eq.lhs.slice(0, lDot).trim() : "";
      const rRoot = rDot >= 0 ? eq.rhs.slice(0, rDot).trim() : "";
      if (lDot >= 0 && expConnComps.has(lRoot)) {
        const sig = eq.lhs.slice(lDot + 1).trim();
        const info = resolveRefTypeAndUnit(eq.rhs);
        recordSignal(lRoot, sig, { ...info, range: eqRange });
      }
      if (rDot >= 0 && expConnComps.has(rRoot)) {
        const sig = eq.rhs.slice(rDot + 1).trim();
        const info = resolveRefTypeAndUnit(eq.lhs);
        recordSignal(rRoot, sig, { ...info, range: eqRange });
      }
    }
  }

  // Suppress unused warning on helper params
  void source;
  void masked;

  // 3. Compare observations per (connectedBusGroup, signalName)
  for (const [key, observations] of signalsByGroup) {
    if (observations.length < 2) continue;
    const sigName = key.split("::")[1] ?? key;
    const first = observations[0]!;

    for (let i = 1; i < observations.length; i++) {
      const cur = observations[i]!;
      if (first.baseType && cur.baseType && first.baseType !== cur.baseType) {
        out.push(
          makeDiagnostic(
            ModelicaErrorCode.EXPANDABLE_CONNECTOR_MISMATCH,
            cur.range,
            sigName,
            `conflicting types '${first.baseType}' vs '${cur.baseType}'`,
          ),
        );
        break;
      }
      if (first.unit && cur.unit && !unitsCompatible(first.unit, cur.unit)) {
        out.push(
          makeDiagnostic(
            ModelicaErrorCode.EXPANDABLE_CONNECTOR_MISMATCH,
            cur.range,
            sigName,
            `incompatible SI units '${first.unitLabel ?? "unknown"}' vs '${cur.unitLabel ?? "unknown"}'`,
          ),
        );
        break;
      }
    }
  }
}

function buildSyntheticHomotopyClassCst(cls: ParsedClassRecord, source: string): HomotopyCstNode {
  const children: HomotopyCstNode[] = [];
  for (const comp of cls.components) {
    if (comp.isParameter || comp.isConstant) {
      children.push({
        type: "component_clause",
        text: `${comp.isParameter ? "parameter" : "constant"} ${comp.typeName} ${comp.name}`,
        children: [
          {
            type: "component_list",
            children: [
              {
                type: "declaration",
                children: [{ type: "identifier", text: comp.name }],
              },
            ],
          },
        ],
      });
    }
  }
  for (const eq of cls.equations) {
    if (eq.kind === "simple") {
      children.push({
        type: "simple_equation",
        text: eq.text,
        startOffset: eq.startOffset,
        endOffset: eq.endOffset,
      });
    }
  }
  return {
    type: "class_definition",
    text: source.slice(cls.startOffset, cls.endOffset),
    startOffset: cls.startOffset,
    endOffset: cls.endOffset,
    children,
  };
}

function checkM4167MissingHomotopy(
  cls: ParsedClassRecord,
  source: string,
  cstRoot: PedanticCstNode | null,
  lineStarts: number[],
  out: ModelicaDiagnostic[],
): void {
  if (cls.kind === "function" || cls.kind === "package" || cls.kind === "record" || cls.kind === "connector") {
    return;
  }

  let targetCst: HomotopyCstNode | null = null;
  if (cstRoot) {
    for (const cNode of collectClassCstNodes(cstRoot)) {
      const cs = cNode.startIndex ?? cNode.startOffset ?? -1;
      const ce = cNode.endIndex ?? cNode.endOffset ?? -1;
      if (Math.abs(cs - cls.startOffset) <= 2 && Math.abs(ce - cls.endOffset) <= 4) {
        targetCst = cNode;
        break;
      }
    }
  }
  if (!targetCst) {
    targetCst = buildSyntheticHomotopyClassCst(cls, source);
  }

  const terms = findNonlinearTermsInCst(targetCst);
  for (const term of terms) {
    const s = Math.max(0, term.startOffset);
    const e = Math.max(s, term.endOffset);
    out.push(
      makeDiagnostic(
        ModelicaErrorCode.MISSING_HOMOTOPY_HINT,
        offsetToRange(lineStarts, s, e),
        term.termText,
        term.wrappedSubterm,
      ),
    );
  }
}

function isBooleanArgExpr(argMasked: string, cls: ParsedClassRecord): boolean {
  const t = argMasked.trim();
  if (!t) return true;
  if (/(<=|>=|<>|==|<|>)/.test(t)) return true;
  if (/\b(true|false|and|or|not|initial|terminal)\b/.test(t)) return true;
  if (/^[A-Za-z_]\w*$/.test(t)) {
    const comp = cls.components.find((c) => c.name === t);
    if (comp && comp.typeName === "Boolean") return true;
  }
  return false;
}

function checkM4168EventChattering(
  cls: ParsedClassRecord,
  source: string,
  masked: string,
  lineStarts: number[],
  out: ModelicaDiagnostic[],
): void {
  if (cls.kind === "function" || cls.kind === "package" || cls.kind === "record" || cls.kind === "connector") {
    return;
  }

  const compByName = new Map<string, ParsedComponentInfo>();
  for (const c of cls.components) compByName.set(c.name, c);

  const isContinuousRealExpr = (exprMasked: string, requireBooleanForEdge: boolean): boolean => {
    if (requireBooleanForEdge && isBooleanArgExpr(exprMasked, cls)) return false;
    const ids = exprMasked.match(/\b[A-Za-z_]\w*\b/g) ?? [];
    for (const id of ids) {
      if (id === "time" || id === "der") return true;
      const comp = compByName.get(id);
      if (comp && comp.typeName === "Real" && !comp.isDiscrete && !comp.isParameter && !comp.isConstant) {
        return true;
      }
    }
    return false;
  };

  for (const eq of cls.equations) {
    const eqMasked = masked.slice(eq.startOffset, eq.endOffset);

    // 1. Check `edge(...)` and `change(...)`
    const callRe = /\b(edge|change)\s*\(/g;
    let cm: RegExpExecArray | null;
    while ((cm = callRe.exec(eqMasked)) !== null) {
      const fnName = cm[1]!;
      const openRel = cm.index + cm[0].length - 1;
      const closeRel = findBalancedClose(eqMasked, openRel);
      if (closeRel <= openRel) continue;
      const argMasked = eqMasked.slice(openRel + 1, closeRel);
      const callText = source.slice(eq.startOffset + cm.index, eq.startOffset + closeRel + 1);
      if (isContinuousRealExpr(argMasked, fnName === "edge")) {
        out.push(
          makeDiagnostic(
            ModelicaErrorCode.EVENT_CHATTERING_IDIOM,
            offsetToRange(lineStarts, eq.startOffset + cm.index, eq.startOffset + closeRel + 1),
            callText,
            `'${fnName}()' applied to continuous Real expression causes event chattering`,
          ),
        );
      }
    }

    // 2. Check discontinuous inline `if cond then ... else ...` in continuous equation sections
    if (!eq.inInitial && !eq.inWhen && (eq.kind === "simple" || eq.kind === "call")) {
      const ifRe = /\bif\b/g;
      let im: RegExpExecArray | null;
      while ((im = ifRe.exec(eqMasked)) !== null) {
        const thenRel = findMatchingWord(eqMasked, "then", im.index + 2, eqMasked.length);
        if (thenRel < 0) continue;
        const condMasked = eqMasked.slice(im.index + 2, thenRel).trim();

        // Guard: wrapped in `noEvent(...)` around the condition or any enclosing `noEvent(...)` call
        if (/^noEvent\s*\(/.test(condMasked)) continue;
        let insideNoEvent = false;
        const noEventRe = /\bnoEvent\s*\(/g;
        let nem: RegExpExecArray | null;
        while ((nem = noEventRe.exec(eqMasked)) !== null) {
          const openNe = nem.index + nem[0].length - 1;
          const closeNe = findBalancedClose(eqMasked, openNe);
          if (openNe < im.index && im.index < closeNe) {
            insideNoEvent = true;
            break;
          }
        }
        if (insideNoEvent) continue;

        // Guard: parameter/constant-only condition never triggers runtime events
        const condIds = condMasked.match(/\b[A-Za-z_]\w*\b/g) ?? [];
        let hasNonParamContinuous = false;
        for (const id of condIds) {
          if (MODELICA_KEYWORDS.has(id)) continue;
          if (id === "time" || id === "der") {
            hasNonParamContinuous = true;
            break;
          }
          const comp = compByName.get(id);
          if (comp && !comp.isParameter && !comp.isConstant) {
            hasNonParamContinuous = true;
            break;
          }
        }
        if (!hasNonParamContinuous) continue;

        const exprStart = eq.startOffset + im.index;
        const exprEnd = eq.endOffset;
        out.push(
          makeDiagnostic(
            ModelicaErrorCode.EVENT_CHATTERING_IDIOM,
            offsetToRange(lineStarts, exprStart, exprEnd),
            source.slice(exprStart, exprEnd).trim(),
            "discontinuous 'if' expression in continuous equation section lacks 'noEvent()'",
          ),
        );
        break; // Report once per equation
      }
    }
  }
}

function mapModelicaTypeToBindC(typeName: string): string {
  switch (typeName) {
    case "Real":
      return "REAL(C_DOUBLE)";
    case "Integer":
      return "INTEGER(C_INT)";
    case "Boolean":
      return "LOGICAL(C_BOOL)";
    case "String":
      return "CHARACTER(C_CHAR)";
    default:
      return "TYPE(C_PTR)";
  }
}

function extractCPrototypesFromText(includeText: string): CPrototypeSpec[] {
  const cleaned = includeText
    .replace(/\/\/[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/^\s*#[^\n]*/gm, " ");
  const protos: CPrototypeSpec[] = [];
  const fnRe = /\b(?:extern\s+)?([A-Za-z_][\w\s*]*?)\b([A-Za-z_]\w*)\s*\(([^()]*)\)\s*(?:;|\{)/g;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(cleaned)) !== null) {
    const retRaw = m[1]!.trim();
    const fnName = m[2]!.trim();
    const paramsRaw = m[3]!.trim();
    if (/^(?:if|for|while|switch|return|typedef|sizeof)$/.test(retRaw)) continue;
    const params: Array<{ name: string; cType: string; isPointer: boolean; isConst: boolean; rank: number }> = [];
    if (paramsRaw && paramsRaw !== "void") {
      for (const part of paramsRaw.split(",")) {
        const p = part.trim();
        if (!p) continue;
        const isConst = /\bconst\b/.test(p);
        const hasBracket = /\[\s*\]/.test(p);
        const noArr = p.replace(/\[[^\]]*\]/g, "").trim();
        const isPointer = noArr.includes("*") || hasBracket;
        const pm = /^(.*?)([A-Za-z_]\w*)$/.exec(noArr);
        const pName = pm ? pm[2]! : `arg${params.length}`;
        const cType = pm ? pm[1]!.trim() : noArr;
        params.push({
          name: pName,
          cType: isPointer && !cType.includes("*") ? `${cType}*` : cType,
          isPointer,
          isConst,
          rank: hasBracket ? 1 : 0,
        });
      }
    }
    protos.push({
      name: fnName,
      returnType: retRaw,
      params,
    });
  }
  return protos;
}

function checkM4169FmiExportReadiness(
  cls: ParsedClassRecord,
  allClasses: ParsedClassRecord[],
  source: string,
  masked: string,
  lineStarts: number[],
  out: ModelicaDiagnostic[],
): void {
  const compByName = new Map<string, ParsedComponentInfo>();
  for (const c of cls.components) compByName.set(c.name, c);

  const externalFnNames = new Set(
    allClasses.filter((c) => c.kind === "function" && c.externalClauses.length > 0).map((c) => c.name),
  );

  // 1. Tunable parameter depending on non-tunable (`Evaluate = true` / `final`) or calculated expression
  for (const comp of cls.components) {
    if (!comp.isParameter || comp.bindingStart < 0) continue;
    const isExplicitTunable = comp.evaluateAttr === "false";
    const depIds = comp.bindingText.match(/\b[A-Za-z_]\w*\b/g) ?? [];

    let hazardDetail: string | null = null;
    for (const id of depIds) {
      if (MODELICA_KEYWORDS.has(id)) continue;
      if (externalFnNames.has(id)) {
        hazardDetail = `depends on external function '${id}'`;
        break;
      }
      const dep = compByName.get(id);
      if (dep) {
        if (dep.evaluateAttr === "true" && comp.evaluateAttr !== "true") {
          hazardDetail = `tunable parameter depends on non-tunable parameter '${id}' (Evaluate=true)`;
          break;
        }
        if (isExplicitTunable && dep.isFinal) {
          hazardDetail = `tunable parameter depends on final parameter '${id}'`;
          break;
        }
      }
    }
    if (!hazardDetail && isExplicitTunable && /\b[A-Za-z_]\w*\s*\(/.test(comp.bindingText)) {
      hazardDetail = `tunable parameter (Evaluate=false) has calculated function call binding '${comp.bindingText}'`;
    }
    if (hazardDetail) {
      out.push(
        makeDiagnostic(
          ModelicaErrorCode.FMI_EXPORT_READINESS,
          offsetToRange(lineStarts, comp.declStart, comp.declEnd),
          comp.name,
          hazardDetail,
        ),
      );
    }
  }

  // 2. `external "C"` signature checks via BindCVerifier (`@modelscript/formal`)
  if (cls.externalClauses.length > 0) {
    let hasInclude = false;
    let hasLibrary = false;
    const cPrototypes: CPrototypeSpec[] = [];

    for (const ann of cls.annotations) {
      const annArgs = parseTopLevelModArgs(source, masked, ann.openParen, ann.closeParen);
      for (const aa of annArgs) {
        if (aa.name === "Include" && aa.valueText) {
          hasInclude = true;
          const incText = unquoteStringLiteral(aa.valueText);
          cPrototypes.push(...extractCPrototypesFromText(incText));
        } else if (aa.name === "Library" && aa.valueText) {
          hasLibrary = true;
        }
      }
    }

    for (const ext of cls.externalClauses) {
      const extRange = offsetToRange(lineStarts, ext.startOffset, ext.endOffset);
      const isCLang = ext.language.toUpperCase() === "C";
      if (!isCLang) continue;

      if (!hasInclude && !hasLibrary && !STANDARD_C_MATH_FNS.has(ext.cName)) {
        out.push(
          makeDiagnostic(
            ModelicaErrorCode.FMI_EXPORT_READINESS,
            extRange,
            ext.cName,
            "external 'C' function lacks Include/Library annotation for standalone FMI export",
          ),
        );
      }

      if (cPrototypes.length > 0) {
        const matchingProto = cPrototypes.find((p) => p.name === ext.cName);
        if (matchingProto) {
          const retComp = ext.retVar ? compByName.get(ext.retVar) : undefined;
          const routine: BindCRoutineSpec = {
            fortranName: cls.name,
            bindCName: ext.cName,
            isFunction: Boolean(ext.retVar),
            returnType: retComp ? mapModelicaTypeToBindC(retComp.typeName) : undefined,
            params: ext.args.map((argExpr, idx) => {
              const baseIdent = argExpr.replace(/\[.*$/, "").trim();
              const paramComp = compByName.get(baseIdent);
              const matchingCParam = matchingProto.params[idx];
              let fType = paramComp ? mapModelicaTypeToBindC(paramComp.typeName) : "REAL(C_DOUBLE)";
              // Classic Modelica C FFI allows `int` for `Boolean`
              if (paramComp?.typeName === "Boolean" && matchingCParam && /\bint\b/.test(matchingCParam.cType)) {
                fType = "INTEGER(C_INT)";
              }
              const rank = paramComp?.rank ?? 0;
              const isOutput = Boolean(paramComp?.isOutput);
              const isString = paramComp?.typeName === "String";
              return {
                name: baseIdent || `arg${idx}`,
                fortranType: fType,
                isValue: !isOutput && rank === 0 && !isString,
                rank,
                charLen: isString ? "*" : undefined,
              };
            }),
          };

          const bindDiags = verifyBindCBoundary([routine], cPrototypes);
          for (const bd of bindDiags) {
            // Modelica arrays in `external "C"` are row-major (same as C)
            if (bd.code === "BIND_C_ARRAY_LAYOUT_HAZARD") continue;
            out.push(makeDiagnostic(ModelicaErrorCode.FMI_EXPORT_READINESS, extRange, ext.cName, bd.message));
          }
        }
      }
    }
  }
}

/**
 * Standalone runner executing all 10 Modelica SOTA Pedantic, Annotation, and Physical
 * Modeling lints (`M4160`–`M4169`) on Modelica source code and an optional CST root.
 *
 * Guards against parse-error nodes (`ERROR` / `isError` / `hasError`) so syntactically
 * invalid files do not emit spurious semantic or annotation warnings.
 */
export function runModelicaPedanticSotaLints(source: string, cstRoot?: PedanticCstNode | null): ModelicaDiagnostic[] {
  if (!source || source.trim().length === 0) return [];

  const resolvedCst = cstRoot !== undefined ? cstRoot : tryParseModelicaCst(source);
  const lineStarts = computeLineStarts(source);
  const masked = maskModelicaCommentsAndStrings(source);

  const topClasses = parseModelicaDocumentClasses(source, masked, resolvedCst);
  if (topClasses.length === 0) return [];

  const allClasses = flattenAllClasses(topClasses);
  if (resolvedCst && cstNodeHasError(resolvedCst) && allClasses.every((c) => c.hasSyntaxError)) {
    return [];
  }

  const classMap = buildClassLookupMap(allClasses);
  const overdetClassNames = new Set<string>();
  for (const c of allClasses) {
    if (c.hasEqualityConstraintFn) {
      overdetClassNames.add(c.name);
      overdetClassNames.add(c.qualifiedName);
    }
  }

  const out: ModelicaDiagnostic[] = [];
  for (const cls of allClasses) {
    if (cls.hasSyntaxError) continue;
    checkM4160EachPrefix(cls, source, masked, lineStarts, classMap, out);
    checkM4161FixedStart(cls, masked, lineStarts, out);
    checkM4162StateSelect(cls, lineStarts, out);
    checkM4163AndM4164Annotations(cls, source, masked, lineStarts, out);
    checkM4165OverdeterminedConnectors(cls, overdetClassNames, lineStarts, out);
    checkM4166ExpandableConnectorMismatch(cls, classMap, source, masked, lineStarts, out);
    checkM4167MissingHomotopy(cls, source, resolvedCst, lineStarts, out);
    checkM4168EventChattering(cls, source, masked, lineStarts, out);
    checkM4169FmiExportReadiness(cls, allClasses, source, masked, lineStarts, out);
  }

  return out;
}
