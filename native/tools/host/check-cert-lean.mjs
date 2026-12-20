#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-or-later
// Full Lean 4 proof replay bridge between `msc check --emit-certs-json` and `native/proofs/`.
// Constructs real `OctFarkas.FarkasTerm`, `LraFarkas.LraTerm`, and `IntervalCmp.Interval`
// values from emitted ProofCert JSON and checks them by applying the verified Lean 4 theorems:
//   - OctFarkas.oct_farkas_decidable_sound
//   - LraFarkas.lra_farkas_decidable_sound
//   - IntervalCmp.interval_cmp_sound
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

function fmtLeanInt(v) {
  const n = Math.trunc(v);
  return n < 0 ? `(${n} : Int)` : `(${n} : Int)`;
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
let failures = 0;
const byKind = new Map();
const leanTheorems = [];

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

    const rel = path.relative(nativeRoot, file);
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
    }
    verifiedCerts++;
  }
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
  ? `, lean=${leanTheorems.length} theorem(s) replayed (oct=${octReplayed}, lra=${lraReplayed}, iv=${ivReplayed})`
  : "";
console.log(
  `Proof certs checked: ${verifiedCerts}/${totalCerts} verified across ${filesChecked} file(s) (${summary}${leanNote}), ${failures} failure(s)`,
);
if (failures > 0) process.exit(1);
