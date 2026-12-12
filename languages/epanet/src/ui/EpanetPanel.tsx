// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PanelButton,
  PanelDataGrid,
  PanelKpiStrip,
  PanelLayerList,
  PanelLegend,
  PanelShell,
  PanelSvgStage,
  PanelTabBar,
  PanelToolbar,
  type LanguagePanelProps,
  type PanelDataGridColumn,
  type PanelKpiItem,
} from "@modelscript/design-tokens/panel";
import { renderEpanet3dTerrainSvg } from "@modelscript/diagram/epanet-3d-builder";
import {
  renderEpanetHglProfileSvg,
  renderEpanetPlanSvg,
  type EpanetMapBackdrop,
  type EpanetModelLike,
} from "@modelscript/diagram/epanet-diagram-builder";
import {
  DEFAULT_GEO_MAP_CONFIG,
  type GeoMapConfig,
  type GeoMapMode,
  type GeoMapStyle,
} from "@modelscript/diagram/geo-map-config";
import React, { useEffect, useMemo, useState } from "react";
import { createEpanetDiagramBackend } from "../diagram-backend.js";
import { nextUniqueEpanetId } from "../lsp/diagram-writeback.js";
import { arenaToEpanetNetwork, EPANET_SECTIONS, parseInpToArena } from "../parser/epanet-schema.js";
import { formatEpanetRpt } from "../solver/epanet-out-codec.js";
import { solveExtendedPeriod } from "../solver/extended-period-solver.js";
import { solveNetworkWaterHammerMoc } from "../solver/network-moc.js";

type EpanetTabId = "plan" | "3d" | "hgl" | "simulation" | "report" | "table" | "junctions" | "pipes";
type ThematicMode = "static" | "pressure" | "velocity" | "diameter" | "head";

export const EpanetPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<EpanetTabId>("plan");
  const [canvasThemeOverride, setCanvasThemeOverride] = useState<"light" | "dark" | null>(null);
  const [epsStepIdx, setEpsStepIdx] = useState(0);
  const [isPlaying, setIsPlaying] = useState(false);
  const [thematicMode, setThematicMode] = useState<ThematicMode>("pressure");
  const [flexSection, setFlexSection] = useState<string>("JUNCTIONS");
  const [freehandMode, setFreehandMode] = useState<boolean>(false);
  const [freehandPoints, setFreehandPoints] = useState<Array<{ x: number; y: number }>>([]);
  const [demandMultiplier, setDemandMultiplier] = useState<number>(1.0);
  const [autoLength, setAutoLength] = useState<boolean>(true);
  const [animateFlow, setAnimateFlow] = useState<boolean>(true);
  const [compareMode, setCompareMode] = useState<boolean>(false);
  const [selectedEntityId, setSelectedEntityId] = useState<string | undefined>(undefined);
  const [locateQuery, setLocateQuery] = useState<string>("");
  const [cursorXY, setCursorXY] = useState<{ x: number; y: number } | null>(null);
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
    backgroundImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 16 16' fill='none' stroke='${isDark ? "%2394a3b8" : "%23475569"}' stroke-width='1.8' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='M4 6l4 4 4-4'/%3E%3C/svg%3E")`,
    backgroundRepeat: "no-repeat",
    backgroundPosition: "right 6px center",
  };
  const [geoMapConfig, setGeoMapConfig] = useState<GeoMapConfig>(() => ({
    ...DEFAULT_GEO_MAP_CONFIG,
    style: colorMode === "dark" ? "street-dark" : "satellite",
  }));
  const [visibleLayers, setVisibleLayers] = useState({
    junctions: true,
    tanks: true,
    pumps: true,
    valves: true,
    labels: true,
    basemap: true,
  });
  const canvasTheme = canvasThemeOverride ?? colorMode;
  const diagramBackend = useMemo(() => createEpanetDiagramBackend(), []);

  const computed = useMemo(() => {
    if (!code.trim()) return { network: null, arena: null, error: undefined as string | undefined };
    try {
      let arena = parseInpToArena(code);
      if (demandMultiplier !== 1.0) {
        const dems = arena.slabs.get("JUNCTIONS")?.f64Cols.get("demand");
        if (dems) {
          const f64 = Array.from({ length: dems.length }, (_, i) => ({
            section: "JUNCTIONS",
            column: "demand",
            rowIndex: i,
            value: dems[i]! * demandMultiplier,
          }));
          arena = arena.fork({ f64 });
        }
      }
      return { network: arenaToEpanetNetwork(arena), arena, error: undefined };
    } catch (err) {
      return { network: null, arena: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code, demandMultiplier]);

  const epsResult = useMemo(() => {
    if (!computed.network || computed.network.junctions.length === 0) return null;
    try {
      return solveExtendedPeriod(computed.network);
    } catch {
      return null;
    }
  }, [computed.network]);

  const baseEpsResult = useMemo(() => {
    if (!compareMode || !code.trim()) return null;
    try {
      const baseNet = arenaToEpanetNetwork(parseInpToArena(code));
      if (baseNet.junctions.length === 0) return null;
      return solveExtendedPeriod(baseNet);
    } catch {
      return null;
    }
  }, [compareMode, code]);

  const surgeResult = useMemo(() => {
    if (activeTab !== "3d" || !computed.network || computed.network.pipes.length === 0) return null;
    try {
      return solveNetworkWaterHammerMoc(computed.network, {
        simulationDurationSeconds: 1.5,
        closureDurationSeconds: 0.2,
      });
    } catch {
      return null;
    }
  }, [activeTab, computed.network]);

  useEffect(() => {
    if (!isPlaying || !epsResult || epsResult.steps.length <= 1) return;
    const timer = setInterval(() => {
      setEpsStepIdx((prev) => (prev + 1) % epsResult.steps.length);
    }, 450);
    return () => clearInterval(timer);
  }, [isPlaying, epsResult]);

  const activeEpsStep = epsResult?.steps[Math.min(epsStepIdx, Math.max(0, (epsResult?.steps.length ?? 1) - 1))];

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.network?.title ||
    "EPANET Water Distribution Network";

  const svg = useMemo(() => {
    if (!computed.network) return "";
    try {
      const net = computed.network;
      const modelLike: EpanetModelLike = {
        ...net,
        vertices: net.vertices,
        junctions: net.junctions.map((j) => ({
          ...j,
          pressure: thematicMode !== "static" ? activeEpsStep?.nodePressures.get(j.id) : undefined,
          head: thematicMode === "head" ? activeEpsStep?.nodeHeads.get(j.id) : undefined,
        })),
        pipes: net.pipes.map((p) => ({
          ...p,
          flow: thematicMode !== "static" ? activeEpsStep?.linkFlows.get(p.id) : undefined,
          velocity: thematicMode === "velocity" ? activeEpsStep?.linkVelocities.get(p.id) : undefined,
        })),
      };
      const backdrop = viewConfig?.["mapBackdrop"] as EpanetMapBackdrop | undefined;
      return renderEpanetPlanSvg(modelLike, {
        theme: canvasTheme,
        linkColorMode: thematicMode === "diameter" ? "diameter" : "velocity",
        visibleLayers,
        animateFlow: animateFlow && thematicMode !== "static",
        selectedEntityId,
        geoMapConfig,
        mapBackdrop: backdrop ?? { showGraticule: true },
      });
    } catch {
      return "";
    }
  }, [
    computed.network,
    canvasTheme,
    activeEpsStep,
    thematicMode,
    visibleLayers,
    animateFlow,
    selectedEntityId,
    geoMapConfig,
  ]);

  const svg3d = useMemo(() => {
    if (!computed.network) return "";
    try {
      const net = computed.network;
      const modelLike: EpanetModelLike = {
        ...net,
        junctions: net.junctions.map((j) => ({
          ...j,
          pressure: activeEpsStep?.nodePressures.get(j.id),
          head: activeEpsStep?.nodeHeads.get(j.id),
        })),
      };
      return renderEpanet3dTerrainSvg(modelLike, { theme: canvasTheme, geoMapConfig });
    } catch {
      return "";
    }
  }, [computed.network, canvasTheme, activeEpsStep, geoMapConfig]);

  const reportText = useMemo(() => {
    if (!computed.network || !epsResult) return "";
    try {
      return formatEpanetRpt(computed.network, epsResult);
    } catch {
      return "";
    }
  }, [computed.network, epsResult]);

  const hglSvg = useMemo(() => {
    if (!computed.network) return "";
    try {
      const hglJunctions = computed.network.junctions.map((j) => ({
        ...j,
        pressure: activeEpsStep?.nodePressures.get(j.id),
        head: activeEpsStep?.nodeHeads.get(j.id),
      }));
      return renderEpanetHglProfileSvg(hglJunctions, computed.network.pipes, { theme: canvasTheme });
    } catch {
      return "";
    }
  }, [computed.network, canvasTheme, activeEpsStep]);

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const net = computed.network;
    return [
      { label: "Junctions", value: net?.junctions?.length ?? 0, tone: "info" },
      { label: "Pipes", value: net?.pipes?.length ?? 0 },
      { label: "Reservoirs", value: net?.reservoirs?.length ?? 0 },
      { label: "Tanks", value: net?.tanks?.length ?? 0 },
      { label: "Pumps", value: net?.pumps?.length ?? 0 },
    ];
  }, [computed.network]);

  const junctions = computed.network?.junctions ?? [];
  const pipes = computed.network?.pipes ?? [];

  type JunctionRow = (typeof junctions)[number];
  type PipeRow = (typeof pipes)[number];

  const junctionColumns = useMemo<PanelDataGridColumn<JunctionRow>[]>(
    () => [
      { key: "id", label: "ID", mono: true, sortValue: (j) => j.id, render: (j) => <strong>{j.id}</strong> },
      {
        key: "elevation",
        label: "Elevation",
        align: "right",
        mono: true,
        sortValue: (j) => j.elevation,
        render: (j) => j.elevation,
      },
      {
        key: "demand",
        label: "Demand",
        align: "right",
        mono: true,
        sortValue: (j) => j.demand ?? 0,
        render: (j) => j.demand ?? 0,
      },
    ],
    [],
  );

  const pipeColumns = useMemo<PanelDataGridColumn<PipeRow>[]>(
    () => [
      { key: "id", label: "ID", mono: true, sortValue: (p) => p.id, render: (p) => <strong>{p.id}</strong> },
      {
        key: "nodes",
        label: "Node 1 → Node 2",
        mono: true,
        sortValue: (p) => `${p.node1}->${p.node2}`,
        render: (p) => `${p.node1} → ${p.node2}`,
      },
      {
        key: "length",
        label: "Length",
        align: "right",
        mono: true,
        sortValue: (p) => p.length,
        render: (p) => p.length,
      },
      {
        key: "diameter",
        label: "Diameter",
        align: "right",
        mono: true,
        sortValue: (p) => p.diameter,
        render: (p) => p.diameter,
      },
    ],
    [],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="EPANET Pressurized Pipe Network"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "EPANET", tone: "info" }}
        actions={
          <>
            {activeTab === "plan" && host.exportFile && (
              <PanelButton onClick={() => host.exportFile?.("epanet-plan.svg", svg, "image/svg+xml")} disabled={!svg}>
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "epanet", title)}
              >
                Open in Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<EpanetTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "plan", label: "Network Plan" },
          { id: "3d", label: "3D Terrain" },
          { id: "hgl", label: "HGL Profile" },
          { id: "simulation", label: "EPS Simulation", count: epsResult?.steps.length ?? 0 },
          { id: "report", label: "Report (.rpt)" },
          { id: "table", label: "Data Tables" },
          { id: "junctions", label: "Junctions", count: junctions.length },
          { id: "pipes", label: "Pipes", count: pipes.length },
        ]}
      />

      {activeTab === "3d" && (
        <PanelSvgStage
          svg={svg3d}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          emptyMessage={computed.error ?? "Load an EPANET network to view 3D terrain & HGL."}
        />
      )}

      {activeTab === "report" && (
        <pre
          style={{
            margin: 0,
            padding: "0.75rem 1rem",
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            fontFamily: "monospace",
            fontSize: "0.78rem",
            lineHeight: 1.45,
          }}
        >
          {reportText || "Run EPS simulation to generate EPANET .rpt status & flow balance report."}
        </pre>
      )}

      {activeTab === "hgl" && (
        <PanelSvgStage
          svg={hglSvg}
          canvasTheme={canvasTheme}
          onToggleCanvasTheme={() =>
            setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
          }
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load an EPANET network to view HGL profile."}
        />
      )}

      {activeTab === "plan" && (
        <>
          {epsResult && epsResult.steps.length > 0 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                gap: "0.75rem",
                padding: "0.4rem 0.75rem",
                borderBottom: "1px solid var(--ms-border-subtle, #2d3748)",
                fontSize: "0.8rem",
              }}
            >
              <PanelButton onClick={() => setIsPlaying((p) => !p)}>{isPlaying ? "Pause" : "Play EPS"}</PanelButton>
              <input
                type="range"
                min={0}
                max={Math.max(0, epsResult.steps.length - 1)}
                value={Math.min(epsStepIdx, epsResult.steps.length - 1)}
                onChange={(e) => setEpsStepIdx(Number(e.target.value))}
                style={{ flex: 1 }}
              />
              <span style={{ fontFamily: "monospace" }}>t = {(activeEpsStep?.timeHours ?? 0).toFixed(1)}h</span>
              <select
                value={thematicMode}
                onChange={(e) => setThematicMode(e.target.value as ThematicMode)}
                aria-label="Thematic Overlay"
                style={selectStyle}
              >
                <option value="pressure">Pressure</option>
                <option value="diameter">Diameter</option>
                <option value="velocity">Velocity</option>
                <option value="head">Head</option>
                <option value="static">Static</option>
              </select>
              <select
                value={geoMapConfig.mode}
                onChange={(e) => setGeoMapConfig((prev) => ({ ...prev, mode: e.target.value as GeoMapMode }))}
                aria-label="Map Tile Provider"
                title="Switch between API-key-free public tiles, self-hosted air-gapped tiles, or offline vector"
                style={selectStyle}
              >
                <option value="public-no-key">Map: Public (No Key)</option>
                <option value="self-hosted">Map: Self-Hosted</option>
                <option value="offline-vector">Map: Offline Vector</option>
              </select>
              {geoMapConfig.mode !== "offline-vector" && (
                <select
                  value={geoMapConfig.style}
                  onChange={(e) => setGeoMapConfig((prev) => ({ ...prev, style: e.target.value as GeoMapStyle }))}
                  aria-label="Map Style"
                  style={selectStyle}
                >
                  <option value="satellite">Satellite</option>
                  <option value="street-dark">Street (Dark)</option>
                  <option value="street-light">Street (Light)</option>
                </select>
              )}
              <label style={{ display: "flex", alignItems: "center", gap: "0.25rem", fontFamily: "monospace" }}>
                Dem×{demandMultiplier.toFixed(2)}
                <input
                  type="range"
                  min={0.5}
                  max={2.0}
                  step={0.1}
                  value={demandMultiplier}
                  onChange={(e) => setDemandMultiplier(Number(e.target.value))}
                  style={{ width: "64px" }}
                />
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: "0.2rem" }}>
                <input type="checkbox" checked={animateFlow} onChange={(e) => setAnimateFlow(e.target.checked)} />
                Flow Anim
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: "0.2rem" }}>
                <input type="checkbox" checked={compareMode} onChange={(e) => setCompareMode(e.target.checked)} />
                Compare
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: "0.2rem" }}>
                <input type="checkbox" checked={autoLength} onChange={(e) => setAutoLength(e.target.checked)} />
                Auto-Len
              </label>
              <input
                type="text"
                placeholder="Locate ID…"
                value={locateQuery}
                onChange={(e) => setLocateQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && locateQuery.trim()) {
                    const q = locateQuery.trim().toLowerCase();
                    const jMatch = computed.network?.junctions.find((j) => j.id.toLowerCase() === q);
                    const pMatch = computed.network?.pipes.find((p) => p.id.toLowerCase() === q);
                    const ln = jMatch?.range?.startLine ?? pMatch?.range?.startLine;
                    if (ln) host.onRevealLine?.(ln, locateQuery.trim());
                  }
                }}
                style={{ width: "78px", fontSize: "0.75rem" }}
              />
            </div>
          )}
          <div
            style={{ position: "relative" }}
            onPointerDown={(e) => {
              if (!freehandMode || !host.onCodeChange) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const fx = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
              const fy = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
              setFreehandPoints([{ x: fx, y: fy }]);
            }}
            onPointerMove={(e) => {
              if (!freehandMode || freehandPoints.length === 0) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const fx = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
              const fy = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
              setFreehandPoints((prev) => [...prev, { x: fx, y: fy }]);
            }}
            onPointerUp={() => {
              if (!freehandMode || freehandPoints.length < 2 || !host.onCodeChange) {
                setFreehandPoints([]);
                return;
              }
              const coords = computed.network?.coordinates ?? [];
              let minX = 0;
              let spanX = 1000;
              let maxY = 1000;
              let spanY = 1000;
              if (coords.length >= 2) {
                minX = Math.min(...coords.map((c) => c.x));
                const maxX = Math.max(...coords.map((c) => c.x));
                const minY = Math.min(...coords.map((c) => c.y));
                maxY = Math.max(...coords.map((c) => c.y));
                spanX = Math.max(100, maxX - minX);
                spanY = Math.max(100, maxY - minY);
              }
              const worldPts = freehandPoints.map((pt) => ({
                x: Math.round(minX + pt.x * spanX),
                y: Math.round(maxY - pt.y * spanY),
              }));
              const updated = diagramBackend.applyEdit(code, {
                type: "addFreehandPipe",
                points: worldPts,
              });
              setFreehandPoints([]);
              setFreehandMode(false);
              host.onCodeChange(updated);
            }}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              const compId = e.dataTransfer.getData("application/x-epanet-component");
              if (!compId || !host.onCodeChange) return;
              e.preventDefault();
              const rect = e.currentTarget.getBoundingClientRect();
              const fx = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
              const fy = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
              const coords = computed.network?.coordinates ?? [];
              let x = Math.round(fx * 1000);
              let y = Math.round((1 - fy) * 1000);
              if (coords.length >= 2) {
                let minX = Number.POSITIVE_INFINITY;
                let maxX = Number.NEGATIVE_INFINITY;
                let minY = Number.POSITIVE_INFINITY;
                let maxY = Number.NEGATIVE_INFINITY;
                for (const c of coords) {
                  if (c.x < minX) minX = c.x;
                  if (c.x > maxX) maxX = c.x;
                  if (c.y < minY) minY = c.y;
                  if (c.y > maxY) maxY = c.y;
                }
                const spanX = Math.max(100, maxX - minX);
                const spanY = Math.max(100, maxY - minY);
                x = Math.round(minX + fx * spanX);
                y = Math.round(maxY - fy * spanY);
              }
              const prefix = compId.includes("Reservoir") ? "R" : compId.includes("Tank") ? "T" : "J";
              const uniqueId = nextUniqueEpanetId(code, prefix);
              const updated = diagramBackend.applyEdit(code, {
                type: "add",
                componentId: compId,
                id: uniqueId,
                x,
                y,
              });
              host.onCodeChange(updated);
            }}
          >
            <PanelSvgStage
              svg={svg}
              canvasTheme={canvasTheme}
              onToggleCanvasTheme={() =>
                setCanvasThemeOverride((prev) => ((prev ?? colorMode) === "dark" ? "light" : "dark"))
              }
              onCursorWorldMove={(x, y) => setCursorXY({ x, y })}
              onSelectEntity={(ent) => {
                if (ent.id) setSelectedEntityId(ent.id);
              }}
              onRevealLine={host.onRevealLine}
              hudExtra={
                <div
                  style={{
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                    maxHeight: "calc(100% - 16px)",
                    overflowY: "auto",
                  }}
                >
                  <PanelLegend
                    title={thematicMode === "diameter" ? "Diameter (mm)" : "Pressure (m)"}
                    items={
                      thematicMode === "diameter"
                        ? [
                            { label: "< 150", color: "#38bdf8" },
                            { label: "150 – 200", color: "#22c55e" },
                            { label: "200 – 300", color: "#eab308" },
                            { label: ">= 300", color: "#f97316" },
                          ]
                        : [
                            { label: "< 14 (Low)", color: "#ef4444" },
                            { label: "14 – 30", color: "#f59e0b" },
                            { label: "30 – 60", color: "#22c55e" },
                            { label: "> 60 (High)", color: "#3b82f6" },
                          ]
                    }
                  />
                  <PanelLayerList
                    layers={[
                      { id: "junctions", label: "Junctions", checked: visibleLayers.junctions },
                      { id: "tanks", label: "Tanks / Res", checked: visibleLayers.tanks },
                      { id: "pumps", label: "Pumps", checked: visibleLayers.pumps },
                      { id: "valves", label: "Valves", checked: visibleLayers.valves },
                      { id: "labels", label: "Labels", checked: visibleLayers.labels },
                      { id: "basemap", label: "Basemap", checked: visibleLayers.basemap },
                    ]}
                    onToggle={(id) =>
                      setVisibleLayers((prev) => ({
                        ...prev,
                        [id]: !prev[id as keyof typeof prev],
                      }))
                    }
                  />
                </div>
              }
              statusBar={`${computed.network?.options.units ?? "LPS"} · ${computed.network?.options.headloss ?? "H-W"} · ${computed.network?.options.demandModel ?? "DDA"} · ${epsResult ? "Results Current" : "Ready"}${compareMode && baseEpsResult && epsResult ? ` · ΔMinP: ${(epsResult.minSystemPressure - baseEpsResult.minSystemPressure).toFixed(2)}m · ΔEnergy: ${(epsResult.totalEnergyKwh - baseEpsResult.totalEnergyKwh).toFixed(0)}kWh` : ""}${selectedEntityId ? ` · Selected: ${selectedEntityId}` : ""}${surgeResult ? ` · MOC Peak: ${surgeResult.peakSystemHeadM.toFixed(1)}m` : ""}${cursorXY ? ` · X: ${cursorXY.x.toFixed(0)}, Y: ${cursorXY.y.toFixed(0)}` : ""}`}
              emptyMessage={computed.error ?? "Load an EPANET (.epanet / .net / .inp) network file."}
            />
          </div>
        </>
      )}

      {activeTab === "simulation" && (
        <div style={{ padding: "0.75rem" }}>
          <PanelKpiStrip
            items={[
              { label: "Total Energy", value: `${(epsResult?.totalEnergyKwh ?? 0).toFixed(1)} kWh`, tone: "info" },
              { label: "Min Pressure", value: `${(epsResult?.minSystemPressure ?? 0).toFixed(2)} m` },
              { label: "Max Pressure", value: `${(epsResult?.maxSystemPressure ?? 0).toFixed(2)} m` },
              { label: "Critical Nodes", value: epsResult?.criticalJunctions.length ?? 0 },
            ]}
          />
          <PanelDataGrid
            rows={junctions}
            columns={[
              { key: "id", label: "Junction", mono: true, render: (j) => <strong>{j.id}</strong> },
              {
                key: "head",
                label: `Head (t=${(activeEpsStep?.timeHours ?? 0).toFixed(1)}h)`,
                align: "right",
                mono: true,
                render: (j) => (activeEpsStep?.nodeHeads.get(j.id) ?? 0).toFixed(2),
              },
              {
                key: "pressure",
                label: "Pressure (m)",
                align: "right",
                mono: true,
                render: (j) => (activeEpsStep?.nodePressures.get(j.id) ?? 0).toFixed(2),
              },
            ]}
            rowKey={(j, idx) => `${j.id}-${idx}`}
            emptyMessage="Run EPS simulation to view nodal trajectories."
          />
        </div>
      )}

      {activeTab === "table" && (
        <div style={{ padding: "0.75rem" }}>
          <div style={{ display: "flex", gap: "0.5rem", marginBottom: "0.5rem", alignItems: "center" }}>
            <span style={{ fontSize: "0.8rem", fontWeight: 600 }}>Section:</span>
            <select
              value={flexSection}
              onChange={(e) => setFlexSection(e.target.value)}
              aria-label="Data Table Section"
              style={selectStyle}
            >
              {Object.keys(EPANET_SECTIONS).map((sec) => (
                <option key={sec} value={sec}>
                  [{sec}]
                </option>
              ))}
            </select>
          </div>
          {(() => {
            const slab = computed.arena?.slabs.get(flexSection);
            if (!slab || slab.rowCount === 0) {
              return <div style={{ opacity: 0.7, fontSize: "0.85rem" }}>No rows in [{flexSection}].</div>;
            }
            const colNames = [...slab.strCols.keys(), ...slab.f64Cols.keys(), ...slab.i32Cols.keys()];
            const rows = Array.from({ length: slab.rowCount }, (_, i) => {
              const r: Record<string, string | number> = { __idx: i };
              for (const k of slab.strCols.keys()) r[k] = slab.strCols.get(k)![i] ?? "";
              for (const k of slab.f64Cols.keys()) r[k] = slab.f64Cols.get(k)![i] ?? 0;
              for (const k of slab.i32Cols.keys()) r[k] = slab.i32Cols.get(k)![i] ?? 0;
              return r;
            });
            const cols: PanelDataGridColumn<Record<string, string | number>>[] = colNames.map((c) => ({
              key: c,
              label: c,
              mono: true,
              align: slab.f64Cols.has(c) || slab.i32Cols.has(c) ? "right" : "left",
              render: (row) => {
                const rawVal = String(row[c] ?? "");
                if (!host.onCodeChange) return rawVal;
                const rowIndex = Number(row["__idx"] ?? 0);
                return (
                  <input
                    key={`${flexSection}-${rowIndex}-${c}-${rawVal}`}
                    type="text"
                    defaultValue={rawVal}
                    aria-label={`${flexSection}-${rowIndex}-${c}`}
                    style={{
                      width: "100%",
                      minWidth: "60px",
                      background: "transparent",
                      color: "inherit",
                      border: "1px solid transparent",
                      fontFamily: "monospace",
                      textAlign: slab.f64Cols.has(c) || slab.i32Cols.has(c) ? "right" : "left",
                    }}
                    onBlur={(e) => {
                      const nextVal = e.target.value.trim();
                      if (nextVal !== "" && nextVal !== rawVal) {
                        const updated = diagramBackend.applyEdit(code, {
                          type: "updateProperty",
                          section: flexSection,
                          rowIndex,
                          column: c,
                          value: nextVal,
                        });
                        host.onCodeChange?.(updated);
                      }
                    }}
                  />
                );
              },
            }));
            return (
              <PanelDataGrid
                rows={rows}
                columns={cols}
                rowKey={(r) => String(r["__idx"])}
                pageSize={Math.max(rows.length, 100)}
              />
            );
          })()}
        </div>
      )}

      {activeTab === "junctions" && (
        <PanelDataGrid
          rows={junctions}
          columns={junctionColumns}
          rowKey={(j, idx) => `${j.id}-${idx}`}
          searchPlaceholder="Filter junctions by ID or elevation…"
          emptyMessage="No junctions parsed."
        />
      )}

      {activeTab === "pipes" && (
        <PanelDataGrid
          rows={pipes}
          columns={pipeColumns}
          rowKey={(p, idx) => `${p.id}-${idx}`}
          searchPlaceholder="Filter pipes by ID or connected nodes…"
          emptyMessage="No pipes parsed."
        />
      )}
    </PanelShell>
  );
};

export default EpanetPanel;
