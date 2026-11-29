// SPDX-License-Identifier: AGPL-3.0-or-later

import { error, type LintResult } from "@modelscript/dsl";
import {
  checkPortPlugCompatibility,
  extractPortSignature,
  isNamespaceLikeSymbol,
  isRelationshipOrImportSymbol,
  isTypeLikeSymbol,
  splitQualifiedPath,
  WorkspaceTypeRegistry,
  type QueryDB,
  type SymbolEntry,
} from "@modelscript/runtime";
import { kermlStdlibEntries } from "../src-gen/kerml-snapshot.js";
import {
  collectCstLeaves,
  parseSysmlSource,
  readDottedChainFromLeaves,
  stripLeadingTilde,
  stripNamespaceWildcard,
  type CstLeaf,
} from "./cst-utils.js";
import { KNOWN_DIMENSIONS } from "./dimensions.js";
import { SysML2ErrorCode } from "./errors.js";
import type { SysmlCstNode } from "./flattener/cst-lowerer.js";

let _sharedTypeRegistry: WorkspaceTypeRegistry | undefined;
function getSharedTypeRegistry(): WorkspaceTypeRegistry {
  if (!_sharedTypeRegistry) _sharedTypeRegistry = new WorkspaceTypeRegistry();
  return _sharedTypeRegistry;
}

const STDLIB_PACKAGES = new Set<string>([
  "ScalarValues",
  "Base",
  "CoreTypes",
  "Collections",
  "Control",
  "Transfers",
  "Performances",
  "ISQ",
  "ISQBase",
  "ISQSpaceTime",
  "ISQMechanics",
  "ISQThermodynamics",
  "ISQElectromagnetism",
  "ISQAcoustics",
  "ISQOptics",
  "ISQLight",
  "ISQChemistryMolecular",
  "ISQAtomicNuclear",
  "VectorValues",
  "SI",
  "SIBaseUnits",
  "SIDerivedUnits",
  "USCustomaryUnits",
  "CauseAndEffect",
  "SpatialFrames",
  "StateMachines",
  "KerML",
  "SysML",
  "Occurrences",
  "Objects",
  "Links",
  "Clocks",
  "Triggers",
  "Parts",
  "Ports",
  "Connections",
  "Interfaces",
  "Items",
  "Allocations",
  "Actions",
  "Calculations",
  "Constraints",
  "Requirements",
  "Cases",
  "AnalysisCases",
  "VerificationCases",
  "UseCases",
  "Views",
  "Metadata",
  "Quantities",
  "MeasurementReferences",
  "UnitsAndScales",
  "VectorCalculations",
  "NumericalFunctions",
  "TrigFunctions",
  "SequenceFunctions",
  "DataFunctions",
  "ControlFunctions",
  "StandardLibrary",
  "Kernel",
]);

const STDLIB_SYMBOLS = new Set<string>([
  "Real",
  "Integer",
  "Boolean",
  "String",
  "Natural",
  "Positive",
  "UnlimitedNatural",
  "Complex",
  "Rational",
  "Anything",
  "Element",
  "Feature",
  "Type",
  "Classifier",
  "DataType",
  "Class",
  "Structure",
  "Behavior",
  "Occurrence",
  "Life",
  "Snapshot",
  "Link",
  "Relationship",
  "Association",
  "Connector",
  "Interface",
  "Metadata",
  "Object",
  "Part",
  "Item",
  "Port",
  "Action",
  "State",
  "Constraint",
  "Calculation",
  "Requirement",
  "Collection",
  "List",
  "Set",
  "Bag",
  "Array",
  "Map",
  "ControlNode",
  "MergeNode",
  "DecisionNode",
  "ForkNode",
  "JoinNode",
  "Transfer",
  "Flow",
  "Message",
  "Performance",
  "Evaluation",
  "Execution",
  ...Object.keys(KNOWN_DIMENSIONS),
]);

const STDLIB_PACKAGE_MEMBERS = new Map<string, Set<string>>();

function addStdlibPkgMember(pkg: string, member: string): void {
  let set = STDLIB_PACKAGE_MEMBERS.get(pkg);
  if (!set) {
    set = new Set<string>();
    STDLIB_PACKAGE_MEMBERS.set(pkg, set);
  }
  set.add(member);
}

const stdlibEntryById = new Map<number, SymbolEntry>();
for (const entry of kermlStdlibEntries) {
  stdlibEntryById.set(entry.id, entry);
}

for (const entry of kermlStdlibEntries) {
  if (entry.name && entry.name !== "<anonymous>") {
    const cleanMember = entry.name.trim();
    STDLIB_SYMBOLS.add(cleanMember);
    // Walk parentId chain to register member under its enclosing stdlib Package(s)
    let currParentId = entry.parentId;
    while (currParentId != null) {
      const parentEntry = stdlibEntryById.get(currParentId);
      if (!parentEntry) break;
      if (parentEntry.name && parentEntry.name !== "<anonymous>") {
        addStdlibPkgMember(parentEntry.name.trim(), cleanMember);
      }
      currParentId = parentEntry.parentId;
    }
  }
}

for (const scalarType of [
  "Real",
  "Integer",
  "Boolean",
  "String",
  "Natural",
  "Positive",
  "UnlimitedNatural",
  "Complex",
  "Rational",
  "NumericalValue",
  "ScalarValue",
  "DataValue",
]) {
  addStdlibPkgMember("ScalarValues", scalarType);
  addStdlibPkgMember("CoreTypes", scalarType);
}

const ISQ_FAMILY_PACKAGES = [
  "ISQ",
  "ISQBase",
  "ISQSpaceTime",
  "ISQMechanics",
  "ISQThermodynamics",
  "ISQElectromagnetism",
  "ISQAcoustics",
  "ISQOptics",
  "ISQLight",
  "ISQChemistryMolecular",
  "ISQAtomicNuclear",
  "Quantities",
];
const baseIsqMembers = new Set<string>(["Real"]);
for (const pkg of ISQ_FAMILY_PACKAGES) {
  for (const m of STDLIB_PACKAGE_MEMBERS.get(pkg) ?? []) {
    baseIsqMembers.add(m);
  }
}
for (const dimKey of Object.keys(KNOWN_DIMENSIONS)) {
  baseIsqMembers.add(dimKey);
  baseIsqMembers.add(`${dimKey}Value`);
  STDLIB_SYMBOLS.add(`${dimKey}Value`);
}
for (const pkg of ISQ_FAMILY_PACKAGES) {
  for (const m of baseIsqMembers) {
    addStdlibPkgMember(pkg, m);
  }
}

const SI_FAMILY_PACKAGES = [
  "SI",
  "SIBaseUnits",
  "SIDerivedUnits",
  "USCustomaryUnits",
  "MeasurementReferences",
  "UnitsAndScales",
];
const baseSiMembers = new Set<string>(Object.keys(KNOWN_DIMENSIONS));
for (const pkg of SI_FAMILY_PACKAGES) {
  for (const m of STDLIB_PACKAGE_MEMBERS.get(pkg) ?? []) {
    baseSiMembers.add(m);
  }
}
for (const pkg of SI_FAMILY_PACKAGES) {
  for (const m of baseSiMembers) {
    addStdlibPkgMember(pkg, m);
  }
}

const FUNCTION_FAMILY_PACKAGES = [
  "NumericalFunctions",
  "TrigFunctions",
  "DataFunctions",
  "SequenceFunctions",
  "ControlFunctions",
  "VectorCalculations",
];
const baseFnMembers = new Set<string>([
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
  "sqrt",
  "exp",
  "log",
  "ln",
  "abs",
  "min",
  "max",
  "sum",
  "product",
  "size",
  "isEmpty",
  "notEmpty",
]);
for (const pkg of FUNCTION_FAMILY_PACKAGES) {
  for (const m of STDLIB_PACKAGE_MEMBERS.get(pkg) ?? []) {
    baseFnMembers.add(m);
  }
}
for (const pkg of FUNCTION_FAMILY_PACKAGES) {
  for (const m of baseFnMembers) {
    addStdlibPkgMember(pkg, m);
    STDLIB_SYMBOLS.add(m);
  }
}

/**
 * Checks whether a symbol or qualified path belongs to the built-in KerML/SysML v2 standard library.
 */
export function isStdlibOrBuiltinSymbol(name: string): boolean {
  if (!name) return true;
  let clean = stripLeadingTilde(name);
  while (clean.endsWith("::**") || clean.endsWith("::*")) {
    clean = stripNamespaceWildcard(clean);
  }
  if (!clean || clean === "<anonymous>" || clean === "*") return true;
  if (clean.includes("::")) {
    const parts = clean
      .split("::")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) return true;
    // Every namespace prefix segment must be a recognized standard library package
    for (let i = 0; i < parts.length - 1; i++) {
      if (!STDLIB_PACKAGES.has(parts[i]!)) {
        return false;
      }
    }
    const leaf = parts[parts.length - 1]!;
    if (STDLIB_PACKAGES.has(leaf)) return true;
    const parentPkg = parts[parts.length - 2]!;
    const pkgMembers = STDLIB_PACKAGE_MEMBERS.get(parentPkg);
    if (pkgMembers) {
      return pkgMembers.has(leaf);
    }
    return STDLIB_SYMBOLS.has(leaf);
  }
  return STDLIB_PACKAGES.has(clean) || STDLIB_SYMBOLS.has(clean);
}

/**
 * Result of static type inference over a SysML v2 / KerML expression CST node.
 */
export interface TypeInferenceResult {
  /** Resolved canonical type name (e.g. `"Real"`, `"Integer"`, `"Boolean"`), if determinable. */
  typeName?: string | undefined;
  /** Type error details and source byte span if an operator/operand type mismatch occurred. */
  error?:
    | {
        message: string;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
      }
    | undefined;
}

/**
 * Normalizes a type name by stripping namespace prefixes (e.g. ScalarValues::Real -> Real).
 */
export function normalizeTypeName(name: string): string {
  if (!name) return "";
  const clean = name.trim();
  const parts = splitQualifiedPath(clean);
  return parts.length > 0 ? parts[parts.length - 1]! : clean;
}

const NON_NUMERIC_SCALAR_NAMES = new Set(["Boolean", "String", "BooleanValue", "StringValue"]);

function isKnownIsqQuantityType(normName: string): boolean {
  if (NON_NUMERIC_SCALAR_NAMES.has(normName)) return false;
  if (Object.prototype.hasOwnProperty.call(KNOWN_DIMENSIONS, normName)) return true;
  if (normName.endsWith("Value") && Object.prototype.hasOwnProperty.call(KNOWN_DIMENSIONS, normName.slice(0, -5))) {
    return true;
  }
  return false;
}

/**
 * Checks whether sourceType is assignable to targetType in SysML v2 / KerML,
 * including cross-language WorkspaceTypeRegistry canonical equivalence and Modelica/SysML2 superclasses.
 */
export function isTypeAssignable(
  db: QueryDB,
  sourceType: string,
  targetType: string,
  visited = new Set<string>(),
): boolean {
  const cleanSource = sourceType.trim();
  const cleanTarget = targetType.trim();
  const normSource = normalizeTypeName(cleanSource);
  const normTarget = normalizeTypeName(cleanTarget);

  if (normSource === normTarget) return true;

  // Top-level KerML root supertypes accept any type
  if (normTarget === "Anything" || normTarget === "Element") {
    return true;
  }

  // Fast-path disjointness when source is a built-in non-numeric scalar (String or Boolean)
  if (
    (normSource === "String" || normSource === "StringValue") &&
    normTarget !== "String" &&
    normTarget !== "StringValue" &&
    normTarget !== "ScalarValue" &&
    normTarget !== "DataValue"
  ) {
    return false;
  }
  if (
    (normSource === "Boolean" || normSource === "BooleanValue") &&
    normTarget !== "Boolean" &&
    normTarget !== "BooleanValue" &&
    normTarget !== "ScalarValue" &&
    normTarget !== "DataValue"
  ) {
    return false;
  }

  // Cross-language canonical primitive equivalence (widening only where strictly valid: Integer -> Real)
  const registry = getSharedTypeRegistry();
  if (
    registry.toCanonicalPrimitive("sysml2", cleanSource) &&
    registry.toCanonicalPrimitive("sysml2", cleanTarget) &&
    registry.areTypesCompatible("sysml2", cleanSource, "sysml2", cleanTarget).compatible
  ) {
    return true;
  }

  // Real accepts Integer, Natural, Positive, and ISQ physical quantities (widening)
  if (normTarget === "Real" || normTarget === "NumericalValue") {
    if (
      ["Real", "Integer", "Natural", "Positive", "Rational"].includes(normSource) ||
      isKnownIsqQuantityType(normSource)
    ) {
      return true;
    }
  }

  // Integer accepts Natural, Positive
  if (normTarget === "Integer") {
    if (["Natural", "Positive"].includes(normSource)) {
      return true;
    }
  }

  // Natural accepts Positive
  if (normTarget === "Natural" && normSource === "Positive") {
    return true;
  }

  // Prevent circular inheritance loops
  const key = `${normSource}:>${normTarget}`;
  if (visited.has(key)) return false;
  visited.add(key);

  // Look up source definition across SysML2 Definition & Modelica Class/Package/Connector symbols
  const candidates = db.byName(normSource);
  for (const cand of candidates) {
    if (!isTypeLikeSymbol(cand)) continue;

    // Check inherits metadata
    if (Array.isArray(cand.inherits)) {
      for (const sup of cand.inherits) {
        if (isTypeAssignable(db, sup, normTarget, visited)) {
          return true;
        }
      }
    }

    // Check OwnedSubclassification / Modelica Extends children
    const children = db.childrenOf(cand.id);
    for (const child of children) {
      if (
        child.ruleName === "OwnedSubclassification" ||
        child.ruleName === "Subclassification" ||
        child.kind === "Specialization" ||
        child.kind === "Extends"
      ) {
        if (child.name && isTypeAssignable(db, child.name, normTarget, visited)) {
          return true;
        }
      }
    }
  }

  return false;
}

function isNumericComparableType(db: QueryDB, typeName: string): boolean {
  const norm = normalizeTypeName(typeName);
  if (norm === "Boolean" || norm === "String") return false;
  if (
    norm === "Real" ||
    norm === "Integer" ||
    norm === "Natural" ||
    norm === "Positive" ||
    norm === "Rational" ||
    norm === "NumericalValue" ||
    isKnownIsqQuantityType(norm)
  ) {
    return true;
  }
  return isTypeAssignable(db, norm, "Real");
}

function extractBinaryExprOperands(node: SysmlCstNode): SysmlCstNode[] {
  const byField: SysmlCstNode[] = node.childrenForFieldName ? node.childrenForFieldName("operand") : [];
  if (byField.length >= 2) return byField;
  if (node.children && node.children.length === 3) {
    return [node.children[0]!, node.children[2]!];
  }
  return (
    node.children?.filter(
      (c: SysmlCstNode) =>
        c.type.includes("Expression") ||
        c.type.includes("Literal") ||
        c.type.includes("Value") ||
        c.type.includes("Reference"),
    ) ?? byField
  );
}

/**
 * Statically infers the type of an expression AST node.
 */
export function inferExpressionType(
  db: QueryDB,
  node: SysmlCstNode | null | undefined,
  scopeId: number | null,
): TypeInferenceResult {
  if (!node) return {};

  const type = node.type;

  // Literals
  if (type === "LiteralBoolean" || type === "BooleanValue") {
    return { typeName: "Boolean" };
  }
  if (type === "LiteralString" || type === "STRING_VALUE") {
    return { typeName: "String" };
  }
  if (type === "LiteralInteger" || type === "DECIMAL_VALUE") {
    return { typeName: "Integer" };
  }
  if (type === "LiteralReal" || type === "RealValue") {
    return { typeName: "Real" };
  }

  // Measurement expressions: e.g. 5 [kg] or 10.0 [m/s]
  if (type === "MeasurementExpression") {
    const valNode = node.childForFieldName ? node.childForFieldName("value") : node.children?.[0];
    if (valNode) {
      const valRes = inferExpressionType(db, valNode, scopeId);
      if (valRes.error) return valRes;
      return { typeName: valRes.typeName ?? "Real" };
    }
    return { typeName: "Real" };
  }

  // PrimaryExpression with dotted feature chain (e.g. `pOut.voltage`, `a.b.c`) or parenthesized operand
  if (type === "PrimaryExpression") {
    const operand = node.childForFieldName ? node.childForFieldName("operand") : null;
    if (operand) return inferExpressionType(db, operand, scopeId);

    const baseNode = node.childForFieldName ? node.childForFieldName("base") : null;
    const chainNode = node.childForFieldName ? node.childForFieldName("featureChain") : null;
    if (baseNode && chainNode) {
      const chainSegments: string[] = [];
      const baseRefName = baseNode.childForFieldName?.("memberElement")?.text?.trim() ?? baseNode.text?.trim() ?? "";
      if (baseRefName) {
        chainSegments.push(baseRefName);
      }
      for (const ch of node.children || []) {
        if (ch.type === "FeatureChainMember") {
          const segText = ch.childForFieldName?.("memberElement")?.text?.trim() ?? ch.text?.trim() ?? "";
          if (segText) chainSegments.push(segText);
        }
      }
      if (chainSegments.length >= 2) {
        const resolved = resolvePathInScope(db, scopeId, chainSegments.join("."));
        if (resolved) {
          const typeChild = db
            .childrenOf(resolved.id)
            .find((c) => c.ruleName === "OwnedFeatureTyping" || c.ruleName === "ConjugatedPortTyping");
          if (typeChild?.name) {
            return { typeName: normalizeTypeName(stripLeadingTilde(typeChild.name)) };
          }
          if (resolved.metadata?.["typeSpecifier"]) {
            return { typeName: normalizeTypeName(stripLeadingTilde(String(resolved.metadata["typeSpecifier"]))) };
          }
        }
      }
    }
  }

  // Feature references (variables, ports, parameters)
  if (type === "FeatureReferenceExpression" || type === "FeatureReferenceMember" || type === "FeatureReference") {
    let refName: string | null = null;
    const memberElem = node.childForFieldName ? node.childForFieldName("memberElement") : null;
    if (memberElem) {
      refName = memberElem.text?.trim() ?? null;
    } else if (node.text) {
      refName = node.text.trim();
    }
    if (!refName) return {};

    const resolved = resolvePathInScope(db, scopeId, refName);
    if (resolved) {
      const typeChild = db
        .childrenOf(resolved.id)
        .find((c) => c.ruleName === "OwnedFeatureTyping" || c.ruleName === "ConjugatedPortTyping");
      if (typeChild?.name) {
        return { typeName: normalizeTypeName(stripLeadingTilde(typeChild.name)) };
      }
      if (resolved.metadata?.["typeSpecifier"]) {
        return { typeName: normalizeTypeName(stripLeadingTilde(String(resolved.metadata["typeSpecifier"]))) };
      }
    }
    return {};
  }

  // Additive & Multiplicative Arithmetic
  if (type === "AdditiveExpression" || type === "MultiplicativeExpression" || type === "ExponentiationExpression") {
    const operands: SysmlCstNode[] =
      type === "ExponentiationExpression"
        ? ([
            node.childForFieldName ? node.childForFieldName("base") : undefined,
            node.childForFieldName ? node.childForFieldName("exponent") : undefined,
          ].filter((x): x is SysmlCstNode => Boolean(x)) as SysmlCstNode[])
        : extractBinaryExprOperands(node);
    const effectiveOperands = operands.length > 0 ? operands : extractBinaryExprOperands(node);

    if (effectiveOperands.length < 2) {
      const single = effectiveOperands[0] ?? node.children?.[0];
      return single ? inferExpressionType(db, single, scopeId) : {};
    }

    let isReal = false;
    for (const opNode of effectiveOperands) {
      const res = inferExpressionType(db, opNode, scopeId);
      if (res.error) return res;
      if (res.typeName) {
        if (res.typeName === "Boolean" || res.typeName === "String") {
          return {
            error: {
              message: `Type error: arithmetic operators require numeric operands, got '${res.typeName}'.`,
              startOffset: opNode.startIndex ?? opNode.startOffset,
              endOffset: opNode.endIndex ?? opNode.endOffset,
            },
          };
        }
        if (
          res.typeName === "Real" ||
          (!["Integer", "Natural", "Positive"].includes(res.typeName) && isTypeAssignable(db, res.typeName, "Real"))
        ) {
          isReal = true;
        }
      }
    }
    return { typeName: isReal ? "Real" : "Integer" };
  }

  // Relational (<, <=, >, >=)
  if (type === "RelationalExpression") {
    const operands: SysmlCstNode[] = [];
    const collect = (curNode: SysmlCstNode | undefined) => {
      let cur = curNode;
      while (cur && cur.type === "OwnedExpression" && cur.children?.length === 1) {
        cur = cur.children[0];
      }
      if (!cur) return;
      if (cur.type === "RelationalExpression") {
        for (const op of extractBinaryExprOperands(cur)) collect(op);
        return;
      }
      operands.push(cur);
    };
    collect(node);
    let prevType: string | undefined;
    for (const opNode of operands) {
      const res = inferExpressionType(db, opNode, scopeId);
      if (res.error) return res;
      if (res.typeName) {
        if (res.typeName === "Boolean") {
          return {
            error: {
              message: `Type error: relational ordering operators cannot be applied to 'Boolean' operand.`,
              startOffset: opNode.startIndex ?? opNode.startOffset,
              endOffset: opNode.endIndex ?? opNode.endOffset,
            },
          };
        }
        if (prevType) {
          const prevNumeric = isNumericComparableType(db, prevType);
          const currNumeric = isNumericComparableType(db, res.typeName);
          const bothString = prevType === "String" && res.typeName === "String";
          const mutuallyAssignable =
            prevType !== "String" &&
            res.typeName !== "String" &&
            (isTypeAssignable(db, prevType, res.typeName) || isTypeAssignable(db, res.typeName, prevType));
          if (!(prevNumeric && currNumeric) && !bothString && !mutuallyAssignable) {
            return {
              error: {
                message: `Type error: relational operator cannot compare '${prevType}' and '${res.typeName}'.`,
                startOffset: opNode.startIndex ?? opNode.startOffset,
                endOffset: opNode.endIndex ?? opNode.endOffset,
              },
            };
          }
        }
        prevType = res.typeName;
      }
    }
    return { typeName: "Boolean" };
  }

  // Equality (==, !=, ===, !==)
  if (type === "EqualityExpression") {
    const operands = extractBinaryExprOperands(node);
    for (const opNode of operands) {
      const res = inferExpressionType(db, opNode, scopeId);
      if (res.error) return res;
    }
    return { typeName: "Boolean" };
  }

  // Boolean Logic (and, or, xor, implies)
  if (type === "AndExpression" || type === "OrExpression" || type === "XorExpression" || type === "ImpliesExpression") {
    const operands = extractBinaryExprOperands(node);

    for (const opNode of operands) {
      const res = inferExpressionType(db, opNode, scopeId);
      if (res.error) return res;
      if (res.typeName && res.typeName !== "Boolean") {
        return {
          error: {
            message: `Type error: logical operators require Boolean operands, got '${res.typeName}'.`,
            startOffset: opNode.startIndex ?? opNode.startOffset,
            endOffset: opNode.endIndex ?? opNode.endOffset,
          },
        };
      }
    }
    return { typeName: "Boolean" };
  }

  // Unary Expression (+x, -x, not x)
  if (type === "UnaryExpression") {
    const opNode = node.childForFieldName ? node.childForFieldName("operator") : node.children?.[0];
    const operandNode = node.childForFieldName ? node.childForFieldName("operand") : node.children?.[1];
    const opText = opNode?.text?.trim() ?? "";

    if (operandNode) {
      const res = inferExpressionType(db, operandNode, scopeId);
      if (res.error) return res;
      if (opText === "not") {
        if (res.typeName && res.typeName !== "Boolean") {
          return {
            error: {
              message: `Type error: operator 'not' requires Boolean operand, got '${res.typeName}'.`,
              startOffset: operandNode.startIndex ?? operandNode.startOffset,
              endOffset: operandNode.endIndex ?? operandNode.endOffset,
            },
          };
        }
        return { typeName: "Boolean" };
      }
      return res;
    }
  }

  // Conditional Expression: if cond ? thenExpr else elseExpr
  if (type === "ConditionalExpression") {
    const condNode = node.childForFieldName ? node.childForFieldName("operand") : node.children?.[1];
    if (condNode) {
      const condRes = inferExpressionType(db, condNode, scopeId);
      if (condRes.error) return condRes;
      if (condRes.typeName && condRes.typeName !== "Boolean") {
        return {
          error: {
            message: `Type error: conditional 'if' requires Boolean condition, got '${condRes.typeName}'.`,
            startOffset: condNode.startIndex ?? condNode.startOffset,
            endOffset: condNode.endIndex ?? condNode.endOffset,
          },
        };
      }
    }
    const thenNode = node.childForFieldName ? node.childForFieldName("thenOperand") : node.children?.[3];
    const elseNode = node.childForFieldName ? node.childForFieldName("elseOperand") : node.children?.[5];
    const thenRes = thenNode ? inferExpressionType(db, thenNode, scopeId) : {};
    if (thenRes.error) return thenRes;
    const elseRes = elseNode ? inferExpressionType(db, elseNode, scopeId) : {};
    if (elseRes.error) return elseRes;

    const tType = thenRes.typeName;
    const eType = elseRes.typeName;
    if (tType && eType) {
      if (tType === eType) return { typeName: tType };
      const intLikes = new Set(["Integer", "Natural", "Positive"]);
      if ((intLikes.has(tType) && eType === "Real") || (tType === "Real" && intLikes.has(eType))) {
        return { typeName: "Real" };
      }
      if (isTypeAssignable(db, tType, eType)) return { typeName: eType };
      if (isTypeAssignable(db, eType, tType)) return { typeName: tType };
    }
    return { typeName: tType ?? eType };
  }

  // Transparent wrapper unwrapping
  const count = node.childCount ?? node.children?.length ?? 0;
  if (count === 1) {
    return inferExpressionType(db, node.child ? node.child(0) : node.children?.[0], scopeId);
  }

  for (let i = 0; i < count; i++) {
    const c = node.child ? node.child(i) : node.children?.[i];
    if (
      c?.type &&
      (c.type.includes("Expression") ||
        c.type.includes("Literal") ||
        c.type.includes("Value") ||
        c.type.includes("Member"))
    ) {
      const res = inferExpressionType(db, c, scopeId);
      if (res.typeName || res.error) return res;
    }
  }

  return {};
}

function isDeclarationSymbol(c: SymbolEntry): boolean {
  return !isRelationshipOrImportSymbol(c);
}

function resolveFeatureInScopeLocal(db: QueryDB, scopeId: number | null, name: string): SymbolEntry | null {
  let currId: number | null = scopeId;
  const visited = new Set<number>();
  while (currId != null && !visited.has(currId)) {
    visited.add(currId);
    const children = db.childrenOf(currId);
    const found = children.find((c) => c.name === name && isDeclarationSymbol(c));
    if (found) return found;
    const scopeSym = db.symbol(currId);
    currId = scopeSym?.parentId ?? null;
  }
  const globals = db.byName(name)?.filter(isDeclarationSymbol);
  return globals?.[0] ?? null;
}

function stepIntoMemberOrTypedFeature(db: QueryDB, curr: SymbolEntry, segName: string): SymbolEntry | null {
  const directChild: SymbolEntry | undefined = db
    .childrenOf(curr.id)
    .find((c) => c.name === segName && isDeclarationSymbol(c));
  if (directChild && (isNamespaceLikeSymbol(curr) || isTypeLikeSymbol(curr))) {
    return directChild;
  }

  let typeDef: SymbolEntry | null = null;
  const typeChild = db
    .childrenOf(curr.id)
    .find((c) => (c.ruleName === "OwnedFeatureTyping" || c.ruleName === "ConjugatedPortTyping") && c.name);
  if (typeChild?.name) {
    const norm = normalizeTypeName(stripLeadingTilde(typeChild.name));
    const candidates = db.byName(norm);
    typeDef = candidates.find((c) => isTypeLikeSymbol(c)) ?? candidates[0] ?? null;
  }
  if (!typeDef && curr.metadata?.["typeSpecifier"]) {
    const norm = normalizeTypeName(stripLeadingTilde(String(curr.metadata["typeSpecifier"])));
    const candidates = db.byName(norm);
    typeDef = candidates.find((c) => isTypeLikeSymbol(c)) ?? candidates[0] ?? null;
  }

  if (typeDef) {
    const member = findMemberInTypeDef(db, typeDef, segName);
    if (member) return member;
  }

  return directChild ?? null;
}

/**
 * Resolves a potentially hierarchical or qualified feature path (e.g. "engine.fuelIn", "a.b.c", "Pkg::Member")
 * within an enclosing scope.
 */
export function resolvePathInScope(db: QueryDB, scopeId: number | null, pathStr: string): SymbolEntry | null {
  if (!pathStr) return null;
  const cleanPath = pathStr.trim();

  if (cleanPath.includes("::") || cleanPath.includes(".")) {
    const segments = splitQualifiedPath(cleanPath);
    if (segments.length === 0) return null;
    const rootName = segments[0]!;
    const rest = segments.slice(1);
    const candidateRoots: SymbolEntry[] = [];
    const localRoot = resolveFeatureInScopeLocal(db, scopeId, rootName);
    if (localRoot) candidateRoots.push(localRoot);
    if (cleanPath.includes("::")) {
      for (const globalSym of db.byName(rootName)?.filter(isDeclarationSymbol) ?? []) {
        if (!candidateRoots.some((r) => r.id === globalSym.id)) {
          candidateRoots.push(globalSym);
        }
      }
    }
    for (const root of candidateRoots) {
      let curr: SymbolEntry | null = root;
      for (const seg of rest) {
        if (!curr) break;
        curr = stepIntoMemberOrTypedFeature(db, curr, seg);
      }
      if (curr) return curr;
    }
    return null;
  }

  return resolveFeatureInScopeLocal(db, scopeId, cleanPath);
}

/**
 * Searches a type definition (and its inherited specialization hierarchy) for a member by name.
 */
function findMemberInTypeDef(
  db: QueryDB,
  typeDef: SymbolEntry,
  memberName: string,
  visited = new Set<number>(),
): SymbolEntry | null {
  if (visited.has(typeDef.id)) return null;
  visited.add(typeDef.id);

  // 1. Direct child
  const member = db.childrenOf(typeDef.id).find((c) => c.name === memberName && isDeclarationSymbol(c));
  if (member) return member;

  // 2. Inherits from SymbolEntry.inherits
  for (const sup of typeDef.inherits || []) {
    const norm = normalizeTypeName(sup);
    const candidates = db.byName(norm);
    const parentDef = candidates.find((c) => isTypeLikeSymbol(c)) ?? candidates[0];
    if (parentDef) {
      const found = findMemberInTypeDef(db, parentDef, memberName, visited);
      if (found) return found;
    }
  }

  // 3. Subclassification children (:>) and Modelica Extends
  for (const child of db.childrenOf(typeDef.id)) {
    if (
      child.ruleName === "OwnedSubclassification" ||
      child.ruleName === "Subclassification" ||
      child.kind === "Specialization" ||
      child.kind === "Extends"
    ) {
      if (child.name) {
        const norm = normalizeTypeName(child.name);
        const candidates = db.byName(norm);
        const parentDef = candidates.find((c) => isTypeLikeSymbol(c)) ?? candidates[0];
        if (parentDef) {
          const found = findMemberInTypeDef(db, parentDef, memberName, visited);
          if (found) return found;
        }
      }
    }
  }

  return null;
}

/**
 * Statically validates that an attribute or feature binding matches its declared type.
 */
export function checkFeatureAssignmentType(db: QueryDB, self: SymbolEntry): LintResult | null {
  // 1. Resolve declared type of feature
  let declaredTypeName: string | null = null;
  for (const child of db.childrenOf(self.id)) {
    if ((child.ruleName === "OwnedFeatureTyping" || child.ruleName === "ConjugatedPortTyping") && child.name) {
      declaredTypeName = stripLeadingTilde(child.name);
      break;
    }
  }
  if (!declaredTypeName && self.metadata?.["typeSpecifier"]) {
    declaredTypeName = String(self.metadata["typeSpecifier"]);
  }
  if (!declaredTypeName) return null;

  // 2. Locate expression node in CST
  const cst = db.cstNode(self.id) as SysmlCstNode | null | undefined;
  if (!cst) return null;

  let exprNode: SysmlCstNode | null | undefined = null;
  for (const child of cst.children || []) {
    if (child.type === "OwnedExpression" || child.type === "ResultExpressionMember") {
      exprNode = child.type === "ResultExpressionMember" ? child.childForFieldName?.("ownedRelatedElement") : child;
      break;
    }
    if (child.type === "FeatureValue" || child.type === "_ValuePart" || child.type === "ValuePart") {
      exprNode =
        child.children?.find((c: SysmlCstNode) => c.type === "OwnedExpression") ||
        child.childForFieldName?.("ownedRelatedElement") ||
        child;
      break;
    }
  }
  if (!exprNode) return null;

  // 3. Statically infer the expression type
  const inferRes = inferExpressionType(db, exprNode, self.parentId ?? self.id);
  if (inferRes.error) {
    return error(inferRes.error.message, {
      code: SysML2ErrorCode.TYPE_MISMATCH.code,
      startOffset: inferRes.error.startOffset ?? self.startOffset,
      endOffset: inferRes.error.endOffset ?? self.endOffset,
    });
  }

  if (inferRes.typeName) {
    if (!isTypeAssignable(db, inferRes.typeName, declaredTypeName)) {
      const exprStart = exprNode.startIndex ?? exprNode.startOffset;
      const exprEnd = exprNode.endIndex ?? exprNode.endOffset;
      return error(
        SysML2ErrorCode.TYPE_MISMATCH.message(self.name || "<anonymous>", declaredTypeName, inferRes.typeName),
        {
          code: SysML2ErrorCode.TYPE_MISMATCH.code,
          field: "declaredName",
          ...(typeof exprStart === "number" && typeof exprEnd === "number" && exprEnd > exprStart
            ? { startOffset: exprStart, endOffset: exprEnd }
            : {}),
        },
      );
    }
  }

  return null;
}

function getSymbolLeaves(db: QueryDB, entry: SymbolEntry): CstLeaf[] {
  const cst = db.cstNode(entry.id) as SysmlCstNode | null | undefined;
  if (cst) {
    return collectCstLeaves(cst);
  }
  const text = db.cstText(entry.startOffset, entry.endOffset, entry) || "";
  return text ? collectCstLeaves(parseSysmlSource(text)) : [];
}

function extractConnectionEndpointName(db: QueryDB, ref: SymbolEntry): string {
  const chainChildren = db.childrenOf(ref.id).filter((c) => c.name && c.name !== "<anonymous>");
  if (chainChildren.length > 0) {
    return chainChildren.map((c) => c.name).join(".");
  }
  if (ref.name && ref.name !== "OwnedReferenceSubsetting") {
    return ref.name.trim();
  }
  return (db.cstText(ref.startOffset, ref.endOffset, ref) || "").trim();
}

function makePortLookupDb(db: QueryDB) {
  return {
    symbol: (id: number) => db.symbol(id) ?? undefined,
    childrenOf: (id: number | null) => db.childrenOf(id),
    byName: (name: string) => db.byName(name),
  };
}

function isCrossLanguageEndpoint(db: QueryDB, entry: SymbolEntry): boolean {
  if (entry.language && entry.language.toLowerCase() !== "sysml2") return true;
  const typeChild = db
    .childrenOf(entry.id)
    .find((c) => c.ruleName === "OwnedFeatureTyping" || c.ruleName === "ConjugatedPortTyping");
  const rawType = typeChild?.name ?? (entry.metadata?.["typeSpecifier"] ? String(entry.metadata["typeSpecifier"]) : "");
  if (!rawType) return false;
  const norm = normalizeTypeName(stripLeadingTilde(rawType));
  return db.byName(norm).some((c) => isTypeLikeSymbol(c) && c.language && c.language.toLowerCase() !== "sysml2");
}

/**
 * Statically validates that port and connector endpoints are plug-compatible.
 */
export function checkConnectionTypeCompatibility(db: QueryDB, self: SymbolEntry): LintResult | null {
  const refs = db.childrenOf(self.id).filter((c) => c.kind === "Reference");
  if (refs.length < 2) return null;

  const getPortType = (entry: SymbolEntry) => {
    const typeChild = db
      .childrenOf(entry.id)
      .find((c) => c.ruleName === "OwnedFeatureTyping" || c.ruleName === "ConjugatedPortTyping");
    if (typeChild?.name) return normalizeTypeName(typeChild.name);
    if (entry.metadata?.["typeSpecifier"]) return normalizeTypeName(String(entry.metadata["typeSpecifier"]));
    return null;
  };

  const portLookupDb = makePortLookupDb(db);
  const registry = getSharedTypeRegistry();

  for (let r = 0; r < refs.length - 1; r++) {
    const sourceName = extractConnectionEndpointName(db, refs[r]!);
    const targetName = extractConnectionEndpointName(db, refs[r + 1]!);
    const sourceEntry = resolvePathInScope(db, self.parentId, sourceName);
    const targetEntry = resolvePathInScope(db, self.parentId, targetName);

    if (sourceEntry && targetEntry) {
      if (isCrossLanguageEndpoint(db, sourceEntry) || isCrossLanguageEndpoint(db, targetEntry)) {
        const lhsSig = extractPortSignature(portLookupDb, sourceEntry, { registry });
        const rhsSig = extractPortSignature(portLookupDb, targetEntry, { registry });
        if (lhsSig && rhsSig) {
          const compat = checkPortPlugCompatibility(lhsSig, rhsSig, registry);
          if (!compat.compatible) {
            return error(
              SysML2ErrorCode.INCOMPATIBLE_PORT_CONNECTION.message(
                sourceName,
                lhsSig.typeName || "port",
                targetName,
                rhsSig.typeName || "port",
              ),
              {
                code: SysML2ErrorCode.INCOMPATIBLE_PORT_CONNECTION.code,
                field: "declaredName",
                startOffset: self.startOffset,
                endOffset: self.endOffset,
              },
            );
          }
          continue;
        }
      }

      const sourceType = getPortType(sourceEntry);
      const targetType = getPortType(targetEntry);

      if (sourceType && targetType && sourceType !== targetType) {
        // Check if one specializes the other
        const compat1 = isTypeAssignable(db, sourceType, targetType);
        const compat2 = isTypeAssignable(db, targetType, sourceType);
        if (!compat1 && !compat2) {
          return error(
            SysML2ErrorCode.INCOMPATIBLE_PORT_CONNECTION.message(sourceName, sourceType, targetName, targetType),
            {
              code: SysML2ErrorCode.INCOMPATIBLE_PORT_CONNECTION.code,
              field: "declaredName",
              startOffset: self.startOffset,
              endOffset: self.endOffset,
            },
          );
        }
      }
    }
  }

  return null;
}

/**
 * Statically validates port conjugation compatibility on ConnectionUsage endpoints (Code S3008).
 * Detects peer connections between two conjugated ports (~P to ~P) or two unconjugated peer ports
 * of a directed PortDefinition (containing `in` or `out` features) without conjugation (~).
 */
export function checkPortConjugationMismatch(db: QueryDB, self: SymbolEntry): LintResult | null {
  const refs = db.childrenOf(self.id).filter((c) => c.kind === "Reference");
  if (refs.length < 2) return null;

  const portLookupDb = makePortLookupDb(db);
  const registry = getSharedTypeRegistry();

  const getPortTypingInfo = (entry: SymbolEntry): { baseType: string | null; isConjugated: boolean } => {
    const children = db.childrenOf(entry.id);
    const conjChild = children.find((c) => c.ruleName === "ConjugatedPortTyping");
    if (conjChild) {
      const raw = stripLeadingTilde(
        conjChild.name || db.cstText(conjChild.startOffset, conjChild.endOffset, conjChild) || "",
      );
      return { baseType: raw ? normalizeTypeName(raw) : null, isConjugated: true };
    }
    const leaves = getSymbolLeaves(db, entry);
    const colonIdx = leaves.findIndex((l) => l.text === ":");
    if (colonIdx !== -1 && leaves[colonIdx + 1]?.text === "~") {
      const chain = readDottedChainFromLeaves(leaves, colonIdx + 2);
      if (chain) {
        return { baseType: normalizeTypeName(chain.text), isConjugated: true };
      }
    }
    if (entry.inherits?.some((inh) => inh.trim().startsWith("~"))) {
      const raw = stripLeadingTilde(entry.inherits.find((inh) => inh.trim().startsWith("~"))!);
      return { baseType: raw ? normalizeTypeName(raw) : null, isConjugated: true };
    }
    const typeChild = children.find((c) => c.ruleName === "OwnedFeatureTyping");
    if (typeChild?.name) {
      const raw = typeChild.name.trim();
      if (raw.startsWith("~")) {
        return { baseType: normalizeTypeName(stripLeadingTilde(raw)), isConjugated: true };
      }
      return { baseType: normalizeTypeName(raw), isConjugated: false };
    }
    if (entry.metadata?.["typeSpecifier"]) {
      const raw = String(entry.metadata["typeSpecifier"]).trim();
      return {
        baseType: normalizeTypeName(stripLeadingTilde(raw)),
        isConjugated: raw.startsWith("~"),
      };
    }
    return { baseType: null, isConjugated: false };
  };

  const isDirectedPortDefinition = (typeName: string): boolean => {
    const visitedIds = new Set<number>();
    const visitedNames = new Set<string>();
    const queue: SymbolEntry[] = db
      .byName(typeName)
      .filter((d) => d.ruleName === "PortDefinition" || isTypeLikeSymbol(d));

    while (queue.length > 0) {
      const pd = queue.shift()!;
      if (visitedIds.has(pd.id)) continue;
      visitedIds.add(pd.id);

      const children = db.childrenOf(pd.id);
      for (const member of children) {
        if (
          member.ruleName === "OwnedSubclassification" ||
          member.ruleName === "Subclassification" ||
          member.kind === "Specialization"
        ) {
          if (member.name) {
            const supName = normalizeTypeName(member.name);
            if (!visitedNames.has(supName)) {
              visitedNames.add(supName);
              const resolvedSup = resolvePathInScope(db, pd.parentId, member.name);
              if (resolvedSup && !visitedIds.has(resolvedSup.id)) queue.push(resolvedSup);
              for (const cand of db.byName(supName)) {
                if ((cand.ruleName === "PortDefinition" || isTypeLikeSymbol(cand)) && !visitedIds.has(cand.id)) {
                  queue.push(cand);
                }
              }
            }
          }
          continue;
        }
        const dir = member.metadata?.["direction"] ?? member.metadata?.["causality"];
        if (dir === "in" || dir === "out" || dir === "input" || dir === "output") return true;
        const mLeaves = getSymbolLeaves(db, member);
        if (mLeaves[0]?.text === "in" || mLeaves[0]?.text === "out") return true;
      }

      for (const sup of pd.inherits || []) {
        const supName = normalizeTypeName(sup);
        if (!visitedNames.has(supName)) {
          visitedNames.add(supName);
          const resolvedSup = resolvePathInScope(db, pd.parentId, sup);
          if (resolvedSup && !visitedIds.has(resolvedSup.id)) queue.push(resolvedSup);
          for (const cand of db.byName(supName)) {
            if ((cand.ruleName === "PortDefinition" || isTypeLikeSymbol(cand)) && !visitedIds.has(cand.id)) {
              queue.push(cand);
            }
          }
        }
      }
    }
    return false;
  };

  const resolveEndpointOwnerPath = (endpointName: string): string[] => {
    const rawSegs = endpointName
      .trim()
      .split(".")
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawSegs.length <= 1) return [];
    const ownerSegs = rawSegs.slice(0, -1);
    if (ownerSegs[0] === "self") ownerSegs.shift();
    if (ownerSegs.length === 0) return [];
    // Verify via path resolution whether ownerSegs actually resolves to a child part/usage in scope
    const ownerTarget = resolvePathInScope(db, self.parentId, ownerSegs.join("."));
    if (!ownerTarget || ownerTarget.id === self.parentId || ownerTarget.kind !== "Usage") {
      return [];
    }
    return ownerSegs;
  };

  const isStrictOwnerPrefix = (ancestor: string[], descendant: string[]): boolean => {
    if (ancestor.length >= descendant.length) return false;
    for (let i = 0; i < ancestor.length; i++) {
      if (ancestor[i] !== descendant[i]) return false;
    }
    return true;
  };

  for (let r = 0; r < refs.length - 1; r++) {
    const sourceName = extractConnectionEndpointName(db, refs[r]!);
    const targetName = extractConnectionEndpointName(db, refs[r + 1]!);
    const sourceEntry = resolvePathInScope(db, self.parentId, sourceName);
    const targetEntry = resolvePathInScope(db, self.parentId, targetName);
    if (!sourceEntry || !targetEntry) continue;

    if (isCrossLanguageEndpoint(db, sourceEntry) || isCrossLanguageEndpoint(db, targetEntry)) {
      const lhsSig = extractPortSignature(portLookupDb, sourceEntry, { registry });
      const rhsSig = extractPortSignature(portLookupDb, targetEntry, { registry });
      if (lhsSig && rhsSig) {
        const compat = checkPortPlugCompatibility(lhsSig, rhsSig, registry);
        if (!compat.compatible && (compat.reason ?? "").toLowerCase().includes("direction mismatch")) {
          return error(
            SysML2ErrorCode.PORT_CONJUGATION_MISMATCH.message(
              sourceName,
              targetName,
              lhsSig.typeName || rhsSig.typeName || "port",
            ),
            {
              code: SysML2ErrorCode.PORT_CONJUGATION_MISMATCH.code,
              field: "declaredName",
              startOffset: refs[r + 1]!.startOffset,
              endOffset: refs[r + 1]!.endOffset,
            },
          );
        }
        continue;
      }
    }

    const srcInfo = getPortTypingInfo(sourceEntry);
    const tgtInfo = getPortTypingInfo(targetEntry);
    if (!srcInfo.baseType || !tgtInfo.baseType || srcInfo.baseType !== tgtInfo.baseType) continue;

    const srcOwnerPath = resolveEndpointOwnerPath(sourceName);
    const tgtOwnerPath = resolveEndpointOwnerPath(targetName);
    const isDelegationConnection =
      isStrictOwnerPrefix(srcOwnerPath, tgtOwnerPath) || isStrictOwnerPrefix(tgtOwnerPath, srcOwnerPath);
    const isPeerConnection = !isDelegationConnection;
    const srcDir = sourceEntry.metadata?.["direction"];
    const tgtDir = targetEntry.metadata?.["direction"];
    const sameExplicitDirection =
      isPeerConnection && ((srcDir === "in" && tgtDir === "in") || (srcDir === "out" && tgtDir === "out"));

    if (
      (srcInfo.isConjugated && tgtInfo.isConjugated) ||
      sameExplicitDirection ||
      (isPeerConnection && srcInfo.isConjugated === tgtInfo.isConjugated && isDirectedPortDefinition(srcInfo.baseType))
    ) {
      return error(SysML2ErrorCode.PORT_CONJUGATION_MISMATCH.message(sourceName, targetName, srcInfo.baseType), {
        code: SysML2ErrorCode.PORT_CONJUGATION_MISMATCH.code,
        field: "declaredName",
        startOffset: refs[r + 1]!.startOffset,
        endOffset: refs[r + 1]!.endOffset,
      });
    }
  }

  return null;
}

/**
 * Statically validates that a BindingConnectorAsUsage (`bind a = b`) connects features
 * with mutually compatible types (Code S3009).
 */
export function checkBindingConnectorTypeMismatch(db: QueryDB, self: SymbolEntry): LintResult | null {
  const refs = db.childrenOf(self.id).filter((c) => c.kind === "Reference");
  const getEndpointName = (ref: SymbolEntry) => {
    const chainChildren = db.childrenOf(ref.id).filter((c) => c.name && c.name !== "<anonymous>");
    if (chainChildren.length > 0) {
      return chainChildren.map((c) => c.name).join(".");
    }
    if (ref.name && ref.name !== "OwnedReferenceSubsetting") {
      return ref.name.trim();
    }
    return (db.cstText(ref.startOffset, ref.endOffset, ref) || "").trim();
  };

  const getFeatureType = (entry: SymbolEntry): string | null => {
    const typeChild = db
      .childrenOf(entry.id)
      .find((c) => c.ruleName === "OwnedFeatureTyping" || c.ruleName === "ConjugatedPortTyping");
    if (typeChild?.name) return normalizeTypeName(stripLeadingTilde(typeChild.name));
    if (entry.metadata?.["typeSpecifier"]) {
      return normalizeTypeName(stripLeadingTilde(String(entry.metadata["typeSpecifier"])));
    }
    const leaves = getSymbolLeaves(db, entry);
    const colonIdx = leaves.findIndex((l) => l.text === ":");
    const typeChain = colonIdx !== -1 ? readDottedChainFromLeaves(leaves, colonIdx + 1) : null;
    if (typeChain) return normalizeTypeName(typeChain.text);
    return null;
  };

  let pairs: [string, string][] = [];
  if (refs.length >= 2) {
    for (let r = 0; r < refs.length - 1; r++) {
      pairs.push([getEndpointName(refs[r]!), getEndpointName(refs[r + 1]!)]);
    }
  } else {
    const leaves = getSymbolLeaves(db, self);
    const bindIdx = leaves.findIndex((l) => l.text === "bind");
    if (bindIdx !== -1) {
      const lhs = readDottedChainFromLeaves(leaves, bindIdx + 1);
      if (lhs && leaves[lhs.nextIdx]?.text === "=") {
        const rhs = readDottedChainFromLeaves(leaves, lhs.nextIdx + 1);
        if (rhs) pairs.push([lhs.text, rhs.text]);
      }
    }
  }

  for (const [sourceName, targetName] of pairs) {
    const sourceEntry = resolvePathInScope(db, self.parentId, sourceName);
    const targetEntry = resolvePathInScope(db, self.parentId, targetName);
    if (sourceEntry && targetEntry) {
      const sourceType = getFeatureType(sourceEntry);
      const targetType = getFeatureType(targetEntry);
      if (sourceType && targetType && sourceType !== targetType) {
        const compat1 = isTypeAssignable(db, sourceType, targetType);
        const compat2 = isTypeAssignable(db, targetType, sourceType);
        if (!compat1 && !compat2) {
          return error(
            SysML2ErrorCode.BINDING_CONNECTOR_TYPE_MISMATCH.message(sourceName, sourceType, targetName, targetType),
            {
              code: SysML2ErrorCode.BINDING_CONNECTOR_TYPE_MISMATCH.code,
              field: "declaredName",
              startOffset: self.startOffset,
              endOffset: self.endOffset,
            },
          );
        }
      }
    }
  }

  return null;
}

/**
 * Statically validates that type references (: Type) and specialization references (:> Super)
 * resolve in scope or the standard library (Code S2002).
 */
export function checkSymbolResolution(db: QueryDB, self: SymbolEntry): LintResult | null {
  const children = db.childrenOf(self.id);
  for (const child of children) {
    if (
      child.ruleName === "OwnedFeatureTyping" ||
      child.ruleName === "ConjugatedPortTyping" ||
      child.ruleName === "OwnedSubclassification" ||
      child.ruleName === "Subclassification"
    ) {
      const rawName = (child.name || db.cstText(child.startOffset, child.endOffset, child) || "").trim();
      const cleanName = stripLeadingTilde(rawName);
      if (!cleanName || cleanName === "<anonymous>" || isStdlibOrBuiltinSymbol(cleanName)) continue;

      const resolved =
        resolvePathInScope(db, self.parentId ?? self.id, cleanName) ??
        (!cleanName.includes("::") && !cleanName.includes(".")
          ? db.byName(normalizeTypeName(cleanName))?.find(isDeclarationSymbol)
          : null) ??
        null;
      if (!resolved) {
        return error(SysML2ErrorCode.SYMBOL_NOT_FOUND.message(cleanName), {
          code: SysML2ErrorCode.SYMBOL_NOT_FOUND.code,
          startOffset: child.startOffset ?? self.startOffset,
          endOffset: child.endOffset ?? self.endOffset,
        });
      }
    }
  }
  for (const inh of self.inherits || []) {
    const cleanName = stripLeadingTilde(inh);
    if (!cleanName || cleanName === "<anonymous>" || isStdlibOrBuiltinSymbol(cleanName)) continue;
    const resolved =
      resolvePathInScope(db, self.parentId ?? self.id, cleanName) ??
      (!cleanName.includes("::") && !cleanName.includes(".")
        ? db.byName(normalizeTypeName(cleanName))?.find(isDeclarationSymbol)
        : null) ??
      null;
    if (!resolved) {
      return error(SysML2ErrorCode.SYMBOL_NOT_FOUND.message(cleanName), {
        code: SysML2ErrorCode.SYMBOL_NOT_FOUND.code,
        startOffset: self.startOffset,
        endOffset: self.endOffset,
      });
    }
  }
  return null;
}

/**
 * Statically validates that MembershipImport and NamespaceImport declarations resolve
 * to an existing package or symbol in the workspace or standard library (Code S2005).
 */
export function checkImportResolution(db: QueryDB, self: SymbolEntry): LintResult | null {
  let rawImport = (self.name && self.name !== "<anonymous>" ? self.name : "").trim();
  if (!rawImport) {
    const refChild = db.childrenOf(self.id).find((c) => c.kind === "Reference" && c.name);
    if (refChild?.name) {
      rawImport = refChild.name.trim();
    } else {
      const leaves = getSymbolLeaves(db, self);
      const impIdx = leaves.findIndex((l) => l.text === "import");
      if (impIdx !== -1) {
        let k = impIdx + 1;
        if (leaves[k]?.text === "all") k++;
        const impChain = readDottedChainFromLeaves(leaves, k);
        if (impChain) rawImport = impChain.text;
      }
    }
  }
  if (!rawImport) return null;

  let cleanTarget = rawImport.trim();
  while (cleanTarget.endsWith("::**") || cleanTarget.endsWith("::*") || cleanTarget.endsWith(".*")) {
    if (cleanTarget.endsWith(".*")) {
      cleanTarget = cleanTarget.slice(0, -2);
    } else {
      cleanTarget = stripNamespaceWildcard(cleanTarget);
    }
  }
  cleanTarget = cleanTarget.trim();
  if (!cleanTarget || isStdlibOrBuiltinSymbol(cleanTarget)) return null;

  const resolved =
    resolvePathInScope(db, self.parentId, cleanTarget) ??
    db.byName(cleanTarget)?.find(isDeclarationSymbol) ??
    (!cleanTarget.includes("::") && !cleanTarget.includes(".")
      ? db.byName(normalizeTypeName(cleanTarget))?.find(isDeclarationSymbol)
      : null) ??
    null;

  if (!resolved) {
    return error(SysML2ErrorCode.UNRESOLVED_IMPORT.message(rawImport), {
      code: SysML2ErrorCode.UNRESOLVED_IMPORT.code,
      startOffset: self.startOffset,
      endOffset: self.endOffset,
    });
  }
  return null;
}

/**
 * Object-oriented wrapper around the SysML v2 static type checking and name resolution queries.
 * Accepts either a `SymbolEntry` or numeric symbol ID for each validation rule.
 */
export class SysML2TypeChecker {
  /**
   * @param db - Active Salsa `QueryDB` backing symbol and CST lookups.
   */
  constructor(private db: QueryDB) {}

  /**
   * Validates that a feature's bound value expression is assignable to its declared type (`S3001`).
   */
  checkFeatureAssignmentType(entryOrId: SymbolEntry | number): LintResult | null {
    const entry = typeof entryOrId === "number" ? this.db.symbol(entryOrId) : entryOrId;
    if (!entry) return null;
    return checkFeatureAssignmentType(this.db, entry);
  }

  /**
   * Validates that connected port endpoints have mutually compatible types (`S3002`).
   */
  checkConnectionTypeCompatibility(entryOrId: SymbolEntry | number): LintResult | null {
    const entry = typeof entryOrId === "number" ? this.db.symbol(entryOrId) : entryOrId;
    if (!entry) return null;
    return checkConnectionTypeCompatibility(this.db, entry);
  }

  /**
   * Validates that connected port endpoints have compatible conjugation (`S3008`).
   */
  checkPortConjugationMismatch(entryOrId: SymbolEntry | number): LintResult | null {
    const entry = typeof entryOrId === "number" ? this.db.symbol(entryOrId) : entryOrId;
    if (!entry) return null;
    return checkPortConjugationMismatch(this.db, entry);
  }

  /**
   * Validates that binding connector endpoints have mutually compatible types (`S3009`).
   */
  checkBindingConnectorTypeMismatch(entryOrId: SymbolEntry | number): LintResult | null {
    const entry = typeof entryOrId === "number" ? this.db.symbol(entryOrId) : entryOrId;
    if (!entry) return null;
    return checkBindingConnectorTypeMismatch(this.db, entry);
  }

  /**
   * Validates that feature typing (`:`) and specialization (`:>`) references resolve in scope (`S2002`).
   */
  checkSymbolResolution(entryOrId: SymbolEntry | number): LintResult | null {
    const entry = typeof entryOrId === "number" ? this.db.symbol(entryOrId) : entryOrId;
    if (!entry) return null;
    return checkSymbolResolution(this.db, entry);
  }

  /**
   * Validates that `import` clauses resolve to known packages or standard library symbols (`S2005`).
   */
  checkImportResolution(entryOrId: SymbolEntry | number): LintResult | null {
    const entry = typeof entryOrId === "number" ? this.db.symbol(entryOrId) : entryOrId;
    if (!entry) return null;
    return checkImportResolution(this.db, entry);
  }
}
