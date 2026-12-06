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
  renderLpsPressureProfileSvg,
  renderLpsSchematicSvg,
  type LpsModelLike,
  type LpsSteadyResultLike,
} from "@modelscript/diagram/lps-diagram-builder";
import React, { useMemo, useState } from "react";
import { lintLpsModel, parseLps, SteadyNetworkSolver } from "../index.js";

type LpsTabId = "schematic" | "profile" | "pipes" | "lints";

export const LpsPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const isInspectorMode = mode === "inspector";
  const [activeTab, setActiveTab] = useState<LpsTabId>(() => (isInspectorMode ? "pipes" : "schematic"));
  const effectiveTab: LpsTabId = isInspectorMode && activeTab === "schematic" ? "pipes" : activeTab;

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        model: null,
        steady: null,
        lints: [] as ReturnType<typeof lintLpsModel>,
        error: undefined as string | undefined,
      };
    }
    try {
      const model = parseLps(code);
      let steady: ReturnType<typeof SteadyNetworkSolver.solve> | null = null;
      try {
        steady = SteadyNetworkSolver.solve(model);
      } catch {
        steady = null;
      }
      const lints = lintLpsModel(model);
      return { model, steady, lints, error: undefined };
    } catch (err) {
      return { model: null, steady: null, lints: [], error: err instanceof Error ? err.message : String(err) };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.model?.title ||
    "LPS Pipeline Hydraulics";

  const svg = useMemo(() => {
    if (!computed.model) return "";
    try {
      const mLike = computed.model as unknown as LpsModelLike;
      const sLike = (computed.steady ?? undefined) as unknown as LpsSteadyResultLike | undefined;
      return effectiveTab === "profile"
        ? renderLpsPressureProfileSvg(mLike, sLike)
        : renderLpsSchematicSvg(mLike, sLike);
    } catch {
      return "";
    }
  }, [computed.model, computed.steady, effectiveTab]);

  const pipes = computed.model?.pipes ?? [];
  const codeLines = useMemo(() => code.split(/\r?\n/), [code]);

  const findLineForTarget = (needle?: string, message?: string): number | undefined => {
    const hint = needle ?? message?.match(/'([^']+)'/)?.[1];
    if (!hint) return undefined;
    const idx = codeLines.findIndex((l) => l.includes(hint));
    return idx >= 0 ? idx + 1 : undefined;
  };

  type PipeRow = (typeof pipes)[number];
  const pipeColumns = useMemo<PanelDataGridColumn<PipeRow>[]>(
    () => [
      {
        key: "name",
        label: "Pipe",
        mono: true,
        sortValue: (p) => p.name,
        render: (p) => <strong>{p.name}</strong>,
      },
      {
        key: "route",
        label: "From → To",
        mono: true,
        sortValue: (p) => `${p.fromNode} -> ${p.toNode}`,
        render: (p) => `${p.fromNode} → ${p.toNode}`,
      },
      {
        key: "length",
        label: "Length (m)",
        align: "right",
        mono: true,
        sortValue: (p) => p.length,
        render: (p) => p.length,
      },
      {
        key: "diameter",
        label: "Diameter (m)",
        align: "right",
        mono: true,
        sortValue: (p) => p.diameter,
        render: (p) => p.diameter,
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const pipes = computed.model?.pipes?.length ?? 0;
    const nodes = computed.model?.nodes?.length ?? 0;
    const converged = computed.steady?.converged;
    return [
      { label: "Pipes", value: pipes, tone: "info" },
      { label: "Nodes", value: nodes },
      {
        label: "Steady Solve",
        value: converged === undefined ? "N/A" : converged ? "CONVERGED" : "UNCONVERGED",
        tone: converged === undefined ? "neutral" : converged ? "success" : "warning",
      },
      { label: "Diagnostics", value: computed.lints.length, tone: computed.lints.length > 0 ? "warning" : "success" },
    ];
  }, [computed.model, computed.steady, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="PipelineStudio Hydraulics"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "LPS", tone: "info" }}
        actions={
          <>
            {(effectiveTab === "schematic" || effectiveTab === "profile") && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.(`lps-${effectiveTab}.svg`, svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "lps", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<LpsTabId>
        activeTab={effectiveTab}
        onSelect={setActiveTab}
        tabs={
          isInspectorMode
            ? [
                { id: "pipes", label: "Pipes", count: computed.model?.pipes?.length ?? 0 },
                { id: "profile", label: "Pressure Profile" },
                { id: "lints", label: "Lints", count: computed.lints.length },
              ]
            : [
                { id: "schematic", label: "Network Schematic" },
                { id: "profile", label: "Pressure Profile" },
                { id: "pipes", label: "Pipes", count: computed.model?.pipes?.length ?? 0 },
                { id: "lints", label: "Lints", count: computed.lints.length },
              ]
        }
      />

      {(effectiveTab === "schematic" || effectiveTab === "profile") && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load an LPS (.lps / .lpsx) pipeline network model."}
        />
      )}

      {effectiveTab === "pipes" && (
        <PanelDataGrid
          rows={pipes}
          columns={pipeColumns}
          rowKey={(p, idx) => `${p.name}-${idx}`}
          onRowClick={
            host.onRevealLine
              ? (p) => {
                  const line = findLineForTarget(p.name);
                  if (line) host.onRevealLine?.(line, p.name);
                }
              : undefined
          }
          searchPlaceholder="Filter pipes by name or node…"
          emptyMessage={computed.error ?? "No LPS pipes parsed."}
        />
      )}

      {effectiveTab === "lints" && (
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
          {computed.lints.length === 0 ? (
            <div style={{ color: "var(--ms-text-2)" }}>No LPS lint diagnostics.</div>
          ) : (
            computed.lints.map((d, idx) => {
              const diagLine = d.relatedInformation?.[0]?.line ?? findLineForTarget(d.target, d.message);
              return (
                <div
                  key={`${d.code}-${idx}`}
                  onClick={
                    diagLine && host.onRevealLine ? () => host.onRevealLine?.(diagLine, d.target ?? d.code) : undefined
                  }
                  style={{
                    padding: "7px 10px",
                    borderRadius: "6px",
                    background: "var(--ms-bg-alt)",
                    border: "1px solid var(--ms-border)",
                    cursor: diagLine && host.onRevealLine ? "pointer" : "default",
                  }}
                >
                  <span style={{ fontWeight: 600, fontFamily: "var(--ms-font-mono)", marginRight: "6px" }}>
                    [{d.code}]
                  </span>
                  <span>{d.message}</span>
                </div>
              );
            })
          )}
        </div>
      )}
    </PanelShell>
  );
};

export default LpsPanel;
