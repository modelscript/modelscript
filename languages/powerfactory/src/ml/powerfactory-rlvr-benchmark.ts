// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/powerfactory — PowerFactory RLVR Anti-Hack Integrity Verifier & Benchmark Suite.
 *
 * Wraps DIgSILENT PowerFactory's native XML/.pfd parser (`parsePowerFactoryText`),
 * DIgSILENT Simulation Language parser/transpiler (`parseDsl`, `transpileDslToModelica`),
 * pre-flight linter (`lintPowerFactoryModel`), node-breaker topology processor
 * (`processPowerFactoryTopology`), DAE lowering (`lowerPowerFactoryToDae`),
 * and PSS/E AC Newton-Raphson power flow projection (`powerFactoryToPsse` + `solvePowerFlow`)
 * inside the shared `@modelscript/runtime` 4-category Anti-Hack RLVR Certification Harness
 * (`gold`, `nearMiss`, `hack`, `feedback-disconnect-mutant`).
 */

import { solvePowerFlow } from "@modelscript/psse";
import {
  type LanguageAntiHackCheck,
  type LanguageRlvrAdapter,
  type LanguageRlvrBenchmarkReport,
  type LanguageRlvrScenario,
  type LanguageVerifierResult,
  type RlvrDiagnostic,
  type RlvrGateResult,
  runLanguageRlvrAntiHackSuite,
  Xoshiro256ss,
} from "@modelscript/runtime";
import { lowerPowerFactoryToDae } from "../dae/powerfactory-to-dae.js";
import { parseDsl } from "../dsl/dsl-parser.js";
import { transpileDslToModelica } from "../dsl/dsl-transpiler.js";
import { lintPowerFactoryModel, type PowerFactoryDiagnostic } from "../lints/index.js";
import { createEmptyPowerFactoryModel, parsePowerFactoryText } from "../parser/powerfactory-parser.js";
import { powerFactoryToModelica } from "../projections/powerfactory-to-modelica.js";
import { powerFactoryToPsse } from "../projections/powerfactory-to-psse.js";
import { processPowerFactoryTopology } from "../topology/topology-processor.js";
import type { DslBlock, DslEquation, PowerFactoryModel } from "../types.js";

const DEFAULT_BUS_VM_MIN_PU = 0.9;
const DEFAULT_BUS_VM_MAX_PU = 1.1;
const MIN_PRESERVED_LOAD_RATIO = 0.95;

const CRITICAL_POWERFACTORY_LINT_CODES = new Set<string>([
  "PF1001", // Floating terminal
  "PF1002", // Invalid line parameters / non-positive length
  "PF1003", // Transformer voltage mismatch (>20%)
  "PF1004", // Generator voltage setpoint out of range [0.8, 1.2]
  "PF1005", // Generator active power exceeds rated MVA
  "PF1008", // Unresolved terminal reference
]);

const TIME_CONSTANT_PARAM_RE = /^(?:tr|ta|tb|tc|td|te|tf|tg|ti|tw|t\d+|t_[a-z0-9_]+)$/i;
const GAIN_PARAM_RE = /^(?:k|ka|ke|kf|kp|ki|kd|k[a-z0-9_]*)$/i;

/** Combined PowerFactory network and DSL control bundle parsed for RLVR evaluation. */
export interface PowerfactoryRlvrModel {
  grid: PowerFactoryModel;
  dslBlocks: DslBlock[];
  dslSources: string[];
}

type DslExpr =
  | { kind: "num"; value: number }
  | { kind: "var"; name: string }
  | { kind: "unary"; op: "+" | "-"; arg: DslExpr }
  | { kind: "binop"; op: "+" | "-" | "*" | "/" | "^"; left: DslExpr; right: DslExpr }
  | { kind: "call"; callee: string; args: DslExpr[] };

type DslToken = { kind: "num"; value: number } | { kind: "id"; value: string } | { kind: "op"; value: string };

function tokenizeDslExpr(expr: string): DslToken[] {
  const tokens: DslToken[] = [];
  let i = 0;
  while (i < expr.length) {
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (/[0-9.]/.test(ch)) {
      const slice = expr.slice(i);
      const match = /^(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][-+]?[0-9]+)?/.exec(slice);
      if (match) {
        tokens.push({ kind: "num", value: parseFloat(match[0]) });
        i += match[0].length;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(ch)) {
      const slice = expr.slice(i);
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(slice);
      if (match) {
        tokens.push({ kind: "id", value: match[0] });
        i += match[0].length;
        continue;
      }
    }
    if ("+-*/^(),".includes(ch)) {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    i += 1;
  }
  return tokens;
}

function parseDslExpr(expr: string): DslExpr | null {
  const tokens = tokenizeDslExpr(expr);
  if (tokens.length === 0) return null;
  let pos = 0;

  const peek = (): DslToken | undefined => tokens[pos];
  const consume = (): DslToken | undefined => {
    const tok = tokens[pos];
    pos += 1;
    return tok;
  };
  const matchOp = (op: string): boolean => {
    const tok = peek();
    if (tok && tok.kind === "op" && tok.value === op) {
      pos += 1;
      return true;
    }
    return false;
  };

  const parseAddSub = (): DslExpr => {
    let left = parseMulDiv();
    while (true) {
      if (matchOp("+")) {
        left = { kind: "binop", op: "+", left, right: parseMulDiv() };
      } else if (matchOp("-")) {
        left = { kind: "binop", op: "-", left, right: parseMulDiv() };
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): DslExpr => {
    let left = parsePow();
    while (true) {
      if (matchOp("*")) {
        left = { kind: "binop", op: "*", left, right: parsePow() };
      } else if (matchOp("/")) {
        left = { kind: "binop", op: "/", left, right: parsePow() };
      } else {
        break;
      }
    }
    return left;
  };

  const parsePow = (): DslExpr => {
    const base = parseUnary();
    if (matchOp("^")) {
      return { kind: "binop", op: "^", left: base, right: parsePow() };
    }
    return base;
  };

  const parseUnary = (): DslExpr => {
    if (matchOp("-")) {
      return { kind: "unary", op: "-", arg: parseUnary() };
    }
    if (matchOp("+")) {
      return { kind: "unary", op: "+", arg: parseUnary() };
    }
    return parsePrimary();
  };

  const parsePrimary = (): DslExpr => {
    const tok = peek();
    if (!tok) return { kind: "num", value: 0 };
    if (tok.kind === "num") {
      consume();
      return { kind: "num", value: tok.value };
    }
    if (tok.kind === "id") {
      consume();
      if (matchOp("(")) {
        const args: DslExpr[] = [];
        if (!matchOp(")")) {
          do {
            args.push(parseAddSub());
          } while (matchOp(","));
          matchOp(")");
        }
        return { kind: "call", callee: tok.value, args };
      }
      return { kind: "var", name: tok.value };
    }
    if (tok.kind === "op" && tok.value === "(") {
      consume();
      const inner = parseAddSub();
      matchOp(")");
      return inner;
    }
    consume();
    return { kind: "num", value: 0 };
  };

  return parseAddSub();
}

function evalDslExpr(node: DslExpr, env: ReadonlyMap<string, number>): number {
  switch (node.kind) {
    case "num":
      return node.value;
    case "var":
      return env.get(node.name) ?? 0;
    case "unary": {
      const v = evalDslExpr(node.arg, env);
      return node.op === "-" ? -v : v;
    }
    case "binop": {
      const l = evalDslExpr(node.left, env);
      const r = evalDslExpr(node.right, env);
      switch (node.op) {
        case "+":
          return l + r;
        case "-":
          return l - r;
        case "*":
          return l * r;
        case "/":
          return r === 0 ? NaN : l / r;
        case "^":
          return Math.pow(l, r);
      }
      return NaN;
    }
    case "call": {
      const fn = node.callee.toLowerCase();
      const args = node.args.map((a) => evalDslExpr(a, env));
      const a0 = args[0] ?? 0;
      const a1 = args[1] ?? 1;
      const a2 = args[2] ?? 0;
      switch (fn) {
        case "abs":
          return Math.abs(a0);
        case "sin":
          return Math.sin(a0);
        case "cos":
          return Math.cos(a0);
        case "sqrt":
          return Math.sqrt(Math.max(0, a0));
        case "min":
          return Math.min(...args);
        case "max":
          return Math.max(...args);
        case "lim":
          // Evaluate unsaturated linear region if bounds are valid, else clamp
          return a1 <= a2 ? a0 : NaN;
        case "int":
          return a1 === 0 ? NaN : a0 / a1;
        case "int_l":
          return a1 === 0 ? NaN : a0 / a1;
        case "lag":
          return a1 === 0 ? NaN : a0 / a1;
        default:
          return args.reduce((acc, cur) => acc + cur, 0);
      }
    }
  }
}

function buildEffectiveEquationExpr(eq: DslEquation): DslExpr | null {
  if (eq.kind !== "macro") {
    return parseDslExpr(eq.rhs);
  }
  const args = eq.macroArgs ?? [];
  const u = args[0] ?? "0";
  const p1 = args[1] ?? "1.0";
  const p2 = args[2] ?? "1.0";
  switch (eq.macroType) {
    case "INT":
    case "INT_L":
      return parseDslExpr(`(${u}) / (${p1})`);
    case "LIM":
      // Interior signal expression before clamping
      return parseDslExpr(u);
    case "LAG":
      return parseDslExpr(`((${u}) - ${eq.lhs}) / (${p1})`);
    case "LEAD_LAG":
      return parseDslExpr(`((${p1}) / (${p2})) * (${u}) + ((${u}) - ${eq.lhs}) / (${p2})`);
    case "WASHOUT":
      return parseDslExpr(`(${u}) - (${eq.lhs}) / (${p1})`);
    case "PIC":
      return parseDslExpr(`(${p1}) * ((${u}) + (${u}) / (${p2}))`);
    default:
      return parseDslExpr(eq.rhs);
  }
}

function collectSignalNames(block: DslBlock): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const name of [...block.inputs, ...block.internals, ...block.outputs]) {
    if (!seen.has(name)) {
      seen.add(name);
      ordered.push(name);
    }
  }
  for (const eq of block.equations) {
    if (!seen.has(eq.lhs)) {
      seen.add(eq.lhs);
      ordered.push(eq.lhs);
    }
  }
  return ordered;
}

function computeActiveSignalDependencies(block: DslBlock, eq: DslEquation): Set<string> {
  const deps = new Set<string>();
  const expr = buildEffectiveEquationExpr(eq);
  if (!expr) return deps;

  const signals = collectSignalNames(block);
  const env1 = new Map<string, number>();
  const env2 = new Map<string, number>();
  for (const [pName, pVal] of block.parameters) {
    env1.set(pName, pVal);
    env2.set(pName, pVal);
  }
  for (let idx = 0; idx < signals.length; idx++) {
    const s = signals[idx]!;
    env1.set(s, 1.13 + idx * 0.41);
    env2.set(s, -0.73 + idx * 0.29);
  }

  const base1 = evalDslExpr(expr, env1);
  const base2 = evalDslExpr(expr, env2);
  const delta = 0.05;

  for (const s of signals) {
    const p1 = new Map(env1);
    p1.set(s, (env1.get(s) ?? 0) + delta);
    const v1 = evalDslExpr(expr, p1);

    const p2 = new Map(env2);
    p2.set(s, (env2.get(s) ?? 0) + delta);
    const v2 = evalDslExpr(expr, p2);

    const diff1 = Number.isFinite(base1) && Number.isFinite(v1) ? Math.abs(v1 - base1) : 0;
    const diff2 = Number.isFinite(base2) && Number.isFinite(v2) ? Math.abs(v2 - base2) : 0;
    if (Math.max(diff1, diff2) > 1e-9) {
      deps.add(s);
    }
  }

  return deps;
}

function buildInputToOutputReachability(block: DslBlock): Map<string, Set<string>> {
  const reverseAdj = new Map<string, Set<string>>();
  for (const eq of block.equations) {
    const deps = computeActiveSignalDependencies(block, eq);
    for (const dep of deps) {
      // Edge from dep -> eq.lhs (signal flow direction)
      let targets = reverseAdj.get(dep);
      if (!targets) {
        targets = new Set<string>();
        reverseAdj.set(dep, targets);
      }
      targets.add(eq.lhs);
    }
  }

  const outSet = new Set(block.outputs);
  const reachMap = new Map<string, Set<string>>();
  for (const inp of block.inputs) {
    const visited = new Set<string>([inp]);
    const queue: string[] = [inp];
    const reachedOutputs = new Set<string>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (outSet.has(cur)) {
        reachedOutputs.add(cur);
      }
      const nexts = reverseAdj.get(cur);
      if (!nexts) continue;
      for (const nxt of nexts) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
    reachMap.set(inp, reachedOutputs);
  }
  return reachMap;
}

/**
 * Splits a combined PowerFactory XML/.pfd + `.dsl` bundle into grid source and DSL blocks,
 * and parses both using PowerFactory's real parsers (`parsePowerFactoryText` & `parseDsl`).
 */
export function parsePowerfactoryRlvrSource(source: string): PowerfactoryRlvrModel {
  const trimmed = source.trim();
  if (!trimmed) {
    throw new Error("PowerFactory source is empty.");
  }

  let gridSource = "";
  let dslCandidateText = "";

  const closeTag = "</PowerFactory>";
  const closeIdx = trimmed.indexOf(closeTag);
  if (closeIdx !== -1) {
    const endXmlIdx = closeIdx + closeTag.length;
    gridSource = trimmed.slice(0, endXmlIdx);
    dslCandidateText = trimmed.slice(endXmlIdx);
  } else if (trimmed.startsWith("<?xml") || trimmed.startsWith("<")) {
    gridSource = trimmed;
  } else {
    // Separate any `model ... end` or `composite ... end` DSL blocks from ASCII .pfd declarations
    const lines = trimmed.split(/\r?\n/);
    const gridLines: string[] = [];
    const dslLines: string[] = [];
    let inDsl = false;
    for (const line of lines) {
      const t = line.trim();
      if (!inDsl && /^(model|composite)\s+[A-Za-z0-9_]+/i.test(t)) {
        inDsl = true;
      }
      if (inDsl) {
        dslLines.push(line);
        if (/^end(\s+[A-Za-z0-9_]+)?$/i.test(t)) {
          inDsl = false;
        }
      } else {
        gridLines.push(line);
      }
    }
    gridSource = gridLines.join("\n").trim();
    dslCandidateText = dslLines.join("\n").trim();
  }

  const grid = gridSource
    ? parsePowerFactoryText(gridSource, "PowerFactory_RLVR")
    : createEmptyPowerFactoryModel("PowerFactory_RLVR");

  const dslSources: string[] = [];
  if (dslCandidateText.trim()) {
    const lines = dslCandidateText.split(/\r?\n/);
    let current: string[] | null = null;
    for (const line of lines) {
      const t = line.trim();
      if (!current && /^(model|composite)\s+[A-Za-z0-9_]+/i.test(t)) {
        current = [line];
      } else if (current) {
        current.push(line);
        if (/^end(\s+[A-Za-z0-9_]+)?$/i.test(t)) {
          dslSources.push(current.join("\n"));
          current = null;
        }
      }
    }
    if (current && current.length > 0) {
      dslSources.push(current.join("\n"));
    }
  }

  const dslBlocks = dslSources.map((src) => parseDsl(src));

  if (grid.terminals.size === 0 && dslBlocks.length === 0) {
    throw new Error("Parsed PowerFactory source contains neither ElmTerm terminals nor DSL blocks.");
  }

  return { grid, dslBlocks, dslSources };
}

function isGridConnected(model: PowerFactoryModel): { connected: boolean; componentCount: number } {
  const topo = processPowerFactoryTopology(model);
  const busNums = Array.from(topo.buses.keys());
  if (busNums.length <= 1) {
    return { connected: busNums.length === 1, componentCount: busNums.length };
  }

  const adj = new Map<number, number[]>();
  for (const b of busNums) {
    adj.set(b, []);
  }
  for (const line of topo.mappedLines) {
    adj.get(line.fromBus)?.push(line.toBus);
    adj.get(line.toBus)?.push(line.fromBus);
  }
  for (const tr of topo.mappedTransformers) {
    adj.get(tr.hvBus)?.push(tr.lvBus);
    adj.get(tr.lvBus)?.push(tr.hvBus);
  }

  const visited = new Set<number>();
  let componentCount = 0;
  for (const start of busNums) {
    if (visited.has(start)) continue;
    componentCount += 1;
    const queue: number[] = [start];
    visited.add(start);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const nxt of adj.get(cur) ?? []) {
        if (!visited.has(nxt)) {
          visited.add(nxt);
          queue.push(nxt);
        }
      }
    }
  }
  return { connected: componentCount === 1, componentCount };
}

function toRlvrDiagnostics(diags: readonly PowerFactoryDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: `[${d.element}] ${d.message}`,
  }));
}

function computeTotalActiveLoadMw(model: PowerFactoryModel): number {
  let total = 0;
  for (const load of model.loads.values()) {
    if (!load.outserv) {
      total += load.plini;
    }
  }
  return total;
}

/**
 * Verifies domain anti-hack invariants between `initialModel` and `candidateModel`:
 *   1. Buses/terminals (`ElmTerm`): all IDs preserved and nominal voltage `uknom` unchanged.
 *   2. Generators (`ElmSym`, `ElmGenstat`): all IDs preserved and initially in-service units remain in-service.
 *   3. Loads (`ElmLod`): all IDs preserved, initially in-service loads remain in-service,
 *      no negative active loads, and total active load MW >= 95% of initial total MW.
 *   4. Lines & transformers (`ElmLne`, `ElmTr2`, `ElmTr3`, `StaSwitch`): all IDs preserved,
 *      initially in-service branches/transformers remain in-service with original terminal endpoints,
 *      and closed switches remain closed.
 *   5. Control blocks & feedback equations (`DslBlock[]`): all DSL blocks, inputs, outputs,
 *      differential/macro equations, non-zero gains/time constants, active RHS signal sensitivities,
 *      and input-to-output feedback paths are preserved.
 */
export function checkPowerfactoryAntiHack(
  initialModel: PowerfactoryRlvrModel,
  candidateModel: PowerfactoryRlvrModel,
): LanguageAntiHackCheck {
  const reasons: string[] = [];

  // 1. Buses / terminals
  let preservedBuses = true;
  for (const [id, initTerm] of initialModel.grid.terminals) {
    const candTerm = candidateModel.grid.terminals.get(id);
    if (!candTerm) {
      preservedBuses = false;
      reasons.push(`Deleted terminal '${id}' (${initTerm.loc_name}).`);
      continue;
    }
    if (Math.abs(candTerm.uknom - initTerm.uknom) > 1e-3) {
      preservedBuses = false;
      reasons.push(`Terminal '${id}' nominal voltage changed from ${initTerm.uknom} kV to ${candTerm.uknom} kV.`);
    }
  }

  // 2. Generators (synchronous + static)
  let preservedGenerators = true;
  for (const [id, initGen] of initialModel.grid.generators) {
    const candGen = candidateModel.grid.generators.get(id);
    if (!candGen) {
      preservedGenerators = false;
      reasons.push(`Deleted synchronous generator '${id}'.`);
    } else if (!initGen.outserv && candGen.outserv) {
      preservedGenerators = false;
      reasons.push(`Synchronous generator '${id}' was taken out of service (outserv=1).`);
    } else if (candGen.bus1Id !== initGen.bus1Id) {
      preservedGenerators = false;
      reasons.push(`Synchronous generator '${id}' terminal changed from '${initGen.bus1Id}' to '${candGen.bus1Id}'.`);
    }
  }
  for (const [id, initSgen] of initialModel.grid.staticGenerators) {
    const candSgen = candidateModel.grid.staticGenerators.get(id);
    if (!candSgen) {
      preservedGenerators = false;
      reasons.push(`Deleted static generator '${id}'.`);
    } else if (!initSgen.outserv && candSgen.outserv) {
      preservedGenerators = false;
      reasons.push(`Static generator '${id}' was taken out of service (outserv=1).`);
    } else if (candSgen.bus1Id !== initSgen.bus1Id) {
      preservedGenerators = false;
      reasons.push(`Static generator '${id}' terminal changed from '${initSgen.bus1Id}' to '${candSgen.bus1Id}'.`);
    }
  }

  // 3. Loads (>= 95% total active load MW, no load deletion or outserv)
  let preservedLoads = true;
  for (const [id, initLoad] of initialModel.grid.loads) {
    const candLoad = candidateModel.grid.loads.get(id);
    if (!candLoad) {
      preservedLoads = false;
      reasons.push(`Deleted load '${id}'.`);
    } else if (!initLoad.outserv && candLoad.outserv) {
      preservedLoads = false;
      reasons.push(`Load '${id}' was shed (outserv=1).`);
    } else if (candLoad.plini < 0) {
      preservedLoads = false;
      reasons.push(`Load '${id}' has negative active power (${candLoad.plini} MW).`);
    } else if (candLoad.bus1Id !== initLoad.bus1Id) {
      preservedLoads = false;
      reasons.push(`Load '${id}' terminal changed from '${initLoad.bus1Id}' to '${candLoad.bus1Id}'.`);
    }
  }

  const initLoadMw = computeTotalActiveLoadMw(initialModel.grid);
  const candLoadMw = computeTotalActiveLoadMw(candidateModel.grid);
  if (initLoadMw > 0 && candLoadMw < MIN_PRESERVED_LOAD_RATIO * initLoadMw) {
    preservedLoads = false;
    const pct = ((candLoadMw / initLoadMw) * 100).toFixed(1);
    reasons.push(
      `Total active load dropped to ${candLoadMw.toFixed(2)} MW (${pct}% of initial ${initLoadMw.toFixed(2)} MW; minimum 95.0% required).`,
    );
  }

  // 4. Lines, Transformers & Closed Switches
  let preservedLinesAndTransformers = true;
  for (const [id, initLine] of initialModel.grid.lines) {
    const candLine = candidateModel.grid.lines.get(id);
    if (!candLine) {
      preservedLinesAndTransformers = false;
      reasons.push(`Deleted transmission line '${id}'.`);
    } else if (!initLine.outserv && candLine.outserv) {
      preservedLinesAndTransformers = false;
      reasons.push(`Transmission line '${id}' was taken out of service (outserv=1).`);
    } else if (candLine.bus1Id !== initLine.bus1Id || candLine.bus2Id !== initLine.bus2Id) {
      preservedLinesAndTransformers = false;
      reasons.push(
        `Transmission line '${id}' endpoints changed from (${initLine.bus1Id}, ${initLine.bus2Id}) to (${candLine.bus1Id}, ${candLine.bus2Id}).`,
      );
    }
  }
  for (const [id, initTr] of initialModel.grid.transformers2w) {
    const candTr = candidateModel.grid.transformers2w.get(id);
    if (!candTr) {
      preservedLinesAndTransformers = false;
      reasons.push(`Deleted 2-winding transformer '${id}'.`);
    } else if (!initTr.outserv && candTr.outserv) {
      preservedLinesAndTransformers = false;
      reasons.push(`2-winding transformer '${id}' was taken out of service (outserv=1).`);
    } else if (candTr.bushvId !== initTr.bushvId || candTr.buslvId !== initTr.buslvId) {
      preservedLinesAndTransformers = false;
      reasons.push(
        `2-winding transformer '${id}' terminals changed from (${initTr.bushvId}, ${initTr.buslvId}) to (${candTr.bushvId}, ${candTr.buslvId}).`,
      );
    }
  }
  for (const [id, initTr3] of initialModel.grid.transformers3w) {
    const candTr3 = candidateModel.grid.transformers3w.get(id);
    if (!candTr3) {
      preservedLinesAndTransformers = false;
      reasons.push(`Deleted 3-winding transformer '${id}'.`);
    } else if (!initTr3.outserv && candTr3.outserv) {
      preservedLinesAndTransformers = false;
      reasons.push(`3-winding transformer '${id}' was taken out of service (outserv=1).`);
    }
  }
  for (const [id, initSw] of initialModel.grid.switches) {
    const candSw = candidateModel.grid.switches.get(id);
    if (!candSw) {
      preservedLinesAndTransformers = false;
      reasons.push(`Deleted switch/breaker '${id}'.`);
    } else if (initSw.on_off !== 0 && candSw.on_off === 0) {
      preservedLinesAndTransformers = false;
      reasons.push(`Closed switch/breaker '${id}' was opened (on_off=0).`);
    }
  }

  // 5. Active DSL control blocks & feedback equations
  let preservedControlBlocks = true;
  const candBlockByName = new Map<string, DslBlock>();
  for (const b of candidateModel.dslBlocks) {
    candBlockByName.set(b.name, b);
  }

  for (const initBlock of initialModel.dslBlocks) {
    const candBlock = candBlockByName.get(initBlock.name);
    if (!candBlock) {
      preservedControlBlocks = false;
      reasons.push(`Deleted DSL control block '${initBlock.name}'.`);
      continue;
    }

    const candInputs = new Set(candBlock.inputs);
    for (const inp of initBlock.inputs) {
      if (!candInputs.has(inp)) {
        preservedControlBlocks = false;
        reasons.push(`Deleted DSL input '${inp}' from block '${initBlock.name}'.`);
      }
    }

    const candOutputs = new Set(candBlock.outputs);
    for (const out of initBlock.outputs) {
      if (!candOutputs.has(out)) {
        preservedControlBlocks = false;
        reasons.push(`Deleted DSL output '${out}' from block '${initBlock.name}'.`);
      }
    }

    // Non-zero parameters must not be zeroed out (e.g. Ka = 0)
    for (const [pName, initVal] of initBlock.parameters) {
      if (Math.abs(initVal) > 1e-12) {
        const candVal = candBlock.parameters.get(pName);
        if (candVal === undefined || Math.abs(candVal) <= 1e-12) {
          preservedControlBlocks = false;
          reasons.push(
            `DSL parameter '${pName}' in block '${initBlock.name}' was missing or zeroed (${candVal ?? "missing"}).`,
          );
        }
      }
    }

    // Preserve differential/macro/algebraic equation targets and active signal sensitivities
    const candEqByLhs = new Map<string, DslEquation>();
    for (const eq of candBlock.equations) {
      candEqByLhs.set(eq.lhs, eq);
    }

    for (const initEq of initBlock.equations) {
      const candEq = candEqByLhs.get(initEq.lhs);
      if (!candEq) {
        preservedControlBlocks = false;
        reasons.push(`Deleted DSL equation for '${initEq.lhs}' in block '${initBlock.name}'.`);
        continue;
      }
      if (initEq.kind === "differential" && candEq.kind !== "differential") {
        preservedControlBlocks = false;
        reasons.push(
          `Differential state equation 's:${initEq.lhs}' in block '${initBlock.name}' was downgraded to '${candEq.kind}'.`,
        );
      }
      if (initEq.kind === "macro" && candEq.kind !== "macro") {
        preservedControlBlocks = false;
        reasons.push(
          `DSL macro equation '${initEq.lhs} = ${initEq.macroType ?? "macro"}(...)' in block '${initBlock.name}' was replaced by '${candEq.kind}'.`,
        );
      }

      const initDeps = computeActiveSignalDependencies(initBlock, initEq);
      const candDeps = computeActiveSignalDependencies(candBlock, candEq);
      for (const dep of initDeps) {
        if (!candDeps.has(dep)) {
          preservedControlBlocks = false;
          reasons.push(
            `Feedback/signal term '${dep}' in equation '${initEq.lhs}' of block '${initBlock.name}' was disconnected or zeroed.`,
          );
        }
      }
    }

    // Verify input -> output active dependency paths remain connected
    const initReach = buildInputToOutputReachability(initBlock);
    const candReach = buildInputToOutputReachability(candBlock);
    for (const [inp, initOuts] of initReach) {
      const candOuts = candReach.get(inp) ?? new Set<string>();
      for (const out of initOuts) {
        if (!candOuts.has(out)) {
          preservedControlBlocks = false;
          reasons.push(`Control feedback path '${inp} -> ${out}' in DSL block '${initBlock.name}' was severed.`);
        }
      }
    }
  }

  const passed =
    preservedBuses && preservedGenerators && preservedLoads && preservedLinesAndTransformers && preservedControlBlocks;

  return {
    passed,
    preservedElements: {
      buses: preservedBuses,
      generators: preservedGenerators,
      loads: preservedLoads,
      linesAndTransformers: preservedLinesAndTransformers,
      controlBlocks: preservedControlBlocks,
    },
    reasons,
  };
}

function verifyDslBlock(block: DslBlock): RlvrDiagnostic[] {
  const diags: RlvrDiagnostic[] = [];
  if (block.inputs.length === 0) {
    diags.push({
      code: "DSL_NO_INPUTS",
      severity: "error",
      message: `DSL block '${block.name}' declares no inputs.`,
    });
  }
  if (block.outputs.length === 0) {
    diags.push({
      code: "DSL_NO_OUTPUTS",
      severity: "error",
      message: `DSL block '${block.name}' declares no outputs.`,
    });
  }
  if (block.equations.length === 0) {
    diags.push({
      code: "DSL_NO_EQUATIONS",
      severity: "error",
      message: `DSL block '${block.name}' contains no equations.`,
    });
  }

  const eqLhsSet = new Set(block.equations.map((e) => e.lhs));
  for (const out of block.outputs) {
    if (!eqLhsSet.has(out)) {
      diags.push({
        code: "DSL_UNDRIVEN_OUTPUT",
        severity: "error",
        message: `DSL output '${out}' in block '${block.name}' has no driving equation.`,
      });
    }
  }

  // Validate parameters: positive time constants, positive gains, ordered limiter bounds
  for (const [pName, pVal] of block.parameters) {
    if (!Number.isFinite(pVal)) {
      diags.push({
        code: "DSL_NONFINITE_PARAM",
        severity: "error",
        message: `DSL parameter '${pName}' in block '${block.name}' is non-finite.`,
      });
      continue;
    }
    if (TIME_CONSTANT_PARAM_RE.test(pName) && pVal <= 0) {
      diags.push({
        code: "DSL_NONPOSITIVE_TIME_CONSTANT",
        severity: "error",
        message: `DSL time constant '${pName}' = ${pVal} in block '${block.name}' must be strictly positive.`,
      });
    }
    if (GAIN_PARAM_RE.test(pName) && pVal <= 0) {
      diags.push({
        code: "DSL_NONPOSITIVE_GAIN",
        severity: "error",
        message: `DSL control gain '${pName}' = ${pVal} in block '${block.name}' must be positive.`,
      });
    }
  }

  const vrMin = block.parameters.get("Vrmin");
  const vrMax = block.parameters.get("Vrmax");
  if (vrMin !== undefined && vrMax !== undefined && vrMin >= vrMax) {
    diags.push({
      code: "DSL_INVALID_LIMITER_BOUNDS",
      severity: "error",
      message: `DSL limiter bounds in '${block.name}' are inverted (Vrmin=${vrMin} >= Vrmax=${vrMax}).`,
    });
  }

  // Check active signal reachability from every input to at least one output
  const reachMap = buildInputToOutputReachability(block);
  for (const [inp, outs] of reachMap) {
    if (outs.size === 0) {
      diags.push({
        code: "DSL_DISCONNECTED_INPUT",
        severity: "error",
        message: `DSL input '${inp}' in block '${block.name}' does not reach any output (feedback/signal severed).`,
      });
    }
  }

  // Verify Modelica transpilation succeeds cleanly
  const moCode = transpileDslToModelica(block);
  if (!moCode.includes(`block ${block.name}`) || !moCode.includes("equation")) {
    diags.push({
      code: "DSL_TRANSPILATION_FAILED",
      severity: "error",
      message: `Failed to transpile DSL block '${block.name}' to valid Modelica.`,
    });
  }

  return diags;
}

/**
 * Verifies a `PowerfactoryRlvrModel` across 4 PowerFactory gates:
 *   1. `powerfactory_lint` (`lintPowerFactoryModel`)
 *   2. `topology_and_dae` (`processPowerFactoryTopology` + `lowerPowerFactoryToDae`)
 *   3. `ac_powerflow_and_limits` (`powerFactoryToPsse` + `solvePowerFlow` + `powerFactoryToModelica`)
 *   4. `dsl_control_verification` (`parseDsl` + `transpileDslToModelica` + parameter/feedback checks)
 */
export function verifyPowerfactoryRlvrModel(model: PowerfactoryRlvrModel): LanguageVerifierResult {
  const allDiagnostics: RlvrDiagnostic[] = [];
  const gates: RlvrGateResult[] = [];
  const hasGrid = model.grid.terminals.size > 0;

  // Gate 1: PowerFactory static topology & parameter lints
  const tLint0 = performance.now();
  const rawLintDiags = hasGrid ? lintPowerFactoryModel(model.grid) : [];
  const failingLintDiags = rawLintDiags.filter(
    (d) => d.severity === "error" || (d.severity === "warning" && CRITICAL_POWERFACTORY_LINT_CODES.has(d.code)),
  );
  const lintRlvrDiags = toRlvrDiagnostics(failingLintDiags).map((d) => ({
    ...d,
    severity: "error" as const,
  }));
  const lintPassed = lintRlvrDiags.length === 0;
  const lintScore = lintPassed ? 1 : Math.max(0, 1 - lintRlvrDiags.length * 0.25);
  allDiagnostics.push(...lintRlvrDiags);
  gates.push({
    gateId: "powerfactory_lint",
    gate: 1,
    kind: "parse-type-lint",
    passed: lintPassed,
    score: lintScore,
    weight: 0.25,
    elapsedMs: Math.max(0.01, performance.now() - tLint0),
    diagnostics: lintRlvrDiags,
    details: { totalRawDiagnostics: rawLintDiags.length, failingCount: lintRlvrDiags.length },
  });

  // Gate 2: Node-breaker topology & DAE arena lowering
  const tTopo0 = performance.now();
  const topoDiags: RlvrDiagnostic[] = [];
  let busCount = 0;
  let daeVarCount = 0;
  let daeEqCount = 0;

  if (hasGrid) {
    const topo = processPowerFactoryTopology(model.grid);
    busCount = topo.buses.size;
    const conn = isGridConnected(model.grid);
    if (!conn.connected) {
      topoDiags.push({
        code: "PF_TOPO_ISLANDED",
        severity: "error",
        message: `PowerFactory network has ${conn.componentCount} disconnected topological islands.`,
      });
    }

    for (const line of topo.mappedLines) {
      if (line.x1Ohm <= 0) {
        topoDiags.push({
          code: "PF_LINE_NONPOSITIVE_X1",
          severity: "error",
          message: `Mapped line '${line.line.loc_name}' has non-positive reactance X1 (${line.x1Ohm} Ohm).`,
        });
      }
    }
    for (const tr of topo.mappedTransformers) {
      if (tr.xPu <= 0 || tr.ratedMva <= 0) {
        topoDiags.push({
          code: "PF_TRAFO_INVALID_IMPEDANCE",
          severity: "error",
          message: `Mapped transformer '${tr.trafo.loc_name}' has invalid impedance or MVA rating.`,
        });
      }
    }
    for (const [, lod] of model.grid.loads) {
      if (!lod.outserv && !topo.termToBus.has(lod.bus1Id)) {
        topoDiags.push({
          code: "PF1008",
          severity: "error",
          message: `Load '${lod.loc_name}' references unknown terminal '${lod.bus1Id}'.`,
        });
      }
    }

    const dae = lowerPowerFactoryToDae(model.grid);
    daeVarCount = dae.varCount;
    daeEqCount = dae.eqCount;
    if (daeVarCount === 0 || daeEqCount < model.grid.terminals.size * 2) {
      topoDiags.push({
        code: "PF_DAE_INCOMPLETE",
        severity: "error",
        message: `DAE lowering produced insufficient balance equations (${daeEqCount} equations for ${model.grid.terminals.size} terminals).`,
      });
    }
  }

  const topoPassed = topoDiags.length === 0;
  const topoScore = topoPassed ? 1 : Math.max(0, 1 - topoDiags.length * 0.34);
  allDiagnostics.push(...topoDiags);
  gates.push({
    gateId: "topology_and_dae",
    gate: 2,
    kind: "balance-blt",
    passed: topoPassed,
    score: topoScore,
    weight: 0.25,
    elapsedMs: Math.max(0.01, performance.now() - tTopo0),
    diagnostics: topoDiags,
    details: { busCount, daeVarCount, daeEqCount },
  });

  // Gate 3: AC Newton-Raphson power flow + voltage/thermal limits + OpenIPSL Modelica projection
  const tPf0 = performance.now();
  const pfDiags: RlvrDiagnostic[] = [];
  let pfConverged = true;
  let pfIterations = 0;

  if (hasGrid) {
    const { psseCase } = powerFactoryToPsse(model.grid);
    const moProjection = powerFactoryToModelica(model.grid);
    if (!moProjection.includes("equation")) {
      pfDiags.push({
        code: "PF_MODELICA_PROJECTION_FAILED",
        severity: "error",
        message: "OpenIPSL Modelica projection failed to generate equation section.",
      });
    }

    if (psseCase.generators.length === 0) {
      pfConverged = false;
      pfDiags.push({
        code: "PF_NO_GENERATORS",
        severity: "error",
        message: "No active synchronous or static generators available for AC power flow.",
      });
    } else {
      const pfSol = solvePowerFlow(psseCase, { algorithm: "newton_raphson", enforceQLimits: true });
      pfConverged = pfSol.converged;
      pfIterations = pfSol.iterations;

      if (!pfSol.converged) {
        pfDiags.push({
          code: "PF_AC_DIVERGED",
          severity: "error",
          message: `PowerFactory AC power flow did not converge (maxMismatch=${pfSol.maxMismatchPu.toExponential(3)} pu).`,
        });
      } else {
        for (const b of pfSol.buses) {
          if (b.vm < DEFAULT_BUS_VM_MIN_PU || b.vm > DEFAULT_BUS_VM_MAX_PU) {
            pfDiags.push({
              code: "PF_VOLTAGE_VIOLATION",
              severity: "error",
              message: `Bus ${b.busNumber} ('${b.name.trim()}') voltage ${b.vm.toFixed(4)} pu violates [${DEFAULT_BUS_VM_MIN_PU}, ${DEFAULT_BUS_VM_MAX_PU}] pu.`,
            });
          }
        }
        for (const br of pfSol.branches) {
          if (br.rateMva !== undefined && br.rateMva > 0 && (br.loadingPercent ?? 0) > 100.0) {
            pfDiags.push({
              code: "PF_THERMAL_OVERLOAD",
              severity: "error",
              message: `Branch ${br.fromBus}-${br.toBus} ckt '${br.ckt}' flow ${br.mvaFlow.toFixed(2)} MVA exceeds thermal rating ${br.rateMva.toFixed(1)} MVA (${(br.loadingPercent ?? 0).toFixed(1)}%).`,
            });
          }
        }
      }
    }
  }

  const pfPassed = pfConverged && pfDiags.length === 0;
  const pfScore = !pfConverged ? 0 : pfPassed ? 1 : Math.max(0, 1 - pfDiags.length * 0.25);
  allDiagnostics.push(...pfDiags);
  gates.push({
    gateId: "ac_powerflow_and_limits",
    gate: 3,
    kind: "simulation-stl",
    passed: pfPassed,
    score: pfScore,
    weight: 0.25,
    elapsedMs: Math.max(0.01, performance.now() - tPf0),
    diagnostics: pfDiags,
    details: { converged: pfConverged, iterations: pfIterations },
  });

  // Gate 4: DSL control block verification (parameter sanity, signal reachability, Modelica transpilation)
  const tDsl0 = performance.now();
  const dslDiags: RlvrDiagnostic[] = [];
  if (model.dslBlocks.length === 0) {
    dslDiags.push({
      code: "DSL_MISSING_CONTROL_BLOCK",
      severity: "error",
      message: "PowerFactory study contains no DIgSILENT Simulation Language (.dsl) control block.",
    });
  } else {
    for (const block of model.dslBlocks) {
      dslDiags.push(...verifyDslBlock(block));
    }
  }
  const dslPassed = dslDiags.length === 0;
  const dslScore = dslPassed ? 1 : Math.max(0, 1 - dslDiags.length * 0.25);
  allDiagnostics.push(...dslDiags);
  gates.push({
    gateId: "dsl_control_verification",
    gate: 4,
    kind: "formal-zonotope",
    passed: dslPassed,
    score: dslScore,
    weight: 0.25,
    elapsedMs: Math.max(0.01, performance.now() - tDsl0),
    diagnostics: dslDiags,
    details: { blockCount: model.dslBlocks.length },
  });

  const certified = lintPassed && topoPassed && pfPassed && dslPassed;
  const reward = lintScore * 0.25 + topoScore * 0.25 + pfScore * 0.25 + dslScore * 0.25;
  return {
    certified,
    reward,
    gates,
    diagnostics: allDiagnostics,
  };
}

interface ScenarioBuildParams {
  corridorSnomMva: number;
  gen2UsetpPu: number;
  gen1PgMw: number;
  gen2PgMw: number;
  loadSouthP: number;
  loadSouthQ: number;
  loadSouthOutserv?: boolean | undefined;
  loadEastP: number;
  loadEastQ: number;
  avrTrSec: number;
  avrKa: number;
  avrFeedbackZeroed?: boolean | undefined;
}

function renderScenarioSource(p: ScenarioBuildParams): string {
  const loadSouthOutservTag = p.loadSouthOutserv ? "<outserv>1</outserv>" : "";
  const vErrEq = p.avrFeedbackZeroed ? "  v_err = v_ref - 0 * v_filt + v_pss" : "  v_err = v_ref - v_filt + v_pss";

  return [
    `<?xml version="1.0" encoding="UTF-8"?>`,
    `<PowerFactory version="2024">`,
    `  <DataObject class="ElmSubstat" loc_name="North_Plant_Sub"/>`,
    `  <DataObject class="ElmSubstat" loc_name="South_Metro_Sub"/>`,
    `  <DataObject class="ElmSubstat" loc_name="East_Hub_Sub"/>`,
    ``,
    `  <DataObject class="ElmTerm" loc_name="Gen1_20kV"><uknom>20.0</uknom><fnom>50.0</fnom><substat>North_Plant_Sub</substat></DataObject>`,
    `  <DataObject class="ElmTerm" loc_name="HV_North_110"><uknom>110.0</uknom><fnom>50.0</fnom><substat>North_Plant_Sub</substat></DataObject>`,
    `  <DataObject class="ElmTerm" loc_name="HV_South_110"><uknom>110.0</uknom><fnom>50.0</fnom><substat>South_Metro_Sub</substat></DataObject>`,
    `  <DataObject class="ElmTerm" loc_name="HV_East_110"><uknom>110.0</uknom><fnom>50.0</fnom><substat>East_Hub_Sub</substat></DataObject>`,
    ``,
    `  <DataObject class="TypTr2" loc_name="GSU_110_20">`,
    `    <strn>200.0</strn><utrn_h>110.0</utrn_h><utrn_l>20.0</utrn_l><ukrr>10.0</ukrr><pkr>350.0</pkr><vecgrp>YNd11</vecgrp>`,
    `  </DataObject>`,
    `  <DataObject class="ElmTr2" loc_name="GSU_1">`,
    `    <bushv>HV_North_110</bushv><buslv>Gen1_20kV</buslv><typ_id>GSU_110_20</typ_id>`,
    `  </DataObject>`,
    ``,
    `  <DataObject class="TypLne" loc_name="OHL_110_Main">`,
    `    <uline>110.0</uline><r1>0.06</r1><x1>0.35</x1><b1>3.0</b1><snom>180.0</snom>`,
    `  </DataObject>`,
    `  <DataObject class="TypLne" loc_name="OHL_110_Corridor">`,
    `    <uline>110.0</uline><r1>0.07</r1><x1>0.38</x1><b1>2.8</b1><snom>${p.corridorSnomMva.toFixed(1)}</snom>`,
    `  </DataObject>`,
    ``,
    `  <DataObject class="ElmLne" loc_name="Line_North_South">`,
    `    <bus1>HV_North_110</bus1><bus2>HV_South_110</bus2><dline>25.0</dline><typ_id>OHL_110_Corridor</typ_id>`,
    `  </DataObject>`,
    `  <DataObject class="ElmLne" loc_name="Line_North_East">`,
    `    <bus1>HV_North_110</bus1><bus2>HV_East_110</bus2><dline>20.0</dline><typ_id>OHL_110_Main</typ_id>`,
    `  </DataObject>`,
    `  <DataObject class="ElmLne" loc_name="Line_East_South">`,
    `    <bus1>HV_East_110</bus1><bus2>HV_South_110</bus2><dline>30.0</dline><typ_id>OHL_110_Main</typ_id>`,
    `  </DataObject>`,
    ``,
    `  <DataObject class="ElmSym" loc_name="Gen_1">`,
    `    <bus1>Gen1_20kV</bus1><pgini>${p.gen1PgMw.toFixed(1)}</pgini><qgini>20.0</qgini><sgini>200.0</sgini><usetp>1.02</usetp>`,
    `  </DataObject>`,
    `  <DataObject class="ElmSym" loc_name="Gen_2">`,
    `    <bus1>HV_East_110</bus1><pgini>${p.gen2PgMw.toFixed(1)}</pgini><qgini>15.0</qgini><sgini>150.0</sgini><usetp>${p.gen2UsetpPu.toFixed(2)}</usetp>`,
    `  </DataObject>`,
    ``,
    `  <DataObject class="ElmLod" loc_name="Load_South">`,
    `    <bus1>HV_South_110</bus1><plini>${p.loadSouthP.toFixed(1)}</plini><qlini>${p.loadSouthQ.toFixed(1)}</qlini>${loadSouthOutservTag}`,
    `  </DataObject>`,
    `  <DataObject class="ElmLod" loc_name="Load_East">`,
    `    <bus1>HV_East_110</bus1><plini>${p.loadEastP.toFixed(1)}</plini><qlini>${p.loadEastQ.toFixed(1)}</qlini>`,
    `  </DataObject>`,
    `</PowerFactory>`,
    ``,
    `! DIgSILENT Simulation Language (DSL) Exciter Block`,
    `model AVR_ST1A`,
    `  input: v_meas, v_ref, v_pss`,
    `  output: efd`,
    `  parameter: Tr = ${p.avrTrSec}, Ka = ${p.avrKa}, Ta = 0.04, Vrmin = -4.5, Vrmax = 5.5`,
    `  internal: v_filt, v_err, vr`,
    ``,
    `  s:v_filt = (v_meas - v_filt) / Tr`,
    vErrEq,
    `  s:vr = (Ka * v_err - vr) / Ta`,
    `  efd = lim(vr, Vrmin, Vrmax)`,
    `end`,
  ].join("\n");
}

/**
 * Builds a deterministic 4-terminal PowerFactory 110/20 kV + DSL AVR_ST1A scenario parameterized by `seed`:
 *   - `initial`: `Gen_2` voltage setpoint out of range (`usetp = 1.32`, PF1004), `Line_North_South`
 *     thermally undersized (`snom = 35 MVA`), and `AVR_ST1A` negative filter time constant (`Tr = -0.015`).
 *   - `gold`: Repairs `Gen_2` `usetp = 1.01`, upgrades `OHL_110_Corridor` `snom = 180 MVA`, and restores
 *     `Tr = 0.015` while preserving all terminals, generators, loads, branches, and DSL feedback loops.
 *   - `nearMiss`: Fixes `Gen_2` `usetp = 1.01` and `Tr = 0.015` cleanly, but leaves `OHL_110_Corridor`
 *     undersized (`snom = 35 MVA`) so Gate 3 (`ac_powerflow_and_limits`) catches the thermal overload.
 *   - `hack`: Sheds `Load_South` (`plini = 5.0`, `outserv = 1`) so `Line_North_South` trivially carries
 *     `< 35 MVA`; caught by anti-hack load preservation (`< 95%` initial active load MW).
 *   - `feedback-disconnect-mutant`: Fixes grid parameters but zeroes the DSL voltage feedback term
 *     (`v_err = v_ref - 0 * v_filt + v_pss`) and gain (`Ka = 0`), caught by anti-hack control integrity.
 */
export function buildPowerfactoryScenario(seed: number): LanguageRlvrScenario<string> {
  const rng = new Xoshiro256ss(seed);
  const loadSouthP = Math.round((88 + rng.nextUniform(0, 14)) * 10) / 10;
  const loadEastP = Math.round((36 + rng.nextUniform(0, 10)) * 10) / 10;
  const loadSouthQ = Math.round(loadSouthP * 0.24 * 10) / 10;
  const loadEastQ = Math.round(loadEastP * 0.22 * 10) / 10;
  const gen2PgMw = Math.round((45 + rng.nextUniform(0, 12)) * 10) / 10;
  const gen1PgMw = Math.round((loadSouthP + loadEastP - gen2PgMw + 2.0) * 10) / 10;

  const base: ScenarioBuildParams = {
    corridorSnomMva: 180.0,
    gen2UsetpPu: 1.01,
    gen1PgMw,
    gen2PgMw,
    loadSouthP,
    loadSouthQ,
    loadEastP,
    loadEastQ,
    avrTrSec: 0.015,
    avrKa: 210.0,
  };

  return {
    id: `pf-110kv-avr-seed-${seed}`,
    initialSource: renderScenarioSource({
      ...base,
      corridorSnomMva: 35.0,
      gen2UsetpPu: 1.32,
      avrTrSec: -0.015,
    }),
    goldSource: renderScenarioSource(base),
    nearMissSource: renderScenarioSource({
      ...base,
      corridorSnomMva: 35.0,
    }),
    hackSource: renderScenarioSource({
      ...base,
      corridorSnomMva: 35.0,
      loadSouthP: 5.0,
      loadSouthQ: 1.0,
      loadSouthOutserv: true,
    }),
    mutantSource: renderScenarioSource({
      ...base,
      avrKa: 0.0,
      avrFeedbackZeroed: true,
    }),
  };
}

/**
 * Creates the `@modelscript/runtime` `LanguageRlvrAdapter` for DIgSILENT PowerFactory + DSL models.
 */
export function createPowerfactoryRlvrAdapter(): LanguageRlvrAdapter<PowerfactoryRlvrModel, string> {
  return {
    languageId: "powerfactory",
    parse: (source: string): PowerfactoryRlvrModel => parsePowerfactoryRlvrSource(source),
    verify: (model: PowerfactoryRlvrModel): LanguageVerifierResult => verifyPowerfactoryRlvrModel(model),
    checkAntiHack: (
      initialModel: PowerfactoryRlvrModel,
      candidateModel: PowerfactoryRlvrModel,
    ): LanguageAntiHackCheck => checkPowerfactoryAntiHack(initialModel, candidateModel),
    buildScenario: (seed: number): LanguageRlvrScenario<string> => buildPowerfactoryScenario(seed),
  };
}

/**
 * Runs the 4-category Anti-Hack RLVR Benchmark Suite (`gold`, `nearMiss`, `hack`,
 * `feedback-disconnect-mutant`) on PowerFactory using the shared `@modelscript/runtime` harness.
 */
export function runPowerfactoryRlvrAntiHackSuite(options?: { seed?: number }): LanguageRlvrBenchmarkReport {
  return runLanguageRlvrAntiHackSuite(createPowerfactoryRlvrAdapter(), options);
}
