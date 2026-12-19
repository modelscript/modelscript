#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Automated verification for `--emit-certs-json` (Octagon Farkas, LRA Simplex Farkas, Interval)
// and `--emit=lean` (Int + BitVec modes, unmangled names, call-site VCs, loop termination_by).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const nativeRoot = path.resolve(__dirname, "../..");
const mscBin = path.join(nativeRoot, "packages/compiler/bin/msc");

function runMsc(args) {
  return execFileSync(mscBin, args, { cwd: nativeRoot, encoding: "utf8" });
}

// 1. Octagon Farkas + Interval proof certificates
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

const ivCert = certs.find((c) => c.kind === "interval" && c.goal === "x + y > 0.0");
assert.ok(ivCert, "expected verified Interval certificate for `x + y > 0.0`");
assert.equal(ivCert.verified, true);

// 2. Tier-2 LRA Simplex Farkas certificate verification
const lraCertJson = runMsc([
  "check",
  "testsuite/modelscript/contracts/prover-lra-multivar.test.ms",
  "--emit-certs-json",
]);
const lraCerts = JSON.parse(lraCertJson);
assert.ok(
  lraCerts.some((c) => c.kind === "lra" && c.verified === true),
  "expected verified LRA Simplex certificate on prover-lra-multivar.test.ms",
);

// 3. `--emit=lean` (Int mode): unmangled names, ensures theorem, call-site VC
const tmpLean = path.join(nativeRoot, "dist/.test-emit-lean.lean");
const tmpBvLean = path.join(nativeRoot, "dist/.test-emit-lean-bv.lean");
const tmpLoopLean = path.join(nativeRoot, "dist/.test-emit-lean-loop.lean");
try {
  runMsc(["testsuite/modelscript/contracts/prover-octagon-relational.test.ms", "--emit=lean", "-o", tmpLean]);
  const leanSrc = fs.readFileSync(tmpLean, "utf8");
  assert.ok(leanSrc.includes("namespace ModelScript"), "missing namespace");
  assert.ok(leanSrc.includes("def absVal (v : Int) : Int :="), "expected unmangled `def absVal`");
  assert.ok(!leanSrc.includes("_m0_"), "expected internal `_m0_` prefixes stripped");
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

  // 5. `--emit=lean` on loops with `decreases`
  runMsc(["testsuite/modelscript/contracts/loop-invariant-decreases.test.ms", "--emit=lean", "-o", tmpLoopLean]);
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
} finally {
  for (const f of [tmpLean, tmpBvLean, tmpLoopLean]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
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

// 8. `--emit-proof-lock` deterministic content-hash manifest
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
assert.equal(lock.version, 1);
assert.ok(lock.entries.length >= 2 && lock.entries[0].hash.length === 16, "expected 64-bit hex hashes in proof lock");

// 9. `--verify-opt` Alive2-style translation validation on opt.ms
const tmpOptWasm = path.join(nativeRoot, "dist/.test-verify-opt.wasm");
try {
  runMsc(["testsuite/modelscript/contracts/prover-octagon-relational.test.ms", "--verify-opt", "-o", tmpOptWasm]);
  assert.ok(fs.existsSync(tmpOptWasm), "expected --verify-opt compilation to succeed");
} finally {
  if (fs.existsSync(tmpOptWasm)) fs.unlinkSync(tmpOptWasm);
}

console.log(
  "[msc] certs, audit-safety, proof-lock, verify-opt, counterexample & lean verification passed (9/9 checks)",
);
