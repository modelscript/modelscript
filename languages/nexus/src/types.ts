// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Halliburton Landmark Nexus Coupled Reservoir & Surface Network AST Types.
 *
 * Covers `.fcs` master control files, subsurface grid & rock properties, `WELLSPEC` completions,
 * surface gathering network (`NODES`, `CONNS`, `WELLHEAD`, `CONSTRAINTS`), and recurrent `TIME` steps.
 */

export interface NexusRange {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

export type NexusUnitSystem = "ENGLISH" | "METRIC" | "LAB";

export interface NexusGrid {
  nx: number;
  ny: number;
  nz: number;
  dx: number;
  dy: number;
  dz: number;
  poro: number;
  permX: number;
  permY: number;
  permZ: number;
  range?: NexusRange | undefined;
}

export interface NexusWellCompletion {
  i: number;
  j: number;
  k: number;
  radius?: number | undefined;
  skin?: number | undefined;
  wi?: number | undefined;
  range?: NexusRange | undefined;
}

export interface NexusWellSpec {
  name: string;
  completions: NexusWellCompletion[];
  range?: NexusRange | undefined;
}

export type NexusNodeType = "WELLHEAD" | "MANIFOLD" | "SEPARATOR" | "JUNCTION" | "SINK";

export interface NexusNode {
  name: string;
  type: NexusNodeType;
  depth?: number | undefined;
  fixedPressure?: number | undefined;
  range?: NexusRange | undefined;
}

export interface NexusConnection {
  name: string;
  fromNode: string;
  toNode: string;
  diameter: number;
  length: number;
  roughness?: number | undefined;
  chokeDiameter?: number | undefined;
  range?: NexusRange | undefined;
}

export interface NexusConstraint {
  target: string;
  maxRate?: number | undefined;
  minPressure?: number | undefined;
  maxPressure?: number | undefined;
  range?: NexusRange | undefined;
}

export interface NexusNetwork {
  nodes: Map<string, NexusNode>;
  connections: NexusConnection[];
  wellheads: Map<string, string>;
  constraints: NexusConstraint[];
}

export interface NexusDeck {
  title: string;
  units: NexusUnitSystem;
  fcsFiles: Record<string, string>;
  grid: NexusGrid;
  initialPressure: number;
  initialSwat: number;
  wells: Map<string, NexusWellSpec>;
  network: NexusNetwork;
  timeSteps: number[];
  rawKeywords: string[];
  sourceFile?: string | undefined;
}
