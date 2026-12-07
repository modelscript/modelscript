// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  AiGovernancePolicy,
  FederatedMemoryShardRelease,
  FederatedVerificationAttestation,
} from "@modelscript/runtime";
import type { NextFunction, Request, Response } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase, PostVisibility } from "../../database.js";
import { pinRemoteActorSigningKeys } from "../../services/git-sync/federation-signing.js";
import { sendSignedGetRequest } from "../../util/activitypub-crypto.js";
import { logger } from "../../util/logger.js";
import { assertSafePublicUrl, safePublicFetch } from "../../util/ssrf.js";
import { isFederationDisabled } from "../../util/tier-presets.js";

export function isNodeFederationDisabled(db?: LibraryDatabase): boolean {
  const settings = db?.getInstanceSettings();
  return isFederationDisabled(settings);
}

export function createRequireFederationEnabled(db: LibraryDatabase) {
  return (_req: Request, res: Response, next: NextFunction) => {
    if (isNodeFederationDisabled(db)) {
      res.status(403).json({ error: "Federation is disabled on this node." });
      return;
    }
    next();
  };
}

export function inferVisibilityFromAddressing(
  obj: Record<string, unknown>,
  parentActivity?: Record<string, unknown>,
): PostVisibility {
  const toRaw = obj["to"] ?? parentActivity?.["to"];
  const ccRaw = obj["cc"] ?? parentActivity?.["cc"];
  const toArr = Array.isArray(toRaw) ? toRaw.map(String) : typeof toRaw === "string" ? [toRaw] : [];
  const ccArr = Array.isArray(ccRaw) ? ccRaw.map(String) : typeof ccRaw === "string" ? [ccRaw] : [];

  const isPublicUri = (u: string) =>
    u === "https://www.w3.org/ns/activitystreams#Public" || u === "as:Public" || u === "Public";

  if (toArr.some(isPublicUri)) {
    return "public";
  }
  if (ccArr.some(isPublicUri)) {
    return "unlisted";
  }
  if ([...toArr, ...ccArr].some((u) => u.endsWith("/followers"))) {
    return "followers";
  }
  if (toArr.length > 0 || ccArr.length > 0) {
    return "direct";
  }
  return "public";
}

export function buildAddressingForVisibility(
  visibility: PostVisibility,
  actorUrl: string,
  mentionedActorUrls: string[] = [],
): { to: string[]; cc: string[] } {
  const publicUri = "https://www.w3.org/ns/activitystreams#Public";
  const followersUri = `${actorUrl}/followers`;
  switch (visibility) {
    case "unlisted":
      return {
        to: [followersUri],
        cc: [publicUri, ...mentionedActorUrls],
      };
    case "followers":
      return {
        to: [followersUri],
        cc: [...mentionedActorUrls],
      };
    case "direct":
      return {
        to: [...mentionedActorUrls],
        cc: [],
      };
    case "public":
    default:
      return {
        to: [publicUri],
        cc: [followersUri, ...mentionedActorUrls],
      };
  }
}

export interface ArtifactAttachmentInput {
  id: number | string;
  title?: string | null | undefined;
  view_type: string;
  source_type?: string | null | undefined;
  view_config?: string | Record<string, unknown> | null | undefined;
  remote_origin_url?: string | null | undefined;
  thumbnail_url?: string | null | undefined;
}

export function serializeArtifactAttachment(
  artifact: ArtifactAttachmentInput | null | undefined,
  publicUrl: string,
): Record<string, unknown> | null {
  if (!artifact) return null;
  let parsedConfig: Record<string, unknown> = {};
  try {
    parsedConfig =
      typeof artifact.view_config === "string" ? JSON.parse(artifact.view_config) : artifact.view_config || {};
  } catch (err) {
    logger.warn("[Federation] Malformed artifact view_config JSON", {
      error: err instanceof Error ? err.message : String(err),
    });
  }

  const mimeMap: Record<string, string> = {
    "cad-step": "model/step",
    "3d-model": "model/gltf-binary",
    "simulation-plot": "application/vnd.vegalite.v5+json",
    chart: "application/vnd.vegalite.v5+json",
    "simulation-result": "application/vnd.vegalite.v5+json",
    "modelica-code": "text/x-modelica",
    fmu: "application/x-fmu",
    "cfd-result": "application/json",
    "fea-result": "application/json",
    "training-recipe": "application/vnd.modelscript.training-recipe+json",
    "memory-shard": "application/vnd.modelscript.memory-shard+json",
    "dataset-pretrain": "application/vnd.modelscript.dataset+json",
    "dataset-posttrain": "application/vnd.modelscript.dataset+json",
    pdf: "application/pdf",
    picture: "image/png",
    video: "video/mp4",
    audio: "audio/mpeg",
  };

  const mediaType = mimeMap[artifact.view_type] || "application/octet-stream";
  const url =
    (parsedConfig["url"] as string) ||
    artifact.remote_origin_url ||
    `${publicUrl}/api/v1/storage/artifacts/${artifact.id}`;

  const attachment: Record<string, unknown> = {
    type: "Document",
    mediaType,
    name: artifact.title || `artifact-${artifact.id}`,
    url,
    viewType: artifact.view_type,
    sourceType: artifact.source_type,
    viewConfig: parsedConfig,
  };

  const thumb = artifact.thumbnail_url || (parsedConfig["thumbnailUrl"] as string);
  if (thumb) {
    attachment["icon"] = {
      type: "Image",
      url: thumb,
    };
  }

  return attachment;
}

export const MODELSCRIPT_CONTROL_PLANE_NS = "https://modelscript.org/ns/network#";

const MODELSCRIPT_JSONLD_CONTEXT = {
  msnet: MODELSCRIPT_CONTROL_PLANE_NS,
  MemoryShardRelease: "msnet:MemoryShardRelease",
  DatasetRelease: "msnet:DatasetRelease",
  TrainingRecipeRelease: "msnet:TrainingRecipeRelease",
  VerificationAttestation: "msnet:VerificationAttestation",
  originNode: "msnet:originNode",
  packageName: "msnet:packageName",
  version: "msnet:version",
  embedderId: "msnet:embedderId",
  embedderHash: "msnet:embedderHash",
  manifestCid: "msnet:manifestCid",
  mirrorUrl: { "@id": "msnet:mirrorUrl", "@type": "@id" },
  signerPubkey: "msnet:signerPubkey",
  aiGovernance: "msnet:aiGovernance",
  formalCertSummary: "msnet:formalCertSummary",
  targetReleaseId: { "@id": "msnet:targetReleaseId", "@type": "@id" },
  verifierNode: "msnet:verifierNode",
  verifierPubkey: "msnet:verifierPubkey",
  passedGates: "msnet:passedGates",
  verifiedAtIso: "msnet:verifiedAtIso",
};

type ModelScriptControlPlaneObjectType = FederatedMemoryShardRelease["type"] | FederatedVerificationAttestation["type"];

export type ParseInboundMlControlPlaneResult =
  | {
      matched: false;
      valid: false;
    }
  | {
      matched: true;
      valid: false;
      error: string;
    }
  | {
      matched: true;
      valid: true;
      kind: "release";
      release: FederatedMemoryShardRelease;
      proof?: Record<string, unknown> | undefined;
    }
  | {
      matched: true;
      valid: true;
      kind: "attestation";
      attestation: FederatedVerificationAttestation;
      proof?: Record<string, unknown> | undefined;
    };

function normalizeModelScriptControlPlaneType(rawType: unknown): ModelScriptControlPlaneObjectType | null {
  const candidates = Array.isArray(rawType) ? rawType : typeof rawType === "string" ? [rawType] : [];
  for (const entry of candidates) {
    if (typeof entry !== "string") continue;
    const trimmed = entry.trim();
    if (trimmed === "msnet:MemoryShardRelease" || trimmed === `${MODELSCRIPT_CONTROL_PLANE_NS}MemoryShardRelease`) {
      return "msnet:MemoryShardRelease";
    }
    if (trimmed === "msnet:DatasetRelease" || trimmed === `${MODELSCRIPT_CONTROL_PLANE_NS}DatasetRelease`) {
      return "msnet:DatasetRelease";
    }
    if (
      trimmed === "msnet:TrainingRecipeRelease" ||
      trimmed === `${MODELSCRIPT_CONTROL_PLANE_NS}TrainingRecipeRelease`
    ) {
      return "msnet:TrainingRecipeRelease";
    }
    if (
      trimmed === "msnet:VerificationAttestation" ||
      trimmed === `${MODELSCRIPT_CONTROL_PLANE_NS}VerificationAttestation`
    ) {
      return "msnet:VerificationAttestation";
    }
  }
  return null;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function parseGateSummary(raw: unknown): { gate1: boolean; gate2: boolean; gate3: boolean; gate4: boolean } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj["gate1"] !== "boolean" ||
    typeof obj["gate2"] !== "boolean" ||
    typeof obj["gate3"] !== "boolean" ||
    typeof obj["gate4"] !== "boolean"
  ) {
    return null;
  }
  return {
    gate1: obj["gate1"],
    gate2: obj["gate2"],
    gate3: obj["gate3"],
    gate4: obj["gate4"],
  };
}

function parseAiGovernancePolicy(raw: unknown): AiGovernancePolicy | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj["allowRag"] !== "boolean" ||
    typeof obj["allowPretrain"] !== "boolean" ||
    typeof obj["allowPosttrain"] !== "boolean"
  ) {
    return null;
  }
  const tenantScope = obj["tenantScope"];
  if (tenantScope !== "public" && tenantScope !== "org" && tenantScope !== "project-private") {
    return null;
  }
  if (obj["license"] !== undefined && typeof obj["license"] !== "string") {
    return null;
  }
  if (obj["reciprocalTrainingLicense"] !== undefined && typeof obj["reciprocalTrainingLicense"] !== "string") {
    return null;
  }
  if (obj["attributionRequired"] !== undefined && typeof obj["attributionRequired"] !== "boolean") {
    return null;
  }

  const policy: AiGovernancePolicy = {
    allowRag: obj["allowRag"],
    allowPretrain: obj["allowPretrain"],
    allowPosttrain: obj["allowPosttrain"],
    tenantScope,
  };
  if (obj["license"] !== undefined) {
    policy.license = obj["license"];
  }
  if (obj["reciprocalTrainingLicense"] !== undefined) {
    policy.reciprocalTrainingLicense = obj["reciprocalTrainingLicense"];
  }
  if (obj["attributionRequired"] !== undefined) {
    policy.attributionRequired = obj["attributionRequired"];
  }
  return policy;
}

/**
 * Serializes a signed ML control-plane release (`memory-shard`, `dataset-*`, or `training-recipe`)
 * into a compliant ActivityStreams 2.0 `Create` JSON-LD payload under `https://modelscript.org/ns/network#`.
 * Heavy Parquet/DiskANN blobs are never embedded inline; peers replicate them asynchronously via `mirrorUrl`.
 */
export function serializeMlReleaseActivity(
  release: FederatedMemoryShardRelease,
  actorUrl: string,
  proof?: Record<string, unknown>,
): Record<string, unknown> {
  const published = new Date().toISOString();
  const normalizedId = release.id.replace(/\/$/, "");
  const addressing = buildAddressingForVisibility("public", actorUrl);

  const object: Record<string, unknown> = {
    id: release.id,
    type: release.type,
    attributedTo: actorUrl,
    originNode: release.originNode,
    packageName: release.packageName,
    version: release.version,
    manifestCid: release.manifestCid,
    mirrorUrl: release.mirrorUrl,
    signerPubkey: release.signerPubkey,
    aiGovernance: { ...release.aiGovernance },
    formalCertSummary: {
      gate1: Boolean(release.formalCertSummary.gate1),
      gate2: Boolean(release.formalCertSummary.gate2),
      gate3: Boolean(release.formalCertSummary.gate3),
      gate4: Boolean(release.formalCertSummary.gate4),
    },
  };

  if (release.embedderId !== undefined) {
    object["embedderId"] = release.embedderId;
  }
  if (release.embedderHash !== undefined) {
    object["embedderHash"] = release.embedderHash;
  }
  if (proof) {
    object["proof"] = proof;
  }

  return {
    "@context": [
      "https://www.w3.org/ns/activitystreams",
      ...(proof ? ["https://w3id.org/security/data-integrity/v1"] : []),
      MODELSCRIPT_JSONLD_CONTEXT,
    ],
    id: `${normalizedId}/activity`,
    type: "Create",
    actor: actorUrl,
    published,
    to: addressing.to,
    cc: addressing.cc,
    object,
  };
}

/**
 * Serializes an independent peer `msnet:VerificationAttestation` into a compliant
 * ActivityStreams 2.0 `Create` JSON-LD payload.
 */
export function serializeVerificationAttestationActivity(
  attestation: FederatedVerificationAttestation,
  actorUrl: string,
  proof?: Record<string, unknown>,
): Record<string, unknown> {
  const digest = crypto
    .createHash("sha256")
    .update(`${attestation.targetReleaseId}:${attestation.manifestCid}:${attestation.verifiedAtIso}`)
    .digest("hex")
    .slice(0, 24);
  const attestationId = `${actorUrl.replace(/\/$/, "")}/attestations/${digest}`;
  const addressing = buildAddressingForVisibility("public", actorUrl);

  const object: Record<string, unknown> = {
    id: attestationId,
    type: "msnet:VerificationAttestation",
    attributedTo: actorUrl,
    targetReleaseId: attestation.targetReleaseId,
    manifestCid: attestation.manifestCid,
    verifierNode: attestation.verifierNode,
    verifierPubkey: attestation.verifierPubkey,
    passedGates: {
      gate1: Boolean(attestation.passedGates.gate1),
      gate2: Boolean(attestation.passedGates.gate2),
      gate3: Boolean(attestation.passedGates.gate3),
      gate4: Boolean(attestation.passedGates.gate4),
    },
    verifiedAtIso: attestation.verifiedAtIso,
  };

  if (proof) {
    object["proof"] = proof;
  }

  return {
    "@context": [
      "https://www.w3.org/ns/activitystreams",
      ...(proof ? ["https://w3id.org/security/data-integrity/v1"] : []),
      MODELSCRIPT_JSONLD_CONTEXT,
    ],
    id: `${attestationId}/activity`,
    type: "Create",
    actor: actorUrl,
    published: attestation.verifiedAtIso,
    to: addressing.to,
    cc: addressing.cc,
    object,
  };
}

/**
 * Parses and validates an inbound ActivityPub `Create` activity carrying an ML control-plane object
 * (`msnet:MemoryShardRelease`, `msnet:DatasetRelease`, `msnet:TrainingRecipeRelease`, or
 * `msnet:VerificationAttestation`).
 */
export function parseInboundMlControlPlaneActivity(
  activity: Record<string, unknown>,
): ParseInboundMlControlPlaneResult {
  if (!activity || typeof activity !== "object" || Array.isArray(activity)) {
    return { matched: false, valid: false };
  }
  if (activity["type"] !== "Create") {
    return { matched: false, valid: false };
  }
  const rawObj = activity["object"];
  if (!rawObj || typeof rawObj !== "object" || Array.isArray(rawObj)) {
    return { matched: false, valid: false };
  }

  const obj = rawObj as Record<string, unknown>;
  const normalizedType = normalizeModelScriptControlPlaneType(obj["type"]);
  if (!normalizedType) {
    return { matched: false, valid: false };
  }

  const rawProof = obj["proof"];
  const proof =
    rawProof && typeof rawProof === "object" && !Array.isArray(rawProof)
      ? (rawProof as Record<string, unknown>)
      : undefined;

  if (!isNonEmptyString(obj["manifestCid"])) {
    return { matched: true, valid: false, error: "Missing or invalid manifestCid" };
  }
  const manifestCid = obj["manifestCid"].trim();

  if (normalizedType === "msnet:VerificationAttestation") {
    if (!isNonEmptyString(obj["targetReleaseId"])) {
      return { matched: true, valid: false, error: "Missing or invalid targetReleaseId" };
    }
    if (!isNonEmptyString(obj["verifierNode"])) {
      return { matched: true, valid: false, error: "Missing or invalid verifierNode" };
    }
    if (!isNonEmptyString(obj["verifierPubkey"])) {
      return { matched: true, valid: false, error: "Missing or invalid verifierPubkey" };
    }
    if (!isNonEmptyString(obj["verifiedAtIso"]) || Number.isNaN(Date.parse(obj["verifiedAtIso"]))) {
      return { matched: true, valid: false, error: "Missing or invalid verifiedAtIso timestamp" };
    }
    const passedGates = parseGateSummary(obj["passedGates"]);
    if (!passedGates) {
      return {
        matched: true,
        valid: false,
        error: "Invalid passedGates summary: gate1..gate4 must all be booleans",
      };
    }

    const attestation: FederatedVerificationAttestation = {
      type: "msnet:VerificationAttestation",
      targetReleaseId: obj["targetReleaseId"].trim(),
      manifestCid,
      verifierNode: obj["verifierNode"].trim(),
      verifierPubkey: obj["verifierPubkey"].trim(),
      passedGates,
      verifiedAtIso: obj["verifiedAtIso"].trim(),
    };

    return {
      matched: true,
      valid: true,
      kind: "attestation",
      attestation,
      ...(proof ? { proof } : {}),
    };
  }

  // Release object: msnet:MemoryShardRelease | msnet:DatasetRelease | msnet:TrainingRecipeRelease
  if (!isNonEmptyString(obj["id"])) {
    return { matched: true, valid: false, error: "Missing or invalid release id" };
  }
  if (!isNonEmptyString(obj["originNode"])) {
    return { matched: true, valid: false, error: "Missing or invalid originNode" };
  }
  if (!isNonEmptyString(obj["packageName"])) {
    return { matched: true, valid: false, error: "Missing or invalid packageName" };
  }
  if (!isNonEmptyString(obj["version"])) {
    return { matched: true, valid: false, error: "Missing or invalid version" };
  }
  if (!isNonEmptyString(obj["signerPubkey"])) {
    return { matched: true, valid: false, error: "Missing or invalid signerPubkey" };
  }
  if (!isNonEmptyString(obj["mirrorUrl"])) {
    return { matched: true, valid: false, error: "Missing or invalid mirrorUrl" };
  }

  const mirrorUrlRaw = obj["mirrorUrl"].trim();
  let safeMirrorUrl: URL;
  try {
    safeMirrorUrl = assertSafePublicUrl(mirrorUrlRaw);
  } catch (err) {
    return {
      matched: true,
      valid: false,
      error: `Unsafe mirrorUrl: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (safeMirrorUrl.protocol !== "https:") {
    return {
      matched: true,
      valid: false,
      error: `Unsafe mirrorUrl protocol '${safeMirrorUrl.protocol}': HTTPS is required`,
    };
  }

  if (obj["embedderId"] !== undefined && !isNonEmptyString(obj["embedderId"])) {
    return { matched: true, valid: false, error: "Invalid embedderId" };
  }
  if (obj["embedderHash"] !== undefined && !isNonEmptyString(obj["embedderHash"])) {
    return { matched: true, valid: false, error: "Invalid embedderHash" };
  }

  const aiGovernance = parseAiGovernancePolicy(obj["aiGovernance"]);
  if (!aiGovernance) {
    return { matched: true, valid: false, error: "Missing or invalid aiGovernance policy" };
  }

  const formalCertSummary = parseGateSummary(obj["formalCertSummary"]);
  if (!formalCertSummary) {
    return {
      matched: true,
      valid: false,
      error: "Invalid formalCertSummary: gate1..gate4 must all be booleans",
    };
  }

  const release: FederatedMemoryShardRelease = {
    type: normalizedType,
    id: obj["id"].trim(),
    originNode: obj["originNode"].trim(),
    packageName: obj["packageName"].trim(),
    version: obj["version"].trim(),
    manifestCid,
    mirrorUrl: safeMirrorUrl.href,
    signerPubkey: obj["signerPubkey"].trim(),
    aiGovernance,
    formalCertSummary,
  };
  if (isNonEmptyString(obj["embedderId"])) {
    release.embedderId = obj["embedderId"].trim();
  }
  if (isNonEmptyString(obj["embedderHash"])) {
    release.embedderHash = obj["embedderHash"].trim();
  }

  return {
    matched: true,
    valid: true,
    kind: "release",
    release,
    ...(proof ? { proof } : {}),
  };
}

export async function resolveActorHandle(
  handleOrUrl: string,
  db: LibraryDatabase,
): Promise<{
  user: ReturnType<LibraryDatabase["getUserById"]>;
  actor: Record<string, unknown>;
  actorUrl: string;
}> {
  if (isNodeFederationDisabled(db)) {
    throw new Error("Federation is disabled on this node.");
  }

  let actorUrl = handleOrUrl.trim();
  if (!actorUrl.startsWith("http://") && !actorUrl.startsWith("https://")) {
    const cleanHandle = actorUrl.startsWith("acct:")
      ? actorUrl.slice(5)
      : actorUrl.startsWith("@")
        ? actorUrl.slice(1)
        : actorUrl;
    const [userPart, domainPart] = cleanHandle.split("@");
    if (!userPart || !domainPart) {
      throw new Error("Invalid handle format. Expected username@domain");
    }

    const webfingerUrl = `https://${domainPart}/.well-known/webfinger?resource=acct:${encodeURIComponent(cleanHandle)}`;
    const wfRes = await safePublicFetch(webfingerUrl, {
      headers: { Accept: "application/jrd+json, application/json" },
    });

    if (!wfRes.ok) {
      throw new Error(`WebFinger lookup failed for ${cleanHandle}`);
    }

    const wfData = (await wfRes.json()) as {
      links?: { rel?: string | undefined; type?: string | undefined; href?: string | undefined }[] | undefined;
    };
    const selfLink = wfData.links?.find(
      (l) => l.rel === "self" && (l.type === "application/activity+json" || l.type === "application/ld+json"),
    );

    if (!selfLink || !selfLink.href) {
      throw new Error("No ActivityPub actor link found in WebFinger response");
    }
    actorUrl = selfLink.href;
  }

  // Fetch actor profile using signed GET (compatible with remote AUTHORIZED_FETCH)
  const publicUrl = process.env["PUBLIC_URL"] || "https://modelscript.net";
  const instanceKeys = db.getInstanceKeys();
  const actorRes = await sendSignedGetRequest(actorUrl, `${publicUrl}/actor#main-key`, instanceKeys.privateKey, db);

  if (!actorRes.ok) {
    throw new Error("Failed to fetch remote actor profile");
  }

  const actorProfile = (await actorRes.json()) as Record<string, unknown>;
  const remoteUser = db.getOrCreateRemoteUser(actorUrl, actorProfile);
  pinRemoteActorSigningKeys(actorUrl, actorProfile, db);

  return {
    user: db.getUserById(remoteUser.id),
    actor: actorProfile,
    actorUrl,
  };
}
