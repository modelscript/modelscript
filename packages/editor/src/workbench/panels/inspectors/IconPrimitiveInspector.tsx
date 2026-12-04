// SPDX-License-Identifier: AGPL-3.0-or-later

import { ArrowDownIcon, ArrowUpIcon, TrashIcon } from "@primer/octicons-react";
import { IconButton } from "@primer/react";
import React from "react";
import { PrimerSelectMenu } from "../../components/PrimerSelectMenu";

export interface IconPrimitiveInspectorProps {
  primitiveIndex: number;
  totalPrimitives: number;
  primitive: Record<string, unknown>;
  onUpdate: (index: number, patch: Record<string, unknown>) => void;
  onDelete: (index: number) => void;
  onReorder: (fromIndex: number, toIndex: number) => void;
}

function rgbToHex(rgb?: unknown): string {
  if (!Array.isArray(rgb) || rgb.length < 3) return "#0891b2";
  const toHex = (n: unknown) =>
    Math.max(0, Math.min(255, Math.round(Number(n) || 0)))
      .toString(16)
      .padStart(2, "0");
  return `#${toHex(rgb[0])}${toHex(rgb[1])}${toHex(rgb[2])}`;
}

function hexToRgb(hex: string): [number, number, number] {
  const clean = hex.replace(/^#/, "");
  const full = clean.length === 3 ? clean.replace(/(.)/g, "$1$1") : clean;
  const num = Number.parseInt(full, 16);
  if (!Number.isFinite(num)) return [0, 0, 0];
  return [(num >> 16) & 255, (num >> 8) & 255, num & 255];
}

const FILL_PATTERNS = [
  "FillPattern.None",
  "FillPattern.Solid",
  "FillPattern.Horizontal",
  "FillPattern.Vertical",
  "FillPattern.Cross",
  "FillPattern.Forward",
  "FillPattern.Backward",
  "FillPattern.HorizontalCylinder",
  "FillPattern.VerticalCylinder",
  "FillPattern.Sphere",
];

const LINE_PATTERNS = [
  "LinePattern.Solid",
  "LinePattern.Dash",
  "LinePattern.Dot",
  "LinePattern.DashDot",
  "LinePattern.None",
];

const sectionLabelStyle: React.CSSProperties = {
  fontSize: 10.5,
  fontWeight: 700,
  letterSpacing: "0.05em",
  textTransform: "uppercase",
  color: "var(--ms-text-2, var(--color-fg-muted))",
  marginBottom: 8,
};

const fieldLabelStyle: React.CSSProperties = {
  fontSize: 11,
  color: "var(--ms-text-2, var(--color-fg-muted))",
  marginBottom: 3,
  display: "block",
};

const inputStyle: React.CSSProperties = {
  width: "100%",
  height: 28,
  padding: "0 8px",
  borderRadius: 6,
  border: "1px solid var(--ms-border, rgba(15, 23, 42, 0.14))",
  backgroundColor: "var(--ms-bg, var(--color-canvas-default))",
  color: "var(--ms-text-1, var(--color-fg-default))",
  fontSize: 12,
  fontFamily: "var(--ms-font-mono, monospace)",
  boxSizing: "border-box",
};

export const IconPrimitiveInspector: React.FC<IconPrimitiveInspectorProps> = ({
  primitiveIndex,
  totalPrimitives,
  primitive,
  onUpdate,
  onDelete,
  onReorder,
}) => {
  const type = String(primitive["@type"] ?? "Rectangle");
  const extent = Array.isArray(primitive["extent"])
    ? (primitive["extent"] as [[number, number], [number, number]])
    : ([
        [-40, -40],
        [40, 40],
      ] as [[number, number], [number, number]]);
  const lineColor = (primitive["lineColor"] ?? primitive["color"]) as [number, number, number] | undefined;
  const fillColor = primitive["fillColor"] as [number, number, number] | undefined;
  const textColor = (primitive["textColor"] ?? lineColor) as [number, number, number] | undefined;
  const fillPattern = String(primitive["fillPattern"] ?? "FillPattern.Solid");
  const linePattern = String(primitive["pattern"] ?? "LinePattern.Solid");
  const lineThickness = Number(primitive["lineThickness"] ?? primitive["thickness"] ?? 0.25);
  const rotation = Number(primitive["rotation"] ?? 0);
  const radius = Number(primitive["radius"] ?? 0);
  const textString = String(primitive["textString"] ?? "");
  const fontSize = Number(primitive["fontSize"] ?? 0);
  const horizontalAlignment = String(primitive["horizontalAlignment"] ?? "TextAlignment.Center");
  const minPoints = type === "Polygon" ? 3 : 2;
  const rawPoints = primitive["points"];
  const points: [number, number][] = Array.isArray(rawPoints)
    ? rawPoints.map((pt) => (Array.isArray(pt) ? [Number(pt[0]) || 0, Number(pt[1]) || 0] : [0, 0]))
    : type === "Polygon"
      ? [
          [-20, -20],
          [20, -20],
          [0, 20],
        ]
      : [
          [-20, 0],
          [20, 0],
        ];

  const updatePoint = (ptIdx: number, coordIdx: 0 | 1, val: number) => {
    if (!Number.isFinite(val)) return;
    const nextPoints: [number, number][] = points.map((p, i) =>
      i === ptIdx ? (coordIdx === 0 ? [val, p[1]] : [p[0], val]) : [p[0], p[1]],
    );
    onUpdate(primitiveIndex, { points: nextPoints });
  };

  const addPoint = () => {
    const last = points[points.length - 1] ?? [0, 0];
    const nextPoints: [number, number][] = [
      ...points.map((p): [number, number] => [p[0], p[1]]),
      [last[0] + 10, last[1]],
    ];
    onUpdate(primitiveIndex, { points: nextPoints });
  };

  const removePoint = (ptIdx: number) => {
    if (points.length <= minPoints) return;
    const nextPoints: [number, number][] = points
      .filter((_, i) => i !== ptIdx)
      .map((p): [number, number] => [p[0], p[1]]);
    onUpdate(primitiveIndex, { points: nextPoints });
  };

  const updateExtent = (pairIdx: 0 | 1, coordIdx: 0 | 1, val: number) => {
    if (!Number.isFinite(val)) return;
    const next: [[number, number], [number, number]] = [
      [extent[0][0], extent[0][1]],
      [extent[1][0], extent[1][1]],
    ];
    next[pairIdx][coordIdx] = val;
    onUpdate(primitiveIndex, { extent: next });
  };

  return (
    <div style={{ padding: "12px 14px", display: "flex", flexDirection: "column", gap: 16 }}>
      {/* Header */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          paddingBottom: 10,
          borderBottom: "1px solid var(--ms-divider, rgba(15, 23, 42, 0.08))",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span
            style={{
              padding: "2px 8px",
              borderRadius: 6,
              fontSize: 11,
              fontWeight: 700,
              backgroundColor: "var(--ms-brand-soft, rgba(8, 145, 178, 0.14))",
              color: "var(--ms-brand, #0891b2)",
            }}
          >
            {type}
          </span>
          <span style={{ fontSize: 12, color: "var(--ms-text-2, var(--color-fg-muted))" }}>
            #{primitiveIndex + 1} of {totalPrimitives}
          </span>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 2 }}>
          <IconButton
            icon={ArrowUpIcon}
            size="small"
            variant="invisible"
            aria-label="Bring forward"
            title="Bring forward"
            disabled={primitiveIndex >= totalPrimitives - 1}
            onClick={() => onReorder(primitiveIndex, primitiveIndex + 1)}
          />
          <IconButton
            icon={ArrowDownIcon}
            size="small"
            variant="invisible"
            aria-label="Send backward"
            title="Send backward"
            disabled={primitiveIndex <= 0}
            onClick={() => onReorder(primitiveIndex, primitiveIndex - 1)}
          />
          <IconButton
            icon={TrashIcon}
            size="small"
            variant="invisible"
            aria-label="Delete graphic"
            title="Delete graphic"
            onClick={() => onDelete(primitiveIndex)}
          />
        </div>
      </div>

      {/* Geometry */}
      {type !== "Line" && type !== "Polygon" && (
        <div>
          <div style={sectionLabelStyle}>Geometry</div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
            <label style={fieldLabelStyle}>
              X1
              <input
                type="number"
                style={{ ...inputStyle, marginTop: 2 }}
                value={extent[0][0]}
                onChange={(e) => updateExtent(0, 0, Number(e.target.value))}
              />
            </label>
            <label style={fieldLabelStyle}>
              Y1
              <input
                type="number"
                style={{ ...inputStyle, marginTop: 2 }}
                value={extent[0][1]}
                onChange={(e) => updateExtent(0, 1, Number(e.target.value))}
              />
            </label>
            <label style={fieldLabelStyle}>
              X2
              <input
                type="number"
                style={{ ...inputStyle, marginTop: 2 }}
                value={extent[1][0]}
                onChange={(e) => updateExtent(1, 0, Number(e.target.value))}
              />
            </label>
            <label style={fieldLabelStyle}>
              Y2
              <input
                type="number"
                style={{ ...inputStyle, marginTop: 2 }}
                value={extent[1][1]}
                onChange={(e) => updateExtent(1, 1, Number(e.target.value))}
              />
            </label>
            <label style={fieldLabelStyle}>
              Rotation (°)
              <input
                type="number"
                style={{ ...inputStyle, marginTop: 2 }}
                value={rotation}
                onChange={(e) => onUpdate(primitiveIndex, { rotation: Number(e.target.value) || 0 })}
              />
            </label>
            {type === "Rectangle" && (
              <label style={fieldLabelStyle}>
                Corner Radius
                <input
                  type="number"
                  min={0}
                  style={{ ...inputStyle, marginTop: 2 }}
                  value={radius}
                  onChange={(e) => onUpdate(primitiveIndex, { radius: Math.max(0, Number(e.target.value) || 0) })}
                />
              </label>
            )}
          </div>
        </div>
      )}

      {/* Points / Vertices */}
      {(type === "Line" || type === "Polygon") && (
        <div>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
            <div style={{ ...sectionLabelStyle, marginBottom: 0 }}>Points / Vertices</div>
            <button
              type="button"
              onClick={addPoint}
              style={{
                fontSize: 10.5,
                fontWeight: 600,
                padding: "2px 7px",
                borderRadius: 4,
                border: "1px solid var(--ms-border, rgba(15, 23, 42, 0.14))",
                background: "var(--ms-brand-soft, rgba(8, 145, 178, 0.12))",
                color: "var(--ms-brand, #0891b2)",
                cursor: "pointer",
              }}
            >
              + Add Point
            </button>
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {points.map((pt, idx) => (
              <div
                key={idx}
                style={{
                  display: "grid",
                  gridTemplateColumns: "24px 1fr 1fr auto",
                  gap: 6,
                  alignItems: "center",
                }}
              >
                <span
                  style={{
                    fontSize: 11,
                    fontFamily: "var(--ms-font-mono, monospace)",
                    color: "var(--ms-text-2, var(--color-fg-muted))",
                  }}
                >
                  #{idx + 1}
                </span>
                <input
                  type="number"
                  aria-label={`Point ${idx + 1} X`}
                  style={inputStyle}
                  value={pt[0]}
                  onChange={(e) => updatePoint(idx, 0, Number(e.target.value))}
                />
                <input
                  type="number"
                  aria-label={`Point ${idx + 1} Y`}
                  style={inputStyle}
                  value={pt[1]}
                  onChange={(e) => updatePoint(idx, 1, Number(e.target.value))}
                />
                <IconButton
                  icon={TrashIcon}
                  size="small"
                  variant="invisible"
                  aria-label={`Remove point ${idx + 1}`}
                  title="Remove point"
                  disabled={points.length <= minPoints}
                  onClick={() => removePoint(idx)}
                />
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Fill */}
      {type !== "Line" && type !== "Text" && (
        <div>
          <div style={sectionLabelStyle}>Fill</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="color"
                aria-label="Fill color"
                value={rgbToHex(fillColor)}
                onChange={(e) => onUpdate(primitiveIndex, { fillColor: hexToRgb(e.target.value) })}
                style={{
                  width: 32,
                  height: 28,
                  padding: 0,
                  border: "none",
                  background: "transparent",
                  cursor: "pointer",
                }}
              />
              <span style={{ fontSize: 12, fontFamily: "var(--ms-font-mono, monospace)" }}>
                {fillColor ? `{${fillColor.join(", ")}}` : "Default"}
              </span>
            </div>
            <div>
              <label style={fieldLabelStyle}>Fill Pattern</label>
              <PrimerSelectMenu
                ariaLabel="Fill Pattern"
                block
                value={fillPattern.startsWith("FillPattern.") ? fillPattern : `FillPattern.${fillPattern}`}
                onChange={(v) => onUpdate(primitiveIndex, { fillPattern: v })}
                options={FILL_PATTERNS.map((fp) => ({
                  value: fp,
                  label: fp.replace("FillPattern.", ""),
                }))}
              />
            </div>
          </div>
        </div>
      )}

      {/* Stroke */}
      {type !== "Text" && (
        <div>
          <div style={sectionLabelStyle}>Stroke</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="color"
                aria-label="Line color"
                value={rgbToHex(lineColor)}
                onChange={(e) =>
                  onUpdate(
                    primitiveIndex,
                    type === "Line" ? { color: hexToRgb(e.target.value) } : { lineColor: hexToRgb(e.target.value) },
                  )
                }
                style={{
                  width: 32,
                  height: 28,
                  padding: 0,
                  border: "none",
                  background: "transparent",
                  cursor: "pointer",
                }}
              />
              <span style={{ fontSize: 12, fontFamily: "var(--ms-font-mono, monospace)" }}>
                {lineColor ? `{${lineColor.join(", ")}}` : "{0, 0, 0}"}
              </span>
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div>
                <label style={fieldLabelStyle}>Thickness</label>
                <input
                  type="number"
                  step={0.25}
                  min={0}
                  style={inputStyle}
                  value={lineThickness}
                  onChange={(e) =>
                    onUpdate(
                      primitiveIndex,
                      type === "Line"
                        ? { thickness: Math.max(0, Number(e.target.value) || 0) }
                        : { lineThickness: Math.max(0, Number(e.target.value) || 0) },
                    )
                  }
                />
              </div>
              <div>
                <label style={fieldLabelStyle}>Pattern</label>
                <PrimerSelectMenu
                  ariaLabel="Line Pattern"
                  block
                  value={linePattern.startsWith("LinePattern.") ? linePattern : `LinePattern.${linePattern}`}
                  onChange={(v) => onUpdate(primitiveIndex, { pattern: v })}
                  options={LINE_PATTERNS.map((lp) => ({
                    value: lp,
                    label: lp.replace("LinePattern.", ""),
                  }))}
                />
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Typography */}
      {type === "Text" && (
        <div>
          <div style={sectionLabelStyle}>Text</div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 3 }}>
                <label style={{ ...fieldLabelStyle, marginBottom: 0 }}>Text String</label>
                <button
                  type="button"
                  onClick={() => onUpdate(primitiveIndex, { textString: "%name" })}
                  style={{
                    fontSize: 10,
                    fontWeight: 600,
                    padding: "1px 6px",
                    borderRadius: 4,
                    border: "1px solid var(--ms-border, rgba(15,23,42,0.14))",
                    background: "var(--ms-brand-soft, rgba(8, 145, 178, 0.12))",
                    color: "var(--ms-brand, #0891b2)",
                    cursor: "pointer",
                  }}
                >
                  Insert %name
                </button>
              </div>
              <input
                type="text"
                style={inputStyle}
                value={textString}
                onChange={(e) => onUpdate(primitiveIndex, { textString: e.target.value })}
              />
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 8 }}>
              <div>
                <label style={fieldLabelStyle}>Font Size</label>
                <input
                  type="number"
                  min={0}
                  style={inputStyle}
                  value={fontSize}
                  onChange={(e) => onUpdate(primitiveIndex, { fontSize: Math.max(0, Number(e.target.value) || 0) })}
                />
              </div>
              <div>
                <label style={fieldLabelStyle}>Align</label>
                <PrimerSelectMenu
                  ariaLabel="Text alignment"
                  block
                  value={
                    horizontalAlignment.startsWith("TextAlignment.")
                      ? horizontalAlignment
                      : `TextAlignment.${horizontalAlignment}`
                  }
                  onChange={(v) => onUpdate(primitiveIndex, { horizontalAlignment: v })}
                  options={[
                    { value: "TextAlignment.Left", label: "Left" },
                    { value: "TextAlignment.Center", label: "Center" },
                    { value: "TextAlignment.Right", label: "Right" },
                  ]}
                />
              </div>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <input
                type="color"
                aria-label="Text color"
                value={rgbToHex(textColor)}
                onChange={(e) => onUpdate(primitiveIndex, { textColor: hexToRgb(e.target.value) })}
                style={{
                  width: 32,
                  height: 28,
                  padding: 0,
                  border: "none",
                  background: "transparent",
                  cursor: "pointer",
                }}
              />
              <span style={{ fontSize: 12, fontFamily: "var(--ms-font-mono, monospace)" }}>
                {textColor ? `{${textColor.join(", ")}}` : "{0, 0, 0}"}
              </span>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
