// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  createEmptyClaimStore,
  parseClaimStoreJsonLd,
  serializeClaimStoreJsonLd,
  upsertClaimRecords,
} from "@modelscript/ontology";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { extractClaimsDeterministic, extractStructuredPdfPages } from "../src/commands/ingest.js";
import { loadWorkspaceClaimStore, writeFileAtomicSync } from "../src/util/claim-store-io.js";

test("extractClaimsDeterministic parses bounds, tolerances, and units with line provenance", () => {
  const md = [
    "# Rev 3 Power Spec",
    "- Output voltage must hold 5.0 V ± 2% up to 3.0 A load.",
    "- Inductor ripple current must not exceed 0.6 A.",
    "- MOSFET junction temperature must stay below 125 °C at 40 °C ambient.",
  ].join("\n");

  const claims = extractClaimsDeterministic(md);
  assert.equal(claims.length, 3);
  assert.equal(claims[0]?.operator, "in");
  assert.equal(claims[0]?.unit, "V");
  assert.deepEqual(claims[0]?.lineRange, [2, 2]);
  assert.equal(claims[1]?.operator, "<=");
  assert.equal(claims[1]?.value, 0.6);
  assert.equal(claims[2]?.operator, "<=");
  assert.equal(claims[2]?.value, 125);
  assert.equal(claims[2]?.unit, "°C");
  assert.equal(claims[2]?.conditions?.[0]?.value, 40);
  assert.equal(claims[2]?.conditions?.[0]?.unit, "°C");
});

test("extractStructuredPdfPages extracts text lines and bounding boxes from a PDF buffer", async () => {
  const minimalPdf = Buffer.from(
    [
      "%PDF-1.4",
      "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
      "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
      "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
      "4 0 obj << /Length 58 >> stream",
      "BT /F1 12 Tf 72 720 Td (R_L must not exceed 0.25 Ohm) Tj ET",
      "endstream endobj",
      "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
      "xref",
      "0 6",
      "0000000000 65535 f ",
      "0000000009 00000 n ",
      "0000000058 00000 n ",
      "0000000115 00000 n ",
      "0000000241 00000 n ",
      "0000000350 00000 n ",
      "trailer << /Size 6 /Root 1 0 R >>",
      "startxref",
      "420",
      "%%EOF",
    ].join("\n"),
    "latin1",
  );

  const pages = await extractStructuredPdfPages(minimalPdf);
  assert.equal(pages.length, 1);
  assert.equal(pages[0]?.page, 1);
  assert.ok(pages[0]?.lines.some((l) => l.text.includes("R_L must not exceed 0.25 Ohm")));
  assert.equal(pages[0]?.lines[0]?.bbox.length, 4);
});

test("msx ingest grounds claims against Modelica symbols, detects unit-converted conflicts, and writes claims.jsonld", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-ingest-"));
  try {
    const specPath = path.join(tmpDir, "datasheet.md");
    const moPath = path.join(tmpDir, "buck.mo");
    const storePath = path.join(tmpDir, ".modelscript", "claims.jsonld");

    fs.writeFileSync(
      specPath,
      [
        "# Buck Converter Spec",
        "- V_out must hold 5.0 V ± 2%",
        "- I_ripple must not exceed 0.6 A",
        "- T_j must stay below 125 °C",
      ].join("\n"),
      "utf-8",
    );

    fs.writeFileSync(
      moPath,
      [
        "model BuckConverter",
        '  parameter Real V_out(unit = "V") = 4.98;',
        '  parameter Real I_ripple(unit = "A") = 0.42;',
        '  parameter Real T_j(unit = "K") = 411.15;',
        "end BuckConverter;",
      ].join("\n"),
      "utf-8",
    );

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const cliEntry = path.resolve(repoRoot, "apps/cli/src/main.ts");
    const tsxBin = path.resolve(repoRoot, "node_modules/.bin/tsx");
    const runCli = (args: string[], cwd: string = repoRoot): string =>
      execFileSync(tsxBin, [cliEntry, ...args], { cwd, encoding: "utf-8", timeout: 90000 });

    const stdout = runCli(["ingest", specPath, moPath, "--store", storePath, "--apply", "--json"]);

    const result = JSON.parse(stdout) as {
      applied: boolean;
      claims: Array<{
        target?: { symbolName: string };
        verification: { status: string; conflictSummary?: string };
      }>;
    };

    assert.equal(result.applied, true);
    assert.equal(result.claims.length, 3);
    assert.equal(result.claims[0]?.target?.symbolName, "V_out");
    assert.equal(result.claims[0]?.verification.status, "pass");
    assert.equal(result.claims[1]?.target?.symbolName, "I_ripple");
    assert.equal(result.claims[1]?.verification.status, "pass");
    assert.equal(result.claims[2]?.target?.symbolName, "T_j");
    assert.equal(result.claims[2]?.verification.status, "conflict");
    assert.ok(result.claims[2]?.verification.conflictSummary?.includes("exceeds upper bound"));

    const persisted = parseClaimStoreJsonLd(fs.readFileSync(storePath, "utf-8"));
    assert.equal(persisted.claims.length, 3);

    let lintStdout = "";
    try {
      lintStdout = runCli(["lint", moPath, "--claims", storePath, "--format", "json"]);
    } catch (err: unknown) {
      lintStdout = (err as { stdout?: string }).stdout ?? "";
    }
    const lintDiags = JSON.parse(lintStdout) as Array<{ code?: string; message: string }>;
    assert.ok(lintDiags.some((d) => d.code === "M9001" && d.message.includes("T_j must stay below 125")));

    const threadStdout = runCli(["thread", "--store", storePath, "--json"]);
    const threadReport = JSON.parse(threadStdout) as { counts: { pass: number; conflict: number } };
    assert.equal(threadReport.counts.pass, 2);
    assert.equal(threadReport.counts.conflict, 1);

    const mermaidStdout = runCli(["thread", "--store", storePath, "--mermaid"]);
    assert.ok(mermaidStdout.includes("flowchart LR"));
    assert.ok(mermaidStdout.includes("iof:isAbout"));

    const impactStdout = runCli(["thread", "--store", storePath, "--impact", "buck.mo", "--json"], tmpDir);
    const impact = JSON.parse(impactStdout) as { impactedClaimCount: number; affectedTargets: string[] };
    assert.equal(impact.impactedClaimCount, 3);
    assert.equal(impact.affectedTargets.length, 3);

    const dossierPath = path.join(tmpDir, "dossier.md");
    runCli(["thread", "--store", storePath, "--dossier", dossierPath]);
    const dossierMd = fs.readFileSync(dossierPath, "utf-8");
    assert.ok(dossierMd.includes("Requirement Verification Matrix"));
    assert.ok(dossierMd.includes("CONFLICT"));

    const bundlePath = path.join(tmpDir, "thread.msbundle.json");
    runCli(["thread", "--store", storePath, "--bundle", bundlePath]);
    const bundle = JSON.parse(fs.readFileSync(bundlePath, "utf-8")) as {
      format: string;
      files: Record<string, { sha256: string; content: string }>;
    };
    assert.equal(bundle.format, "modelscript-digital-thread-bundle/v1");
    assert.ok(Object.keys(bundle.files).length >= 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("sharded workspace loader merges shards, surfaces corrupt JSON-LD in msx lint, and msx ingest re-verifies humanOverride + prunes removed quotes", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "msx-hardening-"));
  try {
    // #4, #7, #10 Atomic writes + sharded loader + M9003 in msx lint
    const shardsDir = path.join(tmpDir, ".modelscript", "claims");
    const moPath = path.join(tmpDir, "buck.mo");
    fs.writeFileSync(
      moPath,
      ["model Buck", '  parameter Real V_out(unit = "V") = 4.98;', "end Buck;"].join("\n"),
      "utf-8",
    );

    const shardA = path.join(shardsDir, "a.claims.jsonld");
    const storeA = upsertClaimRecords(createEmptyClaimStore(), [
      {
        id: "shard_claim_a",
        source: { uri: "specA.md", sha256: "sha_a", mimeType: "text/markdown" },
        anchor: { lineRange: [1, 1], quote: "V_out <= 4.0 V" },
        claim: {
          kind: "bound",
          statement: "V_out <= 4.0 V",
          subjectHint: "V_out",
          operator: "<=",
          value: 4.0,
          unit: "V",
          confidence: 0.9,
        },
        target: {
          symbolUri: `modelica://${path.basename(moPath)}#Buck.V_out`,
          symbolName: "V_out",
          domain: "modelica",
        },
        verification: { status: "conflict", conflictSummary: "Observed 4.98 exceeds upper bound 4" },
      },
    ]);
    writeFileAtomicSync(shardA, serializeClaimStoreJsonLd(storeA));
    assert.equal(fs.readdirSync(shardsDir).filter((f) => f.endsWith(".tmp")).length, 0);

    fs.writeFileSync(path.join(shardsDir, "corrupt.claims.jsonld"), "{broken_json", "utf-8");
    const loaded = loadWorkspaceClaimStore(tmpDir);
    assert.equal(loaded.errors.length, 1);
    assert.ok(loaded.errors[0]?.file.endsWith("corrupt.claims.jsonld"));
    assert.equal(loaded.store?.claims.length, 1);

    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
    const cliEntry = path.resolve(repoRoot, "apps/cli/src/main.ts");
    const tsxBin = path.resolve(repoRoot, "node_modules/.bin/tsx");
    let lintStdout = "";
    try {
      lintStdout = execFileSync(tsxBin, [cliEntry, "lint", moPath, "--format", "json"], {
        cwd: tmpDir,
        encoding: "utf-8",
        timeout: 90000,
      });
    } catch (err: unknown) {
      lintStdout = (err as { stdout?: string }).stdout ?? "";
    }
    const lintDiags = JSON.parse(lintStdout) as Array<{ code?: string; message: string }>;
    assert.ok(lintDiags.some((d) => d.code === "M9003" && d.message.includes("Corrupt claim store")));
    assert.ok(lintDiags.some((d) => d.code === "M9001"));

    // #3 & #10 Re-ingest with existing humanOverride (mutated bound) + deleted quote pruning
    const specPath = path.join(tmpDir, "SPEC.md");
    const storePath = path.join(tmpDir, ".modelscript", "override.claims.jsonld");
    fs.writeFileSync(specPath, ["- V_out <= 6.0 V", "- Legacy <= 10.0 V"].join("\n"), "utf-8");

    execFileSync(tsxBin, [cliEntry, "ingest", specPath, moPath, "--store", storePath, "--apply", "--json"], {
      cwd: tmpDir,
      encoding: "utf-8",
      timeout: 90000,
    });

    const initial = parseClaimStoreJsonLd(fs.readFileSync(storePath, "utf-8"));
    const vOutClaim = initial.claims.find((c) => c.target?.symbolName === "V_out")!;
    assert.equal(vOutClaim.verification.status, "pass");
    const withOverride = {
      ...initial,
      claims: initial.claims.map((c) =>
        c.id === vOutClaim.id
          ? {
              ...c,
              humanOverride: { value: 4.0, unit: "V", updatedAt: "2026-12-13T01:00:00Z" },
            }
          : c,
      ),
    };
    writeFileAtomicSync(storePath, serializeClaimStoreJsonLd(withOverride));

    // Delete second quote ("Legacy <= 10.0 V") and re-ingest
    fs.writeFileSync(specPath, "- V_out <= 6.0 V\n", "utf-8");
    execFileSync(tsxBin, [cliEntry, "ingest", specPath, moPath, "--store", storePath, "--apply", "--json"], {
      cwd: tmpDir,
      encoding: "utf-8",
      timeout: 90000,
    });

    const reingested = parseClaimStoreJsonLd(fs.readFileSync(storePath, "utf-8"));
    assert.equal(reingested.claims.length, 1);
    assert.equal(reingested.claims[0]?.id, vOutClaim.id);
    assert.equal(reingested.claims[0]?.verification.status, "conflict");
    assert.ok(reingested.claims[0]?.verification.conflictSummary?.includes("exceeds upper bound"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
