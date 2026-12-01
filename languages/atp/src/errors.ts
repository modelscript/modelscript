// SPDX-License-Identifier: AGPL-3.0-or-later

import { AtpErrorCode } from "./lints/index.js";

/** Diagnostic rule metadata catalog for ATP-EMTP transient cases (`@modelscript/atp`). */
export const AtpLintRules = {
  INVALID_CONTROL: {
    code: AtpErrorCode.INVALID_CONTROL,
    rule: "invalid-control",
    severity: "error" as const,
    message: (deltaTSec: string, tMaxSec: string) =>
      `Invalid simulation control: deltaT (${deltaTSec}s) must be > 0 and < tMax (${tMaxSec}s).`,
  },
  DANGLING_BUS: {
    code: AtpErrorCode.DANGLING_BUS,
    rule: "dangling-bus",
    severity: "warning" as const,
    message: (node: string) =>
      `Bus '${node}' is a dangling node with only 1 branch connection and no source injection.`,
  },
  NEGATIVE_PARAMETER: {
    code: AtpErrorCode.NEGATIVE_PARAMETER,
    rule: "negative-parameter",
    severity: "error" as const,
    message: (node1: string, node2: string, resistanceOhms: string) =>
      `Branch ${node1}-${node2} has negative RLC parameter (${resistanceOhms}).`,
  },
  SWITCH_TIMING_VIOLATION: {
    code: AtpErrorCode.SWITCH_TIMING_VIOLATION,
    rule: "switch-timing-violation",
    severity: "warning" as const,
    message: (node1: string, node2: string, tCloseSec: string, tOpenSec: string) =>
      `Switch ${node1}-${node2} has close time (${tCloseSec}s) greater than open time (${tOpenSec}s).`,
  },
};
