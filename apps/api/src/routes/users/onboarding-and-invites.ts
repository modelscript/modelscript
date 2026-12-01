// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { USER_ROW_SCHEMA } from "./user-helpers.js";

const ONBOARDING_STATUS_SCHEMA = {
  type: "object",
  properties: {
    completed: { type: "boolean", required: true },
    persona: { type: "string", required: true, nullable: true },
    invitesRemaining: { type: "number", required: true },
  },
} as const;

const USER_SUGGESTION_SCHEMA = {
  type: "object",
  properties: {
    ...USER_ROW_SCHEMA.properties,
    recommendation_reason: { type: "string", nullable: true },
    mutual_followers_count: { type: "number" },
    shared_topics_count: { type: "number" },
  },
} as const;

const USER_INVITE_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    code: { type: "string", required: true },
    created_by: { type: "number", required: true, nullable: true },
    creator_username: { type: "string", nullable: true },
    max_uses: { type: "number", required: true },
    used_count: { type: "number", required: true },
    initial_credits: { type: "number", required: true },
    assigned_role: { type: "string", required: true },
    note: { type: "string", required: true, nullable: true },
    expires_at: { type: "string", required: true, nullable: true },
    revoked_at: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
    createdBy: { type: "number", nullable: true },
    maxUses: { type: "number" },
    usesCount: { type: "number" },
    uses_count: { type: "number" },
    expiresAt: { type: "string", nullable: true },
    revoked: { type: "boolean" },
    createdAt: { type: "string" },
  },
} as const;

const GENERATED_INVITE_SCHEMA = {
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

const USER_REFERRAL_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    referrer_id: { type: "number", required: true },
    referee_id: { type: "number", required: true },
    invite_id: { type: "number", nullable: true },
    reward_granted: { type: "boolean" as "boolean" | "number", required: true },
    reward_amount: { type: "number", required: true },
    created_at: { type: "string" },
    referrer_username: { type: "string" },
    referee_username: { type: "string" },
  },
} as const;

export function createOnboardingAndInvitesRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  /**
   * GET /api/v1/users/suggestions
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/suggestions",
      summary: "Get suggested users to follow",
      tags: ["users"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          limit: { type: "string", description: "Maximum number of suggested users to return (1-50)." },
        },
      } as const,
      responses: {
        200: {
          description: "List of suggested users",
          schema: {
            type: "object",
            properties: {
              suggestions: { type: "array", required: true, items: USER_SUGGESTION_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, send }) => {
      const limit = Math.min(Math.max(1, Number(query.limit) || 3), 50);
      const currentUserId = req.user?.id;
      const suggestions = database.getUserSuggestions(currentUserId, limit);
      send(200, { suggestions });
    },
  );

  /**
   * GET /api/v1/users/me/topics
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/topics",
      summary: "List authenticated user's topic preferences",
      tags: ["users"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "User topic preferences",
          schema: {
            type: "object",
            properties: {
              topics: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    concept: { type: "string", required: true },
                    is_active: { type: "boolean", required: true },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const userId = req.user!.id;
      const topics = database.getUserTopics(userId);
      send(200, { topics });
    },
  );

  /**
   * PUT /api/v1/users/me/topics
   */
  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/users",
      path: "/me/topics",
      summary: "Update a user topic preference",
      tags: ["users"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          concept: { type: "string", required: true },
          is_active: { type: "boolean", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Topic preference updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const userId = req.user!.id;
      const { concept, is_active } = body ?? {};
      if (!concept || is_active === undefined) {
        res.status(400).json({ error: "Missing concept or is_active" });
        return;
      }
      database.updateUserTopic(userId, concept, is_active);
      send(200, { success: true });
    },
  );

  /**
   * GET /api/v1/users/me/onboarding
   * Returns current user's onboarding completion status and chosen discipline persona
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: ["/me/onboarding", "/onboarding"],
      summary: "Get current user's onboarding status",
      tags: ["users"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Onboarding completion status and persona",
          schema: ONBOARDING_STATUS_SCHEMA,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const status = database.getUserOnboardingStatus(req.user!.id);
        send(200, status);
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch onboarding status") });
      }
    },
  );

  /**
   * POST /api/v1/users/me/onboarding/complete
   * Records completed onboarding and selected engineering persona
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: ["/me/onboarding/complete", "/onboarding/complete"],
      summary: "Complete user onboarding",
      tags: ["users"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          persona: { type: "string", description: "Selected engineering discipline persona." },
        },
      } as const,
      responses: {
        200: {
          description: "Onboarding completed",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              status: { ...ONBOARDING_STATUS_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      try {
        const persona = typeof body?.persona === "string" ? body.persona.trim() : undefined;
        database.completeUserOnboarding(req.user!.id, persona);
        const updated = database.getUserOnboardingStatus(req.user!.id);
        send(200, { success: true, status: updated });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to complete onboarding") });
      }
    },
  );

  /**
   * GET /api/v1/users/me/invites
   * Returns current user's golden tickets, quota remaining, and referral bonuses
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: ["/me/invites", "/invites"],
      summary: "Get current user's invites and referrals",
      tags: ["users"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "User invites, remaining quota, and referrals",
          schema: {
            type: "object",
            properties: {
              invitesEnabled: { type: "boolean", required: true },
              invitesRemaining: { type: "number", required: true },
              invites: { type: "array", required: true, items: USER_INVITE_ITEM_SCHEMA },
              referrals: { type: "array", required: true, items: USER_REFERRAL_ITEM_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, res, send }) => {
      try {
        const settings = database.getInstanceSettings();
        const status = database.getUserOnboardingStatus(req.user!.id);
        const invites = database.getUserInvites(req.user!.id);
        const referrals = database.getUserReferrals(req.user!.id);
        send(200, {
          invitesEnabled: settings.userInvitesEnabled,
          invitesRemaining: status.invitesRemaining,
          invites,
          referrals,
        });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch user invites") });
      }
    },
  );

  /**
   * POST /api/v1/users/me/invites/generate
   * Generates a new Golden Ticket / single-use invite code decremented from user quota
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: ["/me/invites/generate", "/invites/generate"],
      summary: "Generate a golden ticket invite code",
      tags: ["users"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      body: {
        type: "object",
        properties: {
          note: { type: "string", description: "Optional note attached to the invite code." },
          initialCredits: { type: "number", description: "Optional initial credits (admin only)." },
        },
      } as const,
      responses: {
        201: {
          description: "Golden ticket invite generated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              invite: { ...GENERATED_INVITE_SCHEMA, required: true },
              invitesRemaining: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      try {
        const settings = database.getInstanceSettings();
        if (!settings.userInvitesEnabled) {
          res.status(403).json({ error: "User invitation generation is disabled on this instance" });
          return;
        }

        const note = typeof body?.note === "string" ? body.note.trim() : undefined;
        let initialCredits = 100;
        if (typeof body?.initialCredits === "number" && body.initialCredits > 0) {
          if (req.user?.accountType !== "admin") {
            res.status(403).json({ error: "Only administrators can configure custom initial credits on invite codes" });
            return;
          }
          initialCredits = Math.min(500, body.initialCredits);
        }

        const invite = database.generateUserGoldenTicket(req.user!.id, note, initialCredits);
        const status = database.getUserOnboardingStatus(req.user!.id);

        send(201, {
          success: true,
          invite,
          invitesRemaining: status.invitesRemaining,
        });
      } catch (err: unknown) {
        res.status(400).json({ error: err instanceof Error ? err.message : "Failed to generate invite" });
      }
    },
  );

  return router;
}
