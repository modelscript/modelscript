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
import { parseAdams } from "../parser/adams-parser.js";
import type { AdamsDataset, AdamsForce, AdamsJoint, AdamsPart } from "../types.js";

type AdamsTab = "diagram" | "parts" | "joints" | "forces";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function renderAdamsTopologySvg(dataset: AdamsDataset, theme: "dark" | "light"): string {
  const parts = Array.from(dataset.parts.values());
  const joints = Array.from(dataset.joints.values());
  const forces = Array.from(dataset.forces.values());
  if (parts.length === 0 && joints.length === 0 && forces.length === 0) return "";

  const isDark = theme === "dark";
  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const panelBg = isDark ? "#111827" : "#ffffff";
  const groundBg = isDark ? "#1e293b" : "#e2e8f0";
  const textPrimary = isDark ? "#f8fafc" : "#0f172a";
  const textMuted = isDark ? "#94a3b8" : "#64748b";
  const bodyStroke = isDark ? "#38bdf8" : "#0284c7";
  const groundStroke = isDark ? "#94a3b8" : "#475569";
  const jointColor = isDark ? "#22c55e" : "#16a34a";
  const forceColor = isDark ? "#f59e0b" : "#d97706";
  const pillBg = isDark ? "#0f172a" : "#ffffff";

  const resolveMarkerPartId = (markerId: string | number): string | undefined => {
    const m =
      dataset.markers.get(markerId) ?? dataset.markers.get(String(markerId)) ?? dataset.markers.get(Number(markerId));
    if (m) return String(m.partId);
    const groundPart = parts.find((p) => p.isGround || String(p.id).toLowerCase() === "ground" || String(p.id) === "1");
    return groundPart ? String(groundPart.id) : undefined;
  };

  // Build adjacency for BFS hierarchical layout
  const adj = new Map<string, Set<string>>();
  for (const p of parts) adj.set(String(p.id), new Set());
  for (const j of joints) {
    const a = resolveMarkerPartId(j.iMarkerId);
    const b = resolveMarkerPartId(j.jMarkerId);
    if (a && b && adj.has(a) && adj.has(b)) {
      adj.get(a)!.add(b);
      adj.get(b)!.add(a);
    }
  }
  for (const f of forces) {
    const a = resolveMarkerPartId(f.iMarkerId);
    const b = resolveMarkerPartId(f.jMarkerId);
    if (a && b && adj.has(a) && adj.has(b)) {
      adj.get(a)!.add(b);
      adj.get(b)!.add(a);
    }
  }

  const depthMap = new Map<string, number>();
  const groundRoots = parts.filter(
    (p) => p.isGround || String(p.id).toLowerCase() === "ground" || String(p.id) === "1",
  );
  const startRoots = groundRoots.length > 0 ? groundRoots : parts.slice(0, 1);
  const queue: string[] = [];
  for (const r of startRoots) {
    const key = String(r.id);
    if (!depthMap.has(key)) {
      depthMap.set(key, 0);
      queue.push(key);
    }
  }
  while (queue.length > 0) {
    const curr = queue.shift()!;
    const d = depthMap.get(curr)!;
    for (const next of adj.get(curr) ?? []) {
      if (!depthMap.has(next)) {
        depthMap.set(next, d + 1);
        queue.push(next);
      }
    }
  }
  for (const p of parts) {
    const key = String(p.id);
    if (!depthMap.has(key)) {
      const maxD = depthMap.size > 0 ? Math.max(...depthMap.values()) : -1;
      depthMap.set(key, maxD + 1);
    }
  }

  const levels = new Map<number, AdamsPart[]>();
  for (const p of parts) {
    const d = depthMap.get(String(p.id)) ?? 0;
    const arr = levels.get(d) ?? [];
    arr.push(p);
    levels.set(d, arr);
  }

  const nodeW = 152;
  const nodeH = 68;
  const colGap = 110;
  const rowGap = 54;
  const padX = 56;
  const padTop = 64;
  const padBottom = 64;

  const sortedDepths = Array.from(levels.keys()).sort((a, b) => a - b);
  const maxRows = Math.max(1, ...sortedDepths.map((d) => levels.get(d)!.length));
  const svgW = Math.max(680, padX * 2 + sortedDepths.length * nodeW + Math.max(0, sortedDepths.length - 1) * colGap);
  const contentH = maxRows * nodeH + Math.max(0, maxRows - 1) * rowGap;
  const svgH = Math.max(360, padTop + contentH + padBottom);

  const coords = new Map<string, { x: number; y: number; cx: number; cy: number }>();
  sortedDepths.forEach((d, colIdx) => {
    const list = levels.get(d)!;
    const colH = list.length * nodeH + Math.max(0, list.length - 1) * rowGap;
    const startY = padTop + (contentH - colH) / 2;
    const x = padX + colIdx * (nodeW + colGap);
    list.forEach((p, rowIdx) => {
      const y = startY + rowIdx * (nodeH + rowGap);
      coords.set(String(p.id), { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2 });
    });
  });

  // Track parallel edges between same body pairs to fan curved paths cleanly
  const pairCounts = new Map<string, number>();
  const pairIndex = new Map<string, number>();
  const countPair = (a: string, b: string) => {
    const k = a < b ? `${a}::${b}` : `${b}::${a}`;
    pairCounts.set(k, (pairCounts.get(k) ?? 0) + 1);
  };
  for (const j of joints) {
    const a = resolveMarkerPartId(j.iMarkerId);
    const b = resolveMarkerPartId(j.jMarkerId);
    if (a && b && coords.has(a) && coords.has(b)) countPair(a, b);
  }
  for (const f of forces) {
    const a = resolveMarkerPartId(f.iMarkerId);
    const b = resolveMarkerPartId(f.jMarkerId);
    if (a && b && coords.has(a) && coords.has(b)) countPair(a, b);
  }

  const nextCurveOffset = (a: string, b: string): number => {
    const k = a < b ? `${a}::${b}` : `${b}::${a}`;
    const total = pairCounts.get(k) ?? 1;
    const idx = pairIndex.get(k) ?? 0;
    pairIndex.set(k, idx + 1);
    if (total === 1) return 0;
    return (idx - (total - 1) / 2) * 44;
  };

  const buildEdgeGeom = (a: string, b: string, curveOffset: number) => {
    const ca = coords.get(a)!;
    const cb = coords.get(b)!;
    if (a === b) {
      const lx = ca.cx;
      const ly = ca.y - 34 - Math.abs(curveOffset) * 0.4;
      return {
        d: `M ${ca.cx - 24} ${ca.y} C ${ca.cx - 40} ${ly - 20}, ${ca.cx + 40} ${ly - 20}, ${ca.cx + 24} ${ca.y}`,
        labelX: lx,
        labelY: ly - 6,
      };
    }
    const dx = cb.cx - ca.cx;
    const dy = cb.cy - ca.cy;
    const dist = Math.max(1, Math.hypot(dx, dy));
    const nx = -dy / dist;
    const ny = dx / dist;
    const ctrlX = (ca.cx + cb.cx) / 2 + nx * curveOffset;
    const ctrlY = (ca.cy + cb.cy) / 2 + ny * curveOffset;
    const labelX = 0.25 * ca.cx + 0.5 * ctrlX + 0.25 * cb.cx;
    const labelY = 0.25 * ca.cy + 0.5 * ctrlY + 0.25 * cb.cy;
    return {
      d: `M ${ca.cx.toFixed(1)} ${ca.cy.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${cb.cx.toFixed(1)} ${cb.cy.toFixed(1)}`,
      labelX,
      labelY,
    };
  };

  const jointEdgesSvg = joints
    .map((j) => {
      const a = resolveMarkerPartId(j.iMarkerId);
      const b = resolveMarkerPartId(j.jMarkerId);
      if (!a || !b || !coords.has(a) || !coords.has(b)) return "";
      const offset = nextCurveOffset(a, b);
      const { d, labelX, labelY } = buildEdgeGeom(a, b, offset);
      const lineAttr = j.range?.startLine ? ` data-line="${j.range.startLine}"` : "";
      const label = `${j.type} (${j.dofCount} DOF)`;
      const pillW = Math.max(76, label.length * 6.1 + 14);
      return `<g data-entity-id="joint_${escapeXml(String(j.id))}" data-entity-kind="joint"${lineAttr} style="cursor:pointer;">
        <title>Joint ${escapeXml(j.name || String(j.id))} · ${escapeXml(j.type)} · ${j.dofCount} DOF (M${escapeXml(String(j.iMarkerId))} → M${escapeXml(String(j.jMarkerId))})</title>
        <path d="${d}" fill="none" stroke="${jointColor}" stroke-width="2.2" marker-end="url(#adams-joint-arrow)" />
        <rect x="${(labelX - pillW / 2).toFixed(1)}" y="${(labelY - 10).toFixed(1)}" width="${pillW.toFixed(1)}" height="20" rx="10" fill="${pillBg}" stroke="${jointColor}" stroke-width="1.3" />
        <text x="${labelX.toFixed(1)}" y="${(labelY + 3.5).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="9.5" font-weight="600" fill="${jointColor}">${escapeXml(label)}</text>
      </g>`;
    })
    .join("\n");

  const forceEdgesSvg = forces
    .map((f) => {
      const a = resolveMarkerPartId(f.iMarkerId);
      const b = resolveMarkerPartId(f.jMarkerId);
      if (!a || !b || !coords.has(a) || !coords.has(b)) return "";
      const offset = nextCurveOffset(a, b);
      const { d, labelX, labelY } = buildEdgeGeom(a, b, offset);
      const lineAttr = f.range?.startLine ? ` data-line="${f.range.startLine}"` : "";
      const kPart = f.stiffness !== undefined ? `k=${f.stiffness}` : "";
      const cPart = f.damping !== undefined ? `c=${f.damping}` : "";
      const detail = [kPart, cPart].filter(Boolean).join(" ");
      const label = detail ? `${f.type} ${detail}` : f.type;
      const pillW = Math.max(74, label.length * 6.0 + 14);
      return `<g data-entity-id="force_${escapeXml(String(f.id))}" data-entity-kind="force"${lineAttr} style="cursor:pointer;">
        <title>Force ${escapeXml(f.name || String(f.id))} · ${escapeXml(f.type)}${detail ? ` (${escapeXml(detail)})` : ""}</title>
        <path d="${d}" fill="none" stroke="${forceColor}" stroke-width="2" stroke-dasharray="6 4" marker-end="url(#adams-force-arrow)" />
        <rect x="${(labelX - pillW / 2).toFixed(1)}" y="${(labelY - 10).toFixed(1)}" width="${pillW.toFixed(1)}" height="20" rx="4" fill="${pillBg}" stroke="${forceColor}" stroke-width="1.2" stroke-dasharray="3 2" />
        <text x="${labelX.toFixed(1)}" y="${(labelY + 3.5).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="9" font-weight="600" fill="${forceColor}">${escapeXml(label)}</text>
      </g>`;
    })
    .join("\n");

  const nodesSvg = parts
    .map((p) => {
      const c = coords.get(String(p.id));
      if (!c) return "";
      const isGround = p.isGround || String(p.id).toLowerCase() === "ground" || String(p.id) === "1";
      const lineAttr = p.range?.startLine ? ` data-line="${p.range.startLine}"` : "";
      const massText = isGround ? "Ground (Fixed Frame)" : `m = ${p.mass.toFixed(3)} kg`;
      const stroke = isGround ? groundStroke : bodyStroke;
      const fill = isGround ? groundBg : panelBg;
      return `<g data-entity-id="part_${escapeXml(String(p.id))}" data-entity-kind="part"${lineAttr} transform="translate(${c.x.toFixed(1)}, ${c.y.toFixed(1)})" style="cursor:pointer;">
        <title>Part ${escapeXml(p.name)} (ID ${escapeXml(String(p.id))}) · ${escapeXml(massText)}</title>
        <rect width="${nodeW}" height="${nodeH}" rx="8" fill="${fill}" stroke="${stroke}" stroke-width="${isGround ? 2.4 : 1.8}" ${isGround ? 'stroke-dasharray="5 3"' : ""} />
        <text x="${nodeW / 2}" y="25" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="12" font-weight="700" fill="${textPrimary}">${escapeXml(p.name)}</text>
        <text x="${nodeW / 2}" y="44" text-anchor="middle" font-family="ui-monospace, monospace" font-size="10.5" fill="${textMuted}">${escapeXml(massText)}</text>
      </g>`;
    })
    .join("\n");

  const titleText = dataset.title ? `Kinematic Topology · ${dataset.title}` : "MSC Adams Kinematic Topology";
  const legY = svgH - 22;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" style="background:${bg};">
  <defs>
    <marker id="adams-joint-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${jointColor}" />
    </marker>
    <marker id="adams-force-arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${forceColor}" />
    </marker>
  </defs>
  <rect width="100%" height="100%" fill="${bg}" />
  <text x="24" y="28" font-family="Inter, system-ui, sans-serif" font-size="14" font-weight="700" fill="${textPrimary}">${escapeXml(titleText)}</text>
  <text x="24" y="44" font-family="Inter, system-ui, sans-serif" font-size="10.5" fill="${textMuted}">${parts.length} rigid bodies · ${joints.length} joints · ${forces.length} forces</text>
  <g>${jointEdgesSvg}</g>
  <g>${forceEdgesSvg}</g>
  <g>${nodesSvg}</g>
  <g transform="translate(24, ${legY})" font-family="Inter, system-ui, sans-serif" font-size="10" fill="${textMuted}">
    <rect x="0" y="-10" width="14" height="10" rx="2" fill="${panelBg}" stroke="${bodyStroke}" stroke-width="1.5" />
    <text x="20" y="-1">Rigid Body (mass)</text>
    <rect x="132" y="-10" width="14" height="10" rx="2" fill="${groundBg}" stroke="${groundStroke}" stroke-width="1.5" stroke-dasharray="3 2" />
    <text x="152" y="-1">Ground</text>
    <line x1="212" y1="-5" x2="238" y2="-5" stroke="${jointColor}" stroke-width="2.2" />
    <text x="244" y="-1">Joint (solid + type)</text>
    <line x1="358" y1="-5" x2="384" y2="-5" stroke="${forceColor}" stroke-width="2" stroke-dasharray="5 3" />
    <text x="390" y="-1">Force / Spring-Damper (dashed)</text>
  </g>
</svg>`;
}

export const AdamsPanel: React.FC<LanguagePanelProps> = ({ code, dialect, colorMode, mode, isFullScreen, host }) => {
  const isInspectorMode = mode === "inspector";
  const [tab, setTab] = useState<AdamsTab>(() => (isInspectorMode ? "parts" : "diagram"));
  const effectiveTab: AdamsTab = isInspectorMode && tab === "diagram" ? "parts" : tab;
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  const { dataset, error } = useMemo(() => {
    try {
      return { dataset: parseAdams(code || ""), error: null as string | null };
    } catch (e) {
      return { dataset: null, error: e instanceof Error ? e.message : String(e) };
    }
  }, [code]);

  const parts = useMemo(() => (dataset ? Array.from(dataset.parts.values()) : []), [dataset]);
  const joints = useMemo(() => (dataset ? Array.from(dataset.joints.values()) : []), [dataset]);
  const forces = useMemo(() => (dataset ? Array.from(dataset.forces.values()) : []), [dataset]);
  const totalMass = useMemo(() => parts.reduce((acc, p) => acc + (p.isGround ? 0 : p.mass), 0), [parts]);

  const title = dataset?.title ? `Adams: ${dataset.title}` : "MSC Adams Multibody Dynamics";

  const svg = useMemo(() => {
    if (!dataset) return "";
    return renderAdamsTopologySvg(dataset, canvasTheme);
  }, [dataset, canvasTheme]);

  const partColumns = useMemo<PanelDataGridColumn<AdamsPart>[]>(
    () => [
      { key: "id", label: "ID", mono: true, sortable: true, sortValue: (p) => p.id, render: (p) => String(p.id) },
      { key: "name", label: "Name", sortable: true, sortValue: (p) => p.name, render: (p) => p.name },
      {
        key: "role",
        label: "Role",
        sortable: true,
        sortValue: (p) => (p.isGround ? "Ground" : "Rigid Body"),
        render: (p) => (p.isGround ? "Ground" : "Rigid Body"),
      },
      {
        key: "mass",
        label: "Mass",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (p) => p.mass,
        render: (p) => p.mass.toFixed(3),
      },
    ],
    [],
  );

  const jointColumns = useMemo<PanelDataGridColumn<AdamsJoint>[]>(
    () => [
      { key: "id", label: "ID", mono: true, sortable: true, sortValue: (j) => j.id, render: (j) => String(j.id) },
      { key: "type", label: "Type", sortable: true, sortValue: (j) => j.type, render: (j) => j.type },
      {
        key: "markers",
        label: "I / J Markers",
        mono: true,
        sortable: true,
        sortValue: (j) => `${String(j.iMarkerId)} -> ${String(j.jMarkerId)}`,
        render: (j) => `${String(j.iMarkerId)} → ${String(j.jMarkerId)}`,
      },
      {
        key: "dofCount",
        label: "DOFs",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (j) => j.dofCount,
        render: (j) => j.dofCount,
      },
    ],
    [],
  );

  const forceColumns = useMemo<PanelDataGridColumn<AdamsForce>[]>(
    () => [
      { key: "id", label: "ID", mono: true, sortable: true, sortValue: (f) => f.id, render: (f) => String(f.id) },
      { key: "type", label: "Type", sortable: true, sortValue: (f) => f.type, render: (f) => f.type },
      {
        key: "params",
        label: "Stiffness / Damping",
        mono: true,
        sortable: true,
        sortValue: (f) =>
          `${f.stiffness !== undefined ? `k=${f.stiffness}` : "—"} ${f.damping !== undefined ? `c=${f.damping}` : ""}`.trim(),
        render: (f) => (
          <>
            {f.stiffness !== undefined ? `k=${f.stiffness}` : "—"} {f.damping !== undefined ? `c=${f.damping}` : ""}
          </>
        ),
      },
    ],
    [],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={`${parts.length} parts · ${joints.length} joints · ${forces.length} forces`}
        actions={
          (effectiveTab === "diagram" && host.exportFile) ||
          (mode === "artifact" && host.openInModelScriptEditor && code) ? (
            <>
              {effectiveTab === "diagram" && host.exportFile && (
                <PanelButton
                  onClick={() => host.exportFile?.("adams-kinematic-topology.svg", svg, "image/svg+xml")}
                  disabled={!svg}
                >
                  Export SVG
                </PanelButton>
              )}
              {mode === "artifact" && host.openInModelScriptEditor && code && (
                <PanelButton
                  variant="primary"
                  onClick={() => host.openInModelScriptEditor?.(code, dialect || "adams", title)}
                >
                  Open in ModelScript Editor
                </PanelButton>
              )}
            </>
          ) : undefined
        }
      />
      {error && <div style={{ color: "var(--ms-error, #f85149)", fontSize: 12, padding: 8 }}>Parse error: {error}</div>}
      <PanelKpiStrip
        items={[
          { label: "Parts", value: parts.length },
          { label: "Joints", value: joints.length },
          { label: "Forces", value: forces.length },
          { label: "Total Mass", value: `${totalMass.toFixed(2)} kg` },
        ]}
      />
      <PanelTabBar
        activeTab={effectiveTab}
        onSelect={(id) => setTab(id as AdamsTab)}
        tabs={
          isInspectorMode
            ? [
                { id: "parts", label: `Parts (${parts.length})` },
                { id: "joints", label: `Joints (${joints.length})` },
                { id: "forces", label: `Forces (${forces.length})` },
              ]
            : [
                { id: "diagram", label: "Kinematic Topology" },
                { id: "parts", label: `Parts (${parts.length})` },
                { id: "joints", label: `Joints (${joints.length})` },
                { id: "forces", label: `Forces (${forces.length})` },
              ]
        }
      />
      {effectiveTab === "diagram" && (
        <PanelSvgStage
          svg={svg}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          onRevealLine={host.onRevealLine}
          emptyMessage={error ?? "No MSC Adams rigid bodies or constraints parsed."}
        />
      )}
      {effectiveTab === "parts" && (
        <PanelDataGrid
          rows={parts}
          columns={partColumns}
          rowKey={(p) => String(p.id)}
          searchPlaceholder="Filter parts by ID, name, or role…"
          onRowClick={(p) => p.range?.startLine && host.onRevealLine?.(p.range.startLine, p.name)}
          emptyMessage="No MSC Adams parts parsed."
        />
      )}
      {effectiveTab === "joints" && (
        <PanelDataGrid
          rows={joints}
          columns={jointColumns}
          rowKey={(j) => String(j.id)}
          searchPlaceholder="Filter joints by ID, type, or markers…"
          onRowClick={(j) => j.range?.startLine && host.onRevealLine?.(j.range.startLine, j.name)}
          emptyMessage="No MSC Adams joints parsed."
        />
      )}
      {effectiveTab === "forces" && (
        <PanelDataGrid
          rows={forces}
          columns={forceColumns}
          rowKey={(f) => String(f.id)}
          searchPlaceholder="Filter forces by ID, type, or parameters…"
          onRowClick={(f) => f.range?.startLine && host.onRevealLine?.(f.range.startLine, f.name)}
          emptyMessage="No MSC Adams forces parsed."
        />
      )}
    </PanelShell>
  );
};

export default AdamsPanel;
