// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { Router as createRouter, type Request, type Response, type Router } from "express";
import jwt from "jsonwebtoken";
import crypto from "node:crypto";

import { isBrokerEnabled } from "../../broker/client.js";
import type { LibraryDatabase } from "../../database.js";
import {
  JWT_SECRET,
  SESSION_JWT_AUDIENCE,
  SESSION_JWT_ISSUER,
  isAccountBlocked,
  requireAuth,
  signSessionJwtAsync,
} from "../../middleware/auth-middleware.js";
import { authRateLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { getClientIp } from "../../util/client-ip.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled, makePublicPlaceholderEmail } from "../../util/public-db-mode.js";
import { evaluateRegistrationPolicy } from "../../util/registration-policy.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import {
  buildOAuthAuthorizeUrl,
  consumeOAuthExchangeCodeAsync,
  consumePkceVerifierAsync,
  extractSessionCookieToken,
  isScopedApiToken,
  issueOAuthExchangeCodeAsync,
  issuePkceChallengeAsync,
  resolvePublicBaseUrl,
  setSessionCookie,
  shouldOmitTokenFromJsonBody,
} from "./auth-helpers.js";
import { exchangeOAuthProviderCode, handleFediverseLogin, type OAuthStateData } from "./oauth-providers.js";

function isAdminOAuthUser(provider: string, providerUsername: string): boolean {
  if (provider !== "github" && provider !== "gitlab") {
    return false;
  }
  const raw = process.env["ADMIN_OAUTH_USERNAMES"]?.trim();
  if (!raw) return false;
  const normalizedUser = providerUsername.trim().toLowerCase();
  const normalizedQualified = `${provider.toLowerCase()}:${normalizedUser}`;
  const allowlist = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean);
  return allowlist.includes(normalizedUser) || allowlist.includes(normalizedQualified);
}

function safeDecodeURIComponent(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    return decodeURIComponent(raw);
  } catch {
    return undefined;
  }
}

function tryResolvePublicBaseUrl(req: Request, res: Response): string | null {
  try {
    return resolvePublicBaseUrl(req);
  } catch (err) {
    res.status(400).json({ error: err instanceof Error ? err.message : "Invalid public host configuration" });
    return null;
  }
}

const OAUTH_EXCHANGE_SCHEMA = {
  type: "object",
  description: "Single-use OAuth/OIDC code exchange payload.",
  required: ["code"] as const,
  properties: {
    code: {
      type: "string",
      required: true,
      minLength: 1,
      description: "Short-lived opaque single-use OAuth/OIDC exchange code.",
    },
  },
} as const;

export function createOAuthRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/auth/login/:provider
   */
  router.get("/login/:provider", authRateLimiter, async (req: Request, res: Response): Promise<void> => {
    const provider =
      typeof req.params["provider"] === "string" ? req.params["provider"] : String(req.params["provider"] ?? "");
    const frontendUrl = tryResolvePublicBaseUrl(req, res);
    if (!frontendUrl) return;
    const isTestOrDev = process.env["NODE_ENV"] === "test" || process.env["NODE_ENV"] === "development";

    if (provider === "fediverse") {
      handleFediverseLogin(database, req, res, frontendUrl);
      return;
    }

    const oauthCreds = database.getOAuthCredentials(provider);
    const clientId = oauthCreds.clientId;
    if (!clientId) {
      if (!isTestOrDev) {
        res.status(501).json({ error: `OAuth provider '${provider}' is not configured.` });
        return;
      }
      res.redirect(`${frontendUrl}/login?error=OAuthNotConfigured&provider=${encodeURIComponent(provider)}`);
      return;
    }
    const { pkceId, codeChallenge } = await issuePkceChallengeAsync();
    const signedState = jwt.sign({ action: "login", provider, pkceId, purpose: "oauth_state" }, JWT_SECRET, {
      expiresIn: "10m",
      issuer: SESSION_JWT_ISSUER,
      audience: SESSION_JWT_AUDIENCE,
    });
    res.cookie("oauth_state", signedState, {
      httpOnly: true,
      secure: process.env["NODE_ENV"] === "production",
      sameSite: "lax",
      maxAge: 10 * 60 * 1000,
      path: "/",
    });
    const authorizeUrl = buildOAuthAuthorizeUrl(
      req,
      provider,
      clientId,
      signedState,
      oauthCreds.baseUrl,
      codeChallenge,
    );
    if (authorizeUrl) {
      res.redirect(authorizeUrl);
      return;
    }
    if (!isTestOrDev) {
      res.status(501).json({ error: `Unsupported OAuth provider '${provider}'.` });
      return;
    }
    res.redirect(`${frontendUrl}/login?error=OAuthNotConfigured&provider=${encodeURIComponent(provider)}`);
  });

  /**
   * GET /api/v1/auth/link/:provider
   * Initiated from the browser via an href link. Accepts session cookie or Authorization header (query ?token= only in NODE_ENV=test).
   */
  router.get("/link/:provider", async (req: Request, res: Response): Promise<void> => {
    const provider =
      typeof req.params["provider"] === "string" ? req.params["provider"] : String(req.params["provider"] ?? "");
    const cookieToken = extractSessionCookieToken(req);
    const authHeader = req.headers.authorization || "";
    const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    const queryToken =
      process.env["NODE_ENV"] === "test" && typeof req.query["token"] === "string" ? req.query["token"] : "";
    const token = queryToken || cookieToken || bearerToken;
    const frontendUrl = tryResolvePublicBaseUrl(req, res);
    if (!frontendUrl) return;
    const isTestOrDev = process.env["NODE_ENV"] === "test" || process.env["NODE_ENV"] === "development";

    if (!token) {
      res.redirect(`${frontendUrl}/settings?error=MissingToken`);
      return;
    }

    const oauthCreds = database.getOAuthCredentials(provider);
    const clientId = oauthCreds.clientId;
    if (!clientId) {
      if (!isTestOrDev) {
        res.status(501).json({ error: `OAuth provider '${provider}' is not configured.` });
        return;
      }
      res.redirect(`${frontendUrl}/settings?error=OAuthNotConfigured&provider=${encodeURIComponent(provider)}`);
      return;
    }

    try {
      const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] }) as {
        id: number;
        scope?: string | undefined;
        purpose?: string | undefined;
        tokenVersion?: number | undefined;
      };
      if (
        decoded.scope === "2fa_challenge" ||
        decoded.purpose === "2fa_challenge" ||
        decoded.scope === "admin_sudo" ||
        decoded.purpose === "admin_sudo"
      ) {
        res.redirect(`${frontendUrl}/settings?error=InvalidToken`);
        return;
      }
      const user = database.getUserById(decoded.id);
      if (!user || isAccountBlocked(user.status) || (decoded.tokenVersion ?? 1) !== (user.token_version ?? 1)) {
        res.redirect(`${frontendUrl}/settings?error=InvalidToken`);
        return;
      }
      const { pkceId, codeChallenge } = await issuePkceChallengeAsync();
      const signedState = jwt.sign(
        { action: "link", userId: decoded.id, provider, pkceId, purpose: "oauth_state" },
        JWT_SECRET,
        { expiresIn: "10m", issuer: SESSION_JWT_ISSUER, audience: SESSION_JWT_AUDIENCE },
      );
      res.cookie("oauth_state", signedState, {
        httpOnly: true,
        secure: process.env["NODE_ENV"] === "production",
        sameSite: "lax",
        maxAge: 10 * 60 * 1000,
        path: "/",
      });
      const authorizeUrl = buildOAuthAuthorizeUrl(
        req,
        provider,
        clientId,
        signedState,
        oauthCreds.baseUrl,
        codeChallenge,
      );
      if (authorizeUrl) {
        res.redirect(authorizeUrl);
        return;
      }
      if (!isTestOrDev) {
        res.status(501).json({ error: `OAuth provider '${provider}' is not configured.` });
        return;
      }
      res.redirect(`${frontendUrl}/settings?error=OAuthNotConfigured&provider=${encodeURIComponent(provider)}`);
    } catch {
      res.redirect(`${frontendUrl}/settings?error=InvalidToken`);
    }
  });

  /**
   * POST /api/v1/auth/link/:provider
   * Authenticated endpoint to securely initiate OAuth account linking.
   * Expects Authorization: Bearer <token> or modelscript_token cookie.
   * Returns { redirectUrl: string } without leaking tokens into query parameters or referrer headers.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/auth",
      path: "/link/:provider",
      summary: "Initiate OAuth account linking",
      tags: ["auth"],
      security: AUTH_SECURITY,
      params: {
        type: "object",
        properties: {
          provider: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          token: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "OAuth authorization redirect URL",
          schema: {
            type: "object",
            properties: {
              redirectUrl: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, res, params, body, send }): Promise<void> => {
      const provider = String(params.provider ?? "");
      const cookieToken = extractSessionCookieToken(req);
      const authHeader = req.headers.authorization || "";
      const bearerToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
      const token = bearerToken || cookieToken || (body && body.token);

      if (!token) {
        res.status(401).json({ error: "Authentication required to link account" });
        return;
      }

      const oauthCreds = database.getOAuthCredentials(provider);
      const clientId = oauthCreds.clientId;
      if (!clientId) {
        res.status(501).json({ error: `OAuth provider '${provider}' is not configured.` });
        return;
      }

      try {
        const decoded = jwt.verify(token, JWT_SECRET, { algorithms: ["HS256"] }) as {
          id: number;
          scope?: string | undefined;
          purpose?: string | undefined;
          tokenVersion?: number | undefined;
        };
        if (
          decoded.scope === "2fa_challenge" ||
          decoded.purpose === "2fa_challenge" ||
          decoded.scope === "admin_sudo" ||
          decoded.purpose === "admin_sudo"
        ) {
          res.status(401).json({ error: "Two-factor authentication required" });
          return;
        }
        const user = database.getUserById(decoded.id);
        if (!user || isAccountBlocked(user.status) || (decoded.tokenVersion ?? 1) !== (user.token_version ?? 1)) {
          res.status(403).json({ error: "Account is inactive or token is invalid" });
          return;
        }
        const { pkceId, codeChallenge } = await issuePkceChallengeAsync();
        const signedState = jwt.sign(
          { action: "link", userId: decoded.id, provider, pkceId, purpose: "oauth_state" },
          JWT_SECRET,
          {
            expiresIn: "10m",
            issuer: SESSION_JWT_ISSUER,
            audience: SESSION_JWT_AUDIENCE,
          },
        );
        res.cookie("oauth_state", signedState, {
          httpOnly: true,
          secure: process.env["NODE_ENV"] === "production",
          sameSite: "lax",
          maxAge: 10 * 60 * 1000,
          path: "/",
        });
        const authorizeUrl = buildOAuthAuthorizeUrl(
          req,
          provider,
          clientId,
          signedState,
          oauthCreds.baseUrl,
          codeChallenge,
        );
        if (authorizeUrl) {
          send(200, { redirectUrl: authorizeUrl });
          return;
        }
        res.status(501).json({ error: `OAuth provider '${provider}' is not configured.` });
      } catch {
        res.status(401).json({ error: "Invalid or expired authentication token" });
      }
    },
  );

  /**
   * GET /api/v1/auth/callback/:provider
   */
  router.get("/callback/:provider", async (req: Request, res: Response) => {
    const provider = req.params["provider"] as string;
    const stateParam = typeof req.query["state"] === "string" ? req.query["state"] : undefined;
    const code = req.query["code"] as string | undefined;
    const frontendUrl = tryResolvePublicBaseUrl(req, res);
    if (!frontendUrl) return;
    const isTestEnv = process.env["NODE_ENV"] === "test";
    const expiresAt = new Date(Date.now() + 3600 * 1000).toISOString();

    // Validate OAuth state cookie and JWT signature first before making upstream requests
    const cookieHeader = req.headers.cookie || "";
    const oauthCookieMatch = cookieHeader.match(/(?:^|;\s*)oauth_state=([^;]+)/);
    const cookieState = req.cookies?.["oauth_state"] || safeDecodeURIComponent(oauthCookieMatch?.[1]);
    res.clearCookie("oauth_state", { path: "/" });
    const decodedStateParam = safeDecodeURIComponent(stateParam);
    if (stateParam && decodedStateParam === undefined) {
      res.redirect(`${frontendUrl}/settings?error=InvalidState`);
      return;
    }
    if (cookieState && stateParam && decodedStateParam !== cookieState && stateParam !== cookieState) {
      res.redirect(`${frontendUrl}/settings?error=InvalidState`);
      return;
    }
    if (
      !isTestEnv &&
      (!cookieState || !stateParam || (decodedStateParam !== cookieState && stateParam !== cookieState))
    ) {
      res.redirect(`${frontendUrl}/login?error=InvalidState`);
      return;
    }

    let stateData: OAuthStateData | null = null;
    if (stateParam) {
      try {
        stateData = jwt.verify(decodedStateParam || stateParam, JWT_SECRET, {
          algorithms: ["HS256"],
        }) as OAuthStateData;
        if (stateData.purpose !== undefined && stateData.purpose !== "oauth_state") {
          res.redirect(`${frontendUrl}/settings?error=InvalidState`);
          return;
        }
        if (stateData.provider && stateData.provider !== provider) {
          res.redirect(`${frontendUrl}/settings?error=InvalidState`);
          return;
        }
      } catch {
        res.redirect(`${frontendUrl}/settings?error=InvalidState`);
        return;
      }
    }

    const oauthCreds = database.getOAuthCredentials(provider);
    const clientId = oauthCreds.clientId;
    const clientSecret = oauthCreds.clientSecret;

    if (provider !== "fediverse" && (!clientId || (!clientSecret && !isBrokerEnabled()))) {
      if (!isTestEnv) {
        res.status(501).json({ error: `OAuth provider '${provider}' is not configured.` });
        return;
      }
      res.redirect(`${frontendUrl}/login?error=OAuthNotConfigured&provider=${encodeURIComponent(provider)}`);
      return;
    }

    if (!code) {
      res.redirect(`${frontendUrl}/login?error=MissingOAuthCode`);
      return;
    }

    const codeVerifier = await consumePkceVerifierAsync(stateData?.pkceId);
    const exchangeResult = await exchangeOAuthProviderCode({
      database,
      req,
      provider,
      code,
      frontendUrl,
      stateData,
      clientId,
      clientSecret,
      gitlabBaseUrl: oauthCreds.baseUrl,
      codeVerifier,
    });

    if (!exchangeResult.ok) {
      res.redirect(exchangeResult.redirectUrl);
      return;
    }

    const {
      email,
      username,
      providerUserId,
      accessToken,
      refreshToken,
      remoteDisplayName,
      remoteAvatar,
      remoteBio,
      actorUrl,
      remoteDomain,
    } = exchangeResult.profile;

    const publicDbMode = isPublicDbModeEnabled();
    const effectiveEmail = publicDbMode ? makePublicPlaceholderEmail(provider, providerUserId) : email;
    const effectiveAccessToken = publicDbMode ? undefined : accessToken;
    const effectiveRefreshToken = publicDbMode ? undefined : refreshToken;
    const effectiveExpiresAt = publicDbMode ? undefined : expiresAt;

    try {
      if (stateData?.action === "link" && stateData.userId) {
        // Handle Account Linking
        const userId = stateData.userId;
        const user = database.getUserById(userId);
        if (!user) {
          res.redirect(`${frontendUrl}/settings?error=UserNotFound`);
          return;
        }
        if (isAccountBlocked(user.status)) {
          res.status(403).json({ error: `Account is ${user.status}. Please contact support.` });
          return;
        }

        const existingLink = database.getOAuthAccountByUserId(userId, provider);
        if (existingLink) {
          if (!publicDbMode) {
            database.updateOAuthTokens(userId, provider, accessToken, refreshToken, expiresAt);
          }
        } else {
          database.linkOAuthAccount(
            userId,
            provider,
            providerUserId,
            effectiveAccessToken,
            effectiveRefreshToken,
            effectiveExpiresAt,
          );
        }

        res.redirect(`${frontendUrl}/settings?success=Linked${provider}`);
        return;
      }

      // Handle Normal Login/Signup
      const oauthAcc = database.getOAuthAccount(provider, providerUserId);
      const userId = oauthAcc?.user_id;
      let user;

      if (userId) {
        user = database.getUserById(userId);
        if (user && isAccountBlocked(user.status)) {
          res.status(403).json({ error: `Account is ${user.status}. Please contact support.` });
          return;
        }
        if (user && isAdminOAuthUser(provider, username) && user.account_type !== "admin") {
          database.db
            .prepare("UPDATE users SET account_type = 'admin', updated_at = datetime('now') WHERE id = ?")
            .run(user.id);
          user = database.getUserById(user.id);
        }
        if (!publicDbMode) {
          database.updateOAuthTokens(userId, provider, accessToken, refreshToken, expiresAt);
        }
      } else {
        // Pre-Account Takeover Defense:
        // Do not auto-link unauthenticated logins to existing accounts by remote actorUrl or email.
        // If an account already exists with that email or actorUrl, require logging in with existing credentials first.
        const existingByActor = provider === "fediverse" && actorUrl ? database.getUserByActorUrl(actorUrl) : undefined;
        const existing = existingByActor || database.getUserByEmail(effectiveEmail);
        if (existing) {
          if (isAccountBlocked(existing.status)) {
            res.status(403).json({ error: `Account is ${existing.status}. Please contact support.` });
            return;
          }
          if (existing.password_hash) {
            res.redirect(
              `${frontendUrl}/login?error=AccountExistsWithPassword&email=${encodeURIComponent(effectiveEmail)}`,
            );
            return;
          }
          res.redirect(`${frontendUrl}/login?error=AccountAlreadyExists&email=${encodeURIComponent(effectiveEmail)}`);
          return;
        } else {
          const inviteParam = typeof req.query["invite"] === "string" ? req.query["invite"].trim() : undefined;
          const policy = evaluateRegistrationPolicy(database, {
            email: effectiveEmail,
            inviteCode: inviteParam,
            provider,
          });
          if (!policy.allowed) {
            const errCode = policy.errorCode || "RegistrationRestricted";
            res.redirect(
              `${frontendUrl}/login?error=${encodeURIComponent(errCode)}&message=${encodeURIComponent(policy.error || "Registration is restricted on this instance.")}`,
            );
            return;
          }
          let finalUsername = username;
          if (database.getUserByUsername(finalUsername)) {
            if (provider === "fediverse" && remoteDomain) {
              finalUsername = `${username}_${remoteDomain.replace(/[^a-z0-9]/g, "_")}`;
              if (database.getUserByUsername(finalUsername)) {
                finalUsername = `${finalUsername}_${crypto.randomInt(1000, 10000)}`;
              }
            } else {
              finalUsername = `${username}_${crypto.randomInt(1000, 10000)}`;
            }
          }
          user = database.registerFederatedUser(finalUsername, effectiveEmail, provider, providerUserId, {
            accountType: isAdminOAuthUser(provider, username)
              ? "admin"
              : provider === "fediverse"
                ? "community_federated"
                : "user",
            displayName: remoteDisplayName || username,
            avatarUrl: remoteAvatar || undefined,
            bio: remoteBio || undefined,
            remoteDomain: remoteDomain || undefined,
            actorUrl: actorUrl || undefined,
          });
          if (!publicDbMode) {
            database.updateOAuthTokens(user.id, provider, accessToken, refreshToken, expiresAt);
          }
        }
      }

      if (!user) {
        res.redirect(`${frontendUrl}/login?error=OAuthFailed`);
        return;
      }

      const fullUser = database.getUserById(user.id) || user;
      const userStatus = "status" in fullUser && typeof fullUser.status === "string" ? fullUser.status : undefined;
      if (isAccountBlocked(userStatus)) {
        res.status(403).json({ error: `Account is ${userStatus}. Please contact support.` });
        return;
      }

      if ("totp_enabled" in fullUser && fullUser.totp_enabled === 1) {
        const tempToken = jwt.sign(
          {
            id: fullUser.id,
            username: fullUser.username,
            email: publicDbMode ? effectiveEmail : fullUser.email,
            scope: "2fa_challenge",
            purpose: "2fa_challenge",
            tokenVersion: ("token_version" in fullUser ? fullUser.token_version : undefined) ?? 1,
          },
          JWT_SECRET,
          {
            expiresIn: "5m",
            issuer: SESSION_JWT_ISSUER,
            audience: SESSION_JWT_AUDIENCE,
          },
        );
        const exchangeCode = await issueOAuthExchangeCodeAsync({ token: tempToken, requires2FA: true });
        res.redirect(`${frontendUrl}/oauth/callback?code=${encodeURIComponent(exchangeCode)}&requires2FA=true`);
        return;
      }

      const token = await signSessionJwtAsync({
        id: fullUser.id,
        username: fullUser.username,
        email: publicDbMode ? effectiveEmail : fullUser.email,
        tokenVersion:
          "token_version" in fullUser && typeof fullUser.token_version === "number" ? fullUser.token_version : 1,
      });

      setSessionCookie(res, token);

      if (!publicDbMode) {
        database.logAudit({
          actorId: fullUser.id,
          action: "auth_login_success",
          resourceType: "auth",
          resourceId: String(fullUser.id),
          ipAddress: getClientIp(req),
          details: { method: "oauth", provider },
        });
      }

      const exchangeCode = await issueOAuthExchangeCodeAsync({ token });
      // Redirect back to the frontend SPA with a short-lived one-time code
      res.redirect(`${frontendUrl}/oauth/callback?code=${encodeURIComponent(exchangeCode)}`);
    } catch (err) {
      logger.error("OAuth callback error", { error: err });
      res.redirect(`${frontendUrl}/login?error=OAuthFailed`);
    }
  });

  /**
   * POST /api/v1/auth/oauth/exchange
   *
   * Single-use exchange of a short-lived opaque OAuth/OIDC code for a session
   * token (or 2FA challenge token). Prevents long-lived JWTs from appearing in
   * browser URLs, history, or Referer headers.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/auth",
      path: "/oauth/exchange",
      summary: "Exchange a single-use OAuth/OIDC code for a session token",
      tags: ["auth"],
      middleware: [authRateLimiter, express.json()],
      validateRequestBody: true,
      body: OAUTH_EXCHANGE_SCHEMA,
      responses: {
        200: {
          description: "OAuth code exchanged for session or 2FA challenge token.",
          schema: {
            type: "object",
            properties: {
              token: { type: "string" },
              requires2FA: { type: "boolean", required: true },
            },
          } as const,
        },
      },
      errorResponses: {
        "400": { description: "Missing, invalid, or expired exchange code." },
      },
    },
    async ({ req, res, body, send }): Promise<void> => {
      const code = typeof body?.code === "string" ? body.code.trim() : "";
      if (!code) {
        res.status(400).json({ error: "Exchange code is required" });
        return;
      }

      const entry = await consumeOAuthExchangeCodeAsync(code);
      if (!entry) {
        res.status(400).json({ error: "Invalid or expired exchange code" });
        return;
      }

      if (entry.expiresAt <= Date.now()) {
        res.status(400).json({ error: "Invalid or expired exchange code" });
        return;
      }

      if (!entry.requires2FA) {
        setSessionCookie(res, entry.token);
      }

      const omitSessionToken = !entry.requires2FA && shouldOmitTokenFromJsonBody(req);
      send(200, {
        ...(omitSessionToken ? {} : { token: entry.token }),
        requires2FA: Boolean(entry.requires2FA),
      });
    },
  );

  /**
   * GET /api/v1/auth/connected-accounts
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/auth",
      path: "/connected-accounts",
      summary: "List connected OAuth and SSO accounts",
      tags: ["auth"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Connected accounts and supported linkable providers",
          schema: {
            type: "object",
            properties: {
              providers: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    provider: { type: "string", required: true },
                    name: { type: "string", required: true },
                    connected: { type: "boolean", required: true },
                    identifier: { type: "string" },
                  },
                },
              },
              supportedProviders: {
                type: "array",
                required: true,
                items: { type: "string" },
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }): void => {
      try {
        const userId = req.user!.id;
        const linked = database.getPublicOAuthAccounts(userId);
        const linkedMap = new Map(linked.map((acc) => [acc.provider.toLowerCase(), acc.provider_user_id]));

        const providers = [
          {
            provider: "oidc",
            name: "Enterprise Single Sign-On (OIDC)",
            connected: linkedMap.has("oidc"),
            identifier: linkedMap.get("oidc") || undefined,
          },
          {
            provider: "github",
            name: "GitHub",
            connected: linkedMap.has("github"),
            identifier: linkedMap.get("github") || undefined,
          },
          {
            provider: "gitlab",
            name: "GitLab",
            connected: linkedMap.has("gitlab"),
            identifier: linkedMap.get("gitlab") || undefined,
          },
          {
            provider: "twitter",
            name: "X (Twitter)",
            connected: linkedMap.has("twitter"),
            identifier: linkedMap.get("twitter") || undefined,
          },
        ];

        const linkableProviders = ["github", "gitlab"] as const;
        const supportedProviders = linkableProviders.filter((provider) => {
          const creds = database.getOAuthCredentials(provider);
          return Boolean(
            creds.clientId && buildOAuthAuthorizeUrl(req, provider, creds.clientId, "probe", creds.baseUrl),
          );
        });

        send(200, { providers, supportedProviders });
      } catch {
        res.status(500).json({ error: "Failed to fetch connected accounts" });
      }
    },
  );

  /**
   * DELETE /api/v1/auth/connected-accounts/:provider
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/auth",
      path: "/connected-accounts/:provider",
      summary: "Unlink a connected OAuth or SSO account",
      tags: ["auth"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          provider: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Connected account unlinked",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }): void => {
      if (isScopedApiToken(req)) {
        res.status(403).json({ error: "Restricted personal access tokens cannot unlink connected accounts" });
        return;
      }
      const provider = String(params.provider ?? "").toLowerCase();
      if (!provider) {
        res.status(400).json({ error: "Provider parameter is required" });
        return;
      }

      try {
        const userId = req.user!.id;
        const user = database.getUserById(userId);
        const hasPassword = Boolean(user?.password_hash);
        const linkedAccounts = database.getPublicOAuthAccounts(userId);
        const otherLinkedAccounts = linkedAccounts.filter((acc) => acc.provider.toLowerCase() !== provider);
        if (!hasPassword && otherLinkedAccounts.length === 0) {
          res.status(400).json({
            error: "Cannot disconnect your only sign-in method. Set a password first in Your Account settings.",
          });
          return;
        }

        database.unlinkOAuthAccount(userId, provider);
        database.logAudit({
          actorId: userId,
          action: "auth_oauth_unlinked",
          resourceType: "auth",
          resourceId: String(userId),
          ipAddress: getClientIp(req),
          details: { provider },
        });
        send(200, { success: true });
      } catch {
        res.status(500).json({ error: "Failed to unlink account" });
      }
    },
  );

  return router;
}
