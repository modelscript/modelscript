// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom line/card and expression parser for MIMIC / MIDAS (1963–1965, Wright-Patterson AFB).
 *
 * Supports:
 * - `*` card comments
 * - `CON(name, val, ...)` constants and `PAR(name, val, ...)` parameters
 * - `FIN(var, limit)`, `HDR(...)`, `OUT(...)`, and `END` control cards
 * - Algebraic expressions (`TARGET = EXPR`, including `INT(deriv, ic)` and `FNC(...)`)
 * - Positional MIDAS/MIMIC operational block cards (`TARGET  OPCODE  ARG1[, ARG2, ...]`)
 */

import { MimicErrorCode } from "../errors.js";
import type { MimicExpr, MimicParamDecl, MimicParseDiagnostic, MimicProgram, MimicSpan } from "../types.js";

interface ExprToken {
  kind: "number" | "ident" | "op" | "lparen" | "rparen" | "comma" | "eof";
  text: string;
  pos: number;
  end: number;
}

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SIGNED_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eEdD][+-]?\d+)?$/;

function makeSpan(
  startOffset: number,
  endOffset: number,
  line: number,
  col: number,
  endLine: number = line,
  endCol: number = col + Math.max(0, endOffset - startOffset),
): MimicSpan {
  return { startOffset, endOffset, line, col, endLine, endCol };
}

function parseNumericLiteral(raw: string): number {
  const normalized = raw.trim().replace(/[dD]/g, "e");
  return Number(normalized);
}

function tokenizeExpr(input: string): { tokens: ExprToken[]; error?: string | undefined } {
  const tokens: ExprToken[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    const ch = input[i]!;
    if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
      i++;
      continue;
    }

    if ((ch >= "0" && ch <= "9") || (ch === "." && i + 1 < n && input[i + 1]! >= "0" && input[i + 1]! <= "9")) {
      const start = i;
      while (i < n && input[i]! >= "0" && input[i]! <= "9") i++;
      if (i < n && input[i] === ".") {
        i++;
        while (i < n && input[i]! >= "0" && input[i]! <= "9") i++;
      }
      if (i < n && (input[i] === "e" || input[i] === "E" || input[i] === "d" || input[i] === "D")) {
        const expStart = i;
        i++;
        if (i < n && (input[i] === "+" || input[i] === "-")) i++;
        const digitsStart = i;
        while (i < n && input[i]! >= "0" && input[i]! <= "9") i++;
        if (i === digitsStart) {
          i = expStart;
        }
      }
      tokens.push({ kind: "number", text: input.slice(start, i), pos: start, end: i });
      continue;
    }

    if ((ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_") {
      const start = i;
      while (
        i < n &&
        ((input[i]! >= "A" && input[i]! <= "Z") ||
          (input[i]! >= "a" && input[i]! <= "z") ||
          (input[i]! >= "0" && input[i]! <= "9") ||
          input[i] === "_")
      ) {
        i++;
      }
      tokens.push({ kind: "ident", text: input.slice(start, i), pos: start, end: i });
      continue;
    }

    if (ch === "+" || ch === "-" || ch === "*" || ch === "/") {
      tokens.push({ kind: "op", text: ch, pos: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === "(") {
      tokens.push({ kind: "lparen", text: "(", pos: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ")") {
      tokens.push({ kind: "rparen", text: ")", pos: i, end: i + 1 });
      i++;
      continue;
    }
    if (ch === ",") {
      tokens.push({ kind: "comma", text: ",", pos: i, end: i + 1 });
      i++;
      continue;
    }

    return { tokens, error: `Unexpected character '${ch}' in expression` };
  }

  tokens.push({ kind: "eof", text: "", pos: n, end: n });
  return { tokens };
}

function parseExpression(
  input: string,
  baseOffset: number,
  line: number,
  baseCol: number,
): { expr?: MimicExpr | undefined; error?: string | undefined } {
  const lexed = tokenizeExpr(input);
  if (lexed.error) {
    return { error: lexed.error };
  }
  const tokens = lexed.tokens;
  let cursor = 0;

  const peek = (): ExprToken => tokens[cursor] ?? tokens[tokens.length - 1]!;
  const advance = (): ExprToken => {
    const tok = peek();
    if (cursor < tokens.length - 1) cursor++;
    return tok;
  };
  const spanFor = (startPos: number, endPos: number): MimicSpan =>
    makeSpan(baseOffset + startPos, baseOffset + endPos, line, baseCol + startPos, line, baseCol + endPos);

  function parseAdditive(): MimicExpr {
    let left = parseMultiplicative();
    while (peek().kind === "op" && (peek().text === "+" || peek().text === "-")) {
      const opTok = advance();
      const right = parseMultiplicative();
      left = {
        kind: "binary",
        op: opTok.text as "+" | "-",
        left,
        right,
        span: makeSpan(left.span.startOffset, right.span.endOffset, line, left.span.col, line, right.span.endCol),
      };
    }
    return left;
  }

  function parseMultiplicative(): MimicExpr {
    let left = parseUnary();
    while (peek().kind === "op" && (peek().text === "*" || peek().text === "/")) {
      const opTok = advance();
      const right = parseUnary();
      left = {
        kind: "binary",
        op: opTok.text as "*" | "/",
        left,
        right,
        span: makeSpan(left.span.startOffset, right.span.endOffset, line, left.span.col, line, right.span.endCol),
      };
    }
    return left;
  }

  function parseUnary(): MimicExpr {
    if (peek().kind === "op" && (peek().text === "+" || peek().text === "-")) {
      const opTok = advance();
      const operand = parseUnary();
      return {
        kind: "unary",
        op: opTok.text as "+" | "-",
        operand,
        span: makeSpan(
          baseOffset + opTok.pos,
          operand.span.endOffset,
          line,
          baseCol + opTok.pos,
          line,
          operand.span.endCol,
        ),
      };
    }
    return parsePrimary();
  }

  function parsePrimary(): MimicExpr {
    const tok = peek();
    if (tok.kind === "number") {
      advance();
      return {
        kind: "number",
        value: parseNumericLiteral(tok.text),
        span: spanFor(tok.pos, tok.end),
      };
    }

    if (tok.kind === "ident") {
      advance();
      if (peek().kind === "lparen") {
        advance();
        const args: MimicExpr[] = [];
        if (peek().kind !== "rparen") {
          args.push(parseAdditive());
          while (peek().kind === "comma") {
            advance();
            args.push(parseAdditive());
          }
        }
        if (peek().kind !== "rparen") {
          throw new Error(`Expected ')' after arguments to '${tok.text}'`);
        }
        const closeTok = advance();
        return {
          kind: "call",
          callee: tok.text.toUpperCase(),
          args,
          span: spanFor(tok.pos, closeTok.end),
        };
      }
      return {
        kind: "ident",
        name: tok.text.toUpperCase(),
        span: spanFor(tok.pos, tok.end),
      };
    }

    if (tok.kind === "lparen") {
      advance();
      const inner = parseAdditive();
      if (peek().kind !== "rparen") {
        throw new Error("Unclosed '(' in expression");
      }
      advance();
      return inner;
    }

    if (tok.kind === "eof") {
      throw new Error("Unexpected end of expression");
    }
    throw new Error(`Unexpected token '${tok.text}' in expression`);
  }

  try {
    const expr = parseAdditive();
    if (peek().kind !== "eof") {
      return { error: `Unexpected trailing token '${peek().text}' in expression` };
    }
    return { expr };
  } catch (err) {
    return { error: err instanceof Error ? err.message : "Invalid expression" };
  }
}

function splitTopLevelCommas(text: string): {
  parts: Array<{ text: string; offset: number }>;
  error?: string | undefined;
} {
  const parts: Array<{ text: string; offset: number }> = [];
  let depth = 0;
  let segStart = 0;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth < 0) {
        return { parts, error: "Unmatched ')' in argument list" };
      }
    } else if (ch === "," && depth === 0) {
      parts.push({ text: text.slice(segStart, i), offset: segStart });
      segStart = i + 1;
    }
  }

  if (depth !== 0) {
    return { parts, error: "Unclosed '(' in argument list" };
  }

  parts.push({ text: text.slice(segStart), offset: segStart });
  return { parts };
}

function addSyntaxDiagnostic(diagnostics: MimicParseDiagnostic[], detail: string, span: MimicSpan): void {
  diagnostics.push({
    code: MimicErrorCode.SYNTAX_ERROR.id,
    numericCode: MimicErrorCode.SYNTAX_ERROR.code,
    rule: MimicErrorCode.SYNTAX_ERROR.rule,
    severity: MimicErrorCode.SYNTAX_ERROR.severity,
    message: MimicErrorCode.SYNTAX_ERROR.message(detail),
    span,
  });
}

/**
 * Parses a MIMIC / MIDAS simulation deck into a structured `MimicProgram` IR.
 */
export function parseMimic(text: string, uri: string = "sample.mim"): MimicProgram {
  const program: MimicProgram = {
    uri,
    title: "MIMIC_PROGRAM",
    constants: [],
    parameters: [],
    equations: [],
    controls: [],
    comments: [],
    headers: [],
    outputs: [],
    hasEnd: false,
    parseDiagnostics: [],
  };

  let offset = 0;
  let lineNum = 1;
  const n = text.length;

  while (offset <= n) {
    let lineEnd = text.indexOf("\n", offset);
    if (lineEnd === -1) lineEnd = n;
    const rawWithCr = text.slice(offset, lineEnd);
    const rawLine = rawWithCr.endsWith("\r") ? rawWithCr.slice(0, -1) : rawWithCr;

    const trimmed = rawLine.trim();
    if (trimmed.length > 0) {
      const leadWs = rawLine.length - rawLine.trimStart().length;
      const lineSpan = makeSpan(
        offset + leadWs,
        offset + leadWs + trimmed.length,
        lineNum,
        leadWs + 1,
        lineNum,
        leadWs + 1 + trimmed.length,
      );

      // 1. Card comment: * ...
      if (trimmed.startsWith("*")) {
        const commentText = trimmed.slice(1).trim();
        program.comments.push({ text: commentText, span: lineSpan });
        if (program.title === "MIMIC_PROGRAM" && commentText.length > 0) {
          program.title = commentText;
        }
      } else if (/^END$/i.test(trimmed)) {
        // 2. END card
        program.hasEnd = true;
        program.controls.push({ kind: "END", span: lineSpan });
      } else {
        // 3. Control / declaration cards: CON(...), PAR(...), FIN(...), HDR(...), OUT(...)
        const cardMatch = /^(CON|PAR|FIN|HDR|OUT)\s*\((.*)\)$/i.exec(trimmed);
        if (cardMatch) {
          const cardKind = cardMatch[1]!.toUpperCase();
          const inner = cardMatch[2]!;
          const innerStartInTrimmed = trimmed.indexOf("(") + 1;
          const innerBaseOffset = offset + leadWs + innerStartInTrimmed;
          const innerBaseCol = leadWs + innerStartInTrimmed + 1;
          const split = splitTopLevelCommas(inner);
          if (split.error) {
            addSyntaxDiagnostic(program.parseDiagnostics, split.error, lineSpan);
          } else if (cardKind === "CON" || cardKind === "PAR") {
            const parts = split.parts;
            if (parts.length === 0 || (parts.length === 1 && parts[0]!.text.trim() === "") || parts.length % 2 !== 0) {
              addSyntaxDiagnostic(
                program.parseDiagnostics,
                `${cardKind} declaration expects comma-separated (name, value) pairs`,
                lineSpan,
              );
            } else {
              for (let i = 0; i < parts.length; i += 2) {
                const namePart = parts[i]!;
                const valPart = parts[i + 1]!;
                const rawName = namePart.text.trim();
                const rawVal = valPart.text.trim();
                const nameWs = namePart.text.length - namePart.text.trimStart().length;
                const valWs = valPart.text.length - valPart.text.trimStart().length;

                if (!IDENT_RE.test(rawName)) {
                  addSyntaxDiagnostic(
                    program.parseDiagnostics,
                    `Invalid ${cardKind} identifier '${rawName}'`,
                    lineSpan,
                  );
                  continue;
                }
                if (!SIGNED_NUMBER_RE.test(rawVal)) {
                  addSyntaxDiagnostic(
                    program.parseDiagnostics,
                    `Invalid numeric value '${rawVal}' for ${cardKind} '${rawName}'`,
                    lineSpan,
                  );
                  continue;
                }

                const numVal = parseNumericLiteral(rawVal);
                const nameStart = innerBaseOffset + namePart.offset + nameWs;
                const nameCol = innerBaseCol + namePart.offset + nameWs;
                const valEnd = innerBaseOffset + valPart.offset + valWs + rawVal.length;
                const valEndCol = innerBaseCol + valPart.offset + valWs + rawVal.length;
                const decl: MimicParamDecl = {
                  name: rawName.toUpperCase(),
                  value: numVal,
                  kind: cardKind,
                  span: makeSpan(nameStart, valEnd, lineNum, nameCol, lineNum, valEndCol),
                  nameSpan: makeSpan(nameStart, nameStart + rawName.length, lineNum, nameCol),
                };
                if (cardKind === "CON") {
                  program.constants.push(decl);
                } else {
                  program.parameters.push(decl);
                }
              }
            }
          } else if (cardKind === "FIN") {
            const parts = split.parts;
            if (parts.length !== 2) {
              addSyntaxDiagnostic(
                program.parseDiagnostics,
                "FIN card expects exactly 2 arguments: FIN(var, limit)",
                lineSpan,
              );
            } else {
              const varName = parts[0]!.text.trim();
              const rawLimit = parts[1]!.text.trim();
              if (!IDENT_RE.test(varName) || !SIGNED_NUMBER_RE.test(rawLimit)) {
                addSyntaxDiagnostic(
                  program.parseDiagnostics,
                  `Invalid FIN arguments '${varName}, ${rawLimit}'`,
                  lineSpan,
                );
              } else {
                const limit = parseNumericLiteral(rawLimit);
                const upperVar = varName.toUpperCase();
                program.fin = { variable: upperVar, limit, span: lineSpan };
                program.controls.push({ kind: "FIN", variable: upperVar, limit, span: lineSpan });
              }
            }
          } else {
            // HDR or OUT
            const vars: string[] = [];
            let valid = true;
            for (const part of split.parts) {
              const name = part.text.trim();
              if (!IDENT_RE.test(name)) {
                addSyntaxDiagnostic(
                  program.parseDiagnostics,
                  `Invalid identifier '${name}' in ${cardKind} card`,
                  lineSpan,
                );
                valid = false;
                break;
              }
              vars.push(name.toUpperCase());
            }
            if (valid && vars.length > 0) {
              if (cardKind === "HDR") {
                program.headers.push(vars);
                program.controls.push({ kind: "HDR", variables: vars, span: lineSpan });
              } else {
                program.outputs.push(vars);
                program.controls.push({ kind: "OUT", variables: vars, span: lineSpan });
              }
            }
          }
        } else if (/^(CON|PAR|FIN|HDR|OUT)\b/i.test(trimmed) && !trimmed.includes("=")) {
          addSyntaxDiagnostic(program.parseDiagnostics, `Malformed control card '${trimmed}'`, lineSpan);
        } else {
          // 4. Algebraic assignment: TARGET = EXPR
          const eqIdx = trimmed.indexOf("=");
          if (eqIdx !== -1) {
            const rawTarget = trimmed.slice(0, eqIdx).trim();
            const rawRhs = trimmed.slice(eqIdx + 1);
            const rhsTrimmed = rawRhs.trim();
            if (!IDENT_RE.test(rawTarget)) {
              addSyntaxDiagnostic(program.parseDiagnostics, `Invalid assignment target '${rawTarget}'`, lineSpan);
            } else if (rhsTrimmed.length === 0) {
              addSyntaxDiagnostic(
                program.parseDiagnostics,
                `Missing right-hand side expression for '${rawTarget}'`,
                lineSpan,
              );
            } else {
              const rhsWs = rawRhs.length - rawRhs.trimStart().length;
              const rhsOffset = offset + leadWs + eqIdx + 1 + rhsWs;
              const rhsCol = leadWs + eqIdx + 1 + rhsWs + 1;
              const parsed = parseExpression(rhsTrimmed, rhsOffset, lineNum, rhsCol);
              if (parsed.error || !parsed.expr) {
                addSyntaxDiagnostic(program.parseDiagnostics, parsed.error ?? "Invalid expression", lineSpan);
              } else {
                const targetSpan = makeSpan(offset + leadWs, offset + leadWs + rawTarget.length, lineNum, leadWs + 1);
                program.equations.push({
                  kind: "assignment",
                  target: rawTarget.toUpperCase(),
                  expr: parsed.expr,
                  span: lineSpan,
                  targetSpan,
                });
              }
            }
          } else {
            // 5. MIDAS / MIMIC positional block card: TARGET  OPCODE  ARG1[, ARG2, ...]
            const blockMatch = /^([A-Za-z_][A-Za-z0-9_]*)\s+([A-Za-z_][A-Za-z0-9_]*)(?:\s+(.*))?$/.exec(trimmed);
            if (!blockMatch) {
              addSyntaxDiagnostic(program.parseDiagnostics, `Unrecognized MIMIC statement '${trimmed}'`, lineSpan);
            } else {
              const target = blockMatch[1]!.toUpperCase();
              const opcode = blockMatch[2]!.toUpperCase();
              const rawArgs = blockMatch[3];
              if (!rawArgs || rawArgs.trim().length === 0) {
                addSyntaxDiagnostic(
                  program.parseDiagnostics,
                  `Missing operand(s) for block '${target} ${opcode}'`,
                  lineSpan,
                );
              } else {
                const targetSpan = makeSpan(
                  offset + leadWs,
                  offset + leadWs + blockMatch[1]!.length,
                  lineNum,
                  leadWs + 1,
                );
                const opcodeRelStart = trimmed.indexOf(blockMatch[2]!, blockMatch[1]!.length);
                const opcodeSpan = makeSpan(
                  offset + leadWs + opcodeRelStart,
                  offset + leadWs + opcodeRelStart + blockMatch[2]!.length,
                  lineNum,
                  leadWs + opcodeRelStart + 1,
                );

                const argsRelStart = trimmed.indexOf(rawArgs, opcodeRelStart + blockMatch[2]!.length);
                const argsBaseOffset = offset + leadWs + argsRelStart;
                const argsBaseCol = leadWs + argsRelStart + 1;
                const split = splitTopLevelCommas(rawArgs);
                if (split.error) {
                  addSyntaxDiagnostic(program.parseDiagnostics, split.error, lineSpan);
                } else {
                  const args: MimicExpr[] = [];
                  let argsOk = true;
                  for (const part of split.parts) {
                    const partTrimmed = part.text.trim();
                    if (partTrimmed.length === 0) {
                      addSyntaxDiagnostic(
                        program.parseDiagnostics,
                        `Empty argument in block '${target} ${opcode}'`,
                        lineSpan,
                      );
                      argsOk = false;
                      break;
                    }
                    const partWs = part.text.length - part.text.trimStart().length;
                    const parsed = parseExpression(
                      partTrimmed,
                      argsBaseOffset + part.offset + partWs,
                      lineNum,
                      argsBaseCol + part.offset + partWs,
                    );
                    if (parsed.error || !parsed.expr) {
                      addSyntaxDiagnostic(
                        program.parseDiagnostics,
                        parsed.error ?? `Invalid argument '${partTrimmed}'`,
                        lineSpan,
                      );
                      argsOk = false;
                      break;
                    }
                    args.push(parsed.expr);
                  }
                  if (argsOk) {
                    program.equations.push({
                      kind: "block",
                      target,
                      opcode,
                      args,
                      span: lineSpan,
                      targetSpan,
                      opcodeSpan,
                    });
                  }
                }
              }
            }
          }
        }
      }
    }

    if (lineEnd >= n) break;
    offset = lineEnd + 1;
    lineNum++;
  }

  return program;
}
