// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Evaluates PSCAD parameter expressions: numeric literals with optional unit suffix
 * (`0.05 [s]`, `2.0 [kV] + 500 [V]`), `$Param` identifiers, math functions/constants
 * (`sqrt`, `sin`, `cos`, `tan`, `exp`, `log`, `abs`, `pi`), `**`/`^`, and basic arithmetic.
 */
export type ParamScope = Map<string, number>;

const scopeSiUnitKeys = new WeakMap<ParamScope, Set<string>>();

function markScopeSiUnit(scope: ParamScope, key: string, hasSiUnit: boolean): void {
  let set = scopeSiUnitKeys.get(scope);
  const bare = key.startsWith("$") ? key.slice(1) : key;
  const prefixed = `$${bare}`;
  if (hasSiUnit) {
    if (!set) {
      set = new Set<string>();
      scopeSiUnitKeys.set(scope, set);
    }
    set.add(bare);
    set.add(prefixed);
  } else if (set) {
    set.delete(bare);
    set.delete(prefixed);
  }
}

function scopeKeyHasSiUnit(scope: ParamScope, ident: string): boolean {
  const set = scopeSiUnitKeys.get(scope);
  if (!set) return false;
  return set.has(ident) || (ident.startsWith("$") ? set.has(ident.slice(1)) : set.has(`$${ident}`));
}

/** Creates a shallow copy of `source` preserving SI-unit provenance for `evalParamExprInUnit`. */
export function copyParamScope(source: ParamScope): ParamScope {
  const copy = new Map(source);
  const srcSet = scopeSiUnitKeys.get(source);
  if (srcSet && srcSet.size > 0) {
    scopeSiUnitKeys.set(copy, new Set(srcSet));
  }
  return copy;
}

/** Evaluates `raw` against `evalScope`, stores it under `key` in `scope`, and tracks SI-unit provenance. */
export function setScopeParam(
  scope: ParamScope,
  key: string,
  raw: string | number | undefined,
  evalScope: ParamScope = scope,
): number | undefined {
  const res = evalParamInternal(raw, evalScope);
  if (!res || !Number.isFinite(res.value)) return undefined;
  scope.set(key, res.value);
  markScopeSiUnit(scope, key, res.hasSiUnit);
  return res.value;
}

const TRAILING_UNIT_RE = /\s*\[([^\]]*)\]\s*$/;
const INLINE_UNIT_RE = /^\s*\[([^\]]*)\]/;
const PREFIX: Record<string, number> = {
  p: 1e-12,
  n: 1e-9,
  u: 1e-6,
  µ: 1e-6,
  μ: 1e-6,
  m: 1e-3,
  c: 1e-2,
  k: 1e3,
  M: 1e6,
  G: 1e9,
};
const BASE_UNITS = /^(ohms?|Ω|var|va|w|v|a|h|f|sec|s|hz|m|rad|deg)$/i;

function resolvePrefixScale(ch: string): number | undefined {
  if (PREFIX[ch] !== undefined) return PREFIX[ch];
  if (ch !== "m" && ch !== "M") {
    return PREFIX[ch.toLowerCase()];
  }
  return undefined;
}

/**
 * SI scale of a PSCAD unit suffix such as `uF`, `kV`, `MVAR`, `mm`, `km`, `ohms`, `sec`;
 * returns 1 for base or unknown units.
 */
export function unitScale(unit: string): number {
  const u = unit.trim();
  if (u === "" || BASE_UNITS.test(u)) return 1;
  if (u.length < 2) return 1;
  const prefix = resolvePrefixScale(u[0]!);
  if (prefix !== undefined && BASE_UNITS.test(u.slice(1))) return prefix;
  return 1;
}

function isSiUnit(unit: string): boolean {
  const u = unit.trim();
  if (u === "") return false;
  if (BASE_UNITS.test(u)) return true;
  if (u.length < 2) return false;
  const prefix = resolvePrefixScale(u[0]!);
  return prefix !== undefined && BASE_UNITS.test(u.slice(1));
}

function lookupScope(scope: ParamScope, ident: string): number | undefined {
  if (scope.has(ident)) return scope.get(ident);
  if (ident.startsWith("$")) {
    const bare = ident.slice(1);
    if (scope.has(bare)) return scope.get(bare);
  } else {
    const prefixed = `$${ident}`;
    if (scope.has(prefixed)) return scope.get(prefixed);
  }
  return undefined;
}

const PLAIN_NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
const SIMPLE_NUM_UNIT_RE = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)\s*\[([^\]]*)\]$/;
const SIMPLE_IDENT_RE = /^\$?[A-Za-z_][A-Za-z0-9_]*$/;

function evalParamInternal(
  raw: string | number | undefined,
  scope: ParamScope,
): { value: number; hasSiUnit: boolean } | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number") return Number.isFinite(raw) ? { value: raw, hasSiUnit: false } : undefined;
  const src = raw.trim();
  if (src === "") return undefined;

  if (/^(true|\.true\.)$/i.test(src)) return { value: 1, hasSiUnit: false };
  if (/^(false|\.false\.)$/i.test(src)) return { value: 0, hasSiUnit: false };

  // Zero-closure fast paths for the overwhelming majority of numeric/unit/ident literals
  if (!src.includes("[")) {
    if (PLAIN_NUMBER_RE.test(src)) {
      const n = Number(src);
      return Number.isFinite(n) ? { value: n, hasSiUnit: false } : undefined;
    }
    if (SIMPLE_IDENT_RE.test(src)) {
      const fromScope = lookupScope(scope, src);
      if (fromScope !== undefined) {
        return Number.isFinite(fromScope) ? { value: fromScope, hasSiUnit: scopeKeyHasSiUnit(scope, src) } : undefined;
      }
      if (!src.startsWith("$") && src.toLowerCase() === "pi") {
        return { value: Math.PI, hasSiUnit: false };
      }
      return undefined;
    }
  } else {
    const m = SIMPLE_NUM_UNIT_RE.exec(src);
    if (m) {
      const n = Number(m[1]);
      if (!Number.isFinite(n)) return undefined;
      const u = m[2] ?? "";
      return { value: n * unitScale(u), hasSiUnit: isSiUnit(u) };
    }
  }

  let i = 0;
  let failed = false;
  let sawSiUnit = false;
  const peek = (): string => src[i] ?? "";
  const ws = (): void => {
    while (/\s/.test(peek())) i++;
  };

  const consumeUnitMultiplier = (): number => {
    const m = INLINE_UNIT_RE.exec(src.slice(i));
    if (!m) return 1;
    i += m[0].length;
    const u = m[1] ?? "";
    if (isSiUnit(u)) sawSiUnit = true;
    return unitScale(u);
  };

  const primary = (): number => {
    ws();
    const c = peek();
    if (c === "(") {
      i++;
      const v = additive();
      ws();
      if (peek() === ")") i++;
      else failed = true;
      return v * consumeUnitMultiplier();
    }
    const num = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i));
    if (num) {
      i += num[0].length;
      return Number(num[0]) * consumeUnitMultiplier();
    }
    const id = /^\$?[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
    if (id) {
      const ident = id[0];
      i += ident.length;
      ws();
      if (!ident.startsWith("$") && peek() === "(") {
        i++;
        const arg = additive();
        ws();
        if (peek() === ")") i++;
        else failed = true;
        const fn = ident.toLowerCase();
        let val: number;
        if (fn === "sqrt") val = Math.sqrt(arg);
        else if (fn === "sin") val = Math.sin(arg);
        else if (fn === "cos") val = Math.cos(arg);
        else if (fn === "tan") val = Math.tan(arg);
        else if (fn === "exp") val = Math.exp(arg);
        else if (fn === "log" || fn === "ln") val = Math.log(arg);
        else if (fn === "log10") val = Math.log10(arg);
        else if (fn === "abs") val = Math.abs(arg);
        else {
          failed = true;
          val = 0;
        }
        return val * consumeUnitMultiplier();
      }
      const fromScope = lookupScope(scope, ident);
      let val: number;
      if (fromScope !== undefined) {
        val = fromScope;
        if (scopeKeyHasSiUnit(scope, ident)) sawSiUnit = true;
      } else if (!ident.startsWith("$") && ident.toLowerCase() === "pi") {
        val = Math.PI;
      } else {
        failed = true;
        val = 0;
      }
      return val * consumeUnitMultiplier();
    }
    failed = true;
    return 0;
  };

  const unary = (): number => {
    ws();
    const c = peek();
    if (c === "-") {
      i++;
      return -unary();
    }
    if (c === "+") {
      i++;
      return unary();
    }
    return power();
  };

  const power = (): number => {
    const base = primary();
    ws();
    if (src.slice(i, i + 2) === "**") {
      i += 2;
      return Math.pow(base, unary());
    }
    if (peek() === "^") {
      i++;
      return Math.pow(base, unary());
    }
    return base;
  };

  const multiplicative = (): number => {
    let v = unary();
    for (;;) {
      ws();
      const c = peek();
      if (c === "*" && src[i + 1] !== "*") {
        i++;
        v *= unary();
      } else if (c === "/") {
        i++;
        v /= unary();
      } else return v;
    }
  };

  const additive = (): number => {
    let v = multiplicative();
    for (;;) {
      ws();
      const c = peek();
      if (c === "+") {
        i++;
        v += multiplicative();
      } else if (c === "-") {
        i++;
        v -= multiplicative();
      } else return v;
    }
  };

  const result = additive() * consumeUnitMultiplier();
  ws();
  if (failed || i < src.length || !Number.isFinite(result)) return undefined;
  return { value: result, hasSiUnit: sawSiUnit };
}

/** Returns `undefined` when the expression cannot be fully evaluated. */
export function evalParamExpr(raw: string | number | undefined, scope: ParamScope): number | undefined {
  return evalParamInternal(raw, scope)?.value;
}

/** Resolves a parameter bag into numbers where possible, leaving unresolved entries untouched. */
export function resolveParamBag(
  params: Record<string, string | number>,
  scope: ParamScope,
): Record<string, string | number> {
  const out: Record<string, string | number> = {};
  for (const [k, v] of Object.entries(params)) {
    if (typeof v === "string" || typeof v === "number") {
      const n = evalParamExpr(v, scope);
      out[k] = n === undefined ? v : n;
    } else if (v !== undefined) out[k] = v as string | number;
  }
  return out;
}

export type ParamUnit =
  "V" | "kV" | "VA" | "MVA" | "W" | "MW" | "VAR" | "MVAR" | "A" | "kA" | "ohm" | "H" | "F" | "s" | "Hz" | "m";

/**
 * Evaluates a PSCAD parameter expression in `targetUnit`.
 * When `raw` has an explicit SI `[unit]` suffix (e.g. `"230.0 [kV]"`, `"230000 [V]"`),
 * scales from that unit into `targetUnit`. Unitless expressions are returned unchanged.
 */
export function evalParamExprInUnit(
  raw: string | number | undefined,
  scope: ParamScope,
  targetUnit: ParamUnit,
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : undefined;
  const evaluated = evalParamInternal(raw, scope);
  if (!evaluated) return undefined;
  const trailingMatch = TRAILING_UNIT_RE.exec(raw);
  if (evaluated.hasSiUnit || (trailingMatch && isSiUnit(trailingMatch[1]!))) {
    return evaluated.value / unitScale(targetUnit);
  }
  return evaluated.value;
}
