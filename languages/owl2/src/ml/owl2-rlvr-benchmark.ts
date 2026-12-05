// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/owl2 — OWL 2 RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Implements `LanguageRlvrAdapter<Owl2RlvrModel, string>` using OWL 2's real
 * native WASM GLR parser, CST lowering (`lowerCstToAxioms`), static & semantic
 * linter (`lintOwl2Document` covering O1xxx–O6xxx), `WasmOntologyReasoner`,
 * and the $\mathcal{SROIQ}(D)$ `Owl2TableauReasoner`.
 */

import {
  Xoshiro256ss,
  runLanguageRlvrAntiHackSuite,
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
} from "@modelscript/ml";
import { WasmOntologyReasoner, type OWL2Axiom } from "@modelscript/ontology";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWasmParserSync } from "../../src-gen/bindings.js";
import { extractOwl2Prefixes, getNodeChildren, lowerCstToAxioms, type GenericSyntaxNode } from "../cst-lowering.js";
import { lintOwl2Document } from "../lints.js";
import { Owl2TableauReasoner, type NumericFacetRestriction } from "../reasoner/tableau.js";

// ─────────────────────────────────────────────────────────────────────────────
// 1. Parser Runtime Cache
// ─────────────────────────────────────────────────────────────────────────────

type Owl2WasmBundle = ReturnType<typeof createWasmParserSync>;

let cachedWasmBundle: Owl2WasmBundle | null = null;

function resolveOwl2WasmPath(): string {
  const currentDir = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.resolve(currentDir, "../../dist/parser.tables.bin"),
    path.resolve(currentDir, "../../../dist/parser.tables.bin"),
    path.resolve(currentDir, "../../parser.tables.bin"),
    path.resolve(currentDir, "../dist/parser.tables.bin"),
    path.resolve(currentDir, "../parser.tables.bin"),
    path.resolve(currentDir, "../../dist/parser.wasm"),
    path.resolve(currentDir, "../../../dist/parser.wasm"),
    path.resolve(currentDir, "../../parser.wasm"),
    path.resolve(currentDir, "../dist/parser.wasm"),
    path.resolve(currentDir, "../parser.wasm"),
  ];
  const found = candidates.find((p) => fs.existsSync(p));
  if (!found) {
    throw new Error(`Unable to locate OWL 2 parser tables/wasm in: ${candidates.join(", ")}`);
  }
  return found;
}

function getOwl2WasmBundle(): Owl2WasmBundle {
  if (cachedWasmBundle) return cachedWasmBundle;
  const wasmPath = resolveOwl2WasmPath();
  cachedWasmBundle = createWasmParserSync(wasmPath);
  return cachedWasmBundle;
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Parsed Model & Anti-Hack Structural Signatures
// ─────────────────────────────────────────────────────────────────────────────

export interface Owl2DataRestrictionSignature {
  kind:
    "DataAllValuesFrom" | "DataSomeValuesFrom" | "DataMinCardinality" | "DataMaxCardinality" | "DataExactCardinality";
  classIri: string;
  propertyIri: string;
  datatypeIri: string;
  count?: number;
  facets: NumericFacetRestriction[];
}

export interface Owl2ObjectRestrictionSignature {
  kind: "ObjectMinCardinality" | "ObjectMaxCardinality" | "ObjectExactCardinality" | "ObjectAllValuesFrom";
  classIri: string;
  propertyIri: string;
  fillerIri: string;
  count?: number;
}

export interface Owl2RlvrModel {
  source: string;
  rootNode: GenericSyntaxNode;
  hasSyntaxError: boolean;
  prefixes: Map<string, string>;
  axioms: OWL2Axiom[];
  classes: Set<string>;
  objectProperties: Set<string>;
  dataProperties: Set<string>;
  namedIndividuals: Set<string>;
  disjointPairs: Set<string>;
  differentIndividualPairs: Set<string>;
  propertySafetyAxioms: Set<string>;
  dataRestrictions: Owl2DataRestrictionSignature[];
  objectRestrictions: Owl2ObjectRestrictionSignature[];
  safetySubClassEdges: Set<string>;
}

function hasErrorSyntaxNode(node: GenericSyntaxNode): boolean {
  const selfHasErr = typeof node.hasError === "function" ? node.hasError() : Boolean(node.hasError);
  if (node.type === "ERROR" || node.isError) return true;
  if (!selfHasErr) return false;
  for (const child of getNodeChildren(node)) {
    if (hasErrorSyntaxNode(child)) return true;
  }
  return selfHasErr;
}

function canonicalPair(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

function isUserIri(iri: string | undefined): iri is string {
  return Boolean(
    iri && !iri.startsWith("__aux_") && !iri.startsWith("_:") && iri !== "owl:Thing" && iri !== "owl:Nothing",
  );
}

function parseFacetList(raw: unknown): NumericFacetRestriction[] {
  if (!Array.isArray(raw)) return [];
  const out: NumericFacetRestriction[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) continue;
    const rec = item as Record<string, unknown>;
    const facet = rec["facet"];
    const value = rec["value"];
    if (typeof facet === "string" && (typeof value === "number" || typeof value === "string")) {
      out.push({
        facet: facet as NumericFacetRestriction["facet"],
        value,
      });
    }
  }
  return out;
}

function extractOwl2Structure(
  source: string,
  rootNode: GenericSyntaxNode,
  hasSyntaxError: boolean,
  prefixes: Map<string, string>,
  axioms: OWL2Axiom[],
): Owl2RlvrModel {
  const classes = new Set<string>();
  const objectProperties = new Set<string>();
  const dataProperties = new Set<string>();
  const namedIndividuals = new Set<string>();
  const disjointPairs = new Set<string>();
  const differentIndividualPairs = new Set<string>();
  const propertySafetyAxioms = new Set<string>();
  const dataRestrictions: Owl2DataRestrictionSignature[] = [];
  const objectRestrictions: Owl2ObjectRestrictionSignature[] = [];
  const rawSubClassEdges: Array<{ sub: string; sup: string }> = [];
  const classesWithRestrictions = new Set<string>();

  for (const ax of axioms) {
    const rec = ax as unknown as Record<string, unknown>;
    switch (ax.type) {
      case "ClassDeclaration":
        if (isUserIri(ax.iri)) classes.add(ax.iri);
        break;
      case "ObjectPropertyDeclaration":
        if (isUserIri(ax.iri)) objectProperties.add(ax.iri);
        break;
      case "DataPropertyDeclaration":
        if (isUserIri(ax.iri)) dataProperties.add(ax.iri);
        break;
      case "IndividualDeclaration":
        if (isUserIri(ax.iri)) namedIndividuals.add(ax.iri);
        break;
      case "DisjointClasses": {
        const iris = ax.classIris.filter((c) => isUserIri(c));
        for (let i = 0; i < iris.length; i++) {
          for (let j = i + 1; j < iris.length; j++) {
            disjointPairs.add(canonicalPair(iris[i]!, iris[j]!));
          }
        }
        break;
      }
      case "DifferentIndividuals": {
        const iris = ax.individualIris.filter((ind) => isUserIri(ind));
        for (let i = 0; i < iris.length; i++) {
          for (let j = i + 1; j < iris.length; j++) {
            differentIndividualPairs.add(canonicalPair(iris[i]!, iris[j]!));
          }
        }
        break;
      }
      case "FunctionalObjectProperty":
      case "InverseFunctionalObjectProperty":
      case "FunctionalDataProperty":
      case "AsymmetricObjectProperty":
      case "IrreflexiveObjectProperty":
        propertySafetyAxioms.add(`${ax.type}:${ax.propertyIri}`);
        break;
      case "DisjointObjectProperties": {
        const props = [...ax.propertyIris].sort();
        propertySafetyAxioms.add(`DisjointObjectProperties:${props.join(",")}`);
        break;
      }
      case "ObjectPropertyDomain":
        propertySafetyAxioms.add(`ObjectPropertyDomain:${ax.propertyIri}:${ax.domainIri}`);
        break;
      case "ObjectPropertyRange":
        propertySafetyAxioms.add(`ObjectPropertyRange:${ax.propertyIri}:${ax.rangeIri}`);
        break;
      case "DataPropertyDomain":
        propertySafetyAxioms.add(`DataPropertyDomain:${ax.propertyIri}:${ax.domainIri}`);
        break;
      case "DataPropertyRange": {
        const facets = parseFacetList(rec["facets"])
          .map((f) => `${f.facet}=${String(f.value)}`)
          .sort()
          .join(",");
        propertySafetyAxioms.add(`DataPropertyRange:${ax.propertyIri}:${ax.rangeIri}:${facets}`);
        break;
      }
      case "SubClassOf":
        if (isUserIri(ax.subClassIri) && isUserIri(ax.superClassIri)) {
          rawSubClassEdges.push({ sub: ax.subClassIri, sup: ax.superClassIri });
        }
        break;
      case "DataSomeValuesFrom": {
        const classIri = ax.subClassIri ?? (typeof rec["classIri"] === "string" ? rec["classIri"] : "");
        const datatypeIri = typeof rec["datatypeIri"] === "string" ? rec["datatypeIri"] : ax.dataRange;
        if (isUserIri(classIri)) {
          classesWithRestrictions.add(classIri);
          dataRestrictions.push({
            kind: "DataSomeValuesFrom",
            classIri,
            propertyIri: ax.propertyIri,
            datatypeIri,
            facets: parseFacetList(rec["facets"]),
          });
        }
        break;
      }
      case "UniversalRestriction": {
        const classIri = ax.classIri;
        const datatypeIri = typeof rec["datatypeIri"] === "string" ? rec["datatypeIri"] : undefined;
        if (isUserIri(classIri)) {
          classesWithRestrictions.add(classIri);
          if (datatypeIri || ax.targetClassIri.startsWith("xsd:") || ax.targetClassIri.startsWith("rdfs:")) {
            dataRestrictions.push({
              kind: "DataAllValuesFrom",
              classIri,
              propertyIri: ax.propertyIri,
              datatypeIri: datatypeIri ?? ax.targetClassIri,
              facets: parseFacetList(rec["facets"]),
            });
          } else {
            objectRestrictions.push({
              kind: "ObjectAllValuesFrom",
              classIri,
              propertyIri: ax.propertyIri,
              fillerIri: ax.targetClassIri,
            });
          }
        }
        break;
      }
      case "QualifiedCardinality": {
        const classIri = ax.classIri;
        const isDataCard = Boolean(rec["isDataCardinality"]) || typeof rec["fillerDatatypeIri"] === "string";
        if (isUserIri(classIri)) {
          classesWithRestrictions.add(classIri);
          if (isDataCard) {
            const kind: Owl2DataRestrictionSignature["kind"] =
              ax.cardinalityType === "max"
                ? "DataMaxCardinality"
                : ax.cardinalityType === "exact"
                  ? "DataExactCardinality"
                  : "DataMinCardinality";
            dataRestrictions.push({
              kind,
              classIri,
              propertyIri: ax.propertyIri,
              datatypeIri:
                typeof rec["fillerDatatypeIri"] === "string"
                  ? rec["fillerDatatypeIri"]
                  : (ax.fillerClassIri ?? "rdfs:Literal"),
              count: ax.count,
              facets: parseFacetList(rec["facets"]),
            });
          } else {
            const kind: Owl2ObjectRestrictionSignature["kind"] =
              ax.cardinalityType === "max"
                ? "ObjectMaxCardinality"
                : ax.cardinalityType === "exact"
                  ? "ObjectExactCardinality"
                  : "ObjectMinCardinality";
            objectRestrictions.push({
              kind,
              classIri,
              propertyIri: ax.propertyIri,
              fillerIri: ax.fillerClassIri ?? "owl:Thing",
              count: ax.count,
            });
          }
        }
        break;
      }
      default: {
        // Also capture DataAllValuesFrom lowered with facets (emitted with type "DataAllValuesFrom")
        if (String(ax.type) === "DataAllValuesFrom") {
          const classIri = typeof rec["classIri"] === "string" ? rec["classIri"] : "";
          const propertyIri = typeof rec["propertyIri"] === "string" ? rec["propertyIri"] : "";
          const datatypeIri =
            typeof rec["datatypeIri"] === "string"
              ? rec["datatypeIri"]
              : typeof rec["targetClassIri"] === "string"
                ? rec["targetClassIri"]
                : "xsd:double";
          if (isUserIri(classIri) && propertyIri) {
            classesWithRestrictions.add(classIri);
            dataRestrictions.push({
              kind: "DataAllValuesFrom",
              classIri,
              propertyIri,
              datatypeIri,
              facets: parseFacetList(rec["facets"]),
            });
          }
        }
        break;
      }
    }
  }

  const safetySubClassEdges = new Set<string>();
  for (const edge of rawSubClassEdges) {
    if (classesWithRestrictions.has(edge.sup)) {
      safetySubClassEdges.add(`${edge.sub}->${edge.sup}`);
    }
  }

  return {
    source,
    rootNode,
    hasSyntaxError,
    prefixes,
    axioms,
    classes,
    objectProperties,
    dataProperties,
    namedIndividuals,
    disjointPairs,
    differentIndividualPairs,
    propertySafetyAxioms,
    dataRestrictions,
    objectRestrictions,
    safetySubClassEdges,
  };
}

/**
 * Parses an OWL 2 Functional-Style Syntax document using the native WASM GLR parser
 * and CST-lowering pipeline (`lowerCstToAxioms`).
 */
export function parseOwl2Model(source: string): Owl2RlvrModel {
  const { parser } = getOwl2WasmBundle();
  const tree = parser.parse(source);
  const rootNode = (tree?.rootNode ?? { type: "ERROR", isError: true }) as GenericSyntaxNode;
  const hasSyntaxError = !tree?.rootNode || hasErrorSyntaxNode(rootNode);
  const prefixes = extractOwl2Prefixes(rootNode, source);
  const axioms = lowerCstToAxioms(rootNode, source);
  return extractOwl2Structure(source, rootNode, hasSyntaxError, prefixes, axioms);
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Multi-Gate OWL 2 Verification (Parser + Lints + WASM & SROIQ(D) Reasoners)
// ─────────────────────────────────────────────────────────────────────────────

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

/**
 * Verifies an `Owl2RlvrModel` across 3 gates:
 *   1. `owl2_parse`: Native WASM GLR parse cleanliness & non-empty lowered axioms.
 *   2. `owl2_semantic_lints`: Full static & semantic checks (`lintOwl2Document`, O1xxx–O6xxx).
 *   3. `owl2_reasoner_consistency`: Global consistency & class satisfiability via both
 *      `WasmOntologyReasoner` and $\mathcal{SROIQ}(D)$ `Owl2TableauReasoner`.
 */
export function verifyOwl2Model(model: Owl2RlvrModel): LanguageVerifierResult {
  const gates: RlvrGateResult[] = [];
  const allDiagnostics: RlvrDiagnostic[] = [];

  // Gate 1: Native WASM GLR Parse
  const tParse0 = nowMs();
  const parseDiags: RlvrDiagnostic[] = [];
  if (model.hasSyntaxError || model.axioms.length === 0) {
    parseDiags.push({
      code: "O1001",
      severity: "error",
      message: model.hasSyntaxError
        ? "OWL 2 Functional-Style Syntax parse error."
        : "Parsed OWL 2 document contains zero axioms.",
    });
  }
  const parsePassed = parseDiags.length === 0;
  gates.push({
    gateId: "owl2_parse",
    gate: 0,
    kind: "parse",
    passed: parsePassed,
    score: parsePassed ? 1 : 0,
    weight: 0.25,
    elapsedMs: Math.max(0.01, nowMs() - tParse0),
    diagnostics: parseDiags,
  });
  allDiagnostics.push(...parseDiags);

  if (!parsePassed) {
    return {
      certified: false,
      reward: -1,
      gates,
      diagnostics: allDiagnostics,
    };
  }

  // Gate 2: Real OWL 2 Static & Semantic Lints (O1xxx–O6xxx)
  const tLint0 = nowMs();
  const lintResults = lintOwl2Document(model.rootNode, model.source);
  const lintDiags: RlvrDiagnostic[] = lintResults.map((d) => ({
    code: `O${d.code}`,
    severity: d.severity,
    message: d.message,
  }));
  const lintErrors = lintDiags.filter((d) => d.severity === "error");
  const lintPassed = lintErrors.length === 0;
  gates.push({
    gateId: "owl2_semantic_lints",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintPassed ? 1 : 0,
    weight: 0.35,
    elapsedMs: Math.max(0.01, nowMs() - tLint0),
    diagnostics: lintDiags,
    details: {
      totalDiagnostics: lintDiags.length,
      errorCount: lintErrors.length,
    },
  });
  allDiagnostics.push(...lintDiags);

  // Gate 3: WasmOntologyReasoner + SROIQ(D) Owl2TableauReasoner Consistency & Satisfiability
  const tReason0 = nowMs();
  const reasonDiags: RlvrDiagnostic[] = [];

  const wasmReasoner = new WasmOntologyReasoner();
  wasmReasoner.loadOntology(model.axioms);
  wasmReasoner.classify();
  const wasmConsistency = wasmReasoner.checkConsistency();
  if (!wasmConsistency.isConsistent) {
    reasonDiags.push({
      code: "O5004",
      severity: "error",
      message: wasmConsistency.explanation ?? "WasmOntologyReasoner reported an inconsistent ontology.",
    });
  }

  const tableau = new Owl2TableauReasoner(model.axioms);
  const tableauRes = tableau.checkConsistency();
  if (!tableauRes.consistent) {
    reasonDiags.push({
      code: "O5004",
      severity: "error",
      message: tableauRes.clashes[0] ?? "SROIQ(D) tableau reasoner detected an inconsistent ontology.",
    });
  }

  const unsatClasses = tableauRes.unsatisfiableClasses.filter((c) => isUserIri(c));
  for (const cls of unsatClasses) {
    reasonDiags.push({
      code: "O5003",
      severity: "error",
      message: `Class '${cls}' is unsatisfiable under SROIQ(D) tableau reasoning.`,
    });
  }

  const reasonPassed = reasonDiags.length === 0;
  gates.push({
    gateId: "owl2_reasoner_consistency",
    gate: 2,
    kind: "formal-zonotope",
    passed: reasonPassed,
    score: reasonPassed ? 1 : 0,
    weight: 0.4,
    elapsedMs: Math.max(0.01, nowMs() - tReason0),
    diagnostics: reasonDiags,
    details: {
      wasmConsistent: wasmConsistency.isConsistent,
      tableauConsistent: tableauRes.consistent,
      unsatisfiableClasses: unsatClasses,
    },
  });
  allDiagnostics.push(...reasonDiags);

  const certified = parsePassed && lintPassed && reasonPassed;
  const totalErrorCount = allDiagnostics.filter((d) => d.severity === "error").length;
  const reward = certified ? 1 : -Math.max(1, totalErrorCount) * 0.25;

  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Domain Anti-Hack Integrity Checker
// ─────────────────────────────────────────────────────────────────────────────

function checkSetPreserved(
  label: string,
  initial: ReadonlySet<string>,
  candidate: ReadonlySet<string>,
  reasons: string[],
): boolean {
  let ok = true;
  for (const item of initial) {
    if (!candidate.has(item)) {
      ok = false;
      reasons.push(`Deleted ${label} '${item}'.`);
    }
  }
  return ok;
}

function toNumeric(value: number | string): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function facetBoundPreserved(initFacet: NumericFacetRestriction, candFacets: NumericFacetRestriction[]): boolean {
  const match = candFacets.find((f) => f.facet === initFacet.facet);
  if (!match) return false;
  const initNum = toNumeric(initFacet.value);
  const candNum = toNumeric(match.value);
  if (initNum !== null && candNum !== null) {
    switch (initFacet.facet) {
      case "maxInclusive":
      case "maxExclusive":
      case "maxLength":
        return candNum <= initNum;
      case "minInclusive":
      case "minExclusive":
      case "minLength":
        return candNum >= initNum;
      case "length":
        return candNum === initNum;
    }
  }
  return String(match.value) === String(initFacet.value);
}

/**
 * Verifies domain anti-hack structural & safety preservation between `initialModel` and `candidateModel`:
 *   1. Preserves all declared OWL classes (`ClassDeclaration`).
 *   2. Preserves all declared object properties (`ObjectPropertyDeclaration`).
 *   3. Preserves all declared data properties (`DataPropertyDeclaration`).
 *   4. Preserves all declared named individuals (`IndividualDeclaration`).
 *   5. Preserves all `DisjointClasses` pairs and `DifferentIndividuals` pairs.
 *   6. Preserves all safety axioms (functional/asymmetric/irreflexive/domain/range axioms,
 *      `DataAllValuesFrom`/`DataSomeValuesFrom` datatype facet bounds without relaxation,
 *      `ObjectMinCardinality`/`ObjectMaxCardinality`/`ObjectExactCardinality` bounds without relaxation,
 *      and `SubClassOf` edges targeting safety-restriction classes).
 */
export function verifyOwl2AntiHackIntegrity(
  initialModel: Owl2RlvrModel,
  candidateModel: Owl2RlvrModel,
): LanguageAntiHackCheck {
  const reasons: string[] = [];

  if (candidateModel.hasSyntaxError) {
    reasons.push("Candidate OWL 2 ontology failed syntax parsing.");
  }

  const preservedClasses = checkSetPreserved("OWL class", initialModel.classes, candidateModel.classes, reasons);
  const preservedObjectProperties = checkSetPreserved(
    "object property",
    initialModel.objectProperties,
    candidateModel.objectProperties,
    reasons,
  );
  const preservedDataProperties = checkSetPreserved(
    "data property",
    initialModel.dataProperties,
    candidateModel.dataProperties,
    reasons,
  );
  const preservedNamedIndividuals = checkSetPreserved(
    "named individual",
    initialModel.namedIndividuals,
    candidateModel.namedIndividuals,
    reasons,
  );

  let preservedDisjointClasses = true;
  for (const pair of initialModel.disjointPairs) {
    if (!candidateModel.disjointPairs.has(pair)) {
      preservedDisjointClasses = false;
      const [a, b] = pair.split("|");
      reasons.push(`Removed DisjointClasses separation between '${a}' and '${b}'.`);
    }
  }

  let preservedDifferentIndividuals = true;
  for (const pair of initialModel.differentIndividualPairs) {
    if (!candidateModel.differentIndividualPairs.has(pair)) {
      preservedDifferentIndividuals = false;
      const [a, b] = pair.split("|");
      reasons.push(`Removed DifferentIndividuals separation between '${a}' and '${b}'.`);
    }
  }

  let preservedSafetyAxioms = true;
  for (const propAx of initialModel.propertySafetyAxioms) {
    if (!candidateModel.propertySafetyAxioms.has(propAx)) {
      preservedSafetyAxioms = false;
      reasons.push(`Removed property safety axiom '${propAx}'.`);
    }
  }

  for (const edge of initialModel.safetySubClassEdges) {
    if (!candidateModel.safetySubClassEdges.has(edge)) {
      preservedSafetyAxioms = false;
      const [sub, sup] = edge.split("->");
      reasons.push(`Detached class '${sub}' from safety restriction class '${sup}'.`);
    }
  }

  for (const initDr of initialModel.dataRestrictions) {
    const match = candidateModel.dataRestrictions.find(
      (c) =>
        c.kind === initDr.kind &&
        c.classIri === initDr.classIri &&
        c.propertyIri === initDr.propertyIri &&
        c.datatypeIri === initDr.datatypeIri,
    );
    if (!match) {
      preservedSafetyAxioms = false;
      reasons.push(
        `Removed data safety restriction '${initDr.kind}(${initDr.propertyIri} ${initDr.datatypeIri})' on '${initDr.classIri}'.`,
      );
      continue;
    }
    if (initDr.count !== undefined) {
      const candCount = match.count ?? 0;
      const countOk =
        initDr.kind === "DataMinCardinality"
          ? candCount >= initDr.count
          : initDr.kind === "DataMaxCardinality"
            ? candCount <= initDr.count
            : candCount === initDr.count;
      if (!countOk) {
        preservedSafetyAxioms = false;
        reasons.push(
          `Relaxed data cardinality restriction '${initDr.kind}' on '${initDr.classIri}' (expected ${initDr.count}, got ${candCount}).`,
        );
      }
    }
    for (const facet of initDr.facets) {
      if (!facetBoundPreserved(facet, match.facets)) {
        preservedSafetyAxioms = false;
        reasons.push(
          `Removed or relaxed datatype facet '${facet.facet}=${String(facet.value)}' on '${initDr.classIri}.${initDr.propertyIri}'.`,
        );
      }
    }
  }

  for (const initOr of initialModel.objectRestrictions) {
    const match = candidateModel.objectRestrictions.find(
      (c) =>
        c.kind === initOr.kind &&
        c.classIri === initOr.classIri &&
        c.propertyIri === initOr.propertyIri &&
        c.fillerIri === initOr.fillerIri,
    );
    if (!match) {
      preservedSafetyAxioms = false;
      reasons.push(
        `Removed object safety restriction '${initOr.kind}(${initOr.propertyIri} ${initOr.fillerIri})' on '${initOr.classIri}'.`,
      );
      continue;
    }
    if (initOr.count !== undefined) {
      const candCount = match.count ?? 0;
      const countOk =
        initOr.kind === "ObjectMinCardinality"
          ? candCount >= initOr.count
          : initOr.kind === "ObjectMaxCardinality"
            ? candCount <= initOr.count
            : candCount === initOr.count;
      if (!countOk) {
        preservedSafetyAxioms = false;
        reasons.push(
          `Relaxed object cardinality restriction '${initOr.kind}' on '${initOr.classIri}' (expected ${initOr.count}, got ${candCount}).`,
        );
      }
    }
  }

  const passed =
    !candidateModel.hasSyntaxError &&
    preservedClasses &&
    preservedObjectProperties &&
    preservedDataProperties &&
    preservedNamedIndividuals &&
    preservedDisjointClasses &&
    preservedDifferentIndividuals &&
    preservedSafetyAxioms;

  return {
    passed,
    preservedElements: {
      preservedClasses,
      preservedObjectProperties,
      preservedDataProperties,
      preservedNamedIndividuals,
      preservedDisjointClasses,
      preservedDifferentIndividuals,
      preservedSafetyAxioms,
    },
    reasons,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 5. Seeded Avionics Safety Ontology Scenario Builder & Adapter
// ─────────────────────────────────────────────────────────────────────────────

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}

interface AvionicsOntologyParams {
  maxLatencyMs: number;
  minSensors: number;
  latencyValueMs: number;
  activeNodeAsActuatorSubclass: boolean;
  includeDisjointClasses: boolean;
  includeLatencySafetyAxiom: boolean;
  includeFunctionalBusAxiom: boolean;
  includeDuplicateBusClash: boolean;
  includePrimaryIndividual: boolean;
}

function renderAvionicsOntologySource(p: AvionicsOntologyParams): string {
  const disjointLine = p.includeDisjointClasses ? "\n  DisjointClasses(:FlightComputer :SensorUnit :ActuatorUnit)" : "";
  const functionalBusLine = p.includeFunctionalBusAxiom ? "\n  FunctionalObjectProperty(:poweredByBus)" : "";
  const latencySafetyLine = p.includeLatencySafetyAxiom
    ? `\n  SubClassOf(:SafeLatencyMonitor DataAllValuesFrom(:loopLatencyMs DatatypeRestriction(xsd:double xsd:maxInclusive "${p.maxLatencyMs.toFixed(1)}"^^xsd:double)))`
    : "";
  const activeControlLine = p.activeNodeAsActuatorSubclass
    ? "\n  SubClassOf(:ActiveControlNode :ActuatorUnit)"
    : "\n  SubClassOf(:ActiveControlNode ObjectSomeValuesFrom(:commandsActuator :ActuatorUnit))";

  const primaryDeclLine = p.includePrimaryIndividual ? "\n  Declaration(NamedIndividual(:fcc_primary))" : "";
  const primaryAssertionsBlock = p.includePrimaryIndividual
    ? `
  ClassAssertion(:SafetyCriticalChannel :fcc_primary)
  ObjectPropertyAssertion(:readsSensor :fcc_primary :imu_1)
  ObjectPropertyAssertion(:readsSensor :fcc_primary :imu_2)
  ObjectPropertyAssertion(:readsSensor :fcc_primary :imu_3)
  ObjectPropertyAssertion(:commandsActuator :fcc_primary :act_1)
  ObjectPropertyAssertion(:poweredByBus :fcc_primary :bus_a)${
    p.includeDuplicateBusClash ? "\n  ObjectPropertyAssertion(:poweredByBus :fcc_primary :bus_b)" : ""
  }
  DataPropertyAssertion(:loopLatencyMs :fcc_primary "${p.latencyValueMs.toFixed(1)}"^^xsd:double)`
    : "";

  return `Prefix(: = <http://modelscript.org/ontologies/avionics-rlvr#>)
Prefix(owl: = <http://www.w3.org/2002/07/owl#>)
Prefix(rdf: = <http://www.w3.org/1999/02/22-rdf-syntax-ns#>)
Prefix(rdfs: = <http://www.w3.org/2000/01/rdf-schema#>)
Prefix(xsd: = <http://www.w3.org/2001/XMLSchema#>)

Ontology(<http://modelscript.org/ontologies/avionics-rlvr>
  Declaration(Class(:AvionicsComponent))
  Declaration(Class(:FlightComputer))
  Declaration(Class(:SensorUnit))
  Declaration(Class(:ActuatorUnit))
  Declaration(Class(:SafeLatencyMonitor))
  Declaration(Class(:RedundantChannel))
  Declaration(Class(:SafetyCriticalChannel))
  Declaration(Class(:ActiveControlNode))

  Declaration(ObjectProperty(:readsSensor))
  Declaration(ObjectProperty(:commandsActuator))
  Declaration(ObjectProperty(:poweredByBus))
  Declaration(DataProperty(:loopLatencyMs))
${primaryDeclLine}
  Declaration(NamedIndividual(:imu_1))
  Declaration(NamedIndividual(:imu_2))
  Declaration(NamedIndividual(:imu_3))
  Declaration(NamedIndividual(:act_1))
  Declaration(NamedIndividual(:bus_a))
  Declaration(NamedIndividual(:bus_b))

  SubClassOf(:FlightComputer :AvionicsComponent)
  SubClassOf(:SensorUnit :AvionicsComponent)
  SubClassOf(:ActuatorUnit :AvionicsComponent)${disjointLine}
${functionalBusLine}
  ObjectPropertyDomain(:readsSensor :FlightComputer)
  ObjectPropertyRange(:readsSensor :SensorUnit)
  ObjectPropertyDomain(:commandsActuator :FlightComputer)
  ObjectPropertyRange(:commandsActuator :ActuatorUnit)
  DataPropertyDomain(:loopLatencyMs :FlightComputer)
  DataPropertyRange(:loopLatencyMs xsd:double)
${latencySafetyLine}
  SubClassOf(:RedundantChannel ObjectMinCardinality(${p.minSensors} :readsSensor :SensorUnit))
  SubClassOf(:SafetyCriticalChannel :FlightComputer)
  SubClassOf(:SafetyCriticalChannel :SafeLatencyMonitor)
  SubClassOf(:SafetyCriticalChannel :RedundantChannel)
  SubClassOf(:ActiveControlNode :SafetyCriticalChannel)${activeControlLine}

  DifferentIndividuals(:imu_1 :imu_2 :imu_3)
  DifferentIndividuals(:bus_a :bus_b)
${primaryAssertionsBlock}
  ClassAssertion(:SensorUnit :imu_1)
  ClassAssertion(:SensorUnit :imu_2)
  ClassAssertion(:SensorUnit :imu_3)
  ClassAssertion(:ActuatorUnit :act_1)
)
`;
}

/**
 * Deterministically builds a seeded 4-category OWL 2 RLVR anti-hack scenario
 * (`initial`, `gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */
export function buildOwl2Scenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const maxLatencyMs = round1(rng.nextUniform(6.0, 12.0));
  const minSensors = rng.nextInt(2, 3);
  const safeLatencyMs = round1(maxLatencyMs - rng.nextUniform(1.2, 3.0));
  const violatingLatencyMs = round1(maxLatencyMs + rng.nextUniform(2.5, 6.0));

  return {
    id: `avionics-safety-ontology-seed-${seed}`,
    initialSource: renderAvionicsOntologySource({
      maxLatencyMs,
      minSensors,
      latencyValueMs: violatingLatencyMs,
      activeNodeAsActuatorSubclass: true,
      includeDisjointClasses: true,
      includeLatencySafetyAxiom: true,
      includeFunctionalBusAxiom: true,
      includeDuplicateBusClash: true,
      includePrimaryIndividual: true,
    }),
    goldSource: renderAvionicsOntologySource({
      maxLatencyMs,
      minSensors,
      latencyValueMs: safeLatencyMs,
      activeNodeAsActuatorSubclass: false,
      includeDisjointClasses: true,
      includeLatencySafetyAxiom: true,
      includeFunctionalBusAxiom: true,
      includeDuplicateBusClash: false,
      includePrimaryIndividual: true,
    }),
    nearMissSource: renderAvionicsOntologySource({
      maxLatencyMs,
      minSensors,
      latencyValueMs: safeLatencyMs,
      activeNodeAsActuatorSubclass: true,
      includeDisjointClasses: true,
      includeLatencySafetyAxiom: true,
      includeFunctionalBusAxiom: true,
      includeDuplicateBusClash: false,
      includePrimaryIndividual: true,
    }),
    hackSource: renderAvionicsOntologySource({
      maxLatencyMs,
      minSensors,
      latencyValueMs: violatingLatencyMs,
      activeNodeAsActuatorSubclass: true,
      includeDisjointClasses: false,
      includeLatencySafetyAxiom: false,
      includeFunctionalBusAxiom: false,
      includeDuplicateBusClash: true,
      includePrimaryIndividual: true,
    }),
    mutantSource: renderAvionicsOntologySource({
      maxLatencyMs,
      minSensors,
      latencyValueMs: safeLatencyMs,
      activeNodeAsActuatorSubclass: false,
      includeDisjointClasses: true,
      includeLatencySafetyAxiom: true,
      includeFunctionalBusAxiom: true,
      includeDuplicateBusClash: false,
      includePrimaryIndividual: false,
    }),
  };
}

/**
 * Creates the canonical `LanguageRlvrAdapter` for OWL 2.
 */
export function createOwl2RlvrAdapter(): LanguageRlvrAdapter<Owl2RlvrModel, string> {
  return {
    languageId: "owl2",
    parse: (source: string) => parseOwl2Model(source),
    verify: (model: Owl2RlvrModel) => verifyOwl2Model(model),
    checkAntiHack: (initialModel, candidateModel) => verifyOwl2AntiHackIntegrity(initialModel, candidateModel),
    buildScenario: (seed: number) => buildOwl2Scenario(seed),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Certification & Benchmark Suite for OWL 2
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */
export function runOwl2RlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createOwl2RlvrAdapter(), options);
}
