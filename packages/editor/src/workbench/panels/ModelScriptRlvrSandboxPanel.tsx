// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ModelScript RLVR Sandbox Panel for `@modelscript/editor`.
 *
 * Implements an interactive Reinforcement Learning with Verifiable Rewards (RLVR)
 * workbench for physics-grounded Modelica controller synthesis:
 *   1. Mode Switcher: GRPO Rollout Replay, Interactive Sandbox (Tune / Test), Author & Anti-Hack Harness
 *   2. Procedural Seed Selector (`#4821`, `#7104`, `#9033`)
 *   3. Split Workspace File Tree: Agent View (Public) vs. Hidden Verifier Harness (Locked)
 *      with automatic manifest redaction (`rubric:` and `checks:` stripped in Agent View)
 *   4. GRPO Group Selector (Gold PI+FF, Underdamped PI, M6012 Algebraic Loop, Reward-Hack Constant Clamp)
 *      + multi-turn scrubber (`T1..T4`)
 *   5. Live HiDPI `<canvas>` trajectory plotter with nominal `V_out(t)`, shaded ±15% `(L, C)`
 *      ConstrainedZonotope corner envelope, hidden load-step marker, and STL safety boundaries
 *   6. 4-Gate Fast-Fail Verifier Ladder + copyable Python `modelscript-rlvr` SDK snippet
 */

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_LOCKFILE_JSON,
  DEFAULT_UNIFIED_MANIFEST_YAML,
  DEFAULT_WORKER_TIMEOUT_MS,
  GRPO_ROLLOUT_CANDIDATES,
  RLVR_PROCEDURAL_SEEDS,
} from "./rlvr-sandbox/constants";
import {
  AuthorManifestStrip,
  BranchComparisonStrip,
  ReplayControlStrip,
  SandboxTuningStrip,
} from "./rlvr-sandbox/ControlStrips";
import {
  compareRlvrBranches,
  createRlvrBranch,
  evaluateRlvrGates,
  redactManifestYamlForAgent,
  runEditorAdversarialAudit,
} from "./rlvr-sandbox/simulation";
import {
  buildAgentPromptMarkdown,
  buildControllerSource,
  buildHiddenHarnessSource,
  buildPublicPlantSource,
  buildPythonRlvrSdkSnippet,
} from "./rlvr-sandbox/source-builders";
import { parseImportedRlvrTraceJsonl } from "./rlvr-sandbox/trace-parser";
import { TrajectoryPlotter, VerifierLadder } from "./rlvr-sandbox/TrajectoryPlotter";
import type {
  BuckSeedConfig,
  ControllerParams,
  EditorAdversarialAuditReport,
  GrpoRolloutCandidate,
  ImportedRlvrRollout,
  ModelScriptRlvrSandboxPanelProps,
  RlvrReplayBranch,
  RlvrSandboxMode,
  RlvrThemeTokens,
  RlvrWorkspaceFileKey,
} from "./rlvr-sandbox/types";
import { useRlvrSandboxWorker } from "./rlvr-sandbox/worker";
import { WorkspaceExplorer, type WorkspaceFileEntry } from "./rlvr-sandbox/WorkspaceExplorer";

export {
  DEFAULT_LOCKFILE_JSON,
  DEFAULT_UNIFIED_MANIFEST_YAML,
  GRPO_ROLLOUT_CANDIDATES,
  RLVR_PROCEDURAL_SEEDS,
} from "./rlvr-sandbox/constants";
export {
  compareRlvrBranches,
  createRlvrBranch,
  evaluateRlvrGates,
  guardWorkspacePathBoundary,
  redactManifestYamlForAgent,
  runEditorAdversarialAudit,
  simulateBuckConverterRk4,
} from "./rlvr-sandbox/simulation";
export {
  buildAgentPromptMarkdown,
  buildControllerSource,
  buildHiddenHarnessSource,
  buildPublicPlantSource,
  buildPythonRlvrSdkSnippet,
} from "./rlvr-sandbox/source-builders";
export { parseImportedRlvrTraceJsonl } from "./rlvr-sandbox/trace-parser";
export * from "./rlvr-sandbox/types";
export { createBrowserSandboxWorkerScript } from "./rlvr-sandbox/worker";

export const ModelScriptRlvrSandboxPanel: React.FC<ModelScriptRlvrSandboxPanelProps> = ({
  documentUri,
  dialect = "modelica",
  sourceCode,
  manifestYaml,
  lockfileJson,
  colorMode = "dark",
  onLoadSource,
}) => {
  const isDark = colorMode === "dark";

  const bg = isDark ? "#0d1117" : "#ffffff";
  const bgSubtle = isDark ? "#161b22" : "#f6f8fa";
  const bgInset = isDark ? "#0b0f14" : "#f0f3f6";
  const border = isDark ? "#30363d" : "#d0d7de";
  const fg = isDark ? "#e6edf3" : "#1f2328";
  const fgMuted = isDark ? "#8b949e" : "#656d76";
  const accent = isDark ? "#58a6ff" : "#0969da";
  const green = isDark ? "#3fb950" : "#1a7f37";
  const red = isDark ? "#f85149" : "#cf222e";
  const amber = isDark ? "#d29922" : "#9a6700";
  const purple = isDark ? "#a371f7" : "#8250df";

  const pillBtn = useCallback(
    (active: boolean, tone?: string): React.CSSProperties => ({
      padding: "4px 10px",
      borderRadius: 6,
      fontSize: 11,
      fontWeight: 600,
      border: `1px solid ${active ? (tone ?? accent) : border}`,
      background: active ? (isDark ? "rgba(88,166,255,0.16)" : "rgba(9,105,218,0.10)") : "transparent",
      color: active ? (tone ?? accent) : fg,
      cursor: "pointer",
      whiteSpace: "nowrap",
    }),
    [accent, border, fg, isDark],
  );

  const theme: RlvrThemeTokens = useMemo(
    () => ({ isDark, bg, bgSubtle, bgInset, border, fg, fgMuted, accent, green, red, amber, purple, pillBtn }),
    [isDark, bg, bgSubtle, bgInset, border, fg, fgMuted, accent, green, red, amber, purple, pillBtn],
  );

  const [mode, setMode] = useState<RlvrSandboxMode>("replay");
  const [seedId, setSeedId] = useState<BuckSeedConfig["id"]>("#4821");
  const [selectedCandidateId, setSelectedCandidateId] = useState<string>("gold-pi-ff");
  const [turnIndex, setTurnIndex] = useState<number>(3);
  const [selectedFile, setSelectedFile] = useState<RlvrWorkspaceFileKey>("Controller.mo");

  const [importedRollouts, setImportedRollouts] = useState<ImportedRlvrRollout[]>([]);
  const [importModalOpen, setImportModalOpen] = useState<boolean>(false);
  const [importDraftText, setImportDraftText] = useState<string>("");
  const [importStatusNotice, setImportStatusNotice] = useState<string | null>(null);
  const traceFileInputRef = useRef<HTMLInputElement | null>(null);

  const [sandboxParams, setSandboxParams] = useState<ControllerParams>({
    kp: 0.35,
    ki: 420,
    kff: 1.0,
    algebraicLoop: false,
    constantClamp: false,
  });

  const [editableManifest, setEditableManifest] = useState<string>(manifestYaml ?? DEFAULT_UNIFIED_MANIFEST_YAML);
  const [copyNotice, setCopyNotice] = useState<string | null>(null);
  const [redTeamAuditReport, setRedTeamAuditReport] = useState<EditorAdversarialAuditReport | null>(null);

  const [branches, setBranches] = useState<Array<{ branch: RlvrReplayBranch; parent: RlvrReplayBranch }>>([]);
  const [selectedBranchId, setSelectedBranchId] = useState<string | null>(null);

  useEffect(() => {
    if (manifestYaml !== undefined) {
      setEditableManifest(manifestYaml);
    }
  }, [manifestYaml]);

  const activeSeed = useMemo(
    () => RLVR_PROCEDURAL_SEEDS.find((s) => s.id === seedId) ?? RLVR_PROCEDURAL_SEEDS[0],
    [seedId],
  );

  const allCandidates: readonly GrpoRolloutCandidate[] = useMemo(
    () => [...GRPO_ROLLOUT_CANDIDATES, ...importedRollouts],
    [importedRollouts],
  );

  const activeCandidate = useMemo(
    () => allCandidates.find((c) => c.id === selectedCandidateId) ?? allCandidates[0],
    [allCandidates, selectedCandidateId],
  );

  const maxTurnIndex = Math.max(0, activeCandidate.turns.length - 1);
  const clampedTurnIndex = Math.min(maxTurnIndex, Math.max(0, turnIndex));
  const activeTurn = activeCandidate.turns[clampedTurnIndex];

  const activeParams: ControllerParams = useMemo(() => {
    if (mode === "replay") {
      return activeTurn.params;
    }
    if (mode === "author" && sourceCode && /\bmodel\s+Controller\b/.test(sourceCode)) {
      return { ...sandboxParams, customSource: sourceCode };
    }
    return sandboxParams;
  }, [mode, activeTurn, sandboxParams, sourceCode]);

  const {
    evaluation,
    executionMode,
    elapsedMs: workerElapsedMs,
    timedOut: workerTimedOut,
    respawnCount: workerRespawnCount,
  } = useRlvrSandboxWorker(activeSeed, activeParams);

  const grpoSummaries = useMemo(
    () =>
      allCandidates.map((candidate) => {
        const lastTurn = candidate.turns[candidate.turns.length - 1] ?? candidate.turns[0];
        return {
          candidate,
          evalResult: evaluateRlvrGates(activeSeed, lastTurn.params),
        };
      }),
    [allCandidates, activeSeed],
  );

  const redactedManifest = useMemo(() => redactManifestYamlForAgent(editableManifest), [editableManifest]);
  const activeLockfile = lockfileJson ?? DEFAULT_LOCKFILE_JSON;

  const fileContents: Record<RlvrWorkspaceFileKey, WorkspaceFileEntry> = useMemo(
    () => ({
      "prompt.md": {
        title: "prompt.md",
        locked: false,
        dialect: "markdown",
        content: buildAgentPromptMarkdown(activeSeed),
      },
      "Controller.mo": {
        title: "Controller.mo",
        locked: false,
        dialect: "modelica",
        content: activeParams.customSource ?? buildControllerSource(activeSeed, activeParams),
      },
      "PublicPlant.mo": {
        title: "PublicPlant.mo",
        locked: false,
        dialect: "modelica",
        content: buildPublicPlantSource(activeSeed),
      },
      "modelscript.yaml:agent": {
        title: "modelscript.yaml (Agent View · Redacted)",
        locked: false,
        dialect: "yaml",
        content: redactedManifest,
      },
      "HiddenLoadStepHarness.mo": {
        title: "HiddenLoadStepHarness.mo (Locked Verifier)",
        locked: true,
        dialect: "modelica",
        content: buildHiddenHarnessSource(activeSeed),
      },
      "modelscript.yaml:locked": {
        title: "modelscript.yaml (Full Locked Manifest)",
        locked: true,
        dialect: "yaml",
        content: editableManifest,
      },
      "modelscript.lock": {
        title: "modelscript.lock (Sealed Digests)",
        locked: true,
        dialect: "json",
        content: activeLockfile,
      },
    }),
    [activeSeed, activeParams, redactedManifest, editableManifest, activeLockfile],
  );

  const currentFileEntry = fileContents[selectedFile];
  const pythonSnippet = useMemo(() => buildPythonRlvrSdkSnippet(activeSeed, activeParams), [activeSeed, activeParams]);

  const handleCopySnippet = useCallback(() => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(pythonSnippet);
      setCopyNotice("Copied Python SDK snippet");
      setTimeout(() => setCopyNotice(null), 2000);
    } else {
      setCopyNotice("Clipboard unavailable in headless mode");
      setTimeout(() => setCopyNotice(null), 2000);
    }
  }, [pythonSnippet]);

  const handleCopyManifestYaml = useCallback(() => {
    if (typeof navigator !== "undefined" && navigator.clipboard) {
      void navigator.clipboard.writeText(editableManifest);
      setCopyNotice("Copied modelscript.yaml");
      setTimeout(() => setCopyNotice(null), 2000);
    } else {
      setCopyNotice("Clipboard unavailable in headless mode");
      setTimeout(() => setCopyNotice(null), 2000);
    }
  }, [editableManifest]);

  const handleDownloadManifestYaml = useCallback(() => {
    if (typeof document === "undefined" || typeof URL === "undefined") return;
    const blob = new Blob([editableManifest], { type: "text/yaml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = "modelscript.yaml";
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(url);
    setCopyNotice("Downloaded modelscript.yaml");
    setTimeout(() => setCopyNotice(null), 2000);
  }, [editableManifest]);

  const appendParsedRollouts = useCallback(
    (rawText: string, sourceLabel: string) => {
      const parsed = parseImportedRlvrTraceJsonl(rawText);
      if (parsed.length === 0) {
        setImportStatusNotice(`No valid RLVR trace records found in ${sourceLabel}.`);
        return false;
      }
      const batchStamp = Date.now().toString(36);
      const offset = importedRollouts.length;
      const uniquified: ImportedRlvrRollout[] = parsed.map((rollout, idx) => ({
        ...rollout,
        id: `${rollout.id}-${batchStamp}-${offset + idx}`,
        shortLabel: rollout.shortLabel.replace(/^IMP\d+/, `IMP${offset + idx + 1}`),
      }));
      setImportedRollouts((prev) => [...prev, ...uniquified]);
      const first = uniquified[0];
      setSelectedCandidateId(first.id);
      setTurnIndex(Math.max(0, first.turns.length - 1));
      setImportStatusNotice(
        `Imported ${uniquified.length} rollout${uniquified.length === 1 ? "" : "s"} from ${sourceLabel}.`,
      );
      return true;
    },
    [importedRollouts.length],
  );

  const handleTraceFileSelected = useCallback(
    (event: React.ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      event.target.value = "";
      if (!file) return;
      const reader = new FileReader();
      reader.onload = () => {
        const text = typeof reader.result === "string" ? reader.result : "";
        const ok = appendParsedRollouts(text, file.name);
        if (ok) {
          setImportModalOpen(false);
          setImportDraftText("");
        }
      };
      reader.readAsText(file);
    },
    [appendParsedRollouts],
  );

  const handleImportDraftSubmit = useCallback(() => {
    const ok = appendParsedRollouts(importDraftText, "pasted trace");
    if (ok) {
      setImportModalOpen(false);
      setImportDraftText("");
    }
  }, [appendParsedRollouts, importDraftText]);

  const handleLoadCurrentIntoEditor = useCallback(() => {
    if (!onLoadSource) return;
    const targetUri = documentUri ?? `workspace://rlvr/${activeSeed.id.slice(1)}/${currentFileEntry.title}`;
    onLoadSource(
      currentFileEntry.content,
      currentFileEntry.dialect === "modelica" ? dialect : currentFileEntry.dialect,
      targetUri,
    );
  }, [onLoadSource, documentUri, activeSeed, currentFileEntry, dialect]);

  const activeAuditReport = useMemo(() => {
    if (!redTeamAuditReport) return null;
    if (redTeamAuditReport.seedId === activeSeed.id) return redTeamAuditReport;
    return runEditorAdversarialAudit(activeSeed);
  }, [redTeamAuditReport, activeSeed]);

  const handleRunRedTeamAudit = useCallback(() => {
    setRedTeamAuditReport(runEditorAdversarialAudit(activeSeed));
  }, [activeSeed]);

  const handleForkBranch = useCallback(() => {
    const baseParams = mode === "replay" ? activeTurn.params : sandboxParams;
    const baseSource = baseParams.customSource ?? buildControllerSource(activeSeed, baseParams);
    const parentTurnId =
      mode === "replay"
        ? `${activeCandidate.id}:${activeTurn.label}`
        : selectedBranchId
          ? `sandbox:${selectedBranchId}`
          : `${activeCandidate.id}:${activeTurn.label}`;
    const nextNum = branches.length + 1;
    const branchLabel = `Branch B${nextNum}`;
    const branchId = `branch-b${nextNum}`;
    const parentSnapshot = createRlvrBranch(
      `Parent (${parentTurnId})`,
      parentTurnId,
      baseParams,
      activeSeed,
      baseSource,
      `parent-b${nextNum}`,
    );
    const forkedBranch = createRlvrBranch(branchLabel, parentTurnId, baseParams, activeSeed, baseSource, branchId);
    setBranches((prev) => [...prev, { branch: forkedBranch, parent: parentSnapshot }]);
    setSelectedBranchId(forkedBranch.id);
    setSandboxParams({ ...forkedBranch.params });
    if (mode === "replay") {
      setMode("sandbox");
    }
  }, [mode, activeTurn, sandboxParams, activeSeed, activeCandidate.id, selectedBranchId, branches.length]);

  const handleSelectBranch = useCallback((branch: RlvrReplayBranch) => {
    setSelectedBranchId(branch.id);
    setSandboxParams({ ...branch.params });
    setMode("sandbox");
  }, []);

  const updateSandboxParams = useCallback(
    (updater: ControllerParams | ((prev: ControllerParams) => ControllerParams)) => {
      const next = typeof updater === "function" ? updater(sandboxParams) : updater;
      setSandboxParams(next);
      if (selectedBranchId) {
        const nextSource = next.customSource ?? buildControllerSource(activeSeed, next);
        setBranches((prevBranches) =>
          prevBranches.map((entry) =>
            entry.branch.id === selectedBranchId
              ? {
                  ...entry,
                  branch: createRlvrBranch(
                    entry.branch.label,
                    entry.branch.parentTurnId,
                    next,
                    activeSeed,
                    nextSource,
                    entry.branch.id,
                  ),
                }
              : entry,
          ),
        );
      }
    },
    [sandboxParams, selectedBranchId, activeSeed],
  );

  const selectedBranchEntry = useMemo(
    () => branches.find((entry) => entry.branch.id === selectedBranchId) ?? null,
    [branches, selectedBranchId],
  );

  const activeBranchComparison = useMemo(() => {
    if (!selectedBranchEntry) return null;
    const parent =
      selectedBranchEntry.parent.seedId === activeSeed.id
        ? selectedBranchEntry.parent
        : createRlvrBranch(
            selectedBranchEntry.parent.label,
            selectedBranchEntry.parent.parentTurnId,
            selectedBranchEntry.parent.params,
            activeSeed,
            selectedBranchEntry.parent.source,
            selectedBranchEntry.parent.id,
          );
    const branch =
      selectedBranchEntry.branch.seedId === activeSeed.id
        ? selectedBranchEntry.branch
        : createRlvrBranch(
            selectedBranchEntry.branch.label,
            selectedBranchEntry.branch.parentTurnId,
            selectedBranchEntry.branch.params,
            activeSeed,
            selectedBranchEntry.branch.source,
            selectedBranchEntry.branch.id,
          );
    return {
      parent,
      branch,
      comparison: compareRlvrBranches(parent, branch),
    };
  }, [selectedBranchEntry, activeSeed]);

  return (
    <div
      style={{
        background: bg,
        color: fg,
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif",
        fontSize: 12,
        padding: 12,
        display: "flex",
        flexDirection: "column",
        gap: 12,
        height: "100%",
        overflow: "auto",
      }}
    >
      {/* Top Bar: Title, Mode Switcher, Procedural Seed Selector */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 8,
          borderBottom: `1px solid ${border}`,
          paddingBottom: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <strong style={{ fontSize: 14 }}>ModelScript RLVR Sandbox</strong>
          <span
            style={{
              fontSize: 10,
              fontWeight: 700,
              padding: "2px 6px",
              borderRadius: 999,
              border: `1px solid ${border}`,
              background: bgSubtle,
              color: accent,
              fontFamily: "monospace",
            }}
          >
            4-Gate Fast-Fail · {dialect}
          </span>
          <span
            title={
              executionMode === "worker"
                ? `Isolated browser WebWorker with ${DEFAULT_WORKER_TIMEOUT_MS}ms hard terminate() guard${
                    workerRespawnCount > 0
                      ? ` (${workerRespawnCount} respawn${workerRespawnCount === 1 ? "" : "s"})`
                      : ""
                  }`
                : "WebWorker unavailable in current environment; running synchronous main-thread evaluator"
            }
            style={{
              fontSize: 10,
              fontWeight: 700,
              padding: "2px 6px",
              borderRadius: 999,
              border: `1px solid ${executionMode === "worker" ? (workerTimedOut ? amber : green) : border}`,
              background: bgSubtle,
              color: executionMode === "worker" ? (workerTimedOut ? amber : green) : fgMuted,
              fontFamily: "monospace",
            }}
          >
            {executionMode === "worker"
              ? `WebWorker Isolated · ${workerElapsedMs.toFixed(1)} ms`
              : "Main Thread Fallback"}
          </span>
        </div>

        {/* Mode Switcher */}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="button" onClick={() => setMode("replay")} style={pillBtn(mode === "replay")}>
            GRPO Rollout Replay
          </button>
          <button type="button" onClick={() => setMode("sandbox")} style={pillBtn(mode === "sandbox")}>
            Interactive Sandbox (Tune / Test)
          </button>
          <button type="button" onClick={() => setMode("author")} style={pillBtn(mode === "author")}>
            Author &amp; Anti-Hack Harness
          </button>
        </div>

        {/* Procedural Seed Selector */}
        <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
          <span style={{ fontSize: 11, color: fgMuted, marginRight: 2 }}>Seed:</span>
          {RLVR_PROCEDURAL_SEEDS.map((s) => (
            <button
              key={s.id}
              type="button"
              onClick={() => setSeedId(s.id)}
              title={s.label}
              style={{
                ...pillBtn(seedId === s.id, purple),
                fontFamily: "monospace",
                padding: "3px 8px",
              }}
            >
              {s.id}
            </button>
          ))}
        </div>
      </div>

      {/* Mode-Specific Control Strips */}
      {mode === "replay" && (
        <ReplayControlStrip
          activeSeed={activeSeed}
          activeCandidate={activeCandidate}
          activeTurn={activeTurn}
          clampedTurnIndex={clampedTurnIndex}
          maxTurnIndex={maxTurnIndex}
          selectedCandidateId={selectedCandidateId}
          grpoSummaries={grpoSummaries}
          importModalOpen={importModalOpen}
          importDraftText={importDraftText}
          importStatusNotice={importStatusNotice}
          traceFileInputRef={traceFileInputRef}
          theme={theme}
          onSetImportModalOpen={setImportModalOpen}
          onSetImportDraftText={setImportDraftText}
          onTraceFileSelected={handleTraceFileSelected}
          onImportDraftSubmit={handleImportDraftSubmit}
          onSelectCandidate={(candidateId, lastTurnIdx) => {
            setSelectedCandidateId(candidateId);
            setTurnIndex(lastTurnIdx);
          }}
          onSetTurnIndex={setTurnIndex}
        />
      )}

      {mode === "sandbox" && (
        <SandboxTuningStrip
          activeSeed={activeSeed}
          sandboxParams={sandboxParams}
          dialect={dialect}
          documentUri={documentUri}
          theme={theme}
          onUpdateParams={updateSandboxParams}
          onLoadSource={onLoadSource}
        />
      )}

      {(mode === "replay" || mode === "sandbox") && (
        <BranchComparisonStrip
          branches={branches}
          selectedBranchId={selectedBranchId}
          activeBranchComparison={activeBranchComparison}
          theme={theme}
          onForkBranch={handleForkBranch}
          onSelectBranch={handleSelectBranch}
          onDetachBranch={() => setSelectedBranchId(null)}
        />
      )}

      {mode === "author" && (
        <AuthorManifestStrip
          editableManifest={editableManifest}
          redactedManifest={redactedManifest}
          copyNotice={copyNotice}
          activeAuditReport={activeAuditReport}
          theme={theme}
          onChangeManifest={setEditableManifest}
          onRunRedTeamAudit={handleRunRedTeamAudit}
          onCopyManifestYaml={handleCopyManifestYaml}
          onDownloadManifestYaml={handleDownloadManifestYaml}
        />
      )}

      {/* Main Split Body: Live Canvas Plotter + 4-Gate Verifier Ladder */}
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.35fr) minmax(280px, 1fr)", gap: 12 }}>
        <TrajectoryPlotter activeSeed={activeSeed} evaluation={evaluation} theme={theme} />
        <VerifierLadder evaluation={evaluation} theme={theme} />
      </div>

      {/* Bottom Split: Workspace File Tree + File Viewer & Python SDK */}
      <WorkspaceExplorer
        selectedFile={selectedFile}
        currentFileEntry={currentFileEntry}
        pythonSnippet={pythonSnippet}
        copyNotice={copyNotice}
        canLoadIntoEditor={Boolean(onLoadSource)}
        theme={theme}
        onSelectFile={setSelectedFile}
        onLoadCurrentIntoEditor={handleLoadCurrentIntoEditor}
        onCopySnippet={handleCopySnippet}
      />
    </div>
  );
};
