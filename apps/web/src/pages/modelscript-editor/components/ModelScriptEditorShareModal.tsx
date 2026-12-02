// SPDX-License-Identifier: AGPL-3.0-or-later

import { CopyIcon } from "@primer/octicons-react";
import { Dialog, IconButton } from "@primer/react";
import React, { useEffect, useMemo, useRef, useState } from "react";

export interface ModelScriptEditorShareModalProps {
  isOpen: boolean;
  onClose: () => void;
  copyStatus: string | null;
  shareUrl: string;
  embedCode: string;
  getEmbedCode?: (format: "iframe" | "html-page" | "custom-tag" | "modelscript-tag") => string;
  markdownBadge: string;
  onCopy: (text: string, label: string) => void;
  title?: string | undefined;
  dialect?: string | undefined;
}

type EmbedBuilderTheme = "auto" | "light" | "dark";
type EmbedBuilderView = "diagram" | "simulation" | "code" | "3d";
type EmbedSnippetFormat = "iframe" | "custom-tag" | "modelscript-tag" | "html-page";

function escapeHtmlAttr(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function readShareParam(shareUrl: string, ...keys: string[]): string | undefined {
  try {
    const parsed = new URL(shareUrl, "https://modelscript.net");
    for (const k of keys) {
      const val = parsed.searchParams.get(k)?.trim();
      if (val) return val;
    }
  } catch {
    const rawQs = shareUrl.split("?")[1]?.split("#")[0] ?? "";
    const params = new URLSearchParams(rawQs);
    for (const k of keys) {
      const val = params.get(k)?.trim();
      if (val) return val;
    }
  }
  return undefined;
}

function buildEmbedUrlFromShare(
  shareUrl: string,
  options: {
    theme: EmbedBuilderTheme;
    view: EmbedBuilderView;
    readOnly: boolean;
    controls: boolean;
    autoResize: boolean;
  },
): string {
  const fallbackOrigin = typeof window !== "undefined" ? window.location.origin : "https://modelscript.net";
  try {
    const parsed = new URL(shareUrl, fallbackOrigin);
    if (parsed.pathname === "/editor" || parsed.pathname === "/modelscript" || parsed.pathname === "/sketch") {
      parsed.pathname = "/embed/editor";
    } else if (!parsed.pathname.includes("/embed/editor")) {
      parsed.pathname = parsed.pathname.replace(/\/(editor|modelscript|sketch)(?=\/|$)/, "/embed/editor");
    }
    parsed.searchParams.set("theme", options.theme);
    parsed.searchParams.set("view", options.view);
    if (options.readOnly) {
      parsed.searchParams.set("readOnly", "1");
    } else {
      parsed.searchParams.delete("readOnly");
    }
    if (!options.controls) {
      parsed.searchParams.set("controls", "none");
    } else {
      parsed.searchParams.delete("controls");
    }
    if (options.autoResize) {
      parsed.searchParams.set("autoResize", "1");
    } else {
      parsed.searchParams.delete("autoResize");
    }
    return parsed.toString();
  } catch {
    const [baseAndQs, hashPart] = shareUrl.split("#");
    const [basePath, rawQs] = (baseAndQs ?? "").split("?");
    const replacedPath = (basePath ?? "")
      .replace("/editor", "/embed/editor")
      .replace("/modelscript", "/embed/editor")
      .replace("/sketch", "/embed/editor");
    const params = new URLSearchParams(rawQs ?? "");
    params.set("theme", options.theme);
    params.set("view", options.view);
    if (options.readOnly) params.set("readOnly", "1");
    else params.delete("readOnly");
    if (!options.controls) params.set("controls", "none");
    else params.delete("controls");
    if (options.autoResize) params.set("autoResize", "1");
    else params.delete("autoResize");
    const qs = params.toString();
    return `${replacedPath}${qs ? `?${qs}` : ""}${hashPart !== undefined ? `#${hashPart}` : ""}`;
  }
}

export const ModelScriptEditorShareModal: React.FC<ModelScriptEditorShareModalProps> = ({
  isOpen,
  onClose,
  copyStatus,
  shareUrl,
  embedCode,
  getEmbedCode,
  markdownBadge,
  onCopy,
  title,
  dialect,
}) => {
  const [activeTab, setActiveTab] = useState<"share" | "embed">("share");
  const [embedFormat, setEmbedFormat] = useState<EmbedSnippetFormat>("iframe");
  const [embedTheme, setEmbedTheme] = useState<EmbedBuilderTheme>("auto");
  const [embedView, setEmbedView] = useState<EmbedBuilderView>("diagram");
  const [embedReadOnly, setEmbedReadOnly] = useState<boolean>(false);
  const [embedControls, setEmbedControls] = useState<boolean>(true);
  const [embedAutoResize, setEmbedAutoResize] = useState<boolean>(true);
  const [copiedEmbedButton, setCopiedEmbedButton] = useState<"snippet" | "iframe" | "viewer" | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copiedTimerRef.current) {
        clearTimeout(copiedTimerRef.current);
      }
    };
  }, []);

  const triggerEmbedCopy = (key: "snippet" | "iframe" | "viewer", text: string, label: string) => {
    onCopy(text, label);
    setCopiedEmbedButton(key);
    if (copiedTimerRef.current) {
      clearTimeout(copiedTimerRef.current);
    }
    copiedTimerRef.current = setTimeout(() => {
      copiedTimerRef.current = null;
      setCopiedEmbedButton(null);
    }, 2000);
  };

  const origin = typeof window !== "undefined" ? window.location.origin : "https://modelscript.net";

  const embedSrc = useMemo(
    () =>
      buildEmbedUrlFromShare(shareUrl, {
        theme: embedTheme,
        view: embedView,
        readOnly: embedReadOnly,
        controls: embedControls,
        autoResize: embedAutoResize,
      }),
    [shareUrl, embedTheme, embedView, embedReadOnly, embedControls, embedAutoResize],
  );

  if (!isOpen) return null;

  const resolvedTitle = title?.trim() || readShareParam(shareUrl, "title") || "ModelScript Interactive Model";
  const resolvedDialect = dialect?.trim() || readShareParam(shareUrl, "lang", "dialect", "language");
  const safeEmbedSrc = escapeHtmlAttr(embedSrc);
  const safeScriptSrc = escapeHtmlAttr(`${origin}/static/embed.js`);
  const safeTitle = escapeHtmlAttr(resolvedTitle);
  const safeTheme = escapeHtmlAttr(embedTheme);
  const safeView = escapeHtmlAttr(embedView);
  const safeDialect = resolvedDialect ? escapeHtmlAttr(resolvedDialect) : undefined;

  const extraAttrs = [
    ...(safeDialect ? [`dialect="${safeDialect}"`] : []),
    `title="${safeTitle}"`,
    `theme="${safeTheme}"`,
    `view="${safeView}"`,
    ...(embedReadOnly ? ["read-only"] : []),
    ...(!embedControls ? [`controls="${escapeHtmlAttr("none")}"`] : []),
    ...(embedAutoResize ? ["auto-resize"] : ['height="520px"']),
  ].join(" ");

  const iframeSnippet = embedSrc
    ? `<iframe src="${safeEmbedSrc}" title="${safeTitle}" width="100%" height="${embedAutoResize ? "480" : "520"}" style="border:0;border-radius:8px;" allow="clipboard-read; clipboard-write; xr-spatial-tracking; fullscreen" loading="lazy"></iframe>`
    : embedCode;
  const viewerTagSnippet = `<script type="module" src="${safeScriptSrc}"></script>\n<modelscript-viewer src="${safeEmbedSrc}" ${extraAttrs}></modelscript-viewer>`;
  const editorTagSnippet = `<script type="module" src="${safeScriptSrc}"></script>\n<modelscript-editor src="${safeEmbedSrc}" ${extraAttrs}></modelscript-editor>`;
  const htmlPageSnippet = `<!DOCTYPE html>\n<html lang="en">\n<head><meta charset="utf-8" /><title>${safeTitle}</title><style>html,body,iframe{margin:0;padding:0;width:100%;height:100%;border:0;overflow:hidden;}</style></head>\n<body><iframe src="${safeEmbedSrc}" title="${safeTitle}" allow="clipboard-read; clipboard-write; xr-spatial-tracking; fullscreen"></iframe></body>\n</html>`;

  const activeEmbedCode =
    embedFormat === "html-page"
      ? htmlPageSnippet
      : embedFormat === "modelscript-tag"
        ? editorTagSnippet
        : embedFormat === "custom-tag"
          ? viewerTagSnippet
          : iframeSnippet;

  const activeEmbedCopyLabel = embedFormat === "html-page" ? "HTML Embed" : "Embed Code";

  const handleDownloadHtml = () => {
    if (typeof document === "undefined") return;
    const htmlContent =
      activeTab === "embed" ? htmlPageSnippet : getEmbedCode ? getEmbedCode("html-page") : htmlPageSnippet;
    const blob = new Blob([htmlContent], { type: "text/html;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "modelscript-embed.html";
    document.body.appendChild(link);
    link.click();
    link.remove();
    URL.revokeObjectURL(url);
  };

  const segmentedBtnStyle = (active: boolean): React.CSSProperties => ({
    border: "none",
    padding: "4px 10px",
    fontSize: "11px",
    fontWeight: active ? 600 : 400,
    cursor: "pointer",
    background: active ? "var(--ms-accent, var(--color-accent-fg))" : "transparent",
    color: active ? "#ffffff" : "var(--color-fg-muted)",
  });

  return (
    <Dialog
      title="Share Interactive Model"
      onClose={onClose}
      footerButtons={[
        ...(activeTab === "embed" && embedFormat === "html-page"
          ? [
              {
                buttonType: "normal" as const,
                content: "Download .html",
                onClick: handleDownloadHtml,
              },
            ]
          : []),
        ...(activeTab === "embed"
          ? [
              {
                buttonType: "primary" as const,
                content:
                  copiedEmbedButton === "snippet" || copyStatus
                    ? `✓ Copied ${copyStatus || activeEmbedCopyLabel}!`
                    : "Copy Embed Code",
                onClick: () => triggerEmbedCopy("snippet", activeEmbedCode, activeEmbedCopyLabel),
              },
            ]
          : [
              {
                buttonType: "primary" as const,
                content: copyStatus ? `✓ Copied ${copyStatus}!` : "Copy Direct Link",
                onClick: () => onCopy(shareUrl, "Link"),
              },
            ]),
        {
          buttonType: "normal",
          content: "Done",
          onClick: onClose,
        },
      ]}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
        <div
          role="tablist"
          aria-label="Share modes"
          style={{
            display: "flex",
            gap: "6px",
            borderBottom: "1px solid var(--color-border-default)",
            paddingBottom: "8px",
          }}
        >
          <button
            id="share-mode-tab"
            type="button"
            role="tab"
            aria-selected={activeTab === "share"}
            aria-controls="share-mode-tabpanel"
            onClick={() => setActiveTab("share")}
            style={{
              padding: "5px 12px",
              borderRadius: "6px",
              border: "1px solid var(--color-border-default)",
              fontSize: "12px",
              fontWeight: activeTab === "share" ? 600 : 400,
              cursor: "pointer",
              background:
                activeTab === "share" ? "var(--ms-accent, var(--color-accent-fg))" : "var(--color-canvas-subtle)",
              color: activeTab === "share" ? "#ffffff" : "var(--color-fg-default)",
            }}
          >
            Share Link
          </button>
          <button
            id="embed-mode-tab"
            type="button"
            role="tab"
            aria-selected={activeTab === "embed"}
            aria-controls="embed-mode-tabpanel"
            onClick={() => setActiveTab("embed")}
            style={{
              padding: "5px 12px",
              borderRadius: "6px",
              border: "1px solid var(--color-border-default)",
              fontSize: "12px",
              fontWeight: activeTab === "embed" ? 600 : 400,
              cursor: "pointer",
              background:
                activeTab === "embed" ? "var(--ms-accent, var(--color-accent-fg))" : "var(--color-canvas-subtle)",
              color: activeTab === "embed" ? "#ffffff" : "var(--color-fg-default)",
            }}
          >
            Embed
          </button>
        </div>

        {activeTab === "share" ? (
          <div
            role="tabpanel"
            id="share-mode-tabpanel"
            aria-labelledby="share-mode-tab"
            style={{ display: "flex", flexDirection: "column", gap: "16px" }}
          >
            <p style={{ fontSize: "13px", color: "var(--color-fg-muted)", margin: 0, lineHeight: 1.5 }}>
              Share this self-contained cyber-physical model. The entire code, diagram layout, and simulation settings
              are encoded directly into the URL—anyone with the link can run and edit it immediately without creating an
              account.
            </p>

            <div>
              <p
                style={{ fontSize: "12px", fontWeight: "bold", margin: "0 0 6px 0", color: "var(--color-fg-default)" }}
              >
                Direct Shareable Link
              </p>
              <div
                style={{
                  display: "flex",
                  gap: "8px",
                  alignItems: "center",
                  background: "var(--color-canvas-subtle)",
                  padding: "8px 12px",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                }}
              >
                <div
                  style={{
                    flex: 1,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: "12px",
                    fontFamily: "var(--font-mono)",
                    userSelect: "all",
                  }}
                >
                  {shareUrl}
                </div>
                <IconButton
                  aria-label="Copy Link"
                  icon={CopyIcon}
                  size="small"
                  onClick={() => onCopy(shareUrl, "Link")}
                />
              </div>
            </div>

            <div>
              <p
                style={{ fontSize: "12px", fontWeight: "bold", margin: "0 0 6px 0", color: "var(--color-fg-default)" }}
              >
                Markdown Badge (for GitHub READMEs)
              </p>
              <div
                style={{
                  display: "flex",
                  gap: "8px",
                  alignItems: "center",
                  background: "var(--color-canvas-subtle)",
                  padding: "8px 12px",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                }}
              >
                <div
                  style={{
                    flex: 1,
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                    fontSize: "12px",
                    fontFamily: "var(--font-mono)",
                    userSelect: "all",
                  }}
                >
                  {markdownBadge}
                </div>
                <IconButton
                  aria-label="Copy Markdown Badge"
                  icon={CopyIcon}
                  size="small"
                  onClick={() => onCopy(markdownBadge, "Markdown Badge")}
                />
              </div>
            </div>
          </div>
        ) : (
          <div
            role="tabpanel"
            id="embed-mode-tabpanel"
            aria-labelledby="embed-mode-tab"
            style={{ display: "flex", flexDirection: "column", gap: "12px" }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", gap: "12px", alignItems: "center" }}>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <span style={{ fontSize: "11px", fontWeight: 600, color: "var(--color-fg-muted)" }}>Theme</span>
                <div
                  role="group"
                  aria-label="Embed theme"
                  style={{
                    display: "inline-flex",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    overflow: "hidden",
                    background: "var(--color-canvas-subtle)",
                  }}
                >
                  {(["auto", "light", "dark"] as const).map((t) => (
                    <button
                      key={t}
                      type="button"
                      aria-pressed={embedTheme === t}
                      onClick={() => setEmbedTheme(t)}
                      style={segmentedBtnStyle(embedTheme === t)}
                    >
                      {t === "auto" ? "Auto" : t === "light" ? "Light" : "Dark"}
                    </button>
                  ))}
                </div>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                <span style={{ fontSize: "11px", fontWeight: 600, color: "var(--color-fg-muted)" }}>Initial View</span>
                <div
                  role="group"
                  aria-label="Embed view"
                  style={{
                    display: "inline-flex",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    overflow: "hidden",
                    background: "var(--color-canvas-subtle)",
                  }}
                >
                  {(["diagram", "simulation", "code", "3d"] as const).map((v) => (
                    <button
                      key={v}
                      type="button"
                      aria-pressed={embedView === v}
                      onClick={() => setEmbedView(v)}
                      style={segmentedBtnStyle(embedView === v)}
                    >
                      {v === "3d" ? "3D" : v.charAt(0).toUpperCase() + v.slice(1)}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "14px",
                fontSize: "12px",
                color: "var(--color-fg-default)",
              }}
            >
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                <input type="checkbox" checked={embedReadOnly} onChange={(e) => setEmbedReadOnly(e.target.checked)} />
                <span>Read-only</span>
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                <input type="checkbox" checked={embedControls} onChange={(e) => setEmbedControls(e.target.checked)} />
                <span>Show controls</span>
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={embedAutoResize}
                  onChange={(e) => setEmbedAutoResize(e.target.checked)}
                />
                <span>Auto-resize height</span>
              </label>
            </div>

            <div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                  marginBottom: "6px",
                }}
              >
                <p style={{ fontSize: "12px", fontWeight: "bold", margin: 0, color: "var(--color-fg-default)" }}>
                  Embed Snippet
                </p>
                <div
                  role="group"
                  aria-label="Embed format"
                  style={{
                    display: "inline-flex",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    overflow: "hidden",
                    background: "var(--color-canvas-subtle)",
                  }}
                >
                  <button
                    type="button"
                    aria-pressed={embedFormat === "iframe"}
                    onClick={() => setEmbedFormat("iframe")}
                    style={segmentedBtnStyle(embedFormat === "iframe")}
                  >
                    &lt;iframe&gt;
                  </button>
                  <button
                    type="button"
                    aria-pressed={embedFormat === "custom-tag"}
                    onClick={() => setEmbedFormat("custom-tag")}
                    style={{
                      ...segmentedBtnStyle(embedFormat === "custom-tag"),
                      fontFamily: "var(--font-mono, monospace)",
                    }}
                  >
                    &lt;modelscript-viewer&gt;
                  </button>
                  <button
                    type="button"
                    aria-pressed={embedFormat === "modelscript-tag"}
                    onClick={() => setEmbedFormat("modelscript-tag")}
                    style={{
                      ...segmentedBtnStyle(embedFormat === "modelscript-tag"),
                      fontFamily: "var(--font-mono, monospace)",
                    }}
                  >
                    &lt;modelscript-editor&gt;
                  </button>
                  <button
                    type="button"
                    aria-pressed={embedFormat === "html-page"}
                    onClick={() => setEmbedFormat("html-page")}
                    style={segmentedBtnStyle(embedFormat === "html-page")}
                  >
                    HTML
                  </button>
                </div>
              </div>

              <div
                style={{
                  display: "flex",
                  gap: "8px",
                  alignItems: "flex-start",
                  background: "var(--color-canvas-subtle)",
                  padding: "8px 12px",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                }}
              >
                <pre
                  style={{
                    flex: 1,
                    margin: 0,
                    maxHeight: "110px",
                    overflow: "auto",
                    whiteSpace: "pre-wrap",
                    wordBreak: "break-all",
                    fontSize: "11.5px",
                    fontFamily: "var(--font-mono)",
                    userSelect: "all",
                  }}
                >
                  {activeEmbedCode}
                </pre>
                <button
                  type="button"
                  aria-label="Copy Embed Code"
                  onClick={() => triggerEmbedCopy("snippet", activeEmbedCode, activeEmbedCopyLabel)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    padding: "4px 8px",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    background:
                      copiedEmbedButton === "snippet"
                        ? "var(--ms-accent, var(--color-accent-fg))"
                        : "var(--color-canvas-default)",
                    color: copiedEmbedButton === "snippet" ? "#ffffff" : "var(--color-fg-default)",
                    fontSize: "11px",
                    fontWeight: 600,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  {copiedEmbedButton === "snippet" ? "Copied!" : <CopyIcon size={14} />}
                </button>
              </div>
            </div>

            <div style={{ display: "flex", flexWrap: "wrap", gap: "8px" }}>
              <button
                type="button"
                onClick={() => triggerEmbedCopy("iframe", iframeSnippet, "Iframe HTML")}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                  background:
                    copiedEmbedButton === "iframe"
                      ? "var(--ms-accent, var(--color-accent-fg))"
                      : "var(--color-canvas-subtle)",
                  color: copiedEmbedButton === "iframe" ? "#ffffff" : "var(--color-fg-default)",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {copiedEmbedButton === "iframe" ? "Copied!" : "Copy <iframe> HTML"}
              </button>
              <button
                type="button"
                onClick={() => triggerEmbedCopy("viewer", viewerTagSnippet, "<modelscript-viewer>")}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                  background:
                    copiedEmbedButton === "viewer"
                      ? "var(--ms-accent, var(--color-accent-fg))"
                      : "var(--color-canvas-subtle)",
                  color: copiedEmbedButton === "viewer" ? "#ffffff" : "var(--color-fg-default)",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {copiedEmbedButton === "viewer" ? "Copied!" : "Copy <modelscript-viewer>"}
              </button>
            </div>
          </div>
        )}
      </div>
    </Dialog>
  );
};
