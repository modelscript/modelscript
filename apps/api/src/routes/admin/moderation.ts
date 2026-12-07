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
import {
  isFullAdminRequest,
  moderatorAuth,
  parsePositiveIntId,
  staffAuth,
  type AdminRouteContext,
} from "./admin-helpers.js";

const VALID_MODERATION_ACTIONS = new Set([
  "none",
  "delete_post",
  "quarantine_resource",
  "silence_post",
  "mark_sensitive",
  "silence_domain",
  "suspend_domain",
  "freeze_user",
  "suspend_user",
  "restore_user",
]);

function isValidDomainHost(domain: string): boolean {
  const clean = domain.trim().toLowerCase();
  if (!clean || clean.length > 253 || /[\s,;/\\@]/.test(clean)) return false;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(clean);
}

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
      const reportId = parsePositiveIntId(params.id);
      if (!reportId) {
        res.status(400).json({ error: "Invalid report ID" });
        return;
      }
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
      if (action !== undefined && (typeof action !== "string" || !VALID_MODERATION_ACTIONS.has(action))) {
        res.status(400).json({ error: "Invalid moderation action" });
        return;
      }
      if (status === "dismissed" && action && action !== "none") {
        res.status(400).json({ error: "Destructive moderation actions cannot be executed when dismissing a report" });
        return;
      }

      try {
        const report = database.getContentReport(reportId);
        if (!report) {
          res.status(404).json({ error: "Report not found" });
          return;
        }
        if (report.status === "resolved" || report.status === "dismissed") {
          res.status(409).json({ error: `Report has already been ${report.status}` });
          return;
        }

        const callerIsAdmin = isFullAdminRequest(req);
        if ((action === "silence_domain" || action === "suspend_domain") && !callerIsAdmin) {
          res.status(403).json({ error: "Administrator privileges required to silence or suspend federated domains." });
          return;
        }

        let tombstoneActivity: Record<string, unknown> | null = null;
        let flagActivity: Record<string, unknown> | null = null;
        let federatedFlagQueued = false;
        const targetUserId = report.post_author_id ?? report.target_user_id ?? null;
        const preDeletePost = report.post_id ? database.getPost(report.post_id) : null;

        // Execute moderation action if specified (only when status === "resolved")
        if (status === "resolved") {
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
              if (!isValidDomainHost(inferredDomain)) {
                res.status(400).json({ error: "Invalid domain hostname" });
                return;
              }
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
            const targetUser = database.getUserById(targetUserId);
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
            database.logAudit({
              actorId: req.user?.id || null,
              action: "user_restored_appeal",
              resourceType: "user",
              resourceId: String(targetUserId),
              ipAddress: getClientIp(req),
              details: { userId: targetUserId, status: "active", reportId, reason: resolutionNotes },
            });
          }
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

          if (remoteDomain && isValidDomainHost(remoteDomain)) {
            const baseUrl = process.env["PUBLIC_URL"] || "https://modelscript.net";
            const flagId = `${baseUrl}/flags/${reportId}-${Date.now()}`;
            const targetInbox = fedInfo?.inbox_url || `https://${remoteDomain.trim().toLowerCase()}/inbox`;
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
      if (reportIds.length > 100) {
        res.status(400).json({ error: "reportIds cannot exceed 100 items per batch" });
        return;
      }
      if (status !== "resolved" && status !== "dismissed") {
        res.status(400).json({ error: "Status must be 'resolved' or 'dismissed'" });
        return;
      }
      if (action !== undefined && (typeof action !== "string" || !VALID_MODERATION_ACTIONS.has(action))) {
        res.status(400).json({ error: "Invalid moderation action" });
        return;
      }
      if (status === "dismissed" && action && action !== "none") {
        res.status(400).json({ error: "Destructive moderation actions cannot be executed when dismissing reports" });
        return;
      }

      const callerIsAdmin = isFullAdminRequest(req);
      if ((action === "silence_domain" || action === "suspend_domain") && !callerIsAdmin) {
        res.status(403).json({ error: "Administrator privileges required to silence or suspend federated domains." });
        return;
      }

      try {
        const validIds = reportIds.map((rawId) => parsePositiveIntId(rawId)).filter((id): id is number => id !== null);
        const targetReports = validIds
          .map((id) => database.getContentReport(id))
          .filter((r): r is NonNullable<typeof r> => Boolean(r));

        // Pre-validate all permissions before mutating any row
        for (const report of targetReports) {
          const targetUserId = report.post_author_id ?? report.target_user_id ?? null;
          if (
            status === "resolved" &&
            targetUserId &&
            (action === "freeze_user" || action === "suspend_user" || action === "restore_user")
          ) {
            const targetUser = database.getUserById(targetUserId);
            if (
              targetUser &&
              (targetUser.account_type === "admin" || targetUser.account_type === "moderator") &&
              !callerIsAdmin
            ) {
              res.status(403).json({
                error:
                  action === "restore_user"
                    ? "Moderators cannot restore administrator or moderator accounts."
                    : "Moderators cannot freeze or suspend administrator or moderator accounts.",
              });
              return;
            }
          }
        }

        const pendingTombstones: { activity: Record<string, unknown>; authorId: number }[] = [];

        const resolvedCount = database.db.transaction(() => {
          let count = 0;
          for (const report of targetReports) {
            const id = report.id;
            const targetUserId = report.post_author_id ?? report.target_user_id ?? null;

            if (status === "resolved") {
              if (action === "delete_post" && report.post_id) {
                const deleteResult = database.deletePost(report.post_id);
                if (deleteResult.apId && deleteResult.authorId) {
                  pendingTombstones.push({
                    authorId: deleteResult.authorId,
                    activity: {
                      "@context": "https://www.w3.org/ns/activitystreams",
                      id: `${deleteResult.apId}#delete`,
                      type: "Delete",
                      actor: `${process.env["PUBLIC_URL"] || "https://modelscript.net"}/actor`,
                      to: ["https://www.w3.org/ns/activitystreams#Public"],
                      object: deleteResult.apId,
                    },
                  });
                }
              } else if (action === "silence_post" && report.post_id) {
                database.silencePost(report.post_id, true);
              } else if (action === "mark_sensitive" && report.post_id) {
                database.markPostSensitive(
                  report.post_id,
                  true,
                  (typeof contentWarning === "string" && contentWarning.trim()) || resolutionNotes || report.reason,
                );
              } else if ((action === "freeze_user" || action === "suspend_user") && targetUserId) {
                database.moderateUserAccount(targetUserId, {
                  status: action === "suspend_user" ? "suspended" : "frozen",
                  revokeSessions: true,
                });
              } else if (action === "restore_user" && targetUserId) {
                database.moderateUserAccount(targetUserId, {
                  status: "active",
                  revokeSessions: false,
                });
              } else if (
                (action === "silence_domain" || action === "suspend_domain") &&
                report.author_domain &&
                isValidDomainHost(report.author_domain)
              ) {
                database.setDomainTier(
                  report.author_domain,
                  action === "suspend_domain" ? "suspend" : "silence",
                  resolutionNotes || `Bulk report #${id}`,
                );
              }

              if (
                targetUserId &&
                action &&
                [
                  "delete_post",
                  "silence_post",
                  "mark_sensitive",
                  "freeze_user",
                  "suspend_user",
                  "restore_user",
                ].includes(action)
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
            }

            if (database.resolveContentReport(id, status, resolutionNotes, action || "none")) {
              count++;
            }
          }
          return count;
        })();

        if (pendingTombstones.length > 0) {
          const fedWorker = worker || new FederationWorker(database);
          for (const t of pendingTombstones) {
            fedWorker.enqueueActivityBroadcast(t.activity, t.authorId);
          }
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: `report_bulk_${status}`,
          resourceType: "content_report",
          resourceId: `batch(${resolvedCount})`,
          ipAddress: getClientIp(req),
          details: { reportIds: validIds, status, action, resolutionNotes, resolvedCount },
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
      try {
        const rawTargetType = String(query.targetType || query.target_type || "user").trim();
        if (rawTargetType !== "user" && rawTargetType !== "domain" && rawTargetType !== "report") {
          res.status(400).json({ error: "targetType must be 'user', 'domain', or 'report'" });
          return;
        }
        const targetId = String(query.targetId || query.target_id || "").trim();
        if (!targetId) {
          res.status(400).json({ error: "targetId query parameter is required" });
          return;
        }
        send(200, { notes: database.listStaffNotes(rawTargetType, targetId) });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/notes error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list staff notes") });
      }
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
      try {
        if (isPublicDbModeEnabled()) {
          res.status(403).json({ error: "Private staff notes are disabled in Public-Database Mode." });
          return;
        }
        const actorId = req.user?.id;
        if (!actorId) {
          res.status(401).json({ error: "Authentication required" });
          return;
        }
        const rawTargetType = String(body?.targetType || body?.target_type || "user").trim();
        if (rawTargetType !== "user" && rawTargetType !== "domain" && rawTargetType !== "report") {
          res.status(400).json({ error: "targetType must be 'user', 'domain', or 'report'" });
          return;
        }
        const targetId = String(body?.targetId ?? body?.target_id ?? "").trim();
        const content = String(body?.content || "").trim();
        if (!targetId || !content) {
          res.status(400).json({ error: "targetId and content are required" });
          return;
        }
        if (content.length > 5000) {
          res.status(400).json({ error: "Staff note content must not exceed 5000 characters" });
          return;
        }
        const note = database.createStaffNote(rawTargetType, targetId, actorId, content);
        database.logAudit({
          actorId,
          action: "staff_note_created",
          resourceType: rawTargetType,
          resourceId: targetId,
          ipAddress: getClientIp(req),
          details: { noteId: note.id },
        });
        send(201, { note });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/notes error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create staff note") });
      }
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
    ({ req, params, res, send }) => {
      try {
        const noteId = parsePositiveIntId(params.id);
        if (!noteId) {
          res.status(400).json({ error: "Invalid staff note ID" });
          return;
        }
        const callerIsAdmin = isFullAdminRequest(req);
        const existingNote = database.db.prepare(`SELECT id, author_id FROM staff_notes WHERE id = ?`).get(noteId) as
          { id: number; author_id: number } | undefined;
        if (!existingNote) {
          res.status(404).json({ error: "Staff note not found" });
          return;
        }
        if (!callerIsAdmin && existingNote.author_id !== req.user?.id) {
          res.status(403).json({ error: "Moderators can only delete their own staff notes" });
          return;
        }
        const deleted = database.deleteStaffNote(noteId);
        if (!deleted) {
          res.status(404).json({ error: "Staff note not found" });
          return;
        }
        database.logAudit({
          actorId: req.user?.id || null,
          action: "staff_note_deleted",
          resourceType: "staff_note",
          resourceId: String(noteId),
          ipAddress: getClientIp(req),
        });
        send(200, { success: true });
      } catch (err: unknown) {
        logger.error("[AdminRouter] DELETE /admin/notes/:id error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to delete staff note") });
      }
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
    ({ res, send }) => {
      try {
        send(200, { filters: database.listContentFilters(null) });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/filters error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list content filters") });
      }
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
    ({ req, body, res, send }) => {
      try {
        if (isPublicDbModeEnabled()) {
          res.status(403).json({ error: "In-database content filters are disabled in Public-Database Mode." });
          return;
        }
        const { title, context, filter_action, filterAction, keywords, expires_at, expiresAt } = body ?? {};
        if (!title || typeof title !== "string" || !title.trim()) {
          res.status(400).json({ error: "Filter title is required" });
          return;
        }
        const resolvedContexts = Array.isArray(context)
          ? context.map((c) => String(c).trim())
          : [...CONTENT_FILTER_CONTEXT_ENUM];
        const allowedContextSet = new Set<string>(CONTENT_FILTER_CONTEXT_ENUM);
        if (resolvedContexts.length === 0 || resolvedContexts.some((c) => !allowedContextSet.has(c))) {
          res.status(400).json({ error: "Invalid filter context" });
          return;
        }
        const resolvedAction = filter_action || filterAction || "warn";
        if (!["warn", "hide", "drop"].includes(resolvedAction)) {
          res.status(400).json({ error: "Invalid filter action" });
          return;
        }
        const rawExpiry = expires_at ?? expiresAt ?? null;
        if (rawExpiry !== null && rawExpiry !== "" && Number.isNaN(Date.parse(String(rawExpiry)))) {
          res.status(400).json({ error: "expiresAt must be a valid ISO-8601 timestamp" });
          return;
        }
        const rawKeywords = Array.isArray(keywords) ? keywords : [];
        const parsedKeywords = rawKeywords
          .map((k) => {
            if (typeof k === "string") {
              return { keyword: k.trim(), whole_word: true };
            }
            const obj = k && typeof k === "object" ? (k as { keyword?: unknown; whole_word?: unknown }) : {};
            return { keyword: String(obj.keyword || "").trim(), whole_word: obj.whole_word !== false };
          })
          .filter((k) => k.keyword.length > 0);
        if (rawKeywords.length > 0 && parsedKeywords.length === 0) {
          res.status(400).json({ error: "Filter keywords cannot be empty strings" });
          return;
        }

        const filter = database.createContentFilter({
          userId: null,
          title: title.trim(),
          context: resolvedContexts,
          filterAction: resolvedAction,
          keywords: parsedKeywords,
          expiresAt: rawExpiry ? String(rawExpiry) : null,
        });
        database.logAudit({
          actorId: req.user?.id || null,
          action: "content_filter_created",
          resourceType: "content_filter",
          resourceId: String(filter.id),
          ipAddress: getClientIp(req),
          details: { title: filter.title, filterAction: resolvedAction, keywordCount: parsedKeywords.length },
        });
        send(201, { filter });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/filters error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to create content filter") });
      }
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
    ({ req, params, res, send }) => {
      try {
        if (isPublicDbModeEnabled()) {
          res.status(403).json({ error: "In-database content filters are disabled in Public-Database Mode." });
          return;
        }
        const filterId = parsePositiveIntId(params.id);
        if (!filterId) {
          res.status(400).json({ error: "Invalid content filter ID" });
          return;
        }
        const deleted = database.deleteContentFilter(filterId, null);
        if (!deleted) {
          res.status(404).json({ error: "Server filter not found" });
          return;
        }
        database.logAudit({
          actorId: req.user?.id || null,
          action: "content_filter_deleted",
          resourceType: "content_filter",
          resourceId: String(filterId),
          ipAddress: getClientIp(req),
        });
        send(200, { success: true });
      } catch (err: unknown) {
        logger.error("[AdminRouter] DELETE /admin/filters/:id error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to delete content filter") });
      }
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
    ({ query, res, send }) => {
      try {
        const status = typeof query.status === "string" ? query.status : undefined;
        const limit = Math.min(100, Math.max(1, parseInt(query.limit ?? "", 10) || 50));
        send(200, { topics: database.listTrendingTopicsForAdmin(status, limit) });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/trending error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list trending topics") });
      }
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
      try {
        const topicId = parsePositiveIntId(params.id);
        if (!topicId) {
          res.status(400).json({ error: "Invalid trending topic ID" });
          return;
        }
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
        database.logAudit({
          actorId: req.user?.id || null,
          action: "trending_topic_reviewed",
          resourceType: "trending_topic",
          resourceId: String(topicId),
          ipAddress: getClientIp(req),
          details: { status },
        });
        send(200, { success: true, topicId, status });
      } catch (err: unknown) {
        logger.error("[AdminRouter] PATCH /admin/trending/:id error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to update trending topic") });
      }
    },
  );

  return router;
}
