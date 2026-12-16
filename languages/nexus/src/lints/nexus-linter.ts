// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/nexus — Pre-flight Coupled Reservoir & Surface Network Linter (M9501 - M9510).
 */

import { type DiagnosticItem, NexusErrorCode } from "../errors.js";
import type { NexusDeck } from "../types.js";

export function lintNexus(deck: NexusDeck): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const g = deck.grid;

  // M9501: Invalid grid dimensions
  if (
    !Number.isInteger(g.nx) ||
    !Number.isInteger(g.ny) ||
    !Number.isInteger(g.nz) ||
    g.nx <= 0 ||
    g.ny <= 0 ||
    g.nz <= 0
  ) {
    diagnostics.push({
      code: NexusErrorCode.INVALID_GRID_DIMENSIONS.code,
      rule: NexusErrorCode.INVALID_GRID_DIMENSIONS.rule,
      severity: NexusErrorCode.INVALID_GRID_DIMENSIONS.severity,
      message: NexusErrorCode.INVALID_GRID_DIMENSIONS.message(g.nx, g.ny, g.nz),
      range: g.range,
    });
  }

  // M9502: Porosity out of range (<= 0 or >= 1)
  if (!Number.isFinite(g.poro) || g.poro <= 0 || g.poro >= 1.0) {
    diagnostics.push({
      code: NexusErrorCode.POROSITY_OUT_OF_RANGE.code,
      rule: NexusErrorCode.POROSITY_OUT_OF_RANGE.rule,
      severity: NexusErrorCode.POROSITY_OUT_OF_RANGE.severity,
      message: NexusErrorCode.POROSITY_OUT_OF_RANGE.message(g.poro),
      range: g.range,
    });
  }

  // M9503: Non-positive permeability
  if (!Number.isFinite(g.permX) || g.permX <= 0) {
    diagnostics.push({
      code: NexusErrorCode.NON_POSITIVE_PERMEABILITY.code,
      rule: NexusErrorCode.NON_POSITIVE_PERMEABILITY.rule,
      severity: NexusErrorCode.NON_POSITIVE_PERMEABILITY.severity,
      message: NexusErrorCode.NON_POSITIVE_PERMEABILITY.message("permX", g.permX),
      range: g.range,
    });
  }
  if (!Number.isFinite(g.permY) || g.permY <= 0) {
    diagnostics.push({
      code: NexusErrorCode.NON_POSITIVE_PERMEABILITY.code,
      rule: NexusErrorCode.NON_POSITIVE_PERMEABILITY.rule,
      severity: NexusErrorCode.NON_POSITIVE_PERMEABILITY.severity,
      message: NexusErrorCode.NON_POSITIVE_PERMEABILITY.message("permY", g.permY),
      range: g.range,
    });
  }
  if (!Number.isFinite(g.permZ) || g.permZ <= 0) {
    diagnostics.push({
      code: NexusErrorCode.NON_POSITIVE_PERMEABILITY.code,
      rule: NexusErrorCode.NON_POSITIVE_PERMEABILITY.rule,
      severity: NexusErrorCode.NON_POSITIVE_PERMEABILITY.severity,
      message: NexusErrorCode.NON_POSITIVE_PERMEABILITY.message("permZ", g.permZ),
      range: g.range,
    });
  }

  // M9504: Well completion (i, j, k) exceeds grid bounds
  for (const well of deck.wells.values()) {
    for (const c of well.completions) {
      if (c.i < 1 || c.i > g.nx || c.j < 1 || c.j > g.ny || c.k < 1 || c.k > g.nz) {
        diagnostics.push({
          code: NexusErrorCode.WELL_COMPLETION_OUT_OF_BOUNDS.code,
          rule: NexusErrorCode.WELL_COMPLETION_OUT_OF_BOUNDS.rule,
          severity: NexusErrorCode.WELL_COMPLETION_OUT_OF_BOUNDS.severity,
          message: NexusErrorCode.WELL_COMPLETION_OUT_OF_BOUNDS.message(well.name, c.i, c.j, c.k, g.nx, g.ny, g.nz),
          range: c.range ?? well.range,
        });
      }
    }
  }

  // M9505: Surface connection (or WELLHEAD node) references undefined node
  for (const conn of deck.network.connections) {
    if (!deck.network.nodes.has(conn.fromNode)) {
      diagnostics.push({
        code: NexusErrorCode.UNDEFINED_CONNECTION_NODE.code,
        rule: NexusErrorCode.UNDEFINED_CONNECTION_NODE.rule,
        severity: NexusErrorCode.UNDEFINED_CONNECTION_NODE.severity,
        message: NexusErrorCode.UNDEFINED_CONNECTION_NODE.message(conn.name, conn.fromNode, "CONNS"),
        range: conn.range,
      });
    }
    if (!deck.network.nodes.has(conn.toNode)) {
      diagnostics.push({
        code: NexusErrorCode.UNDEFINED_CONNECTION_NODE.code,
        rule: NexusErrorCode.UNDEFINED_CONNECTION_NODE.rule,
        severity: NexusErrorCode.UNDEFINED_CONNECTION_NODE.severity,
        message: NexusErrorCode.UNDEFINED_CONNECTION_NODE.message(conn.name, conn.toNode, "CONNS"),
        range: conn.range,
      });
    }
  }

  // M9506: WELLHEAD references undefined well in WELLSPEC (and check WELLHEAD node in NODES)
  for (const [wellName, nodeName] of deck.network.wellheads.entries()) {
    if (!deck.wells.has(wellName)) {
      const node = deck.network.nodes.get(nodeName);
      diagnostics.push({
        code: NexusErrorCode.UNDEFINED_WELLHEAD_WELL.code,
        rule: NexusErrorCode.UNDEFINED_WELLHEAD_WELL.rule,
        severity: NexusErrorCode.UNDEFINED_WELLHEAD_WELL.severity,
        message: NexusErrorCode.UNDEFINED_WELLHEAD_WELL.message(wellName, nodeName),
        range: node?.range,
      });
    }
    if (!deck.network.nodes.has(nodeName)) {
      diagnostics.push({
        code: NexusErrorCode.UNDEFINED_CONNECTION_NODE.code,
        rule: NexusErrorCode.UNDEFINED_CONNECTION_NODE.rule,
        severity: NexusErrorCode.UNDEFINED_CONNECTION_NODE.severity,
        message: NexusErrorCode.UNDEFINED_CONNECTION_NODE.message(wellName, nodeName, "WELLHEAD"),
      });
    }
  }

  // M9507: Surface network has no sink/separator (SEPARATOR or SINK node with fixedPressure)
  const hasSurfaceNetwork =
    deck.network.nodes.size > 0 ||
    deck.network.connections.length > 0 ||
    deck.network.wellheads.size > 0 ||
    deck.rawKeywords.includes("NODES") ||
    deck.rawKeywords.includes("CONNS") ||
    deck.rawKeywords.includes("NETWORK");

  if (hasSurfaceNetwork) {
    let hasBoundarySink = false;
    for (const node of deck.network.nodes.values()) {
      if (
        (node.type === "SEPARATOR" || node.type === "SINK") &&
        node.fixedPressure !== undefined &&
        Number.isFinite(node.fixedPressure)
      ) {
        hasBoundarySink = true;
        break;
      }
    }
    if (!hasBoundarySink) {
      diagnostics.push({
        code: NexusErrorCode.MISSING_NETWORK_SINK.code,
        rule: NexusErrorCode.MISSING_NETWORK_SINK.rule,
        severity: NexusErrorCode.MISSING_NETWORK_SINK.severity,
        message: NexusErrorCode.MISSING_NETWORK_SINK.message(),
      });
    }
  }

  // M9508: Non-positive pipe/choke diameter or negative pressure constraint
  for (const conn of deck.network.connections) {
    if (!Number.isFinite(conn.diameter) || conn.diameter <= 0) {
      diagnostics.push({
        code: NexusErrorCode.INVALID_NETWORK_PARAMETER.code,
        rule: NexusErrorCode.INVALID_NETWORK_PARAMETER.rule,
        severity: NexusErrorCode.INVALID_NETWORK_PARAMETER.severity,
        message: NexusErrorCode.INVALID_NETWORK_PARAMETER.message(conn.name, "diameter", conn.diameter),
        range: conn.range,
      });
    }
    if (!Number.isFinite(conn.length) || conn.length <= 0) {
      diagnostics.push({
        code: NexusErrorCode.INVALID_NETWORK_PARAMETER.code,
        rule: NexusErrorCode.INVALID_NETWORK_PARAMETER.rule,
        severity: NexusErrorCode.INVALID_NETWORK_PARAMETER.severity,
        message: NexusErrorCode.INVALID_NETWORK_PARAMETER.message(conn.name, "length", conn.length),
        range: conn.range,
      });
    }
    if (conn.chokeDiameter !== undefined && (!Number.isFinite(conn.chokeDiameter) || conn.chokeDiameter <= 0)) {
      diagnostics.push({
        code: NexusErrorCode.INVALID_NETWORK_PARAMETER.code,
        rule: NexusErrorCode.INVALID_NETWORK_PARAMETER.rule,
        severity: NexusErrorCode.INVALID_NETWORK_PARAMETER.severity,
        message: NexusErrorCode.INVALID_NETWORK_PARAMETER.message(conn.name, "chokeDiameter", conn.chokeDiameter),
        range: conn.range,
      });
    }
  }

  for (const con of deck.network.constraints) {
    if (con.minPressure !== undefined && con.minPressure < 0) {
      diagnostics.push({
        code: NexusErrorCode.INVALID_NETWORK_PARAMETER.code,
        rule: NexusErrorCode.INVALID_NETWORK_PARAMETER.rule,
        severity: NexusErrorCode.INVALID_NETWORK_PARAMETER.severity,
        message: NexusErrorCode.INVALID_NETWORK_PARAMETER.message(con.target, "minPressure", con.minPressure),
        range: con.range,
      });
    }
    if (con.maxPressure !== undefined && con.maxPressure < 0) {
      diagnostics.push({
        code: NexusErrorCode.INVALID_NETWORK_PARAMETER.code,
        rule: NexusErrorCode.INVALID_NETWORK_PARAMETER.rule,
        severity: NexusErrorCode.INVALID_NETWORK_PARAMETER.severity,
        message: NexusErrorCode.INVALID_NETWORK_PARAMETER.message(con.target, "maxPressure", con.maxPressure),
        range: con.range,
      });
    }
    if (con.maxRate !== undefined && con.maxRate < 0) {
      diagnostics.push({
        code: NexusErrorCode.INVALID_NETWORK_PARAMETER.code,
        rule: NexusErrorCode.INVALID_NETWORK_PARAMETER.rule,
        severity: NexusErrorCode.INVALID_NETWORK_PARAMETER.severity,
        message: NexusErrorCode.INVALID_NETWORK_PARAMETER.message(con.target, "maxRate", con.maxRate),
        range: con.range,
      });
    }
  }

  // M9509: Non-monotonic TIME steps
  if (deck.timeSteps.length > 0) {
    const firstT = deck.timeSteps[0]!;
    if (!Number.isFinite(firstT) || firstT < 0) {
      diagnostics.push({
        code: NexusErrorCode.NON_MONOTONIC_TIMESTEPS.code,
        rule: NexusErrorCode.NON_MONOTONIC_TIMESTEPS.rule,
        severity: NexusErrorCode.NON_MONOTONIC_TIMESTEPS.severity,
        message: NexusErrorCode.NON_MONOTONIC_TIMESTEPS.message(0, firstT),
      });
    }
    for (let i = 1; i < deck.timeSteps.length; i++) {
      const prev = deck.timeSteps[i - 1]!;
      const cur = deck.timeSteps[i]!;
      if (!Number.isFinite(cur) || cur <= prev) {
        diagnostics.push({
          code: NexusErrorCode.NON_MONOTONIC_TIMESTEPS.code,
          rule: NexusErrorCode.NON_MONOTONIC_TIMESTEPS.rule,
          severity: NexusErrorCode.NON_MONOTONIC_TIMESTEPS.severity,
          message: NexusErrorCode.NON_MONOTONIC_TIMESTEPS.message(prev, cur),
        });
      }
    }
  }

  // M9510: Disconnected wellhead (not connected to any surface CONNS)
  const incidentNodes = new Set<string>();
  for (const conn of deck.network.connections) {
    incidentNodes.add(conn.fromNode);
    incidentNodes.add(conn.toNode);
  }

  const checkedWellheads = new Set<string>();
  for (const node of deck.network.nodes.values()) {
    if (node.type === "WELLHEAD") {
      checkedWellheads.add(node.name);
      if (!incidentNodes.has(node.name)) {
        diagnostics.push({
          code: NexusErrorCode.DISCONNECTED_WELLHEAD.code,
          rule: NexusErrorCode.DISCONNECTED_WELLHEAD.rule,
          severity: NexusErrorCode.DISCONNECTED_WELLHEAD.severity,
          message: NexusErrorCode.DISCONNECTED_WELLHEAD.message(node.name),
          range: node.range,
        });
      }
    }
  }
  for (const nodeName of deck.network.wellheads.values()) {
    if (checkedWellheads.has(nodeName)) continue;
    const node = deck.network.nodes.get(nodeName);
    if (node && !incidentNodes.has(nodeName)) {
      checkedWellheads.add(nodeName);
      diagnostics.push({
        code: NexusErrorCode.DISCONNECTED_WELLHEAD.code,
        rule: NexusErrorCode.DISCONNECTED_WELLHEAD.rule,
        severity: NexusErrorCode.DISCONNECTED_WELLHEAD.severity,
        message: NexusErrorCode.DISCONNECTED_WELLHEAD.message(nodeName),
        range: node.range,
      });
    }
  }

  return diagnostics;
}
