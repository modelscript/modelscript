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
import { DEFAULT_GEO_MAP_CONFIG, type GeoMapConfig, type GeoMapStyle } from "@modelscript/diagram/geo-map-config";
import { renderSwmm3dTerrainSvg, type Swmm3dModelLike } from "@modelscript/diagram/swmm-3d-builder";
import { renderSwmmProfileSvg, renderSwmmSvg, type SwmmModelLike } from "@modelscript/diagram/swmm-diagram-builder";
import React, { useEffect, useMemo, useState } from "react";
import { createSwmmDiagramBackend } from "../diagram-backend.js";
import { nextUniqueSwmmId } from "../lsp/diagram-writeback.js";
import { parseSwmm } from "../parser/swmm-parser.js";
import { solveSwmmDynamicWave } from "../solver/hydraulic-solver.js";
import { createRegularGrid2DMesh, solveSwmmCoupled1D2D, type Swe2DCellSummary } from "../solver/swe-2d-solver.js";
import { formatSwmmRpt } from "../solver/swmm-rpt-formatter.js";

type SwmmTabId =
  "plan" | "3d" | "profile" | "flood2d" | "simulation" | "report" | "table" | "subcatchments" | "conduits";
type SwmmFlexSection =
  "JUNCTIONS" | "OUTFALLS" | "STORAGE" | "CONDUITS" | "WEIRS" | "ORIFICES" | "PUMPS" | "SUBCATCHMENTS";
type SwmmThematicMode = "capacity" | "velocity" | "depth" | "flooding" | "static";

export const SwmmPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<SwmmTabId>("plan");
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const [stepIdx, setStepIdx] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [rainMultiplier, setRainMultiplier] = useState(1.0);
  const [thematicMode, setThematicMode] = useState<SwmmThematicMode>("capacity");
  const [flexSection, setFlexSection] = useState<SwmmFlexSection>("JUNCTIONS");
  const [locateQuery, setLocateQuery] = useState("");
  const [geoMapConfig, setGeoMapConfig] = useState<GeoMapConfig>(() => ({
    ...DEFAULT_GEO_MAP_CONFIG,
    style: colorMode === "dark" ? "street-dark" : "satellite",
  }));
  const diagramBackend = useMemo(() => createSwmmDiagramBackend(), []);

  const canvasTheme = canvasThemeOverride ?? colorMode;
  const isDark = colorMode === "dark";

  const selectStyle: React.CSSProperties = {
    appearance: "none",
    WebkitAppearance: "none",
    colorScheme: isDark ? "dark" : "light",
    backgroundColor: isDark ? "#1e293b" : "#f8fafc",
    color: isDark ? "#e2e8f0" : "#0f172a",
    border: `1px solid ${isDark ? "rgba(148,163,184,0.32)" : "rgba(15,23,42,0.18)"}`,
    borderRadius: 6,
    padding: "3px 22px 3px 8px",
    fontSize: "0.75rem",
    lineHeight: 1.35,
    cursor: "pointer",
  };

  const computed = useMemo(() => {
    if (!code.trim()) return { deck: null, error: undefined as string | undefined };
    try {
      return { deck: parseSwmm(code), error: undefined };
    } catch (err) {
      return { deck: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const dynResult = useMemo(() => {
    if (!computed.deck || computed.deck.junctions.size + computed.deck.storage.size === 0) return null;
    try {
      return solveSwmmDynamicWave(computed.deck, {
        durationSeconds: 900,
        timeStepSeconds: 15,
        rainfallIntensityMmPerHr: 36.0 * rainMultiplier,
      });
    } catch {
      return null;
    }
  }, [computed.deck, rainMultiplier]);

  const timeSteps = dynResult?.timeSeries ?? [];
  const safeStepIdx = timeSteps.length > 0 ? Math.min(stepIdx, timeSteps.length - 1) : 0;
  const currentStep = timeSteps[safeStepIdx];

  useEffect(() => {
    if (!isPlaying || timeSteps.length <= 1) return;
    const timer = setInterval(() => {
      setStepIdx((prev) => (prev + 1 >= timeSteps.length ? 0 : prev + 1));
    }, 350);
    return () => clearInterval(timer);
  }, [isPlaying, timeSteps.length]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.deck?.title ||
    "SWMM Urban Stormwater Drainage";

  const modelForDiagram = useMemo((): Swmm3dModelLike | null => {
    const d = computed.deck;
    if (!d) return null;
    const conduitCapacities: Record<string, number> = {};
    for (const [id, cRes] of dynResult?.conduits ?? []) {
      conduitCapacities[id] = cRes.capacityFraction;
    }
    return {
      title: d.title,
      flowUnits: d.flowUnits,
      junctions: Array.from(d.junctions.values()).map((j) => {
        const coord = d.coordinates?.get(j.id);
        return {
          ...j,
          initDepth: currentStep?.nodeDepths[j.id] ?? j.initDepth,
          x: coord?.x,
          y: coord?.y,
        };
      }),
      outfalls: Array.from(d.outfalls.values()).map((o) => {
        const coord = d.coordinates?.get(o.id);
        return { ...o, x: coord?.x, y: coord?.y };
      }),
      storage: d.storage,
      weirs: d.weirs,
      orifices: d.orifices,
      pumps: d.pumps,
      coordinates: d.coordinates,
      conduits: Array.from(d.conduits.values()).map((c) => ({
        ...c,
        flowRate: currentStep?.conduitFlows[c.id] ?? dynResult?.conduits.get(c.id)?.flowRate,
        capacityFraction: dynResult?.conduits.get(c.id)?.capacityFraction,
      })),
      nodeDepths: currentStep?.nodeDepths,
      conduitCapacities,
    };
  }, [computed.deck, dynResult, currentStep]);

  const planSvg = useMemo(() => {
    if (!modelForDiagram) return "";
    try {
      return renderSwmmSvg(modelForDiagram as SwmmModelLike, { theme: canvasTheme, thematicMode });
    } catch {
      return "";
    }
  }, [modelForDiagram, canvasTheme, thematicMode]);

  const flood2dResult = useMemo(() => {
    if (activeTab !== "flood2d" || !computed.deck || computed.deck.junctions.size === 0) return null;
    try {
      const mesh = createRegularGrid2DMesh(10, 10, 20, 20);
      const firstJunc = computed.deck.junctions.keys().next().value;
      if (firstJunc && mesh.cells[55]) {
        mesh.cells[55].swmmJunctionId = firstJunc;
      }
      return solveSwmmCoupled1D2D(computed.deck, mesh, {
        simulationDurationSeconds: 120,
        timeStepSeconds: 1.0,
        rainfallIntensityMmPerHr: 36.0 * rainMultiplier,
      });
    } catch {
      return null;
    }
  }, [activeTab, computed.deck, rainMultiplier]);

  const svg3d = useMemo(() => {
    if (!modelForDiagram) return "";
    try {
      return renderSwmm3dTerrainSvg(modelForDiagram, { theme: canvasTheme, geoMapConfig });
    } catch {
      return "";
    }
  }, [modelForDiagram, canvasTheme, geoMapConfig]);

  const profilePath = useMemo(() => {
    const d = computed.deck;
    if (!d || d.conduits.size === 0) return [] as string[];
    const firstNode = d.junctions.keys().next().value ?? d.storage.keys().next().value;
    if (!firstNode) return [] as string[];
    const path: string[] = [firstNode];
    let cur = firstNode;
    const seen = new Set<string>([cur]);
    for (let step = 0; step < 30; step++) {
      let nextNode: string | undefined;
      for (const c of d.conduits.values()) {
        if (c.inletNode === cur && !seen.has(c.outletNode)) {
          nextNode = c.outletNode;
          break;
        }
      }
      if (!nextNode) break;
      path.push(nextNode);
      seen.add(nextNode);
      cur = nextNode;
    }
    return path;
  }, [computed.deck]);

  const profileSvg = useMemo(() => {
    if (!modelForDiagram || profilePath.length < 2) return "";
    try {
      return renderSwmmProfileSvg(modelForDiagram as SwmmModelLike, profilePath, { theme: canvasTheme });
    } catch {
      return "";
    }
  }, [modelForDiagram, profilePath, canvasTheme]);

  const rptText = useMemo(() => {
    if (!computed.deck || !dynResult) return "";
    return formatSwmmRpt(computed.deck, dynResult);
  }, [computed.deck, dynResult]);

  const subcatchments = useMemo(() => Array.from(computed.deck?.subcatchments?.values() ?? []), [computed.deck]);
  const conduits = useMemo(() => Array.from(computed.deck?.conduits?.values() ?? []), [computed.deck]);

  type SubRow = (typeof subcatchments)[number];
  type ConduitRow = (typeof conduits)[number];

  const subColumns = useMemo<PanelDataGridColumn<SubRow>[]>(
    () => [
      { key: "id", label: "Name", mono: true, sortValue: (s) => s.id, render: (s) => <strong>{s.id}</strong> },
      { key: "outlet", label: "Outlet", mono: true, sortValue: (s) => s.outlet, render: (s) => s.outlet },
      { key: "area", label: "Area", align: "right", mono: true, sortValue: (s) => s.area, render: (s) => s.area },
      {
        key: "impervPct",
        label: "% Imperv",
        align: "right",
        mono: true,
        sortValue: (s) => s.impervPct,
        render: (s) => `${s.impervPct}%`,
      },
      {
        key: "runoff",
        label: "Runoff",
        align: "right",
        mono: true,
        sortValue: (s) => currentStep?.subcatchmentRunoffs[s.id] ?? 0,
        render: (s) => (currentStep?.subcatchmentRunoffs[s.id] ?? 0).toFixed(4),
      },
    ],
    [currentStep],
  );

  const conduitColumns = useMemo<PanelDataGridColumn<ConduitRow>[]>(
    () => [
      { key: "id", label: "Name", mono: true, sortValue: (c) => c.id, render: (c) => <strong>{c.id}</strong> },
      {
        key: "nodes",
        label: "Inlet → Outlet",
        mono: true,
        sortValue: (c) => `${c.inletNode}->${c.outletNode}`,
        render: (c) => `${c.inletNode} → ${c.outletNode}`,
      },
      {
        key: "length",
        label: "Length",
        align: "right",
        mono: true,
        sortValue: (c) => c.length,
        render: (c) => c.length,
      },
      {
        key: "flow",
        label: "Flow",
        align: "right",
        mono: true,
        sortValue: (c) => currentStep?.conduitFlows[c.id] ?? 0,
        render: (c) => (currentStep?.conduitFlows[c.id] ?? 0).toFixed(4),
      },
      {
        key: "cap",
        label: "% Full",
        align: "right",
        mono: true,
        sortValue: (c) => dynResult?.conduits.get(c.id)?.capacityFraction ?? 0,
        render: (c) => `${((dynResult?.conduits.get(c.id)?.capacityFraction ?? 0) * 100).toFixed(1)}%`,
      },
    ],
    [currentStep, dynResult],
  );

  const flexRows = useMemo(() => {
    const d = computed.deck;
    if (!d) return [] as Array<Record<string, string | number>>;
    const q = locateQuery.trim().toUpperCase();
    const filterFn = (id: string) => !q || id.toUpperCase().includes(q);
    switch (flexSection) {
      case "JUNCTIONS":
        return Array.from(d.junctions.values())
          .filter((r) => filterFn(r.id))
          .map((r) => ({
            ID: r.id,
            Elev: r.elevation,
            MaxDepth: r.maxDepth,
            SimDepth: Number((currentStep?.nodeDepths[r.id] ?? r.initDepth ?? 0).toFixed(3)),
            SimHead: Number((currentStep?.nodeHeads[r.id] ?? r.elevation).toFixed(3)),
          }));
      case "STORAGE":
        return Array.from(d.storage.values())
          .filter((r) => filterFn(r.id))
          .map((r) => ({
            ID: r.id,
            Elev: r.elevation,
            MaxDepth: r.maxDepth,
            Shape: r.shape,
            SimDepth: Number((currentStep?.nodeDepths[r.id] ?? r.initDepth ?? 0).toFixed(3)),
          }));
      case "OUTFALLS":
        return Array.from(d.outfalls.values())
          .filter((r) => filterFn(r.id))
          .map((r) => ({ ID: r.id, Elev: r.elevation, Type: r.type, Stage: r.stage ?? "-" }));
      case "CONDUITS":
        return Array.from(d.conduits.values())
          .filter((r) => filterFn(r.id))
          .map((r) => ({
            ID: r.id,
            From: r.inletNode,
            To: r.outletNode,
            Length: r.length,
            n: r.roughness,
            Flow: Number((currentStep?.conduitFlows[r.id] ?? 0).toFixed(4)),
          }));
      case "WEIRS":
        return Array.from(d.weirs.values())
          .filter((r) => filterFn(r.id))
          .map((r) => ({
            ID: r.id,
            From: r.inletNode,
            To: r.outletNode,
            Type: r.type,
            Offset: r.offset,
            Cd: r.dischargeCoeff,
          }));
      case "ORIFICES":
        return Array.from(d.orifices.values())
          .filter((r) => filterFn(r.id))
          .map((r) => ({
            ID: r.id,
            From: r.inletNode,
            To: r.outletNode,
            Type: r.type,
            Offset: r.offset,
            Cd: r.dischargeCoeff,
          }));
      case "PUMPS":
        return Array.from(d.pumps.values())
          .filter((r) => filterFn(r.id))
          .map((r) => ({
            ID: r.id,
            From: r.inletNode,
            To: r.outletNode,
            Curve: r.pumpCurve ?? "*",
            Status: r.initStatus ?? "ON",
          }));
      case "SUBCATCHMENTS":
        return Array.from(d.subcatchments.values())
          .filter((r) => filterFn(r.id))
          .map((r) => ({ ID: r.id, Outlet: r.outlet, Area: r.area, Imperv: r.impervPct, Slope: r.slopePct }));
    }
  }, [computed.deck, flexSection, locateQuery, currentStep]);

  const flexColumns = useMemo<PanelDataGridColumn<Record<string, string | number>>[]>(() => {
    const first = flexRows[0];
    if (!first) return [];
    return Object.keys(first).map((k) => ({
      key: k,
      label: k,
      mono: true,
      sortValue: (row) => row[k] ?? "",
      render: (row) => String(row[k] ?? ""),
    }));
  }, [flexRows]);

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const d = computed.deck;
    return [
      { label: "Subcatchments", value: subcatchments.length, tone: "info" },
      { label: "Nodes (J/S/O)", value: `${d?.junctions.size ?? 0}/${d?.storage.size ?? 0}/${d?.outfalls.size ?? 0}` },
      { label: "Conduits", value: conduits.length },
      {
        label: "Continuity Err",
        value: dynResult?.continuityErrorPct !== undefined ? `${dynResult.continuityErrorPct.toFixed(2)}%` : "—",
        tone: dynResult?.isFlooding ? "warning" : "success",
      },
      { label: "Outfall Flow", value: dynResult ? `${dynResult.totalOutflow.toFixed(3)} ${d?.flowUnits ?? ""}` : "—" },
    ];
  }, [computed.deck, subcatchments.length, conduits.length, dynResult]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={`EPA SWMM 5.2 • ${computed.deck?.routingModel ?? "DYNWAVE"}`}
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "SWMM", tone: "info" }}
        actions={
          <>
            {timeSteps.length > 1 && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.75rem" }}>
                <PanelButton onClick={() => setIsPlaying((p) => !p)}>{isPlaying ? "Pause" : "Play"}</PanelButton>
                <input
                  type="range"
                  min={0}
                  max={timeSteps.length - 1}
                  value={safeStepIdx}
                  onChange={(e) => {
                    setIsPlaying(false);
                    setStepIdx(Number(e.target.value));
                  }}
                  style={{ width: 90 }}
                />
                <span>t={currentStep?.timeSeconds ?? 0}s</span>
              </div>
            )}
            <select
              aria-label="Thematic map mode"
              value={thematicMode}
              onChange={(e) => setThematicMode(e.target.value as SwmmThematicMode)}
              style={selectStyle}
            >
              <option value="capacity">Capacity (% Full)</option>
              <option value="velocity">Velocity</option>
              <option value="depth">Node Depth</option>
              <option value="flooding">Flooding</option>
              <option value="static">Static</option>
            </select>
            <select
              aria-label="Storm intensity multiplier"
              value={String(rainMultiplier)}
              onChange={(e) => setRainMultiplier(Number(e.target.value))}
              style={selectStyle}
            >
              <option value="0.5">0.5x Rain</option>
              <option value="1">1.0x Rain</option>
              <option value="1.5">1.5x Rain</option>
              <option value="2">2.0x Storm</option>
            </select>
            {activeTab === "3d" && (
              <select
                aria-label="Basemap style"
                value={geoMapConfig.style}
                onChange={(e) => setGeoMapConfig((prev) => ({ ...prev, style: e.target.value as GeoMapStyle }))}
                style={selectStyle}
              >
                <option value="satellite">Satellite</option>
                <option value="street-dark">Street Dark</option>
              </select>
            )}
            {host.openInModelScriptEditor && code && (
              <PanelButton
                onClick={() => {
                  const newId = nextUniqueSwmmId(code, "J");
                  const next = diagramBackend.applyEdit(code, {
                    type: "add",
                    componentId: "swmm-junction",
                    id: newId,
                    x: 150,
                    y: 150,
                  });
                  host.openInModelScriptEditor?.(next, dialect || "swmm", title);
                }}
              >
                + Junction
              </PanelButton>
            )}
            {(activeTab === "plan" || activeTab === "3d" || activeTab === "profile") && host.exportFile && (
              <PanelButton
                onClick={() =>
                  host.exportFile?.(
                    `swmm-${activeTab}.svg`,
                    activeTab === "3d" ? svg3d : activeTab === "profile" ? profileSvg : planSvg,
                    "image/svg+xml",
                  )
                }
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "swmm", title)}
              >
                Open in Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<SwmmTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "plan", label: "Plan View" },
          { id: "3d", label: "3D Terrain" },
          { id: "profile", label: "HGL Profile" },
          { id: "flood2d", label: "2D Flood" },
          { id: "simulation", label: "Simulation", count: timeSteps.length },
          { id: "table", label: "FlexTables" },
          { id: "report", label: "Report" },
          { id: "subcatchments", label: "Subcatchments", count: subcatchments.length },
          { id: "conduits", label: "Conduits", count: conduits.length },
        ]}
      />

      {activeTab === "plan" && (
        <PanelSvgStage
          svg={planSvg}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load an EPA SWMM (.swmm / .inp) model to visualize the drainage network."}
        />
      )}

      {activeTab === "3d" && (
        <PanelSvgStage
          svg={svg3d}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          emptyMessage={computed.error ?? "No nodes available for 3D terrain projection."}
        />
      )}

      {activeTab === "profile" && (
        <PanelSvgStage
          svg={profileSvg}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          emptyMessage={computed.error ?? "No connected conduit path found for HGL profile."}
        />
      )}

      {activeTab === "flood2d" && (
        <div style={{ padding: 14, display: "flex", flexDirection: "column", gap: 10 }}>
          {flood2dResult ? (
            <>
              <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(120px, 1fr))", gap: 10 }}>
                <div style={{ padding: 10, borderRadius: 8, border: "1px solid rgba(148,163,184,0.22)" }}>
                  <div style={{ fontSize: "0.7rem", opacity: 0.7 }}>Peak Flooded Area</div>
                  <div style={{ fontSize: "1.05rem", fontWeight: 600 }}>
                    {flood2dResult.peakFloodedAreaM2.toFixed(1)} m²
                  </div>
                </div>
                <div style={{ padding: 10, borderRadius: 8, border: "1px solid rgba(148,163,184,0.22)" }}>
                  <div style={{ fontSize: "0.7rem", opacity: 0.7 }}>Peak Surface Volume</div>
                  <div style={{ fontSize: "1.05rem", fontWeight: 600 }}>
                    {flood2dResult.peakSurfaceVolumeM3.toFixed(1)} m³
                  </div>
                </div>
                <div style={{ padding: 10, borderRadius: 8, border: "1px solid rgba(148,163,184,0.22)" }}>
                  <div style={{ fontSize: "0.7rem", opacity: 0.7 }}>1D→2D Spill Volume</div>
                  <div style={{ fontSize: "1.05rem", fontWeight: 600 }}>
                    {flood2dResult.cumulativeSpillVolumeM3.toFixed(1)} m³
                  </div>
                </div>
                <div style={{ padding: 10, borderRadius: 8, border: "1px solid rgba(148,163,184,0.22)" }}>
                  <div style={{ fontSize: "0.7rem", opacity: 0.7 }}>2D Mass Error</div>
                  <div style={{ fontSize: "1.05rem", fontWeight: 600 }}>
                    {flood2dResult.massConservationErrorPct.toFixed(2)}%
                  </div>
                </div>
              </div>
              <PanelDataGrid<Swe2DCellSummary>
                rows={Array.from(flood2dResult.cells.values()).slice(0, 40)}
                columns={[
                  {
                    key: "cellId",
                    label: "Cell",
                    mono: true,
                    sortValue: (c) => c.cellId,
                    render: (c) => `#${c.cellId}`,
                  },
                  {
                    key: "maxDepthM",
                    label: "Max Depth (m)",
                    align: "right",
                    mono: true,
                    sortValue: (c) => c.maxDepthM,
                    render: (c) => c.maxDepthM.toFixed(3),
                  },
                  {
                    key: "maxVelocityMps",
                    label: "Max Vel (m/s)",
                    align: "right",
                    mono: true,
                    sortValue: (c) => c.maxVelocityMps,
                    render: (c) => c.maxVelocityMps.toFixed(3),
                  },
                  {
                    key: "maxHazardRating",
                    label: "Hazard Rating",
                    align: "right",
                    mono: true,
                    sortValue: (c) => c.maxHazardRating,
                    render: (c) => c.maxHazardRating.toFixed(3),
                  },
                ]}
                rowKey={(c) => String(c.cellId)}
                emptyMessage="No 2D overland cells."
              />
            </>
          ) : (
            <div style={{ opacity: 0.75, fontSize: "0.85rem" }}>
              Load a valid SWMM model with junctions to run coupled 1D/2D shallow-water flood inundation.
            </div>
          )}
        </div>
      )}

      {activeTab === "simulation" && (
        <div style={{ padding: 12, overflow: "auto" }}>
          <PanelDataGrid
            rows={timeSteps}
            columns={[
              {
                key: "t",
                label: "Time (s)",
                mono: true,
                sortValue: (s) => s.timeSeconds,
                render: (s) => `${s.timeSeconds}s`,
              },
              {
                key: "runoff",
                label: "Total Runoff",
                align: "right",
                mono: true,
                sortValue: (s) => Object.values(s.subcatchmentRunoffs).reduce((a, b) => a + b, 0),
                render: (s) =>
                  Object.values(s.subcatchmentRunoffs)
                    .reduce((a, b) => a + b, 0)
                    .toFixed(4),
              },
              {
                key: "maxDepth",
                label: "Peak Node Depth",
                align: "right",
                mono: true,
                sortValue: (s) => Math.max(0, ...Object.values(s.nodeDepths)),
                render: (s) => Math.max(0, ...Object.values(s.nodeDepths)).toFixed(3),
              },
              {
                key: "maxFlow",
                label: "Peak Conduit Flow",
                align: "right",
                mono: true,
                sortValue: (s) => Math.max(0, ...Object.values(s.conduitFlows).map(Math.abs)),
                render: (s) => Math.max(0, ...Object.values(s.conduitFlows).map(Math.abs)).toFixed(4),
              },
            ]}
            rowKey={(s) => String(s.timeSeconds)}
            emptyMessage="Run dynamic wave simulation to inspect time-series steps."
          />
        </div>
      )}

      {activeTab === "table" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: 10 }}>
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <select
              aria-label="SWMM FlexTable section"
              value={flexSection}
              onChange={(e) => setFlexSection(e.target.value as SwmmFlexSection)}
              style={selectStyle}
            >
              {(
                ["JUNCTIONS", "STORAGE", "OUTFALLS", "CONDUITS", "WEIRS", "ORIFICES", "PUMPS", "SUBCATCHMENTS"] as const
              ).map((sec) => (
                <option key={sec} value={sec}>
                  [{sec}]
                </option>
              ))}
            </select>
            <input
              type="text"
              placeholder="Locate element ID…"
              value={locateQuery}
              onChange={(e) => setLocateQuery(e.target.value)}
              style={{
                padding: "4px 8px",
                borderRadius: 6,
                border: "1px solid rgba(148,163,184,0.3)",
                background: "transparent",
                color: "inherit",
                fontSize: "0.75rem",
              }}
            />
          </div>
          <PanelDataGrid
            rows={flexRows}
            columns={flexColumns}
            rowKey={(r, i) => `${String(r["ID"] ?? i)}-${i}`}
            emptyMessage={`No rows in [${flexSection}].`}
          />
        </div>
      )}

      {activeTab === "report" && (
        <pre
          style={{
            margin: 0,
            padding: 14,
            fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace",
            fontSize: "0.75rem",
            lineHeight: 1.5,
            overflow: "auto",
            whiteSpace: "pre",
          }}
        >
          {rptText || "No dynamic wave simulation report available."}
        </pre>
      )}

      {activeTab === "subcatchments" && (
        <PanelDataGrid
          rows={subcatchments}
          columns={subColumns}
          rowKey={(s, idx) => `${s.id}-${idx}`}
          onRowClick={
            host.onRevealLine && subcatchments.some((s) => s.range?.startLine)
              ? (s) => {
                  if (s.range?.startLine) host.onRevealLine?.(s.range.startLine, s.id);
                }
              : undefined
          }
          searchPlaceholder="Filter subcatchments by name or outlet…"
          emptyMessage="No subcatchments parsed."
        />
      )}

      {activeTab === "conduits" && (
        <PanelDataGrid
          rows={conduits}
          columns={conduitColumns}
          rowKey={(c, idx) => `${c.id}-${idx}`}
          onRowClick={
            host.onRevealLine && conduits.some((c) => c.range?.startLine)
              ? (c) => {
                  if (c.range?.startLine) host.onRevealLine?.(c.range.startLine, c.id);
                }
              : undefined
          }
          searchPlaceholder="Filter conduits by name or nodes…"
          emptyMessage="No conduits parsed."
        />
      )}
    </PanelShell>
  );
};

export default SwmmPanel;
