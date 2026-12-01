// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import zlib from "node:zlib";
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
import type { LibraryDatabase } from "../database.js";
import type { JobQueue, JobStatus } from "../jobs.js";
import { optionalAuth } from "../middleware/auth-middleware.js";
import type { LibraryStorage } from "../storage.js";
import { inspectClassSource } from "../util/class-source-inspector.js";
import { getPackageVersionResources, resolveDataPackageLockfile } from "../util/datapackage-indexer.js";
import { isSafeFederatedNodeHost } from "../util/federated-package.js";
import { getLanguageIconSvg } from "../util/language-icons.js";
import { comparePackageVulnerabilities, scanPackageVulnerabilities } from "../util/osv-scanner.js";
import { parsePackageMo } from "../util/package-mo.js";
import { scanPackageArchive } from "../util/package-scanner.js";
import { verifyPackageReleaseSignature } from "../util/package-signature.js";
import { renderPolyglotClassDiagramSvg } from "../util/polyglot-doc-indexer.js";
import { buildSpacePackageArchive, resolveInstallableSpace } from "../util/space-as-package.js";
import { safePublicFetch } from "../util/ssrf.js";
import { extractManifestFromZip, extractPackageMoFromZip } from "../util/zip.js";
import { isValidPackageName, packagesAdminRouter } from "./packages-admin.js";
import {
  extractPkgAndVersion,
  isScopeInvalid,
  packagesComplianceRouter,
  resolveCanonicalManifest,
} from "./packages-compliance.js";

async function fetchUpstreamRegistry(url: URL, init?: RequestInit): Promise<globalThis.Response> {
  if (
    process.env["NODE_ENV"] === "test" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1")
  ) {
    return fetch(url.toString(), init);
  }
  return safePublicFetch(url.toString(), init);
}

function getUpstreamRegistries(): string[] {
  const envList = process.env["UPSTREAM_REGISTRIES"] || process.env["UPSTREAM_HUB"] || "https://modelscript.net";
  return envList
    .split(/[,\s]+/)
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

function safeUpstreamRegistryUrl(baseRegistry: string, subpath: string): URL {
  const cleanBase = baseRegistry.trim().replace(/\/+$/, "");
  const cleanSubpath = subpath.startsWith("/") ? subpath : `/${subpath}`;
  const url = new URL(cleanSubpath, cleanBase);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Invalid protocol '${url.protocol}' for upstream registry '${baseRegistry}'`);
  }
  return url;
}

function safeUpstreamUrl(pathname: string): URL {
  const primary = getUpstreamRegistries()[0] || "https://modelscript.net";
  return safeUpstreamRegistryUrl(primary, pathname);
}

function getFederatedUpstreamCandidates(
  remoteNode: string | null,
  remotePackageName: string,
  fallbackName: string,
): Array<{ registry: string; pkgName: string }> {
  const candidates: Array<{ registry: string; pkgName: string }> = [];
  if (remoteNode && isSafeFederatedNodeHost(remoteNode)) {
    candidates.push({ registry: `https://${remoteNode}`, pkgName: remotePackageName });
  }
  for (const reg of getUpstreamRegistries()) {
    candidates.push({ registry: reg, pkgName: fallbackName });
  }
  return candidates;
}

function walkDir(dir: string, callback: (relPath: string, content: string) => void, baseDir = dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDir(fullPath, callback, baseDir);
    } else {
      const relPath = path.relative(baseDir, fullPath).replace(/\\/g, "/");
      const content = fs.readFileSync(fullPath, "utf-8");
      callback(relPath, content);
    }
  }
}

function walkDirBuffer(dir: string, callback: (relPath: string, content: Uint8Array) => void, baseDir = dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkDirBuffer(fullPath, callback, baseDir);
    } else {
      const relPath = path.relative(baseDir, fullPath).replace(/\\/g, "/");
      const content = new Uint8Array(fs.readFileSync(fullPath));
      callback(relPath, content);
    }
  }
}
export function packagesRouter(storage: LibraryStorage, jobQueue: JobQueue, database: LibraryDatabase): Router {
  const router = createRouter();

  const PERSONA_DOMAIN_AFFINITY: Record<string, string[]> = {
    physical_systems: [
      "modelica",
      "power",
      "power-energy",
      "hydraulics",
      "robotics",
      "fmu",
      "thermofluid",
      "multibody",
      "control",
      "electrical",
      "fluid",
    ],
    systems_engineering: [
      "sysml2",
      "sysml",
      "kerml",
      "fmu",
      "ssp",
      "verification",
      "requirements",
      "mbse",
      "architecture",
    ],
    computational_cad: ["cad", "step", "scad", "openscad", "cfd", "fea", "robotics", "urdf", "geometry", "mesh"],
    scientific_research: [
      "dataset",
      "csv",
      "verification",
      "cfd",
      "fea",
      "modelica",
      "pde",
      "optimization",
      "surrogate",
      "montecarlo",
      "numerical",
    ],
  };

  const PERSONA_DISPLAY_LABEL: Record<string, string> = {
    physical_systems: "Physical Systems",
    systems_engineering: "Systems Engineering",
    computational_cad: "3D CAD & CAE",
    scientific_research: "Scientific Research",
  };

  /**
   * GET /api/v1/libraries
   *
   * List all published packages with their versions, ranked by multi-signal
   * popularity (downloads, velocity, reverse dependencies), query relevance,
   * and personalized persona/topic affinity.
   */
  router.get("/", optionalAuth, (req: Request, res: Response): void => {
    const q = req.query["q"];
    const query = typeof q === "string" ? q.trim() : undefined;
    const rawAuthor = typeof req.query["author"] === "string" ? req.query["author"].trim().toLowerCase() : undefined;
    const authorFilter = rawAuthor ? rawAuthor.replace(/^@/, "") : undefined;
    const rawSort = typeof req.query["sort"] === "string" ? req.query["sort"].trim().toLowerCase() : undefined;

    const snapshot = database.getLibraryDiscoverySnapshot(req.user?.id);
    const catalogLibraries = getStdlibCatalog().libraries;
    const catalogByPkgName = new Map<string, (typeof catalogLibraries)[number]>();
    for (const l of catalogLibraries) {
      if (l.language?.toLowerCase() !== "modelica" && l.packageName.toLowerCase() !== "modelica") {
        continue;
      }
      const existing = catalogByPkgName.get(l.packageName);
      if (
        !existing ||
        (semver.valid(l.version) && semver.valid(existing.version) && semver.gt(l.version, existing.version))
      ) {
        catalogByPkgName.set(l.packageName, l);
      }
    }

    const isToyPackage = (pkgName: string) => {
      if (pkgName.startsWith("@modelscript/example-") || pkgName.startsWith("@examples/")) {
        return true;
      }
      if (process.env["STDLIB_PACKS"] !== "all") {
        if (
          pkgName === "EPANET-Benchmark-Networks" ||
          pkgName === "Standard-Robots" ||
          pkgName === "SysML" ||
          pkgName === "USGS-Groundwater-Aquifers" ||
          pkgName === "SPICE-Standard" ||
          pkgName === "AUTOSAR-Metamodels" ||
          pkgName === "STEP-Fasteners" ||
          pkgName === "BioModels-Curated-Core"
        ) {
          return true;
        }
      }
      return false;
    };

    const storageNames = new Set<string>();
    for (const pkgName of storage.list()) {
      if (!isToyPackage(pkgName)) storageNames.add(pkgName);
    }
    for (const pkgName of snapshot.packagesByName.keys()) {
      if (!isToyPackage(pkgName)) storageNames.add(pkgName);
    }
    // Always deploy and include open source Modelica libraries from catalog
    for (const pkgName of catalogByPkgName.keys()) {
      if (!isToyPackage(pkgName)) storageNames.add(pkgName);
    }
    const names = Array.from(storageNames).sort();

    const allPackages = names.map((name) => {
      const catalogLib = getStdlibById(name) ?? catalogByPkgName.get(name);
      const pkgRecord = snapshot.packagesByName.get(name);
      const storageVersions = storage.versions(name);
      const dbVersions = pkgRecord ? (snapshot.versionsByPackageId.get(pkgRecord.id) ?? []).map((v) => v.version) : [];
      const versions = Array.from(
        new Set([...storageVersions, ...dbVersions, ...(catalogLib ? [catalogLib.version] : [])]),
      ).sort((a, b) => {
        if (semver.valid(a) && semver.valid(b)) return semver.rcompare(a, b);
        return b.localeCompare(a);
      });
      const distTagLatest = pkgRecord ? database.getDistTags(pkgRecord.id)["latest"] : undefined;
      const latestVersion = (distTagLatest && versions.includes(distTagLatest) ? distTagLatest : versions[0]) || null;
      let jobStatus = null;
      if (latestVersion) {
        const status = jobQueue.getStatus(`${name}@${latestVersion}`);
        if (status) {
          jobStatus = {
            status: status.status,
            classesProcessed: status.classesProcessed,
            error: status.error,
          };
        }
      }

      const release = latestVersion ? snapshot.releasesByKey.get(`${name}@${latestVersion}`) : undefined;
      const dlStats = snapshot.downloadsByName.get(name);
      const totalDownloads = dlStats?.totalDownloads ?? 0;
      const downloads30d = dlStats?.downloads30d ?? 0;
      const downloads7d = dlStats?.downloads7d ?? 0;
      const dependentsCount = snapshot.dependentsCountByName.get(name) ?? 0;

      const scope = name.startsWith("@") ? name.split("/")[0]!.slice(1) : undefined;
      const author = release?.publisher_username ?? scope ?? undefined;

      const domainSet = new Set<string>();
      let pkgProfile: string | undefined;
      let resourcesCount = 0;
      let classCount = 0;

      if (latestVersion) {
        const classSummary = snapshot.classSummaryByKey.get(`${name}@${latestVersion}`);
        if (classSummary && classSummary.classCount > 0) {
          classCount = classSummary.classCount;
          domainSet.add("modelica");
          if (classSummary.hasSysml) {
            domainSet.add("sysml2");
          }
        }
        if (pkgRecord) {
          const verRow = snapshot.versionByPkgAndVer.get(`${pkgRecord.id}@${latestVersion}`);
          if (verRow) {
            const artifacts = snapshot.artifactsByVersionId.get(verRow.id) ?? [];
            for (const a of artifacts) {
              const t = a.type;
              if (t === "cad" || t === "step") domainSet.add("cad");
              else if (t === "sysml" || t === "sysml2" || t === "kerml") domainSet.add("sysml2");
              else if (t === "fmu") domainSet.add("fmu");
              else if (t === "dataset" || t === "csv") {
                domainSet.add("dataset");
                resourcesCount += a.count;
              }
            }
            if (verRow.manifest) {
              try {
                const parsedM = JSON.parse(verRow.manifest) as Record<string, unknown>;
                const msxM =
                  parsedM["modelscript"] && typeof parsedM["modelscript"] === "object"
                    ? (parsedM["modelscript"] as Record<string, unknown>)
                    : undefined;
                if (msxM?.["domains"] && Array.isArray(msxM["domains"])) {
                  for (const d of msxM["domains"]) {
                    if (typeof d === "string") domainSet.add(d);
                  }
                }
                const prof =
                  typeof parsedM["profile"] === "string"
                    ? parsedM["profile"]
                    : typeof msxM?.["profile"] === "string"
                      ? msxM["profile"]
                      : undefined;
                if (prof) pkgProfile = prof;
                const declRes = Array.isArray(parsedM["resources"])
                  ? parsedM["resources"].length
                  : typeof msxM?.["resourcesCount"] === "number"
                    ? msxM["resourcesCount"]
                    : 0;
                if (declRes > resourcesCount) resourcesCount = declRes;
                if (prof?.includes("data-package") || declRes > 0 || msxM?.["nativeFormat"] === "datapackage") {
                  domainSet.add("dataset");
                }
              } catch {
                // ignore
              }
            }
          }
        }
      }

      if (domainSet.size === 0) {
        if (catalogLib?.domain) {
          domainSet.add(catalogLib.domain);
        } else {
          domainSet.add("modelica");
        }
      }

      const description = pkgRecord?.description ?? catalogLib?.description ?? undefined;
      const domains = Array.from(domainSet);
      const isDeprecated = Boolean(release?.is_deprecated);
      const isYanked = Boolean(release?.is_yanked);

      // Compute multi-signal recommendation score
      let recommendationScore =
        12 * Math.log(1 + downloads30d) +
        5 * Math.log(1 + totalDownloads) +
        8 * Math.log(1 + downloads7d) +
        18 * dependentsCount +
        3 * Math.log(1 + classCount) +
        (catalogLib ? 8 : 0);

      if (isYanked) recommendationScore -= 200;
      if (isDeprecated) recommendationScore -= 80;

      const textHaystack = `${name} ${description ?? ""} ${domains.join(" ")}`.toLowerCase();
      let matchedPersonaReason: string | null = null;

      if (snapshot.activeTopics.size > 0) {
        let topicMatches = 0;
        for (const topic of snapshot.activeTopics) {
          if (topic.length >= 2) {
            const isDomainMatch = domains.some((d) => d.toLowerCase() === topic);
            const topicPattern = new RegExp(`\\b${topic.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}\\b`, "i");
            if (isDomainMatch || topicPattern.test(textHaystack)) {
              topicMatches += 1;
            }
          }
        }
        recommendationScore += Math.min(3, topicMatches) * 18;
      }

      if (snapshot.dismissedTopics.size > 0) {
        for (const dismissed of snapshot.dismissedTopics) {
          if (dismissed.length >= 2) {
            const isDomainMatch = domains.some((d) => d.toLowerCase() === dismissed);
            const dismissedPattern = new RegExp(`\\b${dismissed.replace(/[.*+?^${}()|[\\]\\]/g, "\\$&")}\\b`, "i");
            if (isDomainMatch || dismissedPattern.test(name)) {
              recommendationScore -= 60;
              break;
            }
          }
        }
      }

      if (snapshot.viewerPersona) {
        const personaKeywords = PERSONA_DOMAIN_AFFINITY[snapshot.viewerPersona] ?? [];
        const matchesPersona = personaKeywords.some(
          (kw) => domains.some((d) => d.toLowerCase().includes(kw)) || textHaystack.includes(kw),
        );
        if (matchesPersona) {
          recommendationScore += 25;
          const label = PERSONA_DISPLAY_LABEL[snapshot.viewerPersona] ?? snapshot.viewerPersona;
          matchedPersonaReason = `Matches your ${label} focus`;
        }
      }

      let recommendationReason: string | undefined;
      if (matchedPersonaReason) {
        recommendationReason = matchedPersonaReason;
      } else if (dependentsCount > 0) {
        recommendationReason = `Used by ${dependentsCount} ${dependentsCount === 1 ? "package" : "packages"}`;
      } else if (downloads7d >= 5) {
        recommendationReason = "Trending this week";
      }

      return {
        name,
        versions,
        latestVersion,
        profile: pkgProfile ?? (domainSet.has("dataset") ? "engineering-data-package" : "engineering-package"),
        resourcesCount: resourcesCount > 0 ? resourcesCount : undefined,
        description,
        license: pkgRecord?.license ?? catalogLib?.license ?? undefined,
        author,
        scope,
        publishedAt: release?.published_at ?? pkgRecord?.modified_at ?? undefined,
        totalDownloads,
        downloads30d,
        downloads7d,
        dependentsCount,
        recommendationScore: Math.round(recommendationScore * 100) / 100,
        recommendationReason,
        isDeprecated,
        deprecationReason: release?.deprecation_reason ?? null,
        isYanked,
        language: catalogLib?.language || "modelica",
        domains,
        jobStatus,
      };
    });

    const queryTokens = query
      ? query
          .toLowerCase()
          .split(/\s+/)
          .map((t) => t.replace(/^#/, ""))
          .filter(Boolean)
      : [];
    const queryLower = queryTokens.join(" ");

    const scopedPackages = authorFilter
      ? allPackages.filter((pkg) => {
          const auth = pkg.author ? pkg.author.replace(/^@/, "").toLowerCase() : undefined;
          const scp = pkg.scope ? pkg.scope.replace(/^@/, "").toLowerCase() : undefined;
          return auth === authorFilter || scp === authorFilter;
        })
      : allPackages;

    const filteredPackages =
      queryTokens.length > 0
        ? scopedPackages
            .filter((pkg) => {
              const haystack = [pkg.name, pkg.description, pkg.author, pkg.scope, ...(pkg.domains || [])]
                .filter(Boolean)
                .join(" ")
                .toLowerCase();
              return queryTokens.every((tok) => haystack.includes(tok));
            })
            .map((pkg) => {
              const nameLower = pkg.name.toLowerCase();
              const baseLower = nameLower.includes("/") ? nameLower.split("/")[1]! : nameLower;
              let queryBoost = 0;
              if (nameLower === queryLower || baseLower === queryLower) {
                queryBoost += 500;
              } else if (nameLower.startsWith(queryLower) || baseLower.startsWith(queryLower)) {
                queryBoost += 250;
              } else if (pkg.domains.some((d) => d.toLowerCase() === queryLower)) {
                queryBoost += 120;
              } else if (nameLower.includes(queryLower)) {
                queryBoost += 80;
              }
              return {
                ...pkg,
                recommendationScore: Math.round((pkg.recommendationScore + queryBoost) * 100) / 100,
              };
            })
        : scopedPackages;

    const packages = [...filteredPackages].sort((a, b) => {
      if (rawSort === "name") {
        return a.name.localeCompare(b.name);
      }
      if (rawSort === "recent") {
        const ta = a.publishedAt ? new Date(a.publishedAt).getTime() : 0;
        const tb = b.publishedAt ? new Date(b.publishedAt).getTime() : 0;
        if (tb !== ta) return tb - ta;
        return a.name.localeCompare(b.name);
      }
      if (rawSort === "dependents") {
        if (b.dependentsCount !== a.dependentsCount) return b.dependentsCount - a.dependentsCount;
        if (b.totalDownloads !== a.totalDownloads) return b.totalDownloads - a.totalDownloads;
        return a.name.localeCompare(b.name);
      }
      if (rawSort === "downloads") {
        if (b.totalDownloads !== a.totalDownloads) return b.totalDownloads - a.totalDownloads;
        if (b.downloads30d !== a.downloads30d) return b.downloads30d - a.downloads30d;
        return a.name.localeCompare(b.name);
      }
      // Default ("recommended") or search query ranking
      if (b.recommendationScore !== a.recommendationScore) {
        return b.recommendationScore - a.recommendationScore;
      }
      if (b.downloads30d !== a.downloads30d) {
        return b.downloads30d - a.downloads30d;
      }
      if (b.dependentsCount !== a.dependentsCount) {
        return b.dependentsCount - a.dependentsCount;
      }
      if (b.totalDownloads !== a.totalDownloads) {
        return b.totalDownloads - a.totalDownloads;
      }
      return a.name.localeCompare(b.name);
    });

    res.json({ packages });
  });

  /**
   * GET /api/v1/libraries/:name
   * GET /api/v1/libraries/:scope/:name
   *
   * List all versions for a given package, sorted descending by semver.
   */
  router.get(["/:name", "/:scope/:name"], async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    if (isScopeInvalid(req)) return next();
    const { name, remoteNode, remotePackageName } = extractPkgAndVersion(req);
    if (typeof name !== "string" || !isValidPackageName(name)) {
      res.status(400).json({ error: "Package name is required" });
      return;
    }

    const storageVersions = storage.versions(name);
    const pkgRecord = database.getPackage(name);
    const dbVersions = pkgRecord ? database.getPackageVersions(pkgRecord.id).map((v) => v.version) : [];
    let versions = Array.from(new Set([...storageVersions, ...dbVersions])).sort((a, b) => {
      if (semver.valid(a) && semver.valid(b)) return semver.rcompare(a, b);
      return b.localeCompare(a);
    });

    if (versions.length === 0) {
      // Fallback to stdlib catalog
      const catalogLibs = getStdlibCatalog().libraries.filter(
        (lib) => lib.packageName === name || `@${lib.domain}/${lib.packageName}` === name,
      );
      if (catalogLibs.length > 0) {
        versions = Array.from(new Set(catalogLibs.map((l) => l.version))).sort((a, b) => {
          if (semver.valid(a) && semver.valid(b)) return semver.rcompare(a, b);
          return b.localeCompare(a);
        });
      }
    }

    if (versions.length === 0) {
      // Spaces act as first-class installable packages under @namespace/slug (or @namespace/@slug)
      const resolvedSpace = resolveInstallableSpace(database, name, req.user?.id, req.user?.role === "admin");
      if (resolvedSpace) {
        res.json({
          name: resolvedSpace.canonicalPackageName,
          versions: [resolvedSpace.version],
          releases: [
            {
              version: resolvedSpace.version,
              isYanked: false,
              yankReason: null,
              isDeprecated: false,
              deprecationReason: null,
              publishedAt: resolvedSpace.space.created_at ?? null,
            },
          ],
          kind: "space",
          spaceId: resolvedSpace.space.id,
        });
        return;
      }

      // FEDERATION: Proxy list from origin federated node (if specified) then configured upstream registries
      const candidates = getFederatedUpstreamCandidates(remoteNode, remotePackageName, name);
      for (const { registry: reg, pkgName } of candidates) {
        try {
          const upstreamUrl = safeUpstreamRegistryUrl(reg, `/api/v1/libraries/${encodeURIComponent(pkgName)}`);
          const upstreamRes = await fetchUpstreamRegistry(upstreamUrl);
          if (upstreamRes.ok) {
            const data = await upstreamRes.json();
            res.json(data);
            return;
          }
        } catch {
          // Fall through to next upstream
        }
      }

      res.status(404).json({ error: `Package "${name}" not found` });
      return;
    }

    const releasesMeta = database.getLibraryReleases(name);
    const releaseMap = new Map(releasesMeta.map((r) => [r.library_version, r]));

    const releases = versions.map((v) => {
      const meta = releaseMap.get(v);
      return {
        version: v,
        isYanked: Boolean(meta?.is_yanked),
        yankReason: meta?.yank_reason ?? null,
        isDeprecated: Boolean(meta?.is_deprecated),
        deprecationReason: meta?.deprecation_reason ?? null,
        publishedAt: meta?.published_at ?? null,
      };
    });

    if (req.query["includeYanked"] === "false") {
      versions = versions.filter((v) => !releaseMap.get(v)?.is_yanked);
    }

    res.json({ name, versions, releases });
  });

  /**
   * GET /api/v1/libraries/:name/stats
   * GET /api/v1/libraries/:scope/:name/stats
   *
   * Retrieve aggregated download stats and daily trajectory for a package.
   */
  router.get(["/:name/stats", "/:scope/:name/stats"], (req: Request, res: Response, next: NextFunction): void => {
    if (isScopeInvalid(req)) return next();
    const { name } = extractPkgAndVersion(req);
    const days = Number(req.query["days"]) || 30;

    if (!name || !isValidPackageName(name)) {
      res.status(400).json({ error: "Valid package name is required" });
      return;
    }

    const stats = database.getPackageStats(name, days);
    res.json({ name, ...stats });
  });

  /**
   * GET /api/v1/libraries/:name/compare
   * GET /api/v1/libraries/:scope/:name/compare
   *
   * Compare two versions of a package across physical classes, parameters,
   * 3D CAD models, physical unit parity drift, and OSV security vulnerabilities.
   * Query params: `base` (string), `head` (string)
   */
  router.get(
    ["/:name/compare", "/:scope/:name/compare"],
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name } = extractPkgAndVersion(req);
      const base = req.query["base"] as string;
      const head = req.query["head"] as string;

      if (!name || !isValidPackageName(name)) {
        res.status(400).json({ error: "Valid package name is required" });
        return;
      }

      if (!base || !head) {
        res.status(400).json({ error: "Both 'base' and 'head' query parameters are required" });
        return;
      }

      const pkg = database.getPackage(name);
      if (!pkg) {
        res.status(404).json({ error: `Package "${name}" not found` });
        return;
      }

      const baseVersionRow = database.getPackageVersion(pkg.id, base);
      const headVersionRow = database.getPackageVersion(pkg.id, head);

      if (!baseVersionRow || !headVersionRow) {
        res.status(404).json({
          error: `Specified versions not found: base="${base}" (${baseVersionRow ? "found" : "missing"}), head="${head}" (${headVersionRow ? "found" : "missing"})`,
        });
        return;
      }

      // 1. Compare classes
      const baseClasses = database.getClasses(name, base);
      const headClasses = database.getClasses(name, head);

      const baseClassMap = new Map(baseClasses.map((c) => [c.class_name, c]));
      const headClassMap = new Map(headClasses.map((c) => [c.class_name, c]));

      const addedClasses: { name: string; kind: string; description: string | null }[] = [];
      const removedClasses: { name: string; kind: string; description: string | null }[] = [];
      const modifiedClasses: {
        name: string;
        kind: string;
        parameterChanges: { name: string; old: unknown; new: unknown; unit?: string | undefined }[];
      }[] = [];
      const parityDrift: { className: string; parameter: string; oldUnit: string; newUnit: string }[] = [];

      const breakingChanges: {
        category: "connector_incompatible" | "component_removed" | "causality_drift" | "class_removed";
        className: string;
        componentName?: string | undefined;
        message: string;
        severity: "breaking" | "warning";
      }[] = [];

      const getUnitConversionHint = (oldU: string, newU: string): string | undefined => {
        const o = oldU.replace(/^Modelica\.SIunits\./i, "").toLowerCase();
        const n = newU.replace(/^Modelica\.SIunits\./i, "").toLowerCase();
        if ((o === "pressure" || o === "pa") && (n === "bar" || n === "absolutebar")) {
          return "1 bar = 100,000 Pa (1e5 scale factor)";
        }
        if ((o === "bar" || o === "absolutebar") && (n === "pressure" || n === "pa")) {
          return "1 Pa = 1e-5 bar (1e-5 scale factor)";
        }
        if (o.includes("degc") && (n.includes("temp") || n === "k")) {
          return "Kelvin = degC + 273.15 (offset shift)";
        }
        if ((o.includes("temp") || o === "k") && n.includes("degc")) {
          return "degC = Kelvin - 273.15 (offset shift)";
        }
        if ((o === "watt" || o === "w") && (n === "kw" || n === "kilowatt")) {
          return "1 kW = 1,000 W (1e3 scale factor)";
        }
        if ((o === "meter" || o === "m") && (n === "mm" || n === "millimeter")) {
          return "1 m = 1,000 mm (1e3 scale factor)";
        }
        return undefined;
      };

      for (const [clsName, headCls] of headClassMap.entries()) {
        if (!baseClassMap.has(clsName)) {
          addedClasses.push({ name: clsName, kind: headCls.class_kind, description: headCls.description });
        } else {
          // Compare class details & parameters
          const baseDetail = database.getClass(name, base, clsName);
          const headDetail = database.getClass(name, head, clsName);

          if (baseDetail && headDetail) {
            const baseCompMap = new Map(baseDetail.components.map((c) => [c.component_name, c]));
            const paramChanges: { name: string; old: unknown; new: unknown; unit?: string | undefined }[] = [];

            // Detect removed components & connectors
            for (const [baseCompName, baseComp] of baseCompMap.entries()) {
              if (!headDetail.components.some((c) => c.component_name === baseCompName)) {
                const isConnector =
                  baseComp.causality === "input" ||
                  baseComp.causality === "output" ||
                  /pin|port|flange|terminal|plug|wire|bus|connector/i.test(baseComp.type_name) ||
                  /pin|port|flange|terminal|plug|wire|bus/i.test(baseCompName);

                breakingChanges.push({
                  category: isConnector ? "connector_incompatible" : "component_removed",
                  className: clsName,
                  componentName: baseCompName,
                  message: `${isConnector ? "Connector" : "Component"} '${baseCompName}' (${baseComp.type_name}) was removed in v${head}.`,
                  severity: "breaking",
                });
              }
            }

            for (const headComp of headDetail.components) {
              const baseComp = baseCompMap.get(headComp.component_name);
              const headMod = headComp.modifiers?.[0];
              const baseMod = baseComp?.modifiers?.[0];

              if (!baseComp) {
                paramChanges.push({
                  name: headComp.component_name,
                  old: null,
                  new: headMod?.modifier_value ?? headComp.type_name,
                });
              } else if (headMod?.modifier_value !== baseMod?.modifier_value) {
                paramChanges.push({
                  name: headComp.component_name,
                  old: baseMod?.modifier_value ?? null,
                  new: headMod?.modifier_value ?? null,
                });
              }

              // Check causality drift on matching components
              if (baseComp && baseComp.causality !== headComp.causality) {
                breakingChanges.push({
                  category: "causality_drift",
                  className: clsName,
                  componentName: headComp.component_name,
                  message: `Causality for port '${headComp.component_name}' changed from '${baseComp.causality || "unspecified"}' to '${headComp.causality || "unspecified"}'.`,
                  severity: "breaking",
                });
              }

              // Check unit changes in modifiers or type
              const baseUnit = baseComp?.type_name || "";
              const headUnit = headComp.type_name || "";
              if (baseComp && baseUnit !== headUnit && (baseUnit.includes(".") || headUnit.includes("."))) {
                const hint = getUnitConversionHint(baseUnit, headUnit);
                parityDrift.push({
                  className: clsName,
                  parameter: headComp.component_name,
                  oldUnit: baseUnit,
                  newUnit: headUnit,
                  ...(hint ? { conversionHint: hint } : {}),
                } as {
                  className: string;
                  parameter: string;
                  oldUnit: string;
                  newUnit: string;
                  conversionHint?: string | undefined;
                });
              }
            }

            if (paramChanges.length > 0) {
              modifiedClasses.push({
                name: clsName,
                kind: headCls.class_kind,
                parameterChanges: paramChanges,
              });
            }
          }
        }
      }

      for (const [clsName, baseCls] of baseClassMap.entries()) {
        if (!headClassMap.has(clsName)) {
          removedClasses.push({ name: clsName, kind: baseCls.class_kind, description: baseCls.description });
          breakingChanges.push({
            category: "class_removed",
            className: clsName,
            message: `Class '${clsName}' (${baseCls.class_kind}) was deleted.`,
            severity: "breaking",
          });
        }
      }

      // 2. Compare CAD artifacts
      let baseArtifacts = database.getArtifacts(baseVersionRow.id).filter((a) => a.type === "cad");
      let headArtifacts = database.getArtifacts(headVersionRow.id).filter((a) => a.type === "cad");

      // Fallback: If artifacts not indexed yet in DB, check extracted storage for .step / .stp files
      if (baseArtifacts.length === 0 || headArtifacts.length === 0) {
        const findStepFiles = (dir: string): string[] => {
          if (!fs.existsSync(dir)) return [];
          const results: string[] = [];
          const walk = (current: string, rel: string) => {
            for (const item of fs.readdirSync(current)) {
              const full = path.join(current, item);
              const relItem = rel ? `${rel}/${item}` : item;
              try {
                const stat = fs.statSync(full);
                if (stat.isDirectory()) {
                  walk(full, relItem);
                } else if (/\.(step|stp)$/i.test(item)) {
                  results.push(relItem);
                }
              } catch {
                // Skip unreadable or transiently missing directory entries
              }
            }
          };
          try {
            walk(dir, "");
          } catch {
            // Return partial STEP file list if root directory cannot be read
          }
          return results;
        };

        if (baseArtifacts.length === 0) {
          const baseExtracted = storage.getExtractedPath(name, base);
          const stepFiles = findStepFiles(baseExtracted);
          baseArtifacts = stepFiles.map((p) => ({
            path: p,
            type: "cad",
            id: 0,
            version_id: baseVersionRow.id,
            name: path.basename(p),
            mime_type: "application/step",
            size_bytes: 0,
            sha256_hash: "",
            created_at: "",
            metadata: null,
          }));
        }
        if (headArtifacts.length === 0) {
          const headExtracted = storage.getExtractedPath(name, head);
          const stepFiles = findStepFiles(headExtracted);
          headArtifacts = stepFiles.map((p) => ({
            path: p,
            type: "cad",
            id: 0,
            version_id: headVersionRow.id,
            name: path.basename(p),
            mime_type: "application/step",
            size_bytes: 0,
            sha256_hash: "",
            created_at: "",
            metadata: null,
          }));
        }
      }

      const baseCadMap = new Map(baseArtifacts.map((a) => [a.path, a]));
      const headCadMap = new Map(headArtifacts.map((a) => [a.path, a]));

      const cadChanges: {
        file: string;
        status: "added" | "removed" | "modified" | "unchanged";
        volumeDeltaPercent?: number | undefined;
      }[] = [];

      for (const [cadPath] of headCadMap.entries()) {
        if (!baseCadMap.has(cadPath)) {
          cadChanges.push({ file: cadPath, status: "added" });
        } else {
          // Compare mesh properties if cached
          const baseMeshRaw = storage.readCadMesh(name, base, cadPath);
          const headMeshRaw = storage.readCadMesh(name, head, cadPath);

          if (baseMeshRaw && headMeshRaw) {
            try {
              const baseJson = JSON.parse(baseMeshRaw);
              const headJson = JSON.parse(headMeshRaw);
              const baseVol = baseJson.properties?.volume || 0;
              const headVol = headJson.properties?.volume || 0;

              if (baseVol > 0 && headVol > 0 && Math.abs(baseVol - headVol) > 1e-6) {
                const deltaPct = Number((((headVol - baseVol) / baseVol) * 100).toFixed(2));
                cadChanges.push({ file: cadPath, status: "modified", volumeDeltaPercent: deltaPct });
              } else {
                cadChanges.push({ file: cadPath, status: "unchanged" });
              }
            } catch {
              cadChanges.push({ file: cadPath, status: "modified" });
            }
          } else {
            cadChanges.push({ file: cadPath, status: "modified" });
          }
        }
      }

      for (const [cadPath] of baseCadMap.entries()) {
        if (!headCadMap.has(cadPath)) {
          cadChanges.push({ file: cadPath, status: "removed" });
        }
      }

      const vulns = await comparePackageVulnerabilities(name, base, head);

      res.json({
        versionDelta: { base, head },
        classes: {
          added: addedClasses,
          removed: removedClasses,
          modified: modifiedClasses,
        },
        cadChanges,
        parityDrift,
        breakingChanges,
        vulnerabilities: {
          fixed: vulns.fixed,
          introduced: vulns.introduced,
          unresolved: vulns.unresolved,
          current: vulns.current,
        },
      });
    },
  );

  /**
   * GET /api/v1/libraries/:name/dependents
   * GET /api/v1/libraries/:scope/:name/dependents
   *
   * Retrieve packages that depend on this library.
   */
  router.get(
    ["/:name/dependents", "/:scope/:name/dependents"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name } = extractPkgAndVersion(req);
      if (!name || !isValidPackageName(name)) {
        res.status(400).json({ error: "Valid package name is required" });
        return;
      }

      const dependents = database.getReverseDependencies(name);
      res.json({ name, count: dependents.length, dependents });
    },
  );

  router.use(packagesAdminRouter(storage, database));

  /**
   * GET /api/v1/libraries/:name/:version
   * GET /api/v1/libraries/:scope/:name/:version
   *
   * Get details for a specific package version, including metadata parsed
   * from the zip's package.mo file.
   */
  router.get(
    ["/:name/:version", "/:scope/:name/:version"],
    optionalAuth,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version, remoteNode, remotePackageName } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string" || !isValidPackageName(name)) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      if (!semver.valid(version)) {
        res.status(400).json({ error: `Invalid semantic version: "${version}"` });
        return;
      }

      const file = storage.read(name, version);
      if (!file) {
        // Spaces act as first-class installable packages
        const resolvedSpace = resolveInstallableSpace(database, name, req.user?.id, req.user?.role === "admin");
        if (resolvedSpace && (version === resolvedSpace.version || version === "0.1.0")) {
          const archive = buildSpacePackageArchive(database, resolvedSpace.space, version);
          res.json({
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
              const data = await upstreamRes.json();
              res.json(data);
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

          res.json({
            name,
            version,
            description: catalogLib.description,
            license: catalogLib.license,
            author,
            profile: "engineering-package",
            modelicaVersion: version,
            domain: catalogLib.domain,
            tier: catalogLib.tier,
            upstream: catalogLib.upstream,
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
      const contentHash = release?.content_hash || storage.getContentHash(name, version);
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
            console.warn("[Packages] Malformed stored manifest JSON for '%s@%s':", name, version, err);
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
        vulnerabilities: osv.vulnerabilities,
      };

      if (pkgRecord?.description) {
        res.json({
          name,
          version,
          description: pkgRecord.description,
          license: resolvedLicense,
          author: resolvedAuthor,
          profile: resolvedProfile,
          resourcesCount: resources.length,
          resources: resources.length > 0 ? resources : undefined,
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

        res.json({
          name,
          version,
          description: parsed.description ?? pkgRecord?.description ?? null,
          license: resolvedLicense,
          author: resolvedAuthor,
          profile: resolvedProfile,
          resourcesCount: resources.length,
          resources: resources.length > 0 ? resources : undefined,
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
        res.json({
          name,
          version,
          description: pkgRecord?.description ?? null,
          license: resolvedLicense,
          author: resolvedAuthor,
          profile: resolvedProfile,
          resourcesCount: resources.length,
          resources: resources.length > 0 ? resources : undefined,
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
  router.get(
    ["/:name/:version/files", "/:scope/:name/:version/files"],
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const isStream = req.query["stream"] === "true";
      const isTree = req.query["tree"] === "true";

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      let extractedDir = storage.getExtractedPath(name, version);
      if (!fs.existsSync(extractedDir) && storage.exists(name, version)) {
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
              const data = await upstreamRes.json();
              res.json(data);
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

        res.json({ name, version, primaryFile, files, tree });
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
        res.json({ name, version, files });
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

      const safeFileBase = `${name}-${version}`.replace(/[^a-zA-Z0-9._-]/g, "_");
      const file = await storage.readAsync(name, version);
      if (!file) {
        // Spaces act as first-class installable packages — bundle the Space Git Vault on the fly
        const resolvedSpace = resolveInstallableSpace(database, name, req.user?.id, req.user?.role === "admin");
        if (resolvedSpace && (version === resolvedSpace.version || version === "0.1.0")) {
          const archive = buildSpacePackageArchive(database, resolvedSpace.space, version);
          res.setHeader("Content-Type", "application/zip");
          res.setHeader("Content-Length", String(archive.buffer.length));
          res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}.zip"`);
          res.setHeader("ETag", `"sha256:${archive.sha256}"`);
          res.setHeader("X-Content-SHA256", archive.sha256);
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
                  console.warn("[Packages] Malformed upstream manifest.json for '%s@%s':", name, version, err);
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
                try {
                  await storage.store(name, version, nodeBuffer);
                  // Also extract and compile locally for index parity
                  const libraryPath = await storage.extractLibrary(name, version);
                  const { fileURLToPath } = await import("node:url");
                  const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
                  const workerScript = fileURLToPath(new URL(`../publish-worker${ext}`, import.meta.url));
                  jobQueue.enqueueProcess(
                    `${name}@${version}`,
                    workerScript,
                    {
                      name,
                      version,
                      libraryPath,
                      storageDir: storage.dataDir,
                      dbDir: database.dbDir,
                    },
                    { priority: "normal" },
                  );
                } catch {
                  // Ignore if it already exists or fails
                }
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

              try {
                await storage.store(name, version, nodeBuffer);
                const libraryPath = await storage.extractLibrary(name, version);
                const { fileURLToPath } = await import("node:url");
                const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
                const workerScript = fileURLToPath(new URL(`../publish-worker${ext}`, import.meta.url));
                jobQueue.enqueueProcess(
                  `${name}@${version}`,
                  workerScript,
                  {
                    name,
                    version,
                    libraryPath,
                    storageDir: storage.dataDir,
                    dbDir: database.dbDir,
                  },
                  { priority: "normal" },
                );
              } catch {
                // Ignore if storage/extraction already exists or fails
              }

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

      // Record download event for analytics
      database.recordPackageDownload(name, version);

      const contentHash = release?.content_hash || storage.getContentHash(name, version);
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
  router.get(
    ["/:name/:version/manifest", "/:scope/:name/:version/manifest"],
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const lens = (req.query["lens"] as string) || "npm";
      const variant = req.query["variant"] as string | undefined;

      if (!name || !version) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      try {
        if (lens === "lockfile") {
          res.json(resolveDataPackageLockfile(storage, database, name, version));
          return;
        }
        const { manifest } = await resolveCanonicalManifest(storage, database, name, version);
        const { resolvedManifest } = VariantResolver.resolveVariant(manifest, variant);

        if (lens === "aas") {
          res.json(ManifestLensEngine.projectToAasJson(resolvedManifest));
          return;
        }
        if (lens === "okh") {
          res.json(ManifestLensEngine.projectToOkhJson(resolvedManifest));
          return;
        }
        if (lens === "kpar") {
          res.json(ManifestLensEngine.projectToKpar(resolvedManifest));
          return;
        }
        if (lens === "datapackage") {
          res.json(ManifestLensEngine.projectToDataPackageJson(resolvedManifest));
          return;
        }
        res.json(ManifestLensEngine.projectToPackageJson(resolvedManifest));
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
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
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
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
        const cached = storage.readCachedAasx(name, version);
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

        if (!variant && (storage.exists(name, version) || Boolean(database.getPackage(name)))) {
          storage.storeCachedAasx(name, version, nodeBuf);
        }

        res.setHeader("Content-Type", "application/asset-administration-shell-package");
        res.setHeader("Content-Disposition", `attachment; filename="${name}-${version}.aasx"`);
        res.setHeader("Content-Length", nodeBuf.length);
        res.send(nodeBuf);
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/export/okh
   * GET /api/v1/libraries/:scope/:name/:version/export/okh
   * Export an Open Know-How (DIN SPEC 3105) compliant okh.json.
   */
  router.get(
    ["/:name/:version/export/okh", "/:scope/:name/:version/export/okh"],
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const variant = req.query["variant"] as string | undefined;

      if (!name || !version) {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      try {
        const { manifest } = await resolveCanonicalManifest(storage, database, name, version);
        const { resolvedManifest } = VariantResolver.resolveVariant(manifest, variant);
        const okhJson = ManifestLensEngine.projectToOkhJson(resolvedManifest);
        res.json(okhJson);
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/export/datapackage
   * GET /api/v1/libraries/:scope/:name/:version/export/datapackage
   * Export a Frictionless Data Package v2 / Engineering Data Package compliant datapackage.json.
   */
  router.get(
    ["/:name/:version/export/datapackage", "/:scope/:name/:version/export/datapackage"],
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const variant = req.query["variant"] as string | undefined;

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
        res.json(dpJson);
      } catch (err: unknown) {
        res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
      }
    },
  );

  // Compliance, supply-chain, SBOM, SLSA provenance, OSV audit & lockfile routes
  router.use(packagesComplianceRouter(storage, database));

  /**
   * GET /api/v1/libraries/:name/:version/lsp-bundle
   * GET /api/v1/libraries/:scope/:name/:version/lsp-bundle
   *
   * Download the optimized pre-computed bundle for the LSP client.
   * Includes index.json, icons.json, and all .mo source files.
   */
  router.get(
    ["/:name/:version/lsp-bundle", "/:scope/:name/:version/lsp-bundle"],
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (
        typeof name !== "string" ||
        typeof version !== "string" ||
        !isValidPackageName(name) ||
        !semver.valid(version)
      ) {
        res.status(400).json({ error: "Valid package name and semantic version are required" });
        return;
      }

      const safeFileBase = `${name}-${version}`.replace(/[^a-zA-Z0-9._-]/g, "_");
      const indexPath = storage.getIndexPath(name, version);
      const bundlePath = path.join(path.dirname(indexPath), "lsp-bundle.zip");

      if (!fs.existsSync(bundlePath)) {
        if (process.env["AIRGAP_ENFORCED"] === "true") {
          res
            .status(404)
            .json({ error: `LSP bundle not found locally for "${name}@${version}" (air-gapped mode enforced)` });
          return;
        }
        // FEDERATION: Proxy download from upstream and cache it
        try {
          const upstreamUrl = safeUpstreamUrl(
            `/api/v1/libraries/${encodeURIComponent(name)}/${encodeURIComponent(version)}/lsp-bundle`,
          );
          const upstreamRes = await safePublicFetch(upstreamUrl.toString());
          if (upstreamRes.ok) {
            const contentLength = Number(upstreamRes.headers.get("content-length"));
            if (contentLength > 50 * 1024 * 1024) {
              res.status(502).json({ error: "Upstream LSP bundle exceeds 50MB limit" });
              return;
            }
            const buffer = await upstreamRes.arrayBuffer();
            const nodeBuffer = Buffer.from(buffer);
            if (nodeBuffer.length > 50 * 1024 * 1024) {
              res.status(502).json({ error: "Upstream LSP bundle exceeds 50MB limit" });
              return;
            }

            const scanResult = await scanPackageArchive(nodeBuffer);
            if (!scanResult.valid) {
              res.status(502).json({
                error: `Upstream LSP bundle failed security screening: ${scanResult.violations.join(", ")}`,
              });
              return;
            }

            // Only cache bundle to disk if the package already exists locally
            if (storage.exists(name, version)) {
              fs.mkdirSync(path.dirname(bundlePath), { recursive: true });
              fs.writeFileSync(bundlePath, nodeBuffer);
            }

            res.setHeader("Content-Type", "application/zip");
            res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}-lsp-bundle.zip"`);
            res.setHeader("Content-Length", nodeBuffer.length);
            res.send(nodeBuffer);
            return;
          }
        } catch {
          // Fall through
        }

        res.status(404).json({ error: `LSP bundle not found for "${name}@${version}"` });
        return;
      }

      res.setHeader("Content-Type", "application/zip");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}-lsp-bundle.zip"`);
      res.sendFile(path.resolve(bundlePath));
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/salsa-index.db
   * GET /api/v1/libraries/:scope/:name/:version/salsa-index.db
   *
   * Download the pre-computed Salsa query engine SQLite index for the package.
   */
  router.get(
    ["/:name/:version/salsa-index.db", "/:scope/:name/:version/salsa-index.db"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (
        typeof name !== "string" ||
        typeof version !== "string" ||
        !isValidPackageName(name) ||
        !semver.valid(version)
      ) {
        res.status(400).json({ error: "Valid package name and semantic version are required" });
        return;
      }

      const indexPath = storage.getIndexPath(name, version);
      if (!fs.existsSync(indexPath)) {
        res.status(404).json({ error: `Salsa index not found for "${name}@${version}"` });
        return;
      }

      const safeFileBase = `${name}-${version}`.replace(/[^a-zA-Z0-9._-]/g, "_");
      res.setHeader("Content-Type", "application/vnd.sqlite3");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}-salsa-index.db"`);
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.sendFile(path.resolve(indexPath));
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/index.msidx
   * GET /api/v1/libraries/:scope/:name/:version/index.msidx
   *
   * Download (or Range-query) the pre-computed relocatable binary package index (.msidx).
   * Supports HTTP 206 Partial Content via Express sendFile + Accept-Ranges: bytes.
   */
  router.get(
    ["/:name/:version/index.msidx", "/:scope/:name/:version/index.msidx"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (
        typeof name !== "string" ||
        typeof version !== "string" ||
        !isValidPackageName(name) ||
        !semver.valid(version)
      ) {
        res.status(400).json({ error: "Valid package name and semantic version are required" });
        return;
      }

      const msidxPath = storage.getBinaryIndexPath(name, version);
      if (!fs.existsSync(msidxPath)) {
        res.status(404).json({ error: `Binary package index not found for "${name}@${version}"` });
        return;
      }

      const safeFileBase = `${name}-${version}`.replace(/[^a-zA-Z0-9._-]/g, "_");
      try {
        const reqModule = createRequire(import.meta.url);
        const { parsePackageIndexHeader, MSIDX_HEADER_SIZE } = reqModule(
          "@modelscript/runtime",
        ) as typeof import("@modelscript/runtime");
        const fd = fs.openSync(msidxPath, "r");
        try {
          const hdrBuf = Buffer.alloc(MSIDX_HEADER_SIZE);
          const bytesRead = fs.readSync(fd, hdrBuf, 0, MSIDX_HEADER_SIZE, 0);
          if (bytesRead === MSIDX_HEADER_SIZE) {
            const hdr = parsePackageIndexHeader(hdrBuf);
            const etag = `"msidx-abi${hdr.compilerAbiVersion}-${hdr.contentHashHex}"`;
            res.setHeader("ETag", etag);
            if (req.headers["if-none-match"] === etag) {
              res.status(304).end();
              return;
            }
          }
        } finally {
          fs.closeSync(fd);
        }
      } catch {
        // Non-fatal: still serve the file even if ETag probe fails
      }

      res.setHeader("Content-Type", "application/vnd.modelscript.index");
      res.setHeader("Accept-Ranges", "bytes");
      res.setHeader("Content-Disposition", `attachment; filename="${safeFileBase}.msidx"`);
      res.setHeader(
        "Cache-Control",
        req.query["hash"] ? "public, max-age=31536000, immutable" : "public, max-age=86400, must-revalidate",
      );
      const acceptEncoding = String(req.headers["accept-encoding"] || "");
      if (!req.headers["range"] && /\bgzip\b/i.test(acceptEncoding)) {
        res.setHeader("Content-Encoding", "gzip");
        res.setHeader("Vary", "Accept-Encoding");
        fs.createReadStream(path.resolve(msidxPath))
          .pipe(zlib.createGzip({ level: 1 }))
          .pipe(res);
        return;
      }
      res.sendFile(path.resolve(msidxPath));
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/memos
   * GET /api/v1/libraries/:scope/:name/:version/memos
   *
   * Federated API: Query specific memoized keys from the pre-computed salsa-index.db.
   * Query params: `keys` (comma-separated string of memo keys).
   */
  router.get(
    ["/:name/:version/memos", "/:scope/:name/:version/memos"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const keysParam = req.query["keys"];

      if (
        typeof name !== "string" ||
        typeof version !== "string" ||
        !isValidPackageName(name) ||
        !semver.valid(version)
      ) {
        res.status(400).json({ error: "Valid package name and semantic version are required" });
        return;
      }

      if (typeof keysParam !== "string" || !keysParam) {
        res.status(400).json({ error: "Missing 'keys' query parameter" });
        return;
      }

      const indexPath = storage.getIndexPath(name, version);
      if (!fs.existsSync(indexPath)) {
        res.status(404).json({ error: `Salsa index not found for "${name}@${version}"` });
        return;
      }

      const keys = String(keysParam).split(",").slice(0, 200);
      const result: Record<string, unknown> = {};

      try {
        // Import dynamically to avoid top-level better-sqlite3 requirement if not needed
        const reqModule = createRequire(import.meta.url);
        const Database = reqModule("better-sqlite3") as new (
          filename: string,
          options?: { readonly?: boolean | undefined },
        ) => {
          prepare(sql: string): { all(...params: unknown[]): unknown[] };
          close(): void;
        };
        const db = new Database(indexPath, { readonly: true });
        try {
          if (keys.length > 0) {
            const placeholders = keys.map(() => "?").join(",");
            const stmt = db.prepare(`SELECT key, data FROM memos WHERE key IN (${placeholders})`);
            const rows = stmt.all(...keys) as { key: string; data: string }[];

            for (const row of rows) {
              result[row.key] = JSON.parse(row.data);
            }
          }
        } finally {
          db.close();
        }
        res.json({ memos: result });
      } catch {
        res.status(500).json({ error: "Failed to read salsa index" });
      }
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/status
   * GET /api/v1/libraries/:scope/:name/:version/status
   *
   * Check the SVG generation job status for a library version.
   */
  router.get(
    ["/:name/:version/status", "/:scope/:name/:version/status"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      const jobKey = `${name}@${version}`;
      const status = jobQueue.getStatus(jobKey);

      if (!status) {
        const pkg = database.getPackage(name);
        const ver = pkg ? database.getPackageVersion(pkg.id, version) : null;
        if (ver || storage.exists(name, version)) {
          const classes = database.getClasses(name, version);
          res.json({
            name,
            version,
            status: "completed",
            classesProcessed: classes.length,
            logs: [],
          });
          return;
        }
        res.status(404).json({ error: `No job found for "${jobKey}"` });
        return;
      }

      res.json({ name, version, ...status });
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/logs/stream
   * GET /api/v1/libraries/:scope/:name/:version/logs/stream
   *
   * Real-time Server-Sent Events (SSE) stream for job processing logs and status updates.
   */
  router.get(
    ["/:name/:version/logs/stream", "/:scope/:name/:version/logs/stream"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      const jobKey = `${name}@${version}`;
      const initial = jobQueue.getStatus(jobKey);

      res.setHeader("Content-Type", "text/event-stream");
      res.setHeader("Cache-Control", "no-cache, no-transform");
      res.setHeader("Connection", "keep-alive");
      const flushableRes = res as Response & { flushHeaders?: (() => void) | undefined };
      if (typeof flushableRes.flushHeaders === "function") {
        flushableRes.flushHeaders();
      }

      // Send initial snapshot
      const payload = {
        status: initial?.status ?? "pending",
        logs: initial?.logs ?? [],
        classesProcessed: initial?.classesProcessed ?? 0,
        error: initial?.error,
      };
      res.write(`event: init\ndata: ${JSON.stringify(payload)}\n\n`);

      // If job is already complete or failed, close after sending initial state
      if (initial?.status === "completed" || initial?.status === "failed") {
        setTimeout(() => {
          if (!res.writableEnded) res.end();
        }, 100);
        return;
      }

      const onLog = (line: string) => {
        if (!res.writableEnded) {
          res.write(`event: log\ndata: ${JSON.stringify({ line })}\n\n`);
        }
      };

      const onProgress = (classesProcessed: number) => {
        if (!res.writableEnded) {
          res.write(`event: progress\ndata: ${JSON.stringify({ classesProcessed })}\n\n`);
        }
      };

      const onStatus = (statusData: { status: JobStatus; error?: string | undefined }) => {
        if (!res.writableEnded) {
          res.write(`event: status\ndata: ${JSON.stringify(statusData)}\n\n`);
          if (statusData.status === "completed" || statusData.status === "failed") {
            setTimeout(() => {
              if (!res.writableEnded) res.end();
            }, 200);
          }
        }
      };

      jobQueue.on(`log:${jobKey}`, onLog);
      jobQueue.on(`progress:${jobKey}`, onProgress);
      jobQueue.on(`status:${jobKey}`, onStatus);

      req.on("close", () => {
        jobQueue.off(`log:${jobKey}`, onLog);
        jobQueue.off(`progress:${jobKey}`, onProgress);
        jobQueue.off(`status:${jobKey}`, onStatus);
      });
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/classes
   * GET /api/v1/libraries/:scope/:name/:version/classes
   *
   * List all classes for a library version. Supports optional
   * `?kind=` and `?q=` query parameters for filtering.
   */
  router.get(
    ["/:name/:version/classes", "/:scope/:name/:version/classes"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      const kind = typeof req.query["kind"] === "string" ? req.query["kind"] : undefined;
      const q = typeof req.query["q"] === "string" ? req.query["q"] : undefined;

      const classes = database.getClasses(name, version, { kind, q });
      res.json({ name, version, classes });
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/classes/:className
   * GET /api/v1/libraries/:scope/:name/:version/classes/:className
   *
   * Get details for a specific class, including extends and components.
   */
  router.get(
    ["/:name/:version/classes/:className", "/:scope/:name/:version/classes/:className"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const className = req.params["className"];

      if (typeof name !== "string" || typeof version !== "string" || typeof className !== "string") {
        res.status(400).json({ error: "Package name, version, and class name are required" });
        return;
      }

      const cls = database.getClass(name, version, className);
      if (!cls) {
        res.status(404).json({ error: `Class "${className}" not found in ${name}@${version}` });
        return;
      }

      const extractedDir = storage.getExtractedPath(name, version);
      const inspected = inspectClassSource(extractedDir, name, version, className, cls.classKind);

      res.json({
        name,
        version,
        className,
        ...cls,
        components: cls.components.length > 0 ? cls.components : inspected.extractedComponents,
        sourceFile: inspected.sourceFile,
        sourceCode: inspected.sourceCode,
        equations: inspected.equations,
        ...(inspected.sysmlConfig ? { sysmlConfig: inspected.sysmlConfig } : {}),
        ...(inspected.cadResourceUrl ? { cadResourceUrl: inspected.cadResourceUrl } : {}),
      });
    },
  );

  function injectPackageLabelIfBare(svg: string, className: string): string {
    // Check if SVG already has non-empty text content
    const textMatches = svg.match(/<text\b[^>]*>([\s\S]*?)<\/text>/gi);
    if (
      textMatches &&
      textMatches.some((t) => {
        let stripped = t;
        let prev: string;
        do {
          prev = stripped;
          stripped = stripped.replace(/<[^>]*>/g, "");
        } while (stripped !== prev);
        return stripped.replace(/[<>]/g, "").trim().length > 0;
      })
    ) {
      return svg;
    }
    // Check if SVG has distinct inner graphical elements
    if (/<(line|circle|path|polygon|polyline|ellipse|image)\b/i.test(svg)) {
      return svg;
    }

    const shortName = className.split(".").pop() || className;
    if (!shortName) return svg;

    const vbMatch = svg.match(/viewBox="([^"]+)"/i);
    let centerX = 0;
    let centerY = 8;
    if (vbMatch) {
      const parts = vbMatch[1]!
        .trim()
        .split(/[\s,]+/)
        .map(Number);
      if (parts.length === 4 && parts.every((n) => !isNaN(n))) {
        const [minX, minY, w, h] = parts;
        centerX = minX! + w! / 2;
        centerY = minY! + h! / 2 + h! * 0.04;
      }
    }

    const fontSize = Math.max(16, Math.min(32, Math.round(240 / Math.max(shortName.length, 6))));
    const escaped = shortName
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&apos;");

    const textElement = `<g class="package-label"><text x="${centerX}" y="${centerY}" font-family="'Open Sans', 'Helvetica Neue', Arial, sans-serif" font-size="${fontSize}" font-weight="bold" text-anchor="middle" dominant-baseline="central" fill="#333333">${escaped}</text></g>`;

    return svg.replace(/<\/svg\s*>/i, `${textElement}</svg>`);
  }

  /**
   * GET /api/v1/libraries/:name/:version/classes/:className/icon.svg
   * GET /api/v1/libraries/:scope/:name/:version/classes/:className/icon.svg
   *
   * Serve the icon SVG for a specific class.
   */
  router.get(
    ["/:name/:version/classes/:className/icon.svg", "/:scope/:name/:version/classes/:className/icon.svg"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const className = req.params["className"];

      if (typeof name !== "string" || typeof version !== "string" || typeof className !== "string") {
        res.status(400).json({ error: "Package name, version, and class name are required" });
        return;
      }
      const currentClassName: string = className;

      function resolveClassIcon(targetClassName: string): string | null {
        // 1. Direct read in current package
        let bSvg = storage.readSvg(name, version, targetClassName, "icon");
        if (bSvg) return bSvg;

        // 2. Relative resolution in current package
        const classParts = currentClassName.split(".");
        for (let i = classParts.length - 1; i > 0; i--) {
          const candidateFqn = `${classParts.slice(0, i).join(".")}.${targetClassName}`;
          bSvg = storage.readSvg(name, version, candidateFqn, "icon");
          if (bSvg) return bSvg;
        }

        // 3. Cross-library check (e.g. Modelica.Icons.*)
        const parts = targetClassName.split(".");
        const libCandidate = parts[0];
        if (libCandidate && libCandidate !== name) {
          const pkgRec = database.getPackage(libCandidate);
          const candidateVersions: string[] = [];
          if (pkgRec) {
            candidateVersions.push(...database.getPackageVersions(pkgRec.id).map((v) => v.version));
          }
          if (libCandidate === "Modelica") {
            if (!candidateVersions.includes("4.0.0")) candidateVersions.unshift("4.0.0");
            if (!candidateVersions.includes("4.1.0")) candidateVersions.unshift("4.1.0");
            if (!candidateVersions.includes("3.2.3")) candidateVersions.push("3.2.3");
          }
          for (const candVer of candidateVersions) {
            bSvg = storage.readSvg(libCandidate, candVer, targetClassName, "icon");
            if (bSvg) return bSvg;
          }
        }
        return null;
      }

      // 1. Check for custom package icon on disk (override)
      let svg = storage.readSvg(name, version, className, "icon");
      if (svg) {
        svg = injectPackageLabelIfBare(svg, className);
      }
      if (svg && svg.includes("modelica://")) {
        const extracted = storage.getExtractedPath(name, version);
        if (extracted && fs.existsSync(extracted)) {
          svg = svg.replace(
            /(?:href|xlink:href)=["']modelica:\/\/([^/]+)\/([^"']+)["']/gi,
            (match, libName, relPath) => {
              const candidatePaths = [
                path.join(extracted, relPath),
                path.join(extracted, libName, relPath),
                path.join(extracted, "Resources", relPath.replace(/^Resources\/?/i, "")),
                path.join(extracted, "Resources", "images", path.basename(relPath)),
              ];
              for (const cand of candidatePaths) {
                if (fs.existsSync(cand)) {
                  try {
                    const ext = path.extname(cand).slice(1).toLowerCase();
                    const mime =
                      ext === "svg" ? "image/svg+xml" : ext === "jpg" || ext === "jpeg" ? "image/jpeg" : "image/png";
                    const b64 = fs.readFileSync(cand).toString("base64");
                    return `href="data:${mime};base64,${b64}"`;
                  } catch (err) {
                    console.warn("[Packages] Failed to inline icon asset '%s':", cand, err);
                  }
                }
              }
              return match;
            },
          );
        }
      }

      const hasDistinctVisual =
        svg &&
        !svg.includes('viewBox="0 0 120 80"') &&
        (/<(line|circle|path|polygon|polyline|ellipse)\b/i.test(svg) ||
          /<image\b[^>]*\b(?:href|xlink:href)=["'](?!\s*["']|modelica:\/\/)/i.test(svg) ||
          /<text\b[^>]*>(?:(?!<\/?text\b)[^<])+<\/text>/i.test(svg) ||
          /<rect\b[^>]*\b(?:rx="[^0]|ry="[^0]|fill="url\(#|width="(?!200(?:\.0+)?")[^"]+"|height="(?!200(?:\.0+)?")[^"]+)/i.test(
            svg,
          ));

      if (hasDistinctVisual) {
        res.setHeader("Content-Type", "image/svg+xml");
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
        );
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "public, max-age=300");
        res.send(svg);
        return;
      }

      // 2. If this is the root package (e.g. Modelica, or className === name), serve language icon
      const isRoot = className === name || className === name.split("/").pop() || className === "root";
      if (isRoot) {
        let domain = name;
        const catalogLib =
          getStdlibById(name) ??
          getStdlibCatalog().libraries.find((l) => l.packageName.toLowerCase() === name.toLowerCase());
        if (catalogLib?.language) {
          domain = catalogLib.language;
        }
        const pkgRecord = database.getPackage(name);
        if (pkgRecord) {
          const verRow = database.getPackageVersion(pkgRecord.id, version);
          if (verRow) {
            if (verRow.manifest) {
              try {
                const parsedM = JSON.parse(verRow.manifest);
                if (typeof parsedM.language === "string") domain = parsedM.language;
                else if (typeof parsedM.modelscript?.language === "string") domain = parsedM.modelscript.language;
              } catch (err) {
                console.warn("[Packages] Malformed manifest JSON for '%s@%s':", name, version, err);
              }
            }
            const artifacts = database.getArtifacts(verRow.id);
            for (const a of artifacts) {
              const t = a.type.toLowerCase();
              if (t === "cad" || t === "step") {
                domain = "step";
                break;
              }
              if (t === "sysml" || t === "sysml2" || t === "kerml") {
                domain = "sysml2";
                break;
              }
              if (t === "scad") {
                domain = "scad";
                break;
              }
              if (t === "ssp") {
                domain = "ssp";
                break;
              }
              if (t === "urdf") {
                domain = "urdf";
                break;
              }
              if (t === "spice") {
                domain = "spice";
                break;
              }
              if (t === "epanet") {
                domain = "epanet";
                break;
              }
              if (t === "swmm") {
                domain = "swmm";
                break;
              }
            }
          }
        }
        if (domain === name) {
          const classes = database.getClasses(name, version);
          if (classes.some((c) => c.class_kind.toLowerCase().includes("sysml"))) {
            domain = "sysml2";
          }
        }
        const langSvg = getLanguageIconSvg(domain);
        if (langSvg) {
          res.setHeader("Content-Type", "image/svg+xml");
          res.setHeader(
            "Content-Security-Policy",
            "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
          );
          res.setHeader("X-Content-Type-Options", "nosniff");
          res.setHeader("Cache-Control", "public, max-age=300");
          res.send(langSvg);
          return;
        }
      }

      // 3. If class has no direct icon, check its inheritance chain (extends)
      const cls = database.getClass(name, version, className);
      if (cls && cls.extends && cls.extends.length > 0) {
        for (const baseClass of cls.extends) {
          let baseSvg = resolveClassIcon(baseClass);
          if (baseSvg) {
            if (baseClass === "Modelica.Icons.Package" || baseClass.endsWith(".Package")) {
              baseSvg = injectPackageLabelIfBare(baseSvg, className);
            }
            if (
              !baseSvg.includes('viewBox="0 0 120 80"') &&
              (/<(line|circle|path|polygon|polyline|ellipse|image|text)\b/i.test(baseSvg) ||
                /<rect\b[^>]*\b(?:rx="[^0]|ry="[^0])/i.test(baseSvg))
            ) {
              res.setHeader("Content-Type", "image/svg+xml");
              res.setHeader(
                "Content-Security-Policy",
                "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
              );
              res.setHeader("X-Content-Type-Options", "nosniff");
              res.setHeader("Cache-Control", "public, max-age=300");
              res.send(baseSvg);
              return;
            }
          }
        }
      }

      // 4. Default class-kind icon fallback for standard Modelica packages/blocks
      if (cls) {
        let fallbackClass: string | null = null;
        if (cls.classKind === "package") fallbackClass = "Modelica.Icons.Package";
        else if (cls.classKind === "record") fallbackClass = "Modelica.Icons.RecordsPackage";
        else if (cls.classKind === "type") fallbackClass = "Modelica.Icons.TypesPackage";
        else if (cls.classKind === "function") fallbackClass = "Modelica.Icons.FunctionsPackage";
        else if (cls.classKind === "block") fallbackClass = "Modelica.Blocks.Icons.Block";

        if (fallbackClass) {
          let fallbackSvg = resolveClassIcon(fallbackClass);
          if (fallbackSvg) {
            if (fallbackClass === "Modelica.Icons.Package") {
              fallbackSvg = injectPackageLabelIfBare(fallbackSvg, className);
            }
            res.setHeader("Content-Type", "image/svg+xml");
            res.setHeader(
              "Content-Security-Policy",
              "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox",
            );
            res.setHeader("X-Content-Type-Options", "nosniff");
            res.setHeader("Cache-Control", "public, max-age=300");
            res.send(fallbackSvg);
            return;
          }
        }
      }

      // 5. Otherwise return 204 No Content for missing class icon so frontend displays semantic Octicon
      res.status(204).end();
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/icons
   * GET /api/v1/libraries/:scope/:name/:version/icons
   *
   * Serve all icon SVGs as a JSON map { className: svgString }.
   * Used by the LSP to bulk-populate the icon cache when lsp-bundle is unavailable.
   */
  router.get(
    ["/:name/:version/icons", "/:scope/:name/:version/icons"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      const classNames = storage.listClasses(name, version);
      const icons: Record<string, string> = {};

      for (const className of classNames) {
        let svg = storage.readSvg(name, version, className, "icon");
        if (svg) {
          svg = injectPackageLabelIfBare(svg, className);
          const hasVisual = /<(line|rect|circle|path|polygon|polyline|ellipse|text|image)\b/i.test(svg);
          if (hasVisual) {
            icons[className] = svg;
          }
        }
      }

      res.json({ icons });
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/classes/:className/diagram.svg
   * GET /api/v1/libraries/:scope/:name/:version/classes/:className/diagram.svg
   *
   * Serve the diagram SVG for a specific class.
   */
  router.get(
    ["/:name/:version/classes/:className/diagram.svg", "/:scope/:name/:version/classes/:className/diagram.svg"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const className = req.params["className"];

      if (typeof name !== "string" || typeof version !== "string" || typeof className !== "string") {
        res.status(400).json({ error: "Package name, version, and class name are required" });
        return;
      }

      let svg = storage.readSvg(name, version, className, "diagram");
      // If svg contains a synthetic SysML 2 diagram (with stereotype «), discard it
      if (svg && (svg.includes("«") || svg.includes('viewBox="0 0 680 240"'))) {
        svg = null;
      }

      if (!svg) {
        // Only generate polyglot class diagram for non-Modelica classes (e.g. SysML v2)
        const isModelica = name.toLowerCase().includes("modelica") || !className.toLowerCase().includes("sysml");
        if (!isModelica) {
          const cls = database.getClass(name, version, className);
          if (cls && cls.classKind.startsWith("sysml")) {
            const generated = renderPolyglotClassDiagramSvg(
              {
                className,
                classKind: cls.classKind,
                description: cls.description,
                documentation: cls.documentation,
                baseClasses: cls.extends,
                components: cls.components.map((c) => ({
                  name: c.component_name,
                  typeName: c.type_name,
                  description: c.description,
                  causality: c.causality,
                  variability: c.variability,
                  modifiers: c.modifiers.map((m) => ({ name: m.modifier_name, value: m.modifier_value })),
                })),
              },
              cls.classKind.startsWith("sysml") ? "SysML v2" : cls.classKind.replace(/_/g, " "),
            );
            storage.storeSvg(name, version, className, generated.iconSvg, generated.diagramSvg);
            svg = generated.diagramSvg;
          }
        }
      }
      if (!svg) {
        res.status(204).end();
        return;
      }

      // Return 204 if the diagram has no meaningful visual content
      const hasVisual = /<(line|rect|circle|path|polygon|polyline|ellipse|text|image)\b/i.test(svg);
      if (!hasVisual) {
        res.status(204).end();
        return;
      }

      const svgEtag = `"${crypto.createHash("sha256").update(svg).digest("hex").slice(0, 16)}"`;
      res.setHeader("Content-Type", "image/svg+xml");
      res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.setHeader("ETag", svgEtag);

      if (req.headers["if-none-match"] === svgEtag) {
        res.status(304).end();
        return;
      }

      res.send(svg);
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/resources/*
   * GET /api/v1/libraries/:scope/:name/:version/resources/*
   *
   * Serve files from an extracted library's directory.
   * Used to resolve `modelica://` URIs in documentation HTML.
   * e.g. modelica://Modelica/Resources/Images/foo.png
   *   → GET /api/v1/libraries/Modelica/4.1.0/resources/Resources/Images/foo.png
   */
  router.get(
    ["/:name/:version/resources/{*path}", "/:scope/:name/:version/resources/{*path}"],
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      // path-to-regexp v8 returns wildcard captures as arrays
      const rawPath = req.params["path"];
      const resourcePath = Array.isArray(rawPath) ? rawPath.join("/") : String(rawPath || "");

      if (!name || !version || !resourcePath) {
        res.status(400).json({ error: "Missing required parameters" });
        return;
      }

      const extractedDir = storage.getExtractedPath(name, version);
      const filePath = path.join(extractedDir, resourcePath);

      // Security: ensure the resolved path is within the extracted directory
      const safeBase = path.resolve(extractedDir);
      const resolved = path.resolve(filePath);
      if (resolved !== safeBase && !resolved.startsWith(safeBase + path.sep)) {
        res.status(403).json({ error: "Access denied" });
        return;
      }

      if (!fs.existsSync(resolved)) {
        res.status(404).json({ error: "Resource not found" });
        return;
      }

      res.setHeader(
        "Content-Security-Policy",
        "default-src 'none'; style-src 'unsafe-inline'; img-src data: 'self'; sandbox",
      );
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
      res.sendFile(resolved);
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/cad-mesh/{*path}
   * GET /api/v1/libraries/:scope/:name/:version/cad-mesh/{*path}
   *
   * Serve pre-tessellated WebGL CAD mesh JSON for a STEP file.
   */
  router.get(
    ["/:name/:version/cad-mesh/{*path}", "/:scope/:name/:version/cad-mesh/{*path}"],
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const rawPath = req.params["path"];
      const relPath = Array.isArray(rawPath) ? rawPath.join("/") : String(rawPath || "");

      if (!name || !version || !relPath) {
        res.status(400).json({ error: "Missing required parameters" });
        return;
      }

      // Check if pre-tessellated mesh exists in storage
      const cached = storage.readCadMesh(name, version, relPath);
      if (cached) {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
        res.send(cached);
        return;
      }

      // If not cached yet, attempt on-demand conversion from extracted STEP file
      try {
        const extractedDir = storage.getExtractedPath(name, version);
        const safeBase = path.resolve(extractedDir);
        const stepFilePath = path.resolve(extractedDir, relPath);
        if (stepFilePath !== safeBase && !stepFilePath.startsWith(safeBase + path.sep)) {
          res.status(403).json({ error: "Access denied" });
          return;
        }
        if (fs.existsSync(stepFilePath)) {
          const fileBuf = fs.readFileSync(stepFilePath);
          const text = fileBuf.toString("utf-8");
          const { convertStepBufferToJson } = await import("../util/cad-converter.js");
          const meshData = await convertStepBufferToJson(new Uint8Array(fileBuf), text);
          const jsonStr = JSON.stringify(meshData);
          storage.storeCadMesh(name, version, relPath, jsonStr);
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          res.send(jsonStr);
          return;
        }
      } catch (err) {
        console.warn("[cad-mesh] On-demand conversion failed for %s@%s/%s:", name, version, relPath, err);
      }

      res.status(404).json({ error: "Pre-tessellated CAD mesh not found" });
    },
  );

  return router;
}
