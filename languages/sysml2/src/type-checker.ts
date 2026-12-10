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
  stripSurroundingQuotes,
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
let lastStdlibCount = -1;

function ensureStdlibMapsInitialized(): void {
  if (lastStdlibCount === kermlStdlibEntries.length) return;
  lastStdlibCount = kermlStdlibEntries.length;
  stdlibEntryById.clear();

  for (const entry of kermlStdlibEntries) {
    stdlibEntryById.set(entry.id, entry);
  }

  for (const entry of kermlStdlibEntries) {
    if (entry.name && entry.name !== "<anonymous>") {
      const cleanMember = stripSurroundingQuotes(entry.name.trim());
      const rawShort = entry.metadata?.["shortName"] ?? entry.metadata?.["declaredShortName"];
      const cleanShort =
        typeof rawShort === "string" && rawShort.trim() && rawShort.trim() !== "<anonymous>"
          ? stripSurroundingQuotes(rawShort.trim())
          : "";
      if (entry.kind === "Package") {
        STDLIB_PACKAGES.add(cleanMember);
      }
      STDLIB_SYMBOLS.add(cleanMember);
      if (cleanShort && entry.ruleName === "MetadataDefinition") {
        STDLIB_SYMBOLS.add(cleanShort);
      }
      // Walk parentId chain to register member under its enclosing stdlib Package(s)
      let currParentId = entry.parentId;
      while (currParentId != null) {
        const parentEntry = stdlibEntryById.get(currParentId);
        if (!parentEntry) break;
        if (parentEntry.name && parentEntry.name !== "<anonymous>") {
          const cleanParent = stripSurroundingQuotes(parentEntry.name.trim());
          addStdlibPkgMember(cleanParent, cleanMember);
          if (cleanShort) {
            addStdlibPkgMember(cleanParent, cleanShort);
          }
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
}

/**
 * Checks whether a symbol or qualified path belongs to the built-in KerML/SysML v2 standard library.
 */
export function isStdlibOrBuiltinSymbol(name: string): boolean {
  if (!name) return true;
  ensureStdlibMapsInitialized();
  let clean = stripLeadingTilde(name);
  while (clean.endsWith("::**") || clean.endsWith("::*")) {
    clean = stripNamespaceWildcard(clean);
  }
  if (!clean || clean === "<anonymous>" || clean === "*") return true;
  const trimmed = clean.trim();
  if (trimmed.includes("::")) {
    const rawParts = trimmed
      .split("::")
      .map((p) => p.trim())
      .filter(Boolean);
    if (rawParts.length === 0) return true;
    // KerML unquoted root namespace `$::...` refers to the global/stdlib namespace
    if (rawParts[0] === "$" && rawParts.length > 1) {
      rawParts.shift();
    }
    const parts = rawParts.map((p) => stripSurroundingQuotes(p));
    // Every namespace prefix segment must be a recognized standard library package
    for (let i = 0; i < parts.length - 1; i++) {
      if (!STDLIB_PACKAGES.has(parts[i]!)) {
        return false;
      }
    }
    const leaf = parts[parts.length - 1]!;
    if (STDLIB_PACKAGES.has(leaf)) return true;
    if (parts.length >= 2) {
      const parentPkg = parts[parts.length - 2]!;
      const pkgMembers = STDLIB_PACKAGE_MEMBERS.get(parentPkg);
      if (pkgMembers) {
        return pkgMembers.has(leaf);
      }
    }
    return STDLIB_SYMBOLS.has(leaf);
  }
  const unquoted = stripSurroundingQuotes(trimmed);
  return STDLIB_PACKAGES.has(unquoted) || STDLIB_SYMBOLS.has(unquoted);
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

const NUMERIC_SCALAR_SOURCES = new Set(["Real", "Integer", "Natural", "Positive", "Rational", "NumericalValue"]);
const QUANTITY_OR_UNIT_BASES = new Set([
  "ScalarQuantityValue",
  "QuantityValue",
  "TensorQuantityValue",
  "VectorQuantityValue",
  "MeasurementUnit",
  "DerivedUnit",
  "Unit",
]);

function isTypeOrAliasSymbol(entry: SymbolEntry | null | undefined): boolean {
  return Boolean(entry && (isTypeLikeSymbol(entry) || entry.kind === "Alias"));
}

function lookupByNameUnquoted(db: QueryDB, rawName: string): SymbolEntry[] {
  const clean = rawName.trim();
  if (!clean) return [];
  const uq = stripSurroundingQuotes(clean);
  const out: SymbolEntry[] = [];
  const seen = new Set<number>();
  const addAll = (list: readonly SymbolEntry[] | undefined) => {
    if (!list) return;
    for (const s of list) {
      if (!seen.has(s.id)) {
        seen.add(s.id);
        out.push(s);
      }
    }
  };
  addAll(db.byName(clean));
  if (uq !== clean) addAll(db.byName(uq));
  if (!clean.startsWith("'")) addAll(db.byName(`'${uq}'`));
  return out;
}

export function getVerifiedShortName(db: QueryDB, entry: SymbolEntry): string | null {
  const sn = entry.metadata?.["shortName"] ?? entry.metadata?.["declaredShortName"];
  if (typeof sn !== "string" || !sn.trim()) return null;
  const cleanSn = stripSurroundingQuotes(sn.trim());
  if (!cleanSn) return null;
  if (entry.resourceId?.startsWith("sysml2://stdlib/")) return cleanSn;

  const snRange = entry.fieldRanges?.["declaredShortName"] ?? entry.fieldRanges?.["shortName"];
  const nameRange = entry.fieldRanges?.["declaredName"] ?? entry.fieldRanges?.["name"];
  if (snRange && nameRange && snRange.startOffset >= nameRange.startOffset) {
    return null;
  }
  if (snRange) {
    const before = db.cstText(Math.max(entry.startOffset, snRange.startOffset - 4), snRange.startOffset, entry);
    if (before !== null) {
      return before.trimEnd().endsWith("<") ? cleanSn : null;
    }
  }
  const leaves = getSymbolLeaves(db, entry);
  for (let i = 0; i + 2 < leaves.length; i++) {
    if (leaves[i]!.text === "{" || leaves[i]!.text === ";") break;
    if (leaves[i]!.text === "<" && leaves[i + 2]!.text === ">") {
      if (stripSurroundingQuotes(leaves[i + 1]!.text.trim()) === cleanSn) {
        return cleanSn;
      }
    }
  }
  return null;
}

function matchesSymbolNameOrShortName(db: QueryDB, entry: SymbolEntry, seg: string): boolean {
  const target = stripSurroundingQuotes(seg.trim());
  if (!target) return false;
  if (stripSurroundingQuotes(entry.name.trim()) === target) return true;
  const verifiedSn = getVerifiedShortName(db, entry);
  if (verifiedSn === target) {
    return true;
  }
  if (entry.name === entry.ruleName || entry.name === "<anonymous>") {
    for (const ch of db.childrenOf(entry.id)) {
      if (ch.ruleName === "OwnedRedefinition" && ch.name) {
        const last = stripSurroundingQuotes(ch.name.split("::").pop()?.split(".").pop()?.trim() ?? "");
        if (last === target) return true;
      }
    }
  }
  return false;
}

export function isTypeFeaturingTypingChild(db: QueryDB, owner: SymbolEntry, typingChild: SymbolEntry): boolean {
  if (typingChild.ruleName !== "OwnedFeatureTyping") return false;
  if (typeof typingChild.startOffset === "number" && typingChild.startOffset > owner.startOffset) {
    const lookbackStart = Math.max(owner.startOffset, typingChild.startOffset - 28);
    const before = db.cstText(lookbackStart, typingChild.startOffset, owner);
    if (before && /\bfeatured\s+by\s*$/.test(before)) {
      return true;
    }
  }
  const leaves = getSymbolLeaves(db, owner);
  for (let i = 0; i < leaves.length - 1; i++) {
    if (leaves[i]!.text === "featured" && leaves[i + 1]!.text === "by") {
      const byEnd = leaves[i + 1]!.end;
      // Only treat as `featured by` when typingChild starts right after `by`
      if (
        typingChild.startOffset >= owner.startOffset + byEnd &&
        typingChild.startOffset <= owner.startOffset + byEnd + 16
      ) {
        return true;
      }
      if (typingChild.name && leaves[i + 2]?.text && typingChild.name.startsWith(leaves[i + 2]!.text)) {
        return true;
      }
    }
  }
  return false;
}

function getEffectiveDeclaredTypeString(db: QueryDB, entry: SymbolEntry): string | null {
  for (const child of db.childrenOf(entry.id)) {
    if ((child.ruleName === "OwnedFeatureTyping" || child.ruleName === "ConjugatedPortTyping") && child.name) {
      if (isTypeFeaturingTypingChild(db, entry, child)) continue;
      return stripLeadingTilde(child.name);
    }
  }
  if (entry.metadata?.["typeSpecifier"]) {
    // Guard against `featured by X` being stored as typeSpecifier without any `:` / `typed by`
    const leaves = getSymbolLeaves(db, entry);
    let hasFeaturedBy = false;
    let hasExplicitColonOrTypedBy = false;
    for (let i = 0; i < leaves.length; i++) {
      const t = leaves[i]!.text;
      if (t === "{" || t === "=" || t === ":=" || t === ";") break;
      if (t === ":" || (t === "typed" && leaves[i + 1]?.text === "by")) {
        hasExplicitColonOrTypedBy = true;
      }
      if (t === "featured" && leaves[i + 1]?.text === "by") {
        hasFeaturedBy = true;
      }
    }
    if (hasFeaturedBy && !hasExplicitColonOrTypedBy) {
      return null;
    }
    return stripLeadingTilde(String(entry.metadata["typeSpecifier"]));
  }
  if (entry.resourceId?.startsWith("sysml2://stdlib/")) {
    const rawOrdered = entry.metadata?.["isOrdered"];
    if (
      typeof rawOrdered === "string" &&
      rawOrdered !== "ordered" &&
      rawOrdered !== "nonunique" &&
      /^[A-Za-z_][A-Za-z0-9_:]*$/.test(rawOrdered.trim())
    ) {
      return stripLeadingTilde(rawOrdered.trim());
    }
  }
  return null;
}

const NUMERIC_SCALAR_TARGET_BASES_FROM_INT = new Set([
  "Real",
  "NumericalValue",
  "Integer",
  "Natural",
  "Positive",
  "Rational",
]);
const NUMERIC_SCALAR_TARGET_BASES_FROM_REAL = new Set(["Real", "NumericalValue", "Rational"]);

function isNumericScalarSpecializationTarget(
  db: QueryDB,
  normSource: string,
  normTarget: string,
  seen = new Set<string>(),
): boolean {
  const allowedBases =
    normSource === "Integer" || normSource === "Natural" || normSource === "Positive"
      ? NUMERIC_SCALAR_TARGET_BASES_FROM_INT
      : NUMERIC_SCALAR_TARGET_BASES_FROM_REAL;
  if (seen.has(normTarget)) return false;
  seen.add(normTarget);

  for (const cand of lookupByNameUnquoted(db, normTarget)) {
    if (!isTypeOrAliasSymbol(cand)) continue;
    for (const sup of cand.inherits || []) {
      const nSup = normalizeTypeName(sup);
      if (allowedBases.has(nSup) || isNumericScalarSpecializationTarget(db, normSource, nSup, seen)) return true;
    }
    for (const child of db.childrenOf(cand.id)) {
      if (
        (child.ruleName === "OwnedSubclassification" ||
          child.ruleName === "Subclassification" ||
          child.kind === "Specialization") &&
        child.name
      ) {
        const nSup = normalizeTypeName(child.name);
        if (allowedBases.has(nSup) || isNumericScalarSpecializationTarget(db, normSource, nSup, seen)) return true;
      }
    }
  }
  return false;
}

function isQuantityOrUnitTarget(db: QueryDB, normTarget: string, seen = new Set<string>()): boolean {
  if (isKnownIsqQuantityType(normTarget) || QUANTITY_OR_UNIT_BASES.has(normTarget)) return true;
  if (normTarget.endsWith("Value") && isStdlibOrBuiltinSymbol(normTarget)) return true;
  if (
    normTarget.endsWith("Unit") &&
    (isStdlibOrBuiltinSymbol(normTarget) || lookupByNameUnquoted(db, normTarget).some(isTypeOrAliasSymbol))
  ) {
    return true;
  }
  if (seen.has(normTarget)) return false;
  seen.add(normTarget);

  for (const cand of lookupByNameUnquoted(db, normTarget)) {
    if (!isTypeOrAliasSymbol(cand)) continue;
    for (const sup of cand.inherits || []) {
      const nSup = normalizeTypeName(sup);
      if (isQuantityOrUnitTarget(db, nSup, seen)) return true;
    }
    for (const child of db.childrenOf(cand.id)) {
      if (
        (child.ruleName === "OwnedSubclassification" ||
          child.ruleName === "Subclassification" ||
          child.kind === "Specialization") &&
        child.name
      ) {
        if (isQuantityOrUnitTarget(db, normalizeTypeName(child.name), seen)) return true;
      }
    }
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

  // Real, NumericalValue, and Quantity base classes accept numeric scalars & ISQ physical quantity values
  if (
    normTarget === "Real" ||
    normTarget === "NumericalValue" ||
    normTarget === "ScalarQuantityValue" ||
    normTarget === "QuantityValue" ||
    normTarget === "TensorQuantityValue" ||
    normTarget === "VectorQuantityValue"
  ) {
    if (
      NUMERIC_SCALAR_SOURCES.has(normSource) ||
      isKnownIsqQuantityType(normSource) ||
      isQuantityOrUnitTarget(db, normSource)
    ) {
      return true;
    }
  }

  // ISQ / SI physical quantity values & measurement units accept numeric scalars (e.g. `231.0 * 'in' ** 3` or `whlpwr - Cd * v`)
  if (
    NUMERIC_SCALAR_SOURCES.has(normSource) &&
    (isQuantityOrUnitTarget(db, normTarget) || isNumericScalarSpecializationTarget(db, normSource, normTarget))
  ) {
    return true;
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

  // Look up source definition (or Alias) across SysML2 Definition & Modelica Class/Package/Connector symbols
  const candidates = lookupByNameUnquoted(db, normSource);
  for (const cand of candidates) {
    if (!isTypeOrAliasSymbol(cand)) continue;

    // Implicit KerML / SysML root conformance (all occurrences/structures/classes/parts/behaviors conform to Occurrence/Object)
    if (normTarget === "Occurrence" || normTarget === "Object") {
      if (
        cand.ruleName === "KermlStructureDefinition" ||
        cand.ruleName === "KermlClassDefinition" ||
        cand.ruleName === "KermlAssociationDefinition" ||
        cand.ruleName === "KermlAssociationStructureDefinition" ||
        cand.ruleName === "KermlBehaviorDefinition" ||
        cand.ruleName === "OccurrenceDefinition" ||
        cand.ruleName === "PartDefinition" ||
        cand.ruleName === "ItemDefinition" ||
        cand.ruleName === "PortDefinition" ||
        cand.ruleName === "ConnectionDefinition" ||
        cand.ruleName === "InterfaceDefinition" ||
        cand.ruleName === "ActionDefinition" ||
        cand.ruleName === "StateDefinition" ||
        cand.ruleName === "CalculationDefinition" ||
        cand.ruleName === "ConstraintDefinition" ||
        cand.ruleName === "RequirementDefinition" ||
        cand.ruleName === "CaseDefinition" ||
        cand.ruleName === "UseCaseDefinition" ||
        cand.ruleName === "AnalysisCaseDefinition" ||
        cand.ruleName === "VerificationCaseDefinition"
      ) {
        return true;
      }
    }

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

function inferDeclaredOrSubsettedType(db: QueryDB, entry: SymbolEntry, visited = new Set<number>()): string | null {
  if (visited.has(entry.id)) return null;
  visited.add(entry.id);
  const direct = getEffectiveDeclaredTypeString(db, entry);
  if (direct) return direct;
  for (const child of db.childrenOf(entry.id)) {
    if ((child.ruleName === "OwnedSubsetting" || child.ruleName === "OwnedRedefinition") && child.name) {
      const target = resolvePathInScope(db, entry.parentId, stripLeadingTilde(child.name), entry.id);
      if (target) {
        const subType = inferDeclaredOrSubsettedType(db, target, visited);
        if (subType) return subType;
      }
    }
  }
  return null;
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

  // PrimaryExpression with dotted feature chain (e.g. `pOut.voltage`, `transportPassenger.road`, `a.b.c`) or select filter (`a.b.?{...}`)
  if (type === "PrimaryExpression") {
    const primLeaves = collectCstLeaves(node);
    let idx = 0;
    if (primLeaves[0]?.text === "." || primLeaves[0]?.text === "::") idx++;
    const fullChain = primLeaves.length > idx ? readDottedChainFromLeaves(primLeaves, idx) : null;
    const isSelectFilterChain =
      fullChain !== null &&
      (fullChain.nextIdx === primLeaves.length ||
        primLeaves[fullChain.nextIdx]?.text === ".?" ||
        (primLeaves[fullChain.nextIdx]?.text === "." && primLeaves[fullChain.nextIdx + 1]?.text === "?"));
    if (fullChain && isSelectFilterChain) {
      const resolved = resolvePathInScope(db, scopeId, fullChain.text);
      if (resolved) {
        const effType = inferDeclaredOrSubsettedType(db, resolved);
        if (effType) {
          return { typeName: normalizeTypeName(effType) };
        }
      }
      return {};
    }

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
          const effType = inferDeclaredOrSubsettedType(db, resolved);
          if (effType) {
            return { typeName: normalizeTypeName(effType) };
          }
        }
      }
    }
  }

  // InvocationExpression: e.g. `Acceleration(dt, tm, tp)`, `sum(partMasses)`, `PassIf(...)`
  if (type === "InvocationExpression") {
    const typeNode = node.childForFieldName ? node.childForFieldName("type") : node.children?.[0];
    const calleeName = typeNode?.text?.trim() ?? "";
    if (calleeName) {
      const shortCallee = normalizeTypeName(calleeName);
      if (shortCallee === "sum" || shortCallee === "min" || shortCallee === "max" || shortCallee === "abs") {
        for (const ch of node.children || []) {
          if (ch.type === "ArgumentMember" || ch.type === "Argument") {
            return inferExpressionType(db, ch, scopeId);
          }
        }
      }
      const calleeSym = resolvePathInScope(db, scopeId, calleeName);
      if (calleeSym) {
        for (const ch of db.childrenOf(calleeSym.id)) {
          const isReturn =
            ch.name === "return" ||
            ch.ruleName === "ReturnParameterMember" ||
            ch.metadata?.["direction"] === "out" ||
            ch.metadata?.["direction"] === "return" ||
            Boolean(
              db
                .cstText(Math.max(calleeSym.startOffset, ch.startOffset - 16), ch.startOffset, calleeSym)
                ?.trim()
                .endsWith("return"),
            );
          if (isReturn) {
            const retType = getEffectiveDeclaredTypeString(db, ch);
            if (retType) return { typeName: normalizeTypeName(retType) };
          }
        }
      }
    }
    return {};
  }

  // ConstructorExpression: e.g. `new Publish(someTopic, somePublication)`
  if (type === "ConstructorExpression") {
    const instNode = (node.children || []).find((c: SysmlCstNode) => c.type === "InstantiatedTypeMember");
    const rawType =
      instNode?.text?.trim() ??
      (node.childForFieldName ? node.childForFieldName("type")?.text?.trim() : undefined) ??
      "";
    if (rawType) {
      return { typeName: normalizeTypeName(rawType) };
    }
    return {};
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
      const effType = inferDeclaredOrSubsettedType(db, resolved);
      if (effType) {
        return { typeName: normalizeTypeName(effType) };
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
    let hasUnknownOperand = false;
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
      } else {
        hasUnknownOperand = true;
      }
    }
    if (isReal) return { typeName: "Real" };
    if (hasUnknownOperand) return {};
    return { typeName: "Integer" };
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

function getImplicitStdlibBaseNamesForRule(db: QueryDB, entry: SymbolEntry): string[] {
  switch (entry.ruleName) {
    case "PartDefinition":
    case "PartUsage":
      return ["Part", "Item", "Object", "Occurrence"];
    case "ItemDefinition":
    case "ItemUsage":
      return ["Item", "Object", "Occurrence"];
    case "PortDefinition":
    case "PortUsage":
      return ["Port", "Object", "Occurrence"];
    case "OccurrenceDefinition":
    case "OccurrenceUsage":
    case "KermlClassDefinition":
    case "KermlStructureDefinition":
    case "KermlAssociationStructureDefinition":
      return ["Object", "Occurrence"];
    case "ActionDefinition":
    case "ActionUsage":
    case "PerformActionUsage":
    case "KermlBehaviorDefinition":
    case "KermlStepUsage":
    case "CalculationDefinition":
    case "CalculationUsage":
    case "StateDefinition":
    case "StateUsage":
    case "ExhibitStateUsage":
    case "CaseDefinition":
    case "CaseUsage":
    case "AnalysisCaseDefinition":
    case "AnalysisCaseUsage":
    case "VerificationCaseDefinition":
    case "VerificationCaseUsage":
    case "UseCaseDefinition":
    case "UseCaseUsage":
      return ["Performance", "Action", "Occurrence"];
    case "FlowUsage":
    case "SuccessionFlowUsage":
    case "KermlFlowUsage":
      return ["Message", "Transfer", "Occurrence"];
    case "ConnectionDefinition":
    case "ConnectionUsage":
    case "InterfaceDefinition":
    case "InterfaceUsage":
    case "BindingConnectorAsUsage":
    case "SuccessionAsUsage":
    case "KermlConnectorUsage":
    case "KermlAssociationDefinition":
      return ["Link", "Occurrence"];
    case "DefaultReferenceUsage":
    case "KermlFeatureUsage":
    case "ReferenceUsage": {
      const leaves = getSymbolLeaves(db, entry);
      if (leaves.some((l) => l.text === "portion" || l.text === "timeslice" || l.text === "snapshot")) {
        return ["Occurrence"];
      }
      return [];
    }
    default:
      return [];
  }
}

interface TypeCheckerRevisionCache<V> {
  revision: number;
  map: Map<string, V>;
}

const importTargetInfoCache = new WeakMap<
  QueryDB,
  { revision: number; map: Map<number, { targetPath: string; isWildcard: boolean; isRecursive: boolean } | null> }
>();
const importTargetCandidatesCache = new WeakMap<QueryDB, TypeCheckerRevisionCache<SymbolEntry[]>>();
const resolvePathScopeCache = new WeakMap<QueryDB, TypeCheckerRevisionCache<SymbolEntry | null>>();
const packageScopeCache = new WeakMap<
  QueryDB,
  { revision: number; pkgScopes: Map<number, Map<string, SymbolEntry>> }
>();
const activePkgScopeBuilds = new Map<number, number>();
const EMPTY_PKG_SCOPE_MAP = new Map<string, SymbolEntry>();

function isPackageScopeSymbol(entry: SymbolEntry | null | undefined): boolean {
  return Boolean(
    entry && (entry.kind === "Package" || entry.ruleName === "Package" || entry.ruleName === "LibraryPackage"),
  );
}

function getPkgScopesBucket(db: QueryDB): Map<number, Map<string, SymbolEntry>> {
  const rev = typeof db.getRevision === "function" ? db.getRevision() : 0;
  let bucket = packageScopeCache.get(db);
  if (!bucket || bucket.revision !== rev) {
    bucket = { revision: rev, pkgScopes: new Map<number, Map<string, SymbolEntry>>() };
    packageScopeCache.set(db, bucket);
  }
  return bucket.pkgScopes;
}

function registerSymbolInScopeMap(db: QueryDB, map: Map<string, SymbolEntry>, entry: SymbolEntry): void {
  const cleanName = stripSurroundingQuotes(entry.name.trim());
  if (cleanName && !map.has(cleanName)) {
    map.set(cleanName, entry);
  }
  const verifiedSn = getVerifiedShortName(db, entry);
  if (verifiedSn && !map.has(verifiedSn)) {
    map.set(verifiedSn, entry);
  }
  if (entry.name === entry.ruleName || entry.name === "<anonymous>") {
    for (const ch of db.childrenOf(entry.id)) {
      if (ch.ruleName === "OwnedRedefinition" && ch.name) {
        const last = stripSurroundingQuotes(ch.name.split("::").pop()?.split(".").pop()?.trim() ?? "");
        if (last && !map.has(last)) {
          map.set(last, entry);
        }
      }
    }
  }
}

function collectNamespaceRecursiveIntoMap(
  db: QueryDB,
  ns: SymbolEntry,
  map: Map<string, SymbolEntry>,
  visitedIds: Set<number>,
): void {
  if (visitedIds.has(ns.id)) return;
  visitedIds.add(ns.id);
  const children = db.childrenOf(ns.id);
  for (const ch of children) {
    if (isDeclarationSymbol(ch)) {
      registerSymbolInScopeMap(db, map, ch);
    }
  }
  for (const ch of children) {
    if (ch.kind === "Package" || ch.kind === "Definition") {
      collectNamespaceRecursiveIntoMap(db, ch, map, visitedIds);
    }
  }
}

function collectMembersFromTypeDefIntoMap(
  db: QueryDB,
  typeDef: SymbolEntry,
  map: Map<string, SymbolEntry>,
  visited = new Set<number>(),
): void {
  if (visited.has(typeDef.id)) return;
  visited.add(typeDef.id);

  for (const ch of db.childrenOf(typeDef.id)) {
    if (isDeclarationSymbol(ch)) {
      registerSymbolInScopeMap(db, map, ch);
    }
  }

  for (const sup of typeDef.inherits || []) {
    const norm = normalizeTypeName(sup);
    const candidates = lookupByNameUnquoted(db, norm);
    const parentDef = candidates.find((c) => isTypeOrAliasSymbol(c)) ?? candidates[0];
    if (parentDef) {
      collectMembersFromTypeDefIntoMap(db, parentDef, map, visited);
    }
  }

  for (const child of db.childrenOf(typeDef.id)) {
    if (
      child.ruleName === "OwnedSubclassification" ||
      child.ruleName === "Subclassification" ||
      child.kind === "Specialization" ||
      child.kind === "Extends"
    ) {
      if (child.name) {
        const norm = normalizeTypeName(child.name);
        const candidates = lookupByNameUnquoted(db, norm);
        const parentDef = candidates.find((c) => isTypeOrAliasSymbol(c)) ?? candidates[0];
        if (parentDef) {
          collectMembersFromTypeDefIntoMap(db, parentDef, map, visited);
        }
      }
    }
  }

  for (const baseName of getImplicitStdlibBaseNamesForRule(db, typeDef)) {
    const baseCandidates = db.byName(baseName).filter((c) => c.kind === "Definition" && isTypeOrAliasSymbol(c));
    for (const baseDef of baseCandidates) {
      collectMembersFromTypeDefIntoMap(db, baseDef, map, visited);
    }
  }
}

function collectNonPackageWildcardMembers(
  db: QueryDB,
  curr: SymbolEntry,
  map: Map<string, SymbolEntry>,
  importVisited: Set<number>,
  visited: Set<number>,
  depth: number,
): number {
  if (depth > 16 || visited.has(curr.id)) return Infinity;
  visited.add(curr.id);
  let minSkippedDepth = Infinity;

  if (isNamespaceLikeSymbol(curr) || isTypeOrAliasSymbol(curr)) {
    for (const ch of db.childrenOf(curr.id)) {
      if (isDeclarationSymbol(ch)) {
        registerSymbolInScopeMap(db, map, ch);
      }
    }
  }

  if (curr.kind === "Alias" && curr.inherits?.[0]) {
    const aliasTarget = resolvePathInScopeWithVisited(
      db,
      curr.parentId,
      curr.inherits[0],
      importVisited,
      undefined,
      depth + 1,
    );
    if (aliasTarget && aliasTarget.id !== curr.id) {
      if (isPackageScopeSymbol(aliasTarget)) {
        const sub = buildOrGetPackageScopeMapInternal(db, aliasTarget.id);
        if (sub.minSkippedDepth < minSkippedDepth) minSkippedDepth = sub.minSkippedDepth;
        for (const [k, v] of sub.map) {
          if (!map.has(k)) map.set(k, v);
        }
      } else {
        const d = collectNonPackageWildcardMembers(db, aliasTarget, map, importVisited, visited, depth + 1);
        if (d < minSkippedDepth) minSkippedDepth = d;
      }
    }
  }

  if (isNamespaceLikeSymbol(curr) || isTypeOrAliasSymbol(curr)) {
    for (const imp of db.childrenOf(curr.id)) {
      if (imp.kind !== "Import" || importVisited.has(imp.id)) continue;
      importVisited.add(imp.id);
      const info = getImportTargetInfo(db, imp);
      if (!info) continue;
      if (info.isWildcard) {
        const pkgSyms = resolveImportTargetCandidates(
          db,
          curr.id,
          info.targetPath,
          importVisited,
          undefined,
          depth + 1,
        );
        for (const pkgSym of pkgSyms) {
          if (info.isRecursive) {
            collectNamespaceRecursiveIntoMap(db, pkgSym, map, new Set());
          } else if (isPackageScopeSymbol(pkgSym)) {
            const sub = buildOrGetPackageScopeMapInternal(db, pkgSym.id);
            if (sub.minSkippedDepth < minSkippedDepth) minSkippedDepth = sub.minSkippedDepth;
            for (const [k, v] of sub.map) {
              if (!map.has(k)) map.set(k, v);
            }
          } else {
            const d = collectNonPackageWildcardMembers(db, pkgSym, map, importVisited, visited, depth + 1);
            if (d < minSkippedDepth) minSkippedDepth = d;
          }
        }
      } else {
        const tailSeg = splitQualifiedPath(info.targetPath).pop() ?? info.targetPath;
        const tailKey = stripSurroundingQuotes(tailSeg.trim());
        if (tailKey && !map.has(tailKey)) {
          const memSyms = resolveImportTargetCandidates(
            db,
            curr.id,
            info.targetPath,
            importVisited,
            undefined,
            depth + 1,
          );
          if (memSyms.length > 0) {
            map.set(tailKey, memSyms[0]!);
          }
        }
      }
    }
  }

  const effectiveTypeStr = getEffectiveDeclaredTypeString(db, curr);
  if (effectiveTypeStr) {
    const typeResolved = resolvePathInScopeWithVisited(
      db,
      curr.parentId,
      effectiveTypeStr,
      importVisited,
      undefined,
      depth + 1,
    );
    let typeDef: SymbolEntry | null = null;
    if (typeResolved && isTypeOrAliasSymbol(typeResolved)) {
      typeDef = typeResolved;
    } else {
      const norm = normalizeTypeName(effectiveTypeStr);
      const candidates = lookupByNameUnquoted(db, norm);
      typeDef = candidates.find((c) => isTypeOrAliasSymbol(c)) ?? candidates[0] ?? null;
    }
    if (typeDef) {
      collectMembersFromTypeDefIntoMap(db, typeDef, map, new Set(visited));
    }
  }

  for (const child of db.childrenOf(curr.id)) {
    if (
      (child.ruleName === "OwnedSubclassification" ||
        child.ruleName === "Subclassification" ||
        child.ruleName === "OwnedRedefinition" ||
        child.ruleName === "OwnedSubsetting") &&
      child.name
    ) {
      const sup = resolvePathInScopeWithVisited(
        db,
        curr.parentId,
        stripLeadingTilde(child.name),
        importVisited,
        curr.id,
        depth + 1,
      );
      if (sup) {
        const d = collectNonPackageWildcardMembers(db, sup, map, importVisited, visited, depth + 1);
        if (d < minSkippedDepth) minSkippedDepth = d;
      }
    }
  }

  for (const baseName of getImplicitStdlibBaseNamesForRule(db, curr)) {
    const baseCandidates = db.byName(baseName).filter((c) => c.kind === "Definition" && isTypeOrAliasSymbol(c));
    for (const baseDef of baseCandidates) {
      collectMembersFromTypeDefIntoMap(db, baseDef, map, new Set(visited));
    }
  }

  return minSkippedDepth;
}

function buildOrGetPackageScopeMapInternal(
  db: QueryDB,
  pkgId: number,
): { map: Map<string, SymbolEntry>; minSkippedDepth: number } {
  const pkgScopes = getPkgScopesBucket(db);
  const cached = pkgScopes.get(pkgId);
  if (cached) {
    return { map: cached, minSkippedDepth: Infinity };
  }
  const activeDepth = activePkgScopeBuilds.get(pkgId);
  if (activeDepth !== undefined) {
    return { map: EMPTY_PKG_SCOPE_MAP, minSkippedDepth: activeDepth };
  }

  const myDepth = activePkgScopeBuilds.size;
  activePkgScopeBuilds.set(pkgId, myDepth);
  let minSkippedDepth = Infinity;
  const map = new Map<string, SymbolEntry>();
  try {
    const children = db.childrenOf(pkgId);
    for (const c of children) {
      if (isDeclarationSymbol(c)) {
        registerSymbolInScopeMap(db, map, c);
      }
    }

    const localImportVisited = new Set<number>();
    for (const imp of children) {
      if (imp.kind !== "Import" || localImportVisited.has(imp.id)) continue;
      localImportVisited.add(imp.id);
      const info = getImportTargetInfo(db, imp);
      if (!info) continue;

      if (info.isWildcard) {
        const pkgSyms = resolveImportTargetCandidates(db, pkgId, info.targetPath, localImportVisited, undefined, 1);
        for (const pkgSym of pkgSyms) {
          if (info.isRecursive) {
            collectNamespaceRecursiveIntoMap(db, pkgSym, map, new Set());
          } else if (isPackageScopeSymbol(pkgSym)) {
            if (pkgSym.id === pkgId) continue;
            const sub = buildOrGetPackageScopeMapInternal(db, pkgSym.id);
            if (sub.minSkippedDepth < minSkippedDepth) {
              minSkippedDepth = sub.minSkippedDepth;
            }
            for (const [k, v] of sub.map) {
              if (!map.has(k)) map.set(k, v);
            }
          } else {
            const d = collectNonPackageWildcardMembers(db, pkgSym, map, localImportVisited, new Set(), 1);
            if (d < minSkippedDepth) {
              minSkippedDepth = d;
            }
          }
        }
      } else {
        const tailSeg = splitQualifiedPath(info.targetPath).pop() ?? info.targetPath;
        const tailKey = stripSurroundingQuotes(tailSeg.trim());
        if (tailKey && !map.has(tailKey)) {
          const memSyms = resolveImportTargetCandidates(db, pkgId, info.targetPath, localImportVisited, undefined, 1);
          if (memSyms.length > 0) {
            map.set(tailKey, memSyms[0]!);
          }
        }
      }
    }

    if (minSkippedDepth >= myDepth) {
      pkgScopes.set(pkgId, map);
    }
    return { map, minSkippedDepth };
  } finally {
    activePkgScopeBuilds.delete(pkgId);
  }
}

function getOrBuildPackageScopeMap(db: QueryDB, pkgId: number): Map<string, SymbolEntry> {
  return buildOrGetPackageScopeMapInternal(db, pkgId).map;
}

function getTcRevCache<V>(cache: WeakMap<QueryDB, TypeCheckerRevisionCache<V>>, db: QueryDB): Map<string, V> {
  const rev = typeof db.getRevision === "function" ? db.getRevision() : 0;
  let bucket = cache.get(db);
  if (!bucket || bucket.revision !== rev) {
    bucket = { revision: rev, map: new Map<string, V>() };
    cache.set(db, bucket);
  }
  return bucket.map;
}

function getImportTargetInfo(
  db: QueryDB,
  imp: SymbolEntry,
): { targetPath: string; isWildcard: boolean; isRecursive: boolean } | null {
  const rev = typeof db.getRevision === "function" ? db.getRevision() : 0;
  let bucket = importTargetInfoCache.get(db);
  if (!bucket || bucket.revision !== rev) {
    bucket = { revision: rev, map: new Map() };
    importTargetInfoCache.set(db, bucket);
  }
  const cached = bucket.map.get(imp.id);
  if (cached !== undefined) {
    return cached;
  }
  let raw = (imp.name && imp.name !== "<anonymous>" ? imp.name : "").trim();
  if (!raw) {
    const refChild = db.childrenOf(imp.id).find((c) => c.kind === "Reference" && c.name);
    if (refChild?.name) raw = refChild.name.trim();
  }
  if (!raw) {
    bucket.map.set(imp.id, null);
    return null;
  }
  let isRecursive = Boolean(imp.metadata?.["isRecursive"]) || raw.endsWith("::**");
  let isWildcard = imp.ruleName === "NamespaceImport" || raw.endsWith("::*") || raw.endsWith("::**");
  let clean = raw;
  while (clean.endsWith("::**") || clean.endsWith("::*") || clean.endsWith(".*")) {
    if (clean.endsWith("::**")) isRecursive = true;
    isWildcard = true;
    clean = clean.endsWith(".*") ? clean.slice(0, -2) : stripNamespaceWildcard(clean);
  }
  clean = clean.trim();
  if (!isRecursive && isWildcard) {
    const txt = db.cstText(imp.startOffset, imp.endOffset, imp);
    if (txt && txt.includes("::**")) isRecursive = true;
  }
  const res = clean ? { targetPath: clean, isWildcard, isRecursive } : null;
  bucket.map.set(imp.id, res);
  return res;
}

function findInNamespaceRecursive(
  db: QueryDB,
  ns: SymbolEntry,
  segName: string,
  visitedIds: Set<number>,
): SymbolEntry | null {
  if (visitedIds.has(ns.id)) return null;
  visitedIds.add(ns.id);
  for (const ch of db.childrenOf(ns.id)) {
    if (isDeclarationSymbol(ch) && matchesSymbolNameOrShortName(db, ch, segName)) {
      return ch;
    }
  }
  for (const ch of db.childrenOf(ns.id)) {
    if (ch.kind === "Package" || ch.kind === "Definition") {
      const hit = findInNamespaceRecursive(db, ch, segName, visitedIds);
      if (hit) return hit;
    }
  }
  return null;
}

function resolveDirectLexicalOrGlobalAll(
  db: QueryDB,
  scopeId: number | null,
  rawName: string,
  excludeId?: number,
): SymbolEntry[] {
  const results: SymbolEntry[] = [];
  const seen = new Set<number>();
  let currId: number | null = scopeId;
  const visitedScopes = new Set<number>();
  while (currId != null && !visitedScopes.has(currId)) {
    visitedScopes.add(currId);
    for (const c of db.childrenOf(currId)) {
      if (
        c.id !== excludeId &&
        isDeclarationSymbol(c) &&
        matchesSymbolNameOrShortName(db, c, rawName) &&
        !seen.has(c.id)
      ) {
        seen.add(c.id);
        results.push(c);
      }
    }
    currId = db.symbol(currId)?.parentId ?? null;
  }
  for (const c of lookupByNameUnquoted(db, rawName)) {
    if (
      c.id !== excludeId &&
      isDeclarationSymbol(c) &&
      (c.parentId === null || c.kind === "Package") &&
      !seen.has(c.id)
    ) {
      seen.add(c.id);
      results.push(c);
    }
  }
  return results;
}

function resolveImportTargetCandidates(
  db: QueryDB,
  scopeId: number | null,
  targetPath: string,
  importVisited: Set<number>,
  excludeId?: number,
  depth = 0,
): SymbolEntry[] {
  if (!targetPath || depth > 16) return [];
  const canCache = excludeId === undefined && depth <= 1;
  const candMap = canCache ? getTcRevCache(importTargetCandidatesCache, db) : null;
  const cacheKey = canCache ? `${scopeId ?? -1}|${targetPath}` : "";
  if (candMap && candMap.has(cacheKey)) {
    const hit = candMap.get(cacheKey)!;
    for (const s of hit) db.symbol(s.id);
    return hit;
  }

  const segs = splitQualifiedPath(targetPath);
  if (segs[0] === "$" && segs.length > 1) segs.shift();
  if (segs.length === 0) return [];
  let result: SymbolEntry[] | null = null;
  if (segs.length === 1) {
    const directs = resolveDirectLexicalOrGlobalAll(db, scopeId, segs[0]!, excludeId);
    if (directs.length > 0) result = directs;
  } else {
    const roots = resolveDirectLexicalOrGlobalAll(db, scopeId, segs[0]!, excludeId);
    const matches: SymbolEntry[] = [];
    for (const root of roots) {
      let cur: SymbolEntry | null = root;
      for (let i = 1; i < segs.length && cur; i++) {
        cur =
          db
            .childrenOf(cur.id)
            .find(
              (c) => c.id !== excludeId && isDeclarationSymbol(c) && matchesSymbolNameOrShortName(db, c, segs[i]!),
            ) ?? null;
      }
      if (cur && cur.id !== excludeId) matches.push(cur);
    }
    if (matches.length > 0) result = matches;
  }
  if (!result) {
    const fallback = resolvePathInScopeWithVisited(db, scopeId, targetPath, importVisited, excludeId, depth);
    result = fallback ? [fallback] : [];
  }
  if (candMap) candMap.set(cacheKey, result);
  return result;
}

function resolveFeatureInScopeLocal(
  db: QueryDB,
  scopeId: number | null,
  name: string,
  importVisited = new Set<number>(),
  excludeId?: number,
  depth = 0,
): SymbolEntry | null {
  if (depth > 16) return null;
  const scopeSymInitial = scopeId !== null ? db.symbol(scopeId) : undefined;
  if (
    scopeSymInitial &&
    scopeSymInitial.id !== excludeId &&
    matchesSymbolNameOrShortName(db, scopeSymInitial, name) &&
    isDeclarationSymbol(scopeSymInitial)
  ) {
    return scopeSymInitial;
  }

  let currId: number | null = scopeId;
  const visitedScopes = new Set<number>();
  const lookupKey = stripSurroundingQuotes(name.trim());
  while (currId != null && !visitedScopes.has(currId)) {
    visitedScopes.add(currId);
    const scopeSym = currId === scopeId ? scopeSymInitial : db.symbol(currId);
    if (excludeId === undefined && isPackageScopeSymbol(scopeSym) && !activePkgScopeBuilds.has(currId)) {
      const pkgMap = getOrBuildPackageScopeMap(db, currId);
      const hit = lookupKey ? pkgMap.get(lookupKey) : undefined;
      if (hit) {
        db.symbol(hit.id);
        return hit;
      }
      currId = scopeSym?.parentId ?? null;
      continue;
    }

    const children = db.childrenOf(currId);
    const found = children.find(
      (c) => c.id !== excludeId && isDeclarationSymbol(c) && matchesSymbolNameOrShortName(db, c, name),
    );
    if (found) return found;

    // Search imported namespaces & memberships declared in this lexical scope
    for (const imp of children) {
      if (imp.kind !== "Import" || importVisited.has(imp.id)) continue;
      importVisited.add(imp.id);
      const info = getImportTargetInfo(db, imp);
      if (!info) continue;
      if (info.isWildcard) {
        const pkgSyms = resolveImportTargetCandidates(db, currId, info.targetPath, importVisited, excludeId, depth + 1);
        for (const pkgSym of pkgSyms) {
          const hit = info.isRecursive
            ? findInNamespaceRecursive(db, pkgSym, name, new Set())
            : stepIntoMemberOrTypedFeature(db, pkgSym, name, new Set(), excludeId, importVisited, depth + 1);
          if (hit) return hit;
        }
      } else {
        const tailSeg = splitQualifiedPath(info.targetPath).pop() ?? info.targetPath;
        if (stripSurroundingQuotes(tailSeg) === stripSurroundingQuotes(name.trim())) {
          const memSyms = resolveImportTargetCandidates(
            db,
            currId,
            info.targetPath,
            importVisited,
            excludeId,
            depth + 1,
          );
          for (const memSym of memSyms) {
            if (memSym.id !== excludeId) return memSym;
          }
        }
      }
    }

    currId = scopeSym?.parentId ?? null;
  }
  const globals = lookupByNameUnquoted(db, name)
    .filter((c) => c.id !== excludeId && isDeclarationSymbol(c))
    .sort((a, b) => {
      const rank = (s: SymbolEntry) => {
        const uri = s.resourceId ?? "";
        if (!uri.startsWith("sysml2://stdlib/")) return 0;
        if (uri.startsWith("sysml2://stdlib/omg/")) return 1;
        return 2;
      };
      return rank(a) - rank(b);
    });
  return globals[0] ?? null;
}

function stepIntoMemberOrTypedFeature(
  db: QueryDB,
  curr: SymbolEntry,
  segName: string,
  visited = new Set<number>(),
  excludeId?: number,
  importVisited = new Set<number>(),
  depth = 0,
): SymbolEntry | null {
  if (depth > 16 || visited.has(curr.id)) return null;
  visited.add(curr.id);

  if (excludeId === undefined && isPackageScopeSymbol(curr) && !activePkgScopeBuilds.has(curr.id)) {
    db.symbol(curr.id);
    const pkgMap = getOrBuildPackageScopeMap(db, curr.id);
    const key = stripSurroundingQuotes(segName.trim());
    const hit = key ? pkgMap.get(key) : undefined;
    if (hit) {
      db.symbol(hit.id);
      return hit;
    }
    return null;
  }

  const directChild: SymbolEntry | undefined = db
    .childrenOf(curr.id)
    .find((c) => c.id !== excludeId && isDeclarationSymbol(c) && matchesSymbolNameOrShortName(db, c, segName));
  if (directChild && (isNamespaceLikeSymbol(curr) || isTypeOrAliasSymbol(curr))) {
    return directChild;
  }

  if (curr.kind === "Alias" && curr.inherits?.[0]) {
    const aliasTarget = resolvePathInScopeWithVisited(
      db,
      curr.parentId,
      curr.inherits[0],
      importVisited,
      excludeId,
      depth + 1,
    );
    if (aliasTarget && aliasTarget.id !== curr.id) {
      const viaAlias = stepIntoMemberOrTypedFeature(
        db,
        aliasTarget,
        segName,
        visited,
        excludeId,
        importVisited,
        depth + 1,
      );
      if (viaAlias) return viaAlias;
    }
  }

  // Follow re-exported / imported members inside Package/Namespace/Definition
  if (isNamespaceLikeSymbol(curr) || isTypeOrAliasSymbol(curr)) {
    for (const imp of db.childrenOf(curr.id)) {
      if (imp.kind !== "Import" || importVisited.has(imp.id)) continue;
      importVisited.add(imp.id);
      const info = getImportTargetInfo(db, imp);
      if (!info) continue;
      if (info.isWildcard) {
        const pkgSyms = resolveImportTargetCandidates(
          db,
          curr.id,
          info.targetPath,
          importVisited,
          excludeId,
          depth + 1,
        );
        for (const pkgSym of pkgSyms) {
          const hit = info.isRecursive
            ? findInNamespaceRecursive(db, pkgSym, segName, new Set())
            : stepIntoMemberOrTypedFeature(db, pkgSym, segName, visited, excludeId, importVisited, depth + 1);
          if (hit) return hit;
        }
      } else {
        const tailSeg = splitQualifiedPath(info.targetPath).pop() ?? info.targetPath;
        if (stripSurroundingQuotes(tailSeg) === stripSurroundingQuotes(segName.trim())) {
          const memSyms = resolveImportTargetCandidates(
            db,
            curr.id,
            info.targetPath,
            importVisited,
            excludeId,
            depth + 1,
          );
          for (const memSym of memSyms) {
            if (memSym.id !== excludeId) return memSym;
          }
        }
      }
    }
  }

  // Follow explicit type definition (skipping `featured by` TypeFeaturing!)
  let typeDef: SymbolEntry | null = null;
  const effectiveTypeStr = getEffectiveDeclaredTypeString(db, curr);
  if (effectiveTypeStr) {
    const typeResolved = resolvePathInScopeWithVisited(
      db,
      curr.parentId,
      effectiveTypeStr,
      importVisited,
      undefined,
      depth + 1,
    );
    if (typeResolved && isTypeOrAliasSymbol(typeResolved)) {
      typeDef = typeResolved;
    } else {
      const norm = normalizeTypeName(effectiveTypeStr);
      const candidates = lookupByNameUnquoted(db, norm);
      typeDef = candidates.find((c) => isTypeOrAliasSymbol(c)) ?? candidates[0] ?? null;
    }
  }

  if (typeDef) {
    const member = findMemberInTypeDef(db, typeDef, segName, new Set(visited));
    if (member) return member;
  }

  // Also follow explicit OwnedSubclassification / OwnedRedefinition / OwnedSubsetting on `curr`
  for (const child of db.childrenOf(curr.id)) {
    if (
      (child.ruleName === "OwnedSubclassification" ||
        child.ruleName === "Subclassification" ||
        child.ruleName === "OwnedRedefinition" ||
        child.ruleName === "OwnedSubsetting") &&
      child.name
    ) {
      const sup = resolvePathInScopeWithVisited(
        db,
        curr.parentId,
        stripLeadingTilde(child.name),
        importVisited,
        curr.id,
        depth + 1,
      );
      if (sup) {
        const hit = stepIntoMemberOrTypedFeature(db, sup, segName, visited, excludeId, importVisited, depth + 1);
        if (hit) return hit;
      }
    }
  }

  // Implicit KerML / SysML standard library base classifiers (Occurrence, Message, Performance, etc.)
  for (const baseName of getImplicitStdlibBaseNamesForRule(db, curr)) {
    const baseCandidates = db.byName(baseName).filter((c) => c.kind === "Definition" && isTypeOrAliasSymbol(c));
    for (const baseDef of baseCandidates) {
      const hit = findMemberInTypeDef(db, baseDef, segName, new Set(visited));
      if (hit) return hit;
    }
  }

  return directChild ?? null;
}

function resolvePathInScopeWithVisited(
  db: QueryDB,
  scopeId: number | null,
  pathStr: string,
  importVisited: Set<number>,
  excludeId?: number,
  depth = 0,
): SymbolEntry | null {
  if (!pathStr || depth > 16) return null;
  const cleanPath = pathStr.trim();

  if (cleanPath.includes("::") || cleanPath.includes(".")) {
    const segments = splitQualifiedPath(cleanPath);
    if (segments.length === 0) return null;
    // KerML unquoted `$::...` root namespace prefix
    if (segments[0] === "$" && segments.length > 1) {
      segments.shift();
    }
    const rootName = segments[0]!;
    const rest = segments.slice(1);
    const candidateRoots: SymbolEntry[] = [];
    const localRoot = resolveFeatureInScopeLocal(db, scopeId, rootName, new Set(importVisited), excludeId, depth);
    if (localRoot) candidateRoots.push(localRoot);
    if (cleanPath.includes("::")) {
      const globalRoots = lookupByNameUnquoted(db, rootName)
        .filter((c) => c.id !== excludeId && isDeclarationSymbol(c))
        .sort((a, b) => {
          const rank = (s: SymbolEntry) => {
            const uri = s.resourceId ?? "";
            if (!uri.startsWith("sysml2://stdlib/")) return 0;
            if (uri.startsWith("sysml2://stdlib/omg/")) return 1;
            return 2;
          };
          return rank(a) - rank(b);
        });
      for (const globalSym of globalRoots) {
        if (!candidateRoots.some((r) => r.id === globalSym.id)) {
          candidateRoots.push(globalSym);
        }
      }
    }
    for (const root of candidateRoots) {
      let curr: SymbolEntry | null = root;
      for (const seg of rest) {
        if (!curr) break;
        curr = stepIntoMemberOrTypedFeature(db, curr, seg, new Set(), excludeId, new Set<number>(), depth);
      }
      if (curr && curr.id !== excludeId) return curr;
    }
    return null;
  }

  return resolveFeatureInScopeLocal(db, scopeId, cleanPath, importVisited, excludeId, depth);
}

/**
 * Resolves a potentially hierarchical or qualified feature path (e.g. "engine.fuelIn", "a.b.c", "Pkg::Member")
 * within an enclosing scope.
 */
export function resolvePathInScope(
  db: QueryDB,
  scopeId: number | null,
  pathStr: string,
  excludeId?: number,
): SymbolEntry | null {
  if (!pathStr) return null;
  const cacheMap = getTcRevCache(resolvePathScopeCache, db);
  const key = `${scopeId ?? -1}|${excludeId ?? -1}|${pathStr}`;
  if (cacheMap.has(key)) {
    const hit = cacheMap.get(key) ?? null;
    if (hit) db.symbol(hit.id);
    return hit;
  }
  const res = resolvePathInScopeWithVisited(db, scopeId, pathStr, new Set<number>(), excludeId);
  cacheMap.set(key, res);
  return res;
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
  const member = db
    .childrenOf(typeDef.id)
    .find((c) => isDeclarationSymbol(c) && matchesSymbolNameOrShortName(db, c, memberName));
  if (member) return member;

  // 2. Inherits from SymbolEntry.inherits
  for (const sup of typeDef.inherits || []) {
    const norm = normalizeTypeName(sup);
    const candidates = lookupByNameUnquoted(db, norm);
    const parentDef = candidates.find((c) => isTypeOrAliasSymbol(c)) ?? candidates[0];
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
        const candidates = lookupByNameUnquoted(db, norm);
        const parentDef = candidates.find((c) => isTypeOrAliasSymbol(c)) ?? candidates[0];
        if (parentDef) {
          const found = findMemberInTypeDef(db, parentDef, memberName, visited);
          if (found) return found;
        }
      }
    }
  }

  // 4. Implicit KerML / SysML stdlib base classifiers
  for (const baseName of getImplicitStdlibBaseNamesForRule(db, typeDef)) {
    const baseCandidates = db.byName(baseName).filter((c) => c.kind === "Definition" && isTypeOrAliasSymbol(c));
    for (const baseDef of baseCandidates) {
      const found = findMemberInTypeDef(db, baseDef, memberName, visited);
      if (found) return found;
    }
  }

  return null;
}

const RESULT_EXPR_ALLOWED_RULES = new Set([
  "CalculationDefinition",
  "CalculationUsage",
  "KermlFunctionDefinition",
  "KermlCalculationUsage",
]);

const SCALAR_PRIMITIVE_TYPES = new Set([
  "Integer",
  "Real",
  "Boolean",
  "String",
  "Natural",
  "Positive",
  "Rational",
  "Complex",
  "UnlimitedNatural",
  "BooleanValue",
  "StringValue",
  "IntegerValue",
  "RealValue",
]);

/**
 * Statically validates that an attribute or feature binding matches its declared type.
 */
export function checkFeatureAssignmentType(db: QueryDB, self: SymbolEntry): LintResult | null {
  // 1. Resolve declared type of feature (ignoring `featured by` TypeFeaturing!)
  const declaredTypeName = getEffectiveDeclaredTypeString(db, self);
  if (!declaredTypeName) return null;

  // 2. Locate value expression node in CST (only `FeatureValue` `= ...` / `:= ...`, or `ResultExpressionMember` on calculations)
  const cst = db.cstNode(self.id) as SysmlCstNode | null | undefined;
  if (!cst) return null;

  let exprNode: SysmlCstNode | null | undefined = null;
  let isBindingFeatureValue = false;
  for (const child of cst.children || []) {
    if (child.type === "ResultExpressionMember" && RESULT_EXPR_ALLOWED_RULES.has(self.ruleName)) {
      exprNode = child.childForFieldName?.("ownedRelatedElement");
      break;
    }
    if (child.type === "FeatureValue" || child.type === "_ValuePart" || child.type === "ValuePart") {
      isBindingFeatureValue = !collectCstLeaves(child).some((l) => l.text === ":=");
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
    const isDirectAssignable = isTypeAssignable(db, inferRes.typeName, declaredTypeName);
    // In SysML v2 / KerML, a FeatureValue (`= expr`) on a non-scalar occurrence/item/part usage
    // creates a BindingConnector that can specialize/narrow the bound occurrence (e.g.,
    // `out item assembledVehicle : AssembledVehicle = 'vehicle assy without engine' { ... }`).
    const isSpecializationBinding =
      isBindingFeatureValue &&
      self.ruleName !== "AttributeUsage" &&
      !SCALAR_PRIMITIVE_TYPES.has(normalizeTypeName(declaredTypeName)) &&
      !SCALAR_PRIMITIVE_TYPES.has(normalizeTypeName(inferRes.typeName)) &&
      isTypeAssignable(db, declaredTypeName, inferRes.typeName);

    if (!isDirectAssignable && !isSpecializationBinding) {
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

interface PortFeatureSig {
  name: string;
  typeName: string | null;
  direction: "in" | "out" | "inout";
}

function getPortTypingInfo(db: QueryDB, entry: SymbolEntry): { baseType: string | null; isConjugated: boolean } {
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
}

function normalizeMemberDirection(db: QueryDB, member: SymbolEntry, isConjugated: boolean): "in" | "out" | "inout" {
  const rawDir = String(member.metadata?.["direction"] ?? member.metadata?.["causality"] ?? "").toLowerCase();
  let dir: "in" | "out" | "inout" = "inout";
  if (rawDir === "in" || rawDir === "input") {
    dir = "in";
  } else if (rawDir === "out" || rawDir === "output") {
    dir = "out";
  } else {
    const firstLeaf = getSymbolLeaves(db, member)[0]?.text;
    if (firstLeaf === "in") dir = "in";
    else if (firstLeaf === "out") dir = "out";
  }
  if (isConjugated) {
    if (dir === "in") return "out";
    if (dir === "out") return "in";
  }
  return dir;
}

/**
 * Collects declared and inherited features of a port definition, applying port conjugation if present.
 */
function collectPortDefinitionFeatures(
  db: QueryDB,
  typeName: string,
  scopeId: number | null,
  isConjugated: boolean,
): PortFeatureSig[] | null {
  const rootDef =
    resolvePathInScope(db, scopeId, typeName) ??
    lookupByNameUnquoted(db, typeName).find((c) => isTypeOrAliasSymbol(c)) ??
    null;
  if (!rootDef || !isTypeOrAliasSymbol(rootDef)) return null;

  const features: PortFeatureSig[] = [];
  const seenFeatureNames = new Set<string>();
  const visitedIds = new Set<number>();
  const queue: SymbolEntry[] = [rootDef];

  while (queue.length > 0) {
    const defSym = queue.shift()!;
    if (visitedIds.has(defSym.id)) continue;
    visitedIds.add(defSym.id);

    for (const child of db.childrenOf(defSym.id)) {
      if (
        child.ruleName === "OwnedSubclassification" ||
        child.ruleName === "Subclassification" ||
        child.kind === "Specialization"
      ) {
        if (child.name) {
          const sup =
            resolvePathInScope(db, defSym.parentId, child.name) ??
            lookupByNameUnquoted(db, normalizeTypeName(child.name)).find((c) => isTypeOrAliasSymbol(c));
          if (sup && !visitedIds.has(sup.id)) queue.push(sup);
        }
        continue;
      }
      if (!isDeclarationSymbol(child) || child.ruleName === "ConjugatedPortDefinition") continue;
      const rawName = child.name && child.name !== "<anonymous>" ? stripSurroundingQuotes(child.name).trim() : "";
      const key = rawName.toLowerCase();
      if (key && seenFeatureNames.has(key)) continue;
      if (key) seenFeatureNames.add(key);

      const featType = inferDeclaredOrSubsettedType(db, child);
      features.push({
        name: key,
        typeName: featType ? normalizeTypeName(featType) : null,
        direction: normalizeMemberDirection(db, child, isConjugated),
      });
    }

    for (const supName of defSym.inherits || []) {
      const sup =
        resolvePathInScope(db, defSym.parentId, supName) ??
        lookupByNameUnquoted(db, normalizeTypeName(supName)).find((c) => isTypeOrAliasSymbol(c));
      if (sup && !visitedIds.has(sup.id)) queue.push(sup);
    }
  }

  return features;
}

function areDirectionsCompatible(a: "in" | "out" | "inout", b: "in" | "out" | "inout"): boolean {
  return a === "inout" || b === "inout" || a !== b;
}

function areFeatureTypesCompatible(db: QueryDB, t1: string | null, t2: string | null): boolean {
  if (!t1 || !t2) return true;
  return isTypeAssignable(db, t1, t2) || isTypeAssignable(db, t2, t1);
}

/**
 * Checks whether two non-empty port feature signatures are flow/interface compatible.
 */
function arePortFeatureSignaturesCompatible(
  db: QueryDB,
  srcFeatures: PortFeatureSig[],
  tgtFeatures: PortFeatureSig[],
): boolean {
  const [smaller, larger] =
    srcFeatures.length <= tgtFeatures.length ? [srcFeatures, tgtFeatures] : [tgtFeatures, srcFeatures];

  if (smaller.length === 1 && larger.length === 1) {
    const f = smaller[0]!;
    const g = larger[0]!;
    if (!areDirectionsCompatible(f.direction, g.direction)) return false;
    if (!areFeatureTypesCompatible(db, f.typeName, g.typeName)) return false;
    if (f.name && g.name && f.name === g.name) return true;
    return (f.direction === "in" && g.direction === "out") || (f.direction === "out" && g.direction === "in");
  }

  const largerByName = new Map<string, PortFeatureSig>();
  for (const feat of larger) {
    if (feat.name) largerByName.set(feat.name, feat);
  }

  for (const feat of smaller) {
    if (!feat.name) return false;
    const match = largerByName.get(feat.name);
    if (!match) return false;
    if (!areDirectionsCompatible(feat.direction, match.direction)) return false;
    if (!areFeatureTypesCompatible(db, feat.typeName, match.typeName)) return false;
  }

  return true;
}

/**
 * Checks whether an InterfaceDefinition in scope declares `end` features matching both port types.
 */
function hasMatchingInterfaceDefEnds(
  db: QueryDB,
  scopeId: number | null,
  sourceType: string,
  targetType: string,
): boolean {
  const checkInterfaceDef = (iface: SymbolEntry): boolean => {
    const endTypes: string[] = [];
    for (const ch of db.childrenOf(iface.id)) {
      if (!isDeclarationSymbol(ch)) continue;
      const leaves = getSymbolLeaves(db, ch);
      if (leaves[0]?.text === "end" || ch.metadata?.["isEnd"] === true) {
        const t = getPortTypingInfo(db, ch).baseType;
        if (t) endTypes.push(t);
      }
    }
    if (endTypes.length < 2) return false;
    const matchDirect =
      endTypes.some((t) => isTypeAssignable(db, sourceType, t) || isTypeAssignable(db, t, sourceType)) &&
      endTypes.some((t) => isTypeAssignable(db, targetType, t) || isTypeAssignable(db, t, targetType));
    if (!matchDirect) return false;
    for (let i = 0; i < endTypes.length; i++) {
      for (let j = 0; j < endTypes.length; j++) {
        if (i === j) continue;
        if (
          (isTypeAssignable(db, sourceType, endTypes[i]!) || isTypeAssignable(db, endTypes[i]!, sourceType)) &&
          (isTypeAssignable(db, targetType, endTypes[j]!) || isTypeAssignable(db, endTypes[j]!, targetType))
        ) {
          return true;
        }
      }
    }
    return false;
  };

  let currId: number | null = scopeId;
  const visited = new Set<number>();
  while (currId != null && !visited.has(currId)) {
    visited.add(currId);
    for (const ch of db.childrenOf(currId)) {
      if (ch.ruleName === "InterfaceDefinition" && checkInterfaceDef(ch)) return true;
      if (ch.kind === "Package") {
        for (const pkgCh of db.childrenOf(ch.id)) {
          if (pkgCh.ruleName === "InterfaceDefinition" && checkInterfaceDef(pkgCh)) return true;
        }
      }
    }
    currId = db.symbol(currId)?.parentId ?? null;
  }
  return false;
}

function isShorthandAnonymousConnect(db: QueryDB, self: SymbolEntry): boolean {
  if (self.ruleName !== "ConnectionUsage") return false;
  if (self.name && self.name !== "<anonymous>" && self.name !== "ConnectionUsage") return false;
  const leaves = getSymbolLeaves(db, self);
  return leaves[0]?.text === "connect";
}

/**
 * Statically validates that port and connector endpoints are plug-compatible.
 */
export function checkConnectionTypeCompatibility(db: QueryDB, self: SymbolEntry): LintResult | null {
  const refs = db.childrenOf(self.id).filter((c) => c.kind === "Reference");
  if (refs.length < 2) return null;

  const portLookupDb = makePortLookupDb(db);
  const registry = getSharedTypeRegistry();

  const isPortEndpoint = (entry: SymbolEntry): boolean =>
    entry.ruleName === "PortUsage" || entry.ruleName === "PortDefinition" || Boolean(entry.metadata?.["isPort"]);

  const isInsideInterfaceDef = self.parentId !== null && db.symbol(self.parentId)?.ruleName === "InterfaceDefinition";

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

      // General ConnectionUsage associations where either endpoint is a non-port part/item/occurrence
      // connect arbitrary domain types; only enforce port compatibility on interfaces or port-to-port connections.
      if (self.ruleName !== "InterfaceUsage" && (!isPortEndpoint(sourceEntry) || !isPortEndpoint(targetEntry))) {
        continue;
      }

      const srcTyping = getPortTypingInfo(db, sourceEntry);
      const tgtTyping = getPortTypingInfo(db, targetEntry);
      const sourceType = srcTyping.baseType;
      const targetType = tgtTyping.baseType;

      if (sourceType && targetType && sourceType !== targetType) {
        // Check if one specializes the other
        const compat1 = isTypeAssignable(db, sourceType, targetType);
        const compat2 = isTypeAssignable(db, targetType, sourceType);
        if (compat1 || compat2) continue;

        const srcFeatures = collectPortDefinitionFeatures(db, sourceType, sourceEntry.parentId, srcTyping.isConjugated);
        const tgtFeatures = collectPortDefinitionFeatures(db, targetType, targetEntry.parentId, tgtTyping.isConjugated);

        if (srcFeatures && tgtFeatures && srcFeatures.length > 0 && tgtFeatures.length > 0) {
          if (arePortFeatureSignaturesCompatible(db, srcFeatures, tgtFeatures)) {
            continue;
          }
        } else if (srcFeatures && tgtFeatures && srcFeatures.length === 0 && tgtFeatures.length === 0) {
          if (
            isInsideInterfaceDef ||
            hasMatchingInterfaceDefEnds(db, self.parentId, sourceType, targetType) ||
            isShorthandAnonymousConnect(db, self)
          ) {
            continue;
          }
        } else if (isInsideInterfaceDef) {
          continue;
        }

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

  const isDirectedPortDefinition = (typeName: string, scopeId: number | null): boolean => {
    const visitedIds = new Set<number>();
    const visitedNames = new Set<string>();
    const scopedDef = resolvePathInScope(db, scopeId, typeName);
    const queue: SymbolEntry[] =
      scopedDef && isTypeLikeSymbol(scopedDef)
        ? [scopedDef]
        : db.byName(typeName).filter((d) => d.ruleName === "PortDefinition");

    while (queue.length > 0) {
      const pd = queue.shift()!;
      if (visitedIds.has(pd.id)) continue;
      visitedIds.add(pd.id);
      if (pd.ruleName !== "PortDefinition" && pd.ruleName !== "PartDefinition" && pd.ruleName !== "ItemDefinition") {
        continue;
      }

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
    const parentName = self.parentId !== null ? db.symbol(self.parentId)?.name : undefined;
    if (
      ownerSegs[0] === "self" ||
      (parentName && stripSurroundingQuotes(ownerSegs[0]!) === stripSurroundingQuotes(parentName))
    ) {
      ownerSegs.shift();
    }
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

    const srcInfo = getPortTypingInfo(db, sourceEntry);
    const tgtInfo = getPortTypingInfo(db, targetEntry);
    if (!srcInfo.baseType || !tgtInfo.baseType || srcInfo.baseType !== tgtInfo.baseType) continue;

    const srcOwnerPath = resolveEndpointOwnerPath(sourceName);
    const tgtOwnerPath = resolveEndpointOwnerPath(targetName);
    const srcOwnerRoot = srcOwnerPath.length > 0 ? resolvePathInScope(db, self.parentId, srcOwnerPath[0]!) : null;
    const tgtOwnerRoot = tgtOwnerPath.length > 0 ? resolvePathInScope(db, self.parentId, tgtOwnerPath[0]!) : null;
    const isBoundaryPortToSubpartDelegation =
      (srcOwnerRoot?.ruleName === "PortUsage" && tgtOwnerRoot && tgtOwnerRoot.ruleName !== "PortUsage") ||
      (tgtOwnerRoot?.ruleName === "PortUsage" && srcOwnerRoot && srcOwnerRoot.ruleName !== "PortUsage");
    const isDelegationConnection =
      isStrictOwnerPrefix(srcOwnerPath, tgtOwnerPath) ||
      isStrictOwnerPrefix(tgtOwnerPath, srcOwnerPath) ||
      Boolean(isBoundaryPortToSubpartDelegation);
    const isPeerConnection = !isDelegationConnection;
    const srcDir = sourceEntry.metadata?.["direction"];
    const tgtDir = targetEntry.metadata?.["direction"];
    const sameExplicitDirection =
      isPeerConnection && ((srcDir === "in" && tgtDir === "in") || (srcDir === "out" && tgtDir === "out"));

    if (
      (isPeerConnection && srcInfo.isConjugated && tgtInfo.isConjugated) ||
      sameExplicitDirection ||
      (isPeerConnection &&
        srcInfo.isConjugated === tgtInfo.isConjugated &&
        isDirectedPortDefinition(srcInfo.baseType, sourceEntry.parentId))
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
          ? lookupByNameUnquoted(db, normalizeTypeName(cleanName)).find(isDeclarationSymbol)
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
        ? lookupByNameUnquoted(db, normalizeTypeName(cleanName)).find(isDeclarationSymbol)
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
    lookupByNameUnquoted(db, cleanTarget).find(isDeclarationSymbol) ??
    (!cleanTarget.includes("::") && !cleanTarget.includes(".")
      ? lookupByNameUnquoted(db, normalizeTypeName(cleanTarget)).find(isDeclarationSymbol)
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
