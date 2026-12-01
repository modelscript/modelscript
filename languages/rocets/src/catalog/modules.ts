// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Standard NASA ROCETS component module catalog and port metadata.
 */

export interface ModuleDescriptor {
  type: string;
  name: string;
  category: "turbomachinery" | "combustion" | "fluid" | "thermal" | "control";
  inputs: string[];
  outputs: string[];
  optionalInputs?: string[];
  mechanicalPorts?: string[];
  portAliases?: Record<string, string[]>;
  parameters: Record<string, number | string>;
  description: string;
}

export const ROCETS_MODULE_CATALOG: Record<string, ModuleDescriptor> = {
  CHAMBER: {
    type: "CHAMBER",
    name: "Main Combustion Chamber & Nozzle",
    category: "combustion",
    inputs: ["IN_OX", "IN_FUEL"],
    optionalInputs: ["IN_GAS"],
    outputs: ["OUT_GAS"],
    portAliases: {
      IN_OX: ["INJ_OX"],
      IN_FUEL: ["INJ_FUEL"],
      IN_GAS: ["GAS_IN"],
      OUT_GAS: ["NOZZLE_EXIT", "NOZZLE_OUT", "OUT_P"],
    },
    parameters: {
      THROAT_AREA: 0.05,
      EXPANSION_RATIO: 35.0,
      DESIGN_PC: 1.0e7,
      DESIGN_MR: 6.0,
      EFFICIENCY_CSTAR: 0.98,
    },
    description: "Rocket thrust chamber and convergent-divergent supersonic nozzle expansion.",
  },

  PUMP: {
    type: "PUMP",
    name: "Centrifugal Propellant Pump",
    category: "turbomachinery",
    inputs: ["IN_P", "SHAFT_IN"],
    outputs: ["OUT_P"],
    mechanicalPorts: ["SHAFT_IN", "TORQUE", "TORQUE_IN"],
    portAliases: {
      IN_P: ["INLET"],
      OUT_P: ["DISCHARGE", "OUTLET"],
      SHAFT_IN: ["TORQUE", "TORQUE_IN"],
    },
    parameters: {
      DESIGN_FLOW: 50.0,
      DESIGN_HEAD: 1500.0,
      DESIGN_RPM: 30000.0,
      EFFICIENCY: 0.75,
      INERTIA: 0.05,
    },
    description: "Centrifugal or axial liquid propellant turbopump stage.",
  },

  TURBINE: {
    type: "TURBINE",
    name: "Drive Gas Turbine",
    category: "turbomachinery",
    inputs: ["IN_P"],
    outputs: ["OUT_P", "SHAFT_OUT"],
    mechanicalPorts: ["SHAFT_OUT", "TORQUE", "TORQUE_OUT"],
    portAliases: {
      IN_P: ["INLET"],
      OUT_P: ["DISCHARGE", "OUTLET"],
      SHAFT_OUT: ["TORQUE", "TORQUE_OUT"],
    },
    parameters: {
      DESIGN_FLOW: 15.0,
      PRESSURE_RATIO: 1.8,
      EFFICIENCY: 0.82,
      DESIGN_RPM: 30000.0,
    },
    description: "Axial or radial drive gas turbine powering turbopump shaft.",
  },

  SHAFT: {
    type: "SHAFT",
    name: "Turbopump Common Rotor Shaft",
    category: "turbomachinery",
    inputs: ["TORQUE_TURB"],
    outputs: ["TORQUE_PUMP"],
    mechanicalPorts: ["TORQUE_TURB", "TORQUE_PUMP", "TURBINE_POWER", "PUMP_POWER", "SHAFT_IN", "SHAFT_OUT"],
    portAliases: {
      TORQUE_TURB: ["TURBINE_POWER", "SHAFT_IN"],
      TORQUE_PUMP: ["PUMP_POWER", "SHAFT_OUT"],
    },
    parameters: {
      SPEED_RPM: 30000.0,
      INERTIA: 0.1,
      MAX_RPM: 45000.0,
      FRICTION_TORQUE: 5.0,
    },
    description: "Common rotating mechanical shaft connecting turbines and pumps.",
  },

  GAS_GENERATOR: {
    type: "GAS_GENERATOR",
    name: "Preburner / Gas Generator",
    category: "combustion",
    inputs: ["IN_OX", "IN_FUEL"],
    outputs: ["OUT_GAS"],
    portAliases: {
      IN_OX: ["OX_IN", "INJ_OX"],
      IN_FUEL: ["FUEL_IN", "INJ_FUEL"],
      OUT_GAS: ["GAS_OUT", "NOZZLE_OUT", "NOZZLE_EXIT", "OUT_P"],
    },
    parameters: {
      TARGET_TEMP: 900.0,
      PRESSURE_PA: 1.2e7,
      CSTAR_EFF: 0.95,
    },
    description: "Fuel-rich or oxidizer-rich precombustor driving the turbopump turbine.",
  },

  COOLING_JACKET: {
    type: "COOLING_JACKET",
    name: "Regenerative Cooling Channels",
    category: "thermal",
    inputs: ["COOL_IN"],
    outputs: ["COOL_OUT"],
    portAliases: {
      COOL_IN: ["IN_P", "INLET"],
      COOL_OUT: ["OUT_P", "OUTLET"],
    },
    parameters: {
      SURFACE_AREA: 1.5,
      HYDRAULIC_DIAMETER: 0.003,
      LENGTH: 1.2,
      WALL_THICKNESS: 0.001,
      WALL_CONDUCTIVITY: 350.0,
    },
    description: "Nozzle and chamber regenerative coolant passage array.",
  },

  LINE: {
    type: "LINE",
    name: "Compressible Propellant Duct / Manifold",
    category: "fluid",
    inputs: ["IN_P"],
    outputs: ["OUT_P"],
    portAliases: {
      IN_P: ["INLET"],
      OUT_P: ["OUTLET"],
    },
    parameters: {
      LENGTH: 2.0,
      DIAMETER: 0.08,
      VOLUME: 0.01,
      FRICTION_FACTOR: 0.02,
    },
    description: "Liquid or gas fluid line with inertance, volume capacitance, and wall friction.",
  },

  VALVE: {
    type: "VALVE",
    name: "Propellant Control Valve / Orifice",
    category: "control",
    inputs: ["IN_P"],
    outputs: ["OUT_P"],
    portAliases: {
      IN_P: ["INLET"],
      OUT_P: ["OUTLET"],
    },
    parameters: {
      CD_A_MAX: 0.002,
      POSITION: 1.0,
      OPEN_TIME: 0.25,
    },
    description: "Modulating control valve, cavitating venturi, or trim orifice.",
  },

  JUNCTION: {
    type: "JUNCTION",
    name: "Flow Splitter / Mixer Manifold",
    category: "fluid",
    inputs: ["IN1", "IN2"],
    outputs: ["OUT1", "OUT2"],
    portAliases: {
      IN1: ["IN_P", "INLET"],
      OUT1: ["OUT_P", "OUTLET"],
    },
    parameters: {},
    description: "Pressure nodal junction for flow distribution and mixing.",
  },
};

const COMPONENT_TYPE_PORT_ALIASES: Record<string, string> = {
  TC: "CHAMBER",
  COMBUSTOR: "CHAMBER",
  ORIFICE: "VALVE",
  PIPE: "LINE",
  PREBURNER: "GAS_GENERATOR",
  GASGEN: "GAS_GENERATOR",
};

const GLOBAL_MECHANICAL_PORTS = new Set([
  "SHAFT_IN",
  "SHAFT_OUT",
  "TURBINE_POWER",
  "PUMP_POWER",
  "TORQUE",
  "TORQUE_TURB",
  "TORQUE_PUMP",
  "TORQUE_IN",
  "TORQUE_OUT",
]);

export function getModuleDescriptor(type: string): ModuleDescriptor | undefined {
  const norm = type.toUpperCase().replace(/^GP\//, "");
  return ROCETS_MODULE_CATALOG[norm];
}

function getModulePortDescriptor(type: string): ModuleDescriptor | undefined {
  const norm = type.toUpperCase().replace(/^GP\//, "");
  return ROCETS_MODULE_CATALOG[norm] ?? ROCETS_MODULE_CATALOG[COMPONENT_TYPE_PORT_ALIASES[norm] ?? ""];
}

/**
 * Resolves a deck port name (including legacy/modern aliases like `INJ_OX` or `INLET`)
 * to its canonical module port name (e.g., `IN_OX`, `IN_P`).
 */
export function resolveCanonicalPortName(type: string, portName: string): string {
  const upper = portName.toUpperCase();
  const desc = getModulePortDescriptor(type);
  if (!desc?.portAliases) return upper;
  if (Object.prototype.hasOwnProperty.call(desc.portAliases, upper)) return upper;
  for (const [canonical, aliases] of Object.entries(desc.portAliases)) {
    if (aliases.includes(upper)) return canonical;
  }
  return upper;
}

/**
 * Returns true if the given port represents a mechanical/shaft power coupling rather than a propellant fluid stream.
 */
export function isMechanicalPort(type: string, portName: string): boolean {
  const upper = portName.toUpperCase();
  if (GLOBAL_MECHANICAL_PORTS.has(upper)) return true;
  const desc = getModulePortDescriptor(type);
  return desc?.mechanicalPorts?.includes(upper) ?? false;
}

/**
 * Returns true if the given input port is optional (e.g., `CHAMBER.IN_GAS` turbine exhaust manifold).
 */
export function isOptionalInputPort(type: string, portName: string): boolean {
  const canonical = resolveCanonicalPortName(type, portName);
  const desc = getModulePortDescriptor(type);
  return desc?.optionalInputs?.includes(canonical) ?? false;
}

export const ROCETS_MODULE_DESCRIPTORS = ROCETS_MODULE_CATALOG;
