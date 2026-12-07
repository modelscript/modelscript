// SPDX-License-Identifier: AGPL-3.0-or-later

import type { RequestHandler } from "express";
import fs from "node:fs";
import path from "node:path";

import type { LibraryDatabase } from "../../database.js";
import type { JobQueue } from "../../jobs.js";
import { canUserAccessPackage, optionalAuth } from "../../middleware/auth-middleware.js";
import type { LibraryStorage } from "../../storage.js";
import { isSafeFederatedNodeHost } from "../../util/federated-package.js";
import { safePublicFetch } from "../../util/ssrf.js";
import { extractPkgAndVersion, isScopeInvalid } from "../packages-compliance.js";

export const PERSONA_DOMAIN_AFFINITY: Record<string, string[]> = {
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

export const PERSONA_DISPLAY_LABEL: Record<string, string> = {
  physical_systems: "Physical Systems",
  systems_engineering: "Systems Engineering",
  computational_cad: "3D CAD & CAE",
  scientific_research: "Scientific Research",
};

export async function fetchUpstreamRegistry(url: URL, init?: RequestInit): Promise<globalThis.Response> {
  if (
    process.env["NODE_ENV"] === "test" &&
    (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1")
  ) {
    return fetch(url.toString(), init);
  }
  return safePublicFetch(url.toString(), init);
}

export function getUpstreamRegistries(): string[] {
  const envList = process.env["UPSTREAM_REGISTRIES"] || process.env["UPSTREAM_HUB"] || "https://modelscript.net";
  return envList
    .split(/[,\s]+/)
    .map((s) => s.trim().replace(/\/+$/, ""))
    .filter(Boolean);
}

export function safeUpstreamRegistryUrl(baseRegistry: string, subpath: string): URL {
  const cleanBase = baseRegistry.trim().replace(/\/+$/, "");
  const cleanSubpath = subpath.startsWith("/") ? subpath : `/${subpath}`;
  const url = new URL(cleanSubpath, cleanBase);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error(`Invalid protocol '${url.protocol}' for upstream registry '${baseRegistry}'`);
  }
  return url;
}

export function safeUpstreamUrl(pathname: string): URL {
  const primary = getUpstreamRegistries()[0] || "https://modelscript.net";
  return safeUpstreamRegistryUrl(primary, pathname);
}

export function getFederatedUpstreamCandidates(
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

export function walkDir(dir: string, callback: (relPath: string, content: string) => void, baseDir = dir): void {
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

export function walkDirBuffer(
  dir: string,
  callback: (relPath: string, content: Uint8Array) => void,
  baseDir = dir,
): void {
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

export function safePackageFileBase(name: string, version: string): string {
  return `${name}-${version}`.replace(/[^a-zA-Z0-9._-]/g, "_");
}

/**
 * Stores a downloaded package archive into local CAS storage, extracts it,
 * and enqueues background indexing via the publish worker.
 */
export async function cacheAndEnqueuePackage(
  storage: LibraryStorage,
  jobQueue: JobQueue,
  database: LibraryDatabase,
  name: string,
  version: string,
  nodeBuffer: Buffer,
): Promise<void> {
  try {
    await storage.store(name, version, nodeBuffer);
    // Also extract and compile locally for index parity
    const libraryPath = await storage.extractLibrary(name, version);
    const { fileURLToPath } = await import("node:url");
    const ext = import.meta.url.endsWith(".ts") ? ".ts" : ".js";
    const workerScript = fileURLToPath(new URL(`../../publish-worker${ext}`, import.meta.url));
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
}

export function injectPackageLabelIfBare(svg: string, className: string): string {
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
 * Middleware enforcing package ACL, Space visibility, and quarantine controls
 * across package-scoped REST routes.
 */
export function createPackageAccessGuard(database: LibraryDatabase): RequestHandler {
  return (req, res, next) => {
    if (isScopeInvalid(req)) {
      next("route");
      return;
    }
    req.database = req.database ?? database;
    const { name, version } = extractPkgAndVersion(req);
    if (!name) {
      next();
      return;
    }
    optionalAuth(req, res, () => {
      if (!canUserAccessPackage(database, name, req.user, version || undefined)) {
        res.status(404).json({ error: `Package "${name}${version ? `@${version}` : ""}" not found` });
        return;
      }
      next();
    });
  };
}
