// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import test from "node:test";
import {
  computeStableClaimId,
  convertClaimUnitValue,
  createEmptyClaimStore,
  evaluateClaimBound,
  findClaimsForSource,
  findClaimsForSymbol,
  markStaleClaimsForSource,
  normalizeClaimUnitValue,
  parseClaimStoreJsonLd,
  projectClaimStoreToOwl2Axioms,
  serializeClaimStoreJsonLd,
  suggestVerifiedClaimRepair,
  upsertClaimRecords,
  WasmOntologyStore,
  type ClaimRecord,
} from "../src/index.js";

test("ClaimStore round-trips JSON-LD, indexes symbols, marks stale sources, and projects OWL 2 axioms", () => {
  const rec: ClaimRecord = {
    id: "claim-01",
    source: {
      uri: "docs/datasheet.md",
      sha256: "aaaa1111bbbb2222",
      mimeType: "text/markdown",
    },
    anchor: {
      lineRange: [4, 4],
      quote: "MOSFET junction temperature must stay below 125 degC",
    },
    claim: {
      kind: "bound",
      statement: "T_j <= 125 degC",
      subjectHint: "MOSFET junction temperature",
      operator: "<=",
      value: 125,
      unit: "degC",
      confidence: 0.94,
    },
    target: {
      symbolUri: "modelica://buck.mo#BuckConverter.T_j",
      symbolName: "T_j",
      domain: "modelica",
      targetUnit: "K",
      alignmentConfidence: 0.91,
    },
    verification: {
      status: "pass",
      lastCheckedHash: "aaaa1111bbbb2222",
    },
  };

  let store = createEmptyClaimStore("2026-12-13T00:00:00.000Z");
  store = upsertClaimRecords(store, [rec], "2026-12-13T00:01:00.000Z");

  const json = serializeClaimStoreJsonLd(store);
  const reparsed = parseClaimStoreJsonLd(json);
  assert.equal(reparsed.claims.length, 1);
  assert.equal(findClaimsForSymbol(reparsed, "T_j").length, 1);
  assert.equal(findClaimsForSource(reparsed, "docs/datasheet.md").length, 1);

  const axioms = projectClaimStoreToOwl2Axioms(reparsed);
  assert.ok(axioms.some((a) => a.type === "ObjectPropertyAssertion" && a.propertyIri === "iof:isAbout"));
  assert.ok(axioms.some((a) => a.type === "ObjectPropertyAssertion" && a.propertyIri === "iof:satisfies"));

  const ont = new WasmOntologyStore();
  ont.registerSourceLanguage("claims");
  const delta = ont.addAxioms("claims", axioms);
  assert.ok(delta.assertions.length > 0);

  const staleStore = markStaleClaimsForSource(reparsed, "docs/datasheet.md", "cccc3333dddd4444");
  assert.equal(staleStore.claims[0]?.verification.status, "stale");

  // Stable IDs & humanOverride preservation across automated re-ingestion
  const stableId = computeStableClaimId("docs/datasheet.md", "MOSFET junction temperature must stay below 125 degC");
  assert.equal(
    stableId,
    computeStableClaimId("docs/datasheet.md", "MOSFET  junction   temperature must stay below 125 degC"),
  );
  const withOverride = upsertClaimRecords(createEmptyClaimStore(), [
    {
      ...rec,
      id: stableId,
      humanOverride: {
        waived: true,
        waiverReason: "Derated with heatsink",
        updatedAt: "2026-12-13T00:02:00.000Z",
      },
    },
  ]);
  const reingested = upsertClaimRecords(withOverride, [
    {
      ...rec,
      id: stableId,
      source: { ...rec.source, sha256: "new_file_hash" },
      verification: { status: "conflict", conflictSummary: "Re-extracted conflict" },
    },
  ]);
  assert.equal(reingested.claims[0]?.verification.status, "waived");
  assert.equal(reingested.claims[0]?.verification.waiverReason, "Derated with heatsink");
  assert.equal(reingested.claims[0]?.source.sha256, "new_file_hash");
});

test("SI unit normalization, envelope evaluation, unit-aware repair, and source pruning work soundly", () => {
  // #8 Expanded engineering SI unit normalization & dimensional conversion
  assert.equal(normalizeClaimUnitValue(125, "°C").value, 398.15);
  assert.equal(normalizeClaimUnitValue(125, "°C").unit, "K");
  assert.ok(Math.abs(normalizeClaimUnitValue(212, "°F").value - 373.15) < 1e-6);
  assert.equal(normalizeClaimUnitValue(0.25, "kOhm").value, 250);
  assert.equal(normalizeClaimUnitValue(0.25, "kOhm").unit, "Ohm");
  assert.equal(normalizeClaimUnitValue(2.5, "MHz").value, 2.5e6);
  assert.equal(normalizeClaimUnitValue(2, "bar").value, 200000);
  assert.equal(normalizeClaimUnitValue(4.7, "uF").unit, "F");
  assert.equal(convertClaimUnitValue(125, "°C", "K"), 398.15);
  assert.equal(convertClaimUnitValue(250, "Ohm", "kOhm"), 0.25);
  assert.equal(convertClaimUnitValue(5, "V", "K"), null);

  // #1 Trajectory envelope evaluation prevents false-pass on lower-bound violations
  const stats = { min: 8.0, max: 12.1, final: 12.0 };
  const geCheck = evaluateClaimBound(stats, ">=", 11.76);
  assert.equal(geCheck.pass, false);
  assert.ok(geCheck.summary?.includes("8"));
  const inCheck = evaluateClaimBound(stats, "in", 11.76, 12.24);
  assert.equal(inCheck.pass, false);
  assert.equal(evaluateClaimBound(stats, "<=", 12.5).pass, true);
  assert.equal(evaluateClaimBound(stats, "==", 11.5).pass, false);
  assert.equal(evaluateClaimBound(stats, "==", 12.0).pass, true);

  // #2 Unit-normalized multi-claim repair across mixed °C and K bounds
  const celsiusClaim: ClaimRecord = {
    id: "c_degc",
    source: { uri: "spec.md", sha256: "h1", mimeType: "text/markdown" },
    anchor: { quote: "T_j <= 125 °C" },
    claim: {
      kind: "bound",
      statement: "T_j <= 125 °C",
      subjectHint: "T_j",
      operator: "<=",
      value: 125,
      unit: "°C",
      confidence: 0.95,
    },
    target: {
      symbolUri: "modelica://buck.mo#Buck.T_j",
      symbolName: "T_j",
      domain: "modelica",
      targetUnit: "K",
    },
    verification: { status: "conflict" },
  };
  const kelvinClaim: ClaimRecord = {
    id: "c_k",
    source: { uri: "spec.md", sha256: "h1", mimeType: "text/markdown" },
    anchor: { quote: "T_j >= 300 K" },
    claim: {
      kind: "bound",
      statement: "T_j >= 300 K",
      subjectHint: "T_j",
      operator: ">=",
      value: 300,
      unit: "K",
      confidence: 0.95,
    },
    target: {
      symbolUri: "modelica://buck.mo#Buck.T_j",
      symbolName: "T_j",
      domain: "modelica",
      targetUnit: "K",
    },
    verification: { status: "pass" },
  };
  const store = upsertClaimRecords(createEmptyClaimStore(), [celsiusClaim, kelvinClaim]);
  const repair = suggestVerifiedClaimRepair(celsiusClaim, store);
  assert.ok(repair);
  assert.equal(repair.unit, "K");
  assert.ok(repair.proposedValue >= 300 && repair.proposedValue <= 398.15);

  const incompatibleStore = upsertClaimRecords(store, [
    {
      ...kelvinClaim,
      id: "c_volt_mismatch",
      claim: { ...kelvinClaim.claim, unit: "V", value: 5 },
    },
  ]);
  assert.equal(suggestVerifiedClaimRepair(celsiusClaim, incompatibleStore), null);

  // #10 Source pruning drops deleted un-overridden claims and marks deleted overridden ones stale
  const unOverridden: ClaimRecord = { ...kelvinClaim, id: "c_prune_me" };
  const overridden: ClaimRecord = {
    ...celsiusClaim,
    id: "c_keep_audit",
    humanOverride: { value: 110, unit: "°C", updatedAt: "2026-12-13T00:00:00Z" },
  };
  const beforePrune = upsertClaimRecords(createEmptyClaimStore(), [unOverridden, overridden]);
  const afterPrune = upsertClaimRecords(beforePrune, [], "2026-12-13T00:05:00Z", {
    pruneMissingForSource: "spec.md",
  });
  assert.equal(afterPrune.claims.length, 1);
  assert.equal(afterPrune.claims[0]?.id, "c_keep_audit");
  assert.equal(afterPrune.claims[0]?.verification.status, "stale");

  // #3 Unaware re-upsert marks humanOverride-mutated claim stale for re-check
  const withNonWaiverOverride = upsertClaimRecords(createEmptyClaimStore(), [
    {
      ...kelvinClaim,
      humanOverride: { value: 350, unit: "K", updatedAt: "2026-12-13T00:00:00Z" },
    },
  ]);
  const unawareReingest = upsertClaimRecords(withNonWaiverOverride, [
    {
      ...kelvinClaim,
      verification: { status: "pass", lastCheckedHash: "h2" },
    },
  ]);
  assert.equal(unawareReingest.claims[0]?.verification.status, "stale");
});
