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
import { renderGensysSvg } from "../diagram/gensys-diagram.js";
import { parseGensysDeck } from "../parser/deck-parser.js";

type GensysTabId = "vehicle" | "masses" | "couplings";

export const GensysPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<GensysTabId>("vehicle");

  const computed = useMemo(() => {
    if (!code.trim()) return { model: null, error: undefined as string | undefined };
    try {
      return { model: parseGensysDeck(code), error: undefined };
    } catch (err) {
      return { model: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.model?.name ||
    "GENSYS Railway Vehicle Dynamics";

  const svg = useMemo(() => {
    if (!computed.model) return "";
    try {
      return renderGensysSvg(computed.model);
    } catch {
      return "";
    }
  }, [computed.model]);

  const masses = useMemo(() => Array.from(computed.model?.bodies?.values() ?? []), [computed.model]);
  const couplings = useMemo(() => Array.from(computed.model?.couplings?.values() ?? []), [computed.model]);

  type MassRow = (typeof masses)[number];
  type CouplingRow = (typeof couplings)[number];

  const massColumns = useMemo<PanelDataGridColumn<MassRow>[]>(
    () => [
      { key: "name", label: "Mass", mono: true, sortValue: (m) => m.name, render: (m) => <strong>{m.name}</strong> },
      {
        key: "mass",
        label: "m (kg)",
        mono: true,
        align: "right",
        sortValue: (m) => m.mass ?? -Infinity,
        render: (m) => m.mass ?? "—",
      },
    ],
    [],
  );

  const couplingColumns = useMemo<PanelDataGridColumn<CouplingRow>[]>(
    () => [
      {
        key: "name",
        label: "Coupling",
        mono: true,
        sortValue: (c) => c.name,
        render: (c) => <strong>{c.name}</strong>,
      },
      { key: "type", label: "Type", mono: true, sortValue: (c) => c.type, render: (c) => c.type },
      {
        key: "bodies",
        label: "Bodies",
        mono: true,
        sortValue: (c) => `${c.body1} ${c.body2}`,
        render: (c) => `${c.body1} ↔ ${c.body2}`,
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Masses", value: masses.length, tone: "info" },
      { label: "Couplings", value: couplings.length },
      { label: "Wheelsets", value: computed.model?.wheelsets?.size ?? 0, tone: "success" },
    ],
    [masses.length, couplings.length, computed.model],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="GENSYS Rail Multibody"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "GENSYS", tone: "info" }}
        actions={
          <>
            {activeTab === "vehicle" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("gensys-vehicle.svg", svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "gensys", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<GensysTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "vehicle", label: "Vehicle Diagram" },
          { id: "masses", label: "Masses", count: masses.length },
          { id: "couplings", label: "Couplings", count: couplings.length },
        ]}
      />

      {activeTab === "vehicle" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load a GENSYS (.calc / .run / .sub) rail vehicle deck."}
        />
      )}

      {activeTab === "masses" && (
        <PanelDataGrid
          rows={masses}
          columns={massColumns}
          rowKey={(m, idx) => `${m.name}-${idx}`}
          searchPlaceholder="Filter masses by name…"
          emptyMessage="No GENSYS rigid body masses defined."
        />
      )}

      {activeTab === "couplings" && (
        <PanelDataGrid
          rows={couplings}
          columns={couplingColumns}
          rowKey={(c, idx) => `${c.name}-${idx}`}
          searchPlaceholder="Filter couplings by name, type, or bodies…"
          emptyMessage="No GENSYS spring-damper couplings defined."
        />
      )}
    </PanelShell>
  );
};

export default GensysPanel;
