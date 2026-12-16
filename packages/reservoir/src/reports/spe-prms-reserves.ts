// SPDX-License-Identifier: AGPL-3.0-or-later

import { createHash, generateKeyPairSync, sign, verify } from "node:crypto";
import type { ProbabilisticEconomicsReport, SpePrmsReservesReport } from "../types.js";

function formatNumber(value: number, decimals = 0): string {
  return value.toLocaleString("en-US", {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

function formatUsd(value: number): string {
  const signPrefix = value < 0 ? "-" : "";
  return `${signPrefix}$${formatNumber(Math.abs(value), 0)}`;
}

function formatRf(reservesBbl: number, stoiipBbl: number): string {
  if (stoiipBbl <= 0) return "N/A";
  return `${((reservesBbl / stoiipBbl) * 100).toFixed(2)}%`;
}

/**
 * Generates an auditable SPE-PRMS or SEC 1P / 2P / 3P reserves certification report
 * with SHA-256 canonical digest and Ed25519 cryptographic provenance.
 */
export function generateSpePrmsReservesAudit(input: {
  fieldTitle: string;
  standard?: "SPE-PRMS" | "SEC" | undefined;
  stoiipBbl: number;
  economicsReport: ProbabilisticEconomicsReport;
  modelSourceText: string;
  seed?: number | undefined;
  historyMatchRmse?: number | undefined;
}): SpePrmsReservesReport {
  const standard = input.standard ?? "SPE-PRMS";
  const auditTimestamp = new Date().toISOString();
  const stoiipBbl = Math.max(0, input.stoiipBbl);
  const seed = input.seed ?? 0;
  const historyMatchRmse = input.historyMatchRmse ?? 0;

  // SPE-PRMS / SEC probabilistic mapping: 1P = P90, 2P = P50, 3P = P10
  // Enforce monotonic ordering 1P <= 2P <= 3P.
  const proved1PBbl = Math.max(0, input.economicsReport.p90.recoverableOilBbl);
  const provedPlusProbable2PBbl = Math.max(proved1PBbl, input.economicsReport.p50.recoverableOilBbl);
  const provedProbablePossible3PBbl = Math.max(provedPlusProbable2PBbl, input.economicsReport.p10.recoverableOilBbl);

  const probable2PIncrementalBbl = provedPlusProbable2PBbl - proved1PBbl;
  const possible3PIncrementalBbl = provedProbablePossible3PBbl - provedPlusProbable2PBbl;

  const provedNpvUsd = input.economicsReport.p90.npvUsd;
  const twoPNpvUsd = input.economicsReport.p50.npvUsd;
  const threePNpvUsd = input.economicsReport.p10.npvUsd;

  const canonicalPayload = JSON.stringify({
    fieldTitle: input.fieldTitle,
    historyMatchRmse,
    possible3PIncrementalBbl,
    probable2PIncrementalBbl,
    proved1PBbl,
    provedNpvUsd,
    provedPlusProbable2PBbl,
    provedProbablePossible3PBbl,
    seed,
    standard,
    stoiipBbl,
    threePNpvUsd,
    twoPNpvUsd,
  });

  const modelHashSha256 = createHash("sha256")
    .update(canonicalPayload)
    .update("\n--MODEL-SOURCE--\n")
    .update(input.modelSourceText)
    .digest("hex");

  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const signature = sign(null, Buffer.from(modelHashSha256), privateKey);
  const ed25519SignatureHex = signature.toString("hex");
  const publicKeyPem = publicKey.export({ type: "spki", format: "pem" }).toString();

  const markdownSummary = [
    `# ${input.fieldTitle} — ${standard} Reserves Audit`,
    "",
    `- **Standard:** ${standard}`,
    `- **Audit Timestamp:** ${auditTimestamp}`,
    `- **STOIIP:** ${formatNumber(stoiipBbl, 0)} bbl`,
    `- **Economic Limit Cutoff:** P90 Day ${formatNumber(input.economicsReport.p90.economicLimitDay, 0)} / P50 Day ${formatNumber(input.economicsReport.p50.economicLimitDay, 0)} / P10 Day ${formatNumber(input.economicsReport.p10.economicLimitDay, 0)}`,
    "",
    "## Reserves Classification & Valuation",
    "",
    "| Category | Probabilistic Basis | Recoverable Oil (bbl) | Incremental (bbl) | Recovery Factor | Discounted NPV (USD) |",
    "| :--- | :--- | ---: | ---: | ---: | ---: |",
    `| **1P (Proved)** | P90 | ${formatNumber(proved1PBbl, 0)} | ${formatNumber(proved1PBbl, 0)} | ${formatRf(proved1PBbl, stoiipBbl)} | ${formatUsd(provedNpvUsd)} |`,
    `| **2P (Proved + Probable)** | P50 | ${formatNumber(provedPlusProbable2PBbl, 0)} | ${formatNumber(probable2PIncrementalBbl, 0)} | ${formatRf(provedPlusProbable2PBbl, stoiipBbl)} | ${formatUsd(twoPNpvUsd)} |`,
    `| **3P (Proved + Probable + Possible)** | P10 | ${formatNumber(provedProbablePossible3PBbl, 0)} | ${formatNumber(possible3PIncrementalBbl, 0)} | ${formatRf(provedProbablePossible3PBbl, stoiipBbl)} | ${formatUsd(threePNpvUsd)} |`,
    "",
    "## Cryptographic Provenance",
    "",
    `- **Model & Audit SHA-256:** \`${modelHashSha256}\``,
    `- **UQ Seed:** \`${seed}\``,
    `- **History-Match RMSE:** ${historyMatchRmse.toFixed(4)}`,
    `- **Ed25519 Signature (hex):** \`${ed25519SignatureHex}\``,
    "",
  ].join("\n");

  return {
    fieldTitle: input.fieldTitle,
    standard,
    auditTimestamp,
    stoiipBbl,
    proved1PBbl,
    probable2PIncrementalBbl,
    provedPlusProbable2PBbl,
    possible3PIncrementalBbl,
    provedProbablePossible3PBbl,
    provedNpvUsd,
    twoPNpvUsd,
    threePNpvUsd,
    provenance: {
      modelHashSha256,
      seed,
      historyMatchRmse,
      ed25519SignatureHex,
      publicKeyPem,
    },
    markdownSummary,
  };
}

/**
 * Verifies the Ed25519 signature stored in an SPE-PRMS / SEC reserves report.
 */
export function verifySpePrmsReservesSignature(report: SpePrmsReservesReport): boolean {
  try {
    return verify(
      null,
      Buffer.from(report.provenance.modelHashSha256),
      report.provenance.publicKeyPem,
      Buffer.from(report.provenance.ed25519SignatureHex, "hex"),
    );
  } catch {
    return false;
  }
}
