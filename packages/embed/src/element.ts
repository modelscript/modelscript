// SPDX-License-Identifier: AGPL-3.0-or-later

import { ModelScriptEmbed } from "./client.js";
import type { EmbedDialect, EmbedViewMode, ZoomInterceptionMode } from "./protocol.js";

const BaseElement = typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as unknown as typeof HTMLElement);

/**
 * Custom Web Component `<modelscript-editor>` for intranet wiki & documentation embeds.
 */
export class ModelScriptEditorElement extends BaseElement {
  private embedClient: ModelScriptEmbed | null = null;
  private shadow?: ShadowRoot;

  constructor() {
    super();
    if (typeof this.attachShadow === "function") {
      this.shadow = this.attachShadow({ mode: "open" });
      const container = document.createElement("div");
      container.style.width = "100%";
      container.style.height = "100%";
      container.style.minHeight = "400px";
      container.style.position = "relative";
      container.style.overflow = "hidden";
      container.style.borderRadius = "8px";
      this.shadow.appendChild(container);
    }
  }

  connectedCallback(): void {
    if (this.embedClient) {
      this.embedClient.destroy();
      this.embedClient = null;
    }

    const dialect = (this.getAttribute("dialect") as EmbedDialect) || "modelica";
    const view = (this.getAttribute("view") as EmbedViewMode) || "diagram";
    const code = this.getAttribute("code") || this.textContent?.trim() || "";
    const anchorId = this.getAttribute("anchor");
    const isMultiFile = this.hasAttribute("multi-file");
    const artifactId = this.getAttribute("artifact-id") || undefined;
    const snippetId = this.getAttribute("snippet-id") || undefined;
    const embedToken = this.getAttribute("embed-token") || undefined;
    const theme = (this.getAttribute("theme") as "dark" | "light") || undefined;
    const origin = this.getAttribute("origin") || undefined;
    const src = this.getAttribute("src") || undefined;
    const height = this.getAttribute("height") || undefined;
    const controls = this.getAttribute("controls") || undefined;
    const readOnlyAttr = this.getAttribute("read-only");
    const readOnly = this.hasAttribute("read-only") && readOnlyAttr !== "false" && readOnlyAttr !== "0";

    const zoomMode = (this.getAttribute("zoom-mode") as ZoomInterceptionMode) || undefined;

    if (!this.shadow) return;
    const container = this.shadow.firstElementChild as HTMLElement;
    if (!container) return;

    if (height) {
      container.style.height = height;
      container.style.minHeight = "0";
    } else {
      container.style.height = "100%";
      container.style.minHeight = "400px";
    }

    this.embedClient = new ModelScriptEmbed({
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
      ...(height ? { height } : {}),
      ...(controls ? { controls } : {}),
      ...(readOnly ? { readOnly } : {}),
    });
  }

  disconnectedCallback(): void {
    if (this.embedClient) {
      this.embedClient.destroy();
      this.embedClient = null;
    }
  }

  static get observedAttributes(): string[] {
    return ["code", "view", "anchor", "zoom-mode", "theme", "src", "height", "controls", "read-only"];
  }

  attributeChangedCallback(name: string, _oldValue: string | null, newValue: string | null): void {
    if (!this.embedClient) return;
    if (name === "code") {
      if (newValue !== null) this.embedClient.setCode(newValue);
    } else if (name === "view") {
      if (newValue !== null) this.embedClient.setView(newValue as EmbedViewMode);
    } else if (name === "anchor") {
      if (newValue !== null) this.embedClient.setAnchor({ elementId: newValue });
    } else if (name === "zoom-mode") {
      if (newValue !== null) this.embedClient.setZoomMode(newValue as ZoomInterceptionMode);
    } else if (name === "theme" && (newValue === "dark" || newValue === "light")) {
      this.embedClient.setTheme(newValue);
    } else if (name === "height") {
      const container = this.shadow?.firstElementChild as HTMLElement | undefined;
      if (container) {
        container.style.height = newValue || "100%";
        container.style.minHeight = newValue ? "0" : "400px";
        const iframe = container.querySelector?.("iframe") as HTMLIFrameElement | null | undefined;
        if (iframe) {
          iframe.style.height = newValue || "100%";
        }
      }
    } else if (name === "src" || name === "controls" || name === "read-only") {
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
