// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  AlertIcon,
  ArrowLeftIcon,
  BeakerIcon,
  BookIcon,
  CheckCircleFillIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  CodeIcon,
  CopyIcon,
  GitBranchIcon,
  GitCommitIcon,
  PlusIcon,
  RepoPushIcon,
  ShieldCheckIcon,
  SparklesFillIcon,
  TriangleDownIcon,
  TriangleUpIcon,
  VerifiedIcon,
  XIcon,
} from "@primer/octicons-react";
import DOMPurify from "dompurify";
import katex from "katex";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link, useParams } from "react-router-dom";
import styled from "styled-components";
import { api, getCsrfHeaders } from "../api/client";
import { useToast } from "../components/ToastContext";
import { useFeatureFlag } from "../FeatureFlagContext";
import { usePageTitle } from "../util/title";

type QaStatus = "open" | "answered" | "verified" | "graduated";
type QaBranchOutcome = "verified_solution" | "pitfall_negative" | "open";
type DpoRole = "chosen" | "rejected" | "neutral";
type CorpusSplit = "pretrain" | "sft" | "rlvr-train" | "rlvr-eval-heldout";

interface QaThreadRecord {
  id: string;
  wikiSlug: string | null;
  domain: string;
  spaceId: string | null;
  title: string;
  bodyMd: string;
  mreCode: string | null;
  dialect: string;
  tags: string[];
  status: QaStatus;
  acceptedAnswerId: string | null;
  graduatedCommitSha: string | null;
  graduatedEcoId: string | null;
  authorId: number | null;
  upvotes: number;
  variantCount: number;
  split: CorpusSplit;
  sourceModels: string[];
  createdAt: string;
  updatedAt: string;
}

interface QaAnswerRecord {
  id: string;
  threadId: string;
  branchId: string | null;
  bodyMd: string;
  codePatch: string | null;
  authorId: number | null;
  isAccepted: boolean;
  isCompilerVerified: boolean;
  gateCertificate: Record<string, unknown> | null;
  upvotes: number;
  downvotes: number;
  dpoRole: DpoRole;
  createdAt: string;
}

interface QaBranchRecord {
  id: string;
  threadId: string;
  parentBranchId: string | null;
  branchTitle: string;
  questionDeltaMd: string;
  answerMd: string;
  codePatch: string | null;
  verificationGate: Record<string, unknown> | null;
  outcome: QaBranchOutcome;
  authorId: number | null;
  upvotes: number;
  createdAt: string;
}

interface ChatClusterVariantRecord {
  id: number;
  clusterId: string;
  canonicalQaId: string | null;
  branchId: string | null;
  traceId: string;
  redactedPrompt: string;
  redactedResponse: string | null;
  errorContext: string | null;
  outcome: string;
  sourceModel: string | null;
  tenantScope: string;
  allowTrainingOptIn: boolean;
  similarityScore: number;
  createdAt: string;
}

interface QaThreadDetailResponse {
  thread?: QaThreadRecord;
  answers?: QaAnswerRecord[];
  branches?: QaBranchRecord[];
  variants?: ChatClusterVariantRecord[];
}

function getApiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const maybe = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
    if (maybe.response?.data?.error) return maybe.response.data.error;
    if (maybe.response?.data?.message) return maybe.response.data.message;
    if (maybe.message) return maybe.message;
  }
  return fallback;
}

function renderLatexHtml(expr: string, displayMode: boolean): string {
  try {
    return DOMPurify.sanitize(katex.renderToString(expr.trim(), { throwOnError: false, displayMode }));
  } catch {
    return DOMPurify.sanitize(expr);
  }
}

function formatRichTextHtml(md: string): string {
  const parts = md.split(/(```[\s\S]*?```)/g);
  const rendered = parts
    .map((part) => {
      if (part.startsWith("```") && part.endsWith("```")) {
        const inner = part.replace(/^```[\w-]*\n?/, "").replace(/```$/, "");
        const escaped = inner.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
        return `<pre><code>${escaped}</code></pre>`;
      }
      let html = part.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
      html = html.replace(/\$\$([\s\S]+?)\$\$/g, (_m, expr: string) => renderLatexHtml(expr, true));
      html = html.replace(/(?<!\\)\$([^$\n]+?)\$/g, (_m, expr: string) => renderLatexHtml(expr, false));
      html = html.replace(/`([^`]+)`/g, "<code>$1</code>");
      html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
      html = html.replace(/\*([^*]+)\*/g, "<em>$1</em>");
      html = html.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label: string, href: string) => {
        const clean = href.trim();
        if (!/^(https?:\/\/|\/|#)/.test(clean)) return label;
        const attrs = clean.startsWith("http") ? ' target="_blank" rel="noopener noreferrer"' : "";
        return `<a href="${clean}"${attrs}>${label}</a>`;
      });
      return html
        .split(/\n{2,}/)
        .map((p) => `<p>${p.replace(/\n/g, "<br />")}</p>`)
        .join("");
    })
    .join("");
  return DOMPurify.sanitize(rendered, { ADD_ATTR: ["target", "rel", "aria-hidden", "style", "class"] });
}

/* ─── Styled Components ─── */

const PageShell = styled.div`
  width: 100%;
  max-width: 1180px;
  margin: 0 auto;
  padding: 20px 24px 64px;
  color: var(--color-text-primary);
  font-family: var(--font-sans);
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 18px;
`;

const TopActionToolbar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
`;

const PrimaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 7px 14px;
  border-radius: 8px;
  border: 1px solid transparent;
  background: var(--color-accent-primary);
  color: var(--color-fg-on-emphasis);
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;

  &:hover:not(:disabled) {
    filter: brightness(1.08);
  }
  &:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
`;

const SecondaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-btn-secondary-bg);
  color: var(--color-btn-secondary-text);
  font-size: 12.5px;
  font-weight: 500;
  cursor: pointer;

  &:hover:not(:disabled) {
    background: var(--surface-row-hover);
  }
  &:disabled {
    opacity: 0.55;
    cursor: not-allowed;
  }
`;

const Card = styled.section`
  padding: 20px 22px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  box-shadow: var(--ms-shadow-card);
`;

const VoteGrid = styled.div`
  display: grid;
  grid-template-columns: 56px minmax(0, 1fr);
  gap: 16px;
  align-items: start;

  @media (max-width: 600px) {
    grid-template-columns: minmax(0, 1fr);
  }
`;

const VoteColumn = styled.div`
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 4px;

  @media (max-width: 600px) {
    flex-direction: row;
  }
`;

const VoteButton = styled.button`
  width: 36px;
  height: 32px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-secondary);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;

  &:hover {
    border-color: var(--color-accent-primary);
    color: var(--color-accent-fg);
  }
`;

const VoteScore = styled.span`
  font-size: 16px;
  font-weight: 700;
  color: var(--color-text-heading);
`;

const Pill = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  background: var(--color-badge-bg);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
`;

const DpoBadge = styled.span<{ $role: DpoRole }>`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 9px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 700;
  text-transform: uppercase;
  border: 1px solid
    ${(p) =>
      p.$role === "chosen"
        ? "var(--status-verified-border)"
        : p.$role === "rejected"
          ? "var(--status-danger-border)"
          : "var(--color-border)"};
  background: ${(p) =>
    p.$role === "chosen"
      ? "var(--color-success-subtle)"
      : p.$role === "rejected"
        ? "var(--status-danger-bg)"
        : "var(--color-badge-bg)"};
  color: ${(p) =>
    p.$role === "chosen"
      ? "var(--color-success-fg)"
      : p.$role === "rejected"
        ? "var(--status-danger-fg)"
        : "var(--color-text-muted)"};
`;

const RichProse = styled.div`
  font-size: 14.5px;
  line-height: 1.65;
  color: var(--color-text-primary);

  p {
    margin: 0 0 10px;
  }
  pre {
    margin: 10px 0;
    padding: 12px 14px;
    border-radius: 8px;
    border: 1px solid var(--color-border);
    background: var(--color-pre-bg);
    overflow-x: auto;
    font-family: var(--font-mono);
    font-size: 12.5px;
  }
  code {
    font-family: var(--font-mono);
    font-size: 0.88em;
    padding: 1px 5px;
    border-radius: 4px;
    background: var(--color-code-bg);
  }
  pre code {
    padding: 0;
    background: transparent;
  }
  a {
    color: var(--color-link);
  }
`;

const CodeBlockBox = styled.div`
  margin-top: 12px;
  border-radius: 10px;
  border: 1px solid var(--color-border);
  background: var(--color-pre-bg);
  overflow: hidden;
`;

const CodeBlockBar = styled.div`
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 6px 12px;
  border-bottom: 1px solid var(--color-border);
  font-size: 11.5px;
  font-family: var(--font-mono);
  color: var(--color-text-muted);
`;

const PreText = styled.pre`
  margin: 0;
  padding: 12px 14px;
  overflow-x: auto;
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.5;
`;

const BranchNodeBox = styled.div<{ $depth: number; $outcome: QaBranchOutcome }>`
  margin-left: ${(p) => Math.min(p.$depth, 4) * 20}px;
  margin-top: 10px;
  padding: 14px 16px;
  border-radius: 10px;
  border: 1px solid
    ${(p) =>
      p.$outcome === "verified_solution"
        ? "var(--status-verified-border)"
        : p.$outcome === "pitfall_negative"
          ? "var(--status-warning-border)"
          : "var(--color-border)"};
  background: var(--color-bg-secondary);
`;

const Input = styled.input`
  width: 100%;
  box-sizing: border-box;
  padding: 8px 12px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 13.5px;
  font-family: inherit;
`;

const Select = styled.select`
  padding: 8px 10px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 13px;
  font-family: inherit;
`;

const Textarea = styled.textarea`
  width: 100%;
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 13px;
  line-height: 1.5;
  resize: vertical;
`;

const FieldLabel = styled.label`
  display: block;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--color-text-secondary);
  margin-bottom: 5px;
`;

const DrawerBackdrop = styled.div`
  position: fixed;
  inset: 0;
  z-index: 9000;
  background: var(--color-overlay-backdrop);
  display: flex;
  justify-content: flex-end;
`;

const DrawerPanel = styled.aside`
  width: min(520px, 100vw);
  height: 100%;
  overflow-y: auto;
  background: var(--surface-overlay);
  border-left: 1px solid var(--color-border-strong);
  padding: 20px 22px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  box-sizing: border-box;
`;

export const QaThreadPage: React.FC = () => {
  const { id } = useParams<{ id: string }>();
  const toast = useToast();
  const hasEncyclopedia = useFeatureFlag("encyclopedia");

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [thread, setThread] = useState<QaThreadRecord | null>(null);
  const [answers, setAnswers] = useState<QaAnswerRecord[]>([]);
  const [branches, setBranches] = useState<QaBranchRecord[]>([]);
  const [variants, setVariants] = useState<ChatClusterVariantRecord[]>([]);

  usePageTitle(thread ? `${thread.title} · Q&A` : "Q&A Thread");

  // Answer form
  const [answerBodyMd, setAnswerBodyMd] = useState("");
  const [answerCodePatch, setAnswerCodePatch] = useState("");
  const [answerDpoRole, setAnswerDpoRole] = useState<DpoRole>("neutral");
  const [answerSubmitting, setAnswerSubmitting] = useState(false);

  // Branch form & collapse state
  const [collapsedBranches, setCollapsedBranches] = useState<Record<string, boolean>>({});
  const [showBranchForm, setShowBranchForm] = useState(false);
  const [branchParentId, setBranchParentId] = useState<string>("");
  const [branchTitle, setBranchTitle] = useState("");
  const [branchOutcome, setBranchOutcome] = useState<QaBranchOutcome>("verified_solution");
  const [branchQuestionDelta, setBranchQuestionDelta] = useState("");
  const [branchAnswerMd, setBranchAnswerMd] = useState("");
  const [branchCodePatch, setBranchCodePatch] = useState("");
  const [branchSubmitting, setBranchSubmitting] = useState(false);

  // Variants drawer
  const [variantsDrawerOpen, setVariantsDrawerOpen] = useState(false);

  // Toolbar actions
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const loadThread = useCallback(async () => {
    if (!id) return;
    setLoading(true);
    setError(null);
    try {
      const res = await api.get<QaThreadDetailResponse | QaThreadRecord>(`/qa/${encodeURIComponent(id)}`);
      const data = res.data;
      if ("thread" in data && data.thread) {
        setThread(data.thread);
        setAnswers(data.answers ?? []);
        setBranches(data.branches ?? []);
        setVariants(data.variants ?? []);
      } else {
        setThread(data as QaThreadRecord);
        setAnswers([]);
        setBranches([]);
        setVariants([]);
      }
    } catch (err) {
      setError(getApiErrorMessage(err, "Failed to load Q&A thread."));
    } finally {
      setLoading(false);
    }
  }, [id]);

  useEffect(() => {
    void loadThread();
  }, [loadThread]);

  const sortedAnswers = useMemo(() => {
    return [...answers].sort((a, b) => {
      if (a.isAccepted !== b.isAccepted) return a.isAccepted ? -1 : 1;
      if (a.isCompilerVerified !== b.isCompilerVerified) return a.isCompilerVerified ? -1 : 1;
      return b.upvotes - b.downvotes - (a.upvotes - a.downvotes);
    });
  }, [answers]);

  const branchTree = useMemo(() => {
    const byParent = new Map<string | null, QaBranchRecord[]>();
    for (const b of branches) {
      const key = b.parentBranchId ?? null;
      const list = byParent.get(key) ?? [];
      list.push(b);
      byParent.set(key, list);
    }
    return byParent;
  }, [branches]);

  const sourceModelBreakdown = useMemo(() => {
    const counts = new Map<string, number>();
    for (const v of variants) {
      const model = v.sourceModel || "unknown";
      counts.set(model, (counts.get(model) ?? 0) + 1);
    }
    return Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);
  }, [variants]);

  const handleVote = async (targetKind: "thread" | "answer" | "branch", targetId: string, delta: 1 | -1) => {
    if (!id) return;
    try {
      await api.post(
        `/qa/${encodeURIComponent(id)}/vote`,
        { targetKind, targetId, delta },
        { headers: getCsrfHeaders() },
      );
      await loadThread();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Vote failed."));
    }
  };

  const handleAcceptAnswer = async (answerId: string) => {
    if (!id) return;
    try {
      await api.post(
        `/qa/${encodeURIComponent(id)}/answers/${encodeURIComponent(answerId)}/accept`,
        {},
        { headers: getCsrfHeaders() },
      );
      toast.success("Answer marked as accepted.");
      await loadThread();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to accept answer."));
    }
  };

  const handlePostAnswer = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id || !answerBodyMd.trim()) return;
    setAnswerSubmitting(true);
    try {
      await api.post(
        `/qa/${encodeURIComponent(id)}/answers`,
        {
          bodyMd: answerBodyMd.trim(),
          codePatch: answerCodePatch.trim() || null,
          dpoRole: answerDpoRole,
        },
        { headers: getCsrfHeaders() },
      );
      toast.success("Answer submitted and evaluated by the verification gate.");
      setAnswerBodyMd("");
      setAnswerCodePatch("");
      await loadThread();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to post answer."));
    } finally {
      setAnswerSubmitting(false);
    }
  };

  const handleAddBranch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!id || !branchTitle.trim() || !branchQuestionDelta.trim() || !branchAnswerMd.trim()) return;
    setBranchSubmitting(true);
    try {
      await api.post(
        `/qa/${encodeURIComponent(id)}/branches`,
        {
          parentBranchId: branchParentId || null,
          branchTitle: branchTitle.trim(),
          outcome: branchOutcome,
          questionDeltaMd: branchQuestionDelta.trim(),
          answerMd: branchAnswerMd.trim(),
          codePatch: branchCodePatch.trim() || null,
        },
        { headers: getCsrfHeaders() },
      );
      toast.success("Exploration branch added.");
      setBranchTitle("");
      setBranchQuestionDelta("");
      setBranchAnswerMd("");
      setBranchCodePatch("");
      setShowBranchForm(false);
      await loadThread();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to create exploration branch."));
    } finally {
      setBranchSubmitting(false);
    }
  };

  const handleGraduate = async () => {
    if (!id) return;
    setActionBusy("graduate");
    try {
      const res = await api.post<{ commitSha?: string; ecoId?: string; filePath?: string }>(
        `/qa/${encodeURIComponent(id)}/graduate`,
        {},
        { headers: getCsrfHeaders() },
      );
      toast.success(`Graduated to Space Git sft/${res.data.commitSha ? ` (${res.data.commitSha.slice(0, 7)})` : ""}`);
      await loadThread();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Graduation failed."));
    } finally {
      setActionBusy(null);
    }
  };

  const handleDistillWiki = async () => {
    if (!thread) return;
    setActionBusy("distill");
    try {
      const res = await api.post<{ slug?: string; domain?: string; ecoNumber?: number | null }>(
        "/wiki/distill-qa",
        {
          threadId: thread.id,
          wikiSlug: thread.wikiSlug,
          domain: thread.domain,
        },
        { headers: getCsrfHeaders() },
      );
      toast.success(
        res.data.ecoNumber
          ? `Distilled into Wiki · ECO #${res.data.ecoNumber}`
          : `Distilled into /wiki/${res.data.domain ?? thread.domain}/${res.data.slug ?? thread.wikiSlug ?? ""}`,
      );
      await loadThread();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to distill Q&A into Wiki."));
    } finally {
      setActionBusy(null);
    }
  };

  const handlePromoteRlvr = async () => {
    if (!id) return;
    setActionBusy("rlvr");
    try {
      const res = await api.post<{ taskId?: string }>(
        `/qa/${encodeURIComponent(id)}/promote-rlvr`,
        {},
        { headers: getCsrfHeaders() },
      );
      toast.success(`Promoted to RLVR Task${res.data.taskId ? ` (${res.data.taskId})` : ""}.`);
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to promote thread to RLVR Task."));
    } finally {
      setActionBusy(null);
    }
  };

  const renderBranchTreeNodes = (parentId: string | null, depth: number): React.ReactNode => {
    const nodes = branchTree.get(parentId) ?? [];
    if (nodes.length === 0) return null;

    return nodes.map((branch) => {
      const children = branchTree.get(branch.id) ?? [];
      const isCollapsed = Boolean(collapsedBranches[branch.id]);
      return (
        <BranchNodeBox key={branch.id} $depth={depth} $outcome={branch.outcome}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
              <button
                type="button"
                onClick={() => setCollapsedBranches((prev) => ({ ...prev, [branch.id]: !prev[branch.id] }))}
                style={{
                  background: "transparent",
                  border: "none",
                  color: "var(--color-text-secondary)",
                  cursor: "pointer",
                  padding: 2,
                }}
                aria-label={isCollapsed ? "Expand branch" : "Collapse branch"}
              >
                {isCollapsed ? <ChevronRightIcon size={14} /> : <ChevronDownIcon size={14} />}
              </button>
              <strong style={{ fontSize: 14.5, color: "var(--color-text-heading)" }}>{branch.branchTitle}</strong>
              {branch.outcome === "verified_solution" ? (
                <Pill
                  style={{
                    color: "var(--color-success-fg)",
                    background: "var(--color-success-subtle)",
                    borderColor: "var(--status-verified-border)",
                  }}
                >
                  <CheckCircleFillIcon size={11} />
                  Verified Solution
                </Pill>
              ) : branch.outcome === "pitfall_negative" ? (
                <Pill
                  style={{
                    color: "var(--status-warning-fg)",
                    background: "var(--status-warning-bg)",
                    borderColor: "var(--status-warning-border)",
                  }}
                >
                  <AlertIcon size={11} />
                  Common Pitfall (Negative)
                </Pill>
              ) : (
                <Pill>Open Branch</Pill>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <SecondaryButton
                type="button"
                onClick={() => void handleVote("branch", branch.id, 1)}
                title="Upvote branch"
              >
                <TriangleUpIcon size={12} />
                {branch.upvotes}
              </SecondaryButton>
              <SecondaryButton
                type="button"
                onClick={() => {
                  setBranchParentId(branch.id);
                  setShowBranchForm(true);
                }}
              >
                <GitBranchIcon size={12} />
                Fork
              </SecondaryButton>
            </div>
          </div>

          {!isCollapsed && (
            <div style={{ marginTop: 10, paddingLeft: 24 }}>
              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--color-text-muted)", marginBottom: 4 }}>
                Follow-up Delta
              </div>
              <RichProse dangerouslySetInnerHTML={{ __html: formatRichTextHtml(branch.questionDeltaMd) }} />

              <div style={{ fontSize: 12, fontWeight: 600, color: "var(--color-text-muted)", margin: "10px 0 4px" }}>
                Branch Resolution
              </div>
              <RichProse dangerouslySetInnerHTML={{ __html: formatRichTextHtml(branch.answerMd) }} />

              {branch.codePatch && (
                <CodeBlockBox>
                  <CodeBlockBar>
                    <span>patch</span>
                    <button
                      type="button"
                      onClick={() => void navigator.clipboard.writeText(branch.codePatch ?? "")}
                      style={{ background: "none", border: "none", color: "inherit", cursor: "pointer" }}
                    >
                      <CopyIcon size={12} /> Copy
                    </button>
                  </CodeBlockBar>
                  <PreText>{branch.codePatch}</PreText>
                </CodeBlockBox>
              )}

              {children.length > 0 && renderBranchTreeNodes(branch.id, depth + 1)}
            </div>
          )}
        </BranchNodeBox>
      );
    });
  };

  if (loading) {
    return (
      <PageShell>
        <Card>Loading Q&amp;A thread...</Card>
      </PageShell>
    );
  }

  if (error || !thread) {
    return (
      <PageShell>
        <Card style={{ borderColor: "var(--status-danger-border)", background: "var(--status-danger-bg)" }}>
          <strong style={{ color: "var(--status-danger-fg)" }}>{error ?? "Thread not found."}</strong>
          <div style={{ marginTop: 12 }}>
            <Link to="/qa" style={{ color: "var(--color-link)" }}>
              ← Back to Q&amp;A Portal
            </Link>
          </div>
        </Card>
      </PageShell>
    );
  }

  return (
    <PageShell>
      {/* Top Action Toolbar */}
      <TopActionToolbar>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <Link to="/qa" style={{ textDecoration: "none" }}>
            <SecondaryButton type="button">
              <ArrowLeftIcon size={13} />
              Q&amp;A Portal
            </SecondaryButton>
          </Link>
          <Pill>{thread.status}</Pill>
          <Pill>split: {thread.split}</Pill>
          {thread.graduatedCommitSha && (
            <Pill>
              <GitCommitIcon size={12} />
              sft/{thread.graduatedCommitSha.slice(0, 7)}
            </Pill>
          )}
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <SecondaryButton type="button" onClick={() => setVariantsDrawerOpen(true)}>
            <SparklesFillIcon size={13} />
            Linked Raw Chat Variants ({thread.variantCount || variants.length})
          </SecondaryButton>
          <SecondaryButton type="button" disabled={actionBusy !== null} onClick={handleGraduate}>
            <RepoPushIcon size={13} />
            {actionBusy === "graduate" ? "Graduating..." : "Graduate to Space Git (sft/)"}
          </SecondaryButton>
          {hasEncyclopedia && (
            <SecondaryButton type="button" disabled={actionBusy !== null} onClick={handleDistillWiki}>
              <BookIcon size={13} />
              {actionBusy === "distill" ? "Distilling..." : "Distill into Wiki"}
            </SecondaryButton>
          )}
          <PrimaryButton type="button" disabled={actionBusy !== null} onClick={handlePromoteRlvr}>
            <BeakerIcon size={13} />
            {actionBusy === "rlvr" ? "Promoting..." : "Promote to RLVR Task"}
          </PrimaryButton>
        </div>
      </TopActionToolbar>

      {/* Root Question */}
      <Card>
        <VoteGrid>
          <VoteColumn>
            <VoteButton
              type="button"
              onClick={() => void handleVote("thread", thread.id, 1)}
              aria-label="Upvote question"
            >
              <TriangleUpIcon size={18} />
            </VoteButton>
            <VoteScore>{thread.upvotes}</VoteScore>
            <VoteButton
              type="button"
              onClick={() => void handleVote("thread", thread.id, -1)}
              aria-label="Downvote question"
            >
              <TriangleDownIcon size={18} />
            </VoteButton>
          </VoteColumn>

          <div style={{ minWidth: 0 }}>
            <h1 style={{ margin: "0 0 10px", fontSize: 22, lineHeight: 1.3, color: "var(--color-text-heading)" }}>
              {thread.title}
            </h1>

            <div style={{ display: "flex", flexWrap: "wrap", gap: 7, marginBottom: 14 }}>
              <Pill>{thread.domain}</Pill>
              <Pill>
                <CodeIcon size={11} />
                {thread.dialect}
              </Pill>
              {hasEncyclopedia && thread.wikiSlug && (
                <Link
                  to={`/wiki/${thread.domain}/${thread.wikiSlug}`}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    padding: "3px 10px",
                    borderRadius: 999,
                    fontSize: 12,
                    fontWeight: 600,
                    background: "var(--color-accent-subtle)",
                    border: "1px solid var(--color-accent-blue-border)",
                    color: "var(--color-accent-fg)",
                    textDecoration: "none",
                  }}
                >
                  <BookIcon size={11} />
                  Wiki Concept: {thread.wikiSlug}
                </Link>
              )}
              {thread.sourceModels?.map((m) => (
                <Pill key={m}>{m}</Pill>
              ))}
              {thread.tags?.map((tag) => (
                <Pill key={tag}>#{tag}</Pill>
              ))}
            </div>

            <RichProse dangerouslySetInnerHTML={{ __html: formatRichTextHtml(thread.bodyMd) }} />

            {thread.mreCode && (
              <CodeBlockBox>
                <CodeBlockBar>
                  <span>Minimal Reproducible Example ({thread.dialect})</span>
                  <button
                    type="button"
                    onClick={() => void navigator.clipboard.writeText(thread.mreCode ?? "")}
                    style={{ background: "none", border: "none", color: "inherit", cursor: "pointer" }}
                  >
                    <CopyIcon size={12} /> Copy MRE
                  </button>
                </CodeBlockBar>
                <PreText>{thread.mreCode}</PreText>
              </CodeBlockBox>
            )}
          </div>
        </VoteGrid>
      </Card>

      {/* Answers Section */}
      <Card>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 12 }}>
          <h2 style={{ margin: 0, fontSize: 18, color: "var(--color-text-heading)" }}>
            {sortedAnswers.length} {sortedAnswers.length === 1 ? "Answer" : "Answers"}
          </h2>
          <span style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>
            Compiler-verified &amp; DPO-labeled answers prioritized
          </span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {sortedAnswers.map((ans) => (
            <div
              key={ans.id}
              style={{
                padding: 16,
                borderRadius: 10,
                border: ans.isAccepted ? "1px solid var(--status-verified-border)" : "1px solid var(--color-border)",
                background: ans.isAccepted ? "var(--color-success-subtle)" : "var(--color-bg-secondary)",
              }}
            >
              <VoteGrid>
                <VoteColumn>
                  <VoteButton
                    type="button"
                    onClick={() => void handleVote("answer", ans.id, 1)}
                    aria-label="Upvote answer"
                  >
                    <TriangleUpIcon size={16} />
                  </VoteButton>
                  <VoteScore>{ans.upvotes - ans.downvotes}</VoteScore>
                  <VoteButton
                    type="button"
                    onClick={() => void handleVote("answer", ans.id, -1)}
                    aria-label="Downvote answer"
                  >
                    <TriangleDownIcon size={16} />
                  </VoteButton>
                </VoteColumn>

                <div style={{ minWidth: 0 }}>
                  <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 10 }}>
                    {ans.isAccepted && (
                      <Pill
                        style={{
                          color: "var(--color-success-fg)",
                          borderColor: "var(--status-verified-border)",
                          fontWeight: 700,
                        }}
                      >
                        <CheckCircleFillIcon size={12} />
                        Accepted Answer
                      </Pill>
                    )}
                    {ans.isCompilerVerified && (
                      <Pill
                        style={{
                          color: "var(--color-success-fg)",
                          borderColor: "var(--status-verified-border)",
                        }}
                      >
                        <ShieldCheckIcon size={12} />
                        Formal Gate Verified
                      </Pill>
                    )}
                    <DpoBadge $role={ans.dpoRole}>DPO: {ans.dpoRole}</DpoBadge>
                    {!ans.isAccepted && (
                      <SecondaryButton
                        type="button"
                        style={{ marginLeft: "auto" }}
                        onClick={() => void handleAcceptAnswer(ans.id)}
                      >
                        <VerifiedIcon size={12} />
                        Accept Answer
                      </SecondaryButton>
                    )}
                  </div>

                  <RichProse dangerouslySetInnerHTML={{ __html: formatRichTextHtml(ans.bodyMd) }} />

                  {ans.codePatch && (
                    <CodeBlockBox>
                      <CodeBlockBar>
                        <span>Verified Code Patch</span>
                        <button
                          type="button"
                          onClick={() => void navigator.clipboard.writeText(ans.codePatch ?? "")}
                          style={{ background: "none", border: "none", color: "inherit", cursor: "pointer" }}
                        >
                          <CopyIcon size={12} /> Copy Patch
                        </button>
                      </CodeBlockBar>
                      <PreText>{ans.codePatch}</PreText>
                    </CodeBlockBox>
                  )}

                  {ans.gateCertificate && Object.keys(ans.gateCertificate).length > 0 && (
                    <div
                      style={{
                        marginTop: 10,
                        padding: "8px 12px",
                        borderRadius: 8,
                        border: "1px solid var(--color-border)",
                        background: "var(--color-bg-card)",
                        fontSize: 12,
                        fontFamily: "var(--font-mono)",
                        color: "var(--color-text-secondary)",
                      }}
                    >
                      Gate Certificate: {JSON.stringify(ans.gateCertificate)}
                    </div>
                  )}
                </div>
              </VoteGrid>
            </div>
          ))}
        </div>

        {/* Post Answer Form */}
        <form
          onSubmit={handlePostAnswer}
          style={{
            marginTop: 20,
            paddingTop: 18,
            borderTop: "1px solid var(--color-border)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <h3 style={{ margin: 0, fontSize: 15.5, color: "var(--color-text-heading)" }}>Post Answer</h3>
          <div>
            <FieldLabel htmlFor="answer-body">Explanation (Markdown &amp; LaTeX)</FieldLabel>
            <Textarea
              id="answer-body"
              rows={5}
              value={answerBodyMd}
              onChange={(e) => setAnswerBodyMd(e.target.value)}
              required
              placeholder="Explain root cause, physical conservation fix, and solver impact..."
            />
          </div>
          <div>
            <FieldLabel htmlFor="answer-patch">Code Patch (optional — automatically checked by Formal Gate)</FieldLabel>
            <Textarea
              id="answer-patch"
              rows={5}
              style={{ fontFamily: "var(--font-mono)" }}
              value={answerCodePatch}
              onChange={(e) => setAnswerCodePatch(e.target.value)}
              placeholder="model FixedExample ..."
            />
          </div>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              gap: 10,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <FieldLabel htmlFor="answer-dpo-role" style={{ marginBottom: 0 }}>
                DPO Role:
              </FieldLabel>
              <Select
                id="answer-dpo-role"
                value={answerDpoRole}
                onChange={(e) => setAnswerDpoRole(e.target.value as DpoRole)}
              >
                <option value="neutral">neutral</option>
                <option value="chosen">chosen</option>
                <option value="rejected">rejected</option>
              </Select>
            </div>
            <PrimaryButton type="submit" disabled={answerSubmitting}>
              <PlusIcon size={14} />
              {answerSubmitting ? "Verifying & Posting..." : "Post Answer"}
            </PrimaryButton>
          </div>
        </form>
      </Card>

      {/* Exploration Branches Tree */}
      <Card>
        <div
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 10 }}
        >
          <div>
            <h2 style={{ margin: 0, fontSize: 18, color: "var(--color-text-heading)" }}>
              Exploration Branches ({branches.length})
            </h2>
            <span style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>
              Follow-up deltas separating verified solutions from common pitfalls (DPO negatives)
            </span>
          </div>
          <SecondaryButton
            type="button"
            onClick={() => {
              setBranchParentId("");
              setShowBranchForm((v) => !v);
            }}
          >
            <GitBranchIcon size={13} />
            Add Exploration Branch
          </SecondaryButton>
        </div>

        {showBranchForm && (
          <form
            onSubmit={handleAddBranch}
            style={{
              marginTop: 14,
              padding: 14,
              borderRadius: 10,
              border: "1px solid var(--color-border-default)",
              background: "var(--color-bg-secondary)",
              display: "flex",
              flexDirection: "column",
              gap: 10,
            }}
          >
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))", gap: 10 }}>
              <div>
                <FieldLabel htmlFor="branch-title">Branch Title</FieldLabel>
                <Input
                  id="branch-title"
                  value={branchTitle}
                  onChange={(e) => setBranchTitle(e.target.value)}
                  required
                  placeholder="e.g. Naive artificial damping causes stiffness"
                />
              </div>
              <div>
                <FieldLabel htmlFor="branch-outcome">Outcome</FieldLabel>
                <Select
                  id="branch-outcome"
                  value={branchOutcome}
                  onChange={(e) => setBranchOutcome(e.target.value as QaBranchOutcome)}
                >
                  <option value="verified_solution">verified_solution</option>
                  <option value="pitfall_negative">pitfall_negative (Common Pitfall)</option>
                  <option value="open">open</option>
                </Select>
              </div>
              <div>
                <FieldLabel htmlFor="branch-parent">Parent Branch</FieldLabel>
                <Select id="branch-parent" value={branchParentId} onChange={(e) => setBranchParentId(e.target.value)}>
                  <option value="">Root Thread</option>
                  {branches.map((b) => (
                    <option key={b.id} value={b.id}>
                      {b.branchTitle}
                    </option>
                  ))}
                </Select>
              </div>
            </div>
            <div>
              <FieldLabel htmlFor="branch-delta">Question Delta (Follow-up Scenario)</FieldLabel>
              <Textarea
                id="branch-delta"
                rows={3}
                value={branchQuestionDelta}
                onChange={(e) => setBranchQuestionDelta(e.target.value)}
                required
              />
            </div>
            <div>
              <FieldLabel htmlFor="branch-answer">Resolution / Pitfall Explanation</FieldLabel>
              <Textarea
                id="branch-answer"
                rows={4}
                value={branchAnswerMd}
                onChange={(e) => setBranchAnswerMd(e.target.value)}
                required
              />
            </div>
            <div>
              <FieldLabel htmlFor="branch-patch">Code Patch (optional)</FieldLabel>
              <Textarea
                id="branch-patch"
                rows={4}
                style={{ fontFamily: "var(--font-mono)" }}
                value={branchCodePatch}
                onChange={(e) => setBranchCodePatch(e.target.value)}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: 8 }}>
              <SecondaryButton type="button" onClick={() => setShowBranchForm(false)}>
                Cancel
              </SecondaryButton>
              <PrimaryButton type="submit" disabled={branchSubmitting}>
                {branchSubmitting ? "Adding..." : "Save Branch"}
              </PrimaryButton>
            </div>
          </form>
        )}

        {branches.length === 0 ? (
          <div style={{ marginTop: 12, fontSize: 13.5, color: "var(--color-text-secondary)" }}>
            No exploration branches yet. Add a follow-up variant or common pitfall above.
          </div>
        ) : (
          renderBranchTreeNodes(null, 0)
        )}
      </Card>

      {/* Linked Raw Chat Variants Drawer */}
      {variantsDrawerOpen && (
        <DrawerBackdrop onClick={() => setVariantsDrawerOpen(false)}>
          <DrawerPanel onClick={(e) => e.stopPropagation()} aria-label="Linked Raw Chat Variants">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
              <h2 style={{ margin: 0, fontSize: 17, color: "var(--color-text-heading)" }}>
                Linked Raw Chat Variants ({variants.length || thread.variantCount})
              </h2>
              <SecondaryButton type="button" onClick={() => setVariantsDrawerOpen(false)} aria-label="Close drawer">
                <XIcon size={14} />
              </SecondaryButton>
            </div>

            <div>
              <div style={{ fontSize: 12, fontWeight: 700, color: "var(--color-text-muted)", marginBottom: 6 }}>
                SOURCE MODEL BREAKDOWN
              </div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {sourceModelBreakdown.length > 0 ? (
                  sourceModelBreakdown.map(([model, count]) => (
                    <Pill key={model}>
                      {model}: {count}
                    </Pill>
                  ))
                ) : thread.sourceModels.length > 0 ? (
                  thread.sourceModels.map((m) => <Pill key={m}>{m}</Pill>)
                ) : (
                  <span style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>No model metadata recorded.</span>
                )}
              </div>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {variants.length === 0 ? (
                <div style={{ fontSize: 13, color: "var(--color-text-secondary)" }}>
                  No anonymized chat trace variants attached to this thread yet.
                </div>
              ) : (
                variants.map((v) => (
                  <div
                    key={v.id}
                    style={{
                      padding: 12,
                      borderRadius: 10,
                      border: "1px solid var(--color-border)",
                      background: "var(--color-bg-secondary)",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        <Pill>{v.outcome}</Pill>
                        {v.sourceModel && <Pill>{v.sourceModel}</Pill>}
                      </div>
                      <span style={{ fontSize: 11.5, color: "var(--color-text-muted)" }}>
                        sim {(v.similarityScore * 100).toFixed(0)}%
                      </span>
                    </div>
                    <div style={{ fontSize: 13, color: "var(--color-text-primary)", whiteSpace: "pre-wrap" }}>
                      {v.redactedPrompt}
                    </div>
                    {v.errorContext && (
                      <div
                        style={{
                          marginTop: 6,
                          padding: "6px 8px",
                          borderRadius: 6,
                          background: "var(--color-pre-bg)",
                          fontFamily: "var(--font-mono)",
                          fontSize: 11.5,
                          color: "var(--status-danger-fg)",
                        }}
                      >
                        {v.errorContext}
                      </div>
                    )}
                  </div>
                ))
              )}
            </div>
          </DrawerPanel>
        </DrawerBackdrop>
      )}
    </PageShell>
  );
};

export default QaThreadPage;
