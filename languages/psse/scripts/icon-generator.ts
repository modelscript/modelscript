// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  ansiRelayGlyph,
  distanceRelayGlyph,
  drivetrain2MassGlyph,
  exciterGlyph,
  hvdc2tGlyph,
  ibrGlyph,
  inductionMachineGlyph,
  inductorGlyph,
  limiterGlyph,
  loadGlyph,
  meterGlyph,
  pitchControlGlyph,
  placeGlyph,
  pssGlyph,
  resistorGlyph,
  statcomGlyph,
  svcGlyph,
  syncMachineGlyph,
  tcscGlyph,
  turbineGlyph,
  windTurbineGlyph,
  type PowerSymbolOptions,
  type SymbolStandard,
} from "@modelscript/diagram/power-symbols";
import type { DaeArchetypeId } from "../src/schema/index.js";
import type { PsseDyrCategory } from "../src/types.js";

export interface GeneratedPortSpec {
  name: string;
  kind: "electrical" | "signal" | "mechanical";
  side: "left" | "right" | "top" | "bottom";
  dx: number;
  dy: number;
}

export interface GeneratedIconDiagram {
  width: number;
  height: number;
  ports: GeneratedPortSpec[];
  svg: string;
}

interface PortSeed {
  name: string;
  kind: "electrical" | "signal" | "mechanical";
}

function escapeXml(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function distributePorts(
  leftNames: PortSeed[],
  rightNames: PortSeed[],
  width: number,
  height: number,
): GeneratedPortSpec[] {
  const ports: GeneratedPortSpec[] = [];
  const halfW = width / 2;

  const placeSide = (items: PortSeed[], side: "left" | "right") => {
    const n = items.length;
    if (n === 0) return;
    const dx = side === "left" ? -halfW : halfW;
    if (n === 1) {
      ports.push({ name: items[0]!.name, kind: items[0]!.kind, side, dx, dy: 0 });
      return;
    }
    const span = Math.max(16, height - 16);
    for (let i = 0; i < n; i++) {
      const dy = Math.round(-span / 2 + (span * i) / (n - 1));
      ports.push({ name: items[i]!.name, kind: items[i]!.kind, side, dx, dy });
    }
  };

  placeSide(leftNames, "left");
  placeSide(rightNames, "right");
  return ports;
}

function domainAccent(cat: PsseDyrCategory, sub?: string): string {
  if (sub?.startsWith("ibr_")) return "#10b981"; // emerald for IBR / renewables
  switch (cat) {
    case "generator":
      return "#2563eb"; // royal blue
    case "exciter":
      return "#7c3aed"; // violet
    case "governor":
      return "#d97706"; // amber
    case "stabilizer":
      return "#0891b2"; // cyan
    case "load":
      return "#dc2626"; // crimson
    case "facts":
      return "#0d9488"; // teal
    case "hvdc":
      return "#4f46e5"; // indigo
    case "relay":
      return "#e11d48"; // rose
    default:
      return "#64748b"; // slate
  }
}

function badgeLabel(modelName: string): string {
  return modelName.length > 9 ? modelName.slice(0, 9) : modelName;
}

/**
 * Emits a distinct, standards-accurate IEEE 315 / IEC 60617 / ANSI C37.2 vector glyph
 * centered at (0, 0) for each of the 52 canonical PSS/E DAE archetypes.
 */
function glyphBodyForArchetype(archetype: DaeArchetypeId, opts: PowerSymbolOptions): string {
  switch (archetype) {
    // === Generators & Rotating Machines (8) ===
    case "sync_classical_2o":
      return syncMachineGlyph(opts, "classical");
    case "sync_transient_3o":
      return syncMachineGlyph(opts, "transient");
    case "sync_subtrans_round_6o":
      return syncMachineGlyph(opts, "round");
    case "sync_subtrans_salient_5o":
      return syncMachineGlyph(opts, "salient");
    case "sync_gentpj_6o":
      return syncMachineGlyph(opts, "gentpj");
    case "induction_machine_4o":
      return inductionMachineGlyph(opts, "im");
    case "wind_ind_gen_4o":
      return windTurbineGlyph(opts, "ind");
    case "wind_type3_dfag":
      return windTurbineGlyph(opts, "dfag");

    // === Exciters, Limiters & Compensators (11) ===
    case "exc_sexs":
      return exciterGlyph(opts, "sexs");
    case "exc_scrx":
      return exciterGlyph(opts, "scrx");
    case "exc_ieee_dc":
      return exciterGlyph(opts, "dc");
    case "exc_ieee_ac":
      return exciterGlyph(opts, "ac");
    case "exc_ieee_st":
      return exciterGlyph(opts, "st");
    case "exc_st4b_pi":
      return exciterGlyph(opts, "st4b_pi");
    case "exc_pid":
      return exciterGlyph(opts, "pid");
    case "lim_oel":
      return limiterGlyph(opts, "oel");
    case "lim_uel":
      return limiterGlyph(opts, "uel");
    case "lim_vhz":
      return limiterGlyph(opts, "vhz");
    case "comp_rc_xc":
      return placeGlyph(resistorGlyph(opts), -11, 0, 0.55) + placeGlyph(inductorGlyph(opts), 11, 0, 0.55);

    // === Governors & Wind Aero/Pitch (10) ===
    case "gov_steam_simple":
      return turbineGlyph(opts, "steam");
    case "gov_steam_reheat":
      return turbineGlyph(opts, "reheat");
    case "gov_lcfb":
      return turbineGlyph(opts, "lcfb");
    case "gov_gast":
      return turbineGlyph(opts, "gas");
    case "gov_ggov1_temp":
      return turbineGlyph(opts, "ggov");
    case "gov_hydro_penstock":
      return turbineGlyph(opts, "hydro");
    case "gov_hydro_pid":
      return turbineGlyph(opts, "hydro_pid");
    case "gov_degov":
      return turbineGlyph(opts, "diesel");
    case "wind_drivetrain_2mass":
      return drivetrain2MassGlyph(opts);
    case "wind_pitch_torque":
      return pitchControlGlyph(opts);

    // === Power System Stabilizers (3) ===
    case "pss_single_leadlag":
      return pssGlyph(opts, "single");
    case "pss_dual_ramptrack":
      return pssGlyph(opts, "dual");
    case "pss_multiband_4b":
      return pssGlyph(opts, "multiband");

    // === IBRs & Renewables (6) ===
    case "ibr_regc_converter":
      return ibrGlyph(opts, "regc");
    case "ibr_iec_generic":
      return ibrGlyph(opts, "iec");
    case "ibr_reec_control":
      return ibrGlyph(opts, "reec");
    case "ibr_repc_plant":
      return ibrGlyph(opts, "repc");
    case "ibr_dera_aggregate":
      return ibrGlyph(opts, "dera");
    case "ibr_regfm_vsm":
      return ibrGlyph(opts, "gfm");

    // === Dynamic & Composite Loads (5) ===
    case "load_static_zipf":
      return loadGlyph(opts, "zip");
    case "load_ind_motor":
      return loadGlyph(opts, "motor");
    case "load_1ph_stall":
      return loadGlyph(opts, "stall");
    case "load_complex_clod":
      return loadGlyph(opts, "clod");
    case "load_composite_cmpldw":
      return loadGlyph(opts, "cmpldw");

    // === FACTS & HVDC (5) ===
    case "facts_svc":
      return svcGlyph(opts);
    case "facts_tcsc":
      return tcscGlyph(opts);
    case "facts_statcom":
      return statcomGlyph(opts);
    case "hvdc_lcc_2t":
      return hvdc2tGlyph(opts, false);
    case "hvdc_vsc_2t":
      return hvdc2tGlyph(opts, true);

    // === Relays & Measurements (4) ===
    case "relay_branch_dist":
      return distanceRelayGlyph(opts, false, "21");
    case "relay_load_shed":
      return ansiRelayGlyph(opts, "81L/27", "SHED", true);
    case "relay_gen_trip":
      return ansiRelayGlyph(opts, "81G/59", "TRIP", true);
    case "meas_bus_freq":
      return meterGlyph(opts, "Hz");
  }
}

function portsForArchetype(archetype: DaeArchetypeId): { left: PortSeed[]; right: PortSeed[] } {
  switch (archetype) {
    // === Generators & Rotating Machines ===
    case "sync_classical_2o":
    case "sync_transient_3o":
    case "sync_subtrans_round_6o":
    case "sync_subtrans_salient_5o":
    case "sync_gentpj_6o":
      return {
        left: [
          { name: "Efd", kind: "signal" },
          { name: "Pmech", kind: "mechanical" },
        ],
        right: [
          { name: "Pe", kind: "electrical" },
          { name: "omega", kind: "signal" },
        ],
      };
    case "induction_machine_4o":
      return {
        left: [
          { name: "Vterm", kind: "electrical" },
          { name: "Tmech", kind: "mechanical" },
        ],
        right: [
          { name: "Pe", kind: "electrical" },
          { name: "slip", kind: "signal" },
        ],
      };
    case "wind_ind_gen_4o":
      return {
        left: [
          { name: "Vwind", kind: "mechanical" },
          { name: "Pitch", kind: "signal" },
        ],
        right: [
          { name: "Vterm", kind: "electrical" },
          { name: "Pe", kind: "electrical" },
        ],
      };
    case "wind_type3_dfag":
      return {
        left: [
          { name: "Ipcmd", kind: "signal" },
          { name: "Iqcmd", kind: "signal" },
          { name: "Pmech", kind: "mechanical" },
        ],
        right: [
          { name: "Vterm", kind: "electrical" },
          { name: "Pe", kind: "electrical" },
        ],
      };

    // === Exciters, Limiters & Compensators ===
    case "exc_sexs":
    case "exc_scrx":
      return {
        left: [
          { name: "Vref", kind: "signal" },
          { name: "Vterm", kind: "signal" },
          { name: "Vs", kind: "signal" },
        ],
        right: [{ name: "Efd", kind: "signal" }],
      };
    case "exc_ieee_dc":
    case "exc_ieee_ac":
      return {
        left: [
          { name: "Vref", kind: "signal" },
          { name: "Vterm", kind: "signal" },
          { name: "Vs", kind: "signal" },
          { name: "Vlim", kind: "signal" },
        ],
        right: [{ name: "Efd", kind: "signal" }],
      };
    case "exc_ieee_st":
    case "exc_st4b_pi":
    case "exc_pid":
      return {
        left: [
          { name: "Vref", kind: "signal" },
          { name: "Vterm", kind: "signal" },
          { name: "Vs", kind: "signal" },
          { name: "Vuel", kind: "signal" },
          { name: "Voel", kind: "signal" },
        ],
        right: [{ name: "Efd", kind: "signal" }],
      };
    case "lim_oel":
      return {
        left: [
          { name: "Ifd", kind: "signal" },
          { name: "Vterm", kind: "signal" },
        ],
        right: [{ name: "Voel", kind: "signal" }],
      };
    case "lim_uel":
      return {
        left: [
          { name: "Pgen", kind: "signal" },
          { name: "Qgen", kind: "signal" },
          { name: "Vterm", kind: "signal" },
        ],
        right: [{ name: "Vuel", kind: "signal" }],
      };
    case "lim_vhz":
      return {
        left: [
          { name: "Vterm", kind: "signal" },
          { name: "Freq", kind: "signal" },
        ],
        right: [{ name: "Vlim", kind: "signal" }],
      };
    case "comp_rc_xc":
      return {
        left: [
          { name: "Vterm", kind: "signal" },
          { name: "Igen", kind: "signal" },
        ],
        right: [{ name: "Vcomp", kind: "signal" }],
      };

    // === Governors & Wind Aero/Pitch ===
    case "gov_steam_simple":
    case "gov_steam_reheat":
    case "gov_gast":
    case "gov_ggov1_temp":
    case "gov_hydro_penstock":
    case "gov_hydro_pid":
    case "gov_degov":
      return {
        left: [
          { name: "Pref", kind: "signal" },
          { name: "dOmega", kind: "signal" },
        ],
        right: [{ name: "Pmech", kind: "mechanical" }],
      };
    case "gov_lcfb":
      return {
        left: [
          { name: "Pref", kind: "signal" },
          { name: "dOmega", kind: "signal" },
          { name: "Pe", kind: "signal" },
        ],
        right: [{ name: "Pmech", kind: "mechanical" }],
      };
    case "wind_drivetrain_2mass":
      return {
        left: [
          { name: "Paero", kind: "mechanical" },
          { name: "Pe", kind: "electrical" },
        ],
        right: [
          { name: "omega_t", kind: "signal" },
          { name: "omega_g", kind: "signal" },
        ],
      };
    case "wind_pitch_torque":
      return {
        left: [
          { name: "omega_g", kind: "signal" },
          { name: "Pref", kind: "signal" },
        ],
        right: [
          { name: "Pitch", kind: "mechanical" },
          { name: "Qcmd", kind: "signal" },
        ],
      };

    // === Power System Stabilizers ===
    case "pss_single_leadlag":
      return {
        left: [{ name: "dOmega", kind: "signal" }],
        right: [{ name: "Vs", kind: "signal" }],
      };
    case "pss_dual_ramptrack":
    case "pss_multiband_4b":
      return {
        left: [
          { name: "dOmega", kind: "signal" },
          { name: "Pe", kind: "signal" },
        ],
        right: [{ name: "Vs", kind: "signal" }],
      };

    // === IBRs & Renewables ===
    case "ibr_regc_converter":
    case "ibr_regfm_vsm":
    case "ibr_iec_generic":
      return {
        left: [
          { name: "Ipcmd", kind: "signal" },
          { name: "Iqcmd", kind: "signal" },
        ],
        right: [
          { name: "Vterm", kind: "electrical" },
          { name: "Ip", kind: "electrical" },
          { name: "Iq", kind: "electrical" },
        ],
      };
    case "ibr_reec_control":
      return {
        left: [
          { name: "Vterm", kind: "signal" },
          { name: "Pext", kind: "signal" },
          { name: "Qext", kind: "signal" },
        ],
        right: [
          { name: "Ipcmd", kind: "signal" },
          { name: "Iqcmd", kind: "signal" },
        ],
      };
    case "ibr_repc_plant":
    case "ibr_dera_aggregate":
      return {
        left: [
          { name: "Vterm", kind: "signal" },
          { name: "Pref", kind: "signal" },
          { name: "Freq", kind: "signal" },
        ],
        right: [
          { name: "Ipcmd", kind: "signal" },
          { name: "Iqcmd", kind: "signal" },
        ],
      };

    // === Dynamic & Composite Loads ===
    case "load_static_zipf":
    case "load_ind_motor":
    case "load_1ph_stall":
    case "load_complex_clod":
    case "load_composite_cmpldw":
      return {
        left: [{ name: "Vterm", kind: "electrical" }],
        right: [
          { name: "Pload", kind: "signal" },
          { name: "Qload", kind: "signal" },
        ],
      };

    // === FACTS & HVDC ===
    case "facts_svc":
    case "facts_statcom":
      return {
        left: [
          { name: "Vterm", kind: "electrical" },
          { name: "Vref", kind: "signal" },
        ],
        right: [
          { name: "Qinj", kind: "electrical" },
          { name: "Iinj", kind: "electrical" },
        ],
      };
    case "facts_tcsc":
      return {
        left: [
          { name: "Vac_from", kind: "electrical" },
          { name: "Pref", kind: "signal" },
        ],
        right: [
          { name: "Vac_to", kind: "electrical" },
          { name: "Xcomp", kind: "signal" },
        ],
      };
    case "hvdc_lcc_2t":
    case "hvdc_vsc_2t":
      return {
        left: [
          { name: "Vac_r", kind: "electrical" },
          { name: "Pord", kind: "signal" },
        ],
        right: [
          { name: "Vac_i", kind: "electrical" },
          { name: "Pdc", kind: "electrical" },
          { name: "Qdc", kind: "electrical" },
        ],
      };

    // === Relays & Measurements ===
    case "relay_branch_dist":
      return {
        left: [
          { name: "Vterm", kind: "signal" },
          { name: "Ibranch", kind: "signal" },
        ],
        right: [{ name: "Trip", kind: "signal" }],
      };
    case "relay_load_shed":
      return {
        left: [
          { name: "Vterm", kind: "signal" },
          { name: "Freq", kind: "signal" },
        ],
        right: [
          { name: "Trip", kind: "signal" },
          { name: "Shed", kind: "signal" },
        ],
      };
    case "relay_gen_trip":
      return {
        left: [
          { name: "Vterm", kind: "signal" },
          { name: "Freq", kind: "signal" },
        ],
        right: [{ name: "Trip", kind: "signal" }],
      };
    case "meas_bus_freq":
      return {
        left: [{ name: "Theta", kind: "signal" }],
        right: [
          { name: "Freq", kind: "signal" },
          { name: "dfdt", kind: "signal" },
        ],
      };
  }
}

/**
 * Generates cleanroom schematic SVG icon and multi-port geometry for any PSS/E DYR model.
 */
export function generateCleanroomDyrIcon(
  modelName: string,
  archetype: DaeArchetypeId,
  category: PsseDyrCategory,
  subCategory?: string,
  standard: SymbolStandard = "ieee315",
): GeneratedIconDiagram {
  const { left, right } = portsForArchetype(archetype);
  const maxSide = Math.max(left.length, right.length);
  const width = 80;
  const height = maxSide >= 5 ? 68 : maxSide === 4 ? 60 : maxSide === 3 ? 56 : 48;
  const ports = distributePorts(left, right, width, height);
  const accent = domainAccent(category, subCategory);
  const opts: PowerSymbolOptions = { standard, palette: { accent } };
  const rawGlyph = glyphBodyForArchetype(archetype, opts);
  const glyphCy = (height - 9) / 2;
  const glyphScale = height <= 48 ? 0.92 : 1;
  const glyph = placeGlyph(rawGlyph, width / 2, glyphCy, glyphScale);
  const label = escapeXml(badgeLabel(modelName));

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">` +
    `<rect x="1.5" y="1.5" width="${width - 3}" height="${height - 3}" rx="5" fill="none" stroke="${accent}" stroke-width="1.4"/>` +
    glyph +
    `<text x="${width / 2}" y="${height - 4.5}" text-anchor="middle" font-family="ui-monospace,monospace" font-size="7.5" font-weight="600" fill="currentColor">${label}</text>` +
    `</svg>`;

  return { width, height, ports, svg };
}
