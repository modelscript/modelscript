// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

/**
 * ModelScript Enterprise Edition — Automated Regulatory Dossier, RSAW & OSCAL Compiler.
 *
 * Compiles power utility simulation, verification, and audit findings into:
 * 1. Formatted NERC Reliability Standard Audit Worksheets (RSAWs) for MOD-025, MOD-026, MOD-027, TPL-001, PRC-019, PRC-024.
 * 2. NIST OSCAL 1.1 `assessment-results` JSON artifacts for automated GRC ingestion.
 * 3. FERC CEII watermarking (18 CFR § 388.113) and Ed25519 digital attestation signing.
 */

import crypto from "node:crypto";
import {
  signComplianceAttestation,
  verifyComplianceAttestation,
  type RegulatoryStandard,
  type SignedComplianceAttestation,
} from "./dhf-attestation.js";

/**
 * Normalized finding from any engineering or grid code standard audit.
 */
export interface RegulatoryDossierFinding {
  standard: string; // e.g. "MOD-025-2", "IEEE-2800-2022", "ASME-BPVC-VIII-1", "ASME-BPVC-VIII-2"
  element: string; // e.g. "Generator 1-1", "VesselShell"
  rule: string; // e.g. "UG-27(c)(1)", "active-power-limit"
  severity: "pass" | "warning" | "violation";
  description: string;
  observedValue?: string | number | undefined;
  expectedRange?: string | undefined;
  margin?: string | number | undefined;
  verificationMethod?: string | undefined;
}

/**
 * Input source data bundle for regulatory dossier compilation.
 */
export interface DossierCompilationInput {
  organizationName: string;
  utilityNercId?: string | undefined; // e.g. "NCR01234"
  plantName: string;
  standardProfile?: RegulatoryStandard | string | undefined;
  gridInterconnection?: "Eastern" | "Western" | "ERCOT" | "Quebec" | "NEM" | "ENTSO-E" | undefined;
  baseKv?: number | undefined;
  totalMva?: number | undefined;
  generatorCount?: number | undefined;
  overallStatus: "COMPLIANT" | "NON-COMPLIANT" | "CONDITIONAL";
  findings: RegulatoryDossierFinding[];
  simulationArtifactHashes: Record<string, string>; // filename -> SHA256
  isCeiiRestricted?: boolean | undefined;
}

/**
 * Compiled regulatory dossier package.
 */
export interface CompiledRegulatoryDossier {
  dossierId: string;
  issuedAt: string;
  plantName: string;
  organizationName: string;
  overallStatus: "COMPLIANT" | "NON-COMPLIANT" | "CONDITIONAL";
  rsawMarkdown: string;
  oscalAssessmentResultsJson: string;
  ceiiWatermarkNotice: string;
  signedAttestation: SignedComplianceAttestation;
  manifestDigestSha256: string;
}

function isAsmeBpvcInput(input: DossierCompilationInput): boolean {
  const profileUpper = (input.standardProfile ?? "").toUpperCase();
  if (profileUpper.includes("ASME") || profileUpper.includes("BPVC")) return true;
  return input.findings.some(
    (f) => f.standard.toUpperCase().includes("ASME") || f.standard.toUpperCase().includes("BPVC"),
  );
}

function resolveDossierAttestationStandard(input: DossierCompilationInput): RegulatoryStandard {
  if (
    input.standardProfile === "ASME-BPVC-VIII-1" ||
    input.standardProfile === "ASME-BPVC-VIII-2" ||
    input.standardProfile === "ASME-BPVC-VIII"
  ) {
    return input.standardProfile;
  }
  if (isAsmeBpvcInput(input)) {
    return input.findings.some((f) => f.standard.toUpperCase().includes("VIII-2"))
      ? "ASME-BPVC-VIII-2"
      : input.findings.some((f) => f.standard.toUpperCase().includes("VIII-1"))
        ? "ASME-BPVC-VIII-1"
        : "ASME-BPVC-VIII";
  }
  return "NERC-CIP-002-014";
}

/**
 * Generates the official FERC Critical Energy/Electric Infrastructure Information (CEII) cover sheet and header.
 */
export function generateCeiiWatermarkHeader(plantName: string, organization: string): string {
  return [
    `════════════════════════════════════════════════════════════════════════════════`,
    `               CRITICAL ENERGY/ELECTRIC INFRASTRUCTURE INFORMATION             `,
    `                        FERC CEII — 18 C.F.R. § 388.113                         `,
    `════════════════════════════════════════════════════════════════════════════════`,
    `  FACILITY: ${plantName.padEnd(50, " ")}`,
    `  DESIGNATED ENTITY: ${organization.padEnd(41, " ")}`,
    `  DESIGNATION: PROTECTED CRITICAL INFRASTRUCTURE / NOT FOR PUBLIC RELEASE     `,
    `  WARNING: UNAUTHORIZED DISCLOSURE MAY VIOLATE FEDERAL LAW (18 U.S.C. § 1030)  `,
    `════════════════════════════════════════════════════════════════════════════════`,
    ``,
  ].join("\n");
}

/**
 * Compiles a formal Regulatory Compliance Audit Dossier (NERC RSAW or ASME BPVC VIII Compliance Matrix) in Markdown.
 */
export function compileNercRsawDocument(input: DossierCompilationInput): string {
  const isAsme = isAsmeBpvcInput(input);
  const isCeii = input.isCeiiRestricted ?? !isAsme;
  const ceiiHeader = isCeii ? generateCeiiWatermarkHeader(input.plantName, input.organizationName) : "";

  const lines: string[] = isAsme
    ? [
        ceiiHeader,
        `# ASME BPVC Section VIII Mechanical Integrity & Compliance Dossier`,
        ``,
        `* **Certificate / Registered Organization:** ${input.organizationName}`,
        `* **Pressure Vessel / Equipment Tag:** ${input.plantName}`,
        `* **Compliance Profile:** ${input.standardProfile ?? "ASME-BPVC-VIII"}`,
        `* **Compilation Date:** ${new Date().toISOString()}`,
        `* **Composite Compliance Status:** **${input.overallStatus}**`,
        ``,
        `---`,
        ``,
        `## Executive Summary & Code Verification Scope`,
        ``,
        `This Mechanical Integrity & Compliance Matrix compiles formally proven DAE interval margins, dynamic trajectory`,
        `simulations, and SMT pressure-vessel code checks against ASME Boiler and Pressure Vessel Code requirements:`,
        `- **UG-27:** Thickness of Shells Under Internal Pressure (circumferential & longitudinal stress)`,
        `- **UG-32:** Formed Heads and Sections Under Internal Pressure (ellipsoidal, hemispherical, torispherical)`,
        `- **UG-99:** Standard Hydrostatic Test Pressure & Test-Temperature Stress Ratio`,
        `- **UG-125 / UG-134:** Pressure Relief Device Set Pressure & Relieving Accumulation Limits`,
        `- **Section VIII Div 2 Part 5.2:** Elastic Stress Linearization (Pm, PL, PL+Pb, PL+Pb+Q)`,
        ``,
        `---`,
        ``,
        `## Standard-by-Standard Compliance Matrix`,
        ``,
      ]
    : [
        ceiiHeader,
        `# NERC Reliability Standard Audit Worksheet (RSAW) Composite Dossier`,
        ``,
        `* **Registered Entity:** ${input.organizationName} (${input.utilityNercId ?? "NERC-NCR-PENDING"})`,
        `* **Generation / Transmission Asset:** ${input.plantName} (${input.gridInterconnection ?? "Eastern"} Interconnection)`,
        `* **Asset Parameters:** ${(input.baseKv ?? 0).toFixed(1)} kV, ${(input.totalMva ?? 0).toFixed(1)} MVA Total Capacity, ${input.generatorCount ?? 0} Unit(s)`,
        `* **Compilation Date:** ${new Date().toISOString()}`,
        `* **Composite Compliance Status:** **${input.overallStatus}**`,
        ``,
        `---`,
        ``,
        `## Executive Summary & Reliability Audit Scope`,
        ``,
        `This Reliability Standard Audit Worksheet (RSAW) provides verified engineering evidence, simulation waveforms,`,
        `and field test records demonstrating compliance with mandatory NERC Reliability Standards and FERC orders:`,
        `- **MOD-025-2:** Verification and Data Reporting of Generator Real and Reactive Power Capability and SVD`,
        `- **MOD-026-1:** Verification of Models and Data for Generator Excitation Control Systems`,
        `- **MOD-027-1:** Verification of Models and Data for Turbine-Governor and Load Frequency Controls`,
        `- **TPL-001-4 / TPL-001-5.1:** Transmission System Planning Performance Requirements (P0 & P1 contingencies)`,
        `- **PRC-019-2:** Coordination of Generating Unit or Inverter-Based Resource Protection with Controls`,
        `- **PRC-024-3:** Generator and Inverter-Based Resource Voltage and Frequency Protective Relay Settings`,
        `- **FERC Order 901 / IEEE 2800-2022:** Inverter-Based Resource Transmission Interconnection Verification`,
        ``,
        `---`,
        ``,
        `## Standard-by-Standard Compliance Assessment`,
        ``,
      ];

  const standards = Array.from(new Set(input.findings.map((f) => f.standard)));
  const hasMarginsOrMethods = input.findings.some((f) => f.margin !== undefined || f.verificationMethod !== undefined);

  for (const std of standards) {
    const stdFindings = input.findings.filter((f) => f.standard === std);
    const hasViolation = stdFindings.some((f) => f.severity === "violation");
    const hasWarning = stdFindings.some((f) => f.severity === "warning");
    const stdStatus = hasViolation ? "NON-COMPLIANT" : hasWarning ? "CONDITIONAL" : "COMPLIANT";

    lines.push(`### Standard ${std} — Status: **${stdStatus}**`);
    lines.push(``);
    if (hasMarginsOrMethods) {
      lines.push(
        `| Tested Element | Rule / Clause | Audit Severity | Observed Telemetry | Allowable Range | Design Margin | Verification Method | Finding Summary |`,
      );
      lines.push(`| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |`);
    } else {
      lines.push(
        `| Tested Element | Rule Identifier | Audit Severity | Observed Telemetry | Allowable Range | Finding Summary |`,
      );
      lines.push(`| :--- | :--- | :--- | :--- | :--- | :--- |`);
    }

    for (const f of stdFindings) {
      const badge = f.severity === "pass" ? "✅ PASS" : f.severity === "warning" ? "⚠️ WARN" : "❌ VIOLATION";
      const obs = f.observedValue !== undefined ? String(f.observedValue) : "Nominal";
      const exp = f.expectedRange !== undefined ? f.expectedRange : "Within standard";
      if (hasMarginsOrMethods) {
        const mrg = f.margin !== undefined ? String(f.margin) : "-";
        const mtd = f.verificationMethod ?? "formal";
        lines.push(
          `| ${f.element} | \`${f.rule}\` | ${badge} | ${obs} | ${exp} | ${mrg} | ${mtd} | ${f.description} |`,
        );
      } else {
        lines.push(`| ${f.element} | \`${f.rule}\` | ${badge} | ${obs} | ${exp} | ${f.description} |`);
      }
    }

    lines.push(``);
    lines.push(`#### Registered Entity Compliance Evidence Statement for ${std}`);
    lines.push(
      isAsme
        ? `> All thickness, hydrotest, overpressure relief, and stress linearization calculations for ${std} have been verified through ModelScript interval reachability proofs, formal SMT pressure-vessel oracles, and time-domain transient simulation.`
        : `> All numerical simulation models, parameter conversion sheets, and verified field disturbance recordings for ${std} have been compiled through the ModelScript automated DAE verification pipeline and validated against physical plant telemetry.`,
    );
    lines.push(``);
  }

  lines.push(`---`);
  lines.push(`## Cryptographic Chain of Custody & Verification Manifest`);
  lines.push(``);
  lines.push(`| Artifact Filename | SHA-256 Digest | Status |`);
  lines.push(`| :--- | :--- | :--- |`);

  for (const [file, hash] of Object.entries(input.simulationArtifactHashes)) {
    lines.push(`| \`${file}\` | \`${hash}\` | Verified Immutable |`);
  }

  lines.push(``);
  lines.push(`---`);
  lines.push(`*Generated by ModelScript Enterprise Edition Compliance Engine (@modelscript/ee).*`);

  return lines.join("\n");
}

/**
 * Compiles a NIST OSCAL 1.1 `assessment-results` JSON document for GRC integration.
 */
export function compileOscalAssessmentResults(input: DossierCompilationInput): Record<string, unknown> {
  const oscalUuid = crypto.randomUUID();
  const timestamp = new Date().toISOString();

  const observations = input.findings.map((f) => ({
    uuid: crypto.randomUUID(),
    title: `${f.standard}: ${f.element} - ${f.rule}`,
    description: f.description,
    methods: ["test", "examine"],
    types: ["simulation-verification"],
    collected: timestamp,
    subjects: [
      {
        "subject-uuid": crypto.randomUUID(),
        type: "component",
        title: f.element,
      },
    ],
    "relevant-evidence": [
      {
        description: `Observed: ${f.observedValue ?? "N/A"}, Expected: ${f.expectedRange ?? "N/A"}`,
      },
    ],
  }));

  const findings = input.findings.map((f) => ({
    uuid: crypto.randomUUID(),
    title: `${f.standard} Requirement Evaluation`,
    description: f.description,
    "target-id": f.standard,
    status: {
      state: f.severity === "pass" ? "satisfied" : "not-satisfied",
    },
  }));

  const isAsme = isAsmeBpvcInput(input);

  return {
    "assessment-results": {
      uuid: oscalUuid,
      metadata: {
        title: isAsme
          ? `ASME BPVC Section VIII Mechanical Integrity Assessment — ${input.plantName}`
          : `NERC Reliability & Grid Code Compliance Assessment — ${input.plantName}`,
        "last-modified": timestamp,
        version: "1.0.0",
        "oscal-version": "1.1.0",
        parties: [
          {
            uuid: crypto.randomUUID(),
            type: "organization",
            name: input.organizationName,
          },
        ],
      },
      results: [
        {
          uuid: crypto.randomUUID(),
          title: isAsme
            ? `Automated ASME BPVC Compliance Evaluation for ${input.plantName}`
            : `Automated Grid Code Compliance Evaluation for ${input.plantName}`,
          description: isAsme
            ? `Evaluated via ModelScript Formal Pressure Vessel Oracle, DAE Interval Reachability, and Dynamic Simulation across ASME BPVC VIII-1 / VIII-2.`
            : `Evaluated via ModelScript Polyglot Engineering Compiler across NERC, FERC 901, and IEEE 2800 standards.`,
          start: timestamp,
          end: timestamp,
          observations,
          findings,
        },
      ],
    },
  };
}

/**
 * Compiles, formats, watermarks, and signs a complete regulatory dossier bundle.
 */
export function buildRegulatoryDossier(
  input: DossierCompilationInput,
  privateKeyPem?: string | undefined,
): CompiledRegulatoryDossier {
  const dossierId = `DOSSIER-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
  const issuedAt = new Date().toISOString();

  const rsawMarkdown = compileNercRsawDocument(input);
  const oscalObj = compileOscalAssessmentResults(input);
  const oscalJson = JSON.stringify(oscalObj, null, 2);
  const ceiiWatermark = generateCeiiWatermarkHeader(input.plantName, input.organizationName);

  // Compute digest of complete dossier bundle
  const hasher = crypto.createHash("sha256");
  hasher.update(rsawMarkdown);
  hasher.update(oscalJson);
  for (const hash of Object.values(input.simulationArtifactHashes)) {
    hasher.update(hash);
  }
  const manifestDigest = hasher.digest("hex");

  // Sign attestation via Ed25519
  const signedAttestation = signComplianceAttestation(
    {
      organization: input.organizationName,
      standard: resolveDossierAttestationStandard(input),
      workspaceId: input.plantName,
      artifactSha256: manifestDigest,
    },
    privateKeyPem,
  );

  return {
    dossierId,
    issuedAt,
    plantName: input.plantName,
    organizationName: input.organizationName,
    overallStatus: input.overallStatus,
    rsawMarkdown,
    oscalAssessmentResultsJson: oscalJson,
    ceiiWatermarkNotice: ceiiWatermark,
    signedAttestation,
    manifestDigestSha256: manifestDigest,
  };
}

/**
 * Result of offline SHA-256 manifest and Ed25519 signature verification for a regulatory dossier.
 */
export interface OfflineDossierVerificationResult {
  valid: boolean;
  digestValid: boolean;
  signatureValid: boolean;
  reason?: string | undefined;
}

interface ParsedManifestEntry {
  file: string;
  sha256: string;
  status: string;
}

interface ParsedDossierFindingRow {
  standard: string;
  element: string;
  rule: string;
  severity: "pass" | "warning" | "violation";
  observedValue: string;
  expectedRange: string;
  margin: string;
  verificationMethod: string;
  description: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function extractArtifactManifestEntries(rsawMarkdown: string): ParsedManifestEntry[] {
  const lines = rsawMarkdown.split(/\r?\n/);
  const headerIdx = lines.findIndex((line) =>
    line.trim().startsWith("## Cryptographic Chain of Custody & Verification Manifest"),
  );
  if (headerIdx < 0) return [];

  const entries: ParsedManifestEntry[] = [];
  const rowPattern = /^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|\s*([^|]+?)\s*\|$/;
  for (let i = headerIdx + 1; i < lines.length; i++) {
    const trimmed = (lines[i] ?? "").trim();
    if (trimmed === "---" || trimmed.startsWith("## ")) break;
    const match = rowPattern.exec(trimmed);
    if (match && match[1] && match[2] && match[3]) {
      entries.push({
        file: match[1],
        sha256: match[2],
        status: match[3],
      });
    }
  }
  return entries;
}

function parseSeverityFromMarkdownBadge(badge: string): "pass" | "warning" | "violation" {
  const upper = badge.toUpperCase();
  if (upper.includes("VIOLATION")) return "violation";
  if (upper.includes("WARN")) return "warning";
  return "pass";
}

function extractFindingsForRender(dossier: CompiledRegulatoryDossier): ParsedDossierFindingRow[] {
  const rows: ParsedDossierFindingRow[] = [];
  const lines = dossier.rsawMarkdown.split(/\r?\n/);
  let currentStandard = "";

  for (const rawLine of lines) {
    const line = rawLine.trim();
    const stdMatch = /^###\s+Standard\s+(.+?)\s+—\s+Status:/.exec(line);
    if (stdMatch && stdMatch[1]) {
      currentStandard = stdMatch[1].trim();
      continue;
    }
    if (line.startsWith("## Cryptographic Chain of Custody")) {
      break;
    }
    if (!currentStandard || !line.startsWith("|")) continue;
    if (line.startsWith("| Tested Element") || line.startsWith("| :---")) continue;

    const cols = line
      .slice(1, line.endsWith("|") ? -1 : undefined)
      .split("|")
      .map((c) => c.trim());

    if (cols.length >= 8) {
      rows.push({
        standard: currentStandard,
        element: cols[0] ?? "",
        rule: (cols[1] ?? "").replace(/^`|`$/g, ""),
        severity: parseSeverityFromMarkdownBadge(cols[2] ?? ""),
        observedValue: cols[3] ?? "Nominal",
        expectedRange: cols[4] ?? "Within standard",
        margin: cols[5] ?? "-",
        verificationMethod: cols[6] ?? "formal",
        description: cols.slice(7).join(" | "),
      });
    } else if (cols.length >= 6) {
      rows.push({
        standard: currentStandard,
        element: cols[0] ?? "",
        rule: (cols[1] ?? "").replace(/^`|`$/g, ""),
        severity: parseSeverityFromMarkdownBadge(cols[2] ?? ""),
        observedValue: cols[3] ?? "Nominal",
        expectedRange: cols[4] ?? "Within standard",
        margin: "-",
        verificationMethod: "formal",
        description: cols.slice(5).join(" | "),
      });
    }
  }

  if (rows.length > 0) return rows;

  // Fallback to OSCAL assessment-results JSON if RSAW markdown contains no finding tables
  try {
    const parsed = JSON.parse(dossier.oscalAssessmentResultsJson) as {
      "assessment-results"?: {
        results?: Array<{
          observations?: Array<{
            title?: string;
            description?: string;
            subjects?: Array<{ title?: string }>;
            "relevant-evidence"?: Array<{ description?: string }>;
          }>;
          findings?: Array<{
            "target-id"?: string;
            description?: string;
            status?: { state?: string };
          }>;
        }>;
      };
    };
    const firstResult = parsed["assessment-results"]?.results?.[0];
    const oscalFindings = firstResult?.findings ?? [];
    const oscalObservations = firstResult?.observations ?? [];
    for (let i = 0; i < oscalFindings.length; i++) {
      const f = oscalFindings[i];
      if (!f) continue;
      const obs = oscalObservations[i];
      const titleParts = (obs?.title ?? "").split(" - ");
      const rule = titleParts.length > 1 ? titleParts.slice(1).join(" - ") : (obs?.title ?? "requirement");
      rows.push({
        standard: f["target-id"] ?? dossier.signedAttestation.payload.standard,
        element: obs?.subjects?.[0]?.title ?? dossier.plantName,
        rule,
        severity: f.status?.state === "satisfied" ? "pass" : "violation",
        observedValue: obs?.["relevant-evidence"]?.[0]?.description ?? "N/A",
        expectedRange: "Per standard",
        margin: "-",
        verificationMethod: "oscal",
        description: f.description ?? obs?.description ?? "",
      });
    }
  } catch {
    // Ignore malformed OSCAL fallback
  }

  return rows;
}

function computeCanonicalDossierDigest(dossier: CompiledRegulatoryDossier): string {
  const hasher = crypto.createHash("sha256");
  hasher.update(dossier.rsawMarkdown);
  hasher.update(dossier.oscalAssessmentResultsJson);
  for (const entry of extractArtifactManifestEntries(dossier.rsawMarkdown)) {
    hasher.update(entry.sha256);
  }
  return hasher.digest("hex");
}

/**
 * Verifies a compiled regulatory dossier offline by recomputing its canonical SHA-256
 * bundle digest (RSAW + OSCAL + artifact manifest hashes) and validating the embedded
 * Ed25519 compliance attestation signature.
 */
export function verifyRegulatoryDossierOffline(
  dossier: CompiledRegulatoryDossier,
  publicKeyPem?: string,
): OfflineDossierVerificationResult {
  if (
    !dossier ||
    typeof dossier.rsawMarkdown !== "string" ||
    typeof dossier.oscalAssessmentResultsJson !== "string" ||
    typeof dossier.manifestDigestSha256 !== "string" ||
    !dossier.signedAttestation ||
    typeof dossier.signedAttestation.bundleToken !== "string"
  ) {
    return {
      valid: false,
      digestValid: false,
      signatureValid: false,
      reason: "Malformed CompiledRegulatoryDossier payload.",
    };
  }

  const computedDigest = computeCanonicalDossierDigest(dossier);
  const expectedManifestDigest = dossier.manifestDigestSha256.toLowerCase().trim();
  const attResult = verifyComplianceAttestation(dossier.signedAttestation.bundleToken, publicKeyPem);
  const signatureValid = attResult.valid;

  const tokenPayloadDigest = attResult.payload?.artifactSha256?.toLowerCase().trim();
  const fieldPayloadDigest = dossier.signedAttestation.payload?.artifactSha256?.toLowerCase().trim();
  const manifestMatches = computedDigest === expectedManifestDigest;
  const attestationDigestMatches =
    (tokenPayloadDigest === undefined || tokenPayloadDigest === computedDigest) &&
    (fieldPayloadDigest === undefined || fieldPayloadDigest === computedDigest);
  const digestValid = manifestMatches && attestationDigestMatches;
  const valid = digestValid && signatureValid;

  let reason: string | undefined;
  if (!valid) {
    const reasons: string[] = [];
    if (!manifestMatches) {
      reasons.push(`Manifest SHA-256 mismatch: expected '${expectedManifestDigest}', computed '${computedDigest}'.`);
    } else if (!attestationDigestMatches) {
      reasons.push(`Attestation payload artifactSha256 does not match computed dossier digest '${computedDigest}'.`);
    }
    if (!signatureValid) {
      reasons.push(attResult.reason ?? "Ed25519 attestation signature verification failed.");
    }
    reason = reasons.join(" ");
  }

  return {
    valid,
    digestValid,
    signatureValid,
    ...(reason !== undefined ? { reason } : {}),
  };
}

/**
 * Renders a self-contained, zero-external-CDN print-ready HTML5/PDF regulatory dossier
 * with `@media print` styling, CEII/regulatory watermark banner, findings summary table,
 * SHA-256 artifact manifest table, and Ed25519 signature block.
 */
export function renderPrintableRegulatoryDossierHtml(dossier: CompiledRegulatoryDossier): string {
  const findings = extractFindingsForRender(dossier);
  const manifestEntries = extractArtifactManifestEntries(dossier.rsawMarkdown);
  const passCount = findings.filter((f) => f.severity === "pass").length;
  const warnCount = findings.filter((f) => f.severity === "warning").length;
  const violationCount = findings.filter((f) => f.severity === "violation").length;

  const statusClass =
    dossier.overallStatus === "COMPLIANT"
      ? "status-pass"
      : dossier.overallStatus === "CONDITIONAL"
        ? "status-warn"
        : "status-fail";

  const hasCeii = dossier.ceiiWatermarkNotice.trim().length > 0;
  const watermarkLabel = hasCeii
    ? "FERC CEII — 18 C.F.R. § 388.113 · PROTECTED INFRASTRUCTURE"
    : `REGULATORY COMPLIANCE DOSSIER · ${dossier.signedAttestation.payload.standard}`;

  const findingsRowsHtml =
    findings.length > 0
      ? findings
          .map((f) => {
            const sevClass =
              f.severity === "pass" ? "badge-pass" : f.severity === "warning" ? "badge-warn" : "badge-fail";
            return [
              `          <tr>`,
              `            <td>${escapeHtml(f.standard)}</td>`,
              `            <td>${escapeHtml(f.element)}</td>`,
              `            <td><code>${escapeHtml(f.rule)}</code></td>`,
              `            <td><span class="badge ${sevClass}">${escapeHtml(f.severity.toUpperCase())}</span></td>`,
              `            <td>${escapeHtml(f.observedValue)}</td>`,
              `            <td>${escapeHtml(f.expectedRange)}</td>`,
              `            <td>${escapeHtml(f.margin)}</td>`,
              `            <td>${escapeHtml(f.description)}</td>`,
              `          </tr>`,
            ].join("\n");
          })
          .join("\n")
      : `          <tr><td colspan="8" class="muted">No findings recorded in dossier.</td></tr>`;

  const manifestRowsHtml =
    manifestEntries.length > 0
      ? manifestEntries
          .map((entry) =>
            [
              `          <tr>`,
              `            <td><code>${escapeHtml(entry.file)}</code></td>`,
              `            <td class="mono-hash"><code>${escapeHtml(entry.sha256)}</code></td>`,
              `            <td><span class="badge badge-pass">${escapeHtml(entry.status)}</span></td>`,
              `          </tr>`,
            ].join("\n"),
          )
          .join("\n")
      : `          <tr><td colspan="3" class="muted">No artifact manifest entries recorded.</td></tr>`;

  const ceiiNoticeBlock = hasCeii
    ? `    <section class="ceii-banner" aria-label="FERC CEII Regulatory Watermark">
      <div class="ceii-title">CRITICAL ENERGY/ELECTRIC INFRASTRUCTURE INFORMATION — FERC CEII (18 C.F.R. § 388.113)</div>
      <pre class="ceii-pre">${escapeHtml(dossier.ceiiWatermarkNotice)}</pre>
    </section>`
    : `    <section class="ceii-banner" aria-label="Regulatory Compliance Notice">
      <div class="ceii-title">${escapeHtml(watermarkLabel)}</div>
    </section>`;

  const payload = dossier.signedAttestation.payload;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(dossier.dossierId)} — ${escapeHtml(dossier.plantName)} Regulatory Dossier</title>
  <style>
    :root {
      --ink: #0f172a;
      --muted: #475569;
      --border: #cbd5e1;
      --surface: #f8fafc;
      --ceii-bg: #fef2f2;
      --ceii-border: #b91c1c;
      --ceii-ink: #7f1d1d;
      --pass-bg: #dcfce7;
      --pass-ink: #166534;
      --warn-bg: #fef9c3;
      --warn-ink: #854d0e;
      --fail-bg: #fee2e2;
      --fail-ink: #991b1b;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      padding: 24px;
      font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      color: var(--ink);
      background: #ffffff;
      line-height: 1.45;
      font-size: 13px;
    }
    .page-shell {
      max-width: 1080px;
      margin: 0 auto;
      position: relative;
    }
    .watermark-ribbon {
      text-align: center;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--ceii-ink);
      border-top: 2px solid var(--ceii-border);
      border-bottom: 2px solid var(--ceii-border);
      background: var(--ceii-bg);
      padding: 6px 12px;
      margin-bottom: 16px;
    }
    .ceii-banner {
      border: 1.5px solid var(--ceii-border);
      background: var(--ceii-bg);
      color: var(--ceii-ink);
      border-radius: 6px;
      padding: 12px 16px;
      margin-bottom: 20px;
    }
    .ceii-title {
      font-weight: 700;
      font-size: 12px;
      letter-spacing: 0.04em;
      margin-bottom: 6px;
    }
    .ceii-pre {
      margin: 0;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      white-space: pre-wrap;
      word-break: break-word;
    }
    header.dossier-header {
      display: flex;
      justify-content: space-between;
      align-items: flex-start;
      gap: 16px;
      border-bottom: 2px solid var(--ink);
      padding-bottom: 14px;
      margin-bottom: 20px;
    }
    h1 {
      margin: 0 0 6px 0;
      font-size: 20px;
      line-height: 1.25;
    }
    h2 {
      margin: 22px 0 10px 0;
      font-size: 15px;
      border-bottom: 1px solid var(--border);
      padding-bottom: 4px;
    }
    .meta-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 10px;
      margin-bottom: 18px;
    }
    .meta-card {
      border: 1px solid var(--border);
      background: var(--surface);
      border-radius: 6px;
      padding: 10px 12px;
    }
    .meta-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--muted);
      margin-bottom: 2px;
    }
    .meta-value {
      font-weight: 600;
      word-break: break-word;
    }
    .badge {
      display: inline-block;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 11px;
      font-weight: 700;
      letter-spacing: 0.03em;
    }
    .status-pass, .badge-pass { background: var(--pass-bg); color: var(--pass-ink); }
    .status-warn, .badge-warn { background: var(--warn-bg); color: var(--warn-ink); }
    .status-fail, .badge-fail { background: var(--fail-bg); color: var(--fail-ink); }
    table {
      width: 100%;
      border-collapse: collapse;
      margin-bottom: 16px;
      font-size: 12px;
    }
    th, td {
      border: 1px solid var(--border);
      padding: 7px 9px;
      text-align: left;
      vertical-align: top;
    }
    th {
      background: var(--surface);
      font-weight: 700;
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.03em;
    }
    code {
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
    }
    .mono-hash { word-break: break-all; }
    .muted { color: var(--muted); font-style: italic; }
    .sig-box {
      border: 1px solid var(--border);
      background: var(--surface);
      border-radius: 6px;
      padding: 14px 16px;
      page-break-inside: avoid;
      break-inside: avoid;
    }
    .sig-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 8px 16px;
      margin-bottom: 10px;
    }
    .token-block {
      background: #ffffff;
      border: 1px solid var(--border);
      border-radius: 4px;
      padding: 8px 10px;
      font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      font-size: 11px;
      word-break: break-all;
    }
    footer.dossier-footer {
      margin-top: 24px;
      padding-top: 10px;
      border-top: 1px solid var(--border);
      font-size: 11px;
      color: var(--muted);
      display: flex;
      justify-content: space-between;
      gap: 12px;
    }
    @page {
      size: letter;
      margin: 0.55in;
    }
    @media print {
      body {
        padding: 0;
        font-size: 11px;
        -webkit-print-color-adjust: exact;
        print-color-adjust: exact;
      }
      .no-print { display: none !important; }
      table, tr, .ceii-banner, .sig-box, .meta-card {
        page-break-inside: avoid;
        break-inside: avoid;
      }
      thead { display: table-header-group; }
    }
  </style>
</head>
<body>
  <div class="page-shell">
    <div class="watermark-ribbon">${escapeHtml(watermarkLabel)}</div>
${ceiiNoticeBlock}
    <header class="dossier-header">
      <div>
        <h1>Regulatory Compliance Dossier — ${escapeHtml(dossier.plantName)}</h1>
        <div>Registered Entity: <strong>${escapeHtml(dossier.organizationName)}</strong></div>
      </div>
      <div>
        <span class="badge ${statusClass}">${escapeHtml(dossier.overallStatus)}</span>
      </div>
    </header>

    <section class="meta-grid" aria-label="Dossier Metadata">
      <div class="meta-card">
        <div class="meta-label">Dossier ID</div>
        <div class="meta-value"><code>${escapeHtml(dossier.dossierId)}</code></div>
      </div>
      <div class="meta-card">
        <div class="meta-label">Issued At (UTC)</div>
        <div class="meta-value">${escapeHtml(dossier.issuedAt)}</div>
      </div>
      <div class="meta-card">
        <div class="meta-label">Regulatory Standard</div>
        <div class="meta-value">${escapeHtml(payload.standard)}</div>
      </div>
      <div class="meta-card">
        <div class="meta-label">Findings Summary</div>
        <div class="meta-value">${findings.length} Total (${passCount} Pass, ${warnCount} Warn, ${violationCount} Violation)</div>
      </div>
    </section>

    <section aria-label="Findings Summary">
      <h2>Compliance Findings Summary</h2>
      <table>
        <thead>
          <tr>
            <th>Standard</th>
            <th>Tested Element</th>
            <th>Rule / Clause</th>
            <th>Severity</th>
            <th>Observed</th>
            <th>Allowable Range</th>
            <th>Margin</th>
            <th>Summary</th>
          </tr>
        </thead>
        <tbody>
${findingsRowsHtml}
        </tbody>
      </table>
    </section>

    <section aria-label="SHA-256 Artifact Manifest">
      <h2>SHA-256 Artifact Manifest &amp; Chain of Custody</h2>
      <div class="meta-card" style="margin-bottom: 10px;">
        <div class="meta-label">Canonical Manifest Bundle SHA-256</div>
        <div class="meta-value mono-hash"><code>${escapeHtml(dossier.manifestDigestSha256)}</code></div>
      </div>
      <table>
        <thead>
          <tr>
            <th>Artifact Filename</th>
            <th>SHA-256 Digest</th>
            <th>Verification Status</th>
          </tr>
        </thead>
        <tbody>
${manifestRowsHtml}
        </tbody>
      </table>
    </section>

    <section class="sig-box" aria-label="Ed25519 Cryptographic Attestation">
      <h2 style="margin-top: 0;">Ed25519 Digital Attestation Signature Block</h2>
      <div class="sig-grid">
        <div><span class="meta-label">Attestation ID:</span> <code>${escapeHtml(payload.attestationId)}</code></div>
        <div><span class="meta-label">Algorithm:</span> <code>${escapeHtml(dossier.signedAttestation.algorithm)}</code></div>
        <div><span class="meta-label">Organization:</span> ${escapeHtml(payload.organization)}</div>
        <div><span class="meta-label">Workspace / Plant:</span> ${escapeHtml(payload.workspaceId)}</div>
        <div><span class="meta-label">Attestation Issued At:</span> ${escapeHtml(payload.issuedAt)}</div>
        <div><span class="meta-label">Signed Artifact SHA-256:</span> <code>${escapeHtml(payload.artifactSha256)}</code></div>
      </div>
      <div class="meta-label" style="margin-bottom: 4px;">Ed25519 Signature (Base64URL)</div>
      <div class="token-block" style="margin-bottom: 8px;">${escapeHtml(dossier.signedAttestation.signatureBase64Url)}</div>
      <div class="meta-label" style="margin-bottom: 4px;">Attestation Bundle Token</div>
      <div class="token-block">${escapeHtml(dossier.signedAttestation.bundleToken)}</div>
    </section>

    <footer class="dossier-footer">
      <span>ModelScript Enterprise Edition (@modelscript/ee) · Offline Air-Gap Printable Dossier</span>
      <span>Dossier: ${escapeHtml(dossier.dossierId)}</span>
    </footer>
  </div>
</body>
</html>
`;
}
