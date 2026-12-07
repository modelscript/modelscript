// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * npm-compatible registry proxy for GitLab Package Management.
 *
 * Forwards all NPM registry requests (install, publish, search)
 * directly to the configured GitLab CE instance.
 */

import type { NextFunction, Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import type { LibraryDatabase } from "../database.js";
import { optionalAuth } from "../middleware/auth-middleware.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import type { LibraryStorage } from "../storage.js";
import { publicErrorMessage } from "../util/http-error.js";
import { logger } from "../util/logger.js";
import { buildSpacePackageArchive, resolveInstallableSpace } from "../util/space-as-package.js";
import { safePublicFetch } from "../util/ssrf.js";
import { isStrictAirgapEnv } from "../util/tier-presets.js";
import { shouldRecordPackageDownload } from "./packages/release-artifacts-and-exports.js";

function isModelScriptAuthHeader(authHeader: string): boolean {
  const token = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (token.startsWith("ms_pat_") || token.startsWith("ms_bot_")) {
    return true;
  }
  // 3-part JWT starting with eyJ
  if (/^eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*\.[A-Za-z0-9_-]*$/.test(token)) {
    return true;
  }
  return false;
}

export function npmRegistryRouter(database: LibraryDatabase, storage?: LibraryStorage): Router {
  const router = createRouter();

  router.use(optionalAuth);

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/npm",
      path: "/-/v1/search",
      summary: "Search packages (npm-compatible registry endpoint)",
      tags: ["packages", "npm"],
      query: {
        type: "object",
        properties: {
          text: { type: "string", description: "Search query text." },
          size: { type: "number", description: "Maximum number of results to return (1-250)." },
          from: { type: "number", description: "Result offset for pagination." },
        },
      } as const,
      responses: {
        200: {
          description: "npm-compatible search results",
          schema: {
            type: "object",
            properties: {
              objects: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    package: {
                      type: "object",
                      required: true,
                      properties: {
                        name: { type: "string", required: true },
                        version: { type: "string", required: true },
                        description: { type: "string", required: true, nullable: true },
                        date: { type: "string", required: true },
                      },
                    },
                  },
                },
              },
              total: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, send }) => {
      const text = typeof query.text === "string" ? query.text : "";
      const size = Math.min(Math.max(1, Number(query.size) || 20), 250);
      const from = Math.max(0, Number(query.from) || 0);
      send(200, database.searchPackages(text, size, from));
    },
  );

  router.use(async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (req.baseUrl === "" && req.path.startsWith("/api/")) {
        return next();
      }

      const cleanPath = req.path.replace(/^\/api\/v1\/npm\b/, "") || "/";
      if (cleanPath.includes("..") || cleanPath.includes("%2e%2e") || cleanPath.includes("%2E%2E")) {
        return res.status(400).json({ error: "Invalid registry path" });
      }

      // Extract package name from path (e.g. /Modelica, /%40org%2Fpkg, or /@org/pkg)
      const segments = cleanPath.split("/").filter(Boolean);

      // Handle local tarball downloads: /:pkg/-/:tarball or /@:scope/:pkg/-/:tarball
      if (req.method === "GET" && storage) {
        let tarballPkg: string | null = null;
        let tarballFile: string | null = null;
        try {
          if (segments.length === 3 && segments[1] === "-") {
            tarballPkg = decodeURIComponent(segments[0]!);
            tarballFile = decodeURIComponent(segments[2]!);
          } else if (segments.length === 4 && segments[2] === "-" && decodeURIComponent(segments[0]!).startsWith("@")) {
            const cleanPkgSeg = decodeURIComponent(segments[1]!).replace(/^@+/, "");
            tarballPkg = `${decodeURIComponent(segments[0]!)}/${cleanPkgSeg}`;
            tarballFile = decodeURIComponent(segments[3]!);
          }
        } catch {
          tarballPkg = null;
        }
        if (tarballPkg && tarballFile) {
          const baseName = tarballPkg.includes("/") ? tarballPkg.slice(tarballPkg.indexOf("/") + 1) : tarballPkg;
          const prefix = `${baseName}-`;
          const suffix = tarballFile.endsWith(".tgz")
            ? ".tgz"
            : tarballFile.endsWith(".tar.gz")
              ? ".tar.gz"
              : tarballFile.endsWith(".zip")
                ? ".zip"
                : "";
          if (tarballFile.startsWith(prefix) && suffix) {
            const version = tarballFile.slice(prefix.length, tarballFile.length - suffix.length);
            if (version && (await storage.existsAsync(tarballPkg, version))) {
              const release = database.getLibraryRelease(tarballPkg, version);
              if (release?.is_yanked) {
                return res.status(410).json({ error: `Package version ${tarballPkg}@${version} has been yanked` });
              }
              const archive = await storage.readAsync(tarballPkg, version);
              if (archive) {
                if (shouldRecordPackageDownload(req, tarballPkg, version)) {
                  try {
                    database.recordPackageDownload(tarballPkg, version);
                  } catch {
                    // ignore analytics failure
                  }
                }
                res.setHeader("Content-Type", "application/octet-stream");
                res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
                if (release?.content_hash) {
                  res.setHeader("ETag", `"${release.content_hash}"`);
                }
                res.setHeader(
                  "Content-Disposition",
                  `attachment; filename="${tarballFile.replace(/[^a-zA-Z0-9._-]/g, "_")}"`,
                );
                return res.send(archive.buffer);
              }
            } else if (version) {
              // Spaces act as first-class installable packages
              const resolvedSpace = resolveInstallableSpace(
                database,
                tarballPkg,
                req.user?.id,
                req.user?.role === "admin",
              );
              if (resolvedSpace && (version === resolvedSpace.version || version === "0.1.0")) {
                const spaceArchive = await buildSpacePackageArchive(database, resolvedSpace.space, version);
                res.setHeader("Content-Type", "application/octet-stream");
                res.setHeader("ETag", `"sha256:${spaceArchive.sha256}"`);
                res.setHeader(
                  "Content-Disposition",
                  `attachment; filename="${tarballFile.replace(/[^a-zA-Z0-9._-]/g, "_")}"`,
                );
                return res.send(spaceArchive.buffer);
              }
            }
          }
        }
      }

      let decodedName: string | null = null;
      try {
        if (segments.length === 1 && segments[0] !== "-") {
          decodedName = decodeURIComponent(segments[0]!);
        } else if (
          segments.length === 2 &&
          segments[0] !== "-" &&
          segments[1] !== "-" &&
          decodeURIComponent(segments[0]!).startsWith("@")
        ) {
          const cleanPkgSeg = decodeURIComponent(segments[1]!).replace(/^@+/, "");
          decodedName = `${decodeURIComponent(segments[0]!)}/${cleanPkgSeg}`;
        }
      } catch {
        decodedName = null;
      }

      if (!decodedName) {
        return res.status(404).json({ error: "Not found" });
      }

      const configuredPublicUrl = process.env["PUBLIC_URL"]?.replace(/\/+$/, "");
      const hostUrl =
        process.env["NODE_ENV"] === "production" && configuredPublicUrl
          ? configuredPublicUrl
          : `${req.protocol}://${req.get("host")}`;
      const localPackument = database.buildPackument(decodedName, `${hostUrl}/api/v1/npm`);
      if (localPackument) {
        return res.json(localPackument);
      }

      // Fallback if package archive exists in storage while background indexing is still in progress
      const storedVersions = storage ? await storage.versionsAsync(decodedName) : [];
      if (storedVersions.length > 0) {
        const pkgRecord = database.getPackage(decodedName);
        const versionsObj: Record<string, unknown> = {};
        const timeObj: Record<string, string> = {};
        for (const v of storedVersions) {
          const rel = database.getLibraryRelease(decodedName, v);
          if (rel?.published_at) timeObj[v] = rel.published_at;
          versionsObj[v] = {
            _id: `${decodedName}@${v}`,
            name: decodedName,
            version: v,
            description: pkgRecord?.description ?? undefined,
            license: pkgRecord?.license ?? undefined,
            dist: {
              shasum: rel?.content_hash?.replace(/^sha256:/, "") ?? "",
              tarball: `${hostUrl}/api/v1/libraries/${encodeURIComponent(decodedName)}/${encodeURIComponent(v)}/download`,
            },
          };
        }
        return res.json({
          _id: decodedName,
          name: decodedName,
          description: pkgRecord?.description ?? null,
          "dist-tags": { latest: storedVersions[0]! },
          versions: versionsObj,
          time: timeObj,
          readme: pkgRecord?.readme ?? "",
          license: pkgRecord?.license ?? null,
        });
      }

      // Spaces act as first-class installable packages in the npm-compatible registry
      const resolvedSpace = resolveInstallableSpace(database, decodedName, req.user?.id, req.user?.role === "admin");
      if (resolvedSpace) {
        const v = resolvedSpace.version;
        const pkgName = resolvedSpace.canonicalPackageName;
        const archive = await buildSpacePackageArchive(database, resolvedSpace.space, v);
        return res.json({
          _id: pkgName,
          name: pkgName,
          description: resolvedSpace.space.tagline || resolvedSpace.space.description || resolvedSpace.space.name,
          "dist-tags": { latest: v },
          versions: {
            [v]: {
              _id: `${pkgName}@${v}`,
              name: pkgName,
              version: v,
              description: resolvedSpace.space.tagline || resolvedSpace.space.description || resolvedSpace.space.name,
              dist: {
                shasum: archive.sha256,
                tarball: `${hostUrl}/api/v1/libraries/${encodeURIComponent(pkgName)}/${encodeURIComponent(v)}/download`,
              },
            },
          },
          time: resolvedSpace.space.created_at ? { [v]: resolvedSpace.space.created_at } : {},
          readme: resolvedSpace.space.description || "",
          kind: "space",
        });
      }

      // Do not proxy internal prepackaged libraries to the external registry
      if (decodedName === "SysML" || decodedName === "Modelica" || decodedName.startsWith("ModelScript")) {
        return res.status(404).json({ error: "Package not found or still processing" });
      }

      if (req.method !== "GET" && req.method !== "HEAD") {
        return res.status(405).json({ error: "Write operations are not proxied to upstream registry" });
      }

      const gitlabToken = process.env["GITLAB_TOKEN"] || "";
      if (isStrictAirgapEnv() || !gitlabToken) {
        return res.status(404).json({ error: "Package not found" });
      }

      // GitLab NPM Package Registry Endpoint
      const gitlabUrl = (process.env["GITLAB_URL"] || "https://gitlab.com").replace(/\/+$/, "");
      const targetUrl = `${gitlabUrl}/api/v4/packages/npm/${encodeURIComponent(decodedName)}`;

      const headers = new Headers();

      // Forward client's Authorization header only if it is not a ModelScript token.
      // For ModelScript tokens, require verified req.user (populated by optionalAuth) before using server GITLAB_TOKEN.
      if (req.headers.authorization && !isModelScriptAuthHeader(req.headers.authorization)) {
        headers.set("Authorization", req.headers.authorization);
      } else if (gitlabToken && req.user) {
        // Verified ModelScript user: use server GitLab bridge token
        headers.set("Authorization", `Bearer ${gitlabToken}`);
      } else if (req.headers.authorization && isModelScriptAuthHeader(req.headers.authorization)) {
        // Forged, expired, or revoked ModelScript token
        return res.status(401).json({ error: "Invalid or expired ModelScript credentials" });
      } else {
        // Unauthenticated client: do not leak access to private GitLab packages
        return res.status(404).json({ error: "Package not found" });
      }

      if (req.headers["content-type"]) {
        headers.set("Content-Type", req.headers["content-type"] as string);
      }

      const fetchOptions: RequestInit = {
        method: req.method,
        headers,
      };

      const response = await safePublicFetch(targetUrl, fetchOptions);

      // Copy status
      res.status(response.status);

      // Copy response headers
      response.headers.forEach((value, key) => {
        const lowerKey = key.toLowerCase();
        // Prevent duplicate chunked encoding headers and decompression mismatches from crashing Express
        if (lowerKey !== "transfer-encoding" && lowerKey !== "content-encoding" && lowerKey !== "content-length") {
          res.setHeader(key, value);
        }
      });

      // Stream the response back
      const buffer = await response.arrayBuffer();
      res.send(Buffer.from(buffer));
    } catch (err: unknown) {
      logger.error("[npm-registry] Proxy error", { error: err });
      res.status(500).json({ error: publicErrorMessage(err, "Failed to process npm registry request") });
    }
    return;
  });

  return router;
}
