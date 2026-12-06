// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseOntolexSource, type OntolexDocument } from "./ast.js";

const DEFAULT_BASE_NS = "http://example.org/ontolex#";
const ONTOLEX_NS = "http://www.w3.org/ns/lemon/ontolex#";
const LIME_NS = "http://www.w3.org/ns/lemon/lime#";
const LEXINFO_NS = "http://www.lexinfo.net/ontology/3.0/lexinfo#";
const SKOS_NS = "http://www.w3.org/2004/02/skos/core#";
const RDFS_NS = "http://www.w3.org/2000/01/rdf-schema#";
const XSD_NS = "http://www.w3.org/2001/XMLSchema#";

function escapeOwlString(val: string): string {
  return val
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\n/g, "\\n")
    .replace(/\r/g, "\\r")
    .replace(/\t/g, "\\t");
}

function formatLiteral(text: string, lang?: string): string {
  const escaped = escapeOwlString(text);
  return lang ? `"${escaped}"@${lang}` : `"${escaped}"^^xsd:string`;
}

function formatOwlTerm(raw: string, prefixes: ReadonlyMap<string, string>): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    return trimmed;
  }
  if (/^https?:\/\//i.test(trimmed)) {
    return `<${trimmed}>`;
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
  return `:${trimmed.replace(/[^A-Za-z0-9_.-]/g, "_")}`;
}

/**
 * Projects an OntoLex-Lemon / TEI Lex-0 DSL document (or raw source text)
 * into valid W3C OWL 2 Functional-Style Syntax.
 */
export function projectOntolexToOwl2(
  sourceOrDoc: string | OntolexDocument,
  ontologyIri = "http://example.org/ontolex/ontology",
): string {
  const doc = typeof sourceOrDoc === "string" ? parseOntolexSource(sourceOrDoc) : sourceOrDoc;

  const prefixes = new Map<string, string>([
    ["", DEFAULT_BASE_NS],
    ["ontolex", ONTOLEX_NS],
    ["lime", LIME_NS],
    ["lexinfo", LEXINFO_NS],
    ["skos", SKOS_NS],
    ["rdfs", RDFS_NS],
    ["xsd", XSD_NS],
  ]);
  for (const p of doc.prefixes) {
    prefixes.set(p.prefix, p.iri);
  }

  const lines: string[] = [];
  for (const [pfx, iri] of prefixes) {
    lines.push(`Prefix(${pfx}:=<${iri}>)`);
  }
  lines.push("");
  lines.push(`Ontology(<${ontologyIri}>`);

  // Core OntoLex-Lemon TBox declarations
  lines.push("  Declaration(Class(lime:Lexicon))");
  lines.push("  Declaration(Class(ontolex:LexicalEntry))");
  lines.push("  Declaration(Class(ontolex:Form))");
  lines.push("  Declaration(Class(ontolex:LexicalSense))");
  lines.push("  Declaration(ObjectProperty(lime:entry))");
  lines.push("  Declaration(ObjectProperty(ontolex:canonicalForm))");
  lines.push("  Declaration(ObjectProperty(ontolex:otherForm))");
  lines.push("  Declaration(ObjectProperty(ontolex:sense))");
  lines.push("  Declaration(ObjectProperty(ontolex:evokes))");
  lines.push("  Declaration(ObjectProperty(ontolex:reference))");
  lines.push("  Declaration(DataProperty(lime:language))");
  lines.push("  Declaration(DataProperty(ontolex:writtenRep))");
  lines.push("  Declaration(DataProperty(lexinfo:partOfSpeech))");
  lines.push("  Declaration(AnnotationProperty(skos:definition))");

  for (const lex of doc.lexicons) {
    const lexIri = formatOwlTerm(lex.id, prefixes);
    lines.push(`  Declaration(NamedIndividual(${lexIri}))`);
    lines.push(`  ClassAssertion(lime:Lexicon ${lexIri})`);
    if (lex.language !== undefined) {
      lines.push(`  DataPropertyAssertion(lime:language ${lexIri} "${escapeOwlString(lex.language)}"^^xsd:string)`);
    }
  }

  for (const entry of doc.entries) {
    const entryIri = formatOwlTerm(entry.id, prefixes);
    lines.push(`  Declaration(NamedIndividual(${entryIri}))`);
    lines.push(`  ClassAssertion(ontolex:LexicalEntry ${entryIri})`);

    if (entry.lexiconId !== undefined) {
      lines.push(`  ObjectPropertyAssertion(lime:entry ${formatOwlTerm(entry.lexiconId, prefixes)} ${entryIri})`);
    }
    if (entry.pos !== undefined) {
      lines.push(
        `  DataPropertyAssertion(lexinfo:partOfSpeech ${entryIri} "${escapeOwlString(entry.pos)}"^^xsd:string)`,
      );
    }

    if (entry.canonical) {
      const canonIri = formatOwlTerm(`${entry.id}_canonical`, prefixes);
      lines.push(`  Declaration(NamedIndividual(${canonIri}))`);
      lines.push(`  ClassAssertion(ontolex:Form ${canonIri})`);
      lines.push(`  ObjectPropertyAssertion(ontolex:canonicalForm ${entryIri} ${canonIri})`);
      lines.push(
        `  DataPropertyAssertion(ontolex:writtenRep ${canonIri} ${formatLiteral(entry.canonical.writtenRep, entry.canonical.lang)})`,
      );
    }

    entry.forms.forEach((form, idx) => {
      const formIri = formatOwlTerm(form.id ?? `${entry.id}_form_${idx + 1}`, prefixes);
      lines.push(`  Declaration(NamedIndividual(${formIri}))`);
      lines.push(`  ClassAssertion(ontolex:Form ${formIri})`);
      lines.push(`  ObjectPropertyAssertion(ontolex:otherForm ${entryIri} ${formIri})`);
      lines.push(`  DataPropertyAssertion(ontolex:writtenRep ${formIri} ${formatLiteral(form.writtenRep, form.lang)})`);
    });

    for (const sense of entry.senses) {
      const senseIri = formatOwlTerm(sense.id, prefixes);
      lines.push(`  Declaration(NamedIndividual(${senseIri}))`);
      lines.push(`  ClassAssertion(ontolex:LexicalSense ${senseIri})`);
      lines.push(`  ObjectPropertyAssertion(ontolex:sense ${entryIri} ${senseIri})`);
      if (sense.evokes !== undefined) {
        const conceptIri = formatOwlTerm(sense.evokes, prefixes);
        lines.push(`  Declaration(NamedIndividual(${conceptIri}))`);
        lines.push(`  ObjectPropertyAssertion(ontolex:evokes ${senseIri} ${conceptIri})`);
      }
      if (sense.reference !== undefined) {
        const refIri = formatOwlTerm(sense.reference, prefixes);
        lines.push(`  Declaration(NamedIndividual(${refIri}))`);
        lines.push(`  ObjectPropertyAssertion(ontolex:reference ${senseIri} ${refIri})`);
      }
      if (sense.definition !== undefined) {
        lines.push(`  AnnotationAssertion(skos:definition ${senseIri} "${escapeOwlString(sense.definition)}")`);
      }
    }
  }

  lines.push(")");
  return lines.join("\n") + "\n";
}
