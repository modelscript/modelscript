// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("msx thread --trace and msx lint verify EV BMS E/E + Harness + Embedded SW digital thread", () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const tsxBin = path.resolve(repoRoot, "node_modules/.bin/tsx");
  const cliEntry = path.resolve(repoRoot, "apps/cli/src/main.ts");
  const exDir = path.resolve(repoRoot, "packages/examples/ev-bms-ee-thread");

  const traceJson = execFileSync(
    tsxBin,
    [cliEntry, "thread", "--trace", "BMS_CellTemp", "--workspace", exDir, "--json"],
    { cwd: repoRoot, encoding: "utf-8", timeout: 60000 },
  );
  const traceReport = JSON.parse(traceJson) as {
    query: string;
    fileCount: number;
    chains: Array<{ languages: string[] }>;
    diagnostics: Array<{ code: string }>;
  };
  assert.equal(traceReport.query, "BMS_CellTemp");
  assert.ok(traceReport.fileCount >= 7);
  const coveredLanguages = new Set(traceReport.chains.flatMap((c) => c.languages));
  for (const lang of ["a2l", "c", "autosar", "can-dbc", "kicad", "wireviz"]) {
    assert.ok(coveredLanguages.has(lang), `Expected trace chains to cover language '${lang}'`);
  }
  assert.ok(traceReport.chains.some((c) => c.languages.length >= 3));
  assert.ok(traceReport.diagnostics.some((d) => d.code === "EE001"));

  const mermaidOut = execFileSync(
    tsxBin,
    [cliEntry, "thread", "--trace", "BMS_CellTemp", "--workspace", exDir, "--mermaid"],
    { cwd: repoRoot, encoding: "utf-8", timeout: 60000 },
  );
  assert.ok(mermaidOut.includes("flowchart LR"));

  const impactJson = execFileSync(tsxBin, [cliEntry, "thread", "--impact", "J1", "--workspace", exDir, "--json"], {
    cwd: repoRoot,
    encoding: "utf-8",
    timeout: 60000,
  });
  const impact = JSON.parse(impactJson) as {
    eeImpact?: { impactedLanguages: string[]; affectedDiagnostics: Array<{ code: string }> };
  };
  assert.ok(impact.eeImpact?.impactedLanguages.includes("kicad"));
  assert.ok(impact.eeImpact?.impactedLanguages.includes("wireviz"));
  assert.ok(impact.eeImpact?.affectedDiagnostics.some((d) => d.code === "EE002"));

  let lintOut = "";
  try {
    lintOut = execFileSync(tsxBin, [cliEntry, "lint", exDir, "--format", "json"], {
      cwd: repoRoot,
      encoding: "utf-8",
      timeout: 90000,
    });
  } catch (err: unknown) {
    lintOut = (err as { stdout?: string }).stdout ?? "";
  }
  const lintDiags = JSON.parse(lintOut) as Array<{ code?: string; resource?: string }>;
  const codes = new Set(lintDiags.map((d) => d.code));
  assert.ok(codes.has("EE001"));
  assert.ok(codes.has("EE002"));
  assert.ok(codes.has("EE003"));
  assert.ok(codes.has("EE004"));
  assert.ok(codes.has("EE005"));
  assert.ok(codes.has("EE006"));
  assert.equal(
    lintDiags.some(
      (d) => String(d.code ?? "").includes("8400") && (d.resource?.endsWith(".dbc") || d.resource?.endsWith(".a2l")),
    ),
    false,
    "Non-C workspace files (.dbc, .a2l) must not receive C M8400 syntax errors",
  );

  // Verify PagedStorageEngine graph persistence (--persist-graph) & query (--query-graph) round-trip
  const scratchGraphPath = path.resolve(repoRoot, "apps/cli/tests/scratch-ee-graph.msidx");
  try {
    const persistOut = execFileSync(
      tsxBin,
      [cliEntry, "thread", "--workspace", exDir, "--persist-graph", scratchGraphPath, "--json"],
      { cwd: repoRoot, encoding: "utf-8", timeout: 60000 },
    );
    const persisted = JSON.parse(persistOut) as {
      nodeCount: number;
      persistedGraph: { path: string; triplesInserted: number };
    };
    assert.ok(persisted.nodeCount > 0);
    assert.ok(persisted.persistedGraph.triplesInserted > 0);
    assert.ok(fs.existsSync(scratchGraphPath));

    const queryOut = execFileSync(
      tsxBin,
      [cliEntry, "thread", "--query-graph", scratchGraphPath, "--trace", "BMS_CellTemp", "--json"],
      { cwd: repoRoot, encoding: "utf-8", timeout: 60000 },
    );
    const queried = JSON.parse(queryOut) as {
      totalNodes: number;
      matches: Array<{ name: string; neighbors: Array<{ predicate: string; targetId: string }> }>;
    };
    assert.ok(queried.totalNodes > 0);
    assert.ok(queried.matches.some((m) => m.name === "BMS_CellTemp" && m.neighbors.length > 0));
  } finally {
    if (fs.existsSync(scratchGraphPath)) fs.unlinkSync(scratchGraphPath);
  }
});
