// SPDX-License-Identifier: AGPL-3.0-or-later

import type { NextFunction, Request, Response } from "express";
import crypto from "node:crypto";
import { CSRF_COOKIE_NAME, CSRF_HEADER_NAME, verifyCsrfTokenSignature } from "../routes/auth/auth-helpers.js";

const SESSION_COOKIE_NAME = "modelscript_token";
const SAFE_HTTP_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

const CSRF_EXEMPT_PATHS = new Set([
  "/api/v1/auth/login",
  "/api/v1/auth/register",
  "/api/v1/auth/oauth/exchange",
  "/api/v1/auth/2fa/challenge",
  "/api/v1/auth/forgot-password",
  "/api/v1/auth/reset-password",
  "/api/v1/setup/complete",
  "/api/v1/waitlist/inquiry",
  "/api/v1/billing/webhook",
  "/api/v1/federation/inbox",
  "/api/v1/analytics/pageview",
  "/api/v1/analytics/client-error",
  "/inbox",
]);

const CSRF_EXEMPT_PATH_PATTERNS = [/^\/users\/[^/]+\/inbox$/];

function readCookie(req: Request, name: string): string {
  const parsed = req.cookies?.[name];
  if (typeof parsed === "string" && parsed.length > 0) {
    return parsed;
  }
  const cookieHeader = req.headers["cookie"];
  if (!cookieHeader) {
    return "";
  }
  for (const pair of cookieHeader.split(";")) {
    const idx = pair.indexOf("=");
    if (idx !== -1) {
      const key = pair.slice(0, idx).trim();
      if (key === name) {
        const val = pair.slice(idx + 1).trim();
        try {
          return decodeURIComponent(val);
        } catch {
          return val;
        }
      }
    }
  }
  return "";
}

function isExemptCsrfPath(reqPath: string): boolean {
  if (CSRF_EXEMPT_PATHS.has(reqPath)) {
    return true;
  }
  return CSRF_EXEMPT_PATH_PATTERNS.some((pattern) => pattern.test(reqPath));
}

function isOriginAllowed(req: Request): boolean {
  const secFetchSite =
    typeof req.headers["sec-fetch-site"] === "string" ? req.headers["sec-fetch-site"].trim().toLowerCase() : "";
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "same-site" && secFetchSite !== "none") {
    return false;
  }

  const originHeader = typeof req.headers["origin"] === "string" ? req.headers["origin"].trim() : "";
  if (!originHeader) {
    return true;
  }
  if (originHeader === "null") {
    return false;
  }

  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(originHeader);
  } catch {
    return false;
  }

  const envPublicUrl = (process.env["PUBLIC_URL"] || "").trim();
  if (envPublicUrl) {
    try {
      const publicUrl = new URL(envPublicUrl);
      if (parsedOrigin.origin === publicUrl.origin) {
        return true;
      }
    } catch {
      // Ignore malformed PUBLIC_URL
    }
  }

  const requestHost = (req.get("host") || "").trim().toLowerCase();
  if (requestHost && parsedOrigin.host.toLowerCase() === requestHost) {
    return true;
  }

  return false;
}

/**
 * HMAC-bound double-submit cookie CSRF protection + Origin/Sec-Fetch-Site validation
 * for cookie-authenticated mutations.
 *
 * Allows safe HTTP methods, unauthenticated/non-cookie requests, requests with
 * an explicit `Authorization: Bearer ...` header, and public bootstrap/webhook/
 * ActivityPub inbox endpoints.
 */
export function csrfProtectionMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (SAFE_HTTP_METHODS.has(req.method.toUpperCase())) {
    next();
    return;
  }

  const sessionCookie = readCookie(req, SESSION_COOKIE_NAME);
  if (!sessionCookie) {
    next();
    return;
  }

  const authHeader = req.headers["authorization"];
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ") && authHeader.slice(7).trim().length > 0) {
    next();
    return;
  }

  if (isExemptCsrfPath(req.path)) {
    next();
    return;
  }

  if (!isOriginAllowed(req)) {
    res.status(403).json({ error: "Invalid or missing CSRF token", code: "CSRF_TOKEN_INVALID" });
    return;
  }

  const cookieToken = readCookie(req, CSRF_COOKIE_NAME);
  const headerRaw = req.headers[CSRF_HEADER_NAME];
  const headerToken = typeof headerRaw === "string" ? headerRaw : "";

  if (!cookieToken || !headerToken) {
    res.status(403).json({ error: "Invalid or missing CSRF token", code: "CSRF_TOKEN_INVALID" });
    return;
  }

  const cookieBuf = Buffer.from(cookieToken, "utf8");
  const headerBuf = Buffer.from(headerToken, "utf8");
  if (
    cookieBuf.length !== headerBuf.length ||
    !crypto.timingSafeEqual(cookieBuf, headerBuf) ||
    !verifyCsrfTokenSignature(cookieToken, sessionCookie)
  ) {
    res.status(403).json({ error: "Invalid or missing CSRF token", code: "CSRF_TOKEN_INVALID" });
    return;
  }

  next();
}
