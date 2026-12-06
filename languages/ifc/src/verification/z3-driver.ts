// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @fileoverview Browser-safe Subprocess Z3 Driver + Analytical Linear Fallback.
 *
 * Dynamically imports `node:child_process` at call time so `@modelscript/ifc`
 * stays browser- and WASM-bundle compatible when Z3 is absent. When `z3` is
 * unavailable or `useZ3 === false`, `evaluateLinearAssertionsFallback` provides
 * exact deterministic SMT-LIB 2 witness evaluation for ground and QF_LRA formulas.
 */

export type IfcSmtValue = number | string | boolean;

export type Z3QueryResult =
  | { status: "sat"; values: Map<string, IfcSmtValue> }
  | { status: "unsat" }
  | { status: "unknown"; reason: string }
  | { status: "error"; reason: string };

export interface Z3RunOptions {
  z3Path?: string | undefined;
  timeoutMs?: number | undefined;
}

export type SExpr = { atom: string } | { list: SExpr[] };

/**
 * Parses a single S-expression from `input`, skipping whitespace and `;` comments.
 */
export function parseSExpr(input: string, startOffset = 0): { expr: SExpr; nextOffset: number } | null {
  let i = startOffset;
  const n = input.length;

  const skipWs = () => {
    while (i < n) {
      const ch = input[i]!;
      if (ch === ";") {
        while (i < n && input[i] !== "\n") i++;
      } else if (ch === " " || ch === "\t" || ch === "\r" || ch === "\n") {
        i++;
      } else {
        break;
      }
    }
  };

  function parseOne(): SExpr | null {
    skipWs();
    if (i >= n) return null;
    const ch = input[i]!;
    if (ch === "(") {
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
    if (ch === '"') {
      i++;
      let s = '"';
      while (i < n) {
        const c = input[i]!;
        s += c;
        i++;
        if (c === '"' && input[i - 2] !== "\\") break;
      }
      return { atom: s };
    }
    if (ch === "|") {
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
    while (i < n) {
      const c = input[i]!;
      if (c === " " || c === "\t" || c === "\r" || c === "\n" || c === "(" || c === ")" || c === ";") {
        break;
      }
      i++;
    }
    return { atom: input.slice(start, i) };
  }

  const expr = parseOne();
  if (!expr) return null;
  return { expr, nextOffset: i };
}

function parseAllSExprs(input: string): SExpr[] {
  const result: SExpr[] = [];
  let offset = 0;
  while (offset < input.length) {
    const parsed = parseSExpr(input, offset);
    if (!parsed) break;
    result.push(parsed.expr);
    offset = parsed.nextOffset;
  }
  return result;
}

function isNumericAtom(atom: string): boolean {
  if (atom.length === 0) return false;
  let i = 0;
  if (atom[0] === "-") {
    if (atom.length === 1) return false;
    i = 1;
  }
  let sawDigit = false;
  let sawDot = false;
  for (; i < atom.length; i++) {
    const code = atom.charCodeAt(i);
    if (code >= 48 && code <= 57) {
      sawDigit = true;
    } else if (code === 46 && !sawDot) {
      sawDot = true;
    } else {
      return false;
    }
  }
  return sawDigit;
}

function decodeSExprToValue(expr: SExpr): IfcSmtValue {
  if ("atom" in expr) {
    const a = expr.atom;
    if (a === "true") return true;
    if (a === "false") return false;
    if (isNumericAtom(a)) return Number(a);
    if (a.startsWith('"') && a.endsWith('"') && a.length >= 2) {
      return a.slice(1, -1);
    }
    return a;
  }

  const items = expr.list;
  if (items.length === 2 && "atom" in items[0]! && items[0].atom === "-") {
    const inner = decodeSExprToValue(items[1]!);
    if (typeof inner === "number") return -inner;
  }
  if (items.length === 3 && "atom" in items[0]! && items[0].atom === "/") {
    const num = decodeSExprToValue(items[1]!);
    const den = decodeSExprToValue(items[2]!);
    if (typeof num === "number" && typeof den === "number" && den !== 0) {
      return num / den;
    }
  }
  return JSON.stringify(expr);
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
export async function runZ3SmtScript(script: string, options: Z3RunOptions = {}): Promise<Z3QueryResult> {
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
    const values = new Map<string, IfcSmtValue>();
    if (tail.length > 0) {
      const parsed = parseSExpr(tail);
      if (parsed && "list" in parsed.expr) {
        for (const pair of parsed.expr.list) {
          if ("list" in pair && pair.list.length === 2 && "atom" in pair.list[0]!) {
            const symName = pair.list[0].atom;
            values.set(symName, decodeSExprToValue(pair.list[1]!));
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

type EvalResult = { known: true; value: IfcSmtValue } | { known: false };

function evalSExpr(expr: SExpr, env: ReadonlyMap<string, IfcSmtValue>): EvalResult {
  if ("atom" in expr) {
    const a = expr.atom;
    if (a === "true") return { known: true, value: true };
    if (a === "false") return { known: true, value: false };
    if (isNumericAtom(a)) return { known: true, value: Number(a) };
    if (a.startsWith('"') && a.endsWith('"') && a.length >= 2) {
      return { known: true, value: a.slice(1, -1) };
    }
    if (env.has(a)) return { known: true, value: env.get(a)! };
    return { known: false };
  }

  const items = expr.list;
  if (items.length === 0 || !("atom" in items[0]!)) return { known: false };
  const op = items[0].atom;
  const args = items.slice(1);

  if (op === "not" && args.length === 1) {
    const v = evalSExpr(args[0]!, env);
    if (!v.known || typeof v.value !== "boolean") return { known: false };
    return { known: true, value: !v.value };
  }

  if (op === "and") {
    let allKnown = true;
    for (const arg of args) {
      const v = evalSExpr(arg, env);
      if (v.known && v.value === false) return { known: true, value: false };
      if (!v.known || typeof v.value !== "boolean") allKnown = false;
    }
    return allKnown ? { known: true, value: true } : { known: false };
  }

  if (op === "or") {
    let allKnown = true;
    for (const arg of args) {
      const v = evalSExpr(arg, env);
      if (v.known && v.value === true) return { known: true, value: true };
      if (!v.known || typeof v.value !== "boolean") allKnown = false;
    }
    return allKnown ? { known: true, value: false } : { known: false };
  }

  if (op === "=>" && args.length === 2) {
    const lhs = evalSExpr(args[0]!, env);
    if (lhs.known && lhs.value === false) return { known: true, value: true };
    const rhs = evalSExpr(args[1]!, env);
    if (rhs.known && rhs.value === true) return { known: true, value: true };
    if (lhs.known && rhs.known && typeof lhs.value === "boolean" && typeof rhs.value === "boolean") {
      return { known: true, value: !lhs.value || rhs.value };
    }
    return { known: false };
  }

  if (op === "ite" && args.length === 3) {
    const cond = evalSExpr(args[0]!, env);
    if (!cond.known || typeof cond.value !== "boolean") return { known: false };
    return evalSExpr(cond.value ? args[1]! : args[2]!, env);
  }

  const evalArgs: IfcSmtValue[] = [];
  for (const arg of args) {
    const v = evalSExpr(arg, env);
    if (!v.known) return { known: false };
    evalArgs.push(v.value);
  }

  if (op === "=" && evalArgs.length >= 2) {
    const first = evalArgs[0]!;
    return { known: true, value: evalArgs.every((v) => v === first) };
  }

  if (op === "distinct" && evalArgs.length >= 2) {
    const seen = new Set<IfcSmtValue>();
    for (const v of evalArgs) {
      if (seen.has(v)) return { known: true, value: false };
      seen.add(v);
    }
    return { known: true, value: true };
  }

  // Numeric operations
  const nums = evalArgs.every((v): v is number => typeof v === "number") ? (evalArgs as number[]) : null;
  if (!nums) return { known: false };

  if (op === "+" && nums.length >= 1) {
    return { known: true, value: nums.reduce((a, b) => a + b, 0) };
  }
  if (op === "-" && nums.length === 1) {
    return { known: true, value: -nums[0]! };
  }
  if (op === "-" && nums.length >= 2) {
    let acc = nums[0]!;
    for (let i = 1; i < nums.length; i++) acc -= nums[i]!;
    return { known: true, value: acc };
  }
  if (op === "*" && nums.length >= 1) {
    return { known: true, value: nums.reduce((a, b) => a * b, 1) };
  }
  if (op === "/" && nums.length === 2 && nums[1] !== 0) {
    return { known: true, value: nums[0]! / nums[1]! };
  }
  if (op === "div" && nums.length === 2 && nums[1] !== 0) {
    return { known: true, value: Math.trunc(nums[0]! / nums[1]!) };
  }
  if (op === "mod" && nums.length === 2 && nums[1] !== 0) {
    return { known: true, value: nums[0]! % nums[1]! };
  }
  if (op === "abs" && nums.length === 1) {
    return { known: true, value: Math.abs(nums[0]!) };
  }
  if (op === "to_real" && nums.length === 1) {
    return { known: true, value: nums[0]! };
  }
  if (op === "to_int" && nums.length === 1) {
    return { known: true, value: Math.floor(nums[0]!) };
  }
  if (op === "<" && nums.length === 2) return { known: true, value: nums[0]! < nums[1]! };
  if (op === "<=" && nums.length === 2) return { known: true, value: nums[0]! <= nums[1]! };
  if (op === ">" && nums.length === 2) return { known: true, value: nums[0]! > nums[1]! };
  if (op === ">=" && nums.length === 2) return { known: true, value: nums[0]! >= nums[1]! };

  return { known: false };
}

interface IntervalBound {
  min: number;
  minInclusive: boolean;
  max: number;
  maxInclusive: boolean;
}

function defaultInterval(isInt: boolean): IntervalBound {
  return {
    min: -Infinity,
    minInclusive: false,
    max: Infinity,
    maxInclusive: false,
    ...(isInt ? {} : {}),
  };
}

function tightenLower(b: IntervalBound, val: number, inclusive: boolean): void {
  if (val > b.min) {
    b.min = val;
    b.minInclusive = inclusive;
  } else if (val === b.min && !inclusive) {
    b.minInclusive = false;
  }
}

function tightenUpper(b: IntervalBound, val: number, inclusive: boolean): void {
  if (val < b.max) {
    b.max = val;
    b.maxInclusive = inclusive;
  } else if (val === b.max && !inclusive) {
    b.maxInclusive = false;
  }
}

function pickWitnessFromInterval(b: IntervalBound, isInt: boolean): number | null {
  if (b.min > b.max) return null;
  if (b.min === b.max && (!b.minInclusive || !b.maxInclusive)) return null;

  if (isInt) {
    const lo = b.min === -Infinity ? -Infinity : b.minInclusive ? Math.ceil(b.min) : Math.floor(b.min) + 1;
    const hi = b.max === Infinity ? Infinity : b.maxInclusive ? Math.floor(b.max) : Math.ceil(b.max) - 1;
    if (lo > hi) return null;
    if (lo !== -Infinity && hi !== Infinity) return Math.floor((lo + hi) / 2);
    if (lo !== -Infinity) return lo;
    if (hi !== Infinity) return hi;
    return 0;
  }

  if (b.min !== -Infinity && b.max !== Infinity) {
    return (b.min + b.max) / 2;
  }
  if (b.min !== -Infinity) {
    return b.minInclusive ? b.min : b.min + 1;
  }
  if (b.max !== Infinity) {
    return b.maxInclusive ? b.max : b.max - 1;
  }
  return 0;
}

function flipComparisonOp(op: string): string | null {
  switch (op) {
    case "<":
      return ">=";
    case "<=":
      return ">";
    case ">":
      return "<=";
    case ">=":
      return "<";
    default:
      return null;
  }
}

function pushNegationInward(expr: SExpr): SExpr {
  if ("atom" in expr) return expr;
  const items = expr.list;
  if (items.length === 2 && "atom" in items[0]! && items[0].atom === "not") {
    const inner = items[1]!;
    if ("list" in inner && inner.list.length >= 1 && "atom" in inner.list[0]!) {
      const iop = inner.list[0].atom;
      const iargs = inner.list.slice(1);
      if (iop === "not" && iargs.length === 1) {
        return pushNegationInward(iargs[0]!);
      }
      if (iop === "and") {
        return {
          list: [{ atom: "or" }, ...iargs.map((a) => pushNegationInward({ list: [{ atom: "not" }, a] }))],
        };
      }
      if (iop === "or") {
        return {
          list: [{ atom: "and" }, ...iargs.map((a) => pushNegationInward({ list: [{ atom: "not" }, a] }))],
        };
      }
      const flipped = flipComparisonOp(iop);
      if (flipped && iargs.length === 2) {
        return { list: [{ atom: flipped }, iargs[0]!, iargs[1]!] };
      }
    }
  }
  return expr;
}

function flattenAnd(expr: SExpr, out: SExpr[]): void {
  const norm = pushNegationInward(expr);
  if ("list" in norm && norm.list.length >= 1 && "atom" in norm.list[0]! && norm.list[0].atom === "and") {
    for (let i = 1; i < norm.list.length; i++) {
      flattenAnd(norm.list[i]!, out);
    }
    return;
  }
  out.push(norm);
}

/**
 * Analytical SMT-LIB 2 evaluator for ground and linear-arithmetic formulas (`QF_LRA`/`QF_LIA`).
 * Used when the native `z3` binary is unavailable (browser/WASM/CI environments) or `useZ3: false`.
 */
export function evaluateLinearAssertionsFallback(script: string): Z3QueryResult {
  try {
    const forms = parseAllSExprs(script);
    const declared = new Map<string, string>();
    const rawAssertions: SExpr[] = [];
    const requestedSymbols: string[] = [];
    const env = new Map<string, IfcSmtValue>();

    for (const form of forms) {
      if (!("list" in form) || form.list.length === 0 || !("atom" in form.list[0]!)) continue;
      const head = form.list[0].atom;

      if (head === "declare-const" && form.list.length >= 3 && "atom" in form.list[1]! && "atom" in form.list[2]!) {
        declared.set(form.list[1].atom, form.list[2].atom);
      } else if (
        head === "declare-fun" &&
        form.list.length >= 4 &&
        "atom" in form.list[1]! &&
        "list" in form.list[2]! &&
        form.list[2].list.length === 0 &&
        "atom" in form.list[3]!
      ) {
        declared.set(form.list[1].atom, form.list[3].atom);
      } else if (
        head === "define-fun" &&
        form.list.length >= 5 &&
        "atom" in form.list[1]! &&
        "list" in form.list[2]! &&
        form.list[2].list.length === 0
      ) {
        const res = evalSExpr(form.list[4]!, env);
        if (res.known) {
          env.set(form.list[1].atom, res.value);
        }
      } else if (head === "assert" && form.list.length >= 2) {
        flattenAnd(form.list[1]!, rawAssertions);
      } else if (head === "get-value" && form.list.length >= 2 && "list" in form.list[1]!) {
        for (const sym of form.list[1].list) {
          if ("atom" in sym) requestedSymbols.push(sym.atom);
        }
      }
    }

    // Fixed-point equality propagation for ground bindings `(= var expr)`
    let changed = true;
    while (changed) {
      changed = false;
      for (const expr of rawAssertions) {
        if (!("list" in expr) || expr.list.length !== 3 || !("atom" in expr.list[0]!)) continue;
        if (expr.list[0].atom !== "=") continue;
        const lhs = expr.list[1]!;
        const rhs = expr.list[2]!;
        if ("atom" in lhs && declared.has(lhs.atom) && !env.has(lhs.atom)) {
          const v = evalSExpr(rhs, env);
          if (v.known) {
            env.set(lhs.atom, v.value);
            changed = true;
            continue;
          }
        }
        if ("atom" in rhs && declared.has(rhs.atom) && !env.has(rhs.atom)) {
          const v = evalSExpr(lhs, env);
          if (v.known) {
            env.set(rhs.atom, v.value);
            changed = true;
          }
        }
      }
    }

    // Evaluate remaining assertions
    const unresolved: SExpr[] = [];
    for (const expr of rawAssertions) {
      const v = evalSExpr(expr, env);
      if (v.known) {
        if (v.value === false) return { status: "unsat" };
        if (v.value !== true) return { status: "error", reason: "assertion did not evaluate to boolean" };
      } else {
        unresolved.push(expr);
      }
    }

    // If single-variable open linear constraints remain, solve via interval intersection
    if (unresolved.length > 0) {
      const intervals = new Map<string, IntervalBound>();
      const getBound = (name: string) => {
        let b = intervals.get(name);
        if (!b) {
          b = defaultInterval(declared.get(name) === "Int");
          intervals.set(name, b);
        }
        return b;
      };

      const unhandled: SExpr[] = [];
      for (const expr of unresolved) {
        if ("list" in expr && expr.list.length === 3 && "atom" in expr.list[0]!) {
          const op = expr.list[0].atom;
          const lhs = expr.list[1]!;
          const rhs = expr.list[2]!;
          if ("atom" in lhs && declared.has(lhs.atom) && !env.has(lhs.atom)) {
            const rv = evalSExpr(rhs, env);
            if (rv.known && typeof rv.value === "number") {
              const b = getBound(lhs.atom);
              if (op === ">") tightenLower(b, rv.value, false);
              else if (op === ">=") tightenLower(b, rv.value, true);
              else if (op === "<") tightenUpper(b, rv.value, false);
              else if (op === "<=") tightenUpper(b, rv.value, true);
              else if (op === "=") {
                tightenLower(b, rv.value, true);
                tightenUpper(b, rv.value, true);
              } else {
                unhandled.push(expr);
              }
              continue;
            }
          }
          if ("atom" in rhs && declared.has(rhs.atom) && !env.has(rhs.atom)) {
            const lv = evalSExpr(lhs, env);
            if (lv.known && typeof lv.value === "number") {
              const b = getBound(rhs.atom);
              if (op === "<") tightenLower(b, lv.value, false);
              else if (op === "<=") tightenLower(b, lv.value, true);
              else if (op === ">") tightenUpper(b, lv.value, false);
              else if (op === ">=") tightenUpper(b, lv.value, true);
              else if (op === "=") {
                tightenLower(b, lv.value, true);
                tightenUpper(b, lv.value, true);
              } else {
                unhandled.push(expr);
              }
              continue;
            }
          }
        }
        unhandled.push(expr);
      }

      if (unhandled.length > 0) {
        return {
          status: "unknown",
          reason: "analytical fallback could not decide ungrounded or nonlinear assertions",
        };
      }

      for (const [sym, b] of intervals) {
        const w = pickWitnessFromInterval(b, declared.get(sym) === "Int");
        if (w === null) return { status: "unsat" };
        env.set(sym, w);
      }
    }

    const values = new Map<string, IfcSmtValue>();
    const targets = requestedSymbols.length > 0 ? requestedSymbols : Array.from(env.keys());
    for (const sym of targets) {
      if (env.has(sym)) {
        values.set(sym, env.get(sym)!);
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

/**
 * Runs SMT-LIB 2 verification using native `z3` when available and enabled,
 * seamlessly falling back to `evaluateLinearAssertionsFallback`.
 */
export async function runSmtVerification(
  script: string,
  options: Z3RunOptions & { useZ3?: boolean | undefined } = {},
): Promise<Z3QueryResult & { solver: "z3" | "analytical-fallback" }> {
  if (options.useZ3 !== false) {
    const available = await isZ3Available(options.z3Path);
    if (available) {
      const res = await runZ3SmtScript(script, options);
      if (res.status === "sat" || res.status === "unsat") {
        return { ...res, solver: "z3" };
      }
    }
  }
  const fallback = evaluateLinearAssertionsFallback(script);
  return { ...fallback, solver: "analytical-fallback" };
}
