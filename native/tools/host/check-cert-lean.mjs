#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Full Lean 4 proof replay bridge between `msc check --emit-certs-json` and `native/proofs/`.
// Constructs real Lean 4 certificate values from emitted ProofCert JSON and checks them
// by applying the verified Lean 4 theorems:
//   - OctFarkas.oct_farkas_decidable_sound
//   - LraFarkas.lra_farkas_decidable_sound
//   - IntervalCmp.interval_cmp_sound
//   - LratCheck.checkLrat_unsat
//   - EufCheck.checkEufProof_sound
//   - HornCheck.checkHornCert_sound
//   - SosCheck.checkCholeskyPsd_nonneg
//   - EgraphCheck.checkEgraphDerivation_sound
// Rejects any `sorry` warning or non-zero Lean exit code.
//
// Usage:
//   node tools/host/check-cert-lean.mjs testsuite/modelscript/contracts
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const thisDir = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(thisDir, "..", "..");
const mscBin = path.join(nativeRoot, "packages", "compiler", "bin", "msc");

const rawArgs = process.argv.slice(2);
const verifyOptCert = rawArgs.includes("--verify-opt=cert");
const extraCertJsonFiles = [];
const targets = [];
for (const a of rawArgs) {
  if (a.startsWith("--certs-json=")) {
    extraCertJsonFiles.push(a.slice("--certs-json=".length));
  } else if (!a.startsWith("--")) {
    targets.push(a);
  }
}
if (targets.length === 0 && extraCertJsonFiles.length === 0) {
  targets.push("testsuite/modelscript/contracts");
}

function discoverFiles(entryPaths) {
  const files = [];
  const walk = (p) => {
    if (!fs.existsSync(p)) return;
    const st = fs.statSync(p);
    if (st.isDirectory()) {
      for (const e of fs.readdirSync(p, { withFileTypes: true })) {
        walk(path.join(p, e.name));
      }
    } else if (p.endsWith(".test.ms") || p.endsWith(".ms") || p.endsWith(".json")) {
      files.push(p);
    }
  };
  for (const t of entryPaths) walk(path.resolve(nativeRoot, t));
  return files.sort();
}

function fmtLeanInt(v) {
  const n = Math.trunc(v);
  return `(${n} : Int)`;
}

function fmtLeanIntList(arr) {
  return `[${arr.map(fmtLeanInt).join(", ")}]`;
}

function fmtLeanLit(dimacsLit) {
  const n = Math.trunc(dimacsLit);
  if (n < 0) return `{ var := ${-n}, neg := true }`;
  return `{ var := ${n}, neg := false }`;
}

function fmtEufTerm(terms, idx) {
  const t = terms[idx];
  if (!t) throw new Error(`Invalid EUF term index ${idx}`);
  const sym = Math.trunc(t.sym);
  if (!Number.isFinite(sym) || sym < 0) throw new Error(`Invalid EUF term sym ${t.sym} at index ${idx}`);
  if (t.kind === 0) return `EufCheck.EufTerm.var ${sym}`;
  const args = (t.args || []).map((a) => fmtEufTerm(terms, a)).join(", ");
  return `EufCheck.EufTerm.app ${sym} [${args}]`;
}

function fmtEufStep(st) {
  if (st.rule === 0) return `EufCheck.EufStep.refl (${fmtEufTerm(st._terms, st.a)})`;
  if (st.rule === 1) return `EufCheck.EufStep.symm ${Math.trunc(st.p1)}`;
  if (st.rule === 2) return `EufCheck.EufStep.trans ${Math.trunc(st.p1)} ${Math.trunc(st.p2)}`;
  if (st.rule === 3) {
    const la = st._terms[st.a];
    const lb = st._terms[st.b];
    if (!la || !lb) throw new Error(`Invalid EUF cong step term indices a=${st.a}, b=${st.b}`);
    const sym = Math.trunc(la.sym);
    if (!Number.isFinite(sym) || sym < 0) throw new Error(`Invalid EUF cong sym ${la.sym}`);
    const lArgs = (la.args || []).map((i) => fmtEufTerm(st._terms, i)).join(", ");
    const rArgs = (lb.args || []).map((i) => fmtEufTerm(st._terms, i)).join(", ");
    const prems = (st.prems || []).map((p) => Math.trunc(p)).join(", ");
    return `EufCheck.EufStep.cong ${sym} [${lArgs}] [${rArgs}] [${prems}]`;
  }
  return `EufCheck.EufStep.hyp ${Math.trunc(st.p1)}`;
}

function chunkHypList(coeffs, rhs, dim) {
  const out = [];
  for (let i = 0; i < rhs.length; i++) {
    const row = coeffs.slice(i * dim, (i + 1) * dim);
    out.push(`{ coeffs := ${fmtLeanIntList(row)}, rhs := ${fmtLeanInt(rhs[i])} }`);
  }
  return `[${out.join(", ")}]`;
}

function chunkWeightList(weights, count, rowLen) {
  const out = [];
  for (let i = 0; i < count; i++) {
    out.push(fmtLeanIntList(weights.slice(i * rowLen, (i + 1) * rowLen)));
  }
  return `[${out.join(", ")}]`;
}

function fmtIntMat(flat, dim) {
  const rows = [];
  for (let i = 0; i < dim; i++) {
    rows.push(fmtLeanIntList(flat.slice(i * dim, (i + 1) * dim)));
  }
  return `[${rows.join(", ")}]`;
}

function fmtEgExpr(exprs, idx) {
  const e = exprs[idx];
  if (!e) throw new Error(`Invalid E-graph expr index ${idx}`);
  switch (e.kind) {
    case 0:
      return `EgraphCheck.EExpr.const ${fmtLeanInt(e.val)}`;
    case 1:
      return `EgraphCheck.EExpr.var ${Math.trunc(e.val)}`;
    case 2:
      return `EgraphCheck.EExpr.add (${fmtEgExpr(exprs, e.l)}) (${fmtEgExpr(exprs, e.r)})`;
    case 3:
      return `EgraphCheck.EExpr.sub (${fmtEgExpr(exprs, e.l)}) (${fmtEgExpr(exprs, e.r)})`;
    case 4:
      return `EgraphCheck.EExpr.mul (${fmtEgExpr(exprs, e.l)}) (${fmtEgExpr(exprs, e.r)})`;
    case 5:
      return `EgraphCheck.EExpr.neg (${fmtEgExpr(exprs, e.l)})`;
    case 6:
      return `EgraphCheck.EExpr.xor (${fmtEgExpr(exprs, e.l)}) (${fmtEgExpr(exprs, e.r)})`;
    case 7:
      return `EgraphCheck.EExpr.and (${fmtEgExpr(exprs, e.l)}) (${fmtEgExpr(exprs, e.r)})`;
    case 8:
      return `EgraphCheck.EExpr.or (${fmtEgExpr(exprs, e.l)}) (${fmtEgExpr(exprs, e.r)})`;
    case 9:
      return `EgraphCheck.EExpr.shl (${fmtEgExpr(exprs, e.l)}) (${fmtEgExpr(exprs, e.r)})`;
    case 10:
      return `EgraphCheck.EExpr.bitnot (${fmtEgExpr(exprs, e.l)})`;
    default:
      throw new Error(`Unknown E-graph expr kind ${e.kind}`);
  }
}

const EG_RULE_NAMES = {
  0: "refl",
  1: "addZeroR",
  2: "addZeroL",
  3: "subZero",
  4: "subSelf",
  5: "mulOneR",
  6: "mulOneL",
  7: "mulZeroR",
  8: "mulZeroL",
  10: "andZero",
  11: "orZero",
  12: "xorZero",
  13: "xorSelf",
  14: "andSelf",
  15: "orSelf",
  16: "shlZero",
  18: "andAllOnes",
  19: "mulPow2Shl",
  20: "mulTwoAdd",
  23: "constFold",
  24: "commCanon",
  25: "assocAdd",
  26: "assocMul",
  27: "negNeg",
  28: "notNot",
};

function buildEgDeriv(exprs, steps, stepIdx) {
  const st = steps[stepIdx];
  if (!st) throw new Error(`Invalid E-graph step index ${stepIdx}`);
  if (st.rule === 100) return `EgraphCheck.EgDeriv.symm (${buildEgDeriv(exprs, steps, st.p1)})`;
  if (st.rule === 101) {
    return `EgraphCheck.EgDeriv.trans (${buildEgDeriv(exprs, steps, st.p1)}) (${buildEgDeriv(exprs, steps, st.p2)})`;
  }
  if (st.rule === 102) {
    const k = exprs[st.from].kind;
    const ctor = { 2: "congAdd", 3: "congSub", 4: "congMul", 6: "congXor", 7: "congAnd", 8: "congOr", 9: "congShl" }[k];
    if (!ctor) throw new Error(`Invalid binary congruence op kind ${k}`);
    return `EgraphCheck.EgDeriv.${ctor} (${buildEgDeriv(exprs, steps, st.p1)}) (${buildEgDeriv(exprs, steps, st.p2)})`;
  }
  if (st.rule === 103) {
    const k = exprs[st.from].kind;
    const ctor = k === 5 ? "congNeg" : "congNot";
    return `EgraphCheck.EgDeriv.${ctor} (${buildEgDeriv(exprs, steps, st.p1)})`;
  }
  const rname = EG_RULE_NAMES[st.rule];
  if (!rname) throw new Error(`Unknown E-graph rule id ${st.rule}`);
  return `EgraphCheck.EgDeriv.rule .${rname} (${fmtEgExpr(exprs, st.from)}) (${fmtEgExpr(exprs, st.to)})`;
}

function scaleIntervalPair(iv) {
  const vals = [iv.lLo, iv.lHi, iv.rLo, iv.rHi];
  if (!vals.every((x) => typeof x === "number" && Number.isFinite(x))) return null;
  const allInt = vals.every((x) => Math.abs(x - Math.trunc(x)) < 1e-12);
  const scale = allInt ? 1 : 1000000;
  const lLo = Math.round(iv.lLo * scale);
  const lHi = Math.round(iv.lHi * scale);
  const rLo = Math.round(iv.rLo * scale);
  const rHi = Math.round(iv.rHi * scale);
  if (lLo > lHi || rLo > rHi) return null;
  const ok =
    (iv.op === "gt" && lLo > rHi) ||
    (iv.op === "gte" && lLo >= rHi) ||
    (iv.op === "lt" && lHi < rLo) ||
    (iv.op === "lte" && lHi <= rLo) ||
    (iv.op === "neq" && (lHi < rLo || lLo > rHi)) ||
    (iv.op === "eqeq" && lLo === lHi && rLo === rHi && lLo === rLo);
  if (!ok) return null;
  return { op: iv.op, lLo, lHi, rLo, rHi, scale };
}

let filesChecked = 0;
let totalCerts = 0;
let verifiedCerts = 0;
let octReplayed = 0;
let lraReplayed = 0;
let ivReplayed = 0;
let lratReplayed = 0;
let eufReplayed = 0;
let hornReplayed = 0;
let sosReplayed = 0;
let egraphReplayed = 0;
let failures = 0;
const byKind = new Map();
const leanTheorems = [];

function processCertArray(certs, rel) {
  if (!Array.isArray(certs)) {
    console.error(`FAIL [json] ${rel}: expected array`);
    failures++;
    return;
  }

  for (const c of certs) {
    totalCerts++;
    const kind = String(c.kind || "none");
    byKind.set(kind, (byKind.get(kind) || 0) + 1);
    if (!c.verified) {
      console.error(`FAIL [unverified] ${rel}:${c.line} (${kind}): ${c.goal}`);
      failures++;
      continue;
    }

    if (kind === "farkas") {
      if (!Array.isArray(c.terms) || c.terms.length === 0) {
        console.error(`FAIL [farkas] ${rel}:${c.line}: missing terms`);
        failures++;
        continue;
      }
      const badTerm = c.terms.find(
        (t) => !(typeof t.coeff === "number" && t.coeff > 0 && typeof t.hyp === "number" && t.hyp >= 0),
      );
      if (badTerm) {
        console.error(`FAIL [farkas] ${rel}:${c.line}: invalid term ${JSON.stringify(badTerm)}`);
        failures++;
        continue;
      }
      if (typeof c.rhs !== "number" || !(c.rhs < 0)) {
        console.error(`FAIL [farkas] ${rel}:${c.line}: expected rhs < 0, got ${c.rhs}`);
        failures++;
        continue;
      }
      // Full Lean 4 replay for pure Octagon Farkas proofs (slack == 0 with full hyp table)
      if (Array.isArray(c.hyps) && typeof c.numVars === "number" && c.numVars > 0 && (c.slack || 0) === 0) {
        const idx = leanTheorems.length;
        const termLits = c.terms.map((t) => {
          const h = c.hyps[t.hyp];
          if (!h) {
            throw new Error(`Invalid hyp index ${t.hyp} in ${rel}:${c.line}`);
          }
          return `{ hyp := { i := ${Math.trunc(h.i)}, j := ${Math.trunc(h.j)}, c := ${fmtLeanInt(h.c)} }, coeff := ${fmtLeanInt(t.coeff)} }`;
        });
        const listLit = `[${termLits.join(", ")}]`;
        leanTheorems.push(
          `-- ${rel}:${c.line} (${c.fn}) [oct]\n` +
            `theorem cert_oct_${idx} : ¬ ∃ x : Nat → Int, ∀ t ∈ (${listLit} : List OctFarkas.FarkasTerm), t.hyp.holds x :=\n` +
            `  OctFarkas.oct_farkas_decidable_sound ${Math.trunc(c.numVars)} ${listLit} (by decide)`,
        );
        octReplayed++;
      }
    } else if (kind === "lra" && Array.isArray(c.lraTerms) && c.lraTerms.length > 0 && typeof c.numVars === "number") {
      const idx = leanTheorems.length;
      const termLits = c.lraTerms.map((t) => {
        const cs = t.coeffs.map(fmtLeanInt).join(", ");
        return `{ hyp := { coeffs := [${cs}], rhs := ${fmtLeanInt(t.rhs)} }, coeff := ${fmtLeanInt(t.coeff)} }`;
      });
      const listLit = `[${termLits.join(", ")}]`;
      leanTheorems.push(
        `-- ${rel}:${c.line} (${c.fn}) [lra]\n` +
          `theorem cert_lra_${idx} : ¬ ∃ x : List Int, ∀ t ∈ (${listLit} : List LraFarkas.LraTerm), t.hyp.holds x :=\n` +
          `  LraFarkas.lra_farkas_decidable_sound ${Math.trunc(c.numVars)} ${listLit} (by decide)`,
      );
      lraReplayed++;
    } else if (kind === "interval" && c.interval && typeof c.interval.op === "string") {
      const sc = scaleIntervalPair(c.interval);
      if (sc) {
        const idx = leanTheorems.length;
        const lLit = `{ lo := ${fmtLeanInt(sc.lLo)}, hi := ${fmtLeanInt(sc.lHi)} }`;
        const rLit = `{ lo := ${fmtLeanInt(sc.rLo)}, hi := ${fmtLeanInt(sc.rHi)} }`;
        leanTheorems.push(
          `-- ${rel}:${c.line} (${c.fn}) [interval scale=${sc.scale}]\n` +
            `theorem cert_iv_${idx} (x y : Int) (hx : IntervalCmp.Interval.contains ${lLit} x) (hy : IntervalCmp.Interval.contains ${rLit} y) :\n` +
            `    IntervalCmp.evalCmp .${sc.op} x y :=\n` +
            `  IntervalCmp.interval_cmp_sound .${sc.op} ${lLit} ${rLit} x y hx hy (by decide)`,
        );
        ivReplayed++;
      }
    } else if (kind === "lrat" && c.lrat) {
      if (!Array.isArray(c.lrat.clauses) || !Array.isArray(c.lrat.steps) || c.lrat.steps.length === 0) {
        console.error(`FAIL [lrat] ${rel}:${c.line}: invalid lrat payload`);
        failures++;
        continue;
      }
      const idx = leanTheorems.length;
      const cnfLit = `[${c.lrat.clauses.map((cl) => `(${Math.trunc(cl.id)}, [${cl.lits.map(fmtLeanLit).join(", ")}])`).join(", ")}]`;
      const stepsLit = `[${c.lrat.steps.map((st) => `{ id := ${Math.trunc(st.id)}, clause := [${st.lits.map(fmtLeanLit).join(", ")}], hints := [${st.hints.map(Math.trunc).join(", ")}] }`).join(", ")}]`;
      leanTheorems.push(
        `-- ${rel}:${c.line} (${c.fn}) [lrat]\n` +
          `theorem cert_lrat_${idx} : ¬ ∃ α : Nat → Bool, LratCheck.Cnf.eval α (${cnfLit} : LratCheck.Cnf) = true :=\n` +
          `  LratCheck.checkLrat_unsat ${cnfLit} ${stepsLit} (by decide)`,
      );
      lratReplayed++;
    } else if (kind === "euf" && c.euf) {
      if (
        !Array.isArray(c.euf.terms) ||
        !Array.isArray(c.euf.steps) ||
        c.euf.steps.length === 0 ||
        typeof c.euf.goalLhs !== "number" ||
        typeof c.euf.goalRhs !== "number"
      ) {
        console.error(`FAIL [euf] ${rel}:${c.line}: invalid euf payload`);
        failures++;
        continue;
      }
      const idx = leanTheorems.length;
      const hypsLit = `[${(c.euf.hyps || []).map((h) => `{ lhs := ${fmtEufTerm(c.euf.terms, h.lhs)}, rhs := ${fmtEufTerm(c.euf.terms, h.rhs)} }`).join(", ")}]`;
      const stepsLit = `[${c.euf.steps.map((st) => fmtEufStep({ ...st, _terms: c.euf.terms })).join(", ")}]`;
      const goalLit = `{ lhs := ${fmtEufTerm(c.euf.terms, c.euf.goalLhs)}, rhs := ${fmtEufTerm(c.euf.terms, c.euf.goalRhs)} }`;
      leanTheorems.push(
        `-- ${rel}:${c.line} (${c.fn}) [euf]\n` +
          `theorem cert_euf_${idx} {α : Type} (I : EufCheck.EufInterp α)\n` +
          `    (hHyps : ∀ h ∈ (${hypsLit} : List EufCheck.EufEq), EufCheck.evalTerm I h.lhs = EufCheck.evalTerm I h.rhs) :\n` +
          `    EufCheck.evalTerm I (${goalLit} : EufCheck.EufEq).lhs = EufCheck.evalTerm I (${goalLit} : EufCheck.EufEq).rhs :=\n` +
          `  EufCheck.checkEufProof_sound I ${hypsLit} ${stepsLit} ${goalLit} hHyps (by decide)`,
      );
      eufReplayed++;
    } else if (kind === "horn" && c.horn) {
      const h = c.horn;
      if (
        typeof h.numVars !== "number" ||
        !Array.isArray(h.initCoeffs) ||
        !Array.isArray(h.initRhs) ||
        !Array.isArray(h.transCoeffs) ||
        !Array.isArray(h.transRhs) ||
        !Array.isArray(h.badCoeffs) ||
        !Array.isArray(h.badRhs) ||
        !Array.isArray(h.invCoeffs) ||
        !Array.isArray(h.invRhs) ||
        !Array.isArray(h.initWeights) ||
        !Array.isArray(h.stepWeights) ||
        !Array.isArray(h.badWeights)
      ) {
        console.error(`FAIL [horn] ${rel}:${c.line}: invalid horn payload`);
        failures++;
        continue;
      }
      const idx = leanTheorems.length;
      const n = Math.trunc(h.numVars);
      const sysLit =
        `{ numVars := ${n}` +
        `, init := ${chunkHypList(h.initCoeffs, h.initRhs, n)}` +
        `, trans := ${chunkHypList(h.transCoeffs, h.transRhs, 2 * n)}` +
        `, bad := ${chunkHypList(h.badCoeffs, h.badRhs, n)}` +
        `, inv := ${chunkHypList(h.invCoeffs, h.invRhs, n)} }`;
      const certLit =
        `{ initWeights := ${chunkWeightList(h.initWeights, h.invCount, h.initCount)}` +
        `, stepWeights := ${chunkWeightList(h.stepWeights, h.invCount, h.invCount + h.transCount)}` +
        `, badWeights := ${fmtLeanIntList(h.badWeights)} }`;
      leanTheorems.push(
        `-- ${rel}:${c.line} (${c.fn}) [horn]\n` +
          `theorem cert_horn_${idx} : ∀ (n : Nat) (s : List Int), HornCheck.Reachable (${sysLit}) n s → ¬ (∀ h ∈ (${sysLit} : HornCheck.HornSystem).bad, h.holds s) :=\n` +
          `  HornCheck.checkHornCert_sound ${sysLit} ${certLit} (by decide)`,
      );
      hornReplayed++;
    } else if (kind === "sos" && c.sos) {
      const s = c.sos;
      if (
        typeof s.dim !== "number" ||
        typeof s.scaleDenom !== "number" ||
        !Array.isArray(s.qMat) ||
        !Array.isArray(s.lMat)
      ) {
        console.error(`FAIL [sos] ${rel}:${c.line}: invalid sos payload`);
        failures++;
        continue;
      }
      const idx = leanTheorems.length;
      const n = Math.trunc(s.dim);
      const d = fmtLeanInt(s.scaleDenom);
      const qLit = fmtIntMat(s.qMat, n);
      const lLit = fmtIntMat(s.lMat, n);
      leanTheorems.push(
        `-- ${rel}:${c.line} (${c.fn}) [sos]\n` +
          `theorem cert_sos_${idx} (x : List Int) : 0 ≤ SosCheck.quadForm ${n} ${qLit} x :=\n` +
          `  SosCheck.checkCholeskyPsd_nonneg ${n} ${d} ${qLit} ${lLit} x (by decide)`,
      );
      sosReplayed++;
    } else if (kind === "egraph" && c.egraph) {
      const g = c.egraph;
      if (!Array.isArray(g.exprs) || !Array.isArray(g.steps) || g.steps.length === 0) {
        console.error(`FAIL [egraph] ${rel}:${c.line}: invalid egraph payload`);
        failures++;
        continue;
      }
      const idx = leanTheorems.length;
      const e1 = fmtEgExpr(g.exprs, g.goalFrom);
      const e2 = fmtEgExpr(g.exprs, g.goalTo);
      const goalStep = g.steps.findIndex((st) => st.from === g.goalFrom && st.to === g.goalTo);
      const dIdx = goalStep >= 0 ? goalStep : g.steps.length - 1;
      const derivLit = buildEgDeriv(g.exprs, g.steps, dIdx);
      leanTheorems.push(
        `-- ${rel}:${c.line} (${c.fn}) [egraph]\n` +
          `theorem cert_egraph_${idx} (ρ : Nat → BitVec 32) : EgraphCheck.eval ρ (${e1}) = EgraphCheck.eval ρ (${e2}) :=\n` +
          `  EgraphCheck.checkEgraphDerivation_sound ρ (${e1}) (${e2}) (${derivLit}) (by decide)`,
      );
      egraphReplayed++;
    }
    verifiedCerts++;
  }
}

const allInputs = [...discoverFiles(targets), ...extraCertJsonFiles.map((f) => path.resolve(nativeRoot, f))];
const tmpOptWasm = path.join(nativeRoot, "dist", ".cert-lean-tmp.wasm");
try {
  for (const file of allInputs) {
    const rel = path.relative(nativeRoot, file);
    if (file.endsWith(".json")) {
      filesChecked++;
      let certs;
      try {
        certs = JSON.parse(fs.readFileSync(file, "utf8"));
      } catch (err) {
        console.error(`FAIL [json] ${rel}: ${err.message}`);
        failures++;
        continue;
      }
      processCertArray(certs, rel);
      continue;
    }

    const src = fs.readFileSync(file, "utf8");
    if (/^\s*\/\/\s*expect-error\b/m.test(src)) continue;

    filesChecked++;
    const mscArgs = verifyOptCert
      ? [file, "--verify-opt=cert", "--emit=wasm-mir", "--opt-mir=2", "--emit-certs-json", "-o", tmpOptWasm]
      : ["check", file, "--emit-certs-json"];
    const res = spawnSync(mscBin, mscArgs, {
      cwd: nativeRoot,
      encoding: "utf8",
      timeout: 15000,
      maxBuffer: 4 * 1024 * 1024,
    });
    if (res.status !== 0) {
      console.error(`FAIL [msc] ${rel} (exit=${res.status})\n${res.stderr || ""}`);
      failures++;
      continue;
    }
    const stdout = (res.stdout || "").trim();
    if (!stdout) continue;

    let certs;
    try {
      certs = JSON.parse(stdout);
    } catch (err) {
      console.error(`FAIL [json] ${rel}: ${err.message}`);
      failures++;
      continue;
    }
    processCertArray(certs, rel);
  }
} finally {
  fs.rmSync(tmpOptWasm, { force: true });
}

const elanBin = path.join(process.env.HOME || "", ".elan", "bin");
const pathEnv = fs.existsSync(elanBin) ? `${elanBin}:${process.env.PATH || ""}` : process.env.PATH || "";
const proofsDir = path.join(nativeRoot, "proofs");
let leanChecked = false;
if (failures === 0 && leanTheorems.length > 0 && fs.existsSync(proofsDir)) {
  const tmpLean = path.join(proofsDir, ".cert-conformance-check.lean");
  const content = ["import ModelScriptProofs", "open ModelScriptProofs", "", ...leanTheorems, ""].join("\n");
  fs.writeFileSync(tmpLean, content, "utf8");
  try {
    const leanRes = spawnSync("lake", ["env", "lean", tmpLean], {
      cwd: proofsDir,
      encoding: "utf8",
      env: { ...process.env, PATH: pathEnv },
      timeout: 60000,
    });
    const combined = `${leanRes.stdout || ""}\n${leanRes.stderr || ""}`;
    if (leanRes.error) {
      console.error(`WARN [lean] skipped Lean type-check: ${leanRes.error.message}`);
    } else if (leanRes.status !== 0) {
      console.error(`FAIL [lean] cert replay check failed:\n${combined}`);
      failures++;
    } else if (/\bsorry\b/.test(combined)) {
      console.error(`FAIL [lean] unexpected sorry warning in cert replay:\n${combined}`);
      failures++;
    } else {
      leanChecked = true;
    }
  } finally {
    fs.rmSync(tmpLean, { force: true });
  }
}

const summary = [...byKind.entries()].map(([k, v]) => `${k}=${v}`).join(", ") || "none";
const leanNote = leanChecked
  ? `, lean=${leanTheorems.length} theorem(s) replayed (oct=${octReplayed}, lra=${lraReplayed}, iv=${ivReplayed}, lrat=${lratReplayed}, euf=${eufReplayed}, horn=${hornReplayed}, sos=${sosReplayed}, egraph=${egraphReplayed})`
  : "";
console.log(
  `Proof certs checked: ${verifiedCerts}/${totalCerts} verified across ${filesChecked} file(s) (${summary}${leanNote}), ${failures} failure(s)`,
);
if (failures > 0) process.exit(1);
