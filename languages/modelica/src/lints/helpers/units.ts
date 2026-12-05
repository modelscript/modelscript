// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module lints/helpers/units
 *
 * SI unit attribute extraction and expression unit propagation helpers.
 */

import type { CodeGraph, f64, u32 } from "@modelscript/dsl";
import type { SIUnit } from "../../units.js";
import { createDimensionless, parseUnit, unitDivide, unitMultiply, unitPower, unitsCompatible } from "../../units.js";
import { findClassByName, findDeclInClass } from "./class-lookup.js";
import type { ModelicaGrammarSymbols } from "./constants.js";
import { findComposition, getCallCalleeNode, isDescendantOfInnerClass } from "./cst-utils.js";

/**
 * Extracts and parses a `String` node's unquoted content as an `SIUnit`, returning `null` for empty strings.
 */
function parseStringLiteralNodeUnit(db: CodeGraph, strNode: u32): SIUnit | null {
  const strId = db.scope.internNode(strNode);
  const pool = db.scope.pool;
  let off = pool.stringOffsets.get(strId);
  let len = pool.stringLengths.get(strId);
  if (len >= 2) {
    const firstCh = pool.charBuffer.get(off);
    const lastCh = pool.charBuffer.get(off + len - 1);
    if ((firstCh == 34 && lastCh == 34) || (firstCh == 39 && lastCh == 39)) {
      off += 1;
      len -= 2;
    }
  }
  let unitStr = "";
  for (let i: u32 = 0; i < len; i++) {
    unitStr += String.fromCharCode(pool.charBuffer.get(off + i));
  }
  const trimmed = unitStr.trim();
  if (trimmed.length == 0) return null;
  return parseUnit(trimmed);
}

/**
 * Checks direct `element_modification` nodes on `containerNode` for an explicit `unit = "..."` attribute.
 */
function extractExplicitUnitModification(db: CodeGraph, containerNode: u32, $: ModelicaGrammarSymbols): SIUnit | null {
  if (containerNode == 0 || $.element_modification == 0) return null;
  for (const mod of db.ast.getDescendants(containerNode, $.element_modification)) {
    let isNestedMod = false;
    for (const anc of db.ast.getAncestors(mod, 0)) {
      if (anc == containerNode) break;
      if (anc != mod && db.ast.getType(anc) == $.element_modification) {
        isNestedMod = true;
        break;
      }
    }
    if (isNestedMod) continue;

    let nameNode = db.ast.getChildByFieldId(mod, "name");
    if (nameNode == 0) {
      for (const id of db.ast.getDescendants(mod, $.identifier)) {
        nameNode = id;
        break;
      }
    }
    if (nameNode == 0 || !db.ast.textEquals(nameNode, "unit")) continue;

    const modClause = db.ast.getChildByFieldId(mod, "modification");
    const modScope = modClause != 0 ? modClause : mod;
    for (const str of db.ast.getDescendants(modScope)) {
      const st = db.ast.getType(str);
      if (
        ($.string_literal != 0 && st == $.string_literal) ||
        (db.ast.getFirstChild(str) == 0 && (db.ast.startsWith(str, '"') || db.ast.startsWith(str, "'")))
      ) {
        const parsed = parseStringLiteralNodeUnit(db, str);
        if (parsed != null) return parsed;
      }
    }
  }
  return null;
}

/**
 * Maps standard `Modelica.Units.SI` / `Modelica.SIunits` type identifiers to their parsed `SIUnit`.
 */
function parseStandardSITypeUnit(db: CodeGraph, id: u32): SIUnit | null {
  if (id == 0) return null;
  if (db.ast.textEquals(id, "Voltage") || db.ast.textEquals(id, "ElectricPotential")) return parseUnit("V");
  if (db.ast.textEquals(id, "Current") || db.ast.textEquals(id, "ElectricCurrent")) return parseUnit("A");
  if (db.ast.textEquals(id, "Resistance")) return parseUnit("Ohm");
  if (db.ast.textEquals(id, "Conductance")) return parseUnit("S");
  if (db.ast.textEquals(id, "Capacitance")) return parseUnit("F");
  if (db.ast.textEquals(id, "Inductance")) return parseUnit("H");
  if (db.ast.textEquals(id, "ElectricCharge")) return parseUnit("C");
  if (db.ast.textEquals(id, "MagneticFlux")) return parseUnit("Wb");
  if (db.ast.textEquals(id, "MagneticFluxDensity")) return parseUnit("T");
  if (db.ast.textEquals(id, "Time") || db.ast.textEquals(id, "Duration")) return parseUnit("s");
  if (
    db.ast.textEquals(id, "Length") ||
    db.ast.textEquals(id, "Position") ||
    db.ast.textEquals(id, "Distance") ||
    db.ast.textEquals(id, "Diameter") ||
    db.ast.textEquals(id, "Radius") ||
    db.ast.textEquals(id, "Thickness") ||
    db.ast.textEquals(id, "Height") ||
    db.ast.textEquals(id, "Width")
  ) {
    return parseUnit("m");
  }
  if (db.ast.textEquals(id, "Area")) return parseUnit("m2");
  if (db.ast.textEquals(id, "Volume")) return parseUnit("m3");
  if (db.ast.textEquals(id, "Velocity") || db.ast.textEquals(id, "Speed")) return parseUnit("m/s");
  if (db.ast.textEquals(id, "Acceleration")) return parseUnit("m/s2");
  if (db.ast.textEquals(id, "Mass")) return parseUnit("kg");
  if (db.ast.textEquals(id, "Density")) return parseUnit("kg/m3");
  if (db.ast.textEquals(id, "MomentOfInertia")) return parseUnit("kg.m2");
  if (db.ast.textEquals(id, "Force")) return parseUnit("N");
  if (db.ast.textEquals(id, "Torque")) return parseUnit("N.m");
  if (db.ast.textEquals(id, "Momentum")) return parseUnit("N.s");
  if (db.ast.textEquals(id, "AngularMomentum")) return parseUnit("kg.m2/s");
  if (
    db.ast.textEquals(id, "Pressure") ||
    db.ast.textEquals(id, "AbsolutePressure") ||
    db.ast.textEquals(id, "PressureDifference")
  ) {
    return parseUnit("Pa");
  }
  if (db.ast.textEquals(id, "Power") || db.ast.textEquals(id, "HeatFlowRate")) return parseUnit("W");
  if (db.ast.textEquals(id, "Energy") || db.ast.textEquals(id, "Work") || db.ast.textEquals(id, "Heat")) {
    return parseUnit("J");
  }
  if (db.ast.textEquals(id, "SpecificEnergy") || db.ast.textEquals(id, "SpecificEnthalpy")) return parseUnit("J/kg");
  if (
    db.ast.textEquals(id, "Temperature") ||
    db.ast.textEquals(id, "AbsoluteTemperature") ||
    db.ast.textEquals(id, "TemperatureDifference") ||
    db.ast.textEquals(id, "CelsiusTemperature")
  ) {
    return parseUnit("K");
  }
  if (db.ast.textEquals(id, "ThermalConductance")) return parseUnit("W/K");
  if (db.ast.textEquals(id, "ThermalResistance")) return parseUnit("K/W");
  if (db.ast.textEquals(id, "ThermalConductivity")) return parseUnit("W/(m.K)");
  if (db.ast.textEquals(id, "HeatTransferCoefficient")) return parseUnit("W/(m2.K)");
  if (db.ast.textEquals(id, "SpecificHeatCapacity") || db.ast.textEquals(id, "SpecificEntropy")) {
    return parseUnit("J/(kg.K)");
  }
  if (db.ast.textEquals(id, "HeatCapacity") || db.ast.textEquals(id, "Entropy")) return parseUnit("J/K");
  if (db.ast.textEquals(id, "Angle")) return parseUnit("rad");
  if (db.ast.textEquals(id, "AngularVelocity")) return parseUnit("rad/s");
  if (db.ast.textEquals(id, "AngularAcceleration")) return parseUnit("rad/s2");
  if (db.ast.textEquals(id, "Frequency")) return parseUnit("Hz");
  if (db.ast.textEquals(id, "MassFlowRate")) return parseUnit("kg/s");
  if (db.ast.textEquals(id, "VolumeFlowRate")) return parseUnit("m3/s");
  if (db.ast.textEquals(id, "DynamicViscosity")) return parseUnit("Pa.s");
  if (db.ast.textEquals(id, "KinematicViscosity")) return parseUnit("m2/s");
  if (db.ast.textEquals(id, "AmountOfSubstance")) return parseUnit("mol");
  if (db.ast.textEquals(id, "LuminousIntensity")) return parseUnit("cd");
  if (db.ast.textEquals(id, "LuminousFlux")) return parseUnit("lm");
  if (db.ast.textEquals(id, "Illuminance")) return parseUnit("lx");
  return null;
}

/**
 * Resolves a type specifier's SI unit via local `type` aliases or standard SI type names.
 */
function resolveTypeUnitFromSpec(db: CodeGraph, typeSpec: u32, $: ModelicaGrammarSymbols, depth: u32): SIUnit | null {
  if (typeSpec == 0 || depth > 4) return null;

  // 1. Check local `type Alias = Base(unit = "...")` definitions in the same CST
  const clsDef = findClassByName(db, typeSpec, $);
  if (clsDef != 0) {
    let shortSpec: u32 = 0;
    for (const scs of db.ast.getDescendants(clsDef, $.short_class_specifier)) {
      shortSpec = scs;
      break;
    }
    if (shortSpec != 0) {
      const aliasUnit = extractExplicitUnitModification(db, shortSpec, $);
      if (aliasUnit != null) return aliasUnit;

      let baseTs: u32 = 0;
      for (const ts of db.ast.getDescendants(shortSpec, $.type_specifier)) {
        baseTs = ts;
        break;
      }
      if (baseTs != 0) {
        const inherited = resolveTypeUnitFromSpec(db, baseTs, $, depth + 1);
        if (inherited != null) return inherited;
      }
    }
  }

  // 2. Fallback to standard Modelica SI type names on the leaf identifier (e.g., `SI.Torque`)
  let leafId: u32 = 0;
  for (const id of db.ast.getDescendants(typeSpec, $.identifier)) {
    leafId = id;
  }
  if (leafId == 0 && db.ast.getType(typeSpec) == $.identifier) {
    leafId = typeSpec;
  }
  return parseStandardSITypeUnit(db, leafId);
}

/**
 * Resolves the declared or inferred SI unit for a component declaration or clause.
 */
export function getComponentUnit(db: CodeGraph, compNode: u32, $: ModelicaGrammarSymbols): SIUnit | null {
  if (compNode == 0) return null;

  // 1. Explicit `(unit = "...")` modification directly on the component
  const explicitUnit = extractExplicitUnitModification(db, compNode, $);
  if (explicitUnit != null) return explicitUnit;

  // 2. Check type specifier (user `type` alias or standard SI types)
  let typeSpec: u32 = 0;
  for (const ts of db.ast.getDescendants(compNode, $.type_specifier)) {
    typeSpec = ts;
    break;
  }
  if (typeSpec == 0) {
    for (const anc of db.ast.getAncestors(compNode)) {
      const ancType = db.ast.getType(anc);
      if (ancType == $.component_clause || ancType == $.component_clause1) {
        for (const ts of db.ast.getDescendants(anc, $.type_specifier)) {
          typeSpec = ts;
          break;
        }
        break;
      }
    }
  }

  if (typeSpec != 0) {
    return resolveTypeUnitFromSpec(db, typeSpec, $, 0);
  }

  return null;
}

/**
 * Resolves the unit of a variable identifier (or dotted `comp.field`) in a class (including inherited classes).
 */
export function getVariableUnitInClass(
  db: CodeGraph,
  classNode: u32,
  identNode: u32,
  $: ModelicaGrammarSymbols,
): SIUnit | null {
  return getVariableUnitInClassDepth(db, classNode, identNode, $, 0);
}

function getVariableUnitInClassDepth(
  db: CodeGraph,
  classNode: u32,
  identNode: u32,
  $: ModelicaGrammarSymbols,
  depth: u32,
): SIUnit | null {
  if (classNode == 0 || identNode == 0 || depth > 4) return null;

  // Check for dotted component_reference (e.g., `pin.v`)
  if (db.ast.getType(identNode) != $.identifier) {
    let firstId: u32 = 0;
    let secondId: u32 = 0;
    let idCount: u32 = 0;
    for (const id of db.ast.getDescendants(identNode, $.identifier)) {
      if (idCount == 0) firstId = id;
      else if (idCount == 1) secondId = id;
      idCount++;
    }
    if (idCount >= 2 && firstId != 0 && secondId != 0) {
      const compDecl = findDeclInClass(db, classNode, firstId, $);
      if (compDecl != 0) {
        let compTypeSpec: u32 = 0;
        for (const anc of db.ast.getAncestors(compDecl)) {
          const at = db.ast.getType(anc);
          if (at == $.component_clause || at == $.component_clause1) {
            for (const ts of db.ast.getDescendants(anc, $.type_specifier)) {
              compTypeSpec = ts;
              break;
            }
            break;
          }
        }
        if (compTypeSpec != 0) {
          const subClass = findClassByName(db, compTypeSpec, $);
          if (subClass != 0) {
            const subUnit = getVariableUnitInClassDepth(db, subClass, secondId, $, depth + 1);
            if (subUnit != null) return subUnit;
          }
        }
      }
    }
  }

  let targetId = identNode;
  if (db.ast.getType(identNode) != $.identifier) {
    for (const id of db.ast.getDescendants(identNode, $.identifier)) {
      targetId = id;
      break;
    }
  }

  // 1. Direct declarations in classNode
  const decl = findDeclInClass(db, classNode, targetId, $);
  if (decl != 0) {
    return getComponentUnit(db, decl, $);
  }

  // 2. Inherited declarations via extends_clause
  if ($.extends_clause != 0) {
    for (const ext of db.ast.getDescendants(classNode, $.extends_clause)) {
      if (isDescendantOfInnerClass(db, ext, classNode, $)) continue;
      let extTs: u32 = 0;
      for (const ts of db.ast.getDescendants(ext, $.type_specifier)) {
        extTs = ts;
        break;
      }
      if (extTs != 0) {
        const baseCls = findClassByName(db, extTs, $);
        if (baseCls != 0 && baseCls != classNode) {
          const baseUnit = getVariableUnitInClassDepth(db, baseCls, targetId, $, depth + 1);
          if (baseUnit != null) return baseUnit;
        }
      }
    }
  }

  return null;
}

/**
 * Fast check if a class contains any unit modifications or SI-typed declarations.
 */
export function hasUnitInClass(db: CodeGraph, classNode: u32, $: ModelicaGrammarSymbols): boolean {
  if (classNode == 0) return false;
  let cached = db.ast.getCachedHasUnits(classNode);
  if (cached >= 0) return cached == 1;

  const comp = findComposition(db, classNode, $);
  if (comp != 0) {
    let sec = db.ast.getFirstChild(comp);
    while (sec != 0) {
      const sType = db.ast.getType(sec);
      if (sType != $.equation_section && sType != $.algorithm_section) {
        for (const decl of db.ast.getDescendants(sec, $.declaration)) {
          if (isDescendantOfInnerClass(db, decl, classNode, $)) continue;
          if (getComponentUnit(db, decl, $) != null) {
            db.ast.setCachedHasUnits(classNode, true);
            return true;
          }
        }
      }
      sec = db.ast.getNextSibling(sec);
    }
  } else {
    for (const decl of db.ast.getDescendants(classNode, $.declaration)) {
      if (isDescendantOfInnerClass(db, decl, classNode, $)) continue;
      if (getComponentUnit(db, decl, $) != null) {
        db.ast.setCachedHasUnits(classNode, true);
        return true;
      }
    }
  }
  if ($.extends_clause != 0) {
    for (const ext of db.ast.getDescendants(classNode, $.extends_clause)) {
      if (isDescendantOfInnerClass(db, ext, classNode, $)) continue;
      db.ast.setCachedHasUnits(classNode, true);
      return true;
    }
  }
  db.ast.setCachedHasUnits(classNode, false);
  return false;
}

/**
 * Attempts to parse a constant numeric exponent (e.g. `2`, `-1`, `(2)`, `(-2)`) for `^`.
 * Returns `NaN` when not a simple numeric literal.
 */
function tryParseNumericExponent(db: CodeGraph, node: u32, $: ModelicaGrammarSymbols): f64 {
  if (node == 0) return NaN;
  let cur = node;
  // Unwrap single-child or parenthesized wrappers
  for (let depth = 0; depth < 8; depth++) {
    const curType = db.ast.getType(cur);
    if (
      curType == $.unsigned_integer ||
      curType == $.unsigned_real ||
      curType == $.unsigned_number ||
      curType == $.number
    ) {
      break;
    }
    if (curType == $.primary || curType == $.lhs_primary) {
      const parenExpr = db.ast.getChildByFieldId(cur, "expression");
      if (parenExpr != 0) {
        cur = parenExpr;
        continue;
      }
    }
    const fc = db.ast.getFirstChild(cur);
    if (fc == 0) break;
    const sc = db.ast.getNextSibling(fc);
    if (sc == 0) {
      if (db.ast.getType(fc) == 0) break;
      cur = fc;
      continue;
    }
    const tc = db.ast.getNextSibling(sc);
    if (tc != 0 && db.ast.getNextSibling(tc) == 0 && db.ast.textEquals(fc, "(") && db.ast.textEquals(tc, ")")) {
      cur = sc;
      continue;
    }
    break;
  }

  for (const _id of db.ast.getDescendants(cur, $.identifier)) {
    return NaN;
  }
  for (const _cr of db.ast.getDescendants(cur, $.component_reference)) {
    return NaN;
  }
  if (!isPureNumericLiteralExpr(db, cur, $)) return NaN;
  return db.ast.parseReal(cur);
}

/**
 * Returns the Nth direct positional argument node (0-based) of a call node.
 */
function getPositionalArgNode(db: CodeGraph, callNode: u32, targetIndex: u32, $: ModelicaGrammarSymbols): u32 {
  if (callNode == 0) return 0;
  let idx: u32 = 0;
  if ($.function_argument != 0) {
    for (const arg of db.ast.getDescendants(callNode, $.function_argument)) {
      let nested = false;
      for (const anc of db.ast.getAncestors(arg, 0, callNode)) {
        if (anc == arg) continue;
        if (anc == callNode) break;
        const at = db.ast.getType(anc);
        if (at == $.function_call || (at == $.primary && getCallCalleeNode(db, anc, $) != 0)) {
          nested = true;
          break;
        }
      }
      if (nested) continue;
      if (idx == targetIndex) return arg;
      idx++;
    }
  }
  return 0;
}

/**
 * Recursively infers the SI unit of an AST expression.
 */
export function inferExprUnit(
  db: CodeGraph,
  exprNode: u32,
  $: ModelicaGrammarSymbols,
  classNode: u32 = 0,
): SIUnit | null {
  if (exprNode == 0) return null;
  const nodeType = db.ast.getType(exprNode);

  // 0. Unwrap single-child or parenthesized `(inner)` wrappers
  if (nodeType == $.primary || nodeType == $.lhs_primary) {
    const parenExpr = db.ast.getChildByFieldId(exprNode, "expression");
    if (parenExpr != 0) {
      return inferExprUnit(db, parenExpr, $, classNode);
    }
  }
  const firstChild = db.ast.getFirstChild(exprNode);
  if (firstChild != 0) {
    const secondChild = db.ast.getNextSibling(firstChild);
    if (secondChild == 0) {
      const unwrapped = inferExprUnit(db, firstChild, $, classNode);
      if (unwrapped != null) return unwrapped;
    } else {
      const thirdChild = db.ast.getNextSibling(secondChild);
      if (
        thirdChild != 0 &&
        db.ast.getNextSibling(thirdChild) == 0 &&
        db.ast.textEquals(firstChild, "(") &&
        db.ast.textEquals(thirdChild, ")")
      ) {
        return inferExprUnit(db, secondChild, $, classNode);
      }
      // Unary `+x` or `-x`
      if (thirdChild == 0 && (db.ast.textEquals(firstChild, "-") || db.ast.textEquals(firstChild, "+"))) {
        return inferExprUnit(db, secondChild, $, classNode);
      }
    }
  }

  // 1. Numbers / Literals
  if (nodeType == $.unsigned_real || nodeType == $.unsigned_integer || nodeType == $.number) {
    return createDimensionless();
  }

  // 2. Component references / identifiers
  if (nodeType == $.component_reference || nodeType == $.identifier) {
    if (classNode != 0) {
      const u = getVariableUnitInClass(db, classNode, exprNode, $);
      if (u != null) return u;
    }
    return null;
  }

  // 3. Built-in / operator function calls: der(x), sqrt(x), trig/exp/log, abs/pre/sample/etc.
  if (
    nodeType == $.primary ||
    nodeType == $.function_call ||
    nodeType == $.call_expression ||
    db.ast.startsWith(exprNode, "der")
  ) {
    const callee = getCallCalleeNode(db, exprNode, $);
    let isDer = false;
    if (callee != 0 && db.ast.textEquals(callee, "der")) {
      isDer = true;
    } else if (
      callee == 0 &&
      firstChild != 0 &&
      (db.ast.textEquals(firstChild, "der") || db.ast.startsWith(firstChild, "der"))
    ) {
      isDer = true;
    }
    if (isDer) {
      const arg0 = getPositionalArgNode(db, exprNode, 0, $);
      if (arg0 != 0) {
        const u = inferExprUnit(db, arg0, $, classNode);
        if (u != null) {
          const sUnit = parseUnit("s");
          return sUnit != null ? unitDivide(u, sUnit) : u;
        }
      }
      for (const arg of db.ast.getDescendants(exprNode, $.component_reference)) {
        const u = inferExprUnit(db, arg, $, classNode);
        if (u != null) {
          const sUnit = parseUnit("s");
          return sUnit != null ? unitDivide(u, sUnit) : u;
        }
      }
    }

    if (callee != 0) {
      if (
        db.ast.textEquals(callee, "sin") ||
        db.ast.textEquals(callee, "cos") ||
        db.ast.textEquals(callee, "tan") ||
        db.ast.textEquals(callee, "asin") ||
        db.ast.textEquals(callee, "acos") ||
        db.ast.textEquals(callee, "atan") ||
        db.ast.textEquals(callee, "atan2") ||
        db.ast.textEquals(callee, "sinh") ||
        db.ast.textEquals(callee, "cosh") ||
        db.ast.textEquals(callee, "tanh") ||
        db.ast.textEquals(callee, "exp") ||
        db.ast.textEquals(callee, "log") ||
        db.ast.textEquals(callee, "log10") ||
        db.ast.textEquals(callee, "sign")
      ) {
        return createDimensionless();
      }
      if (db.ast.textEquals(callee, "sqrt")) {
        const arg0 = getPositionalArgNode(db, exprNode, 0, $);
        if (arg0 != 0) {
          const u = inferExprUnit(db, arg0, $, classNode);
          if (u != null) return unitPower(u, 0.5);
        }
      }
      if (
        db.ast.textEquals(callee, "abs") ||
        db.ast.textEquals(callee, "pre") ||
        db.ast.textEquals(callee, "previous") ||
        db.ast.textEquals(callee, "hold") ||
        db.ast.textEquals(callee, "sample") ||
        db.ast.textEquals(callee, "subSample") ||
        db.ast.textEquals(callee, "superSample") ||
        db.ast.textEquals(callee, "shiftSample") ||
        db.ast.textEquals(callee, "backSample") ||
        db.ast.textEquals(callee, "noEvent") ||
        db.ast.textEquals(callee, "min") ||
        db.ast.textEquals(callee, "max")
      ) {
        const arg0 = getPositionalArgNode(db, exprNode, 0, $);
        if (arg0 != 0) {
          return inferExprUnit(db, arg0, $, classNode);
        }
      }
      if (db.ast.textEquals(callee, "smooth")) {
        const arg1 = getPositionalArgNode(db, exprNode, 1, $);
        if (arg1 != 0) {
          return inferExprUnit(db, arg1, $, classNode);
        }
      }
    }
  }

  // 4. Conditional if-expression (`if cond then e1 else e2`)
  if (firstChild != 0 && db.ast.textEquals(firstChild, "if")) {
    let sawThen = false;
    let sib = db.ast.getNextSibling(firstChild);
    while (sib != 0) {
      if (db.ast.textEquals(sib, "then")) {
        sawThen = true;
      } else if (sawThen && db.ast.getType(sib) != 0) {
        const thenUnit = inferExprUnit(db, sib, $, classNode);
        if (thenUnit != null) return thenUnit;
        sawThen = false;
      } else if (db.ast.textEquals(sib, "else")) {
        const elseNode = db.ast.getNextSibling(sib);
        if (elseNode != 0) return inferExprUnit(db, elseNode, $, classNode);
      }
      sib = db.ast.getNextSibling(sib);
    }
  }

  // 5. Binary Expressions (+, -, *, /, ^)
  const left = db.ast.getChildByFieldId(exprNode, "left");
  const right = db.ast.getChildByFieldId(exprNode, "right");
  if (left != 0 && right != 0) {
    const op = db.ast.getNextSibling(left);
    if (op != 0) {
      if (db.ast.textEquals(op, "^") || db.ast.textEquals(op, ".^")) {
        const u1 = inferExprUnit(db, left, $, classNode);
        const exp = tryParseNumericExponent(db, right, $);
        if (u1 != null && !isNaN(exp)) return unitPower(u1, exp);
        return null;
      }
      const u1 = inferExprUnit(db, left, $, classNode);
      const u2 = inferExprUnit(db, right, $, classNode);

      if (db.ast.textEquals(op, "*") || db.ast.textEquals(op, ".*")) {
        if (u1 != null && u2 != null) return unitMultiply(u1, u2);
        return u1 != null ? u1 : u2;
      }
      if (db.ast.textEquals(op, "/") || db.ast.textEquals(op, "./")) {
        if (u1 != null && u2 != null) return unitDivide(u1, u2);
        if (u1 != null) return u1;
        if (u2 != null) return unitPower(u2, -1);
      }
      if (
        db.ast.textEquals(op, "+") ||
        db.ast.textEquals(op, "-") ||
        db.ast.textEquals(op, ".+") ||
        db.ast.textEquals(op, ".-")
      ) {
        if (isPureNumericLiteralExpr(db, left, $) && u2 != null) return u2;
        if (isPureNumericLiteralExpr(db, right, $) && u1 != null) return u1;
        return u1 != null ? u1 : u2;
      }
    }
  }

  const child1 = db.ast.getFirstChild(exprNode);
  if (child1 != 0) {
    let opNode: u32 = 0;
    let child2: u32 = 0;
    let sib = db.ast.getNextSibling(child1);
    while (sib != 0) {
      if (opNode == 0) {
        if (
          db.ast.textEquals(sib, "+") ||
          db.ast.textEquals(sib, "-") ||
          db.ast.textEquals(sib, ".+") ||
          db.ast.textEquals(sib, ".-") ||
          db.ast.textEquals(sib, "*") ||
          db.ast.textEquals(sib, ".*") ||
          db.ast.textEquals(sib, "/") ||
          db.ast.textEquals(sib, "./") ||
          db.ast.textEquals(sib, "^") ||
          db.ast.textEquals(sib, ".^")
        ) {
          opNode = sib;
        }
      } else if (child2 == 0 && db.ast.getType(sib) != 0) {
        child2 = sib;
        break;
      }
      sib = db.ast.getNextSibling(sib);
    }

    if (child2 != 0 && opNode != 0) {
      if (db.ast.textEquals(opNode, "^") || db.ast.textEquals(opNode, ".^")) {
        const u1 = inferExprUnit(db, child1, $, classNode);
        const exp = tryParseNumericExponent(db, child2, $);
        if (u1 != null && !isNaN(exp)) return unitPower(u1, exp);
        return null;
      }
      const u1 = inferExprUnit(db, child1, $, classNode);
      const u2 = inferExprUnit(db, child2, $, classNode);

      if (
        db.ast.textEquals(opNode, "+") ||
        db.ast.textEquals(opNode, "-") ||
        db.ast.textEquals(opNode, ".+") ||
        db.ast.textEquals(opNode, ".-")
      ) {
        if (isPureNumericLiteralExpr(db, child1, $) && u2 != null) return u2;
        if (isPureNumericLiteralExpr(db, child2, $) && u1 != null) return u1;
        return u1 != null ? u1 : u2;
      }
      if (db.ast.textEquals(opNode, "*") || db.ast.textEquals(opNode, ".*")) {
        if (u1 != null && u2 != null) return unitMultiply(u1, u2);
        return u1 != null ? u1 : u2;
      }
      if (db.ast.textEquals(opNode, "/") || db.ast.textEquals(opNode, "./")) {
        if (u1 != null && u2 != null) return unitDivide(u1, u2);
        if (u1 != null) return u1;
        if (u2 != null) return unitPower(u2, -1);
      }
    }
  }

  // 6. Direct fallback for component reference within expression
  if (classNode != 0) {
    let crFound: u32 = 0;
    for (const cr of db.ast.getDescendants(exprNode, $.component_reference)) {
      crFound = cr;
      break;
    }
    if (crFound != 0) {
      let isOp = false;
      for (const op of db.ast.getDescendants(exprNode)) {
        if (
          db.ast.textEquals(op, "+") ||
          db.ast.textEquals(op, "-") ||
          db.ast.textEquals(op, "*") ||
          db.ast.textEquals(op, "/") ||
          db.ast.textEquals(op, "^")
        ) {
          isOp = true;
          break;
        }
      }
      if (!isOp) {
        const u = getVariableUnitInClass(db, classNode, crFound, $);
        if (u != null) return u;
      }
    }
  }

  return null;
}

/**
 * Returns true if any additive subexpression (`a + b` or `a - b`) inside `exprNode`
 * combines two non-literal expressions with incompatible SI units.
 */
export function hasInternalUnitMismatch(
  db: CodeGraph,
  exprNode: u32,
  $: ModelicaGrammarSymbols,
  classNode: u32,
): boolean {
  if (exprNode == 0 || classNode == 0) return false;
  for (const sub of db.ast.getDescendants(exprNode)) {
    const left = db.ast.getChildByFieldId(sub, "left");
    const right = db.ast.getChildByFieldId(sub, "right");
    let lhs: u32 = left;
    let rhs: u32 = right;
    let op: u32 = lhs != 0 ? db.ast.getNextSibling(lhs) : 0;

    if (lhs == 0 || rhs == 0) {
      const c1 = db.ast.getFirstChild(sub);
      if (c1 != 0) {
        let sib = db.ast.getNextSibling(c1);
        let opCand: u32 = 0;
        let c2: u32 = 0;
        while (sib != 0) {
          if (opCand == 0) {
            if (
              db.ast.textEquals(sib, "+") ||
              db.ast.textEquals(sib, "-") ||
              db.ast.textEquals(sib, ".+") ||
              db.ast.textEquals(sib, ".-")
            ) {
              opCand = sib;
            }
          } else if (db.ast.getType(sib) != 0) {
            c2 = sib;
            break;
          }
          sib = db.ast.getNextSibling(sib);
        }
        if (opCand != 0 && c2 != 0) {
          lhs = c1;
          op = opCand;
          rhs = c2;
        }
      }
    }

    if (
      lhs != 0 &&
      rhs != 0 &&
      op != 0 &&
      (db.ast.textEquals(op, "+") ||
        db.ast.textEquals(op, "-") ||
        db.ast.textEquals(op, ".+") ||
        db.ast.textEquals(op, ".-"))
    ) {
      if (!isPureNumericLiteralExpr(db, lhs, $) && !isPureNumericLiteralExpr(db, rhs, $)) {
        const u1 = inferExprUnit(db, lhs, $, classNode);
        const u2 = inferExprUnit(db, rhs, $, classNode);
        if (u1 != null && u2 != null && !unitsCompatible(u1, u2)) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Returns true if `exprNode` is a pure numeric literal expression (e.g., `1.25`, `-0.5`, `298.15`)
 * containing a numeric literal and no identifiers or component references.
 * Per Modelica Language Specification §19.1, numeric literals are unit-polymorphic when
 * bound to or equated with a typed physical quantity.
 */
export function isPureNumericLiteralExpr(db: CodeGraph, exprNode: u32, $: ModelicaGrammarSymbols): boolean {
  if (exprNode == 0) return false;
  const t = db.ast.getType(exprNode);
  if (t == $.unsigned_real || t == $.unsigned_integer || t == $.unsigned_number || t == $.number) {
    return true;
  }
  if (t == $.identifier || t == $.component_reference) {
    return false;
  }
  let hasNumber = false;
  for (const d of db.ast.getDescendants(exprNode)) {
    const dt = db.ast.getType(d);
    if (dt == $.identifier || dt == $.component_reference) {
      return false;
    }
    if (dt == $.unsigned_real || dt == $.unsigned_integer || dt == $.unsigned_number || dt == $.number) {
      hasNumber = true;
    }
  }
  return hasNumber;
}
