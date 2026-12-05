// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ECAD Netlist Graph Types.
 *
 * Defines the JSON-serializable `NetlistGraph` contract used across
 * ECAD importers, PCB layout, and DRC/routing engines.
 */

// ── Public types ──

/** A single pin on a component. */
export interface NetlistPin {
  /** Full flattened name (e.g., "R1.p"). */
  name: string;
  /** Parent component name (e.g., "R1"). */
  component: string;
  /** Local pin name within the component (e.g., "p"). */
  localName: string;
}

/** A net — a set of electrically connected pins. */
export interface Net {
  /** Auto-generated net identifier. */
  id: string;
  /** All pins belonging to this net. */
  pins: NetlistPin[];
}

/** PCB placement metadata extracted from annotations. */
export interface ComponentPlacement {
  footprint: string | null;
  layer: string;
  x: number;
  y: number;
  angle: number;
}

/** A component in the netlist graph. */
export interface NetlistComponent {
  /** Flattened component name (e.g., "R1"). */
  name: string;
  /** Pin names belonging to this component. */
  pins: string[];
  /** PCB placement info (from annotation(PCB(...))). */
  placement: ComponentPlacement | null;
}

/** Complete netlist graph for ECAD frontend consumption. */
export interface NetlistGraph {
  /** All nets (connected pin groups). */
  nets: Net[];
  /** All components with their pins and placement. */
  components: NetlistComponent[];
  /** Total number of unique pins. */
  totalPins: number;
  /** Total number of connect pairs processed. */
  totalConnections: number;
}
