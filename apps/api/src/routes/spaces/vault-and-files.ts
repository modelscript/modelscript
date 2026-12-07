// SPDX-License-Identifier: AGPL-3.0-or-later

import { Router as createRouter, type Request, type Response, type Router } from "express";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import type { LibraryDatabase } from "../../database.js";
import { optionalAuth, requireAuth } from "../../middleware/auth-middleware.js";
import { registerTypedRoute } from "../../middleware/typed-route.js";
import { LocalGitVaultService, normalizeGitFilePath, sanitizeGitRef } from "../../services/local-git-vault.js";
import {
  assertSafeGitRef,
  commitFilesToBareGitVault,
  ensureSpaceGitVaultInitialized,
  generateStarterFilesForSpace,
  importExternalGitRepoToSpaceVault,
  syncSpaceUpstreamGitRepo,
} from "../../services/spaces/space-git-vault.js";
import { gitSubprocessEnv } from "../../util/git-hardening.js";
import { LocalGitProvider } from "../../util/local-git.js";
import { assertSafePublicUrl } from "../../util/ssrf.js";
import {
  createExpensiveSpaceActionLimiter,
  findSpaceOr404,
  isCallerAdmin,
  resolveSpaceBareRepoPath,
  SPACE_AUTH_SECURITY,
  SPACE_PARAMS_SCHEMA,
  type SpaceRecord,
} from "./space-helpers.js";

function resolveVaultSelection(
  database: LibraryDatabase,
  localGitVault: LocalGitVaultService,
  space: SpaceRecord,
  rawVault: unknown,
): { isMeta: boolean; repoPath: string | null } {
  const vaultParam = typeof rawVault === "string" ? rawVault.trim().toLowerCase() : "";
  if (vaultParam === "meta") {
    const metaPath =
      space.meta_git_repo_path && fs.existsSync(space.meta_git_repo_path) ? space.meta_git_repo_path : null;
    return { isMeta: true, repoPath: metaPath };
  }
  return { isMeta: false, repoPath: resolveSpaceBareRepoPath(database, localGitVault, space) };
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) {
      return true;
    }
  }
  return false;
}

function validateImportRepoSourceUrl(rawUrl: string): { sourceUrl: string; allowLocalProtocol: boolean } {
  const sourceUrl = rawUrl.trim();
  if (
    !sourceUrl ||
    sourceUrl.startsWith("-") ||
    hasControlChars(sourceUrl) ||
    /^[a-zA-Z0-9+.-]+::/i.test(sourceUrl) ||
    /\bext::/i.test(sourceUrl)
  ) {
    throw new Error("Invalid or unsafe sourceUrl for repository import");
  }
  if (sourceUrl.toLowerCase().startsWith("https://")) {
    assertSafePublicUrl(sourceUrl);
    return { sourceUrl, allowLocalProtocol: false };
  }
  if (process.env["NODE_ENV"] === "test") {
    if (sourceUrl.toLowerCase().startsWith("file://")) {
      const parsed = new URL(sourceUrl);
      if (parsed.protocol !== "file:") {
        throw new Error("Invalid file:// URL");
      }
      const fsPath = fileURLToPath(parsed);
      if (!fs.existsSync(fsPath) || !fs.statSync(fsPath).isDirectory()) {
        throw new Error("Local file:// repository directory does not exist");
      }
      return { sourceUrl, allowLocalProtocol: true };
    }
    if (
      !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(sourceUrl) &&
      fs.existsSync(sourceUrl) &&
      fs.statSync(sourceUrl).isDirectory()
    ) {
      return { sourceUrl, allowLocalProtocol: true };
    }
  }
  throw new Error("Invalid or unsafe sourceUrl for repository import");
}

export function createVaultAndFilesRouter(database: LibraryDatabase): Router {
  const router = createRouter();
  const expensiveActionLimiter = createExpensiveSpaceActionLimiter();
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
      const q = typeof query.q === "string" ? query.q : "";
      send(200, { suggestions: database.autocompleteSpaceEntities(space.id, q, true) });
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
          vault: { type: "string", description: "Target Git vault ('primary' or 'meta')." },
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

      const vault = resolveVaultSelection(database, localGitVault, space, query.vault);
      if (vault.isMeta && !vault.repoPath) {
        send(200, { tree: [], ref, path: rawSubpath, empty: true });
        return;
      }
      if (vault.repoPath) {
        const result = localGitVault.readGitTree(vault.repoPath, ref, defaultBranch);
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

    const vault = resolveVaultSelection(database, localGitVault, space, req.query["vault"]);
    if (vault.isMeta && !vault.repoPath) {
      res.status(404).json({ error: "Space meta Git vault not found" });
      return;
    }
    if (vault.repoPath) {
      const fileResult = localGitVault.readGitFileContent(vault.repoPath, normalizedPath, ref, defaultBranch);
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
          vault: { type: "string", description: "Target Git vault ('primary' or 'meta')." },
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

      const ref = sanitizeGitRef(query.ref, space.default_branch || "main");
      const vault = resolveVaultSelection(database, localGitVault, space, query.vault);
      if (vault.isMeta && !vault.repoPath) {
        send(200, { commits: [] });
        return;
      }
      if (vault.repoPath) {
        const commits = localGitVault.readGitCommits(vault.repoPath, ref, 100).map((c) => ({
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
      query: {
        type: "object",
        properties: {
          vault: { type: "string", description: "Target Git vault ('primary' or 'meta')." },
        },
      } as const,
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
    async ({ req, query, res, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;

      const vault = resolveVaultSelection(database, localGitVault, space, query.vault);
      if (vault.isMeta && !vault.repoPath) {
        send(200, { branches: [] });
        return;
      }
      if (vault.repoPath) {
        try {
          const out = execFileSync(
            "git",
            ["-C", vault.repoPath, "for-each-ref", "--format=%(refname:short)\t%(objectname)\t%(HEAD)", "refs/heads"],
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
          if (vault.isMeta) {
            send(200, { branches: [] });
            return;
          }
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
      middleware: [requireAuth, expensiveActionLimiter],
      params: SPACE_PARAMS_SCHEMA,
      query: {
        type: "object",
        properties: {
          vault: { type: "string", description: "Target Git vault ('primary' or 'meta')." },
        },
      } as const,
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
   * POST /api/v1/spaces/:namespace/:slug/import-repo
   * Imports an external Git repository into the Space's primary Git Vault while preserving
   * the dedicated sidecar Meta Git Vault (`<slug>.space.git`).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/import-repo",
      summary: "Import external Git repository into Space primary Git vault",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth, expensiveActionLimiter],
      validateRequestBody: true,
      params: SPACE_PARAMS_SCHEMA,
      body: {
        type: "object",
        required: ["sourceUrl"],
        properties: {
          sourceUrl: { type: "string", required: true, minLength: 1, description: "External Git repository URL." },
          defaultBranch: { type: "string", description: "Optional default branch to activate after import." },
        },
      } as const,
      responses: {
        200: {
          description: "Import result",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              defaultBranch: { type: "string", required: true },
              headCommitSha: { type: "string", required: true },
              sidecarPreserved: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserAdminSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have admin permission to import a repository into this Space" });
        return;
      }

      let validated: { sourceUrl: string; allowLocalProtocol: boolean };
      try {
        validated = validateImportRepoSourceUrl(String(body.sourceUrl ?? ""));
      } catch (err: unknown) {
        res.status(400).json({
          error: err instanceof Error ? err.message : "Invalid or unsafe sourceUrl",
        });
        return;
      }

      let requestedBranch: string | undefined;
      if (typeof body.defaultBranch === "string" && body.defaultBranch.trim()) {
        try {
          requestedBranch = assertSafeGitRef(body.defaultBranch.trim(), "defaultBranch");
        } catch {
          res.status(400).json({ error: "Invalid defaultBranch git ref" });
          return;
        }
      }

      let imported: { repoPath: string; defaultBranch: string; headCommitSha: string };
      try {
        imported = importExternalGitRepoToSpaceVault({
          dbDir: database.dbDir,
          namespace: space.owner_namespace,
          slug: space.slug,
          sourceUrl: validated.sourceUrl,
          defaultBranch: requestedBranch,
          allowLocalProtocol: validated.allowLocalProtocol,
        });
      } catch (err: unknown) {
        res.status(400).json({
          error: err instanceof Error ? err.message : "Failed to import external Git repository",
        });
        return;
      }

      database.spaces.updateSpaceGitRepoPath(space.id, imported.repoPath, imported.defaultBranch);
      const lastSyncedAt = new Date().toISOString();
      database.updateSpace(space.id, {
        settings: {
          ...(space.settings ?? {}),
          upstreamUrl: validated.sourceUrl,
          lastSyncedAt,
        },
      });

      send(200, {
        success: true,
        defaultBranch: imported.defaultBranch,
        headCommitSha: imported.headCommitSha,
        sidecarPreserved: Boolean(space.meta_git_repo_path),
      });
    },
  );

  /**
   * POST /api/v1/spaces/:namespace/:slug/sync-upstream
   * Fetches updates from an upstream Git repository into the Space's primary Git Vault (`<slug>.git`)
   * while preserving the dedicated sidecar Meta Git Vault (`<slug>.space.git`).
   */
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1/spaces",
      path: "/:namespace/:slug/sync-upstream",
      summary: "Sync Space primary Git vault from upstream repository",
      tags: ["spaces"],
      security: SPACE_AUTH_SECURITY,
      middleware: [requireAuth, expensiveActionLimiter],
      validateRequestBody: true,
      params: SPACE_PARAMS_SCHEMA,
      body: {
        type: "object",
        properties: {
          sourceUrl: { type: "string", description: "Optional upstream Git repository URL." },
          defaultBranch: { type: "string", description: "Optional default branch to activate after sync." },
        },
      } as const,
      responses: {
        200: {
          description: "Sync result",
          schema: {
            type: "object",
            properties: {
              success: { type: "boolean", required: true },
              defaultBranch: { type: "string", required: true },
              headCommitSha: { type: "string", required: true },
              lastSyncedAt: { type: "string", required: true },
              sidecarPreserved: { type: "boolean", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, res, body, send }) => {
      const space = findSpaceOr404(database, req, res);
      if (!space) return;
      if (!database.canUserAdminSpace(space, req.user!.id, isCallerAdmin(req))) {
        res.status(403).json({ error: "You do not have admin permission to sync this Space repository" });
        return;
      }

      const rawSettingsUpstream = (space.settings as Record<string, unknown> | undefined)?.["upstreamUrl"];
      const storedUpstream = typeof rawSettingsUpstream === "string" ? rawSettingsUpstream.trim() : "";
      const bodySourceUrl = typeof body?.sourceUrl === "string" ? body.sourceUrl.trim() : "";
      const rawSourceUrl = bodySourceUrl || storedUpstream;
      if (!rawSourceUrl) {
        res.status(400).json({ error: "Missing upstream sourceUrl (provide sourceUrl or import a repository first)" });
        return;
      }

      let validated: { sourceUrl: string; allowLocalProtocol: boolean };
      try {
        validated = validateImportRepoSourceUrl(rawSourceUrl);
      } catch (err: unknown) {
        res.status(400).json({
          error: err instanceof Error ? err.message : "Invalid or unsafe sourceUrl",
        });
        return;
      }

      let requestedBranch: string | undefined;
      if (typeof body?.defaultBranch === "string" && body.defaultBranch.trim()) {
        try {
          requestedBranch = assertSafeGitRef(body.defaultBranch.trim(), "defaultBranch");
        } catch {
          res.status(400).json({ error: "Invalid defaultBranch git ref" });
          return;
        }
      }

      const repoPath = resolveSpaceBareRepoPath(database, localGitVault, space);
      if (!repoPath || !fs.existsSync(repoPath)) {
        res.status(400).json({ error: "Primary Space Git repository does not exist on disk" });
        return;
      }

      let synced: { repoPath: string; defaultBranch: string; headCommitSha: string };
      try {
        synced = syncSpaceUpstreamGitRepo({
          repoPath,
          upstreamUrl: validated.sourceUrl,
          defaultBranch: requestedBranch ?? space.default_branch,
          allowLocalProtocol: validated.allowLocalProtocol,
        });
      } catch (err: unknown) {
        res.status(400).json({
          error: err instanceof Error ? err.message : "Failed to sync upstream Git repository",
        });
        return;
      }

      const lastSyncedAt = new Date().toISOString();
      database.updateSpace(space.id, {
        settings: {
          ...(space.settings ?? {}),
          upstreamUrl: validated.sourceUrl,
          lastSyncedAt,
        },
        ...(synced.defaultBranch && synced.defaultBranch !== space.default_branch
          ? { defaultBranch: synced.defaultBranch }
          : {}),
      });

      send(200, {
        success: true,
        defaultBranch: synced.defaultBranch,
        headCommitSha: synced.headCommitSha,
        lastSyncedAt,
        sidecarPreserved: Boolean(space.meta_git_repo_path),
      });
    },
  );

  /**
   * GET /api/v1/spaces/:namespace/:slug/packages/:filename
   * Download a generated PLM package (AASX, ProSTEP DDP, or FMU) for a Space.
   */
  router.get("/:namespace/:slug/packages/:filename", optionalAuth, (req: Request, res: Response): void => {
    const space = findSpaceOr404(database, req, res);
    if (!space) return;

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
