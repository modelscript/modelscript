// SPDX-License-Identifier: AGPL-3.0-or-later

import { computeCorrespondenceImpact, traceCorrespondenceSymbol } from "@modelscript/runtime";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  evaluateFilesWithLanguageIndexers,
  isCorrespondenceWorkspaceFile,
} from "../src/services/correspondence-workspace.js";

test("LSP correspondence-workspace pipeline evaluates EV BMS E/E + Harness + Embedded SW example end-to-end", async () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const exampleDir = path.resolve(repoRoot, "packages/examples/ev-bms-ee-thread");
  const files: Array<{ path: string; content: string }> = [];

  for (const entry of fs.readdirSync(exampleDir, { withFileTypes: true })) {
    if (!entry.isFile() || !isCorrespondenceWorkspaceFile(entry.name)) continue;
    files.push({
      path: path.join(exampleDir, entry.name),
      content: fs.readFileSync(path.join(exampleDir, entry.name), "utf-8"),
    });
  }

  assert.ok(files.length >= 7, `Expected >= 7 correspondence files, found ${files.length}`);

  const report = await evaluateFilesWithLanguageIndexers(files);
  const codes = new Set(report.diagnostics.map((d) => d.code));
  for (const expected of ["EE001", "EE002", "EE003", "EE004", "EE005", "EE006"]) {
    assert.ok(codes.has(expected), `Expected diagnostic ${expected} in report`);
  }

  const chains = traceCorrespondenceSymbol(report, "BMS_CellTemp");
  const coveredLangs = new Set(chains.flatMap((c) => c.languages));
  for (const lang of ["a2l", "c", "autosar", "can-dbc", "kicad", "wireviz"]) {
    assert.ok(coveredLangs.has(lang), `Expected trace chains to cover '${lang}'`);
  }
  assert.ok(chains.some((c) => c.languages.length >= 3));

  const impact = computeCorrespondenceImpact(report, "J1");
  assert.ok(impact.impactedLanguages.includes("kicad"));
  assert.ok(impact.impactedLanguages.includes("wireviz"));
  assert.ok(impact.affectedDiagnostics.some((d) => d.code === "EE002"));
});
