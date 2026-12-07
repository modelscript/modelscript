// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { FederationWorker } from "../../services/federation-worker.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { isFederationDisabled } from "../../util/tier-presets.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { moderatorAuth, staffAuth, type AdminRouteContext } from "./admin-helpers.js";

const CONTENT_REPORT_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    reporter_id: { type: "number", required: true },
    post_id: { type: "number" as "number" | "string", required: true, nullable: true },
    target_user_id: { type: "number", required: true, nullable: true },
    target_type: { type: "string" },
    target_resource_id: { type: "string", nullable: true },
    reason: { type: "string", required: true },
    details: { type: "string", required: true, nullable: true },
    status: { type: "string", required: true },
    resolution_notes: { type: "string", required: true, nullable: true },
    action_taken: { type: "string", nullable: true },
    content_snapshot: { type: "string", nullable: true },
    rule_ids: { type: "array" as "array" | "string", items: { type: "number" } },
    category: { type: "string" },
    created_at: { type: "string", required: true },
    resolved_at: { type: "string", required: true, nullable: true },
    reporter_username: { type: "string", nullable: true },
    post_content: { type: "string", nullable: true },
    post_author_id: { type: "number", nullable: true },
    author_username: { type: "string", nullable: true },
    target_username: { type: "string", nullable: true },
    author_domain: { type: "string", nullable: true },
    target_report_count: { type: "number" },
    author_prior_violations: { type: "number" },
  },
} as const;

const STAFF_NOTE_SCHEMA = {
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
} as const;

const CONTENT_FILTER_CONTEXT_ENUM = ["home", "notifications", "public", "thread", "account"] as const;

const CONTENT_FILTER_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    user_id: { type: "number", nullable: true },
    title: { type: "string", required: true },
    context: { type: "array", required: true, items: { type: "string", enum: CONTENT_FILTER_CONTEXT_ENUM } },
    contexts: { type: "array", items: { type: "string", enum: CONTENT_FILTER_CONTEXT_ENUM } },
    filter_action: { type: "string", enum: ["warn", "hide", "drop"] as const, required: true },
    keywords: {
      type: "array",
      required: true,
      items: {
        type: "object",
        properties: {
          keyword: { type: "string", required: true },
          whole_word: { type: "boolean" },
        },
      },
    },
    expires_at: { type: "string", nullable: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
  },
} as const;

const TRENDING_TOPIC_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    concept: { type: "string", required: true },
    location: { type: "string", nullable: true },
    display_name: { type: "string", required: true },
    current_score: { type: "number", required: true },
    last_updated_at: { type: "string", required: true },
    post_count: { type: "number" },
  },
} as const;

export function createModerationRouter({ database, worker }: AdminRouteContext): Router {
  const router = express.Router();

  // ── Moderation Queue ──

  /**
   * GET /api/v1/admin/moderation/queue
   * Retrieves reported posts and targets pending review
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/moderation/queue",
      summary: "Get the administrative moderation report queue",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth],
      query: {
        type: "object",
        properties: {
          status: { type: "string" },
          targetType: { type: "string" },
          q: { type: "string" },
          search: { type: "string" },
          limit: { type: "string" },
          offset: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Paginated moderation queue",
          schema: {
            type: "object",
            properties: {
              reports: { type: "array", required: true, items: CONTENT_REPORT_SCHEMA },
              count: { type: "number", required: true },
              total: { type: "number", required: true },
              limit: { type: "number", required: true },
              offset: { type: "number", required: true },
              pendingCount: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const status = typeof query.status === "string" ? query.status : undefined;
        const targetType = typeof query.targetType === "string" ? query.targetType : undefined;
        const search =
          (typeof query.q === "string" ? query.q : undefined) ||
          (typeof query.search === "string" ? query.search : undefined);
        const limit = Math.min(100, Math.max(1, parseInt(query.limit ?? "", 10) || 50));
        const offset = Math.max(0, parseInt(query.offset ?? "", 10) || 0);

        const reports = database.getModerationQueue(status, limit, offset, targetType, search);
        const total = database.getModerationQueueCount(status, targetType, search);
        const counts = database.getAdminPendingCounts();
        send(200, {
          reports,
          count: reports.length,
          total,
          limit,
          offset,
          pendingCount: counts.pendingReports,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/moderation/queue error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to fetch moderation queue") });
      }
    },
  );

  /**
   * POST /api/v1/admin/moderation/reports/:id/resolve
   * Resolves a report and optionally applies actions (delete post, silence post, mark sensitive, quarantine resource, silence/suspend domain, freeze/suspend/restore user, forward ActivityPub Flag)
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/moderation/reports/:id/resolve",
      summary: "Resolve or dismiss a moderation report and execute optional enforcement actions",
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
          status: { type: "string", enum: ["resolved", "dismissed"] as const, required: true },
          resolutionNotes: { type: "string" },
          action: { type: "string" },
          domain: { type: "string" },
          resolveAllForTarget: { type: "boolean" },
          contentWarning: { type: "string" },
          forwardFederatedFlag: { type: "boolean" },
        },
      } as const,
      responses: {
        200: {
          description: "Moderation report resolved",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              reportId: { type: "number", required: true },
              status: { type: "string", enum: ["resolved", "dismissed"] as const, required: true },
              actionExecuted: { type: "string", required: true },
              tombstoneActivity: {
                type: "object",
                nullable: true,
                required: true,
                properties: {},
                additionalProperties: true,
              },
              federatedFlagQueued: { type: "boolean", required: true },
              flagActivity: {
                type: "object",
                nullable: true,
                required: true,
                properties: {},
                additionalProperties: true,
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const reportId = Number(params.id);
      const {
        status,
        resolutionNotes,
        action,
        domain: explicitDomain,
        resolveAllForTarget,
        contentWarning,
        forwardFederatedFlag,
      } = body ?? {};

      if (status !== "resolved" && status !== "dismissed") {
        res.status(400).json({ error: "Status must be 'resolved' or 'dismissed'" });
        return;
      }

      try {
        const report = database.getContentReport(reportId);
        if (!report) {
          res.status(404).json({ error: "Report not found" });
          return;
        }

        let tombstoneActivity: Record<string, unknown> | null = null;
        let flagActivity: Record<string, unknown> | null = null;
        let federatedFlagQueued = false;
        const targetUserId = report.post_author_id ?? report.target_user_id ?? null;
        const preDeletePost = report.post_id ? database.getPost(report.post_id) : null;

        // Execute moderation action if specified
        if (action === "delete_post" && report.post_id) {
          const deleteResult = database.deletePost(report.post_id);
          if (deleteResult.apId) {
            tombstoneActivity = {
              "@context": "https://www.w3.org/ns/activitystreams",
              id: `${deleteResult.apId}#delete`,
              type: "Delete",
              actor: `${process.env["PUBLIC_URL"] || "https://modelscript.net"}/actor`,
              to: ["https://www.w3.org/ns/activitystreams#Public"],
              object: deleteResult.apId,
            };
            if (deleteResult.authorId) {
              const fedWorker = worker || new FederationWorker(database);
              fedWorker.enqueueActivityBroadcast(tombstoneActivity, deleteResult.authorId);
            }
          }
        } else if (action === "quarantine_resource") {
          const resType = report.target_type || (report.post_id ? "post" : "package");
          const resId = report.target_resource_id || (report.post_id ? String(report.post_id) : `report-${reportId}`);
          database.quarantineResource({
            resourceType: resType,
            resourceId: resId,
            reason: resolutionNotes || report.reason,
            quarantinedBy: req.user?.id ?? null,
          });
        } else if (action === "silence_post" && report.post_id) {
          database.silencePost(report.post_id, true);
        } else if (action === "mark_sensitive" && report.post_id) {
          database.markPostSensitive(
            report.post_id,
            true,
            (typeof contentWarning === "string" && contentWarning.trim()) || resolutionNotes || report.reason,
          );
        } else if (action === "silence_domain" || action === "suspend_domain") {
          const targetTier = action === "suspend_domain" ? "suspend" : "silence";
          const inferredDomain =
            (typeof explicitDomain === "string" && explicitDomain.trim()) ||
            report.author_domain ||
            (report.author_username && report.author_username.includes("@")
              ? report.author_username.split("@").pop()
              : undefined);
          if (inferredDomain) {
            database.setDomainTier(
              inferredDomain,
              targetTier,
              resolutionNotes || `Report #${reportId}: ${report.reason}`,
            );
            database.logAudit({
              actorId: req.user?.id || null,
              action: `federation_tier_${targetTier}`,
              resourceType: "domain",
              resourceId: inferredDomain.toLowerCase(),
              ipAddress: getClientIp(req),
              details: { domain: inferredDomain, tier: targetTier, reportId, reason: resolutionNotes },
            });
          }
        } else if ((action === "freeze_user" || action === "suspend_user") && targetUserId) {
          const targetUser = database.getUserById(targetUserId);
          const callerIsAdmin = req.user?.accountType === "admin" || req.user?.role === "admin";
          if (
            targetUser &&
            (targetUser.account_type === "admin" || targetUser.account_type === "moderator") &&
            !callerIsAdmin
          ) {
            res.status(403).json({
              error: "Moderators cannot freeze or suspend administrator or moderator accounts.",
            });
            return;
          }
          const newStatus = action === "suspend_user" ? "suspended" : "frozen";
          database.moderateUserAccount(targetUserId, {
            status: newStatus,
            revokeSessions: true,
          });
          database.logAudit({
            actorId: req.user?.id || null,
            action: `user_${newStatus}`,
            resourceType: "user",
            resourceId: String(targetUserId),
            ipAddress: getClientIp(req),
            details: { userId: targetUserId, status: newStatus, reportId, reason: resolutionNotes },
          });
        } else if (action === "restore_user" && targetUserId) {
          database.moderateUserAccount(targetUserId, {
            status: "active",
            revokeSessions: false,
          });
          database.logAudit({
            actorId: req.user?.id || null,
            action: "user_restored_appeal",
            resourceType: "user",
            resourceId: String(targetUserId),
            ipAddress: getClientIp(req),
            details: { userId: targetUserId, status: "active", reportId, reason: resolutionNotes },
          });
        }

        // Send automated security_alert notification to affected user when enforcement or restoration occurs
        if (
          targetUserId &&
          action &&
          ["delete_post", "silence_post", "mark_sensitive", "freeze_user", "suspend_user", "restore_user"].includes(
            action,
          )
        ) {
          database.createNotification(
            targetUserId,
            req.user?.id || targetUserId,
            "security_alert",
            action === "delete_post" ? null : (report.post_id ?? null),
            {
              moderationAction: action,
              reportId,
              reason: resolutionNotes || report.reason,
              canAppeal: action !== "restore_user",
            },
          );
        }

        // Outbound ActivityPub Flag forwarding to remote server inbox
        if (forwardFederatedFlag && !isFederationDisabled(database.getInstanceSettings())) {
          const fedInfo = targetUserId ? database.getUserFederationInfo(targetUserId) : undefined;
          const remoteDomain =
            (typeof explicitDomain === "string" && explicitDomain.trim()) ||
            fedInfo?.remote_domain ||
            report.author_domain ||
            (report.author_username && report.author_username.includes("@")
              ? report.author_username.split("@").pop()
              : undefined);

          if (remoteDomain) {
            const baseUrl = process.env["PUBLIC_URL"] || "https://modelscript.net";
            const flagId = `${baseUrl}/flags/${reportId}-${Date.now()}`;
            const targetInbox = fedInfo?.inbox_url || `https://${remoteDomain}/inbox`;
            const targetObjects: string[] = [];

            if (fedInfo?.actor_url) {
              targetObjects.push(fedInfo.actor_url);
            } else if (report.author_username) {
              const handle = report.author_username.split("@")[0] || "actor";
              targetObjects.push(`https://${remoteDomain}/users/${handle}`);
            } else {
              targetObjects.push(`https://${remoteDomain}/actor`);
            }

            if (preDeletePost?.ap_id) {
              targetObjects.push(preDeletePost.ap_id);
            }

            flagActivity = {
              "@context": "https://www.w3.org/ns/activitystreams",
              id: flagId,
              type: "Flag",
              actor: `${baseUrl}/actor`,
              object: targetObjects.length === 1 ? targetObjects[0] : targetObjects,
              content: resolutionNotes || `${report.reason}${report.details ? `: ${report.details}` : ""}`,
            };

            database.enqueueFederationDelivery("Flag", flagId, flagActivity, targetInbox, remoteDomain);
            federatedFlagQueued = true;

            database.logAudit({
              actorId: req.user?.id || null,
              action: "federated_flag_forwarded",
              resourceType: "domain",
              resourceId: remoteDomain.toLowerCase(),
              ipAddress: getClientIp(req),
              details: { reportId, remoteDomain, targetInbox, flagId },
            });
          }
        }

        database.resolveContentReport(
          reportId,
          status,
          resolutionNotes,
          action || "none",
          Boolean(resolveAllForTarget),
        );

        database.logAudit({
          actorId: req.user?.id || null,
          action: `report_${status}`,
          resourceType: "content_report",
          resourceId: String(reportId),
          ipAddress: getClientIp(req),
          details: {
            status,
            resolutionNotes,
            action,
            postId: report.post_id,
            targetUserId,
            federatedFlagQueued,
          },
        });

        send(200, {
          success: true,
          reportId,
          status,
          actionExecuted: action || "none",
          tombstoneActivity,
          federatedFlagQueued,
          flagActivity,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] Resolve report error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to resolve report") });
      }
    },
  );

  /**
   * POST /api/v1/admin/moderation/bulk-resolve
   * Batch resolves or dismisses multiple report IDs
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/moderation/bulk-resolve",
      summary: "Bulk resolve or dismiss moderation reports",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth, express.json()],
      body: {
        type: "object",
        properties: {
          reportIds: { type: "array", items: { type: "number" as "number" | "string" }, required: true },
          status: { type: "string", enum: ["resolved", "dismissed"] as const, required: true },
          resolutionNotes: { type: "string" },
          action: { type: "string" },
          contentWarning: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Bulk moderation resolution summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              resolvedCount: { type: "number", required: true },
              status: { type: "string", enum: ["resolved", "dismissed"] as const, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const { reportIds, status, resolutionNotes, action, contentWarning } = body ?? {};
      if (!Array.isArray(reportIds) || reportIds.length === 0) {
        res.status(400).json({ error: "reportIds must be a non-empty array" });
        return;
      }
      if (status !== "resolved" && status !== "dismissed") {
        res.status(400).json({ error: "Status must be 'resolved' or 'dismissed'" });
        return;
      }

      try {
        let resolvedCount = 0;
        for (const rawId of reportIds) {
          const id = Number(rawId);
          if (!Number.isFinite(id)) continue;
          const report = database.getContentReport(id);
          if (!report) continue;

          const targetUserId = report.post_author_id ?? report.target_user_id ?? null;

          if (action === "delete_post" && report.post_id) {
            database.deletePost(report.post_id);
          } else if (action === "silence_post" && report.post_id) {
            database.silencePost(report.post_id, true);
          } else if (action === "mark_sensitive" && report.post_id) {
            database.markPostSensitive(
              report.post_id,
              true,
              (typeof contentWarning === "string" && contentWarning.trim()) || resolutionNotes || report.reason,
            );
          } else if ((action === "freeze_user" || action === "suspend_user") && targetUserId) {
            const targetUser = database.getUserById(targetUserId);
            const callerIsAdmin = req.user?.accountType === "admin" || req.user?.role === "admin";
            if (
              targetUser &&
              (targetUser.account_type === "admin" || targetUser.account_type === "moderator") &&
              !callerIsAdmin
            ) {
              res.status(403).json({
                error: "Moderators cannot freeze or suspend administrator or moderator accounts.",
              });
              return;
            }
            database.moderateUserAccount(targetUserId, {
              status: action === "suspend_user" ? "suspended" : "frozen",
              revokeSessions: true,
            });
          } else if (action === "restore_user" && targetUserId) {
            const targetUser = database.getUserById(targetUserId);
            const callerIsAdmin = req.user?.accountType === "admin" || req.user?.role === "admin";
            if (
              targetUser &&
              (targetUser.account_type === "admin" || targetUser.account_type === "moderator") &&
              !callerIsAdmin
            ) {
              res.status(403).json({
                error: "Moderators cannot restore administrator or moderator accounts.",
              });
              return;
            }
            database.moderateUserAccount(targetUserId, {
              status: "active",
              revokeSessions: false,
            });
          } else if ((action === "silence_domain" || action === "suspend_domain") && report.author_domain) {
            database.setDomainTier(
              report.author_domain,
              action === "suspend_domain" ? "suspend" : "silence",
              resolutionNotes || `Bulk report #${id}`,
            );
          }

          if (
            targetUserId &&
            action &&
            ["delete_post", "silence_post", "mark_sensitive", "freeze_user", "suspend_user", "restore_user"].includes(
              action,
            )
          ) {
            database.createNotification(
              targetUserId,
              req.user?.id || targetUserId,
              "security_alert",
              action === "delete_post" ? null : (report.post_id ?? null),
              {
                moderationAction: action,
                reportId: id,
                reason: resolutionNotes || report.reason,
                canAppeal: action !== "restore_user",
              },
            );
          }

          if (database.resolveContentReport(id, status, resolutionNotes, action || "none")) {
            resolvedCount++;
          }
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: `report_bulk_${status}`,
          resourceType: "content_report",
          resourceId: `batch(${resolvedCount})`,
          ipAddress: getClientIp(req),
          details: { reportIds, status, action, resolutionNotes, resolvedCount },
        });

        send(200, { success: true, resolvedCount, status });
      } catch (err: unknown) {
        logger.error("[AdminRouter] Bulk resolve reports error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to bulk resolve reports") });
      }
    },
  );

  // ── Post Management & Tombstone Propagation ──

  /**
   * DELETE /api/v1/admin/posts/:id
   * Admin delete of a post with ActivityPub Delete tombstone synthesis
   */
  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/posts/:id",
      summary: "Delete a post as moderator/admin and propagate ActivityPub Delete tombstone",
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
          description: "Post deleted and optional tombstone synthesized",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              postId: { type: "string", required: true },
              tombstonePropagated: { type: "boolean", required: true },
              tombstoneActivity: {
                type: "object",
                nullable: true,
                required: true,
                properties: {},
                additionalProperties: true,
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const postId = String(params.id || "");
      try {
        const deleteResult = database.deletePost(postId);
        if (!deleteResult.success) {
          res.status(404).json({ error: "Post not found" });
          return;
        }

        let tombstoneActivity: Record<string, unknown> | null = null;
        if (deleteResult.apId) {
          tombstoneActivity = {
            "@context": "https://www.w3.org/ns/activitystreams",
            id: `${deleteResult.apId}#delete`,
            type: "Delete",
            actor: `${process.env["PUBLIC_URL"] || "https://modelscript.net"}/actor`,
            to: ["https://www.w3.org/ns/activitystreams#Public"],
            object: deleteResult.apId,
          };

          if (deleteResult.authorId) {
            const fedWorker = worker || new FederationWorker(database);
            fedWorker.enqueueActivityBroadcast(tombstoneActivity, deleteResult.authorId);
          }
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "post_deleted_admin",
          resourceType: "post",
          resourceId: String(postId),
          ipAddress: getClientIp(req),
          details: { postId, apId: deleteResult.apId },
        });

        send(200, {
          success: true,
          postId,
          tombstonePropagated: Boolean(deleteResult.apId),
          tombstoneActivity,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] Delete post error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to delete post") });
      }
    },
  );

  // ── Internal Staff Notes ──

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/notes",
      summary: "List internal staff notes for a user, domain, or report",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [staffAuth],
      query: {
        type: "object",
        properties: {
          targetType: { type: "string" },
          target_type: { type: "string" },
          targetId: { type: "string" },
          target_id: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Staff notes list",
          schema: {
            type: "object",
            properties: {
              notes: { type: "array", required: true, items: STAFF_NOTE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      const targetType = String(query.targetType || query.target_type || "user") as "user" | "domain" | "report";
      const targetId = String(query.targetId || query.target_id || "");
      if (!targetId) {
        res.status(400).json({ error: "targetId query parameter is required" });
        return;
      }
      send(200, { notes: database.listStaffNotes(targetType, targetId) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/notes",
      summary: "Create an internal staff note",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth, express.json()],
      body: {
        type: "object",
        properties: {
          targetType: { type: "string" },
          target_type: { type: "string" },
          targetId: { type: "string" },
          target_id: { type: "string" },
          content: { type: "string", required: true },
        },
      } as const,
      responses: {
        201: {
          description: "Created staff note",
          schema: {
            type: "object",
            properties: {
              note: { ...STAFF_NOTE_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({ error: "Private staff notes are disabled in Public-Database Mode." });
        return;
      }
      const targetType = (body?.targetType || body?.target_type || "user") as "user" | "domain" | "report";
      const targetId = String(body?.targetId ?? body?.target_id ?? "").trim();
      const content = String(body?.content || "").trim();
      if (!targetId || !content) {
        res.status(400).json({ error: "targetId and content are required" });
        return;
      }
      const note = database.createStaffNote(targetType, targetId, req.user?.id ?? 1, content);
      send(201, { note });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/notes/:id",
      summary: "Delete an internal staff note",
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
          description: "Staff note deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ params, res, send }) => {
      const deleted = database.deleteStaffNote(Number(params.id));
      if (!deleted) {
        res.status(404).json({ error: "Staff note not found" });
        return;
      }
      send(200, { success: true });
    },
  );

  // ── Server-Wide Content Filters ──

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/filters",
      summary: "List server-wide content filters",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth],
      responses: {
        200: {
          description: "Server-wide content filters",
          schema: {
            type: "object",
            properties: {
              filters: { type: "array", required: true, items: CONTENT_FILTER_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ send }) => {
      send(200, { filters: database.listContentFilters(null) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/filters",
      summary: "Create a server-wide content filter",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth, express.json()],
      body: {
        type: "object",
        properties: {
          title: { type: "string", required: true },
          context: { type: "array", items: { type: "string" } },
          filter_action: { type: "string", enum: ["warn", "hide", "drop"] as const },
          filterAction: { type: "string", enum: ["warn", "hide", "drop"] as const },
          keywords: {
            type: "array",
            items: {
              type: "object" as "object" | "string",
              properties: {
                keyword: { type: "string" },
                whole_word: { type: "boolean" },
              },
            },
          },
          expires_at: { type: "string", nullable: true },
          expiresAt: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        201: {
          description: "Created server-wide content filter",
          schema: {
            type: "object",
            properties: {
              filter: { ...CONTENT_FILTER_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ body, res, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({ error: "In-database content filters are disabled in Public-Database Mode." });
        return;
      }
      const { title, context, filter_action, filterAction, keywords, expires_at, expiresAt } = body ?? {};
      if (!title || typeof title !== "string") {
        res.status(400).json({ error: "Filter title is required" });
        return;
      }
      const rawKeywords = Array.isArray(keywords) ? keywords : [];
      const filter = database.createContentFilter({
        userId: null,
        title: title.trim(),
        context: Array.isArray(context)
          ? context.map(String)
          : ["home", "public", "notifications", "thread", "account"],
        filterAction: filter_action || filterAction || "warn",
        keywords: rawKeywords.map((k) => {
          if (typeof k === "string") {
            return { keyword: k, whole_word: true };
          }
          const obj = k && typeof k === "object" ? (k as { keyword?: unknown; whole_word?: unknown }) : {};
          return { keyword: String(obj.keyword || ""), whole_word: obj.whole_word !== false };
        }),
        expiresAt: expires_at ?? expiresAt ?? null,
      });
      send(201, { filter });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "delete",
      mountPath: "/api/v1",
      path: "/admin/filters/:id",
      summary: "Delete a server-wide content filter",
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
          description: "Server-wide content filter deleted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ params, res, send }) => {
      const deleted = database.deleteContentFilter(Number(params.id), null);
      if (!deleted) {
        res.status(404).json({ error: "Server filter not found" });
        return;
      }
      send(200, { success: true });
    },
  );

  // ── Trending Content Review Gate ──

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/trending",
      summary: "List trending topics pending or reviewed by moderators",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth],
      query: {
        type: "object",
        properties: {
          status: { type: "string" },
          limit: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Trending topics list",
          schema: {
            type: "object",
            properties: {
              topics: { type: "array", required: true, items: TRENDING_TOPIC_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ query, send }) => {
      const status = typeof query.status === "string" ? query.status : undefined;
      const limit = Math.min(100, Math.max(1, parseInt(query.limit ?? "", 10) || 50));
      send(200, { topics: database.listTrendingTopicsForAdmin(status, limit) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "patch",
      mountPath: "/api/v1",
      path: "/admin/trending/:id",
      summary: "Approve or reject a trending topic",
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
          status: { type: "string", enum: ["approved", "rejected", "pending"] as const },
          review_status: { type: "string", enum: ["approved", "rejected", "pending"] as const },
        },
      } as const,
      responses: {
        200: {
          description: "Trending topic review status updated",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              topicId: { type: "number", required: true },
              status: { type: "string", enum: ["approved", "rejected", "pending"] as const, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const topicId = Number(params.id);
      const status = body?.status || body?.review_status;
      if (status !== "approved" && status !== "rejected" && status !== "pending") {
        res.status(400).json({ error: "status must be 'approved', 'rejected', or 'pending'" });
        return;
      }
      const updated = database.reviewTrendingTopic(topicId, status, req.user?.id ?? null);
      if (!updated) {
        res.status(404).json({ error: "Trending topic not found" });
        return;
      }
      send(200, { success: true, topicId, status });
    },
  );

  return router;
}
