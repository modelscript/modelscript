// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  choice,
  CstUnparser,
  field,
  language,
  optional,
  repeat,
  semanticToken,
  seq,
  type SyntaxNode,
} from "@modelscript/dsl";
import {
  executeExplainInferences,
  executeOpenOntologyDiagram,
  executeQuerySparql,
  executeValidateConsistency,
} from "./actions.js";
import { indexOwl2Document } from "./indexing.js";
import { owl2PolyglotConfig } from "./tgg/index.js";

/**
 * Language definition for OWL 2 Functional-Style Syntax (`.owl`, `.owl2`, `.ofn`, `.owx`, `.ttl`),
 * providing the native GLR grammar, reasoning/query IDE actions, MCP server tools,
 * and Triple Graph Grammar (TGG) synchronization rules with SysML v2 and Modelica.
 */
export const owl2Language = language({
  name: "owl2",
  displayName: "OWL 2",
  fileExtensions: [".owl", ".owl2", ".ofn", ".owx", ".ttl", ".rdf"],
  maturity: "beta",
  indexing: {
    indexFile: indexOwl2Document,
  },
  lsp: {
    fileExtensions: [".owl", ".owl2", ".ofn", ".owx", ".ttl", ".rdf"],
    icons: {
      light: "./assets/owl2/icon-light.png",
      dark: "./assets/owl2/icon-dark.png",
    },
  },
  ui: {
    panels: [
      {
        id: "owl2Diagram",
        viewType: "modelscript.owl2Diagram",
        title: "OWL 2 Ontology Taxonomy & Inspector",
        shortTitle: "Ontology",
        selector: ["*.owl", "*.owl2", "*.ofn", "*.ttl"],
        priority: "option",
        targets: ["vscode", "editor", "artifact"],
        entry: "./src/ui/Owl2Panel.tsx",
        artifactViewTypes: ["owl2", "owl", "ontology"],
      },
    ],
    stencils: [
      { label: "Class", snippet: "Declaration(Class(:NewConcept))\n" },
      { label: "ObjectProperty", snippet: "Declaration(ObjectProperty(:connectedTo))\n" },
      { label: "SubClassOf", snippet: "SubClassOf(:NewConcept :SystemComponent)\n" },
      {
        label: "Individual",
        snippet: "Declaration(NamedIndividual(:instance_1))\nClassAssertion(:NewConcept :instance_1)\n",
      },
    ],
    treeViews: [
      {
        id: "modelscript.owl2ClassHierarchy",
        name: "OWL2 Class Hierarchy",
        container: "explorer",
        when: "modelscript.owl2Active && config.modelscript.languages.owl2.enabled",
        vscodeEntry: "./src/ui/Owl2Panel.tsx",
      },
      {
        id: "modelscript.owl2PropertyHierarchy",
        name: "OWL2 Property Hierarchy",
        container: "explorer",
        when: "modelscript.owl2Active && config.modelscript.languages.owl2.enabled",
        vscodeEntry: "./src/ui/Owl2Panel.tsx",
      },
    ],
    toolbarButtons: [
      {
        id: "validateConsistency",
        label: "Run OWL2 Reasoner & Consistency Check",
        shortLabel: "Reasoner",
        tooltip: "Check ontology consistency and compute inferred class hierarchy",
        icon: "shield-check",
        views: ["diagram", "inspector", "code"],
        targets: ["editor", "vscode"],
        placement: "primary",
        order: 10,
        actionId: "validate_consistency",
      },
      {
        id: "explainInferences",
        label: "Explain Inferred Axioms",
        tooltip: "Generate justification proofs for inferred subsumptions",
        icon: "beaker",
        views: ["diagram", "inspector"],
        targets: ["editor", "vscode"],
        placement: "overflow",
        order: 20,
        actionId: "explain_inferences",
      },
      {
        id: "querySparql",
        label: "Run SPARQL Query",
        tooltip: "Execute a SPARQL query against the active ontology",
        icon: "search",
        views: ["*"],
        targets: ["editor", "vscode"],
        placement: "overflow",
        order: 30,
        actionId: "query_sparql",
      },
      {
        id: "autoLayout",
        label: "Auto-Layout Ontology",
        shortLabel: "Layout",
        tooltip: "Re-run automatic layout on the ontology graph",
        icon: "flowchart",
        views: ["diagram"],
        targets: ["editor"],
        placement: "primary",
        order: 5,
        command: "editor:autoLayout",
      },
      {
        id: "openDiagram",
        label: "Open Ontology Graph Diagram",
        shortLabel: "Graph",
        tooltip: "Open Ontology Graph Diagram",
        icon: "workflow",
        views: ["code", "inspector"],
        targets: ["editor"],
        placement: "overflow",
        order: 40,
        actionId: "open_ontology_diagram",
      },
    ],
  },

  // Bi-directional source writeback for updating literal values inside DataPropertyAssertion axioms
  writeback: (ctx) => {
    const { entry, fullText, newValue, rootCst } = ctx;
    const cstRoot = ((rootCst as { rootNode?: SyntaxNode } | undefined)?.rootNode ?? rootCst) as SyntaxNode | undefined;

    // 1. Canonical CST literal leaf replacement when CST is available
    if (cstRoot && entry?.startOffset != null && entry?.endOffset != null && entry.endOffset > entry.startOffset) {
      const targetNode = cstRoot.descendantForIndex?.(entry.startOffset, entry.endOffset);
      if (targetNode) {
        const stack: SyntaxNode[] = [targetNode];
        while (stack.length > 0) {
          const cur = stack.pop()!;
          const t = (cur.type || "").toLowerCase();
          if (cur.startIndex >= entry.startOffset && cur.endIndex <= entry.endOffset) {
            if (t.includes("string") || t.includes("quoted_string")) {
              const raw = fullText.slice(cur.startIndex, cur.endIndex);
              if (raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) {
                const cleanVal = newValue.replace(/^"|"$/g, "");
                return { startOffset: cur.startIndex + 1, endOffset: cur.endIndex - 1, newText: cleanVal };
              }
            }
            if (t.includes("number") || t.includes("integer") || t.includes("decimal") || t.includes("float")) {
              return { startOffset: cur.startIndex, endOffset: cur.endIndex, newText: newValue.trim() };
            }
          }
          const children = cur.children ?? [];
          for (let i = children.length - 1; i >= 0; i--) {
            stack.push(children[i]!);
          }
        }
      }
      const cstPatch = CstUnparser.patchWritebackValue(fullText, cstRoot, entry, newValue, {
        valueFields: ["value", "literal", "lexical_value"],
      });
      if (cstPatch) {
        return { startOffset: cstPatch.startIndex, endOffset: cstPatch.endIndex, newText: cstPatch.text };
      }
    }

    // 2. Fallback when rootCst is not provided
    if (entry?.startOffset != null && entry?.endOffset != null && entry.endOffset > entry.startOffset) {
      const declText = fullText.substring(entry.startOffset, entry.endOffset);
      // E.g. DataPropertyAssertion(:maxPayload :Drone "2.5"^^xsd:double)
      const strMatch = declText.match(/"([^"\\]*(?:\\.[^"\\]*)*)"/);
      if (strMatch && strMatch.index !== undefined) {
        const valStartByte = entry.startOffset + strMatch.index + 1;
        const valEndByte = valStartByte + strMatch[1]!.length;
        const cleanVal = newValue.replace(/^"|"$/g, "");
        return { startOffset: valStartByte, endOffset: valEndByte, newText: cleanVal };
      }

      const numMatch = declText.match(/\s+([0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)\s*\)/);
      if (numMatch && numMatch.index !== undefined) {
        const valStartByte = entry.startOffset + numMatch.index + (numMatch[0].length - numMatch[1]!.length - 1);
        const valEndByte = valStartByte + numMatch[1]!.length;
        return { startOffset: valStartByte, endOffset: valEndByte, newText: newValue.trim() };
      }
    }
    return null;
  },

  // IDE and AI agent actions for tableau reasoning, graph visualization, and SPARQL-DL querying
  actions: [
    {
      id: "validate_consistency",
      title: "Validate Ontology Consistency",
      description:
        "Validates the logical consistency and satisfiability of the active OWL 2 ontology using the tableau reasoner.",
      category: "verify",
      ui: {
        editorTitle: {
          icon: "$(check)",
          group: "navigation@1",
        },
        editorContextMenu: {
          group: "1_run@0",
        },
        explorerContextMenu: {
          group: "modelscript_run@0",
        },
        languageModelTool: {
          name: "owl2_validate_consistency",
          displayName: "Validate OWL2 Ontology Consistency",
          modelDescription: "Validates the logical consistency and satisfiability of an OWL 2 ontology.",
        },
      },
      execute: executeValidateConsistency,
    },
    {
      id: "open_ontology_diagram",
      title: "Open Ontology Graph Diagram",
      description: "Renders an interactive 2D node-link graph diagram of classes, properties, and axioms.",
      category: "query",
      ui: {
        editorTitle: {
          icon: "$(organization)",
          group: "navigation@0",
        },
        editorContextMenu: {
          group: "3_analysis@0",
        },
        explorerContextMenu: {
          group: "modelscript_run@1",
        },
        languageModelTool: {
          name: "owl2_open_ontology_diagram",
          displayName: "Open OWL2 Graph Diagram",
          modelDescription: "Renders an interactive 2D graph diagram of classes and relations.",
        },
      },
      execute: executeOpenOntologyDiagram,
    },
    {
      id: "explain_inferences",
      title: "Explain Inferences & Justifications",
      description: "Computes the minimal conflict cores and axiom justifications for inferred class subsumptions.",
      category: "query",
      inputs: {
        subClass: { type: "string", description: "Subclass IRI" },
        superClass: { type: "string", description: "Superclass IRI" },
      },
      ui: {
        editorContextMenu: {
          group: "3_analysis@1",
        },
        languageModelTool: {
          name: "owl2_explain_inferences",
          displayName: "Explain OWL2 Inferences",
          modelDescription: "Extracts axiom justification trees explaining inferred subclass relationships.",
        },
      },
      execute: executeExplainInferences,
    },
    {
      id: "query_sparql",
      title: "Query with SPARQL-DL",
      description: "Executes a SPARQL-DL graph pattern query against the active polyglot knowledge graph.",
      category: "query",
      inputs: {
        query: { type: "string", description: "SPARQL-DL query expression" },
      },
      ui: {
        editorContextMenu: {
          group: "3_analysis@2",
        },
        languageModelTool: {
          name: "owl2_query_sparql",
          displayName: "Query OWL2 with SPARQL-DL",
          modelDescription: "Executes a SPARQL-DL graph query against the active ontology.",
        },
      },
      execute: executeQuerySparql,
    },
  ],

  // Model Context Protocol (MCP) tools, resources, and prompts exposed for ontological reasoning
  mcp: {
    serverName: "owl2-mcp",
    serverVersion: "1.0.0",
    tools: [
      {
        name: "validate_system_consistency",
        description: "Validates the consistency of the unified polyglot ontology using the OWL2 reasoner.",
        category: "reasoning",
        pure: true,
        inputSchema: {},
      },
      {
        name: "query_ontology_sparql",
        description: "Evaluate a SPARQL-DL or Property Path query against the unified polyglot ontology.",
        category: "query",
        inputSchema: {
          query: {
            type: "string",
            description: "Query string (e.g. 'subclasses(mo:ElectricalDevice)')",
            required: true,
          },
        },
      },
      {
        name: "query_ontology_bgp",
        description: "Evaluate a multi-pattern Basic Graph Pattern (BGP) query using Leapfrog Triejoin.",
        category: "query",
        inputSchema: {
          patterns: {
            type: "array",
            description: "List of triple patterns to join",
            required: true,
            items: { type: "object" },
          },
        },
      },
      {
        name: "explain_inference",
        description: "Get the axiom justification chain for why a SubClassOf relationship holds.",
        category: "reasoning",
        inputSchema: {
          subClass: { type: "string", description: "Subclass IRI", required: true },
          superClass: { type: "string", description: "Superclass IRI", required: true },
        },
      },
      {
        name: "trace_fault_propagation",
        description: "Trace connections via transitive closure of the isConnectedTo property.",
        category: "reasoning",
        inputSchema: {
          sourceIri: { type: "string", description: "Starting node IRI", required: true },
        },
      },
    ],
    resources: [
      {
        uriTemplate: "owl2://ontology/{iri}/triples",
        name: "OWL2 Ontology Triples",
        mimeType: "text/turtle",
        description: "Indexed SPO triple graph of the active ontology",
      },
    ],
    prompts: [
      {
        name: "owl2_diagnose_inconsistency",
        description: "Explain why an ontology became unsatisfiable or inconsistent",
        arguments: [],
        template: () => "Diagnose inconsistency and minimal conflict cores in active ontology.",
      },
    ],
  },

  // Polyglot Triple Graph Grammar (TGG) rules bridging OWL 2 axioms with SysML v2 and Modelica
  polyglot: owl2PolyglotConfig,

  extras: () => [
    /\s/,
    semanticToken("comment", /#.*/), // Line comments in OWL2 FSS usually start with #
  ],

  word: ($) => $["IDENT"]!,

  rules: {
    // Top-level
    OntologyDocument: ($) => seq(repeat($["PrefixDeclaration"]!), $["Ontology"]!),

    PrefixDeclaration: ($) =>
      seq(
        semanticToken("keyword", "Prefix"),
        "(",
        field("name", optional(semanticToken("namespace", $["PrefixName"]!, ["declaration"]))),
        semanticToken("operator", "="),
        field("iri", $["FullIRI"]!),
        ")",
      ),

    IDENT: () => semanticToken("variable", /[a-zA-Z_][a-zA-Z0-9_-]*/),
    INTEGER: () => semanticToken("number", /[0-9]+/),
    PrefixName: ($) => semanticToken("namespace", choice(seq($["IDENT"]!, ":"), ":")),
    FullIRI: () => semanticToken("string", /<[^>]*>/),
    AbbreviatedIRI: ($) => semanticToken("type", choice(seq($["IDENT"]!, ":", $["IDENT"]!), seq(":", $["IDENT"]!))),
    IRI: ($) => choice($["FullIRI"]!, $["AbbreviatedIRI"]!),
    StringLiteral: () =>
      semanticToken(
        "string",
        /"(?:[^"\\]|\\.)*"(?:\^\^(?:<[^>]*>|[a-zA-Z_][a-zA-Z0-9_-]*:[a-zA-Z_][a-zA-Z0-9_-]*))?(?:@[a-zA-Z-]+)?/,
      ),

    Annotation: ($) =>
      seq(
        semanticToken("keyword", "Annotation"),
        "(",
        field("property", $["IRI"]!),
        field("value", choice($["IRI"]!, $["StringLiteral"]!)),
        ")",
      ),

    Ontology: ($) =>
      seq(
        semanticToken("keyword", "Ontology"),
        "(",
        optional(seq(field("iri", $["IRI"]!), optional(field("versionIri", $["IRI"]!)))),
        repeat(field("import", $["ImportDeclaration"]!)),
        repeat(field("annotation", $["Annotation"]!)),
        repeat(field("axiom", $["_Axiom"]!)),
        ")",
      ),

    ImportDeclaration: ($) => seq(semanticToken("keyword", "Import"), "(", field("iri", $["IRI"]!), ")"),

    // OWL 2 Functional-Style Syntax axiom productions
    _Axiom: ($) =>
      choice(
        $["Declaration"]!,
        $["AnnotationAssertionAxiom"]!,
        $["SubClassOfAxiom"]!,
        $["EquivalentClassesAxiom"]!,
        $["DisjointClassesAxiom"]!,
        $["DisjointUnionAxiom"]!,
        $["SubObjectPropertyOfAxiom"]!,
        $["EquivalentObjectPropertiesAxiom"]!,
        $["SubDataPropertyOfAxiom"]!,
        $["EquivalentDataPropertiesAxiom"]!,
        $["InverseObjectPropertiesAxiom"]!,
        $["DisjointObjectPropertiesAxiom"]!,
        $["DisjointDataPropertiesAxiom"]!,
        $["ObjectPropertyDomainAxiom"]!,
        $["ObjectPropertyRangeAxiom"]!,
        $["DataPropertyDomainAxiom"]!,
        $["DataPropertyRangeAxiom"]!,
        $["FunctionalObjectPropertyAxiom"]!,
        $["InverseFunctionalObjectPropertyAxiom"]!,
        $["ReflexiveObjectPropertyAxiom"]!,
        $["IrreflexiveObjectPropertyAxiom"]!,
        $["SymmetricObjectPropertyAxiom"]!,
        $["AsymmetricObjectPropertyAxiom"]!,
        $["TransitiveObjectPropertyAxiom"]!,
        $["FunctionalDataPropertyAxiom"]!,
        $["HasKeyAxiom"]!,
        $["ObjectPropertyAssertionAxiom"]!,
        $["DataPropertyAssertionAxiom"]!,
        $["NegativeObjectPropertyAssertionAxiom"]!,
        $["NegativeDataPropertyAssertionAxiom"]!,
        $["ClassAssertionAxiom"]!,
        $["SameIndividualAxiom"]!,
        $["DifferentIndividualsAxiom"]!,
      ),

    Declaration: ($) =>
      seq(semanticToken("keyword", "Declaration"), "(", repeat($["Annotation"]!), field("entity", $["_Entity"]!), ")"),

    AnnotationAssertionAxiom: ($) =>
      seq(
        semanticToken("keyword", "AnnotationAssertion"),
        "(",
        repeat($["Annotation"]!),
        field("property", $["IRI"]!),
        field("subject", $["IRI"]!),
        field("value", choice($["IRI"]!, $["StringLiteral"]!)),
        ")",
      ),

    _Entity: ($) =>
      choice(
        $["ClassEntity"]!,
        $["ObjectPropertyEntity"]!,
        $["DataPropertyEntity"]!,
        $["AnnotationPropertyEntity"]!,
        $["DatatypeEntity"]!,
        $["NamedIndividualEntity"]!,
      ),

    ClassEntity: ($) =>
      seq(
        semanticToken("keyword", "Class"),
        "(",
        semanticToken("class", field("iri", $["IRI"]!), ["declaration"]),
        ")",
      ),

    ObjectPropertyEntity: ($) =>
      seq(
        semanticToken("keyword", "ObjectProperty"),
        "(",
        semanticToken("property", field("iri", $["IRI"]!), ["declaration"]),
        ")",
      ),

    DataPropertyEntity: ($) =>
      seq(
        semanticToken("keyword", "DataProperty"),
        "(",
        semanticToken("property", field("iri", $["IRI"]!), ["declaration"]),
        ")",
      ),

    AnnotationPropertyEntity: ($) =>
      seq(
        semanticToken("keyword", "AnnotationProperty"),
        "(",
        semanticToken("property", field("iri", $["IRI"]!), ["declaration"]),
        ")",
      ),

    DatatypeEntity: ($) =>
      seq(
        semanticToken("keyword", "Datatype"),
        "(",
        semanticToken("type", field("iri", $["IRI"]!), ["declaration"]),
        ")",
      ),

    NamedIndividualEntity: ($) =>
      seq(
        semanticToken("keyword", "NamedIndividual"),
        "(",
        semanticToken("enumMember", field("iri", $["IRI"]!), ["declaration"]),
        ")",
      ),

    ObjectInverseOf: ($) => seq(semanticToken("keyword", "ObjectInverseOf"), "(", field("property", $["IRI"]!), ")"),

    _ObjectPropertyExpression: ($) => choice($["IRI"]!, $["ObjectInverseOf"]!),

    // Propositional, existential/universal, nominal, and cardinality class expressions
    _ClassExpression: ($) =>
      choice(
        $["IRI"]!,
        $["ObjectIntersectionOf"]!,
        $["ObjectUnionOf"]!,
        $["ObjectComplementOf"]!,
        $["ObjectSomeValuesFrom"]!,
        $["ObjectAllValuesFrom"]!,
        $["ObjectHasSelf"]!,
        $["ObjectHasValue"]!,
        $["ObjectOneOf"]!,
        $["ObjectMinCardinality"]!,
        $["ObjectMaxCardinality"]!,
        $["ObjectExactCardinality"]!,
        $["DataSomeValuesFrom"]!,
        $["DataAllValuesFrom"]!,
        $["DataHasValue"]!,
        $["DataMinCardinality"]!,
        $["DataMaxCardinality"]!,
        $["DataExactCardinality"]!,
      ),

    ObjectIntersectionOf: ($) =>
      seq(semanticToken("keyword", "ObjectIntersectionOf"), "(", repeat($["_ClassExpression"]!), ")"),
    ObjectUnionOf: ($) => seq(semanticToken("keyword", "ObjectUnionOf"), "(", repeat($["_ClassExpression"]!), ")"),
    ObjectComplementOf: ($) => seq(semanticToken("keyword", "ObjectComplementOf"), "(", $["_ClassExpression"]!, ")"),
    ObjectSomeValuesFrom: ($) =>
      seq(semanticToken("keyword", "ObjectSomeValuesFrom"), "(", $["IRI"]!, $["_ClassExpression"]!, ")"),
    ObjectAllValuesFrom: ($) =>
      seq(semanticToken("keyword", "ObjectAllValuesFrom"), "(", $["IRI"]!, $["_ClassExpression"]!, ")"),
    ObjectHasSelf: ($) => seq(semanticToken("keyword", "ObjectHasSelf"), "(", field("property", $["IRI"]!), ")"),
    ObjectHasValue: ($) =>
      seq(
        semanticToken("keyword", "ObjectHasValue"),
        "(",
        field("property", $["IRI"]!),
        field("individual", $["IRI"]!),
        ")",
      ),
    ObjectOneOf: ($) => seq(semanticToken("keyword", "ObjectOneOf"), "(", repeat(field("individual", $["IRI"]!)), ")"),

    ObjectMinCardinality: ($) =>
      seq(
        semanticToken("keyword", "ObjectMinCardinality"),
        "(",
        field("cardinality", $["INTEGER"]!),
        field("property", $["IRI"]!),
        optional(field("filler", $["_ClassExpression"]!)),
        ")",
      ),
    ObjectMaxCardinality: ($) =>
      seq(
        semanticToken("keyword", "ObjectMaxCardinality"),
        "(",
        field("cardinality", $["INTEGER"]!),
        field("property", $["IRI"]!),
        optional(field("filler", $["_ClassExpression"]!)),
        ")",
      ),
    ObjectExactCardinality: ($) =>
      seq(
        semanticToken("keyword", "ObjectExactCardinality"),
        "(",
        field("cardinality", $["INTEGER"]!),
        field("property", $["IRI"]!),
        optional(field("filler", $["_ClassExpression"]!)),
        ")",
      ),

    DataSomeValuesFrom: ($) =>
      seq(semanticToken("keyword", "DataSomeValuesFrom"), "(", $["IRI"]!, $["DataRange"]!, ")"),
    DataAllValuesFrom: ($) => seq(semanticToken("keyword", "DataAllValuesFrom"), "(", $["IRI"]!, $["DataRange"]!, ")"),
    DataHasValue: ($) =>
      seq(
        semanticToken("keyword", "DataHasValue"),
        "(",
        field("property", $["IRI"]!),
        field("value", $["StringLiteral"]!),
        ")",
      ),
    DataMinCardinality: ($) =>
      seq(
        semanticToken("keyword", "DataMinCardinality"),
        "(",
        field("cardinality", $["INTEGER"]!),
        field("property", $["IRI"]!),
        optional(field("range", $["DataRange"]!)),
        ")",
      ),
    DataMaxCardinality: ($) =>
      seq(
        semanticToken("keyword", "DataMaxCardinality"),
        "(",
        field("cardinality", $["INTEGER"]!),
        field("property", $["IRI"]!),
        optional(field("range", $["DataRange"]!)),
        ")",
      ),
    DataExactCardinality: ($) =>
      seq(
        semanticToken("keyword", "DataExactCardinality"),
        "(",
        field("cardinality", $["INTEGER"]!),
        field("property", $["IRI"]!),
        optional(field("range", $["DataRange"]!)),
        ")",
      ),

    FacetRestriction: ($) => seq(field("facet", $["IRI"]!), field("value", $["StringLiteral"]!)),
    DatatypeRestriction: ($) =>
      seq(
        semanticToken("keyword", "DatatypeRestriction"),
        "(",
        field("datatype", $["IRI"]!),
        repeat($["FacetRestriction"]!),
        ")",
      ),
    DataIntersectionOf: ($) => seq(semanticToken("keyword", "DataIntersectionOf"), "(", repeat($["DataRange"]!), ")"),
    DataUnionOf: ($) => seq(semanticToken("keyword", "DataUnionOf"), "(", repeat($["DataRange"]!), ")"),
    DataComplementOf: ($) => seq(semanticToken("keyword", "DataComplementOf"), "(", $["DataRange"]!, ")"),
    DataOneOf: ($) => seq(semanticToken("keyword", "DataOneOf"), "(", repeat($["StringLiteral"]!), ")"),

    DataRange: ($) =>
      choice(
        $["IRI"]!,
        $["DatatypeRestriction"]!,
        $["DataIntersectionOf"]!,
        $["DataUnionOf"]!,
        $["DataComplementOf"]!,
        $["DataOneOf"]!,
      ),

    // TBox, RBox, and ABox axiom grammar rules
    SubClassOfAxiom: ($) =>
      seq(
        semanticToken("keyword", "SubClassOf"),
        "(",
        repeat($["Annotation"]!),
        field("subClass", $["_ClassExpression"]!),
        field("superClass", $["_ClassExpression"]!),
        ")",
      ),

    EquivalentClassesAxiom: ($) =>
      seq(
        semanticToken("keyword", "EquivalentClasses"),
        "(",
        repeat($["Annotation"]!),
        repeat(field("classExpr", $["_ClassExpression"]!)),
        ")",
      ),

    DisjointClassesAxiom: ($) =>
      seq(
        semanticToken("keyword", "DisjointClasses"),
        "(",
        repeat($["Annotation"]!),
        repeat(field("classExpr", $["_ClassExpression"]!)),
        ")",
      ),

    DisjointUnionAxiom: ($) =>
      seq(
        semanticToken("keyword", "DisjointUnion"),
        "(",
        field("class", $["IRI"]!),
        repeat(field("disjointClass", $["_ClassExpression"]!)),
        ")",
      ),

    ObjectPropertyChain: ($) =>
      seq(semanticToken("keyword", "ObjectPropertyChain"), "(", repeat(field("property", $["IRI"]!)), ")"),

    SubObjectPropertyOfAxiom: ($) =>
      seq(
        semanticToken("keyword", "SubObjectPropertyOf"),
        "(",
        field("subProperty", choice($["_ObjectPropertyExpression"]!, $["ObjectPropertyChain"]!)),
        field("superProperty", $["_ObjectPropertyExpression"]!),
        ")",
      ),

    EquivalentObjectPropertiesAxiom: ($) =>
      seq(
        semanticToken("keyword", "EquivalentObjectProperties"),
        "(",
        repeat(field("property", $["_ObjectPropertyExpression"]!)),
        ")",
      ),

    SubDataPropertyOfAxiom: ($) =>
      seq(
        semanticToken("keyword", "SubDataPropertyOf"),
        "(",
        field("subProperty", $["IRI"]!),
        field("superProperty", $["IRI"]!),
        ")",
      ),

    EquivalentDataPropertiesAxiom: ($) =>
      seq(semanticToken("keyword", "EquivalentDataProperties"), "(", repeat(field("property", $["IRI"]!)), ")"),

    InverseObjectPropertiesAxiom: ($) =>
      seq(
        semanticToken("keyword", "InverseObjectProperties"),
        "(",
        field("property", $["_ObjectPropertyExpression"]!),
        field("inverseProperty", $["_ObjectPropertyExpression"]!),
        ")",
      ),

    DisjointObjectPropertiesAxiom: ($) =>
      seq(
        semanticToken("keyword", "DisjointObjectProperties"),
        "(",
        repeat(field("property", $["_ObjectPropertyExpression"]!)),
        ")",
      ),

    DisjointDataPropertiesAxiom: ($) =>
      seq(semanticToken("keyword", "DisjointDataProperties"), "(", repeat(field("property", $["IRI"]!)), ")"),

    HasKeyAxiom: ($) =>
      seq(
        semanticToken("keyword", "HasKey"),
        "(",
        field("classExpr", $["_ClassExpression"]!),
        "(",
        repeat(field("objectProperty", $["_ObjectPropertyExpression"]!)),
        ")",
        "(",
        repeat(field("dataProperty", $["IRI"]!)),
        ")",
        ")",
      ),

    ObjectPropertyDomainAxiom: ($) =>
      seq(
        semanticToken("keyword", "ObjectPropertyDomain"),
        "(",
        field("property", $["IRI"]!),
        field("domain", $["_ClassExpression"]!),
        ")",
      ),

    ObjectPropertyRangeAxiom: ($) =>
      seq(
        semanticToken("keyword", "ObjectPropertyRange"),
        "(",
        field("property", $["IRI"]!),
        field("range", $["_ClassExpression"]!),
        ")",
      ),

    DataPropertyDomainAxiom: ($) =>
      seq(
        semanticToken("keyword", "DataPropertyDomain"),
        "(",
        field("property", $["IRI"]!),
        field("domain", $["_ClassExpression"]!),
        ")",
      ),

    DataPropertyRangeAxiom: ($) =>
      seq(
        semanticToken("keyword", "DataPropertyRange"),
        "(",
        field("property", $["IRI"]!),
        field("range", $["DataRange"]!),
        ")",
      ),

    FunctionalObjectPropertyAxiom: ($) =>
      seq(semanticToken("keyword", "FunctionalObjectProperty"), "(", field("property", $["IRI"]!), ")"),

    InverseFunctionalObjectPropertyAxiom: ($) =>
      seq(semanticToken("keyword", "InverseFunctionalObjectProperty"), "(", field("property", $["IRI"]!), ")"),

    ReflexiveObjectPropertyAxiom: ($) =>
      seq(semanticToken("keyword", "ReflexiveObjectProperty"), "(", field("property", $["IRI"]!), ")"),

    IrreflexiveObjectPropertyAxiom: ($) =>
      seq(semanticToken("keyword", "IrreflexiveObjectProperty"), "(", field("property", $["IRI"]!), ")"),

    SymmetricObjectPropertyAxiom: ($) =>
      seq(semanticToken("keyword", "SymmetricObjectProperty"), "(", field("property", $["IRI"]!), ")"),

    AsymmetricObjectPropertyAxiom: ($) =>
      seq(semanticToken("keyword", "AsymmetricObjectProperty"), "(", field("property", $["IRI"]!), ")"),

    TransitiveObjectPropertyAxiom: ($) =>
      seq(semanticToken("keyword", "TransitiveObjectProperty"), "(", field("property", $["IRI"]!), ")"),

    FunctionalDataPropertyAxiom: ($) =>
      seq(semanticToken("keyword", "FunctionalDataProperty"), "(", field("property", $["IRI"]!), ")"),

    ObjectPropertyAssertionAxiom: ($) =>
      seq(
        semanticToken("keyword", "ObjectPropertyAssertion"),
        "(",
        field("property", $["IRI"]!),
        field("subject", $["IRI"]!),
        field("object", $["IRI"]!),
        ")",
      ),

    DataPropertyAssertionAxiom: ($) =>
      seq(
        semanticToken("keyword", "DataPropertyAssertion"),
        "(",
        field("property", $["IRI"]!),
        field("subject", $["IRI"]!),
        field("value", $["StringLiteral"]!),
        ")",
      ),

    NegativeObjectPropertyAssertionAxiom: ($) =>
      seq(
        semanticToken("keyword", "NegativeObjectPropertyAssertion"),
        "(",
        field("property", $["IRI"]!),
        field("subject", $["IRI"]!),
        field("object", $["IRI"]!),
        ")",
      ),

    NegativeDataPropertyAssertionAxiom: ($) =>
      seq(
        semanticToken("keyword", "NegativeDataPropertyAssertion"),
        "(",
        field("property", $["IRI"]!),
        field("subject", $["IRI"]!),
        field("value", $["StringLiteral"]!),
        ")",
      ),

    ClassAssertionAxiom: ($) =>
      seq(
        semanticToken("keyword", "ClassAssertion"),
        "(",
        field("classExpr", $["_ClassExpression"]!),
        field("individual", $["IRI"]!),
        ")",
      ),

    SameIndividualAxiom: ($) =>
      seq(semanticToken("keyword", "SameIndividual"), "(", repeat(field("individual", $["IRI"]!)), ")"),

    DifferentIndividualsAxiom: ($) =>
      seq(semanticToken("keyword", "DifferentIndividuals"), "(", repeat(field("individual", $["IRI"]!)), ")"),
  },

  // Symbol indexing rules mapping OWL 2 entity declarations into the unified WorkspaceIndex
  symbols: {
    OntologyDocument: {
      name: "$self",
      kind: "Package",
      scope: true,
    },
    ClassEntity: { name: "iri", kind: "Class", scope: true },
    ObjectPropertyEntity: { name: "iri", kind: "ObjectProperty", scope: false },
    DataPropertyEntity: { name: "iri", kind: "DataProperty", scope: false },
    NamedIndividualEntity: { name: "iri", kind: "Individual", scope: false },
  },
});

export default owl2Language;
