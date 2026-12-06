// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

import type { Express } from "express";
import {
  mountEnterpriseAdminAndDevops,
  type EnterpriseAdminDevopsRouters,
} from "./admin-devops/admin-devops-governance.js";
import {
  runGatekeeperScreeningPipeline,
  runGatekeeperScreeningPipelineAsync,
  type GatekeeperLiveEvaluator,
  type GatekeeperLiveMetrics,
  type GatekeeperScorecard,
  type GatekeeperStageResult,
  type GatekeeperSubmissionPackage,
} from "./admin-devops/gatekeeper-pipeline.js";
import { createGatekeeperRouter, type GatekeeperRouterOptions } from "./admin-devops/gatekeeper-service.js";
import {
  exportSiemAuditBatch,
  formatSiemAuditRecord,
  type SiemAuditEvent,
  type SiemFormat,
} from "./admin-devops/siem-exporter.js";
import { createCiTokenRouter, type CiTokenRouterOptions } from "./auth/ci-token-router.js";
import {
  ALL_CI_SCOPES,
  createCiWorkloadAuthMiddleware,
  exchangeCiOidcJwtForServiceToken,
  mintCiServiceToken,
  validateCiOidcClaims,
  verifyCiOidcJwtSignature,
  verifyCiServiceToken,
  type CiOidcExchangeResult,
  type CiOidcJwksDocument,
  type CiOidcPolicy,
  type CiOidcValidationResult,
  type CiScope,
  type CiServiceTokenClaims,
  type CiWorkloadAuthMiddlewareOptions,
  type ExchangeCiOidcJwtOptions,
  type JwkRsaPublicKey,
  type MintCiServiceTokenPayload,
  type NormalizedCiOidcClaims,
  type VerifyCiOidcJwtResult,
  type VerifyCiServiceTokenResult,
} from "./auth/ci-workload-auth.js";
import {
  defaultOidcService,
  OidcService,
  type OidcClaims,
  type OidcDatabaseAdapter,
  type OidcUserRecord,
} from "./auth/oidc.js";
import { mountEnterpriseAuthAndRbac, type EnterpriseAuthRouters } from "./auth/sso-governance.js";
import { runLicenseCli } from "./cli/license-cli.js";
import {
  mountEnterpriseCollabAndExports,
  verifyEnterpriseCollabSession,
  verifyPrivateVisibilityEntitlement,
  type EnterpriseEntitlementCheck,
} from "./collab-reviews/collab-reviews-governance.js";
import {
  createAirgapSecurityHeadersMiddleware,
  createEnterpriseComplianceRouter,
  verifyAirgapRuntimePosture,
  type AirgapBundleFileMismatch,
  type AirgapBundleVerificationResult,
  type AirgapPostureChecks,
  type AirgapSelfTestReport,
  type EnterpriseComplianceContext,
  type VerifyAirgapRuntimePostureOptions,
} from "./compliance/airgap.js";
import {
  computeAttestationDigest,
  createDhfAttestationRouter,
  signComplianceAttestation,
  verifyComplianceAttestation,
  verifyComplianceAttestationChain,
  type AttestationChainVerificationResult,
  type ComplianceAttestationPayload,
  type RegulatoryStandard,
  type SignedComplianceAttestation,
} from "./compliance/dhf-attestation.js";
import {
  createExportComplianceMiddleware,
  extractRequestCountry,
  extractRequestRegion,
  isExportRestricted,
  isOfacSanctioned,
  SANCTIONED_COUNTRIES,
  SANCTIONED_REGIONS,
  type ExportControlAuditLogger,
  type GeoLocationLookupAdapter,
} from "./compliance/export-control.js";
import {
  buildGxpBioPharmaDossier,
  GXP_BIOPHARMA_DOSSIER_SCHEMA_VERSION,
  verifyGxpBioPharmaDossier,
  type GxpBioPharmaDossier,
  type GxpBioPharmaDossierInput,
  type GxpBioPharmaDossierVerificationResult,
  type GxpEmbeddedArtifactFile,
  type GxpEmbeddedBatchMlSection,
  type GxpEmbeddedOmexSection,
  type GxpEmbeddedPetabSection,
  type GxpSimulationProvenanceInput,
  type GxpSimulationProvenanceRecord,
  type GxpSimulationTrajectoryArtifactInput,
  type Part11ElectronicSignatureMetadata,
  type Part11SignatureMeaning,
  type Part11SignatureMetadataInput,
} from "./compliance/gxp-biopharma-dossier.js";
import {
  buildRegulatoryDossier,
  compileNercRsawDocument,
  compileOscalAssessmentResults,
  generateCeiiWatermarkHeader,
  renderPrintableRegulatoryDossierHtml,
  verifyRegulatoryDossierOffline,
  type CompiledRegulatoryDossier,
  type DossierCompilationInput,
  type OfflineDossierVerificationResult,
  type RegulatoryDossierFinding,
} from "./compliance/regulatory-dossier.js";
import {
  auditTelecomSupplyChain,
  evaluateFccPart4Outage,
  FCC_COVERED_LIST_VENDORS,
  generateDirsEmergencySnapshot,
  generateNorsFilingDossier,
  type DirsSnapshotInput,
  type DirsSnapshotReport,
  type FccPart4NorsEvaluation,
  type NorsFilingDossier,
  type ScrmAuditResult,
  type TelecomEquipmentItem,
  type TelecomOutageEvent,
} from "./compliance/telecom-compliance.js";
import {
  checkEnterpriseDesktopAirgapCompliance,
  createEnterpriseDesktopRouter,
  verifyBlackboxFmuEntitlement,
  type BlackboxFmuEntitlementResult,
  type EnterpriseDesktopAirgapReport,
} from "./desktop/desktop-compliance.js";
import {
  ENTERPRISE_DESKTOP_BRIDGE_CONFIGS,
  EnterpriseDesktopBridgeConnector,
  registerEnterpriseDesktopConnectors,
  type EnterpriseDesktopBridgeConfig,
} from "./hil-plm/desktop-adapters.js";
import {
  createEnterpriseHilPlmRouter,
  ENTERPRISE_HIL_TARGETS,
  ENTERPRISE_PLM_CONNECTORS,
  verifyEnterpriseCliCommand,
  type CliEntitlementCheckResult,
  type EnterpriseHilTargetDescriptor,
  type EnterprisePlmConnectorDescriptor,
} from "./hil-plm/hil-plm-governance.js";
import { mountEnterpriseHpcAndBilling, type EnterpriseHpcBillingRouters } from "./hpc-billing/hpc-governance.js";
import { mountEnterpriseInteropGateways, type EnterpriseInteropRouters } from "./interop/interop-governance.js";
import { createEnterpriseLicenseRouter, requireEnterpriseFeature } from "./license/middleware.js";
import {
  ALL_ENTERPRISE_FEATURES,
  DEFAULT_ENTERPRISE_PUBLIC_KEY_PEM,
  generateHybridLicenseKeyPair,
  generateLicenseKeyPair,
  resolveActiveEnterpriseLicense,
  signEnterpriseLicense,
  verifyEnterpriseLicense,
  type Ed25519KeyPairPem,
  type EnterpriseFeature,
  type EnterpriseLicenseClaims,
  type EnterpriseTier,
  type LicenseVerificationResult,
} from "./license/verifier.js";
import { mountEnterpriseThreadGovernance, type EnterpriseThreadRouters } from "./thread/thread-governance.js";
import { mountEnterpriseTwinsAndHistorian, type EnterpriseTwinsRouters } from "./twins/twins-governance.js";

export interface EnterprisePluginHostContext extends EnterpriseComplianceContext {
  app: Express;
  auth?: EnterpriseAuthRouters | undefined;
  hpcBilling?: EnterpriseHpcBillingRouters | undefined;
  twins?: EnterpriseTwinsRouters | undefined;
  interop?: EnterpriseInteropRouters | undefined;
  thread?: EnterpriseThreadRouters | undefined;
  adminDevops?: EnterpriseAdminDevopsRouters | undefined;
  gatekeeperLiveEvaluator?: GatekeeperLiveEvaluator | undefined;
}

/**
 * Registers all ModelScript Enterprise Edition (`@modelscript/ee`) subsystems onto the host Express application:
 * - Batch A: Air-Gap Security Headers, FERC CEII / NERC CIP Probes, and FDA 21 CFR Part 11 DHF Attestations
 * - Batch B: SAML 2.0 / OIDC Corporate SSO and Multi-Organization RBAC (`/api/v1/organizations`)
 * - Batch C: Slurm HPC Cluster Offload, Cloud CAE Sweeps, and Stripe Compute Credit Wallet (`/api/v1/cae`, `/api/v1/cloud`, `/api/v1/billing`)
 * - Batch D: Operational Digital Twins, Asset Birth Certificates, TimescaleDB Historian, OMG SysML v2 REST, and Hosted MCP SSE Gateway
 * - Batch E: Digital Thread Hypergraph Governance (`/api/v1/threads`) and ITAR/EAR/OFAC Export Compliance
 * - Batch F: Distributed MQTT/FMU Co-Simulation Master Orchestrator (`/api/v1/cosim`, `/api/v1/mqtt/participants`)
 * - Batch G: Real-Time HIL Codegen & Enterprise PLM/CAE Translator Gateways (`/api/v1/ee/capabilities`, `/api/v1/ee/hil/*`, `/api/v1/ee/plm/*`)
 * - Batch H: Enterprise Admin Console (`/api/v1/admin/*`), Signed CI/CD Webhooks (`/api/v1/webhooks`), Self-Hosted GitLab Bridge (`/api/v1/git`, `/api/v1/gitlab`), W3C SPARQL 1.1 Knowledge Graph (`/api/v1/libraries/sparql`), and Air-Gapped Desktop & Black-Box Binary FMU Governance (`/api/v1/ee/desktop/*`)
 * - Batch I: Real-Time Multi-User Co-Editing & Private Repositories (`/api/v1/ee/collab/status`), Automated AI PR Reviews (`/api/v1/repos/:id/reviews`), and Industry 4.0 `.aasx` / OMG `.kpar` Digital Twin Archive Export
 */
export function mountEnterpriseEdition(ctx: EnterprisePluginHostContext): void {
  if (ctx.auth?.optionalAuthMiddleware) {
    ctx.app.use(["/api/v1/ee", "/api/v1/compliance", "/api/v1/grid-gatekeeper"], ctx.auth.optionalAuthMiddleware);
  }
  ctx.app.use("/api/v1", createEnterpriseLicenseRouter());
  ctx.app.use("/api/v1", createCiTokenRouter());
  ctx.app.use("/api/v1", createEnterpriseComplianceRouter(ctx));
  ctx.app.use("/api/v1", createDhfAttestationRouter());
  ctx.app.use("/api/v1", createEnterpriseHilPlmRouter());
  ctx.app.use("/api/v1", createEnterpriseDesktopRouter());
  ctx.app.use(
    "/api/v1",
    createGatekeeperRouter(ctx.gatekeeperLiveEvaluator ? { liveEvaluator: ctx.gatekeeperLiveEvaluator } : undefined),
  );
  mountEnterpriseCollabAndExports(ctx.app);

  if (ctx.auth) {
    mountEnterpriseAuthAndRbac(ctx.app, ctx.auth);
  }
  if (ctx.hpcBilling) {
    mountEnterpriseHpcAndBilling(ctx.app, ctx.hpcBilling);
  }
  if (ctx.twins) {
    mountEnterpriseTwinsAndHistorian(ctx.app, ctx.twins);
  }
  if (ctx.interop) {
    mountEnterpriseInteropGateways(ctx.app, ctx.interop);
  }
  if (ctx.thread) {
    mountEnterpriseThreadGovernance(ctx.app, ctx.thread);
  }
  if (ctx.adminDevops) {
    mountEnterpriseAdminAndDevops(ctx.app, ctx.adminDevops);
  }
}

export {
  ALL_CI_SCOPES,
  ALL_ENTERPRISE_FEATURES,
  auditTelecomSupplyChain,
  buildGxpBioPharmaDossier,
  buildRegulatoryDossier,
  checkEnterpriseDesktopAirgapCompliance,
  compileNercRsawDocument,
  compileOscalAssessmentResults,
  computeAttestationDigest,
  createAirgapSecurityHeadersMiddleware,
  createCiTokenRouter,
  createCiWorkloadAuthMiddleware,
  createDhfAttestationRouter,
  createEnterpriseComplianceRouter,
  createEnterpriseDesktopRouter,
  createEnterpriseHilPlmRouter,
  createEnterpriseLicenseRouter,
  createExportComplianceMiddleware,
  createGatekeeperRouter,
  DEFAULT_ENTERPRISE_PUBLIC_KEY_PEM,
  defaultOidcService,
  ENTERPRISE_DESKTOP_BRIDGE_CONFIGS,
  ENTERPRISE_HIL_TARGETS,
  ENTERPRISE_PLM_CONNECTORS,
  EnterpriseDesktopBridgeConnector,
  evaluateFccPart4Outage,
  exchangeCiOidcJwtForServiceToken,
  exportSiemAuditBatch,
  extractRequestCountry,
  extractRequestRegion,
  FCC_COVERED_LIST_VENDORS,
  formatSiemAuditRecord,
  generateCeiiWatermarkHeader,
  generateDirsEmergencySnapshot,
  generateHybridLicenseKeyPair,
  generateLicenseKeyPair,
  generateNorsFilingDossier,
  GXP_BIOPHARMA_DOSSIER_SCHEMA_VERSION,
  isExportRestricted,
  isOfacSanctioned,
  mintCiServiceToken,
  mountEnterpriseAdminAndDevops,
  mountEnterpriseAuthAndRbac,
  mountEnterpriseCollabAndExports,
  mountEnterpriseHpcAndBilling,
  mountEnterpriseInteropGateways,
  mountEnterpriseThreadGovernance,
  mountEnterpriseTwinsAndHistorian,
  OidcService,
  registerEnterpriseDesktopConnectors,
  renderPrintableRegulatoryDossierHtml,
  requireEnterpriseFeature,
  resolveActiveEnterpriseLicense,
  runGatekeeperScreeningPipeline,
  runGatekeeperScreeningPipelineAsync,
  runLicenseCli,
  SANCTIONED_COUNTRIES,
  SANCTIONED_REGIONS,
  signComplianceAttestation,
  signEnterpriseLicense,
  validateCiOidcClaims,
  verifyAirgapRuntimePosture,
  verifyBlackboxFmuEntitlement,
  verifyCiOidcJwtSignature,
  verifyCiServiceToken,
  verifyComplianceAttestation,
  verifyComplianceAttestationChain,
  verifyEnterpriseCliCommand,
  verifyEnterpriseCollabSession,
  verifyEnterpriseLicense,
  verifyGxpBioPharmaDossier,
  verifyPrivateVisibilityEntitlement,
  verifyRegulatoryDossierOffline,
  type AirgapBundleFileMismatch,
  type AirgapBundleVerificationResult,
  type AirgapPostureChecks,
  type AirgapSelfTestReport,
  type AttestationChainVerificationResult,
  type BlackboxFmuEntitlementResult,
  type CiOidcExchangeResult,
  type CiOidcJwksDocument,
  type CiOidcPolicy,
  type CiOidcValidationResult,
  type CiScope,
  type CiServiceTokenClaims,
  type CiTokenRouterOptions,
  type CiWorkloadAuthMiddlewareOptions,
  type CliEntitlementCheckResult,
  type CompiledRegulatoryDossier,
  type ComplianceAttestationPayload,
  type DirsSnapshotInput,
  type DirsSnapshotReport,
  type DossierCompilationInput,
  type Ed25519KeyPairPem,
  type EnterpriseAdminDevopsRouters,
  type EnterpriseAuthRouters,
  type EnterpriseComplianceContext,
  type EnterpriseDesktopAirgapReport,
  type EnterpriseDesktopBridgeConfig,
  type EnterpriseEntitlementCheck,
  type EnterpriseFeature,
  type EnterpriseHilTargetDescriptor,
  type EnterpriseHpcBillingRouters,
  type EnterpriseInteropRouters,
  type EnterpriseLicenseClaims,
  type EnterprisePlmConnectorDescriptor,
  type EnterpriseThreadRouters,
  type EnterpriseTier,
  type EnterpriseTwinsRouters,
  type ExchangeCiOidcJwtOptions,
  type ExportControlAuditLogger,
  type FccPart4NorsEvaluation,
  type GatekeeperLiveEvaluator,
  type GatekeeperLiveMetrics,
  type GatekeeperRouterOptions,
  type GatekeeperScorecard,
  type GatekeeperStageResult,
  type GatekeeperSubmissionPackage,
  type GeoLocationLookupAdapter,
  type GxpBioPharmaDossier,
  type GxpBioPharmaDossierInput,
  type GxpBioPharmaDossierVerificationResult,
  type GxpEmbeddedArtifactFile,
  type GxpEmbeddedBatchMlSection,
  type GxpEmbeddedOmexSection,
  type GxpEmbeddedPetabSection,
  type GxpSimulationProvenanceInput,
  type GxpSimulationProvenanceRecord,
  type GxpSimulationTrajectoryArtifactInput,
  type JwkRsaPublicKey,
  type LicenseVerificationResult,
  type MintCiServiceTokenPayload,
  type NormalizedCiOidcClaims,
  type NorsFilingDossier,
  type OfflineDossierVerificationResult,
  type OidcClaims,
  type OidcDatabaseAdapter,
  type OidcUserRecord,
  type Part11ElectronicSignatureMetadata,
  type Part11SignatureMeaning,
  type Part11SignatureMetadataInput,
  type RegulatoryDossierFinding,
  type RegulatoryStandard,
  type ScrmAuditResult,
  type SiemAuditEvent,
  type SiemFormat,
  type SignedComplianceAttestation,
  type TelecomEquipmentItem,
  type TelecomOutageEvent,
  type VerifyAirgapRuntimePostureOptions,
  type VerifyCiOidcJwtResult,
  type VerifyCiServiceTokenResult,
};

export {
  detectPrivateKeyAlgorithm,
  detectPublicKeyAlgorithm,
  generateHybridSigningKeyPair,
  generateSigningKeyPair,
  isPqcSupported,
  isQuantumSafeAlgorithm,
  signBytes,
  signHybridBytes,
  verifyBytes,
  verifyHybridBytes,
  type HybridSigningAlgorithm,
  type HybridSigningKeyPairPem,
  type PqcHashAlgorithm,
  type SigningAlgorithm,
  type SigningKeyPairPem,
  type SingleSigningAlgorithm,
} from "./crypto/pqc-signing.js";

export * from "./scada/index.js";
