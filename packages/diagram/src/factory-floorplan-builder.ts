// SPDX-License-Identifier: AGPL-3.0-or-later

import { escapeXml } from "./utils/xml.js";

/**
 * @modelscript/diagram — 2D CAD Factory Floorplan & Station Utilization Gantt Builders.
 *
 * Renders scaled 2D CAD-like factory floorplans (building shell, docks, utilization-heatmap
 * stations, dashed URDF robot reach circles, WIP buffers, AGV aisle polylines) and
 * horizontal station utilization Gantt swimlanes for discrete-event factory twins.
 */

export interface FactoryFloorplanSvgInput {
  readonly factoryId: string;
  readonly shell: {
    readonly widthMm: number;
    readonly depthMm: number;
    readonly loadingDockMm: readonly [number, number, number];
    readonly shippingDockMm: readonly [number, number, number];
  };
  readonly stations: readonly {
    readonly instanceId: string;
    readonly label: string;
    readonly umpKind: string;
    readonly positionMm: readonly [number, number, number];
    readonly widthMm: number;
    readonly depthMm: number;
    readonly utilization?: number | undefined;
  }[];
  readonly robots?:
    | readonly {
        readonly robotId: string;
        readonly positionMm: readonly [number, number, number];
        readonly reachRadiusMm: number;
      }[]
    | undefined;
  readonly buffers?:
    | readonly {
        readonly bufferId: string;
        readonly positionMm: readonly [number, number, number];
        readonly widthMm: number;
        readonly depthMm: number;
      }[]
    | undefined;
  readonly agvPaths?:
    | readonly {
        readonly edgeId: string;
        readonly waypointsMm: readonly (readonly [number, number, number])[];
      }[]
    | undefined;
  readonly theme?: "light" | "dark" | undefined;
}

export interface UtilizationGanttEntry {
  readonly stationId: string;
  readonly segments: readonly {
    readonly startSec: number;
    readonly endSec: number;
    readonly state: "RUN" | "IDLE" | "SETUP" | "DOWN" | "BLOCKED";
  }[];
}

interface FloorplanPalette {
  bg: string;
  headerBg: string;
  shellBg: string;
  shellStroke: string;
  gridStroke: string;
  fg: string;
  muted: string;
  border: string;
  dockLoadingFill: string;
  dockLoadingStroke: string;
  dockShippingFill: string;
  dockShippingStroke: string;
  bufferFill: string;
  bufferStroke: string;
  robotFill: string;
  robotStroke: string;
  agvStroke: string;
  greenFill: string;
  greenStroke: string;
  amberFill: string;
  amberStroke: string;
  redFill: string;
  redStroke: string;
  neutralFill: string;
  neutralStroke: string;
}

function getFloorplanPalette(theme: "light" | "dark"): FloorplanPalette {
  if (theme === "light") {
    return {
      bg: "#ffffff",
      headerBg: "#f8fafc",
      shellBg: "#f8fafc",
      shellStroke: "#334155",
      gridStroke: "#e2e8f0",
      fg: "#0f172a",
      muted: "#475569",
      border: "#cbd5e1",
      dockLoadingFill: "#dbeafe",
      dockLoadingStroke: "#2563eb",
      dockShippingFill: "#ede9fe",
      dockShippingStroke: "#7c3aed",
      bufferFill: "#e2e8f0",
      bufferStroke: "#64748b",
      robotFill: "#0284c7",
      robotStroke: "#0284c7",
      agvStroke: "#0d9488",
      greenFill: "#dcfce7",
      greenStroke: "#16a34a",
      amberFill: "#fef3c7",
      amberStroke: "#d97706",
      redFill: "#fee2e2",
      redStroke: "#dc2626",
      neutralFill: "#f1f5f9",
      neutralStroke: "#64748b",
    };
  }
  return {
    bg: "#0f172a",
    headerBg: "#1e293b",
    shellBg: "#111c33",
    shellStroke: "#94a3b8",
    gridStroke: "#1e293b",
    fg: "#f8fafc",
    muted: "#94a3b8",
    border: "#334155",
    dockLoadingFill: "#1e3a8a",
    dockLoadingStroke: "#60a5fa",
    dockShippingFill: "#4c1d95",
    dockShippingStroke: "#a78bfa",
    bufferFill: "#1e293b",
    bufferStroke: "#64748b",
    robotFill: "#38bdf8",
    robotStroke: "#38bdf8",
    agvStroke: "#2dd4bf",
    greenFill: "#14532d",
    greenStroke: "#4ade80",
    amberFill: "#78350f",
    amberStroke: "#fbbf24",
    redFill: "#7f1d1d",
    redStroke: "#f87171",
    neutralFill: "#1e293b",
    neutralStroke: "#64748b",
  };
}

function truncateLabel(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, Math.max(1, maxChars - 1))}…` : text;
}

function normalizeUtilizationPct(utilization: number | undefined): number | undefined {
  if (utilization === undefined || !Number.isFinite(utilization)) return undefined;
  const nonNegative = Math.max(0, utilization);
  return nonNegative <= 1 ? nonNegative * 100 : Math.min(100, nonNegative);
}

function getUtilizationColors(
  pct: number | undefined,
  palette: FloorplanPalette,
): { fill: string; stroke: string; band: "green" | "amber" | "red" | "unknown" } {
  if (pct === undefined) {
    return { fill: palette.neutralFill, stroke: palette.neutralStroke, band: "unknown" };
  }
  if (pct < 65) {
    return { fill: palette.greenFill, stroke: palette.greenStroke, band: "green" };
  }
  if (pct <= 85) {
    return { fill: palette.amberFill, stroke: palette.amberStroke, band: "amber" };
  }
  return { fill: palette.redFill, stroke: palette.redStroke, band: "red" };
}

function renderCadGrid(
  originX: number,
  originY: number,
  planW: number,
  planH: number,
  shellWidthMm: number,
  shellDepthMm: number,
  scale: number,
  palette: FloorplanPalette,
): string {
  const parts: string[] = [];
  const targetSpacingMm = Math.max(shellWidthMm, shellDepthMm) / 10;
  const magnitude = Math.pow(10, Math.floor(Math.log10(Math.max(1, targetSpacingMm))));
  const gridStepMm = Math.max(500, Math.round(targetSpacingMm / magnitude) * magnitude);

  for (let xMm = gridStepMm; xMm < shellWidthMm; xMm += gridStepMm) {
    const x = originX + xMm * scale;
    parts.push(
      `<line x1="${x.toFixed(1)}" y1="${originY.toFixed(1)}" x2="${x.toFixed(1)}" y2="${(originY + planH).toFixed(1)}" stroke="${palette.gridStroke}" stroke-width="1"/>`,
    );
  }
  for (let yMm = gridStepMm; yMm < shellDepthMm; yMm += gridStepMm) {
    const y = originY + yMm * scale;
    parts.push(
      `<line x1="${originX.toFixed(1)}" y1="${y.toFixed(1)}" x2="${(originX + planW).toFixed(1)}" y2="${y.toFixed(1)}" stroke="${palette.gridStroke}" stroke-width="1"/>`,
    );
  }
  return parts.join("");
}

function renderDockMarker(
  kind: "loading" | "shipping",
  coordsMm: readonly [number, number, number],
  originX: number,
  originY: number,
  scale: number,
  palette: FloorplanPalette,
): string {
  const cx = originX + coordsMm[0] * scale;
  const cy = originY + coordsMm[1] * scale;
  const fill = kind === "loading" ? palette.dockLoadingFill : palette.dockShippingFill;
  const stroke = kind === "loading" ? palette.dockLoadingStroke : palette.dockShippingStroke;
  const title = kind === "loading" ? "LOADING DOCK" : "SHIPPING DOCK";
  const w = 96;
  const h = 24;

  return (
    `<g data-dock-kind="${kind}">` +
    `<rect x="${(cx - w * 0.5).toFixed(1)}" y="${(cy - h * 0.5).toFixed(1)}" width="${w}" height="${h}" rx="4" fill="${fill}" stroke="${stroke}" stroke-width="1.5"/>` +
    `<text x="${cx.toFixed(1)}" y="${(cy + 3.5).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" font-weight="700" fill="${stroke}">${title}</text>` +
    `</g>`
  );
}

/**
 * Generates a scaled 2D CAD-like SVG factory floorplan showing building shell,
 * loading/shipping docks, utilization-heatmap-colored stations, dashed URDF robot
 * reach circles, WIP buffers, orthogonal AGV aisle polylines, and a utilization legend.
 */
export function buildFactoryFloorplanSvg(input: FactoryFloorplanSvgInput): string {
  const theme = input.theme === "light" ? "light" : "dark";
  const palette = getFloorplanPalette(theme);

  const HEADER_H = 58;
  const PADDING_X = 56;
  const PADDING_TOP = 34;
  const PADDING_BOTTOM = 30;
  const LEGEND_H = 44;

  const shellW = Math.max(1, input.shell.widthMm);
  const shellD = Math.max(1, input.shell.depthMm);
  const maxDrawW = 900;
  const maxDrawH = 480;
  const scale = Math.min(maxDrawW / shellW, maxDrawH / shellD);
  const planW = shellW * scale;
  const planH = shellD * scale;

  const viewW = Math.max(760, Math.round(planW + PADDING_X * 2));
  const originX = (viewW - planW) * 0.5;
  const originY = HEADER_H + PADDING_TOP;
  const viewH = Math.round(originY + planH + PADDING_BOTTOM + LEGEND_H);

  const defs =
    `<defs>` +
    `<marker id="fp-agv-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">` +
    `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.agvStroke}"/>` +
    `</marker>` +
    `</defs>`;

  const header =
    `<rect x="0" y="0" width="${viewW}" height="${HEADER_H}" fill="${palette.headerBg}"/>` +
    `<line x1="0" y1="${HEADER_H}" x2="${viewW}" y2="${HEADER_H}" stroke="${palette.border}" stroke-width="1"/>` +
    `<text x="32" y="25" font-family="system-ui, -apple-system, sans-serif" font-size="15" font-weight="700" fill="${palette.fg}">Factory Floorplan — ${escapeXml(input.factoryId)}</text>` +
    `<text x="32" y="43" font-family="ui-monospace, SFMono-Regular, monospace" font-size="11" fill="${palette.muted}">Shell: ${(shellW / 1000).toFixed(1)}m × ${(shellD / 1000).toFixed(1)}m (${Math.round(shellW)} × ${Math.round(shellD)} mm) · Stations: ${input.stations.length}</text>`;

  const gridSvg = renderCadGrid(originX, originY, planW, planH, shellW, shellD, scale, palette);
  const shellSvg =
    `<g data-layer="shell">` +
    `<rect x="${originX.toFixed(1)}" y="${originY.toFixed(1)}" width="${planW.toFixed(1)}" height="${planH.toFixed(1)}" fill="${palette.shellBg}" stroke="${palette.shellStroke}" stroke-width="2.5"/>` +
    gridSvg +
    `<text x="${(originX + planW * 0.5).toFixed(1)}" y="${(originY - 10).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10" fill="${palette.muted}">${Math.round(shellW)} mm</text>` +
    `<text x="${(originX - 12).toFixed(1)}" y="${(originY + planH * 0.5).toFixed(1)}" text-anchor="middle" transform="rotate(-90 ${(originX - 12).toFixed(1)} ${(originY + planH * 0.5).toFixed(1)})" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10" fill="${palette.muted}">${Math.round(shellD)} mm</text>` +
    `</g>`;

  const agvSvg = (input.agvPaths ?? [])
    .filter((p) => p.waypointsMm.length >= 2)
    .map((path) => {
      const pts = path.waypointsMm
        .map((wp) => `${(originX + wp[0] * scale).toFixed(1)},${(originY + wp[1] * scale).toFixed(1)}`)
        .join(" ");
      return `<polyline data-agv-edge-id="${escapeXml(path.edgeId)}" points="${pts}" fill="none" stroke="${palette.agvStroke}" stroke-width="2.2" stroke-dasharray="8 4" stroke-linejoin="round" marker-end="url(#fp-agv-arrow)"/>`;
    })
    .join("");

  const buffersSvg = (input.buffers ?? [])
    .map((buf) => {
      const w = Math.max(18, buf.widthMm * scale);
      const h = Math.max(14, buf.depthMm * scale);
      const x = originX + buf.positionMm[0] * scale - w * 0.5;
      const y = originY + buf.positionMm[1] * scale - h * 0.5;
      return (
        `<g data-buffer-id="${escapeXml(buf.bufferId)}">` +
        `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="3" fill="${palette.bufferFill}" stroke="${palette.bufferStroke}" stroke-width="1.2" stroke-dasharray="4 2"/>` +
        `<text x="${(x + w * 0.5).toFixed(1)}" y="${(y + h * 0.5 + 3).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9" fill="${palette.muted}">${escapeXml(truncateLabel(buf.bufferId, 14))}</text>` +
        `</g>`
      );
    })
    .join("");

  const robotsSvg = (input.robots ?? [])
    .map((robot) => {
      const cx = originX + robot.positionMm[0] * scale;
      const cy = originY + robot.positionMm[1] * scale;
      const r = Math.max(8, robot.reachRadiusMm * scale);
      return (
        `<g data-robot-id="${escapeXml(robot.robotId)}">` +
        `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${palette.robotFill}" fill-opacity="0.08" stroke="${palette.robotStroke}" stroke-width="1.5" stroke-dasharray="6 4"/>` +
        `<circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="4.5" fill="${palette.robotStroke}"/>` +
        `<text x="${cx.toFixed(1)}" y="${(cy - 8).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9" font-weight="600" fill="${palette.robotStroke}">${escapeXml(truncateLabel(robot.robotId, 16))}</text>` +
        `</g>`
      );
    })
    .join("");

  const stationsSvg = input.stations
    .map((station) => {
      const w = Math.max(44, station.widthMm * scale);
      const h = Math.max(30, station.depthMm * scale);
      const x = originX + station.positionMm[0] * scale - w * 0.5;
      const y = originY + station.positionMm[1] * scale - h * 0.5;
      const cx = x + w * 0.5;
      const cy = y + h * 0.5;
      const pct = normalizeUtilizationPct(station.utilization);
      const colors = getUtilizationColors(pct, palette);
      const utilText = pct !== undefined ? `${pct.toFixed(0)}%` : "N/A";
      const labelText = truncateLabel(station.label, Math.max(8, Math.floor(w / 6.5)));
      const umpText = truncateLabel(station.umpKind, Math.max(8, Math.floor(w / 6)));

      return (
        `<g data-station-id="${escapeXml(station.instanceId)}" data-utilization-band="${colors.band}">` +
        `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="5" fill="${colors.fill}" stroke="${colors.stroke}" stroke-width="2"/>` +
        `<text x="${cx.toFixed(1)}" y="${(cy - 4).toFixed(1)}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="11" font-weight="700" fill="${palette.fg}">${escapeXml(labelText)}</text>` +
        `<text x="${cx.toFixed(1)}" y="${(cy + 10).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" font-weight="600" fill="${colors.stroke}">${escapeXml(umpText)} · ${utilText}</text>` +
        `</g>`
      );
    })
    .join("");

  const docksSvg =
    renderDockMarker("loading", input.shell.loadingDockMm, originX, originY, scale, palette) +
    renderDockMarker("shipping", input.shell.shippingDockMm, originX, originY, scale, palette);

  const legendY = viewH - LEGEND_H;
  const legendItems: readonly { label: string; fill: string; stroke: string; dashed?: boolean }[] = [
    { label: "< 65% Util", fill: palette.greenFill, stroke: palette.greenStroke },
    { label: "65–85% Util", fill: palette.amberFill, stroke: palette.amberStroke },
    { label: "> 85% Util", fill: palette.redFill, stroke: palette.redStroke },
    { label: "URDF Reach", fill: "none", stroke: palette.robotStroke, dashed: true },
    { label: "WIP Buffer", fill: palette.bufferFill, stroke: palette.bufferStroke, dashed: true },
    { label: "AGV Aisle", fill: "none", stroke: palette.agvStroke, dashed: true },
  ];

  let cursorX = 32;
  const legendParts: string[] = [
    `<rect x="0" y="${legendY}" width="${viewW}" height="${LEGEND_H}" fill="${palette.headerBg}"/>`,
    `<line x1="0" y1="${legendY}" x2="${viewW}" y2="${legendY}" stroke="${palette.border}" stroke-width="1"/>`,
  ];
  for (const item of legendItems) {
    const dash = item.dashed ? ' stroke-dasharray="4 2"' : "";
    legendParts.push(
      `<rect x="${cursorX}" y="${legendY + 15}" width="14" height="14" rx="3" fill="${item.fill}" stroke="${item.stroke}" stroke-width="1.5"${dash}/>` +
        `<text x="${cursorX + 20}" y="${legendY + 26}" font-family="system-ui, -apple-system, sans-serif" font-size="11" fill="${palette.muted}">${escapeXml(item.label)}</text>`,
    );
    cursorX += Math.max(96, item.label.length * 6.5 + 38);
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${viewW} ${viewH}" width="${viewW}" height="${viewH}">` +
    defs +
    `<rect x="0" y="0" width="${viewW}" height="${viewH}" fill="${palette.bg}"/>` +
    header +
    shellSvg +
    agvSvg +
    buffersSvg +
    robotsSvg +
    stationsSvg +
    docksSvg +
    legendParts.join("") +
    `</svg>`
  );
}

type GanttState = "RUN" | "IDLE" | "SETUP" | "DOWN" | "BLOCKED";

interface GanttPalette {
  bg: string;
  headerBg: string;
  laneAltBg: string;
  fg: string;
  muted: string;
  border: string;
  gridStroke: string;
  states: Record<GanttState, string>;
}

function getGanttPalette(theme: "light" | "dark"): GanttPalette {
  if (theme === "light") {
    return {
      bg: "#ffffff",
      headerBg: "#f8fafc",
      laneAltBg: "#f8fafc",
      fg: "#0f172a",
      muted: "#475569",
      border: "#cbd5e1",
      gridStroke: "#e2e8f0",
      states: {
        RUN: "#16a34a",
        IDLE: "#94a3b8",
        SETUP: "#d97706",
        DOWN: "#dc2626",
        BLOCKED: "#9333ea",
      },
    };
  }
  return {
    bg: "#0f172a",
    headerBg: "#1e293b",
    laneAltBg: "#131f35",
    fg: "#f8fafc",
    muted: "#94a3b8",
    border: "#334155",
    gridStroke: "#1e293b",
    states: {
      RUN: "#22c55e",
      IDLE: "#64748b",
      SETUP: "#f59e0b",
      DOWN: "#ef4444",
      BLOCKED: "#a855f7",
    },
  };
}

/**
 * Generates an SVG horizontal swimlane utilization Gantt chart for factory stations
 * with color-coded RUN, IDLE, SETUP, DOWN, and BLOCKED state bars and legend.
 */
export function buildUtilizationGanttSvg(input: {
  horizonSec: number;
  stations: readonly UtilizationGanttEntry[];
  theme?: "light" | "dark" | undefined;
}): string {
  const theme = input.theme === "light" ? "light" : "dark";
  const palette = getGanttPalette(theme);

  const VIEW_W = 960;
  const HEADER_H = 54;
  const AXIS_H = 28;
  const LABEL_COL_W = 190;
  const RIGHT_PAD = 32;
  const TIMELINE_W = VIEW_W - LABEL_COL_W - RIGHT_PAD;
  const ROW_H = 38;
  const BAR_H = 22;
  const LEGEND_H = 44;

  const laneCount = Math.max(1, input.stations.length);
  const bodyH = laneCount * ROW_H;
  const viewH = HEADER_H + AXIS_H + bodyH + LEGEND_H;
  const safeHorizon = Math.max(1e-6, input.horizonSec);

  const header =
    `<rect x="0" y="0" width="${VIEW_W}" height="${HEADER_H}" fill="${palette.headerBg}"/>` +
    `<line x1="0" y1="${HEADER_H}" x2="${VIEW_W}" y2="${HEADER_H}" stroke="${palette.border}" stroke-width="1"/>` +
    `<text x="24" y="24" font-family="system-ui, -apple-system, sans-serif" font-size="14" font-weight="700" fill="${palette.fg}">Station Utilization Gantt</text>` +
    `<text x="24" y="42" font-family="ui-monospace, SFMono-Regular, monospace" font-size="11" fill="${palette.muted}">Horizon: ${input.horizonSec.toFixed(0)} s · Stations: ${input.stations.length}</text>`;

  const tickCount = 5;
  const axisParts: string[] = [];
  for (let i = 0; i < tickCount; i += 1) {
    const frac = i / (tickCount - 1);
    const x = LABEL_COL_W + frac * TIMELINE_W;
    const tSec = frac * input.horizonSec;
    const anchor = i === 0 ? "start" : i === tickCount - 1 ? "end" : "middle";
    axisParts.push(
      `<line x1="${x.toFixed(1)}" y1="${HEADER_H + AXIS_H}" x2="${x.toFixed(1)}" y2="${HEADER_H + AXIS_H + bodyH}" stroke="${palette.gridStroke}" stroke-width="1"/>` +
        `<text x="${x.toFixed(1)}" y="${HEADER_H + 19}" text-anchor="${anchor}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10" fill="${palette.muted}">${tSec.toFixed(0)}s</text>`,
    );
  }

  let lanesSvg = "";
  if (input.stations.length === 0) {
    lanesSvg = `<text x="${(VIEW_W * 0.5).toFixed(1)}" y="${(HEADER_H + AXIS_H + ROW_H * 0.5 + 4).toFixed(1)}" text-anchor="middle" font-family="system-ui, -apple-system, sans-serif" font-size="12" fill="${palette.muted}">No station timeline data</text>`;
  } else {
    lanesSvg = input.stations
      .map((entry, idx) => {
        const laneY = HEADER_H + AXIS_H + idx * ROW_H;
        const barY = laneY + (ROW_H - BAR_H) * 0.5;
        const rowBg =
          idx % 2 === 1
            ? `<rect x="0" y="${laneY}" width="${VIEW_W}" height="${ROW_H}" fill="${palette.laneAltBg}"/>`
            : "";

        const bars = entry.segments
          .map((seg) => {
            const start = Math.max(0, Math.min(safeHorizon, seg.startSec));
            const end = Math.max(0, Math.min(safeHorizon, seg.endSec));
            if (end <= start) return "";
            const x = LABEL_COL_W + (start / safeHorizon) * TIMELINE_W;
            const w = Math.max(1.5, ((end - start) / safeHorizon) * TIMELINE_W);
            const color = palette.states[seg.state];
            return (
              `<rect x="${x.toFixed(1)}" y="${barY.toFixed(1)}" width="${w.toFixed(1)}" height="${BAR_H}" rx="3" fill="${color}" data-state="${seg.state}">` +
              `<title>${escapeXml(entry.stationId)}: ${seg.state} (${seg.startSec.toFixed(1)}s–${seg.endSec.toFixed(1)}s)</title>` +
              `</rect>`
            );
          })
          .join("");

        return (
          `<g data-station-id="${escapeXml(entry.stationId)}">` +
          rowBg +
          `<line x1="0" y1="${laneY + ROW_H}" x2="${VIEW_W}" y2="${laneY + ROW_H}" stroke="${palette.gridStroke}" stroke-width="1"/>` +
          `<text x="24" y="${(laneY + ROW_H * 0.5 + 4).toFixed(1)}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="11.5" font-weight="600" fill="${palette.fg}">${escapeXml(truncateLabel(entry.stationId, 22))}</text>` +
          bars +
          `</g>`
        );
      })
      .join("");
  }

  const legendY = viewH - LEGEND_H;
  const statesOrder: readonly GanttState[] = ["RUN", "IDLE", "SETUP", "DOWN", "BLOCKED"];
  const legendParts: string[] = [
    `<rect x="0" y="${legendY}" width="${VIEW_W}" height="${LEGEND_H}" fill="${palette.headerBg}"/>`,
    `<line x1="0" y1="${legendY}" x2="${VIEW_W}" y2="${legendY}" stroke="${palette.border}" stroke-width="1"/>`,
  ];
  let lx = 24;
  for (const state of statesOrder) {
    const color = palette.states[state];
    legendParts.push(
      `<rect x="${lx}" y="${legendY + 15}" width="14" height="14" rx="3" fill="${color}"/>` +
        `<text x="${lx + 20}" y="${legendY + 26}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="11" font-weight="600" fill="${palette.fg}">${state}</text>`,
    );
    lx += 108;
  }

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${VIEW_W} ${viewH}" width="${VIEW_W}" height="${viewH}">` +
    `<rect x="0" y="0" width="${VIEW_W}" height="${viewH}" fill="${palette.bg}"/>` +
    header +
    axisParts.join("") +
    lanesSvg +
    `<line x1="${LABEL_COL_W}" y1="${HEADER_H + AXIS_H}" x2="${LABEL_COL_W}" y2="${HEADER_H + AXIS_H + bodyH}" stroke="${palette.border}" stroke-width="1"/>` +
    legendParts.join("") +
    `</svg>`
  );
}
