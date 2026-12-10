// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PanelButton,
  PanelDataGrid,
  PanelKpiStrip,
  PanelShell,
  PanelSvgStage,
  PanelTabBar,
  PanelToolbar,
  type LanguagePanelProps,
  type PanelDataGridColumn,
  type PanelKpiItem,
} from "@modelscript/design-tokens/panel";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  computeRequirementVerdicts,
  computeStateMachineReplay,
  computeSysmlBomRollup,
  computeTradeStudyPareto,
  extractBrowserVariationSpec,
  type BomMetricValue,
  type BomNode,
  type SysmlRequirementVerdictRow,
} from "./workbench-data.js";

type SysmlTabId =
  "diagram" | "requirements" | "bom" | "trade-study" | "replay" | "elements" | "traceability" | "formal" | "variants";

interface Sysml2FormalVerifyResponse {
  ok: boolean;
  error?: string;
  durationMs: number;
  verdicts: Array<{
    id: string;
    name: string;
    kind: "assert" | "require" | "assume" | "constraint" | "satisfy";
    expression: string;
    verdict: "SAT" | "UNSAT" | "UNKNOWN";
    exactValue?: string;
    interval?: string;
    dimension?: string;
    engineTier: string;
    line: number;
  }>;
  counts: { sat: number; unsat: number; unknown: number };
  mus: {
    isUnsat: boolean;
    coreIds: string[];
    coreConstraints: Array<{ id: string; name: string; expression: string; line: number }>;
    method: string;
    iterations: number;
    durationMs: number;
  } | null;
  omt: {
    status: "optimal" | "unbounded" | "unsat" | "unknown";
    target: string;
    sense: "min" | "max";
    optimalValue?: string;
    witness?: Record<string, string>;
    durationMs: number;
    reason?: string;
  } | null;
  proof: {
    manifest: Record<string, unknown>;
    rootHash: string;
    verified: boolean;
    reason?: string;
    tamperCheck?: { valid: boolean; reason?: string };
  } | null;
  numericAttributes: string[];
  dsePruning?: {
    totalCombinations: number;
    feasibleCount: number;
    prunedCount: number;
    durationMs: number;
  } | null;
}

interface HydratedRequirementRow extends SysmlRequirementVerdictRow {
  formalVerdict?: Sysml2FormalVerifyResponse["verdicts"][number]["verdict"] | undefined;
  exactValue?: string | undefined;
  interval?: string | undefined;
  engineTier?: string | undefined;
}

function stripInjectedUnitConflict(src: string): string {
  return src
    .replace(/^[ \t]*assert\s+constraint\s+unitConflict\s*\{[^}]*\}[ \t]*\r?\n?/gm, "")
    .replace(/^[ \t]*attribute\s+badMass\s*:[^;]*;[ \t]*\r?\n?/gm, "");
}

function isApolloPresetModel(src: string): boolean {
  return src.includes("Apollo11MissionSubset") || /\bmaxTliPayloadMass\b/.test(src);
}

function rewriteMassBudgetLimit(src: string, targetKg: number): string {
  const cleaned = stripInjectedUnitConflict(src);
  if (isApolloPresetModel(cleaned)) {
    return cleaned
      .replace(
        /(assert\s+constraint\s+maxTliPayloadMass\s*\{\s*tliPayloadMass\s*<=\s*)\d+(?:\.\d+)?(\s*\[kg\])/,
        (_m, prefix: string, suffix: string) => `${prefix}${targetKg}${suffix}`,
      )
      .replace(
        /(injectedCsmLmMass\s*<=\s*)\d+(?:\.\d+)?(\s*\[kg\])/,
        (_m, prefix: string, suffix: string) => `${prefix}${targetKg}${suffix}`,
      );
  }
  return cleaned.replace(
    /(packMass\s*<=\s*)\d+(?:\.\d+)?(\s*\[kg\])/g,
    (_m, prefix: string, suffix: string) => `${prefix}${targetKg}${suffix}`,
  );
}

function toggleUnitConflictPreset(src: string): string {
  if (/\bunitConflict\b/.test(src) || /\bbadMass\b/.test(src)) {
    return stripInjectedUnitConflict(src);
  }
  const apollo = isApolloPresetModel(src);
  const anchorMatch = apollo
    ? /^([ \t]*)assert\s+constraint\s+maxTliPayloadMass\b/m.exec(src)
    : /^([ \t]*)assert\s+constraint\s+maxPackMass\b/m.exec(src);
  const lhsAttr = apollo ? "tliPayloadMass" : "packMass";
  if (anchorMatch) {
    const indent = anchorMatch[1] ?? "    ";
    const block = `${indent}assert constraint unitConflict {\n${indent}  ${lhsAttr} <= 10 [kW]\n${indent}}\n`;
    return src.slice(0, anchorMatch.index) + block + src.slice(anchorMatch.index);
  }
  const snippet = `  assert constraint unitConflict {\n    ${lhsAttr} <= 10 [kW]\n  }`;
  const lastBrace = src.lastIndexOf("}");
  if (lastBrace > 0) {
    const prevBrace = src.lastIndexOf("}", lastBrace - 1);
    const insertAt = prevBrace > 0 ? prevBrace : lastBrace;
    return `${src.slice(0, insertAt)}${snippet}\n${src.slice(insertAt)}`;
  }
  return `${src}\n${snippet}\n`;
}

interface SysmlElementRow {
  kind: string;
  name: string;
  type?: string | undefined;
  line: number;
}

function escapeXml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function formatNum(val: number | null, digits = 2): string {
  if (val === null || !Number.isFinite(val)) return "—";
  if (Math.abs(val) >= 1000 || (Math.abs(val) > 0 && Math.abs(val) < 0.01)) {
    return val.toPrecision(4);
  }
  return Number(val.toFixed(digits)).toString();
}

function renderSysmlOverviewSvg(
  requirements: SysmlRequirementVerdictRow[],
  elements: SysmlElementRow[],
  theme: "light" | "dark",
): string {
  const isLight = theme === "light";
  const pal = isLight
    ? {
        bg: "#f8fafc",
        grid: "#cbd5e1",
        cardBg: "#ffffff",
        reqStroke: "#0e7490",
        partStroke: "#4f46e5",
        satStroke: "#059669",
        verStroke: "#7c3aed",
        fg: "#0f172a",
        fgMuted: "#475569",
      }
    : {
        bg: "#0b0f19",
        grid: "#1e293b",
        cardBg: "#111827",
        reqStroke: "#22d3ee",
        partStroke: "#818cf8",
        satStroke: "#34d399",
        verStroke: "#a78bfa",
        fg: "#f8fafc",
        fgMuted: "#94a3b8",
      };

  const reqNodes = requirements.slice(0, 24);
  const priorityKinds = new Set([
    "part def",
    "verification def",
    "state def",
    "action def",
    "port def",
    "requirement def",
  ]);
  const referencedNames = new Set<string>();
  for (const r of reqNodes) {
    for (const ref of [...r.satisfiedBy, ...r.verifiedBy]) {
      referencedNames.add(ref);
      const shortRef = ref.split(/[.:]+/).pop();
      if (shortRef) referencedNames.add(shortRef);
    }
  }
  const elPriority = (el: SysmlElementRow): number => {
    const isRef = referencedNames.has(el.name);
    const isDef = priorityKinds.has(el.kind);
    if (isRef && isDef) return 0;
    if (isRef) return 1;
    if (isDef) return 2;
    if (el.kind === "part" || el.kind === "verification" || el.kind === "state" || el.kind === "action") return 3;
    return 4;
  };
  const elNodes = elements
    .filter((e) => e.kind !== "package")
    .map((el, idx) => ({ el, idx }))
    .sort((a, b) => elPriority(a.el) - elPriority(b.el) || a.idx - b.idx)
    .slice(0, 24)
    .map((item) => item.el);
  if (reqNodes.length === 0 && elNodes.length === 0) return "";

  const boxW = 196;
  const boxH = 54;
  const gapX = 28;
  const rowGap = 110;
  const pad = 48;

  const colsReq = Math.max(1, Math.min(4, reqNodes.length));
  const colsEl = Math.max(1, Math.min(4, elNodes.length));
  const maxCols = Math.max(colsReq, colsEl);
  const totalW = Math.max(640, maxCols * (boxW + gapX) - gapX + pad * 2);

  const reqRows = Math.ceil(reqNodes.length / 4);
  const elRows = Math.ceil(elNodes.length / 4);
  const reqSectionH = reqRows > 0 ? reqRows * (boxH + 22) + rowGap : 0;
  const totalH = Math.max(320, pad * 2 + reqSectionH + Math.max(1, elRows) * (boxH + 22));

  const posMap = new Map<string, { x: number; y: number }>();
  const elKeyByName = new Map<string, string>();
  let nodesSvg = "";
  let edgesSvg = "";

  reqNodes.forEach((r, idx) => {
    const col = idx % 4;
    const row = Math.floor(idx / 4);
    const x = pad + col * (boxW + gapX);
    const y = pad + row * (boxH + 22);
    const reqKey = `req:${r.id}:${r.name}:${r.line ?? idx}`;
    posMap.set(reqKey, { x, y });
    const shortName = r.name.length > 22 ? `${r.name.slice(0, 21)}…` : r.name;
    const shortDoc = (r.doc || r.id).slice(0, 28);
    nodesSvg += `<g data-entity-id="req_${escapeXml(r.id)}" data-entity-kind="requirement" data-line="${r.line}" style="cursor:pointer;">
      <rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="6" fill="${pal.cardBg}" stroke="${pal.reqStroke}" stroke-width="1.6" />
      <text x="${x + boxW / 2}" y="${y + 15}" text-anchor="middle" fill="${pal.reqStroke}" font-family="Inter,system-ui,sans-serif" font-size="9" font-weight="600">«requirement»</text>
      <text x="${x + boxW / 2}" y="${y + 30}" text-anchor="middle" fill="${pal.fg}" font-family="Inter,system-ui,sans-serif" font-size="11" font-weight="700">${escapeXml(shortName)}</text>
      <text x="${x + boxW / 2}" y="${y + 44}" text-anchor="middle" fill="${pal.fgMuted}" font-family="Inter,system-ui,sans-serif" font-size="9">${escapeXml(shortDoc)}</text>
    </g>\n`;
  });

  elNodes.forEach((el, idx) => {
    const col = idx % 4;
    const row = Math.floor(idx / 4);
    const x = pad + col * (boxW + gapX);
    const y = pad + reqSectionH + row * (boxH + 22);
    const elKey = `${el.kind}:${el.name}:${el.line ?? idx}`;
    posMap.set(elKey, { x, y });
    if (!elKeyByName.has(el.name) || priorityKinds.has(el.kind)) {
      elKeyByName.set(el.name, elKey);
    }
    const shortName = el.name.length > 22 ? `${el.name.slice(0, 21)}…` : el.name;
    const sub = el.type ? `: ${el.type.slice(0, 22)}` : `Line ${el.line}`;
    nodesSvg += `<g data-entity-id="el_${escapeXml(elKey)}" data-entity-kind="${escapeXml(el.kind)}" data-line="${el.line}" style="cursor:pointer;">
      <rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="6" fill="${pal.cardBg}" stroke="${pal.partStroke}" stroke-width="1.5" />
      <text x="${x + boxW / 2}" y="${y + 15}" text-anchor="middle" fill="${pal.partStroke}" font-family="Inter,system-ui,sans-serif" font-size="9" font-weight="600">«${escapeXml(el.kind)}»</text>
      <text x="${x + boxW / 2}" y="${y + 30}" text-anchor="middle" fill="${pal.fg}" font-family="Inter,system-ui,sans-serif" font-size="11" font-weight="700">${escapeXml(shortName)}</text>
      <text x="${x + boxW / 2}" y="${y + 44}" text-anchor="middle" fill="${pal.fgMuted}" font-family="Inter,system-ui,sans-serif" font-size="9">${escapeXml(sub)}</text>
    </g>\n`;
  });

  reqNodes.forEach((r, idx) => {
    const reqPos = posMap.get(`req:${r.id}:${r.name}:${r.line ?? idx}`);
    if (!reqPos) return;
    for (const sat of r.satisfiedBy) {
      const targetName = sat.split(/[.:]+/).pop() ?? sat;
      const elKey = elKeyByName.get(sat) ?? elKeyByName.get(targetName);
      const elPos = elKey ? posMap.get(elKey) : undefined;
      if (!elPos) continue;
      const x1 = elPos.x + boxW / 2;
      const y1 = elPos.y;
      const x2 = reqPos.x + boxW / 2;
      const y2 = reqPos.y + boxH;
      const midY = (y1 + y2) / 2;
      edgesSvg += `<path d="M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}" fill="none" stroke="${pal.satStroke}" stroke-width="1.6" stroke-dasharray="5 3" marker-end="url(#sysml-sat)" />\n`;
    }
    for (const ver of r.verifiedBy) {
      const targetName = ver.split(/[.:]+/).pop() ?? ver;
      const elKey = elKeyByName.get(ver) ?? elKeyByName.get(targetName);
      const elPos = elKey ? posMap.get(elKey) : undefined;
      if (!elPos) continue;
      const x1 = elPos.x + boxW / 2 + 12;
      const y1 = elPos.y;
      const x2 = reqPos.x + boxW / 2 + 12;
      const y2 = reqPos.y + boxH;
      const midY = (y1 + y2) / 2;
      edgesSvg += `<path d="M ${x1} ${y1} C ${x1} ${midY}, ${x2} ${midY}, ${x2} ${y2}" fill="none" stroke="${pal.verStroke}" stroke-width="1.5" stroke-dasharray="3 3" marker-end="url(#sysml-ver)" />\n`;
    }
  });

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${totalW} ${totalH}" width="100%" height="100%" style="background:${pal.bg};">
  <defs>
    <pattern id="sysml-grid" width="32" height="32" patternUnits="userSpaceOnUse">
      <path d="M 32 0 L 0 0 0 32" fill="none" stroke="${pal.grid}" stroke-width="0.5" opacity="0.5" />
    </pattern>
    <marker id="sysml-sat" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.satStroke}" />
    </marker>
    <marker id="sysml-ver" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.verStroke}" />
    </marker>
  </defs>
  <rect x="0" y="0" width="${totalW}" height="${totalH}" fill="url(#sysml-grid)" />
  <g>${edgesSvg}</g>
  <g>${nodesSvg}</g>
</svg>`;
}

function maskSysmlComments(code: string): string {
  const out: string[] = [];
  let i = 0;
  const n = code.length;
  while (i < n) {
    const ch = code[i]!;
    const next = i + 1 < n ? code[i + 1]! : "";
    if (ch === '"' || ch === "'") {
      const quote = ch;
      out.push(ch);
      i++;
      while (i < n) {
        const c = code[i]!;
        out.push(c);
        i++;
        if (c === "\\" && i < n) {
          out.push(code[i]!);
          i++;
        } else if (c === quote) {
          break;
        }
      }
      continue;
    }
    if (ch === "/" && next === "/") {
      out.push(" ", " ");
      i += 2;
      while (i < n && code[i] !== "\n") {
        out.push(code[i] === "\r" ? "\r" : " ");
        i++;
      }
      continue;
    }
    if (ch === "/" && next === "*") {
      out.push(" ", " ");
      i += 2;
      while (i < n) {
        if (code[i] === "*" && i + 1 < n && code[i + 1] === "/") {
          out.push(" ", " ");
          i += 2;
          break;
        }
        out.push(code[i] === "\n" ? "\n" : code[i] === "\r" ? "\r" : " ");
        i++;
      }
      continue;
    }
    out.push(ch);
    i++;
  }
  return out.join("");
}

function computeLineStarts(code: string): number[] {
  const starts = [0];
  for (let i = 0; i < code.length; i++) {
    if (code[i] === "\n") starts.push(i + 1);
  }
  return starts;
}

function lineNumberAt(lineStarts: number[], offset: number): number {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (lineStarts[mid]! <= offset) lo = mid + 1;
    else hi = mid - 1;
  }
  return Math.max(1, hi + 1);
}

function scanSysmlElements(code: string): SysmlElementRow[] {
  const masked = maskSysmlComments(code);
  const lineStarts = computeLineStarts(masked);
  const elements: SysmlElementRow[] = [];

  const tokenRe =
    /\b(package|part\s+def|part|port\s+def|port|action\s+def|action|state\s+def|state|attribute|constraint\s+def|verification\s+def|verification)\s+([A-Za-z_]\w*)(?:\s*:\s*([A-Za-z_][\w.:]*))?/g;
  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(masked)) !== null) {
    if (m[1] && m[2]) {
      elements.push({
        kind: m[1].replace(/\s+/g, " "),
        name: m[2],
        type: m[3],
        line: lineNumberAt(lineStarts, m.index),
      });
    }
  }
  return elements;
}

function VerdictBadge({
  verdict,
  vacuous,
  missingInputs,
}: {
  verdict: SysmlRequirementVerdictRow["verdict"];
  vacuous: boolean;
  missingInputs: string[];
}): React.ReactElement {
  const label =
    verdict === "satisfied"
      ? vacuous
        ? "SATISFIED (vacuous)"
        : "SATISFIED"
      : verdict === "violated"
        ? "VIOLATED"
        : "INDETERMINATE";
  const palette =
    verdict === "satisfied"
      ? {
          bg: "var(--ms-status-pass-bg, rgba(16,185,129,0.14))",
          fg: "var(--ms-status-pass-fg, #059669)",
          border: "var(--ms-status-pass-border, rgba(16,185,129,0.35))",
        }
      : verdict === "violated"
        ? {
            bg: "var(--ms-status-fail-bg, rgba(244,63,94,0.14))",
            fg: "var(--ms-status-fail-fg, #e11d48)",
            border: "var(--ms-status-fail-border, rgba(244,63,94,0.35))",
          }
        : {
            bg: "var(--ms-status-warn-bg, rgba(245,158,11,0.14))",
            fg: "var(--ms-status-warn-fg, #d97706)",
            border: "var(--ms-status-warn-border, rgba(245,158,11,0.35))",
          };
  const tooltip = missingInputs.length > 0 ? `Missing inputs: ${missingInputs.join(", ")}` : undefined;
  return (
    <span
      title={tooltip}
      style={{
        display: "inline-block",
        fontSize: "10px",
        fontWeight: 700,
        padding: "1px 6px",
        borderRadius: "999px",
        background: palette.bg,
        color: palette.fg,
        border: `1px solid ${palette.border}`,
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </span>
  );
}

function BomMetricCell({ metric }: { metric: BomMetricValue }): React.ReactElement {
  if (metric.provenance === "missing" || metric.value === null) {
    return (
      <span
        title="Missing leaf metric"
        style={{
          fontSize: "10px",
          fontWeight: 600,
          color: "var(--ms-status-warn-fg, #d97706)",
          background: "var(--ms-status-warn-bg, rgba(245,158,11,0.12))",
          padding: "1px 5px",
          borderRadius: "4px",
        }}
      >
        MISSING
      </span>
    );
  }
  return (
    <span>
      <span>
        {formatNum(metric.value)} {metric.unit}
      </span>
      <span
        style={{
          marginLeft: "5px",
          fontSize: "9.5px",
          color: metric.provenance === "rolled-up" ? "var(--ms-brand, #0891b2)" : "var(--ms-text-3, #64748b)",
        }}
      >
        {metric.provenance === "rolled-up" ? "Σ" : "exp"}
      </span>
    </span>
  );
}

function FormalStatusPill({
  label,
  tone = "neutral",
  title,
}: {
  label: string;
  tone?: "neutral" | "success" | "warning" | "danger" | "info";
  title?: string | undefined;
}): React.ReactElement {
  const palette =
    tone === "success"
      ? {
          bg: "var(--ms-status-pass-bg, rgba(16,185,129,0.14))",
          fg: "var(--ms-status-pass-fg, #059669)",
          border: "var(--ms-status-pass-border, rgba(16,185,129,0.35))",
        }
      : tone === "danger"
        ? {
            bg: "var(--ms-status-fail-bg, rgba(244,63,94,0.14))",
            fg: "var(--ms-status-fail-fg, #e11d48)",
            border: "var(--ms-status-fail-border, rgba(244,63,94,0.35))",
          }
        : tone === "warning"
          ? {
              bg: "var(--ms-status-warn-bg, rgba(245,158,11,0.14))",
              fg: "var(--ms-status-warn-fg, #d97706)",
              border: "var(--ms-status-warn-border, rgba(245,158,11,0.35))",
            }
          : tone === "info"
            ? {
                bg: "var(--ms-status-info-bg, rgba(6,182,212,0.14))",
                fg: "var(--ms-status-info-fg, #0891b2)",
                border: "var(--ms-status-info-border, rgba(6,182,212,0.35))",
              }
            : {
                bg: "var(--ms-bg-soft, rgba(148,163,184,0.14))",
                fg: "var(--ms-text-2, #64748b)",
                border: "var(--ms-border, rgba(148,163,184,0.28))",
              };
  return (
    <span
      title={title}
      style={{
        display: "inline-block",
        fontSize: "10px",
        fontWeight: 700,
        padding: "1px 6px",
        borderRadius: "999px",
        background: palette.bg,
        color: palette.fg,
        border: `1px solid ${palette.border}`,
        whiteSpace: "nowrap",
      }}
    >
      {label}
    </span>
  );
}

function FormalVerdictBadge({
  verdict,
}: {
  verdict: Sysml2FormalVerifyResponse["verdicts"][number]["verdict"];
}): React.ReactElement {
  const tone = verdict === "SAT" ? "success" : verdict === "UNSAT" ? "danger" : "warning";
  return <FormalStatusPill label={verdict} tone={tone} />;
}

export const SysmlPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  documentUri,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const requirementVerdicts = useMemo(() => computeRequirementVerdicts(code), [code]);
  const elements = useMemo(() => scanSysmlElements(code), [code]);
  const bom = useMemo(() => computeSysmlBomRollup(code), [code]);
  const tradeStudy = useMemo(() => computeTradeStudyPareto(code, 256), [code]);
  const replay = useMemo(() => computeStateMachineReplay(code), [code]);
  const variantCount = useMemo(() => extractBrowserVariationSpec(code).variants.length, [code]);
  const renderVariantsPanel = (host as { renderVariantsPanel?: () => React.ReactNode }).renderVariantsPanel;

  // Formal Proof (Exact SMT / MUS / OMT / Proof Certificate) state
  const [formalResult, setFormalResult] = useState<Sysml2FormalVerifyResponse | null>(null);
  const [formalLoading, setFormalLoading] = useState(false);
  const [formalError, setFormalError] = useState<string | null>(null);
  const [optimizeTarget, setOptimizeTarget] = useState<string>("");
  const [optimizeSense, setOptimizeSense] = useState<"min" | "max">("min");
  const [simulateTamper, setSimulateTamper] = useState(false);
  const formalSeqRef = useRef(0);

  const visibleTabs = useMemo(() => {
    const base = [
      ...(!isInspectorMode ? [{ id: "diagram" as const, label: "Architecture Graph" }] : []),
      { id: "requirements" as const, label: "Requirements & Margins", count: requirementVerdicts.length },
      { id: "bom" as const, label: "BOM & Budgets", count: bom.rows.length },
      { id: "trade-study" as const, label: "Trade Study", count: tradeStudy.candidates.length },
      { id: "replay" as const, label: "State Replay", count: replay.steps.length },
      { id: "elements" as const, label: "Element Table", count: elements.length },
      { id: "traceability" as const, label: "Traceability" },
      {
        id: "formal" as const,
        label: "Formal Proof",
        count: formalResult ? formalResult.verdicts.length : undefined,
      },
    ];
    if (renderVariantsPanel) {
      return [...base, { id: "variants" as const, label: "Variants", count: variantCount }];
    }
    return base;
  }, [
    isInspectorMode,
    requirementVerdicts.length,
    bom.rows.length,
    tradeStudy.candidates.length,
    replay.steps.length,
    elements.length,
    formalResult,
    renderVariantsPanel,
    variantCount,
  ]);

  const [activeTab, setActiveTab] = useState<SysmlTabId>(() => {
    const requested = typeof viewConfig?.["initialTab"] === "string" ? (viewConfig["initialTab"] as SysmlTabId) : null;
    if (requested) return requested;
    return isInspectorMode ? "requirements" : "diagram";
  });
  const effectiveTab: SysmlTabId = visibleTabs.some((t) => t.id === activeTab)
    ? activeTab
    : (visibleTabs[0]?.id ?? "requirements");

  const numericAttributes = formalResult?.numericAttributes ?? [];
  const selectedOptimizeTarget =
    optimizeTarget && numericAttributes.includes(optimizeTarget) ? optimizeTarget : (numericAttributes[0] ?? "");

  const runFormalVerify = useCallback(
    async (overrides?: { optimizeTarget?: string; optimizeSense?: "min" | "max"; simulateTamper?: boolean }) => {
      if (!host.requestLsp) return;
      const seq = ++formalSeqRef.current;
      const nextTarget = overrides?.optimizeTarget !== undefined ? overrides.optimizeTarget : selectedOptimizeTarget;
      const nextSense = overrides?.optimizeSense !== undefined ? overrides.optimizeSense : optimizeSense;
      const nextTamper = overrides?.simulateTamper !== undefined ? overrides.simulateTamper : simulateTamper;
      setFormalLoading(true);
      setFormalError(null);
      try {
        const res = await host.requestLsp<Sysml2FormalVerifyResponse>("modelscript/sysml2FormalVerify", {
          uri: documentUri,
          code,
          optimizeTarget: nextTarget || undefined,
          optimizeSense: nextSense,
          includeProofManifest: true,
          simulateTamper: nextTamper,
        });
        if (seq !== formalSeqRef.current) return;
        setFormalResult(res);
        if (!res.ok && res.error) {
          setFormalError(res.error);
        }
      } catch (err) {
        if (seq !== formalSeqRef.current) return;
        setFormalError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === formalSeqRef.current) {
          setFormalLoading(false);
        }
      }
    },
    [host.requestLsp, documentUri, code, selectedOptimizeTarget, optimizeSense, simulateTamper],
  );

  const runFormalVerifyRef = useRef(runFormalVerify);
  runFormalVerifyRef.current = runFormalVerify;

  useEffect(() => {
    if (
      (effectiveTab !== "formal" && effectiveTab !== "requirements" && effectiveTab !== "trade-study") ||
      !host.requestLsp
    ) {
      return;
    }
    const timer = setTimeout(() => {
      void runFormalVerifyRef.current();
    }, 300);
    return () => clearTimeout(timer);
  }, [effectiveTab, code, documentUri, host.requestLsp]);

  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  // Trade study axis & point selection state
  const [xObjOverride, setXObjOverride] = useState<string>("");
  const [yObjOverride, setYObjOverride] = useState<string>("");
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);

  const xObjective =
    tradeStudy.objectives.find((o) => o.name === xObjOverride)?.name ?? tradeStudy.objectives[0]?.name ?? "";
  const yObjective =
    tradeStudy.objectives.find((o) => o.name === yObjOverride)?.name ??
    tradeStudy.objectives[1]?.name ??
    tradeStudy.objectives[0]?.name ??
    "";
  const selectedCandidate =
    tradeStudy.candidates.find((c) => c.id === selectedCandidateId) ??
    tradeStudy.paretoFrontier[0] ??
    tradeStudy.candidates[0] ??
    null;

  // State replay scrubber state
  const [replayStepIdx, setReplayStepIdx] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const safeReplayIdx = Math.min(replayStepIdx, Math.max(0, replay.steps.length - 1));
  const currentStep = replay.steps[safeReplayIdx] ?? null;

  useEffect(() => {
    if (!isPlaying || replay.steps.length <= 1) return;
    const timer = setInterval(() => {
      setReplayStepIdx((prev) => {
        if (prev + 1 >= replay.steps.length) {
          setIsPlaying(false);
          return prev;
        }
        return prev + 1;
      });
    }, 900);
    return () => clearInterval(timer);
  }, [isPlaying, replay.steps.length]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) || "SysML v2 Requirements & Elements";

  const isRequirementsHydrated = Boolean(formalResult?.ok);
  const hydratedRequirementVerdicts = useMemo<HydratedRequirementRow[]>(() => {
    if (!formalResult?.ok || formalResult.verdicts.length === 0) {
      return requirementVerdicts;
    }
    const normExpr = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim();
    return requirementVerdicts.map((row) => {
      const match =
        formalResult.verdicts.find((v) => v.line === row.line) ??
        formalResult.verdicts.find(
          (v) =>
            v.name === row.name ||
            v.name === row.id ||
            (v.kind === "satisfy" && (v.name.startsWith(`${row.name} (`) || v.name.startsWith(`${row.id} (`))),
        ) ??
        (row.expression
          ? formalResult.verdicts.find((v) => normExpr(v.expression) === normExpr(row.expression))
          : undefined);
      if (!match) return row;

      const mappedVerdict: SysmlRequirementVerdictRow["verdict"] =
        match.verdict === "SAT" ? "satisfied" : match.verdict === "UNSAT" ? "violated" : "indeterminate";

      return {
        ...row,
        verdict: mappedVerdict,
        missingInputs: match.verdict === "UNKNOWN" ? row.missingInputs : [],
        formalVerdict: match.verdict,
        exactValue: match.exactValue,
        interval: match.interval,
        engineTier: match.engineTier,
      };
    });
  }, [requirementVerdicts, formalResult]);

  const nonPackageCount = useMemo(() => elements.filter((e) => e.kind !== "package").length, [elements]);
  const isGraphTruncated = hydratedRequirementVerdicts.length > 24 || nonPackageCount > 24;

  const diagramSvg = useMemo(
    () => renderSysmlOverviewSvg(hydratedRequirementVerdicts, elements, canvasTheme),
    [hydratedRequirementVerdicts, elements, canvasTheme],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const reqs = hydratedRequirementVerdicts.length;
    const satisfied = hydratedRequirementVerdicts.filter((r) => r.verdict === "satisfied").length;
    const violated = hydratedRequirementVerdicts.filter((r) => r.verdict === "violated").length;
    const indeterminate = hydratedRequirementVerdicts.filter((r) => r.verdict === "indeterminate").length;
    const verified = hydratedRequirementVerdicts.filter((r) => r.verifiedBy.length > 0).length;
    return [
      { label: "Requirements", value: reqs, tone: "info" },
      {
        label: "Satisfied",
        value: `${satisfied}/${reqs}`,
        tone: satisfied === reqs && reqs > 0 ? "success" : "neutral",
      },
      { label: "Violated", value: violated, tone: violated > 0 ? "danger" : "neutral" },
      { label: "Indeterminate", value: indeterminate, tone: indeterminate > 0 ? "warning" : "neutral" },
      { label: "Verified", value: `${verified}/${reqs}`, tone: verified === reqs && reqs > 0 ? "success" : "neutral" },
      { label: "Model Elements", value: elements.length },
    ];
  }, [hydratedRequirementVerdicts, elements.length]);

  const reqColumns = useMemo<PanelDataGridColumn<HydratedRequirementRow>[]>(() => {
    const base: PanelDataGridColumn<HydratedRequirementRow>[] = [
      { key: "id", label: "ID", mono: true, sortValue: (r) => r.id, render: (r) => <strong>{r.id}</strong> },
      { key: "name", label: "Name", sortValue: (r) => r.name, render: (r) => <strong>{r.name}</strong> },
      {
        key: "doc",
        label: "Specification",
        sortValue: (r) => r.doc,
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.doc || r.expression || "—"}</span>,
      },
      {
        key: "actualValue",
        label: "Value",
        align: "right",
        mono: true,
        sortValue: (r) => r.actualValue ?? -Infinity,
        render: (r) =>
          r.actualValue !== null
            ? `${formatNum(r.actualValue)}${r.unit ? ` ${r.unit}` : ""}`
            : r.exactValue
              ? r.exactValue
              : "—",
      },
      {
        key: "limitValue",
        label: "Limit",
        align: "right",
        mono: true,
        sortValue: (r) => r.limitValue ?? -Infinity,
        render: (r) => (r.limitValue !== null ? `${formatNum(r.limitValue)}${r.unit ? ` ${r.unit}` : ""}` : "—"),
      },
      {
        key: "margin",
        label: "Margin",
        align: "right",
        mono: true,
        sortValue: (r) => r.margin ?? -Infinity,
        render: (r) => {
          if (r.margin === null) return <span style={{ color: "var(--ms-text-3)" }}>—</span>;
          const sign = r.margin > 0 ? "+" : "";
          const pctStr = r.marginPct !== null ? ` (${sign}${r.marginPct.toFixed(1)}%)` : "";
          const color =
            r.verdict === "satisfied"
              ? "var(--ms-status-pass-fg, #059669)"
              : r.verdict === "violated"
                ? "var(--ms-status-fail-fg, #e11d48)"
                : "var(--ms-text-2)";
          return (
            <span style={{ color, fontWeight: 600 }}>
              {sign}
              {formatNum(r.margin)}
              {r.unit ? ` ${r.unit}` : ""}
              {pctStr}
            </span>
          );
        },
      },
      {
        key: "verdict",
        label: "Verdict",
        sortValue: (r) => r.verdict,
        render: (r) => <VerdictBadge verdict={r.verdict} vacuous={r.vacuous} missingInputs={r.missingInputs} />,
      },
      {
        key: "satisfiedBy",
        label: "Satisfied By",
        mono: true,
        sortValue: (r) => r.satisfiedBy.join(", "),
        render: (r) => (r.satisfiedBy.length > 0 ? r.satisfiedBy.join(", ") : "—"),
      },
      {
        key: "verifiedBy",
        label: "Verified By",
        mono: true,
        sortValue: (r) => r.verifiedBy.join(", "),
        render: (r) => (r.verifiedBy.length > 0 ? r.verifiedBy.join(", ") : "—"),
      },
    ];
    if (isRequirementsHydrated) {
      base.splice(
        7,
        0,
        {
          key: "exactValue",
          label: "Exact / Interval",
          mono: true,
          sortValue: (r) => r.exactValue ?? r.interval ?? "",
          render: (r) => {
            if (r.exactValue && r.interval) {
              return (
                <span>
                  <strong>{r.exactValue}</strong> <span style={{ color: "var(--ms-text-3)" }}>{r.interval}</span>
                </span>
              );
            }
            if (r.exactValue) return <strong>{r.exactValue}</strong>;
            if (r.interval) return <span style={{ color: "var(--ms-text-2)" }}>{r.interval}</span>;
            return <span style={{ color: "var(--ms-text-3)" }}>—</span>;
          },
        },
        {
          key: "engineTier",
          label: "Solver Tier",
          mono: true,
          sortValue: (r) => r.engineTier ?? "",
          render: (r) =>
            r.engineTier ? (
              <FormalStatusPill label={r.engineTier} tone="neutral" />
            ) : (
              <span style={{ color: "var(--ms-text-3)" }}>—</span>
            ),
        },
      );
    }
    return base;
  }, [isRequirementsHydrated]);

  const bomColumns = useMemo<PanelDataGridColumn<BomNode>[]>(
    () => [
      {
        key: "name",
        label: "Part",
        sortValue: (b) => b.name,
        render: (b) => (
          <span style={{ paddingLeft: `${b.depth * 14}px`, display: "inline-flex", alignItems: "center", gap: "4px" }}>
            {b.depth > 0 && <span style={{ color: "var(--ms-text-3)" }}>└</span>}
            <strong>{b.name}</strong>
          </span>
        ),
      },
      {
        key: "typeName",
        label: "Type",
        mono: true,
        sortValue: (b) => b.typeName ?? "",
        render: (b) => <span style={{ color: "var(--ms-text-2)" }}>{b.typeName ?? "—"}</span>,
      },
      {
        key: "quantity",
        label: "Qty",
        align: "right",
        mono: true,
        sortValue: (b) => b.quantity,
        render: (b) => (b.totalQuantity !== b.quantity ? `${b.quantity} (×${b.totalQuantity})` : String(b.quantity)),
      },
      {
        key: "mass",
        label: "Mass",
        align: "right",
        mono: true,
        sortValue: (b) => b.mass.value ?? -Infinity,
        render: (b) => <BomMetricCell metric={b.mass} />,
      },
      {
        key: "power",
        label: "Power",
        align: "right",
        mono: true,
        sortValue: (b) => b.power.value ?? -Infinity,
        render: (b) => <BomMetricCell metric={b.power} />,
      },
      {
        key: "cost",
        label: "Cost",
        align: "right",
        mono: true,
        sortValue: (b) => b.cost.value ?? -Infinity,
        render: (b) => <BomMetricCell metric={b.cost} />,
      },
      {
        key: "pctMass",
        label: "% Mass",
        align: "right",
        mono: true,
        sortValue: (b) => b.mass.pctOfTotal,
        render: (b) => (b.mass.value !== null ? `${b.mass.pctOfTotal.toFixed(1)}%` : "—"),
      },
      {
        key: "status",
        label: "Status",
        sortValue: (b) => b.missingLeafCount,
        render: (b) =>
          b.missingLeafCount > 0 ? (
            <span
              style={{
                fontSize: "10px",
                fontWeight: 700,
                padding: "1px 6px",
                borderRadius: "999px",
                background: "var(--ms-status-warn-bg, rgba(245,158,11,0.14))",
                color: "var(--ms-status-warn-fg, #d97706)",
                border: "1px solid var(--ms-status-warn-border, rgba(245,158,11,0.35))",
              }}
            >
              {b.missingLeafCount} MISSING
            </span>
          ) : (
            <span
              style={{
                fontSize: "10px",
                fontWeight: 700,
                padding: "1px 6px",
                borderRadius: "999px",
                background: "var(--ms-status-pass-bg, rgba(16,185,129,0.14))",
                color: "var(--ms-status-pass-fg, #059669)",
                border: "1px solid var(--ms-status-pass-border, rgba(16,185,129,0.35))",
              }}
            >
              COMPLETE
            </span>
          ),
      },
    ],
    [],
  );

  const elementColumns = useMemo<PanelDataGridColumn<SysmlElementRow>[]>(
    () => [
      {
        key: "kind",
        label: "Kind",
        mono: true,
        sortValue: (e) => e.kind,
        render: (e) => <span style={{ color: "var(--ms-brand)" }}>{e.kind}</span>,
      },
      { key: "name", label: "Name", mono: true, sortValue: (e) => e.name, render: (e) => <strong>{e.name}</strong> },
      {
        key: "type",
        label: "Type",
        mono: true,
        sortValue: (e) => e.type ?? "",
        render: (e) => <span style={{ color: "var(--ms-text-2)" }}>{e.type ?? "—"}</span>,
      },
      {
        key: "line",
        label: "Line",
        align: "right",
        mono: true,
        sortValue: (e) => e.line,
        render: (e) => <span style={{ color: "var(--ms-text-3)" }}>L{e.line}</span>,
      },
    ],
    [],
  );

  const formalKpis = useMemo<PanelKpiItem[]>(() => {
    if (!formalResult) {
      return [
        { label: "SAT", value: "—", tone: "neutral" },
        { label: "UNSAT", value: "—", tone: "neutral" },
        { label: "UNKNOWN", value: "—", tone: "neutral" },
        { label: "Latency", value: "—", unit: "ms", tone: "neutral" },
      ];
    }
    const { sat, unsat, unknown } = formalResult.counts;
    return [
      { label: "SAT", value: sat, tone: sat > 0 && unsat === 0 ? "success" : "neutral" },
      { label: "UNSAT", value: unsat, tone: unsat > 0 ? "danger" : "neutral" },
      { label: "UNKNOWN", value: unknown, tone: unknown > 0 ? "warning" : "neutral" },
      {
        label: "Latency",
        value: formalResult.durationMs < 10 ? formalResult.durationMs.toFixed(1) : Math.round(formalResult.durationMs),
        unit: "ms",
        tone: "info",
      },
      { label: "Verdicts", value: formalResult.verdicts.length, tone: "neutral" },
    ];
  }, [formalResult]);

  type FormalVerdictRow = Sysml2FormalVerifyResponse["verdicts"][number];
  const formalColumns = useMemo<PanelDataGridColumn<FormalVerdictRow>[]>(
    () => [
      {
        key: "name",
        label: "Constraint",
        sortValue: (r) => r.name,
        render: (r) => <strong>{r.name}</strong>,
      },
      {
        key: "kind",
        label: "Kind",
        mono: true,
        sortValue: (r) => r.kind,
        render: (r) => <span style={{ color: "var(--ms-brand)" }}>{r.kind}</span>,
      },
      {
        key: "expression",
        label: "Expression",
        mono: true,
        sortValue: (r) => r.expression,
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.expression}</span>,
      },
      {
        key: "verdict",
        label: "Verdict",
        sortValue: (r) => r.verdict,
        render: (r) => <FormalVerdictBadge verdict={r.verdict} />,
      },
      {
        key: "exactValue",
        label: "Exact / Interval",
        mono: true,
        sortValue: (r) => r.exactValue ?? r.interval ?? "",
        render: (r) => {
          if (r.exactValue && r.interval) {
            return (
              <span>
                <strong>{r.exactValue}</strong> <span style={{ color: "var(--ms-text-3)" }}>{r.interval}</span>
              </span>
            );
          }
          if (r.exactValue) return <strong>{r.exactValue}</strong>;
          if (r.interval) return <span style={{ color: "var(--ms-text-2)" }}>{r.interval}</span>;
          return <span style={{ color: "var(--ms-text-3)" }}>—</span>;
        },
      },
      {
        key: "dimension",
        label: "7D ISQ Dim",
        mono: true,
        sortValue: (r) => r.dimension ?? "",
        render: (r) =>
          r.dimension ? (
            <FormalStatusPill label={r.dimension} tone="info" />
          ) : (
            <span style={{ color: "var(--ms-text-3)" }}>—</span>
          ),
      },
      {
        key: "engineTier",
        label: "Solver Tier",
        mono: true,
        sortValue: (r) => r.engineTier,
        render: (r) => <FormalStatusPill label={r.engineTier} tone="neutral" />,
      },
      {
        key: "line",
        label: "Line",
        align: "right",
        mono: true,
        sortValue: (r) => r.line,
        render: (r) => <span style={{ color: "var(--ms-text-3)" }}>L{r.line}</span>,
      },
    ],
    [],
  );

  const handleDownloadProofJson = () => {
    if (!host.exportFile || !formalResult?.proof) return;
    host.exportFile(
      "sysml2-formal-proof.json",
      JSON.stringify(formalResult.proof.manifest, null, 2),
      "application/json",
    );
  };

  const handleExportCsv = () => {
    if (!host.exportFile) return;
    const rows = [
      [
        "ID",
        "Name",
        "Documentation",
        "Value",
        "Limit",
        "Margin",
        "Unit",
        "Verdict",
        "MissingInputs",
        "SatisfiedBy",
        "VerifiedBy",
        "Line",
      ].join(","),
      ...hydratedRequirementVerdicts.map((r) =>
        [
          JSON.stringify(r.id),
          JSON.stringify(r.name),
          JSON.stringify(r.doc),
          r.actualValue ?? "",
          r.limitValue ?? "",
          r.margin ?? "",
          JSON.stringify(r.unit),
          JSON.stringify(r.verdict),
          JSON.stringify(r.missingInputs.join("; ")),
          JSON.stringify(r.satisfiedBy.join("; ")),
          JSON.stringify(r.verifiedBy.join("; ")),
          String(r.line),
        ].join(","),
      ),
    ];
    host.exportFile("sysml-requirements.csv", rows.join("\n"), "text/csv");
  };

  const handleExportBomCsv = () => {
    if (!host.exportFile) return;
    const csvRows = [
      [
        "Part",
        "Type",
        "Depth",
        "Qty",
        "TotalQty",
        "Mass(kg)",
        "MassProvenance",
        "Power(W)",
        "PowerProvenance",
        "Cost(USD)",
        "CostProvenance",
        "Volume(m^3)",
        "PctMass",
        "MissingLeafCount",
        "Line",
      ].join(","),
      ...bom.rows.map((r) =>
        [
          JSON.stringify(r.id),
          JSON.stringify(r.typeName ?? ""),
          String(r.depth),
          String(r.quantity),
          String(r.totalQuantity),
          r.mass.value ?? "",
          JSON.stringify(r.mass.provenance),
          r.power.value ?? "",
          JSON.stringify(r.power.provenance),
          r.cost.value ?? "",
          JSON.stringify(r.cost.provenance),
          r.volume.value ?? "",
          r.mass.pctOfTotal.toFixed(2),
          String(r.missingLeafCount),
          String(r.sourceLine),
        ].join(","),
      ),
    ];
    host.exportFile("sysml-bom.csv", csvRows.join("\n"), "text/csv");
  };

  // Scatter plot layout geometry
  const plotGeometry = useMemo(() => {
    if (!xObjective || !yObjective || tradeStudy.candidates.length === 0) return null;
    const width = 540;
    const height = 280;
    const padL = 56;
    const padR = 24;
    const padT = 20;
    const padB = 40;
    const plotW = width - padL - padR;
    const plotH = height - padT - padB;

    const xs = tradeStudy.candidates.map((c) => c.objectives[xObjective] ?? 0);
    const ys = tradeStudy.candidates.map((c) => c.objectives[yObjective] ?? 0);
    let minX = Math.min(...xs);
    let maxX = Math.max(...xs);
    let minY = Math.min(...ys);
    let maxY = Math.max(...ys);
    if (minX === maxX) {
      minX -= 1;
      maxX += 1;
    }
    if (minY === maxY) {
      minY -= 1;
      maxY += 1;
    }

    const toSvgX = (v: number) => padL + ((v - minX) / (maxX - minX)) * plotW;
    const toSvgY = (v: number) => padT + plotH - ((v - minY) / (maxY - minY)) * plotH;

    const paretoIds = new Set(tradeStudy.paretoFrontier.map((c) => c.id));
    const sortedPareto = [...tradeStudy.paretoFrontier].sort(
      (a, b) => (a.objectives[xObjective] ?? 0) - (b.objectives[xObjective] ?? 0),
    );
    const polylinePoints = sortedPareto
      .map(
        (c) =>
          `${toSvgX(c.objectives[xObjective] ?? 0).toFixed(1)},${toSvgY(c.objectives[yObjective] ?? 0).toFixed(1)}`,
      )
      .join(" ");

    return {
      width,
      height,
      padL,
      padR,
      padT,
      padB,
      plotW,
      plotH,
      minX,
      maxX,
      minY,
      maxY,
      toSvgX,
      toSvgY,
      paretoIds,
      polylinePoints,
    };
  }, [tradeStudy, xObjective, yObjective]);

  const isLight = colorMode === "light";
  const plotPal = isLight
    ? {
        bg: "#f8fafc",
        grid: "#cbd5e1",
        axis: "#475569",
        dominated: "#94a3b8",
        infeasible: "#f43f5e",
        pareto: "#0891b2",
        topsis: "#d97706",
        fg: "#0f172a",
      }
    : {
        bg: "#0b0f19",
        grid: "#1e293b",
        axis: "#94a3b8",
        dominated: "#64748b",
        infeasible: "#fb7185",
        pareto: "#22d3ee",
        topsis: "#fbbf24",
        fg: "#f8fafc",
      };

  const isApolloModel = isApolloPresetModel(code);
  const hasUnitConflict = /\bunitConflict\b/.test(code) || /\bbadMass\b/.test(code);
  const isNominalPreset =
    !hasUnitConflict &&
    (isApolloModel ? /tliPayloadMass\s*<=\s*46000\s*\[kg\]/.test(code) : /packMass\s*<=\s*360\s*\[kg\]/.test(code));
  const isTightenPreset =
    !hasUnitConflict &&
    (isApolloModel ? /tliPayloadMass\s*<=\s*43500\s*\[kg\]/.test(code) : /packMass\s*<=\s*340\s*\[kg\]/.test(code));

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="SysML v2 MBSE"
        badge={{ label: "SysML v2", tone: "info" }}
        actions={
          <>
            {effectiveTab === "diagram" && host.exportFile && diagramSvg && (
              <PanelButton onClick={() => host.exportFile?.("sysml2-architecture.svg", diagramSvg, "image/svg+xml")}>
                Export SVG
              </PanelButton>
            )}
            {effectiveTab === "bom" && host.exportFile && (
              <PanelButton onClick={handleExportBomCsv} disabled={bom.rows.length === 0}>
                Export BOM CSV
              </PanelButton>
            )}
            {host.exportFile && hydratedRequirementVerdicts.length > 0 && (
              <PanelButton onClick={handleExportCsv}>Export CSV</PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "sysml2", title)}
              >
                Open in Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<SysmlTabId> activeTab={effectiveTab} onSelect={setActiveTab} tabs={visibleTabs} />

      {effectiveTab === "diagram" && (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {isGraphTruncated && (
            <div
              role="status"
              style={{
                padding: "5px 12px",
                fontSize: "11px",
                color: "var(--ms-text-2)",
                background: "var(--ms-status-info-bg, rgba(6,182,212,0.08))",
                borderBottom: "1px solid var(--ms-border)",
                flexShrink: 0,
              }}
            >
              Showing first {Math.min(24, hydratedRequirementVerdicts.length)} of {hydratedRequirementVerdicts.length}{" "}
              requirements and {Math.min(24, nonPackageCount)} of {nonPackageCount} model elements in the Architecture
              Graph. Use the Requirements & Margins or Element Table tabs to inspect all items.
            </div>
          )}
          <PanelSvgStage
            svg={diagramSvg}
            canvasTheme={canvasTheme}
            onToggleCanvasTheme={() =>
              setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
            }
            onRevealLine={host.onRevealLine}
            emptyMessage="Add SysML v2 requirements, parts, or actions to visualize the Architecture & Traceability Graph."
          />
        </div>
      )}

      {effectiveTab === "requirements" && (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {formalResult?.ok && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "8px",
                padding: "6px 12px",
                borderBottom: "1px solid var(--ms-border)",
                background: "var(--ms-bg-alt)",
                fontSize: "11.5px",
                flexWrap: "wrap",
                flexShrink: 0,
              }}
            >
              <span style={{ color: "var(--ms-text-2)", fontWeight: 600 }}>Requirements &amp; Margins</span>
              <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                <span style={{ fontSize: "11px", color: "var(--ms-text-3)", fontVariantNumeric: "tabular-nums" }}>
                  {formalResult.durationMs.toFixed(1)} ms
                </span>
                <FormalStatusPill
                  label="Exact SMT Hydrated"
                  tone="info"
                  title="Verdicts, exact rational values, and solver tiers hydrated from modelscript/sysml2FormalVerify."
                />
              </div>
            </div>
          )}
          <PanelDataGrid
            rows={hydratedRequirementVerdicts}
            columns={reqColumns}
            rowKey={(r) => `${r.id}-${r.line}`}
            searchPlaceholder="Filter requirements by ID, name, verdict, or specification…"
            onRowClick={(r) => host.onRevealLine?.(r.line, r.name)}
            emptyMessage="No SysML v2 requirements declared in this model."
          />
        </div>
      )}

      {effectiveTab === "bom" && (
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
          {bom.rows.length > 0 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "16px",
                padding: "6px 12px",
                borderBottom: "1px solid var(--ms-border)",
                background: "var(--ms-bg-alt)",
                fontSize: "11.5px",
                flexWrap: "wrap",
                flexShrink: 0,
              }}
            >
              <span>
                <strong>Total Mass:</strong> {formatNum(bom.totals.totalMass)} kg
              </span>
              <span>
                <strong>Total Power:</strong> {formatNum(bom.totals.totalPower)} W
              </span>
              <span>
                <strong>Total Cost:</strong> {formatNum(bom.totals.totalCost)} USD
              </span>
              <span>
                <strong>Volume:</strong> {formatNum(bom.totals.totalVolume, 4)} m³
              </span>
              {bom.totals.hasMissingData && (
                <span
                  style={{
                    color: "var(--ms-status-warn-fg, #d97706)",
                    fontWeight: 600,
                    marginLeft: "auto",
                  }}
                >
                  ⚠ {bom.totals.missingDataCount} missing leaf metric(s)
                </span>
              )}
            </div>
          )}
          <PanelDataGrid
            rows={bom.rows}
            columns={bomColumns}
            rowKey={(b) => `${b.id}-${b.sourceLine}`}
            searchPlaceholder="Filter BOM parts by name or type…"
            onRowClick={(b) => host.onRevealLine?.(b.sourceLine, b.name)}
            emptyMessage="No SysML v2 part definitions or assemblies found for BOM rollup."
          />
        </div>
      )}

      {effectiveTab === "trade-study" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          {formalResult?.dsePruning && formalResult.dsePruning.totalCombinations > 0 && (
            <div
              role="status"
              style={{
                padding: "8px 12px",
                borderRadius: "6px",
                background: "var(--ms-status-info-bg, rgba(6,182,212,0.14))",
                border: "1px solid var(--ms-status-info-border, rgba(6,182,212,0.45))",
                color: "var(--ms-text-1)",
                fontSize: "12px",
                fontWeight: 600,
                fontVariantNumeric: "tabular-nums",
                display: "flex",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
              }}
            >
              <FormalStatusPill label="SMT DSE" tone="info" />
              <span>
                Exact SMT Pre-Pruning: Pruned {formalResult.dsePruning.prunedCount} /{" "}
                {formalResult.dsePruning.totalCombinations} infeasible discrete architectures in{" "}
                {formalResult.dsePruning.durationMs < 10
                  ? formalResult.dsePruning.durationMs.toFixed(1)
                  : Math.round(formalResult.dsePruning.durationMs)}{" "}
                ms before evaluation ({formalResult.dsePruning.feasibleCount} feasible).
              </span>
            </div>
          )}
          {tradeStudy.candidates.length === 0 || !plotGeometry ? (
            <div style={{ padding: "28px 16px", textAlign: "center", color: "var(--ms-text-2)" }}>
              No trade study, variation, or bounded parameter sweep found in this model. Add `variation`/`variant` or
              `analysis`/`trade` blocks with objectives to synthesize a Pareto frontier.
            </div>
          ) : (
            <>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "12px",
                  flexWrap: "wrap",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
                  fontSize: "12px",
                }}
              >
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                  <span style={{ color: "var(--ms-text-2)", fontWeight: 600 }}>X Axis</span>
                  <select
                    aria-label="Trade Study X Axis"
                    value={xObjective}
                    onChange={(e) => setXObjOverride(e.target.value)}
                    style={{
                      padding: "3px 6px",
                      borderRadius: "4px",
                      border: "1px solid var(--ms-border)",
                      background: "var(--ms-bg)",
                      color: "var(--ms-text-1)",
                      fontSize: "12px",
                    }}
                  >
                    {tradeStudy.objectives.map((o) => (
                      <option key={`x-${o.name}`} value={o.name}>
                        {o.name} ({o.direction})
                      </option>
                    ))}
                  </select>
                </label>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                  <span style={{ color: "var(--ms-text-2)", fontWeight: 600 }}>Y Axis</span>
                  <select
                    aria-label="Trade Study Y Axis"
                    value={yObjective}
                    onChange={(e) => setYObjOverride(e.target.value)}
                    style={{
                      padding: "3px 6px",
                      borderRadius: "4px",
                      border: "1px solid var(--ms-border)",
                      background: "var(--ms-bg)",
                      color: "var(--ms-text-1)",
                      fontSize: "12px",
                    }}
                  >
                    {tradeStudy.objectives.map((o) => (
                      <option key={`y-${o.name}`} value={o.name}>
                        {o.name} ({o.direction})
                      </option>
                    ))}
                  </select>
                </label>
                <span style={{ marginLeft: "auto", color: "var(--ms-text-2)", fontVariantNumeric: "tabular-nums" }}>
                  {tradeStudy.candidates.length} candidates · {tradeStudy.paretoFrontier.length} Pareto ·{" "}
                  {tradeStudy.infeasibleCount} infeasible
                  {tradeStudy.topsisBestId ? ` · ★ TOPSIS #1: ${tradeStudy.topsisBestId}` : ""}
                </span>
              </div>

              <div style={{ display: "flex", gap: "12px", flexWrap: "wrap", alignItems: "flex-start" }}>
                <div
                  style={{
                    flex: "1 1 360px",
                    border: "1px solid var(--ms-border)",
                    borderRadius: "6px",
                    overflow: "hidden",
                    background: plotPal.bg,
                  }}
                >
                  <svg
                    role="img"
                    aria-label="Trade Study Pareto Scatter Plot"
                    viewBox={`0 0 ${plotGeometry.width} ${plotGeometry.height}`}
                    width="100%"
                    style={{ display: "block", background: plotPal.bg }}
                  >
                    {/* Grid lines */}
                    {[0, 0.25, 0.5, 0.75, 1].map((t) => {
                      const gx = plotGeometry.padL + t * plotGeometry.plotW;
                      const gy = plotGeometry.padT + t * plotGeometry.plotH;
                      return (
                        <g key={`grid-${t}`}>
                          <line
                            x1={gx}
                            y1={plotGeometry.padT}
                            x2={gx}
                            y2={plotGeometry.padT + plotGeometry.plotH}
                            stroke={plotPal.grid}
                            strokeWidth="0.7"
                            strokeDasharray="3 3"
                          />
                          <line
                            x1={plotGeometry.padL}
                            y1={gy}
                            x2={plotGeometry.padL + plotGeometry.plotW}
                            y2={gy}
                            stroke={plotPal.grid}
                            strokeWidth="0.7"
                            strokeDasharray="3 3"
                          />
                        </g>
                      );
                    })}
                    {/* Axes */}
                    <line
                      x1={plotGeometry.padL}
                      y1={plotGeometry.padT + plotGeometry.plotH}
                      x2={plotGeometry.padL + plotGeometry.plotW}
                      y2={plotGeometry.padT + plotGeometry.plotH}
                      stroke={plotPal.axis}
                      strokeWidth="1.2"
                    />
                    <line
                      x1={plotGeometry.padL}
                      y1={plotGeometry.padT}
                      x2={plotGeometry.padL}
                      y2={plotGeometry.padT + plotGeometry.plotH}
                      stroke={plotPal.axis}
                      strokeWidth="1.2"
                    />
                    {/* Axis Labels */}
                    <text
                      x={plotGeometry.padL + plotGeometry.plotW / 2}
                      y={plotGeometry.height - 8}
                      textAnchor="middle"
                      fill={plotPal.fg}
                      fontSize="11"
                      fontWeight="600"
                    >
                      {xObjective}
                    </text>
                    <text
                      x={14}
                      y={plotGeometry.padT + plotGeometry.plotH / 2}
                      textAnchor="middle"
                      transform={`rotate(-90 14 ${plotGeometry.padT + plotGeometry.plotH / 2})`}
                      fill={plotPal.fg}
                      fontSize="11"
                      fontWeight="600"
                    >
                      {yObjective}
                    </text>
                    {/* Axis ticks */}
                    <text x={plotGeometry.padL} y={plotGeometry.height - 22} fill={plotPal.axis} fontSize="9">
                      {formatNum(plotGeometry.minX)}
                    </text>
                    <text
                      x={plotGeometry.padL + plotGeometry.plotW}
                      y={plotGeometry.height - 22}
                      textAnchor="end"
                      fill={plotPal.axis}
                      fontSize="9"
                    >
                      {formatNum(plotGeometry.maxX)}
                    </text>
                    <text
                      x={plotGeometry.padL - 6}
                      y={plotGeometry.padT + plotGeometry.plotH}
                      textAnchor="end"
                      fill={plotPal.axis}
                      fontSize="9"
                    >
                      {formatNum(plotGeometry.minY)}
                    </text>
                    <text
                      x={plotGeometry.padL - 6}
                      y={plotGeometry.padT + 8}
                      textAnchor="end"
                      fill={plotPal.axis}
                      fontSize="9"
                    >
                      {formatNum(plotGeometry.maxY)}
                    </text>

                    {/* Pareto frontier polyline */}
                    {plotGeometry.polylinePoints && (
                      <polyline
                        fill="none"
                        stroke={plotPal.pareto}
                        strokeWidth="2"
                        strokeDasharray="4 2"
                        points={plotGeometry.polylinePoints}
                      />
                    )}

                    {/* Candidate points */}
                    {tradeStudy.candidates.map((c) => {
                      const cx = plotGeometry.toSvgX(c.objectives[xObjective] ?? 0);
                      const cy = plotGeometry.toSvgY(c.objectives[yObjective] ?? 0);
                      const isPareto = plotGeometry.paretoIds.has(c.id);
                      const isTopsis = c.id === tradeStudy.topsisBestId;
                      const isSelected = selectedCandidate?.id === c.id;

                      if (isTopsis) {
                        return (
                          <g key={c.id} onClick={() => setSelectedCandidateId(c.id)} style={{ cursor: "pointer" }}>
                            <circle
                              cx={cx}
                              cy={cy}
                              r={isSelected ? 10 : 8}
                              fill={plotPal.topsis}
                              fillOpacity="0.22"
                              stroke={plotPal.topsis}
                              strokeWidth="2"
                            />
                            <text
                              x={cx}
                              y={cy + 4}
                              textAnchor="middle"
                              fill={plotPal.topsis}
                              fontSize="12"
                              fontWeight="700"
                            >
                              ★
                            </text>
                          </g>
                        );
                      }

                      return (
                        <circle
                          key={c.id}
                          cx={cx}
                          cy={cy}
                          r={isPareto ? (isSelected ? 6.5 : 5) : isSelected ? 5 : 3.5}
                          fill={!c.isFeasible ? "none" : isPareto ? plotPal.pareto : plotPal.dominated}
                          fillOpacity={isPareto ? 0.9 : 0.65}
                          stroke={
                            !c.isFeasible
                              ? plotPal.infeasible
                              : isSelected
                                ? plotPal.fg
                                : isPareto
                                  ? plotPal.pareto
                                  : "none"
                          }
                          strokeWidth={!c.isFeasible || isSelected ? 1.5 : 1}
                          onClick={() => setSelectedCandidateId(c.id)}
                          style={{ cursor: "pointer" }}
                        />
                      );
                    })}
                  </svg>
                </div>

                {/* Point Inspector */}
                {selectedCandidate && (
                  <div
                    style={{
                      flex: "0 1 250px",
                      minWidth: "220px",
                      padding: "10px 12px",
                      borderRadius: "6px",
                      border: "1px solid var(--ms-border)",
                      background: "var(--ms-bg-alt)",
                      fontSize: "12px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <strong>{selectedCandidate.id}</strong>
                      {selectedCandidate.id === tradeStudy.topsisBestId ? (
                        <span style={{ color: "var(--ms-warning)", fontWeight: 700, fontSize: "10.5px" }}>
                          ★ TOPSIS #1
                        </span>
                      ) : selectedCandidate.rank === 1 ? (
                        <span style={{ color: "var(--ms-brand)", fontWeight: 700, fontSize: "10.5px" }}>PARETO</span>
                      ) : !selectedCandidate.isFeasible ? (
                        <span style={{ color: "var(--ms-danger)", fontWeight: 700, fontSize: "10.5px" }}>
                          INFEASIBLE
                        </span>
                      ) : (
                        <span style={{ color: "var(--ms-text-3)", fontSize: "10.5px" }}>DOMINATED</span>
                      )}
                    </div>
                    {selectedCandidate.topsisScore !== undefined && (
                      <div style={{ fontSize: "11px", color: "var(--ms-text-2)", fontVariantNumeric: "tabular-nums" }}>
                        TOPSIS Score: <strong>{selectedCandidate.topsisScore.toFixed(4)}</strong>
                      </div>
                    )}
                    <div style={{ borderTop: "1px solid var(--ms-divider)", paddingTop: "6px" }}>
                      <div
                        style={{ fontSize: "10.5px", color: "var(--ms-text-3)", fontWeight: 600, marginBottom: "4px" }}
                      >
                        OBJECTIVES
                      </div>
                      {Object.entries(selectedCandidate.objectives).map(([k, v]) => (
                        <div
                          key={`obj-${k}`}
                          style={{
                            display: "flex",
                            justifyContent: "space-between",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          <span style={{ color: "var(--ms-text-2)" }}>{k}</span>
                          <strong>{formatNum(v, 3)}</strong>
                        </div>
                      ))}
                    </div>
                    {Object.keys(selectedCandidate.parameters).length > 0 && (
                      <div style={{ borderTop: "1px solid var(--ms-divider)", paddingTop: "6px" }}>
                        <div
                          style={{
                            fontSize: "10.5px",
                            color: "var(--ms-text-3)",
                            fontWeight: 600,
                            marginBottom: "4px",
                          }}
                        >
                          PARAMETERS
                        </div>
                        {Object.entries(selectedCandidate.parameters).map(([k, v]) => (
                          <div
                            key={`param-${k}`}
                            style={{
                              display: "flex",
                              justifyContent: "space-between",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            <span style={{ color: "var(--ms-text-2)" }}>{k}</span>
                            <span>{formatNum(v, 3)}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {effectiveTab === "replay" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          {replay.steps.length === 0 || !currentStep ? (
            <div style={{ padding: "28px 16px", textAlign: "center", color: "var(--ms-text-2)" }}>
              No SysML v2 `state def` / `state` transitions found to replay.
            </div>
          ) : (
            <>
              {/* Scrubber Controls */}
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  flexWrap: "wrap",
                  padding: "8px 10px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
                }}
              >
                <PanelButton
                  disabled={safeReplayIdx <= 0}
                  onClick={() => {
                    setIsPlaying(false);
                    setReplayStepIdx((i) => Math.max(0, i - 1));
                  }}
                >
                  Prev
                </PanelButton>
                <PanelButton
                  variant={isPlaying ? "primary" : "default"}
                  disabled={replay.steps.length <= 1}
                  onClick={() => setIsPlaying((p) => !p)}
                >
                  {isPlaying ? "Pause" : "Play"}
                </PanelButton>
                <PanelButton
                  disabled={safeReplayIdx >= replay.steps.length - 1}
                  onClick={() => {
                    setIsPlaying(false);
                    setReplayStepIdx((i) => Math.min(replay.steps.length - 1, i + 1));
                  }}
                >
                  Next
                </PanelButton>
                <span style={{ fontSize: "12px", fontWeight: 600, fontVariantNumeric: "tabular-nums" }}>
                  Step {safeReplayIdx + 1} / {replay.steps.length}
                </span>
                <span
                  onClick={() => host.onRevealLine?.(currentStep.line, currentStep.state)}
                  style={{
                    marginLeft: "auto",
                    fontSize: "11px",
                    fontWeight: 700,
                    padding: "2px 8px",
                    borderRadius: "999px",
                    background: "var(--ms-status-info-bg, rgba(6,182,212,0.14))",
                    color: "var(--ms-status-info-fg, #0891b2)",
                    border: "1px solid var(--ms-status-info-border, rgba(6,182,212,0.35))",
                    cursor: host.onRevealLine ? "pointer" : "default",
                  }}
                >
                  Active State: {currentStep.state}
                </span>
              </div>

              {/* Active Snapshot & Per-Step Requirement Verdicts */}
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: "6px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-alt)",
                  display: "flex",
                  flexDirection: "column",
                  gap: "8px",
                }}
              >
                <div style={{ display: "flex", gap: "12px", flexWrap: "wrap", fontSize: "12px" }}>
                  <span>
                    <strong>Trigger:</strong> {currentStep.trigger}
                  </span>
                  <span>
                    <strong>Guard:</strong> {currentStep.guard ?? "none"}
                  </span>
                  {Object.entries(currentStep.snapshot).map(([k, v]) => (
                    <span
                      key={`snap-${k}`}
                      style={{ fontFamily: "var(--ms-font-mono)", fontSize: "11px", color: "var(--ms-text-2)" }}
                    >
                      {k}={typeof v === "number" ? formatNum(v, 3) : String(v)}
                    </span>
                  ))}
                </div>

                {currentStep.requirementVerdicts.length > 0 && (
                  <div
                    style={{
                      display: "flex",
                      flexWrap: "wrap",
                      gap: "6px",
                      borderTop: "1px solid var(--ms-divider)",
                      paddingTop: "8px",
                    }}
                  >
                    {currentStep.requirementVerdicts.map((rv) => (
                      <div
                        key={`step-req-${rv.id}`}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          padding: "3px 8px",
                          borderRadius: "6px",
                          background: "var(--ms-bg)",
                          border: "1px solid var(--ms-border)",
                          fontSize: "11px",
                        }}
                      >
                        <strong>{rv.name}</strong>
                        <VerdictBadge verdict={rv.verdict} vacuous={rv.vacuous} missingInputs={rv.missingInputs} />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Transition Trace Log */}
              <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                {replay.steps.map((st) => {
                  const isActive = st.stepIndex === safeReplayIdx;
                  return (
                    <div
                      key={`trace-step-${st.stepIndex}`}
                      onClick={() => {
                        setIsPlaying(false);
                        setReplayStepIdx(st.stepIndex);
                        host.onRevealLine?.(st.line, st.state);
                      }}
                      style={{
                        padding: "7px 10px",
                        borderRadius: "6px",
                        background: isActive ? "var(--ms-brand-soft, rgba(8,145,178,0.12))" : "var(--ms-bg-alt)",
                        border: `1px solid ${isActive ? "var(--ms-brand, #0891b2)" : "var(--ms-border)"}`,
                        cursor: "pointer",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: "12px",
                      }}
                    >
                      <span>
                        <strong>#{st.stepIndex + 1}</strong>{" "}
                        {st.previousState ? `${st.previousState} → ${st.state}` : `Init → ${st.state}`}
                        <span style={{ marginLeft: "8px", color: "var(--ms-text-2)", fontSize: "11px" }}>
                          [{st.trigger}
                          {st.guard ? ` if ${st.guard}` : ""}]
                        </span>
                      </span>
                      <span style={{ color: "var(--ms-text-3)", fontFamily: "var(--ms-font-mono)", fontSize: "11px" }}>
                        L{st.line}
                      </span>
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </div>
      )}

      {effectiveTab === "elements" && (
        <PanelDataGrid
          rows={elements}
          columns={elementColumns}
          rowKey={(el, idx) => `${el.name}-${el.line}-${idx}`}
          searchPlaceholder="Filter SysML elements by name, kind, or type…"
          onRowClick={(el) => host.onRevealLine?.(el.line, el.name)}
          emptyMessage="No SysML v2 elements found."
        />
      )}

      {effectiveTab === "traceability" && (
        <div
          style={{
            flex: 1,
            overflow: "auto",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          {hydratedRequirementVerdicts.length === 0 ? (
            <div
              style={{
                flex: 1,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: "var(--ms-text-2)",
                fontSize: "12px",
                padding: "24px",
                textAlign: "center",
              }}
            >
              No SysML v2 requirements declared in this model. Add requirement definitions and satisfy/verify links to
              track traceability coverage.
            </div>
          ) : (
            hydratedRequirementVerdicts.map((r) => {
              const covered = r.satisfiedBy.length > 0 && r.verifiedBy.length > 0;
              return (
                <div
                  key={`tr-${r.id}-${r.line}`}
                  onClick={() => host.onRevealLine?.(r.line, r.name)}
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "var(--ms-bg-alt)",
                    border: `1px solid ${covered ? "var(--ms-status-pass-border)" : "var(--ms-border)"}`,
                    cursor: host.onRevealLine ? "pointer" : "default",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                  }}
                >
                  <div>
                    <strong>{r.id}</strong> — {r.name}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                    <VerdictBadge verdict={r.verdict} vacuous={r.vacuous} missingInputs={r.missingInputs} />
                    <span
                      style={{
                        fontSize: "10px",
                        fontWeight: 600,
                        color: covered ? "var(--ms-success)" : "var(--ms-warning)",
                      }}
                    >
                      {covered ? "COVERED" : "GAP"}
                    </span>
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}

      {effectiveTab === "formal" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: "flex",
            flexDirection: "column",
            overflow: "hidden",
          }}
        >
          <PanelToolbar
            title="Formal Proof & Exact SMT"
            subtitle={
              formalResult
                ? `${formalResult.verdicts.length} constraints · ${formalResult.durationMs.toFixed(1)} ms`
                : "Exact Rational SMT · MUS · OMT · SHA-256 Proof"
            }
            badge={
              formalLoading
                ? { label: "Verifying…", tone: "info" }
                : !host.requestLsp
                  ? { label: "LSP Required", tone: "neutral" }
                  : formalResult
                    ? formalResult.counts.unsat > 0
                      ? { label: "UNSAT", tone: "danger" }
                      : formalResult.counts.unknown > 0
                        ? { label: "UNKNOWN", tone: "warning" }
                        : formalResult.counts.sat > 0
                          ? { label: "SAT", tone: "success" }
                          : { label: "Ready", tone: "neutral" }
                    : { label: "Ready", tone: "neutral" }
            }
            actions={
              <>
                {host.onCodeChange &&
                  (isApolloModel || code.includes("EvtolBatteryPack") || code.includes("maxPackMass")) && (
                    <>
                      <PanelButton
                        style={{
                          padding: "3px 8px",
                          fontSize: "11px",
                          borderColor: isNominalPreset ? "var(--ms-status-pass-border, #10b981)" : undefined,
                        }}
                        title={
                          isApolloModel
                            ? "Restore nominal tliPayloadMass <= 46000 [kg] and remove injected unitConflict"
                            : "Restore nominal packMass <= 360 [kg] and remove injected unitConflict"
                        }
                        onClick={() => host.onCodeChange?.(rewriteMassBudgetLimit(code, isApolloModel ? 46000 : 360))}
                      >
                        Nominal (SAT)
                      </PanelButton>
                      <PanelButton
                        style={{
                          padding: "3px 8px",
                          fontSize: "11px",
                          borderColor: isTightenPreset ? "var(--ms-status-fail-border, #f43f5e)" : undefined,
                        }}
                        title={
                          isApolloModel
                            ? "Apply Airbus Saturn V 43500 [kg] TLI rating to trigger 3-element QuickXplain MUS"
                            : "Tighten packMass <= 340 [kg] to trigger 3-element QuickXplain MUS"
                        }
                        onClick={() => host.onCodeChange?.(rewriteMassBudgetLimit(code, isApolloModel ? 43500 : 340))}
                      >
                        {isApolloModel ? "Saturn V 43.5t Limit (3-Element MUS)" : "Tighten Mass (3-Element MUS)"}
                      </PanelButton>
                      <PanelButton
                        style={{
                          padding: "3px 8px",
                          fontSize: "11px",
                          borderColor: hasUnitConflict ? "var(--ms-status-warn-border, #f59e0b)" : undefined,
                        }}
                        aria-pressed={hasUnitConflict}
                        title={
                          isApolloModel
                            ? "Toggle dimensional mismatch assertion (tliPayloadMass <= 10 [kW])"
                            : "Toggle dimensional mismatch assertion (packMass <= 10 [kW])"
                        }
                        onClick={() => host.onCodeChange?.(toggleUnitConflictPreset(code))}
                      >
                        Inject Unit Conflict
                      </PanelButton>
                    </>
                  )}
                <PanelButton
                  variant="primary"
                  disabled={!host.requestLsp || formalLoading}
                  onClick={() => void runFormalVerify()}
                >
                  {formalLoading ? "Verifying…" : "Verify (Exact SMT)"}
                </PanelButton>
              </>
            }
          />

          <div
            style={{
              flex: 1,
              minHeight: 0,
              overflow: "auto",
              display: "flex",
              flexDirection: "column",
            }}
          >
            {!host.requestLsp ? (
              <div
                style={{
                  margin: "12px",
                  padding: "16px",
                  borderRadius: "6px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-alt)",
                  color: "var(--ms-text-2)",
                  fontSize: "12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "6px",
                }}
              >
                <strong style={{ color: "var(--ms-text-1)" }}>
                  Formal Proof Engine Ready (Language Server Required)
                </strong>
                <span>
                  Exact 3-valued SMT verification, Minimal UNSAT Core (MUS) extraction, Exact-Rational OMT optimization,
                  and SHA-256 Proof Certificates run via the active SysML v2 language server. Open this model in the
                  editor or IDE and click <strong>Verify (Exact SMT)</strong> to verify constraints.
                </span>
              </div>
            ) : (
              <>
                {formalError && (
                  <div
                    role="alert"
                    style={{
                      margin: "10px 12px 0 12px",
                      padding: "8px 10px",
                      borderRadius: "6px",
                      background: "var(--ms-status-fail-bg, rgba(244,63,94,0.12))",
                      border: "1px solid var(--ms-status-fail-border, rgba(244,63,94,0.35))",
                      color: "var(--ms-status-fail-fg, #e11d48)",
                      fontSize: "12px",
                    }}
                  >
                    {formalError}
                  </div>
                )}

                {/* 1. KPI Strip + Exact 3-Valued Verdicts Grid */}
                <PanelKpiStrip items={formalKpis} />
                <div
                  style={{
                    minHeight: formalResult && formalResult.verdicts.length > 0 ? "220px" : "110px",
                    maxHeight: "360px",
                    display: "flex",
                    flexDirection: "column",
                    borderBottom: "1px solid var(--ms-border)",
                    flexShrink: 0,
                  }}
                >
                  <PanelDataGrid
                    rows={formalResult?.verdicts ?? []}
                    columns={formalColumns}
                    rowKey={(r, idx) => `${r.id}-${r.line}-${idx}`}
                    searchPlaceholder="Filter verdicts by constraint, kind, expression, or solver tier…"
                    onRowClick={(r) => host.onRevealLine?.(r.line, r.name)}
                    emptyMessage={
                      formalLoading
                        ? "Running exact SMT verification…"
                        : "Click Verify (Exact SMT) to compute exact 3-valued constraint verdicts."
                    }
                  />
                </div>

                <div
                  style={{
                    padding: "12px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "10px",
                  }}
                >
                  {/* 2. Minimal UNSAT Core (MUS) Card */}
                  {formalResult?.mus?.isUnsat ? (
                    <div
                      role="alert"
                      style={{
                        padding: "10px 12px",
                        borderRadius: "6px",
                        background: "var(--ms-status-fail-bg, rgba(244,63,94,0.12))",
                        border: "1px solid var(--ms-status-fail-border, rgba(244,63,94,0.35))",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px",
                        fontSize: "12px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "8px",
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                          <strong style={{ color: "var(--ms-status-fail-fg, #e11d48)" }}>
                            Minimal UNSAT Core (MUS)
                          </strong>
                          <FormalStatusPill
                            label={`${formalResult.mus.coreConstraints.length} conflicting`}
                            tone="danger"
                          />
                        </div>
                        <span
                          style={{ fontSize: "11px", color: "var(--ms-text-2)", fontVariantNumeric: "tabular-nums" }}
                        >
                          {formalResult.mus.method} · {formalResult.mus.iterations} iterations ·{" "}
                          {formalResult.mus.durationMs.toFixed(1)} ms
                        </span>
                      </div>
                      <div style={{ fontSize: "11.5px", color: "var(--ms-text-1)" }}>
                        Irreducible conflict: removing any single constraint below restores feasibility.
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                        {formalResult.mus.coreConstraints.map((c) => (
                          <div
                            key={`mus-${c.id}-${c.line}`}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              justifyContent: "space-between",
                              gap: "8px",
                              padding: "6px 8px",
                              borderRadius: "4px",
                              background: "var(--ms-bg)",
                              border: "1px solid var(--ms-status-fail-border, rgba(244,63,94,0.28))",
                            }}
                          >
                            <div
                              style={{
                                minWidth: 0,
                                display: "flex",
                                alignItems: "center",
                                gap: "8px",
                                flexWrap: "wrap",
                              }}
                            >
                              <strong>{c.name}</strong>
                              <code
                                style={{
                                  fontFamily: "var(--ms-font-mono)",
                                  fontSize: "11px",
                                  color: "var(--ms-text-2)",
                                }}
                              >
                                {c.expression}
                              </code>
                            </div>
                            <PanelButton
                              onClick={() => host.onRevealLine?.(c.line, c.name)}
                              style={{ padding: "2px 8px", fontSize: "11px", flexShrink: 0 }}
                            >
                              Line {c.line}
                            </PanelButton>
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : formalResult ? (
                    <div
                      style={{
                        padding: "8px 10px",
                        borderRadius: "6px",
                        background: "var(--ms-bg-alt)",
                        border: "1px solid var(--ms-border)",
                        fontSize: "11.5px",
                        color: "var(--ms-text-2)",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                      }}
                    >
                      <span>
                        <strong>Minimal UNSAT Core (MUS):</strong> No irreducible conflict detected.
                      </span>
                      <FormalStatusPill label="NO CONFLICT" tone="success" />
                    </div>
                  ) : null}

                  {/* 3. Exact-Rational OMT Optimizer Strip */}
                  <div
                    style={{
                      padding: "10px 12px",
                      borderRadius: "6px",
                      background: "var(--ms-bg-alt)",
                      border: "1px solid var(--ms-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "8px",
                      fontSize: "12px",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <strong>Exact-Rational OMT Optimizer</strong>
                      <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", marginLeft: "auto" }}>
                        <span style={{ color: "var(--ms-text-2)", fontSize: "11px", fontWeight: 600 }}>Attribute</span>
                        <select
                          aria-label="OMT Optimize Target"
                          value={selectedOptimizeTarget}
                          onChange={(e) => setOptimizeTarget(e.target.value)}
                          disabled={numericAttributes.length === 0 || formalLoading}
                          style={{
                            padding: "3px 6px",
                            borderRadius: "4px",
                            border: "1px solid var(--ms-border)",
                            background: "var(--ms-bg)",
                            color: "var(--ms-text-1)",
                            fontSize: "12px",
                          }}
                        >
                          {numericAttributes.length === 0 ? (
                            <option value="">No numeric attributes</option>
                          ) : (
                            numericAttributes.map((attr) => (
                              <option key={`omt-attr-${attr}`} value={attr}>
                                {attr}
                              </option>
                            ))
                          )}
                        </select>
                      </label>
                      <PanelButton
                        variant={optimizeSense === "min" && formalResult?.omt?.sense === "min" ? "primary" : "default"}
                        disabled={!selectedOptimizeTarget || formalLoading}
                        onClick={() => {
                          setOptimizeTarget(selectedOptimizeTarget);
                          setOptimizeSense("min");
                          void runFormalVerify({ optimizeTarget: selectedOptimizeTarget, optimizeSense: "min" });
                        }}
                      >
                        Minimize
                      </PanelButton>
                      <PanelButton
                        variant={optimizeSense === "max" && formalResult?.omt?.sense === "max" ? "primary" : "default"}
                        disabled={!selectedOptimizeTarget || formalLoading}
                        onClick={() => {
                          setOptimizeTarget(selectedOptimizeTarget);
                          setOptimizeSense("max");
                          void runFormalVerify({ optimizeTarget: selectedOptimizeTarget, optimizeSense: "max" });
                        }}
                      >
                        Maximize
                      </PanelButton>
                    </div>

                    {formalResult?.omt ? (
                      <div
                        style={{
                          display: "flex",
                          flexDirection: "column",
                          gap: "6px",
                          borderTop: "1px solid var(--ms-divider)",
                          paddingTop: "8px",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <FormalStatusPill
                            label={formalResult.omt.status.toUpperCase()}
                            tone={
                              formalResult.omt.status === "optimal"
                                ? "success"
                                : formalResult.omt.status === "unsat"
                                  ? "danger"
                                  : "warning"
                            }
                          />
                          <span>
                            {formalResult.omt.sense === "min" ? "min" : "max"}(
                            <code style={{ fontFamily: "var(--ms-font-mono)" }}>{formalResult.omt.target}</code>)
                            {formalResult.omt.optimalValue !== undefined ? (
                              <>
                                {" = "}
                                <strong style={{ fontFamily: "var(--ms-font-mono)" }}>
                                  {formalResult.omt.optimalValue}
                                </strong>
                              </>
                            ) : null}
                          </span>
                          <span
                            style={{
                              marginLeft: "auto",
                              fontSize: "11px",
                              color: "var(--ms-text-3)",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {formalResult.omt.durationMs.toFixed(1)} ms
                          </span>
                        </div>
                        {formalResult.omt.reason && (
                          <div style={{ fontSize: "11px", color: "var(--ms-text-2)" }}>{formalResult.omt.reason}</div>
                        )}
                        {formalResult.omt.witness && Object.keys(formalResult.omt.witness).length > 0 && (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                            {Object.entries(formalResult.omt.witness).map(([varName, val]) => (
                              <span
                                key={`omt-witness-${varName}`}
                                style={{
                                  fontFamily: "var(--ms-font-mono)",
                                  fontSize: "11px",
                                  padding: "2px 7px",
                                  borderRadius: "4px",
                                  background: "var(--ms-bg)",
                                  border: "1px solid var(--ms-border)",
                                }}
                              >
                                {varName} = <strong>{val}</strong>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    ) : (
                      <div style={{ fontSize: "11.5px", color: "var(--ms-text-2)" }}>
                        Select a numeric attribute and click <strong>Minimize</strong> or <strong>Maximize</strong> to
                        compute an exact-rational optimum and witness.
                      </div>
                    )}
                  </div>

                  {/* 4. Cryptographic Proof Certificate Drawer */}
                  <details
                    open
                    style={{
                      padding: "10px 12px",
                      borderRadius: "6px",
                      background: "var(--ms-bg-alt)",
                      border: "1px solid var(--ms-border)",
                      fontSize: "12px",
                    }}
                  >
                    <summary
                      style={{
                        cursor: "pointer",
                        fontWeight: 600,
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        gap: "8px",
                        flexWrap: "wrap",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                        <span>Cryptographic Proof Certificate</span>
                        {formalResult?.proof ? (
                          <FormalStatusPill
                            label={formalResult.proof.verified ? "VERIFIED" : "UNVERIFIED"}
                            tone={formalResult.proof.verified ? "success" : "danger"}
                          />
                        ) : (
                          <FormalStatusPill label="Pending" tone="neutral" />
                        )}
                        {formalResult?.proof?.tamperCheck && (
                          <FormalStatusPill
                            label={formalResult.proof.tamperCheck.valid ? "TAMPER CHECK: PASS" : "TAMPER CHECK: FAILED"}
                            tone={formalResult.proof.tamperCheck.valid ? "success" : "danger"}
                            title={formalResult.proof.tamperCheck.reason}
                          />
                        )}
                      </span>
                    </summary>

                    <div
                      style={{
                        marginTop: "8px",
                        paddingTop: "8px",
                        borderTop: "1px solid var(--ms-divider)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "8px",
                      }}
                    >
                      <div
                        style={{
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "8px",
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ minWidth: 0, flex: "1 1 240px" }}>
                          <span style={{ fontSize: "11px", color: "var(--ms-text-2)", marginRight: "6px" }}>
                            SHA-256 Root Hash:
                          </span>
                          <code
                            style={{
                              fontFamily: "var(--ms-font-mono)",
                              fontSize: "11px",
                              wordBreak: "break-all",
                              color: "var(--ms-text-1)",
                            }}
                          >
                            {formalResult?.proof?.rootHash ?? "—"}
                          </code>
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <PanelButton
                            disabled={!host.exportFile || !formalResult?.proof}
                            onClick={handleDownloadProofJson}
                          >
                            Download Proof JSON
                          </PanelButton>
                          <PanelButton
                            variant={simulateTamper ? "primary" : "default"}
                            aria-pressed={simulateTamper}
                            disabled={formalLoading}
                            onClick={() => {
                              const nextTamper = !simulateTamper;
                              setSimulateTamper(nextTamper);
                              void runFormalVerify({ simulateTamper: nextTamper });
                            }}
                          >
                            {simulateTamper ? "Simulate Tamper: ON" : "Simulate Tamper"}
                          </PanelButton>
                        </div>
                      </div>

                      {(formalResult?.proof?.reason || formalResult?.proof?.tamperCheck?.reason) && (
                        <div
                          style={{
                            fontSize: "11.5px",
                            color:
                              formalResult.proof.tamperCheck && !formalResult.proof.tamperCheck.valid
                                ? "var(--ms-status-fail-fg, #e11d48)"
                                : "var(--ms-text-2)",
                          }}
                        >
                          {formalResult.proof.tamperCheck?.reason ?? formalResult.proof.reason}
                        </div>
                      )}

                      {formalResult?.proof?.manifest && (
                        <pre
                          style={{
                            margin: 0,
                            padding: "8px 10px",
                            borderRadius: "4px",
                            background: "var(--ms-bg)",
                            border: "1px solid var(--ms-border)",
                            fontFamily: "var(--ms-font-mono)",
                            fontSize: "10.5px",
                            maxHeight: "200px",
                            overflow: "auto",
                          }}
                        >
                          {JSON.stringify(formalResult.proof.manifest, null, 2)}
                        </pre>
                      )}
                    </div>
                  </details>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {effectiveTab === "variants" && renderVariantsPanel && (
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "12px" }}>{renderVariantsPanel()}</div>
      )}
    </PanelShell>
  );
};

export default SysmlPanel;
