// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  BeakerIcon,
  CheckCircleFillIcon,
  GitBranchIcon,
  PlusIcon,
  RepoPushIcon,
  SparklesFillIcon,
  SyncIcon,
  TrashIcon,
  XCircleIcon,
} from "@primer/octicons-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { Link } from "react-router-dom";
import styled from "styled-components";
import { api, getCsrfHeaders } from "../api/client";
import { useToast } from "./ToastContext";

type QaBranchOutcome = "verified_solution" | "pitfall_negative" | "open";
type ClusterCurationStatus = "pending" | "in_review" | "published" | "merged" | "dismissed";

interface DraftBranchSpec {
  branchTitle: string;
  questionDeltaMd: string;
  answerMd: string;
  codePatch?: string | null;
  outcome: QaBranchOutcome;
}

interface ChatDraftQaSpec {
  title: string;
  questionMd: string;
  mreCode: string | null;
  answerMd: string;
  codePatch: string | null;
  branches: DraftBranchSpec[];
  pitfalls: string[];
  sourceModels: string[];
}

interface ChatClusterRecord {
  id: string;
  dialect: string | null;
  primaryErrorCode: string | null;
  primarySymbol: string | null;
  wikiSlug: string | null;
  centroidTerms: string[];
  episodeCount: number;
  passRate: number;
  abandonRate: number;
  draftQa: ChatDraftQaSpec | null;
  curationStatus: ClusterCurationStatus;
  canonicalQaId: string | null;
  createdAt: string;
  updatedAt: string;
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

interface ClusterListResponse {
  clusters?: ChatClusterRecord[];
  items?: ChatClusterRecord[];
}

interface ClusterDetailResponse {
  cluster?: ChatClusterRecord;
  variants?: ChatClusterVariantRecord[];
}

const OUTCOME_ORDER = ["accepted", "manual_fixed", "reverted", "none"];

function getApiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const maybe = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
    if (maybe.response?.data?.error) return maybe.response.data.error;
    if (maybe.response?.data?.message) return maybe.response.data.message;
    if (maybe.message) return maybe.message;
  }
  return fallback;
}

function makeEmptyDraft(cluster: ChatClusterRecord): ChatDraftQaSpec {
  return {
    title:
      cluster.draftQa?.title ??
      `${cluster.primaryErrorCode ? `[${cluster.primaryErrorCode}] ` : ""}${cluster.primarySymbol ?? (cluster.centroidTerms.slice(0, 3).join(" ") || "Synthesized Engineering Question")}`,
    questionMd: cluster.draftQa?.questionMd ?? "",
    mreCode: cluster.draftQa?.mreCode ?? "",
    answerMd: cluster.draftQa?.answerMd ?? "",
    codePatch: cluster.draftQa?.codePatch ?? "",
    branches: cluster.draftQa?.branches ?? [],
    pitfalls: cluster.draftQa?.pitfalls ?? [],
    sourceModels: cluster.draftQa?.sourceModels ?? [],
  };
}

/* ─── Styled Components ─── */

const WorkbenchRoot = styled.section`
  display: flex;
  flex-direction: column;
  gap: 14px;
  color: var(--color-text-primary);
  font-family: var(--font-sans);
`;

const TopControlBar = styled.div`
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
`;

const SplitLayout = styled.div`
  display: grid;
  grid-template-columns: minmax(320px, 420px) minmax(0, 1fr);
  gap: 16px;
  align-items: start;

  @media (max-width: 960px) {
    grid-template-columns: minmax(0, 1fr);
  }
`;

const Pane = styled.div`
  padding: 16px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  display: flex;
  flex-direction: column;
  gap: 12px;
`;

const ClusterItemBtn = styled.button<{ $selected: boolean }>`
  width: 100%;
  text-align: left;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1px solid ${(p) => (p.$selected ? "var(--color-accent-primary)" : "var(--color-border)")};
  background: ${(p) => (p.$selected ? "var(--surface-selected)" : "var(--color-bg-secondary)")};
  color: inherit;
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition:
    border-color 0.15s ease,
    background-color 0.15s ease;

  &:hover {
    border-color: var(--color-accent-primary);
  }
`;

const Pill = styled.span`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 11.5px;
  font-weight: 500;
  background: var(--color-badge-bg);
  border: 1px solid var(--color-border);
  color: var(--color-text-secondary);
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

const DangerButton = styled(SecondaryButton)`
  color: var(--status-danger-fg);
  border-color: var(--status-danger-border);

  &:hover:not(:disabled) {
    background: var(--status-danger-bg);
  }
`;

const Select = styled.select`
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 13px;
  font-family: inherit;
`;

const Input = styled.input`
  width: 100%;
  box-sizing: border-box;
  padding: 8px 11px;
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
  padding: 9px 11px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 12.5px;
  line-height: 1.5;
  resize: vertical;
`;

const FieldLabel = styled.label`
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
  margin-bottom: 4px;
`;

export const ClusterWorkbenchPanel: React.FC = () => {
  const toast = useToast();

  const [statusFilter, setStatusFilter] = useState<ClusterCurationStatus>("pending");
  const [sortBy, setSortBy] = useState<"episode_count" | "abandon_rate">("episode_count");
  const [clusters, setClusters] = useState<ChatClusterRecord[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [sweeping, setSweeping] = useState(false);

  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [variants, setVariants] = useState<ChatClusterVariantRecord[]>([]);
  const [loadingDetail, setLoadingDetail] = useState(false);

  // Editable canonical draft state
  const [draft, setDraft] = useState<ChatDraftQaSpec | null>(null);
  const [targetWikiSlug, setTargetWikiSlug] = useState("");
  const [targetDomain, setTargetDomain] = useState("modelica");
  const [actionBusy, setActionBusy] = useState<string | null>(null);

  const selectedCluster = useMemo(() => clusters.find((c) => c.id === selectedId) ?? null, [clusters, selectedId]);

  const loadClusters = useCallback(async () => {
    setLoadingList(true);
    try {
      const res = await api.get<ClusterListResponse | ChatClusterRecord[]>("/curation/clusters", {
        params: {
          status: statusFilter,
          sort: sortBy,
        },
      });
      const data = res.data;
      const list = Array.isArray(data) ? data : (data.clusters ?? data.items ?? []);
      setClusters(list);
      const firstCluster = list[0];
      if (firstCluster && (!selectedId || !list.some((c) => c.id === selectedId))) {
        setSelectedId(firstCluster.id);
      } else if (list.length === 0) {
        setSelectedId(null);
        setDraft(null);
        setVariants([]);
      }
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to load chat episode clusters."));
    } finally {
      setLoadingList(false);
    }
  }, [statusFilter, sortBy, selectedId, toast]);

  useEffect(() => {
    void loadClusters();
  }, [loadClusters]);

  const loadClusterDetail = useCallback(async (cluster: ChatClusterRecord) => {
    setLoadingDetail(true);
    setDraft(makeEmptyDraft(cluster));
    setTargetWikiSlug(cluster.wikiSlug ?? "");
    setTargetDomain(cluster.dialect ?? "modelica");
    try {
      const res = await api.get<ClusterDetailResponse>(`/curation/clusters/${encodeURIComponent(cluster.id)}`);
      const detailCluster = res.data.cluster ?? cluster;
      setDraft(makeEmptyDraft(detailCluster));
      setTargetWikiSlug(detailCluster.wikiSlug ?? "");
      setTargetDomain(detailCluster.dialect ?? "modelica");
      setVariants(res.data.variants ?? []);
    } catch {
      setVariants([]);
    } finally {
      setLoadingDetail(false);
    }
  }, []);

  useEffect(() => {
    if (selectedCluster) {
      void loadClusterDetail(selectedCluster);
    }
  }, [selectedCluster, loadClusterDetail]);

  const variantsByOutcome = useMemo(() => {
    const groups = new Map<string, ChatClusterVariantRecord[]>();
    for (const outcome of OUTCOME_ORDER) groups.set(outcome, []);
    for (const v of variants) {
      const key = OUTCOME_ORDER.includes(v.outcome) ? v.outcome : "none";
      const arr = groups.get(key) ?? [];
      arr.push(v);
      groups.set(key, arr);
    }
    return groups;
  }, [variants]);

  const handleRunSweep = async () => {
    setSweeping(true);
    try {
      const res = await api.post<{ created?: number; updated?: number; clusterCount?: number }>(
        "/curation/clusters/run",
        {},
        { headers: getCsrfHeaders() },
      );
      toast.success(`Clustering sweep complete (${res.data.clusterCount ?? res.data.created ?? "updated"} clusters).`);
      await loadClusters();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Clustering sweep failed."));
    } finally {
      setSweeping(false);
    }
  };

  const handlePublish = async () => {
    if (!selectedCluster || !draft) return;
    setActionBusy("publish");
    try {
      const res = await api.post<{ qaId?: string; canonicalQaId?: string }>(
        `/curation/clusters/${encodeURIComponent(selectedCluster.id)}/publish`,
        {
          draftQa: draft,
          wikiSlug: targetWikiSlug.trim() || null,
          domain: targetDomain.trim() || "modelica",
        },
        { headers: getCsrfHeaders() },
      );
      const qaId = res.data.qaId ?? res.data.canonicalQaId;
      toast.success(`Published canonical Q&A${qaId ? ` (${qaId})` : ""}.`);
      await loadClusters();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to publish cluster to Q&A."));
    } finally {
      setActionBusy(null);
    }
  };

  const handlePromoteRlvr = async () => {
    if (!selectedCluster) return;
    setActionBusy("rlvr");
    try {
      const res = await api.post<{ taskId?: string }>(
        `/curation/clusters/${encodeURIComponent(selectedCluster.id)}/promote-rlvr`,
        { draftQa: draft },
        { headers: getCsrfHeaders() },
      );
      toast.success(`Promoted cluster to RLVR task${res.data.taskId ? ` (${res.data.taskId})` : ""}.`);
      await loadClusters();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to promote cluster to RLVR."));
    } finally {
      setActionBusy(null);
    }
  };

  const handleDismiss = async () => {
    if (!selectedCluster) return;
    setActionBusy("dismiss");
    try {
      await api.post(
        `/curation/clusters/${encodeURIComponent(selectedCluster.id)}/dismiss`,
        {},
        { headers: getCsrfHeaders() },
      );
      toast.info("Cluster dismissed.");
      await loadClusters();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to dismiss cluster."));
    } finally {
      setActionBusy(null);
    }
  };

  const updateBranchField = <K extends keyof DraftBranchSpec>(index: number, field: K, value: DraftBranchSpec[K]) => {
    if (!draft) return;
    const current = draft.branches[index];
    if (!current) return;
    const next = [...draft.branches];
    next[index] = { ...current, [field]: value };
    setDraft({ ...draft, branches: next });
  };

  const addDraftBranch = () => {
    if (!draft) return;
    setDraft({
      ...draft,
      branches: [
        ...draft.branches,
        {
          branchTitle: "Follow-up Variant",
          questionDeltaMd: "",
          answerMd: "",
          codePatch: "",
          outcome: "verified_solution",
        },
      ],
    });
  };

  const removeDraftBranch = (idx: number) => {
    if (!draft) return;
    setDraft({
      ...draft,
      branches: draft.branches.filter((_, i) => i !== idx),
    });
  };

  return (
    <WorkbenchRoot>
      <TopControlBar>
        <div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <SparklesFillIcon size={16} />
            <strong style={{ fontSize: 16, color: "var(--color-text-heading)" }}>Chatbox Trace Cluster Refinery</strong>
          </div>
          <div style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>
            Deduplicate anonymized copilot failures, inspect raw outcomes, and synthesize canonical Q&amp;A + RLVR
            tasks.
          </div>
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <Select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value as ClusterCurationStatus)}
            aria-label="Filter cluster status"
          >
            <option value="pending">Pending</option>
            <option value="in_review">In Review</option>
            <option value="published">Published</option>
            <option value="dismissed">Dismissed</option>
          </Select>

          <Select
            value={sortBy}
            onChange={(e) => setSortBy(e.target.value as "episode_count" | "abandon_rate")}
            aria-label="Sort clusters"
          >
            <option value="episode_count">Sort: Episode Count</option>
            <option value="abandon_rate">Sort: Abandon Rate</option>
          </Select>

          <PrimaryButton type="button" disabled={sweeping} onClick={handleRunSweep}>
            <SyncIcon size={14} />
            {sweeping ? "Running Sweep..." : "Run Clustering Sweep"}
          </PrimaryButton>
        </div>
      </TopControlBar>

      <SplitLayout>
        {/* Left Pane: Cluster List + Grouped Raw Variants */}
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          <Pane>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 13.5 }}>Prioritized Clusters ({clusters.length})</strong>
              <span style={{ fontSize: 12, color: "var(--color-text-muted)" }}>click to curate</span>
            </div>

            {loadingList ? (
              <div style={{ fontSize: 13, color: "var(--color-text-muted)" }}>Loading clusters...</div>
            ) : clusters.length === 0 ? (
              <div style={{ fontSize: 13, color: "var(--color-text-secondary)" }}>
                No clusters in <code>{statusFilter}</code> status. Run a clustering sweep above.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8, maxHeight: 360, overflowY: "auto" }}>
                {clusters.map((cluster) => (
                  <ClusterItemBtn
                    key={cluster.id}
                    type="button"
                    $selected={cluster.id === selectedId}
                    onClick={() => setSelectedId(cluster.id)}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                      <strong style={{ fontSize: 13.5, color: "var(--color-text-heading)" }}>
                        {cluster.primaryErrorCode || cluster.primarySymbol || cluster.id.slice(0, 12)}
                      </strong>
                      <Pill>{cluster.episodeCount} episodes</Pill>
                    </div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 5 }}>
                      {cluster.dialect && <Pill>{cluster.dialect}</Pill>}
                      <Pill>pass {(cluster.passRate * 100).toFixed(0)}%</Pill>
                      <Pill>abandon {(cluster.abandonRate * 100).toFixed(0)}%</Pill>
                    </div>
                    {cluster.centroidTerms.length > 0 && (
                      <div style={{ fontSize: 11.5, color: "var(--color-text-muted)" }}>
                        {cluster.centroidTerms.slice(0, 5).join(" · ")}
                      </div>
                    )}
                  </ClusterItemBtn>
                ))}
              </div>
            )}
          </Pane>

          {/* Grouped Anonymized Raw Variants */}
          <Pane>
            <strong style={{ fontSize: 13.5 }}>Anonymized Chat Variants ({variants.length})</strong>
            {loadingDetail ? (
              <div style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>Loading variants...</div>
            ) : variants.length === 0 ? (
              <div style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>
                Select a cluster to inspect grouped trace variants.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10, maxHeight: 420, overflowY: "auto" }}>
                {OUTCOME_ORDER.map((outcome) => {
                  const group = variantsByOutcome.get(outcome) ?? [];
                  if (group.length === 0) return null;
                  return (
                    <div key={outcome} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                      <div
                        style={{
                          fontSize: 11.5,
                          fontWeight: 700,
                          textTransform: "uppercase",
                          color: "var(--color-text-muted)",
                        }}
                      >
                        {outcome} ({group.length})
                      </div>
                      {group.map((v) => (
                        <div
                          key={v.id}
                          style={{
                            padding: "8px 10px",
                            borderRadius: 8,
                            border: "1px solid var(--color-border)",
                            background: "var(--color-bg-secondary)",
                            fontSize: 12.5,
                          }}
                        >
                          <div style={{ display: "flex", justifyContent: "space-between", gap: 6, marginBottom: 4 }}>
                            <Pill>{v.sourceModel ?? "unknown-model"}</Pill>
                            <span style={{ fontSize: 11, color: "var(--color-text-muted)" }}>
                              sim {(v.similarityScore * 100).toFixed(0)}%
                            </span>
                          </div>
                          <div style={{ color: "var(--color-text-primary)", whiteSpace: "pre-wrap" }}>
                            {v.redactedPrompt}
                          </div>
                          {v.errorContext && (
                            <div
                              style={{
                                marginTop: 4,
                                fontFamily: "var(--font-mono)",
                                fontSize: 11,
                                color: "var(--status-danger-fg)",
                              }}
                            >
                              {v.errorContext}
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  );
                })}
              </div>
            )}
          </Pane>
        </div>

        {/* Right Pane: Editable Canonical Q&A Synthesizer */}
        <Pane>
          {!selectedCluster || !draft ? (
            <div style={{ padding: 24, textAlign: "center", color: "var(--color-text-muted)" }}>
              Select a cluster on the left to review and synthesize its canonical Q&amp;A thread.
            </div>
          ) : (
            <>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: 8,
                }}
              >
                <div>
                  <strong style={{ fontSize: 16, color: "var(--color-text-heading)" }}>
                    Synthesized Canonical Q&amp;A Draft
                  </strong>
                  <div style={{ fontSize: 12, color: "var(--color-text-muted)" }}>
                    Cluster <code>{selectedCluster.id}</code> · {selectedCluster.curationStatus}
                    {selectedCluster.canonicalQaId && (
                      <>
                        {" "}
                        ·{" "}
                        <Link to={`/qa/${selectedCluster.canonicalQaId}`} style={{ color: "var(--color-link)" }}>
                          View Published Thread
                        </Link>
                      </>
                    )}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {draft.sourceModels.map((m) => (
                    <Pill key={m}>{m}</Pill>
                  ))}
                </div>
              </div>

              <div>
                <FieldLabel htmlFor="cluster-qa-title">Canonical Question Title</FieldLabel>
                <Input
                  id="cluster-qa-title"
                  value={draft.title}
                  onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }}>
                <div>
                  <FieldLabel htmlFor="cluster-qa-domain">Target Domain</FieldLabel>
                  <Input
                    id="cluster-qa-domain"
                    value={targetDomain}
                    onChange={(e) => setTargetDomain(e.target.value)}
                  />
                </div>
                <div>
                  <FieldLabel htmlFor="cluster-qa-wiki">Target Wiki Slug</FieldLabel>
                  <Input
                    id="cluster-qa-wiki"
                    value={targetWikiSlug}
                    onChange={(e) => setTargetWikiSlug(e.target.value)}
                    placeholder="e.g. pantelides-index-reduction"
                  />
                </div>
              </div>

              <div>
                <FieldLabel htmlFor="cluster-qa-question">Canonical Question (Markdown)</FieldLabel>
                <Textarea
                  id="cluster-qa-question"
                  rows={4}
                  value={draft.questionMd}
                  onChange={(e) => setDraft({ ...draft, questionMd: e.target.value })}
                />
              </div>

              <div>
                <FieldLabel htmlFor="cluster-qa-mre">Minimal Reproducible Example (MRE Code)</FieldLabel>
                <Textarea
                  id="cluster-qa-mre"
                  rows={5}
                  style={{ fontFamily: "var(--font-mono)" }}
                  value={draft.mreCode ?? ""}
                  onChange={(e) => setDraft({ ...draft, mreCode: e.target.value })}
                />
              </div>

              <div>
                <FieldLabel htmlFor="cluster-qa-answer">Gold Answer (Markdown)</FieldLabel>
                <Textarea
                  id="cluster-qa-answer"
                  rows={5}
                  value={draft.answerMd}
                  onChange={(e) => setDraft({ ...draft, answerMd: e.target.value })}
                />
              </div>

              <div>
                <FieldLabel htmlFor="cluster-qa-patch">Gold Code Patch</FieldLabel>
                <Textarea
                  id="cluster-qa-patch"
                  rows={4}
                  style={{ fontFamily: "var(--font-mono)" }}
                  value={draft.codePatch ?? ""}
                  onChange={(e) => setDraft({ ...draft, codePatch: e.target.value })}
                />
              </div>

              {/* Branched Follow-ups */}
              <div style={{ borderTop: "1px solid var(--color-border)", paddingTop: 12 }}>
                <div
                  style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 8 }}
                >
                  <strong style={{ fontSize: 13.5 }}>
                    <GitBranchIcon size={13} /> Branched Follow-ups ({draft.branches.length})
                  </strong>
                  <SecondaryButton type="button" onClick={addDraftBranch}>
                    <PlusIcon size={12} />
                    Add Follow-up Branch
                  </SecondaryButton>
                </div>

                {draft.branches.map((br, idx) => (
                  <div
                    key={idx}
                    style={{
                      padding: 10,
                      borderRadius: 8,
                      border: "1px solid var(--color-border)",
                      background: "var(--color-bg-secondary)",
                      marginBottom: 8,
                      display: "flex",
                      flexDirection: "column",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
                      <Input
                        value={br.branchTitle}
                        onChange={(e) => updateBranchField(idx, "branchTitle", e.target.value)}
                        placeholder="Branch title"
                      />
                      <Select
                        value={br.outcome}
                        onChange={(e) => updateBranchField(idx, "outcome", e.target.value as QaBranchOutcome)}
                      >
                        <option value="verified_solution">verified_solution</option>
                        <option value="pitfall_negative">pitfall_negative</option>
                        <option value="open">open</option>
                      </Select>
                      <SecondaryButton type="button" onClick={() => removeDraftBranch(idx)} aria-label="Remove branch">
                        <TrashIcon size={12} />
                      </SecondaryButton>
                    </div>
                    <Textarea
                      rows={2}
                      value={br.questionDeltaMd}
                      onChange={(e) => updateBranchField(idx, "questionDeltaMd", e.target.value)}
                      placeholder="Question delta..."
                    />
                    <Textarea
                      rows={2}
                      value={br.answerMd}
                      onChange={(e) => updateBranchField(idx, "answerMd", e.target.value)}
                      placeholder="Branch resolution or pitfall explanation..."
                    />
                  </div>
                ))}
              </div>

              <div
                style={{
                  display: "flex",
                  flexWrap: "wrap",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                  paddingTop: 12,
                  borderTop: "1px solid var(--color-border)",
                }}
              >
                <DangerButton type="button" disabled={actionBusy !== null} onClick={handleDismiss}>
                  <XCircleIcon size={13} />
                  Dismiss
                </DangerButton>

                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <SecondaryButton type="button" disabled={actionBusy !== null} onClick={handlePromoteRlvr}>
                    <BeakerIcon size={13} />
                    {actionBusy === "rlvr" ? "Promoting..." : "Promote to RLVR"}
                  </SecondaryButton>
                  <PrimaryButton type="button" disabled={actionBusy !== null} onClick={handlePublish}>
                    {actionBusy === "publish" ? (
                      <>
                        <CheckCircleFillIcon size={13} />
                        Publishing...
                      </>
                    ) : (
                      <>
                        <RepoPushIcon size={13} />
                        Publish to Q&amp;A
                      </>
                    )}
                  </PrimaryButton>
                </div>
              </div>
            </>
          )}
        </Pane>
      </SplitLayout>
    </WorkbenchRoot>
  );
};

export default ClusterWorkbenchPanel;
