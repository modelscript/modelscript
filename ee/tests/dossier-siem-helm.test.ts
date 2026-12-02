// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  buildRegulatoryDossier,
  exportSiemAuditBatch,
  formatSiemAuditRecord,
  renderPrintableRegulatoryDossierHtml,
  verifyRegulatoryDossierOffline,
  type DossierCompilationInput,
  type SiemAuditEvent,
} from "../src/index.js";

const CURRENT_DIR = import.meta.dirname ?? path.dirname(fileURLToPath(import.meta.url));
const HELM_CHART_DIR = path.resolve(CURRENT_DIR, "../deploy/helm/modelscript-appliance");

describe("Printable Regulatory Dossier, Offline Verification, SIEM Exporter & Appliance Helm Chart", () => {
  const baseInput: DossierCompilationInput = {
    organizationName: "Pacific Grid Reliability Corp",
    utilityNercId: "NCR05555",
    plantName: "MOJAVE_BESS_250MW",
    gridInterconnection: "Western",
    baseKv: 230,
    totalMva: 250,
    generatorCount: 4,
    overallStatus: "COMPLIANT",
    findings: [
      {
        standard: "MOD-025-2",
        element: "Inverter-Bank-A",
        rule: "active-power-limit",
        severity: "pass",
        description: "Active power capability matches registered telemetry.",
        observedValue: "250.0 MW",
        expectedRange: "250.0 MW",
        margin: "0.0 MW",
        verificationMethod: "simulation",
      },
      {
        standard: "PRC-024-3",
        element: "POI-Relay-1",
        rule: "voltage-ride-through",
        severity: "warning",
        description: "Near upper knee of LVRT envelope at 0.85 pu.",
        observedValue: "0.85 pu",
        expectedRange: ">= 0.80 pu",
        margin: "+0.05 pu",
        verificationMethod: "formal-interval",
      },
    ],
    simulationArtifactHashes: {
      "MOJAVE_BESS.raw": "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
      "MOJAVE_BESS.dyr": "ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb",
    },
    isCeiiRestricted: true,
  };

  it("renders zero-CDN print-ready HTML with @media print, CEII banner, tables, Ed25519 signature, and strict XSS escaping", () => {
    const dossier = buildRegulatoryDossier(baseInput);
    const html = renderPrintableRegulatoryDossierHtml(dossier);

    assert.ok(html.startsWith("<!DOCTYPE html>"));
    assert.ok(html.includes("@media print"));
    assert.ok(html.includes("FERC CEII"));
    assert.ok(html.includes("18 C.F.R. § 388.113"));
    assert.ok(html.includes("MOJAVE_BESS_250MW"));
    assert.ok(html.includes("Pacific Grid Reliability Corp"));
    assert.ok(html.includes("MOD-025-2"));
    assert.ok(html.includes("PRC-024-3"));
    assert.ok(html.includes("MOJAVE_BESS.raw"));
    assert.ok(html.includes(dossier.manifestDigestSha256));
    assert.ok(html.includes(dossier.signedAttestation.signatureBase64Url));
    assert.ok(html.includes(dossier.signedAttestation.bundleToken));

    // Zero external CDN or http(s) asset references
    assert.ok(!/https?:\/\//i.test(html), "Printable HTML must not contain external http:// or https:// URLs");
    assert.ok(!/<script\b/i.test(html), "Printable HTML must not contain <script> tags");
    assert.ok(!/<link\b[^>]+href=/i.test(html), "Printable HTML must not reference external stylesheets");

    // XSS injection escaping
    const xssInput: DossierCompilationInput = {
      ...baseInput,
      organizationName: `Evil <script>alert("xss")</script> Corp`,
      plantName: `Plant"><img src=x onerror=alert(1)>`,
      findings: [
        {
          standard: "MOD-025-2",
          element: `<svg onload=alert(1)>`,
          rule: `rule' onclick='alert(2)`,
          severity: "violation",
          description: `Bad <script>fetch('evil')</script> finding`,
        },
      ],
      simulationArtifactHashes: {
        [`<img src=x onerror=alert(3)>.raw`]: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      },
    };
    const xssDossier = buildRegulatoryDossier(xssInput);
    const xssHtml = renderPrintableRegulatoryDossierHtml(xssDossier);

    assert.ok(!xssHtml.includes("<script>"));
    assert.ok(!xssHtml.includes("<img "));
    assert.ok(!xssHtml.includes("<svg "));
    assert.ok(xssHtml.includes("&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;"));
    assert.ok(xssHtml.includes("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;"));
    assert.ok(xssHtml.includes("&lt;svg onload=alert(1)&gt;"));
  });

  it("verifies compiled regulatory dossiers offline and detects digest, RSAW, OSCAL, and signature tampering", () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
    const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
    const privPem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();

    const dossier = buildRegulatoryDossier(baseInput, privPem);

    const validRes = verifyRegulatoryDossierOffline(dossier, pubPem);
    assert.strictEqual(validRes.valid, true);
    assert.strictEqual(validRes.digestValid, true);
    assert.strictEqual(validRes.signatureValid, true);

    // Tamper RSAW markdown
    const tamperedRsaw = {
      ...dossier,
      rsawMarkdown: dossier.rsawMarkdown.replace("250.0 MW", "999.0 MW"),
    };
    const resRsaw = verifyRegulatoryDossierOffline(tamperedRsaw, pubPem);
    assert.strictEqual(resRsaw.valid, false);
    assert.strictEqual(resRsaw.digestValid, false);

    // Tamper OSCAL JSON
    const tamperedOscal = {
      ...dossier,
      oscalAssessmentResultsJson: dossier.oscalAssessmentResultsJson.replace("MOD-025-2", "MOD-999-9"),
    };
    const resOscal = verifyRegulatoryDossierOffline(tamperedOscal, pubPem);
    assert.strictEqual(resOscal.valid, false);
    assert.strictEqual(resOscal.digestValid, false);

    // Tamper manifestDigestSha256
    const tamperedManifest = {
      ...dossier,
      manifestDigestSha256: "0".repeat(64),
    };
    const resManifest = verifyRegulatoryDossierOffline(tamperedManifest, pubPem);
    assert.strictEqual(resManifest.valid, false);
    assert.strictEqual(resManifest.digestValid, false);

    // Tamper Ed25519 signature bytes only
    const dotIdx = dossier.signedAttestation.bundleToken.indexOf(".");
    const tamperedToken = `${dossier.signedAttestation.bundleToken.slice(0, dotIdx + 1)}AAAA${dossier.signedAttestation.bundleToken.slice(dotIdx + 5)}`;
    const tamperedSig = {
      ...dossier,
      signedAttestation: {
        ...dossier.signedAttestation,
        bundleToken: tamperedToken,
      },
    };
    const resSig = verifyRegulatoryDossierOffline(tamperedSig, pubPem);
    assert.strictEqual(resSig.valid, false);
    assert.strictEqual(resSig.digestValid, true);
    assert.strictEqual(resSig.signatureValid, false);

    // Wrong public key
    const otherKey = crypto.generateKeyPairSync("ed25519").publicKey.export({ format: "pem", type: "spki" }).toString();
    const resWrongKey = verifyRegulatoryDossierOffline(dossier, otherKey);
    assert.strictEqual(resWrongKey.valid, false);
    assert.strictEqual(resWrongKey.signatureValid, false);
  });

  it("formats and batch-exports SIEM audit events in jsonl, cef, and syslog formats", () => {
    const events: SiemAuditEvent[] = [
      {
        timestamp: "2026-12-01T12:00:00.000Z",
        eventId: "evt_001",
        category: "auth",
        action: "oidc|login",
        severity: "info",
        actor: "alice@utility.internal",
        orgId: "org_grid_west",
        sourceIp: "10.24.1.15",
        resource: "session=admin",
        outcome: "allow",
        metadata: { mfa: true },
      },
      {
        timestamp: "2026-12-01T12:05:00.000Z",
        eventId: "evt_002",
        category: "compliance",
        action: "ceii_export\nblocked",
        severity: "critical",
        actor: "bob@external.example",
        sourceIp: "192.0.2.50",
        resource: "dossier/MOD-025",
        outcome: "deny",
      },
    ];

    // JSONL (Splunk)
    const jsonlBatch = exportSiemAuditBatch(events, "jsonl");
    const jsonlLines = jsonlBatch.split("\n");
    assert.strictEqual(jsonlLines.length, 2);
    const parsed0 = JSON.parse(jsonlLines[0]!) as SiemAuditEvent & { product: string };
    assert.strictEqual(parsed0.eventId, "evt_001");
    assert.strictEqual(parsed0.actor, "alice@utility.internal");
    assert.strictEqual(parsed0.product, "EnterpriseAppliance");

    // CEF (Microsoft Sentinel / ArcSight)
    const cef0 = formatSiemAuditRecord(events[0]!, "cef");
    assert.ok(cef0.startsWith("CEF:0|ModelScript|EnterpriseAppliance|0.1.0|"));
    assert.ok(cef0.includes("auth:oidc\\|login"));
    assert.ok(cef0.includes("|3|"));
    assert.ok(cef0.includes("externalId=evt_001"));
    assert.ok(cef0.includes("suser=alice@utility.internal"));
    assert.ok(cef0.includes("src=10.24.1.15"));
    assert.ok(cef0.includes("cs1Label=orgId cs1=org_grid_west"));
    assert.ok(cef0.includes("cs2Label=resource cs2=session\\=admin"));

    const cef1 = formatSiemAuditRecord(events[1]!, "cef");
    assert.ok(!cef1.includes("\n"));
    assert.ok(cef1.includes("|9|"));
    assert.ok(cef1.includes("outcome=deny"));

    // RFC 5424 Syslog (QRadar)
    const syslog0 = formatSiemAuditRecord(events[0]!, "syslog");
    assert.match(
      syslog0,
      /^<110>1 2026-12-01T12:00:00\.000Z modelscript-appliance modelscript-ee - evt_001 \[msx@55555 /,
    );
    assert.ok(syslog0.includes('actor="alice@utility.internal"'));
    assert.ok(syslog0.includes('outcome="allow"'));

    const syslog1 = formatSiemAuditRecord(events[1]!, "syslog");
    assert.match(syslog1, /^<106>1 2026-12-01T12:05:00\.000Z /);
    assert.ok(!syslog1.includes("\n"));

    assert.strictEqual(exportSiemAuditBatch([], "cef"), "");
  });

  it("provides hardened air-gapped Helm chart matching kubernetes-appliance.yaml controls", () => {
    const requiredFiles = [
      "Chart.yaml",
      "values.yaml",
      "templates/deployment.yaml",
      "templates/hpc-worker.yaml",
      "templates/networkpolicy.yaml",
    ];
    for (const rel of requiredFiles) {
      const full = path.join(HELM_CHART_DIR, rel);
      assert.ok(fs.existsSync(full), `Missing Helm chart file: ${rel}`);
    }

    const chartYaml = fs.readFileSync(path.join(HELM_CHART_DIR, "Chart.yaml"), "utf-8");
    assert.match(chartYaml, /^apiVersion:\s*v2/m);
    assert.match(chartYaml, /^name:\s*modelscript-appliance/m);
    assert.match(chartYaml, /^version:\s*0\.1\.0/m);

    const valuesYaml = fs.readFileSync(path.join(HELM_CHART_DIR, "values.yaml"), "utf-8");
    assert.ok(valuesYaml.includes("runAsNonRoot: true"));
    assert.ok(valuesYaml.includes("runAsUser: 10001"));
    assert.ok(valuesYaml.includes("readOnlyRootFilesystem: true"));
    assert.ok(valuesYaml.includes("allowPrivilegeEscalation: false"));
    assert.ok(valuesYaml.includes("type: RuntimeDefault"));
    assert.ok(valuesYaml.includes("automountServiceAccountToken: false"));
    assert.ok(valuesYaml.includes("offlineBundle:"));
    assert.ok(valuesYaml.includes('airgapEnforced: "true"'));

    const deploymentYaml = fs.readFileSync(path.join(HELM_CHART_DIR, "templates/deployment.yaml"), "utf-8");
    assert.ok(deploymentYaml.includes("kind: Deployment"));
    assert.ok(deploymentYaml.includes("automountServiceAccountToken: false"));
    assert.ok(deploymentYaml.includes("readOnlyRootFilesystem:"));
    assert.ok(deploymentYaml.includes("drop:\n                - ALL"));
    assert.ok(deploymentYaml.includes("RuntimeDefault"));
    assert.ok(deploymentYaml.includes("offline-bundle"));

    const workerYaml = fs.readFileSync(path.join(HELM_CHART_DIR, "templates/hpc-worker.yaml"), "utf-8");
    assert.ok(workerYaml.includes("kind: PersistentVolumeClaim"));
    assert.ok(workerYaml.includes("kind: Deployment"));
    assert.ok(workerYaml.includes("automountServiceAccountToken: false"));
    assert.ok(workerYaml.includes("AIRGAP_ENFORCED"));
    assert.ok(workerYaml.includes("offline-bundle"));
    assert.ok(workerYaml.includes("drop:\n                - ALL"));

    const netpolYaml = fs.readFileSync(path.join(HELM_CHART_DIR, "templates/networkpolicy.yaml"), "utf-8");
    assert.ok(netpolYaml.includes("kind: NetworkPolicy"));
    assert.ok(netpolYaml.includes("policyTypes:\n    - Ingress\n    - Egress"));
    assert.ok(netpolYaml.includes("ingress: []"));
    assert.ok(netpolYaml.includes("port: 53"));
  });
});
