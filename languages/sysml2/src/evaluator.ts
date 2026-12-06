// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview SysML v2 Compound Boolean & Arithmetic Expression Parser and Evaluator.
 *
 * Supports full operator precedence for SysML v2 / KerML constraint and attribute expressions:
 * - Implication: `implies`, `=>`
 * - Disjunction / XOR: `or`, `||`, `xor`
 * - Conjunction: `and`, `&&`
 * - Logical Negation: `not`, `!`
 * - Relational Comparisons: `<=`, `>=`, `==`, `!=`, `<`, `>`, `=`
 * - Additive Arithmetic: `+`, `-`
 * - Multiplicative Arithmetic: `*`, `/`, `%`
 * - Exponentiation: `^`, `**`
 * - Unary Arithmetic: `-`, `+`
 * - Parentheses `(...)`, qualified feature paths (`vehicle.engine.power`), and math functions (`abs`, `sqrt`, `min`, `max`, `pow`, `sin`, `cos`).
 */

export type SysML2BinaryOp =
  "implies" | "or" | "xor" | "and" | "==" | "!=" | "<=" | ">=" | "<" | ">" | "+" | "-" | "*" | "/" | "%" | "^" | "??";

export interface SysML2NamedArg {
  name?: string | undefined;
  value: SysML2ExprAst;
}

export type SysML2ExprAst =
  | { kind: "NumberLiteral"; value: number; raw?: string | undefined }
  | { kind: "BooleanLiteral"; value: boolean }
  | { kind: "StringLiteral"; value: string }
  | { kind: "NullLiteral" }
  | { kind: "Identifier"; name: string }
  | { kind: "UnaryExpr"; op: "not" | "-" | "+"; operand: SysML2ExprAst }
  | { kind: "BinaryExpr"; op: SysML2BinaryOp; left: SysML2ExprAst; right: SysML2ExprAst }
  | { kind: "ConditionalExpr"; condition: SysML2ExprAst; thenExpr: SysML2ExprAst; elseExpr: SysML2ExprAst }
  | { kind: "CallExpr"; callee: string; args: SysML2ExprAst[]; namedArgs?: SysML2NamedArg[] | undefined }
  | { kind: "QuantityExpr"; expr: SysML2ExprAst; unitText: string }
  | { kind: "SequenceExpr"; items: SysML2ExprAst[] }
  | { kind: "RangeExpr"; start: SysML2ExprAst; end: SysML2ExprAst }
  | {
      kind: "LambdaExpr";
      params: string[];
      localBindings?: Array<{ name: string; expr: SysML2ExprAst }> | undefined;
      body: SysML2ExprAst;
    }
  | {
      kind: "ArrowExpr";
      target: SysML2ExprAst;
      fn: string;
      lambda?: Extract<SysML2ExprAst, { kind: "LambdaExpr" }> | undefined;
      args?: SysML2ExprAst[] | undefined;
    }
  | { kind: "MemberExpr"; target: SysML2ExprAst; member: string }
  | { kind: "IndexExpr"; target: SysML2ExprAst; index: SysML2ExprAst }
  | { kind: "NewExpr"; typeName: string; args: SysML2NamedArg[] }
  | {
      kind: "TypeOpExpr";
      op: "istype" | "hastype" | "as" | "meta" | "@" | "@@";
      expr: SysML2ExprAst;
      targetType: string;
    }
  | {
      kind: "QuantifiedExpr";
      quantifier: "forall" | "exists";
      varName: string;
      varType?: "Real" | "Integer" | "Boolean" | undefined;
      body: SysML2ExprAst;
    };

export type ConstraintVerdict = "satisfied" | "violated" | "undecided";

export interface AtomicComparisonConstraint {
  lhs: string;
  lhsAst: SysML2ExprAst;
  operator: "<=" | ">=" | "==" | "!=" | "<" | ">";
  rhs: string;
  rhsAst: SysML2ExprAst;
  negated: boolean;
  expression: string;
}

export interface EvaluatedConstraintOutcome {
  satisfied: boolean;
  verdict: ConstraintVerdict;
  undecidedReason?: string | undefined;
  /** Quantitative robustness margin (> 0 satisfied, < 0 violated, 0 when undecided). */
  margin: number;
  value: number | boolean | string;
  exactValue?: SysML2Value | undefined;
  violatedAtoms: string[];
}

import { type QueryDB, Rational } from "@modelscript/runtime";
import { type SysmlExprToken, tokenizeSysmlExpressionCst, unwrapSysmlConstraintBodyCst } from "./cst-utils.js";
import { computeExactUnitScale } from "./dimensions.js";
import {
  addSysML2Values,
  compareSysML2Values,
  divSysML2Values,
  formatSysML2Value,
  fromJsNumber,
  fromNumberLiteralText,
  makeUndecided,
  modSysML2Values,
  mulSysML2Values,
  negSysML2Value,
  normalizeNumericScalar,
  powSysML2Values,
  projectToLegacyScalar,
  subSysML2Values,
  type SysML2Value,
  toJsNumber,
  toRational,
  unwrapSingletonSequence,
} from "./exact-value.js";

/**
 * Strips outer `require constraint { ... }` or `assert constraint name { ... }` wrappers
 * and joins multiple semicolon-separated statements inside a constraint block with `and`.
 */
export function unwrapConstraintBody(rawText: string): string {
  return unwrapSysmlConstraintBodyCst(rawText);
}

/**
 * Parses a SysML v2 boolean/arithmetic expression string into a typed `SysML2ExprAst`
 * using the native WebAssembly GLR parser (`@modelscript/sysml2/parser`).
 */
export function parseSysML2Expression(exprText: string, kermlMode = false): SysML2ExprAst {
  const normalizedQuantifierSemi = exprText.replace(
    /\b(forall|forAll|exists)\s+(\([^)]+\)|[A-Za-z_]\w*(?:\s*:\s*[A-Za-z_:]+)?)\s*;/g,
    "$1 $2 ,",
  );
  const cleaned = unwrapConstraintBody(normalizedQuantifierSemi);
  const tokens: SysmlExprToken[] = tokenizeSysmlExpressionCst(cleaned, kermlMode);
  let pos = 0;

  const peek = (offset = 0): SysmlExprToken => tokens[pos + offset] ?? tokens[tokens.length - 1]!;
  const next = (): SysmlExprToken => {
    const t = peek();
    if (pos < tokens.length - 1) pos++;
    return t;
  };
  const match = (text: string): boolean => {
    if (peek().text === text) {
      next();
      return true;
    }
    return false;
  };

  function parseImplies(): SysML2ExprAst {
    let left = parseOr();
    if (match("implies")) {
      const right = parseImplies(); // right-associative
      left = { kind: "BinaryExpr", op: "implies", left, right };
    } else if (match("?")) {
      const thenExpr = parseImplies();
      if (!match(":")) match("else");
      const elseExpr = parseImplies();
      left = { kind: "ConditionalExpr", condition: left, thenExpr, elseExpr };
    } else if (peek().type === "ident" && peek().text === "if") {
      next();
      const cond = parseImplies();
      if (peek().text === "then" || peek().text === "?") next();
      const thenExpr = parseImplies();
      if (peek().text === "else") next();
      const elseExpr = parseImplies();
      left = { kind: "ConditionalExpr", condition: cond, thenExpr, elseExpr };
    }
    return left;
  }

  function parseOr(): SysML2ExprAst {
    let left = parseAnd();
    while (peek().text === "or" || peek().text === "xor" || peek().text === "??") {
      const op = next().text as "or" | "xor" | "??";
      const right = parseAnd();
      left = { kind: "BinaryExpr", op, left, right };
    }
    return left;
  }

  function parseAnd(): SysML2ExprAst {
    let left = parseNot();
    while (peek().text === "and") {
      next();
      const right = parseNot();
      left = { kind: "BinaryExpr", op: "and", left, right };
    }
    return left;
  }

  function parseNot(): SysML2ExprAst {
    if (match("not")) {
      return { kind: "UnaryExpr", op: "not", operand: parseNot() };
    }
    return parseComparison();
  }

  function parseComparison(): SysML2ExprAst {
    let left = parseTypeOp();
    while (
      peek().text === "<=" ||
      peek().text === ">=" ||
      peek().text === "==" ||
      peek().text === "!=" ||
      peek().text === "<" ||
      peek().text === ">"
    ) {
      const op = next().text as "<=" | ">=" | "==" | "!=" | "<" | ">";
      const right = parseTypeOp();
      left = { kind: "BinaryExpr", op, left, right };
    }
    return left;
  }

  function parseTypeOp(): SysML2ExprAst {
    let left = parseRange();
    while (
      kermlMode &&
      peek().type === "op" &&
      (peek().text === "istype" ||
        peek().text === "hastype" ||
        peek().text === "as" ||
        peek().text === "meta" ||
        peek().text === "@" ||
        peek().text === "@@")
    ) {
      const op = next().text as "istype" | "hastype" | "as" | "meta" | "@" | "@@";
      const targetTok = peek().type === "ident" ? next().text : formatSysML2Expr(parseRange());
      left = { kind: "TypeOpExpr", op, expr: left, targetType: targetTok };
    }
    return left;
  }

  function parseRange(): SysML2ExprAst {
    const left = parseAdditive();
    if (kermlMode && peek().type === "op" && peek().text === "..") {
      next();
      const right = parseAdditive();
      return { kind: "RangeExpr", start: left, end: right };
    }
    return left;
  }

  function parseAdditive(): SysML2ExprAst {
    let left = parseMultiplicative();
    while (peek().text === "+" || peek().text === "-") {
      const op = next().text as "+" | "-";
      const right = parseMultiplicative();
      left = { kind: "BinaryExpr", op, left, right };
    }
    return left;
  }

  function parseMultiplicative(): SysML2ExprAst {
    let left = parsePower();
    while (peek().text === "*" || peek().text === "/" || peek().text === "%") {
      const op = next().text as "*" | "/" | "%";
      const right = parsePower();
      left = { kind: "BinaryExpr", op, left, right };
    }
    return left;
  }

  function parsePower(): SysML2ExprAst {
    const left = parseUnary();
    if (match("^")) {
      const right = parsePower();
      return { kind: "BinaryExpr", op: "^", left, right };
    }
    return left;
  }

  function parseUnary(): SysML2ExprAst {
    if (match("-")) {
      return { kind: "UnaryExpr", op: "-", operand: parseUnary() };
    }
    if (match("+")) {
      return { kind: "UnaryExpr", op: "+", operand: parseUnary() };
    }
    if (match("not")) {
      return { kind: "UnaryExpr", op: "not", operand: parseUnary() };
    }
    return parsePostfix();
  }

  function parseCallArguments(): { args: SysML2ExprAst[]; namedArgs: SysML2NamedArg[] } {
    const args: SysML2ExprAst[] = [];
    const namedArgs: SysML2NamedArg[] = [];
    while (peek().type !== "eof" && peek().text !== ")") {
      if (kermlMode && peek().type === "ident" && peek(1).type === "op" && peek(1).text === "=") {
        const argName = next().text;
        next(); // consume '='
        const val = parseImplies();
        args.push(val);
        namedArgs.push({ name: argName, value: val });
      } else {
        const val = parseImplies();
        args.push(val);
        namedArgs.push({ value: val });
      }
      if (!match(",")) break;
    }
    match(")");
    return { args, namedArgs };
  }

  const NON_LOCAL_BINDING_NAMES = new Set([
    "if",
    "then",
    "else",
    "new",
    "in",
    "null",
    "true",
    "false",
    "TRUE",
    "FALSE",
  ]);
  const VISIBILITY_KEYWORDS = new Set(["private", "public", "protected"]);

  function skipTypeAnnotationUntil(stopTokens: ReadonlySet<string>): void {
    let depth = 0;
    while (peek().type !== "eof") {
      const t = peek().text;
      if (depth === 0 && stopTokens.has(t)) break;
      if (t === "(" || t === "[" || t === "{") depth++;
      else if ((t === ")" || t === "]" || t === "}") && depth > 0) depth--;
      next();
    }
  }

  function tryParseLambdaLocalBinding(): { name: string; expr: SysML2ExprAst } | null {
    const savedPos = pos;
    if (peek().type === "ident" && VISIBILITY_KEYWORDS.has(peek().text)) {
      next();
    }
    if (peek().type === "ident" && peek().text === "attribute") {
      next();
    }
    if (peek().type !== "ident" || NON_LOCAL_BINDING_NAMES.has(peek().text)) {
      pos = savedPos;
      return null;
    }
    const name = next().text;
    if (peek().text === ":") {
      next();
      skipTypeAnnotationUntil(new Set(["=", ";", "}"]));
    }
    if (!(peek().type === "op" && peek().text === "=")) {
      pos = savedPos;
      return null;
    }
    next(); // consume '='
    const expr = parseImplies();
    if (!match(";")) {
      pos = savedPos;
      return null;
    }
    return { name, expr };
  }

  function parseLambdaBlock(): Extract<SysML2ExprAst, { kind: "LambdaExpr" }> {
    match("{");
    const params: string[] = [];
    while (peek().type === "ident" && peek().text === "in") {
      next();
      if (peek().type === "ident") {
        params.push(next().text);
      }
      if (peek().text === ":") {
        next();
        skipTypeAnnotationUntil(new Set([";", ",", "}"]));
      }
      if (!match(";")) {
        match(",");
      }
    }
    const localBindings: Array<{ name: string; expr: SysML2ExprAst }> = [];
    while (peek().type !== "eof" && peek().text !== "}") {
      while (match(";")) {
        // skip empty statements
      }
      if (peek().text === "}" || peek().type === "eof") break;
      const binding = tryParseLambdaLocalBinding();
      if (!binding) break;
      localBindings.push(binding);
    }
    const body =
      peek().text !== "}" && peek().type !== "eof"
        ? parseImplies()
        : localBindings.length > 0
          ? ({ kind: "Identifier", name: localBindings[localBindings.length - 1]!.name } satisfies SysML2ExprAst)
          : ({ kind: "NullLiteral" } satisfies SysML2ExprAst);
    match(";");
    match("}");
    return {
      kind: "LambdaExpr",
      params,
      ...(localBindings.length > 0 ? { localBindings } : {}),
      body,
    };
  }

  function readBracketTokensAsText(): { tokens: SysmlExprToken[]; raw: string } {
    const inner: SysmlExprToken[] = [];
    let depth = 1;
    while (peek().type !== "eof" && depth > 0) {
      const t = next();
      if (t.text === "[") depth++;
      else if (t.text === "]") {
        depth--;
        if (depth === 0) break;
      }
      inner.push(t);
    }
    const raw = inner
      .map((t) => t.text)
      .join(" ")
      .replace(/\s*([*/^()])\s*/g, "$1");
    return { tokens: inner, raw };
  }

  function parsePostfix(): SysML2ExprAst {
    let expr = parsePrimary();
    while (kermlMode) {
      if (peek().type === "punct" && peek().text === "[") {
        next();
        const { tokens: innerToks, raw } = readBracketTokensAsText();
        // Heuristic: numeric index if single number and not a unit name, else QuantityExpr
        if (
          innerToks.length === 1 &&
          innerToks[0]!.type === "number" &&
          expr.kind !== "NumberLiteral" &&
          expr.kind !== "UnaryExpr"
        ) {
          expr = {
            kind: "IndexExpr",
            target: expr,
            index: { kind: "NumberLiteral", value: Number(innerToks[0]!.text), raw: innerToks[0]!.text },
          };
        } else {
          expr = { kind: "QuantityExpr", expr, unitText: raw };
        }
        continue;
      }
      if (peek().type === "op" && peek().text === "->") {
        next();
        const fnTok = peek().type === "ident" ? next().text : "identity";
        if (peek().text === "{") {
          const lambda = parseLambdaBlock();
          expr = { kind: "ArrowExpr", target: expr, fn: fnTok, lambda };
        } else if (match("(")) {
          const { args } = parseCallArguments();
          expr = { kind: "ArrowExpr", target: expr, fn: fnTok, args };
        } else {
          expr = { kind: "ArrowExpr", target: expr, fn: fnTok };
        }
        continue;
      }
      if (peek().type === "punct" && peek().text === ".") {
        next();
        if (peek().type === "ident") {
          const member = next().text;
          expr = { kind: "MemberExpr", target: expr, member };
          continue;
        }
      }
      break;
    }
    return expr;
  }

  function normalizeQuantifierVarType(raw: string): "Real" | "Integer" | "Boolean" | undefined {
    const idx = raw.lastIndexOf("::");
    const base = idx !== -1 ? raw.slice(idx + 2) : raw;
    if (base === "Real") return "Real";
    if (base === "Integer" || base === "Natural" || base === "Positive") return "Integer";
    if (base === "Boolean") return "Boolean";
    return undefined;
  }

  function tryParseQuantifiedExpr(quantifier: "forall" | "exists"): SysML2ExprAst | null {
    const savedPos = pos;
    const isPipeSep = (): boolean => peek().text === "|" || (kermlMode && peek().type === "op" && peek().text === "or");

    if (match("(")) {
      const binders: Array<{ varName: string; varType?: "Real" | "Integer" | "Boolean" | undefined }> = [];
      let sawColon = false;
      while (peek().type !== "eof" && peek().text !== ")") {
        if (peek().type !== "ident" || NON_LOCAL_BINDING_NAMES.has(peek().text)) {
          binders.length = 0;
          break;
        }
        const varName = next().text;
        let varType: "Real" | "Integer" | "Boolean" | undefined;
        if (match(":")) {
          sawColon = true;
          if (peek().type !== "ident") {
            binders.length = 0;
            break;
          }
          varType = normalizeQuantifierVarType(next().text);
        }
        binders.push({ varName, varType });
        if (!match(",") && !match(";")) break;
      }
      if (binders.length > 0 && match(")")) {
        const hasSep = isPipeSep() || peek().text === ";" || peek().text === ",";
        const nextTok = peek();
        const startsBodyWithoutSep =
          sawColon &&
          nextTok.type !== "eof" &&
          nextTok.text !== ")" &&
          nextTok.text !== "," &&
          nextTok.text !== ";" &&
          !(nextTok.type === "op" && nextTok.text !== "not" && nextTok.text !== "-" && nextTok.text !== "+");
        if (hasSep || startsBodyWithoutSep) {
          if (hasSep) next();
          let body = parseImplies();
          for (let i = binders.length - 1; i >= 0; i--) {
            const b = binders[i]!;
            body = {
              kind: "QuantifiedExpr",
              quantifier,
              varName: b.varName,
              ...(b.varType ? { varType: b.varType } : {}),
              body,
            };
          }
          return body;
        }
      }
      pos = savedPos;
      return null;
    }

    if (peek().type === "ident" && !NON_LOCAL_BINDING_NAMES.has(peek().text)) {
      const binders: Array<{ varName: string; varType?: "Real" | "Integer" | "Boolean" | undefined }> = [];
      let valid = false;
      const firstVar = next().text;
      if (match(":")) {
        if (peek().type === "ident") {
          const firstType = normalizeQuantifierVarType(next().text);
          binders.push({ varName: firstVar, varType: firstType });
          valid = true;
          while (peek().text === ",") {
            if (
              peek(1).type === "ident" &&
              !NON_LOCAL_BINDING_NAMES.has(peek(1).text) &&
              (peek(2).text === ":" ||
                peek(2).text === "|" ||
                peek(2).text === ";" ||
                (kermlMode && peek(2).type === "op" && peek(2).text === "or"))
            ) {
              next();
              const nextVar = next().text;
              let nextType: "Real" | "Integer" | "Boolean" | undefined;
              if (match(":")) {
                if (peek().type === "ident") {
                  nextType = normalizeQuantifierVarType(next().text);
                } else {
                  valid = false;
                  break;
                }
              }
              binders.push({ varName: nextVar, varType: nextType });
            } else {
              break;
            }
          }
          if (valid && (isPipeSep() || peek().text === ";" || peek().text === ",")) {
            next();
          }
        }
      } else if (isPipeSep() || peek().text === ";") {
        next();
        binders.push({ varName: firstVar });
        valid = true;
      }

      if (valid && binders.length > 0) {
        let body = parseImplies();
        for (let i = binders.length - 1; i >= 0; i--) {
          const b = binders[i]!;
          body = {
            kind: "QuantifiedExpr",
            quantifier,
            varName: b.varName,
            ...(b.varType ? { varType: b.varType } : {}),
            body,
          };
        }
        return body;
      }
      pos = savedPos;
    }

    return null;
  }

  function parsePrimary(): SysML2ExprAst {
    const tok = peek();
    if (tok.type === "number") {
      next();
      return { kind: "NumberLiteral", value: Number(tok.text), raw: tok.text };
    }
    if (tok.type === "string") {
      next();
      return { kind: "StringLiteral", value: tok.text };
    }
    if (tok.type === "ident") {
      next();
      if (tok.text === "true" || tok.text === "TRUE") {
        return { kind: "BooleanLiteral", value: true };
      }
      if (tok.text === "false" || tok.text === "FALSE") {
        return { kind: "BooleanLiteral", value: false };
      }
      if (kermlMode && tok.text === "null") {
        return { kind: "NullLiteral" };
      }
      if (kermlMode && tok.text === "new" && peek().type === "ident") {
        const typeName = next().text;
        let namedArgs: SysML2NamedArg[] = [];
        if (match("(")) {
          namedArgs = parseCallArguments().namedArgs;
        }
        return { kind: "NewExpr", typeName, args: namedArgs };
      }
      if (tok.text === "if") {
        const cond = parseImplies();
        if (peek().text === "then") next();
        const thenExpr = parseImplies();
        if (peek().text === "else") next();
        const elseExpr = parseImplies();
        return { kind: "ConditionalExpr", condition: cond, thenExpr, elseExpr };
      }
      if (tok.text === "forall" || tok.text === "forAll" || tok.text === "exists") {
        const quantified = tryParseQuantifiedExpr(tok.text === "exists" ? "exists" : "forall");
        if (quantified) return quantified;
      }
      if (match("(")) {
        const { args, namedArgs } = parseCallArguments();
        return { kind: "CallExpr", callee: tok.text, args, ...(kermlMode ? { namedArgs } : {}) };
      }
      return { kind: "Identifier", name: tok.text };
    }
    if (match("(")) {
      if (kermlMode && peek().text === ")") {
        next();
        return { kind: "SequenceExpr", items: [] };
      }
      const first = parseImplies();
      if (kermlMode && peek().text === ",") {
        const items: SysML2ExprAst[] = [first];
        while (match(",")) {
          if (peek().text === ")") break;
          items.push(parseImplies());
        }
        match(")");
        return { kind: "SequenceExpr", items };
      }
      match(")");
      return first;
    }
    next();
    return { kind: "NumberLiteral", value: 0, raw: "0" };
  }

  return parseImplies();
}

/** Parses a full KerML/SysML v2 expression preserving quantity brackets, sequences, ranges, and lambdas. */
export function parseKermlExpression(exprText: string): SysML2ExprAst {
  return parseSysML2Expression(exprText, true);
}

/**
 * Formats a `SysML2ExprAst` back into canonical infix text.
 */
export function formatSysML2Expr(ast: SysML2ExprAst): string {
  switch (ast.kind) {
    case "NumberLiteral":
      return ast.raw ?? String(ast.value);
    case "BooleanLiteral":
      return String(ast.value);
    case "StringLiteral":
      return `"${ast.value}"`;
    case "NullLiteral":
      return "null";
    case "Identifier":
      return ast.name;
    case "UnaryExpr":
      return ast.op === "not" ? `not (${formatSysML2Expr(ast.operand)})` : `${ast.op}${formatSysML2Expr(ast.operand)}`;
    case "BinaryExpr":
      return `${formatSysML2Expr(ast.left)} ${ast.op} ${formatSysML2Expr(ast.right)}`;
    case "ConditionalExpr":
      return `if ${formatSysML2Expr(ast.condition)} then ${formatSysML2Expr(ast.thenExpr)} else ${formatSysML2Expr(ast.elseExpr)}`;
    case "CallExpr":
      if (ast.namedArgs && ast.namedArgs.some((a) => a.name)) {
        return `${ast.callee}(${ast.namedArgs.map((a) => (a.name ? `${a.name} = ${formatSysML2Expr(a.value)}` : formatSysML2Expr(a.value))).join(", ")})`;
      }
      return `${ast.callee}(${ast.args.map(formatSysML2Expr).join(", ")})`;
    case "QuantityExpr":
      return `${formatSysML2Expr(ast.expr)} [${ast.unitText}]`;
    case "SequenceExpr":
      return `(${ast.items.map(formatSysML2Expr).join(", ")})`;
    case "RangeExpr":
      return `${formatSysML2Expr(ast.start)}..${formatSysML2Expr(ast.end)}`;
    case "LambdaExpr": {
      const paramStr = ast.params.map((p) => `in ${p}; `).join("");
      const localStr = (ast.localBindings ?? [])
        .map((b) => `attribute ${b.name} = ${formatSysML2Expr(b.expr)}; `)
        .join("");
      return `{ ${paramStr}${localStr}${formatSysML2Expr(ast.body)} }`;
    }
    case "ArrowExpr":
      if (ast.lambda) return `${formatSysML2Expr(ast.target)}->${ast.fn} ${formatSysML2Expr(ast.lambda)}`;
      if (ast.args) return `${formatSysML2Expr(ast.target)}->${ast.fn}(${ast.args.map(formatSysML2Expr).join(", ")})`;
      return `${formatSysML2Expr(ast.target)}->${ast.fn}`;
    case "MemberExpr":
      return `${formatSysML2Expr(ast.target)}.${ast.member}`;
    case "IndexExpr":
      return `${formatSysML2Expr(ast.target)}[${formatSysML2Expr(ast.index)}]`;
    case "NewExpr":
      return `new ${ast.typeName}(${ast.args.map((a) => (a.name ? `${a.name} = ${formatSysML2Expr(a.value)}` : formatSysML2Expr(a.value))).join(", ")})`;
    case "TypeOpExpr":
      return `${formatSysML2Expr(ast.expr)} ${ast.op} ${ast.targetType}`;
    case "QuantifiedExpr":
      return `${ast.quantifier} ${ast.varName}${ast.varType ? ` : ${ast.varType}` : ""} | ${formatSysML2Expr(ast.body)}`;
  }
}

/**
 * Returns true if `predicate` holds for any node in `ast`.
 */
export function sysmlAstSome(ast: SysML2ExprAst, predicate: (node: SysML2ExprAst) => boolean): boolean {
  if (predicate(ast)) return true;
  switch (ast.kind) {
    case "UnaryExpr":
    case "QuantityExpr":
    case "MemberExpr":
    case "TypeOpExpr":
      return sysmlAstSome(
        ast.kind === "UnaryExpr"
          ? ast.operand
          : ast.kind === "QuantityExpr"
            ? ast.expr
            : ast.kind === "MemberExpr"
              ? ast.target
              : ast.expr,
        predicate,
      );
    case "BinaryExpr":
      return sysmlAstSome(ast.left, predicate) || sysmlAstSome(ast.right, predicate);
    case "RangeExpr":
      return sysmlAstSome(ast.start, predicate) || sysmlAstSome(ast.end, predicate);
    case "IndexExpr":
      return sysmlAstSome(ast.target, predicate) || sysmlAstSome(ast.index, predicate);
    case "ConditionalExpr":
      return (
        sysmlAstSome(ast.condition, predicate) ||
        sysmlAstSome(ast.thenExpr, predicate) ||
        sysmlAstSome(ast.elseExpr, predicate)
      );
    case "CallExpr":
      return ast.args.some((a) => sysmlAstSome(a, predicate));
    case "SequenceExpr":
      return ast.items.some((i) => sysmlAstSome(i, predicate));
    case "LambdaExpr":
      return (
        (ast.localBindings?.some((b) => sysmlAstSome(b.expr, predicate)) ?? false) || sysmlAstSome(ast.body, predicate)
      );
    case "ArrowExpr":
      return (
        sysmlAstSome(ast.target, predicate) ||
        (ast.lambda ? sysmlAstSome(ast.lambda, predicate) : false) ||
        (ast.args ? ast.args.some((a) => sysmlAstSome(a, predicate)) : false)
      );
    case "NewExpr":
      return ast.args.some((a) => sysmlAstSome(a.value, predicate));
    case "QuantifiedExpr":
      return sysmlAstSome(ast.body, predicate);
    default:
      return false;
  }
}

/**
 * Collects all variable/feature identifier paths referenced inside `ast`.
 */
export function collectExpressionIdentifiers(node: SysML2ExprAst, out = new Set<string>()): Set<string> {
  if (node.kind === "Identifier") {
    out.add(node.name);
  } else if (node.kind === "UnaryExpr") {
    collectExpressionIdentifiers(node.operand, out);
  } else if (node.kind === "BinaryExpr") {
    collectExpressionIdentifiers(node.left, out);
    collectExpressionIdentifiers(node.right, out);
  } else if (node.kind === "ConditionalExpr") {
    collectExpressionIdentifiers(node.condition, out);
    collectExpressionIdentifiers(node.thenExpr, out);
    collectExpressionIdentifiers(node.elseExpr, out);
  } else if (node.kind === "CallExpr") {
    for (const a of node.args) collectExpressionIdentifiers(a, out);
  } else if (node.kind === "QuantityExpr" || node.kind === "TypeOpExpr") {
    collectExpressionIdentifiers(node.expr, out);
  } else if (node.kind === "MemberExpr") {
    collectExpressionIdentifiers(node.target, out);
  } else if (node.kind === "IndexExpr") {
    collectExpressionIdentifiers(node.target, out);
    collectExpressionIdentifiers(node.index, out);
  } else if (node.kind === "SequenceExpr") {
    for (const item of node.items) collectExpressionIdentifiers(item, out);
  } else if (node.kind === "RangeExpr") {
    collectExpressionIdentifiers(node.start, out);
    collectExpressionIdentifiers(node.end, out);
  } else if (node.kind === "LambdaExpr") {
    const bound = new Set(node.params);
    for (const b of node.localBindings ?? []) {
      for (const id of collectExpressionIdentifiers(b.expr, new Set())) {
        if (!bound.has(id)) out.add(id);
      }
      bound.add(b.name);
    }
    const inner = collectExpressionIdentifiers(node.body, new Set());
    for (const id of inner) {
      if (!bound.has(id)) out.add(id);
    }
  } else if (node.kind === "ArrowExpr") {
    collectExpressionIdentifiers(node.target, out);
    if (node.lambda) collectExpressionIdentifiers(node.lambda, out);
    if (node.args) {
      for (const a of node.args) collectExpressionIdentifiers(a, out);
    }
  } else if (node.kind === "NewExpr") {
    for (const a of node.args) collectExpressionIdentifiers(a.value, out);
  } else if (node.kind === "QuantifiedExpr") {
    const inner = collectExpressionIdentifiers(node.body, new Set());
    for (const id of inner) {
      if (id !== node.varName && !id.startsWith(`${node.varName}.`)) {
        out.add(id);
      }
    }
  }
  return out;
}

/**
 * Rewrites identifier references inside `ast` using `renames` (supporting both exact matches and dotted prefix matches).
 */
export function rewriteExpressionIdentifiers(
  node: SysML2ExprAst,
  renames: ReadonlyArray<readonly [string, string]>,
): SysML2ExprAst {
  switch (node.kind) {
    case "Identifier": {
      for (const [src, dst] of renames) {
        if (node.name === src) return { kind: "Identifier", name: dst };
        if (node.name.startsWith(`${src}.`)) {
          return { kind: "Identifier", name: `${dst}${node.name.slice(src.length)}` };
        }
      }
      return node;
    }
    case "UnaryExpr":
      return { kind: "UnaryExpr", op: node.op, operand: rewriteExpressionIdentifiers(node.operand, renames) };
    case "BinaryExpr":
      return {
        kind: "BinaryExpr",
        op: node.op,
        left: rewriteExpressionIdentifiers(node.left, renames),
        right: rewriteExpressionIdentifiers(node.right, renames),
      };
    case "ConditionalExpr":
      return {
        kind: "ConditionalExpr",
        condition: rewriteExpressionIdentifiers(node.condition, renames),
        thenExpr: rewriteExpressionIdentifiers(node.thenExpr, renames),
        elseExpr: rewriteExpressionIdentifiers(node.elseExpr, renames),
      };
    case "CallExpr":
      return {
        kind: "CallExpr",
        callee: node.callee,
        args: node.args.map((a) => rewriteExpressionIdentifiers(a, renames)),
        ...(node.namedArgs
          ? {
              namedArgs: node.namedArgs.map((a) => ({
                ...a,
                value: rewriteExpressionIdentifiers(a.value, renames),
              })),
            }
          : {}),
      };
    case "QuantityExpr":
      return { ...node, expr: rewriteExpressionIdentifiers(node.expr, renames) };
    case "SequenceExpr":
      return { kind: "SequenceExpr", items: node.items.map((i) => rewriteExpressionIdentifiers(i, renames)) };
    case "RangeExpr":
      return {
        kind: "RangeExpr",
        start: rewriteExpressionIdentifiers(node.start, renames),
        end: rewriteExpressionIdentifiers(node.end, renames),
      };
    case "MemberExpr":
      return { ...node, target: rewriteExpressionIdentifiers(node.target, renames) };
    case "IndexExpr":
      return {
        kind: "IndexExpr",
        target: rewriteExpressionIdentifiers(node.target, renames),
        index: rewriteExpressionIdentifiers(node.index, renames),
      };
    case "LambdaExpr": {
      const bound = new Set(node.params);
      const localBindings = node.localBindings?.map((b) => {
        const filtered = renames.filter(([src]) => !bound.has(src));
        const expr = rewriteExpressionIdentifiers(b.expr, filtered);
        bound.add(b.name);
        return { name: b.name, expr };
      });
      const filtered = renames.filter(([src]) => !bound.has(src));
      return {
        ...node,
        ...(localBindings ? { localBindings } : {}),
        body: rewriteExpressionIdentifiers(node.body, filtered),
      };
    }
    case "ArrowExpr":
      return {
        ...node,
        target: rewriteExpressionIdentifiers(node.target, renames),
        ...(node.lambda
          ? {
              lambda: rewriteExpressionIdentifiers(node.lambda, renames) as Extract<
                SysML2ExprAst,
                { kind: "LambdaExpr" }
              >,
            }
          : {}),
        ...(node.args ? { args: node.args.map((a) => rewriteExpressionIdentifiers(a, renames)) } : {}),
      };
    case "NewExpr":
      return {
        ...node,
        args: node.args.map((a) => ({ ...a, value: rewriteExpressionIdentifiers(a.value, renames) })),
      };
    case "TypeOpExpr":
      return { ...node, expr: rewriteExpressionIdentifiers(node.expr, renames) };
    case "QuantifiedExpr": {
      const filtered = renames.filter(([src]) => src !== node.varName && !src.startsWith(`${node.varName}.`));
      return { ...node, body: rewriteExpressionIdentifiers(node.body, filtered) };
    }
    default:
      return node;
  }
}

export type SysML2Env = Readonly<Record<string, number | boolean | string | SysML2Value>>;

function resolveValueInEnv(name: string, env: SysML2Env): SysML2Value | undefined {
  const raw = resolveIdentifierInEnv(name, env);
  if (raw === undefined) return undefined;
  if (typeof raw === "object" && raw !== null && "kind" in raw) return raw;
  if (typeof raw === "boolean") return { kind: "boolean", value: raw };
  if (typeof raw === "string") return { kind: "string", value: raw };
  if (typeof raw === "number") return fromJsNumber(raw);
  return undefined;
}

function resolveIdentifierInEnv(name: string, env: SysML2Env): number | boolean | string | SysML2Value | undefined {
  if (name in env) return env[name];
  // Fallback: try unqualified leaf name (`sled.mass` -> `mass`) or vice-versa
  const dotIdx = name.lastIndexOf(".");
  if (dotIdx !== -1) {
    const shortName = name.slice(dotIdx + 1);
    if (shortName in env) return env[shortName];
  } else {
    for (const [k, v] of Object.entries(env)) {
      if (k.endsWith(`.${name}`)) return v;
    }
  }
  return undefined;
}

function evalBuiltinCallValue(
  callee: string,
  args: SysML2Value[],
  lambda?: Extract<SysML2ExprAst, { kind: "LambdaExpr" }>,
  evalWithEnv?: (node: SysML2ExprAst, extra: Record<string, SysML2Value>) => SysML2Value,
): SysML2Value {
  const calleeIdx = callee.lastIndexOf("::");
  const fnName = (calleeIdx !== -1 ? callee.slice(calleeIdx + 2) : callee).toLowerCase();

  // Lambda-bodied sequence control functions
  if (lambda && evalWithEnv && args.length >= 1) {
    const seqVal = args[0]!;
    if (seqVal.kind === "undecided") return seqVal;
    const items = seqVal.kind === "sequence" ? seqVal.items : [seqVal];
    const paramName = lambda.params[0] ?? "x";
    const evalLambdaWithBindings = (paramEnv: Record<string, SysML2Value>): SysML2Value => {
      const bound: Record<string, SysML2Value> = { ...paramEnv };
      if (lambda.localBindings) {
        for (const b of lambda.localBindings) {
          bound[b.name] = evalWithEnv(b.expr, bound);
        }
      }
      return evalWithEnv(lambda.body, bound);
    };
    if (fnName === "select" || fnName === "reject") {
      const kept: SysML2Value[] = [];
      for (const item of items) {
        const res = unwrapSingletonSequence(evalLambdaWithBindings({ [paramName]: item }));
        if (res.kind === "undecided") return res;
        if (res.kind !== "boolean") {
          return makeUndecided("unsupported_construct", `${fnName} predicate did not evaluate to Boolean`);
        }
        if ((fnName === "select" && res.value) || (fnName === "reject" && !res.value)) {
          kept.push(item);
        }
      }
      return { kind: "sequence", items: kept };
    }
    if (fnName === "collect") {
      return {
        kind: "sequence",
        items: items.map((item) => evalLambdaWithBindings({ [paramName]: item })),
      };
    }
    if (fnName === "forall") {
      let hasUndecided: SysML2Value | null = null;
      for (const item of items) {
        const res = unwrapSingletonSequence(evalLambdaWithBindings({ [paramName]: item }));
        if (res.kind === "boolean" && !res.value) return { kind: "boolean", value: false };
        if (res.kind === "undecided") hasUndecided = res;
      }
      return hasUndecided ?? { kind: "boolean", value: true };
    }
    if (fnName === "exists") {
      let hasUndecided: SysML2Value | null = null;
      for (const item of items) {
        const res = unwrapSingletonSequence(evalLambdaWithBindings({ [paramName]: item }));
        if (res.kind === "boolean" && res.value) return { kind: "boolean", value: true };
        if (res.kind === "undecided") hasUndecided = res;
      }
      return hasUndecided ?? { kind: "boolean", value: false };
    }
    if (fnName === "reduce") {
      if (items.length === 0) return { kind: "sequence", items: [] };
      const p1 = lambda.params[0] ?? "acc";
      const p2 = lambda.params[1] ?? "x";
      let acc = items[0]!;
      for (let i = 1; i < items.length; i++) {
        acc = evalLambdaWithBindings({ [p1]: acc, [p2]: items[i]! });
        if (acc.kind === "undecided") return acc;
      }
      return acc;
    }
  }

  // Sequence aggregations
  const flatItems = (v: SysML2Value): readonly SysML2Value[] => (v.kind === "sequence" ? v.items : [v]);
  if (fnName === "sum") {
    const items = args.length === 1 ? flatItems(args[0]!) : args;
    if (items.length === 0) return { kind: "integer", value: 0n };
    let acc = items[0]!;
    for (let i = 1; i < items.length; i++) acc = addSysML2Values(acc, items[i]!);
    return acc;
  }
  if (fnName === "product") {
    const items = args.length === 1 ? flatItems(args[0]!) : args;
    if (items.length === 0) return { kind: "integer", value: 1n };
    let acc = items[0]!;
    for (let i = 1; i < items.length; i++) acc = mulSysML2Values(acc, items[i]!);
    return acc;
  }
  if (fnName === "size") {
    const arg = args[0];
    if (!arg) return { kind: "integer", value: 0n };
    if (arg.kind === "undecided") return arg;
    return { kind: "integer", value: BigInt(arg.kind === "sequence" ? arg.items.length : 1) };
  }
  if (fnName === "isempty") {
    const arg = args[0];
    if (!arg) return { kind: "boolean", value: true };
    if (arg.kind === "undecided") return arg;
    return { kind: "boolean", value: arg.kind === "sequence" ? arg.items.length === 0 : false };
  }
  if (fnName === "notempty") {
    const arg = args[0];
    if (!arg) return { kind: "boolean", value: false };
    if (arg.kind === "undecided") return arg;
    return { kind: "boolean", value: arg.kind === "sequence" ? arg.items.length > 0 : true };
  }
  if (fnName === "tostring") {
    const arg = args[0];
    if (!arg) return { kind: "string", value: "" };
    if (arg.kind === "undecided") return arg;
    return { kind: "string", value: arg.kind === "string" ? arg.value : formatSysML2Value(arg) };
  }

  for (const a of args) {
    if (a.kind === "undecided") return a;
  }

  if (fnName === "min" || fnName === "max") {
    const items = args.length === 1 && args[0]!.kind === "sequence" ? args[0]!.items : args;
    if (items.length === 0) return { kind: "sequence", items: [] };
    let best = items[0]!;
    for (let i = 1; i < items.length; i++) {
      const cmp = compareSysML2Values(fnName === "min" ? "<" : ">", items[i]!, best);
      if (cmp.verdict === "undecided") return makeUndecided("unsupported_construct", cmp.reason ?? "Incomparable");
      if (cmp.verdict === "satisfied") best = items[i]!;
    }
    return best;
  }

  if (fnName === "abs") {
    const a = args[0];
    if (!a) return makeUndecided("unsupported_construct", "abs() requires an argument");
    if (a.kind === "integer") return { kind: "integer", value: a.value < 0n ? -a.value : a.value };
    if (a.kind === "rational") return { kind: "rational", value: a.value.abs() };
    if (a.kind === "approx") return { kind: "approx", value: Math.abs(a.value) };
    if (a.kind === "quantity") {
      return {
        ...a,
        magnitude: typeof a.magnitude === "number" ? Math.abs(a.magnitude) : a.magnitude.abs(),
      };
    }
  }

  if (fnName === "floor" || fnName === "ceil" || fnName === "round" || fnName === "sign") {
    const a = args[0];
    if (!a) return makeUndecided("unsupported_construct", `${fnName}() requires an argument`);
    const r = toRational(a);
    if (r) {
      if (fnName === "floor") return { kind: "integer", value: r.floor() };
      if (fnName === "ceil") return { kind: "integer", value: r.ceil() };
      if (fnName === "sign") return { kind: "integer", value: r.isPositive() ? 1n : r.isNegative() ? -1n : 0n };
      const half = new Rational(1n, 2n, true);
      const fl = r.floor();
      const frac = r.frac();
      return { kind: "integer", value: frac.cmp(half) >= 0 ? fl + 1n : fl };
    }
  }

  const x = args[0] ? (toJsNumber(args[0]) ?? Number.NaN) : 0;
  const y = args[1] ? (toJsNumber(args[1]) ?? Number.NaN) : 0;
  switch (fnName) {
    case "sqrt": {
      const r = args[0] ? toRational(args[0]) : null;
      if (r && !r.isNegative()) {
        const sn = Math.round(Math.sqrt(Number(r.num)));
        const sd = Math.round(Math.sqrt(Number(r.den)));
        if (BigInt(sn) * BigInt(sn) === r.num && BigInt(sd) * BigInt(sd) === r.den) {
          return normalizeNumericScalar(new Rational(BigInt(sn), BigInt(sd)));
        }
      }
      return { kind: "approx", value: Math.sqrt(x) };
    }
    case "pow":
      return powSysML2Values(args[0] ?? { kind: "integer", value: 0n }, args[1] ?? { kind: "integer", value: 1n });
    case "sin":
      return { kind: "approx", value: Math.sin(x) };
    case "cos":
      return { kind: "approx", value: Math.cos(x) };
    case "tan":
      return { kind: "approx", value: Math.tan(x) };
    case "asin":
      return { kind: "approx", value: Math.asin(x) };
    case "acos":
      return { kind: "approx", value: Math.acos(x) };
    case "atan":
      return { kind: "approx", value: Math.atan(x) };
    case "atan2":
      return { kind: "approx", value: Math.atan2(x, y) };
    case "exp":
      return { kind: "approx", value: Math.exp(x) };
    case "ln":
    case "log":
      return { kind: "approx", value: Math.log(x) };
    case "floor":
      return fromJsNumber(Math.floor(x));
    case "ceil":
      return fromJsNumber(Math.ceil(x));
    case "round":
      return fromJsNumber(Math.round(x));
    case "sign":
      return fromJsNumber(Math.sign(x));
    default:
      return makeUndecided("unsupported_construct", `Unknown function '${callee}'`);
  }
}

/**
 * Evaluates a `SysML2ExprAst` or expression string into an exact `SysML2Value`
 * using exact Rational/BigInt arithmetic, unit conversion, and 3-valued soundness.
 */
export function evaluateSysML2Value(
  exprOrAst: string | SysML2ExprAst,
  env: SysML2Env = {},
  options?: { db?: QueryDB | undefined; kermlMode?: boolean | undefined },
): SysML2Value {
  const ast = typeof exprOrAst === "string" ? parseSysML2Expression(exprOrAst, options?.kermlMode ?? true) : exprOrAst;

  const evalNode = (node: SysML2ExprAst, localEnv: SysML2Env): SysML2Value => {
    switch (node.kind) {
      case "NumberLiteral":
        return node.raw ? fromNumberLiteralText(node.raw) : fromJsNumber(node.value);
      case "BooleanLiteral":
        return { kind: "boolean", value: node.value };
      case "StringLiteral":
        return { kind: "string", value: node.value };
      case "NullLiteral":
        return { kind: "sequence", items: [] };
      case "Identifier": {
        const resolved = resolveValueInEnv(node.name, localEnv);
        return resolved ?? makeUndecided("unbound_feature", `Unbound feature '${node.name}'`, node.name);
      }
      case "UnaryExpr": {
        const val = unwrapSingletonSequence(evalNode(node.operand, localEnv));
        if (node.op === "not") {
          if (val.kind === "undecided") return val;
          if (val.kind === "boolean") return { kind: "boolean", value: !val.value };
          return makeUndecided("unsupported_construct", `Cannot negate non-boolean '${val.kind}'`);
        }
        if (node.op === "-") return negSysML2Value(val);
        return val;
      }
      case "ConditionalExpr": {
        const cond = unwrapSingletonSequence(evalNode(node.condition, localEnv));
        if (cond.kind === "undecided") return cond;
        if (cond.kind !== "boolean") {
          return makeUndecided("unsupported_construct", `Condition evaluated to non-boolean '${cond.kind}'`);
        }
        return cond.value ? evalNode(node.thenExpr, localEnv) : evalNode(node.elseExpr, localEnv);
      }
      case "QuantityExpr": {
        const mag = unwrapSingletonSequence(evalNode(node.expr, localEnv));
        if (mag.kind === "undecided") return mag;
        const unitInfo = computeExactUnitScale(node.unitText, options?.db);
        if (!unitInfo) {
          return makeUndecided("unsupported_construct", `Unknown measurement unit '${node.unitText}'`);
        }
        const rat = toRational(mag);
        const num = rat ?? toJsNumber(mag);
        if (num === null) {
          return makeUndecided("unsupported_construct", `Quantity magnitude must be numeric, got '${mag.kind}'`);
        }
        return {
          kind: "quantity",
          magnitude: num,
          dimension: unitInfo.dimension,
          scale: unitInfo.scale,
          unitDisplay: unitInfo.display,
        };
      }
      case "SequenceExpr":
        return { kind: "sequence", items: node.items.map((i) => evalNode(i, localEnv)) };
      case "RangeExpr": {
        const sVal = unwrapSingletonSequence(evalNode(node.start, localEnv));
        const eVal = unwrapSingletonSequence(evalNode(node.end, localEnv));
        if (sVal.kind === "undecided") return sVal;
        if (eVal.kind === "undecided") return eVal;
        if (sVal.kind !== "integer" || eVal.kind !== "integer") {
          return makeUndecided("unsupported_construct", "Range bounds must be integers");
        }
        const diff = eVal.value - sVal.value;
        if (diff > 10_000n) {
          return makeUndecided("unsupported_construct", "Range exceeds evaluation limit (10,000 elements)");
        }
        const items: SysML2Value[] = [];
        for (let k = sVal.value; k <= eVal.value; k += 1n) {
          items.push({ kind: "integer", value: k });
        }
        return { kind: "sequence", items };
      }
      case "CallExpr": {
        const argVals = node.args.map((a) => evalNode(a, localEnv));
        return evalBuiltinCallValue(node.callee, argVals);
      }
      case "ArrowExpr": {
        const targetVal = evalNode(node.target, localEnv);
        const argVals = (node.args ?? []).map((a) => evalNode(a, localEnv));
        return evalBuiltinCallValue(node.fn, [targetVal, ...argVals], node.lambda, (body, extra) =>
          evalNode(body, { ...localEnv, ...extra }),
        );
      }
      case "MemberExpr": {
        const targetVal = unwrapSingletonSequence(evalNode(node.target, localEnv));
        if (targetVal.kind === "undecided") return targetVal;
        if (targetVal.kind === "instance") {
          return (
            targetVal.fields.get(node.member) ??
            makeUndecided("unbound_feature", `Unknown field '${node.member}'`, node.member)
          );
        }
        if (targetVal.kind === "sequence") {
          return {
            kind: "sequence",
            items: targetVal.items.map((item) =>
              item.kind === "instance"
                ? (item.fields.get(node.member) ??
                  makeUndecided("unbound_feature", `Unknown field '${node.member}'`, node.member))
                : makeUndecided("unsupported_construct", `Cannot access member '.${node.member}' on '${item.kind}'`),
            ),
          };
        }
        return makeUndecided("unsupported_construct", `Cannot access member '.${node.member}' on '${targetVal.kind}'`);
      }
      case "IndexExpr": {
        const targetVal = evalNode(node.target, localEnv);
        const idxVal = unwrapSingletonSequence(evalNode(node.index, localEnv));
        if (targetVal.kind === "undecided") return targetVal;
        if (idxVal.kind === "undecided") return idxVal;
        if (idxVal.kind !== "integer") {
          return makeUndecided("unsupported_construct", "Sequence index must be an integer");
        }
        const items = targetVal.kind === "sequence" ? targetVal.items : [targetVal];
        const idx = Number(idxVal.value) - 1; // KerML indexing is 1-based
        if (idx < 0 || idx >= items.length) return { kind: "sequence", items: [] };
        return items[idx]!;
      }
      case "BinaryExpr": {
        if (node.op === "??") {
          const l = evalNode(node.left, localEnv);
          if (l.kind === "sequence" && l.items.length === 0) return evalNode(node.right, localEnv);
          return l;
        }
        if (node.op === "and") {
          const l = unwrapSingletonSequence(evalNode(node.left, localEnv));
          if (l.kind === "boolean" && !l.value) return { kind: "boolean", value: false };
          const r = unwrapSingletonSequence(evalNode(node.right, localEnv));
          if (r.kind === "boolean" && !r.value) return { kind: "boolean", value: false };
          if (l.kind === "undecided") return l;
          if (r.kind === "undecided") return r;
          if (l.kind === "boolean" && r.kind === "boolean") return { kind: "boolean", value: true };
          return makeUndecided("unsupported_construct", "Logical 'and' requires boolean operands");
        }
        if (node.op === "or") {
          const l = unwrapSingletonSequence(evalNode(node.left, localEnv));
          if (l.kind === "boolean" && l.value) return { kind: "boolean", value: true };
          const r = unwrapSingletonSequence(evalNode(node.right, localEnv));
          if (r.kind === "boolean" && r.value) return { kind: "boolean", value: true };
          if (l.kind === "undecided") return l;
          if (r.kind === "undecided") return r;
          if (l.kind === "boolean" && r.kind === "boolean") return { kind: "boolean", value: false };
          return makeUndecided("unsupported_construct", "Logical 'or' requires boolean operands");
        }
        if (node.op === "xor") {
          const l = unwrapSingletonSequence(evalNode(node.left, localEnv));
          if (l.kind === "undecided") return l;
          const r = unwrapSingletonSequence(evalNode(node.right, localEnv));
          if (r.kind === "undecided") return r;
          if (l.kind === "boolean" && r.kind === "boolean") return { kind: "boolean", value: l.value !== r.value };
          return makeUndecided("unsupported_construct", "Logical 'xor' requires boolean operands");
        }
        if (node.op === "implies") {
          const l = unwrapSingletonSequence(evalNode(node.left, localEnv));
          if (l.kind === "boolean" && !l.value) return { kind: "boolean", value: true };
          const r = unwrapSingletonSequence(evalNode(node.right, localEnv));
          if (r.kind === "boolean" && r.value) return { kind: "boolean", value: true };
          if (l.kind === "undecided") return l;
          if (r.kind === "undecided") return r;
          if (l.kind === "boolean" && r.kind === "boolean") return { kind: "boolean", value: r.value };
          return makeUndecided("unsupported_construct", "Logical 'implies' requires boolean operands");
        }

        const lv = evalNode(node.left, localEnv);
        const rv = evalNode(node.right, localEnv);
        switch (node.op) {
          case "+":
            return addSysML2Values(lv, rv);
          case "-":
            return subSysML2Values(lv, rv);
          case "*":
            return mulSysML2Values(lv, rv);
          case "/":
            return divSysML2Values(lv, rv);
          case "%":
            return modSysML2Values(lv, rv);
          case "^":
            return powSysML2Values(lv, rv);
          case "<=":
          case ">=":
          case "<":
          case ">":
          case "==":
          case "!=": {
            const cmp = compareSysML2Values(node.op, lv, rv);
            if (cmp.verdict === "undecided") {
              return makeUndecided("unbound_feature", cmp.reason ?? "Indeterminate comparison");
            }
            return { kind: "boolean", value: cmp.verdict === "satisfied" };
          }
        }
        return makeUndecided("unsupported_construct", `Unsupported binary operator '${node.op}'`);
      }
      case "LambdaExpr":
      case "NewExpr":
      case "TypeOpExpr":
        return makeUndecided("unsupported_construct", `Model-level evaluator required for '${node.kind}'`);
      case "QuantifiedExpr": {
        if (node.varType === "Boolean") {
          const evalBool = (b: boolean): SysML2Value =>
            unwrapSingletonSequence(
              evalNode(node.body, { ...localEnv, [node.varName]: { kind: "boolean", value: b } }),
            );
          const tVal = evalBool(true);
          const fVal = evalBool(false);
          if (tVal.kind === "boolean" && fVal.kind === "boolean") {
            return {
              kind: "boolean",
              value: node.quantifier === "forall" ? tVal.value && fVal.value : tVal.value || fVal.value,
            };
          }
          if (node.quantifier === "forall") {
            if ((tVal.kind === "boolean" && !tVal.value) || (fVal.kind === "boolean" && !fVal.value)) {
              return { kind: "boolean", value: false };
            }
          } else {
            if ((tVal.kind === "boolean" && tVal.value) || (fVal.kind === "boolean" && fVal.value)) {
              return { kind: "boolean", value: true };
            }
          }
          return tVal.kind === "undecided"
            ? tVal
            : fVal.kind === "undecided"
              ? fVal
              : makeUndecided("unsupported_construct", "Quantified Boolean expression could not be decided");
        }
        return makeUndecided(
          "unsupported_construct",
          `Quantified expression '${node.quantifier} ${node.varName}' over infinite domain requires symbolic quantifier verification`,
        );
      }
    }
  };

  return evalNode(ast, env);
}

/**
 * Evaluates a `SysML2ExprAst` or expression string within `env` (legacy IEEE-754 scalar semantics).
 */
export function evaluateSysML2Expression(
  exprOrAst: string | SysML2ExprAst,
  env: SysML2Env = {},
): number | boolean | string {
  const ast = typeof exprOrAst === "string" ? parseSysML2Expression(exprOrAst, false) : exprOrAst;

  switch (ast.kind) {
    case "NumberLiteral":
      return ast.value;
    case "BooleanLiteral":
      return ast.value;
    case "StringLiteral":
      return ast.value;
    case "Identifier": {
      const resolved = resolveIdentifierInEnv(ast.name, env);
      if (resolved === undefined) return Number.NaN;
      if (typeof resolved === "object" && resolved !== null && "kind" in resolved) {
        return projectToLegacyScalar(resolved);
      }
      return resolved;
    }
    case "UnaryExpr": {
      const val = evaluateSysML2Expression(ast.operand, env);
      if (ast.op === "not") return !val;
      if (ast.op === "-") return -Number(val);
      return Number(val);
    }
    case "ConditionalExpr": {
      const cond = Boolean(evaluateSysML2Expression(ast.condition, env));
      return cond ? evaluateSysML2Expression(ast.thenExpr, env) : evaluateSysML2Expression(ast.elseExpr, env);
    }
    case "CallExpr": {
      const vals = ast.args.map((a) => Number(evaluateSysML2Expression(a, env)));
      const x = vals[0] ?? 0;
      const y = vals[1] ?? 0;
      const rawCallee = ast.callee;
      const calleeIdx = rawCallee.lastIndexOf("::");
      const fnName = (calleeIdx !== -1 ? rawCallee.slice(calleeIdx + 2) : rawCallee).toLowerCase();
      switch (fnName) {
        case "abs":
          return Math.abs(x);
        case "sqrt":
          return Math.sqrt(x);
        case "min":
          return Math.min(...vals);
        case "max":
          return Math.max(...vals);
        case "pow":
          return Math.pow(x, y);
        case "sin":
          return Math.sin(x);
        case "cos":
          return Math.cos(x);
        case "tan":
          return Math.tan(x);
        case "asin":
          return Math.asin(x);
        case "acos":
          return Math.acos(x);
        case "atan":
          return Math.atan(x);
        case "atan2":
          return Math.atan2(x, y);
        case "exp":
          return Math.exp(x);
        case "ln":
        case "log":
          return Math.log(x);
        case "floor":
          return Math.floor(x);
        case "ceil":
          return Math.ceil(x);
        case "round":
          return Math.round(x);
        case "sign":
          return Math.sign(x);
        default:
          return x;
      }
    }
    case "BinaryExpr": {
      if (ast.op === "and") {
        const l = Boolean(evaluateSysML2Expression(ast.left, env));
        if (!l) return false;
        return Boolean(evaluateSysML2Expression(ast.right, env));
      }
      if (ast.op === "or") {
        const l = Boolean(evaluateSysML2Expression(ast.left, env));
        if (l) return true;
        return Boolean(evaluateSysML2Expression(ast.right, env));
      }
      if (ast.op === "xor") {
        const l = Boolean(evaluateSysML2Expression(ast.left, env));
        const r = Boolean(evaluateSysML2Expression(ast.right, env));
        return l !== r;
      }
      if (ast.op === "implies") {
        const l = Boolean(evaluateSysML2Expression(ast.left, env));
        if (!l) return true;
        return Boolean(evaluateSysML2Expression(ast.right, env));
      }
      const lv = evaluateSysML2Expression(ast.left, env);
      const rv = evaluateSysML2Expression(ast.right, env);
      const ln = Number(lv);
      const rn = Number(rv);
      switch (ast.op) {
        case "+":
          return typeof lv === "string" || typeof rv === "string" ? `${lv}${rv}` : ln + rn;
        case "-":
          return ln - rn;
        case "*":
          return ln * rn;
        case "/":
          return rn !== 0 ? ln / rn : Number.NaN;
        case "%":
          return ln % rn;
        case "^":
          return Math.pow(ln, rn);
        case "<=":
          return ln <= rn + 1e-9;
        case ">=":
          return ln >= rn - 1e-9;
        case "<":
          return ln < rn;
        case ">":
          return ln > rn;
        case "==":
          if (typeof lv === "number" && typeof rv === "number") return Math.abs(ln - rn) <= 1e-9;
          return lv === rv;
        case "!=":
          if (typeof lv === "number" && typeof rv === "number") return Math.abs(ln - rn) > 1e-9;
          return lv !== rv;
        case "??":
          return lv;
      }
      return projectToLegacyScalar(evaluateSysML2Value(ast, env, { kermlMode: true }));
    }
    default: {
      const val = evaluateSysML2Value(ast, env, { kermlMode: true });
      return projectToLegacyScalar(val);
    }
  }
}

/**
 * Evaluates a compound boolean/arithmetic constraint with quantitative STL/robustness margin:
 * - `and` -> `min(margin(L), margin(R))`
 * - `or` -> `max(margin(L), margin(R))`
 * - `not` -> `-margin(operand)`
 * - `implies` -> `max(-margin(L), margin(R))`
 * - `a <= b` -> `b - a`
 * - `a >= b` -> `a - b`
 * - `a == b` -> `-|a - b|`
 */
export function evaluateSysML2Constraint(
  exprOrAst: string | SysML2ExprAst,
  env: SysML2Env = {},
  options?: { db?: QueryDB | undefined; kermlMode?: boolean | undefined },
): EvaluatedConstraintOutcome {
  const ast = typeof exprOrAst === "string" ? parseSysML2Expression(exprOrAst, options?.kermlMode ?? true) : exprOrAst;
  const violatedAtoms: string[] = [];

  function evalMargin(node: SysML2ExprAst): {
    verdict: ConstraintVerdict;
    margin: number;
    reason?: string | undefined;
    value?: SysML2Value | undefined;
  } {
    if (node.kind === "BooleanLiteral") {
      return {
        verdict: node.value ? "satisfied" : "violated",
        margin: node.value ? Infinity : -Infinity,
        value: { kind: "boolean", value: node.value },
      };
    }
    if (node.kind === "Identifier") {
      const v = resolveValueInEnv(node.name, env);
      if (!v) {
        return {
          verdict: "undecided",
          margin: 0,
          reason: `Unbound feature '${node.name}'`,
          value: makeUndecided("unbound_feature", `Unbound feature '${node.name}'`, node.name),
        };
      }
      if (v.kind === "undecided") {
        return { verdict: "undecided", margin: 0, reason: v.message, value: v };
      }
      if (v.kind === "boolean") {
        return { verdict: v.value ? "satisfied" : "violated", margin: v.value ? 1 : -1, value: v };
      }
      const b = Boolean(projectToLegacyScalar(v));
      return { verdict: b ? "satisfied" : "violated", margin: b ? 1 : -1, value: v };
    }
    if (node.kind === "UnaryExpr" && node.op === "not") {
      const prevLen = violatedAtoms.length;
      const inner = evalMargin(node.operand);
      if (inner.verdict === "undecided") {
        violatedAtoms.length = prevLen;
        return { verdict: "undecided", margin: 0, reason: inner.reason };
      }
      const verdict: ConstraintVerdict = inner.verdict === "satisfied" ? "violated" : "satisfied";
      violatedAtoms.length = prevLen;
      if (verdict === "violated") violatedAtoms.push(formatSysML2Expr(node));
      return { verdict, margin: -inner.margin };
    }
    if (node.kind === "BinaryExpr") {
      if (node.op === "and") {
        const l = evalMargin(node.left);
        const r = evalMargin(node.right);
        if (l.verdict === "violated" || r.verdict === "violated") {
          const margin =
            l.verdict === "violated" && r.verdict === "violated"
              ? Math.min(l.margin, r.margin)
              : l.verdict === "violated"
                ? l.margin
                : r.margin;
          return { verdict: "violated", margin };
        }
        if (l.verdict === "undecided" || r.verdict === "undecided") {
          return { verdict: "undecided", margin: 0, reason: l.reason ?? r.reason };
        }
        return { verdict: "satisfied", margin: Math.min(l.margin, r.margin) };
      }
      if (node.op === "or") {
        const prevLen = violatedAtoms.length;
        const l = evalMargin(node.left);
        const r = evalMargin(node.right);
        if (l.verdict === "satisfied" || r.verdict === "satisfied") {
          violatedAtoms.length = prevLen;
          const margin =
            l.verdict === "satisfied" && r.verdict === "satisfied"
              ? Math.max(l.margin, r.margin)
              : l.verdict === "satisfied"
                ? l.margin
                : r.margin;
          return { verdict: "satisfied", margin };
        }
        if (l.verdict === "undecided" || r.verdict === "undecided") {
          return { verdict: "undecided", margin: 0, reason: l.reason ?? r.reason };
        }
        return { verdict: "violated", margin: Math.max(l.margin, r.margin) };
      }
      if (node.op === "xor") {
        const prevLen = violatedAtoms.length;
        const l = evalMargin(node.left);
        const r = evalMargin(node.right);
        if (l.verdict === "undecided" || r.verdict === "undecided") {
          violatedAtoms.length = prevLen;
          return { verdict: "undecided", margin: 0, reason: l.reason ?? r.reason };
        }
        const sat = (l.verdict === "satisfied") !== (r.verdict === "satisfied");
        if (sat) violatedAtoms.length = prevLen;
        return {
          verdict: sat ? "satisfied" : "violated",
          margin: sat ? Math.abs(l.margin - r.margin) || 1 : -1,
        };
      }
      if (node.op === "implies") {
        const prevLen = violatedAtoms.length;
        const l = evalMargin(node.left);
        const r = evalMargin(node.right);
        if (l.verdict === "violated") {
          violatedAtoms.length = prevLen;
          const margin = r.verdict === "undecided" ? -l.margin : Math.max(-l.margin, r.margin);
          return { verdict: "satisfied", margin };
        }
        if (r.verdict === "satisfied") {
          violatedAtoms.length = prevLen;
          const margin = l.verdict === "undecided" ? r.margin : Math.max(-l.margin, r.margin);
          return { verdict: "satisfied", margin };
        }
        if (l.verdict === "undecided" || r.verdict === "undecided") {
          violatedAtoms.length = prevLen;
          return { verdict: "undecided", margin: 0, reason: l.reason ?? r.reason };
        }
        return { verdict: "violated", margin: Math.max(-l.margin, r.margin) };
      }

      if (
        node.op === "<=" ||
        node.op === ">=" ||
        node.op === "<" ||
        node.op === ">" ||
        node.op === "==" ||
        node.op === "!="
      ) {
        const lv = evaluateSysML2Value(node.left, env, options);
        const rv = evaluateSysML2Value(node.right, env, options);
        const cmp = compareSysML2Values(node.op, lv, rv);
        if (cmp.verdict === "violated") violatedAtoms.push(formatSysML2Expr(node));
        return {
          verdict: cmp.verdict,
          margin: cmp.margin,
          ...(cmp.reason ? { reason: cmp.reason } : {}),
        };
      }
    }

    const v = unwrapSingletonSequence(evaluateSysML2Value(node, env, options));
    if (v.kind === "undecided") {
      return { verdict: "undecided", margin: 0, reason: v.message, value: v };
    }
    if (v.kind === "boolean") {
      if (!v.value) violatedAtoms.push(formatSysML2Expr(node));
      return { verdict: v.value ? "satisfied" : "violated", margin: v.value ? 1 : -1, value: v };
    }
    const sat = Boolean(projectToLegacyScalar(v));
    if (!sat) violatedAtoms.push(formatSysML2Expr(node));
    return { verdict: sat ? "satisfied" : "violated", margin: sat ? 1 : -1, value: v };
  }

  const res = evalMargin(ast);
  const satisfied = res.verdict === "satisfied";
  return {
    satisfied,
    verdict: res.verdict,
    ...(res.reason ? { undecidedReason: res.reason } : {}),
    margin: res.margin,
    value: res.verdict === "undecided" ? "undecided" : satisfied,
    ...(res.value ? { exactValue: res.value } : {}),
    violatedAtoms,
  };
}

/**
 * Extracts all atomic relational comparisons from a `SysML2ExprAst` or expression string.
 */
export function extractAtomicComparisons(exprOrAst: string | SysML2ExprAst): AtomicComparisonConstraint[] {
  const ast = typeof exprOrAst === "string" ? parseSysML2Expression(exprOrAst) : exprOrAst;
  const out: AtomicComparisonConstraint[] = [];

  function visit(node: SysML2ExprAst, negated: boolean): void {
    if (node.kind === "UnaryExpr" && node.op === "not") {
      visit(node.operand, !negated);
      return;
    }
    if (node.kind === "BinaryExpr") {
      if (node.op === "and" || node.op === "or" || node.op === "xor") {
        visit(node.left, negated);
        visit(node.right, negated);
        return;
      }
      if (node.op === "implies") {
        visit(node.left, !negated);
        visit(node.right, negated);
        return;
      }
      if (
        node.op === "<=" ||
        node.op === ">=" ||
        node.op === "<" ||
        node.op === ">" ||
        node.op === "==" ||
        node.op === "!="
      ) {
        const lhs = formatSysML2Expr(node.left);
        const rhs = formatSysML2Expr(node.right);
        out.push({
          lhs,
          lhsAst: node.left,
          operator: node.op,
          rhs,
          rhsAst: node.right,
          negated,
          expression: `${lhs} ${node.op} ${rhs}`,
        });
      }
    }
  }

  visit(ast, false);
  return out;
}
