// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEditorHost, useEditorTheme } from "@modelscript/editor/host";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, useVsCodeHostActions, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

export interface SemanticDiffRange {
  startLine: number;
  startCharacter: number;
  endLine: number;
  endCharacter: number;
}

export interface RegulatoryImpact {
  isSafetyCritical: boolean;
  hazardId?: string;
  hazardName?: string;
  requirementId?: string;
  riskSeverity?: number;
  invalidatedLinks?: Array<{
    targetName: string;
    targetKind: string;
    reason: string;
  }>;
}

export interface FlatSemanticEdit {
  action: "insert" | "delete" | "update" | "none";
  description: string;
  oldRange?: SemanticDiffRange;
  newRange?: SemanticDiffRange;
  kind?: string;
  regulatoryImpact?: RegulatoryImpact;
}

interface SemanticDiffDocSync {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
  baselineCode?: string;
}

type DiffCategory = "added" | "removed" | "modified";
type ElementKind = "equation" | "parameter" | "variable" | "component";

interface UnifiedDiffEntry {
  id: string;
  category: DiffCategory;
  elementKind: ElementKind;
  name: string;
  description: string;
  oldExpression?: string;
  newExpression?: string;
  oldLine?: number;
  newLine?: number;
  source: "lsp" | "local";
  regulatoryImpact?: RegulatoryImpact;
}

interface ExtractedModelItem {
  key: string;
  name: string;
  elementKind: ElementKind;
  expression: string;
  line: number;
}

const vscodeApi = getVsCodeWebviewApi();

const SAMPLE_BASELINE_CODE = `model ThermalRCLoop
  parameter Real R = 120.0 "Thermal resistance [K/W]";
  parameter Real C = 0.05 "Thermal capacitance [J/K]";
  parameter Real Tamb = 293.15 "Ambient temperature [K]";
  Real T(start = 298.15) "Node temperature [K]";
  Real q_loss "Heat dissipation [W]";
equation
  q_loss = (T - Tamb) / R;
  C * der(T) = 15.0 - q_loss;
end ThermalRCLoop;`;

const SAMPLE_CURRENT_CODE = `model ThermalRCLoop
  parameter Real R = 95.0 "Thermal resistance [K/W]";
  parameter Real C = 0.08 "Thermal capacitance [J/K]";
  parameter Real Tamb = 293.15 "Ambient temperature [K]";
  parameter Real k_conv = 0.12 "Convective gain";
  Real T(start = 300.0) "Node temperature [K]";
  Real q_loss "Heat dissipation [W]";
  Real margin "Safety thermal margin [K]";
equation
  q_loss = (T - Tamb) / R + k_conv * (T - Tamb)^2;
  C * der(T) = 20.0 - q_loss;
  margin = 353.15 - T;
end ThermalRCLoop;`;

function sliceLines(text: string, range?: SemanticDiffRange): string | undefined {
  if (!range || !text) return undefined;
  const lines = text.split(/\r?\n/);
  const start = Math.max(0, Math.min(lines.length - 1, range.startLine));
  const end = Math.max(start, Math.min(lines.length - 1, range.endLine));
  if (start === end) {
    const line = lines[start] ?? "";
    const slice = line.slice(range.startCharacter, range.endCharacter).trim();
    return slice || line.trim();
  }
  return lines
    .slice(start, end + 1)
    .map((l) => l.trim())
    .filter(Boolean)
    .join(" ");
}

function classifyElementKind(rawKind: string | undefined, text: string): ElementKind {
  const lower = `${rawKind ?? ""} ${text}`.toLowerCase();
  if (lower.includes("parameter")) return "parameter";
  if (
    lower.includes("equation") ||
    lower.includes("der(") ||
    (lower.includes("=") && !/\b(real|integer|boolean|string|parameter)\b/.test(lower))
  ) {
    return "equation";
  }
  if (lower.includes("variable") || /\b(real|integer|boolean|string)\b/.test(lower)) return "variable";
  return "component";
}

function extractLocalItems(code: string): ExtractedModelItem[] {
  const items: ExtractedModelItem[] = [];
  const lines = code.split(/\r?\n/);
  let inEquationSection = false;
  let inAlgorithmSection = false;

  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("/*")) continue;

    if (/^(initial\s+)?equation\b/i.test(trimmed)) {
      inEquationSection = true;
      inAlgorithmSection = false;
      continue;
    }
    if (/^(initial\s+)?algorithm\b/i.test(trimmed)) {
      inAlgorithmSection = true;
      inEquationSection = false;
      continue;
    }
    if (/^(public|protected|end\s+\w+)/i.test(trimmed)) {
      inEquationSection = false;
      inAlgorithmSection = false;
      continue;
    }

    const lineNum = i + 1;

    if (inEquationSection || inAlgorithmSection) {
      const clean = trimmed.replace(/;\s*$/, "").trim();
      if (!clean || /^(for|if|else|elseif|while|when|end\s+for|end\s+if|end\s+when)/i.test(clean)) continue;
      const eqMatch = clean.match(/^(.+?)\s*(:?=)\s*(.+)$/);
      if (eqMatch) {
        const lhs = eqMatch[1]!.trim();
        items.push({
          key: `eq:${lhs}`,
          name: lhs,
          elementKind: "equation",
          expression: clean,
          line: lineNum,
        });
      } else {
        items.push({
          key: `eq:${clean}`,
          name: clean.slice(0, 32),
          elementKind: "equation",
          expression: clean,
          line: lineNum,
        });
      }
      continue;
    }

    const paramMatch = trimmed.match(
      /^(?:parameter|constant)\s+([A-Za-z0-9_.]+)\s+([A-Za-z_][A-Za-z0-9_]*)\b([^;]*);?/,
    );
    if (paramMatch) {
      const name = paramMatch[2]!;
      items.push({
        key: `param:${name}`,
        name,
        elementKind: "parameter",
        expression: trimmed.replace(/;\s*$/, ""),
        line: lineNum,
      });
      continue;
    }

    const varMatch = trimmed.match(
      /^(?:(?:input|output|discrete|flow|stream)\s+)*(Real|Integer|Boolean|String)\s+([A-Za-z_][A-Za-z0-9_]*)\b([^;]*);?/,
    );
    if (varMatch) {
      const name = varMatch[2]!;
      items.push({
        key: `var:${name}`,
        name,
        elementKind: "variable",
        expression: trimmed.replace(/;\s*$/, ""),
        line: lineNum,
      });
    }
  }

  return items;
}

function computeLocalSemanticDiff(oldText: string, newText: string): UnifiedDiffEntry[] {
  const oldItems = extractLocalItems(oldText);
  const newItems = extractLocalItems(newText);

  const oldMap = new Map<string, ExtractedModelItem>();
  for (const item of oldItems) {
    if (!oldMap.has(item.key)) oldMap.set(item.key, item);
  }

  const newMap = new Map<string, ExtractedModelItem>();
  for (const item of newItems) {
    if (!newMap.has(item.key)) newMap.set(item.key, item);
  }

  const diffs: UnifiedDiffEntry[] = [];

  for (const [key, oldItem] of oldMap.entries()) {
    const matched = newMap.get(key);
    if (!matched) {
      diffs.push({
        id: `local-del-${key}-${oldItem.line}`,
        category: "removed",
        elementKind: oldItem.elementKind,
        name: oldItem.name,
        description: `Removed ${oldItem.elementKind} '${oldItem.name}'`,
        oldExpression: oldItem.expression,
        oldLine: oldItem.line,
        source: "local",
      });
    } else if (oldItem.expression.replace(/\s+/g, " ") !== matched.expression.replace(/\s+/g, " ")) {
      diffs.push({
        id: `local-mod-${key}-${matched.line}`,
        category: "modified",
        elementKind: matched.elementKind,
        name: matched.name,
        description: `Modified ${matched.elementKind} '${matched.name}'`,
        oldExpression: oldItem.expression,
        newExpression: matched.expression,
        oldLine: oldItem.line,
        newLine: matched.line,
        source: "local",
      });
    }
  }

  for (const [key, newItem] of newMap.entries()) {
    if (!oldMap.has(key)) {
      diffs.push({
        id: `local-add-${key}-${newItem.line}`,
        category: "added",
        elementKind: newItem.elementKind,
        name: newItem.name,
        description: `Added ${newItem.elementKind} '${newItem.name}'`,
        newExpression: newItem.expression,
        newLine: newItem.line,
        source: "local",
      });
    }
  }

  return diffs;
}

function formatMathExpression(expr: string | undefined): string {
  if (!expr) return "—";
  return expr
    .replace(/;\s*$/, "")
    .replace(/\bder\(([^)]+)\)/g, "d($1)/dt")
    .replace(/\bsqrt\(([^)]+)\)/g, "√($1)")
    .replace(/\bpi\b/g, "π")
    .replace(/<=/g, "≤")
    .replace(/>=/g, "≥")
    .replace(/!=/g, "≠")
    .replace(/\^2\b/g, "²")
    .replace(/\^3\b/g, "³")
    .replace(/\s*\*\s*/g, " · ");
}

function mapActionToCategory(action: FlatSemanticEdit["action"]): DiffCategory {
  if (action === "insert") return "added";
  if (action === "delete") return "removed";
  return "modified";
}

const CATEGORY_COLORS: Record<DiffCategory, { bg: string; border: string; fg: string; label: string }> = {
  added: {
    bg: "rgba(34, 197, 94, 0.14)",
    border: "rgba(34, 197, 94, 0.45)",
    fg: "#22c55e",
    label: "Added",
  },
  removed: {
    bg: "rgba(239, 68, 68, 0.14)",
    border: "rgba(239, 68, 68, 0.45)",
    fg: "#ef4444",
    label: "Removed",
  },
  modified: {
    bg: "rgba(245, 158, 11, 0.14)",
    border: "rgba(245, 158, 11, 0.45)",
    fg: "#f59e0b",
    label: "Modified",
  },
};

const SemanticDiffWebviewInner: React.FC = () => {
  const { theme } = useEditorTheme();
  const host = useEditorHost();
  const actions = useVsCodeHostActions();

  const [docState, setDocState] = useState<SemanticDiffDocSync>({
    documentUri: "",
    activeFileName: "",
    dialect: "modelica",
    code: "",
  });
  const [baselineCode, setBaselineCode] = useState<string>("");
  const [baselineLabel, setBaselineLabel] = useState<string>("Initial Snapshot");
  const [showBaselineEditor, setShowBaselineEditor] = useState(false);

  const [lspDiffs, setLspDiffs] = useState<FlatSemanticEdit[]>([]);
  const [lspLoading, setLspLoading] = useState(false);
  const [lspStatus, setLspStatus] = useState<"idle" | "ready" | "fallback">("idle");

  const [categoryFilter, setCategoryFilter] = useState<"all" | DiffCategory>("all");
  const [kindFilter, setKindFilter] = useState<"all" | ElementKind>("all");
  const [searchQuery, setSearchQuery] = useState("");

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; data?: SemanticDiffDocSync } | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "syncDocument" && msg.data) {
        const nextData = msg.data;
        setDocState((prev) => {
          const docChanged = prev.documentUri !== nextData.documentUri;
          if (typeof nextData.baselineCode === "string") {
            setBaselineCode(nextData.baselineCode);
            setBaselineLabel("Git HEAD");
          } else if (docChanged) {
            setBaselineCode(nextData.code);
            setBaselineLabel("Initial Snapshot");
          }
          return nextData;
        });
      }
    };
    window.addEventListener("message", onMessage);
    vscodeApi.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (!docState.documentUri || !host.lspTransport || !docState.code || baselineCode === docState.code) {
      setLspDiffs([]);
      setLspStatus("idle");
      return;
    }

    let cancelled = false;
    setLspLoading(true);
    void host.lspTransport
      .sendRequest<{ diffs?: FlatSemanticEdit[] }>("modelscript/getSemanticDiff", {
        uri: docState.documentUri,
        oldText: baselineCode,
        newText: docState.code,
      })
      .then((res) => {
        if (cancelled) return;
        const valid = (res?.diffs ?? []).filter((d) => d.action !== "none" && d.description);
        setLspDiffs(valid);
        setLspStatus(valid.length > 0 ? "ready" : "fallback");
      })
      .catch(() => {
        if (!cancelled) {
          setLspDiffs([]);
          setLspStatus("fallback");
        }
      })
      .finally(() => {
        if (!cancelled) setLspLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [baselineCode, docState.code, docState.documentUri, host.lspTransport]);

  const localDiffs = useMemo(() => {
    if (!docState.code && !baselineCode) return [];
    return computeLocalSemanticDiff(baselineCode, docState.code);
  }, [baselineCode, docState.code]);

  const unifiedDiffs = useMemo<UnifiedDiffEntry[]>(() => {
    if (lspDiffs.length > 0) {
      return lspDiffs.map((d, idx) => {
        const oldExpr = sliceLines(baselineCode, d.oldRange);
        const newExpr = sliceLines(docState.code, d.newRange);
        const elementKind = classifyElementKind(d.kind, `${d.description} ${oldExpr ?? ""} ${newExpr ?? ""}`);
        return {
          id: `lsp-${idx}-${d.action}-${d.description}`,
          category: mapActionToCategory(d.action),
          elementKind,
          name: d.description,
          description: d.description,
          oldExpression: oldExpr,
          newExpression: newExpr,
          oldLine: d.oldRange ? d.oldRange.startLine + 1 : undefined,
          newLine: d.newRange ? d.newRange.startLine + 1 : undefined,
          source: "lsp",
          regulatoryImpact: d.regulatoryImpact,
        };
      });
    }
    return localDiffs;
  }, [baselineCode, docState.code, localDiffs, lspDiffs]);

  const counts = useMemo(() => {
    let added = 0;
    let removed = 0;
    let modified = 0;
    for (const item of unifiedDiffs) {
      if (item.category === "added") added++;
      else if (item.category === "removed") removed++;
      else modified++;
    }
    return { all: unifiedDiffs.length, added, removed, modified };
  }, [unifiedDiffs]);

  const filteredDiffs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return unifiedDiffs.filter((item) => {
      if (categoryFilter !== "all" && item.category !== categoryFilter) return false;
      if (kindFilter !== "all" && item.elementKind !== kindFilter) return false;
      if (!q) return true;
      return (
        item.name.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q) ||
        (item.oldExpression ?? "").toLowerCase().includes(q) ||
        (item.newExpression ?? "").toLowerCase().includes(q)
      );
    });
  }, [categoryFilter, kindFilter, searchQuery, unifiedDiffs]);

  const handlePickBaseline = useCallback(async () => {
    const picked = await actions.pickFile({
      openLabel: "Select Baseline Model",
      filters: { "Model Files": ["mo", "sysml", "sysml2", "msx", "txt"] },
    });
    if (picked) {
      setBaselineCode(picked.content);
      setBaselineLabel(picked.name);
    }
  }, [actions]);

  const handleLoadDemoDiff = useCallback(() => {
    setBaselineCode(SAMPLE_BASELINE_CODE);
    setBaselineLabel("ThermalRCLoop v1 (Demo Baseline)");
    setDocState((prev) => ({
      ...prev,
      documentUri: prev.documentUri || "memfs:/ThermalRCLoop.mo",
      activeFileName: prev.activeFileName || "ThermalRCLoop.mo",
      code: SAMPLE_CURRENT_CODE,
    }));
  }, []);

  const handleSnapshotBaseline = useCallback(() => {
    setBaselineCode(docState.code);
    setBaselineLabel("Current Snapshot");
  }, [docState.code]);

  return (
    <div
      data-theme={theme}
      style={{
        minHeight: "100vh",
        padding: "14px",
        boxSizing: "border-box",
        fontFamily: "var(--vscode-font-family, system-ui, sans-serif)",
        color: "var(--vscode-foreground)",
        background: "var(--vscode-editor-background)",
        display: "flex",
        flexDirection: "column",
        gap: "12px",
      }}
    >
      {/* Header */}
      <div
        style={{
          display: "flex",
          flexWrap: "wrap",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          paddingBottom: "8px",
          borderBottom: "1px solid var(--vscode-panel-border, #30363d)",
        }}
      >
        <div>
          <div style={{ fontSize: "14px", fontWeight: 700 }}>Semantic Equation Diff Studio</div>
          <div style={{ fontSize: "11px", opacity: 0.75 }}>
            {docState.activeFileName || "No active file"} · Baseline: <strong>{baselineLabel}</strong> · Engine:{" "}
            <strong>
              {lspLoading
                ? "Querying LSP..."
                : lspStatus === "ready"
                  ? "LSP Semantic AST Diff"
                  : "Local Equation & Variable Diff"}
            </strong>
          </div>
        </div>
        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
          <button type="button" onClick={() => void handlePickBaseline()} style={secBtnStyle}>
            Pick Baseline File
          </button>
          <button type="button" onClick={handleSnapshotBaseline} style={secBtnStyle}>
            Reset Baseline to Current
          </button>
          <button type="button" onClick={() => setShowBaselineEditor((v) => !v)} style={secBtnStyle}>
            {showBaselineEditor ? "Hide Baseline Editor" : "Edit Baseline"}
          </button>
          <button type="button" onClick={handleLoadDemoDiff} style={priBtnStyle}>
            Load Demo Equation Diff
          </button>
        </div>
      </div>

      {/* Optional Baseline Editor */}
      {showBaselineEditor && (
        <div
          style={{
            border: "1px solid var(--vscode-panel-border, #30363d)",
            borderRadius: "6px",
            padding: "10px",
            background: "var(--vscode-sideBar-background, rgba(127,127,127,0.06))",
          }}
        >
          <div style={{ fontSize: "12px", fontWeight: 600, marginBottom: "6px" }}>
            Baseline Model Source ({baselineLabel})
          </div>
          <textarea
            value={baselineCode}
            onChange={(e) => {
              setBaselineCode(e.target.value);
              setBaselineLabel("Custom Baseline");
            }}
            rows={7}
            style={{
              width: "100%",
              boxSizing: "border-box",
              fontFamily: "var(--vscode-editor-font-family, monospace)",
              fontSize: "12px",
              padding: "8px",
              borderRadius: "4px",
              border: "1px solid var(--vscode-input-border, #3c3c3c)",
              background: "var(--vscode-input-background, #1e1e1e)",
              color: "var(--vscode-input-foreground, inherit)",
            }}
          />
        </div>
      )}

      {/* Filter Toolbar */}
      <div
        style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "8px" }}
      >
        <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
          {(
            [
              { id: "all", label: `All (${counts.all})` },
              { id: "added", label: `Added (${counts.added})` },
              { id: "removed", label: `Removed (${counts.removed})` },
              { id: "modified", label: `Modified (${counts.modified})` },
            ] as const
          ).map((pill) => {
            const active = categoryFilter === pill.id;
            return (
              <button
                key={pill.id}
                type="button"
                onClick={() => setCategoryFilter(pill.id)}
                style={{
                  padding: "4px 10px",
                  borderRadius: "999px",
                  fontSize: "12px",
                  fontWeight: active ? 700 : 500,
                  cursor: "pointer",
                  border: active
                    ? "1px solid var(--vscode-focusBorder, #38bdf8)"
                    : "1px solid var(--vscode-panel-border, #30363d)",
                  background: active
                    ? "var(--vscode-button-background, #0e639c)"
                    : "var(--vscode-sideBar-background, transparent)",
                  color: active ? "var(--vscode-button-foreground, #fff)" : "var(--vscode-foreground)",
                }}
              >
                {pill.label}
              </button>
            );
          })}
        </div>

        <div style={{ display: "flex", gap: "8px", alignItems: "center" }}>
          <select
            value={kindFilter}
            onChange={(e) => setKindFilter(e.target.value as "all" | ElementKind)}
            style={inputControlStyle}
            aria-label="Filter by element kind"
          >
            <option value="all">All Kinds</option>
            <option value="equation">Equations</option>
            <option value="parameter">Parameters</option>
            <option value="variable">Variables</option>
            <option value="component">Components</option>
          </select>
          <input
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search equations or symbols..."
            style={{ ...inputControlStyle, minWidth: "200px" }}
          />
        </div>
      </div>

      {/* Diff Cards */}
      {filteredDiffs.length === 0 ? (
        <div
          style={{
            padding: "28px",
            textAlign: "center",
            borderRadius: "6px",
            border: "1px dashed var(--vscode-panel-border, #30363d)",
            opacity: 0.85,
            fontSize: "13px",
          }}
        >
          {baselineCode === docState.code
            ? "Baseline matches the active document (0 semantic differences). Edit the model, pick a baseline file, or click 'Load Demo Equation Diff' to inspect a sample comparison."
            : "No semantic equation, variable, or parameter changes match the current filter."}
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
          {filteredDiffs.map((item) => {
            const palette = CATEGORY_COLORS[item.category];
            const targetLine = item.newLine ?? item.oldLine;
            return (
              <div
                key={item.id}
                style={{
                  borderRadius: "6px",
                  border: `1px solid ${palette.border}`,
                  background: "var(--vscode-sideBar-background, rgba(127,127,127,0.05))",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    padding: "8px 12px",
                    background: palette.bg,
                    borderBottom: `1px solid ${palette.border}`,
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <span
                      style={{
                        fontSize: "11px",
                        fontWeight: 700,
                        textTransform: "uppercase",
                        color: palette.fg,
                      }}
                    >
                      {palette.label}
                    </span>
                    <span style={kindBadgeStyle}>{item.elementKind}</span>
                    <strong style={{ fontSize: "12.5px" }}>{item.description}</strong>
                    {item.regulatoryImpact?.isSafetyCritical && (
                      <span
                        style={{
                          fontSize: "11px",
                          fontWeight: 700,
                          padding: "2px 7px",
                          borderRadius: "4px",
                          background: "rgba(239,68,68,0.2)",
                          color: "#ef4444",
                        }}
                      >
                        Safety Critical {item.regulatoryImpact.hazardId ? `(${item.regulatoryImpact.hazardId})` : ""}
                      </span>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    {targetLine !== undefined && (
                      <button
                        type="button"
                        onClick={() => actions.revealLine(targetLine, item.name)}
                        style={secBtnStyle}
                      >
                        Jump to Line {targetLine}
                      </button>
                    )}
                  </div>
                </div>

                {/* Side-by-Side Structured Math & Code */}
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "1px",
                    background: "var(--vscode-panel-border, #30363d)",
                  }}
                >
                  <div style={{ padding: "10px 12px", background: "var(--vscode-editor-background)" }}>
                    <div style={{ fontSize: "10.5px", opacity: 0.7, marginBottom: "4px" }}>
                      Baseline {item.oldLine !== undefined ? `(Line ${item.oldLine})` : ""}
                    </div>
                    <div
                      style={{
                        fontFamily: "Cambria Math, Georgia, serif",
                        fontSize: "14px",
                        marginBottom: "6px",
                        color: item.category === "removed" || item.category === "modified" ? "#fca5a5" : "inherit",
                      }}
                    >
                      {formatMathExpression(item.oldExpression)}
                    </div>
                    {item.oldExpression && (
                      <code style={{ fontSize: "11.5px", opacity: 0.78 }}>{item.oldExpression}</code>
                    )}
                  </div>

                  <div style={{ padding: "10px 12px", background: "var(--vscode-editor-background)" }}>
                    <div style={{ fontSize: "10.5px", opacity: 0.7, marginBottom: "4px" }}>
                      Current {item.newLine !== undefined ? `(Line ${item.newLine})` : ""}
                    </div>
                    <div
                      style={{
                        fontFamily: "Cambria Math, Georgia, serif",
                        fontSize: "14px",
                        marginBottom: "6px",
                        color: item.category === "added" || item.category === "modified" ? "#86efac" : "inherit",
                      }}
                    >
                      {formatMathExpression(item.newExpression)}
                    </div>
                    {item.newExpression && (
                      <code style={{ fontSize: "11.5px", opacity: 0.78 }}>{item.newExpression}</code>
                    )}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
};

const priBtnStyle: React.CSSProperties = {
  padding: "4px 10px",
  fontSize: "12px",
  cursor: "pointer",
  borderRadius: "4px",
  border: "none",
  background: "var(--vscode-button-background, #0e639c)",
  color: "var(--vscode-button-foreground, #fff)",
};

const secBtnStyle: React.CSSProperties = {
  padding: "4px 10px",
  fontSize: "12px",
  cursor: "pointer",
  borderRadius: "4px",
  border: "1px solid var(--vscode-button-border, transparent)",
  background: "var(--vscode-button-secondaryBackground, #333)",
  color: "var(--vscode-button-secondaryForeground, #fff)",
};

const inputControlStyle: React.CSSProperties = {
  padding: "4px 8px",
  fontSize: "12px",
  borderRadius: "4px",
  border: "1px solid var(--vscode-input-border, #3c3c3c)",
  background: "var(--vscode-input-background, #1e1e1e)",
  color: "var(--vscode-input-foreground, inherit)",
};

const kindBadgeStyle: React.CSSProperties = {
  fontSize: "10.5px",
  padding: "1px 6px",
  borderRadius: "4px",
  border: "1px solid var(--vscode-panel-border, #30363d)",
  textTransform: "capitalize",
  opacity: 0.85,
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <SemanticDiffWebviewInner />
    </VsCodeEditorHostProvider>,
  );
}
