// SPDX-License-Identifier: AGPL-3.0-or-later

import Box from "@modelscript/editor/internal/Box";
import {
  BeakerIcon,
  CheckCircleFillIcon,
  CheckIcon,
  CopyIcon,
  CpuIcon,
  DownloadIcon,
  FileCodeIcon,
  GraphIcon,
  LinkExternalIcon,
  PlayIcon,
  PlusIcon,
  ServerIcon,
  StopIcon,
  SyncIcon,
  TrashIcon,
  UploadIcon,
  XCircleFillIcon,
} from "@primer/octicons-react";
import { Button, Flash, Heading, Text } from "@primer/react";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import styled from "styled-components";
import { getCsrfHeaders } from "../../api/client";
import { API_BASE_URL } from "../../config";
import { CategoryPill, StatCard, StyledInput, StyledSelect } from "./styles";

const API_BASE = API_BASE_URL.replace(/\/api\/v1\/?$/, "");

export type DomainSweepTier = "1A" | "1B" | "2A" | "2B" | "2C" | "3";
export type DoEStrategy = "lhs" | "sobol" | "grid" | "random";
export type PolyglotExecutionMode = "local" | "cluster-array";
export type ShardStatus = "pending" | "queued" | "running" | "completed" | "failed" | "cancelled";
export type SweepStatus = "queued" | "running" | "completed" | "partial_success" | "failed" | "cancelled";

export interface PolyglotSurrogateResult {
  success?: boolean | undefined;
  modelName?: string | undefined;
  packageName?: string | undefined;
  modelicaCode: string;
  metrics?:
    | {
        capturedEnergy?: number | undefined;
        numModes?: number | undefined;
        r2?: number | undefined;
        fieldRrmse?: number | undefined;
        maxPointwiseError?: number | undefined;
      }
    | undefined;
}

export interface SweepParameterSpec {
  name: string;
  min: number;
  max: number;
  nominal?: number | undefined;
  unit?: string | undefined;
  description?: string | undefined;
  distribution?: string | undefined;
}

export interface DomainSweepTemplate {
  id: string;
  domain: string;
  tier: DomainSweepTier;
  languages: string[];
  defaultStrategy: DoEStrategy;
  maxSamples: number;
  defaultShardSize: number;
  recommendedProfile: string;
  parameters: SweepParameterSpec[];
  metrics: string[];
  complianceStandards: string[];
  description: string;
}

export interface WorkspaceFileEntry {
  path: string;
  content: string;
}

export interface WorkspaceBundleMeta {
  bundleHash: string;
  fileCount: number;
  uncompressedBytes: number;
  compressedBytes: number;
  createdAt: string;
  files: string[];
}

export interface PolyglotSweepShardSummary {
  shardIndex: number;
  startSample: number;
  endSample: number;
  count: number;
  manifestPath?: string | undefined;
  status: ShardStatus;
  completedSamples?: number | undefined;
  failedSamples?: number | undefined;
  durationMs?: number | undefined;
  error?: string | undefined;
}

export interface PolyglotSweepState {
  sweepId: string;
  templateId: string;
  domain: string;
  tier: DomainSweepTier;
  languages: string[];
  title: string;
  status: SweepStatus;
  sampleCount: number;
  strategy: DoEStrategy;
  concurrency: number;
  recommendedProfile: string;
  workspaceBundleHash?: string | undefined;
  shardPlan: {
    totalShards: number;
    shardSize: number;
    arrayRange: string;
    arrayThrottle?: number | undefined;
  };
  shards: PolyglotSweepShardSummary[];
  createdAt: string;
  completedAt?: string | undefined;
}

export interface MetricSummary {
  min: number;
  max: number;
  mean: number;
  p95: number;
  violationCount: number;
}

export interface ReducedSweepSummary {
  sweepId: string;
  templateId: string;
  totalShards: number;
  completedShards: number;
  failedShards: number;
  totalSamples: number;
  completedSamples: number;
  passRate: number;
  aggregatedMetrics: Record<string, MetricSummary>;
  generatedAt: string;
}

const TIER_FILTERS: Array<{ id: "All" | DomainSweepTier; label: string }> = [
  { id: "All", label: "All" },
  { id: "1A", label: "1A" },
  { id: "1B", label: "1B" },
  { id: "2A", label: "2A" },
  { id: "2B", label: "2B" },
  { id: "2C", label: "2C" },
  { id: "3", label: "3" },
];

const STRATEGIES: Array<{ value: DoEStrategy; label: string }> = [
  { value: "lhs", label: "Latin Hypercube Sampling (lhs)" },
  { value: "sobol", label: "Sobol Quasi-Monte Carlo (sobol)" },
  { value: "grid", label: "Cartesian Grid (grid)" },
  { value: "random", label: "Uniform Random Monte Carlo (random)" },
];

const TERMINAL_SWEEP_STATUSES = new Set<SweepStatus>(["completed", "partial_success", "failed", "cancelled"]);

const SectionCard = styled.section`
  background: var(--ms-bg-elv, var(--color-bg-surface));
  border: 1px solid var(--ms-border, var(--color-border-default));
  border-radius: 14px;
  padding: 18px 20px;
  display: flex;
  flex-direction: column;
  gap: 14px;
`;

const TemplateGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(240px, 1fr));
  gap: 10px;
`;

const TemplateItemCard = styled.button<{ $selected: boolean }>`
  text-align: left;
  padding: 12px 14px;
  border-radius: 10px;
  border: 1.5px solid ${(props) => (props.$selected ? "var(--ms-brand, var(--color-accent-cyan))" : "var(--ms-border)")};
  background: ${(props) =>
    props.$selected ? "var(--ms-brand-soft, rgba(6, 182, 212, 0.1))" : "var(--ms-bg, var(--color-bg-primary))"};
  color: var(--ms-text-1, var(--color-text-primary));
  cursor: pointer;
  display: flex;
  flex-direction: column;
  gap: 6px;
  transition:
    border-color 0.15s ease,
    transform 0.12s ease;

  &:hover {
    border-color: var(--ms-brand, var(--color-accent-cyan));
    transform: translateY(-1px);
  }
`;

const BadgePill = styled.span<{ $tone?: "default" | "accent" | "success" | "warn" | "danger" }>`
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 8px;
  border-radius: 9999px;
  font-size: 11px;
  font-weight: 600;
  font-family: var(--ms-font-mono, monospace);
  border: 1px solid
    ${(props) =>
      props.$tone === "success"
        ? "var(--ms-status-pass-border, rgba(16, 185, 129, 0.4))"
        : props.$tone === "warn"
          ? "var(--ms-status-warn-border, rgba(245, 158, 11, 0.4))"
          : props.$tone === "danger"
            ? "var(--ms-status-fail-border, rgba(239, 68, 68, 0.4))"
            : props.$tone === "accent"
              ? "var(--color-accent-blue-border, rgba(6, 182, 212, 0.35))"
              : "var(--ms-border)"};
  background: ${(props) =>
    props.$tone === "success"
      ? "var(--ms-status-pass-bg, rgba(16, 185, 129, 0.12))"
      : props.$tone === "warn"
        ? "var(--ms-status-warn-bg, rgba(245, 158, 11, 0.12))"
        : props.$tone === "danger"
          ? "var(--ms-status-fail-bg, rgba(239, 68, 68, 0.12))"
          : props.$tone === "accent"
            ? "var(--ms-brand-soft, rgba(6, 182, 212, 0.12))"
            : "var(--ms-surface-hover, rgba(128, 128, 128, 0.1))"};
  color: ${(props) =>
    props.$tone === "success"
      ? "var(--ms-status-pass-fg, #10b981)"
      : props.$tone === "warn"
        ? "var(--ms-status-warn-fg, #f59e0b)"
        : props.$tone === "danger"
          ? "var(--ms-status-fail-fg, #ef4444)"
          : props.$tone === "accent"
            ? "var(--ms-brand, #06b6d4)"
            : "var(--ms-text-2)"};
`;

const FormGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
  gap: 12px;
`;

const ShardGrid = styled.div`
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(150px, 1fr));
  gap: 8px;
`;

const ShardTile = styled.div<{ $status: ShardStatus }>`
  padding: 9px 10px;
  border-radius: 8px;
  border: 1px solid
    ${(props) =>
      props.$status === "completed"
        ? "var(--ms-status-pass-border, rgba(16, 185, 129, 0.45))"
        : props.$status === "running"
          ? "var(--ms-brand, #06b6d4)"
          : props.$status === "failed"
            ? "var(--ms-status-fail-border, rgba(239, 68, 68, 0.45))"
            : props.$status === "cancelled"
              ? "var(--ms-status-warn-border, rgba(245, 158, 11, 0.45))"
              : "var(--ms-border)"};
  background: ${(props) =>
    props.$status === "completed"
      ? "var(--ms-status-pass-bg, rgba(16, 185, 129, 0.1))"
      : props.$status === "running"
        ? "var(--ms-brand-soft, rgba(6, 182, 212, 0.12))"
        : props.$status === "failed"
          ? "var(--ms-status-fail-bg, rgba(239, 68, 68, 0.1))"
          : props.$status === "cancelled"
            ? "var(--ms-status-warn-bg, rgba(245, 158, 11, 0.1))"
            : "var(--ms-bg)"};
  display: flex;
  flex-direction: column;
  gap: 4px;
`;

const StyledTextarea = styled.textarea`
  width: 100%;
  min-height: 150px;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--ms-border, var(--color-border-default));
  background: var(--ms-bg, var(--color-bg-primary));
  color: var(--ms-text-1, var(--color-text-primary));
  font-family: var(--ms-font-mono, monospace);
  font-size: 12px;
  line-height: 1.5;
  resize: vertical;
  box-sizing: border-box;
  outline: none;

  &:focus {
    border-color: var(--ms-focus-border, #52525b);
  }
`;

const DataTable = styled.table`
  width: 100%;
  border-collapse: collapse;
  font-size: 12px;

  th {
    text-align: left;
    padding: 7px 10px;
    border-bottom: 1px solid var(--ms-border);
    color: var(--ms-text-2);
    font-weight: 600;
  }

  td {
    padding: 6px 10px;
    border-bottom: 1px solid var(--ms-divider, var(--ms-border));
    color: var(--ms-text-1);
    font-family: var(--ms-font-mono, monospace);
  }
`;

async function readApiError(res: Response, fallback: string): Promise<string> {
  try {
    const body = (await res.json()) as { error?: unknown; message?: unknown };
    if (typeof body.error === "string" && body.error.trim()) return body.error;
    if (typeof body.message === "string" && body.message.trim()) return body.message;
  } catch {
    // Ignore non-JSON error body
  }
  return res.statusText ? `${fallback} (${res.status} ${res.statusText})` : `${fallback} (HTTP ${res.status})`;
}

function normalizeShardStatusLabel(status: ShardStatus): "queued" | "running" | "completed" | "failed" | "cancelled" {
  return status === "pending" ? "queued" : status;
}

function statusToTone(status: SweepStatus | ShardStatus): "default" | "accent" | "success" | "warn" | "danger" {
  if (status === "completed") return "success";
  if (status === "running") return "accent";
  if (status === "partial_success" || status === "cancelled") return "warn";
  if (status === "failed") return "danger";
  return "default";
}

function formatMetricNum(value: number): string {
  if (!Number.isFinite(value)) return "—";
  const abs = Math.abs(value);
  if (abs >= 10_000 || (abs > 0 && abs < 0.001)) {
    return value.toExponential(2);
  }
  return Number(value.toFixed(3)).toString();
}

const MetricRangeBarSvg: React.FC<{ metricName: string; stats: MetricSummary }> = ({ metricName, stats }) => {
  const width = 460;
  const height = 42;
  const padX = 12;
  const barY = 17;
  const barH = 10;
  const trackW = width - padX * 2;

  const span = stats.max - stats.min;
  const toX = (val: number): number => {
    if (!Number.isFinite(val) || span <= 1e-12) return padX + trackW / 2;
    const norm = Math.min(1, Math.max(0, (val - stats.min) / span));
    return padX + norm * trackW;
  };

  const minX = padX;
  const maxX = padX + trackW;
  const p95X = span <= 1e-12 ? maxX : Math.max(minX, Math.min(maxX, toX(stats.p95)));
  const meanX = Math.max(minX, Math.min(maxX, toX(stats.mean)));

  return (
    <Box
      p={2}
      borderRadius="8px"
      border="1px solid var(--ms-border)"
      bg="var(--ms-bg)"
      display="flex"
      flexDirection="column"
      gap={1}
    >
      <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
        <Text fontWeight="bold" fontSize="12px" fontFamily="var(--ms-font-mono, monospace)">
          {metricName}
        </Text>
        <Box display="flex" alignItems="center" gap={2} flexWrap="wrap">
          <Text fontSize="11px" color="var(--ms-text-2)" fontFamily="var(--ms-font-mono, monospace)">
            min {formatMetricNum(stats.min)} · mean {formatMetricNum(stats.mean)} · p95 {formatMetricNum(stats.p95)} ·
            max {formatMetricNum(stats.max)}
          </Text>
          <BadgePill $tone={stats.violationCount > 0 ? "danger" : "success"}>
            {stats.violationCount} violation{stats.violationCount === 1 ? "" : "s"}
          </BadgePill>
        </Box>
      </Box>

      <svg
        viewBox={`0 0 ${width} ${height}`}
        width="100%"
        height={height}
        role="img"
        aria-label={`${metricName} range bar: min ${stats.min}, mean ${stats.mean}, p95 ${stats.p95}, max ${stats.max}`}
      >
        <rect
          x={padX}
          y={barY}
          width={trackW}
          height={barH}
          rx={5}
          fill="var(--ms-surface-hover, rgba(128, 128, 128, 0.16))"
        />
        <rect
          x={minX}
          y={barY}
          width={Math.max(4, p95X - minX)}
          height={barH}
          rx={5}
          fill="var(--ms-brand, #06b6d4)"
          fillOpacity={0.55}
        />
        <line
          x1={minX}
          y1={barY - 4}
          x2={minX}
          y2={barY + barH + 4}
          stroke="var(--ms-text-3, #6e7781)"
          strokeWidth={1.5}
        />
        <line
          x1={maxX}
          y1={barY - 4}
          x2={maxX}
          y2={barY + barH + 4}
          stroke="var(--ms-text-3, #6e7781)"
          strokeWidth={1.5}
        />
        <line
          x1={p95X}
          y1={barY - 5}
          x2={p95X}
          y2={barY + barH + 5}
          stroke="var(--ms-warning, #f59e0b)"
          strokeWidth={2}
        />
        <circle cx={meanX} cy={barY + barH / 2} r={5} fill="var(--ms-success, #10b981)" />
      </svg>
    </Box>
  );
};

export const PolyglotSweepDashboard: React.FC = () => {
  const [templates, setTemplates] = useState<DomainSweepTemplate[]>([]);
  const [isLoadingTemplates, setIsLoadingTemplates] = useState<boolean>(true);
  const [templatesError, setTemplatesError] = useState<string | null>(null);
  const [activeTier, setActiveTier] = useState<"All" | DomainSweepTier>("All");
  const [selectedTemplateId, setSelectedTemplateId] = useState<string>("");

  // Workspace files & bundle upload state
  const [workspaceFiles, setWorkspaceFiles] = useState<WorkspaceFileEntry[]>([]);
  const [activeFileIndex, setActiveFileIndex] = useState<number>(0);
  const [bundleMeta, setBundleMeta] = useState<WorkspaceBundleMeta | null>(null);
  const [isUploadingBundle, setIsUploadingBundle] = useState<boolean>(false);
  const [bundleError, setBundleError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // Sweep configuration state
  const [title, setTitle] = useState<string>("");
  const [strategy, setStrategy] = useState<DoEStrategy>("lhs");
  const [executionMode, setExecutionMode] = useState<PolyglotExecutionMode>("local");
  const [sampleCount, setSampleCount] = useState<number>(24);
  const [shardSize, setShardSize] = useState<number>(8);
  const [maxParallelShards, setMaxParallelShards] = useState<number>(4);

  // Active sweep execution state
  const [sweepState, setSweepState] = useState<PolyglotSweepState | null>(null);
  const [progressPercent, setProgressPercent] = useState<number>(0);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isCancelling, setIsCancelling] = useState<boolean>(false);
  const [executionError, setExecutionError] = useState<string | null>(null);

  // Reduced summary state
  const [summary, setSummary] = useState<ReducedSweepSummary | null>(null);
  const [isLoadingSummary, setIsLoadingSummary] = useState<boolean>(false);
  const [summaryError, setSummaryError] = useState<string | null>(null);

  // Surrogate ROM training state
  const [isTrainingSurrogate, setIsTrainingSurrogate] = useState<boolean>(false);
  const [surrogateError, setSurrogateError] = useState<string | null>(null);
  const [surrogateResult, setSurrogateResult] = useState<PolyglotSurrogateResult | null>(null);
  const [surrogateCopied, setSurrogateCopied] = useState<boolean>(false);

  const eventSourceRef = useRef<EventSource | null>(null);
  const pollTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);

  const cleanupStream = useCallback(() => {
    if (eventSourceRef.current) {
      eventSourceRef.current.close();
      eventSourceRef.current = null;
    }
    if (pollTimerRef.current) {
      clearInterval(pollTimerRef.current);
      pollTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    return () => {
      cleanupStream();
    };
  }, [cleanupStream]);

  const applyTemplateDefaults = useCallback((tpl: DomainSweepTemplate) => {
    setSelectedTemplateId(tpl.id);
    setStrategy(tpl.defaultStrategy);
    setShardSize(Math.max(1, Math.min(tpl.defaultShardSize, 250)));
    setSampleCount((prev) => Math.max(1, Math.min(prev || 24, tpl.maxSamples)));
    setTitle(`${tpl.domain} Sweep`);
  }, []);

  const fetchTemplates = useCallback(async () => {
    setIsLoadingTemplates(true);
    setTemplatesError(null);
    try {
      const res = await fetch(`${API_BASE}/api/v1/cae/sweeps/templates`, {
        credentials: "include",
      });
      if (!res.ok) {
        throw new Error(await readApiError(res, "Failed to load sweep templates"));
      }
      const data = (await res.json()) as { templates?: DomainSweepTemplate[] } | DomainSweepTemplate[];
      const list = Array.isArray(data) ? data : Array.isArray(data.templates) ? data.templates : [];
      setTemplates(list);
      if (list.length > 0 && !selectedTemplateId) {
        applyTemplateDefaults(list[0]!);
      }
    } catch (err) {
      setTemplatesError(err instanceof Error ? err.message : "Failed to load sweep templates.");
    } finally {
      setIsLoadingTemplates(false);
    }
  }, [applyTemplateDefaults, selectedTemplateId]);

  useEffect(() => {
    void fetchTemplates();
  }, [fetchTemplates]);

  const filteredTemplates = useMemo(() => {
    if (activeTier === "All") return templates;
    return templates.filter((tpl) => tpl.tier === activeTier);
  }, [templates, activeTier]);

  const selectedTemplate = useMemo(
    () => templates.find((t) => t.id === selectedTemplateId) ?? filteredTemplates[0] ?? null,
    [templates, selectedTemplateId, filteredTemplates],
  );

  const handleSelectTier = (tier: "All" | DomainSweepTier) => {
    setActiveTier(tier);
    const matching = tier === "All" ? templates : templates.filter((t) => t.tier === tier);
    if (matching.length > 0 && !matching.some((t) => t.id === selectedTemplateId)) {
      applyTemplateDefaults(matching[0]!);
    }
  };

  // Workspace file operations
  const invalidateBundle = () => {
    setBundleMeta(null);
    setBundleError(null);
  };

  const handleAddWorkspaceFile = () => {
    invalidateBundle();
    const nextIdx = workspaceFiles.length + 1;
    const ext = selectedTemplate?.languages[0] || "txt";
    const newPath = `model_${nextIdx}.${ext}`;
    const next = [...workspaceFiles, { path: newPath, content: "" }];
    setWorkspaceFiles(next);
    setActiveFileIndex(next.length - 1);
  };

  const handleUpdateFilePath = (index: number, nextPath: string) => {
    invalidateBundle();
    setWorkspaceFiles((prev) => prev.map((f, idx) => (idx === index ? { ...f, path: nextPath } : f)));
  };

  const handleUpdateFileContent = (index: number, nextContent: string) => {
    invalidateBundle();
    setWorkspaceFiles((prev) => prev.map((f, idx) => (idx === index ? { ...f, content: nextContent } : f)));
  };

  const handleRemoveWorkspaceFile = (index: number) => {
    invalidateBundle();
    setWorkspaceFiles((prev) => {
      const next = prev.filter((_, idx) => idx !== index);
      setActiveFileIndex((curr) => Math.max(0, Math.min(curr, next.length - 1)));
      return next;
    });
  };

  const handleLocalFilesSelected = async (event: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = event.target.files;
    if (!fileList || fileList.length === 0) return;

    invalidateBundle();
    try {
      const loaded: WorkspaceFileEntry[] = [];
      for (const file of Array.from(fileList)) {
        const rawRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name;
        const cleanPath = rawRel.replace(/^[/\\]+/, "").replace(/\\/g, "/");
        const content = await file.text();
        loaded.push({ path: cleanPath, content });
      }
      setWorkspaceFiles((prev) => {
        const merged = new Map<string, string>();
        for (const existing of prev) merged.set(existing.path, existing.content);
        for (const incoming of loaded) merged.set(incoming.path, incoming.content);
        const list = Array.from(merged.entries()).map(([filePath, content]) => ({ path: filePath, content }));
        setActiveFileIndex(Math.max(0, list.length - 1));
        return list;
      });
    } catch (err) {
      setBundleError(err instanceof Error ? err.message : "Failed to read selected local files.");
    } finally {
      event.target.value = "";
    }
  };

  const uploadWorkspaceBundle = useCallback(
    async (filesToUpload: WorkspaceFileEntry[]): Promise<WorkspaceBundleMeta | null> => {
      const nonEmpty = filesToUpload
        .map((f) => ({ path: f.path.trim(), content: f.content }))
        .filter((f) => f.path.length > 0);
      if (nonEmpty.length === 0) return null;

      setIsUploadingBundle(true);
      setBundleError(null);
      try {
        const res = await fetch(`${API_BASE}/api/v1/cae/sweeps/bundles`, {
          method: "POST",
          credentials: "include",
          headers: getCsrfHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ files: nonEmpty }),
        });
        if (!res.ok) {
          throw new Error(await readApiError(res, "Failed to upload workspace bundle"));
        }
        const meta = (await res.json()) as WorkspaceBundleMeta;
        setBundleMeta(meta);
        return meta;
      } catch (err) {
        const message = err instanceof Error ? err.message : "Failed to upload workspace bundle.";
        setBundleError(message);
        throw new Error(message, { cause: err });
      } finally {
        setIsUploadingBundle(false);
      }
    },
    [],
  );

  const fetchSweepSummary = useCallback(async (sweepId: string) => {
    setIsLoadingSummary(true);
    setSummaryError(null);
    try {
      const res = await fetch(`${API_BASE}/api/v1/cae/sweeps/polyglot/${encodeURIComponent(sweepId)}/summary`, {
        credentials: "include",
      });
      if (!res.ok) {
        throw new Error(await readApiError(res, "Failed to fetch sweep summary"));
      }
      const data = (await res.json()) as ReducedSweepSummary;
      setSummary(data);
    } catch (err) {
      setSummaryError(err instanceof Error ? err.message : "Failed to load sweep summary.");
    } finally {
      setIsLoadingSummary(false);
    }
  }, []);

  const refreshSweepState = useCallback(
    async (sweepId: string): Promise<PolyglotSweepState | null> => {
      try {
        const res = await fetch(`${API_BASE}/api/v1/cae/sweeps/polyglot/${encodeURIComponent(sweepId)}`, {
          credentials: "include",
        });
        if (!res.ok) return null;
        const latest = (await res.json()) as PolyglotSweepState;
        setSweepState(latest);

        const total = latest.shardPlan?.totalShards || latest.shards.length;
        const done = latest.shards.filter(
          (s) => s.status === "completed" || s.status === "failed" || s.status === "cancelled",
        ).length;
        if (total > 0) {
          setProgressPercent(Number(((done / total) * 100).toFixed(1)));
        }

        if (TERMINAL_SWEEP_STATUSES.has(latest.status)) {
          cleanupStream();
          if (latest.status === "completed" || latest.status === "partial_success") {
            void fetchSweepSummary(latest.sweepId);
          }
        }
        return latest;
      } catch {
        return null;
      }
    },
    [cleanupStream, fetchSweepSummary],
  );

  const startPollingFallback = useCallback(
    (sweepId: string) => {
      if (pollTimerRef.current) return;
      pollTimerRef.current = setInterval(() => {
        void refreshSweepState(sweepId);
      }, 1500);
    },
    [refreshSweepState],
  );

  const attachSweepStream = useCallback(
    (sweepId: string) => {
      cleanupStream();
      if (typeof EventSource === "undefined") {
        startPollingFallback(sweepId);
        return;
      }

      const streamUrl = `${API_BASE}/api/v1/cae/sweeps/polyglot/${encodeURIComponent(sweepId)}/stream`;
      const es = new EventSource(streamUrl, { withCredentials: true });
      eventSourceRef.current = es;

      es.onmessage = (event) => {
        try {
          const msg = JSON.parse(event.data) as {
            type?: string;
            status?: SweepStatus | ShardStatus;
            progressPercent?: number;
            shardIndex?: number;
            completedSamples?: number;
            failedSamples?: number;
            durationMs?: number;
            error?: string;
            summary?: ReducedSweepSummary;
          };

          if (typeof msg.progressPercent === "number" && Number.isFinite(msg.progressPercent)) {
            setProgressPercent(msg.progressPercent);
          }

          if (msg.type === "sweep_progress") {
            if (msg.status) {
              const nextSweepStatus = msg.status as SweepStatus;
              setSweepState((prev) => (prev ? { ...prev, status: nextSweepStatus } : prev));
            }
          } else if (msg.type === "shard_progress" && typeof msg.shardIndex === "number") {
            setSweepState((prev) => {
              if (!prev) return prev;
              const nextShards = prev.shards.map((shard) =>
                shard.shardIndex === msg.shardIndex
                  ? {
                      ...shard,
                      status: (msg.status as ShardStatus) ?? shard.status,
                      completedSamples: msg.completedSamples ?? shard.completedSamples,
                      failedSamples: msg.failedSamples ?? shard.failedSamples,
                      durationMs: msg.durationMs ?? shard.durationMs,
                      error: msg.error ?? shard.error,
                    }
                  : shard,
              );
              return { ...prev, shards: nextShards };
            });
          } else if (msg.type === "sweep_complete" || msg.type === "sweep_completed") {
            const finalStatus = (msg.status as SweepStatus) ?? "completed";
            setProgressPercent(100);
            setSweepState((prev) => (prev ? { ...prev, status: finalStatus } : prev));
            if (msg.summary) {
              setSummary(msg.summary);
            }
            cleanupStream();
            void refreshSweepState(sweepId);
            if (finalStatus === "completed" || finalStatus === "partial_success") {
              void fetchSweepSummary(sweepId);
            }
          }
        } catch {
          // Ignore malformed SSE frame
        }
      };

      es.onerror = () => {
        if (eventSourceRef.current === es) {
          es.close();
          eventSourceRef.current = null;
        }
        startPollingFallback(sweepId);
      };
    },
    [cleanupStream, fetchSweepSummary, refreshSweepState, startPollingFallback],
  );

  const handleSubmitAndRun = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!selectedTemplate) {
      setExecutionError("Select a domain sweep template before submitting.");
      return;
    }

    const validSampleCount = Math.max(1, Math.min(100_000, Math.floor(sampleCount)));
    const validShardSize = Math.max(1, Math.floor(shardSize));
    const validMaxParallel = Math.max(1, Math.floor(maxParallelShards));

    setExecutionError(null);
    setSummary(null);
    setSummaryError(null);
    setSurrogateResult(null);
    setSurrogateError(null);
    setSurrogateCopied(false);
    setProgressPercent(0);
    setIsSubmitting(true);

    try {
      let resolvedBundleHash = bundleMeta?.bundleHash;
      const nonEmptyFiles = workspaceFiles.filter((f) => f.path.trim().length > 0);
      if (nonEmptyFiles.length > 0 && !resolvedBundleHash) {
        const uploaded = await uploadWorkspaceBundle(nonEmptyFiles);
        resolvedBundleHash = uploaded?.bundleHash;
      }

      const submitPayload = {
        templateId: selectedTemplate.id,
        title: title.trim() || `${selectedTemplate.domain} Sweep`,
        ...(resolvedBundleHash ? { workspaceBundleHash: resolvedBundleHash } : {}),
        sampling: {
          strategy,
          sampleCount: validSampleCount,
          parameters: selectedTemplate.parameters,
        },
        sharding: {
          shardSize: validShardSize,
          maxParallelShards: validMaxParallel,
        },
        options: {
          profile: selectedTemplate.recommendedProfile,
        },
      };

      const createRes = await fetch(`${API_BASE}/api/v1/cae/sweeps/polyglot`, {
        method: "POST",
        credentials: "include",
        headers: getCsrfHeaders({ "Content-Type": "application/json" }),
        body: JSON.stringify(submitPayload),
      });
      if (!createRes.ok) {
        throw new Error(await readApiError(createRes, "Failed to submit polyglot sweep"));
      }
      const created = (await createRes.json()) as PolyglotSweepState;
      setSweepState(created);

      const execRes = await fetch(
        `${API_BASE}/api/v1/cae/sweeps/polyglot/${encodeURIComponent(created.sweepId)}/execute`,
        {
          method: "POST",
          credentials: "include",
          headers: getCsrfHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({ executionMode }),
        },
      );
      if (!execRes.ok) {
        throw new Error(await readApiError(execRes, "Failed to start polyglot sweep execution"));
      }
      const executing = (await execRes.json()) as PolyglotSweepState;
      setSweepState(executing);
      attachSweepStream(created.sweepId);
    } catch (err) {
      setExecutionError(err instanceof Error ? err.message : "Failed to submit and execute sweep.");
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleTrainSurrogate = async () => {
    if (!sweepState) return;
    setIsTrainingSurrogate(true);
    setSurrogateError(null);
    setSurrogateCopied(false);
    try {
      const res = await fetch(
        `${API_BASE}/api/v1/cae/sweeps/polyglot/${encodeURIComponent(sweepState.sweepId)}/train-surrogate`,
        {
          method: "POST",
          credentials: "include",
          headers: getCsrfHeaders({ "Content-Type": "application/json" }),
          body: JSON.stringify({}),
        },
      );
      if (!res.ok) {
        throw new Error(await readApiError(res, "Failed to train surrogate ROM"));
      }
      const data = (await res.json()) as PolyglotSurrogateResult;
      const inferredFromCode =
        typeof data.modelicaCode === "string"
          ? data.modelicaCode.match(/^\s*model\s+([A-Za-z_][A-Za-z0-9_]*)/m)?.[1]
          : undefined;
      const resolvedModelName =
        (typeof data.modelName === "string" && data.modelName.trim()) ||
        inferredFromCode ||
        `Surrogate_${sweepState.templateId.replace(/[^A-Za-z0-9_]/g, "_")}_${sweepState.sweepId.slice(0, 8)}`;
      setSurrogateResult({
        ...data,
        modelName: resolvedModelName,
      });
    } catch (err) {
      setSurrogateError(err instanceof Error ? err.message : "Failed to train surrogate ROM.");
    } finally {
      setIsTrainingSurrogate(false);
    }
  };

  const handleCopySurrogateCode = async () => {
    if (!surrogateResult?.modelicaCode) return;
    try {
      await navigator.clipboard.writeText(surrogateResult.modelicaCode);
      setSurrogateCopied(true);
      setTimeout(() => setSurrogateCopied(false), 2000);
    } catch {
      setSurrogateError("Failed to copy Modelica surrogate code to clipboard.");
    }
  };

  const handleDownloadSurrogateCode = () => {
    if (!surrogateResult?.modelicaCode) return;
    const fileBase = (surrogateResult.modelName || "SurrogateROM").replace(/[^A-Za-z0-9._-]/g, "_");
    const blob = new Blob([surrogateResult.modelicaCode], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${fileBase}.mo`;
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
    URL.revokeObjectURL(url);
  };

  const handleCancelSweep = async () => {
    if (!sweepState) return;
    setIsCancelling(true);
    setExecutionError(null);
    try {
      const res = await fetch(`${API_BASE}/api/v1/cae/sweeps/polyglot/${encodeURIComponent(sweepState.sweepId)}`, {
        method: "DELETE",
        credentials: "include",
        headers: getCsrfHeaders(),
      });
      if (!res.ok) {
        throw new Error(await readApiError(res, "Failed to cancel sweep"));
      }
      cleanupStream();
      await refreshSweepState(sweepState.sweepId);
    } catch (err) {
      setExecutionError(err instanceof Error ? err.message : "Failed to cancel sweep.");
    } finally {
      setIsCancelling(false);
    }
  };

  const activeFile = workspaceFiles[activeFileIndex] ?? null;
  const estimatedShards = Math.max(1, Math.ceil(Math.max(1, sampleCount) / Math.max(1, shardSize)));
  const isActiveSweepRunning = Boolean(sweepState && !TERMINAL_SWEEP_STATUSES.has(sweepState.status));
  const canShowResults = sweepState && (sweepState.status === "completed" || sweepState.status === "partial_success");

  return (
    <Box display="flex" flexDirection="column" gap={3}>
      {/* Header */}
      <SectionCard>
        <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
          <Box display="flex" alignItems="center" gap={2}>
            <Box
              display="flex"
              alignItems="center"
              justifyContent="center"
              width="38px"
              height="38px"
              borderRadius="10px"
              bg="var(--ms-brand-soft, rgba(6, 182, 212, 0.14))"
              color="var(--ms-brand, #06b6d4)"
            >
              <ServerIcon size={20} />
            </Box>
            <div>
              <Heading as="h1" sx={{ fontSize: "18px", margin: 0, color: "var(--ms-text-heading)" }}>
                Polyglot HPC Sweep Dashboard
              </Heading>
              <Text fontSize="12px" color="var(--ms-text-2)">
                Launch sharded Design-of-Experiments sweeps across domain templates, compressed workspace bundles, and
                real-time SSE telemetry.
              </Text>
            </div>
          </Box>
          {sweepState && (
            <BadgePill $tone={statusToTone(sweepState.status)}>
              {sweepState.sweepId} · {sweepState.status}
            </BadgePill>
          )}
        </Box>
      </SectionCard>

      {/* 1. Domain Sweep Templates & Tier Filter */}
      <SectionCard>
        <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
          <Box display="flex" alignItems="center" gap={2}>
            <BeakerIcon size={16} />
            <Text fontWeight="bold" fontSize="14px">
              1. Domain Sweep Template
            </Text>
          </Box>
          <Box display="flex" gap={1} flexWrap="wrap" role="tablist" aria-label="Filter templates by tier">
            {TIER_FILTERS.map((tier) => (
              <CategoryPill
                key={tier.id}
                type="button"
                $active={activeTier === tier.id}
                onClick={() => handleSelectTier(tier.id)}
              >
                {tier.label === "All" ? "All" : `Tier ${tier.label}`}
              </CategoryPill>
            ))}
          </Box>
        </Box>

        {isLoadingTemplates ? (
          <Box display="flex" alignItems="center" gap={2} p={2}>
            <SyncIcon size={16} />
            <Text fontSize="13px" color="var(--ms-text-2)">
              Loading polyglot sweep templates...
            </Text>
          </Box>
        ) : templatesError ? (
          <Flash variant="danger">
            <Box display="flex" justifyContent="space-between" alignItems="center" gap={2} flexWrap="wrap">
              <span>{templatesError}</span>
              <Button size="small" onClick={() => void fetchTemplates()}>
                Retry
              </Button>
            </Box>
          </Flash>
        ) : filteredTemplates.length === 0 ? (
          <Text fontSize="13px" color="var(--ms-text-2)">
            No sweep templates found for tier {activeTier}.
          </Text>
        ) : (
          <TemplateGrid>
            {filteredTemplates.map((tpl) => {
              const isSelected = selectedTemplate?.id === tpl.id;
              return (
                <TemplateItemCard
                  key={tpl.id}
                  type="button"
                  $selected={isSelected}
                  onClick={() => applyTemplateDefaults(tpl)}
                >
                  <Box display="flex" justifyContent="space-between" alignItems="center" gap={2}>
                    <BadgePill $tone={isSelected ? "accent" : "default"}>Tier {tpl.tier}</BadgePill>
                    <Text fontSize="11px" color="var(--ms-text-2)" fontFamily="var(--ms-font-mono, monospace)">
                      {tpl.id}
                    </Text>
                  </Box>
                  <Text fontWeight="bold" fontSize="13px" color="var(--ms-text-1)">
                    {tpl.domain}
                  </Text>
                  <Text fontSize="12px" color="var(--ms-text-2)">
                    {tpl.description}
                  </Text>
                  <Box display="flex" gap={1} flexWrap="wrap">
                    {tpl.languages.map((lang) => (
                      <BadgePill key={lang}>{lang}</BadgePill>
                    ))}
                  </Box>
                </TemplateItemCard>
              );
            })}
          </TemplateGrid>
        )}

        {/* Selected Template Parameter & Compliance Preview */}
        {selectedTemplate && (
          <Box
            p={3}
            borderRadius="10px"
            border="1px solid var(--ms-border)"
            bg="var(--ms-bg)"
            display="flex"
            flexDirection="column"
            gap={3}
          >
            <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
              <Text fontWeight="bold" fontSize="13px">
                Template Specification: {selectedTemplate.domain}
              </Text>
              <Box display="flex" gap={1} flexWrap="wrap">
                <BadgePill $tone="accent">profile: {selectedTemplate.recommendedProfile}</BadgePill>
                <BadgePill>max {selectedTemplate.maxSamples.toLocaleString()} samples</BadgePill>
              </Box>
            </Box>

            <Box overflow="auto">
              <DataTable>
                <thead>
                  <tr>
                    <th>Parameter</th>
                    <th>Min</th>
                    <th>Nominal</th>
                    <th>Max</th>
                  </tr>
                </thead>
                <tbody>
                  {selectedTemplate.parameters.map((param) => (
                    <tr key={param.name}>
                      <td>{param.name}</td>
                      <td>{param.min}</td>
                      <td>{param.nominal ?? "—"}</td>
                      <td>{param.max}</td>
                    </tr>
                  ))}
                </tbody>
              </DataTable>
            </Box>

            <Box display="flex" gap={3} flexWrap="wrap">
              <Box flex="1" minWidth="220px" display="flex" flexDirection="column" gap={1}>
                <Text fontSize="11px" fontWeight="bold" color="var(--ms-text-2)">
                  Output Metrics
                </Text>
                <Box display="flex" gap={1} flexWrap="wrap">
                  {selectedTemplate.metrics.map((m) => (
                    <BadgePill key={m} $tone="accent">
                      {m}
                    </BadgePill>
                  ))}
                </Box>
              </Box>

              <Box flex="1" minWidth="220px" display="flex" flexDirection="column" gap={1}>
                <Text fontSize="11px" fontWeight="bold" color="var(--ms-text-2)">
                  Compliance Standards
                </Text>
                <Box display="flex" gap={1} flexWrap="wrap">
                  {selectedTemplate.complianceStandards.map((std) => (
                    <BadgePill key={std} $tone="success">
                      {std}
                    </BadgePill>
                  ))}
                </Box>
              </Box>
            </Box>
          </Box>
        )}
      </SectionCard>

      {/* 2. Workspace Files & Bundle Upload */}
      <SectionCard>
        <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
          <Box display="flex" alignItems="center" gap={2}>
            <FileCodeIcon size={16} />
            <Text fontWeight="bold" fontSize="14px">
              2. Workspace Files &amp; Content-Addressed Bundle
            </Text>
          </Box>
          <Box display="flex" gap={2} flexWrap="wrap" alignItems="center">
            <input
              ref={fileInputRef}
              type="file"
              multiple
              style={{ display: "none" }}
              onChange={(e) => void handleLocalFilesSelected(e)}
              aria-label="Upload local workspace text files"
            />
            <Button size="small" leadingVisual={PlusIcon} onClick={handleAddWorkspaceFile}>
              Add File
            </Button>
            <Button size="small" leadingVisual={UploadIcon} onClick={() => fileInputRef.current?.click()}>
              Upload Local Files
            </Button>
            <Button
              size="small"
              variant="primary"
              disabled={workspaceFiles.length === 0 || isUploadingBundle}
              onClick={() => void uploadWorkspaceBundle(workspaceFiles)}
            >
              {isUploadingBundle ? "Uploading Bundle..." : "Upload Bundle"}
            </Button>
          </Box>
        </Box>

        {bundleError && <Flash variant="danger">{bundleError}</Flash>}

        {bundleMeta && (
          <Box
            p={2}
            borderRadius="8px"
            border="1px solid var(--ms-status-pass-border, rgba(16, 185, 129, 0.4))"
            bg="var(--ms-status-pass-bg, rgba(16, 185, 129, 0.1))"
            display="flex"
            justifyContent="space-between"
            alignItems="center"
            flexWrap="wrap"
            gap={2}
          >
            <Text fontSize="12px" fontFamily="var(--ms-font-mono, monospace)">
              workspaceBundleHash: <strong>{bundleMeta.bundleHash}</strong>
            </Text>
            <Text fontSize="11px" color="var(--ms-text-2)">
              {bundleMeta.fileCount} file(s) · {bundleMeta.compressedBytes} B gzipped
            </Text>
          </Box>
        )}

        {workspaceFiles.length === 0 ? (
          <Box
            p={3}
            borderRadius="8px"
            border="1px dashed var(--ms-border)"
            bg="var(--ms-bg)"
            display="flex"
            justifyContent="space-between"
            alignItems="center"
            flexWrap="wrap"
            gap={2}
          >
            <Text fontSize="12px" color="var(--ms-text-2)">
              No workspace files staged. Add model/deck files or upload local files to attach a workspaceBundleHash.
            </Text>
          </Box>
        ) : (
          <Box display="flex" flexDirection="column" gap={2}>
            <Box display="flex" gap={1} flexWrap="wrap">
              {workspaceFiles.map((file, idx) => (
                <CategoryPill
                  key={`${file.path}-${idx}`}
                  type="button"
                  $active={idx === activeFileIndex}
                  onClick={() => setActiveFileIndex(idx)}
                >
                  {file.path || `untitled_${idx + 1}`}
                </CategoryPill>
              ))}
            </Box>

            {activeFile && (
              <Box display="flex" flexDirection="column" gap={2}>
                <Box display="flex" gap={2} alignItems="center">
                  <StyledInput
                    type="text"
                    value={activeFile.path}
                    onChange={(e) => handleUpdateFilePath(activeFileIndex, e.target.value)}
                    placeholder="relative/path/to/model.mo"
                    aria-label="Workspace file relative path"
                  />
                  <Button
                    size="small"
                    variant="danger"
                    leadingVisual={TrashIcon}
                    onClick={() => handleRemoveWorkspaceFile(activeFileIndex)}
                  >
                    Remove
                  </Button>
                </Box>
                <StyledTextarea
                  value={activeFile.content}
                  onChange={(e) => handleUpdateFileContent(activeFileIndex, e.target.value)}
                  placeholder="// Paste or edit model / deck content here..."
                  aria-label="Workspace file content"
                />
              </Box>
            )}
          </Box>
        )}
      </SectionCard>

      {/* 3. Sweep Configuration & Execution Controls */}
      <SectionCard>
        <form
          onSubmit={(e) => void handleSubmitAndRun(e)}
          style={{ display: "flex", flexDirection: "column", gap: "14px" }}
        >
          <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
            <Text fontWeight="bold" fontSize="14px">
              3. Sweep Configuration &amp; Execution
            </Text>
            <BadgePill>
              {estimatedShards} shard{estimatedShards === 1 ? "" : "s"} planned
            </BadgePill>
          </Box>

          <FormGrid>
            <Box display="flex" flexDirection="column" gap={1}>
              <label htmlFor="polyglot-sweep-title">
                <Text fontSize="12px" fontWeight="bold" color="var(--ms-text-2)">
                  Sweep Title
                </Text>
              </label>
              <StyledInput
                id="polyglot-sweep-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                placeholder="e.g. N-1 Contingency Screening"
              />
            </Box>

            <Box display="flex" flexDirection="column" gap={1}>
              <label htmlFor="polyglot-sweep-strategy">
                <Text fontSize="12px" fontWeight="bold" color="var(--ms-text-2)">
                  DoE Strategy
                </Text>
              </label>
              <StyledSelect
                id="polyglot-sweep-strategy"
                value={strategy}
                onChange={(e) => setStrategy(e.target.value as DoEStrategy)}
              >
                {STRATEGIES.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </StyledSelect>
            </Box>

            <Box display="flex" flexDirection="column" gap={1}>
              <label htmlFor="polyglot-sweep-samples">
                <Text fontSize="12px" fontWeight="bold" color="var(--ms-text-2)">
                  Sample Count (1–{(selectedTemplate?.maxSamples ?? 100_000).toLocaleString()})
                </Text>
              </label>
              <StyledInput
                id="polyglot-sweep-samples"
                type="number"
                min={1}
                max={selectedTemplate?.maxSamples ?? 100_000}
                value={sampleCount}
                onChange={(e) => setSampleCount(Number(e.target.value) || 1)}
              />
            </Box>

            <Box display="flex" flexDirection="column" gap={1}>
              <label htmlFor="polyglot-sweep-shard-size">
                <Text fontSize="12px" fontWeight="bold" color="var(--ms-text-2)">
                  Shard Size
                </Text>
              </label>
              <StyledInput
                id="polyglot-sweep-shard-size"
                type="number"
                min={1}
                value={shardSize}
                onChange={(e) => setShardSize(Math.max(1, Number(e.target.value) || 1))}
              />
            </Box>

            <Box display="flex" flexDirection="column" gap={1}>
              <label htmlFor="polyglot-sweep-max-parallel">
                <Text fontSize="12px" fontWeight="bold" color="var(--ms-text-2)">
                  Max Parallel Shards
                </Text>
              </label>
              <StyledInput
                id="polyglot-sweep-max-parallel"
                type="number"
                min={1}
                value={maxParallelShards}
                onChange={(e) => setMaxParallelShards(Math.max(1, Number(e.target.value) || 1))}
              />
            </Box>

            <Box display="flex" flexDirection="column" gap={1}>
              <label htmlFor="polyglot-sweep-execution-mode">
                <Text fontSize="12px" fontWeight="bold" color="var(--ms-text-2)">
                  Execution Mode
                </Text>
              </label>
              <StyledSelect
                id="polyglot-sweep-execution-mode"
                value={executionMode}
                onChange={(e) => setExecutionMode(e.target.value as PolyglotExecutionMode)}
              >
                <option value="local">Local / Live Domain Runners</option>
                <option value="cluster-array">Cluster Array (Slurm / K8s)</option>
              </StyledSelect>
            </Box>
          </FormGrid>

          {executionError && <Flash variant="danger">{executionError}</Flash>}

          <Box display="flex" gap={2} flexWrap="wrap" alignItems="center">
            <Button
              type="submit"
              variant="primary"
              leadingVisual={PlayIcon}
              disabled={!selectedTemplate || isSubmitting || isUploadingBundle || isActiveSweepRunning}
            >
              {isSubmitting ? "Submitting & Starting..." : "Submit & Run Sweep"}
            </Button>

            {sweepState && (
              <Button
                type="button"
                variant="danger"
                leadingVisual={StopIcon}
                disabled={!isActiveSweepRunning || isCancelling}
                onClick={() => void handleCancelSweep()}
              >
                {isCancelling ? "Cancelling..." : "Cancel Sweep"}
              </Button>
            )}
          </Box>
        </form>
      </SectionCard>

      {/* 4. Live Progress & Per-Shard Status Grid */}
      {sweepState && (
        <SectionCard>
          <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
            <Box display="flex" alignItems="center" gap={2}>
              {sweepState.status === "completed" ? (
                <CheckCircleFillIcon size={16} fill="var(--ms-status-pass-fg, #10b981)" />
              ) : sweepState.status === "failed" ? (
                <XCircleFillIcon size={16} fill="var(--ms-status-fail-fg, #ef4444)" />
              ) : (
                <SyncIcon size={16} />
              )}
              <Text fontWeight="bold" fontSize="14px">
                4. Live Execution Progress ({progressPercent.toFixed(1)}%)
              </Text>
            </Box>
            <Box display="flex" gap={2} alignItems="center" flexWrap="wrap">
              <BadgePill $tone={statusToTone(sweepState.status)}>{sweepState.status}</BadgePill>
              <Text fontSize="12px" color="var(--ms-text-2)" fontFamily="var(--ms-font-mono, monospace)">
                {sweepState.shards.length} shards · {sweepState.sampleCount} samples
              </Text>
            </Box>
          </Box>

          {/* Progress Bar */}
          <Box
            width="100%"
            height="10px"
            borderRadius="9999px"
            bg="var(--ms-surface-hover, rgba(128, 128, 128, 0.18))"
            overflow="hidden"
          >
            <Box
              height="100%"
              width={`${Math.min(100, Math.max(0, progressPercent))}%`}
              bg={
                sweepState.status === "failed"
                  ? "var(--ms-danger, #ef4444)"
                  : sweepState.status === "completed"
                    ? "var(--ms-success, #10b981)"
                    : "var(--ms-brand, #06b6d4)"
              }
              style={{ transition: "width 0.25s ease" }}
            />
          </Box>

          <ShardGrid>
            {sweepState.shards.map((shard) => {
              const displayStatus = normalizeShardStatusLabel(shard.status);
              return (
                <ShardTile key={shard.shardIndex} $status={displayStatus}>
                  <Box display="flex" justifyContent="space-between" alignItems="center">
                    <Text fontWeight="bold" fontSize="12px" fontFamily="var(--ms-font-mono, monospace)">
                      Shard #{shard.shardIndex}
                    </Text>
                    <BadgePill $tone={statusToTone(displayStatus)}>{displayStatus}</BadgePill>
                  </Box>
                  <Text fontSize="11px" color="var(--ms-text-2)" fontFamily="var(--ms-font-mono, monospace)">
                    Samples {shard.startSample}–{shard.endSample} ({shard.count})
                  </Text>
                  {typeof shard.completedSamples === "number" && (
                    <Text fontSize="11px" color="var(--ms-text-2)">
                      {shard.completedSamples}/{shard.count} ok
                      {typeof shard.durationMs === "number" ? ` · ${shard.durationMs}ms` : ""}
                    </Text>
                  )}
                  {shard.error && (
                    <Text fontSize="11px" color="var(--ms-danger, #ef4444)">
                      {shard.error}
                    </Text>
                  )}
                </ShardTile>
              );
            })}
          </ShardGrid>
        </SectionCard>
      )}

      {/* 5. Reduced Results Summary & Report */}
      {canShowResults && (
        <SectionCard>
          <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
            <Box display="flex" alignItems="center" gap={2}>
              <GraphIcon size={16} />
              <Text fontWeight="bold" fontSize="14px">
                5. Sweep Results &amp; Metric Distribution
              </Text>
            </Box>
            <Box display="flex" alignItems="center" gap={2} flexWrap="wrap">
              <Button
                size="small"
                variant="primary"
                leadingVisual={CpuIcon}
                disabled={isTrainingSurrogate}
                onClick={() => void handleTrainSurrogate()}
              >
                {isTrainingSurrogate ? "Training Surrogate ROM..." : "Train Surrogate ROM"}
              </Button>
              <a
                href={`${API_BASE}/api/v1/cae/sweeps/polyglot/${encodeURIComponent(sweepState.sweepId)}/report.html`}
                target="_blank"
                rel="noopener noreferrer"
                style={{ textDecoration: "none" }}
              >
                <Button size="small" leadingVisual={LinkExternalIcon}>
                  Open HTML Report
                </Button>
              </a>
            </Box>
          </Box>

          {surrogateError && <Flash variant="danger">{surrogateError}</Flash>}

          {isLoadingSummary ? (
            <Text fontSize="13px" color="var(--ms-text-2)">
              Loading reduced sweep summary...
            </Text>
          ) : summaryError ? (
            <Flash variant="danger">{summaryError}</Flash>
          ) : summary ? (
            <Box display="flex" flexDirection="column" gap={3}>
              {/* KPI Cards */}
              <Box display="flex" gap={2} flexWrap="wrap">
                <StatCard>
                  <Text fontSize="11px" color="var(--ms-text-2)" display="block">
                    Completed Samples
                  </Text>
                  <Text fontSize="18px" fontWeight="bold" fontFamily="var(--ms-font-mono, monospace)">
                    {summary.completedSamples} / {summary.totalSamples}
                  </Text>
                </StatCard>
                <StatCard>
                  <Text fontSize="11px" color="var(--ms-text-2)" display="block">
                    Pass Rate
                  </Text>
                  <Text
                    fontSize="18px"
                    fontWeight="bold"
                    color="var(--ms-status-pass-fg, #10b981)"
                    fontFamily="var(--ms-font-mono, monospace)"
                  >
                    {(summary.passRate * 100).toFixed(1)}%
                  </Text>
                </StatCard>
                <StatCard>
                  <Text fontSize="11px" color="var(--ms-text-2)" display="block">
                    Completed Shards
                  </Text>
                  <Text fontSize="18px" fontWeight="bold" fontFamily="var(--ms-font-mono, monospace)">
                    {summary.completedShards} / {summary.totalShards}
                  </Text>
                </StatCard>
                <StatCard>
                  <Text fontSize="11px" color="var(--ms-text-2)" display="block">
                    Failed Shards
                  </Text>
                  <Text
                    fontSize="18px"
                    fontWeight="bold"
                    color={summary.failedShards > 0 ? "var(--ms-status-fail-fg, #ef4444)" : "var(--ms-text-1)"}
                    fontFamily="var(--ms-font-mono, monospace)"
                  >
                    {summary.failedShards}
                  </Text>
                </StatCard>
              </Box>

              {/* Horizontal Metric Range Bars */}
              <Box display="flex" flexDirection="column" gap={2}>
                <Text fontSize="12px" fontWeight="bold" color="var(--ms-text-2)">
                  Aggregated Metric Ranges (green dot = mean, amber tick = p95)
                </Text>
                {Object.entries(summary.aggregatedMetrics).length === 0 ? (
                  <Text fontSize="12px" color="var(--ms-text-2)">
                    No aggregated metrics recorded.
                  </Text>
                ) : (
                  Object.entries(summary.aggregatedMetrics).map(([metricName, stats]) => (
                    <MetricRangeBarSvg key={metricName} metricName={metricName} stats={stats} />
                  ))
                )}
              </Box>
            </Box>
          ) : null}

          {surrogateResult && (
            <Box
              p={3}
              borderRadius="10px"
              border="1px solid var(--ms-border)"
              bg="var(--ms-bg)"
              display="flex"
              flexDirection="column"
              gap={2}
            >
              <Box display="flex" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={2}>
                <Box display="flex" alignItems="center" gap={2} flexWrap="wrap">
                  <CpuIcon size={16} />
                  <Text fontWeight="bold" fontSize="13px">
                    Trained Surrogate ROM: {surrogateResult.modelName}
                  </Text>
                  {typeof surrogateResult.metrics?.r2 === "number" && (
                    <BadgePill $tone="success">R² = {surrogateResult.metrics.r2.toFixed(4)}</BadgePill>
                  )}
                  {typeof surrogateResult.metrics?.numModes === "number" && (
                    <BadgePill $tone="accent">{surrogateResult.metrics.numModes} modes</BadgePill>
                  )}
                </Box>
                <Box display="flex" gap={2} flexWrap="wrap">
                  <Button
                    size="small"
                    leadingVisual={surrogateCopied ? CheckIcon : CopyIcon}
                    onClick={() => void handleCopySurrogateCode()}
                  >
                    {surrogateCopied ? "Copied" : "Copy Modelica"}
                  </Button>
                  <Button size="small" leadingVisual={DownloadIcon} onClick={handleDownloadSurrogateCode}>
                    Download .mo
                  </Button>
                </Box>
              </Box>

              <StyledTextarea
                readOnly
                value={surrogateResult.modelicaCode}
                aria-label="Trained Surrogate ROM Modelica Code"
                style={{ minHeight: "180px" }}
              />
            </Box>
          )}
        </SectionCard>
      )}
    </Box>
  );
};

export default PolyglotSweepDashboard;
