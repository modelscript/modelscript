// SPDX-License-Identifier: AGPL-3.0-or-later

/** Axiom type ID for an OWL 2 ClassDeclaration (`Declaration(Class(C))`). */
export const AXIOM_CLASS_DECL: u16 = 1;
/** Axiom type ID for an OWL 2 SubClassOf axiom (`C ⊑ D`). */
export const AXIOM_SUBCLASS_OF: u16 = 2;
/** Axiom type ID for an OWL 2 EquivalentClasses axiom (`C ≡ D`). */
export const AXIOM_EQUIV_CLASS: u16 = 3;
/** Axiom type ID for an OWL 2 DisjointClasses axiom (`C ⊓ D ⊑ ⊥`). */
export const AXIOM_DISJOINT_CLASSES: u16 = 4;
/** Axiom type ID for an OWL 2 ObjectPropertyDeclaration. */
export const AXIOM_OBJ_PROP_DECL: u16 = 5;
/** Axiom type ID for an OWL 2 DataPropertyDeclaration. */
export const AXIOM_DATA_PROP_DECL: u16 = 6;
/** Axiom type ID for an OWL 2 ObjectPropertyAssertion (`R(a, b)`). */
export const AXIOM_OBJ_PROP_ASSERT: u16 = 7;
/** Axiom type ID for an OWL 2 DataPropertyAssertion (`P(a, v)`). */
export const AXIOM_DATA_PROP_ASSERT: u16 = 8;
/** Axiom type ID for an OWL 2 TransitiveObjectProperty (`Trans(R)`). */
export const AXIOM_TRANSITIVE_PROP: u16 = 9;
/** Axiom type ID for an OWL 2 IndividualDeclaration. */
export const AXIOM_INDIVIDUAL_DECL: u16 = 10;
/** Axiom type ID for an OWL 2 ClassAssertion (`C(a)`). */
export const AXIOM_CLASS_ASSERT: u16 = 11;
/** Axiom type ID for an OWL 2 existential restriction (`C ⊑ ∃R.D`). */
export const AXIOM_OBJECT_SOME_VALUES_FROM: u16 = 12; // C ⊑ ∃R.D
/** Axiom type ID for an OWL 2 property chain inclusion (`R ∘ S ⊑ T`). */
export const AXIOM_SUB_PROPERTY_CHAIN: u16 = 13;      // R ∘ S ⊑ T
/** Axiom type ID for an OWL 2 FunctionalObjectProperty (`Func(R)`). */
export const AXIOM_FUNCTIONAL_OBJ_PROP: u16 = 14;     // Func(R)
/** Axiom type ID for an OWL 2 FunctionalDataProperty (`Func(P)`). */
export const AXIOM_FUNCTIONAL_DATA_PROP: u16 = 15;    // Func(P)
/** Axiom type ID for an OWL 2 SameIndividual assertion (`a ≡ b`). */
export const AXIOM_SAME_INDIVIDUAL: u16 = 16;         // a ≡ b
/** Axiom type ID for an OWL 2 universal restriction (`C ⊑ ∀R.D`). */
export const AXIOM_UNIVERSAL_RESTRICTION: u16 = 17;   // C ⊑ ∀R.D
/** Axiom type ID for an OWL 2 disjunctive class inclusion (`C ⊑ D1 ⊔ D2`). */
export const AXIOM_DISJUNCTIVE_CLASS: u16 = 18;       // C ⊑ D1 ⊔ D2
/** Axiom type ID for an OWL 2 qualified cardinality restriction (`C ⊑ (≥|≤|= n) R.D`). */
export const AXIOM_QUALIFIED_CARDINALITY: u16 = 19;   // C ⊑ (≥|≤|= n) R.D
/** Axiom type ID for an OWL 2 SymmetricObjectProperty (`Sym(R)`). */
export const AXIOM_SYMMETRIC_PROP: u16 = 20;          // Sym(R)
/** Axiom type ID for an OWL 2 InverseObjectProperties axiom (`Inv(R, S)`). */
export const AXIOM_INVERSE_PROP: u16 = 21;            // Inv(R, S)
/** Axiom type ID for an OWL 2 AsymmetricObjectProperty (`Asym(R)`). */
export const AXIOM_ASYMMETRIC_PROP: u16 = 22;         // Asym(R)
/** Axiom type ID for an OWL 2 IrreflexiveObjectProperty (`Irr(R)`). */
export const AXIOM_IRREFLEXIVE_PROP: u16 = 23;        // Irr(R)
/** Axiom type ID for an OWL 2 DisjointObjectProperties axiom (`Disjoint(R, S)`). */
export const AXIOM_DISJOINT_PROPS: u16 = 24;          // Disjoint(R, S)
/** Axiom type ID for an OWL 2 nominal / enumeration class (`C ≡ {a1, a2, ...}`). */
export const AXIOM_NOMINAL_CLASS: u16 = 25;           // C ≡ {a1, a2, ...}
/** Axiom type ID for an OWL 2 local reflexivity restriction (`C ⊑ ∃R.Self`). */
export const AXIOM_SELF_RESTRICTION: u16 = 26;        // C ⊑ ∃R.Self
/** Axiom type ID for an in-WASM SHACL-AF derivation rule. */
export const AXIOM_SHACL_RULE: u16 = 27;              // SHACL-AF Rule

/** Property path operator code for direct 1-hop traversal. */
export const PATH_OP_DIRECT: u32 = 1;
/** Property path operator code for 1-or-more transitive hops (`+`). */
export const PATH_OP_PLUS: u32 = 2;          // + (1+ hops)
/** Property path operator code for 0-or-more reflexive-transitive hops (`*`). */
export const PATH_OP_STAR: u32 = 3;          // * (0+ hops)
/** Property path operator code for inverse 1-hop traversal (`^`). */
export const PATH_OP_INVERSE: u32 = 4;       // ^ (inverse 1 hop)
/** Property path operator code for inverse 1-or-more transitive hops (`^+`). */
export const PATH_OP_INVERSE_PLUS: u32 = 5;  // ^+ (inverse 1+ hops)
/** Property path operator code for 2-step sequence composition (`/`). */
export const PATH_OP_SEQUENCE: u32 = 6;      // / (step1 / step2)
/** Property path operator code for property alternation (`|`). */
export const PATH_OP_ALTERNATION: u32 = 7;   // | (prop1 | prop2)

/** Number of 32-bit words per axiom record in `axiomTable` (6 words = 24 bytes). */
export const AXIOM_STRIDE: u32 = 6; // 24 bytes per axiom
/** Wildcard sentinel value for triple pattern queries (`0xffffffff`). */
export const WILDCARD_PATTERN: u32 = 0xffffffff;
/** Flag bit marking an `AXIOM_OBJECT_SOME_VALUES_FROM` record as a left-hand-side existential (`∃R.E ⊑ F`). */
export const AXIOM_FLAG_LHS_EXISTENTIAL: u32 = 2;
