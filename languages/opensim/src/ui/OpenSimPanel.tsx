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
import {
  renderOpenSimForceCurveSvg,
  renderOpenSimTopologySvg,
  type OpenSimDocumentLike,
} from "@modelscript/diagram/opensim-diagram-builder";
import React, { useMemo, useState } from "react";
import { parseOpenSim } from "../parser/index.js";

type OpenSimTabId = "topology" | "muscles" | "bodies";

export const OpenSimPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  documentUri,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<OpenSimTabId>("topology");

  const computed = useMemo(() => {
    if (!code.trim()) return { doc: null, error: undefined as string | undefined };
    try {
      return { doc: parseOpenSim(code, documentUri), error: undefined };
    } catch (err) {
      return { doc: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code, documentUri]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.doc?.modelName ||
    "OpenSim Biomechanics Studio";

  const svg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      const dLike = computed.doc as unknown as OpenSimDocumentLike;
      return activeTab === "muscles" ? renderOpenSimForceCurveSvg(dLike) : renderOpenSimTopologySvg(dLike);
    } catch {
      return "";
    }
  }, [computed.doc, activeTab]);

  const bodies = computed.doc?.bodies ?? [];
  type BodyRow = (typeof bodies)[number];
  const bodyColumns = useMemo<PanelDataGridColumn<BodyRow>[]>(
    () => [
      { key: "name", label: "Body", mono: true, sortValue: (b) => b.name, render: (b) => <strong>{b.name}</strong> },
      { key: "mass", label: "Mass (kg)", align: "right", mono: true, sortValue: (b) => b.mass, render: (b) => b.mass },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Bodies", value: computed.doc?.bodies?.length ?? 0, tone: "info" },
      { label: "Joints", value: computed.doc?.joints?.length ?? 0 },
      { label: "Muscles", value: computed.doc?.muscles?.length ?? 0, tone: "success" },
      { label: "Markers", value: computed.doc?.markers?.length ?? 0 },
    ],
    [computed.doc],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="OpenSim Musculoskeletal"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "OpenSim", tone: "info" }}
        actions={
          <>
            {(activeTab === "topology" || activeTab === "muscles") && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.(`opensim-${activeTab}.svg`, svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "opensim", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<OpenSimTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "topology", label: "Skeletal Topology" },
          { id: "muscles", label: "Muscle Force Curves", count: computed.doc?.muscles?.length ?? 0 },
          { id: "bodies", label: "Bodies", count: computed.doc?.bodies?.length ?? 0 },
        ]}
      />

      {(activeTab === "topology" || activeTab === "muscles") && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load an OpenSim (.osim) musculoskeletal model."}
        />
      )}

      {activeTab === "bodies" && (
        <PanelDataGrid
          rows={bodies}
          columns={bodyColumns}
          rowKey={(b, idx) => `${b.name}-${idx}`}
          onRowClick={
            host.onRevealLine && bodies.some((b) => b.range?.startLine)
              ? (b) => {
                  if (b.range?.startLine) host.onRevealLine?.(b.range.startLine, b.name);
                }
              : undefined
          }
          searchPlaceholder="Filter OpenSim bodies by name…"
          emptyMessage={computed.error ?? "No OpenSim bodies parsed."}
        />
      )}
    </PanelShell>
  );
};

export default OpenSimPanel;
