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
import { parseCfdConfig } from "../dialects/index.js";
import type { CfdMarker, CfdModelData } from "../types.js";

type CfdTabId = "overview" | "diagram" | "parameters" | "markers";

interface CfdDirectiveRow {
  key: string;
  value: string;
  line: number | undefined;
}

interface CfdFlowSummary {
  dialect: "openfoam" | "su2";
  solver: string;
  turbulenceModel: string;
  mach: number | undefined;
  reynolds: number | undefined;
  aoa: number | undefined;
  density: number | undefined;
  viscosity: number | undefined;
  freestreamVelocity: number | undefined;
  inletVelocity: [number, number, number] | undefined;
  dimensions: string | undefined;
  internalField: string | undefined;
  foamObject: string | undefined;
  meshFilename: string | undefined;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function truncateText(value: string, maxLen: number): string {
  return value.length > maxLen ? `${value.slice(0, maxLen - 1)}…` : value;
}

function detectCfdDialect(code: string, dialect?: string, documentUri?: string): "openfoam" | "su2" {
  // Explicit OpenFOAM dictionary markers
  if (
    /\bFoamFile\b/.test(code) ||
    /\bboundaryField\b\s*\{/.test(code) ||
    /\binternalField\b/.test(code) ||
    /\bdimensions\b\s*\[/.test(code)
  ) {
    return "openfoam";
  }

  // Explicit SU2 KEY = VALUE directives
  if (/^\s*[A-Za-z][A-Za-z0-9_]*\s*=[^=]/m.test(code) && !/\{[\s\S]*\}/.test(code)) {
    return "su2";
  }

  // Headerless OpenFOAM semicolon-terminated dictionary entries
  if (/^\s*[A-Za-z_][A-Za-z0-9_]*\s+[^=;{}\n]+;\s*$/m.test(code)) {
    return "openfoam";
  }

  const hint = `${dialect ?? ""} ${documentUri ?? ""}`.toLowerCase();
  if (
    hint.includes("openfoam") ||
    hint.includes(".foam") ||
    hint.includes("controldict") ||
    hint.includes("fvschemes") ||
    hint.includes("fvsolution")
  ) {
    return "openfoam";
  }
  return "su2";
}

function parseFoamNumeric(raw: string | undefined): number | undefined {
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/;$/, "")
    .trim();
  if (!cleaned) return undefined;
  const tokens = cleaned.split(/\s+/);
  const last = Number(tokens[tokens.length - 1]);
  return Number.isFinite(last) ? last : undefined;
}

function extractFlowSummary(model: CfdModelData): CfdFlowSummary {
  const isFoam = model.dialect === "openfoam";
  const d = model.directives;

  const solver =
    d.get("SOLVER") ??
    d.get("application") ??
    model.mathProblem ??
    d.get("solver") ??
    d.get("FoamFile.object") ??
    "N/A";

  const turbulenceModel =
    d.get("KIND_TURB_MODEL") ??
    d.get("RAS.RASModel") ??
    d.get("RASModel") ??
    d.get("LES.LESModel") ??
    d.get("LESModel") ??
    d.get("simulationType") ??
    d.get("turbulence") ??
    "N/A";

  const density = model.density ?? parseFoamNumeric(d.get("rho") ?? d.get("transportProperties.rho"));
  const viscosity =
    model.viscosity ??
    parseFoamNumeric(d.get("nu") ?? d.get("mu") ?? d.get("transportProperties.nu") ?? d.get("transportProperties.mu"));

  let inletVelocity = model.inletVelocity;
  let freestreamVelocity = model.freestreamVelocity;
  const internalField = d.get("internalField");
  if (freestreamVelocity === undefined && internalField) {
    const vecMatch = /uniform\s*\(\s*([0-9.eE+-]+)\s+([0-9.eE+-]+)(?:\s+([0-9.eE+-]+))?\s*\)/i.exec(internalField);
    if (vecMatch) {
      const vx = parseFloat(vecMatch[1]!);
      const vy = parseFloat(vecMatch[2]!);
      const vz = vecMatch[3] !== undefined ? parseFloat(vecMatch[3]!) : 0;
      if (Number.isFinite(vx) && Number.isFinite(vy) && Number.isFinite(vz)) {
        inletVelocity = [vx, vy, vz];
        freestreamVelocity = Math.hypot(vx, vy, vz);
      }
    }
  }

  return {
    dialect: isFoam ? "openfoam" : "su2",
    solver,
    turbulenceModel,
    mach: model.machNumber,
    reynolds: model.reynoldsNumber,
    aoa: model.aoa,
    density,
    viscosity,
    freestreamVelocity,
    inletVelocity,
    dimensions: d.get("dimensions"),
    internalField,
    foamObject: d.get("FoamFile.object"),
    meshFilename: model.meshFilename,
  };
}

function classifyMachRegime(summary: CfdFlowSummary): string {
  if (summary.mach !== undefined && Number.isFinite(summary.mach)) {
    if (summary.mach < 0.3) return `Incompressible (M = ${summary.mach})`;
    if (summary.mach < 0.8) return `Subsonic (M = ${summary.mach})`;
    if (summary.mach < 1.2) return `Transonic (M = ${summary.mach})`;
    if (summary.mach < 5.0) return `Supersonic (M = ${summary.mach})`;
    return `Hypersonic (M = ${summary.mach})`;
  }
  if (summary.freestreamVelocity !== undefined && Number.isFinite(summary.freestreamVelocity)) {
    return `|U| = ${summary.freestreamVelocity.toFixed(2)} m/s`;
  }
  return summary.dialect === "openfoam" ? "OpenFOAM Field Domain" : "SU2 Fluid Domain";
}

function markerPalette(type: string, isDark: boolean): { stroke: string; fill: string } {
  const t = type.toUpperCase();
  if (t.includes("INLET")) {
    return { stroke: isDark ? "#38bdf8" : "#0284c7", fill: isDark ? "rgba(56,189,248,0.14)" : "rgba(2,132,199,0.10)" };
  }
  if (t.includes("OUTLET")) {
    return { stroke: isDark ? "#fb923c" : "#ea580c", fill: isDark ? "rgba(251,146,60,0.14)" : "rgba(234,88,12,0.10)" };
  }
  if (t.includes("FARFIELD")) {
    return { stroke: isDark ? "#34d399" : "#059669", fill: isDark ? "rgba(52,211,153,0.14)" : "rgba(5,150,105,0.10)" };
  }
  if (t.includes("WALL") || t.includes("EULER") || t.includes("HEATFLUX") || t.includes("ISOTHERMAL")) {
    return {
      stroke: isDark ? "#a78bfa" : "#7c3aed",
      fill: isDark ? "rgba(167,139,250,0.14)" : "rgba(124,58,237,0.10)",
    };
  }
  return { stroke: isDark ? "#94a3b8" : "#64748b", fill: isDark ? "rgba(148,163,184,0.14)" : "rgba(100,116,139,0.10)" };
}

function resolveMarkerLine(model: CfdModelData, markerName: string): number | undefined {
  return (
    model.directiveLines?.get(markerName) ??
    model.directiveLines?.get(markerName.toUpperCase()) ??
    model.directiveLines?.get(`boundaryField.${markerName}.type`)
  );
}

function renderCfdFlowDiagramSvg(
  model: CfdModelData,
  summary: CfdFlowSummary,
  markers: CfdMarker[],
  colorMode: "dark" | "light",
): string {
  const isDark = colorMode === "dark";
  const width = 760;
  const height = 440;

  const bg = isDark ? "#0b1120" : "#f8fafc";
  const cardBg = isDark ? "#111827" : "#ffffff";
  const domainBg = isDark ? "#0f172a" : "#f1f5f9";
  const border = isDark ? "#1e293b" : "#cbd5e1";
  const textPrimary = isDark ? "#f1f5f9" : "#0f172a";
  const textSecondary = isDark ? "#94a3b8" : "#475569";
  const accent = isDark ? "#38bdf8" : "#0284c7";
  const dialectBg = isDark ? "rgba(56,189,248,0.18)" : "rgba(2,132,199,0.12)";

  const leftMarkers: CfdMarker[] = [];
  const rightMarkers: CfdMarker[] = [];
  const bottomMarkers: CfdMarker[] = [];

  for (const mk of markers) {
    const t = mk.type.toUpperCase();
    if (t.includes("INLET") || t.includes("FARFIELD")) {
      leftMarkers.push(mk);
    } else if (t.includes("OUTLET")) {
      rightMarkers.push(mk);
    } else {
      bottomMarkers.push(mk);
    }
  }

  const regimeText = classifyMachRegime(summary);
  const reText = summary.reynolds !== undefined ? summary.reynolds.toExponential(2) : "—";
  const machText = summary.mach !== undefined ? String(summary.mach) : "—";
  const aoaDeg =
    summary.aoa !== undefined && Number.isFinite(summary.aoa) ? Math.max(-22, Math.min(22, summary.aoa)) : 0;
  const aoaDy = Math.tan((aoaDeg * Math.PI) / 180) * 140;

  const domainX = 194;
  const domainY = 92;
  const domainW = 372;
  const domainH = 236;

  // Streamlines across domain
  const streamlines: string[] = [];
  const streamYs = [132, 170, 210, 250, 288];
  for (const sy of streamYs) {
    const yStart = Math.max(domainY + 14, Math.min(domainY + domainH - 14, sy + aoaDy * 0.35));
    const yEnd = Math.max(domainY + 14, Math.min(domainY + domainH - 14, sy - aoaDy * 0.35));
    const midX = domainX + domainW / 2;
    const midY = (yStart + yEnd) / 2 - (sy === 210 ? 0 : (sy - 210) * 0.08);
    streamlines.push(
      `<path d="M ${domainX + 18} ${yStart.toFixed(1)} Q ${midX} ${midY.toFixed(1)} ${domainX + domainW - 22} ${yEnd.toFixed(1)}" fill="none" stroke="${accent}" stroke-opacity="0.45" stroke-width="1.6" stroke-dasharray="6 4"/>`,
    );
    streamlines.push(
      `<polygon points="${domainX + domainW - 16},${yEnd.toFixed(1)} ${domainX + domainW - 25},${(yEnd - 4).toFixed(1)} ${domainX + domainW - 25},${(yEnd + 4).toFixed(1)}" fill="${accent}" fill-opacity="0.65"/>`,
    );
  }

  const renderSideMarker = (mk: CfdMarker, x: number, y: number, w: number, h: number, side: "left" | "right") => {
    const pal = markerPalette(mk.type, isDark);
    const line = resolveMarkerLine(model, mk.name);
    const lineAttr = line ? ` data-line="${line}"` : "";
    const optStr = mk.options.length > 0 ? truncateText(mk.options.join(", "), 20) : "—";
    const arrow =
      side === "left"
        ? `<line x1="${x + w}" y1="${y + h / 2}" x2="${domainX - 4}" y2="${y + h / 2}" stroke="${pal.stroke}" stroke-width="1.8"/><polygon points="${domainX},${y + h / 2} ${domainX - 7},${y + h / 2 - 4} ${domainX - 7},${y + h / 2 + 4}" fill="${pal.stroke}"/>`
        : `<line x1="${domainX + domainW}" y1="${y + h / 2}" x2="${x - 4}" y2="${y + h / 2}" stroke="${pal.stroke}" stroke-width="1.8"/><polygon points="${x},${y + h / 2} ${x - 7},${y + h / 2 - 4} ${x - 7},${y + h / 2 + 4}" fill="${pal.stroke}"/>`;

    return `<g data-entity-id="${escapeXml(mk.name)}"${lineAttr} style="cursor:${line ? "pointer" : "default"}">
      <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" fill="${pal.fill}" stroke="${pal.stroke}" stroke-width="1.3"/>
      <text x="${x + 10}" y="${y + 18}" font-size="11" font-weight="700" fill="${textPrimary}">${escapeXml(truncateText(mk.name, 19))}</text>
      <text x="${x + 10}" y="${y + 33}" font-size="10" font-weight="600" fill="${pal.stroke}">${escapeXml(truncateText(mk.type, 20))}</text>
      <text x="${x + 10}" y="${y + 46}" font-size="9.5" fill="${textSecondary}">${escapeXml(optStr)}</text>
      ${arrow}
    </g>`;
  };

  const maxSideCards = 4;
  const leftNodes = leftMarkers
    .slice(0, maxSideCards)
    .map((mk, idx) => renderSideMarker(mk, 14, domainY + idx * 60, 158, 54, "left"));
  if (leftMarkers.length > maxSideCards) {
    leftNodes.push(
      `<text x="18" y="${domainY + maxSideCards * 60 + 10}" font-size="10" fill="${textSecondary}">+${leftMarkers.length - maxSideCards} more inlet/farfield</text>`,
    );
  }

  const rightNodes = rightMarkers
    .slice(0, maxSideCards)
    .map((mk, idx) => renderSideMarker(mk, width - 172, domainY + idx * 60, 158, 54, "right"));
  if (rightMarkers.length > maxSideCards) {
    rightNodes.push(
      `<text x="${width - 168}" y="${domainY + maxSideCards * 60 + 10}" font-size="10" fill="${textSecondary}">+${rightMarkers.length - maxSideCards} more outlet</text>`,
    );
  }

  // Bottom strip for wall / symmetry / generic patches
  const maxBottom = 4;
  const shownBottom = bottomMarkers.slice(0, maxBottom);
  const bottomCardW =
    shownBottom.length > 0 ? Math.min(176, (width - 28 - (shownBottom.length - 1) * 10) / shownBottom.length) : 176;
  const bottomNodes = shownBottom.map((mk, idx) => {
    const bx = 14 + idx * (bottomCardW + 10);
    const by = 352;
    const pal = markerPalette(mk.type, isDark);
    const line = resolveMarkerLine(model, mk.name);
    const lineAttr = line ? ` data-line="${line}"` : "";
    const optStr = mk.options.length > 0 ? truncateText(mk.options.join(", "), 22) : "—";
    return `<g data-entity-id="${escapeXml(mk.name)}"${lineAttr} style="cursor:${line ? "pointer" : "default"}">
      <rect x="${bx}" y="${by}" width="${bottomCardW}" height="52" rx="6" fill="${pal.fill}" stroke="${pal.stroke}" stroke-width="1.2"/>
      <text x="${bx + 10}" y="${by + 17}" font-size="11" font-weight="700" fill="${textPrimary}">${escapeXml(truncateText(mk.name, 20))}</text>
      <text x="${bx + 10}" y="${by + 31}" font-size="10" font-weight="600" fill="${pal.stroke}">${escapeXml(truncateText(mk.type, 20))}</text>
      <text x="${bx + 10}" y="${by + 44}" font-size="9.5" fill="${textSecondary}">${escapeXml(optStr)}</text>
    </g>`;
  });
  if (bottomMarkers.length > maxBottom) {
    bottomNodes.push(
      `<text x="14" y="420" font-size="10" fill="${textSecondary}">+${bottomMarkers.length - maxBottom} additional wall/symmetry patches</text>`,
    );
  } else if (markers.length === 0) {
    bottomNodes.push(
      `<text x="${width / 2}" y="382" text-anchor="middle" font-size="11" fill="${textSecondary}">No boundary patches parsed in this file (${model.directives.size} directives loaded)</text>`,
    );
  }

  const velText = summary.inletVelocity
    ? `U = (${summary.inletVelocity.map((v) => Number(v.toPrecision(3))).join(", ")}) m/s`
    : summary.freestreamVelocity !== undefined
      ? `|U| = ${summary.freestreamVelocity.toPrecision(4)} m/s`
      : summary.internalField
        ? `internalField: ${truncateText(summary.internalField, 28)}`
        : "";

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="100%" font-family="ui-monospace, SFMono-Regular, Menlo, monospace">
  <rect width="${width}" height="${height}" fill="${bg}" rx="8"/>
  <rect x="14" y="12" width="${width - 28}" height="58" rx="7" fill="${cardBg}" stroke="${border}" stroke-width="1"/>
  <rect x="24" y="24" width="84" height="22" rx="11" fill="${dialectBg}" stroke="${accent}" stroke-width="1"/>
  <text x="66" y="39" text-anchor="middle" font-size="10.5" font-weight="700" fill="${accent}">${summary.dialect === "openfoam" ? "OPENFOAM" : "SU2"}</text>
  <text x="120" y="33" font-size="12" font-weight="700" fill="${textPrimary}">Solver: ${escapeXml(truncateText(summary.solver, 22))}</text>
  <text x="120" y="51" font-size="10.5" fill="${textSecondary}">Turb: ${escapeXml(truncateText(summary.turbulenceModel, 24))}</text>
  <text x="410" y="33" font-size="11" font-weight="600" fill="${textPrimary}">Mach: ${escapeXml(machText)}   Re: ${escapeXml(reText)}</text>
  <text x="410" y="51" font-size="10.5" fill="${textSecondary}">${escapeXml(velText || `Directives: ${model.directives.size} · Patches: ${markers.length}`)}</text>

  <rect x="${domainX}" y="${domainY}" width="${domainW}" height="${domainH}" rx="10" fill="${domainBg}" stroke="${border}" stroke-width="1.5" stroke-dasharray="5 4"/>
  ${streamlines.join("\n  ")}
  <rect x="${domainX + 66}" y="${domainY + domainH / 2 - 22}" width="${domainW - 132}" height="44" rx="6" fill="${cardBg}" fill-opacity="0.92" stroke="${border}" stroke-width="1"/>
  <text x="${domainX + domainW / 2}" y="${domainY + domainH / 2 - 2}" text-anchor="middle" font-size="11.5" font-weight="700" fill="${textPrimary}">${escapeXml(regimeText)}</text>
  <text x="${domainX + domainW / 2}" y="${domainY + domainH / 2 + 14}" text-anchor="middle" font-size="10" fill="${textSecondary}">${summary.aoa !== undefined ? `AoA: ${summary.aoa}°` : summary.dimensions ? `dim: ${escapeXml(truncateText(summary.dimensions, 22))}` : `${markers.length} Boundary Patches`}</text>

  ${leftNodes.join("\n  ")}
  ${rightNodes.join("\n  ")}
  ${bottomNodes.join("\n  ")}

  <g font-size="10" fill="${textSecondary}">
    <circle cx="24" cy="426" r="4" fill="${isDark ? "#38bdf8" : "#0284c7"}"/><text x="33" y="430">Inlet</text>
    <circle cx="88" cy="426" r="4" fill="${isDark ? "#fb923c" : "#ea580c"}"/><text x="97" y="430">Outlet</text>
    <circle cx="158" cy="426" r="4" fill="${isDark ? "#a78bfa" : "#7c3aed"}"/><text x="167" y="430">Wall / Thermal</text>
    <circle cx="272" cy="426" r="4" fill="${isDark ? "#34d399" : "#059669"}"/><text x="281" y="430">Farfield</text>
    <circle cx="352" cy="426" r="4" fill="${isDark ? "#94a3b8" : "#64748b"}"/><text x="361" y="430">Symmetry / Patch</text>
  </g>
</svg>`;
}

export const CfdPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  documentUri,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<CfdTabId>("overview");

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        model: null as CfdModelData | null,
        summary: null as CfdFlowSummary | null,
        error: undefined as string | undefined,
      };
    }
    try {
      const detectedDialect = detectCfdDialect(code, dialect, documentUri);
      const model = parseCfdConfig(code, detectedDialect);
      const summary = extractFlowSummary(model);
      return { model, summary, error: undefined };
    } catch (err) {
      return {
        model: null,
        summary: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [code, dialect, documentUri]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.model?.directives?.get("SOLVER") ||
    computed.model?.mathProblem ||
    computed.model?.directives?.get("FoamFile.object") ||
    (computed.model?.dialect === "openfoam" ? "CFD / OpenFOAM Case Dictionary" : "CFD / SU2 Aerodynamics Config");

  const directiveRows = useMemo<CfdDirectiveRow[]>(() => {
    const entries = Array.from(computed.model?.directives?.entries() ?? []);
    const linesMap = computed.model?.directiveLines;
    return entries.map(([key, value]) => ({
      key,
      value: String(value),
      line: linesMap?.get(key) ?? linesMap?.get(key.toUpperCase()),
    }));
  }, [computed.model]);

  const markers = useMemo(() => Array.from(computed.model?.markers?.values() ?? []), [computed.model]);

  const flowSvg = useMemo(() => {
    if (!computed.model || !computed.summary) return "";
    return renderCfdFlowDiagramSvg(computed.model, computed.summary, markers, colorMode);
  }, [computed.model, computed.summary, markers, colorMode]);

  const directiveColumns = useMemo<PanelDataGridColumn<CfdDirectiveRow>[]>(
    () => [
      {
        key: "key",
        label: "Key",
        mono: true,
        sortable: true,
        sortValue: (r) => r.key,
        render: (r) => <strong>{r.key}</strong>,
      },
      {
        key: "value",
        label: "Value",
        mono: true,
        sortable: true,
        sortValue: (r) => r.value,
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.value}</span>,
      },
    ],
    [],
  );

  const markerColumns = useMemo<PanelDataGridColumn<CfdMarker>[]>(
    () => [
      {
        key: "name",
        label: "Marker",
        mono: true,
        sortable: true,
        sortValue: (mk) => mk.name,
        render: (mk) => <strong>{mk.name}</strong>,
      },
      {
        key: "type",
        label: "Type",
        mono: true,
        sortable: true,
        sortValue: (mk) => mk.type,
        render: (mk) => <span style={{ color: "var(--ms-text-2)" }}>{mk.type}</span>,
      },
      {
        key: "options",
        label: "Options",
        mono: true,
        sortable: false,
        render: (mk) => (mk.options.length > 0 ? mk.options.join(", ") : "—"),
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const m = computed.model;
    const s = computed.summary;
    return [
      { label: "Solver", value: s?.solver ?? "—", tone: "info" },
      { label: "Turbulence", value: s?.turbulenceModel ?? "—" },
      { label: "Mach", value: s?.mach ?? "—" },
      { label: "Reynolds", value: s?.reynolds !== undefined ? s.reynolds.toExponential(2) : "—" },
      { label: "Directives", value: m?.directives?.size ?? 0 },
      { label: "Markers", value: markers.length },
    ];
  }, [computed.model, computed.summary, markers.length]);

  const overviewCards = useMemo(() => {
    const s = computed.summary;
    const cards: { label: string; value: string }[] = [
      { label: "Dialect", value: s ? (s.dialect === "openfoam" ? "OpenFOAM" : "SU2") : "N/A" },
      { label: "Solver", value: s?.solver ?? "N/A" },
      { label: "Turbulence Model", value: s?.turbulenceModel ?? "N/A" },
      { label: "Mach Number", value: s?.mach !== undefined ? String(s.mach) : "N/A" },
      { label: "Reynolds Number", value: s?.reynolds !== undefined ? s.reynolds.toExponential(3) : "N/A" },
      { label: "Angle of Attack (deg)", value: s?.aoa !== undefined ? String(s.aoa) : "N/A" },
      { label: "Density (kg/m³)", value: s?.density !== undefined ? String(s.density) : "N/A" },
      { label: "Viscosity", value: s?.viscosity !== undefined ? String(s.viscosity) : "N/A" },
      {
        label: "Freestream Velocity (m/s)",
        value: s?.freestreamVelocity !== undefined ? s.freestreamVelocity.toPrecision(5) : "N/A",
      },
    ];
    if (s?.dimensions) cards.push({ label: "Dimensions", value: s.dimensions });
    if (s?.internalField) cards.push({ label: "Internal Field", value: s.internalField });
    if (s?.foamObject) cards.push({ label: "FoamFile Object", value: s.foamObject });
    if (s?.meshFilename) cards.push({ label: "Mesh File", value: s.meshFilename });
    return cards;
  }, [computed.summary]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={
          computed.model?.dialect === "openfoam"
            ? "Dialect: openfoam (OpenFOAM)"
            : computed.model?.dialect
              ? `Dialect: ${computed.model.dialect}`
              : "CFD / SU2 & OpenFOAM"
        }
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "CFD", tone: "info" }}
        actions={
          <>
            {activeTab === "diagram" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("cfd-flow-map.svg", flowSvg, "image/svg+xml")}
                disabled={!flowSvg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "cfd", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<CfdTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "overview", label: "Flow Regime" },
          { id: "diagram", label: "Flow & Boundary Map" },
          { id: "parameters", label: "Directives", count: computed.model?.directives?.size ?? 0 },
          { id: "markers", label: "Boundary Markers", count: markers.length },
        ]}
      />

      {activeTab === "overview" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "12px",
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: "10px",
            alignContent: "start",
          }}
        >
          {overviewCards.map((card) => (
            <div
              key={card.label}
              style={{
                padding: "10px 12px",
                borderRadius: "6px",
                background: "var(--ms-bg-alt)",
                border: "1px solid var(--ms-border)",
              }}
            >
              <div style={{ fontSize: "10px", textTransform: "uppercase", color: "var(--ms-text-2)" }}>
                {card.label}
              </div>
              <div style={{ fontSize: "13px", fontWeight: 600, fontFamily: "var(--ms-font-mono)", marginTop: "4px" }}>
                {card.value}
              </div>
            </div>
          ))}
        </div>
      )}

      {activeTab === "diagram" && (
        <PanelSvgStage
          svg={flowSvg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Provide an SU2 (.cfg) or OpenFOAM dictionary to render the flow map."}
        />
      )}

      {activeTab === "parameters" && (
        <PanelDataGrid
          rows={directiveRows}
          columns={directiveColumns}
          rowKey={(r) => r.key}
          searchPlaceholder="Filter SU2 / OpenFOAM directives…"
          onRowClick={(r) => r.line && host.onRevealLine?.(r.line, r.key)}
          emptyMessage="No CFD directives parsed."
        />
      )}

      {activeTab === "markers" && (
        <PanelDataGrid
          rows={markers}
          columns={markerColumns}
          rowKey={(mk, idx) => `${mk.name}-${idx}`}
          searchPlaceholder="Filter boundary markers by name or type…"
          onRowClick={
            computed.model && host.onRevealLine
              ? (mk) => {
                  const line = resolveMarkerLine(computed.model!, mk.name);
                  if (line) host.onRevealLine?.(line, mk.name);
                }
              : undefined
          }
          emptyMessage="No boundary markers configured."
        />
      )}
    </PanelShell>
  );
};

export default CfdPanel;
