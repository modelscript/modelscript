// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  PanelButton,
  PanelDataGrid,
  PanelKpiStrip,
  PanelShell,
  PanelTabBar,
  PanelToolbar,
  type LanguagePanelProps,
  type PanelDataGridColumn,
  type PanelKpiItem,
} from "@modelscript/design-tokens/panel";
import React, { useMemo, useState } from "react";
import {
  extractIfcSummary,
  type IfcSummary,
  type IfcSummaryElement,
  type IfcSummaryMepConnection,
  type IfcSummaryPropertySet,
  type IfcSummarySpatialNode,
} from "../diagram.js";
import { indexIfcDocument } from "../indexing.js";
import { compileIfcDocument, sliceAllDocumentFloorplans } from "../tessellator.js";
import type { IfcFloorplanSlice, IfcSerializedMesh } from "../types.js";

type IfcTabId = "spatial" | "elements" | "properties" | "mep" | "floorplan" | "3d";

interface ProjectedFace {
  meshId: number;
  name: string;
  ifcType: string;
  points: string;
  fill: string;
  opacity: number;
  depth: number;
}

function projectIsoPoint(
  x: number,
  y: number,
  z: number,
  cx: number,
  cy: number,
  cz: number,
  cosAz: number,
  sinAz: number,
  cosEl: number,
  sinEl: number,
): [number, number, number] {
  const dx = x - cx;
  const dy = y - cy;
  const dz = z - cz;
  const rx = dx * cosAz - dy * sinAz;
  const ry = dx * sinAz + dy * cosAz;
  const sy = ry * sinEl - dz * cosEl;
  const depth = ry * cosEl + dz * sinEl;
  return [rx, sy, depth];
}

function segmentColorForType(ifcType: string): string {
  const u = ifcType.toUpperCase();
  if (u.includes("DOOR")) return "#f59e0b";
  if (u.includes("WINDOW")) return "#38bdf8";
  if (u.includes("COLUMN") || u.includes("BEAM")) return "#f43f5e";
  return "var(--ms-brand, #60a5fa)";
}

export const IfcPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<IfcTabId>("spatial");
  const [selectedStoreyId, setSelectedStoreyId] = useState<number | "all">("all");
  const [selectedElementId, setSelectedElementId] = useState<number | null>(null);
  const [azimuthDeg, setAzimuthDeg] = useState<number>(35);
  const [elevationDeg, setElevationDeg] = useState<number>(28);

  const computed = useMemo<{ summary: IfcSummary | null; error?: string | undefined }>(() => {
    if (!code.trim()) return { summary: null };
    try {
      return { summary: extractIfcSummary(code) };
    } catch (err) {
      return { summary: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const geometryState = useMemo<{
    meshes: IfcSerializedMesh[];
    floorplans: IfcFloorplanSlice[];
    error?: string | undefined;
  } | null>(() => {
    if (activeTab !== "floorplan" && activeTab !== "3d") return null;
    if (!code.trim()) return { meshes: [], floorplans: [] };
    try {
      const docIndex = indexIfcDocument(code);
      const meshes = compileIfcDocument(docIndex, { includeSpaces: activeTab === "floorplan" });
      const floorplans = sliceAllDocumentFloorplans(docIndex, meshes);
      return { meshes, floorplans };
    } catch (err) {
      return { meshes: [], floorplans: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code, activeTab]);

  const summary = computed.summary;
  const title = (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) || "ISO 16739 IFC BIM Inspector";

  const spatialRows = summary?.spatialNodes ?? [];
  const elementRows = summary?.elements ?? [];
  const psetRows = summary?.propertySets ?? [];
  const mepSystems = summary?.mepSystems ?? [];
  const mepConnections = summary?.mepConnections ?? [];

  const spatialColumns = useMemo<PanelDataGridColumn<IfcSummarySpatialNode>[]>(
    () => [
      {
        key: "rawId",
        label: "Entity ID",
        mono: true,
        sortValue: (r) => r.id,
        render: (r) => <span style={{ color: "var(--ms-brand)" }}>{r.rawId}</span>,
      },
      {
        key: "ifcType",
        label: "IFC Class",
        mono: true,
        sortValue: (r) => r.ifcType,
        render: (r) => <span>{r.ifcType}</span>,
      },
      {
        key: "name",
        label: "Spatial Node",
        sortValue: (r) => r.name,
        render: (r) => (
          <span style={{ paddingLeft: `${r.depth * 14}px`, display: "inline-block" }}>
            {r.depth > 0 ? "↳ " : ""}
            <strong>{r.name}</strong>
          </span>
        ),
      },
      {
        key: "elevationM",
        label: "Elevation",
        align: "right",
        mono: true,
        sortValue: (r) => r.elevationM ?? -9999,
        render: (r) => (
          <span style={{ color: "var(--ms-text-2)" }}>
            {r.elevationM !== undefined ? `${r.elevationM.toFixed(2)} m` : "—"}
          </span>
        ),
      },
      {
        key: "containedCount",
        label: "Contained",
        align: "right",
        mono: true,
        sortValue: (r) => r.containedCount,
        render: (r) => <span>{r.containedCount}</span>,
      },
    ],
    [],
  );

  const elementColumns = useMemo<PanelDataGridColumn<IfcSummaryElement>[]>(
    () => [
      {
        key: "rawId",
        label: "Entity ID",
        mono: true,
        sortValue: (r) => r.id,
        render: (r) => <span style={{ color: "var(--ms-brand)" }}>{r.rawId}</span>,
      },
      {
        key: "category",
        label: "Domain",
        sortValue: (r) => r.category,
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.category}</span>,
      },
      {
        key: "ifcType",
        label: "IFC Class",
        mono: true,
        sortValue: (r) => r.ifcType,
        render: (r) => <span>{r.ifcType}</span>,
      },
      {
        key: "name",
        label: "Name / Tag",
        sortValue: (r) => r.name,
        render: (r) => (
          <span>
            <strong>{r.name}</strong>
            {r.tag ? <span style={{ color: "var(--ms-text-2)", marginLeft: "6px" }}>[{r.tag}]</span> : null}
          </span>
        ),
      },
      {
        key: "storeyName",
        label: "Storey",
        sortValue: (r) => r.storeyName ?? "",
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.storeyName || "—"}</span>,
      },
    ],
    [],
  );

  const propertyColumns = useMemo<PanelDataGridColumn<IfcSummaryPropertySet>[]>(
    () => [
      {
        key: "rawId",
        label: "Entity ID",
        mono: true,
        sortValue: (r) => r.id,
        render: (r) => <span style={{ color: "var(--ms-brand)" }}>{r.rawId}</span>,
      },
      {
        key: "kind",
        label: "Kind",
        mono: true,
        sortValue: (r) => r.kind,
        render: (r) => <span>{r.kind}</span>,
      },
      {
        key: "name",
        label: "Set Name",
        sortValue: (r) => r.name,
        render: (r) => <strong>{r.name}</strong>,
      },
      {
        key: "entries",
        label: "Properties / Quantities",
        sortValue: (r) => r.entries.map((e) => `${e.name}=${e.value}`).join("; "),
        render: (r) => (
          <span style={{ color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)" }}>
            {r.entries.map((e) => `${e.name}: ${e.value}`).join(" · ") || "—"}
          </span>
        ),
      },
      {
        key: "ownerElements",
        label: "Assigned To",
        sortValue: (r) => r.ownerElements.join(", "),
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.ownerElements.join(", ") || "—"}</span>,
      },
    ],
    [],
  );

  const mepColumns = useMemo<PanelDataGridColumn<IfcSummaryMepConnection>[]>(
    () => [
      {
        key: "rawId",
        label: "Rel ID",
        mono: true,
        sortValue: (r) => r.relId,
        render: (r) => <span style={{ color: "var(--ms-brand)" }}>{r.rawId}</span>,
      },
      {
        key: "systemName",
        label: "System",
        sortValue: (r) => r.systemName ?? "",
        render: (r) => <span>{r.systemName || "—"}</span>,
      },
      {
        key: "from",
        label: "Source Element / Port",
        sortValue: (r) => `${r.fromElementName} ${r.fromPortName}`,
        render: (r) => (
          <span>
            <strong>{r.fromElementName}</strong>{" "}
            <span style={{ color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)" }}>
              ({r.fromPortName} · {r.fromFlow})
            </span>
          </span>
        ),
      },
      {
        key: "to",
        label: "Target Element / Port",
        sortValue: (r) => `${r.toElementName} ${r.toPortName}`,
        render: (r) => (
          <span>
            <strong>{r.toElementName}</strong>{" "}
            <span style={{ color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)" }}>
              ({r.toPortName} · {r.toFlow})
            </span>
          </span>
        ),
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Schema", value: summary?.schema ?? "IFC4", tone: "info" },
      { label: "Storeys", value: summary?.storeys.length ?? 0 },
      { label: "Elements", value: elementRows.length, tone: "info" },
      { label: "Psets / Qtos", value: psetRows.length, tone: psetRows.length > 0 ? "success" : undefined },
      { label: "MEP Links", value: mepConnections.length },
    ],
    [summary, elementRows.length, psetRows.length, mepConnections.length],
  );

  const activeFloorplan = useMemo<IfcFloorplanSlice | null>(() => {
    const slices = geometryState?.floorplans;
    if (!slices || slices.length === 0) return null;
    if (selectedStoreyId !== "all") {
      const found = slices.find((s) => s.storeyId === selectedStoreyId);
      if (found) return found;
    }
    return slices[0] ?? null;
  }, [geometryState, selectedStoreyId]);

  const floorplanViewBox = useMemo<string>(() => {
    if (!activeFloorplan) return "-5 -5 10 10";
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const seg of activeFloorplan.segments) {
      minX = Math.min(minX, seg.x1, seg.x2);
      minY = Math.min(minY, seg.y1, seg.y2);
      maxX = Math.max(maxX, seg.x1, seg.x2);
      maxY = Math.max(maxY, seg.y1, seg.y2);
    }
    for (const sp of activeFloorplan.spaces) {
      for (const [px, py] of sp.polygon) {
        minX = Math.min(minX, px);
        minY = Math.min(minY, py);
        maxX = Math.max(maxX, px);
        maxY = Math.max(maxY, py);
      }
    }
    if (!Number.isFinite(minX)) return "-5 -5 10 10";
    const spanX = Math.max(1, maxX - minX);
    const spanY = Math.max(1, maxY - minY);
    const pad = Math.max(spanX, spanY) * 0.1;
    return `${minX - pad} ${minY - pad} ${spanX + pad * 2} ${spanY + pad * 2}`;
  }, [activeFloorplan]);

  const isoScene = useMemo<{ faces: ProjectedFace[]; viewBox: string; meshCount: number }>(() => {
    if (activeTab !== "3d" || !geometryState || geometryState.meshes.length === 0) {
      return { faces: [], viewBox: "-10 -10 20 20", meshCount: 0 };
    }
    const visible =
      selectedStoreyId === "all"
        ? geometryState.meshes
        : geometryState.meshes.filter((m) => m.storeyId === selectedStoreyId);
    if (visible.length === 0) {
      return { faces: [], viewBox: "-10 -10 20 20", meshCount: 0 };
    }

    let minX = Infinity,
      minY = Infinity,
      minZ = Infinity,
      maxX = -Infinity,
      maxY = -Infinity,
      maxZ = -Infinity;
    for (const m of visible) {
      minX = Math.min(minX, m.aabb.min[0]);
      minY = Math.min(minY, m.aabb.min[1]);
      minZ = Math.min(minZ, m.aabb.min[2]);
      maxX = Math.max(maxX, m.aabb.max[0]);
      maxY = Math.max(maxY, m.aabb.max[1]);
      maxZ = Math.max(maxZ, m.aabb.max[2]);
    }
    const cx = (minX + maxX) * 0.5;
    const cy = (minY + maxY) * 0.5;
    const cz = (minZ + maxZ) * 0.5;

    const az = (azimuthDeg * Math.PI) / 180;
    const el = (elevationDeg * Math.PI) / 180;
    const cosAz = Math.cos(az);
    const sinAz = Math.sin(az);
    const cosEl = Math.cos(el);
    const sinEl = Math.sin(el);

    const faces: ProjectedFace[] = [];
    let sxMin = Infinity,
      syMin = Infinity,
      sxMax = -Infinity,
      syMax = -Infinity;
    const maxTrisTotal = 8000;
    let totalTris = visible.reduce((acc, m) => acc + Math.floor(m.indices.length / 3), 0);
    const triStride = totalTris > maxTrisTotal ? Math.ceil(totalTris / maxTrisTotal) : 1;
    totalTris = 0;

    for (const m of visible) {
      const r = Math.round(m.color[0] * 255);
      const g = Math.round(m.color[1] * 255);
      const b = Math.round(m.color[2] * 255);
      const fill = `rgb(${r}, ${g}, ${b})`;
      const opacity = m.opacity ?? 0.92;

      for (let i = 0; i + 2 < m.indices.length; i += 3 * triStride) {
        const i0 = m.indices[i]! * 3;
        const i1 = m.indices[i + 1]! * 3;
        const i2 = m.indices[i + 2]! * 3;
        const p0 = projectIsoPoint(
          m.vertices[i0]!,
          m.vertices[i0 + 1]!,
          m.vertices[i0 + 2]!,
          cx,
          cy,
          cz,
          cosAz,
          sinAz,
          cosEl,
          sinEl,
        );
        const p1 = projectIsoPoint(
          m.vertices[i1]!,
          m.vertices[i1 + 1]!,
          m.vertices[i1 + 2]!,
          cx,
          cy,
          cz,
          cosAz,
          sinAz,
          cosEl,
          sinEl,
        );
        const p2 = projectIsoPoint(
          m.vertices[i2]!,
          m.vertices[i2 + 1]!,
          m.vertices[i2 + 2]!,
          cx,
          cy,
          cz,
          cosAz,
          sinAz,
          cosEl,
          sinEl,
        );
        sxMin = Math.min(sxMin, p0[0], p1[0], p2[0]);
        syMin = Math.min(syMin, p0[1], p1[1], p2[1]);
        sxMax = Math.max(sxMax, p0[0], p1[0], p2[0]);
        syMax = Math.max(syMax, p0[1], p1[1], p2[1]);
        faces.push({
          meshId: m.id,
          name: m.name,
          ifcType: m.ifcType,
          points: `${p0[0].toFixed(3)},${p0[1].toFixed(3)} ${p1[0].toFixed(3)},${p1[1].toFixed(3)} ${p2[0].toFixed(3)},${p2[1].toFixed(3)}`,
          fill,
          opacity,
          depth: (p0[2] + p1[2] + p2[2]) / 3,
        });
        totalTris++;
      }
    }

    faces.sort((a, b) => a.depth - b.depth);
    if (!Number.isFinite(sxMin)) return { faces: [], viewBox: "-10 -10 20 20", meshCount: visible.length };
    const spanX = Math.max(1, sxMax - sxMin);
    const spanY = Math.max(1, syMax - syMin);
    const pad = Math.max(spanX, spanY) * 0.1;
    return {
      faces,
      viewBox: `${sxMin - pad} ${syMin - pad} ${spanX + pad * 2} ${spanY + pad * 2}`,
      meshCount: visible.length,
    };
  }, [activeTab, geometryState, selectedStoreyId, azimuthDeg, elevationDeg]);

  const selectedElementLabel = useMemo(() => {
    if (selectedElementId === null) return null;
    const fromMesh = geometryState?.meshes.find((m) => m.id === selectedElementId);
    if (fromMesh) return `#${fromMesh.id} ${fromMesh.ifcType} — ${fromMesh.name}`;
    const fromRow = elementRows.find((e) => e.id === selectedElementId);
    if (fromRow) return `${fromRow.rawId} ${fromRow.ifcType} — ${fromRow.name}`;
    return `#${selectedElementId}`;
  }, [selectedElementId, geometryState, elementRows]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={summary ? `${summary.fileName} · ${summary.entityCount} entities` : "ISO 16739 IFC BIM"}
        badge={
          computed.error ? { label: "Parse Error", tone: "danger" } : { label: summary?.schema || "IFC", tone: "info" }
        }
        actions={
          mode === "artifact" && host.openInModelScriptEditor && code ? (
            <PanelButton
              variant="primary"
              onClick={() => host.openInModelScriptEditor?.(code, dialect || "ifc", title)}
            >
              Open in Editor
            </PanelButton>
          ) : undefined
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<IfcTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "spatial", label: "Spatial Tree", count: spatialRows.length },
          { id: "elements", label: "Elements", count: elementRows.length },
          { id: "properties", label: "Properties & Qtos", count: psetRows.length },
          { id: "mep", label: "MEP Systems", count: mepSystems.length + mepConnections.length },
          { id: "floorplan", label: "2D Floorplan", count: summary?.storeys.length ?? 0 },
          { id: "3d", label: "3D View" },
        ]}
      />

      {activeTab === "spatial" && (
        <PanelDataGrid
          rows={spatialRows}
          columns={spatialColumns}
          rowKey={(r, idx) => `${r.rawId}-${idx}`}
          searchPlaceholder="Filter IfcProject / Storey / Space…"
          emptyMessage={computed.error ?? "No IFC spatial hierarchy nodes parsed."}
        />
      )}

      {activeTab === "elements" && (
        <PanelDataGrid
          rows={elementRows}
          columns={elementColumns}
          rowKey={(r, idx) => `${r.rawId}-${idx}`}
          searchPlaceholder="Filter walls, slabs, doors, windows, MEP…"
          emptyMessage={computed.error ?? "No IFC building or MEP elements parsed."}
        />
      )}

      {activeTab === "properties" && (
        <PanelDataGrid
          rows={psetRows}
          columns={propertyColumns}
          rowKey={(r, idx) => `${r.rawId}-${idx}`}
          searchPlaceholder="Filter Pset_* / Qto_* property sets…"
          emptyMessage={computed.error ?? "No IFCPROPERTYSET or IFCELEMENTQUANTITY entities found."}
        />
      )}

      {activeTab === "mep" && (
        <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
          {mepSystems.length > 0 && (
            <div
              style={{
                display: "flex",
                flexWrap: "wrap",
                gap: "8px",
                padding: "8px 12px",
                borderBottom: "1px solid var(--ms-border)",
                background: "var(--ms-bg-alt)",
              }}
            >
              {mepSystems.map((sys) => (
                <div
                  key={sys.rawId}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "1px solid var(--ms-border)",
                    background: "var(--ms-bg)",
                    fontSize: "12px",
                  }}
                >
                  <strong style={{ color: "var(--ms-brand)" }}>{sys.rawId}</strong> {sys.name}{" "}
                  <span style={{ color: "var(--ms-text-2)" }}>
                    ({sys.predefinedType ?? "SYSTEM"} · {sys.memberIds.length} members)
                  </span>
                </div>
              ))}
            </div>
          )}
          <PanelDataGrid
            rows={mepConnections}
            columns={mepColumns}
            rowKey={(r, idx) => `${r.rawId}-${idx}`}
            searchPlaceholder="Filter MEP port-to-port connections…"
            emptyMessage={computed.error ?? "No IFCRELCONNECTSPORTS MEP connections found."}
          />
        </div>
      )}

      {activeTab === "floorplan" && (
        <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              padding: "8px 12px",
              borderBottom: "1px solid var(--ms-border)",
              background: "var(--ms-bg-alt)",
              fontSize: "12px",
            }}
          >
            <label style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <span>Storey:</span>
              <select
                value={activeFloorplan?.storeyId ?? ""}
                onChange={(e) => setSelectedStoreyId(e.target.value ? Number(e.target.value) : "all")}
                style={{
                  background: "var(--ms-bg)",
                  color: "var(--ms-text)",
                  border: "1px solid var(--ms-border)",
                  borderRadius: "4px",
                  padding: "3px 8px",
                }}
              >
                {(geometryState?.floorplans ?? []).map((fp) => (
                  <option key={fp.storeyId} value={fp.storeyId}>
                    {fp.storeyName} ({fp.elevationM.toFixed(2)}m)
                  </option>
                ))}
              </select>
            </label>
            <span style={{ color: "var(--ms-text-2)" }}>
              {selectedElementLabel
                ? `Selected: ${selectedElementLabel}`
                : activeFloorplan
                  ? `${activeFloorplan.segments.length} segments · ${activeFloorplan.spaces.length} spaces`
                  : "No floorplan slices"}
            </span>
          </div>
          <div style={{ flex: 1, minHeight: 240, position: "relative", background: "var(--ms-bg)", padding: "8px" }}>
            {activeFloorplan && (activeFloorplan.segments.length > 0 || activeFloorplan.spaces.length > 0) ? (
              <svg
                viewBox={floorplanViewBox}
                style={{ width: "100%", height: "100%", transform: "scaleY(-1)" }}
                role="img"
                aria-label={`2D Floorplan for ${activeFloorplan.storeyName}`}
              >
                {activeFloorplan.spaces.map((sp) => {
                  const pts = sp.polygon.map((p) => `${p[0]},${p[1]}`).join(" ");
                  const isSelected = selectedElementId === sp.entityId;
                  return (
                    <g
                      key={`sp-${sp.entityId}`}
                      onClick={() => setSelectedElementId(sp.entityId)}
                      style={{ cursor: "pointer" }}
                    >
                      <polygon
                        points={pts}
                        fill={isSelected ? "rgba(96, 165, 250, 0.35)" : "rgba(56, 189, 248, 0.12)"}
                        stroke="rgba(56, 189, 248, 0.65)"
                        strokeWidth={0.04}
                      />
                      <g transform={`translate(${sp.centroid[0]}, ${sp.centroid[1]}) scale(1, -1)`}>
                        <text
                          textAnchor="middle"
                          fontSize={0.28}
                          fill="var(--ms-text, #e2e8f0)"
                          dominantBaseline="middle"
                        >
                          {sp.name} ({sp.areaM2.toFixed(1)}m²)
                        </text>
                      </g>
                    </g>
                  );
                })}
                {activeFloorplan.segments.map((seg, idx) => {
                  const isSelected = selectedElementId === seg.entityId;
                  return (
                    <line
                      key={`seg-${seg.entityId}-${idx}`}
                      x1={seg.x1}
                      y1={seg.y1}
                      x2={seg.x2}
                      y2={seg.y2}
                      stroke={isSelected ? "#facc15" : segmentColorForType(seg.ifcType)}
                      strokeWidth={isSelected ? 0.14 : 0.08}
                      strokeLinecap="round"
                      style={{ cursor: "pointer" }}
                      onClick={() => setSelectedElementId(seg.entityId)}
                    >
                      <title>{`${seg.ifcType}: ${seg.name ?? `#${seg.entityId}`}`}</title>
                    </line>
                  );
                })}
              </svg>
            ) : (
              <div style={{ color: "var(--ms-text-2)", padding: "24px", textAlign: "center" }}>
                {geometryState?.error ?? "No 2D floorplan geometry available for the selected storey."}
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === "3d" && (
        <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
          <div
            style={{
              display: "flex",
              flexWrap: "wrap",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              padding: "8px 12px",
              borderBottom: "1px solid var(--ms-border)",
              background: "var(--ms-bg-alt)",
              fontSize: "12px",
            }}
          >
            <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "12px" }}>
              <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <span>Storey:</span>
                <select
                  value={selectedStoreyId === "all" ? "all" : String(selectedStoreyId)}
                  onChange={(e) => setSelectedStoreyId(e.target.value === "all" ? "all" : Number(e.target.value))}
                  style={{
                    background: "var(--ms-bg)",
                    color: "var(--ms-text)",
                    border: "1px solid var(--ms-border)",
                    borderRadius: "4px",
                    padding: "3px 8px",
                  }}
                >
                  <option value="all">All Storeys</option>
                  {(summary?.storeys ?? []).map((st) => (
                    <option key={st.id} value={st.id}>
                      {st.name}
                    </option>
                  ))}
                </select>
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <span>Azimuth {azimuthDeg}°</span>
                <input
                  type="range"
                  min={-180}
                  max={180}
                  value={azimuthDeg}
                  onChange={(e) => setAzimuthDeg(Number(e.target.value))}
                />
              </label>
              <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <span>Elevation {elevationDeg}°</span>
                <input
                  type="range"
                  min={5}
                  max={85}
                  value={elevationDeg}
                  onChange={(e) => setElevationDeg(Number(e.target.value))}
                />
              </label>
              <PanelButton
                onClick={() => {
                  setAzimuthDeg(35);
                  setElevationDeg(28);
                  setSelectedElementId(null);
                }}
              >
                Reset View
              </PanelButton>
            </div>
            <span style={{ color: "var(--ms-text-2)" }}>
              {selectedElementLabel ? `Selected: ${selectedElementLabel}` : `${isoScene.meshCount} meshes`}
            </span>
          </div>
          <div style={{ flex: 1, minHeight: 260, background: "var(--ms-bg)", padding: "8px" }}>
            {isoScene.faces.length > 0 ? (
              <svg
                viewBox={isoScene.viewBox}
                style={{ width: "100%", height: "100%" }}
                role="img"
                aria-label="Interactive 3D IFC isometric projection"
              >
                {isoScene.faces.map((face, idx) => {
                  const isSelected = selectedElementId === face.meshId;
                  return (
                    <polygon
                      key={`f-${face.meshId}-${idx}`}
                      points={face.points}
                      fill={isSelected ? "#facc15" : face.fill}
                      fillOpacity={face.opacity}
                      stroke={isSelected ? "#ffffff" : "rgba(15, 23, 42, 0.35)"}
                      strokeWidth={0.03}
                      style={{ cursor: "pointer" }}
                      onClick={() => setSelectedElementId(face.meshId)}
                    >
                      <title>{`${face.ifcType}: ${face.name}`}</title>
                    </polygon>
                  );
                })}
              </svg>
            ) : (
              <div style={{ color: "var(--ms-text-2)", padding: "24px", textAlign: "center" }}>
                {geometryState?.error ?? "No 3D IFC solid representations found."}
              </div>
            )}
          </div>
        </div>
      )}
    </PanelShell>
  );
};

export default IfcPanel;
