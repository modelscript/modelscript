// SPDX-License-Identifier: AGPL-3.0-or-later

import { createEmptyClaimStore, upsertClaimRecords } from "@modelscript/ontology";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { ClaimDiagnosticsProvider } from "../src/providers/claimDiagnosticsProvider.js";

test("ClaimDiagnosticsProvider emits M9001 conflict and M9002 stale diagnostics with source provenance", () => {
  const store = upsertClaimRecords(createEmptyClaimStore(), [
    {
      id: "c1",
      source: { uri: "docs/datasheet.md", sha256: "hash_v1", mimeType: "text/markdown" },
      anchor: { lineRange: [4, 4], quote: "T_j must stay below 125 °C" },
      claim: {
        kind: "bound",
        statement: "T_j <= 125 °C",
        subjectHint: "T_j",
        operator: "<=",
        value: 125,
        unit: "°C",
        confidence: 0.9,
      },
      target: {
        symbolUri: "modelica://buck.mo#BuckConverter.T_j",
        symbolName: "T_j",
        domain: "modelica",
      },
      verification: {
        status: "conflict",
        conflictSummary: "Observed 411.15 exceeds upper bound 398.15",
      },
    },
    {
      id: "c2",
      source: { uri: "docs/email.eml", sha256: "hash_old", mimeType: "message/rfc822" },
      anchor: { lineRange: [12, 12], quote: "V_out must hold 5.0 V" },
      claim: {
        kind: "bound",
        statement: "V_out == 5.0 V",
        subjectHint: "V_out",
        operator: "==",
        value: 5.0,
        unit: "V",
        confidence: 0.9,
      },
      target: {
        symbolUri: "modelica://buck.mo#BuckConverter.V_out",
        symbolName: "V_out",
        domain: "modelica",
      },
      verification: {
        status: "pass",
      },
    },
  ]);

  const moContent = [
    "model BuckConverter",
    '  parameter Real V_out(unit = "V") = 5.0;',
    '  parameter Real T_j(unit = "K") = 411.15;',
    "end BuckConverter;",
  ].join("\n");

  const diags = ClaimDiagnosticsProvider.evaluateDocument("/repo/buck.mo", moContent, store, {
    currentSourceHashes: {
      "docs/datasheet.md": "hash_v1",
      "docs/email.eml": "hash_new",
    },
  });

  assert.equal(diags.length, 2);
  const conflict = diags.find((d) => d.code === "M9001");
  const stale = diags.find((d) => d.code === "M9002");

  assert.ok(conflict);
  assert.equal(conflict.severity, "error");
  assert.equal(conflict.line, 3);
  assert.equal(conflict.sourceDocumentUri, "docs/datasheet.md");
  assert.equal(conflict.relatedInformation[0]?.location.uri, "docs/datasheet.md");

  assert.ok(stale);
  assert.equal(stale.severity, "warning");
  assert.equal(stale.line, 2);
  assert.equal(stale.sourceDocumentUri, "docs/email.eml");

  const lenses = ClaimDiagnosticsProvider.getCodeLenses("/repo/buck.mo", moContent, store);
  assert.equal(lenses.length, 2);
  const tjLens = lenses.find((l) => l.command?.title.includes("claim conflict"));
  const voutLens = lenses.find((l) => l.command?.title.includes("✓ 1 claim(s)"));
  assert.ok(tjLens);
  assert.equal(tjLens.command?.command, "modelscript.openClaimOverlay");
  assert.ok(voutLens);

  const hoverMd = ClaimDiagnosticsProvider.getHoverMarkdown("/repo/buck.mo", "T_j", store);
  assert.ok(hoverMd?.includes("BFO/IOF Digital Thread Claims"));
  assert.ok(hoverMd?.includes("T_j must stay below 125 °C"));

  const repair = ClaimDiagnosticsProvider.suggestVerifiedRepair(store.claims[0]!, store);
  assert.ok(repair);
  assert.equal(repair.symbolName, "T_j");
  assert.ok(repair.proposedValue <= 125);
});

test("ClaimDiagnosticsProvider prevents basename collisions, normalizes repair units, and detects corrupt shards + live M9002", async () => {
  // #5 Basename collision test
  const plantStore = upsertClaimRecords(createEmptyClaimStore(), [
    {
      id: "c_power_plant",
      source: { uri: "power/SPEC.md", sha256: "sha_spec_1", mimeType: "text/markdown" },
      anchor: { lineRange: [1, 1], quote: "V_out <= 12 V" },
      claim: {
        kind: "bound",
        statement: "V_out <= 12 V",
        subjectHint: "V_out",
        operator: "<=",
        value: 12,
        unit: "V",
        confidence: 0.9,
      },
      target: {
        symbolUri: "modelica://power/Plant.mo#Plant.V_out",
        symbolName: "V_out",
        domain: "modelica",
      },
      verification: { status: "conflict", conflictSummary: "Observed 14 exceeds upper bound 12" },
    },
  ]);

  const plantMo = "model Plant\n  parameter Real V_out = 14.0;\nend Plant;";
  assert.equal(ClaimDiagnosticsProvider.evaluateDocument("/repo/power/Plant.mo", plantMo, plantStore).length, 1);
  assert.equal(ClaimDiagnosticsProvider.evaluateDocument("/repo/thermal/Plant.mo", plantMo, plantStore).length, 0);
  assert.equal(ClaimDiagnosticsProvider.getCodeLenses("/repo/thermal/Plant.mo", plantMo, plantStore).length, 0);
  assert.equal(ClaimDiagnosticsProvider.getHoverMarkdown("/repo/thermal/Plant.mo", "V_out", plantStore), null);

  // #2 Unit-normalized suggestVerifiedRepair
  const mixedStore = upsertClaimRecords(createEmptyClaimStore(), [
    {
      id: "tj_c",
      source: { uri: "spec.md", sha256: "h1", mimeType: "text/markdown" },
      anchor: { quote: "T_j <= 125 °C" },
      claim: {
        kind: "bound",
        statement: "T_j <= 125 °C",
        subjectHint: "T_j",
        operator: "<=",
        value: 125,
        unit: "°C",
        confidence: 0.9,
      },
      target: { symbolUri: "modelica://buck.mo#Buck.T_j", symbolName: "T_j", domain: "modelica", targetUnit: "K" },
      verification: { status: "conflict" },
    },
    {
      id: "tj_k",
      source: { uri: "spec.md", sha256: "h1", mimeType: "text/markdown" },
      anchor: { quote: "T_j >= 300 K" },
      claim: {
        kind: "bound",
        statement: "T_j >= 300 K",
        subjectHint: "T_j",
        operator: ">=",
        value: 300,
        unit: "K",
        confidence: 0.9,
      },
      target: { symbolUri: "modelica://buck.mo#Buck.T_j", symbolName: "T_j", domain: "modelica", targetUnit: "K" },
      verification: { status: "pass" },
    },
  ]);
  const kelvinRepair = ClaimDiagnosticsProvider.suggestVerifiedRepair(mixedStore.claims[0]!, mixedStore);
  assert.ok(kelvinRepair);
  assert.equal(kelvinRepair.unit, "K");
  assert.ok(kelvinRepair.proposedValue >= 300 && kelvinRepair.proposedValue <= 398.15);

  // #6 & #7 Corrupt claim store reporting (M9003) + live disk M9002 hash detection
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ms-lsp-claims-"));
  try {
    const msDir = path.join(tmpDir, ".modelscript");
    const shardsDir = path.join(msDir, "claims");
    fs.mkdirSync(shardsDir, { recursive: true });
    fs.writeFileSync(path.join(msDir, "claims.jsonld"), "{corrupt_json_merge_conflict", "utf-8");
    const specFile = path.join(tmpDir, "SPEC.md");
    fs.writeFileSync(specFile, "V_out <= 12 V\nChanged on disk\n", "utf-8");
    const shardStore = upsertClaimRecords(createEmptyClaimStore(), [
      {
        id: "shard_c1",
        source: { uri: "SPEC.md", sha256: "old_sha_000", mimeType: "text/markdown" },
        anchor: { lineRange: [1, 1], quote: "V_out <= 12 V" },
        claim: {
          kind: "bound",
          statement: "V_out <= 12 V",
          subjectHint: "V_out",
          operator: "<=",
          value: 12,
          unit: "V",
          confidence: 0.9,
        },
        target: { symbolUri: "modelica://buck.mo#Buck.V_out", symbolName: "V_out", domain: "modelica" },
        verification: { status: "pass" },
      },
    ]);
    fs.writeFileSync(path.join(shardsDir, "spec.claims.jsonld"), JSON.stringify(shardStore), "utf-8");

    const loadRes = await ClaimDiagnosticsProvider.loadStoreWithErrorsForDocument(
      `file://${path.join(tmpDir, "buck.mo")}`,
    );
    assert.equal(loadRes.errors.length, 1);
    assert.ok(loadRes.errors[0]?.file.endsWith("claims.jsonld"));
    assert.ok(loadRes.store);
    assert.equal(loadRes.store.claims.length, 1);

    const currentHashes = await ClaimDiagnosticsProvider.computeCurrentSourceHashes(
      loadRes.store,
      loadRes.workspaceDir,
    );
    assert.ok(currentHashes["SPEC.md"] && currentHashes["SPEC.md"] !== "old_sha_000");

    const diags = ClaimDiagnosticsProvider.evaluateDocument(
      `file://${path.join(tmpDir, "buck.mo")}`,
      "model Buck\n  parameter Real V_out = 10;\nend Buck;",
      loadRes.store,
      { currentSourceHashes: currentHashes },
    );
    assert.ok(diags.some((d) => d.code === "M9002"));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
