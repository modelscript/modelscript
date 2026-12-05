// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Request, type Response, type Router } from "express";

import type { LibraryDatabase } from "../../database.js";
import { requireAuth } from "../../middleware/auth-middleware.js";
import { socialEngageLimiter, socialWriteLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import type { FederationWorker } from "../../services/federation-worker.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { requireVerifiedEmailForSocialWrite } from "../social/social-helpers.js";
import { USERNAME_PARAM_SCHEMA } from "./user-helpers.js";

const FOLLOWER_ID_PARAM_SCHEMA = {
  type: "object",
  properties: {
    followerId: { type: "string", required: true, description: "Follower user ID." },
  },
} as const;

const FOLLOW_REQUEST_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    follower_id: { type: "number", required: true },
    username: { type: "string", required: true },
    display_name: { type: "string", required: true, nullable: true },
    avatar_url: { type: "string", required: true, nullable: true },
    bio: { type: "string", required: true, nullable: true },
    actor_url: { type: "string", required: true, nullable: true },
    inbox_url: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
  },
} as const;

const SAFETY_USER_ID_QUERY_SCHEMA = {
  type: "object",
  properties: {
    userId: { type: "string", description: "Optional explicit target user ID." },
  },
} as const;

const SAFETY_USER_ID_BODY_SCHEMA = {
  type: "object",
  properties: {
    userId: { type: "number" as "number" | "string", description: "Optional explicit target user ID." },
  },
} as const;

const BLOCK_STATE_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    success: { type: "boolean", required: true },
    blocked: { type: "boolean", required: true },
  },
} as const;

const MUTE_STATE_RESPONSE_SCHEMA = {
  type: "object",
  properties: {
    success: { type: "boolean", required: true },
    muted: { type: "boolean", required: true },
  },
} as const;

export function createRelationshipsRouter(database: LibraryDatabase, worker?: FederationWorker): Router {
  const router = createRouter();
  const requireVerifiedEmail = requireVerifiedEmailForSocialWrite(database);

  /**
   * GET /api/v1/users/me/follow-requests
   * Lists pending follow requests for a locked account.
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/users",
      path: "/me/follow-requests",
      summary: "List pending follow requests",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      responses: {
        200: {
          description: "Pending follow requests",
          schema: {
            type: "object",
            properties: {
              requests: { type: "array", required: true, items: FOLLOW_REQUEST_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, send }) => {
      const requests = database.getPendingFollowRequests(req.user!.id);
      send(200, { requests });
    },
  );

  /**
   * POST /api/v1/users/me/follow-requests/:followerId/accept
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/follow-requests/:followerId/accept",
      summary: "Accept a pending follow request",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      params: FOLLOWER_ID_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Follow request accepted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              state: { type: "string", enum: ["accepted"] as const, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, send }) => {
      const userId = req.user!.id;
      const followerId = Number(params.followerId);
      const accepted = database.acceptFollowRequest(userId, followerId);
      if (!accepted) {
        res.status(404).json({ error: "Follow request not found" });
        return;
      }

      database.createNotification(followerId, userId, "follow");

      // If follower is remote, enqueue ActivityPub Accept(Follow)
      const targetFed = database.getUserFederationInfo(userId);
      const followerFed = database.getUserFederationInfo(followerId);
      if (targetFed?.actor_url && followerFed?.remote_domain && followerFed?.inbox_url && followerFed?.actor_url) {
        const acceptActivity = {
          "@context": "https://www.w3.org/ns/activitystreams",
          id: `${targetFed.actor_url}#accept-follow-${followerId}-${Date.now()}`,
          type: "Accept",
          actor: targetFed.actor_url,
          object: {
            type: "Follow",
            actor: followerFed.actor_url,
            object: targetFed.actor_url,
          },
        };
        database.enqueueFederationDelivery(
          "Accept",
          acceptActivity.id,
          acceptActivity,
          followerFed.inbox_url,
          followerFed.remote_domain,
        );
      }

      send(200, { success: true, state: "accepted" });
    },
  );

  /**
   * POST /api/v1/users/me/follow-requests/:followerId/reject
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/me/follow-requests/:followerId/reject",
      summary: "Reject a pending follow request",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      params: FOLLOWER_ID_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Follow request rejected",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              state: { type: "string", enum: ["rejected"] as const, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, send }) => {
      const userId = req.user!.id;
      const followerId = Number(params.followerId);
      const rejected = database.rejectFollowRequest(userId, followerId);
      if (!rejected) {
        res.status(404).json({ error: "Follow request not found" });
        return;
      }

      const targetFed = database.getUserFederationInfo(userId);
      const followerFed = database.getUserFederationInfo(followerId);
      if (targetFed?.actor_url && followerFed?.remote_domain && followerFed?.inbox_url && followerFed?.actor_url) {
        const rejectActivity = {
          "@context": "https://www.w3.org/ns/activitystreams",
          id: `${targetFed.actor_url}#reject-follow-${followerId}-${Date.now()}`,
          type: "Reject",
          actor: targetFed.actor_url,
          object: {
            type: "Follow",
            actor: followerFed.actor_url,
            object: targetFed.actor_url,
          },
        };
        database.enqueueFederationDelivery(
          "Reject",
          rejectActivity.id,
          rejectActivity,
          followerFed.inbox_url,
          followerFed.remote_domain,
        );
      }

      send(200, { success: true, state: "rejected" });
    },
  );

  /**
   * POST /api/v1/users/:username/follow
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/:username/follow",
      summary: "Follow a user",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialWriteLimiter, requireVerifiedEmail],
      params: USERNAME_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Follow created or pending",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              state: { type: "string", enum: ["pending", "accepted"] as const, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, send }) => {
      const followerId = req.user!.id;
      const username = params.username;

      const targetUser = database.getUserByUsername(username);
      if (!targetUser) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      if (followerId === targetUser.id) {
        res.status(400).json({ error: "Cannot follow yourself" });
        return;
      }

      if (database.isUserBlocked(followerId, targetUser.id) || database.isUserBlocked(targetUser.id, followerId)) {
        res.status(403).json({ error: "Cannot follow this user due to a block relationship" });
        return;
      }

      const fullTarget = database.getUserFederationInfo(targetUser.id);
      const isRemote = Boolean(fullTarget?.remote_domain);
      const isLockedLocal = !isRemote && Boolean(fullTarget?.locked);
      const followState = isRemote || isLockedLocal ? "pending" : "accepted";

      database.followUser(followerId, targetUser.id, followState);
      const notifType = isLockedLocal ? "follow_request" : "follow";
      if (!database.social.hasUnreadNotification(targetUser.id, followerId, notifType)) {
        database.createNotification(targetUser.id, followerId, notifType);
      }

      if (isRemote && fullTarget?.actor_url) {
        const fullFollower = database.getUserFederationInfo(followerId);
        if (fullFollower?.actor_url) {
          const followActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: `${fullFollower.actor_url}#follow-${Date.now()}`,
            type: "Follow",
            actor: fullFollower.actor_url,
            object: fullTarget.actor_url,
          };

          const targetInbox = fullTarget.inbox_url || `${fullTarget.actor_url}/inbox`;
          database.enqueueFederationDelivery(
            "Follow",
            followActivity.id,
            followActivity,
            targetInbox,
            fullTarget.remote_domain!,
          );
          if (worker && process.env["NODE_ENV"] !== "test") {
            void worker.processQueue();
          }
        }
      }

      send(200, { success: true, state: followState });
    },
  );

  /**
   * DELETE /api/v1/users/:username/follow
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/users",
      path: "/:username/follow",
      summary: "Unfollow a user",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialWriteLimiter],
      params: USERNAME_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Unfollowed user",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, send }) => {
      const followerId = req.user!.id;
      const username = params.username;

      const targetUser = database.getUserByUsername(username);
      if (!targetUser) {
        res.status(404).json({ error: "User not found" });
        return;
      }

      const fullTarget = database.getUserFederationInfo(targetUser.id);
      const isRemote = Boolean(fullTarget?.remote_domain);

      database.unfollowUser(followerId, targetUser.id);

      if (isRemote && fullTarget?.actor_url) {
        const fullFollower = database.getUserFederationInfo(followerId);
        if (fullFollower?.actor_url) {
          const undoActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: `${fullFollower.actor_url}#undo-follow-${Date.now()}`,
            type: "Undo",
            actor: fullFollower.actor_url,
            object: {
              id: `${fullFollower.actor_url}#follow-${targetUser.id}`,
              type: "Follow",
              actor: fullFollower.actor_url,
              object: fullTarget.actor_url,
            },
          };

          const targetInbox = fullTarget.inbox_url || `${fullTarget.actor_url}/inbox`;
          database.enqueueFederationDelivery(
            "Undo",
            undoActivity.id,
            undoActivity,
            targetInbox,
            fullTarget.remote_domain!,
          );
          if (worker && process.env["NODE_ENV"] !== "test") {
            void worker.processQueue();
          }
        }
      }

      send(200, { success: true });
    },
  );

  /**
   * POST /api/v1/users/:username/block
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/:username/block",
      summary: "Block a user",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      params: USERNAME_PARAM_SCHEMA,
      responses: {
        200: {
          description: "User blocked",
          schema: BLOCK_STATE_RESPONSE_SCHEMA,
        },
      },
    },
    ({ req, res, params, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({ error: "Server-side user blocks are disabled in Public-Database Mode." });
        return;
      }
      const blockerId = req.user!.id;
      const targetUser = database.getUserByUsername(params.username);
      if (!targetUser) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      if (blockerId === targetUser.id) {
        res.status(400).json({ error: "Cannot block yourself" });
        return;
      }
      database.blockUser(blockerId, targetUser.id);

      const fullTarget = database.getUserFederationInfo(targetUser.id);
      const fullBlocker = database.getUserFederationInfo(blockerId);
      if (fullTarget?.remote_domain && fullTarget?.actor_url && fullBlocker?.actor_url) {
        const blockActivity = {
          "@context": "https://www.w3.org/ns/activitystreams",
          id: `${fullBlocker.actor_url}#block-${targetUser.id}-${Date.now()}`,
          type: "Block",
          actor: fullBlocker.actor_url,
          object: fullTarget.actor_url,
        };
        const targetInbox = fullTarget.inbox_url || `${fullTarget.actor_url}/inbox`;
        database.enqueueFederationDelivery(
          "Block",
          blockActivity.id,
          blockActivity,
          targetInbox,
          fullTarget.remote_domain,
        );
      }

      send(200, { success: true, blocked: true });
    },
  );

  const resolveTargetUserForSafetyAction = (req: Request) => {
    const rawUserId = req.query["userId"] ?? req.body?.userId;
    if (rawUserId !== undefined && rawUserId !== null && String(rawUserId).trim() !== "") {
      const parsedId = Number(rawUserId);
      if (Number.isInteger(parsedId) && parsedId > 0) {
        return database.getUserById(parsedId);
      }
      return undefined;
    }

    const rawParam = String(req.params["username"] || "").trim();
    if (!rawParam) return undefined;
    const clean = rawParam.replace(/^@/, "");
    if (clean.includes("@")) {
      const direct = database.getUserByUsername(clean);
      if (direct) return direct;
      const atIdx = clean.lastIndexOf("@");
      const uname = clean.slice(0, atIdx);
      const domain = clean.slice(atIdx + 1);
      if (uname && domain) {
        const remoteUserId = database.users.findRemoteUserId(uname, domain);
        if (remoteUserId !== undefined) {
          return database.getUserById(remoteUserId);
        }
      }
      return undefined;
    }

    return database.getUserByUsername(rawParam);
  };

  /**
   * DELETE /api/v1/users/:username/block
   * POST /api/v1/users/:username/unblock
   */
  const handleUnblockUser = (
    req: Request,
    res: Response,
    send: (status: 200, payload: { success: boolean; blocked: boolean }) => void,
  ) => {
    const blockerId = req.user!.id;
    const targetUser = resolveTargetUserForSafetyAction(req);
    if (!targetUser) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    database.unblockUser(blockerId, targetUser.id);

    const fullTarget = database.getUserFederationInfo(targetUser.id);
    const fullBlocker = database.getUserFederationInfo(blockerId);
    if (fullTarget?.remote_domain && fullTarget?.actor_url && fullBlocker?.actor_url) {
      const undoBlockActivity = {
        "@context": "https://www.w3.org/ns/activitystreams",
        id: `${fullBlocker.actor_url}#undo-block-${targetUser.id}-${Date.now()}`,
        type: "Undo",
        actor: fullBlocker.actor_url,
        object: {
          id: `${fullBlocker.actor_url}#block-${targetUser.id}`,
          type: "Block",
          actor: fullBlocker.actor_url,
          object: fullTarget.actor_url,
        },
      };
      const targetInbox = fullTarget.inbox_url || `${fullTarget.actor_url}/inbox`;
      database.enqueueFederationDelivery(
        "Undo",
        undoBlockActivity.id,
        undoBlockActivity,
        targetInbox,
        fullTarget.remote_domain,
      );
    }

    send(200, { success: true, blocked: false });
  };

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/users",
      path: "/:username/block",
      summary: "Unblock a user",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: USERNAME_PARAM_SCHEMA,
      query: SAFETY_USER_ID_QUERY_SCHEMA,
      responses: {
        200: { description: "User unblocked", schema: BLOCK_STATE_RESPONSE_SCHEMA },
      },
    },
    ({ req, res, send }) => handleUnblockUser(req, res, send),
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/:username/unblock",
      summary: "Unblock a user",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: USERNAME_PARAM_SCHEMA,
      query: SAFETY_USER_ID_QUERY_SCHEMA,
      body: SAFETY_USER_ID_BODY_SCHEMA,
      responses: {
        200: { description: "User unblocked", schema: BLOCK_STATE_RESPONSE_SCHEMA },
      },
    },
    ({ req, res, send }) => handleUnblockUser(req, res, send),
  );

  /**
   * POST /api/v1/users/:username/mute
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/:username/mute",
      summary: "Toggle mute status for a user",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialEngageLimiter],
      params: USERNAME_PARAM_SCHEMA,
      responses: {
        200: {
          description: "Mute status updated",
          schema: MUTE_STATE_RESPONSE_SCHEMA,
        },
      },
    },
    ({ req, res, params, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({ error: "Server-side user mutes are disabled in Public-Database Mode." });
        return;
      }
      const muterId = req.user!.id;
      const targetUser = database.getUserByUsername(params.username);
      if (!targetUser) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      if (muterId === targetUser.id) {
        res.status(400).json({ error: "Cannot mute yourself" });
        return;
      }
      const isMuted = database.isUserMuted(muterId, targetUser.id);
      if (isMuted) {
        database.unmuteUser(muterId, targetUser.id);
        send(200, { success: true, muted: false });
      } else {
        database.muteUser(muterId, targetUser.id);
        send(200, { success: true, muted: true });
      }
    },
  );

  /**
   * DELETE /api/v1/users/:username/mute
   * POST /api/v1/users/:username/unmute
   */
  const handleUnmuteUser = (
    req: Request,
    res: Response,
    send: (status: 200, payload: { success: boolean; muted: boolean }) => void,
  ) => {
    const muterId = req.user!.id;
    const targetUser = resolveTargetUserForSafetyAction(req);
    if (!targetUser) {
      res.status(404).json({ error: "User not found" });
      return;
    }
    database.unmuteUser(muterId, targetUser.id);
    send(200, { success: true, muted: false });
  };

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1/users",
      path: "/:username/mute",
      summary: "Unmute a user",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: USERNAME_PARAM_SCHEMA,
      query: SAFETY_USER_ID_QUERY_SCHEMA,
      responses: {
        200: { description: "User unmuted", schema: MUTE_STATE_RESPONSE_SCHEMA },
      },
    },
    ({ req, res, send }) => handleUnmuteUser(req, res, send),
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/:username/unmute",
      summary: "Unmute a user",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: USERNAME_PARAM_SCHEMA,
      query: SAFETY_USER_ID_QUERY_SCHEMA,
      body: SAFETY_USER_ID_BODY_SCHEMA,
      responses: {
        200: { description: "User unmuted", schema: MUTE_STATE_RESPONSE_SCHEMA },
      },
    },
    ({ req, res, send }) => handleUnmuteUser(req, res, send),
  );

  /**
   * POST /api/v1/users/:username/report
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/users",
      path: "/:username/report",
      summary: "Report a user account for moderation",
      tags: ["users", "relationships"],
      security: AUTH_SECURITY,
      middleware: [requireAuth, socialWriteLimiter, requireVerifiedEmail],
      params: USERNAME_PARAM_SCHEMA,
      body: {
        type: "object",
        properties: {
          reason: { type: "string", required: true },
          details: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Report created",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              reportId: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, params, body, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({ error: "In-database user reports are disabled in Public-Database Mode." });
        return;
      }
      const reporterId = req.user!.id;
      const targetUser = database.getUserByUsername(params.username);
      if (!targetUser) {
        res.status(404).json({ error: "User not found" });
        return;
      }
      const { reason, details } = body ?? {};
      if (!reason || typeof reason !== "string") {
        res.status(400).json({ error: "Report reason is required" });
        return;
      }
      const report = database.createContentReport(reporterId, {
        targetUserId: targetUser.id,
        reason,
        details,
      });
      database.logAudit({
        actorId: reporterId,
        action: "user_reported",
        resourceType: "user",
        resourceId: String(targetUser.id),
        ipAddress: (req.headers["x-forwarded-for"] as string) || req.ip,
        details: { reason, details, targetUsername: targetUser.username, reportId: report.id },
      });
      send(201, { success: true, reportId: report.id });
    },
  );

  return router;
}
