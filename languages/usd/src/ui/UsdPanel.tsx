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
import { parseUsd } from "../parser/usd-parser.js";

type UsdTabId = "hierarchy" | "physics" | "metadata";

interface FlatPrimRow {
  path: string;
  name: string;
  typeName: string;
  depth: number;
  hasPhysics: boolean;
  line?: number | undefined;
}

export const UsdPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<UsdTabId>("hierarchy");

  const computed = useMemo(() => {
    if (!code.trim()) return { stage: null, error: undefined as string | undefined };
    try {
      return { stage: parseUsd(code), error: undefined };
    } catch (err) {
      return { stage: null, error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.stage?.metadata?.defaultPrim ||
    "OpenUSD Stage Inspector";

  const primRows = useMemo<FlatPrimRow[]>(() => {
    const out: FlatPrimRow[] = [];
    const walk = (prims: Iterable<unknown>, parentPath: string, depth: number) => {
      for (const raw of prims) {
        const p = raw as {
          name?: string;
          typeName?: string;
          apiSchemas?: string[];
          children?: Map<string, unknown> | unknown[];
          range?: { startLine?: number | undefined } | undefined;
        };
        const name = p.name ?? "Prim";
        const path = `${parentPath}/${name}`;
        const schemas = p.apiSchemas ?? [];
        const hasPhysics = (p.typeName ?? "").includes("Physics") || schemas.some((s) => s.includes("Physics"));
        out.push({ path, name, typeName: p.typeName ?? "Xform", depth, hasPhysics, line: p.range?.startLine });
        if (p.children instanceof Map) {
          walk(p.children.values(), path, depth + 1);
        } else if (Array.isArray(p.children)) {
          walk(p.children, path, depth + 1);
        }
      }
    };
    if (computed.stage?.rootPrims) walk(computed.stage.rootPrims, "", 0);
    return out;
  }, [computed.stage]);

  const physicsPrims = useMemo(() => primRows.filter((p) => p.hasPhysics), [primRows]);

  const primColumns = useMemo<PanelDataGridColumn<FlatPrimRow>[]>(
    () => [
      {
        key: "path",
        label: "Prim Path",
        mono: true,
        sortValue: (p) => p.path,
        render: (p) => <span style={{ paddingLeft: `${p.depth * 12}px`, fontWeight: 600 }}>{p.path}</span>,
      },
      {
        key: "typeName",
        label: "Type",
        mono: true,
        sortValue: (p) => p.typeName,
        render: (p) => (
          <span style={{ color: p.hasPhysics ? "var(--ms-success)" : "var(--ms-text-2)" }}>{p.typeName}</span>
        ),
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(
    () => [
      { label: "Prims", value: primRows.length, tone: "info" },
      { label: "UsdPhysics", value: physicsPrims.length, tone: "success" },
      { label: "Up Axis", value: computed.stage?.metadata?.upAxis ?? "Y" },
      { label: "Meters/Unit", value: computed.stage?.metadata?.metersPerUnit ?? 1 },
    ],
    [primRows.length, physicsPrims.length, computed.stage],
  );

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="OpenUSD / UsdPhysics"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "OpenUSD", tone: "info" }}
        actions={
          mode === "artifact" && host.openInModelScriptEditor && code ? (
            <PanelButton
              variant="primary"
              onClick={() => host.openInModelScriptEditor?.(code, dialect || "usd", title)}
            >
              Open in Editor
            </PanelButton>
          ) : undefined
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<UsdTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "hierarchy", label: "Scene Graph", count: primRows.length },
          { id: "physics", label: "UsdPhysics", count: physicsPrims.length },
          { id: "metadata", label: "Stage Metadata" },
        ]}
      />

      {activeTab === "hierarchy" && (
        <PanelDataGrid
          rows={primRows}
          columns={primColumns}
          rowKey={(p, idx) => `${p.path}-${idx}`}
          onRowClick={
            host.onRevealLine && primRows.some((p) => p.line)
              ? (p) => {
                  if (p.line) host.onRevealLine?.(p.line, p.name);
                }
              : undefined
          }
          searchPlaceholder="Filter USD prims by path or type…"
          emptyMessage={computed.error ?? "No USD prims parsed."}
        />
      )}

      {activeTab === "physics" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "6px",
          }}
        >
          {physicsPrims.length === 0 ? (
            <div style={{ color: "var(--ms-text-2)" }}>No UsdPhysics prims detected in stage.</div>
          ) : (
            physicsPrims.map((p, idx) => (
              <div
                key={`${p.path}-${idx}`}
                onClick={p.line && host.onRevealLine ? () => host.onRevealLine?.(p.line!, p.name) : undefined}
                style={{
                  padding: "7px 10px",
                  borderRadius: "6px",
                  background: "var(--ms-bg-alt)",
                  border: "1px solid var(--ms-border)",
                  fontFamily: "var(--ms-font-mono)",
                  cursor: p.line && host.onRevealLine ? "pointer" : "default",
                }}
              >
                <strong>{p.path}</strong> — {p.typeName}
              </div>
            ))
          )}
        </div>
      )}

      {activeTab === "metadata" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "12px",
            fontFamily: "var(--ms-font-mono)",
            fontSize: "11px",
          }}
        >
          <div>defaultPrim: {computed.stage?.metadata?.defaultPrim ?? "—"}</div>
          <div>upAxis: {computed.stage?.metadata?.upAxis ?? "—"}</div>
          <div>metersPerUnit: {computed.stage?.metadata?.metersPerUnit ?? "—"}</div>
        </div>
      )}
    </PanelShell>
  );
};

export default UsdPanel;
