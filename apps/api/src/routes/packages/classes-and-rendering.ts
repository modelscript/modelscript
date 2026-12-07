// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, RequestHandler, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { getStdlibById, getStdlibCatalog } from "@modelscript/exchange";
import type { LibraryDatabase } from "../../database.js";
import { expensiveReadLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { LibraryStorage } from "../../storage.js";
import { inspectClassSource } from "../../util/class-source-inspector.js";
import { getLanguageIconSvg } from "../../util/language-icons.js";
import { logger } from "../../util/logger.js";
import { renderPolyglotClassDiagramSvg } from "../../util/polyglot-doc-indexer.js";
import { extractPkgAndVersion, isScopeInvalid } from "../packages-compliance.js";
import { createPackageAccessGuard, injectPackageLabelIfBare } from "./package-helpers.js";

function resolveClassIcon(
  storage: LibraryStorage,
  database: LibraryDatabase,
  name: string,
  version: string,
  currentClassName: string,
  targetClassName: string,
): string | null {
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

function sendIconSvg(res: Response, svg: string): void {
  res.setHeader("Content-Type", "image/svg+xml");
  res.setHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Cache-Control", "public, max-age=300");
  res.send(svg);
}

const skipInvalidScope: RequestHandler = (req, _res, next) => {
  if (isScopeInvalid(req)) {
    next("route");
    return;
  }
  next();
};

export function createClassesAndRenderingRouter(storage: LibraryStorage, database: LibraryDatabase): Router {
  const router = createRouter();
  const packageAccessGuard = createPackageAccessGuard(database);

  /**
   * GET /api/v1/libraries/:name/:version/classes
   * GET /api/v1/libraries/:scope/:name/:version/classes
   *
   * List all classes for a library version. Supports optional
   * `?kind=` and `?q=` query parameters for filtering.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version/classes", "/:scope/:name/:version/classes"],
      summary: "List all classes for a library version",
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
          kind: { type: "string" },
          q: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Classes list for the package version",
          schema: {
            type: "object",
            properties: {
              name: { type: "string", required: true },
              version: { type: "string", required: true },
              classes: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    class_name: { type: "string", required: true },
                    class_kind: { type: "string", required: true },
                    description: { type: "string", required: true, nullable: true },
                    documentation: { type: "string", nullable: true },
                    icon_hash: { type: "string", nullable: true },
                    diagram_hash: { type: "string", nullable: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, query, send }): void => {
      const { name, version } = extractPkgAndVersion(req);

      if (typeof name !== "string" || typeof version !== "string") {
        res.status(400).json({ error: "Package name and version are required" });
        return;
      }

      const kind = query.kind;
      const q = query.q;

      const classes = database.getClasses(name, version, { kind, q });
      send(200, { name, version, classes });
    },
  );

  /**
   * GET /api/v1/libraries/:name/:version/classes/:className
   * GET /api/v1/libraries/:scope/:name/:version/classes/:className
   *
   * Get details for a specific class, including extends and components.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version/classes/:className", "/:scope/:name/:version/classes/:className"],
      summary: "Get detailed metadata, components, source, and equations for a class",
      tags: ["packages"],
      middleware: [skipInvalidScope, packageAccessGuard],
      params: {
        type: "object",
        properties: {
          scope: { type: "string" },
          name: { type: "string", required: true },
          version: { type: "string", required: true },
          className: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Detailed class metadata and source inspection",
          schema: {
            type: "object",
            properties: {
              name: { type: "string", required: true },
              version: { type: "string", required: true },
              className: { type: "string", required: true },
              classKind: { type: "string", required: true },
              description: { type: "string", required: true, nullable: true },
              documentation: { type: "string", required: true, nullable: true },
              iconHash: { type: "string", required: true, nullable: true },
              diagramHash: { type: "string", required: true, nullable: true },
              extends: { type: "array", required: true, items: { type: "string" } },
              components: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    component_name: { type: "string", required: true },
                    type_name: { type: "string", required: true },
                    description: { type: "string", required: true, nullable: true },
                    causality: { type: "string", required: true, nullable: true },
                    variability: { type: "string", required: true, nullable: true },
                    modifiers: {
                      type: "array",
                      required: true,
                      items: {
                        type: "object",
                        properties: {
                          modifier_name: { type: "string", required: true },
                          modifier_value: { type: "string", required: true, nullable: true },
                        },
                      },
                    },
                  },
                },
              },
              sourceFile: { type: "string", required: true, nullable: true },
              sourceCode: { type: "string", required: true, nullable: true },
              equations: { type: "array", required: true, items: { type: "string" } },
              sysmlConfig: { type: "object", properties: {}, additionalProperties: true },
              cadResourceUrl: { type: "string" },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }): void => {
      const { name, version } = extractPkgAndVersion(req);
      const className = params.className;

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

      send(200, {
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

  /**
   * GET /api/v1/libraries/:name/:version/classes/:className/icon.svg
   * GET /api/v1/libraries/:scope/:name/:version/classes/:className/icon.svg
   *
   * Serve the icon SVG for a specific class.
   */
  router.get(
    ["/:name/:version/classes/:className/icon.svg", "/:scope/:name/:version/classes/:className/icon.svg"],
    packageAccessGuard,
    (req: Request, res: Response, next: NextFunction): void => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const className = req.params["className"];

      if (typeof name !== "string" || typeof version !== "string" || typeof className !== "string") {
        res.status(400).json({ error: "Package name, version, and class name are required" });
        return;
      }
      const currentClassName: string = className;

      // 1. Check for custom package icon on disk (override)
      let svg = storage.readSvg(name, version, className, "icon");
      if (svg) {
        svg = injectPackageLabelIfBare(svg, className);
      }
      if (svg && svg.includes("modelica://")) {
        const extracted = storage.getExtractedPath(name, version);
        if (extracted && fs.existsSync(extracted)) {
          const realExtracted = fs.realpathSync(extracted);
          const ALLOWED_ICON_MIME: Record<string, string> = {
            svg: "image/svg+xml",
            png: "image/png",
            jpg: "image/jpeg",
            jpeg: "image/jpeg",
            gif: "image/gif",
            webp: "image/webp",
          };
          const MAX_INLINE_ICON_BYTES = 5 * 1024 * 1024;
          svg = svg.replace(
            /(?:href|xlink:href)=["']modelica:\/\/([^/]+)\/([^"']+)["']/gi,
            (match, libName, relPath) => {
              if (relPath.includes("\0") || libName.includes("\0") || libName === ".." || libName === ".") {
                return match;
              }
              const candidatePaths = [
                path.join(extracted, relPath),
                path.join(extracted, libName, relPath),
                path.join(extracted, "Resources", relPath.replace(/^Resources\/?/i, "")),
                path.join(extracted, "Resources", "images", path.basename(relPath)),
              ];
              for (const cand of candidatePaths) {
                try {
                  if (!fs.existsSync(cand)) continue;
                  const stat = fs.lstatSync(cand);
                  if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_INLINE_ICON_BYTES) continue;
                  const realCand = fs.realpathSync(cand);
                  if (!realCand.startsWith(realExtracted + path.sep)) continue;
                  const ext = path.extname(realCand).slice(1).toLowerCase();
                  const mime = ALLOWED_ICON_MIME[ext];
                  if (!mime) continue;
                  const b64 = fs.readFileSync(realCand).toString("base64");
                  return `href="data:${mime};base64,${b64}"`;
                } catch (err) {
                  logger.warn("[Packages] Failed to inline icon asset", { candidate: cand, error: err });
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

      if (hasDistinctVisual && svg) {
        sendIconSvg(res, svg);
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
                logger.warn("[Packages] Malformed manifest JSON", { name, version, error: err });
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
          sendIconSvg(res, langSvg);
          return;
        }
      }

      // 3. If class has no direct icon, check its inheritance chain (extends)
      const cls = database.getClass(name, version, className);
      if (cls && cls.extends && cls.extends.length > 0) {
        for (const baseClass of cls.extends) {
          let baseSvg = resolveClassIcon(storage, database, name, version, currentClassName, baseClass);
          if (baseSvg) {
            if (baseClass === "Modelica.Icons.Package" || baseClass.endsWith(".Package")) {
              baseSvg = injectPackageLabelIfBare(baseSvg, className);
            }
            if (
              !baseSvg.includes('viewBox="0 0 120 80"') &&
              (/<(line|circle|path|polygon|polyline|ellipse|image|text)\b/i.test(baseSvg) ||
                /<rect\b[^>]*\b(?:rx="[^0]|ry="[^0])/i.test(baseSvg))
            ) {
              sendIconSvg(res, baseSvg);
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
          let fallbackSvg = resolveClassIcon(storage, database, name, version, currentClassName, fallbackClass);
          if (fallbackSvg) {
            if (fallbackClass === "Modelica.Icons.Package") {
              fallbackSvg = injectPackageLabelIfBare(fallbackSvg, className);
            }
            sendIconSvg(res, fallbackSvg);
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
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: ["/api/v1/packages", "/api/v1/libraries"],
      path: ["/:name/:version/icons", "/:scope/:name/:version/icons"],
      summary: "Get all class icon SVGs as a JSON map",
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
      responses: {
        200: {
          description: "Map of className to SVG string",
          schema: {
            type: "object",
            properties: {
              icons: { type: "object", required: true, properties: {}, additionalProperties: { type: "string" } },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }): void => {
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

      send(200, { icons });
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
    packageAccessGuard,
    async (req: Request, res: Response, next: NextFunction): Promise<void> => {
      if (isScopeInvalid(req)) return next();
      const { name, version } = extractPkgAndVersion(req);
      const className = req.params["className"];

      if (typeof name !== "string" || typeof version !== "string" || typeof className !== "string") {
        res.status(400).json({ error: "Package name, version, and class name are required" });
        return;
      }

      let svg = await storage.readSvgAsync(name, version, className, "diagram");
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
            await storage.storeSvgAsync(name, version, className, generated.iconSvg, generated.diagramSvg);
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
    packageAccessGuard,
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
    packageAccessGuard,
    expensiveReadLimiter,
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
      const cached = await storage.readCadMeshAsync(name, version, relPath);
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
          const { convertStepBufferToJson } = await import("../../util/cad-converter.js");
          const meshData = await convertStepBufferToJson(new Uint8Array(fileBuf), text);
          const jsonStr = JSON.stringify(meshData);
          await storage.storeCadMeshAsync(name, version, relPath, jsonStr);
          res.setHeader("Content-Type", "application/json");
          res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
          res.send(jsonStr);
          return;
        }
      } catch (err) {
        logger.warn("[cad-mesh] On-demand conversion failed", { name, version, relPath, error: err });
      }

      res.status(404).json({ error: "Pre-tessellated CAD mesh not found" });
    },
  );

  return router;
}
