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
import { renderJedecFuseMatrixSvg } from "../diagram/index.js";
import { lintJedec } from "../lints/index.js";
import { formatHex16 } from "../parser/checksum.js";
import { parseJedec } from "../parser/jedec-parser.js";
import { extractJedecEquations } from "../solver/boolean-extractor.js";
import { simulateJedecVectors } from "../solver/simulator.js";

type JedecTabId = "matrix" | "equations" | "vectors" | "lints";

export const JedecPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<JedecTabId>("matrix");

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        doc: null,
        extraction: null,
        simulation: null,
        lints: [] as ReturnType<typeof lintJedec>,
        error: undefined as string | undefined,
      };
    }
    try {
      const doc = parseJedec(code);
      const lints = lintJedec(doc);
      const extraction = extractJedecEquations(doc);
      const simulation = simulateJedecVectors(doc);
      return { doc, extraction, simulation, lints, error: undefined };
    } catch (err) {
      return {
        doc: null,
        extraction: null,
        simulation: null,
        lints: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    (computed.doc ? `${computed.doc.deviceName} Fuse Map` : "JEDEC JESD3 PLD Viewer");

  const svg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      return renderJedecFuseMatrixSvg(computed.doc, {
        theme: colorMode === "light" ? "light" : "dark",
      });
    } catch {
      return "";
    }
  }, [computed.doc, colorMode]);

  const equations = computed.extraction?.equations ?? [];
  const vectorRows = computed.simulation?.rows ?? [];

  const vectorLineMap = useMemo(() => {
    const map = new Map<number, number>();
    for (const v of computed.doc?.testVectors ?? []) {
      map.set(v.number, v.span.line);
    }
    return map;
  }, [computed.doc]);

  type EquationRow = (typeof equations)[number];
  const equationColumns = useMemo<PanelDataGridColumn<EquationRow>[]>(
    () => [
      { key: "pin", label: "Pin", align: "right", mono: true, sortValue: (eq) => eq.pin, render: (eq) => eq.pin },
      {
        key: "signalName",
        label: "Output",
        mono: true,
        sortValue: (eq) => eq.signalName,
        render: (eq) => <strong>{eq.signalName}</strong>,
      },
      {
        key: "polarity",
        label: "Polarity",
        mono: true,
        sortValue: (eq) => (eq.activeLow ? "Active-Low" : "Active-High"),
        render: (eq) => (eq.activeLow ? "Active-Low" : "Active-High"),
      },
      {
        key: "oe",
        label: "OE",
        mono: true,
        sortValue: (eq) => (eq.oeTerm ? eq.oeTerm.expression : "1"),
        render: (eq) => (eq.oeTerm ? eq.oeTerm.expression : "1"),
      },
      {
        key: "equation",
        label: "SOP Equation",
        mono: true,
        sortValue: (eq) => eq.equation,
        render: (eq) => eq.equation,
      },
    ],
    [],
  );

  type VectorRow = (typeof vectorRows)[number];
  const vectorColumns = useMemo<PanelDataGridColumn<VectorRow>[]>(
    () => [
      {
        key: "vectorNumber",
        label: "Vector",
        mono: true,
        sortValue: (r) => r.vectorNumber,
        render: (r) => <strong>V{String(r.vectorNumber).padStart(4, "0")}</strong>,
      },
      {
        key: "rawPins",
        label: "Pin States",
        mono: true,
        sortValue: (r) => r.rawPins,
        render: (r) => r.rawPins,
      },
      {
        key: "passed",
        label: "Status",
        mono: true,
        sortValue: (r) => (r.passed ? "PASS" : "FAIL"),
        render: (r) => (
          <span
            style={{
              color: r.passed
                ? "var(--ms-status-pass-fg, var(--ms-success))"
                : "var(--ms-status-fail-fg, var(--ms-danger))",
            }}
          >
            {r.passed ? "PASS" : "FAIL"}
          </span>
        ),
      },
      {
        key: "checks",
        label: "Checked Outputs",
        mono: true,
        sortValue: (r) => r.checks.map((c) => `${c.signalName}:${c.actual}(exp ${c.expected})`).join(", "),
        render: (r) => r.checks.map((c) => `${c.signalName}:${c.actual}(exp ${c.expected})`).join(", ") || "—",
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const util = computed.extraction?.utilization;
    const sim = computed.simulation;
    const diagCount = computed.lints.length;
    const checksumHex = computed.doc ? `0x${formatHex16(computed.doc.computedFuseChecksum)}` : "—";
    return [
      { label: "Device", value: computed.doc?.deviceName ?? "—", tone: "info" },
      { label: "Fuses (Intact/Total)", value: util ? `${util.intactFuses}/${util.totalFuses}` : "—" },
      { label: "Checksum", value: checksumHex },
      {
        label: "Vectors",
        value: sim && sim.totalVectors > 0 ? `${sim.passedVectors}/${sim.totalVectors}` : "0",
        tone: sim && sim.failedVectors > 0 ? "danger" : "success",
      },
      { label: "Lints", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.doc, computed.extraction, computed.simulation, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="JEDEC JESD3 PAL/GAL Fuse-Matrix"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "JESD3", tone: "info" }}
        actions={
          <>
            {activeTab === "matrix" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("jedec-fuse-matrix.svg", svg, "image/svg+xml")}
                disabled={!svg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "jedec", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<JedecTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "matrix", label: "Fuse Matrix" },
          { id: "equations", label: "Boolean Equations", count: computed.extraction?.equations.length ?? 0 },
          { id: "vectors", label: "Test Vectors", count: computed.simulation?.totalVectors ?? 0 },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {activeTab === "matrix" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load a JEDEC JESD3 (.jed / .jedec) fuse map to inspect the fuse matrix."}
        />
      )}

      {activeTab === "equations" && (
        <PanelDataGrid
          rows={equations}
          columns={equationColumns}
          rowKey={(eq) => String(eq.pin)}
          searchPlaceholder="Filter Boolean equations by pin, signal, or SOP…"
          emptyMessage={computed.error ?? "No Boolean equations extracted."}
        />
      )}

      {activeTab === "vectors" && (
        <PanelDataGrid
          rows={vectorRows}
          columns={vectorColumns}
          rowKey={(row, idx) => `${row.vectorNumber}-${idx}`}
          onRowClick={
            host.onRevealLine && vectorLineMap.size > 0
              ? (row) => {
                  const line = vectorLineMap.get(row.vectorNumber);
                  if (line) host.onRevealLine?.(line, `V${String(row.vectorNumber).padStart(4, "0")}`);
                }
              : undefined
          }
          searchPlaceholder="Filter test vectors by number, pin states, or status…"
          emptyMessage={computed.error ?? "No JESD3 test vectors parsed."}
        />
      )}

      {activeTab === "lints" && (
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "10px 12px" }}>
          {computed.lints.length === 0 ? (
            <div style={{ fontSize: "12px", color: "var(--ms-text-2)", padding: "12px 4px" }}>
              No JESD3 diagnostics reported.
            </div>
          ) : (
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
              <thead>
                <tr
                  style={{ textAlign: "left", borderBottom: "1px solid var(--ms-border)", color: "var(--ms-text-2)" }}
                >
                  <th style={{ padding: "5px 6px" }}>Code</th>
                  <th style={{ padding: "5px 6px" }}>Severity</th>
                  <th style={{ padding: "5px 6px" }}>Line</th>
                  <th style={{ padding: "5px 6px" }}>Message</th>
                </tr>
              </thead>
              <tbody>
                {computed.lints.map((d, idx) => (
                  <tr
                    key={`${d.code}-${idx}`}
                    onClick={() => host.onRevealLine?.(d.line)}
                    style={{
                      borderBottom: "1px solid var(--ms-divider)",
                      cursor: host.onRevealLine ? "pointer" : "default",
                    }}
                  >
                    <td style={{ padding: "4px 6px", fontFamily: "var(--ms-font-mono)", fontWeight: 600 }}>{d.code}</td>
                    <td style={{ padding: "4px 6px" }}>{d.severity}</td>
                    <td style={{ padding: "4px 6px", fontFamily: "var(--ms-font-mono)" }}>{d.line}</td>
                    <td style={{ padding: "4px 6px" }}>{d.message}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </PanelShell>
  );
};

export default JedecPanel;
