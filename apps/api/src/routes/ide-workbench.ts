// SPDX-License-Identifier: AGPL-3.0-or-later

import express from "express";
import { readFileSync } from "node:fs";
import type { LibraryDatabase } from "../database.js";
import { optionalAuth } from "../middleware/auth-middleware.js";
import {
  applyIdeIsolationHeaders,
  parseWorkbenchFolderConfig,
  patchWebviewPreHtml,
  proxyGitHubApiRequest,
  readUserLanguageRegistry,
  renderWorkbenchHtml,
  renderWrapper,
  resolveIdeAssetPaths,
  resolveIdeServerDistFallbackAsset,
  resolveUserLanguageWasmPath,
  resolveWebviewPreHtmlPath,
  resolveWorkbenchOrigin,
  UserLanguageRegistryEventBus,
} from "../services/ide-workbench-service.js";
import { LocalGitVaultService } from "../services/local-git-vault.js";
import { logger } from "../util/logger.js";
import { isStrictAirgapEnv } from "../util/tier-presets.js";

export { patchWebviewPreHtml, renderWorkbenchHtml };

const SAFE_GITHUB_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const SAFE_GIT_REF_RE = /^[A-Za-z0-9_./-]{1,128}$/;
const SAFE_EXT_RE = /^\.[a-z0-9_-]{1,20}$/;
const SAFE_OPEN_PATH_RE = /^[A-Za-z0-9_./-]{1,300}$/;

const BUNDLE_CACHE_TTL_MS = 10 * 60 * 1000;
const BUNDLE_MAX_CACHE_ENTRIES = 50;
const BUNDLE_MAX_FILES = 200;
const BUNDLE_MAX_TOTAL_BYTES = 5 * 1024 * 1024;
const BUNDLE_MAX_FILE_BYTES = 512 * 1024;
const BUNDLE_CONCURRENCY = 10;

interface GitHubTreeEntry {
  path: string;
  mode: string;
  type: "blob" | "tree";
  sha: string;
  size?: number;
}

interface GitHubTreeApiResponse {
  sha: string;
  tree: GitHubTreeEntry[];
  truncated?: boolean;
}

interface GitHubBlobApiResponse {
  content?: string;
  encoding?: string;
}

interface GitHubBundlePayload {
  owner: string;
  repo: string;
  ref: string;
  sha: string;
  truncated: boolean;
  tree: GitHubTreeEntry[];
  files: Record<string, string>;
}

type BundleFetchOutcome = { ok: true; payload: GitHubBundlePayload } | { ok: false; status: number; error: string };

const bundleCache = new Map<string, { expiresAt: number; payload: GitHubBundlePayload }>();
const inflightBundles = new Map<string, Promise<BundleFetchOutcome>>();

function isValidGitHubSegment(value: string): boolean {
  return Boolean(value && !value.includes("..") && SAFE_GITHUB_SEGMENT_RE.test(value));
}

function isValidGitRef(value: string): boolean {
  return Boolean(value && !value.startsWith("-") && !value.includes("..") && SAFE_GIT_REF_RE.test(value));
}

function sanitizeOpenPath(rawOpen: unknown): string | null {
  if (typeof rawOpen !== "string") return null;
  const trimmed = rawOpen.trim().replace(/^\/+/, "");
  if (!trimmed || trimmed.includes("..") || trimmed.includes("\\") || !SAFE_OPEN_PATH_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function parseBundleExtensions(rawExt: unknown): string[] | null {
  const input = typeof rawExt === "string" && rawExt.trim() ? rawExt.trim() : ".sysml,.kerml";
  const parts = input
    .split(",")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  if (parts.length === 0 || parts.length > 20) {
    return null;
  }
  const normalized = new Set<string>();
  for (const part of parts) {
    const withDot = part.startsWith(".") ? part : `.${part}`;
    if (!SAFE_EXT_RE.test(withDot)) {
      return null;
    }
    normalized.add(withDot);
  }
  return Array.from(normalized).sort();
}

function resolveGitHubAuthHeader(req: express.Request): { authHeader: string | null; isClientAuth: boolean } {
  const clientAuth = typeof req.headers["authorization"] === "string" ? req.headers["authorization"].trim() : "";
  const clientTokenRaw = clientAuth.replace(/^(?:Bearer|token)\s+/i, "").trim();
  const isModelScriptJwt = clientTokenRaw.startsWith("eyJ") || clientTokenRaw.split(".").length === 3;
  const isExplicitGitHubToken =
    Boolean(clientTokenRaw) &&
    !isModelScriptJwt &&
    (/^(?:gh[pousr]_|github_pat_)/i.test(clientTokenRaw) ||
      /^token\s+/i.test(clientAuth) ||
      !clientTokenRaw.includes("."));

  if (isExplicitGitHubToken) {
    return { authHeader: clientAuth, isClientAuth: true };
  }
  const serverToken = process.env["GITHUB_TOKEN"]?.trim();
  if (serverToken) {
    return { authHeader: `token ${serverToken}`, isClientAuth: false };
  }
  return { authHeader: null, isClientAuth: false };
}

function setBundleCacheEntry(key: string, payload: GitHubBundlePayload): void {
  if (bundleCache.has(key)) {
    bundleCache.delete(key);
  } else if (bundleCache.size >= BUNDLE_MAX_CACHE_ENTRIES) {
    const oldestKey = bundleCache.keys().next().value;
    if (oldestKey !== undefined) {
      bundleCache.delete(oldestKey);
    }
  }
  bundleCache.set(key, { expiresAt: Date.now() + BUNDLE_CACHE_TTL_MS, payload });
}

async function fetchBlobTextFromGitHub(
  owner: string,
  repo: string,
  resolvedRef: string,
  entry: GitHubTreeEntry,
  headers: Record<string, string>,
  hasAuthHeader: boolean,
): Promise<{ path: string; text: string; byteLength: number } | null> {
  const encodedOwner = encodeURIComponent(owner);
  const encodedRepo = encodeURIComponent(repo);
  const encodedRefPath = resolvedRef
    .split("/")
    .map((s) => encodeURIComponent(s))
    .join("/");
  const encodedFilePath = entry.path
    .split("/")
    .filter(Boolean)
    .map((s) => encodeURIComponent(s))
    .join("/");

  let buf: Buffer | null = null;

  // For public unauthenticated requests, prefer raw.githubusercontent.com to avoid exhausting the 60 req/hr REST API limit
  if (!hasAuthHeader && encodedFilePath) {
    const rawUrl = new URL(
      `/${encodedOwner}/${encodedRepo}/${encodedRefPath}/${encodedFilePath}`,
      "https://raw.githubusercontent.com",
    );
    if (rawUrl.origin === "https://raw.githubusercontent.com") {
      try {
        const rawRes = await fetch(rawUrl, {
          headers: { "User-Agent": "ModelScript-IDE" },
        });
        if (rawRes.ok) {
          buf = Buffer.from(await rawRes.arrayBuffer());
        }
      } catch {
        // Fall through to Git Blobs API
      }
    }
  }

  if (!buf) {
    const blobUrl = new URL(
      `/repos/${encodedOwner}/${encodedRepo}/git/blobs/${encodeURIComponent(entry.sha)}`,
      "https://api.github.com",
    );
    if (blobUrl.origin !== "https://api.github.com") {
      return null;
    }
    const blobRes = await fetch(blobUrl, { headers });
    if (!blobRes.ok) {
      return null;
    }
    const blobData = (await blobRes.json()) as GitHubBlobApiResponse;
    if (typeof blobData.content !== "string") {
      return null;
    }
    buf =
      blobData.encoding === "base64"
        ? Buffer.from(blobData.content.replace(/\s+/g, ""), "base64")
        : Buffer.from(blobData.content, "utf8");
  }

  if (buf.byteLength > BUNDLE_MAX_FILE_BYTES || buf.includes(0)) {
    return null;
  }

  return {
    path: entry.path,
    text: buf.toString("utf8"),
    byteLength: buf.byteLength,
  };
}

async function fetchGitHubBundle(
  owner: string,
  repo: string,
  ref: string,
  exts: string[],
  authHeader: string | null,
): Promise<BundleFetchOutcome> {
  const headers: Record<string, string> = {
    "User-Agent": "ModelScript-IDE",
    Accept: "application/vnd.github.v3+json",
    ...(authHeader ? { Authorization: authHeader } : {}),
  };

  const encodedOwner = encodeURIComponent(owner);
  const encodedRepo = encodeURIComponent(repo);

  const fetchTree = async (targetRef: string): Promise<Response> => {
    const treeUrl = new URL(
      `/repos/${encodedOwner}/${encodedRepo}/git/trees/${encodeURIComponent(targetRef)}?recursive=1`,
      "https://api.github.com",
    );
    if (treeUrl.origin !== "https://api.github.com") {
      throw new Error("Invalid upstream GitHub API URL");
    }
    return fetch(treeUrl, { headers });
  };

  let resolvedRef = ref;
  let treeRes = await fetchTree(ref);
  if (treeRes.status === 404 && (ref === "main" || ref === "master")) {
    const fallbackRef = ref === "main" ? "master" : "main";
    const retryRes = await fetchTree(fallbackRef);
    if (retryRes.ok) {
      resolvedRef = fallbackRef;
      treeRes = retryRes;
    }
  }

  if (!treeRes.ok) {
    if (treeRes.status === 404) {
      return { ok: false, status: 404, error: "GitHub repository or ref not found" };
    }
    if (treeRes.status === 403 || treeRes.status === 429) {
      return { ok: false, status: treeRes.status, error: "GitHub API rate limit exceeded" };
    }
    return { ok: false, status: 502, error: `GitHub API error (${treeRes.status})` };
  }

  const treeData = (await treeRes.json()) as GitHubTreeApiResponse;
  const rawTree = Array.isArray(treeData.tree) ? treeData.tree : [];

  const matchingBlobs: GitHubTreeEntry[] = [];
  let skippedDueToCap = false;

  for (const entry of rawTree) {
    if (entry.type !== "blob" || typeof entry.path !== "string" || !entry.path || entry.path.includes("..")) {
      continue;
    }
    const lowerPath = entry.path.toLowerCase();
    if (!exts.some((ext) => lowerPath.endsWith(ext))) {
      continue;
    }
    if ((entry.size ?? 0) > BUNDLE_MAX_FILE_BYTES) {
      skippedDueToCap = true;
      continue;
    }
    if (matchingBlobs.length >= BUNDLE_MAX_FILES) {
      skippedDueToCap = true;
      break;
    }
    matchingBlobs.push(entry);
  }

  const fetchedResults: Array<{ path: string; text: string; byteLength: number } | null> = new Array(
    matchingBlobs.length,
  ).fill(null);

  let nextIdx = 0;
  const workerCount = Math.min(BUNDLE_CONCURRENCY, matchingBlobs.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < matchingBlobs.length) {
        const currentIdx = nextIdx++;
        const entry = matchingBlobs[currentIdx]!;
        try {
          fetchedResults[currentIdx] = await fetchBlobTextFromGitHub(
            owner,
            repo,
            resolvedRef,
            entry,
            headers,
            Boolean(authHeader),
          );
        } catch {
          fetchedResults[currentIdx] = null;
        }
      }
    }),
  );

  const files: Record<string, string> = {};
  let totalBytes = 0;
  for (const item of fetchedResults) {
    if (!item) continue;
    if (totalBytes + item.byteLength > BUNDLE_MAX_TOTAL_BYTES) {
      skippedDueToCap = true;
      break;
    }
    files[item.path] = item.text;
    totalBytes += item.byteLength;
  }

  return {
    ok: true,
    payload: {
      owner,
      repo,
      ref: resolvedRef,
      sha: treeData.sha || "",
      truncated: Boolean(treeData.truncated) || skippedDueToCap,
      tree: rawTree,
      files,
    },
  };
}

const NO_CACHE_MIDDLEWARE: express.RequestHandler = (_req, res, next) => {
  res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
  res.setHeader("Pragma", "no-cache");
  res.setHeader("Expires", "0");
  next();
};

/**
 * Creates the Express router serving the integrated VS Code Web IDE workbench,
 * extension assets, WebLLM model weights, user language registry, and GitHub API proxy.
 */
export function ideWorkbenchRouter(database?: LibraryDatabase, featureGuard?: express.RequestHandler): express.Router {
  const router = express.Router();
  const guard: express.RequestHandler = featureGuard ?? ((_req, _res, next) => next());
  const { ideRoot, vscodeWebDir, modelscriptExtDir, githubFsExtDir, modelsDir } = resolveIdeAssetPaths();
  const gitVault = new LocalGitVaultService();
  const registryEvents = new UserLanguageRegistryEventBus();

  router.use(
    [
      "/vscode-static",
      "/static/devextensions",
      "/lsp",
      "/static/extensions/github-fs",
      "/api/models",
      "/api/github",
      "/api/languages/user",
      "/vscode/workbench",
      "/github.com",
      "/gitlab.com",
      "/modelscript.net",
    ],
    guard,
  );

  // COOP / COEP & CORP headers for VS Code Web SharedArrayBuffer and worker isolation
  router.use((req, res, next) => {
    applyIdeIsolationHeaders(req, res);
    next();
  });

  // Dynamically patch webview host pages so same-origin deployments (e.g. modelscript.net, modelscript.org)
  // always pass HostMessaging.signalReady() even if vscode-web was cached before the patch
  router.get(
    [
      "/vscode-static/out/vs/workbench/contrib/webview/browser/pre/index.html",
      "/vscode-static/out/vs/workbench/contrib/webview/browser/pre/index-no-csp.html",
    ],
    (req, res, next) => {
      const filePath = resolveWebviewPreHtmlPath(vscodeWebDir, req.path);
      if (!filePath) {
        next();
        return;
      }
      try {
        const raw = readFileSync(filePath, "utf-8");
        res.setHeader("Cache-Control", "no-cache, no-store, must-revalidate");
        res.type("text/html").send(patchWebviewPreHtml(raw));
      } catch {
        next();
      }
    },
  );

  // Static mounts for VS Code Web, ModelScript Extension, ModelScript LSP, GitHub FS, and WebLLM models
  router.use("/vscode-static", express.static(vscodeWebDir, { dotfiles: "ignore" }));
  router.use(
    ["/static/devextensions", "/lsp"],
    NO_CACHE_MIDDLEWARE,
    express.static(modelscriptExtDir, { dotfiles: "ignore" }),
  );
  router.get(["/static/devextensions/server/dist/:filename", "/lsp/server/dist/:filename"], (req, res, next) => {
    const asset = resolveIdeServerDistFallbackAsset(String(req.params["filename"] || ""));
    if (!asset) {
      next();
      return;
    }
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
    res.type(asset.contentType).sendFile(asset.filePath);
  });
  router.use(
    "/static/extensions/github-fs",
    NO_CACHE_MIDDLEWARE,
    express.static(githubFsExtDir, { dotfiles: "ignore" }),
  );
  router.use(
    "/api/models",
    (req, _res, next) => {
      req.url = req.url.replace(/\/resolve\/main\//g, "/");
      next();
    },
    express.static(modelsDir),
  );

  // GitHub API CORS Proxy for github-fs virtual filesystem
  router.options("/api/github/*subpath", (_req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Accept, User-Agent, Authorization");
    res.status(204).end();
  });

  // Single-request GitHub repository bundle endpoint (tree + matching text blobs)
  router.get("/api/github/bundle/:owner/:repo", optionalAuth, async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");

    const owner = String(req.params["owner"] ?? "").trim();
    const repo = String(req.params["repo"] ?? "")
      .trim()
      .replace(/\.git$/i, "");
    if (!isValidGitHubSegment(owner) || !isValidGitHubSegment(repo)) {
      res.status(400).json({ error: "Invalid GitHub owner or repository name" });
      return;
    }

    const rawRef = typeof req.query["ref"] === "string" ? req.query["ref"].trim() : "";
    const ref = rawRef || "main";
    if (!isValidGitRef(ref)) {
      res.status(400).json({ error: "Invalid git ref" });
      return;
    }

    const exts = parseBundleExtensions(req.query["ext"]);
    if (!exts) {
      res.status(400).json({ error: "Invalid file extension filter" });
      return;
    }

    if (process.env["MODELSCRIPT_AIRGAPPED"] === "true" || isStrictAirgapEnv()) {
      res.status(403).json({ error: "Outbound GitHub API is disabled in air-gapped mode" });
      return;
    }

    const { authHeader, isClientAuth } = resolveGitHubAuthHeader(req);
    const cacheKey = `${owner.toLowerCase()}/${repo.toLowerCase()}@${ref}:${exts.join(",")}`;

    if (!isClientAuth) {
      const cached = bundleCache.get(cacheKey);
      if (cached && cached.expiresAt > Date.now()) {
        res.setHeader("Cache-Control", "public, max-age=300");
        res.json(cached.payload);
        return;
      }
      if (cached) {
        bundleCache.delete(cacheKey);
      }

      const inflight = inflightBundles.get(cacheKey);
      if (inflight) {
        const outcome = await inflight;
        if (outcome.ok) {
          res.setHeader("Cache-Control", "public, max-age=300");
          res.json(outcome.payload);
        } else {
          res.status(outcome.status).json({ error: outcome.error });
        }
        return;
      }
    }

    const fetchPromise = fetchGitHubBundle(owner, repo, ref, exts, authHeader);
    if (!isClientAuth) {
      inflightBundles.set(cacheKey, fetchPromise);
    }

    try {
      const outcome = await fetchPromise;
      if (outcome.ok) {
        if (!isClientAuth) {
          setBundleCacheEntry(cacheKey, outcome.payload);
          if (outcome.payload.ref !== ref) {
            const resolvedKey = `${owner.toLowerCase()}/${repo.toLowerCase()}@${outcome.payload.ref}:${exts.join(",")}`;
            setBundleCacheEntry(resolvedKey, outcome.payload);
          }
          res.setHeader("Cache-Control", "public, max-age=300");
        } else {
          res.setHeader("Cache-Control", "private, no-store, max-age=0");
        }
        res.json(outcome.payload);
      } else {
        res.status(outcome.status).json({ error: outcome.error });
      }
    } catch (err) {
      logger.warn("[IDE Workbench] GitHub bundle fetch failed", {
        owner,
        repo,
        ref,
        error: err instanceof Error ? err.message : String(err),
      });
      res.status(502).json({ error: "Failed to fetch GitHub repository bundle" });
    } finally {
      if (!isClientAuth) {
        inflightBundles.delete(cacheKey);
      }
    }
  });

  router.use("/api/github", optionalAuth, async (req, res) => {
    await proxyGitHubApiRequest(req, res, gitVault, database);
  });

  // User Language Registry API
  router.get("/api/languages/user", (_req, res) => {
    const result = readUserLanguageRegistry();
    if (result.status === "missing") {
      return res.json({ version: "1.0.0", languages: {} });
    }
    if (result.status === "ok") {
      return res.type("application/json").send(result.raw);
    }
    logger.error("[IDE Workbench] Failed to read user language registry", { error: result.error });
    return res.status(500).json({ error: "Failed to read user language registry" });
  });

  router.get("/api/languages/user/:id/parser.wasm", (req, res) => {
    const resolved = resolveUserLanguageWasmPath(req.params.id);
    if (!resolved.ok) {
      res.status(resolved.status).type("text/plain").send(resolved.message);
      return;
    }
    res.type("application/wasm").sendFile(resolved.filePath);
  });

  router.get("/api/languages/user/events", (_req, res) => {
    registryEvents.subscribe(res);
  });

  // VS Code Web Workbench HTML endpoint
  router.get("/vscode/workbench", (req, res) => {
    let rawFolder = (req.query["folder"] as string) || (req.query["template"] ? `memfs:${req.query["template"]}` : "");
    if (!rawFolder && typeof req.query["repo"] === "string" && req.query["repo"].trim()) {
      const repoParts = req.query["repo"]
        .trim()
        .replace(/^\/+|\/+$/g, "")
        .split("/");
      const repoOwner = repoParts[0] || "";
      const repoName = (repoParts[1] || "").replace(/\.git$/i, "");
      const repoRef =
        typeof req.query["ref"] === "string" && req.query["ref"].trim() ? req.query["ref"].trim() : "main";
      if (!isValidGitHubSegment(repoOwner) || !isValidGitHubSegment(repoName) || !isValidGitRef(repoRef)) {
        res.status(400).send("Invalid repo or ref query parameter. Expected: repo=owner/name&ref=main");
        return;
      }
      rawFolder = `github:///${repoOwner}/${repoName}?ref=${repoRef}`;
    }

    const parsed = parseWorkbenchFolderConfig(rawFolder);
    if (!parsed.ok) {
      res.status(400).send(parsed.error);
      return;
    }

    const safeOpenPath = sanitizeOpenPath(req.query["open"]);
    if (safeOpenPath && parsed.folderConfig && parsed.folderConfig["scheme"] === "github") {
      const existingQuery =
        typeof parsed.folderConfig["query"] === "string" ? parsed.folderConfig["query"] : "ref=main";
      parsed.folderConfig["query"] = `${existingQuery}&open=${encodeURIComponent(safeOpenPath)}`;
    }

    const rawTheme = typeof req.query["theme"] === "string" ? req.query["theme"].trim().toLowerCase() : "";
    const themeOverride: "light" | "dark" | null = rawTheme === "light" || rawTheme === "dark" ? rawTheme : null;

    const { protocol, host } = resolveWorkbenchOrigin(req);
    const { status, html: renderedHtml } = renderWorkbenchHtml(
      protocol,
      host,
      parsed.folderConfig,
      ideRoot,
      themeOverride,
    );
    let html = renderedHtml;
    if (status === 200 && safeOpenPath) {
      const openPayloadJson = JSON.stringify(safeOpenPath).replace(/</g, "\\u003c");
      const openBridgeScript = `<script>
(function() {
  var openPath = ${openPayloadJson};
  if (!openPath || typeof BroadcastChannel === 'undefined') return;
  try {
    var ch = new BroadcastChannel('modelscript:host-bridge');
    ch.addEventListener('message', function(ev) {
      if (ev.data && (ev.data.type === 'MODELSCRIPT_IDE_HEARTBEAT' || ev.data.type === 'MODELSCRIPT_READY')) {
        ch.postMessage({ type: 'MODELSCRIPT_OPEN_FILE', path: openPath });
      }
    });
    ch.postMessage({ type: 'MODELSCRIPT_OPEN_FILE', path: openPath });
  } catch (e) { /* ignore */ }
})();
</script>`;
      html = html.includes("</body>")
        ? html.replace("</body>", `${openBridgeScript}\n</body>`)
        : `${html}\n${openBridgeScript}`;
    }
    res.status(status).type("text/html").send(html);
  });

  // Direct GitHub repository wrapper routes
  router.get("/github.com/:owner/:repo", (req, res) => {
    const { owner, repo } = req.params;
    const ref = (req.query["ref"] as string) || "main";
    res.send(renderWrapper("github", owner, repo, ref));
  });

  router.get("/github.com/:owner/:repo/tree/:ref", (req, res) => {
    const { owner, repo, ref } = req.params;
    res.send(renderWrapper("github", owner, repo, ref));
  });

  router.get("/github.com/:owner/:repo/tree/:ref/*subpath", (req, res) => {
    const { owner, repo, ref } = req.params;
    res.send(renderWrapper("github", owner, repo, ref));
  });

  // Direct GitLab repository wrapper routes
  router.get("/gitlab.com/:owner/:repo", (req, res) => {
    const { owner, repo } = req.params;
    const ref = (req.query["ref"] as string) || "main";
    res.send(renderWrapper("gitlab", owner, repo, ref));
  });

  router.get("/gitlab.com/:owner/:repo/tree/:ref", (req, res) => {
    const { owner, repo, ref } = req.params;
    res.send(renderWrapper("gitlab", owner, repo, ref));
  });

  router.get("/gitlab.com/:owner/:repo/-/tree/:ref", (req, res) => {
    const { owner, repo, ref } = req.params;
    res.send(renderWrapper("gitlab", owner, repo, ref));
  });

  router.get("/gitlab.com/:owner/:repo/-/tree/:ref/*subpath", (req, res) => {
    const { owner, repo, ref } = req.params;
    res.send(renderWrapper("gitlab", owner, repo, ref));
  });

  // Direct ModelScript Space repository wrapper routes
  router.get("/modelscript.net/:owner/:repo", (req, res) => {
    const { owner, repo } = req.params;
    const ref = (req.query["ref"] as string) || "main";
    res.send(renderWrapper("modelscript", owner, repo, ref));
  });

  router.get("/modelscript.net/:owner/:repo/tree/:ref", (req, res) => {
    const { owner, repo, ref } = req.params;
    res.send(renderWrapper("modelscript", owner, repo, ref));
  });

  router.get("/modelscript.net/:owner/:repo/tree/:ref/*subpath", (req, res) => {
    const { owner, repo, ref } = req.params;
    res.send(renderWrapper("modelscript", owner, repo, ref));
  });

  return router;
}
