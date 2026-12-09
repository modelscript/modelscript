// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Formal Abstract Interpretation & SMT/CHC Verifier for RS-274 / ISO 6983 G-code.
 *
 * Uses `@modelscript/runtime` (`TypestateDomain`, `IntervalDomain`, `NumericalInterval`,
 * `runCegarRefinement`, `DimensionalTheoryOracle`) to verify CNC machining safety:
 *   1. Typestate safety protocols (`GCODE_SPINDLE_PROTOCOL` & `GCODE_COOLANT_PROTOCOL`):
 *      - Cutting move (`G01`/`G02`/`G03`/`G81`–`G89`) while spindle is stopped (`GCODE_SPINDLE_OFF_CUT`)
 *      - Tool change (`M06`) while spindle is running (`GCODE_TOOLCHANGE_SPINDLE_ON`)
 *      - Program end (`M02`/`M30`) while coolant (`M07`/`M08`) remains active without `M09` (`GCODE_COOLANT_LEAK`)
 *   2. Modal `G90`/`G91` `IntervalDomain` + CHC CEGAR (`runCegarRefinement`) coordinate tracking:
 *      - Work envelope violations against `options.envelope` (`GCODE_ENVELOPE_VIOLATION`)
 *      - Rapid plunges (`G00 Z<neg>`) below workplane top `Z < 0` (`GCODE_RAPID_COLLISION`)
 *   3. `DimensionalTheoryOracle` unit consistency (`G20` inch vs `G21` mm):
 *      - Mid-program unit switching or mismatch against `options.expectedUnit` (`GCODE_UNIT_MISMATCH`)
 */

import {
  TypestateDomain,
  TypestateState,
  runCegarRefinement,
  type CegarRefinementReport,
  type CfgAlarmSpec,
  type TypestateProtocol,
  type TypestateTransition,
} from "@modelscript/formal";
import {
  DimensionalTheoryOracle,
  IntervalDomain,
  IntervalEnvironment,
  NumericalInterval,
  type DimensionVector,
  type NonlinearConstraint,
} from "@modelscript/runtime";
import { parseGCode } from "../parser/gcode-parser.js";
import type { DistanceMode, GCodeBlock, GCodeProgram, MotionMode, PlaneMode, UnitMode } from "../types.js";

// =============================================================================
// Public Types
// =============================================================================

export type GcodeFormalDiagnosticCode =
  | "GCODE_SPINDLE_OFF_CUT"
  | "GCODE_TOOLCHANGE_SPINDLE_ON"
  | "GCODE_COOLANT_LEAK"
  | "GCODE_ENVELOPE_VIOLATION"
  | "GCODE_RAPID_COLLISION"
  | "GCODE_UNIT_MISMATCH";

export interface GcodeFormalDiagnostic {
  code: GcodeFormalDiagnosticCode;
  rule?: string | undefined;
  severity: "error" | "warning";
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
  details?: Record<string, unknown> | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
}

export interface GcodeAxisEnvelope {
  x?: [number, number] | undefined;
  y?: [number, number] | undefined;
  z?: [number, number] | undefined;
}

export interface GcodeVerificationOptions {
  envelope?: GcodeAxisEnvelope | undefined;
  expectedUnit?: "mm" | "in" | undefined;
  verifySafeZ?: boolean | undefined;
}

export interface GcodeVerificationResult {
  verified: boolean;
  linesChecked: number;
  units: "mm" | "in";
  maxCoordinates: {
    x: [number, number];
    y: [number, number];
    z: [number, number];
  };
  diagnostics: GcodeFormalDiagnostic[];
  cegarReport?: CegarRefinementReport | undefined;
}

// =============================================================================
// Typestate Protocols (Spindle & Coolant)
// =============================================================================

const SPINDLE_RESOURCE_ID = "spindle";
const COOLANT_RESOURCE_ID = "coolant";

export const GCODE_SPINDLE_PROTOCOL: TypestateProtocol = {
  name: "GCODE_SPINDLE_PROTOCOL",
  states: ["spindle_off", "spindle_cw", "spindle_ccw"],
  initialState: "spindle_off",
  terminalStates: new Set(["spindle_off"]),
  transitions: new Map<string, readonly TypestateTransition[]>([
    ["m3_cw", [{ from: new Set(["spindle_off", "spindle_cw", "spindle_ccw"]), op: "m3_cw", to: "spindle_cw" }]],
    ["m4_ccw", [{ from: new Set(["spindle_off", "spindle_cw", "spindle_ccw"]), op: "m4_ccw", to: "spindle_ccw" }]],
    ["m5_stop", [{ from: new Set(["spindle_off", "spindle_cw", "spindle_ccw"]), op: "m5_stop", to: "spindle_off" }]],
    [
      "cut_move",
      [
        { from: new Set(["spindle_cw"]), op: "cut_move", to: "spindle_cw" },
        { from: new Set(["spindle_ccw"]), op: "cut_move", to: "spindle_ccw" },
      ],
    ],
    ["tool_change", [{ from: new Set(["spindle_off"]), op: "tool_change", to: "spindle_off" }]],
  ]),
  leakRule: "GCODE_SPINDLE_ON_END",
  leakMessage: (resourceId, activeStates) =>
    `Spindle '${resourceId}' remained active at program end (${activeStates.join(", ")}).`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "cut_move" && fromState === "spindle_off") {
      return {
        rule: "GCODE_SPINDLE_OFF_CUT",
        message: () =>
          "Cutting feed move commanded while spindle is off ('M05' / initial stopped state). Start spindle with 'M03' or 'M04' before cutting.",
      };
    }
    if (op === "tool_change" && (fromState === "spindle_cw" || fromState === "spindle_ccw")) {
      return {
        rule: "GCODE_TOOLCHANGE_SPINDLE_ON",
        message: () =>
          `Tool change ('M06') commanded while spindle is running (${fromState}). Stop spindle with 'M05' before changing tools.`,
      };
    }
    return {
      rule: "GCODE_SPINDLE_OFF_CUT",
      message: (id, st) => `Invalid spindle operation '${op}' on '${id}' in state '${st}'.`,
    };
  },
};

export const GCODE_COOLANT_PROTOCOL: TypestateProtocol = {
  name: "GCODE_COOLANT_PROTOCOL",
  states: ["coolant_off", "coolant_flood", "coolant_mist"],
  initialState: "coolant_off",
  terminalStates: new Set(["coolant_off"]),
  transitions: new Map<string, readonly TypestateTransition[]>([
    [
      "m8_flood_on",
      [{ from: new Set(["coolant_off", "coolant_flood", "coolant_mist"]), op: "m8_flood_on", to: "coolant_flood" }],
    ],
    [
      "m7_mist_on",
      [{ from: new Set(["coolant_off", "coolant_flood", "coolant_mist"]), op: "m7_mist_on", to: "coolant_mist" }],
    ],
    ["m9_off", [{ from: new Set(["coolant_off", "coolant_flood", "coolant_mist"]), op: "m9_off", to: "coolant_off" }]],
    ["program_end", [{ from: new Set(["coolant_off"]), op: "program_end", to: "coolant_off" }]],
  ]),
  leakRule: "GCODE_COOLANT_LEAK",
  leakMessage: (resourceId, activeStates) =>
    `Program ended while coolant '${resourceId}' is still active (${activeStates.join(", ")}) without 'M09'.`,
  invalidOpDiagnostic: (_resourceId, fromState, op) => {
    if (op === "program_end" && (fromState === "coolant_flood" || fromState === "coolant_mist")) {
      return {
        rule: "GCODE_COOLANT_LEAK",
        message: () =>
          `Program end commanded while coolant is still active (${fromState}). Turn off coolant with 'M09' before 'M02'/'M30'.`,
      };
    }
    return {
      rule: "GCODE_COOLANT_LEAK",
      message: (id, st) => `Invalid coolant operation '${op}' on '${id}' in state '${st}'.`,
    };
  },
};

// =============================================================================
// Constants & Dimensional Vectors
// =============================================================================

const GCODE_LENGTH_MM: DimensionVector = [1, 0, 0, 0, 0, 0, 0];
const GCODE_LENGTH_IN: DimensionVector = [25.4, 0, 0, 0, 0, 0, 0];

const CUTTING_MOTION_CODES = new Set<MotionMode>([
  "G01",
  "G02",
  "G03",
  "G81",
  "G82",
  "G83",
  "G84",
  "G85",
  "G86",
  "G87",
  "G88",
  "G89",
]);

const CANNED_DRILL_CODES = new Set<string>(["G81", "G82", "G83", "G84", "G85", "G86", "G87", "G88", "G89"]);

const MAX_SUBPROGRAM_DEPTH = 16;
const MAX_SUBPROGRAM_UNROLL = 32;
const MAX_BOUNDED_LOOP_ITERATIONS = 512;

// =============================================================================
// Macro Loop AST & Interval Expression Evaluator
// =============================================================================

interface BlockExecNode {
  kind: "block";
  block: GCodeBlock;
}

interface WhileExecNode {
  kind: "while";
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
  conditionRaw: string;
  doId: string;
  body: ExecNode[];
}

type ExecNode = BlockExecNode | WhileExecNode;

interface ParsedCondition {
  paramNum: number;
  op: "LT" | "LE" | "GT" | "GE" | "EQ" | "NE";
  bound: number;
}

const WHILE_LINE_RE = /^\s*(?:O\d+\s+)?(?:N\d+\s+)?WHILE\s*\[(.+?)\](?:\s*DO\s*(\d*))?\s*(?:\([^)]*\)\s*)*(?:;.*)?$/i;
const END_LINE_RE = /^\s*(?:O\d+\s+)?(?:N\d+\s+)?(?:END\s*(\d*)|ENDWHILE)\s*(?:\([^)]*\)\s*)*(?:;.*)?$/i;

function computeLineOffsets(source: string): number[] {
  const lines = source.split(/\r?\n/);
  const starts: number[] = [];
  let off = 0;
  for (let i = 0; i < lines.length; i++) {
    starts.push(off);
    const len = lines[i]?.length ?? 0;
    const end = off + len;
    if (source[end] === "\r" && source[end + 1] === "\n") {
      off = end + 2;
    } else if (source[end] === "\n" || source[end] === "\r") {
      off = end + 1;
    } else {
      off = end;
    }
  }
  return starts;
}

interface WhileMeta {
  kind: "while";
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
  conditionRaw: string;
  doId: string;
}

interface EndMeta {
  kind: "end";
  line: number;
  doId: string;
}

function buildExecNodesFromRange(
  blocks: readonly GCodeBlock[],
  markersByLine: ReadonlyMap<number, WhileMeta | EndMeta>,
  minLine: number,
  maxLine: number,
): ExecNode[] {
  const blockByLine = new Map<number, GCodeBlock>();
  for (const b of blocks) {
    blockByLine.set(b.line, b);
  }

  const stack: Array<{ meta: WhileMeta; body: ExecNode[] }> = [];
  const root: ExecNode[] = [];

  const pushNode = (node: ExecNode): void => {
    const top = stack[stack.length - 1];
    if (top) {
      top.body.push(node);
    } else {
      root.push(node);
    }
  };

  for (let line = minLine; line <= maxLine; line++) {
    const marker = markersByLine.get(line);
    if (marker?.kind === "while") {
      stack.push({ meta: marker, body: [] });
      continue;
    }
    if (marker?.kind === "end") {
      const top = stack.pop();
      if (top) {
        pushNode({
          kind: "while",
          line: top.meta.line,
          column: top.meta.column,
          startOffset: top.meta.startOffset,
          endOffset: top.meta.endOffset,
          conditionRaw: top.meta.conditionRaw,
          doId: top.meta.doId,
          body: top.body,
        });
      }
      continue;
    }
    const blk = blockByLine.get(line);
    if (blk) {
      pushNode({ kind: "block", block: blk });
    }
  }

  while (stack.length > 0) {
    const unclosed = stack.pop();
    if (unclosed) {
      pushNode({
        kind: "while",
        line: unclosed.meta.line,
        column: unclosed.meta.column,
        startOffset: unclosed.meta.startOffset,
        endOffset: unclosed.meta.endOffset,
        conditionRaw: unclosed.meta.conditionRaw,
        doId: unclosed.meta.doId,
        body: unclosed.body,
      });
    }
  }

  return root;
}

function parseProgramWithLoops(source: string): {
  program: GCodeProgram;
  mainNodes: ExecNode[];
  subNodes: Map<number, ExecNode[]>;
  lineCount: number;
} {
  const rawLines = source.split(/\r?\n/);
  const lineStarts = computeLineOffsets(source);
  const markersByLine = new Map<number, WhileMeta | EndMeta>();
  const sanitizedLines: string[] = [];

  for (let idx = 0; idx < rawLines.length; idx++) {
    const rawLine = rawLines[idx] ?? "";
    const lineNum = idx + 1;
    const wMatch = rawLine.match(WHILE_LINE_RE);
    if (wMatch) {
      const startOff = lineStarts[idx] ?? 0;
      const firstNonWs = rawLine.search(/\S/);
      markersByLine.set(lineNum, {
        kind: "while",
        line: lineNum,
        column: firstNonWs >= 0 ? firstNonWs + 1 : 1,
        startOffset: startOff + Math.max(0, firstNonWs),
        endOffset: startOff + rawLine.length,
        conditionRaw: (wMatch[1] ?? "").trim(),
        doId: wMatch[2] ?? "",
      });
      sanitizedLines.push(" ".repeat(rawLine.length));
      continue;
    }
    const eMatch = rawLine.match(END_LINE_RE);
    if (eMatch) {
      markersByLine.set(lineNum, {
        kind: "end",
        line: lineNum,
        doId: eMatch[1] ?? "",
      });
      sanitizedLines.push(" ".repeat(rawLine.length));
      continue;
    }
    sanitizedLines.push(rawLine);
  }

  const sanitizedSource = sanitizedLines.join("\n");
  const program = parseGCode(sanitizedSource);
  const maxTotalLine = rawLines.length;

  let mainMaxLine = maxTotalLine;
  for (const sub of program.subprograms.values()) {
    if (sub.startLine - 1 < mainMaxLine) {
      mainMaxLine = sub.startLine - 1;
    }
  }

  const mainNodes = buildExecNodesFromRange(program.blocks, markersByLine, 1, Math.max(1, mainMaxLine));
  const subNodes = new Map<number, ExecNode[]>();
  for (const [num, sub] of program.subprograms) {
    subNodes.set(num, buildExecNodesFromRange(sub.blocks, markersByLine, sub.startLine, sub.endLine));
  }

  return {
    program,
    mainNodes,
    subNodes,
    lineCount: source.length === 0 ? 0 : rawLines.length,
  };
}

function evalGCodeIntervalExpr(expr: string, params: ReadonlyMap<number, NumericalInterval>): NumericalInterval {
  const src = expr.trim();
  let pos = 0;

  const skipWs = (): void => {
    while (pos < src.length && /\s/.test(src[pos] ?? "")) pos++;
  };

  const parseAddSub = (): NumericalInterval => {
    let left = parseMulDiv();
    while (true) {
      skipWs();
      const ch = src[pos];
      if (ch === "+") {
        pos++;
        left = left.add(parseMulDiv());
      } else if (ch === "-") {
        pos++;
        left = left.sub(parseMulDiv());
      } else {
        break;
      }
    }
    return left;
  };

  const parseMulDiv = (): NumericalInterval => {
    let left = parseUnary();
    while (true) {
      skipWs();
      const ch = src[pos];
      if (ch === "*") {
        pos++;
        left = left.mul(parseUnary());
      } else if (ch === "/") {
        pos++;
        const rhs = parseUnary();
        left = left.div(rhs).result;
        if (left.isBottom()) left = NumericalInterval.TOP;
      } else if (src.slice(pos, pos + 3).toUpperCase() === "MOD") {
        pos += 3;
        const rhs = parseUnary();
        if (left.isConstant() && rhs.isConstant() && rhs.low !== 0) {
          left = NumericalInterval.const(left.low % rhs.low);
        } else {
          left = NumericalInterval.TOP;
        }
      } else {
        break;
      }
    }
    return left;
  };

  const parseUnary = (): NumericalInterval => {
    skipWs();
    const ch = src[pos];
    if (ch === "+") {
      pos++;
      return parseUnary();
    }
    if (ch === "-") {
      pos++;
      return parseUnary().neg();
    }
    return parsePrimary();
  };

  const parsePrimary = (): NumericalInterval => {
    skipWs();
    const ch = src[pos];
    if (ch === "[") {
      pos++;
      const val = parseAddSub();
      skipWs();
      if (src[pos] === "]") pos++;
      return val;
    }
    if (ch === "#") {
      pos++;
      const numMatch = src.slice(pos).match(/^\d+/);
      if (!numMatch) return NumericalInterval.TOP;
      pos += numMatch[0].length;
      const paramId = Number.parseInt(numMatch[0], 10);
      return params.get(paramId) ?? NumericalInterval.ZERO;
    }
    const fnMatch = src.slice(pos).match(/^(SIN|COS|TAN|SQRT|ABS|ROUND|FIX|FUP)\s*\[/i);
    if (fnMatch) {
      const fnName = (fnMatch[1] ?? "").toUpperCase();
      pos += fnMatch[0].length;
      const arg = parseAddSub();
      skipWs();
      if (src[pos] === "]") pos++;
      const degToRad = NumericalInterval.const(Math.PI / 180);
      switch (fnName) {
        case "SIN":
          return arg.mul(degToRad).sin();
        case "COS":
          return arg.mul(degToRad).cos();
        case "TAN": {
          const t = arg.mul(degToRad).tan();
          return t.domainViolation === "never" ? t.result : NumericalInterval.TOP;
        }
        case "SQRT": {
          const s = arg.sqrt();
          return s.result.isBottom() ? NumericalInterval.TOP : s.result;
        }
        case "ABS":
          return arg.abs();
        case "ROUND":
          return new NumericalInterval(Math.round(arg.low), Math.round(arg.high));
        case "FIX":
          return new NumericalInterval(Math.trunc(arg.low), Math.trunc(arg.high));
        case "FUP":
          return new NumericalInterval(
            arg.low >= 0 ? Math.ceil(arg.low) : Math.floor(arg.low),
            arg.high >= 0 ? Math.ceil(arg.high) : Math.floor(arg.high),
          );
        default:
          return NumericalInterval.TOP;
      }
    }
    const numMatch = src.slice(pos).match(/^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/);
    if (numMatch) {
      pos += numMatch[0].length;
      return NumericalInterval.const(Number.parseFloat(numMatch[0]));
    }
    return NumericalInterval.TOP;
  };

  const out = parseAddSub();
  skipWs();
  if (pos < src.length) return NumericalInterval.TOP;
  return out;
}

function parseWhileCondition(raw: string): ParsedCondition | null {
  const m = raw.match(/^#(\d+)\s+(LT|LE|GT|GE|EQ|NE|<=|>=|==|!=|<|>)\s+([+-]?(?:\d+\.?\d*|\.\d+))$/i);
  if (!m) return null;
  const paramNum = Number.parseInt(m[1] ?? "0", 10);
  const rawOp = (m[2] ?? "").toUpperCase();
  const bound = Number.parseFloat(m[3] ?? "0");
  if (!Number.isFinite(bound)) return null;

  let op: ParsedCondition["op"];
  switch (rawOp) {
    case "LT":
    case "<":
      op = "LT";
      break;
    case "LE":
    case "<=":
      op = "LE";
      break;
    case "GT":
    case ">":
      op = "GT";
      break;
    case "GE":
    case ">=":
      op = "GE";
      break;
    case "EQ":
    case "==":
      op = "EQ";
      break;
    case "NE":
    case "!=":
      op = "NE";
      break;
    default:
      return null;
  }
  return { paramNum, op, bound };
}

function conditionMayBeTrue(cond: ParsedCondition, iv: NumericalInterval): boolean {
  switch (cond.op) {
    case "LT":
      return iv.low < cond.bound;
    case "LE":
      return iv.low <= cond.bound;
    case "GT":
      return iv.high > cond.bound;
    case "GE":
      return iv.high >= cond.bound;
    case "EQ":
      return iv.contains(cond.bound);
    case "NE":
      return !(iv.isConstant() && iv.low === cond.bound);
  }
}

function conditionMustBeTrue(cond: ParsedCondition, iv: NumericalInterval): boolean {
  switch (cond.op) {
    case "LT":
      return iv.high < cond.bound;
    case "LE":
      return iv.high <= cond.bound;
    case "GT":
      return iv.low > cond.bound;
    case "GE":
      return iv.low >= cond.bound;
    case "EQ":
      return iv.isConstant() && iv.low === cond.bound;
    case "NE":
      return !iv.contains(cond.bound);
  }
}

function narrowIntervalForCondition(iv: NumericalInterval, cond: ParsedCondition, truth: boolean): NumericalInterval {
  const b = cond.bound;
  const effectiveOp = truth
    ? cond.op
    : cond.op === "LT"
      ? "GE"
      : cond.op === "LE"
        ? "GT"
        : cond.op === "GT"
          ? "LE"
          : cond.op === "GE"
            ? "LT"
            : cond.op === "EQ"
              ? "NE"
              : "EQ";

  switch (effectiveOp) {
    case "LT":
      return iv.meet(new NumericalInterval(-Infinity, b - 1e-9));
    case "LE":
      return iv.meet(new NumericalInterval(-Infinity, b));
    case "GT":
      return iv.meet(new NumericalInterval(b + 1e-9, Infinity));
    case "GE":
      return iv.meet(new NumericalInterval(b, Infinity));
    case "EQ":
      return iv.meet(NumericalInterval.const(b));
    case "NE":
      return iv;
  }
}

// =============================================================================
// CHC / CEGAR Alarm Builder Helpers
// =============================================================================

interface LinearLoopStep {
  paramDelta: number;
  axisDeltas: Map<"x" | "y" | "z", number>;
  axisAbs: Map<"x" | "y" | "z", number>;
  hasRapidZ?: number;
}

function extractSimpleLoopLinearStep(
  body: readonly ExecNode[],
  loopParamNum: number,
  initialDistanceMode: DistanceMode,
): LinearLoopStep | null {
  let paramDelta = 0;
  let distMode: DistanceMode = initialDistanceMode;
  let motionMode: MotionMode = "G00";
  const axisDeltas = new Map<"x" | "y" | "z", number>();
  const axisAbs = new Map<"x" | "y" | "z", number>();
  let hasRapidZ: number | undefined;

  for (const node of body) {
    if (node.kind === "while") return null;
    const b = node.block;
    if (b.blockDelete || b.isTapeMarker) continue;

    for (const pa of b.paramAssignments) {
      if (pa.paramNumber === loopParamNum) {
        const incMatch = pa.expression
          .replace(/\s+/g, "")
          .match(new RegExp(`^\\[?#${loopParamNum}([+-](?:\\d+\\.?\\d*|\\.\\d+))\\]?$`));
        if (!incMatch) return null;
        paramDelta += Number.parseFloat(incMatch[1] ?? "0");
      }
    }

    for (const g of b.gCodes) {
      if (g === "G90" || g === "G91") distMode = g;
      else if (g === "G00" || g === "G01" || g === "G02" || g === "G03") motionMode = g;
    }

    for (const w of b.words) {
      if (w.letter === "X" || w.letter === "Y" || w.letter === "Z") {
        if (w.expression || !Number.isFinite(w.value)) return null;
        const axisKey = w.letter.toLowerCase() as "x" | "y" | "z";
        if (distMode === "G91") {
          axisDeltas.set(axisKey, (axisDeltas.get(axisKey) ?? 0) + w.value);
          axisAbs.delete(axisKey);
        } else {
          axisAbs.set(axisKey, w.value);
          axisDeltas.delete(axisKey);
        }
        if (w.letter === "Z" && motionMode === "G00" && distMode === "G90") {
          hasRapidZ = w.value;
        }
      }
    }
  }

  return {
    paramDelta,
    axisDeltas,
    axisAbs,
    ...(hasRapidZ !== undefined ? { hasRapidZ } : {}),
  };
}

function makeDeltaEq(primedVar: string, unprimedVar: string, delta: number): NonlinearConstraint {
  return {
    expr: {
      kind: "sub",
      left: { kind: "var", name: primedVar },
      right: { kind: "var", name: unprimedVar },
    },
    rel: "==",
    rhs: delta,
  };
}

function makeGuardConstraint(varName: string, cond: ParsedCondition): NonlinearConstraint | null {
  const relMap: Record<ParsedCondition["op"], NonlinearConstraint["rel"] | null> = {
    LT: "<",
    LE: "<=",
    GT: ">",
    GE: ">=",
    EQ: "==",
    NE: null,
  };
  const rel = relMap[cond.op];
  if (!rel) return null;
  return {
    expr: { kind: "var", name: varName },
    rel,
    rhs: cond.bound,
  };
}

// =============================================================================
// Abstract State & Verification Engine
// =============================================================================

interface VerificationContext {
  program: GCodeProgram;
  subNodes: ReadonlyMap<number, ExecNode[]>;
  options: GcodeVerificationOptions;
  tsDomain: TypestateDomain;
  intervalDomain: IntervalDomain;
  dimOracle: DimensionalTheoryOracle;
  establishedUnit: "mm" | "in" | undefined;
  activeUnit: "mm" | "in";
  nextLitId: number;
  diagnostics: GcodeFormalDiagnostic[];
  emittedDiagKeys: Set<string>;
  maxX: NumericalInterval;
  maxY: NumericalInterval;
  maxZ: NumericalInterval;
  cegarAlarms: Array<{
    alarm: CfgAlarmSpec;
    code: GcodeFormalDiagnosticCode;
    line: number;
    column: number;
    startOffset: number;
    endOffset: number;
    axis?: "X" | "Y" | "Z" | undefined;
    bounds?: [number, number] | undefined;
  }>;
  alarmSeq: number;
}

interface ExecState {
  typestate: TypestateState;
  intervals: IntervalEnvironment;
  params: Map<number, NumericalInterval>;
  motionMode: MotionMode;
  planeMode: PlaneMode;
  distanceMode: DistanceMode;
  unitMode: UnitMode;
  hasExplicitUnit: boolean;
  hasMotion: boolean;
  hasProgramEnd: boolean;
  coolantLeakReported: boolean;
  subDepth: number;
}

function cloneExecState(s: ExecState): ExecState {
  return {
    typestate: s.typestate.clone(),
    intervals: s.intervals.clone(),
    params: new Map(s.params),
    motionMode: s.motionMode,
    planeMode: s.planeMode,
    distanceMode: s.distanceMode,
    unitMode: s.unitMode,
    hasExplicitUnit: s.hasExplicitUnit,
    hasMotion: s.hasMotion,
    hasProgramEnd: s.hasProgramEnd,
    coolantLeakReported: s.coolantLeakReported,
    subDepth: s.subDepth,
  };
}

function joinExecStates(
  a: ExecState,
  b: ExecState,
  tsDomain: TypestateDomain,
  intervalDomain: IntervalDomain,
  widenIntervals: boolean,
): ExecState {
  const mergedParams = new Map<number, NumericalInterval>();
  const allKeys = new Set<number>([...a.params.keys(), ...b.params.keys()]);
  for (const k of allKeys) {
    const va = a.params.get(k) ?? NumericalInterval.ZERO;
    const vb = b.params.get(k) ?? NumericalInterval.ZERO;
    mergedParams.set(k, widenIntervals ? va.widen(vb) : va.join(vb));
  }
  return {
    typestate: tsDomain.join(a.typestate, b.typestate),
    intervals: widenIntervals
      ? intervalDomain.widen(a.intervals, b.intervals)
      : intervalDomain.join(a.intervals, b.intervals),
    params: mergedParams,
    motionMode: b.motionMode,
    planeMode: b.planeMode,
    distanceMode: b.distanceMode,
    unitMode: b.unitMode,
    hasExplicitUnit: a.hasExplicitUnit || b.hasExplicitUnit,
    hasMotion: a.hasMotion || b.hasMotion,
    hasProgramEnd: a.hasProgramEnd || b.hasProgramEnd,
    coolantLeakReported: a.coolantLeakReported || b.coolantLeakReported,
    subDepth: a.subDepth,
  };
}

function execStatesEqual(
  a: ExecState,
  b: ExecState,
  tsDomain: TypestateDomain,
  intervalDomain: IntervalDomain,
): boolean {
  if (!tsDomain.equals(a.typestate, b.typestate)) return false;
  if (!intervalDomain.equals(a.intervals, b.intervals)) return false;
  if (a.params.size !== b.params.size) return false;
  for (const [k, va] of a.params) {
    const vb = b.params.get(k);
    if (!vb || !va.equals(vb)) return false;
  }
  return true;
}

function addDiagnostic(ctx: VerificationContext, diag: GcodeFormalDiagnostic): void {
  const key = `${diag.code}:${diag.line}:${diag.message}`;
  if (ctx.emittedDiagKeys.has(key)) return;
  ctx.emittedDiagKeys.add(key);
  ctx.diagnostics.push(diag);
}

function checkUnitWithOracle(
  ctx: VerificationContext,
  unit: "mm" | "in",
  block: GCodeBlock,
  isExplicitSwitch: boolean,
  state: ExecState,
): void {
  const vec = unit === "in" ? GCODE_LENGTH_IN : GCODE_LENGTH_MM;

  if (ctx.establishedUnit === undefined) {
    if (!state.hasMotion || !isExplicitSwitch) {
      ctx.establishedUnit = unit;
      ctx.activeUnit = unit;
      ctx.dimOracle.assertLiteral({
        id: ctx.nextLitId++,
        predicate: "dimension",
        args: ["program_unit", vec],
        isNegated: false,
      });
      return;
    }
    // Motion already occurred in default mm before explicit G20 switch
    ctx.establishedUnit = "mm";
    ctx.dimOracle.assertLiteral({
      id: ctx.nextLitId++,
      predicate: "dimension",
      args: ["program_unit", GCODE_LENGTH_MM],
      isNegated: false,
    });
  }

  const blockVar = `block_unit_${ctx.nextLitId}`;
  ctx.dimOracle.pushLevel();
  ctx.dimOracle.assertLiteral({
    id: ctx.nextLitId++,
    predicate: "dimension",
    args: [blockVar, vec],
    isNegated: false,
  });
  ctx.dimOracle.assertLiteral({
    id: ctx.nextLitId++,
    predicate: "equal",
    args: ["program_unit", blockVar],
    isNegated: false,
  });
  const sat = ctx.dimOracle.checkSat();
  ctx.dimOracle.popLevel();

  if (!sat.isSat) {
    const msg =
      ctx.options.expectedUnit && ctx.options.expectedUnit !== unit
        ? `Unit mismatch: block specifies '${unit === "in" ? "G20" : "G21"}' (${unit}), expected '${ctx.options.expectedUnit}'.`
        : `Mid-program unit switch to '${unit === "in" ? "G20 (inch)" : "G21 (mm)"}' conflicts with active unit '${ctx.establishedUnit}'.`;
    addDiagnostic(ctx, {
      code: "GCODE_UNIT_MISMATCH",
      severity: "error",
      message: msg,
      line: block.line,
      column: 1,
      startOffset: block.startOffset,
      endOffset: block.endOffset,
      details: {
        activeUnit: ctx.establishedUnit,
        commandedUnit: unit,
        oracleConflict: sat.conflict?.explanation,
      },
    });
  } else {
    ctx.activeUnit = unit;
  }
}

function checkAxisEnvelope(
  ctx: VerificationContext,
  axis: "X" | "Y" | "Z",
  ival: NumericalInterval,
  bounds: [number, number],
  line: number,
  column: number,
  startOffset: number,
  endOffset: number,
): void {
  const [minBound, maxBound] = bounds;
  if (ival.low < minBound - 1e-9 || ival.high > maxBound + 1e-9) {
    addDiagnostic(ctx, {
      code: "GCODE_ENVELOPE_VIOLATION",
      severity: "error",
      message: `Axis '${axis}' interval ${ival.toString()} exceeds configured work envelope [${minBound}, ${maxBound}].`,
      line,
      column,
      startOffset,
      endOffset,
      details: {
        axis,
        interval: [ival.low, ival.high],
        envelope: bounds,
      },
    });
  }
}

function expandArcExtrema(
  ctx: VerificationContext,
  curX: NumericalInterval,
  curY: NumericalInterval,
  curZ: NumericalInterval,
  nextX: NumericalInterval,
  nextY: NumericalInterval,
  nextZ: NumericalInterval,
  wordMap: ReadonlyMap<string, NumericalInterval>,
  plane: PlaneMode,
): void {
  if (!curX.isConstant() || !curY.isConstant() || !curZ.isConstant()) return;
  if (!nextX.isConstant() || !nextY.isConstant() || !nextZ.isConstant()) return;

  const iVal = wordMap.get("I");
  const jVal = wordMap.get("J");
  const kVal = wordMap.get("K");
  if ((iVal && !iVal.isConstant()) || (jVal && !jVal.isConstant()) || (kVal && !kVal.isConstant())) return;
  if (!iVal && !jVal && !kVal) return;

  const di = iVal?.low ?? 0;
  const dj = jVal?.low ?? 0;
  const dk = kVal?.low ?? 0;

  if (plane === "G17") {
    const r = Math.hypot(di, dj);
    if (r > 1e-9) {
      const cx = curX.low + di;
      const cy = curY.low + dj;
      if (nextX.low === curX.low && nextY.low === curY.low) {
        ctx.maxX = ctx.maxX.join(new NumericalInterval(cx - r, cx + r));
        ctx.maxY = ctx.maxY.join(new NumericalInterval(cy - r, cy + r));
      }
    }
  } else if (plane === "G18") {
    const r = Math.hypot(dk, di);
    if (r > 1e-9 && nextX.low === curX.low && nextZ.low === curZ.low) {
      const cx = curX.low + di;
      const cz = curZ.low + dk;
      ctx.maxX = ctx.maxX.join(new NumericalInterval(cx - r, cx + r));
      ctx.maxZ = ctx.maxZ.join(new NumericalInterval(cz - r, cz + r));
    }
  } else if (plane === "G19") {
    const r = Math.hypot(dj, dk);
    if (r > 1e-9 && nextY.low === curY.low && nextZ.low === curZ.low) {
      const cy = curY.low + dj;
      const cz = curZ.low + dk;
      ctx.maxY = ctx.maxY.join(new NumericalInterval(cy - r, cy + r));
      ctx.maxZ = ctx.maxZ.join(new NumericalInterval(cz - r, cz + r));
    }
  }
}

function stepBlock(ctx: VerificationContext, state: ExecState, block: GCodeBlock): void {
  if (block.blockDelete || block.isTapeMarker) return;

  // 1. Evaluate # parameter assignments
  for (const pa of block.paramAssignments) {
    const ival = evalGCodeIntervalExpr(pa.expression, state.params);
    state.params.set(pa.paramNumber, ival);
  }

  // 2. Collect non-G/M words as NumericalIntervals
  const wordIntervals = new Map<string, NumericalInterval>();
  for (const w of block.words) {
    if (w.letter === "G" || w.letter === "M") continue;
    if (w.expression) {
      wordIntervals.set(w.letter, evalGCodeIntervalExpr(w.expression, state.params));
    } else if (Number.isFinite(w.value)) {
      wordIntervals.set(w.letter, NumericalInterval.const(w.value));
    }
  }

  // 3. Check unit codes (G20 / G21) in same block or across blocks
  const hasG20 = block.gCodes.includes("G20");
  const hasG21 = block.gCodes.includes("G21");
  if (hasG20 && hasG21) {
    addDiagnostic(ctx, {
      code: "GCODE_UNIT_MISMATCH",
      severity: "error",
      message: "Conflicting unit modes 'G20' (inch) and 'G21' (mm) specified in the same block.",
      line: block.line,
      column: 1,
      startOffset: block.startOffset,
      endOffset: block.endOffset,
    });
  } else if (hasG20 || hasG21) {
    const nextUnit: "mm" | "in" = hasG20 ? "in" : "mm";
    const isSwitch = state.hasExplicitUnit && nextUnit !== (state.unitMode === "G20" ? "in" : "mm");
    checkUnitWithOracle(ctx, nextUnit, block, isSwitch || state.hasMotion, state);
    state.unitMode = hasG20 ? "G20" : "G21";
    state.hasExplicitUnit = true;
  }

  // 4. Update modal G-codes
  for (const g of block.gCodes) {
    if (g === "G17" || g === "G18" || g === "G19") {
      state.planeMode = g;
    } else if (g === "G90" || g === "G91") {
      state.distanceMode = g;
    } else if (g === "G00" || g === "G01" || g === "G02" || g === "G03" || g === "G80" || CANNED_DRILL_CODES.has(g)) {
      state.motionMode = g as MotionMode;
    }
  }

  // 5. Process M-codes via TypestateDomain
  let subCallTarget: number | undefined;
  let subCallRepeats = 1;

  for (const m of block.mCodes) {
    if (m === "M03") {
      state.typestate = ctx.tsDomain.transition(
        state.typestate,
        SPINDLE_RESOURCE_ID,
        GCODE_SPINDLE_PROTOCOL,
        "m3_cw",
      ).state;
    } else if (m === "M04") {
      state.typestate = ctx.tsDomain.transition(
        state.typestate,
        SPINDLE_RESOURCE_ID,
        GCODE_SPINDLE_PROTOCOL,
        "m4_ccw",
      ).state;
    } else if (m === "M05") {
      state.typestate = ctx.tsDomain.transition(
        state.typestate,
        SPINDLE_RESOURCE_ID,
        GCODE_SPINDLE_PROTOCOL,
        "m5_stop",
      ).state;
    } else if (m === "M06") {
      const res = ctx.tsDomain.transition(state.typestate, SPINDLE_RESOURCE_ID, GCODE_SPINDLE_PROTOCOL, "tool_change");
      state.typestate = res.state;
      for (const v of res.violations) {
        addDiagnostic(ctx, {
          code: "GCODE_TOOLCHANGE_SPINDLE_ON",
          severity: "error",
          message: v.message,
          line: block.line,
          column: 1,
          startOffset: block.startOffset,
          endOffset: block.endOffset,
          details: { states: v.currentStates, kind: v.kind },
        });
      }
    } else if (m === "M08") {
      state.typestate = ctx.tsDomain.transition(
        state.typestate,
        COOLANT_RESOURCE_ID,
        GCODE_COOLANT_PROTOCOL,
        "m8_flood_on",
      ).state;
    } else if (m === "M07") {
      state.typestate = ctx.tsDomain.transition(
        state.typestate,
        COOLANT_RESOURCE_ID,
        GCODE_COOLANT_PROTOCOL,
        "m7_mist_on",
      ).state;
    } else if (m === "M09") {
      state.typestate = ctx.tsDomain.transition(
        state.typestate,
        COOLANT_RESOURCE_ID,
        GCODE_COOLANT_PROTOCOL,
        "m9_off",
      ).state;
    } else if (m === "M02" || m === "M30") {
      state.hasProgramEnd = true;
      const coolantCheck = ctx.tsDomain.transition(
        state.typestate,
        COOLANT_RESOURCE_ID,
        GCODE_COOLANT_PROTOCOL,
        "program_end",
      );
      for (const v of coolantCheck.violations) {
        state.coolantLeakReported = true;
        addDiagnostic(ctx, {
          code: "GCODE_COOLANT_LEAK",
          severity: "error",
          message: v.message,
          line: block.line,
          column: 1,
          startOffset: block.startOffset,
          endOffset: block.endOffset,
          details: { states: v.currentStates, kind: v.kind },
        });
      }
      state.typestate = ctx.tsDomain.transition(
        coolantCheck.state,
        SPINDLE_RESOURCE_ID,
        GCODE_SPINDLE_PROTOCOL,
        "m5_stop",
      ).state;
    } else if (m === "M98") {
      const pVal = wordIntervals.get("P");
      if (pVal && pVal.isConstant()) {
        subCallTarget = Math.round(pVal.low);
        const lVal = wordIntervals.get("L");
        subCallRepeats = lVal && lVal.isConstant() ? Math.max(1, Math.round(lVal.low)) : 1;
      }
    }
  }

  // 6. Axis motion & geometric/safety verification
  const hasX = wordIntervals.has("X");
  const hasY = wordIntervals.has("Y");
  const hasZ = wordIntervals.has("Z");
  const hasXYZ = hasX || hasY || hasZ;
  const isHomeReturn = block.gCodes.includes("G28");
  const isDwell = block.gCodes.includes("G04");

  const curX = state.intervals.get("X");
  const curY = state.intervals.get("Y");
  const curZ = state.intervals.get("Z");

  if (isHomeReturn) {
    const nextX = hasX || !hasXYZ ? NumericalInterval.ZERO : curX;
    const nextY = hasY || !hasXYZ ? NumericalInterval.ZERO : curY;
    const nextZ = hasZ || !hasXYZ ? NumericalInterval.ZERO : curZ;
    state.intervals = state.intervals.set("X", nextX).set("Y", nextY).set("Z", nextZ);
    ctx.maxX = ctx.maxX.join(nextX);
    ctx.maxY = ctx.maxY.join(nextY);
    ctx.maxZ = ctx.maxZ.join(nextZ);
    if (ctx.options.envelope?.x && (hasX || !hasXYZ)) {
      checkAxisEnvelope(ctx, "X", nextX, ctx.options.envelope.x, block.line, 1, block.startOffset, block.endOffset);
    }
    if (ctx.options.envelope?.y && (hasY || !hasXYZ)) {
      checkAxisEnvelope(ctx, "Y", nextY, ctx.options.envelope.y, block.line, 1, block.startOffset, block.endOffset);
    }
    if (ctx.options.envelope?.z && (hasZ || !hasXYZ)) {
      checkAxisEnvelope(ctx, "Z", nextZ, ctx.options.envelope.z, block.line, 1, block.startOffset, block.endOffset);
    }
  } else if (!isDwell && hasXYZ) {
    if (!state.hasMotion && !state.hasExplicitUnit) {
      checkUnitWithOracle(ctx, "mm", block, false, state);
    }
    state.hasMotion = true;

    const xWord = wordIntervals.get("X");
    const yWord = wordIntervals.get("Y");
    const zWord = wordIntervals.get("Z");

    const nextX = xWord ? (state.distanceMode === "G91" ? curX.add(xWord) : xWord) : curX;
    const nextY = yWord ? (state.distanceMode === "G91" ? curY.add(yWord) : yWord) : curY;
    const nextZ = zWord ? (state.distanceMode === "G91" ? curZ.add(zWord) : zWord) : curZ;

    // 6a. Cutting move with spindle off (TypestateDomain)
    if (CUTTING_MOTION_CODES.has(state.motionMode)) {
      const cutRes = ctx.tsDomain.transition(state.typestate, SPINDLE_RESOURCE_ID, GCODE_SPINDLE_PROTOCOL, "cut_move");
      state.typestate = cutRes.state;
      for (const v of cutRes.violations) {
        addDiagnostic(ctx, {
          code: "GCODE_SPINDLE_OFF_CUT",
          severity: "error",
          message: v.message,
          line: block.line,
          column: 1,
          startOffset: block.startOffset,
          endOffset: block.endOffset,
          details: { motionMode: state.motionMode, states: v.currentStates, kind: v.kind },
        });
      }
    }

    // 6b. Rapid plunge collision check (G00 Z < 0)
    if (ctx.options.verifySafeZ !== false && state.motionMode === "G00" && hasZ) {
      if (nextZ.low < 0 && nextZ.low < curZ.high) {
        addDiagnostic(ctx, {
          code: "GCODE_RAPID_COLLISION",
          severity: "error",
          message: `Rapid move 'G00' plunges below part top (Z = ${nextZ.toString()} ${ctx.activeUnit} < 0). Potential tool-workpiece collision.`,
          line: block.line,
          column: 1,
          startOffset: block.startOffset,
          endOffset: block.endOffset,
          details: { zInterval: [nextZ.low, nextZ.high], unit: ctx.activeUnit },
        });
      }
    }

    // 6c. Update intervals & maxCoordinates
    state.intervals = state.intervals.set("X", nextX).set("Y", nextY).set("Z", nextZ);
    ctx.maxX = ctx.maxX.join(nextX);
    ctx.maxY = ctx.maxY.join(nextY);
    ctx.maxZ = ctx.maxZ.join(nextZ);

    if (state.motionMode === "G02" || state.motionMode === "G03") {
      expandArcExtrema(ctx, curX, curY, curZ, nextX, nextY, nextZ, wordIntervals, state.planeMode);
    }

    // 6d. Work envelope check
    if (ctx.options.envelope) {
      if (hasX && ctx.options.envelope.x) {
        checkAxisEnvelope(ctx, "X", nextX, ctx.options.envelope.x, block.line, 1, block.startOffset, block.endOffset);
        if (Number.isFinite(nextX.low) && Number.isFinite(nextX.high)) {
          ctx.cegarAlarms.push({
            alarm: {
              id: `gcode_env_x_${ctx.alarmSeq++}`,
              kind: "assertion",
              nodeId: `block_${block.line}`,
              line: block.line,
              message: `Envelope check X in [${ctx.options.envelope.x[0]}, ${ctx.options.envelope.x[1]}]`,
              variables: ["x"],
              initConstraints: [
                { expr: { kind: "var", name: "x" }, rel: ">=", rhs: nextX.low },
                { expr: { kind: "var", name: "x" }, rel: "<=", rhs: nextX.high },
              ],
              transitionConstraints: [makeDeltaEq("x_prime", "x", 0)],
              safetyCondition: [
                { expr: { kind: "var", name: "x" }, rel: ">=", rhs: ctx.options.envelope.x[0] },
                { expr: { kind: "var", name: "x" }, rel: "<=", rhs: ctx.options.envelope.x[1] },
              ],
            },
            code: "GCODE_ENVELOPE_VIOLATION",
            line: block.line,
            column: 1,
            startOffset: block.startOffset,
            endOffset: block.endOffset,
            axis: "X",
            bounds: ctx.options.envelope.x,
          });
        }
      }
      if (hasY && ctx.options.envelope.y) {
        checkAxisEnvelope(ctx, "Y", nextY, ctx.options.envelope.y, block.line, 1, block.startOffset, block.endOffset);
        if (Number.isFinite(nextY.low) && Number.isFinite(nextY.high)) {
          ctx.cegarAlarms.push({
            alarm: {
              id: `gcode_env_y_${ctx.alarmSeq++}`,
              kind: "assertion",
              nodeId: `block_${block.line}`,
              line: block.line,
              message: `Envelope check Y in [${ctx.options.envelope.y[0]}, ${ctx.options.envelope.y[1]}]`,
              variables: ["y"],
              initConstraints: [
                { expr: { kind: "var", name: "y" }, rel: ">=", rhs: nextY.low },
                { expr: { kind: "var", name: "y" }, rel: "<=", rhs: nextY.high },
              ],
              transitionConstraints: [makeDeltaEq("y_prime", "y", 0)],
              safetyCondition: [
                { expr: { kind: "var", name: "y" }, rel: ">=", rhs: ctx.options.envelope.y[0] },
                { expr: { kind: "var", name: "y" }, rel: "<=", rhs: ctx.options.envelope.y[1] },
              ],
            },
            code: "GCODE_ENVELOPE_VIOLATION",
            line: block.line,
            column: 1,
            startOffset: block.startOffset,
            endOffset: block.endOffset,
            axis: "Y",
            bounds: ctx.options.envelope.y,
          });
        }
      }
      if (hasZ && ctx.options.envelope.z) {
        checkAxisEnvelope(ctx, "Z", nextZ, ctx.options.envelope.z, block.line, 1, block.startOffset, block.endOffset);
        if (Number.isFinite(nextZ.low) && Number.isFinite(nextZ.high)) {
          ctx.cegarAlarms.push({
            alarm: {
              id: `gcode_env_z_${ctx.alarmSeq++}`,
              kind: "assertion",
              nodeId: `block_${block.line}`,
              line: block.line,
              message: `Envelope check Z in [${ctx.options.envelope.z[0]}, ${ctx.options.envelope.z[1]}]`,
              variables: ["z"],
              initConstraints: [
                { expr: { kind: "var", name: "z" }, rel: ">=", rhs: nextZ.low },
                { expr: { kind: "var", name: "z" }, rel: "<=", rhs: nextZ.high },
              ],
              transitionConstraints: [makeDeltaEq("z_prime", "z", 0)],
              safetyCondition: [
                { expr: { kind: "var", name: "z" }, rel: ">=", rhs: ctx.options.envelope.z[0] },
                { expr: { kind: "var", name: "z" }, rel: "<=", rhs: ctx.options.envelope.z[1] },
              ],
            },
            code: "GCODE_ENVELOPE_VIOLATION",
            line: block.line,
            column: 1,
            startOffset: block.startOffset,
            endOffset: block.endOffset,
            axis: "Z",
            bounds: ctx.options.envelope.z,
          });
        }
      }
    }
  }

  // 7. Follow subprogram call M98 Pxxxx Lnn
  if (subCallTarget !== undefined && state.subDepth < MAX_SUBPROGRAM_DEPTH) {
    const subBody = ctx.subNodes.get(subCallTarget);
    if (subBody) {
      state.subDepth += 1;
      if (subCallRepeats <= MAX_SUBPROGRAM_UNROLL) {
        for (let rep = 0; rep < subCallRepeats; rep++) {
          executeNodeList(ctx, state, subBody);
          if (state.hasProgramEnd) break;
        }
      } else {
        // Abstract join/widen for high-repetition subprogram calls
        let cur = cloneExecState(state);
        for (let iter = 0; iter < 4; iter++) {
          const prev = cloneExecState(cur);
          executeNodeList(ctx, cur, subBody);
          cur = joinExecStates(prev, cur, ctx.tsDomain, ctx.intervalDomain, iter >= 1);
          if (execStatesEqual(prev, cur, ctx.tsDomain, ctx.intervalDomain)) break;
        }
        state.typestate = cur.typestate;
        state.intervals = cur.intervals;
        state.params = cur.params;
      }
      state.subDepth -= 1;
    }
  }
}

function enqueueWhileCegarAlarms(
  ctx: VerificationContext,
  node: WhileExecNode,
  cond: ParsedCondition,
  entryState: ExecState,
): void {
  const stepInfo = extractSimpleLoopLinearStep(node.body, cond.paramNum, entryState.distanceMode);
  if (!stepInfo || stepInfo.paramDelta === 0) return;

  const guard = makeGuardConstraint(`p${cond.paramNum}`, cond);
  if (!guard) return;

  const initParam = entryState.params.get(cond.paramNum) ?? NumericalInterval.ZERO;
  if (!Number.isFinite(initParam.low) || !Number.isFinite(initParam.high)) return;

  const axes: Array<{ key: "x" | "y" | "z"; label: "X" | "Y" | "Z" }> = [
    { key: "x", label: "X" },
    { key: "y", label: "Y" },
    { key: "z", label: "Z" },
  ];

  for (const ax of axes) {
    const bounds = ctx.options.envelope?.[ax.key];
    const delta = stepInfo.axisDeltas.get(ax.key);
    if (!bounds || delta === undefined) continue;
    const initAxis = entryState.intervals.get(ax.label);
    if (!Number.isFinite(initAxis.low) || !Number.isFinite(initAxis.high)) continue;

    const pVar = `p${cond.paramNum}`;
    const aVar = ax.key;
    ctx.cegarAlarms.push({
      alarm: {
        id: `gcode_while_env_${ax.key}_${ctx.alarmSeq++}`,
        kind: "assertion",
        nodeId: `while_${node.line}`,
        line: node.line,
        message: `WHILE loop envelope check for '${ax.label}' in [${bounds[0]}, ${bounds[1]}]`,
        variables: [pVar, aVar],
        initConstraints: [
          { expr: { kind: "var", name: pVar }, rel: ">=", rhs: initParam.low },
          { expr: { kind: "var", name: pVar }, rel: "<=", rhs: initParam.high },
          { expr: { kind: "var", name: aVar }, rel: ">=", rhs: initAxis.low },
          { expr: { kind: "var", name: aVar }, rel: "<=", rhs: initAxis.high },
        ],
        transitionConstraints: [
          guard,
          makeDeltaEq(`${pVar}_prime`, pVar, stepInfo.paramDelta),
          makeDeltaEq(`${aVar}_prime`, aVar, delta),
        ],
        safetyCondition: [
          { expr: { kind: "var", name: aVar }, rel: ">=", rhs: bounds[0] },
          { expr: { kind: "var", name: aVar }, rel: "<=", rhs: bounds[1] },
        ],
      },
      code: "GCODE_ENVELOPE_VIOLATION",
      line: node.line,
      column: node.column,
      startOffset: node.startOffset,
      endOffset: node.endOffset,
      axis: ax.label,
      bounds,
    });
  }
}

function executeWhileNode(ctx: VerificationContext, state: ExecState, node: WhileExecNode): void {
  const cond = parseWhileCondition(node.conditionRaw);

  if (cond) {
    enqueueWhileCegarAlarms(ctx, node, cond, state);
  }

  // Try exact bounded simulation up to MAX_BOUNDED_LOOP_ITERATIONS when loop variable is concrete
  if (cond) {
    const initVal = state.params.get(cond.paramNum) ?? NumericalInterval.ZERO;
    if (initVal.isConstant()) {
      const probe = cloneExecState(state);
      let iters = 0;
      let exactSuccess = true;

      while (iters < MAX_BOUNDED_LOOP_ITERATIONS) {
        const curParam = probe.params.get(cond.paramNum) ?? NumericalInterval.ZERO;
        if (!conditionMayBeTrue(cond, curParam)) {
          break;
        }
        if (!curParam.isConstant() || !conditionMustBeTrue(cond, curParam)) {
          exactSuccess = false;
          break;
        }
        executeNodeList(ctx, probe, node.body);
        iters++;
        if (probe.hasProgramEnd) break;
      }

      const finalParam = probe.params.get(cond.paramNum) ?? NumericalInterval.ZERO;
      if (exactSuccess && (!conditionMayBeTrue(cond, finalParam) || probe.hasProgramEnd)) {
        state.typestate = probe.typestate;
        state.intervals = probe.intervals;
        state.params = probe.params;
        state.motionMode = probe.motionMode;
        state.planeMode = probe.planeMode;
        state.distanceMode = probe.distanceMode;
        state.unitMode = probe.unitMode;
        state.hasExplicitUnit = probe.hasExplicitUnit;
        state.hasMotion = probe.hasMotion;
        state.hasProgramEnd = probe.hasProgramEnd;
        state.coolantLeakReported = probe.coolantLeakReported;
        return;
      }
    }
  }

  // Fallback: IntervalDomain widening + TypestateDomain fixpoint iteration
  let inv = cloneExecState(state);
  for (let iter = 0; iter < 8; iter++) {
    const bodyState = cloneExecState(inv);
    if (cond) {
      const p = bodyState.params.get(cond.paramNum) ?? NumericalInterval.ZERO;
      if (!conditionMayBeTrue(cond, p)) break;
      bodyState.params.set(cond.paramNum, narrowIntervalForCondition(p, cond, true));
    }
    executeNodeList(ctx, bodyState, node.body);
    const nextInv = joinExecStates(inv, bodyState, ctx.tsDomain, ctx.intervalDomain, iter >= 1);
    if (execStatesEqual(inv, nextInv, ctx.tsDomain, ctx.intervalDomain)) {
      inv = nextInv;
      break;
    }
    inv = nextInv;
  }

  if (cond) {
    const p = inv.params.get(cond.paramNum) ?? NumericalInterval.ZERO;
    const narrowedExit = narrowIntervalForCondition(p, cond, false);
    if (!narrowedExit.isBottom()) {
      inv.params.set(cond.paramNum, narrowedExit);
    }
  }

  state.typestate = inv.typestate;
  state.intervals = inv.intervals;
  state.params = inv.params;
  state.motionMode = inv.motionMode;
  state.planeMode = inv.planeMode;
  state.distanceMode = inv.distanceMode;
  state.unitMode = inv.unitMode;
  state.hasExplicitUnit = inv.hasExplicitUnit;
  state.hasMotion = inv.hasMotion;
  state.hasProgramEnd = inv.hasProgramEnd;
  state.coolantLeakReported = inv.coolantLeakReported;
}

function executeNodeList(ctx: VerificationContext, state: ExecState, nodes: readonly ExecNode[]): void {
  for (const node of nodes) {
    if (state.hasProgramEnd) break;
    if (node.kind === "block") {
      stepBlock(ctx, state, node.block);
    } else {
      executeWhileNode(ctx, state, node);
    }
  }
}

// =============================================================================
// Public Entry Point
// =============================================================================

/**
 * Runs formal static verification over an RS-274 / ISO 6983 G-code program using:
 * - `TypestateDomain` (`GCODE_SPINDLE_PROTOCOL` & `GCODE_COOLANT_PROTOCOL`)
 * - `IntervalDomain` + `runCegarRefinement` (coordinate bounds, `G90`/`G91`, `WHILE`/`DO` loops, rapid safe-Z)
 * - `DimensionalTheoryOracle` (`G20` inch vs `G21` mm consistency)
 */
export function verifyGcodeFormal(source: string, options: GcodeVerificationOptions = {}): GcodeVerificationResult {
  const { program, mainNodes, subNodes, lineCount } = parseProgramWithLoops(source);

  const tsDomain = new TypestateDomain([GCODE_SPINDLE_PROTOCOL, GCODE_COOLANT_PROTOCOL]);
  const intervalDomain = new IntervalDomain();
  const dimOracle = new DimensionalTheoryOracle();

  let initTs = tsDomain.empty();
  initTs = tsDomain.initResource(initTs, SPINDLE_RESOURCE_ID, GCODE_SPINDLE_PROTOCOL);
  initTs = tsDomain.initResource(initTs, COOLANT_RESOURCE_ID, GCODE_COOLANT_PROTOCOL);

  const initIntervals = intervalDomain
    .top()
    .set("X", NumericalInterval.ZERO)
    .set("Y", NumericalInterval.ZERO)
    .set("Z", NumericalInterval.ZERO);

  const ctx: VerificationContext = {
    program,
    subNodes,
    options,
    tsDomain,
    intervalDomain,
    dimOracle,
    establishedUnit: options.expectedUnit,
    activeUnit: options.expectedUnit ?? "mm",
    nextLitId: 1,
    diagnostics: [],
    emittedDiagKeys: new Set(),
    maxX: NumericalInterval.ZERO,
    maxY: NumericalInterval.ZERO,
    maxZ: NumericalInterval.ZERO,
    cegarAlarms: [],
    alarmSeq: 1,
  };

  if (options.expectedUnit) {
    dimOracle.assertLiteral({
      id: ctx.nextLitId++,
      predicate: "dimension",
      args: ["program_unit", options.expectedUnit === "in" ? GCODE_LENGTH_IN : GCODE_LENGTH_MM],
      isNegated: false,
    });
  }

  const state: ExecState = {
    typestate: initTs,
    intervals: initIntervals,
    params: new Map(),
    motionMode: "G00",
    planeMode: "G17",
    distanceMode: "G90",
    unitMode: options.expectedUnit === "in" ? "G20" : "G21",
    hasExplicitUnit: false,
    hasMotion: false,
    hasProgramEnd: false,
    coolantLeakReported: false,
    subDepth: 0,
  };

  executeNodeList(ctx, state, mainNodes);

  // Check scope exit on coolant resource if program ended without M02/M30
  if (!state.coolantLeakReported) {
    const scopeViolations = tsDomain.checkScopeExit(state.typestate);
    for (const v of scopeViolations) {
      if (v.resourceId === COOLANT_RESOURCE_ID) {
        const lastBlock = program.blocks[program.blocks.length - 1];
        addDiagnostic(ctx, {
          code: "GCODE_COOLANT_LEAK",
          severity: "error",
          message: v.message,
          line: lastBlock?.line ?? 1,
          column: 1,
          startOffset: lastBlock?.startOffset ?? 0,
          endOffset: lastBlock?.endOffset ?? 0,
          details: { states: v.currentStates, kind: v.kind },
        });
      }
    }
  }

  // Run Level 2 CHC CEGAR verification over collected envelope / loop alarms
  let cegarReport: CegarRefinementReport | undefined;
  if (ctx.cegarAlarms.length > 0) {
    cegarReport = runCegarRefinement(
      ctx.cegarAlarms.map((a) => a.alarm),
      { maxFrames: 15, maxIterations: 10 },
    );

    for (let i = 0; i < ctx.cegarAlarms.length; i++) {
      const rec = ctx.cegarAlarms[i];
      const outcome = cegarReport.outcomes[i];
      if (!rec || !outcome) continue;
      if (outcome.classification === "red") {
        const witnessEntries = Object.entries(outcome.counterexample ?? {});
        const witnessText =
          witnessEntries.length > 0 ? ` [CHC witness: ${witnessEntries.map(([k, v]) => `${k}=${v}`).join(", ")}]` : "";
        const boundsText = rec.bounds ? ` [${rec.bounds[0]}, ${rec.bounds[1]}]` : "";
        addDiagnostic(ctx, {
          code: rec.code,
          severity: "error",
          message: `Axis '${rec.axis ?? "Z"}' violates work envelope${boundsText}${witnessText}.`,
          line: rec.line,
          column: rec.column,
          startOffset: rec.startOffset,
          endOffset: rec.endOffset,
          details: {
            axis: rec.axis,
            envelope: rec.bounds,
            counterexample: outcome.counterexample,
          },
        });
      }
    }
  }

  return {
    verified: ctx.diagnostics.length === 0,
    linesChecked: lineCount,
    units: ctx.establishedUnit ?? ctx.activeUnit,
    maxCoordinates: {
      x: [ctx.maxX.low, ctx.maxX.high],
      y: [ctx.maxY.low, ctx.maxY.high],
      z: [ctx.maxZ.low, ctx.maxZ.high],
    },
    diagnostics: ctx.diagnostics,
    ...(cegarReport !== undefined ? { cegarReport } : {}),
  };
}
