// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import { Router as createRouter, type Router } from "express";
import crypto from "node:crypto";
import fs from "node:fs";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { postAutomatedSimulationCommentsIfConfigured } from "../../services/integrations/jira-connector.js";
import { discoverWorkflowsInRepo, type WorkflowJob, type WorkflowManifest } from "../../services/workflows/index.js";
import { publicErrorMessage } from "../../util/http-error.js";
import {
  CREATE_ECO_TYPED_SCHEMA,
  findSpaceOr404,
  isCallerAdmin,
  SPACE_AUTH_SECURITY,
  SPACE_ECO_BOM_SCHEMA,
  SPACE_ECO_DIFF_SCHEMA,
  SPACE_ECO_IMPACT_SCHEMA,
  SPACE_ECO_SCHEMA,
  SPACE_ECO_SIMULATION_SCHEMA,
  SPACE_MESSAGE_SCHEMA,
  SPACE_PARAMS_SCHEMA,
  SPACE_WORKFLOW_RUN_SCHEMA,
} from "./space-helpers.js";

const ECO_PARAMS_SCHEMA = {
  type: "object",
  properties: {
    namespace: { type: "string", required: true },
    slug: { type: "string", required: true },
    ecoId: { type: "string", required: true },
  },
} as const;

export function createEcosAndWorkflowsRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  // ── PLM Engineering Change Orders (ECOs) ────────────────────────────────────

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos",
      summary: "List Space ECO proposals",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "List of Engineering Change Orders in the Space",
          schema: {
            type: "object",
            properties: {
              ecos: { type: "array", required: true, items: SPACE_ECO_SCHEMA },
            },
          } as const,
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
      send(200, { ecos: database.getSpaceEcoProposals(space.id) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos",
      summary: "Create a PLM Engineering Change Order (ECO)",
      description: "Propose a new Engineering Change Order (ECO) against a Space repository.",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      validateRequestBody: true,
      params: SPACE_PARAMS_SCHEMA,
      body: CREATE_ECO_TYPED_SCHEMA,
      responses: {
        201: {
          description: "ECO proposal created successfully.",
          schema: {
            type: "object",
            properties: {
              eco: { ...SPACE_ECO_SCHEMA, required: true },
              ecos: { type: "array", required: true, items: SPACE_ECO_SCHEMA },
            },
          } as const,
        },
      },
      errorResponses: {
        "400": {
          description: "Invalid ECO payload.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "401": {
          description: "Unauthorized.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
        "404": {
          description: "Space not found.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/ApiError" } } },
        },
      },
    },
    ({ req, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have write access to create ECO proposals in this Space" });
        return;
      }
      const title = String(body?.title ?? "").trim();
      const description = String(body?.description ?? "").trim();
      if (!title) {
        res.status(400).json({ error: "ECO title is required" });
        return;
      }

      const sev = body?.severity;
      const severity =
        sev === "minor" || sev === "standard" || sev === "major" || sev === "safety_critical" ? sev : "standard";

      const eco = database.createSpaceEcoProposal({
        spaceId: space.id,
        title,
        description,
        severity,
        sourceBranch: body?.sourceBranch,
        targetBranch: body?.targetBranch || space.default_branch,
        authorId: req.user!.id,
        impactedModels: Array.isArray(body?.impactedModels) ? body.impactedModels.map(String) : [],
      });

      send(201, { eco, ecos: database.getSpaceEcoProposals(space.id) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos/:ecoId/review",
      summary: "Review or sign off on a Space ECO proposal",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: ECO_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          decision: { type: "string", enum: ["approved", "changes_requested", "rejected"] as const },
          role: { type: "string" },
          intent: { type: "string" },
          password: { type: "string" },
          comment: { type: "string", nullable: true },
          signatureHex: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Updated ECO proposal and list",
          schema: {
            type: "object",
            properties: {
              eco: { ...SPACE_ECO_SCHEMA, required: true },
              ecos: { type: "array", required: true, items: SPACE_ECO_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;

      const isAdmin = isCallerAdmin(req);
      const spaceRole = database.getSpaceMemberRole(space.id, req.user!.id);
      const orgRole =
        space.owner_type === "organization" && space.organization_id
          ? database.getOrganizationMemberRole(space.organization_id, req.user!.id)
          : null;
      const isPersonalOwner = space.owner_type === "user" && space.user_id === req.user!.id;
      const isOrgAdmin = orgRole === "owner" || orgRole === "maintainer";
      const allowedReviewerRoles = new Set<string>(["owner", "lead_engineer", "approver", "admin"]);
      const hasReviewerRole = Boolean(spaceRole && allowedReviewerRoles.has(spaceRole));

      if (!isAdmin && !isPersonalOwner && !isOrgAdmin && !hasReviewerRole) {
        res
          .status(403)
          .json({ error: "Forbidden: Space approver, lead engineer, or owner role required to review ECOs" });
        return;
      }

      const derivedRole =
        spaceRole && allowedReviewerRoles.has(spaceRole)
          ? spaceRole
          : isPersonalOwner || orgRole === "owner"
            ? "owner"
            : isOrgAdmin
              ? "lead_engineer"
              : "admin";

      // 21 CFR Part 11 §11.200 dual-component identification: verify account password if supplied
      if (body?.password) {
        const hash = database.getPasswordHash(req.user!.id);
        if (hash) {
          const validPassword = await bcrypt.compare(String(body.password), hash);
          if (!validPassword) {
            res.status(401).json({ error: "Invalid password for 21 CFR Part 11 electronic signature" });
            return;
          }
        }
      }

      const decisionRaw = String(body?.decision ?? "approved");
      const decision: "approved" | "changes_requested" | "rejected" =
        decisionRaw === "rejected"
          ? "rejected"
          : decisionRaw === "changes_requested"
            ? "changes_requested"
            : "approved";

      const updated = database.reviewSpaceEcoProposal({
        ecoId: String(params.ecoId ?? ""),
        spaceId: space.id,
        userId: req.user!.id,
        decision,
        role: derivedRole,
        intent: body?.intent ? String(body.intent) : undefined,
        signatureHex: body?.signatureHex ? String(body.signatureHex) : undefined,
        comment: body?.comment ? String(body.comment) : null,
      });
      if (!updated) {
        res.status(404).json({ error: "ECO proposal not found" });
        return;
      }
      send(200, { eco: updated, ecos: database.getSpaceEcoProposals(space.id) });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos/:ecoId/diff",
      summary: "Get code diff for a Space ECO proposal",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: ECO_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "ECO diff",
          schema: {
            type: "object",
            properties: {
              diff: { ...SPACE_ECO_DIFF_SCHEMA, required: true },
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
      const diff = database.getSpaceEcoDiff(space.id, String(params.ecoId ?? ""));
      if (!diff) {
        res.status(404).json({ error: "ECO proposal not found" });
        return;
      }
      send(200, { diff });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos/:ecoId/simulation",
      summary: "Get simulation verification results for a Space ECO",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: ECO_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "ECO simulation verification results",
          schema: {
            type: "object",
            properties: {
              simulation: { ...SPACE_ECO_SIMULATION_SCHEMA, required: true },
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
      const simulation = database.getSpaceEcoSimulation(space.id, String(params.ecoId ?? ""));
      if (!simulation) {
        res.status(404).json({ error: "ECO proposal not found" });
        return;
      }
      send(200, { simulation });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos/:ecoId/simulate",
      summary: "Run simulation verification for a Space ECO",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: ECO_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Updated ECO and simulation results",
          schema: {
            type: "object",
            properties: {
              eco: { ...SPACE_ECO_SCHEMA, required: true },
              simulation: { ...SPACE_ECO_SIMULATION_SCHEMA, required: true, nullable: true },
              ecos: { type: "array", required: true, items: SPACE_ECO_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ req, params, res, send }) => {
      try {
        const space = findSpaceOr404(database, req, res);
        if (!space) return;
        if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
          res.status(403).json({ error: "You do not have write access to run ECO simulations in this Space" });
          return;
        }
        const result = await database.reverifySpaceEcoSimulation(space.id, String(params.ecoId ?? ""));
        if (!result) {
          res.status(404).json({ error: "ECO proposal not found" });
          return;
        }
        send(200, { eco: result.eco, simulation: result.simulation, ecos: database.getSpaceEcoProposals(space.id) });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to reverify ECO simulation") });
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos/:ecoId/workflows",
      summary: "List discovered workflows and runs for a Space ECO",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: ECO_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Discovered workflow manifests and runs",
          schema: {
            type: "object",
            properties: {
              manifests: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    provider: { type: "string", required: true },
                    name: { type: "string", required: true },
                    filePath: { type: "string", required: true },
                    jobs: {
                      type: "array",
                      required: true,
                      items: {
                        type: "object",
                        properties: {
                          id: { type: "string", required: true },
                          name: { type: "string", required: true },
                          needs: { type: "array", required: true, items: { type: "string" } },
                          runsOn: { type: "string", required: true },
                          stepsCount: { type: "number", required: true },
                        },
                      },
                    },
                  },
                },
              },
              runs: { type: "array", required: true, items: SPACE_WORKFLOW_RUN_SCHEMA },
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
      const ecoId = String(params.ecoId ?? "");
      const eco = database.getSpaceEcoProposals(space.id).find((e) => e.id === ecoId);
      if (!eco) {
        res.status(404).json({ error: "ECO proposal not found" });
        return;
      }

      let manifests =
        space.git_repo_path && fs.existsSync(space.git_repo_path)
          ? discoverWorkflowsInRepo({
              repoPath: space.git_repo_path,
              ref: eco.source_branch,
            })
          : [];

      if (manifests.length === 0 && space.git_repo_path && fs.existsSync(space.git_repo_path)) {
        manifests = discoverWorkflowsInRepo({
          repoPath: space.git_repo_path,
          ref: eco.target_branch,
        });
      }

      const runs = database.getSpaceWorkflowRuns(space.id, eco.id);
      send(200, {
        manifests: manifests.map((m: WorkflowManifest) => ({
          provider: m.provider,
          name: m.name,
          filePath: m.filePath,
          jobs: Array.from(m.jobs.values()).map((j: WorkflowJob) => ({
            id: j.id,
            name: j.name,
            needs: j.needs,
            runsOn: j.runsOn,
            stepsCount: j.steps.length,
          })),
        })),
        runs,
      });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos/:ecoId/workflows/run",
      summary: "Run CI/CD workflows for a Space ECO",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: ECO_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          workflowFile: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Workflow run results",
          schema: {
            type: "object",
            properties: {
              eco: { ...SPACE_ECO_SCHEMA, required: true },
              runs: { type: "array", required: true, items: SPACE_WORKFLOW_RUN_SCHEMA },
              simulation: { ...SPACE_ECO_SIMULATION_SCHEMA, required: true, nullable: true },
              ecos: { type: "array", required: true, items: SPACE_ECO_SCHEMA },
            },
          } as const,
        },
      },
    },
    async ({ req, params, body, res, send }) => {
      try {
        const space = findSpaceOr404(database, req, res);
        if (!space) return;
        if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
          res.status(403).json({ error: "You do not have write access to run workflows in this Space" });
          return;
        }
        const ecoId = String(params.ecoId ?? "");
        const workflowFile = typeof body?.workflowFile === "string" ? body.workflowFile : undefined;
        const result = await database.runSpaceWorkflows(space.id, ecoId, workflowFile);
        if (!result) {
          res.status(404).json({ error: "ECO proposal or repository not found" });
          return;
        }
        if (result.simulation) {
          void postAutomatedSimulationCommentsIfConfigured({
            space,
            eco: result.eco,
            simulation: result.simulation,
            issues: database.getSpaceIssues(space.id),
          });
        }

        send(200, {
          eco: result.eco,
          runs: result.runs,
          simulation: result.simulation,
          ecos: database.getSpaceEcoProposals(space.id),
        });
      } catch (err: unknown) {
        res.status(500).json({ error: publicErrorMessage(err, "Failed to run space workflows") });
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos/:ecoId/workflows/external-report",
      summary: "Ingest external CI simulation report for a Space ECO",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: ECO_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          provider: { type: "string" },
          status: { type: "string" },
          workflowName: { type: "string" },
          workflowFile: { type: "string" },
          commitSha: { type: "string", nullable: true },
          ref: { type: "string" },
          jobs: { type: "array" },
          artifacts: { type: "array" },
          simulationSummary: { type: "object", properties: {}, additionalProperties: true },
          logs: { type: "string" },
        },
      } as const,
      responses: {
        200: {
          description: "Recorded external workflow report",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              runId: { type: "string", required: true },
              simulationGateStatus: { type: "string", enum: ["passed", "failed"] as const, required: true },
              eco: { ...SPACE_ECO_SCHEMA, required: true },
              simulation: { ...SPACE_ECO_SIMULATION_SCHEMA, required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;

      const webhookSecret = process.env["SPACE_WEBHOOK_SECRET"];
      const providedSecret = (req.headers["x-webhook-secret"] as string | undefined) || "";
      const hasValidSecret =
        Boolean(webhookSecret) &&
        providedSecret.length === webhookSecret!.length &&
        crypto.timingSafeEqual(Buffer.from(providedSecret, "utf-8"), Buffer.from(webhookSecret!, "utf-8"));

      if (!hasValidSecret) {
        const userId = req.user?.id;
        const isAdmin = req.user?.role === "admin" || req.user?.accountType === "admin";
        if (!userId) {
          res.status(401).json({ error: "Authentication or valid webhook secret required" });
          return;
        }
        if (!isAdmin && !database.canUserWriteSpace(space, userId, isAdmin)) {
          res.status(403).json({ error: "Forbidden: write access to space required" });
          return;
        }
      }

      const ecoId = String(params.ecoId ?? "");
      const eco = database.getSpaceEcoProposals(space.id).find((e) => e.id === ecoId);
      if (!eco) {
        res.status(404).json({ error: "ECO proposal not found" });
        return;
      }

      const provider = String(body?.provider || "github") as "github" | "gitlab" | "modelscript";
      const status = body?.status === "failed" ? "failed" : "passed";
      const workflowName = String(body?.workflowName || "External CI Pipeline");
      const workflowFile = String(
        body?.workflowFile || (provider === "gitlab" ? ".gitlab-ci.yml" : ".github/workflows/ci.yml"),
      );
      const commitSha = body?.commitSha ? String(body.commitSha) : null;
      const ref = body?.ref ? String(body.ref) : eco.source_branch;
      const jobs = Array.isArray(body?.jobs) ? body.jobs : [];
      const artifacts = Array.isArray(body?.artifacts) ? body.artifacts : [];
      const simulationSummary = body?.simulationSummary || {
        status,
        checkedAt: new Date().toISOString(),
        solver: "External CI Runner",
      };
      const logs = String(body?.logs || "");

      const run = database.createSpaceWorkflowRun({
        spaceId: space.id,
        ecoId: eco.id,
        provider,
        workflowFile,
        workflowName,
        triggerEvent: "external_report",
        commitSha: commitSha ?? null,
        ref,
        status,
        conclusion: status === "passed" ? "success" : "failure",
        jobs,
        artifacts,
        summary: simulationSummary,
        logs,
      });

      // Update ECO simulation gate from external report
      database.spaces.updateEcoProposalSimulationGate(space.id, eco.id, status, simulationSummary);

      const updatedEco = database.getSpaceEcoProposals(space.id).find((e) => e.id === eco.id)!;
      const simulation = database.getSpaceEcoSimulation(space.id, eco.id);

      if (simulation) {
        void postAutomatedSimulationCommentsIfConfigured({
          space,
          eco: updatedEco,
          simulation,
          issues: database.getSpaceIssues(space.id),
        });
      }

      send(200, {
        success: true,
        runId: run.id,
        simulationGateStatus: status,
        eco: updatedEco,
        simulation,
      });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/webhooks/:provider",
      summary: "Receive GitHub/GitLab CI webhook events for a Space",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          namespace: { type: "string", required: true },
          slug: { type: "string", required: true },
          provider: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {},
        additionalProperties: true,
      } as const,
      responses: {
        202: {
          description: "Webhook accepted",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              spaceId: { type: "string", required: true },
              ecoId: { type: "string", required: true, nullable: true },
              eventType: { type: "string", required: true },
              ciStatus: { type: "string", enum: ["pending", "running", "passed", "failed"] as const, required: true },
              runId: { type: "string", required: true, nullable: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      const provider = String(params.provider ?? "").toLowerCase();

      const expectedSecret =
        process.env["SPACE_WEBHOOK_SECRET"] ||
        (provider === "github" ? process.env["GITHUB_WEBHOOK_SECRET"] : process.env["GITLAB_WEBHOOK_SECRET"]);

      if (expectedSecret) {
        if (provider === "github") {
          const sig = String(req.headers["x-hub-signature-256"] || "");
          const rawPayload = req.rawBody ? req.rawBody.toString("utf-8") : JSON.stringify(body ?? {});
          const expectedSig = `sha256=${crypto.createHmac("sha256", expectedSecret).update(rawPayload).digest("hex")}`;
          if (
            sig.length !== expectedSig.length ||
            !crypto.timingSafeEqual(Buffer.from(sig, "utf-8"), Buffer.from(expectedSig, "utf-8"))
          ) {
            res.status(401).json({ error: "Invalid GitHub webhook signature" });
            return;
          }
        } else {
          const token = String(req.headers["x-gitlab-token"] || req.headers["x-webhook-secret"] || "");
          if (
            token.length !== expectedSecret.length ||
            !crypto.timingSafeEqual(Buffer.from(token, "utf-8"), Buffer.from(expectedSecret, "utf-8"))
          ) {
            res.status(401).json({ error: "Invalid webhook token" });
            return;
          }
        }
      } else if (process.env["NODE_ENV"] === "production") {
        const userId = req.user?.id;
        const isAdmin = req.user?.role === "admin" || req.user?.accountType === "admin";
        if (!userId || (!isAdmin && !database.canUserWriteSpace(space, userId, isAdmin))) {
          res.status(401).json({ error: "Webhook secret not configured and caller is not an authorized space writer" });
          return;
        }
      }

      const githubEvent = req.headers["x-github-event"] as string | undefined;
      const gitlabEvent = (req.headers["x-gitlab-event"] as string | undefined) || "";
      const payload = (body ?? {}) as Record<string, unknown>;

      const eventType = githubEvent || gitlabEvent || String(payload["event"] || "push");
      let commitSha: string | null = null;
      let ref: string | null = null;
      let ciStatus: "pending" | "running" | "passed" | "failed" = "passed";
      let workflowName = "CI Pipeline";
      let summary: Record<string, unknown> = {};

      if (provider === "github") {
        if (githubEvent === "check_run") {
          const cr = (payload["check_run"] || {}) as Record<string, unknown>;
          commitSha = cr["head_sha"] ? String(cr["head_sha"]) : null;
          const cs = (cr["check_suite"] || {}) as Record<string, unknown>;
          ref = cs["head_branch"] ? String(cs["head_branch"]) : null;
          workflowName = String(cr["name"] || "GitHub Check Run");

          const conclusion = String(cr["conclusion"] || "");
          const status = String(cr["status"] || "");
          if (status === "in_progress" || status === "queued") {
            ciStatus = "running";
          } else if (conclusion === "success") {
            ciStatus = "passed";
          } else {
            ciStatus = "failed";
          }

          const output = (cr["output"] || {}) as Record<string, unknown>;
          summary = {
            title: output["title"],
            summary: output["summary"],
            text: output["text"],
            conclusion,
          };
        } else if (githubEvent === "workflow_run") {
          const wr = (payload["workflow_run"] || {}) as Record<string, unknown>;
          commitSha = wr["head_sha"] ? String(wr["head_sha"]) : null;
          ref = wr["head_branch"] ? String(wr["head_branch"]) : null;
          workflowName = String(wr["name"] || "GitHub Workflow");
          const conclusion = String(wr["conclusion"] || "");
          const status = String(wr["status"] || "");
          if (status === "in_progress" || status === "queued") {
            ciStatus = "running";
          } else if (conclusion === "success") {
            ciStatus = "passed";
          } else {
            ciStatus = "failed";
          }
          summary = { conclusion, status };
        } else {
          ref = String(payload["ref"] || "").replace(/^refs\/heads\//, "");
          commitSha = payload["after"] ? String(payload["after"]) : null;
        }
      } else if (provider === "gitlab") {
        if (gitlabEvent.includes("Pipeline") || payload["object_attributes"]) {
          const attrs = (payload["object_attributes"] || {}) as Record<string, unknown>;
          ref = attrs["ref"] ? String(attrs["ref"]) : null;
          commitSha = attrs["sha"] ? String(attrs["sha"]) : null;
          const st = String(attrs["status"] || "");
          if (st === "running" || st === "pending") {
            ciStatus = "running";
          } else if (st === "success") {
            ciStatus = "passed";
          } else {
            ciStatus = "failed";
          }
          workflowName = "GitLab CI Pipeline";
          summary = { status: st, stages: attrs["stages"] };
        } else {
          ref = String(payload["ref"] || "").replace(/^refs\/heads\//, "");
          commitSha = payload["checkout_sha"] ? String(payload["checkout_sha"]) : null;
        }
      }

      // Match active ECO proposal for this ref or commit
      const eco = ref || commitSha ? database.findEcoByCommitOrBranch(space.id, ref || commitSha || "") : null;
      let runId: string | null = null;

      if (eco) {
        const run = database.createSpaceWorkflowRun({
          spaceId: space.id,
          ecoId: eco.id,
          provider: provider === "gitlab" ? "gitlab" : "github",
          workflowFile: provider === "gitlab" ? ".gitlab-ci.yml" : ".github/workflows/ci.yml",
          workflowName,
          triggerEvent: eventType,
          commitSha,
          ref: ref || eco.source_branch,
          status: ciStatus,
          conclusion: ciStatus === "passed" ? "success" : ciStatus === "failed" ? "failure" : null,
          summary,
        });
        runId = run.id;

        database.spaces.updateEcoProposalSimulationGate(space.id, eco.id, ciStatus, summary);
      }

      send(202, {
        success: true,
        spaceId: space.id,
        ecoId: eco?.id || null,
        eventType,
        ciStatus,
        runId,
      });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: ["/:namespace/:slug/ecos/:ecoId/impact", "/:namespace/:slug/ecos/:ecoId/blast-radius"],
      summary: "Get blast radius and requirement impact for a Space ECO",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: ECO_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "ECO impact analysis",
          schema: {
            type: "object",
            properties: {
              impact: { ...SPACE_ECO_IMPACT_SCHEMA, required: true },
              blastRadius: { ...SPACE_ECO_IMPACT_SCHEMA, required: true },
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
      const impact = database.getSpaceEcoBlastRadius(space.id, String(params.ecoId ?? ""));
      if (!impact) {
        res.status(404).json({ error: "ECO proposal not found" });
        return;
      }
      send(200, { impact, blastRadius: impact });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos/:ecoId/bom",
      summary: "Get declarative BOM delta for a Space ECO",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: ECO_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "ECO BOM delta",
          schema: {
            type: "object",
            properties: {
              bom: { ...SPACE_ECO_BOM_SCHEMA, required: true },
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
      const bom = database.getSpaceEcoBom(space.id, String(params.ecoId ?? ""));
      if (!bom) {
        res.status(404).json({ error: "ECO proposal not found" });
        return;
      }
      send(200, { bom });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/ecos/:ecoId/merge",
      summary: "Merge an approved Space ECO and generate release artifacts",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: ECO_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Merged ECO and generated release artifacts",
          schema: {
            type: "object",
            properties: {
              eco: { ...SPACE_ECO_SCHEMA, required: true },
              ecos: { type: "array", required: true, items: SPACE_ECO_SCHEMA },
              releaseTag: { type: "string", required: true },
              commitSha: { type: "string", required: true },
              aasxPackage: {
                type: "object",
                required: true,
                properties: {
                  filename: { type: "string", required: true },
                  assetId: { type: "string", required: true },
                  version: { type: "string", required: true },
                  submodels: { type: "array", required: true, items: { type: "string" } },
                },
              },
              ddpContainer: {
                type: "object",
                required: true,
                properties: {
                  filename: { type: "string", required: true },
                  standard: { type: "string", required: true },
                  manifestChecksum: { type: "string", required: true },
                },
              },
              announcementMessage: SPACE_MESSAGE_SCHEMA,
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "Forbidden: Write permission required to merge change order" });
        return;
      }

      try {
        const result = database.mergeSpaceEcoProposal({
          spaceId: space.id,
          ecoId: String(params.ecoId ?? ""),
          userId: req.user!.id,
        });
        send(200, { ...result, ecos: database.getSpaceEcoProposals(space.id) });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err || "Failed to merge ECO");
        res.status(400).json({ error: message });
      }
    },
  );

  return router;
}
