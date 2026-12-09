// SPDX-License-Identifier: AGPL-3.0-or-later

import bcrypt from "bcryptjs";
import type { Request, RequestHandler, Response, Router } from "express";
import { Router as createRouter } from "express";
import { execFile, execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { LibraryDatabase } from "../database.js";
import { isAccountBlocked, verifySessionJwt } from "../middleware/auth-middleware.js";
import { defaultLoginLimiter } from "../middleware/login-limiter.js";
import { authRateLimiter } from "../middleware/rate-limiter.js";
import { getOrCreateDiskAnnService, type GitDiffFileChange } from "../services/diskann-memory.js";
import { LocalGitVaultService, SAFE_GIT_SEGMENT_RE } from "../services/local-git-vault.js";
import { indexBareRepoWikiFiles } from "../services/wiki-git-sync.js";
import { isIpInAllowlist } from "../util/cidr-matcher.js";
import { getClientIp } from "../util/client-ip.js";
import {
  GitBodyLimitError,
  ReceivePackGate,
  applyHardenedRepoConfig,
  getReceivePackLimits,
  getUploadPackLimits,
  gitSubprocessEnv,
  killAfter,
  limitedRequestBody,
} from "../util/git-hardening.js";
import { logger } from "../util/logger.js";
import { isPublicDbModeEnabled } from "../util/public-db-mode.js";

const execFileAsync = promisify(execFile);

const DISKANN_INDEXABLE_EXTS = new Set([
  ".mo",
  ".msx",
  ".sysml",
  ".kerml",
  ".scad",
  ".step",
  ".stp",
  ".urdf",
  ".owl",
  ".ofn",
  ".ttl",
  ".rq",
  ".sparql",
  ".sp",
  ".cir",
  ".spice",
  ".md",
  ".markdown",
  ".txt",
]);

const MAX_AUTO_INDEX_FILES = 64;
const MAX_AUTO_INDEX_FILE_BYTES = 256 * 1024;

/**
 * Incrementally extracts added/modified/deleted engineering files from the latest commit
 * of a bare Git repository and indexes them into DiskANN.
 */
export async function indexBareRepoCommitIntoDiskAnn(
  database: LibraryDatabase,
  repoPath: string,
  namespace: string,
  cleanProj: string,
  localGitVault: LocalGitVaultService,
): Promise<{ indexedChunks: number; deletedChunks: number; filesProcessed: number }> {
  if (!database.isOpen() || !fs.existsSync(repoPath)) {
    return { indexedChunks: 0, deletedChunks: 0, filesProcessed: 0 };
  }

  // Respect repository visibility: public repos -> public scope, private org repos -> org scope,
  // private personal repos -> skipped to prevent cross-user leakage.
  const unauthAccess = localGitVault.checkLocalRepoAccess(database, undefined, namespace, cleanProj);
  let tenantScope: "public" | "org" = "public";
  let orgId: number | null = null;
  if (!unauthAccess.allowed) {
    const org = database.getOrganizationBySlug(namespace.toLowerCase());
    if (!org) {
      return { indexedChunks: 0, deletedChunks: 0, filesProcessed: 0 };
    }
    tenantScope = "org";
    orgId = org.id;
  }

  const gitOpts = { env: gitSubprocessEnv(), timeout: 10_000, maxBuffer: MAX_AUTO_INDEX_FILE_BYTES };
  let sha = "";
  try {
    const headRes = await execFileAsync("git", ["--git-dir", repoPath, "rev-parse", "--verify", "HEAD"], gitOpts);
    sha = headRes.stdout.trim();
  } catch {
    try {
      const refRes = await execFileAsync(
        "git",
        [
          "--git-dir",
          repoPath,
          "for-each-ref",
          "--count=1",
          "--sort=-committerdate",
          "--format=%(objectname)",
          "refs/heads/",
        ],
        gitOpts,
      );
      sha = refRes.stdout.trim();
    } catch {
      return { indexedChunks: 0, deletedChunks: 0, filesProcessed: 0 };
    }
  }
  if (!sha) {
    return { indexedChunks: 0, deletedChunks: 0, filesProcessed: 0 };
  }

  let hasParent = false;
  try {
    await execFileAsync("git", ["--git-dir", repoPath, "rev-parse", "--verify", `${sha}^`], gitOpts);
    hasParent = true;
  } catch {
    hasParent = false;
  }

  const rawEntries: Array<{ status: "A" | "M" | "D"; filePath: string }> = [];
  if (hasParent) {
    const diffRes = await execFileAsync(
      "git",
      ["--git-dir", repoPath, "diff-tree", "--no-commit-id", "--name-status", "-r", `${sha}^`, sha],
      gitOpts,
    );
    for (const line of diffRes.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const parts = trimmed.split("\t");
      const code = parts[0] ?? "";
      if (code.startsWith("R") && parts[1] && parts[2]) {
        rawEntries.push({ status: "D", filePath: parts[1] });
        rawEntries.push({ status: "A", filePath: parts[2] });
      } else if ((code === "A" || code === "M" || code === "D") && parts[1]) {
        rawEntries.push({ status: code, filePath: parts[1] });
      }
    }
  } else {
    const treeRes = await execFileAsync("git", ["--git-dir", repoPath, "ls-tree", "-r", "--name-only", sha], gitOpts);
    for (const line of treeRes.stdout.split(/\r?\n/)) {
      const filePath = line.trim();
      if (filePath) rawEntries.push({ status: "A", filePath });
    }
  }

  const eligible = rawEntries
    .filter((entry) => DISKANN_INDEXABLE_EXTS.has(path.extname(entry.filePath).toLowerCase()))
    .slice(0, MAX_AUTO_INDEX_FILES);

  if (eligible.length === 0) {
    return { indexedChunks: 0, deletedChunks: 0, filesProcessed: 0 };
  }

  const changes: GitDiffFileChange[] = [];
  for (const entry of eligible) {
    if (entry.status === "D") {
      changes.push({ path: entry.filePath, status: "D" });
      continue;
    }
    try {
      const blobRes = await execFileAsync("git", ["--git-dir", repoPath, "show", `${sha}:${entry.filePath}`], gitOpts);
      const content = blobRes.stdout;
      if (content && !content.includes("\u0000")) {
        changes.push({ path: entry.filePath, status: entry.status, content });
      }
    } catch {
      // Skip unreadable or oversized blobs without interrupting other files
    }
  }

  if (changes.length === 0 || !database.isOpen()) {
    return { indexedChunks: 0, deletedChunks: 0, filesProcessed: 0 };
  }

  const diskann = getOrCreateDiskAnnService(database);
  return diskann.indexGitDiff({
    packageName: `${namespace}/${cleanProj}`,
    packageVersion: "main",
    gitSha: sha,
    tenantScope,
    orgId,
    changes,
  });
}

/**
 * Best-effort, non-blocking DiskANN auto-indexing trigger after a successful `git-receive-pack`.
 * Fully guarded with try/catch so Git push latency and reliability are never impacted.
 */
function scheduleBestEffortDiskAnnGitIndex(
  database: LibraryDatabase,
  repoPath: string,
  namespace: string,
  cleanProj: string,
  localGitVault: LocalGitVaultService,
): void {
  try {
    setImmediate(() => {
      try {
        void indexBareRepoCommitIntoDiskAnn(database, repoPath, namespace, cleanProj, localGitVault).catch(() => {
          // Best-effort background indexing: never surface errors to Git push callers
        });
        try {
          indexBareRepoWikiFiles(database, repoPath, namespace, cleanProj);
        } catch {
          // Best-effort wiki/QA indexing: never surface errors to Git push callers
        }
      } catch {
        // Guard against synchronous exceptions during shutdown/teardown
      }
    });
  } catch {
    // Ignore scheduling failures
  }
}

function pktLine(str: string): Buffer {
  const length = Buffer.byteLength(str) + 4;
  const hex = length.toString(16).padStart(4, "0");
  return Buffer.from(`${hex}${str}`);
}

const PKT_FLUSH = Buffer.from("0000");

/** Shared across both router mounts (`/git` and `/api/v1/git-server`) so push limits cannot be bypassed. */
const receivePackGate = new ReceivePackGate();

export interface GitServerOptions {
  reposDir?: string | undefined;
}

export function gitServerRouter(database: LibraryDatabase, options?: GitServerOptions): Router {
  const router = createRouter();
  router.use((_req, res, next) => {
    if (isPublicDbModeEnabled()) {
      res.status(404).json({ error: "Bare Git hosting is disabled on Flagship Public-Database Mode." });
      return;
    }
    next();
  });

  const baseDir =
    options?.reposDir ||
    process.env["GIT_REPOS_DIR"] ||
    path.join(process.env["DATA_DIR"] || database.dbDir || path.join(process.cwd(), "data"), "git-repos");

  if (!isPublicDbModeEnabled() && !fs.existsSync(baseDir)) {
    fs.mkdirSync(baseDir, { recursive: true });
  }
  const localGitVault = new LocalGitVaultService({ gitReposBaseDirs: [path.resolve(baseDir)] });

  function parseProjectTarget(project: string): { rawProj: string; isSidecar: boolean; spaceSlug: string } | null {
    if (!project || project.includes("..")) {
      return null;
    }
    const rawProj = project.replace(/\.git$/i, "");
    if (!SAFE_GIT_SEGMENT_RE.test(rawProj)) {
      return null;
    }
    const isSidecar = /\.space$/i.test(rawProj);
    const spaceSlug = isSidecar ? rawProj.replace(/\.space$/i, "") : rawProj;
    if (isSidecar && !spaceSlug) {
      return null;
    }
    return { rawProj, isSidecar, spaceSlug };
  }

  function resolveRepoPath(namespace: string, project: string): string | null {
    if (
      !namespace ||
      !project ||
      namespace.includes("..") ||
      project.includes("..") ||
      namespace.includes("/") ||
      namespace.includes("\\")
    ) {
      return null;
    }

    const target = parseProjectTarget(project);
    if (!target || !SAFE_GIT_SEGMENT_RE.test(namespace)) {
      return null;
    }

    const resolvedBase = path.resolve(baseDir);
    if (target.isSidecar) {
      const space = database.getSpaceByNamespaceAndSlug(namespace, target.spaceSlug);
      if (space?.meta_git_repo_path) {
        const resolvedMeta = path.resolve(space.meta_git_repo_path);
        if (resolvedMeta.startsWith(resolvedBase + path.sep) && fs.existsSync(resolvedMeta)) {
          return resolvedMeta;
        }
      }
      const lowerResolved = path.resolve(resolvedBase, namespace.toLowerCase(), `${target.rawProj.toLowerCase()}.git`);
      if (lowerResolved.startsWith(resolvedBase + path.sep) && fs.existsSync(lowerResolved)) {
        return lowerResolved;
      }
    }

    const resolved = path.resolve(resolvedBase, namespace, `${target.rawProj}.git`);
    if (!resolved.startsWith(resolvedBase + path.sep)) {
      return null;
    }
    return resolved;
  }

  interface AuthResult {
    user: NonNullable<ReturnType<LibraryDatabase["getUserById"]>> | null;
    tokenScopes?: string[] | undefined;
    packagePattern?: string | undefined;
    isBot?: boolean | undefined;
    rateLimited?: boolean | undefined;
    retryAfterSec?: number | undefined;
    totpRequired?: boolean | undefined;
  }

  function parseTokenScopes(rawScopes: unknown): string[] {
    if (Array.isArray(rawScopes)) return rawScopes.map(String);
    if (typeof rawScopes === "string") {
      try {
        const parsed = JSON.parse(rawScopes);
        if (Array.isArray(parsed)) return parsed.map(String);
      } catch {
        return rawScopes
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
      }
    }
    return ["*"];
  }

  function verifyPatOrBotToken(token: string, req: Request): AuthResult | null {
    if (token.startsWith("ms_pat_")) {
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      const tokenRecord = database.getApiTokenByHash(tokenHash);
      if (!tokenRecord) return null;
      if (tokenRecord.expires_at && new Date(tokenRecord.expires_at).getTime() < Date.now()) return null;
      if (tokenRecord.ip_allowlist) {
        const clientIp = getClientIp(req);
        if (!isIpInAllowlist(clientIp, tokenRecord.ip_allowlist)) {
          return null;
        }
      }
      const user = database.getUserById(tokenRecord.user_id);
      if (!user || isAccountBlocked(user.status)) return null;
      return {
        user,
        tokenScopes: parseTokenScopes(tokenRecord.scopes),
        packagePattern: tokenRecord.package_pattern || "*",
        isBot: false,
      };
    }
    if (token.startsWith("ms_bot_")) {
      const tokenHash = crypto.createHash("sha256").update(token).digest("hex");
      const botUser = database.getUserByBotTokenHash(tokenHash);
      if (!botUser || isAccountBlocked(botUser.status)) return null;
      if (botUser.owner_id) {
        const owner = database.getUserById(botUser.owner_id);
        if (owner && isAccountBlocked(owner.status)) return null;
      }
      const user = database.getUserById(botUser.id) ?? null;
      if (!user) return null;
      return { user, tokenScopes: ["repos:read", "repos:write"], isBot: true };
    }
    return null;
  }

  async function authenticate(req: Request): Promise<AuthResult> {
    const authHeader = req.headers["authorization"];
    if (!authHeader) return { user: null };

    if (authHeader.startsWith("Basic ")) {
      try {
        const credentials = Buffer.from(authHeader.slice(6), "base64").toString("utf-8");
        const sepIndex = credentials.indexOf(":");
        if (sepIndex === -1) return { user: null };

        const username = credentials.slice(0, sepIndex);
        const authSecret = credentials.slice(sepIndex + 1);

        const patAuth = verifyPatOrBotToken(authSecret, req);
        if (patAuth) return patAuth;

        const clientIp = getClientIp(req);
        const rateCheck = await defaultLoginLimiter.checkAsync(clientIp, username);
        if (!rateCheck.allowed) {
          return {
            user: null,
            rateLimited: true,
            retryAfterSec: Math.max(1, Math.ceil(rateCheck.resetInMs / 1000)),
          };
        }

        const user = database.getUserByUsername(username) || database.getUserByEmail(username);
        if (!user || isAccountBlocked(user.status)) {
          defaultLoginLimiter.recordFailure(clientIp, username);
          return { user: null };
        }

        if (Buffer.byteLength(authSecret, "utf8") <= 72) {
          const passwordHash = database.getPasswordHash(user.id);
          if (passwordHash && (await bcrypt.compare(authSecret, passwordHash))) {
            const state2FA = database.getUser2FAState(user.id);
            if (state2FA && state2FA.totp_enabled === 1 && state2FA.totp_secret) {
              return { user: null, totpRequired: true };
            }
            defaultLoginLimiter.recordSuccess(clientIp, username);
            return { user };
          }
        }

        const decoded = verifySessionJwt(authSecret, { database });
        if (decoded && decoded.id === user.id) {
          defaultLoginLimiter.recordSuccess(clientIp, username);
          return { user };
        }

        defaultLoginLimiter.recordFailure(clientIp, username);
      } catch {
        return { user: null };
      }
    } else if (authHeader.startsWith("Bearer ")) {
      const token = authHeader.slice(7);
      const patAuth = verifyPatOrBotToken(token, req);
      if (patAuth) return patAuth;
      const decoded = verifySessionJwt(token, { database });
      if (decoded) {
        const user = database.getUserById(decoded.id);
        if (user) {
          return { user };
        }
      }
      return { user: null };
    }
    return { user: null };
  }

  function isAuthorizedToPush(
    user: NonNullable<ReturnType<LibraryDatabase["getUserById"]>>,
    namespace: string,
  ): boolean {
    const cleanNs = namespace.toLowerCase();
    const isAdmin = user.account_type === "admin" || (user as { role?: string | undefined }).role === "admin";
    if (user.username.toLowerCase() === cleanNs || isAdmin) {
      return true;
    }
    const org = database.getOrganizationBySlug(cleanNs);
    if (org) {
      const role = database.getOrganizationMemberRole(org.id, user.id);
      if (role === "owner" || role === "maintainer") {
        return true;
      }
    }
    return false;
  }

  function ensureBareRepo(repoPath: string): void {
    if (!fs.existsSync(repoPath)) {
      fs.mkdirSync(repoPath, { recursive: true });
      execFileSync("git", ["init", "--bare", repoPath], { env: gitSubprocessEnv() });
      applyHardenedRepoConfig(repoPath);
    }
  }

  function sendGitAuthChallenge(res: Response, auth: AuthResult, defaultMsg: string): void {
    if (auth.rateLimited) {
      res.setHeader("Retry-After", String(auth.retryAfterSec ?? 900));
      res.status(429).send("Too many failed authentication attempts. Please try again later.");
      return;
    }
    res.setHeader(
      "WWW-Authenticate",
      `Basic realm="${database.getInstanceSettings().instanceName || "ModelScript Network"} Git"`,
    );
    if (auth.totpRequired) {
      res.status(401).send("Two-factor authentication is enabled; use a personal access token (PAT) for Git access.");
      return;
    }
    res.status(401).send(defaultMsg);
  }

  const gitAuthRateLimitGuard: RequestHandler = (req, res, next) => {
    if (req.headers["authorization"]) {
      (authRateLimiter as unknown as RequestHandler)(req, res, next);
      return;
    }
    next();
  };

  async function checkSidecarSpaceWriteAccess(
    req: Request,
    res: Response,
    namespace: string,
    spaceSlug: string,
    requireWriteScope: boolean,
  ): Promise<AuthResult | null> {
    const auth = await authenticate(req);
    if (!auth.user) {
      sendGitAuthChallenge(
        res,
        auth,
        requireWriteScope
          ? "Authentication required for push"
          : "Authentication required to access Space sidecar repository",
      );
      return null;
    }
    if (auth.tokenScopes) {
      const hasScope = requireWriteScope
        ? auth.tokenScopes.includes("*") ||
          auth.tokenScopes.includes("admin") ||
          auth.tokenScopes.includes("repos:write")
        : auth.tokenScopes.includes("*") ||
          auth.tokenScopes.includes("admin") ||
          auth.tokenScopes.includes("repos:read") ||
          auth.tokenScopes.includes("repos:write");
      if (!hasScope) {
        res
          .status(403)
          .send(
            requireWriteScope
              ? "Forbidden: Personal access token lacks 'repos:write' scope"
              : "Forbidden: Personal access token lacks repository access scope",
          );
        return null;
      }
    }
    const space = database.getSpaceByNamespaceAndSlug(namespace, spaceSlug);
    const isAdmin = auth.user.account_type === "admin" || (auth.user as { role?: string | undefined }).role === "admin";
    if (!space || !database.canUserWriteSpace(space, auth.user.id, isAdmin)) {
      res.status(403).send("Forbidden: Space writer or admin permission required for sidecar repository");
      return null;
    }
    return auth;
  }

  async function checkRepoReadAccess(
    req: Request,
    res: Response,
    namespace: string,
    project: string,
  ): Promise<boolean> {
    const target = parseProjectTarget(project);
    if (target?.isSidecar) {
      return (await checkSidecarSpaceWriteAccess(req, res, namespace, target.spaceSlug, false)) !== null;
    }
    const unauthAccess = localGitVault.checkLocalRepoAccess(database, undefined, namespace, project);
    if (unauthAccess.allowed) {
      return true;
    }
    const auth = await authenticate(req);
    if (!auth.user) {
      sendGitAuthChallenge(res, auth, "Authentication required to access private repository");
      return false;
    }
    const access = localGitVault.checkLocalRepoAccess(database, auth.user as Request["user"], namespace, project);
    if (!access.allowed) {
      res.status(access.status ?? 403).send(access.message || "Forbidden: Repository is private");
      return false;
    }
    return true;
  }

  /** Streams a size-capped, time-limited `git upload-pack` response for `repoPath`. */
  function streamUploadPack(
    req: Request,
    res: Response,
    repoPath: string,
    onComplete?: (bytesTransferred: number, durationMs: number, exitCode: number | null) => void,
  ): void {
    res.setHeader("Content-Type", "application/x-git-upload-pack-result");
    res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");

    const startTime = Date.now();
    let bytesTransferred = 0;

    const uploadLimits = getUploadPackLimits();
    const gitProc = spawn("git", ["upload-pack", "--stateless-rpc", repoPath], { env: gitSubprocessEnv() });
    const cancelUploadTimer = killAfter(gitProc, uploadLimits.timeoutMs);
    gitProc.on("close", (code) => {
      cancelUploadTimer();
      if (onComplete) {
        try {
          onComplete(bytesTransferred, Date.now() - startTime, code);
        } catch {
          // ignore telemetry failure
        }
      }
    });

    const uploadBody = limitedRequestBody(req, uploadLimits.maxBytes);
    uploadBody.on("error", (err) => {
      gitProc.kill("SIGKILL");
      if (res.headersSent) {
        res.destroy();
        return;
      }
      res.status(err instanceof GitBodyLimitError ? 413 : 400).send("Invalid or oversized fetch request");
    });
    uploadBody.pipe(gitProc.stdin);
    gitProc.stdin.on("error", () => {
      // Client disconnected or process exited early.
    });

    if (onComplete) {
      gitProc.stdout.on("data", (chunk: Buffer) => {
        bytesTransferred += chunk.length;
      });
    }
    gitProc.stdout.pipe(res);

    gitProc.on("error", (err) => {
      logger.error("[git-server] Upload-pack failed", { error: err });
      if (!res.headersSent) res.status(500).send("Upload-pack error");
    });
  }

  /**
   * GET /:namespace/:project/info/refs
   * Git Smart HTTP reference discovery
   */
  router.get(
    "/:namespace/:project/info/refs",
    gitAuthRateLimitGuard,
    async (req: Request, res: Response): Promise<void> => {
      const service = req.query["service"];
      if (typeof service !== "string" || (service !== "git-upload-pack" && service !== "git-receive-pack")) {
        res.status(400).send("Smart HTTP protocol required (?service=git-upload-pack or git-receive-pack)");
        return;
      }

      const namespace = String(req.params["namespace"] || "");
      const project = String(req.params["project"] || "");
      const target = parseProjectTarget(project);

      const repoPath = resolveRepoPath(namespace, project);

      if (!repoPath || !target) {
        res.status(400).json({ error: "Invalid repository path" });
        return;
      }

      // Push discovery requires authentication
      if (service === "git-receive-pack") {
        if (target.isSidecar) {
          if (!(await checkSidecarSpaceWriteAccess(req, res, namespace, target.spaceSlug, true))) {
            return;
          }
        } else {
          const auth = await authenticate(req);
          if (!auth.user) {
            sendGitAuthChallenge(res, auth, "Authentication required for push");
            return;
          }
          const { user, tokenScopes } = auth;
          if (
            tokenScopes &&
            !tokenScopes.includes("*") &&
            !tokenScopes.includes("admin") &&
            !tokenScopes.includes("repos:write")
          ) {
            res.status(403).send("Forbidden: Personal access token lacks 'repos:write' scope");
            return;
          }
          if (!isAuthorizedToPush(user, namespace)) {
            res.status(403).send("Forbidden: Insufficient permissions to push to this namespace");
            return;
          }
        }
        // Auto-create bare repository if pushing to user's namespace or organization
        ensureBareRepo(repoPath);
      } else {
        // Clone/fetch discovery
        if (target.isSidecar) {
          if (!(await checkRepoReadAccess(req, res, namespace, project))) {
            return;
          }
          if (!fs.existsSync(repoPath)) {
            res.status(404).send("Repository not found");
            return;
          }
        } else {
          if (!fs.existsSync(repoPath)) {
            res.status(404).send("Repository not found");
            return;
          }
          if (!(await checkRepoReadAccess(req, res, namespace, project))) {
            return;
          }
        }
      }

      res.setHeader("Content-Type", `application/x-${service}-advertisement`);
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
      res.setHeader("Pragma", "no-cache");
      res.setHeader("Expires", "0");

      res.write(pktLine(`# service=${service}\n`));
      res.write(PKT_FLUSH);

      const gitProc = spawn("git", [service.slice(4), "--stateless-rpc", "--advertise-refs", repoPath], {
        env: gitSubprocessEnv(),
      });
      const cancelRefsTimer = killAfter(gitProc, 30_000);
      gitProc.on("close", () => cancelRefsTimer());
      res.on("close", () => {
        if (gitProc.exitCode === null) {
          gitProc.kill("SIGKILL");
        }
      });

      gitProc.stdout.pipe(res);
      gitProc.stderr.on("data", (data) => {
        logger.error(`[git-server error] ${data.toString()}`);
      });
      gitProc.on("error", (err) => {
        cancelRefsTimer();
        logger.error("[git-server] info/refs failed", { error: err });
        if (!res.headersSent) res.status(500).send("Git info/refs error");
      });
    },
  );

  /**
   * POST /:namespace/:project/git-upload-pack
   * Pack negotiation for fetch / clone
   */
  router.post(
    "/:namespace/:project/git-upload-pack",
    gitAuthRateLimitGuard,
    async (req: Request, res: Response): Promise<void> => {
      const namespace = String(req.params["namespace"] || "");
      const project = String(req.params["project"] || "");
      const target = parseProjectTarget(project);

      const repoPath = resolveRepoPath(namespace, project);

      if (!repoPath || !target) {
        res.status(404).send("Repository not found");
        return;
      }

      if (target.isSidecar) {
        if (!(await checkRepoReadAccess(req, res, namespace, project))) {
          return;
        }
        if (!fs.existsSync(repoPath)) {
          res.status(404).send("Repository not found");
          return;
        }
      } else {
        if (!fs.existsSync(repoPath)) {
          res.status(404).send("Repository not found");
          return;
        }
        if (!(await checkRepoReadAccess(req, res, namespace, project))) {
          return;
        }
      }

      streamUploadPack(req, res, repoPath);
    },
  );

  /**
   * POST /:namespace/:project/git-receive-pack
   * Pack ingestion for git push
   */
  router.post(
    "/:namespace/:project/git-receive-pack",
    gitAuthRateLimitGuard,
    async (req: Request, res: Response): Promise<void> => {
      const namespace = String(req.params["namespace"] || "");
      const project = String(req.params["project"] || "");
      const target = parseProjectTarget(project);

      const repoPath = resolveRepoPath(namespace, project);

      if (!repoPath || !target) {
        res.status(400).send("Invalid repository path");
        return;
      }

      let pushUser: NonNullable<ReturnType<LibraryDatabase["getUserById"]>>;
      if (target.isSidecar) {
        const sidecarAuth = await checkSidecarSpaceWriteAccess(req, res, namespace, target.spaceSlug, true);
        if (!sidecarAuth?.user) {
          return;
        }
        pushUser = sidecarAuth.user;
      } else {
        const auth = await authenticate(req);
        if (!auth.user) {
          sendGitAuthChallenge(res, auth, "Authentication required for push");
          return;
        }
        const { user, tokenScopes } = auth;
        if (
          tokenScopes &&
          !tokenScopes.includes("*") &&
          !tokenScopes.includes("admin") &&
          !tokenScopes.includes("repos:write")
        ) {
          res.status(403).send("Forbidden: Personal access token lacks 'repos:write' scope");
          return;
        }
        if (!isAuthorizedToPush(user, namespace)) {
          res.status(403).send("Forbidden: Insufficient permissions to push to this namespace");
          return;
        }
        pushUser = user;
      }

      const limits = getReceivePackLimits();
      if (Number.parseInt(String(req.headers["content-length"] || "0"), 10) > limits.maxBytes) {
        res.status(413).send(`Push rejected: payload exceeds the ${limits.maxBytes} byte limit`);
        return;
      }

      const slot = receivePackGate.tryAcquire(repoPath);
      if (!("release" in slot)) {
        res.setHeader("Retry-After", "5");
        res
          .status(429)
          .send(
            slot.reason === "busy-repo"
              ? "Another push to this repository is in progress. Retry shortly."
              : "Server is busy processing other pushes. Retry shortly.",
          );
        return;
      }

      try {
        ensureBareRepo(repoPath);
        applyHardenedRepoConfig(repoPath, limits.maxBytes);
      } catch (err) {
        slot.release();
        logger.error("[git-server] Failed to prepare repository for push", { error: err });
        res.status(500).send("Failed to prepare repository");
        return;
      }

      res.setHeader("Content-Type", "application/x-git-receive-pack-result");
      res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");

      const gitProc = spawn("git", ["receive-pack", "--stateless-rpc", repoPath], { env: gitSubprocessEnv() });
      let timedOut = false;
      const cancelTimer = killAfter(gitProc, limits.timeoutMs, () => {
        timedOut = true;
      });
      let finished = false;
      const finish = (): void => {
        if (finished) return;
        finished = true;
        cancelTimer();
        slot.release();
      };

      const body = limitedRequestBody(req, limits.maxBytes);
      body.on("error", (err) => {
        gitProc.kill("SIGKILL");
        finish();
        if (res.headersSent) {
          res.destroy();
          return;
        }
        if (err instanceof GitBodyLimitError) {
          res.status(413).send(`Push rejected: payload exceeds the ${limits.maxBytes} byte limit`);
        } else {
          res.status(400).send("Malformed push request body");
        }
      });
      body.pipe(gitProc.stdin);
      gitProc.stdin.on("error", () => {
        // Process exited before consuming the body (e.g. fsck rejection); the close handler reports the result.
      });
      gitProc.stdout.pipe(res);
      gitProc.stderr.on("data", (data) => {
        logger.error(`[git-server receive-pack] ${data.toString()}`);
      });

      gitProc.on("close", (code) => {
        finish();
        if (timedOut) {
          logger.error(`[git-server] Receive-pack for ${namespace}/${project} timed out`);
          if (!res.writableEnded) res.end();
          return;
        }
        if (code === 0) {
          if (target.isSidecar) {
            // Index sidecar wiki/QA docs only; never link as public repo or index hidden RLVR harnesses into public DiskANN.
            try {
              setImmediate(() => {
                try {
                  indexBareRepoWikiFiles(database, repoPath, namespace, target.spaceSlug);
                } catch {
                  // Best-effort wiki/QA indexing
                }
              });
            } catch {
              // Ignore scheduling failures
            }
          } else {
            // Link repo in database if not already linked
            const cleanProj = project.replace(/\.git$/, "");
            database.linkRepo(pushUser.id, "local", `${namespace}/${cleanProj}`, `${namespace}/${cleanProj}`, "main");
            scheduleBestEffortDiskAnnGitIndex(database, repoPath, namespace, cleanProj, localGitVault);
          }
        }
      });

      gitProc.on("error", (err) => {
        finish();
        logger.error("[git-server] Receive-pack failed", { error: err });
        if (!res.headersSent) res.status(500).send("Receive-pack error");
      });
    },
  );

  return router;
}
