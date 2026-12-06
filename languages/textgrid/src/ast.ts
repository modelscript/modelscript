// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers, typed Praat TextGrid AST, and pure-TS TextGrid parser for `@modelscript/textgrid`.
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

export interface TextGridInterval {
  readonly index: number;
  readonly xmin?: number | undefined;
  readonly xmax?: number | undefined;
  readonly text: string;
  readonly xminSpan?: SourceSpan | undefined;
  readonly xmaxSpan?: SourceSpan | undefined;
  readonly span: SourceSpan;
}

export interface TextGridPoint {
  readonly index: number;
  readonly number?: number | undefined;
  readonly mark: string;
  readonly numberSpan?: SourceSpan | undefined;
  readonly span: SourceSpan;
}

export interface TextGridTier {
  readonly index: number;
  readonly tierClass: string;
  readonly name: string;
  readonly xmin?: number | undefined;
  readonly xmax?: number | undefined;
  readonly declaredSize?: number | undefined;
  readonly sizeSpan?: SourceSpan | undefined;
  readonly xminSpan?: SourceSpan | undefined;
  readonly xmaxSpan?: SourceSpan | undefined;
  readonly intervals: readonly TextGridInterval[];
  readonly points: readonly TextGridPoint[];
  readonly span: SourceSpan;
}

export interface TextGridDocument {
  readonly fileType?: string | undefined;
  readonly objectClass?: string | undefined;
  readonly xmin?: number | undefined;
  readonly xmax?: number | undefined;
  readonly tiersExist?: boolean | undefined;
  readonly declaredSize?: number | undefined;
  readonly sizeSpan?: SourceSpan | undefined;
  readonly xminSpan?: SourceSpan | undefined;
  readonly xmaxSpan?: SourceSpan | undefined;
  readonly tiers: readonly TextGridTier[];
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

function unquoteTextGridString(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/""/g, '"');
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

function parseNumber(node: GenericSyntaxNode | undefined, sourceText?: string): number | undefined {
  if (!node) return undefined;
  const val = Number(getText(node, sourceText).trim());
  return Number.isFinite(val) ? val : undefined;
}

function parseIntervalEntry(node: GenericSyntaxNode, sourceText?: string): TextGridInterval {
  const children = getChildren(node);
  const numNodes = children.filter((c) => c.type === "NumberLiteral");
  const index = numNodes[0] ? (parseNumber(numNodes[0], sourceText) ?? 0) : 0;
  let xmin: number | undefined;
  let xmax: number | undefined;
  let text = "";
  let xminSpan: SourceSpan | undefined;
  let xmaxSpan: SourceSpan | undefined;

  for (const child of children) {
    if (child.type !== "IntervalField") continue;
    const fc = getChildren(child);
    const key = fc[0] ? getText(fc[0], sourceText).trim() : "";
    const valNode = fc.find((c) => c.type === "NumberLiteral" || c.type === "StringLiteral");
    if (!valNode) continue;
    if (key === "xmin") {
      xmin = parseNumber(valNode, sourceText);
      xminSpan = spanOf(child);
    } else if (key === "xmax") {
      xmax = parseNumber(valNode, sourceText);
      xmaxSpan = spanOf(child);
    } else if (key === "text") {
      text = unquoteTextGridString(getText(valNode, sourceText));
    }
  }

  return {
    index,
    xmin,
    xmax,
    text,
    xminSpan,
    xmaxSpan,
    span: spanOf(node),
  };
}

function parsePointEntry(node: GenericSyntaxNode, sourceText?: string): TextGridPoint {
  const children = getChildren(node);
  const numNodes = children.filter((c) => c.type === "NumberLiteral");
  const index = numNodes[0] ? (parseNumber(numNodes[0], sourceText) ?? 0) : 0;
  let numVal: number | undefined;
  let mark = "";
  let numberSpan: SourceSpan | undefined;

  for (const child of children) {
    if (child.type !== "PointField") continue;
    const fc = getChildren(child);
    const key = fc[0] ? getText(fc[0], sourceText).trim() : "";
    const valNode = fc.find((c) => c.type === "NumberLiteral" || c.type === "StringLiteral");
    if (!valNode) continue;
    if (key === "number" || key === "time") {
      numVal = parseNumber(valNode, sourceText);
      numberSpan = spanOf(child);
    } else if (key === "mark") {
      mark = unquoteTextGridString(getText(valNode, sourceText));
    }
  }

  return {
    index,
    number: numVal,
    mark,
    numberSpan,
    span: spanOf(node),
  };
}

function parseTierItem(node: GenericSyntaxNode, sourceText?: string): TextGridTier {
  const children = getChildren(node);
  const indexNode = children.find((c) => c.type === "NumberLiteral");
  const index = indexNode ? (parseNumber(indexNode, sourceText) ?? 0) : 0;

  let tierClass = "";
  let name = "";
  let xmin: number | undefined;
  let xmax: number | undefined;
  let declaredSize: number | undefined;
  let sizeSpan: SourceSpan | undefined;
  let xminSpan: SourceSpan | undefined;
  let xmaxSpan: SourceSpan | undefined;
  const intervals: TextGridInterval[] = [];
  const points: TextGridPoint[] = [];

  for (const child of children) {
    if (child.type === "TierHeaderField") {
      const fc = getChildren(child);
      const rawText = getText(child, sourceText);
      const strNode = fc.find((c) => c.type === "StringLiteral");
      const numNode = fc.find((c) => c.type === "NumberLiteral");
      if (/^\s*class\b/.test(rawText) && strNode) {
        tierClass = unquoteTextGridString(getText(strNode, sourceText));
      } else if (/^\s*name\b/.test(rawText) && strNode) {
        name = unquoteTextGridString(getText(strNode, sourceText));
      } else if (/^\s*xmin\b/.test(rawText) && numNode) {
        xmin = parseNumber(numNode, sourceText);
        xminSpan = spanOf(child);
      } else if (/^\s*xmax\b/.test(rawText) && numNode) {
        xmax = parseNumber(numNode, sourceText);
        xmaxSpan = spanOf(child);
      } else if (numNode) {
        declaredSize = parseNumber(numNode, sourceText);
        sizeSpan = spanOf(child);
      }
    } else if (child.type === "TierEntry") {
      for (const entryChild of getChildren(child)) {
        if (entryChild.type === "IntervalEntry") {
          intervals.push(parseIntervalEntry(entryChild, sourceText));
        } else if (entryChild.type === "PointEntry") {
          points.push(parsePointEntry(entryChild, sourceText));
        }
      }
    } else if (child.type === "IntervalEntry") {
      intervals.push(parseIntervalEntry(child, sourceText));
    } else if (child.type === "PointEntry") {
      points.push(parsePointEntry(child, sourceText));
    }
  }

  return {
    index,
    tierClass,
    name: name || `tier_${index}`,
    xmin,
    xmax,
    declaredSize,
    sizeSpan,
    xminSpan,
    xmaxSpan,
    intervals,
    points,
    span: spanOf(node),
  };
}

/**
 * Lowers a `@modelscript/textgrid` WASM GLR CST into a typed `TextGridDocument`.
 */
export function cstToTextGridDocument(rootNode: GenericSyntaxNode, sourceText?: string): TextGridDocument {
  const parseErrors: { message: string; startOffset: number; endOffset: number }[] = [];
  collectCstErrors(rootNode, sourceText, parseErrors);

  let fileType: string | undefined;
  let objectClass: string | undefined;
  let xmin: number | undefined;
  let xmax: number | undefined;
  let tiersExist: boolean | undefined;
  let declaredSize: number | undefined;
  let sizeSpan: SourceSpan | undefined;
  let xminSpan: SourceSpan | undefined;
  let xmaxSpan: SourceSpan | undefined;
  const tiers: TextGridTier[] = [];

  const visit = (node: GenericSyntaxNode): void => {
    if (node.type === "FileTypeHeader") {
      const str = getChildren(node).find((c) => c.type === "StringLiteral");
      if (str) fileType = unquoteTextGridString(getText(str, sourceText));
      return;
    }
    if (node.type === "ObjectClassHeader") {
      const str = getChildren(node).find((c) => c.type === "StringLiteral");
      if (str) objectClass = unquoteTextGridString(getText(str, sourceText));
      return;
    }
    if (node.type === "GlobalHeaderField") {
      const raw = getText(node, sourceText);
      const fc = getChildren(node);
      const numNode = fc.find((c) => c.type === "NumberLiteral");
      const presNode = fc.find((c) => c.type === "TiersPresence");
      if (/^\s*xmin\b/.test(raw) && numNode) {
        xmin = parseNumber(numNode, sourceText);
        xminSpan = spanOf(node);
      } else if (/^\s*xmax\b/.test(raw) && numNode) {
        xmax = parseNumber(numNode, sourceText);
        xmaxSpan = spanOf(node);
      } else if (presNode) {
        tiersExist = getText(presNode, sourceText).trim() === "<exists>";
      } else if (/^\s*size\b/.test(raw) && numNode) {
        declaredSize = parseNumber(numNode, sourceText);
        sizeSpan = spanOf(node);
      }
      return;
    }
    if (node.type === "TierItem") {
      tiers.push(parseTierItem(node, sourceText));
      return;
    }
    for (const child of getChildren(node)) {
      visit(child);
    }
  };

  visit(rootNode);

  return {
    fileType,
    objectClass,
    xmin,
    xmax,
    tiersExist,
    declaredSize,
    sizeSpan,
    xminSpan,
    xmaxSpan,
    tiers,
    parseErrors,
    span: spanOf(rootNode),
  };
}

interface Token {
  kind: "str" | "num" | "word" | "sym";
  value: string;
  start: number;
  end: number;
}

function tokenizeTextGrid(source: string): Token[] {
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
        if (source[i] === '"') {
          if (source[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        if (source[i] === "\\" && i + 1 < source.length) {
          i += 2;
          continue;
        }
        i++;
      }
      tokens.push({ kind: "str", value: source.slice(start, i), start, end: i });
      continue;
    }
    if (ch === "<") {
      const start = i;
      const closeIdx = source.indexOf(">", i + 1);
      if (closeIdx !== -1) {
        i = closeIdx + 1;
        tokens.push({ kind: "word", value: source.slice(start, i), start, end: i });
        continue;
      }
    }
    const numMatch = /^-?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(source.slice(i));
    if (numMatch) {
      const val = numMatch[0];
      tokens.push({ kind: "num", value: val, start: i, end: i + val.length });
      i += val.length;
      continue;
    }
    const wordMatch = /^[A-Za-z_][A-Za-z0-9_]*\??/.exec(source.slice(i));
    if (wordMatch) {
      const val = wordMatch[0];
      tokens.push({ kind: "word", value: val, start: i, end: i + val.length });
      i += val.length;
      continue;
    }
    tokens.push({ kind: "sym", value: ch, start: i, end: i + 1 });
    i++;
  }
  return tokens;
}

/**
 * Pure TypeScript parser for Praat TextGrid files, returning a typed `TextGridDocument`
 * with exact source offsets and syntax errors if any.
 */
export function parseTextGridSource(source: string): TextGridDocument {
  const tokens = tokenizeTextGrid(source);
  const parseErrors: { message: string; startOffset: number; endOffset: number }[] = [];
  let pos = 0;

  const peek = (offset = 0): Token | undefined => tokens[pos + offset];
  const next = (): Token | undefined => tokens[pos++];

  let fileType: string | undefined;
  let objectClass: string | undefined;
  let xmin: number | undefined;
  let xmax: number | undefined;
  let tiersExist: boolean | undefined;
  let declaredSize: number | undefined;
  let sizeSpan: SourceSpan | undefined;
  let xminSpan: SourceSpan | undefined;
  let xmaxSpan: SourceSpan | undefined;
  const tiers: TextGridTier[] = [];

  if (tokens.length === 0) {
    parseErrors.push({
      message: "empty TextGrid document",
      startOffset: 0,
      endOffset: source.length,
    });
    return {
      tiers: [],
      parseErrors,
      span: { startOffset: 0, endOffset: source.length },
    };
  }

  // Expect File type = "..."
  if (peek()?.value === "File" && peek(1)?.value === "type" && peek(2)?.value === "=" && peek(3)?.kind === "str") {
    pos += 3;
    fileType = unquoteTextGridString(next()!.value);
  } else {
    const t = peek();
    parseErrors.push({
      message: t ? t.value : "expected 'File type = \"ooTextFile\"'",
      startOffset: t?.start ?? 0,
      endOffset: t?.end ?? source.length,
    });
  }

  // Expect Object class = "..."
  if (peek()?.value === "Object" && peek(1)?.value === "class" && peek(2)?.value === "=" && peek(3)?.kind === "str") {
    pos += 3;
    objectClass = unquoteTextGridString(next()!.value);
  } else if (parseErrors.length === 0) {
    const t = peek();
    parseErrors.push({
      message: t ? t.value : "expected 'Object class = \"TextGrid\"'",
      startOffset: t?.start ?? 0,
      endOffset: t?.end ?? source.length,
    });
  }

  // Global headers until `item` or EOF
  while (pos < tokens.length) {
    const t = peek()!;
    if (t.value === "item") break;
    if (t.value === "xmin" && peek(1)?.value === "=" && peek(2)?.kind === "num") {
      const startOffset = t.start;
      pos += 2;
      const numTok = next()!;
      xmin = Number(numTok.value);
      xminSpan = { startOffset, endOffset: numTok.end };
    } else if (t.value === "xmax" && peek(1)?.value === "=" && peek(2)?.kind === "num") {
      const startOffset = t.start;
      pos += 2;
      const numTok = next()!;
      xmax = Number(numTok.value);
      xmaxSpan = { startOffset, endOffset: numTok.end };
    } else if (t.value === "tiers?" && peek(1)?.kind === "word") {
      pos++;
      const pres = next()!;
      tiersExist = pres.value === "<exists>";
    } else if (t.value === "size" && peek(1)?.value === "=" && peek(2)?.kind === "num") {
      const startOffset = t.start;
      pos += 2;
      const numTok = next()!;
      declaredSize = Number(numTok.value);
      sizeSpan = { startOffset, endOffset: numTok.end };
    } else {
      parseErrors.push({ message: t.value, startOffset: t.start, endOffset: t.end });
      pos++;
    }
  }

  // Optional `item []:`
  if (peek()?.value === "item" && peek(1)?.value === "[" && peek(2)?.value === "]" && peek(3)?.value === ":") {
    pos += 4;
  }

  while (pos < tokens.length) {
    const t = peek()!;
    if (
      t.value === "item" &&
      peek(1)?.value === "[" &&
      peek(2)?.kind === "num" &&
      peek(3)?.value === "]" &&
      peek(4)?.value === ":"
    ) {
      const tierStart = t.start;
      const tierIndex = Number(peek(2)!.value);
      pos += 5;

      let tierClass = "";
      let name = "";
      let tMin: number | undefined;
      let tMax: number | undefined;
      let tSize: number | undefined;
      let tSizeSpan: SourceSpan | undefined;
      let tMinSpan: SourceSpan | undefined;
      let tMaxSpan: SourceSpan | undefined;
      let tierEnd = peek(-1)?.end ?? tierStart;
      const intervals: TextGridInterval[] = [];
      const points: TextGridPoint[] = [];

      while (pos < tokens.length) {
        const cur = peek()!;
        if (cur.value === "item") break;

        if (
          cur.value === "intervals" &&
          peek(1)?.value === "[" &&
          peek(2)?.kind === "num" &&
          peek(3)?.value === "]" &&
          peek(4)?.value === ":"
        ) {
          const intStart = cur.start;
          const intIndex = Number(peek(2)!.value);
          pos += 5;
          let iMin: number | undefined;
          let iMax: number | undefined;
          let iText = "";
          let iMinSpan: SourceSpan | undefined;
          let iMaxSpan: SourceSpan | undefined;
          let intEnd = peek(-1)?.end ?? intStart;

          while (pos < tokens.length) {
            const ft = peek()!;
            if (ft.value === "intervals" || ft.value === "points" || ft.value === "item") break;
            if (ft.value === "xmin" && peek(1)?.value === "=" && peek(2)?.kind === "num") {
              pos += 2;
              const v = next()!;
              iMin = Number(v.value);
              iMinSpan = { startOffset: ft.start, endOffset: v.end };
              intEnd = v.end;
            } else if (ft.value === "xmax" && peek(1)?.value === "=" && peek(2)?.kind === "num") {
              pos += 2;
              const v = next()!;
              iMax = Number(v.value);
              iMaxSpan = { startOffset: ft.start, endOffset: v.end };
              intEnd = v.end;
            } else if (ft.value === "text" && peek(1)?.value === "=" && peek(2)?.kind === "str") {
              pos += 2;
              const v = next()!;
              iText = unquoteTextGridString(v.value);
              intEnd = v.end;
            } else {
              parseErrors.push({ message: ft.value, startOffset: ft.start, endOffset: ft.end });
              pos++;
            }
          }
          tierEnd = intEnd;
          intervals.push({
            index: intIndex,
            xmin: iMin,
            xmax: iMax,
            text: iText,
            xminSpan: iMinSpan,
            xmaxSpan: iMaxSpan,
            span: { startOffset: intStart, endOffset: intEnd },
          });
          continue;
        }

        if (
          cur.value === "points" &&
          peek(1)?.value === "[" &&
          peek(2)?.kind === "num" &&
          peek(3)?.value === "]" &&
          peek(4)?.value === ":"
        ) {
          const ptStart = cur.start;
          const ptIndex = Number(peek(2)!.value);
          pos += 5;
          let ptNum: number | undefined;
          let ptMark = "";
          let ptNumSpan: SourceSpan | undefined;
          let ptEnd = peek(-1)?.end ?? ptStart;

          while (pos < tokens.length) {
            const ft = peek()!;
            if (ft.value === "intervals" || ft.value === "points" || ft.value === "item") break;
            if ((ft.value === "number" || ft.value === "time") && peek(1)?.value === "=" && peek(2)?.kind === "num") {
              pos += 2;
              const v = next()!;
              ptNum = Number(v.value);
              ptNumSpan = { startOffset: ft.start, endOffset: v.end };
              ptEnd = v.end;
            } else if (ft.value === "mark" && peek(1)?.value === "=" && peek(2)?.kind === "str") {
              pos += 2;
              const v = next()!;
              ptMark = unquoteTextGridString(v.value);
              ptEnd = v.end;
            } else {
              parseErrors.push({ message: ft.value, startOffset: ft.start, endOffset: ft.end });
              pos++;
            }
          }
          tierEnd = ptEnd;
          points.push({
            index: ptIndex,
            number: ptNum,
            mark: ptMark,
            numberSpan: ptNumSpan,
            span: { startOffset: ptStart, endOffset: ptEnd },
          });
          continue;
        }

        if (cur.value === "class" && peek(1)?.value === "=" && peek(2)?.kind === "str") {
          pos += 2;
          const v = next()!;
          tierClass = unquoteTextGridString(v.value);
          tierEnd = v.end;
        } else if (cur.value === "name" && peek(1)?.value === "=" && peek(2)?.kind === "str") {
          pos += 2;
          const v = next()!;
          name = unquoteTextGridString(v.value);
          tierEnd = v.end;
        } else if (cur.value === "xmin" && peek(1)?.value === "=" && peek(2)?.kind === "num") {
          pos += 2;
          const v = next()!;
          tMin = Number(v.value);
          tMinSpan = { startOffset: cur.start, endOffset: v.end };
          tierEnd = v.end;
        } else if (cur.value === "xmax" && peek(1)?.value === "=" && peek(2)?.kind === "num") {
          pos += 2;
          const v = next()!;
          tMax = Number(v.value);
          tMaxSpan = { startOffset: cur.start, endOffset: v.end };
          tierEnd = v.end;
        } else if (
          (cur.value === "intervals" || cur.value === "points") &&
          peek(1)?.value === ":" &&
          peek(2)?.value === "size" &&
          peek(3)?.value === "=" &&
          peek(4)?.kind === "num"
        ) {
          pos += 4;
          const v = next()!;
          tSize = Number(v.value);
          tSizeSpan = { startOffset: cur.start, endOffset: v.end };
          tierEnd = v.end;
        } else if (cur.value === "size" && peek(1)?.value === "=" && peek(2)?.kind === "num") {
          pos += 2;
          const v = next()!;
          tSize = Number(v.value);
          tSizeSpan = { startOffset: cur.start, endOffset: v.end };
          tierEnd = v.end;
        } else {
          parseErrors.push({ message: cur.value, startOffset: cur.start, endOffset: cur.end });
          pos++;
        }
      }

      tiers.push({
        index: tierIndex,
        tierClass,
        name: name || `tier_${tierIndex}`,
        xmin: tMin,
        xmax: tMax,
        declaredSize: tSize,
        sizeSpan: tSizeSpan,
        xminSpan: tMinSpan,
        xmaxSpan: tMaxSpan,
        intervals,
        points,
        span: { startOffset: tierStart, endOffset: tierEnd },
      });
    } else {
      parseErrors.push({ message: t.value, startOffset: t.start, endOffset: t.end });
      pos++;
    }
  }

  return {
    fileType,
    objectClass,
    xmin,
    xmax,
    tiersExist,
    declaredSize,
    sizeSpan,
    xminSpan,
    xmaxSpan,
    tiers,
    parseErrors,
    span: { startOffset: 0, endOffset: source.length },
  };
}
