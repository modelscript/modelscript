// SPDX-License-Identifier: AGPL-3.0-or-later

import { ModelScriptEmbed, type ModelScriptEmbedOptions } from "./client.js";
import type { EmbedDialect, EmbedViewMode, ZoomInterceptionMode } from "./protocol.js";

const BaseElement = typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as unknown as typeof HTMLElement);

const EMBED_HOST_STYLES = `
:host {
  display: block;
  width: var(--modelscript-embed-width, 100%);
  height: var(--modelscript-embed-height, auto);
  min-height: var(--modelscript-embed-min-height, 400px);
  border-radius: var(--modelscript-embed-radius, 8px);
  overflow: hidden;
  background: var(--modelscript-embed-bg, transparent);
}
.ms-embed-container {
  width: 100%;
  height: 100%;
  min-height: var(--modelscript-embed-min-height, 400px);
  position: relative;
  overflow: hidden;
  border-radius: var(--modelscript-embed-radius, 8px);
}
.ms-embed-poster {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  width: 100%;
  height: 100%;
  min-height: inherit;
  padding: 24px;
  box-sizing: border-box;
  text-align: center;
  cursor: pointer;
  font-family: var(--font-sans, system-ui, -apple-system, sans-serif);
  background: linear-gradient(145deg, #0f172a 0%, #111827 100%);
  color: #f8fafc;
  border: 1px solid rgba(148, 163, 184, 0.25);
  border-radius: var(--modelscript-embed-radius, 8px);
}
.ms-embed-poster[data-theme="light"] {
  background: linear-gradient(145deg, #f8fafc 0%, #eef2f6 100%);
  color: #0f172a;
  border-color: rgba(15, 23, 42, 0.14);
}
.ms-embed-poster-badge {
  display: inline-flex;
  align-items: center;
  padding: 3px 10px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.06em;
  text-transform: uppercase;
  background: rgba(6, 182, 212, 0.16);
  color: #22d3ee;
  border: 1px solid rgba(6, 182, 212, 0.35);
}
.ms-embed-poster[data-theme="light"] .ms-embed-poster-badge {
  background: rgba(8, 145, 178, 0.1);
  color: #0e7490;
  border-color: rgba(8, 145, 178, 0.28);
}
.ms-embed-poster-title {
  font-size: 16px;
  font-weight: 600;
  line-height: 1.35;
  max-width: 420px;
}
.ms-embed-poster-img {
  max-width: 100%;
  max-height: 220px;
  border-radius: 6px;
  object-fit: contain;
}
.ms-embed-poster-btn {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 10px 18px;
  border-radius: 999px;
  border: 1px solid rgba(34, 211, 238, 0.5);
  background: #0e7490;
  color: #ffffff;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  box-shadow: 0 6px 18px rgba(14, 116, 144, 0.35);
}
.ms-embed-poster-btn:hover {
  background: #155e75;
}
.ms-embed-poster-btn:focus-visible {
  outline: 2px solid #22d3ee;
  outline-offset: 2px;
}
.ms-embed-poster[data-theme="light"] .ms-embed-poster-btn:focus-visible {
  outline-color: #0e7490;
}
iframe {
  display: block;
  width: 100%;
  height: 100%;
  border: 0;
}
`;

const REMOUNT_ATTRIBUTES = new Set([
  "dialect",
  "origin",
  "artifact-id",
  "snippet-id",
  "embed-token",
  "multi-file",
  "src",
  "controls",
  "read-only",
  "auto-resize",
  "poster",
  "sandbox",
]);

function isSafePosterImageUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") && !/^\/[/\\]/.test(trimmed)) return true;
  if (trimmed.startsWith("data:image/")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" || parsed.protocol === "http:";
  } catch {
    return false;
  }
}

/**
 * Custom Web Component `<modelscript-editor>` for intranet wiki & documentation embeds.
 */
export class ModelScriptEditorElement extends BaseElement {
  private embedClient: ModelScriptEmbed | null = null;
  private posterEl: HTMLElement | null = null;
  private shadow?: ShadowRoot;
  private containerEl: HTMLElement | null = null;

  constructor() {
    super();
    if (typeof this.attachShadow === "function") {
      this.shadow = this.attachShadow({ mode: "open" });
      if (typeof document !== "undefined") {
        const style = document.createElement("style");
        style.textContent = EMBED_HOST_STYLES;
        this.shadow.appendChild(style);
      }
      const container = document.createElement("div");
      container.className = "ms-embed-container";
      container.style.width = "100%";
      container.style.height = "100%";
      container.style.minHeight = "400px";
      container.style.position = "relative";
      container.style.overflow = "hidden";
      container.style.borderRadius = "var(--modelscript-embed-radius, 8px)";
      this.containerEl = container;
      this.shadow.appendChild(container);
    }
  }

  private readEmbedConfig(container: HTMLElement): {
    options: ModelScriptEmbedOptions;
    posterEnabled: boolean;
    posterUrl: string | null;
    dialect: EmbedDialect;
    title: string | undefined;
    theme: "dark" | "light" | "auto" | undefined;
  } {
    const dialect = (this.getAttribute("dialect") as EmbedDialect) || "modelica";
    const view = (this.getAttribute("view") as EmbedViewMode) || "diagram";
    const code = this.getAttribute("code") || this.textContent?.trim() || "";
    const anchorId = this.getAttribute("anchor");
    const isMultiFile = this.hasAttribute("multi-file");
    const artifactId = this.getAttribute("artifact-id") || undefined;
    const snippetId = this.getAttribute("snippet-id") || undefined;
    const embedToken = this.getAttribute("embed-token") || undefined;
    const rawTheme = this.getAttribute("theme");
    const theme = rawTheme === "dark" || rawTheme === "light" || rawTheme === "auto" ? rawTheme : undefined;
    const origin = this.getAttribute("origin") || undefined;
    const src = this.getAttribute("src") || undefined;
    const height = this.getAttribute("height") || undefined;
    const title = this.getAttribute("title") || undefined;
    const controls = this.getAttribute("controls") || undefined;
    const sandboxAttr = this.getAttribute("sandbox");
    const sandbox = sandboxAttr !== null ? sandboxAttr : undefined;
    const readOnlyAttr = this.getAttribute("read-only");
    const readOnly = this.hasAttribute("read-only") && readOnlyAttr !== "false" && readOnlyAttr !== "0";
    const autoResizeAttr = this.getAttribute("auto-resize");
    const autoResize = this.hasAttribute("auto-resize") && autoResizeAttr !== "false" && autoResizeAttr !== "0";
    const posterAttr = this.getAttribute("poster");
    const posterEnabled = this.hasAttribute("poster") && posterAttr !== "false" && posterAttr !== "0";
    const posterUrl =
      posterAttr && posterAttr !== "true" && posterAttr !== "1" && isSafePosterImageUrl(posterAttr)
        ? posterAttr.trim()
        : null;

    const zoomMode = (this.getAttribute("zoom-mode") as ZoomInterceptionMode) || undefined;

    const initialHeight = height ?? (autoResize ? "480px" : undefined);

    if (height) {
      container.style.height = height;
      container.style.minHeight = "0";
    } else if (autoResize) {
      container.style.height = "auto";
      container.style.minHeight = "200px";
    } else {
      container.style.height = "100%";
      container.style.minHeight = "400px";
    }

    return {
      dialect,
      title,
      theme,
      posterEnabled,
      posterUrl,
      options: {
        container,
        dialect,
        code,
        view,
        isMultiFile,
        ...(anchorId ? { anchor: { elementId: anchorId } } : {}),
        ...(zoomMode ? { zoomMode } : {}),
        ...(artifactId ? { artifactId } : {}),
        ...(snippetId ? { snippetId } : {}),
        ...(embedToken ? { embedToken } : {}),
        ...(theme ? { theme } : {}),
        ...(origin ? { embedOrigin: origin } : {}),
        ...(src ? { src } : {}),
        ...(initialHeight ? { height: initialHeight } : {}),
        ...(title ? { title } : {}),
        ...(controls ? { controls } : {}),
        ...(sandbox !== undefined ? { sandbox } : {}),
        ...(readOnly ? { readOnly } : {}),
        ...(autoResize ? { autoResize } : {}),
      },
    };
  }

  private mountEmbed(options: ModelScriptEmbedOptions): void {
    this.clearPoster();
    this.embedClient = new ModelScriptEmbed(options);
    this.embedClient.getIframe().setAttribute("part", "iframe");
  }

  private clearPoster(): void {
    if (this.posterEl) {
      this.posterEl.remove();
      this.posterEl = null;
    }
  }

  private renderPosterCard(
    container: HTMLElement,
    info: {
      dialect: EmbedDialect;
      title: string | undefined;
      theme: "dark" | "light" | "auto" | undefined;
      posterUrl: string | null;
      options: ModelScriptEmbedOptions;
    },
  ): void {
    if (typeof document === "undefined") return;
    this.clearPoster();

    const card = document.createElement("div");
    card.className = "ms-embed-poster";
    card.setAttribute("part", "poster");
    const resolvedTheme =
      info.theme === "light" || info.theme === "dark"
        ? info.theme
        : typeof window !== "undefined" && window.matchMedia?.("(prefers-color-scheme: light)")?.matches
          ? "light"
          : "dark";
    card.setAttribute("data-theme", resolvedTheme);

    const badge = document.createElement("span");
    badge.className = "ms-embed-poster-badge";
    badge.textContent = info.dialect.toUpperCase();
    card.appendChild(badge);

    const modelTitle = info.title || "Interactive Engineering Model";
    const heading = document.createElement("div");
    heading.className = "ms-embed-poster-title";
    heading.textContent = modelTitle;
    card.appendChild(heading);

    if (info.posterUrl) {
      const img = document.createElement("img");
      img.className = "ms-embed-poster-img";
      img.src = info.posterUrl;
      img.alt = info.title || `${info.dialect} model preview`;
      card.appendChild(img);
    }

    const button = document.createElement("button");
    button.type = "button";
    button.className = "ms-embed-poster-btn";
    button.setAttribute("part", "poster-button");
    button.setAttribute("aria-label", `Run interactive model: ${modelTitle}`);
    button.textContent = "▶ Run Interactive Model";
    card.appendChild(button);

    let activated = false;
    const activate = (ev?: { stopPropagation?: () => void }) => {
      ev?.stopPropagation?.();
      if (activated) return;
      activated = true;
      this.mountEmbed(info.options);
    };

    button.addEventListener("click", activate);
    card.addEventListener("click", activate);

    this.posterEl = card;
    container.appendChild(card);
  }

  connectedCallback(): void {
    if (this.embedClient) {
      this.embedClient.destroy();
      this.embedClient = null;
    }
    this.clearPoster();

    const container = this.containerEl ?? (this.shadow?.firstElementChild as HTMLElement | null | undefined);
    if (!container) return;

    const config = this.readEmbedConfig(container);
    if (config.posterEnabled) {
      this.renderPosterCard(container, config);
      return;
    }

    this.mountEmbed(config.options);
  }

  disconnectedCallback(): void {
    this.clearPoster();
    if (this.embedClient) {
      this.embedClient.destroy();
      this.embedClient = null;
    }
  }

  static get observedAttributes(): string[] {
    return [
      "dialect",
      "origin",
      "artifact-id",
      "snippet-id",
      "embed-token",
      "multi-file",
      "code",
      "view",
      "anchor",
      "zoom-mode",
      "theme",
      "src",
      "height",
      "title",
      "controls",
      "read-only",
      "auto-resize",
      "poster",
      "sandbox",
    ];
  }

  attributeChangedCallback(name: string, _oldValue: string | null, newValue: string | null): void {
    if (!this.embedClient && !this.posterEl) return;
    if (this.posterEl && !this.embedClient) {
      if (
        this.isConnected &&
        (name === "poster" ||
          name === "title" ||
          name === "dialect" ||
          name === "theme" ||
          REMOUNT_ATTRIBUTES.has(name))
      ) {
        this.disconnectedCallback();
        this.connectedCallback();
      }
      return;
    }
    if (!this.embedClient) return;
    if (name === "code") {
      if (newValue !== null) this.embedClient.setCode(newValue);
    } else if (name === "view") {
      if (newValue !== null) this.embedClient.setView(newValue as EmbedViewMode);
    } else if (name === "anchor") {
      if (newValue !== null) this.embedClient.setAnchor({ elementId: newValue });
    } else if (name === "zoom-mode") {
      if (newValue !== null) this.embedClient.setZoomMode(newValue as ZoomInterceptionMode);
    } else if (name === "theme" && (newValue === "dark" || newValue === "light" || newValue === "auto")) {
      this.embedClient.setTheme(newValue);
    } else if (name === "title") {
      this.embedClient.getIframe().title = newValue || "ModelScript Embedded Editor";
    } else if (name === "height") {
      const container = this.containerEl ?? (this.shadow?.firstElementChild as HTMLElement | null | undefined);
      if (container) {
        container.style.height = newValue || "100%";
        container.style.minHeight = newValue ? "0" : "400px";
        const iframe = this.embedClient.getIframe();
        iframe.style.height = newValue || "100%";
      }
    } else if (REMOUNT_ATTRIBUTES.has(name)) {
      if (this.isConnected) {
        this.disconnectedCallback();
        this.connectedCallback();
      }
    }
  }
}

/**
 * Custom HTML Web Component: `<modelscript-viewer>`
 *
 * Example usage:
 * ```html
 * <modelscript-viewer
 *   dialect="modelica"
 *   view="diagram"
 *   anchor="R1"
 *   code="model RLC ... end RLC;">
 * </modelscript-viewer>
 * ```
 */
export class ModelScriptViewerElement extends ModelScriptEditorElement {}

// Automatically define custom elements if in browser environment
if (typeof customElements !== "undefined") {
  if (!customElements.get("modelscript-editor")) {
    customElements.define("modelscript-editor", ModelScriptEditorElement);
  }
  if (!customElements.get("modelscript-viewer")) {
    customElements.define("modelscript-viewer", ModelScriptViewerElement);
  }
}
