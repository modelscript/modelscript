// SPDX-License-Identifier: AGPL-3.0-or-later

export interface SwmmPaletteComponent {
  id: string;
  label: string;
  section: "JUNCTIONS" | "OUTFALLS" | "STORAGE" | "CONDUITS" | "WEIRS" | "ORIFICES" | "PUMPS" | "SUBCATCHMENTS";
  kind: "node" | "link" | "catchment";
  defaults: Record<string, string>;
}

export const SWMM_STD_LIB_COMPONENTS: readonly SwmmPaletteComponent[] = [
  {
    id: "swmm-junction",
    label: "Junction Manhole",
    section: "JUNCTIONS",
    kind: "node",
    defaults: { elevation: "20.00", maxDepth: "3.00", initDepth: "0.00", surDepth: "0.00", aPond: "25.0" },
  },
  {
    id: "swmm-outfall",
    label: "Outfall",
    section: "OUTFALLS",
    kind: "node",
    defaults: { elevation: "15.00", type: "FREE", stage: "0.00", gated: "NO" },
  },
  {
    id: "swmm-storage",
    label: "Detention Storage",
    section: "STORAGE",
    kind: "node",
    defaults: { elevation: "18.00", maxDepth: "3.50", initDepth: "0.25", shape: "FUNCTIONAL", params: "1200 0 500" },
  },
  {
    id: "swmm-conduit",
    label: "Storm Conduit",
    section: "CONDUITS",
    kind: "link",
    defaults: {
      length: "150.00",
      roughness: "0.013",
      inOffset: "0.00",
      outOffset: "0.00",
      shape: "CIRCULAR",
      geom1: "1.00",
    },
  },
  {
    id: "swmm-weir",
    label: "Overflow Weir",
    section: "WEIRS",
    kind: "link",
    defaults: { type: "TRANSVERSE", offset: "1.00", cd: "1.84" },
  },
  {
    id: "swmm-orifice",
    label: "Control Orifice",
    section: "ORIFICES",
    kind: "link",
    defaults: { type: "SIDE", offset: "0.00", cd: "0.65" },
  },
  {
    id: "swmm-pump",
    label: "Lift Pump",
    section: "PUMPS",
    kind: "link",
    defaults: { curve: "PUMP_CURVE", status: "ON", startup: "0.50", shutoff: "0.10" },
  },
  {
    id: "swmm-subcatchment",
    label: "Subcatchment",
    section: "SUBCATCHMENTS",
    kind: "catchment",
    defaults: { rainGage: "RG1", area: "4.50", impervPct: "65.00", width: "200.00", slopePct: "1.50" },
  },
];
