// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Pre-flight Diagnostic Error Definitions (M9501 - M9510).
 */

import type { NexusRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: NexusRange | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
}

export const NexusErrorCode = {
  INVALID_GRID_DIMENSIONS: {
    code: 9501,
    rule: "invalid-grid-dimensions",
    severity: "error" as DiagnosticSeverity,
    message: (nx: number, ny: number, nz: number) =>
      `Nexus reservoir grid dimensions must be strictly positive integers (got ${nx} x ${ny} x ${nz}).`,
  },
  POROSITY_OUT_OF_RANGE: {
    code: 9502,
    rule: "porosity-out-of-range",
    severity: "error" as DiagnosticSeverity,
    message: (val: number) => `Nexus reservoir porosity (${val}) must satisfy 0 < poro < 1.`,
  },
  NON_POSITIVE_PERMEABILITY: {
    code: 9503,
    rule: "non-positive-permeability",
    severity: "error" as DiagnosticSeverity,
    message: (prop: string, val: number) => `Nexus permeability '${prop}' (${val}) must be strictly positive.`,
  },
  WELL_COMPLETION_OUT_OF_BOUNDS: {
    code: 9504,
    rule: "well-completion-out-of-bounds",
    severity: "error" as DiagnosticSeverity,
    message: (wellName: string, i: number, j: number, k: number, nx: number, ny: number, nz: number) =>
      `Well completion for '${wellName}' at (${i}, ${j}, ${k}) exceeds grid bounds (${nx}, ${ny}, ${nz}).`,
  },
  UNDEFINED_CONNECTION_NODE: {
    code: 9505,
    rule: "undefined-connection-node",
    severity: "error" as DiagnosticSeverity,
    message: (connName: string, nodeName: string, contextKeyword: string) =>
      `Surface ${contextKeyword} '${connName}' references undefined node '${nodeName}' not declared in NODES.`,
  },
  UNDEFINED_WELLHEAD_WELL: {
    code: 9506,
    rule: "undefined-wellhead-well",
    severity: "error" as DiagnosticSeverity,
    message: (wellName: string, nodeName: string) =>
      `WELLHEAD coupling for node '${nodeName}' references undefined well '${wellName}' not declared in WELLSPEC.`,
  },
  MISSING_NETWORK_SINK: {
    code: 9507,
    rule: "missing-network-sink",
    severity: "error" as DiagnosticSeverity,
    message: () =>
      `Surface network has no boundary sink or separator ('SEPARATOR' or 'SINK' node with 'fixedPressure').`,
  },
  INVALID_NETWORK_PARAMETER: {
    code: 9508,
    rule: "invalid-network-parameter",
    severity: "error" as DiagnosticSeverity,
    message: (target: string, param: string, val: number) =>
      `Invalid network parameter '${param}' (${val}) for '${target}'.`,
  },
  NON_MONOTONIC_TIMESTEPS: {
    code: 9509,
    rule: "non-monotonic-timesteps",
    severity: "error" as DiagnosticSeverity,
    message: (prevT: number, curT: number) =>
      `Nexus TIME steps must be strictly increasing and non-negative (got ${prevT} -> ${curT}).`,
  },
  DISCONNECTED_WELLHEAD: {
    code: 9510,
    rule: "disconnected-wellhead",
    severity: "error" as DiagnosticSeverity,
    message: (nodeName: string) => `Surface wellhead '${nodeName}' is disconnected and has no incident surface CONNS.`,
  },
} as const;
