// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  exportDrawingToDxf,
  exportDrawingToPdf,
  exportDrawingToSvg,
  generateDrawingSheet2D,
  type BrepSubShapeTopology,
  type DrawingSheet2D,
  type DrawingViewKind,
} from "@modelscript/cad";
import React, { useMemo, useState } from "react";
import type { CadComponent } from "./cad-viewer-helpers";

export interface DrawingSheetModalProps {
  readonly open: boolean;
  readonly dark: boolean;
  readonly components: readonly CadComponent[];
  readonly topologyByComponent: ReadonlyMap<string, BrepSubShapeTopology>;
  readonly onClose: () => void;
}

function triggerTextDownload(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

/**
 * Interactive 2D Associative Engineering Drawing Sheet viewer with Front/Top/Right/Iso
 * hidden-line views, overall auto-dimensions, and SVG / DXF / PDF export.
 */
export const DrawingSheetModal: React.FC<DrawingSheetModalProps> = ({
  open,
  dark,
  components,
  topologyByComponent,
  onClose,
}) => {
  const [scale, setScale] = useState<number>(1);
  const [includeHidden, setIncludeHidden] = useState<boolean>(true);
  const [views, setViews] = useState<DrawingViewKind[]>(["front", "top", "right", "iso"]);

  const primaryMeshComp = useMemo(
    () => components.find((c) => Boolean(c.proceduralMesh && c.proceduralMesh.vertices.length > 0)) ?? null,
    [components],
  );

  const sheet: DrawingSheet2D | null = useMemo(() => {
    if (!open || !primaryMeshComp?.proceduralMesh) return null;
    const pm = primaryMeshComp.proceduralMesh;
    const topo = pm.topology ?? topologyByComponent.get(primaryMeshComp.name);
    return generateDrawingSheet2D(
      {
        vertices: new Float32Array(pm.vertices),
        indices: new Uint32Array(pm.indices),
        normals: new Float32Array(pm.normals ?? []),
        faceTagIndices: new Uint32Array(Math.floor(pm.indices.length / 3)),
        tags: [],
        topology: topo,
      },
      topo,
      { title: primaryMeshComp.name, scale, views, includeHiddenLines: includeHidden },
    );
  }, [open, primaryMeshComp, topologyByComponent, scale, views, includeHidden]);

  const svgMarkup = useMemo(() => (sheet ? exportDrawingToSvg(sheet) : ""), [sheet]);

  if (!open) return null;

  const bg = dark ? "#0f172a" : "#ffffff";
  const fg = dark ? "#e2e8f0" : "#0f172a";
  const border = dark ? "rgba(255,255,255,0.16)" : "rgba(15,23,42,0.15)";

  return (
    <div
      data-testid="cad-drawing-sheet-modal"
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 60,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        background: "rgba(2, 6, 23, 0.72)",
        backdropFilter: "blur(6px)",
        padding: 20,
      }}
    >
      <div
        style={{
          width: "min(960px, 100%)",
          height: "min(680px, 100%)",
          display: "flex",
          flexDirection: "column",
          borderRadius: 12,
          background: bg,
          color: fg,
          border: `1px solid ${border}`,
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            padding: "10px 14px",
            borderBottom: `1px solid ${border}`,
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <span style={{ fontWeight: 700, fontSize: 13 }}>2D Engineering Drawing Sheet</span>
          <div style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5 }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              Scale
              <select
                value={String(scale)}
                onChange={(e) => setScale(Number.parseFloat(e.target.value) || 1)}
                style={{ padding: "2px 6px", borderRadius: 5, border: `1px solid ${border}` }}
              >
                <option value="0.5">1:2</option>
                <option value="1">1:1</option>
                <option value="2">2:1</option>
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
              <input type="checkbox" checked={includeHidden} onChange={(e) => setIncludeHidden(e.target.checked)} />
              Hidden Lines
            </label>
            {(["front", "top", "right", "iso", "section"] as const).map((v) => {
              const active = views.includes(v);
              return (
                <button
                  key={v}
                  type="button"
                  onClick={() =>
                    setViews((prev) =>
                      prev.includes(v) ? (prev.length > 1 ? prev.filter((x) => x !== v) : prev) : [...prev, v],
                    )
                  }
                  style={{
                    padding: "2px 7px",
                    borderRadius: 5,
                    border: `1px solid ${active ? "#0284c7" : border}`,
                    background: active ? "rgba(2,132,199,0.16)" : "transparent",
                    color: fg,
                    cursor: "pointer",
                    textTransform: "uppercase",
                    fontSize: 10.5,
                  }}
                >
                  {v}
                </button>
              );
            })}
            {sheet && (
              <>
                <button
                  type="button"
                  onClick={() => triggerTextDownload(`${sheet.title}.svg`, svgMarkup, "image/svg+xml")}
                  style={{
                    padding: "3px 8px",
                    borderRadius: 6,
                    border: "none",
                    background: "#0284c7",
                    color: "#fff",
                    cursor: "pointer",
                    fontWeight: 600,
                  }}
                >
                  SVG
                </button>
                <button
                  type="button"
                  onClick={() =>
                    triggerTextDownload(`${sheet.title}.dxf`, exportDrawingToDxf(sheet), "application/dxf")
                  }
                  style={{
                    padding: "3px 8px",
                    borderRadius: 6,
                    border: "none",
                    background: "#059669",
                    color: "#fff",
                    cursor: "pointer",
                    fontWeight: 600,
                  }}
                >
                  DXF
                </button>
                <button
                  type="button"
                  onClick={() =>
                    triggerTextDownload(`${sheet.title}.pdf`, exportDrawingToPdf(sheet), "application/pdf")
                  }
                  style={{
                    padding: "3px 8px",
                    borderRadius: 6,
                    border: "none",
                    background: "#7c3aed",
                    color: "#fff",
                    cursor: "pointer",
                    fontWeight: 600,
                  }}
                >
                  PDF
                </button>
              </>
            )}
            <button
              type="button"
              onClick={onClose}
              style={{
                padding: "3px 8px",
                borderRadius: 6,
                border: `1px solid ${border}`,
                background: "transparent",
                color: fg,
                cursor: "pointer",
              }}
            >
              Close
            </button>
          </div>
        </div>

        <div
          style={{
            flex: 1,
            overflow: "auto",
            padding: 14,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background: "#e2e8f0",
          }}
        >
          {svgMarkup ? (
            <div
              style={{
                width: "100%",
                maxWidth: 860,
                boxShadow: "0 12px 32px rgba(0,0,0,0.22)",
                borderRadius: 4,
                overflow: "hidden",
              }}
              dangerouslySetInnerHTML={{ __html: svgMarkup }}
            />
          ) : (
            <span style={{ color: "#334155", fontSize: 13 }}>
              No evaluated solid mesh available for 2D drawing projection.
            </span>
          )}
        </div>
      </div>
    </div>
  );
};
