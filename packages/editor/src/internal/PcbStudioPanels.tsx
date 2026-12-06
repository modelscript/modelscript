// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Interactive KiCad Studio UI Sub-Panels & Pure Helpers:
 *   1. `PcbSynthesizerDrawer`: Multimodal datasheet parser & prompt-to-PCB synthesis
 *   2. `PcbCollabTimeMachineBar`: CRDT peer presence, pinned comments, Time Machine snapshots/diff/rollback
 *   3. `PcbFirmwareLabPanel`: In-browser Arduino/C-subset MCU firmware simulator with LEDs, buttons, 128x64 OLED, Serial & VCD
 *   4. `PcbEnclosureAndOrderDrawer`: Parametric 3D enclosure STEP generator + multi-vendor fab quotes + dry-run order preview
 *   5. `PcbStudioOverlay`: Tabbed studio container uniting all 4 panels
 */

import {
  McuFirmwareSimulator,
  PcbCollabSession,
  generatePcbEnclosure,
  type BoardComment,
  type CollabPeerPresence,
  type FirmwareSimTickResult,
  type PCBLayout,
  type PcbEnclosureOptions,
  type PcbEnclosureResult,
  type SnapshotDiff,
  type TimeMachineSnapshot,
} from "@modelscript/eda/ecad";
import {
  buildFabOrderPayload,
  submitFabOrder,
  type FabOrderPayload,
  type FabOrderSubmissionResult,
  type OrderVendor,
} from "@modelscript/kicad/asset-fetcher-and-order";
import { kicadBoardToPcbLayout } from "@modelscript/kicad/cad-bridge";
import {
  parseDatasheetSpec,
  synthesizeBoardFromPrompt,
  type BoardSynthesisResult,
  type ExtractedDatasheetSpec,
} from "@modelscript/kicad/hardware-synthesizer";
import { estimateFabQuote, type FabQuoteComparison, type FabVendor } from "@modelscript/kicad/live-providers";
import { parseKiCadBoard } from "@modelscript/kicad/parser";
import React, { useEffect, useMemo, useRef, useState } from "react";

// ── Public Types ────────────────────────────────────────────────────────────

export type PcbStudioTab = "synthesize" | "collab" | "firmware" | "enclosure";

export type SurfaceFinishOption = "HASL" | "LEAD_FREE_HASL" | "ENIG";

export interface PcbStudioState {
  activeTab: PcbStudioTab;
  synthesizer: {
    prompt: string;
    datasheetText: string;
    boardName: string;
    includeEnclosure: boolean;
    includeQuote: boolean;
  };
  collab: {
    peerId: string;
    displayName: string;
    commentDraft: string;
    commentLayer: string;
    commentRefDes: string;
    snapshotLabel: string;
  };
  firmware: {
    sketch: string;
    tickPeriodUs: number;
    vccVolts: number;
    stepCycles: number;
  };
  enclosure: {
    wallThicknessMm: number;
    xyClearanceMm: number;
    bottomClearanceMm: number;
    topHeadroomMm: number;
    includeLid: boolean;
    autoPortCutouts: boolean;
    quantity: number;
    surfaceFinish: SurfaceFinishOption;
    assembleSmt: boolean;
    orderVendor: OrderVendor;
  };
}

export interface FormattedQuoteRow {
  vendor: FabVendor;
  vendorLabel: string;
  available: boolean;
  reason?: string;
  pcbCostLabel: string;
  assemblyCostLabel: string;
  shippingLabel: string;
  totalCostLabel: string;
  unitCostLabel: string;
  leadTimeLabel: string;
  isCheapest: boolean;
  isFastest: boolean;
  source: "heuristic" | "live_api";
}

export interface StudioPalette {
  bg: string;
  surface: string;
  border: string;
  text: string;
  muted: string;
  accent: string;
  accentSoft: string;
  warn: string;
  err: string;
  codeBg: string;
  info: string;
  infoSoft: string;
}

// ── Default Prompts & Starter Sketch ────────────────────────────────────────

export const DEFAULT_SYNTHESIS_PROMPT =
  "45x35mm USB-C ESP32 sensor board with 3.3V LDO, status LED, tactile button, and 4-pin I2C header";

export const DEFAULT_DATASHEET_SAMPLE = `MPN: BME280
Package: LGA-8
Supply Voltage: 3.3V
Pin 1 | VDD | Power 3.3V supply
Pin 2 | GND | Ground
Pin 3 | SDI | I2C SDA data
Pin 4 | SCK | I2C SCL clock`;

export const DEFAULT_FIRMWARE_SKETCH = `// Arduino-subset firmware wired to PCB nets
const int LED_PIN = 13;
const int BTN_PIN = 2;
int counter = 0;

void setup() {
  pinMode(LED_PIN, OUTPUT);
  pinMode(BTN_PIN, INPUT_PULLUP);
  Serial.println("Firmware Lab ready");
}

void loop() {
  counter++;
  int btn = digitalRead(BTN_PIN);
  int ledOn = 0;
  if (counter % 2 == 1 || btn == LOW) {
    ledOn = 1;
  }
  if (ledOn) {
    digitalWrite(LED_PIN, HIGH);
  } else {
    digitalWrite(LED_PIN, LOW);
  }
  display.clearDisplay();
  display.setCursor(0, 0);
  display.println("MODELSCRIPT LAB");
  if (ledOn) {
    display.println("LED: ON");
  } else {
    display.println("LED: OFF");
  }
  if (btn == LOW) {
    display.println("BTN: PRESSED");
  } else {
    display.println("BTN: IDLE");
  }
  Serial.println("tick=" + counter + " led=" + ledOn);
  delay(250);
}`;

// ── Pure Helper / Controller Functions ──────────────────────────────────────

export function createInitialStudioState(options?: {
  defaultTab?: PcbStudioTab;
  initialPrompt?: string;
  initialDatasheetText?: string;
  initialSketch?: string;
}): PcbStudioState {
  return {
    activeTab: options?.defaultTab ?? "synthesize",
    synthesizer: {
      prompt: options?.initialPrompt ?? DEFAULT_SYNTHESIS_PROMPT,
      datasheetText: options?.initialDatasheetText ?? "",
      boardName: "",
      includeEnclosure: true,
      includeQuote: true,
    },
    collab: {
      peerId: "peer-local",
      displayName: "You (Local)",
      commentDraft: "",
      commentLayer: "F.Cu",
      commentRefDes: "",
      snapshotLabel: "Checkpoint",
    },
    firmware: {
      sketch: options?.initialSketch ?? DEFAULT_FIRMWARE_SKETCH,
      tickPeriodUs: 100_000,
      vccVolts: 3.3,
      stepCycles: 1,
    },
    enclosure: {
      wallThicknessMm: 2.0,
      xyClearanceMm: 1.5,
      bottomClearanceMm: 3.0,
      topHeadroomMm: 3.0,
      includeLid: true,
      autoPortCutouts: true,
      quantity: 5,
      surfaceFinish: "HASL",
      assembleSmt: true,
      orderVendor: "jlcpcb",
    },
  };
}

export function renderOledPixelsToRgba(
  pixels: Uint8Array,
  width = 128,
  height = 64,
  options?: {
    fgRgba?: readonly [number, number, number, number];
    bgRgba?: readonly [number, number, number, number];
  },
): Uint8ClampedArray {
  const w = Math.max(1, Math.floor(width));
  const h = Math.max(1, Math.floor(height));
  const fg = options?.fgRgba ?? [56, 189, 248, 255];
  const bg = options?.bgRgba ?? [8, 12, 18, 255];
  const out = new Uint8ClampedArray(w * h * 4);
  const totalPixels = w * h;

  for (let i = 0; i < totalPixels; i++) {
    const isOn = i < pixels.length && pixels[i] !== 0;
    const rgba = isOn ? fg : bg;
    const offset = i * 4;
    out[offset] = rgba[0];
    out[offset + 1] = rgba[1];
    out[offset + 2] = rgba[2];
    out[offset + 3] = rgba[3];
  }
  return out;
}

const VENDOR_DISPLAY_NAMES: Record<FabVendor, string> = {
  jlcpcb: "JLCPCB",
  pcbway: "PCBWay",
  oshpark: "OSH Park",
};

function formatUsd(amount: number): string {
  return `$${amount.toFixed(2)}`;
}

export function formatQuoteSummaryRows(comparison: FabQuoteComparison): FormattedQuoteRow[] {
  return comparison.quotes.map((q) => {
    const assemblyTotal = q.assemblySetupFeeUsd + q.componentBomCostUsd + q.extendedFeederFeeUsd;
    const row: FormattedQuoteRow = {
      vendor: q.vendor,
      vendorLabel: VENDOR_DISPLAY_NAMES[q.vendor] ?? q.vendor.toUpperCase(),
      available: q.available,
      pcbCostLabel: formatUsd(q.pcbCostUsd),
      assemblyCostLabel: q.available ? formatUsd(assemblyTotal) : "N/A",
      shippingLabel: formatUsd(q.shippingEstimateUsd),
      totalCostLabel: q.available ? formatUsd(q.totalCostUsd) : "N/A",
      unitCostLabel: q.available ? `$${q.unitCostUsd.toFixed(2)} / ea` : "N/A",
      leadTimeLabel: `${q.leadTimeDays} day${q.leadTimeDays === 1 ? "" : "s"}`,
      isCheapest: q.available && comparison.cheapestVendor === q.vendor,
      isFastest: q.available && comparison.fastestVendor === q.vendor,
      source: q.source,
    };
    if (q.reason !== undefined) {
      row.reason = q.reason;
    }
    return row;
  });
}

export function createEmptyFallbackPcbLayout(widthMm = 50, heightMm = 40): PCBLayout {
  return {
    outline: {
      vertices: [
        [0, 0],
        [widthMm, 0],
        [widthMm, heightMm],
        [0, heightMm],
      ],
    },
    stackup: [
      { name: "TopCopper", type: "CONDUCTOR", sequence: 1, side: "TOP", thicknessMm: 0.035, material: "Copper" },
      { name: "Core", type: "DIELECTRIC", sequence: 2, side: "INTERNAL", thicknessMm: 1.53, material: "FR4" },
      { name: "BottomCopper", type: "CONDUCTOR", sequence: 3, side: "BOTTOM", thicknessMm: 0.035, material: "Copper" },
    ],
    netlist: {
      components: [],
      nets: [],
      totalPins: 0,
      totalConnections: 0,
    },
    pads: [],
    traces: [],
    vias: [],
  };
}

function makeNet(
  id: string,
  pins: Array<[string, string]>,
): {
  id: string;
  pins: Array<{ name: string; component: string; localName: string }>;
} {
  return {
    id,
    pins: pins.map(([component, localName]) => ({
      name: `${component}.${localName}`,
      component,
      localName,
    })),
  };
}

export function createDefaultFirmwareDemoLayout(): PCBLayout {
  return {
    outline: {
      vertices: [
        [0, 0],
        [50, 0],
        [50, 35],
        [0, 35],
      ],
    },
    stackup: [],
    netlist: {
      components: [
        {
          name: "U1",
          pins: ["13", "2", "VCC", "GND", "SDA", "SCL"],
          placement: { footprint: "Package_QFP:TQFP-32", layer: "TopCopper", x: 25, y: 18, angle: 0 },
        },
        {
          name: "LED1",
          pins: ["A", "K"],
          placement: { footprint: "LED_SMD:LED_0603_1608Metric", layer: "TopCopper", x: 10, y: 10, angle: 0 },
        },
        {
          name: "SW1",
          pins: ["1", "2"],
          placement: { footprint: "Button_Switch_THT:SW_PUSH_6mm", layer: "TopCopper", x: 10, y: 24, angle: 0 },
        },
        {
          name: "OLED1",
          pins: ["VCC", "GND", "SDA", "SCL"],
          placement: { footprint: "Display:SSD1306_OLED_128x64", layer: "TopCopper", x: 38, y: 18, angle: 0 },
        },
      ],
      nets: [
        makeNet("VCC", [
          ["U1", "VCC"],
          ["OLED1", "VCC"],
        ]),
        makeNet("GND", [
          ["U1", "GND"],
          ["LED1", "K"],
          ["SW1", "2"],
          ["OLED1", "GND"],
        ]),
        makeNet("NET_LED1", [
          ["U1", "13"],
          ["LED1", "A"],
        ]),
        makeNet("NET_BTN1", [
          ["U1", "2"],
          ["SW1", "1"],
        ]),
        makeNet("I2C_SDA", [
          ["U1", "SDA"],
          ["OLED1", "SDA"],
        ]),
        makeNet("I2C_SCL", [
          ["U1", "SCL"],
          ["OLED1", "SCL"],
        ]),
      ],
      totalPins: 14,
      totalConnections: 6,
    },
    pads: [],
    traces: [],
    vias: [],
  };
}

export function createCollabSessionFromLayout(
  layout?: PCBLayout | null,
  peerId = "peer-local",
  displayName = "Local Engineer",
): PcbCollabSession {
  const base = layout ?? createEmptyFallbackPcbLayout();
  const session = new PcbCollabSession(base, peerId);
  session.updatePeerPresence({
    peerId,
    displayName,
    color: "#38bdf8",
    cursorMm: [10, 10],
    activeLayer: "TopCopper",
  });
  session.createSnapshot("Initial state");
  return session;
}

// ── Shared UI Styling Helpers ───────────────────────────────────────────────

function createStudioPalette(colorMode: "dark" | "light"): StudioPalette {
  const isDark = colorMode === "dark";
  return {
    bg: isDark ? "var(--ms-bg, #0d1117)" : "var(--ms-bg, #ffffff)",
    surface: isDark ? "var(--ms-bg-alt, #161b22)" : "var(--ms-bg-alt, #f6f8fa)",
    border: isDark ? "var(--ms-border, #30363d)" : "var(--ms-border, #d0d7de)",
    text: isDark ? "var(--ms-text-1, #e6edf3)" : "var(--ms-text-1, #1f2328)",
    muted: isDark ? "var(--ms-text-2, #8b949e)" : "var(--ms-text-2, #656d76)",
    accent: isDark ? "var(--ms-status-pass-fg, #34d399)" : "var(--ms-status-pass-fg, #047857)",
    accentSoft: isDark
      ? "var(--ms-status-pass-bg, rgba(52, 211, 153, 0.14))"
      : "var(--ms-status-pass-bg, rgba(5, 150, 105, 0.10))",
    warn: isDark ? "var(--ms-status-warn-fg, #fbbf24)" : "var(--ms-status-warn-fg, #92400e)",
    err: isDark ? "var(--ms-status-fail-fg, #fb7185)" : "var(--ms-status-fail-fg, #be123c)",
    codeBg: isDark ? "var(--ms-bg-soft, #0b0f14)" : "var(--ms-bg-soft, #f3f4f6)",
    info: isDark ? "#38bdf8" : "#0284c7",
    infoSoft: isDark ? "rgba(56, 189, 248, 0.14)" : "rgba(2, 132, 199, 0.10)",
  };
}

function downloadTextBlob(filename: string, data: string, mime = "text/plain;charset=utf-8"): void {
  const blob = new Blob([data], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}

function getButtonStyle(
  palette: StudioPalette,
  variant: "primary" | "secondary" | "info" = "secondary",
  disabled = false,
): React.CSSProperties {
  const base: React.CSSProperties = {
    padding: "5px 10px",
    borderRadius: 6,
    fontSize: 11,
    fontWeight: 600,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.55 : 1,
    display: "inline-flex",
    alignItems: "center",
    gap: 5,
    fontFamily: "inherit",
  };
  if (variant === "primary") {
    return {
      ...base,
      border: `1px solid ${palette.accent}`,
      background: palette.accentSoft,
      color: palette.accent,
    };
  }
  if (variant === "info") {
    return {
      ...base,
      border: `1px solid ${palette.info}`,
      background: palette.infoSoft,
      color: palette.info,
    };
  }
  return {
    ...base,
    border: `1px solid ${palette.border}`,
    background: palette.surface,
    color: palette.text,
  };
}

function getInputStyle(palette: StudioPalette, isDark: boolean): React.CSSProperties {
  return {
    background: palette.codeBg,
    color: palette.text,
    colorScheme: isDark ? "dark" : "light",
    border: `1px solid ${palette.border}`,
    borderRadius: 6,
    padding: "5px 8px",
    fontSize: 11,
    fontFamily: "inherit",
    boxSizing: "border-box",
  };
}

function getCardStyle(palette: StudioPalette): React.CSSProperties {
  return {
    background: palette.surface,
    border: `1px solid ${palette.border}`,
    borderRadius: 8,
    padding: "10px 12px",
    display: "flex",
    flexDirection: "column",
    gap: 8,
  };
}

// ── 1. PcbSynthesizerDrawer ─────────────────────────────────────────────────

export interface PcbSynthesizerDrawerProps {
  colorMode?: "dark" | "light";
  initialPrompt?: string;
  initialDatasheetText?: string;
  onApplyPcb?: ((kicadPcb: string, kicadSch?: string) => void) | undefined;
  onClose?: (() => void) | undefined;
}

export const PcbSynthesizerDrawer: React.FC<PcbSynthesizerDrawerProps> = ({
  colorMode = "dark",
  initialPrompt,
  initialDatasheetText,
  onApplyPcb,
  onClose,
}) => {
  const isDark = colorMode === "dark";
  const palette = useMemo(() => createStudioPalette(colorMode), [colorMode]);
  const defaults = useMemo(
    () => createInitialStudioState({ initialPrompt, initialDatasheetText }).synthesizer,
    [initialPrompt, initialDatasheetText],
  );

  const [prompt, setPrompt] = useState(defaults.prompt);
  const [datasheetText, setDatasheetText] = useState(defaults.datasheetText);
  const [boardName, setBoardName] = useState(defaults.boardName);
  const [includeEnclosure, setIncludeEnclosure] = useState(defaults.includeEnclosure);
  const [includeQuote, setIncludeQuote] = useState(defaults.includeQuote);

  const [parsedSpec, setParsedSpec] = useState<ExtractedDatasheetSpec | null>(null);
  const [synthesisResult, setSynthesisResult] = useState<BoardSynthesisResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleParseDatasheet = () => {
    setError(null);
    if (!datasheetText.trim()) {
      setParsedSpec(null);
      setError("Enter datasheet text or pin table before parsing.");
      return;
    }
    try {
      const spec = parseDatasheetSpec(datasheetText);
      setParsedSpec(spec);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSynthesize = async () => {
    setError(null);
    if (!prompt.trim()) {
      setError("Enter a hardware prompt to synthesize a PCB.");
      return;
    }
    setBusy(true);
    try {
      const dsList = datasheetText.trim() ? [datasheetText] : undefined;
      if (dsList && !parsedSpec) {
        setParsedSpec(parseDatasheetSpec(datasheetText));
      }
      const res = await synthesizeBoardFromPrompt({
        prompt,
        ...(dsList ? { datasheetTexts: dsList } : {}),
        ...(boardName.trim() ? { boardName: boardName.trim() } : {}),
        includeEnclosure,
        includeQuote,
      });
      setSynthesisResult(res);
      if (res.parsedDatasheets.length > 0) {
        setParsedSpec(res.parsedDatasheets[0] ?? null);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const drcErrors = synthesisResult
    ? synthesisResult.drcReport.violations.filter((v) => v.severity === "error").length
    : 0;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div>
          <div style={{ fontWeight: 700, fontSize: 13 }}>Hardware Synthesizer (Prompt &amp; Datasheet → KiCad)</div>
          <div style={{ color: palette.muted, fontSize: 11 }}>
            Extract IC pinouts from datasheet text and synthesize routed `.kicad_pcb` + `.kicad_sch`
          </div>
        </div>
        {onClose && (
          <button type="button" onClick={onClose} style={getButtonStyle(palette)}>
            Close
          </button>
        )}
      </div>

      <div style={getCardStyle(palette)}>
        <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11, fontWeight: 600 }}>
          Hardware Design Prompt
          <textarea
            rows={3}
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
            placeholder={DEFAULT_SYNTHESIS_PROMPT}
            style={{ ...getInputStyle(palette, isDark), width: "100%", resize: "vertical" }}
          />
        </label>

        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 11, fontWeight: 600 }}>Optional Datasheet Text / Pin Table</span>
          <button
            type="button"
            onClick={() => setDatasheetText(DEFAULT_DATASHEET_SAMPLE)}
            style={{ ...getButtonStyle(palette), padding: "2px 8px", fontSize: 10 }}
          >
            Load BME280 Sample
          </button>
        </div>
        <textarea
          rows={4}
          value={datasheetText}
          onChange={(e) => setDatasheetText(e.target.value)}
          placeholder="Paste MPN, package, supply voltage, or pin table (e.g., Pin 1 | VDD | Power)..."
          style={{
            ...getInputStyle(palette, isDark),
            width: "100%",
            resize: "vertical",
            fontFamily: "var(--ms-font-mono, monospace)",
          }}
        />

        <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
            Board Name
            <input
              type="text"
              value={boardName}
              onChange={(e) => setBoardName(e.target.value)}
              placeholder="Auto"
              style={{ ...getInputStyle(palette, isDark), width: 150 }}
            />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
            <input type="checkbox" checked={includeEnclosure} onChange={(e) => setIncludeEnclosure(e.target.checked)} />
            Generate Enclosure
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
            <input type="checkbox" checked={includeQuote} onChange={(e) => setIncludeQuote(e.target.checked)} />
            Estimate Fab Quote
          </label>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" onClick={handleParseDatasheet} style={getButtonStyle(palette, "info")}>
            Parse Datasheet
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleSynthesize()}
            style={getButtonStyle(palette, "primary", busy)}
          >
            {busy ? "Synthesizing..." : "Synthesize Board"}
          </button>
          <button
            type="button"
            disabled={!synthesisResult}
            onClick={() => {
              if (synthesisResult) {
                onApplyPcb?.(synthesisResult.kicadPcb, synthesisResult.kicadSch);
              }
            }}
            style={getButtonStyle(palette, "primary", !synthesisResult)}
          >
            Apply to Editor
          </button>
        </div>
      </div>

      {error && (
        <div
          style={{
            padding: "8px 10px",
            borderRadius: 6,
            border: `1px solid ${palette.err}`,
            color: palette.err,
            fontSize: 11,
          }}
        >
          {error}
        </div>
      )}

      {parsedSpec && (
        <div style={getCardStyle(palette)}>
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}
          >
            <span style={{ fontWeight: 700, fontSize: 12 }}>
              Parsed Datasheet: {parsedSpec.mpn} ({parsedSpec.packageName})
            </span>
            {parsedSpec.supplyVoltageV !== undefined && (
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 600,
                  padding: "2px 7px",
                  borderRadius: 999,
                  background: palette.infoSoft,
                  color: palette.info,
                }}
              >
                VCC: {parsedSpec.supplyVoltageV}V
              </span>
            )}
          </div>
          {parsedSpec.pins.length > 0 && (
            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
                <thead>
                  <tr style={{ color: palette.muted, textAlign: "left", borderBottom: `1px solid ${palette.border}` }}>
                    <th style={{ padding: "4px 6px" }}>Pin</th>
                    <th style={{ padding: "4px 6px" }}>Name</th>
                    <th style={{ padding: "4px 6px" }}>Role</th>
                  </tr>
                </thead>
                <tbody>
                  {parsedSpec.pins.map((pin) => (
                    <tr key={`${pin.pinNumber}-${pin.name}`} style={{ borderBottom: `1px solid ${palette.border}` }}>
                      <td style={{ padding: "3px 6px", fontFamily: "var(--ms-font-mono, monospace)" }}>
                        {pin.pinNumber}
                      </td>
                      <td style={{ padding: "3px 6px", fontWeight: 600 }}>{pin.name}</td>
                      <td style={{ padding: "3px 6px", color: palette.muted }}>{pin.role}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {parsedSpec.recommendedPassives.length > 0 && (
            <div style={{ fontSize: 11, color: palette.muted }}>
              Recommended passives:{" "}
              {parsedSpec.recommendedPassives.map((p) => `${p.refPrefix}* ${p.value} (${p.footprint})`).join(", ")}
            </div>
          )}
        </div>
      )}

      {synthesisResult && (
        <div style={getCardStyle(palette)}>
          <div
            style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 6 }}
          >
            <span style={{ fontWeight: 700, fontSize: 12 }}>
              Synthesized: {synthesisResult.boardName} ({synthesisResult.widthMm}x{synthesisResult.heightMm}mm,{" "}
              {synthesisResult.layerCount}L)
            </span>
            <span
              style={{
                fontSize: 10,
                fontWeight: 700,
                padding: "2px 8px",
                borderRadius: 999,
                background: drcErrors === 0 ? palette.accentSoft : "rgba(251, 113, 133, 0.14)",
                color: drcErrors === 0 ? palette.accent : palette.err,
              }}
            >
              DRC: {drcErrors} error(s) • {(synthesisResult.drcReport.passRate * 100).toFixed(0)}% pass
            </span>
          </div>

          <div style={{ fontSize: 11, color: palette.muted }}>
            Route: {synthesisResult.routeReport.totalSegments} trace segments, {synthesisResult.routeReport.totalVias}{" "}
            vias • HPWL {synthesisResult.placementReport.finalHpwlMm.toFixed(1)}mm
          </div>

          <div style={{ overflowX: "auto", maxHeight: 180 }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
              <thead>
                <tr style={{ color: palette.muted, textAlign: "left", borderBottom: `1px solid ${palette.border}` }}>
                  <th style={{ padding: "4px 6px" }}>RefDes</th>
                  <th style={{ padding: "4px 6px" }}>Value</th>
                  <th style={{ padding: "4px 6px" }}>Footprint</th>
                  <th style={{ padding: "4px 6px" }}>MPN</th>
                </tr>
              </thead>
              <tbody>
                {synthesisResult.bom.map((item) => (
                  <tr key={item.refDes} style={{ borderBottom: `1px solid ${palette.border}` }}>
                    <td style={{ padding: "3px 6px", fontWeight: 600 }}>{item.refDes}</td>
                    <td style={{ padding: "3px 6px" }}>{item.value}</td>
                    <td style={{ padding: "3px 6px", color: palette.muted }}>{item.footprint}</td>
                    <td style={{ padding: "3px 6px", fontFamily: "var(--ms-font-mono, monospace)" }}>
                      {item.mpn ?? "—"}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {synthesisResult.stepsLog.length > 0 && (
            <pre
              style={{
                margin: 0,
                padding: 8,
                borderRadius: 6,
                background: palette.codeBg,
                border: `1px solid ${palette.border}`,
                fontSize: 10,
                fontFamily: "var(--ms-font-mono, monospace)",
                maxHeight: 110,
                overflowY: "auto",
                whiteSpace: "pre-wrap",
              }}
            >
              {synthesisResult.stepsLog.join("\n")}
            </pre>
          )}
        </div>
      )}
    </div>
  );
};

// ── 2. PcbCollabTimeMachineBar ──────────────────────────────────────────────

export interface PcbCollabTimeMachineBarProps {
  layout?: PCBLayout | null;
  session?: PcbCollabSession | null;
  colorMode?: "dark" | "light";
  onLayoutRollback?: ((layout: PCBLayout) => void) | undefined;
  onClose?: (() => void) | undefined;
}

export const PcbCollabTimeMachineBar: React.FC<PcbCollabTimeMachineBarProps> = ({
  layout,
  session: externalSession,
  colorMode = "dark",
  onLayoutRollback,
  onClose,
}) => {
  const isDark = colorMode === "dark";
  const palette = useMemo(() => createStudioPalette(colorMode), [colorMode]);
  const defaults = useMemo(() => createInitialStudioState().collab, []);

  const internalSession = useMemo(
    () => externalSession ?? createCollabSessionFromLayout(layout, defaults.peerId, defaults.displayName),
    [externalSession, layout, defaults.peerId, defaults.displayName],
  );

  const [, setRevision] = useState(0);
  const bump = () => setRevision((v) => v + 1);

  const [commentText, setCommentText] = useState(defaults.commentDraft);
  const [commentX, setCommentX] = useState("15");
  const [commentY, setCommentY] = useState("12");
  const [commentLayer, setCommentLayer] = useState(defaults.commentLayer);
  const [commentRefDes, setCommentRefDes] = useState(defaults.commentRefDes);
  const [snapshotLabel, setSnapshotLabel] = useState(defaults.snapshotLabel);
  const [diffBaseId, setDiffBaseId] = useState<string>("");
  const [diffTargetId, setDiffTargetId] = useState<string>("");
  const [statusMessage, setStatusMessage] = useState<string | null>(null);

  const peers: CollabPeerPresence[] = internalSession.getActivePeers();
  const comments: BoardComment[] = internalSession.getComments();
  const snapshots: TimeMachineSnapshot[] = internalSession.listSnapshots();

  const resolvedBaseId =
    diffBaseId && snapshots.some((s) => s.id === diffBaseId) ? diffBaseId : (snapshots[0]?.id ?? "");
  const resolvedTargetId =
    diffTargetId && snapshots.some((s) => s.id === diffTargetId)
      ? diffTargetId
      : (snapshots[snapshots.length - 1]?.id ?? "");

  let activeDiff: SnapshotDiff | null = null;
  if (resolvedBaseId && resolvedTargetId && resolvedBaseId !== resolvedTargetId) {
    try {
      activeDiff = internalSession.diffSnapshots(resolvedBaseId, resolvedTargetId);
    } catch {
      activeDiff = null;
    }
  }

  const handleAddComment = () => {
    const trimmed = commentText.trim();
    if (!trimmed) return;
    internalSession.addComment({
      text: trimmed,
      xMm: Number.parseFloat(commentX) || 0,
      yMm: Number.parseFloat(commentY) || 0,
      layer: commentLayer,
      ...(commentRefDes.trim() ? { refDes: commentRefDes.trim() } : {}),
    });
    setCommentText("");
    setStatusMessage("Pinned comment added.");
    bump();
  };

  const handleToggleResolve = (comment: BoardComment) => {
    internalSession.resolveComment(comment.id, !comment.resolved);
    bump();
  };

  const handleCreateSnapshot = () => {
    const label = snapshotLabel.trim() || `Snapshot ${snapshots.length + 1}`;
    const snap = internalSession.createSnapshot(label);
    setDiffTargetId(snap.id);
    setSnapshotLabel("");
    setStatusMessage(`Created snapshot "${snap.label}".`);
    bump();
  };

  const handleRollback = (snap: TimeMachineSnapshot) => {
    const restored = internalSession.rollbackToSnapshot(snap.id);
    setDiffTargetId(restored.id);
    setStatusMessage(`Rolled back to "${snap.label}".`);
    onLayoutRollback?.(restored.layout);
    bump();
  };

  const handleAddRemotePeerPreview = () => {
    const idx = peers.length + 1;
    const peerColors = ["#34d399", "#fbbf24", "#f472b6", "#a78bfa"];
    internalSession.updatePeerPresence({
      peerId: `peer-rev-${idx}`,
      displayName: `Reviewer ${idx}`,
      color: peerColors[idx % peerColors.length] ?? "#34d399",
      cursorMm: [12 + idx * 4, 14 + idx * 3],
      activeLayer: "TopCopper",
    });
    bump();
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div>
          <div style={{ fontWeight: 700, fontSize: 13 }}>CRDT Collaboration &amp; Time Machine</div>
          <div style={{ color: palette.muted, fontSize: 11 }}>
            Live peer cursors, pinned board review comments, structural snapshot diffs &amp; CRDT rollbacks
          </div>
        </div>
        {onClose && (
          <button type="button" onClick={onClose} style={getButtonStyle(palette)}>
            Close
          </button>
        )}
      </div>

      {/* Peer Presence Bar */}
      <div style={getCardStyle(palette)}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8 }}>
          <span style={{ fontWeight: 700, fontSize: 12 }}>Active Peers ({peers.length})</span>
          <button
            type="button"
            onClick={handleAddRemotePeerPreview}
            style={{ ...getButtonStyle(palette, "info"), padding: "2px 8px", fontSize: 10 }}
          >
            + Join Reviewer Peer
          </button>
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {peers.map((peer) => (
            <span
              key={peer.peerId}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                padding: "3px 8px",
                borderRadius: 999,
                border: `1px solid ${palette.border}`,
                background: palette.codeBg,
                fontSize: 11,
              }}
            >
              <span
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: "50%",
                  background: peer.color,
                  display: "inline-block",
                }}
              />
              <span style={{ fontWeight: 600 }}>{peer.displayName}</span>
              <span style={{ color: palette.muted, fontFamily: "var(--ms-font-mono, monospace)", fontSize: 10 }}>
                ({peer.cursorMm[0].toFixed(1)}, {peer.cursorMm[1].toFixed(1)})
                {peer.activeLayer ? ` • ${peer.activeLayer}` : ""}
                {peer.selectedRefDes ? ` • ${peer.selectedRefDes}` : ""}
              </span>
            </span>
          ))}
        </div>
      </div>

      {/* Pinned Comments */}
      <div style={getCardStyle(palette)}>
        <div style={{ fontWeight: 700, fontSize: 12 }}>Pinned Board Comments ({comments.length})</div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
          <input
            type="text"
            value={commentText}
            onChange={(e) => setCommentText(e.target.value)}
            placeholder="Review note (e.g., Widen 3V3 trace near U1)..."
            style={{ ...getInputStyle(palette, isDark), flex: "1 1 200px" }}
          />
          <input
            type="number"
            aria-label="Comment X mm"
            value={commentX}
            onChange={(e) => setCommentX(e.target.value)}
            style={{ ...getInputStyle(palette, isDark), width: 62 }}
            title="X (mm)"
          />
          <input
            type="number"
            aria-label="Comment Y mm"
            value={commentY}
            onChange={(e) => setCommentY(e.target.value)}
            style={{ ...getInputStyle(palette, isDark), width: 62 }}
            title="Y (mm)"
          />
          <select
            aria-label="Comment Layer"
            value={commentLayer}
            onChange={(e) => setCommentLayer(e.target.value)}
            style={getInputStyle(palette, isDark)}
          >
            <option value="F.Cu">F.Cu</option>
            <option value="B.Cu">B.Cu</option>
            <option value="Edge.Cuts">Edge.Cuts</option>
          </select>
          <input
            type="text"
            value={commentRefDes}
            onChange={(e) => setCommentRefDes(e.target.value)}
            placeholder="RefDes"
            style={{ ...getInputStyle(palette, isDark), width: 72 }}
          />
          <button type="button" onClick={handleAddComment} style={getButtonStyle(palette, "primary")}>
            Pin Comment
          </button>
        </div>

        {comments.length === 0 ? (
          <div style={{ fontSize: 11, color: palette.muted }}>No pinned comments yet.</div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 170, overflowY: "auto" }}>
            {comments.map((c) => (
              <div
                key={c.id}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  gap: 8,
                  padding: "6px 8px",
                  borderRadius: 6,
                  background: palette.codeBg,
                  border: `1px solid ${palette.border}`,
                  opacity: c.resolved ? 0.65 : 1,
                }}
              >
                <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                  <div style={{ fontSize: 11, fontWeight: 600 }}>
                    {c.author}
                    <span style={{ color: palette.muted, fontWeight: 400, marginLeft: 6 }}>
                      @ ({c.xMm.toFixed(1)}, {c.yMm.toFixed(1)}) {c.layer}
                      {c.refDes ? ` • ${c.refDes}` : ""}
                    </span>
                  </div>
                  <div style={{ fontSize: 11, textDecoration: c.resolved ? "line-through" : "none" }}>{c.text}</div>
                </div>
                <button
                  type="button"
                  onClick={() => handleToggleResolve(c)}
                  style={getButtonStyle(palette, c.resolved ? "secondary" : "primary")}
                >
                  {c.resolved ? "Reopen" : "Resolve"}
                </button>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Time Machine Snapshots */}
      <div style={getCardStyle(palette)}>
        <div
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: 8 }}
        >
          <span style={{ fontWeight: 700, fontSize: 12 }}>Time Machine Snapshots ({snapshots.length})</span>
          <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
            <input
              type="text"
              value={snapshotLabel}
              onChange={(e) => setSnapshotLabel(e.target.value)}
              placeholder="Snapshot label..."
              style={{ ...getInputStyle(palette, isDark), width: 160 }}
            />
            <button type="button" onClick={handleCreateSnapshot} style={getButtonStyle(palette, "primary")}>
              Create Snapshot
            </button>
          </div>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 160, overflowY: "auto" }}>
          {snapshots.map((snap) => (
            <div
              key={snap.id}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: 8,
                padding: "6px 8px",
                borderRadius: 6,
                background: palette.codeBg,
                border: `1px solid ${palette.border}`,
              }}
            >
              <div>
                <div style={{ fontWeight: 600, fontSize: 11 }}>{snap.label}</div>
                <div style={{ color: palette.muted, fontSize: 10, fontFamily: "var(--ms-font-mono, monospace)" }}>
                  Lamport L{snap.lamport} • {snap.layout.traces.length} traces • {snap.layout.vias.length} vias •{" "}
                  {snap.comments.length} comments
                </div>
              </div>
              <div style={{ display: "flex", gap: 6 }}>
                <button
                  type="button"
                  onClick={() => setDiffBaseId(snap.id)}
                  style={getButtonStyle(palette, resolvedBaseId === snap.id ? "info" : "secondary")}
                >
                  Base
                </button>
                <button
                  type="button"
                  onClick={() => setDiffTargetId(snap.id)}
                  style={getButtonStyle(palette, resolvedTargetId === snap.id ? "info" : "secondary")}
                >
                  Target
                </button>
                <button type="button" onClick={() => handleRollback(snap)} style={getButtonStyle(palette, "primary")}>
                  Rollback
                </button>
              </div>
            </div>
          ))}
        </div>

        {activeDiff && (
          <div
            style={{
              padding: "6px 8px",
              borderRadius: 6,
              background: palette.infoSoft,
              border: `1px solid ${palette.info}`,
              fontSize: 11,
            }}
          >
            <strong>Diff:</strong> {activeDiff.movedComponents.length} moved components, +{activeDiff.addedTraces}/-
            {activeDiff.removedTraces} traces, +{activeDiff.addedVias}/-{activeDiff.removedVias} vias, +
            {activeDiff.addedComments} comments
          </div>
        )}
        {statusMessage && <div style={{ fontSize: 11, color: palette.accent }}>{statusMessage}</div>}
      </div>
    </div>
  );
};

// ── 3. PcbFirmwareLabPanel ──────────────────────────────────────────────────

export interface PcbFirmwareLabPanelProps {
  layout?: PCBLayout | null;
  initialSketch?: string;
  colorMode?: "dark" | "light";
  onClose?: (() => void) | undefined;
}

const LED_COLOR_HEX: Record<string, string> = {
  red: "#ef4444",
  green: "#22c55e",
  blue: "#38bdf8",
  yellow: "#eab308",
  amber: "#f59e0b",
  orange: "#f97316",
  white: "#f8fafc",
  rgb: "#a855f7",
};

export const PcbFirmwareLabPanel: React.FC<PcbFirmwareLabPanelProps> = ({
  layout,
  initialSketch,
  colorMode = "dark",
  onClose,
}) => {
  const isDark = colorMode === "dark";
  const palette = useMemo(() => createStudioPalette(colorMode), [colorMode]);
  const defaults = useMemo(() => createInitialStudioState({ initialSketch }).firmware, [initialSketch]);

  const effectiveLayout = useMemo(() => layout ?? createDefaultFirmwareDemoLayout(), [layout]);

  const [sketch, setSketch] = useState(defaults.sketch);
  const [simVersion, setSimVersion] = useState(0);
  const [tickState, setTickState] = useState<FirmwareSimTickResult | null>(null);
  const [serialLog, setSerialLog] = useState<string[]>([]);
  const [sketchLoaded, setSketchLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const simRef = useRef<McuFirmwareSimulator | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const sim = new McuFirmwareSimulator(effectiveLayout, {
      tickPeriodUs: defaults.tickPeriodUs,
      vccVolts: defaults.vccVolts,
    });
    simRef.current = sim;
    setSketchLoaded(false);
    setError(null);
    const initial = sim.step(0);
    setTickState(initial);
    setSerialLog(sim.getSerialLog());
  }, [effectiveLayout, simVersion, defaults.tickPeriodUs, defaults.vccVolts]);

  useEffect(() => {
    const oled = tickState?.oled;
    const canvas = canvasRef.current;
    if (!oled || !canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const rgba = renderOledPixelsToRgba(oled.pixels, oled.width, oled.height);
    if (typeof ImageData === "function") {
      const imgData = new ImageData(new Uint8ClampedArray(rgba), oled.width, oled.height);
      ctx.putImageData(imgData, 0, 0);
    }
  }, [tickState]);

  const ensureSketchLoaded = (sim: McuFirmwareSimulator): boolean => {
    if (sketchLoaded) return true;
    try {
      sim.loadArduinoSketch(sketch);
      setSketchLoaded(true);
      setError(null);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
      return false;
    }
  };

  const handleStep = () => {
    const sim = simRef.current;
    if (!sim || !ensureSketchLoaded(sim)) return;
    try {
      const res = sim.step(1);
      setTickState(res);
      setSerialLog(sim.getSerialLog());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleRun = () => {
    const sim = simRef.current;
    if (!sim || !ensureSketchLoaded(sim)) return;
    try {
      const res = sim.runForMs(500);
      setTickState(res);
      setSerialLog(sim.getSerialLog());
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleReset = () => {
    setSimVersion((v) => v + 1);
  };

  const handleToggleButton = (refDes: string, nextPressed: boolean) => {
    const sim = simRef.current;
    if (!sim) return;
    try {
      sim.setButtonState(refDes, nextPressed);
      const res = sim.step(0);
      setTickState(res);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDownloadVcd = () => {
    const sim = simRef.current;
    if (!sim) return;
    const vcd = sim.exportVcd();
    downloadTextBlob("firmware_waveforms.vcd", vcd, "text/plain;charset=utf-8");
  };

  const mcuRefDes = simRef.current?.getPrimaryMcuRefDes() ?? "None";
  const leds = tickState?.leds ?? [];
  const buttons = tickState?.buttons ?? [];
  const oled = tickState?.oled;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div>
          <div style={{ fontWeight: 700, fontSize: 13 }}>MCU Firmware Lab (Arduino C-Subset → PCB Nets)</div>
          <div style={{ color: palette.muted, fontSize: 11 }}>
            Primary MCU: <strong>{mcuRefDes}</strong> • Tick {tickState?.tick ?? 0} •{" "}
            {((tickState?.timeUs ?? 0) / 1000).toFixed(1)} ms
          </div>
        </div>
        {onClose && (
          <button type="button" onClick={onClose} style={getButtonStyle(palette)}>
            Close
          </button>
        )}
      </div>

      <div style={getCardStyle(palette)}>
        <div
          style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 8, flexWrap: "wrap" }}
        >
          <span style={{ fontWeight: 700, fontSize: 12 }}>Firmware Sketch</span>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <button type="button" onClick={handleRun} style={getButtonStyle(palette, "primary")}>
              Run (500ms)
            </button>
            <button type="button" onClick={handleStep} style={getButtonStyle(palette, "info")}>
              Step
            </button>
            <button type="button" onClick={handleReset} style={getButtonStyle(palette)}>
              Reset
            </button>
            <button type="button" onClick={handleDownloadVcd} style={getButtonStyle(palette)}>
              Download VCD
            </button>
          </div>
        </div>

        <textarea
          rows={8}
          value={sketch}
          onChange={(e) => {
            setSketch(e.target.value);
            setSketchLoaded(false);
          }}
          style={{
            ...getInputStyle(palette, isDark),
            width: "100%",
            resize: "vertical",
            fontFamily: "var(--ms-font-mono, monospace)",
            lineHeight: 1.4,
          }}
        />
      </div>

      {error && (
        <div
          style={{
            padding: "8px 10px",
            borderRadius: 6,
            border: `1px solid ${palette.err}`,
            color: palette.err,
            fontSize: 11,
          }}
        >
          {error}
        </div>
      )}

      {/* Virtual Peripherals Grid */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 }}>
        {/* LEDs & Buttons */}
        <div style={getCardStyle(palette)}>
          <div style={{ fontWeight: 700, fontSize: 12 }}>Virtual LEDs ({leds.length})</div>
          {leds.length === 0 ? (
            <div style={{ fontSize: 11, color: palette.muted }}>No LEDs discovered on PCB nets.</div>
          ) : (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {leds.map((led) => {
                const hex = LED_COLOR_HEX[led.color.toLowerCase()] ?? "#ef4444";
                return (
                  <div
                    key={led.refDes}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      padding: "4px 8px",
                      borderRadius: 6,
                      background: palette.codeBg,
                      border: `1px solid ${palette.border}`,
                      fontSize: 11,
                    }}
                  >
                    <span
                      style={{
                        width: 11,
                        height: 11,
                        borderRadius: "50%",
                        background: led.on ? hex : "transparent",
                        border: `2px solid ${hex}`,
                        boxShadow: led.on ? `0 0 8px ${hex}` : "none",
                        opacity: led.on ? Math.max(0.35, led.brightness) : 0.4,
                      }}
                    />
                    <span style={{ fontWeight: 600 }}>{led.refDes}</span>
                    <span style={{ color: palette.muted, fontSize: 10 }}>{led.net}</span>
                  </div>
                );
              })}
            </div>
          )}

          <div style={{ fontWeight: 700, fontSize: 12, marginTop: 4 }}>Virtual Buttons ({buttons.length})</div>
          {buttons.length === 0 ? (
            <div style={{ fontSize: 11, color: palette.muted }}>No switches discovered on PCB nets.</div>
          ) : (
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {buttons.map((btn) => (
                <button
                  key={btn.refDes}
                  type="button"
                  onClick={() => handleToggleButton(btn.refDes, !btn.pressed)}
                  style={getButtonStyle(palette, btn.pressed ? "primary" : "secondary")}
                >
                  {btn.refDes} ({btn.pressed ? "PRESSED" : "RELEASED"})
                </button>
              ))}
            </div>
          )}
        </div>

        {/* 128x64 OLED Display */}
        <div style={getCardStyle(palette)}>
          <div style={{ fontWeight: 700, fontSize: 12 }}>
            128x64 OLED Display {oled ? `(${oled.refDes})` : "(Not Present)"}
          </div>
          {oled ? (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <canvas
                ref={canvasRef}
                width={oled.width}
                height={oled.height}
                aria-label="128x64 Virtual OLED Display"
                style={{
                  width: 256,
                  height: 128,
                  background: "#080c12",
                  border: `1px solid ${palette.border}`,
                  borderRadius: 6,
                  imageRendering: "pixelated",
                }}
              />
              <pre
                style={{
                  margin: 0,
                  padding: 6,
                  borderRadius: 6,
                  background: palette.codeBg,
                  border: `1px solid ${palette.border}`,
                  fontSize: 10,
                  fontFamily: "var(--ms-font-mono, monospace)",
                }}
              >
                {oled.textLines.length > 0 ? oled.textLines.join("\n") : "(display blank)"}
              </pre>
            </div>
          ) : (
            <div style={{ fontSize: 11, color: palette.muted }}>
              Add an SSD1306 / OLED component to the PCB netlist to enable live 128x64 framebuffer rendering.
            </div>
          )}
        </div>
      </div>

      {/* Serial Console */}
      <div style={getCardStyle(palette)}>
        <div style={{ fontWeight: 700, fontSize: 12 }}>Serial Console ({serialLog.length} lines)</div>
        <pre
          style={{
            margin: 0,
            padding: 8,
            borderRadius: 6,
            background: palette.codeBg,
            border: `1px solid ${palette.border}`,
            fontSize: 11,
            fontFamily: "var(--ms-font-mono, monospace)",
            maxHeight: 140,
            overflowY: "auto",
          }}
        >
          {serialLog.length > 0 ? serialLog.join("\n") : "(no serial output yet)"}
        </pre>
      </div>
    </div>
  );
};

// ── 4. PcbEnclosureAndOrderDrawer ───────────────────────────────────────────

export interface PcbEnclosureAndOrderDrawerProps {
  kicadSexpr?: string;
  layout?: PCBLayout | null;
  colorMode?: "dark" | "light";
  onClose?: (() => void) | undefined;
}

export const PcbEnclosureAndOrderDrawer: React.FC<PcbEnclosureAndOrderDrawerProps> = ({
  kicadSexpr,
  layout,
  colorMode = "dark",
  onClose,
}) => {
  const isDark = colorMode === "dark";
  const palette = useMemo(() => createStudioPalette(colorMode), [colorMode]);
  const defaults = useMemo(() => createInitialStudioState().enclosure, []);

  const [wallThicknessMm, setWallThicknessMm] = useState(defaults.wallThicknessMm);
  const [xyClearanceMm, setXyClearanceMm] = useState(defaults.xyClearanceMm);
  const [bottomClearanceMm, setBottomClearanceMm] = useState(defaults.bottomClearanceMm);
  const [topHeadroomMm, setTopHeadroomMm] = useState(defaults.topHeadroomMm);
  const [includeLid, setIncludeLid] = useState(defaults.includeLid);
  const [autoPortCutouts, setAutoPortCutouts] = useState(defaults.autoPortCutouts);

  const [quantity, setQuantity] = useState(defaults.quantity);
  const [surfaceFinish, setSurfaceFinish] = useState<SurfaceFinishOption>(defaults.surfaceFinish);
  const [assembleSmt, setAssembleSmt] = useState(defaults.assembleSmt);
  const [orderVendor, setOrderVendor] = useState<OrderVendor>(defaults.orderVendor);
  const [shippingName, setShippingName] = useState("Engineering Lab");
  const [shippingCountry, setShippingCountry] = useState("US");

  const [enclosureResult, setEnclosureResult] = useState<PcbEnclosureResult | null>(null);
  const [quoteComparison, setQuoteComparison] = useState<FabQuoteComparison | null>(null);
  const [orderPayload, setOrderPayload] = useState<FabOrderPayload | null>(null);
  const [orderResult, setOrderResult] = useState<FabOrderSubmissionResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const resolvedLayout = useMemo<PCBLayout>(() => {
    if (layout) return layout;
    if (kicadSexpr?.trim()) {
      try {
        return kicadBoardToPcbLayout(parseKiCadBoard(kicadSexpr));
      } catch {
        return createEmptyFallbackPcbLayout();
      }
    }
    return createEmptyFallbackPcbLayout();
  }, [layout, kicadSexpr]);

  const handleGenerateEnclosure = () => {
    setError(null);
    try {
      const opts: PcbEnclosureOptions = {
        wallThicknessMm,
        xyClearanceMm,
        bottomClearanceMm,
        topHeadroomMm,
        includeLid,
        autoPortCutouts,
      };
      const res = generatePcbEnclosure(resolvedLayout, opts);
      setEnclosureResult(res);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleEstimateQuotes = async () => {
    setError(null);
    if (!kicadSexpr?.trim()) {
      setError("A .kicad_pcb S-expression source is required to estimate fab quotes.");
      return;
    }
    setBusy(true);
    try {
      const comparison = await estimateFabQuote(kicadSexpr, {
        quantity,
        surfaceFinish,
        assembleSmt,
      });
      setQuoteComparison(comparison);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePreviewOrder = async () => {
    setError(null);
    if (!kicadSexpr?.trim()) {
      setError("A .kicad_pcb S-expression source is required to preview a fab order.");
      return;
    }
    setBusy(true);
    try {
      const payload = await buildFabOrderPayload(kicadSexpr, {
        vendor: orderVendor,
        quantity,
        surfaceFinish,
        assembleSmt,
        shippingAddress: {
          name: shippingName.trim() || "Engineering Lab",
          country: shippingCountry.trim() || "US",
        },
      });
      const submission = await submitFabOrder(payload, { dryRun: true });
      setOrderPayload(payload);
      setOrderResult(submission);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const quoteRows = useMemo(() => (quoteComparison ? formatQuoteSummaryRows(quoteComparison) : []), [quoteComparison]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <div>
          <div style={{ fontWeight: 700, fontSize: 13 }}>3D Enclosure STEP &amp; Multi-Vendor Fab Ordering</div>
          <div style={{ color: palette.muted, fontSize: 11 }}>
            Parametric CAD enclosure with auto port cutouts, interference check, vendor quotes &amp; dry-run order
          </div>
        </div>
        {onClose && (
          <button type="button" onClick={onClose} style={getButtonStyle(palette)}>
            Close
          </button>
        )}
      </div>

      {error && (
        <div
          style={{
            padding: "8px 10px",
            borderRadius: 6,
            border: `1px solid ${palette.err}`,
            color: palette.err,
            fontSize: 11,
          }}
        >
          {error}
        </div>
      )}

      {/* 3D Enclosure Generator */}
      <div style={getCardStyle(palette)}>
        <div style={{ fontWeight: 700, fontSize: 12 }}>Parametric 3D Enclosure Options</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            Wall (mm)
            <input
              type="number"
              step={0.5}
              min={0.8}
              value={wallThicknessMm}
              onChange={(e) => setWallThicknessMm(Number(e.target.value))}
              style={{ ...getInputStyle(palette, isDark), width: 64 }}
            />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            XY Clear (mm)
            <input
              type="number"
              step={0.5}
              min={0.2}
              value={xyClearanceMm}
              onChange={(e) => setXyClearanceMm(Number(e.target.value))}
              style={{ ...getInputStyle(palette, isDark), width: 64 }}
            />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            Bottom (mm)
            <input
              type="number"
              step={0.5}
              min={0.5}
              value={bottomClearanceMm}
              onChange={(e) => setBottomClearanceMm(Number(e.target.value))}
              style={{ ...getInputStyle(palette, isDark), width: 64 }}
            />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            Headroom (mm)
            <input
              type="number"
              step={0.5}
              min={0.5}
              value={topHeadroomMm}
              onChange={(e) => setTopHeadroomMm(Number(e.target.value))}
              style={{ ...getInputStyle(palette, isDark), width: 64 }}
            />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
            <input type="checkbox" checked={includeLid} onChange={(e) => setIncludeLid(e.target.checked)} />
            Include Lid
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
            <input type="checkbox" checked={autoPortCutouts} onChange={(e) => setAutoPortCutouts(e.target.checked)} />
            Auto Port Cutouts
          </label>
        </div>

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <button type="button" onClick={handleGenerateEnclosure} style={getButtonStyle(palette, "primary")}>
            Generate 3D Enclosure
          </button>
          {enclosureResult && (
            <>
              <button
                type="button"
                onClick={() => downloadTextBlob("pcb_enclosure.step", enclosureResult.stepEnclosure)}
                style={getButtonStyle(palette, "info")}
              >
                Download Enclosure STEP
              </button>
              <button
                type="button"
                onClick={() => downloadTextBlob("pcba_with_enclosure.step", enclosureResult.stepCombined)}
                style={getButtonStyle(palette)}
              >
                Download Combined STEP
              </button>
            </>
          )}
        </div>

        {enclosureResult && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  padding: "2px 8px",
                  borderRadius: 999,
                  background: enclosureResult.clearanceReport.isCompliant
                    ? palette.accentSoft
                    : "rgba(251, 113, 133, 0.14)",
                  color: enclosureResult.clearanceReport.isCompliant ? palette.accent : palette.err,
                }}
              >
                Clearance: {enclosureResult.clearanceReport.isCompliant ? "PASS" : "INTERFERENCE"} (
                {enclosureResult.clearanceReport.collisions.length} collisions,{" "}
                {enclosureResult.clearanceReport.clearanceViolations.length} violations)
              </span>
              <span style={{ fontSize: 11, color: palette.muted }}>
                Outer: {enclosureResult.dimensionsMm.outerWidth.toFixed(1)} x{" "}
                {enclosureResult.dimensionsMm.outerLength.toFixed(1)} x{" "}
                {enclosureResult.dimensionsMm.outerHeight.toFixed(1)} mm • {enclosureResult.standoffs.length} standoffs
                • {enclosureResult.cutouts.length} port cutouts
              </span>
            </div>
            {enclosureResult.cutouts.length > 0 && (
              <div style={{ fontSize: 11, color: palette.muted }}>
                Cutouts:{" "}
                {enclosureResult.cutouts
                  .map((c) => `${c.refDes} (${c.side} ${c.widthMm.toFixed(1)}x${c.heightMm.toFixed(1)}mm)`)
                  .join(", ")}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Multi-Vendor Fab Quote & Order Preview */}
      <div style={getCardStyle(palette)}>
        <div style={{ fontWeight: 700, fontSize: 12 }}>Fab Quotes &amp; Dry-Run Order</div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            Qty
            <input
              type="number"
              min={1}
              step={1}
              value={quantity}
              onChange={(e) => setQuantity(Math.max(1, Math.floor(Number(e.target.value) || 1)))}
              style={{ ...getInputStyle(palette, isDark), width: 64 }}
            />
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            Finish
            <select
              value={surfaceFinish}
              onChange={(e) => setSurfaceFinish(e.target.value as SurfaceFinishOption)}
              style={getInputStyle(palette, isDark)}
            >
              <option value="HASL">HASL</option>
              <option value="LEAD_FREE_HASL">Lead-Free HASL</option>
              <option value="ENIG">ENIG</option>
            </select>
          </label>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
            <input type="checkbox" checked={assembleSmt} onChange={(e) => setAssembleSmt(e.target.checked)} />
            SMT Assembly
          </label>
          <button
            type="button"
            disabled={busy}
            onClick={() => void handleEstimateQuotes()}
            style={getButtonStyle(palette, "info", busy)}
          >
            Estimate Fab Quotes
          </button>
        </div>

        {quoteRows.length > 0 && (
          <div style={{ overflowX: "auto" }}>
            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 11 }}>
              <thead>
                <tr style={{ color: palette.muted, textAlign: "left", borderBottom: `1px solid ${palette.border}` }}>
                  <th style={{ padding: "4px 6px" }}>Vendor</th>
                  <th style={{ padding: "4px 6px" }}>PCB</th>
                  <th style={{ padding: "4px 6px" }}>Assembly</th>
                  <th style={{ padding: "4px 6px" }}>Shipping</th>
                  <th style={{ padding: "4px 6px" }}>Total</th>
                  <th style={{ padding: "4px 6px" }}>Unit</th>
                  <th style={{ padding: "4px 6px" }}>Lead Time</th>
                </tr>
              </thead>
              <tbody>
                {quoteRows.map((row) => (
                  <tr key={row.vendor} style={{ borderBottom: `1px solid ${palette.border}` }}>
                    <td style={{ padding: "4px 6px", fontWeight: 600 }}>
                      {row.vendorLabel}
                      {row.isCheapest && (
                        <span
                          style={{
                            marginLeft: 6,
                            fontSize: 9,
                            padding: "1px 5px",
                            borderRadius: 999,
                            background: palette.accentSoft,
                            color: palette.accent,
                          }}
                        >
                          Cheapest
                        </span>
                      )}
                      {row.isFastest && (
                        <span
                          style={{
                            marginLeft: 4,
                            fontSize: 9,
                            padding: "1px 5px",
                            borderRadius: 999,
                            background: palette.infoSoft,
                            color: palette.info,
                          }}
                        >
                          Fastest
                        </span>
                      )}
                    </td>
                    <td style={{ padding: "4px 6px" }}>{row.pcbCostLabel}</td>
                    <td style={{ padding: "4px 6px" }}>{row.assemblyCostLabel}</td>
                    <td style={{ padding: "4px 6px" }}>{row.shippingLabel}</td>
                    <td style={{ padding: "4px 6px", fontWeight: 700 }}>{row.totalCostLabel}</td>
                    <td style={{ padding: "4px 6px" }}>{row.unitCostLabel}</td>
                    <td style={{ padding: "4px 6px" }}>{row.leadTimeLabel}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center", marginTop: 4 }}>
          <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11 }}>
            Order Vendor
            <select
              value={orderVendor}
              onChange={(e) => setOrderVendor(e.target.value as OrderVendor)}
              style={getInputStyle(palette, isDark)}
            >
              <option value="jlcpcb">JLCPCB</option>
              <option value="pcbway">PCBWay</option>
              <option value="macrofab">MacroFab</option>
            </select>
          </label>
          <input
            type="text"
            value={shippingName}
            onChange={(e) => setShippingName(e.target.value)}
            placeholder="Recipient"
            style={{ ...getInputStyle(palette, isDark), width: 130 }}
          />
          <input
            type="text"
            value={shippingCountry}
            onChange={(e) => setShippingCountry(e.target.value)}
            placeholder="Country"
            style={{ ...getInputStyle(palette, isDark), width: 64 }}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void handlePreviewOrder()}
            style={getButtonStyle(palette, "primary", busy)}
          >
            Preview Order (Dry Run)
          </button>
        </div>

        {orderResult && orderPayload && (
          <div
            style={{
              padding: "8px 10px",
              borderRadius: 6,
              background: palette.codeBg,
              border: `1px solid ${palette.border}`,
              display: "flex",
              flexDirection: "column",
              gap: 4,
              fontSize: 11,
            }}
          >
            <div style={{ fontWeight: 700 }}>
              Order Preview: {orderResult.orderId} ({orderResult.status})
            </div>
            <div>
              Total:{" "}
              <strong>
                ${orderResult.totalCostUsd.toFixed(2)} {orderResult.currency}
              </strong>{" "}
              • Lead time: {orderResult.estimatedLeadTimeDays} days • {orderResult.fileCount} Gerber/drill files •{" "}
              {orderPayload.bomSummary.matchedLines}/{orderPayload.bomSummary.uniqueLines} matched BOM lines
            </div>
            {orderResult.validationWarnings.length > 0 && (
              <div style={{ color: palette.warn }}>Warnings: {orderResult.validationWarnings.join("; ")}</div>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

// ── 5. PcbStudioOverlay ─────────────────────────────────────────────────────

export interface PcbStudioOverlayProps {
  defaultTab?: PcbStudioTab;
  kicadSexpr?: string;
  layout?: PCBLayout | null;
  colorMode?: "dark" | "light";
  onApplyPcb?: ((kicadPcb: string, kicadSch?: string) => void) | undefined;
  onLayoutRollback?: ((layout: PCBLayout) => void) | undefined;
  onClose?: (() => void) | undefined;
}

const STUDIO_TABS: ReadonlyArray<{ id: PcbStudioTab; label: string }> = [
  { id: "synthesize", label: "Synthesize" },
  { id: "collab", label: "Collab & History" },
  { id: "firmware", label: "Firmware Lab" },
  { id: "enclosure", label: "3D Enclosure & Order" },
];

export const PcbStudioOverlay: React.FC<PcbStudioOverlayProps> = ({
  defaultTab = "synthesize",
  kicadSexpr,
  layout,
  colorMode = "dark",
  onApplyPcb,
  onLayoutRollback,
  onClose,
}) => {
  const palette = useMemo(() => createStudioPalette(colorMode), [colorMode]);
  const [activeTab, setActiveTab] = useState<PcbStudioTab>(defaultTab);

  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 12,
        background: palette.bg,
        color: palette.text,
        border: `1px solid ${palette.border}`,
        borderRadius: 10,
        padding: "12px 14px",
        fontFamily: "var(--ms-font-sans, -apple-system, BlinkMacSystemFont, sans-serif)",
        fontSize: 12,
        boxSizing: "border-box",
      }}
    >
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: 8,
          borderBottom: `1px solid ${palette.border}`,
          paddingBottom: 8,
        }}
      >
        <div
          role="tablist"
          aria-label="KiCad Studio Sub-Panels"
          style={{
            display: "inline-flex",
            borderRadius: 6,
            border: `1px solid ${palette.border}`,
            overflow: "hidden",
            background: palette.surface,
            flexWrap: "wrap",
          }}
        >
          {STUDIO_TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                style={{
                  padding: "5px 11px",
                  fontSize: 11,
                  fontWeight: active ? 600 : 500,
                  border: "none",
                  cursor: "pointer",
                  background: active ? palette.accentSoft : "transparent",
                  color: active ? palette.accent : palette.muted,
                  fontFamily: "inherit",
                }}
              >
                {tab.label}
              </button>
            );
          })}
        </div>

        {onClose && (
          <button type="button" onClick={onClose} style={getButtonStyle(palette)}>
            Close Studio
          </button>
        )}
      </div>

      {activeTab === "synthesize" && <PcbSynthesizerDrawer colorMode={colorMode} onApplyPcb={onApplyPcb} />}
      {activeTab === "collab" && (
        <PcbCollabTimeMachineBar layout={layout} colorMode={colorMode} onLayoutRollback={onLayoutRollback} />
      )}
      {activeTab === "firmware" && <PcbFirmwareLabPanel layout={layout} colorMode={colorMode} />}
      {activeTab === "enclosure" && (
        <PcbEnclosureAndOrderDrawer kicadSexpr={kicadSexpr} layout={layout} colorMode={colorMode} />
      )}
    </div>
  );
};
