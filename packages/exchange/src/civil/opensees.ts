// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * OpenSees (Open System for Earthquake Engineering Simulation) Tcl Model
 * Parser, Serializer, Structural Validator, Linear Static Solver, and
 * Newmark-beta Seismic Time-History Solver.
 */

import { solveDenseLinear } from "@modelscript/runtime";

export interface OpenSeesNode {
  tag: number;
  coords: number[];
  mass?: number[];
}

export interface OpenSeesFixity {
  nodeTag: number;
  dofs: number[];
}

export interface OpenSeesMaterial {
  type: string;
  tag: number;
  params: number[];
}

export interface OpenSeesGeomTransf {
  type: "Linear" | "PDelta" | "Corotational" | string;
  tag: number;
  vecxz?: [number, number, number];
}

export interface OpenSeesElement {
  type: string;
  tag: number;
  nodes: number[];
  params: number[];
  transfTag?: number;
  materialTag?: number;
  rawArgs?: string[];
}

export interface OpenSeesTimeSeries {
  type: string;
  tag: number;
  args: string[];
}

export interface OpenSeesLoad {
  nodeTag: number;
  forces: number[];
}

export interface OpenSeesSpConstraint {
  nodeTag: number;
  dof: number;
  value: number;
}

export interface OpenSeesPattern {
  type: string;
  tag: number;
  timeSeriesTag: number;
  loads: OpenSeesLoad[];
  spConstraints: OpenSeesSpConstraint[];
}

export interface OpenSeesRecorder {
  type: string;
  args: string[];
}

export interface OpenSeesAnalysisConfig {
  constraints?: string[];
  numberer?: string[];
  system?: string[];
  test?: string[];
  algorithm?: string[];
  integrator?: string[];
  analysis?: string;
  analyzeSteps?: { numIncr: number; dt?: number }[];
}

export interface OpenSeesModel {
  ndm: number;
  ndf: number;
  variables: Record<string, string>;
  nodes: OpenSeesNode[];
  fixes: OpenSeesFixity[];
  materials: OpenSeesMaterial[];
  geomTransfs: OpenSeesGeomTransf[];
  elements: OpenSeesElement[];
  timeSeries: OpenSeesTimeSeries[];
  patterns: OpenSeesPattern[];
  recorders: OpenSeesRecorder[];
  analysis: OpenSeesAnalysisConfig;
}

export interface OpenSeesValidationIssue {
  severity: "error" | "warning";
  code: string;
  message: string;
}

export interface OpenSeesValidationResult {
  valid: boolean;
  issues: OpenSeesValidationIssue[];
}

export interface OpenSeesElementForceResult {
  elementTag: number;
  type: string;
  axialForce: number;
  shearStart?: number;
  momentStart?: number;
  shearEnd?: number;
  momentEnd?: number;
}

export interface OpenSeesStaticResult {
  ndm: number;
  ndf: number;
  displacements: Record<number, number[]>;
  reactions: Record<number, number[]>;
  elementForces: OpenSeesElementForceResult[];
  maxDisplacement: number;
}

export interface OpenSeesTimeHistoryResult {
  times: number[];
  groundAccel: number[];
  nodeDisplacements: Record<number, number[][]>;
  peakDisplacements: Record<number, number[]>;
  steps: number;
  dt: number;
}

// ── Tcl Lexer & Evaluator Helpers ───────────────────────────────────────

function stripTclCommentsAndSplit(source: string): string[] {
  const rawLines = source.replace(/\r\n/g, "\n").split("\n");
  const joined: string[] = [];
  let buffer = "";
  for (const raw of rawLines) {
    const trimmed = raw.trimEnd();
    if (trimmed.endsWith("\\")) {
      buffer += trimmed.slice(0, -1) + " ";
      continue;
    }
    buffer += trimmed;
    joined.push(buffer);
    buffer = "";
  }
  if (buffer.trim().length > 0) joined.push(buffer);

  const commands: string[] = [];
  for (const line of joined) {
    // Strip # comments outside braces/quotes
    let clean = "";
    let inQuotes = false;
    let braceDepth = 0;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i]!;
      if (ch === '"' && line[i - 1] !== "\\") inQuotes = !inQuotes;
      else if (!inQuotes && ch === "{") braceDepth++;
      else if (!inQuotes && ch === "}" && braceDepth > 0) braceDepth--;
      else if (!inQuotes && braceDepth === 0 && ch === "#") break;
      clean += ch;
    }
    // Split on semicolons at braceDepth 0
    let cur = "";
    inQuotes = false;
    braceDepth = 0;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i]!;
      if (ch === '"' && clean[i - 1] !== "\\") inQuotes = !inQuotes;
      else if (!inQuotes && ch === "{") braceDepth++;
      else if (!inQuotes && ch === "}" && braceDepth > 0) braceDepth--;
      if (!inQuotes && braceDepth === 0 && ch === ";") {
        if (cur.trim()) commands.push(cur.trim());
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (cur.trim()) commands.push(cur.trim());
  }
  return commands;
}

function tokenizeTclCommand(cmd: string): string[] {
  const tokens: string[] = [];
  let i = 0;
  while (i < cmd.length) {
    while (i < cmd.length && /\s/.test(cmd[i]!)) i++;
    if (i >= cmd.length) break;
    const ch = cmd[i]!;
    if (ch === "{") {
      let depth = 1;
      let start = i + 1;
      i++;
      while (i < cmd.length && depth > 0) {
        if (cmd[i] === "{") depth++;
        else if (cmd[i] === "}") depth--;
        i++;
      }
      tokens.push(cmd.slice(start, i - 1));
    } else if (ch === '"') {
      let start = i + 1;
      i++;
      while (i < cmd.length && !(cmd[i] === '"' && cmd[i - 1] !== "\\")) i++;
      tokens.push(cmd.slice(start, i));
      i++;
    } else if (ch === "[") {
      let depth = 1;
      const start = i;
      i++;
      while (i < cmd.length && depth > 0) {
        if (cmd[i] === "[") depth++;
        else if (cmd[i] === "]") depth--;
        i++;
      }
      tokens.push(cmd.slice(start, i));
    } else {
      const start = i;
      while (i < cmd.length && !/\s/.test(cmd[i]!)) i++;
      tokens.push(cmd.slice(start, i));
    }
  }
  return tokens;
}

function evalSafeArithmetic(expr: string): number | null {
  let pos = 0;
  const skipWs = () => {
    while (pos < expr.length && /\s/.test(expr[pos]!)) pos++;
  };
  const parseExpr = (): number => {
    let left = parseTerm();
    for (;;) {
      skipWs();
      const ch = expr[pos];
      if (ch === "+" || ch === "-") {
        pos++;
        const right = parseTerm();
        left = ch === "+" ? left + right : left - right;
      } else {
        break;
      }
    }
    return left;
  };
  const parseTerm = (): number => {
    let left = parseUnary();
    for (;;) {
      skipWs();
      const ch = expr[pos];
      if (ch === "*" || ch === "/") {
        pos++;
        const right = parseUnary();
        left = ch === "*" ? left * right : left / right;
      } else {
        break;
      }
    }
    return left;
  };
  const parseUnary = (): number => {
    skipWs();
    if (expr[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (expr[pos] === "-") {
      pos++;
      return -parseUnary();
    }
    return parsePrimary();
  };
  const parsePrimary = (): number => {
    skipWs();
    if (expr[pos] === "(") {
      pos++;
      const val = parseExpr();
      skipWs();
      if (expr[pos] !== ")") return Number.NaN;
      pos++;
      return val;
    }
    const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(expr.slice(pos));
    if (!m) return Number.NaN;
    pos += m[0].length;
    return Number(m[0]);
  };
  const val = parseExpr();
  skipWs();
  return pos === expr.length && Number.isFinite(val) ? val : null;
}

function substituteVars(token: string, vars: Record<string, string>): string {
  // Handle simple [expr ...] expressions
  if (token.startsWith("[expr ") && token.endsWith("]")) {
    const inner = substituteVars(token.slice(6, -1).trim(), vars);
    if (/^[0-9eE.+\-*/()\s]+$/.test(inner)) {
      const val = evalSafeArithmetic(inner);
      if (val !== null) return String(val);
    }
    return inner;
  }
  return token.replace(/\$\{([A-Za-z_]\w*)\}|\$([A-Za-z_]\w*)/g, (_, b: string | undefined, s: string | undefined) => {
    const key = b ?? s ?? "";
    return vars[key] !== undefined ? vars[key]! : `$${key}`;
  });
}

function toNum(token: string, fallback = 0): number {
  const n = Number(token);
  return Number.isFinite(n) ? n : fallback;
}

// ── Parser & Serializer ─────────────────────────────────────────────────

export function parseOpenSeesTcl(source: string): OpenSeesModel {
  const model: OpenSeesModel = {
    ndm: 2,
    ndf: 3,
    variables: {},
    nodes: [],
    fixes: [],
    materials: [],
    geomTransfs: [],
    elements: [],
    timeSeries: [],
    patterns: [],
    recorders: [],
    analysis: {},
  };

  const nodeMap = new Map<number, OpenSeesNode>();
  const commands = stripTclCommentsAndSplit(source);

  const execCommand = (rawTokens: string[], activePattern: OpenSeesPattern | null) => {
    const tokens = rawTokens.map((t, idx) =>
      idx === 0 || (rawTokens[0] === "pattern" && idx === rawTokens.length - 1)
        ? t
        : substituteVars(t, model.variables),
    );
    const head = tokens[0];
    if (!head) return;

    if (head === "set" && tokens.length >= 3) {
      model.variables[tokens[1]!] = substituteVars(tokens[2]!, model.variables);
      return;
    }

    if (head === "model") {
      for (let i = 1; i < tokens.length; i++) {
        if (tokens[i] === "-ndm" && tokens[i + 1]) model.ndm = toNum(tokens[++i]!, 2);
        else if (tokens[i] === "-ndf" && tokens[i + 1]) model.ndf = toNum(tokens[++i]!, 3);
      }
      return;
    }

    if (head === "node" && tokens.length >= 2) {
      const tag = toNum(tokens[1]!);
      const coords: number[] = [];
      let mass: number[] | undefined;
      for (let i = 2; i < tokens.length; i++) {
        if (tokens[i] === "-mass") {
          mass = [];
          for (let j = i + 1; j < tokens.length; j++) mass.push(toNum(tokens[j]!));
          break;
        }
        coords.push(toNum(tokens[i]!));
      }
      const existing = nodeMap.get(tag);
      if (existing) {
        existing.coords = coords;
        if (mass) existing.mass = mass;
      } else {
        const node: OpenSeesNode = { tag, coords, ...(mass ? { mass } : {}) };
        nodeMap.set(tag, node);
        model.nodes.push(node);
      }
      return;
    }

    if (head === "mass" && tokens.length >= 3) {
      const tag = toNum(tokens[1]!);
      const mVals = tokens.slice(2).map((t) => toNum(t));
      const existing = nodeMap.get(tag);
      if (existing) existing.mass = mVals;
      else {
        const node: OpenSeesNode = { tag, coords: [], mass: mVals };
        nodeMap.set(tag, node);
        model.nodes.push(node);
      }
      return;
    }

    if (head === "fix" && tokens.length >= 3) {
      model.fixes.push({
        nodeTag: toNum(tokens[1]!),
        dofs: tokens.slice(2).map((t) => toNum(t)),
      });
      return;
    }

    if (head === "uniaxialMaterial" && tokens.length >= 3) {
      model.materials.push({
        type: tokens[1]!,
        tag: toNum(tokens[2]!),
        params: tokens.slice(3).map((t) => toNum(t)),
      });
      return;
    }

    if (head === "geomTransf" && tokens.length >= 3) {
      const transf: OpenSeesGeomTransf = {
        type: tokens[1]!,
        tag: toNum(tokens[2]!),
      };
      if (tokens.length >= 6) {
        transf.vecxz = [toNum(tokens[3]!), toNum(tokens[4]!), toNum(tokens[5]!)];
      }
      model.geomTransfs.push(transf);
      return;
    }

    if (head === "element" && tokens.length >= 5) {
      const elType = tokens[1]!;
      const tag = toNum(tokens[2]!);
      const nodeI = toNum(tokens[3]!);
      const nodeJ = toNum(tokens[4]!);
      const rest = tokens.slice(5);
      const el: OpenSeesElement = {
        type: elType,
        tag,
        nodes: [nodeI, nodeJ],
        params: [],
        rawArgs: rest,
      };
      if (elType === "truss" || elType === "corotTruss") {
        // element truss $tag $i $j $A $matTag
        el.params = [toNum(rest[0] ?? "1")];
        if (rest[1] !== undefined) el.materialTag = toNum(rest[1]);
      } else if (elType === "elasticBeamColumn") {
        // 2D: $A $E $Iz $transfTag | 3D: $A $E $G $J $Iy $Iz $transfTag
        const numVals = rest.map((t) => toNum(t));
        if (numVals.length >= 4) {
          const tTag = numVals[numVals.length - 1];
          if (tTag !== undefined) el.transfTag = tTag;
          el.params = numVals.slice(0, numVals.length - 1);
        } else {
          el.params = numVals;
        }
      } else if (elType === "dispBeamColumn" || elType === "forceBeamColumn") {
        // $numIntgrPts $secTag $transfTag
        const numVals = rest.map((t) => toNum(t));
        el.params = numVals;
        if (numVals.length >= 3 && numVals[2] !== undefined) el.transfTag = numVals[2];
      } else {
        el.params = rest.filter((t) => Number.isFinite(Number(t))).map((t) => Number(t));
      }
      model.elements.push(el);
      return;
    }

    if (head === "timeSeries" && tokens.length >= 3) {
      model.timeSeries.push({
        type: tokens[1]!,
        tag: toNum(tokens[2]!),
        args: tokens.slice(3),
      });
      return;
    }

    if (head === "pattern" && tokens.length >= 4) {
      const pType = tokens[1]!;
      const pTag = toNum(tokens[2]!);
      const tsTag = toNum(tokens[3]!);
      const pat: OpenSeesPattern = {
        type: pType,
        tag: pTag,
        timeSeriesTag: tsTag,
        loads: [],
        spConstraints: [],
      };
      model.patterns.push(pat);
      const body = tokens[tokens.length - 1];
      if (body && body !== tokens[3]) {
        for (const subCmd of stripTclCommentsAndSplit(body)) {
          execCommand(tokenizeTclCommand(subCmd), pat);
        }
      }
      return;
    }

    if (head === "load" && tokens.length >= 3) {
      const load: OpenSeesLoad = {
        nodeTag: toNum(tokens[1]!),
        forces: tokens.slice(2).map((t) => toNum(t)),
      };
      if (activePattern) {
        activePattern.loads.push(load);
      } else {
        let fallback = model.patterns[model.patterns.length - 1];
        if (!fallback) {
          fallback = { type: "Plain", tag: 1, timeSeriesTag: 1, loads: [], spConstraints: [] };
          model.patterns.push(fallback);
        }
        fallback.loads.push(load);
      }
      return;
    }

    if (head === "sp" && tokens.length >= 4 && activePattern) {
      activePattern.spConstraints.push({
        nodeTag: toNum(tokens[1]!),
        dof: toNum(tokens[2]!),
        value: toNum(tokens[3]!),
      });
      return;
    }

    if (head === "recorder" && tokens.length >= 2) {
      model.recorders.push({ type: tokens[1]!, args: tokens.slice(2) });
      return;
    }

    if (head === "constraints") model.analysis.constraints = tokens.slice(1);
    else if (head === "numberer") model.analysis.numberer = tokens.slice(1);
    else if (head === "system") model.analysis.system = tokens.slice(1);
    else if (head === "test") model.analysis.test = tokens.slice(1);
    else if (head === "algorithm") model.analysis.algorithm = tokens.slice(1);
    else if (head === "integrator") model.analysis.integrator = tokens.slice(1);
    else if (head === "analysis" && tokens[1] !== undefined) model.analysis.analysis = tokens[1];
    else if (head === "analyze" && tokens[1]) {
      model.analysis.analyzeSteps ??= [];
      model.analysis.analyzeSteps.push({
        numIncr: toNum(tokens[1]!),
        ...(tokens[2] ? { dt: toNum(tokens[2]!) } : {}),
      });
    }
  };

  for (const cmd of commands) {
    execCommand(tokenizeTclCommand(cmd), null);
  }

  return model;
}

export function serializeOpenSeesTcl(model: OpenSeesModel): string {
  const lines: string[] = [];
  lines.push(`model BasicBuilder -ndm ${model.ndm} -ndf ${model.ndf}`);
  lines.push("");

  for (const [k, v] of Object.entries(model.variables)) {
    lines.push(`set ${k} ${v}`);
  }
  if (Object.keys(model.variables).length > 0) lines.push("");

  for (const n of model.nodes) {
    const massSuffix = n.mass && n.mass.length > 0 ? ` -mass ${n.mass.join(" ")}` : "";
    lines.push(`node ${n.tag} ${n.coords.join(" ")}${massSuffix}`);
  }
  for (const f of model.fixes) {
    lines.push(`fix ${f.nodeTag} ${f.dofs.join(" ")}`);
  }
  if (model.nodes.length > 0 || model.fixes.length > 0) lines.push("");

  for (const m of model.materials) {
    lines.push(`uniaxialMaterial ${m.type} ${m.tag} ${m.params.join(" ")}`.trimEnd());
  }
  for (const g of model.geomTransfs) {
    const vec = g.vecxz ? ` ${g.vecxz.join(" ")}` : "";
    lines.push(`geomTransf ${g.type} ${g.tag}${vec}`);
  }
  for (const e of model.elements) {
    if (e.type === "truss" || e.type === "corotTruss") {
      lines.push(`element ${e.type} ${e.tag} ${e.nodes.join(" ")} ${e.params[0] ?? 1} ${e.materialTag ?? 1}`);
    } else if (e.type === "elasticBeamColumn") {
      lines.push(`element ${e.type} ${e.tag} ${e.nodes.join(" ")} ${e.params.join(" ")} ${e.transfTag ?? 1}`);
    } else if (e.rawArgs && e.rawArgs.length > 0) {
      lines.push(`element ${e.type} ${e.tag} ${e.nodes.join(" ")} ${e.rawArgs.join(" ")}`);
    } else {
      lines.push(`element ${e.type} ${e.tag} ${e.nodes.join(" ")} ${e.params.join(" ")}`);
    }
  }
  if (model.elements.length > 0) lines.push("");

  for (const ts of model.timeSeries) {
    lines.push(`timeSeries ${ts.type} ${ts.tag}${ts.args.length > 0 ? " " + ts.args.join(" ") : ""}`);
  }
  for (const p of model.patterns) {
    lines.push(`pattern ${p.type} ${p.tag} ${p.timeSeriesTag} {`);
    for (const l of p.loads) {
      lines.push(`  load ${l.nodeTag} ${l.forces.join(" ")}`);
    }
    for (const sp of p.spConstraints) {
      lines.push(`  sp ${sp.nodeTag} ${sp.dof} ${sp.value}`);
    }
    lines.push("}");
  }

  for (const r of model.recorders) {
    lines.push(`recorder ${r.type} ${r.args.join(" ")}`.trimEnd());
  }

  const a = model.analysis;
  if (a.constraints) lines.push(`constraints ${a.constraints.join(" ")}`);
  if (a.numberer) lines.push(`numberer ${a.numberer.join(" ")}`);
  if (a.system) lines.push(`system ${a.system.join(" ")}`);
  if (a.test) lines.push(`test ${a.test.join(" ")}`);
  if (a.algorithm) lines.push(`algorithm ${a.algorithm.join(" ")}`);
  if (a.integrator) lines.push(`integrator ${a.integrator.join(" ")}`);
  if (a.analysis) lines.push(`analysis ${a.analysis}`);
  for (const st of a.analyzeSteps ?? []) {
    lines.push(`analyze ${st.numIncr}${st.dt !== undefined ? ` ${st.dt}` : ""}`);
  }

  return lines.join("\n").trimEnd() + "\n";
}

// ── Validator ───────────────────────────────────────────────────────────

export function validateOpenSeesModel(model: OpenSeesModel): OpenSeesValidationResult {
  const issues: OpenSeesValidationIssue[] = [];
  if (model.ndm !== 1 && model.ndm !== 2 && model.ndm !== 3) {
    issues.push({ severity: "error", code: "OPENSEES_INVALID_NDM", message: `Unsupported ndm=${model.ndm}` });
  }
  if (model.nodes.length === 0) {
    issues.push({ severity: "error", code: "OPENSEES_NO_NODES", message: "Model has no nodes defined." });
  }

  const nodeTags = new Set<number>();
  for (const n of model.nodes) {
    if (nodeTags.has(n.tag)) {
      issues.push({ severity: "error", code: "OPENSEES_DUP_NODE", message: `Duplicate node tag ${n.tag}` });
    }
    nodeTags.add(n.tag);
    if (n.coords.length < model.ndm) {
      issues.push({
        severity: "error",
        code: "OPENSEES_NODE_COORDS",
        message: `Node ${n.tag} has ${n.coords.length} coords, expected ${model.ndm}.`,
      });
    }
  }

  const matTags = new Set(model.materials.map((m) => m.tag));
  const transfTags = new Set(model.geomTransfs.map((g) => g.tag));

  for (const f of model.fixes) {
    if (!nodeTags.has(f.nodeTag)) {
      issues.push({
        severity: "error",
        code: "OPENSEES_FIX_NODE",
        message: `Fix references missing node ${f.nodeTag}`,
      });
    }
  }

  for (const el of model.elements) {
    for (const nt of el.nodes) {
      if (!nodeTags.has(nt)) {
        issues.push({
          severity: "error",
          code: "OPENSEES_ELEM_NODE",
          message: `Element ${el.tag} references missing node ${nt}`,
        });
      }
    }
    if (el.materialTag !== undefined && !matTags.has(el.materialTag)) {
      issues.push({
        severity: "error",
        code: "OPENSEES_ELEM_MAT",
        message: `Element ${el.tag} references missing material ${el.materialTag}`,
      });
    }
    if (el.transfTag !== undefined && !transfTags.has(el.transfTag)) {
      issues.push({
        severity: "error",
        code: "OPENSEES_ELEM_TRANSF",
        message: `Element ${el.tag} references missing geomTransf ${el.transfTag}`,
      });
    }
  }

  if (model.fixes.length === 0 && model.nodes.length > 0) {
    issues.push({
      severity: "warning",
      code: "OPENSEES_UNCONSTRAINED",
      message: "No nodal fixity boundary conditions found; global stiffness may be singular.",
    });
  }

  return { valid: !issues.some((i) => i.severity === "error"), issues };
}

// ── Structural Stiffness Assembly & Solvers ─────────────────────────────

interface AssembledSystem {
  nodeIndex: Map<number, number>;
  totalDofs: number;
  K: Float64Array;
  M: Float64Array;
  F: Float64Array;
  fixed: Uint8Array;
  elementCache: Array<{
    el: OpenSeesElement;
    ke: number[][];
    dofMap: number[];
    E: number;
    A: number;
    Iz: number;
    L: number;
    c: number;
    s: number;
  }>;
}

function assembleOpenSeesSystem(model: OpenSeesModel): AssembledSystem {
  const nNodes = model.nodes.length;
  const ndf = model.ndf;
  const totalDofs = nNodes * ndf;
  const nodeIndex = new Map<number, number>();
  model.nodes.forEach((n, idx) => nodeIndex.set(n.tag, idx));

  const K = new Float64Array(totalDofs * totalDofs);
  const M = new Float64Array(totalDofs);
  const F = new Float64Array(totalDofs);
  const fixed = new Uint8Array(totalDofs);

  const matMap = new Map<number, OpenSeesMaterial>();
  for (const m of model.materials) matMap.set(m.tag, m);

  for (const f of model.fixes) {
    const idx = nodeIndex.get(f.nodeTag);
    if (idx === undefined) continue;
    for (let d = 0; d < Math.min(ndf, f.dofs.length); d++) {
      if (f.dofs[d] !== 0) fixed[idx * ndf + d] = 1;
    }
  }

  for (const n of model.nodes) {
    const idx = nodeIndex.get(n.tag)!;
    if (n.mass) {
      for (let d = 0; d < Math.min(ndf, n.mass.length); d++) {
        M[idx * ndf + d] = Math.max(0, n.mass[d]!);
      }
    }
  }

  for (const p of model.patterns) {
    for (const l of p.loads) {
      const idx = nodeIndex.get(l.nodeTag);
      if (idx === undefined) continue;
      for (let d = 0; d < Math.min(ndf, l.forces.length); d++) {
        F[idx * ndf + d] = (F[idx * ndf + d] ?? 0) + l.forces[d]!;
      }
    }
  }

  const elementCache: AssembledSystem["elementCache"] = [];

  for (const el of model.elements) {
    const idxI = nodeIndex.get(el.nodes[0]!);
    const idxJ = nodeIndex.get(el.nodes[1]!);
    if (idxI === undefined || idxJ === undefined) continue;
    const nodeI = model.nodes[idxI]!;
    const nodeJ = model.nodes[idxJ]!;
    const dx = (nodeJ.coords[0] ?? 0) - (nodeI.coords[0] ?? 0);
    const dy = (nodeJ.coords[1] ?? 0) - (nodeI.coords[1] ?? 0);
    const dz = model.ndm >= 3 ? (nodeJ.coords[2] ?? 0) - (nodeI.coords[2] ?? 0) : 0;
    const L = Math.hypot(dx, dy, dz);
    if (L <= 1e-12) throw new Error(`Zero-length geometry on element ${el.tag}`);

    if (el.type === "truss" || el.type === "corotTruss") {
      const A = el.params[0] ?? 1;
      const mat = el.materialTag !== undefined ? matMap.get(el.materialTag) : undefined;
      const E = mat?.params[0] ?? 200e9;
      const kAxial = (E * A) / L;

      if (model.ndm === 2) {
        const c = dx / L;
        const s = dy / L;
        const ke = [
          [kAxial * c * c, kAxial * c * s, -kAxial * c * c, -kAxial * c * s],
          [kAxial * c * s, kAxial * s * s, -kAxial * c * s, -kAxial * s * s],
          [-kAxial * c * c, -kAxial * c * s, kAxial * c * c, kAxial * c * s],
          [-kAxial * c * s, -kAxial * s * s, kAxial * c * s, kAxial * s * s],
        ];
        const dofMap = [idxI * ndf, idxI * ndf + 1, idxJ * ndf, idxJ * ndf + 1];
        for (let r = 0; r < 4; r++) {
          for (let col = 0; col < 4; col++) {
            const kIdx = dofMap[r]! * totalDofs + dofMap[col]!;
            K[kIdx] = K[kIdx]! + ke[r]![col]!;
          }
        }
        elementCache.push({ el, ke, dofMap, E, A, Iz: 0, L, c, s });
      } else {
        const cx = dx / L;
        const cy = dy / L;
        const cz = dz / L;
        const dir = [cx, cy, cz, -cx, -cy, -cz];
        const ke = Array.from({ length: 6 }, (_, r) =>
          Array.from({ length: 6 }, (_, col) => kAxial * dir[r]! * dir[col]!),
        );
        const dofMap = [idxI * ndf, idxI * ndf + 1, idxI * ndf + 2, idxJ * ndf, idxJ * ndf + 1, idxJ * ndf + 2];
        for (let r = 0; r < 6; r++) {
          for (let col = 0; col < 6; col++) {
            const kIdx = dofMap[r]! * totalDofs + dofMap[col]!;
            K[kIdx] = K[kIdx]! + ke[r]![col]!;
          }
        }
        elementCache.push({ el, ke, dofMap, E, A, Iz: 0, L, c: cx, s: cy });
      }
    } else if (el.type === "elasticBeamColumn" && model.ndm === 2 && ndf >= 3) {
      const A = el.params[0] ?? 1;
      const E = el.params[1] ?? 200e9;
      const Iz = el.params[2] ?? 1e-4;
      const c = dx / L;
      const s = dy / L;
      const k1 = (E * A) / L;
      const k2 = (12 * E * Iz) / (L * L * L);
      const k3 = (6 * E * Iz) / (L * L);
      const k4 = (4 * E * Iz) / L;
      const k5 = (2 * E * Iz) / L;
      const kLocal = [
        [k1, 0, 0, -k1, 0, 0],
        [0, k2, k3, 0, -k2, k3],
        [0, k3, k4, 0, -k3, k5],
        [-k1, 0, 0, k1, 0, 0],
        [0, -k2, -k3, 0, k2, -k3],
        [0, k3, k5, 0, -k3, k4],
      ];
      const T = [
        [c, s, 0, 0, 0, 0],
        [-s, c, 0, 0, 0, 0],
        [0, 0, 1, 0, 0, 0],
        [0, 0, 0, c, s, 0],
        [0, 0, 0, -s, c, 0],
        [0, 0, 0, 0, 0, 1],
      ];
      // ke = T^T * kLocal * T
      const tmp = Array.from({ length: 6 }, () => new Array<number>(6).fill(0));
      for (let i = 0; i < 6; i++) {
        for (let j = 0; j < 6; j++) {
          let sum = 0;
          for (let m = 0; m < 6; m++) sum += kLocal[i]![m]! * T[m]![j]!;
          tmp[i]![j] = sum;
        }
      }
      const ke = Array.from({ length: 6 }, () => new Array<number>(6).fill(0));
      for (let i = 0; i < 6; i++) {
        for (let j = 0; j < 6; j++) {
          let sum = 0;
          for (let m = 0; m < 6; m++) sum += T[m]![i]! * tmp[m]![j]!;
          ke[i]![j] = sum;
        }
      }
      const dofMap = [idxI * ndf, idxI * ndf + 1, idxI * ndf + 2, idxJ * ndf, idxJ * ndf + 1, idxJ * ndf + 2];
      for (let r = 0; r < 6; r++) {
        for (let col = 0; col < 6; col++) {
          const kIdx = dofMap[r]! * totalDofs + dofMap[col]!;
          K[kIdx] = K[kIdx]! + ke[r]![col]!;
        }
      }
      elementCache.push({ el, ke, dofMap, E, A, Iz, L, c, s });
    }
  }

  return { nodeIndex, totalDofs, K, M, F, fixed, elementCache };
}

export function solveOpenSeesStatic(model: OpenSeesModel): OpenSeesStaticResult {
  const sys = assembleOpenSeesSystem(model);
  const freeDofs: number[] = [];
  for (let d = 0; d < sys.totalDofs; d++) {
    if (sys.fixed[d] === 0) freeDofs.push(d);
  }

  const u = new Float64Array(sys.totalDofs);
  if (freeDofs.length > 0) {
    const nf = freeDofs.length;
    const Kff = new Float64Array(nf * nf);
    const Ff = new Float64Array(nf);
    for (let r = 0; r < nf; r++) {
      const dr = freeDofs[r]!;
      Ff[r] = sys.F[dr]!;
      for (let c = 0; c < nf; c++) {
        Kff[r * nf + c] = sys.K[dr * sys.totalDofs + freeDofs[c]!]!;
      }
    }
    const uf = solveDenseLinear(Kff, Ff, nf);
    for (let r = 0; r < nf; r++) {
      u[freeDofs[r]!] = uf[r]!;
    }
  }

  // Compute global reaction vector R = K * u - F
  const R = new Float64Array(sys.totalDofs);
  for (let r = 0; r < sys.totalDofs; r++) {
    let ku = 0;
    for (let c = 0; c < sys.totalDofs; c++) {
      ku += sys.K[r * sys.totalDofs + c]! * u[c]!;
    }
    R[r] = sys.fixed[r] ? ku - sys.F[r]! : 0;
  }

  const displacements: Record<number, number[]> = {};
  const reactions: Record<number, number[]> = {};
  let maxDisplacement = 0;
  for (const n of model.nodes) {
    const idx = sys.nodeIndex.get(n.tag)!;
    const du: number[] = [];
    const dr: number[] = [];
    for (let d = 0; d < model.ndf; d++) {
      const val = u[idx * model.ndf + d]!;
      du.push(val);
      dr.push(R[idx * model.ndf + d]!);
      if (d < model.ndm) maxDisplacement = Math.max(maxDisplacement, Math.abs(val));
    }
    displacements[n.tag] = du;
    reactions[n.tag] = dr;
  }

  const elementForces: OpenSeesElementForceResult[] = [];
  for (const item of sys.elementCache) {
    const { el, E, A, Iz, L, c, s, dofMap } = item;
    if (el.type === "truss" || el.type === "corotTruss") {
      if (model.ndm === 2) {
        const uI = u[dofMap[0]!]!;
        const vI = u[dofMap[1]!]!;
        const uJ = u[dofMap[2]!]!;
        const vJ = u[dofMap[3]!]!;
        const delta = (uJ - uI) * c + (vJ - vI) * s;
        elementForces.push({ elementTag: el.tag, type: el.type, axialForce: ((E * A) / L) * delta });
      } else {
        const nI = model.nodes[sys.nodeIndex.get(el.nodes[0]!)!]!;
        const nJ = model.nodes[sys.nodeIndex.get(el.nodes[1]!)!]!;
        const cx = ((nJ.coords[0] ?? 0) - (nI.coords[0] ?? 0)) / L;
        const cy = ((nJ.coords[1] ?? 0) - (nI.coords[1] ?? 0)) / L;
        const cz = ((nJ.coords[2] ?? 0) - (nI.coords[2] ?? 0)) / L;
        const delta =
          (u[dofMap[3]!]! - u[dofMap[0]!]!) * cx +
          (u[dofMap[4]!]! - u[dofMap[1]!]!) * cy +
          (u[dofMap[5]!]! - u[dofMap[2]!]!) * cz;
        elementForces.push({ elementTag: el.tag, type: el.type, axialForce: ((E * A) / L) * delta });
      }
    } else if (el.type === "elasticBeamColumn" && model.ndm === 2) {
      const ug = dofMap.map((d) => u[d]!);
      const u1 = c * ug[0]! + s * ug[1]!;
      const v1 = -s * ug[0]! + c * ug[1]!;
      const t1 = ug[2]!;
      const u2 = c * ug[3]! + s * ug[4]!;
      const v2 = -s * ug[3]! + c * ug[4]!;
      const t2 = ug[5]!;
      const k1 = (E * A) / L;
      const k2 = (12 * E * Iz) / (L * L * L);
      const k3 = (6 * E * Iz) / (L * L);
      const k4 = (4 * E * Iz) / L;
      const k5 = (2 * E * Iz) / L;
      const axialForce = k1 * (u2 - u1);
      const shearStart = k2 * (v1 - v2) + k3 * (t1 + t2);
      const momentStart = k3 * (v1 - v2) + k4 * t1 + k5 * t2;
      const shearEnd = -shearStart;
      const momentEnd = k3 * (v1 - v2) + k5 * t1 + k4 * t2;
      elementForces.push({
        elementTag: el.tag,
        type: el.type,
        axialForce,
        shearStart,
        momentStart,
        shearEnd,
        momentEnd,
      });
    }
  }

  return { ndm: model.ndm, ndf: model.ndf, displacements, reactions, elementForces, maxDisplacement };
}

/**
 * Newmark-beta time-history dynamic solver under base excitation along DOF 0 (X).
 */
export function solveOpenSeesTimeHistory(
  model: OpenSeesModel,
  groundAccel: readonly number[],
  dt: number,
  opts?: { rayleighAlpha?: number; rayleighBeta?: number; beta?: number; gamma?: number },
): OpenSeesTimeHistoryResult {
  if (dt <= 0) throw new Error("Time step dt must be positive.");
  const sys = assembleOpenSeesSystem(model);
  const beta = opts?.beta ?? 0.25;
  const gamma = opts?.gamma ?? 0.5;
  const alphaR = opts?.rayleighAlpha ?? 0;
  const betaR = opts?.rayleighBeta ?? 0;

  const freeDofs: number[] = [];
  for (let d = 0; d < sys.totalDofs; d++) {
    if (sys.fixed[d] === 0) freeDofs.push(d);
  }
  const nf = freeDofs.length;
  const steps = groundAccel.length;
  const times = Array.from({ length: steps }, (_, i) => i * dt);

  const nodeDisplacements: Record<number, number[][]> = {};
  const peakDisplacements: Record<number, number[]> = {};
  for (const n of model.nodes) {
    nodeDisplacements[n.tag] = [];
    peakDisplacements[n.tag] = new Array<number>(model.ndf).fill(0);
  }

  if (nf === 0 || steps === 0) {
    return { times, groundAccel: [...groundAccel], nodeDisplacements, peakDisplacements, steps, dt };
  }

  const Mff = new Float64Array(nf);
  const Kff = new Float64Array(nf * nf);
  const Cff = new Float64Array(nf * nf);
  const Keff = new Float64Array(nf * nf);
  const influenceX = new Float64Array(nf);

  const a0 = 1 / (beta * dt * dt);
  const a1 = gamma / (beta * dt);
  const a2 = 1 / (beta * dt);
  const a3 = 1 / (2 * beta) - 1;
  const a4 = gamma / beta - 1;
  const a5 = (dt / 2) * (gamma / beta - 2);

  for (let r = 0; r < nf; r++) {
    const dr = freeDofs[r]!;
    const mVal = Math.max(1e-9, sys.M[dr]!);
    Mff[r] = mVal;
    if (dr % model.ndf === 0) influenceX[r] = 1;
    for (let c = 0; c < nf; c++) {
      const dc = freeDofs[c]!;
      const kVal = sys.K[dr * sys.totalDofs + dc]!;
      Kff[r * nf + c] = kVal;
      const cVal = (r === c ? alphaR * mVal : 0) + betaR * kVal;
      Cff[r * nf + c] = cVal;
      Keff[r * nf + c] = kVal + a0 * mVal * (r === c ? 1 : 0) + a1 * cVal;
    }
  }

  let u = new Float64Array(nf);
  let v = new Float64Array(nf);
  let a = new Float64Array(nf);

  const recordStep = () => {
    for (const n of model.nodes) {
      const idx = sys.nodeIndex.get(n.tag)!;
      const vec = new Array<number>(model.ndf).fill(0);
      for (let r = 0; r < nf; r++) {
        const d = freeDofs[r]!;
        if (Math.floor(d / model.ndf) === idx) {
          const localDof = d % model.ndf;
          vec[localDof] = u[r]!;
          peakDisplacements[n.tag]![localDof] = Math.max(peakDisplacements[n.tag]![localDof]!, Math.abs(u[r]!));
        }
      }
      nodeDisplacements[n.tag]!.push(vec);
    }
  };

  // Initial acceleration at t=0
  for (let r = 0; r < nf; r++) {
    a[r] = (-Mff[r]! * influenceX[r]! * groundAccel[0]!) / Mff[r]!;
  }
  recordStep();

  for (let s = 1; s < steps; s++) {
    const ag = groundAccel[s]!;
    const rhs = new Float64Array(nf);
    for (let r = 0; r < nf; r++) {
      const pNext = -Mff[r]! * influenceX[r]! * ag;
      let cvTerm = 0;
      for (let c = 0; c < nf; c++) {
        cvTerm += Cff[r * nf + c]! * (a1 * u[c]! + a4 * v[c]! + a5 * a[c]!);
      }
      rhs[r] = pNext + Mff[r]! * (a0 * u[r]! + a2 * v[r]! + a3 * a[r]!) + cvTerm;
    }
    const uNext = solveDenseLinear(new Float64Array(Keff), rhs, nf);
    const aNext = new Float64Array(nf);
    const vNext = new Float64Array(nf);
    for (let r = 0; r < nf; r++) {
      aNext[r] = a0 * (uNext[r]! - u[r]!) - a2 * v[r]! - a3 * a[r]!;
      vNext[r] = v[r]! + dt * ((1 - gamma) * a[r]! + gamma * aNext[r]!);
    }
    u = new Float64Array(uNext);
    v = vNext;
    a = aNext;
    recordStep();
  }

  return { times, groundAccel: [...groundAccel], nodeDisplacements, peakDisplacements, steps, dt };
}
