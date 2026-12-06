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
import { parseOpenRoadmTopology } from "../parser/openroadm-parser.js";
import type { ModulationFormat, OpticalChannel, OpticalNode, OpticalSpan, OpticalTopology } from "../types.js";

type OpticalTab = "diagram" | "nodes" | "spans" | "channels";

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function findJsonEntityLine(sourceLines: string[], entityId: string): number | undefined {
  if (!entityId || sourceLines.length === 0) return undefined;
  const quoted = `"${entityId}"`;
  for (let i = 0; i < sourceLines.length; i++) {
    if (sourceLines[i]!.includes(quoted)) return i + 1;
  }
  return undefined;
}

function getModulationColor(mod: ModulationFormat, isDark: boolean): string {
  switch (mod) {
    case "PM-BPSK":
      return isDark ? "#94a3b8" : "#64748b";
    case "PM-QPSK":
      return isDark ? "#38bdf8" : "#0284c7";
    case "PM-8QAM":
      return isDark ? "#2dd4bf" : "#0d9488";
    case "PM-16QAM":
      return isDark ? "#34d399" : "#059669";
    case "PM-32QAM":
      return isDark ? "#fbbf24" : "#d97706";
    case "PM-64QAM":
      return isDark ? "#fb7185" : "#e11d48";
    default:
      return isDark ? "#a78bfa" : "#7c3aed";
  }
}

function renderOpticalNetworkAndGridSvg(
  topology: OpticalTopology,
  theme: "dark" | "light",
  sourceCode?: string,
): string {
  const nodes = Array.from(topology.nodes.values());
  const spans = Array.from(topology.spans.values());
  const channels = Array.from(topology.channels.values());
  if (nodes.length === 0 && spans.length === 0 && channels.length === 0) return "";

  const isDark = theme === "dark";
  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const paneBg = isDark ? "#111827" : "#ffffff";
  const paneBorder = isDark ? "#1e293b" : "#cbd5e1";
  const textPrimary = isDark ? "#f8fafc" : "#0f172a";
  const textMuted = isDark ? "#94a3b8" : "#64748b";
  const rdmStroke = isDark ? "#38bdf8" : "#0284c7";
  const ilaStroke = isDark ? "#fbbf24" : "#d97706";
  const termStroke = isDark ? "#34d399" : "#059669";
  const spanStroke = isDark ? "#64748b" : "#94a3b8";
  const activeSpanStroke = isDark ? "#22d3ee" : "#0891b2";
  const gridLineColor = isDark ? "rgba(148,163,184,0.14)" : "rgba(15,23,42,0.1)";

  const sourceLines = sourceCode ? sourceCode.split("\n") : [];

  const svgW = 920;
  const svgH = 420;
  const topY = 62;
  const paneH = 310;
  const netX = 20;
  const netW = 456;
  const combX = 492;
  const combW = 408;

  // 1. Layout ROADM/Optical Nodes inside [netX+56 .. netX+netW-56] x [topY+50 .. topY+paneH-42]
  const minX = netX + 64;
  const maxX = netX + netW - 64;
  const minY = topY + 56;
  const maxY = topY + paneH - 44;
  const nodePos = new Map<string, { x: number; y: number }>();

  const geoNodes = nodes.filter((n) => n.latitude !== undefined && n.longitude !== undefined);
  if (geoNodes.length >= 2 && geoNodes.length === nodes.length) {
    let minLon = Infinity;
    let maxLon = -Infinity;
    let minLat = Infinity;
    let maxLat = -Infinity;
    for (const n of geoNodes) {
      minLon = Math.min(minLon, n.longitude!);
      maxLon = Math.max(maxLon, n.longitude!);
      minLat = Math.min(minLat, n.latitude!);
      maxLat = Math.max(maxLat, n.latitude!);
    }
    const spanLon = Math.max(1e-4, maxLon - minLon);
    const spanLat = Math.max(1e-4, maxLat - minLat);
    for (const n of nodes) {
      const nx = minX + ((n.longitude! - minLon) / spanLon) * (maxX - minX);
      const ny = maxY - ((n.latitude! - minLat) / spanLat) * (maxY - minY);
      nodePos.set(n.id, { x: nx, y: ny });
    }
    // Gentle minimum-distance separation
    for (let iter = 0; iter < 18; iter++) {
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = nodePos.get(nodes[i]!.id)!;
          const b = nodePos.get(nodes[j]!.id)!;
          const dx = b.x - a.x;
          const dy = b.y - a.y;
          const d = Math.hypot(dx, dy) || 0.1;
          if (d < 84) {
            const push = ((84 - d) / 2) * 0.6;
            const ux = dx / d;
            const uy = dy / d;
            a.x = Math.max(minX, Math.min(maxX, a.x - ux * push));
            a.y = Math.max(minY, Math.min(maxY, a.y - uy * push));
            b.x = Math.max(minX, Math.min(maxX, b.x + ux * push));
            b.y = Math.max(minY, Math.min(maxY, b.y + uy * push));
          }
        }
      }
    }
  } else if (nodes.length === 1) {
    nodePos.set(nodes[0]!.id, { x: (minX + maxX) / 2, y: (minY + maxY) / 2 });
  } else if (nodes.length === 2) {
    nodePos.set(nodes[0]!.id, { x: minX + 32, y: (minY + maxY) / 2 });
    nodePos.set(nodes[1]!.id, { x: maxX - 32, y: (minY + maxY) / 2 });
  } else {
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    const rx = (maxX - minX) / 2;
    const ry = (maxY - minY) / 2;
    nodes.forEach((n, idx) => {
      const theta = -Math.PI / 2 + (idx / nodes.length) * Math.PI * 2;
      nodePos.set(n.id, { x: cx + rx * Math.cos(theta), y: cy + ry * Math.sin(theta) });
    });
  }

  const activeSpanIds = new Set<string>();
  for (const ch of channels) {
    for (const sid of ch.pathSpanIds ?? []) activeSpanIds.add(sid);
  }

  // Parallel span curve offset tracking
  const pairTotals = new Map<string, number>();
  const pairSeen = new Map<string, number>();
  for (const sp of spans) {
    const k = sp.fromNodeId < sp.toNodeId ? `${sp.fromNodeId}::${sp.toNodeId}` : `${sp.toNodeId}::${sp.fromNodeId}`;
    pairTotals.set(k, (pairTotals.get(k) ?? 0) + 1);
  }

  const spansSvg = spans
    .map((sp) => {
      const p1 = nodePos.get(sp.fromNodeId);
      const p2 = nodePos.get(sp.toNodeId);
      if (!p1 || !p2) return "";
      const k = sp.fromNodeId < sp.toNodeId ? `${sp.fromNodeId}::${sp.toNodeId}` : `${sp.toNodeId}::${sp.fromNodeId}`;
      const total = pairTotals.get(k) ?? 1;
      const idx = pairSeen.get(k) ?? 0;
      pairSeen.set(k, idx + 1);
      const curveOff = total === 1 ? 0 : (idx - (total - 1) / 2) * 34;

      const dx = p2.x - p1.x;
      const dy = p2.y - p1.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const nx = -dy / dist;
      const ny = dx / dist;
      const ctrlX = (p1.x + p2.x) / 2 + nx * curveOff;
      const ctrlY = (p1.y + p2.y) / 2 + ny * curveOff;
      const midX = 0.25 * p1.x + 0.5 * ctrlX + 0.25 * p2.x;
      const midY = 0.25 * p1.y + 0.5 * ctrlY + 0.25 * p2.y;

      const isActive = activeSpanIds.has(sp.id);
      const stroke = isActive ? activeSpanStroke : spanStroke;
      const lineNum = findJsonEntityLine(sourceLines, sp.id);
      const lineAttr = lineNum ? ` data-line="${lineNum}"` : "";
      const lossDb = (sp.lengthKm * sp.attenuationDbPerKm).toFixed(1);
      const label = `${sp.lengthKm.toFixed(0)} km`;

      const ampGlyph =
        sp.amplifiers.length > 0
          ? `<polygon points="${(midX - 5).toFixed(1)},${(midY - 5).toFixed(1)} ${(midX + 6).toFixed(1)},${midY.toFixed(1)} ${(midX - 5).toFixed(1)},${(midY + 5).toFixed(1)}" fill="${ilaStroke}" />`
          : "";

      return `<g data-entity-id="span_${escapeXml(sp.id)}" data-entity-kind="span"${lineAttr} style="cursor:pointer;">
        <title>Span ${escapeXml(sp.id)}: ${escapeXml(sp.fromNodeId)} → ${escapeXml(sp.toNodeId)} · ${sp.lengthKm.toFixed(1)} km · ${sp.fiberType} (${lossDb} dB loss, ${sp.amplifiers.length} amp)</title>
        <path d="M ${p1.x.toFixed(1)} ${p1.y.toFixed(1)} Q ${ctrlX.toFixed(1)} ${ctrlY.toFixed(1)} ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}" fill="none" stroke="${stroke}" stroke-width="${isActive ? 2.6 : 1.8}" />
        ${ampGlyph}
        <rect x="${(midX - 22).toFixed(1)}" y="${(midY - 19).toFixed(1)}" width="44" height="14" rx="3" fill="${paneBg}" fill-opacity="0.92" stroke="${stroke}" stroke-width="0.7" />
        <text x="${midX.toFixed(1)}" y="${(midY - 9).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="8.5" font-weight="600" fill="${textPrimary}">${escapeXml(label)}</text>
      </g>`;
    })
    .join("\n");

  const nodesSvg = nodes
    .map((n) => {
      const p = nodePos.get(n.id);
      if (!p) return "";
      const lineNum = findJsonEntityLine(sourceLines, n.id);
      const lineAttr = lineNum ? ` data-line="${lineNum}"` : "";
      const degInfo = n.degrees.length > 0 ? `${n.degrees.length}D` : n.nodeType.toUpperCase();
      let shapeSvg = "";
      let stroke = rdmStroke;

      if (n.nodeType === "ila") {
        stroke = ilaStroke;
        shapeSvg = `<polygon points="-14,-11 15,0 -14,11" fill="${paneBg}" stroke="${stroke}" stroke-width="2" />`;
      } else if (n.nodeType === "terminal" || n.nodeType === "transponder") {
        stroke = termStroke;
        shapeSvg = `<rect x="-18" y="-12" width="36" height="24" rx="5" fill="${paneBg}" stroke="${stroke}" stroke-width="2" />
          <text x="0" y="3.5" text-anchor="middle" font-family="ui-monospace, monospace" font-size="8.5" font-weight="700" fill="${stroke}">XPDR</text>`;
      } else if (n.nodeType === "fused") {
        stroke = spanStroke;
        shapeSvg = `<circle r="10" fill="${paneBg}" stroke="${stroke}" stroke-width="2" />`;
      } else {
        // ROADM octagon-style rounded node
        shapeSvg = `<rect x="-22" y="-13" width="44" height="26" rx="7" fill="${paneBg}" stroke="${stroke}" stroke-width="2" />
          <text x="0" y="3.5" text-anchor="middle" font-family="ui-monospace, monospace" font-size="9" font-weight="700" fill="${stroke}">${escapeXml(degInfo)}</text>`;
      }

      return `<g data-entity-id="node_${escapeXml(n.id)}" data-entity-kind="node"${lineAttr} transform="translate(${p.x.toFixed(1)}, ${p.y.toFixed(1)})" style="cursor:pointer;">
        <title>${escapeXml(n.name || n.id)} (${escapeXml(n.id)}) · Type: ${escapeXml(n.nodeType)} · ${n.degrees.length} degrees · ${n.srgs.length} SRGs</title>
        ${shapeSvg}
        <text x="0" y="25" text-anchor="middle" font-family="ui-monospace, monospace" font-size="9.5" font-weight="700" fill="${textPrimary}">${escapeXml(n.id)}</text>
      </g>`;
    })
    .join("\n");

  // 2. C-band DWDM Channel Frequency Comb
  const plotLeft = combX + 44;
  const plotRight = combX + combW - 18;
  const plotTop = topY + 42;
  const plotBottom = topY + paneH - 46;
  const plotW = plotRight - plotLeft;
  const plotH = plotBottom - plotTop;

  let fMin = 191.3;
  let fMax = 196.1;
  for (const c of channels) {
    if (c.centerFrequencyThz < fMin) fMin = Math.floor((c.centerFrequencyThz - 0.3) * 10) / 10;
    if (c.centerFrequencyThz > fMax) fMax = Math.ceil((c.centerFrequencyThz + 0.3) * 10) / 10;
  }
  const fSpan = Math.max(0.5, fMax - fMin);
  const mapFreqX = (fThz: number) => plotLeft + ((fThz - fMin) / fSpan) * plotW;

  const pMinDbm = -10;
  const pMaxDbm = 10;
  const mapPowerY = (dbm: number) => {
    const clamped = Math.max(pMinDbm + 1, Math.min(pMaxDbm, dbm));
    return plotBottom - ((clamped - pMinDbm) / (pMaxDbm - pMinDbm)) * plotH;
  };

  // ITU-T 100 GHz (0.1 THz) faint comb lines + 1 THz major ticks
  const gridTicksSvg: string[] = [];
  const startMajor = Math.ceil(fMin);
  for (let f = Math.ceil(fMin * 10) / 10; f <= fMax + 1e-6; f += 0.2) {
    const gx = mapFreqX(f);
    gridTicksSvg.push(
      `<line x1="${gx.toFixed(1)}" y1="${plotTop}" x2="${gx.toFixed(1)}" y2="${plotBottom}" stroke="${gridLineColor}" stroke-width="1" />`,
    );
  }
  for (let f = startMajor; f <= Math.floor(fMax); f += 1) {
    const gx = mapFreqX(f);
    const lambdaNm = (299792.458 / f).toFixed(1);
    gridTicksSvg.push(
      `<line x1="${gx.toFixed(1)}" y1="${plotTop}" x2="${gx.toFixed(1)}" y2="${plotBottom + 4}" stroke="${textMuted}" stroke-opacity="0.5" stroke-width="1" />`,
      `<text x="${gx.toFixed(1)}" y="${plotBottom + 15}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="8.5" fill="${textPrimary}">${f.toFixed(1)}</text>`,
      `<text x="${gx.toFixed(1)}" y="${plotBottom + 26}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="7.5" fill="${textMuted}">${lambdaNm}nm</text>`,
    );
  }
  for (const pDbm of [-5, 0, 5]) {
    const gy = mapPowerY(pDbm);
    gridTicksSvg.push(
      `<line x1="${plotLeft - 3}" y1="${gy.toFixed(1)}" x2="${plotRight}" y2="${gy.toFixed(1)}" stroke="${gridLineColor}" stroke-dasharray="3 3" stroke-width="1" />`,
      `<text x="${plotLeft - 6}" y="${(gy + 3).toFixed(1)}" text-anchor="end" font-family="ui-monospace, monospace" font-size="8" fill="${textMuted}">${pDbm > 0 ? `+${pDbm}` : pDbm}</text>`,
    );
  }

  const channelsSvg =
    channels.length === 0
      ? `<text x="${(plotLeft + plotRight) / 2}" y="${(plotTop + plotBottom) / 2}" text-anchor="middle" font-family="Inter, system-ui, sans-serif" font-size="11" fill="${textMuted}">No active DWDM channels allocated</text>`
      : channels
          .map((ch, idx) => {
            const cx = mapFreqX(ch.centerFrequencyThz);
            const topBarY = mapPowerY(ch.launchPowerDbm);
            const bwThz = Math.max(0.05, (ch.baudRateGbaud || 64) / 1000);
            const halfW = Math.max(7, Math.min(18, ((bwThz / fSpan) * plotW) / 2));
            const color = getModulationColor(ch.modulation, isDark);
            const lineNum = findJsonEntityLine(sourceLines, ch.id);
            const lineAttr = lineNum ? ` data-line="${lineNum}"` : "";
            const labelY = Math.max(plotTop + 12, topBarY - 6 - (idx % 2) * 11);

            return `<g data-entity-id="channel_${escapeXml(ch.id)}" data-entity-kind="channel"${lineAttr} style="cursor:pointer;">
              <title>Channel ${escapeXml(ch.id)}: ${ch.centerFrequencyThz.toFixed(3)} THz · ${ch.baudRateGbaud} GBd ${escapeXml(ch.modulation)} · P=${ch.launchPowerDbm.toFixed(1)} dBm · Req OSNR=${ch.requiredOsnrDb.toFixed(1)} dB (${escapeXml(ch.sourceNodeId)} → ${escapeXml(ch.destinationNodeId)})</title>
              <polygon points="${(cx - halfW).toFixed(1)},${plotBottom} ${(cx - halfW * 0.65).toFixed(1)},${topBarY.toFixed(1)} ${(cx + halfW * 0.65).toFixed(1)},${topBarY.toFixed(1)} ${(cx + halfW).toFixed(1)},${plotBottom}" fill="${color}" fill-opacity="0.32" stroke="${color}" stroke-width="1.8" />
              <line x1="${cx.toFixed(1)}" y1="${topBarY.toFixed(1)}" x2="${cx.toFixed(1)}" y2="${plotBottom}" stroke="${color}" stroke-width="1.2" stroke-dasharray="2 2" />
              <text x="${cx.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="8" font-weight="700" fill="${color}">${ch.centerFrequencyThz.toFixed(2)} THz</text>
            </g>`;
          })
          .join("\n");

  const titleText = topology.name
    ? `Optical Network & DWDM Grid · ${topology.name}`
    : "Optical Network & C-Band DWDM Grid";
  const subText = `${nodes.length} nodes · ${spans.length} fiber spans (${spans.reduce((a, s) => a + s.lengthKm, 0).toFixed(0)} km) · ${channels.length} channels`;
  const legY = svgH - 18;

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${svgW} ${svgH}" width="${svgW}" height="${svgH}" style="background:${bg};">
  <rect width="100%" height="100%" fill="${bg}" />
  <text x="20" y="26" font-family="Inter, system-ui, sans-serif" font-size="14" font-weight="700" fill="${textPrimary}">${escapeXml(titleText)}</text>
  <text x="20" y="43" font-family="Inter, system-ui, sans-serif" font-size="10.5" fill="${textMuted}">${escapeXml(subText)}</text>

  <!-- Left Pane: ROADM + Span Topology -->
  <rect x="${netX}" y="${topY}" width="${netW}" height="${paneH}" rx="10" fill="${paneBg}" stroke="${paneBorder}" stroke-width="1.2" />
  <text x="${netX + 14}" y="${topY + 22}" font-family="Inter, system-ui, sans-serif" font-size="11" font-weight="700" fill="${textPrimary}">ROADM &amp; FIBER SPAN TOPOLOGY</text>
  <g>${spansSvg}</g>
  <g>${nodesSvg}</g>

  <!-- Right Pane: C-Band DWDM Channel Comb -->
  <rect x="${combX}" y="${topY}" width="${combW}" height="${paneH}" rx="10" fill="${paneBg}" stroke="${paneBorder}" stroke-width="1.2" />
  <text x="${combX + 14}" y="${topY + 22}" font-family="Inter, system-ui, sans-serif" font-size="11" font-weight="700" fill="${textPrimary}">C-BAND DWDM FREQUENCY COMB (THz)</text>
  <text x="${combX + 14}" y="${plotTop + 10}" font-family="Inter, system-ui, sans-serif" font-size="8.5" fill="${textMuted}">Launch (dBm)</text>
  <g>${gridTicksSvg.join("\n")}</g>
  <line x1="${plotLeft}" y1="${plotTop}" x2="${plotLeft}" y2="${plotBottom}" stroke="${textMuted}" stroke-width="1.2" />
  <line x1="${plotLeft}" y1="${plotBottom}" x2="${plotRight}" y2="${plotBottom}" stroke="${textMuted}" stroke-width="1.2" />
  <g>${channelsSvg}</g>

  <g transform="translate(20, ${legY})" font-family="Inter, system-ui, sans-serif" font-size="9.5" fill="${textMuted}">
    <rect x="0" y="-9" width="14" height="9" rx="3" fill="${paneBg}" stroke="${rdmStroke}" stroke-width="1.5" />
    <text x="19" y="-1">ROADM</text>
    <polygon points="74,-9 86,-4.5 74,0" fill="${paneBg}" stroke="${ilaStroke}" stroke-width="1.5" />
    <text x="92" y="-1">ILA / EDFA</text>
    <rect x="158" y="-9" width="14" height="9" rx="2" fill="${paneBg}" stroke="${termStroke}" stroke-width="1.5" />
    <text x="177" y="-1">Terminal / XPDR</text>
    <line x1="266" y1="-4.5" x2="290" y2="-4.5" stroke="${activeSpanStroke}" stroke-width="2.4" />
    <text x="296" y="-1">Lit Span</text>
    <line x1="348" y1="-4.5" x2="372" y2="-4.5" stroke="${spanStroke}" stroke-width="1.8" />
    <text x="378" y="-1">Fiber Span (km)</text>
  </g>
</svg>`;
}

export const OpticalPanel: React.FC<LanguagePanelProps> = ({ code, dialect, colorMode, mode, isFullScreen, host }) => {
  const isInspectorMode = mode === "inspector";
  const [tab, setTab] = useState<OpticalTab>(() => (isInspectorMode ? "nodes" : "diagram"));
  const effectiveTab: OpticalTab = isInspectorMode && tab === "diagram" ? "nodes" : tab;
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const canvasTheme = canvasThemeOverride ?? colorMode;

  const { topology, error } = useMemo(() => {
    try {
      return { topology: parseOpenRoadmTopology(code || ""), error: null as string | null };
    } catch (e) {
      return { topology: null, error: e instanceof Error ? e.message : String(e) };
    }
  }, [code]);

  const nodes = useMemo(() => (topology ? Array.from(topology.nodes.values()) : []), [topology]);
  const spans = useMemo(() => (topology ? Array.from(topology.spans.values()) : []), [topology]);
  const channels = useMemo(() => (topology ? Array.from(topology.channels.values()) : []), [topology]);

  const title = topology?.name ? `Optical DWDM: ${topology.name}` : "Optical DWDM / OpenROADM Studio";

  const svg = useMemo(() => {
    if (!topology) return "";
    return renderOpticalNetworkAndGridSvg(topology, canvasTheme, code);
  }, [topology, canvasTheme, code]);

  const nodeColumns = useMemo<PanelDataGridColumn<OpticalNode>[]>(
    () => [
      { key: "id", label: "Node ID", mono: true, sortable: true, sortValue: (n) => n.id, render: (n) => n.id },
      { key: "nodeType", label: "Type", sortable: true, sortValue: (n) => n.nodeType, render: (n) => n.nodeType },
    ],
    [],
  );

  const spanColumns = useMemo<PanelDataGridColumn<OpticalSpan>[]>(
    () => [
      { key: "id", label: "Span", mono: true, sortable: true, sortValue: (s) => s.id, render: (s) => s.id },
      {
        key: "endpoints",
        label: "Endpoints",
        mono: true,
        sortable: true,
        sortValue: (s) => `${s.fromNodeId} -> ${s.toNodeId}`,
        render: (s) => `${s.fromNodeId} → ${s.toNodeId}`,
      },
      {
        key: "lengthKm",
        label: "Length (km)",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (s) => s.lengthKm,
        render: (s) => s.lengthKm.toFixed(1),
      },
    ],
    [],
  );

  const channelColumns = useMemo<PanelDataGridColumn<OpticalChannel>[]>(
    () => [
      { key: "id", label: "Channel", mono: true, sortable: true, sortValue: (c) => c.id, render: (c) => c.id },
      {
        key: "centerFrequencyThz",
        label: "Freq (THz)",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (c) => c.centerFrequencyThz,
        render: (c) => c.centerFrequencyThz.toFixed(3),
      },
      {
        key: "modulation",
        label: "Modulation",
        sortable: true,
        sortValue: (c) => c.modulation,
        render: (c) => c.modulation,
      },
      {
        key: "requiredOsnrDb",
        label: "Req OSNR (dB)",
        align: "right",
        mono: true,
        sortable: true,
        sortValue: (c) => c.requiredOsnrDb,
        render: (c) => c.requiredOsnrDb.toFixed(1),
      },
    ],
    [],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={`${nodes.length} nodes · ${spans.length} fiber spans · ${channels.length} channels`}
        actions={
          (effectiveTab === "diagram" && host.exportFile) ||
          (mode === "artifact" && host.openInModelScriptEditor && code) ? (
            <>
              {effectiveTab === "diagram" && host.exportFile && (
                <PanelButton
                  onClick={() => host.exportFile?.("optical-network-grid.svg", svg, "image/svg+xml")}
                  disabled={!svg}
                >
                  Export SVG
                </PanelButton>
              )}
              {mode === "artifact" && host.openInModelScriptEditor && code && (
                <PanelButton
                  variant="primary"
                  onClick={() => host.openInModelScriptEditor?.(code, dialect || "optical", title)}
                >
                  Open in ModelScript Editor
                </PanelButton>
              )}
            </>
          ) : undefined
        }
      />
      {error && (
        <div role="alert" style={{ color: "var(--ms-status-fail-fg, #e11d48)", fontSize: 12, padding: 8 }}>
          Parse error: {error}
        </div>
      )}
      <PanelKpiStrip
        items={[
          { label: "Nodes", value: nodes.length },
          { label: "Spans", value: spans.length },
          { label: "Channels", value: channels.length },
        ]}
      />
      <PanelTabBar
        activeTab={effectiveTab}
        onSelect={(id) => setTab(id as OpticalTab)}
        tabs={
          isInspectorMode
            ? [
                { id: "nodes", label: `Nodes (${nodes.length})` },
                { id: "spans", label: `Spans (${spans.length})` },
                { id: "channels", label: `Channels (${channels.length})` },
              ]
            : [
                { id: "diagram", label: "Optical Network & Grid" },
                { id: "nodes", label: `Nodes (${nodes.length})` },
                { id: "spans", label: `Spans (${spans.length})` },
                { id: "channels", label: `Channels (${channels.length})` },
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
          emptyMessage={error ?? "No optical network nodes, fiber spans, or DWDM channels parsed."}
        />
      )}
      {effectiveTab === "nodes" && (
        <PanelDataGrid
          rows={nodes}
          columns={nodeColumns}
          rowKey={(n) => n.id}
          searchPlaceholder="Filter ROADM/optical nodes by ID or type…"
          emptyMessage="No ROADM/optical nodes parsed in this topology."
        />
      )}
      {effectiveTab === "spans" && (
        <PanelDataGrid
          rows={spans}
          columns={spanColumns}
          rowKey={(s) => s.id}
          searchPlaceholder="Filter optical fiber spans by ID or endpoints…"
          emptyMessage="No optical fiber spans parsed in this topology."
        />
      )}
      {effectiveTab === "channels" && (
        <PanelDataGrid
          rows={channels}
          columns={channelColumns}
          rowKey={(c) => c.id}
          searchPlaceholder="Filter DWDM optical channels by ID or modulation…"
          emptyMessage="No DWDM optical channels parsed in this topology."
        />
      )}
    </PanelShell>
  );
};

export default OpticalPanel;
