// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom Recursive-Descent S-Expression Parser for IEEE 1497 Standard Delay Format (SDF).
 */

import { SdfErrorCode } from "../errors.js";
import type {
  SdfCell,
  SdfDelayBlock,
  SdfDelayTriple,
  SdfHeader,
  SdfParseDiagnostic,
  SdfPortRef,
  SdfProgram,
  SdfSpan,
  SdfTimescale,
  SdfTimescaleUnit,
  SdfTimingCheck,
  SdfTimingCheckKind,
  SdfTimingSpec,
} from "../types.js";

type TokenKind = "lparen" | "rparen" | "colon" | "string" | "atom";

interface Token {
  kind: TokenKind;
  value: string;
  raw: string;
  span: SdfSpan;
}

type SExprNode =
  | {
      kind: "atom";
      tokenKind: "string" | "atom" | "colon";
      value: string;
      raw: string;
      span: SdfSpan;
    }
  | {
      kind: "list";
      items: SExprNode[];
      span: SdfSpan;
    };

const TIMESCALE_FACTORS: Record<SdfTimescaleUnit, number> = {
  s: 1,
  ms: 1e-3,
  us: 1e-6,
  ns: 1e-9,
  ps: 1e-12,
  fs: 1e-15,
};

const TIMING_CHECK_KINDS: ReadonlySet<string> = new Set<string>([
  "SETUP",
  "HOLD",
  "SETUPHOLD",
  "RECOVERY",
  "REMOVAL",
  "WIDTH",
  "PERIOD",
  "SKEW",
  "NOCHANGE",
]);

function makeSpan(
  startOffset: number,
  endOffset: number,
  line: number,
  col: number,
  endLine: number,
  endCol: number,
): SdfSpan {
  return { startOffset, endOffset, line, col, endLine, endCol };
}

function tokenizeSdf(text: string, diagnostics: SdfParseDiagnostic[]): Token[] {
  const tokens: Token[] = [];
  const len = text.length;
  let i = 0;
  let line = 1;
  let col = 1;

  const advance = (count: number = 1): void => {
    for (let k = 0; k < count && i < len; k++) {
      if (text[i] === "\n") {
        line++;
        col = 1;
      } else {
        col++;
      }
      i++;
    }
  };

  while (i < len) {
    const ch = text[i]!;

    // Whitespace
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      advance();
      continue;
    }

    // Single-line comment // ...
    if (ch === "/" && text[i + 1] === "/") {
      while (i < len && text[i] !== "\n") {
        advance();
      }
      continue;
    }

    // Multi-line block comment /* ... */
    if (ch === "/" && text[i + 1] === "*") {
      const startOffset = i;
      const startLine = line;
      const startCol = col;
      advance(2);
      let closed = false;
      while (i < len) {
        if (text[i] === "*" && text[i + 1] === "/") {
          advance(2);
          closed = true;
          break;
        }
        advance();
      }
      if (!closed) {
        diagnostics.push({
          code: SdfErrorCode.UNCLOSED_EXPR.id,
          numericCode: SdfErrorCode.UNCLOSED_EXPR.code,
          rule: SdfErrorCode.UNCLOSED_EXPR.rule,
          severity: SdfErrorCode.UNCLOSED_EXPR.severity,
          message: SdfErrorCode.UNCLOSED_EXPR.message("unterminated /* ... */ block comment"),
          span: makeSpan(startOffset, i, startLine, startCol, line, col),
        });
      }
      continue;
    }

    const startOffset = i;
    const startLine = line;
    const startCol = col;

    if (ch === "(") {
      advance();
      tokens.push({
        kind: "lparen",
        value: "(",
        raw: "(",
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }

    if (ch === ")") {
      advance();
      tokens.push({
        kind: "rparen",
        value: ")",
        raw: ")",
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }

    if (ch === ":") {
      advance();
      tokens.push({
        kind: "colon",
        value: ":",
        raw: ":",
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }

    if (ch === '"') {
      advance();
      let value = "";
      let closed = false;
      while (i < len) {
        const cur = text[i]!;
        if (cur === "\\") {
          advance();
          if (i < len) {
            value += text[i]!;
            advance();
          }
          continue;
        }
        if (cur === '"') {
          advance();
          closed = true;
          break;
        }
        value += cur;
        advance();
      }
      const raw = text.slice(startOffset, i);
      if (!closed) {
        diagnostics.push({
          code: SdfErrorCode.UNCLOSED_EXPR.id,
          numericCode: SdfErrorCode.UNCLOSED_EXPR.code,
          rule: SdfErrorCode.UNCLOSED_EXPR.rule,
          severity: SdfErrorCode.UNCLOSED_EXPR.severity,
          message: SdfErrorCode.UNCLOSED_EXPR.message("unterminated quoted string"),
          span: makeSpan(startOffset, i, startLine, startCol, line, col),
        });
      }
      tokens.push({
        kind: "string",
        value,
        raw,
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
      continue;
    }

    // Atom token: read until whitespace or delimiter ( ) : "
    let atom = "";
    while (i < len) {
      const cur = text[i]!;
      if (
        cur === " " ||
        cur === "\t" ||
        cur === "\r" ||
        cur === "\n" ||
        cur === "(" ||
        cur === ")" ||
        cur === ":" ||
        cur === '"'
      ) {
        break;
      }
      if (cur === "/" && (text[i + 1] === "/" || text[i + 1] === "*")) {
        break;
      }
      atom += cur;
      advance();
    }

    if (atom.length > 0) {
      tokens.push({
        kind: "atom",
        value: atom,
        raw: atom,
        span: makeSpan(startOffset, i, startLine, startCol, line, col),
      });
    }
  }

  return tokens;
}

function parseSExprList(tokens: Token[], diagnostics: SdfParseDiagnostic[]): { forms: SExprNode[] } {
  let cursor = 0;

  function parseOne(): SExprNode | null {
    const tok = tokens[cursor];
    if (!tok) return null;

    if (tok.kind === "lparen") {
      const startSpan = tok.span;
      cursor++;
      const items: SExprNode[] = [];
      while (cursor < tokens.length) {
        const next = tokens[cursor]!;
        if (next.kind === "rparen") {
          cursor++;
          return {
            kind: "list",
            items,
            span: makeSpan(
              startSpan.startOffset,
              next.span.endOffset,
              startSpan.line,
              startSpan.col,
              next.span.endLine ?? next.span.line,
              next.span.endCol ?? next.span.col,
            ),
          };
        }
        const child = parseOne();
        if (child) {
          items.push(child);
        }
      }
      const last = items[items.length - 1];
      const endSpan = last ? last.span : startSpan;
      diagnostics.push({
        code: SdfErrorCode.UNCLOSED_EXPR.id,
        numericCode: SdfErrorCode.UNCLOSED_EXPR.code,
        rule: SdfErrorCode.UNCLOSED_EXPR.rule,
        severity: SdfErrorCode.UNCLOSED_EXPR.severity,
        message: SdfErrorCode.UNCLOSED_EXPR.message("missing closing ')'"),
        span: startSpan,
      });
      return {
        kind: "list",
        items,
        span: makeSpan(
          startSpan.startOffset,
          endSpan.endOffset,
          startSpan.line,
          startSpan.col,
          endSpan.endLine ?? endSpan.line,
          endSpan.endCol ?? endSpan.col,
        ),
      };
    }

    if (tok.kind === "rparen") {
      cursor++;
      diagnostics.push({
        code: SdfErrorCode.SYNTAX_ERROR.id,
        numericCode: SdfErrorCode.SYNTAX_ERROR.code,
        rule: SdfErrorCode.SYNTAX_ERROR.rule,
        severity: SdfErrorCode.SYNTAX_ERROR.severity,
        message: SdfErrorCode.SYNTAX_ERROR.message("unexpected closing ')'"),
        span: tok.span,
      });
      return null;
    }

    cursor++;
    return {
      kind: "atom",
      tokenKind: tok.kind,
      value: tok.value,
      raw: tok.raw,
      span: tok.span,
    };
  }

  const forms: SExprNode[] = [];
  while (cursor < tokens.length) {
    const node = parseOne();
    if (node) {
      forms.push(node);
    }
  }
  return { forms };
}

function getListHead(node: SExprNode): string | null {
  if (node.kind !== "list" || node.items.length === 0) return null;
  const first = node.items[0];
  if (!first || first.kind !== "atom" || first.tokenKind !== "atom") return null;
  return first.value.toUpperCase();
}

function nodeToText(node: SExprNode | undefined): string {
  if (!node) return "";
  if (node.kind === "atom") return node.value;
  return `(${node.items.map((item) => nodeToText(item)).join(" ")})`;
}

function parseNumericAtom(node: SExprNode | undefined): number | null {
  if (!node || node.kind !== "atom" || node.tokenKind !== "atom") return null;
  if (!/^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/.test(node.value)) return null;
  const n = Number(node.value);
  return Number.isFinite(n) ? n : null;
}

function parseDelayTripleFromNode(node: SExprNode, diagnostics: SdfParseDiagnostic[]): SdfDelayTriple | null {
  if (node.kind === "atom") {
    const val = parseNumericAtom(node);
    if (val === null) return null;
    return {
      min: val,
      typ: val,
      max: val,
      raw: node.raw,
      span: node.span,
    };
  }

  if (node.items.length === 0) {
    return null;
  }

  // Check if list contains colons -> (min:typ:max)
  const hasColon = node.items.some((item) => item.kind === "atom" && item.tokenKind === "colon");
  if (hasColon) {
    const slots: Array<number | null> = [];
    let currentSlot: SExprNode[] = [];
    for (const item of node.items) {
      if (item.kind === "atom" && item.tokenKind === "colon") {
        if (currentSlot.length === 0) {
          slots.push(null);
        } else if (currentSlot.length === 1) {
          const val = parseNumericAtom(currentSlot[0]);
          if (val === null) {
            diagnostics.push({
              code: SdfErrorCode.INVALID_DELAY_TRIPLE.id,
              numericCode: SdfErrorCode.INVALID_DELAY_TRIPLE.code,
              rule: SdfErrorCode.INVALID_DELAY_TRIPLE.rule,
              severity: SdfErrorCode.INVALID_DELAY_TRIPLE.severity,
              message: SdfErrorCode.INVALID_DELAY_TRIPLE.message(
                nodeToText(node),
                `non-numeric entry '${nodeToText(currentSlot[0])}'`,
              ),
              span: currentSlot[0]?.span ?? node.span,
            });
          }
          slots.push(val);
        } else {
          diagnostics.push({
            code: SdfErrorCode.INVALID_DELAY_TRIPLE.id,
            numericCode: SdfErrorCode.INVALID_DELAY_TRIPLE.code,
            rule: SdfErrorCode.INVALID_DELAY_TRIPLE.rule,
            severity: SdfErrorCode.INVALID_DELAY_TRIPLE.severity,
            message: SdfErrorCode.INVALID_DELAY_TRIPLE.message(
              nodeToText(node),
              "unexpected tokens inside delay triple",
            ),
            span: node.span,
          });
          slots.push(null);
        }
        currentSlot = [];
      } else {
        currentSlot.push(item);
      }
    }

    if (currentSlot.length === 0) {
      slots.push(null);
    } else if (currentSlot.length === 1) {
      const val = parseNumericAtom(currentSlot[0]);
      if (val === null) {
        diagnostics.push({
          code: SdfErrorCode.INVALID_DELAY_TRIPLE.id,
          numericCode: SdfErrorCode.INVALID_DELAY_TRIPLE.code,
          rule: SdfErrorCode.INVALID_DELAY_TRIPLE.rule,
          severity: SdfErrorCode.INVALID_DELAY_TRIPLE.severity,
          message: SdfErrorCode.INVALID_DELAY_TRIPLE.message(
            nodeToText(node),
            `non-numeric entry '${nodeToText(currentSlot[0])}'`,
          ),
          span: currentSlot[0]?.span ?? node.span,
        });
      }
      slots.push(val);
    } else {
      slots.push(null);
    }

    if (slots.length !== 3) {
      diagnostics.push({
        code: SdfErrorCode.INVALID_DELAY_TRIPLE.id,
        numericCode: SdfErrorCode.INVALID_DELAY_TRIPLE.code,
        rule: SdfErrorCode.INVALID_DELAY_TRIPLE.rule,
        severity: SdfErrorCode.INVALID_DELAY_TRIPLE.severity,
        message: SdfErrorCode.INVALID_DELAY_TRIPLE.message(
          nodeToText(node),
          `expected 3 colon-separated fields, got ${slots.length}`,
        ),
        span: node.span,
      });
    }

    const min = slots[0] ?? null;
    const typ = slots[1] ?? null;
    const max = slots[2] ?? null;
    return {
      min,
      typ,
      max,
      raw: `(${node.items.map((x) => (x.kind === "atom" ? x.raw : nodeToText(x))).join("")})`,
      span: node.span,
    };
  }

  // Single number wrapped in parens: (0.15)
  if (node.items.length === 1) {
    const val = parseNumericAtom(node.items[0]);
    if (val !== null) {
      return {
        min: val,
        typ: val,
        max: val,
        raw: `(${val})`,
        span: node.span,
      };
    }
  }

  return null;
}

function collectDelayTriples(nodes: SExprNode[], diagnostics: SdfParseDiagnostic[]): SdfDelayTriple[] {
  const result: SdfDelayTriple[] = [];
  for (const node of nodes) {
    if (node.kind === "list") {
      // Handle nested delay list like ((0.1:0.2:0.3) (0.2:0.3:0.4)) or direct triple (0.1:0.2:0.3)
      const direct = parseDelayTripleFromNode(node, diagnostics);
      if (direct) {
        result.push(direct);
      } else {
        for (const inner of node.items) {
          const innerTriple = parseDelayTripleFromNode(inner, diagnostics);
          if (innerTriple) {
            result.push(innerTriple);
          }
        }
      }
    } else {
      const atomTriple = parseDelayTripleFromNode(node, diagnostics);
      if (atomTriple) {
        result.push(atomTriple);
      }
    }
  }
  return result;
}

function parsePortRef(node: SExprNode | undefined): SdfPortRef | null {
  if (!node) return null;
  if (node.kind === "atom") {
    return {
      name: node.value,
      raw: node.raw,
      span: node.span,
    };
  }
  if (node.items.length >= 2 && node.items[0]?.kind === "atom") {
    const edgeKw = node.items[0].value.toLowerCase();
    if (edgeKw === "posedge" || edgeKw === "negedge") {
      const portName = nodeToText(node.items[1]);
      return {
        name: portName,
        edge: edgeKw,
        raw: `(${edgeKw} ${portName})`,
        span: node.span,
      };
    }
  }
  return {
    name: nodeToText(node),
    raw: nodeToText(node),
    span: node.span,
  };
}

function parseTimescaleNode(
  node: SExprNode & { kind: "list" },
  diagnostics: SdfParseDiagnostic[],
): { timescale?: SdfTimescale | undefined; invalidRaw?: string | undefined; invalidSpan?: SdfSpan | undefined } {
  const args = node.items.slice(1);
  const raw = args.map((a) => nodeToText(a)).join(" ");
  const match = raw.trim().match(/^([+-]?(?:\d+\.?\d*|\.\d+))\s*([A-Za-z]+)$/);
  if (!match) {
    diagnostics.push({
      code: SdfErrorCode.INVALID_TIMESCALE.id,
      numericCode: SdfErrorCode.INVALID_TIMESCALE.code,
      rule: SdfErrorCode.INVALID_TIMESCALE.rule,
      severity: SdfErrorCode.INVALID_TIMESCALE.severity,
      message: SdfErrorCode.INVALID_TIMESCALE.message(raw || "(empty)"),
      span: node.span,
    });
    return { invalidRaw: raw || "(empty)", invalidSpan: node.span };
  }

  const value = Number(match[1]);
  const unitLower = match[2]!.toLowerCase();
  if (
    !Number.isFinite(value) ||
    value <= 0 ||
    (unitLower !== "s" &&
      unitLower !== "ms" &&
      unitLower !== "us" &&
      unitLower !== "ns" &&
      unitLower !== "ps" &&
      unitLower !== "fs")
  ) {
    diagnostics.push({
      code: SdfErrorCode.INVALID_TIMESCALE.id,
      numericCode: SdfErrorCode.INVALID_TIMESCALE.code,
      rule: SdfErrorCode.INVALID_TIMESCALE.rule,
      severity: SdfErrorCode.INVALID_TIMESCALE.severity,
      message: SdfErrorCode.INVALID_TIMESCALE.message(raw),
      span: node.span,
    });
    return { invalidRaw: raw, invalidSpan: node.span };
  }

  const unit = unitLower as SdfTimescaleUnit;
  return {
    timescale: {
      value,
      unit,
      secondsPerUnit: value * TIMESCALE_FACTORS[unit],
      raw: raw.trim(),
      span: node.span,
    },
  };
}

function parseTimingSpec(node: SExprNode, diagnostics: SdfParseDiagnostic[]): SdfTimingSpec | null {
  if (node.kind !== "list") return null;
  const head = getListHead(node);
  if (head === "IOPATH") {
    const inputPort = parsePortRef(node.items[1]);
    const outputPort = parsePortRef(node.items[2]);
    if (!inputPort || !outputPort) {
      diagnostics.push({
        code: SdfErrorCode.SYNTAX_ERROR.id,
        numericCode: SdfErrorCode.SYNTAX_ERROR.code,
        rule: SdfErrorCode.SYNTAX_ERROR.rule,
        severity: SdfErrorCode.SYNTAX_ERROR.severity,
        message: SdfErrorCode.SYNTAX_ERROR.message("IOPATH requires input and output port arguments"),
        span: node.span,
      });
      return null;
    }
    return {
      kind: "IOPATH",
      inputPort,
      outputPort,
      delays: collectDelayTriples(node.items.slice(3), diagnostics),
      span: node.span,
    };
  }

  if (head === "INTERCONNECT") {
    const fromPort = parsePortRef(node.items[1]);
    const toPort = parsePortRef(node.items[2]);
    if (!fromPort || !toPort) {
      diagnostics.push({
        code: SdfErrorCode.SYNTAX_ERROR.id,
        numericCode: SdfErrorCode.SYNTAX_ERROR.code,
        rule: SdfErrorCode.SYNTAX_ERROR.rule,
        severity: SdfErrorCode.SYNTAX_ERROR.severity,
        message: SdfErrorCode.SYNTAX_ERROR.message("INTERCONNECT requires source and destination ports"),
        span: node.span,
      });
      return null;
    }
    return {
      kind: "INTERCONNECT",
      fromPort,
      toPort,
      delays: collectDelayTriples(node.items.slice(3), diagnostics),
      span: node.span,
    };
  }

  if (head === "PORT") {
    const port = parsePortRef(node.items[1]);
    if (!port) return null;
    return {
      kind: "PORT",
      port,
      delays: collectDelayTriples(node.items.slice(2), diagnostics),
      span: node.span,
    };
  }

  if (head === "DEVICE") {
    const maybePort = node.items[1];
    const isPortAtom = maybePort && maybePort.kind === "atom" && parseNumericAtom(maybePort) === null;
    const port = isPortAtom ? (parsePortRef(maybePort) ?? undefined) : undefined;
    const delayStartIdx = isPortAtom ? 2 : 1;
    return {
      kind: "DEVICE",
      port,
      delays: collectDelayTriples(node.items.slice(delayStartIdx), diagnostics),
      span: node.span,
    };
  }

  return null;
}

function parseDelayBlock(node: SExprNode & { kind: "list" }, diagnostics: SdfParseDiagnostic[]): SdfDelayBlock[] {
  const blocks: SdfDelayBlock[] = [];
  for (const child of node.items.slice(1)) {
    if (child.kind !== "list") continue;
    const mode = getListHead(child);
    if (mode === "ABSOLUTE" || mode === "INCREMENT") {
      const specs: SdfTimingSpec[] = [];
      for (const specNode of child.items.slice(1)) {
        const spec = parseTimingSpec(specNode, diagnostics);
        if (spec) specs.push(spec);
      }
      blocks.push({
        mode,
        specs,
        span: child.span,
      });
    }
  }
  return blocks;
}

function parseTimingCheckBlock(
  node: SExprNode & { kind: "list" },
  diagnostics: SdfParseDiagnostic[],
): SdfTimingCheck[] {
  const checks: SdfTimingCheck[] = [];
  for (const child of node.items.slice(1)) {
    if (child.kind !== "list") continue;
    const head = getListHead(child);
    if (!head || !TIMING_CHECK_KINDS.has(head)) continue;

    const kind = head as SdfTimingCheckKind;
    const dataPort = parsePortRef(child.items[1]);
    if (!dataPort) {
      diagnostics.push({
        code: SdfErrorCode.SYNTAX_ERROR.id,
        numericCode: SdfErrorCode.SYNTAX_ERROR.code,
        rule: SdfErrorCode.SYNTAX_ERROR.rule,
        severity: SdfErrorCode.SYNTAX_ERROR.severity,
        message: SdfErrorCode.SYNTAX_ERROR.message(`${kind} timing check requires a target port`),
        span: child.span,
      });
      continue;
    }

    // Check if items[2] is a reference port (edge or identifier) vs a delay triple
    let refPort: SdfPortRef | undefined = undefined;
    let limitStartIndex = 2;
    const third = child.items[2];
    if (third) {
      const isTripleOrNumber =
        (third.kind === "list" &&
          (third.items.some((x) => x.kind === "atom" && x.tokenKind === "colon") ||
            (third.items.length === 1 && parseNumericAtom(third.items[0]) !== null))) ||
        (third.kind === "atom" && parseNumericAtom(third) !== null);
      if (!isTripleOrNumber) {
        refPort = parsePortRef(third) ?? undefined;
        limitStartIndex = 3;
      }
    }

    const limits = collectDelayTriples(child.items.slice(limitStartIndex), diagnostics);
    checks.push({
      kind,
      dataPort,
      refPort,
      limits,
      span: child.span,
    });
  }
  return checks;
}

function parseCell(node: SExprNode & { kind: "list" }, diagnostics: SdfParseDiagnostic[]): SdfCell {
  let cellType: string | undefined = undefined;
  let instance: string | undefined = undefined;
  let cellTypeSpan: SdfSpan | undefined = undefined;
  let instanceSpan: SdfSpan | undefined = undefined;
  const delays: SdfDelayBlock[] = [];
  const timingChecks: SdfTimingCheck[] = [];

  for (const child of node.items.slice(1)) {
    if (child.kind !== "list") continue;
    const head = getListHead(child);
    if (head === "CELLTYPE") {
      cellType = child.items[1] ? nodeToText(child.items[1]) : undefined;
      cellTypeSpan = child.span;
    } else if (head === "INSTANCE") {
      instance = child.items[1] ? nodeToText(child.items[1]) : "*";
      instanceSpan = child.span;
    } else if (head === "DELAY") {
      delays.push(...parseDelayBlock(child, diagnostics));
    } else if (head === "TIMINGCHECK") {
      timingChecks.push(...parseTimingCheckBlock(child, diagnostics));
    }
  }

  return {
    cellType,
    instance,
    cellTypeSpan,
    instanceSpan,
    delays,
    timingChecks,
    span: node.span,
  };
}

/**
 * Parses an IEEE 1497 Standard Delay Format (SDF) source string into an {@link SdfProgram}.
 */
export function parseSdf(text: string, uri: string = "sample.sdf"): SdfProgram {
  const parseDiagnostics: SdfParseDiagnostic[] = [];
  const tokens = tokenizeSdf(text, parseDiagnostics);
  const { forms } = parseSExprList(tokens, parseDiagnostics);

  const header: SdfHeader = {};
  const cells: SdfCell[] = [];

  const lineCount = text.length === 0 ? 1 : text.split(/\r?\n/).length;
  const fallbackSpan = makeSpan(0, text.length, 1, 1, lineCount, 1);

  const delayFileNode = forms.find((f) => f.kind === "list" && getListHead(f) === "DELAYFILE");
  if (!delayFileNode || delayFileNode.kind !== "list") {
    if (parseDiagnostics.length === 0) {
      parseDiagnostics.push({
        code: SdfErrorCode.SYNTAX_ERROR.id,
        numericCode: SdfErrorCode.SYNTAX_ERROR.code,
        rule: SdfErrorCode.SYNTAX_ERROR.rule,
        severity: SdfErrorCode.SYNTAX_ERROR.severity,
        message: SdfErrorCode.SYNTAX_ERROR.message("expected top-level (DELAYFILE ...) block"),
        span: forms[0]?.span ?? fallbackSpan,
      });
    }
    return {
      uri,
      header,
      cells,
      parseDiagnostics,
      source: text,
      span: fallbackSpan,
    };
  }

  for (const child of delayFileNode.items.slice(1)) {
    if (child.kind !== "list") {
      parseDiagnostics.push({
        code: SdfErrorCode.SYNTAX_ERROR.id,
        numericCode: SdfErrorCode.SYNTAX_ERROR.code,
        rule: SdfErrorCode.SYNTAX_ERROR.rule,
        severity: SdfErrorCode.SYNTAX_ERROR.severity,
        message: SdfErrorCode.SYNTAX_ERROR.message(`unexpected atom '${nodeToText(child)}' inside DELAYFILE`),
        span: child.span,
      });
      continue;
    }

    const head = getListHead(child);
    switch (head) {
      case "SDFVERSION":
        header.sdfVersion = nodeToText(child.items[1]);
        break;
      case "DESIGN":
        header.design = nodeToText(child.items[1]);
        break;
      case "DATE":
        header.date = nodeToText(child.items[1]);
        break;
      case "VENDOR":
        header.vendor = nodeToText(child.items[1]);
        break;
      case "PROGRAM":
        header.program = nodeToText(child.items[1]);
        break;
      case "VERSION":
        header.version = nodeToText(child.items[1]);
        break;
      case "DIVIDER":
        header.divider = nodeToText(child.items[1]);
        break;
      case "PROCESS":
        header.process = nodeToText(child.items[1]);
        break;
      case "VOLTAGE":
        if (child.items[1]) {
          header.voltage = parseDelayTripleFromNode(child.items[1], parseDiagnostics) ?? undefined;
        }
        break;
      case "TEMPERATURE":
        if (child.items[1]) {
          header.temperature = parseDelayTripleFromNode(child.items[1], parseDiagnostics) ?? undefined;
        }
        break;
      case "TIMESCALE": {
        const parsedTs = parseTimescaleNode(child, parseDiagnostics);
        if (parsedTs.timescale) {
          header.timescale = parsedTs.timescale;
        } else if (parsedTs.invalidRaw) {
          header.invalidTimescaleRaw = parsedTs.invalidRaw;
          header.invalidTimescaleSpan = parsedTs.invalidSpan;
        }
        break;
      }
      case "CELL":
        cells.push(parseCell(child, parseDiagnostics));
        break;
      default:
        break;
    }
  }

  return {
    uri,
    header,
    cells,
    parseDiagnostics,
    source: text,
    span: delayFileNode.span,
  };
}
