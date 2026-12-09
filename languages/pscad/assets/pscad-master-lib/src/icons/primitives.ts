// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Cleanroom IEEE Std 315 / IEC 60617 / ANSI C37.2 SVG icon generator for `@modelscript/pscad-master-lib`.
 *
 * Every icon is authored from scratch on PSCAD's 18px schematic grid using `@modelscript/diagram/power-symbols`
 * vector primitives — zero vendor `<graphics>` or `<Gfx>` XML is copied or referenced.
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
  escapeSvgText,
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

export interface CleanroomPortSpec {
  name: string;
  kind: "electrical" | "signal";
  side: "left" | "right" | "top" | "bottom";
  dx: number;
  dy: number;
}

export interface CleanroomIconInput {
  name: string;
  label: string;
  category: string;
  domain: "electrical" | "control" | "meter" | "bus";
  group?: string | undefined;
  isModule?: boolean | undefined;
  width: number;
  height: number;
  ports: CleanroomPortSpec[];
  standard?: SymbolStandard | undefined;
}

export type PscadDomainKind = "electrical" | "control" | "meter" | "pe" | "protection" | "module";

export interface PscadIconRecipe {
  domain: PscadDomainKind;
  minWidth?: number | undefined;
  minHeight?: number | undefined;
  render: (opts: PowerSymbolOptions, input: CleanroomIconInput) => string;
}

const DOMAIN_ACCENTS: Record<PscadDomainKind, string> = {
  electrical: "#0284c7",
  control: "#16a34a",
  meter: "#d97706",
  pe: "#7c3aed",
  protection: "#dc2626",
  module: "#475569",
};

function shortBadge(name: string): string {
  const clean = name.replace(/^master:/i, "").replace(/[_-]+/g, " ").trim();
  if (clean.length <= 7) return clean.toUpperCase();
  const parts = clean.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) {
    return parts
      .map((p) => p.slice(0, 3))
      .join("")
      .slice(0, 7)
      .toUpperCase();
  }
  return clean.slice(0, 7).toUpperCase();
}

function renderPortLeads(ports: CleanroomPortSpec[], electricalStroke: string): string {
  const lines: string[] = [];
  const seen = new Set<string>();
  for (const p of ports) {
    const key = `${p.dx},${p.dy},${p.kind}`;
    if (seen.has(key)) continue;
    seen.add(key);

    const r = p.kind === "electrical" ? 2.5 : 2;
    const fill = p.kind === "electrical" ? electricalStroke : DOMAIN_ACCENTS.control;
    const lx = p.dx;
    const ly = p.dy;
    if (lx !== 0 || ly !== 0) {
      let ix = Math.round(lx * 0.55);
      let iy = Math.round(ly * 0.55);
      if (Math.hypot(lx, ly) > 42) {
        if (p.side === "left" || p.side === "right") {
          ix = lx - Math.sign(lx) * 16;
          iy = ly;
        } else {
          ix = lx;
          iy = ly - Math.sign(ly) * 16;
        }
      }
      lines.push(`<line x1="${ix}" y1="${iy}" x2="${lx}" y2="${ly}" stroke="${fill}" stroke-width="1.5"/>`);
    }
    lines.push(`<circle cx="${lx}" cy="${ly}" r="${r}" fill="${fill}"/>`);
  }
  return lines.join("");
}

function wrapSvg(
  body: string,
  minWidth: number,
  minHeight: number,
  ports: CleanroomPortSpec[],
  electricalStroke: string,
): string {
  const maxAbsPortDx = ports.reduce((max, p) => Math.max(max, Math.abs(p.dx)), 0);
  const maxAbsPortDy = ports.reduce((max, p) => Math.max(max, Math.abs(p.dy)), 0);
  const minHalfW = Math.max(24, Math.ceil(minWidth / 2));
  const minHalfH = Math.max(18, Math.ceil(minHeight / 2));
  const hw = Math.max(minHalfW, maxAbsPortDx + 6);
  const hh = Math.max(minHalfH, maxAbsPortDy + 6);
  const vw = hw * 2;
  const vh = hh * 2;
  const leads = renderPortLeads(ports, electricalStroke);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${-hw} ${-hh} ${vw} ${vh}" width="${vw}" height="${vh}">${leads}${body}</svg>`;
}

// ============================================================================
// RECIPE BUILDER HELPERS
// ============================================================================

const recipe = (
  domain: PscadDomainKind,
  render: (opts: PowerSymbolOptions, input: CleanroomIconInput) => string,
  minWidth?: number,
  minHeight?: number,
): PscadIconRecipe => ({ domain, minWidth, minHeight, render });

const mod = (badge: string): PscadIconRecipe =>
  recipe("module", (o) => moduleFolderGlyph(o, badge), 64, 48);

const ctrl = (title: string, sub = "", curve = "", w = 40, h = 24): PscadIconRecipe =>
  recipe("control", (o) => controlBlockGlyph(o, title, sub, curve, w, h), 58, 42);

const peCtrl = (title: string, sub = "", curve = ""): PscadIconRecipe =>
  recipe("pe", (o) => controlBlockGlyph(o, title, sub, curve), 58, 42);

const mtrCtrl = (title: string, sub = "", curve = ""): PscadIconRecipe =>
  recipe("meter", (o) => controlBlockGlyph(o, title, sub, curve), 58, 42);

const protCtrl = (title: string, sub = "", curve = ""): PscadIconRecipe =>
  recipe("protection", (o) => controlBlockGlyph(o, title, sub, curve), 58, 42);

const elecCtrl = (title: string, sub = "", curve = ""): PscadIconRecipe =>
  recipe("electrical", (o) => controlBlockGlyph(o, title, sub, curve), 58, 42);

const towerCfg = (tag: string): PscadIconRecipe =>
  recipe(
    "electrical",
    (o) =>
      tlineTowerGlyph(o, true) +
      `<text x="0" y="-11" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.2" font-weight="700" fill="${o.palette.accent}">${escapeSvgText(tag)}</text>`,
    64,
    48,
  );

const cableCfg = (tag: string): PscadIconRecipe =>
  recipe(
    "electrical",
    (o) =>
      cableCrossSectionGlyph(o, true) +
      `<text x="0" y="-12" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.2" font-weight="700" fill="${o.palette.accent}">${escapeSvgText(tag)}</text>`,
    60,
    48,
  );

const SPECTRUM_BARS =
  `<line x1="-13" y1="9" x2="-13" y2="0" stroke="currentColor" stroke-width="1.6" opacity="0.65"/>` +
  `<line x1="-7" y1="9" x2="-7" y2="3" stroke="currentColor" stroke-width="1.6" opacity="0.65"/>` +
  `<line x1="-1" y1="9" x2="-1" y2="2" stroke="currentColor" stroke-width="1.6" opacity="0.65"/>` +
  `<line x1="5" y1="9" x2="5" y2="5" stroke="currentColor" stroke-width="1.6" opacity="0.65"/>` +
  `<line x1="11" y1="9" x2="11" y2="6" stroke="currentColor" stroke-width="1.6" opacity="0.65"/>`;

const RAMP_UP_CURVE = `<path d="M -14 8 L -6 8 L 8 -7 L 14 -7" fill="none" stroke="currentColor" stroke-width="1.1" opacity="0.55"/>`;
const RAMP_DN_CURVE = `<path d="M -14 -7 L -6 -7 L 8 8 L 14 8" fill="none" stroke="currentColor" stroke-width="1.1" opacity="0.55"/>`;
const SINE_CURVE = `<path d="M -14 5 Q -7 -5 0 5 T 14 5" fill="none" stroke="currentColor" stroke-width="1.1" opacity="0.55"/>`;
const PULSE_CURVE = `<path d="M -14 8 H -6 V -6 H 4 V 8 H 14" fill="none" stroke="currentColor" stroke-width="1.1" opacity="0.55"/>`;

function twistGlyph(opts: PowerSymbolOptions): string {
  const st = opts.palette.stroke ?? "currentColor";
  const ac = opts.palette.accent;
  return (
    `<path d="M -18 -7 L -6 -7 L 6 7 L 18 7" fill="none" stroke="${st}" stroke-width="1.7"/>` +
    `<path d="M -18 0 L -6 0 L 6 -7 L 18 -7" fill="none" stroke="${ac}" stroke-width="1.7"/>` +
    `<path d="M -18 7 L -6 7 L 6 0 L 18 0" fill="none" stroke="${st}" stroke-width="1.7"/>`
  );
}

function threePhaseSourceBadge(opts: PowerSymbolOptions, tag = "3φ"): string {
  return (
    voltageSourceGlyph(opts, "ac") +
    `<text x="11" y="-10" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${opts.palette.accent}">${escapeSvgText(tag)}</text>`
  );
}

function harmonicAnalyzerGlyph(opts: PowerSymbolOptions): string {
  const st = opts.palette.stroke ?? "currentColor";
  const ac = opts.palette.accent;
  return (
    `<rect x="-19" y="-12" width="38" height="24" rx="2.5" fill="${ac}" fill-opacity="0.14" stroke="${st}" stroke-width="1.5"/>` +
    `<line x1="-13" y1="8" x2="-13" y2="-6" stroke="${ac}" stroke-width="2"/>` +
    `<line x1="-7" y1="8" x2="-7" y2="-1" stroke="${ac}" stroke-width="2"/>` +
    `<line x1="-1" y1="8" x2="-1" y2="-3" stroke="${ac}" stroke-width="2"/>` +
    `<line x1="5" y1="8" x2="5" y2="2" stroke="${ac}" stroke-width="2"/>` +
    `<line x1="11" y1="8" x2="11" y2="4" stroke="${ac}" stroke-width="2"/>` +
    `<text x="4" y="-4" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${st}">HARM</text>`
  );
}

// ============================================================================
// EXPLICIT 100% CLEANROOM ICON MANIFEST (ALL 401 SYMBOLS + SEMICONDUCTORS)
// ============================================================================

export const PSCAD_ICON_MANIFEST: Record<string, PscadIconRecipe> = {
  // --- 1. Library Folders & Modules (21) ---
  station: mod("STATION"),
  main: mod("MAIN"),
  cosimulation: recipe("module", (o) => controlBlockGlyph(o, "CO-SIM", "FMI"), 64, 48),
  data_recorders_readers: mod("DATA"),
  imports_exports_labels: mod("IO/LBL"),
  protection: mod("PROT"),
  sequencer: mod("SEQ"),
  logical: mod("LOGIC"),
  csmf: mod("CSMF"),
  miscellaneous: mod("MISC"),
  hvdc_facts_pe: mod("HVDC"),
  machines: mod("MACH"),
  pi_sections: mod("PI-SEC"),
  cables: mod("CABLE"),
  tlines: mod("TLINE"),
  breakers_faults: mod("BRK"),
  transformers: mod("XFMR"),
  "i/o_devices": mod("I/O"),
  meters: mod("METER"),
  sources: mod("SRC"),
  passive: mod("RLC"),

  // --- 2. Sources & Renewables (16) ---
  source1: recipe("electrical", (o) => voltageSourceGlyph(o, "ac"), 56, 48),
  source_1: recipe("electrical", (o) => voltageSourceGlyph(o, "ac"), 56, 48),
  source3: recipe("electrical", (o) => threePhaseSourceBadge(o, "3φ"), 56, 48),
  source3r: recipe("electrical", (o) => threePhaseSourceBadge(o, "3φR"), 56, 48),
  source_3: recipe("electrical", (o) => threePhaseSourceBadge(o, "3φ"), 56, 48),
  source_vltg_dependent_voltage: recipe("electrical", (o) => dependentVoltageSourceGlyph(o), 56, 48),
  src_ccin_1: recipe("electrical", (o) => currentSourceGlyph(o, false), 56, 48),
  src_ccin_3: recipe(
    "electrical",
    (o) =>
      currentSourceGlyph(o, false) +
      `<text x="11" y="-10" text-anchor="middle" font-family="ui-monospace,monospace" font-size="6.5" font-weight="700" fill="${o.palette.accent}">3φ</text>`,
    56,
    48,
  ),
  cinj: recipe("electrical", (o) => currentSourceGlyph(o, false), 56, 48),
  src_current_dependent_current: recipe("electrical", (o) => currentSourceGlyph(o, true), 56, 48),
  src_voltage_dependent_current: recipe("electrical", (o) => currentSourceGlyph(o, true), 56, 48),
  battery: recipe("pe", (o) => batteryGlyph(o), 60, 44),
  photovoltaic_source: recipe("pe", (o) => pvSourceGlyph(o), 60, 48),
  mppt: recipe("pe", (o) => mpptGlyph(o), 60, 44),
  harmdiffmag: recipe("meter", (o) => harmonicAnalyzerGlyph(o), 60, 44),
  wind_source: recipe("electrical", (o) => windTurbineGlyph(o, "turbine"), 56, 48),

  // --- 3. Rotating Machines, Exciters, Governors, Turbines & Wind (29) ---
  sync_machine: recipe("electrical", (o) => syncMachineGlyph(o, "generic"), 60, 52),
  macdefn: recipe("electrical", (o) => syncMachineGlyph(o, "round"), 60, 52),
  ind_machine: recipe("electrical", (o) => inductionMachineGlyph(o, "im"), 60, 52),
  sqc100: recipe("electrical", (o) => inductionMachineGlyph(o, "im"), 60, 52),
  spim_uw: recipe("electrical", (o) => inductionMachineGlyph(o, "im"), 60, 52),
  wound_rotor: recipe("electrical", (o) => inductionMachineGlyph(o, "wrim"), 60, 52),
  pm_machine: recipe("electrical", (o) => inductionMachineGlyph(o, "pm"), 60, 52),
  dc_mac_2w: recipe("electrical", (o) => inductionMachineGlyph(o, "dc"), 60, 52),
  wind_turbine: recipe("electrical", (o) => windTurbineGlyph(o, "turbine"), 56, 48),
  wind_governor: recipe("control", (o) => pitchControlGlyph(o), 58, 44),
  th_tur: recipe("control", (o) => turbineGlyph(o, "steam"), 60, 44),
  hy_tur: recipe("control", (o) => turbineGlyph(o, "hydro"), 60, 44),
  ic_engine: recipe("control", (o) => turbineGlyph(o, "diesel"), 60, 44),
  th_gov: recipe("control", (o) => turbineGlyph(o, "lcfb"), 60, 44),
  hydro_gov: recipe("control", (o) => turbineGlyph(o, "hydro_pid"), 60, 44),
  hy_gov: recipe("control", (o) => turbineGlyph(o, "hydro_pid"), 60, 44),
  hgov90defn: recipe("control", (o) => turbineGlyph(o, "hydro_pid"), 60, 44),
  excac: recipe("control", (o) => exciterGlyph(o, "ac"), 60, 44),
  excac_2016: recipe("control", (o) => exciterGlyph(o, "ac"), 60, 44),
  excdc: recipe("control", (o) => exciterGlyph(o, "dc"), 60, 44),
  excdc_2016: recipe("control", (o) => exciterGlyph(o, "dc"), 60, 44),
  excst: recipe("control", (o) => exciterGlyph(o, "st"), 60, 44),
  excst_2016: recipe("control", (o) => exciterGlyph(o, "st"), 60, 44),
  exci35defn: recipe("control", (o) => exciterGlyph(o, "st"), 60, 44),
  exc_scrx: recipe("control", (o) => exciterGlyph(o, "scrx"), 60, 44),
  pss: recipe("control", (o) => pssGlyph(o, "single"), 60, 44),
  multimass: recipe("electrical", (o) => drivetrain2MassGlyph(o), 60, 44),
  multimass2: recipe("electrical", (o) => drivetrain2MassGlyph(o), 60, 44),
  multimassdefn: recipe("electrical", (o) => drivetrain2MassGlyph(o), 60, 44),

  // --- 4. Transformers (21) ---
  "xfmr-2w": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 2 }), 64, 52),
  "xfmr-3p2w": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 2, badge: "3φ" }), 64, 52),
  db_xfmr_3p2w: recipe("electrical", (o) => transformerGlyph({ ...o, windings: 2, badge: "DB" }), 64, 52),
  "xfmr-3w": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 3 }), 64, 52),
  "xfmr-3w2": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 3 }), 64, 52),
  "xfmr-3p3w": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 3, badge: "3φ" }), 64, 52),
  "xfmr-3p3w2": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 3, badge: "3φ" }), 64, 52),
  "xfmr-4w": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 4 }), 64, 52),
  "xfmr-3p4w": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 4, badge: "3φ" }), 64, 52),
  "xfmr-3p4w2": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 4, badge: "3φ" }), 64, 52),
  xfmr_nw: recipe("electrical", (o) => transformerGlyph({ ...o, windings: 4, badge: "NW" }), 64, 52),
  "umec-xfmr-2w": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 2, badge: "UMEC" }), 64, 52),
  "umec-xfmr-3w": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 3, badge: "UMEC" }), 64, 52),
  "umec-xfmr-3w2": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 3, badge: "UMEC" }), 64, 52),
  "umec-xfmr-4w": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 4, badge: "UMEC" }), 64, 52),
  "umec-xfmr-6w5l": recipe("electrical", (o) => transformerGlyph({ ...o, windings: 4, badge: "6W5L" }), 64, 52),
  xfmr_2w_auto: recipe("electrical", (o) => transformerGlyph({ ...o, windings: 2, auto: true }), 64, 52),
  xfmr_3p2w_auto: recipe("electrical", (o) => transformerGlyph({ ...o, windings: 2, auto: true, badge: "3φ" }), 64, 52),
  xfmr_3w_auto: recipe("electrical", (o) => transformerGlyph({ ...o, windings: 3, auto: true }), 64, 52),
  xfmr_3p3w_auto: recipe("electrical", (o) => transformerGlyph({ ...o, windings: 3, auto: true, badge: "3φ" }), 64, 52),
  ratio_changer_2w: recipe("electrical", (o) => transformerGlyph({ ...o, windings: 2, tapChanger: true }), 64, 52),

  // --- 5. Transmission Lines, Cables & PI Sections (38) ---
  tline: recipe("electrical", (o) => tlineTowerGlyph(o, false), 64, 48),
  tline_interface: recipe("electrical", (o) => tlineTowerGlyph(o, false), 64, 48),
  tline_interface_v2: recipe("electrical", (o) => tlineTowerGlyph(o, false), 64, 48),
  line_berg_options: towerCfg("BERG"),
  line_buswork_1: towerCfg("BW1"),
  line_buswork_3h: towerCfg("BW3H"),
  line_buswork_3v: towerCfg("BW3V"),
  line_constants_debug: towerCfg("DBG"),
  line_fredep_options: towerCfg("FDEP"),
  line_frephase_options: towerCfg("FPH"),
  line_ground: towerCfg("GND"),
  line_manualyz: towerCfg("YZ"),
  line_out_disp: towerCfg("OUT"),
  line_tower_1: towerCfg("1-COND"),
  line_tower_2_flat: towerCfg("2-FLT"),
  "line_tower_3-flat": towerCfg("3-FLT"),
  line_tower_3_concent: towerCfg("3-CON"),
  line_tower_3_delta: towerCfg("3-DLT"),
  line_tower_3_offset: towerCfg("3-OFF"),
  line_tower_3_vert: towerCfg("3-VRT"),
  line_tower_6_concent: towerCfg("6-CON"),
  line_tower_6_delta: towerCfg("6-DLT"),
  line_tower_6_flat: towerCfg("6-FLT"),
  line_tower_6_offset: towerCfg("6-OFF"),
  line_tower_6_vert: towerCfg("6-VRT"),
  line_tower_6_vert1: towerCfg("6-V1"),
  line_tower_12_vert: towerCfg("12-VRT"),
  line_tower_universal: towerCfg("UNIV"),
  cable: recipe("electrical", (o) => cableCrossSectionGlyph(o, false), 60, 48),
  cable1: cableCfg("CBL"),
  cable_interface: recipe("electrical", (o) => cableCrossSectionGlyph(o, false), 60, 48),
  cable_coax: cableCfg("COAX"),
  cable_coaxsimpl: cableCfg("COAX-S"),
  cable_pipetype: cableCfg("PIPE"),
  newpi: recipe("electrical", (o) => piSectionGlyph(o, false), 64, 48),
  "pi-section": recipe("electrical", (o) => piSectionGlyph(o, false), 64, 48),
  pi_section2: recipe("electrical", (o) => piSectionGlyph(o, false), 64, 48),
  pi_double_cct: recipe("electrical", (o) => piSectionGlyph(o, true), 64, 48),
  coupled_2lines: recipe("electrical", (o) => coupledLinesGlyph(o, 2), 60, 48),
  coupled_3lines: recipe("electrical", (o) => coupledLinesGlyph(o, 3), 60, 48),

  // --- 6. Passive Elements, Loads & Wiring Primitives (35) ---
  ground: recipe("electrical", (o) => groundGlyph(o), 48, 36),
  resistor: recipe("electrical", (o) => resistorGlyph(o, false), 56, 36),
  inductor: recipe("electrical", (o) => inductorGlyph(o, false), 56, 36),
  sat_reac: recipe("electrical", (o) => inductorGlyph(o, true), 56, 40),
  hysteresis_reactor: recipe("electrical", (o) => hysteresisReactorGlyph(o), 56, 40),
  capacitor: recipe("electrical", (o) => capacitorGlyph(o, false), 56, 36),
  arrester: recipe("protection", (o) => arresterGlyph(o), 52, 44),
  spark_gap: recipe("protection", (o) => sparkGapGlyph(o), 56, 36),
  varrlc: recipe("electrical", (o) => rlcGlyph(o, "RLC", true), 60, 44),
  var_impedance: recipe("electrical", (o) => rlcGlyph(o, "Z(t)", true), 60, 44),
  rtcbranch: recipe("electrical", (o) => rlcGlyph(o, "RLC", false), 60, 44),
  puimpedancebranch: recipe("electrical", (o) => rlcGlyph(o, "Z pu", false), 60, 44),
  rrl: recipe("electrical", (o) => rlcGlyph(o, "RRL", false), 60, 44),
  fdne: recipe("electrical", (o) => rlcGlyph(o, "FDNE", false), 60, 44),
  cfilter: elecCtrl("C-FLT", "SHUNT"),
  filter: elecCtrl("FLT", "PASS"),
  "filter-band": elecCtrl("BPF", "BAND"),
  "filter-hp": elecCtrl("HPF", "HIGH"),
  fixed_load: recipe("electrical", (o) => loadGlyph(o, "zip"), 52, 44),
  fixed_load1: recipe("electrical", (o) => loadGlyph(o, "generic"), 52, 44),
  fload: recipe("electrical", (o) => loadGlyph(o, "zip"), 52, 44),
  dload: recipe("electrical", (o) => loadGlyph(o, "generic"), 52, 44),
  dload_3branch: recipe("electrical", (o) => loadGlyph(o, "generic"), 52, 44),
  yload: recipe("electrical", (o) => loadGlyph(o, "generic"), 52, 44),
  yload_3branch: recipe("electrical", (o) => loadGlyph(o, "generic"), 52, 44),
  resistive_load: recipe("electrical", (o) => resistorGlyph(o, false), 56, 36),
  capacitive_load: recipe("electrical", (o) => capacitorGlyph(o, false), 56, 36),
  reactive_load: recipe("electrical", (o) => inductorGlyph(o, false), 56, 36),
  short: recipe("electrical", (o) => shortJumperGlyph(o, "SHORT"), 56, 36),
  electrical_tap: recipe("electrical", (o) => tapPinGlyph(o, "tap"), 52, 36),
  pin: recipe("electrical", (o) => tapPinGlyph(o, "pin"), 52, 36),
  nodelabel: recipe("electrical", (o) => tapPinGlyph(o, "nodelabel"), 56, 36),
  breakout: recipe("electrical", (o) => busBarGlyph(o, "3φ/1φ"), 56, 44),
  breakout2: recipe("electrical", (o) => busBarGlyph(o, "BRK"), 56, 44),
  twist: recipe("electrical", (o) => twistGlyph(o), 56, 40),

  // --- 7. Breakers, Faults, Switches & Protection Relays (35) ---
  breaker1: recipe("protection", (o) => breakerGlyph(o, false), 60, 40),
  breaker3: recipe("protection", (o) => breakerGlyph(o, false), 60, 40),
  tbreak: recipe("protection", (o) => breakerGlyph(o, false), 60, 40),
  tbreakn: recipe("protection", (o) => breakerGlyph(o, false), 60, 40),
  statistical_breaker: recipe("protection", (o) => breakerGlyph(o, false), 60, 40),
  switch: recipe("protection", (o) => switchGlyph(o, false), 56, 36),
  fault_sw: recipe("protection", (o) => switchGlyph(o, false), 56, 36),
  jumper: recipe("electrical", (o) => shortJumperGlyph(o, "JMP"), 56, 36),
  jumper2: recipe("electrical", (o) => shortJumperGlyph(o, "JMP2"), 56, 36),
  jumper3: recipe("electrical", (o) => shortJumperGlyph(o, "JMP3"), 56, 36),
  tpflt: recipe("protection", (o) => faultGlyph(o), 52, 44),
  tfault: recipe("protection", (o) => faultGlyph(o), 52, 44),
  tfaultn: recipe("protection", (o) => faultGlyph(o), 52, 44),
  trv: recipe("protection", (o) => trvEnvelopeGlyph(o), 58, 44),
  ct_single: recipe("protection", (o) => ctGlyph(o, false), 60, 44),
  ct_double: recipe("protection", (o) => ctGlyph(o, true), 60, 44),
  currenttf: recipe("protection", (o) => ctGlyph(o, false), 60, 44),
  pt1: recipe("protection", (o) => ptVtGlyph(o), 60, 48),
  ccvt1: recipe("protection", (o) => ptVtGlyph(o), 60, 48),
  seq_filter: recipe("protection", (o) => seqFilterGlyph(o), 56, 44),
  apple21: recipe("protection", (o) => distanceRelayGlyph(o, false, "21A"), 58, 46),
  lens21: recipe("protection", (o) => distanceRelayGlyph(o, false, "21L"), 58, 46),
  mho_circle: recipe("protection", (o) => distanceRelayGlyph(o, false, "21"), 58, 46),
  trip_polygon: recipe("protection", (o) => distanceRelayGlyph(o, true, "21"), 58, 46),
  oos_lens68: recipe("protection", (o) => distanceRelayGlyph(o, false, "68L"), 58, 46),
  oos_mho68: recipe("protection", (o) => distanceRelayGlyph(o, false, "68"), 58, 46),
  oos_poly68: recipe("protection", (o) => distanceRelayGlyph(o, true, "68"), 58, 46),
  l2g_imp: recipe("protection", (o) => distanceRelayGlyph(o, false, "Zlg"), 58, 46),
  l2l_imp: recipe("protection", (o) => distanceRelayGlyph(o, false, "Zll"), 58, 46),
  itoc51: recipe("protection", (o) => ansiRelayGlyph(o, "51", "ITOC"), 58, 44),
  over_current: recipe("protection", (o) => ansiRelayGlyph(o, "50/51", "OC"), 58, 44),
  overcurrent: recipe("protection", (o) => ansiRelayGlyph(o, "50/51", "OC"), 58, 44),
  dscd87: recipe("protection", (o) => ansiRelayGlyph(o, "87", "DIFF", false), 58, 44),
  dir_neg32: recipe("protection", (o) => ansiRelayGlyph(o, "32Q", "DIR", false), 58, 44),
  block_avg: protCtrl("AVG", "PHASOR"),

  // --- 8. Power Electronics, HVDC & FACTS (32 + 4 explicit semiconductors) ---
  diode: recipe("pe", (o) => semiconductorGlyph(o, "diode"), 56, 44),
  thyristor: recipe("pe", (o) => semiconductorGlyph(o, "thyristor"), 56, 44),
  gto: recipe("pe", (o) => semiconductorGlyph(o, "gto"), 56, 44),
  igbt: recipe("pe", (o) => semiconductorGlyph(o, "igbt"), 56, 44),
  peswitch: recipe("pe", (o) => semiconductorGlyph(o, "peswitch"), 56, 44),
  vsc_pwm: recipe("pe", (o) => ibrGlyph(o, "regc"), 64, 48),
  fmu_ibr: recipe("pe", (o) => ibrGlyph(o, "gfm"), 60, 48),
  lcc_6pulse: recipe("pe", (o) => hvdc2tGlyph(o, false), 64, 48),
  mmc_thevenin: recipe("pe", (o) => hvdc2tGlyph(o, true), 64, 48),
  g6p200: recipe("pe", (o) => converterAcDcGlyph(o), 64, 48),
  g6p200_2: recipe("pe", (o) => converterAcDcGlyph(o), 64, 48),
  vg6p18: recipe("pe", (o) => hvdc2tGlyph(o, false), 64, 48),
  svm: peCtrl("SVM", "PWM", PULSE_CURVE),
  pwm_hcc: peCtrl("HCC", "PWM", PULSE_CURVE),
  svc: recipe("pe", (o) => svcGlyph(o), 64, 48),
  svcalloc1: recipe("pe", (o) => svcGlyph(o), 64, 48),
  tsc_control: recipe("pe", (o) => tcscGlyph(o), 64, 48),
  mmc_halfcell: recipe("pe", (o) => statcomGlyph(o), 60, 48),
  mmc_fullcell: recipe("pe", (o) => converterAcDcGlyph(o), 60, 48),
  mmc_firinghalfbridge: peCtrl("MMC-HB", "FIRE", PULSE_CURVE),
  mmc_firingfullbridge: peCtrl("MMC-FB", "FIRE", PULSE_CURVE),
  mmc_multidimcarriergen: peCtrl("CARR", "TRI", SINE_CURVE),
  mmc_multidimcomparator: peCtrl("CMP", "MMC"),
  sorter: peCtrl("SORT", "CAP"),
  appg1: peCtrl("APPG", "PULSE", PULSE_CURVE),
  caps: peCtrl("CAPS", "TSC"),
  fp_int: peCtrl("FP-INT", "GATE", PULSE_CURVE),
  mesgam: peCtrl("γ-MES", "GAMMA"),
  mingam: peCtrl("γ-MIN", "GAMMA"),
  polpi5: peCtrl("PI", "HVDC"),
  vdcl: peCtrl("VDCL", "HVDC", RAMP_UP_CURVE),
  vdvoci: peCtrl("VDVO-I", "INV"),
  vdvocr: peCtrl("VDVO-R", "RECT"),
  nodeloop: recipe("electrical", (o) => tapPinGlyph(o, "tap"), 52, 40),

  // --- 9. Buses, Meters, Probes, I/O & Flags (34) ---
  bus: recipe("electrical", (o) => busBarGlyph(o, "BUS"), 64, 44),
  voltmeter: recipe("meter", (o) => meterGlyph(o, "V"), 52, 44),
  voltmetergnd: recipe("meter", (o) => meterGlyph(o, "Vg"), 52, 44),
  ammeter: recipe("meter", (o) => meterGlyph(o, "A"), 52, 44),
  multimeter: recipe("meter", (o) => meterGlyph(o, "V·A"), 52, 44),
  power: recipe("meter", (o) => meterGlyph(o, "P,Q"), 52, 44),
  "rms-inst": recipe("meter", (o) => meterGlyph(o, "RMS"), 52, 44),
  rms3ph: recipe("meter", (o) => meterGlyph(o, "RMS"), 52, 44),
  "freq-meas": recipe("meter", (o) => meterGlyph(o, "Hz"), 52, 44),
  phasediff: recipe("meter", (o) => meterGlyph(o, "Δφ"), 52, 44),
  phasorimp: recipe("meter", (o) => meterGlyph(o, "Z∠"), 52, 44),
  pgb: recipe("meter", (o) => pgbScopeGlyph(o), 56, 42),
  var: recipe("meter", (o) => interactiveControlGlyph(o, "slider"), 56, 40),
  var_pot: recipe("meter", (o) => interactiveControlGlyph(o, "dial"), 52, 44),
  var_button: recipe("meter", (o) => interactiveControlGlyph(o, "button"), 56, 40),
  var_switch: recipe("meter", (o) => interactiveControlGlyph(o, "toggle"), 56, 40),
  var_plotstep: mtrCtrl("Δt", "PLOT"),
  mrun: mtrCtrl("MRUN", "BATCH"),
  mrun_extra: mtrCtrl("MRUN+", "REC"),
  optimum_run: mtrCtrl("OPT", "RUN"),
  pause: mtrCtrl("PAUSE", "SIM"),
  stop: mtrCtrl("STOP", "SIM"),
  vector_interlace: mtrCtrl("INTERL", "VEC"),
  fileread: mtrCtrl("FILE", "READ"),
  recorder2_0: recipe("meter", (o) => pgbScopeGlyph(o), 58, 44),
  num_run: mtrCtrl("#RUN", "ID"),
  rank_number: mtrCtrl("RANK", "IDX"),
  run_num: mtrCtrl("RUN#", "IDX"),
  datalabel: recipe("meter", (o) => signalFlagGlyph(o, "DATA", "right"), 56, 36),
  export: recipe("meter", (o) => signalFlagGlyph(o, "EXP", "right"), 56, 36),
  import: recipe("meter", (o) => signalFlagGlyph(o, "IMP", "left"), 56, 36),
  radiolink: recipe("meter", (o) => signalFlagGlyph(o, "TX/RX", "right"), 58, 36),
  xnode: recipe("electrical", (o) => tapPinGlyph(o, "xnode"), 48, 36),
  annotation: recipe("meter", (o) => annotationGlyph(o, "note"), 52, 40),
  annotation2: recipe("meter", (o) => annotationGlyph(o, "note"), 52, 40),
  arrow_a: recipe("control", (o) => annotationGlyph(o, "arrow"), 52, 36),
  arrow_c: recipe("control", (o) => annotationGlyph(o, "arrow"), 52, 36),
  arrow_s: recipe("control", (o) => annotationGlyph(o, "arrow"), 52, 36),

  // --- 10. Logical, Flip-Flops & Z-Domain (27) ---
  buffer: ctrl("BUF", "1"),
  inv: recipe("control", (o) => logicGateGlyph(o, "not"), 56, 42),
  logic: recipe("control", (o) => logicGateGlyph(o, "generic"), 56, 42),
  logic_mult: recipe("control", (o) => logicGateGlyph(o, "generic"), 56, 42),
  flip_flop: recipe("control", (o) => flipFlopGlyph(o, "sr"), 56, 44),
  flipflop: recipe("control", (o) => flipFlopGlyph(o, "sr"), 56, 44),
  ff_rs: recipe("control", (o) => flipFlopGlyph(o, "sr"), 56, 44),
  rsff: recipe("control", (o) => flipFlopGlyph(o, "sr"), 56, 44),
  latch: recipe("control", (o) => flipFlopGlyph(o, "sr"), 56, 44),
  ff_d: recipe("control", (o) => flipFlopGlyph(o, "d"), 56, 44),
  ff_jk: recipe("control", (o) => flipFlopGlyph(o, "jk"), 56, 44),
  ff_t: recipe("control", (o) => flipFlopGlyph(o, "edge"), 56, 44),
  mux1: recipe("control", (o) => muxGlyph(o, "MUX"), 56, 44),
  mux: recipe("control", (o) => muxGlyph(o, "MUX"), 56, 44),
  mux_array: recipe("control", (o) => muxGlyph(o, "MUX[]"), 56, 44),
  select: recipe("control", (o) => muxGlyph(o, "SEL"), 56, 44),
  shiftreg: recipe("control", (o) => shiftRegGlyph(o), 58, 42),
  sregis: recipe("control", (o) => shiftRegGlyph(o), 58, 42),
  bin_delay: ctrl("z⁻ᵏ", "BIN DLY"),
  pudot: ctrl("tON/OFF", "PULSE", PULSE_CURVE),
  zdelay: ctrl("z⁻¹", "Z-DLY"),
  zminusone: ctrl("z⁻¹", "UNIT"),
  zderivative: ctrl("1-z⁻¹", "Z-DIFF"),
  zdiffpole: ctrl("z-1", "z-p"),
  zintegral: ctrl("T/(z-1)", "Z-INT"),
  zleadlag: ctrl("H(z)", "LEADLAG"),
  zpi_ctlr: ctrl("PI(z)", "Z-PI"),
  zrealpole: ctrl("K/(z-p)", "Z-POLE"),
  ztrans_fcnz: ctrl("N(z)", "D(z)"),

  // --- 11. Sequencers (5) ---
  sequencer_breaker: recipe("protection", (o) => sequencerGlyph(o, "BRK", "SEQ"), 58, 44),
  sequencer_fault: recipe("protection", (o) => sequencerGlyph(o, "FLT", "SEQ"), 58, 44),
  sequencer_setvar: recipe("control", (o) => sequencerGlyph(o, "SET", "SEQ"), 58, 44),
  sequencer_start: recipe("control", (o) => sequencerGlyph(o, "START", "SEQ"), 58, 44),
  sequencer_wait: recipe("control", (o) => sequencerGlyph(o, "WAIT", "SEQ"), 58, 44),

  // --- 12. CSMF Control, Math, Transforms & Miscellaneous (95) ---
  realpole: ctrl("K/(1+sT)", "POLE"),
  leadlag: ctrl("1+sT1", "1+sT2"),
  diffpole: ctrl("sT", "1+sT"),
  integral: ctrl("1 / s", "INT"),
  derivative: ctrl("d/dt", "DERIV"),
  pi_ctlr: ctrl("PI", "Kp+Ki/s"),
  gain: ctrl("× K", "GAIN"),
  nl_tfun: ctrl("f(u)", "NL-TF"),
  "nl-gain": ctrl("NL ×K", "GAIN"),
  txferfnc: ctrl("PWL", "f(u)", RAMP_UP_CURVE),
  trans_fcn: ctrl("N(s)", "D(s)"),
  trans_filt: ctrl("H(s)", "FILTER"),
  fdtf: ctrl("H(jω)", "FDTF"),
  sumjct: ctrl("Σ", "SUM"),
  sum: ctrl("Σ", "SUM"),
  sum_array: ctrl("Σ[ ]", "ARRAY"),
  mult: ctrl("×", "MUL"),
  div: ctrl("÷", "DIV"),
  prod_array: ctrl("Π[ ]", "ARRAY"),
  dot_product: ctrl("a · b", "DOT"),
  abs: ctrl("|u|", "ABS"),
  sqrt: ctrl("√u", "SQRT"),
  square: ctrl("u²", "SQR"),
  x_power_y: ctrl("xʸ", "POW"),
  exp: ctrl("eˣ", "EXP"),
  log: ctrl("ln(x)", "LOG"),
  trig: ctrl("sin/cos", "TRIG", SINE_CURVE),
  sign: ctrl("sgn(u)", "SIGN"),
  mod: ctrl("mod", "MOD"),
  modulo: ctrl("u%m", "MOD"),
  cmplx: ctrl("a+jb", "CPLX"),
  complex: ctrl("a+jb", "CPLX"),
  conjugate: ctrl("z*", "CONJ"),
  polar_rec: ctrl("r∠θ⇄xy", "POLAR"),
  angle_resolver: ctrl("∠θ", "UNWRAP"),
  hardlimit: recipe("control", (o) => limiterGlyph(o, "hard"), 58, 42),
  limit: recipe("control", (o) => limiterGlyph(o, "hard"), 58, 42),
  ratelimit: recipe("control", (o) => limiterGlyph(o, "rate"), 58, 42),
  deadband: recipe("control", (o) => limiterGlyph(o, "deadband"), 58, 42),
  backlash: recipe("control", (o) => limiterGlyph(o, "backlash"), 58, 42),
  tdelay: ctrl("e^-sT", "DELAY"),
  delay: ctrl("e^-sT", "DELAY"),
  abcdq0: ctrl("abc⇄dq0", "PARK"),
  clarke: ctrl("abc⇄αβ", "CLARKE"),
  dq0: ctrl("abc⇄dq0", "DQ0"),
  xy_table: mtrCtrl("f(x)", "TABLE", RAMP_UP_CURVE),
  xyz_tf: mtrCtrl("f(x,y)", "3D-TF"),
  xy_transfer_function: mtrCtrl("f(x)", "XY-TF", RAMP_UP_CURVE),
  fft: ctrl("FFT", "HARM", SPECTRUM_BARS),
  dwt: ctrl("DWT", "WVL", SPECTRUM_BARS),
  thd: ctrl("THD%", "HARM", SPECTRUM_BARS),
  tvekt: ctrl("PLL", "θ, ω", SINE_CURVE),
  tvekta: ctrl("PLL-A", "θ, ω", SINE_CURVE),
  phdx: ctrl("Δφ", "PHDX"),
  vco: ctrl("VCO", "f(V)", SINE_CURVE),
  modulator: ctrl("MOD", "AM/FM", SINE_CURVE),
  signalgen: ctrl("SIG", "WAVE", SINE_CURVE),
  sig_gen: ctrl("SIG", "WAVE", SINE_CURVE),
  impulse: ctrl("δ(t)", "IMP", PULSE_CURVE),
  surge: recipe("protection", (o) => voltageSourceGlyph(o, "surge"), 56, 44),
  surge1: recipe("protection", (o) => voltageSourceGlyph(o, "surge"), 56, 44),
  upramp: ctrl("RAMP↑", "SLOPE", RAMP_UP_CURVE),
  downramp: ctrl("RAMP↓", "SLOPE", RAMP_DN_CURVE),
  compar: ctrl("u≥th", "COMP"),
  compare: ctrl("u₁?u₂", "COMP"),
  range: ctrl("[L, U]", "RANGE"),
  zerodetect: ctrl("u = 0", "ZERO"),
  detect_change: ctrl("Δu ≠ 0", "CHG"),
  edge: ctrl("↑/↓", "EDGE", PULSE_CURVE),
  monostable: ctrl("MONO", "PULSE", PULSE_CURVE),
  counter: ctrl("CNT", "N++"),
  timer: ctrl("TMR", "t"),
  timerdefn: ctrl("TMR", "t"),
  "time-enab": ctrl("t≥T", "ENAB"),
  "time-sig": ctrl("t", "TIME"),
  "delta-t": ctrl("Δt", "STEP"),
  sampler: ctrl("S/H", "SMPL"),
  sandhdefn: ctrl("S/H", "HOLD"),
  discretizer: ctrl("Q(u)", "STEP"),
  scale_changer: ctrl("mx+b", "SCALE"),
  current_scaler: ctrl("× k", "ISCALE"),
  sequential: ctrl("SEQ", "STEP", RAMP_UP_CURVE),
  maxmin: ctrl("MAX/MIN", "EXT"),
  maxmin_array: ctrl("MAX[ ]", "MIN[ ]"),
  random: ctrl("RND", "NOISE"),
  doblestate: ctrl("STATE", "FAULT"),
  fplogic: ctrl("FP", "LOGIC", PULSE_CURVE),
  voltlvl: ctrl("V-LVL", "ALPHA"),
  const: ctrl("K", "CONST"),
  constc: ctrl("a+jb", "CONST"),
  consti: ctrl("INT", "CONST"),
  constl: ctrl("BOOL", "CONST"),
  emtconst: ctrl("EMT", "CONST"),
  datamerge: ctrl("MERGE", "VEC"),
  datatap: ctrl("TAP", "VEC"),
  datatap2: ctrl("TAP", "SLICE"),
  dynamic_datatap: ctrl("DYN-TAP", "SLICE"),
  vector: ctrl("VEC", "ARRAY"),
  vector_merge: ctrl("VMERGE", "ARRAY"),
  force_dsdyn: ctrl("DSDYN", "ORDER"),
  force_dsout: ctrl("DSOUT", "ORDER"),
  unity: ctrl("1 : 1", "CAST"),
};

/**
 * Generates a cleanroom IEEE Std 315 / IEC 60617 SVG icon for any PSCAD Master Library definition.
 */
export function generateCleanroomSvgIcon(input: CleanroomIconInput): string {
  const n = input.name.toLowerCase().replace(/^master:/, "");
  const standard: SymbolStandard = input.standard ?? "ieee315";
  const manifestEntry = PSCAD_ICON_MANIFEST[n];

  if (manifestEntry) {
    const accent = DOMAIN_ACCENTS[manifestEntry.domain];
    const opts: PowerSymbolOptions = {
      standard,
      palette: { stroke: "currentColor", accent, fillOpacity: 0.14 },
    };
    const body = manifestEntry.render(opts, input);
    const minW = Math.max(manifestEntry.minWidth ?? 56, Math.min(120, input.width || 60));
    const minH = Math.max(manifestEntry.minHeight ?? 42, Math.min(120, input.height || 48));
    return wrapSvg(body, minW, minH, input.ports, DOMAIN_ACCENTS.electrical);
  }

  // Ad-hoc fallback only for custom/mined definitions outside the 401-component Master Library
  const fallbackDomain: PscadDomainKind = input.isModule
    ? "module"
    : input.domain === "electrical"
      ? "electrical"
      : input.domain === "meter"
        ? "meter"
        : "control";
  const accent = DOMAIN_ACCENTS[fallbackDomain];
  const opts: PowerSymbolOptions = {
    standard,
    palette: { stroke: "currentColor", accent, fillOpacity: 0.14 },
  };
  const body = input.isModule
    ? moduleFolderGlyph(opts, shortBadge(n))
    : input.domain === "bus"
      ? busBarGlyph(opts, shortBadge(n))
      : controlBlockGlyph(opts, shortBadge(n), (input.group ?? input.domain).split(",")[0]!.slice(0, 7).toUpperCase());
  return wrapSvg(
    body,
    Math.max(58, Math.min(120, input.width || 60)),
    Math.max(42, Math.min(120, input.height || 48)),
    input.ports,
    DOMAIN_ACCENTS.electrical,
  );
}
