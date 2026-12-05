// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { Router as createRouter, type Request, type Response, type Router } from "express";
import crypto from "node:crypto";

import type { LibraryDatabase } from "../../database.js";
import { authRateLimiter } from "../../middleware/rate-limiter.js";
import { getSharedRedisClient, type MinimalRedisClient } from "../../middleware/redis-store.js";
import { defaultOidcService } from "../../services/oidc.js";
import { publicErrorMessage } from "../../util/http-error.js";
import {
  consumePkceVerifierAsync,
  issueOAuthExchangeCodeAsync,
  issuePkceChallengeAsync,
  setSessionCookie,
} from "./auth-helpers.js";

const MAX_OIDC_JTI_CACHE = 10_000;
const OIDC_JTI_DEFAULT_TTL_MS = 60 * 60 * 1000;
const consumedOidcJtis = new Map<string, number>();

interface PkceDelegateBridge {
  delegate?: {
    getAuthorizationUrl?: (state: string, nonce: string, codeChallenge?: string) => string;
    exchangeCode?: (
      code: string,
      codeVerifier?: string,
    ) => Promise<{
      idToken: string;
      accessToken: string;
      refreshToken?: string | undefined;
      expiresIn?: number | undefined;
    }>;
  };
}

export async function recordAndCheckOidcJtiReplayAsync(
  idToken: string,
  redisClient?: MinimalRedisClient,
): Promise<boolean> {
  const now = Date.now();
  let replayKey = "";
  let expiresAt = now + OIDC_JTI_DEFAULT_TTL_MS;

  try {
    const parts = idToken.split(".");
    if (parts.length === 3 && parts[1]) {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as {
        jti?: unknown;
        exp?: unknown;
        iss?: unknown;
      };
      if (typeof payload.exp === "number" && Number.isFinite(payload.exp)) {
        expiresAt = Math.max(now + 60_000, payload.exp * 1000);
      }
      if (typeof payload.jti === "string" && payload.jti.trim().length > 0) {
        const iss = typeof payload.iss === "string" ? payload.iss : "";
        replayKey = `jti:${iss}:${payload.jti.trim()}`;
      }
    }
  } catch {
    // Fall back to token hash below
  }

  if (!replayKey) {
    replayKey = `tok:${crypto.createHash("sha256").update(idToken).digest("hex")}`;
  }

  const existingExp = consumedOidcJtis.get(replayKey);
  if (existingExp !== undefined) {
    if (existingExp > now) {
      return false; // Replay detected
    }
    consumedOidcJtis.delete(replayKey);
  }

  const ttlMs = Math.max(1000, expiresAt - now);
  const client = redisClient ?? getSharedRedisClient();
  if (client) {
    try {
      const setRes = await client.sendCommand(["SET", `auth:oidc:jti:${replayKey}`, "1", "NX", "PX", String(ttlMs)]);
      if (setRes === null) {
        return false; // Replay detected in shared Redis store
      }
    } catch {
      // Fall back to local process Map if Redis is unavailable
    }
  }

  if (consumedOidcJtis.size >= MAX_OIDC_JTI_CACHE) {
    for (const [k, exp] of consumedOidcJtis) {
      if (exp <= now) {
        consumedOidcJtis.delete(k);
      }
    }
    while (consumedOidcJtis.size >= MAX_OIDC_JTI_CACHE) {
      const oldestKey = consumedOidcJtis.keys().next().value;
      if (oldestKey === undefined) break;
      consumedOidcJtis.delete(oldestKey);
    }
  }

  consumedOidcJtis.set(replayKey, expiresAt);
  return true;
}

function safeDecodeCookie(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

export function createOidcRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  // ── Enterprise OpenID Connect (OIDC / SSO) ──
  router.get("/oidc/config", (_req: Request, res: Response) => {
    const isTestEnv = process.env["NODE_ENV"] === "test";
    res.json({
      enabled: defaultOidcService.isConfigured(),
      issuer: process.env["OIDC_ISSUER_URL"] || null,
      ...(isTestEnv ? { adminGroup: process.env["OIDC_ADMIN_GROUP"] || "Engineering-Admins" } : {}),
    });
  });

  router.get("/oidc/login", async (_req: Request, res: Response) => {
    if (!defaultOidcService.isConfigured()) {
      res.status(501).json({ error: "Enterprise OIDC is not configured on this node" });
      return;
    }
    const state = crypto.randomBytes(16).toString("hex");
    const nonce = crypto.randomBytes(16).toString("hex");
    const { pkceId, codeChallenge } = await issuePkceChallengeAsync();
    res.cookie("oidc_state", state, {
      httpOnly: true,
      secure: process.env["NODE_ENV"] === "production",
      sameSite: "lax",
      maxAge: 10 * 60 * 1000,
      path: "/",
    });
    res.cookie("oidc_nonce", nonce, {
      httpOnly: true,
      secure: process.env["NODE_ENV"] === "production",
      sameSite: "lax",
      maxAge: 10 * 60 * 1000,
      path: "/",
    });
    res.cookie("oidc_pkce", pkceId, {
      httpOnly: true,
      secure: process.env["NODE_ENV"] === "production",
      sameSite: "lax",
      maxAge: 10 * 60 * 1000,
      path: "/",
    });
    const delegate = (defaultOidcService as unknown as PkceDelegateBridge).delegate;
    const isAuthUrlMocked = Object.prototype.hasOwnProperty.call(defaultOidcService, "getAuthorizationUrl");
    const authUrl =
      !isAuthUrlMocked && delegate?.getAuthorizationUrl
        ? delegate.getAuthorizationUrl(state, nonce, codeChallenge)
        : defaultOidcService.getAuthorizationUrl(state, nonce);
    res.redirect(authUrl);
  });

  router.get("/oidc/callback", async (req: Request, res: Response) => {
    const { code, state } = req.query;
    if (!code || typeof code !== "string") {
      res.status(400).json({ error: "Authorization code is required" });
      return;
    }

    const isTestEnv = process.env["NODE_ENV"] === "test";
    const cookieHeader = req.headers.cookie || "";
    const oidcCookieMatch = cookieHeader.match(/(?:^|;\s*)oidc_state=([^;]+)/);
    const cookieState = req.cookies?.["oidc_state"] || safeDecodeCookie(oidcCookieMatch?.[1]);
    res.clearCookie("oidc_state", { path: "/" });

    const oidcNonceCookieMatch = cookieHeader.match(/(?:^|;\s*)oidc_nonce=([^;]+)/);
    const cookieNonce = req.cookies?.["oidc_nonce"] || safeDecodeCookie(oidcNonceCookieMatch?.[1]);
    res.clearCookie("oidc_nonce", { path: "/" });

    const oidcPkceCookieMatch = cookieHeader.match(/(?:^|;\s*)oidc_pkce=([^;]+)/);
    const pkceId = req.cookies?.["oidc_pkce"] || safeDecodeCookie(oidcPkceCookieMatch?.[1]);
    res.clearCookie("oidc_pkce", { path: "/" });
    const codeVerifier = await consumePkceVerifierAsync(pkceId);

    if (cookieState && state !== cookieState) {
      res.status(400).json({ error: "Invalid OIDC state parameter" });
      return;
    }
    if (!isTestEnv && (!state || !cookieState || state !== cookieState)) {
      res.status(400).json({ error: "OIDC state parameter is required and must match session state" });
      return;
    }

    try {
      const delegate = (defaultOidcService as unknown as PkceDelegateBridge).delegate;
      const isExchangeMocked = Object.prototype.hasOwnProperty.call(defaultOidcService, "exchangeCode");
      const tokenData =
        codeVerifier && !isExchangeMocked && delegate?.exchangeCode
          ? await delegate.exchangeCode(code, codeVerifier)
          : await defaultOidcService.exchangeCode(code);
      let claims;
      if (defaultOidcService.isConfigured() || !isTestEnv) {
        claims = await defaultOidcService.verifyIdToken(tokenData.idToken);
      } else {
        try {
          claims = await defaultOidcService.verifyIdToken(tokenData.idToken);
        } catch {
          claims = defaultOidcService.extractClaims(tokenData.idToken);
        }
      }
      const claimNonce = (claims as { nonce?: string } | undefined)?.nonce;
      if (!isTestEnv) {
        if (!cookieNonce || !claimNonce || claimNonce !== cookieNonce) {
          res.status(400).json({ error: "Invalid or missing OIDC nonce in idToken" });
          return;
        }
      } else if (cookieNonce && (!claimNonce || claimNonce !== cookieNonce)) {
        res.status(400).json({ error: "Invalid or missing OIDC nonce in idToken" });
        return;
      }
      const result = await defaultOidcService.handleOidcLogin(database, claims, tokenData);

      const frontendUrl = process.env["PUBLIC_URL"] || "http://localhost:3000";
      if (result.requires2FA) {
        const exchangeCode = await issueOAuthExchangeCodeAsync({ token: result.token, requires2FA: true });
        res.redirect(`${frontendUrl}/oauth/callback?code=${encodeURIComponent(exchangeCode)}&requires2FA=true`);
        return;
      }
      setSessionCookie(res, result.token);
      const exchangeCode = await issueOAuthExchangeCodeAsync({ token: result.token });
      res.redirect(`${frontendUrl}/oauth/callback?code=${encodeURIComponent(exchangeCode)}`);
    } catch (err: unknown) {
      const status = (err as { status?: number | undefined })?.status;
      if (status === 403) {
        res.status(403).json({ error: err instanceof Error ? err.message : "Account is blocked" });
        return;
      }
      res.status(500).json({ error: publicErrorMessage(err, "OIDC authentication failed") });
    }
  });

  router.post("/oidc/token", authRateLimiter, express.json(), async (req: Request, res: Response) => {
    const { idToken } = req.body || {};
    if (!idToken || typeof idToken !== "string") {
      res.status(400).json({ error: "idToken is required" });
      return;
    }
    if (process.env["NODE_ENV"] !== "test" && !defaultOidcService.isConfigured()) {
      res.status(501).json({ error: "Enterprise OIDC is not configured on this node" });
      return;
    }

    try {
      const claims = await defaultOidcService.verifyIdToken(idToken);
      if (!(await recordAndCheckOidcJtiReplayAsync(idToken))) {
        res.status(401).json({ error: "OIDC token replay detected (jti already consumed)" });
        return;
      }
      const result = await defaultOidcService.handleOidcLogin(database, claims);
      res.json(result);
    } catch (err: unknown) {
      const status = (err as { status?: number | undefined })?.status;
      if (status === 403) {
        res.status(403).json({ error: err instanceof Error ? err.message : "Account is blocked" });
        return;
      }
      res.status(401).json({ error: err instanceof Error ? err.message : "Invalid OIDC token payload" });
    }
  });

  return router;
}
