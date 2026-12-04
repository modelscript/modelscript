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
import { renderUrdfIsometric3DSvg, renderUrdfSvg } from "../diagram/urdf-diagram.js";
import { parseUrdf } from "../parser/urdf-parser.js";

type UrdfTabId = "tree" | "iso3d" | "links" | "joints";

export const UrdfPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<UrdfTabId>("tree");

  const computed = useMemo(() => {
    if (!code.trim()) return { robot: null, error: undefined as string | undefined };
    try {
      return { robot: parseUrdf(code), error: undefined };
    } catch (err) {
      return { robot: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.robot?.name ||
    "URDF / SDF Robot Kinematics";

  const svg = useMemo(() => {
    if (!computed.robot) return "";
    try {
      return activeTab === "iso3d"
        ? renderUrdfIsometric3DSvg(computed.robot)
        : renderUrdfSvg(computed.robot, { theme: colorMode });
    } catch {
      return "";
    }
  }, [computed.robot, activeTab, colorMode]);

  const links = useMemo(() => Array.from(computed.robot?.links?.values() ?? []), [computed.robot]);
  const joints = useMemo(() => Array.from(computed.robot?.joints?.values() ?? []), [computed.robot]);

  type LinkRow = (typeof links)[number];
  const linkColumns = useMemo<PanelDataGridColumn<LinkRow>[]>(
    () => [
      {
        key: "name",
        label: "Link",
        mono: true,
        sortValue: (lk) => lk.name,
        render: (lk) => <strong>{lk.name}</strong>,
      },
      {
        key: "mass",
        label: "Mass (kg)",
        align: "right",
        mono: true,
        sortValue: (lk) => lk.inertial?.mass ?? -1,
        render: (lk) => lk.inertial?.mass ?? "—",
      },
    ],
    [],
  );

  type JointRow = (typeof joints)[number];
  const jointColumns = useMemo<PanelDataGridColumn<JointRow>[]>(
    () => [
      { key: "name", label: "Joint", mono: true, sortValue: (j) => j.name, render: (j) => <strong>{j.name}</strong> },
      {
        key: "type",
        label: "Type",
        mono: true,
        sortValue: (j) => j.type,
        render: (j) => <span style={{ color: "var(--ms-brand)" }}>{j.type}</span>,
      },
      {
        key: "chain",
        label: "Parent → Child",
        mono: true,
        sortValue: (j) => `${j.parentLink} -> ${j.childLink}`,
        render: (j) => `${j.parentLink} → ${j.childLink}`,
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const dof = joints.filter((j) => j.type !== "fixed").length;
    return [
      { label: "Links", value: links.length, tone: "info" },
      { label: "Joints", value: joints.length },
      { label: "Active DOF", value: dof, tone: "success" },
    ];
  }, [links.length, joints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="ROS URDF / SDFormat Kinematics"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "URDF", tone: "info" }}
        actions={
          <>
            {(activeTab === "tree" || activeTab === "iso3d") && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.(`urdf-${activeTab}.svg`, svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "urdf", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<UrdfTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "tree", label: "Kinematic Tree" },
          { id: "iso3d", label: "3D Isometric" },
          { id: "links", label: "Links", count: links.length },
          { id: "joints", label: "Joints", count: joints.length },
        ]}
      />

      {(activeTab === "tree" || activeTab === "iso3d") && (
        <PanelSvgStage
          svg={svg}
          canvasTheme={colorMode}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load a URDF / SDF / Xacro robot description."}
        />
      )}

      {activeTab === "links" && (
        <PanelDataGrid
          rows={links}
          columns={linkColumns}
          rowKey={(lk, idx) => `${lk.name}-${idx}`}
          onRowClick={
            host.onRevealLine && links.some((lk) => lk.range?.startLine)
              ? (lk) => {
                  if (lk.range?.startLine) host.onRevealLine?.(lk.range.startLine, lk.name);
                }
              : undefined
          }
          searchPlaceholder="Filter URDF links by name…"
          emptyMessage={computed.error ?? "No URDF links parsed."}
        />
      )}

      {activeTab === "joints" && (
        <PanelDataGrid
          rows={joints}
          columns={jointColumns}
          rowKey={(j, idx) => `${j.name}-${idx}`}
          onRowClick={
            host.onRevealLine && joints.some((j) => j.range?.startLine)
              ? (j) => {
                  if (j.range?.startLine) host.onRevealLine?.(j.range.startLine, j.name);
                }
              : undefined
          }
          searchPlaceholder="Filter URDF joints by name, type, or links…"
          emptyMessage={computed.error ?? "No URDF joints parsed."}
        />
      )}
    </PanelShell>
  );
};

export default UrdfPanel;
