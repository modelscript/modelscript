// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { requireAuth } from "../../middleware/auth-middleware.js";
import { defaultLoginLimiter } from "../../middleware/login-limiter.js";
import { authRateLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { defaultMailer } from "../../services/mailer.js";
import { getClientIp } from "../../util/client-ip.js";
import { isDisposableEmail } from "../../util/email-filter.js";
import { signEmailVerificationToken } from "../../util/email-verification.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { isEmailDomainAllowed, resolveBrandInstanceName } from "../../util/registration-policy.js";
import { verifyTotpCodeAsync } from "../../util/totp.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { AUTH_USER_SCHEMA, isHubModelscriptUrl, isScopedApiToken, stripTrailingSlashes } from "./auth-helpers.js";

const MAX_NOTIFICATION_SETTINGS_BYTES = 16 * 1024;
const MAX_UI_PREFERENCES_BYTES = 16 * 1024;
const ALLOWED_UI_PREFERENCE_KEYS = new Set(["theme", "display", "modeling"]);
const ALLOWED_NOTIFICATION_PREF_KEYS = new Set([
  "channels",
  "deliveryChannels",
  "events",
  "emailDigestFrequency",
  "digestFrequency",
  "quietHours",
  "inAppSounds",
  "qualityFilter",
  "mutedKeywords",
  "mutedUsers",
  "likes",
  "follows",
  "mentions",
  "replies",
  "reposts",
  "comments",
]);

function isSafeProfileUrl(u: unknown): boolean {
  if (u === undefined || u === null || u === "") return true;
  if (typeof u !== "string" || u.length > 2048) return false;
  const trimmed = u.trim();
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

export function createAccountAndProfileRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/auth/me
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/auth",
      path: "/me",
      summary: "Get the currently authenticated user profile",
      tags: ["auth"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Authenticated user profile",
          schema: {
            type: "object",
            properties: {
              user: { ...AUTH_USER_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const user = database.getUserById(req.user!.id);
        if (!user) {
          res.status(404).json({ error: "User not found" });
          return;
        }
        const {
          password_hash,
          github_token: _gh,
          gitlab_token: _gl,
          totp_secret: _,
          backup_codes: __,
          ...safeUser
        } = user;
        const totpEnabled = Boolean(user.totp_enabled);
        const backupCodesRemaining = totpEnabled ? database.getRemainingBackupCodeCount(user.id) : 0;
        const instanceSettings = database.getInstanceSettings();
        const requireAdmin2FASetup = Boolean(
          user.account_type === "admin" && !totpEnabled && instanceSettings.requireAdmin2FA,
        );
        const reqOrigin =
          process.env["PUBLIC_URL"] ||
          (typeof req.headers.origin === "string" && /^https?:\/\//i.test(req.headers.origin)
            ? req.headers.origin
            : `${
                typeof req.headers["x-forwarded-proto"] === "string"
                  ? req.headers["x-forwarded-proto"].split(",")[0]!.trim()
                  : req.protocol || "http"
              }://${
                typeof req.headers["x-forwarded-host"] === "string"
                  ? req.headers["x-forwarded-host"].split(",")[0]!.trim()
                  : req.get("host") || "localhost:3000"
              }`);
        const cleanBaseUrl = stripTrailingSlashes(reqOrigin);
        const dynamicActorUrl =
          !user.remote_domain && (!user.actor_url || isHubModelscriptUrl(user.actor_url))
            ? `${cleanBaseUrl}/users/${user.username}`
            : user.actor_url;

        send(200, {
          user: {
            ...safeUser,
            actor_url: dynamicActorUrl ?? null,
            default_post_visibility: user.default_post_visibility || "public",
            banner_url: user.banner_url ?? null,
            credit_balance: user.credit_balance ?? 0,
            has_password: Boolean(password_hash),
            totp_enabled: totpEnabled,
            backup_codes_remaining: backupCodesRemaining,
            require_admin_2fa_setup: requireAdmin2FASetup,
          },
        });
      } catch {
        res.status(500).json({ error: "Failed to fetch user profile" });
      }
    },
  );

  /**
   * PUT /api/v1/auth/account
   *
   * Supports profile updates for both local password accounts and OAuth/SSO accounts.
   * If the user has a local password set, current password confirmation is required.
   * If the user authenticated via OAuth/SSO with no password hash, profile updates proceed directly.
   */
  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/auth",
      path: "/account",
      summary: "Update authenticated user's account and profile",
      tags: ["auth"],
      security: AUTH_SECURITY,
      middleware: [authRateLimiter, requireAuth],
      body: {
        type: "object",
        properties: {
          password: { type: "string" },
          totpCode: { type: "string" },
          username: { type: "string" },
          email: { type: "string" },
          display_name: { type: "string" },
          avatar_url: { type: "string" },
          banner_url: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Account and profile updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              emailChanged: { type: "boolean", required: true },
              verificationRequired: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, res, body, send }): Promise<void> => {
      if (isScopedApiToken(req)) {
        res.status(403).json({ error: "Personal access tokens cannot modify account settings" });
        return;
      }
      const { password, totpCode, username, email, display_name, avatar_url, banner_url } = body ?? {};
      const userId = req.user!.id;

      if (!isSafeProfileUrl(avatar_url) || !isSafeProfileUrl(banner_url)) {
        res.status(400).json({ error: "Profile URLs must use http://, https://, or a relative path" });
        return;
      }

      try {
        const hash = database.getPasswordHash(userId);
        // Require password confirmation only if account has a password set (i.e. not OAuth-only)
        if (hash) {
          if (!password || typeof password !== "string" || Buffer.byteLength(password, "utf8") > 72) {
            res.status(400).json({ error: "Password is required to confirm changes" });
            return;
          }
          if (!(await bcrypt.compare(password, hash))) {
            res.status(401).json({ error: "Incorrect password" });
            return;
          }
        }

        const state2FA = database.getUser2FAState(userId);
        if (state2FA?.totp_enabled && state2FA.totp_secret) {
          const currentUserFor2FA = database.getUserById(userId);
          const currentUsernameFor2FA = currentUserFor2FA?.username ?? req.user!.username;
          const currentEmailFor2FA = currentUserFor2FA?.email ?? req.user!.email;
          const isChangingUsername = Boolean(
            typeof username === "string" && username.trim() && username.trim() !== currentUsernameFor2FA,
          );
          const isChangingEmail = Boolean(
            typeof email === "string" &&
            email.trim() &&
            email.trim().toLowerCase() !== currentEmailFor2FA.toLowerCase(),
          );
          const isChangingIdentity = isChangingUsername || isChangingEmail;
          if (isChangingIdentity || (typeof totpCode === "string" && totpCode.trim())) {
            if (typeof totpCode !== "string" || !totpCode.trim()) {
              res.status(401).json({ error: "Two-factor authentication code is required" });
              return;
            }
            const clientIp = getClientIp(req);
            const userEmail = req.user!.email;
            const bypassRateLimit =
              process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true";
            if (!bypassRateLimit) {
              const rateCheck = defaultLoginLimiter.check(clientIp, userEmail);
              if (!rateCheck.allowed) {
                res.status(429).json({
                  error: "Too many failed 2FA attempts. Please try again in 15 minutes.",
                  retryAfterSeconds: Math.ceil(rateCheck.resetInMs / 1000),
                });
                return;
              }
            }
            if (
              !(await verifyTotpCodeAsync(state2FA.totp_secret, totpCode.trim(), {
                preventReplay: process.env["NODE_ENV"] !== "test",
              }))
            ) {
              if (!bypassRateLimit) {
                defaultLoginLimiter.recordFailure(clientIp, userEmail);
              }
              res.status(401).json({ error: "Invalid two-factor authentication code" });
              return;
            }
            if (!bypassRateLimit) {
              defaultLoginLimiter.recordSuccess(clientIp, userEmail);
            }
          }
        }

        let emailChanged = false;
        let verificationRequired = false;
        if (username || email) {
          const currentUser = database.getUserById(userId);
          const currentUsername = currentUser?.username ?? req.user!.username;
          const currentEmail = currentUser?.email ?? req.user!.email;
          const u = username || currentUsername;
          const e = email ? String(email).toLowerCase().trim() : currentEmail;
          emailChanged = Boolean(email && e.toLowerCase() !== currentEmail.toLowerCase());

          // check uniqueness if changed
          if (u !== currentUsername) {
            const existU = database.getUserByUsername(u);
            if (existU && existU.id !== userId) {
              res.status(409).json({ error: "Username is taken" });
              return;
            }
          }
          if (emailChanged) {
            if (isDisposableEmail(e)) {
              res.status(403).json({
                error:
                  "Disposable and temporary email addresses are not permitted. Please use a permanent email address.",
              });
              return;
            }
            const instanceSettings = database.getInstanceSettings();
            if (
              instanceSettings.registrationMode === "domain_allowlist" &&
              !isEmailDomainAllowed(e, instanceSettings.allowedEmailDomains)
            ) {
              res.status(403).json({
                error: `Email address must belong to an approved domain (${instanceSettings.allowedEmailDomains.join(", ") || "none"}).`,
              });
              return;
            }
            const existE = database.getUserByEmail(e);
            if (existE && existE.id !== userId) {
              res.status(409).json({ error: "Email is taken" });
              return;
            }
          }

          database.updateAccount(userId, u, e);

          if (emailChanged) {
            const instanceName = resolveBrandInstanceName(database);
            const autoVerifiedByAirgap =
              process.env["AIRGAP_ENFORCED"] === "true" && !defaultMailer.isConfiguredForLiveDelivery();
            verificationRequired = !autoVerifiedByAirgap;
            database.setUserEmailVerified(userId, autoVerifiedByAirgap);
            const verificationToken = signEmailVerificationToken(userId, e);
            void defaultMailer.sendVerificationEmail(e, u, verificationToken, { instanceName }).catch((err) => {
              logger.error("[Auth] Failed to dispatch verification email on email change", { error: err });
            });

            database.createNotification(userId, userId, "security_alert", null, {
              title: "Account Email Address Changed",
              description: `Your primary email address was updated from ${currentEmail} to ${e}.`,
              skipEmail: true,
            });
            if (currentEmail && currentEmail.includes("@")) {
              void defaultMailer
                .sendSecurityAlertEmail(currentEmail, {
                  username: u,
                  eventTitle: "Account Email Address Changed",
                  description: `The email address associated with your account (@${u}) was changed from ${currentEmail} to ${e}.`,
                  ipAddress: getClientIp(req),
                  instanceName,
                })
                .catch(() => {});
            }
          }
        }

        database.updateProfile(userId, {
          display_name,
          avatar_url,
          banner_url,
        });

        send(200, { success: true, emailChanged, verificationRequired });
      } catch (err) {
        logger.error("[AuthAccount] Update failed", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Update failed") });
      }
    },
  );

  /**
   * GET /api/v1/auth/notifications
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/auth",
      path: "/notifications",
      summary: "Get notification settings for the authenticated user",
      tags: ["auth"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Notification preferences object",
          schema: {
            type: "object",
            properties: {},
            additionalProperties: true,
          } as const,
        },
      },
    },
    ({ req, res, send }): void => {
      try {
        const settingsStr = database.getNotificationSettings(req.user!.id);
        const settings = (settingsStr ? JSON.parse(settingsStr) : {}) as Record<string, unknown>;
        send(200, settings);
      } catch {
        res.status(500).json({ error: "Failed to fetch notification settings" });
      }
    },
  );

  /**
   * PUT /api/v1/auth/notifications
   */
  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/auth",
      path: "/notifications",
      summary: "Update notification settings for the authenticated user",
      tags: ["auth"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {},
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Notification settings updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }): void => {
      try {
        const body: unknown = req.body;
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          res.status(400).json({ error: "Notification settings payload must be a JSON object" });
          return;
        }

        const record = body as Record<string, unknown>;
        const sanitized: Record<string, unknown> = {};
        for (const key of Object.keys(record)) {
          if (!ALLOWED_NOTIFICATION_PREF_KEYS.has(key)) {
            res.status(400).json({ error: `Unknown notification preference key: ${key}` });
            return;
          }
          sanitized[key] = record[key];
        }

        const settingsStr = JSON.stringify(sanitized);
        if (Buffer.byteLength(settingsStr, "utf8") > MAX_NOTIFICATION_SETTINGS_BYTES) {
          res.status(400).json({ error: "Notification settings payload exceeds maximum allowed size (16 KB)" });
          return;
        }

        database.updateNotificationSettings(req.user!.id, settingsStr);
        send(200, { success: true });
      } catch {
        res.status(500).json({ error: "Failed to update notification settings" });
      }
    },
  );

  /**
   * GET /api/v1/auth/preferences
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/auth",
      path: "/preferences",
      summary: "Get UI and modeling preferences for the authenticated user",
      tags: ["auth"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "User UI preferences",
          schema: {
            type: "object",
            properties: {
              preferences: {
                type: "object",
                required: true,
                properties: {
                  theme: { type: "string" },
                  display: { type: "object", properties: {}, additionalProperties: true },
                  modeling: { type: "object", properties: {}, additionalProperties: true },
                },
                additionalProperties: true,
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }): void => {
      try {
        const preferences = database.userLifecycle.getUserUiPreferences(req.user!.id);
        send(200, { preferences });
      } catch {
        res.status(500).json({ error: "Failed to fetch user preferences" });
      }
    },
  );

  /**
   * PUT /api/v1/auth/preferences
   */
  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/auth",
      path: "/preferences",
      summary: "Update UI and modeling preferences for the authenticated user",
      tags: ["auth"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          theme: { type: "string" },
          display: { type: "object", properties: {}, additionalProperties: true },
          modeling: { type: "object", properties: {}, additionalProperties: true },
        },
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Updated user UI preferences",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              preferences: {
                type: "object",
                required: true,
                properties: {
                  theme: { type: "string" },
                  display: { type: "object", properties: {}, additionalProperties: true },
                  modeling: { type: "object", properties: {}, additionalProperties: true },
                },
                additionalProperties: true,
              },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }): void => {
      try {
        const body: unknown = req.body;
        if (typeof body !== "object" || body === null || Array.isArray(body)) {
          res.status(400).json({ error: "Preferences payload must be a JSON object" });
          return;
        }

        const record = body as Record<string, unknown>;
        const sanitized: Record<string, unknown> = {};
        for (const key of Object.keys(record)) {
          if (!ALLOWED_UI_PREFERENCE_KEYS.has(key)) {
            res.status(400).json({ error: `Unknown preference key: ${key}` });
            return;
          }
          sanitized[key] = record[key];
        }

        const payloadStr = JSON.stringify(sanitized);
        if (Buffer.byteLength(payloadStr, "utf8") > MAX_UI_PREFERENCES_BYTES) {
          res.status(400).json({ error: "Preferences payload exceeds maximum allowed size (16 KB)" });
          return;
        }

        const preferences = database.userLifecycle.updateUserUiPreferences(req.user!.id, sanitized);
        send(200, { success: true, preferences });
      } catch {
        res.status(500).json({ error: "Failed to update user preferences" });
      }
    },
  );

  return router;
}
