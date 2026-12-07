// SPDX-License-Identifier: AGPL-3.0-or-later

import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import type { LibraryDatabase } from "../database.js";
import type { JobQueue } from "../jobs.js";
import {
  extractImpactedModels,
  mapJiraPriorityToSeverity,
  mapJiraStatusToState,
  parseAdfToMarkdown,
} from "../services/integrations/jira-connector.js";
import type { LibraryStorage } from "../storage.js";
import { isPublicDbModeEnabled } from "../util/public-db-mode.js";

const DELIVERY_DEDUP_TTL_MS = 15 * 60 * 1000;
const DELIVERY_DEDUP_MAX_SIZE = 10_000;

function timingSafeStringMatch(a: string, b: string): boolean {
  if (Buffer.byteLength(a, "utf-8") !== Buffer.byteLength(b, "utf-8")) {
    return false;
  }
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function validateSafeExternalHttpUrl(rawUrl: string | null | undefined): string | null {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export function webhooksRouter(database: LibraryDatabase, _jobQueue?: JobQueue, _storage?: LibraryStorage): Router {
  const router = createRouter();
  const seenDeliveries = new Map<string, number>();

  const isDuplicateDelivery = (dedupKey: string): boolean => {
    const now = Date.now();
    const prev = seenDeliveries.get(dedupKey);
    if (prev !== undefined && now - prev < DELIVERY_DEDUP_TTL_MS) {
      return true;
    }
    if (prev !== undefined) {
      seenDeliveries.delete(dedupKey);
    }
    if (seenDeliveries.size >= DELIVERY_DEDUP_MAX_SIZE) {
      for (const [k, ts] of seenDeliveries) {
        if (now - ts >= DELIVERY_DEDUP_TTL_MS) {
          seenDeliveries.delete(k);
        }
      }
      while (seenDeliveries.size >= DELIVERY_DEDUP_MAX_SIZE) {
        const oldest = seenDeliveries.keys().next().value;
        if (oldest === undefined) break;
        seenDeliveries.delete(oldest);
      }
    }
    seenDeliveries.set(dedupKey, now);
    return false;
  };

  router.use((_req, res, next) => {
    if (isPublicDbModeEnabled()) {
      res.status(403).json({ error: "Repository webhooks are disabled in Public-Database Mode." });
      return;
    }
    next();
  });

  /**
   * POST /api/v1/webhooks/incoming/jira
   * Real-time webhook receiver for Atlassian Jira issue events.
   * Supports ?space=namespace/slug or ?spaceId=...
   */
  router.post("/incoming/jira", (req: Request, res: Response): void => {
    // 1. Verify webhook secret (fail closed in production if unset; constant-time compare)
    const expectedSecret = process.env["JIRA_WEBHOOK_SECRET"];
    if (!expectedSecret && process.env["NODE_ENV"] === "production") {
      res.status(503).json({ error: "Jira webhook receiver is not configured (JIRA_WEBHOOK_SECRET missing)" });
      return;
    }
    if (expectedSecret) {
      const providedSecret =
        (req.headers["x-webhook-secret"] as string | undefined) ||
        (req.headers["authorization"]?.replace(/^Bearer\s+/i, "") as string | undefined) ||
        (process.env["NODE_ENV"] === "production" ? undefined : (req.query["secret"] as string | undefined));
      if (!providedSecret || !timingSafeStringMatch(providedSecret, expectedSecret)) {
        res.status(401).json({ error: "Invalid webhook secret" });
        return;
      }
    }

    const jiraDeliveryId =
      (req.headers["x-atlassian-webhook-identifier"] as string | undefined) ||
      (req.headers["x-webhook-delivery"] as string | undefined);
    if (jiraDeliveryId && jiraDeliveryId.trim() && isDuplicateDelivery(`jira:${jiraDeliveryId.trim()}`)) {
      res.status(200).json({ success: true, duplicate: true, message: "Duplicate Jira webhook delivery ignored" });
      return;
    }

    // 2. Identify target Space
    let space = null;
    const spaceQuery = String(req.query["space"] ?? "").trim();
    const spaceIdQuery = String(req.query["spaceId"] ?? req.query["space_id"] ?? "").trim();

    if (spaceQuery.includes("/")) {
      const [ns, sl] = spaceQuery.split("/");
      space = database.getSpaceByNamespaceAndSlug(ns!, sl!);
    } else if (spaceIdQuery) {
      space = database.getSpaceById(spaceIdQuery);
    }

    const body = req.body as Record<string, unknown> | undefined;
    const issueRaw = body?.["issue"] as Record<string, unknown> | undefined;
    const webhookEvent = String(body?.["webhookEvent"] || "jira:issue_updated");

    if (!issueRaw) {
      res.status(400).json({ error: "Missing 'issue' payload in Jira webhook body" });
      return;
    }

    const fields = (issueRaw["fields"] as Record<string, unknown>) || {};
    const key = String(issueRaw["key"] || "");

    // Fallback space discovery by Jira project key matching space slug
    if (!space) {
      const projectObj = fields["project"] as Record<string, unknown> | undefined;
      const projectKey = String(projectObj?.["key"] || "").toLowerCase();
      if (projectKey) {
        const spaces = database.listSpaces({ limit: 100 });
        space = spaces.find((s) => s.slug.toLowerCase() === projectKey) || null;
      }
    }

    if (!space) {
      res.status(404).json({
        error: "Target space could not be resolved from query parameter or Jira project key",
      });
      return;
    }

    const summary = String(fields["summary"] || `Jira Issue ${key}`);
    const rawDesc = fields["description"];
    const description = parseAdfToMarkdown(rawDesc);

    const statusObj = (fields["status"] as Record<string, unknown>) || {};
    const rawStatus = String(statusObj["name"] || "Open");
    const statusCategoryObj = (statusObj["statusCategory"] as Record<string, unknown>) || {};
    const statusCategory = String(statusCategoryObj["key"] || "");
    const status = mapJiraStatusToState(statusCategory, rawStatus);

    const priorityObj = (fields["priority"] as Record<string, unknown>) || {};
    const rawPriority = String(priorityObj["name"] || "Medium");
    const severity = mapJiraPriorityToSeverity(rawPriority);

    const rawLabels = fields["labels"];
    const labels: string[] = Array.isArray(rawLabels) ? rawLabels.map(String) : [];

    const impactedModels = extractImpactedModels(`${summary}\n${description}`);

    const jiraBase =
      String(req.query["jiraBaseUrl"] || "").replace(/\/+$/, "") ||
      (issueRaw["self"] ? String(issueRaw["self"]).replace(/\/rest\/api\/.*$/, "") : "");
    const browseUrl = jiraBase ? validateSafeExternalHttpUrl(`${jiraBase}/browse/${encodeURIComponent(key)}`) : null;
    const updatedAt = String(fields["updated"] || new Date().toISOString());

    if (webhookEvent === "jira:issue_deleted") {
      const existing = database.getSpaceIssues(space.id).find((i) => i.external_key === key);
      if (existing) {
        database.updateSpaceIssue({
          spaceId: space.id,
          issueId: existing.id,
          status: "closed",
        });
      }
      res.status(200).json({ success: true, event: webhookEvent, key, closed: Boolean(existing) });
      return;
    }

    const result = database.upsertSpaceIssueFromExternal({
      spaceId: space.id,
      externalSource: "jira",
      externalKey: key,
      externalUrl: browseUrl,
      externalUpdatedAt: updatedAt,
      title: summary,
      description,
      status,
      severity,
      impactedModels,
      labels,
      syncStatus: "synced",
    });

    res.status(200).json({
      success: true,
      event: webhookEvent,
      key,
      isNew: result.isNew,
      issue: result.issue,
    });
  });

  /**
   * POST /api/v1/webhooks/incoming/:provider
   * Stored repository webhooks and secrets have been removed across all editions.
   */
  router.post("/incoming/:provider", (_req: Request, res: Response): void => {
    res.status(410).json({
      error:
        "Stored repository webhooks and secrets have been removed across all editions. Use OIDC workload identity, Ed25519-signed events, or the local msx CLI.",
    });
  });

  return router;
}
