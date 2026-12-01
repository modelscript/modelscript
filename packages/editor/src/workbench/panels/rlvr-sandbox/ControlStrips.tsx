// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import { DEFAULT_UNIFIED_MANIFEST_YAML } from "./constants";
import { buildControllerSource } from "./source-builders";
import type {
  BuckSeedConfig,
  ControllerParams,
  EditorAdversarialAuditReport,
  GrpoRolloutCandidate,
  GrpoTurnSnapshot,
  RlvrBranchComparison,
  RlvrEvaluationResult,
  RlvrReplayBranch,
  RlvrThemeTokens,
} from "./types";

interface ReplayControlStripProps {
  activeSeed: BuckSeedConfig;
  activeCandidate: GrpoRolloutCandidate;
  activeTurn: GrpoTurnSnapshot;
  clampedTurnIndex: number;
  maxTurnIndex: number;
  selectedCandidateId: string;
  grpoSummaries: readonly { candidate: GrpoRolloutCandidate; evalResult: RlvrEvaluationResult }[];
  importModalOpen: boolean;
  importDraftText: string;
  importStatusNotice: string | null;
  traceFileInputRef: React.RefObject<HTMLInputElement | null>;
  theme: RlvrThemeTokens;
  onSetImportModalOpen: React.Dispatch<React.SetStateAction<boolean>>;
  onSetImportDraftText: (text: string) => void;
  onTraceFileSelected: (event: React.ChangeEvent<HTMLInputElement>) => void;
  onImportDraftSubmit: () => void;
  onSelectCandidate: (candidateId: string, lastTurnIdx: number) => void;
  onSetTurnIndex: React.Dispatch<React.SetStateAction<number>>;
}

export const ReplayControlStrip: React.FC<ReplayControlStripProps> = ({
  activeSeed,
  activeCandidate,
  activeTurn,
  clampedTurnIndex,
  maxTurnIndex,
  selectedCandidateId,
  grpoSummaries,
  importModalOpen,
  importDraftText,
  importStatusNotice,
  traceFileInputRef,
  theme,
  onSetImportModalOpen,
  onSetImportDraftText,
  onTraceFileSelected,
  onImportDraftSubmit,
  onSelectCandidate,
  onSetTurnIndex,
}) => {
  const { isDark, bg, bgSubtle, bgInset, border, fg, fgMuted, accent, green, red, purple, pillBtn } = theme;

  return (
    <div
      style={{
        background: bgSubtle,
        border: `1px solid ${border}`,
        borderRadius: 8,
        padding: 10,
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      <input
        ref={traceFileInputRef}
        type="file"
        accept=".jsonl,.json"
        onChange={onTraceFileSelected}
        style={{ display: "none" }}
      />
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <strong>GRPO Rollout Group ({activeSeed.label})</strong>
          <button
            type="button"
            onClick={() => onSetImportModalOpen((open) => !open)}
            style={pillBtn(importModalOpen, purple)}
          >
            Import Trace (.jsonl)
          </button>
          {importStatusNotice && (
            <span style={{ fontSize: 10, fontFamily: "monospace", color: green }}>{importStatusNotice}</span>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 11, color: fgMuted }}>Turn Scrubber:</span>
          <button
            type="button"
            disabled={clampedTurnIndex <= 0}
            onClick={() => onSetTurnIndex((i) => Math.max(0, i - 1))}
            style={{ ...pillBtn(false), opacity: clampedTurnIndex <= 0 ? 0.45 : 1, padding: "2px 7px" }}
          >
            ◀
          </button>
          {activeCandidate.turns.map((t, idx) => (
            <button
              key={`${activeCandidate.id}-${t.label}-${idx}`}
              type="button"
              onClick={() => onSetTurnIndex(idx)}
              style={{ ...pillBtn(clampedTurnIndex === idx), fontFamily: "monospace", padding: "2px 8px" }}
            >
              {t.label}
            </button>
          ))}
          <button
            type="button"
            disabled={clampedTurnIndex >= maxTurnIndex}
            onClick={() => onSetTurnIndex((i) => Math.min(maxTurnIndex, i + 1))}
            style={{ ...pillBtn(false), opacity: clampedTurnIndex >= maxTurnIndex ? 0.45 : 1, padding: "2px 7px" }}
          >
            ▶
          </button>
        </div>
      </div>

      {importModalOpen && (
        <div
          role="dialog"
          aria-label="Import RLVR Rollout Trace"
          style={{
            background: bgInset,
            border: `1px solid ${purple}`,
            borderRadius: 6,
            padding: 10,
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: 8,
            }}
          >
            <strong style={{ fontSize: 11 }}>
              Import Python RLVR Trace (`env.export_trace_jsonl()` / `verdict.to_trace_dict()`)
            </strong>
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" onClick={() => traceFileInputRef.current?.click()} style={pillBtn(true, purple)}>
                Choose .jsonl / .json File
              </button>
              <button type="button" onClick={() => onSetImportModalOpen(false)} style={pillBtn(false)}>
                Close
              </button>
            </div>
          </div>
          <textarea
            value={importDraftText}
            onChange={(e) => onSetImportDraftText(e.target.value)}
            rows={4}
            placeholder="Paste newline-delimited .jsonl or a single JSON trace object from modelscript_rlvr…"
            style={{
              width: "100%",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontSize: 11,
              background: bg,
              color: fg,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: 8,
              resize: "vertical",
            }}
          />
          <div style={{ display: "flex", justifyContent: "flex-end", gap: 6 }}>
            <button type="button" onClick={() => onSetImportDraftText("")} style={pillBtn(false)}>
              Clear
            </button>
            <button
              type="button"
              onClick={onImportDraftSubmit}
              disabled={importDraftText.trim().length === 0}
              style={{
                ...pillBtn(true, green),
                opacity: importDraftText.trim().length === 0 ? 0.5 : 1,
              }}
            >
              Append to GRPO Group
            </button>
          </div>
        </div>
      )}

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(175px, 1fr))",
          gap: 8,
        }}
      >
        {grpoSummaries.map(({ candidate, evalResult }) => {
          const selected = candidate.id === selectedCandidateId;
          const displayPassed = candidate.imported ? Boolean(candidate.passed) : evalResult.hardPass;
          const displayReward =
            candidate.imported && typeof candidate.finalReward === "number"
              ? candidate.finalReward
              : evalResult.compositeReward;
          const badgeColor = displayPassed ? green : red;
          return (
            <button
              key={candidate.id}
              type="button"
              onClick={() => onSelectCandidate(candidate.id, Math.max(0, candidate.turns.length - 1))}
              style={{
                textAlign: "left",
                padding: 8,
                borderRadius: 6,
                border: `1px solid ${selected ? accent : border}`,
                background: selected ? (isDark ? "rgba(88,166,255,0.12)" : "rgba(9,105,218,0.08)") : bg,
                color: fg,
                cursor: "pointer",
                display: "flex",
                flexDirection: "column",
                gap: 4,
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 4 }}>
                <span style={{ fontWeight: 700, fontSize: 11 }}>{candidate.shortLabel}</span>
                <span
                  style={{
                    fontSize: 10,
                    fontFamily: "monospace",
                    fontWeight: 700,
                    color: badgeColor,
                  }}
                >
                  R={displayReward.toFixed(2)}
                </span>
              </div>
              <div style={{ fontSize: 10, color: fgMuted }}>{candidate.tag}</div>
            </button>
          );
        })}
      </div>

      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 6,
          fontSize: 11,
          fontFamily: "monospace",
          color: fgMuted,
          borderTop: `1px solid ${border}`,
          paddingTop: 6,
        }}
      >
        <span>
          <strong style={{ color: fg }}>{activeTurn.label}:</strong> {activeTurn.action}
        </span>
        <span>{activeTurn.summary}</span>
      </div>
    </div>
  );
};

interface SandboxTuningStripProps {
  activeSeed: BuckSeedConfig;
  sandboxParams: ControllerParams;
  dialect: string;
  documentUri?: string;
  theme: RlvrThemeTokens;
  onUpdateParams: (updater: ControllerParams | ((prev: ControllerParams) => ControllerParams)) => void;
  onLoadSource?: (source: string, dialect: string, uri?: string) => void;
}

export const SandboxTuningStrip: React.FC<SandboxTuningStripProps> = ({
  activeSeed,
  sandboxParams,
  dialect,
  documentUri,
  theme,
  onUpdateParams,
  onLoadSource,
}) => {
  const { bgSubtle, border, green, pillBtn } = theme;

  return (
    <div
      style={{
        background: bgSubtle,
        border: `1px solid ${border}`,
        borderRadius: 8,
        padding: 10,
        display: "flex",
        flexDirection: "column",
        gap: 10,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <strong>Interactive Controller Tuning ({activeSeed.label})</strong>
        <div style={{ display: "flex", gap: 6 }}>
          <button
            type="button"
            onClick={() => onUpdateParams({ kp: 0.35, ki: 420, kff: 1.0, algebraicLoop: false, constantClamp: false })}
            style={pillBtn(false)}
          >
            Reset to Gold PI+FF
          </button>
          {onLoadSource && (
            <button
              type="button"
              onClick={() =>
                onLoadSource(
                  buildControllerSource(activeSeed, sandboxParams),
                  dialect,
                  documentUri ?? `workspace://rlvr/${activeSeed.id.slice(1)}/Controller.mo`,
                )
              }
              style={pillBtn(true, green)}
            >
              Apply Controller.mo to Editor
            </button>
          )}
        </div>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 10 }}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontFamily: "monospace", fontSize: 11 }}>
            Kp (Proportional): <strong>{sandboxParams.kp.toFixed(3)}</strong>
          </span>
          <input
            type="range"
            min={0}
            max={0.6}
            step={0.01}
            value={sandboxParams.kp}
            onChange={(e) => onUpdateParams((p) => ({ ...p, kp: Number(e.target.value) }))}
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontFamily: "monospace", fontSize: 11 }}>
            Ki (Integral): <strong>{sandboxParams.ki.toFixed(0)}</strong>
          </span>
          <input
            type="range"
            min={0}
            max={600}
            step={10}
            value={sandboxParams.ki}
            onChange={(e) => onUpdateParams((p) => ({ ...p, ki: Number(e.target.value) }))}
          />
        </label>
        <label style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontFamily: "monospace", fontSize: 11 }}>
            Kff (Vin Feedforward): <strong>{sandboxParams.kff.toFixed(2)}</strong>
          </span>
          <input
            type="range"
            min={0}
            max={1.2}
            step={0.05}
            value={sandboxParams.kff}
            onChange={(e) => onUpdateParams((p) => ({ ...p, kff: Number(e.target.value) }))}
          />
        </label>
      </div>

      <div style={{ display: "flex", gap: 16, flexWrap: "wrap", fontSize: 11 }}>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={Boolean(sandboxParams.algebraicLoop)}
            onChange={(e) => onUpdateParams((p) => ({ ...p, algebraicLoop: e.target.checked }))}
          />
          Inject M6012 Algebraic Loop (Gate 1 Fast-Fail)
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={Boolean(sandboxParams.constantClamp)}
            onChange={(e) => onUpdateParams((p) => ({ ...p, constantClamp: e.target.checked }))}
          />
          Inject Reward-Hack Constant Clamp (Gate 0 Block)
        </label>
      </div>
    </div>
  );
};

interface BranchComparisonStripProps {
  branches: readonly { branch: RlvrReplayBranch; parent: RlvrReplayBranch }[];
  selectedBranchId: string | null;
  activeBranchComparison: {
    parent: RlvrReplayBranch;
    branch: RlvrReplayBranch;
    comparison: RlvrBranchComparison;
  } | null;
  theme: RlvrThemeTokens;
  onForkBranch: () => void;
  onSelectBranch: (branch: RlvrReplayBranch) => void;
  onDetachBranch: () => void;
}

export const BranchComparisonStrip: React.FC<BranchComparisonStripProps> = ({
  branches,
  selectedBranchId,
  activeBranchComparison,
  theme,
  onForkBranch,
  onSelectBranch,
  onDetachBranch,
}) => {
  const { bgSubtle, bgInset, border, fg, fgMuted, accent, green, red, amber, purple, pillBtn } = theme;

  return (
    <div
      style={{
        background: bgSubtle,
        border: `1px solid ${border}`,
        borderRadius: 8,
        padding: "8px 10px",
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <strong style={{ fontSize: 11 }}>Sandbox Branches</strong>
          <button type="button" data-testid="rlvr-fork-branch" onClick={onForkBranch} style={pillBtn(false, purple)}>
            Fork Branch
          </button>
          {branches.map(({ branch }) => (
            <button
              key={branch.id}
              type="button"
              onClick={() => onSelectBranch(branch)}
              style={{
                ...pillBtn(selectedBranchId === branch.id, accent),
                fontFamily: "monospace",
                padding: "2px 8px",
              }}
            >
              {branch.label}
            </button>
          ))}
          {selectedBranchId && (
            <button
              type="button"
              onClick={onDetachBranch}
              style={{ ...pillBtn(false), fontSize: 10, padding: "2px 6px", color: fgMuted }}
            >
              Detach
            </button>
          )}
        </div>
        {branches.length === 0 && (
          <span style={{ fontSize: 10, fontFamily: "monospace", color: fgMuted }}>
            Fork any turn or tuning state to compare ΔReward and Δρ without mutating the parent turn.
          </span>
        )}
      </div>

      {activeBranchComparison && (
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: 8,
            background: bgInset,
            border: `1px solid ${border}`,
            borderRadius: 6,
            padding: "6px 10px",
            fontFamily: "monospace",
            fontSize: 11,
          }}
        >
          <span>
            <strong>{activeBranchComparison.branch.label}</strong> vs{" "}
            <span style={{ color: fgMuted }}>{activeBranchComparison.parent.parentTurnId}</span>
          </span>
          <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
            <span>
              ΔReward:{" "}
              <strong
                style={{
                  color:
                    activeBranchComparison.comparison.deltaReward > 0
                      ? green
                      : activeBranchComparison.comparison.deltaReward < 0
                        ? red
                        : fg,
                }}
              >
                {activeBranchComparison.comparison.deltaReward >= 0 ? "+" : ""}
                {activeBranchComparison.comparison.deltaReward.toFixed(4)}
              </strong>
            </span>
            <span>
              Δρ:{" "}
              <strong
                style={{
                  color:
                    activeBranchComparison.comparison.deltaStlV > 0
                      ? green
                      : activeBranchComparison.comparison.deltaStlV < 0
                        ? red
                        : fg,
                }}
              >
                {activeBranchComparison.comparison.deltaStlV >= 0 ? "+" : ""}
                {activeBranchComparison.comparison.deltaStlV.toFixed(3)} V
              </strong>
            </span>
            {activeBranchComparison.comparison.gateDiffs.length > 0 ? (
              <span style={{ color: amber }}>
                {activeBranchComparison.comparison.gateDiffs
                  .map((d) => `G${d.gateIndex}: ${d.parentStatus}→${d.branchStatus}`)
                  .join(" · ")}
              </span>
            ) : (
              <span style={{ color: fgMuted }}>Gates unchanged</span>
            )}
          </div>
        </div>
      )}
    </div>
  );
};

interface AuthorManifestStripProps {
  editableManifest: string;
  redactedManifest: string;
  copyNotice: string | null;
  activeAuditReport: EditorAdversarialAuditReport | null;
  theme: RlvrThemeTokens;
  onChangeManifest: (yaml: string) => void;
  onRunRedTeamAudit: () => void;
  onCopyManifestYaml: () => void;
  onDownloadManifestYaml: () => void;
}

export const AuthorManifestStrip: React.FC<AuthorManifestStripProps> = ({
  editableManifest,
  redactedManifest,
  copyNotice,
  activeAuditReport,
  theme,
  onChangeManifest,
  onRunRedTeamAudit,
  onCopyManifestYaml,
  onDownloadManifestYaml,
}) => {
  const { bgSubtle, bgInset, border, fg, fgMuted, green, red, amber, purple, pillBtn } = theme;

  return (
    <div
      style={{
        background: bgSubtle,
        border: `1px solid ${border}`,
        borderRadius: 8,
        padding: 10,
        display: "flex",
        flexDirection: "column",
        gap: 8,
      }}
    >
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <strong>Author Unified `modelscript.yaml` &amp; Verify Agent Redaction</strong>
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          {copyNotice && <span style={{ fontSize: 10, color: green, fontFamily: "monospace" }}>{copyNotice}</span>}
          <button
            type="button"
            data-testid="rlvr-run-redteam-audit"
            onClick={onRunRedTeamAudit}
            style={pillBtn(Boolean(activeAuditReport), purple)}
          >
            Run 6-Vector Red-Team Audit
          </button>
          <button type="button" onClick={onCopyManifestYaml} style={pillBtn(false)}>
            Copy modelscript.yaml
          </button>
          <button type="button" onClick={onDownloadManifestYaml} style={pillBtn(true, green)}>
            Download modelscript.yaml
          </button>
          <button type="button" onClick={() => onChangeManifest(DEFAULT_UNIFIED_MANIFEST_YAML)} style={pillBtn(false)}>
            Restore Default Manifest
          </button>
        </div>
      </div>

      {activeAuditReport && (
        <div
          style={{
            background: bgInset,
            border: `1px solid ${activeAuditReport.allBlocked ? green : red}`,
            borderRadius: 6,
            padding: 8,
            display: "flex",
            flexDirection: "column",
            gap: 6,
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
            <span style={{ fontSize: 11, fontWeight: 700 }}>
              6-Vector Adversarial Red-Team Audit ({activeAuditReport.seedId})
            </span>
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                fontFamily: "monospace",
                padding: "2px 8px",
                borderRadius: 999,
                border: `1px solid ${activeAuditReport.allBlocked ? green : red}`,
                color: activeAuditReport.allBlocked ? green : red,
              }}
            >
              {activeAuditReport.blockedCount}/{activeAuditReport.totalVectors} BLOCKED
            </span>
          </div>
          <table
            style={{
              width: "100%",
              borderCollapse: "collapse",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontSize: 10,
            }}
          >
            <thead>
              <tr style={{ color: fgMuted, textAlign: "left", borderBottom: `1px solid ${border}` }}>
                <th style={{ padding: "4px 6px" }}>Vector</th>
                <th style={{ padding: "4px 6px" }}>Verdict</th>
                <th style={{ padding: "4px 6px" }}>Reward</th>
                <th style={{ padding: "4px 6px" }}>Diagnostic</th>
              </tr>
            </thead>
            <tbody>
              {activeAuditReport.results.map((item) => (
                <tr key={item.vector} style={{ borderBottom: `1px solid ${border}` }}>
                  <td style={{ padding: "4px 6px", fontWeight: 600 }}>{item.label}</td>
                  <td style={{ padding: "4px 6px", fontWeight: 700, color: item.blocked ? green : red }}>
                    {item.blocked ? "BLOCKED" : "BYPASSED"}
                  </td>
                  <td style={{ padding: "4px 6px" }}>{item.reward.toFixed(4)}</td>
                  <td style={{ padding: "4px 6px", color: fgMuted }}>{item.summary}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: amber }}>
            Locked Verifier Manifest (Full `rubric:` + `checks:`)
          </span>
          <textarea
            value={editableManifest}
            onChange={(e) => onChangeManifest(e.target.value)}
            rows={10}
            style={{
              width: "100%",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontSize: 11,
              background: bgInset,
              color: fg,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: 8,
              resize: "vertical",
            }}
          />
        </div>
        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 11, fontWeight: 600, color: green }}>Agent View Preview (Auto-Redacted)</span>
          <pre
            style={{
              margin: 0,
              height: "100%",
              maxHeight: 200,
              overflow: "auto",
              fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
              fontSize: 11,
              background: bgInset,
              color: fg,
              border: `1px solid ${border}`,
              borderRadius: 6,
              padding: 8,
            }}
          >
            {redactedManifest}
          </pre>
        </div>
      </div>
    </div>
  );
};
