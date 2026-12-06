// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers, typed OntoLex-Lemon / TEI Lex-0 AST, and pure-TS parser for `@modelscript/ontolex`.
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

export interface OntolexPropertyValue {
  readonly kind: "string" | "iri" | "qname" | "id";
  readonly value: string;
  readonly lang?: string | undefined;
  readonly langSpan?: SourceSpan | undefined;
  readonly span: SourceSpan;
}

export interface OntolexProperty {
  readonly key: string;
  readonly keySpan: SourceSpan;
  readonly value: OntolexPropertyValue;
  readonly span: SourceSpan;
}

export interface OntolexPrefixDecl {
  readonly prefix: string;
  readonly iri: string;
  readonly prefixSpan: SourceSpan;
  readonly span: SourceSpan;
}

export interface OntolexFormDecl {
  readonly id?: string | undefined;
  readonly idSpan?: SourceSpan | undefined;
  readonly writtenRep: string;
  readonly lang?: string | undefined;
  readonly langSpan?: SourceSpan | undefined;
  readonly properties: readonly OntolexProperty[];
  readonly span: SourceSpan;
}

export interface OntolexSenseDecl {
  readonly id: string;
  readonly idSpan: SourceSpan;
  readonly evokes?: string | undefined;
  readonly definition?: string | undefined;
  readonly reference?: string | undefined;
  readonly properties: readonly OntolexProperty[];
  readonly span: SourceSpan;
}

export interface OntolexEntryDecl {
  readonly id: string;
  readonly idSpan: SourceSpan;
  readonly lexiconId?: string | undefined;
  readonly lexiconSpan?: SourceSpan | undefined;
  readonly pos?: string | undefined;
  readonly canonical?:
    | {
        readonly writtenRep: string;
        readonly lang?: string | undefined;
        readonly langSpan?: SourceSpan | undefined;
        readonly span: SourceSpan;
      }
    | undefined;
  readonly forms: readonly OntolexFormDecl[];
  readonly senses: readonly OntolexSenseDecl[];
  readonly properties: readonly OntolexProperty[];
  readonly span: SourceSpan;
}

export interface OntolexLexiconDecl {
  readonly id: string;
  readonly idSpan: SourceSpan;
  readonly language?: string | undefined;
  readonly languageSpan?: SourceSpan | undefined;
  readonly properties: readonly OntolexProperty[];
  readonly entries: readonly OntolexEntryDecl[];
  readonly span: SourceSpan;
}

export interface OntolexDocument {
  readonly prefixes: readonly OntolexPrefixDecl[];
  readonly lexicons: readonly OntolexLexiconDecl[];
  readonly entries: readonly OntolexEntryDecl[];
  readonly parseErrors: readonly { message: string; startOffset: number; endOffset: number }[];
  readonly span: SourceSpan;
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

export function spanOf(node: GenericSyntaxNode): SourceSpan {
  return {
    startOffset: node.startOffset ?? node.startIndex ?? 0,
    endOffset: node.endOffset ?? node.endIndex ?? 0,
  };
}

export function getText(node: GenericSyntaxNode, sourceText?: string): string {
  if (node.text !== undefined) return node.text;
  const { startOffset, endOffset } = spanOf(node);
  if (sourceText !== undefined && endOffset >= startOffset) {
    return sourceText.slice(startOffset, endOffset);
  }
  return getChildren(node)
    .map((c) => getText(c, sourceText))
    .join("");
}

function unquoteString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed
      .slice(1, -1)
      .replace(/\\"/g, '"')
      .replace(/\\n/g, "\n")
      .replace(/\\r/g, "\r")
      .replace(/\\t/g, "\t")
      .replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function stripIri(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function collectCstErrors(
  node: GenericSyntaxNode,
  sourceText: string | undefined,
  errors: { message: string; startOffset: number; endOffset: number }[],
): void {
  if (node.type === "ERROR" || node.isError) {
    const span = spanOf(node);
    errors.push({
      message: getText(node, sourceText).trim().slice(0, 32) || "unexpected token",
      startOffset: span.startOffset,
      endOffset: span.endOffset,
    });
    return;
  }
  for (const child of getChildren(node)) {
    collectCstErrors(child, sourceText, errors);
  }
}

function parseCstPropertyValue(node: GenericSyntaxNode, sourceText?: string): OntolexPropertyValue {
  const children = getChildren(node);
  const langStr = children.find((c) => c.type === "LangString") ?? (node.type === "LangString" ? node : undefined);
  if (langStr) {
    const lc = getChildren(langStr);
    const strNode = lc.find((c) => c.type === "StringLiteral");
    const tagNode = lc.find((c) => c.type === "LangTag");
    return {
      kind: "string",
      value: strNode ? unquoteString(getText(strNode, sourceText)) : "",
      lang: tagNode ? getText(tagNode, sourceText).trim().slice(1) : undefined,
      langSpan: tagNode ? spanOf(tagNode) : undefined,
      span: spanOf(langStr),
    };
  }
  const iriNode = children.find((c) => c.type === "IriRef");
  if (iriNode) {
    return {
      kind: "iri",
      value: stripIri(getText(iriNode, sourceText)),
      span: spanOf(iriNode),
    };
  }
  const qnameNode = children.find((c) => c.type === "QualifiedName");
  if (qnameNode) {
    return {
      kind: "qname",
      value: getText(qnameNode, sourceText).trim(),
      span: spanOf(qnameNode),
    };
  }
  const idNode = children.find((c) => c.type === "Identifier");
  if (idNode) {
    return {
      kind: "id",
      value: getText(idNode, sourceText).trim(),
      span: spanOf(idNode),
    };
  }
  return {
    kind: "id",
    value: getText(node, sourceText).trim(),
    span: spanOf(node),
  };
}

function parseCstProperty(node: GenericSyntaxNode, sourceText?: string): OntolexProperty | null {
  const children = getChildren(node);
  const keyNode = children.find((c) => c.type === "PropertyKey") ?? children[0];
  const valNode = children.find((c) => c.type === "PropertyValue");
  if (!keyNode || !valNode) return null;
  return {
    key: getText(keyNode, sourceText).trim(),
    keySpan: spanOf(keyNode),
    value: parseCstPropertyValue(valNode, sourceText),
    span: spanOf(node),
  };
}

function parseCstForm(node: GenericSyntaxNode, sourceText?: string): OntolexFormDecl {
  const children = getChildren(node);
  const idNode = children.find((c) => c.type === "Identifier");
  const langStr = children.find((c) => c.type === "LangString");
  const blockNode = children.find((c) => c.type === "FormBlock");
  const properties: OntolexProperty[] = [];
  if (blockNode) {
    for (const c of getChildren(blockNode)) {
      if (c.type === "PropertyDecl") {
        const p = parseCstProperty(c, sourceText);
        if (p) properties.push(p);
      }
    }
  }
  const repVal = langStr
    ? parseCstPropertyValue(langStr, sourceText)
    : { kind: "string" as const, value: "", span: spanOf(node) };

  return {
    id: idNode ? getText(idNode, sourceText).trim() : undefined,
    idSpan: idNode ? spanOf(idNode) : undefined,
    writtenRep: repVal.value,
    lang: repVal.lang,
    langSpan: repVal.langSpan,
    properties,
    span: spanOf(node),
  };
}

function parseCstSense(node: GenericSyntaxNode, sourceText?: string): OntolexSenseDecl {
  const children = getChildren(node);
  const idNode = children.find((c) => c.type === "Identifier");
  const properties: OntolexProperty[] = [];
  let evokes: string | undefined;
  let definition: string | undefined;
  let reference: string | undefined;

  for (const c of children) {
    if (c.type !== "PropertyDecl") continue;
    const prop = parseCstProperty(c, sourceText);
    if (!prop) continue;
    properties.push(prop);
    if (prop.key === "evokes") evokes = prop.value.value;
    else if (prop.key === "definition") definition = prop.value.value;
    else if (prop.key === "reference") reference = prop.value.value;
  }

  return {
    id: idNode ? getText(idNode, sourceText).trim() : "",
    idSpan: idNode ? spanOf(idNode) : spanOf(node),
    evokes,
    definition,
    reference,
    properties,
    span: spanOf(node),
  };
}

function parseCstEntry(node: GenericSyntaxNode, sourceText?: string, defaultLexiconId?: string): OntolexEntryDecl {
  const children = getChildren(node);
  const idNode = children.find((c) => c.type === "Identifier");
  const forms: OntolexFormDecl[] = [];
  const senses: OntolexSenseDecl[] = [];
  const properties: OntolexProperty[] = [];

  let lexiconId = defaultLexiconId;
  let lexiconSpan: SourceSpan | undefined;
  let pos: string | undefined;
  let canonical: OntolexEntryDecl["canonical"];

  const handleMember = (m: GenericSyntaxNode): void => {
    if (m.type === "EntryMember") {
      for (const inner of getChildren(m)) handleMember(inner);
      return;
    }
    if (m.type === "FormDecl") {
      forms.push(parseCstForm(m, sourceText));
      return;
    }
    if (m.type === "SenseDecl") {
      senses.push(parseCstSense(m, sourceText));
      return;
    }
    if (m.type === "PropertyDecl") {
      const prop = parseCstProperty(m, sourceText);
      if (!prop) return;
      properties.push(prop);
      if (prop.key === "lexicon") {
        lexiconId = prop.value.value;
        lexiconSpan = prop.value.span;
      } else if (prop.key === "pos") {
        pos = prop.value.value;
      } else if (prop.key === "canonical") {
        canonical = {
          writtenRep: prop.value.value,
          lang: prop.value.lang,
          langSpan: prop.value.langSpan,
          span: prop.value.span,
        };
      }
    }
  };

  for (const child of children) {
    handleMember(child);
  }

  return {
    id: idNode ? getText(idNode, sourceText).trim() : "",
    idSpan: idNode ? spanOf(idNode) : spanOf(node),
    lexiconId,
    lexiconSpan,
    pos,
    canonical,
    forms,
    senses,
    properties,
    span: spanOf(node),
  };
}

/**
 * Lowers a `@modelscript/ontolex` WASM GLR CST into a typed `OntolexDocument`.
 */
export function cstToOntolexDocument(rootNode: GenericSyntaxNode, sourceText?: string): OntolexDocument {
  const parseErrors: { message: string; startOffset: number; endOffset: number }[] = [];
  collectCstErrors(rootNode, sourceText, parseErrors);

  const prefixes: OntolexPrefixDecl[] = [];
  const lexicons: OntolexLexiconDecl[] = [];
  const entries: OntolexEntryDecl[] = [];

  const visitTop = (node: GenericSyntaxNode): void => {
    if (node.type === "PrefixDecl") {
      const children = getChildren(node);
      const idNode = children.find((c) => c.type === "Identifier");
      const iriNode = children.find((c) => c.type === "IriRef");
      if (idNode && iriNode) {
        prefixes.push({
          prefix: getText(idNode, sourceText).trim(),
          iri: stripIri(getText(iriNode, sourceText)),
          prefixSpan: spanOf(idNode),
          span: spanOf(node),
        });
      }
      return;
    }
    if (node.type === "LexiconDecl") {
      const children = getChildren(node);
      const idNode = children.find((c) => c.type === "Identifier");
      const lexId = idNode ? getText(idNode, sourceText).trim() : "";
      const lexProperties: OntolexProperty[] = [];
      const nestedEntries: OntolexEntryDecl[] = [];
      let language: string | undefined;
      let languageSpan: SourceSpan | undefined;

      const handleLexMember = (m: GenericSyntaxNode): void => {
        if (m.type === "LexiconMember") {
          for (const inner of getChildren(m)) handleLexMember(inner);
          return;
        }
        if (m.type === "EntryDecl") {
          const ent = parseCstEntry(m, sourceText, lexId);
          nestedEntries.push(ent);
          entries.push(ent);
          return;
        }
        if (m.type === "PropertyDecl") {
          const prop = parseCstProperty(m, sourceText);
          if (!prop) return;
          lexProperties.push(prop);
          if (prop.key === "language") {
            language = prop.value.value;
            languageSpan = prop.value.span;
          }
        }
      };

      for (const c of children) handleLexMember(c);

      lexicons.push({
        id: lexId,
        idSpan: idNode ? spanOf(idNode) : spanOf(node),
        language,
        languageSpan,
        properties: lexProperties,
        entries: nestedEntries,
        span: spanOf(node),
      });
      return;
    }
    if (node.type === "EntryDecl") {
      entries.push(parseCstEntry(node, sourceText));
      return;
    }
    for (const c of getChildren(node)) {
      visitTop(c);
    }
  };

  visitTop(rootNode);

  return {
    prefixes,
    lexicons,
    entries,
    parseErrors,
    span: spanOf(rootNode),
  };
}

interface Token {
  kind: "str" | "lang" | "iri" | "qname" | "id" | "sym";
  value: string;
  start: number;
  end: number;
}

function tokenizeOntolex(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if (ch === "#" || (ch === "/" && source[i + 1] === "/")) {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === '"') {
      const start = i;
      i++;
      while (i < source.length) {
        if (source[i] === "\\" && i + 1 < source.length) {
          i += 2;
          continue;
        }
        if (source[i] === '"') {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: "str", value: source.slice(start, i), start, end: i });
      continue;
    }
    if (ch === "@") {
      const m = /^@[A-Za-z0-9_-]+/.exec(source.slice(i));
      if (m) {
        tokens.push({ kind: "lang", value: m[0], start: i, end: i + m[0].length });
        i += m[0].length;
        continue;
      }
    }
    if (ch === "<") {
      const m = /^<[^<>"{}|^`\\\s]*>/.exec(source.slice(i));
      if (m) {
        tokens.push({ kind: "iri", value: m[0], start: i, end: i + m[0].length });
        i += m[0].length;
        continue;
      }
    }
    const qm = /^[A-Za-z_][A-Za-z0-9_-]*:[A-Za-z0-9_.-]+/.exec(source.slice(i));
    if (qm) {
      tokens.push({ kind: "qname", value: qm[0], start: i, end: i + qm[0].length });
      i += qm[0].length;
      continue;
    }
    const idm = /^[A-Za-z_][A-Za-z0-9_-]*/.exec(source.slice(i));
    if (idm) {
      tokens.push({ kind: "id", value: idm[0], start: i, end: i + idm[0].length });
      i += idm[0].length;
      continue;
    }
    tokens.push({ kind: "sym", value: ch, start: i, end: i + 1 });
    i++;
  }
  return tokens;
}

/**
 * Pure TypeScript parser for OntoLex-Lemon / TEI Lex-0 DSL files.
 */
export function parseOntolexSource(source: string): OntolexDocument {
  const tokens = tokenizeOntolex(source);
  const parseErrors: { message: string; startOffset: number; endOffset: number }[] = [];
  let pos = 0;

  const peek = (offset = 0): Token | undefined => tokens[pos + offset];
  const next = (): Token | undefined => tokens[pos++];

  const prefixes: OntolexPrefixDecl[] = [];
  const lexicons: OntolexLexiconDecl[] = [];
  const entries: OntolexEntryDecl[] = [];

  const parseValue = (): OntolexPropertyValue | null => {
    const t = peek();
    if (!t) return null;
    if (t.kind === "str") {
      pos++;
      let lang: string | undefined;
      let langSpan: SourceSpan | undefined;
      let end = t.end;
      if (peek()?.kind === "lang") {
        const lt = next()!;
        lang = lt.value.slice(1);
        langSpan = { startOffset: lt.start, endOffset: lt.end };
        end = lt.end;
      }
      return {
        kind: "string",
        value: unquoteString(t.value),
        lang,
        langSpan,
        span: { startOffset: t.start, endOffset: end },
      };
    }
    if (t.kind === "iri") {
      pos++;
      return { kind: "iri", value: stripIri(t.value), span: { startOffset: t.start, endOffset: t.end } };
    }
    if (t.kind === "qname") {
      pos++;
      return { kind: "qname", value: t.value, span: { startOffset: t.start, endOffset: t.end } };
    }
    if (t.kind === "id") {
      pos++;
      return { kind: "id", value: t.value, span: { startOffset: t.start, endOffset: t.end } };
    }
    return null;
  };

  const parseProperty = (): OntolexProperty | null => {
    const keyTok = next();
    if (!keyTok) return null;
    if (peek()?.value !== ":") {
      parseErrors.push({
        message: `expected ':' after '${keyTok.value}'`,
        startOffset: keyTok.start,
        endOffset: keyTok.end,
      });
      return null;
    }
    pos++;
    const val = parseValue();
    if (!val) {
      const cur = peek();
      parseErrors.push({
        message: cur ? cur.value : "expected property value",
        startOffset: cur?.start ?? keyTok.start,
        endOffset: cur?.end ?? keyTok.end,
      });
      return null;
    }
    let endOffset = val.span.endOffset;
    if (peek()?.value === ";") {
      endOffset = next()!.end;
    } else {
      const cur = peek();
      parseErrors.push({
        message: cur ? cur.value : "expected ';'",
        startOffset: cur?.start ?? val.span.endOffset,
        endOffset: cur?.end ?? val.span.endOffset,
      });
    }
    return {
      key: keyTok.value,
      keySpan: { startOffset: keyTok.start, endOffset: keyTok.end },
      value: val,
      span: { startOffset: keyTok.start, endOffset },
    };
  };

  const parseForm = (): OntolexFormDecl | null => {
    const kw = next()!;
    let id: string | undefined;
    let idSpan: SourceSpan | undefined;
    if (peek()?.kind === "id") {
      const idTok = next()!;
      id = idTok.value;
      idSpan = { startOffset: idTok.start, endOffset: idTok.end };
    }
    const val = parseValue();
    if (!val || val.kind !== "string") {
      const cur = peek();
      parseErrors.push({
        message: cur ? cur.value : "expected form written representation string",
        startOffset: cur?.start ?? kw.start,
        endOffset: cur?.end ?? kw.end,
      });
      return null;
    }
    const properties: OntolexProperty[] = [];
    let endOffset = val.span.endOffset;
    if (peek()?.value === "{") {
      pos++;
      while (pos < tokens.length && peek()?.value !== "}") {
        const p = parseProperty();
        if (p) properties.push(p);
        else pos++;
      }
      if (peek()?.value === "}") {
        endOffset = next()!.end;
      }
    } else if (peek()?.value === ";") {
      endOffset = next()!.end;
    } else {
      parseErrors.push({
        message: peek()?.value ?? "expected ';' or '{'",
        startOffset: val.span.endOffset,
        endOffset: val.span.endOffset,
      });
    }
    return {
      id,
      idSpan,
      writtenRep: val.value,
      lang: val.lang,
      langSpan: val.langSpan,
      properties,
      span: { startOffset: kw.start, endOffset },
    };
  };

  const parseSense = (): OntolexSenseDecl | null => {
    const kw = next()!;
    const idTok = peek();
    if (!idTok || idTok.kind !== "id") {
      parseErrors.push({ message: "expected sense identifier", startOffset: kw.start, endOffset: kw.end });
      return null;
    }
    pos++;
    if (peek()?.value !== "{") {
      parseErrors.push({ message: "expected '{'", startOffset: idTok.start, endOffset: idTok.end });
      return null;
    }
    pos++;
    const properties: OntolexProperty[] = [];
    let evokes: string | undefined;
    let definition: string | undefined;
    let reference: string | undefined;
    while (pos < tokens.length && peek()?.value !== "}") {
      const prop = parseProperty();
      if (prop) {
        properties.push(prop);
        if (prop.key === "evokes") evokes = prop.value.value;
        else if (prop.key === "definition") definition = prop.value.value;
        else if (prop.key === "reference") reference = prop.value.value;
      } else {
        pos++;
      }
    }
    const closeTok = peek()?.value === "}" ? next() : undefined;
    const endOffset = closeTok?.end ?? peek(-1)?.end ?? idTok.end;
    if (!closeTok) {
      parseErrors.push({ message: "unclosed sense block", startOffset: kw.start, endOffset });
    }
    return {
      id: idTok.value,
      idSpan: { startOffset: idTok.start, endOffset: idTok.end },
      evokes,
      definition,
      reference,
      properties,
      span: { startOffset: kw.start, endOffset },
    };
  };

  const parseEntry = (defaultLexiconId?: string): OntolexEntryDecl | null => {
    const kw = next()!;
    const idTok = peek();
    if (!idTok || idTok.kind !== "id") {
      parseErrors.push({ message: "expected entry identifier", startOffset: kw.start, endOffset: kw.end });
      return null;
    }
    pos++;
    if (peek()?.value !== "{") {
      parseErrors.push({ message: "expected '{'", startOffset: idTok.start, endOffset: idTok.end });
      return null;
    }
    pos++;

    const forms: OntolexFormDecl[] = [];
    const senses: OntolexSenseDecl[] = [];
    const properties: OntolexProperty[] = [];
    let lexiconId = defaultLexiconId;
    let lexiconSpan: SourceSpan | undefined;
    let posTag: string | undefined;
    let canonical: OntolexEntryDecl["canonical"];

    while (pos < tokens.length && peek()?.value !== "}") {
      const cur = peek()!;
      if (cur.kind === "id" && cur.value === "form") {
        const f = parseForm();
        if (f) forms.push(f);
      } else if (cur.kind === "id" && cur.value === "sense") {
        const s = parseSense();
        if (s) senses.push(s);
      } else if (cur.kind === "id") {
        const prop = parseProperty();
        if (prop) {
          properties.push(prop);
          if (prop.key === "lexicon") {
            lexiconId = prop.value.value;
            lexiconSpan = prop.value.span;
          } else if (prop.key === "pos") {
            posTag = prop.value.value;
          } else if (prop.key === "canonical") {
            canonical = {
              writtenRep: prop.value.value,
              lang: prop.value.lang,
              langSpan: prop.value.langSpan,
              span: prop.value.span,
            };
          }
        }
      } else {
        parseErrors.push({ message: cur.value, startOffset: cur.start, endOffset: cur.end });
        pos++;
      }
    }

    const closeTok = peek()?.value === "}" ? next() : undefined;
    const endOffset = closeTok?.end ?? peek(-1)?.end ?? idTok.end;
    if (!closeTok) {
      parseErrors.push({ message: "unclosed entry block", startOffset: kw.start, endOffset });
    }

    return {
      id: idTok.value,
      idSpan: { startOffset: idTok.start, endOffset: idTok.end },
      lexiconId,
      lexiconSpan,
      pos: posTag,
      canonical,
      forms,
      senses,
      properties,
      span: { startOffset: kw.start, endOffset },
    };
  };

  while (pos < tokens.length) {
    const cur = peek()!;
    if (cur.kind === "id" && cur.value === "prefix") {
      const kw = next()!;
      const pfx = peek();
      if (!pfx || pfx.kind !== "id" || peek(1)?.value !== ":" || peek(2)?.kind !== "iri") {
        parseErrors.push({ message: "invalid prefix declaration", startOffset: kw.start, endOffset: kw.end });
        continue;
      }
      pos++;
      pos++;
      const iriTok = next()!;
      let endOffset = iriTok.end;
      if (peek()?.value === ";") {
        endOffset = next()!.end;
      }
      prefixes.push({
        prefix: pfx.value,
        iri: stripIri(iriTok.value),
        prefixSpan: { startOffset: pfx.start, endOffset: pfx.end },
        span: { startOffset: kw.start, endOffset },
      });
    } else if (cur.kind === "id" && cur.value === "lexicon") {
      const kw = next()!;
      const idTok = peek();
      if (!idTok || idTok.kind !== "id" || peek(1)?.value !== "{") {
        parseErrors.push({ message: "invalid lexicon declaration", startOffset: kw.start, endOffset: kw.end });
        continue;
      }
      pos += 2;
      const lexProps: OntolexProperty[] = [];
      const nestedEntries: OntolexEntryDecl[] = [];
      let language: string | undefined;
      let languageSpan: SourceSpan | undefined;

      while (pos < tokens.length && peek()?.value !== "}") {
        const inner = peek()!;
        if (inner.kind === "id" && inner.value === "entry") {
          const ent = parseEntry(idTok.value);
          if (ent) {
            nestedEntries.push(ent);
            entries.push(ent);
          }
        } else if (inner.kind === "id") {
          const prop = parseProperty();
          if (prop) {
            lexProps.push(prop);
            if (prop.key === "language") {
              language = prop.value.value;
              languageSpan = prop.value.span;
            }
          }
        } else {
          parseErrors.push({ message: inner.value, startOffset: inner.start, endOffset: inner.end });
          pos++;
        }
      }
      const closeTok = peek()?.value === "}" ? next() : undefined;
      const endOffset = closeTok?.end ?? peek(-1)?.end ?? idTok.end;
      if (!closeTok) {
        parseErrors.push({ message: "unclosed lexicon block", startOffset: kw.start, endOffset });
      }
      lexicons.push({
        id: idTok.value,
        idSpan: { startOffset: idTok.start, endOffset: idTok.end },
        language,
        languageSpan,
        properties: lexProps,
        entries: nestedEntries,
        span: { startOffset: kw.start, endOffset },
      });
    } else if (cur.kind === "id" && cur.value === "entry") {
      const ent = parseEntry();
      if (ent) entries.push(ent);
    } else {
      parseErrors.push({ message: cur.value, startOffset: cur.start, endOffset: cur.end });
      pos++;
    }
  }

  return {
    prefixes,
    lexicons,
    entries,
    parseErrors,
    span: { startOffset: 0, endOffset: source.length },
  };
}
