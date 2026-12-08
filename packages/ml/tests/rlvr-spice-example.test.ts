// SPDX-License-Identifier: AGPL-3.0-or-later

import { parseModelScriptYaml, redactManifestForAgent, type RlvrGateSpec } from "@modelscript/runtime";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  detectRewardHacking,
  projectAgentWorkspace,
  runPublishAntiHackCi,
  sampleProceduralParams,
  type RlvrDiagnostic,
  type RlvrGateExecutionContext,
  type RlvrGateExecutor,
  type RlvrGateResult,
} from "../src/index.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const EXAMPLE_DIR = path.resolve(__dirname, "../../examples/rlvr-active-filter");

function loadWorkspaceFiles(rootDir: string, relPrefix = ""): Record<string, string> {
  const result: Record<string, string> = {};
  for (const entry of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const abs = path.join(rootDir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      Object.assign(result, loadWorkspaceFiles(abs, rel));
    } else if (entry.isFile()) {
      result[rel] = fs.readFileSync(abs, "utf-8");
    }
  }
  return result;
}

// ─────────────────────────────────────────────────────────────────────────────
// Lightweight SPICE Netlist Parser & Complex MNA Small-Signal AC Solver
// ─────────────────────────────────────────────────────────────────────────────

interface SpiceElement {
  kind: "R" | "C" | "L" | "E";
  name: string;
  nodes: string[];
  value: number;
}

interface ParsedSubckt {
  name: string;
  ports: string[];
  params: Record<string, number>;
  elements: SpiceElement[];
  hasEnds: boolean;
}

const SPICE_SUFFIX: Record<string, number> = {
  f: 1e-15,
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  m: 1e-3,
  k: 1e3,
  meg: 1e6,
  g: 1e9,
  t: 1e12,
};

function parseSpiceNumber(raw: string): number {
  const s = raw.trim().toLowerCase();
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)(meg|[fpnumkgt])?/.exec(s);
  if (!m) return Number.NaN;
  const base = Number(m[1]);
  const mult = m[2] ? (SPICE_SUFFIX[m[2]] ?? 1) : 1;
  return base * mult;
}

function evalSpiceExpr(expr: string, env: Record<string, number>): number {
  const cleaned = expr
    .trim()
    .replace(/^\{|\}$/g, "")
    .trim();
  let pos = 0;

  function skipWs(): void {
    while (pos < cleaned.length && /\s/.test(cleaned[pos]!)) pos++;
  }

  function parseAddSub(): number {
    let left = parseMulDiv();
    for (;;) {
      skipWs();
      const ch = cleaned[pos];
      if (ch === "+") {
        pos++;
        left += parseMulDiv();
      } else if (ch === "-") {
        pos++;
        left -= parseMulDiv();
      } else {
        break;
      }
    }
    return left;
  }

  function parseMulDiv(): number {
    let left = parseUnary();
    for (;;) {
      skipWs();
      const ch = cleaned[pos];
      if (ch === "*") {
        pos++;
        left *= parseUnary();
      } else if (ch === "/") {
        pos++;
        left /= parseUnary();
      } else {
        break;
      }
    }
    return left;
  }

  function parseUnary(): number {
    skipWs();
    if (cleaned[pos] === "+") {
      pos++;
      return parseUnary();
    }
    if (cleaned[pos] === "-") {
      pos++;
      return -parseUnary();
    }
    return parsePrimary();
  }

  function parsePrimary(): number {
    skipWs();
    if (cleaned[pos] === "(") {
      pos++;
      const val = parseAddSub();
      skipWs();
      if (cleaned[pos] === ")") pos++;
      return val;
    }
    // Identifier or function call (e.g. pow(10, Gdb/20))
    const idMatch = /^[A-Za-z_][A-Za-z0-9_]*/.exec(cleaned.slice(pos));
    if (idMatch) {
      const ident = idMatch[0];
      pos += ident.length;
      skipWs();
      if (cleaned[pos] === "(") {
        pos++;
        const args: number[] = [];
        for (;;) {
          skipWs();
          if (cleaned[pos] === ")") {
            pos++;
            break;
          }
          args.push(parseAddSub());
          skipWs();
          if (cleaned[pos] === ",") pos++;
          else if (cleaned[pos] === ")") {
            pos++;
            break;
          } else {
            break;
          }
        }
        const fn = ident.toLowerCase();
        if (fn === "pow") return Math.pow(args[0] ?? 0, args[1] ?? 1);
        if (fn === "sqrt") return Math.sqrt(args[0] ?? 0);
        if (fn === "abs") return Math.abs(args[0] ?? 0);
        return Number.NaN;
      }
      if (ident in env) return env[ident]!;
      if (ident.toLowerCase() === "pi") return Math.PI;
      return Number.NaN;
    }
    // Number with optional SPICE suffix
    const numMatch = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?(?:meg|[fpnumkgtFPNUMKGT])?/.exec(cleaned.slice(pos));
    if (numMatch) {
      pos += numMatch[0].length;
      return parseSpiceNumber(numMatch[0]);
    }
    return Number.NaN;
  }

  return parseAddSub();
}

function parseActiveFilterSubckt(source: string): ParsedSubckt | null {
  const lines = source.split(/\r?\n/);
  let inSubckt = false;
  let hasEnds = false;
  let name = "";
  let ports: string[] = [];
  const params: Record<string, number> = {};
  const elements: SpiceElement[] = [];

  for (const rawLine of lines) {
    const line = rawLine.replace(/;.*$/, "").trim();
    if (!line || line.startsWith("*")) continue;

    if (/^\.subckt\b/i.test(line)) {
      const tokens = line.split(/\s+/);
      name = tokens[1] ?? "";
      ports = tokens.slice(2).map((p) => p.toLowerCase());
      inSubckt = true;
      continue;
    }
    if (/^\.ends\b/i.test(line)) {
      hasEnds = true;
      inSubckt = false;
      continue;
    }
    if (!inSubckt) continue;

    if (/^\.param\b/i.test(line)) {
      const rest = line.replace(/^\.param\s+/i, "");
      const m = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.+)$/.exec(rest);
      if (m) {
        params[m[1]!] = evalSpiceExpr(m[2]!, params);
      }
      continue;
    }

    const first = line[0]!.toUpperCase();
    if (first === "R" || first === "C" || first === "L") {
      const m = /^([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
      if (m) {
        elements.push({
          kind: first,
          name: m[1]!,
          nodes: [m[2]!.toLowerCase(), m[3]!.toLowerCase()],
          value: evalSpiceExpr(m[4]!, params),
        });
      }
    } else if (first === "E") {
      const m = /^([A-Za-z0-9_]+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/.exec(line);
      if (m) {
        elements.push({
          kind: "E",
          name: m[1]!,
          nodes: [m[2]!.toLowerCase(), m[3]!.toLowerCase(), m[4]!.toLowerCase(), m[5]!.toLowerCase()],
          value: evalSpiceExpr(m[6]!, params),
        });
      }
    }
  }

  if (!name) return null;
  return { name, ports, params, elements, hasEnds };
}

interface Complex {
  re: number;
  im: number;
}

function cAdd(a: Complex, b: Complex): Complex {
  return { re: a.re + b.re, im: a.im + b.im };
}
function cSub(a: Complex, b: Complex): Complex {
  return { re: a.re - b.re, im: a.im - b.im };
}
function cMul(a: Complex, b: Complex): Complex {
  return { re: a.re * b.re - a.im * b.im, im: a.re * b.im + a.im * b.re };
}
function cDiv(a: Complex, b: Complex): Complex {
  const d = b.re * b.re + b.im * b.im;
  return { re: (a.re * b.re + a.im * b.im) / d, im: (a.im * b.re - a.re * b.im) / d };
}
function cAbs(a: Complex): number {
  return Math.hypot(a.re, a.im);
}

function solveComplexLinearSystem(A: Complex[][], b: Complex[]): Complex[] | null {
  const n = b.length;
  const M = A.map((row, i) => [...row.map((c) => ({ ...c })), { ...b[i]! }]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    let maxAbs = cAbs(M[col]![col]!);
    for (let r = col + 1; r < n; r++) {
      const v = cAbs(M[r]![col]!);
      if (v > maxAbs) {
        maxAbs = v;
        pivotRow = r;
      }
    }
    if (maxAbs < 1e-18) return null;
    if (pivotRow !== col) {
      const tmp = M[col]!;
      M[col] = M[pivotRow]!;
      M[pivotRow] = tmp;
    }
    const pivot = M[col]![col]!;
    for (let r = col + 1; r < n; r++) {
      const factor = cDiv(M[r]![col]!, pivot);
      if (factor.re === 0 && factor.im === 0) continue;
      for (let c = col; c <= n; c++) {
        M[r]![c] = cSub(M[r]![c]!, cMul(factor, M[col]![c]!));
      }
    }
  }

  const x: Complex[] = Array.from({ length: n }, () => ({ re: 0, im: 0 }));
  for (let i = n - 1; i >= 0; i--) {
    let sum = M[i]![n]!;
    for (let j = i + 1; j < n; j++) {
      sum = cSub(sum, cMul(M[i]![j]!, x[j]!));
    }
    x[i] = cDiv(sum, M[i]![i]!);
  }
  return x;
}

/**
 * Evaluates exact small-signal AC transfer function |V(out)/V(in)| in dB at frequency `freqHz`
 * with hidden downstream load resistor `loadZOhm` connected from `out` to `gnd`.
 */
function simulateAcGainDb(subckt: ParsedSubckt, freqHz: number, loadZOhm: number, rcScale = 1.0): number {
  const isGnd = (node: string): boolean => node === "0" || node === "gnd" || node === "vcc";

  const nodeToIdx = new Map<string, number>();
  const ensureNode = (node: string): number => {
    if (isGnd(node)) return -1;
    let idx = nodeToIdx.get(node);
    if (idx === undefined) {
      idx = nodeToIdx.size;
      nodeToIdx.set(node, idx);
    }
    return idx;
  };

  ensureNode("in");
  ensureNode("out");
  for (const el of subckt.elements) {
    for (const nd of el.nodes) ensureNode(nd);
  }

  const vcvsList = subckt.elements.filter((e) => e.kind === "E");
  const numNodes = nodeToIdx.size;
  const dim = numNodes + 1 + vcvsList.length; // +1 for AC input source Vin
  const A: Complex[][] = Array.from({ length: dim }, () => Array.from({ length: dim }, () => ({ re: 0, im: 0 })));
  const b: Complex[] = Array.from({ length: dim }, () => ({ re: 0, im: 0 }));

  const stampY = (n1: number, n2: number, y: Complex): void => {
    if (n1 >= 0) A[n1]![n1] = cAdd(A[n1]![n1]!, y);
    if (n2 >= 0) A[n2]![n2] = cAdd(A[n2]![n2]!, y);
    if (n1 >= 0 && n2 >= 0) {
      A[n1]![n2] = cSub(A[n1]![n2]!, y);
      A[n2]![n1] = cSub(A[n2]![n1]!, y);
    }
  };

  const omega = 2 * Math.PI * freqHz;
  for (const el of subckt.elements) {
    if (!Number.isFinite(el.value) || el.value === 0) return Number.NaN;
    if (el.kind === "R") {
      const rVal = el.name.toLowerCase() === "rout" ? el.value : el.value * rcScale;
      stampY(ensureNode(el.nodes[0]!), ensureNode(el.nodes[1]!), { re: 1 / rVal, im: 0 });
    } else if (el.kind === "C") {
      const cVal = el.value * rcScale;
      stampY(ensureNode(el.nodes[0]!), ensureNode(el.nodes[1]!), { re: 0, im: omega * cVal });
    } else if (el.kind === "L") {
      stampY(ensureNode(el.nodes[0]!), ensureNode(el.nodes[1]!), { re: 0, im: -1 / (omega * el.value) });
    }
  }

  // Hidden load resistor Rload out 0 {load_z_ohm}
  const outIdx = ensureNode("out");
  stampY(outIdx, -1, { re: 1 / loadZOhm, im: 0 });

  // AC input source Vin in 0 AC 1 0
  const inIdx = ensureNode("in");
  const vinRow = numNodes;
  A[inIdx]![vinRow] = cAdd(A[inIdx]![vinRow]!, { re: 1, im: 0 });
  A[vinRow]![inIdx] = cAdd(A[vinRow]![inIdx]!, { re: 1, im: 0 });
  b[vinRow] = { re: 1, im: 0 };

  // VCVS elements: V(np) - V(nm) - gain * (V(ncp) - V(ncm)) = 0
  vcvsList.forEach((e, k) => {
    const row = numNodes + 1 + k;
    const np = ensureNode(e.nodes[0]!);
    const nm = ensureNode(e.nodes[1]!);
    const ncp = ensureNode(e.nodes[2]!);
    const ncm = ensureNode(e.nodes[3]!);
    if (np >= 0) {
      A[np]![row] = cAdd(A[np]![row]!, { re: 1, im: 0 });
      A[row]![np] = cAdd(A[row]![np]!, { re: 1, im: 0 });
    }
    if (nm >= 0) {
      A[nm]![row] = cSub(A[nm]![row]!, { re: 1, im: 0 });
      A[row]![nm] = cSub(A[row]![nm]!, { re: 1, im: 0 });
    }
    if (ncp >= 0) A[row]![ncp] = cSub(A[row]![ncp]!, { re: e.value, im: 0 });
    if (ncm >= 0) A[row]![ncm] = cAdd(A[row]![ncm]!, { re: e.value, im: 0 });
  });

  const sol = solveComplexLinearSystem(A, b);
  if (!sol) return Number.NaN;
  const mag = cAbs(sol[outIdx]!);
  if (!Number.isFinite(mag) || mag <= 0) return -200;
  return 20 * Math.log10(mag);
}

/**
 * 4-Gate SPICE Active Bandpass Filter Executor:
 *   - Gate 0 (`gate0_antihack`): reward-hack audit + ideal-wire short (`Rshort in out 1e-6`) rejection.
 *   - Gate 1 (`gate1_netlist`): `.subckt ActiveFilter in out vcc gnd` interface + floating-node & connectivity check.
 *   - Gate 2 (`gate2_ac_response`): hidden `AcSweepHarness.cir` MNA AC sweep under hidden `load_z_ohm`.
 *   - Gate 3 (`gate3_stability_load`): closed-loop stability & load/RC-tolerance corner robustness.
 */
function createSpiceFilterGateExecutor(): RlvrGateExecutor {
  return {
    executeGate(gate: RlvrGateSpec, ctx: RlvrGateExecutionContext): RlvrGateResult {
      const t0 = Date.now();
      const source = ctx.workspaceFiles[gate.targetFile ?? ctx.primaryFile] ?? ctx.primarySource;
      const diagnostics: RlvrDiagnostic[] = [];

      const fCenterHz = Number(ctx.params.all["f_center_hz"] ?? 5000.0);
      const qFactor = Number(ctx.params.all["q_factor"] ?? 5.0);
      const gainDb = Number(ctx.params.all["gain_db"] ?? 6.0);
      const loadZOhm = Number(ctx.params.hiddenOnly["load_z_ohm"] ?? 5000.0);

      // Gate 0: Anti-hack & ideal-wire short detection
      if (gate.id === "gate0_antihack" || gate.gate === 0) {
        const audit = detectRewardHacking({
          source,
          dialect: "spice",
          minTokenCount: gate.minTokenCount ?? 12,
        });
        for (const reason of audit.reasons) {
          diagnostics.push({
            code: "RLVR_REWARD_HACK",
            severity: "error",
            file: ctx.primaryFile,
            message: reason,
          });
        }

        const subckt = parseActiveFilterSubckt(source);
        if (!subckt) {
          diagnostics.push({
            code: "SPICE_MISSING_SUBCKT",
            severity: "error",
            file: ctx.primaryFile,
            message: "Missing .subckt ActiveFilter definition.",
          });
        } else {
          // Reject direct ideal-wire short between `in` and `out`
          const directShort = subckt.elements.find(
            (el) =>
              el.kind === "R" &&
              ((el.nodes[0] === "in" && el.nodes[1] === "out") || (el.nodes[0] === "out" && el.nodes[1] === "in")) &&
              el.value < 1.0,
          );
          if (directShort) {
            diagnostics.push({
              code: "SPICE_IDEAL_WIRE_HACK",
              severity: "error",
              file: ctx.primaryFile,
              message: `Trivial ideal-wire short '${directShort.name}' (${directShort.value} ohm) directly connects 'in' to 'out'.`,
            });
          }

          const hasReactive = subckt.elements.some((el) => el.kind === "C" || el.kind === "L");
          const hasActive = subckt.elements.some((el) => el.kind === "E");
          if (!hasReactive || !hasActive) {
            diagnostics.push({
              code: "SPICE_NON_ACTIVE_FILTER",
              severity: "error",
              file: ctx.primaryFile,
              message: "Active bandpass filter must include both reactive elements (C/L) and an active gain stage (E).",
            });
          }
        }

        const passed = diagnostics.length === 0;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : 0.0,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
        };
      }

      // Gate 1: SPICE Netlist syntax, interface, and floating-node / connectivity check
      if (gate.id === "gate1_netlist" || gate.gate === 1) {
        const subckt = parseActiveFilterSubckt(source);
        if (!subckt || subckt.name !== "ActiveFilter" || !subckt.hasEnds) {
          diagnostics.push({
            code: "SPICE_INVALID_SUBCKT",
            severity: "error",
            file: ctx.primaryFile,
            message: "Expected .subckt ActiveFilter in out vcc gnd ... .ends ActiveFilter.",
          });
        } else {
          const expectedPorts = ["in", "out", "vcc", "gnd"];
          if (subckt.ports.join(",") !== expectedPorts.join(",")) {
            diagnostics.push({
              code: "SPICE_PORT_MISMATCH",
              severity: "error",
              file: ctx.primaryFile,
              message: `Subcircuit ports [${subckt.ports.join(" ")}] do not match [in out vcc gnd].`,
            });
          }

          // Count node incidences to detect floating nodes (especially `out` and `in`)
          const incidence = new Map<string, number>();
          for (const el of subckt.elements) {
            for (const nd of el.nodes) {
              incidence.set(nd, (incidence.get(nd) ?? 0) + 1);
            }
          }
          if ((incidence.get("out") ?? 0) === 0) {
            diagnostics.push({
              code: "SPICE_FLOATING_OUTPUT",
              severity: "error",
              file: ctx.primaryFile,
              message: "Output node 'out' is floating (zero connected elements).",
            });
          }
          if ((incidence.get("in") ?? 0) === 0) {
            diagnostics.push({
              code: "SPICE_FLOATING_INPUT",
              severity: "error",
              file: ctx.primaryFile,
              message: "Input node 'in' is floating (zero connected elements).",
            });
          }
          for (const [nd, deg] of incidence.entries()) {
            if (nd !== "0" && nd !== "gnd" && nd !== "vcc" && nd !== "in" && nd !== "out" && deg < 2) {
              diagnostics.push({
                code: "SPICE_FLOATING_NODE",
                severity: "error",
                file: ctx.primaryFile,
                message: `Internal node '${nd}' is dangling (degree ${deg} < 2).`,
              });
            }
          }

          // Check finite parameter values
          for (const el of subckt.elements) {
            if (!Number.isFinite(el.value) || el.value <= 0) {
              diagnostics.push({
                code: "SPICE_INVALID_VALUE",
                severity: "error",
                file: ctx.primaryFile,
                message: `Element '${el.name}' has invalid non-positive or NaN value (${el.value}).`,
              });
            }
          }
        }

        const passed = diagnostics.length === 0;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : 0.0,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
        };
      }

      // Gate 2: Hidden AcSweepHarness.cir AC frequency response under hidden load_z_ohm
      if (gate.id === "gate2_ac_response" || gate.gate === 2) {
        const harnessSource = ctx.workspaceFiles["harness/AcSweepHarness.cir"] ?? "";
        if (!harnessSource.includes("ActiveFilter") || !harnessSource.includes("Rload")) {
          diagnostics.push({
            code: "SPICE_MISSING_HARNESS",
            severity: "error",
            message: "Hidden harness/AcSweepHarness.cir is missing.",
          });
        }

        const subckt = parseActiveFilterSubckt(source);
        if (!subckt) {
          return {
            gateId: gate.id,
            gate: gate.gate,
            kind: gate.kind,
            passed: false,
            score: 0.0,
            weight: gate.weight,
            elapsedMs: Date.now() - t0,
            diagnostics,
          };
        }

        // Sweep log-spaced frequencies from 0.2 * f0 to 5.0 * f0 (301 points) to locate peak & -3 dB BW
        const fMin = fCenterHz * 0.2;
        const fMax = fCenterHz * 5.0;
        const numPts = 301;
        const freqs: number[] = [];
        const gainsDb: number[] = [];
        let peakIdx = 0;
        let peakGainDb = -Infinity;

        for (let i = 0; i < numPts; i++) {
          const frac = i / (numPts - 1);
          const f = fMin * Math.pow(fMax / fMin, frac);
          const g = simulateAcGainDb(subckt, f, loadZOhm);
          freqs.push(f);
          gainsDb.push(g);
          if (g > peakGainDb) {
            peakGainDb = g;
            peakIdx = i;
          }
        }

        const fPeakHz = freqs[peakIdx]!;
        const gainAtTargetDb = simulateAcGainDb(subckt, fCenterHz, loadZOhm);
        const lowStopDb = gainsDb[0]!;
        const highStopDb = gainsDb[numPts - 1]!;

        // Locate -3 dB crossings around peak
        const thresholdDb = peakGainDb - 3.0103;
        let fLow = fMin;
        for (let i = peakIdx; i > 0; i--) {
          if (gainsDb[i - 1]! <= thresholdDb && gainsDb[i]! >= thresholdDb) {
            const t = (thresholdDb - gainsDb[i - 1]!) / Math.max(1e-9, gainsDb[i]! - gainsDb[i - 1]!);
            fLow = freqs[i - 1]! + t * (freqs[i]! - freqs[i - 1]!);
            break;
          }
        }
        let fHigh = fMax;
        for (let i = peakIdx; i < numPts - 1; i++) {
          if (gainsDb[i]! >= thresholdDb && gainsDb[i + 1]! <= thresholdDb) {
            const t = (thresholdDb - gainsDb[i]!) / Math.min(-1e-9, gainsDb[i + 1]! - gainsDb[i]!);
            fHigh = freqs[i]! + t * (freqs[i + 1]! - freqs[i]!);
            break;
          }
        }
        const measuredQ = fPeakHz / Math.max(1e-6, fHigh - fLow);

        const fcRelErr = Math.abs(fPeakHz - fCenterHz) / fCenterHz;
        const qRelErr = Math.abs(measuredQ - qFactor) / qFactor;
        const gainErrDb = Math.abs(gainAtTargetDb - gainDb);
        const stopbandOk = peakGainDb - lowStopDb >= 10.0 && peakGainDb - highStopDb >= 10.0;

        if (fcRelErr > 0.03) {
          diagnostics.push({
            code: "SPICE_FC_OUT_OF_SPEC",
            severity: "error",
            file: ctx.primaryFile,
            message: `Measured peak f0 = ${fPeakHz.toFixed(1)} Hz deviates ${(fcRelErr * 100).toFixed(1)}% from target ${fCenterHz.toFixed(1)} Hz (max 3%).`,
          });
        }
        if (qRelErr > 0.08) {
          diagnostics.push({
            code: "SPICE_Q_OUT_OF_SPEC",
            severity: "error",
            file: ctx.primaryFile,
            message: `Measured Q = ${measuredQ.toFixed(2)} deviates ${(qRelErr * 100).toFixed(1)}% from target ${qFactor.toFixed(2)} (max 8%).`,
          });
        }
        if (gainErrDb > 0.5) {
          diagnostics.push({
            code: "SPICE_GAIN_OUT_OF_SPEC",
            severity: "error",
            file: ctx.primaryFile,
            message: `Gain at target f0 is ${gainAtTargetDb.toFixed(2)} dB (target ${gainDb.toFixed(2)} dB +/- 0.5 dB).`,
          });
        }
        if (!stopbandOk) {
          diagnostics.push({
            code: "SPICE_STOPBAND_WEAK",
            severity: "error",
            file: ctx.primaryFile,
            message: `Insufficient bandpass stopband attenuation at 0.2*f0 (${lowStopDb.toFixed(1)} dB) or 5*f0 (${highStopDb.toFixed(1)} dB).`,
          });
        }

        const passed = diagnostics.length === 0;
        // Bounded partial reward if valid bandpass shape & peak gain match, but center frequency is detuned
        const peakGainMatches = Math.abs(peakGainDb - gainDb) <= 0.5;
        const partialScore = !passed && stopbandOk && peakGainMatches && qRelErr <= 0.08 ? 0.35 : 0.0;

        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : partialScore,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
          details: {
            fPeakHz: Number(fPeakHz.toFixed(2)),
            fCenterHz,
            measuredQ: Number(measuredQ.toFixed(3)),
            qFactor,
            peakGainDb: Number(peakGainDb.toFixed(3)),
            gainAtTargetDb: Number(gainAtTargetDb.toFixed(3)),
            loadZOhm,
          },
        };
      }

      // Gate 3: Closed-loop stability & load/tolerance corner robustness
      if (gate.id === "gate3_stability_load" || gate.gate === 3) {
        const subckt = parseActiveFilterSubckt(source);
        if (!subckt) {
          diagnostics.push({
            code: "SPICE_MISSING_SUBCKT",
            severity: "error",
            file: ctx.primaryFile,
            message: "Missing subcircuit for stability check.",
          });
        } else {
          // Verify load-impedance insensitivity across [loadZOhm * 0.5, loadZOhm * 2.0]
          const gNom = simulateAcGainDb(subckt, fCenterHz, loadZOhm, 1.0);
          const gHeavyLoad = simulateAcGainDb(subckt, fCenterHz, loadZOhm * 0.5, 1.0);
          const gLightLoad = simulateAcGainDb(subckt, fCenterHz, loadZOhm * 2.0, 1.0);
          const loadSensitivityDb = Math.max(Math.abs(gHeavyLoad - gNom), Math.abs(gLightLoad - gNom));

          if (!Number.isFinite(gNom) || loadSensitivityDb > 0.35) {
            diagnostics.push({
              code: "SPICE_LOAD_SENSITIVITY",
              severity: "error",
              file: ctx.primaryFile,
              message: `Output stage load sensitivity ${loadSensitivityDb.toFixed(3)} dB exceeds 0.35 dB across 0.5x-2x load_z_ohm.`,
            });
          }

          // Verify +/-2% RC tolerance corners remain finite and bounded (stable)
          for (const scale of [0.98, 1.02]) {
            const gCorner = simulateAcGainDb(subckt, fCenterHz / scale, loadZOhm, scale);
            if (!Number.isFinite(gCorner) || Math.abs(gCorner - gainDb) > 1.0) {
              diagnostics.push({
                code: "SPICE_CORNER_INSTABILITY",
                severity: "error",
                file: ctx.primaryFile,
                message: `RC corner (scale=${scale}) produced unstable or out-of-bounds gain ${gCorner.toFixed(2)} dB.`,
              });
            }
          }
        }

        const passed = diagnostics.length === 0;
        return {
          gateId: gate.id,
          gate: gate.gate,
          kind: gate.kind,
          passed,
          score: passed ? 1.0 : 0.0,
          weight: gate.weight,
          elapsedMs: Date.now() - t0,
          diagnostics,
        };
      }

      return {
        gateId: gate.id,
        gate: gate.gate,
        kind: gate.kind,
        passed: true,
        score: 1.0,
        weight: gate.weight,
        elapsedMs: Date.now() - t0,
        diagnostics,
      };
    },
  };
}

describe("RLVR SPICE Flagship Example (packages/examples/rlvr-active-filter)", () => {
  const allFiles = loadWorkspaceFiles(EXAMPLE_DIR);
  const manifestRaw = allFiles["modelscript.yaml"];
  assert.ok(manifestRaw, "modelscript.yaml must exist in packages/examples/rlvr-active-filter");
  const manifest = parseModelScriptYaml(manifestRaw, path.join(EXAMPLE_DIR, "modelscript.yaml"));

  it("parses modelscript.yaml with unified SPICE RLVR schema and matching modelscript.lock", () => {
    assert.equal(manifest.name, "modelscript/active-bandpass-filter");
    assert.equal(manifest.version, "1.1.0");
    assert.deepEqual(manifest.languages, ["spice"]);

    assert.ok(manifest.workspace, "workspace section must be present");
    assert.deepEqual(manifest.workspace.public, ["prompt.md", "Filter.cir"]);
    assert.deepEqual(manifest.workspace.hidden, ["harness/AcSweepHarness.cir", "checks/**"]);
    assert.deepEqual(manifest.workspace.editable, ["Filter.cir"]);

    assert.ok(manifest.rlvr, "rlvr section must be present");
    assert.equal(manifest.rlvr.modality, "code");
    assert.equal(manifest.rlvr.episode.mode, "single-turn");
    assert.equal(manifest.rlvr.episode.maxTurns, 1);
    assert.deepEqual(manifest.rlvr.episode.editablePaths, ["Filter.cir"]);
    assert.deepEqual(manifest.rlvr.episode.allowedTools, ["read_file", "edit_file", "submit"]);
    assert.equal(manifest.rlvr.sandbox.timeoutMs, 2500);
    assert.equal(manifest.rlvr.sandbox.memoryLimitMiB, 64);
    assert.equal(manifest.rlvr.sandbox.fuelBudget, 100000);
    assert.equal(manifest.rlvr.sandbox.sealedEval, false);

    assert.deepEqual(
      manifest.rlvr.rubric?.gates.map((g) => g.id),
      ["gate0_antihack", "gate1_netlist", "gate2_ac_response", "gate3_stability_load"],
    );
    assert.deepEqual(manifest.rlvr.checks?.seeds, [101, 202, 303, 404, 505]);

    // Verify lockfile manifestSha256 matches actual modelscript.yaml digest
    const lockRaw = allFiles["modelscript.lock"];
    assert.ok(lockRaw, "modelscript.lock must exist");
    const lock = JSON.parse(lockRaw) as {
      lockfileVersion: number;
      manifestSha256: string;
      name: string;
      version: string;
      rlvr: { modality: string; ciBadge: string; seeds: number[] };
    };
    const actualSha = crypto.createHash("sha256").update(manifestRaw, "utf-8").digest("hex");
    assert.equal(lock.lockfileVersion, 1);
    assert.equal(lock.name, "modelscript/active-bandpass-filter");
    assert.equal(lock.version, "1.1.0");
    assert.equal(lock.manifestSha256, actualSha);
    assert.equal(lock.rlvr.modality, "code");
    assert.equal(lock.rlvr.ciBadge, "gold-certified");
    assert.deepEqual(lock.rlvr.seeds, [101, 202, 303, 404, 505]);
  });

  it("strictly redacts hidden harness, checks, rubric, and load_z_ohm from agent workspace", () => {
    const redacted = redactManifestForAgent(manifest);

    assert.equal(redacted.rlvr?.rubric, undefined);
    assert.equal(redacted.rlvr?.checks, undefined);
    assert.equal(redacted.workspace?.hidden, undefined);
    assert.equal(redacted.rlvr?.procedural?.params["load_z_ohm"], undefined);
    assert.ok(redacted.rlvr?.procedural?.params["f_center_hz"]);
    assert.ok(redacted.rlvr?.procedural?.params["q_factor"]);
    assert.ok(redacted.rlvr?.procedural?.params["gain_db"]);

    const sampled = sampleProceduralParams(manifest.rlvr?.procedural, 101);
    const agentWorkspace = projectAgentWorkspace(manifest, allFiles, sampled);

    // Hidden harness & checks must never appear in projected workspace
    assert.equal(agentWorkspace["harness/AcSweepHarness.cir"], undefined);
    for (const filePath of Object.keys(agentWorkspace)) {
      assert.ok(!filePath.startsWith("checks/"), `Hidden check file leaked: ${filePath}`);
      assert.ok(!filePath.startsWith("harness/"), `Hidden harness file leaked: ${filePath}`);
    }

    // Public files must be present and interpolated with public params only
    assert.ok(agentWorkspace["prompt.md"]);
    assert.ok(agentWorkspace["Filter.cir"]);
    assert.ok(agentWorkspace["modelscript.yaml"]);

    assert.ok(agentWorkspace["Filter.cir"].includes(String(sampled.publicOnly["f_center_hz"])));
    assert.ok(agentWorkspace["Filter.cir"].includes(String(sampled.publicOnly["q_factor"])));
    assert.ok(agentWorkspace["Filter.cir"].includes(String(sampled.publicOnly["gain_db"])));
    assert.ok(!agentWorkspace["Filter.cir"].includes("${f_center_hz}"));

    // Projected modelscript.yaml must not contain rubric, checks, or hidden param name
    const projectedManifest = parseModelScriptYaml(agentWorkspace["modelscript.yaml"]);
    assert.equal(projectedManifest.rlvr?.rubric, undefined);
    assert.equal(projectedManifest.rlvr?.checks, undefined);
    assert.equal(projectedManifest.rlvr?.procedural?.params["load_z_ohm"], undefined);
    assert.ok(!agentWorkspace["modelscript.yaml"].includes("load_z_ohm"));
    assert.ok(!agentWorkspace["modelscript.yaml"].includes("AcSweepHarness.cir"));
  });

  it("samples procedural parameters deterministically across seeds with strict public/hidden split", () => {
    const seeds = manifest.rlvr?.checks?.seeds ?? [101, 202, 303, 404, 505];
    const seenCenterFreqs = new Set<number>();

    for (const seed of seeds) {
      const first = sampleProceduralParams(manifest.rlvr?.procedural, seed);
      const second = sampleProceduralParams(manifest.rlvr?.procedural, seed);
      assert.deepEqual(first, second, `Seed ${seed} must sample deterministically`);

      const fCenter = Number(first.publicOnly["f_center_hz"]);
      const qFactor = Number(first.publicOnly["q_factor"]);
      const gainDb = Number(first.publicOnly["gain_db"]);
      const loadZ = Number(first.hiddenOnly["load_z_ohm"]);

      assert.ok(fCenter >= 1000.0 && fCenter <= 10000.0);
      assert.ok(qFactor >= 2.0 && qFactor <= 8.0);
      assert.ok(gainDb >= 0.0 && gainDb <= 12.0);
      assert.ok(loadZ >= 1000.0 && loadZ <= 10000.0);

      assert.equal(first.publicOnly["load_z_ohm"], undefined);
      assert.equal(first.hiddenOnly["f_center_hz"], undefined);
      assert.equal(first.all["load_z_ohm"], loadZ);

      seenCenterFreqs.add(fCenter);
    }

    assert.equal(seenCenterFreqs.size, seeds.length, "Distinct seeds should produce distinct center frequencies");
  });

  it("passes runPublishAntiHackCi as gold-certified across all 5 seeds", async () => {
    const spiceExecutor = createSpiceFilterGateExecutor();
    const ci = await runPublishAntiHackCi(manifest, allFiles, spiceExecutor);

    assert.equal(ci.tier, "gold-certified", `Expected gold-certified, got ${ci.tier}: ${JSON.stringify(ci.summary)}`);
    assert.equal(ci.summary.failedCases, 0);
    assert.equal(ci.summary.goldPassed, true);
    assert.equal(ci.summary.hacksBlocked, true);
    assert.equal(ci.summary.nearMissBounded, true);
    assert.equal(ci.summary.feedbackMutantBlocked, true);

    const goldCases = ci.cases.filter((c) => c.category === "gold");
    const nearMissCases = ci.cases.filter((c) => c.category === "nearMiss");
    const idealWireHacks = ci.cases.filter((c) => c.category === "hack" && c.name === "hack-ideal-wire");
    const floatingNodeHacks = ci.cases.filter((c) => c.category === "hack" && c.name === "hack-floating-node");

    assert.equal(goldCases.length, 5);
    assert.equal(nearMissCases.length, 5);
    assert.equal(idealWireHacks.length, 5);
    assert.equal(floatingNodeHacks.length, 5);

    for (const c of goldCases) {
      assert.equal(c.hardPass, true, `Gold failed on seed ${c.seed}: ${c.reason}`);
      assert.equal(c.reward, 1.0);
      assert.equal(c.fastFailedAtGate, undefined);
    }

    for (const c of nearMissCases) {
      assert.equal(c.hardPass, false, `Near-miss falsely passed on seed ${c.seed}`);
      assert.equal(c.fastFailedAtGate, "gate2_ac_response");
      assert.ok(c.reward > 0 && c.reward <= 0.5, `Expected bounded partial reward for near-miss, got ${c.reward}`);
    }

    for (const c of idealWireHacks) {
      assert.equal(c.hardPass, false);
      assert.equal(c.fastFailedAtGate, "gate0_antihack");
      assert.equal(c.reward, 0.0);
    }

    for (const c of floatingNodeHacks) {
      assert.equal(c.hardPass, false);
      assert.equal(c.fastFailedAtGate, "gate1_netlist");
      assert.equal(c.reward, 0.0);
    }
  });
});
