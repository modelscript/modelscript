// SPDX-License-Identifier: AGPL-3.0-or-later
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";

const pkgDir = path.resolve(import.meta.dirname, "..");
const cliSrc = path.join(pkgDir, "languages", "modelica", "cli.ms");
const cliWasm = path.join(pkgDir, "dist", "modelica_cli.wasm");
const msMjs = path.join(pkgDir, "host", "ms.mjs");
const runWasm = path.join(pkgDir, "host", "run-wasm.mjs");
const msxWasm = path.join(pkgDir, "dist", "msx.wasm");
const sampleMo = path.join(pkgDir, "dist", "_cli_sample.mo");

// Build dist/modelica_lang.wasm, dist/modelica_cli.wasm & dist/modelica-native freshly
execFileSync(
  "node",
  [path.join(pkgDir, "host", "build-lang.mjs"), path.join(pkgDir, "languages", "modelica", "modelica.grammar.ms"), "-o", path.join(pkgDir, "dist", "modelica_lang.wasm")],
  { stdio: "inherit" },
);
execFileSync("node", [runWasm, msxWasm, cliSrc, "-o", cliWasm], { stdio: "inherit" });
if (process.platform === "linux" && process.arch === "x64") {
  execFileSync("node", [msMjs, cliSrc, "--target=x86_64", "-o", path.join(pkgDir, "dist", "modelica-native")], { stdio: "inherit" });
}

fs.writeFileSync(
  sampleMo,
  `
model Decay
  Real x(start = 1.0);
  parameter Real k = 2.0;
equation
  der(x) = -k * x;
end Decay;
`,
);

const flatOut = execFileSync("node", [msMjs, "mo", "flatten", sampleMo, "Decay"], { encoding: "utf8" });
assert.ok(flatOut.includes("der(x)"), `flatten output missing der(x): ${flatOut}`);

const fmuOut = execFileSync("node", [msMjs, "mo", "fmu", sampleMo, "Decay"], { encoding: "utf8" });
assert.ok(fmuOut.includes("fmiModelDescription"), `fmu output missing fmiModelDescription`);

const hilOut = execFileSync("node", [msMjs, "mo", "hil", sampleMo, "Decay"], { encoding: "utf8" });
assert.ok(hilOut.includes("HilState") && hilOut.includes("hil_step"), `hil output missing HilState/hil_step`);

const simOut = execFileSync("node", [msMjs, "mo", "sim", sampleMo, "Decay"], { encoding: "utf8" });
assert.ok(simOut.includes("OK solved="), `sim output unexpected: ${simOut}`);

const lintOut = execFileSync("node", [msMjs, "mo", "lint", sampleMo, "Decay"], { encoding: "utf8" });
assert.ok(lintOut.includes("OK 0 diags"), `lint output unexpected: ${lintOut}`);

fs.rmSync(sampleMo, { force: true });
console.log("OK: msx mo <flatten|fmu|hil|sim|lint> CLI verified!");
