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
import React, { useMemo, useState } from "react";
import { extractSysML2VariationSpec } from "../variation-sweep.js";

type SysmlTabId = "diagram" | "requirements" | "elements" | "traceability" | "variants";

interface SysmlRequirementRow {
  id: string;
  name: string;
  doc: string;
  satisfiedBy: string[];
  verifiedBy: string[];
  line: number;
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

function renderSysmlOverviewSvg(
  requirements: SysmlRequirementRow[],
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

  // Draw satisfy & verify traceability arrows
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
    if (lineStarts[mid]! <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return Math.max(1, hi + 1);
}

function extractRequirementDoc(rawCode: string, maskedCode: string, searchFrom: number): string {
  let i = searchFrom;
  while (i < maskedCode.length) {
    const ch = maskedCode[i]!;
    if (ch === ";") return "";
    if (ch === "{") {
      let depth = 1;
      let j = i + 1;
      while (j < maskedCode.length && depth > 0) {
        if (maskedCode[j] === "{") depth++;
        else if (maskedCode[j] === "}") depth--;
        j++;
      }
      const blockSlice = rawCode.slice(i, j);
      const docMatch = /\bdoc\s*\/\*([\s\S]*?)\*\//.exec(blockSlice);
      if (docMatch) {
        return docMatch[1]!.replace(/\s+/g, " ").trim();
      }
      const strDocMatch = /\bdoc\s+"([^"]*)"/.exec(blockSlice);
      return strDocMatch ? strDocMatch[1]!.trim() : "";
    }
    i++;
  }
  return "";
}

function addTraceLink(map: Map<string, string[]>, reqKey: string, target: string): void {
  const existing = map.get(reqKey) ?? [];
  if (!existing.includes(target)) existing.push(target);
  map.set(reqKey, existing);
}

function resolveTraceTargets(map: Map<string, string[]>, req: SysmlRequirementRow): string[] {
  const results = new Set<string>();
  for (const key of [req.name, req.id]) {
    for (const val of map.get(key) ?? []) results.add(val);
  }
  for (const [k, vals] of map.entries()) {
    const suffix = k.split(/[.:]+/).pop();
    if (suffix && (suffix === req.name || suffix === req.id)) {
      for (const val of vals) results.add(val);
    }
  }
  return Array.from(results);
}

function scanSysml2(code: string) {
  const masked = maskSysmlComments(code);
  const lineStarts = computeLineStarts(masked);
  const requirements: SysmlRequirementRow[] = [];
  const elements: SysmlElementRow[] = [];
  const satisfyMap = new Map<string, string[]>();
  const verifyMap = new Map<string, string[]>();

  let depth = 0;
  let pendingScope: { name: string; kind: string } | null = null;
  const scopeStack: Array<{ name: string; kind: string; depth: number }> = [];

  const tokenRe =
    /(\{)|(\})|(;)|\bsatisfy\s+(?:requirement\s+)?([A-Za-z_][\w.:]*)(?:\s+by\s+([A-Za-z_][\w.:]*))?|\bverify\s+(?:requirement\s+)?([A-Za-z_][\w.:]*)(?:\s+by\s+([A-Za-z_][\w.:]*))?|\brequirement\s+(?:def\s+)?(?:<'([^']+)'>\s*)?([A-Za-z_]\w*)|\b(package|part\s+def|part|port\s+def|port|action\s+def|action|state\s+def|state|attribute|constraint\s+def|verification\s+def|verification)\s+([A-Za-z_]\w*)(?:\s*:\s*([A-Za-z_][\w.:]*))?/g;

  let m: RegExpExecArray | null;
  while ((m = tokenRe.exec(masked)) !== null) {
    if (m[1]) {
      depth++;
      if (pendingScope) {
        scopeStack.push({ name: pendingScope.name, kind: pendingScope.kind, depth });
        pendingScope = null;
      }
      continue;
    }
    if (m[2]) {
      depth = Math.max(0, depth - 1);
      while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1]!.depth > depth) {
        scopeStack.pop();
      }
      pendingScope = null;
      continue;
    }
    if (m[3]) {
      pendingScope = null;
      continue;
    }
    if (m[4]) {
      const reqRef = m[4];
      const enclosing = [...scopeStack].reverse().find((s) => s.kind !== "package");
      const target = m[5] ?? enclosing?.name;
      if (target) addTraceLink(satisfyMap, reqRef, target);
      pendingScope = null;
      continue;
    }
    if (m[6]) {
      const reqRef = m[6];
      const enclosing = [...scopeStack].reverse().find((s) => s.kind !== "package");
      const target = m[7] ?? enclosing?.name;
      if (target) addTraceLink(verifyMap, reqRef, target);
      pendingScope = null;
      continue;
    }
    if (m[9]) {
      const lineNum = lineNumberAt(lineStarts, m.index);
      const reqId = m[8] ?? m[9];
      const reqName = m[9];
      const doc = extractRequirementDoc(code, masked, tokenRe.lastIndex);
      requirements.push({
        id: reqId,
        name: reqName,
        doc,
        satisfiedBy: [],
        verifiedBy: [],
        line: lineNum,
      });
      pendingScope = { name: reqName, kind: "requirement" };
      continue;
    }
    if (m[10] && m[11]) {
      const kind = m[10].replace(/\s+/g, " ");
      const name = m[11];
      const type = m[12];
      const lineNum = lineNumberAt(lineStarts, m.index);
      elements.push({ kind, name, type, line: lineNum });
      pendingScope = { name, kind };
    }
  }

  for (const r of requirements) {
    r.satisfiedBy = resolveTraceTargets(satisfyMap, r);
    r.verifiedBy = resolveTraceTargets(verifyMap, r);
  }

  return { requirements, elements };
}

export const SysmlPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const scanned = useMemo(() => scanSysml2(code), [code]);
  const variantCount = useMemo(() => extractSysML2VariationSpec(code).variants.length, [code]);
  const renderVariantsPanel = (host as { renderVariantsPanel?: () => React.ReactNode }).renderVariantsPanel;
  const visibleTabs = useMemo(() => {
    const base = isInspectorMode
      ? [
          { id: "requirements" as const, label: "Requirements Matrix", count: scanned.requirements.length },
          { id: "elements" as const, label: "Element Table", count: scanned.elements.length },
          { id: "traceability" as const, label: "Traceability" },
        ]
      : [
          { id: "diagram" as const, label: "Architecture Graph" },
          { id: "requirements" as const, label: "Requirements Matrix", count: scanned.requirements.length },
          { id: "elements" as const, label: "Element Table", count: scanned.elements.length },
          { id: "traceability" as const, label: "Traceability" },
        ];
    if (renderVariantsPanel) {
      return [...base, { id: "variants" as const, label: "Variants", count: variantCount }];
    }
    return base;
  }, [isInspectorMode, scanned.requirements.length, scanned.elements.length, renderVariantsPanel, variantCount]);
  const [activeTab, setActiveTab] = useState<SysmlTabId>(() => (isInspectorMode ? "requirements" : "diagram"));
  const effectiveTab: SysmlTabId = visibleTabs.some((t) => t.id === activeTab)
    ? activeTab
    : (visibleTabs[0]?.id ?? "requirements");
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) || "SysML v2 Requirements & Elements";

  const nonPackageCount = useMemo(
    () => scanned.elements.filter((e) => e.kind !== "package").length,
    [scanned.elements],
  );
  const isGraphTruncated = scanned.requirements.length > 24 || nonPackageCount > 24;

  const diagramSvg = useMemo(
    () => renderSysmlOverviewSvg(scanned.requirements, scanned.elements, canvasTheme),
    [scanned.requirements, scanned.elements, canvasTheme],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const reqs = scanned.requirements.length;
    const satisfied = scanned.requirements.filter((r) => r.satisfiedBy.length > 0).length;
    const verified = scanned.requirements.filter((r) => r.verifiedBy.length > 0).length;
    return [
      { label: "Requirements", value: reqs, tone: "info" },
      {
        label: "Satisfied",
        value: `${satisfied}/${reqs}`,
        tone: satisfied === reqs && reqs > 0 ? "success" : "neutral",
      },
      { label: "Verified", value: `${verified}/${reqs}`, tone: verified === reqs && reqs > 0 ? "success" : "neutral" },
      { label: "Model Elements", value: scanned.elements.length },
    ];
  }, [scanned]);

  const reqColumns = useMemo<PanelDataGridColumn<SysmlRequirementRow>[]>(
    () => [
      { key: "id", label: "ID", mono: true, sortValue: (r) => r.id, render: (r) => <strong>{r.id}</strong> },
      { key: "name", label: "Name", sortValue: (r) => r.name, render: (r) => <strong>{r.name}</strong> },
      {
        key: "doc",
        label: "Specification",
        sortValue: (r) => r.doc,
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.doc || "—"}</span>,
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

  const handleExportCsv = () => {
    if (!host.exportFile) return;
    const rows = [
      ["ID", "Name", "Documentation", "SatisfiedBy", "VerifiedBy", "Line"].join(","),
      ...scanned.requirements.map((r) =>
        [
          JSON.stringify(r.id),
          JSON.stringify(r.name),
          JSON.stringify(r.doc),
          JSON.stringify(r.satisfiedBy.join("; ")),
          JSON.stringify(r.verifiedBy.join("; ")),
          String(r.line),
        ].join(","),
      ),
    ];
    host.exportFile("sysml-requirements.csv", rows.join("\n"), "text/csv");
  };

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="SysML v2 MBSE"
        badge={{ label: "SysML v2", tone: "info" }}
        actions={
          <>
            {activeTab === "diagram" && host.exportFile && diagramSvg && (
              <PanelButton onClick={() => host.exportFile?.("sysml2-architecture.svg", diagramSvg, "image/svg+xml")}>
                Export SVG
              </PanelButton>
            )}
            {host.exportFile && scanned.requirements.length > 0 && (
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
              Showing first {Math.min(24, scanned.requirements.length)} of {scanned.requirements.length} requirements
              and {Math.min(24, nonPackageCount)} of {nonPackageCount} model elements in the Architecture Graph. Use the
              Requirements Matrix or Element Table tabs to inspect all items.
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
        <PanelDataGrid
          rows={scanned.requirements}
          columns={reqColumns}
          rowKey={(r) => `${r.id}-${r.line}`}
          searchPlaceholder="Filter requirements by ID, name, or specification…"
          onRowClick={(r) => host.onRevealLine?.(r.line, r.name)}
          emptyMessage="No SysML v2 requirements declared in this model."
        />
      )}

      {effectiveTab === "elements" && (
        <PanelDataGrid
          rows={scanned.elements}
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
          {scanned.requirements.length === 0 ? (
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
            scanned.requirements.map((r) => {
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
                  }}
                >
                  <div>
                    <strong>{r.id}</strong> — {r.name}
                  </div>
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
              );
            })
          )}
        </div>
      )}

      {effectiveTab === "variants" && renderVariantsPanel && (
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "12px" }}>{renderVariantsPanel()}</div>
      )}
    </PanelShell>
  );
};

export default SysmlPanel;
