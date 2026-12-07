// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import {
  BlockedIcon,
  GraphIcon,
  HistoryIcon,
  IssueOpenedIcon,
  LinkExternalIcon,
  MuteIcon,
  PencilIcon,
  PersonAddIcon,
  PinIcon,
  ReportIcon,
  TrashIcon,
  XIcon,
} from "@primer/octicons-react";
import React from "react";
import { createPortal } from "react-dom";
import { Link, useNavigate } from "react-router-dom";
import styledImport from "styled-components";
import * as apiModule from "../../api";
import { useAuth } from "../../AuthContext";
import { useClickOutside } from "../../hooks/useClickOutside";
import { buildEditorUrlForArtifact, isEditableCodeOrModelArtifact } from "../../util/editor-routing";
import { getApiErrorMessage } from "../../util/error";
import { DraftingTriangleIcon } from "../icons";
import { useToast } from "../ToastContext";
import { MenuButton, parsePostMetadata, type PostRecord } from "./styles";

const styled: typeof styledImport =
  (styledImport as unknown as { default?: typeof styledImport }).default ?? styledImport;

const EscalateModalBackdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 9999;
  background: rgba(0, 0, 0, 0.6);
  backdrop-filter: blur(2px);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
`;

const EscalateModalCard = styled.div`
  width: 100%;
  max-width: 480px;
  background: var(--surface-overlay, var(--color-canvas-default));
  border: 1px solid var(--color-border-default);
  border-radius: 10px;
  box-shadow: 0 16px 36px rgba(0, 0, 0, 0.35);
  overflow: hidden;
  display: flex;
  flex-direction: column;
`;

const { blockUser, followUser, muteUser, reportPost, reportUser } = apiModule;
const apiPostActions = apiModule as Partial<{
  deletePost: (id: string | number) => Promise<unknown>;
  updatePost: (id: string | number, payload: Record<string, unknown>) => Promise<unknown>;
}>;
const deletePost =
  apiPostActions.deletePost ||
  (async (id: string | number) => (await apiModule.api.delete(`/social/posts/${id}`)).data);

export interface PostActionMenuProps {
  isOpen: boolean;
  onClose: () => void;
  canEditPost: boolean;
  isNotebook: boolean;
  onOpenEditModal: () => void;
  onOpenRevisionModal?: (() => void) | undefined;
  onPostDeleted?: (() => void) | undefined;
  displayPost: PostRecord;
  token: string | null;
  onOpenLoginModal: () => void;
  remoteOriginUrl: string | null;
  isPinned?: boolean | undefined;
}

export const PostActionMenu: React.FC<PostActionMenuProps> = ({
  isOpen,
  onClose,
  canEditPost,
  isNotebook,
  onOpenEditModal,
  onOpenRevisionModal,
  onPostDeleted,
  displayPost,
  token,
  onOpenLoginModal,
  remoteOriginUrl,
  isPinned,
}) => {
  const navigate = useNavigate();
  const toast = useToast();
  const { user } = useAuth();
  const [confirmingDelete, setConfirmingDelete] = React.useState(false);
  const [confirmingBlock, setConfirmingBlock] = React.useState(false);
  const [reportingPost, setReportingPost] = React.useState(false);
  const [reportReason, setReportReason] = React.useState("Spam or automated bot");
  const [reportDetails, setReportDetails] = React.useState("");
  const [alsoBlockAuthor, setAlsoBlockAuthor] = React.useState(false);

  // Escalate to Space Issue modal state
  const [escalateModalOpen, setEscalateModalOpen] = React.useState(false);
  const [escalateSpaceRef, setEscalateSpaceRef] = React.useState("");
  const [escalateTitle, setEscalateTitle] = React.useState("");
  const [escalateSeverity, setEscalateSeverity] = React.useState<"minor" | "standard" | "major" | "safety_critical">(
    "standard",
  );
  const [escalateSubmitting, setEscalateSubmitting] = React.useState(false);
  const [escalateSpaceSuggestions, setEscalateSpaceSuggestions] = React.useState<string[]>([]);
  const [escalateResult, setEscalateResult] = React.useState<{
    issueUrl: string;
    spaceLabel: string;
    issueNumber?: number | undefined;
  } | null>(null);

  const postMeta = parsePostMetadata(displayPost?.metadata);
  const isPostPinned =
    isPinned ?? Boolean(displayPost?.is_pinned || displayPost?.pinned || postMeta.is_pinned || postMeta.pinned);

  React.useEffect(() => {
    if (!isOpen) {
      setConfirmingDelete(false);
      setConfirmingBlock(false);
      setReportingPost(false);
      setReportDetails("");
      setAlsoBlockAuthor(false);
    }
  }, [isOpen]);

  React.useEffect(() => {
    if (!escalateModalOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setEscalateModalOpen(false);
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [escalateModalOpen]);

  const menuRef = React.useRef<HTMLDivElement>(null);

  useClickOutside(
    menuRef,
    () => {
      setConfirmingDelete(false);
      setConfirmingBlock(false);
      setReportingPost(false);
      onClose();
    },
    isOpen,
    { ignoreSelector: '[aria-label="More"]' },
  );

  if (!isOpen && !escalateModalOpen) return null;

  const isOwnPost = Boolean(user?.username && user.username === displayPost?.username);
  const canDeletePost = isOwnPost || user?.role === "admin";

  const handleOpenEscalateModal = () => {
    if (!token) {
      onClose();
      onOpenLoginModal();
      return;
    }
    setEscalateResult(null);
    setEscalateSpaceRef("");
    setEscalateTitle("");
    setEscalateSeverity("standard");
    setEscalateModalOpen(true);
    onClose();

    if (typeof apiModule.listSpaces === "function") {
      void apiModule
        .listSpaces({ limit: 25 })
        .then((spaces) => {
          setEscalateSpaceSuggestions(spaces.map((s) => `${s.owner_namespace}/${s.slug}`));
        })
        .catch(() => {});
    }
  };

  const handleSubmitEscalate = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanTarget = escalateSpaceRef.trim().replace(/^@/, "");
    if (!cleanTarget || displayPost?.id == null) return;
    const [nsRaw, slugRaw] = cleanTarget.split("/");
    const spaceNamespace = (nsRaw || "").trim();
    const spaceSlug = (slugRaw || "").trim();

    setEscalateSubmitting(true);
    try {
      const res = await apiModule.api.post<{
        issue?: { id?: string; issue_number?: number; title?: string };
        space?: { owner_namespace?: string; namespace?: string; slug?: string };
        issueUrl?: string;
        url?: string;
      }>(`/social/posts/${encodeURIComponent(String(displayPost.id))}/escalate-issue`, {
        space: cleanTarget,
        targetSpace: cleanTarget,
        ...(spaceNamespace ? { spaceNamespace } : {}),
        ...(spaceSlug ? { spaceSlug } : {}),
        ...(escalateTitle.trim() ? { title: escalateTitle.trim() } : {}),
        severity: escalateSeverity,
      });

      const data = res.data || {};
      const finalNs = data.space?.owner_namespace ?? data.space?.namespace ?? spaceNamespace;
      const finalSlug = data.space?.slug ?? spaceSlug;
      const issueId = data.issue?.id;
      const fallbackUrl =
        finalNs && finalSlug
          ? `/@${finalNs}/${finalSlug}?tab=issues${issueId ? `&issue=${encodeURIComponent(issueId)}` : ""}`
          : "/spaces";
      const issueUrl = data.issueUrl || data.url || fallbackUrl;
      const spaceLabel = finalNs && finalSlug ? `@${finalNs}/${finalSlug}` : cleanTarget;

      setEscalateResult({
        issueUrl,
        spaceLabel,
        issueNumber: data.issue?.issue_number,
      });
      toast.success(
        data.issue?.issue_number
          ? `Escalated to Issue #${data.issue.issue_number} in ${spaceLabel}`
          : `Escalated post to Space Issue in ${spaceLabel}`,
      );
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to escalate post to Space Issue."));
    } finally {
      setEscalateSubmitting(false);
    }
  };

  const escalateModalNode = escalateModalOpen ? (
    <EscalateModalBackdrop onClick={() => setEscalateModalOpen(false)}>
      <EscalateModalCard
        role="dialog"
        aria-modal="true"
        aria-label="Escalate Post to Space Issue"
        onClick={(e) => e.stopPropagation()}
      >
        <div
          style={{
            padding: "14px 18px",
            borderBottom: "1px solid var(--color-border-default)",
            background: "var(--color-canvas-subtle)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
          }}
        >
          <strong style={{ fontSize: "14px", color: "var(--color-text-heading)" }}>Escalate to Space Issue</strong>
          <button
            type="button"
            aria-label="Close escalate modal"
            onClick={() => setEscalateModalOpen(false)}
            style={{ background: "transparent", border: "none", cursor: "pointer", color: "var(--color-fg-muted)" }}
          >
            <XIcon size={16} />
          </button>
        </div>

        <div style={{ padding: "16px 18px", display: "flex", flexDirection: "column", gap: "12px" }}>
          {escalateResult ? (
            <div
              data-testid="post-escalate-issue-success"
              style={{
                padding: "12px 14px",
                borderRadius: "8px",
                border: "1px solid var(--color-success-emphasis, #1f883d)",
                background: "var(--color-success-subtle, rgba(31, 136, 61, 0.1))",
                display: "flex",
                flexDirection: "column",
                gap: "8px",
              }}
            >
              <div style={{ fontSize: "13px", fontWeight: 600 }}>
                {escalateResult.issueNumber
                  ? `Created Issue #${escalateResult.issueNumber} in ${escalateResult.spaceLabel}`
                  : `Created issue in ${escalateResult.spaceLabel}`}
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px" }}>
                <Link
                  to={escalateResult.issueUrl}
                  onClick={() => setEscalateModalOpen(false)}
                  style={{ fontSize: "13px", fontWeight: 600, color: "var(--color-link)" }}
                >
                  Open Space Issue ({escalateResult.spaceLabel}) →
                </Link>
                <button
                  type="button"
                  onClick={() => setEscalateModalOpen(false)}
                  style={{
                    padding: "5px 12px",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    background: "transparent",
                    color: "var(--color-text-primary)",
                    fontSize: "12px",
                    cursor: "pointer",
                  }}
                >
                  Done
                </button>
              </div>
            </div>
          ) : (
            <form onSubmit={handleSubmitEscalate} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
              <div>
                <label
                  htmlFor="escalate-target-space"
                  style={{ display: "block", fontSize: "12px", fontWeight: 600, marginBottom: "5px" }}
                >
                  Target Space (namespace/slug) *
                </label>
                <input
                  id="escalate-target-space"
                  type="text"
                  required
                  list="escalate-space-suggestions"
                  placeholder="e.g. modelscript/thermal-dynamics"
                  value={escalateSpaceRef}
                  onChange={(e) => setEscalateSpaceRef(e.target.value)}
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    background: "var(--color-canvas-subtle)",
                    color: "var(--color-text-primary)",
                    fontSize: "13px",
                  }}
                />
                {escalateSpaceSuggestions.length > 0 && (
                  <datalist id="escalate-space-suggestions">
                    {escalateSpaceSuggestions.map((s) => (
                      <option key={s} value={s} />
                    ))}
                  </datalist>
                )}
              </div>

              <div>
                <label
                  htmlFor="escalate-issue-title"
                  style={{ display: "block", fontSize: "12px", fontWeight: 600, marginBottom: "5px" }}
                >
                  Issue Title (optional)
                </label>
                <input
                  id="escalate-issue-title"
                  type="text"
                  placeholder="Defaults to post summary if left blank"
                  value={escalateTitle}
                  onChange={(e) => setEscalateTitle(e.target.value)}
                  style={{
                    width: "100%",
                    boxSizing: "border-box",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    background: "var(--color-canvas-subtle)",
                    color: "var(--color-text-primary)",
                    fontSize: "13px",
                  }}
                />
              </div>

              <div>
                <label
                  htmlFor="escalate-issue-severity"
                  style={{ display: "block", fontSize: "12px", fontWeight: 600, marginBottom: "5px" }}
                >
                  Severity
                </label>
                <select
                  id="escalate-issue-severity"
                  value={escalateSeverity}
                  onChange={(e) =>
                    setEscalateSeverity(e.target.value as "minor" | "standard" | "major" | "safety_critical")
                  }
                  style={{
                    width: "100%",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    background: "var(--color-canvas-subtle)",
                    color: "var(--color-text-primary)",
                    fontSize: "13px",
                  }}
                >
                  <option value="minor">Minor</option>
                  <option value="standard">Standard</option>
                  <option value="major">Major Defect</option>
                  <option value="safety_critical">Safety-Critical</option>
                </select>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "4px" }}>
                <button
                  type="button"
                  onClick={() => setEscalateModalOpen(false)}
                  style={{
                    padding: "6px 12px",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    background: "transparent",
                    color: "var(--color-text-muted)",
                    fontSize: "12.5px",
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={escalateSubmitting || !escalateSpaceRef.trim()}
                  style={{
                    padding: "6px 14px",
                    borderRadius: "6px",
                    border: "none",
                    background: "#1f883d",
                    color: "#ffffff",
                    fontSize: "12.5px",
                    fontWeight: 600,
                    cursor: escalateSubmitting ? "not-allowed" : "pointer",
                  }}
                >
                  {escalateSubmitting ? "Escalating..." : "Create Space Issue"}
                </button>
              </div>
            </form>
          )}
        </div>
      </EscalateModalCard>
    </EscalateModalBackdrop>
  ) : null;

  return (
    <>
      {escalateModalNode &&
        (typeof document !== "undefined" ? createPortal(escalateModalNode, document.body) : escalateModalNode)}
      {isOpen && (
        <Box
          ref={menuRef}
          data-post-menu-open="true"
          position="absolute"
          top="0"
          right="0"
          bg="var(--surface-overlay)"
          border="1px solid var(--color-border-subtle)"
          borderRadius="12px"
          boxShadow="0 4px 12px rgba(0,0,0,0.15)"
          p={1}
          zIndex={1000}
          minWidth={reportingPost ? "300px" : "250px"}
          display="flex"
          flexDirection="column"
          style={{ backdropFilter: "blur(12px)" }}
          onClick={(e) => e.stopPropagation()}
        >
          {reportingPost ? (
            <Box p={2} display="flex" flexDirection="column" gap={2}>
              <div style={{ fontWeight: 700, fontSize: "13px", color: "var(--color-text-primary)" }}>
                Report Post #{displayPost?.id}
              </div>
              <select
                aria-label="Report reason"
                value={reportReason}
                onChange={(e) => setReportReason(e.target.value)}
                style={{
                  padding: "6px 8px",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                  background: "var(--color-bg-primary)",
                  color: "var(--color-text-primary)",
                  fontSize: "12px",
                }}
              >
                <option value="Spam or automated bot">Spam or automated bot</option>
                <option value="Harassment or abuse">Harassment or abuse</option>
                <option value="Malicious code or binary artifact">Malicious code or binary artifact</option>
                <option value="Copyright or license violation">Copyright or license violation</option>
                <option value="Misleading simulation or fabricated data">
                  Misleading simulation or fabricated data
                </option>
                <option value="Export control / sensitive IP leak">Export control / sensitive IP leak</option>
                <option value="Other">Other</option>
              </select>
              <textarea
                aria-label="Additional report details"
                placeholder="Optional context for moderators..."
                value={reportDetails}
                onChange={(e) => setReportDetails(e.target.value)}
                rows={3}
                style={{
                  padding: "6px 8px",
                  borderRadius: "6px",
                  border: "1px solid var(--color-border-default)",
                  background: "var(--color-bg-primary)",
                  color: "var(--color-text-primary)",
                  fontSize: "12px",
                  resize: "vertical",
                }}
              />
              {displayPost?.username && (
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    fontSize: "12px",
                    color: "var(--color-text-muted)",
                    cursor: "pointer",
                  }}
                >
                  <input
                    type="checkbox"
                    checked={alsoBlockAuthor}
                    onChange={(e) => setAlsoBlockAuthor(e.target.checked)}
                  />
                  Also block @{displayPost.username}
                </label>
              )}
              <Box display="flex" justifyContent="flex-end" gap={2} mt={1}>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    setReportingPost(false);
                  }}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "6px",
                    border: "1px solid var(--color-border-default)",
                    background: "transparent",
                    color: "var(--color-text-muted)",
                    fontSize: "12px",
                    cursor: "pointer",
                  }}
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={async (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    onClose();
                    try {
                      if (displayPost?.id != null && typeof reportPost === "function") {
                        await reportPost(displayPost.id, reportReason, reportDetails.trim() || undefined);
                      } else {
                        await reportUser(
                          displayPost.username,
                          reportReason,
                          reportDetails.trim() || `Reported post #${displayPost?.id}`,
                        );
                      }
                      if (alsoBlockAuthor && displayPost?.username) {
                        await blockUser(displayPost.username).catch(() => {});
                      }
                      toast.info("Post reported to moderators.");
                    } catch (err) {
                      console.error(err);
                      toast.error("Failed to submit report.");
                    }
                  }}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "6px",
                    border: "1px solid rgba(218, 54, 51, 0.5)",
                    background: "var(--color-danger-emphasis, #da3633)",
                    color: "#ffffff",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Submit Report
                </button>
              </Box>
            </Box>
          ) : (
            <>
              {isOwnPost && (
                <MenuButton
                  onClick={async (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    onClose();
                    const nextPinned = !isPostPinned;
                    if (typeof window !== "undefined") {
                      window.dispatchEvent(
                        new CustomEvent("modelscript:toggle-pin-post", {
                          detail: {
                            username: displayPost.username,
                            postId: Number(displayPost.id),
                            pinned: nextPinned,
                          },
                        }),
                      );
                      window.dispatchEvent(
                        new CustomEvent("modelscript:post-pin-toggled", {
                          detail: {
                            username: displayPost.username,
                            postId: Number(displayPost.id),
                            pinned: nextPinned,
                          },
                        }),
                      );
                    }
                    if (token && displayPost?.id != null && typeof apiPostActions.updatePost === "function") {
                      try {
                        await apiPostActions.updatePost(Number(displayPost.id), {
                          content: displayPost.content,
                          is_pinned: nextPinned,
                          metadata: { ...postMeta, is_pinned: nextPinned },
                        });
                      } catch {
                        // ignore
                      }
                    }
                    toast.success(nextPinned ? "Pinned to your profile" : "Unpinned from profile");
                  }}
                >
                  <PinIcon size={16} /> {isPostPinned ? "Unpin from profile" : "Pin to your profile"}
                </MenuButton>
              )}
              {canEditPost && (
                <MenuButton
                  onClick={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    onClose();
                    onOpenEditModal();
                  }}
                >
                  <PencilIcon size={16} /> {isNotebook ? "Edit article" : "Edit post"}
                </MenuButton>
              )}
              {Boolean(
                displayPost?.updated_at &&
                displayPost?.created_at &&
                new Date(displayPost.updated_at).getTime() - new Date(displayPost.created_at).getTime() > 1000 &&
                onOpenRevisionModal,
              ) && (
                <MenuButton
                  onClick={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    onClose();
                    onOpenRevisionModal?.();
                  }}
                >
                  <HistoryIcon size={16} /> View edit history
                </MenuButton>
              )}
              {isOwnPost &&
                Boolean(displayPost?.artifact_view_id) &&
                isEditableCodeOrModelArtifact({
                  view_type:
                    (displayPost as { artifact_type?: string })?.artifact_type ||
                    (displayPost as { artifact_view?: { view_type?: string } })?.artifact_view?.view_type,
                  view_config:
                    (displayPost as { artifact_config?: unknown })?.artifact_config ||
                    (displayPost as { artifact_view?: { view_config?: unknown } })?.artifact_view?.view_config,
                }) && (
                  <MenuButton
                    onClick={(e) => {
                      e.stopPropagation();
                      e.preventDefault();
                      onClose();
                      navigate(
                        buildEditorUrlForArtifact({
                          artifactId: displayPost.artifact_view_id ?? undefined,
                          viewType: displayPost.artifact_type || displayPost.artifact_view?.view_type,
                          viewConfig: displayPost.artifact_config || displayPost.artifact_view?.view_config,
                          title: displayPost.artifact_title || displayPost.artifact_view?.title || undefined,
                          mode: "edit",
                          editPostId: Number(displayPost.id),
                        }),
                      );
                    }}
                  >
                    <DraftingTriangleIcon size={16} /> Edit in ModelScript / VS Code
                  </MenuButton>
                )}
              {canDeletePost && (
                <MenuButton
                  style={
                    confirmingDelete
                      ? {
                          color: "#ffffff",
                          backgroundColor: "var(--color-danger-emphasis, #da3633)",
                          fontWeight: 700,
                        }
                      : { color: "var(--color-danger-fg, #f85149)" }
                  }
                  onClick={async (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (!token) {
                      onClose();
                      onOpenLoginModal();
                      return;
                    }
                    if (!confirmingDelete) {
                      setConfirmingDelete(true);
                      return;
                    }
                    setConfirmingDelete(false);
                    onClose();
                    try {
                      await deletePost(displayPost.id);
                      toast.success("Post deleted.");
                      onPostDeleted?.();
                    } catch (err) {
                      console.error(err);
                      toast.error("Failed to delete post.");
                    }
                  }}
                >
                  <TrashIcon size={16} /> {confirmingDelete ? "Confirm delete?" : "Delete post"}
                </MenuButton>
              )}
              {!isOwnPost && (
                <MenuButton
                  onClick={async (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    onClose();
                    if (!token) {
                      onOpenLoginModal();
                      return;
                    }
                    try {
                      await followUser(displayPost.username);
                      toast.success(`Followed @${displayPost.username}`);
                    } catch (err) {
                      console.error(err);
                      toast.error(`Failed to follow @${displayPost.username}`);
                    }
                  }}
                >
                  <PersonAddIcon size={16} /> Follow @{displayPost.username}
                </MenuButton>
              )}
              {!isOwnPost && (
                <MenuButton
                  onClick={async (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    onClose();
                    if (!token) {
                      onOpenLoginModal();
                      return;
                    }
                    try {
                      await muteUser(displayPost.username);
                      toast.info(`Muted @${displayPost.username}`);
                      onPostDeleted?.();
                      if (typeof window !== "undefined") {
                        window.dispatchEvent(
                          new CustomEvent("modelscript:user-muted-or-blocked", {
                            detail: { username: displayPost.username, action: "mute" },
                          }),
                        );
                      }
                    } catch (err) {
                      console.error(err);
                    }
                  }}
                >
                  <MuteIcon size={16} /> Mute @{displayPost.username}
                </MenuButton>
              )}
              {!isOwnPost && (
                <MenuButton
                  style={
                    confirmingBlock
                      ? {
                          color: "#ffffff",
                          backgroundColor: "var(--color-danger-emphasis, #da3633)",
                          fontWeight: 700,
                        }
                      : { color: "var(--color-danger-fg, #f85149)" }
                  }
                  onClick={async (e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (!token) {
                      onClose();
                      onOpenLoginModal();
                      return;
                    }
                    if (!confirmingBlock) {
                      setConfirmingBlock(true);
                      return;
                    }
                    setConfirmingBlock(false);
                    onClose();
                    try {
                      await blockUser(displayPost.username);
                      toast.info(`Blocked @${displayPost.username}`);
                      onPostDeleted?.();
                      if (typeof window !== "undefined") {
                        window.dispatchEvent(
                          new CustomEvent("modelscript:user-muted-or-blocked", {
                            detail: { username: displayPost.username, action: "block" },
                          }),
                        );
                      }
                    } catch (err) {
                      console.error(err);
                    }
                  }}
                >
                  <BlockedIcon size={16} />{" "}
                  {confirmingBlock ? `Confirm block @${displayPost.username}?` : `Block @${displayPost.username}`}
                </MenuButton>
              )}
              <MenuButton
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  onClose();
                  navigate(`/@${displayPost.username}/status/${displayPost.id}/activity`);
                }}
              >
                <GraphIcon size={16} /> View post activity
              </MenuButton>
              {remoteOriginUrl && (
                <MenuButton
                  onClick={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    onClose();
                    window.open(remoteOriginUrl, "_blank", "noopener,noreferrer");
                  }}
                >
                  <LinkExternalIcon size={16} /> Open original on remote node
                </MenuButton>
              )}
              <MenuButton
                onClick={(e) => {
                  e.stopPropagation();
                  e.preventDefault();
                  handleOpenEscalateModal();
                }}
              >
                <IssueOpenedIcon size={16} /> Escalate to Space Issue
              </MenuButton>
              {!isOwnPost && (
                <MenuButton
                  onClick={(e) => {
                    e.stopPropagation();
                    e.preventDefault();
                    if (!token) {
                      onClose();
                      onOpenLoginModal();
                      return;
                    }
                    setReportingPost(true);
                  }}
                >
                  <ReportIcon size={16} /> Report post
                </MenuButton>
              )}
            </>
          )}
        </Box>
      )}
    </>
  );
};
