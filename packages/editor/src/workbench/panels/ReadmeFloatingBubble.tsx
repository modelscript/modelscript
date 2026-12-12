// SPDX-License-Identifier: AGPL-3.0-or-later

import { BookIcon, ChevronDownIcon, ChevronUpIcon, PlayIcon, XIcon } from "@primer/octicons-react";
import React, { useEffect, useMemo, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { useEditorI18n } from "../util/i18n-context";

export interface ProjectReadmeEntry {
  fileName: string;
  content: string;
}

export interface ReadmeFloatingBubbleProps {
  projectFiles?: Record<string, string> | undefined;
  activeFileName?: string | undefined;
  dialect: string;
  colorMode: "dark" | "light";
  embed?: boolean | undefined;
  defaultExpanded?: boolean | undefined;
  rightOffset?: number | undefined;
  bottomOffset?: number | string | undefined;
  onExpandedRightInsetChange?: ((insetPx: number) => void) | undefined;
  onOpenReadme: (fileName: string) => void;
  onStartTour?: (() => void) | undefined;
}

/**
 * Returns true if the file path's basename is `readme.md` (case-insensitive).
 */
export function isReadmeFileName(fileName?: string | null): boolean {
  if (!fileName) return false;
  const clean = fileName.trim().replace(/^\/+/, "");
  const baseName = clean.split("/").pop() ?? clean;
  return baseName.toLowerCase() === "readme.md";
}

/**
 * Finds the project's README.md file with non-empty content, preferring root-level paths.
 */
export function findProjectReadme(projectFiles?: Record<string, string>): ProjectReadmeEntry | null {
  if (!projectFiles) return null;
  let nestedMatch: ProjectReadmeEntry | null = null;
  for (const [fileName, content] of Object.entries(projectFiles)) {
    if (!isReadmeFileName(fileName)) continue;
    if (typeof content !== "string" || content.trim().length === 0) continue;
    const clean = fileName.trim().replace(/^\/+/, "");
    if (!clean.includes("/")) {
      return { fileName, content };
    }
    if (!nestedMatch) {
      nestedMatch = { fileName, content };
    }
  }
  return nestedMatch;
}

function stripInlineMarkdown(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]*)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(\*|_)(.*?)\1/g, "$2")
    .replace(/~~(.*?)~~/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Extracts the first H1 heading from markdown content, skipping fenced code blocks.
 * Falls back to the first non-empty line or `fallback` ("README").
 */
export function extractReadmeH1Title(markdown: string, fallback = "README"): string {
  if (!markdown || !markdown.trim()) return fallback;
  const lines = markdown.split(/\r?\n/);
  let inFence = false;
  let fenceChar = "";
  let firstNonEmpty = "";

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    const fenceMatch = /^(```+|~~~+)/.exec(trimmed);
    if (fenceMatch) {
      const markerChar = fenceMatch[1]![0]!;
      if (!inFence) {
        inFence = true;
        fenceChar = markerChar;
      } else if (markerChar === fenceChar) {
        inFence = false;
        fenceChar = "";
      }
      continue;
    }
    if (inFence) continue;
    if (!trimmed) continue;

    // ATX H1: `# Heading` (ignore `##` or deeper)
    const atxMatch = /^#\s+(.+?)\s*#*$/.exec(trimmed);
    if (atxMatch?.[1]) {
      const cleaned = stripInlineMarkdown(atxMatch[1]);
      if (cleaned) return cleaned;
    }

    // Setext H1: current line followed by `===` underline
    if (i + 1 < lines.length) {
      const nextTrimmed = lines[i + 1]!.trim();
      if (/^=+$/.test(nextTrimmed) && !/^[-*_#>]/.test(trimmed)) {
        const cleaned = stripInlineMarkdown(trimmed);
        if (cleaned) return cleaned;
      }
    }

    if (!firstNonEmpty) {
      const cleaned = stripInlineMarkdown(trimmed.replace(/^#+\s*/, ""));
      if (cleaned) firstNonEmpty = cleaned;
    }
  }

  return firstNonEmpty || fallback;
}

/**
 * Responsive, expandable Clippy-style floating bubble anchored at the bottom-right of the editor
 * that surfaces the active project's README.md H1 title and opens the README tab on click.
 */
export const ReadmeFloatingBubble: React.FC<ReadmeFloatingBubbleProps> = ({
  projectFiles,
  activeFileName,
  dialect,
  colorMode,
  defaultExpanded = true,
  rightOffset = 16,
  bottomOffset = 16,
  onExpandedRightInsetChange,
  onOpenReadme,
  onStartTour,
}) => {
  const readme = useMemo(() => findProjectReadme(projectFiles), [projectFiles]);
  const h1Title = useMemo(() => (readme ? extractReadmeH1Title(readme.content) : ""), [readme]);

  const [isDismissed, setIsDismissed] = useState(false);
  const [isExpanded, setIsExpanded] = useState(defaultExpanded);

  const resetIdentity = `${dialect}:${readme?.fileName ?? ""}:${h1Title}`;
  useEffect(() => {
    setIsDismissed(false);
    setIsExpanded(defaultExpanded);
  }, [resetIdentity, defaultExpanded]);

  const isVisible = Boolean(
    readme && !isDismissed && activeFileName !== readme.fileName && !isReadmeFileName(activeFileName),
  );

  useEffect(() => {
    onExpandedRightInsetChange?.(isVisible && isExpanded ? 436 : 0);
    return () => {
      onExpandedRightInsetChange?.(0);
    };
  }, [isVisible, isExpanded, onExpandedRightInsetChange]);

  const { t } = useEditorI18n();
  if (!readme || !isVisible) return null;

  const isDark = colorMode === "dark";
  const baseName = readme.fileName.split("/").pop() || "README.md";
  const bg = isDark ? "rgba(22, 27, 34, 0.96)" : "rgba(255, 255, 255, 0.98)";
  const border = isDark ? "rgba(56, 189, 248, 0.35)" : "rgba(8, 145, 178, 0.30)";
  const fg = isDark ? "#e6edf3" : "#0f172a";
  const mutedFg = isDark ? "#8b949e" : "#475569";
  const accentFg = isDark ? "#38bdf8" : "#0891b2";
  const subtleBg = isDark ? "rgba(110, 118, 129, 0.14)" : "rgba(15, 23, 42, 0.05)";
  const shadow = isDark
    ? "0 12px 32px rgba(0, 0, 0, 0.5), 0 0 0 1px rgba(255, 255, 255, 0.04) inset"
    : "0 10px 28px rgba(15, 23, 42, 0.14), 0 2px 6px rgba(15, 23, 42, 0.06)";

  const handleOpen = () => {
    setIsDismissed(true);
    setIsExpanded(false);
    onOpenReadme(readme.fileName);
  };

  const handleStartTour = () => {
    setIsDismissed(true);
    setIsExpanded(false);
    onStartTour?.();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      handleOpen();
    }
  };

  return (
    <div
      className="ms-readme-bubble"
      data-testid="readme-floating-bubble"
      data-dark={isDark ? "true" : "false"}
      data-expanded={isExpanded ? "true" : "false"}
      style={{
        position: "absolute",
        insetInlineEnd: rightOffset,
        bottom: bottomOffset,
        zIndex: 35,
        width: isExpanded ? "min(420px, calc(100% - 24px))" : undefined,
        maxWidth: isExpanded ? "calc(100% - 24px)" : "min(340px, calc(100% - 24px))",
        borderRadius: 12,
        backgroundColor: bg,
        border: `1px solid ${border}`,
        color: fg,
        boxShadow: shadow,
        backdropFilter: "blur(12px)",
        WebkitBackdropFilter: "blur(12px)",
        display: "flex",
        flexDirection: "column",
        pointerEvents: "auto",
      }}
    >
      {/* Header row */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          gap: 4,
          padding: "7px 8px 7px 11px",
          minWidth: 0,
          borderBottom: isExpanded ? `1px solid ${isDark ? "rgba(139,148,158,0.2)" : "rgba(15,23,42,0.1)"}` : "none",
        }}
      >
        <div
          role="button"
          tabIndex={0}
          data-testid="readme-bubble-open"
          title={`Open ${baseName}`}
          aria-label={`Open ${baseName}: ${h1Title}`}
          onClick={handleOpen}
          onKeyDown={handleKeyDown}
          className="ms-readme-bubble-trigger"
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            flex: 1,
            minWidth: 0,
            cursor: "pointer",
            padding: "2px 4px",
            borderRadius: 6,
          }}
        >
          <span
            aria-hidden="true"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              color: accentFg,
              flexShrink: 0,
            }}
          >
            <BookIcon size={14} />
          </span>
          <span
            style={{
              fontWeight: 400,
              fontSize: 13,
              lineHeight: 1.35,
              color: fg,
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              flex: 1,
              minWidth: 0,
            }}
          >
            {h1Title}
          </span>
        </div>

        {onStartTour && !isExpanded && (
          <button
            type="button"
            data-testid="readme-bubble-tour-icon"
            aria-label={t.featureTour}
            title={t.featureTour}
            onClick={(e) => {
              e.stopPropagation();
              handleStartTour();
            }}
            className="ms-readme-bubble-icon-btn"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              width: 24,
              height: 24,
              borderRadius: 6,
              border: "none",
              background: "transparent",
              color: accentFg,
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            <PlayIcon size={13} />
          </button>
        )}

        <button
          type="button"
          data-testid="readme-bubble-expand"
          aria-label={isExpanded ? "Collapse README preview" : "Expand README preview"}
          aria-expanded={isExpanded}
          title={isExpanded ? "Collapse preview" : "Preview README"}
          onClick={(e) => {
            e.stopPropagation();
            setIsExpanded((prev) => !prev);
          }}
          className="ms-readme-bubble-icon-btn"
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            width: 24,
            height: 24,
            borderRadius: 6,
            border: "none",
            background: "transparent",
            color: mutedFg,
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          {isExpanded ? <ChevronDownIcon size={14} /> : <ChevronUpIcon size={14} />}
        </button>

        <button
          type="button"
          data-testid="readme-bubble-close"
          aria-label="Close README bubble"
          title="Dismiss"
          onClick={(e) => {
            e.stopPropagation();
            setIsDismissed(true);
            setIsExpanded(false);
          }}
          className="ms-readme-bubble-icon-btn"
          style={{
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            width: 24,
            height: 24,
            borderRadius: 6,
            border: "none",
            background: "transparent",
            color: mutedFg,
            cursor: "pointer",
            flexShrink: 0,
          }}
        >
          <XIcon size={14} />
        </button>
      </div>

      {/* Expanded markdown preview */}
      {isExpanded && (
        <>
          <div
            data-testid="readme-bubble-body"
            className="ms-readme-bubble-markdown"
            style={{
              maxHeight: "min(320px, 50vh)",
              overflowY: "auto",
              padding: "10px 14px",
              fontSize: 12.5,
              lineHeight: 1.55,
              color: fg,
            }}
          >
            <ReactMarkdown remarkPlugins={[remarkGfm]}>{readme.content}</ReactMarkdown>
          </div>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 8,
              padding: "7px 12px",
              borderTop: `1px solid ${isDark ? "rgba(139,148,158,0.2)" : "rgba(15,23,42,0.1)"}`,
              backgroundColor: subtleBg,
              borderBottomLeftRadius: 11,
              borderBottomRightRadius: 11,
            }}
          >
            <span style={{ fontSize: 11.5, color: mutedFg, fontFamily: "var(--font-mono, monospace)" }}>
              {baseName}
            </span>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginLeft: "auto" }}>
              {onStartTour && (
                <button
                  type="button"
                  data-testid="readme-bubble-tour"
                  onClick={handleStartTour}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    padding: "4px 10px",
                    borderRadius: 6,
                    border: `1px solid ${isDark ? "rgba(139,148,158,0.32)" : "rgba(15,23,42,0.18)"}`,
                    backgroundColor: "transparent",
                    color: fg,
                    fontSize: 12,
                    fontWeight: 500,
                    cursor: "pointer",
                  }}
                >
                  <PlayIcon size={12} />
                  Feature Tour
                </button>
              )}
              <button
                type="button"
                data-testid="readme-bubble-open-tab"
                onClick={handleOpen}
                style={{
                  padding: "4px 10px",
                  borderRadius: 6,
                  border: `1px solid ${border}`,
                  backgroundColor: isDark ? "rgba(56, 189, 248, 0.14)" : "rgba(8, 145, 178, 0.1)",
                  color: accentFg,
                  fontSize: 12,
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                Open {baseName}
              </button>
            </div>
          </div>
        </>
      )}

      {/* Clippy-style speech-bubble pointer */}
      <span
        aria-hidden="true"
        className="ms-readme-bubble-tail"
        style={{
          position: "absolute",
          right: 18,
          bottom: -7,
          width: 12,
          height: 12,
          backgroundColor: isExpanded ? (isDark ? "#1e242c" : "#f6f8fa") : bg,
          borderRight: `1px solid ${border}`,
          borderBottom: `1px solid ${border}`,
          transform: "rotate(45deg)",
          pointerEvents: "none",
        }}
      />
    </div>
  );
};
