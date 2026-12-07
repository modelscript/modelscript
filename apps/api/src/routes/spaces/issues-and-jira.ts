// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Router } from "express";

import type { LibraryDatabase, SpaceIssueRecord, SpaceRecord } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { spaceIdempotencyMiddleware } from "../../middleware/idempotency.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { JiraConnector } from "../../services/integrations/jira-connector.js";
import { assertSafePublicUrl } from "../../util/ssrf.js";
import {
  createExpensiveSpaceActionLimiter,
  findSpaceOr404,
  isCallerAdmin,
  paginateSpaceItems,
  SPACE_AUTH_SECURITY,
  SPACE_ISSUE_COMMENT_SCHEMA,
  SPACE_ISSUE_SCHEMA,
  SPACE_PARAMS_SCHEMA,
  SPACE_RECORD_SCHEMA,
} from "./space-helpers.js";

export type IssueSourceType = "manual" | "post" | "wiki" | "transclusion" | "chat" | "rlvr_failure";
export type IssueSeverity = "minor" | "standard" | "major" | "safety_critical";

export const ALLOWED_ISSUE_SOURCE_TYPES: ReadonlySet<string> = new Set<IssueSourceType>([
  "manual",
  "post",
  "wiki",
  "transclusion",
  "chat",
  "rlvr_failure",
]);

const ALLOWED_ISSUE_SEVERITIES: ReadonlySet<string> = new Set<IssueSeverity>([
  "minor",
  "standard",
  "major",
  "safety_critical",
]);

const ALLOWED_OVERLAY_ACTIONS = new Set(["quarantine", "patch_source", "hypergraph_override"]);

export function normalizeIssueSeverity(raw: unknown): IssueSeverity {
  if (typeof raw === "string" && ALLOWED_ISSUE_SEVERITIES.has(raw.trim())) {
    return raw.trim() as IssueSeverity;
  }
  return "standard";
}

export function canUserFileSpaceIssue(
  database: LibraryDatabase,
  space: SpaceRecord,
  userId: number,
  isAdmin: boolean,
): boolean {
  const allowPublicIssues = (space.settings as Record<string, unknown> | undefined)?.["allowPublicIssues"] !== false;
  if (space.visibility === "public" && allowPublicIssues && database.canUserViewSpace(space, userId, isAdmin)) {
    return true;
  }
  return database.canUserWriteSpace(space, userId, isAdmin);
}

export function createSpaceIssueWithProvenance(
  database: LibraryDatabase,
  params: {
    spaceId: string;
    title: string;
    description?: string | undefined;
    severity?: IssueSeverity | undefined;
    authorId: number;
    impactedModels?: string[] | undefined;
    labels?: string[] | undefined;
    linkedPrNumber?: number | null | undefined;
    sourceType?: IssueSourceType | undefined;
    sourceRefId?: string | null | undefined;
    sourceUrl?: string | null | undefined;
    sourceExcerpt?: string | null | undefined;
  },
): SpaceIssueRecord {
  const sourceType: IssueSourceType = params.sourceType ?? "manual";
  const sourceRefId = params.sourceRefId ?? null;
  const sourceUrl = params.sourceUrl ?? null;
  const sourceExcerpt = params.sourceExcerpt ?? null;

  const issue = database.createSpaceIssue({
    spaceId: params.spaceId,
    title: params.title,
    description: params.description,
    severity: params.severity,
    authorId: params.authorId,
    impactedModels: params.impactedModels,
    labels: params.labels,
    linkedPrNumber: params.linkedPrNumber,
    sourceType,
    sourceRefId,
    sourceUrl,
    sourceExcerpt,
  } as Parameters<LibraryDatabase["createSpaceIssue"]>[0]);

  const record = issue as unknown as Record<string, unknown>;
  const needsSync =
    record["source_type"] !== sourceType ||
    (sourceRefId !== null && record["source_ref_id"] !== sourceRefId) ||
    (sourceUrl !== null && record["source_url"] !== sourceUrl) ||
    (sourceExcerpt !== null && record["source_excerpt"] !== sourceExcerpt);

  if (needsSync) {
    database.db
      .prepare(
        `UPDATE space_issues
         SET source_type = ?, source_ref_id = ?, source_url = ?, source_excerpt = ?
         WHERE id = ?`,
      )
      .run(sourceType, sourceRefId, sourceUrl, sourceExcerpt, issue.id);
    record["source_type"] = sourceType;
    record["source_ref_id"] = sourceRefId;
    record["source_url"] = sourceUrl;
    record["source_excerpt"] = sourceExcerpt;
  }

  return issue;
}

function sanitizeJiraError(err: unknown, operation: string): { status: number; error: string } {
  const errMsg = err instanceof Error ? err.message : "";
  if (/SSRF Blocked|Forbidden|Invalid URL|Air-Gap Egress Blocked/i.test(errMsg)) {
    return { status: 400, error: `${operation}: invalid or forbidden Jira URL` };
  }
  const statusMatch = errMsg.match(/\(HTTP (\d{3})\)/);
  const detail = statusMatch ? ` (upstream HTTP ${statusMatch[1]})` : "";
  return { status: 502, error: `${operation}${detail}` };
}

export function createIssuesAndJiraRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  const expensiveActionLimiter = createExpensiveSpaceActionLimiter();

  // ── Space Problem Reports & Engineering Issues (ECR) ──────────────────────

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/issues",
      summary: "List Space engineering issues",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          offset: { type: "string", description: "Number of issues to skip." },
          limit: { type: "string", description: "Maximum number of issues to return." },
        },
      } as const,
      responses: {
        200: {
          description: "List of issues in the Space",
          schema: {
            type: "object",
            properties: {
              issues: { type: "array", required: true, items: SPACE_ISSUE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to view this Space" });
        return;
      }
      send(200, { issues: paginateSpaceItems(database.getSpaceIssues(space.id), query) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/issues",
      summary: "Create a Space engineering issue",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth, spaceIdempotencyMiddleware],
      validateRequestBody: true,
      params: SPACE_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          title: { type: "string", required: true },
          description: { type: "string" },
          severity: { type: "string", enum: ["minor", "standard", "major", "safety_critical"] as const },
          impactedModels: { type: "array", items: { type: "string" } },
          labels: { type: "array", items: { type: "string" } },
          linkedPrNumber: { type: "number", nullable: true },
          sourceType: {
            type: "string",
            enum: ["manual", "post", "wiki", "transclusion", "chat", "rlvr_failure"] as const,
          },
          sourceRefId: { type: "string", nullable: true },
          sourceUrl: { type: "string", nullable: true },
          sourceExcerpt: { type: "string", nullable: true },
        },
      } as const,
      responses: {
        201: {
          description: "Created engineering issue and updated list",
          schema: {
            type: "object",
            properties: {
              issue: { ...SPACE_ISSUE_SCHEMA, required: true },
              issues: { type: "array", required: true, items: SPACE_ISSUE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!canUserFileSpaceIssue(database, space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to create issues in this Space" });
        return;
      }
      const title = String(body?.title ?? "").trim();
      const description = String(body?.description ?? "").trim();
      if (!title) {
        res.status(400).json({ error: "Issue title is required" });
        return;
      }

      const rawSourceType = body?.sourceType !== undefined ? String(body.sourceType).trim() : "manual";
      if (!ALLOWED_ISSUE_SOURCE_TYPES.has(rawSourceType)) {
        res.status(400).json({
          error: "sourceType must be one of 'manual', 'post', 'wiki', 'transclusion', 'chat', or 'rlvr_failure'",
        });
        return;
      }

      const issue = createSpaceIssueWithProvenance(database, {
        spaceId: space.id,
        title,
        description,
        severity: normalizeIssueSeverity(body?.severity),
        authorId: req.user!.id,
        impactedModels: Array.isArray(body?.impactedModels) ? body.impactedModels.map(String) : [],
        labels: Array.isArray(body?.labels) ? body.labels.map(String) : [],
        linkedPrNumber: body?.linkedPrNumber != null ? Number(body.linkedPrNumber) : null,
        sourceType: rawSourceType as IssueSourceType,
        sourceRefId: body?.sourceRefId != null ? String(body.sourceRefId).trim() || null : null,
        sourceUrl: body?.sourceUrl != null ? String(body.sourceUrl).trim() || null : null,
        sourceExcerpt: body?.sourceExcerpt != null ? String(body.sourceExcerpt).slice(0, 500) : null,
      });

      send(201, { issue, issues: database.getSpaceIssues(space.id) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/issues/:issueId",
      summary: "Get Space engineering issue detail",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          issueId: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Space engineering issue detail",
          schema: {
            type: "object",
            properties: {
              issue: { ...SPACE_ISSUE_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to view this Space" });
        return;
      }
      const issue = database.getSpaceIssueById(space.id, String(params.issueId ?? ""));
      if (!issue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      send(200, { issue });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "patch",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/issues/:issueId",
      summary: "Update a Space engineering issue",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      validateRequestBody: true,
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          issueId: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          status: { type: "string", enum: ["open", "closed"] as const },
          title: { type: "string" },
          description: { type: "string" },
          severity: { type: "string", enum: ["minor", "standard", "major", "safety_critical"] as const },
          linkedPrNumber: { type: "number", nullable: true },
        },
      } as const,
      responses: {
        200: {
          description: "Updated engineering issue and list",
          schema: {
            type: "object",
            properties: {
              issue: { ...SPACE_ISSUE_SCHEMA, required: true },
              issues: { type: "array", required: true, items: SPACE_ISSUE_SCHEMA },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have write access to update issues in this Space" });
        return;
      }
      const updated = database.updateSpaceIssue({
        spaceId: space.id,
        issueId: String(params.issueId ?? ""),
        status: body?.status === "closed" ? "closed" : body?.status === "open" ? "open" : undefined,
        title: body?.title,
        description: body?.description,
        severity: body?.severity,
        linkedPrNumber: body?.linkedPrNumber != null ? Number(body.linkedPrNumber) : undefined,
      });
      if (!updated) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      send(200, { issue: updated, issues: database.getSpaceIssues(space.id) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/issues/:issueId/comments",
      summary: "Add a comment to a Space engineering issue",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      validateRequestBody: true,
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          issueId: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          content: { type: "string", required: true },
        },
      } as const,
      responses: {
        201: {
          description: "Created comment and refreshed issue",
          schema: {
            type: "object",
            properties: {
              comment: { ...SPACE_ISSUE_COMMENT_SCHEMA, required: true },
              issue: { ...SPACE_ISSUE_SCHEMA, required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have write access to comment on issues in this Space" });
        return;
      }
      const content = String(body?.content ?? "").trim();
      if (!content) {
        res.status(400).json({ error: "Comment content is required" });
        return;
      }
      const issue = database.getSpaceIssueById(space.id, String(params.issueId ?? ""));
      if (!issue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }
      const comment = database.addSpaceIssueComment({
        issueId: issue.id,
        userId: req.user!.id,
        content,
      });
      const refreshed = database.getSpaceIssueById(space.id, issue.id)!;
      send(201, { comment, issue: refreshed });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/issues/:issueId/create-overlay-patch",
      summary: "Create a dataset overlay patch from a Space engineering issue",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      validateRequestBody: true,
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          issueId: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          recipeName: { type: "string" },
          exampleId: { type: "string" },
          action: { type: "string", enum: ["quarantine", "patch_source", "hypergraph_override"] as const },
          reason: { type: "string" },
          patchContent: { type: "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Created dataset overlay patch linked to the issue",
          schema: {
            type: "object",
            properties: {
              patchId: { type: "number", required: true },
              issueId: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have write access to create overlay patches in this Space" });
        return;
      }

      const issue = database.getSpaceIssueById(space.id, String(params.issueId ?? ""));
      if (!issue) {
        res.status(404).json({ error: "Issue not found" });
        return;
      }

      const action = typeof body?.action === "string" && body.action.trim() ? body.action.trim() : "quarantine";
      if (!ALLOWED_OVERLAY_ACTIONS.has(action)) {
        res.status(400).json({
          error: "action must be one of 'quarantine', 'patch_source', or 'hypergraph_override'",
        });
        return;
      }

      const issueRecord = issue as unknown as { source_ref_id?: string | null };
      const recipeName =
        typeof body?.recipeName === "string" && body.recipeName.trim()
          ? body.recipeName.trim()
          : `space:${space.owner_namespace}/${space.slug}`;
      const exampleId =
        typeof body?.exampleId === "string" && body.exampleId.trim()
          ? body.exampleId.trim()
          : issueRecord.source_ref_id || issue.impacted_models[0] || issue.id;
      const reason =
        typeof body?.reason === "string" && body.reason.trim()
          ? body.reason.trim()
          : `Issue #${issue.issue_number}: ${issue.title}`;
      const patchContent = typeof body?.patchContent === "string" ? body.patchContent : null;

      if (action === "patch_source" && patchContent === null) {
        res.status(400).json({ error: "patchContent is required when action is 'patch_source'" });
        return;
      }

      const info = database.db
        .prepare(
          `INSERT INTO dataset_overlay_patches (
             recipe_name, example_id, action, reason, patched_source, overrides_json, created_by, space_id
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          recipeName,
          exampleId,
          action,
          reason,
          action === "hypergraph_override" ? null : patchContent,
          action === "hypergraph_override" ? patchContent : null,
          req.user!.id,
          space.id,
        );

      const patchId = Number(info.lastInsertRowid);

      database.addSpaceIssueComment({
        issueId: issue.id,
        userId: req.user!.id,
        content: `Created dataset overlay patch #${patchId} (${action}) for recipe '${recipeName}' / example '${exampleId}'.`,
      });

      send(201, { patchId, issueId: issue.id });
    },
  );

  // ── Jira Integration Configuration & Persistence ────────────────────────────

  const JIRA_INTEGRATION_SCHEMA = {
    type: "object",
    properties: {
      configured: { type: "boolean", required: true },
      baseUrl: { type: "string", required: true },
      email: { type: "string", required: true },
      jql: { type: "string", required: true },
      modelCustomField: { type: "string", required: true },
      autoCommentOnSimulation: { type: "boolean", required: true },
      hasApiToken: { type: "boolean", required: true },
    },
  } as const;

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/integrations/jira",
      summary: "Get Space Jira integration configuration",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: SPACE_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Jira integration configuration",
          schema: JIRA_INTEGRATION_SCHEMA,
        },
      },
    },
    ({ req, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to view this Space" });
        return;
      }

      const saved = (space.settings?.["jira"] as Record<string, unknown> | undefined) || {};
      const baseUrl = String(saved["baseUrl"] ?? saved["jiraBaseUrl"] ?? "");
      const email = String(saved["email"] ?? "");
      const jql = String(saved["jql"] ?? "");
      const modelCustomField = String(saved["modelCustomField"] ?? "");
      const autoCommentOnSimulation = saved["autoCommentOnSimulation"] !== false;
      const hasApiToken = false;

      send(200, {
        configured: Boolean(baseUrl),
        baseUrl,
        email,
        jql,
        modelCustomField,
        autoCommentOnSimulation,
        hasApiToken,
      });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "put",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/integrations/jira",
      summary: "Configure Space Jira integration",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      validateRequestBody: true,
      params: SPACE_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          baseUrl: { type: "string" },
          jiraBaseUrl: { type: "string" },
          email: { type: "string" },
          apiToken: { type: "string" },
          jql: { type: "string" },
          modelCustomField: { type: "string" },
          autoCommentOnSimulation: { type: "boolean" },
          testConnection: { type: "boolean" },
        },
      } as const,
      responses: {
        200: {
          description: "Updated Jira integration configuration",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              integration: { ...JIRA_INTEGRATION_SCHEMA, required: true },
              space: { ...SPACE_RECORD_SCHEMA, required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;

      if (!database.canUserAdminSpace(space, req.user!.id, isCallerAdmin(req))) {
        res
          .status(403)
          .json({ error: "Only Space owners, lead engineers, or org admins can configure Jira integrations" });
        return;
      }

      const saved = (space.settings?.["jira"] as Record<string, unknown> | undefined) || {};

      const baseUrl = String(
        body?.baseUrl ?? body?.jiraBaseUrl ?? saved["baseUrl"] ?? saved["jiraBaseUrl"] ?? "",
      ).trim();
      const email =
        body?.email !== undefined ? String(body.email).trim() : saved["email"] ? String(saved["email"]).trim() : "";
      const providedToken = typeof body?.apiToken === "string" ? body.apiToken.trim() : "";
      if (providedToken) {
        res.status(400).json({
          error:
            "Stored API tokens are not supported; ModelScript does not persist secrets. Pass a transient apiToken per sync request or run sync via the local msx CLI.",
        });
        return;
      }
      const jql = body?.jql !== undefined ? String(body.jql).trim() : saved["jql"] ? String(saved["jql"]).trim() : "";
      const modelCustomField =
        body?.modelCustomField !== undefined
          ? String(body.modelCustomField).trim()
          : saved["modelCustomField"]
            ? String(saved["modelCustomField"]).trim()
            : "";
      const autoCommentOnSimulation =
        body?.autoCommentOnSimulation !== undefined
          ? Boolean(body.autoCommentOnSimulation)
          : saved["autoCommentOnSimulation"] !== false;

      // Validate baseUrl against SSRF rules before saving or testing
      if (baseUrl) {
        try {
          assertSafePublicUrl(baseUrl);
        } catch {
          res.status(400).json({ error: "Invalid or forbidden Jira baseUrl" });
          return;
        }
      }

      const hasApiToken = false;
      const updatedSettings = {
        ...(space.settings || {}),
        jira: {
          baseUrl,
          email,
          jql,
          modelCustomField,
          autoCommentOnSimulation,
          hasApiToken,
        },
      };

      const updated = database.updateSpace(space.id, {
        settings: updatedSettings,
      });

      send(200, {
        success: true,
        integration: {
          configured: Boolean(baseUrl),
          baseUrl,
          email,
          jql,
          modelCustomField,
          autoCommentOnSimulation,
          hasApiToken,
        },
        space: updated,
      });
    },
  );

  // ── Jira Issue Ingestion & Bi-Directional Synchronization ──────────────────

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/integrations/jira/sync",
      summary: "Synchronize issues from Jira into the Space",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth, expensiveActionLimiter],
      validateRequestBody: true,
      params: SPACE_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          jiraBaseUrl: { type: "string" },
          baseUrl: { type: "string" },
          email: { type: "string" },
          apiToken: { type: "string" },
          jql: { type: "string" },
          maxResults: { type: "number" },
          modelCustomField: { type: "string" },
          auth: {
            type: "object",
            properties: {
              email: { type: "string" },
              apiToken: { type: "string" },
            },
          },
        },
      } as const,
      responses: {
        200: {
          description: "Jira synchronization summary",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              synced: { type: "number", required: true },
              created: { type: "number", required: true },
              updated: { type: "number", required: true },
              issues: { type: "array", required: true, items: SPACE_ISSUE_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ req, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;

      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "Forbidden: insufficient permissions to sync issues for this space" });
        return;
      }

      const savedJira = (space.settings?.["jira"] as Record<string, unknown> | undefined) || {};
      const jiraBaseUrl = String(
        body?.jiraBaseUrl ?? body?.baseUrl ?? savedJira["baseUrl"] ?? savedJira["jiraBaseUrl"] ?? "",
      ).trim();
      const apiToken = String(body?.apiToken ?? body?.auth?.apiToken ?? "").trim();
      const email =
        body?.email || body?.auth?.email || savedJira["email"]
          ? String(body?.email || body?.auth?.email || savedJira["email"]).trim()
          : undefined;
      const jql = body?.jql ? String(body.jql).trim() : savedJira["jql"] ? String(savedJira["jql"]).trim() : undefined;
      const maxResults = body?.maxResults != null ? Math.min(Math.max(Number(body.maxResults), 1), 100) : 50;
      const modelCustomField = body?.modelCustomField
        ? String(body.modelCustomField).trim()
        : savedJira["modelCustomField"]
          ? String(savedJira["modelCustomField"]).trim()
          : undefined;

      if (!jiraBaseUrl) {
        res.status(400).json({ error: "jiraBaseUrl is required or configure Jira in Space settings" });
        return;
      }
      if (!apiToken) {
        res.status(400).json({ error: "Transient apiToken is required per sync request" });
        return;
      }

      try {
        const connector = new JiraConnector({
          baseUrl: jiraBaseUrl,
          auth: { email, apiToken },
        });

        const searchRes = await connector.searchIssues({
          jql,
          maxResults,
          modelCustomField,
        });

        let createdCount = 0;
        let updatedCount = 0;

        for (const jiraIssue of searchRes.issues) {
          const result = database.upsertSpaceIssueFromExternal({
            spaceId: space.id,
            externalSource: "jira",
            externalKey: jiraIssue.key,
            externalUrl: jiraIssue.browseUrl,
            externalUpdatedAt: jiraIssue.updatedAt,
            title: jiraIssue.title,
            description: jiraIssue.description,
            status: jiraIssue.status,
            severity: jiraIssue.severity,
            authorId: req.user!.id,
            impactedModels: jiraIssue.impactedModels,
            labels: jiraIssue.labels,
            syncStatus: "synced",
          });

          if (result.isNew) createdCount++;
          else updatedCount++;
        }

        send(200, {
          success: true,
          synced: searchRes.issues.length,
          created: createdCount,
          updated: updatedCount,
          issues: database.getSpaceIssues(space.id),
        });
      } catch (err: unknown) {
        const sanitized = sanitizeJiraError(err, "Jira synchronization failed");
        res.status(sanitized.status).json({ error: sanitized.error });
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/integrations/jira/issues/:key/verify",
      summary: "Post simulation verification comment to a Jira issue",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      validateRequestBody: true,
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          key: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          jiraBaseUrl: { type: "string" },
          baseUrl: { type: "string" },
          email: { type: "string" },
          apiToken: { type: "string" },
          comment: { type: "string", required: true },
          auth: {
            type: "object",
            properties: {
              email: { type: "string" },
              apiToken: { type: "string" },
            },
          },
        },
      } as const,
      responses: {
        200: {
          description: "Posted Jira verification comment",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              commentId: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "Forbidden: insufficient permissions to verify Jira issues for this space" });
        return;
      }

      const savedJira = (space.settings?.["jira"] as Record<string, unknown> | undefined) || {};
      const jiraBaseUrl = String(
        body?.jiraBaseUrl ?? body?.baseUrl ?? savedJira["baseUrl"] ?? savedJira["jiraBaseUrl"] ?? "",
      ).trim();
      const apiToken = String(body?.apiToken ?? body?.auth?.apiToken ?? "").trim();
      const email =
        body?.email || body?.auth?.email || savedJira["email"]
          ? String(body?.email || body?.auth?.email || savedJira["email"]).trim()
          : undefined;
      const comment = String(body?.comment ?? "").trim();
      const key = String(params.key ?? "");

      if (!jiraBaseUrl || !apiToken || !comment) {
        res
          .status(400)
          .json({ error: "jiraBaseUrl, apiToken, and comment are required (or configure Jira in Space settings)" });
        return;
      }

      try {
        const connector = new JiraConnector({
          baseUrl: jiraBaseUrl,
          auth: { email, apiToken },
        });

        const feedback = await connector.postVerificationComment(key, comment);
        send(200, { success: true, commentId: feedback.id });
      } catch (err: unknown) {
        const sanitized = sanitizeJiraError(err, "Failed to post verification to Jira");
        res.status(sanitized.status).json({ error: sanitized.error });
      }
    },
  );

  return router;
}
