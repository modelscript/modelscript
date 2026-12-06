// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static domain linter for Forth (`FTH1001`–`FTH4001`).
 */

import { ForthErrorCode, type ForthDiagnosticSeverity } from "../errors.js";
import { FORTH_BUILTIN_WORDS, parseForth } from "../parser/index.js";
import type { ForthProgram, ForthSpan, ForthWordDef, ForthWordToken } from "../types.js";

export interface ForthDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: ForthDiagnosticSeverity;
  message: string;
  span: ForthSpan;
}

interface StackEffectDelta {
  needs: number;
  delta: number;
}

const BUILTIN_STACK_EFFECTS: Record<string, StackEffectDelta> = {
  DUP: { needs: 1, delta: 1 },
  "?DUP": { needs: 1, delta: 0 },
  DROP: { needs: 1, delta: -1 },
  SWAP: { needs: 2, delta: 0 },
  OVER: { needs: 2, delta: 1 },
  ROT: { needs: 3, delta: 0 },
  "-ROT": { needs: 3, delta: 0 },
  NIP: { needs: 2, delta: -1 },
  TUCK: { needs: 2, delta: 1 },
  "2DUP": { needs: 2, delta: 2 },
  "2DROP": { needs: 2, delta: -2 },
  "2SWAP": { needs: 4, delta: 0 },
  "2OVER": { needs: 4, delta: 2 },
  ">R": { needs: 1, delta: -1 },
  "R>": { needs: 0, delta: 1 },
  "R@": { needs: 0, delta: 1 },
  DEPTH: { needs: 0, delta: 1 },
  "+": { needs: 2, delta: -1 },
  "-": { needs: 2, delta: -1 },
  "*": { needs: 2, delta: -1 },
  "/": { needs: 2, delta: -1 },
  MOD: { needs: 2, delta: -1 },
  "/MOD": { needs: 2, delta: 0 },
  "*/": { needs: 3, delta: -2 },
  "*/MOD": { needs: 3, delta: -1 },
  MIN: { needs: 2, delta: -1 },
  MAX: { needs: 2, delta: -1 },
  ABS: { needs: 1, delta: 0 },
  NEGATE: { needs: 1, delta: 0 },
  "1+": { needs: 1, delta: 0 },
  "1-": { needs: 1, delta: 0 },
  "2*": { needs: 1, delta: 0 },
  "2/": { needs: 1, delta: 0 },
  "=": { needs: 2, delta: -1 },
  "<": { needs: 2, delta: -1 },
  ">": { needs: 2, delta: -1 },
  "<>": { needs: 2, delta: -1 },
  "0=": { needs: 1, delta: 0 },
  "0<": { needs: 1, delta: 0 },
  "0>": { needs: 1, delta: 0 },
  "0<>": { needs: 1, delta: 0 },
  AND: { needs: 2, delta: -1 },
  OR: { needs: 2, delta: -1 },
  XOR: { needs: 2, delta: -1 },
  INVERT: { needs: 1, delta: 0 },
  LSHIFT: { needs: 2, delta: -1 },
  RSHIFT: { needs: 2, delta: -1 },
  "@": { needs: 1, delta: 0 },
  "C@": { needs: 1, delta: 0 },
  "2@": { needs: 1, delta: 1 },
  "!": { needs: 2, delta: -2 },
  "+!": { needs: 2, delta: -2 },
  "C!": { needs: 2, delta: -2 },
  "2!": { needs: 3, delta: -3 },
  CELLS: { needs: 1, delta: 0 },
  ALLOT: { needs: 1, delta: -1 },
  HERE: { needs: 0, delta: 1 },
  ",": { needs: 1, delta: -1 },
  "C,": { needs: 1, delta: -1 },
  ".": { needs: 1, delta: -1 },
  "U.": { needs: 1, delta: -1 },
  ".R": { needs: 2, delta: -2 },
  EMIT: { needs: 1, delta: -1 },
  CR: { needs: 0, delta: 0 },
  SPACE: { needs: 0, delta: 0 },
  SPACES: { needs: 1, delta: -1 },
  BL: { needs: 0, delta: 1 },
  KEY: { needs: 0, delta: 1 },
  TRUE: { needs: 0, delta: 1 },
  FALSE: { needs: 0, delta: 1 },
  I: { needs: 0, delta: 1 },
  J: { needs: 0, delta: 1 },
};

function checkControlFlowBalance(tokens: ForthWordToken[], diagnostics: ForthDiagnostic[]): boolean {
  const stack: Array<{ kind: "IF" | "ELSE" | "DO" | "BEGIN" | "CASE"; span: ForthSpan }> = [];
  let balanced = true;

  for (const tok of tokens) {
    if (tok.kind !== "control") continue;
    const upper = tok.text.toUpperCase();
    if (upper === "IF") {
      stack.push({ kind: "IF", span: tok.span });
    } else if (upper === "ELSE") {
      const top = stack[stack.length - 1];
      if (!top || top.kind !== "IF") {
        balanced = false;
        diagnostics.push({
          code: ForthErrorCode.UNBALANCED_CONTROL_FLOW.code,
          id: ForthErrorCode.UNBALANCED_CONTROL_FLOW.id,
          rule: ForthErrorCode.UNBALANCED_CONTROL_FLOW.rule,
          severity: ForthErrorCode.UNBALANCED_CONTROL_FLOW.severity,
          message: ForthErrorCode.UNBALANCED_CONTROL_FLOW.message("'ELSE' without matching 'IF'"),
          span: tok.span,
        });
      } else {
        stack[stack.length - 1] = { kind: "ELSE", span: tok.span };
      }
    } else if (upper === "THEN") {
      const top = stack.pop();
      if (!top || (top.kind !== "IF" && top.kind !== "ELSE")) {
        balanced = false;
        diagnostics.push({
          code: ForthErrorCode.UNBALANCED_CONTROL_FLOW.code,
          id: ForthErrorCode.UNBALANCED_CONTROL_FLOW.id,
          rule: ForthErrorCode.UNBALANCED_CONTROL_FLOW.rule,
          severity: ForthErrorCode.UNBALANCED_CONTROL_FLOW.severity,
          message: ForthErrorCode.UNBALANCED_CONTROL_FLOW.message("'THEN' without matching 'IF'"),
          span: tok.span,
        });
      }
    } else if (upper === "DO" || upper === "?DO") {
      stack.push({ kind: "DO", span: tok.span });
    } else if (upper === "LOOP" || upper === "+LOOP") {
      const top = stack.pop();
      if (!top || top.kind !== "DO") {
        balanced = false;
        diagnostics.push({
          code: ForthErrorCode.UNBALANCED_CONTROL_FLOW.code,
          id: ForthErrorCode.UNBALANCED_CONTROL_FLOW.id,
          rule: ForthErrorCode.UNBALANCED_CONTROL_FLOW.rule,
          severity: ForthErrorCode.UNBALANCED_CONTROL_FLOW.severity,
          message: ForthErrorCode.UNBALANCED_CONTROL_FLOW.message(`'${tok.text}' without matching 'DO'`),
          span: tok.span,
        });
      }
    } else if (upper === "BEGIN") {
      stack.push({ kind: "BEGIN", span: tok.span });
    } else if (upper === "UNTIL" || upper === "AGAIN" || upper === "REPEAT") {
      const top = stack.pop();
      if (!top || top.kind !== "BEGIN") {
        balanced = false;
        diagnostics.push({
          code: ForthErrorCode.UNBALANCED_CONTROL_FLOW.code,
          id: ForthErrorCode.UNBALANCED_CONTROL_FLOW.id,
          rule: ForthErrorCode.UNBALANCED_CONTROL_FLOW.rule,
          severity: ForthErrorCode.UNBALANCED_CONTROL_FLOW.severity,
          message: ForthErrorCode.UNBALANCED_CONTROL_FLOW.message(`'${tok.text}' without matching 'BEGIN'`),
          span: tok.span,
        });
      }
    } else if (upper === "CASE") {
      stack.push({ kind: "CASE", span: tok.span });
    } else if (upper === "ENDCASE") {
      const top = stack.pop();
      if (!top || top.kind !== "CASE") {
        balanced = false;
        diagnostics.push({
          code: ForthErrorCode.UNBALANCED_CONTROL_FLOW.code,
          id: ForthErrorCode.UNBALANCED_CONTROL_FLOW.id,
          rule: ForthErrorCode.UNBALANCED_CONTROL_FLOW.rule,
          severity: ForthErrorCode.UNBALANCED_CONTROL_FLOW.severity,
          message: ForthErrorCode.UNBALANCED_CONTROL_FLOW.message("'ENDCASE' without matching 'CASE'"),
          span: tok.span,
        });
      }
    }
  }

  for (const unclosed of stack) {
    balanced = false;
    diagnostics.push({
      code: ForthErrorCode.UNBALANCED_CONTROL_FLOW.code,
      id: ForthErrorCode.UNBALANCED_CONTROL_FLOW.id,
      rule: ForthErrorCode.UNBALANCED_CONTROL_FLOW.rule,
      severity: ForthErrorCode.UNBALANCED_CONTROL_FLOW.severity,
      message: ForthErrorCode.UNBALANCED_CONTROL_FLOW.message(`unclosed '${unclosed.kind}' block`),
      span: unclosed.span,
    });
  }

  return balanced;
}

function checkWordStackDepth(
  word: ForthWordDef,
  declaredValues: Set<string>,
  wordSignatures: Map<string, StackEffectDelta>,
  diagnostics: ForthDiagnostic[],
): void {
  let depth = word.inputs.length;
  const ifDepthStack: number[] = [];

  for (const tok of word.body) {
    const upper = tok.text.toUpperCase();

    if (tok.kind === "number" || tok.kind === "string") {
      depth += 1;
      continue;
    }

    if (tok.kind === "control") {
      if (upper === "IF") {
        if (depth < 1) {
          diagnostics.push({
            code: ForthErrorCode.STACK_UNDERFLOW.code,
            id: ForthErrorCode.STACK_UNDERFLOW.id,
            rule: ForthErrorCode.STACK_UNDERFLOW.rule,
            severity: ForthErrorCode.STACK_UNDERFLOW.severity,
            message: ForthErrorCode.STACK_UNDERFLOW.message(word.name, tok.text),
            span: tok.span,
          });
          return;
        }
        depth -= 1;
        ifDepthStack.push(depth);
      } else if (upper === "ELSE") {
        const saved = ifDepthStack[ifDepthStack.length - 1];
        if (saved !== undefined) {
          depth = saved;
        }
      } else if (upper === "THEN") {
        ifDepthStack.pop();
      } else if (upper === "DO" || upper === "?DO") {
        if (depth < 2) {
          diagnostics.push({
            code: ForthErrorCode.STACK_UNDERFLOW.code,
            id: ForthErrorCode.STACK_UNDERFLOW.id,
            rule: ForthErrorCode.STACK_UNDERFLOW.rule,
            severity: ForthErrorCode.STACK_UNDERFLOW.severity,
            message: ForthErrorCode.STACK_UNDERFLOW.message(word.name, tok.text),
            span: tok.span,
          });
          return;
        }
        depth -= 2;
      } else if (upper === "+LOOP") {
        if (depth < 1) {
          diagnostics.push({
            code: ForthErrorCode.STACK_UNDERFLOW.code,
            id: ForthErrorCode.STACK_UNDERFLOW.id,
            rule: ForthErrorCode.STACK_UNDERFLOW.rule,
            severity: ForthErrorCode.STACK_UNDERFLOW.severity,
            message: ForthErrorCode.STACK_UNDERFLOW.message(word.name, tok.text),
            span: tok.span,
          });
          return;
        }
        depth -= 1;
      } else if (upper === "I" || upper === "J") {
        depth += 1;
      }
      continue;
    }

    const builtinEffect = BUILTIN_STACK_EFFECTS[upper];
    if (builtinEffect !== undefined) {
      if (depth < builtinEffect.needs) {
        diagnostics.push({
          code: ForthErrorCode.STACK_UNDERFLOW.code,
          id: ForthErrorCode.STACK_UNDERFLOW.id,
          rule: ForthErrorCode.STACK_UNDERFLOW.rule,
          severity: ForthErrorCode.STACK_UNDERFLOW.severity,
          message: ForthErrorCode.STACK_UNDERFLOW.message(word.name, tok.text),
          span: tok.span,
        });
        return;
      }
      depth += builtinEffect.delta;
      continue;
    }

    if (declaredValues.has(upper)) {
      depth += 1;
      continue;
    }

    const sig = wordSignatures.get(upper);
    if (sig !== undefined) {
      if (depth < sig.needs) {
        diagnostics.push({
          code: ForthErrorCode.STACK_UNDERFLOW.code,
          id: ForthErrorCode.STACK_UNDERFLOW.id,
          rule: ForthErrorCode.STACK_UNDERFLOW.rule,
          severity: ForthErrorCode.STACK_UNDERFLOW.severity,
          message: ForthErrorCode.STACK_UNDERFLOW.message(word.name, tok.text),
          span: tok.span,
        });
        return;
      }
      depth += sig.delta;
    }
  }
}

/**
 * Runs Forth domain lint checks (`FTH1001`–`FTH4001`) on raw source or a parsed {@link ForthProgram}.
 */
export function lintForth(textOrProgram: string | ForthProgram): ForthDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseForth(textOrProgram) : textOrProgram;
  const diagnostics: ForthDiagnostic[] = [];

  // 1. Forward parser syntax diagnostics (FTH1001)
  for (const err of program.parseDiagnostics) {
    diagnostics.push({ ...err });
  }

  // 2. Duplicate symbols (FTH2001) & invalid CONSTANT initializers (FTH3001)
  const seenSymbols = new Map<string, string>();
  const declaredValues = new Set<string>();
  const definedWords = new Set<string>();
  const wordSignatures = new Map<string, StackEffectDelta>();

  for (const c of program.constants) {
    const key = c.name.toUpperCase();
    const prevKind = seenSymbols.get(key);
    if (prevKind !== undefined) {
      diagnostics.push({
        code: ForthErrorCode.DUPLICATE_SYMBOL.code,
        id: ForthErrorCode.DUPLICATE_SYMBOL.id,
        rule: ForthErrorCode.DUPLICATE_SYMBOL.rule,
        severity: ForthErrorCode.DUPLICATE_SYMBOL.severity,
        message: ForthErrorCode.DUPLICATE_SYMBOL.message(c.name, "constant"),
        span: c.nameSpan,
      });
    } else {
      seenSymbols.set(key, "constant");
    }
    declaredValues.add(key);

    if (!c.hasValidValue) {
      diagnostics.push({
        code: ForthErrorCode.INVALID_CONSTANT_VALUE.code,
        id: ForthErrorCode.INVALID_CONSTANT_VALUE.id,
        rule: ForthErrorCode.INVALID_CONSTANT_VALUE.rule,
        severity: ForthErrorCode.INVALID_CONSTANT_VALUE.severity,
        message: ForthErrorCode.INVALID_CONSTANT_VALUE.message(c.name),
        span: c.span,
      });
    }
  }

  for (const v of program.variables) {
    const key = v.name.toUpperCase();
    const prevKind = seenSymbols.get(key);
    if (prevKind !== undefined) {
      diagnostics.push({
        code: ForthErrorCode.DUPLICATE_SYMBOL.code,
        id: ForthErrorCode.DUPLICATE_SYMBOL.id,
        rule: ForthErrorCode.DUPLICATE_SYMBOL.rule,
        severity: ForthErrorCode.DUPLICATE_SYMBOL.severity,
        message: ForthErrorCode.DUPLICATE_SYMBOL.message(v.name, v.kind),
        span: v.nameSpan,
      });
    } else {
      seenSymbols.set(key, v.kind);
    }
    declaredValues.add(key);
  }

  for (const w of program.words) {
    const key = w.name.toUpperCase();
    const prevKind = seenSymbols.get(key);
    if (prevKind !== undefined) {
      diagnostics.push({
        code: ForthErrorCode.DUPLICATE_SYMBOL.code,
        id: ForthErrorCode.DUPLICATE_SYMBOL.id,
        rule: ForthErrorCode.DUPLICATE_SYMBOL.rule,
        severity: ForthErrorCode.DUPLICATE_SYMBOL.severity,
        message: ForthErrorCode.DUPLICATE_SYMBOL.message(w.name, "word"),
        span: w.nameSpan,
      });
    } else {
      seenSymbols.set(key, "word");
    }
    definedWords.add(key);
    if (w.stackEffect !== undefined) {
      wordSignatures.set(key, {
        needs: w.inputs.length,
        delta: w.outputs.length - w.inputs.length,
      });
    }
  }

  // Track symbol references to detect unused constants/variables (FTH4001)
  const referencedSymbols = new Set<string>();

  const checkWordRefs = (tokens: ForthWordToken[]): void => {
    for (const tok of tokens) {
      if (tok.kind !== "word") continue;
      const key = tok.text.toUpperCase();
      if (declaredValues.has(key) || definedWords.has(key)) {
        referencedSymbols.add(key);
        continue;
      }
      if (FORTH_BUILTIN_WORDS.has(key)) {
        continue;
      }
      diagnostics.push({
        code: ForthErrorCode.UNDEFINED_WORD.code,
        id: ForthErrorCode.UNDEFINED_WORD.id,
        rule: ForthErrorCode.UNDEFINED_WORD.rule,
        severity: ForthErrorCode.UNDEFINED_WORD.severity,
        message: ForthErrorCode.UNDEFINED_WORD.message(tok.text),
        span: tok.span,
      });
    }
  };

  for (const w of program.words) {
    const balanced = checkControlFlowBalance(w.body, diagnostics);
    checkWordRefs(w.body);
    if (balanced) {
      checkWordStackDepth(w, declaredValues, wordSignatures, diagnostics);
    }
  }

  for (const stmt of program.statements) {
    checkControlFlowBalance(stmt.tokens, diagnostics);
    checkWordRefs(stmt.tokens);
  }

  // Unused CONSTANT / VARIABLE warnings (FTH4001)
  for (const c of program.constants) {
    if (!referencedSymbols.has(c.name.toUpperCase())) {
      diagnostics.push({
        code: ForthErrorCode.UNUSED_SYMBOL.code,
        id: ForthErrorCode.UNUSED_SYMBOL.id,
        rule: ForthErrorCode.UNUSED_SYMBOL.rule,
        severity: ForthErrorCode.UNUSED_SYMBOL.severity,
        message: ForthErrorCode.UNUSED_SYMBOL.message(c.name, "CONSTANT"),
        span: c.nameSpan,
      });
    }
  }

  for (const v of program.variables) {
    if (!referencedSymbols.has(v.name.toUpperCase())) {
      diagnostics.push({
        code: ForthErrorCode.UNUSED_SYMBOL.code,
        id: ForthErrorCode.UNUSED_SYMBOL.id,
        rule: ForthErrorCode.UNUSED_SYMBOL.rule,
        severity: ForthErrorCode.UNUSED_SYMBOL.severity,
        message: ForthErrorCode.UNUSED_SYMBOL.message(v.name, v.kind.toUpperCase()),
        span: v.nameSpan,
      });
    }
  }

  return diagnostics;
}
