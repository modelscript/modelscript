// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom Forth parser (`parseForth`) supporting ANS/classic Forth syntax:
 * `: name ( stack -- effect ) ... ;`, `VARIABLE`, `2VARIABLE`, `CONSTANT`,
 * stack comments `( ... )`, line comments `\ ...`, string literals, and control flow.
 */

import { ForthErrorCode } from "../errors.js";
import type {
  ForthComment,
  ForthConstantDecl,
  ForthDeclaration,
  ForthParseDiagnostic,
  ForthProgram,
  ForthSpan,
  ForthTopStatement,
  ForthVariableDecl,
  ForthWordDef,
  ForthWordToken,
  ForthWordTokenKind,
} from "../types.js";

export const FORTH_STACK_OPS = new Set<string>([
  "DUP",
  "SWAP",
  "OVER",
  "DROP",
  "ROT",
  "-ROT",
  "NIP",
  "TUCK",
  "PICK",
  "ROLL",
  "2DUP",
  "2DROP",
  "2SWAP",
  "2OVER",
  "?DUP",
  ">R",
  "R>",
  "R@",
  "DEPTH",
]);

export const FORTH_ARITH_OPS = new Set<string>([
  "+",
  "-",
  "*",
  "/",
  "MOD",
  "/MOD",
  "*/",
  "*/MOD",
  "MIN",
  "MAX",
  "ABS",
  "NEGATE",
  "1+",
  "1-",
  "2*",
  "2/",
  "=",
  "<",
  ">",
  "<>",
  "0=",
  "0<",
  "0>",
  "0<>",
  "AND",
  "OR",
  "XOR",
  "INVERT",
  "LSHIFT",
  "RSHIFT",
]);

export const FORTH_MEM_OPS = new Set<string>([
  "@",
  "!",
  "+!",
  "C@",
  "C!",
  "2@",
  "2!",
  "CELLS",
  "ALLOT",
  "HERE",
  ",",
  "C,",
]);

export const FORTH_CONTROL_WORDS = new Set<string>([
  "IF",
  "ELSE",
  "THEN",
  "DO",
  "?DO",
  "LOOP",
  "+LOOP",
  "LEAVE",
  "UNLOOP",
  "I",
  "J",
  "BEGIN",
  "UNTIL",
  "WHILE",
  "REPEAT",
  "AGAIN",
  "CASE",
  "OF",
  "ENDOF",
  "ENDCASE",
  "EXIT",
]);

export const FORTH_BUILTIN_WORDS = new Set<string>([
  ...FORTH_STACK_OPS,
  ...FORTH_ARITH_OPS,
  ...FORTH_MEM_OPS,
  ...FORTH_CONTROL_WORDS,
  ".",
  ".R",
  "U.",
  "EMIT",
  "CR",
  "SPACE",
  "SPACES",
  "BL",
  "KEY",
  "TYPE",
  "COUNT",
  "TRUE",
  "FALSE",
  "HEX",
  "DECIMAL",
  "BASE",
  "EXECUTE",
  "RECURSE",
]);

interface RawToken {
  kind: "word" | "string" | "comment-line" | "comment-stack";
  text: string;
  innerText?: string | undefined;
  span: ForthSpan;
  unclosed?: boolean | undefined;
}

function parseNumberLiteral(word: string): number | undefined {
  if (/^[+-]?\d+(?:\.\d+)?$/.test(word)) {
    const val = Number(word);
    return Number.isFinite(val) ? val : undefined;
  }
  if (/^\$[0-9A-Fa-f]+$/.test(word)) {
    const val = Number.parseInt(word.slice(1), 16);
    return Number.isFinite(val) ? val : undefined;
  }
  if (/^0[xX][0-9A-Fa-f]+$/.test(word)) {
    const val = Number.parseInt(word.slice(2), 16);
    return Number.isFinite(val) ? val : undefined;
  }
  return undefined;
}

function classifyWord(text: string): { kind: ForthWordTokenKind; numericValue?: number | undefined } {
  const num = parseNumberLiteral(text);
  if (num !== undefined) {
    return { kind: "number", numericValue: num };
  }
  const upper = text.toUpperCase();
  if (FORTH_STACK_OPS.has(upper)) return { kind: "stack-op" };
  if (FORTH_ARITH_OPS.has(upper)) return { kind: "arith-op" };
  if (FORTH_MEM_OPS.has(upper)) return { kind: "mem-op" };
  if (FORTH_CONTROL_WORDS.has(upper)) return { kind: "control" };
  return { kind: "word" };
}

function parseStackEffect(commentBody: string): { inputs: string[]; outputs: string[] } {
  const parts = commentBody
    .trim()
    .split(/\s+/)
    .filter((p) => p.length > 0);
  const sepIdx = parts.indexOf("--");
  if (sepIdx === -1) {
    return { inputs: [], outputs: [] };
  }
  const inputs = parts.slice(0, sepIdx).filter((t) => !t.startsWith("\\"));
  const outputs = parts.slice(sepIdx + 1).filter((t) => !t.startsWith("\\"));
  return { inputs, outputs };
}

function tokenizeForth(text: string): RawToken[] {
  const tokens: RawToken[] = [];
  const len = text.length;
  let i = 0;
  let line = 1;
  let col = 1;

  const advanceChar = (): string => {
    const ch = text[i] ?? "";
    i++;
    if (ch === "\n") {
      line++;
      col = 1;
    } else {
      col++;
    }
    return ch;
  };

  while (i < len) {
    const ch = text[i] ?? "";
    if (/\s/.test(ch)) {
      advanceChar();
      continue;
    }

    const startOffset = i;
    const startLine = line;
    const startCol = col;

    // Line comment: `\` followed by whitespace or end-of-line/file
    const nextCh = i + 1 < len ? (text[i + 1] ?? "") : "";
    if (ch === "\\" && (i + 1 === len || /\s/.test(nextCh))) {
      let raw = "";
      while (i < len && text[i] !== "\n" && text[i] !== "\r") {
        raw += advanceChar();
      }
      tokens.push({
        kind: "comment-line",
        text: raw,
        innerText: raw.slice(1).trim(),
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
      });
      continue;
    }

    // Stack/paren comment: `(` followed by whitespace or `)`
    if (ch === "(" && (i + 1 === len || /\s/.test(nextCh) || nextCh === ")")) {
      advanceChar(); // consume '('
      let body = "";
      let closed = false;
      while (i < len) {
        const c = advanceChar();
        if (c === ")") {
          closed = true;
          break;
        }
        body += c;
      }
      tokens.push({
        kind: "comment-stack",
        text: text.slice(startOffset, i),
        innerText: body.trim(),
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
        unclosed: !closed,
      });
      continue;
    }

    // String words: `." ..."` / `S" ..."` / `C" ..."`
    if (
      (ch === "." || ch === "S" || ch === "s" || ch === "C" || ch === "c") &&
      nextCh === '"' &&
      (i + 2 === len || /[ \t]/.test(text[i + 2] ?? ""))
    ) {
      advanceChar(); // prefix
      advanceChar(); // '"'
      if (i < len && (text[i] === " " || text[i] === "\t")) {
        advanceChar();
      }
      let closed = false;
      while (i < len) {
        const c = advanceChar();
        if (c === '"') {
          closed = true;
          break;
        }
        if (c === "\n") {
          break;
        }
      }
      tokens.push({
        kind: "string",
        text: text.slice(startOffset, i),
        span: { startOffset, endOffset: i, line: startLine, col: startCol },
        unclosed: !closed,
      });
      continue;
    }

    // Regular whitespace-delimited Forth word
    let word = "";
    while (i < len && !/\s/.test(text[i] ?? "")) {
      word += advanceChar();
    }
    tokens.push({
      kind: "word",
      text: word,
      span: { startOffset, endOffset: i, line: startLine, col: startCol },
    });
  }

  return tokens;
}

/**
 * Parses a Forth source string into a structured {@link ForthProgram}.
 */
export function parseForth(text: string, uri: string = "sample.fth"): ForthProgram {
  const rawTokens = tokenizeForth(text);
  const constants: ForthConstantDecl[] = [];
  const variables: ForthVariableDecl[] = [];
  const words: ForthWordDef[] = [];
  const statements: ForthTopStatement[] = [];
  const comments: ForthComment[] = [];
  const declarations: ForthDeclaration[] = [];
  const parseDiagnostics: ForthParseDiagnostic[] = [];

  for (const tok of rawTokens) {
    if (tok.kind === "comment-line") {
      comments.push({ kind: "line", text: tok.text, span: tok.span });
    } else if (tok.kind === "comment-stack") {
      comments.push({ kind: "stack", text: tok.text, span: tok.span });
      if (tok.unclosed) {
        parseDiagnostics.push({
          code: ForthErrorCode.SYNTAX_ERROR.code,
          id: ForthErrorCode.SYNTAX_ERROR.id,
          rule: ForthErrorCode.SYNTAX_ERROR.rule,
          severity: ForthErrorCode.SYNTAX_ERROR.severity,
          message: ForthErrorCode.SYNTAX_ERROR.message("unterminated '( ... )' comment"),
          span: tok.span,
        });
      }
    } else if (tok.kind === "string" && tok.unclosed) {
      parseDiagnostics.push({
        code: ForthErrorCode.SYNTAX_ERROR.code,
        id: ForthErrorCode.SYNTAX_ERROR.id,
        rule: ForthErrorCode.SYNTAX_ERROR.rule,
        severity: ForthErrorCode.SYNTAX_ERROR.severity,
        message: ForthErrorCode.SYNTAX_ERROR.message("unterminated string literal"),
        span: tok.span,
      });
    }
  }

  let pendingTokens: ForthWordToken[] = [];
  const flushStatement = (): void => {
    if (pendingTokens.length === 0) return;
    const first = pendingTokens[0]!;
    const last = pendingTokens[pendingTokens.length - 1]!;
    statements.push({
      kind: "statement",
      tokens: pendingTokens,
      span: {
        startOffset: first.span.startOffset,
        endOffset: last.span.endOffset,
        line: first.span.line,
        col: first.span.col,
      },
    });
    pendingTokens = [];
  };

  let idx = 0;
  while (idx < rawTokens.length) {
    const tok = rawTokens[idx]!;
    if (tok.kind === "comment-line" || tok.kind === "comment-stack") {
      idx++;
      continue;
    }

    if (tok.kind === "string") {
      pendingTokens.push({ kind: "string", text: tok.text, span: tok.span });
      idx++;
      continue;
    }

    const upper = tok.text.toUpperCase();

    // Colon definition: `: name ... ;`
    if (upper === ":") {
      flushStatement();
      const startSpan = tok.span;
      idx++;
      while (
        idx < rawTokens.length &&
        (rawTokens[idx]!.kind === "comment-line" || rawTokens[idx]!.kind === "comment-stack")
      ) {
        idx++;
      }
      const nameTok = idx < rawTokens.length ? rawTokens[idx] : undefined;
      if (!nameTok || nameTok.kind !== "word" || nameTok.text === ";") {
        parseDiagnostics.push({
          code: ForthErrorCode.SYNTAX_ERROR.code,
          id: ForthErrorCode.SYNTAX_ERROR.id,
          rule: ForthErrorCode.SYNTAX_ERROR.rule,
          severity: ForthErrorCode.SYNTAX_ERROR.severity,
          message: ForthErrorCode.SYNTAX_ERROR.message("expected word name after ':'"),
          span: startSpan,
        });
        if (nameTok && nameTok.text === ";") {
          idx++;
        }
        continue;
      }
      idx++;

      const body: ForthWordToken[] = [];
      let stackEffect: string | undefined;
      let inputs: string[] = [];
      let outputs: string[] = [];
      let closed = false;
      let endSpan = nameTok.span;

      while (idx < rawTokens.length) {
        const bTok = rawTokens[idx]!;
        if (bTok.kind === "comment-line") {
          idx++;
          continue;
        }
        if (bTok.kind === "comment-stack") {
          if (body.length === 0 && stackEffect === undefined) {
            stackEffect = bTok.text;
            const parsedEffect = parseStackEffect(bTok.innerText ?? "");
            inputs = parsedEffect.inputs;
            outputs = parsedEffect.outputs;
          }
          idx++;
          continue;
        }
        if (bTok.kind === "word" && bTok.text === ";") {
          closed = true;
          endSpan = bTok.span;
          idx++;
          break;
        }
        if (bTok.kind === "string") {
          body.push({ kind: "string", text: bTok.text, span: bTok.span });
        } else {
          const classified = classifyWord(bTok.text);
          body.push({
            kind: classified.kind,
            text: bTok.text,
            ...(classified.numericValue !== undefined ? { numericValue: classified.numericValue } : {}),
            span: bTok.span,
          });
        }
        endSpan = bTok.span;
        idx++;
      }

      if (!closed) {
        parseDiagnostics.push({
          code: ForthErrorCode.SYNTAX_ERROR.code,
          id: ForthErrorCode.SYNTAX_ERROR.id,
          rule: ForthErrorCode.SYNTAX_ERROR.rule,
          severity: ForthErrorCode.SYNTAX_ERROR.severity,
          message: ForthErrorCode.SYNTAX_ERROR.message(
            `unterminated colon definition ':${" "}${nameTok.text}' (missing ';')`,
          ),
          span: startSpan,
        });
      }

      const def: ForthWordDef = {
        kind: "word-def",
        name: nameTok.text,
        ...(stackEffect !== undefined ? { stackEffect } : {}),
        inputs,
        outputs,
        body,
        span: {
          startOffset: startSpan.startOffset,
          endOffset: endSpan.endOffset,
          line: startSpan.line,
          col: startSpan.col,
        },
        nameSpan: nameTok.span,
      };
      words.push(def);
      declarations.push(def);
      continue;
    }

    // VARIABLE / 2VARIABLE
    if (upper === "VARIABLE" || upper === "2VARIABLE") {
      flushStatement();
      const cells: 1 | 2 = upper === "2VARIABLE" ? 2 : 1;
      const declKind: "variable" | "2variable" = upper === "2VARIABLE" ? "2variable" : "variable";
      const kwSpan = tok.span;
      idx++;
      while (
        idx < rawTokens.length &&
        (rawTokens[idx]!.kind === "comment-line" || rawTokens[idx]!.kind === "comment-stack")
      ) {
        idx++;
      }
      const nameTok = idx < rawTokens.length ? rawTokens[idx] : undefined;
      if (!nameTok || nameTok.kind !== "word") {
        parseDiagnostics.push({
          code: ForthErrorCode.SYNTAX_ERROR.code,
          id: ForthErrorCode.SYNTAX_ERROR.id,
          rule: ForthErrorCode.SYNTAX_ERROR.rule,
          severity: ForthErrorCode.SYNTAX_ERROR.severity,
          message: ForthErrorCode.SYNTAX_ERROR.message(`expected variable name after '${tok.text}'`),
          span: kwSpan,
        });
        continue;
      }
      idx++;
      const varDecl: ForthVariableDecl = {
        kind: declKind,
        name: nameTok.text,
        cells,
        span: {
          startOffset: kwSpan.startOffset,
          endOffset: nameTok.span.endOffset,
          line: kwSpan.line,
          col: kwSpan.col,
        },
        nameSpan: nameTok.span,
      };
      variables.push(varDecl);
      declarations.push(varDecl);
      continue;
    }

    // `<number> CONSTANT <name>`
    if (upper === "CONSTANT") {
      const prevTok = pendingTokens.length > 0 ? pendingTokens[pendingTokens.length - 1] : undefined;
      let hasValidValue = false;
      let valNum = 0;
      let rawValue = "";
      let declStart = tok.span;
      if (prevTok && prevTok.kind === "number" && prevTok.numericValue !== undefined) {
        pendingTokens.pop();
        hasValidValue = true;
        valNum = prevTok.numericValue;
        rawValue = prevTok.text;
        declStart = prevTok.span;
      }
      flushStatement();
      idx++;
      while (
        idx < rawTokens.length &&
        (rawTokens[idx]!.kind === "comment-line" || rawTokens[idx]!.kind === "comment-stack")
      ) {
        idx++;
      }
      const nameTok = idx < rawTokens.length ? rawTokens[idx] : undefined;
      if (!nameTok || nameTok.kind !== "word") {
        parseDiagnostics.push({
          code: ForthErrorCode.SYNTAX_ERROR.code,
          id: ForthErrorCode.SYNTAX_ERROR.id,
          rule: ForthErrorCode.SYNTAX_ERROR.rule,
          severity: ForthErrorCode.SYNTAX_ERROR.severity,
          message: ForthErrorCode.SYNTAX_ERROR.message("expected constant name after 'CONSTANT'"),
          span: tok.span,
        });
        continue;
      }
      idx++;
      const constDecl: ForthConstantDecl = {
        kind: "constant",
        name: nameTok.text,
        value: valNum,
        rawValue,
        hasValidValue,
        span: {
          startOffset: declStart.startOffset,
          endOffset: nameTok.span.endOffset,
          line: declStart.line,
          col: declStart.col,
        },
        nameSpan: nameTok.span,
      };
      constants.push(constDecl);
      declarations.push(constDecl);
      continue;
    }

    const classified = classifyWord(tok.text);
    pendingTokens.push({
      kind: classified.kind,
      text: tok.text,
      ...(classified.numericValue !== undefined ? { numericValue: classified.numericValue } : {}),
      span: tok.span,
    });
    idx++;
  }

  flushStatement();

  return {
    uri,
    constants,
    variables,
    words,
    statements,
    comments,
    declarations,
    parseDiagnostics,
  };
}
