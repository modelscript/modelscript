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
import { renderArinc429Svg, renderArinc429WordSvg } from "../diagram/index.js";
import { lintArinc429 } from "../lints/index.js";
import { encodeArinc429Word, formatArinc429Hex } from "../parser/codec.js";
import { parseArinc429 } from "../parser/schema-parser.js";
import { analyzeBusUtilization, decodeFlightState } from "../solver/index.js";
import type { Arinc429Encoding, Arinc429SsmCode } from "../types.js";

type Arinc429TabId = "pfd" | "word" | "labels" | "frames" | "lints";

export const Arinc429Panel: React.FC<LanguagePanelProps> = ({
  code,
  dialect,
  colorMode,
  mode,
  viewConfig,
  isFullScreen = false,
  host,
}) => {
  const [activeTab, setActiveTab] = useState<Arinc429TabId>("pfd");
  const [selectedFrameIdx, setSelectedFrameIdx] = useState<number>(0);

  // Interactive 32-bit word encoder/inspector controls
  const [encLabel, setEncLabel] = useState<string>("203");
  const [encEncoding, setEncEncoding] = useState<Arinc429Encoding>("BNR");
  const [encSdi, setEncSdi] = useState<number>(0);
  const [encSsm, setEncSsm] = useState<Arinc429SsmCode>(3);
  const [encValue, setEncValue] = useState<string>("35000");

  const computed = useMemo(() => {
    if (!code.trim()) {
      return {
        doc: null,
        flight: null,
        util: null,
        lints: [] as ReturnType<typeof lintArinc429>,
        error: undefined as string | undefined,
      };
    }
    try {
      const doc = parseArinc429(code);
      const flight = decodeFlightState(doc);
      const util = analyzeBusUtilization(doc);
      const lints = lintArinc429(doc);
      return { doc, flight, util, lints, error: undefined };
    } catch (err) {
      return {
        doc: null,
        flight: null,
        util: null,
        lints: [],
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [code]);

  const title =
    (typeof viewConfig?.["title"] === "string" && viewConfig["title"]) ||
    computed.doc?.busName ||
    "ARINC 429 Avionics Bus";

  const dashboardSvg = useMemo(() => {
    if (!computed.doc) return "";
    try {
      const safeIdx =
        computed.flight && computed.flight.decodedFrames.length > 0
          ? Math.min(selectedFrameIdx, computed.flight.decodedFrames.length - 1)
          : 0;
      return renderArinc429Svg(computed.doc, { selectedFrameIndex: safeIdx });
    } catch {
      return "";
    }
  }, [computed.doc, computed.flight, selectedFrameIdx]);

  const interactiveWord = useMemo(() => {
    try {
      const numVal = Number.parseFloat(encValue);
      const word = encodeArinc429Word({
        label: encLabel,
        encoding: encEncoding,
        sdi: encSdi,
        ssm: encSsm,
        value: Number.isFinite(numVal) ? numVal : 0,
      });
      return {
        word,
        hex: formatArinc429Hex(word),
        svg: renderArinc429WordSvg(word, { encoding: encEncoding }),
        error: undefined as string | undefined,
      };
    } catch (err) {
      return {
        word: 0,
        hex: "0x00000000",
        svg: "",
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }, [encLabel, encEncoding, encSdi, encSsm, encValue]);

  const labels = computed.doc?.labels ?? [];
  type LabelRow = (typeof labels)[number];

  const labelColumns = useMemo<PanelDataGridColumn<LabelRow>[]>(
    () => [
      {
        key: "labelOctal",
        label: "Label",
        mono: true,
        sortValue: (l) => l.labelOctal,
        render: (l) => <strong>{l.labelOctal}</strong>,
      },
      { key: "name", label: "Name", mono: true, sortValue: (l) => l.name, render: (l) => l.name },
      { key: "encoding", label: "Encoding", mono: true, sortValue: (l) => l.encoding, render: (l) => l.encoding },
      {
        key: "range",
        label: "Range",
        align: "right",
        mono: true,
        sortValue: (l) => l.range ?? -Infinity,
        render: (l) => l.range ?? "—",
      },
      { key: "units", label: "Units", mono: true, sortValue: (l) => l.units ?? "", render: (l) => l.units ?? "—" },
      {
        key: "rateHz",
        label: "Rate (Hz)",
        align: "right",
        mono: true,
        sortValue: (l) => l.rateHz ?? -Infinity,
        render: (l) => l.rateHz ?? "—",
      },
    ],
    [],
  );

  const frameRows = useMemo(
    () =>
      (computed.flight?.decodedFrames ?? []).map((f, idx) => ({
        ...f,
        idx,
        line: computed.doc?.frames[idx]?.line,
      })),
    [computed.flight, computed.doc],
  );
  type FrameRow = (typeof frameRows)[number];

  const frameColumns = useMemo<PanelDataGridColumn<FrameRow>[]>(
    () => [
      {
        key: "timestampSec",
        label: "t (s)",
        align: "right",
        mono: true,
        sortValue: (r) => r.timestampSec,
        render: (r) => r.timestampSec.toFixed(3),
      },
      {
        key: "word",
        label: "Word",
        mono: true,
        sortValue: (r) => r.word.rawHex,
        render: (r) => <strong>{r.word.rawHex}</strong>,
      },
      {
        key: "label",
        label: "Label",
        mono: true,
        sortValue: (r) => `${r.word.labelOctal} ${r.word.labelName}`,
        render: (r) => `${r.word.labelOctal} ${r.word.labelName}`,
      },
      {
        key: "value",
        label: "Value",
        align: "right",
        mono: true,
        sortValue: (r) => r.word.engineeringValue,
        render: (r) => `${r.word.engineeringValue.toFixed(3)} ${r.word.units}`,
      },
      {
        key: "ssm",
        label: "SSM",
        mono: true,
        sortValue: (r) => r.word.ssmMeaning,
        render: (r) => r.word.ssmMeaning,
      },
      {
        key: "parity",
        label: "Parity",
        mono: true,
        sortValue: (r) => (r.word.parityValid ? "OK" : "ERR"),
        render: (r) => (r.word.parityValid ? "OK" : "ERR"),
      },
    ],
    [],
  );

  const kpis = useMemo<PanelKpiItem[]>(() => {
    const labelCount = computed.doc?.labels.length ?? 0;
    const frameCount = computed.doc?.frames.length ?? 0;
    const utilPct = computed.util ? `${computed.util.utilizationPct.toFixed(1)}%` : "0.0%";
    const diagCount = computed.lints.length;
    return [
      { label: "Bus Rate", value: computed.doc ? computed.doc.rate : "—", tone: "info" },
      { label: "Labels", value: labelCount },
      { label: "Frames", value: frameCount },
      {
        label: "Bus Load",
        value: utilPct,
        tone: computed.util?.overloaded ? "danger" : (computed.util?.utilizationPct ?? 0) > 80 ? "warning" : "success",
      },
      { label: "Diagnostics", value: diagCount, tone: diagCount > 0 ? "warning" : "success" },
    ];
  }, [computed.doc, computed.util, computed.lints]);

  return (
    <PanelShell mode={mode} colorMode={colorMode} isFullScreen={isFullScreen}>
      <PanelToolbar
        title={title}
        subtitle="ARINC 429 Mark 33 DITS"
        badge={computed.error ? { label: "Parse Error", tone: "danger" } : { label: "ARINC 429", tone: "info" }}
        actions={
          <>
            {activeTab === "pfd" && host.exportFile && (
              <PanelButton
                onClick={() => host.exportFile?.("arinc429-pfd.svg", dashboardSvg, "image/svg+xml")}
                disabled={!dashboardSvg}
              >
                Export SVG
              </PanelButton>
            )}
            {mode === "artifact" && host.openInModelScriptEditor && code && (
              <PanelButton
                variant="primary"
                onClick={() => host.openInModelScriptEditor?.(code, dialect || "arinc429", title)}
              >
                Open in ModelScript Editor
              </PanelButton>
            )}
          </>
        }
      />

      <PanelKpiStrip items={kpis} />

      <PanelTabBar<Arinc429TabId>
        activeTab={activeTab}
        onSelect={setActiveTab}
        tabs={[
          { id: "pfd", label: "PFD & Word" },
          { id: "word", label: "Word Builder" },
          { id: "labels", label: "Labels", count: computed.doc?.labels.length ?? 0 },
          { id: "frames", label: "Frames", count: computed.doc?.frames.length ?? 0 },
          { id: "lints", label: "Lints", count: computed.lints.length },
        ]}
      />

      {activeTab === "pfd" && (
        <PanelSvgStage
          svg={dashboardSvg}
          onRevealLine={host.onRevealLine}
          emptyMessage={
            computed.error ?? "Load an ARINC 429 (.a429) bus schema or trace to render the PFD and 32-bit word view."
          }
        />
      )}

      {activeTab === "word" && (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            overflow: "auto",
            padding: "10px 12px",
            display: "flex",
            flexDirection: "column",
            gap: "10px",
          }}
        >
          <div style={{ display: "flex", flexWrap: "wrap", gap: "10px", alignItems: "center", fontSize: "11px" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              Label (octal):
              <input
                value={encLabel}
                onChange={(e) => setEncLabel(e.target.value)}
                style={{
                  width: "54px",
                  padding: "3px 6px",
                  borderRadius: "5px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-alt, var(--ms-bg))",
                  color: "var(--ms-text-1)",
                  fontFamily: "var(--ms-font-mono)",
                  fontSize: "11px",
                }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              Encoding:
              <select
                value={encEncoding}
                onChange={(e) => setEncEncoding(e.target.value as Arinc429Encoding)}
                style={{
                  padding: "3px 6px",
                  borderRadius: "5px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-alt, var(--ms-bg))",
                  color: "var(--ms-text-1)",
                  fontFamily: "var(--ms-font-mono)",
                  fontSize: "11px",
                }}
              >
                <option value="BNR">BNR</option>
                <option value="BCD">BCD</option>
                <option value="DISCRETE">DISCRETE</option>
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              SDI:
              <select
                value={encSdi}
                onChange={(e) => setEncSdi(Number(e.target.value))}
                style={{
                  padding: "3px 6px",
                  borderRadius: "5px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-alt, var(--ms-bg))",
                  color: "var(--ms-text-1)",
                  fontSize: "11px",
                }}
              >
                <option value={0}>00 (0)</option>
                <option value={1}>01 (1)</option>
                <option value={2}>10 (2)</option>
                <option value={3}>11 (3)</option>
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              SSM:
              <select
                value={encSsm}
                onChange={(e) => setEncSsm(Number(e.target.value) as Arinc429SsmCode)}
                style={{
                  padding: "3px 6px",
                  borderRadius: "5px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-alt, var(--ms-bg))",
                  color: "var(--ms-text-1)",
                  fontSize: "11px",
                }}
              >
                <option value={3}>11</option>
                <option value={0}>00</option>
                <option value={1}>01 (NCD)</option>
                <option value={2}>10 (FT)</option>
              </select>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              Value:
              <input
                value={encValue}
                onChange={(e) => setEncValue(e.target.value)}
                style={{
                  width: "90px",
                  padding: "3px 6px",
                  borderRadius: "5px",
                  border: "1px solid var(--ms-border)",
                  background: "var(--ms-bg-alt, var(--ms-bg))",
                  color: "var(--ms-text-1)",
                  fontFamily: "var(--ms-font-mono)",
                  fontSize: "11px",
                }}
              />
            </label>
            <span style={{ fontFamily: "var(--ms-font-mono)", fontWeight: 700 }}>{interactiveWord.hex}</span>
          </div>
          {interactiveWord.error ? (
            <div style={{ color: "var(--ms-danger)", fontSize: "11px" }}>{interactiveWord.error}</div>
          ) : (
            <PanelSvgStage svg={interactiveWord.svg} emptyMessage="Enter a valid octal label and value." />
          )}
        </div>
      )}

      {activeTab === "labels" && (
        <PanelDataGrid
          rows={labels}
          columns={labelColumns}
          rowKey={(l, idx) => `${l.labelOctal}-${idx}`}
          onRowClick={host.onRevealLine ? (l) => l.line && host.onRevealLine?.(l.line, l.name) : undefined}
          searchPlaceholder="Filter labels by octal, name, encoding, or units…"
          emptyMessage="No ARINC 429 labels defined."
        />
      )}

      {activeTab === "frames" && (
        <PanelDataGrid
          rows={frameRows}
          columns={frameColumns}
          rowKey={(r) => `frame-${r.idx}`}
          onRowClick={(r) => {
            setSelectedFrameIdx(r.idx);
            setActiveTab("pfd");
            if (r.line) host.onRevealLine?.(r.line);
          }}
          searchPlaceholder="Filter trace frames by word, label, or SSM…"
          emptyMessage="No ARINC 429 trace frames decoded."
        />
      )}

      {activeTab === "lints" && (
        <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "10px 12px" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
            <thead>
              <tr style={{ textAlign: "left", borderBottom: "1px solid var(--ms-border)", color: "var(--ms-text-2)" }}>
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
                    key={`${d.code}-${d.line}-${idx}`}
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
                      borderBottom: "1px solid var(--ms-divider)",
                      cursor: clickable ? "pointer" : "default",
                    }}
                  >
                    <td style={{ padding: "4px 6px", fontFamily: "var(--ms-font-mono)", fontWeight: 600 }}>{d.code}</td>
                    <td style={{ padding: "4px 6px" }}>{d.severity}</td>
                    <td style={{ padding: "4px 6px", fontFamily: "var(--ms-font-mono)" }}>{d.line}</td>
                    <td style={{ padding: "4px 6px" }}>{d.message}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </PanelShell>
  );
};

export default Arinc429Panel;
