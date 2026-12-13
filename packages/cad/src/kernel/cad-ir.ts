// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Procedural + Parametric CAD IR, Lossless-Span Parser & Provenance Compiler.
 *
 * Parses pure deterministic CAD scripts containing:
 *   - Symbolic `param <name> = <number>;` declarations
 *   - Inline constrained 2D `sketch <id> { point ...; constraint ...; }` blocks
 *   - Reusable parametric `fn <name>(args...) { <featureExpr> }` modules
 *   - Parametric & procedural `feature <id> = <expr>;` declarations
 *   - Primitives (`box`, `sphere`, `cylinder`, `cone`, `torus`, `capsule`, `gyroid`)
 *     with `at(...)`, `rotX/Y/Z(...)`, and `mirrorX/Y/Z` transforms
 *   - Sketch-driven 3D ops (`extrude(sketch, h)`, `revolve(sketch)`)
 *   - CSG, smooth blends, shell/offset, `if (...) { ... } else { ... }`,
 *     and structured procedural combinators (`pattern_linear`, `pattern_circular`)
 *
 * Lowers directly into `SdfTapeBuilder` with per-instance hierarchical provenance IDs.
 */

import { solveSketchWasm, type WasmSketchConstraint, type WasmSketchPoint } from "./gcs-wasm.js";
import type { SdfNodeId, SdfTapeBuilder, SdfVal, SdfVec3 } from "./sdf-tape.js";

export interface SourceSpan {
  readonly start: number;
  readonly end: number;
}

export interface CadParamDecl {
  readonly name: string;
  readonly value: number;
  readonly span: SourceSpan;
}

export type CadExpr =
  | { readonly kind: "number"; readonly value: number }
  | { readonly kind: "param"; readonly name: string }
  | { readonly kind: "unary"; readonly op: "-"; readonly arg: CadExpr }
  | {
      readonly kind: "binary";
      readonly op: "+" | "-" | "*" | "/";
      readonly left: CadExpr;
      readonly right: CadExpr;
    };

export type CadCompareOp = ">" | "<" | ">=" | "<=" | "==" | "!=";

export type CadTransform =
  | { readonly kind: "at"; readonly x: CadExpr; readonly y: CadExpr; readonly z: CadExpr }
  | { readonly kind: "rotX"; readonly angle: CadExpr }
  | { readonly kind: "rotY"; readonly angle: CadExpr }
  | { readonly kind: "rotZ"; readonly angle: CadExpr }
  | { readonly kind: "mirror"; readonly axis: "x" | "y" | "z" };

export interface CadSketchPointDecl {
  readonly id: string;
  readonly x: CadExpr;
  readonly y: CadExpr;
  readonly fixed: boolean;
}

export type CadSketchConstraintDecl =
  | { readonly kind: "horizontal" | "vertical" | "coincident"; readonly a: string; readonly b: string }
  | {
      readonly kind: "distance" | "horizontal_distance" | "vertical_distance";
      readonly a: string;
      readonly b: string;
      readonly value: CadExpr;
    }
  | {
      readonly kind: "perpendicular" | "parallel" | "equal_length";
      readonly a: string;
      readonly b: string;
      readonly c: string;
      readonly d: string;
    }
  | { readonly kind: "midpoint" | "point_on_line"; readonly p: string; readonly a: string; readonly b: string }
  | {
      readonly kind: "angle";
      readonly a: string;
      readonly b: string;
      readonly c: string;
      readonly d: string;
      readonly angleRad: CadExpr;
    };

export interface CadSketchDecl {
  readonly id: string;
  readonly points: readonly CadSketchPointDecl[];
  readonly constraints: readonly CadSketchConstraintDecl[];
  readonly span: SourceSpan;
}

export interface CadFnDecl {
  readonly name: string;
  readonly params: readonly string[];
  readonly body: CadFeatureNode;
  readonly span: SourceSpan;
}

export type CadFeatureNode =
  | { readonly kind: "ref"; readonly name: string; readonly transforms: readonly CadTransform[] }
  | {
      readonly kind: "call";
      readonly fnName: string;
      readonly args: readonly CadExpr[];
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "box";
      readonly sx: CadExpr;
      readonly sy: CadExpr;
      readonly sz: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "sphere";
      readonly radius: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "cylinder";
      readonly radius: CadExpr;
      readonly height: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "cone";
      readonly rBottom: CadExpr;
      readonly rTop: CadExpr;
      readonly height: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "torus";
      readonly majorR: CadExpr;
      readonly minorR: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "capsule";
      readonly ax: CadExpr;
      readonly ay: CadExpr;
      readonly az: CadExpr;
      readonly bx: CadExpr;
      readonly by: CadExpr;
      readonly bz: CadExpr;
      readonly radius: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "gyroid";
      readonly scale: CadExpr;
      readonly thickness: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "extrude";
      readonly sketchId: string;
      readonly height: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "revolve";
      readonly sketchId: string;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "union" | "intersect";
      readonly items: readonly CadFeatureNode[];
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "subtract";
      readonly base: CadFeatureNode;
      readonly tool: CadFeatureNode;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "smooth_union" | "smooth_subtract";
      readonly a: CadFeatureNode;
      readonly b: CadFeatureNode;
      readonly k: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "shell" | "offset";
      readonly target: CadFeatureNode;
      readonly value: CadExpr;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "if";
      readonly left: CadExpr;
      readonly op: CadCompareOp;
      readonly right: CadExpr;
      readonly thenBranch: CadFeatureNode;
      readonly elseBranch: CadFeatureNode;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "pattern_linear";
      readonly count: CadExpr;
      readonly dx: CadExpr;
      readonly dy: CadExpr;
      readonly dz: CadExpr;
      readonly body: CadFeatureNode;
      readonly transforms: readonly CadTransform[];
    }
  | {
      readonly kind: "pattern_circular";
      readonly count: CadExpr;
      readonly radius: CadExpr;
      readonly body: CadFeatureNode;
      readonly transforms: readonly CadTransform[];
    };

export interface CadFeatureDecl {
  readonly id: string;
  readonly body: CadFeatureNode;
  readonly span: SourceSpan;
  readonly bodySpan: SourceSpan;
}

export interface CadProgramIR {
  readonly params: readonly CadParamDecl[];
  readonly sketches: readonly CadSketchDecl[];
  readonly functions: readonly CadFnDecl[];
  readonly features: readonly CadFeatureDecl[];
  readonly rootFeatureId: string | null;
}

export interface ProvenanceRecord {
  readonly provenanceId: number;
  readonly featureId: string;
  readonly kind: string;
  readonly loopIndex?: number | undefined;
  readonly loopCount?: number | undefined;
  readonly sourceSpan: SourceSpan;
}

export interface CompiledCadTape {
  readonly rootNode: SdfNodeId;
  readonly featureNodes: ReadonlyMap<string, SdfNodeId>;
  readonly provenanceRegistry: Map<number, ProvenanceRecord>;
}

type TokenKind = "ident" | "number" | "punct" | "cmp" | "eof";

interface Token {
  readonly kind: TokenKind;
  readonly text: string;
  readonly start: number;
  readonly end: number;
}

function tokenizeCadScript(source: string): Token[] {
  const tokens: Token[] = [];
  const n = source.length;
  let i = 0;

  while (i < n) {
    const ch = source[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < n && source[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      while (i < n && !(source[i] === "*" && source[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    if (/[A-Za-z_]/.test(ch)) {
      const start = i;
      i++;
      while (i < n && /[A-Za-z0-9_]/.test(source[i]!)) i++;
      tokens.push({ kind: "ident", text: source.slice(start, i), start, end: i });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < n && /[0-9]/.test(source[i + 1]!))) {
      const start = i;
      while (i < n && /[0-9.]/.test(source[i]!)) i++;
      if (i < n && (source[i] === "e" || source[i] === "E")) {
        i++;
        if (i < n && (source[i] === "+" || source[i] === "-")) i++;
        while (i < n && /[0-9]/.test(source[i]!)) i++;
      }
      tokens.push({ kind: "number", text: source.slice(start, i), start, end: i });
      continue;
    }
    const two = source.slice(i, i + 2);
    if (two === ">=" || two === "<=" || two === "==" || two === "!=") {
      tokens.push({ kind: "cmp", text: two, start: i, end: i + 2 });
      i += 2;
      continue;
    }
    if (ch === ">" || ch === "<") {
      tokens.push({ kind: "cmp", text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    if ("(){}=,;+-*/".includes(ch)) {
      tokens.push({ kind: "punct", text: ch, start: i, end: i + 1 });
      i++;
      continue;
    }
    throw new Error(`Unexpected character '${ch}' at offset ${i}.`);
  }

  tokens.push({ kind: "eof", text: "", start: n, end: n });
  return tokens;
}

class CadScriptParser {
  private readonly tokens: Token[];
  private pos = 0;

  constructor(tokens: Token[]) {
    this.tokens = tokens;
  }

  private peek(): Token {
    return this.tokens[this.pos]!;
  }

  private next(): Token {
    const tok = this.tokens[this.pos]!;
    if (tok.kind !== "eof") this.pos++;
    return tok;
  }

  private expect(text: string): Token {
    const tok = this.peek();
    if (tok.text !== text) {
      throw new Error(`Expected '${text}' at offset ${tok.start}, got '${tok.text}'.`);
    }
    return this.next();
  }

  private expectIdent(): Token {
    const tok = this.peek();
    if (tok.kind !== "ident") {
      throw new Error(`Expected identifier at offset ${tok.start}, got '${tok.text}'.`);
    }
    return this.next();
  }

  parseProgram(): CadProgramIR {
    const params: CadParamDecl[] = [];
    const sketches: CadSketchDecl[] = [];
    const functions: CadFnDecl[] = [];
    const features: CadFeatureDecl[] = [];

    while (this.peek().kind !== "eof") {
      const kw = this.peek();
      if (kw.kind === "ident" && kw.text === "param") {
        const startTok = this.next();
        const nameTok = this.expectIdent();
        this.expect("=");
        let sign = 1;
        if (this.peek().text === "-") {
          this.next();
          sign = -1;
        } else if (this.peek().text === "+") {
          this.next();
        }
        const numTok = this.peek();
        if (numTok.kind !== "number") {
          throw new Error(`Expected numeric literal for param '${nameTok.text}' at offset ${numTok.start}.`);
        }
        this.next();
        const semi = this.expect(";");
        params.push({
          name: nameTok.text,
          value: sign * Number.parseFloat(numTok.text),
          span: { start: startTok.start, end: semi.end },
        });
      } else if (kw.kind === "ident" && kw.text === "sketch") {
        sketches.push(this.parseSketchDecl());
      } else if (kw.kind === "ident" && kw.text === "fn") {
        functions.push(this.parseFnDecl());
      } else if (kw.kind === "ident" && kw.text === "feature") {
        const startTok = this.next();
        const idTok = this.expectIdent();
        this.expect("=");
        const bodyStart = this.peek().start;
        const body = this.parseFeatureExpr();
        const bodyEnd = this.tokens[this.pos - 1]!.end;
        const semi = this.expect(";");
        features.push({
          id: idTok.text,
          body,
          span: { start: startTok.start, end: semi.end },
          bodySpan: { start: bodyStart, end: bodyEnd },
        });
      } else {
        throw new Error(`Expected 'param', 'sketch', 'fn', or 'feature' at offset ${kw.start}, got '${kw.text}'.`);
      }
    }

    const rootFeatureId = features.length > 0 ? features[features.length - 1]!.id : null;
    return { params, sketches, functions, features, rootFeatureId };
  }

  private parseSketchDecl(): CadSketchDecl {
    const startTok = this.expect("sketch");
    const idTok = this.expectIdent();
    this.expect("{");

    const points: CadSketchPointDecl[] = [];
    const constraints: CadSketchConstraintDecl[] = [];

    while (this.peek().text !== "}" && this.peek().kind !== "eof") {
      const stmt = this.expectIdent();
      if (stmt.text === "point") {
        const pid = this.expectIdent().text;
        this.expect("(");
        const x = this.parseExpr();
        this.expect(",");
        const y = this.parseExpr();
        this.expect(")");
        let fixed = false;
        if (this.peek().kind === "ident" && this.peek().text === "fixed") {
          this.next();
          fixed = true;
        }
        this.expect(";");
        points.push({ id: pid, x, y, fixed });
      } else if (stmt.text === "horizontal" || stmt.text === "vertical" || stmt.text === "coincident") {
        this.expect("(");
        const a = this.expectIdent().text;
        this.expect(",");
        const b = this.expectIdent().text;
        this.expect(")");
        this.expect(";");
        constraints.push({ kind: stmt.text, a, b });
      } else if (stmt.text === "distance" || stmt.text === "horizontal_distance" || stmt.text === "vertical_distance") {
        this.expect("(");
        const a = this.expectIdent().text;
        this.expect(",");
        const b = this.expectIdent().text;
        this.expect(",");
        const value = this.parseExpr();
        this.expect(")");
        this.expect(";");
        constraints.push({ kind: stmt.text, a, b, value });
      } else if (stmt.text === "perpendicular" || stmt.text === "parallel" || stmt.text === "equal_length") {
        this.expect("(");
        const a = this.expectIdent().text;
        this.expect(",");
        const b = this.expectIdent().text;
        this.expect(",");
        const c = this.expectIdent().text;
        this.expect(",");
        const d = this.expectIdent().text;
        this.expect(")");
        this.expect(";");
        constraints.push({ kind: stmt.text, a, b, c, d });
      } else if (stmt.text === "midpoint" || stmt.text === "point_on_line") {
        this.expect("(");
        const p = this.expectIdent().text;
        this.expect(",");
        const a = this.expectIdent().text;
        this.expect(",");
        const b = this.expectIdent().text;
        this.expect(")");
        this.expect(";");
        constraints.push({ kind: stmt.text, p, a, b });
      } else if (stmt.text === "angle") {
        this.expect("(");
        const a = this.expectIdent().text;
        this.expect(",");
        const b = this.expectIdent().text;
        this.expect(",");
        const c = this.expectIdent().text;
        this.expect(",");
        const d = this.expectIdent().text;
        this.expect(",");
        const angleRad = this.parseExpr();
        this.expect(")");
        this.expect(";");
        constraints.push({ kind: "angle", a, b, c, d, angleRad });
      } else {
        throw new Error(`Unknown sketch statement '${stmt.text}' at offset ${stmt.start}.`);
      }
    }

    let endTok = this.expect("}");
    if (this.peek().text === ";") {
      endTok = this.next();
    }
    return {
      id: idTok.text,
      points,
      constraints,
      span: { start: startTok.start, end: endTok.end },
    };
  }

  private parseFnDecl(): CadFnDecl {
    const startTok = this.expect("fn");
    const nameTok = this.expectIdent();
    this.expect("(");
    const params: string[] = [];
    if (this.peek().text !== ")") {
      params.push(this.expectIdent().text);
      while (this.peek().text === ",") {
        this.next();
        params.push(this.expectIdent().text);
      }
    }
    this.expect(")");
    this.expect("{");
    const body = this.parseFeatureExpr();
    let endTok = this.expect("}");
    if (this.peek().text === ";") {
      endTok = this.next();
    }
    return {
      name: nameTok.text,
      params,
      body,
      span: { start: startTok.start, end: endTok.end },
    };
  }

  private parseExpr(): CadExpr {
    return this.parseAddSub();
  }

  private parseAddSub(): CadExpr {
    let left = this.parseMulDiv();
    while (this.peek().text === "+" || this.peek().text === "-") {
      const op = this.next().text as "+" | "-";
      const right = this.parseMulDiv();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseMulDiv(): CadExpr {
    let left = this.parseUnary();
    while (this.peek().text === "*" || this.peek().text === "/") {
      const op = this.next().text as "*" | "/";
      const right = this.parseUnary();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  private parseUnary(): CadExpr {
    if (this.peek().text === "-") {
      this.next();
      return { kind: "unary", op: "-", arg: this.parseUnary() };
    }
    if (this.peek().text === "+") {
      this.next();
      return this.parseUnary();
    }
    return this.parsePrimaryExpr();
  }

  private parsePrimaryExpr(): CadExpr {
    const tok = this.peek();
    if (tok.kind === "number") {
      this.next();
      return { kind: "number", value: Number.parseFloat(tok.text) };
    }
    if (tok.kind === "ident") {
      this.next();
      return { kind: "param", name: tok.text };
    }
    if (tok.text === "(") {
      this.next();
      const inner = this.parseExpr();
      this.expect(")");
      return inner;
    }
    throw new Error(`Expected expression at offset ${tok.start}, got '${tok.text}'.`);
  }

  private parseExprArgs(expectedCount: number, label: string): CadExpr[] {
    this.expect("(");
    const args: CadExpr[] = [];
    for (let i = 0; i < expectedCount; i++) {
      if (i > 0) this.expect(",");
      args.push(this.parseExpr());
    }
    this.expect(")");
    if (args.length !== expectedCount) {
      throw new Error(`${label} expected ${expectedCount} arguments.`);
    }
    return args;
  }

  private parseExprArgList(): CadExpr[] {
    this.expect("(");
    const args: CadExpr[] = [];
    if (this.peek().text !== ")") {
      args.push(this.parseExpr());
      while (this.peek().text === ",") {
        this.next();
        args.push(this.parseExpr());
      }
    }
    this.expect(")");
    return args;
  }

  private parseFeatureExpr(): CadFeatureNode {
    const tok = this.expectIdent();
    let node: CadFeatureNode;

    switch (tok.text) {
      case "box": {
        const [sx, sy, sz] = this.parseExprArgs(3, "box");
        node = { kind: "box", sx: sx!, sy: sy!, sz: sz!, transforms: [] };
        break;
      }
      case "sphere": {
        const [radius] = this.parseExprArgs(1, "sphere");
        node = { kind: "sphere", radius: radius!, transforms: [] };
        break;
      }
      case "cylinder": {
        const [radius, height] = this.parseExprArgs(2, "cylinder");
        node = { kind: "cylinder", radius: radius!, height: height!, transforms: [] };
        break;
      }
      case "cone": {
        const [rBottom, rTop, height] = this.parseExprArgs(3, "cone");
        node = { kind: "cone", rBottom: rBottom!, rTop: rTop!, height: height!, transforms: [] };
        break;
      }
      case "torus": {
        const [majorR, minorR] = this.parseExprArgs(2, "torus");
        node = { kind: "torus", majorR: majorR!, minorR: minorR!, transforms: [] };
        break;
      }
      case "capsule": {
        const [ax, ay, az, bx, by, bz, radius] = this.parseExprArgs(7, "capsule");
        node = {
          kind: "capsule",
          ax: ax!,
          ay: ay!,
          az: az!,
          bx: bx!,
          by: by!,
          bz: bz!,
          radius: radius!,
          transforms: [],
        };
        break;
      }
      case "gyroid": {
        const [scale, thickness] = this.parseExprArgs(2, "gyroid");
        node = { kind: "gyroid", scale: scale!, thickness: thickness!, transforms: [] };
        break;
      }
      case "extrude": {
        this.expect("(");
        const sketchId = this.expectIdent().text;
        this.expect(",");
        const height = this.parseExpr();
        this.expect(")");
        node = { kind: "extrude", sketchId, height, transforms: [] };
        break;
      }
      case "revolve": {
        this.expect("(");
        const sketchId = this.expectIdent().text;
        this.expect(")");
        node = { kind: "revolve", sketchId, transforms: [] };
        break;
      }
      case "union":
      case "intersect": {
        this.expect("(");
        const items: CadFeatureNode[] = [this.parseFeatureExpr()];
        while (this.peek().text === ",") {
          this.next();
          items.push(this.parseFeatureExpr());
        }
        this.expect(")");
        node = { kind: tok.text, items, transforms: [] };
        break;
      }
      case "subtract": {
        this.expect("(");
        const base = this.parseFeatureExpr();
        this.expect(",");
        const tool = this.parseFeatureExpr();
        this.expect(")");
        node = { kind: "subtract", base, tool, transforms: [] };
        break;
      }
      case "smooth_union":
      case "smooth_subtract": {
        this.expect("(");
        const a = this.parseFeatureExpr();
        this.expect(",");
        const b = this.parseFeatureExpr();
        this.expect(",");
        const k = this.parseExpr();
        this.expect(")");
        node = { kind: tok.text, a, b, k, transforms: [] };
        break;
      }
      case "shell":
      case "offset": {
        this.expect("(");
        const target = this.parseFeatureExpr();
        this.expect(",");
        const value = this.parseExpr();
        this.expect(")");
        node = { kind: tok.text, target, value, transforms: [] };
        break;
      }
      case "if": {
        this.expect("(");
        const left = this.parseExpr();
        const cmpTok = this.peek();
        if (cmpTok.kind !== "cmp") {
          throw new Error(`Expected comparison operator in 'if' at offset ${cmpTok.start}.`);
        }
        this.next();
        const right = this.parseExpr();
        this.expect(")");
        this.expect("{");
        const thenBranch = this.parseFeatureExpr();
        this.expect("}");
        this.expect("else");
        this.expect("{");
        const elseBranch = this.parseFeatureExpr();
        this.expect("}");
        node = {
          kind: "if",
          left,
          op: cmpTok.text as CadCompareOp,
          right,
          thenBranch,
          elseBranch,
          transforms: [],
        };
        break;
      }
      case "pattern_linear": {
        const [count, dx, dy, dz] = this.parseExprArgs(4, "pattern_linear");
        this.expect("{");
        const body = this.parseFeatureExpr();
        this.expect("}");
        node = {
          kind: "pattern_linear",
          count: count!,
          dx: dx!,
          dy: dy!,
          dz: dz!,
          body,
          transforms: [],
        };
        break;
      }
      case "pattern_circular": {
        const [count, radius] = this.parseExprArgs(2, "pattern_circular");
        this.expect("{");
        const body = this.parseFeatureExpr();
        this.expect("}");
        node = {
          kind: "pattern_circular",
          count: count!,
          radius: radius!,
          body,
          transforms: [],
        };
        break;
      }
      default:
        if (this.peek().text === "(") {
          const args = this.parseExprArgList();
          node = { kind: "call", fnName: tok.text, args, transforms: [] };
        } else {
          node = { kind: "ref", name: tok.text, transforms: [] };
        }
        break;
    }

    const transforms: CadTransform[] = [];
    while (
      this.peek().kind === "ident" &&
      (this.peek().text === "at" ||
        this.peek().text === "rotX" ||
        this.peek().text === "rotY" ||
        this.peek().text === "rotZ" ||
        this.peek().text === "mirrorX" ||
        this.peek().text === "mirrorY" ||
        this.peek().text === "mirrorZ")
    ) {
      const trTok = this.next();
      if (trTok.text === "at") {
        const [x, y, z] = this.parseExprArgs(3, "at");
        transforms.push({ kind: "at", x: x!, y: y!, z: z! });
      } else if (trTok.text === "mirrorX") {
        transforms.push({ kind: "mirror", axis: "x" });
      } else if (trTok.text === "mirrorY") {
        transforms.push({ kind: "mirror", axis: "y" });
      } else if (trTok.text === "mirrorZ") {
        transforms.push({ kind: "mirror", axis: "z" });
      } else {
        const [angle] = this.parseExprArgs(1, trTok.text);
        transforms.push({ kind: trTok.text as "rotX" | "rotY" | "rotZ", angle: angle! });
      }
    }

    if (transforms.length > 0) {
      return { ...node, transforms };
    }
    return node;
  }
}

/** Parses a procedural+parametric CAD script into {@link CadProgramIR}. */
export function parseCadScript(source: string): CadProgramIR {
  const tokens = tokenizeCadScript(source);
  return new CadScriptParser(tokens).parseProgram();
}

export function evalCadNumericExpr(expr: CadExpr, params: ReadonlyMap<string, number>): number {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "param": {
      const v = params.get(expr.name);
      if (v === undefined) throw new Error(`Unknown CAD parameter '${expr.name}'.`);
      return v;
    }
    case "unary":
      return -evalCadNumericExpr(expr.arg, params);
    case "binary": {
      const l = evalCadNumericExpr(expr.left, params);
      const r = evalCadNumericExpr(expr.right, params);
      switch (expr.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r !== 0 ? l / r : 0;
      }
    }
  }
}

export function evalCadCompare(left: number, op: CadCompareOp, right: number): boolean {
  switch (op) {
    case ">":
      return left > right;
    case "<":
      return left < right;
    case ">=":
      return left >= right;
    case "<=":
      return left <= right;
    case "==":
      return Math.abs(left - right) <= 1e-12;
    case "!=":
      return Math.abs(left - right) > 1e-12;
  }
}

function lowerExprToSdfVal(expr: CadExpr, builder: SdfTapeBuilder, bindings: ReadonlyMap<string, SdfVal>): SdfVal {
  switch (expr.kind) {
    case "number":
      return expr.value;
    case "param": {
      const bound = bindings.get(expr.name);
      if (bound === undefined) throw new Error(`Unknown CAD parameter '${expr.name}'.`);
      return bound;
    }
    case "unary":
      return builder.neg(lowerExprToSdfVal(expr.arg, builder, bindings));
    case "binary": {
      const l = lowerExprToSdfVal(expr.left, builder, bindings);
      const r = lowerExprToSdfVal(expr.right, builder, bindings);
      switch (expr.op) {
        case "+":
          return builder.add(l, r);
        case "-":
          return builder.sub(l, r);
        case "*":
          return builder.mul(l, r);
        case "/":
          return builder.div(l, r);
      }
    }
  }
}

function applyTransformsToCoords(
  transforms: readonly CadTransform[],
  builder: SdfTapeBuilder,
  bindings: ReadonlyMap<string, SdfVal>,
  baseCoords?: SdfVec3,
): SdfVec3 | undefined {
  if (transforms.length === 0) return baseCoords;
  let coords = baseCoords;
  for (let i = transforms.length - 1; i >= 0; i--) {
    const tr = transforms[i]!;
    switch (tr.kind) {
      case "at":
        coords = builder.translateCoords(
          lowerExprToSdfVal(tr.x, builder, bindings),
          lowerExprToSdfVal(tr.y, builder, bindings),
          lowerExprToSdfVal(tr.z, builder, bindings),
          coords,
        );
        break;
      case "rotX":
        coords = builder.rotateXCoords(lowerExprToSdfVal(tr.angle, builder, bindings), coords);
        break;
      case "rotY":
        coords = builder.rotateYCoords(lowerExprToSdfVal(tr.angle, builder, bindings), coords);
        break;
      case "rotZ":
        coords = builder.rotateZCoords(lowerExprToSdfVal(tr.angle, builder, bindings), coords);
        break;
      case "mirror":
        coords = builder.mirrorCoords(tr.axis, coords);
        break;
    }
  }
  return coords;
}

function solveSketchDecl(
  sk: CadSketchDecl,
  builder: SdfTapeBuilder,
  paramValues: ReadonlyMap<string, number>,
): Array<readonly [number, number]> {
  const points: WasmSketchPoint[] = sk.points.map((pt) => ({
    id: pt.id,
    x: evalCadNumericExpr(pt.x, paramValues),
    y: evalCadNumericExpr(pt.y, paramValues),
    fixed: pt.fixed,
  }));

  const constraints: WasmSketchConstraint[] = sk.constraints.map((c) => {
    switch (c.kind) {
      case "horizontal":
      case "vertical":
        return { kind: c.kind, line: [c.a, c.b] };
      case "coincident":
        return { kind: "coincident", pointA: c.a, pointB: c.b };
      case "distance":
      case "horizontal_distance":
      case "vertical_distance":
        return {
          kind: c.kind,
          pointA: c.a,
          pointB: c.b,
          value: evalCadNumericExpr(c.value, paramValues),
        };
      case "perpendicular":
      case "parallel":
      case "equal_length":
        return { kind: c.kind, lineA: [c.a, c.b], lineB: [c.c, c.d] };
      case "midpoint":
      case "point_on_line":
        return { kind: c.kind, pointId: c.p, line: [c.a, c.b] };
      case "angle":
        return {
          kind: "angle",
          lineA: [c.a, c.b],
          lineB: [c.c, c.d],
          angleRad: evalCadNumericExpr(c.angleRad, paramValues),
        };
    }
  });

  const solved = solveSketchWasm(builder, { points, constraints });
  if (!solved.converged) {
    throw new Error(`Sketch '${sk.id}' failed to converge (residual=${solved.residual}).`);
  }
  return sk.points.map((pt) => {
    const res = solved.points[pt.id]!;
    return [res.x, res.y] as const;
  });
}

/**
 * Compiles a {@link CadProgramIR} into `SdfTapeBuilder` with deterministic
 * per-feature and per-loop-instance provenance IDs.
 */
export function compileCadIrToTape(ir: CadProgramIR, builder: SdfTapeBuilder): CompiledCadTape {
  builder.reset();

  const paramValues = new Map<string, number>();
  const paramBindings = new Map<string, SdfVal>();
  for (const p of ir.params) {
    paramValues.set(p.name, p.value);
    paramBindings.set(p.name, builder.param(p.name, p.value));
  }

  // Solve any inline constrained 2D sketches using WASM GCS
  const solvedSketches = new Map<string, Array<readonly [number, number]>>();
  for (const sk of ir.sketches) {
    solvedSketches.set(sk.id, solveSketchDecl(sk, builder, paramValues));
  }

  const fnMap = new Map<string, CadFnDecl>();
  for (const fn of ir.functions) {
    fnMap.set(fn.name, fn);
  }

  const featureNodes = new Map<string, SdfNodeId>();
  const provenanceRegistry = new Map<number, ProvenanceRecord>();
  let nextProvId = 1;

  const allocProv = (
    featureId: string,
    kind: string,
    sourceSpan: SourceSpan,
    loopIndex?: number,
    loopCount?: number,
  ): number => {
    const id = nextProvId++;
    provenanceRegistry.set(id, {
      provenanceId: id,
      featureId,
      kind,
      loopIndex,
      loopCount,
      sourceSpan,
    });
    return id;
  };

  const compileNode = (
    node: CadFeatureNode,
    featureId: string,
    sourceSpan: SourceSpan,
    bindings: ReadonlyMap<string, SdfVal>,
    numScope: ReadonlyMap<string, number>,
    coords?: SdfVec3,
    overrideProv?: { loopIndex?: number; loopCount?: number },
  ): SdfNodeId => {
    const warpedCoords = applyTransformsToCoords(node.transforms, builder, bindings, coords);

    switch (node.kind) {
      case "ref": {
        const target = featureNodes.get(node.name);
        if (!target) {
          throw new Error(`Feature '${featureId}' referenced undefined feature '${node.name}'.`);
        }
        return target;
      }
      case "call": {
        const fnDecl = fnMap.get(node.fnName);
        if (!fnDecl) {
          throw new Error(`Feature '${featureId}' called undefined function '${node.fnName}'.`);
        }
        if (fnDecl.params.length !== node.args.length) {
          throw new Error(`Function '${node.fnName}' expected ${fnDecl.params.length} args, got ${node.args.length}.`);
        }
        const nextBindings = new Map(bindings);
        const nextNums = new Map(numScope);
        for (let i = 0; i < fnDecl.params.length; i++) {
          const pname = fnDecl.params[i]!;
          const argExpr = node.args[i]!;
          nextBindings.set(pname, lowerExprToSdfVal(argExpr, builder, bindings));
          nextNums.set(pname, evalCadNumericExpr(argExpr, numScope));
        }
        return compileNode(fnDecl.body, featureId, sourceSpan, nextBindings, nextNums, warpedCoords, overrideProv);
      }
      case "box": {
        const prov = allocProv(featureId, "box", sourceSpan, overrideProv?.loopIndex, overrideProv?.loopCount);
        return builder.box(
          lowerExprToSdfVal(node.sx, builder, bindings),
          lowerExprToSdfVal(node.sy, builder, bindings),
          lowerExprToSdfVal(node.sz, builder, bindings),
          prov,
          warpedCoords,
        );
      }
      case "sphere": {
        const prov = allocProv(featureId, "sphere", sourceSpan, overrideProv?.loopIndex, overrideProv?.loopCount);
        return builder.sphere(lowerExprToSdfVal(node.radius, builder, bindings), prov, warpedCoords);
      }
      case "cylinder": {
        const prov = allocProv(featureId, "cylinder", sourceSpan, overrideProv?.loopIndex, overrideProv?.loopCount);
        return builder.cylinder(
          lowerExprToSdfVal(node.radius, builder, bindings),
          lowerExprToSdfVal(node.height, builder, bindings),
          prov,
          warpedCoords,
        );
      }
      case "cone": {
        const prov = allocProv(featureId, "cone", sourceSpan, overrideProv?.loopIndex, overrideProv?.loopCount);
        return builder.cone(
          lowerExprToSdfVal(node.rBottom, builder, bindings),
          lowerExprToSdfVal(node.rTop, builder, bindings),
          lowerExprToSdfVal(node.height, builder, bindings),
          prov,
          warpedCoords,
        );
      }
      case "torus": {
        const prov = allocProv(featureId, "torus", sourceSpan, overrideProv?.loopIndex, overrideProv?.loopCount);
        return builder.torus(
          lowerExprToSdfVal(node.majorR, builder, bindings),
          lowerExprToSdfVal(node.minorR, builder, bindings),
          prov,
          warpedCoords,
        );
      }
      case "capsule": {
        const prov = allocProv(featureId, "capsule", sourceSpan, overrideProv?.loopIndex, overrideProv?.loopCount);
        return builder.capsule(
          lowerExprToSdfVal(node.ax, builder, bindings),
          lowerExprToSdfVal(node.ay, builder, bindings),
          lowerExprToSdfVal(node.az, builder, bindings),
          lowerExprToSdfVal(node.bx, builder, bindings),
          lowerExprToSdfVal(node.by, builder, bindings),
          lowerExprToSdfVal(node.bz, builder, bindings),
          lowerExprToSdfVal(node.radius, builder, bindings),
          prov,
          warpedCoords,
        );
      }
      case "gyroid": {
        const prov = allocProv(featureId, "gyroid", sourceSpan, overrideProv?.loopIndex, overrideProv?.loopCount);
        return builder.gyroid(
          lowerExprToSdfVal(node.scale, builder, bindings),
          lowerExprToSdfVal(node.thickness, builder, bindings),
          prov,
          warpedCoords,
        );
      }
      case "extrude": {
        const poly = solvedSketches.get(node.sketchId);
        if (!poly) {
          throw new Error(`Feature '${featureId}' referenced unknown sketch '${node.sketchId}'.`);
        }
        const prov = allocProv(featureId, "extrude", sourceSpan, overrideProv?.loopIndex, overrideProv?.loopCount);
        return builder.extrudePolygon2D(poly, lowerExprToSdfVal(node.height, builder, bindings), prov, warpedCoords);
      }
      case "revolve": {
        const poly = solvedSketches.get(node.sketchId);
        if (!poly) {
          throw new Error(`Feature '${featureId}' referenced unknown sketch '${node.sketchId}'.`);
        }
        const prov = allocProv(featureId, "revolve", sourceSpan, overrideProv?.loopIndex, overrideProv?.loopCount);
        return builder.revolvePolygon2D(poly, prov, warpedCoords);
      }
      case "union": {
        let acc = compileNode(node.items[0]!, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        for (let i = 1; i < node.items.length; i++) {
          const next = compileNode(
            node.items[i]!,
            featureId,
            sourceSpan,
            bindings,
            numScope,
            warpedCoords,
            overrideProv,
          );
          acc = builder.union(acc, next);
        }
        return acc;
      }
      case "intersect": {
        let acc = compileNode(node.items[0]!, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        for (let i = 1; i < node.items.length; i++) {
          const next = compileNode(
            node.items[i]!,
            featureId,
            sourceSpan,
            bindings,
            numScope,
            warpedCoords,
            overrideProv,
          );
          acc = builder.intersect(acc, next);
        }
        return acc;
      }
      case "subtract": {
        const base = compileNode(node.base, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        const tool = compileNode(node.tool, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        return builder.subtract(base, tool);
      }
      case "smooth_union": {
        const a = compileNode(node.a, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        const b = compileNode(node.b, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        return builder.smoothUnion(a, b, lowerExprToSdfVal(node.k, builder, bindings));
      }
      case "smooth_subtract": {
        const a = compileNode(node.a, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        const b = compileNode(node.b, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        return builder.smoothSubtract(a, b, lowerExprToSdfVal(node.k, builder, bindings));
      }
      case "shell": {
        const target = compileNode(node.target, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        return builder.shell(target, lowerExprToSdfVal(node.value, builder, bindings));
      }
      case "offset": {
        const target = compileNode(node.target, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
        return builder.offset(target, lowerExprToSdfVal(node.value, builder, bindings));
      }
      case "if": {
        const lhs = evalCadNumericExpr(node.left, numScope);
        const rhs = evalCadNumericExpr(node.right, numScope);
        const branch = evalCadCompare(lhs, node.op, rhs) ? node.thenBranch : node.elseBranch;
        return compileNode(branch, featureId, sourceSpan, bindings, numScope, warpedCoords, overrideProv);
      }
      case "pattern_linear": {
        const count = Math.max(1, Math.round(evalCadNumericExpr(node.count, numScope)));
        const dx = lowerExprToSdfVal(node.dx, builder, bindings);
        const dy = lowerExprToSdfVal(node.dy, builder, bindings);
        const dz = lowerExprToSdfVal(node.dz, builder, bindings);
        let acc: SdfNodeId | null = null;
        for (let i = 0; i < count; i++) {
          const instCoords =
            i === 0
              ? warpedCoords
              : builder.translateCoords(builder.mul(dx, i), builder.mul(dy, i), builder.mul(dz, i), warpedCoords);
          const inst = compileNode(node.body, featureId, sourceSpan, bindings, numScope, instCoords, {
            loopIndex: i,
            loopCount: count,
          });
          acc = acc ? builder.union(acc, inst) : inst;
        }
        return acc!;
      }
      case "pattern_circular": {
        const count = Math.max(1, Math.round(evalCadNumericExpr(node.count, numScope)));
        const radius = lowerExprToSdfVal(node.radius, builder, bindings);
        let acc: SdfNodeId | null = null;
        for (let i = 0; i < count; i++) {
          const theta = (2 * Math.PI * i) / count;
          const tx = builder.mul(radius, Math.cos(theta));
          const ty = builder.mul(radius, Math.sin(theta));
          const instCoords = builder.translateCoords(tx, ty, 0, warpedCoords);
          const inst = compileNode(node.body, featureId, sourceSpan, bindings, numScope, instCoords, {
            loopIndex: i,
            loopCount: count,
          });
          acc = acc ? builder.union(acc, inst) : inst;
        }
        return acc!;
      }
    }
  };

  for (const feat of ir.features) {
    const node = compileNode(feat.body, feat.id, feat.span, paramBindings, paramValues);
    featureNodes.set(feat.id, node);
  }

  if (!ir.rootFeatureId) {
    throw new Error("CAD script contains no feature declarations.");
  }
  const rootNode = featureNodes.get(ir.rootFeatureId);
  if (!rootNode) {
    throw new Error(`Root feature '${ir.rootFeatureId}' failed to compile.`);
  }

  return { rootNode, featureNodes, provenanceRegistry };
}
