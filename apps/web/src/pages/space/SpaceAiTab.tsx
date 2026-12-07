// SPDX-License-Identifier: AGPL-3.0-or-later

import Spinner from "@modelscript/editor/internal/Spinner";
import {
  AlertIcon,
  BeakerIcon,
  CheckCircleIcon,
  CpuIcon,
  DatabaseIcon,
  IssueOpenedIcon,
  PlayIcon,
  RocketIcon,
  ShieldCheckIcon,
  SyncIcon,
  TerminalIcon,
} from "@primer/octicons-react";
import { Button, Heading, Label, Text } from "@primer/react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import styled from "styled-components";
import { api } from "../../api/client.js";
import type { SpaceIssueRecord, SpaceRecord } from "../../api/spaces.js";
import { useToast } from "../../components/ToastContext.js";
import { getApiErrorMessage } from "../../util/error.js";

export type SpaceAiTabSpace =
  | SpaceRecord
  | {
      id: string;
      namespace?: string;
      owner_namespace?: string;
      slug: string;
      name: string;
      preset?: string;
      domain_preset?: string;
      default_branch?: string;
    };

export interface SpaceAiTabProps {
  space: SpaceAiTabSpace;
  viewerState: { canWrite: boolean; canAdmin: boolean; role?: string | null };
  onOpenIssuesTab: () => void;
}

interface DatasetShardSummary {
  shardId: string;
  sha256?: string;
  recipeName: string;
  recipeVersion: string;
  datasetKind: string;
  dialect: string;
  mMin: number;
  mMax: number;
  exampleCount: number;
  byteSize: number;
  verifierEngine?: string;
  formalGateStatus?: string;
  provenance?: Record<string, unknown>;
  createdAt?: string;
}

interface OverlayPatchSummary {
  id: string;
  recipeName: string;
  exampleId: string;
  action: string;
  reason?: string;
  verifierEngine?: string;
  formalGateStatus?: string;
  createdAt?: string;
}

interface SpaceRlvrEnvSummary {
  envId: string;
  name: string;
  slug?: string;
  org?: string;
  version?: string;
  modality: string;
  ciBadge?: string;
  passed?: boolean;
  p50Ms?: number;
  isolationTier?: "worker_thread" | "wasi_fuel" | "container_gvisor" | string;
  sandbox?: {
    isolationTier?: string;
    tier?: string;
    timeoutMs?: number;
    memoryLimitMiB?: number;
    fuelBudget?: number;
  };
}

interface SpaceRlvrEvalJobSummary {
  jobId: string;
  envId: string;
  modelId: string;
  seed: number;
  turns: number;
  status: "queued" | "running" | "completed" | "failed" | string;
  createdAtMs?: number;
  result?: {
    passed?: boolean;
    hardPass?: boolean;
    reward?: number;
  };
  error?: string;
}

interface SpaceTrainingRunSummary {
  id: number;
  runUid: string;
  spaceId?: string | null;
  recipeName: string;
  recipeVersion: string;
  modelName: string | null;
  backend: "webgpu" | "pytorch" | "slurm" | string;
  status: "queued" | "running" | "paused" | "completed" | "failed" | "cancelled" | string;
  slurmJobId?: string | null;
  evalReport?: {
    promoted?: boolean;
    formalGatePassRate?: number;
    nonTrivialPassRate?: number;
  } | null;
  createdAt?: string;
}

interface SpaceModelRegistrySummary {
  id: number;
  name: string;
  version: string;
  kind: "model-core" | "lora-adapter" | "projection-head" | string;
  spaceId?: string | null;
  promotionStage: "draft" | "staging" | "production" | "deprecated" | string;
  parameterScale: string | null;
  weightBytes?: number;
  ed25519Proof?: unknown | null;
  updatedAt?: string;
}

interface SpaceRlhfChallengeSummary {
  id: number;
  spaceId?: string | null;
  challengeType: string;
  dialect: string;
  title: string;
  status: string;
  consensusStatus: string;
  priorityScore: number;
  annotationCount: number;
  candidates?: Array<{ id: number; label: string; mInit: number }>;
  createdAt?: string;
}

type IssueWithProvenance = SpaceIssueRecord & {
  sourceType?: string | null;
  source_type?: string | null;
  sourceRefId?: string | null;
  source_ref_id?: string | null;
  sourceUrl?: string | null;
  source_url?: string | null;
  sourceExcerpt?: string | null;
  source_excerpt?: string | null;
};

const PROVENANCE_CHANNELS = [
  { key: "wiki", label: "Wiki" },
  { key: "transclusion", label: "Transclusion" },
  { key: "post", label: "Post" },
  { key: "chat", label: "Chat" },
  { key: "rlvr_failure", label: "RLVR Failure" },
] as const;

const AiTabContainer = styled.div`
  padding: 24px 32px 48px;
  width: 100%;
  max-width: 1380px;
  margin: 0 auto;
  box-sizing: border-box;
  display: flex;
  flex-direction: column;
  gap: 20px;

  @media (max-width: 768px) {
    padding: 16px 16px 36px;
  }
`;

const AiPanelCard = styled.section`
  border-radius: 6px;
  border: 1px solid var(--color-border-default, var(--color-border));
  background: var(--color-canvas-default, var(--color-bg-primary));
  overflow: hidden;
  display: flex;
  flex-direction: column;
`;

const AiPanelHeader = styled.div`
  padding: 14px 18px;
  background: var(--color-canvas-subtle, var(--ms-surface-hover));
  border-bottom: 1px solid var(--color-border-default, var(--color-border));
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
`;

const AiPanelBody = styled.div`
  padding: 18px;
  display: flex;
  flex-direction: column;
  gap: 16px;
`;

const StatGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
  gap: 12px;
`;

const StatTile = styled.div`
  padding: 12px 14px;
  border-radius: 6px;
  border: 1px solid var(--color-border-default, var(--color-border));
  background: var(--color-canvas-subtle, var(--ms-surface-hover));
  display: flex;
  flex-direction: column;
  gap: 4px;
`;

const DataTableWrap = styled.div`
  width: 100%;
  overflow-x: auto;
  border: 1px solid var(--color-border-default, var(--color-border));
  border-radius: 6px;
`;

const DataTable = styled.table`
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;

  th,
  td {
    padding: 9px 12px;
    text-align: left;
    border-bottom: 1px solid var(--color-border-default, var(--color-border));
    vertical-align: middle;
  }

  th {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.04em;
    color: var(--color-fg-muted, var(--color-text-muted));
    background: var(--color-canvas-subtle, var(--ms-surface-hover));
    white-space: nowrap;
  }

  tbody tr:last-child td {
    border-bottom: none;
  }
`;

const MonoSpan = styled.span`
  font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace);
  font-size: 12px;
`;

const EmptyBox = styled.div`
  padding: 24px 18px;
  border-radius: 6px;
  border: 1px dashed var(--color-border-default, var(--color-border));
  background: var(--color-canvas-subtle, var(--ms-surface-hover));
  text-align: center;
  color: var(--color-fg-muted, var(--color-text-muted));
  font-size: 13px;
`;

const ErrorBanner = styled.div`
  padding: 12px 14px;
  border-radius: 6px;
  border: 1px solid var(--color-danger-muted, rgba(207, 34, 46, 0.35));
  background: var(--color-danger-subtle, rgba(207, 34, 46, 0.08));
  color: var(--color-danger-fg, #cf222e);
  font-size: 13px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
`;

function formatByteSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

function shortHash(hash: string | undefined): string {
  if (!hash) return "—";
  const clean = hash.replace(/^sha256:/i, "");
  return clean.length > 14 ? `${clean.slice(0, 8)}…${clean.slice(-6)}` : clean;
}

function resolveIsolationTier(env: SpaceRlvrEnvSummary): "worker_thread" | "wasi_fuel" | "container_gvisor" | string {
  const raw = env.isolationTier || env.sandbox?.isolationTier || env.sandbox?.tier;
  if (raw === "worker_thread" || raw === "wasi_fuel" || raw === "container_gvisor") {
    return raw;
  }
  if (typeof raw === "string" && raw.trim()) return raw.trim();
  return env.sandbox?.fuelBudget ? "wasi_fuel" : "worker_thread";
}

function isolationTierVariant(tier: string): "accent" | "success" | "attention" | "secondary" {
  switch (tier) {
    case "container_gvisor":
      return "attention";
    case "wasi_fuel":
      return "accent";
    case "worker_thread":
      return "success";
    default:
      return "secondary";
  }
}

function jobStatusVariant(status: string): "accent" | "success" | "danger" | "secondary" {
  switch (status) {
    case "completed":
    case "production":
    case "consensus_reached":
    case "adjudicated":
      return "success";
    case "failed":
    case "cancelled":
    case "deprecated":
      return "danger";
    case "running":
    case "staging":
    case "needs_adjudication":
      return "accent";
    default:
      return "secondary";
  }
}

function isAxiosNotFound(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "response" in err &&
    (err as { response?: { status?: number } }).response?.status === 404
  );
}

export function SpaceAiTab({ space, viewerState, onOpenIssuesTab }: SpaceAiTabProps): React.ReactElement {
  const toast = useToast();
  const spaceNamespace = (
    ("owner_namespace" in space ? space.owner_namespace : undefined) ??
    ("namespace" in space ? space.namespace : undefined) ??
    ""
  ).replace(/^@/, "");
  const spacePreset =
    ("domain_preset" in space ? space.domain_preset : undefined) ??
    ("preset" in space ? space.preset : undefined) ??
    "engineering";

  // 1. Datasets & Overlay Patches state
  const [datasetsLoading, setDatasetsLoading] = useState(true);
  const [datasetsError, setDatasetsError] = useState<string | null>(null);
  const [shards, setShards] = useState<DatasetShardSummary[]>([]);
  const [overlays, setOverlays] = useState<OverlayPatchSummary[]>([]);
  const [compilingDataset, setCompilingDataset] = useState(false);

  // 2. RLVR Tasks & Rollouts state
  const [rlvrLoading, setRlvrLoading] = useState(true);
  const [rlvrError, setRlvrError] = useState<string | null>(null);
  const [rlvrEnvs, setRlvrEnvs] = useState<SpaceRlvrEnvSummary[]>([]);
  const [evalJobs, setEvalJobs] = useState<SpaceRlvrEvalJobSummary[]>([]);
  const [triggeringJobEnvId, setTriggeringJobEnvId] = useState<string | null>(null);

  // 3. Feedback Triage state
  const [triageLoading, setTriageLoading] = useState(true);
  const [triageError, setTriageError] = useState<string | null>(null);
  const [spaceIssues, setSpaceIssues] = useState<IssueWithProvenance[]>([]);

  // 4. Training Runs, Models & RLHF state
  const [trainingLoading, setTrainingLoading] = useState(true);
  const [trainingError, setTrainingError] = useState<string | null>(null);
  const [trainingRuns, setTrainingRuns] = useState<SpaceTrainingRunSummary[]>([]);
  const [registeredModels, setRegisteredModels] = useState<SpaceModelRegistrySummary[]>([]);
  const [rlhfChallenges, setRlhfChallenges] = useState<SpaceRlhfChallengeSummary[]>([]);

  const loadDatasetsAndOverlays = useCallback(async () => {
    setDatasetsLoading(true);
    setDatasetsError(null);
    try {
      const fetchDatasets = async (): Promise<DatasetShardSummary[]> => {
        try {
          const res = await api.get<{ shards?: DatasetShardSummary[]; datasets?: DatasetShardSummary[] }>(
            `/memory/datasets?spaceId=${encodeURIComponent(space.id)}`,
          );
          return res.data.shards ?? res.data.datasets ?? [];
        } catch (err) {
          if (isAxiosNotFound(err)) {
            const fallback = await api.get<{ shards?: DatasetShardSummary[] }>(
              `/memory/datasets/shards?spaceId=${encodeURIComponent(space.id)}`,
            );
            return fallback.data.shards ?? [];
          }
          throw err;
        }
      };

      const fetchOverlays = async (): Promise<OverlayPatchSummary[]> => {
        try {
          const res = await api.get<{ overlays?: OverlayPatchSummary[]; patches?: OverlayPatchSummary[] }>(
            `/recipes/overlays?spaceId=${encodeURIComponent(space.id)}`,
          );
          return res.data.overlays ?? res.data.patches ?? [];
        } catch (err) {
          if (isAxiosNotFound(err)) {
            const fallback = await api.get<{ patches?: OverlayPatchSummary[] }>(
              `/recipes/patches?spaceId=${encodeURIComponent(space.id)}`,
            );
            return fallback.data.patches ?? [];
          }
          throw err;
        }
      };

      const [loadedShards, loadedOverlays] = await Promise.all([fetchDatasets(), fetchOverlays()]);
      setShards(Array.isArray(loadedShards) ? loadedShards : []);
      setOverlays(Array.isArray(loadedOverlays) ? loadedOverlays : []);
    } catch (err) {
      setDatasetsError(getApiErrorMessage(err, "Failed to load Space datasets and overlay patches."));
    } finally {
      setDatasetsLoading(false);
    }
  }, [space.id]);

  const loadRlvrState = useCallback(async () => {
    setRlvrLoading(true);
    setRlvrError(null);
    try {
      const [envsRes, jobsRes] = await Promise.all([
        api.get<{ environments?: SpaceRlvrEnvSummary[]; envs?: SpaceRlvrEnvSummary[] }>(
          `/rlvr/envs?spaceId=${encodeURIComponent(space.id)}`,
        ),
        api
          .get<{ jobs?: SpaceRlvrEvalJobSummary[] }>(`/rlvr/eval-jobs?spaceId=${encodeURIComponent(space.id)}`)
          .catch((err) => {
            // Unauthenticated viewers may receive 401 on eval-jobs while still viewing public RLVR envs
            if (
              typeof err === "object" &&
              err !== null &&
              "response" in err &&
              (err as { response?: { status?: number } }).response?.status === 401
            ) {
              return { data: { jobs: [] } };
            }
            throw err;
          }),
      ]);
      const loadedEnvs = envsRes.data.environments ?? envsRes.data.envs ?? [];
      const loadedJobs = jobsRes.data.jobs ?? [];
      setRlvrEnvs(Array.isArray(loadedEnvs) ? loadedEnvs : []);
      setEvalJobs(Array.isArray(loadedJobs) ? loadedJobs : []);
    } catch (err) {
      setRlvrError(getApiErrorMessage(err, "Failed to load Space RLVR environments and rollout jobs."));
    } finally {
      setRlvrLoading(false);
    }
  }, [space.id]);

  const loadTriageSummary = useCallback(async () => {
    if (!spaceNamespace || !space.slug) {
      setTriageLoading(false);
      return;
    }
    setTriageLoading(true);
    setTriageError(null);
    try {
      const res = await api.get<{ issues?: IssueWithProvenance[] }>(
        `/spaces/${encodeURIComponent(spaceNamespace)}/${encodeURIComponent(space.slug)}/issues`,
      );
      setSpaceIssues(Array.isArray(res.data.issues) ? res.data.issues : []);
    } catch (err) {
      setTriageError(getApiErrorMessage(err, "Failed to load Space feedback triage summary."));
    } finally {
      setTriageLoading(false);
    }
  }, [spaceNamespace, space.slug]);

  const loadTrainingModelsAndRlhf = useCallback(async () => {
    setTrainingLoading(true);
    setTrainingError(null);
    try {
      const encodedSpaceId = encodeURIComponent(space.id);
      const [runsRes, modelsRes, challengesRes] = await Promise.all([
        api.get<{ runs?: SpaceTrainingRunSummary[] }>(`/runs?spaceId=${encodedSpaceId}`),
        api.get<{ models?: SpaceModelRegistrySummary[] }>(`/models?spaceId=${encodedSpaceId}`),
        api.get<{ challenges?: SpaceRlhfChallengeSummary[] }>(`/rlhf/challenges?spaceId=${encodedSpaceId}`),
      ]);
      setTrainingRuns(Array.isArray(runsRes.data.runs) ? runsRes.data.runs : []);
      setRegisteredModels(Array.isArray(modelsRes.data.models) ? modelsRes.data.models : []);
      setRlhfChallenges(Array.isArray(challengesRes.data.challenges) ? challengesRes.data.challenges : []);
    } catch (err) {
      setTrainingError(getApiErrorMessage(err, "Failed to load Space training runs, models, and RLHF challenges."));
    } finally {
      setTrainingLoading(false);
    }
  }, [space.id]);

  useEffect(() => {
    void loadDatasetsAndOverlays();
    void loadRlvrState();
    void loadTriageSummary();
    void loadTrainingModelsAndRlhf();
  }, [loadDatasetsAndOverlays, loadRlvrState, loadTriageSummary, loadTrainingModelsAndRlhf]);

  const handleCompileSpaceDataset = async () => {
    if (!viewerState.canWrite || compilingDataset) return;
    setCompilingDataset(true);
    try {
      const recipeName = spaceNamespace ? `${spaceNamespace}/${space.slug}` : space.slug;
      await api.post("/memory/datasets/compile", {
        spaceId: space.id,
        recipeName,
        datasetKind: "dataset-pretrain",
        applyOverlayPatches: true,
        requireFormalPass: true,
      });
      toast.success(`Compiled dataset shards for ${space.name}`);
      await loadDatasetsAndOverlays();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to compile Space dataset"));
    } finally {
      setCompilingDataset(false);
    }
  };

  const handleTriggerRolloutJob = async (envId?: string) => {
    if (!viewerState.canWrite || triggeringJobEnvId) return;
    const targetEnvId = envId || rlvrEnvs[0]?.envId || `${spaceNamespace || "space"}/${space.slug}`;
    setTriggeringJobEnvId(targetEnvId);
    try {
      await api.post("/rlvr/eval-jobs", {
        spaceId: space.id,
        envId: targetEnvId,
        modelId: "space-rollout-runner",
        seed: 101,
        turns: 1,
      });
      toast.success(`Queued RLVR rollout job for ${targetEnvId}`);
      await loadRlvrState();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to trigger RLVR rollout job"));
    } finally {
      setTriggeringJobEnvId(null);
    }
  };

  const triageCounts = useMemo(() => {
    const counts: Record<string, { total: number; open: number }> = {};
    for (const ch of PROVENANCE_CHANNELS) {
      counts[ch.key] = { total: 0, open: 0 };
    }
    for (const issue of spaceIssues) {
      const sourceType = (issue.sourceType ?? issue.source_type ?? "manual").toLowerCase();
      if (counts[sourceType]) {
        counts[sourceType]!.total += 1;
        if (issue.status === "open") {
          counts[sourceType]!.open += 1;
        }
      }
    }
    return counts;
  }, [spaceIssues]);

  const linkedTriageIssues = useMemo(
    () =>
      spaceIssues.filter((issue) => {
        const st = (issue.sourceType ?? issue.source_type ?? "manual").toLowerCase();
        return st !== "manual";
      }),
    [spaceIssues],
  );

  return (
    <AiTabContainer data-testid="space-ai-tab">
      {/* Header Summary */}
      <div
        style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 12 }}
      >
        <div>
          <Heading as="h2" sx={{ fontSize: 20, margin: 0 }}>
            AI Corpus, RLVR Sandbox &amp; Feedback Triage
          </Heading>
          <Text sx={{ fontSize: 13, color: "fg.muted" }}>
            Compiled pre-training/SFT shards, formal gate telemetry, sandbox rollouts, and provenance-linked feedback
            for{" "}
            <strong>
              @{spaceNamespace}/{space.slug}
            </strong>{" "}
            ({spacePreset}).
          </Text>
        </div>
        <Button
          size="small"
          leadingVisual={SyncIcon}
          onClick={() => {
            void loadDatasetsAndOverlays();
            void loadRlvrState();
            void loadTriageSummary();
            void loadTrainingModelsAndRlhf();
          }}
        >
          Refresh Telemetry
        </Button>
      </div>

      {/* ── Panel 1: Pre-Training & SFT Datasets ── */}
      <AiPanelCard data-testid="space-ai-datasets-panel">
        <AiPanelHeader>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <DatabaseIcon size={16} />
            <Heading as="h3" sx={{ fontSize: 15, margin: 0 }}>
              Pre-Training &amp; SFT Datasets
            </Heading>
            <Label variant="secondary">{shards.length} shards</Label>
            <Label variant="accent">{overlays.length} overlays</Label>
          </div>

          {viewerState.canWrite && (
            <Button
              variant="primary"
              size="small"
              leadingVisual={CpuIcon}
              disabled={compilingDataset}
              onClick={handleCompileSpaceDataset}
            >
              {compilingDataset ? "Compiling Dataset..." : "Compile Space Dataset"}
            </Button>
          )}
        </AiPanelHeader>

        <AiPanelBody>
          {datasetsError && (
            <ErrorBanner role="alert">
              <span>
                <AlertIcon size={14} /> {datasetsError}
              </span>
              <Button size="small" onClick={() => void loadDatasetsAndOverlays()}>
                Retry
              </Button>
            </ErrorBanner>
          )}

          {datasetsLoading ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "16px 0" }}>
              <Spinner size="medium" />
              <Text sx={{ fontSize: 13, color: "fg.muted" }}>Loading Space dataset shards and overlay patches...</Text>
            </div>
          ) : (
            <>
              {shards.length === 0 ? (
                <EmptyBox>
                  No compiled pre-training or SFT dataset shards registered for this Space yet.
                  {viewerState.canWrite ? ' Use "Compile Space Dataset" to build deterministic m_init shards.' : ""}
                </EmptyBox>
              ) : (
                <DataTableWrap>
                  <DataTable>
                    <thead>
                      <tr>
                        <th>Recipe / Kind</th>
                        <th>Dialect</th>
                        <th>SHA-256 Hash</th>
                        <th>m_init Bucket</th>
                        <th>Examples / Size</th>
                        <th>Formal Gate Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shards.map((shard) => {
                        const sha =
                          shard.sha256 ??
                          (typeof shard.provenance?.["sha256"] === "string"
                            ? (shard.provenance["sha256"] as string)
                            : shard.shardId);
                        const verifier =
                          shard.verifierEngine ??
                          (typeof shard.provenance?.["verifierEngine"] === "string"
                            ? (shard.provenance["verifierEngine"] as string)
                            : (shard.formalGateStatus ?? "WASM Formal Gate"));
                        return (
                          <tr key={shard.shardId}>
                            <td>
                              <div style={{ fontWeight: 600 }}>
                                {shard.recipeName}@{shard.recipeVersion}
                              </div>
                              <Label variant="secondary" size="small">
                                {shard.datasetKind}
                              </Label>
                            </td>
                            <td>
                              <Label variant="accent" size="small">
                                {shard.dialect}
                              </Label>
                            </td>
                            <td>
                              <MonoSpan title={sha}>{shortHash(sha)}</MonoSpan>
                            </td>
                            <td>
                              <MonoSpan>
                                [{shard.mMin}, {shard.mMax}]
                              </MonoSpan>
                            </td>
                            <td>
                              {shard.exampleCount.toLocaleString()} · {formatByteSize(shard.byteSize)}
                            </td>
                            <td>
                              <Label variant="success" size="small">
                                <ShieldCheckIcon size={12} /> {verifier}
                              </Label>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </DataTable>
                </DataTableWrap>
              )}

              {/* Overlay Patches */}
              <div>
                <Heading as="h4" sx={{ fontSize: 13.5, margin: "0 0 8px" }}>
                  Overlay Patches ({overlays.length})
                </Heading>
                {overlays.length === 0 ? (
                  <EmptyBox>No immutable dataset overlay patches attached to this Space.</EmptyBox>
                ) : (
                  <DataTableWrap>
                    <DataTable>
                      <thead>
                        <tr>
                          <th>Action</th>
                          <th>Example / Target</th>
                          <th>Recipe</th>
                          <th>Reason</th>
                          <th>Formal Gate</th>
                        </tr>
                      </thead>
                      <tbody>
                        {overlays.map((patch) => (
                          <tr key={patch.id}>
                            <td>
                              <Label variant={patch.action === "quarantine" ? "danger" : "attention"} size="small">
                                {patch.action}
                              </Label>
                            </td>
                            <td>
                              <MonoSpan>{patch.exampleId}</MonoSpan>
                            </td>
                            <td>{patch.recipeName}</td>
                            <td>{patch.reason || "—"}</td>
                            <td>
                              <Label variant="secondary" size="small">
                                {patch.verifierEngine || patch.formalGateStatus || "verified"}
                              </Label>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </DataTable>
                  </DataTableWrap>
                )}
              </div>
            </>
          )}
        </AiPanelBody>
      </AiPanelCard>

      {/* ── Panel 2: RLVR Tasks & Sandbox Rollouts ── */}
      <AiPanelCard data-testid="space-ai-rlvr-panel">
        <AiPanelHeader>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <BeakerIcon size={16} />
            <Heading as="h3" sx={{ fontSize: 15, margin: 0 }}>
              RLVR Tasks &amp; Sandbox Rollouts
            </Heading>
            <Label variant="secondary">{rlvrEnvs.length} envs</Label>
            <Label variant="accent">{evalJobs.length} rollouts</Label>
          </div>

          {viewerState.canWrite && (
            <Button
              variant="primary"
              size="small"
              leadingVisual={PlayIcon}
              disabled={triggeringJobEnvId !== null}
              onClick={() => void handleTriggerRolloutJob()}
            >
              {triggeringJobEnvId ? "Queuing Rollout..." : "Trigger Rollout Job"}
            </Button>
          )}
        </AiPanelHeader>

        <AiPanelBody>
          {rlvrError && (
            <ErrorBanner role="alert">
              <span>
                <AlertIcon size={14} /> {rlvrError}
              </span>
              <Button size="small" onClick={() => void loadRlvrState()}>
                Retry
              </Button>
            </ErrorBanner>
          )}

          {rlvrLoading ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "16px 0" }}>
              <Spinner size="medium" />
              <Text sx={{ fontSize: 13, color: "fg.muted" }}>Loading Space RLVR tasks and rollout jobs...</Text>
            </div>
          ) : (
            <>
              {rlvrEnvs.length === 0 ? (
                <EmptyBox>No RLVR environments or verifiable tasks registered for this Space yet.</EmptyBox>
              ) : (
                <DataTableWrap>
                  <DataTable>
                    <thead>
                      <tr>
                        <th>Environment / Task</th>
                        <th>Modality</th>
                        <th>Isolation Tier</th>
                        <th>CI Gate</th>
                        {viewerState.canWrite && <th>Action</th>}
                      </tr>
                    </thead>
                    <tbody>
                      {rlvrEnvs.map((env) => {
                        const tier = resolveIsolationTier(env);
                        return (
                          <tr key={env.envId}>
                            <td>
                              <div style={{ fontWeight: 600 }}>{env.name || env.envId}</div>
                              <MonoSpan style={{ color: "var(--color-fg-muted)" }}>{env.envId}</MonoSpan>
                            </td>
                            <td>{env.modality}</td>
                            <td>
                              <Label variant={isolationTierVariant(tier)} size="small">
                                <TerminalIcon size={11} /> {tier}
                              </Label>
                            </td>
                            <td>
                              <Label variant={env.passed === false ? "danger" : "success"} size="small">
                                {env.ciBadge || (env.passed === false ? "failing" : "verified")}
                              </Label>
                            </td>
                            {viewerState.canWrite && (
                              <td>
                                <Button
                                  size="small"
                                  leadingVisual={PlayIcon}
                                  disabled={triggeringJobEnvId !== null}
                                  onClick={() => void handleTriggerRolloutJob(env.envId)}
                                >
                                  Run Rollout
                                </Button>
                              </td>
                            )}
                          </tr>
                        );
                      })}
                    </tbody>
                  </DataTable>
                </DataTableWrap>
              )}

              <div>
                <Heading as="h4" sx={{ fontSize: 13.5, margin: "0 0 8px" }}>
                  Recent Sandbox Rollout Jobs ({evalJobs.length})
                </Heading>
                {evalJobs.length === 0 ? (
                  <EmptyBox>No RLVR rollout jobs executed for this Space yet.</EmptyBox>
                ) : (
                  <DataTableWrap>
                    <DataTable>
                      <thead>
                        <tr>
                          <th>Job ID</th>
                          <th>Environment</th>
                          <th>Model</th>
                          <th>Status</th>
                          <th>Reward / Hard Pass</th>
                        </tr>
                      </thead>
                      <tbody>
                        {evalJobs.map((job) => (
                          <tr key={job.jobId}>
                            <td>
                              <MonoSpan>{job.jobId}</MonoSpan>
                            </td>
                            <td>
                              <MonoSpan>{job.envId}</MonoSpan>
                            </td>
                            <td>{job.modelId}</td>
                            <td>
                              <Label variant={jobStatusVariant(job.status)} size="small">
                                {job.status}
                              </Label>
                            </td>
                            <td>
                              {job.result ? (
                                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                  <MonoSpan>
                                    {typeof job.result.reward === "number" ? job.result.reward.toFixed(3) : "—"}
                                  </MonoSpan>
                                  <Label variant={job.result.hardPass ? "success" : "danger"} size="small">
                                    {job.result.hardPass ? "Hard Pass" : "Failed Gate"}
                                  </Label>
                                </span>
                              ) : (
                                <span>{job.error || "Pending"}</span>
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </DataTable>
                  </DataTableWrap>
                )}
              </div>
            </>
          )}
        </AiPanelBody>
      </AiPanelCard>

      {/* ── Panel 3: Feedback Triage Summary ── */}
      <AiPanelCard data-testid="space-ai-triage-panel">
        <AiPanelHeader>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <IssueOpenedIcon size={16} />
            <Heading as="h3" sx={{ fontSize: 15, margin: 0 }}>
              Feedback Triage Summary
            </Heading>
            <Label variant="secondary">{linkedTriageIssues.length} provenance-linked</Label>
          </div>

          <Button size="small" leadingVisual={CheckCircleIcon} onClick={onOpenIssuesTab}>
            Open Issues &amp; Triage
          </Button>
        </AiPanelHeader>

        <AiPanelBody>
          {triageError && (
            <ErrorBanner role="alert">
              <span>
                <AlertIcon size={14} /> {triageError}
              </span>
              <Button size="small" onClick={() => void loadTriageSummary()}>
                Retry
              </Button>
            </ErrorBanner>
          )}

          {triageLoading ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "12px 0" }}>
              <Spinner size="medium" />
              <Text sx={{ fontSize: 13, color: "fg.muted" }}>Summarizing feedback provenance channels...</Text>
            </div>
          ) : (
            <>
              <StatGrid>
                {PROVENANCE_CHANNELS.map((ch) => {
                  const stat = triageCounts[ch.key] ?? { total: 0, open: 0 };
                  return (
                    <StatTile key={ch.key}>
                      <Text sx={{ fontSize: 11.5, fontWeight: 600, color: "fg.muted", textTransform: "uppercase" }}>
                        {ch.label}
                      </Text>
                      <div style={{ display: "flex", alignItems: "baseline", gap: 8 }}>
                        <span style={{ fontSize: 20, fontWeight: 700 }}>{stat.open}</span>
                        <Text sx={{ fontSize: 12, color: "fg.muted" }}>open / {stat.total} total</Text>
                      </div>
                    </StatTile>
                  );
                })}
              </StatGrid>

              {linkedTriageIssues.length === 0 ? (
                <EmptyBox>No issues escalated from Wiki, Transclusion, Post, Chat, or RLVR Failures yet.</EmptyBox>
              ) : (
                <DataTableWrap>
                  <DataTable>
                    <thead>
                      <tr>
                        <th>Issue</th>
                        <th>Source</th>
                        <th>Severity</th>
                        <th>Status</th>
                      </tr>
                    </thead>
                    <tbody>
                      {linkedTriageIssues.slice(0, 6).map((issue) => {
                        const sourceType = (issue.sourceType ?? issue.source_type ?? "manual").toLowerCase();
                        return (
                          <tr key={issue.id}>
                            <td>
                              <strong>#{issue.issue_number}</strong> {issue.title}
                            </td>
                            <td>
                              <Label variant="accent" size="small">
                                {sourceType}
                              </Label>
                            </td>
                            <td>{issue.severity}</td>
                            <td>
                              <Label variant={issue.status === "open" ? "success" : "secondary"} size="small">
                                {issue.status}
                              </Label>
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </DataTable>
                </DataTableWrap>
              )}
            </>
          )}
        </AiPanelBody>
      </AiPanelCard>

      {/* ── Panel 4: Training Runs, Models & RLHF ── */}
      <AiPanelCard data-testid="space-ai-training-models-rlhf-panel">
        <AiPanelHeader>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <RocketIcon size={16} />
            <Heading as="h3" sx={{ fontSize: 15, margin: 0 }}>
              Training Runs, Models &amp; RLHF
            </Heading>
            <Label variant="secondary">{trainingRuns.length} runs</Label>
            <Label variant="accent">{registeredModels.length} models</Label>
            <Label variant="secondary">{rlhfChallenges.length} challenges</Label>
          </div>
        </AiPanelHeader>

        <AiPanelBody>
          {trainingError && (
            <ErrorBanner role="alert">
              <span>
                <AlertIcon size={14} /> {trainingError}
              </span>
              <Button size="small" onClick={() => void loadTrainingModelsAndRlhf()}>
                Retry
              </Button>
            </ErrorBanner>
          )}

          {trainingLoading ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "16px 0" }}>
              <Spinner size="medium" />
              <Text sx={{ fontSize: 13, color: "fg.muted" }}>
                Loading Space training runs, registered models, and RLHF challenges...
              </Text>
            </div>
          ) : (
            <>
              <div>
                <Heading as="h4" sx={{ fontSize: 13.5, margin: "0 0 8px" }}>
                  Training Runs ({trainingRuns.length})
                </Heading>
                {trainingRuns.length === 0 ? (
                  <EmptyBox>No training runs scoped to this Space yet.</EmptyBox>
                ) : (
                  <DataTableWrap>
                    <DataTable>
                      <thead>
                        <tr>
                          <th>Run / Recipe</th>
                          <th>Model</th>
                          <th>Backend</th>
                          <th>Status</th>
                          <th>Metrics / Eval</th>
                        </tr>
                      </thead>
                      <tbody>
                        {trainingRuns.map((run) => (
                          <tr key={run.runUid}>
                            <td>
                              <MonoSpan style={{ fontWeight: 600 }}>{run.runUid}</MonoSpan>
                              <div style={{ fontSize: 11.5, color: "var(--color-fg-muted)" }}>
                                {run.recipeName}@{run.recipeVersion}
                              </div>
                            </td>
                            <td>{run.modelName || "—"}</td>
                            <td>
                              <Label variant="accent" size="small">
                                {run.backend}
                              </Label>
                            </td>
                            <td>
                              <Label variant={jobStatusVariant(run.status)} size="small">
                                {run.status}
                              </Label>
                            </td>
                            <td>
                              {run.evalReport ? (
                                <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                                  <MonoSpan>
                                    {typeof run.evalReport.formalGatePassRate === "number"
                                      ? `${(run.evalReport.formalGatePassRate * 100).toFixed(1)}% gate pass`
                                      : "evaluated"}
                                  </MonoSpan>
                                  <Label variant={run.evalReport.promoted ? "success" : "secondary"} size="small">
                                    {run.evalReport.promoted ? "Promoted" : "Unpromoted"}
                                  </Label>
                                </span>
                              ) : run.slurmJobId ? (
                                <MonoSpan>Slurm #{run.slurmJobId}</MonoSpan>
                              ) : (
                                "—"
                              )}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </DataTable>
                  </DataTableWrap>
                )}
              </div>

              <div>
                <Heading as="h4" sx={{ fontSize: 13.5, margin: "0 0 8px" }}>
                  Registered Models ({registeredModels.length})
                </Heading>
                {registeredModels.length === 0 ? (
                  <EmptyBox>No model registry entries scoped to this Space yet.</EmptyBox>
                ) : (
                  <DataTableWrap>
                    <DataTable>
                      <thead>
                        <tr>
                          <th>Model / Version</th>
                          <th>Kind</th>
                          <th>Promotion Stage</th>
                          <th>Scale / Weights</th>
                          <th>Proof</th>
                        </tr>
                      </thead>
                      <tbody>
                        {registeredModels.map((model) => (
                          <tr key={`${model.name}@${model.version}`}>
                            <td>
                              <div style={{ fontWeight: 600 }}>{model.name}</div>
                              <MonoSpan style={{ color: "var(--color-fg-muted)" }}>v{model.version}</MonoSpan>
                            </td>
                            <td>
                              <Label variant="secondary" size="small">
                                {model.kind}
                              </Label>
                            </td>
                            <td>
                              <Label variant={jobStatusVariant(model.promotionStage)} size="small">
                                {model.promotionStage}
                              </Label>
                            </td>
                            <td>
                              {model.parameterScale || "—"}
                              {typeof model.weightBytes === "number" && model.weightBytes > 0
                                ? ` · ${formatByteSize(model.weightBytes)}`
                                : ""}
                            </td>
                            <td>
                              <Label variant={model.ed25519Proof ? "success" : "secondary"} size="small">
                                {model.ed25519Proof ? "Ed25519 Signed" : "Draft"}
                              </Label>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </DataTable>
                  </DataTableWrap>
                )}
              </div>

              <div>
                <Heading as="h4" sx={{ fontSize: 13.5, margin: "0 0 8px" }}>
                  RLHF Annotation Challenges ({rlhfChallenges.length})
                </Heading>
                {rlhfChallenges.length === 0 ? (
                  <EmptyBox>No RLHF annotation challenges scoped to this Space yet.</EmptyBox>
                ) : (
                  <DataTableWrap>
                    <DataTable>
                      <thead>
                        <tr>
                          <th>Challenge</th>
                          <th>Type / Dialect</th>
                          <th>Consensus</th>
                          <th>Annotations / Priority</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rlhfChallenges.map((ch) => (
                          <tr key={ch.id}>
                            <td>
                              <div style={{ fontWeight: 600 }}>
                                #{ch.id} {ch.title}
                              </div>
                              <MonoSpan style={{ color: "var(--color-fg-muted)" }}>
                                {ch.candidates?.length ?? 0} candidates
                              </MonoSpan>
                            </td>
                            <td>
                              <div style={{ display: "inline-flex", gap: 6, flexWrap: "wrap" }}>
                                <Label variant="secondary" size="small">
                                  {ch.challengeType}
                                </Label>
                                <Label variant="accent" size="small">
                                  {ch.dialect}
                                </Label>
                              </div>
                            </td>
                            <td>
                              <Label variant={jobStatusVariant(ch.consensusStatus)} size="small">
                                {ch.consensusStatus}
                              </Label>
                            </td>
                            <td>
                              {ch.annotationCount} votes · priority <MonoSpan>{ch.priorityScore.toFixed(2)}</MonoSpan>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </DataTable>
                  </DataTableWrap>
                )}
              </div>
            </>
          )}
        </AiPanelBody>
      </AiPanelCard>
    </AiTabContainer>
  );
}

export default SpaceAiTab;
