// SPDX-License-Identifier: AGPL-3.0-or-later

import { Cst } from "../../../src-gen/bindings.js";
import { stripLeadingEquals, stripOuterDoubleQuotes } from "../../flattener/expressions/index.js";
import { formatUnit } from "../svg.js";
import type { ModelicaClassInstance, ModelicaComponentInstance } from "../types.js";
import {
  asDataSyntaxNode,
  extractNamedModAssignmentFallback,
  formatPropertyValue,
  matchesCiKeywordAt,
  readValueAfterEqualsExcluding,
  stripAnnotationsAndComments,
  stripQuotes,
  type DataSyntaxNode,
} from "./shared.js";

function findArgsInCst(node: DataSyntaxNode | null | undefined): DataSyntaxNode[] {
  const results: DataSyntaxNode[] = [];
  if (!node) return results;
  if (
    Cst.AnnotationClause.is(asDataSyntaxNode(node)) ||
    node.type === "annotation_clause" ||
    node.type === "AnnotationClause"
  ) {
    return results;
  }
  if (Cst.Argument.is(asDataSyntaxNode(node)) || node.type === "argument" || node.typeId === 134) {
    results.push(node);
    return results;
  }
  for (const ch of node.children || []) {
    results.push(...findArgsInCst(ch));
  }
  return results;
}

function findElemModInCst(node: DataSyntaxNode | null | undefined): DataSyntaxNode | null {
  if (!node) return null;
  if (Cst.ElementModification.is(asDataSyntaxNode(node)) || node.type === "element_modification" || node.typeId === 136)
    return node;
  for (const ch of node.children || []) {
    const found = findElemModInCst(ch);
    if (found) return found;
  }
  return null;
}

function findNameInCst(node: DataSyntaxNode | null | undefined): DataSyntaxNode | null {
  if (!node) return null;
  if (Cst.Identifier.is(asDataSyntaxNode(node)) || node.type === "identifier" || node.type === "name") return node;
  for (const ch of node.children || []) {
    const found = findNameInCst(ch);
    if (found) return found;
  }
  return null;
}

function findClassModInCst(node: DataSyntaxNode | null | undefined): DataSyntaxNode | null {
  if (!node) return null;
  if (Cst.ClassModification.is(asDataSyntaxNode(node)) || node.type === "class_modification" || node.typeId === 132)
    return node;
  for (const ch of node.children || []) {
    const found = findClassModInCst(ch);
    if (found) return found;
  }
  return null;
}

function findDeclarationsInCst(node: DataSyntaxNode | null | undefined): DataSyntaxNode[] {
  const results: DataSyntaxNode[] = [];
  if (!node) return results;
  if (
    Cst.AnnotationClause.is(asDataSyntaxNode(node)) ||
    node.type === "annotation_clause" ||
    node.type === "AnnotationClause"
  ) {
    return results;
  }
  if (Cst.Declaration.is(asDataSyntaxNode(node)) || node.type === "declaration") {
    results.push(node);
    return results;
  }
  for (const ch of node.children || []) {
    results.push(...findDeclarationsInCst(ch));
  }
  return results;
}

export function extractCstModifierValue(cstNode: unknown, paramName: string): string | undefined {
  const node = cstNode as DataSyntaxNode | null | undefined;
  if (!node || !paramName) return undefined;
  if (typeof node.tree?.sourceCode === "string") {
    const src: string = node.tree.sourceCode;
    const sIdx = node.startIndex ?? 0;
    const eIdx = node.endIndex ?? src.length;
    const pos = src.indexOf(paramName, sIdx);
    if (pos === -1 || pos >= eIdx) return undefined;
  }

  // 1. Direct declaration binding: e.g. parameter Real R = 100
  const decls =
    Cst.Declaration.is(asDataSyntaxNode(node)) || node.type === "declaration" ? [node] : findDeclarationsInCst(node);
  for (const decl of decls) {
    const nameNode =
      (Cst.Declaration.is(asDataSyntaxNode(decl)) ? Cst.Declaration.name(asDataSyntaxNode(decl)) : null) ??
      findNameInCst(decl);
    const nameNodeData = nameNode as DataSyntaxNode | null;
    const identifier =
      nameNodeData?.text?.trim() ??
      nameNodeData?.name ??
      (typeof nameNodeData?.value === "string" ? nameNodeData.value : undefined);
    if (identifier === paramName) {
      const valModNode =
        (Cst.Declaration.is(asDataSyntaxNode(decl)) ? Cst.Declaration.modification(asDataSyntaxNode(decl)) : null) ??
        (decl.children || []).find((c) => Cst.Modification.is(asDataSyntaxNode(c)) || c.type === "modification");
      if (valModNode) {
        const rawVal = (valModNode as DataSyntaxNode).value;
        const text = valModNode.text?.trim() ?? (typeof rawVal === "string" ? rawVal : undefined);
        if (text?.startsWith("=")) {
          return stripLeadingEquals(text);
        }
        if (text && !text.startsWith("(") && !text.startsWith("{")) {
          return text;
        }
      }
    }
  }

  // 2. Class modification arguments: e.g. Resistor R(R = 100)
  const args = findArgsInCst(node);
  for (const arg of args) {
    const elemMod = findElemModInCst(arg);
    if (!elemMod) continue;

    const nameNode =
      (Cst.ElementModification.is(asDataSyntaxNode(elemMod))
        ? Cst.ElementModification.name(asDataSyntaxNode(elemMod))
        : null) ?? findNameInCst(elemMod);
    const nameNodeData = nameNode as DataSyntaxNode | null;
    const identifier =
      nameNodeData?.text?.trim() ??
      nameNodeData?.name ??
      (typeof nameNodeData?.value === "string" ? nameNodeData.value : undefined);
    if (identifier === paramName) {
      const valModNode =
        (Cst.ElementModification.is(asDataSyntaxNode(elemMod))
          ? Cst.ElementModification.modification(asDataSyntaxNode(elemMod))
          : null) ??
        (elemMod.children || []).find((c) => Cst.Modification.is(asDataSyntaxNode(c)) || c.type === "modification");
      if (valModNode) {
        const rawVal = (valModNode as DataSyntaxNode).value;
        const text = valModNode.text?.trim() ?? (typeof rawVal === "string" ? rawVal : undefined);
        if (text?.startsWith("=")) {
          return stripLeadingEquals(text);
        }
        return text;
      }
    }
  }
  return undefined;
}

export function extractCstNestedModifierValue(
  cstNode: unknown,
  paramName: string,
  subParamName: string,
): string | undefined {
  const node = cstNode as DataSyntaxNode | null | undefined;
  if (!node || !paramName) return undefined;
  if (typeof node.tree?.sourceCode === "string") {
    const src: string = node.tree.sourceCode;
    const sIdx = node.startIndex ?? 0;
    const eIdx = node.endIndex ?? src.length;
    const pos = src.indexOf(paramName, sIdx);
    if (pos === -1 || pos >= eIdx) return undefined;
  }
  // 1. Direct dotted notation: e.g. V.start = 5
  const dotted = extractCstModifierValue(node, `${paramName}.${subParamName}`);
  if (dotted) return dotted;

  // 2. Nested class modification: e.g. V(start = 5)
  const args = findArgsInCst(node);
  for (const arg of args) {
    const elemMod = findElemModInCst(arg);
    if (!elemMod) continue;
    const nameNode = findNameInCst(elemMod);
    if (nameNode && nameNode.text?.trim() === paramName) {
      const classMod = findClassModInCst(elemMod);
      if (classMod) {
        const nestedVal = extractCstModifierValue(classMod, subParamName);
        if (nestedVal) return nestedVal;
      }
    }
  }
  return undefined;
}

export function parseIfThenElse(expr: string): { cond: string; thenVal: string; elseVal: string } | null {
  const trimmed = expr.trim();
  if (!matchesCiKeywordAt(trimmed, 0, "if")) return null;

  let pos = 2;
  const len = trimmed.length;
  let parenDepth = 0;
  let ifDepth = 1;
  let inString = false;
  let thenStart = -1;
  let thenEnd = -1;
  let elseStart = -1;

  while (pos < len) {
    const ch = trimmed[pos]!;

    if (inString) {
      if (ch === "\\") {
        pos += 2;
        continue;
      }
      if (ch === '"') {
        inString = false;
      }
      pos++;
      continue;
    }

    if (ch === '"') {
      inString = true;
      pos++;
      continue;
    }

    if (ch === "(") {
      parenDepth++;
      pos++;
      continue;
    }
    if (ch === ")") {
      if (parenDepth > 0) parenDepth--;
      pos++;
      continue;
    }

    if (parenDepth === 0) {
      if (matchesCiKeywordAt(trimmed, pos, "if")) {
        ifDepth++;
        pos += 2;
        continue;
      }
      if (matchesCiKeywordAt(trimmed, pos, "then")) {
        if (ifDepth === 1 && thenStart === -1) {
          thenStart = pos + 4;
        }
        pos += 4;
        continue;
      }
      if (matchesCiKeywordAt(trimmed, pos, "else")) {
        if (ifDepth === 1 && thenStart !== -1 && elseStart === -1) {
          thenEnd = pos;
          elseStart = pos + 4;
        } else if (ifDepth > 1) {
          ifDepth--;
        }
        pos += 4;
        continue;
      }
    }

    pos++;
  }

  if (thenStart !== -1 && elseStart !== -1) {
    const cond = trimmed.slice(2, thenStart - 4).trim();
    const thenVal = trimmed.slice(thenStart, thenEnd).trim();
    const elseVal = trimmed.slice(elseStart).trim();
    return { cond, thenVal, elseVal };
  }

  return null;
}

export function resolveElementUnit(element: unknown): string | undefined {
  if (!element || typeof element !== "object") return undefined;
  const el = element as {
    modification?: { getModificationArgument?: (n: string) => { expression?: unknown } };
    classInstance?: {
      name?: string;
      modification?: { getModificationArgument?: (n: string) => { expression?: unknown } };
    };
    declaration?: { metadata?: { unit?: unknown; typeSpecifier?: string } };
    unit?: unknown;
  };
  const unitExpr =
    el.modification?.getModificationArgument?.("unit")?.expression ??
    el.classInstance?.modification?.getModificationArgument?.("unit")?.expression;
  const rawUnitVal = formatPropertyValue(unitExpr);
  const rawUnit = rawUnitVal !== undefined ? stripOuterDoubleQuotes(rawUnitVal) : undefined;
  if (rawUnit) return formatUnit(rawUnit);

  const metaUnit = el.declaration?.metadata?.unit ?? el.unit;
  if (typeof metaUnit === "string" && metaUnit.length > 0) return formatUnit(metaUnit);

  const typeSpec = el.declaration?.metadata?.typeSpecifier ?? el.classInstance?.name ?? "";
  if (typeSpec.includes("LinearTemperatureCoefficient")) return "1/K";
  if (typeSpec.includes("Resistance")) return "Ω";
  if (typeSpec.includes("Inductance")) return "H";
  if (typeSpec.includes("Capacitance")) return "F";
  if (typeSpec.includes("Voltage") || typeSpec.includes("Potential")) return "V";
  if (typeSpec.includes("Current")) return "A";
  if (typeSpec.includes("TemperatureSlope")) return "K/s";
  if (typeSpec.includes("Temperature")) return "K";
  if (typeSpec.includes("Time")) return "s";
  if (typeSpec.includes("Frequency")) return "Hz";
  if (typeSpec.includes("Power")) return "W";
  return undefined;
}

export function evalMacroCondition(
  cond: string,
  classInstance?: ModelicaClassInstance,
  componentInstance?: ModelicaComponentInstance,
): boolean {
  let c = cond.trim();
  let negate = false;
  if (c.startsWith("not ")) {
    negate = true;
    c = c.slice(4).trim();
  }

  // Equality or comparison operator: ==, !=, <=, >=, <, >
  const comparisonOps = ["==", "!=", "<=", ">=", "<", ">"];
  for (const op of comparisonOps) {
    if (c.includes(op)) {
      const parts = c.split(op).map((s) => s.trim());
      if (parts.length === 2) {
        const lhs = stripQuotes(evaluateMacroExpression(parts[0]!, classInstance, componentInstance));
        const rhs = stripQuotes(evaluateMacroExpression(parts[1]!, classInstance, componentInstance));
        let res = false;
        if (op === "==") res = lhs === rhs;
        else if (op === "!=") res = lhs !== rhs;
        else if (op === "<=") res = parseFloat(lhs) <= parseFloat(rhs);
        else if (op === ">=") res = parseFloat(lhs) >= parseFloat(rhs);
        else if (op === "<") res = parseFloat(lhs) < parseFloat(rhs);
        else if (op === ">") res = parseFloat(lhs) > parseFloat(rhs);
        return negate ? !res : res;
      }
    }
  }

  // Single identifier or literal
  const val = evaluateMacroExpression(c, classInstance, componentInstance);
  const normalized = val.trim().toLowerCase();
  const truthy = normalized === "true" || normalized === "1" || normalized === "yes";
  return negate ? !truthy : truthy;
}

export function evaluateMacroExpression(
  expr: string,
  classInstance?: ModelicaClassInstance,
  componentInstance?: ModelicaComponentInstance,
): string {
  const trimmed = expr.trim();
  const ifBranch = parseIfThenElse(trimmed);
  if (ifBranch) {
    const isTrue = evalMacroCondition(ifBranch.cond, classInstance, componentInstance);
    const chosen = isTrue ? ifBranch.thenVal : ifBranch.elseVal;
    return stripQuotes(evaluateMacroExpression(chosen, classInstance, componentInstance));
  }

  const name = trimmed.startsWith("%") ? trimmed.slice(1) : trimmed;
  // 1. Check if the specific component instance overrides this parameter
  let compVal: string | undefined;
  const compNode = componentInstance as
    | {
        cstNode?: DataSyntaxNode;
        abstractSyntaxNode?: DataSyntaxNode;
        modification?: { getModificationArgument?: (n: string) => { expression?: unknown } };
        text?: string;
      }
    | undefined;
  const compCst = compNode?.cstNode ?? compNode?.abstractSyntaxNode;
  if (compCst) {
    compVal = extractCstModifierValue(compCst, name);
    if (!compVal) {
      const nonAnnChildren = (compCst.children || []).filter(
        (c) => c.type !== "annotation_clause" && c.type !== "AnnotationClause",
      );
      for (const ch of nonAnnChildren) {
        compVal = extractCstModifierValue(ch, name);
        if (compVal) break;
      }
    }
    if (!compVal && typeof compCst.text === "string") {
      const sanitized = stripAnnotationsAndComments(compCst.text);
      const extracted = extractNamedModAssignmentFallback(sanitized, name, true);
      if (extracted) {
        compVal = extracted;
      }
    }
  }

  if (!compVal && componentInstance) {
    const compArgExpr = compNode?.modification?.getModificationArgument?.(name)?.expression;
    compVal = formatPropertyValue(compArgExpr);
    if (!compVal && typeof compNode?.text === "string") {
      const sanitized = stripAnnotationsAndComments(compNode.text);
      const extracted = extractNamedModAssignmentFallback(sanitized, name, true);
      if (extracted) {
        compVal = extracted;
      }
    }
    const compInstanceVals = (componentInstance as { values?: Record<string, unknown> }).values;
    if (!compVal && compInstanceVals && compInstanceVals[name] !== undefined) {
      compVal = String(compInstanceVals[name]);
    }
  }

  const resolveNameFn = classInstance?.["resolveName"] as ((parts: string[]) => unknown) | undefined;
  const namedElement = typeof resolveNameFn === "function" ? resolveNameFn.call(classInstance, name.split(".")) : null;

  // 2. Check if the class provides a default value for this parameter
  let elemVal: string | undefined;
  if (!compVal && namedElement) {
    const elemObj = namedElement as {
      value?: unknown;
      cstNode?: { text?: string };
      abstractSyntaxNode?: { text?: string };
      modification?: { expression?: unknown; getModificationArgument?: (n: string) => { expression?: unknown } };
    };
    elemVal = formatPropertyValue(elemObj.value);
    if (!elemVal) {
      const elemCst = elemObj.cstNode ?? elemObj.abstractSyntaxNode;
      if (elemCst) {
        elemVal = extractCstModifierValue(elemCst, "start") ?? extractCstModifierValue(elemCst, name);
        if (!elemVal && typeof elemCst.text === "string" && elemCst.text.includes("=")) {
          const cleanText = stripAnnotationsAndComments(elemCst.text);
          const extracted = readValueAfterEqualsExcluding(cleanText, ";", true);
          if (extracted) {
            elemVal = extracted;
          }
        }
      } else {
        const elemMod = elemObj.modification;
        const elemExpr = elemMod?.expression ?? elemMod?.getModificationArgument?.("start")?.expression;
        elemVal = formatPropertyValue(elemExpr);
      }
    }
  }

  const finalVal = compVal ?? elemVal;

  const resolvedUnit = resolveElementUnit(namedElement);
  const unitString = resolvedUnit ? " " + resolvedUnit : "";

  if (finalVal !== undefined && finalVal !== "") {
    // Per Modelica Spec 18.6.5.5, enumeration values in `%var` text macros display the
    // unqualified enumeration literal name (e.g. "PID" instead of "Modelica.Blocks.Types.SimpleController.PID").
    if (!resolvedUnit && /^\.?[A-Z]\w*(?:\.[A-Za-z_]\w*)+$/.test(finalVal)) {
      return finalVal.slice(finalVal.lastIndexOf(".") + 1);
    }
    return finalVal + unitString;
  }

  if ((name.startsWith('"') && name.endsWith('"')) || (name.startsWith("'") && name.endsWith("'"))) {
    return name.slice(1, -1);
  }

  if (trimmed.startsWith("%")) {
    return "";
  }

  return name;
}
