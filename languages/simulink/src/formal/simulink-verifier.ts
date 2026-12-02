// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal Verifier, Equivalence Kernel Extractor & Closed-Loop Plant Extractor
 * for `@modelscript/simulink` (.mdl / .slx).
 *
 * Performs static formal checks on Simulink block diagrams:
 *   1. Direct-feedthrough algebraic loop detection (`SIMULINK_ALGEBRAIC_LOOP`) via Tarjan SCC.
 *   2. Static division-by-zero detection (`SIMULINK_DIV_BY_ZERO`) on Divide / Product blocks.
 *   3. Invalid Saturation limit detection (`SIMULINK_SATURATION_INVALID`: LowerLimit > UpperLimit).
 *   4. ISO 80000 dimensional consistency propagation (`SIMULINK_DIM_MISMATCH`) via `verifyDimensionalConsistency`.
 *
 * Also extracts:
 *   - `extractSimulinkKernelSpec`: algebraic feedthrough kernel expression for `--equiv`.
 *   - `extractSimulinkClosedLoopPlant`: discrete/continuous plant transition spec for `--closed-loop`.
 */

import { verifyDimensionalConsistency, type DimensionalEquation, type VariableUnitMap } from "@modelscript/runtime";
import { parseSimulink } from "../parser/index.js";
import type { SimulinkBlock, SimulinkModel, SimulinkSystem } from "../types.js";

export type SimulinkFormalDiagnosticCode =
  "SIMULINK_ALGEBRAIC_LOOP" | "SIMULINK_DIV_BY_ZERO" | "SIMULINK_SATURATION_INVALID" | "SIMULINK_DIM_MISMATCH";

export interface SimulinkFormalDiagnostic {
  code: SimulinkFormalDiagnosticCode;
  severity: "error" | "warning";
  line: number;
  column?: number | undefined;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  blockName?: string | undefined;
  message: string;
}

export interface SimulinkVerificationResult {
  verified: boolean;
  blocksChecked: number;
  linesChecked: number;
  diagnostics: SimulinkFormalDiagnostic[];
  blockUnits: Record<string, string>;
}

export interface SimulinkKernelSpec {
  outputExpr: string;
  inputs: string[];
  saturation?: { min: number; max: number } | undefined;
}

export interface SimulinkClosedLoopPlantSpec {
  stateVar: string;
  ctrlVar: string;
  stateInit: number;
  nextExpr: string;
  safeMin?: number | undefined;
  safeMax?: number | undefined;
}

const STATE_HOLDING_BLOCKS = new Set([
  "UnitDelay",
  "Delay",
  "Memory",
  "Integrator",
  "DiscreteIntegrator",
  "TransferFcn",
  "StateSpace",
]);

interface ConnectionSource {
  blockName: string;
  port: number;
  line: number;
}

interface ExprFragment {
  text: string;
  prec: number;
}

const PREC_ADD = 1;
const PREC_MUL = 2;
const PREC_UNARY = 3;
const PREC_ATOM = 4;

function parseSimulinkRobust(source: string): SimulinkModel {
  const model = parseSimulink(source);
  if (model.rootSystem.blocks.size === 0 && !source.trimStart().startsWith("<")) {
    const hasModel = /\bModel\s*\{/i.test(source);
    const hasSystem = /\bSystem\s*\{/i.test(source);
    const hasBlock = /\bBlock\s*\{/i.test(source);
    if (!hasModel && hasSystem) {
      return parseSimulink(`Model { Name "SimulinkModel" ${source} }`);
    }
    if (!hasModel && !hasSystem && hasBlock) {
      return parseSimulink(`Model { Name "SimulinkModel" System { Name "SimulinkModel" ${source} } }`);
    }
  }
  return model;
}

function getCanonicalBlockType(block: SimulinkBlock): string {
  const raw = block.parameters.get("BlockType");
  const candidate =
    block.type === "Unknown" && typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : String(block.type);

  switch (candidate.toLowerCase().replace(/[\s_-]+/g, "")) {
    case "inport":
      return "Inport";
    case "outport":
      return "Outport";
    case "constant":
      return "Constant";
    case "ground":
      return "Ground";
    case "gain":
      return "Gain";
    case "sum":
      return "Sum";
    case "product":
      return "Product";
    case "divide":
      return "Divide";
    case "saturate":
    case "saturation":
      return "Saturate";
    case "unitdelay":
      return "UnitDelay";
    case "delay":
      return "Delay";
    case "memory":
      return "Memory";
    case "integrator":
      return "Integrator";
    case "discreteintegrator":
    case "discretetimeintegrator":
      return "DiscreteIntegrator";
    case "transferfcn":
      return "TransferFcn";
    case "statespace":
      return "StateSpace";
    case "subsystem":
      return "SubSystem";
    case "scope":
      return "Scope";
    case "terminator":
      return "Terminator";
    default:
      return candidate;
  }
}

function getParam(block: SimulinkBlock, ...keys: string[]): string | number | undefined {
  for (const key of keys) {
    if (block.parameters.has(key)) {
      return block.parameters.get(key);
    }
  }
  const lowerEntries = new Map<string, string | number>();
  for (const [k, v] of block.parameters.entries()) {
    lowerEntries.set(k.toLowerCase(), v);
  }
  for (const key of keys) {
    const found = lowerEntries.get(key.toLowerCase());
    if (found !== undefined) return found;
  }
  return undefined;
}

function parseNumericParam(val: string | number | undefined): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val === "number") {
    return Number.isFinite(val) ? val : undefined;
  }
  const trimmed = val
    .trim()
    .replace(/^\[|\]$/g, "")
    .trim();
  if (trimmed.length === 0) return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function getStringParam(block: SimulinkBlock, ...keys: string[]): string | undefined {
  const val = getParam(block, ...keys);
  if (val === undefined) return undefined;
  const s = String(val).trim();
  return s.length > 0 ? s : undefined;
}

function buildIncomingMap(system: SimulinkSystem): Map<string, ConnectionSource> {
  const incoming = new Map<string, ConnectionSource>();
  for (const line of system.lines) {
    const lineNum = line.range?.startLine ?? 1;
    const srcPort = line.srcPort > 0 ? line.srcPort : 1;
    if (line.dstBlock) {
      const dstPort = line.dstPort ?? 1;
      incoming.set(`${line.dstBlock}#${dstPort}`, {
        blockName: line.srcBlock,
        port: srcPort,
        line: lineNum,
      });
    }
    for (const br of line.branches) {
      incoming.set(`${br.dstBlock}#${br.dstPort}`, {
        blockName: line.srcBlock,
        port: srcPort,
        line: lineNum,
      });
    }
  }
  return incoming;
}

function getDivisorPorts(block: SimulinkBlock): number[] {
  const bType = getCanonicalBlockType(block);
  if (bType !== "Divide" && bType !== "Product") return [];

  const rawInputs = getStringParam(block, "Inputs");
  const inputsStr = rawInputs ?? (bType === "Divide" ? "*/" : "2");
  const cleaned = inputsStr.replace(/\|/g, "");
  if (/^\d+$/.test(cleaned)) {
    return [];
  }
  const divisorPorts: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    if (cleaned[i] === "/") {
      divisorPorts.push(i + 1);
    }
  }
  return divisorPorts;
}

function parseSumOps(block: SimulinkBlock): ("+" | "-")[] {
  const rawInputs = getStringParam(block, "Inputs") ?? "++";
  const cleaned = rawInputs.replace(/\|/g, "");
  if (/^\d+$/.test(cleaned)) {
    const count = Math.max(1, Number.parseInt(cleaned, 10));
    return Array.from({ length: count }, () => "+");
  }
  const ops: ("+" | "-")[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    ops.push(cleaned[i] === "-" ? "-" : "+");
  }
  return ops.length > 0 ? ops : ["+", "+"];
}

function parseProductOps(block: SimulinkBlock): ("*" | "/")[] {
  const bType = getCanonicalBlockType(block);
  const rawInputs = getStringParam(block, "Inputs") ?? (bType === "Divide" ? "*/" : "2");
  const cleaned = rawInputs.replace(/\|/g, "");
  if (/^\d+$/.test(cleaned)) {
    const count = Math.max(1, Number.parseInt(cleaned, 10));
    return Array.from({ length: count }, () => "*");
  }
  const ops: ("*" | "/")[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    ops.push(cleaned[i] === "/" ? "/" : "*");
  }
  return ops.length > 0 ? ops : ["*", "*"];
}

function tryEvalConstantOutput(
  blockName: string,
  system: SimulinkSystem,
  incoming: Map<string, ConnectionSource>,
  visiting: Set<string>,
): number | undefined {
  if (visiting.has(blockName)) return undefined;
  const block = system.blocks.get(blockName);
  if (!block) return undefined;

  visiting.add(blockName);
  try {
    const bType = getCanonicalBlockType(block);
    switch (bType) {
      case "Constant": {
        const val = parseNumericParam(getParam(block, "Value"));
        return val ?? 1;
      }
      case "Ground":
        return 0;
      case "Gain": {
        const gain = parseNumericParam(getParam(block, "Gain")) ?? 1;
        if (gain === 0) return 0;
        const src = incoming.get(`${blockName}#1`);
        if (!src) return undefined;
        const inVal = tryEvalConstantOutput(src.blockName, system, incoming, visiting);
        return inVal !== undefined ? gain * inVal : undefined;
      }
      case "Saturate": {
        const src = incoming.get(`${blockName}#1`);
        if (!src) return undefined;
        const inVal = tryEvalConstantOutput(src.blockName, system, incoming, visiting);
        if (inVal === undefined) return undefined;
        const lo = parseNumericParam(getParam(block, "LowerLimit")) ?? -0.5;
        const hi = parseNumericParam(getParam(block, "UpperLimit")) ?? 0.5;
        if (lo > hi) return undefined;
        return Math.min(hi, Math.max(lo, inVal));
      }
      case "Sum": {
        const ops = parseSumOps(block);
        let acc = 0;
        for (let i = 0; i < ops.length; i++) {
          const src = incoming.get(`${blockName}#${i + 1}`);
          if (!src) return undefined;
          const v = tryEvalConstantOutput(src.blockName, system, incoming, visiting);
          if (v === undefined) return undefined;
          acc = ops[i] === "-" ? acc - v : acc + v;
        }
        return acc;
      }
      case "Product":
      case "Divide": {
        const ops = parseProductOps(block);
        let acc = 1;
        for (let i = 0; i < ops.length; i++) {
          const src = incoming.get(`${blockName}#${i + 1}`);
          if (!src) return undefined;
          const v = tryEvalConstantOutput(src.blockName, system, incoming, visiting);
          if (v === undefined) return undefined;
          if (ops[i] === "/") {
            if (v === 0) return undefined;
            acc /= v;
          } else {
            acc *= v;
          }
        }
        return acc;
      }
      default: {
        // Handle an unconstrained source-like block explicitly parameterized with Value 0
        const explicitVal = parseNumericParam(getParam(block, "Value"));
        if (explicitVal !== undefined && !incoming.has(`${blockName}#1`)) {
          return explicitVal;
        }
        return undefined;
      }
    }
  } finally {
    visiting.delete(blockName);
  }
}

function detectAlgebraicLoopsFormal(system: SimulinkSystem, diagnostics: SimulinkFormalDiagnostic[]): void {
  const directBlocks = new Set<string>();
  for (const block of system.blocks.values()) {
    const bType = getCanonicalBlockType(block);
    if (!STATE_HOLDING_BLOCKS.has(bType)) {
      directBlocks.add(block.name);
    }
  }

  const adj = new Map<string, string[]>();
  for (const name of directBlocks) {
    adj.set(name, []);
  }

  for (const line of system.lines) {
    if (!directBlocks.has(line.srcBlock)) continue;
    const neighbors = adj.get(line.srcBlock);
    if (!neighbors) continue;
    if (line.dstBlock && directBlocks.has(line.dstBlock) && !neighbors.includes(line.dstBlock)) {
      neighbors.push(line.dstBlock);
    }
    for (const br of line.branches) {
      if (directBlocks.has(br.dstBlock) && !neighbors.includes(br.dstBlock)) {
        neighbors.push(br.dstBlock);
      }
    }
  }

  let nextIndex = 0;
  const indices = new Map<string, number>();
  const lowlinks = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const sccs: string[][] = [];

  const strongConnect = (v: string): void => {
    indices.set(v, nextIndex);
    lowlinks.set(v, nextIndex);
    nextIndex++;
    stack.push(v);
    onStack.add(v);

    const neighbors = adj.get(v) ?? [];
    for (const w of neighbors) {
      const wIdx = indices.get(w);
      if (wIdx === undefined) {
        strongConnect(w);
        const vLow = lowlinks.get(v) ?? 0;
        const wLow = lowlinks.get(w) ?? 0;
        lowlinks.set(v, Math.min(vLow, wLow));
      } else if (onStack.has(w)) {
        const vLow = lowlinks.get(v) ?? 0;
        lowlinks.set(v, Math.min(vLow, wIdx));
      }
    }

    if (lowlinks.get(v) === indices.get(v)) {
      const scc: string[] = [];
      while (stack.length > 0) {
        const w = stack.pop();
        if (w === undefined) break;
        onStack.delete(w);
        scc.push(w);
        if (w === v) break;
      }
      const first = scc[0];
      const isSelfLoop = scc.length === 1 && first !== undefined && (adj.get(first) ?? []).includes(first);
      if (scc.length > 1 || isSelfLoop) {
        sccs.push(scc.reverse());
      }
    }
  };

  for (const name of directBlocks) {
    if (!indices.has(name)) {
      strongConnect(name);
    }
  }

  for (const scc of sccs) {
    const headName = scc[0] ?? "";
    const headBlock = system.blocks.get(headName);
    const cycleDesc = [...scc, headName].join(" -> ");
    diagnostics.push({
      code: "SIMULINK_ALGEBRAIC_LOOP",
      severity: "error",
      line: headBlock?.range?.startLine ?? 1,
      column: headBlock?.range?.startColumn,
      endLine: headBlock?.range?.endLine,
      endColumn: headBlock?.range?.endColumn,
      blockName: headName || undefined,
      message: `Algebraic loop detected across direct-feedthrough blocks: [${cycleDesc}]. Insert a state-holding delay block (e.g., UnitDelay or Integrator) to break the cycle.`,
    });
  }
}

function checkDivisionByZero(
  system: SimulinkSystem,
  incoming: Map<string, ConnectionSource>,
  diagnostics: SimulinkFormalDiagnostic[],
): void {
  for (const block of system.blocks.values()) {
    const divisorPorts = getDivisorPorts(block);
    if (divisorPorts.length === 0) continue;

    for (const port of divisorPorts) {
      const src = incoming.get(`${block.name}#${port}`);
      if (!src) continue;
      const constVal = tryEvalConstantOutput(src.blockName, system, incoming, new Set());
      if (constVal === 0) {
        diagnostics.push({
          code: "SIMULINK_DIV_BY_ZERO",
          severity: "error",
          line: block.range?.startLine ?? src.line,
          column: block.range?.startColumn,
          endLine: block.range?.endLine,
          endColumn: block.range?.endColumn,
          blockName: block.name,
          message: `Division by zero detected at block '${block.name}' (port ${port}): divisor block '${src.blockName}' evaluates to 0.`,
        });
      }
    }
  }
}

function checkSaturationBounds(system: SimulinkSystem, diagnostics: SimulinkFormalDiagnostic[]): void {
  for (const block of system.blocks.values()) {
    const bType = getCanonicalBlockType(block);
    if (bType === "Saturate") {
      const hasLower = getParam(block, "LowerLimit") !== undefined;
      const hasUpper = getParam(block, "UpperLimit") !== undefined;
      if (!hasLower && !hasUpper) continue;
      const lower = parseNumericParam(getParam(block, "LowerLimit")) ?? -0.5;
      const upper = parseNumericParam(getParam(block, "UpperLimit")) ?? 0.5;
      if (lower > upper) {
        diagnostics.push({
          code: "SIMULINK_SATURATION_INVALID",
          severity: "error",
          line: block.range?.startLine ?? 1,
          column: block.range?.startColumn,
          endLine: block.range?.endLine,
          endColumn: block.range?.endColumn,
          blockName: block.name,
          message: `Invalid Saturation bounds on block '${block.name}': LowerLimit (${lower}) exceeds UpperLimit (${upper}).`,
        });
      }
    } else if (bType === "Integrator" || bType === "DiscreteIntegrator") {
      const lower = parseNumericParam(getParam(block, "LowerSaturationLimit"));
      const upper = parseNumericParam(getParam(block, "UpperSaturationLimit"));
      if (lower !== undefined && upper !== undefined && lower > upper) {
        diagnostics.push({
          code: "SIMULINK_SATURATION_INVALID",
          severity: "error",
          line: block.range?.startLine ?? 1,
          column: block.range?.startColumn,
          endLine: block.range?.endLine,
          endColumn: block.range?.endColumn,
          blockName: block.name,
          message: `Invalid saturation limits on block '${block.name}': LowerSaturationLimit (${lower}) exceeds UpperSaturationLimit (${upper}).`,
        });
      }
    }
  }
}

function checkDimensionalConsistency(
  system: SimulinkSystem,
  incoming: Map<string, ConnectionSource>,
  diagnostics: SimulinkFormalDiagnostic[],
  blockUnitsOut: Record<string, string>,
): void {
  const blockList = Array.from(system.blocks.values());
  const blockToVar = new Map<string, string>();
  const varToBlock = new Map<string, SimulinkBlock>();
  const explicitUnits = new Map<string, string>();

  blockList.forEach((b, idx) => {
    const varId = `__blk_${idx}`;
    blockToVar.set(b.name, varId);
    varToBlock.set(varId, b);
    const unit = getStringParam(b, "OutUnit", "Unit");
    if (unit !== undefined) {
      explicitUnits.set(b.name, unit);
      blockUnitsOut[b.name] = unit;
    }
  });

  if (explicitUnits.size === 0) return;

  const variableUnits: VariableUnitMap = {};
  for (const [bName, unit] of explicitUnits.entries()) {
    const varId = blockToVar.get(bName);
    if (varId) {
      variableUnits[varId] = unit;
    }
  }

  // Track which blocks can obtain a unit (either explicit or inferred from upstream)
  const hasKnownUnit = new Set<string>(explicitUnits.keys());
  const equations: DimensionalEquation[] = [];
  const eqMetaByLineAndTarget = new Map<string, { block: SimulinkBlock; line: number }>();

  // Topological order over non-state-holding blocks first, then state-holding blocks
  const nonStateBlocks = blockList.filter((b) => !STATE_HOLDING_BLOCKS.has(getCanonicalBlockType(b)));
  const stateBlocks = blockList.filter((b) => STATE_HOLDING_BLOCKS.has(getCanonicalBlockType(b)));

  const ordered: SimulinkBlock[] = [];
  const visited = new Set<string>();
  const active = new Set<string>();

  const visitBlock = (b: SimulinkBlock): void => {
    if (visited.has(b.name) || active.has(b.name)) return;
    active.add(b.name);
    for (const [key, src] of incoming.entries()) {
      if (key.startsWith(`${b.name}#`)) {
        const srcBlock = system.blocks.get(src.blockName);
        if (srcBlock && !STATE_HOLDING_BLOCKS.has(getCanonicalBlockType(srcBlock))) {
          visitBlock(srcBlock);
        }
      }
    }
    active.delete(b.name);
    visited.add(b.name);
    ordered.push(b);
  };

  for (const b of nonStateBlocks) {
    visitBlock(b);
  }
  for (const b of stateBlocks) {
    ordered.push(b);
  }

  const collectIncomingSources = (blockName: string): ConnectionSource[] => {
    const ports: Array<{ port: number; src: ConnectionSource }> = [];
    for (const [key, src] of incoming.entries()) {
      const hashIdx = key.lastIndexOf("#");
      if (hashIdx > 0 && key.slice(0, hashIdx) === blockName) {
        const portNum = Number.parseInt(key.slice(hashIdx + 1), 10);
        ports.push({ port: Number.isFinite(portNum) ? portNum : 1, src });
      }
    }
    ports.sort((a, b) => a.port - b.port);
    return ports.map((p) => p.src);
  };

  const emitEquation = (block: SimulinkBlock, expr: string, line: number): void => {
    const targetVar = blockToVar.get(block.name);
    if (!targetVar) return;
    equations.push({ target: targetVar, expr, line });
    eqMetaByLineAndTarget.set(`${targetVar}@${line}`, { block, line });
    hasKnownUnit.add(block.name);
  };

  // Two passes allow feedback loops from state-holding blocks to resolve and be checked
  const emittedForBlock = new Set<string>();
  for (let pass = 0; pass < 2; pass++) {
    for (const block of ordered) {
      if (emittedForBlock.has(block.name)) continue;
      const bType = getCanonicalBlockType(block);
      const srcs = collectIncomingSources(block.name);
      if (srcs.length === 0) continue;

      const lineNum = block.range?.startLine ?? srcs[0]?.line ?? 1;

      if (bType === "Sum") {
        const ops = parseSumOps(block);
        const annotatedTerms: string[] = [];
        for (let i = 0; i < ops.length; i++) {
          const src = incoming.get(`${block.name}#${i + 1}`);
          if (!src || !hasKnownUnit.has(src.blockName)) continue;
          const srcVar = blockToVar.get(src.blockName);
          if (!srcVar) continue;
          if (annotatedTerms.length === 0) {
            annotatedTerms.push(ops[i] === "-" ? `-${srcVar}` : srcVar);
          } else {
            annotatedTerms.push(ops[i] === "-" ? `- ${srcVar}` : `+ ${srcVar}`);
          }
        }
        if (annotatedTerms.length > 0 && (pass === 1 || annotatedTerms.length === ops.length)) {
          emitEquation(block, annotatedTerms.join(" "), lineNum);
          emittedForBlock.add(block.name);
        }
        continue;
      }

      if (bType === "Product" || bType === "Divide") {
        const ops = parseProductOps(block);
        const allKnown = ops.every((_, i) => {
          const src = incoming.get(`${block.name}#${i + 1}`);
          return src !== undefined && hasKnownUnit.has(src.blockName);
        });
        if (!allKnown) continue;
        let expr = "";
        for (let i = 0; i < ops.length; i++) {
          const src = incoming.get(`${block.name}#${i + 1}`);
          const srcVar = src ? blockToVar.get(src.blockName) : undefined;
          if (!srcVar) continue;
          if (i === 0) {
            expr = ops[i] === "/" ? `1 / ${srcVar}` : srcVar;
          } else {
            expr = `${expr} ${ops[i] === "/" ? "/" : "*"} ${srcVar}`;
          }
        }
        if (expr.length > 0) {
          emitEquation(block, expr, lineNum);
          emittedForBlock.add(block.name);
        }
        continue;
      }

      const firstSrc = srcs[0];
      if (!firstSrc || !hasKnownUnit.has(firstSrc.blockName)) continue;
      const srcVar = blockToVar.get(firstSrc.blockName);
      if (!srcVar) continue;

      if (bType === "Integrator" || bType === "DiscreteIntegrator") {
        emitEquation(block, `${srcVar} * s`, lineNum);
      } else {
        emitEquation(block, srcVar, lineNum);
      }
      emittedForBlock.add(block.name);
    }
  }

  if (equations.length === 0) return;

  const res = verifyDimensionalConsistency(variableUnits, equations);
  for (const m of res.mismatches) {
    if (m.code !== "DIM_MISMATCH") continue;
    const targetBlock = varToBlock.get(m.target);
    const meta = eqMetaByLineAndTarget.get(`${m.target}@${m.line}`);
    const block = meta?.block ?? targetBlock;
    const readableMsg = m.message.replace(/__blk_\d+/g, (tok) => varToBlock.get(tok)?.name ?? tok);
    diagnostics.push({
      code: "SIMULINK_DIM_MISMATCH",
      severity: "error",
      line: block?.range?.startLine ?? (m.line > 0 ? m.line : 1),
      column: block?.range?.startColumn,
      endLine: block?.range?.endLine,
      endColumn: block?.range?.endColumn,
      blockName: block?.name,
      message: `Dimensional mismatch at block '${block?.name ?? m.target}': ${readableMsg}`,
    });
  }
}

function verifySystemRecursive(
  system: SimulinkSystem,
  diagnostics: SimulinkFormalDiagnostic[],
  blockUnits: Record<string, string>,
): { blocksChecked: number; linesChecked: number } {
  const incoming = buildIncomingMap(system);
  detectAlgebraicLoopsFormal(system, diagnostics);
  checkDivisionByZero(system, incoming, diagnostics);
  checkSaturationBounds(system, diagnostics);
  checkDimensionalConsistency(system, incoming, diagnostics, blockUnits);

  let blocksChecked = system.blocks.size;
  let linesChecked = system.lines.length;

  for (const block of system.blocks.values()) {
    if (block.subsystem) {
      const subCounts = verifySystemRecursive(block.subsystem, diagnostics, blockUnits);
      blocksChecked += subCounts.blocksChecked;
      linesChecked += subCounts.linesChecked;
    }
  }

  return { blocksChecked, linesChecked };
}

/**
 * Runs formal verification checks on a Simulink `.mdl` or `.slx` XML model.
 */
export function verifySimulinkFormal(source: string): SimulinkVerificationResult {
  const model = parseSimulinkRobust(source);
  const diagnostics: SimulinkFormalDiagnostic[] = [];
  const blockUnits: Record<string, string> = {};

  const { blocksChecked, linesChecked } = verifySystemRecursive(model.rootSystem, diagnostics, blockUnits);

  return {
    verified: diagnostics.length === 0,
    blocksChecked,
    linesChecked,
    diagnostics,
    blockUnits,
  };
}

function formatScalarNumber(val: number): string {
  if (Object.is(val, -0)) return "0";
  return Number.isInteger(val) ? String(val) : String(val);
}

function wrapExpr(frag: ExprFragment, minPrec: number): string {
  return frag.prec < minPrec ? `(${frag.text})` : frag.text;
}

function composeAlgebraicExpr(
  blockName: string,
  system: SimulinkSystem,
  incoming: Map<string, ConnectionSource>,
  visiting: Set<string>,
  options: {
    stateBlockName?: string | undefined;
    stateVarName?: string | undefined;
    saturationOut?: { min: number; max: number } | undefined;
  },
): { frag: ExprFragment; saturation?: { min: number; max: number } | undefined } {
  if (
    options.stateBlockName !== undefined &&
    blockName === options.stateBlockName &&
    options.stateVarName !== undefined
  ) {
    return {
      frag: { text: options.stateVarName, prec: PREC_ATOM },
      saturation: options.saturationOut,
    };
  }

  if (visiting.has(blockName)) {
    throw new Error(`Algebraic cycle detected while composing expression at block '${blockName}'.`);
  }

  const block = system.blocks.get(blockName);
  if (!block) {
    throw new Error(`Referenced block '${blockName}' does not exist in Simulink system.`);
  }

  visiting.add(blockName);
  let satBounds = options.saturationOut;

  try {
    const bType = getCanonicalBlockType(block);
    switch (bType) {
      case "Inport":
        return { frag: { text: block.name, prec: PREC_ATOM }, saturation: satBounds };

      case "Constant": {
        const val = parseNumericParam(getParam(block, "Value")) ?? 1;
        return {
          frag: { text: formatScalarNumber(val), prec: val < 0 ? PREC_UNARY : PREC_ATOM },
          saturation: satBounds,
        };
      }

      case "Ground":
        return { frag: { text: "0", prec: PREC_ATOM }, saturation: satBounds };

      case "Gain": {
        const src = incoming.get(`${blockName}#1`);
        if (!src) {
          throw new Error(`Gain block '${blockName}' has unconnected input port 1.`);
        }
        const sub = composeAlgebraicExpr(src.blockName, system, incoming, visiting, {
          ...options,
          saturationOut: satBounds,
        });
        satBounds = sub.saturation;
        const gain = parseNumericParam(getParam(block, "Gain")) ?? 1;
        if (gain === 0) {
          return { frag: { text: "0", prec: PREC_ATOM }, saturation: satBounds };
        }
        if (gain === 1) {
          return { frag: sub.frag, saturation: satBounds };
        }
        if (gain === -1) {
          return {
            frag: { text: `-${wrapExpr(sub.frag, PREC_UNARY)}`, prec: PREC_UNARY },
            saturation: satBounds,
          };
        }
        return {
          frag: {
            text: `${formatScalarNumber(gain)} * ${wrapExpr(sub.frag, PREC_MUL)}`,
            prec: PREC_MUL,
          },
          saturation: satBounds,
        };
      }

      case "Sum": {
        const ops = parseSumOps(block);
        let text = "";
        for (let i = 0; i < ops.length; i++) {
          const src = incoming.get(`${blockName}#${i + 1}`);
          if (!src) {
            throw new Error(`Sum block '${blockName}' has unconnected input port ${i + 1}.`);
          }
          const sub = composeAlgebraicExpr(src.blockName, system, incoming, visiting, {
            ...options,
            saturationOut: satBounds,
          });
          satBounds = sub.saturation;
          const op = ops[i] ?? "+";
          if (i === 0) {
            text = op === "-" ? `-${wrapExpr(sub.frag, PREC_UNARY)}` : sub.frag.text;
          } else {
            const numericLit = Number(sub.frag.text);
            if (sub.frag.prec === PREC_UNARY && Number.isFinite(numericLit) && numericLit < 0) {
              const absStr = formatScalarNumber(Math.abs(numericLit));
              text += op === "+" ? ` - ${absStr}` : ` + ${absStr}`;
            } else {
              text += ` ${op} ${wrapExpr(sub.frag, op === "-" ? PREC_MUL : PREC_ADD)}`;
            }
          }
        }
        return {
          frag: { text, prec: ops.length > 1 ? PREC_ADD : PREC_UNARY },
          saturation: satBounds,
        };
      }

      case "Product":
      case "Divide": {
        const ops = parseProductOps(block);
        if (ops.length === 1 && ops[0] === "/") {
          const src = incoming.get(`${blockName}#1`);
          if (!src) {
            throw new Error(`Divide block '${blockName}' has unconnected input port 1.`);
          }
          const sub = composeAlgebraicExpr(src.blockName, system, incoming, visiting, {
            ...options,
            saturationOut: satBounds,
          });
          satBounds = sub.saturation;
          return {
            frag: { text: `1 / ${wrapExpr(sub.frag, PREC_UNARY)}`, prec: PREC_MUL },
            saturation: satBounds,
          };
        }
        let acc: ExprFragment | undefined;
        for (let i = 0; i < ops.length; i++) {
          const src = incoming.get(`${blockName}#${i + 1}`);
          if (!src) {
            throw new Error(`${bType} block '${blockName}' has unconnected input port ${i + 1}.`);
          }
          const sub = composeAlgebraicExpr(src.blockName, system, incoming, visiting, {
            ...options,
            saturationOut: satBounds,
          });
          satBounds = sub.saturation;
          const op = ops[i] ?? "*";
          if (acc === undefined) {
            acc = op === "/" ? { text: `1 / ${wrapExpr(sub.frag, PREC_UNARY)}`, prec: PREC_MUL } : sub.frag;
          } else {
            const lhs = wrapExpr(acc, PREC_MUL);
            const rhs = wrapExpr(sub.frag, op === "/" ? PREC_UNARY : PREC_MUL);
            acc = { text: `${lhs} ${op} ${rhs}`, prec: PREC_MUL };
          }
        }
        return {
          frag: acc ?? { text: "1", prec: PREC_ATOM },
          saturation: satBounds,
        };
      }

      case "Saturate": {
        const min = parseNumericParam(getParam(block, "LowerLimit")) ?? -0.5;
        const max = parseNumericParam(getParam(block, "UpperLimit")) ?? 0.5;
        satBounds = { min, max };
        const src = incoming.get(`${blockName}#1`);
        if (!src) {
          throw new Error(`Saturate block '${blockName}' has unconnected input port 1.`);
        }
        const sub = composeAlgebraicExpr(src.blockName, system, incoming, visiting, {
          ...options,
          saturationOut: satBounds,
        });
        return { frag: sub.frag, saturation: satBounds };
      }

      case "Outport": {
        const src = incoming.get(`${blockName}#1`);
        if (!src) {
          throw new Error(`Outport block '${blockName}' has unconnected input port 1.`);
        }
        return composeAlgebraicExpr(src.blockName, system, incoming, visiting, {
          ...options,
          saturationOut: satBounds,
        });
      }

      default:
        throw new Error(`Unsupported block type '${bType}' ('${blockName}') in algebraic expression extraction.`);
    }
  } finally {
    visiting.delete(blockName);
  }
}

function getSortedInports(system: SimulinkSystem): SimulinkBlock[] {
  const inports: SimulinkBlock[] = [];
  for (const block of system.blocks.values()) {
    if (getCanonicalBlockType(block) === "Inport") {
      inports.push(block);
    }
  }
  inports.sort((a, b) => {
    const pa = parseNumericParam(getParam(a, "Port")) ?? Number.MAX_SAFE_INTEGER;
    const pb = parseNumericParam(getParam(b, "Port")) ?? Number.MAX_SAFE_INTEGER;
    return pa - pb;
  });
  return inports;
}

function getPrimaryOutport(system: SimulinkSystem): SimulinkBlock | undefined {
  const outports: SimulinkBlock[] = [];
  for (const block of system.blocks.values()) {
    if (getCanonicalBlockType(block) === "Outport") {
      outports.push(block);
    }
  }
  if (outports.length === 0) return undefined;
  outports.sort((a, b) => {
    const pa = parseNumericParam(getParam(a, "Port")) ?? Number.MAX_SAFE_INTEGER;
    const pb = parseNumericParam(getParam(b, "Port")) ?? Number.MAX_SAFE_INTEGER;
    return pa - pb;
  });
  return outports[0];
}

/**
 * Extracts an algebraic kernel specification (`outputExpr`, `inputs`, optional `saturation`)
 * from an acyclic Simulink feedthrough diagram for `msx verify --equiv`.
 */
export function extractSimulinkKernelSpec(source: string): SimulinkKernelSpec {
  const model = parseSimulinkRobust(source);
  const system = model.rootSystem;
  const incoming = buildIncomingMap(system);
  const inports = getSortedInports(system);
  const inputs = inports.map((b) => b.name);

  let targetBlock = getPrimaryOutport(system);
  if (!targetBlock) {
    // Fallback to Scope/Terminator or sink block
    for (const block of system.blocks.values()) {
      const bType = getCanonicalBlockType(block);
      if (bType === "Scope" || bType === "Terminator") {
        const src = incoming.get(`${block.name}#1`);
        if (src) {
          targetBlock = system.blocks.get(src.blockName);
          break;
        }
      }
    }
  }
  if (!targetBlock) {
    const blocks = Array.from(system.blocks.values());
    targetBlock = blocks[blocks.length - 1];
  }
  if (!targetBlock) {
    throw new Error("Cannot extract Simulink kernel spec: model contains no blocks.");
  }

  const composed = composeAlgebraicExpr(targetBlock.name, system, incoming, new Set(), {});
  return {
    outputExpr: composed.frag.text,
    inputs,
    saturation: composed.saturation,
  };
}

/**
 * Extracts a closed-loop plant specification (`stateVar`, `ctrlVar`, `stateInit`, `nextExpr`,
 * and optional `safeMin`/`safeMax`) from a Simulink plant model for `msx verify --closed-loop`.
 */
export function extractSimulinkClosedLoopPlant(source: string): SimulinkClosedLoopPlantSpec {
  const model = parseSimulinkRobust(source);
  const system = model.rootSystem;
  const incoming = buildIncomingMap(system);

  const discreteStateTypes = new Set(["UnitDelay", "Delay", "Memory", "DiscreteIntegrator"]);
  let stateBlock: SimulinkBlock | undefined;

  for (const block of system.blocks.values()) {
    if (discreteStateTypes.has(getCanonicalBlockType(block))) {
      stateBlock = block;
      break;
    }
  }
  if (!stateBlock) {
    for (const block of system.blocks.values()) {
      if (getCanonicalBlockType(block) === "Integrator") {
        stateBlock = block;
        break;
      }
    }
  }
  if (!stateBlock) {
    throw new Error(
      "Cannot extract closed-loop plant: no state-holding block (UnitDelay or Integrator) found in model.",
    );
  }

  const inports = getSortedInports(system);
  const ctrlVar = inports[0]?.name ?? "u";
  const stateVar = stateBlock.name;
  const stateInit = parseNumericParam(getParam(stateBlock, "InitialCondition")) ?? 0;

  const stateInputSrc = incoming.get(`${stateBlock.name}#1`);
  if (!stateInputSrc) {
    throw new Error(`State block '${stateBlock.name}' has no incoming connection on input port 1.`);
  }

  const composed = composeAlgebraicExpr(stateInputSrc.blockName, system, incoming, new Set(), {
    stateBlockName: stateBlock.name,
    stateVarName: stateVar,
  });

  let safeMin = parseNumericParam(getParam(stateBlock, "LowerSaturationLimit", "OutMin", "LowerLimit"));
  let safeMax = parseNumericParam(getParam(stateBlock, "UpperSaturationLimit", "OutMax", "UpperLimit"));

  const outport = getPrimaryOutport(system);
  if (safeMin === undefined && outport) {
    safeMin = parseNumericParam(getParam(outport, "OutMin"));
  }
  if (safeMax === undefined && outport) {
    safeMax = parseNumericParam(getParam(outport, "OutMax"));
  }

  if (safeMin === undefined && composed.saturation) {
    safeMin = composed.saturation.min;
  }
  if (safeMax === undefined && composed.saturation) {
    safeMax = composed.saturation.max;
  }

  return {
    stateVar,
    ctrlVar,
    stateInit,
    nextExpr: composed.frag.text,
    safeMin,
    safeMax,
  };
}
