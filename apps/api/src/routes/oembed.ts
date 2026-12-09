// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * oEmbed Provider Route (https://oembed.com/)
 *
 * Implements the standard oEmbed protocol endpoint:
 *   GET /api/v1/oembed?url=...&format=json
 *
 * Enables automatic rich interactive iframe and preview card embedding in
 * Notion, Slack, Discord, Twitter, Reddit, Discourse, and Medium.
 */

import { decompressEmbedPayload } from "@modelscript/embed";
import type { Request, Response, Router } from "express";
import { Router as createRouter } from "express";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { LibraryDatabase } from "../database.js";
import { JWT_SECRET, optionalAuth, requireAuth } from "../middleware/auth-middleware.js";
import { registerTypedRoute } from "../middleware/typed-route.js";
import { resolveRequestHost } from "../util/seo-injector.js";
import { isCorporateOrAirgapTier } from "../util/tier-presets.js";
import {
  formatOgPercent,
  formatOgRmse,
  isTrainingRecipeViewType,
  parseTrainingRecipePreview,
  type TrainingRecipeOgInput,
  type TrainingRecipeViewType,
} from "./og.js";
import { AUTH_SECURITY } from "./openapi/schemas.js";

const OEMBED_KIND_LABELS: Record<TrainingRecipeViewType, string> = {
  "training-recipe": "Training Recipe",
  "memory-shard": "Memory Shard",
  "dataset-pretrain": "Pretrain Dataset",
  "dataset-posttrain": "Posttrain Dataset",
};

export interface TrainingRecipeOembedMetadata {
  title: string;
  description: string;
  thumbnailUrl?: string | undefined;
}

/**
 * Formats rich oEmbed title, description, and OG thumbnail URL for `training-recipe`,
 * `memory-shard`, `dataset-pretrain`, and `dataset-posttrain` posts.
 */
export function formatTrainingRecipeOembedMetadata(
  input: TrainingRecipeOgInput,
  options?: {
    host?: string | undefined;
    postId?: number | string | undefined;
    existingThumbnailUrl?: string | null | undefined;
    defaultTitle?: string | undefined;
  },
): TrainingRecipeOembedMetadata {
  const parsed = parseTrainingRecipePreview(input, options?.defaultTitle || "ModelScript ML Artifact");
  const kindLabel = OEMBED_KIND_LABELS[parsed.kind];

  const scaleMode = [parsed.parameterScale, parsed.mode].filter(Boolean).join(" · ");
  const modelSummary = parsed.baseModel
    ? scaleMode
      ? `${parsed.baseModel} (${scaleMode})`
      : parsed.baseModel
    : scaleMode || undefined;

  const titleSegments: string[] = [parsed.title];
  if (modelSummary) titleSegments.push(modelSummary);
  if (parsed.gate1To4PassRate !== undefined) {
    titleSegments.push(`Gate 1–4: ${formatOgPercent(parsed.gate1To4PassRate)}`);
  }
  if (parsed.passAt1 !== undefined) {
    titleSegments.push(`Pass@1: ${formatOgPercent(parsed.passAt1)}`);
  }
  if (parsed.embedderId && (parsed.kind === "memory-shard" || !modelSummary)) {
    titleSegments.push(`Embedder: ${parsed.embedderId}`);
  }

  const descSegments: string[] = [kindLabel];
  if (parsed.packageRef && parsed.packageRef !== parsed.title) {
    descSegments.push(parsed.packageRef);
  }
  if (modelSummary) {
    descSegments.push(`Base: ${modelSummary}`);
  }
  if (parsed.mStart !== undefined && parsed.mMax !== undefined) {
    descSegments.push(`m: ${parsed.mStart}→${parsed.mMax}`);
  }
  if (parsed.embedderId) {
    const embParts = [
      parsed.embedderId,
      parsed.dimension !== undefined ? `${parsed.dimension}d` : undefined,
      parsed.quantization,
    ].filter(Boolean);
    descSegments.push(`Embedder: ${embParts.join(" · ")}`);
  }
  if (parsed.gate1To4PassRate !== undefined) {
    descSegments.push(`Gate 1–4: ${formatOgPercent(parsed.gate1To4PassRate)}`);
  }
  if (parsed.passAt1 !== undefined) {
    descSegments.push(`Pass@1: ${formatOgPercent(parsed.passAt1)}`);
  }
  if (parsed.simRmse !== undefined) {
    descSegments.push(`Sim RMSE: ${formatOgRmse(parsed.simRmse)}`);
  }
  if (parsed.independentReproductions !== undefined) {
    descSegments.push(`${parsed.independentReproductions}× Reproduced`);
  }

  const thumbnailUrl =
    options?.existingThumbnailUrl ||
    (options?.host && options?.postId !== undefined
      ? `${options.host}/api/v1/og/post/${options.postId}.png`
      : undefined);

  return {
    title: titleSegments.join(" · "),
    description: descSegments.join(" · "),
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
  };
}

function getEmbedSigningSecret(): string {
  return process.env["EMBED_TOKEN_SECRET"] || process.env["JWT_SECRET"] || JWT_SECRET;
}

function requiresCorporateEmbedAuth(database: LibraryDatabase): boolean {
  const settings = database.isOpen() ? database.getInstanceSettings() : undefined;
  if (!settings) return false;
  if (settings.federationMode === "disabled" && settings.registrationMode !== "open") {
    return true;
  }
  return process.env["NODE_ENV"] === "production" && isCorporateOrAirgapTier(settings);
}

export interface SignedEmbedTokenPayload {
  artifactId: string;
  allowedOrigins?: string[];
  exp: number;
  issuedBy?: number;
}

export function createSignedEmbedToken(payload: SignedEmbedTokenPayload): string {
  const data = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = crypto.createHmac("sha256", getEmbedSigningSecret()).update(data).digest("base64url");
  return `${data}.${sig}`;
}

export function verifySignedEmbedToken(
  token: string,
  expectedArtifactId?: string,
  requestOrigin?: string,
): { valid: boolean; payload?: SignedEmbedTokenPayload; reason?: string } {
  if (typeof token !== "string" || !token || !token.includes(".")) {
    return { valid: false, reason: "Malformed embed token" };
  }
  const [data, sig] = token.split(".");
  if (!data || !sig) {
    return { valid: false, reason: "Malformed embed token segments" };
  }
  const expectedSig = crypto.createHmac("sha256", getEmbedSigningSecret()).update(data).digest("base64url");
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false, reason: "Invalid embed token signature" };
  }

  try {
    const payload = JSON.parse(Buffer.from(data, "base64url").toString("utf8")) as SignedEmbedTokenPayload;
    if (typeof payload.exp !== "number" || Date.now() > payload.exp) {
      return { valid: false, reason: "Embed token has expired" };
    }
    if (expectedArtifactId && String(payload.artifactId) !== String(expectedArtifactId)) {
      return { valid: false, reason: "Embed token artifactId mismatch" };
    }
    if (
      requestOrigin &&
      Array.isArray(payload.allowedOrigins) &&
      payload.allowedOrigins.length > 0 &&
      !payload.allowedOrigins.includes("*") &&
      !payload.allowedOrigins.includes(requestOrigin)
    ) {
      return { valid: false, reason: `Origin '${requestOrigin}' is not authorized for this embed token` };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, reason: "Invalid embed token payload" };
  }
}

export function renderStandaloneEmbedBundle(defaultHost: string = ""): string {
  return `// ModelScript Standalone Intranet Embed SDK v1.0.0
(function(global) {
  "use strict";
  var SCRIPT_ORIGIN = ${JSON.stringify(defaultHost)} || (document.currentScript && document.currentScript.src ? new URL(document.currentScript.src, window.location.href).origin : window.location.origin);

  class ModelScriptViewerElement extends HTMLElement {
    static get observedAttributes() {
      return ["src", "modelscript", "artifact-id", "embed-token", "code", "dialect", "view", "theme", "height", "host"];
    }
    constructor() {
      super();
      this._shadow = this.attachShadow({ mode: "open" });
      this._iframe = null;
      this._ready = false;
      this._queue = [];
      this._boundOnMessage = this._onMessage.bind(this);
    }
    connectedCallback() {
      window.addEventListener("message", this._boundOnMessage);
      this._render();
    }
    disconnectedCallback() {
      window.removeEventListener("message", this._boundOnMessage);
    }
    attributeChangedCallback() {
      if (this.isConnected) this._render();
    }
    _targetOrigin() {
      var host = this.getAttribute("host") || SCRIPT_ORIGIN;
      try {
        var parsed = new URL(host, window.location.href);
        if (parsed.protocol === "https:" || parsed.protocol === "http:") {
          return parsed.origin;
        }
      } catch (e) { /* invalid origin */ }
      return null;
    }
    _buildUrl() {
      var directSrc = this.getAttribute("src");
      if (directSrc) {
        var trimmedSrc = String(directSrc).trim();
        if (trimmedSrc.startsWith("/") && !trimmedSrc.startsWith("//")) return trimmedSrc;
        try {
          var parsedSrc = new URL(trimmedSrc, window.location.href);
          if (parsedSrc.protocol === "https:" || parsedSrc.protocol === "http:") return parsedSrc.toString();
        } catch (e) { /* Ignore invalid embed src URL and fall back to computed host */ }
      }
      var host = (this.getAttribute("host") || SCRIPT_ORIGIN).replace(/\\/$/, "");
      var params = new URLSearchParams();
      var modelscript = this.getAttribute("modelscript");
      var artifactId = this.getAttribute("artifact-id");
      var embedToken = this.getAttribute("embed-token");
      var view = this.getAttribute("view");
      var theme = this.getAttribute("theme");
      var dialect = this.getAttribute("dialect");
      var code = this.getAttribute("code") || (this.textContent ? this.textContent.trim() : "");
      if (modelscript) params.set("modelscript", modelscript);
      if (artifactId) params.set("fromArtifact", artifactId);
      if (view) params.set("view", view);
      if (theme) params.set("theme", theme);
      if (dialect) params.set("dialect", dialect);
      if (code && !modelscript && !artifactId) params.set("source", code);
      if (typeof window !== "undefined" && window.location && window.location.origin) {
        params.set("parentOrigin", window.location.origin);
      }
      var qs = params.toString();
      var hash = embedToken ? "#embed_token=" + encodeURIComponent(embedToken) : "";
      return host + "/embed/editor" + (qs ? "?" + qs : "") + hash;
    }
    _render() {
      var rawHeight = this.getAttribute("height") || "480px";
      var height = /^[0-9]+(\\.[0-9]+)?(px|%|vh|vw|rem|em)?$/.test(rawHeight.trim()) ? rawHeight.trim() : "480px";
      var url = this._buildUrl();
      this._ready = false;
      this._shadow.innerHTML =
        "<style>:host{display:block;width:100%;border-radius:8px;overflow:hidden;border:1px solid rgba(128,128,128,0.25);}iframe{width:100%;height:" +
        height +
        ";border:0;display:block;background:#0d1117;}</style>" +
        '<iframe part="iframe" allow="fullscreen; clipboard-write" loading="lazy"></iframe>';
      this._iframe = this._shadow.querySelector("iframe");
      if (this._iframe) this._iframe.src = url;
    }
    _onMessage(ev) {
      if (!this._iframe || ev.source !== this._iframe.contentWindow) return;
      var expected = this._targetOrigin();
      if (!expected || ev.origin !== expected) return;
      var msg = ev.data;
      if (!msg || typeof msg !== "object" || msg.namespace !== "modelscript-embed") return;
      if (msg.type === "EMBED_READY") {
        this._ready = true;
        while (this._queue.length > 0) {
          this._post(this._queue.shift());
        }
      }
      this.dispatchEvent(new CustomEvent("modelscript-message", { detail: msg, bubbles: true, composed: true }));
    }
    _post(payload) {
      if (!this._iframe || !this._iframe.contentWindow) return;
      var targetOrigin = this._targetOrigin();
      if (!targetOrigin) return;
      var msg = Object.assign({ namespace: "modelscript-embed" }, payload);
      if (!this._ready) {
        this._queue.push(msg);
        return;
      }
      this._iframe.contentWindow.postMessage(msg, targetOrigin);
    }
    setParam(name, value) {
      this._post({ type: "SET_PARAM", name: name, value: value });
    }
    simulate(options) {
      this._post({ type: "TRIGGER_SIMULATE", options: options || {} });
    }
    setTheme(theme) {
      this._post({ type: "SET_THEME", theme: theme });
    }
  }

  function registerViewerElement() {
    if (typeof customElements !== "undefined") {
      if (!customElements.get("modelscript-editor")) {
        customElements.define("modelscript-editor", class ModelScriptEditorElement extends ModelScriptViewerElement {});
      }
      if (!customElements.get("modelscript-viewer")) {
        customElements.define("modelscript-viewer", ModelScriptViewerElement);
      }
    }
  }

  function rehydrateEmbeds(root) {
    registerViewerElement();
    var container = root || document;
    var nodes = container.querySelectorAll("blockquote.modelscript-embed, [data-modelscript-embed]");
    var count = 0;
    nodes.forEach(function(node) {
      if (node.getAttribute("data-ms-hydrated") === "true") return;
      node.setAttribute("data-ms-hydrated", "true");
      var el = document.createElement("modelscript-editor");
      ["modelscript", "artifact-id", "embed-token", "view", "theme", "height", "dialect", "src", "host"].forEach(function(attr) {
        var val = node.getAttribute("data-" + attr) || node.getAttribute(attr);
        if (val) el.setAttribute(attr, val);
      });
      var link = node.querySelector("a[href]");
      if (link && !el.getAttribute("src") && !el.getAttribute("modelscript")) {
        el.setAttribute("src", link.getAttribute("href"));
      }
      node.replaceWith(el);
      count++;
    });
    return count;
  }

  registerViewerElement();
  if (typeof document !== "undefined") {
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", function() { rehydrateEmbeds(document); });
    } else {
      rehydrateEmbeds(document);
    }
  }

  global.ModelScriptEmbed = {
    version: "1.0.0",
    ModelScriptViewerElement: ModelScriptViewerElement,
    registerViewerElement: registerViewerElement,
    rehydrateEmbeds: rehydrateEmbeds
  };
})(typeof window !== "undefined" ? window : globalThis);
`;
}

export function oembedRouter(database: LibraryDatabase): Router {
  const router = createRouter();

  // ── Standalone Browser Bundle for <modelscript-editor> / <modelscript-viewer> ──
  router.get("/embed.js", (req: Request, res: Response): void => {
    const configuredPublicUrl = process.env["PUBLIC_URL"]?.trim();
    const origin = configuredPublicUrl
      ? configuredPublicUrl.replace(/\/+$/, "")
      : resolveRequestHost(req, "http://localhost:3001");
    res.setHeader("Content-Type", "application/javascript; charset=utf-8");
    res.setHeader("Cache-Control", configuredPublicUrl ? "public, max-age=3600" : "private, no-store");
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");

    const apiRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
    const bundleCandidates = [
      path.resolve(apiRoot, "../../packages/embed/dist/modelscript-embed.browser.js"),
      path.resolve(apiRoot, "node_modules/@modelscript/embed/dist/modelscript-embed.browser.js"),
    ];
    for (const candidate of bundleCandidates) {
      try {
        if (fs.existsSync(candidate)) {
          const bundleSource = fs.readFileSync(candidate, "utf8");
          if (bundleSource) {
            const originBootstrap = `if(typeof globalThis!=="undefined"){globalThis.__MODELSCRIPT_EMBED_ORIGIN__=${JSON.stringify(origin)};}\n`;
            res.send(`${originBootstrap}${bundleSource}`);
            return;
          }
        }
      } catch {
        // Fall through to next candidate or standalone bundle fallback
      }
    }

    res.send(renderStandaloneEmbedBundle(origin));
  });

  // ── Short-Link ModelScript Snippet Storage (Solves URL length limits for large models) ──
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/editor-snippets",
      summary: "Create a short-link ModelScript editor snippet",
      tags: ["embed"],
      middleware: [optionalAuth],
      body: {
        type: "object",
        properties: {
          code: { type: "string", required: true },
          dialect: { type: "string" },
          lang: { type: "string" },
          title: { type: "string" },
          view: { type: "string" },
          payload: { type: "object", properties: {}, additionalProperties: true },
        },
      } as const,
      responses: {
        201: {
          description: "Editor snippet created",
          schema: {
            type: "object",
            properties: {
              id: { type: "string", required: true },
              dialect: { type: "string", required: true },
              title: { type: "string", required: true, nullable: true },
              view: { type: "string", required: true },
              embedUrl: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, body, res, send }) => {
      if (requiresCorporateEmbedAuth(database) && !req.user) {
        res
          .status(401)
          .json({ error: "Authentication required to create modelscripts on corporate air-gapped instances." });
        return;
      }

      const { code, dialect, lang, title, view, payload } = body ?? {};
      if (typeof code !== "string" || code.trim().length === 0) {
        res.status(400).json({ error: "Field 'code' is required and must be a non-empty string." });
        return;
      }
      if (code.length > 2 * 1024 * 1024) {
        res.status(413).json({ error: "ModelScript snippet exceeds maximum size of 2 MB." });
        return;
      }

      const effectiveDialect = String(dialect || lang || "modelica").slice(0, 64);
      const effectiveTitle = typeof title === "string" ? title.slice(0, 200) : null;
      const effectiveView = typeof view === "string" ? view.slice(0, 32) : "diagram";
      const serializedPayload = JSON.stringify({
        ...(payload && typeof payload === "object" ? payload : {}),
        v: 1,
        lang: effectiveDialect,
        code,
        ...(effectiveTitle ? { title: effectiveTitle } : {}),
        view: effectiveView,
      });
      if (serializedPayload.length > 2.5 * 1024 * 1024) {
        res.status(413).json({ error: "ModelScript payload exceeds maximum size of 2.5 MB." });
        return;
      }

      const id = database.saveEditorSnippet(serializedPayload, effectiveDialect, effectiveTitle, req.user?.id ?? null);

      send(201, {
        id,
        dialect: effectiveDialect,
        title: effectiveTitle,
        view: effectiveView,
        embedUrl: `/embed/editor?modelscript=${id}`,
      });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/editor-snippets/:id",
      summary: "Retrieve a stored ModelScript editor snippet",
      tags: ["embed"],
      middleware: [optionalAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      responses: {
        200: {
          description: "Stored editor snippet",
          schema: {
            type: "object",
            properties: {
              id: { type: "string", required: true },
              dialect: { type: "string", required: true },
              code: { type: "string", required: true },
              title: { type: "string", required: true, nullable: true },
              view: { type: "string", required: true },
              payload: { type: "object", required: true, properties: {}, additionalProperties: true },
              created_at: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, res, send }) => {
      if (requiresCorporateEmbedAuth(database) && !req.user) {
        res
          .status(401)
          .json({ error: "Authentication required to view modelscripts on corporate air-gapped instances." });
        return;
      }
      const id = params.id;
      if (!id) {
        res.status(400).json({ error: "Missing modelscript ID" });
        return;
      }
      const snippet = database.getEditorSnippet(id);
      if (!snippet) {
        res.status(404).json({ error: "ModelScript snippet not found" });
        return;
      }
      let parsedPayload: Record<string, unknown> = {};
      if (snippet.payload_json) {
        try {
          parsedPayload = JSON.parse(snippet.payload_json) as Record<string, unknown>;
        } catch {
          parsedPayload = {};
        }
      }
      const isCorporate = isCorporateOrAirgapTier(database.isOpen() ? database.getInstanceSettings() : undefined);
      res.setHeader("Cache-Control", isCorporate ? "private, no-store" : "public, max-age=86400");
      send(200, {
        id: snippet.id,
        dialect: snippet.dialect,
        code: typeof parsedPayload["code"] === "string" ? parsedPayload["code"] : "",
        title: snippet.title ?? (typeof parsedPayload["title"] === "string" ? parsedPayload["title"] : null),
        view: typeof parsedPayload["view"] === "string" ? parsedPayload["view"] : "diagram",
        payload: parsedPayload,
        created_at: snippet.created_at,
      });
    },
  );

  // ── Signed Intranet Embed Tokens (Cookie-free authentication for cross-origin iframes) ──
  registerTypedRoute(
    router,
    {
      method: "post",
      mountPath: "/api/v1",
      path: "/artifacts/:id/embed-token",
      summary: "Generate a signed intranet embed token for an artifact view",
      tags: ["embed"],
      security: AUTH_SECURITY,
      middleware: [requireAuth],
      params: {
        type: "object",
        properties: {
          id: { type: "string", required: true },
        },
      } as const,
      body: {
        type: "object",
        properties: {
          allowedOrigins: { type: "array", items: { type: "string" } },
          ttlSeconds: { type: "number" as "number" | "string" },
        },
      } as const,
      responses: {
        201: {
          description: "Signed embed token created",
          schema: {
            type: "object",
            properties: {
              artifactId: { type: "string", required: true },
              embedToken: { type: "string", required: true },
              expiresAt: { type: "string", required: true },
              embedUrl: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, params, body, res, send }) => {
      const artifactId = params.id;
      if (!artifactId) {
        res.status(400).json({ error: "Missing artifact ID" });
        return;
      }
      const artifact = database.getArtifactView(artifactId);
      if (!artifact) {
        res.status(404).json({ error: "Artifact not found" });
        return;
      }
      let isPrivate = false;
      try {
        const cfg =
          typeof artifact.view_config === "string"
            ? (JSON.parse(artifact.view_config) as Record<string, unknown>)
            : (artifact.view_config as Record<string, unknown> | undefined);
        if (cfg && (cfg["private"] === true || cfg["visibility"] === "private" || cfg["visibility"] === "direct")) {
          isPrivate = true;
        }
      } catch {
        // Default to non-private when view_config JSON is malformed
      }
      const ownerId = artifact.creator_id ?? artifact.author_id;
      const isAdmin = req.user?.role === "admin" || req.user?.accountType === "admin";
      if (isPrivate && !isAdmin && (!req.user || !ownerId || ownerId !== req.user.id)) {
        res.status(403).json({ error: "Forbidden: Only the owner of a private artifact can generate an embed token" });
        return;
      }
      const { allowedOrigins, ttlSeconds } = body ?? {};
      const ttl = Math.min(Math.max(Number(ttlSeconds) || 86400 * 7, 60), 86400 * 365);
      const origins = Array.isArray(allowedOrigins)
        ? allowedOrigins.filter((o): o is string => typeof o === "string" && o.trim().length > 0)
        : undefined;

      const exp = Date.now() + ttl * 1000;
      const token = createSignedEmbedToken({
        artifactId,
        ...(origins ? { allowedOrigins: origins } : {}),
        exp,
        ...(req.user?.id ? { issuedBy: req.user.id } : {}),
      });

      send(201, {
        artifactId,
        embedToken: token,
        expiresAt: new Date(exp).toISOString(),
        embedUrl: `/embed/editor?fromArtifact=${encodeURIComponent(artifactId)}#embed_token=${encodeURIComponent(token)}`,
      });
    },
  );

  registerTypedRoute(
    router,
    {
      method: "get",
      mountPath: "/api/v1",
      path: "/oembed",
      summary: "Resolve oEmbed metadata for an embeddable URL",
      tags: ["embed"],
      middleware: [optionalAuth],
      query: {
        type: "object",
        properties: {
          url: { type: "string", description: "Target URL to unfurl." },
          format: { type: "string", description: "Response format (only 'json' is supported)." },
          maxwidth: { type: "string", description: "Maximum embed width in pixels." },
          maxheight: { type: "string", description: "Maximum embed height in pixels." },
          embed_token: { type: "string", description: "Optional signed embed token." },
        },
      } as const,
      responses: {
        200: {
          description: "oEmbed rich response payload",
          schema: {
            type: "object",
            properties: {
              type: { type: "string", required: true },
              version: { type: "string", required: true },
              title: { type: "string", required: true },
              description: { type: "string" },
              author_name: { type: "string", required: true },
              author_url: { type: "string", required: true },
              provider_name: { type: "string", required: true },
              provider_url: { type: "string", required: true },
              cache_age: { type: "number", required: true },
              thumbnail_url: { type: "string", required: true },
              thumbnail_width: { type: "number", required: true },
              thumbnail_height: { type: "number", required: true },
              width: { type: "number", required: true },
              height: { type: "number", required: true },
              html: { type: "string", required: true },
            },
          } as const,
        },
      },
    },
    ({ req, query, res, send }) => {
      const rawUrl = query.url ?? "";
      const format = query.format || "json";
      const maxWidth = parseInt(query.maxwidth ?? "", 10) || 800;
      const maxHeight = parseInt(query.maxheight ?? "", 10) || 520;

      if (!rawUrl) {
        res.status(400).json({ error: "Missing required 'url' parameter" });
        return;
      }

      if (format.toLowerCase() !== "json") {
        res.status(501).json({ error: "Only JSON format is supported by this oEmbed provider" });
        return;
      }

      let parsedUrl: URL;
      try {
        parsedUrl = new URL(rawUrl);
      } catch {
        res.status(400).json({ error: "Invalid URL provided" });
        return;
      }

      if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
        res.status(400).json({ error: "Invalid URL protocol; only http and https are supported" });
        return;
      }

      const canonicalHost = resolveRequestHost(req, parsedUrl.origin);
      if (process.env["NODE_ENV"] === "production" && process.env["PUBLIC_URL"]) {
        try {
          const expectedOrigin = new URL(process.env["PUBLIC_URL"]).origin;
          if (parsedUrl.origin !== expectedOrigin && parsedUrl.origin !== canonicalHost) {
            res.status(400).json({ error: "URL origin is not supported by this oEmbed provider" });
            return;
          }
        } catch {
          // Ignore malformed PUBLIC_URL environment variable
        }
      }

      const settings = database.getInstanceSettings();
      const isCorporate = isCorporateOrAirgapTier(settings);
      let shouldDisablePublicCache = isCorporate;
      const brandName = settings.instanceName || "ModelScript Network";
      const host = process.env["NODE_ENV"] === "production" ? canonicalHost : parsedUrl.origin;
      let title = `${brandName} Interactive Engineering Model`;
      let description: string | undefined;
      let authorName = `${brandName} Community`;
      let authorUrl = host;
      let thumbnailUrl = `${host}/api/v1/artifacts/default-thumb.webp`;
      let embedSrc = "";

      // 1. Check if URL references a stored modelscript snippet (?modelscript=<id>)
      const snippetId = parsedUrl.searchParams.get("modelscript");
      if (snippetId) {
        const snippet = database.getEditorSnippet(snippetId);
        if (snippet) {
          title = snippet.title || `${snippet.dialect.toUpperCase()} Engineering Simulation`;
        }
        embedSrc = `${host}/embed/editor?modelscript=${encodeURIComponent(snippetId)}`;
      }

      // 2. Check if URL contains compressed ModelScript/Embed permalink hash (#m=...)
      if (!embedSrc && parsedUrl.hash && parsedUrl.hash.includes("m=")) {
        const hashPart = parsedUrl.hash.startsWith("#") ? parsedUrl.hash.slice(1) : parsedUrl.hash;
        const mIdx = hashPart.indexOf("m=");
        const token = mIdx !== -1 ? hashPart.slice(mIdx + 2) : "";
        if (token) {
          const payload = decompressEmbedPayload(token);
          if (payload) {
            if (payload.title) {
              title = payload.title;
            } else if (payload.lang) {
              title = `${payload.lang.toUpperCase()} Engineering Simulation`;
            }
            if (payload.anchor?.elementId) {
              title += ` (${payload.anchor.elementId})`;
            }
          }
        }
        embedSrc = `${host}/embed/editor#m=${token}`;
      }

      // 3. Check if URL is a social post permalink (/p/:id or /posts/:id)
      const postMatch = parsedUrl.pathname.match(/\/(?:p|posts)\/(\d+)/);
      if (postMatch && postMatch[1]) {
        const embedTokenParam = query.embed_token || parsedUrl.searchParams.get("embed_token") || undefined;
        const hasValidEmbedToken = embedTokenParam
          ? verifySignedEmbedToken(embedTokenParam, undefined, req.headers.origin).valid
          : false;
        if (requiresCorporateEmbedAuth(database) && !req.user && !hasValidEmbedToken) {
          res
            .status(401)
            .json({ error: "Authentication required to unfurl internal posts on corporate air-gapped instances." });
          return;
        }
        if (hasValidEmbedToken || requiresCorporateEmbedAuth(database)) {
          shouldDisablePublicCache = true;
        }

        const postId = postMatch[1];
        try {
          const post = database.getPost(postId, req.user?.id);
          if (post) {
            const vis = post.visibility || "public";
            if (vis !== "public") {
              shouldDisablePublicCache = true;
            }
            if (vis === "followers" || vis === "direct" || vis === "private") {
              let canAccess = hasValidEmbedToken;
              if (!canAccess && req.user) {
                if (req.user.id === post.author_id || req.user.role === "admin" || req.user.accountType === "admin") {
                  canAccess = true;
                } else if (vis === "followers") {
                  canAccess = database.isFollowing(req.user.id, post.author_id);
                } else if (vis === "direct" && req.user.username) {
                  const escaped = req.user.username.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                  canAccess = new RegExp(`(?:^|\\s)@${escaped}\\b`, "i").test(post.content || "");
                }
              }
              if (!canAccess) {
                res
                  .status(403)
                  .json({ error: "Forbidden: Private or followers-only posts cannot be embedded publicly" });
                return;
              }
            }

            const postExt = post as typeof post & {
              author?: { display_name?: string | undefined; username?: string | undefined } | undefined;
              artifact_id?: number | string | null | undefined;
            };
            title = post.title || post.content?.slice(0, 60) || title;
            const author =
              post.display_name || post.username || postExt.author?.display_name || postExt.author?.username;
            if (author) {
              authorName = author;
              authorUrl = `${host}/u/${post.username || postExt.author?.username || ""}`;
            }
            if (post.thumbnail_url) {
              thumbnailUrl = post.thumbnail_url;
            }
            const artId = postExt.artifact_id || post.artifact_view_id;
            if (artId) {
              try {
                const art = database.getArtifactView(artId);
                if (art && isTrainingRecipeViewType(art.view_type)) {
                  const viewConfig =
                    typeof art.view_config === "string" || (art.view_config && typeof art.view_config === "object")
                      ? (art.view_config as string | Record<string, unknown>)
                      : null;
                  const rich = formatTrainingRecipeOembedMetadata(
                    {
                      id: post.id,
                      title: post.title || art.title,
                      content: post.content,
                      username: post.username,
                      display_name: post.display_name,
                      view_type: art.view_type,
                      view_config: viewConfig,
                    },
                    {
                      host,
                      postId: post.id,
                      existingThumbnailUrl: post.thumbnail_url,
                      defaultTitle: title,
                    },
                  );
                  title = rich.title;
                  description = rich.description;
                  if (rich.thumbnailUrl) {
                    thumbnailUrl = rich.thumbnailUrl;
                  }
                }
              } catch {
                // Fall back to standard post metadata
              }
            }
            if (!embedSrc && artId) {
              embedSrc = `${host}/embed/editor#m=artifact-${artId}`;
            }
          }
        } catch {
          // Fall back to default title
        }
      }

      // 4. Check if URL is a direct artifact viewer link (/render-artifact/:id or ?fromArtifact=:id)
      const fromArtifactParam = parsedUrl.searchParams.get("fromArtifact");
      const renderArtifactMatch = parsedUrl.pathname.match(/\/render-artifact\/([^/]+)/);
      if (!embedSrc && (fromArtifactParam || renderArtifactMatch?.[1])) {
        const artId = fromArtifactParam || renderArtifactMatch![1]!;
        embedSrc = `${host}/embed/editor?fromArtifact=${encodeURIComponent(artId)}#m=artifact-${encodeURIComponent(artId)}`;
      }

      // Default fallback embed src if none derived
      if (!embedSrc) {
        const fallbackParams = new URLSearchParams(parsedUrl.search);
        const fallbackToken = fallbackParams.get("embed_token");
        fallbackParams.delete("embed_token");
        const fallbackQs = fallbackParams.toString();
        let fallbackHash = parsedUrl.hash || "";
        if (fallbackToken && !fallbackHash.includes("embed_token=")) {
          fallbackHash = fallbackHash
            ? `${fallbackHash}&embed_token=${encodeURIComponent(fallbackToken)}`
            : `#embed_token=${encodeURIComponent(fallbackToken)}`;
        }
        embedSrc = `${host}/embed/editor${fallbackQs ? `?${fallbackQs}` : ""}${fallbackHash}`;
      }

      const width = Math.min(maxWidth, 1200);
      const height = Math.min(maxHeight, 800);

      const escapeHtmlAttr = (str: string): string =>
        str
          .replace(/&/g, "&amp;")
          .replace(/"/g, "&quot;")
          .replace(/'/g, "&#39;")
          .replace(/</g, "&lt;")
          .replace(/>/g, "&gt;");

      const safeEmbedSrc = escapeHtmlAttr(embedSrc);
      const iframeHtml = `<iframe src="${safeEmbedSrc}" width="100%" height="${height}" frameborder="0" allow="fullscreen" sandbox="allow-scripts allow-same-origin allow-popups allow-forms allow-downloads" style="border: 1px solid rgba(6,182,212,0.3); border-radius: 8px;"></iframe>`;

      res.setHeader("Content-Type", "application/json");
      res.setHeader("Cache-Control", shouldDisablePublicCache ? "private, no-store" : "public, max-age=86400"); // 24h cache on public tiers

      send(200, {
        type: "rich",
        version: "1.0",
        title,
        ...(description ? { description } : {}),
        author_name: authorName,
        author_url: authorUrl,
        provider_name: brandName,
        provider_url: host,
        cache_age: shouldDisablePublicCache ? 0 : 86400,
        thumbnail_url: thumbnailUrl,
        thumbnail_width: 1200,
        thumbnail_height: 630,
        width,
        height,
        html: iframeHtml,
      });
    },
  );

  return router;
}
