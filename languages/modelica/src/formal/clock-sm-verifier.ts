// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @module formal/clock-sm-verifier
 *
 * Synchronous clock-domain crossing, sample/hold freshness, and Modelica 3.3+
 * hierarchical state machine livelock/deadlock verification (`M7506`, `M7507`).
 *
 * Lowers:
 *   - Clock domains (`Clock(...)`, `sample`, `hold`, `subSample`, `superSample`, `shiftSample`, `backSample`)
 *     and freshness bounds into `IC3Engine` (`TransitionSystem`) + `SpacerEngine` (`ChcSystem`).
 *   - State machines (`initialState`, `transition`) into `IC3Engine` + `SpacerEngine` to detect
 *     immediate-transition zero-time cycles and non-progressing trap SCC livelocks.
 */

import { type Range, StringWriter } from "@modelscript/dsl/utils";
import { ChcSystem, DaeIntervalEvaluator, SpacerEngine } from "@modelscript/formal";
import {
  ArenaDAEPrinter,
  type ArenaStateMachine,
  BinOp,
  DAEBuilder,
  EqKind,
  ExprKind,
  IC3Engine,
  NumericalInterval,
  type TransitionSystem,
  VarType,
} from "@modelscript/runtime";
import { type ErrorCodeDef, ModelicaErrorCode } from "../errors.js";
import type { CstNodeLike } from "../flattener/expressions/cst-utils.js";
import type { ModelicaFormalDiagnostic } from "./formal-verifier.js";
import { findCstNodesByType } from "./modelica-cfg-lowerer.js";

/** Parsed clock partition descriptor extracted from DAE arena / CST. */
export interface ClockDomainInfo {
  domainId: string;
  periodSec: number | null;
  sourceVar?: string | undefined;
}

/** Result returned by {@link verifyClocksAndStateMachinesFormal}. */
export interface ClockSmVerificationResult {
  clockDomains: ClockDomainInfo[];
  diagnostics: ModelicaFormalDiagnostic[];
  provedFreshnessSafe: boolean;
  provedLivelockFree: boolean;
}

function makeClockSmDiag(
  def: ErrorCodeDef,
  className: string,
  range: Range | null,
  args: string[],
): ModelicaFormalDiagnostic {
  return {
    code: def.code,
    rule: def.rule,
    severity: def.severity,
    message: (def.message as (...a: string[]) => string)(...args),
    range,
    className,
    category: "state-machine",
  };
}

function printArenaExprText(arena: DAEBuilder, exprId: number): string {
  if (exprId < 0) return "?";
  try {
    const out = new StringWriter();
    const printer = new ArenaDAEPrinter(out, arena, true);
    return printer.printExprToString(exprId);
  } catch {
    return `expr#${exprId}`;
  }
}

function evalScalarConst(arena: DAEBuilder, exprId: number): number | null {
  if (exprId < 0) return null;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.RealLiteral) return arena.getExprRealValue(exprId);
  if (k === ExprKind.IntLiteral) return arena.getExprData1(exprId);
  if (k === ExprKind.Negate) {
    const inner = evalScalarConst(arena, arena.getExprLeft(exprId));
    return inner !== null ? -inner : null;
  }
  return null;
}

function getCallArgs(arena: DAEBuilder, callExprId: number): number[] {
  const argc = arena.getExprRight(callExprId);
  const out: number[] = [];
  for (let i = 0; i < argc; i++) {
    out.push(i === 0 ? arena.getExprLeft(callExprId) : arena.getExprLeft(callExprId + i));
  }
  return out;
}

function collectExprVarNames(arena: DAEBuilder, exprId: number, out: Set<string>, depth = 0): void {
  if (exprId < 0 || depth > 48) return;
  const k = arena.getExprKind(exprId);
  if (k === ExprKind.Name) {
    const vIdx = arena.lookupVariable(arena.getExprData1(exprId));
    const nm = vIdx >= 0 ? arena.getVarName(vIdx) : (arena.interner.resolve(arena.getExprData1(exprId)) ?? "");
    if (nm && nm !== "time") out.add(nm);
    return;
  }
  if (k === ExprKind.Negate || k === ExprKind.Unary || k === ExprKind.Pre) {
    collectExprVarNames(arena, arena.getExprLeft(exprId), out, depth + 1);
  } else if (k === ExprKind.Der) {
    collectExprVarNames(arena, arena.getExprData1(exprId), out, depth + 1);
  } else if (k === ExprKind.Binary || k === ExprKind.Subscript) {
    collectExprVarNames(arena, arena.getExprLeft(exprId), out, depth + 1);
    collectExprVarNames(arena, arena.getExprRight(exprId), out, depth + 1);
  } else if (k === ExprKind.IfElse) {
    collectExprVarNames(arena, arena.getExprData1(exprId), out, depth + 1);
    collectExprVarNames(arena, arena.getExprLeft(exprId), out, depth + 1);
    collectExprVarNames(arena, arena.getExprRight(exprId), out, depth + 1);
  } else if (k === ExprKind.Call) {
    for (const arg of getCallArgs(arena, exprId)) {
      collectExprVarNames(arena, arg, out, depth + 1);
    }
  }
}

interface FreshnessRequirement {
  signal: string;
  maxAgeSec: number;
}

function readFreshnessRequirements(classCst: CstNodeLike | null | undefined): FreshnessRequirement[] {
  if (!classCst) return [];
  const reqs: FreshnessRequirement[] = [];
  const walk = (n: CstNodeLike): void => {
    if (!n) return;
    if (n !== classCst && n.type === "class_definition") return;
    if (n.type === "element_modification") {
      const nm = (
        n.childForFieldName?.("name") ?? n.children?.find((c: CstNodeLike) => c.type === "name")
      )?.text?.trim();
      if (nm === "__ModelScript_freshness") {
        const modNode =
          n.childForFieldName?.("modification") ?? n.children?.find((c: CstNodeLike) => c.type === "modification");
        const raw = modNode?.text?.trim() ?? "";
        const eqPos = raw.indexOf("=");
        let txt = eqPos >= 0 ? raw.slice(eqPos + 1).trim() : raw;
        if (txt.startsWith('"') && txt.endsWith('"') && txt.length >= 2) txt = txt.slice(1, -1);
        const sigMatch = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*<=\s*([0-9]+(?:\.[0-9]+)?)\s*$/.exec(txt);
        if (sigMatch) {
          reqs.push({ signal: sigMatch[1]!, maxAgeSec: Number(sigMatch[2]!) });
        } else {
          const numMatch = /^\s*([0-9]+(?:\.[0-9]+)?)\s*$/.exec(txt);
          if (numMatch) {
            reqs.push({ signal: "*", maxAgeSec: Number(numMatch[1]!) });
          }
        }
        return;
      }
    }
    for (const ch of n.children ?? []) walk(ch);
  };
  walk(classCst);
  return reqs;
}

interface ClockCrossingCheck {
  signal: string;
  srcDomain: string;
  dstDomain: string;
  srcPeriod: number | null;
  dstPeriod: number | null;
  hasBridgeOperator: boolean;
  bridgeKind?: "hold" | "subSample" | "superSample" | "shiftSample" | "backSample" | undefined;
}

/**
 * Uses `IC3Engine` on a 4-bit synchronization & freshness `TransitionSystem` to prove
 * whether a cross-domain signal read can violate synchronous clock-domain isolation.
 */
function checkClockCrossingWithIc3(crossing: ClockCrossingCheck): boolean {
  // Variables: 1 = srcUpdated, 2 = bridgeHeld, 3 = dstReads, 4 = unsafeRead
  const stateVars = [1, 2, 3, 4];
  const nextStateVars = [5, 6, 7, 8];
  const initClauses: number[][] = [[-1], [-2], [-3], [-4]];
  const transClauses: number[][] = [];

  if (crossing.hasBridgeOperator && crossing.bridgeKind !== "hold") {
    // Explicit synchronous rate-conversion operator (subSample/superSample/shiftSample/backSample)
    // maintains valid phase alignment once src updates.
    transClauses.push([6]); // bridgeHeld' = true
    transClauses.push([-8]); // unsafeRead' = false
  } else if (crossing.hasBridgeOperator && crossing.bridgeKind === "hold" && crossing.dstDomain === "continuous") {
    // Valid hold() from clocked -> continuous domain preserves piece-wise constant safety.
    transClauses.push([6]);
    transClauses.push([-8]);
  } else {
    // Unbridged cross-domain access or hold() consumed in an incompatible clocked domain:
    // bridgeHeld' = false, dstReads' = true => unsafeRead' = true.
    transClauses.push([-6]);
    transClauses.push([7]);
    transClauses.push([6, -7, 8]); // !bridgeHeld' && dstReads' => unsafeRead'
  }

  const ts: TransitionSystem = {
    stateVars,
    nextStateVars,
    initClauses,
    transClauses,
    propClauses: [[-4]], // safety: never unsafeRead
  };
  const proof = new IC3Engine(ts).verify(6);
  return proof.isProvenInvariant;
}

/**
 * Uses `SpacerEngine` (`ChcSystem`) to verify whether sample/hold freshness age
 * between producer period `prodPeriod` and consumer period `consPeriod` stays within `maxAgeSec`.
 */
function checkSampleHoldFreshnessWithSpacer(
  prodPeriod: number,
  consPeriod: number,
  maxAgeSec: number,
): { safe: boolean; summary: string } {
  const chc = new ChcSystem();
  chc.addPredicate({ name: "ClockFreshness", arity: 1, varNames: ["age"], types: ["real"] });
  chc.addFact("ClockFreshness", ["age"], [{ expr: { kind: "var", name: "age" }, rel: "==", rhs: 0 }]);

  // Producer executes at most every `prodPeriod` seconds; worst-case hold age before
  // next refresh reaches `max(prodPeriod, consPeriod)`.
  const worstDelta = Math.max(prodPeriod, consPeriod);
  chc.addRule(
    { name: "ClockFreshness", args: ["age_next"] },
    [{ name: "ClockFreshness", args: ["age"] }],
    [
      { expr: { kind: "var", name: "age" }, rel: ">=", rhs: 0 },
      { expr: { kind: "var", name: "age_next" }, rel: "==", rhs: worstDelta },
    ],
    "SampleHoldStep",
  );

  chc.addQuery(
    [{ name: "ClockFreshness", args: ["age"] }],
    [{ expr: { kind: "var", name: "age" }, rel: ">", rhs: maxAgeSec }],
    "FreshnessViolation",
  );

  const res = new SpacerEngine(chc, { maxDepth: 6 }).check();
  return { safe: res.status !== "UNSAFE", summary: res.summary };
}

function analyzeSynchronousClocks(
  arena: DAEBuilder,
  className: string,
  classRange: Range | null,
  classCst: CstNodeLike | null | undefined,
): { domains: ClockDomainInfo[]; diagnostics: ModelicaFormalDiagnostic[]; provedFreshnessSafe: boolean } {
  const diagnostics: ModelicaFormalDiagnostic[] = [];
  const domains = new Map<string, ClockDomainInfo>();
  const varToDomain = new Map<string, string>();
  const freshnessReqs = readFreshnessRequirements(classCst);
  let provedFreshnessSafe = true;

  // 1. Identify explicit Clock variables and parameter/binding clock periods
  for (let v = 0; v < arena.varCount; v++) {
    if (arena.isVarRemoved(v) || arena.isVarVirtual(v)) continue;
    const vName = arena.getVarName(v);
    if (arena.getVarType(v) === VarType.Clock) {
      let periodSec: number | null = null;
      const bExpr = arena.getVarBindingExpr(v) ?? arena.getVarExpression(v);
      if (bExpr !== undefined && bExpr >= 0 && arena.getExprKind(bExpr) === ExprKind.Call) {
        const fn = arena.interner.resolve(arena.getExprData1(bExpr)) ?? "";
        const args = getCallArgs(arena, bExpr);
        if (fn === "Clock") {
          if (args.length === 1) {
            periodSec = evalScalarConst(arena, args[0]!);
          } else if (args.length >= 2) {
            const num = evalScalarConst(arena, args[0]!);
            const den = evalScalarConst(arena, args[1]!);
            if (num !== null && den !== null && den > 0) periodSec = num / den;
          }
        }
      }
      const domId = `clock:${vName}`;
      domains.set(domId, { domainId: domId, periodSec, sourceVar: vName });
      varToDomain.set(vName, domId);
    }
  }

  // 2. Supplement clock partitions from CST (`Clock(...)`, `sample(...)`, `subSample(...)`, `superSample(...)`, `hold(...)`)
  const parseClockExprText = (txt: string): number | null => {
    const cm1 = /Clock\s*\(\s*([0-9]+(?:\.[0-9]+)?)\s*\)/.exec(txt);
    if (cm1) return Number(cm1[1]!);
    const cm2 = /Clock\s*\(\s*([0-9]+(?:\.[0-9]+)?)\s*,\s*([0-9]+(?:\.[0-9]+)?)\s*\)/.exec(txt);
    if (cm2 && Number(cm2[2]!) > 0) return Number(cm2[1]!) / Number(cm2[2]!);
    const sm = /sample\s*\(\s*[^,]+,\s*([0-9]+(?:\.[0-9]+)?)\s*\)/.exec(txt);
    if (sm) return Number(sm[1]!);
    return null;
  };

  if (classCst) {
    for (const comp of findCstNodesByType(classCst, "component_clause")) {
      const txt = String(comp.text ?? "");
      if (/\bClock\b/.test(txt)) {
        const dm = /\bClock\s+([A-Za-z_][A-Za-z0-9_]*)/.exec(txt);
        if (dm) {
          const clkName = dm[1]!;
          const domId = `clock:${clkName}`;
          const p = parseClockExprText(txt) ?? domains.get(domId)?.periodSec ?? null;
          domains.set(domId, { domainId: domId, periodSec: p, sourceVar: clkName });
          varToDomain.set(clkName, domId);
        }
      }
    }
  }

  // 3. Scan arena equations for Clock/sample/hold/subSample/superSample/previous operators
  interface PendingClockEq {
    eqText: string;
    lhsVars: Set<string>;
    rhsVars: Set<string>;
    calls: Array<{ fn: string; args: string[]; fullText: string }>;
  }
  const clockEqs: PendingClockEq[] = [];

  const collectCalls = (
    exprId: number,
    out: Array<{ fn: string; args: string[]; fullText: string }>,
    depth = 0,
  ): void => {
    if (exprId < 0 || depth > 48) return;
    const k = arena.getExprKind(exprId);
    if (k === ExprKind.Call) {
      const fn = arena.interner.resolve(arena.getExprData1(exprId)) ?? "";
      const args = getCallArgs(arena, exprId).map((a) => printArenaExprText(arena, a));
      out.push({ fn, args, fullText: printArenaExprText(arena, exprId) });
      for (const a of getCallArgs(arena, exprId)) collectCalls(a, out, depth + 1);
    } else if (k === ExprKind.Binary) {
      collectCalls(arena.getExprLeft(exprId), out, depth + 1);
      collectCalls(arena.getExprRight(exprId), out, depth + 1);
    } else if (k === ExprKind.Negate || k === ExprKind.Unary || k === ExprKind.Pre) {
      collectCalls(arena.getExprLeft(exprId), out, depth + 1);
    } else if (k === ExprKind.Der) {
      collectCalls(arena.getExprData1(exprId), out, depth + 1);
    } else if (k === ExprKind.IfElse) {
      collectCalls(arena.getExprData1(exprId), out, depth + 1);
      collectCalls(arena.getExprLeft(exprId), out, depth + 1);
      collectCalls(arena.getExprRight(exprId), out, depth + 1);
    }
  };

  for (let eq = 0; eq < arena.eqCount; eq++) {
    if (arena.isEqRemoved?.(eq)) continue;
    const ek = arena.getEqKind(eq);
    if (ek !== EqKind.Simple && ek !== EqKind.When) continue;
    const lhs = arena.getEqLhs(eq);
    const rhs = arena.getEqRhs(eq);
    const lhsVars = new Set<string>();
    const rhsVars = new Set<string>();
    const calls: Array<{ fn: string; args: string[]; fullText: string }> = [];
    collectExprVarNames(arena, lhs, lhsVars);
    collectExprVarNames(arena, rhs, rhsVars);
    collectCalls(lhs, calls);
    collectCalls(rhs, calls);

    const eqText = `${printArenaExprText(arena, lhs)} = ${printArenaExprText(arena, rhs)}`;
    clockEqs.push({ eqText, lhsVars, rhsVars, calls });

    // Infer clock domain propagation from calls
    for (const c of calls) {
      if (c.fn === "Clock" && lhsVars.size === 1) {
        const target = Array.from(lhsVars)[0]!;
        const p = parseClockExprText(c.fullText);
        const domId = `clock:${target}`;
        domains.set(domId, { domainId: domId, periodSec: p, sourceVar: target });
        varToDomain.set(target, domId);
      } else if (c.fn === "sample" && c.args.length >= 2 && lhsVars.size === 1) {
        const target = Array.from(lhsVars)[0]!;
        const clkArg = c.args[1]!.trim();
        const domId = varToDomain.get(clkArg) ?? `clock:${clkArg}`;
        if (!domains.has(domId)) {
          domains.set(domId, { domainId: domId, periodSec: parseClockExprText(clkArg), sourceVar: clkArg });
        }
        varToDomain.set(target, domId);
      } else if (
        (c.fn === "subSample" || c.fn === "superSample" || c.fn === "shiftSample" || c.fn === "backSample") &&
        c.args.length >= 1 &&
        lhsVars.size === 1
      ) {
        const target = Array.from(lhsVars)[0]!;
        const srcArg = c.args[0]!.trim();
        const srcDomId = varToDomain.get(srcArg) ?? `clock:${srcArg}`;
        const srcPeriod = domains.get(srcDomId)?.periodSec ?? null;
        const factor = c.args[1] ? Number(c.args[1]) : NaN;
        let derivedPeriod = srcPeriod;
        if (srcPeriod !== null && Number.isFinite(factor) && factor > 0) {
          if (c.fn === "subSample") derivedPeriod = srcPeriod * factor;
          else if (c.fn === "superSample") derivedPeriod = srcPeriod / factor;
        }
        const domId = `clock:${target}`;
        domains.set(domId, { domainId: domId, periodSec: derivedPeriod, sourceVar: target });
        varToDomain.set(target, domId);
      }
    }
  }

  // Fallback CST scan for simple clocked equations that may not carry Clock() calls into arena
  const splitTopLevelArgs = (raw: string): string[] => {
    const res: string[] = [];
    let depth = 0;
    let start = 0;
    for (let i = 0; i < raw.length; i++) {
      const ch = raw.charCodeAt(i);
      if (ch === 40 /* '(' */) depth++;
      else if (ch === 41 /* ')' */ && depth > 0) depth--;
      else if (ch === 44 /* ',' */ && depth === 0) {
        res.push(raw.slice(start, i).trim());
        start = i + 1;
      }
    }
    const tail = raw.slice(start).trim();
    if (tail) res.push(tail);
    return res;
  };

  if (classCst) {
    for (const se of findCstNodesByType(classCst, "simple_equation")) {
      const txt = String(se.text ?? "").trim();
      const m =
        /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(sample|subSample|superSample|shiftSample|backSample|hold)\s*\((.+)\)\s*;?$/.exec(
          txt,
        );
      if (!m) continue;
      const lhsVar = m[1]!;
      if (varToDomain.has(lhsVar)) continue;
      const op = m[2]!;
      const args = splitTopLevelArgs(m[3]!);
      if (op === "sample" && args[1]) {
        const clkName = args[1]!;
        const domId = varToDomain.get(clkName) ?? `clock:${clkName}`;
        if (!domains.has(domId)) {
          domains.set(domId, { domainId: domId, periodSec: parseClockExprText(clkName), sourceVar: clkName });
        }
        varToDomain.set(lhsVar, domId);
      } else if ((op === "subSample" || op === "superSample") && args[0]) {
        const srcDomId = varToDomain.get(args[0]!) ?? `clock:${args[0]!}`;
        const srcPeriod = domains.get(srcDomId)?.periodSec ?? null;
        const factor = args[1] ? Number(args[1]) : NaN;
        let derivedPeriod = srcPeriod;
        if (srcPeriod !== null && Number.isFinite(factor) && factor > 0) {
          derivedPeriod = op === "subSample" ? srcPeriod * factor : srcPeriod / factor;
        }
        const domId = `clock:${lhsVar}`;
        domains.set(domId, { domainId: domId, periodSec: derivedPeriod, sourceVar: lhsVar });
        varToDomain.set(lhsVar, domId);
      }
    }
  }

  // Fixed-point propagation of clock domains across single-domain equations (e.g. `y = x + previous(y)`)
  for (let pass = 0; pass < 4; pass++) {
    let changed = false;
    for (const ceq of clockEqs) {
      const hasBridge = ceq.calls.some(
        (c) =>
          c.fn === "hold" ||
          c.fn === "sample" ||
          c.fn === "subSample" ||
          c.fn === "superSample" ||
          c.fn === "shiftSample" ||
          c.fn === "backSample",
      );
      if (hasBridge) continue;
      const doms = new Set<string>();
      for (const v of ceq.lhsVars) {
        const d = varToDomain.get(v);
        if (d) doms.add(d);
      }
      for (const v of ceq.rhsVars) {
        const d = varToDomain.get(v);
        if (d) doms.add(d);
      }
      if (doms.size === 1) {
        const domId = Array.from(doms)[0]!;
        for (const v of ceq.lhsVars) {
          if (!varToDomain.has(v)) {
            varToDomain.set(v, domId);
            changed = true;
          }
        }
      }
    }
    if (!changed) break;
  }

  // 4. Verify crossings via IC3Engine & freshness bounds via SpacerEngine
  const reportedCrossingKeys = new Set<string>();

  for (const ceq of clockEqs) {
    // Direct check for hold(sig) nested inside clocked operators or der(hold(sig))
    for (const c of ceq.calls) {
      if (c.fn === "hold" && c.args[0]) {
        const heldSig = c.args[0].trim();
        const srcDom = varToDomain.get(heldSig) ?? "clock:unknown";
        const srcPeriod = domains.get(srcDom)?.periodSec ?? null;
        const lhsDoms = Array.from(ceq.lhsVars)
          .map((v) => varToDomain.get(v))
          .filter((d): d is string => d !== undefined);
        const dstDom = lhsDoms[0] ?? "continuous";
        const dstPeriod = dstDom === "continuous" ? null : (domains.get(dstDom)?.periodSec ?? null);

        // If hold() is assigned into a clocked domain (non-continuous), IC3 proves domain mismatch
        if (dstDom !== "continuous" && dstDom !== srcDom) {
          const crossing: ClockCrossingCheck = {
            signal: heldSig,
            srcDomain: srcDom,
            dstDomain: dstDom,
            srcPeriod,
            dstPeriod,
            hasBridgeOperator: true,
            bridgeKind: "hold",
          };
          if (!checkClockCrossingWithIc3(crossing)) {
            const key = `hold-mismatch:${heldSig}:${dstDom}`;
            if (!reportedCrossingKeys.has(key)) {
              reportedCrossingKeys.add(key);
              diagnostics.push(
                makeClockSmDiag(ModelicaErrorCode.FORMAL_CLOCK_DOMAIN_CROSSING_UNSAFE, className, classRange, [
                  className,
                  `hold(${heldSig}) from '${srcDom}' cannot feed clocked partition '${dstDom}' (IC3 synchronization failure)`,
                ]),
              );
            }
          }
        }

        // Freshness bound verification via SpacerEngine when producer period and freshness limit are known
        if (srcPeriod !== null) {
          for (const req of freshnessReqs) {
            if (req.signal === "*" || req.signal === heldSig || ceq.lhsVars.has(req.signal)) {
              const spacerRes = checkSampleHoldFreshnessWithSpacer(srcPeriod, dstPeriod ?? srcPeriod, req.maxAgeSec);
              if (!spacerRes.safe) {
                provedFreshnessSafe = false;
                const key = `freshness:${heldSig}:${req.maxAgeSec}`;
                if (!reportedCrossingKeys.has(key)) {
                  reportedCrossingKeys.add(key);
                  diagnostics.push(
                    makeClockSmDiag(ModelicaErrorCode.FORMAL_CLOCK_DOMAIN_CROSSING_UNSAFE, className, classRange, [
                      className,
                      `sample/hold freshness bound '${req.signal} <= ${req.maxAgeSec}s' violated by period ${srcPeriod}s (${spacerRes.summary})`,
                    ]),
                  );
                }
              }
            }
          }
        }
      }
    }

    // Check unbridged cross-domain variable mixing on simple equations
    const hasSyncBridge = ceq.calls.some(
      (c) =>
        c.fn === "hold" ||
        c.fn === "sample" ||
        c.fn === "subSample" ||
        c.fn === "superSample" ||
        c.fn === "shiftSample" ||
        c.fn === "backSample" ||
        c.fn === "noClock",
    );
    if (!hasSyncBridge) {
      const eqDomIds = new Set<string>();
      for (const v of [...ceq.lhsVars, ...ceq.rhsVars]) {
        const d = varToDomain.get(v);
        if (d) eqDomIds.add(d);
      }
      if (eqDomIds.size > 1) {
        const domList = Array.from(eqDomIds).sort();
        const crossing: ClockCrossingCheck = {
          signal: ceq.eqText,
          srcDomain: domList[0]!,
          dstDomain: domList[1]!,
          srcPeriod: domains.get(domList[0]!)?.periodSec ?? null,
          dstPeriod: domains.get(domList[1]!)?.periodSec ?? null,
          hasBridgeOperator: false,
        };
        if (!checkClockCrossingWithIc3(crossing)) {
          const key = `mix:${domList.join("|")}:${ceq.eqText}`;
          if (!reportedCrossingKeys.has(key)) {
            reportedCrossingKeys.add(key);
            diagnostics.push(
              makeClockSmDiag(ModelicaErrorCode.FORMAL_CLOCK_DOMAIN_CROSSING_UNSAFE, className, classRange, [
                className,
                `unbridged crossing between '${domList[0]}' and '${domList[1]}' in '${ceq.eqText}'`,
              ]),
            );
          }
        }
      }
    }
  }

  return {
    domains: Array.from(domains.values()),
    diagnostics,
    provedFreshnessSafe,
  };
}

function isConditionDefinitivelyFalse(arena: DAEBuilder, evaluator: DaeIntervalEvaluator, condExprId: number): boolean {
  if (condExprId < 0) return false;
  const k = arena.getExprKind(condExprId);
  if (k === ExprKind.BoolLiteral) return arena.getExprData1(condExprId) === 0;
  if (k === ExprKind.Binary) {
    const op = arena.getExprData1(condExprId);
    const l = arena.getExprLeft(condExprId);
    const r = arena.getExprRight(condExprId);
    if (op === BinOp.And) {
      return isConditionDefinitivelyFalse(arena, evaluator, l) || isConditionDefinitivelyFalse(arena, evaluator, r);
    }
    if (op === BinOp.Or) {
      return isConditionDefinitivelyFalse(arena, evaluator, l) && isConditionDefinitivelyFalse(arena, evaluator, r);
    }
    const lIv = evaluator.evaluateExpr(l).interval;
    const rIv = evaluator.evaluateExpr(r).interval;
    if (!lIv.isBottom() && !rIv.isBottom()) {
      if (op === BinOp.Lt && lIv.low >= rIv.high) return true;
      if (op === BinOp.Lte && lIv.low > rIv.high) return true;
      if (op === BinOp.Gt && lIv.high <= rIv.low) return true;
      if (op === BinOp.Gte && lIv.high < rIv.low) return true;
      if (op === BinOp.Eq && (lIv.high < rIv.low || rIv.high < lIv.low)) return true;
      if (op === BinOp.Neq && lIv.low === lIv.high && rIv.low === rIv.high && lIv.low === rIv.low) return true;
    }
  }
  return false;
}

function verifySingleStateMachineLivelock(
  sm: ArenaStateMachine,
  arena: DAEBuilder,
  evaluator: DaeIntervalEvaluator,
  className: string,
  classRange: Range | null,
): { diagnostics: ModelicaFormalDiagnostic[]; livelockFree: boolean } {
  const diagnostics: ModelicaFormalDiagnostic[] = [];
  const stateSet = new Set<string>(sm.states.map((s) => s.name));
  if (sm.initialState) stateSet.add(sm.initialState);
  for (const tr of sm.transitions) {
    stateSet.add(tr.fromState);
    stateSet.add(tr.toState);
  }
  const stateNames = Array.from(stateSet);
  const n = stateNames.length;
  if (n === 0) return { diagnostics, livelockFree: true };

  const stateToIdx = new Map<string, number>();
  stateNames.forEach((s, i) => stateToIdx.set(s, i));
  const initIdx = sm.initialState ? (stateToIdx.get(sm.initialState) ?? 0) : 0;

  const activeEdges: Array<{ u: number; v: number; immediate: boolean }> = [];
  const adjAll: Set<number>[] = Array.from({ length: n }, () => new Set<number>());
  const immAdj: Set<number>[] = Array.from({ length: n }, () => new Set<number>());

  for (const tr of sm.transitions) {
    const u = stateToIdx.get(tr.fromState);
    const v = stateToIdx.get(tr.toState);
    if (u === undefined || v === undefined) continue;
    if (isConditionDefinitivelyFalse(arena, evaluator, tr.conditionExprId)) continue;
    activeEdges.push({ u, v, immediate: tr.immediate });
    adjAll[u]!.add(v);
    if (tr.immediate) immAdj[u]!.add(v);
  }

  // Compute reachable states from initIdx
  const reachable = new Set<number>([initIdx]);
  const bfsQueue = [initIdx];
  while (bfsQueue.length > 0) {
    const cur = bfsQueue.shift()!;
    for (const nxt of adjAll[cur]!) {
      if (!reachable.has(nxt)) {
        reachable.add(nxt);
        bfsQueue.push(nxt);
      }
    }
  }

  let livelockFree = true;

  const computeReachableSccs = (nodes: Iterable<number>, adj: readonly Set<number>[]): number[][] => {
    const allowed = new Set<number>(nodes);
    let index = 0;
    const indices = new Map<number, number>();
    const lowlink = new Map<number, number>();
    const onStack = new Set<number>();
    const stack: number[] = [];
    const sccs: number[][] = [];

    const strongConnect = (v: number): void => {
      indices.set(v, index);
      lowlink.set(v, index);
      index++;
      stack.push(v);
      onStack.add(v);

      for (const w of adj[v]!) {
        if (!allowed.has(w)) continue;
        if (!indices.has(w)) {
          strongConnect(w);
          lowlink.set(v, Math.min(lowlink.get(v)!, lowlink.get(w)!));
        } else if (onStack.has(w)) {
          lowlink.set(v, Math.min(lowlink.get(v)!, indices.get(w)!));
        }
      }

      if (lowlink.get(v) === indices.get(v)) {
        const comp: number[] = [];
        while (true) {
          const w = stack.pop()!;
          onStack.delete(w);
          comp.push(w);
          if (w === v) break;
        }
        sccs.push(comp);
      }
    };

    for (const rIdx of allowed) {
      if (!indices.has(rIdx)) strongConnect(rIdx);
    }
    return sccs;
  };

  // 1. Immediate-transition zero-time cycle check via Tarjan SCC + IC3Engine reachability + SpacerEngine counter
  const immEdges = activeEdges.filter((e) => e.immediate && reachable.has(e.u));
  if (immEdges.length > 0) {
    const immSccs = computeReachableSccs(reachable, immAdj).filter(
      (comp) => comp.length > 1 || (comp.length === 1 && immAdj[comp[0]!]!.has(comp[0]!)),
    );
    if (immSccs.length > 0) {
      for (const cycleComp of immSccs) {
        // Confirm cycle entry is reachable from initIdx via IC3Engine, then certify unbounded immediate
        // steps via SpacerEngine single-rule counter CHC.
        let cycleReachable = cycleComp.includes(initIdx);
        if (!cycleReachable && n >= 2) {
          const sv = Array.from({ length: n }, (_, i) => i + 1);
          const nsv = Array.from({ length: n }, (_, i) => n + i + 1);
          const ic: number[][] = sv.map((v, idx) => [idx === initIdx ? v : -v]);
          const tc: number[][] = [[...nsv]];
          for (let a = 0; a < n; a++) {
            for (let b = a + 1; b < n; b++) tc.push([-nsv[a]!, -nsv[b]!]);
          }
          for (let u = 0; u < n; u++) {
            const targets = new Set<number>([u, ...adjAll[u]!]);
            tc.push([-sv[u]!, ...Array.from(targets).map((v) => nsv[v]!)]);
          }
          const prop: number[][] = [cycleComp.map((u) => -sv[u]!)];
          const ic3Proof = new IC3Engine({
            stateVars: sv,
            nextStateVars: nsv,
            initClauses: ic,
            transClauses: tc,
            propClauses: prop,
          }).verify(Math.max(6, n + 2));
          cycleReachable = !ic3Proof.isProvenInvariant;
        }

        if (cycleReachable) {
          const chc = new ChcSystem();
          chc.addPredicate({ name: "ImmSteps", arity: 1, varNames: ["steps"], types: ["int"] });
          chc.addFact("ImmSteps", ["steps"], [{ expr: { kind: "var", name: "steps" }, rel: "==", rhs: 0 }]);
          chc.addRule(
            { name: "ImmSteps", args: ["steps_next"] },
            [{ name: "ImmSteps", args: ["steps"] }],
            [
              {
                expr: {
                  kind: "sub",
                  left: { kind: "var", name: "steps_next" },
                  right: { kind: "var", name: "steps" },
                },
                rel: "==",
                rhs: 1,
              },
            ],
            "ImmediateCycleStep",
          );
          chc.addQuery(
            [{ name: "ImmSteps", args: ["steps"] }],
            [{ expr: { kind: "var", name: "steps" }, rel: ">", rhs: n }],
            "ZeroTimeImmediateCycle",
          );
          const spacerRes = new SpacerEngine(chc, { maxDepth: n + 3 }).check();
          if (spacerRes.status === "UNSAFE") {
            livelockFree = false;
            const immCycleStates = cycleComp.map((u) => stateNames[u]!).sort();
            diagnostics.push(
              makeClockSmDiag(ModelicaErrorCode.FORMAL_STATE_MACHINE_LIVELOCK, className, classRange, [
                className,
                `zero-time immediate-transition cycle among states (${immCycleStates.join(", ")})`,
              ]),
            );
          }
        }
      }
    }
  }

  // 2. Non-progressing trap SCC check via Tarjan SCC + IC3Engine reachability proof
  if (n >= 2) {
    const sccs = computeReachableSccs(reachable, adjAll);

    const stateVars = Array.from({ length: n }, (_, i) => i + 1);
    const nextStateVars = Array.from({ length: n }, (_, i) => n + i + 1);
    const transClauses: number[][] = [[...nextStateVars]];
    for (let a = 0; a < n; a++) {
      for (let b = a + 1; b < n; b++) transClauses.push([-nextStateVars[a]!, -nextStateVars[b]!]);
    }
    for (let u = 0; u < n; u++) {
      const targets = new Set<number>([u, ...adjAll[u]!]);
      transClauses.push([-stateVars[u]!, ...Array.from(targets).map((v) => nextStateVars[v]!)]);
    }

    for (const comp of sccs) {
      const compSet = new Set(comp);
      if (compSet.has(initIdx)) continue;
      // Must have an active internal cycle/self-loop so it is a spinning livelock, not a M7307 deadlock
      const hasInternalCycle = comp.length > 1 || (comp.length === 1 && adjAll[comp[0]!]!.has(comp[0]!));
      if (!hasInternalCycle) continue;

      // Verify via IC3Engine that starting inside `comp`, `initIdx` (and any outside state) is unreachable
      const initClauses: number[][] = [];
      initClauses.push(comp.map((u) => stateVars[u]!));
      for (let u = 0; u < n; u++) {
        if (!compSet.has(u)) initClauses.push([-stateVars[u]!]);
      }

      const ts: TransitionSystem = {
        stateVars,
        nextStateVars,
        initClauses,
        transClauses,
        propClauses: [[-stateVars[initIdx]!]],
      };
      const ic3Proof = new IC3Engine(ts).verify(Math.max(6, n + 2));
      if (ic3Proof.isProvenInvariant) {
        // Also ensure no edge exits `comp`
        const hasExit = comp.some((u) => Array.from(adjAll[u]!).some((v) => !compSet.has(v)));
        if (!hasExit) {
          livelockFree = false;
          const compLabels = comp
            .map((u) => stateNames[u]!)
            .sort()
            .join(", ");
          diagnostics.push(
            makeClockSmDiag(ModelicaErrorCode.FORMAL_STATE_MACHINE_LIVELOCK, className, classRange, [
              className,
              `non-progressing trap cycle in state(s) (${compLabels}) cannot return to '${stateNames[initIdx]}' (IC3 invariant)`,
            ]),
          );
        }
      }
    }
  }

  return { diagnostics, livelockFree };
}

/**
 * Verifies synchronous clock-domain crossing safety, sample/hold freshness bounds, and
 * Modelica 3.3+ state machine livelock freedom via `IC3Engine` and `SpacerEngine`.
 *
 * Emits:
 *   - `M7506` (`FORMAL_CLOCK_DOMAIN_CROSSING_UNSAFE`)
 *   - `M7507` (`FORMAL_STATE_MACHINE_LIVELOCK`)
 */
export function verifyClocksAndStateMachinesFormal(
  arena: DAEBuilder,
  className: string,
  classRange: Range | null = null,
  classCst: CstNodeLike | null | undefined = null,
): ClockSmVerificationResult {
  const clockRes = analyzeSynchronousClocks(arena, className, classRange, classCst);
  const diagnostics: ModelicaFormalDiagnostic[] = [...clockRes.diagnostics];

  const sms = arena.getStateMachines?.() ?? [];
  let provedLivelockFree = true;
  if (sms.length > 0) {
    const evaluator = new DaeIntervalEvaluator(arena, { checkAttributes: true });
    // Seed min/max attributes on parameters/inputs so guard intervals are tight
    for (let v = 0; v < arena.varCount; v++) {
      if (arena.isVarRemoved(v)) continue;
      const minE = arena.getVarAttr(v, "min");
      const maxE = arena.getVarAttr(v, "max");
      if (minE !== undefined || maxE !== undefined) {
        const lo = minE !== undefined ? evaluator.evaluateExpr(minE).interval.low : -Infinity;
        const hi = maxE !== undefined ? evaluator.evaluateExpr(maxE).interval.high : Infinity;
        if (Number.isFinite(lo) || Number.isFinite(hi)) {
          evaluator.setVarBound(v, new NumericalInterval(lo, hi));
        }
      }
    }

    for (const sm of sms) {
      const smRes = verifySingleStateMachineLivelock(sm, arena, evaluator, className, classRange);
      diagnostics.push(...smRes.diagnostics);
      if (!smRes.livelockFree) provedLivelockFree = false;
    }
  }

  return {
    clockDomains: clockRes.domains,
    diagnostics,
    provedFreshnessSafe: clockRes.provedFreshnessSafe,
    provedLivelockFree,
  };
}
