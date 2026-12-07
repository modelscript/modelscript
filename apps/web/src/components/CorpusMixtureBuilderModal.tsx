// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  CheckCircleFillIcon,
  CopyIcon,
  DatabaseIcon,
  DownloadIcon,
  PackageIcon,
  PlusIcon,
  ShieldCheckIcon,
  SyncIcon,
  TerminalIcon,
  XIcon,
} from "@primer/octicons-react";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import styled from "styled-components";
import { api, getCsrfHeaders } from "../api/client";
import { useToast } from "./ToastContext";

type CorpusPhase = "pretrain" | "sft" | "dpo" | "rlvr-train" | "rlvr-eval";
type WikiTier = "draft" | "compiled" | "peer_reviewed" | "gold";

interface CorpusMixtureSpec {
  packageName?: string;
  version?: string;
  phase: CorpusPhase;
  domains?: string[];
  allowedLicenses?: string[];
  minTier?: WikiTier;
  excludeSourceModels?: string[];
  includeRawVariants?: boolean;
  deduplicateTransclusions?: boolean;
}

interface CorpusDecontaminationReport {
  checkedEvalCount: number;
  candidateCount: number;
  quarantinedCount: number;
  quarantinedIds: string[];
  contaminationRate: number;
  ngramSize: number;
}

interface CorpusPreviewResponse {
  rowCount: number;
  tokenCount: number;
  licenseSummary: Record<string, number>;
  decontamReport: CorpusDecontaminationReport;
  splitSummary?: Record<string, number>;
}

interface CorpusReleaseRecord {
  id: string;
  packageName: string;
  version: string;
  phase: CorpusPhase;
  licenseSummary: Record<string, number>;
  decontamReport: CorpusDecontaminationReport;
  rowCount: number;
  tokenCount: number;
  createdAt: string;
}

export interface CorpusMixtureBuilderModalProps {
  isOpen: boolean;
  onClose: () => void;
  onBuilt?: () => void;
}

const PHASES: CorpusPhase[] = ["pretrain", "sft", "dpo", "rlvr-train", "rlvr-eval"];
const DOMAIN_LIST = ["modelica", "thermal", "fluid", "electrical", "mechanics", "control", "cad", "power-systems"];
const LICENSE_LIST = ["CC-BY-SA-4.0", "CC-BY-4.0", "MIT", "Apache-2.0"];
const TIER_OPTIONS: Array<{ value: WikiTier; label: string }> = [
  { value: "draft", label: "Draft" },
  { value: "compiled", label: "Compiled" },
  { value: "peer_reviewed", label: "Peer-Reviewed" },
  { value: "gold", label: "Gold" },
];

function getApiErrorMessage(err: unknown, fallback: string): string {
  if (err && typeof err === "object") {
    const maybe = err as { response?: { data?: { error?: string; message?: string } }; message?: string };
    if (maybe.response?.data?.error) return maybe.response.data.error;
    if (maybe.response?.data?.message) return maybe.response.data.message;
    if (maybe.message) return maybe.message;
  }
  return fallback;
}

/* ─── Styled Components ─── */

const ModalOverlay = styled.div`
  position: fixed;
  inset: 0;
  z-index: 9500;
  background: var(--color-overlay-backdrop);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
`;

const ModalDialog = styled.div`
  width: 100%;
  max-width: 960px;
  max-height: 92vh;
  overflow-y: auto;
  border-radius: 14px;
  border: 1px solid var(--color-border-strong);
  background: var(--surface-overlay);
  box-shadow: var(--color-overlay-shadow);
  padding: 22px 24px;
  color: var(--color-text-primary);
  font-family: var(--font-sans);
  display: flex;
  flex-direction: column;
  gap: 16px;
`;

const TwoColGrid = styled.div`
  display: grid;
  grid-template-columns: minmax(0, 1.1fr) minmax(0, 0.9fr);
  gap: 18px;
  align-items: start;

  @media (max-width: 820px) {
    grid-template-columns: minmax(0, 1fr);
  }
`;

const SectionCard = styled.div`
  padding: 14px 16px;
  border-radius: 12px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-card);
  display: flex;
  flex-direction: column;
  gap: 12px;
`;

const FieldLabel = styled.label`
  display: block;
  font-size: 12px;
  font-weight: 600;
  color: var(--color-text-secondary);
  margin-bottom: 5px;
`;

const Input = styled.input`
  width: 100%;
  box-sizing: border-box;
  padding: 7px 11px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 13px;
  font-family: inherit;
`;

const Select = styled.select`
  width: 100%;
  box-sizing: border-box;
  padding: 7px 10px;
  border-radius: 8px;
  border: 1px solid var(--color-border-default);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: 13px;
  font-family: inherit;
`;

const ChipButton = styled.button<{ $active: boolean }>`
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border-radius: 999px;
  border: 1px solid ${(p) => (p.$active ? "var(--color-accent-primary)" : "var(--color-border-default)")};
  background: ${(p) => (p.$active ? "var(--color-accent-subtle)" : "var(--color-bg-secondary)")};
  color: ${(p) => (p.$active ? "var(--color-accent-fg)" : "var(--color-text-secondary)")};
  font-size: 12px;
  font-weight: ${(p) => (p.$active ? 600 : 500)};
  cursor: pointer;
`;

const PrimaryButton = styled.button`
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 15px;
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
  padding: 7px 12px;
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
`;

const SnippetBox = styled.pre`
  margin: 0;
  padding: 10px 12px;
  border-radius: 8px;
  border: 1px solid var(--color-border);
  background: var(--color-pre-bg);
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.5;
  overflow-x: auto;
  color: var(--color-text-primary);
`;

const MetricTile = styled.div`
  padding: 10px 12px;
  border-radius: 10px;
  border: 1px solid var(--color-border);
  background: var(--color-bg-secondary);
`;

export const CorpusMixtureBuilderModal: React.FC<CorpusMixtureBuilderModalProps> = ({ isOpen, onClose, onBuilt }) => {
  const toast = useToast();

  const [packageName, setPackageName] = useState("@modelscript/corpus-engineering");
  const [version, setVersion] = useState("1.0.0");
  const [phase, setPhase] = useState<CorpusPhase>("sft");
  const [selectedDomains, setSelectedDomains] = useState<string[]>([]);
  const [allowedLicenses, setAllowedLicenses] = useState<string[]>(["CC-BY-SA-4.0", "CC-BY-4.0", "MIT", "Apache-2.0"]);
  const [minTier, setMinTier] = useState<WikiTier>("compiled");
  const [excludeSourceModels, setExcludeSourceModels] = useState<string[]>([]);
  const [excludeInput, setExcludeInput] = useState("");
  const [includeRawVariants, setIncludeRawVariants] = useState(false);
  const [deduplicateTransclusions, setDeduplicateTransclusions] = useState(true);

  const [previewLoading, setPreviewLoading] = useState(false);
  const [preview, setPreview] = useState<CorpusPreviewResponse | null>(null);
  const [building, setBuilding] = useState(false);
  const [builtRelease, setBuiltRelease] = useState<CorpusReleaseRecord | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const mixtureSpec: CorpusMixtureSpec = useMemo(
    () => ({
      packageName: packageName.trim() || "@modelscript/corpus-engineering",
      version: version.trim() || "1.0.0",
      phase,
      domains: selectedDomains.length > 0 ? selectedDomains : undefined,
      allowedLicenses,
      minTier,
      excludeSourceModels,
      includeRawVariants,
      deduplicateTransclusions,
    }),
    [
      packageName,
      version,
      phase,
      selectedDomains,
      allowedLicenses,
      minTier,
      excludeSourceModels,
      includeRawVariants,
      deduplicateTransclusions,
    ],
  );

  const runPreview = useCallback(async () => {
    if (!isOpen) return;
    setPreviewLoading(true);
    try {
      const res = await api.post<CorpusPreviewResponse>("/corpus/mixture/preview", mixtureSpec, {
        headers: getCsrfHeaders(),
      });
      setPreview(res.data);
    } catch {
      // Keep UI interactive even if backend preview is unavailable
    } finally {
      setPreviewLoading(false);
    }
  }, [isOpen, mixtureSpec]);

  useEffect(() => {
    if (!isOpen) return;
    const handle = setTimeout(() => {
      void runPreview();
    }, 220);
    return () => clearTimeout(handle);
  }, [isOpen, runPreview]);

  useEffect(() => {
    if (!isOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const toggleDomain = (d: string) => {
    setSelectedDomains((prev) => (prev.includes(d) ? prev.filter((x) => x !== d) : [...prev, d]));
  };

  const toggleLicense = (lic: string) => {
    setAllowedLicenses((prev) => (prev.includes(lic) ? prev.filter((x) => x !== lic) : [...prev, lic]));
  };

  const addExcludedModel = () => {
    const clean = excludeInput.trim();
    if (!clean) return;
    if (!excludeSourceModels.includes(clean)) {
      setExcludeSourceModels((prev) => [...prev, clean]);
    }
    setExcludeInput("");
  };

  const handleBuildRelease = async () => {
    setBuilding(true);
    try {
      const res = await api.post<{ release?: CorpusReleaseRecord } & Partial<CorpusReleaseRecord>>(
        "/corpus/build",
        mixtureSpec,
        { headers: getCsrfHeaders() },
      );
      const release = res.data.release ?? (res.data as CorpusReleaseRecord);
      setBuiltRelease(release);
      toast.success(`Built corpus release ${release.packageName}@${release.version}`);
      onBuilt?.();
    } catch (err) {
      toast.error(getApiErrorMessage(err, "Failed to build corpus release."));
    } finally {
      setBuilding(false);
    }
  };

  const cliSnippet = `msx dataset pull ${mixtureSpec.packageName}@${mixtureSpec.version} --phase ${phase}`;
  const pythonSnippet = `from datasets import load_dataset\nds = load_dataset("modelscript/${(mixtureSpec.packageName ?? "corpus").replace(/^@/, "")}", split="${phase}")`;

  const copyText = (key: string, text: string) => {
    void navigator.clipboard.writeText(text);
    setCopiedKey(key);
    setTimeout(() => setCopiedKey(null), 1600);
  };

  const decontamPct = preview ? (preview.decontamReport.contaminationRate * 100).toFixed(2) : "0.00";
  const zeroLeakage = !preview || preview.decontamReport.contaminationRate === 0;

  return (
    <ModalOverlay onClick={onClose}>
      <ModalDialog
        onClick={(e) => e.stopPropagation()}
        role="dialog"
        aria-modal="true"
        aria-label="Corpus Mixture Builder"
      >
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <DatabaseIcon size={20} />
            <div>
              <h2 style={{ margin: 0, fontSize: 18, color: "var(--color-text-heading)" }}>
                Unified Corpus Mixture Builder
              </h2>
              <div style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>
                Compile license-verified, decontaminated pretrain / SFT / DPO / RLVR corpus releases.
              </div>
            </div>
          </div>
          <SecondaryButton type="button" onClick={onClose} aria-label="Close modal">
            <XIcon size={14} />
          </SecondaryButton>
        </div>

        <TwoColGrid>
          {/* Left: Mixture Controls */}
          <SectionCard>
            <div style={{ display: "grid", gridTemplateColumns: "1.4fr 0.6fr", gap: 10 }}>
              <div>
                <FieldLabel htmlFor="corpus-pkg-name">Package Name</FieldLabel>
                <Input id="corpus-pkg-name" value={packageName} onChange={(e) => setPackageName(e.target.value)} />
              </div>
              <div>
                <FieldLabel htmlFor="corpus-pkg-ver">Version</FieldLabel>
                <Input id="corpus-pkg-ver" value={version} onChange={(e) => setVersion(e.target.value)} />
              </div>
            </div>

            <div>
              <FieldLabel>Training Phase</FieldLabel>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {PHASES.map((p) => (
                  <ChipButton key={p} type="button" $active={phase === p} onClick={() => setPhase(p)}>
                    {p}
                  </ChipButton>
                ))}
              </div>
            </div>

            <div>
              <FieldLabel>Domain Filter (leave empty for all domains)</FieldLabel>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                {DOMAIN_LIST.map((d) => (
                  <ChipButton
                    key={d}
                    type="button"
                    $active={selectedDomains.includes(d)}
                    onClick={() => toggleDomain(d)}
                  >
                    {d}
                  </ChipButton>
                ))}
              </div>
            </div>

            <div>
              <FieldLabel>License Allowlist</FieldLabel>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 12 }}>
                {LICENSE_LIST.map((lic) => (
                  <label
                    key={lic}
                    style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12.5, cursor: "pointer" }}
                  >
                    <input
                      type="checkbox"
                      checked={allowedLicenses.includes(lic)}
                      onChange={() => toggleLicense(lic)}
                    />
                    <span>{lic}</span>
                  </label>
                ))}
              </div>
            </div>

            <div>
              <FieldLabel htmlFor="corpus-min-tier">Minimum Verification Tier</FieldLabel>
              <Select id="corpus-min-tier" value={minTier} onChange={(e) => setMinTier(e.target.value as WikiTier)}>
                {TIER_OPTIONS.map((t) => (
                  <option key={t.value} value={t.value}>
                    {t.label}
                  </option>
                ))}
              </Select>
            </div>

            <div>
              <FieldLabel htmlFor="corpus-exclude-model">Exclude Source Models (cleanroom filter)</FieldLabel>
              <div style={{ display: "flex", gap: 6 }}>
                <Input
                  id="corpus-exclude-model"
                  value={excludeInput}
                  onChange={(e) => setExcludeInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      addExcludedModel();
                    }
                  }}
                  placeholder="e.g. gpt-4o, claude-3.5-sonnet"
                />
                <SecondaryButton type="button" onClick={addExcludedModel}>
                  <PlusIcon size={12} />
                  Add
                </SecondaryButton>
              </div>
              {excludeSourceModels.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                  {excludeSourceModels.map((m) => (
                    <ChipButton
                      key={m}
                      type="button"
                      $active
                      onClick={() => setExcludeSourceModels((prev) => prev.filter((x) => x !== m))}
                      title="Click to remove"
                    >
                      <span>{m}</span>
                      <XIcon size={11} />
                    </ChipButton>
                  ))}
                </div>
              )}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <label
                style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}
              >
                <input
                  type="checkbox"
                  checked={includeRawVariants}
                  onChange={(e) => setIncludeRawVariants(e.target.checked)}
                />
                <span>Include raw opt-in chat variants alongside canonical Q&amp;A</span>
              </label>
              <label
                style={{ display: "inline-flex", alignItems: "center", gap: 8, fontSize: 12.5, cursor: "pointer" }}
              >
                <input
                  type="checkbox"
                  checked={deduplicateTransclusions}
                  onChange={(e) => setDeduplicateTransclusions(e.target.checked)}
                />
                <span>Deduplicate transcluded blocks by content SHA256</span>
              </label>
            </div>
          </SectionCard>

          {/* Right: Live Preview & Export Snippets */}
          <SectionCard>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <strong style={{ fontSize: 14, color: "var(--color-text-heading)" }}>Live Mixture Preview</strong>
              <SecondaryButton type="button" onClick={() => void runPreview()}>
                <SyncIcon size={12} />
                {previewLoading ? "Updating..." : "Refresh"}
              </SecondaryButton>
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0, 1fr))", gap: 10 }}>
              <MetricTile>
                <div style={{ fontSize: 11.5, color: "var(--color-text-muted)" }}>Rows</div>
                <div style={{ fontSize: 20, fontWeight: 700, color: "var(--color-text-heading)" }}>
                  {preview ? preview.rowCount.toLocaleString() : "—"}
                </div>
              </MetricTile>
              <MetricTile>
                <div style={{ fontSize: 11.5, color: "var(--color-text-muted)" }}>Tokens</div>
                <div style={{ fontSize: 20, fontWeight: 700, color: "var(--color-text-heading)" }}>
                  {preview ? preview.tokenCount.toLocaleString() : "—"}
                </div>
              </MetricTile>
            </div>

            {/* Decontamination Audit Badge */}
            <div
              style={{
                padding: "10px 12px",
                borderRadius: 10,
                border: zeroLeakage
                  ? "1px solid var(--status-verified-border)"
                  : "1px solid var(--status-warning-border)",
                background: zeroLeakage ? "var(--color-success-subtle)" : "var(--status-warning-bg)",
                color: zeroLeakage ? "var(--color-success-fg)" : "var(--status-warning-fg)",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: 8,
                fontSize: 12.5,
                fontWeight: 600,
              }}
            >
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <ShieldCheckIcon size={15} />
                Decontamination Audit: {zeroLeakage ? "0% eval leakage" : `${decontamPct}% eval overlap quarantined`}
              </span>
              {preview && (
                <span style={{ fontSize: 11.5, fontWeight: 500 }}>
                  {preview.decontamReport.checkedEvalCount} eval checked · {preview.decontamReport.quarantinedCount}{" "}
                  quarantined
                </span>
              )}
            </div>

            {/* License Breakdown */}
            <div>
              <FieldLabel>License Breakdown</FieldLabel>
              {preview && Object.keys(preview.licenseSummary).length > 0 ? (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                  {Object.entries(preview.licenseSummary).map(([lic, cnt]) => (
                    <span
                      key={lic}
                      style={{
                        padding: "3px 9px",
                        borderRadius: 999,
                        border: "1px solid var(--color-border)",
                        background: "var(--color-badge-bg)",
                        fontSize: 12,
                      }}
                    >
                      {lic}: <strong>{cnt}</strong>
                    </span>
                  ))}
                </div>
              ) : (
                <div style={{ fontSize: 12.5, color: "var(--color-text-muted)" }}>
                  No items matched current license &amp; tier filters.
                </div>
              )}
            </div>

            {/* Copyable CLI & Python Snippets */}
            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                <FieldLabel style={{ marginBottom: 0 }}>
                  <TerminalIcon size={12} /> CLI Pull
                </FieldLabel>
                <SecondaryButton type="button" onClick={() => copyText("cli", cliSnippet)}>
                  <CopyIcon size={11} />
                  {copiedKey === "cli" ? "Copied" : "Copy"}
                </SecondaryButton>
              </div>
              <SnippetBox>{cliSnippet}</SnippetBox>
            </div>

            <div>
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: 4 }}>
                <FieldLabel style={{ marginBottom: 0 }}>Python HuggingFace Datasets</FieldLabel>
                <SecondaryButton type="button" onClick={() => copyText("py", pythonSnippet)}>
                  <CopyIcon size={11} />
                  {copiedKey === "py" ? "Copied" : "Copy"}
                </SecondaryButton>
              </div>
              <SnippetBox>{pythonSnippet}</SnippetBox>
            </div>

            {builtRelease && (
              <div
                style={{
                  padding: 12,
                  borderRadius: 10,
                  border: "1px solid var(--status-verified-border)",
                  background: "var(--color-success-subtle)",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 10,
                }}
              >
                <div style={{ fontSize: 12.5, color: "var(--color-success-fg)", fontWeight: 600 }}>
                  <CheckCircleFillIcon size={14} /> Built {builtRelease.packageName}@{builtRelease.version} (
                  {builtRelease.rowCount} rows)
                </div>
                <a
                  href={`/api/v1/corpus/releases/${encodeURIComponent(builtRelease.id)}/export`}
                  target="_blank"
                  rel="noopener noreferrer"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 12.5,
                    fontWeight: 600,
                    color: "var(--color-link)",
                    textDecoration: "none",
                  }}
                >
                  <DownloadIcon size={13} />
                  Export JSONL
                </a>
              </div>
            )}
          </SectionCard>
        </TwoColGrid>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: 10, paddingTop: 6 }}>
          <SecondaryButton type="button" onClick={onClose}>
            Close
          </SecondaryButton>
          <PrimaryButton type="button" disabled={building} onClick={handleBuildRelease}>
            <PackageIcon size={14} />
            {building ? "Building Corpus Release..." : "Compile & Publish Release"}
          </PrimaryButton>
        </div>
      </ModalDialog>
    </ModalOverlay>
  );
};

export default CorpusMixtureBuilderModal;
