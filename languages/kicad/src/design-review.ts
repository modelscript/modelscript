// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — Hardware Design Review & Multi-Domain Audit Engine.
 *
 * Cross-checks parsed KiCad `.kicad_pcb` (and optional `.kicad_sch`) boards
 * against scanned PDF/text IC datasheets, supply rail voltages, and embedded
 * firmware pin definitions, emitting structured `REV001`–`REV009` findings with
 * datasheet citations and actionable fix proposals.
 */

import {
  scanDatasheetPdf,
  type AbsMaxRating,
  type DatasheetCitation,
  type ScannedDatasheetPin,
  type ScannedDatasheetResult,
} from "./datasheet-scanner.js";
import { parseKiCadBoard, parseKiCadSchematic } from "./parser/kicad-parser.js";
import type { KiCadBoard, KiCadFootprint, KiCadPad, KiCadSchematic } from "./types.js";

// ── Public Types ──

export type ReviewSeverity = "critical" | "warning" | "info";

export interface HardwareReviewFinding {
  id: string;
  rule: string;
  severity: ReviewSeverity;
  category: "erc" | "datasheet" | "power" | "firmware" | "layout";
  component?: string | undefined;
  net?: string | undefined;
  pin?: string | undefined;
  message: string;
  citation?: DatasheetCitation | undefined;
  fixProposal: {
    summary: string;
    action: "add_component" | "connect_net" | "change_value" | "fix_firmware" | "manual_review";
    details: Record<string, unknown>;
  };
}

export interface HardwareDesignReviewInput {
  kicadPcb: string;
  kicadSch?: string | undefined;
  datasheetTexts?: string[] | undefined;
  datasheetPdfsBase64?: string[] | undefined;
  firmwareSource?: string | undefined;
  firmwarePinMap?: Record<string, string> | undefined;
  supplyRailVoltages?: Record<string, number> | undefined;
}

export interface HardwareDesignReviewReport {
  passed: boolean;
  score: number;
  summary: {
    critical: number;
    warning: number;
    info: number;
    componentsAudited: number;
    netsAudited: number;
    datasheetsScanned: number;
    firmwarePinsChecked: number;
  };
  findings: HardwareReviewFinding[];
  scannedDatasheets: ScannedDatasheetResult[];
}

// ── Classification & Matching Helpers ──

function isPadUnconnected(pad: KiCadPad): boolean {
  const net = pad.netName.trim();
  return net.length === 0 || /^unconnected-/i.test(net);
}

function isGroundNet(netName: string): boolean {
  const n = netName.trim();
  if (!n) return false;
  return /^(?:GND|AGND|DGND|PGND|VSS|AVSS|DVSS|GND_[A-Z0-9_]+|[A-Z0-9_]+_GND)$/i.test(n);
}

function isPowerNet(netName: string): boolean {
  const n = netName.trim();
  if (!n || isGroundNet(n) || /^unconnected-/i.test(n)) return false;
  return /^(?:\+?\d+(?:V\d*|\.\d+V?)|VCC.*|VDD.*|VIN.*|VOUT.*|VBUS.*|VBAT.*|AVDD.*|DVDD.*|PVDD.*|VREF.*|3V3.*|5V.*|12V.*|24V.*)$/i.test(
    n,
  );
}

function inferRailVoltage(netName: string, supplyRailVoltages?: Record<string, number>): number | undefined {
  const trimmed = netName.trim();
  if (!trimmed) return undefined;

  if (supplyRailVoltages) {
    if (trimmed in supplyRailVoltages && Number.isFinite(supplyRailVoltages[trimmed])) {
      return supplyRailVoltages[trimmed];
    }
    const upper = trimmed.toUpperCase();
    for (const [k, v] of Object.entries(supplyRailVoltages)) {
      if (k.toUpperCase() === upper && Number.isFinite(v)) {
        return v;
      }
    }
  }

  if (isGroundNet(trimmed)) return 0;

  // Match patterns like "3V3", "+3V3", "VCC_3V3", "1V8"
  const vSplitMatch = /(?:^|[_+\-A-Za-z])(\d+)V(\d+)(?:$|[_+\-A-Za-z])/i.exec(trimmed);
  if (vSplitMatch?.[1] && vSplitMatch[2]) {
    const val = Number.parseFloat(`${vSplitMatch[1]}.${vSplitMatch[2]}`);
    if (Number.isFinite(val)) return val;
  }

  // Match patterns like "5V", "+5V", "5.0V", "VCC_5V", "12V", "24V", "+3.3V"
  const vPlainMatch = /(?:^|[_+\-A-Za-z])(\d+(?:\.\d+)?)V(?:$|[_+\-A-Za-z])/i.exec(trimmed);
  if (vPlainMatch?.[1]) {
    const val = Number.parseFloat(vPlainMatch[1]);
    if (Number.isFinite(val)) return val;
  }

  if (/^VBUS$/i.test(trimmed)) return 5.0;

  return undefined;
}

function isIcFootprint(fp: KiCadFootprint): boolean {
  return /^(?:U|IC)\d*/i.test(fp.refDes.trim());
}

function isCapacitorFootprint(fp: KiCadFootprint): boolean {
  return /^C\d+/i.test(fp.refDes.trim());
}

function isResistorFootprint(fp: KiCadFootprint): boolean {
  return /^R\d+/i.test(fp.refDes.trim());
}

function isLedFootprint(fp: KiCadFootprint): boolean {
  const ref = fp.refDes.trim();
  if (/^LED\d*/i.test(ref)) return true;
  if (/^D\d+/i.test(ref)) {
    const ledTokenRe = /(?:^|[^a-z0-9])led(?:$|[^a-z0-9])/i;
    return ledTokenRe.test(fp.value) || ledTokenRe.test(fp.libId);
  }
  return false;
}

function isI2cNetName(netName: string): boolean {
  return /(?:^|[_-])(?:I2C\d*[_-]?)?(?:SDA|SCL)(?:$|[_-\d])/i.test(netName.trim());
}

function isResetPinName(pinName: string): boolean {
  return /^(?:NRST|RST|NRESET|RESET|RST_N|EN|CHIP_PU|BOOT\d*|MCLR)$/i.test(pinName.trim());
}

function isNcPin(dsPin: ScannedDatasheetPin | undefined, schPinElectricalType?: string): boolean {
  if (schPinElectricalType === "no_connect") return true;
  if (!dsPin) return false;
  if (/^(?:NC|N\.C\.|DNC|DNU)$/i.test(dsPin.name.trim())) return true;
  if (dsPin.notes && /\b(?:no\s*connect|not\s*connected|do\s*not\s*connect)\b/i.test(dsPin.notes)) return true;
  return false;
}

function scoreDatasheetFootprintMatch(ds: ScannedDatasheetResult, fp: KiCadFootprint): number {
  const mpn = ds.mpn.trim().toUpperCase();
  if (!mpn || mpn === "UNKNOWN-IC") return 0;

  const fpTokens = [fp.mpn ?? "", fp.value, fp.libId].map((s) => s.trim().toUpperCase()).filter(Boolean);
  let best = 0;
  for (const tok of fpTokens) {
    if (tok === mpn) return 100;
    if (tok.includes(mpn) || (tok.length >= 4 && mpn.includes(tok))) {
      best = Math.max(best, 80);
      continue;
    }
    // Check shared alphanumeric prefix (e.g. STM32G431 vs STM32G431CBU6)
    const strippedMpn = mpn.replace(/[^A-Z0-9]/g, "");
    const strippedTok = tok.replace(/[^A-Z0-9]/g, "");
    if (strippedMpn.length >= 5 && strippedTok.length >= 5) {
      if (strippedMpn.startsWith(strippedTok.slice(0, 6)) || strippedTok.startsWith(strippedMpn.slice(0, 6))) {
        best = Math.max(best, 60);
      }
    }
  }
  return best;
}

function matchDatasheetsToFootprints(
  board: KiCadBoard,
  datasheets: ScannedDatasheetResult[],
): Map<string, ScannedDatasheetResult> {
  const matches = new Map<string, ScannedDatasheetResult>();
  const usedDatasheets = new Set<number>();

  // Pass 1: score-based MPN / value / libId matching
  for (const fp of board.footprints) {
    let bestIdx = -1;
    let bestScore = 0;
    for (let i = 0; i < datasheets.length; i++) {
      const score = scoreDatasheetFootprintMatch(datasheets[i]!, fp);
      if (score > bestScore) {
        bestScore = score;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0 && bestScore > 0) {
      matches.set(fp.refDes, datasheets[bestIdx]!);
      usedDatasheets.add(bestIdx);
    }
  }

  // Pass 2: unambiguous fallback when 1 unmatched IC and 1 unmatched datasheet exist
  const unmatchedIcs = board.footprints.filter((fp) => isIcFootprint(fp) && !matches.has(fp.refDes));
  const unmatchedDsIndices = datasheets.map((_, i) => i).filter((i) => !usedDatasheets.has(i));
  if (unmatchedIcs.length === 1 && unmatchedDsIndices.length === 1) {
    const fp = unmatchedIcs[0]!;
    const ds = datasheets[unmatchedDsIndices[0]!]!;
    matches.set(fp.refDes, ds);
  }

  return matches;
}

function buildSchematicPinTypeMap(sch: KiCadSchematic | undefined): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  if (!sch) return out;
  for (const sym of sch.symbols) {
    const pinMap = new Map<string, string>();
    for (const pin of sym.pins) {
      pinMap.set(pin.number, pin.electricalType);
    }
    out.set(sym.refDes, pinMap);
  }
  return out;
}

function getRatingMaxVoltageV(rating: AbsMaxRating): number | undefined {
  if (rating.max === undefined) return undefined;
  if (/^ESD$/i.test(rating.parameter)) return undefined;
  if (rating.unit === "V") return rating.max;
  if (rating.unit === "mV") return rating.max / 1000;
  return undefined;
}

function findApplicableVoltageRating(
  ds: ScannedDatasheetResult,
  pinName?: string,
): { rating: AbsMaxRating; maxV: number } | undefined {
  const voltageRatings: Array<{ rating: AbsMaxRating; maxV: number }> = [];
  for (const r of ds.absMaxRatings) {
    const maxV = getRatingMaxVoltageV(r);
    if (maxV !== undefined) {
      voltageRatings.push({ rating: r, maxV });
    }
  }
  if (voltageRatings.length === 0) return undefined;

  if (pinName) {
    const pUpper = pinName.trim().toUpperCase();
    const exact = voltageRatings.find((vr) => vr.rating.parameter.trim().toUpperCase() === pUpper);
    if (exact) return exact;
  }

  const supplyPreferred = voltageRatings.find((vr) =>
    /^(?:VCC|VDD|VIN|VBUS|VMAX|V_MAX|VDDA|VDDD|VDDIO)$/i.test(vr.rating.parameter),
  );
  if (supplyPreferred) return supplyPreferred;

  return voltageRatings[0];
}

// ── Firmware Pin Extraction ──

interface FirmwarePinTarget {
  label: string;
  token: string;
  source: "define" | "pinMode" | "GPIO_Pin" | "pinMap";
}

const PIN_DEFINE_NAME_RE =
  /(?:PIN|GPIO|LED|BTN|BUTTON|CS|NSS|SDA|SCL|RX|TX|PWM|ADC|DAC|RST|NRST|EN|CLK|SCK|MOSI|MISO|IRQ|INT|ALERT|RELAY|MOTOR|BUZZER|SW\d*)/i;
const PIN_VALUE_RE = /^(?:P[A-K]\d{1,2}|GPIO_?\d+|GPIO_Pin_\d+|D\d{1,2}|A\d{1,2}|IO\d{1,2}|GP\d{1,2})$/i;

function extractFirmwarePinTargets(
  firmwareSource: string | undefined,
  firmwarePinMap: Record<string, string> | undefined,
): FirmwarePinTarget[] {
  const targets: FirmwarePinTarget[] = [];
  const seen = new Set<string>();
  const defines = new Map<string, string>();

  const pushTarget = (label: string, token: string, source: FirmwarePinTarget["source"]) => {
    const cleanToken = token.trim();
    if (!cleanToken) return;
    const key = `${source}:${label.toUpperCase()}:${cleanToken.toUpperCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    targets.push({ label, token: cleanToken, source });
  };

  if (firmwareSource) {
    const defineRe = /#\s*define\s+([A-Za-z_][A-Za-z0-9_]*)\s+([^\s/*;]+)/g;
    let dm: RegExpExecArray | null;
    while ((dm = defineRe.exec(firmwareSource)) !== null) {
      const name = dm[1]!;
      const value = dm[2]!;
      defines.set(name, value);
      if (PIN_DEFINE_NAME_RE.test(name) || PIN_VALUE_RE.test(value)) {
        pushTarget(name, value, "define");
      }
    }

    const pinModeRe = /\bpinMode\s*\(\s*([A-Za-z_][A-Za-z0-9_]*|\d+)\s*,/g;
    let pm: RegExpExecArray | null;
    while ((pm = pinModeRe.exec(firmwareSource)) !== null) {
      const arg = pm[1]!;
      if (defines.has(arg)) {
        const resolved = defines.get(arg)!;
        pushTarget(arg, resolved, "define");
      } else {
        pushTarget(arg, arg, "pinMode");
      }
    }

    const gpioPinRe = /\bGPIO_Pin_(\d+)\b/g;
    let gm: RegExpExecArray | null;
    while ((gm = gpioPinRe.exec(firmwareSource)) !== null) {
      const num = gm[1]!;
      pushTarget(`GPIO_Pin_${num}`, `GPIO_Pin_${num}`, "GPIO_Pin");
    }
  }

  if (firmwarePinMap) {
    for (const [label, pinOrNet] of Object.entries(firmwarePinMap)) {
      pushTarget(label, pinOrNet, "pinMap");
    }
  }

  return targets;
}

function matchesFirmwareTargetOnPcb(
  target: FirmwarePinTarget,
  connectedNets: Set<string>,
  connectedPinNames: Set<string>,
): boolean {
  const tokLower = target.token.toLowerCase();
  const labelLower = target.label.toLowerCase();

  if (connectedNets.has(tokLower) || connectedPinNames.has(tokLower)) {
    return true;
  }
  if (target.source === "define" && (connectedNets.has(labelLower) || connectedPinNames.has(labelLower))) {
    return true;
  }

  // Token-boundary match inside composite net names (e.g. "LED_PA5" contains "PA5")
  const escapedTok = tokLower.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const tokBoundaryRe = new RegExp(`(?:^|[_-])${escapedTok}(?:$|[_-])`, "i");
  for (const net of connectedNets) {
    if (tokBoundaryRe.test(net)) return true;
  }

  // Special handling for STM32 `GPIO_Pin_<N>`
  const gpioMatch = /^gpio_pin_(\d+)$/i.exec(tokLower);
  if (gpioMatch?.[1]) {
    const n = gpioMatch[1];
    const gpioRe = new RegExp(`^(?:p[a-k]0*${n}|gpio_?${n}|gpio_pin_${n})$`, "i");
    for (const name of connectedPinNames) {
      if (gpioRe.test(name)) return true;
    }
    for (const net of connectedNets) {
      if (gpioRe.test(net)) return true;
    }
  }

  return false;
}

// ── Main Hardware Design Review Engine ──

/**
 * Runs a deterministic multi-domain hardware design review across a KiCad PCB
 * (and optional schematic), scanned PDF/text IC datasheets, supply rail voltages,
 * and firmware pin definitions (`REV001`–`REV009`).
 */
export function runHardwareDesignReview(input: HardwareDesignReviewInput): HardwareDesignReviewReport {
  const board = parseKiCadBoard(input.kicadPcb);
  const sch = input.kicadSch ? parseKiCadSchematic(input.kicadSch) : undefined;
  const schPinTypes = buildSchematicPinTypeMap(sch);

  const scannedDatasheets: ScannedDatasheetResult[] = [];
  for (const txt of input.datasheetTexts ?? []) {
    scannedDatasheets.push(scanDatasheetPdf({ datasheetText: txt }));
  }
  for (const b64 of input.datasheetPdfsBase64 ?? []) {
    scannedDatasheets.push(scanDatasheetPdf({ pdfBase64: b64 }));
  }

  const dsByFootprint = matchDatasheetsToFootprints(board, scannedDatasheets);
  const findings: HardwareReviewFinding[] = [];
  let findingCounter = 1;
  const nextId = () => `F${String(findingCounter++).padStart(3, "0")}`;

  // Precompute net -> pads map and zone nets
  const padsByNet = new Map<string, Array<{ fp: KiCadFootprint; pad: KiCadPad }>>();
  for (const fp of board.footprints) {
    for (const pad of fp.pads) {
      const net = pad.netName.trim();
      if (!net || /^unconnected-/i.test(net)) continue;
      let list = padsByNet.get(net);
      if (!list) {
        list = [];
        padsByNet.set(net, list);
      }
      list.push({ fp, pad });
    }
  }
  const zoneNets = new Set(board.zones.map((z) => z.netName.trim()).filter(Boolean));

  // REV001: Unconnected pads on multi-pin ICs (footprint with >= 3 pads)
  for (const fp of board.footprints) {
    const electricalPads = fp.pads.filter((p) => p.padType !== "np_thru_hole");
    if (electricalPads.length < 3) continue;

    const ds = dsByFootprint.get(fp.refDes);
    const dsPinByNum = new Map(ds?.pins.map((p) => [p.pinNumber, p]) ?? []);
    const schTypes = schPinTypes.get(fp.refDes);

    for (const pad of electricalPads) {
      if (!isPadUnconnected(pad)) continue;
      const dsPin = dsPinByNum.get(pad.number);
      if (isNcPin(dsPin, schTypes?.get(pad.number))) continue;

      const pinLabel = dsPin ? `${pad.number} (${dsPin.name})` : pad.number;
      findings.push({
        id: nextId(),
        rule: "REV001",
        severity: "warning",
        category: "erc",
        component: fp.refDes,
        pin: pad.number,
        message: `Multi-pin component '${fp.refDes}' (${fp.value || fp.libId}) has unconnected non-NC pad ${pinLabel}.`,
        ...(dsPin?.citation ? { citation: dsPin.citation } : {}),
        fixProposal: {
          summary: `Connect pad ${pad.number} on ${fp.refDes} to an appropriate net or mark as no-connect if unused.`,
          action: "connect_net",
          details: { component: fp.refDes, pin: pad.number, ...(dsPin ? { pinName: dsPin.name } : {}) },
        },
      });
    }
  }

  // REV002: Single-pin dangling signal nets
  for (const [netName, conns] of padsByNet.entries()) {
    if (conns.length === 1 && !zoneNets.has(netName)) {
      const only = conns[0]!;
      findings.push({
        id: nextId(),
        rule: "REV002",
        severity: "warning",
        category: "erc",
        component: only.fp.refDes,
        net: netName,
        pin: only.pad.number,
        message: `Signal net '${netName}' is connected to only 1 pad (${only.fp.refDes}.${only.pad.number}) and appears to be dangling.`,
        fixProposal: {
          summary: `Connect net '${netName}' to its destination component pad or remove the orphaned net.`,
          action: "connect_net",
          details: { net: netName, component: only.fp.refDes, pin: only.pad.number },
        },
      });
    }
  }

  // REV003: Missing decoupling capacitor (C*) sharing the power net of an IC (U*)
  const capacitors = board.footprints.filter(isCapacitorFootprint);
  for (const fp of board.footprints) {
    if (!isIcFootprint(fp)) continue;
    const ds = dsByFootprint.get(fp.refDes);
    const dsPinByNum = new Map(ds?.pins.map((p) => [p.pinNumber, p]) ?? []);

    const icPowerNets = new Set<string>();
    for (const pad of fp.pads) {
      if (isPadUnconnected(pad)) continue;
      const net = pad.netName.trim();
      const dsPin = dsPinByNum.get(pad.number);
      if (isPowerNet(net) || (dsPin?.role === "power" && !isGroundNet(net))) {
        icPowerNets.add(net);
      }
    }

    for (const powerNet of icPowerNets) {
      const hasDecouplingCap = capacitors.some((cap) =>
        cap.pads.some((cp) => cp.netName.trim().toLowerCase() === powerNet.toLowerCase()),
      );
      if (!hasDecouplingCap) {
        const powerPin = ds?.pins.find((p) => p.role === "power");
        findings.push({
          id: nextId(),
          rule: "REV003",
          severity: "warning",
          category: "power",
          component: fp.refDes,
          net: powerNet,
          message: `IC '${fp.refDes}' power net '${powerNet}' has no decoupling capacitor (C*) sharing the rail.`,
          ...(powerPin?.citation ? { citation: powerPin.citation } : {}),
          fixProposal: {
            summary: `Add a 100nF 0603 decoupling capacitor between '${powerNet}' and GND near ${fp.refDes}.`,
            action: "add_component",
            details: { refPrefix: "C", value: "100nF", footprint: "0603", net: powerNet, targetIc: fp.refDes },
          },
        });
      }
    }
  }

  // REV004: Supply rail voltage exceeding datasheet absMaxRatings
  for (const [refDes, ds] of dsByFootprint.entries()) {
    const fp = board.footprints.find((f) => f.refDes === refDes);
    if (!fp) continue;
    const dsPinByNum = new Map(ds.pins.map((p) => [p.pinNumber, p]) ?? []);
    const checkedNets = new Set<string>();

    for (const pad of fp.pads) {
      if (isPadUnconnected(pad)) continue;
      const net = pad.netName.trim();
      const dsPin = dsPinByNum.get(pad.number);
      const isSupplyPad = isPowerNet(net) || dsPin?.role === "power";
      if (!isSupplyPad) continue;

      const railV = inferRailVoltage(net, input.supplyRailVoltages);
      if (railV === undefined) continue;

      const applicable = findApplicableVoltageRating(ds, dsPin?.name);
      if (!applicable) continue;

      const dedupKey = `${net}:${applicable.rating.parameter}`;
      if (checkedNets.has(dedupKey)) continue;

      if (railV > applicable.maxV) {
        checkedNets.add(dedupKey);
        findings.push({
          id: nextId(),
          rule: "REV004",
          severity: "critical",
          category: "datasheet",
          component: fp.refDes,
          net,
          pin: pad.number,
          message: `Supply rail '${net}' (${railV}V) on '${fp.refDes}' pad ${pad.number} exceeds datasheet ${applicable.rating.parameter} absolute maximum (${applicable.maxV}${applicable.rating.unit}).`,
          citation: applicable.rating.citation,
          fixProposal: {
            summary: `Reduce '${net}' rail voltage to <= ${applicable.maxV}V or insert a compatible voltage regulator.`,
            action: "change_value",
            details: {
              component: fp.refDes,
              net,
              railVoltageV: railV,
              absMaxV: applicable.maxV,
              parameter: applicable.rating.parameter,
            },
          },
        });
      }
    }
  }

  // REV005: Reset/enable/boot pin from datasheet left unconnected on matching IC footprint
  for (const [refDes, ds] of dsByFootprint.entries()) {
    const fp = board.footprints.find((f) => f.refDes === refDes);
    if (!fp) continue;

    for (const dsPin of ds.pins) {
      if (dsPin.role !== "reset" && !isResetPinName(dsPin.name)) continue;
      const pad = fp.pads.find((p) => p.number === dsPin.pinNumber);
      if (!pad || !isPadUnconnected(pad)) continue;

      findings.push({
        id: nextId(),
        rule: "REV005",
        severity: "critical",
        category: "datasheet",
        component: fp.refDes,
        pin: pad.number,
        message: `Reset/enable/boot pin '${dsPin.name}' (pad ${pad.number}) on '${fp.refDes}' (${ds.mpn}) is left unconnected and floating.`,
        citation: dsPin.citation,
        fixProposal: {
          summary: `Tie '${dsPin.name}' (pad ${pad.number}) on ${fp.refDes} via a 10k pull-up resistor to the supply rail (or pull-down for BOOT0).`,
          action: "add_component",
          details: { component: fp.refDes, pin: pad.number, pinName: dsPin.name, refPrefix: "R", value: "10k" },
        },
      });
    }
  }

  // REV006: I2C SDA/SCL net without a pull-up resistor (R* between net and a power rail)
  const resistors = board.footprints.filter(isResistorFootprint);
  const i2cNets = new Set<string>();
  for (const netName of padsByNet.keys()) {
    if (isI2cNetName(netName)) {
      i2cNets.add(netName);
    }
  }
  for (const [refDes, ds] of dsByFootprint.entries()) {
    const fp = board.footprints.find((f) => f.refDes === refDes);
    if (!fp) continue;
    for (const dsPin of ds.pins) {
      if (!/^(?:SDA|SCL|I2C\d*_(?:SDA|SCL))$/i.test(dsPin.name)) continue;
      const pad = fp.pads.find((p) => p.number === dsPin.pinNumber);
      if (pad && !isPadUnconnected(pad)) {
        i2cNets.add(pad.netName.trim());
      }
    }
  }

  for (const i2cNet of i2cNets) {
    const hasPullUp = resistors.some((r) => {
      const rNets = r.pads.map((p) => p.netName.trim()).filter((n) => n && !/^unconnected-/i.test(n));
      const touchesI2c = rNets.some((n) => n.toLowerCase() === i2cNet.toLowerCase());
      const touchesPower = rNets.some(
        (n) => isPowerNet(n) || (inferRailVoltage(n, input.supplyRailVoltages) !== undefined && !isGroundNet(n)),
      );
      return touchesI2c && touchesPower;
    });
    if (!hasPullUp) {
      findings.push({
        id: nextId(),
        rule: "REV006",
        severity: "warning",
        category: "erc",
        net: i2cNet,
        message: `I2C bus net '${i2cNet}' has no pull-up resistor (R*) connected to a power rail.`,
        fixProposal: {
          summary: `Add a 4.7k 0603 pull-up resistor from '${i2cNet}' to the I/O supply rail.`,
          action: "add_component",
          details: { refPrefix: "R", value: "4.7k", footprint: "0603", net: i2cNet },
        },
      });
    }
  }

  // REV007: Power-to-ground polarity swap
  for (const [refDes, ds] of dsByFootprint.entries()) {
    const fp = board.footprints.find((f) => f.refDes === refDes);
    if (!fp) continue;

    for (const dsPin of ds.pins) {
      const pad = fp.pads.find((p) => p.number === dsPin.pinNumber);
      if (!pad || isPadUnconnected(pad)) continue;
      const net = pad.netName.trim();

      if (dsPin.role === "power" && isGroundNet(net)) {
        findings.push({
          id: nextId(),
          rule: "REV007",
          severity: "critical",
          category: "power",
          component: fp.refDes,
          net,
          pin: pad.number,
          message: `Power pin '${dsPin.name}' (pad ${pad.number}) on '${fp.refDes}' (${ds.mpn}) is wired to ground net '${net}'.`,
          citation: dsPin.citation,
          fixProposal: {
            summary: `Rewire pad ${pad.number} (${dsPin.name}) on ${fp.refDes} from '${net}' to the positive supply rail.`,
            action: "connect_net",
            details: { component: fp.refDes, pin: pad.number, pinName: dsPin.name, wrongNet: net },
          },
        });
      } else if (dsPin.role === "ground" && isPowerNet(net)) {
        findings.push({
          id: nextId(),
          rule: "REV007",
          severity: "critical",
          category: "power",
          component: fp.refDes,
          net,
          pin: pad.number,
          message: `Ground pin '${dsPin.name}' (pad ${pad.number}) on '${fp.refDes}' (${ds.mpn}) is wired to power rail '${net}'.`,
          citation: dsPin.citation,
          fixProposal: {
            summary: `Rewire pad ${pad.number} (${dsPin.name}) on ${fp.refDes} from '${net}' to GND.`,
            action: "connect_net",
            details: { component: fp.refDes, pin: pad.number, pinName: dsPin.name, wrongNet: net },
          },
        });
      }
    }
  }

  // REV008: Firmware pin/net check
  const firmwareTargets = extractFirmwarePinTargets(input.firmwareSource, input.firmwarePinMap);
  if (firmwareTargets.length > 0) {
    const connectedNetsLower = new Set(Array.from(padsByNet.keys()).map((n) => n.toLowerCase()));
    const connectedPinNamesLower = new Set<string>();
    const allPinNamesLower = new Set<string>();

    for (const [refDes, ds] of dsByFootprint.entries()) {
      const fp = board.footprints.find((f) => f.refDes === refDes);
      if (!fp) continue;
      for (const dsPin of ds.pins) {
        allPinNamesLower.add(dsPin.name.toLowerCase());
        const pad = fp.pads.find((p) => p.number === dsPin.pinNumber);
        if (pad && !isPadUnconnected(pad)) {
          connectedPinNamesLower.add(dsPin.name.toLowerCase());
        }
      }
    }

    for (const target of firmwareTargets) {
      if (!matchesFirmwareTargetOnPcb(target, connectedNetsLower, connectedPinNamesLower)) {
        const isKnownUnconnected = allPinNamesLower.has(target.token.toLowerCase());
        findings.push({
          id: nextId(),
          rule: "REV008",
          severity: "warning",
          category: "firmware",
          pin: target.token,
          message: isKnownUnconnected
            ? `Firmware reference '${target.label}' (${target.token}) corresponds to an unconnected pin on the PCB.`
            : `Firmware reference '${target.label}' (${target.token}) does not match any connected net or pin on the PCB.`,
          fixProposal: {
            summary: `Update firmware mapping for '${target.label}' or connect pin/net '${target.token}' on the PCB.`,
            action: "fix_firmware",
            details: { label: target.label, token: target.token, source: target.source },
          },
        });
      }
    }
  }

  // REV009: LED driven by an MCU pin/net without any series current-limiting resistor (R*) in the path
  const leds = board.footprints.filter(isLedFootprint);
  for (const led of leds) {
    const ledNets = Array.from(
      new Set(led.pads.map((p) => p.netName.trim()).filter((n) => n.length > 0 && !/^unconnected-/i.test(n))),
    );
    if (ledNets.length === 0) continue;

    // Identify if any LED pad is directly connected to a signal net on an IC (U*)
    const directMcuSignalNets = ledNets.filter((net) => {
      if (isGroundNet(net) || isPowerNet(net)) return false;
      const conns = padsByNet.get(net) ?? [];
      return conns.some((c) => isIcFootprint(c.fp));
    });

    if (directMcuSignalNets.length > 0) {
      // Check if another LED net connects through a series resistor (R*)
      const otherNets = ledNets.filter((n) => !directMcuSignalNets.includes(n));
      const hasSeriesResistorOnOtherSide = otherNets.some((otherNet) => {
        if (isGroundNet(otherNet) || isPowerNet(otherNet)) return false;
        return resistors.some((r) => r.pads.some((rp) => rp.netName.trim().toLowerCase() === otherNet.toLowerCase()));
      });

      if (!hasSeriesResistorOnOtherSide) {
        const drivenNet = directMcuSignalNets[0]!;
        findings.push({
          id: nextId(),
          rule: "REV009",
          severity: "warning",
          category: "erc",
          component: led.refDes,
          net: drivenNet,
          message: `LED '${led.refDes}' is driven by MCU net '${drivenNet}' without a series current-limiting resistor (R*) in the path.`,
          fixProposal: {
            summary: `Insert a 330R–1k series current-limiting resistor between '${drivenNet}' and '${led.refDes}'.`,
            action: "add_component",
            details: { refPrefix: "R", value: "330", footprint: "0603", led: led.refDes, net: drivenNet },
          },
        });
      }
    }
  }

  const critical = findings.filter((f) => f.severity === "critical").length;
  const warning = findings.filter((f) => f.severity === "warning").length;
  const info = findings.filter((f) => f.severity === "info").length;
  const score = Math.max(0, 100 - 25 * critical - 8 * warning - 2 * info);
  const passed = critical === 0;

  return {
    passed,
    score,
    summary: {
      critical,
      warning,
      info,
      componentsAudited: board.footprints.length,
      netsAudited: padsByNet.size,
      datasheetsScanned: scannedDatasheets.length,
      firmwarePinsChecked: firmwareTargets.length,
    },
    findings,
    scannedDatasheets,
  };
}
