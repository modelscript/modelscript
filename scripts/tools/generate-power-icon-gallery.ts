// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Visual QA HTML Contact-Sheet Generator for Power-Systems Libraries & Standards.
 *
 * Reads PSCAD Master Lib (`languages/pscad/assets/pscad-master-lib/src/diagrams.json`)
 * and PSS/E Std Lib (`languages/psse/assets/psse-std-lib/src/diagrams.json`), plus
 * renders an IEEE Std 315 vs IEC 60617 side-by-side comparison showcase directly from
 * `@modelscript/diagram/power-symbols`.
 *
 * Usage:
 *   npx tsx scripts/tools/generate-power-icon-gallery.ts
 *   npx tsx scripts/tools/generate-power-icon-gallery.ts --out=reports/power-icons-gallery.html
 */

import {
  annotationGlyph,
  ansiRelayGlyph,
  arresterGlyph,
  batteryGlyph,
  breakerGlyph,
  busBarGlyph,
  cableCrossSectionGlyph,
  capacitorGlyph,
  controlBlockGlyph,
  converterAcDcGlyph,
  coupledLinesGlyph,
  ctGlyph,
  currentSourceGlyph,
  dependentVoltageSourceGlyph,
  distanceRelayGlyph,
  drivetrain2MassGlyph,
  exciterGlyph,
  faultGlyph,
  flipFlopGlyph,
  groundGlyph,
  hvdc2tGlyph,
  hysteresisReactorGlyph,
  ibrGlyph,
  inductionMachineGlyph,
  inductorGlyph,
  interactiveControlGlyph,
  limiterGlyph,
  loadGlyph,
  logicGateGlyph,
  meterGlyph,
  moduleFolderGlyph,
  mpptGlyph,
  muxGlyph,
  pgbScopeGlyph,
  piSectionGlyph,
  pitchControlGlyph,
  pssGlyph,
  ptVtGlyph,
  pvSourceGlyph,
  resistorGlyph,
  rlcGlyph,
  semiconductorGlyph,
  seqFilterGlyph,
  sequencerGlyph,
  shiftRegGlyph,
  shortJumperGlyph,
  signalFlagGlyph,
  sparkGapGlyph,
  statcomGlyph,
  svcGlyph,
  switchGlyph,
  syncMachineGlyph,
  tapPinGlyph,
  tcscGlyph,
  tlineTowerGlyph,
  transformerGlyph,
  trvEnvelopeGlyph,
  turbineGlyph,
  voltageSourceGlyph,
  windTurbineGlyph,
  type PowerSymbolOptions,
  type SymbolStandard,
} from "@modelscript/diagram/power-symbols";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

// ============================================================================
// TYPES & CLI PARSING
// ============================================================================

interface DiagramPort {
  name: string;
  kind?: string;
  side?: string;
  dx: number;
  dy: number;
}

interface DiagramEntry {
  namePath: string;
  aliases?: string[];
  label: string;
  category: string;
  domain?: string;
  width: number;
  height: number;
  ports: DiagramPort[];
  svg: string;
}

interface ParsedViewBox {
  raw: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PortAuditResult {
  zeroPorts: boolean;
  clipped: boolean;
  clippedPorts: string[];
}

interface AnalyzedDiagram {
  entry: DiagramEntry;
  viewBox: ParsedViewBox | null;
  audit: PortAuditResult;
}

interface ShowcaseSpec {
  id: string;
  name: string;
  category: string;
  description: string;
  accent: string;
  standardDistinct: boolean;
  render: (opts: PowerSymbolOptions) => string;
}

interface LibraryStats {
  total: number;
  zeroPorts: number;
  clippedPorts: number;
  categories: string[];
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "../..");

const DEFAULT_OUT = "reports/power-icons-gallery.html";
const PSCAD_DIAGRAMS_REL = "languages/pscad/assets/pscad-master-lib/src/diagrams.json";
const PSSE_DIAGRAMS_REL = "languages/psse/assets/psse-std-lib/src/diagrams.json";

function parseCliArgs(argv: string[]): { outPath: string; help: boolean } {
  let outPath = DEFAULT_OUT;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg.startsWith("--out=")) {
      outPath = arg.slice("--out=".length).trim() || DEFAULT_OUT;
    } else if (arg === "--out" && i + 1 < argv.length) {
      outPath = argv[++i]!.trim() || DEFAULT_OUT;
    }
  }
  return { outPath, help };
}

// ============================================================================
// HELPERS: ESCAPING, VIEWBOX PARSING & PORT CLIPPING CHECKS
// ============================================================================

function escapeHtml(text: unknown): string {
  const s = text == null ? "" : String(text);
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseViewBox(svg: string): ParsedViewBox | null {
  const match = /\bviewBox\s*=\s*["']([^"']+)["']/i.exec(svg);
  if (!match) return null;
  const raw = match[1]!.trim();
  const nums = raw
    .split(/[\s,]+/)
    .filter(Boolean)
    .map(Number);
  if (nums.length !== 4 || nums.some((n) => !Number.isFinite(n))) {
    return null;
  }
  return {
    raw,
    x: nums[0]!,
    y: nums[1]!,
    width: nums[2]!,
    height: nums[3]!,
  };
}

function auditEntryPorts(entry: DiagramEntry, vb: ParsedViewBox | null): PortAuditResult {
  const ports = Array.isArray(entry.ports) ? entry.ports : [];
  const zeroPorts = ports.length === 0;
  if (zeroPorts || !vb) {
    return { zeroPorts, clipped: false, clippedPorts: [] };
  }

  // Top-left origin viewBoxes (e.g. `0 0 80 48` in PSS/E) place component center at (vx + vw/2, vy + vh/2).
  // Origin-centered viewBoxes (e.g. `-30 -21 60 42` in PSCAD) place component center at (0, 0).
  const isTopLeftOrigin = vb.x >= 0 && vb.y >= 0;
  const cx = isTopLeftOrigin ? vb.x + vb.width / 2 : 0;
  const cy = isTopLeftOrigin ? vb.y + vb.height / 2 : 0;
  const eps = 0.01;

  const clippedPorts: string[] = [];
  for (const port of ports) {
    const px = cx + Number(port.dx ?? 0);
    const py = cy + Number(port.dy ?? 0);
    if (px < vb.x - eps || px > vb.x + vb.width + eps || py < vb.y - eps || py > vb.y + vb.height + eps) {
      clippedPorts.push(`${port.name}(${port.dx},${port.dy})`);
    }
  }

  return {
    zeroPorts,
    clipped: clippedPorts.length > 0,
    clippedPorts,
  };
}

function loadDiagramsFile(absPath: string): { items: AnalyzedDiagram[]; stats: LibraryStats } {
  if (!fs.existsSync(absPath)) {
    throw new Error(`Diagrams file not found: ${absPath}`);
  }
  const raw = fs.readFileSync(absPath, "utf8");
  const parsed = JSON.parse(raw) as DiagramEntry[];
  if (!Array.isArray(parsed)) {
    throw new Error(`Expected JSON array in ${absPath}`);
  }

  const categorySet = new Set<string>();
  let zeroPorts = 0;
  let clippedPorts = 0;

  const items: AnalyzedDiagram[] = parsed.map((entry) => {
    const viewBox = parseViewBox(entry.svg ?? "");
    const audit = auditEntryPorts(entry, viewBox);
    if (audit.zeroPorts) zeroPorts++;
    if (audit.clipped) clippedPorts++;
    const cat = entry.category || "Uncategorized";
    categorySet.add(cat);
    return { entry, viewBox, audit };
  });

  const categories = [...categorySet].sort((a, b) => a.localeCompare(b));
  return {
    items,
    stats: {
      total: items.length,
      zeroPorts,
      clippedPorts,
      categories,
    },
  };
}

// ============================================================================
// IEEE STD 315 VS IEC 60617 SHOWCASE DEFINITIONS
// ============================================================================

const SHOWCASE_SPECS: ShowcaseSpec[] = [
  // Passive Elements & Protection Hardware
  {
    id: "resistor",
    name: "Resistor",
    category: "Passives & Grounding",
    description: "resistorGlyph(opts, false)",
    accent: "#2563eb",
    standardDistinct: true,
    render: (opts) => resistorGlyph(opts, false),
  },
  {
    id: "resistor-var",
    name: "Variable Resistor",
    category: "Passives & Grounding",
    description: "resistorGlyph(opts, true)",
    accent: "#2563eb",
    standardDistinct: true,
    render: (opts) => resistorGlyph(opts, true),
  },
  {
    id: "inductor",
    name: "Inductor / Reactor",
    category: "Passives & Grounding",
    description: "inductorGlyph(opts, false)",
    accent: "#2563eb",
    standardDistinct: true,
    render: (opts) => inductorGlyph(opts, false),
  },
  {
    id: "inductor-sat",
    name: "Saturable Reactor",
    category: "Passives & Grounding",
    description: "inductorGlyph(opts, true)",
    accent: "#2563eb",
    standardDistinct: true,
    render: (opts) => inductorGlyph(opts, true),
  },
  {
    id: "hysteresis-reactor",
    name: "Hysteresis Reactor",
    category: "Passives & Grounding",
    description: "hysteresisReactorGlyph(opts)",
    accent: "#2563eb",
    standardDistinct: true,
    render: (opts) => hysteresisReactorGlyph(opts),
  },
  {
    id: "capacitor",
    name: "Capacitor",
    category: "Passives & Grounding",
    description: "capacitorGlyph(opts, false)",
    accent: "#2563eb",
    standardDistinct: false,
    render: (opts) => capacitorGlyph(opts, false),
  },
  {
    id: "capacitor-var",
    name: "Variable Capacitor",
    category: "Passives & Grounding",
    description: "capacitorGlyph(opts, true)",
    accent: "#2563eb",
    standardDistinct: false,
    render: (opts) => capacitorGlyph(opts, true),
  },
  {
    id: "rlc-branch",
    name: "RLC Branch",
    category: "Passives & Grounding",
    description: "rlcGlyph(opts, 'RLC')",
    accent: "#2563eb",
    standardDistinct: false,
    render: (opts) => rlcGlyph(opts, "RLC", false),
  },
  {
    id: "arrester",
    name: "Surge Arrester",
    category: "Passives & Grounding",
    description: "arresterGlyph(opts)",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => arresterGlyph(opts),
  },
  {
    id: "spark-gap",
    name: "Spark Gap",
    category: "Passives & Grounding",
    description: "sparkGapGlyph(opts)",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => sparkGapGlyph(opts),
  },
  {
    id: "ground",
    name: "Ground / Earth",
    category: "Passives & Grounding",
    description: "groundGlyph(opts)",
    accent: "#16a34a",
    standardDistinct: false,
    render: (opts) => groundGlyph(opts),
  },
  {
    id: "bus-bar",
    name: "Bus Bar",
    category: "Passives & Grounding",
    description: "busBarGlyph(opts, 'BUS')",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => busBarGlyph(opts, "BUS"),
  },

  // Transformers, Instrument TFs & Lines
  {
    id: "xfmr-2w",
    name: "2-Winding Transformer",
    category: "Transformers & Lines",
    description: "transformerGlyph({ ...opts, windings: 2 })",
    accent: "#0284c7",
    standardDistinct: true,
    render: (opts) => transformerGlyph({ ...opts, windings: 2 }),
  },
  {
    id: "xfmr-3w",
    name: "3-Winding Transformer",
    category: "Transformers & Lines",
    description: "transformerGlyph({ ...opts, windings: 3 })",
    accent: "#0284c7",
    standardDistinct: true,
    render: (opts) => transformerGlyph({ ...opts, windings: 3 }),
  },
  {
    id: "xfmr-4w",
    name: "4-Winding Transformer",
    category: "Transformers & Lines",
    description: "transformerGlyph({ ...opts, windings: 4 })",
    accent: "#0284c7",
    standardDistinct: true,
    render: (opts) => transformerGlyph({ ...opts, windings: 4 }),
  },
  {
    id: "xfmr-auto-tap",
    name: "Auto-Transformer w/ Tap",
    category: "Transformers & Lines",
    description: "transformerGlyph({ ...opts, auto: true, tapChanger: true })",
    accent: "#0284c7",
    standardDistinct: true,
    render: (opts) => transformerGlyph({ ...opts, windings: 2, auto: true, tapChanger: true }),
  },
  {
    id: "xfmr-sat",
    name: "Saturable Transformer",
    category: "Transformers & Lines",
    description: "transformerGlyph({ ...opts, saturable: true })",
    accent: "#0284c7",
    standardDistinct: true,
    render: (opts) => transformerGlyph({ ...opts, windings: 2, saturable: true }),
  },
  {
    id: "ct",
    name: "Current Transformer (CT)",
    category: "Transformers & Lines",
    description: "ctGlyph(opts, false)",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => ctGlyph(opts, false),
  },
  {
    id: "pt-vt",
    name: "Potential / Voltage TF (VT)",
    category: "Transformers & Lines",
    description: "ptVtGlyph(opts)",
    accent: "#0284c7",
    standardDistinct: true,
    render: (opts) => ptVtGlyph(opts),
  },
  {
    id: "tline-tower",
    name: "Transmission Line Tower",
    category: "Transformers & Lines",
    description: "tlineTowerGlyph(opts)",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => tlineTowerGlyph(opts, false),
  },
  {
    id: "cable-xs",
    name: "3-Core Cable Cross-Section",
    category: "Transformers & Lines",
    description: "cableCrossSectionGlyph(opts)",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => cableCrossSectionGlyph(opts, false),
  },
  {
    id: "pi-section",
    name: "Pi-Section Transmission Line",
    category: "Transformers & Lines",
    description: "piSectionGlyph(opts)",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => piSectionGlyph(opts, false),
  },
  {
    id: "coupled-lines",
    name: "Coupled 3-Phase Lines",
    category: "Transformers & Lines",
    description: "coupledLinesGlyph(opts, 3)",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => coupledLinesGlyph(opts, 3),
  },

  // Switchgear & ANSI C37.2 Protection Relays
  {
    id: "breaker-closed",
    name: "Circuit Breaker (Closed)",
    category: "Switchgear & Relays",
    description: "breakerGlyph(opts, false)",
    accent: "#dc2626",
    standardDistinct: true,
    render: (opts) => breakerGlyph(opts, false),
  },
  {
    id: "breaker-open",
    name: "Circuit Breaker (Open)",
    category: "Switchgear & Relays",
    description: "breakerGlyph(opts, true)",
    accent: "#dc2626",
    standardDistinct: true,
    render: (opts) => breakerGlyph(opts, true),
  },
  {
    id: "switch-open",
    name: "Disconnect Switch (Open)",
    category: "Switchgear & Relays",
    description: "switchGlyph(opts, false)",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => switchGlyph(opts, false),
  },
  {
    id: "switch-closed",
    name: "Disconnect Switch (Closed)",
    category: "Switchgear & Relays",
    description: "switchGlyph(opts, true)",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => switchGlyph(opts, true),
  },
  {
    id: "short-jumper",
    name: "Short / Jumper",
    category: "Switchgear & Relays",
    description: "shortJumperGlyph(opts, 'JMP')",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => shortJumperGlyph(opts, "JMP"),
  },
  {
    id: "tap-pin",
    name: "Tap / Terminal Node",
    category: "Switchgear & Relays",
    description: "tapPinGlyph(opts, 'tap')",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => tapPinGlyph(opts, "tap"),
  },
  {
    id: "fault",
    name: "Short-Circuit Fault",
    category: "Switchgear & Relays",
    description: "faultGlyph(opts)",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => faultGlyph(opts),
  },
  {
    id: "relay-21-mho",
    name: "ANSI 21 Distance Relay (Mho)",
    category: "Switchgear & Relays",
    description: "distanceRelayGlyph(opts, false, '21')",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => distanceRelayGlyph(opts, false, "21"),
  },
  {
    id: "relay-21-quad",
    name: "ANSI 21 Distance Relay (Quad)",
    category: "Switchgear & Relays",
    description: "distanceRelayGlyph(opts, true, '21Q')",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => distanceRelayGlyph(opts, true, "21Q"),
  },
  {
    id: "relay-50-51",
    name: "ANSI 50/51 Overcurrent Relay",
    category: "Switchgear & Relays",
    description: "ansiRelayGlyph(opts, '50/51', 'OC')",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => ansiRelayGlyph(opts, "50/51", "OC"),
  },
  {
    id: "relay-87",
    name: "ANSI 87 Differential Relay",
    category: "Switchgear & Relays",
    description: "ansiRelayGlyph(opts, '87', 'DIFF')",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => ansiRelayGlyph(opts, "87", "DIFF"),
  },
  {
    id: "relay-27-59",
    name: "ANSI 27/59 Voltage Relay",
    category: "Switchgear & Relays",
    description: "ansiRelayGlyph(opts, '27/59', 'UV/OV')",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => ansiRelayGlyph(opts, "27/59", "UV/OV"),
  },
  {
    id: "relay-81",
    name: "ANSI 81 Frequency Relay",
    category: "Switchgear & Relays",
    description: "ansiRelayGlyph(opts, '81', 'O/U Hz')",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => ansiRelayGlyph(opts, "81", "O/U Hz"),
  },
  {
    id: "trv-envelope",
    name: "TRV Envelope",
    category: "Switchgear & Relays",
    description: "trvEnvelopeGlyph(opts)",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => trvEnvelopeGlyph(opts),
  },
  {
    id: "seq-filter",
    name: "Sequence Filter (0/1/2)",
    category: "Switchgear & Relays",
    description: "seqFilterGlyph(opts)",
    accent: "#dc2626",
    standardDistinct: false,
    render: (opts) => seqFilterGlyph(opts),
  },

  // Logic Gates & Digital
  {
    id: "gate-and",
    name: "AND Gate",
    category: "Logic Gates & Digital",
    description: "logicGateGlyph(opts, 'and')",
    accent: "#16a34a",
    standardDistinct: true,
    render: (opts) => logicGateGlyph(opts, "and"),
  },
  {
    id: "gate-or",
    name: "OR Gate",
    category: "Logic Gates & Digital",
    description: "logicGateGlyph(opts, 'or')",
    accent: "#16a34a",
    standardDistinct: true,
    render: (opts) => logicGateGlyph(opts, "or"),
  },
  {
    id: "gate-xor",
    name: "XOR Gate",
    category: "Logic Gates & Digital",
    description: "logicGateGlyph(opts, 'xor')",
    accent: "#16a34a",
    standardDistinct: true,
    render: (opts) => logicGateGlyph(opts, "xor"),
  },
  {
    id: "gate-not",
    name: "NOT / Inverter Gate",
    category: "Logic Gates & Digital",
    description: "logicGateGlyph(opts, 'not')",
    accent: "#16a34a",
    standardDistinct: true,
    render: (opts) => logicGateGlyph(opts, "not"),
  },
  {
    id: "gate-nand",
    name: "NAND Gate",
    category: "Logic Gates & Digital",
    description: "logicGateGlyph(opts, 'nand')",
    accent: "#16a34a",
    standardDistinct: true,
    render: (opts) => logicGateGlyph(opts, "nand"),
  },
  {
    id: "gate-nor",
    name: "NOR Gate",
    category: "Logic Gates & Digital",
    description: "logicGateGlyph(opts, 'nor')",
    accent: "#16a34a",
    standardDistinct: true,
    render: (opts) => logicGateGlyph(opts, "nor"),
  },
  {
    id: "gate-xnor",
    name: "XNOR Gate",
    category: "Logic Gates & Digital",
    description: "logicGateGlyph(opts, 'xnor')",
    accent: "#16a34a",
    standardDistinct: true,
    render: (opts) => logicGateGlyph(opts, "xnor"),
  },
  {
    id: "flip-flop-sr",
    name: "SR Flip-Flop",
    category: "Logic Gates & Digital",
    description: "flipFlopGlyph(opts, 'sr')",
    accent: "#16a34a",
    standardDistinct: false,
    render: (opts) => flipFlopGlyph(opts, "sr"),
  },
  {
    id: "flip-flop-d",
    name: "D Flip-Flop",
    category: "Logic Gates & Digital",
    description: "flipFlopGlyph(opts, 'd')",
    accent: "#16a34a",
    standardDistinct: false,
    render: (opts) => flipFlopGlyph(opts, "d"),
  },
  {
    id: "mux",
    name: "Multiplexer (MUX)",
    category: "Logic Gates & Digital",
    description: "muxGlyph(opts, 'MUX')",
    accent: "#16a34a",
    standardDistinct: false,
    render: (opts) => muxGlyph(opts, "MUX"),
  },
  {
    id: "shift-reg",
    name: "Shift Register",
    category: "Logic Gates & Digital",
    description: "shiftRegGlyph(opts)",
    accent: "#16a34a",
    standardDistinct: false,
    render: (opts) => shiftRegGlyph(opts),
  },

  // Semiconductors
  {
    id: "semi-diode",
    name: "Power Diode",
    category: "Semiconductors",
    description: "semiconductorGlyph(opts, 'diode')",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => semiconductorGlyph(opts, "diode"),
  },
  {
    id: "semi-thyristor",
    name: "Thyristor (SCR)",
    category: "Semiconductors",
    description: "semiconductorGlyph(opts, 'thyristor')",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => semiconductorGlyph(opts, "thyristor"),
  },
  {
    id: "semi-gto",
    name: "GTO Thyristor",
    category: "Semiconductors",
    description: "semiconductorGlyph(opts, 'gto')",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => semiconductorGlyph(opts, "gto"),
  },
  {
    id: "semi-igbt",
    name: "IGBT",
    category: "Semiconductors",
    description: "semiconductorGlyph(opts, 'igbt')",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => semiconductorGlyph(opts, "igbt"),
  },
  {
    id: "semi-peswitch",
    name: "Power Electronics Switch",
    category: "Semiconductors",
    description: "semiconductorGlyph(opts, 'peswitch')",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => semiconductorGlyph(opts, "peswitch"),
  },

  // FACTS, HVDC & IBR
  {
    id: "converter-acdc",
    name: "AC/DC Converter Bridge",
    category: "FACTS, HVDC & IBR",
    description: "converterAcDcGlyph(opts)",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => converterAcDcGlyph(opts),
  },
  {
    id: "facts-svc",
    name: "Static Var Compensator (SVC)",
    category: "FACTS, HVDC & IBR",
    description: "svcGlyph(opts)",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => svcGlyph(opts),
  },
  {
    id: "facts-tcsc",
    name: "Thyristor-Controlled Series Cap (TCSC)",
    category: "FACTS, HVDC & IBR",
    description: "tcscGlyph(opts)",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => tcscGlyph(opts),
  },
  {
    id: "facts-statcom",
    name: "STATCOM",
    category: "FACTS, HVDC & IBR",
    description: "statcomGlyph(opts)",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => statcomGlyph(opts),
  },
  {
    id: "hvdc-lcc",
    name: "2-Terminal HVDC (LCC)",
    category: "FACTS, HVDC & IBR",
    description: "hvdc2tGlyph(opts, false)",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => hvdc2tGlyph(opts, false),
  },
  {
    id: "hvdc-vsc",
    name: "2-Terminal HVDC (VSC)",
    category: "FACTS, HVDC & IBR",
    description: "hvdc2tGlyph(opts, true)",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => hvdc2tGlyph(opts, true),
  },
  {
    id: "ibr-regc",
    name: "IBR Generator / Converter (REGC)",
    category: "FACTS, HVDC & IBR",
    description: "ibrGlyph(opts, 'regc')",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => ibrGlyph(opts, "regc"),
  },
  {
    id: "ibr-gfm",
    name: "Grid-Forming Inverter (GFM)",
    category: "FACTS, HVDC & IBR",
    description: "ibrGlyph(opts, 'gfm')",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => ibrGlyph(opts, "gfm"),
  },
  {
    id: "ibr-repc",
    name: "IBR Plant Controller (REPC)",
    category: "FACTS, HVDC & IBR",
    description: "ibrGlyph(opts, 'repc')",
    accent: "#0d9488",
    standardDistinct: false,
    render: (opts) => ibrGlyph(opts, "repc"),
  },

  // Sources & Renewables
  {
    id: "vsrc-ac",
    name: "AC Voltage Source",
    category: "Sources & Renewables",
    description: "voltageSourceGlyph(opts, 'ac')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => voltageSourceGlyph(opts, "ac"),
  },
  {
    id: "vsrc-dc",
    name: "DC Voltage Source",
    category: "Sources & Renewables",
    description: "voltageSourceGlyph(opts, 'dc')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => voltageSourceGlyph(opts, "dc"),
  },
  {
    id: "vsrc-harm",
    name: "Harmonic Voltage Source",
    category: "Sources & Renewables",
    description: "voltageSourceGlyph(opts, 'harmonic')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => voltageSourceGlyph(opts, "harmonic"),
  },
  {
    id: "vsrc-surge",
    name: "Lightning / Surge Source",
    category: "Sources & Renewables",
    description: "voltageSourceGlyph(opts, 'surge')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => voltageSourceGlyph(opts, "surge"),
  },
  {
    id: "isrc",
    name: "Current Source",
    category: "Sources & Renewables",
    description: "currentSourceGlyph(opts, false)",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => currentSourceGlyph(opts, false),
  },
  {
    id: "isrc-dep",
    name: "Dependent Current Source",
    category: "Sources & Renewables",
    description: "currentSourceGlyph(opts, true)",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => currentSourceGlyph(opts, true),
  },
  {
    id: "vsrc-dep",
    name: "Dependent Voltage Source",
    category: "Sources & Renewables",
    description: "dependentVoltageSourceGlyph(opts)",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => dependentVoltageSourceGlyph(opts),
  },
  {
    id: "battery",
    name: "Battery Energy Storage",
    category: "Sources & Renewables",
    description: "batteryGlyph(opts)",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => batteryGlyph(opts),
  },
  {
    id: "pv-source",
    name: "Photovoltaic Array",
    category: "Sources & Renewables",
    description: "pvSourceGlyph(opts)",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => pvSourceGlyph(opts),
  },
  {
    id: "mppt",
    name: "MPPT Tracker",
    category: "Sources & Renewables",
    description: "mpptGlyph(opts)",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => mpptGlyph(opts),
  },

  // Rotating Machines, Turbines & Loads
  {
    id: "sync-generic",
    name: "Synchronous Machine",
    category: "Rotating Machines & Loads",
    description: "syncMachineGlyph(opts, 'generic')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => syncMachineGlyph(opts, "generic"),
  },
  {
    id: "sync-salient",
    name: "Salient-Pole Sync Machine",
    category: "Rotating Machines & Loads",
    description: "syncMachineGlyph(opts, 'salient')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => syncMachineGlyph(opts, "salient"),
  },
  {
    id: "sync-gentpj",
    name: "GENTPJ Synchronous Machine",
    category: "Rotating Machines & Loads",
    description: "syncMachineGlyph(opts, 'gentpj')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => syncMachineGlyph(opts, "gentpj"),
  },
  {
    id: "ind-im",
    name: "Induction Machine",
    category: "Rotating Machines & Loads",
    description: "inductionMachineGlyph(opts, 'im')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => inductionMachineGlyph(opts, "im"),
  },
  {
    id: "ind-wrim",
    name: "Wound-Rotor Induction Machine",
    category: "Rotating Machines & Loads",
    description: "inductionMachineGlyph(opts, 'wrim')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => inductionMachineGlyph(opts, "wrim"),
  },
  {
    id: "wind-turbine",
    name: "Wind Turbine Rotor",
    category: "Rotating Machines & Loads",
    description: "windTurbineGlyph(opts, 'turbine')",
    accent: "#16a34a",
    standardDistinct: false,
    render: (opts) => windTurbineGlyph(opts, "turbine"),
  },
  {
    id: "wind-dfag",
    name: "Type-3 DFIG Wind Generator",
    category: "Rotating Machines & Loads",
    description: "windTurbineGlyph(opts, 'dfag')",
    accent: "#16a34a",
    standardDistinct: false,
    render: (opts) => windTurbineGlyph(opts, "dfag"),
  },
  {
    id: "turbine-steam",
    name: "Steam Turbine & Governor Valve",
    category: "Rotating Machines & Loads",
    description: "turbineGlyph(opts, 'steam')",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => turbineGlyph(opts, "steam"),
  },
  {
    id: "turbine-hydro",
    name: "Hydro Turbine & Penstock",
    category: "Rotating Machines & Loads",
    description: "turbineGlyph(opts, 'hydro')",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => turbineGlyph(opts, "hydro"),
  },
  {
    id: "drivetrain-2mass",
    name: "2-Mass Shaft Drivetrain",
    category: "Rotating Machines & Loads",
    description: "drivetrain2MassGlyph(opts)",
    accent: "#d97706",
    standardDistinct: false,
    render: (opts) => drivetrain2MassGlyph(opts),
  },
  {
    id: "pitch-ctrl",
    name: "Blade Pitch Control",
    category: "Rotating Machines & Loads",
    description: "pitchControlGlyph(opts)",
    accent: "#16a34a",
    standardDistinct: false,
    render: (opts) => pitchControlGlyph(opts),
  },
  {
    id: "load-zip",
    name: "ZIP Static Load",
    category: "Rotating Machines & Loads",
    description: "loadGlyph(opts, 'zip')",
    accent: "#2563eb",
    standardDistinct: false,
    render: (opts) => loadGlyph(opts, "zip"),
  },
  {
    id: "load-cmpldw",
    name: "Composite Load (CMPLDW)",
    category: "Rotating Machines & Loads",
    description: "loadGlyph(opts, 'cmpldw')",
    accent: "#2563eb",
    standardDistinct: false,
    render: (opts) => loadGlyph(opts, "cmpldw"),
  },

  // Control, Exciters, Limiters, PSS & Meters
  {
    id: "ctrl-block",
    name: "Control Block (PI)",
    category: "Control, Exciters & Meters",
    description: "controlBlockGlyph(opts, 'PI', 'REG')",
    accent: "#7c3aed",
    standardDistinct: false,
    render: (opts) => controlBlockGlyph(opts, "PI", "REG"),
  },
  {
    id: "exciter-sexs",
    name: "Simplified Exciter (SEXS)",
    category: "Control, Exciters & Meters",
    description: "exciterGlyph(opts, 'sexs')",
    accent: "#7c3aed",
    standardDistinct: false,
    render: (opts) => exciterGlyph(opts, "sexs"),
  },
  {
    id: "exciter-st4b",
    name: "IEEE ST4B Dual-PI Exciter",
    category: "Control, Exciters & Meters",
    description: "exciterGlyph(opts, 'st4b_pi')",
    accent: "#7c3aed",
    standardDistinct: false,
    render: (opts) => exciterGlyph(opts, "st4b_pi"),
  },
  {
    id: "limiter-oel",
    name: "Over-Excitation Limiter (OEL)",
    category: "Control, Exciters & Meters",
    description: "limiterGlyph(opts, 'oel')",
    accent: "#7c3aed",
    standardDistinct: false,
    render: (opts) => limiterGlyph(opts, "oel"),
  },
  {
    id: "limiter-uel",
    name: "Under-Excitation Limiter (UEL)",
    category: "Control, Exciters & Meters",
    description: "limiterGlyph(opts, 'uel')",
    accent: "#7c3aed",
    standardDistinct: false,
    render: (opts) => limiterGlyph(opts, "uel"),
  },
  {
    id: "pss-multiband",
    name: "Multi-Band PSS (PSS4B)",
    category: "Control, Exciters & Meters",
    description: "pssGlyph(opts, 'multiband')",
    accent: "#7c3aed",
    standardDistinct: false,
    render: (opts) => pssGlyph(opts, "multiband"),
  },
  {
    id: "meter-mw",
    name: "Power Meter (MW)",
    category: "Control, Exciters & Meters",
    description: "meterGlyph(opts, 'MW')",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => meterGlyph(opts, "MW"),
  },
  {
    id: "pgb-scope",
    name: "Output Channel / Scope",
    category: "Control, Exciters & Meters",
    description: "pgbScopeGlyph(opts)",
    accent: "#0284c7",
    standardDistinct: false,
    render: (opts) => pgbScopeGlyph(opts),
  },
  {
    id: "ctrl-dial",
    name: "Interactive Dial",
    category: "Control, Exciters & Meters",
    description: "interactiveControlGlyph(opts, 'dial')",
    accent: "#7c3aed",
    standardDistinct: false,
    render: (opts) => interactiveControlGlyph(opts, "dial"),
  },
  {
    id: "signal-flag",
    name: "Signal Flag",
    category: "Control, Exciters & Meters",
    description: "signalFlagGlyph(opts, 'SIG', 'right')",
    accent: "#7c3aed",
    standardDistinct: false,
    render: (opts) => signalFlagGlyph(opts, "SIG", "right"),
  },
  {
    id: "module-folder",
    name: "Hierarchical Module",
    category: "Control, Exciters & Meters",
    description: "moduleFolderGlyph(opts, 'SUB')",
    accent: "#475569",
    standardDistinct: false,
    render: (opts) => moduleFolderGlyph(opts, "SUB"),
  },
  {
    id: "sequencer",
    name: "Event Sequencer",
    category: "Control, Exciters & Meters",
    description: "sequencerGlyph(opts, 'BRK', 'SEQ')",
    accent: "#7c3aed",
    standardDistinct: false,
    render: (opts) => sequencerGlyph(opts, "BRK", "SEQ"),
  },
  {
    id: "annotation",
    name: "Schematic Note",
    category: "Control, Exciters & Meters",
    description: "annotationGlyph(opts, 'note')",
    accent: "#64748b",
    standardDistinct: false,
    render: (opts) => annotationGlyph(opts, "note"),
  },
];

function wrapShowcaseGlyph(standard: SymbolStandard, spec: ShowcaseSpec): string {
  const body = spec.render({
    standard,
    palette: {
      stroke: "currentColor",
      accent: spec.accent,
      fillOpacity: 0.16,
    },
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-26 -20 52 40" width="52" height="40">${body}</svg>`;
}

// ============================================================================
// HTML RENDERING
// ============================================================================

function renderLibraryCard(item: AnalyzedDiagram, libKey: "pscad" | "psse"): string {
  const { entry, viewBox, audit } = item;
  const category = entry.category || "Uncategorized";
  const ports = Array.isArray(entry.ports) ? entry.ports : [];
  const viewBoxText = viewBox ? viewBox.raw : "missing";
  const searchBlob = `${entry.namePath} ${entry.label} ${category} ${entry.domain ?? ""}`.toLowerCase();
  const hasVb = Boolean(viewBox);

  const badges: string[] = [];
  if (audit.zeroPorts) {
    badges.push(`<span class="badge badge-warn" title="Component defines 0 ports">0-port</span>`);
  }
  if (audit.clipped) {
    badges.push(
      `<span class="badge badge-danger" title="Ports outside viewBox: ${escapeHtml(audit.clippedPorts.join(", "))}">clipped (${audit.clippedPorts.length})</span>`,
    );
  }

  return `
    <article class="card" data-lib="${libKey}" data-category="${escapeHtml(category)}" data-search="${escapeHtml(searchBlob)}" data-zero-port="${audit.zeroPorts ? "1" : "0"}" data-clipped="${audit.clipped ? "1" : "0"}">
      <div class="preview-box ${hasVb ? "has-vb" : "no-vb"}">
        ${entry.svg || `<span class="empty-svg">No SVG</span>`}
      </div>
      <div class="card-body">
        <div class="card-top">
          <code class="name-path" title="${escapeHtml(entry.namePath)}">${escapeHtml(entry.namePath)}</code>
          ${badges.length ? `<div class="badge-row">${badges.join("")}</div>` : ""}
        </div>
        <div class="label" title="${escapeHtml(entry.label)}">${escapeHtml(entry.label || "—")}</div>
        <div class="meta-grid">
          <span class="pill-cat" title="${escapeHtml(category)}">${escapeHtml(category)}</span>
          <span class="meta-item">${ports.length} ${ports.length === 1 ? "port" : "ports"}</span>
          <span class="meta-item">${escapeHtml(entry.width)} × ${escapeHtml(entry.height)}</span>
          <span class="meta-item vb-text" title="viewBox: ${escapeHtml(viewBoxText)}">vb: <code>${escapeHtml(viewBoxText)}</code></span>
        </div>
      </div>
    </article>`;
}

function renderShowcaseCard(spec: ShowcaseSpec): string {
  const ieeeSvg = wrapShowcaseGlyph("ieee315", spec);
  const iecSvg = wrapShowcaseGlyph("iec60617", spec);
  const searchBlob = `${spec.id} ${spec.name} ${spec.category} ${spec.description}`.toLowerCase();

  return `
    <article class="card showcase-card" data-lib="standards" data-category="${escapeHtml(spec.category)}" data-search="${escapeHtml(searchBlob)}" data-distinct="${spec.standardDistinct ? "1" : "0"}">
      <div class="compare-grid">
        <div class="compare-pane">
          <div class="compare-label">IEEE Std 315</div>
          <div class="preview-box has-vb">${ieeeSvg}</div>
        </div>
        <div class="compare-pane">
          <div class="compare-label">IEC 60617</div>
          <div class="preview-box has-vb">${iecSvg}</div>
        </div>
      </div>
      <div class="card-body">
        <div class="card-top">
          <strong class="showcase-title">${escapeHtml(spec.name)}</strong>
          <span class="badge ${spec.standardDistinct ? "badge-accent" : "badge-muted"}">${spec.standardDistinct ? "Standard-Distinct" : "Shared / ANSI"}</span>
        </div>
        <code class="name-path" title="${escapeHtml(spec.description)}">${escapeHtml(spec.description)}</code>
        <div class="meta-grid">
          <span class="pill-cat">${escapeHtml(spec.category)}</span>
          <span class="meta-item vb-text">vb: <code>-26 -20 52 40</code></span>
        </div>
      </div>
    </article>`;
}

function buildHtml(params: {
  pscad: { items: AnalyzedDiagram[]; stats: LibraryStats };
  psse: { items: AnalyzedDiagram[]; stats: LibraryStats };
  generatedAt: string;
}): string {
  const { pscad, psse, generatedAt } = params;
  const showcaseCategories = [...new Set(SHOWCASE_SPECS.map((s) => s.category))];
  const distinctCount = SHOWCASE_SPECS.filter((s) => s.standardDistinct).length;

  const totalLibraryIcons = pscad.stats.total + psse.stats.total;
  const totalZeroPorts = pscad.stats.zeroPorts + psse.stats.zeroPorts;
  const totalClippedPorts = pscad.stats.clippedPorts + psse.stats.clippedPorts;

  const pscadCardsHtml = pscad.items.map((item) => renderLibraryCard(item, "pscad")).join("\n");
  const psseCardsHtml = psse.items.map((item) => renderLibraryCard(item, "psse")).join("\n");
  const showcaseCardsHtml = SHOWCASE_SPECS.map((spec) => renderShowcaseCard(spec)).join("\n");

  const metaJson = JSON.stringify({
    pscad: {
      total: pscad.stats.total,
      zeroPorts: pscad.stats.zeroPorts,
      clippedPorts: pscad.stats.clippedPorts,
      categories: pscad.stats.categories,
    },
    psse: {
      total: psse.stats.total,
      zeroPorts: psse.stats.zeroPorts,
      clippedPorts: psse.stats.clippedPorts,
      categories: psse.stats.categories,
    },
    standards: {
      total: SHOWCASE_SPECS.length,
      distinct: distinctCount,
      categories: showcaseCategories,
    },
  }).replace(/</g, "\\u003c");

  return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ModelScript Power-Systems Icon &amp; Standards QA Gallery</title>
  <style>
    :root {
      --font-sans: ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --radius: 10px;
      --transition: 140ms ease;
    }

    html[data-theme="dark"] {
      --bg: #0b1120;
      --surface: #111827;
      --surface-2: #1e293b;
      --preview-bg: #0f172a;
      --preview-grid: rgba(148, 163, 184, 0.12);
      --border: #263248;
      --ink: #f1f5f9;
      --ink-muted: #94a3b8;
      --accent: #38bdf8;
      --accent-soft: rgba(56, 189, 248, 0.14);
      --warn: #fbbf24;
      --warn-soft: rgba(251, 191, 36, 0.14);
      --danger: #f87171;
      --danger-soft: rgba(248, 113, 113, 0.16);
      --ok: #34d399;
      --shadow: 0 4px 18px rgba(0, 0, 0, 0.35);
    }

    html[data-theme="light"] {
      --bg: #f1f5f9;
      --surface: #ffffff;
      --surface-2: #f8fafc;
      --preview-bg: #ffffff;
      --preview-grid: rgba(100, 116, 139, 0.13);
      --border: #dbe3ee;
      --ink: #0f172a;
      --ink-muted: #475569;
      --accent: #0284c7;
      --accent-soft: rgba(2, 132, 199, 0.12);
      --warn: #b45309;
      --warn-soft: rgba(245, 158, 11, 0.15);
      --danger: #dc2626;
      --danger-soft: rgba(220, 38, 38, 0.12);
      --ok: #059669;
      --shadow: 0 2px 10px rgba(15, 23, 42, 0.06);
    }

    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: var(--font-sans);
      background: var(--bg);
      color: var(--ink);
      line-height: 1.45;
      transition: background var(--transition), color var(--transition);
    }

    .topbar {
      position: sticky;
      top: 0;
      z-index: 20;
      background: var(--surface);
      border-bottom: 1px solid var(--border);
      padding: 14px 24px 12px;
      box-shadow: var(--shadow);
    }

    .header-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      margin-bottom: 12px;
    }

    .title-group h1 {
      margin: 0;
      font-size: 18px;
      font-weight: 700;
      letter-spacing: -0.01em;
    }

    .title-group p {
      margin: 2px 0 0;
      font-size: 12px;
      color: var(--ink-muted);
    }

    .theme-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--ink);
      border-radius: 8px;
      padding: 7px 12px;
      font-size: 12.5px;
      font-weight: 600;
      cursor: pointer;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      transition: border-color var(--transition), background var(--transition);
    }
    .theme-btn:hover { border-color: var(--accent); }

    .stats-bar {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
      gap: 8px;
      margin-bottom: 12px;
    }

    .stat-card {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 8px 12px;
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .stat-card.clickable { cursor: pointer; }
    .stat-card.clickable:hover { border-color: var(--accent); }
    .stat-card.active-qa { border-color: var(--accent); background: var(--accent-soft); }

    .stat-label {
      font-size: 11px;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      color: var(--ink-muted);
      font-weight: 600;
    }

    .stat-value {
      font-size: 18px;
      font-weight: 700;
      font-family: var(--font-mono);
    }
    .stat-sub {
      font-size: 11px;
      color: var(--ink-muted);
    }
    .stat-warn { color: var(--warn); }
    .stat-danger { color: var(--danger); }
    .stat-ok { color: var(--ok); }

    .controls-row {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
    }

    .tabs {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
    }

    .tab-btn {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--ink-muted);
      padding: 7px 13px;
      border-radius: 8px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
      transition: all var(--transition);
    }
    .tab-btn:hover { color: var(--ink); border-color: var(--accent); }
    .tab-btn.active {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--accent);
    }

    .search-wrap {
      position: relative;
      flex: 1 1 260px;
      max-width: 420px;
    }

    .search-input {
      width: 100%;
      padding: 8px 34px 8px 12px;
      border-radius: 8px;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--ink);
      font-size: 13px;
      outline: none;
    }
    .search-input:focus { border-color: var(--accent); }

    .search-clear {
      position: absolute;
      right: 8px;
      top: 50%;
      transform: translateY(-50%);
      border: none;
      background: transparent;
      color: var(--ink-muted);
      cursor: pointer;
      font-size: 15px;
      padding: 2px 5px;
      display: none;
    }
    .search-clear.visible { display: block; }

    .pills-row {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      margin-top: 10px;
      align-items: center;
    }

    .pill {
      appearance: none;
      border: 1px solid var(--border);
      background: var(--surface-2);
      color: var(--ink-muted);
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 11.5px;
      font-weight: 600;
      cursor: pointer;
      transition: all var(--transition);
    }
    .pill:hover { color: var(--ink); border-color: var(--accent); }
    .pill.active {
      background: var(--accent-soft);
      color: var(--accent);
      border-color: var(--accent);
    }
    .pill.qa-pill.active {
      background: var(--warn-soft);
      color: var(--warn);
      border-color: var(--warn);
    }

    .pill-divider {
      width: 1px;
      height: 18px;
      background: var(--border);
      margin: 0 4px;
    }

    main {
      padding: 20px 24px 48px;
    }

    .tab-panel { display: none; }
    .tab-panel.active { display: block; }

    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(238px, 1fr));
      gap: 14px;
    }

    .showcase-grid {
      grid-template-columns: repeat(auto-fill, minmax(290px, 1fr));
    }

    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      display: flex;
      flex-direction: column;
      transition: border-color var(--transition), transform var(--transition);
    }
    .card:hover { border-color: var(--accent); }
    .card.is-hidden { display: none; }

    .preview-box {
      height: 92px;
      background-color: var(--preview-bg);
      background-image:
        radial-gradient(var(--preview-grid) 1px, transparent 1px);
      background-size: 12px 12px;
      border-bottom: 1px solid var(--border);
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 8px;
      color: var(--ink);
    }

    .preview-box.has-vb svg {
      max-width: 110px;
      max-height: 76px;
      width: 100%;
      height: 100%;
      display: block;
    }

    .preview-box.no-vb svg {
      max-width: 110px;
      max-height: 76px;
      width: auto;
      height: auto;
      display: block;
    }

    .compare-grid {
      display: grid;
      grid-template-columns: 1fr 1fr;
      border-bottom: 1px solid var(--border);
    }

    .compare-pane {
      display: flex;
      flex-direction: column;
    }
    .compare-pane + .compare-pane {
      border-left: 1px solid var(--border);
    }
    .compare-pane .preview-box {
      border-bottom: none;
      height: 86px;
    }
    .compare-label {
      font-size: 10.5px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.04em;
      text-align: center;
      padding: 4px 6px;
      background: var(--surface-2);
      color: var(--ink-muted);
      border-bottom: 1px solid var(--border);
    }

    .card-body {
      padding: 10px 12px 12px;
      display: flex;
      flex-direction: column;
      gap: 6px;
      flex: 1;
    }

    .card-top {
      display: flex;
      align-items: flex-start;
      justify-content: space-between;
      gap: 6px;
    }

    .name-path {
      font-family: var(--font-mono);
      font-size: 11.5px;
      font-weight: 600;
      color: var(--accent);
      word-break: break-word;
    }

    .showcase-title {
      font-size: 13px;
      font-weight: 700;
      color: var(--ink);
    }

    .label {
      font-size: 12px;
      color: var(--ink);
      display: -webkit-box;
      -webkit-line-clamp: 2;
      -webkit-box-orient: vertical;
      overflow: hidden;
      min-height: 18px;
    }

    .badge-row {
      display: flex;
      gap: 4px;
      flex-shrink: 0;
    }

    .badge {
      font-size: 10px;
      font-weight: 700;
      padding: 2px 6px;
      border-radius: 999px;
      white-space: nowrap;
    }
    .badge-warn { background: var(--warn-soft); color: var(--warn); }
    .badge-danger { background: var(--danger-soft); color: var(--danger); }
    .badge-accent { background: var(--accent-soft); color: var(--accent); }
    .badge-muted { background: var(--surface-2); color: var(--ink-muted); border: 1px solid var(--border); }

    .meta-grid {
      margin-top: auto;
      padding-top: 6px;
      border-top: 1px dashed var(--border);
      display: flex;
      flex-wrap: wrap;
      gap: 5px 8px;
      align-items: center;
      font-size: 11px;
      color: var(--ink-muted);
    }

    .pill-cat {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 5px;
      padding: 1px 6px;
      font-size: 10.5px;
      font-weight: 600;
      color: var(--ink);
      max-width: 100%;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }

    .meta-item {
      font-family: var(--font-mono);
      font-size: 10.5px;
    }

    .vb-text code {
      font-family: var(--font-mono);
      font-size: 10.5px;
      color: var(--ink);
    }

    .empty-state {
      text-align: center;
      padding: 48px 16px;
      color: var(--ink-muted);
      border: 1px dashed var(--border);
      border-radius: var(--radius);
      display: none;
    }
    .empty-state.visible { display: block; }
  </style>
</head>
<body>
  <header class="topbar">
    <div class="header-row">
      <div class="title-group">
        <h1>Power-Systems Visual QA Icon &amp; Standards Gallery</h1>
        <p>Generated ${escapeHtml(generatedAt)} &middot; PSCAD Master Lib (${pscad.stats.total}) + PSS/E Std Lib (${psse.stats.total}) + IEEE Std 315 / IEC 60617 (${SHOWCASE_SPECS.length})</p>
      </div>
      <button id="themeToggle" class="theme-btn" type="button" aria-label="Toggle Light/Dark Theme">
        <span id="themeIcon">&#9788;</span>
        <span id="themeLabel">Light Theme</span>
      </button>
    </div>

    <div class="stats-bar">
      <div class="stat-card">
        <span class="stat-label">Total Icons (Active Tab)</span>
        <span class="stat-value" id="statTotal">${pscad.stats.total}</span>
        <span class="stat-sub">Combined libs: ${totalLibraryIcons}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Visible (Filtered)</span>
        <span class="stat-value" id="statVisible">${pscad.stats.total}</span>
        <span class="stat-sub" id="statFilterDesc">No filter active</span>
      </div>
      <div class="stat-card clickable" id="statZeroCard" title="Click to filter zero-port icons in active library">
        <span class="stat-label">Zero-Port Count</span>
        <span class="stat-value ${pscad.stats.zeroPorts > 0 ? "stat-warn" : "stat-ok"}" id="statZero">${pscad.stats.zeroPorts}</span>
        <span class="stat-sub">Combined libs: ${totalZeroPorts}</span>
      </div>
      <div class="stat-card clickable" id="statClippedCard" title="Click to filter icons with ports outside viewBox">
        <span class="stat-label">Clipped-Port Checks</span>
        <span class="stat-value ${pscad.stats.clippedPorts > 0 ? "stat-danger" : "stat-ok"}" id="statClipped">${pscad.stats.clippedPorts}</span>
        <span class="stat-sub">Combined libs: ${totalClippedPorts}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Categories</span>
        <span class="stat-value" id="statCats">${pscad.stats.categories.length}</span>
        <span class="stat-sub" id="statTabName">PSCAD Master Lib</span>
      </div>
    </div>

    <div class="controls-row">
      <nav class="tabs" role="tablist">
        <button class="tab-btn active" type="button" data-tab="pscad">PSCAD Master Lib (${pscad.stats.total})</button>
        <button class="tab-btn" type="button" data-tab="psse">PSS/E Std Lib (${psse.stats.total})</button>
        <button class="tab-btn" type="button" data-tab="standards">IEEE 315 vs IEC 60617 Showcase (${SHOWCASE_SPECS.length})</button>
      </nav>

      <div class="search-wrap">
        <input id="searchInput" class="search-input" type="search" placeholder="Search namePath, label, category..." autocomplete="off" />
        <button id="searchClear" class="search-clear" type="button" title="Clear search">&times;</button>
      </div>
    </div>

    <div class="pills-row" id="pillsRow"></div>
  </header>

  <main>
    <section id="panel-pscad" class="tab-panel active">
      <div class="grid">${pscadCardsHtml}</div>
      <div class="empty-state" id="empty-pscad">No PSCAD icons match the current filters.</div>
    </section>

    <section id="panel-psse" class="tab-panel">
      <div class="grid">${psseCardsHtml}</div>
      <div class="empty-state" id="empty-psse">No PSS/E icons match the current filters.</div>
    </section>

    <section id="panel-standards" class="tab-panel">
      <div class="grid showcase-grid">${showcaseCardsHtml}</div>
      <div class="empty-state" id="empty-standards">No standard comparison symbols match the current filters.</div>
    </section>
  </main>

  <script>
    (function () {
      const META = ${metaJson};
      const htmlEl = document.documentElement;
      const themeToggle = document.getElementById("themeToggle");
      const themeIcon = document.getElementById("themeIcon");
      const themeLabel = document.getElementById("themeLabel");
      const searchInput = document.getElementById("searchInput");
      const searchClear = document.getElementById("searchClear");
      const pillsRow = document.getElementById("pillsRow");
      const statTotal = document.getElementById("statTotal");
      const statVisible = document.getElementById("statVisible");
      const statFilterDesc = document.getElementById("statFilterDesc");
      const statZero = document.getElementById("statZero");
      const statClipped = document.getElementById("statClipped");
      const statCats = document.getElementById("statCats");
      const statTabName = document.getElementById("statTabName");
      const statZeroCard = document.getElementById("statZeroCard");
      const statClippedCard = document.getElementById("statClippedCard");

      let activeTab = "pscad";
      let activeCategory = "ALL";
      let activeQa = "ALL"; // ALL | ZERO | CLIPPED | DISTINCT | SHARED

      function applyTheme(theme) {
        htmlEl.setAttribute("data-theme", theme);
        if (theme === "dark") {
          themeIcon.innerHTML = "&#9788;";
          themeLabel.textContent = "Light Theme";
        } else {
          themeIcon.innerHTML = "&#9790;";
          themeLabel.textContent = "Dark Theme";
        }
        try { localStorage.setItem("ms-power-gallery-theme", theme); } catch (_) {}
      }

      try {
        const saved = localStorage.getItem("ms-power-gallery-theme");
        if (saved === "light" || saved === "dark") applyTheme(saved);
      } catch (_) {}

      themeToggle.addEventListener("click", () => {
        const next = htmlEl.getAttribute("data-theme") === "dark" ? "light" : "dark";
        applyTheme(next);
      });

      function renderPills() {
        const cats = META[activeTab].categories;
        const parts = [];
        parts.push('<button type="button" class="pill ' + (activeCategory === "ALL" ? "active" : "") + '" data-cat="ALL">All Categories</button>');
        for (const cat of cats) {
          const safe = cat.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;");
          parts.push('<button type="button" class="pill ' + (activeCategory === cat ? "active" : "") + '" data-cat="' + safe + '">' + safe + '</button>');
        }
        parts.push('<span class="pill-divider"></span>');
        if (activeTab === "standards") {
          parts.push('<button type="button" class="pill qa-pill ' + (activeQa === "ALL" ? "active" : "") + '" data-qa="ALL">All Standards</button>');
          parts.push('<button type="button" class="pill qa-pill ' + (activeQa === "DISTINCT" ? "active" : "") + '" data-qa="DISTINCT">Standard-Distinct (' + META.standards.distinct + ')</button>');
          parts.push('<button type="button" class="pill qa-pill ' + (activeQa === "SHARED" ? "active" : "") + '" data-qa="SHARED">Shared / ANSI</button>');
        } else {
          parts.push('<button type="button" class="pill qa-pill ' + (activeQa === "ALL" ? "active" : "") + '" data-qa="ALL">All QA</button>');
          parts.push('<button type="button" class="pill qa-pill ' + (activeQa === "ZERO" ? "active" : "") + '" data-qa="ZERO">0-Port (' + META[activeTab].zeroPorts + ')</button>');
          parts.push('<button type="button" class="pill qa-pill ' + (activeQa === "CLIPPED" ? "active" : "") + '" data-qa="CLIPPED">Clipped Ports (' + META[activeTab].clippedPorts + ')</button>');
        }
        pillsRow.innerHTML = parts.join("");
      }

      function updateStats(visibleCount) {
        const info = META[activeTab];
        statTotal.textContent = String(info.total);
        statVisible.textContent = String(visibleCount);
        statCats.textContent = String(info.categories.length);
        statTabName.textContent =
          activeTab === "pscad" ? "PSCAD Master Lib" :
          activeTab === "psse" ? "PSS/E Std Lib" : "IEEE 315 vs IEC 60617";

        if (activeTab === "standards") {
          statZero.textContent = "—";
          statZero.className = "stat-value";
          statClipped.textContent = "—";
          statClipped.className = "stat-value";
        } else {
          statZero.textContent = String(info.zeroPorts);
          statZero.className = "stat-value " + (info.zeroPorts > 0 ? "stat-warn" : "stat-ok");
          statClipped.textContent = String(info.clippedPorts);
          statClipped.className = "stat-value " + (info.clippedPorts > 0 ? "stat-danger" : "stat-ok");
        }

        statZeroCard.classList.toggle("active-qa", activeQa === "ZERO");
        statClippedCard.classList.toggle("active-qa", activeQa === "CLIPPED");

        const activeFilters = [];
        if (activeCategory !== "ALL") activeFilters.push(activeCategory);
        if (activeQa !== "ALL") activeFilters.push(activeQa.toLowerCase());
        if (searchInput.value.trim()) activeFilters.push('"' + searchInput.value.trim() + '"');
        statFilterDesc.textContent = activeFilters.length ? activeFilters.join(" · ") : "No filter active";
      }

      function applyFilters() {
        const panel = document.getElementById("panel-" + activeTab);
        const cards = panel.querySelectorAll(".card");
        const query = searchInput.value.trim().toLowerCase();
        searchClear.classList.toggle("visible", query.length > 0);

        let visibleCount = 0;
        for (const card of cards) {
          const cat = card.getAttribute("data-category") || "";
          const search = card.getAttribute("data-search") || "";
          let ok = true;
          if (activeCategory !== "ALL" && cat !== activeCategory) ok = false;
          if (ok && query && !search.includes(query)) ok = false;
          if (ok && activeQa === "ZERO" && card.getAttribute("data-zero-port") !== "1") ok = false;
          if (ok && activeQa === "CLIPPED" && card.getAttribute("data-clipped") !== "1") ok = false;
          if (ok && activeQa === "DISTINCT" && card.getAttribute("data-distinct") !== "1") ok = false;
          if (ok && activeQa === "SHARED" && card.getAttribute("data-distinct") !== "0") ok = false;

          card.classList.toggle("is-hidden", !ok);
          if (ok) visibleCount++;
        }

        const emptyEl = document.getElementById("empty-" + activeTab);
        emptyEl.classList.toggle("visible", visibleCount === 0);
        updateStats(visibleCount);
      }

      document.querySelectorAll(".tab-btn").forEach((btn) => {
        btn.addEventListener("click", () => {
          const nextTab = btn.getAttribute("data-tab");
          if (!nextTab || nextTab === activeTab) return;
          activeTab = nextTab;
          activeCategory = "ALL";
          activeQa = "ALL";
          document.querySelectorAll(".tab-btn").forEach((b) => b.classList.toggle("active", b === btn));
          document.querySelectorAll(".tab-panel").forEach((p) => p.classList.toggle("active", p.id === "panel-" + activeTab));
          renderPills();
          applyFilters();
        });
      });

      pillsRow.addEventListener("click", (e) => {
        const btn = e.target.closest("button");
        if (!btn) return;
        if (btn.hasAttribute("data-cat")) {
          activeCategory = btn.getAttribute("data-cat") || "ALL";
          renderPills();
          applyFilters();
        } else if (btn.hasAttribute("data-qa")) {
          activeQa = btn.getAttribute("data-qa") || "ALL";
          renderPills();
          applyFilters();
        }
      });

      statZeroCard.addEventListener("click", () => {
        if (activeTab === "standards") return;
        activeQa = activeQa === "ZERO" ? "ALL" : "ZERO";
        renderPills();
        applyFilters();
      });

      statClippedCard.addEventListener("click", () => {
        if (activeTab === "standards") return;
        activeQa = activeQa === "CLIPPED" ? "ALL" : "CLIPPED";
        renderPills();
        applyFilters();
      });

      searchInput.addEventListener("input", applyFilters);
      searchClear.addEventListener("click", () => {
        searchInput.value = "";
        applyFilters();
        searchInput.focus();
      });

      renderPills();
      applyFilters();
    })();
  </script>
</body>
</html>
`;
}

// ============================================================================
// MAIN
// ============================================================================

function main(): void {
  const { outPath, help } = parseCliArgs(process.argv.slice(2));
  if (help) {
    console.log(
      [
        "Usage: npx tsx scripts/tools/generate-power-icon-gallery.ts [options]",
        "",
        "Options:",
        `  --out=<path>   Output HTML path (default: ${DEFAULT_OUT})`,
        "  -h, --help     Show this help message",
      ].join("\n"),
    );
    return;
  }

  const pscadPath = path.resolve(REPO_ROOT, PSCAD_DIAGRAMS_REL);
  const pssePath = path.resolve(REPO_ROOT, PSSE_DIAGRAMS_REL);
  const resolvedOut = path.resolve(process.cwd(), outPath);

  const pscad = loadDiagramsFile(pscadPath);
  const psse = loadDiagramsFile(pssePath);

  const html = buildHtml({
    pscad,
    psse,
    generatedAt: new Date().toISOString(),
  });

  fs.mkdirSync(path.dirname(resolvedOut), { recursive: true });
  fs.writeFileSync(resolvedOut, html, "utf8");

  console.log(
    `Generated power icon QA gallery at ${resolvedOut}\n` +
      `  PSCAD Master Lib: ${pscad.stats.total} icons (${pscad.stats.zeroPorts} zero-port, ${pscad.stats.clippedPorts} clipped-port)\n` +
      `  PSS/E Std Lib:    ${psse.stats.total} icons (${psse.stats.zeroPorts} zero-port, ${psse.stats.clippedPorts} clipped-port)\n` +
      `  Standards pairs:  ${SHOWCASE_SPECS.length} IEEE 315 vs IEC 60617 entries`,
  );
}

main();
