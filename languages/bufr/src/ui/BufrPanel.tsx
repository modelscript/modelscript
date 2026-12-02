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
import { renderBufrSoundingSvg } from "../diagram/sounding-diagram.js";
import { lintBufr } from "../lints/index.js";
import { parseBufrText } from "../parser/text-parser.js";
import { bufrToCsv } from "../projections/bufrToCsv.js";
import { bufrToEpw } from "../projections/bufrToEpw.js";
import { expandBufrDescriptors } from "../solver/descriptor-tree.js";
import { solveBufrMeteorology } from "../solver/meteo-qa.js";

type BufrTabId = "sounding" | "descriptors" | "subsets" | "lints";

export const BufrPanel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<BufrTabId>("sounding");

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        message: null,
        lints: [] as ReturnType<typeof lintBufr>,
        expanded: [] as ReturnType<typeof expandBufrDescriptors>["elements"],
        solution: null as ReturnType<typeof solveBufrMeteorology> | null,
        error: undefined as string | undefined,
      };
    }
    try {
      const message = parseBufrText(code);
      const lints = lintBufr(message);
      const delayedCounts: number[] = [];
      if (message.subsets[0]) {
        for (const obs of message.subsets[0].values) {
          if ((obs.descriptor === "0-31-001" || obs.descriptor === "0-31-002") && typeof obs.value === "number") {
            delayedCounts.push(obs.value);
          }
        }
      }
      const expanded = expandBufrDescriptors(message.section3.descriptors, {
        customTableB: message.customTableB,
        customTableD: message.customTableD,
        delayedCounts,
      }).elements;
      const solution = solveBufrMeteorology(message);
      return { message, lints, expanded, solution, error: undefined };
    } catch (err) {
      return {
        message: null,
        lints: [],
        expanded: [],
        solution: null,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.message?.name ||
    "WMO BUFR Meteorological Sounding";

  const svg = useMemo(() => {
    if (!computed.message) return "";
    try {
      return renderBufrSoundingSvg(computed.message);
    } catch {
      return "";
    }
  }, [computed.message]);

  type DescriptorRow = (typeof computed.expanded)[number];
  const descriptorColumns = useMemo<PanelDataGridColumn<DescriptorRow>[]>(
    () => [
      {
        key: "code",
        label: "F-X-Y",
        mono: true,
        sortValue: (el) => el.descriptor.code,
        render: (el) => <strong>{el.descriptor.code}</strong>,
      },
      {
        key: "name",
        label: "Element Name",
        sortValue: (el) => el.tableB?.name ?? "Unknown",
        render: (el) => el.tableB?.name ?? "Unknown",
      },
      {
        key: "unit",
        label: "Unit",
        sortValue: (el) => el.tableB?.unit ?? "",
        render: (el) => <span style={{ color: "var(--ms-text-2)" }}>{el.tableB?.unit ?? "-"}</span>,
      },
      {
        key: "scale",
        label: "Scale",
        align: "right",
        mono: true,
        sortValue: (el) => el.effectiveScale,
        render: (el) => el.effectiveScale,
      },
      {
        key: "bits",
        label: "Bits",
        align: "right",
        mono: true,
        sortValue: (el) => el.effectiveBitWidth,
        render: (el) => el.effectiveBitWidth,
      },
      {
        key: "sequencePath",
        label: "Sequence Path",
        mono: true,
        sortValue: (el) => el.sequencePath.join(" > "),
        render: (el) => <span style={{ color: "var(--ms-text-2)" }}>{el.sequencePath.join(" > ") || "-"}</span>,
      },
    ],
    [],
  );

  const subsetRows = useMemo(
    () =>
      (computed.message?.subsets ?? []).flatMap((subset) =>
        subset.values.map((obs, idx) => ({
          subsetIndex: subset.index,
          obsIdx: idx,
          descriptor: obs.descriptor,
          name: obs.name,
          value: obs.value,
          unit: obs.unit,
          line: obs.line,
        })),
      ),
    [computed.message],
  );
  type SubsetRow = (typeof subsetRows)[number];

  const subsetColumns = useMemo<PanelDataGridColumn<SubsetRow>[]>(
    () => [
      {
        key: "subsetIndex",
        label: "Subset",
        mono: true,
        sortValue: (r) => r.subsetIndex,
        render: (r) => `#${r.subsetIndex}`,
      },
      {
        key: "descriptor",
        label: "Descriptor",
        mono: true,
        sortValue: (r) => r.descriptor,
        render: (r) => <strong>{r.descriptor}</strong>,
      },
      {
        key: "name",
        label: "Name",
        sortValue: (r) => r.name ?? "",
        render: (r) => r.name ?? "-",
      },
      {
        key: "value",
        label: "Value",
        mono: true,
        sortValue: (r) => (r.value === null ? "" : typeof r.value === "number" ? r.value : String(r.value)),
        render: (r) => (r.value === null ? "MISSING" : String(r.value)),
      },
      {
        key: "unit",
        label: "Unit",
        sortValue: (r) => r.unit ?? "",
        render: (r) => <span style={{ color: "var(--ms-text-2)" }}>{r.unit ?? "-"}</span>,
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const edition = computed.message?.section0.edition ?? 4;
    const subsets = computed.message?.subsets.length ?? 0;
    const levels = computed.solution?.soundingLevels.length ?? 0;
    const diagCount = computed.lints.length;
    return [
      { label: "Edition", value: `BUFR ${edition}`, tone: "info" },
      { label: "Subsets", value: subsets },
      { label: "Sounding Levels", value: levels },
      { label: "Diagnostics", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.message, computed.solution, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="WMO FM 94 BUFR Meteorology"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "BUFR", tone: "info" }}
        actions={
          <>
            {activeTab === "sounding" && host.exportFile && (
              <PanelButton onClick={() => host.exportFile?.("bufr-sounding.svg", svg, "image/svg+xml")} disabled={!svg}>
                Export SVG
              </PanelButton>
            )}
            {host.exportFile && computed.message && (
              <PanelButton
                onClick={() => {
                  if (computed.message) {
                    host.exportFile?.("bufr-data.csv", bufrToCsv(computed.message), "text/csv");
                  }
                }}
              >
                Export CSV
              </PanelButton>
            )}
            {host.exportFile && computed.message && (
              <PanelButton
                onClick={() => {
                  if (computed.message) {
                    host.exportFile?.("bufr-weather.epw", bufrToEpw(computed.message), "text/plain");
                  }
                }}
              >
                Export EPW
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "bufr", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<BufrTabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "sounding", label: "Sounding & Station" },
          { id: "descriptors", label: "Descriptors", count: computed.expanded.length },
          { id: "subsets", label: "Subsets", count: computed.message?.subsets.length ?? 0 },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {activeTab === "sounding" && (
        <PanelSvgStage
          svg={svg}
          onRevealLine={host.onRevealLine}
          emptyMessage={computed.error ?? "Load a WMO BUFR (.bufr / .bfr) message to render the sounding profile."}
        />
      )}

      {activeTab === "descriptors" && (
        <PanelDataGrid
          rows={computed.expanded}
          columns={descriptorColumns}
          rowKey={(el, idx) => `${el.descriptor.code}-${idx}`}
          onRowClick={
            host.onRevealLine ? (el) => el.descriptor.line && host.onRevealLine?.(el.descriptor.line) : undefined
          }
          searchPlaceholder="Filter descriptors by F-X-Y, element name, or unit…"
          emptyMessage="No expanded BUFR descriptors."
        />
      )}

      {activeTab === "subsets" && (
        <PanelDataGrid
          rows={subsetRows}
          columns={subsetColumns}
          rowKey={(r) => `${r.subsetIndex}-${r.descriptor}-${r.obsIdx}`}
          onRowClick={host.onRevealLine ? (r) => r.line && host.onRevealLine?.(r.line) : undefined}
          searchPlaceholder="Filter subset observations by descriptor, name, or value…"
          emptyMessage="No BUFR subset observations decoded."
        />
      )}

      {activeTab === "lints" && (
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "10px 12px" }}>
          {computed.lints.length === 0 ? (
            <div style={{ fontSize: "12px", color: "var(--ms-text-2)" }}>
              No BUFR structural or meteorological QA diagnostics.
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
                {computed.lints.map((d, idx) => {
                  const clickable = Boolean(d.line && host.onRevealLine);
                  return (
                    <tr
                      key={`${d.code}-${idx}`}
                      role={clickable ? "button" : undefined}
                      tabIndex={clickable ? 0 : undefined}
                      onClick={clickable ? () => host.onRevealLine?.(d.line) : undefined}
                      onKeyDown={
                        clickable
                          ? (e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                host.onRevealLine?.(d.line);
                              }
                            }
                          : undefined
                      }
                      style={{
                        borderBottom: "1px solid var(--ms-border)",
                        cursor: clickable ? "pointer" : "default",
                      }}
                    >
                      <td style={{ padding: "5px 6px", fontFamily: "monospace" }}>{d.code}</td>
                      <td style={{ padding: "5px 6px" }}>{d.severity}</td>
                      <td style={{ padding: "5px 6px", fontFamily: "monospace" }}>{d.line}</td>
                      <td style={{ padding: "5px 6px" }}>{d.message}</td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
        </div>
      )}
    </PanelShell>
  );
};

export default BufrPanel;
