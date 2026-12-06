// SPDX-License-Identifier: LicenseRef-ModelScript-Enterprise

/**
 * ModelScript Enterprise Edition — GxP / FDA 21 CFR Part 11 Reproducible Bio/Pharma Dossier.
 *
 * Compiles, validates, hashes, and cryptographically signs reproducible bio/pharma
 * computational dossiers combining:
 * 1. COMBINE `.omex` archive manifest and constituent model/protocol files (`@modelscript/exchange`)
 * 2. Optional PEtab parameter estimation tables (`parameters`, `conditions`, `observables`, `measurements`, YAML)
 * 3. Optional ISA-88 / BatchML procedural master recipe XML
 * 4. Simulation execution provenance and optional output trajectory artifacts
 * 5. FDA 21 CFR Part 11 (§ 11.50 / § 11.70) electronic signature metadata and Ed25519 attestation
 */

import {
  parseBatchMlRecipe,
  parsePetabProblem,
  unpackOmexArchive,
  validateBatchRecipe,
  validateOmexBundle,
  validatePetabProblem,
  type BatchMasterRecipe,
  type OmexBundle,
  type OmexManifestEntry,
  type PetabProblemFiles,
} from "@modelscript/exchange";
import crypto from "node:crypto";
import { detectPrivateKeyAlgorithm, detectPublicKeyAlgorithm, signBytes, verifyBytes } from "../crypto/pqc-signing.js";

export const GXP_BIOPHARMA_DOSSIER_SCHEMA_VERSION = "1.0.0" as const;

export type Part11SignatureMeaning = "authorship" | "review" | "approval" | "responsibility" | (string & {});

export interface Part11SignatureMetadataInput {
  signer: string;
  signerId?: string | undefined;
  role: string;
  meaning: Part11SignatureMeaning;
  signedAtUtc?: string | undefined;
  organization?: string | undefined;
}

export interface Part11ElectronicSignatureMetadata {
  regulation: "21 CFR Part 11";
  signer: string;
  signerId?: string | undefined;
  role: string;
  meaning: string;
  signedAtUtc: string;
  organization?: string | undefined;
}

export interface GxpSimulationTrajectoryArtifactInput {
  name: string;
  content: Uint8Array | string;
}

export interface GxpSimulationProvenanceInput {
  modelId: string;
  solver: string;
  solverVersion?: string | undefined;
  compilerVersion?: string | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  tolerance?: number | undefined;
  seed?: number | undefined;
  parameters?: Record<string, string | number | boolean> | undefined;
  environment?: Record<string, string> | undefined;
  executedAtUtc?: string | undefined;
  trajectoryArtifacts?: readonly GxpSimulationTrajectoryArtifactInput[] | undefined;
}

export interface GxpBioPharmaDossierInput {
  dossierId?: string | undefined;
  studyOrBatchId: string;
  organization: string;
  omex: Uint8Array | OmexBundle;
  petab?: PetabProblemFiles | undefined;
  batchMlXml?: string | undefined;
  knownEquipmentClasses?: readonly string[] | undefined;
  simulationProvenance: GxpSimulationProvenanceInput;
  part11Signature: Part11SignatureMetadataInput;
}

export interface GxpEmbeddedArtifactFile {
  path: string;
  encoding: "utf8" | "base64";
  content: string;
  byteLength: number;
  sha256: string;
  format?: string | undefined;
  master?: boolean | undefined;
}

export interface GxpEmbeddedOmexSection {
  manifest: OmexManifestEntry[];
  manifestXml: string;
  manifestSha256: string;
  files: GxpEmbeddedArtifactFile[];
}

export interface GxpEmbeddedPetabSection {
  yaml?: GxpEmbeddedArtifactFile | undefined;
  parametersTsv: GxpEmbeddedArtifactFile;
  conditionsTsv: GxpEmbeddedArtifactFile;
  observablesTsv: GxpEmbeddedArtifactFile;
  measurementsTsv: GxpEmbeddedArtifactFile;
  summary: {
    parameterCount: number;
    conditionCount: number;
    observableCount: number;
    measurementCount: number;
  };
}

export interface GxpEmbeddedBatchMlSection {
  recipeId: string;
  version?: string | undefined;
  unitProcedureCount: number;
  xml: GxpEmbeddedArtifactFile;
}

export interface GxpSimulationProvenanceRecord {
  modelId: string;
  solver: string;
  solverVersion?: string | undefined;
  compilerVersion?: string | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  tolerance?: number | undefined;
  seed?: number | undefined;
  parameters?: Record<string, string | number | boolean> | undefined;
  environment?: Record<string, string> | undefined;
  executedAtUtc: string;
  provenanceSha256: string;
  trajectoryArtifacts: GxpEmbeddedArtifactFile[];
}

export interface GxpBioPharmaDossier {
  schemaVersion: typeof GXP_BIOPHARMA_DOSSIER_SCHEMA_VERSION;
  dossierId: string;
  studyOrBatchId: string;
  organization: string;
  createdAtUtc: string;
  omex: GxpEmbeddedOmexSection;
  petab?: GxpEmbeddedPetabSection | undefined;
  batchMl?: GxpEmbeddedBatchMlSection | undefined;
  simulationProvenance: GxpSimulationProvenanceRecord;
  part11Signature: Part11ElectronicSignatureMetadata;
  canonicalDigestSha256: string;
  signatureAlgorithm: "ed25519";
  ed25519SignatureBase64Url: string;
}

export interface GxpBioPharmaDossierVerificationResult {
  valid: boolean;
  signatureValid: boolean;
  digestValid: boolean;
  artifactsValid: boolean;
  part11Valid: boolean;
  computedCanonicalDigestSha256?: string | undefined;
  mismatchedArtifacts: string[];
  missingPart11Fields: string[];
  errors: string[];
}

const UTC_ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/;

function isValidUtcIsoTimestamp(value: string | undefined): value is string {
  if (typeof value !== "string") return false;
  const trimmed = value.trim();
  if (!UTC_ISO_TIMESTAMP_RE.test(trimmed)) return false;
  return !Number.isNaN(Date.parse(trimmed));
}

function sha256Hex(data: Buffer | Uint8Array | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function normalizeArchivePath(location: string): string {
  return location.trim().replace(/^\.\//, "").replace(/^\/+/, "");
}

function sortJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => sortJsonValue(item));
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value as Record<string, unknown>).sort();
    for (const key of keys) {
      const prop = (value as Record<string, unknown>)[key];
      if (prop !== undefined) {
        out[key] = sortJsonValue(prop);
      }
    }
    return out;
  }
  return value;
}

function canonicalJsonStringify(value: unknown): string {
  return JSON.stringify(sortJsonValue(value));
}

function encodeEmbeddedArtifact(
  path: string,
  data: Uint8Array | string,
  extra?: { format?: string | undefined; master?: boolean | undefined },
): GxpEmbeddedArtifactFile {
  if (typeof data === "string") {
    const buf = Buffer.from(data, "utf8");
    return {
      path,
      encoding: "utf8",
      content: data,
      byteLength: buf.byteLength,
      sha256: sha256Hex(buf),
      ...(extra?.format !== undefined ? { format: extra.format } : {}),
      ...(extra?.master !== undefined ? { master: extra.master } : {}),
    };
  }
  const buf = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  return {
    path,
    encoding: "base64",
    content: buf.toString("base64"),
    byteLength: buf.byteLength,
    sha256: sha256Hex(buf),
    ...(extra?.format !== undefined ? { format: extra.format } : {}),
    ...(extra?.master !== undefined ? { master: extra.master } : {}),
  };
}

function decodeEmbeddedArtifactBytes(artifact: GxpEmbeddedArtifactFile): Buffer {
  if (artifact.encoding === "base64") {
    return Buffer.from(artifact.content, "base64");
  }
  return Buffer.from(artifact.content, "utf8");
}

function computeProvenancePayloadDigest(prov: {
  modelId: string;
  solver: string;
  solverVersion?: string | undefined;
  compilerVersion?: string | undefined;
  startTime?: number | undefined;
  stopTime?: number | undefined;
  tolerance?: number | undefined;
  seed?: number | undefined;
  parameters?: Record<string, string | number | boolean> | undefined;
  environment?: Record<string, string> | undefined;
  executedAtUtc: string;
}): string {
  const canonical = canonicalJsonStringify({
    modelId: prov.modelId,
    solver: prov.solver,
    solverVersion: prov.solverVersion ?? null,
    compilerVersion: prov.compilerVersion ?? null,
    startTime: prov.startTime ?? null,
    stopTime: prov.stopTime ?? null,
    tolerance: prov.tolerance ?? null,
    seed: prov.seed ?? null,
    parameters: prov.parameters ?? null,
    environment: prov.environment ?? null,
    executedAtUtc: prov.executedAtUtc,
  });
  return sha256Hex(canonical);
}

function validatePart11Fields(meta: Part11ElectronicSignatureMetadata | undefined): {
  valid: boolean;
  missingFields: string[];
  errors: string[];
} {
  const missingFields: string[] = [];
  const errors: string[] = [];

  if (!meta || typeof meta !== "object") {
    return {
      valid: false,
      missingFields: ["part11Signature"],
      errors: ["21 CFR Part 11 electronic signature metadata is required."],
    };
  }

  if (typeof meta.signer !== "string" || meta.signer.trim().length === 0) {
    missingFields.push("signer");
    errors.push("21 CFR Part 11 requires a non-empty 'signer' name (§ 11.50).");
  }
  if (typeof meta.role !== "string" || meta.role.trim().length === 0) {
    missingFields.push("role");
    errors.push("21 CFR Part 11 requires a non-empty signer 'role'.");
  }
  if (typeof meta.meaning !== "string" || meta.meaning.trim().length === 0) {
    missingFields.push("meaning");
    errors.push("21 CFR Part 11 requires a non-empty signature 'meaning' (§ 11.50).");
  }
  if (typeof meta.signedAtUtc !== "string" || meta.signedAtUtc.trim().length === 0) {
    missingFields.push("signedAtUtc");
    errors.push("21 CFR Part 11 requires a UTC ISO-8601 'signedAtUtc' timestamp (§ 11.50).");
  } else if (!isValidUtcIsoTimestamp(meta.signedAtUtc)) {
    missingFields.push("signedAtUtc");
    errors.push(
      `21 CFR Part 11 'signedAtUtc' must be a valid UTC ISO-8601 timestamp ending in 'Z', got '${meta.signedAtUtc}'.`,
    );
  }

  if (meta.regulation !== "21 CFR Part 11") {
    missingFields.push("regulation");
    errors.push("21 CFR Part 11 metadata must declare regulation '21 CFR Part 11'.");
  }

  return {
    valid: missingFields.length === 0 && errors.length === 0,
    missingFields,
    errors,
  };
}

interface CanonicalDossierDigestInput {
  schemaVersion: string;
  dossierId: string;
  studyOrBatchId: string;
  organization: string;
  createdAtUtc: string;
  omex: {
    manifest: OmexManifestEntry[];
    manifestSha256: string;
    files: Array<{ path: string; sha256: string; format?: string | undefined; master?: boolean | undefined }>;
  };
  petab?:
    | {
        yamlSha256?: string | undefined;
        parametersTsvSha256: string;
        conditionsTsvSha256: string;
        observablesTsvSha256: string;
        measurementsTsvSha256: string;
        summary: GxpEmbeddedPetabSection["summary"];
      }
    | undefined;
  batchMl?:
    | {
        recipeId: string;
        version?: string | undefined;
        unitProcedureCount: number;
        xmlSha256: string;
      }
    | undefined;
  simulationProvenance: {
    provenanceSha256: string;
    trajectoryArtifacts: Array<{ path: string; sha256: string }>;
  };
  part11Signature: Part11ElectronicSignatureMetadata;
}

function computeCanonicalDossierDigest(payload: CanonicalDossierDigestInput): string {
  return sha256Hex(canonicalJsonStringify(payload));
}

/**
 * Validates and hashes a COMBINE `.omex` archive, optional PEtab tables, optional ISA-88 BatchML
 * recipe, and simulation provenance, then attaches FDA 21 CFR Part 11 signature metadata and an
 * Ed25519 signature over the canonical dossier digest.
 */
export function buildGxpBioPharmaDossier(input: GxpBioPharmaDossierInput, privateKeyPem: string): GxpBioPharmaDossier {
  if (!privateKeyPem || detectPrivateKeyAlgorithm(privateKeyPem) !== "ed25519") {
    throw new Error("buildGxpBioPharmaDossier requires a valid Ed25519 private key in PKCS#8 PEM format.");
  }
  if (!input.studyOrBatchId.trim()) {
    throw new Error("studyOrBatchId must be a non-empty string.");
  }
  if (!input.organization.trim()) {
    throw new Error("organization must be a non-empty string.");
  }
  if (!input.simulationProvenance?.modelId?.trim() || !input.simulationProvenance?.solver?.trim()) {
    throw new Error("simulationProvenance must include non-empty 'modelId' and 'solver' fields.");
  }

  const signedAtUtc = input.part11Signature?.signedAtUtc ?? new Date().toISOString();
  const part11Metadata: Part11ElectronicSignatureMetadata = {
    regulation: "21 CFR Part 11",
    signer: input.part11Signature?.signer ?? "",
    ...(input.part11Signature?.signerId !== undefined ? { signerId: input.part11Signature.signerId } : {}),
    role: input.part11Signature?.role ?? "",
    meaning: input.part11Signature?.meaning ?? "",
    signedAtUtc,
    ...(input.part11Signature?.organization !== undefined ? { organization: input.part11Signature.organization } : {}),
  };

  const part11Check = validatePart11Fields(part11Metadata);
  if (!part11Check.valid) {
    throw new Error(`Invalid 21 CFR Part 11 signature metadata: ${part11Check.errors.join(" ")}`);
  }

  // 1. Unpack (if raw bytes) & validate COMBINE .omex archive via @modelscript/exchange
  const omexBundle: OmexBundle = input.omex instanceof Uint8Array ? unpackOmexArchive(input.omex) : input.omex;
  const omexValidation = validateOmexBundle(omexBundle);
  if (!omexValidation.valid) {
    const errMsgs = omexValidation.issues
      .filter((i) => i.severity === "error")
      .map((i) => `[${i.code}] ${i.message}`)
      .join("; ");
    throw new Error(`COMBINE .omex validation failed: ${errMsgs}`);
  }

  const manifestEntryByPath = new Map<string, OmexManifestEntry>();
  for (const entry of omexBundle.manifest) {
    manifestEntryByPath.set(normalizeArchivePath(entry.location), entry);
  }

  const manifestSha256 = sha256Hex(Buffer.from(omexBundle.manifestXml, "utf8"));
  const sortedOmexFilePaths = Object.keys(omexBundle.files)
    .filter((p) => normalizeArchivePath(p) !== "manifest.xml")
    .sort((a, b) => normalizeArchivePath(a).localeCompare(normalizeArchivePath(b)));

  const embeddedOmexFiles: GxpEmbeddedArtifactFile[] = sortedOmexFilePaths.flatMap((rawPath) => {
    const cleanPath = normalizeArchivePath(rawPath);
    const data = omexBundle.files[rawPath];
    if (data === undefined) return [];
    const manifestEntry = manifestEntryByPath.get(cleanPath);
    return [
      encodeEmbeddedArtifact(cleanPath, data, {
        format: manifestEntry?.format,
        master: manifestEntry?.master,
      }),
    ];
  });

  const omexSection: GxpEmbeddedOmexSection = {
    manifest: omexBundle.manifest.map((m) => ({
      location: m.location,
      format: m.format,
      ...(m.master !== undefined ? { master: m.master } : {}),
    })),
    manifestXml: omexBundle.manifestXml,
    manifestSha256,
    files: embeddedOmexFiles,
  };

  // 2. Optional PEtab tables validation & hashing
  let petabSection: GxpEmbeddedPetabSection | undefined;
  if (input.petab !== undefined) {
    const petabProblem = parsePetabProblem(input.petab);
    const petabValidation = validatePetabProblem(petabProblem);
    if (!petabValidation.valid) {
      const errMsgs = petabValidation.issues
        .filter((i) => i.severity === "error")
        .map((i) => `[${i.code}] ${i.message}`)
        .join("; ");
      throw new Error(`PEtab validation failed: ${errMsgs}`);
    }

    petabSection = {
      ...(input.petab.yaml !== undefined
        ? { yaml: encodeEmbeddedArtifact("petab/problem.yaml", input.petab.yaml) }
        : {}),
      parametersTsv: encodeEmbeddedArtifact("petab/parameters.tsv", input.petab.parametersTsv),
      conditionsTsv: encodeEmbeddedArtifact("petab/conditions.tsv", input.petab.conditionsTsv),
      observablesTsv: encodeEmbeddedArtifact("petab/observables.tsv", input.petab.observablesTsv),
      measurementsTsv: encodeEmbeddedArtifact("petab/measurements.tsv", input.petab.measurementsTsv),
      summary: {
        parameterCount: petabProblem.parameters.length,
        conditionCount: petabProblem.conditions.length,
        observableCount: petabProblem.observables.length,
        measurementCount: petabProblem.measurements.length,
      },
    };
  }

  // 3. Optional ISA-88 BatchML recipe validation & hashing
  let batchMlSection: GxpEmbeddedBatchMlSection | undefined;
  if (input.batchMlXml !== undefined) {
    const recipe: BatchMasterRecipe = parseBatchMlRecipe(input.batchMlXml);
    const batchValidation = validateBatchRecipe(
      recipe,
      input.knownEquipmentClasses ? { knownEquipmentClasses: input.knownEquipmentClasses } : undefined,
    );
    if (!batchValidation.valid) {
      const errMsgs = batchValidation.issues
        .filter((i) => i.severity === "error")
        .map((i) => `[${i.code}] ${i.message}`)
        .join("; ");
      throw new Error(`ISA-88 BatchML recipe validation failed: ${errMsgs}`);
    }

    batchMlSection = {
      recipeId: recipe.id,
      ...(recipe.version !== undefined ? { version: recipe.version } : {}),
      unitProcedureCount: recipe.unitProcedures.length,
      xml: encodeEmbeddedArtifact("batchml/master-recipe.xml", input.batchMlXml),
    };
  }

  // 4. Simulation provenance & trajectory artifacts hashing
  const createdAtUtc = new Date().toISOString();
  const executedAtUtc = input.simulationProvenance.executedAtUtc ?? createdAtUtc;
  if (!isValidUtcIsoTimestamp(executedAtUtc)) {
    throw new Error(
      `simulationProvenance.executedAtUtc must be a valid UTC ISO-8601 timestamp, got '${executedAtUtc}'.`,
    );
  }

  const provenanceSha256 = computeProvenancePayloadDigest({
    modelId: input.simulationProvenance.modelId,
    solver: input.simulationProvenance.solver,
    solverVersion: input.simulationProvenance.solverVersion,
    compilerVersion: input.simulationProvenance.compilerVersion,
    startTime: input.simulationProvenance.startTime,
    stopTime: input.simulationProvenance.stopTime,
    tolerance: input.simulationProvenance.tolerance,
    seed: input.simulationProvenance.seed,
    parameters: input.simulationProvenance.parameters,
    environment: input.simulationProvenance.environment,
    executedAtUtc,
  });

  const sortedTrajectories = [...(input.simulationProvenance.trajectoryArtifacts ?? [])]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((art) => encodeEmbeddedArtifact(art.name, art.content));

  const simulationProvenance: GxpSimulationProvenanceRecord = {
    modelId: input.simulationProvenance.modelId,
    solver: input.simulationProvenance.solver,
    ...(input.simulationProvenance.solverVersion !== undefined
      ? { solverVersion: input.simulationProvenance.solverVersion }
      : {}),
    ...(input.simulationProvenance.compilerVersion !== undefined
      ? { compilerVersion: input.simulationProvenance.compilerVersion }
      : {}),
    ...(input.simulationProvenance.startTime !== undefined ? { startTime: input.simulationProvenance.startTime } : {}),
    ...(input.simulationProvenance.stopTime !== undefined ? { stopTime: input.simulationProvenance.stopTime } : {}),
    ...(input.simulationProvenance.tolerance !== undefined ? { tolerance: input.simulationProvenance.tolerance } : {}),
    ...(input.simulationProvenance.seed !== undefined ? { seed: input.simulationProvenance.seed } : {}),
    ...(input.simulationProvenance.parameters !== undefined
      ? { parameters: input.simulationProvenance.parameters }
      : {}),
    ...(input.simulationProvenance.environment !== undefined
      ? { environment: input.simulationProvenance.environment }
      : {}),
    executedAtUtc,
    provenanceSha256,
    trajectoryArtifacts: sortedTrajectories,
  };

  const dossierId = input.dossierId?.trim() || `GXP-BIO-${crypto.randomBytes(6).toString("hex").toUpperCase()}`;

  const canonicalDigestSha256 = computeCanonicalDossierDigest({
    schemaVersion: GXP_BIOPHARMA_DOSSIER_SCHEMA_VERSION,
    dossierId,
    studyOrBatchId: input.studyOrBatchId,
    organization: input.organization,
    createdAtUtc,
    omex: {
      manifest: omexSection.manifest,
      manifestSha256: omexSection.manifestSha256,
      files: omexSection.files.map((f) => ({
        path: f.path,
        sha256: f.sha256,
        format: f.format,
        master: f.master,
      })),
    },
    ...(petabSection !== undefined
      ? {
          petab: {
            ...(petabSection.yaml !== undefined ? { yamlSha256: petabSection.yaml.sha256 } : {}),
            parametersTsvSha256: petabSection.parametersTsv.sha256,
            conditionsTsvSha256: petabSection.conditionsTsv.sha256,
            observablesTsvSha256: petabSection.observablesTsv.sha256,
            measurementsTsvSha256: petabSection.measurementsTsv.sha256,
            summary: petabSection.summary,
          },
        }
      : {}),
    ...(batchMlSection !== undefined
      ? {
          batchMl: {
            recipeId: batchMlSection.recipeId,
            version: batchMlSection.version,
            unitProcedureCount: batchMlSection.unitProcedureCount,
            xmlSha256: batchMlSection.xml.sha256,
          },
        }
      : {}),
    simulationProvenance: {
      provenanceSha256,
      trajectoryArtifacts: simulationProvenance.trajectoryArtifacts.map((t) => ({
        path: t.path,
        sha256: t.sha256,
      })),
    },
    part11Signature: part11Metadata,
  });

  const sigBytes = signBytes(Buffer.from(canonicalDigestSha256, "utf8"), privateKeyPem);

  return {
    schemaVersion: GXP_BIOPHARMA_DOSSIER_SCHEMA_VERSION,
    dossierId,
    studyOrBatchId: input.studyOrBatchId,
    organization: input.organization,
    createdAtUtc,
    omex: omexSection,
    ...(petabSection !== undefined ? { petab: petabSection } : {}),
    ...(batchMlSection !== undefined ? { batchMl: batchMlSection } : {}),
    simulationProvenance,
    part11Signature: part11Metadata,
    canonicalDigestSha256,
    signatureAlgorithm: "ed25519",
    ed25519SignatureBase64Url: sigBytes.toString("base64url"),
  };
}

/**
 * Verifies a `GxpBioPharmaDossier` offline by:
 * 1. Validating required FDA 21 CFR Part 11 electronic signature fields
 * 2. Recomputing SHA-256 digests for all embedded artifacts (OMEX, PEtab, BatchML, provenance)
 * 3. Recomputing the canonical dossier digest and verifying the Ed25519 signature
 */
export function verifyGxpBioPharmaDossier(
  dossier: GxpBioPharmaDossier,
  publicKeyPem: string,
): GxpBioPharmaDossierVerificationResult {
  const errors: string[] = [];
  const mismatchedArtifacts: string[] = [];

  if (
    !dossier ||
    typeof dossier !== "object" ||
    typeof dossier.dossierId !== "string" ||
    typeof dossier.studyOrBatchId !== "string" ||
    typeof dossier.organization !== "string" ||
    typeof dossier.createdAtUtc !== "string" ||
    typeof dossier.canonicalDigestSha256 !== "string" ||
    typeof dossier.ed25519SignatureBase64Url !== "string" ||
    !dossier.omex ||
    !dossier.simulationProvenance
  ) {
    return {
      valid: false,
      signatureValid: false,
      digestValid: false,
      artifactsValid: false,
      part11Valid: false,
      mismatchedArtifacts: [],
      missingPart11Fields: [],
      errors: ["Malformed GxpBioPharmaDossier payload."],
    };
  }

  // 1. Validate 21 CFR Part 11 fields
  const part11Check = validatePart11Fields(dossier.part11Signature);
  const part11Valid = part11Check.valid;
  if (!part11Valid) {
    errors.push(...part11Check.errors);
  }

  // 2. Recompute SHA-256 digests for all embedded artifacts
  const recomputedManifestSha256 = sha256Hex(Buffer.from(dossier.omex.manifestXml ?? "", "utf8"));
  if (recomputedManifestSha256 !== dossier.omex.manifestSha256?.toLowerCase().trim()) {
    mismatchedArtifacts.push("omex/manifest.xml");
    errors.push(
      `OMEX manifest.xml SHA-256 mismatch: expected '${dossier.omex.manifestSha256}', computed '${recomputedManifestSha256}'.`,
    );
  }

  const omexFilesList = Array.isArray(dossier.omex.files) ? dossier.omex.files : [];
  const recomputedOmexFiles: Array<{
    path: string;
    sha256: string;
    format?: string | undefined;
    master?: boolean | undefined;
  }> = [];
  const reconstructedBundleFiles: Record<string, Uint8Array | string> = {
    "manifest.xml": dossier.omex.manifestXml ?? "",
  };

  for (const file of omexFilesList) {
    const decoded = decodeEmbeddedArtifactBytes(file);
    const computed = sha256Hex(decoded);
    if (computed !== file.sha256?.toLowerCase().trim()) {
      mismatchedArtifacts.push(`omex/${file.path}`);
      errors.push(`OMEX artifact '${file.path}' SHA-256 mismatch: expected '${file.sha256}', computed '${computed}'.`);
    }
    recomputedOmexFiles.push({
      path: file.path,
      sha256: computed,
      format: file.format,
      master: file.master,
    });
    reconstructedBundleFiles[normalizeArchivePath(file.path)] = decoded;
  }

  const reconstructedOmexValidation = validateOmexBundle({
    manifest: Array.isArray(dossier.omex.manifest) ? dossier.omex.manifest : [],
    manifestXml: dossier.omex.manifestXml ?? "",
    files: reconstructedBundleFiles,
  });
  if (!reconstructedOmexValidation.valid) {
    mismatchedArtifacts.push("omex/bundle");
    const issueSummary = reconstructedOmexValidation.issues
      .filter((i) => i.severity === "error")
      .map((i) => `[${i.code}] ${i.message}`)
      .join("; ");
    errors.push(`Embedded OMEX bundle failed structural validation: ${issueSummary}`);
  }

  // PEtab artifacts
  let recomputedPetabDigestInput: CanonicalDossierDigestInput["petab"] | undefined;
  if (dossier.petab !== undefined) {
    const checkPetabFile = (label: string, file: GxpEmbeddedArtifactFile): string => {
      const computed = sha256Hex(decodeEmbeddedArtifactBytes(file));
      if (computed !== file.sha256?.toLowerCase().trim()) {
        mismatchedArtifacts.push(label);
        errors.push(`PEtab artifact '${label}' SHA-256 mismatch: expected '${file.sha256}', computed '${computed}'.`);
      }
      return computed;
    };

    const yamlSha = dossier.petab.yaml ? checkPetabFile("petab/problem.yaml", dossier.petab.yaml) : undefined;
    const paramsSha = checkPetabFile("petab/parameters.tsv", dossier.petab.parametersTsv);
    const condsSha = checkPetabFile("petab/conditions.tsv", dossier.petab.conditionsTsv);
    const obsSha = checkPetabFile("petab/observables.tsv", dossier.petab.observablesTsv);
    const measSha = checkPetabFile("petab/measurements.tsv", dossier.petab.measurementsTsv);

    recomputedPetabDigestInput = {
      ...(yamlSha !== undefined ? { yamlSha256: yamlSha } : {}),
      parametersTsvSha256: paramsSha,
      conditionsTsvSha256: condsSha,
      observablesTsvSha256: obsSha,
      measurementsTsvSha256: measSha,
      summary: dossier.petab.summary,
    };
  }

  // BatchML artifact
  let recomputedBatchMlDigestInput: CanonicalDossierDigestInput["batchMl"] | undefined;
  if (dossier.batchMl !== undefined) {
    const computedXmlSha = sha256Hex(decodeEmbeddedArtifactBytes(dossier.batchMl.xml));
    if (computedXmlSha !== dossier.batchMl.xml.sha256?.toLowerCase().trim()) {
      mismatchedArtifacts.push("batchml/master-recipe.xml");
      errors.push(
        `BatchML artifact SHA-256 mismatch: expected '${dossier.batchMl.xml.sha256}', computed '${computedXmlSha}'.`,
      );
    }
    recomputedBatchMlDigestInput = {
      recipeId: dossier.batchMl.recipeId,
      version: dossier.batchMl.version,
      unitProcedureCount: dossier.batchMl.unitProcedureCount,
      xmlSha256: computedXmlSha,
    };
  }

  // Simulation provenance & trajectory artifacts
  const prov = dossier.simulationProvenance;
  const recomputedProvSha256 = computeProvenancePayloadDigest({
    modelId: prov.modelId,
    solver: prov.solver,
    solverVersion: prov.solverVersion,
    compilerVersion: prov.compilerVersion,
    startTime: prov.startTime,
    stopTime: prov.stopTime,
    tolerance: prov.tolerance,
    seed: prov.seed,
    parameters: prov.parameters,
    environment: prov.environment,
    executedAtUtc: prov.executedAtUtc,
  });
  if (recomputedProvSha256 !== prov.provenanceSha256?.toLowerCase().trim()) {
    mismatchedArtifacts.push("simulationProvenance");
    errors.push(
      `Simulation provenance SHA-256 mismatch: expected '${prov.provenanceSha256}', computed '${recomputedProvSha256}'.`,
    );
  }

  const recomputedTrajectories: Array<{ path: string; sha256: string }> = [];
  for (const traj of Array.isArray(prov.trajectoryArtifacts) ? prov.trajectoryArtifacts : []) {
    const computed = sha256Hex(decodeEmbeddedArtifactBytes(traj));
    if (computed !== traj.sha256?.toLowerCase().trim()) {
      mismatchedArtifacts.push(`trajectory/${traj.path}`);
      errors.push(
        `Simulation trajectory '${traj.path}' SHA-256 mismatch: expected '${traj.sha256}', computed '${computed}'.`,
      );
    }
    recomputedTrajectories.push({ path: traj.path, sha256: computed });
  }

  const artifactsValid = mismatchedArtifacts.length === 0;

  // 3. Recompute canonical digest and verify Ed25519 signature
  const computedCanonicalDigestSha256 = computeCanonicalDossierDigest({
    schemaVersion: dossier.schemaVersion,
    dossierId: dossier.dossierId,
    studyOrBatchId: dossier.studyOrBatchId,
    organization: dossier.organization,
    createdAtUtc: dossier.createdAtUtc,
    omex: {
      manifest: Array.isArray(dossier.omex.manifest) ? dossier.omex.manifest : [],
      manifestSha256: recomputedManifestSha256,
      files: recomputedOmexFiles.sort((a, b) => a.path.localeCompare(b.path)),
    },
    ...(recomputedPetabDigestInput !== undefined ? { petab: recomputedPetabDigestInput } : {}),
    ...(recomputedBatchMlDigestInput !== undefined ? { batchMl: recomputedBatchMlDigestInput } : {}),
    simulationProvenance: {
      provenanceSha256: recomputedProvSha256,
      trajectoryArtifacts: recomputedTrajectories.sort((a, b) => a.path.localeCompare(b.path)),
    },
    part11Signature: dossier.part11Signature,
  });

  const expectedCanonicalDigest = dossier.canonicalDigestSha256.toLowerCase().trim();
  const digestValid = computedCanonicalDigestSha256 === expectedCanonicalDigest;
  if (!digestValid) {
    errors.push(
      `Canonical dossier SHA-256 mismatch: expected '${expectedCanonicalDigest}', computed '${computedCanonicalDigestSha256}'.`,
    );
  }

  let signatureValid = false;
  if (!publicKeyPem || detectPublicKeyAlgorithm(publicKeyPem) !== "ed25519") {
    errors.push("A valid Ed25519 public key in SPKI PEM format is required for signature verification.");
  } else if (dossier.signatureAlgorithm !== "ed25519") {
    errors.push(`Unsupported signatureAlgorithm '${String(dossier.signatureAlgorithm)}'; expected 'ed25519'.`);
  } else {
    const sigBytes = Buffer.from(dossier.ed25519SignatureBase64Url, "base64url");
    signatureValid = verifyBytes(Buffer.from(computedCanonicalDigestSha256, "utf8"), publicKeyPem, sigBytes);
    if (!signatureValid) {
      errors.push("Ed25519 signature verification failed against computed canonical digest.");
    }
  }

  return {
    valid: signatureValid && digestValid && artifactsValid && part11Valid && errors.length === 0,
    signatureValid,
    digestValid,
    artifactsValid,
    part11Valid,
    computedCanonicalDigestSha256,
    mismatchedArtifacts,
    missingPart11Fields: part11Check.missingFields,
    errors,
  };
}
