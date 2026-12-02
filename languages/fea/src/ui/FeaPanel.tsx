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
import { parseFeaDeck } from "../dialects/index.js";
import type { FeaBoundaryEntry, FeaCloadEntry, FeaModelData, FeaStep } from "../types.js";

type FeaTabId = "mesh" | "materials" | "boundaries" | "steps";

function detectFeaDialect(code: string, dialect?: string, documentUri?: string): "bdf" | "inp" {
  // Explicit Abaqus / CalculiX .inp section cards
  if (
    /^\s*\*(?:NODE|ELEMENT|MATERIAL|STEP|BOUNDARY|CLOAD|DLOAD|HEADING|NSET|ELSET|ELASTIC|DENSITY|PLASTIC|EXPANSION|STATIC|FREQUENCY|BUCKLE|DYNAMIC|SOLID\s+SECTION|SHELL\s+SECTION|BEAM\s+SECTION|INCLUDE)\b/im.test(
      code,
    )
  ) {
    return "inp";
  }

  // Explicit Nastran .bdf / .dat Bulk Data & Executive/Case Control cards
  if (
    /^\s*(?:BEGIN\s+BULK|CEND|SOL\s+\w+|GRID\*?|CQUAD4|CTRIA3|CTETRA|CHEXA|CPENTA|CBAR|CBEAM|CROD|CONROD|MAT1|PSHELL|PSOLID|SPC1?|FORCE)\b(?:\s|,|$)/im.test(
      code,
    )
  ) {
    return "bdf";
  }

  const hint = `${dialect ?? ""} ${documentUri ?? ""}`.toLowerCase();
  if (hint.includes("bdf") || hint.includes(".dat") || hint.includes("nastran")) {
    return "bdf";
  }
  return "inp";
}

function getElementEdgePairs(el: { nodes: number[]; family?: string | undefined; type: string }): [number, number][] {
  const n = el.nodes.length;
  if (n < 2) return [];
  if (n === 2) return [[0, 1]];
  if (n === 4 && (el.family === "solid" || el.type === "CTETRA" || el.type === "C3D4")) {
    return [
      [0, 1],
      [1, 2],
      [2, 0],
      [0, 3],
      [1, 3],
      [2, 3],
    ];
  }
  if (n === 8 && (el.family === "solid" || el.type === "CHEXA" || el.type === "C3D8")) {
    return [
      [0, 1],
      [1, 2],
      [2, 3],
      [3, 0],
      [4, 5],
      [5, 6],
      [6, 7],
      [7, 4],
      [0, 4],
      [1, 5],
      [2, 6],
      [3, 7],
    ];
  }
  const pairs: [number, number][] = [];
  for (let i = 0; i < n; i++) {
    pairs.push([i, (i + 1) % n]);
  }
  return pairs;
}

function normalizeFeaModel(model: FeaModelData, code: string): FeaModelData {
  if (model.dialect !== "bdf") return model;

  let heading = model.heading;
  if (!heading) {
    const titleMatch = /^\s*(?:TITLE|SUBTITLE)\s*=\s*(.+)$/im.exec(code);
    if (titleMatch?.[1]) {
      heading = titleMatch[1].trim();
    }
  }

  const boundaries: FeaBoundaryEntry[] = model.boundaries ? [...model.boundaries] : [];
  if (boundaries.length === 0) {
    const fallbackLine = model.boundaryLines?.[0];
    for (const nodeId of model.fixedNodes) {
      const dofSet = model.fixedDofs?.get(nodeId);
      const dofs = dofSet && dofSet.size > 0 ? Array.from(dofSet).sort((a, b) => a - b) : [1, 2, 3, 4, 5, 6];
      boundaries.push({
        target: nodeId,
        dofs,
        value: 0,
        line: model.nodeLines?.get(nodeId) ?? fallbackLine,
      });
    }
    if (model.prescribedDisplacements) {
      for (const [nodeId, dofMap] of model.prescribedDisplacements.entries()) {
        for (const [dof, val] of dofMap.entries()) {
          boundaries.push({
            target: nodeId,
            dofs: [dof],
            value: val,
            line: model.nodeLines?.get(nodeId) ?? fallbackLine,
          });
        }
      }
    }
  }

  const cloads: FeaCloadEntry[] = model.cloads ? [...model.cloads] : [];
  if (cloads.length === 0) {
    for (const [nodeId, vec] of model.nodalLoads.entries()) {
      for (let i = 0; i < 3; i++) {
        const mag = vec[i]!;
        if (mag !== 0) {
          cloads.push({
            target: nodeId,
            dof: i + 1,
            magnitude: mag,
            line: model.nodeLines?.get(nodeId),
          });
        }
      }
    }
  }

  const steps: FeaStep[] = model.steps ? [...model.steps] : [];
  if (steps.length === 0) {
    const lines = code.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const solMatch = /^\s*SOL\s+([A-Za-z0-9_]+)/i.exec(lines[i]!);
      if (solMatch?.[1]) {
        const solCode = solMatch[1].toUpperCase();
        let analysisType = `SOL ${solCode}`;
        let nlgeom = false;
        if (solCode === "101" || solCode === "SESTATIC") analysisType = "STATIC";
        else if (solCode === "103" || solCode === "SEMODES") analysisType = "FREQUENCY";
        else if (solCode === "105" || solCode === "SEBUCKL") analysisType = "BUCKLE";
        else if (solCode === "106" || solCode === "NLSTATIC") {
          analysisType = "STATIC";
          nlgeom = true;
        } else if (
          solCode === "108" ||
          solCode === "109" ||
          solCode === "111" ||
          solCode === "112" ||
          solCode === "SETRAN"
        ) {
          analysisType = "DYNAMIC";
        }
        steps.push({
          name: `SOL ${solCode}`,
          analysisType,
          nlgeom,
          line: i + 1,
        });
        break;
      }
    }
  }

  return {
    ...model,
    heading,
    boundaries,
    cloads,
    steps,
  };
}

function renderFeaIsometricSvg(
  model: FeaModelData,
  yawDeg: number,
  pitchDeg: number,
  colorMode: "dark" | "light",
): string {
  const nodes = Array.from(model.nodes.values());
  if (nodes.length === 0) return "";

  const isLight = colorMode === "light";
  const edgeStroke = isLight ? "#0284c7" : "#38bdf8";
  const neutralNodeFill = isLight ? "#64748b" : "#94a3b8";
  const legendTextFill = isLight ? "#475569" : "#94a3b8";

  const yaw = (yawDeg * Math.PI) / 180;
  const pitch = (pitchDeg * Math.PI) / 180;
  const cy = Math.cos(yaw);
  const sy = Math.sin(yaw);
  const cp = Math.cos(pitch);
  const sp = Math.sin(pitch);

  const projected = new Map<number, { sx: number; sy: number; depth: number }>();
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  for (const n of nodes) {
    const x1 = n.x * cy - n.z * sy;
    const z1 = n.x * sy + n.z * cy;
    const y2 = n.y * cp - z1 * sp;
    const z2 = n.y * sp + z1 * cp;
    projected.set(n.id, { sx: x1, sy: -y2, depth: z2 });
    if (x1 < minX) minX = x1;
    if (x1 > maxX) maxX = x1;
    if (-y2 < minY) minY = -y2;
    if (-y2 > maxY) maxY = -y2;
  }

  const width = 720;
  const height = 440;
  const pad = 48;
  const spanX = Math.max(1e-6, maxX - minX);
  const spanY = Math.max(1e-6, maxY - minY);
  const scale = Math.min((width - pad * 2) / spanX, (height - pad * 2) / spanY);
  const cx = (minX + maxX) / 2;
  const cyMid = (minY + maxY) / 2;
  const mapX = (x: number) => width / 2 + (x - cx) * scale;
  const mapY = (y: number) => height / 2 + (y - cyMid) * scale;

  const edgeLines: string[] = [];
  const seenEdges = new Set<string>();
  const elements = Array.from(model.elements.values()).slice(0, 1200);
  for (const el of elements) {
    const nids = el.nodes;
    for (const [ia, ib] of getElementEdgePairs(el)) {
      const a = nids[ia]!;
      const b = nids[ib]!;
      const key = a < b ? `${a}-${b}` : `${b}-${a}`;
      if (seenEdges.has(key)) continue;
      seenEdges.add(key);
      const pa = projected.get(a);
      const pb = projected.get(b);
      if (!pa || !pb) continue;
      const lineAttr = model.elementLines?.get(el.id);
      edgeLines.push(
        `<line x1="${mapX(pa.sx).toFixed(1)}" y1="${mapY(pa.sy).toFixed(1)}" x2="${mapX(pb.sx).toFixed(1)}" y2="${mapY(pb.sy).toFixed(1)}" stroke="${edgeStroke}" stroke-opacity="0.7" stroke-width="1.1"${lineAttr ? ` data-line="${lineAttr}"` : ""}/>`,
      );
    }
  }

  const nodeCircles: string[] = [];
  for (const n of nodes.slice(0, 800)) {
    const p = projected.get(n.id);
    if (!p) continue;
    const isFixed = model.fixedNodes.has(n.id);
    const hasLoad = model.nodalLoads.has(n.id);
    const fill = hasLoad ? "#f43f5e" : isFixed ? "#22c55e" : neutralNodeFill;
    const r = hasLoad || isFixed ? 4.2 : 2.1;
    const lineAttr = model.nodeLines?.get(n.id);
    nodeCircles.push(
      `<circle cx="${mapX(p.sx).toFixed(1)}" cy="${mapY(p.sy).toFixed(1)}" r="${r}" fill="${fill}"${lineAttr ? ` data-line="${lineAttr}"` : ""}><title>Node ${n.id} (${n.x}, ${n.y}, ${n.z})${isFixed ? " [FIXED]" : ""}${hasLoad ? " [LOAD]" : ""}</title></circle>`,
    );
  }

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="100%" height="100%" style="max-height:100%;">
  <rect width="${width}" height="${height}" fill="transparent"/>
  <g>${edgeLines.join("")}</g>
  <g>${nodeCircles.join("")}</g>
  <g font-family="ui-monospace, monospace" font-size="11" fill="${legendTextFill}">
    <circle cx="24" cy="24" r="4" fill="#22c55e"/><text x="34" y="28">Fixed BC (${model.fixedNodes.size})</text>
    <circle cx="150" cy="24" r="4" fill="#f43f5e"/><text x="160" y="28">Nodal Load (${model.nodalLoads.size})</text>
  </g>
</svg>`;
}

export const FeaPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  documentUri,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<FeaTabId>("mesh");
  const [yaw, setYaw] = useState(35);
  const [pitch, setPitch] = useState(25);

  const parsed = useMemo(() => {
    if (!code.trim()) return { model: null as FeaModelData | null, error: undefined as string | undefined };
    try {
      const detectedDialect = detectFeaDialect(code, dialect, documentUri);
      const rawModel = parseFeaDeck(code, detectedDialect);
      return { model: normalizeFeaModel(rawModel, code), error: undefined };
    } catch (err) {
      return { model: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code, dialect, documentUri]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    parsed.model?.heading ||
    (parsed.model?.dialect === "bdf" ? "FEA / Nastran Bulk Data Deck" : "FEA Structural Deck");

  const meshSvg = useMemo(() => {
    if (!parsed.model) return "";
    return renderFeaIsometricSvg(parsed.model, yaw, pitch, colorMode);
  }, [parsed.model, yaw, pitch, colorMode]);

  const materialRows = useMemo(
    () =>
      Array.from(parsed.model?.materials.values() ?? []).map((mat) => ({
        ...mat,
        line: parsed.model?.materialLines?.get(mat.name),
      })),
    [parsed.model],
  );
  type MaterialRow = (typeof materialRows)[number];

  const materialColumns = useMemo<PanelDataGridColumn<MaterialRow>[]>(
    () => [
      {
        key: "name",
        label: "Material",
        mono: true,
        sortValue: (m) => m.name,
        render: (m) => <strong>{m.name}</strong>,
      },
      {
        key: "E",
        label: "Young's E (Pa)",
        mono: true,
        align: "right",
        sortValue: (m) => m.E ?? -Infinity,
        render: (m) => m.E?.toExponential(3) ?? "—",
      },
      {
        key: "nu",
        label: "Poisson ν",
        mono: true,
        align: "right",
        sortValue: (m) => m.nu ?? -Infinity,
        render: (m) => m.nu ?? "—",
      },
      {
        key: "rho",
        label: "Density ρ",
        mono: true,
        align: "right",
        sortValue: (m) => m.rho ?? -Infinity,
        render: (m) => m.rho ?? "—",
      },
    ],
    [],
  );

  const boundaryRows = useMemo(() => {
    const bcs = (parsed.model?.boundaries ?? []).map((b, idx) => ({
      id: `bc-${idx}`,
      kind: "BC" as const,
      target: String(b.target),
      detail: `DOFs: [${b.dofs.join(", ")}] ${b.value !== undefined ? `= ${b.value}` : "(fixed)"}`,
      line: b.line,
    }));
    const cloads = (parsed.model?.cloads ?? []).map((c, idx) => ({
      id: `cload-${idx}`,
      kind: "CLOAD" as const,
      target: String(c.target),
      detail: `DOF ${c.dof} | Magnitude: ${c.magnitude}`,
      line: c.line,
    }));
    return [...bcs, ...cloads];
  }, [parsed.model]);
  type BoundaryRow = (typeof boundaryRows)[number];

  const boundaryColumns = useMemo<PanelDataGridColumn<BoundaryRow>[]>(
    () => [
      { key: "kind", label: "Kind", mono: true, sortValue: (r) => r.kind, render: (r) => <strong>{r.kind}</strong> },
      { key: "target", label: "Target", mono: true, sortValue: (r) => r.target, render: (r) => r.target },
      { key: "detail", label: "Specification", mono: true, sortValue: (r) => r.detail, render: (r) => r.detail },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const m = parsed.model;
    return [
      { label: "Nodes", value: m?.nodes.size ?? 0, tone: "info" },
      { label: "Elements", value: m?.elements.size ?? 0 },
      { label: "Materials", value: m?.materials.size ?? 0 },
      { label: "Fixed Nodes", value: m?.fixedNodes.size ?? 0, tone: "success" },
      {
        label: "Nodal Loads",
        value: m?.nodalLoads.size ?? 0,
        tone: (m?.nodalLoads.size ?? 0) > 0 ? "warning" : "neutral",
      },
    ];
  }, [parsed.model]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle={
          parsed.model?.dialect === "bdf"
            ? "Dialect: bdf (Nastran Bulk Data)"
            : parsed.model?.dialect
              ? `Dialect: ${parsed.model.dialect} (Abaqus / CalculiX)`
              : "FEA / CalculiX & Nastran"
        }
        badge={parsed.error ? { label: "Parse Error", tone: "danger" } : { label: "FEA", tone: "info" }}
        actions={
          <>
            {activeTab === "mesh" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("fea-mesh.svg", meshSvg, "image/svg+xml")}
                disabled={!meshSvg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "fea", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<FeaTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "mesh", label: "3D Mesh Preview" },
          { id: "materials", label: "Materials", count: parsed.model?.materials.size ?? 0 },
          {
            id: "boundaries",
            label: "BCs & Loads",
            count: (parsed.model?.boundaries?.length ?? 0) + (parsed.model?.cloads?.length ?? 0),
          },
          { id: "steps", label: "Analysis Steps", count: parsed.model?.steps?.length ?? 0 },
        ]}
      />

      {activeTab === "mesh" && (
        <>
          <div
            style={{
              display: "flex",
              alignItems: "center",
              gap: "12px",
              padding: "5px 12px",
              borderBottom: "1px solid var(--ms-border)",
              background: "var(--ms-bg-alt)",
              fontSize: "11px",
            }}
          >
            <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              Yaw {yaw}°
              <input type="range" min={-180} max={180} value={yaw} onChange={(e) => setYaw(Number(e.target.value))} />
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              Pitch {pitch}°
              <input type="range" min={-89} max={89} value={pitch} onChange={(e) => setPitch(Number(e.target.value))} />
            </label>
          </div>
          <PanelSvgStage
            svg={meshSvg}
            onRevealLine={host.onRevealLine}
            emptyMessage={
              parsed.error ??
              "Provide an Abaqus/CalculiX .inp deck (*NODE, *ELEMENT) or Nastran .bdf/.dat deck (GRID, CQUAD4/CTETRA)."
            }
          />
        </>
      )}

      {activeTab === "materials" && (
        <PanelDataGrid
          rows={materialRows}
          columns={materialColumns}
          rowKey={(m) => m.name}
          onRowClick={host.onRevealLine ? (m) => m.line && host.onRevealLine?.(m.line, m.name) : undefined}
          searchPlaceholder="Filter materials by name or property…"
          emptyMessage="No FEA materials defined."
        />
      )}

      {activeTab === "boundaries" && (
        <PanelDataGrid
          rows={boundaryRows}
          columns={boundaryColumns}
          rowKey={(r) => r.id}
          onRowClick={host.onRevealLine ? (r) => r.line && host.onRevealLine?.(r.line) : undefined}
          searchPlaceholder="Filter boundary constraints and nodal loads…"
          emptyMessage="No boundary constraints or concentrated loads defined."
        />
      )}

      {activeTab === "steps" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "8px",
          }}
        >
          {(parsed.model?.steps ?? []).length === 0 ? (
            <div style={{ color: "var(--ms-text-2)" }}>No *STEP or SOL analysis definitions found.</div>
          ) : (
            (parsed.model?.steps ?? []).map((st, idx) => {
              const clickable = Boolean(st.line && host.onRevealLine);
              return (
                <div
                  key={`step-${idx}`}
                  role={clickable ? "button" : undefined}
                  tabIndex={clickable ? 0 : undefined}
                  onClick={clickable ? () => host.onRevealLine?.(st.line!) : undefined}
                  onKeyDown={
                    clickable
                      ? (e) => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            host.onRevealLine?.(st.line!);
                          }
                        }
                      : undefined
                  }
                  style={{
                    padding: "8px 10px",
                    borderRadius: "6px",
                    background: "var(--ms-bg-alt)",
                    border: "1px solid var(--ms-border)",
                    cursor: clickable ? "pointer" : "default",
                  }}
                >
                  <div style={{ fontWeight: 600 }}>{st.name || `Step ${idx + 1}`}</div>
                  <div style={{ color: "var(--ms-text-2)", fontFamily: "var(--ms-font-mono)", marginTop: "2px" }}>
                    Type: {st.analysisType} {st.nlgeom ? "| NLGEOM=YES" : ""}
                  </div>
                </div>
              );
            })
          )}
        </div>
      )}
    </PanelShell>
  );
};

export default FeaPanel;
