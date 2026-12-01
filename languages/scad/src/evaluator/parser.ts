// SPDX-License-Identifier: AGPL-3.0-or-later

import type { ScadCstNode } from "../patcher.js";

interface ScadToken {
  type: "ident" | "number" | "string" | "op" | "punct" | "directive" | "eof";
  text: string;
  start: number;
  end: number;
}

class SyntheticScadCstNode implements ScadCstNode {
  public type: string;
  public text: string;
  public startIndex: number;
  public endIndex: number;
  public startOffset: number;
  public endOffset: number;
  public children: ScadCstNode[];

  constructor(type: string, text: string, children: ScadCstNode[] = [], start = 0, end = text.length) {
    this.type = type;
    this.text = text;
    this.children = children;
    this.startIndex = start;
    this.endIndex = end;
    this.startOffset = start;
    this.endOffset = end;
  }

  get childCount(): number {
    return this.children.length;
  }

  child(index: number): ScadCstNode | null {
    return this.children[index] ?? null;
  }
}

function tokenizeScad(source: string): ScadToken[] {
  const tokens: ScadToken[] = [];
  let i = 0;
  const n = source.length;

  while (i < n) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    // Line comment
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    // Block comment
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    // include <...> or use <...> directive
    if (
      (source.startsWith("include", i) && /[ \t<]/.test(source[i + 7] ?? "")) ||
      (source.startsWith("use", i) && /[ \t<]/.test(source[i + 3] ?? ""))
    ) {
      const kwLen = source.startsWith("include", i) ? 7 : 3;
      let j = i + kwLen;
      while (j < n && (source[j] === " " || source[j] === "\t")) j++;
      if (source[j] === "<") {
        const closeAngle = source.indexOf(">", j + 1);
        if (closeAngle !== -1) {
          tokens.push({
            type: "directive",
            text: source.slice(i, closeAngle + 1),
            start: i,
            end: closeAngle + 1,
          });
          i = closeAngle + 1;
          continue;
        }
      }
    }
    // String literal
    if (ch === '"') {
      const start = i;
      i++;
      while (i < n && source[i] !== '"') {
        if (source[i] === "\\") i++;
        i++;
      }
      if (i < n) i++;
      tokens.push({ type: "string", text: source.slice(start, i), start, end: i });
      continue;
    }
    // Number literal
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(source[i + 1] ?? ""))) {
      const start = i;
      while (i < n && /[0-9]/.test(source[i]!)) i++;
      if (i < n && source[i] === "." && source[i + 1] !== ".") {
        i++;
        while (i < n && /[0-9]/.test(source[i]!)) i++;
      }
      if (i < n && (source[i] === "e" || source[i] === "E")) {
        i++;
        if (i < n && (source[i] === "+" || source[i] === "-")) i++;
        while (i < n && /[0-9]/.test(source[i]!)) i++;
      }
      tokens.push({ type: "number", text: source.slice(start, i), start, end: i });
      continue;
    }
    // Identifier or $special
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(source[i]!)) i++;
      tokens.push({ type: "ident", text: source.slice(start, i), start, end: i });
      continue;
    }
    // Two-character operators
    const two = source.slice(i, i + 2);
    if (two === "==" || two === "!=" || two === "<=" || two === ">=" || two === "&&" || two === "||") {
      tokens.push({ type: "op", text: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    // Single-character operators (including OpenSCAD modifiers *, !, #, %)
    if ("+-*/%^<>!?=#".includes(ch)) {
      tokens.push({ type: "op", text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    // Punctuation
    if ("(){}[],:;.".includes(ch)) {
      tokens.push({ type: "punct", text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    // Skip visual modifiers like #, %
    i++;
  }

  tokens.push({ type: "eof", text: "", start: n, end: n });
  return tokens;
}

const PRIMITIVE_MAP: Record<string, string> = {
  cube: "CubePrimitive",
  cylinder: "CylinderPrimitive",
  sphere: "SpherePrimitive",
  polyhedron: "PolyhedronPrimitive",
  polygon: "PolygonPrimitive",
  circle: "CirclePrimitive",
  square: "SquarePrimitive",
};

const TRANSFORM_OPS = new Set(["translate", "rotate", "scale", "mirror", "multmatrix", "color", "offset"]);
const BOOLEAN_OPS = new Set(["union", "difference", "intersection", "hull", "minkowski"]);
const EXTRUDE_OPS = new Set(["linear_extrude", "rotate_extrude"]);

/**
 * Parses OpenSCAD source code synchronously into a CST tree compatible with `ScadEvaluator`.
 */
export function parseScadSource(source: string): ScadCstNode {
  const tokens = tokenizeScad(source);
  let pos = 0;

  const peek = (offset = 0): ScadToken => tokens[pos + offset] ?? tokens[tokens.length - 1]!;
  const next = (): ScadToken => {
    const tok = peek();
    if (pos < tokens.length - 1) pos++;
    return tok;
  };
  const matchText = (txt: string): boolean => {
    if (peek().text === txt) {
      next();
      return true;
    }
    return false;
  };

  const wrapExpr = (node: ScadCstNode): ScadCstNode => {
    if (node.type === "Expression") return node;
    return new SyntheticScadCstNode("Expression", node.text, [node], node.startIndex, node.endIndex);
  };

  function parseExpression(): ScadCstNode {
    const startTok = peek();
    if (startTok.type === "ident" && startTok.text === "let" && peek(1).text === "(") {
      next(); // 'let'
      next(); // '('
      const argList = parseArgumentList();
      matchText(")");
      const body = parseExpression();
      return wrapExpr(
        new SyntheticScadCstNode(
          "LetExpression",
          source.slice(startTok.start, body.endIndex),
          [argList, body],
          startTok.start,
          body.endIndex,
        ),
      );
    }
    const cond = parseLogicalOr();
    if (matchText("?")) {
      const thenBranch = parseExpression();
      matchText(":");
      const elseBranch = parseExpression();
      return wrapExpr(
        new SyntheticScadCstNode(
          "ConditionalExpression",
          source.slice(cond.startIndex ?? 0, elseBranch.endIndex ?? 0),
          [cond, new SyntheticScadCstNode("?", "?"), thenBranch, new SyntheticScadCstNode(":", ":"), elseBranch],
          cond.startIndex,
          elseBranch.endIndex,
        ),
      );
    }
    return wrapExpr(cond);
  }

  function parseLogicalOr(): ScadCstNode {
    let left = parseLogicalAnd();
    while (peek().text === "||") {
      const opTok = next();
      const right = parseLogicalAnd();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode("||", opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseLogicalAnd(): ScadCstNode {
    let left = parseEquality();
    while (peek().text === "&&") {
      const opTok = next();
      const right = parseEquality();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode("&&", opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseEquality(): ScadCstNode {
    let left = parseRelational();
    while (peek().text === "==" || peek().text === "!=") {
      const opTok = next();
      const right = parseRelational();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode(opTok.text, opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseRelational(): ScadCstNode {
    let left = parseAdditive();
    while (peek().text === "<" || peek().text === "<=" || peek().text === ">" || peek().text === ">=") {
      const opTok = next();
      const right = parseAdditive();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode(opTok.text, opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseAdditive(): ScadCstNode {
    let left = parseMultiplicative();
    while (peek().text === "+" || peek().text === "-") {
      const opTok = next();
      const right = parseMultiplicative();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode(opTok.text, opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseMultiplicative(): ScadCstNode {
    let left = parsePower();
    while (peek().text === "*" || peek().text === "/" || peek().text === "%") {
      const opTok = next();
      const right = parsePower();
      left = new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode(opTok.text, opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parsePower(): ScadCstNode {
    const left = parseUnary();
    if (peek().text === "^") {
      const opTok = next();
      const right = parsePower();
      return new SyntheticScadCstNode(
        "BinaryExpression",
        source.slice(left.startIndex ?? 0, right.endIndex ?? 0),
        [wrapExpr(left), new SyntheticScadCstNode("^", opTok.text), wrapExpr(right)],
        left.startIndex,
        right.endIndex,
      );
    }
    return left;
  }

  function parseUnary(): ScadCstNode {
    if (peek().text === "-" || peek().text === "+" || peek().text === "!") {
      const opTok = next();
      const operand = parseUnary();
      return new SyntheticScadCstNode(
        "UnaryExpression",
        source.slice(opTok.start, operand.endIndex ?? opTok.end),
        [new SyntheticScadCstNode(opTok.text, opTok.text, [], opTok.start, opTok.end), wrapExpr(operand)],
        opTok.start,
        operand.endIndex,
      );
    }
    return parsePostfix();
  }

  function parsePostfix(): ScadCstNode {
    let expr = parsePrimary();
    while (true) {
      if (peek().text === "(") {
        const openTok = next();
        const argList = parseArgumentList();
        const closeTok = matchText(")") ? tokens[pos - 1]! : openTok;
        expr = new SyntheticScadCstNode(
          "PostfixExpression",
          source.slice(expr.startIndex ?? 0, closeTok.end),
          [expr, new SyntheticScadCstNode("(", "("), argList, new SyntheticScadCstNode(")", ")")],
          expr.startIndex,
          closeTok.end,
        );
      } else if (peek().text === "[") {
        const openTok = next();
        const idxExpr = parseExpression();
        const closeTok = matchText("]") ? tokens[pos - 1]! : openTok;
        expr = new SyntheticScadCstNode(
          "PostfixExpression",
          source.slice(expr.startIndex ?? 0, closeTok.end),
          [expr, new SyntheticScadCstNode("[", "["), wrapExpr(idxExpr), new SyntheticScadCstNode("]", "]")],
          expr.startIndex,
          closeTok.end,
        );
      } else if (peek().text === ".") {
        next();
        const propTok = next();
        expr = new SyntheticScadCstNode(
          "PostfixExpression",
          source.slice(expr.startIndex ?? 0, propTok.end),
          [
            expr,
            new SyntheticScadCstNode(".", "."),
            new SyntheticScadCstNode("IDENTIFIER", propTok.text, [], propTok.start, propTok.end),
          ],
          expr.startIndex,
          propTok.end,
        );
      } else {
        break;
      }
    }
    return expr;
  }

  function parsePrimary(): ScadCstNode {
    const tok = peek();
    if (tok.type === "number") {
      next();
      return new SyntheticScadCstNode("NUMBER", tok.text, [], tok.start, tok.end);
    }
    if (tok.type === "string") {
      next();
      return new SyntheticScadCstNode("STRING", tok.text, [], tok.start, tok.end);
    }
    if (tok.type === "ident") {
      next();
      if (tok.text === "true" || tok.text === "false") {
        return new SyntheticScadCstNode("BOOLEAN", tok.text, [], tok.start, tok.end);
      }
      if (tok.text === "undef") {
        return new SyntheticScadCstNode("UNDEF", tok.text, [], tok.start, tok.end);
      }
      return new SyntheticScadCstNode("IDENTIFIER", tok.text, [], tok.start, tok.end);
    }
    if (tok.text === "(") {
      const openTok = next();
      const inner = parseExpression();
      const closeTok = matchText(")") ? tokens[pos - 1]! : openTok;
      return new SyntheticScadCstNode(
        "ParenthesizedExpression",
        source.slice(openTok.start, closeTok.end),
        [new SyntheticScadCstNode("(", "("), wrapExpr(inner), new SyntheticScadCstNode(")", ")")],
        openTok.start,
        closeTok.end,
      );
    }
    if (tok.text === "[") {
      const openTok = next();
      if (matchText("]")) {
        const closeTok = tokens[pos - 1]!;
        return new SyntheticScadCstNode("VectorLiteral", "[]", [], openTok.start, closeTok.end);
      }
      // Check for list comprehension `[for (v = range) ...]`
      if (peek().text === "for") {
        next(); // 'for'
        matchText("(");
        const varTok = next();
        matchText("=");
        const rangeExpr = parseExpression();
        matchText(")");
        let condExpr: ScadCstNode | undefined;
        if (peek().text === "if") {
          next();
          matchText("(");
          condExpr = parseExpression();
          matchText(")");
        }
        const bodyExpr = parseExpression();
        const closeTok = matchText("]") ? tokens[pos - 1]! : openTok;
        const compChildren: ScadCstNode[] = [
          new SyntheticScadCstNode("IDENTIFIER", varTok.text, [], varTok.start, varTok.end),
          wrapExpr(rangeExpr),
          wrapExpr(bodyExpr),
        ];
        if (condExpr) compChildren.push(wrapExpr(condExpr));
        const compNode = new SyntheticScadCstNode(
          "ListComprehension",
          source.slice(openTok.start, closeTok.end),
          compChildren,
          openTok.start,
          closeTok.end,
        );
        return new SyntheticScadCstNode(
          "VectorLiteral",
          source.slice(openTok.start, closeTok.end),
          [compNode],
          openTok.start,
          closeTok.end,
        );
      }
      const firstExpr = parseExpression();
      if (matchText(":")) {
        const secondExpr = parseExpression();
        const rangeChildren: ScadCstNode[] = [
          new SyntheticScadCstNode("[", "["),
          wrapExpr(firstExpr),
          new SyntheticScadCstNode(":", ":"),
          wrapExpr(secondExpr),
        ];
        if (matchText(":")) {
          const thirdExpr = parseExpression();
          rangeChildren.push(new SyntheticScadCstNode(":", ":"), wrapExpr(thirdExpr));
        }
        const closeTok = matchText("]") ? tokens[pos - 1]! : openTok;
        rangeChildren.push(new SyntheticScadCstNode("]", "]"));
        return new SyntheticScadCstNode(
          "RangeLiteral",
          source.slice(openTok.start, closeTok.end),
          rangeChildren,
          openTok.start,
          closeTok.end,
        );
      }
      const vecChildren: ScadCstNode[] = [new SyntheticScadCstNode("[", "["), wrapExpr(firstExpr)];
      while (matchText(",")) {
        if (peek().text === "]") break;
        vecChildren.push(new SyntheticScadCstNode(",", ","));
        vecChildren.push(wrapExpr(parseExpression()));
      }
      const closeTok = matchText("]") ? tokens[pos - 1]! : openTok;
      vecChildren.push(new SyntheticScadCstNode("]", "]"));
      return new SyntheticScadCstNode(
        "VectorLiteral",
        source.slice(openTok.start, closeTok.end),
        vecChildren,
        openTok.start,
        closeTok.end,
      );
    }
    next();
    return new SyntheticScadCstNode("UNDEF", "undef", [], tok.start, tok.end);
  }

  function parseArgumentList(): ScadCstNode {
    const start = peek().start;
    const args: ScadCstNode[] = [];
    while (peek().type !== "eof" && peek().text !== ")") {
      const argStart = peek().start;
      if (peek().type === "ident" && peek(1).text === "=") {
        const nameTok = next();
        next(); // '='
        const valExpr = parseExpression();
        args.push(
          new SyntheticScadCstNode(
            "Argument",
            source.slice(argStart, valExpr.endIndex ?? nameTok.end),
            [
              new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
              new SyntheticScadCstNode("=", "="),
              wrapExpr(valExpr),
            ],
            argStart,
            valExpr.endIndex,
          ),
        );
      } else {
        const valExpr = parseExpression();
        args.push(
          new SyntheticScadCstNode(
            "Argument",
            source.slice(argStart, valExpr.endIndex ?? argStart),
            [wrapExpr(valExpr)],
            argStart,
            valExpr.endIndex,
          ),
        );
      }
      if (!matchText(",")) break;
    }
    const end = peek().start;
    return new SyntheticScadCstNode("ArgumentList", source.slice(start, end), args, start, end);
  }

  function parseParameterList(): ScadCstNode {
    const start = peek().start;
    const params: ScadCstNode[] = [];
    while (peek().type !== "eof" && peek().text !== ")") {
      if (peek().type !== "ident") {
        next();
        continue;
      }
      const nameTok = next();
      const paramChildren: ScadCstNode[] = [
        new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
      ];
      let endPos = nameTok.end;
      if (matchText("=")) {
        paramChildren.push(new SyntheticScadCstNode("=", "="));
        const defExpr = parseExpression();
        paramChildren.push(wrapExpr(defExpr));
        endPos = defExpr.endIndex ?? endPos;
      }
      params.push(
        new SyntheticScadCstNode(
          "Parameter",
          source.slice(nameTok.start, endPos),
          paramChildren,
          nameTok.start,
          endPos,
        ),
      );
      if (!matchText(",")) break;
    }
    const end = peek().start;
    return new SyntheticScadCstNode("ParameterList", source.slice(start, end), params, start, end);
  }

  function parseBlockStatement(): ScadCstNode {
    const openTok = next(); // '{'
    const children: ScadCstNode[] = [new SyntheticScadCstNode("{", "{", [], openTok.start, openTok.end)];
    while (peek().type !== "eof" && peek().text !== "}") {
      const stmt = parseStatement();
      if (stmt) children.push(stmt);
    }
    const closeTok = matchText("}") ? tokens[pos - 1]! : openTok;
    children.push(new SyntheticScadCstNode("}", "}", [], closeTok.start, closeTok.end));
    return new SyntheticScadCstNode(
      "BlockStatement",
      source.slice(openTok.start, closeTok.end),
      children,
      openTok.start,
      closeTok.end,
    );
  }

  function parseStatement(): ScadCstNode | null {
    while (matchText(";")) {
      // skip empty semicolons
    }
    const tok = peek();
    if (tok.type === "eof" || tok.text === "}") return null;

    // Preserve OpenSCAD suppress/root/debug/background modifiers (*, !, #, %) before statements
    if (tok.type === "op" && (tok.text === "*" || tok.text === "!" || tok.text === "#" || tok.text === "%")) {
      const modTok = next();
      const modNode = new SyntheticScadCstNode("Modifier", modTok.text, [], modTok.start, modTok.end);
      const innerStmt = parseStatement();
      if (!innerStmt) return null;
      const endPos = innerStmt.endIndex ?? modTok.end;
      return new SyntheticScadCstNode(
        "Statement",
        source.slice(modTok.start, endPos),
        [modNode, innerStmt],
        modTok.start,
        endPos,
      );
    }

    if (peek().type === "directive") {
      const dirTok = next();
      const stmtType = dirTok.text.startsWith("include") ? "IncludeStatement" : "UseStatement";
      const termType = dirTok.text.startsWith("include") ? "INCLUDE_DIRECTIVE" : "USE_DIRECTIVE";
      const dirNode = new SyntheticScadCstNode(
        stmtType,
        dirTok.text,
        [new SyntheticScadCstNode(termType, dirTok.text, [], dirTok.start, dirTok.end)],
        dirTok.start,
        dirTok.end,
      );
      return new SyntheticScadCstNode("Statement", dirTok.text, [dirNode], dirTok.start, dirTok.end);
    }

    if (peek().text === "{") {
      const blk = parseBlockStatement();
      return new SyntheticScadCstNode("Statement", blk.text, [blk], blk.startIndex, blk.endIndex);
    }

    // module declaration
    if (peek().type === "ident" && peek().text === "module") {
      const modStart = next().start;
      const nameTok = next();
      matchText("(");
      const paramList = parseParameterList();
      matchText(")");
      const body = parseStatement();
      const endPos = body?.endIndex ?? nameTok.end;
      const decl = new SyntheticScadCstNode(
        "ModuleDeclaration",
        source.slice(modStart, endPos),
        [
          new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
          paramList,
          ...(body ? [body] : []),
        ],
        modStart,
        endPos,
      );
      return new SyntheticScadCstNode("Statement", decl.text, [decl], modStart, endPos);
    }

    // function declaration
    if (peek().type === "ident" && peek().text === "function") {
      const fnStart = next().start;
      const nameTok = next();
      matchText("(");
      const paramList = parseParameterList();
      matchText(")");
      matchText("=");
      const bodyExpr = parseExpression();
      matchText(";");
      const endPos = bodyExpr.endIndex ?? nameTok.end;
      const decl = new SyntheticScadCstNode(
        "FunctionDeclaration",
        source.slice(fnStart, endPos),
        [
          new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
          paramList,
          wrapExpr(bodyExpr),
        ],
        fnStart,
        endPos,
      );
      return new SyntheticScadCstNode("Statement", decl.text, [decl], fnStart, endPos);
    }

    // if statement
    if (peek().type === "ident" && peek().text === "if") {
      const ifStart = next().start;
      matchText("(");
      const condExpr = parseExpression();
      matchText(")");
      const thenStmt = parseStatement();
      const children: ScadCstNode[] = [wrapExpr(condExpr)];
      if (thenStmt) children.push(thenStmt);
      let endPos = thenStmt?.endIndex ?? condExpr.endIndex ?? ifStart;
      if (peek().type === "ident" && peek().text === "else") {
        next();
        const elseStmt = parseStatement();
        if (elseStmt) {
          children.push(elseStmt);
          endPos = elseStmt.endIndex ?? endPos;
        }
      }
      const ifNode = new SyntheticScadCstNode("IfStatement", source.slice(ifStart, endPos), children, ifStart, endPos);
      return new SyntheticScadCstNode("Statement", ifNode.text, [ifNode], ifStart, endPos);
    }

    // for statement (supports single or comma-separated multiple loop variables)
    if (peek().type === "ident" && peek().text === "for") {
      const forStart = next().start;
      matchText("(");
      const bindings: { nameTok: ScadToken; rangeExpr: ScadCstNode }[] = [];
      while (peek().type !== "eof" && peek().text !== ")") {
        const vTok = next();
        matchText("=");
        const rExpr = parseExpression();
        bindings.push({ nameTok: vTok, rangeExpr: rExpr });
        if (!matchText(",")) break;
      }
      matchText(")");
      let bodyStmt = parseStatement();
      const endPos = bodyStmt?.endIndex ?? forStart;
      for (let b = bindings.length - 1; b >= 0; b--) {
        const { nameTok, rangeExpr } = bindings[b]!;
        const forNode = new SyntheticScadCstNode(
          "ForStatement",
          source.slice(forStart, endPos),
          [
            new SyntheticScadCstNode("IDENTIFIER", nameTok.text, [], nameTok.start, nameTok.end),
            wrapExpr(rangeExpr),
            ...(bodyStmt ? [bodyStmt] : []),
          ],
          forStart,
          endPos,
        );
        bodyStmt = new SyntheticScadCstNode("Statement", forNode.text, [forNode], forStart, endPos);
      }
      return bodyStmt;
    }

    // variable assignment (`name = expr;`)
    if (peek().type === "ident" && peek(1).text === "=") {
      const varTok = next();
      next(); // '='
      const valExpr = parseExpression();
      matchText(";");
      const endPos = valExpr.endIndex ?? varTok.end;
      const decl = new SyntheticScadCstNode(
        "VariableDeclaration",
        source.slice(varTok.start, endPos),
        [new SyntheticScadCstNode("IDENTIFIER", varTok.text, [], varTok.start, varTok.end), wrapExpr(valExpr)],
        varTok.start,
        endPos,
      );
      return new SyntheticScadCstNode("Statement", decl.text, [decl], varTok.start, endPos);
    }

    // Prefix operator or primitive/module call
    if (peek().type === "ident" && peek(1).text === "(") {
      const opTok = next();
      const opName = opTok.text;
      next(); // '('
      const argList = parseArgumentList();
      const closeParen = matchText(")") ? tokens[pos - 1]! : opTok;
      const callEnd = closeParen.end;
      const callText = source.slice(opTok.start, callEnd);

      // Check if prefix operator (TransformOp, BooleanOp, LinearExtrudeOp, TagPortOp)
      if (TRANSFORM_OPS.has(opName) || BOOLEAN_OPS.has(opName) || EXTRUDE_OPS.has(opName) || opName === "tag_port") {
        const opType = TRANSFORM_OPS.has(opName)
          ? "TransformOp"
          : BOOLEAN_OPS.has(opName)
            ? "BooleanOp"
            : EXTRUDE_OPS.has(opName)
              ? "LinearExtrudeOp"
              : "TagPortOp";
        const opNode = new SyntheticScadCstNode(opType, callText, [argList], opTok.start, callEnd);
        let childStmt: ScadCstNode;
        if (matchText(";")) {
          childStmt = new SyntheticScadCstNode("Statement", ";", [], callEnd, callEnd + 1);
        } else {
          childStmt = parseStatement() ?? new SyntheticScadCstNode("Statement", ";", [], callEnd, callEnd);
        }
        const prefixEnd = childStmt.endIndex ?? callEnd;
        const prefixNode = new SyntheticScadCstNode(
          "PrefixSolid",
          source.slice(opTok.start, prefixEnd),
          [opNode, childStmt],
          opTok.start,
          prefixEnd,
        );
        return new SyntheticScadCstNode("Statement", prefixNode.text, [prefixNode], opTok.start, prefixEnd);
      }

      // Otherwise it is a primitive (`cube`, `cylinder`, `sphere`, ...) or `ModuleInstantiation`
      const primType = PRIMITIVE_MAP[opName] ?? "ModuleInstantiation";
      const primChildren: ScadCstNode[] = [
        new SyntheticScadCstNode("IDENTIFIER", opName, [], opTok.start, opTok.end),
        argList,
      ];

      // Check if user-defined module instantiation has a child block or child statement (`my_mod() { ... }` or `my_mod() cube(5);`)
      if (
        primType === "ModuleInstantiation" &&
        peek().text !== ";" &&
        peek().text !== "." &&
        peek().text !== "}" &&
        peek().type !== "eof"
      ) {
        const modChildStmt = parseStatement();
        if (modChildStmt) {
          primChildren.push(modChildStmt);
        }
      }

      const primNode = new SyntheticScadCstNode(primType, callText, primChildren, opTok.start, callEnd);
      const primarySolid = new SyntheticScadCstNode("PrimarySolid", callText, [primNode], opTok.start, callEnd);
      const chainedChildren: ScadCstNode[] = [primarySolid];
      let chainEnd = callEnd;

      // Fluent method calls (`.translate(...).fillet(...)`)
      while (peek().text === ".") {
        const dotTok = next();
        const methodTok = next();
        matchText("(");
        const mArgs = parseArgumentList();
        const mClose = matchText(")") ? tokens[pos - 1]! : methodTok;
        chainEnd = mClose.end;
        chainedChildren.push(
          new SyntheticScadCstNode(
            "MethodCall",
            source.slice(dotTok.start, chainEnd),
            [new SyntheticScadCstNode("MethodName", methodTok.text, [], methodTok.start, methodTok.end), mArgs],
            dotTok.start,
            chainEnd,
          ),
        );
      }

      matchText(";");
      const chainedSolid = new SyntheticScadCstNode(
        "ChainedSolid",
        source.slice(opTok.start, chainEnd),
        chainedChildren,
        opTok.start,
        chainEnd,
      );
      const stmtNode = new SyntheticScadCstNode(
        "ChainedSolidStatement",
        source.slice(opTok.start, chainEnd),
        [chainedSolid],
        opTok.start,
        chainEnd,
      );
      return new SyntheticScadCstNode("Statement", stmtNode.text, [stmtNode], opTok.start, chainEnd);
    }

    // Fallback: advance one token to avoid infinite loop
    next();
    return null;
  }

  const rootChildren: ScadCstNode[] = [];
  while (peek().type !== "eof") {
    const stmt = parseStatement();
    if (stmt) rootChildren.push(stmt);
  }
  return new SyntheticScadCstNode("SourceFile", source, rootChildren, 0, source.length);
}
