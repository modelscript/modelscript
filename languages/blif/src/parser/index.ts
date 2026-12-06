// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom parser for Berkeley BLIF (Berkeley Logic Interchange Format, UC Berkeley SIS).
 *
 * Supports `.model`, `.inputs`, `.outputs`, `.clock`, `.names` (with PLA cubes),
 * `.latch`, `.subckt`, `.exdc`, `.end`, `#` comments, and `\` line continuations.
 */

import { BlifErrorCode } from "../errors.js";
import type {
  BlifComment,
  BlifLatch,
  BlifLatchType,
  BlifModel,
  BlifNamesGate,
  BlifParseDiagnostic,
  BlifProgram,
  BlifSignalDecl,
  BlifSignalKind,
  BlifSpan,
  BlifSubckt,
  BlifSubcktBinding,
} from "../types.js";

interface TokenWithSpan {
  text: string;
  span: BlifSpan;
}

interface LogicalLine {
  tokens: TokenWithSpan[];
  span: BlifSpan;
}

const VALID_LATCH_TYPES = new Set<string>(["fe", "re", "ah", "al", "as"]);

function isValidLatchType(value: string): value is BlifLatchType {
  return VALID_LATCH_TYPES.has(value);
}

function tokenizeSlice(slice: string, baseOffset: number, lineNum: number, baseCol: number): TokenWithSpan[] {
  const out: TokenWithSpan[] = [];
  let i = 0;
  while (i < slice.length) {
    while (i < slice.length && (slice[i] === " " || slice[i] === "\t")) {
      i++;
    }
    if (i >= slice.length) break;
    const start = i;
    while (i < slice.length && slice[i] !== " " && slice[i] !== "\t") {
      i++;
    }
    const text = slice.slice(start, i);
    out.push({
      text,
      span: {
        startOffset: baseOffset + start,
        endOffset: baseOffset + i,
        line: lineNum,
        col: baseCol + start,
      },
    });
  }
  return out;
}

function collectLogicalLines(text: string): { lines: LogicalLine[]; comments: BlifComment[] } {
  const lines: LogicalLine[] = [];
  const comments: BlifComment[] = [];

  let offset = 0;
  let lineNum = 1;
  let pendingTokens: TokenWithSpan[] | null = null;
  let pendingSpan: BlifSpan | null = null;

  const n = text.length;
  while (offset <= n) {
    if (offset === n) break;
    let lineEnd = text.indexOf("\n", offset);
    if (lineEnd === -1) lineEnd = n;

    let rawEnd = lineEnd;
    if (rawEnd > offset && text[rawEnd - 1] === "\r") {
      rawEnd--;
    }

    const rawLine = text.slice(offset, rawEnd);
    const hashIdx = rawLine.indexOf("#");
    let codePart = rawLine;
    if (hashIdx !== -1) {
      const commentText = rawLine.slice(hashIdx);
      comments.push({
        text: commentText,
        span: {
          startOffset: offset + hashIdx,
          endOffset: rawEnd,
          line: lineNum,
          col: hashIdx + 1,
        },
      });
      codePart = rawLine.slice(0, hashIdx);
    }

    const trimmedEnd = codePart.replace(/[ \t]+$/, "");
    const hasContinuation = trimmedEnd.endsWith("\\");
    const effectiveCode = hasContinuation ? trimmedEnd.slice(0, -1) : trimmedEnd;
    const lineTokens = tokenizeSlice(effectiveCode, offset, lineNum, 1);

    if (pendingTokens !== null && pendingSpan !== null) {
      pendingTokens.push(...lineTokens);
      const lastTok = pendingTokens[pendingTokens.length - 1];
      pendingSpan = {
        startOffset: pendingSpan.startOffset,
        endOffset: lastTok ? lastTok.span.endOffset : offset + effectiveCode.length,
        line: pendingSpan.line,
        col: pendingSpan.col,
      };
      if (!hasContinuation) {
        if (pendingTokens.length > 0) {
          lines.push({ tokens: pendingTokens, span: pendingSpan });
        }
        pendingTokens = null;
        pendingSpan = null;
      }
    } else if (lineTokens.length > 0 || hasContinuation) {
      const firstTok = lineTokens[0];
      const lastTok = lineTokens[lineTokens.length - 1];
      const lineSpan: BlifSpan = {
        startOffset: firstTok ? firstTok.span.startOffset : offset,
        endOffset: lastTok ? lastTok.span.endOffset : offset + effectiveCode.length,
        line: lineNum,
        col: firstTok ? firstTok.span.col : 1,
      };
      if (hasContinuation) {
        pendingTokens = [...lineTokens];
        pendingSpan = lineSpan;
      } else {
        lines.push({ tokens: lineTokens, span: lineSpan });
      }
    }

    offset = lineEnd + 1;
    lineNum++;
    if (lineEnd === n) break;
  }

  if (pendingTokens !== null && pendingSpan !== null && pendingTokens.length > 0) {
    lines.push({ tokens: pendingTokens, span: pendingSpan });
  }

  return { lines, comments };
}

function makeParseDiag(
  entry: { code: number; id: string; rule: string; severity: "error" | "warning" | "info" },
  message: string,
  span: BlifSpan,
): BlifParseDiagnostic {
  return {
    code: entry.code,
    id: entry.id,
    rule: entry.rule,
    severity: entry.severity,
    message,
    span,
  };
}

/**
 * Parses Berkeley BLIF source text into a structured {@link BlifProgram}.
 */
export function parseBlif(text: string, uri: string = "sample.blif"): BlifProgram {
  const { lines, comments } = collectLogicalLines(text);
  const models: BlifModel[] = [];
  const parseDiagnostics: BlifParseDiagnostic[] = [];

  let currentModel: BlifModel | null = null;
  let activeNames: BlifNamesGate | null = null;
  let inExdc = false;

  const pushSignalDecls = (target: BlifSignalDecl[], kind: BlifSignalKind, argTokens: TokenWithSpan[]): void => {
    for (const tok of argTokens) {
      target.push({ name: tok.text, kind, span: tok.span });
    }
  };

  for (const line of lines) {
    const head = line.tokens[0];
    if (!head) continue;

    if (head.text.startsWith(".")) {
      const directive = head.text.toLowerCase();
      const args = line.tokens.slice(1);

      if (directive === ".model") {
        if (currentModel !== null) {
          models.push(currentModel);
        }
        const nameTok = args[0];
        if (!nameTok) {
          parseDiagnostics.push(
            makeParseDiag(
              BlifErrorCode.SYNTAX_ERROR,
              BlifErrorCode.SYNTAX_ERROR.message("'.model' requires a circuit model name"),
              line.span,
            ),
          );
        } else if (args.length > 1) {
          parseDiagnostics.push(
            makeParseDiag(
              BlifErrorCode.SYNTAX_ERROR,
              BlifErrorCode.SYNTAX_ERROR.message("'.model' accepts exactly one model name"),
              line.span,
            ),
          );
        }
        currentModel = {
          name: nameTok ? nameTok.text : "unnamed_model",
          inputs: [],
          outputs: [],
          clocks: [],
          names: [],
          latches: [],
          subckts: [],
          hasExdc: false,
          hasEnd: false,
          span: line.span,
        };
        activeNames = null;
        inExdc = false;
        continue;
      }

      if (currentModel === null) {
        parseDiagnostics.push(
          makeParseDiag(BlifErrorCode.MISSING_MODEL, BlifErrorCode.MISSING_MODEL.message(head.text), line.span),
        );
        continue;
      }

      if (directive === ".end") {
        currentModel.hasEnd = true;
        currentModel.endSpan = line.span;
        models.push(currentModel);
        currentModel = null;
        activeNames = null;
        inExdc = false;
        continue;
      }

      if (directive === ".exdc") {
        currentModel.hasExdc = true;
        activeNames = null;
        inExdc = true;
        continue;
      }

      if (directive === ".inputs") {
        activeNames = null;
        if (!inExdc) {
          pushSignalDecls(currentModel.inputs, "input", args);
        }
        continue;
      }

      if (directive === ".outputs") {
        activeNames = null;
        if (!inExdc) {
          pushSignalDecls(currentModel.outputs, "output", args);
        }
        continue;
      }

      if (directive === ".clock") {
        activeNames = null;
        if (!inExdc) {
          pushSignalDecls(currentModel.clocks, "clock", args);
        }
        continue;
      }

      if (directive === ".names") {
        if (args.length === 0) {
          activeNames = null;
          parseDiagnostics.push(
            makeParseDiag(
              BlifErrorCode.SYNTAX_ERROR,
              BlifErrorCode.SYNTAX_ERROR.message("'.names' requires at least an output signal name"),
              line.span,
            ),
          );
          continue;
        }
        const outTok = args[args.length - 1]!;
        const inToks = args.slice(0, -1);
        const gate: BlifNamesGate = {
          inputs: inToks.map((t) => t.text),
          output: outTok.text,
          cubes: [],
          span: line.span,
        };
        if (!inExdc) {
          currentModel.names.push(gate);
        }
        activeNames = gate;
        continue;
      }

      if (directive === ".latch") {
        activeNames = null;
        if (args.length < 2 || args.length > 5) {
          parseDiagnostics.push(
            makeParseDiag(
              BlifErrorCode.SYNTAX_ERROR,
              BlifErrorCode.SYNTAX_ERROR.message("'.latch' requires '<input> <output> [<type> <control>] [<init>]'"),
              line.span,
            ),
          );
          continue;
        }
        const inTok = args[0]!;
        const outTok = args[1]!;
        const latch: BlifLatch = {
          input: inTok.text,
          output: outTok.text,
          span: line.span,
        };

        if (args.length === 3) {
          const initTok = args[2]!;
          if (/^-?\d+$/.test(initTok.text)) {
            latch.initValue = Number(initTok.text);
          } else {
            parseDiagnostics.push(
              makeParseDiag(
                BlifErrorCode.SYNTAX_ERROR,
                BlifErrorCode.SYNTAX_ERROR.message(
                  `Unexpected token '${initTok.text}' in 3-argument '.latch' directive`,
                ),
                initTok.span,
              ),
            );
          }
        } else if (args.length === 4 || args.length === 5) {
          const typeTok = args[2]!;
          const ctrlTok = args[3]!;
          const lowerType = typeTok.text.toLowerCase();
          if (isValidLatchType(lowerType)) {
            latch.latchType = lowerType;
          } else {
            latch.rawLatchType = typeTok.text;
          }
          latch.control = ctrlTok.text;
          if (args.length === 5) {
            const initTok = args[4]!;
            if (/^-?\d+$/.test(initTok.text)) {
              latch.initValue = Number(initTok.text);
            } else {
              parseDiagnostics.push(
                makeParseDiag(
                  BlifErrorCode.SYNTAX_ERROR,
                  BlifErrorCode.SYNTAX_ERROR.message(`Invalid initial value '${initTok.text}' in '.latch' directive`),
                  initTok.span,
                ),
              );
            }
          }
        }

        if (!inExdc) {
          currentModel.latches.push(latch);
        }
        continue;
      }

      if (directive === ".subckt") {
        activeNames = null;
        const modelTok = args[0];
        if (!modelTok) {
          parseDiagnostics.push(
            makeParseDiag(
              BlifErrorCode.SYNTAX_ERROR,
              BlifErrorCode.SYNTAX_ERROR.message("'.subckt' requires a target model name"),
              line.span,
            ),
          );
          continue;
        }
        const bindings: BlifSubcktBinding[] = [];
        for (const bindTok of args.slice(1)) {
          const eqIdx = bindTok.text.indexOf("=");
          if (eqIdx <= 0 || eqIdx === bindTok.text.length - 1) {
            parseDiagnostics.push(
              makeParseDiag(
                BlifErrorCode.SYNTAX_ERROR,
                BlifErrorCode.SYNTAX_ERROR.message(
                  `Expected '<formal>=<actual>' port binding in '.subckt', found '${bindTok.text}'`,
                ),
                bindTok.span,
              ),
            );
            continue;
          }
          bindings.push({
            formal: bindTok.text.slice(0, eqIdx),
            actual: bindTok.text.slice(eqIdx + 1),
            span: bindTok.span,
          });
        }
        const subckt: BlifSubckt = {
          modelName: modelTok.text,
          bindings,
          span: line.span,
        };
        if (!inExdc) {
          currentModel.subckts.push(subckt);
        }
        continue;
      }

      // Unknown dot-directive
      activeNames = null;
      parseDiagnostics.push(
        makeParseDiag(
          BlifErrorCode.SYNTAX_ERROR,
          BlifErrorCode.SYNTAX_ERROR.message(`Unrecognized BLIF directive '${head.text}'`),
          head.span,
        ),
      );
      continue;
    }

    // Non-directive line: must be a PLA truth-table cube inside an active `.names` gate
    if (inExdc) {
      continue;
    }
    if (currentModel === null) {
      parseDiagnostics.push(
        makeParseDiag(BlifErrorCode.MISSING_MODEL, BlifErrorCode.MISSING_MODEL.message(head.text), line.span),
      );
      continue;
    }
    if (activeNames === null) {
      parseDiagnostics.push(
        makeParseDiag(
          BlifErrorCode.SYNTAX_ERROR,
          BlifErrorCode.SYNTAX_ERROR.message(`Unexpected PLA cube or token '${head.text}' outside '.names'`),
          line.span,
        ),
      );
      continue;
    }

    if (activeNames.inputs.length === 0) {
      if (line.tokens.length === 1) {
        activeNames.cubes.push({
          inputs: "",
          output: head.text,
          span: line.span,
        });
      } else if (line.tokens.length === 2) {
        activeNames.cubes.push({
          inputs: head.text,
          output: line.tokens[1]!.text,
          span: line.span,
        });
      } else {
        parseDiagnostics.push(
          makeParseDiag(
            BlifErrorCode.SYNTAX_ERROR,
            BlifErrorCode.SYNTAX_ERROR.message(
              `Expected single output cube value for constant '.names ${activeNames.output}'`,
            ),
            line.span,
          ),
        );
      }
      continue;
    }

    if (line.tokens.length !== 2) {
      parseDiagnostics.push(
        makeParseDiag(
          BlifErrorCode.SYNTAX_ERROR,
          BlifErrorCode.SYNTAX_ERROR.message(
            `Expected '<input-cube> <output>' row in '.names ... ${activeNames.output}'`,
          ),
          line.span,
        ),
      );
      continue;
    }

    activeNames.cubes.push({
      inputs: head.text,
      output: line.tokens[1]!.text,
      span: line.span,
    });
  }

  if (currentModel !== null) {
    models.push(currentModel);
  }

  return {
    uri,
    models,
    comments,
    parseDiagnostics,
  };
}
