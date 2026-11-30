// SPDX-License-Identifier: AGPL-3.0-or-later

import { useEditorHost, useEditorTheme } from "@modelscript/editor/host";
import {
  DigitalWaveformViewer,
  type DigitalWaveformViewerProps,
} from "@modelscript/editor/internal/DigitalWaveformViewer.js";
import React, { useCallback, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { getVsCodeWebviewApi, useVsCodeHostActions, VsCodeEditorHostProvider } from "./shared/vscode-editor-host.js";

type DigitalWaveform = DigitalWaveformViewerProps["waveform"];
type DigitalWaveformSignal = DigitalWaveform["signals"][number];

interface DigitalWaveformDocSync {
  documentUri: string;
  activeFileName: string;
  dialect: string;
  code: string;
}

const vscodeApi = getVsCodeWebviewApi();

const DEMO_WAVEFORM: DigitalWaveform = {
  timescale: "1ns",
  times: [0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55],
  signals: [
    { name: "clk", width: 1, values: ["0", "1", "0", "1", "0", "1", "0", "1", "0", "1", "0", "1"] },
    { name: "rst_n", width: 1, values: ["0", "0", "1", "1", "1", "1", "1", "1", "1", "1", "1", "1"] },
    { name: "valid", width: 1, values: ["X", "0", "0", "1", "1", "1", "1", "Z", "1", "1", "1", "0"] },
    {
      name: "count",
      width: 4,
      values: ["XXXX", "0000", "0000", "0001", "0001", "0010", "0010", "0011", "0011", "0100", "0100", "0101"],
    },
  ],
};

function parseVcdText(raw: string): DigitalWaveform | null {
  if (!raw.includes("$enddefinitions") && !raw.includes("$var")) return null;

  let timescale = "1ns";
  const tsMatch = /\$timescale\s+([^$]+?)\s*\$end/i.exec(raw);
  if (tsMatch?.[1]) {
    timescale = tsMatch[1].replace(/\s+/g, "");
  }

  const signalsByCode = new Map<string, { name: string; width: number; samples: Map<number, string> }>();
  const varRegex = /\$var\s+\S+\s+(\d+)\s+(\S+)\s+([^\s$]+)(?:\s+\[[^\]]+\])?\s*\$end/g;
  let vm: RegExpExecArray | null;
  while ((vm = varRegex.exec(raw)) !== null) {
    const width = Math.max(1, Number.parseInt(vm[1]!, 10) || 1);
    const idCode = vm[2]!;
    const name = vm[3]!;
    if (!signalsByCode.has(idCode)) {
      signalsByCode.set(idCode, { name, width, samples: new Map<number, string>() });
    }
  }
  if (signalsByCode.size === 0) return null;

  const endDefIdx = raw.indexOf("$enddefinitions");
  const body = endDefIdx >= 0 ? raw.slice(endDefIdx) : raw;
  const timesSet = new Set<number>([0]);
  let currentTime = 0;

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("$")) continue;
    if (line.startsWith("#")) {
      const t = Number(line.slice(1).trim());
      if (Number.isFinite(t)) {
        currentTime = t;
        timesSet.add(t);
      }
      continue;
    }
    if (line.startsWith("b") || line.startsWith("B")) {
      const parts = line.slice(1).trim().split(/\s+/);
      if (parts.length >= 2) {
        const val = parts[0]!.toUpperCase();
        const code = parts[1]!;
        const sig = signalsByCode.get(code);
        if (sig) {
          sig.samples.set(currentTime, val.padStart(sig.width, val.startsWith("X") ? "X" : "0"));
        }
      }
      continue;
    }
    const first = line[0]?.toUpperCase();
    if (first === "0" || first === "1" || first === "X" || first === "Z") {
      const code = line.slice(1).trim();
      const sig = signalsByCode.get(code);
      if (sig) {
        sig.samples.set(currentTime, first);
      }
    }
  }

  const times = Array.from(timesSet).sort((a, b) => a - b);
  const signals: DigitalWaveformSignal[] = [];
  for (const sig of signalsByCode.values()) {
    let last = sig.width > 1 ? "X".repeat(sig.width) : "X";
    const values = times.map((t) => {
      const next = sig.samples.get(t);
      if (next !== undefined) last = next;
      return last;
    });
    signals.push({ name: sig.name, width: sig.width, values });
  }

  return { timescale, times, signals };
}

function simulationResultToWaveform(res: unknown): DigitalWaveform | null {
  if (!res || typeof res !== "object") return null;
  const rec = res as {
    simulated?: { t?: number[]; y?: number[][]; states?: string[] };
    t?: number[];
    y?: number[][];
    states?: string[];
  };
  const sim = rec.simulated ?? rec;
  if (!Array.isArray(sim.t) || !Array.isArray(sim.y) || !Array.isArray(sim.states) || sim.t.length === 0) {
    return null;
  }
  const times = sim.t;
  const signals: DigitalWaveformSignal[] = sim.states.slice(0, 24).map((name, idx) => {
    const col = sim.y?.[idx] ?? [];
    const values = times.map((_, ti) => {
      const v = col[ti];
      if (typeof v !== "number" || !Number.isFinite(v)) return "X";
      return v >= 0.5 ? "1" : "0";
    });
    return { name, width: 1, values };
  });
  return signals.length > 0 ? { timescale: "1s", times, signals } : null;
}

const DigitalWaveformWebviewInner: React.FC = () => {
  const { theme } = useEditorTheme();
  const host = useEditorHost();
  const actions = useVsCodeHostActions();

  const [docState, setDocState] = useState<DigitalWaveformDocSync>({
    documentUri: "",
    activeFileName: "",
    dialect: "",
    code: "",
  });
  const [waveform, setWaveform] = useState<DigitalWaveform | null>(null);
  const [sourceLabel, setSourceLabel] = useState<string>("No waveform loaded");
  const [isSimulating, setIsSimulating] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onMessage = (ev: MessageEvent) => {
      const msg = ev.data as { type?: string; data?: DigitalWaveformDocSync } | undefined;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "syncDocument" && msg.data) {
        setDocState(msg.data);
      }
    };
    window.addEventListener("message", onMessage);
    vscodeApi.postMessage({ type: "ready" });
    return () => window.removeEventListener("message", onMessage);
  }, []);

  useEffect(() => {
    if (!docState.code.trim()) return;
    const isVcd =
      docState.dialect.toLowerCase() === "vcd" ||
      docState.activeFileName.toLowerCase().endsWith(".vcd") ||
      docState.code.includes("$enddefinitions");
    if (isVcd) {
      const parsed = parseVcdText(docState.code);
      if (parsed) {
        setWaveform(parsed);
        setSourceLabel(docState.activeFileName || "Active VCD");
        setError(null);
      } else {
        setError("Could not parse VCD signal definitions from the active file.");
      }
    }
  }, [docState]);

  const handleSimulateActive = useCallback(async () => {
    if (!host.lspTransport || !docState.documentUri) {
      setError("Open a Verilog, VHDL, or Modelica model to run digital waveform simulation.");
      return;
    }
    setIsSimulating(true);
    setError(null);
    try {
      const res = await host.lspTransport.sendRequest("modelscript/simulate", {
        uri: docState.documentUri,
      });
      const wf = simulationResultToWaveform(res);
      if (wf) {
        setWaveform(wf);
        setSourceLabel(`${docState.activeFileName || "Model"} (simulated)`);
      } else {
        setError("Simulation completed with no digital/boolean trace channels.");
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setIsSimulating(false);
    }
  }, [docState.activeFileName, docState.documentUri, host.lspTransport]);

  const handleOpenVcdFile = useCallback(async () => {
    const picked = await actions.pickFile({
      openLabel: "Open VCD Waveform",
      filters: { "Value Change Dump": ["vcd", "txt"] },
    });
    if (!picked) return;
    const parsed = parseVcdText(picked.content);
    if (parsed) {
      setWaveform(parsed);
      setSourceLabel(picked.name);
      setError(null);
    } else {
      setError(`Failed to parse VCD signals from '${picked.name}'.`);
    }
  }, [actions]);

  const handleExportVcd = useCallback(
    (vcdText: string) => {
      const base = (docState.activeFileName || "waveform").replace(/\.[^.]+$/, "");
      actions.exportFile(`${base}.vcd`, vcdText, { encoding: "utf8", mimeType: "text/plain" });
    },
    [actions, docState.activeFileName],
  );

  const btnStyle: React.CSSProperties = {
    background: "var(--vscode-button-background, #0e639c)",
    color: "var(--vscode-button-foreground, #ffffff)",
    border: "none",
    borderRadius: "4px",
    padding: "4px 10px",
    cursor: "pointer",
    fontSize: "11px",
  };

  const secondaryBtnStyle: React.CSSProperties = {
    background: "var(--vscode-button-secondaryBackground, rgba(148,163,184,0.16))",
    color: "var(--vscode-button-secondaryForeground, inherit)",
    border: "1px solid var(--vscode-panel-border, rgba(148,163,184,0.28))",
    borderRadius: "4px",
    padding: "4px 10px",
    cursor: "pointer",
    fontSize: "11px",
  };

  return (
    <div
      style={{
        width: "100%",
        height: "100vh",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        fontFamily: "var(--vscode-font-family, system-ui, sans-serif)",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "8px",
          padding: "8px 12px",
          borderBottom: "1px solid var(--vscode-panel-border, #30363d)",
          fontSize: "12px",
        }}
      >
        <span>
          Source: <strong>{sourceLabel}</strong>
        </span>
        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
          <button type="button" onClick={() => void handleOpenVcdFile()} style={secondaryBtnStyle}>
            Open .vcd…
          </button>
          {docState.documentUri && (
            <button type="button" disabled={isSimulating} onClick={() => void handleSimulateActive()} style={btnStyle}>
              {isSimulating ? "Simulating…" : "Simulate Active Model"}
            </button>
          )}
          <button
            type="button"
            onClick={() => {
              setWaveform(DEMO_WAVEFORM);
              setSourceLabel("4-Bit Counter Demo (4-State)");
              setError(null);
            }}
            style={secondaryBtnStyle}
          >
            Load Demo
          </button>
        </div>
      </div>

      {error && (
        <div
          style={{
            margin: "10px 12px 0",
            padding: "8px 10px",
            borderRadius: "4px",
            background: "rgba(239, 68, 68, 0.16)",
            color: "#fca5a5",
            fontSize: "12px",
          }}
        >
          {error}
        </div>
      )}

      <div style={{ flex: 1, minHeight: 0, overflow: "auto", padding: "12px" }}>
        {waveform ? (
          <DigitalWaveformViewer waveform={waveform} colorMode={theme} height={340} onExportVcd={handleExportVcd} />
        ) : (
          <div
            style={{
              padding: "20px",
              borderRadius: "6px",
              border: "1px dashed var(--vscode-panel-border, rgba(148,163,184,0.3))",
              color: "var(--vscode-descriptionForeground, #8b949e)",
              fontSize: "13px",
            }}
          >
            Open a <code>.vcd</code> file, click <strong>Open .vcd…</strong>, simulate the active RTL/Modelica file, or
            click <strong>Load Demo</strong> to inspect 4-state digital timing waveforms.
          </div>
        )}
      </div>
    </div>
  );
};

const rootEl = document.getElementById("root");
if (rootEl) {
  createRoot(rootEl).render(
    <VsCodeEditorHostProvider vscodeApi={vscodeApi}>
      <DigitalWaveformWebviewInner />
    </VsCodeEditorHostProvider>,
  );
}
