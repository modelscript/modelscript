// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Request } from "express";

import type { LibraryDatabase } from "../database.js";
import { createOptionalEnterpriseHeadersMiddleware } from "../ee-loader.js";
import { optionalAuth } from "../middleware/auth-middleware.js";
import { responseCompressionMiddleware } from "../middleware/compression.js";
import { csrfProtectionMiddleware } from "../middleware/csrf.js";
import { defaultApiLimiter } from "../middleware/rate-limiter.js";
import { createApiRequestPolyglotContext } from "../polyglot-engine.js";
import { isFederationDisabled } from "../util/tier-presets.js";

/**
 * Pattern matching automated credential, dotfile, and legacy server scanner probes
 * (`/.env`, `/.git/config`, `/wp-login.php`, etc.) blocked before static SPA fallbacks.
 */
export const BLOCKED_SCANNER_PROBE_PATTERN =
  /(?:^|\/)\.(?!well-known(?:\/|$))[^/]*|\.(?:php|asp|aspx|jsp|cgi|env|swp|swo|bak)(?:\/|$)|^\/(?:wp-admin|wp-login(?:\.php)?|wp-content|wp-includes|xmlrpc\.php|phpmyadmin|pma|adminer)(?:\/|$)/i;

/**
 * Blocks automated credential/dotfile/PHP scanner probes on non-API/non-Git routes
 * with an immediate 404 (or 400 on malformed URI encoding) rather than falling through
 * to SPA `index.html`.
 */
export function createScannerProbeBlockerMiddleware(): express.RequestHandler {
  return (req, res, next) => {
    if (
      req.path.startsWith("/api/") ||
      req.path.startsWith("/git/") ||
      req.path.startsWith("/.well-known/") ||
      req.path.startsWith("/-/")
    ) {
      next();
      return;
    }
    let decodedPath = req.path;
    try {
      decodedPath = decodeURIComponent(req.path);
    } catch {
      res.status(400).json({ error: "Malformed request URI" });
      return;
    }
    if (BLOCKED_SCANNER_PROBE_PATTERN.test(decodedPath)) {
      res.status(404).end();
      return;
    }
    next();
  };
}

/**
 * Registers trust proxy settings, CORS/CSP/HSTS security headers, compression, rate limiting,
 * manual cookie parsing, tiered JSON body-size routing (`256kb`/`2mb`/`50mb`), CSRF protection,
 * and per-request sandboxed PolyglotContext lifecycle middleware.
 */
export function registerSecurityMiddleware(app: express.Express, database: LibraryDatabase): void {
  // Trust proxy configuration (must precede rate limiter and IP-dependent middleware)
  if (process.env["TRUST_PROXY"] === "false") {
    app.set("trust proxy", false);
  } else {
    const trustProxyHopsRaw = process.env["TRUST_PROXY_HOPS"]?.trim();
    const trustProxyIpsRaw = process.env["TRUSTED_PROXY_IPS"]?.trim();
    if (trustProxyHopsRaw) {
      const parsedHops = Number.parseInt(trustProxyHopsRaw, 10);
      app.set("trust proxy", Number.isFinite(parsedHops) && parsedHops >= 0 ? parsedHops : trustProxyHopsRaw);
    } else if (trustProxyIpsRaw) {
      app.set(
        "trust proxy",
        trustProxyIpsRaw
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean),
      );
    } else if (process.env["TRUST_PROXY"] === "true") {
      app.set("trust proxy", 1);
    }
  }

  // CORS & Security Defensive Headers (OWASP, SOC 2, ISO 27001, GDPR Art. 32)
  // Runs BEFORE rate limiting and JSON body parsers so preflight OPTIONS and error responses include CORS headers.
  const allowedOrigins = new Set(
    [process.env["PUBLIC_URL"], ...(process.env["CORS_ALLOWED_ORIGINS"] || "").split(",")]
      .map((o) => o?.trim())
      .filter((o): o is string => Boolean(o)),
  );
  app.use((req, res, next) => {
    const requestOrigin = req.headers.origin;
    const isEmbedRoute =
      req.path.startsWith("/embed") ||
      req.path.startsWith("/render-artifact") ||
      req.path.startsWith("/api/v1/oembed") ||
      req.path.startsWith("/api/v1/editor-snippets") ||
      req.path.startsWith("/static/solutions/") ||
      req.path === "/static/embed.js" ||
      req.path === "/api/v1/embed.js";
    const isPublicLibraryRead =
      (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") &&
      (req.path.startsWith("/api/v1/libraries") || req.path.startsWith("/api/v1/packages")) &&
      !req.headers.authorization;
    const federationDisabled = isFederationDisabled(database.isOpen() ? database.getInstanceSettings() : undefined);
    const isPublicFederationPath =
      isEmbedRoute ||
      (!federationDisabled &&
        (isPublicLibraryRead ||
          req.path.startsWith("/.well-known/") ||
          req.path.startsWith("/nodeinfo/") ||
          req.path.startsWith("/actor") ||
          req.path.startsWith("/users/")));

    if (process.env["NODE_ENV"] === "production" && !isPublicFederationPath) {
      if (allowedOrigins.size > 0) {
        if (requestOrigin && allowedOrigins.has(requestOrigin)) {
          res.header("Access-Control-Allow-Origin", requestOrigin);
          res.header("Access-Control-Allow-Credentials", "true");
          res.header("Vary", "Origin");
        } else if (!requestOrigin) {
          res.header("Access-Control-Allow-Origin", Array.from(allowedOrigins)[0]!);
          res.header("Vary", "Origin");
        } else {
          res.header("Vary", "Origin");
        }
      } else {
        res.header("Vary", "Origin");
      }
    } else {
      res.header("Access-Control-Allow-Origin", "*");
    }
    res.header("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, PATCH, OPTIONS");
    res.header(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, X-CSRF-Token, Idempotency-Key, X-Package-Signature, X-Package-Public-Key, X-Content-SHA256, X-Package-OIDC-Token, X-Admin-Sudo-Token, X-Request-Id, X-Auth-Transport",
    );
    res.header("Access-Control-Expose-Headers", "ETag, Content-Length, X-Content-SHA256");
    res.header("X-Content-Type-Options", "nosniff");
    const embedFrameAncestors = process.env["EMBED_FRAME_ANCESTORS"] || "*";
    if (!isEmbedRoute) {
      res.header("X-Frame-Options", "SAMEORIGIN");
    }
    res.header("Strict-Transport-Security", "max-age=31536000; includeSubDomains; preload");
    res.header("Referrer-Policy", "strict-origin-when-cross-origin");
    res.header("Permissions-Policy", "camera=(), microphone=(), geolocation=()");

    if (!res.getHeader("Content-Security-Policy")) {
      const customCsp = process.env["CUSTOM_CSP"];
      const defaultCsp =
        process.env["NODE_ENV"] === "production"
          ? "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' blob: https://challenges.cloudflare.com; style-src 'self' 'unsafe-inline' https:; font-src 'self' data: https:; img-src 'self' data: blob: https:; connect-src 'self' https: wss: data: blob:; worker-src 'self' blob:; frame-src 'self' https://challenges.cloudflare.com; object-src 'none'; base-uri 'self'; frame-ancestors 'self';"
          : "default-src 'self'; script-src 'self' 'wasm-unsafe-eval' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https:; font-src 'self' data: https:; img-src 'self' data: blob: https:; connect-src 'self' http: https: wss: ws:; worker-src 'self' blob:; object-src 'none'; base-uri 'self'; frame-ancestors 'self';";
      const baseCsp = customCsp || defaultCsp;
      if (isEmbedRoute) {
        const embedCsp = baseCsp.includes("frame-ancestors")
          ? baseCsp.replace(/frame-ancestors\s+[^;]+;/i, `frame-ancestors ${embedFrameAncestors};`)
          : `${baseCsp.replace(/;\s*$/, "")}; frame-ancestors ${embedFrameAncestors};`;
        res.header("Content-Security-Policy", embedCsp);
      } else {
        res.header("Content-Security-Policy", baseCsp);
      }
    }

    if (req.method === "OPTIONS") {
      res.sendStatus(204);
      return;
    }

    next();
  });

  // Enterprise Edition (ee/) & Air-Gap Security Headers
  app.use(createOptionalEnterpriseHeadersMiddleware());

  // HTTP response compression (gzip / deflate for JSON, HTML, SVG, text >= 1KB)
  app.use(responseCompressionMiddleware);

  // Rate Limiting (OWASP, DoS & Brute-force defense — placed BEFORE body parsers)
  app.use(defaultApiLimiter);

  // Cookie parser middleware (HttpOnly session cookies)
  app.use((req, _res, next) => {
    const cookieHeader = req.headers["cookie"];
    const cookies: Record<string, string> = {};
    if (cookieHeader) {
      for (const pair of cookieHeader.split(";")) {
        const idx = pair.indexOf("=");
        if (idx !== -1) {
          const key = pair.slice(0, idx).trim();
          const val = pair.slice(idx + 1).trim();
          try {
            cookies[key] = decodeURIComponent(val);
          } catch {
            cookies[key] = val;
          }
        }
      }
    }
    req.cookies = cookies;
    next();
  });

  // Shared rawBody capture for webhook & ActivityPub HTTP signature/digest verification
  const captureRawBody = (req: express.Request, _res: express.Response, buf: Buffer) => {
    const url = req.originalUrl || req.url || "";
    if (
      url.includes("/webhook") ||
      url.includes("/inbox") ||
      url.startsWith("/users/") ||
      req.headers["x-hub-signature-256"] !== undefined ||
      req.headers["x-modelscript-signature"] !== undefined ||
      req.headers["x-gitlab-token"] !== undefined ||
      req.headers["x-gitlab-event-token"] !== undefined ||
      req.headers["x-webhook-secret"] !== undefined ||
      req.headers["stripe-signature"] !== undefined ||
      req.headers["signature"] !== undefined ||
      req.headers["signature-input"] !== undefined
    ) {
      req.rawBody = buf;
    }
  };

  // Route-scoped JSON body parsers (fast Content-Length pre-check + streamed byte limit for chunked encoding)
  const authJsonParser = express.json({ limit: "256kb", verify: captureRawBody });
  const largeJsonParser = express.json({ limit: "50mb", verify: captureRawBody });
  const defaultJsonParser = express.json({ limit: "2mb", verify: captureRawBody });

  app.use((req, res, next) => {
    // Allow binary/multipart/Git routes to enforce their own route-level payload limits
    // (e.g. Git receive-pack, 100 MB FMUs, 100 MB packages, 250 MB CAE meshes).
    const isBinaryOrStreamingRoute =
      req.path.startsWith("/git/") ||
      req.path.startsWith("/api/v1/fmus") ||
      req.path.startsWith("/api/v1/cae") ||
      req.path.startsWith("/api/v1/storage/upload") ||
      req.path.startsWith("/api/v1/packages/publish") ||
      req.path.startsWith("/api/v1/libraries/publish");

    const contentType = String(req.headers["content-type"] || "").toLowerCase();
    const isJsonPayload = !contentType || contentType.includes("application/json") || contentType.includes("+json");
    if (isBinaryOrStreamingRoute && !isJsonPayload) {
      next();
      return;
    }

    const isAuthRoute = req.path.startsWith("/api/v1/auth");
    const isLargePayloadRoute =
      req.path.includes("/admin/") ||
      req.path.includes("/backups") ||
      req.path.includes("/bundle/import") ||
      req.path.startsWith("/api/v1/packages") ||
      req.path.startsWith("/api/v1/libraries") ||
      req.path.startsWith("/api/v1/storage") ||
      req.path.startsWith("/api/v1/npm") ||
      req.path.startsWith("/api/v1/physics") ||
      req.path.startsWith("/api/v1/cae") ||
      req.path.startsWith("/api/v1/cloud") ||
      req.path.startsWith("/api/v1/recipes");

    const cl = req.headers["content-length"];
    const parsedLength = cl ? Number.parseInt(cl, 10) : NaN;
    const contentLength = Number.isFinite(parsedLength) ? parsedLength : null;

    if (isAuthRoute) {
      if (contentLength !== null && contentLength > 256 * 1024) {
        res.status(413).json({ error: "Payload too large for authentication endpoint (max 256KB)" });
        return;
      }
      authJsonParser(req, res, next);
      return;
    }

    if (isLargePayloadRoute) {
      optionalAuth(req, res, () => {
        const isAdminPath = req.path.includes("/admin/");
        const userRole = req.user?.role || req.user?.accountType || req.user?.account_type;
        const isStaff = userRole === "admin" || userRole === "moderator" || userRole === "auditor";
        const allowLargePayload = Boolean(req.user) && (!isAdminPath || isStaff);
        if (allowLargePayload) {
          if (contentLength !== null && contentLength > 50 * 1024 * 1024) {
            res.status(413).json({ error: "Payload too large for API endpoint (max 50MB)" });
            return;
          }
          largeJsonParser(req, res, next);
          return;
        }
        if (contentLength !== null && contentLength > 2 * 1024 * 1024) {
          res.status(413).json({ error: "Payload too large for API endpoint (max 2MB)" });
          return;
        }
        defaultJsonParser(req, res, next);
      });
      return;
    }

    if (!isJsonPayload) {
      next();
      return;
    }

    if (contentLength !== null && contentLength > 2 * 1024 * 1024) {
      res.status(413).json({ error: "Payload too large for API endpoint (max 2MB)" });
      return;
    }

    defaultJsonParser(req, res, next);
  });

  // Double-submit CSRF protection for cookie-authenticated mutations
  app.use(csrfProtectionMiddleware);

  // GraalVM-style Shared PolyglotEngine + Per-Request Sandboxed PolyglotContext Middleware
  app.use(optionalAuth, (req, res, next) => {
    const authUser = (req as Request).user;
    const tenantId = authUser?.id ? `user:${authUser.id}` : "public";
    const polyglotCtx = createApiRequestPolyglotContext(tenantId);
    res.locals["polyglotContext"] = polyglotCtx;
    res.once("close", () => {
      polyglotCtx.dispose();
    });
    next();
  });
}
