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
import { renderSimpackSvg } from "../diagram/simpack-diagram.js";
import { parseSimDeck } from "../parser/sim-deck-parser.js";
import { parseSpckXml } from "../parser/spck-xml-parser.js";

type SimpackTabId = "topology" | "bodies" | "joints";

export const SimpackPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<SimpackTabId>("topology");

  const computed = useMemo(() => {
    if (!code.trim()) return { model: null, error: undefined as string | undefined };
    try {
      const model = code.trimStart().startsWith("<") ? parseSpckXml(code) : parseSimDeck(code);
      return { model, error: undefined };
    } catch (err) {
      return { model: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.model?.name ||
    "SIMPACK Multibody Dynamics";

  const svg = useMemo(() => {
    if (!computed.model) return "";
    try {
      return renderSimpackSvg(computed.model);
    } catch {
      return "";
    }
  }, [computed.model]);

  const bodies = useMemo(() => Array.from(computed.model?.bodies?.values() ?? []), [computed.model]);
  const joints = useMemo(() => Array.from(computed.model?.joints?.values() ?? []), [computed.model]);

  type BodyRow = (typeof bodies)[number];
  const bodyColumns = useMemo<PanelDataGridColumn<BodyRow>[]>(
    () => [
      { key: "name", label: "Body", mono: true, sortValue: (b) => b.name, render: (b) => <strong>{b.name}</strong> },
      {
        key: "mass",
        label: "Mass (kg)",
        align: "right",
        mono: true,
        sortValue: (b) => b.mass ?? 0,
        render: (b) => b.mass ?? "—",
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
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Bodies", value: bodies.length, tone: "info" },
      { label: "Joints", value: joints.length },
      { label: "Force Elements", value: computed.model?.forces?.size ?? 0 },
    ],
    [bodies.length, joints.length, computed.model],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="SIMPACK Multibody System"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "SIMPACK", tone: "info" }}
        actions={
          <>
            {activeTab === "topology" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("simpack-topology.svg", svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "simpack", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<SimpackTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "topology", label: "MBS Topology" },
          { id: "bodies", label: "Bodies", count: bodies.length },
          { id: "joints", label: "Joints", count: joints.length },
        ]}
      />

      {activeTab === "topology" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load a SIMPACK (.spck / .sim) multibody model."}
        />
      )}

      {activeTab === "bodies" && (
        <PanelDataGrid
          rows={bodies}
          columns={bodyColumns}
          rowKey={(b, idx) => `${b.name}-${idx}`}
          searchPlaceholder="Filter SIMPACK bodies by name…"
          emptyMessage={computed.error ?? "No SIMPACK bodies parsed."}
        />
      )}

      {activeTab === "joints" && (
        <PanelDataGrid
          rows={joints}
          columns={jointColumns}
          rowKey={(j, idx) => `${j.name}-${idx}`}
          searchPlaceholder="Filter SIMPACK joints by name or type…"
          emptyMessage={computed.error ?? "No SIMPACK joints parsed."}
        />
      )}
    </PanelShell>
  );
};

export default SimpackPanel;
