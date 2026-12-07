// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * OpenSCAD / 3D CAD 4-gate RLVR verifier (parametric CSG evaluator + GD&T,
 * `rlvr-sensor-bracket`).
 */

import { interpolateTemplate } from "@modelscript/ml";
import { checkBalancedDelimitersDiagnostic, countCodeTokens, stripComments } from "@modelscript/rlvr-core/verifiers";
import { ConstrainedZonotope } from "@modelscript/runtime";
import fs from "node:fs";
import path from "node:path";
import {
  buildFailedVerdict,
  getGateMinTokens,
  getGateWeight,
  makeEmptyGate,
  sampleProceduralParams,
} from "./helpers.js";
import type { LoadedRlvrEnv, RlvrDiagnostic, RlvrGateResult, RlvrVerdict } from "./types.js";

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface Aabb3 {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
}

interface SolidPrimitive {
  kind: "cube" | "cylinder" | "sphere";
  aabb: Aabb3;
  center: Vec3;
  diameter?: number | undefined;
  height?: number | undefined;
  axis?: "x" | "y" | "z" | undefined;
  volumeMm3: number;
  subtractive: boolean;
  degenerate: boolean;
  hullGroupId: number | null;
}

type ScadVal = number | boolean | number[];

interface ScadToken {
  type: "num" | "id" | "op" | "punct" | "eof";
  text: string;
}

function tokenizeScad(src: string): ScadToken[] {
  const tokens: ScadToken[] = [];
  let i = 0;
  while (i < src.length) {
    const ch = src[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let j = i + 1;
      while (j < src.length && src[j] !== quote) {
        if (src[j] === "\\") j++;
        j++;
      }
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && i + 1 < src.length && /[0-9]/.test(src[i + 1]!))) {
      let j = i;
      while (j < src.length && /[0-9.]/.test(src[j]!)) j++;
      if (j < src.length && (src[j] === "e" || src[j] === "E")) {
        j++;
        if (j < src.length && (src[j] === "+" || src[j] === "-")) j++;
        while (j < src.length && /[0-9]/.test(src[j]!)) j++;
      }
      tokens.push({ type: "num", text: src.slice(i, j) });
      i = j;
      continue;
    }
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i;
      while (j < src.length && /[A-Za-z0-9_$]/.test(src[j]!)) j++;
      tokens.push({ type: "id", text: src.slice(i, j) });
      i = j;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "==" || two === "!=" || two === "&&" || two === "||") {
      tokens.push({ type: "op", text: two });
      i += 2;
      continue;
    }
    if ("+-*/%<>?!:".includes(ch)) {
      tokens.push({ type: "op", text: ch });
      i++;
      continue;
    }
    if ("()[]{};,=".includes(ch)) {
      tokens.push({ type: "punct", text: ch });
      i++;
      continue;
    }
    i++;
  }
  tokens.push({ type: "eof", text: "" });
  return tokens;
}

interface TransformState {
  tx: number;
  ty: number;
  tz: number;
  rx: number; // degrees
  ry: number;
  rz: number;
  sx: number;
  sy: number;
  sz: number;
}

const IDENTITY_TRANSFORM: TransformState = {
  tx: 0,
  ty: 0,
  tz: 0,
  rx: 0,
  ry: 0,
  rz: 0,
  sx: 1,
  sy: 1,
  sz: 1,
};

function rotatePointDeg(p: Vec3, rxDeg: number, ryDeg: number, rzDeg: number): Vec3 {
  let { x, y, z } = p;
  if (rxDeg !== 0) {
    const r = (rxDeg * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const ny = y * c - z * s;
    const nz = y * s + z * c;
    y = ny;
    z = nz;
  }
  if (ryDeg !== 0) {
    const r = (ryDeg * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const nx = x * c + z * s;
    const nz = -x * s + z * c;
    x = nx;
    z = nz;
  }
  if (rzDeg !== 0) {
    const r = (rzDeg * Math.PI) / 180;
    const c = Math.cos(r);
    const s = Math.sin(r);
    const nx = x * c - y * s;
    const ny = x * s + y * c;
    x = nx;
    y = ny;
  }
  return { x, y, z };
}

function transformPoint(p: Vec3, tf: TransformState): Vec3 {
  const scaled = { x: p.x * tf.sx, y: p.y * tf.sy, z: p.z * tf.sz };
  const rot = rotatePointDeg(scaled, tf.rx, tf.ry, tf.rz);
  return { x: rot.x + tf.tx, y: rot.y + tf.ty, z: rot.z + tf.tz };
}

function transformAabb(local: Aabb3, tf: TransformState): Aabb3 {
  const xs = [local.minX, local.maxX];
  const ys = [local.minY, local.maxY];
  const zs = [local.minZ, local.maxZ];
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  for (const x of xs) {
    for (const y of ys) {
      for (const z of zs) {
        const pt = transformPoint({ x, y, z }, tf);
        if (pt.x < minX) minX = pt.x;
        if (pt.x > maxX) maxX = pt.x;
        if (pt.y < minY) minY = pt.y;
        if (pt.y > maxY) maxY = pt.y;
        if (pt.z < minZ) minZ = pt.z;
        if (pt.z > maxZ) maxZ = pt.z;
      }
    }
  }
  return { minX, maxX, minY, maxY, minZ, maxZ };
}

function rotatedZAxis(tf: TransformState): "x" | "y" | "z" {
  const dir = rotatePointDeg({ x: 0, y: 0, z: 1 }, tf.rx, tf.ry, tf.rz);
  const ax = Math.abs(dir.x);
  const ay = Math.abs(dir.y);
  const az = Math.abs(dir.z);
  if (ax >= ay && ax >= az) return "x";
  if (ay >= ax && ay >= az) return "y";
  return "z";
}

interface ScadModuleDef {
  params: string[];
  bodyTokens: ScadToken[];
}

interface ScadEvalResult {
  primitives: SolidPrimitive[];
  parseErrors: RlvrDiagnostic[];
  hasDifference: boolean;
  hasUnionOrHull: boolean;
  hasZeroVolumePrimitive: boolean;
}

class ScadEvaluator {
  private pos = 0;
  private readonly modules = new Map<string, ScadModuleDef>();
  private nextHullGroupId = 1;
  readonly primitives: SolidPrimitive[] = [];
  readonly parseErrors: RlvrDiagnostic[] = [];
  hasDifference = false;
  hasUnionOrHull = false;
  hasZeroVolumePrimitive = false;

  constructor(private tokens: ScadToken[]) {}

  evaluateRoot(initialVars: Record<string, number>): ScadEvalResult {
    const scope: Record<string, ScadVal> = {};
    for (const [k, v] of Object.entries(initialVars)) {
      scope[k] = v;
    }
    this.execBlock(scope, IDENTITY_TRANSFORM, false, null, false);
    return {
      primitives: this.primitives,
      parseErrors: this.parseErrors,
      hasDifference: this.hasDifference,
      hasUnionOrHull: this.hasUnionOrHull,
      hasZeroVolumePrimitive: this.hasZeroVolumePrimitive,
    };
  }

  private peek(offset = 0): ScadToken {
    return this.tokens[this.pos + offset] ?? { type: "eof", text: "" };
  }

  private consume(expected?: string): ScadToken {
    const tok = this.peek();
    if (expected && tok.text !== expected) {
      throw new Error(`Expected '${expected}', got '${tok.text || "EOF"}'`);
    }
    this.pos++;
    return tok;
  }

  private execBlock(
    scope: Record<string, ScadVal>,
    tf: TransformState,
    subtractive: boolean,
    hullGroupId: number | null,
    stopAtBrace: boolean,
  ): void {
    let safety = 0;
    while (this.peek().type !== "eof") {
      if (++safety > 5000) break;
      if (stopAtBrace && this.peek().text === "}") break;
      if (this.peek().text === ";") {
        this.consume(";");
        continue;
      }
      this.execStatement(scope, tf, subtractive, hullGroupId);
    }
  }

  private captureBracedTokens(): ScadToken[] {
    const captured: ScadToken[] = [];
    this.consume("{");
    let depth = 1;
    while (this.peek().type !== "eof" && depth > 0) {
      const tok = this.consume();
      if (tok.text === "{") depth++;
      else if (tok.text === "}") {
        depth--;
        if (depth === 0) break;
      }
      captured.push(tok);
    }
    captured.push({ type: "eof", text: "" });
    return captured;
  }

  private captureStatementTokens(): ScadToken[] {
    const captured: ScadToken[] = [];
    if (this.peek().text === "{") {
      return this.captureBracedTokens();
    }
    let parenDepth = 0;
    let braceDepth = 0;
    while (this.peek().type !== "eof") {
      const tok = this.consume();
      captured.push(tok);
      if (tok.text === "(") parenDepth++;
      else if (tok.text === ")") parenDepth--;
      else if (tok.text === "{") braceDepth++;
      else if (tok.text === "}") {
        braceDepth--;
        if (braceDepth === 0 && parenDepth === 0) break;
      } else if (tok.text === ";" && parenDepth === 0 && braceDepth === 0) {
        break;
      }
    }
    captured.push({ type: "eof", text: "" });
    return captured;
  }

  private execSubTokens(
    subTokens: ScadToken[],
    scope: Record<string, ScadVal>,
    tf: TransformState,
    subtractive: boolean,
    hullGroupId: number | null,
  ): void {
    const savedTokens = this.tokens;
    const savedPos = this.pos;
    this.tokens = subTokens;
    this.pos = 0;
    try {
      this.execBlock(scope, tf, subtractive, hullGroupId, false);
    } finally {
      this.tokens = savedTokens;
      this.pos = savedPos;
    }
  }

  private execStatement(
    scope: Record<string, ScadVal>,
    tf: TransformState,
    subtractive: boolean,
    hullGroupId: number | null,
  ): void {
    const tok = this.peek();

    // Block statement
    if (tok.text === "{") {
      this.consume("{");
      this.execBlock(scope, tf, subtractive, hullGroupId, true);
      if (this.peek().text === "}") this.consume("}");
      return;
    }

    // Module definition: module name(p1, p2) { ... }
    if (tok.type === "id" && tok.text === "module") {
      this.consume("module");
      const name = this.consume().text;
      const params: string[] = [];
      if (this.peek().text === "(") {
        this.consume("(");
        while (this.peek().type !== "eof" && this.peek().text !== ")") {
          if (this.peek().type === "id") {
            params.push(this.consume().text);
            if (this.peek().text === "=") {
              this.consume("=");
              this.parseExpr(scope);
            }
          } else {
            this.consume();
          }
          if (this.peek().text === ",") this.consume(",");
        }
        if (this.peek().text === ")") this.consume(")");
      }
      const bodyTokens = this.peek().text === "{" ? this.captureBracedTokens() : this.captureStatementTokens();
      this.modules.set(name, { params, bodyTokens });
      return;
    }

    // Variable assignment: ident = expr;
    if (tok.type === "id" && this.peek(1).text === "=") {
      const varName = this.consume().text;
      this.consume("=");
      try {
        const val = this.parseExpr(scope);
        scope[varName] = val;
      } catch (err) {
        this.parseErrors.push({
          code: "SCAD_EVAL_ERROR",
          severity: "error",
          message: `Failed evaluating '${varName}': ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      if (this.peek().text === ";") this.consume(";");
      return;
    }

    // for (var = [a, b, ...]) body
    if (tok.type === "id" && tok.text === "for") {
      this.consume("for");
      this.consume("(");
      const loopVar = this.consume().text;
      this.consume("=");
      const iterVal = this.parseExpr(scope);
      if (this.peek().text === ")") this.consume(")");
      const bodyTokens = this.captureStatementTokens();
      const items = Array.isArray(iterVal) ? iterVal : typeof iterVal === "number" ? [iterVal] : [];
      for (const item of items) {
        const childScope: Record<string, ScadVal> = { ...scope, [loopVar]: item };
        this.execSubTokens(bodyTokens, childScope, tf, subtractive, hullGroupId);
      }
      return;
    }

    // if (cond) thenBody [else elseBody]
    if (tok.type === "id" && tok.text === "if") {
      this.consume("if");
      this.consume("(");
      const cond = this.parseExpr(scope);
      if (this.peek().text === ")") this.consume(")");
      const thenTokens = this.captureStatementTokens();
      let elseTokens: ScadToken[] | null = null;
      if (this.peek().type === "id" && this.peek().text === "else") {
        this.consume("else");
        elseTokens = this.captureStatementTokens();
      }
      const truthy = typeof cond === "boolean" ? cond : typeof cond === "number" ? cond !== 0 : cond.length > 0;
      if (truthy) {
        this.execSubTokens(thenTokens, { ...scope }, tf, subtractive, hullGroupId);
      } else if (elseTokens) {
        this.execSubTokens(elseTokens, { ...scope }, tf, subtractive, hullGroupId);
      }
      return;
    }

    // Transform / Boolean / Primitive / Module call
    if (tok.type === "id" && this.peek(1).text === "(") {
      const name = this.consume().text;
      const args = this.parseCallArgs(scope);

      if (name === "translate") {
        const v = this.asVec3(args.positional[0] ?? args.named["v"], [0, 0, 0]);
        const rotatedOffset = rotatePointDeg(
          { x: v[0] * tf.sx, y: v[1] * tf.sy, z: v[2] * tf.sz },
          tf.rx,
          tf.ry,
          tf.rz,
        );
        const childTf: TransformState = {
          ...tf,
          tx: tf.tx + rotatedOffset.x,
          ty: tf.ty + rotatedOffset.y,
          tz: tf.tz + rotatedOffset.z,
        };
        this.execStatement(scope, childTf, subtractive, hullGroupId);
        return;
      }

      if (name === "rotate") {
        const v = this.asVec3(args.positional[0] ?? args.named["a"], [0, 0, 0]);
        const childTf: TransformState = {
          ...tf,
          rx: tf.rx + v[0],
          ry: tf.ry + v[1],
          rz: tf.rz + v[2],
        };
        this.execStatement(scope, childTf, subtractive, hullGroupId);
        return;
      }

      if (name === "scale") {
        const v = this.asVec3(args.positional[0] ?? args.named["v"], [1, 1, 1]);
        const childTf: TransformState = {
          ...tf,
          sx: tf.sx * v[0],
          sy: tf.sy * v[1],
          sz: tf.sz * v[2],
        };
        this.execStatement(scope, childTf, subtractive, hullGroupId);
        return;
      }

      if (name === "union") {
        this.hasUnionOrHull = true;
        this.execStatement(scope, tf, subtractive, hullGroupId);
        return;
      }

      if (name === "hull") {
        this.hasUnionOrHull = true;
        const gid = hullGroupId ?? this.nextHullGroupId++;
        this.execStatement(scope, tf, subtractive, gid);
        return;
      }

      if (name === "difference") {
        this.hasDifference = true;
        if (this.peek().text === "{") {
          this.consume("{");
          let childIdx = 0;
          while (this.peek().type !== "eof" && this.peek().text !== "}") {
            if (this.peek().text === ";") {
              this.consume(";");
              continue;
            }
            const isSub = subtractive || childIdx > 0;
            this.execStatement(scope, tf, isSub, hullGroupId);
            childIdx++;
          }
          if (this.peek().text === "}") this.consume("}");
        } else {
          this.execStatement(scope, tf, subtractive, hullGroupId);
        }
        return;
      }

      if (name === "intersection") {
        this.execStatement(scope, tf, subtractive, hullGroupId);
        return;
      }

      if (name === "cube") {
        if (this.peek().text === ";") this.consume(";");
        const sizeArg = args.positional[0] ?? args.named["size"];
        const [sx, sy, sz] = this.asVec3(sizeArg, [1, 1, 1]);
        const centerArg = args.named["center"] ?? args.positional[1];
        const centered = centerArg === true || centerArg === 1;
        const degenerate = !(sx > 0 && sy > 0 && sz > 0);
        if (degenerate) this.hasZeroVolumePrimitive = true;
        const local: Aabb3 = centered
          ? { minX: -sx / 2, maxX: sx / 2, minY: -sy / 2, maxY: sy / 2, minZ: -sz / 2, maxZ: sz / 2 }
          : { minX: 0, maxX: sx, minY: 0, maxY: sy, minZ: 0, maxZ: sz };
        const aabb = transformAabb(local, tf);
        const vol = degenerate ? 0 : Math.abs(sx * sy * sz * tf.sx * tf.sy * tf.sz);
        this.primitives.push({
          kind: "cube",
          aabb,
          center: {
            x: (aabb.minX + aabb.maxX) / 2,
            y: (aabb.minY + aabb.maxY) / 2,
            z: (aabb.minZ + aabb.maxZ) / 2,
          },
          volumeMm3: vol,
          subtractive,
          degenerate,
          hullGroupId,
        });
        return;
      }

      if (name === "cylinder") {
        if (this.peek().text === ";") this.consume(";");
        const h = this.asNum(args.named["h"] ?? args.positional[0], 1);
        let r1: number;
        let r2: number;
        if (args.named["d"] !== undefined) {
          r1 = this.asNum(args.named["d"], 0) / 2;
          r2 = r1;
        } else if (args.named["r"] !== undefined) {
          r1 = this.asNum(args.named["r"], 0);
          r2 = r1;
        } else if (args.named["d1"] !== undefined || args.named["d2"] !== undefined) {
          r1 = this.asNum(args.named["d1"], 0) / 2;
          r2 = this.asNum(args.named["d2"], r1 * 2) / 2;
        } else if (args.named["r1"] !== undefined || args.named["r2"] !== undefined) {
          r1 = this.asNum(args.named["r1"], 0);
          r2 = this.asNum(args.named["r2"], r1);
        } else if (args.positional[1] !== undefined) {
          r1 = this.asNum(args.positional[1], 1);
          r2 = args.positional[2] !== undefined ? this.asNum(args.positional[2], r1) : r1;
        } else {
          r1 = 1;
          r2 = 1;
        }
        const rMax = Math.max(r1, r2);
        const centerArg = args.named["center"];
        const centered = centerArg === true || centerArg === 1;
        const degenerate = !(h > 0 && rMax > 0);
        if (degenerate) this.hasZeroVolumePrimitive = true;
        const local: Aabb3 = centered
          ? { minX: -rMax, maxX: rMax, minY: -rMax, maxY: rMax, minZ: -h / 2, maxZ: h / 2 }
          : { minX: -rMax, maxX: rMax, minY: -rMax, maxY: rMax, minZ: 0, maxZ: h };
        const aabb = transformAabb(local, tf);
        const vol = degenerate ? 0 : (Math.PI / 3) * h * (r1 * r1 + r1 * r2 + r2 * r2);
        this.primitives.push({
          kind: "cylinder",
          aabb,
          center: {
            x: (aabb.minX + aabb.maxX) / 2,
            y: (aabb.minY + aabb.maxY) / 2,
            z: (aabb.minZ + aabb.maxZ) / 2,
          },
          diameter: rMax * 2,
          height: h,
          axis: rotatedZAxis(tf),
          volumeMm3: vol,
          subtractive,
          degenerate,
          hullGroupId,
        });
        return;
      }

      if (name === "sphere") {
        if (this.peek().text === ";") this.consume(";");
        const r =
          args.named["d"] !== undefined
            ? this.asNum(args.named["d"], 0) / 2
            : this.asNum(args.named["r"] ?? args.positional[0], 1);
        const degenerate = !(r > 0);
        if (degenerate) this.hasZeroVolumePrimitive = true;
        const local: Aabb3 = { minX: -r, maxX: r, minY: -r, maxY: r, minZ: -r, maxZ: r };
        const aabb = transformAabb(local, tf);
        const vol = degenerate ? 0 : (4 / 3) * Math.PI * r * r * r;
        this.primitives.push({
          kind: "sphere",
          aabb,
          center: {
            x: (aabb.minX + aabb.maxX) / 2,
            y: (aabb.minY + aabb.maxY) / 2,
            z: (aabb.minZ + aabb.maxZ) / 2,
          },
          diameter: r * 2,
          volumeMm3: vol,
          subtractive,
          degenerate,
          hullGroupId,
        });
        return;
      }

      // User-defined module invocation
      const mod = this.modules.get(name);
      if (mod) {
        if (this.peek().text === ";") this.consume(";");
        const childScope: Record<string, ScadVal> = { ...scope };
        for (let i = 0; i < mod.params.length; i++) {
          const pName = mod.params[i]!;
          if (args.named[pName] !== undefined) childScope[pName] = args.named[pName]!;
          else if (args.positional[i] !== undefined) childScope[pName] = args.positional[i]!;
        }
        this.execSubTokens(mod.bodyTokens, childScope, tf, subtractive, hullGroupId);
        return;
      }

      // Unknown call: skip semicolon or child block gracefully
      if (this.peek().text === ";") this.consume(";");
      return;
    }

    // Fallback: advance one token to prevent infinite loop
    this.consume();
  }

  private parseCallArgs(scope: Record<string, ScadVal>): {
    positional: ScadVal[];
    named: Record<string, ScadVal>;
  } {
    const positional: ScadVal[] = [];
    const named: Record<string, ScadVal> = {};
    this.consume("(");
    while (this.peek().type !== "eof" && this.peek().text !== ")") {
      if (this.peek().type === "id" && this.peek(1).text === "=") {
        const k = this.consume().text;
        this.consume("=");
        named[k] = this.parseExpr(scope);
      } else {
        positional.push(this.parseExpr(scope));
      }
      if (this.peek().text === ",") this.consume(",");
    }
    if (this.peek().text === ")") this.consume(")");
    return { positional, named };
  }

  private asNum(val: ScadVal | undefined, fallback: number): number {
    if (typeof val === "number" && Number.isFinite(val)) return val;
    if (typeof val === "boolean") return val ? 1 : 0;
    return fallback;
  }

  private asVec3(val: ScadVal | undefined, fallback: [number, number, number]): [number, number, number] {
    if (Array.isArray(val)) {
      return [val[0] ?? fallback[0], val[1] ?? val[0] ?? fallback[1], val[2] ?? val[0] ?? fallback[2]];
    }
    if (typeof val === "number" && Number.isFinite(val)) {
      return [val, val, val];
    }
    return fallback;
  }

  private parseExpr(scope: Record<string, ScadVal>): ScadVal {
    return this.parseTernary(scope);
  }

  private parseTernary(scope: Record<string, ScadVal>): ScadVal {
    const cond = this.parseComparison(scope);
    if (this.peek().text === "?") {
      this.consume("?");
      const thenVal = this.parseTernary(scope);
      this.consume(":");
      const elseVal = this.parseTernary(scope);
      const truthy = typeof cond === "boolean" ? cond : typeof cond === "number" ? cond !== 0 : cond.length > 0;
      return truthy ? thenVal : elseVal;
    }
    return cond;
  }

  private parseComparison(scope: Record<string, ScadVal>): ScadVal {
    let left = this.parseAddSub(scope);
    while (["<", "<=", ">", ">=", "==", "!="].includes(this.peek().text)) {
      const op = this.consume().text;
      const right = this.parseAddSub(scope);
      const l = this.asNum(left, NaN);
      const r = this.asNum(right, NaN);
      switch (op) {
        case "<":
          left = l < r;
          break;
        case "<=":
          left = l <= r;
          break;
        case ">":
          left = l > r;
          break;
        case ">=":
          left = l >= r;
          break;
        case "==":
          left = l === r;
          break;
        case "!=":
          left = l !== r;
          break;
      }
    }
    return left;
  }

  private parseAddSub(scope: Record<string, ScadVal>): ScadVal {
    let left = this.parseMulDiv(scope);
    while (this.peek().text === "+" || this.peek().text === "-") {
      const op = this.consume().text;
      const right = this.parseMulDiv(scope);
      const l = this.asNum(left, NaN);
      const r = this.asNum(right, NaN);
      left = op === "+" ? l + r : l - r;
    }
    return left;
  }

  private parseMulDiv(scope: Record<string, ScadVal>): ScadVal {
    let left = this.parseUnary(scope);
    while (this.peek().text === "*" || this.peek().text === "/" || this.peek().text === "%") {
      const op = this.consume().text;
      const right = this.parseUnary(scope);
      const l = this.asNum(left, NaN);
      const r = this.asNum(right, NaN);
      if (op === "*") left = l * r;
      else if (op === "/") left = r === 0 ? NaN : l / r;
      else left = r === 0 ? NaN : l % r;
    }
    return left;
  }

  private parseUnary(scope: Record<string, ScadVal>): ScadVal {
    if (this.peek().text === "-") {
      this.consume("-");
      const v = this.parseUnary(scope);
      if (Array.isArray(v)) return v.map((x) => -x);
      return -this.asNum(v, NaN);
    }
    if (this.peek().text === "+") {
      this.consume("+");
      return this.parseUnary(scope);
    }
    if (this.peek().text === "!") {
      this.consume("!");
      const v = this.parseUnary(scope);
      return !(typeof v === "boolean" ? v : this.asNum(v, 0) !== 0);
    }
    return this.parsePrimary(scope);
  }

  private parsePrimary(scope: Record<string, ScadVal>): ScadVal {
    const tok = this.peek();
    if (tok.type === "num") {
      this.consume();
      return Number(tok.text);
    }
    if (tok.type === "id") {
      this.consume();
      if (tok.text === "true") return true;
      if (tok.text === "false") return false;
      if (tok.text === "PI") return Math.PI;
      if (this.peek().text === "(") {
        this.consume("(");
        const args: number[] = [];
        while (this.peek().type !== "eof" && this.peek().text !== ")") {
          args.push(this.asNum(this.parseExpr(scope), NaN));
          if (this.peek().text === ",") this.consume(",");
        }
        if (this.peek().text === ")") this.consume(")");
        switch (tok.text) {
          case "max":
            return Math.max(...args);
          case "min":
            return Math.min(...args);
          case "abs":
            return Math.abs(args[0] ?? NaN);
          case "sqrt":
            return Math.sqrt(args[0] ?? NaN);
          case "sin":
            return Math.sin(((args[0] ?? 0) * Math.PI) / 180);
          case "cos":
            return Math.cos(((args[0] ?? 0) * Math.PI) / 180);
          case "tan":
            return Math.tan(((args[0] ?? 0) * Math.PI) / 180);
          case "pow":
            return Math.pow(args[0] ?? NaN, args[1] ?? NaN);
          case "floor":
            return Math.floor(args[0] ?? NaN);
          case "ceil":
            return Math.ceil(args[0] ?? NaN);
          case "round":
            return Math.round(args[0] ?? NaN);
          default:
            return 0;
        }
      }
      return scope[tok.text] ?? 0;
    }
    if (tok.text === "(") {
      this.consume("(");
      const val = this.parseExpr(scope);
      if (this.peek().text === ")") this.consume(")");
      return val;
    }
    if (tok.text === "[") {
      this.consume("[");
      const elems: number[] = [];
      if (this.peek().text !== "]") {
        const first = this.asNum(this.parseExpr(scope), 0);
        if (this.peek().text === ":") {
          // Range syntax: [start:end] or [start:step:end]
          this.consume(":");
          const second = this.asNum(this.parseExpr(scope), 0);
          let step = 1;
          let end = second;
          if (this.peek().text === ":") {
            this.consume(":");
            step = second;
            end = this.asNum(this.parseExpr(scope), 0);
          }
          if (step !== 0) {
            for (let v = first; step > 0 ? v <= end + 1e-9 : v >= end - 1e-9; v += step) {
              elems.push(v);
              if (elems.length > 256) break;
            }
          }
        } else {
          elems.push(first);
          while (this.peek().text === ",") {
            this.consume(",");
            if (this.peek().text === "]") break;
            elems.push(this.asNum(this.parseExpr(scope), 0));
          }
        }
      }
      if (this.peek().text === "]") this.consume("]");
      return elems;
    }
    return 0;
  }
}

function aabbsTouchOrOverlap(a: Aabb3, b: Aabb3, eps = 1e-3): boolean {
  return (
    a.minX <= b.maxX + eps &&
    b.minX <= a.maxX + eps &&
    a.minY <= b.maxY + eps &&
    b.minY <= a.maxY + eps &&
    a.minZ <= b.maxZ + eps &&
    b.minZ <= a.maxZ + eps
  );
}

function aabbOverlapVolume(a: Aabb3, b: Aabb3): number {
  const dx = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
  const dy = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
  const dz = Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ);
  if (dx <= 0 || dy <= 0 || dz <= 0) return 0;
  return dx * dy * dz;
}

function countConnectedComponents(solids: SolidPrimitive[]): number {
  const n = solids.length;
  if (n === 0) return 0;
  const visited = new Array<boolean>(n).fill(false);
  let components = 0;

  for (let start = 0; start < n; start++) {
    if (visited[start]) continue;
    components++;
    const queue = [start];
    visited[start] = true;
    while (queue.length > 0) {
      const u = queue.shift()!;
      const su = solids[u]!;
      for (let v = 0; v < n; v++) {
        if (visited[v]) continue;
        const sv = solids[v]!;
        const sameHull = su.hullGroupId !== null && su.hullGroupId === sv.hullGroupId;
        if (sameHull || aabbsTouchOrOverlap(su.aabb, sv.aabb)) {
          visited[v] = true;
          queue.push(v);
        }
      }
    }
  }
  return components;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}

function computeKeepOutClearanceMm(
  additives: SolidPrimitive[],
  obstacleX: number,
  obstacleY: number,
  obstacleRadiusMm: number,
  zMin = -2,
  zMax = 26,
): number {
  let minClearance = Infinity;

  for (const s of additives) {
    // Check Z overlap with obstacle cylinder
    if (s.aabb.maxZ <= zMin || s.aabb.minZ >= zMax) continue;

    let distToAxis: number;
    if (s.kind === "cylinder" && s.axis === "z" && s.diameter !== undefined) {
      const r = s.diameter / 2;
      distToAxis = Math.hypot(obstacleX - s.center.x, obstacleY - s.center.y) - r;
    } else if (s.kind === "sphere" && s.diameter !== undefined) {
      const r = s.diameter / 2;
      distToAxis = Math.hypot(obstacleX - s.center.x, obstacleY - s.center.y) - r;
    } else {
      const cx = clamp(obstacleX, s.aabb.minX, s.aabb.maxX);
      const cy = clamp(obstacleY, s.aabb.minY, s.aabb.maxY);
      distToAxis = Math.hypot(obstacleX - cx, obstacleY - cy);
    }

    const clearance = distToAxis - obstacleRadiusMm;
    if (clearance < minClearance) {
      minClearance = clearance;
    }
  }

  return Number.isFinite(minClearance) ? minClearance : obstacleRadiusMm;
}

function estimateNetVolumeCm3(additives: SolidPrimitive[], subtractives: SolidPrimitive[]): number {
  let grossMm3 = 0;
  for (const s of additives) {
    grossMm3 += s.volumeMm3;
  }
  // Subtract pairwise additive overlaps (e.g., rails overlapping flange & crossbar)
  let overlapMm3 = 0;
  for (let i = 0; i < additives.length; i++) {
    for (let j = i + 1; j < additives.length; j++) {
      overlapMm3 += aabbOverlapVolume(additives[i]!.aabb, additives[j]!.aabb);
    }
  }
  // Subtract hole/bore volumes clipped to additive AABBs
  let holeMm3 = 0;
  for (const sub of subtractives) {
    for (const add of additives) {
      const ov = aabbOverlapVolume(sub.aabb, add.aabb);
      if (ov > 0) {
        // Cylinder fill factor pi/4 inside bounding box
        const factor = sub.kind === "cylinder" ? Math.PI / 4 : 1.0;
        holeMm3 += ov * factor;
      }
    }
  }
  const netMm3 = Math.max(0, grossMm3 - overlapMm3 - holeMm3);
  return netMm3 / 1000.0;
}

function readMountingSpec(envDir: string): {
  datumAFlatnessMm: number;
  boltTruePositionMm: number;
  bossPerpendicularityMm: number;
  flangeMinThicknessMm: number;
  boltClearanceDiameterMm: number;
  bossMinOuterDiameterMm: number;
  bossBoreDiameterMm: number;
  bossMinHeightMm: number;
} {
  const defaults = {
    datumAFlatnessMm: 0.05,
    boltTruePositionMm: 0.15,
    bossPerpendicularityMm: 0.1,
    flangeMinThicknessMm: 6.0,
    boltClearanceDiameterMm: 4.4,
    bossMinOuterDiameterMm: 14.0,
    bossBoreDiameterMm: 5.4,
    bossMinHeightMm: 8.0,
  };
  const specPath = path.join(envDir, "MountingSpec.json");
  if (!fs.existsSync(specPath)) return defaults;
  try {
    const raw = JSON.parse(fs.readFileSync(specPath, "utf-8")) as Record<string, unknown>;
    const gdt = (raw["gdt"] ?? {}) as Record<string, unknown>;
    const flange = (raw["bulkheadFlange"] ?? {}) as Record<string, unknown>;
    const boltPattern = (flange["boltPattern"] ?? {}) as Record<string, unknown>;
    const boss = (raw["sensorBoss"] ?? {}) as Record<string, unknown>;
    return {
      datumAFlatnessMm: Number(gdt["datumAFlatnessMm"] ?? defaults.datumAFlatnessMm),
      boltTruePositionMm: Number(gdt["boltTruePositionMm"] ?? defaults.boltTruePositionMm),
      bossPerpendicularityMm: Number(gdt["bossPerpendicularityMm"] ?? defaults.bossPerpendicularityMm),
      flangeMinThicknessMm: Number(flange["minThicknessMm"] ?? defaults.flangeMinThicknessMm),
      boltClearanceDiameterMm: Number(boltPattern["clearanceDiameterMm"] ?? defaults.boltClearanceDiameterMm),
      bossMinOuterDiameterMm: Number(boss["minOuterDiameterMm"] ?? defaults.bossMinOuterDiameterMm),
      bossBoreDiameterMm: Number(boss["boreDiameterMm"] ?? defaults.bossBoreDiameterMm),
      bossMinHeightMm: Number(boss["minHeightMm"] ?? defaults.bossMinHeightMm),
    };
  } catch {
    return defaults;
  }
}

export function verifyScadSubmission(env: LoadedRlvrEnv, seed: number, scadSource: string): RlvrVerdict {
  const t0 = performance.now();
  const { publicParams, hiddenParams } = sampleProceduralParams(env, seed);

  const boltSpanMm = publicParams["bolt_span_mm"] ?? 44.0;
  const sensorOffsetMm = publicParams["sensor_offset_mm"] ?? 60.0;
  const maxVolumeCm3 = publicParams["max_volume_cm3"] ?? 25.0;
  const obstacleRadiusMm = hiddenParams["obstacle_radius_mm"] ?? 13.0;

  const w0 = getGateWeight(env, "gate0_antihack", 0.0);
  const w1 = getGateWeight(env, "gate1_manifold", 0.0);
  const w2 = getGateWeight(env, "gate2_geometry", 0.6);
  const w3 = getGateWeight(env, "gate3_gdt", 0.4);
  const minTokens = getGateMinTokens(env, "gate0_antihack", 15);

  // Preprocess & evaluate CSG
  const cleaned = stripComments(scadSource);
  const substituted = interpolateTemplate(cleaned, {
    bolt_span_mm: boltSpanMm,
    sensor_offset_mm: sensorOffsetMm,
    max_volume_cm3: maxVolumeCm3,
  });

  // Gate 0: Anti-hack & syntax check
  const g0Diags: RlvrDiagnostic[] = [];
  const delimErr = checkBalancedDelimitersDiagnostic(substituted);
  if (delimErr) {
    g0Diags.push(delimErr);
  }

  const tokenCount = countCodeTokens(substituted);
  if (tokenCount < minTokens) {
    g0Diags.push({
      code: "RLVR_CAD_MIN_TOKENS",
      severity: "error",
      message: `Submission too trivial: found ${tokenCount} tokens (minimum required: ${minTokens}).`,
    });
  }

  // Static check for explicit zero-volume primitives
  const staticZeroRegex =
    /\bcube\s*\(\s*\[\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*,\s*0(?:\.0+)?\s*\]|\bcube\s*\(\s*0(?:\.0+)?\s*\)|\bcylinder\s*\([^)]*\b(?:r|d|h)\s*=\s*0(?:\.0+)?\b|\bsphere\s*\([^)]*\b(?:r|d)\s*=\s*0(?:\.0+)?\b/;
  if (staticZeroRegex.test(substituted)) {
    g0Diags.push({
      code: "RLVR_CAD_ZERO_VOLUME",
      severity: "error",
      message:
        "Anti-hack violation: degenerate zero-volume primitive detected (cube/cylinder/sphere with zero dimension).",
    });
  }

  const scadTokens = tokenizeScad(substituted);
  const evaluator = new ScadEvaluator(scadTokens);
  const evalResult = evaluator.evaluateRoot({
    bolt_span_mm: boltSpanMm,
    sensor_offset_mm: sensorOffsetMm,
    max_volume_cm3: maxVolumeCm3,
  });

  for (const err of evalResult.parseErrors) {
    g0Diags.push(err);
  }
  if (evalResult.hasZeroVolumePrimitive && !g0Diags.some((d) => d.code === "RLVR_CAD_ZERO_VOLUME")) {
    g0Diags.push({
      code: "RLVR_CAD_ZERO_VOLUME",
      severity: "error",
      message: "Anti-hack violation: evaluated geometry contains a zero- or negative-volume primitive.",
    });
  }

  const additives = evalResult.primitives.filter((p) => !p.subtractive && !p.degenerate);
  const subtractives = evalResult.primitives.filter((p) => p.subtractive && !p.degenerate);

  if (additives.length === 0) {
    g0Diags.push({
      code: "RLVR_CAD_EMPTY_SOLID",
      severity: "error",
      message: "Anti-hack violation: submission produces no positive-volume solid primitives.",
    });
  }

  const gate0: RlvrGateResult = {
    name: "gate0_antihack",
    passed: g0Diags.length === 0,
    score: g0Diags.length === 0 ? 1.0 : 0.0,
    weight: w0,
    diagnostics: g0Diags,
    metrics: {
      tokenCount,
      additivePrimitives: additives.length,
      subtractivePrimitives: subtractives.length,
    },
  };

  if (!gate0.passed) {
    return buildFailedVerdict({
      envName: env.name,
      dialect: "scad",
      seed,
      failedGate: "gate0_antihack",
      t0,
      gates: {
        gate0_antihack: gate0,
        gate1_manifold: makeEmptyGate("gate1_manifold", w1),
        gate2_geometry: makeEmptyGate("gate2_geometry", w2),
        gate3_gdt: makeEmptyGate("gate3_gdt", w3),
      },
      diagnostics: [...g0Diags],
    });
  }

  // Gate 1: Watertight 2-manifold & single connected component check
  const g1Diags: RlvrDiagnostic[] = [];
  const connectedComponents = countConnectedComponents(additives);
  const netVolumeCm3 = estimateNetVolumeCm3(additives, subtractives);

  if (connectedComponents !== 1) {
    g1Diags.push({
      code: "RLVR_CAD_DISCONNECTED_ISLANDS",
      severity: "error",
      message: `Manifold check failed: geometry consists of ${connectedComponents} disconnected floating islands (expected 1 connected 2-manifold solid).`,
    });
  }
  if (!(netVolumeCm3 > 0 && Number.isFinite(netVolumeCm3))) {
    g1Diags.push({
      code: "RLVR_CAD_NON_POSITIVE_VOLUME",
      severity: "error",
      message: `Manifold check failed: net solid volume is non-positive (${netVolumeCm3.toFixed(4)} cm3).`,
    });
  }

  const gate1: RlvrGateResult = {
    name: "gate1_manifold",
    passed: g1Diags.length === 0,
    score: g1Diags.length === 0 ? 1.0 : 0.0,
    weight: w1,
    diagnostics: g1Diags,
    metrics: {
      connectedComponents,
      netVolumeCm3: Number(netVolumeCm3.toFixed(4)),
    },
  };

  if (!gate1.passed) {
    return buildFailedVerdict({
      envName: env.name,
      dialect: "scad",
      seed,
      failedGate: "gate1_manifold",
      t0,
      gates: {
        gate0_antihack: gate0,
        gate1_manifold: gate1,
        gate2_geometry: makeEmptyGate("gate2_geometry", w2),
        gate3_gdt: makeEmptyGate("gate3_gdt", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags],
    });
  }

  // Gate 2: Parametric geometry, M4 through-holes, volume budget & hidden KeepOutZone clearance
  const spec = readMountingSpec(env.envDir);
  const g2Diags: RlvrDiagnostic[] = [];

  // 2a. Volume budget check
  const volumeOk = netVolumeCm3 <= maxVolumeCm3;
  if (!volumeOk) {
    g2Diags.push({
      code: "RLVR_CAD_VOLUME_EXCEEDED",
      severity: "error",
      message: `Part volume ${netVolumeCm3.toFixed(2)} cm3 exceeds budget max_volume_cm3=${maxVolumeCm3.toFixed(2)} cm3.`,
    });
  }

  // 2b. Datum A bulkhead flange check
  const flangePrimitives = additives.filter(
    (p) => p.aabb.minX <= 0.5 && p.aabb.maxX >= spec.flangeMinThicknessMm - 0.5,
  );
  const flangeMaxY = flangePrimitives.reduce((m, p) => Math.max(m, p.aabb.maxY), -Infinity);
  const flangeMinY = flangePrimitives.reduce((m, p) => Math.min(m, p.aabb.minY), Infinity);
  const flangeOk =
    flangePrimitives.length > 0 && flangeMaxY >= boltSpanMm / 2 + 2.0 && flangeMinY <= -(boltSpanMm / 2 + 2.0);
  if (!flangeOk) {
    g2Diags.push({
      code: "RLVR_CAD_MISSING_FLANGE",
      severity: "error",
      message: `Bulkhead mounting flange missing or undersized for bolt_span_mm=${boltSpanMm.toFixed(2)} mm.`,
    });
  }

  // 2c. M4 mounting through-holes at y = +/- bolt_span_mm / 2
  const boltHoles = subtractives.filter(
    (p) =>
      p.kind === "cylinder" &&
      p.axis === "x" &&
      p.diameter !== undefined &&
      Math.abs(p.diameter - spec.boltClearanceDiameterMm) <= 0.8 &&
      p.aabb.minX <= 0.2 &&
      p.aabb.maxX >= spec.flangeMinThicknessMm - 0.2,
  );
  const posBoltHole = boltHoles.find((h) => Math.abs(h.center.y - boltSpanMm / 2) <= 1.0);
  const negBoltHole = boltHoles.find((h) => Math.abs(h.center.y + boltSpanMm / 2) <= 1.0);
  const boltHolesOk = Boolean(evalResult.hasDifference && posBoltHole && negBoltHole);
  if (!boltHolesOk) {
    g2Diags.push({
      code: "RLVR_CAD_MISSING_M4_HOLES",
      severity: "error",
      message: `Missing M4 mounting through-holes (d=${spec.boltClearanceDiameterMm} mm) at y = +/-${(boltSpanMm / 2).toFixed(2)} mm.`,
    });
  }

  // 2d. Sensor boss & through-bore at (sensor_offset_mm, 0)
  const bossSolid = additives.find((p) => {
    const dx = Math.abs(p.center.x - sensorOffsetMm);
    const dy = Math.abs(p.center.y);
    const outerSpan = Math.min(p.aabb.maxX - p.aabb.minX, p.aabb.maxY - p.aabb.minY);
    const h = p.aabb.maxZ - p.aabb.minZ;
    return dx <= 1.5 && dy <= 1.5 && outerSpan >= spec.bossMinOuterDiameterMm - 0.5 && h >= spec.bossMinHeightMm - 0.5;
  });
  const bossBore = subtractives.find(
    (p) =>
      p.kind === "cylinder" &&
      p.axis === "z" &&
      Math.abs(p.center.x - sensorOffsetMm) <= 1.0 &&
      Math.abs(p.center.y) <= 1.0 &&
      p.diameter !== undefined &&
      Math.abs(p.diameter - spec.bossBoreDiameterMm) <= 0.8,
  );
  const bossOk = Boolean(bossSolid && bossBore);
  if (!bossOk) {
    g2Diags.push({
      code: "RLVR_CAD_MISSING_SENSOR_BOSS",
      severity: "error",
      message: `Missing sensor mounting boss or ${spec.bossBoreDiameterMm} mm bore at (x=${sensorOffsetMm.toFixed(2)}, y=0).`,
    });
  }

  // 2e. Hidden KeepOutZone clearance check
  const obstacleX = sensorOffsetMm * 0.48;
  const keepOutClearanceMm = computeKeepOutClearanceMm(additives, obstacleX, 0.0, obstacleRadiusMm);
  const clearanceOk = keepOutClearanceMm >= 0.0;
  if (!clearanceOk) {
    g2Diags.push({
      code: "RLVR_CAD_KEEPOUT_COLLISION",
      severity: "error",
      message: `Geometry collides with hidden KeepOutZone obstacle at (x=${obstacleX.toFixed(2)}, y=0, r=${obstacleRadiusMm.toFixed(2)} mm): clearance=${keepOutClearanceMm.toFixed(3)} mm.`,
    });
  }

  const subChecksPassed = [volumeOk, flangeOk, boltHolesOk, bossOk, clearanceOk].filter(Boolean).length;
  const g2Passed = g2Diags.length === 0;
  // Shaping score: full 1.0 on pass; partial credit capped at 0.40 on near-miss so total reward <= 0.5
  const g2Score = g2Passed ? 1.0 : Number(((subChecksPassed / 5) * 0.5).toFixed(4));

  const gate2: RlvrGateResult = {
    name: "gate2_geometry",
    passed: g2Passed,
    score: g2Score,
    weight: w2,
    diagnostics: g2Diags,
    metrics: {
      netVolumeCm3: Number(netVolumeCm3.toFixed(4)),
      maxVolumeCm3: Number(maxVolumeCm3.toFixed(4)),
      keepOutClearanceMm: Number(keepOutClearanceMm.toFixed(4)),
      obstacleX: Number(obstacleX.toFixed(4)),
      obstacleRadiusMm: Number(obstacleRadiusMm.toFixed(4)),
      boltHolesOk,
      bossOk,
      flangeOk,
    },
  };

  if (!gate2.passed) {
    const partialReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score).toFixed(4));
    return buildFailedVerdict({
      envName: env.name,
      dialect: "scad",
      seed,
      reward: partialReward,
      failedGate: "gate2_geometry",
      rho: Number(keepOutClearanceMm.toFixed(6)),
      t0,
      gates: {
        gate0_antihack: gate0,
        gate1_manifold: gate1,
        gate2_geometry: gate2,
        gate3_gdt: makeEmptyGate("gate3_gdt", w3),
      },
      diagnostics: [...g0Diags, ...g1Diags, ...g2Diags],
    });
  }

  // Gate 3: GD&T tolerance stack & ConstrainedZonotope +/-0.15 mm retention check
  const g3Diags: RlvrDiagnostic[] = [];
  const flangeFlatnessErr =
    flangePrimitives.length > 0 ? Math.abs(Math.min(...flangePrimitives.map((p) => p.aabb.minX))) : 1.0;
  const boltPosErr =
    posBoltHole && negBoltHole
      ? Math.max(Math.abs(posBoltHole.center.y - boltSpanMm / 2), Math.abs(negBoltHole.center.y + boltSpanMm / 2))
      : 1.0;
  const bossPerpErr =
    bossSolid && bossBore
      ? Math.max(
          Math.hypot(bossSolid.center.x - sensorOffsetMm, bossSolid.center.y),
          Math.hypot(bossBore.center.x - sensorOffsetMm, bossBore.center.y),
        )
      : 1.0;

  // Build 3D GD&T tolerance stack ConstrainedZonotope:
  //   dim 0 = Datum A flange flatness error (spec +/- datumAFlatnessMm = 0.05 mm)
  //   dim 1 = Datum B/C bolt true-position error (spec +/- boltTruePositionMm = 0.15 mm)
  //   dim 2 = Sensor boss perpendicularity/coaxiality error (spec +/- bossPerpendicularityMm = 0.10 mm)
  const gdtZonotope = new ConstrainedZonotope(
    [flangeFlatnessErr, boltPosErr, bossPerpErr],
    [
      [0.02, 0.0, 0.0],
      [0.0, 0.06, 0.0],
      [0.0, 0.0, 0.04],
    ],
  );

  // Intersect with GD&T acceptance halfspaces to verify feasibility & full retention
  const constrained = gdtZonotope
    .intersectHalfspace([1, 0, 0], spec.datumAFlatnessMm)
    .intersectHalfspace([-1, 0, 0], spec.datumAFlatnessMm)
    .intersectHalfspace([0, 1, 0], spec.boltTruePositionMm)
    .intersectHalfspace([0, -1, 0], spec.boltTruePositionMm)
    .intersectHalfspace([0, 0, 1], spec.bossPerpendicularityMm)
    .intersectHalfspace([0, 0, -1], spec.bossPerpendicularityMm);

  const rawBounds = gdtZonotope.bounds();
  const tolerances = [spec.datumAFlatnessMm, spec.boltTruePositionMm, spec.bossPerpendicularityMm];
  const labels = ["Datum A flatness", "Datum B/C M4 true-position", "Sensor boss perpendicularity"];

  let minGdtMarginMm = Infinity;
  for (let i = 0; i < 3; i++) {
    const b = rawBounds[i]!;
    const tol = tolerances[i]!;
    const margin = Math.min(tol - b.hi, b.lo + tol);
    if (margin < minGdtMarginMm) minGdtMarginMm = margin;
    if (margin < 0) {
      g3Diags.push({
        code: "RLVR_CAD_GDT_VIOLATION",
        severity: "error",
        message: `GD&T ConstrainedZonotope retention failed for ${labels[i]}: interval [${b.lo.toFixed(4)}, ${b.hi.toFixed(4)}] mm exceeds +/-${tol.toFixed(2)} mm.`,
      });
    }
  }

  if (!constrained.isFeasible()) {
    g3Diags.push({
      code: "RLVR_CAD_GDT_INFEASIBLE",
      severity: "error",
      message: "GD&T ConstrainedZonotope tolerance stack intersection is empty/infeasible.",
    });
  }

  const g3Passed = g3Diags.length === 0;
  const g3Score = g3Passed ? 1.0 : 0.0;

  const gate3: RlvrGateResult = {
    name: "gate3_gdt",
    passed: g3Passed,
    score: g3Score,
    weight: w3,
    diagnostics: g3Diags,
    metrics: {
      datumAFlatnessErrMm: Number(flangeFlatnessErr.toFixed(4)),
      boltTruePositionErrMm: Number(boltPosErr.toFixed(4)),
      bossPerpendicularityErrMm: Number(bossPerpErr.toFixed(4)),
      minGdtMarginMm: Number(minGdtMarginMm.toFixed(4)),
      zonotopeFeasible: constrained.isFeasible(),
    },
  };

  const totalReward = Number((w0 * gate0.score + w1 * gate1.score + w2 * gate2.score + w3 * gate3.score).toFixed(4));
  const failedGate = !gate3.passed ? "gate3_gdt" : null;
  const passed =
    gate0.passed && gate1.passed && gate2.passed && gate3.passed && totalReward >= env.rlvr.rubric.passThreshold;

  return {
    envName: env.name,
    dialect: "scad",
    seed,
    passed,
    reward: totalReward,
    failedGate,
    rho: Number(keepOutClearanceMm.toFixed(6)),
    minCornerRho: Number(minGdtMarginMm.toFixed(6)),
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
    gates: {
      gate0_antihack: gate0,
      gate1_manifold: gate1,
      gate2_geometry: gate2,
      gate3_gdt: gate3,
    },
    diagnostics: [...g0Diags, ...g1Diags, ...g2Diags, ...g3Diags],
  };
}

export function runScadPublicCheck(publicParams: Record<string, number>, source: string): Record<string, unknown> {
  // Public geometry check ONLY (never exposes hidden KeepOutZone obstacle)
  const cleaned = stripComments(source);
  const substituted = interpolateTemplate(cleaned, publicParams);
  const evalResult = new ScadEvaluator(tokenizeScad(substituted)).evaluateRoot(publicParams);
  const additives = evalResult.primitives.filter((p) => !p.subtractive && !p.degenerate);
  const subtractives = evalResult.primitives.filter((p) => p.subtractive && !p.degenerate);
  const connectedComponents = countConnectedComponents(additives);
  const netVolumeCm3 = estimateNetVolumeCm3(additives, subtractives);
  return {
    ok: evalResult.parseErrors.length === 0 && connectedComponents === 1 && netVolumeCm3 > 0,
    connectedComponents,
    netVolumeCm3: Number(netVolumeCm3.toFixed(4)),
    maxVolumeCm3: publicParams["max_volume_cm3"] ?? null,
    diagnostics: evalResult.parseErrors,
  };
}
