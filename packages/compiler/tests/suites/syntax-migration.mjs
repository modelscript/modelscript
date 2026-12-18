// SPDX-License-Identifier: AGPL-3.0-or-later
// Syntax-migration corpus: tests/syntax-migration/{old,new}/*.ms
//
// Each fixture starts with `// phase: N` (the migration phase in which it must pass) and
// optionally `// compile-only` (skip running main) and `// expect-error: <substring>` (it must FAIL to compile with that message).
//   old/  forms being retired: must compile through phase 4, must be rejected from phase 5.
//   new/  forms being introduced: must pass from their own phase onward; xfail (reported) before.
// Select the current phase with SYNTAX_PHASE=<n> (default 0).
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { instantiateWasm } from "../../host/api.mjs";

const pkgDir = path.resolve(import.meta.dirname, "../..");
const corpus = path.join(pkgDir, "tests/syntax-migration");
const runWasm = path.join(pkgDir, "host/run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist/msx.wasm");
const phase = Number(process.env.SYNTAX_PHASE ?? "5");

function meta(src) {
  const ph = /^\/\/ phase:\s*(\d+)/m.exec(src);
  const err = /^\/\/ expect-error:\s*(.+)$/m.exec(src);
  return { phase: ph ? Number(ph[1]) : 0, expectError: err ? err[1].trim() : null };
}

async function compileAndRun(file, outDir, compileOnly) {
  const out = path.join(outDir, path.basename(file) + ".wasm");
  try {
    execFileSync("node", [runWasm, msxWasm, file, "-o", out], { stdio: "pipe", timeout: 60000 });
  } catch (e) {
    return { ok: false, message: `${e.stderr ?? ""}${e.stdout ?? ""}`.toString() };
  }
  if (compileOnly) return { ok: true };
  try {
    const { exports } = await instantiateWasm(out);
    const rc = exports.main ? exports.main() : 0;
    return rc === 0 ? { ok: true } : { ok: false, message: `main() returned ${rc}`, ranButWrong: true };
  } catch (e) {
    return { ok: false, message: String(e) };
  }
}

export async function runSyntaxMigrationSuite() {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), "syntax-mig-"));
  const results = { pass: 0, xfail: 0, xpass: 0, fail: [] };
  for (const kind of ["old", "new"]) {
    const dir = path.join(corpus, kind);
    for (const name of fs.readdirSync(dir).filter((f) => f.endsWith(".ms")).sort()) {
      const file = path.join(dir, name);
      const m = meta(fs.readFileSync(file, "utf8"));
      const r = await compileAndRun(file, outDir, /^\/\/ compile-only/m.test(fs.readFileSync(file, "utf8")));
      // Does this fixture have to pass at the current phase?
      let mustHold;
      let want;
      if (m.expectError) {
        want = "reject";
        mustHold = phase >= m.phase;
      } else if (kind === "old") {
        const retirePhase = m.phase > 0 ? m.phase : 5;
        want = phase >= retirePhase ? "reject" : "accept";
        mustHold = true;
      } else {
        want = "accept";
        mustHold = phase >= m.phase;
      }
      let held = want === "accept" ? r.ok : !r.ok;
      if (held && m.expectError && !(r.message ?? "").includes(m.expectError)) held = false;
      const label = `${kind}/${name}`;
      if (mustHold) {
        if (held) results.pass++;
        else results.fail.push(`${label}: wanted ${want}${m.expectError ? ` ('${m.expectError}')` : ""}; ${r.ok ? "compiled" : (r.message ?? "").trim().split("\n")[0]}`);
      } else if (held) {
        results.xpass++;
        console.log(`  note: ${label} already passes (phase ${m.phase})`);
      } else {
        results.xfail++;
      }
    }
  }
  fs.rmSync(outDir, { recursive: true, force: true });
  console.log(`syntax-migration (phase ${phase}): ${results.pass} pass, ${results.xfail} xfail, ${results.xpass} xpass, ${results.fail.length} fail`);
  for (const f of results.fail) console.error(`  FAIL ${f}`);
  return results.fail.length === 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exit((await runSyntaxMigrationSuite()) ? 0 : 1);
}
