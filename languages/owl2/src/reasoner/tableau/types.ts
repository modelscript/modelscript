// SPDX-License-Identifier: AGPL-3.0-or-later

export type NumericFacetKind = "minInclusive" | "maxInclusive" | "minExclusive" | "maxExclusive";
export type StringFacetKind = "minLength" | "maxLength" | "length" | "pattern";
export type FacetKind = NumericFacetKind | StringFacetKind;

export interface NumericFacetRestriction {
  facet: FacetKind;
  value: number | string;
}

export type DataFacetRestriction = NumericFacetRestriction;

export interface DataRangeSpec {
  datatypeIri: string;
  facets: NumericFacetRestriction[];
  negated?: boolean | undefined;
}

export interface HasKeyAxiomSpec {
  classExpr: TableauClassExpr;
  objectProperties: string[];
  dataProperties: string[];
}

export interface Owl2TableauOptions {
  /** Maximum deterministic saturation iterations per tableau branch (default: 500). */
  maxIterations?: number | undefined;
  /** Maximum anonymous existential/cardinality witnesses before truncation (default: 512). */
  maxWitnesses?: number | undefined;
  /** Anonymous witness threshold before blocking anonymous-on-anonymous expansion (default: 128). */
  maxAnonDepthWitnesses?: number | undefined;
}

export type TableauClassExpr =
  | { kind: "NamedClass"; iri: string }
  | { kind: "ObjectComplementOf"; operand: TableauClassExpr }
  | { kind: "ObjectIntersectionOf"; operands: TableauClassExpr[] }
  | { kind: "ObjectUnionOf"; operands: TableauClassExpr[] }
  | { kind: "ObjectOneOf"; individuals: string[] }
  | { kind: "ObjectSomeValuesFrom"; property: string; filler: TableauClassExpr }
  | { kind: "ObjectAllValuesFrom"; property: string; filler: TableauClassExpr }
  | { kind: "ObjectHasValue"; property: string; individual: string }
  | { kind: "ObjectHasSelf"; property: string }
  | {
      kind: "ObjectCardinality";
      cardType: "min" | "max" | "exact";
      count: number;
      property: string;
      filler: TableauClassExpr;
    }
  | {
      kind: "DataCardinality";
      cardType: "min" | "max" | "exact";
      count: number;
      property: string;
      range: DataRangeSpec;
    }
  | { kind: "DataSomeValuesFrom"; property: string; range: DataRangeSpec }
  | { kind: "DataAllValuesFrom"; property: string; range: DataRangeSpec }
  | { kind: "DataHasValue"; property: string; value: string | number };

export interface TableauSubClassAxiom {
  sub: TableauClassExpr;
  sup: TableauClassExpr;
}

export interface PropertyChainAxiom {
  chain: string[];
  superProperty: string;
}

export interface Owl2ReasoningResult {
  consistent: boolean;
  /** Set to `true` if tableau saturation hit an iteration or anonymous-witness bound. */
  truncated?: boolean | undefined;
  unsatisfiableClasses: string[];
  clashes: string[];
  inferredSubClasses: Map<string, Set<string>>;
  inferredTypes: Map<string, Set<string>>;
  inferredRoleAssertions: Array<{ property: string; subject: string; object: string }>;
  sameIndividuals: Map<string, Set<string>>;
}

export interface NumericInterval {
  min: number;
  max: number;
  minInclusive: boolean;
  maxInclusive: boolean;
  integerOnly: boolean;
}

export interface StringConstraint {
  minLength: number;
  maxLength: number;
  patterns: string[];
}

export interface SExprNode {
  head: string;
  args: (string | SExprNode)[];
}

export interface TableauState {
  individuals: Set<string>;
  nominalIndividuals: Set<string>;
  /** Canonical representative mapping for merged individuals (`SameIndividual` / nominal / max-cardinality merge). */
  repOf: Map<string, string>;
  /** Parent map for anonymous witness individuals (`_:anonN -> parentInd`) used for subset blocking. */
  parentOf: Map<string, string>;
  /** Explicit inequality pairs (`DifferentIndividuals` and $\ge n$ generated successors). */
  differentPairs: Set<string>;
  /** Map from canonical individual ID to set of `exprKey(expr)` strings. */
  conceptsByInd: Map<string, Map<string, TableauClassExpr>>;
  /** Role edges `property -> Set<"subj|obj">`. */
  roleEdges: Map<string, Set<string>>;
  /** Negative role assertions `property -> Set<"subj|obj">`. */
  negRoleEdges: Map<string, Set<string>>;
  /** Data property literal assertions `ind|prop -> Set<string>`. */
  dataLiterals: Map<string, Set<string>>;
  /** Negative data property literal assertions `ind|prop -> Set<string>`. */
  negDataLiterals: Map<string, Set<string>>;
  /** Universal data property numeric intervals (`DataAllValuesFrom` & `DataPropertyRange`) `ind|prop -> NumericInterval`. */
  dataIntervals: Map<string, NumericInterval>;
  /** Universal data property ranges with string facets or complement (`DataAllValuesFrom` & `DataPropertyRange`) `ind|prop -> DataRangeSpec[]`. */
  dataAllRanges: Map<string, DataRangeSpec[]>;
  /** Existential data property ranges (`DataSomeValuesFrom`) `ind|prop -> DataRangeSpec[]`. */
  dataSomeRanges: Map<string, DataRangeSpec[]>;
  /** Applied existential/min-cardinality witness keys to prevent infinite re-application. */
  appliedWitnesses: Set<string>;
  /** Applied choice keys `(ind|prop|fillerKey|targetInd)`. */
  appliedChoices: Set<string>;
  /** Dependency sets (choice-point branch IDs) per `ind|exprKey` for dependency-directed backjumping. */
  conceptDeps: Map<string, Set<number>>;
  /** Active choice-point branch IDs on the current DFS path. */
  activeBranchDeps: Set<number>;
  nextAnonId: number;
}

export interface AbsorptionIndex {
  subClassCount: number;
  disjointCount: number;
  /** Absorbed unary GCIs: `A ⊑ C` keyed by named class IRI `A`. */
  unaryByClass: Map<string, TableauClassExpr[]>;
  /** Absorbed n-ary intersection GCIs (`k >= 2`): `A1 ⊓ A2 ⊓ ... ⊑ C` keyed by `A1`. */
  binaryByClass: Map<string, Array<{ partners: string[]; sup: TableauClassExpr }>>;
  /** Absorbed negated-class GCIs: `¬A ⊑ C` keyed by `A`. */
  byNegClass: Map<string, TableauClassExpr[]>;
  /** Absorbed existential GCIs: `∃R.F ⊑ C` keyed by property `R`. */
  someGcisByProp: Map<string, Array<{ filler: TableauClassExpr; sup: TableauClassExpr }>>;
  /** Absorbed universal GCIs: `∀R.F ⊑ C` keyed by `exprKey(∀R.F)`. */
  allGcisByKey: Map<string, TableauClassExpr[]>;
  /** Contrapositives for `sub ⊑ B` (or `sub ⊑ B ⊓ ...`): `¬B ⊑ ¬sub` keyed by `B`. */
  contraByNegClass: Map<string, TableauClassExpr[]>;
  /** Contrapositives for `sub ⊑ ¬B`: `B ⊑ ¬sub` keyed by `B`. */
  contraByPosClass: Map<string, TableauClassExpr[]>;
  /** Remaining non-absorbable general GCIs (e.g., `owl:Thing ⊑ C`, `A ⊔ B ⊑ C`). */
  generalGcis: TableauSubClassAxiom[];
  /** Indexed named-class disjointness: `A -> ¬B[]`. */
  disjointByClass: Map<string, TableauClassExpr[]>;
  /** Remaining complex-expression disjointness sets. */
  generalDisjointSets: TableauClassExpr[][];
}

export interface TableauAxiomInput {
  type?: string;
  iri?: unknown;
  intersectionOf?: unknown[];
  unionOf?: unknown[];
  complementOf?: unknown;
  someValuesFrom?: { propertyIri?: unknown; fillerClassIri?: unknown };
  allValuesFrom?: { propertyIri?: unknown; targetClassIri?: unknown };
  subClassIri?: unknown;
  superClassIri?: unknown;
  classIris?: unknown[];
  unionEquiv?: boolean;
  propertyIri?: unknown;
  fillerClassIri?: unknown;
  isNominal?: boolean;
  isDataCardinality?: boolean;
  classIri?: unknown;
  individualIri?: unknown;
  targetClassIri?: unknown;
  fillerDatatypeIri?: unknown;
  datatypeIri?: unknown;
  facets?: NumericFacetRestriction[];
  negated?: boolean;
  objectPropertyIris?: unknown[];
  dataPropertyIris?: unknown[];
  value?: unknown;
  individualIris?: unknown[];
  cardinalityType?: string;
  count?: unknown;
  subPropertyIri?: unknown;
  superPropertyIri?: unknown;
  subPropertyChain?: unknown[];
  propertyChainIris?: unknown[];
  inversePropertyIri?: unknown;
  propertyIris?: unknown[];
  domainIri?: unknown;
  rangeIri?: unknown;
  subjectIri?: unknown;
  objectIri?: unknown;
}

export interface TableauKB {
  classes: Set<string>;
  objectProperties: Set<string>;
  dataProperties: Set<string>;
  namedIndividuals: Set<string>;
  subClassAxioms: TableauSubClassAxiom[];
  disjointClassSets: TableauClassExpr[][];
  subObjectProperties: Array<{ sub: string; sup: string }>;
  subDataProperties: Array<{ sub: string; sup: string }>;
  propertyChains: PropertyChainAxiom[];
  inverseProperties: Array<{ p1: string; p2: string }>;
  transitiveProperties: Set<string>;
  symmetricProperties: Set<string>;
  asymmetricProperties: Set<string>;
  reflexiveProperties: Set<string>;
  irreflexiveProperties: Set<string>;
  functionalObjectProperties: Set<string>;
  inverseFunctionalObjectProperties: Set<string>;
  functionalDataProperties: Set<string>;
  disjointObjectPropertySets: string[][];
  objectPropertyDomains: Map<string, TableauClassExpr[]>;
  objectPropertyRanges: Map<string, TableauClassExpr[]>;
  dataPropertyDomains: Map<string, TableauClassExpr[]>;
  dataPropertyRanges: Map<string, DataRangeSpec[]>;
  hasKeyAxioms: HasKeyAxiomSpec[];
  classAssertions: Array<{ individual: string; concept: TableauClassExpr }>;
  roleAssertions: Array<{ property: string; subject: string; object: string }>;
  negRoleAssertions: Array<{ property: string; subject: string; object: string }>;
  dataAssertions: Array<{ property: string; subject: string; value: string }>;
  negDataAssertions: Array<{ property: string; subject: string; value: string }>;
  sameIndividualSets: string[][];
  differentIndividualSets: string[][];
}

export function normIriWithPrefixes(prefixes: ReadonlyMap<string, string>, raw: string): string {
  const clean = raw.trim();
  if (clean.startsWith("<") && clean.endsWith(">")) {
    const inner = clean.slice(1, -1);
    for (const [pref, base] of prefixes) {
      if (inner.startsWith(base) && inner.length > base.length) {
        return `${pref}${inner.slice(base.length)}`;
      }
    }
    return inner;
  }
  return clean;
}

export function addNamedClassToSet(classes: Set<string>, iri: string): void {
  if (iri && !iri.startsWith("__aux_") && !iri.startsWith("_:")) {
    classes.add(iri);
  }
}

export function exprKey(expr: TableauClassExpr): string {
  switch (expr.kind) {
    case "NamedClass":
      return `C:${expr.iri}`;
    case "ObjectComplementOf":
      return `NOT(${exprKey(expr.operand)})`;
    case "ObjectIntersectionOf":
      return `AND(${expr.operands.map(exprKey).sort().join(",")})`;
    case "ObjectUnionOf":
      return `OR(${expr.operands.map(exprKey).sort().join(",")})`;
    case "ObjectOneOf":
      return `ONEOF(${[...expr.individuals].sort().join(",")})`;
    case "ObjectSomeValuesFrom":
      return `SOME(${expr.property},${exprKey(expr.filler)})`;
    case "ObjectAllValuesFrom":
      return `ALL(${expr.property},${exprKey(expr.filler)})`;
    case "ObjectHasValue":
      return `HASVAL(${expr.property},${expr.individual})`;
    case "ObjectHasSelf":
      return `SELF(${expr.property})`;
    case "ObjectCardinality":
      return `CARD(${expr.cardType},${expr.count},${expr.property},${exprKey(expr.filler)})`;
    case "DataCardinality":
      return `DCARD(${expr.cardType},${expr.count},${expr.property},${expr.range.datatypeIri}:${expr.range.facets.map((f) => `${f.facet}=${f.value}`).join(",")})`;
    case "DataSomeValuesFrom":
      return `DSOME(${expr.property},${expr.range.datatypeIri}:${expr.range.facets.map((f) => `${f.facet}=${f.value}`).join(",")})`;
    case "DataAllValuesFrom":
      return `DALL(${expr.property},${expr.range.datatypeIri}:${expr.range.facets.map((f) => `${f.facet}=${f.value}`).join(",")})`;
    case "DataHasValue":
      return `DHAS(${expr.property},${expr.value})`;
  }
}

export function negateClassExpr(expr: TableauClassExpr): TableauClassExpr {
  if (expr.kind === "ObjectComplementOf") return expr.operand;
  if (expr.kind === "NamedClass") {
    if (expr.iri === "owl:Thing") return { kind: "NamedClass", iri: "owl:Nothing" };
    if (expr.iri === "owl:Nothing") return { kind: "NamedClass", iri: "owl:Thing" };
  }
  return { kind: "ObjectComplementOf", operand: expr };
}

export function pairKey(a: string, b: string): string {
  return a < b ? `${a}|${b}` : `${b}|${a}`;
}

export function cloneState(st: TableauState): TableauState {
  const conceptsByInd = new Map<string, Map<string, TableauClassExpr>>();
  for (const [k, m] of st.conceptsByInd) {
    conceptsByInd.set(k, new Map(m));
  }
  const roleEdges = new Map<string, Set<string>>();
  for (const [k, s] of st.roleEdges) {
    roleEdges.set(k, new Set(s));
  }
  const negRoleEdges = new Map<string, Set<string>>();
  if (st.negRoleEdges.size > 0) {
    for (const [k, s] of st.negRoleEdges) negRoleEdges.set(k, new Set(s));
  }
  const dataLiterals = new Map<string, Set<string>>();
  if (st.dataLiterals.size > 0) {
    for (const [k, s] of st.dataLiterals) dataLiterals.set(k, new Set(s));
  }
  const negDataLiterals = new Map<string, Set<string>>();
  if (st.negDataLiterals.size > 0) {
    for (const [k, s] of st.negDataLiterals) negDataLiterals.set(k, new Set(s));
  }
  const dataIntervals = new Map<string, NumericInterval>();
  if (st.dataIntervals.size > 0) {
    for (const [k, iv] of st.dataIntervals) dataIntervals.set(k, { ...iv });
  }
  const dataAllRanges = new Map<string, DataRangeSpec[]>();
  if (st.dataAllRanges.size > 0) {
    for (const [k, list] of st.dataAllRanges) {
      dataAllRanges.set(
        k,
        list.map((r) => ({ datatypeIri: r.datatypeIri, facets: [...r.facets], negated: r.negated })),
      );
    }
  }
  const dataSomeRanges = new Map<string, DataRangeSpec[]>();
  if (st.dataSomeRanges.size > 0) {
    for (const [k, list] of st.dataSomeRanges) {
      dataSomeRanges.set(
        k,
        list.map((r) => ({ datatypeIri: r.datatypeIri, facets: [...r.facets], negated: r.negated })),
      );
    }
  }
  const conceptDeps = new Map<string, Set<number>>();
  if (st.conceptDeps.size > 0) {
    for (const [k, s] of st.conceptDeps) conceptDeps.set(k, new Set(s));
  }
  return {
    individuals: new Set(st.individuals),
    nominalIndividuals: new Set(st.nominalIndividuals),
    repOf: new Map(st.repOf),
    parentOf: new Map(st.parentOf),
    differentPairs: new Set(st.differentPairs),
    conceptsByInd,
    roleEdges,
    negRoleEdges,
    dataLiterals,
    negDataLiterals,
    dataIntervals,
    dataAllRanges,
    dataSomeRanges,
    appliedWitnesses: new Set(st.appliedWitnesses),
    appliedChoices: new Set(st.appliedChoices),
    conceptDeps,
    activeBranchDeps: new Set(st.activeBranchDeps),
    nextAnonId: st.nextAnonId,
  };
}
