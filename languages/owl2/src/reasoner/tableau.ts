// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OWL2Axiom } from "@modelscript/ontology";
import { BUILTIN_OWL2_PREFIXES, lowerCstToAxioms, type CstNodeLike } from "../cst-lowering.js";
import { detectOwl2Format, parseOwlXmlToAxioms, parseTurtleToOwl2Axioms } from "../parser/index.js";
import { addAxiomToKB } from "./tableau/axiom-loader.js";
import { createInitialTableauState, ensureIndividual, getRep, getRolePairs } from "./tableau/completion-graph.js";
import {
  buildAbsorptionIndex,
  collectExprSignature,
  extractLocalityModuleFromKB,
} from "./tableau/locality-absorption.js";
import { parseSExprList, processSExprIntoKB, tokenizeOwlFunctional } from "./tableau/ofn-parser.js";
import { solveTableauSearch } from "./tableau/saturation.js";
import {
  negateClassExpr,
  normIriWithPrefixes,
  type AbsorptionIndex,
  type DataRangeSpec,
  type HasKeyAxiomSpec,
  type Owl2ReasoningResult,
  type Owl2TableauOptions,
  type PropertyChainAxiom,
  type TableauClassExpr,
  type TableauKB,
  type TableauState,
  type TableauSubClassAxiom,
} from "./tableau/types.js";

export type {
  DataFacetRestriction,
  DataRangeSpec,
  FacetKind,
  HasKeyAxiomSpec,
  NumericFacetKind,
  NumericFacetRestriction,
  Owl2ReasoningResult,
  Owl2TableauOptions,
  PropertyChainAxiom,
  StringFacetKind,
  TableauClassExpr,
  TableauSubClassAxiom,
} from "./tableau/types.js";

// ── Owl2TableauReasoner ──────────────────────────────────────────────────────

/**
 * $\mathcal{SROIQ}(D)$ Tableau Reasoner supporting:
 * - Nominals (`ObjectOneOf`, `ObjectHasValue`)
 * - Qualified Cardinality Restrictions (`ObjectMinCardinality`, `ObjectMaxCardinality`, `ObjectExactCardinality`, `DataMinCardinality`, `DataMaxCardinality`, `DataExactCardinality`)
 * - Transitive roles & sub-property chains (`TransitiveObjectProperty`, `SubObjectPropertyOf(ObjectPropertyChain(...))`)
 * - Numeric datatype facet restrictions (`DatatypeRestriction` with `xsd:minInclusive`, `xsd:maxInclusive`, `xsd:minExclusive`, `xsd:maxExclusive`)
 */
export class Owl2TableauReasoner implements TableauKB {
  private prefixes = new Map<string, string>(BUILTIN_OWL2_PREFIXES);
  public classes = new Set<string>(["owl:Thing", "owl:Nothing"]);
  public objectProperties = new Set<string>();
  public dataProperties = new Set<string>();
  public namedIndividuals = new Set<string>();

  public subClassAxioms: TableauSubClassAxiom[] = [];
  public disjointClassSets: TableauClassExpr[][] = [];
  public subObjectProperties: Array<{ sub: string; sup: string }> = [];
  public subDataProperties: Array<{ sub: string; sup: string }> = [];
  public propertyChains: PropertyChainAxiom[] = [];
  public inverseProperties: Array<{ p1: string; p2: string }> = [];
  public transitiveProperties = new Set<string>();
  public symmetricProperties = new Set<string>();
  public asymmetricProperties = new Set<string>();
  public reflexiveProperties = new Set<string>();
  public irreflexiveProperties = new Set<string>();
  public functionalObjectProperties = new Set<string>();
  public inverseFunctionalObjectProperties = new Set<string>();
  public functionalDataProperties = new Set<string>();
  public disjointObjectPropertySets: string[][] = [];
  public objectPropertyDomains = new Map<string, TableauClassExpr[]>();
  public objectPropertyRanges = new Map<string, TableauClassExpr[]>();
  public dataPropertyDomains = new Map<string, TableauClassExpr[]>();
  public dataPropertyRanges = new Map<string, DataRangeSpec[]>();
  public hasKeyAxioms: HasKeyAxiomSpec[] = [];

  private readonly maxIterations: number;
  private readonly maxWitnesses: number;
  private readonly maxAnonDepthWitnesses: number;

  public classAssertions: Array<{ individual: string; concept: TableauClassExpr }> = [];
  public roleAssertions: Array<{ property: string; subject: string; object: string }> = [];
  public negRoleAssertions: Array<{ property: string; subject: string; object: string }> = [];
  public dataAssertions: Array<{ property: string; subject: string; value: string }> = [];
  public negDataAssertions: Array<{ property: string; subject: string; value: string }> = [];
  public sameIndividualSets: string[][] = [];
  public differentIndividualSets: string[][] = [];

  /** Lazily built GCI absorption + named-class disjointness index. */
  private _absorptionCache: AbsorptionIndex | null = null;
  /** Optional scoped absorption index active during syntactic ⊥-locality module queries. */
  private _scopedAbsorption: AbsorptionIndex | null = null;
  /** Cached ontology consistency result invalidated when axiom counts change. */
  private _consistentCache: { key: string; value: boolean } | null = null;
  /** Counter of backjumps performed during the last tableau search (for diagnostics/benchmarks). */
  public lastBackjumpCount = 0;

  private ontologyCacheKey(): string {
    return `${this.subClassAxioms.length}|${this.disjointClassSets.length}|${this.classAssertions.length}|${this.roleAssertions.length}|${this.negRoleAssertions.length}|${this.dataAssertions.length}|${this.negDataAssertions.length}|${this.sameIndividualSets.length}|${this.differentIndividualSets.length}`;
  }

  private getAbsorptionIndex(): AbsorptionIndex {
    if (this._scopedAbsorption !== null) return this._scopedAbsorption;
    if (
      this._absorptionCache !== null &&
      this._absorptionCache.subClassCount === this.subClassAxioms.length &&
      this._absorptionCache.disjointCount === this.disjointClassSets.length
    ) {
      return this._absorptionCache;
    }
    this._absorptionCache = buildAbsorptionIndex(this.subClassAxioms, this.disjointClassSets);
    return this._absorptionCache;
  }

  /**
   * Extracts the syntactic ⊥-locality module (Grau et al., JAIR 2008) for the given seed signature.
   * Guarantees preservation of all entailments over `seedSignature` while discarding irrelevant TBox axioms.
   */
  public extractLocalityModule(seedSignature: Iterable<string>): {
    signature: Set<string>;
    subClassAxioms: TableauSubClassAxiom[];
    disjointClassSets: TableauClassExpr[][];
  } {
    return extractLocalityModuleFromKB(this, this.prefixes, seedSignature, false);
  }

  constructor(initialSourceOrAxioms?: string | OWL2Axiom[], options?: Owl2TableauOptions) {
    this.maxIterations = Math.max(1, options?.maxIterations ?? 500);
    this.maxWitnesses = Math.max(1, options?.maxWitnesses ?? 512);
    this.maxAnonDepthWitnesses = Math.max(
      1,
      options?.maxAnonDepthWitnesses ?? Math.min(128, Math.max(64, Math.floor(this.maxWitnesses / 4))),
    );
    if (typeof initialSourceOrAxioms === "string") {
      this.loadSource(initialSourceOrAxioms);
    } else if (Array.isArray(initialSourceOrAxioms)) {
      this.addAxioms(initialSourceOrAxioms);
    }
  }

  private normIri(raw: string): string {
    return normIriWithPrefixes(this.prefixes, raw);
  }

  /**
   * Parses OWL 2 Functional-Style Syntax (`.ofn`), Turtle (`.ttl`), or OWL/XML / RDF/XML (`.owx` / `.owl`)
   * text directly into the $\mathcal{SROIQ}(D)$ knowledge base.
   * When `options.ofnParser` is provided, uses the native WASM GLR parser + `lowerCstToAxioms`.
   */
  public loadSource(
    source: string,
    options?: { ofnParser?: { parse(text: string): { rootNode: CstNodeLike } } | undefined },
  ): void {
    const format = detectOwl2Format(source);
    if (format === "ttl") {
      this.addAxioms(parseTurtleToOwl2Axioms(source));
      return;
    }
    if (format === "owx") {
      this.addAxioms(parseOwlXmlToAxioms(source));
      return;
    }
    if (options?.ofnParser) {
      const tree = options.ofnParser.parse(source);
      if (tree?.rootNode) {
        this.addAxioms(lowerCstToAxioms(tree.rootNode, source));
        return;
      }
    }
    const tokens = tokenizeOwlFunctional(source);
    const sexprs = parseSExprList(tokens);
    for (const node of sexprs) {
      processSExprIntoKB(this, this.prefixes, node);
    }
  }

  /**
   * Loads lowered `OWL2Axiom` objects from `lowerCstToAxioms` into the tableau reasoner.
   */
  public addAxioms(axioms: readonly OWL2Axiom[]): void {
    for (const ax of axioms) {
      this.addAxiom(ax);
    }
  }

  public addAxiom(ax: OWL2Axiom | Record<string, unknown>): void {
    addAxiomToKB(this, ax);
  }

  private solveTableau(
    initialState: TableauState,
    maxDepth = 64,
  ): { model: TableauState | null; clashes: string[]; truncated: boolean } {
    const res = solveTableauSearch(
      this,
      initialState,
      () => this.getAbsorptionIndex(),
      {
        maxIterations: this.maxIterations,
        maxWitnesses: this.maxWitnesses,
        maxAnonDepthWitnesses: this.maxAnonDepthWitnesses,
      },
      maxDepth,
    );
    this.lastBackjumpCount = res.backjumpCount;
    return { model: res.model, clashes: res.clashes, truncated: res.truncated };
  }

  // ── Public Reasoning API ───────────────────────────────────────────────────

  /**
   * Checks global ABox + TBox + RBox consistency and computes class satisfiability,
   * subsumption hierarchy, individual types, and role assertions.
   */
  public checkConsistency(): Owl2ReasoningResult {
    const init = createInitialTableauState(this);
    if (init.immediateClash) {
      return {
        consistent: false,
        unsatisfiableClasses: [],
        clashes: [init.immediateClash],
        inferredSubClasses: new Map(),
        inferredTypes: new Map(),
        inferredRoleAssertions: [],
        sameIndividuals: new Map(),
      };
    }

    const { model, clashes, truncated } = this.solveTableau(init.state);
    if (!model) {
      this._consistentCache = { key: this.ontologyCacheKey(), value: false };
      return {
        consistent: false,
        truncated: truncated || undefined,
        unsatisfiableClasses: [],
        clashes,
        inferredSubClasses: new Map(),
        inferredTypes: new Map(),
        inferredRoleAssertions: [],
        sameIndividuals: new Map(),
      };
    }
    this._consistentCache = { key: this.ontologyCacheKey(), value: true };

    // Extract inferred individual types and role assertions from the canonical completion model
    const inferredTypes = new Map<string, Set<string>>();
    const sameIndividuals = new Map<string, Set<string>>();
    for (const ind of this.namedIndividuals) {
      const rep = getRep(model, ind);
      const tSet = new Set<string>();
      const concepts = model.conceptsByInd.get(rep);
      if (concepts) {
        for (const c of concepts.values()) {
          if (c.kind === "NamedClass" && !c.iri.startsWith("__aux_") && !c.iri.startsWith("_:")) {
            tSet.add(c.iri);
          }
        }
      }
      inferredTypes.set(ind, tSet);

      const eqSet = new Set<string>();
      for (const other of this.namedIndividuals) {
        if (getRep(model, other) === rep) eqSet.add(other);
      }
      sameIndividuals.set(ind, eqSet);
    }

    const inferredRoleAssertions: Array<{ property: string; subject: string; object: string }> = [];
    for (const prop of this.objectProperties) {
      const pairs = getRolePairs(model, prop);
      for (const [sRep, oRep] of pairs) {
        // Map back to all named individuals represented by sRep and oRep
        const sNamed = [...this.namedIndividuals].filter((n) => getRep(model, n) === sRep);
        const oNamed = [...this.namedIndividuals].filter((n) => getRep(model, n) === oRep);
        for (const s of sNamed) {
          for (const o of oNamed) {
            if (!inferredRoleAssertions.some((r) => r.property === prop && r.subject === s && r.object === o)) {
              inferredRoleAssertions.push({ property: prop, subject: s, object: o });
            }
          }
        }
      }
    }

    // Check satisfiability of each named class and collect countermodel non-superclasses
    const unsatisfiableClasses: string[] = [];
    const knownNonSupers = new Map<string, Set<string>>();
    for (const cls of this.classes) {
      if (cls === "owl:Thing") continue;
      if (cls === "owl:Nothing") {
        unsatisfiableClasses.push(cls);
        continue;
      }
      const satModel = this.solveClassSatisfiability({ kind: "NamedClass", iri: cls });
      if (!satModel) {
        unsatisfiableClasses.push(cls);
      } else {
        const probeConcepts = satModel.conceptsByInd.get(getRep(satModel, "_:probe_sat"));
        if (probeConcepts) {
          const nonSups = new Set<string>();
          for (const c of probeConcepts.values()) {
            if (c.kind === "ObjectComplementOf" && c.operand.kind === "NamedClass") {
              nonSups.add(c.operand.iri);
            }
          }
          if (nonSups.size > 0) knownNonSupers.set(cls, nonSups);
        }
      }
    }

    // Compute inferred SubClassOf hierarchy using enhanced traversal (propagating told &
    // already-discovered transitive superclasses to avoid redundant O(N^2) tableau calls)
    const inferredSubClasses = new Map<string, Set<string>>();
    const namedClassList = [...this.classes].filter((c) => c !== "owl:Nothing");
    const toldSupers = new Map<string, Set<string>>();
    for (const ax of this.subClassAxioms) {
      if (ax.sub.kind === "NamedClass" && ax.sup.kind === "NamedClass") {
        const s = toldSupers.get(ax.sub.iri) ?? new Set<string>();
        s.add(ax.sup.iri);
        toldSupers.set(ax.sub.iri, s);
      }
    }
    const unsatSet = new Set(unsatisfiableClasses);
    const toldClosure = new Map<string, Set<string>>();
    for (const cls of namedClassList) {
      const tc = new Set<string>([cls]);
      const stack = [...(toldSupers.get(cls) ?? [])];
      while (stack.length > 0) {
        const t = stack.pop()!;
        if (!tc.has(t) && t !== "owl:Nothing") {
          tc.add(t);
          const next = toldSupers.get(t);
          if (next) for (const n of next) stack.push(n);
        }
      }
      toldClosure.set(cls, tc);
    }

    for (const sub of namedClassList) {
      const supers = new Set<string>(["owl:Thing", sub]);
      const toldForSub = toldClosure.get(sub);
      if (toldForSub) {
        for (const t of toldForSub) {
          if (!t.startsWith("__aux_") && !t.startsWith("_:")) supers.add(t);
        }
      }
      if (unsatSet.has(sub)) {
        for (const sup of namedClassList) supers.add(sup);
        inferredSubClasses.set(sub, supers);
        continue;
      }
      const nonSups = knownNonSupers.get(sub);
      for (const sup of namedClassList) {
        if (sub === sup || sup === "owl:Thing" || supers.has(sup)) continue;
        if (nonSups) {
          if (nonSups.has(sup)) continue;
          const supTold = toldClosure.get(sup);
          if (supTold) {
            let blockedByCountermodel = false;
            for (const req of supTold) {
              if (nonSups.has(req)) {
                blockedByCountermodel = true;
                break;
              }
            }
            if (blockedByCountermodel) continue;
          }
        }
        if (this.isSubClassOf(sub, sup)) {
          supers.add(sup);
          const knownSup = inferredSubClasses.get(sup);
          if (knownSup) {
            for (const k of knownSup) supers.add(k);
          }
        }
      }
      inferredSubClasses.set(sub, supers);
    }

    return {
      consistent: true,
      truncated: truncated || undefined,
      unsatisfiableClasses,
      clashes: [],
      inferredSubClasses,
      inferredTypes,
      inferredRoleAssertions,
      sameIndividuals,
    };
  }

  /**
   * Returns `true` if the ontology (TBox + RBox + ABox) has at least one clash-free tableau completion.
   */
  public isConsistent(): boolean {
    const key = this.ontologyCacheKey();
    if (this._consistentCache && this._consistentCache.key === key) {
      return this._consistentCache.value;
    }
    const init = createInitialTableauState(this);
    if (init.immediateClash) {
      this._consistentCache = { key, value: false };
      return false;
    }
    const ok = this.solveTableau(init.state).model !== null;
    this._consistentCache = { key, value: ok };
    return ok;
  }

  private solveClassSatisfiability(concept: TableauClassExpr): TableauState | null {
    if (concept.kind === "NamedClass" && concept.iri === "owl:Nothing") return null;

    if (this.subClassAxioms.length > 20 && this.hasKeyAxioms.length === 0) {
      const hasABox =
        this.classAssertions.length > 0 ||
        this.roleAssertions.length > 0 ||
        this.negRoleAssertions.length > 0 ||
        this.dataAssertions.length > 0 ||
        this.negDataAssertions.length > 0 ||
        this.sameIndividualSets.length > 0 ||
        this.differentIndividualSets.length > 0;
      if (hasABox && !this.isConsistent()) {
        return null;
      }
      const seedSig = new Set<string>();
      collectExprSignature(concept, seedSig);
      const mod = extractLocalityModuleFromKB(this, this.prefixes, seedSig, hasABox);
      const useScopedIndex = mod.subClassAxioms.length < this.subClassAxioms.length * 0.35;
      if (useScopedIndex) {
        this._scopedAbsorption = buildAbsorptionIndex(mod.subClassAxioms, mod.disjointClassSets);
      }
      try {
        const init = createInitialTableauState(
          this,
          [{ individual: "_:probe_sat", concept }],
          hasABox ? mod.signature : undefined,
        );
        if (init.immediateClash) return null;
        return this.solveTableau(init.state).model;
      } finally {
        this._scopedAbsorption = null;
      }
    }

    const init = createInitialTableauState(this, [{ individual: "_:probe_sat", concept }]);
    if (init.immediateClash) return null;
    return this.solveTableau(init.state).model;
  }

  /**
   * Tests whether a class IRI or `TableauClassExpr` is satisfiable with respect to the ontology
   * by asserting a fresh probe individual `_probe \in C` and checking tableau consistency.
   */
  public isClassSatisfiable(classOrExpr: string | TableauClassExpr): boolean {
    const concept: TableauClassExpr =
      typeof classOrExpr === "string" ? { kind: "NamedClass", iri: this.normIri(classOrExpr) } : classOrExpr;
    return this.solveClassSatisfiability(concept) !== null;
  }

  /**
   * Tests whether `SubClassOf(sub, sup)` is entailed by checking unsatisfiability of `sub \sqcap \neg sup`.
   */
  public isSubClassOf(subClass: string | TableauClassExpr, superClass: string | TableauClassExpr): boolean {
    const sub: TableauClassExpr =
      typeof subClass === "string" ? { kind: "NamedClass", iri: this.normIri(subClass) } : subClass;
    const sup: TableauClassExpr =
      typeof superClass === "string" ? { kind: "NamedClass", iri: this.normIri(superClass) } : superClass;
    const counterConcept: TableauClassExpr = {
      kind: "ObjectIntersectionOf",
      operands: [sub, negateClassExpr(sup)],
    };
    return !this.isClassSatisfiable(counterConcept);
  }

  /**
   * Tests whether an individual `indIri` is entailed to be an instance of `classOrExpr`
   * by checking unsatisfiability of asserting `indIri : \neg classOrExpr`.
   */
  public isInstanceOf(indIri: string, classOrExpr: string | TableauClassExpr): boolean {
    const ind = this.normIri(indIri);
    const concept: TableauClassExpr =
      typeof classOrExpr === "string" ? { kind: "NamedClass", iri: this.normIri(classOrExpr) } : classOrExpr;
    const init = createInitialTableauState(this, [{ individual: ind, concept: negateClassExpr(concept) }]);
    if (init.immediateClash) return true;
    return this.solveTableau(init.state).model === null;
  }

  /**
   * Tests whether a role assertion `(subjectIri, objectIri) \in propertyIri` is entailed.
   */
  public hasRoleRelationship(propertyIri: string, subjectIri: string, objectIri: string): boolean {
    const prop = this.normIri(propertyIri);
    const subj = this.normIri(subjectIri);
    const obj = this.normIri(objectIri);
    const init = createInitialTableauState(this);
    if (init.immediateClash) return true;
    const s = ensureIndividual(init.state, subj, true);
    const o = ensureIndividual(init.state, obj, true);
    const negSet = init.state.negRoleEdges.get(prop) ?? new Set<string>();
    negSet.add(`${s}|${o}`);
    init.state.negRoleEdges.set(prop, negSet);
    return this.solveTableau(init.state).model === null;
  }

  /**
   * Returns all named superclasses of `classIri`.
   */
  public getSuperClasses(classIri: string): string[] {
    const target = this.normIri(classIri);
    const out: string[] = [];
    for (const c of this.classes) {
      if (c !== target && c !== "owl:Nothing" && this.isSubClassOf(target, c)) {
        out.push(c);
      }
    }
    return out;
  }

  /**
   * Returns all named subclasses of `classIri`.
   */
  public getSubClasses(classIri: string): string[] {
    const target = this.normIri(classIri);
    const out: string[] = [];
    for (const c of this.classes) {
      if (c !== target && c !== "owl:Nothing" && this.isSubClassOf(c, target)) {
        out.push(c);
      }
    }
    return out;
  }

  /**
   * Returns all named classes that `individualIri` is entailed to instantiate.
   */
  public getIndividualTypes(individualIri: string): string[] {
    const ind = this.normIri(individualIri);
    const out: string[] = [];
    for (const c of this.classes) {
      if (c !== "owl:Nothing" && this.isInstanceOf(ind, c)) {
        out.push(c);
      }
    }
    return out;
  }

  /**
   * Returns all unsatisfiable named classes in the ontology (excluding `owl:Nothing`).
   */
  public getUnsatisfiableClasses(): string[] {
    const out: string[] = [];
    for (const c of this.classes) {
      if (c !== "owl:Thing" && c !== "owl:Nothing" && !this.isClassSatisfiable(c)) {
        out.push(c);
      }
    }
    return out;
  }
}

/**
 * Convenience helper that parses an OWL 2 Functional-Style Syntax ontology (or axiom array)
 * and runs the $\mathcal{SROIQ}(D)$ tableau reasoner.
 */
export function reasonOwl2Ontology(
  sourceOrAxioms: string | OWL2Axiom[],
  options?: Owl2TableauOptions,
): Owl2ReasoningResult {
  const reasoner = new Owl2TableauReasoner(sourceOrAxioms, options);
  return reasoner.checkConsistency();
}
