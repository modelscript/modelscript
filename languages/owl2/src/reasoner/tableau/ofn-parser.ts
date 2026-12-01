// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  normIriWithPrefixes,
  type DataRangeSpec,
  type FacetKind,
  type NumericFacetRestriction,
  type SExprNode,
  type TableauClassExpr,
  type TableauKB,
} from "./types.js";

export function tokenizeOwlFunctional(source: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  const n = source.length;
  while (i < n) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "#" || (ch === "/" && source[i + 1] === "/")) {
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "=") {
      tokens.push(ch);
      i++;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\") i++;
        i++;
      }
      if (i < n) i++;
      // Optional ^^datatype or @lang suffix
      while (i < n && !/\s|[()=]/.test(source[i]!)) {
        if (source[i] === "<") {
          while (i < n && source[i] !== ">") i++;
          if (i < n) i++;
        } else {
          i++;
        }
      }
      tokens.push(source.slice(start, i));
      continue;
    }
    if (ch === "<") {
      const start = i;
      while (i < n && source[i] !== ">") i++;
      if (i < n) i++;
      tokens.push(source.slice(start, i));
      continue;
    }
    const start = i;
    while (i < n && !/\s|[()=]/.test(source[i]!)) i++;
    tokens.push(source.slice(start, i));
  }
  return tokens;
}

export function parseSExprList(tokens: string[]): SExprNode[] {
  let pos = 0;

  function isCallHeadToken(tok: string): boolean {
    if (!tok || tok === "(" || tok === ")" || tok === "=") return false;
    if (tok.startsWith("<") || tok.startsWith('"') || tok.includes(":")) return false;
    return /^[A-Za-z_][A-Za-z0-9_-]*$/.test(tok);
  }

  function parseOne(): string | SExprNode {
    const tok = tokens[pos]!;
    if (tok === "(") {
      pos++; // consume '('
      const args: (string | SExprNode)[] = [];
      while (pos < tokens.length && tokens[pos] !== ")") {
        if (tokens[pos] === "=") {
          pos++;
          continue;
        }
        args.push(parseOne());
      }
      if (pos < tokens.length && tokens[pos] === ")") pos++;
      return { head: "__list__", args };
    }
    if (isCallHeadToken(tok) && pos + 1 < tokens.length && tokens[pos + 1] === "(") {
      const head = tok;
      pos += 2; // consume head and '('
      const args: (string | SExprNode)[] = [];
      while (pos < tokens.length && tokens[pos] !== ")") {
        if (tokens[pos] === "=") {
          pos++;
          continue;
        }
        args.push(parseOne());
      }
      if (pos < tokens.length && tokens[pos] === ")") pos++;
      return { head, args };
    }
    pos++;
    return tok;
  }

  const out: SExprNode[] = [];
  while (pos < tokens.length) {
    const item = parseOne();
    if (typeof item !== "string") out.push(item);
  }
  return out;
}

export function parseNumericLiteral(raw: string): number | null {
  const m = raw.match(/^"?([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)"?/);
  if (!m) return null;
  const v = Number(m[1]);
  return Number.isNaN(v) ? null : v;
}

export function stripLiteralValue(raw: string): string {
  const m = raw.match(/^"([^"]*)"/);
  return m ? m[1]! : raw.trim();
}

export function normalizeFacetKind(rawFacet: string): FacetKind | null {
  const lower = rawFacet.toLowerCase();
  if (lower.endsWith("mininclusive")) return "minInclusive";
  if (lower.endsWith("maxinclusive")) return "maxInclusive";
  if (lower.endsWith("minexclusive")) return "minExclusive";
  if (lower.endsWith("maxexclusive")) return "maxExclusive";
  if (lower.endsWith("minlength")) return "minLength";
  if (lower.endsWith("maxlength")) return "maxLength";
  if (lower.endsWith("pattern")) return "pattern";
  if (lower.endsWith(":length") || lower.endsWith("#length") || lower === "length") return "length";
  return null;
}

export function parseDataRange(prefixes: ReadonlyMap<string, string>, raw: string | SExprNode): DataRangeSpec {
  const norm = (s: string) => normIriWithPrefixes(prefixes, s);
  if (typeof raw === "string") {
    return { datatypeIri: norm(raw), facets: [] };
  }
  if (raw.head === "DataComplementOf" && raw.args.length >= 1) {
    const inner = parseDataRange(prefixes, raw.args[0]!);
    return {
      datatypeIri: inner.datatypeIri,
      facets: inner.facets,
      negated: !inner.negated,
    };
  }
  if (raw.head === "DatatypeRestriction" && raw.args.length >= 1) {
    const datatypeIri = norm(String(raw.args[0]));
    const facets: NumericFacetRestriction[] = [];
    for (let i = 1; i + 1 < raw.args.length; i += 2) {
      const facetName = normalizeFacetKind(norm(String(raw.args[i])));
      const rawVal = String(raw.args[i + 1]);
      if (facetName === "pattern") {
        facets.push({ facet: facetName, value: stripLiteralValue(rawVal) });
      } else if (facetName) {
        const numVal = parseNumericLiteral(rawVal);
        if (numVal !== null) {
          facets.push({ facet: facetName, value: numVal });
        }
      }
    }
    return { datatypeIri, facets };
  }
  if (raw.head === "DataIntersectionOf") {
    const subRanges = raw.args.map((a) => parseDataRange(prefixes, a));
    return {
      datatypeIri: subRanges[0]?.datatypeIri ?? "xsd:double",
      facets: subRanges.flatMap((r) => r.facets),
    };
  }
  return { datatypeIri: "xsd:double", facets: [] };
}

export function parseClassExpr(
  kb: TableauKB,
  prefixes: ReadonlyMap<string, string>,
  raw: string | SExprNode,
): TableauClassExpr {
  const norm = (s: string) => normIriWithPrefixes(prefixes, s);
  if (typeof raw === "string") {
    const iri = norm(raw);
    kb.classes.add(iri);
    return { kind: "NamedClass", iri };
  }
  const h = raw.head;
  if (h === "ObjectIntersectionOf") {
    return { kind: "ObjectIntersectionOf", operands: raw.args.map((a) => parseClassExpr(kb, prefixes, a)) };
  }
  if (h === "ObjectUnionOf") {
    return { kind: "ObjectUnionOf", operands: raw.args.map((a) => parseClassExpr(kb, prefixes, a)) };
  }
  if (h === "ObjectComplementOf" && raw.args.length >= 1) {
    return { kind: "ObjectComplementOf", operand: parseClassExpr(kb, prefixes, raw.args[0]!) };
  }
  if (h === "ObjectOneOf") {
    const inds = raw.args.map((a) => norm(String(a)));
    for (const ind of inds) kb.namedIndividuals.add(ind);
    return { kind: "ObjectOneOf", individuals: inds };
  }
  if (h === "ObjectSomeValuesFrom" && raw.args.length >= 2) {
    const prop = norm(String(raw.args[0]));
    kb.objectProperties.add(prop);
    return { kind: "ObjectSomeValuesFrom", property: prop, filler: parseClassExpr(kb, prefixes, raw.args[1]!) };
  }
  if (h === "ObjectAllValuesFrom" && raw.args.length >= 2) {
    const prop = norm(String(raw.args[0]));
    kb.objectProperties.add(prop);
    return { kind: "ObjectAllValuesFrom", property: prop, filler: parseClassExpr(kb, prefixes, raw.args[1]!) };
  }
  if (h === "ObjectHasValue" && raw.args.length >= 2) {
    const prop = norm(String(raw.args[0]));
    const ind = norm(String(raw.args[1]));
    kb.objectProperties.add(prop);
    kb.namedIndividuals.add(ind);
    return { kind: "ObjectHasValue", property: prop, individual: ind };
  }
  if (h === "ObjectHasSelf" && raw.args.length >= 1) {
    const prop = norm(String(raw.args[0]));
    kb.objectProperties.add(prop);
    return { kind: "ObjectHasSelf", property: prop };
  }
  if (
    (h === "ObjectMinCardinality" || h === "ObjectMaxCardinality" || h === "ObjectExactCardinality") &&
    raw.args.length >= 2
  ) {
    const cardType = h === "ObjectMinCardinality" ? "min" : h === "ObjectMaxCardinality" ? "max" : "exact";
    const count = Math.max(0, parseInt(String(raw.args[0]), 10) || 0);
    const prop = norm(String(raw.args[1]));
    kb.objectProperties.add(prop);
    const filler: TableauClassExpr =
      raw.args.length >= 3 ? parseClassExpr(kb, prefixes, raw.args[2]!) : { kind: "NamedClass", iri: "owl:Thing" };
    return { kind: "ObjectCardinality", cardType, count, property: prop, filler };
  }
  if (
    (h === "DataMinCardinality" || h === "DataMaxCardinality" || h === "DataExactCardinality") &&
    raw.args.length >= 2
  ) {
    const cardType = h === "DataMinCardinality" ? "min" : h === "DataMaxCardinality" ? "max" : "exact";
    const count = Math.max(0, parseInt(String(raw.args[0]), 10) || 0);
    const prop = norm(String(raw.args[1]));
    kb.dataProperties.add(prop);
    const range: DataRangeSpec =
      raw.args.length >= 3 ? parseDataRange(prefixes, raw.args[2]!) : { datatypeIri: "rdfs:Literal", facets: [] };
    return { kind: "DataCardinality", cardType, count, property: prop, range };
  }
  if (h === "DataSomeValuesFrom" && raw.args.length >= 2) {
    const prop = norm(String(raw.args[0]));
    kb.dataProperties.add(prop);
    return {
      kind: "DataSomeValuesFrom",
      property: prop,
      range: parseDataRange(prefixes, raw.args[raw.args.length - 1]!),
    };
  }
  if (h === "DataAllValuesFrom" && raw.args.length >= 2) {
    const prop = norm(String(raw.args[0]));
    kb.dataProperties.add(prop);
    return {
      kind: "DataAllValuesFrom",
      property: prop,
      range: parseDataRange(prefixes, raw.args[raw.args.length - 1]!),
    };
  }
  if (h === "DataHasValue" && raw.args.length >= 2) {
    const prop = norm(String(raw.args[0]));
    kb.dataProperties.add(prop);
    const lit = stripLiteralValue(String(raw.args[1]));
    return { kind: "DataHasValue", property: prop, value: lit };
  }
  const fallbackIri = norm(h);
  kb.classes.add(fallbackIri);
  return { kind: "NamedClass", iri: fallbackIri };
}

export function processSExprIntoKB(kb: TableauKB, prefixes: Map<string, string>, node: SExprNode): void {
  const norm = (s: string) => normIriWithPrefixes(prefixes, s);
  const head = node.head;
  if (head === "Prefix") {
    if (node.args.length >= 2) {
      const pref = String(node.args[0]);
      const rawBase = String(node.args[1]);
      const base = rawBase.startsWith("<") && rawBase.endsWith(">") ? rawBase.slice(1, -1) : rawBase;
      prefixes.set(pref.endsWith(":") ? pref : `${pref}:`, base);
    }
    return;
  }
  if (head === "Ontology") {
    for (const arg of node.args) {
      if (typeof arg !== "string") processSExprIntoKB(kb, prefixes, arg);
    }
    return;
  }
  if (head === "Declaration") {
    const inner = node.args.find((a): a is SExprNode => typeof a !== "string");
    if (inner && inner.args.length >= 1) {
      const iri = norm(String(inner.args[0]));
      if (inner.head === "Class") kb.classes.add(iri);
      else if (inner.head === "ObjectProperty") kb.objectProperties.add(iri);
      else if (inner.head === "DataProperty") kb.dataProperties.add(iri);
      else if (inner.head === "NamedIndividual") kb.namedIndividuals.add(iri);
    }
    return;
  }
  if (head === "SubClassOf" && node.args.length >= 2) {
    const sub = parseClassExpr(kb, prefixes, node.args[node.args.length - 2]!);
    const sup = parseClassExpr(kb, prefixes, node.args[node.args.length - 1]!);
    kb.subClassAxioms.push({ sub, sup });
    return;
  }
  if (head === "EquivalentClasses" && node.args.length >= 2) {
    const exprs = node.args.map((a) => parseClassExpr(kb, prefixes, a));
    for (let i = 0; i < exprs.length; i++) {
      for (let j = 0; j < exprs.length; j++) {
        if (i !== j) {
          kb.subClassAxioms.push({ sub: exprs[i]!, sup: exprs[j]! });
        }
      }
    }
    return;
  }
  if (head === "DisjointClasses" && node.args.length >= 2) {
    kb.disjointClassSets.push(node.args.map((a) => parseClassExpr(kb, prefixes, a)));
    return;
  }
  if (head === "DisjointUnion" && node.args.length >= 2) {
    const target = parseClassExpr(kb, prefixes, node.args[0]!);
    const parts = node.args.slice(1).map((a) => parseClassExpr(kb, prefixes, a));
    kb.disjointClassSets.push(parts);
    kb.subClassAxioms.push({ sub: target, sup: { kind: "ObjectUnionOf", operands: parts } });
    for (const p of parts) {
      kb.subClassAxioms.push({ sub: p, sup: target });
    }
    return;
  }
  if (head === "SubObjectPropertyOf" && node.args.length >= 2) {
    const first = node.args[node.args.length - 2]!;
    const second = node.args[node.args.length - 1]!;
    const supProp = norm(typeof second === "string" ? second : String(second.args[0] ?? ""));
    kb.objectProperties.add(supProp);
    if (typeof first !== "string" && first.head === "ObjectPropertyChain") {
      const chain = first.args.map((a) => norm(String(a)));
      for (const p of chain) kb.objectProperties.add(p);
      kb.propertyChains.push({ chain, superProperty: supProp });
    } else {
      const subProp = norm(typeof first === "string" ? first : String(first.args[0] ?? ""));
      kb.objectProperties.add(subProp);
      kb.subObjectProperties.push({ sub: subProp, sup: supProp });
    }
    return;
  }
  if (head === "EquivalentObjectProperties" && node.args.length >= 2) {
    const props = node.args.map((a) => norm(String(a)));
    for (let i = 0; i < props.length; i++) {
      kb.objectProperties.add(props[i]!);
      for (let j = 0; j < props.length; j++) {
        if (i !== j) kb.subObjectProperties.push({ sub: props[i]!, sup: props[j]! });
      }
    }
    return;
  }
  if (head === "SubDataPropertyOf" && node.args.length >= 2) {
    const sub = norm(String(node.args[0]));
    const sup = norm(String(node.args[1]));
    kb.dataProperties.add(sub);
    kb.dataProperties.add(sup);
    kb.subDataProperties.push({ sub, sup });
    return;
  }
  if (head === "InverseObjectProperties" && node.args.length >= 2) {
    const p1 = norm(String(node.args[0]));
    const p2 = norm(String(node.args[1]));
    kb.objectProperties.add(p1);
    kb.objectProperties.add(p2);
    kb.inverseProperties.push({ p1, p2 });
    return;
  }
  if (head === "TransitiveObjectProperty" && node.args.length >= 1) {
    const p = norm(String(node.args[0]));
    kb.objectProperties.add(p);
    kb.transitiveProperties.add(p);
    return;
  }
  if (head === "SymmetricObjectProperty" && node.args.length >= 1) {
    const p = norm(String(node.args[0]));
    kb.objectProperties.add(p);
    kb.symmetricProperties.add(p);
    return;
  }
  if (head === "AsymmetricObjectProperty" && node.args.length >= 1) {
    const p = norm(String(node.args[0]));
    kb.objectProperties.add(p);
    kb.asymmetricProperties.add(p);
    return;
  }
  if (head === "ReflexiveObjectProperty" && node.args.length >= 1) {
    const p = norm(String(node.args[0]));
    kb.objectProperties.add(p);
    kb.reflexiveProperties.add(p);
    return;
  }
  if (head === "IrreflexiveObjectProperty" && node.args.length >= 1) {
    const p = norm(String(node.args[0]));
    kb.objectProperties.add(p);
    kb.irreflexiveProperties.add(p);
    return;
  }
  if (head === "FunctionalObjectProperty" && node.args.length >= 1) {
    const p = norm(String(node.args[0]));
    kb.objectProperties.add(p);
    kb.functionalObjectProperties.add(p);
    return;
  }
  if (head === "InverseFunctionalObjectProperty" && node.args.length >= 1) {
    const p = norm(String(node.args[0]));
    kb.objectProperties.add(p);
    kb.inverseFunctionalObjectProperties.add(p);
    return;
  }
  if (head === "FunctionalDataProperty" && node.args.length >= 1) {
    const p = norm(String(node.args[0]));
    kb.dataProperties.add(p);
    kb.functionalDataProperties.add(p);
    return;
  }
  if (head === "DisjointObjectProperties" && node.args.length >= 2) {
    const props = node.args.map((a) => norm(String(a)));
    for (const p of props) kb.objectProperties.add(p);
    kb.disjointObjectPropertySets.push(props);
    return;
  }
  if (head === "ObjectPropertyDomain" && node.args.length >= 2) {
    const p = norm(String(node.args[0]));
    const dom = parseClassExpr(kb, prefixes, node.args[1]!);
    kb.objectProperties.add(p);
    const list = kb.objectPropertyDomains.get(p) ?? [];
    list.push(dom);
    kb.objectPropertyDomains.set(p, list);
    return;
  }
  if (head === "ObjectPropertyRange" && node.args.length >= 2) {
    const p = norm(String(node.args[0]));
    const rng = parseClassExpr(kb, prefixes, node.args[1]!);
    kb.objectProperties.add(p);
    const list = kb.objectPropertyRanges.get(p) ?? [];
    list.push(rng);
    kb.objectPropertyRanges.set(p, list);
    return;
  }
  if (head === "DataPropertyDomain" && node.args.length >= 2) {
    const p = norm(String(node.args[0]));
    const dom = parseClassExpr(kb, prefixes, node.args[1]!);
    kb.dataProperties.add(p);
    const list = kb.dataPropertyDomains.get(p) ?? [];
    list.push(dom);
    kb.dataPropertyDomains.set(p, list);
    return;
  }
  if (head === "DataPropertyRange" && node.args.length >= 2) {
    const p = norm(String(node.args[0]));
    const rng = parseDataRange(prefixes, node.args[1]!);
    kb.dataProperties.add(p);
    const list = kb.dataPropertyRanges.get(p) ?? [];
    list.push(rng);
    kb.dataPropertyRanges.set(p, list);
    return;
  }
  if (head === "ClassAssertion" && node.args.length >= 2) {
    const concept = parseClassExpr(kb, prefixes, node.args[node.args.length - 2]!);
    const ind = norm(String(node.args[node.args.length - 1]));
    kb.namedIndividuals.add(ind);
    kb.classAssertions.push({ individual: ind, concept });
    return;
  }
  if (head === "ObjectPropertyAssertion" && node.args.length >= 3) {
    const prop = norm(String(node.args[0]));
    const subj = norm(String(node.args[1]));
    const obj = norm(String(node.args[2]));
    kb.objectProperties.add(prop);
    kb.namedIndividuals.add(subj);
    kb.namedIndividuals.add(obj);
    kb.roleAssertions.push({ property: prop, subject: subj, object: obj });
    return;
  }
  if (head === "NegativeObjectPropertyAssertion" && node.args.length >= 3) {
    const prop = norm(String(node.args[0]));
    const subj = norm(String(node.args[1]));
    const obj = norm(String(node.args[2]));
    kb.objectProperties.add(prop);
    kb.namedIndividuals.add(subj);
    kb.namedIndividuals.add(obj);
    kb.negRoleAssertions.push({ property: prop, subject: subj, object: obj });
    return;
  }
  if (head === "DataPropertyAssertion" && node.args.length >= 3) {
    const prop = norm(String(node.args[0]));
    const subj = norm(String(node.args[1]));
    const val = stripLiteralValue(String(node.args[2]));
    kb.dataProperties.add(prop);
    kb.namedIndividuals.add(subj);
    kb.dataAssertions.push({ property: prop, subject: subj, value: val });
    return;
  }
  if (head === "NegativeDataPropertyAssertion" && node.args.length >= 3) {
    const prop = norm(String(node.args[0]));
    const subj = norm(String(node.args[1]));
    const val = stripLiteralValue(String(node.args[2]));
    kb.dataProperties.add(prop);
    kb.namedIndividuals.add(subj);
    kb.negDataAssertions.push({ property: prop, subject: subj, value: val });
    return;
  }
  if (head === "SameIndividual" && node.args.length >= 2) {
    const inds = node.args.map((a) => norm(String(a)));
    for (const i of inds) kb.namedIndividuals.add(i);
    kb.sameIndividualSets.push(inds);
    return;
  }
  if (head === "DifferentIndividuals" && node.args.length >= 2) {
    const inds = node.args.map((a) => norm(String(a)));
    for (const i of inds) kb.namedIndividuals.add(i);
    kb.differentIndividualSets.push(inds);
    return;
  }
  if (head === "HasKey" && node.args.length >= 2) {
    const nonAnnArgs = node.args.filter((a) => !(typeof a !== "string" && a.head === "Annotation"));
    if (nonAnnArgs.length >= 2) {
      const classExpr = parseClassExpr(kb, prefixes, nonAnnArgs[0]!);
      const objNode = nonAnnArgs[1];
      const dataNode = nonAnnArgs[2];
      const objectProperties: string[] = [];
      const dataProperties: string[] = [];
      if (objNode && typeof objNode !== "string" && objNode.head === "__list__") {
        for (const a of objNode.args) {
          if (typeof a === "string") {
            const p = norm(a);
            kb.objectProperties.add(p);
            objectProperties.push(p);
          }
        }
      }
      if (dataNode && typeof dataNode !== "string" && dataNode.head === "__list__") {
        for (const a of dataNode.args) {
          if (typeof a === "string") {
            const p = norm(a);
            kb.dataProperties.add(p);
            dataProperties.push(p);
          }
        }
      }
      if (objectProperties.length > 0 || dataProperties.length > 0) {
        kb.hasKeyAxioms.push({ classExpr, objectProperties, dataProperties });
      }
    }
    return;
  }
}
