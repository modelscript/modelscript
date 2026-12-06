// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Multimodal Datasheet & Prompt-to-PCB Hardware Synthesis Orchestrator.
 *
 * Parses IC datasheet specifications (MPN, package, supply voltage, pin table,
 * recommended decoupling/pull-ups) and synthesizes complete KiCad 8 schematics
 * (`.kicad_sch`) and routed/poured PCBs (`.kicad_pcb`) from natural-language
 * hardware prompts, backed by live/offline part search, auto-placement,
 * multi-layer PathFinder autorouting, DRC verification, 3D enclosure STEP
 * generation, and fab-quote estimation.
 */

import {
  DEFAULT_DESIGN_RULES,
  generatePcbEnclosure,
  runDRC,
  type AutoplaceResult,
  type AutorouteReport,
  type DRCPad,
  type DRCResult,
  type PcbEnclosureResult,
  type Point2D,
  type RenderTrace,
  type RenderVia,
} from "@modelscript/eda/ecad";
import {
  addFootprintsToKiCadBoard,
  addKiCadGroundPour,
  connectKiCadNets,
  createEmptyKiCadBoard,
  type AddFootprintPartInput,
  type KiCadNetConnection,
} from "./board-builder.js";
import { kicadBoardToPcbLayout } from "./cad-bridge.js";
import { exportToKiCadSchematic } from "./export.js";
import { autoplaceKiCadBoard } from "./layout/autoplace-board.js";
import { autorouteKiCadBoard } from "./layout/autoroute-board.js";
import {
  estimateFabQuote,
  searchParts,
  type FabQuoteComparison,
  type PartSearchQuery,
  type PartSearchResult,
} from "./live-providers.js";
import { parseKiCadBoard } from "./parser/kicad-parser.js";
import type {
  KiCadBoard,
  KiCadJunction,
  KiCadLabel,
  KiCadLibPin,
  KiCadLibSymbol,
  KiCadNoConnect,
  KiCadPinElectricalType,
  KiCadSchematic,
  KiCadSymbolInstance,
  KiCadWire,
} from "./types.js";

// ── Public Interfaces ──

export type DatasheetPinRole = "power" | "ground" | "io" | "clock" | "analog" | "reset";

export interface ExtractedDatasheetPin {
  pinNumber: string;
  name: string;
  role: DatasheetPinRole;
}

export interface RecommendedPassive {
  refPrefix: string;
  value: string;
  footprint: string;
  reason: string;
}

export interface ExtractedDatasheetSpec {
  mpn: string;
  packageName: string;
  supplyVoltageV?: number;
  pins: ExtractedDatasheetPin[];
  recommendedPassives: RecommendedPassive[];
}

export interface BoardSynthesisRequest {
  prompt: string;
  datasheetTexts?: string[] | undefined;
  boardName?: string | undefined;
  includeEnclosure?: boolean | undefined;
  includeQuote?: boolean | undefined;
  seed?: number | undefined;
}

export interface SynthesizedBomItem {
  refDes: string;
  value: string;
  footprint: string;
  mpn?: string;
  jlcpcbBasic?: boolean;
}

export interface BoardSynthesisResult {
  boardName: string;
  widthMm: number;
  heightMm: number;
  layerCount: number;
  kicadSch: string;
  kicadPcb: string;
  bom: SynthesizedBomItem[];
  drcReport: DRCResult;
  placementReport: AutoplaceResult;
  routeReport: AutorouteReport;
  enclosure?: PcbEnclosureResult;
  fabQuote?: FabQuoteComparison;
  parsedDatasheets: ExtractedDatasheetSpec[];
  stepsLog: string[];
}

// ── 1. Datasheet Parser ──

const KNOWN_MPN_REGEX =
  /\b(STM32[A-Z0-9-]+|ESP32[A-Z0-9-]*|ATTINY\d+[A-Z0-9-]*|ATMEGA\d+[A-Z0-9-]*|RP2040|NRF52\d+[A-Z0-9-]*|AMS1117(?:-\d\.\d)?|AP2112K(?:-\d\.\d[A-Z0-9]*)?|TPS\d+[A-Z0-9]*|LM\d+[A-Z0-9]*|NE555[A-Z0-9]*|TCAN\d+[A-Z0-9]*|MCP\d+[A-Z0-9]*|CH340[A-Z0-9]*|CP2102[A-Z0-9-]*|BME280|MPU6050|INA219|ADS1115|MAX\d+[A-Z0-9]*)\b/i;

const EXPLICIT_MPN_REGEX =
  /(?:^|\n|\s)(?:MPN|Part\s*(?:Number|No\.?|#)|Device\s*(?:Name)?|Ordering\s*(?:Code|Part)|Model)\s*[:=-]\s*([A-Za-z0-9][A-Za-z0-9._/-]{2,})/i;

const PACKAGE_PATTERNS: Array<{ re: RegExp; format: (m: RegExpExecArray) => string }> = [
  { re: /\b(ESP32-S3-WROOM-1)\b/i, format: () => "ESP32-S3-WROOM-1" },
  {
    re: /\b(UFQFPN|VQFN|WQFN|LQFP|TQFP|QFP|QFN|DFN)[-\s]?(\d{1,3})\b/i,
    format: (m) => `${m[1]!.toUpperCase()}-${m[2]!}`,
  },
  { re: /\b(TSSOP|SSOP|MSOP|SOIC|SOP|PDIP|DIP)[-\s]?(\d{1,3})\b/i, format: (m) => `${m[1]!.toUpperCase()}-${m[2]!}` },
  {
    re: /\b(\d{1,3})[-\s]?(?:pin|lead|ld)?[-\s]?(QFN|QFP|LQFP|TQFP|SOIC|TSSOP|SSOP|MSOP|DIP)\b/i,
    format: (m) => `${m[2]!.toUpperCase()}-${m[1]!}`,
  },
  { re: /\bSOT[-\s]?23[-\s]?(\d)\b/i, format: (m) => `SOT-23-${m[1]!}` },
  { re: /\bSOT[-\s]?223\b/i, format: () => "SOT-223" },
  { re: /\bSOT[-\s]?23\b/i, format: () => "SOT-23" },
  { re: /\bSOD[-\s]?123\b/i, format: () => "SOD-123" },
  { re: /\bTO[-\s]?220\b/i, format: () => "TO-220" },
  { re: /\bBGA[-\s]?(\d{2,4})\b/i, format: (m) => `BGA-${m[1]!}` },
  { re: /\b(0201|0402|0603|0805|1206)\b/, format: (m) => m[1]! },
];

function extractMpn(text: string): string {
  const explicit = EXPLICIT_MPN_REGEX.exec(text);
  if (explicit?.[1]) return explicit[1].trim();

  const known = KNOWN_MPN_REGEX.exec(text);
  if (known?.[1]) return known[1].trim().toUpperCase();

  const lines = text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  for (const line of lines.slice(0, 6)) {
    const tokens = line.split(/[\s,;|()]+/);
    for (const tok of tokens) {
      if (
        /^[A-Z][A-Z0-9-]{3,}$/.test(tok) &&
        /\d/.test(tok) &&
        !/^(QFN|SOIC|TSSOP|SOT|DIP|LQFP|REV|VER|PIN|VCC|VDD|GND)/i.test(tok)
      ) {
        return tok;
      }
    }
  }
  return "UNKNOWN-IC";
}

function extractPackageName(text: string, pinCountHint: number): string {
  for (const pat of PACKAGE_PATTERNS) {
    const m = pat.re.exec(text);
    if (m) return pat.format(m);
  }
  if (pinCountHint >= 24) return "QFN-32";
  if (pinCountHint >= 12) return "SOIC-16";
  if (pinCountHint >= 6) return "SOIC-8";
  if (pinCountHint === 5) return "SOT-23-5";
  if (pinCountHint >= 3) return "SOT-23";
  return "SOIC-8";
}

function extractSupplyVoltage(text: string): number | undefined {
  const lines = text.split(/\r?\n/);
  const filteredText = lines.filter((l) => !/abs(?:olute)?\s+max/i.test(l)).join("\n");

  const nominalRe =
    /(?:operating|supply|nominal|recommended|vcc|vdd|vin|vout)\s*(?:voltage|supply|rail)?\s*[:=-]?\s*(\d+(?:\.\d+)?)\s*V\b/i;
  const nomMatch = nominalRe.exec(filteredText);
  if (nomMatch?.[1]) {
    const v = Number.parseFloat(nomMatch[1]);
    if (Number.isFinite(v) && v > 0 && v <= 48) return v;
  }

  const rangeRe = /(\d+(?:\.\d+)?)\s*V?\s*(?:to|-|~)\s*(\d+(?:\.\d+)?)\s*V\b/i;
  const rangeMatch = rangeRe.exec(filteredText);
  if (rangeMatch?.[1] && rangeMatch[2]) {
    const lo = Number.parseFloat(rangeMatch[1]);
    const hi = Number.parseFloat(rangeMatch[2]);
    if (Number.isFinite(lo) && Number.isFinite(hi) && hi >= lo) {
      if (lo <= 3.3 && 3.3 <= hi) return 3.3;
      if (lo <= 5.0 && 5.0 <= hi) return 5.0;
      return Math.round((lo + hi) * 0.5 * 100) / 100;
    }
  }

  const standaloneRe = /\b(1\.8|2\.5|3\.3|5\.0|5|12)\s*V\b/i;
  const stMatch = standaloneRe.exec(filteredText);
  if (stMatch?.[1]) {
    const v = Number.parseFloat(stMatch[1]);
    if (Number.isFinite(v)) return v;
  }

  return undefined;
}

function classifyPinRole(name: string, detailText = ""): DatasheetPinRole {
  const n = name.trim().toUpperCase();
  const d = detailText.trim().toUpperCase();

  if (/^(?:GND|AGND|DGND|PGND|VSS|AVSS|DVSS|GROUND|EP|EPAD|THERMAL)$/.test(n) || /\b(?:GROUND|GND|VSS)\b/.test(d)) {
    return "ground";
  }
  if (/^(?:NRST|RST|RESET|NRESET|MCLR|CHIP_PU|EN|RST_N)$/.test(n) || /\bRESET\b/.test(n) || /\bRESET\b/.test(d)) {
    return "reset";
  }
  if (
    /^(?:CLK|SCLK|SCK|XTAL\d*|OSC(?:_?(?:IN|OUT))?|XIN|XOUT|MCLK|BCLK|HSE|LSE)$/.test(n) ||
    /\b(?:CLOCK|XTAL|OSCILLATOR)\b/.test(d)
  ) {
    return "clock";
  }
  if (/^(?:ADC\d*|DAC\d*|AIN\d*|AOUT\d*|VREF|ANA\d*|COMP\d*)$/.test(n) || /\b(?:ANALOG|ADC|DAC)\b/.test(d)) {
    return "analog";
  }
  if (
    /^(?:VCC|VDD|VDDA|VDDD|VDDIO|VIN|VOUT|VBUS|VBAT|AVDD|DVDD|PWR|3V3|5V)$/.test(n) ||
    /\b(?:POWER|SUPPLY|VCC|VDD)\b/.test(d)
  ) {
    return "power";
  }
  return "io";
}

function isPinTableHeaderOrSeparator(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return true;
  if (/^[\s|+\-=:]+$/.test(trimmed)) return true;
  if (/^(?:\|\s*)?(?:pin(?:\s*no\.?|\s*#)?|#|number)\s*[|\t,]/i.test(trimmed)) return true;
  return false;
}

function parsePinRow(line: string, fallbackIndex: number): ExtractedDatasheetPin | null {
  if (isPinTableHeaderOrSeparator(line)) return null;
  const trimmed = line.trim();

  // 1. Pipe-delimited row: "Pin 1 | VCC | Power | ..." or "| 1 | PA0 | GPIO |"
  if (trimmed.includes("|")) {
    const cells = trimmed
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((c) => c.trim())
      .filter((c) => c.length > 0);
    if (cells.length >= 2) {
      const pinMatch = /^(?:Pin\s*)?([A-Za-z]?\d+)$/i.exec(cells[0]!);
      if (pinMatch?.[1]) {
        const pinNumber = pinMatch[1];
        const name = cells[1]!;
        const detail = cells.slice(2).join(" ");
        return { pinNumber, name, role: classifyPinRole(name, detail) };
      }
    }
  }

  // 2. "Pin 1: VCC (Power)" or "1: GND - Ground" or "1 - PA0 (GPIO)"
  const numPrefixRe = /^(?:Pin\s+)?([A-Za-z]?\d+)\s*[:-]\s*([A-Za-z0-9_/+~]+)(?:\s*(?:[-–|:]|\()\s*(.+?)\)?)?$/i;
  const numMatch = numPrefixRe.exec(trimmed);
  if (numMatch?.[1] && numMatch[2]) {
    const pinNumber = numMatch[1];
    const name = numMatch[2];
    const detail = numMatch[3] ?? "";
    return { pinNumber, name, role: classifyPinRole(name, detail) };
  }

  // 3. Space/tab separated row: "1   VCC   Power   3.3V supply"
  const colMatch = /^(?:Pin\s+)?(\d{1,3})\s{2,}([A-Za-z0-9_/+~]+)(?:\s+(.+))?$/i.exec(trimmed);
  if (colMatch?.[1] && colMatch[2]) {
    const pinNumber = colMatch[1];
    const name = colMatch[2];
    const detail = colMatch[3] ?? "";
    return { pinNumber, name, role: classifyPinRole(name, detail) };
  }

  // 4. Bare pin with role parenthetical: "PA0 (GPIO)" or "NRST (Reset)"
  const bareParenRe = /^([A-Z][A-Z0-9_/+~]{1,15})\s*\(([^)]+)\)$/i;
  const bareMatch = bareParenRe.exec(trimmed);
  if (bareMatch?.[1] && bareMatch[2]) {
    const name = bareMatch[1];
    const detail = bareMatch[2];
    if (!/^(?:typical|maximum|minimum|note|example|figure|table)$/i.test(name)) {
      return {
        pinNumber: String(fallbackIndex),
        name,
        role: classifyPinRole(name, detail),
      };
    }
  }

  return null;
}

/**
 * Extracts structured IC specifications (MPN, package, supply voltage, typed pin
 * table, and recommended decoupling/pull-up passives) from datasheet text.
 */
export function parseDatasheetSpec(datasheetText: string): ExtractedDatasheetSpec {
  const mpn = extractMpn(datasheetText);
  const supplyVoltageV = extractSupplyVoltage(datasheetText);

  const pins: ExtractedDatasheetPin[] = [];
  const seenPins = new Set<string>();
  let fallbackIndex = 1;

  for (const line of datasheetText.split(/\r?\n/)) {
    const parsed = parsePinRow(line, fallbackIndex);
    if (!parsed) continue;
    const key = `${parsed.pinNumber}:${parsed.name}`;
    if (seenPins.has(key)) continue;
    seenPins.add(key);
    pins.push(parsed);
    fallbackIndex++;
  }

  const packageName = extractPackageName(datasheetText, pins.length);

  const recommendedPassives: RecommendedPassive[] = [];
  const powerPins = pins.filter((p) => p.role === "power");
  const resetPins = pins.filter((p) => p.role === "reset");
  const clockPins = pins.filter((p) => p.role === "clock");

  if (powerPins.length > 0 || supplyVoltageV !== undefined) {
    const capCount = Math.max(1, Math.min(4, powerPins.length));
    for (let i = 0; i < capCount; i++) {
      const pName = powerPins[i]?.name ?? "VCC";
      recommendedPassives.push({
        refPrefix: "C",
        value: "100nF",
        footprint: "0603",
        reason: `High-frequency decoupling capacitor for ${pName} pin`,
      });
    }
    recommendedPassives.push({
      refPrefix: "C",
      value: "10uF",
      footprint: "0805",
      reason: `Bulk decoupling capacitor for ${mpn} supply rail`,
    });
  }

  if (resetPins.length > 0) {
    recommendedPassives.push({
      refPrefix: "R",
      value: "10k",
      footprint: "0603",
      reason: `Pull-up resistor for ${resetPins[0]!.name} reset pin`,
    });
  }

  if (clockPins.some((p) => /XTAL|OSC|XIN|XOUT/i.test(p.name))) {
    recommendedPassives.push(
      {
        refPrefix: "C",
        value: "22pF",
        footprint: "0603",
        reason: "Crystal load capacitor (C1)",
      },
      {
        refPrefix: "C",
        value: "22pF",
        footprint: "0603",
        reason: "Crystal load capacitor (C2)",
      },
    );
  }

  const spec: ExtractedDatasheetSpec = {
    mpn,
    packageName,
    pins,
    recommendedPassives,
  };
  if (supplyVoltageV !== undefined) {
    spec.supplyVoltageV = supplyVoltageV;
  }
  return spec;
}

// ── 2. Prompt Parser & Feature Planner ──

interface ParsedPromptIntent {
  boardName: string;
  widthMm: number;
  heightMm: number;
  layerCount: number;
  hasUsbC: boolean;
  hasLdo3v3: boolean;
  hasEsp32: boolean;
  hasMcu: boolean;
  hasLed: boolean;
  hasButton: boolean;
  hasHeader: boolean;
  headerPins: number;
  hasI2c: boolean;
  hasSpi: boolean;
  hasCan: boolean;
}

function sanitizeBoardName(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return cleaned.length > 0 ? cleaned.slice(0, 48) : "Synthesized_Board";
}

function parsePromptIntent(prompt: string, explicitBoardName?: string): ParsedPromptIntent {
  const dimMatch =
    /(\d+(?:\.\d+)?)\s*(?:mm)?\s*[x×*]\s*(\d+(?:\.\d+)?)\s*mm\b/i.exec(prompt) ??
    /\b(\d{2,3}(?:\.\d+)?)\s*[x×*]\s*(\d{2,3}(?:\.\d+)?)\b/i.exec(prompt);

  const widthMm = dimMatch?.[1] ? Math.max(15, Number.parseFloat(dimMatch[1])) : 45;
  const heightMm = dimMatch?.[2] ? Math.max(15, Number.parseFloat(dimMatch[2])) : 35;

  const layerCount = /\b4[\s-]*(?:layer|layers|L)\b/i.test(prompt) ? 4 : 2;

  const hasUsbC = /\busb[-\s]?c\b|\btype[-\s]?c\b/i.test(prompt);
  const hasLdo3v3 = /\b3\.?3\s*v\b|\bldo\b|\bams1117\b|\bap2112\b|\bregulator\b/i.test(prompt);
  const hasEsp32 = /\besp32\b|\bwifi\b|\bble\b/i.test(prompt);
  const hasMcu = /\bmcu\b|\bstm32\b|\battiny\b|\bmicrocontroller\b/i.test(prompt);
  const hasLed = /\bled\b|\bindicator\b|\bstatus\b/i.test(prompt);
  const hasButton = /\bbutton\b|\bswitch\b|\btactile\b|\breset\b/i.test(prompt);
  const hasI2c = /\bi2c\b/i.test(prompt);
  const hasSpi = /\bspi\b/i.test(prompt);
  const hasCan = /\bcan\b|\btcan\b|\bcanbus\b/i.test(prompt);

  const headerPinMatch =
    /(\d+)\s*[-\s]?pin\s*(?:header|conn(?:ector)?|breakout)?/i.exec(prompt) ?? /\b1x(\d+)\b/i.exec(prompt);
  const headerPins = headerPinMatch?.[1]
    ? Math.max(2, Math.min(16, Number.parseInt(headerPinMatch[1], 10)))
    : hasSpi
      ? 6
      : 4;
  const hasHeader =
    /\bheader\b|\bpinheader\b|\bi2c\b|\bspi\b|\buart\b|\bgpio\b/i.test(prompt) || Boolean(headerPinMatch);

  const defaultName = hasUsbC ? "USB_C_Hardware_Board" : "Synthesized_PCB";
  const boardName = explicitBoardName ? sanitizeBoardName(explicitBoardName) : defaultName;

  return {
    boardName,
    widthMm,
    heightMm,
    layerCount,
    hasUsbC,
    hasLdo3v3,
    hasEsp32,
    hasMcu,
    hasLed,
    hasButton,
    hasHeader,
    headerPins,
    hasI2c,
    hasSpi,
    hasCan,
  };
}

// ── 3. Part Selection Helper ──

interface SelectedPart {
  value: string;
  footprint: string;
  mpn?: string;
  jlcpcbBasic?: boolean;
}

async function selectBestCatalogPart(queries: PartSearchQuery[], fallback: SelectedPart): Promise<SelectedPart> {
  for (const q of queries) {
    // Prefer JLCPCB Basic in-stock parts first
    const basicMatches = await searchParts({
      ...q,
      inStockOnly: true,
      jlcpcbBasicOnly: true,
      limit: 5,
    });
    const bestBasic = basicMatches[0];
    if (bestBasic) {
      return buildSelectedPart(bestBasic, fallback);
    }

    const stockedMatches = await searchParts({
      ...q,
      inStockOnly: true,
      limit: 5,
    });
    const bestStocked = stockedMatches[0];
    if (bestStocked) {
      return buildSelectedPart(bestStocked, fallback);
    }
  }
  return fallback;
}

function buildSelectedPart(hit: PartSearchResult, fallback: SelectedPart): SelectedPart {
  const pkg = hit.record.packageName ?? fallback.footprint;
  const out: SelectedPart = {
    value: hit.record.value ?? fallback.value,
    footprint: normalizeFootprintForPackage(pkg, fallback.footprint),
    mpn: hit.record.mpn,
    jlcpcbBasic: hit.hasJlcpcbBasic,
  };
  return out;
}

function normalizeFootprintForPackage(packageName: string, fallbackFootprint: string): string {
  const upper = packageName.toUpperCase();
  if (upper.includes("USB-C")) return "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12";
  if (upper.includes("SOT-223")) return "Package_TO_SOT_SMD:SOT-223-3_TabPin2";
  if (upper.includes("SOT-23-5")) return "Package_TO_SOT_SMD:SOT-23-5";
  if (upper.includes("SOT-23")) return "Package_TO_SOT_SMD:SOT-23";
  if (upper.includes("SOIC-16")) return "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm";
  if (upper.includes("SOIC-8")) return "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm";
  if (upper.includes("QFN-32")) return "Package_DFN_QFN:QFN-32-1EP_5x5mm_P0.5mm_EP3.45x3.45mm";
  if (upper.includes("QFN-16")) return "Package_DFN_QFN:QFN-16-1EP_3x3mm_P0.5mm";
  if (upper.includes("UFQFPN-48")) return "Package_DFN_QFN:UFQFPN-48_7x7mm_P0.5mm";
  if (upper.includes("ESP32-S3-WROOM-1")) return "RF_Module:ESP32-S3-WROOM-1";
  if (upper === "0805") {
    return fallbackFootprint.includes("C_") ? "Capacitor_SMD:C_0805_2012Metric" : "Resistor_SMD:R_0805_2012Metric";
  }
  if (upper === "0603") {
    if (fallbackFootprint.includes("LED")) return "LED_SMD:LED_0603_1608Metric";
    if (fallbackFootprint.includes("C_")) return "Capacitor_SMD:C_0603_1608Metric";
    return "Resistor_SMD:R_0603_1608Metric";
  }
  if (upper === "0402") {
    return fallbackFootprint.includes("C_") ? "Capacitor_SMD:C_0402_1005Metric" : "Resistor_SMD:R_0402_1005Metric";
  }
  return fallbackFootprint || packageName;
}

// ── 4. Circuit Blueprint & Schematic Builder ──

interface PlannedPin {
  number: string;
  name: string;
  electricalType: KiCadPinElectricalType;
  netName?: string | undefined;
}

interface PlannedComponent {
  refDes: string;
  libId: string;
  value: string;
  footprint: string;
  mpn?: string | undefined;
  jlcpcbBasic?: boolean | undefined;
  pinCount?: number | undefined;
  pins: PlannedPin[];
}

const SCH_GRID_MM = 1.27;
function snapSch(v: number): number {
  return Math.round(Math.round(v / SCH_GRID_MM) * SCH_GRID_MM * 1e4) / 1e4;
}

function buildLibSymbolForComponent(comp: PlannedComponent): KiCadLibSymbol {
  const pins: KiCadLibPin[] = [];
  const n = comp.pins.length;

  if (n === 2 && (comp.libId === "Device:R" || comp.libId === "Device:C" || comp.libId === "Device:LED")) {
    pins.push(
      {
        number: comp.pins[0]!.number,
        name: comp.pins[0]!.name,
        electricalType: comp.pins[0]!.electricalType,
        at: [0, 3.81],
        rotation: 270,
      },
      {
        number: comp.pins[1]!.number,
        name: comp.pins[1]!.name,
        electricalType: comp.pins[1]!.electricalType,
        at: [0, -3.81],
        rotation: 90,
      },
    );
  } else {
    const leftCount = Math.ceil(n / 2);
    const rightCount = n - leftCount;
    const pitch = 2.54;
    const maxSide = Math.max(leftCount, rightCount);
    const topY = snapSch(((maxSide - 1) * pitch) / 2);

    for (let i = 0; i < leftCount; i++) {
      const p = comp.pins[i]!;
      pins.push({
        number: p.number,
        name: p.name,
        electricalType: p.electricalType,
        at: [-7.62, snapSch(topY - i * pitch)],
        rotation: 0,
      });
    }
    for (let i = 0; i < rightCount; i++) {
      const p = comp.pins[leftCount + i]!;
      pins.push({
        number: p.number,
        name: p.name,
        electricalType: p.electricalType,
        at: [7.62, snapSch(topY - i * pitch)],
        rotation: 180,
      });
    }
  }

  return {
    libId: comp.libId,
    isPower: false,
    pins,
  };
}

function ensurePowerLibSymbol(libSymbols: Record<string, KiCadLibSymbol>, netName: string): string {
  const libId = `power:${netName}`;
  if (!libSymbols[libId]) {
    libSymbols[libId] = {
      libId,
      isPower: true,
      pins: [
        {
          number: "1",
          name: netName,
          electricalType: "power_in",
          at: [0, 0],
          rotation: 90,
        },
      ],
    };
  }
  return libId;
}

function buildSynthesizedSchematic(components: readonly PlannedComponent[], boardName: string): string {
  const libSymbols: Record<string, KiCadLibSymbol> = {};
  const symbols: KiCadSymbolInstance[] = [];
  const wires: KiCadWire[] = [];
  const junctions: KiCadJunction[] = [];
  const noConnects: KiCadNoConnect[] = [];
  const labels: KiCadLabel[] = [];

  let pwrIdx = 1;
  const powerRails = new Set(["GND", "+3V3", "+5V", "VBUS", "VCC", "VIN"]);

  const cols = 3;
  const colSpacingMm = 55.88; // 44 * 1.27
  const rowSpacingMm = 45.72; // 36 * 1.27
  const originX = 35.56; // 28 * 1.27
  const originY = 35.56;

  // Group paired 2-pin LED + resistor or decoupling caps cleanly across grid
  for (let i = 0; i < components.length; i++) {
    const comp = components[i]!;
    const col = i % cols;
    const row = Math.floor(i / cols);
    const sx = snapSch(originX + col * colSpacingMm);
    const sy = snapSch(originY + row * rowSpacingMm);

    const libSym = buildLibSymbolForComponent(comp);
    if (!libSymbols[comp.libId]) {
      libSymbols[comp.libId] = libSym;
    }

    const symPins = libSym.pins.map((lp) => {
      // KiCad lib_symbols are Y-up; schematic sheet is Y-down
      const sheetPos: [number, number] = [snapSch(sx + lp.at[0]), snapSch(sy - lp.at[1])];
      return {
        number: lp.number,
        name: lp.name,
        electricalType: lp.electricalType,
        sheetPos,
      };
    });

    symbols.push({
      libId: comp.libId,
      refDes: comp.refDes,
      value: comp.value,
      footprint: comp.footprint,
      at: [sx, sy],
      rotation: 0,
      inBom: true,
      onBoard: true,
      pins: symPins,
    });

    for (let pIdx = 0; pIdx < comp.pins.length; pIdx++) {
      const pSpec = comp.pins[pIdx]!;
      const pInst = symPins[pIdx];
      if (!pInst) continue;

      if (!pSpec.netName) {
        noConnects.push({ at: pInst.sheetPos });
        continue;
      }

      const net = pSpec.netName;
      const [px, py] = pInst.sheetPos;
      const lp = libSym.pins[pIdx]!;

      // Determine orthogonal wire stub outward direction
      let dx = 0;
      let dy = 0;
      if (lp.at[0] < 0) dx = -5.08;
      else if (lp.at[0] > 0) dx = 5.08;
      else if (lp.at[1] > 0) dy = -3.81;
      else dy = 3.81;

      const endPt: [number, number] = [snapSch(px + dx), snapSch(py + dy)];
      wires.push({ start: [px, py], end: endPt });

      if (powerRails.has(net)) {
        const pwrLibId = ensurePowerLibSymbol(libSymbols, net);
        const pwrRef = `#PWR${String(pwrIdx++).padStart(4, "0")}`;
        // Add short vertical drop/rise if wire was horizontal
        let pwrPos = endPt;
        if (dy === 0) {
          const vertStep = net === "GND" ? 2.54 : -2.54;
          pwrPos = [endPt[0], snapSch(endPt[1] + vertStep)];
          wires.push({ start: endPt, end: pwrPos });
        }
        symbols.push({
          libId: pwrLibId,
          refDes: pwrRef,
          value: net,
          at: pwrPos,
          rotation: net === "GND" ? 180 : 0,
          inBom: false,
          onBoard: false,
          pins: [{ number: "1", name: net, electricalType: "power_in", sheetPos: pwrPos }],
        });
      } else {
        labels.push({
          kind: "global_label",
          name: net,
          at: endPt,
        });
      }
    }
  }

  // Add a title note / power flag on GND so ERC knows ground is driven
  const gndLibId = ensurePowerLibSymbol(libSymbols, "GND");
  void gndLibId;
  const pwrFlagLibId = "power:PWR_FLAG";
  libSymbols[pwrFlagLibId] = {
    libId: pwrFlagLibId,
    isPower: true,
    pins: [{ number: "1", name: "PWR_FLAG", electricalType: "power_out", at: [0, 0], rotation: 90 }],
  };
  const flagPt: [number, number] = [snapSch(15.24), snapSch(15.24)];
  const gndFlagPt: [number, number] = [snapSch(15.24), snapSch(20.32)];
  wires.push({ start: flagPt, end: gndFlagPt });
  symbols.push(
    {
      libId: pwrFlagLibId,
      refDes: "#FLG0001",
      value: "PWR_FLAG",
      at: flagPt,
      rotation: 0,
      inBom: false,
      onBoard: false,
      pins: [{ number: "1", name: "PWR_FLAG", electricalType: "power_out", sheetPos: flagPt }],
    },
    {
      libId: "power:GND",
      refDes: `#PWR${String(pwrIdx++).padStart(4, "0")}`,
      value: "GND",
      at: gndFlagPt,
      rotation: 180,
      inBom: false,
      onBoard: false,
      pins: [{ number: "1", name: "GND", electricalType: "power_in", sheetPos: gndFlagPt }],
    },
  );

  const sch: KiCadSchematic = {
    kind: "kicad_sch",
    version: "20231120",
    generator: `modelscript-${boardName}`,
    libSymbols,
    symbols,
    wires,
    junctions,
    noConnects,
    labels,
    diagnostics: [],
  };

  return exportToKiCadSchematic(sch);
}

// ── 5. DRC Runner & Courtyard Helpers ──

function expandBoardFootprintCourtyards(board: KiCadBoard): KiCadBoard {
  return {
    ...board,
    footprints: board.footprints.map((fp) => {
      let minLx = -(fp.bodySizeMm?.[0] ?? 0) * 0.5;
      let maxLx = (fp.bodySizeMm?.[0] ?? 0) * 0.5;
      let minLy = -(fp.bodySizeMm?.[1] ?? 0) * 0.5;
      let maxLy = (fp.bodySizeMm?.[1] ?? 0) * 0.5;
      const rad = (fp.rotation * Math.PI) / 180;
      const absCos = Math.abs(Math.cos(rad));
      const absSin = Math.abs(Math.sin(rad));

      for (const pad of fp.pads) {
        const pw = pad.size[0] * absCos + pad.size[1] * absSin;
        const ph = pad.size[0] * absSin + pad.size[1] * absCos;
        minLx = Math.min(minLx, pad.at[0] - pw * 0.5);
        maxLx = Math.max(maxLx, pad.at[0] + pw * 0.5);
        minLy = Math.min(minLy, pad.at[1] - ph * 0.5);
        maxLy = Math.max(maxLy, pad.at[1] + ph * 0.5);
      }

      const fullW = Math.max(fp.bodySizeMm?.[0] ?? 0, Math.round((maxLx - minLx) * 1000) / 1000);
      const fullH = Math.max(fp.bodySizeMm?.[1] ?? 0, Math.round((maxLy - minLy) * 1000) / 1000);
      return {
        ...fp,
        bodySizeMm: [fullW, fullH],
      };
    }),
  };
}

function runBoardDrc(board: KiCadBoard): DRCResult {
  const layout = kicadBoardToPcbLayout(board);

  const traces: RenderTrace[] = layout.traces.map((t) => ({
    points: [
      { x: t.start[0], y: t.start[1] },
      { x: t.end[0], y: t.end[1] },
    ],
    width: t.width,
    layer: t.layer,
    netId: t.net,
    selected: false,
  }));

  for (const arc of layout.arcs ?? []) {
    traces.push({
      points: [
        { x: arc.start[0], y: arc.start[1] },
        { x: arc.mid[0], y: arc.mid[1] },
        { x: arc.end[0], y: arc.end[1] },
      ],
      width: arc.width,
      layer: arc.layer,
      netId: arc.net,
      selected: false,
    });
  }

  const compPinsMap = new Map<string, string[]>();
  for (const comp of layout.netlist.components) {
    compPinsMap.set(comp.name, comp.pins);
  }
  const compPinCounter = new Map<string, number>();

  const pads: DRCPad[] = layout.pads.map((p) => {
    const idx = compPinCounter.get(p.component) ?? 0;
    compPinCounter.set(p.component, idx + 1);
    const pins = compPinsMap.get(p.component);
    const pinName = pins?.[idx] ?? String(idx + 1);
    return {
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      netId: p.net,
      component: p.component,
      pinName,
      selected: false,
      ...(p.layers !== undefined ? { layers: p.layers } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
    };
  });

  const vias: RenderVia[] = layout.vias.map((v) => ({
    center: { x: v.center[0], y: v.center[1] },
    outerRadius: v.drill * 0.5 + v.annularRing,
    drillRadius: v.drill * 0.5,
    netId: v.net,
    selected: false,
  }));

  const boardOutline: Point2D[] = (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y }));
  const expectedNets = new Map(layout.netlist.nets.map((n) => [n.id, n.pins.map((p) => p.name)]));

  return runDRC({
    traces,
    pads,
    vias,
    boardOutline,
    rules: DEFAULT_DESIGN_RULES,
    expectedNets,
  });
}

// ── 6. Main Synthesis Orchestrator ──

/**
 * Synthesizes a complete KiCad 8 schematic, auto-placed & autorouted PCB with
 * ground pour, BOM, DRC report, optional 3D enclosure STEP, and fab quote from
 * a natural-language hardware prompt and optional IC datasheet texts.
 */
export async function synthesizeBoardFromPrompt(request: BoardSynthesisRequest): Promise<BoardSynthesisResult> {
  const stepsLog: string[] = [];

  const intent = parsePromptIntent(request.prompt, request.boardName);
  stepsLog.push(
    `Parsed prompt intent: board='${intent.boardName}', size=${intent.widthMm}x${intent.heightMm}mm, layers=${intent.layerCount}`,
  );

  const parsedDatasheets: ExtractedDatasheetSpec[] = (request.datasheetTexts ?? []).map((txt) =>
    parseDatasheetSpec(txt),
  );
  if (parsedDatasheets.length > 0) {
    stepsLog.push(
      `Parsed ${parsedDatasheets.length} datasheet(s): ${parsedDatasheets.map((d) => `${d.mpn} (${d.packageName})`).join(", ")}`,
    );
  }

  // Fallback baseline circuit if prompt has no recognizable hardware keywords and no datasheets
  const hasAnyFeature =
    intent.hasUsbC ||
    intent.hasLdo3v3 ||
    intent.hasEsp32 ||
    intent.hasMcu ||
    intent.hasLed ||
    intent.hasButton ||
    intent.hasHeader ||
    intent.hasCan ||
    parsedDatasheets.length > 0;
  if (!hasAnyFeature) {
    intent.hasLdo3v3 = true;
    intent.hasLed = true;
    intent.hasHeader = true;
  }

  // Reference designator counters
  const refCounters: Record<string, number> = { U: 0, J: 0, C: 0, R: 0, D: 0, SW: 0 };
  const nextRef = (prefix: string): string => {
    const n = (refCounters[prefix] ?? 0) + 1;
    refCounters[prefix] = n;
    return `${prefix}${n}`;
  };

  const plannedComponents: PlannedComponent[] = [];
  const netPins = new Map<string, string[]>();
  const assignPinNet = (refDes: string, pinNumber: string, netName: string) => {
    let list = netPins.get(netName);
    if (!list) {
      list = [];
      netPins.set(netName, list);
    }
    list.push(`${refDes}.${pinNumber}`);
  };

  // Pre-resolve common passive parts from catalog
  const cap100nPart = await selectBestCatalogPart([{ query: "100nF 0603" }, { value: "100nF", packageName: "0603" }], {
    value: "100nF",
    footprint: "Capacitor_SMD:C_0603_1608Metric",
    mpn: "CL10B104KB8NNNC",
    jlcpcbBasic: true,
  });
  const cap10uPart = await selectBestCatalogPart([{ query: "10uF 0805" }, { value: "10uF", packageName: "0805" }], {
    value: "10uF",
    footprint: "Capacitor_SMD:C_0805_2012Metric",
    mpn: "CL21A106KAYNNNE",
    jlcpcbBasic: true,
  });
  const res10kPart = await selectBestCatalogPart([{ query: "10k 0603" }, { value: "10k", packageName: "0603" }], {
    value: "10k",
    footprint: "Resistor_SMD:R_0603_1608Metric",
    mpn: "RC0603FR-0710KL",
    jlcpcbBasic: true,
  });
  const res5k1Part = await selectBestCatalogPart([{ query: "5.1k 0603" }, { value: "5.1k", packageName: "0603" }], {
    value: "5.1k",
    footprint: "Resistor_SMD:R_0603_1608Metric",
    mpn: "RC0603FR-075K1L",
    jlcpcbBasic: true,
  });
  const res330Part = await selectBestCatalogPart([{ query: "330 0603" }, { value: "330", packageName: "0603" }], {
    value: "330",
    footprint: "Resistor_SMD:R_0603_1608Metric",
    mpn: "RC0603FR-07330RL",
    jlcpcbBasic: true,
  });

  const addTwoPinPassive = (
    prefix: "R" | "C" | "D",
    libId: string,
    part: SelectedPart,
    net1: string,
    net2: string,
  ): string => {
    const refDes = nextRef(prefix);
    const pin1Name = prefix === "D" ? "A" : "1";
    const pin2Name = prefix === "D" ? "K" : "2";
    plannedComponents.push({
      refDes,
      libId,
      value: part.value,
      footprint: part.footprint,
      mpn: part.mpn,
      jlcpcbBasic: part.jlcpcbBasic,
      pinCount: 2,
      pins: [
        { number: "1", name: pin1Name, electricalType: "passive", netName: net1 },
        { number: "2", name: pin2Name, electricalType: "passive", netName: net2 },
      ],
    });
    assignPinNet(refDes, "1", net1);
    assignPinNet(refDes, "2", net2);
    return refDes;
  };

  const inputRail = intent.hasUsbC ? "VBUS" : "+5V";
  const logicRail = intent.hasLdo3v3 ? "+3V3" : inputRail;

  // 1) USB-C Power/Data Receptacle
  if (intent.hasUsbC) {
    const usbPart = await selectBestCatalogPart([{ query: "usb-c" }, { mpn: "TYPE-C-31-M-12" }], {
      value: "USB-C",
      footprint: "Connector_USB:USB_C_Receptacle_HRO_TYPE-C-31-M-12",
      mpn: "TYPE-C-31-M-12",
      jlcpcbBasic: false,
    });
    const jRef = nextRef("J");
    // Space connected pins slightly across the 16-pin receptacle (with shield tabs S1-S4 to GND)
    const usbPins: PlannedPin[] = [
      { number: "1", name: "GND", electricalType: "power_in", netName: "GND" },
      { number: "4", name: "VBUS", electricalType: "power_out", netName: "VBUS" },
      { number: "6", name: "CC1", electricalType: "bidirectional", netName: "USB_CC1" },
      { number: "11", name: "CC2", electricalType: "bidirectional", netName: "USB_CC2" },
      { number: "16", name: "GND", electricalType: "power_in", netName: "GND" },
      { number: "S1", name: "SHIELD", electricalType: "passive", netName: "GND" },
      { number: "S2", name: "SHIELD", electricalType: "passive", netName: "GND" },
      { number: "S3", name: "SHIELD", electricalType: "passive", netName: "GND" },
      { number: "S4", name: "SHIELD", electricalType: "passive", netName: "GND" },
    ];
    plannedComponents.push({
      refDes: jRef,
      libId: "Connector:USB_C_Receptacle",
      value: usbPart.value,
      footprint: usbPart.footprint,
      mpn: usbPart.mpn,
      jlcpcbBasic: usbPart.jlcpcbBasic,
      pinCount: 16,
      pins: usbPins,
    });
    for (const p of usbPins) {
      if (p.netName) assignPinNet(jRef, p.number, p.netName);
    }

    // CC1 / CC2 5.1k pull-down resistors for USB-C sink advertisement
    addTwoPinPassive("R", "Device:R", res5k1Part, "USB_CC1", "GND");
    addTwoPinPassive("R", "Device:R", res5k1Part, "USB_CC2", "GND");
    stepsLog.push(`Added USB-C receptacle (${jRef}: ${usbPart.mpn ?? usbPart.value}) with dual 5.1k CC pull-downs`);
  }

  // 2) 3.3V LDO Regulator
  if (intent.hasLdo3v3) {
    const ldoPart = await selectBestCatalogPart([{ query: "ams1117 3.3v" }, { query: "ldo 3.3v" }], {
      value: "AMS1117-3.3",
      footprint: "Package_TO_SOT_SMD:SOT-223-3_TabPin2",
      mpn: "AMS1117-3.3",
      jlcpcbBasic: true,
    });
    const uRef = nextRef("U");
    const isSot23_5 = ldoPart.footprint.includes("SOT-23-5");
    const ldoPins: PlannedPin[] = isSot23_5
      ? [
          { number: "1", name: "VIN", electricalType: "power_in", netName: inputRail },
          { number: "2", name: "GND", electricalType: "power_in", netName: "GND" },
          { number: "3", name: "EN", electricalType: "input", netName: inputRail },
          { number: "4", name: "NC", electricalType: "no_connect" },
          { number: "5", name: "VOUT", electricalType: "power_out", netName: "+3V3" },
        ]
      : [
          { number: "1", name: "GND", electricalType: "power_in", netName: "GND" },
          { number: "2", name: "VO", electricalType: "power_out", netName: "+3V3" },
          { number: "3", name: "VI", electricalType: "power_in", netName: inputRail },
          { number: "4", name: "VO_TAB", electricalType: "power_out", netName: "+3V3" },
        ];
    plannedComponents.push({
      refDes: uRef,
      libId: "Regulator_Linear:AMS1117-3.3",
      value: ldoPart.value,
      footprint: ldoPart.footprint,
      mpn: ldoPart.mpn,
      jlcpcbBasic: ldoPart.jlcpcbBasic,
      pinCount: ldoPins.length,
      pins: ldoPins,
    });
    for (const p of ldoPins) {
      if (p.netName) assignPinNet(uRef, p.number, p.netName);
    }

    addTwoPinPassive("C", "Device:C", cap10uPart, inputRail, "GND");
    addTwoPinPassive("C", "Device:C", cap100nPart, "+3V3", "GND");
    addTwoPinPassive("C", "Device:C", cap10uPart, "+3V3", "GND");
    stepsLog.push(`Added 3.3V LDO (${uRef}: ${ldoPart.mpn ?? ldoPart.value}) with 10uF/100nF decoupling`);
  }

  // Track GPIO / bus signals available to tie into headers / ICs
  let sdaNet = intent.hasI2c ? "I2C_SDA" : "SIG_1";
  let sclNet = intent.hasI2c ? "I2C_SCL" : "SIG_2";
  let ledControlNet = logicRail;
  let resetNet = "NRST";

  // 3) MCU / ESP32 / CAN Transceiver
  if (intent.hasEsp32) {
    const espPart = await selectBestCatalogPart([{ query: "esp32" }], {
      value: "ESP32-S3-WROOM-1-N8",
      footprint: "RF_Module:ESP32-S3-WROOM-1",
      mpn: "ESP32-S3-WROOM-1-N8",
      jlcpcbBasic: false,
    });
    const uRef = nextRef("U");
    const espPins: PlannedPin[] = [
      { number: "1", name: "GND", electricalType: "power_in", netName: "GND" },
      { number: "2", name: "3V3", electricalType: "power_in", netName: logicRail },
      { number: "3", name: "EN", electricalType: "input", netName: resetNet },
      { number: "4", name: "IO4", electricalType: "bidirectional", netName: sdaNet },
      { number: "5", name: "IO5", electricalType: "bidirectional", netName: sclNet },
      { number: "6", name: "IO6", electricalType: "bidirectional", netName: "LED_CTRL" },
      { number: "7", name: "TXD0", electricalType: "output", netName: "UART_TX" },
      { number: "8", name: "RXD0", electricalType: "input", netName: "UART_RX" },
    ];
    ledControlNet = "LED_CTRL";
    plannedComponents.push({
      refDes: uRef,
      libId: "RF_Module:ESP32-S3-WROOM-1",
      value: espPart.value,
      footprint: espPart.footprint,
      mpn: espPart.mpn,
      jlcpcbBasic: espPart.jlcpcbBasic,
      pinCount: 8,
      pins: espPins,
    });
    for (const p of espPins) {
      if (p.netName) assignPinNet(uRef, p.number, p.netName);
    }
    addTwoPinPassive("C", "Device:C", cap100nPart, logicRail, "GND");
    addTwoPinPassive("R", "Device:R", res10kPart, resetNet, logicRail);
    stepsLog.push(`Added ESP32 module (${uRef}: ${espPart.mpn ?? espPart.value})`);
  } else if (intent.hasMcu) {
    const mcuPart = await selectBestCatalogPart([{ query: "stm32" }, { query: "mcu" }], {
      value: "STM32G431CBU6",
      footprint: "Package_DFN_QFN:QFN-32-1EP_5x5mm_P0.5mm_EP3.45x3.45mm",
      mpn: "STM32G431CBU6",
      jlcpcbBasic: false,
    });
    const uRef = nextRef("U");
    const mcuPins: PlannedPin[] = [
      { number: "1", name: "VDD", electricalType: "power_in", netName: logicRail },
      { number: "2", name: "VSS", electricalType: "power_in", netName: "GND" },
      { number: "4", name: "NRST", electricalType: "input", netName: resetNet },
      { number: "6", name: "PA0", electricalType: "bidirectional", netName: sdaNet },
      { number: "8", name: "PA1", electricalType: "bidirectional", netName: sclNet },
      { number: "10", name: "PA2", electricalType: "bidirectional", netName: "LED_CTRL" },
    ];
    ledControlNet = "LED_CTRL";
    plannedComponents.push({
      refDes: uRef,
      libId: "MCU_ST_STM32:STM32G431",
      value: mcuPart.value,
      footprint: "Package_SO:SOIC-16_3.9x9.9mm_P1.27mm",
      mpn: mcuPart.mpn,
      jlcpcbBasic: mcuPart.jlcpcbBasic,
      pinCount: 16,
      pins: mcuPins,
    });
    for (const p of mcuPins) {
      if (p.netName) assignPinNet(uRef, p.number, p.netName);
    }
    addTwoPinPassive("C", "Device:C", cap100nPart, logicRail, "GND");
    addTwoPinPassive("R", "Device:R", res10kPart, resetNet, logicRail);
    stepsLog.push(`Added MCU (${uRef}: ${mcuPart.mpn ?? mcuPart.value})`);
  }

  if (intent.hasCan) {
    const canPart = await selectBestCatalogPart([{ query: "tcan1042" }, { query: "can" }], {
      value: "TCAN1042DR",
      footprint: "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm",
      mpn: "TCAN1042DR",
      jlcpcbBasic: false,
    });
    const uRef = nextRef("U");
    const canPins: PlannedPin[] = [
      { number: "1", name: "TXD", electricalType: "input", netName: sdaNet },
      { number: "2", name: "GND", electricalType: "power_in", netName: "GND" },
      { number: "3", name: "VCC", electricalType: "power_in", netName: inputRail },
      { number: "4", name: "RXD", electricalType: "output", netName: sclNet },
      { number: "5", name: "VIO", electricalType: "power_in", netName: logicRail },
      { number: "6", name: "CANL", electricalType: "bidirectional", netName: "CANL" },
      { number: "7", name: "CANH", electricalType: "bidirectional", netName: "CANH" },
      { number: "8", name: "STB", electricalType: "input", netName: "GND" },
    ];
    plannedComponents.push({
      refDes: uRef,
      libId: "Interface_CAN_LIN:TCAN1042",
      value: canPart.value,
      footprint: canPart.footprint,
      mpn: canPart.mpn,
      jlcpcbBasic: canPart.jlcpcbBasic,
      pinCount: 8,
      pins: canPins,
    });
    for (const p of canPins) {
      if (p.netName) assignPinNet(uRef, p.number, p.netName);
    }
    addTwoPinPassive("C", "Device:C", cap100nPart, inputRail, "GND");
    stepsLog.push(`Added CAN transceiver (${uRef}: ${canPart.mpn ?? canPart.value})`);
  }

  // 4) Parsed Datasheets -> Instantiate ICs & recommended decoupling/pull-ups
  for (const ds of parsedDatasheets) {
    const dsHit = await selectBestCatalogPart([{ mpn: ds.mpn }, { query: ds.mpn }], {
      value: ds.mpn,
      footprint: normalizeFootprintForPackage(ds.packageName, "Package_SO:SOIC-8_3.9x4.9mm_P1.27mm"),
      mpn: ds.mpn,
      jlcpcbBasic: false,
    });
    const uRef = nextRef("U");
    const dsRail = ds.supplyVoltageV !== undefined && Math.abs(ds.supplyVoltageV - 5) < 0.2 ? inputRail : logicRail;
    const dsPins: PlannedPin[] =
      ds.pins.length > 0
        ? ds.pins.map((p) => {
            let netName: string | undefined;
            let electricalType: KiCadPinElectricalType = "bidirectional";
            if (p.role === "power") {
              netName = dsRail;
              electricalType = "power_in";
            } else if (p.role === "ground") {
              netName = "GND";
              electricalType = "power_in";
            } else if (p.role === "reset") {
              netName = resetNet;
              electricalType = "input";
            } else if (p.role === "io") {
              netName = sdaNet;
            } else if (p.role === "clock") {
              netName = sclNet;
              electricalType = "input";
            }
            return {
              number: p.pinNumber,
              name: p.name,
              electricalType,
              ...(netName !== undefined ? { netName } : {}),
            };
          })
        : [
            { number: "1", name: "VCC", electricalType: "power_in", netName: dsRail },
            { number: "2", name: "GND", electricalType: "power_in", netName: "GND" },
          ];

    plannedComponents.push({
      refDes: uRef,
      libId: `Custom_IC:${ds.mpn}`,
      value: ds.mpn,
      footprint: normalizeFootprintForPackage(ds.packageName, dsHit.footprint),
      mpn: dsHit.mpn ?? ds.mpn,
      jlcpcbBasic: dsHit.jlcpcbBasic ?? false,
      pinCount: Math.max(dsPins.length, 2),
      pins: dsPins,
    });
    for (const p of dsPins) {
      if (p.netName) assignPinNet(uRef, p.number, p.netName);
    }

    // Add recommended passives from datasheet
    for (const rec of ds.recommendedPassives) {
      if (rec.refPrefix === "C" && rec.value === "100nF") {
        addTwoPinPassive("C", "Device:C", cap100nPart, dsRail, "GND");
      } else if (rec.refPrefix === "C" && rec.value === "10uF") {
        addTwoPinPassive("C", "Device:C", cap10uPart, dsRail, "GND");
      } else if (rec.refPrefix === "R" && rec.value === "10k") {
        addTwoPinPassive("R", "Device:R", res10kPart, resetNet, dsRail);
      }
    }
    stepsLog.push(`Instantiated datasheet IC (${uRef}: ${ds.mpn}, ${ds.packageName}) with recommended passives`);
  }

  // 5) Tactile Button / Switch
  if (intent.hasButton) {
    const swRef = nextRef("SW");
    const btnTarget = intent.hasMcu || intent.hasEsp32 || parsedDatasheets.length > 0 ? resetNet : sdaNet;
    const swPins: PlannedPin[] = [
      { number: "1", name: "A1", electricalType: "passive", netName: btnTarget },
      { number: "2", name: "A2", electricalType: "passive" },
      { number: "3", name: "B1", electricalType: "passive", netName: "GND" },
      { number: "4", name: "B2", electricalType: "passive" },
    ];
    plannedComponents.push({
      refDes: swRef,
      libId: "Switch:SW_Push",
      value: "SW_Push",
      footprint: "Button_Switch_THT:SW_PUSH_6mm",
      pinCount: 4,
      pins: swPins,
    });
    assignPinNet(swRef, "1", btnTarget);
    assignPinNet(swRef, "3", "GND");
    addTwoPinPassive("R", "Device:R", res10kPart, btnTarget, logicRail);
    stepsLog.push(`Added tactile switch (${swRef}) on '${btnTarget}' with 10k pull-up`);
  }

  // 6) Status LED + Current Limiting Resistor
  if (intent.hasLed) {
    const ledPart = await selectBestCatalogPart([{ query: "LED GREEN 0603" }, { query: "LED RED 0603" }], {
      value: "GREEN",
      footprint: "LED_SMD:LED_0603_1608Metric",
      mpn: "19-217/GHC-YR1S2/3T",
      jlcpcbBasic: true,
    });
    const rLed = addTwoPinPassive("R", "Device:R", res330Part, ledControlNet, "LED_A");
    const dRef = addTwoPinPassive("D", "Device:LED", ledPart, "LED_A", "GND");
    stepsLog.push(`Added status LED (${dRef}) + 330ohm limiting resistor (${rLed})`);
  }

  // 7) Breakout Header (N-pin)
  if (intent.hasHeader) {
    const nPins = intent.headerPins;
    const hdrPart =
      nPins === 2
        ? await selectBestCatalogPart([{ query: "PinHeader_1x02" }], {
            value: "PinHeader_1x02",
            footprint: "Connector_PinHeader_2.54mm:PinHeader_1x02_P2.54mm_Vertical",
            mpn: "61300211121",
            jlcpcbBasic: false,
          })
        : {
            value: `Conn_01x${String(nPins).padStart(2, "0")}`,
            footprint: `Connector_PinHeader_2.54mm:PinHeader_1x${String(nPins).padStart(2, "0")}_P2.54mm_Vertical`,
          };

    const jRef = nextRef("J");
    const hdrSignals: Array<{ name: string; net: string; type: KiCadPinElectricalType }> = [
      { name: "VCC", net: logicRail, type: "power_in" },
      { name: "GND", net: "GND", type: "power_in" },
      {
        name: intent.hasI2c ? "SDA" : intent.hasCan ? "CANH" : "SIG1",
        net: intent.hasCan ? "CANH" : sdaNet,
        type: "bidirectional",
      },
      {
        name: intent.hasI2c ? "SCL" : intent.hasCan ? "CANL" : "SIG2",
        net: intent.hasCan ? "CANL" : sclNet,
        type: "bidirectional",
      },
    ];

    // If header signals SIG1/SIG2 are otherwise single-ended (no MCU/button/I2C pullup), add pull-up / bus resistors so every net routes cleanly
    if (nPins >= 3 && (netPins.get(hdrSignals[2]!.net)?.length ?? 0) === 0) {
      addTwoPinPassive("R", "Device:R", res10kPart, hdrSignals[2]!.net, logicRail);
    }
    if (nPins >= 4 && (netPins.get(hdrSignals[3]!.net)?.length ?? 0) === 0) {
      addTwoPinPassive("R", "Device:R", res10kPart, hdrSignals[3]!.net, logicRail);
    }

    const hdrPins: PlannedPin[] = [];
    for (let i = 0; i < nPins; i++) {
      const sig = hdrSignals[i];
      if (sig) {
        hdrPins.push({
          number: String(i + 1),
          name: sig.name,
          electricalType: sig.type,
          netName: sig.net,
        });
        assignPinNet(jRef, String(i + 1), sig.net);
      } else {
        const extraNet = i === 4 ? inputRail : `GPIO_${i + 1}`;
        if (i > 4 && (netPins.get(extraNet)?.length ?? 0) === 0) {
          addTwoPinPassive("R", "Device:R", res10kPart, extraNet, "GND");
        }
        hdrPins.push({
          number: String(i + 1),
          name: `P${i + 1}`,
          electricalType: "bidirectional",
          netName: extraNet,
        });
        assignPinNet(jRef, String(i + 1), extraNet);
      }
    }

    plannedComponents.push({
      refDes: jRef,
      libId: `Connector_Generic:Conn_01x${String(nPins).padStart(2, "0")}`,
      value: hdrPart.value,
      footprint: hdrPart.footprint,
      mpn: hdrPart.mpn,
      jlcpcbBasic: hdrPart.jlcpcbBasic,
      pinCount: nPins,
      pins: hdrPins,
    });
    stepsLog.push(`Added ${nPins}-pin header (${jRef}: ${hdrPart.value})`);
  }

  // Build BOM list
  const bom: SynthesizedBomItem[] = plannedComponents.map((c) => {
    const item: SynthesizedBomItem = {
      refDes: c.refDes,
      value: c.value,
      footprint: c.footprint,
    };
    if (c.mpn !== undefined) item.mpn = c.mpn;
    if (c.jlcpcbBasic !== undefined) item.jlcpcbBasic = c.jlcpcbBasic;
    return item;
  });

  // ── Generate .kicad_sch ──
  const kicadSch = buildSynthesizedSchematic(plannedComponents, intent.boardName);
  stepsLog.push(`Generated .kicad_sch (${plannedComponents.length} symbols, ${kicadSch.length} bytes)`);

  // ── Generate .kicad_pcb Pipeline ──
  // 1. Empty board
  let pcbSource = createEmptyKiCadBoard({
    widthMm: intent.widthMm,
    heightMm: intent.heightMm,
    layers: intent.layerCount,
    boardName: intent.boardName,
  });

  // 2. Add footprints
  const fpInputs: AddFootprintPartInput[] = plannedComponents.map((c) => ({
    refDes: c.refDes,
    footprint: c.footprint,
    value: c.value,
    ...(c.mpn !== undefined ? { mpn: c.mpn } : {}),
    ...(c.pinCount !== undefined ? { pinCount: c.pinCount } : {}),
  }));
  const fpRes = addFootprintsToKiCadBoard(pcbSource, fpInputs);
  pcbSource = fpRes.kicadSexpr;
  stepsLog.push(`Instantiated ${fpRes.added.length} footprints onto ${intent.widthMm}x${intent.heightMm}mm board`);

  // 3. Connect nets
  const netConnections: KiCadNetConnection[] = [...netPins.entries()].map(([netName, pins]) => ({
    netName,
    pins,
  }));
  const netRes = connectKiCadNets(pcbSource, netConnections);
  pcbSource = netRes.kicadSexpr;
  stepsLog.push(`Connected ${netRes.netsUpdated.length} nets (${netConnections.map((n) => n.netName).join(", ")})`);

  // 4. Constraint-aware auto-placement (expand courtyards to enclose all protruding pads)
  const connectorRefs = plannedComponents.filter((c) => /^J\d+$/i.test(c.refDes)).map((c) => c.refDes);
  const edgeCycle: Array<"west" | "east" | "south" | "north"> = ["west", "east", "south", "north"];
  const edgeAnchors: Record<string, "west" | "east" | "south" | "north"> = {};
  connectorRefs.forEach((ref, idx) => {
    edgeAnchors[ref] = edgeCycle[idx % edgeCycle.length]!;
  });

  const boardWithFullCourtyards = expandBoardFootprintCourtyards(parseKiCadBoard(pcbSource));
  const placeRes = autoplaceKiCadBoard(boardWithFullCourtyards, {
    seed: request.seed ?? 42,
    gridMm: 0.5,
    componentClearanceMm: 0.8,
    edgeMarginMm: 1.5,
    edgeAnchors,
    maxIterations: 350,
  });
  pcbSource = placeRes.kicadSexpr;
  stepsLog.push(
    `Auto-placed components: HPWL ${placeRes.report.initialHpwlMm.toFixed(2)} -> ${placeRes.report.finalHpwlMm.toFixed(2)} mm (${placeRes.report.overlapCount} overlaps)`,
  );

  // 5. Multi-layer PathFinder autorouter
  const routeRes = autorouteKiCadBoard(pcbSource, {
    gridStepMm: 0.2,
    trackWidthMm: 0.2,
    clearanceMm: 0.15,
    viaDiameterMm: 0.5,
    viaDrillMm: 0.25,
    maxIterations: 24,
  });
  pcbSource = routeRes.kicadSexpr;
  stepsLog.push(
    `Autorouted ${routeRes.report.routedNets.length} net(s): ${routeRes.report.totalSegments} segment(s), ${routeRes.report.totalVias} via(s), converged=${routeRes.report.converged}`,
  );

  // 6. Ground copper pour on B.Cu
  const pourRes = addKiCadGroundPour(pcbSource, {
    netName: "GND",
    layer: "B.Cu",
    clearanceMm: 0.25,
    pourNow: true,
  });
  pcbSource = pourRes.kicadSexpr;
  stepsLog.push(`Poured B.Cu GND copper zone: ${pourRes.filledAreaMm2} mm^2 (${pourRes.polygonCount} polygon(s))`);

  // 7. Re-parse final board & run DRC
  const finalBoard = parseKiCadBoard(pcbSource);
  const drcReport = runBoardDrc(finalBoard);
  const drcErrors = drcReport.violations.filter((v) => v.severity === "error").length;
  stepsLog.push(
    `DRC complete: ${drcReport.totalChecks} checks, ${drcErrors} error(s), passRate=${(drcReport.passRate * 100).toFixed(1)}%`,
  );

  // 8. Optional 3D enclosure STEP
  let enclosure: PcbEnclosureResult | undefined;
  if (request.includeEnclosure !== false) {
    const finalLayout = kicadBoardToPcbLayout(finalBoard);
    enclosure = generatePcbEnclosure(finalLayout, {
      name: `${intent.boardName}_Enclosure`,
    });
    stepsLog.push(
      `Generated 3D enclosure STEP (${enclosure.dimensionsMm.outerWidth.toFixed(1)}x${enclosure.dimensionsMm.outerLength.toFixed(1)}x${enclosure.dimensionsMm.outerHeight.toFixed(1)} mm, ${enclosure.cutouts.length} port cutout(s))`,
    );
  }

  // 9. Optional fabrication quote comparison
  let fabQuote: FabQuoteComparison | undefined;
  if (request.includeQuote !== false) {
    fabQuote = await estimateFabQuote(finalBoard, {
      quantity: 5,
      assembleSmt: true,
    });
    stepsLog.push(
      `Estimated fab quotes (qty=5): cheapest=${fabQuote.cheapestVendor ?? "none"}, fastest=${fabQuote.fastestVendor ?? "none"}`,
    );
  }

  const result: BoardSynthesisResult = {
    boardName: intent.boardName,
    widthMm: intent.widthMm,
    heightMm: intent.heightMm,
    layerCount: intent.layerCount,
    kicadSch,
    kicadPcb: pcbSource,
    bom,
    drcReport,
    placementReport: placeRes.report,
    routeReport: routeRes.report,
    parsedDatasheets,
    stepsLog,
  };
  if (enclosure !== undefined) result.enclosure = enclosure;
  if (fabQuote !== undefined) result.fabQuote = fabQuote;

  return result;
}
