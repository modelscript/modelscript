// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers, typed ANNIS Query Language (AQL) AST, and pure-TS AQL parser for `@modelscript/annisql`.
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

export interface AnnisAttrConstraint {
  readonly attr: string;
  readonly op: "=" | "!=";
  readonly valueKind: "string" | "regex";
  readonly pattern: string;
  readonly valueSpan: SourceSpan;
  readonly span: SourceSpan;
}

export interface AnnisNodeExpr {
  /** 1-based node index in the query (`#1`, `#2`, ...). */
  readonly nodeIndex: number;
  readonly bareName?: string | undefined;
  readonly constraints: readonly AnnisAttrConstraint[];
  readonly span: SourceSpan;
}

export type AnnisRelationKind =
  "precedence" | "dominance" | "identical" | "overlap" | "inclusion" | "left-aligned" | "right-aligned" | "pointing";

export interface AnnisRelationConstraint {
  readonly leftRef: number;
  readonly leftRaw: string;
  readonly leftSpan: SourceSpan;
  readonly rightRef: number;
  readonly rightRaw: string;
  readonly rightSpan: SourceSpan;
  readonly kind: AnnisRelationKind;
  readonly opRaw: string;
  readonly minDist?: number | undefined;
  readonly maxDist?: number | undefined;
  readonly edgeLabel?: string | undefined;
  readonly relType?: string | undefined;
  readonly edgeAttrs: readonly AnnisAttrConstraint[];
  readonly span: SourceSpan;
}

export interface AnnisQueryAst {
  readonly nodes: readonly AnnisNodeExpr[];
  readonly relations: readonly AnnisRelationConstraint[];
  readonly span: SourceSpan;
}

export interface AnnisDocumentModel {
  readonly queries: readonly AnnisQueryAst[];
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

function unquoteString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2) {
    const q = trimmed[0];
    if ((q === '"' || q === "'") && trimmed[trimmed.length - 1] === q) {
      return trimmed
        .slice(1, -1)
        .replace(new RegExp(`\\\\${q}`, "g"), q)
        .replace(/\\\\/g, "\\");
    }
  }
  return trimmed;
}

function unslashRegex(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith("/") && trimmed.endsWith("/")) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function parseRelationOpMeta(
  raw: string,
  relType?: string,
  edgeAttrs: readonly AnnisAttrConstraint[] = [],
): Omit<AnnisRelationConstraint, "leftRef" | "leftRaw" | "leftSpan" | "rightRef" | "rightRaw" | "rightSpan" | "span"> {
  const op = raw.trim();
  if (op === "_=_") return { kind: "identical", opRaw: op, edgeAttrs: [] };
  if (op === "_o_") return { kind: "overlap", opRaw: op, edgeAttrs: [] };
  if (op === "_i_") return { kind: "inclusion", opRaw: op, edgeAttrs: [] };
  if (op === "_l_") return { kind: "left-aligned", opRaw: op, edgeAttrs: [] };
  if (op === "_r_") return { kind: "right-aligned", opRaw: op, edgeAttrs: [] };
  if (op.startsWith("->") || relType !== undefined) {
    return { kind: "pointing", opRaw: op, relType: relType ?? op.slice(2).split("[")[0]?.trim(), edgeAttrs };
  }
  if (op.startsWith(".")) {
    if (op === ".") return { kind: "precedence", opRaw: op, minDist: 1, maxDist: 1, edgeAttrs: [] };
    if (op === ".*") return { kind: "precedence", opRaw: op, minDist: 1, edgeAttrs: [] };
    const rest = op.slice(1);
    const parts = rest.split(",");
    const minDist = Number(parts[0]);
    const maxDist = parts.length > 1 ? Number(parts[1]) : minDist;
    return { kind: "precedence", opRaw: op, minDist, maxDist, edgeAttrs: [] };
  }
  if (op.startsWith(">")) {
    if (op === ">") return { kind: "dominance", opRaw: op, minDist: 1, maxDist: 1, edgeAttrs: [] };
    if (op === ">*") return { kind: "dominance", opRaw: op, minDist: 1, edgeAttrs: [] };
    const rest = op.slice(1);
    if (/^[0-9]+(?:,[0-9]+)?$/.test(rest)) {
      const parts = rest.split(",");
      const minDist = Number(parts[0]);
      const maxDist = parts.length > 1 ? Number(parts[1]) : minDist;
      return { kind: "dominance", opRaw: op, minDist, maxDist, edgeAttrs: [] };
    }
    return { kind: "dominance", opRaw: op, minDist: 1, maxDist: 1, edgeLabel: rest, edgeAttrs: [] };
  }
  return { kind: "precedence", opRaw: op, minDist: 1, maxDist: 1, edgeAttrs: [] };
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

function parseCstAttrConstraint(node: GenericSyntaxNode, sourceText?: string): AnnisAttrConstraint | null {
  const children = getChildren(node);
  const attrNode = children.find((c) => c.type === "Identifier");
  const opNode = children.find((c) => {
    const t = getText(c, sourceText).trim();
    return t === "=" || t === "!=";
  });
  const strNode = children.find((c) => c.type === "StringLiteral");
  const regNode = children.find((c) => c.type === "RegexLiteral");
  const valNode = strNode ?? regNode;
  if (!attrNode || !valNode) return null;
  const rawVal = getText(valNode, sourceText);
  return {
    attr: getText(attrNode, sourceText).trim(),
    op: opNode && getText(opNode, sourceText).trim() === "!=" ? "!=" : "=",
    valueKind: regNode ? "regex" : "string",
    pattern: regNode ? unslashRegex(rawVal) : unquoteString(rawVal),
    valueSpan: spanOf(valNode),
    span: spanOf(node),
  };
}

function parseCstQuery(node: GenericSyntaxNode, sourceText?: string): AnnisQueryAst {
  const nodes: AnnisNodeExpr[] = [];
  const relations: AnnisRelationConstraint[] = [];

  const handleClause = (c: GenericSyntaxNode): void => {
    if (c.type === "Clause") {
      for (const inner of getChildren(c)) handleClause(inner);
      return;
    }
    if (c.type === "NodeExpr") {
      const constraints: AnnisAttrConstraint[] = [];
      let bareName: string | undefined;
      const walkAtom = (atom: GenericSyntaxNode): void => {
        if (atom.type === "NodeAtom") {
          for (const inner of getChildren(atom)) walkAtom(inner);
        } else if (atom.type === "AttrConstraint") {
          const ac = parseCstAttrConstraint(atom, sourceText);
          if (ac) constraints.push(ac);
        } else if (atom.type === "BareNode") {
          bareName = getText(atom, sourceText).trim();
        }
      };
      for (const child of getChildren(c)) walkAtom(child);
      nodes.push({
        nodeIndex: nodes.length + 1,
        bareName,
        constraints,
        span: spanOf(c),
      });
      return;
    }
    if (c.type === "RelationConstraint") {
      const children = getChildren(c);
      const refs = children.filter((ch) => ch.type === "NodeRef");
      const opNode = children.find((ch) => ch.type === "RelationOp");
      if (refs.length >= 2 && opNode) {
        const leftRaw = getText(refs[0]!, sourceText).trim();
        const rightRaw = getText(refs[1]!, sourceText).trim();
        const opChildren = getChildren(opNode);
        const pointing = opChildren.find((ch) => ch.type === "PointingOp");
        let relType: string | undefined;
        const edgeAttrs: AnnisAttrConstraint[] = [];
        if (pointing) {
          const pc = getChildren(pointing);
          const idNode = pc.find((ch) => ch.type === "Identifier");
          if (idNode) relType = getText(idNode, sourceText).trim();
          const listNode = pc.find((ch) => ch.type === "EdgeAttrList");
          if (listNode) {
            for (const acNode of getChildren(listNode)) {
              if (acNode.type === "AttrConstraint") {
                const ac = parseCstAttrConstraint(acNode, sourceText);
                if (ac) edgeAttrs.push(ac);
              }
            }
          }
        }
        const opRaw = getText(opNode, sourceText).trim();
        const meta = parseRelationOpMeta(opRaw, relType, edgeAttrs);
        relations.push({
          leftRef: Number(leftRaw.slice(1)),
          leftRaw,
          leftSpan: spanOf(refs[0]!),
          rightRef: Number(rightRaw.slice(1)),
          rightRaw,
          rightSpan: spanOf(refs[1]!),
          ...meta,
          span: spanOf(c),
        });
      }
    }
  };

  for (const child of getChildren(node)) {
    handleClause(child);
  }

  return { nodes, relations, span: spanOf(node) };
}

/**
 * Lowers a `@modelscript/annisql` WASM GLR CST into an `AnnisDocumentModel`.
 */
export function cstToAnnisqlDocument(rootNode: GenericSyntaxNode, sourceText?: string): AnnisDocumentModel {
  const parseErrors: { message: string; startOffset: number; endOffset: number }[] = [];
  collectCstErrors(rootNode, sourceText, parseErrors);

  const queries: AnnisQueryAst[] = [];
  const collectQueries = (n: GenericSyntaxNode): void => {
    if (n.type === "Query") {
      queries.push(parseCstQuery(n, sourceText));
      return;
    }
    for (const child of getChildren(n)) collectQueries(child);
  };
  collectQueries(rootNode);

  return { queries, parseErrors };
}

interface Token {
  kind: "ref" | "regex" | "str" | "op" | "id" | "sym";
  value: string;
  start: number;
  end: number;
}

function tokenizeAnnisql(source: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < source.length) {
    const ch = source[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }
    if ((ch === "/" && source[i + 1] === "/") || (ch === "-" && source[i + 1] === "-")) {
      while (i < source.length && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "#") {
      const m = /^#[0-9]+/.exec(source.slice(i));
      if (m) {
        tokens.push({ kind: "ref", value: m[0], start: i, end: i + m[0].length });
        i += m[0].length;
        continue;
      }
    }
    if (ch === "/") {
      const m = /^\/(?:[^/\\\r\n]|\\.)+\//.exec(source.slice(i));
      if (m) {
        tokens.push({ kind: "regex", value: m[0], start: i, end: i + m[0].length });
        i += m[0].length;
        continue;
      }
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const start = i;
      i++;
      while (i < source.length) {
        if (source[i] === "\\" && i + 1 < source.length) {
          i += 2;
          continue;
        }
        if (source[i] === quote) {
          i++;
          break;
        }
        i++;
      }
      tokens.push({ kind: "str", value: source.slice(start, i), start, end: i });
      continue;
    }
    if (ch === "-" && source[i + 1] === ">") {
      tokens.push({ kind: "op", value: "->", start: i, end: i + 2 });
      i += 2;
      continue;
    }
    if (ch === "!" && source[i + 1] === "=") {
      tokens.push({ kind: "sym", value: "!=", start: i, end: i + 2 });
      i += 2;
      continue;
    }
    const spanOp = /^_(?:=|o|i|l|r)_/.exec(source.slice(i));
    if (spanOp) {
      tokens.push({ kind: "op", value: spanOp[0], start: i, end: i + spanOp[0].length });
      i += spanOp[0].length;
      continue;
    }
    if (ch === ".") {
      const m = /^\.(?:\*|[0-9]+(?:,[0-9]+)?)?/.exec(source.slice(i));
      const val = m ? m[0] : ".";
      tokens.push({ kind: "op", value: val, start: i, end: i + val.length });
      i += val.length;
      continue;
    }
    if (ch === ">") {
      const m = /^>(?:\*|[0-9]+(?:,[0-9]+)?|[A-Za-z_][A-Za-z0-9_-]*)?/.exec(source.slice(i));
      const val = m ? m[0] : ">";
      tokens.push({ kind: "op", value: val, start: i, end: i + val.length });
      i += val.length;
      continue;
    }
    const idm = /^[A-Za-z][A-Za-z0-9_.:-]*/.exec(source.slice(i));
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
 * Pure TypeScript parser for ANNIS Query Language (AQL) sources.
 */
export function parseAnnisqlSource(source: string): AnnisDocumentModel {
  const tokens = tokenizeAnnisql(source);
  const parseErrors: { message: string; startOffset: number; endOffset: number }[] = [];
  const queries: AnnisQueryAst[] = [];
  let pos = 0;

  const peek = (offset = 0): Token | undefined => tokens[pos + offset];
  const next = (): Token | undefined => tokens[pos++];

  const parseAttrConstraint = (): AnnisAttrConstraint | null => {
    const attrTok = next();
    if (!attrTok || attrTok.kind !== "id") return null;
    const opTok = peek();
    if (!opTok || (opTok.value !== "=" && opTok.value !== "!=")) {
      parseErrors.push({
        message: opTok?.value ?? "expected '=' or '!='",
        startOffset: opTok?.start ?? attrTok.start,
        endOffset: opTok?.end ?? attrTok.end,
      });
      return null;
    }
    pos++;
    const valTok = peek();
    if (!valTok || (valTok.kind !== "str" && valTok.kind !== "regex")) {
      parseErrors.push({
        message: valTok?.value ?? "expected string or regex literal",
        startOffset: valTok?.start ?? opTok.start,
        endOffset: valTok?.end ?? opTok.end,
      });
      return null;
    }
    pos++;
    return {
      attr: attrTok.value,
      op: opTok.value === "!=" ? "!=" : "=",
      valueKind: valTok.kind === "regex" ? "regex" : "string",
      pattern: valTok.kind === "regex" ? unslashRegex(valTok.value) : unquoteString(valTok.value),
      valueSpan: { startOffset: valTok.start, endOffset: valTok.end },
      span: { startOffset: attrTok.start, endOffset: valTok.end },
    };
  };

  while (pos < tokens.length) {
    while (peek()?.value === ";") pos++;
    if (pos >= tokens.length) break;

    const queryStart = peek()!.start;
    let queryEnd = peek()!.end;
    const nodes: AnnisNodeExpr[] = [];
    const relations: AnnisRelationConstraint[] = [];

    while (pos < tokens.length && peek()?.value !== ";") {
      const cur = peek()!;
      if (cur.kind === "ref") {
        const leftTok = next()!;
        const opTok = peek();
        if (!opTok || opTok.kind !== "op") {
          parseErrors.push({
            message: opTok?.value ?? "expected AQL relation operator",
            startOffset: opTok?.start ?? leftTok.start,
            endOffset: opTok?.end ?? leftTok.end,
          });
          if (opTok && opTok.value !== "&" && opTok.value !== ";") pos++;
        } else {
          pos++;
          let opRaw = opTok.value;
          let relType: string | undefined;
          const edgeAttrs: AnnisAttrConstraint[] = [];
          if (opTok.value === "->") {
            const relTok = peek();
            if (!relTok || relTok.kind !== "id") {
              parseErrors.push({
                message: relTok?.value ?? "expected edge type after '->'",
                startOffset: relTok?.start ?? opTok.start,
                endOffset: relTok?.end ?? opTok.end,
              });
            } else {
              pos++;
              relType = relTok.value;
              opRaw = `->${relType}`;
              if (peek()?.value === "[") {
                pos++;
                while (pos < tokens.length && peek()?.value !== "]") {
                  if (peek()?.kind === "id") {
                    const ac = parseAttrConstraint();
                    if (ac) edgeAttrs.push(ac);
                  } else if (peek()?.value === ",") {
                    pos++;
                  } else {
                    const bad = next()!;
                    parseErrors.push({ message: bad.value, startOffset: bad.start, endOffset: bad.end });
                  }
                }
                if (peek()?.value === "]") pos++;
              }
            }
          }
          const rightTok = peek();
          if (!rightTok || rightTok.kind !== "ref") {
            parseErrors.push({
              message: rightTok?.value ?? "expected target node reference '#N'",
              startOffset: rightTok?.start ?? opTok.start,
              endOffset: rightTok?.end ?? opTok.end,
            });
          } else {
            pos++;
            queryEnd = rightTok.end;
            const meta = parseRelationOpMeta(opRaw, relType, edgeAttrs);
            relations.push({
              leftRef: Number(leftTok.value.slice(1)),
              leftRaw: leftTok.value,
              leftSpan: { startOffset: leftTok.start, endOffset: leftTok.end },
              rightRef: Number(rightTok.value.slice(1)),
              rightRaw: rightTok.value,
              rightSpan: { startOffset: rightTok.start, endOffset: rightTok.end },
              ...meta,
              span: { startOffset: leftTok.start, endOffset: rightTok.end },
            });
          }
        }
      } else if (cur.kind === "id") {
        const nodeStart = cur.start;
        let nodeEnd = cur.end;
        const constraints: AnnisAttrConstraint[] = [];
        let bareName: string | undefined;

        while (pos < tokens.length) {
          const atomTok = peek()!;
          if (atomTok.kind !== "id") {
            parseErrors.push({ message: atomTok.value, startOffset: atomTok.start, endOffset: atomTok.end });
            pos++;
            break;
          }
          if (peek(1)?.value === "=" || peek(1)?.value === "!=") {
            const ac = parseAttrConstraint();
            if (ac) {
              constraints.push(ac);
              nodeEnd = ac.span.endOffset;
            }
          } else {
            pos++;
            bareName = atomTok.value;
            nodeEnd = atomTok.end;
          }
          if (peek()?.value === ",") {
            pos++;
            continue;
          }
          break;
        }
        queryEnd = nodeEnd;
        nodes.push({
          nodeIndex: nodes.length + 1,
          bareName,
          constraints,
          span: { startOffset: nodeStart, endOffset: nodeEnd },
        });
      } else {
        parseErrors.push({ message: cur.value, startOffset: cur.start, endOffset: cur.end });
        pos++;
      }

      if (peek()?.value === "&") {
        pos++;
        if (!peek() || peek()?.value === ";") {
          const prev = peek(-1)!;
          parseErrors.push({ message: "trailing '&'", startOffset: prev.start, endOffset: prev.end });
        }
      } else if (peek() && peek()?.value !== ";") {
        const bad = next()!;
        parseErrors.push({ message: bad.value, startOffset: bad.start, endOffset: bad.end });
      }
    }

    if (peek()?.value === ";") {
      queryEnd = next()!.end;
    }

    queries.push({
      nodes,
      relations,
      span: { startOffset: queryStart, endOffset: queryEnd },
    });
  }

  return { queries, parseErrors };
}
