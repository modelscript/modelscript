// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers, typed CQP query AST, and pure-TS CQP parser for `@modelscript/cqp`.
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

export type CqpBoolNode =
  | {
      readonly kind: "or";
      readonly items: readonly CqpBoolNode[];
      readonly span: SourceSpan;
    }
  | {
      readonly kind: "and";
      readonly items: readonly CqpBoolNode[];
      readonly span: SourceSpan;
    }
  | {
      readonly kind: "not";
      readonly inner: CqpBoolNode;
      readonly span: SourceSpan;
    }
  | {
      readonly kind: "attr";
      readonly attr: string;
      readonly op: "=" | "!=";
      readonly pattern: string;
      readonly flags: string;
      readonly patternSpan: SourceSpan;
      readonly span: SourceSpan;
    };

export interface CqpQuantifier {
  readonly min: number;
  readonly max: number | null; // null represents unbounded (Infinity)
  readonly raw: string;
  readonly span: SourceSpan;
}

export type CqpAtomNode =
  | {
      readonly kind: "token";
      readonly expr: CqpBoolNode | null;
      readonly span: SourceSpan;
    }
  | {
      readonly kind: "group";
      readonly branches: readonly CqpSequenceNode[];
      readonly span: SourceSpan;
    }
  | {
      readonly kind: "word";
      readonly pattern: string;
      readonly span: SourceSpan;
    }
  | {
      readonly kind: "capture";
      readonly label: string;
      readonly target: CqpAtomNode;
      readonly span: SourceSpan;
    };

export interface CqpQuantifiedItem {
  readonly atom: CqpAtomNode;
  readonly quantifier?: CqpQuantifier | undefined;
  readonly span: SourceSpan;
}

export interface CqpSequenceNode {
  readonly items: readonly CqpQuantifiedItem[];
  readonly span: SourceSpan;
}

export interface CqpWithinClause {
  readonly count?: number | undefined;
  readonly tag: string;
  readonly tagSpan: SourceSpan;
  readonly span: SourceSpan;
}

export interface CqpQueryAst {
  readonly branches: readonly CqpSequenceNode[];
  readonly within?: CqpWithinClause | undefined;
  readonly span: SourceSpan;
}

export interface CqpDocumentModel {
  readonly queries: readonly CqpQueryAst[];
  readonly parseErrors: readonly { message: string; startOffset: number; endOffset: number }[];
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

function unquoteCqpString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length < 2) return trimmed;
  const quote = trimmed[0];
  if ((quote !== '"' && quote !== "'") || trimmed[trimmed.length - 1] !== quote) {
    return trimmed;
  }
  const inner = trimmed.slice(1, -1);
  // Only unescape escaped quote or backslash-escaped quote while preserving regex escapes like \d, \w, \.
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]!;
    if (ch === "\\" && i + 1 < inner.length && inner[i + 1] === quote) {
      out += quote;
      i++;
    } else {
      out += ch;
    }
  }
  return out;
}

function collectNodesOfType(
  node: GenericSyntaxNode,
  targetType: string,
  stopTypes: ReadonlySet<string>,
): GenericSyntaxNode[] {
  if (node.type === targetType) return [node];
  if (stopTypes.has(node.type)) return [];
  const out: GenericSyntaxNode[] = [];
  for (const c of getChildren(node)) {
    out.push(...collectNodesOfType(c, targetType, stopTypes));
  }
  return out;
}

const STATEMENT_BOUNDARY = new Set(["QueryStatement"]);
const SEQ_BOUNDARY = new Set(["QuerySequence"]);
const ITEM_BOUNDARY = new Set(["QuantifiedItem"]);
const BOOL_BOUNDARY = new Set(["OrExpr", "AndExpr", "NotExpr", "PrimaryExpr", "AttrConstraint"]);

function lowerBoolNode(node: GenericSyntaxNode, sourceText?: string): CqpBoolNode | null {
  switch (node.type) {
    case "BoolExpr": {
      for (const c of getChildren(node)) {
        const res = lowerBoolNode(c, sourceText);
        if (res) return res;
      }
      return null;
    }
    case "OrExpr": {
      const andNodes = collectNodesOfType(node, "AndExpr", new Set(["AndExpr"]));
      const items = andNodes.map((n) => lowerBoolNode(n, sourceText)).filter((x): x is CqpBoolNode => x !== null);
      if (items.length === 0) return null;
      if (items.length === 1) return items[0]!;
      return { kind: "or", items, span: spanOf(node) };
    }
    case "AndExpr": {
      const notNodes = collectNodesOfType(node, "NotExpr", new Set(["NotExpr"]));
      const items = notNodes.map((n) => lowerBoolNode(n, sourceText)).filter((x): x is CqpBoolNode => x !== null);
      if (items.length === 0) return null;
      if (items.length === 1) return items[0]!;
      return { kind: "and", items, span: spanOf(node) };
    }
    case "NotExpr": {
      const children = getChildren(node);
      const hasBang = children.some((c) => getText(c, sourceText).trim() === "!");
      const innerNot = children.find((c) => c.type === "NotExpr");
      const primary = children.find((c) => c.type === "PrimaryExpr");
      if (hasBang && innerNot) {
        const inner = lowerBoolNode(innerNot, sourceText);
        if (!inner) return null;
        return { kind: "not", inner, span: spanOf(node) };
      }
      if (primary) return lowerBoolNode(primary, sourceText);
      for (const c of children) {
        const res = lowerBoolNode(c, sourceText);
        if (res) return res;
      }
      return null;
    }
    case "PrimaryExpr": {
      const children = getChildren(node);
      const attrNode = children.find((c) => c.type === "AttrConstraint");
      if (attrNode) return lowerBoolNode(attrNode, sourceText);
      const boolNode = children.find((c) => c.type === "BoolExpr");
      if (boolNode) return lowerBoolNode(boolNode, sourceText);
      for (const c of children) {
        if (!BOOL_BOUNDARY.has(c.type)) continue;
        const res = lowerBoolNode(c, sourceText);
        if (res) return res;
      }
      return null;
    }
    case "AttrConstraint": {
      const children = getChildren(node);
      const idNode = children.find((c) => c.type === "Identifier");
      const strNode = children.find((c) => c.type === "StringLiteral");
      const flagsNode = children.find((c) => c.type === "MatchFlags");
      const rawText = getText(node, sourceText);
      const op: "=" | "!=" = rawText.includes("!=") ? "!=" : "=";
      if (!idNode || !strNode) return null;
      return {
        kind: "attr",
        attr: getText(idNode, sourceText).trim(),
        op,
        pattern: unquoteCqpString(getText(strNode, sourceText)),
        flags: flagsNode ? getText(flagsNode, sourceText).trim() : "",
        patternSpan: spanOf(strNode),
        span: spanOf(node),
      };
    }
    default:
      return null;
  }
}

function parseBraceQuantifierText(raw: string, span: SourceSpan): CqpQuantifier | undefined {
  const inner = raw.trim().replace(/^\{/, "").replace(/\}$/, "").trim();
  const commaIdx = inner.indexOf(",");
  if (commaIdx === -1) {
    const n = Number.parseInt(inner, 10);
    if (!Number.isFinite(n)) return undefined;
    return { min: n, max: n, raw: raw.trim(), span };
  }
  const left = inner.slice(0, commaIdx).trim();
  const right = inner.slice(commaIdx + 1).trim();
  const min = left === "" ? 0 : Number.parseInt(left, 10);
  const max = right === "" ? null : Number.parseInt(right, 10);
  if (!Number.isFinite(min) || (max !== null && !Number.isFinite(max))) return undefined;
  return { min, max, raw: raw.trim(), span };
}

function lowerQuantifier(node: GenericSyntaxNode, sourceText?: string): CqpQuantifier | undefined {
  const raw = getText(node, sourceText).trim();
  const span = spanOf(node);
  if (raw === "+") return { min: 1, max: null, raw, span };
  if (raw === "*") return { min: 0, max: null, raw, span };
  if (raw === "?") return { min: 0, max: 1, raw, span };
  if (raw.startsWith("{") && raw.endsWith("}")) {
    return parseBraceQuantifierText(raw, span);
  }
  return undefined;
}

function lowerAtom(node: GenericSyntaxNode, sourceText?: string): CqpAtomNode | null {
  switch (node.type) {
    case "QueryAtom": {
      for (const c of getChildren(node)) {
        const res = lowerAtom(c, sourceText);
        if (res) return res;
      }
      return null;
    }
    case "TokenPattern": {
      const boolNode = getChildren(node).find((c) => c.type === "BoolExpr");
      const expr = boolNode ? lowerBoolNode(boolNode, sourceText) : null;
      return { kind: "token", expr, span: spanOf(node) };
    }
    case "GroupPattern": {
      const bodyNode = getChildren(node).find((c) => c.type === "QueryBody");
      const branches = bodyNode ? lowerQueryBody(bodyNode, sourceText) : [];
      return { kind: "group", branches, span: spanOf(node) };
    }
    case "StringLiteral": {
      return {
        kind: "word",
        pattern: unquoteCqpString(getText(node, sourceText)),
        span: spanOf(node),
      };
    }
    case "NamedCapture": {
      const children = getChildren(node);
      const idNode = children.find((c) => c.type === "Identifier");
      const targetNode = children.find(
        (c) => c.type === "TokenPattern" || c.type === "GroupPattern" || c.type === "StringLiteral",
      );
      if (!idNode || !targetNode) return null;
      const target = lowerAtom(targetNode, sourceText);
      if (!target) return null;
      return {
        kind: "capture",
        label: getText(idNode, sourceText).trim(),
        target,
        span: spanOf(node),
      };
    }
    default:
      return null;
  }
}

function lowerQueryBody(bodyNode: GenericSyntaxNode, sourceText?: string): CqpSequenceNode[] {
  const seqNodes = collectNodesOfType(bodyNode, "QuerySequence", SEQ_BOUNDARY);
  const branches: CqpSequenceNode[] = [];
  for (const seqNode of seqNodes) {
    const itemNodes = collectNodesOfType(seqNode, "QuantifiedItem", ITEM_BOUNDARY);
    const items: CqpQuantifiedItem[] = [];
    for (const itemNode of itemNodes) {
      const children = getChildren(itemNode);
      const atomNode = children.find((c) => c.type === "QueryAtom");
      const quantNode = children.find((c) => c.type === "Quantifier");
      if (!atomNode) continue;
      const atom = lowerAtom(atomNode, sourceText);
      if (!atom) continue;
      items.push({
        atom,
        quantifier: quantNode ? lowerQuantifier(quantNode, sourceText) : undefined,
        span: spanOf(itemNode),
      });
    }
    if (items.length > 0) {
      branches.push({ items, span: spanOf(seqNode) });
    }
  }
  return branches;
}

/**
 * Lowers a parsed `@modelscript/cqp` WASM GLR CST into a structured `CqpDocumentModel`.
 */
export function cstToCqpDocument(rootNode: GenericSyntaxNode, sourceText?: string): CqpDocumentModel {
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];
  const walkErrors = (n: GenericSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      const sp = spanOf(n);
      parseErrors.push({
        message: `CQP syntax error near '${getText(n, sourceText).slice(0, 32)}'.`,
        ...sp,
      });
      return;
    }
    for (const c of getChildren(n)) walkErrors(c);
  };
  walkErrors(rootNode);

  const stmtNodes = collectNodesOfType(rootNode, "QueryStatement", STATEMENT_BOUNDARY);
  const queries: CqpQueryAst[] = [];
  for (const stmt of stmtNodes) {
    const children = getChildren(stmt);
    const bodyNode = children.find((c) => c.type === "QueryBody");
    const withinNode = children.find((c) => c.type === "WithinClause");
    const branches = bodyNode ? lowerQueryBody(bodyNode, sourceText) : [];
    let within: CqpWithinClause | undefined;
    if (withinNode) {
      const wChildren = getChildren(withinNode);
      const countNode = wChildren.find((c) => c.type === "IntLiteral");
      const tagNode = wChildren.find((c) => c.type === "Identifier");
      if (tagNode) {
        const count = countNode ? Number.parseInt(getText(countNode, sourceText), 10) : undefined;
        within = {
          count: count !== undefined && Number.isFinite(count) ? count : undefined,
          tag: getText(tagNode, sourceText).trim(),
          tagSpan: spanOf(tagNode),
          span: spanOf(withinNode),
        };
      }
    }
    queries.push({
      branches,
      within,
      span: spanOf(stmt),
    });
  }

  return { queries, parseErrors };
}

/**
 * Synchronous pure-TS CQP parser producing the same `CqpDocumentModel` with exact character offsets.
 */
export function parseCqpSource(sourceText: string): CqpDocumentModel {
  const len = sourceText.length;
  let pos = 0;

  const skipExtras = (): void => {
    while (pos < len) {
      const ch = sourceText[pos] ?? "";
      if (/[ \t\r\n]/.test(ch)) {
        pos++;
        continue;
      }
      if (ch === "#" || sourceText.startsWith("//", pos)) {
        while (pos < len && sourceText[pos] !== "\n" && sourceText[pos] !== "\r") pos++;
        continue;
      }
      break;
    }
  };

  const readIdentifier = (): { text: string; span: SourceSpan } | null => {
    skipExtras();
    const startOffset = pos;
    if (pos < len && /[A-Za-z_]/.test(sourceText[pos]!)) {
      pos++;
      while (pos < len && /[A-Za-z0-9_-]/.test(sourceText[pos]!)) pos++;
      return { text: sourceText.slice(startOffset, pos), span: { startOffset, endOffset: pos } };
    }
    return null;
  };

  const readInt = (): { value: number; span: SourceSpan } | null => {
    skipExtras();
    const startOffset = pos;
    if (pos < len && /[0-9]/.test(sourceText[pos]!)) {
      while (pos < len && /[0-9]/.test(sourceText[pos]!)) pos++;
      return { value: Number.parseInt(sourceText.slice(startOffset, pos), 10), span: { startOffset, endOffset: pos } };
    }
    return null;
  };

  const readString = (): { value: string; raw: string; span: SourceSpan } => {
    skipExtras();
    const startOffset = pos;
    const quote = sourceText[pos];
    if (quote !== '"' && quote !== "'") {
      throw new SyntaxError(`Expected quoted string literal at offset ${pos}`);
    }
    pos++;
    while (pos < len) {
      const ch = sourceText[pos]!;
      if (ch === "\\") {
        if (pos + 1 >= len) break;
        pos += 2;
        continue;
      }
      if (ch === quote) {
        pos++;
        const raw = sourceText.slice(startOffset, pos);
        return { value: unquoteCqpString(raw), raw, span: { startOffset, endOffset: pos } };
      }
      pos++;
    }
    throw new SyntaxError(`Unterminated string literal at offset ${startOffset}`);
  };

  const peekWord = (): string | null => {
    const saved = pos;
    const id = readIdentifier();
    pos = saved;
    return id ? id.text : null;
  };

  const parsePrimaryExpr = (): CqpBoolNode => {
    skipExtras();
    if (sourceText[pos] === "(") {
      const startOffset = pos;
      pos++;
      const inner = parseOrExpr();
      skipExtras();
      if (sourceText[pos] !== ")") {
        throw new SyntaxError(`Expected ')' at offset ${pos}`);
      }
      pos++;
      return { ...inner, span: { startOffset, endOffset: pos } };
    }
    const startOffset = pos;
    const id = readIdentifier();
    if (!id) {
      throw new SyntaxError(`Expected attribute name at offset ${pos}`);
    }
    skipExtras();
    let op: "=" | "!=";
    if (sourceText.startsWith("!=", pos)) {
      op = "!=";
      pos += 2;
    } else if (sourceText[pos] === "=") {
      op = "=";
      pos += 1;
    } else {
      throw new SyntaxError(`Expected '=' or '!=' after '${id.text}' at offset ${pos}`);
    }
    const str = readString();
    skipExtras();
    let flags = "";
    if (sourceText[pos] === "%") {
      const fStart = pos;
      pos++;
      while (pos < len && /[cdl]/.test(sourceText[pos]!)) pos++;
      if (pos === fStart + 1) {
        throw new SyntaxError(`Expected flag characters (c, d, l) after '%' at offset ${fStart}`);
      }
      flags = sourceText.slice(fStart, pos);
    }
    return {
      kind: "attr",
      attr: id.text,
      op,
      pattern: str.value,
      flags,
      patternSpan: str.span,
      span: { startOffset, endOffset: pos },
    };
  };

  const parseNotExpr = (): CqpBoolNode => {
    skipExtras();
    if (sourceText[pos] === "!") {
      const startOffset = pos;
      pos++;
      const inner = parseNotExpr();
      return { kind: "not", inner, span: { startOffset, endOffset: inner.span.endOffset } };
    }
    return parsePrimaryExpr();
  };

  const parseAndExpr = (): CqpBoolNode => {
    const first = parseNotExpr();
    const items: CqpBoolNode[] = [first];
    while (true) {
      skipExtras();
      if (sourceText[pos] === "&") {
        pos++;
        items.push(parseNotExpr());
      } else {
        break;
      }
    }
    if (items.length === 1) return first;
    return {
      kind: "and",
      items,
      span: { startOffset: first.span.startOffset, endOffset: items[items.length - 1]!.span.endOffset },
    };
  };

  const parseOrExpr = (): CqpBoolNode => {
    const first = parseAndExpr();
    const items: CqpBoolNode[] = [first];
    while (true) {
      skipExtras();
      if (sourceText[pos] === "|") {
        pos++;
        items.push(parseAndExpr());
      } else {
        break;
      }
    }
    if (items.length === 1) return first;
    return {
      kind: "or",
      items,
      span: { startOffset: first.span.startOffset, endOffset: items[items.length - 1]!.span.endOffset },
    };
  };

  const parseQuantifier = (): CqpQuantifier | undefined => {
    skipExtras();
    const startOffset = pos;
    const ch = sourceText[pos];
    if (ch === "+" || ch === "*" || ch === "?") {
      pos++;
      return {
        min: ch === "+" ? 1 : 0,
        max: ch === "?" ? 1 : null,
        raw: ch,
        span: { startOffset, endOffset: pos },
      };
    }
    if (ch === "{") {
      pos++;
      const firstInt = readInt();
      skipExtras();
      let min = 0;
      let max: number | null = null;
      if (firstInt) {
        min = firstInt.value;
        if (sourceText[pos] === ",") {
          pos++;
          const secondInt = readInt();
          max = secondInt ? secondInt.value : null;
        } else {
          max = firstInt.value;
        }
      } else if (sourceText[pos] === ",") {
        pos++;
        const secondInt = readInt();
        if (!secondInt) {
          throw new SyntaxError(`Expected upper bound after ',' in quantifier at offset ${pos}`);
        }
        min = 0;
        max = secondInt.value;
      } else {
        throw new SyntaxError(`Expected integer or ',' in brace quantifier at offset ${pos}`);
      }
      skipExtras();
      if (sourceText[pos] !== "}") {
        throw new SyntaxError(`Expected '}' closing quantifier at offset ${pos}`);
      }
      pos++;
      return {
        min,
        max,
        raw: sourceText.slice(startOffset, pos),
        span: { startOffset, endOffset: pos },
      };
    }
    return undefined;
  };

  const parseAtom = (): CqpAtomNode => {
    skipExtras();
    const startOffset = pos;
    const ch = sourceText[pos];
    if (ch === "[") {
      pos++;
      skipExtras();
      let expr: CqpBoolNode | null = null;
      if (sourceText[pos] !== "]") {
        expr = parseOrExpr();
        skipExtras();
      }
      if (sourceText[pos] !== "]") {
        throw new SyntaxError(`Expected ']' at offset ${pos}`);
      }
      pos++;
      return { kind: "token", expr, span: { startOffset, endOffset: pos } };
    }
    if (ch === "(") {
      pos++;
      const branches = parseQueryBody();
      skipExtras();
      if (sourceText[pos] !== ")") {
        throw new SyntaxError(`Expected ')' at offset ${pos}`);
      }
      pos++;
      return { kind: "group", branches, span: { startOffset, endOffset: pos } };
    }
    if (ch === '"' || ch === "'") {
      const str = readString();
      return { kind: "word", pattern: str.value, span: str.span };
    }
    const id = readIdentifier();
    if (id) {
      skipExtras();
      if (sourceText[pos] !== ":") {
        throw new SyntaxError(`Expected ':' after capture label '${id.text}' at offset ${pos}`);
      }
      pos++;
      const target = parseAtom();
      if (target.kind === "capture") {
        throw new SyntaxError(`Nested capture labels are not allowed at offset ${target.span.startOffset}`);
      }
      return {
        kind: "capture",
        label: id.text,
        target,
        span: { startOffset, endOffset: target.span.endOffset },
      };
    }
    throw new SyntaxError(`Unexpected token '${sourceText.slice(pos, pos + 16)}' at offset ${pos}`);
  };

  const canStartAtom = (): boolean => {
    skipExtras();
    if (pos >= len) return false;
    const ch = sourceText[pos]!;
    if (ch === "[" || ch === "(" || ch === '"' || ch === "'") return true;
    const w = peekWord();
    return w !== null && w !== "within";
  };

  const parseQuerySequence = (): CqpSequenceNode => {
    const items: CqpQuantifiedItem[] = [];
    while (canStartAtom()) {
      const atom = parseAtom();
      const quantifier = parseQuantifier();
      items.push({
        atom,
        quantifier,
        span: {
          startOffset: atom.span.startOffset,
          endOffset: quantifier ? quantifier.span.endOffset : atom.span.endOffset,
        },
      });
    }
    if (items.length === 0) {
      throw new SyntaxError(`Expected token pattern at offset ${pos}`);
    }
    return {
      items,
      span: {
        startOffset: items[0]!.span.startOffset,
        endOffset: items[items.length - 1]!.span.endOffset,
      },
    };
  };

  const parseQueryBody = (): CqpSequenceNode[] => {
    const branches: CqpSequenceNode[] = [parseQuerySequence()];
    while (true) {
      skipExtras();
      if (sourceText[pos] === "|") {
        pos++;
        branches.push(parseQuerySequence());
      } else {
        break;
      }
    }
    return branches;
  };

  const queries: CqpQueryAst[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  try {
    while (true) {
      skipExtras();
      if (pos >= len) break;
      const stmtStart = pos;
      const branches = parseQueryBody();
      skipExtras();
      let within: CqpWithinClause | undefined;
      if (peekWord() === "within") {
        const wStart = pos;
        readIdentifier(); // consume 'within'
        const cnt = readInt();
        const tag = readIdentifier();
        if (!tag) {
          throw new SyntaxError(`Expected structural tag name after 'within' at offset ${pos}`);
        }
        within = {
          count: cnt?.value,
          tag: tag.text,
          tagSpan: tag.span,
          span: { startOffset: wStart, endOffset: tag.span.endOffset },
        };
      }
      const stmtEnd = within ? within.span.endOffset : branches[branches.length - 1]!.span.endOffset;
      queries.push({ branches, within, span: { startOffset: stmtStart, endOffset: stmtEnd } });
      skipExtras();
      if (sourceText[pos] === ";") {
        pos++;
        continue;
      }
      if (pos < len) {
        throw new SyntaxError(`Expected ';' or end of query at offset ${pos}`);
      }
    }
  } catch (err) {
    parseErrors.push({
      message: err instanceof Error ? err.message : String(err),
      startOffset: pos,
      endOffset: Math.min(len, pos + 1),
    });
  }

  return { queries, parseErrors };
}
