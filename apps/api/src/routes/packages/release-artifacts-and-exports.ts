// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { Router as createRouter } from "express";
import fs from "node:fs";
import path from "node:path";
import semver from "semver";

import {
  type AasxFileEntry,
  type CanonicalWorkspaceManifest,
  EXTENSION_TO_LANGUAGE_ID,
  getStdlibById,
  getStdlibCatalog,
  KparPackageAdapter,
  ManifestLensEngine,
  OpcAasxPackager,
  VariantResolver,
} from "@modelscript/exchange";
import type { LibraryDatabase } from "../../database.js";
import type { JobQueue } from "../../jobs.js";
import { optionalAuth } from "../../middleware/auth-middleware.js";
import { type InferSchema, registerTypedRoute } from "../../middleware/typed-route.js";
import type { LibraryStorage } from "../../storage.js";
import { getClientIp } from "../../util/client-ip.js";
import { getPackageVersionResources, resolveDataPackageLockfile } from "../../util/datapackage-indexer.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { scanPackageVulnerabilities } from "../../util/osv-scanner.js";
import { parsePackageMo } from "../../util/package-mo.js";
import { scanPackageArchive } from "../../util/package-scanner.js";
import { verifyPackageReleaseSignature } from "../../util/package-signature.js";
import { buildSpacePackageArchive, resolveInstallableSpace } from "../../util/space-as-package.js";
import { safePublicFetch } from "../../util/ssrf.js";
import { extractManifestFromZip, extractPackageMoFromZip } from "../../util/zip.js";
import { isValidPackageName } from "../packages-admin.js";
import { extractPkgAndVersion, isScopeInvalid, resolveCanonicalManifest } from "../packages-compliance.js";
import {
  cacheAndEnqueuePackage,
  createPackageAccessGuard,
  fetchUpstreamRegistry,
  getFederatedUpstreamCandidates,
  safePackageFileBase,
  safeUpstreamRegistryUrl,
  safeUpstreamUrl,
  walkDir,
  walkDirBuffer,
} from "./package-helpers.js";

const DOWNLOAD_DEDUP_WINDOW_MS = 60 * 60 * 1000; // 1 hour
const DOWNLOAD_DEDUP_MAX_ENTRIES = 50_000;
const recentDownloadKeys = new Map<string, number>();

/**
 * Deduplicates package download counter increments by `(ip, name, version)` within a
 * bounded 1-hour in-memory TTL cache to prevent repeated fetches from inflating stats.
 */
export function shouldRecordPackageDownload(req: Request, name: string, version: string, now = Date.now()): boolean {
  const ip = getClientIp(req);
  const key = `${ip}\0${name}\0${version}`;
  const lastSeen = recentDownloadKeys.get(key);
  if (lastSeen !== undefined && now - lastSeen < DOWNLOAD_DEDUP_WINDOW_MS) {
    return false;
  }

  if (recentDownloadKeys.has(key)) {
    recentDownloadKeys.delete(key);
  }

  if (recentDownloadKeys.size >= DOWNLOAD_DEDUP_MAX_ENTRIES) {
    // First prune expired entries, then evict oldest if still at capacity
    for (const [entryKey, ts] of recentDownloadKeys) {
      if (now - ts >= DOWNLOAD_DEDUP_WINDOW_MS) {
        recentDownloadKeys.delete(entryKey);
      }
      if (recentDownloadKeys.size < DOWNLOAD_DEDUP_MAX_ENTRIES) {
        break;
      }
    }
    while (recentDownloadKeys.size >= DOWNLOAD_DEDUP_MAX_ENTRIES) {
      const oldestKey = recentDownloadKeys.keys().next().value;
      if (oldestKey === undefined) break;
      recentDownloadKeys.delete(oldestKey);
    }
  }

  recentDownloadKeys.set(key, now);
  return true;
}

const PACKAGE_VERSION_DETAIL_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", required: true },
    version: { type: "string", required: true },
    kind: { type: "string" },
    spaceId: { type: "string" },
    description: { type: "string", nullable: true },
    license: { type: "string" },
    author: { type: "string" },
    profile: { type: "string" },
    resourcesCount: { type: "number" },
    resources: { type: "array", items: { type: "object", properties: {}, additionalProperties: true } },
    modelicaVersion: { type: "string", nullable: true },
    size: { type: "number", required: true },
    sha256: { type: "string" },
    fileCount: { type: "number" },
    files: {
      type: "array",
      items: {
        type: "object",
        properties: {
          path: { type: "string", required: true },
          size: { type: "number", required: true },
        },
      },
    },
    homepage: { type: "string" },
    contentHash: { type: "string" },
    signature: { type: "string" },
    publishedAt: { type: "string", nullable: true },
    domain: { type: "string" },
    tier: { type: "string" },
    upstream: { type: "object", properties: {}, additionalProperties: true },
    isDeprecated: { type: "boolean" },
    deprecationReason: { type: "string", nullable: true },
    isYanked: { type: "boolean" },
    yankReason: { type: "string", nullable: true },
    yankedAt: { type: "string", nullable: true },
    canManage: { type: "boolean" },
    oidcIssuer: { type: "string" },
    oidcSubject: { type: "string" },
    oidcRepository: { type: "string" },
    oidcWorkflowRef: { type: "string" },
    oidcRunId: { type: "string" },
    vulnerabilitiesCount: { type: "number" },
    vulnerabilities: { type: "array", items: { type: "object", properties: {}, additionalProperties: true } },
  },
} as const;

type PackageVersionDetailPayload = InferSchema<typeof PACKAGE_VERSION_DETAIL_SCHEMA>;

const skipInvalidScope: RequestHandler = (req, _res, next) => {
  if (isScopeInvalid(req)) {
    next("route");
    return;
  }
  next();
};

export function createReleaseArtifactsAndExportsRouter(
  storage: LibraryStorage,
  jobQueue: JobQueue,
  database: LibraryDatabase,
): Router {
  const router = createRouter();
  const packageAccessGuard = createPackageAccessGuard(database);

  /**
   * GET /api/v1/libraries/:name/:version
   * GET /api/v1/libraries/:scope/:name/:version
   *
   * Get details for a specific package version, including metadata parsed
   * from the zip's package.mo file.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version", "/:scope/:name/:version"],
      summary: "Get package release metadata for a specific version",
      tags: ["packages"],
      middleware: [skipInvalidScope, optionalAuth, packageAccessGuard],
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
          description: "Package release details and parsed metadata",
          schema: PACKAGE_VERSION_DETAIL_SCHEMA,
        },
      },
    },
    async ({ req, res, send }) => {
      const { name, version, remoteNode, remotePackageName } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string" || !isValidPackageName(name)) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      if (!semver.valid(version)) {
        res.status(400).json({ error: `Invalid semantic version: "${version}"` });
        return;
      }

      const file = await storage.readAsync(name, version);
      if (!file) {
        // Spaces act as first-class installable packages
        const resolvedSpace = resolveInstallableSpace(database, name, req.user?.id, req.user?.role === "admin");
        if (resolvedSpace && (version === resolvedSpace.version || version === "0.1.0")) {
          const archive = await buildSpacePackageArchive(database, resolvedSpace.space, version);
          send(200, {
            name: resolvedSpace.canonicalPackageName,
            version,
            kind: "space",
            spaceId: resolvedSpace.space.id,
            description: resolvedSpace.space.tagline || resolvedSpace.space.description || resolvedSpace.space.name,
            size: archive.buffer.length,
            sha256: archive.sha256,
            fileCount: archive.fileCount,
            files: archive.files,
            homepage: `https://modelscript.net/@${resolvedSpace.namespace}/@${resolvedSpace.slug}`,
            publishedAt: resolvedSpace.space.created_at ?? null,
          });
          return;
        }

        // FEDERATION: Proxy metadata from origin federated node (if specified) then configured upstream registries
        const candidates = getFederatedUpstreamCandidates(remoteNode, remotePackageName, name);
        for (const { registry: reg, pkgName } of candidates) {
          try {
            const upstreamUrl = safeUpstreamRegistryUrl(
              reg,
              `/api/v1/libraries/${encodeURIComponent(pkgName)}/${encodeURIComponent(version)}`,
            );
            const upstreamRes = await fetchUpstreamRegistry(upstreamUrl);
            if (upstreamRes.ok) {
              const data = (await upstreamRes.json()) as PackageVersionDetailPayload;
              send(200, data);
              return;
            }
          } catch {
            // Fall through to next upstream
          }
        }

        const catalogLib =
          getStdlibById(name) ??
          getStdlibCatalog().libraries.find(
            (l) => l.packageName === name && (l.version === version || semver.satisfies(l.version, version)),
          );
        if (catalogLib) {
          let author: string | undefined;
          if (catalogLib.upstream?.url) {
            try {
              const parsed = new URL(catalogLib.upstream.url);
              if (parsed.hostname === "github.com" || parsed.hostname === "www.github.com") {
                author = parsed.pathname.split("/").filter(Boolean)[0];
              }
            } catch {
              // ignore invalid URL
            }
          }

          send(200, {
            name,
            version,
            description: catalogLib.description,
            license: catalogLib.license,
            author,
            profile: "engineering-package",
            modelicaVersion: version,
            size: 0,
            domain: catalogLib.domain,
            tier: catalogLib.tier,
            upstream: catalogLib.upstream as Record<string, unknown> | undefined,
            isDeprecated: false,
            isYanked: false,
            canManage: false,
            vulnerabilitiesCount: 0,
            vulnerabilities: [],
          });
          return;
        }

        res.status(404).json({ error: `Package "${name}@${version}" not found` });
        return;
      }

      const release = database.getLibraryRelease(name, version);
      const contentHash = release?.content_hash || (await storage.getContentHashAsync(name, version));
      const canManage = Boolean(req.user && database.canUserManagePackage(name, req.user.id));

      const pkgRecord = database.getPackage(name);
      let manifestAuthor: unknown;
      let manifestLicense: string | undefined;
      let manifestProfile: string | undefined;
      if (pkgRecord) {
        const pkgVer = database.getPackageVersion(pkgRecord.id, version);
        if (pkgVer?.manifest) {
          try {
            const parsedManifest = JSON.parse(pkgVer.manifest) as {
              author?: unknown;
              license?: string;
              profile?: string;
            };
            manifestAuthor = parsedManifest.author;
            manifestLicense = parsedManifest.license;
            manifestProfile = parsedManifest.profile;
          } catch (err) {
            logger.warn("[Packages] Malformed stored manifest JSON", { name, version, error: err });
          }
        }
      }
      const resources = getPackageVersionResources(database, name, version);
      const resolvedProfile = manifestProfile ?? (resources.length > 0 ? "engineering-data-package" : undefined);
      const resolvedLicense = pkgRecord?.license ?? manifestLicense ?? undefined;
      const resolvedAuthor =
        typeof manifestAuthor === "string"
          ? manifestAuthor
          : typeof (manifestAuthor as { name?: string } | null)?.name === "string"
            ? (manifestAuthor as { name: string }).name
            : undefined;

      const osv = await scanPackageVulnerabilities(name, version);
      const oidcDetails = {
        oidcIssuer: release?.oidc_issuer ?? undefined,
        oidcSubject: release?.oidc_subject ?? undefined,
        oidcRepository: release?.oidc_repository ?? undefined,
        oidcWorkflowRef: release?.oidc_workflow_ref ?? undefined,
        oidcRunId: release?.oidc_run_id ?? undefined,
        vulnerabilitiesCount: osv.summary.total,
        vulnerabilities: osv.vulnerabilities as unknown as Array<Record<string, unknown>>,
      };

      if (pkgRecord?.description) {
        send(200, {
          name,
          version,
          description: pkgRecord.description,
          license: resolvedLicense,
          author: resolvedAuthor,
          profile: resolvedProfile,
          resourcesCount: resources.length,
          resources: resources.length > 0 ? (resources as unknown as Array<Record<string, unknown>>) : undefined,
          modelicaVersion: version,
          size: file.size,
          contentHash: contentHash || undefined,
          signature: release?.signature ?? undefined,
          publishedAt: release?.published_at ?? undefined,
          isDeprecated: Boolean(release?.is_deprecated),
          deprecationReason: release?.deprecation_reason ?? null,
          isYanked: Boolean(release?.is_yanked),
          yankReason: release?.yank_reason ?? null,
          yankedAt: release?.yanked_at ?? null,
          canManage,
          ...oidcDetails,
        });
        return;
      }

      try {
        const packageMoContent = await extractPackageMoFromZip(file.buffer, name);
        const parsed = parsePackageMo(packageMoContent);

        send(200, {
          name,
          version,
          description: parsed.description ?? pkgRecord?.description ?? null,
          license: resolvedLicense,
          author: resolvedAuthor,
          profile: resolvedProfile,
          resourcesCount: resources.length,
          resources: resources.length > 0 ? (resources as unknown as Array<Record<string, unknown>>) : undefined,
          modelicaVersion: parsed.version,
          size: file.size,
          contentHash: contentHash || undefined,
          signature: release?.signature ?? undefined,
          publishedAt: release?.published_at ?? undefined,
          isDeprecated: Boolean(release?.is_deprecated),
          deprecationReason: release?.deprecation_reason ?? null,
          isYanked: Boolean(release?.is_yanked),
          yankReason: release?.yank_reason ?? null,
          yankedAt: release?.yanked_at ?? null,
          canManage,
          ...oidcDetails,
        });
      } catch {
        // If we cannot parse package.mo from the zip (e.g. polyglot package.json or datapackage.json archive), return DB metadata
        send(200, {
          name,
          version,
          description: pkgRecord?.description ?? null,
          license: resolvedLicense,
          author: resolvedAuthor,
          profile: resolvedProfile,
          resourcesCount: resources.length,
          resources: resources.length > 0 ? (resources as unknown as Array<Record<string, unknown>>) : undefined,
          modelicaVersion: null,
          size: file.size,
          contentHash: contentHash || undefined,
          signature: release?.signature ?? undefined,
          publishedAt: release?.published_at ?? undefined,
          isDeprecated: Boolean(release?.is_deprecated),
          deprecationReason: release?.deprecation_reason ?? null,
          isYanked: Boolean(release?.is_yanked),
          yankReason: release?.yank_reason ?? null,
          yankedAt: release?.yanked_at ?? null,
          canManage,
          ...oidcDetails,
        });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/files
   * GET /api/v1/libraries/:scope/:name/:version/files
   *
   * Get all source files across all 44 languages extracted for a specific package version.
   * This allows the LSP to download all source files without a zip.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version/files", "/:scope/:name/:version/files"],
      summary: "Get extracted source files or file tree for a package version",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          stream: { type: "string", description: "Set to 'true' to stream files as NDJSON." },
          tree: { type: "string", description: "Set to 'true' to include file tree and primaryFile." },
        },
      } as const,
      responses: {
        200: {
          description: "Package files map and optional tree metadata",
          schema: {
            type: "object",
            properties: {
              name: { type: "string", required: true },
              version: { type: "string", required: true },
              primaryFile: { type: "string" },
              files: { type: "object", required: true, properties: {}, additionalProperties: { type: "string" } },
              tree: {
                type: "array",
                items: {
                  type: "object",
                  properties: {
                    path: { type: "string", required: true },
                    rawPath: { type: "string", required: true },
                    size: { type: "number", required: true },
                  },
                },
              },
            },
            additionalProperties: true,
          } as const,
        },
      },
    },
    async ({ req, res, query, send }): Promise<void> => {
      const { name, version } = extractPkgAndVersion(req);
      const isStream = query.stream === "true";
      const isTree = query.tree === "true";

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      let extractedDir = storage.getExtractedPath(name, version);
      if (!fs.existsSync(extractedDir) && (await storage.existsAsync(name, version))) {
        try {
          extractedDir = await storage.extractLibrary(name, version);
        } catch {
          // ignore
        }
      }
      if (!fs.existsSync(extractedDir)) {
        // FEDERATION: Proxy from upstream
        try {
          const qs = isStream ? "?stream=true" : isTree ? "?tree=true" : "";
          const upstreamUrl = safeUpstreamUrl(
            `/api/v1/libraries/${encodeURIComponent(name)}/${encodeURIComponent(version)}/files${qs}`,
          );

          const upstreamRes = await fetchUpstreamRegistry(upstreamUrl);
          if (upstreamRes.ok) {
            if (isStream && upstreamRes.body) {
              res.setHeader("Content-Type", "application/x-ndjson");
              const { Readable } = await import("node:stream");
              Readable.fromWeb(upstreamRes.body as import("stream/web").ReadableStream).pipe(res);
              return;
            } else {
              const data = (await upstreamRes.json()) as {
                name: string;
                version: string;
                primaryFile?: string;
                files: Record<string, string>;
                tree?: Array<{ path: string; rawPath: string; size: number }>;
              };
              send(200, data);
              return;
            }
          }
        } catch {
          // Fall through
        }

        res.status(404).json({ error: "Library not extracted" });
        return;
      }

      if (isTree) {
        const rawEntries: Array<{ rawPath: string; size: number; fullPath: string }> = [];
        const walkStats = (dir: string): void => {
          let dirEntries: fs.Dirent[];
          try {
            dirEntries = fs.readdirSync(dir, { withFileTypes: true });
          } catch {
            return;
          }
          dirEntries.sort((a, b) => a.name.localeCompare(b.name));
          for (const entry of dirEntries) {
            if (
              entry.name === ".git" ||
              entry.name === "symbols.bin" ||
              entry.name === "salsa-index.db" ||
              entry.name === "lsp-bundle.zip"
            ) {
              continue;
            }
            const fullPath = path.join(dir, entry.name);
            if (entry.isDirectory()) {
              walkStats(fullPath);
            } else if (entry.isFile()) {
              try {
                const st = fs.statSync(fullPath);
                const relPath = path.relative(extractedDir, fullPath).replace(/\\/g, "/");
                rawEntries.push({ rawPath: relPath, size: st.size, fullPath });
              } catch {
                // ignore
              }
            }
          }
        };
        walkStats(extractedDir);

        // Strip common single top-level wrapper folder (e.g. "Modelica/", "SysML/", "@scope__pkg/", or "@scope/pkg/")
        let stripPrefix = "";
        if (rawEntries.length > 0 && rawEntries.every((e) => e.rawPath.includes("/"))) {
          const firstParts = rawEntries[0]!.rawPath.split("/");
          const candidate1 = `${firstParts[0]!}/`;
          if (rawEntries.every((e) => e.rawPath.startsWith(candidate1))) {
            stripPrefix = candidate1;
            if (firstParts[0]!.startsWith("@") && firstParts.length > 2) {
              const candidate2 = `${firstParts[0]!}/${firstParts[1]!}/`;
              if (rawEntries.every((e) => e.rawPath.startsWith(candidate2))) {
                stripPrefix = candidate2;
              }
            }
          }
        }

        const tree = rawEntries.map((e) => ({
          path: stripPrefix && e.rawPath.startsWith(stripPrefix) ? e.rawPath.slice(stripPrefix.length) : e.rawPath,
          rawPath: e.rawPath,
          size: e.size,
        }));

        const isCodeEntry = (p: string): boolean =>
          /\.(mo|sysml|sysml2|kerml|msx|scad|step|stp|pscx|pslx|inp|cfg|spck|sim|calc|f90|c)$/i.test(p);
        const primaryFile =
          tree.find((t) => t.path === "package.mo")?.path ||
          tree.find((t) => !t.path.includes("/") && isCodeEntry(t.path))?.path ||
          tree.find((t) => isCodeEntry(t.path))?.path ||
          tree.find((t) => t.path === "modelscript.json" || t.path === "datapackage.json" || t.path === "package.json")
            ?.path ||
          tree.find((t) => /^readme\.(md|txt|rst)$/i.test(t.path))?.path ||
          tree[0]?.path ||
          "";

        const totalSize = rawEntries.reduce((acc, e) => acc + e.size, 0);
        const inlineAllText = rawEntries.length <= 120 && totalSize <= 1024 * 1024;
        const binaryExtRe = /\.(png|jpg|jpeg|gif|webp|ico|pdf|zip|gz|tar|wasm|bin|db|o|so|dll|dylib|exe|mat)$/i;

        const files: Record<string, string> = {};
        for (let i = 0; i < rawEntries.length; i++) {
          const raw = rawEntries[i]!;
          const mappedPath = tree[i]!.path;
          if (binaryExtRe.test(mappedPath) || raw.size > 512 * 1024) continue;
          const isRootOrPrimary =
            mappedPath === primaryFile ||
            !mappedPath.includes("/") ||
            mappedPath === "README.md" ||
            mappedPath === "modelscript.json" ||
            mappedPath === "package.json";
          if (inlineAllText || isRootOrPrimary) {
            try {
              files[mappedPath] = fs.readFileSync(raw.fullPath, "utf-8");
            } catch {
              // ignore unreadable file
            }
          }
        }

        send(200, { name, version, primaryFile, files, tree });
        return;
      }

      const isPolyglotSourceFile = (relPath: string): boolean => {
        const ext = path.extname(relPath).toLowerCase();
        return Boolean(EXTENSION_TO_LANGUAGE_ID[ext]) || ext === ".mo" || ext === ".sysml" || ext === ".kerml";
      };

      if (isStream) {
        res.setHeader("Content-Type", "application/x-ndjson");
        walkDir(extractedDir, (relPath, content) => {
          if (isPolyglotSourceFile(relPath)) {
            res.write(JSON.stringify({ [relPath]: content }) + "\n");
          }
        });
        res.end();
      } else {
        const files: Record<string, string> = {};
        walkDir(extractedDir, (relPath, content) => {
          if (isPolyglotSourceFile(relPath)) {
            files[relPath] = content;
          }
        });
        send(200, { name, version, files });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/download
   * GET /api/v1/libraries/:scope/:name/:version/download
   *
   * Download the zip file for a specific package version.
   */
  router.get(
    [
      "/:name/:version/download",
      "/:scope/:name/:version/download",
      "/:name/:version/archive.zip",
      "/:scope/:name/:version/archive.zip",
    ],
    optionalAuth,
    packageAccessGuard,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version, remoteNode, remotePackageName } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string" || !isValidPackageName(name)) {
        res.status(400).json({ error: "Valid package name and version are required" });
        return;
      }

      if (!semver.valid(version)) {
        res.status(400).json({ error: `Invalid semantic version: "${version}"` });
        return;
      }

      const safeFileBase = safePackageFileBase(name, version);
      const file = await storage.readAsync(name, version);
      if (!file) {
        // Spaces act as first-class installable packages — bundle the Space Git Vault on the fly
        const resolvedSpace = resolveInstallableSpace(database, name, req.user?.id, req.user?.role === "admin");
        if (resolvedSpace && (version === resolvedSpace.version || version === "0.1.0")) {
          const archive = await buildSpacePackageArchive(database, resolvedSpace.space, version);
          res.setHeader("Content-Type", "application/zip");
          res.setHeader("Content-Length", String(archive.buffer.length));
          res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}.zip"`);
          res.setHeader("ETag", `"sha256:${archive.sha256}"`);
          res.setHeader("X-Content-SHA256", `sha256:${archive.sha256}`);
          res.setHeader("X-ModelScript-Package-Kind", "space");
          res.send(archive.buffer);
          return;
        }

        if (process.env["AIRGAP_ENFORCED"] === "true") {
          res.status(404).json({ error: `Library ${name}@${version} not found locally (air-gapped mode enforced)` });
          return;
        }
        // FEDERATION: Proxy download from origin federated node (if specified) then configured upstream registries and cache in local CAS
        const candidates = getFederatedUpstreamCandidates(remoteNode, remotePackageName, name);
        for (const { registry: reg, pkgName } of candidates) {
          try {
            const upstreamUrl = safeUpstreamRegistryUrl(
              reg,
              `/api/v1/libraries/${encodeURIComponent(pkgName)}/${encodeURIComponent(version)}/download`,
            );
            const upstreamRes = await fetchUpstreamRegistry(upstreamUrl, { signal: AbortSignal.timeout(15_000) });
            if (upstreamRes.ok) {
              const contentLength = Number(upstreamRes.headers.get("content-length"));
              if (contentLength > 50 * 1024 * 1024) {
                res.status(502).json({ error: "Upstream package exceeds 50MB limit" });
                return;
              }
              const buffer = await upstreamRes.arrayBuffer();
              const nodeBuffer = Buffer.from(buffer);
              if (nodeBuffer.length > 50 * 1024 * 1024) {
                res.status(502).json({ error: "Upstream package exceeds 50MB limit" });
                return;
              }

              const scanResult = await scanPackageArchive(nodeBuffer);
              if (!scanResult.valid) {
                res.status(502).json({
                  error: `Upstream package failed security screening: ${scanResult.violations.join(", ")}`,
                });
                return;
              }

              const manifestResult = await extractManifestFromZip(nodeBuffer, {
                fallbackName: name,
                fallbackVersion: version,
              });
              let manifestName: string | undefined;
              if (manifestResult.type === "json") {
                try {
                  const parsed = JSON.parse(manifestResult.content);
                  manifestName = parsed?.name;
                } catch (err) {
                  logger.warn("[Packages] Malformed upstream manifest.json", { name, version, error: err });
                }
              } else if (manifestResult.type === "mo") {
                manifestName = parsePackageMo(manifestResult.content)?.name ?? undefined;
              }
              const baseName = name.includes("/") ? name.split("/")[1] : name;
              if (
                manifestName &&
                manifestName !== name &&
                manifestName !== remotePackageName &&
                manifestName !== baseName
              ) {
                res.status(502).json({
                  error: `Upstream package name mismatch: expected '${name}', found '${manifestName}'`,
                });
                return;
              }

              // Cache locally in CAS store only when package is tracked in local catalog, caller is verified, or in test mode
              const canPersistPullThrough =
                Boolean(database.getPackage(name)) || Boolean(req.user) || process.env["NODE_ENV"] === "test";
              if (canPersistPullThrough) {
                await cacheAndEnqueuePackage(storage, jobQueue, database, name, version, nodeBuffer);
              }

              res.setHeader("Content-Type", "application/zip");
              res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}.zip"`);
              res.setHeader("Content-Length", String(nodeBuffer.length));
              res.send(nodeBuffer);
              return;
            }
          } catch {
            // Fall through to next upstream registry
          }
        }

        // Fallback to stdlib catalog upstream download URLs
        const catalogLib =
          getStdlibById(name) ??
          getStdlibCatalog().libraries.find(
            (l) => l.packageName === name && (l.version === version || semver.satisfies(l.version, version)),
          );
        if (
          catalogLib?.upstream?.url ||
          catalogLib?.upstream?.fallbackUrl ||
          catalogLib?.upstream?.mirrorUrls?.length
        ) {
          const candidateUrls = [
            catalogLib.upstream.url,
            catalogLib.upstream.fallbackUrl,
            ...(catalogLib.upstream.mirrorUrls || []),
          ].filter(Boolean) as string[];

          for (const url of candidateUrls) {
            try {
              const fetchRes = await safePublicFetch(url, { signal: AbortSignal.timeout(60000) });
              if (!fetchRes.ok) continue;
              const buffer = await fetchRes.arrayBuffer();
              const nodeBuffer = Buffer.from(buffer);
              if (nodeBuffer.length === 0 || nodeBuffer.length > 100 * 1024 * 1024) continue;

              const scanResult = await scanPackageArchive(nodeBuffer);
              if (!scanResult.valid) {
                res.status(502).json({
                  error: `Upstream package failed security screening: ${scanResult.violations.join(", ")}`,
                });
                return;
              }

              await cacheAndEnqueuePackage(storage, jobQueue, database, name, version, nodeBuffer);

              res.setHeader("Content-Type", "application/zip");
              res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}.zip"`);
              res.setHeader("Content-Length", String(nodeBuffer.length));
              res.send(nodeBuffer);
              return;
            } catch {
              // Try next candidate URL
            }
          }
        }

        res.status(404).json({ error: `Package "${name}@${version}" not found in local store or upstream registries` });
        return;
      }

      const release = database.getLibraryRelease(name, version);
      if (release?.is_yanked && req.query["allowYanked"] !== "true") {
        res.status(410).json({
          error: `Package release "${name}@${version}" has been yanked: ${release.yank_reason || "No reason provided"}`,
          isYanked: true,
          yankReason: release.yank_reason ?? null,
          yankedAt: release.yanked_at ?? null,
        });
        return;
      }

      // Record download event for analytics (deduplicated per IP/package/version within 1h)
      if (shouldRecordPackageDownload(req, name, version)) {
        database.recordPackageDownload(name, version);
      }

      const contentHash = release?.content_hash || (await storage.getContentHashAsync(name, version));
      if (contentHash) {
        res.setHeader("ETag", `"${contentHash}"`);
        res.setHeader("X-Content-SHA256", contentHash);
        if (release?.signature) {
          res.setHeader("X-Package-Signature", release.signature);
          const releasePublicKey = (release as { public_key?: string | null }).public_key;
          if (releasePublicKey) {
            res.setHeader("X-Package-Public-Key", releasePublicKey.replace(/\r?\n/g, "\\n"));
          } else if (release.published_by) {
            try {
              const verified = verifyPackageReleaseSignature({
                contentHash,
                signature: release.signature,
                userId: release.published_by,
                database,
                packageName: name,
                packageVersion: version,
              });
              if (verified.valid && verified.signerPublicKey) {
                res.setHeader("X-Package-Public-Key", verified.signerPublicKey.replace(/\r?\n/g, "\\n"));
              }
            } catch {
              // Non-fatal: omit X-Package-Public-Key if key lookup fails
            }
          }
        }
      }

      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");

      const ifNoneMatch = req.headers["if-none-match"];
      if (ifNoneMatch && contentHash && (ifNoneMatch === `"${contentHash}"` || ifNoneMatch === contentHash)) {
        res.status(304).end();
        return;
      }

      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}.zip"`);
      res.setHeader("Content-Length", file.size);
      res.send(file.buffer);
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/symbols.bin
   * GET /api/v1/libraries/:scope/:name/:version/symbols.bin
   *
   * Fast pre-baked binary SymbolIndex endpoint for instant browser rehydration.
   */
  router.get(
    ["/:name/:version/symbols.bin", "/:scope/:name/:version/symbols.bin"],
    packageAccessGuard,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (!name || !version || !isValidPackageName(name) || !semver.valid(version)) {
        res.status(400).json({ error: "Valid package name and semantic version required" });
        return;
      }

      // Check if symbols.bin exists in the extracted library dir
      try {
        const extractedDir = await storage.extractLibrary(name, version);
        const symbolsPath = path.join(extractedDir, "symbols.bin");
        if (fs.existsSync(symbolsPath)) {
          let buffer = fs.readFileSync(symbolsPath);
          // Ensure MSYM header is present (4 bytes: 0x4D, 0x53, 0x59, 0x4D)
          if (
            buffer.length < 16 ||
            buffer[0] !== 0x4d ||
            buffer[1] !== 0x53 ||
            buffer[2] !== 0x59 ||
            buffer[3] !== 0x4d
          ) {
            // Wrap legacy raw symbol index with standard 16-byte MSYM header
            const header = Buffer.alloc(16);
            header.write("MSYM", 0, 4, "ascii");
            header.writeUInt16BE(1, 4); // schemaVersion: 1 (Big-Endian network order)
            header.writeUInt16BE(1, 6); // dialect: 1 (Modelica)
            header.writeUInt32BE(0, 8); // flags
            header.writeUInt32BE(buffer.length, 12); // payload length
            buffer = Buffer.concat([header, buffer]);
          }
          res.setHeader("Content-Type", "application/octet-stream");
          res.setHeader("X-ModelScript-Schema-Version", "1");
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          res.send(buffer);
          return;
        }
      } catch {
        // Fall through to 404
      }

      res.status(404).json({ error: `Pre-indexed symbols for "${name}@${version}" not found` });
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/manifest
   * GET /api/v1/libraries/:scope/:name/:version/manifest
   * Multi-projection manifest endpoint.
   * Supports ?lens=npm|aas|okh|kpar|datapackage|lockfile (default: npm) and optional ?variant=<variantId>.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version/manifest", "/:scope/:name/:version/manifest"],
      summary: "Project package metadata manifest across standards lenses (npm, aas, okh, kpar, datapackage, lockfile)",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          lens: { type: "string", enum: ["npm", "aas", "okh", "kpar", "datapackage", "lockfile"] as const },
          variant: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Projected package manifest",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    async ({ req, res, query, send }): Promise<void> => {
      const { name, version } = extractPkgAndVersion(req);
      const lens = query.lens || "npm";
      const variant = query.variant;

      if (!name || !version) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      try {
        if (lens === "lockfile") {
          send(200, resolveDataPackageLockfile(storage, database, name, version) as unknown as Record<string, unknown>);
          return;
        }
        const { manifest } = await resolveCanonicalManifest(storage, database, name, version);
        const { resolvedManifest } = VariantResolver.resolveVariant(manifest, variant);

        if (lens === "aas") {
          send(200, ManifestLensEngine.projectToAasJson(resolvedManifest) as unknown as Record<string, unknown>);
          return;
        }
        if (lens === "okh") {
          send(200, ManifestLensEngine.projectToOkhJson(resolvedManifest) as unknown as Record<string, unknown>);
          return;
        }
        if (lens === "kpar") {
          send(200, ManifestLensEngine.projectToKpar(resolvedManifest) as unknown as Record<string, unknown>);
          return;
        }
        if (lens === "datapackage") {
          send(
            200,
            ManifestLensEngine.projectToDataPackageJson(resolvedManifest) as unknown as Record<string, unknown>,
          );
          return;
        }
        send(200, ManifestLensEngine.projectToPackageJson(resolvedManifest) as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        logger.error("[PackagesRouter] Export/manifest error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to export package metadata") });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/export/kpar
   * GET /api/v1/libraries/:scope/:name/:version/export/kpar
   * Materialize and export an OMG SysML v2 / KerML compliant .kpar package archive
   * containing .meta.json, .Index.json, and all SysML/KerML/model files.
   */
  router.get(
    ["/:name/:version/export/kpar", "/:scope/:name/:version/export/kpar"],
    packageAccessGuard,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const variant = req.query["variant"] as string | undefined;

      if (!name || !version) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      try {
        const { manifest, extractedDir } = await resolveCanonicalManifest(storage, database, name, version);
        const { resolvedManifest } = VariantResolver.resolveVariant(manifest, variant);

        const files: { path: string; content: string | Uint8Array }[] = [];
        if (extractedDir && fs.existsSync(extractedDir)) {
          walkDirBuffer(extractedDir, (relPath, content) => {
            if (relPath !== ".meta.json" && relPath !== ".Index.json") {
              files.push({ path: relPath, content });
            }
          });
        }

        const buildKpar = KparPackageAdapter.buildKparArchive as unknown as (
          manifest: CanonicalWorkspaceManifest,
          files: { path: string; content: string | Uint8Array }[],
        ) => Uint8Array;
        const kparU8 = buildKpar(resolvedManifest, files);
        const nodeBuf = Buffer.from(kparU8);

        res.setHeader("Content-Type", "application/zip");
        res.setHeader("Content-Disposition", `attachment; filename="${name.replace(/\//g, "-")}-${version}.kpar"`);
        res.setHeader("Content-Length", nodeBuf.length);
        res.send(nodeBuf);
      } catch (err: unknown) {
        logger.error("[PackagesRouter] Export/manifest error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to export package metadata") });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/export/aasx
   * GET /api/v1/libraries/:scope/:name/:version/export/aasx
   * Materialize and export an Open Packaging Conventions (OPC) compliant .aasx container.
   * Cached on demand. Supports optional ?variant=<variantId>.
   */
  router.get(
    ["/:name/:version/export/aasx", "/:scope/:name/:version/export/aasx"],
    packageAccessGuard,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const variant = req.query["variant"] as string | undefined;

      if (!name || !version || !isValidPackageName(name) || !semver.valid(version)) {
        res.status(400).json({ error: "Valid package name and version are required" });
        return;
      }

      // Check cache if standard variant
      if (!variant) {
        const cached = await storage.readCachedAasxAsync(name, version);
        if (cached) {
          res.setHeader("Content-Type", "application/asset-administration-shell-package+json");
          res.setHeader("Content-Disposition", `attachment; filename="${name}-${version}.aasx"`);
          res.setHeader("Content-Length", cached.length);
          res.send(cached);
          return;
        }
      }

      try {
        const { manifest, extractedDir } = await resolveCanonicalManifest(storage, database, name, version);
        const { resolvedManifest } = VariantResolver.resolveVariant(manifest, variant);
        const aasJson = ManifestLensEngine.projectToAasJson(resolvedManifest);

        // Collect files from extracted directory
        const files: AasxFileEntry[] = [];
        if (extractedDir && fs.existsSync(extractedDir)) {
          walkDirBuffer(extractedDir, (relPath, content) => {
            files.push({ path: relPath, data: content });
          });
        }

        const aasxU8 = OpcAasxPackager.buildAasx({ aasJson, files });
        const nodeBuf = Buffer.from(aasxU8);

        if (!variant && ((await storage.existsAsync(name, version)) || Boolean(database.getPackage(name)))) {
          await storage.storeCachedAasxAsync(name, version, nodeBuf);
        }

        res.setHeader("Content-Type", "application/asset-administration-shell-package");
        res.setHeader("Content-Disposition", `attachment; filename="${name}-${version}.aasx"`);
        res.setHeader("Content-Length", nodeBuf.length);
        res.send(nodeBuf);
      } catch (err: unknown) {
        logger.error("[PackagesRouter] Export/manifest error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to export package metadata") });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/export/okh
   * GET /api/v1/libraries/:scope/:name/:version/export/okh
   * Export an Open Know-How (DIN SPEC 3105) compliant okh.json.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version/export/okh", "/:scope/:name/:version/export/okh"],
      summary: "Export Open Know-How (DIN SPEC 3105) okh.json manifest",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          variant: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Open Know-How (okh.json) manifest",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    async ({ req, res, query, send }): Promise<void> => {
      const { name, version } = extractPkgAndVersion(req);
      const variant = query.variant;

      if (!name || !version) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      try {
        const { manifest } = await resolveCanonicalManifest(storage, database, name, version);
        const { resolvedManifest } = VariantResolver.resolveVariant(manifest, variant);
        const okhJson = ManifestLensEngine.projectToOkhJson(resolvedManifest);
        send(200, okhJson as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        logger.error("[PackagesRouter] Export/manifest error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to export package metadata") });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/export/datapackage
   * GET /api/v1/libraries/:scope/:name/:version/export/datapackage
   * Export a Frictionless Data Package v2 / Engineering Data Package compliant datapackage.json.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version/export/datapackage", "/:scope/:name/:version/export/datapackage"],
      summary: "Export Frictionless / Engineering Data Package datapackage.json manifest",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          variant: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Engineering Data Package (datapackage.json) manifest",
          schema: { type: "object", properties: {}, additionalProperties: true } as const,
        },
      },
    },
    async ({ req, res, query, send }): Promise<void> => {
      const { name, version } = extractPkgAndVersion(req);
      const variant = query.variant;

      if (!name || !version) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      try {
        const { manifest } = await resolveCanonicalManifest(storage, database, name, version);
        const { resolvedManifest } = VariantResolver.resolveVariant(manifest, variant);
        const dpJson = ManifestLensEngine.projectToDataPackageJson(resolvedManifest);
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${name.replace(/\//g, "-")}-${version}.datapackage.json"`,
        );
        send(200, dpJson as unknown as Record<string, unknown>);
      } catch (err: unknown) {
        logger.error("[PackagesRouter] Export/manifest error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to export package metadata") });
      }
    },
  );

  return router;
}
