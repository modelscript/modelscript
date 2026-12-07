// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import fs from "node:fs";
import path from "node:path";

import type { LibraryDatabase } from "../database.js";
import { isEnterpriseEditionActive } from "../ee-loader.js";
import { isIpTrustedProxy } from "../middleware/auth-middleware.js";
import { renderStandaloneEmbedBundle } from "../routes/oembed.js";
import { renderSolutionBundleHtml } from "../routes/solutions.js";
import { isPublicDbModeEnabled } from "../util/public-db-mode.js";
import { injectSeoIntoHtml, resolveSeoMetadata } from "../util/seo-injector.js";
import { BLOCKED_SCANNER_PROBE_PATTERN, createScannerProbeBlockerMiddleware } from "./security-middleware.js";

export interface EmbedAndBundleRoutesOptions {
  apiRoot: string;
  communitySocialFeatureGuard: express.RequestHandler;
}

/**
 * Registers standalone embed SDK bundles (`/static/embed*.js`) and solution embed routes
 * (`/static/solutions/:slug/index.html`, `/embed/solution/:slug`).
 */
export function registerEmbedAndBundleRoutes(app: express.Express, opts: EmbedAndBundleRoutesOptions): void {
  const { apiRoot, communitySocialFeatureGuard } = opts;

  const resolveEmbedOriginFromRequest = (req: express.Request): string => {
    const configuredPublicUrl = process.env["PUBLIC_URL"]?.trim();
    if (configuredPublicUrl) {
      try {
        const parsed = new URL(configuredPublicUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.origin;
        }
      } catch {
        // Ignore malformed PUBLIC_URL
      }
    }
    const remoteAddr = req.socket?.remoteAddress || "";
    const trustedProxy = isIpTrustedProxy(remoteAddr);
    const rawProto = trustedProxy ? req.headers["x-forwarded-proto"] || req.protocol : req.protocol;
    const rawHost = trustedProxy ? req.headers["x-forwarded-host"] || req.headers.host : req.headers.host;
    const proto = String(rawProto || "http")
      .split(",")[0]!
      .trim()
      .toLowerCase();
    const safeProto = proto === "https" ? "https" : "http";
    const hostCandidate = String(rawHost || "localhost:3001")
      .split(",")[0]!
      .trim();
    const safeHost = /^[a-zA-Z0-9._:-]+$/.test(hostCandidate) ? hostCandidate : "localhost:3001";
    return `${safeProto}://${safeHost}`;
  };

  const serveEmbedBundle = (
    req: express.Request,
    res: express.Response,
    options: { format: "esm" | "iife"; immutable: boolean },
  ): void => {
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", options.immutable ? "public, max-age=31536000, immutable" : "public, max-age=3600");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");

    const origin = resolveEmbedOriginFromRequest(req);
    const fileName = options.format === "iife" ? "modelscript-embed.iife.js" : "modelscript-embed.browser.js";
    const bundleCandidates = [
      path.resolve(apiRoot, `../../packages/embed/dist/${fileName}`),
      path.resolve(apiRoot, `node_modules/@modelscript/embed/dist/${fileName}`),
    ];
    for (const candidate of bundleCandidates) {
      try {
        if (fs.existsSync(candidate)) {
          const bundleSource = fs.readFileSync(candidate, "utf8");
          if (bundleSource) {
            const originBootstrap = `if(typeof globalThis!=="undefined"){globalThis.__MODELSCRIPT_EMBED_ORIGIN__=${JSON.stringify(origin)};}\n`;
            res.send(`${originBootstrap}${bundleSource}`);
            return;
          }
        }
      } catch {
        // Fall through to next candidate or standalone bundle fallback
      }
    }

    res.send(renderStandaloneEmbedBundle(origin));
  };

  const isValidEmbedBundleVersion = (rawVersion: unknown): boolean =>
    typeof rawVersion === "string" && /^[0-9]+(?:\.[0-9]+){0,2}(?:-[0-9A-Za-z.-]+)?$/.test(rawVersion);

  app.get("/static/embed.js", communitySocialFeatureGuard, (req, res) => {
    serveEmbedBundle(req, res, { format: "esm", immutable: false });
  });
  app.get("/static/embed.iife.js", communitySocialFeatureGuard, (req, res) => {
    serveEmbedBundle(req, res, { format: "iife", immutable: false });
  });
  app.get("/static/embed@:version.iife.js", communitySocialFeatureGuard, (req, res) => {
    if (!isValidEmbedBundleVersion(req.params["version"])) {
      res.status(404).send("Invalid embed bundle version");
      return;
    }
    serveEmbedBundle(req, res, { format: "iife", immutable: true });
  });
  app.get("/static/embed@:version.js", communitySocialFeatureGuard, (req, res) => {
    if (!isValidEmbedBundleVersion(req.params["version"])) {
      res.status(404).send("Invalid embed bundle version");
      return;
    }
    serveEmbedBundle(req, res, { format: "esm", immutable: true });
  });
  app.get("/static/solutions/:slug/index.html", communitySocialFeatureGuard, (req, res) => {
    const slug = String(req.params["slug"] || "simulink-linter");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderSolutionBundleHtml(slug));
  });
  app.get("/embed/solution/:slug", communitySocialFeatureGuard, (req, res) => {
    const slug = String(req.params["slug"] || "simulink-linter");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.send(renderSolutionBundleHtml(slug));
  });
}

export interface PublicAssetAndComplianceRoutesOptions {
  apiRoot: string;
  database: LibraryDatabase;
  isProductionEnv: boolean;
  isExplicitDevOverride: boolean;
}

/**
 * Registers public asset directories (`/thumbnails`, `/avatars`, `/banners`, `/splats`,
 * `/uploads`, `/static-examples`), RFC 9116 `security.txt`, `/legal`, and `/api/v1/compliance/policy`.
 */
export function registerPublicAssetAndComplianceRoutes(
  app: express.Express,
  opts: PublicAssetAndComplianceRoutesOptions,
): void {
  const { apiRoot, database, isProductionEnv, isExplicitDevOverride } = opts;

  const webPublicRoot = path.resolve(apiRoot, "../web/public");
  app.use("/thumbnails", express.static(path.resolve(apiRoot, "public/thumbnails")));
  app.use("/avatars", express.static(path.resolve(apiRoot, "public/avatars")));
  app.use("/avatars", express.static(path.resolve(webPublicRoot, "avatars")));
  app.use("/banners", express.static(path.resolve(apiRoot, "public/banners")));
  app.use("/banners", express.static(path.resolve(webPublicRoot, "banners")));
  const setSplatStaticHeaders = (_req: express.Request, res: express.Response, next: express.NextFunction) => {
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.setHeader("X-Content-Type-Options", "nosniff");
    next();
  };
  app.use(
    "/splats",
    setSplatStaticHeaders,
    express.static(path.resolve(apiRoot, "public/splats"), { fallthrough: true }),
  );
  app.use(
    "/splats",
    setSplatStaticHeaders,
    express.static(path.resolve(webPublicRoot, "splats"), { fallthrough: true }),
  );
  app.use(
    "/uploads",
    (req, res, next) => {
      res.setHeader("X-Content-Type-Options", "nosniff");
      const lowerBase = path.basename(req.path || "").toLowerCase();
      if (lowerBase.endsWith(".pdf")) {
        res.setHeader("Content-Disposition", "inline");
        res.setHeader(
          "Content-Security-Policy",
          "default-src 'none'; script-src 'none'; object-src 'none'; style-src 'unsafe-inline'",
        );
      } else {
        res.setHeader("Content-Security-Policy", "sandbox");
      }
      next();
    },
    express.static(path.resolve(apiRoot, "uploads")),
  );

  if (!isProductionEnv || isExplicitDevOverride) {
    app.use("/static-examples", express.static(path.resolve(apiRoot, "../../packages/examples")));
  }

  const resolvePublicOrigin = (fallbackOrigin: string): string => {
    const configuredPublicUrl = process.env["PUBLIC_URL"]?.trim();
    if (configuredPublicUrl) {
      try {
        const parsed = new URL(configuredPublicUrl);
        if (parsed.protocol === "http:" || parsed.protocol === "https:") {
          return parsed.origin;
        }
      } catch {
        // Fallback when PUBLIC_URL is malformed
      }
    }
    return fallbackOrigin;
  };

  // ── RFC 9116 Security Disclosure (security.txt) ──
  const securityTxtHandler = (req: express.Request, res: express.Response) => {
    const settings = database.getInstanceSettings();
    const instanceContact = settings.contactEmail?.trim();
    const contacts = ["Contact: mailto:security@modelscript.org"];
    if (instanceContact && instanceContact.toLowerCase() !== "security@modelscript.org") {
      contacts.push(`Contact: mailto:${instanceContact}`);
    }
    const reqHost = (req.hostname || "").toLowerCase();
    const securityOrigin =
      reqHost === "modelscript.org" || reqHost === "www.modelscript.org"
        ? "https://modelscript.org"
        : resolvePublicOrigin("https://modelscript.org");
    res
      .type("text/plain")
      .send(
        [
          "# ModelScript Security Disclosure",
          `# ${securityOrigin}/.well-known/security.txt`,
          ...contacts,
          "Expires: 2027-12-31T23:59:59.000Z",
          "Preferred-Languages: en",
          `Canonical: ${securityOrigin}/.well-known/security.txt`,
          "Policy: https://github.com/modelscript/modelscript/blob/main/SECURITY.md",
        ].join("\n") + "\n",
      );
  };
  app.get("/.well-known/security.txt", securityTxtHandler);
  app.get("/security.txt", securityTxtHandler);

  // ── Legal, Privacy & AGPLv3 § 13 Source Disclosure ──
  const legalHandler = (_req: express.Request, res: express.Response) => {
    const settings = database.getInstanceSettings();
    const brandName = settings.instanceName || "ModelScript Network";
    const edition: "ce" | "ee" | "fe" = isPublicDbModeEnabled() ? "fe" : isEnterpriseEditionActive() ? "ee" : "ce";
    const policyOrigin = resolvePublicOrigin("https://modelscript.net");

    res.json({
      name: brandName,
      poweredBy: "ModelScript",
      edition,
      deploymentModel: edition === "fe" ? "flagship" : edition === "ee" ? "corporate" : "federated",
      ...(settings.contactEmail ? { contactEmail: settings.contactEmail } : {}),
      license: "AGPL-3.0-or-later",
      enterpriseLicense: "LicenseRef-ModelScript-Enterprise",
      termsOfService: `${policyOrigin}/terms`,
      privacyPolicy: `${policyOrigin}/privacy`,
      cookiesPolicy: `${policyOrigin}/cookies`,
      trademarkPolicy: "https://modelscript.org/trademark",
      exportPolicy: "https://modelscript.org/security",
      securityPolicy: "https://modelscript.org/.well-known/security.txt",
      sourceCode: "https://github.com/modelscript/modelscript",
      agplNotice:
        "In compliance with GNU AGPLv3 Section 13, users interacting with the open-core components of this instance over a network may obtain the Corresponding Source code at the sourceCode URL above. Enterprise Edition subsystems under ee/ are governed by LicenseRef-ModelScript-Enterprise.",
    });
  };
  app.get("/legal", legalHandler);
  app.get("/api/v1/compliance/policy", legalHandler);
}

export interface StaticWebAndDocsServingOptions {
  apiRoot: string;
  database: LibraryDatabase;
}

/**
 * Registers `/studio`, `/docs` + doc prefixes, scanner probe blocking, static web bundle serving,
 * and SPA HTML + dynamic SEO metadata injection.
 */
export function registerStaticWebAndDocsServing(app: express.Express, opts: StaticWebAndDocsServingOptions): void {
  const { apiRoot, database } = opts;

  // ── Enterprise Intranet Appliance & Unified Static Web, Docs & IDE Serving ──
  const staticWebDir =
    process.env["STATIC_WEB_DIR"] ||
    (process.env["ENTERPRISE_APPLIANCE"] === "true" ? path.resolve(apiRoot, "../web/dist") : undefined);
  const staticIdeDir =
    process.env["STATIC_IDE_DIR"] ||
    (process.env["ENTERPRISE_APPLIANCE"] === "true" ? path.resolve(apiRoot, "../ide/dist") : undefined);
  const staticDocsDir = process.env["STATIC_DOCS_DIR"] || undefined;

  if (staticIdeDir && fs.existsSync(staticIdeDir)) {
    app.use("/studio", express.static(staticIdeDir));
  }

  if (staticDocsDir && fs.existsSync(staticDocsDir)) {
    const resolvedDocsRoot = path.resolve(staticDocsDir);
    app.use("/docs", express.static(resolvedDocsRoot, { extensions: ["html"] }));

    const docsPrefixes = [
      "/guide",
      "/architecture",
      "/algorithms",
      "/cli",
      "/languages",
      "/reference",
      "/industries",
      "/modelscript",
      "/pricing",
      "/trademark",
      "/llms.txt",
      "/llms-full.txt",
      "/sitemap.xml",
      "/hashmap.json",
      "/modelscript-reference-manual.pdf",
    ];

    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      if (
        req.path === "/" &&
        (process.env["SERVE_DOCS_AT_ROOT"] === "true" || !staticWebDir || !fs.existsSync(staticWebDir))
      ) {
        const rootDocIndex = path.join(resolvedDocsRoot, "index.html");
        if (fs.existsSync(rootDocIndex)) {
          res.sendFile(rootDocIndex);
          return;
        }
      }
      const matchesDocRoute = docsPrefixes.some((p) => req.path === p || req.path.startsWith(p + "/"));
      const isDocAsset = req.path.startsWith("/assets/") || req.path.startsWith("/vp-icons/");
      if (!matchesDocRoute && !isDocAsset) {
        next();
        return;
      }

      const relReq = path
        .normalize(req.path)
        .replace(/^(\.\.[/\\])+/, "")
        .replace(/^[/\\]+/, "");
      const candidates = [
        path.resolve(resolvedDocsRoot, relReq),
        path.resolve(resolvedDocsRoot, `${relReq}.html`),
        path.resolve(resolvedDocsRoot, relReq, "index.html"),
      ];
      for (const candidate of candidates) {
        const rel = path.relative(resolvedDocsRoot, candidate);
        if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) {
          continue;
        }
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
          res.sendFile(candidate);
          return;
        }
      }
      if (isDocAsset && (!staticWebDir || !fs.existsSync(staticWebDir))) {
        res.status(404).end();
        return;
      }
      next();
    });
  }

  app.use(createScannerProbeBlockerMiddleware());

  if (staticWebDir && fs.existsSync(staticWebDir)) {
    app.use(express.static(staticWebDir, { dotfiles: "deny" }));

    const indexPath = path.join(staticWebDir, "index.html");
    let cachedIndexHtml: string | null = null;
    try {
      if (fs.existsSync(indexPath)) {
        cachedIndexHtml = fs.readFileSync(indexPath, "utf8");
      }
    } catch {
      cachedIndexHtml = null;
    }

    // Client-side SPA routing fallback for unmatched non-API routes
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") {
        next();
        return;
      }
      if (
        req.path.startsWith("/assets/") ||
        req.path.startsWith("/vp-icons/") ||
        BLOCKED_SCANNER_PROBE_PATTERN.test(req.path)
      ) {
        res.status(404).end();
        return;
      }
      if (
        req.path.startsWith("/api") ||
        req.path.startsWith("/.well-known") ||
        req.path.startsWith("/git") ||
        req.path.startsWith("/thumbnails") ||
        req.path.startsWith("/avatars") ||
        req.path.startsWith("/banners") ||
        req.path.startsWith("/uploads") ||
        req.path.startsWith("/health") ||
        req.path.startsWith("/legal") ||
        req.path.startsWith("/projects") ||
        req.path.startsWith("/nodeinfo") ||
        req.path.startsWith("/actor") ||
        req.path.startsWith("/users/") ||
        req.path.startsWith("/vscode") ||
        req.path.startsWith("/static/") ||
        req.path.startsWith("/docs") ||
        req.path.startsWith("/-/") ||
        req.path.includes("/-/") ||
        (/^\/@[^/]+\/[^/]+(?:\/|$)/.test(req.path) && !/^\/@[^/]+\/(?:status|followers|following)\b/.test(req.path))
      ) {
        next();
        return;
      }
      if (cachedIndexHtml !== null) {
        try {
          const meta = resolveSeoMetadata(req, database);
          const injectedHtml = injectSeoIntoHtml(cachedIndexHtml, meta);
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.send(injectedHtml);
        } catch {
          res.sendFile(indexPath);
        }
      } else {
        next();
      }
    });
  }

  // Dynamic SEO & OpenGraph HTML fallback for SPA routes (e.g. in test environments without staticWebDir)
  const defaultBaseHtml = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>ModelScript Network</title>
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`;

  if (!staticWebDir || !fs.existsSync(staticWebDir)) {
    app.use((req, res, next) => {
      if (req.method !== "GET" && req.method !== "HEAD") return next();
      if (!req.accepts("html")) return next();
      const safePath = req.path || "";
      if (
        /^\/(?:posts|p)\/\d+/.test(safePath) ||
        /^\/packages?\/(@[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+|[a-zA-Z0-9_.-]+)/.test(safePath) ||
        /^\/(?:@|u\/)[a-zA-Z0-9_.-]+/.test(safePath) ||
        safePath === "/" ||
        safePath === ""
      ) {
        try {
          const meta = resolveSeoMetadata(req, database);
          const injectedHtml = injectSeoIntoHtml(defaultBaseHtml, meta);
          res.setHeader("Content-Type", "text/html; charset=utf-8");
          res.send(injectedHtml);
          return;
        } catch {
          // fall through
        }
      }
      next();
    });
  }
}
