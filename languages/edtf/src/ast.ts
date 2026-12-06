// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * CST traversal helpers and ISO 8601-2 EDTF AST representation (`@modelscript/edtf`).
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

export interface EdtfComponentQualifier {
  readonly raw: string;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface EdtfDateAst {
  readonly kind: "date";
  readonly raw: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly isLongYear: boolean;
  readonly negative: boolean;
  readonly yearText: string;
  readonly monthText?: string | undefined;
  readonly dayText?: string | undefined;
  readonly timeText?: string | undefined;
  readonly qualifiers: readonly EdtfComponentQualifier[];
}

export interface EdtfBoundAst {
  readonly kind: "open" | "unknown";
  readonly raw: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly qualifiers: readonly EdtfComponentQualifier[];
}

export type EdtfDateOrBound = EdtfDateAst | EdtfBoundAst;

export interface EdtfIntervalAst {
  readonly kind: "interval";
  readonly raw: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly start: EdtfDateOrBound;
  readonly end: EdtfDateOrBound;
}

export interface EdtfRangeMemberAst {
  readonly kind: "range";
  readonly raw: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly start: EdtfDateOrBound;
  readonly end: EdtfDateOrBound;
}

export interface EdtfCollectionAst {
  readonly kind: "set" | "list";
  readonly raw: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly members: ReadonlyArray<EdtfDateAst | EdtfRangeMemberAst>;
}

export type EdtfAstItem = EdtfDateAst | EdtfIntervalAst | EdtfCollectionAst;

export interface EdtfDocumentAst {
  readonly items: readonly EdtfAstItem[];
  readonly parseErrors: ReadonlyArray<{ message: string; startOffset: number; endOffset: number }>;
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

export function spanOf(node: GenericSyntaxNode): { startOffset: number; endOffset: number } {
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

function collectQualifiers(node: GenericSyntaxNode, sourceText?: string): EdtfComponentQualifier[] {
  const quals: EdtfComponentQualifier[] = [];
  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "QualifierSeq") {
      quals.push({
        raw: getText(n, sourceText).trim(),
        ...spanOf(n),
      });
      return;
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(node);
  return quals;
}

function findFirstByType(node: GenericSyntaxNode, typeName: string): GenericSyntaxNode | null {
  if (node.type === typeName) return node;
  for (const c of getChildren(node)) {
    const found = findFirstByType(c, typeName);
    if (found) return found;
  }
  return null;
}

function cstDateToAst(node: GenericSyntaxNode, sourceText?: string): EdtfDateAst {
  const sp = spanOf(node);
  const raw = getText(node, sourceText).trim();
  const longNode = findFirstByType(node, "LongYearExpr");
  if (longNode) {
    const lyTok = findFirstByType(longNode, "LONG_YEAR");
    const lyText = lyTok ? getText(lyTok, sourceText).trim() : raw;
    const neg = lyText.startsWith("Y-");
    return {
      kind: "date",
      raw,
      ...sp,
      isLongYear: true,
      negative: neg,
      yearText: neg ? lyText.slice(1) : lyText.slice(1),
      qualifiers: collectQualifiers(longNode, sourceText),
    };
  }

  const yearNode = findFirstByType(node, "YearPart");
  const monthNode = findFirstByType(node, "MonthPart");
  const dayNode = findFirstByType(node, "DayPart");
  const timeNode = findFirstByType(node, "TimeSuffix");

  let negative = false;
  let yearText = "";
  if (yearNode) {
    const ch = getChildren(yearNode);
    negative = ch.some((c) => getText(c, sourceText).trim() === "-");
    const fc = findFirstByType(yearNode, "FourChars");
    yearText = (negative ? "-" : "") + (fc ? getText(fc, sourceText).trim() : "");
  }

  const monthTok = monthNode ? findFirstByType(monthNode, "TwoChars") : null;
  const dayTok = dayNode ? findFirstByType(dayNode, sourceText ? "TwoChars" : "TwoChars") : null;

  return {
    kind: "date",
    raw,
    ...sp,
    isLongYear: false,
    negative,
    yearText,
    monthText: monthTok ? getText(monthTok, sourceText).trim() : undefined,
    dayText: dayTok ? getText(dayTok, sourceText).trim() : undefined,
    timeText: timeNode ? getText(timeNode, sourceText).trim() : undefined,
    qualifiers: collectQualifiers(node, sourceText),
  };
}

function cstBoundToAst(node: GenericSyntaxNode, sourceText?: string): EdtfDateOrBound {
  const dateNode = findFirstByType(node, "DateExpr");
  if (dateNode) return cstDateToAst(dateNode, sourceText);
  const openNode = findFirstByType(node, "OpenBound") ?? node;
  return {
    kind: "open",
    raw: getText(openNode, sourceText).trim(),
    ...spanOf(openNode),
    qualifiers: collectQualifiers(openNode, sourceText),
  };
}

/**
 * Lowers a parsed `@modelscript/edtf` WASM GLR CST into an `EdtfDocumentAst`.
 */
export function cstToEdtfDocument(rootNode: GenericSyntaxNode, sourceText?: string): EdtfDocumentAst {
  const items: EdtfAstItem[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  const lowerCollection = (colNode: GenericSyntaxNode, kind: "set" | "list"): EdtfCollectionAst => {
    const members: Array<EdtfDateAst | EdtfRangeMemberAst> = [];
    const walkMembers = (n: GenericSyntaxNode): void => {
      if (n.type === "SetMember") {
        const ch = getChildren(n);
        const dr = ch.find((c) => c.type === "DateRangeMember");
        if (dr) {
          const dates = getChildren(dr).filter((c) => c.type === "DateExpr");
          if (dates.length >= 2) {
            members.push({
              kind: "range",
              raw: getText(dr, sourceText).trim(),
              ...spanOf(dr),
              start: cstDateToAst(dates[0]!, sourceText),
              end: cstDateToAst(dates[1]!, sourceText),
            });
          }
          return;
        }
        const ol = ch.find((c) => c.type === "OpenRangeLeft");
        if (ol) {
          const d = findFirstByType(ol, "DateExpr");
          const olSp = spanOf(ol);
          if (d) {
            members.push({
              kind: "range",
              raw: getText(ol, sourceText).trim(),
              ...olSp,
              start: {
                kind: "open",
                raw: "..",
                startOffset: olSp.startOffset,
                endOffset: olSp.startOffset + 2,
                qualifiers: [],
              },
              end: cstDateToAst(d, sourceText),
            });
          }
          return;
        }
        const or = ch.find((c) => c.type === "OpenRangeRight");
        if (or) {
          const d = findFirstByType(or, "DateExpr");
          const orSp = spanOf(or);
          if (d) {
            members.push({
              kind: "range",
              raw: getText(or, sourceText).trim(),
              ...orSp,
              start: cstDateToAst(d, sourceText),
              end: {
                kind: "open",
                raw: "..",
                startOffset: orSp.endOffset - 2,
                endOffset: orSp.endOffset,
                qualifiers: [],
              },
            });
          }
          return;
        }
        const d = ch.find((c) => c.type === "DateExpr");
        if (d) {
          members.push(cstDateToAst(d, sourceText));
        }
        return;
      }
      for (const c of getChildren(n)) walkMembers(c);
    };
    walkMembers(colNode);
    return {
      kind,
      raw: getText(colNode, sourceText).trim(),
      ...spanOf(colNode),
      members,
    };
  };

  const walk = (n: GenericSyntaxNode): void => {
    if (n.type === "ERROR" || n.isError) {
      parseErrors.push({
        message: `EDTF syntax error near '${getText(n, sourceText).slice(0, 32)}'.`,
        ...spanOf(n),
      });
    }
    if (n.type === "EdtfItem") {
      const ch = getChildren(n);
      const interval = ch.find((c) => c.type === "Interval");
      if (interval) {
        const intSp = spanOf(interval);
        const intRaw = getText(interval, sourceText).trim();
        const slashOffset = intSp.startOffset + intRaw.indexOf("/");
        const boundNodes: GenericSyntaxNode[] = [];
        const collectBoundNodes = (node: GenericSyntaxNode): void => {
          if (node.type === "DateExpr" || node.type === "OpenBound") {
            boundNodes.push(node);
            return;
          }
          for (const c of getChildren(node)) collectBoundNodes(c);
        };
        collectBoundNodes(interval);
        const leftNodes = boundNodes.filter((b) => spanOf(b).endOffset <= slashOffset);
        const rightNodes = boundNodes.filter((b) => spanOf(b).startOffset > slashOffset);
        const makeUnknown = (off: number): EdtfBoundAst => ({
          kind: "unknown",
          raw: "",
          startOffset: off,
          endOffset: off,
          qualifiers: [],
        });
        items.push({
          kind: "interval",
          raw: intRaw,
          ...intSp,
          start: leftNodes[0] ? cstBoundToAst(leftNodes[0], sourceText) : makeUnknown(slashOffset),
          end: rightNodes[0] ? cstBoundToAst(rightNodes[0], sourceText) : makeUnknown(slashOffset + 1),
        });
        return;
      }
      const setNode = ch.find((c) => c.type === "SetExpr");
      if (setNode) {
        items.push(lowerCollection(setNode, "set"));
        return;
      }
      const listNode = ch.find((c) => c.type === "ListExpr");
      if (listNode) {
        items.push(lowerCollection(listNode, "list"));
        return;
      }
      const dateNode = ch.find((c) => c.type === "DateExpr");
      if (dateNode) {
        items.push(cstDateToAst(dateNode, sourceText));
        return;
      }
    }
    for (const c of getChildren(n)) walk(c);
  };
  walk(rootNode);

  return { items, parseErrors };
}

function parseSingleDateOrBound(
  raw: string,
  baseOffset: number,
  parseErrors: Array<{ message: string; startOffset: number; endOffset: number }>,
): EdtfDateOrBound {
  const trimmed = raw.trim();
  const leadPad = raw.indexOf(trimmed);
  const startOffset = baseOffset + Math.max(0, leadPad);
  const endOffset = startOffset + trimmed.length;

  if (!trimmed) {
    return { kind: "unknown", raw: "", startOffset, endOffset, qualifiers: [] };
  }
  if (trimmed.startsWith("..")) {
    const rest = trimmed.slice(2);
    const quals: EdtfComponentQualifier[] = [];
    if (rest.length > 0) {
      quals.push({ raw: rest, startOffset: startOffset + 2, endOffset });
    }
    return { kind: "open", raw: trimmed, startOffset, endOffset, qualifiers: quals };
  }

  // Long year: optional qualifiers + Y-?\d{5,} + optional qualifiers
  const lyMatch = /^([?~%]*)(Y-?\d{5,})([?~%]*)$/.exec(trimmed);
  if (lyMatch) {
    const quals: EdtfComponentQualifier[] = [];
    if (lyMatch[1]) {
      quals.push({ raw: lyMatch[1], startOffset, endOffset: startOffset + lyMatch[1].length });
    }
    if (lyMatch[3]) {
      quals.push({ raw: lyMatch[3], startOffset: endOffset - lyMatch[3].length, endOffset });
    }
    return {
      kind: "date",
      raw: trimmed,
      startOffset,
      endOffset,
      isLongYear: true,
      negative: lyMatch[2]!.startsWith("Y-"),
      yearText: lyMatch[2]!.slice(1),
      qualifiers: quals,
    };
  }

  const dateMatch =
    /^([?~%]*)(-?[0-9X]{4})([?~%]*)(?:-([?~%]*)([0-9X]{2})([?~%]*)(?:-([?~%]*)([0-9X]{2})([?~%]*))?)?(T\d{2}:\d{2}:\d{2}(?:Z|[+-]\d{2}:\d{2})?)?$/.exec(
      trimmed,
    );
  if (!dateMatch) {
    parseErrors.push({
      message: `EDTF syntax error near '${trimmed}'.`,
      startOffset,
      endOffset,
    });
    return {
      kind: "date",
      raw: trimmed,
      startOffset,
      endOffset,
      isLongYear: false,
      negative: trimmed.startsWith("-"),
      yearText: trimmed,
      qualifiers: [],
    };
  }

  const quals: EdtfComponentQualifier[] = [];
  let cursor = startOffset;
  const pushQual = (q: string | undefined, offset: number): void => {
    if (q && q.length > 0) {
      quals.push({ raw: q, startOffset: offset, endOffset: offset + q.length });
    }
  };
  pushQual(dateMatch[1], cursor);
  cursor += (dateMatch[1]?.length ?? 0) + dateMatch[2]!.length;
  pushQual(dateMatch[3], cursor);
  cursor += dateMatch[3]?.length ?? 0;

  if (dateMatch[5] !== undefined) {
    cursor += 1; // '-'
    pushQual(dateMatch[4], cursor);
    cursor += (dateMatch[4]?.length ?? 0) + dateMatch[5].length;
    pushQual(dateMatch[6], cursor);
    cursor += dateMatch[6]?.length ?? 0;
  }
  if (dateMatch[8] !== undefined) {
    cursor += 1; // '-'
    pushQual(dateMatch[7], cursor);
    cursor += (dateMatch[7]?.length ?? 0) + dateMatch[8].length;
    pushQual(dateMatch[9], cursor);
  }

  return {
    kind: "date",
    raw: trimmed,
    startOffset,
    endOffset,
    isLongYear: false,
    negative: dateMatch[2]!.startsWith("-"),
    yearText: dateMatch[2]!,
    monthText: dateMatch[5],
    dayText: dateMatch[8],
    timeText: dateMatch[10],
    qualifiers: quals,
  };
}

/**
 * Pure-TS ISO 8601-2 EDTF parser producing `EdtfDocumentAst` with exact character offsets.
 */
export function parseEdtfSource(source: string): EdtfDocumentAst {
  const items: EdtfAstItem[] = [];
  const parseErrors: Array<{ message: string; startOffset: number; endOffset: number }> = [];

  const lines = source.split(/\r?\n/);
  let lineOffset = 0;

  for (const line of lines) {
    const hashIdx = line.indexOf("#");
    const code = hashIdx === -1 ? line : line.slice(0, hashIdx);
    const trimmed = code.trim();
    if (trimmed.length > 0) {
      const startOffset = lineOffset + code.indexOf(trimmed);
      const endOffset = startOffset + trimmed.length;

      if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
        const kind = trimmed.startsWith("[") ? "set" : "list";
        const inner = trimmed.slice(1, -1);
        const members: Array<EdtfDateAst | EdtfRangeMemberAst> = [];
        let relPos = 1;
        for (const seg of inner.split(",")) {
          const segTrim = seg.trim();
          const segOff = startOffset + relPos + Math.max(0, seg.indexOf(segTrim));
          if (segTrim.length > 0) {
            const dotsIdx = segTrim.indexOf("..");
            if (dotsIdx !== -1) {
              const leftStr = segTrim.slice(0, dotsIdx);
              const rightStr = segTrim.slice(dotsIdx + 2);
              const left = leftStr
                ? parseSingleDateOrBound(leftStr, segOff, parseErrors)
                : ({
                    kind: "open",
                    raw: "..",
                    startOffset: segOff,
                    endOffset: segOff + 2,
                    qualifiers: [],
                  } satisfies EdtfBoundAst);
              const right = rightStr
                ? parseSingleDateOrBound(rightStr, segOff + dotsIdx + 2, parseErrors)
                : ({
                    kind: "open",
                    raw: "..",
                    startOffset: segOff + dotsIdx,
                    endOffset: segOff + dotsIdx + 2,
                    qualifiers: [],
                  } satisfies EdtfBoundAst);
              members.push({
                kind: "range",
                raw: segTrim,
                startOffset: segOff,
                endOffset: segOff + segTrim.length,
                start: left,
                end: right,
              });
            } else {
              const parsed = parseSingleDateOrBound(segTrim, segOff, parseErrors);
              if (parsed.kind === "date") members.push(parsed);
            }
          }
          relPos += seg.length + 1;
        }
        items.push({ kind, raw: trimmed, startOffset, endOffset, members });
      } else if (trimmed.includes("/")) {
        const slashIdx = trimmed.indexOf("/");
        const extraSlash = trimmed.indexOf("/", slashIdx + 1);
        if (extraSlash !== -1) {
          parseErrors.push({
            message: `EDTF interval '${trimmed}' cannot contain multiple '/' separators.`,
            startOffset,
            endOffset,
          });
        } else {
          const leftRaw = trimmed.slice(0, slashIdx);
          const rightRaw = trimmed.slice(slashIdx + 1);
          const start = parseSingleDateOrBound(leftRaw, startOffset, parseErrors);
          const end = parseSingleDateOrBound(rightRaw, startOffset + slashIdx + 1, parseErrors);
          items.push({ kind: "interval", raw: trimmed, startOffset, endOffset, start, end });
        }
      } else {
        const d = parseSingleDateOrBound(trimmed, startOffset, parseErrors);
        if (d.kind === "date") {
          items.push(d);
        } else {
          parseErrors.push({
            message: `EDTF syntax error near '${trimmed}'.`,
            startOffset,
            endOffset,
          });
        }
      }
    }
    lineOffset += line.length + 1;
  }

  return { items, parseErrors };
}
