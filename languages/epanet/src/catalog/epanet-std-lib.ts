// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/epanet — Cleanroom EPANET Standard Library Component Catalog.
 *
 * Provides drag-and-drop palette items for nodes, links, control valves,
 * and HAMMER surge protection devices.
 */

export interface EpanetPaletteComponent {
  id: string;
  label: string;
  category: "Nodes" | "Links" | "Control Valves" | "Surge Protection";
  section: "JUNCTIONS" | "RESERVOIRS" | "TANKS" | "PIPES" | "PUMPS" | "VALVES";
  description: string;
  defaults: Record<string, string | number>;
}

export const EPANET_STD_LIB_COMPONENTS: readonly EpanetPaletteComponent[] = [
  {
    id: "epanet.Junction",
    label: "Junction",
    category: "Nodes",
    section: "JUNCTIONS",
    description: "Demand node or pipe connection junction",
    defaults: { elevation: 20.0, demand: 5.0 },
  },
  {
    id: "epanet.Reservoir",
    label: "Reservoir",
    category: "Nodes",
    section: "RESERVOIRS",
    description: "Infinite external water source with fixed hydraulic head",
    defaults: { totalHead: 100.0 },
  },
  {
    id: "epanet.Tank",
    label: "Storage Tank",
    category: "Nodes",
    section: "TANKS",
    description: "Variable-head storage tank with min/max operating levels",
    defaults: { elevation: 50.0, initLevel: 5.0, minLevel: 1.0, maxLevel: 10.0, diameter: 15.0, minVol: 0.0 },
  },
  {
    id: "epanet.Pipe",
    label: "Pipe",
    category: "Links",
    section: "PIPES",
    description: "Pressurized water distribution main",
    defaults: { length: 300.0, diameter: 200.0, roughness: 120.0, minorLoss: 0.0, status: "OPEN" },
  },
  {
    id: "epanet.CheckValvePipe",
    label: "Check Valve Pipe",
    category: "Links",
    section: "PIPES",
    description: "Pipe with non-return check valve preventing reverse flow",
    defaults: { length: 100.0, diameter: 200.0, roughness: 120.0, minorLoss: 0.0, status: "CV" },
  },
  {
    id: "epanet.Pump",
    label: "Booster Pump",
    category: "Links",
    section: "PUMPS",
    description: "Centrifugal booster pump (constant power or head curve)",
    defaults: { power: 25.0 },
  },
  {
    id: "epanet.PRV",
    label: "Pressure Reducing Valve (PRV)",
    category: "Control Valves",
    section: "VALVES",
    description: "Limits downstream pressure to set threshold",
    defaults: { diameter: 200.0, type: "PRV", setting: 40.0, minorLoss: 0.0 },
  },
  {
    id: "epanet.PSV",
    label: "Pressure Sustaining Valve (PSV)",
    category: "Control Valves",
    section: "VALVES",
    description: "Maintains upstream pressure above set threshold",
    defaults: { diameter: 200.0, type: "PSV", setting: 50.0, minorLoss: 0.0 },
  },
  {
    id: "epanet.FCV",
    label: "Flow Control Valve (FCV)",
    category: "Control Valves",
    section: "VALVES",
    description: "Limits maximum flow rate through link",
    defaults: { diameter: 200.0, type: "FCV", setting: 25.0, minorLoss: 0.0 },
  },
  {
    id: "epanet.TCV",
    label: "Throttle Control Valve (TCV)",
    category: "Control Valves",
    section: "VALVES",
    description: "Minor headloss coefficient throttle valve",
    defaults: { diameter: 200.0, type: "TCV", setting: 10.0, minorLoss: 0.0 },
  },
  {
    id: "epanet.AirVessel",
    label: "Hydropneumatic Air Vessel",
    category: "Surge Protection",
    section: "TANKS",
    description: "Pressurized gas cushion for water hammer surge suppression",
    defaults: { elevation: 20.0, initLevel: 2.0, minLevel: 0.5, maxLevel: 4.0, diameter: 3.0, minVol: 1.0 },
  },
  {
    id: "epanet.SurgeTank",
    label: "Open / One-Way Surge Tank",
    category: "Surge Protection",
    section: "TANKS",
    description: "Free-surface surge tower for transient pressure relief",
    defaults: { elevation: 30.0, initLevel: 5.0, minLevel: 0.0, maxLevel: 15.0, diameter: 4.0, minVol: 0.0 },
  },
];
