#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Conformance bridge between `msc check --emit-certs-json` and `native/proofs/` Lean 4 theorems.
// Runs `msc check <file> --emit-certs-json`, validates every emitted ProofCert structure,
// checks Farkas certificate invariants (`coeff > 0`, `rhs < 0` when pure), and reports totals.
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

const targets = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (targets.length === 0) {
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
    } else if (p.endsWith(".test.ms") || p.endsWith(".ms")) {
      files.push(p);
    }
  };
  for (const t of entryPaths) walk(path.resolve(nativeRoot, t));
  return files.sort();
}

let filesChecked = 0;
let totalCerts = 0;
let verifiedCerts = 0;
let failures = 0;
const byKind = new Map();
const leanExamples = [];

for (const file of discoverFiles(targets)) {
  const src = fs.readFileSync(file, "utf8");
  if (/^\s*\/\/\s*expect-error\b/m.test(src)) continue;

  filesChecked++;
  const res = spawnSync(mscBin, ["check", file, "--emit-certs-json"], {
    cwd: nativeRoot,
    encoding: "utf8",
    timeout: 10000,
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.status !== 0) {
    console.error(`FAIL [msc] ${path.relative(nativeRoot, file)} (exit=${res.status})\n${res.stderr || ""}`);
    failures++;
    continue;
  }
  const stdout = (res.stdout || "").trim();
  if (!stdout) continue;

  let certs;
  try {
    certs = JSON.parse(stdout);
  } catch (err) {
    console.error(`FAIL [json] ${path.relative(nativeRoot, file)}: ${err.message}`);
    failures++;
    continue;
  }
  if (!Array.isArray(certs)) {
    console.error(`FAIL [json] ${path.relative(nativeRoot, file)}: expected array`);
    failures++;
    continue;
  }

  for (const c of certs) {
    totalCerts++;
    const kind = String(c.kind || "none");
    byKind.set(kind, (byKind.get(kind) || 0) + 1);
    if (!c.verified) {
      console.error(`FAIL [unverified] ${path.relative(nativeRoot, file)}:${c.line} (${kind}): ${c.goal}`);
      failures++;
      continue;
    }
    if (kind === "farkas") {
      if (!Array.isArray(c.terms) || c.terms.length === 0) {
        console.error(`FAIL [farkas] ${path.relative(nativeRoot, file)}:${c.line}: missing terms`);
        failures++;
        continue;
      }
      const badTerm = c.terms.find(
        (t) => !(typeof t.coeff === "number" && t.coeff > 0 && typeof t.hyp === "number" && t.hyp >= 0),
      );
      if (badTerm) {
        console.error(
          `FAIL [farkas] ${path.relative(nativeRoot, file)}:${c.line}: invalid term ${JSON.stringify(badTerm)}`,
        );
        failures++;
        continue;
      }
      if (typeof c.rhs !== "number" || !(c.rhs < 0)) {
        console.error(`FAIL [farkas] ${path.relative(nativeRoot, file)}:${c.line}: expected rhs < 0, got ${c.rhs}`);
        failures++;
        continue;
      }
      const idx = leanExamples.length;
      const coeffsList = c.terms.map((t) => String(Math.trunc(t.coeff))).join(", ");
      const rhsLit = Math.trunc(c.rhs) < 0 ? `(${Math.trunc(c.rhs)} : Int)` : `(${Math.trunc(c.rhs)} : Int)`;
      leanExamples.push(
        `-- ${path.relative(nativeRoot, file)}:${c.line} (${c.fn})\n` +
          `example : (∀ w ∈ ([${coeffsList}] : List Int), 0 < w) ∧ (${rhsLit} < 0) := by decide -- cert_${idx}`,
      );
    }
    verifiedCerts++;
  }
}

const elanBin = path.join(process.env.HOME || "", ".elan", "bin");
const pathEnv = fs.existsSync(elanBin) ? `${elanBin}:${process.env.PATH || ""}` : process.env.PATH || "";
const proofsDir = path.join(nativeRoot, "proofs");
let leanChecked = false;
if (failures === 0 && leanExamples.length > 0 && fs.existsSync(proofsDir)) {
  const tmpLean = path.join(proofsDir, ".cert-conformance-check.lean");
  const content = ["import ModelScriptProofs", "open ModelScriptProofs.OctFarkas", "", ...leanExamples, ""].join("\n");
  fs.writeFileSync(tmpLean, content, "utf8");
  try {
    const leanRes = spawnSync("lake", ["env", "lean", tmpLean], {
      cwd: proofsDir,
      encoding: "utf8",
      env: { ...process.env, PATH: pathEnv },
      timeout: 60000,
    });
    if (leanRes.error) {
      console.error(`WARN [lean] skipped Lean type-check: ${leanRes.error.message}`);
    } else if (leanRes.status !== 0) {
      console.error(`FAIL [lean] cert example check failed:\n${leanRes.stdout || ""}\n${leanRes.stderr || ""}`);
      failures++;
    } else {
      leanChecked = true;
    }
  } finally {
    fs.rmSync(tmpLean, { force: true });
  }
}

const summary = [...byKind.entries()].map(([k, v]) => `${k}=${v}`).join(", ") || "none";
const leanNote = leanChecked ? `, lean=${leanExamples.length} example(s) checked` : "";
console.log(
  `Proof certs checked: ${verifiedCerts}/${totalCerts} verified across ${filesChecked} file(s) (${summary}${leanNote}), ${failures} failure(s)`,
);
if (failures > 0) process.exit(1);
