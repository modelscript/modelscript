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
} finally {
  for (const f of [tmpLean, tmpBvLean, tmpLoopLean, tmpLock, tmpOptWasm, tmpCtWasm]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

console.log(
  "[msc] certs, lean replay, audit-safety, sha256 proof-lock, verify-opt, security & lean emit passed (11/11 checks)",
);
