// SPDX-License-Identifier: AGPL-3.0-or-later

import React from "react";
import { LANGUAGE_BADGE_DATA } from "./language-badge-data";

export type LanguageIconKey =
  | "modelica"
  | "modelscript"
  | "sysml2"
  | "ampl"
  | "ontology"
  | "spice"
  | "power"
  | "fluid"
  | "control"
  | "robotics"
  | "step"
  | "scad"
  | "usd"
  | "bio"
  | "code"
  | "data"
  | "markdown"
  | "default";

const LANGUAGE_TO_ICON_KEY: Record<string, LanguageIconKey> = {
  // Core & Systems Engineering
  modelica: "modelica",
  mo: "modelica",
  modelscript: "modelscript",
  msx: "modelscript",
  sysml2: "sysml2",
  sysml: "sysml2",
  kerml: "sysml2",
  magicdraw: "sysml2",
  ssp: "sysml2",
  reqif: "sysml2",
  oscal: "sysml2",
  automationml: "sysml2",
  ampl: "ampl",
  gams: "ampl",
  mps: "ampl",
  "cplex-lp": "ampl",
  owl2: "ontology",
  owl: "ontology",
  sparql: "ontology",
  ttl: "ontology",
  ofn: "ontology",
  fss: "ontology",
  sbol: "ontology",

  // Electronics & EDA
  spice: "spice",
  cir: "spice",
  sp: "spice",
  atopile: "spice",
  kicad: "spice",
  "verilog-a": "spice",
  ibis: "spice",
  touchstone: "spice",
  vhdl: "spice",
  verilog: "spice",
  edif: "spice",
  gdsii: "spice",
  cif: "spice",
  gerber: "spice",
  jedec: "spice",
  ihex: "spice",
  srec: "spice",

  // Power Grids, RF & Telecom
  pscad: "power",
  pscx: "power",
  pslx: "power",
  pswx: "power",
  psse: "power",
  raw: "power",
  dyr: "power",
  cgmes: "power",
  opendss: "power",
  powerfactory: "power",
  pslf: "power",
  ocpp: "power",
  openadr: "power",
  matpower: "power",
  comtrade: "power",
  scl: "power",
  atp: "power",
  dnp3: "power",
  oneliner: "power",
  sel: "power",
  c37118: "power",
  cyme: "power",
  gridlabd: "power",
  iec104: "power",
  plscadd: "power",
  powerworld: "power",
  pypsa: "power",
  rtds: "power",
  "ieee-cdf": "power",
  optical: "power",
  ran: "power",
  fiber: "power",
  nec2: "power",

  // Fluid, Process, Subsurface, Civil Water & Nuclear
  olga: "fluid",
  opi: "fluid",
  key: "fluid",
  genkey: "fluid",
  lps: "fluid",
  aspen: "fluid",
  eclipse: "fluid",
  las: "fluid",
  epanet: "fluid",
  inp: "fluid",
  swmm: "fluid",
  relap5: "fluid",
  energyplus: "fluid",
  "hec-ras": "fluid",
  tough: "fluid",
  modflow: "fluid",
  landgem: "fluid",
  "hec-hms": "fluid",
  waterml: "fluid",
  asm: "fluid",
  cfd: "fluid",
  trnsys: "fluid",
  doe2: "fluid",
  hec1: "fluid",
  hec2: "fluid",
  mcnp: "fluid",
  melcor: "fluid",
  scale: "fluid",
  sinda: "fluid",
  trasys: "fluid",
  endf6: "fluid",
  plot3d: "fluid",

  // Aerospace, Flight Dynamics, Controls & Heritage Sim
  simulink: "control",
  slx: "control",
  mdl: "control",
  easy5: "control",
  jsbsim: "control",
  rocets: "control",
  ccsds: "control",
  plcopen: "control",
  acsl: "control",
  csmp: "control",
  dynamo: "control",
  esl: "control",
  gpss: "control",
  simscript: "control",
  slam: "control",
  lustre: "control",
  esterel: "control",
  sdl: "control",
  datcom: "control",
  cea: "control",
  arinc429: "control",
  nmea0183: "control",
  rinex: "control",
  irig106: "control",

  // Multibody, Automotive, Robotics, Marine, Rail & Structural
  adams: "robotics",
  simpack: "robotics",
  gensys: "robotics",
  gtsuite: "robotics",
  sima: "robotics",
  urdf: "robotics",
  opendrive: "robotics",
  xodr: "robotics",
  openscenario: "robotics",
  autosar: "robotics",
  gtfs: "robotics",
  opensim: "robotics",
  febio: "robotics",
  lsdyna: "robotics",
  apdl: "robotics",
  fea: "robotics",

  // 3D CAD, Metrology & Mesh
  step: "step",
  stp: "step",
  p21: "step",
  qif: "step",
  iges: "step",
  dxf: "step",
  gcode: "step",
  apt: "step",
  stl: "step",
  obj: "step",
  "three-mf": "step",
  scad: "scad",
  usd: "usd",
  usda: "usd",
  usdc: "usd",

  // Chemistry, Systems/Synthetic Biology & Medical
  sbml: "bio",
  antimony: "bio",
  cantera: "bio",
  smiles: "bio",
  nmtran: "bio",
  mlxtran: "bio",
  nmodl: "bio",
  bngl: "bio",
  sedml: "bio",
  pdb: "bio",
  genbank: "bio",
  gproms: "bio",
  phreeqc: "bio",
  chemkin: "bio",
  molfile: "bio",
  gaussian: "bio",
  "dicom-rt": "bio",
  cellml: "bio",
  nifti: "bio",
  topas: "bio",
  igtl: "bio",
  "jcamp-dx": "bio",
  "iucr-cif": "bio",

  // Scientific Code & Telemetry/Data
  c: "code",
  fortran: "code",
  f90: "code",
  asn1: "code",
  csv: "data",
  netcdf: "data",
  "nasa-cdf": "data",
  grib: "data",
  bufr: "data",
  "usgs-dem": "data",
  hdf4: "data",
  segy: "data",
  fits: "data",
  markdown: "markdown",
  md: "markdown",
};

const EXT_OR_ALIAS_TO_LANGUAGE: Record<string, string> = {
  mo: "modelica",
  msl: "modelica",
  msx: "modelscript",
  sysml: "sysml2",
  kerml: "sysml2",
  opi: "olga",
  key: "olga",
  genkey: "olga",
  pscx: "pscad",
  pslx: "pscad",
  pswx: "pscad",
  raw: "psse",
  dyr: "psse",
  cir: "spice",
  sp: "spice",
  inp: "epanet",
  mod: "ampl",
  dat: "ampl",
  owl: "owl2",
  ttl: "owl2",
  ofn: "owl2",
  fss: "owl2",
  stp: "step",
  p21: "step",
  usda: "usd",
  usdc: "usd",
  slx: "simulink",
  mdl: "simulink",
  f90: "fortran",
  xodr: "opendrive",
  su2: "cfd",
  s1p: "touchstone",
  s2p: "touchstone",
  s3p: "touchstone",
  s4p: "touchstone",
  snp: "touchstone",
};

interface PaletteEntry {
  light: string;
  dark: string;
}

const ICON_PALETTE: Record<LanguageIconKey, PaletteEntry> = {
  modelica: { light: "#E11D48", dark: "#FB7185" },
  modelscript: { light: "#0891B2", dark: "#22D3EE" },
  sysml2: { light: "#6366F1", dark: "#818CF8" },
  ampl: { light: "#D97706", dark: "#FBBF24" },
  ontology: { light: "#9333EA", dark: "#C084FC" },
  spice: { light: "#16A34A", dark: "#4ADE80" },
  power: { light: "#D97706", dark: "#FBBF24" },
  fluid: { light: "#2563EB", dark: "#60A5FA" },
  control: { light: "#0D9488", dark: "#2DD4BF" },
  robotics: { light: "#E11D48", dark: "#FB7185" },
  step: { light: "#0284C7", dark: "#38BDF8" },
  scad: { light: "#CA8A04", dark: "#FACC15" },
  usd: { light: "#059669", dark: "#34D399" },
  bio: { light: "#059669", dark: "#34D399" },
  code: { light: "#2563EB", dark: "#60A5FA" },
  data: { light: "#059669", dark: "#34D399" },
  markdown: { light: "#64748B", dark: "#94A3B8" },
  default: { light: "#64748B", dark: "#94A3B8" },
};

/**
 * Resolves a language/domain icon key from an explicit language ID, a document URI/filename,
 * or a class/library name. Covers all 169 ModelScript languages via dedicated or domain-cluster icons.
 */
export function resolveLanguageIconKey(
  language?: string | null,
  uriOrFileName?: string | null,
  className?: string | null,
): LanguageIconKey {
  const tryLookup = (raw?: string | null): LanguageIconKey | undefined => {
    if (!raw) return undefined;
    const normalized = raw.trim().toLowerCase();
    if (!normalized) return undefined;
    const direct = LANGUAGE_TO_ICON_KEY[normalized];
    if (direct) return direct;
    const dot = normalized.lastIndexOf(".");
    if (dot !== -1) {
      const ext = normalized.slice(dot + 1);
      if (LANGUAGE_TO_ICON_KEY[ext]) return LANGUAGE_TO_ICON_KEY[ext];
    }
    return undefined;
  };

  const byLang = tryLookup(language);
  if (byLang) return byLang;

  const byUri = tryLookup(uriOrFileName);
  if (byUri) return byUri;

  if (className) {
    const clean = className
      .replace(/^__LIB__:/, "")
      .trim()
      .toLowerCase();
    const byClass = tryLookup(clean);
    if (byClass) return byClass;
    const root = clean.split(/[.:/]/)[0];
    if (root === "modelica" || root === "complex" || root === "modelicaservices") return "modelica";
    if (root && LANGUAGE_TO_ICON_KEY[root]) return LANGUAGE_TO_ICON_KEY[root];
  }

  return "default";
}

export interface LanguageBadgeInfo {
  key: LanguageIconKey;
  ext: string;
  light: string;
  dark: string;
}

/**
 * Resolves the uppercase file extension label and primary light/dark colors for a language,
 * document URI/filename, or class/library name.
 */
export function resolveLanguageBadge(
  language?: string | null,
  uriOrFileName?: string | null,
  className?: string | null,
): LanguageBadgeInfo {
  const key = resolveLanguageIconKey(language, uriOrFileName, className);

  const tryBadge = (raw?: string | null) => {
    if (!raw) return undefined;
    const normalized = raw.trim().toLowerCase();
    if (!normalized) return undefined;
    const directLang = LANGUAGE_BADGE_DATA[normalized] ? normalized : EXT_OR_ALIAS_TO_LANGUAGE[normalized];
    if (directLang && LANGUAGE_BADGE_DATA[directLang]) {
      return LANGUAGE_BADGE_DATA[directLang];
    }
    const dot = normalized.lastIndexOf(".");
    if (dot !== -1) {
      const ext = normalized.slice(dot + 1);
      const extLang = LANGUAGE_BADGE_DATA[ext] ? ext : EXT_OR_ALIAS_TO_LANGUAGE[ext];
      if (extLang && LANGUAGE_BADGE_DATA[extLang]) {
        return LANGUAGE_BADGE_DATA[extLang];
      }
    }
    return undefined;
  };

  const fromLang = tryBadge(language);
  if (fromLang) return { key, ...fromLang };

  const fromUri = tryBadge(uriOrFileName);
  if (fromUri) return { key, ...fromUri };

  if (className) {
    const clean = className
      .replace(/^__LIB__:/, "")
      .trim()
      .toLowerCase();
    const fromClass = tryBadge(clean);
    if (fromClass) return { key, ...fromClass };
    const root = clean.split(/[.:/]/)[0];
    if (root === "modelica" || root === "complex" || root === "modelicaservices") {
      return { key, ...LANGUAGE_BADGE_DATA.modelica! };
    }
    const fromRoot = tryBadge(root);
    if (fromRoot) return { key, ...fromRoot };
  }

  const palette = ICON_PALETTE[key];
  let fallbackExt = key === "markdown" ? "MD" : "FILE";
  if (uriOrFileName) {
    const cleanUri = uriOrFileName.trim();
    const dot = cleanUri.lastIndexOf(".");
    if (dot !== -1) {
      const candidate = cleanUri
        .slice(dot + 1)
        .replace(/[^a-z0-9]/gi, "")
        .toUpperCase();
      if (candidate.length >= 1 && candidate.length <= 5) {
        fallbackExt = candidate;
      }
    }
  }

  return {
    key,
    ext: fallbackExt,
    light: palette.light,
    dark: palette.dark,
  };
}

function fontSizeForExt(ext: string): number {
  const len = ext.length;
  if (len <= 1) return 7.5;
  if (len === 2) return 6.8;
  if (len === 3) return 5.4;
  if (len === 4) return 4.4;
  return 3.7;
}

export interface LanguageIconProps {
  /** Explicit language identifier (e.g. "modelica", "spice", "sysml2"). */
  language?: string | null | undefined;
  /** Document URI or filename used to infer language when `language` is omitted. */
  uri?: string | null | undefined;
  /** Class or library name used as a tertiary language hint. */
  className?: string | null | undefined;
  /**
   * Visual differentiation:
   * - `"library"`: filled rounded rectangle badge (for libraries / packages / root containers)
   * - `"component"`: outline rounded rectangle badge (for models / blocks / components)
   */
  variant: "library" | "component";
  /** Rendered icon size in pixels. @default 16 */
  size?: number | undefined;
  /** Whether dark mode palette should be used. @default true */
  darkMode?: boolean | undefined;
}

export const LanguageIcon = React.memo(function LanguageIcon({
  language,
  uri,
  className,
  variant,
  size = 16,
  darkMode = true,
}: LanguageIconProps): React.ReactElement {
  const badge = resolveLanguageBadge(language, uri, className);
  const accentColor = darkMode ? badge.dark : badge.light;
  const isLibrary = variant === "library";
  const fontSize = fontSizeForExt(badge.ext);

  return (
    <span
      data-language-icon={badge.key}
      data-icon-variant={variant}
      data-language-ext={badge.ext}
      style={{
        width: size,
        height: size,
        minWidth: size,
        minHeight: size,
        flexShrink: 0,
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
      }}
    >
      <svg
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 16 16"
        width={size}
        height={size}
        fill="none"
        aria-hidden="true"
      >
        {isLibrary ? (
          <>
            <rect x="0.75" y="2.25" width="14.5" height="11.5" rx="2.5" fill={badge.light} />
            <text
              x="8"
              y="8.2"
              textAnchor="middle"
              dominantBaseline="central"
              fontFamily="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
              fontWeight="700"
              fontSize={fontSize}
              fill="#ffffff"
            >
              {badge.ext}
            </text>
          </>
        ) : (
          <>
            <rect x="1" y="2.5" width="14" height="11" rx="2.5" fill="none" stroke={accentColor} strokeWidth="1.2" />
            <text
              x="8"
              y="8.2"
              textAnchor="middle"
              dominantBaseline="central"
              fontFamily="ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, 'Segoe UI', sans-serif"
              fontWeight="700"
              fontSize={fontSize}
              fill={accentColor}
            >
              {badge.ext}
            </text>
          </>
        )}
      </svg>
    </span>
  );
});
