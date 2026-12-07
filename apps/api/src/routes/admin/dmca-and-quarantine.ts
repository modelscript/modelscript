// SPDX-License-Identifier: AGPL-3.0-or-later

import express, { type Router } from "express";
import { authRateLimiter } from "../../middleware/rate-limiter.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { getClientIp } from "../../util/client-ip.js";
import { publicErrorMessage } from "../../util/http-error.js";
import { logger } from "../../util/logger.js";
import { isPublicDbModeEnabled } from "../../util/public-db-mode.js";
import { AUTH_SECURITY } from "../openapi/schemas.js";
import { moderatorAuth, type AdminRouteContext } from "./admin-helpers.js";

const DMCA_NOTICE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    claimant_name: { type: "string", required: true },
    claimant_email: { type: "string", required: true },
    copyright_owner: { type: "string", required: true },
    work_description: { type: "string", required: true },
    infringing_url: { type: "string", required: true },
    resource_type: { type: "string", required: true },
    resource_id: { type: "string", required: true, nullable: true },
    status: { type: "string", required: true },
    action_taken: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
    resolved_at: { type: "string", required: true, nullable: true },
  },
} as const;

const QUARANTINED_RESOURCE_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    resource_type: { type: "string", required: true },
    resource_id: { type: "string", required: true },
    reason: { type: "string", required: true },
    dmca_notice_id: { type: "number", required: true, nullable: true },
    quarantined_by: { type: "number", required: true, nullable: true },
    status: { type: "string", required: true },
    counter_notice: { type: "string", required: true, nullable: true },
    restore_after: { type: "string", required: true, nullable: true },
    created_at: { type: "string", required: true },
    restored_at: { type: "string", required: true, nullable: true },
  },
} as const;

export function createDmcaAndQuarantineRouter({ database }: AdminRouteContext): Router {
  const router = express.Router();

  // ── DMCA Notices & Universal Resource Quarantine ──

  /**
   * POST /api/v1/admin/dmca/notices
   * Public intake for DMCA takedown requests
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/dmca/notices",
      summary: "Submit a DMCA takedown notice",
      tags: ["admin"],
      middleware: [authRateLimiter, express.json()],
      body: {
        type: "object",
        properties: {
          claimantName: { type: "string", required: true },
          claimantEmail: { type: "string", required: true },
          copyrightOwner: { type: "string", required: true },
          workDescription: { type: "string", required: true },
          infringingUrl: { type: "string", required: true },
          resourceType: { type: "string" },
          resourceId: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "DMCA takedown notice filed",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              noticeId: { type: "number", required: true },
              message: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      if (isPublicDbModeEnabled()) {
        res.status(403).json({
          error: "In-database DMCA intake is disabled in Public-Database Mode; route takedowns externally.",
        });
        return;
      }
      const { claimantName, claimantEmail, copyrightOwner, workDescription, infringingUrl, resourceType, resourceId } =
        body ?? {};

      if (!claimantName || !claimantEmail || !copyrightOwner || !workDescription || !infringingUrl) {
        res.status(400).json({
          error:
            "Missing required DMCA fields (claimantName, claimantEmail, copyrightOwner, workDescription, infringingUrl)",
        });
        return;
      }

      if (
        String(claimantName).length > 256 ||
        String(claimantEmail).length > 256 ||
        String(copyrightOwner).length > 256 ||
        String(infringingUrl).length > 2048 ||
        String(workDescription).length > 10000
      ) {
        res.status(400).json({ error: "One or more DMCA notice fields exceed maximum allowed length" });
        return;
      }

      try {
        const notice = database.createDmcaNotice({
          claimantName: String(claimantName).slice(0, 256),
          claimantEmail: String(claimantEmail).slice(0, 256),
          copyrightOwner: String(copyrightOwner).slice(0, 256),
          workDescription: String(workDescription).slice(0, 10000),
          infringingUrl: String(infringingUrl).slice(0, 2048),
          resourceType: resourceType ? String(resourceType).slice(0, 64) : undefined,
          resourceId: resourceId ? String(resourceId).slice(0, 256) : undefined,
        });

        database.logAudit({
          actorId: null,
          action: "dmca_notice_filed",
          resourceType: resourceType || "package",
          resourceId: resourceId || null,
          ipAddress: getClientIp(req),
          details: { noticeId: notice.id, infringingUrl },
        });

        send(201, {
          success: true,
          noticeId: notice.id,
          message: "DMCA takedown notice received and queued for statutory processing.",
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] File DMCA notice error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to file DMCA notice") });
      }
    },
  );

  /**
   * GET /api/v1/admin/dmca/notices
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/dmca/notices",
      summary: "List DMCA takedown notices",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth],
      query: {
        type: "object",
        properties: {
          status: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "DMCA notices list",
          schema: {
            type: "object",
            properties: {
              notices: { type: "array", required: true, items: DMCA_NOTICE_SCHEMA },
              count: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const status = typeof query.status === "string" ? query.status : undefined;
        const notices = database.listDmcaNotices(status);
        send(200, { notices, count: notices.length });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/dmca/notices error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list DMCA notices") });
      }
    },
  );

  /**
   * POST /api/v1/admin/dmca/notices/:id/resolve
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/dmca/notices/:id/resolve",
      summary: "Resolve or reject a DMCA takedown notice",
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
          actionTaken: { type: "string", required: true },
          status: { type: "string", enum: ["resolved", "rejected"] as const },
          quarantineResource: { type: "boolean" },
          resourceType: { type: "string" },
          resourceId: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "DMCA notice resolution result",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              noticeId: { type: "number", required: true },
              status: { type: "string", enum: ["resolved", "rejected"] as const, required: true },
              actionTaken: { type: "string", required: true },
              quarantinedRecord: {
                type: "object",
                nullable: true,
                required: true,
                properties: {
                  id: { type: "number", required: true },
                  resourceType: { type: "string", required: true },
                  resourceId: { type: "string", required: true },
                },
              },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const id = Number(params.id);
      const { actionTaken, status: rawStatus, quarantineResource, resourceType, resourceId } = body ?? {};
      const status: "resolved" | "rejected" = rawStatus === "rejected" ? "rejected" : "resolved";

      if (!actionTaken || typeof actionTaken !== "string") {
        res.status(400).json({ error: "actionTaken is required" });
        return;
      }

      try {
        const notice = database.getDmcaNotice(id);
        if (!notice) {
          res.status(404).json({ error: "DMCA notice not found" });
          return;
        }

        let quarantinedRecord: { id: number; resourceType: string; resourceId: string } | null = null;
        if (quarantineResource && status === "resolved") {
          const resType =
            (typeof resourceType === "string" && resourceType.trim()) || notice.resource_type || "package";
          const resId =
            (typeof resourceId === "string" && resourceId.trim()) || notice.resource_id || notice.infringing_url;
          if (resType === "post" && resId) {
            const postId = Number(resId);
            if (Number.isFinite(postId)) {
              database.deletePost(postId);
            }
          }
          quarantinedRecord = database.quarantineResource({
            resourceType: resType,
            resourceId: resId,
            reason: actionTaken,
            dmcaNoticeId: id,
            quarantinedBy: req.user?.id ?? null,
          });
        }

        const success = database.resolveDmcaNotice(id, actionTaken, status);
        if (!success) {
          res.status(404).json({ error: "DMCA notice not found" });
          return;
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: status === "rejected" ? "dmca_notice_rejected" : "dmca_notice_resolved",
          resourceType: "dmca_notice",
          resourceId: String(id),
          ipAddress: getClientIp(req),
          details: {
            actionTaken,
            status,
            quarantineResource: Boolean(quarantineResource),
            quarantinedRecord,
          },
        });

        send(200, { success: true, noticeId: id, status, actionTaken, quarantinedRecord });
      } catch (err: unknown) {
        logger.error("[AdminRouter] Resolve DMCA notice error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to resolve DMCA notice") });
      }
    },
  );

  /**
   * POST /api/v1/admin/dmca/notices/:id/counter-notice
   * Records a statutory DMCA 17 U.S.C. § 512(g) counter-notice with a 14-day restoration window
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/dmca/notices/:id/counter-notice",
      summary: "File a DMCA counter-notice for a takedown notice",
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
          counterNoticeText: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "DMCA counter-notice recorded",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              noticeId: { type: "number", required: true },
              restoreAfter: { type: "string", required: true },
              restoreEligibleAt: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const id = Number(params.id);
      const counterNoticeText = typeof body?.counterNoticeText === "string" ? body.counterNoticeText.trim() : "";

      if (!counterNoticeText) {
        res.status(400).json({ error: "counterNoticeText is required" });
        return;
      }

      try {
        const result = database.fileDmcaCounterNotice(id, counterNoticeText);
        if (!result.success) {
          res.status(404).json({ error: "DMCA notice not found" });
          return;
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "dmca_counter_notice_recorded",
          resourceType: "dmca_notice",
          resourceId: String(id),
          ipAddress: getClientIp(req),
          details: { noticeId: id, restoreAfter: result.restoreAfter, counterNoticeText },
        });

        send(200, {
          success: true,
          noticeId: id,
          restoreAfter: result.restoreAfter,
          restoreEligibleAt: result.restoreAfter,
        });
      } catch (err: unknown) {
        logger.error("[AdminRouter] Record DMCA counter-notice error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to record DMCA counter-notice") });
      }
    },
  );

  /**
   * GET /api/v1/admin/quarantine
   * Lists quarantined resources across posts, packages, repositories, FMUs, and solutions
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/admin/quarantine",
      summary: "List quarantined resources",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth],
      query: {
        type: "object",
        properties: {
          status: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Quarantined resources list",
          schema: {
            type: "object",
            properties: {
              items: { type: "array", required: true, items: QUARANTINED_RESOURCE_SCHEMA },
              resources: { type: "array", required: true, items: QUARANTINED_RESOURCE_SCHEMA },
              count: { type: "number", required: true },
            },
          } as const,
        },
      },
    },
    ({ query, res, send }) => {
      try {
        const status = typeof query.status === "string" ? query.status : undefined;
        const items = database.listQuarantinedResources(status);
        send(200, { items, resources: items, count: items.length });
      } catch (err: unknown) {
        logger.error("[AdminRouter] GET /admin/quarantine error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to list quarantined resources") });
      }
    },
  );

  /**
   * POST /api/v1/admin/quarantine/restore
   * Restores a previously quarantined resource
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/admin/quarantine/restore",
      summary: "Restore a quarantined resource",
      tags: ["admin"],
      security: AUTH_SECURITY,
      middleware: [moderatorAuth, express.json()],
      body: {
        type: "object",
        properties: {
          resourceType: { type: "string", required: true },
          resourceId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Quarantined resource restored",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              resourceType: { type: "string", required: true },
              resourceId: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const resourceType = typeof body?.resourceType === "string" ? body.resourceType.trim() : "";
      const resourceId = typeof body?.resourceId === "string" ? body.resourceId.trim() : "";
      if (!resourceType || !resourceId) {
        res.status(400).json({ error: "resourceType and resourceId are required" });
        return;
      }

      try {
        const restored = database.restoreQuarantinedResource(resourceType, resourceId);
        if (!restored) {
          res.status(404).json({ error: "Quarantined resource not found" });
          return;
        }

        database.logAudit({
          actorId: req.user?.id || null,
          action: "quarantined_resource_restored",
          resourceType,
          resourceId,
          ipAddress: getClientIp(req),
        });

        send(200, { success: true, resourceType, resourceId });
      } catch (err: unknown) {
        logger.error("[AdminRouter] POST /admin/quarantine/restore error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to restore quarantined resource") });
      }
    },
  );

  return router;
}
