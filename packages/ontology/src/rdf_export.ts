// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/ontology — Standard RDF Serialization (TriG Named Graphs, JSON-LD & Turtle).
 *
 * Exports the unified BFO 2020 / IOF Core + polyglot Digital Thread knowledge graph
 * into W3C TriG, JSON-LD 1.1, and Turtle formats for external PLM/ALM/GraphDB interop.
 */

import type { OWL2Axiom } from "./wasm_ontology.js";

const RDF_PREFIXES: Record<string, string> = {
  rdf: "http://www.w3.org/1999/02/22-rdf-syntax-ns#",
  rdfs: "http://www.w3.org/2000/01/rdf-schema#",
  owl: "http://www.w3.org/2002/07/owl#",
  xsd: "http://www.w3.org/2001/XMLSchema#",
  bfo: "http://purl.obolibrary.org/obo/BFO_",
  iof: "https://spec.industrialontologies.org/ontology/core/Core/",
  ro: "http://purl.obolibrary.org/obo/RO_",
  cco: "http://www.ontologyrepository.com/CommonCoreOntologies/",
  qudt: "http://qudt.org/schema/qudt/",
  lca: "https://modelscript.org/ontology/lca#",
};

function formatTerm(iriOrCurie: string): string {
  if (iriOrCurie.startsWith("http://") || iriOrCurie.startsWith("https://") || iriOrCurie.startsWith("urn:")) {
    return `<${iriOrCurie}>`;
  }
  const colonIdx = iriOrCurie.indexOf(":");
  if (colonIdx > 0) {
    const prefix = iriOrCurie.slice(0, colonIdx);
    const local = iriOrCurie.slice(colonIdx + 1).replace(/[^A-Za-z0-9_.-]/g, "_");
    if (prefix in RDF_PREFIXES) {
      return `${prefix}:${local}`;
    }
    return `<urn:modelscript:${prefix}:${encodeURIComponent(local)}>`;
  }
  return `<urn:modelscript:entity:${encodeURIComponent(iriOrCurie)}>`;
}

function escapeLiteral(val: string): string {
  return val.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n");
}

function axiomToTripleStrings(ax: OWL2Axiom): string[] {
  switch (ax.type) {
    case "ClassDeclaration":
      return [`${formatTerm(ax.iri)} rdf:type owl:Class .`];
    case "IndividualDeclaration":
      return [`${formatTerm(ax.iri)} rdf:type owl:NamedIndividual .`];
    case "ObjectPropertyDeclaration":
      return [`${formatTerm(ax.iri)} rdf:type owl:ObjectProperty .`];
    case "DataPropertyDeclaration":
      return [`${formatTerm(ax.iri)} rdf:type owl:DatatypeProperty .`];
    case "SubClassOf":
      return [`${formatTerm(ax.subClassIri)} rdfs:subClassOf ${formatTerm(ax.superClassIri)} .`];
    case "ClassAssertion":
      return [`${formatTerm(ax.individualIri)} rdf:type ${formatTerm(ax.classIri)} .`];
    case "ObjectPropertyAssertion":
      return [`${formatTerm(ax.subjectIri)} ${formatTerm(ax.propertyIri)} ${formatTerm(ax.objectIri)} .`];
    case "DataPropertyAssertion": {
      const dt = ax.datatype ? `^^${formatTerm(ax.datatype)}` : "";
      return [`${formatTerm(ax.subjectIri)} ${formatTerm(ax.propertyIri)} "${escapeLiteral(ax.value)}"${dt} .`];
    }
    case "ObjectPropertyDomain":
      return [`${formatTerm(ax.propertyIri)} rdfs:domain ${formatTerm(ax.domainIri)} .`];
    case "ObjectPropertyRange":
      return [`${formatTerm(ax.propertyIri)} rdfs:range ${formatTerm(ax.rangeIri)} .`];
    case "EquivalentClasses": {
      const out: string[] = [];
      for (let i = 0; i < ax.classIris.length - 1; i++) {
        out.push(`${formatTerm(ax.classIris[i] ?? "")} owl:equivalentClass ${formatTerm(ax.classIris[i + 1] ?? "")} .`);
      }
      return out;
    }
    case "DisjointClasses": {
      const out: string[] = [];
      for (let i = 0; i < ax.classIris.length; i++) {
        for (let j = i + 1; j < ax.classIris.length; j++) {
          out.push(`${formatTerm(ax.classIris[i] ?? "")} owl:disjointWith ${formatTerm(ax.classIris[j] ?? "")} .`);
        }
      }
      return out;
    }
    case "SameIndividual": {
      const out: string[] = [];
      for (let i = 0; i < ax.individualIris.length - 1; i++) {
        out.push(
          `${formatTerm(ax.individualIris[i] ?? "")} owl:sameAs ${formatTerm(ax.individualIris[i + 1] ?? "")} .`,
        );
      }
      return out;
    }
    default:
      return [];
  }
}

function buildPrefixHeader(): string {
  return Object.entries(RDF_PREFIXES)
    .map(([p, uri]) => `@prefix ${p}: <${uri}> .`)
    .join("\n");
}

/**
 * Serializes OWL 2 axioms into standard W3C Turtle.
 */
export function serializeAxiomsToTurtle(axioms: readonly OWL2Axiom[]): string {
  const triples = axioms.flatMap(axiomToTripleStrings);
  return `${buildPrefixHeader()}\n\n${triples.join("\n")}\n`;
}

/**
 * Serializes named graphs of OWL 2 axioms into W3C TriG (`<graph> { ... }`).
 */
export function serializeAxiomsToTriG(
  axiomsByGraph: ReadonlyMap<string, readonly OWL2Axiom[]> | Record<string, readonly OWL2Axiom[]>,
): string {
  const entries = axiomsByGraph instanceof Map ? Array.from(axiomsByGraph.entries()) : Object.entries(axiomsByGraph);
  const blocks: string[] = [buildPrefixHeader()];

  for (const [graphName, axioms] of entries) {
    const triples = axioms.flatMap(axiomToTripleStrings);
    if (triples.length === 0) continue;
    const graphIri =
      graphName.startsWith("urn:") || graphName.startsWith("http")
        ? `<${graphName}>`
        : `<urn:modelscript:graph:${encodeURIComponent(graphName)}>`;
    blocks.push(`\n${graphIri} {\n  ${triples.join("\n  ")}\n}`);
  }

  return `${blocks.join("\n")}\n`;
}

/**
 * Serializes OWL 2 axioms into a JSON-LD 1.1 document (`@context` + `@graph`).
 */
export function serializeAxiomsToJsonLd(axioms: readonly OWL2Axiom[], graphId?: string): Record<string, unknown> {
  const nodes = new Map<string, Record<string, unknown>>();

  const ensureNode = (iri: string): Record<string, unknown> => {
    let node = nodes.get(iri);
    if (!node) {
      node = { "@id": iri };
      nodes.set(iri, node);
    }
    return node;
  };

  const pushVal = (node: Record<string, unknown>, key: string, val: unknown) => {
    const existing = node[key];
    if (Array.isArray(existing)) {
      existing.push(val);
    } else if (existing !== undefined) {
      node[key] = [existing, val];
    } else {
      node[key] = [val];
    }
  };

  for (const ax of axioms) {
    switch (ax.type) {
      case "ClassDeclaration":
        pushVal(ensureNode(ax.iri), "@type", "owl:Class");
        break;
      case "IndividualDeclaration":
        pushVal(ensureNode(ax.iri), "@type", "owl:NamedIndividual");
        break;
      case "SubClassOf":
        pushVal(ensureNode(ax.subClassIri), "rdfs:subClassOf", { "@id": ax.superClassIri });
        break;
      case "ClassAssertion":
        pushVal(ensureNode(ax.individualIri), "@type", ax.classIri);
        break;
      case "ObjectPropertyAssertion":
        pushVal(ensureNode(ax.subjectIri), ax.propertyIri, { "@id": ax.objectIri });
        break;
      case "DataPropertyAssertion":
        pushVal(ensureNode(ax.subjectIri), ax.propertyIri, {
          "@value": ax.value,
          ...(ax.datatype ? { "@type": ax.datatype } : {}),
        });
        break;
      case "EquivalentClasses":
        for (let i = 0; i < ax.classIris.length - 1; i++) {
          const c1 = ax.classIris[i];
          const c2 = ax.classIris[i + 1];
          if (c1 && c2) pushVal(ensureNode(c1), "owl:equivalentClass", { "@id": c2 });
        }
        break;
      case "DisjointClasses":
        for (let i = 0; i < ax.classIris.length; i++) {
          for (let j = i + 1; j < ax.classIris.length; j++) {
            const c1 = ax.classIris[i];
            const c2 = ax.classIris[j];
            if (c1 && c2) pushVal(ensureNode(c1), "owl:disjointWith", { "@id": c2 });
          }
        }
        break;
      case "SameIndividual":
        for (let i = 0; i < ax.individualIris.length - 1; i++) {
          const i1 = ax.individualIris[i];
          const i2 = ax.individualIris[i + 1];
          if (i1 && i2) pushVal(ensureNode(i1), "owl:sameAs", { "@id": i2 });
        }
        break;
      default:
        break;
    }
  }

  return {
    "@context": RDF_PREFIXES,
    ...(graphId ? { "@id": graphId } : {}),
    "@graph": Array.from(nodes.values()),
  };
}
