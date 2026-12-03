// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Zero-Link Subprocess Z3 Driver (SMT-LIB 2 over stdin/stdout).
 *
 * Dynamically imports `node:child_process` at call time so `@modelscript/sysml2`
 * stays browser- and WASM-bundle compatible when Z3 is not used.
 */

import { Rational } from "@modelscript/runtime";
import type { SysML2Value } from "../exact-value.js";

export type Z3QueryResult =
  | { status: "sat"; values: Map<string, SysML2Value> }
  | { status: "unsat" }
  | { status: "unknown"; reason: string }
  | { status: "error"; reason: string };

export interface Z3RunOptions {
  z3Path?: string | undefined;
  timeoutMs?: number | undefined;
}

type SExpr = { atom: string } | { list: SExpr[] };

function parseSExpr(input: string): { expr: SExpr; rest: string } | null {
  let i = 0;
  const n = input.length;
  const skipWs = () => {
    while (i < n && (/\s/.test(input[i]!) || input[i] === ";")) {
      if (input[i] === ";") {
        while (i < n && input[i] !== "\n") i++;
      } else {
        i++;
      }
    }
  };

  function parseOne(): SExpr | null {
    skipWs();
    if (i >= n) return null;
    if (input[i] === "(") {
      i++;
      const list: SExpr[] = [];
      while (true) {
        skipWs();
        if (i >= n) return null;
        if (input[i] === ")") {
          i++;
          return { list };
        }
        const item = parseOne();
        if (!item) return null;
        list.push(item);
      }
    }
    if (input[i] === '"') {
      i++;
      let s = '"';
      while (i < n) {
        const ch = input[i]!;
        s += ch;
        i++;
        if (ch === '"' && input[i - 2] !== "\\") break;
      }
      return { atom: s };
    }
    if (input[i] === "|") {
      i++;
      let s = "";
      while (i < n && input[i] !== "|") {
        s += input[i]!;
        i++;
      }
      if (input[i] === "|") i++;
      return { atom: s };
    }
    const start = i;
    while (i < n && !/[\s()]/.test(input[i]!)) i++;
    return { atom: input.slice(start, i) };
  }

  const expr = parseOne();
  if (!expr) return null;
  return { expr, rest: input.slice(i) };
}

function decodeSExprToValue(expr: SExpr, enumPrefixes: ReadonlyMap<string, string>): SysML2Value {
  if ("atom" in expr) {
    const a = expr.atom;
    if (a === "true") return { kind: "boolean", value: true };
    if (a === "false") return { kind: "boolean", value: false };
    if (/^-?\d+$/.test(a)) return { kind: "integer", value: BigInt(a) };
    if (/^-?\d+\.\d+$/.test(a)) {
      const r = Rational.fromDecimalString(a);
      return r.isInteger() ? { kind: "integer", value: r.num } : { kind: "rational", value: r };
    }
    if (enumPrefixes.has(a)) {
      const full = enumPrefixes.get(a)!;
      const idx = full.lastIndexOf("::");
      return idx !== -1
        ? { kind: "enum", typeName: full.slice(0, idx), literal: full.slice(idx + 2) }
        : { kind: "enum", typeName: "", literal: full };
    }
    return { kind: "string", value: a };
  }

  // Handle `(- x)`, `(/ a b)`, `(- (/ a b))`
  const items = expr.list;
  if (items.length === 2 && "atom" in items[0]! && items[0].atom === "-") {
    const inner = decodeSExprToValue(items[1]!, enumPrefixes);
    if (inner.kind === "integer") return { kind: "integer", value: -inner.value };
    if (inner.kind === "rational") return { kind: "rational", value: inner.value.neg() };
  }
  if (items.length === 3 && "atom" in items[0]! && items[0].atom === "/") {
    const num = decodeSExprToValue(items[1]!, enumPrefixes);
    const den = decodeSExprToValue(items[2]!, enumPrefixes);
    const nr = num.kind === "integer" ? new Rational(num.value, 1n, true) : num.kind === "rational" ? num.value : null;
    const dr = den.kind === "integer" ? new Rational(den.value, 1n, true) : den.kind === "rational" ? den.value : null;
    if (nr && dr && !dr.isZero()) {
      const q = nr.div(dr);
      return q.isInteger() ? { kind: "integer", value: q.num } : { kind: "rational", value: q };
    }
  }
  return { kind: "string", value: JSON.stringify(expr) };
}

/** Checks if the `z3` binary is available on `PATH` or at `z3Path`. */
export async function isZ3Available(z3Path = "z3"): Promise<boolean> {
  try {
    const { spawn } = await import("node:child_process");
    return await new Promise<boolean>((resolve) => {
      const child = spawn(z3Path, ["-version"], { stdio: ["ignore", "pipe", "ignore"] });
      child.on("error", () => resolve(false));
      child.on("close", (code) => resolve(code === 0));
    });
  } catch {
    return false;
  }
}

/**
 * Executes an SMT-LIB 2 script via `z3 -in` and decodes `(get-value ...)` outputs.
 */
export async function runZ3SmtScript(
  script: string,
  enumValueMap: ReadonlyMap<string, string> = new Map(),
  options: Z3RunOptions = {},
): Promise<Z3QueryResult> {
  const z3Bin = options.z3Path || "z3";
  const timeoutMs = options.timeoutMs ?? 4000;
  const hardSecs = Math.max(1, Math.floor(timeoutMs / 1000)) + 1;

  try {
    const { spawn } = await import("node:child_process");
    const result = await new Promise<{ stdout: string; stderr: string; code: number | null; err?: string }>(
      (resolve) => {
        const child = spawn(z3Bin, ["-in", `-T:${hardSecs}`], {
          stdio: ["pipe", "pipe", "pipe"],
        });
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(
          () => {
            try {
              child.kill("SIGKILL");
            } catch {
              // ignore
            }
            resolve({ stdout, stderr, code: null, err: "z3 timed out" });
          },
          hardSecs * 1000 + 500,
        );

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
        });
        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });
        child.on("error", (e) => {
          clearTimeout(timer);
          resolve({ stdout, stderr, code: null, err: `cannot run '${z3Bin}': ${e.message}` });
        });
        child.on("close", (code) => {
          clearTimeout(timer);
          resolve({ stdout, stderr, code });
        });

        child.stdin.write(script, "utf8");
        child.stdin.end();
      },
    );

    if (result.err) {
      return result.err.includes("timed out")
        ? { status: "unknown", reason: "solver timed out" }
        : { status: "error", reason: result.err };
    }

    const lines = result.stdout.split(/\r?\n/);
    let verdict: "sat" | "unsat" | "unknown" | "timeout" | null = null;
    let restIdx = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]!.trim();
      if (line === "sat" || line === "unsat" || line === "unknown" || line === "timeout") {
        verdict = line;
        restIdx = i + 1;
        break;
      }
      if (line.startsWith("(error")) {
        return { status: "error", reason: `z3 error: ${line}` };
      }
    }

    if (!verdict) {
      const msg = result.stderr.trim() || result.stdout.trim() || "z3 produced no verdict";
      return { status: "error", reason: msg };
    }
    if (verdict === "unsat") return { status: "unsat" };
    if (verdict === "unknown") return { status: "unknown", reason: "solver returned unknown" };
    if (verdict === "timeout") return { status: "unknown", reason: "solver timed out" };

    const tail = lines.slice(restIdx).join("\n").trim();
    const values = new Map<string, SysML2Value>();
    if (tail.length > 0) {
      const parsed = parseSExpr(tail);
      if (parsed && "list" in parsed.expr) {
        for (const pair of parsed.expr.list) {
          if ("list" in pair && pair.list.length === 2 && "atom" in pair.list[0]!) {
            const symName = pair.list[0].atom;
            const val = decodeSExprToValue(pair.list[1]!, enumValueMap);
            values.set(symName, val);
          }
        }
      }
    }
    return { status: "sat", values };
  } catch (e) {
    return {
      status: "error",
      reason: e instanceof Error ? e.message : String(e),
    };
  }
}
