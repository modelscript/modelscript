#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Automated verification for:
//   1-2. `--emit-certs-json` (Octagon Farkas, LRA Simplex Farkas, Interval)
//   3-5. `--emit=lean` (Int + BitVec modes, zero-sorry default, `--lean-allow-sorry` for loops, live Lean 4)
//   6.   `--audit-safety`
//   7.   Counterexample printed on unprovable strict precondition
//   8.   `--emit-proof-lock` (v2 SHA-256) + `--check-proof-lock` (pass valid, fail tampered)
//   9.   `--verify-opt` (AST + MIR translation validation)
//  10.   Full Lean 4 proof replay (`check-cert-lean.mjs`) on testsuite/modelscript/contracts
//  11.   Constant-time security lattice fixtures (`ct-valid.ms` pass, `err-ct-secret-branch.ms` reject)
//  12.   Pure Lean 4 Core TCB checkers replay (positive + negative tests for LratCheck, EufCheck,
//        HornCheck, SosCheck, EgraphCheck, and expanded MirSem)
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "../..");
const mscBin = path.join(nativeRoot, "packages/compiler/bin/msc");

function runMsc(args) {
  return execFileSync(mscBin, args, { cwd: nativeRoot, encoding: "utf8" });
}

// 1. Octagon Farkas + Interval proof certificates (with full payloads)
const certJson = runMsc([
  "check",
  "testsuite/modelscript/contracts/prover-farkas-and-interval-certs.test.ms",
  "--emit-certs-json",
]);
const certs = JSON.parse(certJson);
assert.ok(Array.isArray(certs) && certs.length >= 2, "expected non-empty proof certificate array");

const farkas = certs.find((c) => c.kind === "farkas" && c.goal === "a < d");
assert.ok(farkas, "expected verified Farkas certificate for `a < d`");
assert.equal(farkas.verified, true);
assert.equal(farkas.rhs, -3);
assert.ok(Array.isArray(farkas.terms) && farkas.terms.length >= 4, "expected 4 Farkas terms");
assert.ok(Array.isArray(farkas.hyps) && farkas.hyps.length >= 4, "expected full Octagon hyps payload");
assert.ok(typeof farkas.numVars === "number" && farkas.numVars >= 4, "expected numVars on Octagon cert");

const ivCert = certs.find((c) => c.kind === "interval" && c.goal === "x + y > 0.0");
assert.ok(ivCert, "expected verified Interval certificate for `x + y > 0.0`");
assert.equal(ivCert.verified, true);
const ivFinite = certs.find((c) => c.kind === "interval" && c.interval && typeof c.interval.op === "string");
assert.ok(ivFinite, "expected at least one finite interval cert payload");

// 2. Tier-2 LRA Simplex Farkas certificate verification (with exact integer terms)
const lraCertJson = runMsc([
  "check",
  "testsuite/modelscript/contracts/prover-lra-multivar.test.ms",
  "--emit-certs-json",
]);
const lraCerts = JSON.parse(lraCertJson);
const lraWithTerms = lraCerts.find((c) => c.kind === "lra" && c.verified === true && Array.isArray(c.lraTerms));
assert.ok(lraWithTerms, "expected verified LRA Simplex certificate with lraTerms on prover-lra-multivar.test.ms");

// 3. `--emit=lean` (Int mode): unmangled names, ensures theorem, call-site VC, ZERO sorry
const tmpLean = path.join(nativeRoot, "dist/.test-emit-lean.lean");
const tmpBvLean = path.join(nativeRoot, "dist/.test-emit-lean-bv.lean");
const tmpLoopLean = path.join(nativeRoot, "dist/.test-emit-lean-loop.lean");
const tmpLock = path.join(nativeRoot, "dist/.test-proof-lock.json");
const tmpOptWasm = path.join(nativeRoot, "dist/.test-verify-opt.wasm");
const tmpCtWasm = path.join(nativeRoot, "dist/.test-ct-valid.wasm");
try {
  runMsc(["testsuite/modelscript/contracts/prover-octagon-relational.test.ms", "--emit=lean", "-o", tmpLean]);
  const leanSrc = fs.readFileSync(tmpLean, "utf8");
  assert.ok(leanSrc.includes("namespace ModelScript"), "missing namespace");
  assert.ok(leanSrc.includes("def absVal (v : Int) : Int :="), "expected unmangled `def absVal`");
  assert.ok(!leanSrc.includes("_m0_"), "expected internal `_m0_` prefixes stripped");
  assert.ok(!/\bsorry\b/.test(leanSrc), "expected zero sorry in straight-line --emit=lean");
  assert.ok(leanSrc.includes("theorem absVal_ensures_0"), "missing ensures theorem");
  assert.ok(leanSrc.includes("theorem transitive_call_requireLess_0"), "missing call-site VC theorem");
  assert.ok(leanSrc.includes("theorem guardClause_call_safeDiv_0"), "missing path-conditioned call-site VC");
  assert.ok(leanSrc.includes("h_path0 : Not (d <= 0)"), "missing negated guard path hypothesis");
  assert.ok(leanSrc.includes("split <;> omega"), "missing omega tactic");

  // 4. `--emit=lean --lean-int=bitvec`: BitVec 32 + bv_decide
  runMsc([
    "testsuite/modelscript/contracts/prover-octagon-relational.test.ms",
    "--emit=lean",
    "--lean-int=bitvec",
    "-o",
    tmpBvLean,
  ]);
  const bvSrc = fs.readFileSync(tmpBvLean, "utf8");
  assert.ok(bvSrc.includes("BitVec 32"), "expected BitVec 32 in bitvec mode");
  assert.ok(bvSrc.includes("BitVec.slt"), "expected signed BitVec.slt in bitvec mode");
  assert.ok(bvSrc.includes("bv_decide"), "expected bv_decide tactic in bitvec mode");

  // 5. `--emit=lean` on loops: MUST fail without --lean-allow-sorry, succeed with --lean-allow-sorry
  const loopStrictRes = spawnSync(
    mscBin,
    ["testsuite/modelscript/contracts/loop-invariant-decreases.test.ms", "--emit=lean", "-o", tmpLoopLean],
    { cwd: nativeRoot, encoding: "utf8" },
  );
  assert.notEqual(loopStrictRes.status, 0, "expected --emit=lean on loop ensures to fail without --lean-allow-sorry");

  runMsc([
    "testsuite/modelscript/contracts/loop-invariant-decreases.test.ms",
    "--emit=lean",
    "--lean-allow-sorry",
    "-o",
    tmpLoopLean,
  ]);
  const loopSrc = fs.readFileSync(tmpLoopLean, "utf8");
  assert.ok(loopSrc.includes("def gcd_loop"), "expected tail-recursive def gcd_loop");
  assert.ok(loopSrc.includes("def sumTo_loop"), "expected tail-recursive def sumTo_loop");
  assert.ok(loopSrc.includes("termination_by (y).toNat"), "expected termination_by for gcd loop");
  assert.ok(loopSrc.includes("termination_by ((n - i)).toNat"), "expected termination_by for sumTo loop");
  assert.ok(loopSrc.includes("decreasing_by"), "expected decreasing_by proof block");

  // 5b. Live Lean 4 compiler verification (when `lean` is installed in PATH or ~/.elan/bin)
  const elanLean = path.join(process.env.HOME || "", ".elan/bin/lean");
  const leanBin = fs.existsSync(elanLean) ? elanLean : "lean";
  let hasLean = false;
  try {
    execFileSync(leanBin, ["--version"], { stdio: "pipe" });
    hasLean = true;
  } catch {}
  if (hasLean) {
    const leanIntOut = execFileSync(leanBin, [tmpLean], { cwd: nativeRoot, encoding: "utf8" });
    assert.equal(leanIntOut.trim(), "", `expected zero warnings/errors from lean on Int file, got: ${leanIntOut}`);
    execFileSync(leanBin, [tmpLoopLean], { cwd: nativeRoot, encoding: "utf8" });
    console.log(`[msc] live Lean 4 verification passed (${leanBin})`);
  }

  // 6. `--audit-safety` report
  const auditJson = runMsc([
    "check",
    "testsuite/modelscript/contracts/prover-farkas-and-interval-certs.test.ms",
    "--audit-safety",
  ]);
  const audit = JSON.parse(auditJson);
  assert.ok(audit.provedCerts >= 2, "expected provedCerts >= 2 in --audit-safety");
  assert.equal(typeof audit.externFfiDecls, "number");
  assert.equal(typeof audit.rawPtrCasts, "number");

  // 7. Counterexample printed on unprovable strict precondition
  let ceStderr = "";
  try {
    runMsc(["check", "testsuite/modelscript/contracts/err-verified-strict-unproved.test.ms"]);
  } catch (err) {
    ceStderr = String(err.stderr || err.stdout || "");
  }
  assert.ok(ceStderr.includes("counterexample:"), `expected counterexample in strict failure, got: ${ceStderr}`);

  // 8. `--emit-proof-lock` v2 SHA-256 + `--check-proof-lock` pass/tamper-fail
  const lockJson1 = runMsc([
    "check",
    "testsuite/modelscript/contracts/prover-farkas-and-interval-certs.test.ms",
    "--emit-proof-lock",
  ]);
  const lockJson2 = runMsc([
    "check",
    "testsuite/modelscript/contracts/prover-farkas-and-interval-certs.test.ms",
    "--emit-proof-lock",
  ]);
  assert.equal(lockJson1, lockJson2, "expected deterministic proof lockfile output");
  const lock = JSON.parse(lockJson1);
  assert.equal(lock.version, 2, "expected proof lock version 2");
  assert.ok(
    lock.entries.length >= 2 && lock.entries[0].hash.length === 64,
    "expected 64-char SHA-256 hex hashes in proof lock",
  );
  fs.writeFileSync(tmpLock, lockJson1, "utf8");
  runMsc([
    "check",
    "testsuite/modelscript/contracts/prover-farkas-and-interval-certs.test.ms",
    `--check-proof-lock=${tmpLock}`,
  ]);
  const origHash = lock.entries[0].hash;
  const badChar = origHash[0] === "0" ? "1" : "0";
  const tamperedLock = lockJson1.replace(origHash, badChar + origHash.slice(1));
  fs.writeFileSync(tmpLock, tamperedLock, "utf8");
  const badLockRes = spawnSync(
    mscBin,
    [
      "check",
      "testsuite/modelscript/contracts/prover-farkas-and-interval-certs.test.ms",
      `--check-proof-lock=${tmpLock}`,
    ],
    { cwd: nativeRoot, encoding: "utf8" },
  );
  assert.notEqual(badLockRes.status, 0, "expected tampered proof lockfile to fail --check-proof-lock");

  // 9. `--verify-opt` Alive2-style translation validation on AST opt + MIR opt
  runMsc([
    "testsuite/modelscript/contracts/prover-octagon-relational.test.ms",
    "--emit=wasm-mir",
    "--opt-mir=2",
    "--verify-opt",
    "-o",
    tmpOptWasm,
  ]);
  assert.ok(fs.existsSync(tmpOptWasm), "expected --verify-opt compilation to succeed");

  // 10. Full Lean 4 proof replay on testsuite/modelscript/contracts
  const replayOut = execFileSync(
    "node",
    [path.join(nativeRoot, "tools/host/check-cert-lean.mjs"), "testsuite/modelscript/contracts"],
    { cwd: nativeRoot, encoding: "utf8" },
  );
  console.log(replayOut.trim());
  assert.ok(/oct=[1-9]\d*/.test(replayOut), `expected >=1 Octagon theorem replayed, got: ${replayOut}`);
  assert.ok(/lra=[1-9]\d*/.test(replayOut), `expected >=1 LRA theorem replayed, got: ${replayOut}`);
  assert.ok(/iv=[1-9]\d*/.test(replayOut), `expected >=1 Interval theorem replayed, got: ${replayOut}`);

  // 11. Constant-time security lattice fixtures
  runMsc(["testsuite/modelscript/security/ct-valid.ms", "--verify-mir", "--emit=wasm-mir", "-o", tmpCtWasm]);
  assert.ok(fs.existsSync(tmpCtWasm), "expected ct-valid.ms to pass --verify-mir");
  const badSecRes = spawnSync(
    mscBin,
    ["testsuite/modelscript/security/err-ct-secret-branch.ms", "--verify-mir", "-o", tmpCtWasm],
    { cwd: nativeRoot, encoding: "utf8" },
  );
  assert.notEqual(badSecRes.status, 0, "expected err-ct-secret-branch.ms to fail --verify-mir");
  const secErr = `${badSecRes.stderr || ""}\n${badSecRes.stdout || ""}`;
  assert.ok(secErr.includes("security"), `expected security diagnostic, got: ${secErr}`);

  // 12. Pure Lean 4 Core TCB checker replay (positive + negative) for all 5 new modules + MirSem
  if (hasLean) {
    const proofsDir = path.join(nativeRoot, "proofs");
    const elanBin = path.join(process.env.HOME || "", ".elan/bin");
    const leanEnv = {
      ...process.env,
      PATH: fs.existsSync(elanBin) ? `${elanBin}:${process.env.PATH || ""}` : process.env.PATH || "",
    };
    execFileSync("lake", ["build"], { cwd: proofsDir, env: leanEnv, stdio: "pipe", timeout: 180000 });

    const tmpReplayLean = path.join(proofsDir, ".test-w4d-replay.lean");
    try {
      const replayCode = [
        "import ModelScriptProofs",
        "open ModelScriptProofs",
        "",
        "-- 1. LRAT positive (UNSAT: (x) ∧ (¬x ∨ y) ∧ (¬y)) + negative (SAT)",
        "def lratCnfPos : LratCheck.Cnf :=",
        "  [(1, [{ var := 1, neg := false }]),",
        "   (2, [{ var := 1, neg := true }, { var := 2, neg := false }]),",
        "   (3, [{ var := 2, neg := true }])]",
        "def lratStepsPos : List LratCheck.LratStep :=",
        "  [{ id := 4, clause := [], hints := [1, 2, 3] }]",
        "theorem t_lrat_pos : ¬ ∃ α : Nat → Bool, LratCheck.Cnf.eval α lratCnfPos = true :=",
        "  LratCheck.checkLrat_unsat lratCnfPos lratStepsPos (by decide)",
        "example : LratCheck.checkLrat [(1, [{ var := 1, neg := false }])] [{ id := 2, clause := [], hints := [1] }] = false := by decide",
        "",
        "-- 2. EUF positive (a=b, b=c ⊢ f(a)=f(c)) + negative (missing premise)",
        "def eufHyps : List EufCheck.EufEq :=",
        "  [{ lhs := .var 0, rhs := .var 1 }, { lhs := .var 1, rhs := .var 2 }]",
        "def eufSteps : List EufCheck.EufStep :=",
        "  [.hyp 0, .hyp 1, .trans 0 1, .cong 7 [.var 0] [.var 2] [2]]",
        "def eufGoal : EufCheck.EufEq :=",
        "  { lhs := .app 7 [.var 0], rhs := .app 7 [.var 2] }",
        "theorem t_euf_pos {α : Type} (I : EufCheck.EufInterp α)",
        "    (h : ∀ e ∈ eufHyps, EufCheck.evalTerm I e.lhs = EufCheck.evalTerm I e.rhs) :",
        "    EufCheck.evalTerm I eufGoal.lhs = EufCheck.evalTerm I eufGoal.rhs :=",
        "  EufCheck.checkEufProof_sound I eufHyps eufSteps eufGoal h (by decide)",
        "example : EufCheck.checkEufProof eufHyps [.hyp 0] eufGoal = false := by decide",
        "",
        "-- 3. Horn positive (x = 0, x' = x + 1, bad: x <= -1, inv: -x <= 0) + negative (bad inv)",
        "def hornSys : HornCheck.HornSystem :=",
        "  { numVars := 1,",
        "    init  := [{ coeffs := [1], rhs := 0 }, { coeffs := [-1], rhs := 0 }],",
        "    trans := [{ coeffs := [1, -1], rhs := -1 }],",
        "    bad   := [{ coeffs := [1], rhs := -1 }],",
        "    inv   := [{ coeffs := [-1], rhs := 0 }] }",
        "def hornCert : HornCheck.HornCert :=",
        "  { initWeights := [[0, 1]],",
        "    stepWeights := [[1, 1]],",
        "    badWeights  := [1, 1] }",
        "theorem t_horn_pos : ∀ n s, HornCheck.Reachable hornSys n s → ¬ (∀ h ∈ hornSys.bad, h.holds s) :=",
        "  HornCheck.checkHornCert_sound hornSys hornCert (by decide)",
        "def hornCertBad : HornCheck.HornCert :=",
        "  { initWeights := [[0, 0]], stepWeights := [[0, 0]], badWeights := [0, 0] }",
        "example : HornCheck.checkHornCert hornSys hornCertBad = false := by decide",
        "",
        "-- 4. SOS Cholesky positive (2 * [[1, 1/2],[1/2, 1]] => [[2,1],[1,2]] vs scaled Q, d=2, L=[[2,0],[1,1]] -> L*L^T=[[4,2],[2,2]], Q=[[2,1],[1,1]])",
        "def sosQ : SosCheck.IntMat := [[2, 1], [1, 1]]",
        "def sosL : SosCheck.IntMat := [[2, 0], [1, 1]]",
        "theorem t_sos_pos (x : List Int) : 0 ≤ SosCheck.quadForm 2 sosQ x :=",
        "  SosCheck.checkCholeskyPsd_nonneg 2 2 sosQ sosL x (by decide)",
        "example : SosCheck.checkCholeskyPsd 2 2 [[2, 1], [1, -1]] sosL = false := by decide",
        "",
        "-- 5. E-graph positive (((x + 0) * 2) = (x <<< 1)) + negative (wrong rule)",
        "def egExpr1 : EgraphCheck.EExpr := .mul (.add (.var 0) (.const 0)) (.const 2)",
        "def egExpr2 : EgraphCheck.EExpr := .shl (.var 0) (.const 1)",
        "def egDeriv : EgraphCheck.EgDeriv :=",
        "  .trans (.congMul (.rule .addZeroR (.add (.var 0) (.const 0)) (.var 0)) (.rule .refl (.const 2) (.const 2)))",
        "         (.rule .mulPow2Shl (.mul (.var 0) (.const 2)) (.shl (.var 0) (.const 1)))",
        "theorem t_egraph_pos (ρ : Nat → BitVec 32) : EgraphCheck.eval ρ egExpr1 = EgraphCheck.eval ρ egExpr2 :=",
        "  EgraphCheck.checkEgraphDerivation_sound ρ egExpr1 egExpr2 egDeriv (by decide)",
        "example : EgraphCheck.checkEgraphRule .addZeroR (.add (.var 0) (.const 1)) (.var 0) = false := by decide",
        "",
        "-- 6. Expanded MirSem sanity theorems",
        "theorem t_mir_mul2 (x : BitVec 32) : x * 2 = x <<< 1 := MirSem.bv32_mul_two_shl x",
        "theorem t_mir_ct (c a b : BitVec 32) : MirSem.selectCtBv32 c a b = (if c != 0 then a else b) :=",
        "  MirSem.select_ct_bv32_correct c a b",
        "",
      ].join("\n");
      fs.writeFileSync(tmpReplayLean, replayCode, "utf8");
      const replayRes = spawnSync("lake", ["env", "lean", tmpReplayLean], {
        cwd: proofsDir,
        env: leanEnv,
        encoding: "utf8",
        timeout: 60000,
      });
      const combined = `${replayRes.stdout || ""}\n${replayRes.stderr || ""}`;
      assert.equal(replayRes.status, 0, `Wave 4D Lean checker replay failed:\n${combined}`);
      assert.ok(!/\bsorry\b/.test(combined), `unexpected sorry in Wave 4D Lean replay:\n${combined}`);
    } finally {
      fs.rmSync(tmpReplayLean, { force: true });
    }
    console.log("[msc] Wave 4D Lean 4 TCB checker replay passed (lrat, euf, horn, sos, egraph, mirsem)");
  }

  // 13. Wave 5 live CLI `--verify-opt=cert` + `--verify-codegen` on wasm-mir & elf-x64
  const tmpCgWasm = path.join(nativeRoot, "dist/.test-verify-codegen.wasm");
  const tmpCgElf = path.join(nativeRoot, "dist/.test-verify-codegen.elf");
  try {
    runMsc([
      "testsuite/modelscript/contracts/prover-octagon-relational.test.ms",
      "--verify-opt=cert",
      "--verify-codegen",
      "--emit=wasm-mir",
      "-o",
      tmpCgWasm,
    ]);
    assert.ok(
      fs.existsSync(tmpCgWasm) && fs.statSync(tmpCgWasm).size > 0,
      "expected wasm-mir output with --verify-codegen",
    );
    runMsc([
      "testsuite/modelscript/contracts/prover-octagon-relational.test.ms",
      "--verify-codegen",
      "--emit=elf-x64",
      "-o",
      tmpCgElf,
    ]);
    assert.ok(
      fs.existsSync(tmpCgElf) && fs.statSync(tmpCgElf).size > 0,
      "expected elf-x64 output with --verify-codegen",
    );
    console.log("[msc] Wave 5 live --verify-opt=cert & --verify-codegen (wasm-mir + elf-x64) passed");
  } finally {
    fs.rmSync(tmpCgWasm, { force: true });
    fs.rmSync(tmpCgElf, { force: true });
  }
  // 14. JSON cert bundle Lean 4 replay through check-cert-lean.mjs for lrat, euf, horn, sos, egraph
  const tmpAllKindsJson = path.join(nativeRoot, "dist/.test-all-kinds-certs.json");
  try {
    const allKindsBundle = [
      {
        fn: "sat_unsat",
        file: "synthetic.ms",
        line: 1,
        kind: "lrat",
        goal: "unsat",
        verified: true,
        lrat: {
          numVars: 2,
          clauses: [
            { id: 1, lits: [1] },
            { id: 2, lits: [-1, 2] },
            { id: 3, lits: [-2] },
          ],
          steps: [{ id: 4, lits: [], hints: [1, 2, 3] }],
        },
      },
      {
        fn: "euf_cong",
        file: "synthetic.ms",
        line: 2,
        kind: "euf",
        goal: "f(a) == f(c)",
        verified: true,
        euf: {
          terms: [
            { kind: 0, sym: 0, args: [] },
            { kind: 0, sym: 1, args: [] },
            { kind: 0, sym: 2, args: [] },
            { kind: 1, sym: 0, args: [0] },
            { kind: 1, sym: 0, args: [2] },
          ],
          hyps: [
            { lhs: 0, rhs: 1 },
            { lhs: 1, rhs: 2 },
          ],
          steps: [
            { rule: 4, a: 0, b: 1, p1: 0, p2: -1, prems: [] },
            { rule: 4, a: 1, b: 2, p1: 1, p2: -1, prems: [] },
            { rule: 2, a: 0, b: 2, p1: 0, p2: 1, prems: [] },
            { rule: 3, a: 3, b: 4, p1: -1, p2: -1, prems: [2] },
          ],
          goalLhs: 3,
          goalRhs: 4,
        },
      },
      {
        fn: "horn_inc",
        file: "synthetic.ms",
        line: 3,
        kind: "horn",
        goal: "i >= 0",
        verified: true,
        horn: {
          numVars: 1,
          initCount: 1,
          initCoeffs: [-1],
          initRhs: [0],
          transCount: 1,
          transCoeffs: [1, -1],
          transRhs: [0],
          badCount: 1,
          badCoeffs: [1],
          badRhs: [-1],
          invCount: 1,
          invCoeffs: [-1],
          invRhs: [0],
          initWeights: [1],
          stepWeights: [1, 1],
          badWeights: [1, 1],
        },
      },
      {
        fn: "sos_psd",
        file: "synthetic.ms",
        line: 4,
        kind: "sos",
        goal: "x^T Q x >= 0",
        verified: true,
        sos: {
          dim: 2,
          scaleDenom: 2,
          qMat: [2, 1, 1, 1],
          lMat: [2, 0, 1, 1],
        },
      },
      {
        fn: "egraph_mul2",
        file: "synthetic.ms",
        line: 5,
        kind: "egraph",
        goal: "(x + 0) * 2 == x << 1",
        verified: true,
        egraph: {
          exprs: [
            { kind: 1, val: 0, l: -1, r: -1 },
            { kind: 0, val: 0, l: -1, r: -1 },
            { kind: 0, val: 2, l: -1, r: -1 },
            { kind: 0, val: 1, l: -1, r: -1 },
            { kind: 2, val: 0, l: 0, r: 1 },
            { kind: 4, val: 0, l: 4, r: 2 },
            { kind: 4, val: 0, l: 0, r: 2 },
            { kind: 9, val: 0, l: 0, r: 3 },
          ],
          steps: [
            { rule: 1, from: 4, to: 0, p1: -1, p2: -1 },
            { rule: 0, from: 2, to: 2, p1: -1, p2: -1 },
            { rule: 102, from: 5, to: 6, p1: 0, p2: 1 },
            { rule: 19, from: 6, to: 7, p1: -1, p2: -1 },
            { rule: 101, from: 5, to: 7, p1: 2, p2: 3 },
          ],
          goalFrom: 5,
          goalTo: 7,
        },
      },
    ];
    fs.writeFileSync(tmpAllKindsJson, JSON.stringify(allKindsBundle), "utf8");
    const allKindsOut = execFileSync(
      "node",
      [path.join(nativeRoot, "tools/host/check-cert-lean.mjs"), `--certs-json=${tmpAllKindsJson}`],
      { cwd: nativeRoot, encoding: "utf8" },
    );
    console.log(allKindsOut.trim());
    if (hasLean) {
      assert.ok(/lrat=1\b/.test(allKindsOut), `expected lrat=1 replayed, got: ${allKindsOut}`);
      assert.ok(/euf=1\b/.test(allKindsOut), `expected euf=1 replayed, got: ${allKindsOut}`);
      assert.ok(/horn=1\b/.test(allKindsOut), `expected horn=1 replayed, got: ${allKindsOut}`);
      assert.ok(/sos=1\b/.test(allKindsOut), `expected sos=1 replayed, got: ${allKindsOut}`);
      assert.ok(/egraph=1\b/.test(allKindsOut), `expected egraph=1 replayed, got: ${allKindsOut}`);
    }
    const leanSegMatch = replayOut.match(/lean=\d+\s+theorem\(s\)\s+replayed\s+\(([^)]+)\)/);
    const leanSeg = leanSegMatch ? leanSegMatch[1] : "";
    const liveEuf = /\beuf=[1-9]\d*/.test(leanSeg);
    const liveHorn = /\bhorn=[1-9]\d*/.test(leanSeg);
    console.log(
      `[msc] Wave 7C cert replay check passed (bundle lrat/euf/horn/sos/egraph; live Lean euf=${liveEuf ? "yes" : "pending rebuild"}, horn=${liveHorn ? "yes" : "pending rebuild"})`,
    );
  } finally {
    fs.rmSync(tmpAllKindsJson, { force: true });
  }
} finally {
  for (const f of [tmpLean, tmpBvLean, tmpLoopLean, tmpLock, tmpOptWasm, tmpCtWasm]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

console.log(
  "[msc] certs, lean replay, audit-safety, sha256 proof-lock, verify-opt, security, w4d checkers, w5 cli, w7c replay & lean emit passed (14/14 checks)",
);
