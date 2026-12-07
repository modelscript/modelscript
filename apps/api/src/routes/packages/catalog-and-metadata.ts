// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RequestHandler, Router } from "express";
import { Router as createRouter } from "express";
import fs from "node:fs";
import path from "node:path";
import semver from "semver";

import { getStdlibById, getStdlibCatalog } from "@modelscript/exchange";
import type { ManufacturingManifestSection } from "@modelscript/runtime";
import type { LibraryDatabase } from "../../database.js";
import {
  matchesManufacturingFilter,
  rowToManufacturingSummary,
  type ManufacturingCapabilityFilter,
  type ManufacturingSummaryDto,
} from "../../database/repositories/manufacturing.js";
import type { JobQueue } from "../../jobs.js";
import { canUserAccessPackage, optionalAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute, type InferObject } from "../../middleware/typed-route.js";
import type { LibraryStorage } from "../../storage.js";
import { comparePackageVulnerabilities } from "../../util/osv-scanner.js";
import { resolveInstallableSpace } from "../../util/space-as-package.js";
import { isValidPackageName } from "../packages-admin.js";
import { extractPkgAndVersion, isScopeInvalid } from "../packages-compliance.js";
import {
  createPackageAccessGuard,
  fetchUpstreamRegistry,
  getFederatedUpstreamCandidates,
  PERSONA_DISPLAY_LABEL,
  PERSONA_DOMAIN_AFFINITY,
  safeUpstreamRegistryUrl,
} from "./package-helpers.js";

function isToyPackage(pkgName: string): boolean {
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
}

function getUnitConversionHint(oldU: string, newU: string): string | undefined {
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
}

function findStepFiles(dir: string): string[] {
  if (!fs.existsSync(dir)) return [];
  const results: string[] = [];
  const walk = (current: string, rel: string): void => {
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
}

const PACKAGE_JOB_STATUS_SCHEMA = {
  type: "object",
  nullable: true,
  required: true,
  properties: {
    status: { type: "string", enum: ["pending", "processing", "completed", "failed"] as const, required: true },
    classesProcessed: { type: "number" },
    error: { type: "string" },
  },
} as const;

const PACKAGE_LIST_ITEM_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", required: true },
    versions: { type: "array", required: true, items: { type: "string" } },
    latestVersion: { type: "string", required: true, nullable: true },
    profile: { type: "string", required: true },
    resourcesCount: { type: "number" },
    description: { type: "string" },
    license: { type: "string" },
    author: { type: "string" },
    scope: { type: "string" },
    publishedAt: { type: "string" },
    totalDownloads: { type: "number", required: true },
    downloads30d: { type: "number", required: true },
    downloads7d: { type: "number", required: true },
    dependentsCount: { type: "number", required: true },
    recommendationScore: { type: "number", required: true },
    recommendationReason: { type: "string" },
    isDeprecated: { type: "boolean", required: true },
    deprecationReason: { type: "string", required: true, nullable: true },
    isYanked: { type: "boolean", required: true },
    language: { type: "string", required: true },
    domains: { type: "array", required: true, items: { type: "string" } },
    manufacturing: {
      type: "object",
      properties: {
        kind: { type: "string", required: true },
        taxonomy: { type: "array", items: { type: "string" } },
        provides: { type: "array", items: { type: "string" } },
        targets: { type: "array", items: { type: "string" } },
        certified: { type: "boolean" },
        toleranceMinMm: { type: "number" },
        roughnessMinUm: { type: "number" },
        maxPowerKw: { type: "number" },
        maxTempK: { type: "number" },
        maxSpindleRpm: { type: "number" },
        qualifiedMaterials: { type: "array", items: { type: "string" } },
      },
      additionalProperties: true,
    },
    jobStatus: PACKAGE_JOB_STATUS_SCHEMA,
  },
} as const;

const PACKAGE_RELEASE_SCHEMA = {
  type: "object",
  properties: {
    version: { type: "string", required: true },
    isYanked: { type: "boolean", required: true },
    yankReason: { type: "string", nullable: true },
    isDeprecated: { type: "boolean", required: true },
    deprecationReason: { type: "string", nullable: true },
    publishedAt: { type: "string", nullable: true },
  },
} as const;

const PACKAGE_VERSIONS_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    name: { type: "string", required: true },
    versions: { type: "array", required: true, items: { type: "string" } },
    releases: { type: "array", required: true, items: PACKAGE_RELEASE_SCHEMA },
    kind: { type: "string" },
    spaceId: { type: "string" },
  },
} as const;

const skipInvalidScope: RequestHandler = (req, _res, next) => {
  if (isScopeInvalid(req)) {
    next("route");
    return;
  }
  next();
};

export function createCatalogAndMetadataRouter(
  storage: LibraryStorage,
  jobQueue: JobQueue,
  database: LibraryDatabase,
): Router {
  const router = createRouter();
  const packageAccessGuard = createPackageAccessGuard(database);

  /**
   * GET /api/v1/libraries
   *
   * List all published packages with their versions, ranked by multi-signal
   * popularity (downloads, velocity, reverse dependencies), query relevance,
   * and personalized persona/topic affinity.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: "/",
      summary: "List and search published packages",
      tags: ["packages"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          q: {
            type: "string",
            description: "Search query matching package name, description, author, scope, or domain.",
          },
          author: { type: "string", description: "Filter packages by author username or scope." },
          sort: { type: "string", description: "Sort order: recommended, name, recent, dependents, or downloads." },
          limit: { type: "number", description: "Maximum number of packages to return (1-200)." },
          offset: { type: "number", description: "Number of packages to skip for pagination." },
          mfgKind: {
            type: "string",
            description: "Filter by manufacturing package kind (ump, material, tool, process-plan).",
          },
          taxonomy: { type: "string", description: "Filter by manufacturing taxonomy code (e.g. DIN8580:3.2)." },
          trait: { type: "string", description: "Filter by provided manufacturing physical trait." },
          material: { type: "string", description: "Filter by qualified material compatibility." },
          maxToleranceMm: { type: "number", description: "Filter by minimum achievable tolerance <= maxToleranceMm." },
          maxRoughnessUm: {
            type: "number",
            description: "Filter by minimum achievable roughness Ra <= maxRoughnessUm.",
          },
          target: {
            type: "string",
            description: "Filter by supported execution target (gcode, qif, plcopen, aasx, etc.).",
          },
          qualified: {
            type: "string",
            description: "When 'true', filter to certified/qualified manufacturing packages.",
          },
        },
      } as const,
      responses: {
        200: {
          description: "List of matching packages",
          schema: {
            type: "object",
            properties: {
              packages: { type: "array", required: true, items: PACKAGE_LIST_ITEM_SCHEMA },
              total: { type: "number" },
              limit: { type: "number" },
              offset: { type: "number" },
            },
          } as const,
        },
      },
    },
    async ({ req, query, send }) => {
      const q = query.q;
      const searchQuery = typeof q === "string" ? q.trim() : undefined;
      const rawAuthor = typeof query.author === "string" ? query.author.trim().toLowerCase() : undefined;
      const authorFilter = rawAuthor ? rawAuthor.replace(/^@/, "") : undefined;
      const rawSort = typeof query.sort === "string" ? query.sort.trim().toLowerCase() : undefined;
      const mfgFilter: ManufacturingCapabilityFilter = {
        ...(typeof query.mfgKind === "string" && query.mfgKind.trim() ? { kind: query.mfgKind.trim() } : {}),
        ...(typeof query.taxonomy === "string" && query.taxonomy.trim() ? { taxonomy: query.taxonomy.trim() } : {}),
        ...(typeof query.trait === "string" && query.trait.trim() ? { trait: query.trait.trim() } : {}),
        ...(typeof query.material === "string" && query.material.trim() ? { material: query.material.trim() } : {}),
        ...(typeof query.maxToleranceMm === "number" && Number.isFinite(query.maxToleranceMm)
          ? { maxToleranceMm: query.maxToleranceMm }
          : {}),
        ...(typeof query.maxRoughnessUm === "number" && Number.isFinite(query.maxRoughnessUm)
          ? { maxRoughnessUm: query.maxRoughnessUm }
          : {}),
        ...(typeof query.target === "string" && query.target.trim() ? { target: query.target.trim() } : {}),
        ...(query.qualified === "true" ? { certified: true } : {}),
      };
      const hasMfgFilter = Object.keys(mfgFilter).length > 0;
      const mfgCapsByLatest = database.listManufacturingCapabilitiesByLatest();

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

      const storageNames = new Set<string>();
      for (const pkgName of await storage.listAsync()) {
        if (!isToyPackage(pkgName)) storageNames.add(pkgName);
      }
      for (const pkgName of snapshot.packagesByName.keys()) {
        if (!isToyPackage(pkgName)) storageNames.add(pkgName);
      }
      // Always deploy and include open source Modelica libraries from catalog
      for (const pkgName of catalogByPkgName.keys()) {
        if (!isToyPackage(pkgName)) storageNames.add(pkgName);
      }
      const names = Array.from(storageNames)
        .filter((pkgName) => canUserAccessPackage(database, pkgName, req.user))
        .sort();

      const allPackages = await Promise.all(
        names.map(async (name) => {
          const catalogLib = getStdlibById(name) ?? catalogByPkgName.get(name);
          const pkgRecord = snapshot.packagesByName.get(name);
          const storageVersions = await storage.versionsAsync(name);
          const dbVersions = pkgRecord
            ? (snapshot.versionsByPackageId.get(pkgRecord.id) ?? []).map((v) => v.version)
            : [];
          const versions = Array.from(
            new Set([...storageVersions, ...dbVersions, ...(catalogLib ? [catalogLib.version] : [])]),
          ).sort((a, b) => {
            if (semver.valid(a) && semver.valid(b)) return semver.rcompare(a, b);
            return b.localeCompare(a);
          });
          const distTagLatest = pkgRecord ? database.getDistTags(pkgRecord.id)["latest"] : undefined;
          const latestVersion =
            (distTagLatest && versions.includes(distTagLatest) ? distTagLatest : versions[0]) || null;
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
          let manufacturingSummary: ManufacturingSummaryDto | undefined;

          const dbMfgRow = latestVersion ? database.getManufacturingCapability(name, latestVersion) : null;
          const latestMfgRow = dbMfgRow ?? mfgCapsByLatest.get(name) ?? null;
          if (latestMfgRow) {
            manufacturingSummary = rowToManufacturingSummary(latestMfgRow);
            domainSet.add("manufacturing");
            domainSet.add(manufacturingSummary.kind);
          }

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
                    if (
                      !manufacturingSummary &&
                      parsedM["manufacturing"] &&
                      typeof parsedM["manufacturing"] === "object"
                    ) {
                      const mfgObj = parsedM["manufacturing"] as ManufacturingManifestSection;
                      if (typeof mfgObj.kind === "string") {
                        manufacturingSummary = {
                          kind: mfgObj.kind,
                          ...(mfgObj.taxonomy?.length ? { taxonomy: mfgObj.taxonomy } : {}),
                          ...(mfgObj.provides?.length ? { provides: mfgObj.provides } : {}),
                          ...(mfgObj.targets?.length ? { targets: mfgObj.targets } : {}),
                          certified: mfgObj.qualification?.certified === true,
                          ...(typeof mfgObj.envelope?.toleranceMinMm === "number"
                            ? { toleranceMinMm: mfgObj.envelope.toleranceMinMm }
                            : {}),
                          ...(typeof mfgObj.envelope?.roughnessMinUm === "number"
                            ? { roughnessMinUm: mfgObj.envelope.roughnessMinUm }
                            : {}),
                          ...(typeof mfgObj.envelope?.maxPowerKw === "number"
                            ? { maxPowerKw: mfgObj.envelope.maxPowerKw }
                            : {}),
                          ...(typeof mfgObj.envelope?.maxTempK === "number"
                            ? { maxTempK: mfgObj.envelope.maxTempK }
                            : {}),
                          ...(typeof mfgObj.envelope?.maxSpindleRpm === "number"
                            ? { maxSpindleRpm: mfgObj.envelope.maxSpindleRpm }
                            : {}),
                          ...(mfgObj.envelope?.qualifiedMaterials?.length
                            ? { qualifiedMaterials: mfgObj.envelope.qualifiedMaterials }
                            : {}),
                        };
                        domainSet.add("manufacturing");
                        domainSet.add(manufacturingSummary.kind);
                      }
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
            ...(manufacturingSummary ? { manufacturing: manufacturingSummary } : {}),
            jobStatus,
          };
        }),
      );

      const queryTokens = searchQuery
        ? searchQuery
            .toLowerCase()
            .split(/\s+/)
            .map((t) => t.replace(/^#/, ""))
            .filter(Boolean)
        : [];
      const queryLower = queryTokens.join(" ");

      const scopedPackages = allPackages.filter((pkg) => {
        if (authorFilter) {
          const auth = pkg.author ? pkg.author.replace(/^@/, "").toLowerCase() : undefined;
          const scp = pkg.scope ? pkg.scope.replace(/^@/, "").toLowerCase() : undefined;
          if (auth !== authorFilter && scp !== authorFilter) return false;
        }
        if (hasMfgFilter) {
          if (!pkg.manufacturing) return false;
          if (mfgFilter.material && pkg.manufacturing.kind === "material") {
            const { material: matQuery, ...restFilter } = mfgFilter;
            if (!matchesManufacturingFilter(pkg.manufacturing, restFilter)) return false;
            const hay = `${pkg.name} ${pkg.description ?? ""}`.toLowerCase();
            if (!hay.includes(matQuery.toLowerCase())) return false;
          } else if (!matchesManufacturingFilter(pkg.manufacturing, mfgFilter)) {
            return false;
          }
        }
        return true;
      });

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

      const hasPagination = query.limit !== undefined || query.offset !== undefined;
      if (hasPagination) {
        const total = packages.length;
        const offset = query.offset !== undefined ? Math.max(0, Math.floor(query.offset)) : 0;
        const limit = query.limit !== undefined ? Math.min(200, Math.max(1, Math.floor(query.limit))) : undefined;
        const pagedPackages = limit !== undefined ? packages.slice(offset, offset + limit) : packages.slice(offset);
        send(200, {
          packages: pagedPackages,
          total,
          ...(limit !== undefined ? { limit } : {}),
          offset,
        });
        return;
      }

      send(200, { packages });
    },
  );

  /**
   * GET /api/v1/libraries/:name
   * GET /api/v1/libraries/:scope/:name
   *
   * List all versions for a given package, sorted descending by semver.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name", "/:scope/:name"],
      summary: "List package versions and release metadata",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          includeYanked: { type: "string", description: "Set to 'false' to exclude yanked versions." },
        },
      } as const,
      responses: {
        200: {
          description: "Package versions and release metadata",
          schema: PACKAGE_VERSIONS_RESPONSE_SCHEMA,
        },
      },
    },
    async ({ req, res, query, send }) => {
      const { name, remoteNode, remotePackageName } = extractPkgAndVersion(req);
      if (typeof name !== "string" || !isValidPackageName(name)) {
        res.status(400).json({ error: "Package name is required" });
        return;
      }

      const storageVersions = await storage.versionsAsync(name);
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
          send(200, {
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
              const data = (await upstreamRes.json()) as InferObject<typeof PACKAGE_VERSIONS_RESPONSE_SCHEMA>;
              send(200, data);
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

      if (query.includeYanked === "false") {
        versions = versions.filter((v) => !releaseMap.get(v)?.is_yanked);
      }

      send(200, { name, versions, releases });
    },
  );

  /**
   * GET /api/v1/libraries/:name/stats
   * GET /api/v1/libraries/:scope/:name/stats
   *
   * Retrieve aggregated download stats and daily trajectory for a package.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/stats", "/:scope/:name/stats"],
      summary: "Get package download statistics and daily trajectory",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          days: { type: "number", description: "Number of days to include in daily download trajectory (default 30)." },
        },
      } as const,
      responses: {
        200: {
          description: "Package download statistics",
          schema: {
            type: "object",
            properties: {
              name: { type: "string", required: true },
              totalDownloads: { type: "number", required: true },
              daily: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    date: { type: "string", required: true },
                    downloads: { type: "number", required: true },
                  },
                },
              },
              versionBreakdown: {
                type: "object",
                required: true,
                properties: {},
                additionalProperties: { type: "number" },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, query, send }): void => {
      const { name } = extractPkgAndVersion(req);
      const days = query.days || 30;

      if (!name || !isValidPackageName(name)) {
        res.status(400).json({ error: "Valid package name is required" });
        return;
      }

      const stats = database.getPackageStats(name, days);
      send(200, { name, ...stats });
    },
  );

  /**
   * GET /api/v1/libraries/:name/compare
   * GET /api/v1/libraries/:scope/:name/compare
   *
   * Compare two versions of a package across physical classes, parameters,
   * 3D CAD models, physical unit parity drift, and OSV security vulnerabilities.
   * Query params: `base` (string), `head` (string)
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/compare", "/:scope/:name/compare"],
      summary: "Compare two versions of a package across classes, CAD models, units, and vulnerabilities",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          base: { type: "string", description: "Base semantic version" },
          head: { type: "string", description: "Head semantic version" },
        },
      } as const,
      responses: {
        200: {
          description: "Package version comparison diff",
          schema: {
            type: "object",
            properties: {
              versionDelta: {
                type: "object",
                required: true,
                properties: {
                  base: { type: "string", required: true },
                  head: { type: "string", required: true },
                },
              },
              classes: {
                type: "object",
                required: true,
                properties: {
                  added: {
                    type: "array",
                    required: true,
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string", required: true },
                        kind: { type: "string", required: true },
                        description: { type: "string", required: true, nullable: true },
                      },
                    },
                  },
                  removed: {
                    type: "array",
                    required: true,
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string", required: true },
                        kind: { type: "string", required: true },
                        description: { type: "string", required: true, nullable: true },
                      },
                    },
                  },
                  modified: {
                    type: "array",
                    required: true,
                    items: {
                      type: "object",
                      properties: {
                        name: { type: "string", required: true },
                        kind: { type: "string", required: true },
                        parameterChanges: {
                          type: "array",
                          required: true,
                          items: { type: "object", properties: {}, additionalProperties: true },
                        },
                      },
                    },
                  },
                },
              },
              cadChanges: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    file: { type: "string", required: true },
                    status: {
                      type: "string",
                      enum: ["added", "removed", "modified", "unchanged"] as const,
                      required: true,
                    },
                    volumeDeltaPercent: { type: "number" },
                  },
                },
              },
              parityDrift: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    className: { type: "string", required: true },
                    parameter: { type: "string", required: true },
                    oldUnit: { type: "string", required: true },
                    newUnit: { type: "string", required: true },
                    conversionHint: { type: "string" },
                  },
                },
              },
              breakingChanges: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    category: {
                      type: "string",
                      enum: [
                        "connector_incompatible",
                        "component_removed",
                        "causality_drift",
                        "class_removed",
                      ] as const,
                      required: true,
                    },
                    className: { type: "string", required: true },
                    componentName: { type: "string" },
                    message: { type: "string", required: true },
                    severity: { type: "string", enum: ["breaking", "warning"] as const, required: true },
                  },
                },
              },
              vulnerabilities: {
                type: "object",
                required: true,
                properties: {
                  fixed: {
                    type: "array",
                    required: true,
                    items: { type: "object", properties: {}, additionalProperties: true },
                  },
                  introduced: {
                    type: "array",
                    required: true,
                    items: { type: "object", properties: {}, additionalProperties: true },
                  },
                  unresolved: {
                    type: "array",
                    required: true,
                    items: { type: "object", properties: {}, additionalProperties: true },
                  },
                  current: {
                    type: "array",
                    required: true,
                    items: { type: "object", properties: {}, additionalProperties: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    async ({ req, res, query, send }): Promise<void> => {
      const { name } = extractPkgAndVersion(req);
      const base = query.base ?? "";
      const head = query.head ?? "";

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
      const parityDrift: {
        className: string;
        parameter: string;
        oldUnit: string;
        newUnit: string;
        conversionHint?: string | undefined;
      }[] = [];

      const breakingChanges: {
        category: "connector_incompatible" | "component_removed" | "causality_drift" | "class_removed";
        className: string;
        componentName?: string | undefined;
        message: string;
        severity: "breaking" | "warning";
      }[] = [];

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
          const baseMeshRaw = await storage.readCadMeshAsync(name, base, cadPath);
          const headMeshRaw = await storage.readCadMeshAsync(name, head, cadPath);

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

      send(200, {
        versionDelta: { base, head },
        classes: {
          added: addedClasses,
          removed: removedClasses,
          modified: modifiedClasses as unknown as Array<{
            name: string;
            kind: string;
            parameterChanges: Array<Record<string, unknown>>;
          }>,
        },
        cadChanges,
        parityDrift,
        breakingChanges,
        vulnerabilities: {
          fixed: vulns.fixed as unknown as Array<Record<string, unknown>>,
          introduced: vulns.introduced as unknown as Array<Record<string, unknown>>,
          unresolved: vulns.unresolved as unknown as Array<Record<string, unknown>>,
          current: vulns.current as unknown as Array<Record<string, unknown>>,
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
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/dependents", "/:scope/:name/dependents"],
      summary: "List packages that depend on this package",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Reverse dependency list",
          schema: {
            type: "object",
            properties: {
              name: { type: "string", required: true },
              count: { type: "number", required: true },
              dependents: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string", required: true },
                    version: { type: "string", required: true },
                    description: { type: "string", required: true, nullable: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }): void => {
      const { name } = extractPkgAndVersion(req);
      if (!name || !isValidPackageName(name)) {
        res.status(400).json({ error: "Valid package name is required" });
        return;
      }

      const dependents = database.getReverseDependencies(name);
      send(200, { name, count: dependents.length, dependents });
    },
  );

  return router;
}
