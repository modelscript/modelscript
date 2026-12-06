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
} from "@modelscript/design-tokens/panel";
import React, { useMemo, useState } from "react";
import { parsePlcopen } from "../parser/index.js";
import type { PlcExpr, PlcPou, PlcPouInstance, PlcStatement, PlcTask } from "../types.js";

type PlcTab = "diagram" | "pous" | "tasks";

function escXml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function trunc(str: string, maxLen: number): string {
  return str.length > maxLen ? `${str.slice(0, maxLen - 1)}…` : str;
}

function collectExprCallees(expr: PlcExpr | undefined, out: Set<string>): void {
  if (!expr) return;
  switch (expr.kind) {
    case "call":
      out.add(expr.callee.toLowerCase());
      for (const arg of expr.args) collectExprCallees(arg.expr, out);
      break;
    case "binary":
      collectExprCallees(expr.left, out);
      collectExprCallees(expr.right, out);
      break;
    case "unary":
      collectExprCallees(expr.argument, out);
      break;
    case "member":
      collectExprCallees(expr.object, out);
      break;
    case "index":
      collectExprCallees(expr.array, out);
      for (const idx of expr.indices) collectExprCallees(idx, out);
      break;
    default:
      break;
  }
}

function collectStCallees(stmts: PlcStatement[] | undefined, out: Set<string>): void {
  if (!stmts) return;
  for (const s of stmts) {
    switch (s.kind) {
      case "call":
        out.add(s.callee.toLowerCase());
        for (const arg of s.args) collectExprCallees(arg.expr, out);
        break;
      case "assignment":
        collectExprCallees(s.target, out);
        collectExprCallees(s.value, out);
        break;
      case "if":
        collectExprCallees(s.condition, out);
        collectStCallees(s.thenStatements, out);
        for (const br of s.elsifs) {
          collectExprCallees(br.condition, out);
          collectStCallees(br.statements, out);
        }
        collectStCallees(s.elseStatements, out);
        break;
      case "case":
        collectExprCallees(s.selector, out);
        for (const c of s.cases) collectStCallees(c.statements, out);
        collectStCallees(s.elseStatements, out);
        break;
      case "for":
        collectExprCallees(s.start, out);
        collectExprCallees(s.end, out);
        collectExprCallees(s.step, out);
        collectStCallees(s.statements, out);
        break;
      case "while":
      case "repeat":
        collectExprCallees(s.condition, out);
        collectStCallees(s.statements, out);
        break;
      default:
        break;
    }
  }
}

function renderPlcopenGraphSvg(opts: {
  tasks: PlcTask[];
  pous: PlcPou[];
  instances: PlcPouInstance[];
  projectName?: string | undefined;
  theme: "dark" | "light";
}): string {
  const { tasks, pous, instances, projectName, theme } = opts;
  if (tasks.length === 0 && pous.length === 0) return "";

  const isDark = theme === "dark";
  const pal = {
    bg: isDark ? "#0b0f19" : "#f8fafc",
    grid: isDark ? "rgba(148,163,184,0.08)" : "rgba(15,23,42,0.06)",
    cardBg: isDark ? "#131b2e" : "#ffffff",
    cardBorder: isDark ? "#2a3958" : "#cbd5e1",
    headerText: isDark ? "#f1f5f9" : "#0f172a",
    text: isDark ? "#e2e8f0" : "#1e293b",
    muted: isDark ? "#94a3b8" : "#64748b",
    taskAccent: isDark ? "#f59e0b" : "#d97706",
    taskBadgeBg: isDark ? "rgba(245,158,11,0.16)" : "rgba(217,119,6,0.12)",
    progAccent: isDark ? "#38bdf8" : "#0284c7",
    progBadgeBg: isDark ? "rgba(56,189,248,0.16)" : "rgba(2,132,199,0.12)",
    fbAccent: isDark ? "#a78bfa" : "#7c3aed",
    fbBadgeBg: isDark ? "rgba(167,139,250,0.16)" : "rgba(124,58,237,0.12)",
    fnAccent: isDark ? "#34d399" : "#059669",
    fnBadgeBg: isDark ? "rgba(52,211,153,0.16)" : "rgba(5,150,105,0.12)",
    edgeTask: isDark ? "#fbbf24" : "#d97706",
    edgeCall: isDark ? "#60a5fa" : "#2563eb",
    chipBg: isDark ? "#1e293b" : "#f1f5f9",
  };

  const programs = pous.filter((p) => p.pouType === "program");
  const subPous = pous.filter((p) => p.pouType !== "program");
  const hasTasks = tasks.length > 0;
  const hasPrograms = programs.length > 0;
  const hasSubPous = subPous.length > 0;

  // Build ordered columns for clean left-to-right hierarchy
  const colSpecs: Array<{
    title: string;
    x: number;
    width: number;
    items: Array<{ kind: "task"; task: PlcTask } | { kind: "pou"; pou: PlcPou }>;
  }> = [];

  let nextX = 36;
  const colGap = 92;

  if (hasTasks) {
    colSpecs.push({
      title: `TASKS (${tasks.length})`,
      x: nextX,
      width: 210,
      items: tasks.map((task) => ({ kind: "task", task })),
    });
    nextX += 210 + colGap;
  }

  if (hasPrograms) {
    colSpecs.push({
      title: `PROGRAMS (${programs.length})`,
      x: nextX,
      width: 244,
      items: programs.map((pou) => ({ kind: "pou", pou })),
    });
    nextX += 244 + colGap;
  }

  if (hasSubPous) {
    colSpecs.push({
      title: `FBs & FUNCTIONS (${subPous.length})`,
      x: nextX,
      width: 244,
      items: subPous.map((pou) => ({ kind: "pou", pou })),
    });
    nextX += 244 + colGap;
  }

  const cardH = 74;
  const rowGap = 20;
  const topOffset = 82;
  const maxRows = Math.max(1, ...colSpecs.map((c) => c.items.length));
  const contentHeight = topOffset + maxRows * (cardH + rowGap) + 34;
  const width = Math.max(720, nextX - colGap + 36);
  const height = Math.max(320, contentHeight);

  const taskAnchors = new Map<string, { rightX: number; cy: number }>();
  const pouAnchors = new Map<string, { leftX: number; rightX: number; cy: number; pou: PlcPou }>();

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif;">`,
  );
  parts.push(`<defs>`);
  parts.push(
    `  <pattern id="plc-grid" width="24" height="24" patternUnits="userSpaceOnUse"><path d="M 24 0 L 0 0 0 24" fill="none" stroke="${pal.grid}" stroke-width="1"/></pattern>`,
  );
  parts.push(
    `  <marker id="plc-arrow-task" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.edgeTask}"/></marker>`,
  );
  parts.push(
    `  <marker id="plc-arrow-call" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 1 L 10 5 L 0 9 z" fill="${pal.edgeCall}"/></marker>`,
  );
  parts.push(`</defs>`);
  parts.push(`<rect width="${width}" height="${height}" fill="${pal.bg}" />`);
  parts.push(`<rect width="${width}" height="${height}" fill="url(#plc-grid)" />`);

  // Header
  const headerTitle = projectName ? `${projectName} — POU & Task Graph` : "IEC 61131-3 POU & Task Graph";
  parts.push(
    `<text x="36" y="34" fill="${pal.headerText}" font-size="15" font-weight="700">${escXml(headerTitle)}</text>`,
  );
  parts.push(
    `<text x="36" y="52" fill="${pal.muted}" font-size="11.5">${tasks.length} cyclic/periodic tasks · ${pous.length} POUs · ${pous.reduce((a, p) => a + p.variables.length, 0)} variables</text>`,
  );

  // Legend
  const legendItems = [
    { label: "Task", color: pal.taskAccent },
    { label: "Program", color: pal.progAccent },
    { label: "Function Block", color: pal.fbAccent },
    { label: "Function", color: pal.fnAccent },
  ];
  let lx = width - 36;
  for (let i = legendItems.length - 1; i >= 0; i--) {
    const item = legendItems[i]!;
    const itemW = item.label.length * 6.8 + 20;
    lx -= itemW;
    parts.push(`<rect x="${lx}" y="22" width="10" height="10" rx="2" fill="${item.color}" />`);
    parts.push(`<text x="${lx + 14}" y="31" fill="${pal.muted}" font-size="11">${escXml(item.label)}</text>`);
    lx -= 10;
  }

  // Record coordinates first so edges render underneath cards
  for (const col of colSpecs) {
    const colSpanH = col.items.length * cardH + Math.max(0, col.items.length - 1) * rowGap;
    const availH = height - topOffset - 24;
    const startY = topOffset + Math.max(0, (availH - colSpanH) / 2);

    col.items.forEach((item, idx) => {
      const y = startY + idx * (cardH + rowGap);
      const cy = y + cardH / 2;
      if (item.kind === "task") {
        taskAnchors.set(item.task.name.toLowerCase(), { rightX: col.x + col.width, cy });
      } else {
        pouAnchors.set(item.pou.name.toLowerCase(), {
          leftX: col.x,
          rightX: col.x + col.width,
          cy,
          pou: item.pou,
        });
      }
    });
  }

  // Draw Task -> POU instance edges
  for (const inst of instances) {
    if (!inst.taskName) continue;
    const src = taskAnchors.get(inst.taskName.toLowerCase());
    const dst = pouAnchors.get(inst.typeName.toLowerCase());
    if (!src || !dst) continue;
    const dx = Math.max(32, (dst.leftX - src.rightX) * 0.5);
    const d = `M ${src.rightX} ${src.cy} C ${src.rightX + dx} ${src.cy}, ${dst.leftX - dx} ${dst.cy}, ${dst.leftX - 4} ${dst.cy}`;
    parts.push(
      `<path d="${d}" fill="none" stroke="${pal.edgeTask}" stroke-width="1.8" marker-end="url(#plc-arrow-task)" />`,
    );
    const mx = (src.rightX + dst.leftX) / 2;
    const my = (src.cy + dst.cy) / 2 - 5;
    parts.push(
      `<text x="${mx}" y="${my}" text-anchor="middle" fill="${pal.edgeTask}" font-size="10" font-family="ui-monospace, monospace">${escXml(trunc(inst.name, 16))}</text>`,
    );
  }

  // Draw POU -> FB/Function dependency edges (via variable types or ST calls)
  const drawnEdges = new Set<string>();
  for (const pou of pous) {
    const src = pouAnchors.get(pou.name.toLowerCase());
    if (!src) continue;
    const refs = new Set<string>();
    for (const v of pou.variables) {
      refs.add(v.dataType.toLowerCase());
    }
    collectStCallees(pou.body.st?.statements, refs);
    for (const ref of refs) {
      if (ref === pou.name.toLowerCase()) continue;
      const dst = pouAnchors.get(ref);
      if (!dst) continue;
      const edgeKey = `${pou.name.toLowerCase()}->${ref}`;
      if (drawnEdges.has(edgeKey)) continue;
      drawnEdges.add(edgeKey);
      const sameCol = Math.abs(src.leftX - dst.leftX) < 10;
      if (sameCol) {
        const loopX = src.rightX + 34;
        const d = `M ${src.rightX} ${src.cy} C ${loopX} ${src.cy}, ${loopX} ${dst.cy}, ${dst.rightX + 4} ${dst.cy}`;
        parts.push(
          `<path d="${d}" fill="none" stroke="${pal.edgeCall}" stroke-width="1.5" stroke-dasharray="4 3" marker-end="url(#plc-arrow-call)" />`,
        );
      } else {
        const startX = src.rightX <= dst.leftX ? src.rightX : src.leftX;
        const endX = src.rightX <= dst.leftX ? dst.leftX - 4 : dst.rightX + 4;
        const dx = Math.max(30, Math.abs(endX - startX) * 0.45);
        const c1x = src.rightX <= dst.leftX ? startX + dx : startX - dx;
        const c2x = src.rightX <= dst.leftX ? endX - dx : endX + dx;
        const d = `M ${startX} ${src.cy} C ${c1x} ${src.cy}, ${c2x} ${dst.cy}, ${endX} ${dst.cy}`;
        parts.push(
          `<path d="${d}" fill="none" stroke="${pal.edgeCall}" stroke-width="1.6" marker-end="url(#plc-arrow-call)" />`,
        );
      }
    }
  }

  // Render columns and cards
  for (const col of colSpecs) {
    parts.push(
      `<text x="${col.x}" y="${topOffset - 12}" fill="${pal.muted}" font-size="10.5" font-weight="700" letter-spacing="0.06em">${escXml(col.title)}</text>`,
    );
    const colSpanH = col.items.length * cardH + Math.max(0, col.items.length - 1) * rowGap;
    const availH = height - topOffset - 24;
    const startY = topOffset + Math.max(0, (availH - colSpanH) / 2);

    col.items.forEach((item, idx) => {
      const y = startY + idx * (cardH + rowGap);
      if (item.kind === "task") {
        const t = item.task;
        const intervalText =
          t.interval ??
          (t.intervalMs !== undefined ? `${t.intervalMs} ms` : t.single ? `Trigger: ${t.single}` : "Cyclic");
        const lineAttr = t.range?.startLine ? ` data-line="${t.range.startLine}"` : "";
        parts.push(
          `<g data-entity-id="${escXml(t.name)}" data-entity-kind="task"${lineAttr} style="cursor:${t.range?.startLine ? "pointer" : "default"};">`,
        );
        parts.push(
          `  <rect x="${col.x}" y="${y}" width="${col.width}" height="${cardH}" rx="8" fill="${pal.cardBg}" stroke="${pal.cardBorder}" stroke-width="1.2" />`,
        );
        parts.push(`  <rect x="${col.x}" y="${y}" width="4" height="${cardH}" rx="2" fill="${pal.taskAccent}" />`);
        parts.push(
          `  <rect x="${col.x + 14}" y="${y + 10}" width="46" height="16" rx="4" fill="${pal.taskBadgeBg}" />`,
        );
        parts.push(
          `  <text x="${col.x + 37}" y="${y + 21.5}" text-anchor="middle" fill="${pal.taskAccent}" font-size="9.5" font-weight="700">TASK</text>`,
        );
        parts.push(
          `  <text x="${col.x + col.width - 12}" y="${y + 21.5}" text-anchor="end" fill="${pal.muted}" font-size="10.5" font-family="ui-monospace, monospace">P${t.priority}</text>`,
        );
        parts.push(
          `  <text x="${col.x + 14}" y="${y + 42}" fill="${pal.text}" font-size="13" font-weight="700">${escXml(trunc(t.name, 22))}</text>`,
        );
        parts.push(
          `  <text x="${col.x + 14}" y="${y + 60}" fill="${pal.muted}" font-size="11" font-family="ui-monospace, monospace">${escXml(trunc(intervalText, 26))}</text>`,
        );
        parts.push(`</g>`);
      } else {
        const p = item.pou;
        const accent =
          p.pouType === "program" ? pal.progAccent : p.pouType === "functionBlock" ? pal.fbAccent : pal.fnAccent;
        const badgeBg =
          p.pouType === "program" ? pal.progBadgeBg : p.pouType === "functionBlock" ? pal.fbBadgeBg : pal.fnBadgeBg;
        const kindLabel =
          p.pouType === "program"
            ? "PROGRAM"
            : p.pouType === "functionBlock"
              ? "FB"
              : p.returnType
                ? `FN : ${p.returnType}`
                : "FUNCTION";

        const inCount = p.variables.filter((v) => v.scope === "input" || v.scope === "inOut").length;
        const outCount = p.variables.filter((v) => v.scope === "output").length;
        const locCount = p.variables.length - inCount - outCount;
        const scopeSummary = `${p.variables.length} vars (IN:${inCount} OUT:${outCount} LOC:${locCount})`;
        const lineAttr = p.range?.startLine ? ` data-line="${p.range.startLine}"` : "";

        parts.push(
          `<g data-entity-id="${escXml(p.name)}" data-entity-kind="pou"${lineAttr} style="cursor:${p.range?.startLine ? "pointer" : "default"};">`,
        );
        parts.push(
          `  <rect x="${col.x}" y="${y}" width="${col.width}" height="${cardH}" rx="8" fill="${pal.cardBg}" stroke="${pal.cardBorder}" stroke-width="1.2" />`,
        );
        parts.push(`  <rect x="${col.x}" y="${y}" width="4" height="${cardH}" rx="2" fill="${accent}" />`);
        const badgeW = Math.min(130, Math.max(40, kindLabel.length * 6.5 + 14));
        parts.push(`  <rect x="${col.x + 14}" y="${y + 10}" width="${badgeW}" height="16" rx="4" fill="${badgeBg}" />`);
        parts.push(
          `  <text x="${col.x + 14 + badgeW / 2}" y="${y + 21.5}" text-anchor="middle" fill="${accent}" font-size="9.5" font-weight="700">${escXml(trunc(kindLabel, 18))}</text>`,
        );
        parts.push(
          `  <text x="${col.x + col.width - 12}" y="${y + 21.5}" text-anchor="end" fill="${pal.muted}" font-size="10" font-family="ui-monospace, monospace">${escXml(p.body.kind)}</text>`,
        );
        parts.push(
          `  <text x="${col.x + 14}" y="${y + 42}" fill="${pal.text}" font-size="13" font-weight="700">${escXml(trunc(p.name, 25))}</text>`,
        );
        parts.push(
          `  <rect x="${col.x + 14}" y="${y + 50}" width="${col.width - 28}" height="16" rx="4" fill="${pal.chipBg}" />`,
        );
        parts.push(
          `  <text x="${col.x + 20}" y="${y + 61.5}" fill="${pal.muted}" font-size="10.5" font-family="ui-monospace, monospace">${escXml(scopeSummary)}</text>`,
        );
        parts.push(`</g>`);
      }
    });
  }

  parts.push(`</svg>`);
  return parts.join("\n");
}

export const PlcopenPanel: React.FC<LanguagePanelProps> = ({ code, dialect, colorMode, mode, isFullScreen, host }) => {
  const isInspectorMode = mode === "inspector";
  const [tab, setTab] = useState<PlcTab>(() => (isInspectorMode ? "pous" : "diagram"));
  const effectiveTab: PlcTab = isInspectorMode && tab === "diagram" ? "pous" : tab;
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"dark" | "light" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  const { project, error } = useMemo(() => {
    try {
      return { project: parsePlcopen(code || ""), error: null as string | null };
    } catch (e) {
      return { project: null, error: e instanceof Error ? e.message : String(e) };
    }
  }, [code]);

  const pous = project?.pous ?? [];
  const tasks = useMemo(
    () => (project?.configurations ?? []).flatMap((c) => c.resources.flatMap((r) => r.tasks)),
    [project],
  );
  const instances = useMemo(
    () => (project?.configurations ?? []).flatMap((c) => c.resources.flatMap((r) => r.instances)),
    [project],
  );
  const totalVars = useMemo(() => pous.reduce((acc, p) => acc + p.variables.length, 0), [pous]);

  const diagramSvg = useMemo(
    () =>
      renderPlcopenGraphSvg({
        tasks,
        pous,
        instances,
        projectName: project?.contentHeader?.name,
        theme: canvasTheme,
      }),
    [tasks, pous, instances, project?.contentHeader?.name, canvasTheme],
  );

  const title = project?.contentHeader?.name ? `PLCopen: ${project.contentHeader.name}` : "IEC 61131-3 PLCopen Studio";

  const pouColumns = useMemo<PanelDataGridColumn<PlcPou>[]>(
    () => [
      { key: "name", label: "POU", mono: true, sortable: true, sortValue: (p) => p.name, render: (p) => p.name },
      { key: "pouType", label: "Type", sortable: true, sortValue: (p) => p.pouType, render: (p) => p.pouType },
      {
        key: "variables",
        label: "Variables",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (p) => p.variables.length,
        render: (p) => p.variables.length,
      },
    ],
    [],
  );

  const taskColumns = useMemo<PanelDataGridColumn<PlcTask>[]>(
    () => [
      { key: "name", label: "Task", mono: true, sortable: true, sortValue: (t) => t.name, render: (t) => t.name },
      {
        key: "priority",
        label: "Priority",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (t) => t.priority,
        render: (t) => t.priority,
      },
      {
        key: "interval",
        label: "Interval",
        mono: true,
        sortable: true,
        sortValue: (t) => t.interval ?? "",
        render: (t) => t.interval ?? "—",
      },
    ],
    [],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={`${pous.length} POUs · ${totalVars} variables · ${tasks.length} tasks`}
        actions={
          <>
            {effectiveTab === "diagram" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("plcopen-pou-task-graph.svg", diagramSvg, "image/svg+xml")}
                disabled={!diagramSvg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "plcopen", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />
      {error && (
        <div role="alert" style={{ color: "var(--ms-status-fail-fg, #e11d48)", fontSize: 12, padding: 8 }}>
          Parse error: {error}
        </div>
      )}
      <PanelKpiStrip
        items={[
          { label: "POUs", value: pous.length },
          { label: "Variables", value: totalVars },
          { label: "Data Types", value: project?.dataTypes.length ?? 0 },
          { label: "Tasks", value: tasks.length },
        ]}
      />
      <PanelTabBar
        activeTab={effectiveTab}
        onSelect={(id) => setTab(id as PlcTab)}
        tabs={
          isInspectorMode
            ? [
                { id: "pous", label: `POUs (${pous.length})` },
                { id: "tasks", label: `Tasks (${tasks.length})` },
              ]
            : [
                { id: "diagram", label: "POU & Task Graph" },
                { id: "pous", label: `POUs (${pous.length})` },
                { id: "tasks", label: `Tasks (${tasks.length})` },
              ]
        }
      />
      {effectiveTab === "diagram" && (
        <PanelSvgStage
          svg={diagramSvg}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          onRevealLine={host.onRevealLine}
          emptyMessage="No IEC 61131-3 POUs or tasks declared in this PLCopen project."
        />
      )}
      {effectiveTab === "pous" && (
        <PanelDataGrid
          rows={pous}
          columns={pouColumns}
          rowKey={(p) => p.name}
          searchPlaceholder="Filter POUs by name or type…"
          onRowClick={(p) => p.range?.startLine && host.onRevealLine?.(p.range.startLine, p.name)}
          emptyMessage="No IEC 61131-3 POUs declared in this PLCopen project."
        />
      )}
      {effectiveTab === "tasks" && (
        <PanelDataGrid
          rows={tasks}
          columns={taskColumns}
          rowKey={(t) => t.name}
          searchPlaceholder="Filter PLC tasks by name or interval…"
          onRowClick={(t) => t.range?.startLine && host.onRevealLine?.(t.range.startLine, t.name)}
          emptyMessage="No periodic or cyclic PLC tasks declared."
        />
      )}
    </PanelShell>
  );
};

export default PlcopenPanel;
