// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import { BookIcon, CodeIcon, NoteIcon, PackageIcon, PinIcon } from "@primer/octicons-react";
import React, { useState } from "react";
import { useNavigate } from "react-router-dom";
import { buildEditorUrlForArtifact, isMultiFileArtifact } from "../../util/editor-routing";
import { isLongFormArticle, type NotebookMetadata } from "../../util/notebook";
import ArtifactViewCard from "../artifacts/ArtifactViewCard";
import type { AnySpatialPin, SpatialPin } from "../artifacts/spatial-pin";
import { DraftingTriangleIcon } from "../icons";
import PostArtifactSlider, { extractShortPostSlides } from "./PostArtifactSlider";
import type { PostAuthorHeaderProps } from "./PostAuthorHeader";
import { PostMarkdownContent } from "./PostMarkdownContent";
import { PostNotebookHeader } from "./PostNotebookHeader";
import { ContentWarningBox, parsePostMetadata, parseUtcDate, type PostRecord } from "./styles";

export interface PostBodyContentProps {
  displayPost: PostRecord;
  isDetailView: boolean;
  isNotebook: boolean;
  notebookData?: NotebookMetadata | null | undefined;
  notebookHeadings: { id?: string; slug?: string; level: number; text: string }[];
  readTimeMinutes: number;
  canEditPost: boolean;
  onOpenEditModal: () => void;
  onPinCreated: (pin: SpatialPin) => void;
  showAiDetails?: boolean | undefined;
  setShowAiDetails?: ((show: boolean) => void) | undefined;
  authorHeaderProps?: PostAuthorHeaderProps | undefined;
}

export const PostBodyContent: React.FC<PostBodyContentProps> = ({
  displayPost,
  isDetailView,
  isNotebook: _isNotebook,
  notebookData,
  notebookHeadings,
  readTimeMinutes,
  canEditPost,
  onOpenEditModal,
  onPinCreated,
  authorHeaderProps,
}) => {
  const navigate = useNavigate();
  const [isNotebookExpanded, setIsNotebookExpanded] = useState(false);

  const handleAnyPinCreated = (pin: AnySpatialPin) => {
    if ("worldPosition" in pin) {
      onPinCreated(pin);
    }
  };

  const parsedMeta = parsePostMetadata(displayPost?.metadata);
  const contentWarning =
    (typeof displayPost?.content_warning === "string" && displayPost.content_warning.trim()) ||
    (typeof parsedMeta.contentWarning === "string" && parsedMeta.contentWarning.trim()) ||
    (displayPost?.is_sensitive ? "Sensitive content" : "");
  const [cwRevealed, setCwRevealed] = useState(false);

  const wasUpdated =
    displayPost.updated_at &&
    displayPost.created_at &&
    parseUtcDate(displayPost.updated_at).getTime() - parseUtcDate(displayPost.created_at).getTime() > 5000;

  const cwBanner = contentWarning ? (
    <ContentWarningBox>
      <span style={{ fontSize: "13px", fontWeight: 600, color: "#d29922" }}>⚠️ Content warning: {contentWarning}</span>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          setCwRevealed((prev) => !prev);
        }}
        style={{
          padding: "4px 10px",
          borderRadius: "6px",
          border: "1px solid rgba(210, 153, 34, 0.4)",
          background: "rgba(210, 153, 34, 0.14)",
          color: "var(--color-text-primary)",
          fontSize: "12px",
          fontWeight: 600,
          cursor: "pointer",
          whiteSpace: "nowrap",
        }}
      >
        {cwRevealed ? "Hide post" : "Show post"}
      </button>
    </ContentWarningBox>
  ) : null;

  const isArticle = isLongFormArticle(displayPost, notebookData);

  if (isArticle && notebookData && notebookData.cells.length > 0) {
    let previewEndIdx = notebookData.cells.length;
    if (!isDetailView && !isNotebookExpanded) {
      const firstArtIdx = notebookData.cells.findIndex((c) => c.type === "artifact");
      if (firstArtIdx !== -1 && firstArtIdx + 1 < notebookData.cells.length) {
        previewEndIdx = firstArtIdx + 1;
      } else if (notebookData.cells.length > 2) {
        previewEndIdx = 2;
      }
    }

    const visibleCells = notebookData.cells.slice(0, previewEndIdx);
    const hiddenCount = notebookData.cells.length - visibleCells.length;
    const cellsWithFig = visibleCells.map((cell, index) => {
      if (cell.type !== "markdown") {
        const figureNum = visibleCells.slice(0, index + 1).filter((c) => c.type !== "markdown").length;
        return { cell, figureNum };
      }
      return { cell, figureNum: 0 };
    });

    const primaryArtifactId = displayPost.artifact_view_id ?? notebookData.artifactIds?.[0];
    const primaryArtifactView =
      (primaryArtifactId ? displayPost.artifact_views?.[primaryArtifactId] : undefined) || displayPost.artifact_view;
    const isMultiFileArticle = Boolean(
      primaryArtifactView &&
      isMultiFileArtifact({
        ...primaryArtifactView,
        view_type:
          primaryArtifactView.view_type || primaryArtifactView.artifact_type || displayPost.artifact_type || undefined,
      }),
    );

    const metaForkId = parsedMeta["forkedFromArtifactId"];
    const articleForkedFromId =
      displayPost.forked_from_post_id ||
      displayPost.forked_from_artifact_id ||
      (typeof metaForkId === "number" || typeof metaForkId === "string" ? metaForkId : undefined);

    return (
      <Box
        display="flex"
        flexDirection="column"
        gap={isDetailView ? 2.5 : 2}
        style={{ width: "100%", maxWidth: "100%", minWidth: 0 }}
      >
        {/* Article Hero Banner */}
        <PostNotebookHeader
          notebookData={notebookData}
          readTimeMinutes={readTimeMinutes}
          wasUpdated={Boolean(wasUpdated)}
          updatedAt={displayPost.updated_at || displayPost.created_at || ""}
          canEditPost={canEditPost}
          onOpenEditModal={onOpenEditModal}
          isDetailView={isDetailView}
          authorHeaderProps={isDetailView ? authorHeaderProps : undefined}
          notebookHeadings={notebookHeadings.map((h) => ({ slug: h.slug || h.id || "", level: h.level, text: h.text }))}
          onHeadingClick={(slug) => {
            if (!isDetailView) {
              setIsNotebookExpanded(true);
              setTimeout(() => {
                document.getElementById(slug)?.scrollIntoView({ behavior: "smooth", block: "start" });
              }, 60);
            } else {
              document.getElementById(slug)?.scrollIntoView({ behavior: "smooth", block: "start" });
            }
          }}
        />
        {cwBanner}

        {(!contentWarning || cwRevealed) &&
          cellsWithFig.map(({ cell, figureNum }) => {
            if (cell.type === "markdown") {
              const shouldTruncateMd =
                !isDetailView && !isNotebookExpanded && cell.content.length > 520 && notebookData.cells.length === 1;
              const mdText = shouldTruncateMd ? `${cell.content.slice(0, 520)}…` : cell.content;
              return (
                <Box
                  key={cell.id}
                  style={{
                    fontSize: isDetailView ? "17px" : "15px",
                    lineHeight: isDetailView ? "1.75" : "20px",
                    letterSpacing: isDetailView ? "-0.005em" : "normal",
                    wordBreak: "break-word",
                  }}
                >
                  <PostMarkdownContent text={mdText} isLongForm={true} />
                </Box>
              );
            }

            const currentFigNum = figureNum;
            const initialView =
              displayPost.artifact_views?.[cell.artifactId] ||
              (cell.artifactId === displayPost.artifact_view_id ? displayPost.artifact_view : undefined);
            const distinctCaption =
              cell.caption && cell.caption.trim() !== "" && cell.caption.trim() !== (cell.title || "").trim()
                ? cell.caption.trim()
                : undefined;

            return (
              <Box
                key={cell.id}
                id={`fig-${currentFigNum}`}
                my={1}
                style={{
                  width: "100%",
                  maxWidth: "100%",
                  minWidth: 0,
                }}
              >
                <ArtifactViewCard
                  artifactId={cell.artifactId}
                  initialArtifactView={initialView ?? undefined}
                  figureNumber={currentFigNum}
                  caption={distinctCaption}
                  forkedFromId={articleForkedFromId}
                  onPinCreated={handleAnyPinCreated}
                />
              </Box>
            );
          })}

        {!isDetailView && hiddenCount > 0 && !isNotebookExpanded && (
          <Box display="flex" gap={2} flexWrap="wrap" mt={1}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                setIsNotebookExpanded(true);
              }}
              style={{
                flex: 1,
                minWidth: "220px",
                padding: "8px 12px",
                borderRadius: "8px",
                border: "1px solid var(--color-border-default)",
                background: "var(--color-canvas-subtle)",
                color: "var(--color-text-secondary)",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                fontFamily: "inherit",
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                <NoteIcon size={13} /> Expand inline ({notebookData.cells.length} sections
                {notebookData.artifactIds.length > 0
                  ? ` · ${notebookData.artifactIds.length} ${notebookData.artifactIds.length === 1 ? "model" : "models"}`
                  : ""}
                )
              </span>
              <span>+{hiddenCount} more ▼</span>
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                e.preventDefault();
                navigate(`/@${displayPost.username}/status/${displayPost.id}`);
              }}
              style={{
                padding: "8px 14px",
                borderRadius: "8px",
                border: "1px solid var(--color-accent-blue-border)",
                background: "var(--ms-brand-soft)",
                color: "var(--ms-brand)",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontFamily: "inherit",
              }}
            >
              <BookIcon size={13} /> Read article →
            </button>
          </Box>
        )}

        {!isDetailView && isNotebookExpanded && notebookData.cells.length > 1 && (
          <button
            type="button"
            onClick={(e) => {
              e.stopPropagation();
              e.preventDefault();
              setIsNotebookExpanded(false);
            }}
            style={{
              alignSelf: "flex-start",
              padding: "5px 12px",
              borderRadius: "8px",
              border: "1px solid var(--color-border)",
              background: "var(--color-canvas-subtle)",
              color: "var(--color-text-muted)",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            ▲ Collapse article
          </button>
        )}

        {/* Companion Code & Studio Footer on Detail View (only when article has code blocks, artifacts, or companionRepo) */}
        {isDetailView &&
          Boolean(
            notebookData.companionRepo?.trim() ||
            primaryArtifactId ||
            /```[a-zA-Z0-9_-]*\n[\s\S]*?```/.test(String(displayPost.content || "")),
          ) && (
            <div
              style={{
                marginTop: "10px",
                padding: "12px 14px",
                borderRadius: "10px",
                background: "var(--color-canvas-subtle)",
                border: "1px solid var(--color-border-subtle)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "10px",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                <span
                  style={{
                    fontSize: "13px",
                    fontWeight: 650,
                    color: "var(--color-text-heading)",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <CodeIcon size={14} /> Companion Code & Interactive Sandbox
                </span>
                <span style={{ fontSize: "12.5px", color: "var(--color-text-secondary)" }}>
                  {notebookData.companionRepo
                    ? `Full source available in ${notebookData.companionRepo} — or launch directly in ModelScript.`
                    : "All code snippets and equations in this article can be compiled and simulated directly in ModelScript."}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                {notebookData.companionRepo && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      const repo = notebookData.companionRepo!;
                      if (repo.startsWith("http://") || repo.startsWith("https://")) {
                        window.open(repo, "_blank", "noopener,noreferrer");
                      } else {
                        navigate(`/explore?q=${encodeURIComponent(repo)}`);
                      }
                    }}
                    style={{
                      padding: "6px 12px",
                      borderRadius: "8px",
                      border: "1px solid var(--color-border-default)",
                      background: "var(--color-btn-secondary-bg)",
                      color: "var(--color-text-primary)",
                      fontFamily: "var(--font-mono, monospace)",
                      fontSize: "11.5px",
                      fontWeight: 600,
                      cursor: "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    <PackageIcon size={13} /> {notebookData.companionRepo}
                  </button>
                )}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    const matches = Array.from(
                      String(displayPost.content || "").matchAll(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g),
                    );
                    const firstFenceLang = matches[0]?.[1]?.trim();
                    const codeBlocks = matches.map((m) => m[2]?.trim()).filter(Boolean);
                    const combinedSource = codeBlocks.join("\n\n");
                    const targetUrl = buildEditorUrlForArtifact({
                      artifactId: primaryArtifactId,
                      viewType:
                        primaryArtifactView?.view_type ||
                        primaryArtifactView?.artifact_type ||
                        displayPost.artifact_type ||
                        undefined,
                      viewConfig: primaryArtifactView?.view_config || displayPost.artifact_config || undefined,
                      code: combinedSource || (!primaryArtifactId ? displayPost.content || "" : undefined),
                      title: notebookData.title || `Article-${displayPost.id}`,
                      dialect: notebookData.dialect || firstFenceLang || undefined,
                    });
                    navigate(targetUrl);
                  }}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "8px",
                    border: "1px solid var(--color-accent-blue-border)",
                    background: "var(--ms-brand-soft)",
                    color: "var(--ms-brand)",
                    fontSize: "12px",
                    fontWeight: 650,
                    cursor: "pointer",
                    fontFamily: "inherit",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {isMultiFileArticle ? (
                    "▶ Open in Studio"
                  ) : (
                    <>
                      <DraftingTriangleIcon size={13} />
                      Open in ModelScript
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
      </Box>
    );
  }

  if (contentWarning && !cwRevealed) {
    return cwBanner;
  }

  const { proseText, slides } = extractShortPostSlides(displayPost, notebookData);
  const metaForkRaw = parsedMeta["forkedFromArtifactId"];
  const forkedFromId =
    (displayPost.forked_from_post_id as number | string | undefined) ||
    (displayPost.forked_from_artifact_id as number | string | undefined) ||
    (typeof metaForkRaw === "number" || typeof metaForkRaw === "string" ? metaForkRaw : undefined);
  const rawSpatialPin = parsedMeta["spatialPin"];
  const spatialPin =
    rawSpatialPin && typeof rawSpatialPin === "object" && "fieldName" in rawSpatialPin && "scalarValue" in rawSpatialPin
      ? (rawSpatialPin as SpatialPin)
      : undefined;

  // Standard Post Body
  return (
    <>
      {cwBanner}
      {proseText.length > 0 && (
        <Box
          mt={0}
          style={{
            wordBreak: "break-word",
            lineHeight: isDetailView ? "26px" : "23px",
            fontSize: isDetailView ? "18px" : "15.5px",
          }}
        >
          <PostMarkdownContent text={proseText} />
        </Box>
      )}

      {spatialPin && (
        <Box
          mt={2}
          p={2}
          border="1px solid var(--color-border)"
          borderRadius="8px"
          backgroundColor="rgba(255, 255, 255, 0.03)"
          style={{ cursor: "pointer", display: "inline-block" }}
          onClick={(e) => {
            e.stopPropagation();
            window.dispatchEvent(new CustomEvent("focus-spatial-pin", { detail: spatialPin }));
          }}
        >
          <span
            style={{
              fontSize: "13px",
              color: "var(--color-fg-muted)",
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
            }}
          >
            <span style={{ color: "var(--color-accent-cyan)", display: "inline-flex" }}>
              <PinIcon size={12} />
            </span>
            <span>
              View Pin on <b>{spatialPin.fieldName}</b> (Value: {spatialPin.scalarValue.toFixed(2)})
            </span>
          </span>
        </Box>
      )}

      {slides.length > 0 ? (
        <PostArtifactSlider slides={slides} forkedFromId={forkedFromId} onPinCreated={handleAnyPinCreated} />
      ) : displayPost.artifact_view_id &&
        String(displayPost.artifact_view_id).trim() !== "" &&
        String(displayPost.artifact_view_id) !== "0" ? (
        <Box mt={2} style={{ width: "100%", maxWidth: "100%", minWidth: 0 }}>
          <ArtifactViewCard
            artifactId={displayPost.artifact_view_id}
            initialArtifactView={displayPost.artifact_view ?? undefined}
            forkedFromId={forkedFromId}
            onPinCreated={handleAnyPinCreated}
          />
        </Box>
      ) : null}
    </>
  );
};
