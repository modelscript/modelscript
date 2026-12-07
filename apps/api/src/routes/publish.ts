// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import multer from "multer";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import semver from "semver";
import yauzl from "yauzl";

import type { ManufacturingManifestSection } from "@modelscript/runtime";
import type { LibraryDatabase } from "../database.js";
import type { JobQueue } from "../jobs.js";
import { matchesPackagePattern, requireAuth } from "../middleware/auth-middleware.js";
import { publishRateLimiter } from "../middleware/rate-limiter.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import type { FederationWorker } from "../services/federation-worker.js";
import { ConflictError, type LibraryStorage } from "../storage.js";
import { enforceExportCompliance } from "../util/compliance.js";
import { indexDataPackageResources } from "../util/datapackage-indexer.js";
import { logger } from "../util/logger.js";
import { verifyOidcPackageAuthorization, verifyOidcToken, type OidcAttestation } from "../util/oidc-verifier.js";
import { parsePackageMo } from "../util/package-mo.js";
import { scanPackageArchive } from "../util/package-scanner.js";
import { verifyPackageReleaseSignature } from "../util/package-signature.js";
import { extractManifestFromZip } from "../util/zip.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";

const uploadDir = process.env["UPLOAD_TEMP_DIR"] || path.join(os.tmpdir(), "modelscript-uploads");
try {
  fs.mkdirSync(uploadDir, { recursive: true });
} catch {
  // Upload temp directory may already exist
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (_req, _file, cb) => cb(null, uploadDir),
    filename: (_req, _file, cb) => {
      const uniqueSuffix = `${Date.now()}-${crypto.randomBytes(16).toString("hex")}.tmp`;
      cb(null, `upload-${uniqueSuffix}`);
    },
  }),
  limits: { fileSize: 100 * 1024 * 1024 },
});

function getSafeUploadPath(filePath: string | undefined): string | null {
  if (!filePath || typeof filePath !== "string") return null;
  const resolvedDir = path.resolve(uploadDir);
  const resolvedPath = path.resolve(filePath);
  if (!resolvedPath.startsWith(resolvedDir + path.sep)) {
    return null;
  }
  return resolvedPath;
}

function isValidPackageName(name: string): boolean {
  if (name.includes("..")) return false;
  return /^(@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/.test(name);
}

const STREAM_MAX_ENTRIES = 50_000;
const STREAM_MAX_SINGLE_FILE_BYTES = 50 * 1024 * 1024;
const STREAM_MAX_TOTAL_UNCOMPRESSED_BYTES = 250 * 1024 * 1024;
const STREAM_MAX_COMPRESSION_RATIO = 100;

/**
 * Streams and decompresses every non-directory entry in a zip buffer to verify
 * actual uncompressed sizes and compression ratios before committing a release.
 * Prevents spoofed-header zip bombs from bypassing header-only checks.
 */
async function validateZipDecompressionLimits(buffer: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error, zipfile?: yauzl.ZipFile) => {
      if (settled) return;
      settled = true;
      try {
        zipfile?.close();
      } catch {
        // Ignore close errors
      }
      reject(err);
    };

    yauzl.fromBuffer(buffer, { lazyEntries: true }, (err, zipfile) => {
      if (err || !zipfile) {
        fail(err ?? new Error("Failed to open zip archive for decompression validation"));
        return;
      }

      let entryCount = 0;
      let totalActualBytes = 0;

      zipfile.readEntry();

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (settled) return;
        entryCount += 1;
        if (entryCount > STREAM_MAX_ENTRIES) {
          fail(new Error(`Zip archive exceeds maximum entry count (${STREAM_MAX_ENTRIES})`), zipfile);
          return;
        }

        if (entry.uncompressedSize > STREAM_MAX_SINGLE_FILE_BYTES) {
          fail(new Error(`Zip entry "${entry.fileName}" exceeds maximum single-file size`), zipfile);
          return;
        }

        if (entry.fileName.endsWith("/")) {
          zipfile.readEntry();
          return;
        }

        zipfile.openReadStream(entry, (readErr, readStream) => {
          if (readErr || !readStream) {
            fail(readErr ?? new Error(`Failed to stream zip entry "${entry.fileName}"`), zipfile);
            return;
          }

          let entryActualBytes = 0;
          readStream.on("data", (chunk: Buffer) => {
            if (settled) return;
            entryActualBytes += chunk.length;
            totalActualBytes += chunk.length;

            if (entryActualBytes > STREAM_MAX_SINGLE_FILE_BYTES) {
              const sizeErr = new Error(`Zip entry "${entry.fileName}" exceeds maximum single-file size`);
              readStream.destroy(sizeErr);
              fail(sizeErr, zipfile);
              return;
            }
            if (totalActualBytes > STREAM_MAX_TOTAL_UNCOMPRESSED_BYTES) {
              const totalErr = new Error(
                `Zip archive exceeds maximum total uncompressed size (${STREAM_MAX_TOTAL_UNCOMPRESSED_BYTES / 1024 / 1024} MB)`,
              );
              readStream.destroy(totalErr);
              fail(totalErr, zipfile);
              return;
            }
            if (
              entryActualBytes > 0 &&
              (entry.compressedSize === 0 || entryActualBytes / entry.compressedSize > STREAM_MAX_COMPRESSION_RATIO)
            ) {
              const ratioErr = new Error(
                `Zip entry "${entry.fileName}" exceeds maximum compression ratio (${STREAM_MAX_COMPRESSION_RATIO}x)`,
              );
              readStream.destroy(ratioErr);
              fail(ratioErr, zipfile);
              return;
            }
          });

          readStream.on("end", () => {
            if (!settled) {
              zipfile.readEntry();
            }
          });

          readStream.on("error", (streamErr) => {
            fail(streamErr instanceof Error ? streamErr : new Error(String(streamErr)), zipfile);
          });
        });
      });

      zipfile.on("end", () => {
        if (settled) return;
        if (
          totalActualBytes > 10 * 1024 * 1024 &&
          totalActualBytes / (buffer.length || 1) > STREAM_MAX_COMPRESSION_RATIO
        ) {
          fail(new Error("Abnormal compression ratio detected during zip decompression (potential Zip Bomb)"), zipfile);
          return;
        }
        settled = true;
        resolve();
      });

      zipfile.on("error", (zipErr) => {
        fail(zipErr instanceof Error ? zipErr : new Error(String(zipErr)), zipfile);
      });
    });
  });
}

function resolvePackageParams(req: Request): { name: string; version: string; baseName: string } {
  const scope = req.params["scope"] as string | undefined;
  const nameParam = req.params["name"] as string | undefined;
  const version = (req.params["version"] as string | undefined) || "";

  if (scope && nameParam) {
    return { name: `${scope}/${nameParam}`, version, baseName: nameParam };
  }
  return { name: nameParam || "", version, baseName: nameParam || "" };
}

const RESERVED_CORE_NAMES = ["modelica", "complex", "sysml", "kerml", "openmodelica", "modelscript"];

function levenshteinDistance(a: string, b: string): number {
  const an = a.length;
  const bn = b.length;
  if (an === 0) return bn;
  if (bn === 0) return an;
  const matrix: number[][] = [];
  for (let i = 0; i <= bn; i++) {
    matrix[i] = new Array(an + 1).fill(0);
    matrix[i]![0] = i;
  }
  for (let j = 0; j <= an; j++) {
    matrix[0]![j] = j;
  }

  for (let i = 1; i <= bn; i++) {
    for (let j = 1; j <= an; j++) {
      if (b.charAt(i - 1) === a.charAt(j - 1)) {
        matrix[i]![j] = matrix[i - 1]![j - 1]!;
      } else {
        matrix[i]![j] = Math.min(matrix[i - 1]![j - 1]! + 1, matrix[i]![j - 1]! + 1, matrix[i - 1]![j]! + 1);
      }
    }
  }
  return matrix[bn]![an]!;
}

function findTyposquatConflict(packageName: string): string | null {
  const baseName = (
    packageName.startsWith("@") && packageName.includes("/") ? packageName.split("/")[1]! : packageName
  ).toLowerCase();

  for (const reserved of RESERVED_CORE_NAMES) {
    if (baseName !== reserved) {
      const dist = levenshteinDistance(baseName, reserved);
      if (dist <= 2 && Math.abs(baseName.length - reserved.length) <= 2) {
        return reserved;
      }
    }
  }
  return null;
}

export function publishRouter(
  storage: LibraryStorage,
  jobQueue: JobQueue,
  database: LibraryDatabase,
  worker?: FederationWorker,
): Router {
  const router = createRouter();

  /**
   * Middleware that authenticates publish requests via ambient/keyless CI/CD OIDC tokens
   * or falls back to standard session/PAT authentication.
   */
  const authenticatePublishRequest = async (req: Request, res: Response, next: () => void): Promise<void> => {
    const oidcHeader = (req.headers["x-package-oidc-token"] || req.headers["x-oidc-token"]) as string | undefined;
    const authHeader = req.headers["authorization"];
    let candidateOidcToken = oidcHeader;

    // Detect if Authorization header carries an OIDC JWT (3 segments, not ms_pat_ / ms_bot_)
    if (!candidateOidcToken && authHeader?.startsWith("Bearer ")) {
      const rawBearer = authHeader.slice(7).trim();
      if (!rawBearer.startsWith("ms_pat_") && !rawBearer.startsWith("ms_bot_") && rawBearer.split(".").length === 3) {
        try {
          const payload = JSON.parse(Buffer.from(rawBearer.split(".")[1]!, "base64url").toString("utf-8"));
          if (
            payload.iss &&
            (payload.iss.includes("github") ||
              payload.iss.includes("gitlab") ||
              payload.iss.includes("circleci") ||
              payload.iss.includes("test"))
          ) {
            candidateOidcToken = rawBearer;
          }
        } catch {
          // Bearer token is not a JWT or has malformed payload; skip OIDC check
        }
      }
    }

    const expectedOidcAudience = (process.env["OIDC_AUDIENCE"] || "modelscript-registry")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    if (candidateOidcToken) {
      const oidcVerify = await verifyOidcToken(candidateOidcToken, { expectedAudience: expectedOidcAudience });
      if (!oidcVerify.valid || !oidcVerify.attestation) {
        res.status(401).json({
          error: `OIDC attestation verification failed: ${oidcVerify.error || "Invalid token"} (M3012)`,
          code: "M3012",
        });
        return;
      }

      (req as Request & { oidcAttestation?: OidcAttestation; isOidcAuth?: boolean }).oidcAttestation =
        oidcVerify.attestation;
      (req as Request & { isOidcAuth?: boolean }).isOidcAuth = true;
      if (!req.user) {
        // Resolve publisher from explicit provider+repository linkage; never fall back to repoOwner username matching
        const linkedRow = database.db
          ? (database.db
              .prepare(
                `SELECT user_id FROM linked_repos
                 WHERE LOWER(namespace || '/' || project) = LOWER(?)
                   AND LOWER(provider) = LOWER(?)
                 ORDER BY id ASC LIMIT 1`,
              )
              .get(oidcVerify.attestation.repository, oidcVerify.attestation.provider) as
              { user_id: number } | undefined)
          : undefined;
        const linkedUser = linkedRow ? database.getUserById(linkedRow.user_id) : undefined;
        const botUser =
          linkedUser ||
          database.getOrCreateCiBotUser({
            provider: oidcVerify.attestation.provider,
            repository: `${oidcVerify.attestation.provider}-ci-bot/ci`,
            actor: oidcVerify.attestation.actor,
          });
        req.user = {
          ...botUser,
          role: linkedUser ? botUser.account_type || "user" : botUser.account_type || "bot",
          accountType: linkedUser ? botUser.account_type || "user" : botUser.account_type || "bot",
        } as unknown as NonNullable<Request["user"]>;
      }
      next();
      return;
    }

    // Standard session / PAT / proxy auth
    requireAuth(req, res, () => {
      // If user also provided an explicit X-Package-OIDC-Token, verify and attach attestation
      if (oidcHeader) {
        verifyOidcToken(oidcHeader, { expectedAudience: expectedOidcAudience })
          .then((v) => {
            if (v.valid && v.attestation) {
              (req as Request & { oidcAttestation?: OidcAttestation }).oidcAttestation = v.attestation;
            }
            next();
          })
          .catch(() => next());
      } else {
        next();
      }
    });
  };

  /**
   * Pre-upload validation, immutability, token scope, and RBAC checks executed BEFORE
   * multer buffers up to 100 MB of multipart upload data.
   */
  const precheckPublishRequest = async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const { name, version } = resolvePackageParams(req);

      // 1. Validate parameters
      if (typeof name !== "string" || typeof version !== "string" || !isValidPackageName(name)) {
        res.status(400).json({ error: "Invalid library name or version format" });
        return;
      }

      if (!semver.valid(version)) {
        res.status(400).json({
          error: `Invalid semantic version: "${version}"`,
        });
        return;
      }

      // 1.1 Strict Package Immutability & Unpublish Tombstone Check: Fast-fail early
      if (database.isVersionUnpublished(name, version)) {
        res.status(409).json({
          error: `Package version '${name}@${version}' was previously unpublished and cannot be re-published (M4009).`,
        });
        return;
      }

      if ((await storage.existsAsync(name, version)) || database.getLibraryRelease(name, version)) {
        res.status(409).json({
          error: `Package version '${name}@${version}' already exists and is immutable (M4009). Published package versions cannot be modified or re-published.`,
        });
        return;
      }

      // Check token scope & package pattern if using an API token
      if (req.tokenScopes) {
        if (
          !req.tokenScopes.includes("*") &&
          !req.tokenScopes.includes("admin") &&
          !req.tokenScopes.includes("packages:publish")
        ) {
          res.status(403).json({ error: "Insufficient permissions: token lacks 'packages:publish' scope" });
          return;
        }
      }
      if (req.tokenPackagePattern && !matchesPackagePattern(name, req.tokenPackagePattern)) {
        res.status(403).json({
          error: `Insufficient permissions: token package pattern '${req.tokenPackagePattern}' does not permit publishing '${name}'`,
        });
        return;
      }

      // 1.5 Scoped namespace check to prevent dependency confusion attacks
      const isCoreReserved = /^(?:modelica|complex|modelscript|sysml)/i.test(name);
      const isScoped = name.startsWith("@");
      const reqUser = req.user as { username?: string; account_type?: string; role?: string } | undefined;
      const isOidcOnlyAuth = Boolean((req as Request & { isOidcAuth?: boolean }).isOidcAuth);
      const isAdmin =
        !isOidcOnlyAuth &&
        (req.user?.username === "admin" || reqUser?.account_type === "admin" || reqUser?.role === "admin");
      const isTestUnscopedAllowed =
        process.env["NODE_ENV"] === "test" && req.headers["x-test-allow-unscoped"] === "true";

      if (isCoreReserved && !isAdmin) {
        res.status(403).json({
          error: `Reserved package name '${name}' can only be published by system administrators.`,
        });
        return;
      }

      // Typosquatting defense against protected namespaces
      const typosquatConflict = findTyposquatConflict(name);
      if (typosquatConflict && !isAdmin) {
        res.status(403).json({
          error: `Package name '${name}' is suspiciously similar to protected core package '${typosquatConflict}' (M2006). Typosquatting defense is active.`,
          code: "M2006",
        });
        return;
      }

      if (!isScoped && !isTestUnscopedAllowed && !isAdmin) {
        const existing = database.getLibraryReleases(name);
        if (existing.length === 0) {
          res.status(403).json({
            error:
              "Unscoped package names are reserved for curated core libraries to prevent dependency confusion attacks. Please publish under a scoped namespace (e.g., '@username/packageName').",
          });
          return;
        }
      }

      // 1.6 RBAC / OIDC authorization check for scoped packages and package maintainership
      const oidcAttestation = (req as Request & { oidcAttestation?: OidcAttestation }).oidcAttestation;
      let oidcAuthorized = false;
      if (oidcAttestation) {
        const oidcAuth = verifyOidcPackageAuthorization(oidcAttestation, name, database);
        if (!oidcAuth.authorized && !isAdmin) {
          res.status(403).json({
            error:
              oidcAuth.reason ||
              `OIDC repository '${oidcAttestation.repository}' is not authorized to publish to package namespace '${name}' (M4012)`,
            code: "M4012",
          });
          return;
        }
        oidcAuthorized = oidcAuth.authorized;
      }

      if (req.user && !oidcAuthorized) {
        const authCheck = database.canUserPublishPackage(name, req.user.id);
        if (!authCheck.allowed) {
          res.status(403).json({ error: authCheck.reason || "Unauthorized to publish to this package namespace" });
          return;
        }
      }

      next();
    } catch (err) {
      next(err);
    }
  };

  /**
   * POST /api/v1/libraries/:name/:version
   * POST /api/v1/libraries/:scope/:name/:version
   *
   * Upload a versioned Modelica library as a zip file.
   * The library name and version are validated against the zip's root package.mo.
   * Requires authentication (API token or Keyless OIDC CI/CD ID token).
   */
  router.post(
    ["/:name/:version", "/:scope/:name/:version"],
    publishRateLimiter,
    authenticatePublishRequest,
    enforceExportCompliance(() => database),
    precheckPublishRequest,
    upload.single("file"),
    async (req: Request, res: Response): Promise<void> => {
      // Guarantee uploaded temp file cleanup even on early 400/403/409 validation returns
      const uploadedTempPath = getSafeUploadPath(req.file?.path);
      const cleanupUploadedTemp = () => {
        if (uploadedTempPath && fs.existsSync(uploadedTempPath)) {
          try {
            fs.unlinkSync(uploadedTempPath);
          } catch {
            // Best-effort cleanup of temporary upload archive
          }
        }
      };
      if (uploadedTempPath) {
        res.once("finish", cleanupUploadedTemp);
        res.once("close", cleanupUploadedTemp);
      }

      const { name, version, baseName } = resolvePackageParams(req);
      const oidcAttestation = (req as Request & { oidcAttestation?: OidcAttestation }).oidcAttestation;

      // 2. Validate file upload
      if (!req.file) {
        res.status(400).json({ error: "A zip file must be uploaded as the 'file' field" });
        return;
      }

      const tempUploadPath = getSafeUploadPath(req.file.path);
      try {
        const fileBuffer = req.file.buffer || (tempUploadPath ? await fs.promises.readFile(tempUploadPath) : null);
        if (!fileBuffer) {
          res.status(400).json({ error: "Failed to read uploaded archive content" });
          return;
        }

        // 2.5 Security Scan (Zip Slip, Zip Bomb, Executables, AST Prohibited calls)
        const scanResult = await scanPackageArchive(fileBuffer);
        if (!scanResult.valid) {
          database.logAudit({
            actorId: req.user?.id ?? null,
            action: "package_upload_quarantined",
            resourceType: "package",
            resourceId: `${name}@${version}`,
            ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
            details: { violations: scanResult.violations },
          });
          res.status(400).json({
            error: `Package upload rejected by security scanner: ${scanResult.quarantineReason}`,
            violations: scanResult.violations,
          });
          return;
        }

        // 2.6 Full streaming zip decompression/size validation (catches spoofed headers before storing)
        await validateZipDecompressionLimits(fileBuffer);

        // Compute cryptographic SHA-256 CAS content hash
        const actualSha256 = crypto.createHash("sha256").update(fileBuffer).digest("hex");
        const actualContentHash = `sha256:${actualSha256}`;

        const clientContentHash = (req.body?.contentHash || req.headers["x-content-sha256"]) as string | undefined;
        if (clientContentHash) {
          const expected = clientContentHash.toLowerCase().replace(/^sha256:/, "");
          if (expected !== actualSha256) {
            res.status(400).json({
              error: `Content hash mismatch: client specified ${clientContentHash}, but computed hash is ${actualContentHash}. Package archive may be corrupted or tampered (M3010).`,
              computedHash: actualContentHash,
            });
            return;
          }
        }

        const signature = (req.body?.signature || req.headers["x-package-signature"]) as string | undefined;
        const explicitPublicKey = (req.body?.publicKey || req.headers["x-package-public-key"]) as string | undefined;
        const authorUser = req.user?.id ? database.getUserById(req.user.id) : undefined;
        const isStrictSigning = Boolean(authorUser?.signing_policy_strict);

        if (signature) {
          const sigVerifyResult = verifyPackageReleaseSignature({
            contentHash: actualContentHash,
            signature,
            userId: req.user?.id,
            database,
            explicitPublicKey,
            packageName: name,
            packageVersion: version,
          });
          if (!sigVerifyResult.valid) {
            res.status(422).json({
              error: sigVerifyResult.error || "Cryptographic signature verification failed (M3011).",
              code: "M3011",
            });
            return;
          }
        } else if (isStrictSigning) {
          res.status(422).json({
            error:
              "Strict signing policy is active for your account. All package releases must carry a valid cryptographic Ed25519 signature (M3011).",
            code: "M3011",
          });
          return;
        }

        // 3. Extract manifest (package.json, package.mo, or adapted native manifest) from the zip
        const manifestResult = await extractManifestFromZip(fileBuffer, {
          fallbackName: name,
          fallbackVersion: version,
        });
        let parsedName: string | null = null;
        let parsedVersion: string | null = null;

        if (manifestResult.type === "json") {
          try {
            const pkgJson = JSON.parse(manifestResult.content);
            parsedName = typeof pkgJson.name === "string" ? pkgJson.name : null;
            parsedVersion = typeof pkgJson.version === "string" ? pkgJson.version : "0.0.0";
          } catch {
            res.status(400).json({ error: "Invalid JSON syntax in package.json manifest" });
            return;
          }
        } else {
          const parsed = parsePackageMo(manifestResult.content);
          parsedName = parsed.name ?? null;
          parsedVersion = parsed.version || "0.0.0";
        }

        if (!parsedName) {
          res.status(400).json({
            error: `Could not determine the package name from ${manifestResult.type === "json" ? "package.json" : "package.mo"}`,
          });
          return;
        }

        // 5. Validate package name matches
        if (parsedName !== name && parsedName !== baseName) {
          res.status(400).json({
            error: `Package name mismatch: URL specifies "${name}" but manifest declares "${parsedName}"`,
          });
          return;
        }

        // 6. Validate version matches
        if (parsedVersion !== version) {
          res.status(400).json({
            error: `Version mismatch: URL specifies "${version}" but manifest declares "${parsedVersion}"`,
          });
          return;
        }

        if (database.isVersionUnpublished(name, version)) {
          res.status(409).json({
            error: `Package version '${name}@${version}' was previously unpublished and cannot be re-published (M4009).`,
          });
          return;
        }

        // 7. Store the library atomically and record verified release
        const filePath = await storage.store(name, version, fileBuffer);

        try {
          database.saveLibraryRelease({
            libraryName: name,
            libraryVersion: version,
            contentHash: actualContentHash,
            signature: signature ?? null,
            publishedBy: req.user?.id ?? null,
            oidcIssuer: oidcAttestation?.issuer ?? null,
            oidcSubject: oidcAttestation?.subject ?? null,
            oidcRepository: oidcAttestation?.repository ?? null,
            oidcWorkflowRef: oidcAttestation?.workflowRef ?? oidcAttestation?.workflow ?? null,
            oidcRunId: oidcAttestation?.runId ?? null,
          });
        } catch (releaseErr) {
          await storage.deleteAsync(name, version).catch(() => {});
          throw releaseErr;
        }

        // Assign dist-tag (default "latest", or custom tag such as "beta")
        const { id: packageId } = database.getOrCreatePackage(name);
        const explicitTag = req.body?.tag || req.query?.["tag"];
        const tag = String(explicitTag || "latest");
        if (explicitTag || tag !== "latest") {
          database.setDistTag(packageId, tag, version);
        } else {
          const currentLatest = database.getDistTags(packageId)["latest"];
          if (
            !currentLatest ||
            !semver.valid(currentLatest) ||
            !semver.valid(version) ||
            semver.gte(version, currentLatest)
          ) {
            database.setDistTag(packageId, "latest", version);
          }
        }

        // Record package version and metadata synchronously so packuments resolve immediately
        let initialManifestStr = JSON.stringify({ name, version });
        let initialDescription: string | null =
          typeof req.body?.description === "string" && req.body.description.trim() ? req.body.description.trim() : null;
        let initialLicense: string | null =
          typeof req.body?.license === "string" && req.body.license.trim() ? req.body.license.trim() : null;

        if (manifestResult.type === "json") {
          initialManifestStr = manifestResult.content;
          try {
            const pkgJson = JSON.parse(manifestResult.content) as Record<string, unknown>;
            if (!initialDescription && typeof pkgJson["description"] === "string") {
              initialDescription = pkgJson["description"];
            }
            if (!initialLicense && typeof pkgJson["license"] === "string") {
              initialLicense = pkgJson["license"];
            }
          } catch {
            // ignore
          }
        } else {
          const parsed = parsePackageMo(manifestResult.content);
          if (!initialDescription && parsed.description) {
            initialDescription = parsed.description;
          }
          initialManifestStr = JSON.stringify({
            name,
            version,
            description: initialDescription ?? undefined,
            license: initialLicense ?? undefined,
          });
        }

        const isLatest = database.getDistTags(packageId)["latest"] === version;
        if (isLatest && (initialDescription || initialLicense)) {
          database.updatePackageMeta(packageId, {
            description: initialDescription,
            license: initialLicense,
          });
        }

        let versionId = database.getPackageVersion(packageId, version)?.id;
        if (!versionId) {
          const shasum = crypto.createHash("sha1").update(fileBuffer).digest("hex");
          const tarballIntegrity = `sha512-${crypto.createHash("sha512").update(fileBuffer).digest("base64")}`;
          versionId = database.storePackageVersion(
            packageId,
            version,
            filePath,
            shasum,
            tarballIntegrity,
            fileBuffer.length,
            initialManifestStr,
            null,
            req.user?.id ?? null,
          );
        }

        // 8. Extract the zip to disk (I/O-bound, fine in main thread)
        const libraryPath = await storage.extractLibrary(name, version);

        // 8.5 Synchronously index any declared Data Package resources (datapackage.json / CSV / Parquet / CAS pointers)
        try {
          await indexDataPackageResources(database, versionId, libraryPath, initialManifestStr);
        } catch (dpErr) {
          logger.warn(`[publish] Non-fatal error indexing Data Package resources for ${name}@${version}`, {
            error: dpErr,
          });
        }

        // 8.6 Synchronously index any declared manufacturing UMP/material/tool capability metadata
        try {
          const parsedMfgManifest = JSON.parse(initialManifestStr) as Record<string, unknown>;
          const mfg = parsedMfgManifest["manufacturing"] as ManufacturingManifestSection | undefined;
          if (mfg && typeof mfg === "object" && typeof mfg.kind === "string") {
            database.upsertManufacturingCapability(name, version, mfg);
          }
        } catch (mfgErr) {
          logger.warn(`[publish] Non-fatal error indexing manufacturing capability for ${name}@${version}`, {
            error: mfgErr,
          });
        }

        // 9. Enqueue background processing in a child process.
        //    fork() creates a separate Node.js process that inherits tsx's module resolution,
        //    so the main API event loop stays completely unblocked.
        const jobKey = `${name}@${version}`;
        const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
        const workerScript = fileURLToPath(new URL(`../publish-worker${ext}`, import.meta.url));
        jobQueue.enqueueProcess(
          jobKey,
          workerScript,
          {
            name,
            version,
            libraryPath,
            storageDir: storage.dataDir,
            dbDir: database.dbDir,
          },
          { priority: "high" },
        );

        database.logAudit({
          actorId: req.user?.id ?? null,
          action: "package_published",
          resourceType: "package",
          resourceId: `${name}@${version}`,
          ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
          details: {
            contentHash: actualContentHash,
            totalFiles: scanResult.totalFiles,
            oidc: oidcAttestation
              ? {
                  repository: oidcAttestation.repository,
                  workflow: oidcAttestation.workflow,
                  runId: oidcAttestation.runId,
                }
              : undefined,
          },
        });

        if (req.user?.id) {
          database.createNotification(req.user.id, req.user.id, "package_published", null, {
            packageName: name,
            packageVersion: version,
            distTag: tag,
            totalFiles: scanResult.totalFiles,
          });
        }

        // Broadcast ActivityPub Package Release Activity
        if (req.user?.id) {
          try {
            const author = database.getUserFederationInfo(req.user.id);
            if (author && author.actor_url) {
              const publicUrl = process.env["PUBLIC_URL"] || "https://modelscript.net";
              const packageId = `${publicUrl}/libraries/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
              const releaseActivity = {
                "@context": ["https://www.w3.org/ns/activitystreams", { schema: "http://schema.org/" }],
                id: `${packageId}/activity`,
                type: "Create",
                actor: author.actor_url,
                published: new Date().toISOString(),
                to: ["https://www.w3.org/ns/activitystreams#Public"],
                cc: [`${author.actor_url}/followers`],
                object: {
                  id: packageId,
                  type: ["Document", "schema:SoftwareApplication"],
                  name,
                  version,
                  content: `Published ${name}@${version}`,
                  url: `${publicUrl}/packages/${encodeURIComponent(name)}`,
                  downloadUrl: `${publicUrl}/api/v1/libraries/${encodeURIComponent(name)}/${encodeURIComponent(version)}`,
                  checksum: actualContentHash,
                  packageType: "modelica",
                  license: req.body?.license || null,
                  description: req.body?.description || null,
                },
              };

              const fedWorker = worker || (req.app?.locals?.["federationWorker"] as FederationWorker | undefined);
              if (fedWorker) {
                fedWorker.enqueueActivityBroadcast(releaseActivity, author.id);
              }
            }
          } catch (fedErr) {
            logger.error("Failed to broadcast package release activity", { error: fedErr });
          }
        }

        res.status(201).json({
          name,
          version,
          tag,
          message: `Library ${name}@${version} published successfully`,
          path: filePath,
          contentHash: actualContentHash,
          signature: signature ?? null,
          processing: "pending",
        });
      } catch (err) {
        if (err instanceof ConflictError) {
          res.status(409).json({ error: err.message });
          return;
        }
        const message = err instanceof Error ? err.message : "Internal server error";
        res.status(400).json({ error: message });
      } finally {
        if (tempUploadPath && fs.existsSync(tempUploadPath)) {
          try {
            fs.unlinkSync(tempUploadPath);
          } catch {
            // Best-effort cleanup of temporary upload archive
          }
        }
      }
    },
  );

  /**
   * DELETE /api/v1/libraries/:name/:version
   *
   * Remove a published library version from the registry.
   * Requires authentication.
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version", "/:scope/:name/:version"],
      summary: "Unpublish a package version",
      tags: ["packages"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Package version unpublished",
          schema: {
            type: "object",
            properties: {
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, res, send }) => {
      const { name, version } = resolvePackageParams(req);

      if (typeof name !== "string" || typeof version !== "string" || !isValidPackageName(name)) {
        res.status(400).json({ error: "Invalid library name or version format" });
        return;
      }

      if (!semver.valid(version)) {
        res.status(400).json({ error: `Invalid semantic version: "${version}"` });
        return;
      }

      if (req.tokenScopes) {
        if (
          !req.tokenScopes.includes("*") &&
          !req.tokenScopes.includes("admin") &&
          !req.tokenScopes.includes("packages:manage") &&
          !req.tokenScopes.includes("packages:yank")
        ) {
          res.status(403).json({
            error: "Insufficient permissions: token lacks 'packages:manage' or 'packages:yank' scope",
          });
          return;
        }
      }
      if (req.tokenPackagePattern && !matchesPackagePattern(name, req.tokenPackagePattern)) {
        res.status(403).json({
          error: `Insufficient permissions: token package pattern '${req.tokenPackagePattern}' does not permit unpublishing '${name}'`,
        });
        return;
      }

      // Check if user has owner/admin permission to unpublish this package
      if (!database.canUserAdministerPackage(name, req.user!.id)) {
        res.status(403).json({ error: "You do not have permission to unpublish this package" });
        return;
      }

      // Check if the library version exists
      if (!(await storage.existsAsync(name, version))) {
        res.status(404).json({ error: `Library ${name}@${version} not found` });
        return;
      }

      // Immutability & supply-chain protection: disallow permanent unpublish after 72h or if packages depend on it
      const reqUser = req.user as { username?: string; account_type?: string; role?: string } | undefined;
      const isAdmin = req.user?.username === "admin" || reqUser?.account_type === "admin" || reqUser?.role === "admin";
      const release = database.getLibraryRelease(name, version);
      if (!isAdmin && release?.published_at) {
        const ageMs = Date.now() - new Date(release.published_at).getTime();
        const UNPUBLISH_WINDOW_MS = 72 * 60 * 60 * 1000;
        if (Number.isFinite(ageMs) && ageMs > UNPUBLISH_WINDOW_MS) {
          res.status(403).json({
            error: `Package version '${name}@${version}' was published more than 72 hours ago and cannot be permanently unpublished. Use 'msx yank' or 'msx deprecate' instead.`,
          });
          return;
        }
      }
      if (!isAdmin) {
        const dependents = database.getReverseDependencies(name);
        if (dependents.length > 0) {
          res.status(409).json({
            error: `Cannot permanently unpublish '${name}@${version}' because ${dependents.length} package(s) depend on '${name}'. Use 'msx yank' or 'msx deprecate' instead.`,
          });
          return;
        }
      }

      // Remove from database and record unpublish tombstone
      database.deleteLibrary(name, version);
      database.recordUnpublishedVersion(name, version, req.user?.id ?? null);

      // Remove from storage (zip, SVGs, extracted files)
      await storage.deleteAsync(name, version);

      database.logAudit({
        actorId: req.user?.id ?? null,
        action: "package_unpublished",
        resourceType: "package",
        resourceId: `${name}@${version}`,
        ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
      });

      // Broadcast ActivityPub Package Tombstone Activity
      if (req.user?.id) {
        try {
          const author = database.getUserFederationInfo(req.user.id);
          if (author && author.actor_url) {
            const publicUrl = process.env["PUBLIC_URL"] || "https://modelscript.net";
            const packageId = `${publicUrl}/libraries/${encodeURIComponent(name)}/${encodeURIComponent(version)}`;
            const tombstoneActivity = {
              "@context": "https://www.w3.org/ns/activitystreams",
              id: `${packageId}#delete`,
              type: "Delete",
              actor: author.actor_url,
              to: ["https://www.w3.org/ns/activitystreams#Public"],
              object: {
                id: packageId,
                type: "Tombstone",
                formerType: "schema:SoftwareApplication",
                deleted: new Date().toISOString(),
              },
            };

            const fedWorker = worker || (req.app?.locals?.["federationWorker"] as FederationWorker | undefined);
            if (fedWorker) {
              fedWorker.enqueueActivityBroadcast(tombstoneActivity, author.id);
            }
          }
        } catch (fedErr) {
          logger.error("Failed to broadcast package tombstone activity", { error: fedErr });
        }
      }

      send(200, { message: `Library ${name}@${version} has been unpublished` });
    },
  );

  return router;
}
