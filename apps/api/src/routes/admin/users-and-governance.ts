// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import express, { type Router } from "express";
import jwt from "jsonwebtoken";
import { JWT_SECRET, SESSION_JWT_AUDIENCE, SESSION_JWT_ISSUER } from "../../middleware/auth-middleware.js";
import { defaultLoginLimiter } from "../../middleware/login-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { defaultMailer } from "../../services/mailer.js";
import { isIpInAllowlist, isValidIpOrCidr } from "../../util/cidr-matcher.js";
import { getClientIp } from "../../util/client-ip.js";
import { signEmailVerificationToken } from "../../util/email-verification.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { resolveBrandInstanceName } from "../../util/registration-policy.js";
import { verifyAndConsumeBackupCode, verifyTotpCodeAsync } from "../../util/totp.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { adminAuth, moderatorAuth, parsePositiveIntId, type AdminRouteContext } from "./admin-helpers.js";

const ADMIN_USER_SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    username: { type: "string", required: true },
    email: { type: "string", required: true },
    display_name: { type: "string", required: true, nullable: true },
    account_type: { type: "string", required: true },
    status: { type: "string", required: true },
    email_verified: { type: "number", required: true },
    totp_enabled: { type: "number", required: true },
    credit_balance: { type: "number", required: true },
    remote_domain: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
    post_count: { type: "number", required: true },
    report_count: { type: "number", required: true },
    resolved_violation_count: { type: "number", required: true },
  },
} as const;

const SAFE_USER_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    username: { type: "string", required: true },
    email: { type: "string", required: true },
    account_type: { type: "string" },
    avatar_url: { type: "string", nullable: true },
    banner_url: { type: "string", nullable: true },
    display_name: { type: "string", nullable: true },
    bio: { type: "string", nullable: true },
    location: { type: "string", nullable: true },
    website: { type: "string", nullable: true },
    email_verified: { type: "number" },
    status: { type: "string" },
    credit_balance: { type: "number" },
    token_version: { type: "number" },
    totp_enabled: { type: "number" },
    remote_domain: { type: "string", nullable: true },
    created_at: { type: "string" },
    onboarding_completed: { type: "number" as "number" | "boolean" },
    engineering_persona: { type: "string", nullable: true },
    invites_remaining: { type: "number" },
  },
  additionalProperties: true,
} as const;

const ACCOUNT_WARNING_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    target_user_id: { type: "number", required: true },
    actor_id: { type: "number", nullable: true },
    moderator_id: { type: "number", nullable: true },
    action: {
      type: "string",
      enum: ["none", "disable", "mark_statuses_sensitive", "delete_statuses", "silence", "suspend", "warn"] as const,
      required: true,
    },
    text: { type: "string", required: true },
    rule_ids: { type: "array", required: true, items: { type: "number" } },
    post_ids: { type: "array", items: { type: "number" } },
    report_id: { type: "number", nullable: true },
    acknowledged_at: { type: "string", nullable: true },
    created_at: { type: "string", required: true },
    actor_username: { type: "string", nullable: true },
    moderator_username: { type: "string", nullable: true },
    target_username: { type: "string", nullable: true },
  },
} as const;

const IP_BLOCK_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    cidr: { type: "string", required: true },
    ip_cidr: { type: "string" },
    severity: {
      type: "string",
      enum: ["sign_up_requires_approval", "sign_up_block", "no_access", "no_sign_up"] as const,
      required: true,
    },
    comment: { type: "string", required: true, nullable: true },
    created_by: { type: "number", nullable: true },
    expires_at: { type: "string", nullable: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string" },
  },
} as const;

const EMAIL_BLOCK_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    canonical_email_hash: { type: "string", required: true },
    email_hint: { type: "string", required: true },
    reason: { type: "string", required: true },
    created_by: { type: "number", nullable: true },
    created_at: { type: "string", required: true },
  },
} as const;

export function createUsersAndGovernanceRouter({ database, verifyAdminSudo }: AdminRouteContext): Router {
  const router = express.Router();

  // ── User & Account Governance ──

  /**
   * GET /api/v1/admin/users
   * Lists users with post counts, report counts, global statusBreakdown, and account status for governance
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/users",
      summary: "List user accounts for administrative governance",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      query: {
        type: "object",
        properties: {
          q: { type: "string" },
          status: { type: "string" },
          role: { type: "string" },
          limit: { type: "string" },
          offset: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Paginated admin user list",
          schema: {
            type: "object",
            properties: {
              users: { type: "array", required: true, items: ADMIN_USER_SUMMARY_SCHEMA },
              total: { type: "number", required: true },
              count: { type: "number", required: true },
              limit: { type: "number", required: true },
              offset: { type: "number", required: true },
              statusBreakdown: {
                type: "object",
                required: true,
                properties: {
                  active: { type: "number", required: true },
                  frozen: { type: "number", required: true },
                  suspended: { type: "number", required: true },
                  admins: { type: "number", required: true },
                  moderators: { type: "number", required: true },
                  auditors: { type: "number", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const searchQuery = typeof query.q === "string" ? query.q : undefined;
        const status = typeof query.status === "string" ? query.status : undefined;
        const role = typeof query.role === "string" ? query.role : undefined;
        const limit = Math.min(100, Math.max(1, parseInt(query.limit ?? "", 10) || 50));
        const offset = Math.max(0, parseInt(query.offset ?? "", 10) || 0);

        const result = database.listUsersForAdmin({ query: searchQuery, status, role, limit, offset });
        send(200, {
          users: result.users,
          total: result.total,
          count: result.users.length,
          limit,
          offset,
          statusBreakdown: result.statusBreakdown,
        });
      } catch (err: unknown) {
        logger.error("[AdminUsers] GET /admin/users error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list users") });
      }
    },
  );

  /**
   * POST /api/v1/admin/users
   * Directly provisions a user account as an administrator regardless of public registrationMode.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/users",
      summary: "Provision a new user account directly as administrator",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      body: {
        type: "object",
        properties: {
          username: { type: "string", required: true },
          email: { type: "string", required: true },
          password: { type: "string", required: true },
          displayName: { type: "string" },
          role: { type: "string", enum: ["user", "moderator", "auditor", "admin"] as const },
          emailVerified: { type: "boolean" },
          initialCredits: { type: "number" },
        },
      } as const,
      responses: {
        201: {
          description: "Provisioned user account",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              user: { ...SAFE_USER_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        const rawUsername = typeof body?.username === "string" ? body.username.trim() : "";
        const rawEmail = typeof body?.email === "string" ? body.email.trim().toLowerCase() : "";
        const rawPassword = typeof body?.password === "string" ? body.password : "";
        const displayName =
          typeof body?.displayName === "string" && body.displayName.trim() ? body.displayName.trim() : undefined;
        const role: "user" | "moderator" | "auditor" | "admin" =
          body?.role === "admin" || body?.role === "moderator" || body?.role === "auditor" ? body.role : "user";
        const emailVerified = body?.emailVerified !== undefined ? Boolean(body.emailVerified) : true;
        const initialCredits =
          body?.initialCredits !== undefined && Number.isFinite(Number(body.initialCredits))
            ? Math.min(100_000, Math.max(0, Number(body.initialCredits)))
            : 100.0;

        if (!rawUsername || !/^[a-zA-Z0-9_-]{3,32}$/.test(rawUsername)) {
          res.status(400).json({
            error: "Username must be 3–32 characters and contain only letters, numbers, underscores, or hyphens.",
          });
          return;
        }

        const emailRegex =
          /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;
        if (!rawEmail || !emailRegex.test(rawEmail)) {
          res.status(400).json({ error: "A valid email address is required." });
          return;
        }

        if (!rawPassword || rawPassword.length < 8) {
          res.status(400).json({ error: "Password must be at least 8 characters." });
          return;
        }
        if (Buffer.byteLength(rawPassword, "utf8") > 72) {
          res.status(400).json({ error: "Password must not exceed 72 bytes." });
          return;
        }

        if (database.getUserByEmail(rawEmail)) {
          res.status(409).json({ error: "An account with this email already exists." });
          return;
        }
        if (database.getUserByUsername(rawUsername)) {
          res.status(409).json({ error: "This username is already taken." });
          return;
        }

        const passwordHash = await bcrypt.hash(rawPassword, 10);
        let user = database.createUser(rawUsername, rawEmail, passwordHash, {
          accountType: role === "admin" ? "admin" : "user",
          emailVerified,
          initialCredits,
          status: emailVerified ? "active" : "pending_verification",
          termsAcceptedAt: new Date().toISOString(),
          registrationIp: getClientIp(req),
        });

        if (displayName) {
          database.updateProfile(user.id, { display_name: displayName });
        }

        if (role !== "user") {
          database.moderateUserAccount(user.id, { role });
        }

        database.ensureUserRSAKeys(user.id);
        user = database.getUserById(user.id) ?? user;

        if (!emailVerified) {
          const verificationToken = signEmailVerificationToken(user.id, user.email);
          const instanceName = resolveBrandInstanceName(database);
          void defaultMailer
            .sendVerificationEmail(user.email, user.username, verificationToken, { instanceName })
            .catch(() => {
              // Non-blocking: verification email failure does not roll back user provisioning
            });
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "admin.user.created",
          resourceType: "user",
          resourceId: String(user.id),
          ipAddress: getClientIp(req),
          details: {
            username: user.username,
            email: user.email,
            role,
            emailVerified,
            initialCredits,
          },
        });

        const {
          password_hash: _pw,
          github_token: _gh,
          gitlab_token: _gl,
          totp_secret: _ts,
          backup_codes: _bc,
          ...safeUser
        } = user as typeof user & {
          password_hash?: unknown;
          github_token?: unknown;
          gitlab_token?: unknown;
          totp_secret?: unknown;
          backup_codes?: unknown;
        };

        send(201, {
          success: true,
          user: safeUser,
        });
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "";
        if (msg.includes("UNIQUE constraint")) {
          res.status(409).json({ error: "An account with this email or username already exists." });
          return;
        }
        logger.error("[AdminUsers] POST /admin/users error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create user account") });
      }
    },
  );

  /**
   * PATCH /api/v1/admin/users/:id
   * Updates user account status (active, frozen, suspended), role (user, moderator, auditor, admin),
   * manual email verification (emailVerified), 2FA recovery reset (reset2FA), revokes sessions, or purges spam posts.
   */
  registerTypedRoute(
    router,
    {
      method: "patch",
      mountPath: "/api/v1",
      path: "/admin/users/:id",
      summary: "Update user account status, role, or security state",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["active", "frozen", "suspended", "pending_verification"] as const },
          role: { type: "string", enum: ["user", "moderator", "auditor", "admin"] as const },
          revokeSessions: { type: "boolean" },
          purgePosts: { type: "boolean" },
          reason: { type: "string" },
          emailVerified: { type: "boolean" },
          reset2FA: { type: "boolean" },
        },
      } as const,
      responses: {
        200: {
          description: "Updated user account state",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              userId: { type: "number", required: true },
              status: { type: "string" },
              role: { type: "string" },
              emailVerified: { type: "boolean", required: true },
              twoFactorReset: { type: "boolean", required: true },
              reset2FA: { type: "boolean", required: true },
              sessionsRevoked: { type: "boolean", required: true },
              purgedPostCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const userId = parsePositiveIntId(params.id);
      if (!userId) {
        res.status(400).json({ error: "Invalid user ID" });
        return;
      }
      const { status, role, revokeSessions, purgePosts, reason, emailVerified, reset2FA } = body ?? {};

      if (status !== undefined && !["active", "frozen", "suspended", "pending_verification"].includes(status)) {
        res.status(400).json({ error: "Invalid user status" });
        return;
      }
      if (role !== undefined && !["user", "moderator", "auditor", "admin"].includes(role)) {
        res.status(400).json({ error: "Invalid user role" });
        return;
      }

      if (
        req.user?.id === userId &&
        (status === "suspended" ||
          status === "frozen" ||
          status === "pending_verification" ||
          reset2FA === true ||
          emailVerified === false ||
          (role !== undefined && role !== "admin"))
      ) {
        res
          .status(400)
          .json({ error: "Admins cannot suspend, freeze, unverify, reset 2FA, or demote their own account" });
        return;
      }

      try {
        const targetUser = database.getUserById(userId);
        if (!targetUser) {
          res.status(404).json({ error: "User not found" });
          return;
        }

        const removesAdminAccess =
          targetUser.account_type === "admin" &&
          (status === "suspended" ||
            status === "frozen" ||
            status === "pending_verification" ||
            (role !== undefined && role !== "admin"));
        if (removesAdminAccess) {
          const activeAdmins = database.listUsersForAdmin({ role: "admin", status: "active", limit: 10, offset: 0 });
          if (activeAdmins.users.length <= 1 && activeAdmins.users.some((u) => u.id === userId)) {
            res.status(400).json({ error: "Cannot demote or suspend the last active administrator account" });
            return;
          }
        }

        const result = database.moderateUserAccount(userId, {
          status,
          role,
          revokeSessions: Boolean(revokeSessions) || Boolean(reset2FA),
          purgePosts: Boolean(purgePosts),
        });

        if (!result.success) {
          res.status(404).json({ error: "User not found" });
          return;
        }

        let emailVerificationUpdated = false;
        if (typeof emailVerified === "boolean") {
          if (emailVerified) {
            database.verifyUserEmail(userId);
          } else {
            database.setUserEmailVerified(userId, false);
          }
          emailVerificationUpdated = true;
        }

        let twoFactorReset = false;
        if (reset2FA === true) {
          database.disableUser2FA(userId);
          twoFactorReset = true;
          database.createNotification(userId, req.user?.id || userId, "security_alert", null, {
            title: "Two-Factor Authentication Reset by Administrator",
            description: reason || "An instance administrator reset your 2FA configuration for account recovery.",
            skipEmail: true,
          });
          if (targetUser.email_verified === 1) {
            void defaultMailer
              .sendSecurityAlertEmail(targetUser.email, {
                username: targetUser.username,
                eventTitle: "Two-Factor Authentication Reset by Administrator",
                description:
                  reason ||
                  "An instance administrator has reset the two-factor authentication on your account and revoked active sessions.",
                ipAddress: getClientIp(req),
                instanceName: resolveBrandInstanceName(database),
              })
              .catch(() => {
                // Non-blocking: security alert email failure does not affect 2FA reset
              });
          }
        }

        if (status && ["frozen", "suspended", "active"].includes(status)) {
          database.createNotification(userId, req.user?.id || userId, "security_alert", null, {
            title: `Account Status Updated (${status})`,
            moderationAction: status === "active" ? "restore_user" : `status_${status}`,
            reason: reason || `Account status updated to ${status}`,
            canAppeal: status === "frozen" || status === "suspended",
            skipEmail: true,
          });
          if ((status === "frozen" || status === "suspended") && targetUser.email_verified === 1) {
            void defaultMailer
              .sendSecurityAlertEmail(targetUser.email, {
                username: targetUser.username,
                eventTitle: `Account ${status === "frozen" ? "Frozen" : "Suspended"}`,
                description: reason || `Your account status has been set to '${status}' by an instance administrator.`,
                ipAddress: getClientIp(req),
                instanceName: resolveBrandInstanceName(database),
              })
              .catch(() => {
                // Non-blocking: security alert email failure does not affect status update
              });
          }
        }

        const actionsPerformed: string[] = [];
        if (role) actionsPerformed.push(`user_role_${role}`);
        if (status) actionsPerformed.push(`user_status_${status}`);
        if (twoFactorReset) actionsPerformed.push("admin.user.reset_2fa");
        if (emailVerificationUpdated) actionsPerformed.push("admin.user.verify_email");

        const auditAction = role
          ? `user_role_${role}`
          : status
            ? `user_status_${status}`
            : twoFactorReset
              ? "admin.user.reset_2fa"
              : emailVerificationUpdated
                ? "admin.user.verify_email"
                : "user_moderated";

        database.logAudit({
          actorId: req.user?.id || null,
          action: auditAction,
          resourceType: "user",
          resourceId: String(userId),
          ipAddress: getClientIp(req),
          details: {
            actions: actionsPerformed,
            status,
            role,
            ...(emailVerificationUpdated ? { emailVerified } : {}),
            ...(twoFactorReset ? { reset2FA: true } : {}),
            revokeSessions: result.sessionsRevoked,
            purgedPostCount: result.purgedPostCount,
            reason,
          },
        });

        send(200, {
          success: true,
          userId,
          status,
          role,
          emailVerified: typeof emailVerified === "boolean" ? emailVerified : Boolean(targetUser.email_verified),
          twoFactorReset,
          reset2FA: twoFactorReset,
          sessionsRevoked: result.sessionsRevoked,
          purgedPostCount: result.purgedPostCount,
        });
      } catch (err: unknown) {
        logger.error("[AdminUsers] PATCH /admin/users/:id error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to update user account") });
      }
    },
  );

  const MAX_ADMIN_CREDIT_ADJUSTMENT = 100_000;
  const ADMIN_CREDIT_IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;
  const MAX_IDEMPOTENCY_CACHE_ENTRIES = 5_000;
  interface CreditAdjustmentPayload {
    success: boolean;
    userId: number;
    delta: number;
    deltaCredits: number;
    newBalance: number;
    reason: string;
  }
  const adminCreditIdempotencyCache = new Map<string, { expiresAt: number; payload: CreditAdjustmentPayload }>();

  /**
   * POST /api/v1/admin/users/:id/credits
   * Grants or deducts compute credits for a user account and records a ledger transaction
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/users/:id/credits",
      summary: "Adjust compute credits for a user account",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          amount: { type: "number" },
          deltaCredits: { type: "number" },
          reason: { type: "string" },
          idempotencyKey: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Credit adjustment applied",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              userId: { type: "number", required: true },
              delta: { type: "number", required: true },
              deltaCredits: { type: "number", required: true },
              newBalance: { type: "number", required: true },
              reason: { type: "string", required: true },
              idempotentReplay: { type: "boolean" },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const userId = parsePositiveIntId(params.id);
      if (!userId) {
        res.status(400).json({ error: "Invalid user ID" });
        return;
      }

      const amount = Number(body?.amount ?? body?.deltaCredits);
      const reason =
        typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim() : "Admin compute credit adjustment";

      if (!Number.isFinite(amount) || Math.round(Math.abs(amount) * 100) === 0) {
        res.status(400).json({ error: "amount must be a non-zero number (at least 0.01 credits)" });
        return;
      }

      if (Math.abs(amount) > MAX_ADMIN_CREDIT_ADJUSTMENT) {
        res.status(400).json({
          error: `amount must be between -${MAX_ADMIN_CREDIT_ADJUSTMENT} and ${MAX_ADMIN_CREDIT_ADJUSTMENT}`,
        });
        return;
      }

      const roundedAmount = Math.round(amount * 100) / 100;
      const rawIdempotencyKey =
        typeof req.headers["idempotency-key"] === "string"
          ? req.headers["idempotency-key"].trim()
          : typeof body?.idempotencyKey === "string"
            ? body.idempotencyKey.trim()
            : "";
      const cacheKey = rawIdempotencyKey
        ? `${req.user?.id ?? "admin"}:${userId}:${rawIdempotencyKey.slice(0, 256)}`
        : "";

      if (cacheKey) {
        const cached = adminCreditIdempotencyCache.get(cacheKey);
        if (cached && cached.expiresAt > Date.now()) {
          send(200, { ...cached.payload, idempotentReplay: true });
          return;
        }
        if (cached) {
          adminCreditIdempotencyCache.delete(cacheKey);
        }
      }

      try {
        const result = database.adjustUserCreditsForAdmin(userId, roundedAmount, reason);
        if (!result.success) {
          res.status(404).json({ error: "User not found" });
          return;
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "user_credits_adjusted",
          resourceType: "user",
          resourceId: String(userId),
          ipAddress: getClientIp(req),
          details: {
            userId,
            delta: roundedAmount,
            newBalance: result.newBalance,
            reason,
            ...(rawIdempotencyKey ? { idempotencyKey: rawIdempotencyKey.slice(0, 256) } : {}),
          },
        });

        const responsePayload: CreditAdjustmentPayload = {
          success: true,
          userId,
          delta: roundedAmount,
          deltaCredits: roundedAmount,
          newBalance: result.newBalance,
          reason,
        };

        if (cacheKey) {
          if (adminCreditIdempotencyCache.size >= MAX_IDEMPOTENCY_CACHE_ENTRIES) {
            const oldestKey = adminCreditIdempotencyCache.keys().next().value;
            if (oldestKey !== undefined) {
              adminCreditIdempotencyCache.delete(oldestKey);
            }
          }
          adminCreditIdempotencyCache.set(cacheKey, {
            expiresAt: Date.now() + ADMIN_CREDIT_IDEMPOTENCY_TTL_MS,
            payload: responsePayload,
          });
        }

        send(200, responsePayload);
      } catch (err: unknown) {
        logger.error("[AdminUsers] POST /admin/users/:id/credits error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to adjust user credits") });
      }
    },
  );

  /**
   * GET /api/v1/admin/users/:id/forensics
   * Returns a consolidated forensic summary for a user (posts, packages, credit ledger, audit trail, reports)
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/users/:id/forensics",
      summary: "Get consolidated forensic summary for a user",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "User forensic summary",
          schema: {
            type: "object",
            properties: {
              user: {
                type: "object",
                required: true,
                properties: {
                  id: { type: "number", required: true },
                  username: { type: "string", required: true },
                  email: { type: "string", required: true, nullable: true },
                  display_name: { type: "string", required: true, nullable: true },
                  account_type: { type: "string", required: true },
                  status: { type: "string", required: true },
                  credit_balance: { type: "number", required: true },
                  total_spent: { type: "number", required: true },
                  remote_domain: { type: "string", required: true, nullable: true },
                  email_verified: { type: "number", required: true },
                  totp_enabled: { type: "number", required: true },
                  created_at: { type: "string", required: true },
                },
              },
              recentPosts: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    content: { type: "string", required: true },
                    content_warning: { type: "string", required: true, nullable: true },
                    visibility: { type: "string", required: true },
                    created_at: { type: "string", required: true },
                  },
                },
              },
              publishedPackages: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string", required: true },
                    description: { type: "string", required: true, nullable: true },
                    created_at: { type: "string", required: true },
                  },
                },
              },
              recentTransactions: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    amount: { type: "number", required: true },
                    balance_after: { type: "number", required: true },
                    type: { type: "string", required: true },
                    description: { type: "string", required: true, nullable: true },
                    created_at: { type: "string", required: true },
                  },
                },
              },
              recentAuditLogs: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    action: { type: "string", required: true },
                    resource_type: { type: "string", required: true },
                    resource_id: { type: "string", required: true, nullable: true },
                    ip_address: { type: "string", required: true, nullable: true },
                    created_at: { type: "string", required: true },
                  },
                },
              },
              reportsAgainstUser: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    reason: { type: "string", required: true },
                    status: { type: "string", required: true },
                    target_type: { type: "string", required: true, nullable: true },
                    created_at: { type: "string", required: true },
                  },
                },
              },
              warnings: { type: "array", required: true, items: ACCOUNT_WARNING_SCHEMA },
              accountWarnings: { type: "array", required: true, items: ACCOUNT_WARNING_SCHEMA },
              staffNotes: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "number", required: true },
                    target_type: { type: "string", enum: ["user", "domain", "report"] as const, required: true },
                    target_id: { type: "string", required: true },
                    author_id: { type: "number", required: true },
                    content: { type: "string", required: true },
                    created_at: { type: "string", required: true },
                    author_username: { type: "string", nullable: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ params, res, send }) => {
      try {
        const userId = parsePositiveIntId(params.id);
        if (!userId) {
          res.status(400).json({ error: "Invalid user ID" });
          return;
        }
        const forensics = database.getUserForensicsForAdmin(userId);
        if (!forensics) {
          res.status(404).json({ error: "User not found" });
          return;
        }
        send(200, forensics);
      } catch (err: unknown) {
        logger.error("[AdminUsers] GET /admin/users/:id/forensics error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch user forensics") });
      }
    },
  );

  // ── Account Warnings & Graduated Enforcement Strikes ──

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/users/:id/warnings",
      summary: "List account warnings for a user",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Account warnings list",
          schema: {
            type: "object",
            properties: {
              warnings: { type: "array", required: true, items: ACCOUNT_WARNING_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ params, res, send }) => {
      const userId = parsePositiveIntId(params.id);
      if (!userId) {
        res.status(400).json({ error: "Invalid user ID" });
        return;
      }
      send(200, { warnings: database.listAccountWarnings(userId) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/users/:id/warnings",
      summary: "Issue an account warning or enforcement strike to a user",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth, express.json()],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["none", "sensitive", "delete_posts", "freeze", "suspend"] as const },
          text: { type: "string", required: true },
          reportId: { type: "number" },
          ruleIds: { type: "array", items: { type: "number" as "number" | "string" } },
          rule_ids: { type: "array", items: { type: "number" as "number" | "string" } },
        },
      } as const,
      responses: {
        201: {
          description: "Issued account warning",
          schema: {
            type: "object",
            properties: {
              warning: { ...ACCOUNT_WARNING_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const targetUserId = parsePositiveIntId(params.id);
      if (!targetUserId) {
        res.status(400).json({ error: "Invalid user ID" });
        return;
      }
      const { action, text, reportId, ruleIds, rule_ids } = body ?? {};
      if (!text || typeof text !== "string" || !text.trim()) {
        res.status(400).json({ error: "Warning text is required" });
        return;
      }
      const validActions = ["none", "sensitive", "delete_posts", "freeze", "suspend"] as const;
      if (action !== undefined && !validActions.includes(action)) {
        res.status(400).json({ error: "Invalid warning action" });
        return;
      }
      const resolvedAction = action && validActions.includes(action) ? action : "none";
      const dbActionMap: Record<
        (typeof validActions)[number],
        "none" | "mark_statuses_sensitive" | "delete_statuses" | "silence" | "suspend"
      > = {
        none: "none",
        sensitive: "mark_statuses_sensitive",
        delete_posts: "delete_statuses",
        freeze: "silence",
        suspend: "suspend",
      };
      const dbAction = dbActionMap[resolvedAction];
      const rawRuleIds = Array.isArray(ruleIds) ? ruleIds : Array.isArray(rule_ids) ? rule_ids : [];

      try {
        const targetUser = database.getUserById(targetUserId);
        if (!targetUser) {
          res.status(404).json({ error: "Target user not found" });
          return;
        }
        const callerIsAdmin = req.user?.accountType === "admin" || req.user?.role === "admin";
        if (!callerIsAdmin) {
          if (targetUserId === req.user?.id) {
            res.status(403).json({ error: "Moderators cannot issue warnings against themselves" });
            return;
          }
          if (targetUser.account_type === "admin" || targetUser.account_type === "moderator") {
            res.status(403).json({ error: "Moderators cannot issue warnings against administrators or moderators" });
            return;
          }
        }

        const warning = database.createAccountWarning({
          targetUserId,
          actorId: req.user?.id ?? null,
          moderatorId: req.user?.id ?? null,
          action: dbAction,
          text: text.trim(),
          reportId: typeof reportId === "number" ? reportId : null,
          ruleIds: rawRuleIds.map(Number).filter(Number.isFinite),
        });

        if (resolvedAction === "freeze") {
          database.moderateUserAccount(targetUserId, { status: "frozen" });
        } else if (resolvedAction === "suspend") {
          database.moderateUserAccount(targetUserId, { status: "suspended" });
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "account_warning_issued",
          resourceType: "user",
          resourceId: String(targetUserId),
          ipAddress: getClientIp(req),
          details: { warningId: warning.id, action: resolvedAction, dbAction, text: warning.text },
        });

        send(201, { warning });
      } catch (err: unknown) {
        logger.error("[AdminUsers] POST /admin/users/:id/warnings error", { error: err });
        res.status(400).json({ error: publicErrorMessage(err, "Failed to create account warning") });
      }
    },
  );

  /**
   * POST /api/v1/admin/sudo/verify
   * Step-up re-authentication for destructive administrative operations (returns a 15m signed sudoToken).
   * Supports password verification, 2FA TOTP/backup codes, and OIDC/SSO admins without a local password.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/sudo/verify",
      summary: "Verify administrator credentials for step-up sudo mode",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          password: { type: "string" },
          totpCode: { type: "string" },
          code: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Sudo verification token issued",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              verified: { type: "boolean", required: true },
              sudoToken: { type: "string", required: true },
              mfaVerified: { type: "boolean", required: true },
              expiresAt: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      try {
        const clientIp = getClientIp(req);
        const userId = req.user?.id;
        if (!userId) {
          res.status(401).json({ error: "Authenticated administrator session required" });
          return;
        }
        const userRecord = database.getUserById(userId);
        const userEmail = userRecord?.email || req.user?.email || `admin-${userId}`;
        const bypassRateLimit =
          process.env["NODE_ENV"] === "test" && req.headers["x-test-bypass-rate-limit"] === "true";

        if (!bypassRateLimit) {
          const rateCheck = await defaultLoginLimiter.checkAsync(clientIp, userEmail);
          if (!rateCheck.allowed) {
            res.status(429).json({
              error: "Too many failed sudo verification attempts. Please try again in 15 minutes.",
              retryAfterSeconds: Math.ceil(rateCheck.resetInMs / 1000),
            });
            return;
          }
        }

        const password = typeof body?.password === "string" ? body.password : "";
        const totpCode =
          typeof body?.totpCode === "string"
            ? body.totpCode.trim()
            : typeof body?.code === "string"
              ? body.code.trim()
              : "";

        const state2FA = database.getUser2FAState(userId);
        const hasTotp = Boolean(state2FA && state2FA.totp_enabled === 1 && state2FA.totp_secret);
        const hasPassword = Boolean(userRecord?.password_hash && userRecord.password_hash.startsWith("$2"));

        if (!hasPassword && !hasTotp) {
          res.status(403).json({
            error:
              "Local password sudo verification is unavailable for SSO/OIDC-only administrator accounts without a local password.",
            code: "SUDO_SSO_REAUTH_REQUIRED",
          });
          return;
        }

        if (!password && !totpCode) {
          res.status(400).json({ error: "Administrator password or 2FA code is required for sudo verification" });
          return;
        }

        let passwordValid = false;
        if (hasPassword && password) {
          if (Buffer.byteLength(password, "utf8") <= 72) {
            passwordValid = await bcrypt.compare(password, userRecord!.password_hash!);
          }
        }

        let totpValid = false;
        if (hasTotp && totpCode && state2FA?.totp_secret) {
          if (/^\d{6}$/.test(totpCode.replace(/\s+/g, ""))) {
            totpValid = await verifyTotpCodeAsync(state2FA.totp_secret, totpCode, {
              preventReplay: process.env["NODE_ENV"] !== "test",
            });
          } else if (state2FA.backup_codes.length > 0) {
            const backupResult = verifyAndConsumeBackupCode(totpCode, state2FA.backup_codes);
            if (backupResult.valid && backupResult.matchedHash) {
              totpValid = database.consumeBackupCode(userId, backupResult.matchedHash);
            }
          }
        }

        let valid = false;
        if (hasPassword && hasTotp) {
          valid = passwordValid && totpValid;
        } else if (hasPassword) {
          valid = passwordValid;
        } else if (hasTotp) {
          valid = totpValid;
        }

        if (!valid) {
          if (!bypassRateLimit) {
            defaultLoginLimiter.recordFailure(clientIp, userEmail);
          }
          database.logAudit({
            actorId: userId,
            action: "admin.sudo_failed",
            resourceType: "user",
            resourceId: String(userId),
            ipAddress: clientIp,
          });
          const missingRequiredTotp = Boolean(hasTotp && !totpCode);
          res.status(401).json({
            error: missingRequiredTotp
              ? "Two-factor authentication code is required for administrator sudo verification"
              : "Invalid administrator password or 2FA code",
            ...(missingRequiredTotp ? { requires2FA: true } : {}),
          });
          return;
        }

        if (!bypassRateLimit) {
          defaultLoginLimiter.recordSuccess(clientIp, userEmail);
        }

        const expiresAt = new Date(Date.now() + 15 * 60 * 1000).toISOString();
        const sudoToken = jwt.sign(
          {
            id: userId,
            sudo: true,
            scope: "admin_sudo",
            purpose: "admin_sudo",
            mfaVerified: totpValid,
            tokenVersion: userRecord?.token_version ?? 1,
          },
          JWT_SECRET,
          {
            expiresIn: "15m",
            issuer: SESSION_JWT_ISSUER,
            audience: SESSION_JWT_AUDIENCE,
          },
        );

        database.logAudit({
          actorId: userId,
          action: "admin.sudo_verified",
          resourceType: "user",
          resourceId: String(userId),
          ipAddress: clientIp,
          details: { expiresAt, mfaVerified: totpValid },
        });

        send(200, {
          success: true,
          verified: true,
          sudoToken,
          mfaVerified: totpValid,
          expiresAt,
        });
      } catch (err: unknown) {
        logger.error("[AdminUsers] POST /admin/sudo/verify error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to verify sudo credentials") });
      }
    },
  );

  // ── IP Blocks & Canonical Email Blocks ──

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/ip-blocks",
      summary: "List administrative IP/CIDR blocks",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string" },
          offset: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "IP block rules",
          schema: {
            type: "object",
            properties: {
              ipBlocks: { type: "array", required: true, items: IP_BLOCK_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ query, send }) => {
      const allBlocks = database.listIpBlocks();
      const rawLimit = Number(query.limit);
      const rawOffset = Number(query.offset);
      const hasPagination = query.limit !== undefined || query.offset !== undefined;
      const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(500, Math.floor(rawLimit)) : 500;
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
      send(200, { ipBlocks: hasPagination ? allBlocks.slice(offset, offset + limit) : allBlocks.slice(0, 500) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/ip-blocks",
      summary: "Create an IP/CIDR block rule",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json(), verifyAdminSudo],
      body: {
        type: "object",
        properties: {
          ipCidr: { type: "string" },
          ip_cidr: { type: "string" },
          ip: { type: "string" },
          severity: {
            type: "string",
            enum: ["sign_up_requires_approval", "no_sign_up", "sign_up_block", "no_access"] as const,
          },
          comment: { type: "string", nullable: true },
          expiresAt: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        201: {
          description: "Created IP block rule",
          schema: {
            type: "object",
            properties: {
              ipBlock: { ...IP_BLOCK_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const ipCidr = String(body?.ipCidr || body?.ip_cidr || body?.ip || "").trim();
      const rawSeverity = body?.severity || "no_sign_up";
      const severity = (rawSeverity === "sign_up_block" ? "no_sign_up" : rawSeverity) as
        "sign_up_requires_approval" | "no_sign_up" | "no_access";
      if (!["sign_up_requires_approval", "no_sign_up", "no_access"].includes(severity)) {
        res.status(400).json({ error: "Invalid IP block severity" });
        return;
      }
      const comment = typeof body?.comment === "string" ? body.comment.trim() : null;
      const expiresAt = typeof body?.expiresAt === "string" && body.expiresAt.trim() ? body.expiresAt.trim() : null;

      if (!ipCidr || !isValidIpOrCidr(ipCidr)) {
        res.status(400).json({ error: "A valid IP address or CIDR range is required" });
        return;
      }
      if (expiresAt !== null && Number.isNaN(Date.parse(expiresAt))) {
        res.status(400).json({ error: "expiresAt must be a valid ISO-8601 date string" });
        return;
      }
      if (severity === "no_access") {
        const callerIp = getClientIp(req);
        if (
          ipCidr === "*" ||
          ipCidr === "0.0.0.0/0" ||
          ipCidr === "::/0" ||
          (callerIp && isIpInAllowlist(callerIp, [ipCidr]))
        ) {
          res.status(400).json({
            error: "Cannot create a 'no_access' IP block covering all addresses or your current administrator IP",
          });
          return;
        }
      }

      const block = database.createIpBlock(ipCidr, severity, comment, expiresAt, req.user?.id ?? null);
      database.logAudit({
        actorId: req.user?.id || null,
        action: "ip_block_created",
        resourceType: "ip_block",
        resourceId: String(block.id),
        ipAddress: getClientIp(req),
        details: { ipCidr, severity, comment },
      });
      send(201, { ipBlock: block });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/ip-blocks/:id",
      summary: "Delete an IP/CIDR block rule",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, verifyAdminSudo],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "IP block rule deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const blockId = parsePositiveIntId(params.id);
      if (!blockId) {
        res.status(400).json({ error: "Invalid IP block ID" });
        return;
      }
      const deleted = database.deleteIpBlock(blockId);
      if (!deleted) {
        res.status(404).json({ error: "IP block not found" });
        return;
      }
      database.logAudit({
        actorId: req.user?.id || null,
        action: "ip_block_deleted",
        resourceType: "ip_block",
        resourceId: String(blockId),
        ipAddress: getClientIp(req),
      });
      send(200, { success: true });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/email-blocks",
      summary: "List canonical email blocks",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string" },
          offset: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Canonical email block rules",
          schema: {
            type: "object",
            properties: {
              emailBlocks: { type: "array", required: true, items: EMAIL_BLOCK_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ query, send }) => {
      const allBlocks = database.listCanonicalEmailBlocks();
      const rawLimit = Number(query.limit);
      const rawOffset = Number(query.offset);
      const hasPagination = query.limit !== undefined || query.offset !== undefined;
      const limit = Number.isFinite(rawLimit) && rawLimit >= 1 ? Math.min(500, Math.floor(rawLimit)) : 500;
      const offset = Number.isFinite(rawOffset) && rawOffset >= 0 ? Math.floor(rawOffset) : 0;
      send(200, { emailBlocks: hasPagination ? allBlocks.slice(offset, offset + limit) : allBlocks.slice(0, 500) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/email-blocks",
      summary: "Create a canonical email block rule",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          email: { type: "string", required: true },
          reason: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        201: {
          description: "Created canonical email block rule",
          schema: {
            type: "object",
            properties: {
              emailBlock: { ...EMAIL_BLOCK_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const email = String(body?.email || "").trim();
      const reason = typeof body?.reason === "string" ? body.reason.trim() : null;
      const isSha256 = /^[a-fA-F0-9]{64}$/.test(email);
      if (!email || (!email.includes("@") && !isSha256)) {
        res.status(400).json({ error: "Valid email address or 64-character SHA-256 hash is required" });
        return;
      }
      const block = database.createCanonicalEmailBlock(email, reason, req.user?.id ?? null);
      database.logAudit({
        actorId: req.user?.id || null,
        action: "canonical_email_block_created",
        resourceType: "canonical_email_block",
        resourceId: String(block.id),
        ipAddress: getClientIp(req),
        details: { emailHint: block.email_hint, reason },
      });
      send(201, { emailBlock: block });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/email-blocks/:id",
      summary: "Delete a canonical email block rule",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Canonical email block rule deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const blockId = parsePositiveIntId(params.id);
      if (!blockId) {
        res.status(400).json({ error: "Invalid email block ID" });
        return;
      }
      const deleted = database.deleteCanonicalEmailBlock(blockId);
      if (!deleted) {
        res.status(404).json({ error: "Email block not found" });
        return;
      }
      database.logAudit({
        actorId: req.user?.id || null,
        action: "canonical_email_block_deleted",
        resourceType: "canonical_email_block",
        resourceId: String(blockId),
        ipAddress: getClientIp(req),
      });
      send(200, { success: true });
    },
  );

  return router;
}
