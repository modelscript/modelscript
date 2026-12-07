// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { defaultMailer } from "../../services/mailer.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { resolveBrandInstanceName } from "../../util/registration-policy.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { adminAuth, moderatorAuth, staffAuth, type AdminRouteContext } from "./admin-helpers.js";

const INSTANCE_INVITE_SUMMARY_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    code: { type: "string", required: true },
    created_by: { type: "number", required: true, nullable: true },
    createdBy: { type: "number", required: true, nullable: true },
    creator_username: { type: "string", required: true, nullable: true },
    max_uses: { type: "number", required: true },
    maxUses: { type: "number", required: true },
    used_count: { type: "number", required: true },
    usesCount: { type: "number", required: true },
    initial_credits: { type: "number", required: true },
    assigned_role: { type: "string", required: true },
    note: { type: "string", required: true, nullable: true },
    expires_at: { type: "string", required: true, nullable: true },
    expiresAt: { type: "string", required: true, nullable: true },
    revoked_at: { type: "string", required: true, nullable: true },
    revoked: { type: "boolean", required: true },
    created_at: { type: "string", required: true },
    createdAt: { type: "string", required: true },
  },
} as const;

const CREATED_INSTANCE_INVITE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    code: { type: "string", required: true },
    createdBy: { type: "number", required: true, nullable: true },
    maxUses: { type: "number", required: true },
    usedCount: { type: "number", required: true },
    usesCount: { type: "number", required: true },
    initialCredits: { type: "number", required: true },
    assignedRole: { type: "string", required: true },
    note: { type: "string", required: true, nullable: true },
    expiresAt: { type: "string", required: true, nullable: true },
    revoked: { type: "boolean", required: true },
    createdAt: { type: "string", required: true },
  },
} as const;

const WAITLIST_SUBMISSION_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    email: { type: "string", required: true },
    full_name: { type: "string", nullable: true },
    organization: { type: "string", nullable: true },
    discipline: { type: "string", nullable: true },
    portfolio_url: { type: "string", nullable: true },
    statement: { type: "string", nullable: true },
    status: { type: "string", enum: ["pending", "approved", "rejected"] as const, required: true },
    approved_by: { type: "number", nullable: true },
    invite_code_id: { type: "number", nullable: true },
    ip_address: { type: "string", nullable: true },
    rejection_reason: { type: "string", nullable: true },
    created_at: { type: "string" },
    reviewed_at: { type: "string", nullable: true },
  },
} as const;

export function createInvitesAndWaitlistRouter({ database }: AdminRouteContext): Router {
  const router = express.Router();

  // ── Registration Invites ──

  /**
   * GET /api/v1/admin/invites
   * Lists registration invite codes
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/invites",
      summary: "List instance registration invite codes",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth],
      responses: {
        200: {
          description: "Instance invite codes",
          schema: {
            type: "object",
            properties: {
              invites: { type: "array", required: true, items: INSTANCE_INVITE_SUMMARY_SCHEMA },
              count: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ res, send }) => {
      try {
        const invites = database.listInstanceInvites();
        send(200, { invites, count: invites.length });
      } catch (err: unknown) {
        logger.error("[AdminInvites] GET /admin/invites error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list instance invites") });
      }
    },
  );

  /**
   * POST /api/v1/admin/invites
   * Generates a new registration invite code with optional maxUses, initialCredits, assignedRole, expiration, and recipientEmail
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/invites",
      summary: "Create a registration invite code",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [adminAuth, express.json()],
      body: {
        type: "object",
        properties: {
          code: { type: "string" },
          maxUses: { type: "number" },
          initialCredits: { type: "number" },
          assignedRole: { type: "string" },
          note: { type: "string" },
          expiresInDays: { type: "number" },
          recipientEmail: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Created instance invite code",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              invite: { ...CREATED_INSTANCE_INVITE_SCHEMA, required: true },
              emailDispatched: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      try {
        const recipientEmail =
          typeof body?.recipientEmail === "string" && body.recipientEmail.trim()
            ? body.recipientEmail.trim()
            : undefined;
        const invite = database.createInstanceInvite({
          code: typeof body?.code === "string" ? body.code : undefined,
          createdBy: req.user?.id ?? null,
          maxUses: body?.maxUses !== undefined ? Number(body.maxUses) : undefined,
          initialCredits: body?.initialCredits !== undefined ? Number(body.initialCredits) : undefined,
          assignedRole: typeof body?.assignedRole === "string" ? body.assignedRole : undefined,
          note: typeof body?.note === "string" ? body.note : recipientEmail ? `Invited ${recipientEmail}` : undefined,
          expiresInDays: body?.expiresInDays !== undefined ? Number(body.expiresInDays) : undefined,
        });

        if (recipientEmail) {
          void defaultMailer
            .sendInviteEmail(recipientEmail, invite.code, {
              instanceName: resolveBrandInstanceName(database),
              invitedBy: req.user?.username,
            })
            .catch(() => {
              // Non-blocking: invite code remains valid even if outbound email fails
            });
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "instance_invite_created",
          resourceType: "invite",
          resourceId: invite.code,
          ipAddress: getClientIp(req),
          details: { ...invite, ...(recipientEmail ? { recipientEmail } : {}) },
        });

        send(201, { success: true, invite, emailDispatched: Boolean(recipientEmail) });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to create invite code" });
      }
    },
  );

  /**
   * DELETE /api/v1/admin/invites/:id
   * Revokes an existing invite code
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/invites/:id",
      summary: "Revoke a registration invite code",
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
          description: "Invite code revoked",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              id: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      try {
        const id = Number(params.id);
        const revoked = database.revokeInstanceInvite(id);
        if (!revoked) {
          res.status(404).json({ error: "Invite not found or already revoked" });
          return;
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "instance_invite_revoked",
          resourceType: "invite",
          resourceId: String(id),
          ipAddress: getClientIp(req),
        });

        send(200, { success: true, id });
      } catch (err: unknown) {
        logger.error("[AdminInvites] DELETE /admin/invites/:id error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to revoke invite") });
      }
    },
  );

  // ── Waitlist Management ──

  /**
   * GET /api/v1/admin/waitlist
   * Returns paginated waitlist applications filtered by status
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/waitlist",
      summary: "List waitlist submissions",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [staffAuth],
      query: {
        type: "object",
        properties: {
          status: { type: "string" },
          limit: { type: "string" },
          offset: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Paginated waitlist submissions",
          schema: {
            type: "object",
            properties: {
              submissions: { type: "array", required: true, items: WAITLIST_SUBMISSION_SCHEMA },
              count: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const status = typeof query.status === "string" ? query.status : undefined;
        const limit = Math.min(100, Math.max(1, Number(query.limit) || 50));
        const offset = Math.max(0, Number(query.offset) || 0);

        const submissions = database.getWaitlistSubmissions({
          ...(status && (status === "pending" || status === "approved" || status === "rejected") ? { status } : {}),
          limit,
          offset,
        });

        send(200, { submissions, count: submissions.length });
      } catch (err: unknown) {
        logger.error("[AdminInvites] GET /admin/waitlist error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch waitlist") });
      }
    },
  );

  /**
   * POST /api/v1/admin/waitlist/:id/approve
   * Approves a waitlist candidate, generating an invite code and optionally dispatching notification
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/waitlist/:id/approve",
      summary: "Approve a waitlist submission and issue an invite code",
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
          description: "Waitlist submission approved",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              submission: { ...WAITLIST_SUBMISSION_SCHEMA, required: true },
              inviteCode: { type: "string" },
            },
          } as const,
        },
      },
    },
    async ({ req, params, res, send }) => {
      try {
        const id = Number(params.id);
        const result = database.approveWaitlistSubmission(id, req.user?.id || null);
        if (!result.success || !result.submission) {
          res.status(404).json({ error: "Waitlist submission not found" });
          return;
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "waitlist_submission_approved",
          resourceType: "waitlist",
          resourceId: String(id),
          ipAddress: getClientIp(req),
          details: {
            email: result.submission.email,
            inviteCode: result.inviteCode,
          },
        });

        // Attempt to send invite email if mailer is configured
        if (defaultMailer.isConfiguredForLiveDelivery() && result.submission.email && result.inviteCode) {
          try {
            await defaultMailer.sendInviteEmail(result.submission.email, result.inviteCode, {
              instanceName: resolveBrandInstanceName(database),
            });
          } catch {
            // Non-blocking mailer warning
          }
        }

        send(200, {
          success: true,
          submission: result.submission,
          inviteCode: result.inviteCode,
        });
      } catch (err: unknown) {
        logger.error("[AdminInvites] POST /admin/waitlist/:id/approve error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to approve waitlist submission") });
      }
    },
  );

  /**
   * POST /api/v1/admin/waitlist/:id/reject
   * Rejects a waitlist candidate
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/waitlist/:id/reject",
      summary: "Reject a waitlist submission",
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
          reason: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Waitlist submission rejected",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              id: { type: "number", required: true },
              reason: { type: "string" },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      try {
        const id = Number(params.id);
        const reason = typeof body?.reason === "string" && body.reason.trim() ? body.reason.trim() : null;
        const rejected = database.rejectWaitlistSubmission(id, req.user?.id || null, reason);
        if (!rejected) {
          res.status(404).json({ error: "Waitlist submission not found" });
          return;
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "waitlist_submission_rejected",
          resourceType: "waitlist",
          resourceId: String(id),
          ipAddress: getClientIp(req),
          details: reason ? { reason } : undefined,
        });

        send(200, { success: true, id, ...(reason ? { reason } : {}) });
      } catch (err: unknown) {
        logger.error("[AdminInvites] POST /admin/waitlist/:id/reject error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to reject waitlist submission") });
      }
    },
  );

  return router;
}
