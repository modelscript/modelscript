// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseCidocCrmSource, type CidocCrmDocument } from "./ast.js";
import { CIDOC_CRM_NS, LRMOO_NS, lookupCrmClass, lookupCrmProperty, normalizeCrmIdentifier } from "./registry.js";

const DEFAULT_BASE_NS = "http://example.org/cidoc-crm#";
const RDF_NS = "http://www.w3.org/1999/02/22-rdf-syntax-ns#";
const RDFS_NS = "http://www.w3.org/2000/01/rdf-schema#";
const XSD_NS = "http://www.w3.org/2001/XMLSchema#";

function escapeString(val: string): string {
  return val
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function buildPrefixMap(doc: CidocCrmDocument): Map<string, string> {
  const map = new Map<string, string>([
    ["", DEFAULT_BASE_NS],
    ["crm", CIDOC_CRM_NS],
    ["lrmoo", LRMOO_NS],
    ["rdf", RDF_NS],
    ["rdfs", RDFS_NS],
    ["xsd", XSD_NS],
  ]);
  for (const p of doc.prefixes) {
    map.set(p.prefix, p.iri);
  }
  return map;
}

function formatOwlIri(raw: string, prefixes: ReadonlyMap<string, string>): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    return trimmed;
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    const pfx = trimmed.slice(0, colonIdx);
    const local = trimmed.slice(colonIdx + 1);
    if (prefixes.has(pfx)) {
      return `${pfx}:${local}`;
    }
    return `<${trimmed}>`;
  }
  return `:${trimmed}`;
}

function formatCrmClassIri(className: string, prefixes: ReadonlyMap<string, string>): string {
  const spec = lookupCrmClass(className);
  if (spec) {
    return `${spec.namespace}:${spec.id}`;
  }
  return formatOwlIri(className, prefixes);
}

function formatCrmPropIri(propName: string, prefixes: ReadonlyMap<string, string>): string {
  const spec = lookupCrmProperty(propName);
  if (spec) {
    return `${spec.namespace}:${spec.id}`;
  }
  return formatOwlIri(propName, prefixes);
}

/**
 * Projects a CIDOC-CRM / LRMoo DSL document (or raw source text) into valid
 * W3C OWL 2 Functional-Style Syntax.
 */
export function projectCidocToOwl2Functional(
  sourceOrDoc: string | CidocCrmDocument,
  ontologyIri = "http://example.org/cidoc-crm/ontology",
): string {
  const doc = typeof sourceOrDoc === "string" ? parseCidocCrmSource(sourceOrDoc) : sourceOrDoc;
  const prefixes = buildPrefixMap(doc);
  const lines: string[] = [];

  for (const [pfx, iri] of prefixes) {
    lines.push(`Prefix(${pfx}:=<${iri}>)`);
  }
  lines.push("");
  lines.push(`Ontology(<${ontologyIri}>`);

  // Collect used CRM / LRMoo classes and properties for declarations + TBox axioms
  const usedClasses = new Set<string>();
  const usedProps = new Set<string>();

  for (const ent of doc.entities) {
    usedClasses.add(ent.className);
  }
  if (doc.timespans.length > 0) {
    usedClasses.add("E52_Time-Span");
  }
  for (const t of doc.triples) {
    usedProps.add(t.predicate);
  }

  for (const cls of usedClasses) {
    const spec = lookupCrmClass(cls);
    const clsIri = formatCrmClassIri(cls, prefixes);
    lines.push(`  Declaration(Class(${clsIri}))`);
    if (spec) {
      for (const sup of spec.superclasses) {
        const supIri = formatCrmClassIri(sup, prefixes);
        lines.push(`  Declaration(Class(${supIri}))`);
        lines.push(`  SubClassOf(${clsIri} ${supIri})`);
      }
    }
  }

  for (const prop of usedProps) {
    const spec = lookupCrmProperty(prop);
    const propIri = formatCrmPropIri(prop, prefixes);
    const rangeSpec = spec ? lookupCrmClass(spec.range) : undefined;
    if (rangeSpec?.isPrimitive) {
      lines.push(`  Declaration(DataProperty(${propIri}))`);
      if (spec) {
        lines.push(`  DataPropertyDomain(${propIri} ${formatCrmClassIri(spec.domain, prefixes)})`);
      }
    } else {
      lines.push(`  Declaration(ObjectProperty(${propIri}))`);
      if (spec) {
        lines.push(`  ObjectPropertyDomain(${propIri} ${formatCrmClassIri(spec.domain, prefixes)})`);
        lines.push(`  ObjectPropertyRange(${propIri} ${formatCrmClassIri(spec.range, prefixes)})`);
      }
    }
  }

  // Emit timespans as E52_Time-Span individuals
  for (const ts of doc.timespans) {
    const tsIri = formatOwlIri(ts.id, prefixes);
    lines.push(`  Declaration(NamedIndividual(${tsIri}))`);
    lines.push(`  ClassAssertion(crm:E52_Time-Span ${tsIri})`);
    lines.push(`  AnnotationAssertion(rdfs:label ${tsIri} "${escapeString(ts.edtf)}")`);
  }

  // Emit entities and inline attributes
  for (const ent of doc.entities) {
    const entIri = formatOwlIri(ent.id, prefixes);
    const clsIri = formatCrmClassIri(ent.className, prefixes);
    lines.push(`  Declaration(NamedIndividual(${entIri}))`);
    lines.push(`  ClassAssertion(${clsIri} ${entIri})`);
    if (ent.label !== undefined) {
      lines.push(`  AnnotationAssertion(rdfs:label ${entIri} "${escapeString(ent.label)}")`);
    }
    if (ent.note !== undefined) {
      lines.push(`  AnnotationAssertion(rdfs:comment ${entIri} "${escapeString(ent.note)}")`);
    }
    if (ent.timespan !== undefined) {
      if (ent.timespanIsLiteral) {
        const inlineTs = `:${normalizeCrmIdentifier(ent.id)}_timespan`;
        lines.push(`  Declaration(NamedIndividual(${inlineTs}))`);
        lines.push(`  ClassAssertion(crm:E52_Time-Span ${inlineTs})`);
        lines.push(`  AnnotationAssertion(rdfs:label ${inlineTs} "${escapeString(ent.timespan)}")`);
        lines.push(`  ObjectPropertyAssertion(crm:P4_has_time-span ${entIri} ${inlineTs})`);
      } else {
        lines.push(`  ObjectPropertyAssertion(crm:P4_has_time-span ${entIri} ${formatOwlIri(ent.timespan, prefixes)})`);
      }
    }
  }

  // Emit triples
  for (const t of doc.triples) {
    const subjIri = formatOwlIri(t.subject, prefixes);
    const propIri = formatCrmPropIri(t.predicate, prefixes);
    if (t.objectKind === "literal") {
      lines.push(`  DataPropertyAssertion(${propIri} ${subjIri} "${escapeString(t.object)}"^^xsd:string)`);
    } else if (t.objectKind === "number") {
      lines.push(`  DataPropertyAssertion(${propIri} ${subjIri} "${t.object}"^^xsd:decimal)`);
    } else {
      lines.push(`  ObjectPropertyAssertion(${propIri} ${subjIri} ${formatOwlIri(t.object, prefixes)})`);
    }
  }

  lines.push(")");
  return lines.join("\n") + "\n";
}

/**
 * Projects a CIDOC-CRM / LRMoo DSL document (or raw source text) into a valid
 * W3C SPARQL 1.1 `INSERT DATA` update statement.
 */
export function projectCidocToSparqlInsert(sourceOrDoc: string | CidocCrmDocument): string {
  const doc = typeof sourceOrDoc === "string" ? parseCidocCrmSource(sourceOrDoc) : sourceOrDoc;
  const prefixes = buildPrefixMap(doc);
  const lines: string[] = [];

  for (const [pfx, iri] of prefixes) {
    lines.push(`PREFIX ${pfx}: <${iri}>`);
  }
  lines.push("");
  lines.push("INSERT DATA {");

  for (const ts of doc.timespans) {
    const tsIri = formatOwlIri(ts.id, prefixes);
    lines.push(`  ${tsIri} a crm:E52_Time-Span ;`);
    lines.push(`    rdfs:label "${escapeString(ts.edtf)}" ;`);
    lines.push(`    crm:P82a_begin_of_the_begin "${escapeString(ts.edtf)}"^^xsd:string .`);
  }

  for (const ent of doc.entities) {
    const entIri = formatOwlIri(ent.id, prefixes);
    const clsIri = formatCrmClassIri(ent.className, prefixes);
    const props: string[] = [`a ${clsIri}`];
    if (ent.label !== undefined) {
      props.push(`rdfs:label "${escapeString(ent.label)}"`);
    }
    if (ent.note !== undefined) {
      props.push(`crm:P3_has_note "${escapeString(ent.note)}"`);
    }
    if (ent.timespan !== undefined) {
      if (ent.timespanIsLiteral) {
        const inlineTs = `:${normalizeCrmIdentifier(ent.id)}_timespan`;
        lines.push(`  ${inlineTs} a crm:E52_Time-Span ; rdfs:label "${escapeString(ent.timespan)}" .`);
        props.push(`crm:P4_has_time-span ${inlineTs}`);
      } else {
        props.push(`crm:P4_has_time-span ${formatOwlIri(ent.timespan, prefixes)}`);
      }
    }
    lines.push(`  ${entIri} ${props.join(" ;\n    ")} .`);
  }

  for (const t of doc.triples) {
    const subjIri = formatOwlIri(t.subject, prefixes);
    const propIri = formatCrmPropIri(t.predicate, prefixes);
    let objTerm: string;
    if (t.objectKind === "literal") {
      objTerm = `"${escapeString(t.object)}"`;
    } else if (t.objectKind === "number") {
      objTerm = t.object;
    } else {
      objTerm = formatOwlIri(t.object, prefixes);
    }
    lines.push(`  ${subjIri} ${propIri} ${objTerm} .`);
  }

  lines.push("}");
  return lines.join("\n") + "\n";
}
