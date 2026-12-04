// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Request, type Response, type Router } from "express";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { LocalGitVaultService, normalizeGitFilePath, sanitizeGitRef } from "../../services/local-git-vault.js";
import {
  commitFilesToBareGitVault,
  ensureSpaceGitVaultInitialized,
  generateStarterFilesForSpace,
} from "../../services/spaces/space-git-vault.js";
import { gitSubprocessEnv } from "../../util/git-hardening.js";
import { LocalGitProvider } from "../../util/local-git.js";
import {
  findSpaceOr404,
  isCallerAdmin,
  resolveSpaceBareRepoPath,
  SPACE_AUTH_SECURITY,
  SPACE_PARAMS_SCHEMA,
} from "./space-helpers.js";

export function createVaultAndFilesRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  const localGitProvider = new LocalGitProvider();
  const localGitVault = new LocalGitVaultService();

  // ── Semantic Autocomplete (`#doc:`, `#eco:`, `#channel`, `@member`) ─────────

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/autocomplete",
      summary: "Autocomplete Space docs, channels, ECOs, and members",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          q: { type: "string", description: "Autocomplete query string." },
        },
      } as const,
      responses: {
        200: {
          description: "Matching entity suggestions",
          schema: {
            type: "object",
            properties: {
              suggestions: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    kind: { type: "string", enum: ["doc", "channel", "eco", "member"] as const, required: true },
                    id: { type: "string", required: true },
                    label: { type: "string", required: true },
                    reference: { type: "string", required: true },
                    subtitle: { type: "string", required: true },
                  },
                },
              },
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
      const q = typeof query.q === "string" ? query.q : "";
      send(200, { suggestions: database.autocompleteSpaceEntities(space.id, q) });
    },
  );

  // ── Native Git Vault Inspection (Code, Tree, Files, Commits, Branches) ──────

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/tree",
      summary: "Get Space Git vault directory tree",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Git branch or commit ref." },
          path: { type: "string", description: "Subdirectory path inside repository." },
          recursive: { type: "string", description: "Return recursive file tree ('true')." },
        },
      } as const,
      responses: {
        200: {
          description: "Repository tree entries",
          schema: {
            type: "object",
            properties: {
              tree: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    id: { type: "string", required: true },
                    name: { type: "string", required: true },
                    type: { type: "string", enum: ["tree", "blob", "commit"] as const, required: true },
                    path: { type: "string", required: true },
                    mode: { type: "string" },
                  },
                },
              },
              ref: { type: "string", required: true },
              path: { type: "string", required: true },
              empty: { type: "boolean" },
            },
          } as const,
        },
      },
    },
    async ({ req, query, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to view this Space" });
        return;
      }

      const defaultBranch = space.default_branch || "main";
      const ref = sanitizeGitRef(query.ref, defaultBranch);
      const rawSubpath = typeof query.path === "string" ? query.path.trim() : "";
      const normalizedSubpath =
        rawSubpath && rawSubpath !== "/" && rawSubpath !== "." ? normalizeGitFilePath(rawSubpath) : "";
      if (normalizedSubpath === null) {
        send(200, { tree: [], ref, path: rawSubpath, empty: true });
        return;
      }
      const recursive = query.recursive === "true";

      const bareRepoPath = resolveSpaceBareRepoPath(database, localGitVault, space);
      if (bareRepoPath) {
        const result = localGitVault.readGitTree(bareRepoPath, ref, defaultBranch);
        if (!result) {
          send(200, { tree: [], ref, path: rawSubpath, empty: true });
          return;
        }
        const prefix = normalizedSubpath ? `${normalizedSubpath}/` : "";
        const tree = result.tree
          .filter((entry) => {
            if (prefix) {
              if (!entry.path.startsWith(prefix)) return false;
              const rel = entry.path.slice(prefix.length);
              return recursive ? entry.type !== "tree" : !rel.includes("/");
            }
            return recursive ? entry.type !== "tree" : !entry.path.includes("/");
          })
          .map((entry) => ({
            id: entry.sha,
            name: path.posix.basename(entry.path),
            type: entry.type,
            path: entry.path,
            mode: entry.mode,
          }));
        send(200, { tree, ref, path: rawSubpath });
        return;
      }

      try {
        const targetId = `${space.owner_namespace}/${space.slug}`;
        const tree = await localGitProvider.getRepositoryTree(targetId, ref, normalizedSubpath, recursive);
        send(200, { tree, ref, path: rawSubpath });
      } catch {
        // Empty or newly initialized repository with no commits yet
        send(200, { tree: [], ref, path: rawSubpath, empty: true });
      }
    },
  );

  router.get("/:namespace/:slug/files/raw", optionalAuth, async (req: Request, res: Response): Promise<void> => {
    const space = findSpaceOr404(database, req, res);
    if (!space) return;
    if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
      res.status(403).json({ error: "You do not have permission to view this Space" });
      return;
    }

    const filePath = typeof req.query["path"] === "string" ? req.query["path"] : "";
    if (!filePath) {
      res.status(400).json({ error: "Missing file path query parameter" });
      return;
    }
    const normalizedPath = normalizeGitFilePath(filePath);
    if (!normalizedPath) {
      res.status(404).json({ error: "Invalid repository file path" });
      return;
    }
    const defaultBranch = space.default_branch || "main";
    const ref = sanitizeGitRef(req.query["ref"], defaultBranch);

    const bareRepoPath = resolveSpaceBareRepoPath(database, localGitVault, space);
    if (bareRepoPath) {
      const fileResult = localGitVault.readGitFileContent(bareRepoPath, normalizedPath, ref, defaultBranch);
      if (!fileResult) {
        res.status(404).json({ error: "File not found" });
        return;
      }
      res.type("text/plain").send(Buffer.from(fileResult.content, "base64").toString("utf-8"));
      return;
    }

    try {
      const targetId = `${space.owner_namespace}/${space.slug}`;
      const content = await localGitProvider.getRepositoryFileRaw(targetId, normalizedPath, ref);
      res.type("text/plain").send(content);
    } catch (err: unknown) {
      res.status(404).json({ error: err instanceof Error ? err.message : "File not found" });
    }
  });

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/commits",
      summary: "List Space Git vault commits",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          ref: { type: "string", description: "Git branch or commit ref." },
        },
      } as const,
      responses: {
        200: {
          description: "Commit history",
          schema: {
            type: "object",
            properties: {
              commits: {
                type: "array",
                required: true,
                items: {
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
                },
              },
            },
          } as const,
        },
      },
    },
    async ({ req, query, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to view this Space" });
        return;
      }

      const ref = sanitizeGitRef(query.ref, space.default_branch || "main");
      const bareRepoPath = resolveSpaceBareRepoPath(database, localGitVault, space);
      if (bareRepoPath) {
        const commits = localGitVault.readGitCommits(bareRepoPath, ref, 100).map((c) => ({
          id: c.sha,
          short_id: c.sha.substring(0, 8),
          title: c.message,
          created_at: new Date(c.authoredAt).toISOString(),
          author_name: c.authorName,
          author_email: c.authorEmail,
          message: c.message,
        }));
        send(200, { commits });
        return;
      }

      try {
        const targetId = `${space.owner_namespace}/${space.slug}`;
        const commits = await localGitProvider.getCommits(targetId, ref);
        send(200, { commits });
      } catch {
        send(200, { commits: [] });
      }
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/branches",
      summary: "List Space Git vault branches",
      tags: ["spaces"],
      middleware: [optionalAuth],
      params: SPACE_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Git branches",
          schema: {
            type: "object",
            properties: {
              branches: {
                type: "array",
                required: true,
                items: {
                  type: "object",
                  properties: {
                    name: { type: "string", required: true },
                    default: { type: "boolean", required: true },
                    commit: {
                      type: "object",
                      properties: {
                        id: { type: "string", required: true },
                      },
                    },
                  },
                },
              },
            },
          } as const,
        },
      },
    },
    async ({ req, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to view this Space" });
        return;
      }

      const bareRepoPath = resolveSpaceBareRepoPath(database, localGitVault, space);
      if (bareRepoPath) {
        try {
          const out = execFileSync(
            "git",
            ["-C", bareRepoPath, "for-each-ref", "--format=%(refname:short)\t%(objectname)\t%(HEAD)", "refs/heads"],
            { env: gitSubprocessEnv(), encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] },
          ).trim();
          const defaultBranch = space.default_branch || "main";
          const branches = out
            ? out
                .split("\n")
                .filter(Boolean)
                .map((line) => {
                  const [name = "", sha = "", headMark = ""] = line.split("\t");
                  return {
                    name,
                    default: headMark === "*" || name === defaultBranch,
                    ...(sha ? { commit: { id: sha } } : {}),
                  };
                })
            : [];
          send(200, {
            branches: branches.length > 0 ? branches : [{ name: defaultBranch, default: true }],
          });
          return;
        } catch {
          // Fall through to LocalGitProvider
        }
      }

      try {
        const targetId = `${space.owner_namespace}/${space.slug}`;
        const branches = await localGitProvider.getBranches(targetId);
        send(200, {
          branches: branches.length > 0 ? branches : [{ name: space.default_branch || "main", default: true }],
        });
      } catch {
        send(200, { branches: [{ name: space.default_branch || "main", default: true }] });
      }
    },
  );

  /**
   * POST /api/v1/spaces/:namespace/:slug/init-template
   * Populates starter domain models, package.mo, and README.md into the Space's Git Vault.
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/init-template",
      summary: "Initialize Space Git vault with starter domain template",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth],
      params: SPACE_PARAMS_SCHEMA,
      responses: {
        200: {
          description: "Template commit result",
          schema: {
            type: "object",
            properties: {
              ok: { type: "boolean", required: true },
              commitSha: { type: "string", required: true, nullable: true },
              branch: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    async ({ req, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserWriteSpace(space, req.user?.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have permission to modify this Space" });
        return;
      }

      const vault = ensureSpaceGitVaultInitialized({
        dbDir: database.dbDir,
        namespace: space.owner_namespace,
        slug: space.slug,
        name: space.name,
        domainPreset: space.domain_preset,
        defaultBranch: space.default_branch || "main",
      });
      const repoPath = vault.repoPath;
      if (!repoPath) {
        res.status(500).json({ error: "Unable to resolve space Git repository path" });
        return;
      }

      const starterFiles = generateStarterFilesForSpace(
        space.name,
        space.owner_namespace,
        space.slug,
        space.domain_preset,
      );
      const branch = space.default_branch || "main";
      const commitSha = commitFilesToBareGitVault({
        repoPath,
        branch,
        message: "feat: initialize Space Git Vault with starter domain models and README",
        authorName: req.user?.username || "ModelScript Space Engineer",
        authorEmail: req.user?.email || "engineer@modelscript.org",
        files: starterFiles,
      });

      send(200, { ok: true, commitSha, branch });
    },
  );

  /**
   * GET /api/v1/spaces/:namespace/:slug/packages/:filename
   * Download a generated PLM package (AASX, ProSTEP DDP, or FMU) for a Space.
   */
  router.get("/:namespace/:slug/packages/:filename", optionalAuth, (req: Request, res: Response): void => {
    const space = findSpaceOr404(database, req, res);
    if (!space) return;
    if (!database.canUserViewSpace(space, req.user?.id, isCallerAdmin(req))) {
      res.status(403).json({ error: "You do not have permission to view this Space" });
      return;
    }

    const filename = String(req.params["filename"] ?? "");
    const cleanFilename = path.basename(filename);
    const filePath = path.join(database.dbDir, "packages", space.id, cleanFilename);
    if (!fs.existsSync(filePath)) {
      res.status(404).json({ error: "Package file not found" });
      return;
    }
    res.download(filePath, cleanFilename);
  });

  return router;
}
