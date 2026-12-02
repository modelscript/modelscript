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
import { renderIgtlTransformTreeSvg, type IgtlDocumentLike } from "@modelscript/diagram/igtl-diagram-builder";
import React, { useMemo, useState } from "react";
import { parseIgtl } from "../parser/index.js";

type IgtlTabId = "tree" | "devices" | "transforms";

export const IgtlPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  documentUri,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<IgtlTabId>("tree");

  const computed = useMemo(() => {
    if (!code.trim()) return { doc: null, error: undefined as string | undefined };
    try {
      return { doc: parseIgtl(code, documentUri), error: undefined };
    } catch (err) {
      return { doc: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code, documentUri]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) || "OpenIGTLink Surgical Robotics Studio";

  const svg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      return renderIgtlTransformTreeSvg(computed.doc as unknown as IgtlDocumentLike);
    } catch {
      return "";
    }
  }, [computed.doc]);

  const devices = computed.doc?.devices ?? [];
  const transforms = computed.doc?.transforms ?? [];
  type DeviceRow = (typeof devices)[number];
  type TransformRow = (typeof transforms)[number];

  const deviceColumns = useMemo<PanelDataGridColumn<DeviceRow>[]>(
    () => [
      { key: "id", label: "Device ID", mono: true, sortValue: (d) => d.id, render: (d) => <strong>{d.id}</strong> },
      { key: "type", label: "Type", mono: true, sortValue: (d) => d.type, render: (d) => d.type },
    ],
    [],
  );

  const transformColumns = useMemo<PanelDataGridColumn<TransformRow>[]>(
    () => [
      {
        key: "from",
        label: "From Frame",
        mono: true,
        sortValue: (t) => t.from,
        render: (t) => <strong>{t.from}</strong>,
      },
      { key: "to", label: "To Frame", mono: true, sortValue: (t) => t.to, render: (t) => t.to },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Devices", value: computed.doc?.devices?.length ?? 0, tone: "info" },
      { label: "Transforms", value: computed.doc?.transforms?.length ?? 0 },
      { label: "Servers", value: computed.doc?.servers?.length ?? 0 },
      { label: "Messages", value: computed.doc?.messages?.length ?? 0 },
    ],
    [computed.doc],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="OpenIGTLink / PLUS Navigation"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "IGTL", tone: "info" }}
        actions={
          <>
            {activeTab === "tree" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("igtl-transforms.svg", svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "igtl", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<IgtlTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "tree", label: "Transform Tree" },
          { id: "devices", label: "Devices", count: computed.doc?.devices?.length ?? 0 },
          { id: "transforms", label: "Transforms", count: computed.doc?.transforms?.length ?? 0 },
        ]}
      />

      {activeTab === "tree" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load an OpenIGTLink (.igtl / .igtl.json / .plus.xml) configuration."}
        />
      )}

      {activeTab === "devices" && (
        <PanelDataGrid
          rows={devices}
          columns={deviceColumns}
          rowKey={(dev, idx) => `${dev.id}-${idx}`}
          onRowClick={
            host.onRevealLine
              ? (dev) => dev.range?.startLine && host.onRevealLine?.(dev.range.startLine, dev.id)
              : undefined
          }
          searchPlaceholder="Filter OpenIGTLink devices by ID or type…"
          emptyMessage="No OpenIGTLink devices configured."
        />
      )}

      {activeTab === "transforms" && (
        <PanelDataGrid
          rows={transforms}
          columns={transformColumns}
          rowKey={(tf, idx) => `${tf.from}->${tf.to}-${idx}`}
          onRowClick={
            host.onRevealLine ? (tf) => tf.range?.startLine && host.onRevealLine?.(tf.range.startLine) : undefined
          }
          searchPlaceholder="Filter transforms by source or target frame…"
          emptyMessage="No OpenIGTLink transforms defined."
        />
      )}
    </PanelShell>
  );
};

export default IgtlPanel;
