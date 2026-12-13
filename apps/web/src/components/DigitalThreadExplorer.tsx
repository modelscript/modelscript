// SPDX-License-Identifier: AGPL-3.0-or-later

import { Dialog } from "@primer/react";
import React, { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  type ArtifactViewerInfo,
  type ClassDetail,
  type ClassSummary,
  type ThreadAuditLogDto,
  type ThreadProposalDto,
  api,
  createThreadProposal,
  getThreadAuditLogs,
  getThreadProposals,
  reviewThreadProposal,
} from "../api";
import {
  type DigitalThreadMetrics,
  type DigitalThreadTwin,
  type DomainType,
  computeDigitalThreadMetrics,
  extractDigitalThreadTwins,
} from "../util/digitalThread";
import { CreateSemanticLinkModal } from "./CreateSemanticLinkModal";
import CadStepViewer from "./artifacts/CadStepViewer";
import { DigitalThreadExplorerViewer } from "./artifacts/DigitalThreadExplorerViewer";
import {
  DigitalThreadControlsBar,
  DigitalThreadMetricsGrid,
  ExplorerContainer,
  ThreadGovernanceModal,
  ThreadProposalModal,
  ThreadReviewModal,
} from "./digital-thread";

export interface DigitalThreadExplorerProps {
  packageName: string;
  packageVersion?: string | undefined;
  version?: string | undefined;
  files?: (string | { path: string; type?: string | undefined; displayName?: string | undefined })[] | undefined;
  onNavigateToFile?: ((filePath: string) => void) | undefined;
  classes?: ClassSummary[] | undefined;
  rootClass?: ClassDetail | null | undefined;
  artifactViewers?: ArtifactViewerInfo[] | undefined;
  onNavigateToArtifact?: ((artifactPath: string) => void) | undefined;
  onNavigateToClass?: ((className: string) => void) | undefined;
}

export type { DigitalThreadMetrics, DigitalThreadTwin, DomainType };

export const DigitalThreadExplorer: React.FC<DigitalThreadExplorerProps> = ({
  packageName,
  packageVersion,
  version,
  files = [],
  onNavigateToFile,
  classes = [],
  rootClass = null,
  artifactViewers = [],
  onNavigateToArtifact,
  onNavigateToClass,
}) => {
  const navigate = useNavigate();
  const resolvedVersion = packageVersion ?? version ?? "1.0.0";

  const resolvedArtifactViewers = useMemo<ArtifactViewerInfo[]>(() => {
    if (artifactViewers.length > 0) return artifactViewers;
    if (!files || files.length === 0) return [];
    return files.map((f, idx) => {
      const filePath = typeof f === "string" ? f : f.path;
      const ext = filePath.split(".").pop()?.toLowerCase() || "";
      const fileType =
        typeof f === "object" && f.type
          ? f.type
          : ext === "step" || ext === "stp"
            ? "cad"
            : ext === "sysml" || ext === "kerml"
              ? "sysml2"
              : ext === "csv"
                ? "dataset"
                : "artifact";
      return {
        id: idx + 1,
        path: filePath,
        type: fileType,
        displayName: (typeof f === "object" && f.displayName) || filePath.split("/").pop() || filePath,
      } as ArtifactViewerInfo;
    });
  }, [artifactViewers, files]);

  // Search & filter state
  const [searchQuery, setSearchQuery] = useState("");
  const [domainFilter, setDomainFilter] = useState<string>("all");
  const [parityFilter, setParityFilter] = useState<"all" | "compatible" | "incompatible">("all");

  // CAD 3D preview modal state
  const [activeCadPreview, setActiveCadPreview] = useState<{ url: string; title: string } | null>(null);

  // Custom user-created semantic links state
  const [isCreateModalOpen, setIsCreateModalOpen] = useState(false);
  const [customTwins, setCustomTwins] = useState<DigitalThreadTwin[]>([]);
  const [liveStreamConnected, setLiveStreamConnected] = useState(false);

  // Merge Request Governance & Regulatory Audit Trail State
  const [isGovernanceOpen, setIsGovernanceOpen] = useState(false);
  const [governanceTab, setGovernanceTab] = useState<"proposals" | "audit">("proposals");
  const [proposals, setProposals] = useState<ThreadProposalDto[]>([]);
  const [auditLogs, setAuditLogs] = useState<ThreadAuditLogDto[]>([]);
  const [auditVerification, setAuditVerification] = useState<{ valid: boolean; totalEntries: number } | null>(null);
  const [isLoadingGovernance, setIsLoadingGovernance] = useState(false);

  // Proposal Creation Modal State
  const [isProposeModalOpen, setIsProposeModalOpen] = useState(false);
  const [proposalTargetTwin, setProposalTargetTwin] = useState<DigitalThreadTwin | null>(null);
  const [propTitle, setPropTitle] = useState("");
  const [propDesc, setPropDesc] = useState("");
  const [propSafetyStandard, setPropSafetyStandard] = useState("ISO-26262");
  const [propValue, setPropValue] = useState("");
  const [isSubmittingProposal, setIsSubmittingProposal] = useState(false);

  // Review Comment Dialog State
  const [reviewDialogProposal, setReviewDialogProposal] = useState<ThreadProposalDto | null>(null);
  const [reviewAction, setReviewAction] = useState<"approved" | "rejected" | "applied">("approved");
  const [reviewComment, setReviewComment] = useState("");
  const [isSubmittingReview, setIsSubmittingReview] = useState(false);

  // Cross-Language E/E & Harness Correspondence Explorer State
  const [corrQuery, setCorrQuery] = useState("BMS_CellTemp");
  const [corrLoading, setCorrLoading] = useState(false);
  const [corrError, setCorrError] = useState<string | null>(null);
  const [corrResult, setCorrResult] = useState<{
    report?: {
      errorCount?: number;
      warningCount?: number;
      axiomsCount?: number;
      tggSlotsCount?: number;
      diagnostics?: Array<{ code: string; severity: string; message: string; filePath?: string; line?: number }>;
    };
    chains?: Array<{
      languages: string[];
      hops: Array<{ language: string; kind: string; name: string; filePath: string; line?: number }>;
    }>;
  } | null>(null);

  const handleEvaluateCorrespondence = async () => {
    setCorrLoading(true);
    setCorrError(null);
    try {
      const sampleFiles = [
        {
          path: "bms_app.c",
          content:
            "void Bms_UpdateTelemetry(int raw) { uint8_t BMS_CellTemp = raw; Rte_Write_CellTempPort_BMS_CellTemp(BMS_CellTemp); }",
        },
        {
          path: "powertrain.dbc",
          content: 'BO_ 528 BMS_Status: 8 BMS\n SG_ BMS_CellTemp : 0|12@1- (0.1,-40) [-40|125] "degC" VCU\n',
        },
      ];
      const { data } = await api.post("/threads/correspondence/evaluate", {
        files: sampleFiles,
        query: corrQuery.trim() || "BMS_CellTemp",
      });
      setCorrResult(data);
    } catch (err: unknown) {
      setCorrError(err instanceof Error ? err.message : "Failed to evaluate cross-language correspondences");
    } finally {
      setCorrLoading(false);
    }
  };

  // Real-time collaborative digital thread synchronization via SSE
  useEffect(() => {
    let active = true;
    let evtSource: EventSource | null = null;

    if (typeof EventSource !== "undefined") {
      try {
        evtSource = new EventSource("/api/v1/threads/stream");
        evtSource.addEventListener("init", () => {
          if (active) setLiveStreamConnected(true);
        });
        evtSource.addEventListener("thread_updated", (e) => {
          if (!active) return;
          try {
            const payload = JSON.parse((e as MessageEvent).data);
            if (payload.status === "resolved") {
              setCustomTwins((prev) =>
                prev.map((t) =>
                  t.id === payload.conflictId ||
                  t.source.name === payload.conflictId ||
                  t.target.name === payload.conflictId
                    ? {
                        ...t,
                        parity: {
                          ...t.parity,
                          status: "compatible",
                        },
                      }
                    : t,
                ),
              );
            }
          } catch {
            // Ignore parse errors
          }
        });

        evtSource.addEventListener("proposal_created", (e) => {
          if (!active) return;
          try {
            const payload = JSON.parse((e as MessageEvent).data);
            if (payload.proposal) {
              setProposals((prev) => [payload.proposal, ...prev.filter((p) => p.id !== payload.proposal.id)]);
            }
          } catch {
            // Ignore parse errors
          }
        });

        evtSource.addEventListener("proposal_reviewed", (e) => {
          if (!active) return;
          try {
            const payload = JSON.parse((e as MessageEvent).data);
            if (payload.proposal) {
              setProposals((prev) => prev.map((p) => (p.id === payload.proposal.id ? payload.proposal : p)));
            }
          } catch {
            // Ignore parse errors
          }
        });

        evtSource.onerror = () => {
          if (active) setLiveStreamConnected(false);
        };
      } catch {
        // EventSource not supported in environment
      }
    }

    return () => {
      active = false;
      if (evtSource) {
        evtSource.close();
      }
    };
  }, []);

  const loadGovernanceData = async () => {
    setIsLoadingGovernance(true);
    try {
      const [propsData, auditData] = await Promise.all([getThreadProposals(), getThreadAuditLogs()]);
      setProposals(propsData);
      setAuditLogs(auditData.auditLogs);
      setAuditVerification(auditData.verification);
    } catch {
      // Graceful fallback
    } finally {
      setIsLoadingGovernance(false);
    }
  };

  useEffect(() => {
    void loadGovernanceData();
  }, []);

  useEffect(() => {
    let active = true;
    api
      .get("/threads/links", { params: { packageName, packageVersion: resolvedVersion } })
      .then((res) => {
        if (!active) return;
        const rawLinks = Array.isArray(res.data?.links) ? res.data.links : Array.isArray(res.data) ? res.data : [];
        if (rawLinks.length > 0) {
          setCustomTwins((prev) => {
            const existingIds = new Set(prev.map((t) => t.id));
            const merged = [...prev];
            for (const item of rawLinks) {
              const twin: DigitalThreadTwin | undefined =
                item?.link && item.link.source ? item.link : item?.source ? item : undefined;
              if (twin && !existingIds.has(twin.id)) {
                existingIds.add(twin.id);
                merged.push(twin);
              }
            }
            return merged;
          });
        }
      })
      .catch(() => {
        // Graceful fallback if empty or offline
      });
    return () => {
      active = false;
    };
  }, [packageName, resolvedVersion]);

  const handleCreateProposal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!proposalTargetTwin || !propTitle.trim()) return;

    setIsSubmittingProposal(true);
    try {
      const newProp = await createThreadProposal({
        threadId: proposalTargetTwin.id,
        title: propTitle.trim(),
        ...(propDesc.trim() ? { description: propDesc.trim() } : {}),
        safetyStandard: propSafetyStandard,
        diffSummary: {
          twinName: `${proposalTargetTwin.source.name} ↔ ${proposalTargetTwin.target.name}`,
          source: proposalTargetTwin.source,
          target: proposalTargetTwin.target,
          proposedValue: propValue,
          parity: proposalTargetTwin.parity,
        },
      });
      setProposals((prev) => [newProp, ...prev]);
      setIsProposeModalOpen(false);
      setProposalTargetTwin(null);
    } catch (err) {
      console.error("Failed to create proposal:", err);
    } finally {
      setIsSubmittingProposal(false);
    }
  };

  const handleReviewProposal = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!reviewDialogProposal) return;

    setIsSubmittingReview(true);
    try {
      const updated = await reviewThreadProposal(reviewDialogProposal.id, {
        status: reviewAction,
        ...(reviewComment.trim() ? { comment: reviewComment.trim() } : {}),
        safetyStandard:
          (reviewDialogProposal as { safety_standard?: string; safetyStandard?: string }).safety_standard ||
          (reviewDialogProposal as { safety_standard?: string; safetyStandard?: string }).safetyStandard ||
          propSafetyStandard ||
          "ISO-26262",
      });
      setProposals((prev) => prev.map((p) => (p.id === updated.id ? updated : p)));
      setReviewDialogProposal(null);
      setReviewComment("");
      void loadGovernanceData();
    } catch (err) {
      console.error("Failed to review proposal:", err);
    } finally {
      setIsSubmittingReview(false);
    }
  };

  // Synthesize digital thread links
  const synthesizedTwins = useMemo(() => {
    return extractDigitalThreadTwins(packageName, resolvedVersion, classes, rootClass, resolvedArtifactViewers);
  }, [packageName, resolvedVersion, classes, rootClass, resolvedArtifactViewers]);

  const twins = useMemo(() => {
    return [...customTwins, ...synthesizedTwins];
  }, [customTwins, synthesizedTwins]);

  // Filtered twins
  const filteredTwins = useMemo(() => {
    return twins.filter((twin) => {
      // Search query
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        const matchSource =
          twin.source.name.toLowerCase().includes(q) || (twin.source.variable || "").toLowerCase().includes(q);
        const matchTarget =
          twin.target.name.toLowerCase().includes(q) || (twin.target.attribute || "").toLowerCase().includes(q);
        const matchUnit =
          (twin.parity.sourceUnit || "").toLowerCase().includes(q) ||
          (twin.parity.targetUnit || "").toLowerCase().includes(q);
        if (!matchSource && !matchTarget && !matchUnit) return false;
      }

      // Domain filter
      if (domainFilter === "modelica-sysml") {
        if (!(
          (twin.source.domain === "modelica" && twin.target.domain === "sysml2") ||
          (twin.source.domain === "sysml2" && twin.target.domain === "modelica")
        )) {
          return false;
        }
      } else if (domainFilter === "modelica-cad") {
        if (!(
          (twin.source.domain === "modelica" && twin.target.domain === "cad") ||
          (twin.source.domain === "cad" && twin.target.domain === "modelica")
        )) {
          return false;
        }
      } else if (domainFilter === "sysml-cad") {
        if (!(
          (twin.source.domain === "sysml2" && twin.target.domain === "cad") ||
          (twin.source.domain === "cad" && twin.target.domain === "sysml2")
        )) {
          return false;
        }
      }

      // Parity filter
      if (parityFilter === "compatible" && twin.parity.status !== "compatible") return false;
      if (parityFilter === "incompatible" && twin.parity.status === "compatible") return false;

      return true;
    });
  }, [twins, searchQuery, domainFilter, parityFilter]);

  // Statistics
  const metrics = useMemo(() => computeDigitalThreadMetrics(twins), [twins]);
  const compatibleCount = metrics.compatible;

  const handleLaunchCad = (url: string, title: string) => {
    setActiveCadPreview({ url, title });
  };

  const handleJumpToClass = (className: string) => {
    if (onNavigateToClass) {
      onNavigateToClass(className);
    } else {
      navigate(`/packages/${packageName}/${resolvedVersion}/classes/${className}`);
    }
  };

  const handleJumpToArtifact = (artifactPath: string) => {
    if (onNavigateToArtifact) {
      onNavigateToArtifact(artifactPath);
    } else if (onNavigateToFile) {
      onNavigateToFile(artifactPath);
    }
  };

  return (
    <ExplorerContainer>
      {/* ── Summary Metrics Grid ── */}
      <DigitalThreadMetricsGrid metrics={metrics} />

      {/* ── Filter Controls & Search ── */}
      <DigitalThreadControlsBar
        domainFilter={domainFilter}
        onDomainFilterChange={setDomainFilter}
        twinsCount={twins.length}
        liveStreamConnected={liveStreamConnected}
        onOpenCreateModal={() => setIsCreateModalOpen(true)}
        onOpenGovernance={() => {
          setIsGovernanceOpen(true);
          void loadGovernanceData();
        }}
        openProposalsCount={proposals.filter((p) => p.status === "open").length}
        parityFilter={parityFilter}
        onParityFilterChange={setParityFilter}
        compatibleCount={compatibleCount}
        incompatibleCount={twins.length - compatibleCount}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
      />

      {/* ── Unified Twin Cards & Hypergraph View via DigitalThreadExplorerViewer ── */}
      <DigitalThreadExplorerViewer
        twins={filteredTwins}
        onJumpToClass={handleJumpToClass}
        onJumpToArtifact={handleJumpToArtifact}
        onLaunchCad={handleLaunchCad}
        onNodeSelected={(node) => {
          if (node.uri) {
            handleJumpToArtifact(node.uri);
          } else if (node.domain === "modelica") {
            handleJumpToClass(node.name);
          }
        }}
        onProposeResolution={(targetTwin) => {
          const parityExtra = targetTwin.parity as DigitalThreadTwin["parity"] & {
            deviationPercent?: number | undefined;
            sourceValue?: string | number | undefined;
          };
          setProposalTargetTwin(targetTwin);
          setPropTitle(`Reconcile ${targetTwin.source.name} ↔ ${targetTwin.target.name}`);
          setPropDesc(
            `Proposal to reconcile parameters between ${targetTwin.source.domain} and ${targetTwin.target.domain}. Current deviation: ${parityExtra.deviationPercent ?? 0}%.`,
          );
          setPropValue(String(parityExtra.sourceValue ?? ""));
          setIsProposeModalOpen(true);
        }}
      />

      {/* ── Cross-Language Correspondence & E/E Diagnostics (EE001–EE007) ── */}
      <div
        style={{
          marginTop: 16,
          padding: 12,
          borderRadius: 6,
          border: "1px solid var(--borderColor-default, #30363d)",
          background: "var(--bgColor-muted, rgba(110, 118, 129, 0.06))",
        }}
      >
        <div
          style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 8 }}
        >
          <strong style={{ fontSize: 13 }}>Cross-Language Correspondence &amp; E/E Diagnostics (EE001–EE007)</strong>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <input
              type="text"
              value={corrQuery}
              onChange={(e) => setCorrQuery(e.target.value)}
              placeholder="Signal / connector (e.g. BMS_CellTemp)"
              style={{
                padding: "4px 8px",
                fontSize: 12,
                borderRadius: 4,
                border: "1px solid var(--ms-border, var(--borderColor-default))",
              }}
            />
            <button
              type="button"
              onClick={() => void handleEvaluateCorrespondence()}
              disabled={corrLoading}
              style={{ padding: "4px 10px", fontSize: 12, borderRadius: 4, cursor: "pointer" }}
            >
              {corrLoading ? "Evaluating..." : "Evaluate / Trace"}
            </button>
          </div>
        </div>
        {corrError && <div style={{ color: "var(--ms-danger, var(--fgColor-danger))", fontSize: 12 }}>{corrError}</div>}
        {corrResult?.report && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 12 }}>
            <div>
              Axioms: <strong>{corrResult.report.axiomsCount ?? 0}</strong> · TGG Slots:{" "}
              <strong>{corrResult.report.tggSlotsCount ?? 0}</strong> · Errors:{" "}
              <strong>{corrResult.report.errorCount ?? 0}</strong> · Warnings:{" "}
              <strong>{corrResult.report.warningCount ?? 0}</strong>
            </div>
            {(corrResult.report.diagnostics ?? []).map((d, idx) => (
              <div key={`${d.code}-${idx}`} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                <span>
                  <code>
                    [{d.code}/{d.severity.toUpperCase()}]
                  </code>{" "}
                  {d.message}
                </span>
                {d.filePath && onNavigateToFile && (
                  <button
                    type="button"
                    onClick={() => onNavigateToFile(d.filePath!)}
                    style={{ fontSize: 11, cursor: "pointer" }}
                  >
                    {d.filePath}:{d.line ?? 1}
                  </button>
                )}
              </div>
            ))}
            {(corrResult.chains ?? []).map((ch, idx) => (
              <div key={idx} style={{ fontSize: 11 }}>
                <strong>Chain [{ch.languages.join(" -> ")}]:</strong>{" "}
                {ch.hops.map((h) => `[${h.language}] ${h.kind}:${h.name}`).join(" -> ")}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ── 3D CAD Preview Dialog ── */}
      {activeCadPreview && (
        <Dialog
          title={`3D CAD Model: ${activeCadPreview.title}`}
          onClose={() => setActiveCadPreview(null)}
          style={{ width: "90vw", maxWidth: 1000, height: "80vh", maxHeight: 720 }}
        >
          <div style={{ width: "100%", height: "calc(100% - 20px)", minHeight: 480 }}>
            <CadStepViewer viewConfig={{ url: activeCadPreview.url }} isFullScreen={false} />
          </div>
        </Dialog>
      )}

      {/* ── Create Semantic Link Dialog ── */}
      <CreateSemanticLinkModal
        isOpen={isCreateModalOpen}
        onClose={() => setIsCreateModalOpen(false)}
        onSave={async (newTwin) => {
          try {
            const res = await api.post("/threads/links", {
              packageName,
              packageVersion: resolvedVersion,
              link: newTwin,
            });
            const savedTwin = res.data?.link || newTwin;
            setCustomTwins((prev) => [savedTwin, ...prev]);
          } catch {
            setCustomTwins((prev) => [newTwin, ...prev]);
          }
          setIsCreateModalOpen(false);
        }}
        packageName={packageName}
        packageVersion={resolvedVersion}
        classes={classes}
        rootClass={rootClass}
        artifactViewers={resolvedArtifactViewers}
      />

      {/* ── Propose Digital Twin Resolution (Merge Request) Modal ── */}
      <ThreadProposalModal
        isOpen={isProposeModalOpen}
        onClose={() => {
          setIsProposeModalOpen(false);
          setProposalTargetTwin(null);
        }}
        twin={proposalTargetTwin}
        title={propTitle}
        onTitleChange={setPropTitle}
        description={propDesc}
        onDescriptionChange={setPropDesc}
        safetyStandard={propSafetyStandard}
        onSafetyStandardChange={setPropSafetyStandard}
        value={propValue}
        onValueChange={setPropValue}
        isSubmitting={isSubmittingProposal}
        onSubmit={handleCreateProposal}
      />

      {/* ── Governance & Regulatory Audit Trail Modal ── */}
      <ThreadGovernanceModal
        isOpen={isGovernanceOpen}
        onClose={() => setIsGovernanceOpen(false)}
        governanceTab={governanceTab}
        onTabChange={setGovernanceTab}
        proposals={proposals}
        auditLogs={auditLogs}
        auditVerification={auditVerification}
        isLoadingGovernance={isLoadingGovernance}
        onRefresh={loadGovernanceData}
        onOpenReview={(prop, action, comment) => {
          setReviewDialogProposal(prop);
          setReviewAction(action);
          setReviewComment(comment);
        }}
      />

      {/* ── Review Comment Dialog ── */}
      <ThreadReviewModal
        proposal={reviewDialogProposal}
        action={reviewAction}
        comment={reviewComment}
        onCommentChange={setReviewComment}
        onClose={() => setReviewDialogProposal(null)}
        isSubmitting={isSubmittingReview}
        onSubmit={handleReviewProposal}
      />
    </ExplorerContainer>
  );
};

export default DigitalThreadExplorer;
