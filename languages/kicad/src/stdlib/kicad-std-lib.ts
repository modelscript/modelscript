// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  globalLibraryRegistry,
  type LibrarySymbolStub,
  type LoadedLibraryPackage,
  type ModelscriptLibraryManifest,
} from "@modelscript/runtime";

export const KICAD_STD_LIB_NAME = "KiCad-Standard";
export const KICAD_STD_LIB_VERSION = "8.0.0";

export const KICAD_STD_LIB_PKG_JSON = {
  name: KICAD_STD_LIB_NAME,
  version: KICAD_STD_LIB_VERSION,
  license: "AGPL-3.0-or-later",
  modelscript: {
    category: "library",
    language: "kicad",
    description: "KiCad 8 Standard Symbol & Footprint Library (Device, Power, Connectors, SMD/THT Footprints)",
  },
} as {
  name: string;
  version: string;
  license: string;
  modelscript: ModelscriptLibraryManifest & { description?: string };
};

function iconSvg(body: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
}

const ICON_PASSIVE = iconSvg('<path d="M2 12h4l1.5-4 3 8 3-8 3 8 1.5-4H22"/>');
const ICON_CAP = iconSvg('<path d="M2 12h8M14 12h8M10 6v12M14 6v12"/>');
const ICON_INDUCTOR = iconSvg('<path d="M2 12h3a2.5 2.5 0 0 1 5 0 2.5 2.5 0 0 1 5 0 2.5 2.5 0 0 1 5 0h2"/>');
const ICON_SEMI = iconSvg('<path d="M3 12h6m6 0h6M9 7l6 5-6 5V7zm6 0v10"/>');
const ICON_IC = iconSvg(
  '<rect x="6" y="5" width="12" height="14" rx="1.5"/><path d="M3 9h3M3 12h3M3 15h3M18 9h3M18 12h3M18 15h3"/>',
);
const ICON_CONN = iconSvg(
  '<rect x="5" y="4" width="14" height="16" rx="1.5"/><circle cx="12" cy="8.5" r="1.3"/><circle cx="12" cy="12" r="1.3"/><circle cx="12" cy="15.5" r="1.3"/>',
);
const ICON_POWER = iconSvg('<path d="M12 4v10M6 14h12M8.5 17.5h7M10.5 21h3"/>');
const ICON_SMD = iconSvg(
  '<rect x="3" y="8" width="4" height="8" rx="0.8"/><rect x="17" y="8" width="4" height="8" rx="0.8"/><rect x="7" y="9" width="10" height="6" rx="0.5"/>',
);
const ICON_THT = iconSvg(
  '<rect x="5" y="6" width="14" height="12" rx="1"/><circle cx="8" cy="10" r="1"/><circle cx="8" cy="14" r="1"/><circle cx="16" cy="10" r="1"/><circle cx="16" cy="14" r="1"/>',
);

interface KiCadStdLibSpec {
  namePath: string;
  name: string;
  category: string;
  label: string;
  description: string;
  svg: string;
  kind?: string;
}

const KICAD_STD_LIB_SPECS: KiCadStdLibSpec[] = [
  // Passives
  {
    namePath: "Device:R",
    name: "R",
    category: "Passives",
    label: "Resistor",
    description: "Standard two-terminal resistor",
    svg: ICON_PASSIVE,
  },
  {
    namePath: "Device:C",
    name: "C",
    category: "Passives",
    label: "Capacitor",
    description: "Unpolarized capacitor",
    svg: ICON_CAP,
  },
  {
    namePath: "Device:C_Polarized",
    name: "C_Polarized",
    category: "Passives",
    label: "Polarized Capacitor",
    description: "Electrolytic or tantalum polarized capacitor",
    svg: ICON_CAP,
  },
  {
    namePath: "Device:L",
    name: "L",
    category: "Passives",
    label: "Inductor",
    description: "Two-terminal inductor",
    svg: ICON_INDUCTOR,
  },
  {
    namePath: "Device:R_Potentiometer",
    name: "R_Potentiometer",
    category: "Passives",
    label: "Potentiometer",
    description: "Three-terminal variable resistor",
    svg: ICON_PASSIVE,
  },
  // Semiconductors
  {
    namePath: "Device:D",
    name: "D",
    category: "Semiconductors",
    label: "Diode",
    description: "Standard switching or rectifier diode",
    svg: ICON_SEMI,
  },
  {
    namePath: "Device:LED",
    name: "LED",
    category: "Semiconductors",
    label: "LED",
    description: "Light-emitting diode",
    svg: ICON_SEMI,
  },
  {
    namePath: "Device:Q_NPN_BCE",
    name: "Q_NPN_BCE",
    category: "Semiconductors",
    label: "NPN BJT (BCE)",
    description: "NPN bipolar junction transistor",
    svg: ICON_SEMI,
  },
  {
    namePath: "Device:Q_NMOS_GDS",
    name: "Q_NMOS_GDS",
    category: "Semiconductors",
    label: "N-MOSFET (GDS)",
    description: "N-channel enhancement MOSFET",
    svg: ICON_SEMI,
  },
  // ICs & Amplifiers
  {
    namePath: "Amplifier_Operational:LM358",
    name: "LM358",
    category: "ICs & Amplifiers",
    label: "LM358 Dual Op-Amp",
    description: "Low-power dual operational amplifier",
    svg: ICON_IC,
  },
  {
    namePath: "Timer:NE555",
    name: "NE555",
    category: "ICs & Amplifiers",
    label: "NE555 Timer",
    description: "Precision astable/monostable timer IC",
    svg: ICON_IC,
  },
  {
    namePath: "Regulator_Linear:LM7805",
    name: "LM7805",
    category: "ICs & Amplifiers",
    label: "LM7805 +5V Regulator",
    description: "Positive 1A 5V fixed linear voltage regulator",
    svg: ICON_IC,
  },
  // Connectors
  {
    namePath: "Connector_Generic:Conn_01x02",
    name: "Conn_01x02",
    category: "Connectors",
    label: "2-Pin Header",
    description: "Generic single-row 2-pin connector",
    svg: ICON_CONN,
  },
  {
    namePath: "Connector_Generic:Conn_01x04",
    name: "Conn_01x04",
    category: "Connectors",
    label: "4-Pin Header",
    description: "Generic single-row 4-pin connector",
    svg: ICON_CONN,
  },
  // Power
  {
    namePath: "Power:GND",
    name: "GND",
    category: "Power",
    label: "GND Power Port",
    description: "Global ground reference power symbol",
    svg: ICON_POWER,
  },
  {
    namePath: "Power:+5V",
    name: "+5V",
    category: "Power",
    label: "+5V Power Rail",
    description: "Global +5V power rail symbol",
    svg: ICON_POWER,
  },
  {
    namePath: "Power:+3V3",
    name: "+3V3",
    category: "Power",
    label: "+3.3V Power Rail",
    description: "Global +3.3V power rail symbol",
    svg: ICON_POWER,
  },
  {
    namePath: "Power:+12V",
    name: "+12V",
    category: "Power",
    label: "+12V Power Rail",
    description: "Global +12V power rail symbol",
    svg: ICON_POWER,
  },
  // SMD Footprints
  {
    namePath: "Resistor_SMD:R_0603_1608Metric",
    name: "R_0603_1608Metric",
    category: "SMD Footprints",
    label: "0603 Resistor Footprint",
    description: "SMD 0603 (1608 Metric) resistor padstack",
    svg: ICON_SMD,
    kind: "footprint",
  },
  {
    namePath: "Capacitor_SMD:C_0603_1608Metric",
    name: "C_0603_1608Metric",
    category: "SMD Footprints",
    label: "0603 Capacitor Footprint",
    description: "SMD 0603 (1608 Metric) capacitor padstack",
    svg: ICON_SMD,
    kind: "footprint",
  },
  // THT Footprints
  {
    namePath: "Package_DIP:DIP-16_W7.62mm",
    name: "DIP-16_W7.62mm",
    category: "THT Footprints",
    label: "DIP-16 (300 mil)",
    description: "16-pin dual in-line through-hole package",
    svg: ICON_THT,
    kind: "footprint",
  },
  {
    namePath: "Package_DIP:DIP-28_W15.24mm",
    name: "DIP-28_W15.24mm",
    category: "THT Footprints",
    label: "DIP-28 (600 mil)",
    description: "28-pin wide dual in-line through-hole package",
    svg: ICON_THT,
    kind: "footprint",
  },
  {
    namePath: "Package_DIP:DIP-40_W15.24mm",
    name: "DIP-40_W15.24mm",
    category: "THT Footprints",
    label: "DIP-40 (600 mil)",
    description: "40-pin wide dual in-line through-hole package",
    svg: ICON_THT,
    kind: "footprint",
  },
  {
    namePath: "Package_TO_SOT_THT:TO-220-3_Vertical",
    name: "TO-220-3_Vertical",
    category: "THT Footprints",
    label: "TO-220-3 Vertical",
    description: "3-pin vertical TO-220 power regulator package",
    svg: ICON_THT,
    kind: "footprint",
  },
];

export const KICAD_STD_LIB_SYMBOLS: LibrarySymbolStub[] = KICAD_STD_LIB_SPECS.map((spec) => ({
  name: spec.name,
  kind: spec.kind ?? "symbol",
  namePath: spec.namePath,
  metadata: {
    category: spec.category,
    label: spec.label,
    description: spec.description,
    iconSvg: spec.svg,
  },
}));

/**
 * Registers the built-in zero-I/O KiCad 8 Standard Library bundle into
 * `globalLibraryRegistry` (idempotent, browser/WASM safe).
 */
export function registerBuiltInKiCadLibrarySync(): LoadedLibraryPackage {
  const existing = globalLibraryRegistry
    .getPackagesForLanguage("kicad")
    .find((p) => p.packageName === KICAD_STD_LIB_NAME);
  if (existing) return existing;
  return globalLibraryRegistry.registerLibraryBundle(KICAD_STD_LIB_PKG_JSON, {
    symbols: KICAD_STD_LIB_SYMBOLS,
    diagrams: [],
  });
}

/**
 * Ensures the built-in `KiCad-Standard` library is registered in `globalLibraryRegistry`.
 */
export function ensureBuiltInKiCadLibraryRegistered(): LoadedLibraryPackage {
  return registerBuiltInKiCadLibrarySync();
}
