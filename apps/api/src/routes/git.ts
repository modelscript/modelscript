// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router, type NextFunction, type Request, type Response } from "express";
import type { LibraryDatabase } from "../database.js";
import type { GitMergeRequestItem } from "../interfaces/git-provider.js";
import { optionalAuth, requireAuth } from "../middleware/auth-middleware.js";
import { defaultApiLimiter } from "../middleware/rate-limiter.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { getGitProvider } from "../util/git-factory.js";
import { GitLabProvider, GitlabError, gitlabRequest } from "../util/gitlab.js";
import { publicErrorMessage } from "../util/http-error.js";
import { logger } from "../util/logger.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";

const GIT_MOUNT_PATHS = ["/api/v1/git", "/api/v1/gitlab"] as const;

const GIT_PROJECT_PARAMS_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true, description: "URL-encoded project ID, path, or repository URL." },
  },
} as const;

const GIT_TREE_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    name: { type: "string", required: true },
    type: { type: "string", enum: ["tree", "blob", "commit"] as const, required: true },
    path: { type: "string", required: true },
    mode: { type: "string" },
  },
} as const;

const GIT_COMMIT_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "string", required: true },
    short_id: { type: "string", required: true },
    title: { type: "string", required: true },
    created_at: { type: "string", required: true },
    author_name: { type: "string", required: true },
    author_email: { type: "string" },
    message: { type: "string", required: true },
  },
} as const;

const GIT_PIPELINE_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    iid: { type: "number", required: true },
    project_id: { type: "number", required: true },
    sha: { type: "string", required: true },
    ref: { type: "string", required: true },
    status: { type: "string", required: true },
    source: { type: "string", required: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
    web_url: { type: "string", required: true },
  },
} as const;

const GIT_JOB_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    status: { type: "string", required: true },
    stage: { type: "string", required: true },
    name: { type: "string", required: true },
    ref: { type: "string", required: true },
    tag: { type: "boolean", required: true },
    coverage: { type: "string", required: true, nullable: true },
    allow_failure: { type: "boolean", required: true },
    created_at: { type: "string", required: true },
    started_at: { type: "string", required: true },
    finished_at: { type: "string", required: true },
    duration: { type: "number", required: true },
  },
} as const;

const GIT_ISSUE_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    iid: { type: "number", required: true },
    project_id: { type: "number", required: true },
    title: { type: "string", required: true },
    description: { type: "string", required: true },
    state: { type: "string", required: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
    author: {
      type: "object",
      required: true,
      properties: {
        name: { type: "string", required: true },
        avatar_url: { type: "string", required: true, nullable: true },
      },
    },
  },
} as const;

const GIT_MERGE_REQUEST_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: { type: "number", required: true },
    iid: { type: "number", required: true },
    project_id: { type: "number" as "number" | "string", required: true },
    title: { type: "string", required: true },
    description: { type: "string", required: true },
    state: { type: "string", required: true },
    created_at: { type: "string", required: true },
    updated_at: { type: "string", required: true },
    source_branch: { type: "string", required: true },
    target_branch: { type: "string", required: true },
    web_url: { type: "string" },
    sha: { type: "string" },
    target_sha: { type: "string" },
    commits_ahead: { type: "number" },
    author: {
      type: "object",
      required: true,
      properties: {
        name: { type: "string", required: true },
        avatar_url: { type: "string", required: true, nullable: true },
      },
    },
  },
} as const;

function canonicalizeGitProjectId(rawParam: string): {
  lookupIds: string[];
  namespace: string;
  invalid: boolean;
} {
  let decoded = String(rawParam || "").trim();
  try {
    decoded = decodeURIComponent(decoded).trim();
  } catch {
    return { lookupIds: [], namespace: "", invalid: true };
  }
  if (!decoded || decoded.includes("\0")) {
    return { lookupIds: [], namespace: "", invalid: true };
  }

  if (/^https?:\/\//i.test(decoded)) {
    try {
      const parsed = new URL(decoded);
      const cleanPath = parsed.pathname
        .replace(/\/+/g, "/")
        .replace(/^\/+|\/+$/g, "")
        .replace(/\.git$/i, "");
      const parts = cleanPath.split("/").filter(Boolean);
      const invalid = parts.some((p) => p === "." || p === "..");
      const canonicalUrl = `${parsed.protocol}//${parsed.host}/${cleanPath}`;
      return {
        lookupIds: Array.from(new Set([cleanPath, canonicalUrl, decoded.replace(/\.git$/i, "")])).filter(Boolean),
        namespace: parts.length >= 2 ? parts[parts.length - 2] || "" : "",
        invalid,
      };
    } catch {
      return { lookupIds: [], namespace: "", invalid: true };
    }
  }

  if (decoded.startsWith("/") || /^[a-zA-Z]:[\\/]/.test(decoded)) {
    return { lookupIds: [], namespace: "", invalid: true };
  }

  const cleanId = decoded
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+|\/+$/g, "")
    .replace(/\.git$/i, "");
  const parts = cleanId.split("/").filter(Boolean);
  const invalid = parts.length === 0 || parts.some((p) => p === "." || p === "..");
  const normalized = parts.join("/");
  return {
    lookupIds: normalized ? [normalized] : [],
    namespace: parts.length >= 2 ? parts[0] || "" : "",
    invalid,
  };
}

function requireGitWriteAuth(req: Request, res: Response, next: NextFunction): void {
  if (process.env["NODE_ENV"] === "production") {
    requireAuth(req, res, next);
    return;
  }
  optionalAuth(req, res, next);
}

export function gitRouter(database?: LibraryDatabase): Router {
  const router = Router();
  router.use(defaultApiLimiter);
  router.use(requireGitWriteAuth);

  router.use("/projects/:id", (req: Request, res: Response, next: NextFunction) => {
    const { lookupIds, namespace, invalid } = canonicalizeGitProjectId(String(req.params["id"] || ""));
    if (invalid) {
      res.status(400).json({ error: "Invalid repository identifier" });
      return;
    }
    if (!database || !database.isOpen()) {
      next();
      return;
    }
    let matchedRepo: ReturnType<LibraryDatabase["getLinkedRepoById"]>;
    for (const candidateId of lookupIds) {
      matchedRepo = database.getLinkedRepoById(candidateId);
      if (matchedRepo) break;
    }
    const vis = (matchedRepo as { visibility?: string | undefined } | undefined)?.visibility;
    if (vis !== "private" && vis !== "internal") {
      next();
      return;
    }
    if (!req.user) {
      res.status(401).json({ error: "Authentication required to access private repository" });
      return;
    }
    const isAdmin = req.user.account_type === "admin" || req.user.accountType === "admin" || req.user.role === "admin";
    if (isAdmin) {
      next();
      return;
    }
    const effectiveNs = matchedRepo?.namespace || namespace;
    const ownerUser = effectiveNs ? database.getUserByUsername(effectiveNs) : undefined;
    const org = effectiveNs ? database.getOrganizationBySlug(effectiveNs.toLowerCase()) : undefined;
    const isOwner =
      (ownerUser !== undefined && req.user.id === ownerUser.id) ||
      (matchedRepo !== undefined && req.user.id === matchedRepo.user_id);
    const isOrgMember = org != null && Boolean(database.getOrganizationMemberRole(org.id, req.user.id));
    if (vis === "private" && !isOwner && !isOrgMember) {
      res.status(403).json({ error: "Forbidden: Repository is private" });
      return;
    }
    if (vis === "internal" && req.user.account_type === "community_federated" && !isOwner && !isOrgMember) {
      res
        .status(403)
        .json({ error: "Forbidden: Internal repository is restricted to organization and instance members" });
      return;
    }
    next();
  });

  /**
   * Get project metadata
   * Example: GET /api/v1/git/projects/modelscript%2Fcore
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id",
      summary: "Get Git project metadata",
      tags: ["git"],
      params: GIT_PROJECT_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Git project metadata",
          schema: {
            type: "object",
            properties: {},
            additionalProperties: true,
          } as const,
        },
      },
    },
    async ({ params, res, send }) => {
      try {
        const provider = getGitProvider(params.id);
        const project = (await provider.getProject(params.id)) as Record<string, unknown>;
        send(200, project);
      } catch (err: unknown) {
        if (err instanceof GitlabError) {
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("[GitRouter] Error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
        }
      }
    },
  );

  /**
   * Get repository tree
   * Example: GET /api/v1/git/projects/modelscript%2Fcore/repository/tree?ref=main&path=src
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id/repository/tree",
      summary: "Get repository file tree",
      tags: ["git"],
      params: GIT_PROJECT_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Branch, tag, or commit SHA (defaults to main)." },
          path: { type: "string", description: "Subdirectory path within the repository." },
        },
      } as const,
      responses: {
        200: {
          description: "Repository tree items",
          schema: {
            type: "array",
            items: GIT_TREE_ITEM_SCHEMA,
          } as const,
        },
      },
    },
    async ({ params, query, res, send }) => {
      try {
        const provider = getGitProvider(params.id);
        const ref = query.ref || "main";
        const path = query.path || "";
        const tree = await provider.getRepositoryTree(params.id, ref, path);
        send(200, tree);
      } catch (err: unknown) {
        if (err instanceof GitlabError) {
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("[GitRouter] Error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
        }
      }
    },
  );

  /**
   * Get raw file content
   * Example: GET /api/v1/git/projects/modelscript%2Fcore/repository/files/README.md/raw?ref=main
   */
  router.get("/projects/:id/repository/files/:file_path/raw", async (req, res) => {
    try {
      const provider = getGitProvider(req.params.id);
      const ref = (req.query["ref"] as string) || "main";
      const rawContent = await provider.getRepositoryFileRaw(req.params.id, req.params.file_path, ref);
      res.type("text/plain").send(rawContent);
    } catch (err: unknown) {
      if (err instanceof GitlabError) {
        res.status(err.status).json({ error: err.message });
      } else {
        logger.error("[GitRouter] Error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
      }
    }
  });

  /**
   * Get pre-image, post-image and ancestor blobs for a merge request file
   * Example: GET /api/v1/git/projects/modelscript%2Fcore/merge_requests/1/file_blobs?path=models/ChuaCircuit.mo
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id/merge_requests/:iid/file_blobs",
      summary: "Get pre-image and post-image blobs for a merge request file",
      tags: ["git"],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true, description: "URL-encoded project ID, path, or repository URL." },
          iid: { type: "string", required: true, description: "Merge request internal ID." },
        },
      } as const,
      query: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path within the repository." },
        },
      } as const,
      responses: {
        200: {
          description: "File blobs for merge request",
          schema: {
            type: "object",
            properties: {
              path: { type: "string", required: true },
              oldContent: { type: "string", required: true },
              newContent: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ params, query, res, send }) => {
      try {
        const projectId = params.id;
        const iid = Number(params.iid);
        const filePath = String(query.path || "");
        if (!filePath) {
          res.status(400).json({ error: "path query parameter is required" });
          return;
        }
        const provider = getGitProvider(projectId);
        const mrs = await provider.getMergeRequests(projectId).catch(() => []);
        const mr = mrs.find((m) => m.iid === iid);
        if (!mr) {
          res.status(404).json({ error: "Merge request not found" });
          return;
        }
        const [oldContent, newContent] = await Promise.all([
          provider.getRepositoryFileRaw(projectId, filePath, mr.target_branch).catch(() => ""),
          provider.getRepositoryFileRaw(projectId, filePath, mr.source_branch).catch(() => ""),
        ]);
        send(200, {
          path: filePath,
          oldContent,
          newContent,
        });
      } catch (err: unknown) {
        logger.error("[GitRouter] Merge request file blobs error", { error: err });
        res.status(500).json({ error: publicErrorMessage(err, "Failed to load merge request file blobs") });
      }
    },
  );

  /**
   * Get commits
   * Example: GET /api/v1/git/projects/modelscript%2Fcore/repository/commits?ref_name=main
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id/repository/commits",
      summary: "List repository commits",
      tags: ["git"],
      params: GIT_PROJECT_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          ref_name: { type: "string", description: "Branch, tag, or commit SHA (defaults to main)." },
        },
      } as const,
      responses: {
        200: {
          description: "Repository commits",
          schema: {
            type: "array",
            items: GIT_COMMIT_ITEM_SCHEMA,
          } as const,
        },
      },
    },
    async ({ params, query, res, send }) => {
      try {
        const provider = getGitProvider(params.id);
        const refName = query.ref_name || "main";
        const commits = await provider.getCommits(params.id, refName);
        send(200, commits);
      } catch (err: unknown) {
        if (err instanceof GitlabError) {
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("[GitRouter] Error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
        }
      }
    },
  );

  /**
   * Get pipelines
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id/pipelines",
      summary: "List CI/CD pipelines for a project",
      tags: ["git"],
      params: GIT_PROJECT_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Branch or tag ref (defaults to main)." },
        },
      } as const,
      responses: {
        200: {
          description: "Project pipelines",
          schema: {
            type: "array",
            items: GIT_PIPELINE_ITEM_SCHEMA,
          } as const,
        },
      },
    },
    async ({ params, query, res, send }) => {
      try {
        const provider = getGitProvider(params.id);
        const ref = query.ref || "main";
        const pipelines = await provider.getPipelines(params.id, ref);
        send(200, pipelines);
      } catch (err: unknown) {
        if (err instanceof GitlabError) {
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("[GitRouter] Error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
        }
      }
    },
  );

  /**
   * Get pipeline jobs
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id/pipelines/:pipeline_id/jobs",
      summary: "List jobs for a CI/CD pipeline",
      tags: ["git"],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true, description: "URL-encoded project ID, path, or repository URL." },
          pipeline_id: { type: "string", required: true, description: "Pipeline ID." },
        },
      } as const,
      responses: {
        200: {
          description: "Pipeline jobs",
          schema: {
            type: "array",
            items: GIT_JOB_ITEM_SCHEMA,
          } as const,
        },
      },
    },
    async ({ params, res, send }) => {
      try {
        const provider = getGitProvider(params.id);
        const jobs = await provider.getPipelineJobs(params.id, params.pipeline_id);
        send(200, jobs);
      } catch (err: unknown) {
        if (err instanceof GitlabError) {
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("[GitRouter] Error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
        }
      }
    },
  );

  /**
   * Get issues
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id/issues",
      summary: "List project issues",
      tags: ["git"],
      params: GIT_PROJECT_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Project issues",
          schema: {
            type: "array",
            items: GIT_ISSUE_ITEM_SCHEMA,
          } as const,
        },
      },
    },
    async ({ params, res, send }) => {
      try {
        const provider = getGitProvider(params.id);
        const issues = await provider.getIssues(params.id);
        send(200, issues);
      } catch (err: unknown) {
        if (err instanceof GitlabError) {
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("[GitRouter] Error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
        }
      }
    },
  );

  /**
   * Create an issue
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id/issues",
      summary: "Create a project issue",
      tags: ["git"],
      security: AUTH_SECURITY,
      middleware: [requireGitWriteAuth],
      params: GIT_PROJECT_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          title: { type: "string", description: "Issue title." },
          description: { type: "string", description: "Issue description." },
        },
        additionalProperties: true,
      } as const,
      responses: {
        200: {
          description: "Created project issue",
          schema: GIT_ISSUE_ITEM_SCHEMA,
        },
      },
    },
    async ({ params, body, res, send }) => {
      try {
        const projectId = params.id;
        const provider = getGitProvider(projectId);
        const issue = await provider.createIssue(projectId, body);
        send(200, issue);
      } catch (err: unknown) {
        if (err instanceof GitlabError) {
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("[GitRouter] Error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
        }
      }
    },
  );

  /**
   * Get merge requests
   */
  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id/merge_requests",
      summary: "List project merge requests",
      tags: ["git"],
      params: GIT_PROJECT_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Project merge requests",
          schema: {
            type: "array",
            items: GIT_MERGE_REQUEST_ITEM_SCHEMA,
          } as const,
        },
      },
    },
    async ({ params, res, send }) => {
      try {
        const projectId = params.id;
        const provider = getGitProvider(projectId);
        if (provider instanceof GitLabProvider && process.env["GITLAB_TOKEN"]) {
          const mrs = await provider.getMergeRequests(projectId);
          send(200, mrs);
          return;
        }

        const providerMrs = await provider.getMergeRequests(projectId).catch(() => []);
        if (database && database.isOpen()) {
          const rows = database.libraryRegistry.listLocalMergeRequests(projectId);
          if (rows.length > 0) {
            const byIid = new Map<number, GitMergeRequestItem>();
            for (const row of rows) {
              byIid.set(row.iid, {
                id: row.id,
                iid: row.iid,
                project_id: row.project_id,
                title: row.title,
                description: row.description,
                state: row.state,
                created_at: row.created_at,
                updated_at: row.updated_at,
                source_branch: row.source_branch,
                target_branch: row.target_branch,
                web_url: row.web_url,
                ...(row.sha ? { sha: row.sha } : {}),
                ...(row.target_sha ? { target_sha: row.target_sha } : {}),
                ...(row.commits_ahead !== null ? { commits_ahead: row.commits_ahead } : {}),
                author: {
                  name: row.author_name,
                  avatar_url: null,
                },
              });
            }
            for (const mr of providerMrs) {
              if (!byIid.has(mr.iid)) {
                byIid.set(mr.iid, mr);
              }
            }
            send(200, Array.from(byIid.values()));
            return;
          }
        }

        send(200, providerMrs);
      } catch (err: unknown) {
        if (err instanceof GitlabError) {
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("[GitRouter] Error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
        }
      }
    },
  );

  /**
   * Create a merge request
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: GIT_MOUNT_PATHS,
      path: "/projects/:id/merge_requests",
      summary: "Create a project merge request",
      tags: ["git"],
      security: AUTH_SECURITY,
      middleware: [requireGitWriteAuth],
      params: GIT_PROJECT_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          title: { type: "string", required: true, description: "Merge request title." },
          description: { type: "string", description: "Merge request description." },
          source_branch: { type: "string", required: true, description: "Source branch name." },
          target_branch: { type: "string", required: true, description: "Target branch name." },
        },
      } as const,
      responses: {
        201: {
          description: "Created merge request",
          schema: GIT_MERGE_REQUEST_ITEM_SCHEMA,
        },
      },
    },
    async ({ req, params, body, res, send }) => {
      try {
        const projectId = params.id;
        const { title, description, source_branch, target_branch } = body ?? {};
        if (!title || !source_branch || !target_branch) {
          res.status(400).json({ error: "title, source_branch, and target_branch are required" });
          return;
        }

        const provider = getGitProvider(projectId);
        if (provider instanceof GitLabProvider && process.env["GITLAB_TOKEN"]) {
          const encodedId = encodeURIComponent(projectId);
          const mr = await gitlabRequest<GitMergeRequestItem>(`/projects/${encodedId}/merge_requests`, {
            method: "POST",
            body: JSON.stringify({
              title,
              description: description || "",
              source_branch,
              target_branch,
            }),
          });
          send(201, mr);
          return;
        }

        const authorName =
          (req as { user?: { username?: string | undefined } | undefined }).user?.username || "Anonymous";
        const localProvider = provider.createMergeRequest ? provider : getGitProvider(`${projectId}.git`);
        const created: GitMergeRequestItem = localProvider.createMergeRequest
          ? await localProvider.createMergeRequest(projectId, {
              title,
              description: description || "",
              source_branch,
              target_branch,
              author_name: authorName,
            })
          : {
              id: Date.now(),
              iid: 1,
              project_id: projectId,
              title,
              description: description || "",
              state: "opened",
              created_at: new Date().toISOString(),
              updated_at: new Date().toISOString(),
              source_branch,
              target_branch,
              web_url: `${projectId}/-/merge_requests/1`,
              author: { name: authorName, avatar_url: null },
            };

        if (database && database.isOpen()) {
          database.libraryRegistry.upsertLocalMergeRequest({
            id: created.id,
            iid: created.iid,
            projectId: String(created.project_id),
            title: created.title,
            description: created.description,
            state: created.state,
            createdAt: created.created_at,
            updatedAt: created.updated_at,
            sourceBranch: created.source_branch,
            targetBranch: created.target_branch,
            webUrl: created.web_url || `${projectId}/-/merge_requests/${created.iid}`,
            sha: created.sha ?? null,
            targetSha: created.target_sha ?? null,
            commitsAhead: created.commits_ahead ?? null,
            authorName: created.author.name,
          });
        }

        send(201, created);
      } catch (err: unknown) {
        if (err instanceof GitlabError) {
          res.status(err.status).json({ error: err.message });
        } else {
          logger.error("[GitRouter] Error", { error: err });
          res.status(500).json({ error: publicErrorMessage(err, "Failed to process Git request") });
        }
      }
    },
  );

  return router;
}
