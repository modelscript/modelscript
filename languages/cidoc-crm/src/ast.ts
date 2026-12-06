// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * AST types, CST lowering, synchronous parser, and EDTF temporal interval parser
 * for `@modelscript/cidoc-crm`.
 */

export interface GenericSyntaxNode {
  type: string;
  text?: string | undefined;
  startIndex?: number | undefined;
  endIndex?: number | undefined;
  startOffset?: number | undefined;
  endOffset?: number | undefined;
  isError?: boolean | undefined;
  hasError?: boolean | (() => boolean) | undefined;
  children?: GenericSyntaxNode[] | undefined;
  childCount?: number | undefined;
  child?: ((index: number) => GenericSyntaxNode | null) | undefined;
}

export interface SourceSpan {
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface CidocPrefixDecl {
  readonly prefix: string;
  readonly iri: string;
  readonly span: SourceSpan;
}

export interface CidocEntityProperty {
  readonly key: string;
  readonly value: string;
  readonly isLiteral: boolean;
  readonly keySpan: SourceSpan;
  readonly valueSpan: SourceSpan;
}

export interface CidocEntityDecl {
  readonly id: string;
  readonly className: string;
  readonly label?: string | undefined;
  readonly timespan?: string | undefined;
  readonly timespanIsLiteral?: boolean | undefined;
  readonly timespanSpan?: SourceSpan | undefined;
  readonly note?: string | undefined;
  readonly properties: readonly CidocEntityProperty[];
  readonly span: SourceSpan;
  readonly idSpan: SourceSpan;
  readonly classSpan: SourceSpan;
}

export interface CidocTimespanDecl {
  readonly id: string;
  readonly edtf: string;
  readonly span: SourceSpan;
  readonly idSpan: SourceSpan;
  readonly edtfSpan: SourceSpan;
}

export interface CidocTripleDecl {
  readonly subject: string;
  readonly predicate: string;
  readonly object: string;
  readonly objectKind: "ref" | "literal" | "iri" | "number";
  readonly span: SourceSpan;
  readonly subjectSpan: SourceSpan;
  readonly predicateSpan: SourceSpan;
  readonly objectSpan: SourceSpan;
}

export interface CidocCrmDocument {
  readonly prefixes: readonly CidocPrefixDecl[];
  readonly entities: readonly CidocEntityDecl[];
  readonly timespans: readonly CidocTimespanDecl[];
  readonly triples: readonly CidocTripleDecl[];
}

export interface EdtfInterval {
  /** Inclusive lower bound as fractional/numeric day key (`year * 10000 + month * 100 + day`). */
  readonly startKey: number;
  /** Inclusive upper bound as fractional/numeric day key (`year * 10000 + month * 100 + day`). */
  readonly endKey: number;
  readonly raw: string;
}

export function getChildren(node: GenericSyntaxNode): GenericSyntaxNode[] {
  if (Array.isArray(node.children)) return node.children;
  if (typeof node.childCount === "number" && typeof node.child === "function") {
    const out: GenericSyntaxNode[] = [];
    for (let i = 0; i < node.childCount; i++) {
      const c = node.child(i);
      if (c) out.push(c);
    }
    return out;
  }
  return [];
}

export function getSpan(node: GenericSyntaxNode): SourceSpan {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

export function getText(node: GenericSyntaxNode, sourceText?: string): string {
  if (node.text !== undefined) return node.text.trim();
  const start = node.startOffset ?? node.startIndex;
  const end = node.endOffset ?? node.endIndex;
  if (sourceText !== undefined && typeof start === "number" && typeof end === "number") {
    return sourceText.slice(start, end).trim();
  }
  return getChildren(node)
    .map((c) => getText(c, sourceText))
    .filter(Boolean)
    .join(" ")
    .trim();
}

export function unquoteString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\(["\\nrt])/g, (_m, ch: string) => {
      if (ch === "n") return "\n";
      if (ch === "r") return "\r";
      if (ch === "t") return "\t";
      return ch;
    });
  }
  return trimmed;
}

function unangleIri(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function unwrapLeaf(node: GenericSyntaxNode): GenericSyntaxNode {
  let cur = node;
  while (
    cur.type === "EntityRef" ||
    cur.type === "ClassRef" ||
    cur.type === "PropertyRef" ||
    cur.type === "ObjectTerm" ||
    cur.type === "PropertyKey" ||
    cur.type === "PropertyValue"
  ) {
    const ch = getChildren(cur);
    if (ch.length === 1 && ch[0]) {
      cur = ch[0];
    } else {
      break;
    }
  }
  return cur;
}

function splitEntityProps(
  bodyNode: GenericSyntaxNode | undefined,
  sourceText?: string,
): {
  properties: CidocEntityProperty[];
  label?: string | undefined;
  timespan?: string | undefined;
  timespanIsLiteral?: boolean | undefined;
  timespanSpan?: SourceSpan | undefined;
  note?: string | undefined;
} {
  const properties: CidocEntityProperty[] = [];
  let label: string | undefined;
  let timespan: string | undefined;
  let timespanIsLiteral: boolean | undefined;
  let timespanSpan: SourceSpan | undefined;
  let note: string | undefined;

  if (!bodyNode) {
    return { properties };
  }

  const collectPropNodes = (n: GenericSyntaxNode): GenericSyntaxNode[] => {
    if (n.type === "EntityProperty") return [n];
    const out: GenericSyntaxNode[] = [];
    for (const c of getChildren(n)) {
      out.push(...collectPropNodes(c));
    }
    return out;
  };

  for (const propNode of collectPropNodes(bodyNode)) {
    const ch = getChildren(propNode);
    const keyNode = ch.find((c) => c.type === "PropertyKey" || c.type === "IDENT");
    const valNode = ch.find((c) => c.type === "PropertyValue");
    if (!keyNode || !valNode) continue;

    const key = getText(keyNode, sourceText);
    const leaf = unwrapLeaf(valNode);
    const rawVal = getText(leaf, sourceText);
    const isLiteral = leaf.type === "STRING" || (rawVal.startsWith('"') && rawVal.endsWith('"'));
    const value = isLiteral ? unquoteString(rawVal) : rawVal;
    const keySpan = getSpan(keyNode);
    const valueSpan = getSpan(leaf);

    properties.push({ key, value, isLiteral, keySpan, valueSpan });
    if (key === "label") label = value;
    else if (key === "timespan") {
      timespan = value;
      timespanIsLiteral = isLiteral;
      timespanSpan = valueSpan;
    } else if (key === "note") {
      note = value;
    }
  }

  return { properties, label, timespan, timespanIsLiteral, timespanSpan, note };
}

/**
 * Lowers a parsed `@modelscript/cidoc-crm` WASM GLR CST into a `CidocCrmDocument`.
 */
export function lowerCidocCrmCst(rootNode: GenericSyntaxNode, sourceText?: string): CidocCrmDocument {
  const prefixes: CidocPrefixDecl[] = [];
  const entities: CidocEntityDecl[] = [];
  const timespans: CidocTimespanDecl[] = [];
  const triples: CidocTripleDecl[] = [];

  const visit = (node: GenericSyntaxNode): void => {
    switch (node.type) {
      case "PrefixDecl": {
        const ch = getChildren(node);
        const identNode = ch.find((c) => c.type === "IDENT");
        const iriNode = ch.find((c) => c.type === "IRIREF");
        if (iriNode) {
          prefixes.push({
            prefix: identNode ? getText(identNode, sourceText) : "",
            iri: unangleIri(getText(iriNode, sourceText)),
            span: getSpan(node),
          });
        }
        return;
      }
      case "EntityDecl": {
        const ch = getChildren(node);
        const idNode = ch.find((c) => c.type === "EntityRef");
        const classNode = ch.find((c) => c.type === "ClassRef");
        const bodyNode = ch.find((c) => c.type === "EntityBody");
        if (idNode && classNode) {
          const props = splitEntityProps(bodyNode, sourceText);
          entities.push({
            id: getText(idNode, sourceText),
            className: getText(classNode, sourceText),
            label: props.label,
            timespan: props.timespan,
            timespanIsLiteral: props.timespanIsLiteral,
            timespanSpan: props.timespanSpan,
            note: props.note,
            properties: props.properties,
            span: getSpan(node),
            idSpan: getSpan(idNode),
            classSpan: getSpan(classNode),
          });
        }
        return;
      }
      case "TimespanDecl": {
        const ch = getChildren(node);
        const idNode = ch.find((c) => c.type === "EntityRef");
        const strNode = ch.find((c) => c.type === "STRING");
        if (idNode && strNode) {
          timespans.push({
            id: getText(idNode, sourceText),
            edtf: unquoteString(getText(strNode, sourceText)),
            span: getSpan(node),
            idSpan: getSpan(idNode),
            edtfSpan: getSpan(strNode),
          });
        }
        return;
      }
      case "TripleDecl": {
        const ch = getChildren(node);
        const subjNode = ch.find((c) => c.type === "EntityRef");
        const predNode = ch.find((c) => c.type === "PropertyRef");
        const objNode = ch.find((c) => c.type === "ObjectTerm");
        if (subjNode && predNode && objNode) {
          const objLeaf = unwrapLeaf(objNode);
          const rawObj = getText(objLeaf, sourceText);
          let objectKind: CidocTripleDecl["objectKind"] = "ref";
          let objVal = rawObj;
          if (objLeaf.type === "STRING" || (rawObj.startsWith('"') && rawObj.endsWith('"'))) {
            objectKind = "literal";
            objVal = unquoteString(rawObj);
          } else if (objLeaf.type === "NUMBER" || /^-?[0-9]+(?:\.[0-9]+)?$/.test(rawObj)) {
            objectKind = "number";
          } else if (objLeaf.type === "IRIREF" || (rawObj.startsWith("<") && rawObj.endsWith(">"))) {
            objectKind = "iri";
          }
          triples.push({
            subject: getText(subjNode, sourceText),
            predicate: getText(predNode, sourceText),
            object: objVal,
            objectKind,
            span: getSpan(node),
            subjectSpan: getSpan(subjNode),
            predicateSpan: getSpan(predNode),
            objectSpan: getSpan(objLeaf),
          });
        }
        return;
      }
      default: {
        for (const c of getChildren(node)) {
          visit(c);
        }
      }
    }
  };

  visit(rootNode);
  return { prefixes, entities, timespans, triples };
}

interface RawToken {
  kind: "iriref" | "string" | "qname" | "ident" | "number" | "punct";
  text: string;
  start: number;
  end: number;
}

function tokenizeCidocSource(source: string): RawToken[] {
  const tokens: RawToken[] = [];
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
    if (ch === "<") {
      const start = i;
      i++;
      while (i < n && source[i] !== ">") i++;
      if (i < n) i++;
      tokens.push({ kind: "iriref", text: source.slice(start, i), start, end: i });
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n) {
        if (source[i] === "\\" && i + 1 < n) {
          i += 2;
        } else if (source[i] === '"') {
          i++;
          break;
        } else {
          i++;
        }
      }
      tokens.push({ kind: "string", text: source.slice(start, i), start, end: i });
      continue;
    }
    if (ch === "{" || ch === "}" || ch === ":" || ch === ";") {
      // Check for `:local` QName form
      if (ch === ":" && i + 1 < n && /[a-zA-Z0-9_.-]/.test(source[i + 1]!)) {
        const start = i;
        i++;
        while (i < n && /[a-zA-Z0-9_.-]/.test(source[i]!)) i++;
        tokens.push({ kind: "qname", text: source.slice(start, i), start, end: i });
        continue;
      }
      tokens.push({ kind: "punct", text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "-" && i + 1 < n && /[0-9]/.test(source[i + 1]!))) {
      const start = i;
      if (ch === "-") i++;
      while (i < n && /[0-9.]/.test(source[i]!)) i++;
      tokens.push({ kind: "number", text: source.slice(start, i), start, end: i });
      continue;
    }
    if (/[a-zA-Z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[a-zA-Z0-9_-]/.test(source[i]!)) i++;
      if (i < n && source[i] === ":" && i + 1 < n && /[a-zA-Z0-9_.-]/.test(source[i + 1]!)) {
        i++;
        while (i < n && /[a-zA-Z0-9_.-]/.test(source[i]!)) i++;
        tokens.push({ kind: "qname", text: source.slice(start, i), start, end: i });
      } else {
        tokens.push({ kind: "ident", text: source.slice(start, i), start, end: i });
      }
      continue;
    }
    i++;
  }
  return tokens;
}

/**
 * Synchronous lightweight parser for CIDOC-CRM DSL source text, returning the same
 * `CidocCrmDocument` representation produced by `lowerCidocCrmCst`.
 */
export function parseCidocCrmSource(source: string): CidocCrmDocument {
  const toks = tokenizeCidocSource(source);
  const prefixes: CidocPrefixDecl[] = [];
  const entities: CidocEntityDecl[] = [];
  const timespans: CidocTimespanDecl[] = [];
  const triples: CidocTripleDecl[] = [];

  let pos = 0;
  const peek = (): RawToken | undefined => toks[pos];
  const next = (): RawToken | undefined => toks[pos++];

  while (pos < toks.length) {
    const kw = peek();
    if (!kw) break;

    if (kw.kind === "ident" && kw.text === "prefix") {
      const start = kw.start;
      next();
      let prefix = "";
      if (peek()?.kind === "ident") {
        prefix = next()!.text;
      }
      if (peek()?.text === ":") next();
      const iriTok = peek()?.kind === "iriref" ? next() : undefined;
      const semi = peek()?.text === ";" ? next() : undefined;
      if (iriTok) {
        prefixes.push({
          prefix,
          iri: unangleIri(iriTok.text),
          span: { startOffset: start, endOffset: semi?.end ?? iriTok.end },
        });
      }
      continue;
    }

    if (kw.kind === "ident" && kw.text === "entity") {
      const start = kw.start;
      next();
      const idTok = next();
      if (!idTok) break;
      if (peek()?.text === ":") next();
      const classTok = next();
      if (!classTok) break;

      const properties: CidocEntityProperty[] = [];
      let label: string | undefined;
      let timespan: string | undefined;
      let timespanIsLiteral: boolean | undefined;
      let timespanSpan: SourceSpan | undefined;
      let note: string | undefined;
      let endOffset = classTok.end;

      if (peek()?.text === "{") {
        next();
        while (pos < toks.length && peek()?.text !== "}") {
          const propKeyTok = next();
          if (!propKeyTok) break;
          if (peek()?.text === ":") next();
          const propValTok = next();
          if (!propValTok) break;
          if (peek()?.text === ";") next();
          const isLiteral = propValTok.kind === "string";
          const value = isLiteral ? unquoteString(propValTok.text) : propValTok.text;
          const keySpan = { startOffset: propKeyTok.start, endOffset: propKeyTok.end };
          const valueSpan = { startOffset: propValTok.start, endOffset: propValTok.end };
          properties.push({ key: propKeyTok.text, value, isLiteral, keySpan, valueSpan });
          if (propKeyTok.text === "label") label = value;
          else if (propKeyTok.text === "timespan") {
            timespan = value;
            timespanIsLiteral = isLiteral;
            timespanSpan = valueSpan;
          } else if (propKeyTok.text === "note") {
            note = value;
          }
        }
        const closeTok = peek()?.text === "}" ? next() : undefined;
        endOffset = closeTok?.end ?? endOffset;
      } else if (peek()?.text === ";") {
        endOffset = next()!.end;
      }

      entities.push({
        id: idTok.text,
        className: classTok.text,
        label,
        timespan,
        timespanIsLiteral,
        timespanSpan,
        note,
        properties,
        span: { startOffset: start, endOffset },
        idSpan: { startOffset: idTok.start, endOffset: idTok.end },
        classSpan: { startOffset: classTok.start, endOffset: classTok.end },
      });
      continue;
    }

    if (kw.kind === "ident" && kw.text === "timespan") {
      const start = kw.start;
      next();
      const idTok = next();
      if (!idTok) break;
      if (peek()?.kind === "ident" && peek()?.text === "edtf") next();
      const strTok = peek()?.kind === "string" ? next() : undefined;
      const semi = peek()?.text === ";" ? next() : undefined;
      if (strTok) {
        timespans.push({
          id: idTok.text,
          edtf: unquoteString(strTok.text),
          span: { startOffset: start, endOffset: semi?.end ?? strTok.end },
          idSpan: { startOffset: idTok.start, endOffset: idTok.end },
          edtfSpan: { startOffset: strTok.start, endOffset: strTok.end },
        });
      }
      continue;
    }

    if (kw.kind === "ident" && kw.text === "triple") {
      const start = kw.start;
      next();
      const subjTok = next();
      const predTok = next();
      const objTok = next();
      if (!subjTok || !predTok || !objTok) break;
      const semi = peek()?.text === ";" ? next() : undefined;
      let objectKind: CidocTripleDecl["objectKind"] = "ref";
      let objectVal = objTok.text;
      if (objTok.kind === "string") {
        objectKind = "literal";
        objectVal = unquoteString(objTok.text);
      } else if (objTok.kind === "number") {
        objectKind = "number";
      } else if (objTok.kind === "iriref") {
        objectKind = "iri";
      }
      triples.push({
        subject: subjTok.text,
        predicate: predTok.text,
        object: objectVal,
        objectKind,
        span: { startOffset: start, endOffset: semi?.end ?? objTok.end },
        subjectSpan: { startOffset: subjTok.start, endOffset: subjTok.end },
        predicateSpan: { startOffset: predTok.start, endOffset: predTok.end },
        objectSpan: { startOffset: objTok.start, endOffset: objTok.end },
      });
      continue;
    }

    next();
  }

  return { prefixes, entities, timespans, triples };
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return isLeap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function dateKey(year: number, month: number, day: number): number {
  return year * 10000 + month * 100 + day;
}

function parseEdtfBound(raw: string, bound: "start" | "end"): number | null {
  const cleaned = raw.trim().replace(/[?~%]+$/g, "");
  if (!cleaned || cleaned === "..") {
    return bound === "start" ? -9999990101 : 9999991231;
  }

  // Support EDTF unspecified digits like "15XX" or "150X"
  const unspecMatch = /^(-?[0-9X]+)$/.exec(cleaned);
  if (unspecMatch) {
    const body = unspecMatch[1]!;
    if (body.includes("X")) {
      const isNeg = body.startsWith("-");
      const digits = isNeg ? body.slice(1) : body;
      if (!/^[0-9X]{4}$/.test(digits)) return null;
      const expanded = digits.replace(/X/g, bound === "start" ? (isNeg ? "9" : "0") : isNeg ? "0" : "9");
      const y = (isNeg ? -1 : 1) * Number.parseInt(expanded, 10);
      return bound === "start" ? dateKey(y, 1, 1) : dateKey(y, 12, 31);
    }
  }

  const m = /^(-?\d{1,6})(?:-(\d{2})(?:-(\d{2}))?)?(?:T.*)?$/.exec(cleaned);
  if (!m) return null;

  const year = Number.parseInt(m[1]!, 10);
  if (!Number.isFinite(year)) return null;

  if (!m[2]) {
    return bound === "start" ? dateKey(year, 1, 1) : dateKey(year, 12, 31);
  }
  const month = Number.parseInt(m[2], 10);
  if (month < 1 || month > 12) return null;

  if (!m[3]) {
    return bound === "start" ? dateKey(year, month, 1) : dateKey(year, month, daysInMonth(year, month));
  }
  const day = Number.parseInt(m[3], 10);
  if (day < 1 || day > daysInMonth(year, month)) return null;

  return dateKey(year, month, day);
}

/**
 * Parses an EDTF date or interval (`"1452-04-15"`, `"1503/1519"`, `"15XX"`, `"../1519"`)
 * into a comparable numeric `[startKey, endKey]` interval, or `null` if malformed.
 */
export function parseEdtfInterval(edtf: string): EdtfInterval | null {
  const trimmed = edtf.trim();
  if (!trimmed) return null;

  const parts = trimmed.split("/");
  if (parts.length > 2) return null;

  if (parts.length === 1) {
    const startKey = parseEdtfBound(parts[0]!, "start");
    const endKey = parseEdtfBound(parts[0]!, "end");
    if (startKey === null || endKey === null || startKey > endKey) return null;
    return { startKey, endKey, raw: trimmed };
  }

  const leftRaw = parts[0]!.trim();
  const rightRaw = parts[1]!.trim();
  if ((!leftRaw || leftRaw === "..") && (!rightRaw || rightRaw === "..")) return null;

  const startKey = parseEdtfBound(leftRaw || "..", "start");
  const endKey = parseEdtfBound(rightRaw || "..", "end");
  if (startKey === null || endKey === null || startKey > endKey) return null;

  return { startKey, endKey, raw: trimmed };
}
